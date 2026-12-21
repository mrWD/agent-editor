//! Which program runs a project's tests, how it is asked for some of them, and what it says.
//!
//! The runner is told from the project's own files, for the folder a file of tests is in:
//! pytest for Python, vitest or jest as `package.json` names them, `cargo test` under a
//! `Cargo.toml`, `go test` under a `go.mod`. One test, a group, a file or everything is asked
//! for in the runner's own words. How each test went is read from what the runner can say
//! exactly: pytest writes a JUnit file, vitest and jest write JSON; for cargo and go the lines
//! they print are read.

use super::find::{self, Found, Language};
use crate::checks::quoted;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// The programs that are known to run tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Kind {
    Pytest,
    Vitest,
    Jest,
    Cargo,
    Go,
}

impl Kind {
    /// The name the user knows it by.
    pub fn name(self) -> &'static str {
        match self {
            Self::Pytest => "pytest",
            Self::Vitest => "vitest",
            Self::Jest => "jest",
            Self::Cargo => "cargo test",
            Self::Go => "go test",
        }
    }
}

/// A runner, and where it is started.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Runner {
    pub kind: Kind,
    /// The folder it is started in, from the task's folder; empty for that folder itself.
    pub dir: String,
    /// How it is called: what a command of it begins with.
    pub program: String,
}

/// What is asked for: a file, or one test or group of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wanted {
    /// The file, from the task's folder.
    pub path: String,
    /// The whole name of a test or a group, as `find` gives it. `None`: the file.
    pub name: Option<String>,
    pub group: bool,
}

/// One command of a run.
#[derive(Debug, Clone)]
pub struct Step {
    pub kind: Kind,
    pub dir: String,
    pub command: String,
    /// The file the runner writes into how each test went, when it can write one.
    pub report: Option<PathBuf>,
    /// Only some tests of the files were asked for, so what is not heard of was not run.
    pub partial: bool,
    /// The files that were asked for, from the task's folder. Empty: everything.
    pub files: Vec<String>,
}

/// How one test went.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Passed,
    Failed,
    Skipped,
}

impl State {
    pub fn word(self) -> &'static str {
        match self {
            Self::Passed => "passed",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }
}

/// What a runner said of one test. An empty name is the file itself: it could not be loaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    /// The file, from the task's folder.
    pub path: String,
    pub name: String,
    pub state: State,
    /// One line on what went wrong.
    pub message: String,
    /// What the runner printed about it, for whoever wants all of it.
    pub detail: String,
    /// The line of the file of tests it failed at, when the runner told one.
    pub line: Option<usize>,
    /// The line the test starts on, when it was found in the file.
    pub test_line: Option<usize>,
    pub ms: Option<u64>,
}

/// Folders that hold what was installed or built, never a project's own tests.
pub(crate) const NOT_OURS: [&str; 9] =
    ["node_modules", "target", "dist", "build", "vendor", "__pycache__", "site-packages", ".venv", "venv"];
/// How much of a text about one test is kept.
const DETAIL_BYTES: usize = 4000;
const MESSAGE_CHARS: usize = 300;

fn joined(dir: &str, rest: &str) -> String {
    if dir.is_empty() { rest.to_string() } else { format!("{dir}/{rest}") }
}

/// A path as seen from a folder that is above it.
fn under<'a>(dir: &str, path: &'a str) -> Option<&'a str> {
    if dir.is_empty() { Some(path) } else { path.strip_prefix(dir)?.strip_prefix('/') }
}

/// The folders a file is in, the nearest first and the task's own, written as empty, last.
fn folders_above(path: &str) -> Vec<String> {
    let mut folders = Vec::new();
    let mut rest = path;
    while let Some((folder, _)) = rest.rsplit_once('/') {
        folders.push(folder.to_string());
        rest = folder;
    }
    folders.push(String::new());
    folders
}

fn first_line(text: &str) -> String {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default();
    line.chars().take(MESSAGE_CHARS).collect()
}

fn capped(text: &str) -> String {
    let mut end = text.len().min(DETAIL_BYTES);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].trim_end().to_string()
}

// ----- which runner -----

fn read(path: PathBuf) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

/// The files of a folder whose names start with `requirements` and end in `.txt`.
fn requirements_in(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| name.starts_with("requirements") && name.ends_with(".txt"))
        .collect();
    names.sort();
    names
}

/// Whether a folder is where a project of Python is run from: it has the files such a project
/// is set up with, or an environment of its own.
fn python_home(dir: &Path) -> bool {
    ["pytest.ini", "pyproject.toml", "tox.ini", "setup.cfg", "setup.py"].iter().any(|name| dir.join(name).is_file())
        || !requirements_in(dir).is_empty()
        || [".venv", "venv"].iter().any(|name| dir.join(name).join("pyvenv.cfg").is_file())
}

/// A file of tests named the way pytest looks for them, somewhere near the top of a folder.
fn pytest_file_in(dir: &Path) -> Option<String> {
    let mut looked = 0;
    let mut folders = vec![(dir.to_path_buf(), String::new(), 0)];
    while let Some((folder, shown, depth)) = folders.pop() {
        let mut entries: Vec<_> = std::fs::read_dir(&folder).into_iter().flatten().flatten().collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            looked += 1;
            if looked > 3000 {
                return None;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = joined(&shown, &name);
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            if is_dir {
                let ours = !name.starts_with('.') && !NOT_OURS.contains(&name.as_str());
                if ours && depth < 3 && !entry.path().join("pyvenv.cfg").is_file() {
                    folders.push((entry.path(), path, depth + 1));
                }
            } else if Language::of(&name) == Some(Language::Python) && find::named_as_tests(&name) {
                return Some(path);
            }
        }
    }
    None
}

/// Whether the project in a folder is tested with pytest, and the file that says so: its
/// settings, pytest among what it installs, or simply files of tests named pytest's way.
pub fn pytest_named_in(dir: &Path) -> Option<String> {
    if dir.join("pytest.ini").is_file() {
        return Some("pytest.ini".into());
    }
    if read(dir.join("pyproject.toml")).is_some_and(|text| text.contains("pytest")) {
        return Some("pyproject.toml".into());
    }
    for (name, section) in [("tox.ini", "[pytest]"), ("setup.cfg", "[tool:pytest]")] {
        if read(dir.join(name)).is_some_and(|text| text.contains(section)) {
            return Some(name.into());
        }
    }
    for name in requirements_in(dir) {
        let names_pytest = |text: String| text.lines().any(|line| line.trim().to_lowercase().starts_with("pytest"));
        if read(dir.join(&name)).is_some_and(names_pytest) {
            return Some(name);
        }
    }
    for name in ["conftest.py", "tests/conftest.py"] {
        if dir.join(name).is_file() {
            return Some(name.into());
        }
    }
    pytest_file_in(dir)
}

/// How pytest is called for a folder: with the Python of the project's own environment, where
/// its packages are, or else with the first Python there is.
fn pytest_program(root: &Path, project: Option<&Path>, dir: &str) -> String {
    let mut places = vec![(root.join(dir), project.map(|project| project.join(dir)))];
    if !dir.is_empty() {
        places.push((root.to_path_buf(), project.map(Path::to_path_buf)));
    }
    for (task_folder, project_folder) in places {
        let env = crate::lsp::python::environment(&task_folder, project_folder.as_deref());
        if let (Some(_), Some(interpreter)) = (&env.folder, &env.interpreter) {
            return format!("{} -m pytest", quoted(&interpreter.to_string_lossy()));
        }
    }
    if cfg!(windows) { "python -m pytest".into() } else { "python3 -m pytest".into() }
}

