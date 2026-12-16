//! The names a Python file can import, each with the module it comes from.
//!
//! The language server offers a name together with its import only from modules it has
//! already read, and it reads a module when something it has open leads to it. A project
//! on FastAPI that never imported `fastapi.staticfiles` gets no `StaticFiles` while the
//! name is typed, and no fix for it once it is underlined as unknown. So the core lists
//! such names itself, and the editor offers them beside what the server knows.
//!
//! What is listed:
//!
//! - the packages the project uses: those its own files import, those its
//!   `requirements*.txt`, `pyproject.toml` or `setup.cfg` name, and those that were asked
//!   for by name when they were installed (`REQUESTED` in their `dist-info`; what came
//!   along as somebody's dependency has none). Of each, its modules and submodules;
//! - the project's own modules.
//!
//! A module gives its public names at the top: what `def` and `class` define, what is
//! assigned there (in a package only names that begin with a capital letter or are
//! annotated: the rest is mostly its own machinery), what `__all__` lists, and what is
//! imported to be passed on (`from x import Y as Y`). So `StaticFiles` is listed for
//! `fastapi.staticfiles`, the package the project uses, though Starlette defines it.
//! Names and submodules that begin with an underscore are left out.
//!
//! Files are read as text. Nothing of a package is ever run.
//!
//! None of this is on the way of a key press. The list is made in the background and
//! kept; who asks is given what is there at that moment, which is nothing the first
//! time. What a package gives is kept by its version, and what a file of the project
//! gives by when it was written, so making the list again reads only what changed. The
//! work has limits (see the constants), so one huge package cannot take the machine.

use super::python::{environment, importable, modules_in, packages_folders};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// How many files of one package are read. The nearest to the top come first.
const MOST_FILES: usize = 600;
/// How much text of one package is read.
const MOST_BYTES: u64 = 12 * 1024 * 1024;
/// A longer file is not read: it is data or generated code, not what somebody imports from.
const LARGEST_FILE: u64 = 1024 * 1024;
/// How many Python files of the project itself are looked at.
const MOST_OWN_FILES: usize = 3000;
/// How deep into the project's folders its files are looked for.
const DEEPEST: usize = 12;
/// The longest record of what a package installed that is read to learn its modules.
const LARGEST_RECORD: u64 = 4 * 1024 * 1024;
/// How much of one statement is kept. A table of data written out in the code is longer and names nothing.
const LONGEST_STATEMENT: usize = 64 * 1024;
/// How many names one answer holds.
pub const MOST_OFFERED: usize = 60;
/// How long a list is given out before it is made again. Files are written and packages installed meanwhile.
const FRESH_FOR: Duration = Duration::from_secs(10);
/// Installed by every tool that makes an environment, whoever asked: not a sign that the project uses them.
const TOOLS: [&str; 3] = ["pip", "setuptools", "wheel"];

// ----- reading a module -----

/// One statement of a module: how far in it stands, and its text without comments, on one line.
struct Statement {
    indent: usize,
    text: String,
}

/// Cuts a module into its statements. One that runs over several lines (inside brackets,
/// inside a text in three quotes, after a backslash) is one statement.
fn statements(text: &str) -> Vec<Statement> {
    let mut found = Vec::new();
    let mut now = String::new();
    let mut indent = 0;
    // Whether the statement being read has begun: before that, spaces count as its indent.
    let mut begun = false;
    let mut depth = 0usize;
    // The quote of the text being read, and whether it is three of them.
    let mut quoted: Option<(char, bool)> = None;
    let mut letters = text.chars().peekable();
    let keep = |now: &mut String, letter: char| {
        if now.len() < LONGEST_STATEMENT {
            now.push(letter);
        }
    };
    while let Some(letter) = letters.next() {
        if let Some((quote, three)) = quoted {
            match letter {
                '\\' => {
                    keep(&mut now, letter);
                    if let Some(next) = letters.next() {
                        keep(&mut now, if next == '\n' { ' ' } else { next });
                    }
                }
                '\n' if three => keep(&mut now, ' '),
                // A text in single quotes ends with its line, closed or not: broken code must not swallow the rest.
                '\n' => {
                    quoted = None;
                    if depth == 0 {
                        found.push(Statement { indent, text: std::mem::take(&mut now) });
                        begun = false;
                        indent = 0;
                    } else {
                        keep(&mut now, ' ');
                    }
                }
                _ if letter == quote => {
                    if !three {
                        quoted = None;
                    } else if letters.peek() == Some(&quote) {
                        letters.next();
                        if letters.peek() == Some(&quote) {
                            letters.next();
                            quoted = None;
                            keep(&mut now, quote);
                            keep(&mut now, quote);
                        } else {
                            keep(&mut now, quote);
                        }
                    }
                    keep(&mut now, quote);
                }
                _ => keep(&mut now, letter),
            }
            continue;
        }
        if !begun {
            match letter {
                ' ' | '\t' => {
                    indent += 1;
                    continue;
                }
                '\n' | '\r' => {
                    indent = 0;
                    continue;
                }
                _ => begun = true,
            }
        }
        match letter {
            '#' => {
                // A comment runs to the end of its line. The line break itself is read next.
                while letters.peek().is_some_and(|next| *next != '\n') {
                    letters.next();
                }
            }
            '\n' => {
                if depth > 0 {
                    keep(&mut now, ' ');
                } else if now.ends_with('\\') {
                    now.pop();
                    keep(&mut now, ' ');
                } else {
                    if !now.trim().is_empty() {
                        found.push(Statement { indent, text: std::mem::take(&mut now) });
                    }
                    now.clear();
                    begun = false;
                    indent = 0;
                }
            }
            '\r' => {}
            '"' | '\'' => {
                keep(&mut now, letter);
                let mut three = false;
                if letters.peek() == Some(&letter) {
                    letters.next();
                    if letters.peek() == Some(&letter) {
                        letters.next();
                        three = true;
                        keep(&mut now, letter);
                        keep(&mut now, letter);
                    } else {
                        // Two quotes: an empty text.
                        keep(&mut now, letter);
                        continue;
                    }
                }
                quoted = Some((letter, three));
            }
            '(' | '[' | '{' => {
                depth += 1;
                keep(&mut now, letter);
            }
            ')' | ']' | '}' => {
                depth = depth.saturating_sub(1);
                keep(&mut now, letter);
            }
            _ => keep(&mut now, letter),
        }
    }
    if !now.trim().is_empty() {
        found.push(Statement { indent, text: now });
    }
    found
}

/// The name a text begins with, and what follows it.
fn leading_name(text: &str) -> Option<(&str, &str)> {
    let end = text.find(|letter: char| !(letter.is_alphanumeric() || letter == '_')).unwrap_or(text.len());
    let (name, rest) = text.split_at(end);
    importable(name).then_some((name, rest))
}

/// Words a statement can begin with that are followed by a colon and are no name.
const NOT_NAMES: [&str; 12] =
    ["if", "elif", "else", "try", "except", "finally", "with", "for", "while", "match", "case", "lambda"];

/// The texts in quotes of a piece of code, and whether there is nothing else in it but the
/// brackets and commas of a list. `__all__ = ["a", "b"]` is such a list; `__all__ = base + ["c"]` is not.
fn quoted_texts(code: &str) -> (Vec<String>, bool) {
    let mut texts = Vec::new();
    let mut only = true;
    let mut letters = code.chars();
    while let Some(letter) = letters.next() {
        match letter {
            '"' | '\'' => {
                let mut text = String::new();
                for inside in letters.by_ref() {
                    if inside == letter {
                        break;
                    }
                    text.push(inside);
                }
                texts.push(text);
            }
            '[' | ']' | '(' | ')' | ',' | ' ' | '\t' => {}
            _ => only = false,
        }
    }
    (texts, only)
}

