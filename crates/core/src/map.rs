//! The Map view of a task: pictures of the code the task changed.
//!
//! Three of them are worked out here by reading the files. No agent is asked
//! and no tokens are spent:
//!
//! - the tree: the files the task changed and their near neighbours (the files
//!   they import and the files that import them), each with what it defines;
//! - dependencies: what the file at the centre needs, two steps out, and who needs it;
//! - calls: who uses the function at the centre and what it uses, two steps out.
//!
//! The fourth picture, the flow, takes an understanding of the code, so the
//! task's agent draws it; the interface asks for it and reads the answer.
//!
//! The command is `map.get` with `{ taskId, center?: { path, symbol? } }`. Its
//! answer is a [`CodeMap`]. Reading is kept cheap: only the changed files and
//! their neighbours are read in full, every other file is at most searched for
//! the names of the changed files, and what was learnt about a file is kept
//! until the file changes.
//!
//! `map.tested` with `{ taskId, path }` reads imports the same way for the
//! Checks view: which files a file of tests covers that the task changed.
//!
//! `map.steps` with `{ taskId, steps: [{ path, line }], since }` tells what the
//! map knows of the places the steps of a drawn flow name: the definition the
//! line is in, whether the task changed it, whether a test fails there, whether
//! the file was written after `since`, and whether it is a file of another
//! open project.
//!
//! Beside what the task changed, a map carries what else is known exactly:
//! how many lines git says each file gained and lost, the lines the user wrote
//! that are not committed yet (git's working tree, and the review marks for
//! who wrote them), and the tests that failed in the task's checks, joined to
//! the files and definitions their runner's output names.
//!
//! Like `changes` and `review`, everything here blocks. Call it from `spawn_blocking`.

mod go;
mod js;
mod lex;
mod python;
pub(crate) mod resolve;
mod rust;
mod scan;

use crate::gitops;
use crate::tasks::Manager;
use anyhow::{Context, Result, bail};
use ignore::{WalkBuilder, WalkState};
use resolve::{Resolver, Target};
use scan::{Binding, Def, Facts, Lang};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::hash_map::DefaultHasher;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

/// Files larger than this are listed but not read.
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// How many changed files one map covers.
const MAX_CHANGED: usize = 200;
/// How many files in all the tree lists.
const MAX_TREE: usize = 400;
/// How many files that mention a changed file are read to see whether they import it.
const MAX_MENTIONS: usize = 3000;
/// How many files that import one changed file are kept.
const MAX_IMPORTERS: usize = 24;
/// How many boxes stand on the left of the centre in a picture.
const MAX_BEFORE: usize = 8;
/// How many boxes stand right after the centre.
const MAX_AFTER: usize = 12;
/// How many boxes one box of the first step may lead to, and how many the second step has in all.
const MAX_PER_BOX: usize = 4;
const MAX_SECOND: usize = 16;
/// How many definitions stand at the centre when a whole file is picked.
const MAX_MIDDLE: usize = 6;
/// How many files the map remembers between calls before it starts over.
const MAX_REMEMBERED: usize = 200_000;

// ----- what the interface gets -----

/// What a map can be centred on: a changed file, or one changed definition in it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Center {
    pub path: String,
    /// `None`: the whole file.
    pub symbol: Option<String>,
    /// What the head line shows after "Centered on".
    pub label: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeDef {
    pub name: String,
    /// A plain word: "function", "const", "class", "route" and so on.
    pub kind: &'static str,
    pub line: u32,
    /// Its last line.
    pub end: u32,
    pub changed: bool,
    /// The user wrote lines of it that are not committed yet.
    pub yours: bool,
    /// The tests that fail inside it, as their runner's output names its lines: places in
    /// [`CodeMap::failing`].
    pub failing: Vec<usize>,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeFile {
    pub path: String,
    pub changed: bool,
    /// The language as shown, or `None` when the map does not read this kind of
    /// file. Such a file is listed without details.
    pub language: Option<&'static str>,
    pub defs: Vec<TreeDef>,
    pub tests: usize,
    /// The task made the file: all of it is the task's.
    pub new: bool,
    /// How many lines the task added to it and took out of it, as git counts them. `None` when
    /// git does not count them; a new file git does not know yet has its lines counted.
    pub added: Option<u32>,
    pub removed: Option<u32>,
    /// The user wrote lines of it that are not committed yet.
    pub yours: bool,
    /// The tests that fail in it: a test of this file, or one whose runner names a line of it.
    pub failing: Vec<usize>,
    /// Failing tests of a file of tests that imports it, which name no line of it.
    pub covering: Vec<usize>,
}

/// A line in a file.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Place {
    pub path: String,
    pub line: u32,
}

/// A line of code as the file has it, for showing a call where it is made.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CodeLine {
    pub line: u32,
    pub text: String,
}

/// One box of a picture.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Node {
    pub id: String,
    pub label: String,
    /// "file", "function" (anything a project file defines), "package" (from
    /// outside the project) or "other" (a call the map cannot place).
    pub kind: &'static str,
    /// Where a click leads: the file and line of the thing itself, or, for a
    /// package or a call the map cannot place, the line that names it.
    pub path: Option<String>,
    pub line: Option<u32>,
    pub changed: bool,
    /// How many steps from the centre: negative is before it, 0 is the centre.
    pub layer: i32,
    /// A sentence for the tooltip and for screen readers.
    pub title: String,
    /// For something a file defines: its kind, as a plain word.
    pub def_kind: Option<&'static str>,
    /// The task made its file.
    pub new: bool,
    /// For a file: the lines git counts as added and taken out.
    pub added: Option<u32>,
    pub removed: Option<u32>,
    /// The user wrote lines of it that are not committed yet.
    pub yours: bool,
    /// The tests that fail in it (see [`TreeFile::failing`]).
    pub failing: Vec<usize>,
    /// For a file: failing tests of a file of tests that imports it.
    pub covering: Vec<usize>,
    /// Dependencies: what the file that imports takes from the other, by name.
    pub names: Vec<String>,
    /// Where it is tied to the box it is drawn beside: the line of the import, or of the call.
    pub via: Option<Place>,
    /// Calls: the lines around the call, as the file has them now.
    pub code: Vec<CodeLine>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct Edge {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
pub struct Graph {
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    /// How many boxes were left out to keep the picture readable.
    pub hidden: usize,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CodeMap {
    pub center: Option<Center>,
    /// Everything the centre can be moved to.
    pub centers: Vec<Center>,
    pub tree: Vec<TreeFile>,
    pub deps: Graph,
    pub calls: Graph,
    /// Plain sentences about what the map could not cover.
    pub notes: Vec<String>,
    /// The tests that fail in the task's checks. Files, definitions and boxes name them by place in this list.
    pub failing: Vec<Failing>,
    /// The packages from outside the project the changed files import, with what they take.
    pub packages: Vec<PackageUse>,
    /// Whether git can tell what is committed: without it nothing is marked as not committed.
    pub commits: bool,
}

/// A test that failed in one of the task's checks.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Failing {
    pub test: String,
    /// The first line its runner printed about what went wrong.
    pub message: String,
    /// Where it failed in its file of tests, or the first place of the project the runner named.
    pub path: String,
    pub line: u32,
    /// The check it failed in: its id and its title.
    pub check: String,
    pub check_title: String,
    /// Every place of the project the runner named for it, the stack included.
    #[serde(skip)]
    pub places: Vec<(String, u32)>,
}

/// A package from outside the project that changed files import.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct PackageUse {
    pub name: String,
    /// What they take from it, by name, in the order first met.
    pub names: Vec<String>,
    /// The changed files that import it.
    pub users: Vec<String>,
    /// The first line that imports it.
    pub via: Place,
}

/// What is known of a task beside what it changed: the facts that make the marks of a map.
#[derive(Debug, Default)]
pub struct Known {
    /// The lines not committed yet: what `git diff HEAD` shows, and all of each file git does
    /// not know. `None` without git, where nothing is committed.
    pub uncommitted: Option<Changed>,
    /// The lines the user wrote, by file, as the review marks hold them.
    pub yours: HashMap<String, Vec<(u32, u32)>>,
    /// How many lines git says each file gained and lost.
    pub counts: Option<Counts>,
    pub failing: Vec<Failing>,
}

impl Known {
    /// Whether the user wrote any of these lines of `path` and they are not committed yet.
    fn yours(&self, path: &str, from: u32, to: u32) -> bool {
        let Some(uncommitted) = self.uncommitted.as_ref().and_then(|all| all.get(path)) else { return false };
        self.yours.get(path).is_some_and(|runs| {
            runs.iter().any(|(first, last)| {
                let (start, end) = ((*first).max(from), (*last).min(to));
                start <= end && uncommitted.touch(start, end)
            })
        })
    }

    /// The failing tests that name a line of `path` from `from` to `to`.
    fn failing_in(&self, path: &str, from: u32, to: u32) -> Vec<usize> {
        let at = |test: &Failing| test.places.iter().any(|(file, line)| file == path && (from..=to).contains(line));
        self.failing.iter().enumerate().filter(|(_, test)| at(test)).map(|(index, _)| index).collect()
    }
}

/// What the map knows of a place a step of a flow names.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StepFacts {
    /// The path from the task's folder, or from the other project's, with forward slashes.
    pub path: String,
    /// It is a file of the task's folder.
    pub here: bool,
    /// The other open project it is a file of, by name.
    pub project: Option<String>,
    /// The definition the line is in: the innermost one.
    pub def: Option<TreeDef>,
    /// The task changed the line, or the definition it is in.
    pub changed: bool,
    pub new: bool,
    /// The user wrote lines of it that are not committed yet.
    pub yours: bool,
    /// The file was written after the flow was drawn.
    pub since: bool,
    /// Failing tests that name a line of it (of its definition, when it is in one).
    pub failing: Vec<usize>,
}

/// A file a file of tests covers that the task changed.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Tested {
    pub path: String,
    /// Where to open it: the first definition the task changed in it, else the first line it changed.
    pub line: u32,
    /// The definitions in it the task changed, as they are written in the file.
    pub names: Vec<String>,
    /// The task made the file (or it is not text): all of it is the task's.
    pub new: bool,
    /// How the test reaches it: 1 when the file of tests imports it, 2 through a file it imports.
    pub steps: u8,
    /// How many lines the task added to it and took out of it, as git counts them. `None` for a
    /// new file, and when what the task changed is not known from git.
    pub added: Option<u32>,
    pub removed: Option<u32>,
}

// ----- what the task changed -----

/// Which lines of a file the task changed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lines {
    /// The file is new, or not text: all of it counts.
    All,
    /// Stretches of lines, first and last, counted from 1 in the file as it is now.
    Some(Vec<(u32, u32)>),
}

impl Lines {
    fn touch(&self, from: u32, to: u32) -> bool {
        match self {
            Lines::All => true,
            Lines::Some(ranges) => ranges.iter().any(|(first, last)| *first <= to && *last >= from),
        }
    }
}

/// The files a task changed, by path from the task's folder.
pub type Changed = BTreeMap<String, Lines>;

fn git(root: &Path, args: &[&str]) -> Result<String> {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        // Paths as they are, not escaped.
        .args(["-c", "core.quotepath=off"])
        .args(args)
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        // The map only reads: it does not take the lock a `git status` may take to refresh the
        // index, which would make a commit of the user's at the same moment fail.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(Stdio::null())
        .output()
        .context("Could not run git. Is it installed?")?;
    if !output.status.success() {
        bail!("{}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

/// Reads which lines changed out of what `git diff -U0` printed. Deleted files are left out.
fn parse_patch(text: &str) -> Changed {
    let mut changed = Changed::new();
    let mut current: Option<String> = None;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            // "a/path b/path". The `+++` line below is the better source; this is for files without one.
            current = rest.split(" b/").last().map(str::to_string);
            if let Some(path) = &current {
                changed.insert(path.clone(), Lines::Some(vec![]));
            }
        } else if let Some(path) = line.strip_prefix("+++ b/") {
            let path = path.trim_end_matches('\t').to_string();
            if current.as_deref() != Some(&path) {
                if let Some(old) = current.take() {
                    let lines = changed.remove(&old).unwrap_or(Lines::Some(vec![]));
                    changed.insert(path.clone(), lines);
                }
                current = Some(path);
            }
        } else if line.starts_with("deleted file mode") {
            // A file that is gone has nothing to draw.
            if let Some(path) = current.take() {
                changed.remove(&path);
            }
        } else if line.starts_with("new file mode") || line.starts_with("Binary files ") {
            if let Some(path) = &current {
                changed.insert(path.clone(), Lines::All);
            }
        } else if let Some(rest) = line.strip_prefix("@@ ") {
            // "@@ -3,2 +3,4 @@": four lines from line 3 of the file as it is now.
            let Some(new) = rest.split(' ').find_map(|part| part.strip_prefix('+')) else { continue };
            let mut numbers = new.split(',');
            let start: u32 = numbers.next().and_then(|n| n.parse().ok()).unwrap_or(1);
            let count: u32 = numbers.next().and_then(|n| n.parse().ok()).unwrap_or(1);
            // Lines that were only taken out leave a mark on the line they stood after.
            let range = if count == 0 { (start.max(1), start.max(1)) } else { (start, start + count - 1) };
            if let Some(Lines::Some(ranges)) = current.as_ref().and_then(|path| changed.get_mut(path)) {
                ranges.push(range);
            }
        }
    }
    changed
}

/// How many lines a patch adds to each file and takes out of it, by path.
pub type Counts = BTreeMap<String, (u32, u32)>;

/// Counts the lines `git diff -U0` printed as added and as taken out, file by file.
fn count_patch(text: &str) -> Counts {
    let mut counts = Counts::new();
    let mut current: Option<String> = None;
    let mut in_hunk = false;
    for line in text.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            current = rest.split(" b/").last().map(str::to_string);
            in_hunk = false;
        } else if !in_hunk && let Some(path) = line.strip_prefix("+++ b/") {
            current = Some(path.trim_end_matches('\t').to_string());
        } else if line.starts_with("@@ ") {
            in_hunk = true;
        } else if in_hunk && let Some(path) = &current {
            let count = counts.entry(path.clone()).or_default();
            match line.as_bytes().first() {
                Some(b'+') => count.0 += 1,
                Some(b'-') => count.1 += 1,
                _ => {}
            }
        }
    }
    counts
}