/// The runner a `package.json` names: among what it installs, in its script `test`, or by a
/// file of settings beside it.
fn js_runner(dir: &Path) -> Option<Kind> {
    let package: Value = serde_json::from_str(&read(dir.join("package.json"))?).ok()?;
    let installs =
        |name: &str| ["dependencies", "devDependencies"].iter().any(|section| package[*section].get(name).is_some());
    let script = package["scripts"]["test"].as_str().unwrap_or_default();
    let has_settings = |stem: &str| {
        ["ts", "js", "mts", "mjs", "cts", "cjs"].iter().any(|end| dir.join(format!("{stem}.config.{end}")).is_file())
    };
    let vitest = installs("vitest") || script.contains("vitest") || has_settings("vitest");
    let jest = installs("jest") || script.contains("jest") || has_settings("jest") || package.get("jest").is_some();
    match (vitest, jest) {
        // With both, the one the project's own `test` runs.
        (true, true) if script.contains("jest") && !script.contains("vitest") => Some(Kind::Jest),
        (true, _) => Some(Kind::Vitest),
        (false, true) => Some(Kind::Jest),
        (false, false) => None,
    }
}

/// How a runner of JavaScript is called from a folder: the program the project installed, which
/// is in `node_modules/.bin` of that folder or of one above it.
fn js_program(root: &Path, dir: &str, kind: Kind) -> String {
    let name = kind.name();
    let mut up = String::new();
    for folder in folders_above(&joined(dir, "x")) {
        if !cfg!(windows) && root.join(&folder).join("node_modules/.bin").join(name).is_file() {
            return quoted(&format!("{up}node_modules/.bin/{name}"));
        }
        up.push_str("../");
    }
    // Not installed, or installed where only the package manager finds it: it is asked, and may not fetch anything.
    format!("npx --no-install {name}")
}

/// Which target of a package a file of Rust belongs to, as `cargo test` selects it, and the file
/// that target starts from. The path is from the package's folder.
fn cargo_target(dir: &Path, path: &str) -> Option<(String, String)> {
    let parts: Vec<&str> = path.split('/').collect();
    match parts.as_slice() {
        ["tests", file] => Some((format!("--test {}", quoted(file.strip_suffix(".rs")?)), path.to_string())),
        ["tests", name, ..] if dir.join("tests").join(name).join("main.rs").is_file() => {
            Some((format!("--test {}", quoted(name)), format!("tests/{name}/main.rs")))
        }
        ["src", "bin", file] => Some((format!("--bin {}", quoted(file.strip_suffix(".rs")?)), path.to_string())),
        ["src", "bin", name, ..] => Some((format!("--bin {}", quoted(name)), format!("src/bin/{name}/main.rs"))),
        ["src", ..] if dir.join("src/lib.rs").is_file() && path != "src/main.rs" => {
            Some(("--lib".into(), "src/lib.rs".into()))
        }
        ["src", ..] if dir.join("src/main.rs").is_file() => Some(("--bins".into(), "src/main.rs".into())),
        _ => None,
    }
}

/// The modules a file of Rust is, from the file its target starts with: `src/a/b.rs` is `a::b`.
fn cargo_modules(start: &str, path: &str) -> Vec<String> {
    let folder = start.rsplit_once('/').map_or("", |(folder, _)| folder);
    let Some(rest) = under(folder, path).filter(|_| path != start) else { return Vec::new() };
    let rest = rest.strip_suffix("/mod.rs").or_else(|| rest.strip_suffix(".rs")).unwrap_or(rest);
    rest.split('/').map(str::to_string).collect()
}

/// The runner of the tests of one file, by the files of the folders it is in.
pub fn runner_for(root: &Path, project: Option<&Path>, path: &str) -> Option<Runner> {
    if !find::named_as_tests(path) {
        return None;
    }
    let folders = folders_above(path);
    match Language::of(path)? {
        Language::Python => {
            let dir = folders.iter().find(|dir| python_home(&root.join(dir))).cloned().unwrap_or_default();
            Some(Runner { kind: Kind::Pytest, program: pytest_program(root, project, &dir), dir })
        }
        Language::Js => folders.iter().find_map(|dir| {
            let kind = js_runner(&root.join(dir))?;
            Some(Runner { kind, program: js_program(root, dir, kind), dir: dir.clone() })
        }),
        Language::Rust => {
            let dir = folders.iter().find(|dir| root.join(dir).join("Cargo.toml").is_file())?;
            cargo_target(&root.join(dir), under(dir, path)?)?;
            Some(Runner { kind: Kind::Cargo, program: "cargo test".into(), dir: dir.clone() })
        }
        Language::Go => {
            let dir = folders.iter().find(|dir| root.join(dir).join("go.mod").is_file())?;
            Some(Runner { kind: Kind::Go, program: "go test".into(), dir: dir.clone() })
        }
    }
}

/// The runners of a whole project: those its own folder names, and those of the folders right
/// under it, for a project that keeps its parts side by side.
pub fn runners_in(root: &Path, project: Option<&Path>) -> Vec<Runner> {
    let mut folders = vec![String::new()];
    let mut inner: Vec<String> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && !NOT_OURS.contains(&name.as_str()))
        .collect();
    inner.sort();
    folders.extend(inner);
    let mut found: Vec<Runner> = Vec::new();
    for dir in folders {
        let folder = root.join(&dir);
        let mut here = Vec::new();
        // A folder under the project is a part of its own only when it is set up as one.
        if (dir.is_empty() || python_home(&folder)) && pytest_named_in(&folder).is_some() {
            here.push((Kind::Pytest, pytest_program(root, project, &dir)));
        }
        if let Some(kind) = js_runner(&folder) {
            here.push((kind, js_program(root, &dir, kind)));
        }
        if folder.join("Cargo.toml").is_file() {
            here.push((Kind::Cargo, "cargo test".to_string()));
        }
        if folder.join("go.mod").is_file() {
            here.push((Kind::Go, "go test".to_string()));
        }
        for (kind, program) in here {
            // What the project's own folder runs takes in the folders under it.
            if !found.iter().any(|runner| runner.kind == kind && runner.dir.is_empty()) {
                found.push(Runner { kind, dir: dir.clone(), program });
            }
        }
    }
    found
}

// ----- how it is asked -----

/// A name of a test of JavaScript as a pattern its runner matches names with. What the runner
/// fills in when it runs (`%i` of `.each`, `$name`, `${value}`) is anything at all.
fn js_pattern(title: &str) -> String {
    let chars: Vec<char> = title.chars().collect();
    let mut pattern = String::new();
    let mut at = 0;
    while at < chars.len() {
        let (sign, next) = (chars[at], chars.get(at + 1).copied());
        match (sign, next) {
            ('%', Some('%')) => {
                pattern.push('%');
                at += 1;
            }
            ('%', Some(next)) if "sdifjoO#$".contains(next) => {
                pattern.push_str(".*");
                at += 1;
            }
            ('$', Some('{')) => {
                while at < chars.len() && chars[at] != '}' {
                    at += 1;
                }
                pattern.push_str(".*");
            }
            ('$', Some(next)) if next.is_alphabetic() || next == '_' => {
                while chars.get(at + 1).is_some_and(|sign| sign.is_alphanumeric() || "_.".contains(*sign)) {
                    at += 1;
                }
                pattern.push_str(".*");
            }
            (sign, _) if r"\^$.*+?()[]{}|/".contains(sign) => {
                pattern.push('\\');
                pattern.push(sign);
            }
            (sign, _) => pattern.push(sign),
        }
        at += 1;
    }
    pattern
}

/// The pattern for the whole name of a test or a group of JavaScript. Between a group and what is
/// in it vitest writes " > " and jest a space, so either is taken.
fn js_name_pattern(name: &str, group: bool) -> String {
    let parts: Vec<String> = name.split(" > ").map(js_pattern).collect();
    format!("{}{}", parts.join("(?: > | )"), if group { "(?: > | )" } else { "$" })
}

/// What is asked of one target of cargo or one package of Go: the names, the files they are in, and
/// whether only some tests of those files are among them.
type Asked = (Vec<String>, Vec<String>, bool);

fn report_file(temp: &Path, extension: &str) -> PathBuf {
    temp.join(format!("tests-{}.{extension}", uuid::Uuid::new_v4().simple()))
}

