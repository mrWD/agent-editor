//! The checks of a task: what must hold before the task is done.
//!
//! Two kinds of lines make up "Done when":
//! - checks a machine can run: the project's own lint, types, format and test
//!   commands, found in its files (`package.json`, `Cargo.toml`, `go.mod`,
//!   `pyproject.toml` or what else says a project of Python is tested with pytest,
//!   a `Makefile`), plus commands the user adds;
//! - lines only a person can confirm, taken from the task's issue or added by hand.
//!
//! A check is a command that passes when it ends with code 0. Its output is
//! kept, and the places it names ("src/a.ts:12:5: …") become problems that
//! open the file at the line. When the command runs tests, the runner's own
//! summary says how many failed out of how many ran. No model is asked for
//! any of this.
//!
//! One kind of check is not a command of the project's: a budget over a set
//! of requests (see `api::budget`). The core runs it itself, by sending the
//! set to the task's service and to the one that runs the base. It is kept
//! and shown like any other check, with what was asked written as its line.
//!
//! The lines about the site a task serves are checks of that sort too (see
//! `sitelines`): the SEO of a page, the page without JavaScript, the indexing
//! of the site, AI search, and the speed of a page. They come from three
//! places: a line somebody kept by hand ("Keep it true"), which is the
//! project's like a budget; the project's set (`sitechecks::SiteSet`), whose
//! lines are written anew from the set each time; and the first message of a
//! task, whose "Done when" may list such lines for that task alone. A line of
//! the first two counts in a task that changes the frontend, unless the
//! project says every task, and can be turned on or off for one task.

use crate::tasks::{Manager, now_ms};
use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

/// How much of a check's output is kept: its end, where the verdict is.
const KEPT_BYTES: usize = 200 * 1024;
/// How many lines of the output travel to the interface.
const TAIL_LINES: usize = 80;
/// How many problems are read out of one check's output, at most.
const MAX_PROBLEMS: usize = 200;
/// The kind of a check that is a budget over a set of requests, run by the core itself.
const REQUESTS: &str = "requests";

/// A command that checks something about the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckDef {
    pub id: String,
    pub title: String,
    pub command: String,
    /// "lint", "types", "format", "test", "e2e", "custom", "requests", or one of the kinds of line
    /// about the site of a task: "seo", "nojs", "indexing", "geo", "vitals".
    pub kind: String,
    /// Where it was found: a file's name, "you", "the project's set" or "this task".
    pub from: String,
}

fn def(id: &str, title: &str, command: String, kind: &str, from: &str) -> CheckDef {
    CheckDef { id: id.into(), title: title.into(), command, kind: kind.into(), from: from.into() }
}

fn package_manager(root: &Path) -> &'static str {
    if root.join("pnpm-lock.yaml").is_file() {
        "pnpm"
    } else if root.join("yarn.lock").is_file() {
        "yarn"
    } else if root.join("bun.lockb").is_file() || root.join("bun.lock").is_file() {
        "bun"
    } else {
        "npm"
    }
}

/// The checks a project brings with it, read from its own files.
pub fn detect(root: &Path) -> Vec<CheckDef> {
    let mut found: Vec<CheckDef> = Vec::new();
    let has = |found: &[CheckDef], kind: &str| found.iter().any(|check| check.kind == kind);

    if let Ok(text) = std::fs::read_to_string(root.join("package.json"))
        && let Ok(package) = serde_json::from_str::<Value>(&text)
        && let Some(scripts) = package.get("scripts").and_then(Value::as_object)
    {
        let manager = package_manager(root);
        let wanted: [(&str, &[&str], &str); 5] = [
            ("lint", &["lint", "lint:check", "eslint"], "Lint is clean"),
            ("types", &["typecheck", "type-check", "check-types", "types", "tsc"], "Types are right"),
            ("format", &["format:check", "fmt:check", "prettier:check", "check-format"], "The code is formatted"),
            ("test", &["test", "test:unit", "unit"], "Unit tests pass"),
            ("e2e", &["e2e", "test:e2e"], "End-to-end tests pass"),
        ];
        for (kind, names, title) in wanted {
            let Some(name) = names.iter().find(|name| scripts.get(**name).and_then(Value::as_str).is_some()) else {
                continue;
            };
            let script = scripts[*name].as_str().unwrap_or_default();
            // What `npm init` writes for "test" is a reminder, not a test.
            if script.contains("no test specified") {
                continue;
            }
            found.push(def(kind, title, format!("{manager} run {name}"), kind, "package.json"));
        }
    }
    if root.join("Cargo.toml").is_file() {
        if !has(&found, "format") {
            found.push(def(
                "format",
                "The code is formatted",
                "cargo fmt --all -- --check".into(),
                "format",
                "Cargo.toml",
            ));
        }
        if !has(&found, "lint") {
            let command = "cargo clippy --all-targets -- -D warnings".to_string();
            found.push(def("lint", "Lint is clean", command, "lint", "Cargo.toml"));
        }
        if !has(&found, "test") {
            found.push(def("test", "Unit tests pass", "cargo test".into(), "test", "Cargo.toml"));
        }
    }
    if root.join("go.mod").is_file() {
        if !has(&found, "lint") {
            found.push(def("lint", "Lint is clean", "go vet ./...".into(), "lint", "go.mod"));
        }
        if !has(&found, "test") {
            found.push(def("test", "Unit tests pass", "go test ./...".into(), "test", "go.mod"));
        }
    }
    if let Ok(text) = std::fs::read_to_string(root.join("pyproject.toml")) {
        if text.contains("[tool.ruff") && !has(&found, "lint") {
            found.push(def("lint", "Lint is clean", "ruff check .".into(), "lint", "pyproject.toml"));
        }
        if (text.contains("[tool.pytest") || text.contains("pytest")) && !has(&found, "test") {
            found.push(def("test", "Unit tests pass", "pytest".into(), "test", "pyproject.toml"));
        }
    }
    // A project of Python that says nothing of pytest in `pyproject.toml` is still tested with it
    // when pytest is among what it installs, or its files of tests are named pytest's way.
    if !has(&found, "test")
        && let Some(from) = crate::testrun::runners::pytest_named_in(root)
    {
        found.push(def("test", "Unit tests pass", "pytest".into(), "test", &from));
    }
    if let Ok(text) = std::fs::read_to_string(root.join("Makefile")) {
        for (kind, title) in [("lint", "Lint is clean"), ("test", "Unit tests pass")] {
            if !has(&found, kind) && text.lines().any(|line| line.starts_with(&format!("{kind}:"))) {
                found.push(def(kind, title, format!("make {kind}"), kind, "Makefile"));
            }
        }
    }
    found
}

/// One thing a check's output names as wrong.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub path: String,
    pub line: usize,
    pub column: Option<usize>,
    /// "error" or "warning".
    pub severity: &'static str,
    pub message: String,
    /// The test that failed here, by its name, when the output is that of a runner of tests.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub test: Option<String>,
}

fn severity_of(text: &str) -> &'static str {
    let lower = text.to_lowercase();
    if lower.contains("warning") && !lower.contains("error") { "warning" } else { "error" }
}

/// A path the output names, as the task sees it: relative, with forward
/// slashes, and only when such a file is really there.
fn known_file(root: &Path, named: &str) -> Option<String> {
    let named = named.trim().trim_start_matches("./");
    if named.is_empty() || named.contains(char::is_whitespace) {
        return None;
    }
    let path = Path::new(named);
    let relative: PathBuf = if path.is_absolute() { path.strip_prefix(root).ok()?.to_path_buf() } else { path.into() };
    root.join(&relative).is_file().then(|| relative.to_string_lossy().replace('\\', "/"))
}

