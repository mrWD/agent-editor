//! The numbers and the tables a task changes: what a model scored, what a
//! query gave, where the branch left its base and now.
//!
//! Work on data and on models is judged by numbers, and the numbers lie in
//! files: `metrics.json`, `results/eval.yaml`, a table of predictions. This
//! reads them at the commit the task's branch left its base at and as they
//! stand in the folder of the task, and puts the two next to each other.
//!
//! - **Metrics**: JSON and YAML files whose name or place says they hold
//!   results (`metrics`, `scores`, `eval`, `results`, `reports`), and the files
//!   a `dvc.yaml` lists under `metrics`. Every number in one is a metric, named
//!   by where it stands (`eval.accuracy`). Whether more of it is better is told
//!   by its name where the name says (`accuracy`, `loss`), and left open
//!   where it does not.
//! - **Tables**: the CSV, TSV and JSON Lines files the task wrote or changed,
//!   each with how many rows and which columns it has on both sides, what each
//!   column holds, and its first rows (see [`table`]).
//!
//! Nothing is run by reading. A file that is not kept in git has no "before"
//! in git: its numbers are shown for the task alone, until the command that
//! writes them was run on the base as well (see [`run`]).

pub mod lines;
pub mod run;
pub mod table;

use crate::gitops;
use crate::runner;
use crate::server::AppState;
use crate::tasks::Manager;
use crate::terminals::Terminals;
use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use table::Table;

/// How many files of a project are looked at, and how many of each kind are read.
const MOST_FILES: usize = 6000;
const MOST_METRIC_FILES: usize = 60;
const MOST_TABLES: usize = 30;
/// The largest file of metrics, and the largest table, that is read.
const MAX_METRICS: u64 = 2 * 1024 * 1024;
const MAX_TABLE: u64 = 30 * 1024 * 1024;
/// How many numbers of one file are metrics. A file with more is a table of numbers, not a report.
const MOST_NUMBERS: usize = 400;

/// The words in the name or the place of a file that say it holds results.
const SAYS_RESULTS: [&str; 9] =
    ["metric", "score", "eval", "result", "report", "benchmark", "summary", "stats", "accuracy"];

/// Whether a file holds metrics, by its name and place: JSON or YAML that says it holds results.
pub fn is_metrics(path: &str) -> bool {
    let lower = path.to_lowercase();
    let known = [".json", ".yaml", ".yml"].iter().any(|ending| lower.ends_with(ending));
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    // What a tool keeps for itself is no report, whatever it is called.
    let own = ["package.json", "package-lock.json", "tsconfig.json", "dvc.yaml", "dvc.lock"].contains(&name)
        || name.starts_with('.')
        || lower.split('/').any(|part| matches!(part, "node_modules" | "vendor" | ".github"));
    known && !own && lower.split('/').any(|part| SAYS_RESULTS.iter().any(|word| part.contains(word)))
}

/// Whether a file is a table: rows of values, by its ending.
pub fn is_table(path: &str) -> bool {
    let lower = path.to_lowercase();
    [".csv", ".tsv", ".jsonl", ".ndjson"].iter().any(|ending| lower.ends_with(ending))
        && !lower.split('/').any(|part| matches!(part, "node_modules" | "vendor"))
}

/// The files a `dvc.yaml` lists as metrics, from the folder the file lies in.
fn dvc_metrics(text: &str) -> Vec<String> {
    let Ok(whole) = serde_yaml_ng::from_str::<Value>(text) else { return Vec::new() };
    let mut found = Vec::new();
    let mut take = |list: Option<&Value>| {
        for one in list.and_then(Value::as_array).into_iter().flatten() {
            // An entry is a path, or a path with what DVC is told about it.
            let path = one.as_str().map(str::to_string).or_else(|| one.as_object()?.keys().next().cloned());
            found.extend(path);
        }
    };
    take(whole.get("metrics"));
    for stage in whole.get("stages").and_then(Value::as_object).into_iter().flatten().map(|(_, stage)| stage) {
        take(stage.get("metrics"));
    }
    found
}

