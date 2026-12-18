//! How much a task's build weighs and how fast its benchmarks run, beside the
//! same for the commit the task's branch left its base at.
//!
//! "It got bigger" and "it got slower" are said of two things: what the task
//! made, and what there was before. The first is in the folder of the task.
//! For the second the core keeps a copy of the project as it was at the fork
//! point, outside the project, and runs the very same command there. Nothing
//! is measured by guessing: a number is shown for what was built or run, and
//! each side is built or run when its button is pressed, in a terminal of the
//! task, where what it prints can be read.
//!
//! - **The size of the build**: the `build` script of a `package.json` (of the
//!   project, or of a folder right under it) writes a folder; its files are
//!   weighed as they are and as a server sends them (see [`size`]).
//! - **Benchmarks**: the `bench…` scripts of a `package.json`, `cargo bench`,
//!   `go test -bench`, or a command the project names itself. What they print
//!   is read for its numbers (see [`bench`]).
//!
//! The copy of the base gets the packages of the task when both ask for the
//! same ones (their lock files are alike), and installs its own when they do
//! not: a package the task added is then seen in the size. The copy is the
//! core's, and is removed when the task is finished for good.

pub mod bench;
pub mod size;

use crate::runner::{self, LOCK_FILES};
use crate::server::AppState;
use crate::tasks::{Manager, now_ms};
use crate::terminals::Terminals;
use anyhow::{Context, Result, anyhow, bail};
use bench::Timing;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;

/// The folders a build is known to write, in the order they are looked for. For `.next`, what a
/// reader's browser loads is under `static`.
const OUT_FOLDERS: [&str; 7] =
    ["dist", "build", "out", ".next/static", ".output/public", "public/build", "storybook-static"];
/// How many folders right under the project are looked into for a `package.json` of their own.
const MOST_FOLDERS: usize = 60;
/// How many Go files are read to see whether any has a benchmark.
const MOST_GO_FILES: usize = 3000;
/// The id of the command a project names itself.
const OWN: &str = "bench::own";
/// How much of what a run printed a terminal is given to show again: its end, when it printed more.
const MOST_SHOWN: usize = 1024 * 1024;

/// Something of a project that can be measured on the task and on the base.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Measure {
    /// "build", "build:ui", "bench::cargo", "bench:ui:bench:parse".
    pub id: String,
    /// The folder it runs in, from the top of the project. Empty for the top itself.
    pub folder: String,
    pub command: String,
}

impl Measure {
    fn is_build(&self) -> bool {
        self.id == "build" || self.id.starts_with("build:")
    }
}

fn scripts_of(folder: &Path) -> Vec<String> {
    let package = std::fs::read_to_string(folder.join("package.json")).ok();
    let package: Option<Value> = package.and_then(|text| serde_json::from_str(&text).ok());
    let scripts = package.as_ref().and_then(|package| package.get("scripts")).and_then(Value::as_object);
    scripts.into_iter().flatten().map(|(name, _)| name.clone()).collect()
}

/// How a script of a `package.json` is started, by the program the project installs with.
fn script_command(folder: &Path, name: &str) -> String {
    match runner::package_manager(folder) {
        "npm" => format!("npm run {name}"),
        manager => format!("{manager} run {name}"),
    }
}

/// The top of a project and the folders right under it that have a `package.json` of their own.
fn package_folders(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    if root.join("package.json").is_file() {
        found.push(String::new());
    }
    let mut under: Vec<String> = std::fs::read_dir(root)
        .into_iter()
        .flatten()
        .flatten()
        .take(MOST_FOLDERS)
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .filter(|name| !name.starts_with('.') && !matches!(name.as_str(), "node_modules" | "vendor" | "target"))
        .filter(|name| root.join(name).join("package.json").is_file())
        .collect();
    under.sort();
    found.extend(under);
    found
}