/// Reads "file, line, what is wrong" out of what a check printed. Understood:
/// `path:line:col: message` (most tools), `path(line,col): message` (tsc),
/// a message followed by `--> path:line:col` (rustc), and a path on its own
/// line followed by `line:col  error  message` rows (ESLint).
pub fn problems_in(output: &str, root: &Path) -> Vec<Problem> {
    let mut problems: Vec<Problem> = Vec::new();
    let mut eslint_file: Option<String> = None;
    let mut rust_message: Option<String> = None;
    let number = |text: &str| text.trim().parse::<usize>().ok().filter(|n| *n > 0);

    for raw in output.lines() {
        if problems.len() >= MAX_PROBLEMS {
            break;
        }
        let line = raw.trim_end();
        let trimmed = line.trim_start();

        // rustc: "error[E0308]: mismatched types" then "  --> src/main.rs:12:5".
        if let Some(place) = trimmed.strip_prefix("--> ") {
            let mut parts = place.rsplitn(3, ':');
            let (column, row, file) = (parts.next(), parts.next(), parts.next());
            if let (Some(file), Some(row)) = (file.and_then(|f| known_file(root, f)), row.and_then(number)) {
                let message = rust_message.take().unwrap_or_else(|| "See the output".into());
                problems.push(Problem {
                    path: file,
                    line: row,
                    column: column.and_then(number),
                    severity: severity_of(&message),
                    message,
                    test: None,
                });
            }
            continue;
        }
        if trimmed.starts_with("error") || trimmed.starts_with("warning") {
            rust_message = Some(trimmed.to_string());
        }

        // ESLint: a file on a line of its own, then "  12:5  error  message  rule".
        if !line.starts_with(' ') && known_file(root, line).is_some() {
            eslint_file = known_file(root, line);
            continue;
        }
        if let Some(file) = &eslint_file
            && line.starts_with(' ')
            && let Some((place, rest)) = trimmed.split_once(char::is_whitespace)
            && let Some((row, column)) = place.split_once(':')
            && let (Some(row), Some(column)) = (number(row), number(column))
        {
            let rest = rest.trim();
            problems.push(Problem {
                path: file.clone(),
                line: row,
                column: Some(column),
                severity: if rest.starts_with("warn") { "warning" } else { "error" },
                message: rest.trim_start_matches("error").trim_start_matches("warning").trim().to_string(),
                test: None,
            });
            continue;
        }
        if trimmed.is_empty() {
            eslint_file = None;
        }

        // tsc: "src/a.ts(12,5): error TS2322: message".
        if let Some((before, message)) = line.split_once("): ")
            && let Some((file, place)) = before.rsplit_once('(')
            && let Some((row, column)) = place.split_once(',')
            && let (Some(file), Some(row)) = (known_file(root, file), number(row))
        {
            problems.push(Problem {
                path: file,
                line: row,
                column: number(column),
                severity: severity_of(message),
                message: message.trim().to_string(),
                test: None,
            });
            continue;
        }

        // Most tools: "path:line:col: message" or "path:line: message". On Windows a path may start with a
        // drive ("C:\\src\\a.ts:12:5: …"), whose colon belongs to the path.
        let drive = match line.as_bytes() {
            [letter, b':', b'\\' | b'/', ..] if letter.is_ascii_alphabetic() => 2,
            _ => 0,
        };
        let mut parts = line[drive..].splitn(4, ':');
        let file = parts.next().map(|rest| format!("{}{rest}", &line[..drive]));
        if let (Some(file), Some(row), Some(third)) = (file, parts.next(), parts.next())
            && let (Some(file), Some(row)) = (known_file(root, &file), number(row))
        {
            let rest = parts.next();
            let (column, message) = match (number(third), rest) {
                (Some(column), Some(rest)) => (Some(column), rest.to_string()),
                _ => (None, [third, rest.unwrap_or("")].join(":").trim_end_matches(':').to_string()),
            };
            let message = message.trim().to_string();
            if !message.is_empty() {
                problems.push(Problem {
                    path: file,
                    line: row,
                    column,
                    severity: severity_of(&message),
                    message,
                    test: None,
                });
            }
        }
    }
    problems
}

/// A test that failed, as a runner's output tells of it, while it is being read.
struct Failing {
    name: String,
    /// The first line that says what went wrong.
    message: Option<String>,
    /// That line is the one pytest marks with "E".
    marked: bool,
    /// The places of the project the output names under it: file, line, column.
    places: Vec<(String, usize, Option<usize>)>,
}

/// The name of a test that failed, when a line of a runner's output starts telling of one:
/// Vitest's `FAIL  file > group > name`, Jest's `● group › name`, pytest's `____ name ____` and
/// cargo's `---- name stdout ----`.
fn failed_title(trimmed: &str) -> Option<String> {
    if let Some(rest) = trimmed.strip_prefix("FAIL ") {
        // A file that did not load has no " > ": no test of it ran.
        return rest.split_once(" > ").map(|(_, name)| name.trim().to_string());
    }
    if let Some(name) = trimmed.strip_prefix("● ") {
        return Some(name.trim().to_string());
    }
    if trimmed.len() > 6 && trimmed.starts_with("___") && trimmed.ends_with("___") {
        let name = trimmed.trim_matches('_').trim();
        return (!name.is_empty()).then(|| name.to_string());
    }
    let name = trimmed.strip_prefix("---- ")?.strip_suffix(" stdout ----")?;
    Some(name.trim().to_string())
}

/// Whether a line shows the code around a place, as runners print it: `  5| …`, `> 5 | …`, `   |  ^`.
fn code_frame(trimmed: &str) -> bool {
    let rest = trimmed.trim_start_matches('>').trim_start();
    let digits = rest.chars().take_while(char::is_ascii_digit).count();
    rest.starts_with('|') || (digits > 0 && rest[digits..].trim_start().starts_with('|'))
}

/// The place of the project a line of a stack names: Vitest's `❯ [name] file:line:col`, Jest's
/// `at name (file:line:col)`, cargo's `panicked at file:line:col:` and pytest's `file:line: Error`.
/// What is installed (`node_modules`) is no place of the project's.
fn stack_place(trimmed: &str, root: &Path) -> Option<(String, usize, Option<usize>)> {
    let written = if let Some(rest) = trimmed.strip_prefix("❯ ") {
        rest.rsplit(' ').next()?
    } else if let Some(rest) = trimmed.strip_prefix("at ") {
        match rest.rsplit_once('(') {
            Some((_, inside)) => inside.trim_end_matches(')'),
            None => rest,
        }
    } else if let Some((_, rest)) = trimmed.split_once("panicked at ") {
        rest.rsplit(' ').next()?.trim_end_matches(':')
    } else {
        // pytest: "tests/test_a.py:3: AssertionError".
        let (place, _) = trimmed.split_once(": ")?;
        place
    };
    let mut parts = written.rsplitn(3, ':');
    let (last, middle, first) = (parts.next()?, parts.next()?, parts.next());
    let number = |text: &str| text.trim().parse::<usize>().ok().filter(|n| *n > 0);
    let (file, row, column) = match first {
        Some(file) if number(middle).is_some() => (file, number(middle)?, number(last)),
        _ => (middle, number(last)?, None),
    };
    let file = known_file(root, file)?;
    (!file.split('/').any(|part| part == "node_modules")).then_some((file, row, column))
}

/// Where the tests that failed failed, read out of what a runner of tests printed: one problem
/// for each, named after the test, at the line of its file of tests the output names (or, when it
/// names none, at the first place of the project it does). Understood: Vitest, Jest, pytest and
/// cargo test, as they print with no colour.
pub fn failed_tests(output: &str, root: &Path) -> Vec<Problem> {
    failed_tests_placed(output, root).into_iter().map(|failed| failed.problem).collect()
}

/// A test that failed, with every place of the project the output names under it: the line of
/// its file of tests and the lines of the code it went through on the way (its stack), in the
/// order they were printed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FailedTest {
    pub problem: Problem,
    pub places: Vec<(String, usize)>,
}

/// The same as [`failed_tests`], with all the places each test's output names.
pub fn failed_tests_placed(output: &str, root: &Path) -> Vec<FailedTest> {
    let mut found: Vec<FailedTest> = Vec::new();
    let mut current: Option<Failing> = None;
    let flush = |failing: Option<Failing>, found: &mut Vec<FailedTest>| {
        let Some(failing) = failing else { return };
        let place = failing
            .places
            .iter()
            .find(|(path, _, _)| crate::testrun::find::named_as_tests(path))
            .or_else(|| failing.places.first());
        let Some((path, line, column)) = place.cloned() else { return };
        if found.iter().any(|known| known.problem.test.as_deref() == Some(failing.name.as_str())) {
            return;
        }
        let mut places: Vec<(String, usize)> = Vec::new();
        for (path, line, _) in &failing.places {
            if !places.iter().any(|(known, at)| known == path && at == line) {
                places.push((path.clone(), *line));
            }
        }
        found.push(FailedTest {
            problem: Problem {
                path,
                line,
                column,
                severity: "error",
                message: failing.message.unwrap_or_else(|| "It failed".into()),
                test: Some(failing.name),
            },
            places,
        });
    };
    for raw in output.lines() {
        if found.len() >= MAX_PROBLEMS {
            break;
        }
        let trimmed = raw.trim();
        if let Some(name) = failed_title(trimmed) {
            flush(current.take(), &mut found);
            current = Some(Failing { name, message: None, marked: false, places: Vec::new() });
            continue;
        }
        let Some(failing) = current.as_mut() else { continue };
        if let Some(place) = stack_place(trimmed, root) {
            failing.places.push(place);
            continue;
        }
        // pytest marks the line that says what went wrong with "E", after the code of the test;
        // the others say it first, before the code around the place.
        if let Some(said) = trimmed.strip_prefix("E ") {
            if !failing.marked {
                failing.message = Some(said.trim().to_string());
                failing.marked = true;
            }
        } else if failing.message.is_none()
            && !trimmed.is_empty()
            && !code_frame(trimmed)
            && !trimmed.starts_with("note: ")
        {
            failing.message = Some(trimmed.to_string());
        }
    }
    flush(current.take(), &mut found);
    found
}

