//! The migrations of a project: which tool runs them, and what each one does.
//!
//! The tool is told from the files a project keeps: `alembic.ini`,
//! `manage.py`, a Prisma schema and so on. Each tool has a folder its
//! migrations live in, a command that brings a database up to date and, for
//! most, one that takes the last steps back.
//!
//! What a migration does is read from its text, without running it. Every
//! step is said in a sentence, and the steps that can lose data or break the
//! code that is still running during a deploy are marked: a dropped column,
//! a new column that cannot be empty and has no default, a rename.
//! Marked apart from those are the steps that stop a table while they run:
//! an index built the plain way, a column whose type changes, a column that
//! may no longer be empty. On a table of a few rows nobody notices; on a
//! large one the service waits for as long as the step takes.
//! The reading is by eye, not by a parser of each language: what it does not
//! recognise it leaves out, and SQL written by hand inside a migration is
//! read as SQL where it can be.
//!
//! Each step keeps the line of the file it stands on and what is written
//! there, and what sort of change it is. From the sort the lock PostgreSQL
//! takes for it is known, in PostgreSQL's own names for its lock modes, as
//! its documentation of explicit locking, `ALTER TABLE`, `CREATE INDEX` and
//! `DROP INDEX` gives them: which waits, reads and writes or writes alone,
//! and whether the lock is held for a moment or while the whole table is read,
//! rewritten or indexed. How long that is depends on the table and the
//! computer, and is not said here.

use crate::runner::python_prefix;
use serde::Serialize;
use std::path::Path;

/// What sort of change a step is: what the lock it takes is known by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Default)]
#[serde(rename_all = "kebab-case")]
pub enum Kind {
    CreateTable,
    DropTable,
    RenameTable,
    /// A change to a table that is not read further.
    ChangeTable,
    AddColumn,
    /// A new column whose default is worked out row by row (`serial`, a random value): every row is written.
    AddColumnRewrites,
    DropColumn,
    RenameColumn,
    Retype,
    SetNotNull,
    DropNotNull,
    SetDefault,
    /// A change to a column that is not told apart further.
    AlterColumn,
    AddForeignKey,
    AddForeignKeyNotValid,
    AddCheck,
    AddCheckNotValid,
    /// A unique key or a primary key, with the index it builds.
    AddUnique,
    /// A unique key or a primary key made of an index that is there already.
    AddUniqueUsingIndex,
    /// A constraint whose sort is not read.
    AddConstraint,
    ValidateConstraint,
    DropConstraint,
    CreateIndex,
    CreateIndexConcurrently,
    DropIndex,
    DropIndexConcurrently,
    Truncate,
    Delete,
    Update,
    Insert,
    ByHand,
    RunCode,
    #[default]
    Other,
}

/// The lock PostgreSQL takes on a table for a step, by the name of its mode, and what it stops for how long.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PgLock {
    /// "ACCESS EXCLUSIVE", "SHARE", "SHARE ROW EXCLUSIVE", "SHARE UPDATE EXCLUSIVE" or "ROW EXCLUSIVE".
    pub mode: &'static str,
    /// What waits while it is held: "everything" (reads and writes), "writes", or "nothing" (only
    /// other changes to the table's shape, and for "ROW EXCLUSIVE" writes to the same rows).
    pub stops: &'static str,
    /// How long it is held: "moment" (only the catalogue changes), "reads" (every row is read to
    /// check it), "rewrites" (the whole table is written anew), "builds" (an index is built over
    /// every row), "rows" (as long as it works through the rows it changes).
    pub holds: &'static str,
    /// How the same is had without holding it so long, when PostgreSQL has a way.
    pub instead: Option<&'static str>,
}

const ACCESS_EXCLUSIVE: &str = "ACCESS EXCLUSIVE";
const SHARE_UPDATE_EXCLUSIVE: &str = "SHARE UPDATE EXCLUSIVE";

/// The lock PostgreSQL takes for a kind of change. `None` for a change that takes none on a table
/// that is there, and for one whose lock depends on what is inside it.
pub fn pg_lock(kind: Kind) -> Option<PgLock> {
    use Kind::*;
    let lock = |mode, stops, holds, instead| Some(PgLock { mode, stops, holds, instead });
    match kind {
        CreateTable | ChangeTable | AlterColumn | AddConstraint | ByHand | RunCode | Other => None,
        DropTable | RenameTable | AddColumn | DropColumn | RenameColumn | DropNotNull | SetDefault | DropConstraint
        | DropIndex | Truncate | AddCheckNotValid | AddUniqueUsingIndex => {
            lock(ACCESS_EXCLUSIVE, "everything", "moment", None)
        }
        AddColumnRewrites => lock(
            ACCESS_EXCLUSIVE,
            "everything",
            "rewrites",
            Some("Add the column without the default, set the default after, and fill the rows there are in batches."),
        ),
        Retype => lock(
            ACCESS_EXCLUSIVE,
            "everything",
            "rewrites",
            Some("Add a column of the new type, fill it in batches, move the code to it, then drop the old one."),
        ),
        SetNotNull => lock(
            ACCESS_EXCLUSIVE,
            "everything",
            "reads",
            Some(
                "Add CHECK (column IS NOT NULL) NOT VALID, VALIDATE it in a step of its own, then SET NOT NULL reads nothing (PostgreSQL 12 and later).",
            ),
        ),
        AddForeignKey => lock(
            "SHARE ROW EXCLUSIVE",
            "writes",
            "reads",
            Some("Add it NOT VALID, then VALIDATE CONSTRAINT in a step of its own: reads and writes go on meanwhile."),
        ),
        AddForeignKeyNotValid => lock("SHARE ROW EXCLUSIVE", "writes", "moment", None),
        AddCheck => lock(
            ACCESS_EXCLUSIVE,
            "everything",
            "reads",
            Some("Add it NOT VALID, then VALIDATE CONSTRAINT in a step of its own: reads and writes go on meanwhile."),
        ),
        AddUnique => lock(
            ACCESS_EXCLUSIVE,
            "everything",
            "builds",
            Some("Build a unique index CONCURRENTLY first, then add the constraint USING INDEX."),
        ),
        ValidateConstraint => lock(SHARE_UPDATE_EXCLUSIVE, "nothing", "reads", None),
        CreateIndex => lock(
            "SHARE",
            "writes",
            "builds",
            Some("Build it CONCURRENTLY, outside a transaction: reads and writes go on meanwhile."),
        ),
        CreateIndexConcurrently => lock(SHARE_UPDATE_EXCLUSIVE, "nothing", "builds", None),
        DropIndexConcurrently => lock(SHARE_UPDATE_EXCLUSIVE, "nothing", "moment", None),
        Delete | Update | Insert => lock("ROW EXCLUSIVE", "nothing", "rows", None),
    }
}

/// One thing a migration does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Step {
    pub text: String,
    /// Why it deserves a second look. `None` for a step that only adds.
    pub danger: Option<String>,
    /// How it stops the table while it runs, when it does. That matters on a large table only.
    pub locks: Option<String>,
    /// What sort of change it is.
    pub kind: Kind,
    /// The table it works on, as the migration names it, when it names one.
    pub table: Option<String>,
    /// The line of the file it is written on, from 1.
    pub line: Option<usize>,
    /// What is written there for it: a statement of SQL or a call, on one line.
    pub code: String,
    /// The lock PostgreSQL takes for it. `None` when it takes none on a table that is there, when
    /// its table is one the same migration makes, and when the lock is not known from its words.
    pub pg: Option<PgLock>,
    /// Which sort of danger it is: "loses", "renames", "fails", "retypes" or "by-hand".
    pub risk: Option<&'static str>,
}

fn plain(text: String) -> Step {
    Step {
        text,
        danger: None,
        locks: None,
        kind: Kind::Other,
        table: None,
        line: None,
        code: String::new(),
        pg: None,
        risk: None,
    }
}

fn risky(text: String, why: &str) -> Step {
    Step { danger: Some(why.to_string()), ..plain(text) }
}

impl Step {
    /// The same step, said to stop its table while it runs.
    fn locking(mut self, how: &str) -> Step {
        self.locks = Some(how.to_string());
        self
    }

    /// The same step, of a sort, on a table.
    fn of(mut self, kind: Kind, table: &str) -> Step {
        self.kind = kind;
        let table = table.trim_matches(['"', '`', '[', ']', '\'']);
        self.table = (!table.is_empty()).then(|| table.to_string());
        self
    }
}

/// The line a place in a text is on, from 1.
fn line_at(text: &str, at: usize) -> usize {
    text[..at.min(text.len())].matches('\n').count() + 1
}

/// What is written for a step, on one line and not too long.
fn one_line(code: &str) -> String {
    let said = code.split_whitespace().collect::<Vec<_>>().join(" ").replace("( ", "(").replace(" )", ")");
    match said.char_indices().nth(400) {
        Some((at, _)) => format!("{}…", &said[..at]),
        None => said,
    }
}

/// Gives the steps the line and the words they were found at. A step that has a line already has
/// it within what was found there (SQL written in a call): it is counted from that line.
fn placed(mut steps: Vec<Step>, line: usize, code: &str) -> Vec<Step> {
    for step in &mut steps {
        step.line = Some(step.line.map_or(line, |within| line + within.saturating_sub(1)));
        if step.code.is_empty() {
            step.code = one_line(code);
        }
    }
    steps
}

/// Fills in what follows from the sort of each step: the lock it takes, and which danger it is.
/// `made` are the tables the same migration makes: a step on one of them works on no rows.
fn finish(steps: &mut [Step], made: &[String]) {
    use Kind::*;
    for step in steps {
        let new_table = step.table.as_ref().is_some_and(|table| {
            made.iter().any(|one| one.trim_matches(['"', '`', '[', ']', '\'']).eq_ignore_ascii_case(table))
        });
        step.pg = if new_table && step.kind != CreateTable { None } else { pg_lock(step.kind) };
        step.risk = step.danger.as_deref().map(|danger| match step.kind {
            DropTable | DropColumn | Truncate | Delete => "loses",
            RenameTable | RenameColumn => "renames",
            Retype | AlterColumn => "retypes",
            ByHand | RunCode => "by-hand",
            _ if danger == NEEDS_VALUE || danger == NOT_EMPTY => "fails",
            _ => "loses",
        });
    }
}