/// Everything a task's branch changed since it left its base: its commits and
/// what is not committed, files git does not know yet included.
pub fn changed_in_git(root: &Path, remembered_base: Option<&str>) -> Result<Changed> {
    changed_and_counted(root, remembered_base).map(|(changed, _)| changed)
}

/// The same, with how many lines git says each file gained and lost.
fn changed_and_counted(root: &Path, remembered_base: Option<&str>) -> Result<(Changed, Counts)> {
    let base = gitops::resolve_base(root, remembered_base);
    let start = base
        .as_deref()
        .and_then(|base| git(root, &["merge-base", "HEAD", base]).ok())
        .map(|commit| commit.trim().to_string())
        .filter(|commit| !commit.is_empty())
        // Without a base only what is not committed is known to be the task's.
        .unwrap_or_else(|| "HEAD".to_string());
    let patch = git(root, &["diff", &start, "--no-color", "--no-ext-diff", "--no-renames", "-U0", "--"])?;
    let mut changed = parse_patch(&patch);
    let status = git(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])?;
    for entry in status.split('\0') {
        if let Some(path) = entry.strip_prefix("?? ") {
            changed.insert(path.to_string(), Lines::All);
        }
    }
    Ok((changed, count_patch(&patch)))
}

/// The lines of a working tree that are not committed: what differs from the last commit, and
/// all of every file git does not know yet.
fn uncommitted_in_git(root: &Path) -> Result<Changed> {
    let patch = git(root, &["diff", "HEAD", "--no-color", "--no-ext-diff", "--no-renames", "-U0", "--"])?;
    let mut changed = parse_patch(&patch);
    let status = git(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])?;
    for entry in status.split('\0') {
        if let Some(path) = entry.strip_prefix("?? ") {
            changed.insert(path.to_string(), Lines::All);
        }
    }
    Ok(changed)
}

impl Manager {
    /// What a task changed in a folder without git: the files and lines the review marks hold.
    fn changed_by_marks(&self, task_id: &str) -> Result<Changed> {
        let mut changed = Changed::new();
        for file in self.changed_files(task_id)? {
            if !file.exists {
                continue;
            }
            let lines = if file.existed {
                let runs = self.review_of(task_id, &file.path)?.runs;
                Lines::Some(runs.iter().map(|run| (run.from as u32, run.to as u32)).collect())
            } else {
                Lines::All
            };
            changed.insert(file.path, lines);
        }
        Ok(changed)
    }

    /// The map of a task. `wanted` is the centre the interface asks for:
    /// `{ "path": ..., "symbol": ... }`. Without it, or when it is no longer
    /// there, the map picks the first changed function.
    pub fn map_of(&self, task_id: &str, wanted: Option<&Value>) -> Result<Value> {
        let (root, changed, known) = self.task_known(task_id)?;
        let wanted = wanted.and_then(|value| {
            let path = value.get("path")?.as_str()?;
            Some((path, value.get("symbol").and_then(Value::as_str)))
        });
        Ok(json!(build_known(&root, &changed, wanted, &known)))
    }

    /// What a task changed, and what else is known of it that makes the marks of a map.
    fn task_known(&self, task_id: &str) -> Result<(PathBuf, Changed, Known)> {
        let (root, changed, counts) = self.task_changes_counted(task_id)?;
        let task = self.store().task(task_id)?;
        let uncommitted = match &task.branch {
            Some(_) if gitops::head_commit(&root).is_some() => uncommitted_in_git(&root).ok(),
            _ => None,
        };
        let mut yours = HashMap::new();
        for path in uncommitted.iter().flat_map(|all| all.keys()) {
            let Ok(review) = self.review_of(task_id, path) else { continue };
            let runs: Vec<(u32, u32)> = review
                .runs
                .iter()
                .filter(|run| run.who == crate::marks::Author::You)
                .map(|run| (run.from as u32, run.to as u32))
                .collect();
            if !runs.is_empty() {
                yours.insert(path.clone(), runs);
            }
        }
        let failing = self
            .failing_tests(task_id)
            .into_iter()
            .map(|(check, check_title, failed)| Failing {
                test: failed.problem.test.unwrap_or_default(),
                message: failed.problem.message,
                path: failed.problem.path,
                line: failed.problem.line as u32,
                check,
                check_title,
                places: failed.places.into_iter().map(|(path, line)| (path, line as u32)).collect(),
            })
            .collect();
        Ok((root, changed, Known { uncommitted, yours, counts, failing }))
    }

    /// What the map knows of the places the steps of a flow name (see [`StepFacts`]). `since` is
    /// when the flow was drawn, in milliseconds since 1970.
    pub fn map_steps(&self, task_id: &str, steps: &[(String, u32)], since: u64) -> Result<Value> {
        let (root, changed, known) = self.task_known(task_id)?;
        let task = self.store().task(task_id)?;
        let others: Vec<(String, PathBuf)> = self
            .store()
            .projects()?
            .into_iter()
            .filter(|project| project.id != task.project_id)
            .map(|project| (project.name, PathBuf::from(project.path)))
            .collect();
        let facts = steps_of(&root, &changed, &known, &others, steps, since);
        Ok(json!({ "steps": facts, "failing": known.failing }))
    }

    /// The folder of a task, what it changed there, and how many lines git says each file gained
    /// and lost (`None` without git to ask).
    pub(crate) fn task_changes_counted(&self, task_id: &str) -> Result<(PathBuf, Changed, Option<Counts>)> {
        let task = self.store().task(task_id)?;
        let root = PathBuf::from(&task.cwd);
        let (changed, counts) = match &task.branch {
            // Before the first commit git has nothing to compare with: the marks say what changed.
            Some(_) if gitops::head_commit(&root).is_some() => {
                let (changed, counts) = changed_and_counted(&root, task.base_branch.as_deref())?;
                (changed, Some(counts))
            }
            _ => (self.changed_by_marks(task_id)?, None),
        };
        Ok((root, changed, counts))
    }

    /// The files a file of tests of a task covers that the task changed (see [`tested_by`]), each
    /// with how many lines the task added to it and took out, as git counts them.
    pub fn tested_of(&self, task_id: &str, test: &str) -> Result<Value> {
        let (root, changed, counts) = self.task_changes_counted(task_id)?;
        let mut files = tested_by(&root, &changed, test);
        for file in files.iter_mut().filter(|file| !file.new) {
            if let Some((added, removed)) = counts.as_ref().and_then(|counts| counts.get(&file.path)) {
                (file.added, file.removed) = (Some(*added), Some(*removed));
            }
        }
        Ok(json!({ "files": files }))
    }
}

// ----- reading files, and remembering what was read -----

enum Remembered {
    /// The file was read. `None`: it cannot be read as text.
    Read(Option<Arc<Facts>>),
    /// The file was searched and does not mention the names with this fingerprint.
    Silent(u64),
}

struct Entry {
    modified: Option<SystemTime>,
    size: u64,
    what: Remembered,
}

/// What is known about files, by full path, for as long as a file's time and
/// size stay the same. Shared by all tasks: a file reads the same for each.
static MEMORY: LazyLock<Mutex<HashMap<PathBuf, Entry>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn memory() -> std::sync::MutexGuard<'static, HashMap<PathBuf, Entry>> {
    // A panic elsewhere while holding the lock does not make the entries wrong.
    let mut memory = MEMORY.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if memory.len() > MAX_REMEMBERED {
        memory.clear();
    }
    memory
}

fn read_text(full: &Path, size: u64) -> Option<String> {
    if size > MAX_FILE_BYTES {
        return None;
    }
    String::from_utf8(std::fs::read(full).ok()?).ok()
}

/// What a file defines, imports and uses. `None` when the map does not read
/// its language, or the file is missing, too large or not text.
fn facts_of(root: &Path, path: &str) -> Option<Arc<Facts>> {
    Lang::of(path)?;
    let full = root.join(path);
    let meta = std::fs::metadata(&full).ok().filter(|meta| meta.is_file())?;
    let (modified, size) = (meta.modified().ok(), meta.len());
    if let Some(entry) = memory().get(&full)
        && entry.modified == modified
        && entry.size == size
        && let Remembered::Read(facts) = &entry.what
    {
        return facts.clone();
    }
    let facts = read_text(&full, size).and_then(|text| scan::scan(path, &text)).map(Arc::new);
    memory().insert(full, Entry { modified, size, what: Remembered::Read(facts.clone()) });
    facts
}

/// The names of the changed files, as other files would write them in an import.
#[derive(Debug, Default)]
struct Needles {
    by_lang: HashMap<Lang, Vec<String>>,
    fingerprint: u64,
}

impl Needles {
    fn add(&mut self, lang: Lang, needle: String) {
        let list = self.by_lang.entry(lang).or_default();
        if !list.contains(&needle) {
            list.push(needle);
        }
    }

    fn seal(&mut self) {
        let mut all: Vec<(u8, &String)> =
            self.by_lang.iter().flat_map(|(lang, list)| list.iter().map(|needle| (*lang as u8, needle))).collect();
        all.sort();
        let mut hasher = DefaultHasher::new();
        all.hash(&mut hasher);
        self.fingerprint = hasher.finish();
    }
}

/// Whether `text` names one of `needles` the way an import would: right after
/// a slash or a quote in JavaScript, after a dot or a space in Python, and so
/// on. A cheap test that spares most files a full reading.
fn mentions(text: &str, lang: Lang, needles: &[String]) -> bool {
    let bytes = text.as_bytes();
    needles.iter().any(|needle| {
        text.match_indices(needle.as_str()).any(|(at, _)| {
            let before = if at == 0 { b'\n' } else { bytes[at - 1] };
            let after = bytes.get(at + needle.len()).copied().unwrap_or(b'\n');
            let starts = match lang {
                Lang::Js => matches!(before, b'/' | b'\'' | b'"' | b'`'),
                Lang::Python => matches!(before, b' ' | b'.' | b',' | b'(' | b'\t' | b'\n'),
                Lang::Rust => matches!(before, b':' | b' ' | b'{' | b',' | b'(' | b'\t' | b'\n'),
                Lang::Go => before == b'"',
            };
            starts && !(after.is_ascii_alphanumeric() || after == b'_')
        })
    })
}

/// The same question asked of a file that was read before: do its imports name one of `needles`?
fn imports_mention(facts: &Facts, needles: &[String]) -> bool {
    facts.imports.iter().any(|import| {
        needles.iter().any(|needle| {
            import.spec.contains(needle.as_str())
                || import.bindings.iter().any(|b| b.local == *needle || b.item.as_deref() == Some(needle.as_str()))
        })
    })
}

/// Whether the file at `full` is worth a closer look as an importer. Reads it
/// only when its time or size changed since the last look.
fn may_import(full: &Path, path: &str, meta: &std::fs::Metadata, lang: Lang, needles: &Needles) -> bool {
    let Some(list) = needles.by_lang.get(&lang) else { return false };
    let (modified, size) = (meta.modified().ok(), meta.len());
    if let Some(entry) = memory().get(full)
        && entry.modified == modified
        && entry.size == size
    {
        match &entry.what {
            Remembered::Read(Some(facts)) => return imports_mention(facts, list),
            Remembered::Read(None) => return false,
            Remembered::Silent(fingerprint) if *fingerprint == needles.fingerprint => return false,
            Remembered::Silent(_) => {}
        }
    }
    let Some(text) = read_text(full, size) else {
        memory().insert(full.to_path_buf(), Entry { modified, size, what: Remembered::Read(None) });
        return false;
    };
    if !mentions(&text, lang, list) {
        let what = Remembered::Silent(needles.fingerprint);
        memory().insert(full.to_path_buf(), Entry { modified, size, what });
        return false;
    }
    let facts = scan::scan(path, &text).map(Arc::new);
    let found = facts.as_ref().is_some_and(|facts| imports_mention(facts, list));
    memory().insert(full.to_path_buf(), Entry { modified, size, what: Remembered::Read(facts) });
    found
}

fn relative(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// Walks the project the way git sees it and returns the files that may
/// import one of the changed files. The flag says the walk stopped early.
fn files_that_mention(root: &Path, needles: &Needles) -> (Vec<String>, bool) {
    let found = Mutex::new(Vec::new());
    let count = AtomicUsize::new(0);
    let mut builder = WalkBuilder::new(root);
    builder
        .hidden(false)
        .filter_entry(|entry| entry.file_name() != ".git")
        .git_ignore(true)
        .git_exclude(true)
        .require_git(false);
    builder.build_parallel().run(|| {
        Box::new(|entry| {
            if count.load(Ordering::Relaxed) >= MAX_MENTIONS {
                return WalkState::Quit;
            }
            let Ok(entry) = entry else { return WalkState::Continue };
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                return WalkState::Continue;
            }
            // The ending decides first: most files of a project are not code of the changed languages.
            let name = entry.file_name().to_string_lossy();
            let Some((lang, _)) = Lang::of(&name) else { return WalkState::Continue };
            if !needles.by_lang.contains_key(&lang) {
                return WalkState::Continue;
            }
            let Ok(meta) = entry.metadata() else { return WalkState::Continue };
            let path = relative(root, entry.path());
            if may_import(entry.path(), &path, &meta, lang, needles) {
                found.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(path);
                count.fetch_add(1, Ordering::Relaxed);
            }
            WalkState::Continue
        })
    });
    let stopped = count.load(Ordering::Relaxed) >= MAX_MENTIONS;
    let mut list = found.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner());
    list.sort();
    (list, stopped)
}

// ----- what names mean -----

/// Where a name a file uses comes from.
#[derive(Debug, Clone)]
enum Bound {
    /// A whole file of the project: a module, a namespace.
    Module(String),
    /// One name of a file of the project.
    Item(String, String),
    /// A folder of the project that is one Go package.
    Folder(String),
    Package(String),
    Builtin,
}

/// Something a file needs in order to work.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
enum Need {
    File(String),
    Package(String),
    /// An import the map cannot place, as written.
    Other(String),
}