/// How many tests a run of tests ran, as the runner's own summary says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct TestCounts {
    pub failed: u32,
    pub passed: u32,
    /// Tests that did not run: skipped, ignored, left to do.
    pub skipped: u32,
    /// pytest's errors: a test whose setting up or tearing down broke, or a file of tests that did not load.
    pub errors: u32,
}

impl TestCounts {
    fn add(&mut self, other: TestCounts) {
        self.failed = self.failed.saturating_add(other.failed);
        self.passed = self.passed.saturating_add(other.passed);
        self.skipped = self.skipped.saturating_add(other.skipped);
        self.errors = self.errors.saturating_add(other.errors);
    }

    /// Whether the counts make the total a runner gave. A number too large to add up makes no sum.
    fn make(&self, total: u32) -> bool {
        [self.failed, self.passed, self.skipped].iter().map(|count| u64::from(*count)).sum::<u64>() == u64::from(total)
    }
}

/// "146 passed" as a count and its word.
fn count_and_word(part: &str) -> Option<(u32, &str)> {
    let (count, word) = part.trim().split_once(' ')?;
    Some((count.parse().ok()?, word.trim()))
}

/// Puts each count of a summary where it belongs. A word that is not known makes the line no summary.
fn counts_of<'a>(parts: impl Iterator<Item = &'a str>, place: impl Fn(&str) -> Option<usize>) -> Option<[u32; 5]> {
    // Failed, passed, skipped, errors, and one more: Jest's total, or what pytest counts that is no test that ran.
    let mut counts = [0u32; 5];
    let mut any = false;
    for part in parts.filter(|part| !part.trim().is_empty()) {
        let (count, word) = count_and_word(part)?;
        let at = place(word)?;
        counts[at] = counts[at].saturating_add(count);
        any = true;
    }
    any.then_some(counts)
}

/// Vitest's `Tests  2 failed | 146 passed (148)`. The count in brackets is all of them, and must add up.
fn vitest_summary(trimmed: &str) -> Option<TestCounts> {
    let rest = trimmed.strip_prefix("Tests")?;
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let (parts, total) = rest.trim().strip_suffix(')')?.rsplit_once('(')?;
    let total: u32 = total.trim().parse().ok()?;
    let [failed, passed, skipped, _, _] = counts_of(parts.split('|'), |word| match word {
        "failed" => Some(0),
        "passed" => Some(1),
        "skipped" | "todo" => Some(2),
        _ => None,
    })?;
    let counts = TestCounts { failed, passed, skipped, errors: 0 };
    counts.make(total).then_some(counts)
}

/// Jest's `Tests:       2 failed, 146 passed, 148 total`. The total must add up.
fn jest_summary(trimmed: &str) -> Option<TestCounts> {
    let rest = trimmed.strip_prefix("Tests:")?;
    let [failed, passed, skipped, _, total] = counts_of(rest.split(','), |word| match word {
        "failed" => Some(0),
        "passed" => Some(1),
        "skipped" | "todo" => Some(2),
        "total" => Some(4),
        _ => None,
    })?;
    let counts = TestCounts { failed, passed, skipped, errors: 0 };
    (total > 0 && counts.make(total)).then_some(counts)
}

/// pytest's last line: `==== 2 failed, 146 passed, 1 skipped in 3.10s ====`, or `no tests ran in 0.01s`.
/// A test expected to fail (xfailed, xpassed) ran and failed nothing; what was deselected did not run.
fn pytest_summary(trimmed: &str) -> Option<TestCounts> {
    let line = trimmed.trim_matches(|sign: char| sign == '=' || sign.is_whitespace());
    let (parts, time) = line.rsplit_once(" in ")?;
    let seconds = time.split_whitespace().next()?.strip_suffix('s')?;
    seconds.parse::<f64>().ok()?;
    if parts == "no tests ran" {
        return Some(TestCounts::default());
    }
    let [failed, passed, skipped, errors, _] = counts_of(parts.split(','), |word| match word {
        "failed" => Some(0),
        "passed" | "xfailed" | "xpassed" => Some(1),
        "skipped" => Some(2),
        "error" | "errors" => Some(3),
        // Counted by pytest, but no test that ran: left out by `-k` or `-m`, warnings, runs again.
        "deselected" | "warning" | "warnings" | "rerun" => Some(4),
        _ => None,
    })?;
    Some(TestCounts { failed, passed, skipped, errors })
}

/// cargo's `test result: FAILED. 146 passed; 2 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.01s`,
/// one for each program of tests.
fn cargo_summary(trimmed: &str) -> Option<TestCounts> {
    let rest = trimmed.strip_prefix("test result: ")?;
    let (_, rest) = rest.split_once(". ")?;
    let mut counts = TestCounts::default();
    for part in rest.split(';') {
        let part = part.trim();
        if part.starts_with("finished in") {
            continue;
        }
        let (count, word) = count_and_word(part)?;
        let one = match word {
            "passed" => TestCounts { passed: count, ..TestCounts::default() },
            "failed" => TestCounts { failed: count, ..TestCounts::default() },
            "ignored" => TestCounts { skipped: count, ..TestCounts::default() },
            // Benchmarks are measured only by `cargo bench`; what a filter left out did not run.
            "measured" | "filtered out" => continue,
            _ => return None,
        };
        counts.add(one);
    }
    Some(counts)
}

/// How many tests failed and how many ran, as the runner's own summary says: Vitest's, Jest's,
/// pytest's, or cargo's summed over its programs of tests (and over several runs in one output).
/// `None` when the output holds no summary: the run was cut off before it, or the runner is not
/// one of those (`go test` prints none).
pub fn test_counts(output: &str) -> Option<TestCounts> {
    let mut found: Option<TestCounts> = None;
    for line in output.lines() {
        let trimmed = line.trim();
        let summary = vitest_summary(trimmed)
            .or_else(|| jest_summary(trimmed))
            .or_else(|| cargo_summary(trimmed))
            .or_else(|| pytest_summary(trimmed));
        if let Some(summary) = summary {
            found.get_or_insert_with(TestCounts::default).add(summary);
        }
    }
    found
}

/// What a check's output names as wrong: the tests that failed first, then the other places it
/// names, each place once.
pub fn problems_of(output: &str, root: &Path) -> Vec<Problem> {
    let mut problems = failed_tests(output, root);
    for problem in problems_in(output, root) {
        if problems.len() >= MAX_PROBLEMS {
            break;
        }
        if !problems.iter().any(|known| known.path == problem.path && known.line == problem.line) {
            problems.push(problem);
        }
    }
    problems
}

/// One run of a command: what it printed and how it ended. A check is one; so is each command a
/// run of tests is made of (see `testrun`).
pub(crate) struct Run {
    pub(crate) started_at: u64,
    /// The end of what the command printed, both streams together.
    pub(crate) output: Mutex<Vec<u8>>,
    /// The exit code and how long it took, once it has ended. A stopped run has no verdict.
    pub(crate) ended: Mutex<Option<(i32, u64)>>,
    pub(crate) pid: Mutex<Option<u32>>,
    pub(crate) stopped: std::sync::atomic::AtomicBool,
    /// More was printed than is kept: the start of the output is gone.
    pub(crate) cut: std::sync::atomic::AtomicBool,
}

impl Run {
    /// What the command printed so far, without the codes a terminal would read.
    pub(crate) fn plain_output(&self) -> String {
        crate::terminals::strip_codes(&String::from_utf8_lossy(&self.output.lock().unwrap()))
    }

    /// Stops the command and everything it started. It gets no verdict.
    pub(crate) fn stop(&self) {
        self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(pid) = *self.pid.lock().unwrap() {
            kill_family(pid);
        }
    }
}

/// The last lines of a text: as many as travel to the interface.
pub(crate) fn tail_of(plain: &str) -> String {
    let lines: Vec<&str> = plain.lines().collect();
    lines[lines.len().saturating_sub(TAIL_LINES)..].join("\n")
}

/// The shells whose commands may begin with `export NAME=value;`.
const EXPORTING_SHELLS: [&str; 5] = ["sh", "bash", "zsh", "dash", "ksh"];