fn has_go_benchmark(root: &Path) -> bool {
    let walk = ignore::WalkBuilder::new(root).hidden(true).max_depth(Some(8)).build();
    walk.flatten()
        .filter(|entry| entry.file_name().to_string_lossy().ends_with("_test.go"))
        .take(MOST_GO_FILES)
        .any(|entry| std::fs::read_to_string(entry.path()).is_ok_and(|text| text.contains("\nfunc Benchmark")))
}

/// What a project builds and what it benchmarks, found by its files. `own` is the command the
/// project names itself, when it does.
pub fn find(root: &Path, own: &str) -> Vec<Measure> {
    let mut found = Vec::new();
    for folder in package_folders(root) {
        let at = root.join(&folder);
        let scripts = scripts_of(&at);
        if scripts.iter().any(|name| name == "build") {
            let id = if folder.is_empty() { "build".to_string() } else { format!("build:{folder}") };
            found.push(Measure { id, command: script_command(&at, "build"), folder: folder.clone() });
        }
        for name in scripts.iter().filter(|name| name.starts_with("bench")) {
            let id = format!("bench:{folder}:{name}");
            found.push(Measure { id, command: script_command(&at, name), folder: folder.clone() });
        }
    }
    let cargo = std::fs::read_to_string(root.join("Cargo.toml")).unwrap_or_default();
    if !cargo.is_empty() && (root.join("benches").is_dir() || cargo.contains("[[bench]]")) {
        found.push(Measure { id: "bench::cargo".into(), folder: String::new(), command: "cargo bench".into() });
    }
    if root.join("go.mod").is_file() && has_go_benchmark(root) {
        let command = "go test -run '^$' -bench . ./...".to_string();
        found.push(Measure { id: "bench::go".into(), folder: String::new(), command });
    }
    if !own.trim().is_empty() {
        found.push(Measure { id: OWN.into(), folder: String::new(), command: own.trim().to_string() });
    }
    // Builds first, then benchmarks, each in the order they were found.
    found.sort_by_key(|one| !one.is_build());
    found
}

/// The folder a build wrote, from the folder it runs in: the one the project names, or the first of
/// the usual ones that is there.
fn out_folder(at: &Path, named: &str) -> Option<String> {
    let named = named.trim().trim_matches('/');
    if !named.is_empty() {
        return Some(named.to_string());
    }
    OUT_FOLDERS.iter().find(|folder| at.join(folder).is_dir()).map(|folder| folder.to_string())
}

// ---------- the copy of the base ----------

/// Where the core keeps what it knows of a task's measurements, and the copy of its base.
pub(crate) fn home(data: &Path, task_id: &str) -> PathBuf {
    data.join("perf").join(task_id)
}

pub(crate) fn base_folder(data: &Path, task_id: &str) -> PathBuf {
    home(data, task_id).join("base")
}

/// The commit the copy of the base was made of, when there is a copy.
pub(crate) fn base_commit(data: &Path, task_id: &str) -> Option<String> {
    let commit = std::fs::read_to_string(home(data, task_id).join("base.commit")).ok()?;
    base_folder(data, task_id).is_dir().then(|| commit.trim().to_string()).filter(|commit| !commit.is_empty())
}

