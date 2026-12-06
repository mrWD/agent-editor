//! A snapshot of data worth measuring on: taken from one database, put back into another.
//!
//! How long a request takes on an empty database says nothing. And one
//! database for every task does not work: each task has tables of its own
//! shape. So a project keeps a snapshot, one file of data that looks like the
//! real thing, and a task puts it into its own database with one press, then
//! runs its migrations over it to bring the tables to the shape of its branch.
//!
//! The file lives outside the project, at a path the user gives: it is large,
//! it may hold real data, and inside the project it would be a change of the
//! task and something an agent reads.
//!
//! Putting a snapshot back replaces everything the database holds. So it asks
//! twice, and it is never done to a database that other tasks may keep their
//! rows in.
//!
//! PostgreSQL (`pg_dump`, `pg_restore`) and files of SQLite so far.

use super::{Db, Engine, MIGRATE_PATIENCE, MOST_OUTPUT, Way, ask, complaint, run};
use crate::runner::{self, Place, Runner};
use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::UNIX_EPOCH;

/// What is run inside a database's own container to write its data out, and to read data in.
const DUMP_SCRIPT: &str = r#"exec pg_dump --format=custom --no-owner --no-privileges -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}""#;
const RESTORE_SCRIPT: &str = r#"exec pg_restore --no-owner --no-privileges -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}""#;
const LOAD_SCRIPT: &str = r#"exec psql -X -q -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}""#;
/// One statement, run inside the container with no limit on its time but the one of the caller.
const STATEMENT_SCRIPT: &str = r#"exec psql -X -q -v ON_ERROR_STOP=1 -U "${POSTGRES_USER:-postgres}" -d "${POSTGRES_DB:-${POSTGRES_USER:-postgres}}" -c "$1""#;
/// Has PostgreSQL look at what its tables hold (see `count_what_it_holds`).
const COUNT_IT: &str = "ANALYZE";
/// Everything a database holds goes, and the place for new tables is made anew. Every schema of
/// the project's own goes, not `public` alone: a schema left standing is one the snapshot cannot
/// make again ("schema \"analytics\" already exists"), with the rows of today in it.
const EMPTY_IT: &str = "do $$ declare found text; begin \
    for found in select nspname from pg_namespace \
        where nspname !~ '^pg_' and nspname <> 'information_schema' loop \
        execute format('drop schema %I cascade', found); \
    end loop; end $$; create schema public";

/// How many files of tests are read for something that erases data, and how long one may be.
const MOST_TEST_FILES: usize = 400;
const MAX_TEST_FILE: u64 = 300 * 1024;
/// What in a test's setup erases what a database holds.
const ERASERS: [&str; 8] = [
    "drop_all(",
    "TRUNCATE ",
    "truncate ",
    "DatabaseCleaner",
    "flush_db",
    "drop_database(",
    "DROP SCHEMA",
    "db.drop_all",
];

pub fn key(project_id: &str) -> String {
    format!("project.{project_id}.db.snapshot")
}

/// The path a snapshot is kept at, as the user gives it. It is a whole path, or one from the
/// home folder, and it is not inside the project: there the file would be a change of the task.
pub fn place(given: &str, keep_out_of: &[&Path]) -> Result<PathBuf> {
    let given = given.trim();
    let path = match given.strip_prefix("~/") {
        Some(rest) => {
            dirs_home().map(|home| home.join(rest)).ok_or_else(|| anyhow!("This computer names no home folder"))?
        }
        None => PathBuf::from(given),
    };
    // A path that ends in a separator names a folder, in either spelling of the separator.
    if !path.is_absolute() || given.ends_with(['/', std::path::MAIN_SEPARATOR]) || path.file_name().is_none() {
        bail!("Give the whole path of a file, such as ~/snapshots/shop.dump");
    }
    if let Some(folder) = keep_out_of.iter().find(|folder| path.starts_with(folder)) {
        bail!(
            "{} is inside {}. A snapshot is large and may hold real data: keep it outside the project.",
            path.display(),
            folder.display()
        );
    }
    Ok(path)
}

fn dirs_home() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

/// The snapshot of a project as it stands on the disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Kept {
    pub path: String,
    /// Whether the file is there.
    pub there: bool,
    pub bytes: u64,
    /// When it was taken, in milliseconds since 1970.
    pub at: u64,
}

pub fn kept(path: &Path) -> Kept {
    let meta = std::fs::metadata(path).ok().filter(|meta| meta.is_file());
    let at = meta
        .as_ref()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_millis() as u64);
    Kept {
        path: path.to_string_lossy().into_owned(),
        there: meta.is_some(),
        bytes: meta.map_or(0, |meta| meta.len()),
        at,
    }
}