/// What a file brings in: the names, and the files and packages behind them with the line that asks for each.
#[derive(Debug, Default)]
struct Scope {
    names: HashMap<String, Bound>,
    needs: Vec<(Need, u32)>,
    /// What the file takes from each thing it needs, by name, in the order they are written.
    took: HashMap<Need, Vec<String>>,
}

impl Scope {
    fn need(&mut self, need: Need, line: u32) {
        if !self.needs.iter().any(|(known, _)| *known == need) {
            self.needs.push((need, line));
        }
    }

    fn take(&mut self, need: Need, name: &str) {
        let names = self.took.entry(need).or_default();
        if !name.is_empty() && !names.iter().any(|known| known == name) {
            names.push(name.to_string());
        }
    }

    /// What the file takes from `need`, by name.
    fn took(&self, need: &Need) -> Vec<String> {
        self.took.get(need).cloned().unwrap_or_default()
    }

    /// The line that asks for `need`.
    fn line_of(&self, need: &Need) -> Option<u32> {
        self.needs.iter().find(|(known, _)| known == need).map(|(_, line)| *line)
    }

    fn needs_file(&self, path: &str) -> bool {
        self.needs.iter().any(|(need, _)| matches!(need, Need::File(file) if file == path))
    }
}

/// What a name used in a file turned out to be.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Meaning {
    /// Something a file of the project defines.
    Def {
        path: String,
        name: String,
    },
    /// A file of the project, when the name in it was not found.
    File(String),
    Package(String),
    /// A part of the language.
    Builtin,
    Unknown,
}

fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn builtin(lang: Lang, name: &str) -> bool {
    match lang {
        Lang::Js => js::builtin(name),
        Lang::Rust => rust::builtin(name),
        Lang::Python => python::builtin(name),
        Lang::Go => go::builtin(name),
    }
}

/// The name of a changed file as a file that imports it would write it.
fn needle_of(resolver: &mut Resolver, lang: Lang, path: &str) -> Option<String> {
    let name = base_name(path);
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    let folder = base_name(folder_of(path));
    let needle = match lang {
        // `index.ts` is imported by the name of its folder; `x.d.ts` describes `x`.
        Lang::Js if stem == "index" => folder,
        Lang::Js => stem.strip_suffix(".d").unwrap_or(stem),
        Lang::Python if stem == "__init__" => folder,
        Lang::Rust if stem == "mod" => folder,
        // The first file of a crate is named by every path in it; a search for that would find everything.
        Lang::Rust if matches!(stem, "lib" | "main") => "",
        Lang::Python | Lang::Rust => stem,
        Lang::Go => return resolver.go_import_path(folder_of(path)),
    };
    (!needle.is_empty()).then(|| needle.to_string())
}

/// The files that import each changed file.
type Importers = BTreeMap<String, Vec<String>>;

/// A box for something a definition uses and, when the project defines it, where: its file and itself.
type Used = (Node, Option<(String, Def)>);

/// One project while one map is made: reads files once and remembers what names mean.
struct Project<'a> {
    root: &'a Path,
    resolver: Resolver<'a>,
    facts: HashMap<String, Option<Arc<Facts>>>,
    scopes: HashMap<String, Arc<Scope>>,
    go_folders: HashMap<String, Arc<Vec<String>>>,
    /// The lines of files whose code is shown, read once per map.
    texts: HashMap<String, Option<Arc<Vec<String>>>>,
}

/// How many lines around a call are shown: one before it, the call, and two after.
const CODE_BEFORE: u32 = 1;
const CODE_AFTER: u32 = 2;
/// A line of code longer than this is cut.
const CODE_WIDTH: usize = 160;

impl<'a> Project<'a> {
    fn new(root: &'a Path) -> Self {
        Self {
            root,
            resolver: Resolver::new(root),
            facts: HashMap::new(),
            scopes: HashMap::new(),
            go_folders: HashMap::new(),
            texts: HashMap::new(),
        }
    }

    /// The lines of a file as it is now. `None` when it cannot be read as text.
    fn lines(&mut self, path: &str) -> Option<Arc<Vec<String>>> {
        if let Some(known) = self.texts.get(path) {
            return known.clone();
        }
        let full = self.root.join(path);
        let text =
            std::fs::metadata(&full).ok().filter(|meta| meta.is_file()).and_then(|meta| read_text(&full, meta.len()));
        let lines = text.map(|text| Arc::new(text.lines().map(str::to_string).collect::<Vec<_>>()));
        self.texts.insert(path.to_string(), lines.clone());
        lines
    }

    /// The lines around `line` of a file, as written there, with the indent they share taken off.
    fn code_around(&mut self, path: &str, line: u32) -> Vec<CodeLine> {
        let Some(lines) = self.lines(path) else { return vec![] };
        let last = lines.len() as u32;
        if line == 0 || line > last {
            return vec![];
        }
        let (from, to) = (line.saturating_sub(CODE_BEFORE).max(1), (line + CODE_AFTER).min(last));
        let picked: Vec<(u32, &str)> = (from..=to).map(|at| (at, lines[at as usize - 1].trim_end())).collect();
        let indent = |text: &str| text.len() - text.trim_start().len();
        let shared =
            picked.iter().filter(|(_, text)| !text.trim().is_empty()).map(|(_, text)| indent(text)).min().unwrap_or(0);
        picked
            .into_iter()
            .map(|(at, text)| {
                let text = text.get(shared..).unwrap_or(text.trim_start());
                let cut: String = text.chars().take(CODE_WIDTH).collect();
                CodeLine { line: at, text: if cut.len() < text.len() { format!("{cut}…") } else { cut } }
            })
            .collect()
    }

    fn facts(&mut self, path: &str) -> Option<Arc<Facts>> {
        if let Some(known) = self.facts.get(path) {
            return known.clone();
        }
        let found = facts_of(self.root, path);
        self.facts.insert(path.to_string(), found.clone());
        found
    }