/// What one module was read for.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Read {
    /// Its public names, in the order they stand.
    pub names: Vec<String>,
    /// The modules it imports, each by the first part of its name: `fastapi` for `fastapi.routing`.
    pub imports: Vec<String>,
}

/// Reads the text of a module: the names it offers to whoever imports it, and what it imports itself.
///
/// `every_assignment`: a name assigned at the top counts whatever it looks like. That is right
/// for the project's own modules, where `engine`, `settings` and `router` are what other files
/// import. In a package only names that begin with a capital letter or are annotated count.
pub fn read(text: &str, every_assignment: bool) -> Read {
    let mut defined: Vec<String> = Vec::new();
    let mut listed: Vec<String> = Vec::new();
    // Whether `__all__` was seen, and whether every time it was a plain list of names.
    let (mut has_list, mut list_is_whole) = (false, true);
    let mut imports: BTreeSet<String> = BTreeSet::new();
    // The indent of what stands directly inside an `if` or `try` at the top: that is still the top of the module.
    let mut inside: Option<usize> = None;
    let mut may_open = false;

    for statement in statements(text) {
        let code = statement.text.trim();
        // What a file imports is counted wherever the import stands: inside a function too.
        if let Some(rest) = code.strip_prefix("import ") {
            for part in rest.split(',') {
                let first = part.trim().split(['.', ' ']).next().unwrap_or_default();
                if importable(first) {
                    imports.insert(first.to_string());
                }
            }
        } else if let Some(rest) = code.strip_prefix("from ")
            && let Some((first, _)) = leading_name(rest.trim_start())
        {
            imports.insert(first.to_string());
        }

        let at_top = if statement.indent == 0 {
            inside = None;
            let word = code.split(|letter: char| !letter.is_alphanumeric()).next().unwrap_or_default();
            may_open =
                code.ends_with(':') && matches!(word, "if" | "elif" | "else" | "try" | "except" | "finally" | "with");
            true
        } else {
            if may_open && inside.is_none() {
                inside = Some(statement.indent);
            }
            may_open = false;
            inside == Some(statement.indent)
        };
        if !at_top {
            continue;
        }

        let code = code.strip_prefix("async ").map_or(code, str::trim_start);
        if let Some(rest) = code.strip_prefix("def ").or_else(|| code.strip_prefix("class ")) {
            if let Some((name, _)) = leading_name(rest.trim_start()) {
                defined.push(name.to_string());
            }
        } else if let Some(rest) = code.strip_prefix("from ") {
            // `from x import Y as Y`: imported to be passed on, the way packages and stubs write it.
            let Some((_, names)) = rest.split_once(" import ") else { continue };
            for part in names.split(',') {
                let part = part.trim_matches(|letter: char| letter.is_whitespace() || letter == '(' || letter == ')');
                if let Some((name, alias)) = part.split_once(" as ")
                    && name.trim() == alias.trim()
                    && importable(alias.trim())
                {
                    defined.push(alias.trim().to_string());
                }
            }
        } else if let Some(rest) = code.strip_prefix("__all__") {
            // `__all__ = [...]`, `__all__ += [...]`, `__all__.extend([...])`, `__all__: list[str] = [...]`.
            let value = match rest.split_once('=') {
                Some((before, value)) if !before.contains('(') => value,
                _ => rest
                    .trim_start()
                    .strip_prefix(".extend")
                    .or_else(|| rest.trim_start().strip_prefix(".append"))
                    .unwrap_or(rest),
            };
            let (texts, only) = quoted_texts(value);
            has_list = true;
            list_is_whole &= only && !texts.is_empty();
            listed.extend(texts);
        } else if let Some(rest) = code.strip_prefix("type ") {
            if let Some((name, after)) = leading_name(rest.trim_start())
                && after.trim_start().starts_with(['=', '['])
            {
                defined.push(name.to_string());
            }
        } else if let Some((name, rest)) = leading_name(code) {
            let rest = rest.trim_start();
            let annotated =
                rest.strip_prefix(':').is_some_and(|more| !more.trim().is_empty()) && !NOT_NAMES.contains(&name);
            let assigned = rest.starts_with('=') && !rest.starts_with("==");
            let capital = name.chars().next().is_some_and(char::is_uppercase);
            if annotated || (assigned && (every_assignment || capital)) {
                defined.push(name.to_string());
            }
        }
    }

    // A module that says what it offers is taken at its word. Where the list could not be
    // read whole (it is put together from other lists), what the module defines counts too.
    let mut names = if has_list && list_is_whole {
        listed
    } else {
        defined.extend(listed);
        defined
    };
    let mut seen = BTreeSet::new();
    names.retain(|name| importable(name) && !name.starts_with('_') && seen.insert(name.clone()));
    Read { names, imports: imports.into_iter().collect() }
}

// ----- reading a package -----

/// A module and the names it offers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Module {
    pub name: String,
    pub names: Vec<String>,
}

/// The text of a file, or nothing when it is too long, cannot be read, or the limit is spent.
fn text_within(path: &Path, bytes_left: &mut u64) -> Option<String> {
    let length = std::fs::metadata(path).ok()?.len();
    if length > LARGEST_FILE || length > *bytes_left {
        return None;
    }
    *bytes_left -= length;
    Some(String::from_utf8_lossy(&std::fs::read(path).ok()?).into_owned())
}

/// The modules of a package and what each offers. `path` is the package's folder, or the one
/// file of a package that is a single module; `name` is what it is imported as.
///
/// The folders are gone through level by level, so when a limit is reached it is the modules
/// deepest inside that are left out. Private modules (`_core`), the package's own tests and
/// linked folders are not entered.
pub fn package(path: &Path, name: &str, most_files: usize, most_bytes: u64) -> Vec<Module> {
    let mut modules = Vec::new();
    let mut bytes_left = most_bytes;
    let mut files_left = most_files;
    if path.is_file() {
        if let Some(text) = text_within(path, &mut bytes_left) {
            modules.push(Module { name: name.to_string(), names: read(&text, false).names });
        }
        modules.retain(|module| !module.names.is_empty());
        return modules;
    }
    let mut waiting = VecDeque::from([(path.to_path_buf(), name.to_string())]);
    while let Some((folder, dotted)) = waiting.pop_front() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        // A stub (`.pyi`) says what a module offers better than its code does, so it wins.
        let mut files: BTreeMap<String, PathBuf> = BTreeMap::new();
        let mut folders: BTreeMap<String, PathBuf> = BTreeMap::new();
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let file_name = entry.file_name().to_string_lossy().into_owned();
            if kind.is_dir() {
                if importable(&file_name)
                    && !file_name.starts_with('_')
                    && !matches!(file_name.as_str(), "tests" | "test")
                {
                    folders.insert(file_name, entry.path());
                }
            } else if kind.is_file()
                && let Some((stem, ending)) = file_name.rsplit_once('.')
                && matches!(ending, "py" | "pyi")
                && importable(stem)
                && (stem == "__init__" || !stem.starts_with('_'))
                && (ending == "pyi" || !files.contains_key(stem))
            {
                files.insert(stem.to_string(), entry.path());
            }
        }
        // The package itself before its modules: what it passes on is what is imported most.
        let mut ordered: Vec<(String, PathBuf)> =
            files.remove("__init__").map(|file| (dotted.clone(), file)).into_iter().collect();
        ordered.extend(files.into_iter().map(|(stem, file)| (format!("{dotted}.{stem}"), file)));
        for (module, file) in ordered {
            if files_left == 0 {
                return modules;
            }
            files_left -= 1;
            let Some(text) = text_within(&file, &mut bytes_left) else { continue };
            let names = read(&text, false).names;
            if !names.is_empty() {
                modules.push(Module { name: module, names });
            }
        }
        waiting.extend(folders.into_iter().map(|(inner, path)| (path, format!("{dotted}.{inner}"))));
    }
    modules
}