/// The program that stands beside `psql`, such as `pg_dump`: the same version, the same place.
fn beside(psql: &Path, name: &str) -> Result<PathBuf> {
    let near = psql.with_file_name(name);
    if near.is_file() {
        return Ok(near);
    }
    which::which(name).map_err(|_| anyhow!("{name} is not on this computer. It comes with PostgreSQL's own programs."))
}

/// A program of this computer, told how to reach the database at an address.
fn client(program: PathBuf, address: &super::Address) -> Command {
    let mut command = Command::new(program);
    let pairs = [
        ("PGHOST", &address.host),
        ("PGPORT", &address.port),
        ("PGUSER", &address.user),
        ("PGPASSWORD", &address.password),
        ("PGDATABASE", &address.name),
    ];
    command.envs(pairs.into_iter().filter(|(_, value)| !value.is_empty())).env("PGCONNECT_TIMEOUT", "5");
    command
}

/// A program inside the container of a compose service, with a file of this computer as what it
/// writes to or reads from: the shell that starts it points the stream at the file.
fn in_container(runner: &Runner, place: &Place, service: &str, script: &str, file: &Path, writes: bool) -> Command {
    let mut command = Command::new("sh");
    let turn = if writes { r#"exec "$0" "$@" > "$AE_FILE""# } else { r#"exec "$0" "$@" < "$AE_FILE""# };
    command.args(["-c", turn]).arg(&runner.docker);
    command.args(runner.compose_args(&place.compose_project(), &place.task_id));
    command.args(["exec", "-T", service, "sh", "-c", script]).env("AE_FILE", file).current_dir(&place.root);
    command
}

/// Runs a program to its end and gives what it complained of when it failed.
fn finish(mut command: Command, place: &Place, what: &str) -> Result<()> {
    let ran = run(&mut command, MIGRATE_PATIENCE, MOST_OUTPUT).with_context(|| format!("{what} could not be run"))?;
    if !ran.ok {
        let said = if ran.err.trim().is_empty() { String::from_utf8_lossy(&ran.out).into_owned() } else { ran.err };
        bail!("{}", runner::env::scrub(&complaint(&said), &place.secrets));
    }
    Ok(())
}

/// Has a PostgreSQL that was just filled look at what its tables hold.
///
/// PostgreSQL plans a query by what it knows of its tables: how many rows, which values are
/// common. A dump carries the rows and not that knowledge, and PostgreSQL gathers it by itself
/// only for a table that has changed by enough rows, some time later. A database of a few
/// thousand rows never gets there for most of its tables. Until it is told to look, it plans as
/// if every table were of an unknown, middling size. On a real service that made the query
/// behind every request two seconds long where it had been twenty milliseconds on the database
/// the snapshot was taken from: whatever is measured on such a database is measured on a
/// planner that is guessing.
///
/// So it is told to look, right after the snapshot is in. The snapshot is in either way: should
/// this fail, that is written to the log and the snapshot is not said to have failed.
fn count_what_it_holds(runner: &Runner, place: &Place, db: &Db) {
    let command = match &db.way {
        Way::Client { program, address } => {
            let mut command = client(program.clone(), address);
            command.args(["-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", COUNT_IT]);
            command
        }
        Way::Compose { service } => {
            let mut command = Command::new(&runner.docker);
            command.args(runner.compose_args(&place.compose_project(), &place.task_id));
            command.args(["exec", "-T", service, "sh", "-c", STATEMENT_SCRIPT, "sh", COUNT_IT]);
            command.current_dir(&place.root).stdin(std::process::Stdio::null());
            command
        }
        Way::File(_) => return,
    };
    if let Err(error) = finish(command, place, "The look at what the tables hold") {
        tracing::warn!("{} has the snapshot, and could not be told to look at its tables: {error:#}", db.name);
    }
}

/// Writes what a database holds into the snapshot. The file that was there stays until the new one is whole.
pub(super) fn take(runner: &Runner, place: &Place, db: &Db, path: &Path) -> Result<Kept> {
    if !db.ready {
        bail!("{}", db.note.clone().unwrap_or_else(|| format!("{} cannot be asked right now", db.name)));
    }
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder).with_context(|| format!("{} could not be made", folder.display()))?;
    }
    let part = path.with_extension("part");
    let _ = std::fs::remove_file(&part);
    let done = match (&db.way, db.engine) {
        (Way::File(file), _) => {
            let conn = rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
                .map_err(|error| anyhow!("{} could not be opened: {error}", file.display()))?;
            // A copy the database writes itself is whole even while something else writes to it.
            conn.execute("vacuum into ?1", [part.to_string_lossy().as_ref()])
                .map(|_| ())
                .map_err(|error| anyhow!("The file could not be copied: {error}"))
        }
        (Way::Client { program, address }, Engine::Postgres) => {
            let mut command = client(beside(program, "pg_dump")?, address);
            command.args(["--format=custom", "--no-owner", "--no-privileges", "--file"]).arg(&part);
            finish(command, place, "pg_dump")
        }
        (Way::Compose { service }, Engine::Postgres) => {
            finish(in_container(runner, place, service, DUMP_SCRIPT, &part, true), place, "pg_dump")
        }
        _ => bail!("A snapshot is taken of PostgreSQL and of SQLite only so far, and {} is neither", db.name),
    };
    if let Err(error) = done {
        let _ = std::fs::remove_file(&part);
        return Err(error);
    }
    std::fs::rename(&part, path).with_context(|| format!("{} could not be written", path.display()))?;
    Ok(kept(path))
}

