//! The tests of a task, run from the code: one test, a group, a file, every test, or the ones
//! that failed the last time. Each test keeps how it last went.
//!
//! Where the tests are is read from the text of a file (`find`); which program runs them, how it
//! is asked and what it answers is in `runners`. A run is one or more commands of the project's
//! own runner, started the way a check is (see `checks`), one after another. What they print is
//! kept, and what they say of each test becomes that test's verdict.
//!
//! A verdict is about the files as they were when the run started. Once the file of the test
//! changes, or a file that is not a file of tests does, the verdict is old: it is still shown,
//! and said to be from before the change. It goes away when the test passes on a new run, when
//! the test is no longer in its file, or when the file is gone.
//!
//! The verdicts are kept for as long as the core runs. No model is asked for any of this, and
//! nothing is sent to the task's agent.

pub mod find;
pub mod runners;

use crate::checks::{Run, spawn_command, tail_of, wait_for};
use crate::tasks::{Manager, now_ms};
use anyhow::{Result, bail};
use find::Language;
use runners::{Kind, Outcome, Runner, State, Step, Wanted};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

/// How much of what a run printed is kept: its end, where the summary is.
const KEPT_BYTES: usize = 200 * 1024;

/// How a test went the last time it was run.
#[derive(Debug, Clone)]
struct Verdict {
    runner: Kind,
    state: State,
    message: String,
    detail: String,
    /// The line it failed at, when the runner told one.
    line: Option<usize>,
    /// The line the test started on in the file as it was run.
    test_line: Option<usize>,
    ms: Option<u64>,
    /// When the run it is from started.
    at: u64,
}

/// One run of tests: its commands, one after another.
struct TestRun {
    started_at: u64,
    /// What was asked for. Nothing: every test of the project.
    wanted: Vec<Wanted>,
    /// The commands that were started so far.
    commands: Mutex<Vec<String>>,
    /// What the commands that ended printed.
    printed: Mutex<String>,
    /// The command that is running now.
    current: Mutex<Option<Arc<Run>>>,
    /// The worst exit code and how long it all took, once it has ended. A stopped run has neither.
    ended: Mutex<Option<(i32, u64)>>,
    stopped: AtomicBool,
    /// What kept the run from telling how the tests went, in a sentence.
    problem: Mutex<Option<String>>,
}

impl TestRun {
    fn running(&self) -> bool {
        self.ended.lock().unwrap().is_none() && !self.stopped.load(Ordering::SeqCst)
    }
}

/// The verdicts of one task, by file and by the whole name of the test.
type Verdicts = BTreeMap<(String, String), Verdict>;

/// The tests of every task: the newest run of each, and how each test last went.
#[derive(Default)]
pub struct Tests {
    runs: Mutex<HashMap<String, Arc<TestRun>>>,
    /// By task, then by file and the whole name of the test. An empty name is the file itself.
    verdicts: Mutex<HashMap<String, Verdicts>>,
    /// When a file of each task that is not a file of tests last changed.
    code_changed: Mutex<HashMap<String, u64>>,
}

/// When a file was last written, in milliseconds since 1970. `None` when it is not there.
fn written_at(file: &Path) -> Option<u64> {
    let modified = std::fs::metadata(file).ok().filter(|meta| meta.is_file())?.modified().ok()?;
    Some(modified.duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as u64))
}

/// Whether a file holds tests and nothing else. A change to one says nothing about the tests of
/// other files. A file of Rust holds its tests beside the code they test, so it is not one.
fn only_tests(path: &str) -> bool {
    Language::of(path) != Some(Language::Rust) && find::named_as_tests(path)
}

impl Tests {
    /// Notes that files of a task changed. Files that are as they were (a file that was only
    /// accepted in the review, say) make no verdict old: the time each was written is what counts.
    pub fn note_change(&self, task_id: &str, root: &Path, paths: &[String]) {
        let newest = paths
            .iter()
            .filter(|path| !only_tests(path))
            .map(|path| written_at(&root.join(path)).unwrap_or_else(now_ms))
            .max();
        if let Some(newest) = newest {
            let mut changed = self.code_changed.lock().unwrap();
            let had = changed.entry(task_id.to_string()).or_insert(0);
            *had = (*had).max(newest);
        }
    }

    /// The program of a task's tests that is running right now, for whoever counts what a task takes.
    pub(crate) fn running(&self, task_id: &str) -> Option<u32> {
        let run = self.runs.lock().unwrap().get(task_id).cloned()?;
        let current = run.current.lock().unwrap().clone()?;
        // Copied out here, so the lock is let go before `current` is.
        let pid: Option<u32> = *current.pid.lock().unwrap();
        pid
    }