// ----- what is installed, and what the project uses of it -----

/// The name of a distribution as it is compared: `Flask_SQLAlchemy`, `flask.sqlalchemy` and
/// `flask-sqlalchemy` are the same one.
fn normal(name: &str) -> String {
    let mut out = String::new();
    for letter in name.trim().chars() {
        if matches!(letter, '-' | '_' | '.') {
            if !out.ends_with('-') {
                out.push('-');
            }
        } else {
            out.extend(letter.to_lowercase());
        }
    }
    out
}

/// What one installed distribution is: the name it is installed under, and what it is imported as.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Distribution {
    name: String,
    /// The folder that describes it, as `fastapi-0.115.0.dist-info`: it names the version.
    described_in: String,
    /// What it puts at the top of the packages folder: `yaml` for PyYAML.
    tops: Vec<String>,
    /// Whether somebody asked for it by name when it was installed.
    requested: bool,
}

/// The distributions installed in one packages folder. What describes one is read once and
/// kept until its folder changes: an environment holds hundreds, and each has a record of
/// every file it installed.
fn distributions(packages: &Path, kept: &Installed) -> Vec<Arc<Distribution>> {
    let Ok(entries) = std::fs::read_dir(packages) else { return vec![] };
    let mut found = Vec::new();
    for entry in entries.flatten() {
        let described_in = entry.file_name().to_string_lossy().into_owned();
        let Some(stem) = described_in.strip_suffix(".dist-info").or_else(|| described_in.strip_suffix(".egg-info"))
        else {
            continue;
        };
        let folder = entry.path();
        let changed = entry.metadata().and_then(|meta| meta.modified()).ok();
        let known = kept.distributions.lock().unwrap().get(&folder).filter(|(then, _)| *then == changed).cloned();
        if let Some((_, distribution)) = known {
            found.push(distribution);
            continue;
        }
        // `name-version`: the name has no dash in it, the tools write an underscore for one.
        let name = normal(stem.split('-').next().unwrap_or(stem));
        let mut tops: BTreeSet<String> = BTreeSet::new();
        if let Ok(text) = std::fs::read_to_string(folder.join("top_level.txt")) {
            tops.extend(text.lines().map(str::trim).filter(|top| importable(top)).map(str::to_string));
        }
        let record = folder.join("RECORD");
        if tops.is_empty()
            && std::fs::metadata(&record).is_ok_and(|meta| meta.len() <= LARGEST_RECORD)
            && let Ok(text) = std::fs::read_to_string(&record)
        {
            for line in text.lines() {
                let path = line.split(',').next().unwrap_or_default();
                let top = match path.split_once('/') {
                    Some((top, _)) => top,
                    None => path.strip_suffix(".py").unwrap_or_default(),
                };
                if importable(top) && top != "__pycache__" {
                    tops.insert(top.to_string());
                }
            }
        }
        if tops.is_empty() {
            tops.insert(name.replace('-', "_"));
        }
        let distribution = Arc::new(Distribution {
            name,
            described_in,
            tops: tops.into_iter().collect(),
            requested: folder.join("REQUESTED").exists(),
        });
        kept.distributions.lock().unwrap().insert(folder, (changed, distribution.clone()));
        found.push(distribution);
    }
    found.sort_by(|one, other| one.described_in.cmp(&other.described_in));
    found
}

/// The name a requirement begins with: `fastapi` in `fastapi[standard]>=0.110 ; python_version > "3.8"`.
fn required_name(requirement: &str) -> Option<String> {
    let requirement = requirement.trim();
    let end = requirement
        .find(|letter: char| !(letter.is_ascii_alphanumeric() || matches!(letter, '-' | '_' | '.')))
        .unwrap_or(requirement.len());
    let name = &requirement[..end];
    (name.chars().next().is_some_and(|first| first.is_ascii_alphanumeric())).then(|| normal(name))
}

/// The distributions a `requirements.txt` names. Options, addresses and other files are passed over.
fn named_in_requirements(text: &str) -> Vec<String> {
    text.lines()
        .map(|line| line.split(" #").next().unwrap_or_default().trim())
        .filter(|line| !line.starts_with(['#', '-']) && !line.contains("://"))
        .filter_map(required_name)
        .collect()
}

/// The distributions a `pyproject.toml` names: the texts in lists called `dependencies` or under
/// a table of them (`[project]`, `[project.optional-dependencies]`, `[dependency-groups]`), and
/// the keys of Poetry's tables, where each dependency is a line `name = "version"`.
fn named_in_pyproject(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut table = String::new();
    // The key of the list being read, while it runs over several lines.
    let mut list: Option<String> = None;
    for line in text.lines() {
        let line = line.trim();
        if list.is_none() && line.starts_with('[') {
            table =
                line.trim_matches(|letter: char| letter == '[' || letter == ']' || letter.is_whitespace()).to_string();
            continue;
        }
        let (key, value) = match (&list, line.split_once('=')) {
            (Some(key), _) => (key.clone(), line),
            (None, Some((key, value))) => (key.trim().trim_matches(['"', '\'']).to_string(), value.trim()),
            (None, None) => continue,
        };
        let about_dependencies = table.contains("dependenc") || key.contains("dependenc");
        if about_dependencies {
            // Poetry: the key is the name. `python` there is the interpreter, not a package.
            if list.is_none() && table.contains("poetry") && table.ends_with("dependencies") && key != "python" {
                found.extend(required_name(&key));
            } else {
                found.extend(
                    quoted_texts(value.split(" #").next().unwrap_or_default())
                        .0
                        .iter()
                        .filter_map(|one| required_name(one)),
                );
            }
        }
        let opens = value.matches('[').count();
        let closes = value.matches(']').count();
        list = match &list {
            None if opens > closes => Some(key),
            Some(_) if closes > opens => None,
            _ => list,
        };
    }
    found
}

/// The distributions a `setup.cfg` names: in `[options]` what follows `install_requires =` and
/// its like, and in `[options.extras_require]` what follows every key, one requirement a line.
fn named_in_setup_cfg(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut section = String::new();
    let mut in_requires = false;
    for line in text.lines() {
        let bare = line.trim();
        if bare.starts_with('[') {
            section = bare.trim_matches(|letter: char| letter == '[' || letter == ']').trim().to_string();
            in_requires = false;
            continue;
        }
        if !section.starts_with("options") || bare.is_empty() || bare.starts_with(['#', ';']) {
            continue;
        }
        // A line that is set in carries on the value of the key above it.
        if line.starts_with([' ', '\t']) {
            if in_requires {
                found.extend(required_name(bare));
            }
            continue;
        }
        let Some((key, value)) = bare.split_once('=') else { continue };
        let key = key.trim();
        in_requires = section == "options.extras_require" || key.ends_with("requires") || key.ends_with("require");
        if in_requires {
            found.extend(value.split(';').filter_map(required_name));
        }
    }
    found
}

