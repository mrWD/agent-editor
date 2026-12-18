//! The database of a task: what its migrations do, a trial of them, and a look at the rows.
//!
//! A change to a service is often a change to its tables. What that change
//! is cannot be seen on a page, so Preview shows it another way:
//!
//! - **the migrations the task added or changed**, each read from its text
//!   and said step by step, with the steps that can lose data marked
//!   (see `migrations`);
//! - **a trial**: the migrations are run on the task's own database, taken
//!   back, and run again, with the tables looked at before and after each
//!   step. It says what the migrations did to the tables for real, and
//!   whether taking them back leaves the database as it was;
//! - **the tables and a query**, to look at what is there;
//! - **what the catalogue says** of the tables and their indexes: a key
//!   with no index, two indexes over the same thing, an index nobody used
//!   (see `catalogue`);
//! - **the plan of a query**, read and said in words, without running the
//!   query (see `explain`);
//! - **a snapshot** of data worth measuring on, taken from a database and
//!   put back into the task's own (see `snapshot`).
//!
//! A database is reached in one of three ways. One that is a service of the
//! task's compose project is asked through the client inside its own
//! container, so nothing has to be installed and no password is handled here.
//! One named by an address in the task's environment (`DATABASE_URL`) is
//! asked with the client on this computer. A file of SQLite is opened here.
//!
//! A query is run for reading only unless the user says it may change things.

pub mod catalogue;
pub mod explain;
pub mod fill;
pub mod migrations;
pub mod snapshot;

use crate::gitops;
use crate::runner::{self, Place, Runner};
use crate::server::AppState;
use crate::tasks::Manager;
use anyhow::{Context, Result, anyhow, bail};
use migrations::{Back, Step, Tool};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// The names an address of a database goes by in a project's environment.
const URL_NAMES: [&str; 7] = [
    "DATABASE_URL",
    "DB_URL",
    "POSTGRES_URL",
    "MYSQL_URL",
    "SQLALCHEMY_DATABASE_URI",
    "DATABASE_URI",
    "DB_CONNECTION_STRING",
];
/// Where a file of SQLite is looked for when nothing names one.
const SQLITE_FOLDERS: [&str; 7] = ["", "data", "db", "instance", "prisma", "var", "storage"];
const SQLITE_ENDS: [&str; 3] = [".sqlite3", ".sqlite", ".db"];
/// How many rows of an answer are given. More are said to be there.
const MOST_ROWS: usize = 500;
/// How many rows the tables of a database may come to when they are read whole: a column or an index each.
const MOST_SCHEMA_ROWS: usize = 60_000;
/// A migration longer than this is not read.
const MAX_MIGRATION: u64 = 400 * 1024;
/// How many migrations of a project are listed at most.
const MOST_LISTED: usize = 3000;
/// How much of what a client printed is read.
const MOST_OUTPUT: usize = 8 * 1024 * 1024;
/// How long one query may take, and how long one run of the migrations.
const QUERY_PATIENCE: Duration = Duration::from_secs(40);
const MIGRATE_PATIENCE: Duration = Duration::from_secs(600);
/// How much of what a migration command printed is shown: its end.
const MOST_SAID: usize = 6000;
/// What stands for "nothing" in a cell, so it is not taken for an empty text.
pub const NOTHING: &str = "∅";

const READ_ONLY_HINT: &str = "The query was run for reading only. Allow changes to run one that writes.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Engine {
    Postgres,
    Mysql,
    Sqlite,
    Other,
}

impl Engine {
    fn word(self) -> &'static str {
        match self {
            Engine::Postgres => "postgres",
            Engine::Mysql => "mysql",
            Engine::Sqlite => "sqlite",
            Engine::Other => "other",
        }
    }

    fn of_image(image: &str) -> Engine {
        match runner::image_name(image) {
            "postgres" | "postgresql" | "postgis" | "pgvector" | "timescaledb" => Engine::Postgres,
            "mysql" | "mysql-server" | "mariadb" | "percona" => Engine::Mysql,
            _ => Engine::Other,
        }
    }
}

/// How a database is asked.
#[derive(Debug, Clone)]
enum Way {
    /// A service of the task's compose project, through the client in its container.
    Compose { service: String },
    /// A file of SQLite.
    File(PathBuf),
    /// An address, through a client on this computer.
    Client { program: PathBuf, address: Address },
}

/// The parts of an address of a database.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct Address {
    user: String,
    password: String,
    host: String,
    port: String,
    name: String,
}

/// One database of a task.
#[derive(Debug, Clone)]
struct Db {
    /// By what it is reached: `docker:db`, `env:DATABASE_URL`, `file:db.sqlite3`.
    id: String,
    name: String,
    engine: Engine,
    way: Way,
    /// Whether it can be asked right now.
    ready: bool,
    note: Option<String>,
    /// Whether other tasks may keep their rows in it too.
    shared: bool,
}

impl Db {
    fn shown(&self) -> Value {
        let via = match self.way {
            Way::Compose { .. } => "docker",
            Way::File(_) => "file",
            Way::Client { .. } => "address",
        };
        json!({ "id": self.id, "name": self.name, "engine": self.engine.word(), "via": via,
                "ready": self.ready, "note": self.note, "shared": self.shared })
    }
}

/// Reads an address as projects write it: `postgresql+asyncpg://user:pw@db:5432/shop`, `sqlite:///./app.db`.
fn parse_url(url: &str) -> Option<(Engine, Address, String)> {
    let (scheme, rest) = url.trim().split_once(':')?;
    let scheme = scheme.split('+').next().unwrap_or_default().to_ascii_lowercase();
    let engine = match scheme.as_str() {
        "postgres" | "postgresql" => Engine::Postgres,
        "mysql" | "mariadb" => Engine::Mysql,
        "sqlite" | "sqlite3" | "file" => Engine::Sqlite,
        _ => return None,
    };
    if engine == Engine::Sqlite {
        // `sqlite:///app.db` is a path beside the project, `sqlite:////var/app.db` one from the root.
        let path = rest.strip_prefix("///").or_else(|| rest.strip_prefix("//")).unwrap_or(rest);
        let path = path.split('?').next().unwrap_or_default();
        return (!path.is_empty() && path != ":memory:").then(|| (engine, Address::default(), path.to_string()));
    }
    let rest = rest.strip_prefix("//")?;
    let (rest, _) = rest.split_once('?').unwrap_or((rest, ""));
    let (who, at) = rest.rsplit_once('@').unwrap_or(("", rest));
    let (user, password) = who.split_once(':').unwrap_or((who, ""));
    let (place, name) = at.split_once('/').unwrap_or((at, ""));
    let (host, port) = place.rsplit_once(':').unwrap_or((place, ""));
    let address = Address {
        user: unescape(user),
        password: unescape(password),
        host: host.to_string(),
        port: port.to_string(),
        name: name.to_string(),
    };
    Some((engine, address, String::new()))
}