const INDEX_LOCKS: &str =
    "Nothing can write to the table until the index is built. On a large table, build it concurrently.";
const RETYPE_LOCKS: &str = "The table is rewritten, and nothing reads or writes it until that is done.";
const CHECK_LOCKS: &str = "Every row is read to check it, and nothing writes to the table meanwhile.";

const LOSES: &str = "What it held is gone, and code that still reads it breaks.";
const RENAMES: &str = "Code that still uses the old name breaks while both versions run.";
const NEEDS_VALUE: &str = "It cannot be empty and has no default: this fails on a table that has rows.";
const NOT_EMPTY: &str = "This fails if a row has nothing there.";
const RETYPES: &str = "The table may be rewritten, and values that do not fit the new type make it fail.";
const BY_HAND: &str = "It is written by hand, so what it does is not read here.";

/// A tool that runs migrations, as found in one folder of a project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tool {
    /// "alembic", "django", "prisma", "rails", "laravel", "knex", "diesel", "ecto", "migrate", "drizzle" or "sql".
    pub kind: &'static str,
    /// What people call it.
    pub name: &'static str,
    /// The folder its commands run in, within the task's folder. Empty for the task's folder itself.
    pub folder: String,
    /// Brings a database up to date. Empty when the tool has no command of its own.
    pub up: String,
    /// Takes the last steps back. `{n}` stands for how many. Empty when the tool cannot.
    pub down: String,
}

impl Tool {
    /// Whether a file of the project is one of this tool's migrations. The path is within the task's folder.
    pub fn owns(&self, path: &str) -> bool {
        let inside = match self.folder.is_empty() {
            true => path,
            false => match path.strip_prefix(&format!("{}/", self.folder)) {
                Some(inside) => inside,
                None => return false,
            },
        };
        let under = |folder: &str, end: &str| inside.starts_with(folder) && inside.ends_with(end);
        let name = inside.rsplit('/').next().unwrap_or_default();
        match self.kind {
            "alembic" => inside.contains("/versions/") && name.ends_with(".py"),
            "django" => inside.contains("migrations/") && name.ends_with(".py") && name != "__init__.py",
            "prisma" => under("prisma/migrations/", ".sql"),
            "rails" => under("db/migrate/", ".rb"),
            "laravel" => under("database/migrations/", ".php"),
            "knex" => {
                inside.starts_with("migrations/")
                    && [".js", ".ts", ".cjs", ".mjs"].iter().any(|end| name.ends_with(end))
            }
            "diesel" => inside.starts_with("migrations/") && name == "up.sql",
            "ecto" => under("priv/repo/migrations/", ".exs"),
            "migrate" => inside.starts_with("migrations/") && name.ends_with(".up.sql"),
            "drizzle" => under("drizzle/", ".sql"),
            _ => {
                ["migrations/", "db/migrations/", "sql/migrations/"].iter().any(|folder| under(folder, ".sql"))
                    && !name.ends_with(".down.sql")
            }
        }
    }
}

fn has_sql(folder: &Path, end: &str) -> bool {
    std::fs::read_dir(folder)
        .map(|all| all.flatten().any(|one| one.file_name().to_string_lossy().ends_with(end)))
        .unwrap_or(false)
}

/// The tool of one folder, if the folder has the marks of one.
fn tool_in(folder: &Path, within: &str) -> Option<Tool> {
    let has = |name: &str| folder.join(name).is_file();
    let dir = |name: &str| folder.join(name).is_dir();
    let tool = |kind, name, up: String, down: &str| {
        Some(Tool { kind, name, folder: within.to_string(), up, down: down.to_string() })
    };
    if has("alembic.ini") {
        let alembic = python_prefix(folder, "alembic");
        return tool("alembic", "Alembic", format!("{alembic} upgrade head"), &format!("{alembic} downgrade -{{n}}"));
    }
    if has("manage.py") {
        // The way back depends on which apps the task touched; it is worked out from its migrations.
        return tool("django", "Django", format!("{} manage.py migrate", python_prefix(folder, "python")), "");
    }
    if has("prisma/schema.prisma") {
        return tool("prisma", "Prisma", "npx prisma migrate deploy".into(), "");
    }
    if has("bin/rails") && dir("db/migrate") {
        return tool("rails", "Rails", "bin/rails db:migrate".into(), "bin/rails db:rollback STEP={n}");
    }
    if has("artisan") && dir("database/migrations") {
        return tool("laravel", "Laravel", "php artisan migrate".into(), "php artisan migrate:rollback --step={n}");
    }
    if ["knexfile.js", "knexfile.ts", "knexfile.cjs", "knexfile.mjs"].iter().any(|name| has(name)) {
        return tool("knex", "Knex", "npx knex migrate:latest".into(), "npx knex migrate:down");
    }
    if has("diesel.toml") {
        return tool("diesel", "Diesel", "diesel migration run".into(), "diesel migration revert -n {n}");
    }
    if has("mix.exs") && dir("priv/repo/migrations") {
        return tool("ecto", "Ecto", "mix ecto.migrate".into(), "mix ecto.rollback -n {n}");
    }
    if ["drizzle.config.ts", "drizzle.config.js", "drizzle.config.mjs"].iter().any(|name| has(name)) {
        return tool("drizzle", "Drizzle", "npx drizzle-kit migrate".into(), "");
    }
    if has_sql(&folder.join("migrations"), ".up.sql") {
        let migrate = "migrate -path migrations -database \"$DATABASE_URL\"";
        return tool("migrate", "golang-migrate", format!("{migrate} up"), &format!("{migrate} down {{n}}"));
    }
    if ["migrations", "db/migrations", "sql/migrations"].iter().any(|name| has_sql(&folder.join(name), ".sql")) {
        return tool("sql", "SQL files", String::new(), "");
    }
    None
}

/// The folders of a project that are worth a look beside its top: not hidden, not what tools fill.
const NOT_OURS: [&str; 8] = ["node_modules", "target", "vendor", "dist", "build", "venv", "__pycache__", "tmp"];
const MOST_FOLDERS: usize = 60;

/// The migration tool of a project: the one of its top folder, else the one of a folder right under it.
pub fn detect(root: &Path) -> Option<Tool> {
    if let Some(found) = tool_in(root, "") {
        return Some(found);
    }
    let mut under: Vec<String> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .filter(|one| one.path().is_dir())
        .map(|one| one.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && !NOT_OURS.contains(&name.as_str()))
        .collect();
    under.sort();
    under.truncate(MOST_FOLDERS);
    under.iter().find_map(|name| tool_in(&root.join(name), name))
}

// ----- reading a migration -----

fn is_word(sign: char) -> bool {
    sign.is_alphanumeric() || sign == '_'
}

/// Every call of `name(` in a text: where it starts, and what stands between its brackets.
fn calls<'a>(text: &'a str, name: &str) -> Vec<(usize, &'a str)> {
    let mut found = Vec::new();
    let mut from = 0;
    while let Some(at) = text[from..].find(name).map(|at| at + from) {
        from = at + name.len();
        let before = text[..at].chars().next_back();
        // `table(` is not found inside `create_table(`.
        if before.is_some_and(is_word) {
            continue;
        }
        let rest = &text[from..];
        let open = rest.len() - rest.trim_start().len();
        if !rest[open..].starts_with('(') {
            continue;
        }
        let inside = &rest[open + 1..];
        let (mut depth, mut quote, mut end) = (1usize, None::<char>, inside.len());
        let mut signs = inside.char_indices().peekable();
        while let Some((index, sign)) = signs.next() {
            match (quote, sign) {
                (Some(_), '\\') => {
                    signs.next();
                }
                (Some(open), sign) if sign == open => quote = None,
                (Some(_), _) => {}
                (None, '\'' | '"' | '`') => quote = Some(sign),
                (None, '(' | '[' | '{') => depth += 1,
                (None, ')' | ']' | '}') => {
                    depth -= 1;
                    if depth == 0 {
                        end = index;
                        break;
                    }
                }
                _ => {}
            }
        }
        found.push((at, &inside[..end]));
    }
    found
}

/// The texts in quotes of a piece of code, in order. A symbol of Ruby or Elixir (`:name`) counts as one.
fn literals(code: &str) -> Vec<String> {
    let mut found = Vec::new();
    let signs: Vec<char> = code.chars().collect();
    let mut at = 0;
    while at < signs.len() {
        let sign = signs[at];
        if sign == '\'' || sign == '"' || sign == '`' {
            // Python's three quotes open a text as one does.
            let triple = at + 2 < signs.len() && signs[at + 1] == sign && signs[at + 2] == sign;
            let start = if triple { at + 3 } else { at + 1 };
            let mut end = start;
            while end < signs.len() {
                if signs[end] == '\\' {
                    end += 2;
                    continue;
                }
                let closes = signs[end] == sign
                    && (!triple || (end + 2 < signs.len() && signs[end + 1] == sign && signs[end + 2] == sign));
                if closes {
                    break;
                }
                end += 1;
            }
            found.push(signs[start..end.min(signs.len())].iter().collect());
            at = end + if triple { 3 } else { 1 };
        } else if sign == ':'
            && at + 1 < signs.len()
            && (signs[at + 1].is_alphabetic() || signs[at + 1] == '_')
            && (at == 0 || !is_word(signs[at - 1]) && signs[at - 1] != ':')
        {
            let end = (at + 1..signs.len()).find(|index| !is_word(signs[*index])).unwrap_or(signs.len());
            found.push(signs[at + 1..end].iter().collect());
            at = end;
        } else {
            at += 1;
        }
    }
    found
}

/// The text given under a name, as in `name="orders"` or `name: "orders"`.
fn keyword(code: &str, key: &str) -> Option<String> {
    let mut from = 0;
    while let Some(at) = code[from..].find(key).map(|at| at + from) {
        from = at + key.len();
        if code[..at].chars().next_back().is_some_and(is_word) {
            continue;
        }
        let rest = code[from..].trim_start();
        let Some(rest) = rest.strip_prefix('=').or_else(|| rest.strip_prefix(':')) else { continue };
        return literals(rest.trim_start()).into_iter().next().filter(|_| rest.trim_start().starts_with(['\'', '"']));
    }
    None
}