/// What kind of file a snapshot is, by how it starts.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Kind {
    /// What `pg_dump --format=custom` writes.
    PostgresDump,
    /// SQL as text.
    Sql,
    Sqlite,
    Packed,
}

pub(super) fn kind_of(path: &Path) -> Result<Kind> {
    use std::io::Read;
    let mut start = [0u8; 16];
    let mut file = std::fs::File::open(path).map_err(|_| anyhow!("There is no snapshot at {}", path.display()))?;
    let read = file.read(&mut start).unwrap_or(0);
    Ok(match &start[..read] {
        bytes if bytes.starts_with(b"PGDMP") => Kind::PostgresDump,
        bytes if bytes.starts_with(b"SQLite format 3") => Kind::Sqlite,
        [0x1f, 0x8b, ..] => Kind::Packed,
        _ => Kind::Sql,
    })
}

/// Puts the snapshot into a database in place of everything it holds.
pub(super) fn restore(runner: &Runner, place: &Place, db: &Db, path: &Path) -> Result<()> {
    if db.shared {
        bail!(
            "{} may hold the rows of other tasks too, and a snapshot replaces everything a database holds. It is not put back from here.",
            db.name
        );
    }
    let kind = kind_of(path)?;
    if kind == Kind::Packed {
        bail!("The snapshot is packed with gzip. Unpack it, or take one anew from a database here.");
    }
    match (&db.way, db.engine) {
        (Way::File(file), _) => {
            if kind != Kind::Sqlite {
                bail!("The snapshot is not a file of SQLite, and {} is one", db.name);
            }
            let part = file.with_extension("part");
            std::fs::copy(path, &part).with_context(|| format!("{} could not be written", file.display()))?;
            std::fs::rename(&part, file)?;
            // What was written beside the old file belongs to the old file.
            for end in ["-wal", "-shm"] {
                let _ = std::fs::remove_file(format!("{}{end}", file.display()));
            }
            Ok(())
        }
        (way, Engine::Postgres) => {
            if kind == Kind::Sqlite {
                bail!("The snapshot is a file of SQLite, and {} is PostgreSQL", db.name);
            }
            if !db.ready {
                bail!("{}", db.note.clone().unwrap_or_else(|| format!("{} cannot be asked right now", db.name)));
            }
            ask(runner, place, db, EMPTY_IT, true, 1)?;
            let command = match (way, &kind) {
                (Way::Client { program, address }, Kind::PostgresDump) => {
                    let mut command = client(beside(program, "pg_restore")?, address);
                    command.args(["--no-owner", "--no-privileges", "--dbname", &address.name]).arg(path);
                    command
                }
                (Way::Client { program, address }, _) => {
                    let mut command = client(program.clone(), address);
                    command.args(["-X", "-q", "-v", "ON_ERROR_STOP=1", "-f"]).arg(path);
                    command
                }
                (Way::Compose { service }, Kind::PostgresDump) => {
                    in_container(runner, place, service, RESTORE_SCRIPT, path, false)
                }
                (Way::Compose { service }, _) => in_container(runner, place, service, LOAD_SCRIPT, path, false),
                (Way::File(_), _) => unreachable!("a file is put back above"),
            };
            finish(command, place, "The snapshot")?;
            count_what_it_holds(runner, place, db);
            Ok(())
        }
        _ => bail!("A snapshot is put back into PostgreSQL and SQLite only so far, and {} is neither", db.name),
    }
}