/// The commands that run what is wanted with one runner. Nothing wanted: everything.
pub fn steps(runner: &Runner, root: &Path, wanted: &[Wanted], temp: &Path) -> Vec<Step> {
    let dir = &runner.dir;
    let wanted: Vec<&Wanted> = wanted.iter().filter(|one| under(dir, &one.path).is_some()).collect();
    let whole: Vec<&str> = wanted.iter().filter(|one| one.name.is_none()).map(|one| one.path.as_str()).collect();
    // A test of a file that is wanted whole is wanted already.
    let named: Vec<&Wanted> =
        wanted.iter().filter(|one| one.name.is_some() && !whole.contains(&one.path.as_str())).copied().collect();
    let in_dir = |path: &str| quoted(under(dir, path).unwrap_or(path));
    let step = |command: String, report: Option<PathBuf>, partial: bool, files: Vec<String>| Step {
        kind: runner.kind,
        dir: dir.clone(),
        command,
        report,
        partial,
        files,
    };
    let mut files: Vec<String> = wanted.iter().map(|one| one.path.clone()).collect();
    files.dedup();
    let program = &runner.program;
    // The named tests of each file, file by file: runners of JavaScript take one pattern for all files.
    let mut by_file: BTreeMap<&str, Vec<&Wanted>> = BTreeMap::new();
    for one in &named {
        by_file.entry(one.path.as_str()).or_default().push(one);
    }

    match runner.kind {
        Kind::Pytest => {
            let report = report_file(temp, "xml");
            let mut ids: Vec<String> = whole.iter().map(|path| in_dir(path)).collect();
            ids.extend(named.iter().map(|one| {
                quoted(&format!(
                    "{}::{}",
                    under(dir, &one.path).unwrap_or(&one.path),
                    one.name.as_deref().unwrap_or("")
                ))
            }));
            let mut words = vec![program.clone()];
            words.extend(ids);
            words.push(format!("--junitxml={}", quoted(&report.to_string_lossy())));
            vec![step(words.join(" "), Some(report), !named.is_empty(), files)]
        }
        Kind::Vitest | Kind::Jest => {
            let command = |paths: &[&str], pattern: Option<String>| {
                let report = report_file(temp, "json");
                let written = quoted(&report.to_string_lossy());
                let mut words = vec![program.clone()];
                if runner.kind == Kind::Vitest {
                    words.push("run".into());
                    words.extend(paths.iter().map(|path| in_dir(path)));
                } else if !paths.is_empty() {
                    // Jest reads a path as a pattern unless it is told that paths are paths.
                    words.push("--runTestsByPath".into());
                    words.extend(paths.iter().map(|path| in_dir(path)));
                }
                if let Some(pattern) = pattern {
                    words.push("-t".into());
                    words.push(quoted(&pattern));
                }
                if runner.kind == Kind::Vitest {
                    words.push(format!("--reporter=default --reporter=json --outputFile.json={written}"));
                } else {
                    words.push(format!("--json --outputFile={written}"));
                }
                (words.join(" "), Some(report))
            };
            let mut all = Vec::new();
            if wanted.is_empty() || !whole.is_empty() {
                let (line, report) = command(&whole, None);
                all.push(step(line, report, false, whole.iter().map(|path| path.to_string()).collect()));
            }
            for (path, tests) in by_file {
                let patterns: Vec<String> =
                    tests.iter().map(|one| js_name_pattern(one.name.as_deref().unwrap_or(""), one.group)).collect();
                let pattern = if patterns.len() == 1 {
                    format!("^{}", patterns[0])
                } else {
                    format!("^(?:{})", patterns.join("|"))
                };
                let (line, report) = command(&[path], Some(pattern));
                all.push(step(line, report, true, vec![path.to_string()]));
            }
            all
        }
        Kind::Cargo => {
            if wanted.is_empty() {
                // Left to itself, cargo stops at the first target with a failing test.
                return vec![step(format!("{program} --no-fail-fast"), None, false, files)];
            }
            // What is asked of each target: with every name exact, or by what the names start with.
            let mut asked: BTreeMap<(String, bool), Asked> = BTreeMap::new();
            for one in &wanted {
                let Some(path) = under(dir, &one.path) else { continue };
                let Some((target, start)) = cargo_target(&root.join(dir), path) else { continue };
                let mut parts = cargo_modules(&start, path);
                parts.extend(one.name.iter().cloned());
                let exact = one.name.is_some() && !one.group;
                let filter =
                    if exact { parts.join("::") } else { parts.iter().map(|part| format!("{part}::")).collect() };
                let entry = asked.entry((target, exact)).or_default();
                entry.0.push(filter);
                entry.1.push(one.path.clone());
                entry.2 |= one.name.is_some();
            }
            asked
                .into_iter()
                .map(|((target, exact), (filters, files, partial))| {
                    let filters: Vec<String> =
                        filters.iter().filter(|one| !one.is_empty()).map(|one| quoted(one)).collect();
                    let mut line = format!("{program} {target}");
                    if !filters.is_empty() {
                        line.push_str(&format!(" -- {}{}", filters.join(" "), if exact { " --exact" } else { "" }));
                    }
                    step(line, None, partial, files)
                })
                .collect()
        }
        Kind::Go => {
            if wanted.is_empty() {
                return vec![step(format!("{program} -v ./..."), None, false, files)];
            }
            // Go runs the tests of a package by their names: a file is the names in it.
            let mut by_package: BTreeMap<String, Asked> = BTreeMap::new();
            for one in &wanted {
                let Some(path) = under(dir, &one.path) else { continue };
                let package = path.rsplit_once('/').map_or(".".to_string(), |(folder, _)| format!("./{folder}"));
                let entry = by_package.entry(package).or_default();
                match &one.name {
                    Some(name) => {
                        entry.0.push(name.clone());
                        entry.2 = true;
                    }
                    None => {
                        let text = read(root.join(&one.path)).unwrap_or_default();
                        entry.0.extend(find::tests_in(&one.path, &text).into_iter().map(|test| test.name));
                    }
                }
                entry.1.push(one.path.clone());
            }
            by_package
                .into_iter()
                .map(|(package, (names, files, partial))| {
                    let pattern = format!("^(?:{})$", names.join("|"));
                    step(format!("{program} -v -run {} {}", quoted(&pattern), quoted(&package)), None, partial, files)
                })
                .collect()
        }
    }
}

// ----- what it says -----

/// The signs of XML that are written as names.
fn unescape(text: &str) -> String {
    let mut said = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        said.push_str(&rest[..at]);
        rest = &rest[at..];
        let Some(end) = rest.find(';').filter(|end| *end <= 10) else {
            said.push('&');
            rest = &rest[1..];
            continue;
        };
        let name = &rest[1..end];
        let sign = match name {
            "lt" => Some('<'),
            "gt" => Some('>'),
            "amp" => Some('&'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => name
                .strip_prefix("#x")
                .map(|hex| u32::from_str_radix(hex, 16))
                .or_else(|| name.strip_prefix('#').map(str::parse))
                .and_then(Result::ok)
                .and_then(char::from_u32),
        };
        match sign {
            Some(sign) => said.push(sign),
            None => said.push_str(&rest[..=end]),
        }
        rest = &rest[end + 1..];
    }
    said.push_str(rest);
    said
}

/// The value an opening tag gives a name: `name="value"`.
fn attribute(tag: &str, name: &str) -> Option<String> {
    let start = tag.find(&format!(" {name}=\""))? + name.len() + 3;
    let end = tag[start..].find('"')?;
    Some(unescape(&tag[start..start + end]))
}

/// Where an opening tag ends: at its `>`, which no value in quotes holds.
fn tag_end(text: &str) -> Option<usize> {
    let mut quoted = false;
    text.char_indices().find_map(|(at, sign)| {
        if sign == '"' {
            quoted = !quoted;
        }
        (sign == '>' && !quoted).then_some(at)
    })
}

/// The file a dotted name of Python stands for, and what of the name is left: the classes.
/// `tests.test_demo.TestGroup` is `tests/test_demo.py` and `TestGroup`.
fn python_file(folder: &Path, dotted: &str) -> Option<(String, Vec<String>)> {
    let parts: Vec<&str> = dotted.split('.').filter(|part| !part.is_empty()).collect();
    // The name starts where pytest's own root is, which may be above the folder it was started in.
    for start in 0..parts.len() {
        for end in (start + 1..=parts.len()).rev() {
            let file = format!("{}.py", parts[start..end].join("/"));
            if folder.join(&file).is_file() {
                return Some((file, parts[end..].iter().map(|part| part.to_string()).collect()));
            }
        }
    }
    None
}