/// Whether a piece of code sets something under a name to a value, as in `nullable=False`.
fn sets(code: &str, key: &str, value: &str) -> bool {
    let squeezed: String = code.chars().filter(|sign| !sign.is_whitespace()).collect();
    squeezed.contains(&format!("{key}={value}")) || squeezed.contains(&format!("{key}:{value}"))
}

fn mark(name: &str) -> String {
    format!("`{}`", name.trim_matches(['"', '`', '[', ']', '\'']))
}

// ----- SQL -----

/// A text of SQL without its comments, cut into statements, each with the line it starts on.
fn statements(sql: &str) -> Vec<(usize, String)> {
    let mut found = Vec::new();
    let mut now = String::new();
    let signs: Vec<char> = sql.chars().collect();
    let (mut at, mut quote) = (0, None::<char>);
    // Where the statement being read begins: its first sign that is not a space.
    let mut start: Option<usize> = None;
    while at < signs.len() {
        let (sign, next) = (signs[at], signs.get(at + 1).copied());
        if quote.is_none() && start.is_none() && !sign.is_whitespace() && sign != ';' {
            let comment = (sign == '-' && next == Some('-')) || (sign == '/' && next == Some('*'));
            if !comment {
                start = Some(at);
            }
        }
        match quote {
            Some(open) => {
                now.push(sign);
                if sign == open {
                    quote = None;
                }
            }
            None if sign == '-' && next == Some('-') => {
                while at < signs.len() && signs[at] != '\n' {
                    at += 1;
                }
                continue;
            }
            None if sign == '/' && next == Some('*') => {
                at += 2;
                while at + 1 < signs.len() && !(signs[at] == '*' && signs[at + 1] == '/') {
                    at += 1;
                }
                at += 2;
                continue;
            }
            None if sign == ';' => found.push((start.take().unwrap_or(at), std::mem::take(&mut now))),
            // Postgres writes the body of a function between `$$` or `$name$`: what is inside is not ours to cut.
            None if sign == '$' => {
                let tag_end = (at + 1..signs.len()).find(|index| !is_word(signs[*index]));
                if let Some(end) = tag_end.filter(|end| signs[*end] == '$') {
                    let tag: Vec<char> = signs[at..=end].to_vec();
                    let close = (end + 1..signs.len().saturating_sub(tag.len() - 1))
                        .find(|from| signs[*from..*from + tag.len()] == tag[..]);
                    let stop = close.map_or(signs.len(), |from| from + tag.len());
                    now.extend(&signs[at..stop]);
                    at = stop;
                    continue;
                }
                now.push(sign);
            }
            None => {
                if sign == '\'' || sign == '"' || sign == '`' {
                    quote = Some(sign);
                }
                now.push(sign);
            }
        }
        at += 1;
    }
    found.push((start.unwrap_or(signs.len()), now));
    found
        .into_iter()
        .map(|(start, one)| {
            let line = signs[..start.min(signs.len())].iter().filter(|sign| **sign == '\n').count() + 1;
            (line, one.split_whitespace().collect::<Vec<_>>().join(" "))
        })
        .filter(|(_, one)| !one.is_empty())
        .collect()
}

/// The words of a statement after some leading ones, with the optional ones in between skipped.
fn after<'a>(words: &'a [&'a str], lead: &[&str], skip: &[&str]) -> Option<&'a [&'a str]> {
    if words.len() < lead.len() || !words.iter().zip(lead).all(|(word, lead)| word.eq_ignore_ascii_case(lead)) {
        return None;
    }
    let mut rest = &words[lead.len()..];
    'skipping: loop {
        for phrase in skip {
            let parts: Vec<&str> = phrase.split(' ').collect();
            if rest.len() >= parts.len() && rest.iter().zip(&parts).all(|(word, part)| word.eq_ignore_ascii_case(part))
            {
                rest = &rest[parts.len()..];
                continue 'skipping;
            }
        }
        return Some(rest);
    }
}

/// The name a statement gives first: up to a bracket, a comma or a space.
fn name_of(words: &[&str]) -> String {
    let first = words.first().copied().unwrap_or_default();
    mark(first.split(['(', ',', ';']).next().unwrap_or_default())
}

/// The parts of an `alter table` after the table's name, cut at the commas that are not inside brackets.
fn actions(rest: &str) -> Vec<String> {
    let mut found = vec![String::new()];
    let mut depth = 0;
    for sign in rest.chars() {
        match sign {
            '(' => depth += 1,
            ')' => depth -= 1,
            ',' if depth == 0 => {
                found.push(String::new());
                continue;
            }
            _ => {}
        }
        found.last_mut().unwrap().push(sign);
    }
    found.into_iter().map(|one| one.trim().to_string()).filter(|one| !one.is_empty()).collect()
}

/// Whether the words of a new column give each row a value of its own: a sequence, a random value,
/// a column worked out and stored. PostgreSQL then writes every row; a fixed default it does not.
/// `lower` is what follows the column's name, in small letters.
fn fills_each_row(lower: &str) -> bool {
    let first = lower.split([' ', '(']).next().unwrap_or_default();
    matches!(first, "serial" | "bigserial" | "smallserial" | "serial2" | "serial4" | "serial8")
        || lower.contains("as identity")
        || (lower.contains("generated always as") && lower.contains("stored"))
        || ["gen_random_uuid", "uuid_generate", "random()", "clock_timestamp", "nextval", "timeofday"]
            .iter()
            .any(|call| lower.contains(call))
}

fn alter(table: &str, action: &str) -> Option<Step> {
    use Kind::*;
    let words: Vec<&str> = action.split(' ').collect();
    let lower = action.to_lowercase();
    let column = |rest: &[&str]| format!("`{}.{}`", table.trim_matches('`'), name_of(rest).trim_matches('`'));
    // MySQL adds and drops indexes and keys inside `alter table`: they are not columns.
    let second = words.get(1).map(|word| word.to_lowercase()).unwrap_or_default();
    let index = matches!(second.as_str(), "index" | "key" | "fulltext" | "spatial");
    match words[0].to_lowercase().as_str() {
        "add" if index => return Some(plain(format!("Adds an index to {table}")).of(CreateIndex, table)),
        "drop" if index => return Some(plain(format!("Drops an index of {table}")).of(DropIndex, table)),
        "drop" if matches!(second.as_str(), "foreign" | "primary" | "check") => {
            return Some(plain(format!("Drops a constraint of {table}")).of(DropConstraint, table));
        }
        _ => {}
    }
    if let Some(rest) = after(&words, &["add"], &["constraint", "primary", "foreign", "unique", "check"])
        .filter(|rest| rest.len() < words.len() - 1)
    {
        let _ = rest;
        let not_valid = lower.contains("not valid");
        let kind = if lower.contains("foreign key") || lower.contains("references") {
            if not_valid { AddForeignKeyNotValid } else { AddForeignKey }
        } else if lower.contains("check") {
            if not_valid { AddCheckNotValid } else { AddCheck }
        } else if lower.contains("unique") || lower.contains("primary key") {
            if lower.contains("using index") { AddUniqueUsingIndex } else { AddUnique }
        } else {
            AddConstraint
        };
        return Some(plain(format!("Adds a constraint to {table}")).of(kind, table));
    }
    if let Some(rest) = after(&words, &["validate", "constraint"], &[]) {
        return Some(plain(format!("Checks constraint {} of {table}", name_of(rest))).of(ValidateConstraint, table));
    }
    if let Some(rest) = after(&words, &["add"], &["column", "if not exists"]) {
        let kind = rest.get(1..).map(|kind| kind.join(" ")).unwrap_or_default();
        let text = format!("Adds {} ({})", column(rest), kind.to_lowercase());
        let needs = lower.contains("not null")
            && !lower.contains("default")
            && !lower.contains("generated")
            && !lower.contains("serial");
        let sort = if fills_each_row(&kind.to_lowercase()) { AddColumnRewrites } else { AddColumn };
        return Some(if needs { risky(text, NEEDS_VALUE) } else { plain(text) }.of(sort, table));
    }
    if let Some(rest) = after(&words, &["drop", "constraint"], &["if exists"]) {
        return Some(plain(format!("Drops constraint {} of {table}", name_of(rest))).of(DropConstraint, table));
    }
    if let Some(rest) = after(&words, &["drop"], &["column", "if exists"]) {
        return Some(risky(format!("Drops {}", column(rest)), LOSES).of(DropColumn, table));
    }
    if let Some(rest) = after(&words, &["rename", "to"], &[]) {
        return Some(risky(format!("Renames table {table} to {}", name_of(rest)), RENAMES).of(RenameTable, table));
    }
    if let Some(rest) = after(&words, &["rename"], &["column"]).filter(|rest| rest.len() >= 3) {
        return Some(
            risky(format!("Renames {} to {}", column(rest), name_of(&rest[2..])), RENAMES).of(RenameColumn, table),
        );
    }
    if let Some(rest) = after(&words, &["alter"], &["column"]) {
        let what = rest.get(1..).map(|what| what.join(" ").to_lowercase()).unwrap_or_default();
        return Some(match what.as_str() {
            what if what.starts_with("type ") || what.starts_with("set data type ") => {
                let kind = what.trim_start_matches("set data ").trim_start_matches("type ");
                risky(
                    format!("Changes the type of {} to {}", column(rest), kind.split(" using ").next().unwrap_or(kind)),
                    RETYPES,
                )
                .locking(RETYPE_LOCKS)
                .of(Retype, table)
            }
            "set not null" => risky(format!("{} may no longer be empty", column(rest)), NOT_EMPTY)
                .locking(CHECK_LOCKS)
                .of(SetNotNull, table),
            "drop not null" => plain(format!("{} may be empty now", column(rest))).of(DropNotNull, table),
            what if what.starts_with("set default") || what.starts_with("drop default") => {
                plain(format!("Changes the default of {}", column(rest))).of(SetDefault, table)
            }
            _ => plain(format!("Changes {}", column(rest))).of(AlterColumn, table),
        });
    }
    // MySQL's own words for the same.
    if let Some(rest) = after(&words, &["modify"], &["column"]) {
        return Some(
            risky(format!("Changes the type of {}", column(rest)), RETYPES).locking(RETYPE_LOCKS).of(Retype, table),
        );
    }
    if let Some(rest) = after(&words, &["change"], &["column"]).filter(|rest| rest.len() >= 2) {
        return Some(
            risky(format!("Renames {} to {}", column(rest), name_of(&rest[1..])), RENAMES).of(RenameColumn, table),
        );
    }
    None
}