/// Makes the copy of a project as it was at `commit`, unless that very copy is there already.
///
/// The files come out of git itself (`git archive`), so the copy has what was committed and nothing
/// else: no working copy is registered with the project, and nothing of the task's own changes
/// gets in. A copy of another commit (the branch was moved onto a newer base) is made anew.
pub(crate) fn copy_base(root: &Path, data: &Path, task_id: &str, commit: &str) -> Result<PathBuf> {
    let folder = base_folder(data, task_id);
    if base_commit(data, task_id).as_deref() == Some(commit) {
        return Ok(folder);
    }
    let _ = std::fs::remove_dir_all(&folder);
    std::fs::create_dir_all(&folder)?;
    let mut git = Command::new("git")
        .arg("-C")
        .arg(root)
        .args(["archive", "--format=tar", commit])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("git could not be started to copy the base")?;
    let files = git.stdout.take().ok_or_else(|| anyhow!("git gave no files of the base"))?;
    let unpacked = Command::new("tar").arg("-xf").arg("-").arg("-C").arg(&folder).stdin(files).output();
    let packed = git.wait_with_output()?;
    let unpacked = unpacked.context("tar could not be started to unpack the base")?;
    if !packed.status.success() || !unpacked.status.success() {
        let _ = std::fs::remove_dir_all(&folder);
        let said = [packed.stderr, unpacked.stderr].concat();
        let said = String::from_utf8_lossy(&said);
        bail!("The base could not be copied: {}", said.lines().last().unwrap_or("nothing was said").trim());
    }
    std::fs::write(home(data, task_id).join("base.commit"), commit)?;
    Ok(folder)
}

/// Removes what the core kept for measuring a task. For a task that is finished for good.
pub fn forget(data: &Path, task_id: &str) {
    let _ = std::fs::remove_dir_all(home(data, task_id));
}

/// Whether two folders ask for the same packages: the same lock file with the same text, or, where
/// neither has one, the same `package.json`.
fn same_packages(task: &Path, base: &Path) -> bool {
    let read = |folder: &Path, name: &str| std::fs::read(folder.join(name)).ok();
    let locks: Vec<&str> = LOCK_FILES.iter().map(|(name, _)| *name).collect();
    let any = locks.iter().any(|name| task.join(name).is_file() || base.join(name).is_file());
    match any {
        true => locks.iter().all(|name| read(task, name) == read(base, name)),
        false => read(task, "package.json") == read(base, "package.json"),
    }
}

#[cfg(unix)]
fn link_folder(from: &Path, to: &Path) -> bool {
    std::os::unix::fs::symlink(from, to).is_ok()
}

#[cfg(windows)]
fn link_folder(from: &Path, to: &Path) -> bool {
    std::os::windows::fs::symlink_dir(from, to).is_ok()
}

/// Gives the copy of the base its packages, for a command that runs in `folder`, and says how:
/// "linked" when the task's own were lent to it, "installs" when the command has to install them
/// first, "" when there is nothing to install.
///
/// The packages are lent only when both ask for the very same ones. They are lent for the folder
/// the command runs in and for the top of the project, where a workspace keeps them.
pub(crate) fn packages_for_base(task_root: &Path, base_root: &Path, folder: &str) -> &'static str {
    let mut how = "";
    for place in ["", folder] {
        let (task, base) = (task_root.join(place), base_root.join(place));
        // A package that names nothing to install needs nothing installed.
        let package = std::fs::read_to_string(base.join("package.json")).ok();
        let package: Option<Value> = package.and_then(|text| serde_json::from_str(&text).ok());
        if !package.as_ref().is_some_and(runner::wants_packages) {
            continue;
        }
        if base.join("node_modules").exists() {
            how = if how.is_empty() { "linked" } else { how };
            continue;
        }
        let lent = task.join("node_modules").is_dir()
            && same_packages(&task, &base)
            && link_folder(&task.join("node_modules"), &base.join("node_modules"));
        // The top of a workspace may hold no packages of its own: only the folder of the command decides.
        if lent {
            how = "linked";
        } else if place == folder {
            how = "installs";
        }
    }
    how
}

// ---------- what was measured ----------