/// The files of a project's tests that erase what a database holds, each with what does it:
/// `tests/conftest.py: drop_all(`. After such tests have run on a database, what is measured on
/// it is measured on nothing.
pub fn erasers(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut folders = vec![(root.to_path_buf(), 0usize)];
    let mut read = 0;
    while let Some((folder, depth)) = folders.pop() {
        let Ok(listed) = std::fs::read_dir(&folder) else { continue };
        let mut entries: Vec<PathBuf> = listed.flatten().map(|one| one.path()).collect();
        entries.sort();
        for path in entries {
            let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
            if path.is_dir() {
                let skip = name.starts_with('.')
                    || matches!(
                        name.as_str(),
                        "node_modules" | "venv" | "target" | "dist" | "build" | "vendor" | "__pycache__"
                    );
                if !skip && depth < 6 {
                    folders.push((path, depth + 1));
                }
                continue;
            }
            // The setup of tests, whatever the language: where data is made ready and cleared away.
            let lower = name.to_lowercase();
            let inside_tests = path.strip_prefix(root).is_ok_and(|inner| {
                inner
                    .components()
                    .any(|part| matches!(part.as_os_str().to_str(), Some("tests" | "test" | "spec" | "__tests__")))
            });
            let setup = lower == "conftest.py"
                || lower.ends_with("_helper.rb")
                || lower.starts_with("jest.setup")
                || lower.starts_with("setuptests")
                || (inside_tests
                    && (lower.contains("conftest")
                        || lower.contains("setup")
                        || lower.contains("fixture")
                        || lower.contains("helper")));
            if !setup
                || read >= MOST_TEST_FILES
                || std::fs::metadata(&path).map_or(true, |meta| meta.len() > MAX_TEST_FILE)
            {
                continue;
            }
            read += 1;
            let Ok(text) = std::fs::read_to_string(&path) else { continue };
            if let Some(what) = ERASERS.iter().find(|what| text.contains(**what)) {
                let shown = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
                found.push(format!("{shown}: {}", what.trim()));
            }
        }
    }
    found.sort();
    found.truncate(8);
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_snapshot_is_kept_at_a_whole_path_outside_the_project() {
        // A whole path starts at a disk on Windows and at the root everywhere else.
        let whole =
            |rest: &str| if cfg!(windows) { format!("C:\\{}", rest.replace('/', "\\")) } else { format!("/{rest}") };
        let project = PathBuf::from(whole("work/shop"));
        let project = project.as_path();
        let kept = whole("data/snapshots/shop.dump");
        assert_eq!(place(&kept, &[project]).unwrap(), Path::new(&kept));
        let home = dirs_home().unwrap();
        assert_eq!(place(" ~/snapshots/shop.dump ", &[project]).unwrap(), home.join("snapshots/shop.dump"));
        for (given, words) in [
            ("snapshots/shop.dump".to_string(), "whole path"),
            (whole("data/snapshots/"), "whole path"),
            (whole("work/shop/data/shop.dump"), "keep it outside the project"),
        ] {
            let error = place(&given, &[project]).unwrap_err().to_string();
            assert!(error.contains(words), "{given}: {error}");
        }
    }

    #[test]
    fn a_snapshot_is_told_by_how_it_starts() {
        let folder = std::env::temp_dir().join(format!("ae-snapshot-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let file = |name: &str, bytes: &[u8]| {
            std::fs::write(folder.join(name), bytes).unwrap();
            folder.join(name)
        };
        assert_eq!(kind_of(&file("a", b"PGDMP\x01\x0e")).unwrap(), Kind::PostgresDump);
        assert_eq!(kind_of(&file("b", b"SQLite format 3\0")).unwrap(), Kind::Sqlite);
        assert_eq!(kind_of(&file("c", &[0x1f, 0x8b, 8])).unwrap(), Kind::Packed);
        assert_eq!(kind_of(&file("d", b"--\ncreate table t ();")).unwrap(), Kind::Sql);
        assert!(kind_of(&folder.join("nothing")).unwrap_err().to_string().starts_with("There is no snapshot at"));
        let there = kept(&folder.join("a"));
        assert!((there.there, there.bytes) == (true, 7) && there.at > 0);
        assert!(!kept(&folder.join("nothing")).there);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn the_setup_of_tests_that_erases_data_is_found_and_named() {
        let root = std::env::temp_dir().join(format!("ae-erasers-{}", std::process::id()));
        for (path, text) in [
            ("tests/conftest.py", "def db():\n    Base.metadata.drop_all(engine)\n"),
            ("tests/test_orders.py", "def test_x():\n    session.execute('TRUNCATE orders')\n"),
            ("spec/rails_helper.rb", "config.before(:suite) { DatabaseCleaner.clean_with(:truncation) }\n"),
            ("app/models.py", "def reset():\n    Base.metadata.drop_all(engine)\n"),
            ("node_modules/x/tests/setup.js", "TRUNCATE everything"),
            ("tests/helpers/setup.ts", "export const ready = true;\n"),
        ] {
            let file = root.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        // Only where tests are set up: a test that empties its own table, and the code of the app, are not that.
        assert_eq!(erasers(&root), ["spec/rails_helper.rb: DatabaseCleaner", "tests/conftest.py: drop_all("]);
        std::fs::remove_dir_all(&root).unwrap();
    }
}