/// What a text of SQL does, statement by statement. Each step has the line of the text it starts on.
pub fn read_sql(sql: &str) -> Vec<Step> {
    use Kind::*;
    let mut steps = Vec::new();
    // The tables this text makes itself: an index on one of them is built on no rows.
    let mut made: Vec<String> = Vec::new();
    for (line, statement) in statements(sql) {
        let words: Vec<&str> = statement.split(' ').collect();
        let is = |lead: &[&str], skip: &[&str]| after(&words, lead, skip);
        let mut found: Vec<Step> = Vec::new();
        if let Some(rest) = is(&["create", "table"], &["if not exists"])
            .or_else(|| is(&["create", "temporary", "table"], &[]).map(|_| &words[..0]))
            .filter(|rest| !rest.is_empty())
        {
            made.push(name_of(rest));
            found.push(plain(format!("Creates table {}", name_of(rest))).of(CreateTable, &name_of(rest)));
        } else if let Some(rest) = is(&["drop", "table"], &["if exists"]) {
            found.push(risky(format!("Drops table {}", name_of(rest)), LOSES).of(DropTable, &name_of(rest)));
        } else if let Some(rest) = is(&["alter", "table"], &["if exists", "only"]) {
            let table = name_of(rest);
            // Each action is said with the words that name the table before it.
            let head = words[..words.len() - rest.len() + 1.min(rest.len())].join(" ");
            for action in actions(&rest[1.min(rest.len())..].join(" ")) {
                if let Some(mut step) = alter(&table, &action) {
                    step.code = one_line(&format!("{head} {action}"));
                    found.push(step);
                }
            }
            if found.is_empty() {
                found.push(plain(format!("Changes table {table}")).of(ChangeTable, &table));
            }
        } else if let Some(rest) =
            is(&["create"], &["unique"]).and_then(|rest| after(rest, &["index"], &["concurrently", "if not exists"]))
        {
            let on = rest.iter().position(|word| word.eq_ignore_ascii_case("on")).and_then(|at| rest.get(at + 1..));
            let table = on.map(name_of).unwrap_or_default();
            let at_once = words.iter().any(|word| word.eq_ignore_ascii_case("concurrently"));
            let step = plain(format!("Adds index {} on {table}", name_of(rest)))
                .of(if at_once { CreateIndexConcurrently } else { CreateIndex }, &table);
            found.push(if at_once || made.contains(&table) { step } else { step.locking(INDEX_LOCKS) });
        } else if let Some(rest) = is(&["drop", "index"], &["concurrently", "if exists"]) {
            let at_once = words.iter().any(|word| word.eq_ignore_ascii_case("concurrently"));
            let mut step = plain(format!("Drops index {}", name_of(rest)));
            step.kind = if at_once { DropIndexConcurrently } else { DropIndex };
            found.push(step);
        } else if let Some(rest) = is(&["truncate"], &["table", "only"]) {
            found.push(
                risky(format!("Empties {}", name_of(rest)), "Every row of it is gone.").of(Truncate, &name_of(rest)),
            );
        } else if let Some(rest) = is(&["delete", "from"], &["only"]) {
            found.push(
                risky(format!("Deletes rows of {}", name_of(rest)), "Rows are gone for good.")
                    .of(Delete, &name_of(rest)),
            );
        } else if let Some(rest) = is(&["update"], &["only"]) {
            found.push(plain(format!("Changes rows of {}", name_of(rest))).of(Update, &name_of(rest)));
        } else if let Some(rest) = is(&["insert", "into"], &[]) {
            found.push(plain(format!("Adds rows to {}", name_of(rest))).of(Insert, &name_of(rest)));
        } else if let Some(rest) = is(&["rename", "table"], &[]) {
            found.push(risky(format!("Renames table {}", name_of(rest)), RENAMES).of(RenameTable, &name_of(rest)));
        } else if let Some(rest) = is(&["drop"], &[]).filter(|rest| rest.len() >= 2) {
            let kind = rest[0].to_lowercase();
            let name = name_of(after(&rest[1..], &[], &["if exists"]).unwrap_or(&rest[1..]));
            let danger = matches!(kind.as_str(), "schema" | "database" | "view" | "materialized" | "type");
            found.push(if danger {
                risky(format!("Drops {kind} {name}"), LOSES)
            } else {
                plain(format!("Drops {kind} {name}"))
            });
        } else if let Some(rest) = is(&["create"], &["or replace"]).filter(|rest| rest.len() >= 2) {
            let kind = rest[0].to_lowercase();
            if matches!(
                kind.as_str(),
                "type" | "extension" | "view" | "function" | "trigger" | "schema" | "sequence" | "materialized"
            ) {
                let name = name_of(after(&rest[1..], &[], &["if not exists", "view"]).unwrap_or(&rest[1..]));
                found.push(plain(format!("Creates {kind} {name}")));
            }
        }
        steps.extend(placed(found, line, &statement));
    }
    finish(&mut steps, &made);
    steps
}

// ----- the languages migrations are written in -----

/// SQL inside a migration of another language: read as SQL where that gives something, else said to
/// be by hand. The steps read from the SQL have their lines within it.
fn by_hand(code: &str) -> Vec<Step> {
    let read: Vec<Step> = literals(code).first().map(|sql| read_sql(sql)).unwrap_or_default();
    match read.is_empty() {
        true => vec![risky("Runs SQL written by hand".into(), BY_HAND).of(Kind::ByHand, "")],
        false => read,
    }
}

/// The part of a Python migration between `def name(` and the next `def` at the left edge, and
/// where in the text it starts.
fn function_at<'a>(text: &'a str, name: &str) -> (usize, &'a str) {
    let Some(start) = text.find(&format!("def {name}(")) else { return (0, "") };
    let body = &text[start..];
    let end = body[1..].find("\ndef ").map_or(body.len(), |at| at + 1);
    (start, &body[..end])
}

/// The part of a Python migration between `def name(` and the next `def` at the left edge.
fn function<'a>(text: &'a str, name: &str) -> &'a str {
    function_at(text, name).1
}

/// Makes the steps of one call out of the texts in it and the whole of what it was given.
type Reader<'a> = dyn Fn(&[String], &str) -> Option<Vec<Step>> + 'a;