/// The last line of a file that a text of pytest names: `tests/test_demo.py:14: AssertionError`.
fn python_line(detail: &str, folder: &Path, file: &str) -> Option<usize> {
    let whole = folder.join(file);
    detail.lines().rev().find_map(|line| {
        let (named, rest) = line.split_once(".py:")?;
        let named = format!("{}.py", named.trim());
        let number: usize = rest.split(':').next()?.trim().parse().ok()?;
        (named == file || Path::new(&named) == whole).then_some(number)
    })
}

/// What pytest wrote into its JUnit file.
fn read_junit(xml: &str, root: &Path, dir: &str) -> Vec<Outcome> {
    let folder = root.join(dir);
    let mut outcomes = Vec::new();
    let mut rest = xml;
    while let Some(at) = rest.find("<testcase") {
        let after = &rest[at + "<testcase".len()..];
        let Some(end) = tag_end(after) else { break };
        let tag = &after[..end];
        let (inner, next) = if tag.ends_with('/') {
            ("", &after[end + 1..])
        } else {
            let body = &after[end + 1..];
            let close = body.find("</testcase>").unwrap_or(body.len());
            (&body[..close], &body[close..])
        };
        rest = next;

        let (class_name, name) =
            (attribute(tag, "classname").unwrap_or_default(), attribute(tag, "name").unwrap_or_default());
        // A file that could not be collected has no class, and its own dotted name for a name.
        let file_itself = class_name.is_empty();
        let Some((file, classes)) = python_file(&folder, if file_itself { &name } else { &class_name }) else {
            continue;
        };
        let mut parts = classes;
        if !file_itself {
            parts.push(name);
        }

        // What went wrong comes as a tag inside: a failure, an error around the test, or a skip.
        let inside = ["failure", "error", "skipped"]
            .iter()
            .filter_map(|kind| Some((inner.find(&format!("<{kind}"))?, *kind)))
            .min();
        let (state, message, detail) = match inside {
            None => (State::Passed, String::new(), String::new()),
            Some((at, kind)) => {
                let child = &inner[at..];
                let open_end = tag_end(child).unwrap_or(child.len());
                let child_tag = &child[..open_end];
                let text = if child_tag.ends_with('/') {
                    ""
                } else {
                    let body = &child[(open_end + 1).min(child.len())..];
                    &body[..body.find(&format!("</{kind}>")).unwrap_or(body.len())]
                };
                let state = if kind == "skipped" { State::Skipped } else { State::Failed };
                (state, first_line(&attribute(child_tag, "message").unwrap_or_default()), capped(&unescape(text)))
            }
        };
        let ms =
            attribute(tag, "time").and_then(|time| time.parse::<f64>().ok()).map(|seconds| (seconds * 1000.0) as u64);
        let line = (state == State::Failed).then(|| python_line(&detail, &folder, &file)).flatten();
        outcomes.push(Outcome {
            path: joined(dir, &file),
            name: parts.join("::"),
            state,
            // Of a file that did not load, the last line says why: "E   ModuleNotFoundError: …".
            message: if file_itself && state == State::Failed {
                first_line(detail.lines().last().unwrap_or_default().trim_start_matches('E'))
            } else {
                message
            },
            detail,
            line,
            test_line: None,
            ms,
        });
    }
    outcomes
}

/// The first place in a text of JavaScript's errors that is in a file: `…/src/sum.test.ts:9:21`.
fn js_line(message: &str, path: &str) -> Option<usize> {
    let name = path.rsplit('/').next().unwrap_or(path);
    message.lines().find_map(|line| {
        let after = &line[line.find(&format!("{name}:"))? + name.len() + 1..];
        // The whole path must be the file's own: another folder may hold a file of the same name.
        let before = &line[..line.len() - after.len() - 1];
        let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
        before.ends_with(path).then(|| digits.parse().ok()).flatten()
    })
}

/// What vitest or jest wrote as JSON: the two write the same.
fn read_js_report(text: &str, root: &Path, partial: bool) -> Result<Vec<Outcome>, String> {
    let report: Value =
        serde_json::from_str(text).map_err(|error| format!("The runner's report could not be read: {error}"))?;
    let mut outcomes = Vec::new();
    for file in report["testResults"].as_array().into_iter().flatten() {
        let Some(path) = file["name"].as_str().and_then(|name| crate::review::relative_to(root, name)) else {
            continue;
        };
        let tests = file["assertionResults"].as_array().cloned().unwrap_or_default();
        if tests.is_empty() && file["status"] == "failed" {
            // The file itself did not load: nothing in it was run.
            let said = crate::terminals::strip_codes(file["message"].as_str().unwrap_or_default());
            outcomes.push(Outcome {
                line: js_line(&said, &path),
                path,
                name: String::new(),
                state: State::Failed,
                message: first_line(&said),
                detail: capped(&said),
                test_line: None,
                ms: None,
            });
            continue;
        }
        for test in tests {
            let state = match test["status"].as_str() {
                Some("passed") => State::Passed,
                Some("failed") => State::Failed,
                _ => State::Skipped,
            };
            // Asked for some tests by name, the runner calls every other one skipped.
            if partial && state == State::Skipped {
                continue;
            }
            let mut parts: Vec<&str> =
                test["ancestorTitles"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            parts.push(test["title"].as_str().unwrap_or_default());
            let said = crate::terminals::strip_codes(test["failureMessages"][0].as_str().unwrap_or_default());
            // What the runner itself was doing when it failed helps nobody.
            let own: Vec<&str> = said.lines().filter(|line| !line.contains("node_modules")).collect();
            outcomes.push(Outcome {
                line: js_line(&said, &path),
                path: path.clone(),
                name: parts.join(" > "),
                state,
                message: first_line(&said),
                detail: capped(&own.join("\n")),
                test_line: None,
                ms: test["duration"].as_f64().map(|ms| ms.round() as u64),
            });
        }
    }
    Ok(outcomes)
}

/// The names of the packages of Rust in a folder and right under it, each with its folder.
fn cargo_packages(root: &Path, dir: &str) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let mut folders = vec![(dir.to_string(), 0)];
    while let Some((folder, depth)) = folders.pop() {
        let here = root.join(&folder);
        if let Some(text) = read(here.join("Cargo.toml")) {
            let name = text
                .lines()
                .skip_while(|line| line.trim() != "[package]")
                .skip(1)
                .take_while(|line| !line.trim_start().starts_with('['))
                .find_map(|line| {
                    Some(
                        line.trim()
                            .strip_prefix("name")?
                            .trim()
                            .strip_prefix('=')?
                            .trim()
                            .trim_matches('"')
                            .to_string(),
                    )
                });
            if let Some(name) = name {
                found.push((name.replace('-', "_"), folder.clone()));
            }
        }
        if depth >= 3 {
            continue;
        }
        for entry in std::fs::read_dir(&here).into_iter().flatten().flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let ours = !name.starts_with('.') && !NOT_OURS.contains(&name.as_str());
            if ours && entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                folders.push((joined(&folder, &name), depth + 1));
            }
        }
    }
    found.sort();
    found
}

/// The file a test of Rust is in, by its modules, and its name as that file has it:
/// `calc::tests::doubles` from `src/lib.rs` is `tests::doubles` of `src/calc.rs`.
fn cargo_file(root: &Path, start: &str, name: &str) -> (String, String) {
    let mut file = start.to_string();
    let mut folder = start.rsplit_once('/').map_or("", |(folder, _)| folder).to_string();
    let parts: Vec<&str> = name.split("::").collect();
    let mut used = 0;
    for part in &parts[..parts.len().saturating_sub(1)] {
        let (flat, nested) = (joined(&folder, &format!("{part}.rs")), joined(&folder, &format!("{part}/mod.rs")));
        let next = [flat, nested].into_iter().find(|path| root.join(path).is_file());
        let Some(next) = next else { break };
        file = next;
        folder = joined(&folder, part);
        used += 1;
    }
    (file, parts[used..].join("::"))
}