    /// Stops the tests of a task, or of every task. Nothing a run started may outlive it.
    pub fn stop(&self, task_id: Option<&str>) {
        let runs: Vec<Arc<TestRun>> = self
            .runs
            .lock()
            .unwrap()
            .iter()
            .filter(|(task, _)| task_id.is_none_or(|id| id == *task))
            .map(|(_, run)| run.clone())
            .collect();
        for run in runs {
            run.stopped.store(true, Ordering::SeqCst);
            if let Some(current) = run.current.lock().unwrap().as_ref() {
                current.stop();
            }
        }
    }

    /// Writes down what a command said of the tests it ran.
    fn record(&self, task_id: &str, step: &Step, outcomes: Vec<Outcome>, at: u64) {
        let mut all = self.verdicts.lock().unwrap();
        let verdicts = all.entry(task_id.to_string()).or_default();
        if !step.partial {
            // Every test of these files was run: one that was not heard of is not there any more.
            let ran: Vec<&str> =
                step.files.iter().map(String::as_str).chain(outcomes.iter().map(|one| one.path.as_str())).collect();
            verdicts.retain(|(path, _), _| !ran.contains(&path.as_str()));
        }
        for outcome in outcomes {
            if !outcome.name.is_empty() {
                // A file whose test ran is a file that loads.
                verdicts.remove(&(outcome.path.clone(), String::new()));
            }
            verdicts.insert(
                (outcome.path, outcome.name),
                Verdict {
                    runner: step.kind,
                    state: outcome.state,
                    message: outcome.message,
                    detail: outcome.detail,
                    line: outcome.line,
                    test_line: outcome.test_line,
                    ms: outcome.ms,
                    at,
                },
            );
        }
    }
}

impl Manager {
    /// The folder of a task and the folder of its project, where an environment of Python may be.
    fn test_place(&self, task_id: &str) -> Result<(PathBuf, Option<PathBuf>)> {
        let task = self.store().task(task_id)?;
        let project = self.store().project(&task.project_id).ok().map(|project| PathBuf::from(project.path));
        Ok((PathBuf::from(task.cwd), project))
    }

    /// The tests of one file of a task, with the runner that would run them. `text` is the file
    /// as the editor has it; without it the file is read.
    pub fn tests_find(&self, task_id: &str, path: &str, text: Option<&str>) -> Result<Value> {
        let (root, project) = self.test_place(task_id)?;
        let Some(path) = crate::review::relative_to(&root, path) else {
            bail!("That path is outside the task's folder")
        };
        // A file with no runner has no tests to run, whatever its text says.
        let Some(runner) = runners::runner_for(&root, project.as_deref(), &path) else {
            return Ok(json!({ "runner": null, "tests": [] }));
        };
        let read;
        let text = match text {
            Some(text) => text,
            None => {
                read = std::fs::read_to_string(root.join(&path)).unwrap_or_default();
                &read
            }
        };
        Ok(json!({
            "runner": runner.kind.name(),
            "separator": Language::of(&path).map(Language::separator),
            "tests": find::tests_in(&path, text),
        }))
    }

    /// How the tests of a task went the last time each was run here: how many passed and how
    /// many failed. A file whose tests are not named one by one counts as one. `None` before any
    /// was run.
    pub(crate) fn tests_tally(&self, task_id: &str) -> Option<(usize, usize)> {
        let all = self.tests.verdicts.lock().unwrap();
        let verdicts = all.get(task_id)?;
        let named: std::collections::HashSet<&str> =
            verdicts.keys().filter(|(_, name)| !name.is_empty()).map(|(path, _)| path.as_str()).collect();
        let (mut passed, mut failed) = (0, 0);
        for ((path, name), verdict) in verdicts {
            // A file's own verdict stands for its tests only where they are not named.
            if name.is_empty() && named.contains(path.as_str()) {
                continue;
            }
            match verdict.state {
                State::Passed => passed += 1,
                State::Failed => failed += 1,
                State::Skipped => {}
            }
        }
        (passed + failed > 0).then_some((passed, failed))
    }