/// One word of a command, written so that the shell reads it as one word.
pub(crate) fn quoted(word: &str) -> String {
    let plain = |sign: char| sign.is_ascii_alphanumeric() || "_@%+=:,./-".contains(sign);
    if !word.is_empty() && word.chars().all(plain) {
        return word.to_string();
    }
    if cfg!(windows) {
        format!("\"{}\"", word.replace('"', "\\\""))
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

/// Starts a command of the project's the way the user's terminal would: in a login shell, so
/// tools from version managers are found, in `root`, with nothing of the core's own settings.
/// With `python`, the project's own Python environment is the first place programs are looked
/// for in, as after `activate`: a project's `pytest` and `ruff` live there.
pub(crate) fn spawn_command(
    command_line: &str,
    root: &Path,
    scrub: &[String],
    python: Option<&crate::lsp::python::PythonEnv>,
) -> Result<(Arc<Run>, std::process::Child)> {
    let programs = python.filter(|env| env.folder.is_some()).and_then(|env| env.interpreter.as_deref()?.parent());
    let mut command = if cfg!(windows) {
        let mut command = Command::new(std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into()));
        command.args(["/C", command_line]);
        command
    } else {
        // A login shell, so tools from version managers are found as in the user's terminal.
        let shell = std::env::var("SHELL").ok().filter(|shell| !shell.is_empty()).unwrap_or_else(|| "/bin/sh".into());
        let mut line = command_line.to_string();
        // A login shell puts PATH together anew, so the environment is put first after it did:
        // in the command itself, for the shells that read `export` this way.
        if let (Some(programs), Some(folder)) = (programs, python.and_then(|env| env.folder.as_deref()))
            && Path::new(&shell).file_name().is_some_and(|name| EXPORTING_SHELLS.iter().any(|known| name == *known))
        {
            line = format!(
                "export VIRTUAL_ENV={} PATH={}:\"$PATH\"; {line}",
                quoted(&folder.to_string_lossy()),
                quoted(&programs.to_string_lossy())
            );
        }
        let mut command = Command::new(shell);
        command.args(["-l", "-c", &line]);
        command
    };
    command.current_dir(root).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Plain text, and a run that ends: with no terminal, test runners do not sit and watch.
    command.env("NO_COLOR", "1").env("FORCE_COLOR", "0");
    if let (Some(env), Some(folder)) = (python, python.and_then(|env| env.folder.as_deref())) {
        command.env("VIRTUAL_ENV", folder);
        if let Some(path) = env.path_with_programs_first(std::env::var_os("PATH").as_deref()) {
            command.env("PATH", path);
        }
    }
    for name in scrub {
        command.env_remove(name);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
        // SAFETY: the function only calls `fcntl`, which is safe between `fork` and `exec`.
        unsafe { command.pre_exec(crate::acp::leave_others_streams) };
    }
    let child = command.spawn().map_err(|error| anyhow!("Could not start `{command_line}`: {error}"))?;
    let run = Arc::new(Run {
        started_at: now_ms(),
        output: Mutex::new(Vec::new()),
        ended: Mutex::new(None),
        pid: Mutex::new(Some(child.id())),
        stopped: Default::default(),
        cut: Default::default(),
    });
    Ok((run, child))
}

/// Reads what a started command prints until it ends, and notes how it ended. Returns its exit code.
pub(crate) fn wait_for(run: &Arc<Run>, mut child: std::process::Child) -> i32 {
    // Both streams go into one text, in the order they are read.
    let mut readers = Vec::new();
    for stream in [
        child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
        child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>),
    ]
    .into_iter()
    .flatten()
    {
        let run = run.clone();
        readers.push(std::thread::spawn(move || {
            let mut stream = stream;
            let mut buffer = [0u8; 8192];
            while let Ok(n) = stream.read(&mut buffer) {
                if n == 0 {
                    break;
                }
                let mut output = run.output.lock().unwrap();
                output.extend_from_slice(&buffer[..n]);
                let extra = output.len().saturating_sub(KEPT_BYTES);
                if extra > 0 {
                    output.drain(..extra);
                    run.cut.store(true, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }));
    }
    let code = child.wait().ok().and_then(|status| status.code()).unwrap_or(1);
    for reader in readers {
        let _ = reader.join();
    }
    *run.pid.lock().unwrap() = None;
    if !run.stopped.load(std::sync::atomic::Ordering::SeqCst) {
        *run.ended.lock().unwrap() = Some((code, now_ms().saturating_sub(run.started_at)));
    }
    code
}

/// The runs of every task's checks, the newest of each.
#[derive(Default)]
pub struct Checks {
    runs: Mutex<HashMap<(String, String), Arc<Run>>>,
    /// The core's own settings, which the commands it starts must not inherit.
    scrub: Mutex<Vec<String>>,
    /// When the files of each task last changed, so an older verdict can be told as stale.
    changed_at: Mutex<HashMap<String, u64>>,
    /// Which files make each task one that changes the frontend, as last looked up: git is
    /// asked for it, and the state of the checks is asked for far more often than files change.
    frontend: Mutex<HashMap<String, Looked>>,
}

/// What git said of a task's files, and when: the files that make it one that changes the
/// frontend, or `None` when that could not be told.
type Looked = (std::time::Instant, Option<Vec<String>>);

/// For how long what git said of a task's files is taken as it is.
const FRONTEND_FRESH: std::time::Duration = std::time::Duration::from_secs(3);

/// Whether a check is a line about the site of a task, which the core checks itself.
fn about_site(check: &CheckDef) -> bool {
    crate::sitelines::KINDS.contains(&check.kind.as_str())
}

/// How the lines about the site stand in one task.
struct SiteRule {
    /// Every task of the project gets them, whatever it changes.
    every_task: bool,
    /// The files that make the task one that changes the frontend. `None`: that cannot be told.
    files: Option<Vec<String>>,
    /// The lines the user turned on or off for this task alone.
    here: HashMap<String, bool>,
}

impl SiteRule {
    /// Whether the lines count in the task when nobody said otherwise for it. A task of which
    /// it cannot be told what it changed gets them: a check too many says so, one too few is silent.
    fn applies(&self) -> bool {
        self.every_task || self.files.as_ref().is_none_or(|files| !files.is_empty())
    }
}

impl Checks {
    pub fn set_scrub(&self, names: Vec<String>) {
        *self.scrub.lock().unwrap() = names;
    }

    /// The settings of the core's own that no command of a project is started with.
    pub(crate) fn scrub(&self) -> Vec<String> {
        self.scrub.lock().unwrap().clone()
    }

    /// The checks of a task that are running as a program of their own right now: (check, process).
    pub(crate) fn running(&self, task_id: &str) -> Vec<(String, u32)> {
        let runs = self.runs.lock().unwrap();
        let mut found: Vec<(String, u32)> = runs
            .iter()
            .filter(|((task, _), _)| task == task_id)
            .filter_map(|((_, check), run)| Some((check.clone(), (*run.pid.lock().unwrap())?)))
            .collect();
        found.sort();
        found
    }

    /// Notes that files of a task changed just now.
    pub fn note_change(&self, task_id: &str) {
        self.changed_at.lock().unwrap().insert(task_id.to_string(), now_ms());
        self.frontend.lock().unwrap().remove(task_id);
    }
}

/// Where a task's checks run, whose they are, and each check with whether it is on.
type Place = (PathBuf, String, Vec<(CheckDef, bool)>);

/// What the user set for a project's checks.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
struct ProjectChecks {
    /// Checks that are found in the project but turned off.
    #[serde(default)]
    off: Vec<String>,
    /// Commands the user added.
    #[serde(default)]
    custom: Vec<CheckDef>,
}

/// A line only a person can confirm.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Line {
    id: String,
    text: String,
    done: bool,
    /// "issue" or "you".
    from: String,
}

fn project_key(project_id: &str) -> String {
    format!("project.{project_id}.checks")
}

fn lines_key(task_id: &str) -> String {
    format!("task.{task_id}.lines")
}

/// The lines about the site a task brought with it in its first message.
fn own_key(task_id: &str) -> String {
    format!("task.{task_id}.checks.own")
}

/// The lines about the site that were turned on or off for one task alone.
fn here_key(task_id: &str) -> String {
    format!("task.{task_id}.checks.here")
}

fn kill_family(pid: u32) {
    #[cfg(unix)]
    // SAFETY: only sends a signal to the group the check was started as the head of.
    unsafe {
        libc::killpg(pid as libc::pid_t, libc::SIGKILL);
    }
    #[cfg(windows)]
    {
        let _ = Command::new("taskkill")
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

/// Lines of an issue written as a task list ("- [ ] …") are what "done" means for it.
fn lines_from_issue(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter_map(|line| line.strip_prefix("- [ ]").or_else(|| line.strip_prefix("* [ ]")))
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .take(20)
        .collect()
}

impl Manager {
    fn project_checks(&self, project_id: &str) -> ProjectChecks {
        self.store()
            .setting(&project_key(project_id))
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// The lines a person confirms. The first time they are asked for, the ones the issue lists are added.
    fn lines(&self, task_id: &str) -> Result<Vec<Line>> {
        if let Some(text) = self.store().setting(&lines_key(task_id))? {
            return Ok(serde_json::from_str(&text).unwrap_or_default());
        }
        let task = self.store().task(task_id)?;
        let mut lines = Vec::new();
        if task.issue.is_some() {
            // The issue's text is the first thing that was said in the task.
            let first = self.store().events(task_id)?.into_iter().find(|event| event["type"] == "user_message");
            let text = first.as_ref().and_then(|event| event["text"].as_str()).unwrap_or_default();
            for (index, text) in lines_from_issue(text).into_iter().enumerate() {
                lines.push(Line { id: format!("issue-{}", index + 1), text, done: false, from: "issue".into() });
            }
        }
        self.store().set_setting(&lines_key(task_id), Some(&serde_json::to_string(&lines)?))?;
        Ok(lines)
    }

    fn save_lines(&self, task_id: &str, lines: &[Line]) -> Result<()> {
        self.store().set_setting(&lines_key(task_id), Some(&serde_json::to_string(lines)?))?;
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Every check of a project, each with whether it is on: the ones `found` in its files (see
    /// `detect`), then the ones the user added.
    pub(crate) fn project_check_defs(&self, project_id: &str, found: Vec<CheckDef>) -> Vec<Value> {
        self.checks_of(project_id, found)
            .into_iter()
            .map(|(check, on)| {
                let mut entry = json!(check);
                entry["on"] = json!(on);
                entry
            })
            .collect()
    }

    fn checks_in(&self, project_id: &str, root: &Path) -> Vec<(CheckDef, bool)> {
        self.checks_of(project_id, detect(root))
    }

    /// The same, with the checks of the project's files given as they were found.
    fn checks_of(&self, project_id: &str, found: Vec<CheckDef>) -> Vec<(CheckDef, bool)> {
        let config = self.project_checks(project_id);
        let mut all: Vec<(CheckDef, bool)> = found
            .into_iter()
            // End-to-end tests are slow: they are there, and off until the user turns them on.
            .map(|check| {
                let on = if check.kind == "e2e" {
                    config.off.contains(&"-e2e".to_string())
                } else {
                    !config.off.contains(&check.id)
                };
                (check, on)
            })
            .collect();
        all.extend(config.custom.iter().cloned().map(|check| {
            let on = !config.off.contains(&check.id);
            (check, on)
        }));
        // The lines of the project's set, but those somebody keeps by hand in words of their own:
        // one line for one thing.
        for check in self.site_set_defs(project_id) {
            if !all.iter().any(|(known, _)| known.title == check.title) {
                let on = !config.off.contains(&check.id);
                all.push((check, on));
            }
        }
        all
    }

    /// The lines about the site a task brought with it: the ones its first message lists under
    /// "Done when". Read once, when the message is there.
    fn own_checks(&self, task_id: &str) -> Vec<CheckDef> {
        if let Ok(Some(text)) = self.store().setting(&own_key(task_id)) {
            return serde_json::from_str(&text).unwrap_or_default();
        }
        let Ok(events) = self.store().events(task_id) else { return Vec::new() };
        // Before the first message was said there is nothing to read, and nothing is settled.
        let Some(first) = events.iter().find(|event| event["type"] == "user_message") else { return Vec::new() };
        let own: Vec<CheckDef> = crate::sitechecks::lines_in_message(first["text"].as_str().unwrap_or_default())
            .iter()
            .map(|line| crate::sitechecks::def_of(line, "task", crate::sitechecks::FROM_TASK))
            .collect();
        if let Ok(text) = serde_json::to_string(&own) {
            let _ = self.store().set_setting(&own_key(task_id), Some(&text));
        }
        own
    }

    /// What was turned on or off for one task alone, by the id of the line.
    fn turned_here(&self, task_id: &str) -> HashMap<String, bool> {
        let kept = self.store().setting(&here_key(task_id)).ok().flatten();
        kept.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    /// How the lines about the site stand in a task: who gets them, and whether this task does.
    fn site_rule(&self, task_id: &str, project_id: &str) -> SiteRule {
        let set = self.site_set(project_id);
        let files = match set.every_task {
            true => None,
            false => {
                let known = self.checks.frontend.lock().unwrap().get(task_id).cloned();
                match known.filter(|(at, _)| at.elapsed() < FRONTEND_FRESH) {
                    Some((_, files)) => files,
                    None => {
                        let files = self.frontend_files(task_id, &set.frontend);
                        let looked = (std::time::Instant::now(), files.clone());
                        self.checks.frontend.lock().unwrap().insert(task_id.to_string(), looked);
                        files
                    }
                }
            }
        };
        SiteRule { every_task: set.every_task, files, here: self.turned_here(task_id) }
    }

    /// Every check of a task: those of its project, as found in the task's own working copy, and
    /// the lines the task brought with it.
    fn check_defs(&self, task_id: &str) -> Result<Place> {
        let task = self.store().task(task_id)?;
        let root = PathBuf::from(&task.cwd);
        let mut all = self.checks_in(&task.project_id, &root);
        if all.iter().any(|(check, _)| about_site(check)) {
            let rule = self.site_rule(task_id, &task.project_id);
            for (check, on) in all.iter_mut().filter(|(check, _)| about_site(check)) {
                *on = rule.here.get(&check.id).copied().unwrap_or(*on && rule.applies());
            }
        }
        // What the task brought with it is its own whatever it changes. A line the project
        // has about the same thing stands for it.
        let here = self.turned_here(task_id);
        for check in self.own_checks(task_id) {
            if !all.iter().any(|(known, _)| known.title == check.title) {
                let on = here.get(&check.id).copied().unwrap_or(true);
                all.push((check, on));
            }
        }
        Ok((root, task.project_id, all))
    }

    /// "Done when" for a task: every line, how it stands, and how many are done.
    pub fn checks_state(&self, task_id: &str) -> Result<Value> {
        let (root, project_id, defs) = self.check_defs(task_id)?;
        let changed_at = self.checks.changed_at.lock().unwrap().get(task_id).copied().unwrap_or(0);
        let rule = defs.iter().any(|(check, _)| about_site(check)).then(|| self.site_rule(task_id, &project_id));
        let off_for_project = rule.as_ref().map(|_| self.project_checks(&project_id).off).unwrap_or_default();
        let mut checks = Vec::new();
        let (mut done, mut total, mut failed, mut running) = (0, 0, 0, 0);
        for (check, on) in defs {
            let run = self.checks.runs.lock().unwrap().get(&(task_id.to_string(), check.id.clone())).cloned();
            let mut entry = json!(check);
            entry["on"] = json!(on);
            entry["state"] = json!("none");
            if let Some(rule) = rule.as_ref().filter(|_| about_site(&check)) {
                // Why a line about the site is on or off in this task, for the interface to say.
                let own = check.from == crate::sitechecks::FROM_TASK;
                entry["site"] = json!({
                    "own": own,
                    "everyTask": rule.every_task || own,
                    "applies": own || rule.applies(),
                    "files": rule.files,
                    "here": rule.here.get(&check.id),
                    // Whether it is on for the project, whatever this task makes of it.
                    "project": !off_for_project.contains(&check.id),
                });
            }
            if let Some(run) = run {
                let ended = *run.ended.lock().unwrap();
                let plain = run.plain_output();
                entry["tail"] = json!(tail_of(&plain));
                entry["at"] = json!(run.started_at);
                match ended {
                    None if run.stopped.load(std::sync::atomic::Ordering::SeqCst) => {}
                    None => entry["state"] = json!("running"),
                    Some((code, ms)) => {
                        entry["state"] = json!(if code == 0 { "passed" } else { "failed" });
                        entry["exitCode"] = json!(code);
                        entry["ms"] = json!(ms);
                        // A verdict from before the files last changed says nothing about them now.
                        entry["stale"] = json!(changed_at > run.started_at);
                        entry["problems"] = json!(if code == 0 { Vec::new() } else { problems_of(&plain, &root) });
                        // Counted only from all of what it printed: a summary of one program of
                        // tests out of several would be a number too small.
                        let whole = !run.cut.load(std::sync::atomic::Ordering::SeqCst)
                            && !about_site(&check)
                            && check.kind != REQUESTS;
                        if let Some(counts) = whole.then(|| test_counts(&plain)).flatten() {
                            entry["tests"] = json!(counts);
                        }
                    }
                }
            }
            if on {
                total += 1;
                match entry["state"].as_str() {
                    Some("passed") if entry["stale"] != true => done += 1,
                    Some("failed") if entry["stale"] != true => failed += 1,
                    Some("running") => running += 1,
                    _ => {}
                }
            }
            checks.push(entry);
        }
        let lines = self.lines(task_id)?;
        total += lines.len();
        done += lines.iter().filter(|line| line.done).count();
        Ok(
            json!({ "checks": checks, "lines": lines, "done": done, "total": total, "failed": failed, "running": running }),
        )
    }

    /// The tests that failed in a task's checks, as each check's runner told of them, with the
    /// check each failed in: its id and its title. Only from runs that ended after the files last
    /// changed: an older verdict says nothing about the lines as they are now.
    pub(crate) fn failing_tests(&self, task_id: &str) -> Vec<(String, String, FailedTest)> {
        let Ok((root, _, defs)) = self.check_defs(task_id) else { return Vec::new() };
        let changed_at = self.checks.changed_at.lock().unwrap().get(task_id).copied().unwrap_or(0);
        let mut found = Vec::new();
        for (check, _) in defs.iter().filter(|(check, _)| !about_site(check) && check.kind != REQUESTS) {
            let run = self.checks.runs.lock().unwrap().get(&(task_id.to_string(), check.id.clone())).cloned();
            let Some(run) = run else { continue };
            let ended = *run.ended.lock().unwrap();
            if !matches!(ended, Some((code, _)) if code != 0) || changed_at > run.started_at {
                continue;
            }
            for failed in failed_tests_placed(&run.plain_output(), &root) {
                found.push((check.id.clone(), check.title.clone(), failed));
            }
        }
        found
    }

    /// Starts one check of a task, or every check that is on when `only` is `None`.
    pub fn checks_run(self: &Arc<Self>, task_id: &str, only: Option<&str>) -> Result<()> {
        let (root, _, defs) = self.check_defs(task_id)?;
        let wanted: Vec<CheckDef> = defs
            .into_iter()
            .filter(|(check, on)| match only {
                Some(id) => check.id == id,
                None => *on,
            })
            .map(|(check, _)| check)
            .collect();
        if wanted.is_empty() {
            bail!("{}", if only.is_some() { "No such check" } else { "This project has no checks that are on" });
        }
        for check in wanted {
            self.start_check(task_id, &root, check)?;
        }
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    fn start_check(self: &Arc<Self>, task_id: &str, root: &Path, check: CheckDef) -> Result<()> {
        let key = (task_id.to_string(), check.id.clone());
        if let Some(run) = self.checks.runs.lock().unwrap().get(&key)
            && run.ended.lock().unwrap().is_none()
            && !run.stopped.load(std::sync::atomic::Ordering::SeqCst)
        {
            return Ok(()); // it is running already
        }
        if check.kind == REQUESTS {
            return self.start_requests_check(task_id, key, &check);
        }
        if about_site(&check) {
            return self.start_site_check(task_id, key, &check);
        }
        // A project of Python keeps its tools in an environment of its own: they are found there first.
        let python = self.python_of(task_id, root);
        let (run, child) = spawn_command(&check.command, root, &self.checks.scrub(), python.as_ref())?;
        self.checks.runs.lock().unwrap().insert(key, run.clone());
        let (manager, task_id) = (self.clone(), task_id.to_string());
        std::thread::spawn(move || {
            wait_for(&run, child);
            manager.broadcast("checks.changed", json!({ "taskId": task_id }));
        });
        Ok(())
    }

    /// The Python environment of a task's project, when it has one: looked for in the task's
    /// folder and then in the project's, as for its language server.
    pub(crate) fn python_of(&self, task_id: &str, root: &Path) -> Option<crate::lsp::python::PythonEnv> {
        let project = self.store().task(task_id).ok().and_then(|task| self.store().project(&task.project_id).ok());
        let project = project.as_ref().map(|project| Path::new(&project.path));
        let env = crate::lsp::python::environment(root, project);
        env.folder.is_some().then_some(env)
    }

    /// Runs a budget over a set of requests: the core sends the set itself, and what it finds is
    /// the check's output and its verdict.
    fn start_requests_check(self: &Arc<Self>, task_id: &str, key: (String, String), check: &CheckDef) -> Result<()> {
        let budget = crate::api::budget::Budget::read(&check.command)?;
        let run = Arc::new(Run {
            started_at: now_ms(),
            output: Mutex::new(Vec::new()),
            ended: Mutex::new(None),
            pid: Mutex::new(None),
            stopped: Default::default(),
            cut: Default::default(),
        });
        self.checks.runs.lock().unwrap().insert(key, run.clone());
        let (manager, task_id) = (self.clone(), task_id.to_string());
        std::thread::spawn(move || {
            let (held, text) = match crate::api::known_address(&manager, &task_id) {
                Some(address) => crate::api::budget::check(&manager, &task_id, &budget, &address),
                None => (
                    false,
                    "Where the service of this task answers is not known yet. Open the API view of the Preview and send a request, or give the address there: the check goes where that went.".to_string(),
                ),
            };
            *run.output.lock().unwrap() = text.into_bytes();
            if !run.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                *run.ended.lock().unwrap() = Some((i32::from(!held), now_ms().saturating_sub(run.started_at)));
            }
            manager.broadcast("checks.changed", json!({ "taskId": task_id }));
        });
        Ok(())
    }

    /// Makes the look a line about the site asks for: the core looks itself, and what it finds
    /// is the check's output and its verdict. While it goes, the output says what is being done.
    fn start_site_check(self: &Arc<Self>, task_id: &str, key: (String, String), check: &CheckDef) -> Result<()> {
        let line = crate::sitelines::Line::read(&check.command)?;
        let run = Arc::new(Run {
            started_at: now_ms(),
            output: Mutex::new(Vec::new()),
            ended: Mutex::new(None),
            pid: Mutex::new(None),
            stopped: Default::default(),
            cut: Default::default(),
        });
        self.checks.runs.lock().unwrap().insert(key, run.clone());
        // A page is loaded in a browser on the core's own runtime, which this thread is not of.
        let runtime = tokio::runtime::Handle::try_current().ok();
        let (manager, task_id) = (self.clone(), task_id.to_string());
        std::thread::spawn(move || {
            let say = |doing: &str| {
                *run.output.lock().unwrap() = doing.as_bytes().to_vec();
                manager.broadcast("checks.changed", json!({ "taskId": task_id }));
            };
            let (held, text) = crate::sitechecks::run(&manager, &task_id, &line, &run.stopped, runtime.as_ref(), &say);
            *run.output.lock().unwrap() = text.into_bytes();
            if !run.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                *run.ended.lock().unwrap() = Some((i32::from(!held), now_ms().saturating_sub(run.started_at)));
            }
            manager.broadcast("checks.changed", json!({ "taskId": task_id }));
        });
        Ok(())
    }

    /// Stops a running check. It gets no verdict.
    pub fn check_stop(&self, task_id: &str, id: &str) -> Result<()> {
        let run = self.checks.runs.lock().unwrap().get(&(task_id.to_string(), id.to_string())).cloned();
        if let Some(run) = run {
            run.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
            // A budget has no program to stop: the set it is sending is told to end. A line about
            // the site ends by the same word that marks it stopped, which its look listens for.
            let budget = self
                .check_defs(task_id)
                .is_ok_and(|(_, _, defs)| defs.iter().any(|(check, _)| check.id == id && check.kind == REQUESTS));
            if budget && run.pid.lock().unwrap().is_none() && run.ended.lock().unwrap().is_none() {
                let _ = crate::api::measure::stop(&json!({ "taskId": task_id }));
            }
            run.stop();
        }
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Stops every running check of a task, or of every task. Nothing a check started may outlive it.
    pub fn stop_checks(&self, task_id: Option<&str>) {
        let runs: Vec<Arc<Run>> = self
            .checks
            .runs
            .lock()
            .unwrap()
            .iter()
            .filter(|((task, _), _)| task_id.is_none_or(|id| id == task))
            .map(|(_, run)| run.clone())
            .collect();
        for run in runs {
            run.stop();
        }
    }

    /// Turns a check of the task's project on or off, for every task of that project.
    pub fn check_turn(&self, task_id: &str, id: &str, on: bool) -> Result<()> {
        let (_, project_id, defs) = self.check_defs(task_id)?;
        // A line the task brought with it is no check of the project's: it is turned in the task.
        if defs.iter().any(|(check, _)| check.id == id && check.from == crate::sitechecks::FROM_TASK) {
            return self.check_turn_here(task_id, id, Some(on));
        }
        self.turn(&project_id, &defs, id, on)?;
        // What was said of it for this task alone gives way to what is said for the project now.
        let mut here = self.turned_here(task_id);
        if here.remove(id).is_some() {
            self.store().set_setting(&here_key(task_id), Some(&serde_json::to_string(&here)?))?;
        }
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// The same, asked for a project and not through one of its tasks.
    pub fn project_check_turn(&self, project_id: &str, id: &str, on: bool) -> Result<()> {
        let project = self.store().project(project_id)?;
        let defs = self.checks_in(project_id, Path::new(&project.path));
        self.turn(project_id, &defs, id, on)?;
        // Every open task of the project has one check more or less now.
        for task in self.store().tasks()?.into_iter().filter(|task| task.project_id == project_id) {
            self.broadcast("checks.changed", json!({ "taskId": task.id }));
        }
        Ok(())
    }

    fn turn(&self, project_id: &str, defs: &[(CheckDef, bool)], id: &str, on: bool) -> Result<()> {
        let Some((check, _)) = defs.iter().find(|(check, _)| check.id == id) else { bail!("No such check") };
        let mut config = self.project_checks(project_id);
        // End-to-end tests are off unless turned on, so for them "on" is what is written down.
        let (mark, write) = if check.kind == "e2e" { ("-e2e".to_string(), on) } else { (id.to_string(), !on) };
        config.off.retain(|one| *one != mark);
        if write {
            config.off.push(mark);
        }
        self.store().set_setting(&project_key(project_id), Some(&serde_json::to_string(&config)?))
    }

    /// Adds a command of the user's own to the checks of the task's project.
    pub fn check_add(&self, task_id: &str, title: &str, command: &str) -> Result<()> {
        let (title, command) = (title.trim(), command.trim());
        if command.is_empty() {
            bail!("Give the command to run");
        }
        // A line about the site that somebody typed is the line, not a command for a shell.
        if crate::sitelines::Line::begins_as_one(command) {
            let line = crate::sitelines::Line::read(command)?;
            return self.check_add_site(task_id, &line).map(|_| ());
        }
        let (_, project_id, _) = self.check_defs(task_id)?;
        let mut config = self.project_checks(&project_id);
        let id = format!("own-{}", uuid::Uuid::new_v4().simple().to_string().split_at(8).0);
        let title = if title.is_empty() { command } else { title };
        config.custom.push(def(&id, title, command.to_string(), "custom", "you"));
        self.store().set_setting(&project_key(&project_id), Some(&serde_json::to_string(&config)?))?;
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Adds a budget over a set of requests to the project's checks. One budget for one set: asked
    /// for again, it takes the place of the one that was there.
    pub fn check_add_requests(&self, task_id: &str, budget: &crate::api::budget::Budget) -> Result<()> {
        budget.sound()?;
        let (_, project_id, _) = self.check_defs(task_id)?;
        if !crate::api::sets::kept(self, &project_id).iter().any(|set| set.name == budget.set) {
            bail!("There is no set called \"{}\"", budget.set);
        }
        let mut config = self.project_checks(&project_id);
        let title = budget.title();
        let id = match config.custom.iter().position(|check| check.kind == REQUESTS && check.title == title) {
            Some(at) => config.custom.remove(at).id,
            None => format!("own-{}", uuid::Uuid::new_v4().simple().to_string().split_at(8).0),
        };
        config.custom.push(def(&id, &title, budget.written(), REQUESTS, "you"));
        self.store().set_setting(&project_key(&project_id), Some(&serde_json::to_string(&config)?))?;
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Adds a line about the site to the project's checks, as "Keep it true" asks. One line for
    /// one thing: asked for again, it takes the place of the one that was there. It counts in
    /// the task it was asked from whatever that task changes: whoever asks for it there means it there.
    pub fn check_add_site(&self, task_id: &str, line: &crate::sitelines::Line) -> Result<CheckDef> {
        line.sound()?;
        let mut line = line.clone();
        if let crate::sitelines::Line::Geo(asked) = &mut line {
            // A crawler is written as its maker writes it, however it was typed.
            let known = crate::seo::aisearch::tokens();
            for name in asked.allowed.iter_mut() {
                let Some(token) = known.iter().find(|token| token.eq_ignore_ascii_case(name)) else {
                    bail!("{name} is not a crawler that is looked at. The known ones: {}.", known.join(", "));
                };
                *name = token.to_string();
            }
        }
        let (_, project_id, _) = self.check_defs(task_id)?;
        let mut config = self.project_checks(&project_id);
        let (title, kind) = (line.title(), line.kind());
        let id = match config.custom.iter().position(|check| check.kind == kind && check.title == title) {
            Some(at) => config.custom.remove(at).id,
            None => format!("own-{}", uuid::Uuid::new_v4().simple().to_string().split_at(8).0),
        };
        let added = def(&id, &title, line.written(), kind, "you");
        config.custom.push(added.clone());
        // Asked for anew, it is on anew, and what the line it took the place of came to is no verdict of this one.
        config.off.retain(|one| *one != id);
        self.checks.runs.lock().unwrap().retain(|(_, check), _| *check != id);
        self.store().set_setting(&project_key(&project_id), Some(&serde_json::to_string(&config)?))?;
        let mut here = self.turned_here(task_id);
        here.insert(id, true);
        self.store().set_setting(&here_key(task_id), Some(&serde_json::to_string(&here)?))?;
        for task in self.store().tasks()?.into_iter().filter(|task| task.project_id == project_id) {
            self.broadcast("checks.changed", json!({ "taskId": task.id }));
        }
        Ok(added)
    }

    /// Turns a line about the site on or off for one task alone. `None` takes that word back:
    /// the line stands in the task as it stands in the project.
    pub fn check_turn_here(&self, task_id: &str, id: &str, on: Option<bool>) -> Result<()> {
        let (_, _, defs) = self.check_defs(task_id)?;
        if !defs.iter().any(|(check, _)| check.id == id && about_site(check)) {
            bail!(
                "Only a line about the site of a task is turned on or off for one task. Any other check is the project's."
            );
        }
        let mut here = self.turned_here(task_id);
        match on {
            Some(on) => here.insert(id.to_string(), on),
            None => here.remove(id),
        };
        self.store().set_setting(&here_key(task_id), Some(&serde_json::to_string(&here)?))?;
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Takes a command the user added out of the project's checks.
    pub fn check_remove(&self, task_id: &str, id: &str) -> Result<()> {
        // A line the task brought with it is taken out of the task, and of nothing else.
        let mut own = self.own_checks(task_id);
        if let Some(at) = own.iter().position(|check| check.id == id) {
            own.remove(at);
            self.store().set_setting(&own_key(task_id), Some(&serde_json::to_string(&own)?))?;
            self.broadcast("checks.changed", json!({ "taskId": task_id }));
            return Ok(());
        }
        let (_, project_id, _) = self.check_defs(task_id)?;
        let mut config = self.project_checks(&project_id);
        let before = config.custom.len();
        config.custom.retain(|check| check.id != id);
        if config.custom.len() == before {
            bail!(
                "Only a check you added can be removed. One found in the project, or written from the project's set, can be turned off."
            );
        }
        config.off.retain(|one| one != id);
        self.store().set_setting(&project_key(&project_id), Some(&serde_json::to_string(&config)?))?;
        self.broadcast("checks.changed", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Adds a line only a person can confirm.
    pub fn line_add(&self, task_id: &str, text: &str) -> Result<()> {
        let text = text.trim();
        if text.is_empty() {
            bail!("The line is empty");
        }
        let mut lines = self.lines(task_id)?;
        let id = format!("own-{}", uuid::Uuid::new_v4().simple().to_string().split_at(8).0);
        lines.push(Line { id, text: text.to_string(), done: false, from: "you".into() });
        self.save_lines(task_id, &lines)
    }

    /// Says a line is done, or not done after all.
    pub fn line_set(&self, task_id: &str, id: &str, done: bool) -> Result<()> {
        let mut lines = self.lines(task_id)?;
        let Some(line) = lines.iter_mut().find(|line| line.id == id) else { bail!("No such line") };
        line.done = done;
        self.save_lines(task_id, &lines)
    }

    pub fn line_remove(&self, task_id: &str, id: &str) -> Result<()> {
        let mut lines = self.lines(task_id)?;
        lines.retain(|line| line.id != id);
        self.save_lines(task_id, &lines)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-checks-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        crate::paths::real_path(&dir).unwrap()
    }

    #[test]
    fn the_checks_of_a_project_are_read_from_its_own_files() {
        let dir = folder("detect");
        std::fs::write(
            dir.join("package.json"),
            r#"{"scripts":{"lint":"eslint .","typecheck":"tsc --noEmit","test":"vitest run","e2e":"playwright test","dev":"vite"}}"#,
        )
        .unwrap();
        std::fs::write(dir.join("pnpm-lock.yaml"), "").unwrap();
        let found = detect(&dir);
        let brief: Vec<(&str, &str)> = found.iter().map(|c| (c.kind.as_str(), c.command.as_str())).collect();
        assert_eq!(
            brief,
            [
                ("lint", "pnpm run lint"),
                ("types", "pnpm run typecheck"),
                ("test", "pnpm run test"),
                ("e2e", "pnpm run e2e")
            ]
        );
        assert_eq!(found[0].title, "Lint is clean");

        // What `npm init` writes is not a test. A Rust project brings three checks.
        let dir = folder("detect-rust");
        std::fs::write(
            dir.join("package.json"),
            r#"{"scripts":{"test":"echo \"Error: no test specified\" && exit 1"}}"#,
        )
        .unwrap();
        std::fs::write(dir.join("Cargo.toml"), "[package]\nname = \"x\"\n").unwrap();
        let kinds: Vec<String> = detect(&dir).into_iter().map(|c| format!("{}: {}", c.kind, c.command)).collect();
        assert_eq!(
            kinds,
            [
                "format: cargo fmt --all -- --check",
                "lint: cargo clippy --all-targets -- -D warnings",
                "test: cargo test"
            ]
        );
        assert!(detect(&folder("detect-none")).is_empty());
    }

    #[test]
    fn problems_are_read_out_of_what_the_tools_print() {
        let dir = folder("problems");
        std::fs::write(dir.join("src/a.ts"), "").unwrap();
        std::fs::write(dir.join("src/main.rs"), "").unwrap();
        let absolute = dir.join("src/a.ts").to_string_lossy().into_owned();
        let output = format!(
            "src/a.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n\
             src/a.ts:3:1: warning: unused import\n\
             src/a.ts:7: something is off here\n\
             {absolute}:9:2: error: absolute paths are understood too\n\
             error[E0308]: mismatched types\n  --> src/main.rs:4:9\n   |\n\
             \n{absolute}\n  1:10  error  'x' is defined but never used  no-unused-vars\n  2:1   warning  Unexpected console statement  no-console\n\n\
             src/missing.ts:1:1: error: a file that is not there is not a problem here\n\
             12:30:45 a time of day is not a file\n"
        );
        let found = problems_in(&output, &dir);
        let brief: Vec<String> = found
            .iter()
            .map(|p| format!("{}:{}:{} {} {}", p.path, p.line, p.column.unwrap_or(0), p.severity, p.message))
            .collect();
        assert_eq!(
            brief,
            [
                "src/a.ts:12:5 error error TS2322: Type 'string' is not assignable to type 'number'.",
                "src/a.ts:3:1 warning warning: unused import",
                "src/a.ts:7:0 error something is off here",
                "src/a.ts:9:2 error error: absolute paths are understood too",
                "src/main.rs:4:9 error error[E0308]: mismatched types",
                "src/a.ts:1:10 error 'x' is defined but never used  no-unused-vars",
                "src/a.ts:2:1 warning Unexpected console statement  no-console",
            ]
        );
    }

    #[test]
    fn the_tests_that_failed_are_read_out_of_what_their_runner_printed() {
        let dir = folder("failed-tests");
        for file in ["src/sum.ts", "src/sum.test.ts", "src/b.test.js", "tests/test_a.py", "src/lib.rs"] {
            std::fs::create_dir_all(dir.join(file).parent().unwrap()).unwrap();
            std::fs::write(dir.join(file), "").unwrap();
        }
        std::fs::create_dir_all(dir.join("node_modules/x")).unwrap();
        std::fs::write(dir.join("node_modules/x/index.js"), "").unwrap();
        let brief = |output: &str| -> Vec<String> {
            failed_tests(output, &dir)
                .iter()
                .map(|p| format!("{} @ {}:{} · {}", p.test.as_deref().unwrap_or("-"), p.path, p.line, p.message))
                .collect()
        };

        // Vitest: the place in the file of tests is taken over the place in the code it tests.
        let vitest = " ❯ src/sum.test.ts (2 tests | 1 failed) 5ms\n\
             ⎯⎯⎯ Failed Tests 1 ⎯⎯⎯\n\n FAIL  src/sum.test.ts > sum > adds\n\
             AssertionError: expected 3 to be 4 // Object.is equality\n\n\
             \x20❯ Module.sum src/sum.ts:2:9\n ❯ src/sum.test.ts:5:23\n      3| describe('sum', () => {\n\
             \x20     5|     expect(sum(1, 2)).toBe(4);\n       |                       ^\n\n\
             \x20FAIL  src/sum.test.ts [ src/sum.test.ts ]\n";
        assert_eq!(
            brief(vitest),
            ["sum > adds @ src/sum.test.ts:5 · AssertionError: expected 3 to be 4 // Object.is equality"]
        );
        // Every place of the project its output names is kept with it: the code it went through, and the test.
        let placed = failed_tests_placed(vitest, &dir);
        assert_eq!(placed[0].places, [("src/sum.ts".to_string(), 2), ("src/sum.test.ts".to_string(), 5)]);

        // Jest: what is installed is passed over; the message is said under the name.
        let jest = " FAIL  src/b.test.js\n  ● b › says no\n\n    expect(received).toBe(expected)\n\n\
             \x20     3 | it('says no', () => {\n    > 4 |   expect(b()).toBe(1);\n\n\
             \x20     at Object.check (node_modules/x/index.js:1:1)\n      at Object.toBe (src/b.test.js:4:15)\n";
        assert_eq!(brief(jest), ["b › says no @ src/b.test.js:4 · expect(received).toBe(expected)"]);

        // pytest: the line marked "E" says what went wrong, after the code of the test.
        let pytest = "=== FAILURES ===\n_____________ test_total _____________\n\ndef test_total():\n\
             >       assert total() == 3\nE       assert 2 == 3\n\ntests/test_a.py:7: AssertionError\n\
             FAILED tests/test_a.py::test_total - assert 2 == 3\n";
        assert_eq!(brief(pytest), ["test_total @ tests/test_a.py:7 · assert 2 == 3"]);

        // cargo: the panic names the place, the line after it what went wrong.
        let cargo = "---- tests::adds stdout ----\nthread 'tests::adds' panicked at src/lib.rs:10:9:\n\
             assertion `left == right` failed\nnote: run with `RUST_BACKTRACE=1`\n";
        assert_eq!(brief(cargo), ["tests::adds @ src/lib.rs:10 · assertion `left == right` failed"]);

        // A test the output names no place of the project for has nothing to open.
        assert!(brief(" FAIL  src/gone.test.ts > a > b\nError: boom\n ❯ src/gone.test.ts:1:1\n").is_empty());

        // Beside the other places the output names, each place once, the tests first.
        let both = format!("{pytest}tests/test_a.py:7: AssertionError\nsrc/sum.ts:2:1: error: something else\n");
        let found: Vec<String> =
            problems_of(&both, &dir).iter().map(|p| format!("{}:{} {}", p.path, p.line, p.test.is_some())).collect();
        assert_eq!(found, ["tests/test_a.py:7 true", "src/sum.ts:2 false"]);
    }

    #[test]
    fn how_many_tests_failed_of_how_many_ran_is_read_from_the_runners_own_summary() {
        let counts = |failed, passed, skipped, errors| Some(TestCounts { failed, passed, skipped, errors });

        // Vitest: the files of tests are counted on a line of their own, which is not the tests.
        let vitest =
            " Test Files  2 failed | 22 passed (24)\n      Tests  2 failed | 146 passed (148)\n   Duration  38.21s\n";
        assert_eq!(test_counts(vitest), counts(2, 146, 0, 0));
        assert_eq!(test_counts("      Tests  140 passed | 6 skipped | 2 todo (148)\n"), counts(0, 140, 8, 0));
        // Jest: the same, with a total that must add up.
        let jest = "Test Suites: 1 failed, 23 passed, 24 total\nTests:       2 failed, 3 skipped, 143 passed, 148 total\nSnapshots:   0 total\n";
        assert_eq!(test_counts(jest), counts(2, 143, 3, 0));
        // pytest: its last line. What was expected to fail ran and failed nothing; errors are told apart.
        let pytest = "tests/test_a.py ..F.\n==== 2 failed, 146 passed, 1 skipped, 2 deselected, 1 xfailed, 3 warnings, 1 error in 3.10s ====\n";
        assert_eq!(test_counts(pytest), counts(2, 147, 1, 1));
        assert_eq!(test_counts("1 passed in 75.20s (0:01:15)\n"), counts(0, 1, 0, 0));
        assert_eq!(test_counts("============ no tests ran in 0.01s ============\n"), counts(0, 0, 0, 0));
        // cargo: one line for each program of tests, summed.
        let cargo = "running 3 tests\ntest result: ok. 3 passed; 0 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.00s\n\n\
             running 145 tests\ntest result: FAILED. 143 passed; 2 failed; 0 ignored; 0 measured; 5 filtered out; finished in 0.21s\n";
        assert_eq!(test_counts(cargo), counts(2, 146, 1, 0));
        let huge =
            "test result: ok. 4294967295 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n";
        assert_eq!(test_counts(&huge.repeat(2)), counts(0, u32::MAX, 0, 0));

        // No summary, no count: a run cut off, a runner that prints none (go test), a line that does not add up.
        for none in [
            " FAIL  src/a.test.ts > a > b\nAssertionError: expected 3 to be 4\n",
            "--- FAIL: TestSum (0.00s)\nFAIL\nFAIL\texample.com/shop\t0.01s\n",
            "Tests: 1 failed, 2 passed\n",
            "      Tests  2 failed | 146 passed (150)\n",
            "Tests  2 broke | 146 passed (148)\n",
            "Ran 3 tests in 0.002s\n",
            "Found 2 problems in 3 files\n",
            // Numbers too large to add up make no sum, and do not break the reading.
            "      Tests  4294967295 failed | 1 passed (0)\n",
        ] {
            assert_eq!(test_counts(none), None, "{none}");
        }
    }

    #[test]
    fn a_task_list_in_an_issue_becomes_the_lines_to_confirm() {
        let text = "Login allows unlimited attempts.\n\n- [ ] The sixth attempt in a minute gets 429\n* [ ] The answer has a Retry-After header\n- [x] Already done\n- plain bullet\n";
        assert_eq!(
            lines_from_issue(text),
            ["The sixth attempt in a minute gets 429", "The answer has a Retry-After header"]
        );
    }
}