/// What `cargo test` printed: which target runs, a line for each test, and what the failed ones said.
fn read_cargo(output: &str, root: &Path, dir: &str) -> Vec<Outcome> {
    let packages = cargo_packages(root, dir);
    let mut outcomes: Vec<Outcome> = Vec::new();
    // The folder of the package whose targets are running, and the file the running target starts from.
    let mut package = dir.to_string();
    let mut start: Option<String> = None;
    // Where the outcomes of the running target begin, so what failed is found among them.
    let mut first = 0;
    let lines: Vec<&str> = output.lines().collect();
    let mut at = 0;
    while at < lines.len() {
        let line = lines[at].trim();
        at += 1;
        if let Some(rest) = line.strip_prefix("Running ") {
            let rest = rest.strip_prefix("unittests ").unwrap_or(rest);
            let (file, program) = rest.split_once(" (").unwrap_or((rest, ""));
            // The program is named after its crate, with a sum after a dash.
            let stem = program.trim_end_matches(')').rsplit(['/', '\\']).next().unwrap_or_default();
            let crate_name = stem.rsplit_once('-').map_or(stem, |(name, _)| name);
            let named =
                packages.iter().find(|(name, folder)| name == crate_name && root.join(folder).join(file).is_file());
            if let Some((_, folder)) = named {
                package = folder.clone();
            } else if !root.join(&package).join(file).is_file()
                && let Some((_, folder)) = packages.iter().find(|(_, folder)| root.join(folder).join(file).is_file())
            {
                package = folder.clone();
            }
            start = Some(joined(&package, file.trim()));
            first = outcomes.len();
        } else if line.starts_with("Doc-tests ") {
            start = None;
        } else if let (Some(rest), Some(start)) = (line.strip_prefix("test "), &start)
            && let Some((name, verdict)) = rest.rsplit_once(" ... ")
        {
            let state = match verdict.split([',', ' ']).next() {
                Some("ok") => State::Passed,
                Some("FAILED") => State::Failed,
                Some("ignored") => State::Skipped,
                _ => continue,
            };
            let name = name.split(" - ").next().unwrap_or(name).trim();
            let (path, name) = cargo_file(root, start, name);
            outcomes.push(Outcome {
                path,
                name,
                state,
                message: String::new(),
                detail: String::new(),
                line: None,
                test_line: None,
                ms: None,
            });
        } else if let Some(name) = line.strip_prefix("---- ").and_then(|rest| rest.strip_suffix(" stdout ----"))
            && let Some(start) = &start
        {
            let (path, name) = cargo_file(root, start, name);
            let mut said = Vec::new();
            while at < lines.len() && !lines[at].starts_with("---- ") && lines[at].trim() != "failures:" {
                said.push(lines[at]);
                at += 1;
            }
            let Some(outcome) = outcomes[first..].iter_mut().find(|one| one.path == path && one.name == name) else {
                continue;
            };
            outcome.detail = capped(said.join("\n").trim());
            // "thread 'name' panicked at src/lib.rs:18:9:", and what it said on the next line.
            if let Some(index) = said.iter().position(|line| line.contains("panicked at ")) {
                let place =
                    said[index].rsplit_once("panicked at ").map_or("", |(_, place)| place).trim_end_matches(':');
                let mut pieces = place.rsplitn(3, ':');
                let (_, row, file) = (pieces.next(), pieces.next(), pieces.next());
                let same_file = file.is_some_and(|file| path.ends_with(file) || file.ends_with(&path));
                outcome.line = row.and_then(|row| row.parse().ok()).filter(|_| same_file);
                outcome.message = first_line(&said[index + 1..].join("\n"));
            }
            if outcome.message.is_empty() {
                outcome.message = first_line(&outcome.detail);
            }
        }
    }
    outcomes
}

/// What `go test -v` printed: a line as each test ends, what it logged before that, and a line as each package ends.
fn read_go(output: &str, root: &Path, dir: &str, files: &[String]) -> Vec<Outcome> {
    let module = read(root.join(dir).join("go.mod"))
        .and_then(|text| text.lines().find_map(|line| Some(line.trim().strip_prefix("module ")?.trim().to_string())))
        .unwrap_or_default();
    /// A test that ended, before the package it is in is known.
    struct Ended {
        name: String,
        state: State,
        notes: Vec<(String, usize, String)>,
    }
    let mut outcomes = Vec::new();
    let mut ended: Vec<Ended> = Vec::new();
    let mut notes: BTreeMap<String, Vec<(String, usize, String)>> = BTreeMap::new();
    let mut current = String::new();
    // What the compiler said of a package that did not build: file, line, message.
    let mut broken: Vec<(String, usize, String)> = Vec::new();
    let place = |line: &str| -> Option<(String, usize, String)> {
        let (file, rest) = line.trim().split_once(".go:")?;
        let (row, message) = rest.split_once(':')?;
        let message = message.trim_start_matches(|sign: char| sign.is_ascii_digit() || sign == ':').trim();
        Some((format!("{file}.go"), row.parse().ok()?, message.to_string()))
    };
    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(name) = ["=== RUN", "=== CONT", "=== NAME"].iter().find_map(|mark| trimmed.strip_prefix(*mark)) {
            current = name.trim().to_string();
        } else if let Some(rest) = trimmed.strip_prefix("--- ") {
            let Some((verdict, rest)) = rest.split_once(": ") else { continue };
            let name = rest.split(" (").next().unwrap_or(rest).trim().to_string();
            let state = match verdict {
                "PASS" => State::Passed,
                "FAIL" => State::Failed,
                "SKIP" => State::Skipped,
                _ => continue,
            };
            // A test inside a test is told of by the one it is in.
            if !name.contains('/') {
                ended.push(Ended { notes: notes.remove(&name).unwrap_or_default(), name, state });
            }
        } else if let Some(rest) = line.strip_prefix("ok  \t").or_else(|| line.strip_prefix("FAIL\t")) {
            // The package ended: its folder is its name without the module's.
            let import = rest.split(['\t', ' ']).next().unwrap_or_default();
            let inside = import.strip_prefix(&module).unwrap_or(import).trim_start_matches('/');
            let folder = joined(dir, inside);
            let folder = folder.trim_end_matches('/');
            let mut texts: Vec<(String, String)> = Vec::new();
            for entry in std::fs::read_dir(root.join(folder)).into_iter().flatten().flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if name.ends_with("_test.go") {
                    texts.push((joined(folder, &name), read(entry.path()).unwrap_or_default()));
                }
            }
            texts.sort();
            for test in ended.drain(..) {
                let holds = |text: &String| text.contains(&format!("func {}(", test.name));
                let Some((path, _)) = texts.iter().find(|(_, text)| holds(text)) else { continue };
                let own = test.notes.iter().find(|(file, ..)| path.ends_with(file.as_str()));
                let said: Vec<String> =
                    test.notes.iter().map(|(file, row, message)| format!("{file}:{row}: {message}")).collect();
                outcomes.push(Outcome {
                    path: path.clone(),
                    name: test.name,
                    state: test.state,
                    message: test.notes.first().map(|(_, _, message)| first_line(message)).unwrap_or_default(),
                    detail: capped(&said.join("\n")),
                    line: own.map(|(_, row, _)| *row).filter(|_| test.state == State::Failed),
                    test_line: None,
                    ms: None,
                });
            }
            if rest.contains("[build failed]") {
                // Nothing of the package ran. The first thing the compiler named in it says why.
                let known = broken.iter().find(|(file, ..)| root.join(dir).join(file).is_file());
                let path = known.map(|(file, ..)| joined(dir, file)).or_else(|| files.first().cloned());
                if let Some(path) = path {
                    outcomes.push(Outcome {
                        path,
                        name: String::new(),
                        state: State::Failed,
                        message: known.map_or_else(
                            || "The package did not build".to_string(),
                            |(_, _, message)| first_line(message),
                        ),
                        detail: capped(
                            &broken
                                .iter()
                                .map(|(file, row, said)| format!("{file}:{row}: {said}"))
                                .collect::<Vec<_>>()
                                .join("\n"),
                        ),
                        line: known.map(|(_, row, _)| *row),
                        test_line: None,
                        ms: None,
                    });
                }
            }
            broken.clear();
            notes.clear();
        } else if line.starts_with(char::is_whitespace) {
            // What a test logged: "    sum_test.go:13: sums are off".
            if let Some(found) = place(line).filter(|(file, ..)| file.ends_with("_test.go")) {
                notes.entry(current.split('/').next().unwrap_or_default().to_string()).or_default().push(found);
            }
        } else if let Some(found) = place(line) {
            broken.push(found);
        }
    }
    outcomes
}

