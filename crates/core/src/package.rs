//! A package in the Preview: a library or a command-line tool, whose users are
//! other people's code and other people's shells.
//!
//! For them "what does it look like" has two answers, and both are here.
//!
//! - **What it hands out.** The files the task touched are read as they were
//!   where the branch left its base and as they are, and what each hands out
//!   to the code that uses it is compared (see [`surface`]): what was taken
//!   away, what changed its signature, what moved to another file, what is new.
//! - **The examples of its README.** The blocks of commands a reader would
//!   paste into a shell (see [`examples`]), each to be run in a terminal of the
//!   task, with what it prints.
//!
//! Reading runs nothing. An example runs when its button is pressed, and one
//! that reaches outside the project (it installs, publishes, removes, asks to
//! be an administrator) has to be asked for twice.

pub mod examples;
pub mod surface;

use crate::gitops;
use crate::runner;
use crate::server::AppState;
use crate::tasks::Manager;
use crate::terminals::Terminals;
use anyhow::{Result, anyhow, bail};
use examples::Example;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use surface::Change;

/// How many changed files are read, and how long one may be.
const MOST_FILES: usize = 300;
const MAX_FILE: u64 = 1024 * 1024;
/// The names a README goes by, in the order they are looked for.
const READMES: [&str; 4] = ["README.md", "readme.md", "Readme.md", "README.markdown"];

fn readme_of(root: &Path) -> Option<&'static str> {
    READMES.iter().copied().find(|name| root.join(name).is_file())
}

/// The examples of the project's README, with the ones the task wrote marked. `start` is where the
/// task's branch left its base, when that is known.
pub fn examples_of(root: &Path, start: Option<&str>) -> (Option<&'static str>, Vec<Example>) {
    let Some(name) = readme_of(root) else { return (None, Vec::new()) };
    let now = std::fs::read_to_string(root.join(name)).unwrap_or_default();
    let before = start.and_then(|start| gitops::bytes_at(root, start, name).ok().flatten());
    let before = before.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
    // A README the task wrote itself is new from its first line: every example in it is the task's.
    let base = start.map(|_| before.unwrap_or_default());
    (Some(name), examples::examples(&now, base.as_deref()))
}

/// What the task changed in what the files of the project hand out, and how many files were read for it.
pub fn surface_of(root: &Path, start: &str) -> Result<(Vec<Change>, usize)> {
    let mut changes = Vec::new();
    let mut read = 0;
    for (path, change) in gitops::changed_since(root, start)? {
        if surface::is_aside(&path) || read >= MOST_FILES {
            continue;
        }
        let before = match change {
            "added" => None,
            _ => gitops::bytes_at(root, start, &path)?.filter(|bytes| bytes.len() as u64 <= MAX_FILE),
        };
        let file = root.join(&path);
        let short = std::fs::metadata(&file).is_ok_and(|meta| meta.len() <= MAX_FILE);
        let after = match change {
            "deleted" => None,
            _ if short => std::fs::read(&file).ok(),
            _ => None,
        };
        let items = |bytes: Option<Vec<u8>>| match bytes {
            Some(bytes) => surface::items(&path, &String::from_utf8_lossy(&bytes)),
            None => Some(Vec::new()),
        };
        // A language that is not read gives nothing to compare.
        let (Some(was), Some(now)) = (items(before), items(after)) else { continue };
        read += 1;
        changes.extend(surface::compare(&path, &was, &now));
    }
    surface::settle_moves(&mut changes);
    Ok((changes, read))
}

fn purpose(id: &str) -> String {
    format!("example:{id}")
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

const NO_BASE: &str = "This task has no base branch, so what it changed in what the code hands out cannot be told.";

fn handle(manager: &Manager, terminals: &Arc<Terminals>, method: &str, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let (place, _) = runner::place_of(manager, task_id)?;
    let root = place.root.as_path();
    let start = crate::infra::start_of(manager, task_id, root)?;
    match method {
        "package.has" => {
            let (_, examples) = examples_of(root, start.as_deref());
            let touched = match &start {
                Some(start) if examples.is_empty() => !surface_of(root, start)?.0.is_empty(),
                _ => false,
            };
            Ok(json!({ "has": !examples.is_empty() || touched }))
        }
        "package.get" => {
            let (readme, examples) = examples_of(root, start.as_deref());
            let (changes, files) = match &start {
                Some(start) => surface_of(root, start)?,
                None => (Vec::new(), 0),
            };
            Ok(json!({
                "readme": readme, "examples": examples,
                "changes": changes, "files": files, "note": start.is_none().then_some(NO_BASE)
            }))
        }
        "package.run" => {
            let id = text(params, "id")?;
            let (_, examples) = examples_of(root, start.as_deref());
            let example = examples
                .into_iter()
                .find(|one| one.id == id)
                .ok_or_else(|| anyhow!("The README has no such example any more. Look again."))?;
            // One that reaches outside the project is run only when it was asked for knowingly.
            if let Some(why) = example.danger
                && params.get("sure").and_then(Value::as_bool) != Some(true)
            {
                bail!("{why} Ask for it once more to run it all the same.");
            }
            if terminals.find(task_id, &purpose(id)).is_some() {
                bail!("It is running already. Stop it first, or wait for it to end.");
            }
            let info = terminals.run(task_id, root, &example.script, &purpose(id), &place.env)?;
            Ok(json!({ "termId": info.term_id }))
        }
        "package.state" => {
            Ok(crate::jobs::run_state(terminals, task_id, &purpose(text(params, "id")?), &place.secrets))
        }
        "package.stop" => {
            if let Some(info) = terminals.find(task_id, &purpose(text(params, "id")?)) {
                terminals.stop(info.term_id)?;
            }
            Ok(json!({}))
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// The commands of the Package view.
///
/// - `package.has { taskId }` says whether there is anything to show: the README has examples, or the
///   task changed what the code hands out.
/// - `package.get { taskId }` gives `{ readme, examples, changes, files, note }`. An example is
///   `{ id, heading, script, danger, new }`. A change is `{ path, name, kind, change, level, before,
///   after, to }`: `change` is "removed", "changed", "moved" or "added", `level` is "breaking",
///   "careful" or "safe". `files` is how many of the files the task touched were read.
/// - `package.run { taskId, id, sure? }` runs an example in a terminal of the task, from the top of the
///   project. One with a `danger` runs only with `sure: true`.
/// - `package.state { taskId, id }` says whether it still runs, how it ended and what it printed.
/// - `package.stop { taskId, id }` stops it.
///
/// They read many files, so they run off the event loop.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let (manager, terminals) = (state.manager.clone(), state.terminals.clone());
    let (method, params) = (method.to_string(), params.clone());
    tokio::task::spawn_blocking(move || handle(&manager, &terminals, &method, &params)).await?
}