    /// The Go files of one folder: together they are one package.
    fn go_files(&mut self, folder: &str) -> Arc<Vec<String>> {
        if let Some(known) = self.go_folders.get(folder) {
            return known.clone();
        }
        let mut files: Vec<String> = std::fs::read_dir(self.root.join(folder))
            .into_iter()
            .flatten()
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".go"))
            .map(|name| if folder.is_empty() { name } else { format!("{folder}/{name}") })
            .collect();
        files.sort();
        let files = Arc::new(files);
        self.go_folders.insert(folder.to_string(), files.clone());
        files
    }

    /// The file of a Go package that defines `name`, other than `except`.
    fn go_definer(&mut self, folder: &str, name: &str, except: Option<&str>) -> Option<String> {
        let files = self.go_files(folder);
        files
            .iter()
            .filter(|file| Some(file.as_str()) != except)
            .find(|file| self.facts(file).is_some_and(|facts| facts.def(name).is_some()))
            .cloned()
    }

    /// Notes what one import leads to: the name it brings in, and the file or package it needs.
    fn bind(
        scope: &mut Scope,
        own: &str,
        lang: Lang,
        target: Target,
        binding: Option<&Binding>,
        spec: &str,
        line: u32,
    ) {
        // The name a binding takes, as the other file calls it. A default or a whole module: as it is called here.
        let taken = |item: Option<&str>| match (binding, item) {
            (_, Some(item)) if item != "default" && item != "*" => item.to_string(),
            (Some(binding), _) => binding.local.clone(),
            (None, _) => String::new(),
        };
        let bound = match target {
            Target::File { path, item } => {
                // JavaScript says which name it wants in the import itself; the others say it in the path.
                let wanted = if lang == Lang::Js { binding.and_then(|b| b.item.clone()) } else { item };
                if path != own {
                    scope.need(Need::File(path.clone()), line);
                    scope.take(Need::File(path.clone()), &taken(wanted.as_deref()));
                }
                match wanted {
                    Some(item) => Bound::Item(path, item),
                    None => Bound::Module(path),
                }
            }
            Target::Folder(folder) => Bound::Folder(folder),
            Target::Package(name) => {
                scope.need(Need::Package(name.clone()), line);
                scope.take(Need::Package(name.clone()), &taken(binding.and_then(|b| b.item.as_deref())));
                Bound::Package(name)
            }
            Target::Builtin => Bound::Builtin,
            Target::Unknown => {
                scope.need(Need::Other(spec.to_string()), line);
                return;
            }
        };
        if let Some(binding) = binding {
            scope.names.insert(binding.local.clone(), bound);
        }
    }

    /// What a file brings in. Worked out once per file and map.
    fn scope(&mut self, path: &str) -> Arc<Scope> {
        if let Some(known) = self.scopes.get(path) {
            return known.clone();
        }
        let mut scope = Scope::default();
        if let (Some((lang, _)), Some(facts)) = (Lang::of(path), self.facts(path)) {
            // Go: which line imports each package folder, for the files found in it later.
            let mut folder_lines: HashMap<String, u32> = HashMap::new();
            for import in &facts.imports {
                if lang == Lang::Rust {
                    // `use Kind::*` after `enum Kind` or `use ...::Kind` names something already here.
                    let first = import.spec.split("::").next().unwrap_or_default();
                    if facts.def(first).is_some() || scope.names.contains_key(first) {
                        continue;
                    }
                }
                if lang == Lang::Python && import.bindings.iter().any(|binding| binding.item.is_some()) {
                    // `from app import users`: each name may be a module with a file of its own.
                    for binding in &import.bindings {
                        let target = self.resolver.python(path, &import.spec, binding.item.as_deref());
                        Self::bind(&mut scope, path, lang, target, Some(binding), &import.spec, import.line);
                    }
                    continue;
                }
                let target = self.resolver.resolve(lang, path, &import.spec);
                if let Target::Folder(folder) = &target {
                    folder_lines.entry(folder.clone()).or_insert(import.line);
                }
                if import.bindings.is_empty() {
                    Self::bind(&mut scope, path, lang, target, None, &import.spec, import.line);
                } else {
                    for binding in &import.bindings {
                        Self::bind(&mut scope, path, lang, target.clone(), Some(binding), &import.spec, import.line);
                    }
                }
            }
            if lang == Lang::Go {
                self.go_needs(path, &facts, &folder_lines, &mut scope);
            }
        }
        let scope = Arc::new(scope);
        self.scopes.insert(path.to_string(), scope.clone());
        scope
    }

    /// Go imports packages, not files, and files of one package see each other
    /// without any import. So a Go file needs the files that define the names it uses.
    fn go_needs(&mut self, path: &str, facts: &Facts, folder_lines: &HashMap<String, u32>, scope: &mut Scope) {
        let own_folder = folder_of(path).to_string();
        for used in facts.defs.iter().flat_map(|def| &def.uses).chain(&facts.loose) {
            let mut parts = used.chain.split('.');
            let (Some(first), second) = (parts.next(), parts.next()) else { continue };
            if first.is_empty() {
                continue;
            }
            let found = match scope.names.get(first).cloned() {
                Some(Bound::Folder(folder)) => {
                    let line = folder_lines.get(&folder).copied().unwrap_or(used.line);
                    second.and_then(|name| Some((self.go_definer(&folder, name, None)?, line, name)))
                }
                Some(_) => None,
                // A name of the package wins over a name of the language: a package may have its own `max`.
                None if facts.def(first).is_none() => {
                    self.go_definer(&own_folder, first, Some(path)).map(|file| (file, used.line, first))
                }
                None => None,
            };
            if let Some((file, line, name)) = found {
                scope.need(Need::File(file.clone()), line);
                scope.take(Need::File(file), name);
            }
        }
    }

    /// What `name` means inside `file`. `more` is what follows it in a chain: `name.more`.
    fn inside(&mut self, file: &str, name: Option<&str>, more: &[&str]) -> Meaning {
        let Some(facts) = self.facts(file) else { return Meaning::File(file.to_string()) };
        let def = |name: String| facts.def(&name).map(|_| Meaning::Def { path: file.to_string(), name });
        let (name, more) = match (name, more.split_first()) {
            (Some(name), _) => (name, more),
            // A whole module: the first word after it is the name looked for.
            (None, Some((first, rest))) => (*first, rest),
            (None, None) => return Meaning::File(file.to_string()),
        };
        // `Type.method` and `Type::method` first, then the thing itself.
        if let Some(next) = more.first()
            && let Some(found) = def(format!("{name}::{next}")).or_else(|| def(format!("{name}.{next}")))
        {
            return found;
        }
        if let Some(found) = def(name.to_string()) {
            return found;
        }
        // `Manager::new` given whole: the type, when the function is not found.
        if let Some((head, _)) = name.split_once("::")
            && let Some(found) = def(head.to_string())
        {
            return found;
        }
        Meaning::File(file.to_string())
    }

    fn through(&mut self, bound: &Bound, more: &[&str]) -> Meaning {
        match bound {
            Bound::Module(file) => self.inside(file, None, more),
            Bound::Item(file, item) => self.inside(file, Some(item), more),
            Bound::Folder(folder) => match more.split_first() {
                Some((name, rest)) => match self.go_definer(folder, name, None) {
                    Some(file) => self.inside(&file, Some(name), rest),
                    None => Meaning::Unknown,
                },
                None => Meaning::Unknown,
            },
            Bound::Package(name) => Meaning::Package(name.clone()),
            Bound::Builtin => Meaning::Builtin,
        }
    }

    /// What a name used in `path` means. `owner` is the type whose method uses it, for `this` and `self`.
    fn meaning(&mut self, path: &str, owner: Option<&str>, chain: &str) -> Meaning {
        let (Some((lang, _)), Some(facts)) = (Lang::of(path), self.facts(path)) else { return Meaning::Unknown };
        // A method called on the result of something else: there is no name to look up.
        if chain.starts_with('.') {
            return Meaning::Unknown;
        }
        let parts: Vec<&str> = chain.split("::").flat_map(|part| part.split('.')).collect();
        let first = parts[0];
        if matches!(first, "this" | "self" | "Self" | "cls") {
            if let (Some(owner), Some(method)) = (owner, parts.get(1)) {
                for name in [format!("{owner}::{method}"), format!("{owner}.{method}")] {
                    if facts.def(&name).is_some() {
                        return Meaning::Def { path: path.to_string(), name };
                    }
                }
            }
            return Meaning::Unknown;
        }
        if lang == Lang::Rust && matches!(first, "crate" | "super") {
            // A path written in full. A method called on what it names is not part of the path.
            let spec = chain.split('.').next().unwrap_or(chain);
            return match self.resolver.resolve(Lang::Rust, path, spec) {
                Target::File { path: file, item } => self.inside(&file, item.as_deref(), &[]),
                Target::Package(name) => Meaning::Package(name),
                Target::Builtin => Meaning::Builtin,
                _ => Meaning::Unknown,
            };
        }
        // Something this file defines itself.
        if facts.def(first).is_some() {
            return self.inside(path, Some(first), &parts[1..]);
        }
        // Something it imports. Python's `import a.b.c` makes the dotted name itself usable.
        let scope = self.scope(path);
        for take in (1..=parts.len()).rev() {
            if let Some(bound) = scope.names.get(&parts[..take].join(".")) {
                return self.through(&bound.clone(), &parts[take..]);
            }
        }
        if lang == Lang::Go
            && let Some(file) = self.go_definer(folder_of(path), first, Some(path))
        {
            return self.inside(&file, Some(first), &parts[1..]);
        }
        if builtin(lang, first) { Meaning::Builtin } else { Meaning::Unknown }
    }

    /// Finds the files that import each of `targets`. Only files of the same
    /// languages are looked at, and only those that mention a target by name are read.
    fn importers(&mut self, targets: &[String], notes: &mut Vec<String>) -> Importers {
        let mut needles = Needles::default();
        let mut go_folders = BTreeSet::new();
        for path in targets {
            let Some((lang, _)) = Lang::of(path) else { continue };
            if let Some(needle) = needle_of(&mut self.resolver, lang, path) {
                needles.add(lang, needle);
            }
            if lang == Lang::Go {
                go_folders.insert(folder_of(path).to_string());
            }
        }
        needles.seal();
        let mut found = Importers::new();
        if needles.by_lang.is_empty() && go_folders.is_empty() {
            return found;
        }
        let (mut candidates, stopped) =
            if needles.by_lang.is_empty() { (vec![], false) } else { files_that_mention(self.root, &needles) };
        if stopped {
            notes.push(format!(
                "Very many files mention the changed files. Only the first {MAX_MENTIONS} were read, so some files that use them may be missing."
            ));
        }
        // Files of the same Go package use each other without an import.
        for folder in go_folders {
            candidates.extend(self.go_files(&folder).iter().cloned());
        }
        candidates.sort();
        candidates.dedup();
        for candidate in candidates {
            let scope = self.scope(&candidate);
            for target in targets {
                if *target != candidate && scope.needs_file(target) {
                    found.entry(target.clone()).or_default().push(candidate.clone());
                }
            }
        }
        found
    }

    fn tree_file(&mut self, path: &str, changed: &Changed) -> TreeFile {
        let lines = changed.get(path);
        let facts = self.facts(path);
        let defs = facts.iter().flat_map(|facts| &facts.defs).map(|def| TreeDef {
            name: def.name.clone(),
            kind: def.kind,
            line: def.line,
            end: def.end,
            changed: lines.is_some_and(|lines| lines.touch(def.line, def.end)),
            ..TreeDef::default()
        });
        TreeFile {
            path: path.to_string(),
            changed: lines.is_some(),
            // A file that could not be read is listed like one in a language the map does not know.
            language: facts.as_ref().and_then(|_| Lang::of(path)).map(|(_, name)| name),
            defs: defs.collect(),
            tests: facts.as_ref().map_or(0, |facts| facts.tests),
            ..TreeFile::default()
        }
    }

    // ----- the marks -----

    /// For each file a failing test's file of tests imports, those tests, by place in `known.failing`.
    fn covered(&mut self, known: &Known) -> HashMap<String, Vec<usize>> {
        let mut covered: HashMap<String, Vec<usize>> = HashMap::new();
        for (index, test) in known.failing.iter().enumerate() {
            let scope = self.scope(&test.path);
            for (need, _) in &scope.needs {
                if let Need::File(file) = need {
                    covered.entry(file.clone()).or_default().push(index);
                }
            }
        }
        covered
    }

    /// How many lines a file gained and lost: as git counts them, or, for a new file git does
    /// not know yet, all of its lines.
    fn counted(&mut self, path: &str, changed: &Changed, known: &Known) -> (Option<u32>, Option<u32>) {
        if let Some((added, removed)) = known.counts.as_ref().and_then(|counts| counts.get(path)) {
            return (Some(*added), Some(*removed));
        }
        if matches!(changed.get(path), Some(Lines::All))
            && let Some(lines) = self.lines(path)
        {
            return (Some(lines.len() as u32), Some(0));
        }
        (None, None)
    }

    /// Puts on each file, definition and box what is known of it beside the change.
    fn mark(&mut self, map: &mut CodeMap, changed: &Changed, known: &Known) {
        let covered = self.covered(known);
        let covering = |path: &str, failing: &[usize]| -> Vec<usize> {
            let list = covered.get(path).map(Vec::as_slice).unwrap_or_default();
            list.iter().copied().filter(|index| !failing.contains(index)).collect()
        };
        for file in &mut map.tree {
            let path = file.path.clone();
            file.new = matches!(changed.get(&path), Some(Lines::All));
            (file.added, file.removed) = if file.changed { self.counted(&path, changed, known) } else { (None, None) };
            file.yours = known.yours(&path, 1, u32::MAX);
            file.failing = known.failing_in(&path, 1, u32::MAX);
            file.covering = covering(&path, &file.failing);
            for def in &mut file.defs {
                def.yours = known.yours(&path, def.line, def.end);
                def.failing = known.failing_in(&path, def.line, def.end);
            }
        }
        for graph in [&mut map.deps, &mut map.calls] {
            for node in &mut graph.nodes {
                let Some(path) = node.path.clone() else { continue };
                match node.kind {
                    "file" => {
                        node.new = matches!(changed.get(&path), Some(Lines::All));
                        (node.added, node.removed) =
                            if node.changed { self.counted(&path, changed, known) } else { (None, None) };
                        node.yours = known.yours(&path, 1, u32::MAX);
                        node.failing = known.failing_in(&path, 1, u32::MAX);
                        node.covering = covering(&path, &node.failing);
                    }
                    "function" => {
                        let name = node.id.rsplit_once('#').map(|(_, name)| name.to_string()).unwrap_or_default();
                        let Some(def) = self.facts(&path).and_then(|facts| facts.def(&name).cloned()) else { continue };
                        node.new = matches!(changed.get(&path), Some(Lines::All));
                        node.yours = known.yours(&path, def.line, def.end);
                        node.failing = known.failing_in(&path, def.line, def.end);
                    }
                    _ => {}
                }
            }
        }
    }

    /// The packages the changed files import, each with what they take from it and who.
    fn packages(&mut self, files: &[String]) -> Vec<PackageUse> {
        let mut found: Vec<PackageUse> = Vec::new();
        for path in files {
            let scope = self.scope(path);
            for (need, line) in &scope.needs {
                let Need::Package(name) = need else { continue };
                let index = match found.iter().position(|known| known.name == *name) {
                    Some(index) => index,
                    None => {
                        found.push(PackageUse {
                            name: name.clone(),
                            names: vec![],
                            users: vec![],
                            via: Place { path: path.clone(), line: *line },
                        });
                        found.len() - 1
                    }
                };
                let entry = &mut found[index];
                for taken in scope.took(need) {
                    if !entry.names.contains(&taken) {
                        entry.names.push(taken);
                    }
                }
                if !entry.users.contains(path) {
                    entry.users.push(path.clone());
                }
            }
        }
        found
    }

    /// Everything the centre can be: each changed file the map can read, and each definition changed in it.
    /// Also says which of them the map starts on.
    fn centers(&mut self, files: &[String], changed: &Changed) -> (Vec<Center>, Option<usize>) {
        let mut centers = Vec::new();
        // The best start: a changed function outside the tests. Then any changed definition, then a file.
        let (mut function, mut definition) = (None, None);
        for path in files {
            let (Some(facts), Some(lines)) = (self.facts(path), changed.get(path)) else { continue };
            centers.push(Center { path: path.clone(), symbol: None, label: base_name(path).to_string(), line: 1 });
            for def in facts.defs.iter().filter(|def| lines.touch(def.line, def.end)) {
                let holds_others = matches!(def.kind, "class" | "struct" | "enum" | "trait" | "interface" | "type");
                if function.is_none() && !holds_others && facts.tests == 0 {
                    function = Some(centers.len());
                }
                definition.get_or_insert(centers.len());
                centers.push(Center {
                    path: path.clone(),
                    symbol: Some(def.name.clone()),
                    label: def.name.clone(),
                    line: def.line,
                });
            }
        }
        let start = function.or(definition).or(if centers.is_empty() { None } else { Some(0) });
        (centers, start)
    }

    // ----- the two pictures -----

    fn file_node(&self, path: &str, layer: i32, changed: &Changed) -> Node {
        Node {
            id: format!("file:{path}"),
            label: base_name(path).to_string(),
            kind: "file",
            path: Some(path.to_string()),
            line: None,
            changed: changed.contains_key(path),
            layer,
            title: path.to_string(),
            ..Node::default()
        }
    }

    /// The box for something `from` needs. `line` is where `from` asks for it.
    fn need_node(&self, need: &Need, layer: i32, from: &str, line: u32, changed: &Changed) -> Node {
        let mut node = match need {
            Need::File(path) => self.file_node(path, layer, changed),
            Need::Package(name) => Node {
                id: format!("package:{name}"),
                label: name.clone(),
                kind: "package",
                path: Some(from.to_string()),
                line: Some(line),
                changed: false,
                layer,
                title: format!(
                    "{name}, a package from outside the project. {} imports it on line {line}.",
                    base_name(from)
                ),
                ..Node::default()
            },
            Need::Other(spec) => Node {
                id: format!("other:{spec}"),
                label: spec.clone(),
                kind: "other",
                path: Some(from.to_string()),
                line: Some(line),
                changed: false,
                layer,
                title: format!("{} imports this on line {line}. The map cannot tell where it leads.", base_name(from)),
                ..Node::default()
            },
        };
        node.via = Some(Place { path: from.to_string(), line });
        node
    }

    /// What the centre's file needs, two steps out, and which files need it.
    fn dependencies(&mut self, center: &Center, changed: &Changed, importers: &Importers) -> Graph {
        let mut graph = Graph::default();
        let file = center.path.as_str();
        let middle = graph.add(self.file_node(file, 0, changed));

        let users = importers.get(file).map(Vec::as_slice).unwrap_or_default();
        let wanted = Need::File(file.to_string());
        for user in users.iter().take(MAX_BEFORE) {
            let mut node = self.file_node(user, -1, changed);
            // What the file that imports the centre takes from it, and the line it does so on.
            let scope = self.scope(user);
            node.names = scope.took(&wanted);
            node.via = scope.line_of(&wanted).map(|line| Place { path: user.clone(), line });
            let id = graph.add(node);
            graph.edge(&id, &middle);
        }
        graph.hidden += users.len().saturating_sub(MAX_BEFORE);

        let scope = self.scope(file);
        let mut first_step = Vec::new();
        for (need, line) in scope.needs.iter().take(MAX_AFTER) {
            let mut node = self.need_node(need, 1, file, *line, changed);
            node.names = scope.took(need);
            let id = graph.add(node);
            graph.edge(&middle, &id);
            if let Need::File(path) = need {
                first_step.push((path.clone(), id));
            }
        }
        graph.hidden += scope.needs.len().saturating_sub(MAX_AFTER);

        let mut room = MAX_SECOND;
        for (parent, parent_id) in first_step {
            let scope = self.scope(&parent);
            let mut shown = 0;
            for (need, line) in &scope.needs {
                let mut node = self.need_node(need, 2, &parent, *line, changed);
                node.names = scope.took(need);
                match graph.layer_of(&node.id) {
                    // Two files of the first step may need the same thing.
                    Some(2) => graph.edge(&parent_id, &node.id),
                    // Already nearer the centre: an arrow back would cross the picture and say little.
                    Some(_) => {}
                    None if shown == MAX_PER_BOX || room == 0 => graph.hidden += 1,
                    None => {
                        let id = graph.add(node);
                        graph.edge(&parent_id, &id);
                        shown += 1;
                        room -= 1;
                    }
                }
            }
        }
        graph.tell_files_apart();
        graph
    }

    fn def_node(&self, path: &str, def: &Def, layer: i32, line: Option<u32>, changed: &Changed) -> Node {
        Node {
            id: format!("def:{path}#{}", def.name),
            // A function is shown as a call; a constant, a class or a route by its name alone.
            label: if def.is_callable() { format!("{}()", def.name) } else { def.name.clone() },
            kind: "function",
            path: Some(path.to_string()),
            line: Some(line.unwrap_or(def.line)),
            changed: changed.get(path).is_some_and(|lines| lines.touch(def.line, def.end)),
            layer,
            title: format!("{} {} in {path}, line {}", def.kind, def.name, def.line),
            def_kind: Some(def.kind),
            ..Node::default()
        }
    }

    /// What one definition uses, as boxes one step after it: first what the
    /// project defines, then packages, then calls the map cannot place.
    fn used_by(&mut self, path: &str, def: &Def, layer: i32, changed: &Changed) -> Vec<Used> {
        let Some((lang, _)) = Lang::of(path) else { return vec![] };
        let mut groups: [Vec<Used>; 3] = Default::default();
        for used in &def.uses {
            let root = used.chain.split([':', '.']).next().unwrap_or_default();
            // Which group the box goes in, and the box.
            let (group, mut node, target) = match self.meaning(path, def.owner(), &used.chain) {
                Meaning::Def { path: file, name } => {
                    if file == path && name == def.name {
                        continue;
                    }
                    let Some(target) = self.facts(&file).and_then(|facts| facts.def(&name).cloned()) else { continue };
                    // A type named in a signature is not something the code calls.
                    let is_a_type = matches!(target.kind, "type" | "interface" | "enum" | "struct" | "trait");
                    if is_a_type && !used.call {
                        continue;
                    }
                    (0, self.def_node(&file, &target, layer, None, changed), Some((file, target)))
                }
                Meaning::File(file) if used.call => {
                    let mut node = self.file_node(&file, layer, changed);
                    node.title = format!(
                        "{} is called on line {} of {}. It leads into {file}.",
                        used.chain,
                        used.line,
                        base_name(path)
                    );
                    (0, node, None)
                }
                Meaning::Package(name) if used.call => (
                    1,
                    Node {
                        id: format!("call:{}", used.chain),
                        label: format!("{}()", used.chain),
                        kind: "package",
                        path: Some(path.to_string()),
                        line: Some(used.line),
                        changed: false,
                        layer,
                        title: format!(
                            "{}() comes from {name}, a package from outside the project. It is called on line {} of {}.",
                            used.chain,
                            used.line,
                            base_name(path)
                        ),
                        ..Node::default()
                    },
                    None,
                ),
                Meaning::Unknown if used.call && !used.chain.starts_with('.') && !builtin(lang, root) => (
                    2,
                    Node {
                        id: format!("call:{}", used.chain),
                        label: format!("{}()", used.chain),
                        kind: "other",
                        path: Some(path.to_string()),
                        line: Some(used.line),
                        changed: false,
                        layer,
                        title: format!(
                            "{}() is called on line {} of {}. The map cannot tell where it is defined.",
                            used.chain,
                            used.line,
                            base_name(path)
                        ),
                        ..Node::default()
                    },
                    None,
                ),
                _ => continue,
            };
            // Where the call is, and the lines around it.
            node.via = Some(Place { path: path.to_string(), line: used.line });
            node.code = self.code_around(path, used.line);
            groups[group].push((node, target));
        }
        let mut seen = BTreeSet::new();
        groups.into_iter().flatten().filter(|(node, _)| seen.insert(node.id.clone())).collect()
    }

    /// Whether `used`, written in `path`, names the definition `target` of `file`.
    fn names_it(&mut self, path: &str, owner: Option<&str>, used: &scan::Use, file: &str, target: &Def) -> bool {
        match self.meaning(path, owner, &used.chain) {
            Meaning::Def { path: found, name } => {
                // A class is used when one of its methods is.
                let part_of_it = target.owner().is_none()
                    && (name.strip_prefix(target.name.as_str()))
                        .is_some_and(|rest| rest.starts_with("::") || rest.starts_with('.'));
                found == file && (name == target.name || part_of_it)
            }
            // A method is called through a value whose type the scanner cannot see. A call of
            // that name counts when the file could reach the method at all.
            Meaning::Unknown if used.call => {
                let Some(method) = target.method_name() else { return false };
                let last = used.chain.rsplit([':', '.']).next().unwrap_or_default();
                let through_a_value = used.chain.contains('.');
                last == method && through_a_value && (path == file || self.scope(path).needs_file(file))
            }
            _ => false,
        }
    }

    /// The definitions, in `file` and in the files that import it, that use `target`.
    fn users_of(&mut self, file: &str, target: &Def, importers: &Importers, changed: &Changed) -> Vec<Node> {
        let mut places = vec![file.to_string()];
        places.extend(importers.get(file).into_iter().flatten().cloned());
        let mut found = Vec::new();
        for place in places {
            let Some(facts) = self.facts(&place) else { continue };
            for def in &facts.defs {
                if place == file && def.name == target.name {
                    continue;
                }
                let hit = def.uses.iter().find(|used| self.names_it(&place, def.owner(), used, file, target));
                if let Some(used) = hit {
                    let mut node = self.def_node(&place, def, -1, Some(used.line), changed);
                    node.via = Some(Place { path: place.clone(), line: used.line });
                    node.code = self.code_around(&place, used.line);
                    found.push(node);
                }
            }
            // Code that runs when the file loads, and tests: the file itself is the user.
            if let Some(used) = facts.loose.iter().find(|used| self.names_it(&place, None, used, file, target)) {
                let mut node = self.file_node(&place, -1, changed);
                node.line = Some(used.line);
                node.title = format!("{place} uses {} on line {}", target.name, used.line);
                node.via = Some(Place { path: place.clone(), line: used.line });
                node.code = self.code_around(&place, used.line);
                found.push(node);
            }
        }
        found
    }

    /// Who uses the definition at the centre and what it uses, two steps out.
    fn calls(&mut self, center: &Center, changed: &Changed, importers: &Importers) -> Graph {
        let mut graph = Graph::default();
        let file = center.path.as_str();
        let Some(facts) = self.facts(file) else { return graph };
        let lines = changed.get(file);
        // The picked definition, or every changed one when a whole file is picked.
        let middle: Vec<&Def> = match &center.symbol {
            Some(name) => facts.def(name).into_iter().collect(),
            None => {
                let all: Vec<&Def> =
                    facts.defs.iter().filter(|def| lines.is_some_and(|lines| lines.touch(def.line, def.end))).collect();
                graph.hidden += all.len().saturating_sub(MAX_MIDDLE);
                all.into_iter().take(MAX_MIDDLE).collect()
            }
        };
        for def in &middle {
            graph.add(self.def_node(file, def, 0, None, changed));
        }
        let alone = middle.len() == 1;
        let mut room = MAX_SECOND;
        for def in middle {
            let id = format!("def:{file}#{}", def.name);
            let users = self.users_of(file, def, importers, changed);
            graph.hidden += users.len().saturating_sub(MAX_BEFORE);
            for user in users.into_iter().take(MAX_BEFORE) {
                // Two definitions at the centre may use each other; that arrow would run inside one column.
                if graph.layer_of(&user.id).is_none_or(|layer| layer == -1) {
                    let user_id = graph.add(user);
                    graph.edge(&user_id, &id);
                }
            }
            let used = self.used_by(file, def, 1, changed);
            graph.hidden += used.len().saturating_sub(MAX_AFTER);
            for (node, target) in used.into_iter().take(MAX_AFTER) {
                if graph.layer_of(&node.id).is_some_and(|layer| layer != 1) {
                    continue;
                }
                let node_id = graph.add(node);
                graph.edge(&id, &node_id);
                // With one definition at the centre there is room for what its callees call.
                let Some((path, target)) = target.filter(|_| alone) else { continue };
                let mut shown = 0;
                for (next, _) in self.used_by(&path, &target, 2, changed) {
                    match graph.layer_of(&next.id) {
                        Some(2) => graph.edge(&node_id, &next.id),
                        Some(_) => {}
                        None if shown == MAX_PER_BOX || room == 0 => graph.hidden += 1,
                        None => {
                            let next_id = graph.add(next);
                            graph.edge(&node_id, &next_id);
                            shown += 1;
                            room -= 1;
                        }
                    }
                }
            }
        }
        graph.tell_files_apart();
        graph
    }
}