/// The results of the benchmarks of a task, as they were last read, by where and which.
#[derive(Debug, Default, Serialize, Deserialize)]
struct Kept {
    runs: BTreeMap<String, KeptRun>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct KeptRun {
    /// When the results were read, in milliseconds.
    at: u64,
    timings: Vec<Timing>,
}

fn kept(data: &Path, task_id: &str) -> Kept {
    let text = std::fs::read_to_string(home(data, task_id).join("results.json")).unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}

fn keep(data: &Path, task_id: &str, key: &str, timings: Vec<Timing>) -> Result<()> {
    let mut all = kept(data, task_id);
    all.runs.insert(key.to_string(), KeptRun { at: now_ms(), timings });
    std::fs::create_dir_all(home(data, task_id))?;
    std::fs::write(home(data, task_id).join("results.json"), serde_json::to_string(&all)?)?;
    Ok(())
}

fn purpose(side: &str, id: &str) -> String {
    format!("perf:{side}:{id}")
}

/// The file all that the last run of something on a side printed is kept in, until it runs there
/// again or the task is finished for good. Its name is the side and the id, with every sign a file
/// name may not have written as its number.
pub(crate) fn output_file(data: &Path, task_id: &str, side: &str, id: &str) -> PathBuf {
    let name: String = id
        .bytes()
        .map(|byte| match byte {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' => (byte as char).to_string(),
            _ => format!("_{byte:02x}"),
        })
        .collect();
    home(data, task_id).join("output").join(format!("{side}-{name}.log"))
}

/// What a terminal is given to show of a run that has ended: a line that says what it is, all the
/// run printed (its end, past [`MOST_SHOWN`]), and a line that says where that ends and the file
/// all of it is kept in: a terminal holds so many lines, and the shell under it can page through
/// the file. The lines of the core's own are dim, so what the run printed stands out.
fn shown_again(printed: &[u8], side: &str, last: Option<&crate::terminals::LastRun>, file: &Path) -> Vec<u8> {
    let on =
        if side == "base" { "on the base (a copy of the project where this branch left it)" } else { "on the task" };
    let how = match last {
        Some(last) => {
            let ended =
                if last.code == 0 { "ended well".to_string() } else { format!("ended with code {}", last.code) };
            format!("$ {}\r\nWhat it printed {on}. It {ended} after {}.", last.command, duration_words(last.took_ms))
        }
        None => format!("What it printed the last time it ran {on}."),
    };
    let cut = printed.len().saturating_sub(MOST_SHOWN);
    let mut said = format!("\x1b[2m{how}\x1b[0m\r\n");
    if cut > 0 {
        said.push_str(&format!("\x1b[2mIts first {} KB are not shown here.\x1b[0m\r\n", cut.div_ceil(1024)));
    }
    said.push_str("\r\n");
    let mut bytes = said.into_bytes();
    bytes.extend_from_slice(&printed[cut..]);
    // Whatever colour or mode the run left the terminal in ends with it.
    bytes.extend_from_slice(b"\x1b[0m");
    if !printed.ends_with(b"\n") {
        bytes.extend_from_slice(b"\r\n");
    }
    let end = format!(
        "\r\n\x1b[2mThat is all it printed. It is kept whole in {} until it runs there again.\x1b[0m\r\n\r\n",
        file.display()
    );
    bytes.extend_from_slice(end.as_bytes());
    bytes
}

/// "6.4 s", "2 min 5 s", "820 ms": how long something ran.
pub(crate) fn duration_words(ms: u64) -> String {
    match ms {
        0..1000 => format!("{ms} ms"),
        1000..60_000 => format!("{:.1} s", ms as f64 / 1000.0),
        _ => format!("{} min {} s", ms / 60_000, (ms % 60_000) / 1000),
    }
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

fn own_key(project_id: &str) -> String {
    format!("project.{project_id}.perf.bench")
}

fn out_key(project_id: &str, id: &str) -> String {
    format!("project.{project_id}.perf.out.{id}")
}

const NO_BASE: &str = "This task has no base branch, so there is nothing to measure it against.";

fn handle(manager: &Manager, terminals: &Arc<Terminals>, method: &str, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let (place, project_id) = runner::place_of(manager, task_id)?;
    let root = place.root.as_path();
    let data = manager.data_dir();
    let setting = |key: &str| manager.store().setting(key).ok().flatten().unwrap_or_default();
    let own = setting(&own_key(&project_id));
    let measures = || find(root, &own);
    let one = |id: &str| {
        measures().into_iter().find(|one| one.id == id).ok_or_else(|| anyhow!("This project has nothing called {id}"))
    };
    match method {
        "perf.has" => Ok(json!({ "has": !measures().is_empty() })),
        "perf.get" => {
            let start = crate::infra::start_of(manager, task_id, root)?;
            let copied = base_commit(data, task_id);
            let base_root = copied.as_ref().map(|_| base_folder(data, task_id));
            let results = kept(data, task_id);
            let mut builds = Vec::new();
            let mut benches = Vec::new();
            for measure in measures() {
                if measure.is_build() {
                    let named = setting(&out_key(&project_id, &measure.id));
                    let at = root.join(&measure.folder);
                    let out = out_folder(&at, &named);
                    let weigh =
                        |top: &Path| out.as_ref().and_then(|out| size::measure(&top.join(&measure.folder).join(out)));
                    let (task, base) = (weigh(root), base_root.as_deref().and_then(weigh));
                    let (changes, more) = match (&base, &task) {
                        (Some(base), Some(task)) => size::compare(base, task),
                        _ => (Vec::new(), 0),
                    };
                    builds.push(json!({
                        "id": measure.id, "folder": measure.folder, "command": measure.command,
                        "out": out, "named": named,
                        "task": task.as_ref().map(size::Measured::told),
                        "base": base.as_ref().map(size::Measured::told),
                        "changes": changes, "more": more
                    }));
                } else {
                    let run = |side: &str| results.runs.get(&purpose(side, &measure.id));
                    let (task, base) = (run("task"), run("base"));
                    let none = Vec::new();
                    let rows =
                        bench::compare(base.map_or(&none, |run| &run.timings), task.map_or(&none, |run| &run.timings));
                    benches.push(json!({
                        "id": measure.id, "folder": measure.folder, "command": measure.command,
                        "taskAt": task.map(|run| run.at), "baseAt": base.map(|run| run.at), "rows": rows
                    }));
                }
            }
            let short = |commit: &String| commit.chars().take(7).collect::<String>();
            Ok(json!({
                "base": {
                    "commit": start.as_ref().map(short),
                    "copied": copied.as_ref().map(short),
                    "note": start.is_none().then_some(NO_BASE),
                },
                "builds": builds, "benches": benches, "own": own
            }))
        }
        "perf.set" => {
            if let Some(command) = params.get("bench").and_then(Value::as_str) {
                let command = command.trim();
                manager.store().set_setting(&own_key(&project_id), (!command.is_empty()).then_some(command))?;
            }
            if let Some(out) = params.get("out").and_then(Value::as_str) {
                let id = text(params, "id")?;
                let out = out.trim().trim_matches('/');
                let outside = Path::new(out).components().any(|part| !matches!(part, std::path::Component::Normal(_)));
                if outside {
                    bail!("The folder a build writes is named from the folder the build runs in, without \"..\".");
                }
                manager.store().set_setting(&out_key(&project_id, id), (!out.is_empty()).then_some(out))?;
            }
            Ok(json!({}))
        }
        "perf.run" => {
            let side = side_of(params)?;
            let measure = one(text(params, "id")?)?;
            if terminals.find(task_id, &purpose(side, &measure.id)).is_some() {
                bail!("It is running already. Stop it first, or wait for it to end.");
            }
            let (top, command) = match side {
                "base" => {
                    let start = crate::infra::start_of(manager, task_id, root)?.ok_or_else(|| anyhow!(NO_BASE))?;
                    let base = copy_base(root, data, task_id, &start)?;
                    let command = match packages_for_base(root, &base, &measure.folder) {
                        "installs" => {
                            format!("{} && {}", runner::install_command(&base.join(&measure.folder)), measure.command)
                        }
                        _ => measure.command.clone(),
                    };
                    (base, command)
                }
                _ => (root.to_path_buf(), measure.command.clone()),
            };
            let cwd = top.join(&measure.folder);
            if !cwd.is_dir() {
                bail!("The base has no folder {}: what runs there is new in this task.", measure.folder);
            }
            let record = output_file(data, task_id, side, &measure.id);
            let info =
                terminals.run_recorded(task_id, &cwd, &command, &purpose(side, &measure.id), &place.env, &record)?;
            Ok(json!({ "termId": info.term_id, "command": command }))
        }
        "perf.output" => {
            let side = side_of(params)?;
            let id = text(params, "id")?;
            let key = purpose(side, id);
            if terminals.find(task_id, &key).is_some() {
                bail!("It is still running: what it prints is on show here as it prints it.");
            }
            let file = output_file(data, task_id, side, id);
            let printed =
                std::fs::read(&file).map_err(|_| anyhow!("Nothing it printed is kept any more. Run it again."))?;
            let shown = shown_again(&printed, side, terminals.last_run(task_id, &key).as_ref(), &file);
            // In the folder the command runs in on the task, which is where the user works.
            let folder = one(id).map(|measure| root.join(measure.folder)).ok().filter(|folder| folder.is_dir());
            let info = terminals.open_after(task_id, &folder.unwrap_or_else(|| root.to_path_buf()), 120, 30, shown)?;
            Ok(json!({ "termId": info.term_id }))
        }
        "perf.state" => {
            let side = side_of(params)?;
            let id = text(params, "id")?;
            let key = purpose(side, id);
            let mut state = crate::jobs::run_state(terminals, task_id, &key, &place.secrets);
            // A benchmark that has ended is read for its numbers once, from all it printed.
            let ended = state["running"] == false && state["exit"].is_number();
            if ended && !id.starts_with("build") {
                let printed = terminals.last_output(task_id, &key).unwrap_or_default();
                let timings = bench::parse(&printed);
                state["results"] = json!(timings.len());
                if !timings.is_empty() {
                    keep(data, task_id, &key, timings)?;
                }
            }
            Ok(state)
        }
        "perf.stop" => {
            if let Some(info) = terminals.find(task_id, &purpose(side_of(params)?, text(params, "id")?)) {
                terminals.stop(info.term_id)?;
            }
            Ok(json!({}))
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// The commands of the Perf view. `side` is "task" or "base".
///
/// - `perf.has { taskId }` says whether the project has anything to measure.
/// - `perf.get { taskId }` gives `{ base: { commit, copied, note }, builds, benches, own }`. A build is
///   `{ id, folder, command, out, named, task, base, changes, more }`: `task` and `base` are what the
///   folder `out` weighs on each side (`null` until it was built there), `changes` what differs most.
///   A benchmark is `{ id, folder, command, taskAt, baseAt, rows }`, with the results of both sides
///   side by side. `own` is the benchmark command the project names itself.
/// - `perf.set { taskId, bench }` keeps that command; `perf.set { taskId, id, out }` names the folder a
///   build writes, for a project that uses none of the usual ones.
/// - `perf.run { taskId, id, side }` builds or runs it in a terminal of the task: in the folder of the
///   task, or in the copy of the base, which is made first.
/// - `perf.state { taskId, id, side }` says whether it still runs, how it ended and what it printed,
///   when it was started (`startedAt`) and how long it ran (`tookMs`, from its start to its end, once
///   it has ended); for a benchmark that ended, `results` is how many numbers were read from it.
/// - `perf.output { taskId, id, side }` opens a shell of the task whose terminal begins with all
///   that the last run there printed (kept in a file as it ran), and gives its `termId`.
/// - `perf.stop { taskId, id, side }` stops it.
///
/// They read and weigh many files, so they run off the event loop.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let (manager, terminals) = (state.manager.clone(), state.terminals.clone());
    let (method, params) = (method.to_string(), params.clone());
    tokio::task::spawn_blocking(move || handle(&manager, &terminals, &method, &params)).await?
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("ae-perf-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn write(&self, file: &str, text: &str) {
            let path = self.0.join(file);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn told(found: &[Measure]) -> Vec<(&str, &str, &str)> {
        found.iter().map(|one| (one.id.as_str(), one.folder.as_str(), one.command.as_str())).collect()
    }

    #[test]
    fn what_a_project_builds_and_benchmarks_is_found_by_its_files() {
        let project = Folder::new("find");
        assert!(find(&project.0, "").is_empty());
        project.write("package.json", r#"{ "scripts": { "dev": "vite", "build": "vite build", "bench": "vitest bench", "bench:parse": "node bench/parse.js", "test": "vitest" } }"#);
        project.write("ui/package.json", r#"{ "scripts": { "build": "vite build" } }"#);
        project.write("ui/pnpm-lock.yaml", "");
        project.write("docs/package.json", r#"{ "scripts": { "start": "serve" } }"#);
        project.write("node_modules/x/package.json", r#"{ "scripts": { "build": "x" } }"#);
        project.write(".cache/package.json", r#"{ "scripts": { "build": "x" } }"#);
        assert_eq!(
            told(&find(&project.0, "")),
            vec![
                ("build", "", "npm run build"),
                ("build:ui", "ui", "pnpm run build"),
                ("bench::bench", "", "npm run bench"),
                ("bench::bench:parse", "", "npm run bench:parse"),
            ]
        );

        // Rust and Go, and a command of the project's own.
        project.write("Cargo.toml", "[package]\nname = \"shop\"\n\n[[bench]]\nname = \"parse\"\nharness = false\n");
        project.write("go.mod", "module example.com/shop\n");
        project.write("parse/parse_test.go", "package parse\n\nfunc TestParse(t *testing.T) {}\n");
        let found = find(&project.0, "  hyperfine 'node build.js' ");
        assert_eq!(
            told(&found)[4..],
            [("bench::cargo", "", "cargo bench"), ("bench::own", "", "hyperfine 'node build.js'")],
            "a test is no benchmark"
        );
        project.write("parse/bench_test.go", "package parse\n\nfunc BenchmarkParse(b *testing.B) {}\n");
        assert!(told(&find(&project.0, "")).contains(&("bench::go", "", "go test -run '^$' -bench . ./...")));
    }

    #[test]
    fn what_a_run_printed_is_kept_in_a_file_named_by_its_side_and_its_id() {
        let data = Path::new("/data");
        let named = |id: &str| output_file(data, "t1", "base", id).file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(named("build"), "base-build.log");
        assert_eq!(named("build:ui"), "base-build_3aui.log");
        assert_eq!(named("bench:web/app:bench_x"), "base-bench_3aweb_2fapp_3abench_5fx.log");
        assert_ne!(named("a_3ab"), named("a:b"), "no two ids share a file");
        assert_eq!(output_file(data, "t1", "task", "build").parent().unwrap(), Path::new("/data/perf/t1/output"));
    }

    #[test]
    fn a_run_is_shown_again_with_what_it_was_and_how_it_ended_around_all_it_printed() {
        let file = Path::new("/data/perf/t1/output/task-build.log");
        let last =
            crate::terminals::LastRun { code: 2, command: "npm run build".into(), started_at: 1, took_ms: 6_420 };
        let shown =
            String::from_utf8(shown_again(b"\x1b[31merror\x1b[0m TS2339\r\nFound 1 error", "task", Some(&last), file))
                .unwrap();
        assert_eq!(
            crate::terminals::strip_codes(&shown),
            "$ npm run build\r\nWhat it printed on the task. It ended with code 2 after 6.4 s.\r\n\r\nerror TS2339\r\nFound 1 error\r\n\r\nThat is all it printed. It is kept whole in /data/perf/t1/output/task-build.log until it runs there again.\r\n\r\n"
        );
        assert!(shown.contains("\x1b[31merror"), "the colours it printed in are kept");

        // Printed more than a terminal is given: the end, and where all of it is.
        let long = vec![b'x'; MOST_SHOWN + 3000];
        let shown = String::from_utf8(shown_again(&long, "base", None, file)).unwrap();
        let plain = crate::terminals::strip_codes(&shown);
        assert!(plain.starts_with(
            "What it printed the last time it ran on the base (a copy of the project where this branch left it).\r\nIts first 3 KB are not shown here.\r\n\r\nxxx"
        ));
        assert_eq!(plain.matches('x').count(), MOST_SHOWN);
    }

    #[test]
    fn how_long_a_run_took_is_said_in_the_unit_that_suits_it() {
        assert_eq!(duration_words(820), "820 ms");
        assert_eq!(duration_words(6_420), "6.4 s");
        assert_eq!(duration_words(59_990), "60.0 s");
        assert_eq!(duration_words(125_000), "2 min 5 s");
    }

    #[test]
    fn the_folder_a_build_wrote_is_the_one_the_project_names_or_the_first_usual_one() {
        let project = Folder::new("out");
        assert_eq!(out_folder(&project.0, ""), None);
        project.write("build/index.html", "");
        project.write(".next/static/chunks/a.js", "");
        assert_eq!(out_folder(&project.0, "").as_deref(), Some("build"));
        project.write("dist/index.html", "");
        assert_eq!(out_folder(&project.0, "").as_deref(), Some("dist"));
        assert_eq!(
            out_folder(&project.0, " /public/assets/ ").as_deref(),
            Some("public/assets"),
            "named, there or not"
        );
    }

    #[test]
    fn the_base_is_lent_the_packages_of_the_task_only_when_both_ask_for_the_same() {
        let task = Folder::new("packages-task");
        let base = Folder::new("packages-base");
        for side in [&task, &base] {
            side.write("package.json", r#"{ "dependencies": { "left-pad": "1.0.0" } }"#);
            side.write("package-lock.json", r#"{ "lockfileVersion": 3 }"#);
        }
        // The task has nothing installed: the base installs its own.
        assert_eq!(packages_for_base(&task.0, &base.0, ""), "installs");
        task.write("node_modules/left-pad/index.js", "");
        assert!(same_packages(&task.0, &base.0));
        assert_eq!(packages_for_base(&task.0, &base.0, ""), "linked");
        assert!(base.0.join("node_modules/left-pad/index.js").is_file(), "the task's own packages, through a link");
        assert_eq!(packages_for_base(&task.0, &base.0, ""), "linked", "asked again, they are there already");

        // The task added a package: its lock file differs, and the base must not be built with it.
        let grown = Folder::new("packages-grown");
        grown.write("package.json", r#"{ "dependencies": { "left-pad": "1.0.0", "charts": "2.0.0" } }"#);
        grown.write("package-lock.json", r#"{ "lockfileVersion": 3, "charts": true }"#);
        grown.write("node_modules/charts/index.js", "");
        let other = Folder::new("packages-other");
        other.write("package.json", r#"{ "dependencies": { "left-pad": "1.0.0" } }"#);
        other.write("package-lock.json", r#"{ "lockfileVersion": 3 }"#);
        assert!(!same_packages(&grown.0, &other.0));
        assert_eq!(packages_for_base(&grown.0, &other.0, ""), "installs");
        assert!(!other.0.join("node_modules").exists());

        // Something that is no package at all needs nothing, and neither does one that names nothing to install.
        let plain = Folder::new("packages-plain");
        assert_eq!(packages_for_base(&plain.0, &plain.0, ""), "");
        plain.write("package.json", r#"{ "scripts": { "build": "node build.mjs" } }"#);
        assert_eq!(packages_for_base(&plain.0, &plain.0, ""), "");
    }
}