/// Takes the percent signs out of a piece of an address: a password with `@` in it is written `%40`.
fn unescape(text: &str) -> String {
    let bytes = text.as_bytes();
    let (mut out, mut at) = (Vec::with_capacity(bytes.len()), 0);
    while at < bytes.len() {
        let written_out = (bytes[at] == b'%')
            .then(|| bytes.get(at + 1..at + 3))
            .flatten()
            .and_then(|hex| std::str::from_utf8(hex).ok())
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match written_out {
            Some(byte) => {
                out.push(byte);
                at += 3;
            }
            None => {
                out.push(bytes[at]);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Every database of a task, the ones of its compose project first.
fn databases_of(runner: &Runner, place: &Place) -> Vec<Db> {
    let mut found: Vec<Db> = Vec::new();
    let root = place.root.as_path();
    let mut services: HashSet<String> = HashSet::new();

    if let Some(file) = runner::compose_file(root)
        && runner.docker_running().0
        && let Ok(config) = runner.resolved(place, &file)
    {
        let project = place.compose_project();
        let containers = runner.containers(&project, root);
        services.extend(
            config.get("services").and_then(Value::as_object).into_iter().flatten().map(|(name, _)| name.clone()),
        );
        for database in runner::databases(&config, &project) {
            let engine = Engine::of_image(&database.image);
            let running = containers.iter().any(|container| {
                container.get("Service").and_then(Value::as_str) == Some(database.name.as_str())
                    && container.get("State").and_then(Value::as_str) == Some("running")
            });
            let note = match (engine, running) {
                (Engine::Other, _) => {
                    Some(format!("What {} holds cannot be read here.", runner::image_name(&database.image)))
                }
                (_, false) => Some("It is not running. Start it in Run.".to_string()),
                _ => None,
            };
            found.push(Db {
                id: format!("docker:{}", database.name),
                name: format!("{} ({})", database.name, runner::image_name(&database.image)),
                engine,
                way: Way::Compose { service: database.name.clone() },
                ready: running && engine != Engine::Other,
                note,
                shared: database.volumes.iter().any(|volume| !volume.own),
            });
        }
    }

    let mut files: Vec<PathBuf> = Vec::new();
    for (name, url) in place.env.iter().filter(|(name, value)| URL_NAMES.contains(&name.as_str()) && !value.is_empty())
    {
        let Some((engine, address, path)) = parse_url(url) else { continue };
        if engine == Engine::Sqlite {
            let file = root.join(&path);
            if !files.contains(&file) {
                files.push(file);
            }
            continue;
        }
        // An address that points at a service of the compose project is that service, listed already.
        let local = matches!(address.host.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]" | "");
        let listed = found.iter().any(|db| db.engine == engine);
        if services.contains(&address.host) || (local && listed) {
            continue;
        }
        let programs: &[&str] = if engine == Engine::Postgres { &["psql"] } else { &["mysql", "mariadb"] };
        let program = programs.iter().find_map(|program| which::which(program).ok());
        found.push(Db {
            id: format!("env:{name}"),
            name: format!(
                "{} at {} ({name})",
                address.name,
                if address.host.is_empty() { "this computer" } else { &address.host }
            ),
            engine,
            ready: program.is_some(),
            note: program.is_none().then(|| format!("To read it, install {} on this computer.", programs[0])),
            way: Way::Client { program: program.unwrap_or_default(), address },
            // Whose rows these are cannot be told from an address.
            shared: !local,
        });
    }
    for folder in SQLITE_FOLDERS {
        let Ok(listed) = std::fs::read_dir(root.join(folder)) else { continue };
        let mut names: Vec<PathBuf> = listed
            .flatten()
            .map(|one| one.path())
            .filter(|path| path.is_file() && SQLITE_ENDS.iter().any(|end| path.to_string_lossy().ends_with(end)))
            .collect();
        names.sort();
        files.extend(names.into_iter().filter(|path| !files.contains(path)).collect::<Vec<_>>());
    }
    files.dedup();
    for file in files.into_iter().take(6) {
        let name = file.strip_prefix(root).unwrap_or(&file).to_string_lossy().into_owned();
        let there = file.is_file();
        found.push(Db {
            id: format!("file:{name}"),
            name: name.clone(),
            engine: Engine::Sqlite,
            ready: there,
            note: (!there).then(|| "The file is not there yet. The migrations make it.".to_string()),
            way: Way::File(file),
            shared: false,
        });
    }
    found
}

/// What every file of SQLite begins with.
const SQLITE_MAGIC: &[u8; 16] = b"SQLite format 3\0";

/// A file anywhere in the task's folder, as a database, when it is a file of SQLite: told by how
/// it begins, not by its name. An empty file with a name of SQLite counts too: that is a database
/// nothing was put into yet.
fn sqlite_file(root: &Path, name: &str) -> Option<Db> {
    use std::io::Read;
    let file = crate::files::resolve(root, name).ok()?;
    if !file.is_file() {
        return None;
    }
    let mut start = [0u8; 16];
    let read = std::fs::File::open(&file).and_then(|mut opened| opened.read(&mut start)).ok()?;
    let named = SQLITE_ENDS.iter().any(|end| name.ends_with(end));
    if !(read == start.len() && &start == SQLITE_MAGIC || read == 0 && named) {
        return None;
    }
    Some(Db {
        id: format!("file:{name}"),
        name: name.to_string(),
        engine: Engine::Sqlite,
        ready: true,
        note: None,
        way: Way::File(file),
        shared: false,
    })
}

// ----- asking a database -----

/// What a query gave.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Rows {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<String>>,
    /// Whether there were more rows than are given.
    pub more: bool,
    /// What there is to say when no rows came back.
    pub said: Option<String>,
}

/// What a program printed, and how it ended.
struct Ran {
    ok: bool,
    out: Vec<u8>,
    err: String,
}

/// Runs a program to its end, reading at most `most` of what it prints and waiting at most `patience`.
fn run(command: &mut Command, patience: Duration, most: usize) -> Result<Ran> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // A group of its own, so what the program started goes with it when it is stopped.
        command.process_group(0);
    }
    let mut child = command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let read = |mut pipe: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut kept = Vec::new();
            let mut buffer = [0u8; 16 * 1024];
            while let Ok(count) = pipe.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                // Past the limit the rest is read and dropped, so the program is not left waiting.
                let room = most.saturating_sub(kept.len());
                kept.extend_from_slice(&buffer[..count.min(room)]);
            }
            kept
        })
    };
    let out = read(Box::new(child.stdout.take().context("no output")?));
    let err = read(Box::new(child.stderr.take().context("no output")?));
    let deadline = Instant::now() + patience;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if Instant::now() >= deadline {
            #[cfg(unix)]
            // SAFETY: the group was made above for this child alone.
            unsafe {
                libc::killpg(child.id() as i32, libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(15));
    };
    let (out, err) =
        (out.join().unwrap_or_default(), String::from_utf8_lossy(&err.join().unwrap_or_default()).into_owned());
    match status {
        Some(status) => Ok(Ran { ok: status.success(), out, err }),
        None => bail!("It did not end in {} seconds and was stopped", patience.as_secs()),
    }
}

/// Reads what `psql --csv` printed: a line of names, then the rows.
pub fn parse_csv(text: &str) -> Vec<Vec<String>> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    let (mut row, mut cell, mut quoted, mut any) = (Vec::new(), String::new(), false, false);
    let mut signs = text.chars().peekable();
    while let Some(sign) = signs.next() {
        match (quoted, sign) {
            (true, '"') if signs.peek() == Some(&'"') => {
                signs.next();
                cell.push('"');
            }
            (true, '"') => quoted = false,
            (true, other) => cell.push(other),
            (false, '"') => {
                quoted = true;
                any = true;
            }
            (false, ',') => {
                row.push(std::mem::take(&mut cell));
                any = true;
            }
            (false, '\r') => {}
            // Every line is a row: one empty text in the only column is printed as an empty line.
            (false, '\n') => {
                row.push(std::mem::take(&mut cell));
                rows.push(std::mem::take(&mut row));
                any = false;
            }
            (false, other) => cell.push(other),
        }
    }
    if any || !cell.is_empty() {
        row.push(cell);
        rows.push(row);
    }
    rows
}