/// The files of a project that hold metrics, by name and by what its `dvc.yaml` says; and, apart,
/// every file a `dvc.yaml` lists, there or not: one the task removed is still a file of metrics.
///
/// With `ignored`, the files git is told to ignore are looked at as well: what a run writes is
/// usually among them. What is installed, not written, is still passed over.
fn metric_files(root: &Path, ignored: bool) -> (Vec<String>, Vec<String>) {
    let installed = ["node_modules", "vendor", "venv", "env", "target", "__pycache__", "site-packages"];
    let walk = ignore::WalkBuilder::new(root)
        .hidden(true)
        .max_depth(Some(10))
        .git_ignore(!ignored)
        .git_global(!ignored)
        .git_exclude(!ignored)
        .ignore(!ignored)
        .parents(!ignored)
        .filter_entry(move |entry| !installed.contains(&entry.file_name().to_string_lossy().as_ref()))
        .build();
    let all: Vec<String> = walk
        .flatten()
        .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))
        .take(MOST_FILES)
        .filter_map(|entry| Some(entry.path().strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/")))
        .collect();
    let mut found: Vec<String> = all.iter().filter(|path| is_metrics(path)).cloned().collect();
    let mut listed = Vec::new();
    for dvc in all.iter().filter(|path| path.rsplit('/').next() == Some("dvc.yaml")) {
        let folder = dvc.rsplit_once('/').map_or("", |(folder, _)| folder);
        let text = std::fs::read_to_string(root.join(dvc)).unwrap_or_default();
        for named in dvc_metrics(&text) {
            let inside = Path::new(&named).components().all(|part| matches!(part, std::path::Component::Normal(_)));
            let path = if folder.is_empty() { named } else { format!("{folder}/{named}") };
            if !inside {
                continue;
            }
            if !found.contains(&path) && root.join(&path).is_file() {
                found.push(path.clone());
            }
            listed.push(path);
        }
    }
    found.sort();
    found.truncate(MOST_METRIC_FILES);
    (found, listed)
}

/// The name of what stands under `key` in the part named `name`: `eval.accuracy`.
pub(crate) fn member(name: &str, key: &str) -> String {
    if name.is_empty() { key.to_string() } else { format!("{name}.{key}") }
}

/// The name of the item at `at` of the list named `name`: `runs[0]`.
pub(crate) fn item(name: &str, at: usize) -> String {
    format!("{name}[{at}]")
}

/// The name of a number: where it stands, or "value" for a file that is one number.
pub(crate) fn leaf(name: &str) -> String {
    if name.is_empty() { "value".into() } else { name.to_string() }
}

/// Every number of a file of metrics, named by where it stands: `eval.accuracy`, `runs[0].loss`.
/// `None` when the text is neither JSON nor YAML.
pub fn numbers(path: &str, text: &str) -> Option<Vec<(String, f64)>> {
    let whole: Value = if path.to_lowercase().ends_with(".json") {
        serde_json::from_str(text).ok()?
    } else {
        serde_yaml_ng::from_str(text).ok()?
    };
    let mut found = Vec::new();
    fn walk(value: &Value, name: String, found: &mut Vec<(String, f64)>) {
        if found.len() > MOST_NUMBERS {
            return;
        }
        match value {
            Value::Number(number) => {
                if let Some(number) = number.as_f64().filter(|number| number.is_finite()) {
                    found.push((leaf(&name), number));
                }
            }
            Value::Object(object) => {
                for (key, inside) in object {
                    walk(inside, member(&name, key), found);
                }
            }
            Value::Array(list) => {
                for (at, inside) in list.iter().enumerate() {
                    walk(inside, item(&name, at), found);
                }
            }
            _ => {}
        }
    }
    walk(&whole, String::new(), &mut found);
    // A file with that many numbers is a table of them, not a report: it is no file of metrics.
    if found.len() > MOST_NUMBERS {
        return None;
    }
    Some(found)
}

/// Why the text of a file of metrics cannot be read as JSON or YAML: where the reader stopped, what
/// it said, and the lines around that place. `None` when it reads.
#[derive(Debug, PartialEq, Serialize)]
pub struct Unread {
    /// "JSON" or "YAML": what the file was read as.
    pub language: &'static str,
    /// Counted from 1. A reader that names no place gives line 1, column 0.
    pub line: usize,
    pub column: usize,
    /// What the reader said, without the place: "expected value".
    pub said: String,
    /// The line before the place, the line itself and the one after, each with its number.
    pub around: Vec<(usize, String)>,
}

/// Why a file of metrics does not read (see [`Unread`]).
pub fn unreadable(path: &str, text: &str) -> Option<Unread> {
    let json = path.to_lowercase().ends_with(".json");
    let (line, column, said) = if json {
        let error = serde_json::from_str::<Value>(text).err()?;
        (error.line(), error.column(), error.to_string())
    } else {
        let error = serde_yaml_ng::from_str::<Value>(text).err()?;
        let (line, column) = error.location().map_or((1, 0), |at| (at.line(), at.column()));
        (line, column, error.to_string())
    };
    // The readers end what they say with the place, which is told apart here.
    let said = said.split(" at line ").next().unwrap_or(&said).trim().to_string();
    let lines: Vec<&str> = text.lines().collect();
    let around = (line.saturating_sub(1).max(1)..=line + 1)
        .filter_map(|number| Some((number, lines.get(number - 1)?.chars().take(200).collect())))
        .collect();
    Some(Unread { language: if json { "JSON" } else { "YAML" }, line, column, said, around })
}

/// Whether more of a metric is better, by what it is called: `Some(true)` for more, `Some(false)` for
/// less, `None` when its name does not say.
pub fn more_is_better(name: &str) -> Option<bool> {
    let lower = name.to_lowercase();
    // The last word of the name is what it measures: "val.loss", "test_accuracy", "f1".
    let words: Vec<&str> =
        lower.split(|letter: char| !letter.is_ascii_alphanumeric()).filter(|word| !word.is_empty()).collect();
    let less = [
        "loss",
        "error",
        "errors",
        "err",
        "mae",
        "mse",
        "rmse",
        "mape",
        "wer",
        "cer",
        "perplexity",
        "latency",
        "time",
        "duration",
        "seconds",
        "ms",
        "failures",
        "failed",
        "regret",
    ];
    let more = [
        "accuracy",
        "acc",
        "f1",
        "precision",
        "recall",
        "auc",
        "roc",
        "bleu",
        "rouge",
        "score",
        "r2",
        "map",
        "ndcg",
        "iou",
        "dice",
        "passed",
        "correct",
        "throughput",
        "top1",
        "top5",
        "em",
    ];
    words.iter().rev().find_map(|word| {
        if less.contains(word) {
            Some(false)
        } else if more.contains(word) {
            Some(true)
        } else {
            None
        }
    })
}

/// One metric on both sides.
#[derive(Debug, PartialEq, Serialize)]
pub struct Row {
    pub name: String,
    pub base: Option<f64>,
    pub task: Option<f64>,
    /// "better", "worse" or "changed" (when its name does not say which way is good); `None` when it is the same.
    pub verdict: Option<&'static str>,
    /// The line of the task's file its key is written on, from 1 (see [`lines`]). `None` when the
    /// task has no such number, or its line cannot be told.
    pub line: Option<usize>,
}

/// The metrics of a file on both sides: the ones that differ, by name as the file is read, and the
/// count of the ones that are the same.
pub fn compare(base: Option<&[(String, f64)]>, task: Option<&[(String, f64)]>) -> (Vec<Row>, usize) {
    let was: BTreeMap<&str, f64> = base.into_iter().flatten().map(|(name, value)| (name.as_str(), *value)).collect();
    let now: BTreeMap<&str, f64> = task.into_iter().flatten().map(|(name, value)| (name.as_str(), *value)).collect();
    let mut rows = Vec::new();
    let mut same = 0;
    for (name, value) in task.into_iter().flatten() {
        match was.get(name.as_str()) {
            Some(before) if before == value => same += 1,
            Some(before) => {
                let verdict = match more_is_better(name) {
                    Some(more) if (value > before) == more => "better",
                    Some(_) => "worse",
                    None => "changed",
                };
                rows.push(Row {
                    name: name.clone(),
                    base: Some(*before),
                    task: Some(*value),
                    verdict: Some(verdict),
                    line: None,
                });
            }
            // With nothing to compare with, a number is only itself.
            None => rows.push(Row { name: name.clone(), base: None, task: Some(*value), verdict: None, line: None }),
        }
    }
    for (name, value) in base.into_iter().flatten().filter(|(name, _)| !now.contains_key(name.as_str())) {
        rows.push(Row { name: name.clone(), base: Some(*value), task: None, verdict: None, line: None });
    }
    (rows, same)
}

/// Gives each number of the task the line its key is written on, where that line is known and the
/// name stands for that one number of the file alone.
fn put_lines(rows: &mut [Row], now: &[(String, f64)], lines: &BTreeMap<String, usize>) {
    for row in rows.iter_mut().filter(|row| row.task.is_some()) {
        let once = now.iter().filter(|(name, _)| *name == row.name).count() == 1;
        row.line = lines.get(&row.name).copied().filter(|_| once);
    }
}

fn text_at(root: &Path, start: Option<&str>, path: &str, most: u64) -> Option<String> {
    let bytes = gitops::bytes_at(root, start?, path).ok().flatten()?;
    (bytes.len() as u64 <= most).then(|| String::from_utf8_lossy(&bytes).into_owned())
}

fn text_now(root: &Path, path: &str, most: u64) -> Option<String> {
    let file = root.join(path);
    let short = std::fs::metadata(&file).is_ok_and(|meta| meta.is_file() && meta.len() <= most);
    short.then(|| std::fs::read(&file).ok()).flatten().map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
}

/// What a column of a table holds on both sides, for the columns that differ in anything.
fn column_rows(base: Option<&Table>, task: Option<&Table>) -> Vec<Value> {
    let names: Vec<&str> = task
        .into_iter()
        .chain(base)
        .flat_map(|table| table.columns.iter().map(|column| column.name.as_str()))
        .fold(Vec::new(), |mut names, name| {
            if !names.contains(&name) {
                names.push(name);
            }
            names
        });
    fn of<'a>(table: Option<&'a Table>, name: &str) -> Option<&'a table::Column> {
        table.and_then(|table| table.columns.iter().find(|column| column.name == name))
    }
    names
        .into_iter()
        .map(|name| {
            let (was, now) = (of(base, name), of(task, name));
            let change = match (was, now) {
                (None, Some(_)) if base.is_some() => Some("added"),
                (Some(_), None) if task.is_some() => Some("removed"),
                (Some(was), Some(now)) if was != now => Some("changed"),
                _ => None,
            };
            json!({ "name": name, "base": was, "task": now, "change": change })
        })
        .collect()
}