/// An Alembic migration, read from one of its functions: `upgrade`, or `downgrade` for its way back.
fn read_alembic(text: &str, part: &str) -> Vec<Step> {
    use Kind::*;
    let (start, upgrade) = function_at(text, part);
    let mut found: Vec<(usize, Vec<Step>)> = Vec::new();
    // Inside `with op.batch_alter_table("orders") as batch_op:` the table is named once, above.
    let batches = calls(upgrade, "op.batch_alter_table");
    let table_at = |at: usize| {
        batches.iter().rev().find(|(start, _)| *start < at).and_then(|(_, args)| literals(args).into_iter().next())
    };
    // The tables this migration makes itself: an index on one of them is built on no rows.
    let made: Vec<String> =
        calls(upgrade, "op.create_table").iter().filter_map(|(_, args)| literals(args).into_iter().next()).collect();
    for via in ["op.", "batch_op."] {
        let batch = via == "batch_op.";
        let mut one = |name: &str, make: &Reader| {
            for (at, args) in calls(upgrade, &format!("{via}{name}")) {
                let mut names = literals(args);
                // A name left for the database to choose is written `None`: it is a name all the same.
                if args.trim_start().starts_with("None") {
                    names.insert(0, String::new());
                }
                if batch {
                    names.insert(0, table_at(at).unwrap_or_default());
                }
                if let Some(steps) = make(&names, args) {
                    found.push((at, placed(steps, line_at(text, start + at), &format!("{via}{name}({args})"))));
                }
            }
        };
        let column = |names: &[String]| format!("`{}.{}`", names[0], names[1]);
        // The table of a call that names something of its own first: an index, a constraint.
        let second = |names: &[String]| if batch { names.first().cloned() } else { names.get(1).cloned() };
        one("create_table", &|names, _| {
            Some(vec![plain(format!("Creates table {}", mark(names.first()?))).of(CreateTable, names.first()?)])
        });
        one("drop_table", &|names, _| {
            Some(vec![risky(format!("Drops table {}", mark(names.first()?)), LOSES).of(DropTable, names.first()?)])
        });
        one("rename_table", &|names, _| {
            Some(vec![
                risky(format!("Renames table {} to {}", mark(names.first()?), mark(names.get(1)?)), RENAMES)
                    .of(RenameTable, names.first()?),
            ])
        });
        one("add_column", &|names, args| {
            names.get(1)?;
            let kind = args
                .match_indices("sa.")
                .nth(1)
                .map(|(at, _)| &args[at + 3..])
                .or_else(|| args.split("Column(").nth(1).and_then(|rest| rest.split(',').nth(1)).map(str::trim));
            let kind: String =
                kind.unwrap_or_default().chars().take_while(|sign| is_word(*sign) || *sign == '.').collect();
            let text = match kind.is_empty() {
                true => format!("Adds {}", column(names)),
                false => format!("Adds {} ({})", column(names), kind.to_lowercase()),
            };
            let needs = sets(args, "nullable", "False") && !args.contains("server_default");
            let lower = args.to_lowercase();
            let sort = if lower.contains("identity(") || (lower.contains("server_default") && fills_each_row(&lower)) {
                AddColumnRewrites
            } else {
                AddColumn
            };
            Some(vec![if needs { risky(text, NEEDS_VALUE) } else { plain(text) }.of(sort, &names[0])])
        });
        one("drop_column", &|names, _| {
            names.get(1)?;
            Some(vec![risky(format!("Drops {}", column(names)), LOSES).of(DropColumn, &names[0])])
        });
        one("alter_column", &|names, args| {
            names.get(1)?;
            let table = &names[0];
            let mut steps = Vec::new();
            if let Some(new) = keyword(args, "new_column_name") {
                steps.push(
                    risky(format!("Renames {} to {}", column(names), mark(&new)), RENAMES).of(RenameColumn, table),
                );
            }
            if args.contains("type_") {
                steps.push(
                    risky(format!("Changes the type of {}", column(names)), RETYPES)
                        .locking(RETYPE_LOCKS)
                        .of(Retype, table),
                );
            }
            if sets(args, "nullable", "False") {
                steps.push(
                    risky(format!("{} may no longer be empty", column(names)), NOT_EMPTY)
                        .locking(CHECK_LOCKS)
                        .of(SetNotNull, table),
                );
            }
            if sets(args, "nullable", "True") {
                steps.push(plain(format!("{} may be empty now", column(names))).of(DropNotNull, table));
            }
            if args.contains("server_default") {
                steps.push(plain(format!("Changes the default of {}", column(names))).of(SetDefault, table));
            }
            if steps.is_empty() {
                steps.push(plain(format!("Changes {}", column(names))).of(AlterColumn, table));
            }
            Some(steps)
        });
        one("create_index", &|names, args| {
            let table = second(names)?;
            let name = if batch { names.get(1)? } else { names.first()? };
            let at_once = sets(args, "postgresql_concurrently", "True");
            let step = plain(format!("Adds index {} on {}", mark(name), mark(&table)))
                .of(if at_once { CreateIndexConcurrently } else { CreateIndex }, &table);
            Some(vec![if at_once || made.contains(&table) { step } else { step.locking(INDEX_LOCKS) }])
        });
        one("drop_index", &|names, args| {
            let name = if batch { names.get(1)? } else { names.first()? };
            let table =
                if batch { names.first().cloned() } else { keyword(args, "table_name").or(names.get(1).cloned()) };
            let at_once = sets(args, "postgresql_concurrently", "True");
            Some(vec![
                plain(format!("Drops index {}", mark(name)))
                    .of(if at_once { DropIndexConcurrently } else { DropIndex }, &table.unwrap_or_default()),
            ])
        });
        for (name, kind) in [
            ("create_foreign_key", AddForeignKey),
            ("create_unique_constraint", AddUnique),
            ("create_check_constraint", AddCheck),
            ("create_primary_key", AddUnique),
        ] {
            one(name, &|names, args| {
                let table = second(names)?;
                let kind = match (kind, sets(args, "postgresql_not_valid", "True")) {
                    (AddForeignKey, true) => AddForeignKeyNotValid,
                    (AddCheck, true) => AddCheckNotValid,
                    (kind, _) => kind,
                };
                Some(vec![plain(format!("Adds a constraint to {}", mark(&table))).of(kind, &table)])
            });
        }
        one("drop_constraint", &|names, _| {
            let (name, table) = if batch { (names.get(1)?, names.first()?) } else { (names.first()?, names.get(1)?) };
            Some(vec![
                plain(match name.is_empty() {
                    true => format!("Drops a constraint of {}", mark(table)),
                    false => format!("Drops constraint {} of {}", mark(name), mark(table)),
                })
                .of(DropConstraint, table),
            ])
        });
        one("bulk_insert", &|_, _| Some(vec![plain("Adds rows to a table".into()).of(Insert, "")]));
        if !batch {
            one("execute", &|_, args| Some(by_hand(args)));
        }
    }
    found.sort_by_key(|(at, _)| *at);
    let mut steps: Vec<Step> = found.into_iter().flat_map(|(_, steps)| steps).collect();
    finish(&mut steps, &made);
    steps
}

/// A Django migration, read from its operations. A model's table is named as Django names it unless
/// told otherwise: the app, then the model, as in `shop_order`.
fn read_django(path: &str, text: &str) -> Vec<Step> {
    use Kind::*;
    let app = path.rsplit_once("/migrations/").map_or("", |(before, _)| before.rsplit('/').next().unwrap_or(before));
    let table = |model: &str| format!("{app}_{}", model.to_lowercase());
    let mut found: Vec<(usize, Vec<Step>)> = Vec::new();
    let made: Vec<String> =
        calls(text, "migrations.CreateModel").iter().filter_map(|(_, args)| keyword(args, "name")).collect();
    let mut one = |name: &str, make: &dyn Fn(&str) -> Option<Vec<Step>>| {
        let call = if name.ends_with("Concurrently") { name.to_string() } else { format!("migrations.{name}") };
        for (at, args) in calls(text, &call) {
            if let Some(steps) = make(args) {
                found.push((at, placed(steps, line_at(text, at), &format!("{call}({args})"))));
            }
        }
    };
    let field = |args: &str| Some(format!("`{}.{}`", keyword(args, "model_name")?, keyword(args, "name")?));
    let of_model = |args: &str| keyword(args, "model_name").map(|model| table(&model)).unwrap_or_default();
    one("CreateModel", &|args| {
        let name = keyword(args, "name")?;
        Some(vec![plain(format!("Creates the table of {}", mark(&name))).of(CreateTable, &table(&name))])
    });
    one("DeleteModel", &|args| {
        let name = keyword(args, "name")?;
        Some(vec![risky(format!("Drops the table of {}", mark(&name)), LOSES).of(DropTable, &table(&name))])
    });
    one("RenameModel", &|args| {
        let old = keyword(args, "old_name")?;
        Some(vec![
            risky(format!("Renames {} to {}", mark(&old), mark(&keyword(args, "new_name")?)), RENAMES)
                .of(RenameTable, &table(&old)),
        ])
    });
    one("AddField", &|args| Some(vec![plain(format!("Adds {}", field(args)?)).of(AddColumn, &of_model(args))]));
    one("RemoveField", &|args| {
        Some(vec![risky(format!("Drops {}", field(args)?), LOSES).of(DropColumn, &of_model(args))])
    });
    one("AlterField", &|args| {
        Some(vec![
            risky(
                format!("Changes {}", field(args)?),
                "A changed type or a field that may no longer be empty can fail on the rows there are.",
            )
            .locking("A changed type rewrites the table, and nothing reads or writes it until that is done.")
            .of(AlterColumn, &of_model(args)),
        ])
    });
    one("RenameField", &|args| {
        let (model, old, new) = (keyword(args, "model_name")?, keyword(args, "old_name")?, keyword(args, "new_name")?);
        Some(vec![
            risky(format!("Renames `{model}.{old}` to {}", mark(&new)), RENAMES).of(RenameColumn, &table(&model)),
        ])
    });
    for (name, what, kind) in [
        ("AddIndex", "Adds an index to", CreateIndex),
        ("AddIndexConcurrently", "Adds an index to", CreateIndexConcurrently),
        ("RemoveIndex", "Drops an index of", DropIndex),
        ("RemoveIndexConcurrently", "Drops an index of", DropIndexConcurrently),
        ("AddConstraint", "Adds a constraint to", AddConstraint),
        ("RemoveConstraint", "Drops a constraint of", DropConstraint),
    ] {
        one(name, &|args| {
            let model = keyword(args, "model_name")?;
            let step = plain(format!("{what} {}", mark(&model))).of(kind, &table(&model));
            // An index on a table this migration makes itself is built on no rows.
            let locks = kind == CreateIndex && !made.iter().any(|known| known.eq_ignore_ascii_case(&model));
            Some(vec![if locks { step.locking(INDEX_LOCKS) } else { step }])
        });
    }
    one("RunSQL", &|args| Some(by_hand(args)));
    one("RunPython", &|args| {
        let name: String = args.trim_start().chars().take_while(|sign| is_word(*sign) || *sign == '.').collect();
        let back = args.contains(',') || args.contains("reverse_code");
        let why = if back {
            "It is code written by hand, so what it does is not read here."
        } else {
            "It is code written by hand, and it has no way back."
        };
        Some(vec![risky(format!("Runs {}", mark(&name)), why).of(RunCode, "")])
    });
    found.sort_by_key(|(at, _)| *at);
    let mut steps: Vec<Step> = found.into_iter().flat_map(|(_, steps)| steps).collect();
    finish(&mut steps, &made.iter().map(|model| table(model)).collect::<Vec<_>>());
    steps
}