/// Reads what `mysql --batch` printed: cells between tabs, with a tab or a new line inside a cell written out.
pub fn parse_tsv(text: &str) -> Vec<Vec<String>> {
    text.lines()
        .filter(|line| !line.is_empty())
        .map(|line| {
            line.split('\t')
                .map(|cell| {
                    if cell == "NULL" {
                        return NOTHING.to_string();
                    }
                    let (mut out, mut signs) = (String::with_capacity(cell.len()), cell.chars());
                    while let Some(sign) = signs.next() {
                        match (sign, sign == '\\') {
                            (_, true) => match signs.next() {
                                Some('t') => out.push('\t'),
                                Some('n') => out.push('\n'),
                                Some('0') => out.push('\0'),
                                Some(other) => out.push(other),
                                None => out.push('\\'),
                            },
                            (other, false) => out.push(other),
                        }
                    }
                    out
                })
                .collect()
        })
        .collect()
}

fn rows_of(mut table: Vec<Vec<String>>, most: usize) -> Rows {
    if table.is_empty() {
        return Rows { said: Some("Done. It gave no rows.".into()), ..Rows::default() };
    }
    let columns = table.remove(0);
    let more = table.len() > most;
    table.truncate(most);
    Rows { columns, rows: table, more, said: None }
}

/// What a client complained of, in a line or two, without what it says every time.
fn complaint(text: &str) -> String {
    let lines: Vec<&str> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.to_lowercase().contains("using a password on the command line"))
        // psql repeats the query and points at the place with a caret: the query is on the screen already.
        .filter(|line| !line.starts_with("LINE ") && !line.chars().all(|sign| sign == '^' || sign == ' '))
        .collect();
    let said = lines.iter().take(4).copied().collect::<Vec<_>>().join(" ");
    let said = said.trim_start_matches("psql:").trim().trim_start_matches("ERROR:").trim().to_string();
    let lower = said.to_lowercase();
    if lower.contains("read-only transaction")
        || lower.contains("readonly database")
        || lower.contains("read only transaction")
    {
        return format!("{said}. {READ_ONLY_HINT}");
    }
    if said.is_empty() { "The database refused the query and did not say why".into() } else { said }
}

const PG_SCRIPT: &str = r#"exec psql -X -q -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" -v ON_ERROR_STOP=1 -P "null=∅" --csv -c "$1""#;
const MYSQL_SCRIPT: &str = r#"client=$(command -v mariadb || command -v mysql); exec "$client" -uroot -p"${MYSQL_ROOT_PASSWORD:-$MARIADB_ROOT_PASSWORD}" --batch ${AE_INIT:+--init-command="$AE_INIT"} -e "$1" "${MYSQL_DATABASE:-$MARIADB_DATABASE}""#;
const MYSQL_READ_ONLY: &str = "SET SESSION TRANSACTION READ ONLY";

fn pg_options(write: bool) -> String {
    let patience = format!("-c statement_timeout={}", (QUERY_PATIENCE.as_secs() - 10) * 1000);
    if write { patience } else { format!("{patience} -c default_transaction_read_only=on") }
}

fn sqlite_query(file: &Path, sql: &str, write: bool, most: usize) -> Result<Rows> {
    use rusqlite::types::ValueRef;
    use rusqlite::{Connection, OpenFlags};
    let flags = if write { OpenFlags::SQLITE_OPEN_READ_WRITE } else { OpenFlags::SQLITE_OPEN_READ_ONLY };
    let conn = Connection::open_with_flags(file, flags | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|error| anyhow!("{} could not be opened: {error}", file.display()))?;
    conn.busy_timeout(Duration::from_secs(5))?;
    // A query that goes on for ever is stopped from another thread; when this one is done first, that thread ends.
    let interrupt = conn.get_interrupt_handle();
    let (done, waiting) = std::sync::mpsc::channel::<()>();
    std::thread::spawn(move || {
        if matches!(waiting.recv_timeout(QUERY_PATIENCE), Err(std::sync::mpsc::RecvTimeoutError::Timeout)) {
            interrupt.interrupt();
        }
    });
    let _done = done;
    let said = |error: rusqlite::Error| match error {
        rusqlite::Error::MultipleStatement => anyhow!("One statement at a time, please"),
        other if other.to_string().to_lowercase().contains("interrupt") => {
            anyhow!("The query did not end in {} seconds and was stopped", QUERY_PATIENCE.as_secs())
        }
        other => anyhow!("{}", complaint(&other.to_string())),
    };
    let mut statement = conn.prepare(sql).map_err(said)?;
    let columns: Vec<String> = statement.column_names().map(str::to_string).collect();
    if columns.is_empty() {
        let changed = statement.execute([]).map_err(said)?;
        return Ok(Rows {
            said: Some(format!("Done. {changed} {} changed.", if changed == 1 { "row" } else { "rows" })),
            ..Rows::default()
        });
    }
    let mut rows = Vec::new();
    let mut found = statement.query([]).map_err(said)?;
    let mut more = false;
    while let Some(row) = found.next().map_err(said)? {
        if rows.len() == most {
            more = true;
            break;
        }
        let mut cells = Vec::with_capacity(columns.len());
        for at in 0..columns.len() {
            cells.push(match row.get_ref(at)? {
                ValueRef::Null => NOTHING.to_string(),
                ValueRef::Integer(number) => number.to_string(),
                ValueRef::Real(number) => number.to_string(),
                ValueRef::Text(text) => String::from_utf8_lossy(text).into_owned(),
                ValueRef::Blob(bytes) => format!("({} bytes)", bytes.len()),
            });
        }
        rows.push(cells);
    }
    Ok(Rows { columns, rows, more, said: None })
}

/// Asks a database one thing, for a person to look at: the first rows of the answer.
fn query(runner: &Runner, place: &Place, db: &Db, sql: &str, write: bool) -> Result<Rows> {
    ask(runner, place, db, sql, write, MOST_ROWS)
}

/// Asks a database one thing and gives at most `most` rows of the answer.
fn ask(runner: &Runner, place: &Place, db: &Db, sql: &str, write: bool, most: usize) -> Result<Rows> {
    if !db.ready {
        bail!("{}", db.note.clone().unwrap_or_else(|| format!("{} cannot be asked right now", db.name)));
    }
    let sql = sql.trim();
    if sql.is_empty() {
        bail!("Write a query first");
    }
    let (mut command, csv) = match (&db.way, db.engine) {
        (Way::File(file), _) => return sqlite_query(file, sql.trim_end_matches(';'), write, most),
        (Way::Compose { service }, engine) => {
            let mut command = Command::new(&runner.docker);
            command.args(runner.compose_args(&place.compose_project(), &place.task_id)).args(["exec", "-T"]);
            let script = match engine {
                Engine::Postgres => {
                    command.args(["-e", &format!("PGOPTIONS={}", pg_options(write))]);
                    PG_SCRIPT
                }
                _ => {
                    if !write {
                        command.args(["-e", &format!("AE_INIT={MYSQL_READ_ONLY}")]);
                    }
                    MYSQL_SCRIPT
                }
            };
            command.args([service.as_str(), "sh", "-c", script, "sh", sql]).current_dir(&place.root);
            (command, engine == Engine::Postgres)
        }
        (Way::Client { program, address }, Engine::Postgres) => {
            let mut command = Command::new(program);
            command.args(["-X", "-q", "-v", "ON_ERROR_STOP=1", "-P", &format!("null={NOTHING}"), "--csv", "-c", sql]);
            command.env("PGOPTIONS", pg_options(write)).env("PGCONNECT_TIMEOUT", "5");
            let pairs = [
                ("PGHOST", &address.host),
                ("PGPORT", &address.port),
                ("PGUSER", &address.user),
                ("PGPASSWORD", &address.password),
                ("PGDATABASE", &address.name),
            ];
            command.envs(pairs.into_iter().filter(|(_, value)| !value.is_empty()));
            (command, true)
        }
        (Way::Client { program, address }, _) => {
            let mut command = Command::new(program);
            command.args(["--batch", "--connect-timeout=5"]);
            for (flag, value) in [("-h", &address.host), ("-P", &address.port), ("-u", &address.user)] {
                if !value.is_empty() {
                    command.args([flag, value]);
                }
            }
            if !write {
                command.arg(format!("--init-command={MYSQL_READ_ONLY}"));
            }
            command.args(["-e", sql, &address.name]).env("MYSQL_PWD", &address.password);
            (command, false)
        }
    };
    let ran = run(&mut command, QUERY_PATIENCE, MOST_OUTPUT)
        .map_err(|error| anyhow!("The query could not be run: {error}"))?;
    if !ran.ok {
        bail!("{}", runner::env::scrub(&complaint(&ran.err), &place.secrets));
    }
    let text = String::from_utf8_lossy(&ran.out);
    Ok(rows_of(if csv { parse_csv(&text) } else { parse_tsv(&text) }, most))
}