/// What the runs of the command that writes the numbers add to reading the files.
#[derive(Debug, Default)]
pub struct Ran {
    /// The command was run from here, on either side: the files git ignores are read as well.
    pub any: bool,
    /// The copy of the base, when the command ran to its end there: its files are the "before".
    pub base: Option<std::path::PathBuf>,
}

/// What the task did to the metrics and the tables of a project. `start` is where its branch left
/// the base, when that is known.
pub fn look(root: &Path, start: Option<&str>, ran: &Ran) -> Result<Value> {
    let touched = match start {
        Some(start) => gitops::changed_since(root, start)?,
        None => Vec::new(),
    };
    let change_of = |path: &str| touched.iter().find(|(one, _)| one == path).map(|(_, change)| *change);

    // The files of metrics: the ones in the folder, and the ones the task removed.
    let (mut paths, listed) = metric_files(root, ran.any);
    let gone =
        touched.iter().filter(|(path, change)| *change == "deleted" && (is_metrics(path) || listed.contains(path)));
    paths.extend(gone.map(|(path, _)| path.clone()));
    // What the run on the base wrote and the task does not have is a file of metrics too.
    if let Some(copy) = &ran.base {
        let there = metric_files(copy, true).0;
        paths.extend(there.into_iter().filter(|path| !paths.contains(path)).collect::<Vec<_>>());
    }
    let mut metrics = Vec::new();
    for path in paths {
        let change = change_of(&path);
        let now_text = text_now(root, &path, MAX_METRICS);
        let now = now_text.as_deref().and_then(|text| numbers(&path, text));
        // A file that is there and does not read is said to be so, not passed over.
        let unread = match (&now_text, &now) {
            (Some(text), None) => unreadable(&path, text),
            _ => None,
        };
        let known = start.is_some_and(|start| gitops::bytes_at(root, start, &path).ok().flatten().is_some());
        let was = match (&ran.base, change) {
            // The command ran on the base: what it wrote there, or left there, is the "before".
            (Some(copy), _) => text_now(copy, &path, MAX_METRICS).and_then(|text| numbers(&path, &text)),
            // A file git keeps and the task did not touch is the same on both sides: it is not read twice.
            (None, None) => now.clone().filter(|_| known),
            (None, Some("added")) => None,
            (None, Some(_)) => text_at(root, start, &path, MAX_METRICS).and_then(|text| numbers(&path, &text)),
        };
        // Where the "before" comes from, when there is one.
        let before = match (&ran.base, &was) {
            (_, None) => None,
            (Some(_), Some(_)) => Some("run"),
            (None, Some(_)) => Some("git"),
        };
        let none = now.as_ref().is_none_or(Vec::is_empty) && was.as_ref().is_none_or(Vec::is_empty);
        if none && unread.is_none() {
            continue;
        }
        let (mut rows, same) = compare(was.as_deref(), now.as_deref());
        if let (Some(text), Some(now)) = (&now_text, &now) {
            put_lines(&mut rows, now, &lines::key_lines(&path, text));
        }
        let mut entry = json!({ "path": path, "change": change, "before": before, "rows": rows, "same": same });
        if let Some(unread) = unread {
            entry["unread"] = json!(unread);
        }
        metrics.push(entry);
    }
    // The ones the task touched come first, then the ones whose numbers differ.
    metrics.sort_by_key(|file| {
        let differs = file["rows"].as_array().is_some_and(|rows| !rows.is_empty());
        (file["change"].is_null(), !differs, file["path"].as_str().map(str::to_string))
    });

    // The tables: only the ones the task wrote, changed or removed.
    let mut tables = Vec::new();
    for (path, change) in touched.iter().filter(|(path, _)| is_table(path)).take(MOST_TABLES) {
        let now = match *change {
            "deleted" => None,
            _ => text_now(root, path, MAX_TABLE).and_then(|text| table::read(path, &text)),
        };
        let was = match *change {
            "added" => None,
            _ => text_at(root, start, path, MAX_TABLE).and_then(|text| table::read(path, &text)),
        };
        if now.is_none() && was.is_none() {
            continue;
        }
        let shape = |table: &Table| json!({ "rows": table.rows, "columns": table.columns.len(), "cut": table.cut });
        tables.push(json!({
            "path": path, "change": change,
            "base": was.as_ref().map(shape), "task": now.as_ref().map(shape),
            "columns": column_rows(was.as_ref(), now.as_ref()),
            "names": now.as_ref().map(|table| table.columns.iter().map(|column| column.name.clone()).collect::<Vec<_>>()),
            "head": now.as_ref().map(|table| table.head.clone()),
        }));
    }
    let note = start.is_none().then_some(
        "This task has no base branch: the numbers are shown as they stand, with nothing to compare them with.",
    );
    Ok(json!({ "metrics": metrics, "tables": tables, "note": note }))
}