/// Migrations written as a row of calls, one to a line: Rails, Knex, Laravel and Ecto.
fn read_calls(text: &str) -> Vec<Step> {
    use Kind::*;
    let mut found: Vec<(usize, Step)> = Vec::new();
    // In Ruby and Elixir a call may be written without brackets: they are put in for the reading.
    // A line stays a line, so a place in the one is on the same line as in the other.
    let bracketed: String = text
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            let name: String = trimmed.chars().take_while(|sign| is_word(*sign)).collect();
            let rest = &trimmed[name.len()..];
            match !name.is_empty() && rest.starts_with(' ') && rest.trim_start().starts_with([':', '"', '\'']) {
                true => format!("{name}({})", rest.trim().trim_end_matches(" do").trim_end_matches(" do |t|")),
                false => line.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let written: Vec<&str> = text.lines().collect();
    let text = bracketed.as_str();
    // Where a call stands, and the line it is written on as it is written.
    let place = |at: usize| {
        let line = line_at(text, at);
        (line, written.get(line - 1).copied().unwrap_or_default().trim())
    };
    let mut one = |name: &str, make: &dyn Fn(&[String], &str) -> Option<Step>| {
        for (at, args) in calls(text, name) {
            if let Some(step) = make(&literals(args), args) {
                found.push((at, step));
            }
        }
    };
    let column = |names: &[String]| Some(format!("`{}.{}`", names.first()?, names.get(1)?));
    for name in ["create_table", "createTable", "Schema::create"] {
        one(name, &|names, _| {
            Some(plain(format!("Creates table {}", mark(names.first()?))).of(CreateTable, names.first()?))
        });
    }
    for name in ["drop_table", "dropTable", "dropTableIfExists", "Schema::drop", "Schema::dropIfExists"] {
        one(name, &|names, _| {
            Some(risky(format!("Drops table {}", mark(names.first()?)), LOSES).of(DropTable, names.first()?))
        });
    }
    for name in ["rename_table", "renameTable", "Schema::rename"] {
        one(name, &|names, _| {
            Some(
                risky(format!("Renames table {} to {}", mark(names.first()?), mark(names.get(1)?)), RENAMES)
                    .of(RenameTable, names.first()?),
            )
        });
    }
    for name in ["alterTable", "Schema::table", "change_table"] {
        one(name, &|names, _| {
            Some(plain(format!("Changes table {}", mark(names.first()?))).of(ChangeTable, names.first()?))
        });
    }
    one("add_column", &|names, _| {
        Some(
            plain(format!(
                "Adds {}{}",
                column(names)?,
                names.get(2).map(|kind| format!(" ({kind})")).unwrap_or_default()
            ))
            .of(AddColumn, names.first()?),
        )
    });
    one("add_reference", &|names, _| {
        Some(
            plain(format!("Adds a reference to {} on {}", mark(names.get(1)?), mark(names.first()?)))
                .of(AddColumn, names.first()?),
        )
    });
    one("add_foreign_key", &|names, args| {
        let kind = if args.contains("validate: false") { AddForeignKeyNotValid } else { AddForeignKey };
        Some(
            plain(format!("Adds a key from {} to {}", mark(names.first()?), mark(names.get(1)?)))
                .of(kind, names.first()?),
        )
    });
    one("remove_column", &|names, _| {
        Some(risky(format!("Drops {}", column(names)?), LOSES).of(DropColumn, names.first()?))
    });
    one("rename_column", &|names, _| {
        Some(
            risky(format!("Renames {} to {}", column(names)?, mark(names.get(2)?)), RENAMES)
                .of(RenameColumn, names.first()?),
        )
    });
    one("change_column", &|names, _| {
        Some(
            risky(format!("Changes the type of {}", column(names)?), RETYPES)
                .locking(RETYPE_LOCKS)
                .of(Retype, names.first()?),
        )
    });
    one("change_column_null", &|names, args| {
        let kind = if args.contains("false") { SetNotNull } else { DropNotNull };
        Some(plain(format!("Changes whether {} may be empty", column(names)?)).of(kind, names.first()?))
    });
    one("remove_index", &|names, args| {
        let kind = if args.contains("concurrently") { DropIndexConcurrently } else { DropIndex };
        Some(plain(format!("Drops an index of {}", mark(names.first()?))).of(kind, names.first()?))
    });
    for name in ["dropColumn", "dropColumns"] {
        one(name, &|names, _| Some(risky(format!("Drops column {}", mark(names.first()?)), LOSES).of(DropColumn, "")));
    }
    one("renameColumn", &|names, _| {
        Some(
            risky(format!("Renames column {} to {}", mark(names.first()?), mark(names.get(1)?)), RENAMES)
                .of(RenameColumn, ""),
        )
    });
    // Rails builds an index the plain way unless told `algorithm: :concurrently`.
    one("add_index", &|names, args| {
        let table = names.first()?;
        let at_once = args.contains("concurrently");
        let step = plain(format!("Adds an index on {}", mark(table)))
            .of(if at_once { CreateIndexConcurrently } else { CreateIndex }, table);
        Some(if at_once { step } else { step.locking(INDEX_LOCKS) })
    });
    let mut steps: Vec<(usize, Step)> = Vec::new();
    for (at, step) in found {
        let (line, code) = place(at);
        steps.extend(placed(vec![step], line, code).into_iter().map(|step| (at, step)));
    }
    for name in ["execute", "raw", "DB::statement", "DB::unprepared"] {
        for (at, args) in calls(text, name) {
            let (line, code) = place(at);
            steps.extend(placed(by_hand(args), line, code).into_iter().map(|step| (at, step)));
        }
    }
    let made: Vec<String> = ["create_table", "createTable", "Schema::create"]
        .iter()
        .flat_map(|name| calls(text, name))
        .filter_map(|(_, args)| literals(args).into_iter().next())
        .collect();
    steps.sort_by_key(|(at, _)| *at);
    let mut steps: Vec<Step> = steps.into_iter().map(|(_, step)| step).collect();
    finish(&mut steps, &made);
    steps
}

/// Where the way back begins in a migration that holds both ways in one file.
const BACK_MARKS: [&str; 11] = [
    "exports.down",
    "export async function down",
    "export function down",
    "export const down",
    "async down(",
    "def down",
    "public function down",
    "-- +goose Down",
    "-- +migrate Down",
    "-- migrate:down",
    "-- !Downs",
];

/// The part of a migration that goes forward: what stands before its way back. The way back is the
/// forward steps undone, and read as steps it would say the migration drops what it has just made.
fn forward(text: &str) -> &str {
    BACK_MARKS.iter().filter_map(|mark| text.find(mark)).min().map_or(text, |at| &text[..at])
}

/// What one migration does, read from its text. `path` says which language it is in.
pub fn read(path: &str, text: &str) -> Vec<Step> {
    let name = path.rsplit('/').next().unwrap_or_default();
    match name.rsplit('.').next().unwrap_or_default() {
        "sql" => read_sql(forward(text)),
        "py" if text.contains("migrations.Migration") => read_django(path, text),
        "py" => read_alembic(text, "upgrade"),
        _ => read_calls(forward(text)),
    }
}

/// The way back of a migration: where it is written and what it does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Back {
    /// The file it is written in, when that is not the migration's own.
    pub path: Option<String>,
    /// The line it starts on.
    pub line: Option<usize>,
    pub steps: Vec<Step>,
}

/// The way back a migration writes in its own file, read as its steps are. `None` when the file
/// has none, and for Django, which works its way back out by itself.
pub fn read_back(path: &str, text: &str) -> Option<Back> {
    let end = path.rsplit('.').next().unwrap_or_default();
    if end == "py" {
        if text.contains("migrations.Migration") {
            return None;
        }
        let (start, body) = function_at(text, "downgrade");
        if body.is_empty() {
            return None;
        }
        return Some(Back { path: None, line: Some(line_at(text, start)), steps: read_alembic(text, "downgrade") });
    }
    let at = BACK_MARKS.iter().filter_map(|mark| text.find(mark)).min()?;
    let back = &text[at..];
    let mut steps = if end == "sql" { read_sql(back) } else { read_calls(back) };
    let first = line_at(text, at);
    for step in &mut steps {
        step.line = step.line.map(|line| line + first - 1);
    }
    Some(Back { path: None, line: Some(first), steps })
}

/// Whether a migration says how to take it back. `None` when that cannot be told from its text.
pub fn has_way_back(path: &str, text: &str) -> Option<bool> {
    if path.ends_with(".py") && !text.contains("migrations.Migration") {
        let body = function(text, "downgrade");
        if body.is_empty() {
            return Some(false);
        }
        // A body of nothing but `pass`, a comment or a refusal takes nothing back.
        let does: Vec<&str> = body
            .lines()
            .skip(1)
            .map(str::trim)
            .filter(|line| !line.is_empty() && !line.starts_with('#') && !line.starts_with("\"\"\""))
            .collect();
        return Some(!does.iter().all(|line| *line == "pass" || line.starts_with("raise ")));
    }
    if path.ends_with(".rb") {
        return Some(text.contains("def change") || text.contains("def down"));
    }
    None
}

/// The number a Django migration starts with, as in `0007_add_gift.py`.
pub fn django_number(name: &str) -> Option<&str> {
    let digits = name.len() - name.trim_start_matches(|sign: char| sign.is_ascii_digit()).len();
    (digits > 0).then(|| &name[..digits])
}

/// What a migration is called: its file without the ending, or its folder when every migration's
/// file has the same name (Prisma's `migration.sql`, Diesel's `up.sql`).
pub fn short_name(path: &str) -> String {
    let mut parts = path.rsplit('/');
    let file = parts.next().unwrap_or_default();
    if matches!(file, "migration.sql" | "up.sql" | "down.sql") {
        return parts.next().unwrap_or(file).to_string();
    }
    file.strip_suffix(".up.sql").unwrap_or_else(|| file.rsplit_once('.').map_or(file, |(stem, _)| stem)).to_string()
}