/// The distributions the project's own files of requirements name, by their compared names.
fn declared(task_folder: &Path) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let text_of = |name: &str| std::fs::read_to_string(task_folder.join(name)).ok();
    if let Ok(entries) = std::fs::read_dir(task_folder) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("requirements") && name.ends_with(".txt") {
                found.extend(text_of(&name).iter().flat_map(|text| named_in_requirements(text)));
            }
        }
    }
    found.extend(text_of("pyproject.toml").iter().flat_map(|text| named_in_pyproject(text)));
    found.extend(text_of("setup.cfg").iter().flat_map(|text| named_in_setup_cfg(text)));
    found
}

// ----- the project's own files -----

/// Whether a file of a task, by its path, is one the list is made from: a file of Python, or
/// one that names what the project requires. When such a file is written the list is outdated.
pub fn decides(path: &str) -> bool {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    name.ends_with(".py")
        || matches!(name, "pyproject.toml" | "setup.cfg")
        || (name.starts_with("requirements") && name.ends_with(".txt"))
}

/// Whether what was heard about the files of a task makes its list outdated. `paths`: the files
/// that were named; `other_entries`: the folders in which something came or went, where the watch
/// says that apart from the paths; `much`: more happened than was named.
///
/// A folder whose entries changed counts by itself. A watch that follows folders one by one, as
/// the one of Linux does, does not name a file written into a folder made a moment before: it
/// only says that the folder above has a new entry. Without this, such a module was listed only
/// when the list grew old.
pub fn outdated_by(paths: &[String], other_entries: Option<&[String]>, much: bool) -> bool {
    much || other_entries.is_some_and(|folders| !folders.is_empty()) || paths.iter().any(|path| decides(path))
}

/// What one file of the project gave when it was last read, and the state it was read in.
#[derive(Debug, Clone)]
pub struct OwnFile {
    changed: Option<SystemTime>,
    length: u64,
    read: Read,
}

/// The files of the project that were read, by their paths.
pub type OwnFiles = HashMap<PathBuf, OwnFile>;

/// The module a file of the project is, by its path from the project's folder: `app.models`
/// for `app/models.py`, `app` for `app/__init__.py`. A folder `src` at the top is where the
/// modules start, as the language server takes it. `None` for a file nobody imports by name:
/// one outside any package that can be named, a private one, a file of tests.
fn own_module(path_in_folder: &Path) -> Option<String> {
    let mut parts: Vec<String> =
        path_in_folder.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect();
    let file = parts.pop()?;
    let stem = file.strip_suffix(".py")?;
    if parts.first().is_some_and(|first| first == "src") {
        parts.remove(0);
    }
    // A file of tests is run, not imported: its names would only crowd the list.
    if stem.starts_with("test_") || stem.ends_with("_test") {
        return None;
    }
    if stem != "__init__" {
        parts.push(stem.to_string());
    }
    (!parts.is_empty() && parts.iter().all(|part| importable(part) && !part.starts_with('_'))).then(|| parts.join("."))
}

/// Reads the Python files of the project: its own, not what is installed in it. A file that
/// was not written since `before` was made is not read again.
fn own_files(task_folder: &Path, before: &OwnFiles) -> OwnFiles {
    let walk = ignore::WalkBuilder::new(task_folder)
        .hidden(true)
        .max_depth(Some(DEEPEST))
        .sort_by_file_name(|one, other| one.cmp(other))
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            // An environment and what is installed are not the project's own code, ignored by git or not.
            !(entry.file_type().is_some_and(|kind| kind.is_dir())
                && (matches!(&*name, "node_modules" | "__pycache__" | "site-packages")
                    || entry.path().join("pyvenv.cfg").is_file()))
        })
        .build();
    let mut found = OwnFiles::new();
    for entry in walk.flatten() {
        if found.len() >= MOST_OWN_FILES {
            break;
        }
        let path = entry.path();
        if !entry.file_type().is_some_and(|kind| kind.is_file()) || path.extension().is_none_or(|end| end != "py") {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let (changed, length) = (meta.modified().ok(), meta.len());
        if let Some(known) = before.get(path).filter(|known| known.changed == changed && known.length == length) {
            found.insert(path.to_path_buf(), known.clone());
            continue;
        }
        let mut limit = LARGEST_FILE;
        let read = text_within(path, &mut limit).map(|text| read(&text, true)).unwrap_or_default();
        found.insert(path.to_path_buf(), OwnFile { changed, length, read });
    }
    found
}

// ----- the list -----

/// A name that can be imported, and where from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub name: String,
    pub module: String,
    /// Whether the module is the project's own.
    pub own: bool,
}

/// Everything a task can import by name.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Listed {
    entries: Vec<Entry>,
    /// What the project uses, by the first part of a module's name: its packages, and its own modules.
    pub used: Vec<String>,
}