impl Graph {
    /// Adds a box unless one with its id is there. Returns the id.
    fn add(&mut self, node: Node) -> String {
        let id = node.id.clone();
        if !self.nodes.iter().any(|known| known.id == id) {
            self.nodes.push(node);
        }
        id
    }

    fn layer_of(&self, id: &str) -> Option<i32> {
        self.nodes.iter().find(|node| node.id == id).map(|node| node.layer)
    }

    fn edge(&mut self, from: &str, to: &str) {
        let edge = Edge { from: from.to_string(), to: to.to_string() };
        if from != to && !self.edges.contains(&edge) {
            self.edges.push(edge);
        }
    }

    /// A file is shown by its name. Names that say little alone (`index.ts`,
    /// `mod.rs`, `client.ts`) and names two boxes share get their folder in front.
    fn tell_files_apart(&mut self) {
        let mut times: HashMap<String, usize> = HashMap::new();
        for node in self.nodes.iter().filter(|node| node.kind == "file") {
            *times.entry(node.label.clone()).or_default() += 1;
        }
        for node in self.nodes.iter_mut().filter(|node| node.kind == "file") {
            let Some(path) = node.path.clone() else { continue };
            let stem = node.label.split('.').next().unwrap_or_default();
            let says_little = matches!(
                stem,
                "index"
                    | "mod"
                    | "__init__"
                    | "main"
                    | "lib"
                    | "client"
                    | "config"
                    | "util"
                    | "utils"
                    | "types"
                    | "common"
            );
            let folder = base_name(folder_of(&path));
            if (says_little || times.get(&node.label).copied().unwrap_or(0) > 1) && !folder.is_empty() {
                node.label = format!("{folder}/{}", base_name(&path));
            }
        }
    }
}

/// Makes the map of the project in `root`, given what the task changed.
/// `wanted` is the centre asked for: a path and, for one definition, its name.
pub fn build(root: &Path, changed: &Changed, wanted: Option<(&str, Option<&str>)>) -> CodeMap {
    build_known(root, changed, wanted, &Known::default())
}

/// Whether a path the interface sent stays inside the project: no `..`, nothing absolute.
fn inside(path: &str) -> bool {
    !path.is_empty() && Path::new(path).components().all(|part| matches!(part, std::path::Component::Normal(_)))
}

/// The same, with the marks of what else is known.
pub fn build_known(root: &Path, changed: &Changed, wanted: Option<(&str, Option<&str>)>, known: &Known) -> CodeMap {
    let mut project = Project::new(root);
    let mut notes = Vec::new();

    // A changed file that is gone has nothing to show.
    let mut files: Vec<String> = changed.keys().filter(|path| root.join(path).is_file()).cloned().collect();
    if files.len() > MAX_CHANGED {
        notes.push(format!("This task changed {} files. The map covers the first {MAX_CHANGED}.", files.len()));
        files.truncate(MAX_CHANGED);
    }
    let readable: Vec<String> = files.iter().filter(|path| project.facts(path).is_some()).cloned().collect();

    // The centre: the one asked for, else the first changed function. Any file the map reads may be
    // asked for, and anything it defines, though only what the task changed is offered.
    let (mut centers, start) = project.centers(&readable, changed);
    let asked = wanted.and_then(|(path, symbol)| {
        if let Some(index) = centers.iter().position(|center| center.path == path && center.symbol.as_deref() == symbol)
        {
            return Some(index);
        }
        if !inside(path) {
            return None;
        }
        let facts = project.facts(path)?;
        let center = match symbol {
            Some(name) => {
                let def = facts.def(name)?;
                Center {
                    path: path.to_string(),
                    symbol: Some(name.to_string()),
                    label: name.to_string(),
                    line: def.line,
                }
            }
            None => Center { path: path.to_string(), symbol: None, label: base_name(path).to_string(), line: 1 },
        };
        centers.push(center);
        Some(centers.len() - 1)
    });
    let center = asked.or(start).map(|index| centers[index].clone());

    // The near neighbours: what the changed files import, and what imports them.
    let mut tree_files: BTreeSet<String> = files.iter().cloned().collect();
    for path in &readable {
        for (need, _) in &project.scope(path).needs {
            if let Need::File(file) = need {
                tree_files.insert(file.clone());
            }
        }
    }
    let mut targets = readable.clone();
    if let Some(center) = center.as_ref().filter(|center| !readable.contains(&center.path)) {
        targets.push(center.path.clone());
    }
    let mut importers = project.importers(&targets, &mut notes);
    for (target, list) in importers.iter_mut() {
        if list.len() > MAX_IMPORTERS {
            notes.push(format!(
                "{} files import {}. The map shows the first {MAX_IMPORTERS}.",
                list.len(),
                base_name(target)
            ));
            list.truncate(MAX_IMPORTERS);
        }
        // A centre the task did not change is drawn around; its neighbours are not the task's.
        if readable.contains(target) {
            tree_files.extend(list.iter().cloned());
        }
    }
    if tree_files.len() > MAX_TREE {
        notes.push(format!("The tree lists the first {MAX_TREE} of {} files.", tree_files.len()));
    }
    let tree: Vec<TreeFile> = tree_files.iter().take(MAX_TREE).map(|path| project.tree_file(path, changed)).collect();

    let (deps, calls) = match &center {
        Some(center) => (project.dependencies(center, changed, &importers), project.calls(center, changed, &importers)),
        None => (Graph::default(), Graph::default()),
    };
    let packages = project.packages(&readable);
    let mut map = CodeMap {
        center,
        centers,
        tree,
        deps,
        calls,
        notes,
        failing: known.failing.clone(),
        packages,
        commits: known.uncommitted.is_some(),
    };
    project.mark(&mut map, changed, known);
    map
}

/// Where a path a step of a flow names lies: in the task's folder (`None`), or in another project, by
/// its name and the path inside it. `Err` when it is nowhere the map knows.
fn place_of_step(root: &Path, others: &[(String, PathBuf)], named: &str) -> Result<(Option<String>, String), ()> {
    let named = named.trim().trim_start_matches("./");
    let tidy = |path: &Path| -> Option<PathBuf> {
        let mut out = PathBuf::new();
        for part in path.components() {
            match part {
                std::path::Component::ParentDir => {
                    if !out.pop() {
                        return None;
                    }
                }
                std::path::Component::CurDir => {}
                other => out.push(other.as_os_str()),
            }
        }
        Some(out)
    };
    let slashes =
        |path: &Path| path.components().map(|part| part.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
    let full = if Path::new(named).is_absolute() { PathBuf::from(named) } else { root.join(named) };
    let Some(full) = tidy(&full) else { return Err(()) };
    if let Ok(rest) = full.strip_prefix(root)
        && full.is_file()
    {
        return Ok((None, slashes(rest)));
    }
    for (name, folder) in others {
        if let Ok(rest) = full.strip_prefix(folder)
            && full.is_file()
        {
            return Ok((Some(name.clone()), slashes(rest)));
        }
    }
    // "backend/routers/companies.py": a path that starts with the folder of another project.
    if !Path::new(named).is_absolute()
        && let Some((first, rest)) = named.split_once('/')
        && inside(rest)
    {
        for (name, folder) in others {
            if folder.file_name().is_some_and(|own| own.to_string_lossy() == first) && folder.join(rest).is_file() {
                return Ok((Some(name.clone()), rest.to_string()));
            }
        }
    }
    Err(())
}

/// What the map knows of the places the steps of a flow name (see [`StepFacts`]). `others` are the
/// other open projects, by name and folder; `since` is when the flow was drawn.
pub fn steps_of(
    root: &Path,
    changed: &Changed,
    known: &Known,
    others: &[(String, PathBuf)],
    steps: &[(String, u32)],
    since: u64,
) -> Vec<StepFacts> {
    let mut project = Project::new(root);
    steps
        .iter()
        .map(|(named, line)| {
            let Ok((other, path)) = place_of_step(root, others, named) else {
                return StepFacts { path: named.clone(), ..StepFacts::default() };
            };
            if other.is_some() {
                return StepFacts { path, project: other, ..StepFacts::default() };
            }
            // The innermost definition the line is in.
            let def = project.facts(&path).and_then(|facts| {
                let around = facts.defs.iter().filter(|def| def.line <= *line && *line <= def.end);
                around.min_by_key(|def| def.end - def.line).map(|def| TreeDef {
                    name: def.name.clone(),
                    kind: def.kind,
                    line: def.line,
                    end: def.end,
                    ..TreeDef::default()
                })
            });
            let (from, to) = def.as_ref().map_or((*line, *line), |def| (def.line, def.end));
            let written = std::fs::metadata(root.join(&path))
                .and_then(|meta| meta.modified())
                .ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|time| time.as_millis() as u64);
            StepFacts {
                changed: changed.get(&path).is_some_and(|lines| lines.touch(from, to)),
                new: matches!(changed.get(&path), Some(Lines::All)),
                yours: known.yours(&path, from, to),
                since: since > 0 && written.is_some_and(|written| written > since),
                failing: known.failing_in(&path, from, to),
                here: true,
                def,
                project: None,
                path,
            }
        })
        .collect()
}