/// The revision an Alembic migration names itself by, and the ones it comes after.
pub fn alembic_revisions(text: &str) -> (Option<String>, Vec<String>) {
    let line = |key: &str| {
        text.lines()
            .map(str::trim)
            .find(|line| line.strip_prefix(key).is_some_and(|rest| rest.trim_start().starts_with([':', '='])))
    };
    let value = |key: &str| line(key).and_then(|line| line.split_once('=')).map(|(_, value)| literals(value));
    (value("revision").and_then(|found| found.into_iter().next()), value("down_revision").unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn texts(steps: &[Step]) -> Vec<(&str, bool)> {
        steps.iter().map(|step| (step.text.as_str(), step.danger.is_some())).collect()
    }

    /// The steps that stop their table while they run, by their text.
    fn locking(steps: &[Step]) -> Vec<&str> {
        steps.iter().filter(|step| step.locks.is_some()).map(|step| step.text.as_str()).collect()
    }

    /// A lock as PostgreSQL names it, with what it stops and for how long.
    type Said<'a> = Option<(&'a str, &'a str, &'a str)>;

    /// Each step's lock as PostgreSQL names it, with what it stops and for how long.
    fn pg(steps: &[Step]) -> Vec<(&str, Said<'_>)> {
        steps
            .iter()
            .map(|step| (step.text.as_str(), step.pg.as_ref().map(|lock| (lock.mode, lock.stops, lock.holds))))
            .collect()
    }

    #[test]
    fn each_statement_takes_the_lock_postgresql_takes_for_it() {
        let sql = "create table gifts (id serial primary key, sku text);
            create index ix_gifts_sku on gifts (sku);
            create index ix_orders_sku on orders (sku);
            create index concurrently ix_orders_ref on orders (ref);
            drop index concurrently ix_old;
            drop index ix_older;
            alter table orders alter column total type numeric(12, 2);
            alter table orders alter column sku set not null;
            alter table orders alter column sku set default 'x';
            alter table orders add column note text;
            alter table orders add column n bigserial;
            alter table orders add column serial_no text;
            alter table orders add constraint fk_buyer foreign key (buyer) references users (id);
            alter table orders add constraint fk_seller foreign key (seller) references users (id) not valid;
            alter table orders validate constraint fk_seller;
            alter table orders add constraint ck_total check (total >= 0);
            alter table orders add constraint uq_ref unique (ref);
            alter table orders drop column old;
            update orders set n = 1;
            create function tidy() returns void as $$ begin end; $$ language plpgsql;";
        let ae = |holds| Some(("ACCESS EXCLUSIVE", "everything", holds));
        assert_eq!(
            pg(&read_sql(sql)),
            [
                ("Creates table `gifts`", None),
                // On a table the same text makes there are no rows to wait for.
                ("Adds index `ix_gifts_sku` on `gifts`", None),
                ("Adds index `ix_orders_sku` on `orders`", Some(("SHARE", "writes", "builds"))),
                ("Adds index `ix_orders_ref` on `orders`", Some(("SHARE UPDATE EXCLUSIVE", "nothing", "builds"))),
                ("Drops index `ix_old`", Some(("SHARE UPDATE EXCLUSIVE", "nothing", "moment"))),
                ("Drops index `ix_older`", ae("moment")),
                ("Changes the type of `orders.total` to numeric(12, 2)", ae("rewrites")),
                ("`orders.sku` may no longer be empty", ae("reads")),
                ("Changes the default of `orders.sku`", ae("moment")),
                ("Adds `orders.note` (text)", ae("moment")),
                ("Adds `orders.n` (bigserial)", ae("rewrites")),
                ("Adds `orders.serial_no` (text)", ae("moment")),
                ("Adds a constraint to `orders`", Some(("SHARE ROW EXCLUSIVE", "writes", "reads"))),
                ("Adds a constraint to `orders`", Some(("SHARE ROW EXCLUSIVE", "writes", "moment"))),
                ("Checks constraint `fk_seller` of `orders`", Some(("SHARE UPDATE EXCLUSIVE", "nothing", "reads"))),
                ("Adds a constraint to `orders`", ae("reads")),
                ("Adds a constraint to `orders`", ae("builds")),
                ("Drops `orders.old`", ae("moment")),
                ("Changes rows of `orders`", Some(("ROW EXCLUSIVE", "nothing", "rows"))),
                ("Creates function `tidy`", None),
            ]
        );
        let index = read_sql("create index ix on orders (sku);").remove(0);
        assert_eq!(
            index.pg.and_then(|lock| lock.instead),
            Some("Build it CONCURRENTLY, outside a transaction: reads and writes go on meanwhile.")
        );
        // What loses data, what fails on rows and what breaks old code are told apart.
        let risks: Vec<_> = read_sql(
            "alter table orders drop column note, add column n int not null, rename column a to b; delete from carts;",
        )
        .iter()
        .map(|step| step.risk)
        .collect();
        assert_eq!(risks, [Some("loses"), Some("fails"), Some("renames"), Some("loses")]);
    }

    #[test]
    fn every_step_keeps_its_line_and_what_is_written_for_it() {
        let sql = "-- the gifts\ncreate table gifts (\n  id int\n);\n\n/* two at once */ alter table orders\n  add column n int,\n  drop column note;\n";
        let placed: Vec<_> =
            read_sql(sql).into_iter().map(|step| (step.line, step.code, step.kind, step.table)).collect();
        assert_eq!(
            placed,
            [
                (Some(2), "create table gifts (id int)".to_string(), Kind::CreateTable, Some("gifts".to_string())),
                (
                    Some(6),
                    "alter table orders add column n int".to_string(),
                    Kind::AddColumn,
                    Some("orders".to_string())
                ),
                (
                    Some(6),
                    "alter table orders drop column note".to_string(),
                    Kind::DropColumn,
                    Some("orders".to_string())
                ),
            ]
        );

        let alembic = "\"\"\"Month index\"\"\"\nrevision = \"0042\"\ndown_revision = \"0041\"\n\n\ndef upgrade():\n    op.create_index(\n        \"ix_orders_month\", \"orders\", [\"created_at\"]\n    )\n    op.execute(\"\"\"\n        ALTER TABLE orders ALTER COLUMN total TYPE numeric(12, 2);\n        ALTER TABLE orders ADD COLUMN export_status text;\n    \"\"\")\n\n\ndef downgrade():\n    op.drop_column(\"orders\", \"export_status\")\n    op.drop_index(\"ix_orders_month\", table_name=\"orders\")\n";
        let steps = read("migrations/versions/0042_month.py", alembic);
        let placed: Vec<_> = steps.iter().map(|step| (step.line, step.code.as_str())).collect();
        assert_eq!(
            placed,
            [
                (Some(7), "op.create_index(\"ix_orders_month\", \"orders\", [\"created_at\"])"),
                // SQL written in a call is read as SQL, each statement on its own line of the file.
                (Some(11), "ALTER TABLE orders ALTER COLUMN total TYPE numeric(12, 2)"),
                (Some(12), "ALTER TABLE orders ADD COLUMN export_status text"),
            ]
        );
        assert_eq!(steps[0].pg.as_ref().map(|lock| lock.mode), Some("SHARE"));
        assert_eq!(alembic_revisions(alembic), (Some("0042".to_string()), vec!["0041".to_string()]));

        // The way back is read as the way there is, from where it starts.
        let back = read_back("migrations/versions/0042_month.py", alembic).unwrap();
        let undone: Vec<_> = back.steps.iter().map(|step| (step.line, step.text.as_str())).collect();
        assert_eq!(back.line, Some(16));
        assert_eq!(undone, [(Some(17), "Drops `orders.export_status`"), (Some(18), "Drops index `ix_orders_month`")]);
        assert_eq!(back.steps[1].table.as_deref(), Some("orders"));
        let goose = "-- +goose Up\ncreate table gifts (id int);\n\n-- +goose Down\ndrop table gifts;\n";
        let back = read_back("migrations/0002_gifts.sql", goose).unwrap();
        assert_eq!(
            (back.line, back.steps[0].line, back.steps[0].text.as_str()),
            (Some(4), Some(5), "Drops table `gifts`")
        );
        assert_eq!(read_back("migrations/0003.sql", "create table x (id int);"), None);

        let django = "class Migration(migrations.Migration):\n    operations = [\n        migrations.AddField(model_name=\"order\", name=\"note\", field=models.TextField(null=True)),\n        AddIndexConcurrently(model_name=\"order\", index=models.Index(fields=[\"sku\"], name=\"ix\")),\n    ]\n";
        let steps = read("shop/migrations/0007_note.py", django);
        let placed: Vec<_> = steps.iter().map(|step| (step.line, step.kind, step.table.as_deref())).collect();
        assert_eq!(
            placed,
            [
                (Some(3), Kind::AddColumn, Some("shop_order")),
                (Some(4), Kind::CreateIndexConcurrently, Some("shop_order"))
            ]
        );
        let rails = "class Month < ActiveRecord::Migration[7.1]\n  def change\n    add_index :orders, :created_at\n  end\nend\n";
        let step = read("db/migrate/20261218_month.rb", rails).remove(0);
        assert_eq!((step.line, step.code.as_str()), (Some(3), "add_index :orders, :created_at"));
    }

    #[test]
    fn a_migration_is_called_by_its_file_or_its_folder() {
        assert_eq!(short_name("migrations/versions/0042_orders_month_index.py"), "0042_orders_month_index");
        assert_eq!(short_name("prisma/migrations/20261218_month/migration.sql"), "20261218_month");
        assert_eq!(short_name("migrations/2026-12-18-000000_month/up.sql"), "2026-12-18-000000_month");
        assert_eq!(short_name("migrations/0002_gifts.up.sql"), "0002_gifts");
        assert_eq!(short_name("db/migrate/20261218_month.rb"), "20261218_month");
    }

    #[test]
    fn the_steps_that_stop_a_table_while_they_run_are_marked_apart_from_those_that_lose_data() {
        let sql = "create table gifts (id serial primary key, sku text);
            create index ix_gifts_sku on gifts (sku);
            create index ix_orders_sku on orders (sku);
            create unique index concurrently ux_orders_ref on orders (ref);
            alter table orders alter column total type numeric(12, 2), alter column sku set not null;
            alter table orders add column note text;";
        let steps = read_sql(sql);
        // An index on a table this text makes itself is built on no rows, and one built concurrently stops nobody.
        assert_eq!(
            locking(&steps),
            [
                "Adds index `ix_orders_sku` on `orders`",
                "Changes the type of `orders.total` to numeric(12, 2)",
                "`orders.sku` may no longer be empty"
            ]
        );
        let index = steps.iter().find(|step| step.text.contains("ix_orders_sku")).unwrap();
        assert_eq!((index.danger.as_deref(), index.locks.as_deref()), (None, Some(INDEX_LOCKS)), "it loses nothing");

        let alembic = r#"
def upgrade():
    op.create_table("gifts", sa.Column("id", sa.Integer()))
    op.create_index("ix_gifts_id", "gifts", ["id"])
    op.create_index("ix_orders_count", "orders", ["count"])
    op.create_index("ix_orders_sku", "orders", ["sku"], postgresql_concurrently=True)
    op.alter_column("orders", "total", type_=sa.Numeric(12, 2))
    op.alter_column("orders", "sku", nullable=False)
"#;
        assert_eq!(
            locking(&read("versions/0002_gifts.py", alembic)),
            [
                "Adds index `ix_orders_count` on `orders`",
                "Changes the type of `orders.total`",
                "`orders.sku` may no longer be empty"
            ]
        );

        let django = r#"
class Migration(migrations.Migration):
    operations = [
        migrations.CreateModel(name="Gift", fields=[]),
        migrations.AddIndex(model_name="gift", index=models.Index(fields=["sku"], name="ix_gift_sku")),
        migrations.AddIndex(model_name="order", index=models.Index(fields=["sku"], name="ix_order_sku")),
        migrations.AlterField(model_name="order", name="total", field=models.DecimalField()),
    ]
"#;
        assert_eq!(
            locking(&read("shop/migrations/0002_gift.py", django)),
            ["Adds an index to `order`", "Changes `order.total`"]
        );

        let rails = "add_index :orders, :sku\nadd_index :orders, :ref, algorithm: :concurrently\nchange_column :orders, :total, :decimal\n";
        assert_eq!(
            locking(&read("db/migrate/2_more.rb", rails)),
            ["Adds an index on `orders`", "Changes the type of `orders.total`"]
        );
    }

    #[test]
    fn sql_is_read_statement_by_statement_and_what_loses_data_is_marked() {
        let sql = r#"
            -- a new table, and the old one goes
            CREATE TABLE IF NOT EXISTS gifts (id serial PRIMARY KEY, note text DEFAULT 'a; b');
            ALTER TABLE orders
                ADD COLUMN count integer NOT NULL,
                ADD COLUMN gift_id integer REFERENCES gifts(id),
                DROP COLUMN total,
                ALTER COLUMN state TYPE varchar(20) USING state::varchar,
                ALTER COLUMN buyer SET NOT NULL;
            /* indexes */
            CREATE UNIQUE INDEX CONCURRENTLY ix_orders_gift ON orders (gift_id);
            ALTER TABLE "users" RENAME COLUMN name TO full_name;
            DROP TABLE IF EXISTS carts;
            UPDATE orders SET count = 1;
            DELETE FROM sessions WHERE old;
        "#;
        assert_eq!(
            texts(&read_sql(sql)),
            [
                ("Creates table `gifts`", false),
                ("Adds `orders.count` (integer not null)", true),
                ("Adds `orders.gift_id` (integer references gifts(id))", false),
                ("Drops `orders.total`", true),
                ("Changes the type of `orders.state` to varchar(20)", true),
                ("`orders.buyer` may no longer be empty", true),
                ("Adds index `ix_orders_gift` on `orders`", false),
                ("Renames `users.name` to `full_name`", true),
                ("Drops table `carts`", true),
                ("Changes rows of `orders`", false),
                ("Deletes rows of `sessions`", true),
            ]
        );
    }

    #[test]
    fn the_way_back_and_the_body_of_a_function_are_not_read_as_steps() {
        let goose = "-- +goose Up\ncreate table gifts (id int);\n-- +goose Down\ndrop table gifts;\n";
        assert_eq!(texts(&read("migrations/0002_gifts.sql", goose)), [("Creates table `gifts`", false)]);
        let laravel = "public function up() { Schema::create('gifts', function ($t) {}); }\npublic function down() { Schema::dropIfExists('gifts'); }";
        assert_eq!(texts(&read("database/migrations/2026_gifts.php", laravel)), [("Creates table `gifts`", false)]);
        let rails =
            "def up\n  add_column :orders, :count, :integer\nend\n\ndef down\n  remove_column :orders, :count\nend\n";
        assert_eq!(texts(&read("db/migrate/1_count.rb", rails)), [("Adds `orders.count` (integer)", false)]);

        let function = "create function tidy() returns void as $body$\nbegin\n  delete from sessions;\n  drop table old;\nend;\n$body$ language plpgsql;\ncreate index ix on orders (sku);";
        assert_eq!(
            texts(&read_sql(function)),
            [("Creates function `tidy`", false), ("Adds index `ix` on `orders`", false)]
        );
    }

    #[test]
    fn indexes_and_keys_of_mysql_inside_alter_table_are_not_taken_for_columns() {
        let sql = "ALTER TABLE orders ADD INDEX ix_sku (sku), DROP INDEX ix_old, DROP FOREIGN KEY fk_buyer, DROP COLUMN note;";
        assert_eq!(
            texts(&read_sql(sql)),
            [
                ("Adds an index to `orders`", false),
                ("Drops an index of `orders`", false),
                ("Drops a constraint of `orders`", false),
                ("Drops `orders.note`", true),
            ]
        );
        let alembic = "def upgrade():\n    op.create_foreign_key(None, 'orders', 'users', ['buyer'], ['id'])\n    op.drop_constraint(None, 'orders', type_='foreignkey')\n";
        assert_eq!(
            texts(&read("versions/b4.py", alembic)),
            [("Adds a constraint to `orders`", false), ("Drops a constraint of `orders`", false)]
        );
    }

    #[test]
    fn an_alembic_migration_is_read_from_its_upgrade_alone() {
        let text = r#"
revision = "b2"

def upgrade():
    op.create_table("gifts", sa.Column("id", sa.Integer(), primary_key=True))
    op.add_column("orders", sa.Column("count", sa.Integer(), nullable=False))
    op.add_column('orders', sa.Column('note', sa.String(length=80), nullable=True))
    with op.batch_alter_table("orders") as batch_op:
        batch_op.drop_column("total")
        batch_op.alter_column("state", type_=sa.String(20), nullable=False)
    op.create_index("ix_orders_count", "orders", ["count"])
    op.execute("UPDATE orders SET count = 1")
    op.execute(some_statement)


def downgrade():
    op.drop_table("gifts")
    op.drop_column("orders", "count")
"#;
        assert_eq!(
            texts(&read("migrations/versions/b2_gifts.py", text)),
            [
                ("Creates table `gifts`", false),
                ("Adds `orders.count` (integer)", true),
                ("Adds `orders.note` (string)", false),
                ("Drops `orders.total`", true),
                ("Changes the type of `orders.state`", true),
                ("`orders.state` may no longer be empty", true),
                ("Adds index `ix_orders_count` on `orders`", false),
                ("Changes rows of `orders`", false),
                ("Runs SQL written by hand", true),
            ]
        );
        assert_eq!(has_way_back("versions/b2.py", text), Some(true));
        assert_eq!(
            has_way_back(
                "versions/b3.py",
                "def upgrade():\n    op.drop_table('x')\n\ndef downgrade():\n    # nothing\n    pass\n"
            ),
            Some(false)
        );
        assert_eq!(has_way_back("migrations/0001.sql", "create table x ()"), None);
    }

    #[test]
    fn a_django_migration_is_read_from_its_operations() {
        let text = r#"
class Migration(migrations.Migration):
    dependencies = [("shop", "0006_orders")]
    operations = [
        migrations.CreateModel(name="Gift", fields=[("id", models.AutoField(primary_key=True))]),
        migrations.AddField(model_name="order", name="count", field=models.IntegerField(default=1)),
        migrations.RemoveField(model_name="order", name="total"),
        migrations.RenameField(model_name="order", old_name="buyer", new_name="customer"),
        migrations.RunPython(fill_counts),
        migrations.RunSQL("DROP TABLE carts"),
    ]
"#;
        assert_eq!(
            texts(&read("shop/migrations/0007_gifts.py", text)),
            [
                ("Creates the table of `Gift`", false),
                ("Adds `order.count`", false),
                ("Drops `order.total`", true),
                ("Renames `order.buyer` to `customer`", true),
                ("Runs `fill_counts`", true),
                ("Drops table `carts`", true),
            ]
        );
        assert_eq!(django_number("0007_gifts.py"), Some("0007"));
        assert_eq!(django_number("__init__.py"), None);
    }

    #[test]
    fn migrations_written_as_calls_are_read_with_or_without_brackets() {
        let rails = "class AddGifts < ActiveRecord::Migration[7.1]\n  def change\n    create_table :gifts do |t|\n      t.string :name\n    end\n    add_column :orders, :count, :integer\n    remove_column :orders, :total\n    rename_column :orders, :buyer, :customer\n  end\nend\n";
        assert_eq!(
            texts(&read("db/migrate/20261114_add_gifts.rb", rails)),
            [
                ("Creates table `gifts`", false),
                ("Adds `orders.count` (integer)", false),
                ("Drops `orders.total`", true),
                ("Renames `orders.buyer` to `customer`", true),
            ]
        );
        assert_eq!(has_way_back("db/migrate/x.rb", rails), Some(true));
        let knex = "exports.up = (knex) => knex.schema.createTable('gifts', (t) => { t.increments() })\n  .alterTable('orders', (t) => { t.dropColumn('total'); t.renameColumn('buyer', 'customer'); });\n";
        assert_eq!(
            texts(&read("migrations/20261114_gifts.js", knex)),
            [
                ("Creates table `gifts`", false),
                ("Changes table `orders`", false),
                ("Drops column `total`", true),
                ("Renames column `buyer` to `customer`", true),
            ]
        );
    }

    #[test]
    fn the_tool_is_told_from_the_files_a_project_keeps() {
        let dir = std::env::temp_dir().join(format!("ae-migrations-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let write = |path: &str| {
            let file = dir.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "").unwrap();
        };
        assert_eq!(detect(&dir), None);
        write("backend/alembic.ini");
        write("backend/uv.lock");
        write("node_modules/x/alembic.ini");
        let found = detect(&dir).unwrap();
        assert_eq!((found.kind, found.folder.as_str()), ("alembic", "backend"));
        assert_eq!(
            (found.up.as_str(), found.down.as_str()),
            ("uv run alembic upgrade head", "uv run alembic downgrade -{n}")
        );
        assert!(found.owns("backend/migrations/versions/b2_gifts.py"));
        assert!(!found.owns("backend/app/models.py") && !found.owns("migrations/versions/b2.py"));

        // The top folder is asked first.
        write("prisma/schema.prisma");
        let top = detect(&dir).unwrap();
        assert_eq!((top.kind, top.folder.as_str(), top.down.as_str()), ("prisma", "", ""));
        assert!(top.owns("prisma/migrations/20261114_gifts/migration.sql"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn each_tool_knows_its_own_files() {
        let tool =
            |kind: &'static str| Tool { kind, name: "", folder: String::new(), up: String::new(), down: String::new() };
        assert!(
            tool("django").owns("shop/migrations/0007_gifts.py") && !tool("django").owns("shop/migrations/__init__.py")
        );
        assert!(tool("rails").owns("db/migrate/20261114_add_gifts.rb"));
        assert!(
            tool("migrate").owns("migrations/0002_gifts.up.sql")
                && !tool("migrate").owns("migrations/0002_gifts.down.sql")
        );
        assert!(
            tool("diesel").owns("migrations/2026-11-14_gifts/up.sql")
                && !tool("diesel").owns("migrations/2026-11-14_gifts/down.sql")
        );
        assert!(tool("sql").owns("db/migrations/0002.sql") && !tool("sql").owns("db/seeds.sql"));
    }
}