    /// The tests that were run in a task and how each went, the failed ones first; and the run
    /// that is under way, or the last one.
    pub fn tests_state(&self, task_id: &str) -> Result<Value> {
        let (root, project) = self.test_place(task_id)?;
        // The run is looked at before the verdicts: a run that is seen to have ended has written all
        // its verdicts down by then, so what is told of the run and of the tests fits together.
        let run = self.tests.runs.lock().unwrap().get(task_id).cloned();
        let run = run.map(|run| {
            let ended = *run.ended.lock().unwrap();
            let mut printed = run.printed.lock().unwrap().clone();
            if let Some(current) = run.current.lock().unwrap().as_ref() {
                printed.push_str(&current.plain_output());
            }
            let wanted: Vec<Value> = run
                .wanted
                .iter()
                .map(|one| json!({ "path": one.path, "name": one.name, "group": one.group }))
                .collect();
            json!({
                "state": if ended.is_some() {
                    "ended"
                } else if run.stopped.load(Ordering::SeqCst) {
                    "stopped"
                } else {
                    "running"
                },
                "at": run.started_at,
                "all": run.wanted.is_empty(),
                "wanted": wanted,
                "commands": *run.commands.lock().unwrap(),
                "exitCode": ended.map(|(code, _)| code),
                "ms": ended.map(|(_, ms)| ms),
                "problem": *run.problem.lock().unwrap(),
                "tail": tail_of(&printed),
            })
        });
        let code_changed = self.tests.code_changed.lock().unwrap().get(task_id).copied().unwrap_or(0);
        let known = self.tests.verdicts.lock().unwrap().get(task_id).cloned().unwrap_or_default();
        let mut gone: Vec<(String, String)> = Vec::new();
        let mut found: HashMap<String, Vec<find::Found>> = HashMap::new();
        let mut tests: Vec<Value> = Vec::new();
        let mut failed = 0;
        for ((path, name), verdict) in &known {
            // A test of a file that is gone is gone with it.
            let Some(written) = written_at(&root.join(path)) else {
                gone.push((path.clone(), name.clone()));
                continue;
            };
            let own_changed = written > verdict.at;
            let (mut line, mut test_line) = (verdict.line, verdict.test_line);
            if own_changed {
                // The file reads another way now: the test may stand elsewhere, or be gone from it.
                let now = found.entry(path.clone()).or_insert_with(|| {
                    find::tests_in(path, &std::fs::read_to_string(root.join(path)).unwrap_or_default())
                });
                line = None;
                match now.iter().find(|test| !test.group && test.name == *name) {
                    Some(test) => test_line = Some(test.line),
                    None if verdict.test_line.is_some() => {
                        gone.push((path.clone(), name.clone()));
                        continue;
                    }
                    None => {}
                }
            }
            if verdict.state == State::Failed {
                failed += 1;
            }
            let separator = Language::of(path).map_or("::", Language::separator);
            tests.push(json!({
                "path": path,
                "name": name,
                "title": name.rsplit(separator).next().unwrap_or(name),
                "runner": verdict.runner.name(),
                "state": verdict.state.word(),
                // A verdict from before the files last changed says nothing about them now.
                "stale": own_changed || code_changed > verdict.at,
                "message": verdict.message,
                "detail": verdict.detail,
                "line": line.or(test_line).unwrap_or(1),
                "failedAt": line,
                "testLine": test_line,
                "ms": verdict.ms,
                "at": verdict.at,
            }));
        }
        if !gone.is_empty()
            && let Some(verdicts) = self.tests.verdicts.lock().unwrap().get_mut(task_id)
        {
            for key in &gone {
                // A run that ended meanwhile may have said something new of the same test: that stays.
                if verdicts.get(key).map(|now| now.at) == known.get(key).map(|then| then.at) {
                    verdicts.remove(key);
                }
            }
        }
        // Failed ones first; then as the files and the lines go.
        tests.sort_by_key(|test| {
            (
                test["state"] != "failed",
                test["path"].as_str().map(str::to_string),
                test["testLine"].as_u64().unwrap_or(0),
            )
        });

        let runners: Vec<&str> =
            runners::runners_in(&root, project.as_deref()).iter().map(|runner| runner.kind.name()).collect();
        Ok(json!({ "tests": tests, "failed": failed, "run": run, "runners": runners }))
    }