/// The files a file of tests covers that the task changed: what it imports, and what those
/// import, as the map reads imports. A file of tests among them is a helper, not what is tested.
pub fn tested_by(root: &Path, changed: &Changed, test: &str) -> Vec<Tested> {
    let mut project = Project::new(root);
    let files_needed = |project: &mut Project, path: &str| -> Vec<String> {
        let scope = project.scope(path);
        scope
            .needs
            .iter()
            .filter_map(|(need, _)| match need {
                Need::File(file) => Some(file.clone()),
                _ => None,
            })
            .collect()
    };
    let first = files_needed(&mut project, test);
    let mut second = Vec::new();
    for path in &first {
        second.extend(files_needed(&mut project, path));
    }
    let mut seen = BTreeSet::from([test.to_string()]);
    let mut found = Vec::new();
    for (path, steps) in first.into_iter().map(|path| (path, 1)).chain(second.into_iter().map(|path| (path, 2))) {
        let Some(lines) = changed.get(&path) else { continue };
        if !seen.insert(path.clone()) || (crate::testrun::find::named_as_tests(&path) && !path.ends_with(".rs")) {
            continue;
        }
        let defs: Vec<(String, u32)> = project
            .facts(&path)
            .map(|facts| {
                let touched = facts.defs.iter().filter(|def| lines.touch(def.line, def.end));
                touched.map(|def| (def.name.clone(), def.line)).collect()
            })
            .unwrap_or_default();
        let first_line = match lines {
            Lines::All => 1,
            Lines::Some(ranges) => ranges.iter().map(|(from, _)| *from).min().unwrap_or(1),
        };
        found.push(Tested {
            line: defs.first().map_or(first_line, |(_, line)| *line),
            names: defs.into_iter().map(|(name, _)| name).collect(),
            new: matches!(lines, Lines::All),
            steps,
            path,
            added: None,
            removed: None,
        });
    }
    found
}

/// What a source file defines, for a reader other than the map: each definition with its name, its
/// kind, and its first and last line. `None` for a language the map does not read.
pub(crate) fn definitions(path: &str, text: &str) -> Option<Vec<(String, &'static str, u32, u32)>> {
    let facts = scan::scan(path, text)?;
    Some(facts.defs.into_iter().map(|def| (def.name, def.kind, def.line, def.end)).collect())
}

#[cfg(test)]
mod tests {
    use super::scan::testing::Tree;
    use super::*;

    fn all(paths: &[&str]) -> Changed {
        paths.iter().map(|path| (path.to_string(), Lines::All)).collect()
    }

    fn lines(path: &str, ranges: &[(u32, u32)]) -> Changed {
        [(path.to_string(), Lines::Some(ranges.to_vec()))].into()
    }

    /// "label" of every box of one layer, in order.
    fn layer(graph: &Graph, layer: i32) -> Vec<String> {
        graph.nodes.iter().filter(|node| node.layer == layer).map(|node| node.label.clone()).collect()
    }

    fn arrows(graph: &Graph) -> Vec<String> {
        let label = |id: &str| graph.nodes.iter().find(|node| node.id == id).map_or("?", |node| node.label.as_str());
        graph.edges.iter().map(|edge| format!("{} -> {}", label(&edge.from), label(&edge.to))).collect()
    }