// ----- the tables -----

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Column {
    pub name: String,
    pub kind: String,
    /// Whether it may hold nothing.
    pub nullable: bool,
    pub default: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Index {
    pub name: String,
    /// The columns it is on, or how the database itself writes it.
    pub on: String,
    pub unique: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Table {
    pub name: String,
    pub columns: Vec<Column>,
    pub indexes: Vec<Index>,
}

const PG_COLUMNS: &str = "select table_name, column_name, case when character_maximum_length is not null then data_type || '(' || character_maximum_length || ')' else data_type end, is_nullable, coalesce(column_default, '') from information_schema.columns where table_schema = any(current_schemas(false)) order by table_name, ordinal_position";
const PG_INDEXES: &str = "select tablename, indexname, indexdef, '' from pg_indexes where schemaname = any(current_schemas(false)) order by tablename, indexname";
const MYSQL_COLUMNS: &str = "select table_name, column_name, column_type, is_nullable, coalesce(column_default, '') from information_schema.columns where table_schema = database() order by table_name, ordinal_position";
const MYSQL_INDEXES: &str = "select table_name, index_name, group_concat(column_name order by seq_in_index), non_unique from information_schema.statistics where table_schema = database() group by table_name, index_name, non_unique order by table_name, index_name";
const SQLITE_COLUMNS: &str = "select m.name, p.name, p.type, case when p.\"notnull\" = 0 then 'YES' else 'NO' end, coalesce(p.dflt_value, '') from sqlite_master m join pragma_table_info(m.name) p where m.type = 'table' and m.name not like 'sqlite_%' order by m.name, p.cid";
const SQLITE_INDEXES: &str = "select m.name, l.name, (select group_concat(name) from pragma_index_info(l.name)), case when l.\"unique\" = 1 then '0' else '1' end from sqlite_master m join pragma_index_list(m.name) l where m.type = 'table' and m.name not like 'sqlite_%' order by m.name, l.name";

/// Every table of a database with its columns and indexes.
fn schema(runner: &Runner, place: &Place, db: &Db) -> Result<Vec<Table>> {
    let (columns, indexes) = match db.engine {
        Engine::Postgres => (PG_COLUMNS, PG_INDEXES),
        Engine::Mysql => (MYSQL_COLUMNS, MYSQL_INDEXES),
        Engine::Sqlite => (SQLITE_COLUMNS, SQLITE_INDEXES),
        Engine::Other => bail!("{}", db.note.clone().unwrap_or_default()),
    };
    let mut tables: BTreeMap<String, Table> = BTreeMap::new();
    // Every column of every table is wanted here, not the first screenful.
    let all = |sql: &str| -> Result<Vec<Vec<String>>> {
        let found = ask(runner, place, db, sql, false, MOST_SCHEMA_ROWS)?;
        if found.more {
            bail!("{} has more tables than can be read here", db.name);
        }
        Ok(found.rows)
    };
    for row in all(columns)? {
        let [table, name, kind, nullable, default] = &row[..] else { continue };
        let table = tables.entry(table.clone()).or_insert_with(|| Table {
            name: table.clone(),
            columns: vec![],
            indexes: vec![],
        });
        table.columns.push(Column {
            name: name.clone(),
            kind: kind.to_lowercase(),
            nullable: nullable.eq_ignore_ascii_case("yes"),
            default: if default == NOTHING { String::new() } else { default.clone() },
        });
    }
    for row in all(indexes)? {
        let [table, name, on, not_unique] = &row[..] else { continue };
        let Some(table) = tables.get_mut(table) else { continue };
        // Postgres writes the whole index out; what is worth showing of it is what comes after "USING".
        let unique = if db.engine == Engine::Postgres { on.starts_with("CREATE UNIQUE") } else { not_unique == "0" };
        let on = on.split_once(" USING ").map_or(on.as_str(), |(_, rest)| rest).to_string();
        table.indexes.push(Index { name: name.clone(), on, unique });
    }
    Ok(tables.into_values().collect())
}

/// What differs between the tables at two moments, a sentence each.
pub fn schema_changes(before: &[Table], after: &[Table]) -> Vec<String> {
    let mut said = Vec::new();
    let find = |tables: &'_ [Table], name: &str| tables.iter().position(|table| table.name == name);
    for table in after {
        let Some(was) = find(before, &table.name).map(|at| &before[at]) else {
            let columns = table.columns.len();
            said.push(format!(
                "Table `{}` is new, with {columns} {}",
                table.name,
                if columns == 1 { "column" } else { "columns" }
            ));
            continue;
        };
        for column in &table.columns {
            let place = format!("`{}.{}`", table.name, column.name);
            match was.columns.iter().find(|one| one.name == column.name) {
                None => said.push(format!(
                    "{place} is new: {}{}{}",
                    column.kind,
                    if column.nullable { "" } else { ", never empty" },
                    if column.default.is_empty() { String::new() } else { format!(", {} by default", column.default) }
                )),
                Some(old) => {
                    if old.kind != column.kind {
                        said.push(format!("{place} is now {} (it was {})", column.kind, old.kind));
                    }
                    if old.nullable != column.nullable {
                        said.push(format!(
                            "{place} {}",
                            if column.nullable { "may be empty now" } else { "may no longer be empty" }
                        ));
                    }
                    if old.default != column.default {
                        let now = if column.default.is_empty() { "nothing" } else { &column.default };
                        said.push(format!("{place} is now {now} by default"));
                    }
                }
            }
        }
        for column in was.columns.iter().filter(|old| !table.columns.iter().any(|one| one.name == old.name)) {
            said.push(format!("`{}.{}` is gone", table.name, column.name));
        }
        for index in table.indexes.iter().filter(|index| !was.indexes.iter().any(|old| old.name == index.name)) {
            said.push(format!("Index `{}` on `{}` is new", index.name, table.name));
        }
        for index in was.indexes.iter().filter(|old| !table.indexes.iter().any(|index| index.name == old.name)) {
            said.push(format!("Index `{}` on `{}` is gone", index.name, table.name));
        }
    }
    for table in before.iter().filter(|table| find(after, &table.name).is_none()) {
        said.push(format!("Table `{}` is gone", table.name));
    }
    said
}

// ----- the migrations of a task -----

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Migration {
    path: String,
    /// What it is called: its file, or its folder, without the ending.
    name: String,
    /// "added", "modified" or "deleted", against where the task's branch started; "unchanged" for
    /// one the task left alone.
    change: &'static str,
    steps: Vec<Step>,
    /// Whether it says how to take itself back. `None` when its text does not tell.
    way_back: Option<bool>,
    /// What its way back does, where it is written. `None` when it writes none, or it is not read.
    back: Option<Back>,
}

/// The text of a file of the project, or nothing when it is not there or too long to read.
fn short_text(file: &Path) -> String {
    match std::fs::metadata(file).is_ok_and(|meta| meta.len() <= MAX_MIGRATION) {
        true => std::fs::read_to_string(file).unwrap_or_default(),
        false => String::new(),
    }
}

/// The file a migration's way back is written in, for the tools that keep it in a file of its own.
fn back_file(tool: &Tool, path: &str) -> Option<String> {
    match tool.kind {
        "migrate" => path.strip_suffix(".up.sql").map(|stem| format!("{stem}.down.sql")),
        "diesel" => path.strip_suffix("/up.sql").map(|folder| format!("{folder}/down.sql")),
        _ => None,
    }
}

/// One migration, read from its file: its steps, and its way back.
fn read_migration(root: &Path, tool: &Tool, path: &str, change: &'static str) -> Migration {
    let name = migrations::short_name(path);
    if change == "deleted" {
        return Migration { path: path.to_string(), name, change, steps: Vec::new(), way_back: None, back: None };
    }
    let text = short_text(&root.join(path));
    let (back, way_back) = match back_file(tool, path) {
        Some(down) => {
            let there = root.join(&down).is_file();
            let written = short_text(&root.join(&down));
            let back = there.then(|| Back { steps: migrations::read_sql(&written), path: Some(down), line: Some(1) });
            (back, Some(there && !written.trim().is_empty()))
        }
        None => (migrations::read_back(path, &text), migrations::has_way_back(path, &text)),
    };
    Migration { steps: migrations::read(path, &text), way_back, back, path: path.to_string(), name, change }
}

/// One migration of the project, as it is listed beside the tables.
#[derive(Debug, Clone, Serialize)]
struct Listed {
    path: String,
    name: String,
    /// How the task changed it: "added", "modified" or "deleted"; `None` for one it left alone.
    change: Option<&'static str>,
    /// The one it runs after, by its path, when that is known: Alembic names it in the file, the
    /// tools that run their migrations in the order of their names run it after the one before.
    after: Option<String>,
}

/// Alembic's migrations in the order it runs them: each after the revisions it names as the ones
/// it comes after. Among those ready at once, and for what names no revision, the order of names.
fn alembic_order(root: &Path, paths: &[String]) -> Vec<(String, Option<String>)> {
    let read: Vec<(Option<String>, Vec<String>)> =
        paths.iter().map(|path| migrations::alembic_revisions(&short_text(&root.join(path)))).collect();
    let by_revision: std::collections::HashMap<&str, usize> =
        read.iter().enumerate().filter_map(|(at, (own, _))| own.as_deref().map(|own| (own, at))).collect();
    let mut done = vec![false; paths.len()];
    let mut order: Vec<usize> = Vec::with_capacity(paths.len());
    while let Some(next) = (0..paths.len()).find(|&at| {
        !done[at] && read[at].1.iter().all(|before| by_revision.get(before.as_str()).is_none_or(|&other| done[other]))
    }) {
        done[next] = true;
        order.push(next);
    }
    // Revisions that wait on each other in a circle are listed by name after the rest.
    order.extend((0..paths.len()).filter(|at| !done[*at]));
    order
        .into_iter()
        .map(|at| {
            let after =
                read[at].1.first().and_then(|before| by_revision.get(before.as_str())).map(|&j| paths[j].clone());
            (paths[at].clone(), after)
        })
        .collect()
}

/// Every migration of the project in the task's folder, in the order the tool runs them, with the
/// ones the task changed marked. Those it removed are listed where their names put them.
fn listed(root: &Path, tool: &Tool, own: &[Migration]) -> Vec<Listed> {
    let mut args = vec!["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
    if !tool.folder.is_empty() {
        args.extend(["--", tool.folder.as_str()]);
    }
    let mut paths: Vec<String> = gitops::git(root, &args)
        .unwrap_or_default()
        .split('\0')
        .filter(|path| !path.is_empty() && tool.owns(path) && root.join(path).is_file())
        .map(str::to_string)
        .collect();
    paths.sort();
    paths.dedup();
    paths.truncate(MOST_LISTED);
    let gone: Vec<String> = own.iter().filter(|one| one.change == "deleted").map(|one| one.path.clone()).collect();
    let ordered: Vec<(String, Option<String>)> = match tool.kind {
        "alembic" => {
            let mut ordered = alembic_order(root, &paths);
            ordered.extend(gone.into_iter().map(|path| (path, None)));
            ordered
        }
        kind => {
            paths.extend(gone);
            paths.sort();
            // Django runs a migration after the ones it names; one app's are not after another's.
            let by_name = kind != "django";
            paths
                .iter()
                .enumerate()
                .map(|(at, path)| (path.clone(), (by_name && at > 0).then(|| paths[at - 1].clone())))
                .collect()
        }
    };
    ordered
        .into_iter()
        .map(|(path, after)| Listed {
            name: migrations::short_name(&path),
            change: own.iter().find(|one| one.path == path).map(|one| one.change),
            after,
            path,
        })
        .collect()
}

fn up_key(project_id: &str) -> String {
    format!("project.{project_id}.db.up")
}

fn down_key(project_id: &str) -> String {
    format!("project.{project_id}.db.down")
}

/// The migrations of a task and the commands that run them.
struct Plan {
    tool: Option<Tool>,
    up: String,
    down: String,
    migrations: Vec<Migration>,
    note: Option<String>,
    /// The branch the task's branch started from, when it is known.
    base: Option<String>,
}

fn plan(manager: &Manager, place: &Place, project_id: &str) -> Result<Plan> {
    let root = place.root.as_path();
    let task = manager.store().task(&place.task_id)?;
    let kept = |key: String| manager.store().setting(&key).ok().flatten().unwrap_or_default();
    let (set_up, set_down) = (kept(up_key(project_id)), kept(down_key(project_id)));
    let tool = migrations::detect(root);
    let mut found: Vec<Migration> = Vec::new();
    let mut note = None;
    let base = task.branch.as_ref().and_then(|_| gitops::resolve_base(root, task.base_branch.as_deref()));
    let start = base.as_ref().and_then(|base| gitops::fork_point(root, base));
    match (&tool, &start) {
        (None, _) => {}
        (Some(_), None) => {
            note = Some("This task has no base branch, so its own migrations cannot be told from the rest.".into());
        }
        (Some(tool), Some(start)) => {
            for (path, change) in gitops::changed_since(root, start)?.into_iter().filter(|(path, _)| tool.owns(path)) {
                found.push(read_migration(root, tool, &path, change));
            }
        }
    }
    let added = found.iter().filter(|one| one.change == "added").count();
    // Only what the task added is ever taken back: with nothing added there is no way back to try,
    // and "the last one" would be a migration of somebody else.
    let mut down = match (&tool, added) {
        (None, _) | (Some(_), 0) => String::new(),
        // Knex takes back one migration at a time, or a whole batch, which may be every migration there is.
        (Some(tool), count) if tool.kind == "knex" => vec![tool.down.as_str(); count].join(" && "),
        (Some(tool), count) => tool.down.replace("{n}", &count.to_string()),
    };
    // Django takes an app back to a migration by name: the last one each app had where the branch started.
    if let (Some(tool), Some(start)) = (tool.as_ref().filter(|tool| tool.kind == "django"), &start) {
        let mut apps: BTreeMap<String, String> = BTreeMap::new();
        for one in found.iter().filter(|one| one.change == "added") {
            let Some((folder, _)) = one.path.rsplit_once('/') else { continue };
            let Some(app) = folder.strip_suffix("/migrations").and_then(|app| app.rsplit('/').next()) else { continue };
            let last = gitops::names_at(root, start, folder)
                .iter()
                .filter_map(|name| migrations::django_number(name).map(str::to_string))
                .max();
            apps.insert(app.to_string(), last.unwrap_or_else(|| "zero".into()));
        }
        let manage = tool.up.trim_end_matches("migrate").trim_end();
        down = apps.iter().map(|(app, to)| format!("{manage} migrate {app} {to}")).collect::<Vec<_>>().join(" && ");
    }
    Ok(Plan {
        up: if set_up.is_empty() { tool.as_ref().map(|tool| tool.up.clone()).unwrap_or_default() } else { set_up },
        // The project's own way back stands in for the tool's, under the same rule.
        down: if set_down.is_empty() || (tool.is_some() && start.is_some() && added == 0) { down } else { set_down },
        note: note.or_else(|| {
            (tool.is_some() && start.is_some() && added == 0)
                .then(|| "This task added no migrations of its own, so a trial takes nothing back.".to_string())
        }),
        tool,
        migrations: found,
        base: start.and(base),
    })
}

// ----- the trial -----

/// One run of a migration command.
#[derive(Debug, Serialize)]
struct TrialStep {
    /// "up", "down" or "up again".
    name: &'static str,
    command: String,
    ok: bool,
    /// The end of what it printed.
    output: String,
    took: u64,
}

/// The tasks whose migrations are being tried right now: one trial at a time on one database.
fn trying() -> &'static Mutex<HashSet<String>> {
    static TRYING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    TRYING.get_or_init(Mutex::default)
}

struct Trying(String);

impl Drop for Trying {
    fn drop(&mut self) {
        trying().lock().unwrap().remove(&self.0);
    }
}

fn migrate(place: &Place, folder: &Path, name: &'static str, line: &str) -> TrialStep {
    let started = Instant::now();
    let mut command = Command::new("sh");
    command
        .args(["-c", &format!("( {line} ) 2>&1")])
        .current_dir(folder)
        .envs(place.env.iter().map(|(name, value)| (name, value)));
    let (ok, output) = match run(&mut command, MIGRATE_PATIENCE, MOST_OUTPUT) {
        Ok(ran) => (ran.ok, String::from_utf8_lossy(&ran.out).into_owned()),
        Err(error) => (false, format!("{error:#}")),
    };
    let output = crate::terminals::strip_codes(&runner::env::scrub(output.trim(), &place.secrets));
    let cut = output.len().saturating_sub(MOST_SAID);
    let from = (cut..=output.len()).find(|at| output.is_char_boundary(*at)).unwrap_or(output.len());
    TrialStep {
        name,
        command: line.to_string(),
        ok,
        output: output[from..].to_string(),
        took: started.elapsed().as_millis() as u64,
    }
}

/// Runs the task's migrations on its own database, takes them back and runs them again.
fn try_migrations(
    manager: &Manager,
    runner: &Runner,
    place: &Place,
    project_id: &str,
    database: Option<&str>,
) -> Result<Value> {
    let plan = plan(manager, place, project_id)?;
    if plan.up.is_empty() {
        bail!("No command that runs the migrations is known for this project. Give one under Set up.");
    }
    let found = databases_of(runner, place);
    let db = match database {
        Some(id) => Some(found.iter().find(|db| db.id == id).ok_or_else(|| anyhow!("This task has no database {id}"))?),
        None => found.iter().find(|db| db.ready),
    };
    // The commands go wherever the task's environment points, whichever database is looked at:
    // an address there that is not on this computer is refused as well.
    let elsewhere = found.iter().find(|db| db.shared && matches!(db.way, Way::Client { .. }));
    if let Some(shared) = db.filter(|db| db.shared).or(elsewhere) {
        bail!(
            "{} may hold the rows of other tasks too, and a trial takes migrations back, which loses what they added. \
             It is not tried from here.",
            shared.name
        );
    }
    if !trying().lock().unwrap().insert(place.task_id.clone()) {
        bail!("The migrations of this task are being tried already");
    }
    let _guard = Trying(place.task_id.clone());
    let folder = place.root.join(plan.tool.as_ref().map(|tool| tool.folder.as_str()).unwrap_or_default());
    // The tables as they stand at a moment; `None` when there is no database to look at.
    let look = || {
        db.filter(|db| db.ready || matches!(db.way, Way::File(_))).and_then(|db| {
            // A file of SQLite that the migrations have not made yet is a database with no tables.
            if let Way::File(file) = &db.way
                && !file.is_file()
            {
                return Some(Vec::new());
            }
            let ready = Db { ready: true, ..db.clone() };
            schema(runner, place, &ready).ok()
        })
    };

    let mut steps = Vec::new();
    let at_start = look();
    steps.push(migrate(place, &folder, "up", &plan.up));
    let mut result =
        json!({ "database": db.map(|db| db.name.clone()), "does": null, "back": null, "left": [], "again": null });
    if !steps[0].ok {
        result["steps"] = json!(steps);
        return Ok(result);
    }
    let at_head = look();
    let mut base = at_start.clone();
    if !plan.down.is_empty() {
        steps.push(migrate(place, &folder, "down", &plan.down));
        if steps[1].ok {
            let taken_back = look();
            // Whether taking them back undid them can be told only when they were not applied before the trial.
            if let (Some(start), Some(head), Some(back)) = (&at_start, &at_head, &taken_back) {
                let left = schema_changes(start, back);
                // Taken back further than the start means some of them were in already: then only
                // things are missing against the start, and whether the way back is clean is not known.
                let before_start = !left.is_empty() && left.iter().all(|line| line.ends_with(" is gone"));
                let verdict = match (start == head || before_start, left.is_empty()) {
                    (true, _) => "unknown",
                    (false, true) => "same",
                    (false, false) => "differs",
                };
                result["back"] = json!(verdict);
                result["left"] = json!(if verdict == "differs" { left } else { Vec::new() });
            }
            base = taken_back;
            steps.push(migrate(place, &folder, "up again", &plan.up));
            if steps[2].ok
                && let (Some(head), Some(again)) = (&at_head, look())
            {
                result["again"] = json!(*head == again);
            }
        }
    }
    if let (Some(base), Some(head)) = (&base, &at_head) {
        result["does"] = json!(schema_changes(base, head));
    }
    result["steps"] = json!(steps);
    Ok(result)
}

// ----- the commands -----

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

/// Where the snapshot of a project is kept, or the words that ask for a place.
fn snapshot_path(manager: &Manager, project_id: &str) -> Result<PathBuf> {
    match manager.store().setting(&snapshot::key(project_id))?.filter(|at| !at.is_empty()) {
        Some(at) => Ok(PathBuf::from(at)),
        None => {
            bail!("Say where the snapshot of this project is kept first, under Set up: a path outside the project.")
        }
    }
}

/// A database that is a PostgreSQL, or why what was asked cannot be done with it.
fn postgres(db: Db, what: &str) -> Result<Db> {
    if db.engine != Engine::Postgres {
        bail!("{what} for PostgreSQL only so far, and {} is not one", db.name);
    }
    Ok(db)
}

fn handle(manager: &Manager, runner: &Runner, method: &str, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let (place, project_id) = runner::place_of(manager, task_id)?;
    let one = |id: &str| -> Result<Db> {
        databases_of(runner, &place)
            .into_iter()
            .find(|db| db.id == id)
            // A file of SQLite that is opened from the tree need not lie where databases are looked for.
            .or_else(|| id.strip_prefix("file:").and_then(|name| sqlite_file(&place.root, name)))
            .ok_or_else(|| anyhow!("This task has no database {id}"))
    };
    match method {
        "db.get" => {
            let plan = plan(manager, &place, &project_id)?;
            let kept = |key: String| manager.store().setting(&key).ok().flatten().unwrap_or_default();
            let at = kept(snapshot::key(&project_id));
            let listed = plan.tool.as_ref().map(|tool| listed(&place.root, tool, &plan.migrations)).unwrap_or_default();
            Ok(json!({
                "tool": plan.tool,
                "up": plan.up,
                "down": plan.down,
                "migrations": plan.migrations,
                "listed": listed,
                "base": plan.base,
                "note": plan.note,
                "databases": databases_of(runner, &place).iter().map(Db::shown).collect::<Vec<_>>(),
                "snapshot": (!at.is_empty()).then(|| snapshot::kept(Path::new(&at))),
                // Tests that erase data leave nothing to measure on: said beside the snapshot.
                "erasers": snapshot::erasers(&place.root),
                // What was done about the snapshot when this task was first started, if the project says to.
                "filled": fill::done(manager, task_id),
                "settings": {
                    "up": kept(up_key(&project_id)), "down": kept(down_key(&project_id)), "snapshot": at,
                    "snapshotOnStart": kept(fill::switch_key(&project_id)) == "on"
                }
            }))
        }
        "db.set" => {
            for (name, key) in [("up", up_key(&project_id)), ("down", down_key(&project_id))] {
                if let Some(line) = params.get(name).and_then(Value::as_str).map(str::trim) {
                    if line.len() > 2000 || line.contains('\n') {
                        bail!("A command is one line");
                    }
                    manager.store().set_setting(&key, (!line.is_empty()).then_some(line))?;
                }
            }
            if let Some(given) = params.get("snapshot").and_then(Value::as_str).map(str::trim) {
                let at = match given.is_empty() {
                    true => None,
                    false => {
                        let project =
                            manager.store().project(&project_id).ok().map(|project| PathBuf::from(project.path));
                        let mut keep_out_of = vec![place.root.as_path()];
                        keep_out_of.extend(project.as_deref());
                        Some(snapshot::place(given, &keep_out_of)?.to_string_lossy().into_owned())
                    }
                };
                manager.store().set_setting(&snapshot::key(&project_id), at.as_deref())?;
            }
            // Whether the snapshot goes into the new database of a task by itself. Off until it is switched on.
            if let Some(on) = params.get("snapshotOnStart").and_then(Value::as_bool) {
                manager.store().set_setting(&fill::switch_key(&project_id), on.then_some("on"))?;
            }
            Ok(json!({}))
        }
        "db.schema" => {
            let db = one(text(params, "database")?)?;
            let tables = schema(runner, &place, &db)?;
            // How large each table is, as PostgreSQL's catalogue has it. The tables are worth as much without.
            let sizes = (db.engine == Engine::Postgres)
                .then(|| catalogue::tables(&|sql| ask(runner, &place, &db, sql, false, MOST_SCHEMA_ROWS)).ok())
                .flatten();
            Ok(json!({ "tables": tables, "sizes": sizes }))
        }
        "db.migration" => {
            let path = text(params, "path")?;
            let tool = migrations::detect(&place.root)
                .ok_or_else(|| anyhow!("No migration tool was found in this project"))?;
            if !tool.owns(path) {
                bail!("{path} is not a migration of {}", tool.name);
            }
            crate::files::resolve(&place.root, path)?;
            Ok(json!(read_migration(&place.root, &tool, path, "unchanged")))
        }
        "db.query" => {
            let write = params.get("write").and_then(Value::as_bool).unwrap_or(false);
            let started = Instant::now();
            let rows = query(runner, &place, &one(text(params, "database")?)?, text(params, "sql")?, write)?;
            let mut answer = json!(rows);
            answer["took"] = json!(started.elapsed().as_millis() as u64);
            Ok(answer)
        }
        "db.try" => {
            try_migrations(manager, runner, &place, &project_id, params.get("database").and_then(Value::as_str))
        }
        "db.keepSnapshot" => {
            let at = snapshot_path(manager, &project_id)?;
            Ok(json!(snapshot::take(runner, &place, &one(text(params, "database")?)?, &at)?))
        }
        "db.restore" => {
            let at = snapshot_path(manager, &project_id)?;
            let db = one(text(params, "database")?)?;
            // Everything the database holds is replaced: that is said, and asked for, before it is done.
            if params.get("sure").and_then(Value::as_bool) != Some(true) {
                bail!("Putting the snapshot back replaces everything {} holds. Say that you are sure.", db.name);
            }
            if !trying().lock().unwrap().insert(place.task_id.clone()) {
                bail!("The database of this task is being worked on already");
            }
            let _guard = Trying(place.task_id.clone());
            snapshot::restore(runner, &place, &db, &at)?;
            // The snapshot has the tables of the day it was taken: the migrations bring them to this branch.
            let plan = plan(manager, &place, &project_id)?;
            let mut steps = Vec::new();
            if !plan.up.is_empty() {
                let folder = place.root.join(plan.tool.as_ref().map(|tool| tool.folder.as_str()).unwrap_or_default());
                steps.push(migrate(&place, &folder, "up", &plan.up));
            }
            Ok(json!({ "database": db.name, "ok": steps.iter().all(|step| step.ok), "steps": steps }))
        }
        "db.catalogue" => {
            let db = postgres(one(text(params, "database")?)?, "The catalogue is read")?;
            let found = catalogue::read(&|sql| ask(runner, &place, &db, sql, false, MOST_SCHEMA_ROWS))?;
            Ok(json!(found))
        }
        "db.explain" => {
            // The database named, or the one PostgreSQL of the task that can be asked: a query from a
            // trace does not say which database it went to.
            let db = match params.get("database").and_then(Value::as_str).filter(|id| !id.is_empty()) {
                Some(id) => postgres(one(id)?, "A plan is read")?,
                None => {
                    let mut ready =
                        databases_of(runner, &place).into_iter().filter(|db| db.engine == Engine::Postgres && db.ready);
                    match (ready.next(), ready.next()) {
                        (Some(only), None) => only,
                        (None, _) => bail!(
                            "This task has no PostgreSQL that can be asked right now. A plan is read for PostgreSQL only so far."
                        ),
                        (Some(_), Some(_)) => bail!(
                            "This task has more than one database. Explain the query in the Database view, where one is picked."
                        ),
                    }
                }
            };
            let analyze = params.get("analyze").and_then(Value::as_bool).unwrap_or(false);
            let sql = text(params, "sql")?;
            let question = explain::question(sql, analyze)?;
            let generic = question.starts_with("set ");
            let answer = ask(runner, &place, &db, &question, false, 4)?;
            let plan =
                answer.rows.first().and_then(|row| row.first()).ok_or_else(|| anyhow!("The database gave no plan"))?;
            // How large each table is tells a whole reading that matters from one that does not.
            let sizes =
                catalogue::sizes(&|sql| ask(runner, &place, &db, sql, false, MOST_SCHEMA_ROWS)).unwrap_or_default();
            let mut read = json!(explain::read(plan, &sizes, generic)?);
            read["database"] = json!(db.id);
            Ok(read)
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// The commands of the Database view.
///
/// - `db.get { taskId }` gives the migration tool, the task's migrations read step by step, and its databases.
/// - `db.set { taskId, up?, down?, snapshot? }` keeps the project's own commands for running the
///   migrations, and where its snapshot of data is.
/// - `db.schema { taskId, database }` gives the tables, and for PostgreSQL how large each is.
/// - `db.migration { taskId, path }` reads one migration of the project, the task's own or not.
/// - `db.query { taskId, database, sql, write? }` gives rows.
/// - `db.try { taskId, database? }` runs the migrations, takes them back and runs them again.
/// - `db.keepSnapshot { taskId, database }` writes what a database holds into the project's snapshot.
/// - `db.restore { taskId, database, sure }` puts the snapshot into a database in place of what it
///   holds, then runs the migrations over it.
/// - `db.catalogue { taskId, database }` gives the sizes of the tables and what the catalogue shows.
/// - `db.explain { taskId, sql, database?, analyze? }` gives the plan of a query, read. With
///   `analyze` the query is run for real, in a session that cannot write.
///
/// They wait for programs, so they run off the event loop.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let (manager, runner) = (state.manager.clone(), state.runner.clone());
    let (method, params) = (method.to_string(), params.clone());
    tokio::task::spawn_blocking(move || handle(&manager, &runner, &method, &params)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_is_read_the_ways_projects_write_it() {
        let (engine, address, _) =
            parse_url("postgresql+asyncpg://shop:p%40ss@db:5432/shop_dev?sslmode=disable").unwrap();
        assert_eq!(engine, Engine::Postgres);
        assert_eq!(
            address,
            Address {
                user: "shop".into(),
                password: "p@ss".into(),
                host: "db".into(),
                port: "5432".into(),
                name: "shop_dev".into()
            }
        );
        let (engine, address, _) = parse_url("mysql://root@localhost/shop").unwrap();
        assert_eq!(
            (engine, address.user.as_str(), address.host.as_str(), address.port.as_str()),
            (Engine::Mysql, "root", "localhost", "")
        );
        assert_eq!(parse_url("sqlite:///./app.db").unwrap().2, "./app.db");
        assert_eq!(parse_url("sqlite:////var/data/app.db").unwrap().2, "/var/data/app.db");
        assert_eq!(parse_url("file:./dev.db?mode=rwc").unwrap().2, "./dev.db");
        assert!(parse_url("sqlite://:memory:").is_none());
        assert!(parse_url("redis://localhost:6379/0").is_none());
    }

    #[test]
    fn what_the_clients_print_is_read_cell_by_cell() {
        let csv = "id,note,at\n1,\"a, \"\"quoted\"\"\nline\",∅\n2,,2026-11-14\n";
        assert_eq!(
            parse_csv(csv),
            [vec!["id", "note", "at"], vec!["1", "a, \"quoted\"\nline", "∅"], vec!["2", "", "2026-11-14"]]
        );
        assert_eq!(
            parse_tsv("id\tnote\n1\ta\\tb\\nc\n2\tNULL\n"),
            [vec!["id", "note"], vec!["1", "a\tb\nc"], vec!["2", "∅"]]
        );
        // One empty text in the only column is a row, printed as an empty line.
        assert_eq!(parse_csv("note\n\na\n∅\n"), [vec!["note"], vec![""], vec!["a"], vec!["∅"]]);
        let rows = rows_of(parse_csv("n\n1\n2\n"), 500);
        assert_eq!((rows.columns, rows.rows.len(), rows.more), (vec!["n".to_string()], 2, false));
        assert_eq!(rows_of(Vec::new(), 500).said.as_deref(), Some("Done. It gave no rows."));
        assert!(rows_of(parse_csv("n\n1\n2\n"), 1).more);
    }

    #[test]
    fn a_refusal_to_write_says_how_to_allow_it() {
        let said = complaint("psql:<stdin>:1: ERROR:  cannot execute UPDATE in a read-only transaction\n");
        assert!(
            said.starts_with("<stdin>:1: ERROR:  cannot execute UPDATE") || said.starts_with("cannot execute UPDATE"),
            "{said}"
        );
        assert!(said.ends_with(READ_ONLY_HINT));
        let wrong =
            "ERROR:  relation \"nowhere\" does not exist\nLINE 1: select * from nowhere\n                      ^\n";
        assert_eq!(complaint(wrong), "relation \"nowhere\" does not exist");
        assert_eq!(
            complaint(
                "mysql: [Warning] Using a password on the command line interface can be insecure.\nERROR 1146 (42S02): Table 'shop.x' doesn't exist"
            ),
            "ERROR 1146 (42S02): Table 'shop.x' doesn't exist"
        );
    }

    fn table(name: &str, columns: &[(&str, &str, bool)], indexes: &[&str]) -> Table {
        Table {
            name: name.into(),
            columns: columns
                .iter()
                .map(|(name, kind, nullable)| Column {
                    name: (*name).into(),
                    kind: (*kind).into(),
                    nullable: *nullable,
                    default: String::new(),
                })
                .collect(),
            indexes: indexes
                .iter()
                .map(|name| Index { name: (*name).into(), on: String::new(), unique: false })
                .collect(),
        }
    }

    #[test]
    fn alembic_migrations_are_put_in_the_order_of_the_revisions_they_name() {
        let dir = std::env::temp_dir().join(format!("ae-alembic-order-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("versions")).unwrap();
        // Names that sort the other way round from the order they run in, and a branch merged again.
        let files = [
            ("versions/a1_start.py", "revision = 'a1'\ndown_revision = None\n"),
            ("versions/b9_orders.py", "revision: str = 'b9'\ndown_revision: Union[str, None] = 'a1'\n"),
            ("versions/a7_refunds.py", "revision = 'a7'\ndown_revision = 'b9'\n"),
            ("versions/a5_customers.py", "revision = 'a5'\ndown_revision = 'b9'\n"),
            ("versions/a0_merge.py", "revision = 'a0'\ndown_revision = ('a7', 'a5')\n"),
        ];
        for (path, text) in files {
            std::fs::write(dir.join(path), text).unwrap();
        }
        let mut paths: Vec<String> = files.iter().map(|(path, _)| path.to_string()).collect();
        paths.sort();
        let order: Vec<(String, Option<String>)> = alembic_order(&dir, &paths);
        let short = |path: &str| path.trim_start_matches("versions/").to_string();
        assert_eq!(
            order.iter().map(|(path, after)| (short(path), after.as_deref().map(short))).collect::<Vec<_>>(),
            [
                ("a1_start.py".to_string(), None),
                ("b9_orders.py".to_string(), Some("a1_start.py".to_string())),
                ("a5_customers.py".to_string(), Some("b9_orders.py".to_string())),
                ("a7_refunds.py".to_string(), Some("b9_orders.py".to_string())),
                ("a0_merge.py".to_string(), Some("a7_refunds.py".to_string())),
            ]
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_tables_at_two_moments_are_compared_in_sentences() {
        let before = [
            table(
                "orders",
                &[("id", "integer", false), ("total", "numeric", true), ("state", "text", true)],
                &["ix_state"],
            ),
            table("carts", &[("id", "integer", false)], &[]),
        ];
        let after = [
            table("gifts", &[("id", "integer", false)], &[]),
            table(
                "orders",
                &[("id", "bigint", false), ("state", "text", false), ("count", "integer", false)],
                &["ix_count"],
            ),
        ];
        assert_eq!(
            schema_changes(&before, &after),
            [
                "Table `gifts` is new, with 1 column",
                "`orders.id` is now bigint (it was integer)",
                "`orders.state` may no longer be empty",
                "`orders.count` is new: integer, never empty",
                "`orders.total` is gone",
                "Index `ix_count` on `orders` is new",
                "Index `ix_state` on `orders` is gone",
                "Table `carts` is gone",
            ]
        );
        assert!(schema_changes(&before, &before).is_empty());
    }
}