    /// Starts a run of a task's tests: one test or group of a file, a file, the tests that failed
    /// the last time, or with none of these every test of the project.
    pub fn tests_run(
        self: &Arc<Self>,
        task_id: &str,
        path: Option<&str>,
        name: Option<&str>,
        group: bool,
        failed: bool,
    ) -> Result<()> {
        let (root, project) = self.test_place(task_id)?;
        if self.tests.runs.lock().unwrap().get(task_id).is_some_and(|run| run.running()) {
            bail!("Tests of this task are running already. Wait for them to end, or stop them.");
        }
        let mut wanted: Vec<Wanted> = Vec::new();
        if failed {
            let known = self.tests.verdicts.lock().unwrap().get(task_id).cloned().unwrap_or_default();
            for ((path, name), verdict) in known {
                if verdict.state == State::Failed && root.join(&path).is_file() {
                    // A file that did not load is run whole.
                    wanted.push(Wanted { path, name: Some(name).filter(|name| !name.is_empty()), group: false });
                }
            }
            if wanted.is_empty() {
                bail!("No test is failing");
            }
        } else if let Some(path) = path {
            let Some(path) = crate::review::relative_to(&root, path) else {
                bail!("That path is outside the task's folder")
            };
            // What is run is on the disk: a name that is no file of the task is not handed to any program.
            if !root.join(&path).is_file() {
                bail!("{path} is not there to run. Save it first.");
            }
            wanted.push(Wanted { path, name: name.map(str::to_string), group });
        }

        // Each file goes to the runner of its own folder; everything goes to every runner of the project.
        let temp = self.data_dir().join("tests");
        std::fs::create_dir_all(&temp)?;
        let mut steps: Vec<Step> = Vec::new();
        if wanted.is_empty() {
            let all = runners::runners_in(&root, project.as_deref());
            if all.is_empty() {
                bail!("No runner of tests was found in this project. pytest, vitest, jest, cargo and go are known.");
            }
            for runner in all {
                steps.extend(runners::steps(&runner, &root, &[], &temp));
            }
        } else {
            let mut by_runner: Vec<(Runner, Vec<Wanted>)> = Vec::new();
            for one in &wanted {
                let Some(runner) = runners::runner_for(&root, project.as_deref(), &one.path) else {
                    bail!("No runner of tests is known for {}", one.path);
                };
                match by_runner.iter_mut().find(|(known, _)| *known == runner) {
                    Some((_, theirs)) => theirs.push(one.clone()),
                    None => by_runner.push((runner, vec![one.clone()])),
                }
            }
            for (runner, theirs) in by_runner {
                steps.extend(runners::steps(&runner, &root, &theirs, &temp));
            }
        }

        let run = Arc::new(TestRun {
            started_at: now_ms(),
            wanted,
            commands: Mutex::new(Vec::new()),
            printed: Mutex::new(String::new()),
            current: Mutex::new(None),
            ended: Mutex::new(None),
            stopped: AtomicBool::new(false),
            problem: Mutex::new(None),
        });
        self.tests.runs.lock().unwrap().insert(task_id.to_string(), run.clone());
        let python = self.python_of(task_id, &root);
        let scrub = self.checks.scrub();
        self.broadcast("tests.changed", json!({ "taskId": task_id }));
        let (manager, task_id) = (self.clone(), task_id.to_string());
        std::thread::spawn(move || {
            let changed = || manager.broadcast("tests.changed", json!({ "taskId": task_id }));
            let mut worst = 0;
            for step in steps {
                if run.stopped.load(Ordering::SeqCst) {
                    break;
                }
                run.commands.lock().unwrap().push(step.command.clone());
                let python = python.as_ref().filter(|_| step.kind == Kind::Pytest);
                let (command, child) = match spawn_command(&step.command, &root.join(&step.dir), &scrub, python) {
                    Ok(started) => started,
                    Err(error) => {
                        *run.problem.lock().unwrap() = Some(format!("{error:#}"));
                        worst = worst.max(1);
                        break;
                    }
                };
                *run.current.lock().unwrap() = Some(command.clone());
                // A stop that came between the look above and the start of the command is not lost.
                if run.stopped.load(Ordering::SeqCst) {
                    command.stop();
                }
                changed();
                let code = wait_for(&command, child);
                let output = command.plain_output();
                {
                    let mut printed = run.printed.lock().unwrap();
                    printed.push_str(&format!("$ {}\n{output}", step.command));
                    if !printed.ends_with('\n') {
                        printed.push('\n');
                    }
                    let mut extra = printed.len().saturating_sub(KEPT_BYTES);
                    while !printed.is_char_boundary(extra) {
                        extra += 1;
                    }
                    printed.drain(..extra);
                    *run.current.lock().unwrap() = None;
                }
                let read = (!run.stopped.load(Ordering::SeqCst)).then(|| runners::read_step(&step, &root, &output));
                if let Some(report) = &step.report {
                    let _ = std::fs::remove_file(report);
                }
                match read {
                    // A stopped command gives no verdicts.
                    None => break,
                    Some(Ok(outcomes)) => {
                        if outcomes.is_empty() {
                            let said = if code == 0 || (step.kind == Kind::Pytest && code == 5) {
                                format!("{} ran no test.", step.kind.name())
                            } else {
                                format!(
                                    "{} ended with code {code} and told of no test. What it printed says why.",
                                    step.kind.name()
                                )
                            };
                            run.problem.lock().unwrap().get_or_insert(said);
                        }
                        manager.tests.record(&task_id, &step, outcomes, run.started_at);
                    }
                    Some(Err(said)) => {
                        run.problem.lock().unwrap().get_or_insert(said);
                    }
                }
                worst = worst.max(code);
            }
            if !run.stopped.load(Ordering::SeqCst) {
                *run.ended.lock().unwrap() = Some((worst, now_ms().saturating_sub(run.started_at)));
            }
            changed();
        });
        Ok(())
    }

    /// Stops the tests of a task that are running. They get no verdicts.
    pub fn tests_stop(&self, task_id: &str) -> Result<()> {
        self.tests.stop(Some(task_id));
        self.broadcast("tests.changed", json!({ "taskId": task_id }));
        Ok(())
    }
}