/// Whether there is anything to show: the project keeps a file of metrics, the task touched a table,
/// or the project has a command that writes its numbers.
pub fn has_any(root: &Path, start: Option<&str>, command: bool) -> Result<bool> {
    if command || !metric_files(root, false).0.is_empty() {
        return Ok(true);
    }
    let Some(start) = start else { return Ok(false) };
    Ok(gitops::changed_since(root, start)?.iter().any(|(path, _)| is_table(path) || is_metrics(path)))
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

fn side_of(params: &Value) -> Result<&'static str> {
    match params.get("side").and_then(Value::as_str) {
        Some("task") => Ok("task"),
        Some("base") => Ok("base"),
        _ => bail!("Missing parameter: side (task or base)"),
    }
}

fn purpose(side: &str) -> String {
    format!("metrics:{side}")
}

fn command_key(project_id: &str) -> String {
    format!("project.{project_id}.metrics.command")
}

const NO_COMMAND: &str = "Name the command that writes the numbers first.";
const NO_BASE: &str = "This task has no base branch, so there is no base to run the command on.";

fn handle(manager: &Manager, terminals: &Arc<Terminals>, method: &str, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let (place, project_id) = runner::place_of(manager, task_id)?;
    let root = place.root.as_path();
    let data = manager.data_dir();
    let start = crate::infra::start_of(manager, task_id, root)?;
    let own = manager.store().setting(&command_key(&project_id)).ok().flatten().unwrap_or_default();
    let found = run::found(root);
    // The command the project named, or the one found in it until it names one.
    let command =
        Some(own.trim().to_string()).filter(|own| !own.is_empty()).or(found.as_ref().map(|one| one.command.clone()));
    match method {
        "metrics.has" => Ok(json!({ "has": has_any(root, start.as_deref(), command.is_some())? })),
        "metrics.get" => {
            let runs = run::runs(data, task_id);
            let ran =
                Ran { any: runs.task.is_some() || runs.base.is_some(), base: run::base_that_ran(data, task_id, &runs) };
            let mut found_here = look(root, start.as_deref(), &ran)?;
            found_here["run"] = json!({
                "command": command, "own": own, "found": found,
                "task": runs.task, "base": runs.base, "beforeFromRun": ran.base.is_some(),
                "commit": start.as_ref().map(|commit| commit.chars().take(7).collect::<String>()),
            });
            Ok(found_here)
        }
        "metrics.set" => {
            let named = text(params, "command")?.trim();
            manager.store().set_setting(&command_key(&project_id), (!named.is_empty()).then_some(named))?;
            Ok(json!({}))
        }
        "metrics.run" => {
            let side = side_of(params)?;
            let command = command.ok_or_else(|| anyhow!(NO_COMMAND))?;
            if terminals.find(task_id, &purpose(side)).is_some() {
                bail!("It is running already. Stop it first, or wait for it to end.");
            }
            let (cwd, line, commit) = match side {
                "base" => {
                    let start = start.ok_or_else(|| anyhow!(NO_BASE))?;
                    let base = crate::perf::copy_base(root, data, task_id, &start)?;
                    // The copy is given its packages the way the Perf view gives them.
                    let line = match crate::perf::packages_for_base(root, &base, "") {
                        "installs" => format!("{} && {command}", runner::install_command(&base)),
                        _ => command.clone(),
                    };
                    (base, line, Some(start))
                }
                _ => (root.to_path_buf(), command.clone(), None),
            };
            let info = terminals.run(task_id, &cwd, &line, &purpose(side), &place.env)?;
            run::started(data, task_id, side, &line, commit)?;
            Ok(json!({ "termId": info.term_id, "command": line }))
        }
        "metrics.state" => {
            let side = side_of(params)?;
            let state = crate::jobs::run_state(terminals, task_id, &purpose(side), &place.secrets);
            if state["running"] == false
                && let Some(exit) = state["exit"].as_u64()
            {
                run::ended(data, task_id, side, exit as u32)?;
            }
            Ok(state)
        }
        "metrics.stop" => {
            if let Some(info) = terminals.find(task_id, &purpose(side_of(params)?)) {
                terminals.stop(info.term_id)?;
            }
            Ok(json!({}))
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// The commands of the Metrics view. `side` is "task" or "base".
///
/// - `metrics.has { taskId }` says whether there is anything to show.
/// - `metrics.get { taskId }` gives `{ metrics, tables, note, run }`. A file of metrics is
///   `{ path, change, before, rows: [{ name, base, task, verdict, line }], same }`: `rows` are the
///   numbers that differ or stand on one side only, `line` where the key of one is written in the
///   task's file (null when that cannot be told), `same` how many are the same on both, `before`
///   says where the base's numbers come from ("git", or "run" once the command ran on the base). A table is
///   `{ path, change, base, task, columns, names, head }`: `base` and `task` say how many rows and
///   columns it has on each side, `columns` what each column holds on both, `names` and `head` are
///   the first rows of the task's. `run` is `{ command, own, found, task, base, beforeFromRun, commit }`:
///   the command that writes the numbers (the project's own, or the one found in it), and the last
///   run on each side.
/// - `metrics.set { taskId, command }` keeps the project's own command; an empty one forgets it.
/// - `metrics.run { taskId, side }` runs the command in a terminal of the task: in the folder of the
///   task, or in the copy of the base, which is made first.
/// - `metrics.state { taskId, side }` says whether it still runs, how it ended and what it printed.
/// - `metrics.stop { taskId, side }` stops it.
///
/// They read many files, so they run off the event loop.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let (manager, terminals) = (state.manager.clone(), state.terminals.clone());
    let (method, params) = (method.to_string(), params.clone());
    tokio::task::spawn_blocking(move || handle(&manager, &terminals, &method, &params)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_of_metrics_is_told_by_a_name_or_a_place_that_says_results() {
        for path in [
            "metrics.json",
            "results/run-12.json",
            "eval/summary.yaml",
            "reports/quality.yml",
            "models/bert/eval_results.json",
            "scores.JSON",
            "experiments/a/metrics/test.json",
        ] {
            assert!(is_metrics(path), "{path}");
        }
        for path in [
            "package.json",
            "config/settings.yaml",
            "results/notes.md",
            "eval/run.py",
            "node_modules/x/metrics.json",
            ".github/workflows/eval.yml",
            "results/.cache.json",
            "dvc.yaml",
        ] {
            assert!(!is_metrics(path), "{path}");
        }
        assert!(is_table("data/predictions.csv") && is_table("out/rows.JSONL") && is_table("a.tsv"));
        assert!(!is_table("data/predictions.parquet") && !is_table("node_modules/x/a.csv"));
    }

    #[test]
    fn every_number_of_a_file_is_a_metric_named_by_where_it_stands() {
        let json = r#"{ "eval": { "accuracy": 0.91, "loss": 0.3, "labels": ["cat", "dog"] }, "runs": [{ "f1": 0.8 }, { "f1": 0.7 }], "model": "small", "ok": true, "epochs": 3 }"#;
        assert_eq!(
            numbers("metrics.json", json).unwrap(),
            vec![
                ("epochs".to_string(), 3.0),
                ("eval.accuracy".to_string(), 0.91),
                ("eval.loss".to_string(), 0.3),
                ("runs[0].f1".to_string(), 0.8),
                ("runs[1].f1".to_string(), 0.7),
            ],
            "by name within each part, a list in its own order"
        );
        let yaml = "eval:\n  accuracy: 0.91\n  loss: 3.0e-1\nname: small\n";
        assert_eq!(
            numbers("eval/summary.yaml", yaml).unwrap(),
            vec![("eval.accuracy".to_string(), 0.91), ("eval.loss".to_string(), 0.3)]
        );
        assert_eq!(numbers("score.json", "0.5").unwrap(), vec![("value".to_string(), 0.5)]);
        assert_eq!(numbers("metrics.json", "not json"), None);
        assert_eq!(numbers("metrics.json", "{}").unwrap(), Vec::new());
    }

    #[test]
    fn a_file_of_metrics_that_does_not_read_says_where_the_reader_stopped() {
        let json = "{\n  \"runs\": 31,\n  \"wait_ms_p95\": NaN,\n  \"retries\": 0\n}\n";
        let unread = unreadable("reports/queue_metrics.json", json).unwrap();
        assert_eq!((unread.language, unread.line, unread.column), ("JSON", 3, 18));
        assert_eq!(unread.said, "expected value");
        assert_eq!(
            unread.around,
            vec![
                (2, "  \"runs\": 31,".to_string()),
                (3, "  \"wait_ms_p95\": NaN,".to_string()),
                (4, "  \"retries\": 0".to_string())
            ]
        );
        let yaml = unreadable("eval/summary.yaml", "eval:\n  accuracy: 0.9\n bad: [\n").unwrap();
        assert_eq!(unread_brief(&yaml), "YAML 3");
        // What reads, reads: too many numbers make a table, not a broken file.
        assert_eq!(unreadable("metrics.json", "{\"a\": 1}"), None);
        assert_eq!(unreadable("metrics.yaml", "a: 1\n"), None);
    }

    fn unread_brief(unread: &Unread) -> String {
        format!("{} {}", unread.language, unread.line)
    }

    #[test]
    fn whether_more_is_better_is_told_by_the_name_and_left_open_where_it_does_not_say() {
        for name in ["eval.accuracy", "test_acc", "runs[0].f1", "val.AUC", "rouge.score", "top1"] {
            assert_eq!(more_is_better(name), Some(true), "{name}");
        }
        for name in ["eval.loss", "val_loss", "word.error", "rmse", "p95.latency", "train.time"] {
            assert_eq!(more_is_better(name), Some(false), "{name}");
        }
        for name in ["epochs", "rows", "threshold", "model.size", "macro"] {
            assert_eq!(more_is_better(name), None, "{name}");
        }
        // What it measures is the last word that says so: the error of a score is an error.
        assert_eq!(more_is_better("score.error"), Some(false));
    }

    #[test]
    fn the_metrics_that_differ_are_told_better_or_worse_and_the_same_ones_are_counted() {
        let list =
            |pairs: &[(&str, f64)]| pairs.iter().map(|(name, value)| (name.to_string(), *value)).collect::<Vec<_>>();
        let base = list(&[
            ("eval.accuracy", 0.9),
            ("eval.loss", 0.3),
            ("epochs", 3.0),
            ("rows", 100.0),
            ("gone", 1.0),
            ("val.f1", 0.5),
        ]);
        let task = list(&[
            ("eval.accuracy", 0.93),
            ("eval.loss", 0.35),
            ("epochs", 3.0),
            ("rows", 120.0),
            ("val.f1", 0.4),
            ("new.auc", 0.7),
        ]);
        let (rows, same) = compare(Some(&base), Some(&task));
        let told: Vec<_> = rows.iter().map(|row| (row.name.as_str(), row.base, row.task, row.verdict)).collect();
        assert_eq!(
            told,
            vec![
                ("eval.accuracy", Some(0.9), Some(0.93), Some("better")),
                ("eval.loss", Some(0.3), Some(0.35), Some("worse")),
                ("rows", Some(100.0), Some(120.0), Some("changed")),
                ("val.f1", Some(0.5), Some(0.4), Some("worse")),
                ("new.auc", None, Some(0.7), None),
                ("gone", Some(1.0), None, None),
            ]
        );
        assert_eq!(same, 1);
        // A file with no "before": its numbers are only themselves.
        let (rows, same) = compare(None, Some(&task));
        assert!(rows.iter().all(|row| row.base.is_none() && row.verdict.is_none()));
        assert_eq!((rows.len(), same), (6, 0));
    }

    #[test]
    fn a_number_of_the_task_gets_the_line_of_its_key_and_one_of_the_base_alone_gets_none() {
        let base = "{\n  \"eval\": { \"accuracy\": 0.9 },\n  \"gone\": 1\n}\n";
        let task = "{\n  \"eval\": {\n    \"accuracy\": 0.93\n  },\n  \"rows\": 5\n}\n";
        let (was, now) = (numbers("m.json", base).unwrap(), numbers("m.json", task).unwrap());
        let (mut rows, _) = compare(Some(&was), Some(&now));
        put_lines(&mut rows, &now, &lines::key_lines("m.json", task));
        let told: Vec<_> = rows.iter().map(|row| (row.name.as_str(), row.line)).collect();
        assert_eq!(told, vec![("eval.accuracy", Some(3)), ("rows", Some(5)), ("gone", None)]);

        // Two numbers of the task under one name: neither is given a line, wherever the reader puts them.
        let twice = vec![("a.b".to_string(), 1.0), ("a.b".to_string(), 2.0)];
        let (mut rows, _) = compare(None, Some(&twice));
        put_lines(&mut rows, &twice, &BTreeMap::from([("a.b".to_string(), 2)]));
        assert!(rows.iter().all(|row| row.line.is_none()));
    }

    #[test]
    fn the_metrics_a_dvc_file_lists_are_read_wherever_they_are_listed() {
        let dvc = "stages:\n  train:\n    cmd: python train.py\n    metrics:\n      - out/numbers.json:\n          cache: false\n  evaluate:\n    cmd: python eval.py\n    metrics:\n      - out/final.json\nmetrics:\n  - top.json\n";
        let mut listed = dvc_metrics(dvc);
        listed.sort();
        assert_eq!(listed, vec!["out/final.json", "out/numbers.json", "top.json"]);
        assert!(dvc_metrics("not: [yaml").is_empty());
        assert!(dvc_metrics("stages: {}").is_empty());
    }
}