/// What a command of a run said of each test. An error is something to tell the user as it is.
pub fn read_step(step: &Step, root: &Path, output: &str) -> Result<Vec<Outcome>, String> {
    let written = step.report.as_ref().and_then(|file| std::fs::read_to_string(file).ok());
    let silent = || {
        // The line that names an error says more than the end of a trace under it.
        let lines: Vec<&str> = output.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
        let telling =
            |line: &&&str| line.contains("rror:") || line.contains("No module named") || line.contains("not found");
        let last = lines.iter().rev().find(telling).or(lines.last()).copied().unwrap_or_default();
        format!("{} did not say how the tests went. The last it printed: {}", step.kind.name(), first_line(last))
    };
    let outcomes = match step.kind {
        Kind::Pytest => read_junit(&written.ok_or_else(silent)?, root, &step.dir),
        Kind::Vitest | Kind::Jest => read_js_report(&written.ok_or_else(silent)?, root, step.partial)?,
        Kind::Cargo => read_cargo(output, root, &step.dir),
        Kind::Go => read_go(output, root, &step.dir, &step.files),
    };
    Ok(settled(outcomes, root))
}

/// Puts what the runner said beside the tests the files hold: a test the runner ran several
/// times under names of its own making (the cases of `parametrize`, of `.each`) is one test with
/// one verdict, and every test that is found gets the line it starts on.
fn settled(outcomes: Vec<Outcome>, root: &Path) -> Vec<Outcome> {
    let mut found: BTreeMap<String, Vec<Found>> = BTreeMap::new();
    let mut settled: Vec<Outcome> = Vec::new();
    for mut outcome in outcomes {
        let tests = found
            .entry(outcome.path.clone())
            .or_insert_with(|| find::tests_in(&outcome.path, &read(root.join(&outcome.path)).unwrap_or_default()));
        let tests: Vec<&Found> = tests.iter().filter(|test| !test.group).collect();
        // The name the runner gave this case, when the test is one of several cases.
        let mut case = None;
        let known = tests.iter().find(|test| test.name == outcome.name).or_else(|| match Language::of(&outcome.path) {
            // "test_each[1-2]" is a case of `test_each`.
            Some(Language::Python) => {
                let (base, values) = outcome.name.split_once('[')?;
                case = Some(format!("[{values}"));
                tests.iter().find(|test| test.name == base)
            }
            // "adds 1 and 2" is a case of "adds %i and %i".
            Some(Language::Js) => {
                case = Some(outcome.name.rsplit(" > ").next().unwrap_or_default().to_string());
                tests.iter().find(|test| {
                    let parts: Vec<String> = test.name.split(" > ").map(js_pattern).collect();
                    regex::Regex::new(&format!("^{}$", parts.join(" > ")))
                        .is_ok_and(|pattern| pattern.is_match(&outcome.name))
                })
            }
            // "name::case_1" is a case of `name`.
            Some(Language::Rust) => {
                let (base, values) = outcome.name.rsplit_once("::")?;
                case = Some(values.to_string());
                tests.iter().find(|test| test.name == base)
            }
            _ => None,
        });
        if let Some(test) = known {
            if test.name != outcome.name
                && let Some(case) = case.filter(|_| !outcome.message.is_empty())
            {
                outcome.message = format!("{case}: {}", outcome.message);
            }
            outcome.name = test.name.clone();
            outcome.test_line = Some(test.line);
        }
        match settled.iter_mut().find(|one| one.path == outcome.path && one.name == outcome.name) {
            // Of several cases the worst is the verdict: one failed case is a failed test.
            Some(had) => {
                let weight = |state: State| match state {
                    State::Failed => 2,
                    State::Passed => 1,
                    State::Skipped => 0,
                };
                had.ms = had.ms.zip(outcome.ms).map(|(a, b)| a + b).or(had.ms).or(outcome.ms);
                if weight(outcome.state) > weight(had.state) {
                    outcome.ms = had.ms;
                    *had = outcome;
                }
            }
            None => settled.push(outcome),
        }
    }
    settled
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-testrun-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        crate::paths::real_path(&dir).unwrap()
    }

    fn write(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    fn brief(outcomes: &[Outcome]) -> Vec<String> {
        outcomes
            .iter()
            .map(|one| {
                let line = one.line.map_or(String::new(), |line| format!(" at {line}"));
                let from = one.test_line.map_or(String::new(), |line| format!(" from {line}"));
                format!("{} {} {}{line}{from} | {}", one.path, one.name, one.state.word(), one.message)
            })
            .collect()
    }

    fn wanted(path: &str, name: Option<&str>, group: bool) -> Wanted {
        Wanted { path: path.into(), name: name.map(str::to_string), group }
    }

    /// The commands, with the name of the report, which is made up anew each time, taken out.
    fn commands(runner: &Runner, root: &Path, wanted: &[Wanted]) -> Vec<String> {
        steps(runner, root, wanted, Path::new("/tmp/r"))
            .into_iter()
            .map(|step| match &step.report {
                // The name is taken out with its quotes: Windows writes a path with them, a Unix path needs none.
                Some(report) => {
                    let name = report.to_string_lossy();
                    step.command.replace(&quoted(&name), "REPORT").replace(&*name, "REPORT")
                }
                None => step.command,
            })
            .collect()
    }

    #[test]
    fn pytest_is_found_by_settings_by_what_is_installed_and_by_the_names_of_files() {
        let dir = folder("pytest-named");
        assert_eq!(pytest_named_in(&dir), None);
        write(&dir, "tests/unit/test_demo.py", "def test_demo():\n    pass\n");
        write(&dir, "venv/lib/test_inside.py", "");
        assert_eq!(pytest_named_in(&dir).as_deref(), Some("tests/unit/test_demo.py"));
        write(&dir, "requirements-dev.txt", "fastapi==0.1\nPyTest>=8\n");
        assert_eq!(pytest_named_in(&dir).as_deref(), Some("requirements-dev.txt"));
        write(&dir, "pyproject.toml", "[tool.pytest.ini_options]\n");
        assert_eq!(pytest_named_in(&dir).as_deref(), Some("pyproject.toml"));

        // Tests that only an environment holds are not the project's.
        let dir = folder("pytest-not-named");
        write(&dir, "venv/pyvenv.cfg", "");
        write(&dir, "venv/lib/python3.12/site-packages/pkg/test_inside.py", "");
        write(&dir, "requirements.txt", "fastapi\n");
        assert_eq!(pytest_named_in(&dir), None);
    }

    #[test]
    fn the_runner_of_a_file_is_told_from_the_folders_it_is_in() {
        let dir = folder("runner-for");
        write(&dir, "tests/test_demo.py", "");
        write(&dir, "web/package.json", r#"{"devDependencies":{"vitest":"^3"}}"#);
        write(&dir, "web/node_modules/.bin/vitest", "");
        write(&dir, "web/src/sum.test.ts", "");
        write(
            &dir,
            "old/package.json",
            r#"{"scripts":{"test":"jest"},"devDependencies":{"jest":"^29","vitest":"^3"}}"#,
        );
        write(&dir, "old/a.spec.js", "");
        write(&dir, "plain/a.test.js", "");
        write(&dir, "Cargo.toml", "[workspace]\n");
        write(&dir, "crates/one/Cargo.toml", "[package]\nname = \"one\"\n");
        write(&dir, "crates/one/src/lib.rs", "");
        write(&dir, "crates/one/benches/b.rs", "");
        write(&dir, "svc/go.mod", "module example.com/svc\n");
        write(&dir, "svc/pkg/sum_test.go", "");
        let brief = |path: &str| {
            runner_for(&dir, None, path)
                .map(|runner| format!("{} in '{}': {}", runner.kind.name(), runner.dir, runner.program))
        };
        let python = if cfg!(windows) { "python" } else { "python3" };
        assert_eq!(brief("tests/test_demo.py"), Some(format!("pytest in '': {python} -m pytest")));
        assert_eq!(brief("tests/helpers.py"), None);
        if !cfg!(windows) {
            assert_eq!(brief("web/src/sum.test.ts").as_deref(), Some("vitest in 'web': node_modules/.bin/vitest"));
        }
        assert_eq!(brief("old/a.spec.js").as_deref(), Some("jest in 'old': npx --no-install jest"));
        assert_eq!(brief("plain/a.test.js"), None);
        assert_eq!(brief("crates/one/src/lib.rs").as_deref(), Some("cargo test in 'crates/one': cargo test"));
        assert_eq!(brief("crates/one/benches/b.rs"), None);
        assert_eq!(brief("svc/pkg/sum_test.go").as_deref(), Some("go test in 'svc': go test"));

        // The whole project: what its own folder runs, and what the folders right under it run.
        let all: Vec<String> =
            runners_in(&dir, None).iter().map(|runner| format!("{} {}", runner.kind.name(), runner.dir)).collect();
        assert_eq!(all, ["pytest ", "cargo test ", "jest old", "go test svc", "vitest web"]);
    }

    #[test]
    fn python_runs_in_the_environment_of_the_project() {
        let dir = folder("runner-venv");
        let project = folder("runner-venv-project");
        write(&dir, "tests/test_demo.py", "");
        write(&project, "venv/pyvenv.cfg", "version = 3.12.1\n");
        write(&project, "venv/bin/python", "");
        write(&project, "venv/Scripts/python.exe", "");
        let runner = runner_for(&dir, Some(&project), "tests/test_demo.py").unwrap();
        // Put together the way the environment is read, so that the signs between the folders are the same.
        let python = project.join("venv").join(if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" });
        assert_eq!(runner.program, format!("{} -m pytest", quoted(&python.to_string_lossy())));
    }

    #[test]
    fn each_runner_is_asked_in_its_own_words() {
        let root = folder("steps");
        let pytest = Runner { kind: Kind::Pytest, dir: String::new(), program: "python3 -m pytest".into() };
        assert_eq!(commands(&pytest, &root, &[]), ["python3 -m pytest --junitxml=REPORT"]);
        assert_eq!(
            commands(
                &pytest,
                &root,
                &[
                    wanted("tests/test_demo.py", Some("TestGroup::test_in_class"), false),
                    wanted("tests/test_b.py", None, false)
                ]
            ),
            ["python3 -m pytest tests/test_b.py tests/test_demo.py::TestGroup::test_in_class --junitxml=REPORT"]
        );

        let vitest = Runner { kind: Kind::Vitest, dir: "web".into(), program: "node_modules/.bin/vitest".into() };
        let reporters = "--reporter=default --reporter=json --outputFile.json=REPORT";
        assert_eq!(commands(&vitest, &root, &[]), [format!("node_modules/.bin/vitest run {reporters}")]);
        if !cfg!(windows) {
            assert_eq!(
                commands(
                    &vitest,
                    &root,
                    &[
                        wanted("web/src/sum.test.ts", Some("sum > edge cases (odd) > throws deep"), false),
                        wanted("web/src/sum.test.ts", Some("sum > adds %i and %i"), false),
                        wanted("web/src/other.test.ts", Some("group"), true),
                    ]
                ),
                [
                    format!("node_modules/.bin/vitest run src/other.test.ts -t '^group(?: > | )' {reporters}"),
                    format!(
                        "node_modules/.bin/vitest run src/sum.test.ts -t '^(?:sum(?: > | )edge cases \\(odd\\)(?: > | )throws deep$|sum(?: > | )adds .* and .*$)' {reporters}"
                    ),
                ]
            );
        }
        let jest = Runner { kind: Kind::Jest, dir: String::new(), program: "npx --no-install jest".into() };
        assert_eq!(commands(&jest, &root, &[]), ["npx --no-install jest --json --outputFile=REPORT"]);
        assert_eq!(
            commands(&jest, &root, &[wanted("src/a.test.js", None, false)]),
            ["npx --no-install jest --runTestsByPath src/a.test.js --json --outputFile=REPORT"]
        );

        write(&root, "src/lib.rs", "");
        write(&root, "src/calc.rs", "");
        write(&root, "tests/whole.rs", "");
        let cargo = Runner { kind: Kind::Cargo, dir: String::new(), program: "cargo test".into() };
        assert_eq!(commands(&cargo, &root, &[]), ["cargo test --no-fail-fast"]);
        assert_eq!(
            commands(&cargo, &root, &[wanted("src/calc.rs", Some("tests::doubles"), false)]),
            ["cargo test --lib -- calc::tests::doubles --exact"]
        );
        assert_eq!(
            commands(&cargo, &root, &[wanted("src/calc.rs", Some("tests"), true)]),
            ["cargo test --lib -- calc::tests::"]
        );
        assert_eq!(commands(&cargo, &root, &[wanted("src/calc.rs", None, false)]), ["cargo test --lib -- calc::"]);
        assert_eq!(commands(&cargo, &root, &[wanted("tests/whole.rs", None, false)]), ["cargo test --test whole"]);

        write(
            &root,
            "pkg/sum_test.go",
            "package pkg\nfunc TestAdds(t *testing.T) {\n}\nfunc TestMore(t *testing.T) {\n}\n",
        );
        let go = Runner { kind: Kind::Go, dir: String::new(), program: "go test".into() };
        assert_eq!(commands(&go, &root, &[]), ["go test -v ./..."]);
        if !cfg!(windows) {
            assert_eq!(
                commands(&go, &root, &[wanted("pkg/sum_test.go", Some("TestAdds"), false)]),
                ["go test -v -run '^(?:TestAdds)$' ./pkg"]
            );
            assert_eq!(
                commands(&go, &root, &[wanted("pkg/sum_test.go", None, false)]),
                ["go test -v -run '^(?:TestAdds|TestMore)$' ./pkg"]
            );
        }
    }

    /// What pytest 9.1 wrote for `tests/fixtures/testrun/test_demo.py`, and what it printed.
    #[test]
    fn the_verdicts_of_pytest_are_read_from_its_junit_file() {
        let root = folder("junit");
        write(&root, "tests/test_demo.py", include_str!("../../tests/fixtures/testrun/test_demo.py"));
        write(&root, "app/calc.py", "");
        let report = root.join("report.xml");
        std::fs::write(&report, include_str!("../../tests/fixtures/testrun/pytest-junit.xml")).unwrap();
        let step = Step {
            kind: Kind::Pytest,
            dir: String::new(),
            command: String::new(),
            report: Some(report),
            partial: false,
            files: vec![],
        };
        assert_eq!(
            brief(&read_step(&step, &root, "").unwrap()),
            [
                "tests/test_demo.py test_demo passed from 8 | ",
                "tests/test_demo.py test_fails failed at 14 from 12 | AssertionError: sums are off",
                "tests/test_demo.py test_async_skipped failed from 17 | Failed: async def functions are not natively supported.",
                "tests/test_demo.py test_each failed at 23 from 22 | [2-3]: assert 5 == 3",
                "tests/test_demo.py test_raises_deep failed at 27 from 26 | ValueError: no good",
                "tests/test_demo.py test_skipped skipped from 31 | not now",
                "tests/test_demo.py TestGroup::test_in_class passed from 36 | ",
                "tests/test_demo.py TestGroup::test_in_class_fails failed at 40 from 39 | assert [1, 2] == [1, 3]",
                "tests/test_demo.py TestGroup::TestInner::test_nested passed from 43 | ",
                "tests/test_demo.py Old::test_old failed at 49 from 48 | AssertionError: 1 != 2",
                "tests/test_demo.py test_setup_error failed at 54 from 57 | failed on setup with \"RuntimeError: fixture broke\"",
            ]
        );

        // A file pytest could not even collect is a failure of the file itself.
        write(&root, "tests/test_broken.py", "import nothing_like_this\n");
        let report = root.join("collection.xml");
        std::fs::write(&report, include_str!("../../tests/fixtures/testrun/pytest-junit-collection.xml")).unwrap();
        let step = Step { report: Some(report), ..step };
        assert_eq!(
            brief(&read_step(&step, &root, "").unwrap()),
            ["tests/test_broken.py  failed at 1 | ModuleNotFoundError: No module named 'nothing_like_this'"]
        );

        // Without its file there is nothing to read, and the last thing it printed says why.
        let step = Step { report: Some(root.join("none.xml")), ..step };
        assert_eq!(
            read_step(&step, &root, "/usr/bin/python3: No module named pytest\n\n").unwrap_err(),
            "pytest did not say how the tests went. The last it printed: /usr/bin/python3: No module named pytest"
        );
        let trace = "Startup Error\nSyntaxError: The requested module does not provide it\n    at ModuleJob.run (node:internal)\n";
        assert_eq!(
            read_step(&step, &root, trace).unwrap_err(),
            "pytest did not say how the tests went. The last it printed: SyntaxError: The requested module does not provide it"
        );
    }

    /// What vitest 5.1 wrote for `tests/fixtures/testrun/sum.test.ts`.
    #[test]
    fn the_verdicts_of_vitest_are_read_from_its_json() {
        let root = folder("vitest");
        write(&root, "src/sum.test.ts", include_str!("../../tests/fixtures/testrun/sum.test.ts"));
        write(&root, "src/broken.test.ts", "");
        let at = root.to_string_lossy().replace('\\', "/");
        let report = root.join("report.json");
        std::fs::write(&report, include_str!("../../tests/fixtures/testrun/vitest.json").replace("/work/js", &at))
            .unwrap();
        let step = Step {
            kind: Kind::Vitest,
            dir: String::new(),
            command: String::new(),
            report: Some(report),
            partial: false,
            files: vec![],
        };
        assert_eq!(
            brief(&read_step(&step, &root, "").unwrap()),
            [
                "src/sum.test.ts adds passed from 4 | ",
                "src/sum.test.ts adds wrong failed at 9 from 8 | AssertionError: expected 3 to be 4 // Object.is equality",
                "src/sum.test.ts sum > is commutative passed from 13 | ",
                "src/sum.test.ts sum > edge cases (odd) > throws deep failed at 19 from 18 | Error: no good",
                "src/sum.test.ts sum > edge cases (odd) > is skipped skipped from 21 | ",
                "src/sum.test.ts sum > edge cases (odd) > is to do skipped from 22 | ",
                "src/sum.test.ts sum > adds %i and %i failed at 29 from 25 | adds 1 and 2: AssertionError: expected 3 to be 4 // Object.is equality",
            ]
        );

        // Asked for one test by name, vitest calls the others skipped: they were not run, and say nothing.
        let report = root.join("broken.json");
        std::fs::write(
            &report,
            include_str!("../../tests/fixtures/testrun/vitest-broken.json").replace("/work/js", &at),
        )
        .unwrap();
        let step = Step { report: Some(report), partial: true, ..step };
        assert_eq!(
            brief(&read_step(&step, &root, "").unwrap()),
            [
                format!(
                    "src/broken.test.ts  failed | Cannot find module './nothing-here' imported from {at}/src/broken.test.ts"
                ),
                "src/sum.test.ts adds passed from 4 | ".to_string(),
            ]
        );
    }

    /// Jest writes the shape vitest took from it. This one is written by hand after jest's own
    /// documentation: no jest was at hand to write it.
    #[test]
    fn the_verdicts_of_jest_are_read_from_its_json() {
        let root = folder("jest");
        write(
            &root,
            "src/sum.test.js",
            "describe('sum', () => {\n  it('adds', () => {\n    expect(1).toBe(2);\n  });\n  it('skips', () => {});\n});\n",
        );
        let at = root.to_string_lossy().replace('\\', "/");
        let report = root.join("report.json");
        let written = serde_json::json!({
            "numFailedTests": 1,
            "testResults": [{
                "name": format!("{at}/src/sum.test.js"),
                "status": "failed",
                "message": "",
                "assertionResults": [
                    {
                        "ancestorTitles": ["sum"], "fullName": "sum adds", "title": "adds", "status": "failed", "duration": 3,
                        "failureMessages": [format!("Error: expect(received).toBe(expected) // Object.is equality\n\nExpected: 2\nReceived: 1\n    at Object.toBe ({at}/src/sum.test.js:3:15)\n    at Promise.then.completed ({at}/node_modules/jest-circus/build/utils.js:298:28)")]
                    },
                    { "ancestorTitles": ["sum"], "fullName": "sum skips", "title": "skips", "status": "pending", "failureMessages": [] }
                ]
            }]
        });
        std::fs::write(&report, written.to_string()).unwrap();
        let step = Step {
            kind: Kind::Jest,
            dir: String::new(),
            command: String::new(),
            report: Some(report),
            partial: false,
            files: vec![],
        };
        let outcomes = read_step(&step, &root, "").unwrap();
        assert_eq!(
            brief(&outcomes),
            [
                "src/sum.test.js sum > adds failed at 3 from 2 | Error: expect(received).toBe(expected) // Object.is equality",
                "src/sum.test.js sum > skips skipped from 5 | ",
            ]
        );
        assert!(!outcomes[0].detail.contains("node_modules"), "{}", outcomes[0].detail);
    }

    /// What cargo 1.9x printed for a package with a library, a module in a file of its own and a test from outside.
    #[test]
    fn the_verdicts_of_cargo_are_read_from_what_it_prints() {
        let root = folder("cargo");
        write(&root, "Cargo.toml", "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n");
        write(
            &root,
            "src/lib.rs",
            "#[cfg(test)]\nmod tests {\n    #[test]\n    fn adds() {}\n    #[test]\n    fn adds_wrong() {}\n    #[test]\n    #[ignore]\n    fn ignored() {}\n}\n",
        );
        write(&root, "src/calc.rs", "#[cfg(test)]\nmod tests {\n    #[test]\n    fn doubles() {}\n}\n");
        let step = Step {
            kind: Kind::Cargo,
            dir: String::new(),
            command: String::new(),
            report: None,
            partial: false,
            files: vec![],
        };
        assert_eq!(
            brief(&read_step(&step, &root, include_str!("../../tests/fixtures/testrun/cargo-test.txt")).unwrap()),
            [
                "src/lib.rs tests::ignored skipped from 9 | ",
                "src/lib.rs tests::adds passed from 4 | ",
                "src/lib.rs tests::adds_wrong failed at 18 from 6 | assertion `left == right` failed: sums are off",
                "src/calc.rs tests::doubles failed at 9 from 4 | assertion `left == right` failed",
            ]
        );
    }

    /// What go 1.2x printed with `-v` for a package with a test that fails, and for one that does not build.
    #[test]
    fn the_verdicts_of_go_are_read_from_what_it_prints() {
        let root = folder("go");
        write(&root, "go.mod", "module example.com/demo\n\ngo 1.21\n");
        write(
            &root,
            "pkg/sum_test.go",
            "package pkg\n\nfunc TestAdds(t *testing.T) {\n}\n\nfunc TestAddsWrong(t *testing.T) {\n}\n\nfunc TestSkipped(t *testing.T) {\n}\n",
        );
        let step = Step {
            kind: Kind::Go,
            dir: String::new(),
            command: String::new(),
            report: None,
            partial: false,
            files: vec![],
        };
        assert_eq!(
            brief(&read_step(&step, &root, include_str!("../../tests/fixtures/testrun/go-test.txt")).unwrap()),
            [
                "pkg/sum_test.go TestAdds passed from 3 | ",
                "pkg/sum_test.go TestAddsWrong failed at 13 from 6 | sums are off: 3",
                "pkg/sum_test.go TestSkipped skipped from 9 | not now",
            ]
        );
        write(&root, "pkg/broken_test.go", "package pkg\n");
        assert_eq!(
            brief(&read_step(&step, &root, include_str!("../../tests/fixtures/testrun/go-test-build.txt")).unwrap()),
            ["pkg/broken_test.go  failed at 6 | undefined: undefined"]
        );
    }
}