    fn node<'a>(graph: &'a Graph, label: &str) -> &'a Node {
        graph.nodes.iter().find(|node| node.label == label).unwrap_or_else(|| panic!("no box called {label}"))
    }

    /// The shop of the design: a route, the limiter the task adds, a service and its database.
    fn shop(name: &str) -> Tree {
        Tree::new(
            name,
            &[
                (
                    "src/routes/auth.ts",
                    "import { Router } from 'express';\nimport { loginLimiter } from '../middleware/rateLimit';\nimport { findUser, checkPassword } from '../services/users';\n\nexport const router = Router();\n\nexport async function login(req, res) {\n  const user = await findUser(req.body.name);\n  return checkPassword(user, req.body.password) ? res.json({ ok: true }) : res.status(401).end();\n}\n\nexport function logout(req, res) {\n  res.json({ ok: true });\n}\n\nrouter.post('/login', loginLimiter, login);\n",
                ),
                (
                    "src/middleware/rateLimit.ts",
                    "import rateLimit from 'express-rate-limit';\n\nexport const loginLimiter = rateLimit({\n  windowMs: 60 * 1000,\n  limit: 5,\n  handler: (req, res) => {\n    res.status(429);\n    res.json({ error: 'Too many attempts' });\n  },\n});\n",
                ),
                (
                    "src/services/users.ts",
                    "import { db } from '../db/client';\nimport { compare } from 'node:crypto';\n\nexport function findUser(name: string) {\n  return db.query('select 1', [name]);\n}\n\nexport function checkPassword(user, password: string) {\n  return compare(user.hash, password);\n}\n",
                ),
                ("src/db/client.ts", "import pg from 'pg';\n\nexport const db = new pg.Pool();\n"),
                (
                    "tests/rateLimit.test.ts",
                    "import { test, expect } from 'vitest';\nimport { loginLimiter } from '../src/middleware/rateLimit';\n\ntest('allows five', () => { expect(loginLimiter).toBeDefined(); });\ntest('blocks the sixth', () => {});\ntest('opens again after a minute', () => {});\n",
                ),
                ("src/unrelated.ts", "export const nothing = 1;\n"),
                ("docs/limits.md", "# Limits\n\nSee rateLimit.\n"),
                ("styles/app.css", ".rateLimit { color: red }\n"),
            ],
        )
    }

    #[test]
    fn a_file_of_tests_covers_the_changed_files_it_imports_one_or_two_steps_away() {
        let tree = shop("tested");
        let mut changed = all(&["src/middleware/rateLimit.ts", "tests/rateLimit.test.ts"]);
        // A change in the route, which the test does not import, is not what it tests.
        changed.insert("src/routes/auth.ts".into(), Lines::Some(vec![(16, 16)]));
        let found = tested_by(&tree.0, &changed, "tests/rateLimit.test.ts");
        assert_eq!(
            found,
            vec![Tested {
                path: "src/middleware/rateLimit.ts".into(),
                line: 3,
                names: vec!["loginLimiter".into()],
                new: true,
                steps: 1,
                added: None,
                removed: None,
            }]
        );

        // Through the route: what it imports and the task changed is two steps away; the lines say where.
        let changed = lines("src/services/users.ts", &[(9, 9)]);
        let found = tested_by(&tree.0, &changed, "src/routes/auth.ts");
        let brief: Vec<String> =
            found.iter().map(|file| format!("{}:{} {:?} {}", file.path, file.line, file.names, file.steps)).collect();
        assert_eq!(brief, ["src/services/users.ts:8 [\"checkPassword\"] 1"]);
        assert!(tested_by(&tree.0, &Changed::new(), "tests/rateLimit.test.ts").is_empty());
    }

    #[test]
    fn reads_which_lines_a_patch_changed() {
        let patch = "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -3 +3,2 @@ context\n-old\n+new\n+newer\n@@ -10,2 +10,0 @@\n-gone\n-gone too\ndiff --git a/new file.txt b/new file.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new file.txt\t\n@@ -0,0 +1,2 @@\n+a\n+b\ndiff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\ndiff --git a/logo.png b/logo.png\nindex 1..2 100644\nBinary files a/logo.png and b/logo.png differ\n";
        let changed = parse_patch(patch);
        assert_eq!(changed.get("src/a.ts"), Some(&Lines::Some(vec![(3, 4), (10, 10)])));
        // How many lines each file gained and lost: a removed line that reads like a head is still a line.
        let counts = count_patch(&patch.replace("-gone too", "--- gone too"));
        assert_eq!(
            (counts.get("src/a.ts"), counts.get("new file.txt"), counts.get("gone.ts")),
            (Some(&(2, 3)), Some(&(2, 0)), Some(&(0, 1)))
        );
        assert_eq!(changed.get("new file.txt"), Some(&Lines::All));
        assert_eq!(changed.get("logo.png"), Some(&Lines::All));
        assert!(!changed.contains_key("gone.ts"));
        assert!(Lines::Some(vec![(3, 4)]).touch(4, 9) && !Lines::Some(vec![(3, 4)]).touch(5, 9));
    }

    #[test]
    fn the_tree_lists_changed_files_and_their_neighbours_with_what_they_define() {
        let tree = shop("tree");
        let changed = all(&["src/middleware/rateLimit.ts", "tests/rateLimit.test.ts", "docs/limits.md"]);
        let mut changed = changed;
        changed.insert("src/routes/auth.ts".into(), Lines::Some(vec![(16, 16)]));
        let map = build(&tree.0, &changed, None);

        let listed: Vec<(&str, bool, Option<&str>)> =
            map.tree.iter().map(|file| (file.path.as_str(), file.changed, file.language)).collect();
        assert_eq!(
            listed,
            vec![
                // Markdown is not read: the file is listed, with nothing made up about it.
                ("docs/limits.md", true, None),
                ("src/middleware/rateLimit.ts", true, Some("TypeScript")),
                ("src/routes/auth.ts", true, Some("TypeScript")),
                // Imported by a changed file, not changed itself.
                ("src/services/users.ts", false, Some("TypeScript")),
                ("tests/rateLimit.test.ts", true, Some("TypeScript")),
            ]
        );
        let file = |path: &str| map.tree.iter().find(|file| file.path == path).unwrap();
        let defs = |path: &str| -> Vec<String> {
            file(path)
                .defs
                .iter()
                .map(|def| format!("{} {}{}", def.kind, def.name, if def.changed { " *" } else { "" }))
                .collect()
        };
        assert_eq!(defs("src/middleware/rateLimit.ts"), vec!["const loginLimiter *"]);
        assert_eq!(
            defs("src/routes/auth.ts"),
            vec!["const router", "function login", "function logout", "route POST /login *"]
        );
        assert_eq!(defs("src/services/users.ts"), vec!["function findUser", "function checkPassword"]);
        assert_eq!((file("tests/rateLimit.test.ts").tests, defs("tests/rateLimit.test.ts").len()), (3, 0));
        assert!(file("docs/limits.md").defs.is_empty());
        assert!(map.notes.is_empty(), "{:?}", map.notes);
    }

    #[test]
    fn dependencies_reach_two_steps_out_and_mark_packages_and_changes() {
        let tree = shop("deps");
        let mut changed = all(&["src/middleware/rateLimit.ts", "tests/rateLimit.test.ts"]);
        changed.insert("src/routes/auth.ts".into(), Lines::Some(vec![(16, 16)]));
        let map = build(&tree.0, &changed, Some(("src/routes/auth.ts", Some("POST /login"))));
        assert_eq!(map.center.as_ref().map(|c| c.label.as_str()), Some("POST /login"));

        let deps = &map.deps;
        assert_eq!(layer(deps, 0), vec!["auth.ts"]);
        assert_eq!(layer(deps, 1), vec!["express", "rateLimit.ts", "users.ts"]);
        assert_eq!(layer(deps, 2), vec!["express-rate-limit", "db/client.ts"]);
        assert_eq!(
            arrows(deps),
            vec![
                "auth.ts -> express",
                "auth.ts -> rateLimit.ts",
                "auth.ts -> users.ts",
                "rateLimit.ts -> express-rate-limit",
                "users.ts -> db/client.ts",
            ]
        );
        assert!(node(deps, "auth.ts").changed && node(deps, "rateLimit.ts").changed && !node(deps, "users.ts").changed);
        let package = node(deps, "express-rate-limit");
        // A click on a package leads to the line that imports it.
        assert_eq!(
            (package.kind, package.path.as_deref(), package.line),
            ("package", Some("src/middleware/rateLimit.ts"), Some(1))
        );
        assert_eq!((node(deps, "users.ts").kind, node(deps, "users.ts").line), ("file", None));
        // `node:crypto` is part of the language's home: it is not a package and is left out.
        assert!(!deps.nodes.iter().any(|node| node.label.contains("crypto")));

        // Centred on the limiter's file: the files that import it stand before it.
        let map = build(&tree.0, &changed, Some(("src/middleware/rateLimit.ts", None)));
        assert_eq!(layer(&map.deps, -1), vec!["auth.ts", "rateLimit.test.ts"]);
        assert_eq!(layer(&map.deps, 1), vec!["express-rate-limit"]);
        assert!(arrows(&map.deps).contains(&"rateLimit.test.ts -> rateLimit.ts".to_string()));
    }

    #[test]
    fn calls_show_who_uses_the_centre_and_what_it_calls() {
        let tree = shop("calls");
        let mut changed = all(&["src/middleware/rateLimit.ts"]);
        changed.insert("src/routes/auth.ts".into(), Lines::Some(vec![(16, 16)]));

        // The map starts on the first changed function outside the tests.
        let map = build(&tree.0, &changed, None);
        let center = map.center.clone().unwrap();
        assert_eq!(
            (center.path.as_str(), center.symbol.as_deref(), center.line),
            ("src/middleware/rateLimit.ts", Some("loginLimiter"), 3)
        );
        let labels: Vec<&str> = map.centers.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, vec!["rateLimit.ts", "loginLimiter", "auth.ts", "POST /login"]);

        let calls = &map.calls;
        // The route uses it, and so does the code of the test file, which belongs to no function.
        assert_eq!(layer(calls, -1), vec!["POST /login", "rateLimit.test.ts"]);
        assert_eq!(layer(calls, 0), vec!["loginLimiter"]);
        assert_eq!(layer(calls, 1), vec!["rateLimit()", "res.status()", "res.json()"]);
        assert_eq!(node(calls, "rateLimit()").kind, "package");
        assert_eq!(node(calls, "res.status()").kind, "other");
        // A call the map cannot place leads to the line that makes it.
        assert_eq!(
            (node(calls, "res.status()").path.as_deref(), node(calls, "res.status()").line),
            (Some("src/middleware/rateLimit.ts"), Some(7))
        );
        // The route uses the limiter on its line 16; a click on it leads there.
        let route = node(calls, "POST /login");
        assert_eq!((route.path.as_deref(), route.line, route.changed), (Some("src/routes/auth.ts"), Some(16), true));
        assert!(node(calls, "loginLimiter").changed);

        // Centred on the route, as in the design: the route, what it uses, and what those call.
        let map = build(&tree.0, &changed, Some(("src/routes/auth.ts", Some("POST /login"))));
        let calls = &map.calls;
        assert_eq!(layer(calls, 0), vec!["POST /login"]);
        assert_eq!(layer(calls, 1), vec!["loginLimiter", "login()"]);
        assert_eq!(layer(calls, 2), vec!["rateLimit()", "res.status()", "res.json()", "findUser()", "checkPassword()"]);
        assert!(arrows(calls).contains(&"login() -> findUser()".to_string()));
        assert!(arrows(calls).contains(&"loginLimiter -> rateLimit()".to_string()));
        // `res.json()` is called by both; it is one box with two arrows.
        assert!(arrows(calls).contains(&"login() -> res.json()".to_string()));
        assert_eq!(node(calls, "findUser()").path.as_deref(), Some("src/services/users.ts"));
        assert_eq!(node(calls, "findUser()").line, Some(4));

        // A whole file at the centre: each changed definition of it, one step each way.
        changed.insert("src/routes/auth.ts".into(), Lines::All);
        let map = build(&tree.0, &changed, Some(("src/routes/auth.ts", None)));
        assert_eq!(map.center.as_ref().map(|c| (c.label.as_str(), c.symbol.is_none())), Some(("auth.ts", true)));
        assert_eq!(layer(&map.calls, 0), vec!["router", "login()", "logout()", "POST /login"]);
        assert_eq!(
            layer(&map.calls, 1),
            vec!["Router()", "findUser()", "checkPassword()", "res.json()", "res.status()", "loginLimiter"]
        );
        assert!(layer(&map.calls, 2).is_empty());
        // The route uses `login`, which stands at the centre too: no arrow runs inside the column.
        assert!(!arrows(&map.calls).iter().any(|arrow| arrow == "POST /login -> login()"));
    }

    /// A test that failed, as the checks tell of it.
    fn failing(test: &str, path: &str, line: u32, places: &[(&str, u32)]) -> Failing {
        Failing {
            test: test.into(),
            message: "It failed".into(),
            path: path.into(),
            line,
            check: "test".into(),
            check_title: "Unit tests pass".into(),
            places: places.iter().map(|(path, line)| (path.to_string(), *line)).collect(),
        }
    }

    #[test]
    fn marks_join_failing_tests_lines_not_committed_and_counts_to_files_definitions_and_boxes() {
        let tree = shop("marks");
        let mut changed = all(&["src/middleware/rateLimit.ts", "tests/rateLimit.test.ts"]);
        changed.insert("src/routes/auth.ts".into(), Lines::Some(vec![(16, 16)]));
        let known = Known {
            // The user wrote the route's line and has not committed it; the limiter is committed.
            uncommitted: Some([("src/routes/auth.ts".to_string(), Lines::Some(vec![(16, 16)]))].into()),
            yours: [("src/routes/auth.ts".to_string(), vec![(16, 16)])].into(),
            counts: Some([("src/routes/auth.ts".to_string(), (1, 0))].into()),
            failing: vec![
                // Its stack goes through the limiter's line 7.
                failing(
                    "blocks the sixth",
                    "tests/rateLimit.test.ts",
                    5,
                    &[("src/middleware/rateLimit.ts", 7), ("tests/rateLimit.test.ts", 5)],
                ),
                // This one names only its file of tests, which imports the limiter.
                failing("opens again", "tests/rateLimit.test.ts", 6, &[("tests/rateLimit.test.ts", 6)]),
            ],
        };
        let map = build_known(&tree.0, &changed, Some(("src/middleware/rateLimit.ts", Some("loginLimiter"))), &known);
        assert!(map.commits);
        assert_eq!(map.failing.len(), 2);
        let file = |path: &str| map.tree.iter().find(|file| file.path == path).unwrap();

        // The limiter: new, all its ten lines counted, one test fails in it and the other covers it.
        let limiter = file("src/middleware/rateLimit.ts");
        assert_eq!((limiter.new, limiter.added, limiter.removed, limiter.yours), (true, Some(10), Some(0), false));
        assert_eq!((limiter.failing.clone(), limiter.covering.clone()), (vec![0], vec![1]));
        assert_eq!(limiter.defs[0].failing, vec![0]);
        // The route: git's count, and the user's line not committed, on the file and on the route alone.
        let route = file("src/routes/auth.ts");
        assert_eq!((route.new, route.added, route.removed, route.yours), (false, Some(1), Some(0), true));
        let yours: Vec<(&str, bool)> = route.defs.iter().map(|def| (def.name.as_str(), def.yours)).collect();
        assert_eq!(yours, [("router", false), ("login", false), ("logout", false), ("POST /login", true)]);
        assert!(route.failing.is_empty() && route.covering.is_empty());
        assert_eq!(file("tests/rateLimit.test.ts").failing, vec![0, 1]);
        // Not changed: no counts.
        assert_eq!(file("src/services/users.ts").added, None);

        // Calls: the box at the centre fails; the route that uses it says where, with the code there.
        let calls = &map.calls;
        assert_eq!(node(calls, "loginLimiter").failing, vec![0]);
        assert!(node(calls, "loginLimiter").new);
        let user = node(calls, "POST /login");
        assert_eq!(user.via, Some(Place { path: "src/routes/auth.ts".into(), line: 16 }));
        let code: Vec<(u32, &str)> = user.code.iter().map(|line| (line.line, line.text.as_str())).collect();
        assert_eq!(code, [(15, ""), (16, "router.post('/login', loginLimiter, login);")]);
        assert_eq!((user.def_kind, user.yours), (Some("route"), true));
        // A call out of the centre: the line that makes it, with the indent the lines share taken off.
        let status = node(calls, "res.status()");
        assert_eq!(status.via, Some(Place { path: "src/middleware/rateLimit.ts".into(), line: 7 }));
        let code: Vec<&str> = status.code.iter().map(|line| line.text.as_str()).collect();
        assert_eq!(
            code,
            ["handler: (req, res) => {", "  res.status(429);", "  res.json({ error: 'Too many attempts' });", "},"]
        );
        // The file of tests is a caller as a whole, and its tests fail.
        assert_eq!(node(calls, "rateLimit.test.ts").failing, vec![0, 1]);

        // Dependencies around the limiter's file: what each importer takes, on which line.
        let map = build_known(&tree.0, &changed, Some(("src/middleware/rateLimit.ts", None)), &known);
        let deps = &map.deps;
        let route = node(deps, "auth.ts");
        assert_eq!(route.names, vec!["loginLimiter"]);
        assert_eq!(route.via, Some(Place { path: "src/routes/auth.ts".into(), line: 2 }));
        assert!(route.yours && !route.new);
        let middle = node(deps, "rateLimit.ts");
        assert_eq!((middle.failing.clone(), middle.covering.clone(), middle.added), (vec![0], vec![1], Some(10)));
        let package = node(deps, "express-rate-limit");
        // A default import is taken by the name it gets here.
        assert_eq!(package.names, vec!["rateLimit"]);
        assert_eq!(package.via, Some(Place { path: "src/middleware/rateLimit.ts".into(), line: 1 }));

        // Centred on the route: what it takes from each file it needs.
        let map = build_known(&tree.0, &changed, Some(("src/routes/auth.ts", None)), &known);
        assert_eq!(node(&map.deps, "users.ts").names, vec!["findUser", "checkPassword"]);
        assert_eq!(node(&map.deps, "users.ts").via, Some(Place { path: "src/routes/auth.ts".into(), line: 3 }));
        assert_eq!(node(&map.deps, "express").names, vec!["Router"]);

        // The packages the changed files import, with what they take and who.
        let packages: Vec<String> = map
            .packages
            .iter()
            .map(|package| format!("{} {:?} {:?} {}", package.name, package.names, package.users, package.via.line))
            .collect();
        assert_eq!(
            packages,
            [
                "express-rate-limit [\"rateLimit\"] [\"src/middleware/rateLimit.ts\"] 1",
                "express [\"Router\"] [\"src/routes/auth.ts\"] 1",
                "vitest [\"test\", \"expect\"] [\"tests/rateLimit.test.ts\"] 1",
            ]
        );

        // Without git nothing is marked as not committed; without checks nothing fails.
        let map = build(&tree.0, &changed, None);
        assert!(!map.commits && map.failing.is_empty());
        assert!(map.tree.iter().all(|file| !file.yours && file.failing.is_empty() && file.covering.is_empty()));
    }

    #[test]
    fn a_centre_the_task_did_not_change_is_drawn_when_asked_for() {
        let tree = shop("unchanged-centre");
        let changed = lines("src/routes/auth.ts", &[(16, 16)]);
        let map = build(&tree.0, &changed, Some(("src/services/users.ts", Some("findUser"))));
        let center = map.center.clone().unwrap();
        assert_eq!((center.label.as_str(), center.line), ("findUser", 4));
        // It is offered as a centre from now on, after the ones the task changed.
        assert_eq!(map.centers.last(), Some(&center));
        assert_eq!(layer(&map.calls, -1), vec!["login()"]);
        assert!(!node(&map.calls, "findUser()").changed);
        // Its neighbours are not the task's: the tree still lists what the task changed and its own.
        assert!(!map.tree.iter().any(|file| file.path.starts_with("tests/")));

        // A path out of the project is not read.
        let map = build(&tree.0, &changed, Some(("../marks/src/a.ts", None)));
        assert_eq!(map.center.and_then(|center| center.symbol), Some("POST /login".to_string()));
    }

    #[test]
    fn the_steps_of_a_flow_get_their_definition_marks_and_project() {
        let tree = shop("steps");
        let backend = Tree::new("steps-backend", &[("routers/companies.py", "def update(policy):\n    return 422\n")]);
        let folder = backend.0.file_name().unwrap().to_string_lossy().into_owned();
        let others = vec![("backend".to_string(), backend.0.clone())];
        let mut changed = all(&["src/middleware/rateLimit.ts"]);
        changed.insert("src/routes/auth.ts".into(), Lines::Some(vec![(16, 16)]));
        let known = Known {
            failing: vec![failing("blocks", "tests/rateLimit.test.ts", 5, &[("src/middleware/rateLimit.ts", 7)])],
            ..Known::default()
        };
        let absolute = backend.0.join("routers/companies.py").to_string_lossy().into_owned();
        let steps = [
            ("./src/middleware/rateLimit.ts".to_string(), 5),
            ("src/routes/auth.ts".to_string(), 8),
            ("src/routes/auth.ts".to_string(), 3),
            (format!("{folder}/routers/companies.py"), 2),
            (absolute, 1),
            ("src/gone.ts".to_string(), 1),
        ];
        let an_hour_ago =
            (SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64) - 3_600_000;
        let facts = steps_of(&tree.0, &changed, &known, &others, &steps, an_hour_ago);
        let brief: Vec<String> = facts
            .iter()
            .map(|step| {
                format!(
                    "{} here={} project={:?} def={:?} changed={} new={} since={} failing={:?}",
                    step.path,
                    step.here,
                    step.project,
                    step.def.as_ref().map(|def| format!("{} {} {}-{}", def.kind, def.name, def.line, def.end)),
                    step.changed,
                    step.new,
                    step.since,
                    step.failing
                )
            })
            .collect();
        assert_eq!(
            brief,
            [
                // Inside the limiter, where a test fails; the file was written after the flow was drawn.
                "src/middleware/rateLimit.ts here=true project=None def=Some(\"const loginLimiter 3-10\") changed=true new=true since=true failing=[0]",
                // Inside `login`, which the task did not change.
                "src/routes/auth.ts here=true project=None def=Some(\"function login 7-10\") changed=false new=false since=true failing=[]",
                // An import line is in no definition.
                "src/routes/auth.ts here=true project=None def=None changed=false new=false since=true failing=[]",
                // Another open project, named by its folder or by a full path: no more is said of it.
                "routers/companies.py here=false project=Some(\"backend\") def=None changed=false new=false since=false failing=[]",
                "routers/companies.py here=false project=Some(\"backend\") def=None changed=false new=false since=false failing=[]",
                // Nowhere the map knows.
                "src/gone.ts here=false project=None def=None changed=false new=false since=false failing=[]",
            ]
        );
        // Drawn after the files were written: nothing changed since.
        let later = an_hour_ago + 7_200_000;
        assert!(steps_of(&tree.0, &changed, &known, &others, &steps[..1], later).iter().all(|step| !step.since));
    }

    #[test]
    fn what_is_not_committed_is_read_from_git() {
        let tree = Tree::new("uncommitted", &[("a.ts", "one\ntwo\nthree\n")]);
        let run = |args: &[&str]| git(&tree.0, args).unwrap();
        run(&["init", "-q"]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "add", "."]);
        run(&["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "first"]);
        std::fs::write(tree.0.join("a.ts"), "one\nTWO\nthree\n").unwrap();
        std::fs::create_dir_all(tree.0.join("src")).unwrap();
        std::fs::write(tree.0.join("src/new.ts"), "x\n").unwrap();
        let found = uncommitted_in_git(&tree.0).unwrap();
        assert_eq!(found.get("a.ts"), Some(&Lines::Some(vec![(2, 2)])));
        assert_eq!(found.get("src/new.ts"), Some(&Lines::All));
        assert_eq!(found.len(), 2);
        let known =
            Known { uncommitted: Some(found), yours: [("a.ts".to_string(), vec![(1, 2)])].into(), ..Known::default() };
        // The user wrote lines 1 and 2; only line 2 is not committed.
        assert!(known.yours("a.ts", 2, 2) && !known.yours("a.ts", 1, 1) && !known.yours("src/new.ts", 1, 1));
    }

    #[test]
    fn a_centre_that_is_gone_falls_back_and_nothing_changed_is_an_empty_map() {
        let tree = shop("fallback");
        let map = build(&tree.0, &lines("src/routes/auth.ts", &[(7, 8)]), Some(("src/gone.ts", Some("nothing"))));
        assert_eq!(map.center.as_ref().and_then(|c| c.symbol.as_deref()), Some("login"));
        // The tests file imports the limiter, which this task did not change: it is not a neighbour.
        assert!(!map.tree.iter().any(|file| file.path.starts_with("tests/")));

        let map = build(&tree.0, &Changed::new(), None);
        assert_eq!((map.center, map.tree.len(), map.deps.nodes.len(), map.calls.nodes.len()), (None, 0, 0, 0));

        // Only a file the map cannot read changed: it is listed, and there is no centre.
        let map = build(&tree.0, &all(&["docs/limits.md", "gone.md"]), None);
        assert_eq!((map.center, map.tree.len(), map.tree[0].language), (None, 1, None));
    }

    #[test]
    fn what_was_read_is_read_again_only_when_the_file_changes() {
        let tree = shop("memory");
        let changed = all(&["src/middleware/rateLimit.ts"]);
        let before = build(&tree.0, &changed, None);
        assert_eq!(before, build(&tree.0, &changed, None));

        // A new function in a neighbour shows up at once.
        let users = tree.0.join("src/routes/auth.ts");
        let text = std::fs::read_to_string(&users).unwrap();
        std::fs::write(&users, format!("{text}\nexport function extra() {{ return loginLimiter; }}\n")).unwrap();
        let after = build(&tree.0, &changed, None);
        assert!(layer(&after.calls, -1).contains(&"extra()".to_string()), "{:?}", layer(&after.calls, -1));

        // And a file that starts to import the changed one becomes a neighbour.
        std::fs::write(
            tree.0.join("src/unrelated.ts"),
            "import { loginLimiter } from './middleware/rateLimit';\nexport const nothing = loginLimiter;\n",
        )
        .unwrap();
        let after = build(&tree.0, &changed, None);
        assert!(after.tree.iter().any(|file| file.path == "src/unrelated.ts"));
    }

    #[test]
    fn rust_python_and_go_projects() {
        let tree = Tree::new(
            "languages",
            &[
                ("Cargo.toml", "[package]\nname = \"shop\"\n"),
                ("src/lib.rs", "pub mod limits;\npub mod routes;\n"),
                (
                    "src/limits.rs",
                    "use serde::Serialize;\nuse std::time::Duration;\n\n#[derive(Serialize)]\npub struct Limiter { per_minute: u32 }\n\nimpl Limiter {\n    pub fn new(per_minute: u32) -> Self { Self { per_minute } }\n    pub fn over(&self, hits: u32) -> bool { hits > self.per_minute && log(hits) }\n}\n\nfn log(hits: u32) -> bool { tracing::warn!(\"over\"); hits > 0 }\n",
                ),
                (
                    "src/routes.rs",
                    "use crate::limits::Limiter;\n\npub fn login(hits: u32) -> u16 {\n    let limiter = Limiter::new(5);\n    if limiter.over(hits) { 429 } else { 200 }\n}\n",
                ),
                ("app/__init__.py", ""),
                (
                    "app/limits.py",
                    "import redis\nfrom .config import LIMIT\n\ndef over(hits):\n    return hits > LIMIT and redis.incr('over')\n",
                ),
                ("app/config.py", "LIMIT = 5\n"),
                (
                    "app/routes.py",
                    "from .limits import over\n\ndef login(hits):\n    return 429 if over(hits) else 200\n",
                ),
                ("go.mod", "module example.com/shop\n"),
                (
                    "limits/limits.go",
                    "package limits\n\nimport \"github.com/gorilla/mux\"\n\nfunc Over(hits int) bool { return hits > max() }\n\nvar _ = mux.NewRouter\n",
                ),
                ("limits/config.go", "package limits\n\nfunc max() int { return 5 }\n"),
                (
                    "server/main.go",
                    "package main\n\nimport (\n\t\"fmt\"\n\t\"example.com/shop/limits\"\n)\n\nfunc main() { fmt.Println(limits.Over(6)) }\n",
                ),
            ],
        );

        // Rust: the method is called through a value, so it is matched by its name.
        let map = build(&tree.0, &lines("src/limits.rs", &[(9, 9)]), None);
        assert_eq!(map.center.as_ref().and_then(|c| c.symbol.as_deref()), Some("Limiter::over"));
        assert_eq!(layer(&map.deps, -1), vec!["src/lib.rs", "routes.rs"]);
        assert_eq!(layer(&map.deps, 1), vec!["serde"], "std is part of the language and left out");
        assert_eq!(layer(&map.calls, -1), vec!["login()"]);
        assert_eq!(layer(&map.calls, 1), vec!["log()"]);
        assert_eq!(node(&map.calls, "log()").kind, "function");

        // Python.
        let map = build(&tree.0, &all(&["app/limits.py"]), None);
        assert_eq!(map.center.as_ref().and_then(|c| c.symbol.as_deref()), Some("over"));
        assert_eq!(layer(&map.deps, -1), vec!["routes.py"]);
        assert_eq!(layer(&map.deps, 1), vec!["redis", "app/config.py"]);
        assert_eq!(layer(&map.calls, -1), vec!["login()"]);
        assert_eq!(layer(&map.calls, 1), vec!["LIMIT", "redis.incr()"]);
        assert_eq!(node(&map.calls, "redis.incr()").kind, "package");

        // Go: a package is a folder; its files need each other without importing.
        let map = build(&tree.0, &all(&["limits/limits.go"]), None);
        assert_eq!(map.center.as_ref().and_then(|c| c.symbol.as_deref()), Some("Over"));
        assert_eq!(layer(&map.deps, -1), vec!["server/main.go"]);
        assert_eq!(layer(&map.deps, 1), vec!["github.com/gorilla/mux", "limits/config.go"]);
        assert_eq!(layer(&map.calls, -1), vec!["main()"]);
        assert_eq!(layer(&map.calls, 1), vec!["max()"]);
        let paths: Vec<&str> = map.tree.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, vec!["limits/config.go", "limits/limits.go", "server/main.go"]);
    }

    /// The map reads the code it is made of: a check against real files, not ones written for a test.
    #[test]
    fn reads_its_own_code() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap().parent().unwrap();
        let lexer = facts_of(root, "crates/core/src/map/lex.rs").expect("lex.rs is read");
        assert_eq!(lexer.def("lex").map(|def| def.kind), Some("function"));
        assert_eq!(lexer.def("Token").map(|def| def.kind), Some("struct"));
        assert_eq!(lexer.def("Lexer::template").map(|def| def.kind), Some("function"));
        assert!(lexer.tests >= 10, "the tests of lex.rs are counted, not listed: {}", lexer.tests);
        assert!(lexer.def("go_raw_strings_and_runes").is_none());

        // Centred on the function that cuts text into tokens: every language's reader calls it.
        let at = lexer.def("lex").unwrap().line;
        let map = build(root, &lines("crates/core/src/map/lex.rs", &[(at, at)]), None);
        assert_eq!(map.center.as_ref().and_then(|c| c.symbol.as_deref()), Some("lex"));
        let users = layer(&map.deps, -1);
        for file in ["map.rs", "js.rs", "rust.rs", "python.rs", "go.rs", "scan.rs"] {
            assert!(users.contains(&file.to_string()), "{file} uses lex.rs: {users:?}");
        }
        // Its own tests use it too; they belong to no function, so the file stands for them.
        assert_eq!(layer(&map.calls, -1), vec!["lex.rs", "scan()", "scan()", "scan()", "scan()"]);
        let from: Vec<&str> =
            map.calls.nodes.iter().filter(|n| n.layer == -1).filter_map(|n| n.path.as_deref()).map(base_name).collect();
        assert_eq!(from, vec!["lex.rs", "go.rs", "js.rs", "python.rs", "rust.rs"]);

        // And the TypeScript side of the same feature.
        let flow = facts_of(root, "ui/src/core/flow.ts").expect("flow.ts is read");
        for name in ["parseFlow", "layoutFlow", "flowRequest"] {
            assert_eq!(flow.def(name).map(|def| def.kind), Some("function"), "{name}");
        }
        assert_eq!(flow.def("FlowNode").map(|def| def.kind), Some("type"));
        let at = flow.def("parseFlow").unwrap().line;
        let map = build(root, &lines("ui/src/core/flow.ts", &[(at, at)]), None);
        // The Plan view lays its chart out with the same code, so its files need flow.ts too.
        let users = layer(&map.deps, -1);
        for file in ["flow.test.ts", "Map.tsx", "plan.ts"] {
            assert!(users.contains(&file.to_string()), "{file} uses flow.ts: {users:?}");
        }
        let callers = layer(&map.calls, -1);
        assert!(
            callers.contains(&"MapView()".to_string()) && callers.contains(&"flow.test.ts".to_string()),
            "{callers:?}"
        );
    }

    /// Reads every file under `AE_MAP_SCAN` that the map knows how to read, to see that no
    /// real code makes a scanner fall over or stand still. Run it with
    /// `AE_MAP_SCAN=/some/folder cargo test -p ae-core --lib map::tests::reads_any -- --ignored --nocapture`.
    /// With `AE_MAP_PRINT=1` it also prints what it read, which is the quick way to look at one file.
    #[test]
    #[ignore = "reads a folder named in AE_MAP_SCAN; for trying the scanners on real code"]
    fn reads_any_code_without_falling_over() {
        let Ok(folder) = std::env::var("AE_MAP_SCAN") else { return };
        let (mut files, mut defs, mut imports, mut slowest) = (0, 0, 0, (std::time::Duration::ZERO, String::new()));
        for entry in WalkBuilder::new(&folder).hidden(false).git_ignore(false).build().flatten() {
            let path = entry.path().to_string_lossy().replace('\\', "/");
            if !entry.file_type().is_some_and(|kind| kind.is_file()) || Lang::of(&path).is_none() {
                continue;
            }
            let Some(text) = read_text(entry.path(), entry.metadata().map_or(0, |meta| meta.len())) else { continue };
            let started = std::time::Instant::now();
            let facts = scan::scan(&path, &text).unwrap();
            let took = started.elapsed();
            if took > slowest.0 {
                slowest = (took, path.clone());
            }
            if std::env::var("AE_MAP_PRINT").is_ok() {
                // Asked to show what was read: one line for each definition and import.
                for def in &facts.defs {
                    let calls: Vec<&str> = def.uses.iter().filter(|u| u.call).map(|u| u.chain.as_str()).collect();
                    println!("{} {} {}-{} calls {}", def.kind, def.name, def.line, def.end, calls.join(" "));
                }
                for import in &facts.imports {
                    let names: Vec<&str> = import.bindings.iter().map(|b| b.local.as_str()).collect();
                    println!("import {} line {} as {}", import.spec, import.line, names.join(" "));
                }
                println!("{} tests", facts.tests);
            }
            files += 1;
            defs += facts.defs.len();
            imports += facts.imports.len();
        }
        println!("{files} files, {defs} definitions, {imports} imports; slowest {:?} for {}", slowest.0, slowest.1);
    }

    /// Makes a project of 20 000 files and measures the map. Run it with
    /// `cargo test -p ae-core --lib map::tests::stays_fast -- --ignored --nocapture`.
    #[test]
    #[ignore = "writes 20 000 files; run it by hand when the scanning changes"]
    fn stays_fast_on_twenty_thousand_files() {
        let dir = std::env::temp_dir().join(format!("ae-map-large-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for folder in 0..200 {
            let path = dir.join(format!("src/area{folder}"));
            std::fs::create_dir_all(&path).unwrap();
            for file in 0..100 {
                // Every file imports two others and defines a few functions; one in fifty imports the changed file.
                let other = (file + 1) % 100;
                let uses_it =
                    if (folder * 100 + file) % 50 == 0 { "import { changed } from '../area0/file0';\n" } else { "" };
                let text = format!(
                    "import {{ f{other} }} from './file{other}';\nimport express from 'express';\n{uses_it}\nexport function f{file}(a: number) {{\n  return f{other}(a) + {file};\n}}\n\nexport const c{file} = {{ name: 'file{file}', run() {{ return express(); }} }};\n{}",
                    "// padding to make the file a realistic size\n".repeat(40)
                );
                std::fs::write(path.join(format!("file{file}.ts")), text).unwrap();
            }
        }
        std::fs::write(
            dir.join("src/area0/file0.ts"),
            "import { f1 } from './file1';\nexport function changed() { return f1(1); }\n",
        )
        .unwrap();
        let changed = all(&["src/area0/file0.ts"]);

        let started = std::time::Instant::now();
        let map = build(&dir, &changed, None);
        let cold = started.elapsed();
        let started = std::time::Instant::now();
        let again = build(&dir, &changed, None);
        let warm = started.elapsed();
        println!("20 000 files: first map {cold:?}, next map {warm:?}, {} files in the tree", map.tree.len());
        assert_eq!(map, again);
        assert!(map.tree.len() > 20, "the files that import the changed one are found");
        std::fs::remove_dir_all(&dir).unwrap();
        assert!(cold.as_millis() < 1000, "the first map took {cold:?}");
        assert!(warm.as_millis() < 500, "the next map took {warm:?}");
    }
}