impl Listed {
    /// The best first: the project's own before its packages, the name as it was typed before
    /// one that differs in case, then a module nearer the top of its package.
    fn in_order<'a>(mut found: Vec<&'a Entry>, typed: &str) -> Vec<&'a Entry> {
        found.sort_by_key(|entry| {
            let entry: &Entry = entry;
            (!entry.own, !entry.name.starts_with(typed), &entry.name, entry.module.matches('.').count(), &entry.module)
        });
        found
    }

    /// The names that begin with what was typed, whatever the case of the letters: at most
    /// `most` of them, and whether there were more.
    pub fn starting_with(&self, typed: &str, most: usize) -> (Vec<&Entry>, bool) {
        let wanted = typed.to_lowercase();
        if wanted.is_empty() {
            return (vec![], false);
        }
        let found: Vec<&Entry> =
            self.entries.iter().filter(|entry| entry.name.to_lowercase().starts_with(&wanted)).collect();
        let more = found.len() > most;
        let mut found = Self::in_order(found, typed);
        found.truncate(most);
        (found, more)
    }

    /// Every module that offers exactly this name.
    pub fn called(&self, name: &str) -> Vec<&Entry> {
        Self::in_order(self.entries.iter().filter(|entry| entry.name == name).collect(), name)
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// What was read of what is installed, kept from one making of a list to the next. One for the
/// whole core: tasks of one project share an environment. It holds one entry for each package
/// and distribution ever looked at, and a newer state takes the place of the older.
#[derive(Default)]
pub struct Installed {
    /// By the path of each package.
    packages: Mutex<HashMap<PathBuf, ReadPackage>>,
    /// By the folder that describes each distribution.
    distributions: Mutex<HashMap<PathBuf, ReadDistribution>>,
}

/// A package as it was read: what told its version then, and its modules.
type ReadPackage = (String, Arc<Vec<Module>>);
/// A distribution as it was read: when the folder that describes it last changed, and what it said.
type ReadDistribution = (Option<SystemTime>, Arc<Distribution>);

/// What tells one state of an installed package from another: the folders that describe the
/// distributions it belongs to (their names hold the version), and when its own folder last changed.
fn stamp(path: &Path, owners: &[&Arc<Distribution>]) -> String {
    let changed = std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    let described: Vec<&str> = owners.iter().map(|owner| owner.described_in.as_str()).collect();
    format!("{} {changed:?}", described.join(" "))
}

/// Makes the list of a task: reads the project's own files and the packages it uses.
/// `environment` is the folder of the project's environment, when it has one.
pub fn list(environment: Option<&Path>, task_folder: &Path, kept: &Installed, before: &OwnFiles) -> (Listed, OwnFiles) {
    let own = own_files(task_folder, before);
    let mut entries = Vec::new();
    let mut used: BTreeSet<String> = BTreeSet::new();
    let mut imported: BTreeSet<&str> = BTreeSet::new();
    let mut paths: Vec<&PathBuf> = own.keys().collect();
    paths.sort();
    for path in paths {
        let file = &own[path];
        imported.extend(file.read.imports.iter().map(String::as_str));
        let Some(module) = path.strip_prefix(task_folder).ok().and_then(own_module) else { continue };
        used.extend(module.split('.').next().map(str::to_string));
        entries.extend(file.read.names.iter().map(|name| Entry {
            name: name.clone(),
            module: module.clone(),
            own: true,
        }));
    }

    let named = declared(task_folder);
    for folder in environment.into_iter().flat_map(packages_folders) {
        let installed = distributions(&folder, kept);
        // What stands at the top of the folder, and the distributions each belongs to. Most
        // packages belong to one; some are shared by several, and one copied in by hand has none.
        let mut tops: BTreeSet<String> = BTreeSet::new();
        modules_in(&folder, &mut tops);
        let mut owners: BTreeMap<&str, Vec<&Arc<Distribution>>> = BTreeMap::new();
        for distribution in &installed {
            for top in &distribution.tops {
                owners.entry(top.as_str()).or_default().push(distribution);
            }
        }
        for top in &tops {
            let its = owners.get(top.as_str()).map(Vec::as_slice).unwrap_or_default();
            let wanted = imported.contains(top.as_str())
                || named.contains(&normal(top))
                || its.iter().any(|owner| {
                    named.contains(&owner.name) || (owner.requested && !TOOLS.contains(&owner.name.as_str()))
                });
            // A module of the project's own with the same name is the one an import finds.
            if !wanted || used.contains(top) {
                continue;
            }
            let path = [folder.join(top), folder.join(format!("{top}.pyi")), folder.join(format!("{top}.py"))]
                .into_iter()
                .find(|path| path.exists());
            let Some(path) = path else { continue };
            let now = stamp(&path, its);
            let known = kept
                .packages
                .lock()
                .unwrap()
                .get(&path)
                .filter(|(then, _)| *then == now)
                .map(|(_, modules)| modules.clone());
            let modules = known.unwrap_or_else(|| {
                let modules = Arc::new(package(&path, top, MOST_FILES, MOST_BYTES));
                kept.packages.lock().unwrap().insert(path.clone(), (now, modules.clone()));
                modules
            });
            used.insert(top.clone());
            for module in modules.iter() {
                entries.extend(module.names.iter().map(|name| Entry {
                    name: name.clone(),
                    module: module.name.clone(),
                    own: false,
                }));
            }
        }
    }
    (Listed { entries, used: used.into_iter().collect() }, own)
}

// ----- keeping the lists of the tasks -----

#[derive(Default)]
struct Kept {
    listed: Option<Arc<Listed>>,
    /// When the list was last made. `None`: it is to be made again at the next chance.
    made: Option<Instant>,
    making: bool,
    /// Said to be outdated while it was being made: what was read may be the old state.
    again: bool,
    /// What the project's own files gave last time, so only the ones written since are read.
    own: Arc<OwnFiles>,
}

/// Keeps the list of every task, and makes each again when it is asked for and has grown old.
#[derive(Default)]
pub struct Names {
    tasks: Mutex<HashMap<String, Kept>>,
    installed: Arc<Installed>,
}

impl Names {
    /// The list of a task as it is now: `None` until it was made for the first time. When
    /// there is none, or it is old, a new one is started in the background; the next
    /// question finds it. Nobody waits here for a file to be read.
    pub fn of(
        self: &Arc<Self>,
        task_id: &str,
        task_folder: &Path,
        project_folder: Option<&Path>,
    ) -> Option<Arc<Listed>> {
        let before = {
            let mut tasks = self.tasks.lock().unwrap();
            let kept = tasks.entry(task_id.to_string()).or_default();
            let listed = kept.listed.clone();
            if kept.making || kept.made.is_some_and(|made| made.elapsed() < FRESH_FOR) {
                return listed;
            }
            // Without a runtime to work in (a test that asks from outside one) the list stays as it is.
            let Ok(runtime) = tokio::runtime::Handle::try_current() else { return listed };
            kept.making = true;
            (listed, kept.own.clone(), runtime)
        };
        let (listed, own_before, runtime) = before;
        let names = self.clone();
        let (task_id, task_folder) = (task_id.to_string(), task_folder.to_path_buf());
        let project_folder = project_folder.map(Path::to_path_buf);
        runtime.spawn_blocking(move || {
            let started = Instant::now();
            // The files read are whatever is on the disk. Should one of them break the reading, the
            // list that was there stays, and the next question tries again.
            let made = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let found = environment(&task_folder, project_folder.as_deref());
                list(found.folder.as_deref(), &task_folder, &names.installed, &own_before)
            }));
            let mut tasks = names.tasks.lock().unwrap();
            // A task that was closed meanwhile has no use for its list.
            let Some(kept) = tasks.get_mut(&task_id) else { return };
            kept.making = false;
            let Ok((listed, own)) = made else { return };
            tracing::debug!(
                "Listed {} names of Python that task {task_id} can import, from {:?}, in {:?}",
                listed.len(),
                listed.used,
                started.elapsed()
            );
            kept.listed = Some(Arc::new(listed));
            kept.own = Arc::new(own);
            kept.made = (!kept.again).then_some(started);
            kept.again = false;
        });
        listed
    }

    /// The list of a task is no longer true (packages were installed): it is made again when next asked for.
    pub fn outdated(&self, task_id: &str) {
        if let Some(kept) = self.tasks.lock().unwrap().get_mut(task_id) {
            kept.made = None;
            kept.again = kept.making;
        }
    }

    /// The task is gone, and its list with it.
    pub fn forget(&self, task_id: &str) {
        self.tasks.lock().unwrap().remove(task_id);
    }

    /// What `lsp.pythonNames` answers from a list: the names that begin with `typed`, or the
    /// modules that offer exactly `name`.
    pub fn answer(listed: Option<&Listed>, typed: Option<&str>, name: Option<&str>) -> Value {
        let Some(listed) = listed else { return json!({ "ready": false, "names": [], "more": false, "used": [] }) };
        let (found, more) = match (name, typed) {
            (Some(name), _) => (listed.called(name), false),
            (None, Some(typed)) => listed.starting_with(typed, MOST_OFFERED),
            (None, None) => (vec![], false),
        };
        let names: Vec<Value> =
            found.iter().map(|entry| json!({ "name": entry.name, "module": entry.module, "own": entry.own })).collect();
        json!({ "ready": true, "names": names, "more": more, "used": listed.used })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder for one test, removed when the value is dropped.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ae-pynames-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(crate::paths::real_path(&dir).unwrap())
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.0.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        /// An environment in `venv`, and the path of its packages from the folder.
        fn environment(&self) -> String {
            self.write("venv/pyvenv.cfg", "home = /usr/bin\nversion = 3.12.11\n");
            self.write(if cfg!(windows) { "venv/Scripts/python.exe" } else { "venv/bin/python" }, "");
            if cfg!(windows) { "venv/Lib/site-packages".into() } else { "venv/lib/python3.12/site-packages".into() }
        }

        fn listed(&self) -> Listed {
            list(Some(&self.0.join("venv")), &self.0, &Installed::default(), &OwnFiles::new()).0
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn names(text: &str) -> Vec<String> {
        read(text, false).names
    }

    /// The modules that offer a name, in the order they are given out.
    fn modules_of(listed: &Listed, name: &str) -> Vec<String> {
        listed.called(name).iter().map(|entry| entry.module.clone()).collect()
    }

    #[test]
    fn a_module_offers_what_it_defines_at_its_top() {
        let text = r#"#!/usr/bin/env python
"""What this module is.

def not_a_function(): this line is text
"""
from __future__ import annotations

import os

LIMIT = 10
JsonValue = dict[str, "JsonValue"]
default_timeout: float = 5.0
plain: int
logger = logging.getLogger(__name__)
_private = 1
LIMIT == 10
other.attribute = 2
first, second = 1, 2


def mount(path: str,
          app=None):
    inner = 1
    def helper(): ...
    return inner


async def serve(): ...


class StaticFiles(Base):
    Chunk = 1024

    def get_response(self): ...


class _Hidden: ...


@decorated
def decorated_one(): ...


type Alias = int

TABLE = {
    "def trap": 1,
'class Trap': 2,
}
"#;
        assert_eq!(
            names(text),
            [
                "LIMIT",
                "JsonValue",
                "default_timeout",
                "plain",
                "mount",
                "serve",
                "StaticFiles",
                "decorated_one",
                "Alias",
                "TABLE"
            ]
        );
        // In a file of the project itself whatever is assigned at the top is something other files import.
        let own = read("engine = create_engine(URL)\nSessionLocal = sessionmaker()\n_cache = {}\n", true).names;
        assert_eq!(own, ["engine", "SessionLocal"]);
    }

    #[test]
    fn what_stands_directly_inside_an_if_or_a_try_at_the_top_is_still_the_top() {
        let text = "\
if TYPE_CHECKING:
    Loop = AbstractEventLoop
    def stub(): ...
        def deeper(): ...
else:
    Loop = object

try:
    import ujson
except ImportError:
    class Fallback:
        def method(self): ...

def outer():
    class Local: ...
else_: int = 1
";
        assert_eq!(names(text), ["Loop", "stub", "Fallback", "outer", "else_"]);
    }

    #[test]
    fn what_is_imported_to_be_passed_on_is_offered_and_a_plain_import_is_not() {
        let text = "\
from starlette.staticfiles import StaticFiles as StaticFiles  # noqa
from .applications import (
    FastAPI as FastAPI,
    Starlette as _Starlette,
    Request,
)
from . import status as status
import typing as typing
from os import path
";
        assert_eq!(names(text), ["StaticFiles", "FastAPI", "status"]);
    }

    #[test]
    fn a_module_that_lists_what_it_offers_is_taken_at_its_word() {
        let text = "\
from .main import BaseModel, _internal
from .fields import Field

__all__ = [
    'BaseModel',  # the model
    \"Field\",
    '_internal',
]
__all__ += ['create_model']

def create_model(): ...
def helper_nobody_named(): ...
";
        assert_eq!(names(text), ["BaseModel", "Field", "create_model"]);
        // A tuple, an annotation, and `extend` with a list written out are read the same way.
        assert_eq!(
            names("__all__: tuple[str, ...] = ('one', 'two')\n__all__.extend(['three'])\n"),
            ["one", "two", "three"]
        );
        // A list put together from others cannot be read whole: what the module defines counts too.
        let joined = "from .base import *\n__all__ = base.__all__ + ['extra']\n\ndef defined_here(): ...\n";
        assert_eq!(names(joined), ["defined_here", "extra"]);
        assert_eq!(names("__all__ = [name for name in dir() if name.isupper()]\nLIMIT = 1\n"), ["LIMIT"]);
    }

    #[test]
    fn a_file_says_which_modules_it_imports_wherever_the_import_stands() {
        let text = "\
import os, sys as system
import fastapi.staticfiles
from sqlalchemy.orm import Session
from . import models
from .database import engine
x = 'import nothing'

def later():
    import httpx
    from yaml import safe_load
";
        assert_eq!(read(text, true).imports, ["fastapi", "httpx", "os", "sqlalchemy", "sys", "yaml"]);
    }

    #[test]
    fn broken_and_odd_code_is_read_as_far_as_it_goes() {
        // A text that is never closed ends with its line; a bracket that is never closed takes the rest.
        assert_eq!(names("first = 'open\nclass After: ...\n"), ["After"]);
        assert_eq!(names("class Before: ...\nBROKEN = [1,\nclass Swallowed: ...\n"), ["Before", "BROKEN"]);
        // A line carried on with a backslash, Windows line ends, a file without a last line break.
        assert_eq!(names("TOTAL = 1 + \\\n    2\r\nclass Next: ...\r\ndef last(): ..."), ["TOTAL", "Next", "last"]);
        assert_eq!(names(""), Vec::<String>::new());
        // Two quotes are an empty text, not the start of a long one.
        assert_eq!(names("EMPTY = ''\nclass Seen: ...\n"), ["EMPTY", "Seen"]);
    }

    #[test]
    fn a_package_is_read_module_by_module_without_its_private_parts() {
        let folder = Folder::new("package");
        folder.write("fastapi/__init__.py", "from .applications import FastAPI as FastAPI\n");
        folder.write("fastapi/applications.py", "class FastAPI: ...\n_registry = {}\n");
        folder
            .write("fastapi/staticfiles.py", "from starlette.staticfiles import StaticFiles as StaticFiles  # noqa\n");
        folder.write("fastapi/_compat.py", "class Hidden: ...\n");
        folder.write("fastapi/_internal/tools.py", "class AlsoHidden: ...\n");
        folder.write("fastapi/tests/test_app.py", "class TestOfThePackage: ...\n");
        folder.write("fastapi/security/__init__.py", "from .oauth2 import OAuth2 as OAuth2\n");
        folder.write("fastapi/security/oauth2.py", "class OAuth2: ...\nclass OAuth2PasswordBearer: ...\n");
        // A stub beside the code is what is read.
        folder.write("fastapi/params.py", "class FromCode: ...\n");
        folder.write("fastapi/params.pyi", "class Depends: ...\n");
        folder.write("fastapi/empty.py", "import os\n");
        folder.write("fastapi/notes.txt", "class NotPython: ...\n");
        folder.write("fastapi/py.typed", "");

        let read = |files, bytes| -> Vec<String> {
            package(&folder.0.join("fastapi"), "fastapi", files, bytes)
                .into_iter()
                .map(|module| format!("{}: {}", module.name, module.names.join(" ")))
                .collect()
        };
        assert_eq!(
            read(MOST_FILES, MOST_BYTES),
            [
                "fastapi: FastAPI",
                "fastapi.applications: FastAPI",
                "fastapi.params: Depends",
                "fastapi.staticfiles: StaticFiles",
                "fastapi.security: OAuth2",
                "fastapi.security.oauth2: OAuth2 OAuth2PasswordBearer"
            ]
        );
        // The limits cut off what lies deepest: the package itself and its nearest modules are read first.
        assert_eq!(
            read(3, MOST_BYTES),
            ["fastapi: FastAPI", "fastapi.applications: FastAPI"],
            "the third file offers nothing"
        );
        assert_eq!(read(5, MOST_BYTES).last().unwrap(), "fastapi.staticfiles: StaticFiles");
        // 45 bytes hold the first file; the files that no longer fit are passed over.
        assert_eq!(read(MOST_FILES, 45), ["fastapi: FastAPI"]);
        // A package that is one file.
        folder.write("six.py", "def moves(): ...\n");
        let single = package(&folder.0.join("six.py"), "six", MOST_FILES, MOST_BYTES);
        assert_eq!(single, [Module { name: "six".into(), names: vec!["moves".into()] }]);
    }

    #[test]
    fn the_requirements_of_a_project_are_read_from_the_files_that_name_them() {
        let requirements = "\
# the app
fastapi[standard]>=0.110 ; python_version > '3.8'
SQLAlchemy==2.0.1  # the database
-r other.txt
--index-url https://example.com/simple
git+https://example.com/repo.git
./local/package
python_dateutil
";
        assert_eq!(named_in_requirements(requirements), ["fastapi", "sqlalchemy", "python-dateutil"]);

        let pyproject = r#"
[build-system]
requires = ["setuptools>=61"]

[project]
name = "shop"
dependencies = [
    "fastapi>=0.110",
    'httpx',  # the client
]

[project.optional-dependencies]
dev = ["pytest>=8", "ruff"]

[dependency-groups]
docs = ["mkdocs"]

[tool.poetry.dependencies]
python = "^3.12"
PyYAML = "^6.0"
uvicorn = { version = "^0.30", extras = ["standard"] }

[tool.poetry.group.dev.dependencies]
black = "*"

[tool.ruff]
select = ["E", "F"]
"#;
        assert_eq!(
            named_in_pyproject(pyproject),
            ["fastapi", "httpx", "pytest", "ruff", "mkdocs", "pyyaml", "uvicorn", "black"]
        );

        let setup = "\
[metadata]
name = shop
requires = nothing-from-here

[options]
packages = find:
install_requires =
    fastapi>=0.110
    requests
tests_require = pytest; coverage

[options.extras_require]
dev =
    black
docs = sphinx

[tool:pytest]
addopts = -q
";
        assert_eq!(named_in_setup_cfg(setup), ["fastapi", "requests", "pytest", "coverage", "black", "sphinx"]);
    }

    #[test]
    fn the_packages_listed_are_the_ones_the_project_imports_names_or_asked_for() {
        let folder = Folder::new("used");
        let packages = folder.environment();
        let install = |name: &str, version: &str, top: &str, files: &[(&str, &str)], requested: bool| {
            let about = format!("{packages}/{name}-{version}.dist-info");
            let mut record = format!("{name}-{version}.dist-info/RECORD,,\n../../../bin/{name},sha256=x,1\n");
            for (file, text) in files {
                folder.write(&format!("{packages}/{top}/{file}"), text);
                record.push_str(&format!("{top}/{file},sha256=x,1\n"));
            }
            folder.write(&format!("{about}/RECORD"), &record);
            if requested {
                folder.write(&format!("{about}/REQUESTED"), "");
            }
        };
        let reexport = "from starlette.staticfiles import StaticFiles as StaticFiles\n";
        install(
            "fastapi",
            "0.115.0",
            "fastapi",
            &[("__init__.py", "class FastAPI: ...\n"), ("staticfiles.py", reexport)],
            false,
        );
        install(
            "starlette",
            "0.38.0",
            "starlette",
            &[("__init__.py", ""), ("staticfiles.py", "class StaticFiles: ...\n")],
            false,
        );
        install("SQLAlchemy", "2.0.1", "sqlalchemy", &[("__init__.py", "def create_engine(): ...\n")], false);
        install("PyYAML", "6.0", "yaml", &[("__init__.py", "def safe_load(): ...\n")], false);
        install("httpx", "0.27.0", "httpx", &[("__init__.py", "class Client: ...\n")], true);
        install("pip", "24.0", "pip", &[("__init__.py", "def main(): ...\n")], true);
        install("pytest", "8.0", "_pytest", &[("__init__.py", "class Private: ...\n")], true);
        // A package somebody copied in, which no distribution describes.
        folder.write(&format!("{packages}/copied/__init__.py"), "class Copied: ...\n");
        folder.write(&format!("{packages}/unused/__init__.py"), "class Unused: ...\n");

        folder.write("main.py", "from fastapi import FastAPI\nimport copied\n\napp = FastAPI()\n");
        folder.write("requirements.txt", "sqlalchemy>=2\n");
        folder.write("requirements-dev.txt", "pyyaml\n");

        let listed = folder.listed();
        // The name comes from the package the project uses, not from the one that defines it.
        assert_eq!(modules_of(&listed, "StaticFiles"), ["fastapi.staticfiles"]);
        assert_eq!(modules_of(&listed, "FastAPI"), ["fastapi"], "imported by a file of the project");
        assert_eq!(
            modules_of(&listed, "create_engine"),
            ["sqlalchemy"],
            "named in requirements.txt, whatever the case"
        );
        assert_eq!(
            modules_of(&listed, "safe_load"),
            ["yaml"],
            "named in another file of requirements, by the name it is installed under"
        );
        assert_eq!(modules_of(&listed, "Client"), ["httpx"], "asked for by name when it was installed");
        assert_eq!(modules_of(&listed, "Copied"), ["copied"]);
        assert_eq!(modules_of(&listed, "app"), ["main"], "the project's own");
        for unwanted in ["main", "Unused", "Private"] {
            assert!(listed.called(unwanted).is_empty(), "{unwanted} must not be listed: {listed:?}");
        }
        assert!(!listed.used.contains(&"pip".to_string()), "every environment has it: {:?}", listed.used);
        assert_eq!(listed.used, ["copied", "fastapi", "httpx", "main", "sqlalchemy", "yaml"]);

        // Starlette named too: the name is offered once for each module that has it, the nearest to a top first.
        folder.write("requirements.txt", "sqlalchemy>=2\nstarlette\n");
        assert_eq!(modules_of(&folder.listed(), "StaticFiles"), ["fastapi.staticfiles", "starlette.staticfiles"]);
        // Without an environment only the project's own is there.
        let bare = list(None, &folder.0, &Installed::default(), &OwnFiles::new()).0;
        assert_eq!((bare.used.as_slice(), bare.len()), (["main".to_string()].as_slice(), 1));
    }

    #[test]
    fn the_modules_of_the_project_itself_are_listed_by_the_names_they_are_imported_under() {
        let folder = Folder::new("own");
        let packages = folder.environment();
        folder.write(&format!("{packages}/installed/__init__.py"), "class Installed: ...\n");
        folder.write("app/__init__.py", "");
        folder.write("app/models.py", "class Order: ...\n");
        folder.write("app/database.py", "engine = None\n\ndef get_db(): ...\n");
        folder.write("app/_secret.py", "class Secret: ...\n");
        folder.write("src/shop/cart.py", "class Cart: ...\n");
        folder.write("tests/test_orders.py", "import installed\n\ndef test_order(): ...\n");
        folder.write("tests/helpers.py", "def make_order(): ...\n");
        folder.write("my-scripts/tool.py", "def run(): ...\n");
        folder.write("node_modules/thing/setup.py", "class FromNode: ...\n");
        folder.write(".hidden/conf.py", "class HiddenOne: ...\n");

        let listed = folder.listed();
        assert_eq!(modules_of(&listed, "Order"), ["app.models"]);
        assert_eq!(modules_of(&listed, "engine"), ["app.database"]);
        assert_eq!(modules_of(&listed, "Cart"), ["shop.cart"], "a folder src is where the modules start");
        assert_eq!(modules_of(&listed, "make_order"), ["tests.helpers"]);
        // A file of tests is not imported from, but what it imports is used by the project.
        assert_eq!(modules_of(&listed, "Installed"), ["installed"]);
        for unwanted in ["test_order", "Secret", "run", "FromNode", "HiddenOne"] {
            assert!(listed.called(unwanted).is_empty(), "{unwanted} must not be listed");
        }
        assert_eq!(listed.used, ["app", "installed", "shop", "tests"]);
        assert_eq!(own_module(Path::new("app/__init__.py")).as_deref(), Some("app"));
        assert_eq!(own_module(Path::new("__init__.py")), None);
        assert_eq!(own_module(Path::new("notes.txt")), None);
    }

    #[test]
    fn names_are_found_by_how_they_begin_the_project_first_and_no_more_than_asked() {
        let entry = |name: &str, module: &str, own: bool| Entry { name: name.into(), module: module.into(), own };
        let listed = Listed {
            entries: vec![
                entry("Router", "fastapi.routing", false),
                entry("Router", "fastapi", false),
                entry("route", "starlette.routing", false),
                entry("Routes", "app.urls", true),
                entry("Request", "fastapi", false),
            ],
            used: vec![],
        };
        let shown = |found: Vec<&Entry>| -> Vec<String> {
            found.iter().map(|entry| format!("{} {}", entry.name, entry.module)).collect()
        };
        let (found, more) = listed.starting_with("Rou", 10);
        assert_eq!(
            shown(found),
            ["Routes app.urls", "Router fastapi", "Router fastapi.routing", "route starlette.routing"],
            "the project's own, then the name as typed with the nearest module first, then the other case"
        );
        assert!(!more);
        let (found, more) = listed.starting_with("ro", 2);
        assert_eq!((shown(found), more), (vec!["Routes app.urls".to_string(), "route starlette.routing".into()], true));
        assert_eq!(listed.starting_with("", 10), (vec![], false));
        assert_eq!(shown(listed.called("Router")), ["Router fastapi", "Router fastapi.routing"]);
        assert!(listed.called("router").is_empty(), "a fix is for the name as it is written");

        // What the interface is given.
        assert_eq!(
            Names::answer(Some(&listed), Some("Req"), None),
            json!({ "ready": true, "names": [{ "name": "Request", "module": "fastapi", "own": false }], "more": false, "used": [] })
        );
        assert_eq!(Names::answer(Some(&listed), None, Some("Routes"))["names"][0]["own"], true);
        assert_eq!(
            Names::answer(None, Some("Req"), None),
            json!({ "ready": false, "names": [], "more": false, "used": [] })
        );
    }

    #[test]
    fn a_package_is_read_again_only_when_its_version_changes_and_a_file_of_the_project_when_it_is_written() {
        let folder = Folder::new("kept");
        let packages = folder.environment();
        folder.write(&format!("{packages}/orders-1.0.dist-info/REQUESTED"), "");
        folder.write(&format!("{packages}/orders-1.0.dist-info/RECORD"), "orders/__init__.py,,\n");
        folder.write(&format!("{packages}/orders/__init__.py"), "class Order: ...\n");
        folder.write("main.py", "def first(): ...\n");
        let kept = Installed::default();
        let venv = folder.0.join("venv");
        let (listed, own) = list(Some(&venv), &folder.0, &kept, &OwnFiles::new());
        assert_eq!(modules_of(&listed, "Order"), ["orders"]);

        // The same version: what the package gave is kept, whatever happened inside it.
        folder.write(&format!("{packages}/orders/__init__.py"), "class Changed: ...\n");
        let (listed, _) = list(Some(&venv), &folder.0, &kept, &own);
        assert_eq!(modules_of(&listed, "Order"), ["orders"]);
        // Another version of it is installed: it is read again.
        std::fs::remove_dir_all(folder.0.join(format!("{packages}/orders-1.0.dist-info"))).unwrap();
        folder.write(&format!("{packages}/orders-1.1.dist-info/REQUESTED"), "");
        folder.write(&format!("{packages}/orders-1.1.dist-info/RECORD"), "orders/__init__.py,,\n");
        let (listed, _) = list(Some(&venv), &folder.0, &kept, &own);
        assert_eq!((modules_of(&listed, "Changed"), listed.called("Order").len()), (vec!["orders".to_string()], 0));

        // Asked for by name later, though it was there already: what describes it changed, and is read again.
        folder.write(&format!("{packages}/plain-1.0.dist-info/RECORD"), "plain/__init__.py,,\n");
        folder.write(&format!("{packages}/plain/__init__.py"), "class Plain: ...\n");
        assert!(list(Some(&venv), &folder.0, &kept, &own).0.called("Plain").is_empty(), "nobody uses it yet");
        std::thread::sleep(Duration::from_millis(20));
        folder.write(&format!("{packages}/plain-1.0.dist-info/REQUESTED"), "");
        assert_eq!(modules_of(&list(Some(&venv), &folder.0, &kept, &own).0, "Plain"), ["plain"]);

        // A file of the project that was not written since is not read again: what is kept for it is given out.
        let mut doctored = own.clone();
        doctored.get_mut(&folder.0.join("main.py")).unwrap().read.names = vec!["kept_from_before".into()];
        let (listed, _) = list(Some(&venv), &folder.0, &kept, &doctored);
        assert_eq!(modules_of(&listed, "kept_from_before"), ["main"]);
        // Written again, with another length: read again.
        folder.write("main.py", "def first(): ...\n\ndef second(): ...\n");
        let (listed, _) = list(Some(&venv), &folder.0, &kept, &doctored);
        assert_eq!(
            (modules_of(&listed, "second"), listed.called("kept_from_before").len()),
            (vec!["main".to_string()], 0)
        );
    }

    #[test]
    fn a_folder_with_new_entries_outdates_the_list_though_no_file_is_named() {
        let named = |paths: &[&str]| paths.iter().map(|path| path.to_string()).collect::<Vec<_>>();
        // The editor's own doing names the files; only those the list is made from count.
        assert!(outdated_by(&named(&["app/models.py"]), None, false));
        assert!(!outdated_by(&named(&["README.md"]), None, false));
        // The watch of Linux, for `mkdir app` and a file written into it at once: the folder above
        // has a new entry, and no file is named.
        assert!(outdated_by(&[], Some(&named(&[""])), false));
        assert!(!outdated_by(&[], Some(&[]), false));
        // More happened than was named.
        assert!(outdated_by(&[], None, true));
    }

    #[test]
    fn the_files_that_decide_the_list_are_python_and_the_files_of_requirements() {
        for path in
            ["main.py", "app/models.py", "requirements.txt", "requirements-dev.txt", "pyproject.toml", "setup.cfg"]
        {
            assert!(decides(path), "{path}");
        }
        for path in ["README.md", "app/models.pyc", "notes/requirements.md", "package.json"] {
            assert!(!decides(path), "{path}");
        }
    }

    #[tokio::test]
    async fn the_list_of_a_task_is_made_in_the_background_and_again_when_it_is_said_to_be_outdated() {
        let folder = Folder::new("task");
        let packages = folder.environment();
        folder.write(&format!("{packages}/orders/__init__.py"), "class Order: ...\n");
        folder.write("main.py", "import orders\nimport later\n");
        let names = Arc::new(Names::default());
        let until = |wanted: &'static str| {
            let (names, root) = (names.clone(), folder.0.clone());
            async move {
                for _ in 0..500 {
                    let listed = names.of("t1", &root, None);
                    if listed.is_some_and(|listed| !listed.called(wanted).is_empty()) {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                panic!("{wanted} was never listed");
            }
        };
        // Nobody waits for the first list: the first question is answered with nothing.
        assert!(names.of("t1", &folder.0, None).is_none());
        until("Order").await;

        // A package installed later is not in a list that is still fresh.
        folder.write(&format!("{packages}/later/__init__.py"), "class Later: ...\n");
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(names.of("t1", &folder.0, None).unwrap().called("Later").is_empty());
        // Said to be outdated, as when the environment changes, it is made again at the next question.
        names.outdated("t1");
        until("Later").await;
        // A task that is gone leaves nothing behind.
        names.forget("t1");
        assert!(names.tasks.lock().unwrap().is_empty());
    }
}
