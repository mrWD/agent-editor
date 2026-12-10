//! The command of a project that writes its numbers, run on the task and on
//! the copy of the base.
//!
//! Most of what a model or a query is judged by is not kept in git: a run
//! writes it, into a folder git is told to ignore. Reading files alone then
//! has nothing to stand beside. So the command that writes the numbers can be
//! run twice from here: in the folder of the task, and in the copy of the
//! project as it was where the branch left its base (the same copy the Perf
//! view builds in). After that the "before" of a number is what the run on the
//! base wrote.
//!
//! The command is the one the project names for this, or, until it does, one
//! found in the project: a script of its `package.json` called `eval`,
//! `evaluate`, `metrics` or `score`, or the command of the stage of its
//! `dvc.yaml` that lists metrics. Nothing runs until a button is pressed.

use crate::perf;
use crate::tasks::now_ms;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::{Path, PathBuf};

/// The scripts of a `package.json` that write numbers, by what they are called.
const SCRIPTS: [&str; 4] = ["eval", "evaluate", "metrics", "score"];

/// A command found in a project, with where it was found.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Found {
    pub command: String,
    /// "the script eval of package.json", "the stage train of dvc.yaml".
    pub from: String,
}

/// The command of a project that writes its numbers, when the project has one that says so.
pub fn found(root: &Path) -> Option<Found> {
    let package = std::fs::read_to_string(root.join("package.json")).ok();
    let package: Option<Value> = package.and_then(|text| serde_json::from_str(&text).ok());
    let scripts = package.as_ref().and_then(|package| package.get("scripts")).and_then(Value::as_object);
    if let Some(name) = SCRIPTS.iter().find(|name| scripts.is_some_and(|scripts| scripts.contains_key(**name))) {
        let command = match crate::runner::package_manager(root) {
            "npm" => format!("npm run {name}"),
            manager => format!("{manager} run {name}"),
        };
        return Some(Found { command, from: format!("the script {name} of package.json") });
    }
    let dvc = std::fs::read_to_string(root.join("dvc.yaml")).ok()?;
    let dvc: Value = serde_yaml_ng::from_str(&dvc).ok()?;
    let stages = dvc.get("stages")?.as_object()?;
    // The stage that lists metrics is the one that writes them. Its command is run as it stands.
    let (name, stage) = stages.iter().find(|(_, stage)| stage.get("metrics").is_some_and(|list| list.is_array()))?;
    let command = match stage.get("cmd")? {
        Value::String(one) => one.clone(),
        Value::Array(several) => several.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" && "),
        _ => return None,
    };
    (!command.trim().is_empty()).then(|| Found { command, from: format!("the stage {name} of dvc.yaml") })
}

/// One run of the command on one side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub command: String,
    /// When it was started, in milliseconds.
    pub at: u64,
    /// The code it ended with. `None` while it runs, and for one that was stopped.
    pub exit: Option<u32>,
    /// For the base: the commit its copy was made of.
    pub commit: Option<String>,
}

/// The runs of a task, the last one on each side.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Runs {
    pub task: Option<Run>,
    pub base: Option<Run>,
}

fn file(data: &Path, task_id: &str) -> PathBuf {
    perf::home(data, task_id).join("metrics-runs.json")
}

pub fn runs(data: &Path, task_id: &str) -> Runs {
    let text = std::fs::read_to_string(file(data, task_id)).unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}

fn keep(data: &Path, task_id: &str, runs: &Runs) -> Result<()> {
    std::fs::create_dir_all(perf::home(data, task_id))?;
    std::fs::write(file(data, task_id), serde_json::to_string(runs)?)?;
    Ok(())
}

/// Notes that the command was started on a side.
pub fn started(data: &Path, task_id: &str, side: &str, command: &str, commit: Option<String>) -> Result<()> {
    let mut all = runs(data, task_id);
    let run = Some(Run { command: command.to_string(), at: now_ms(), exit: None, commit });
    match side {
        "base" => all.base = run,
        _ => all.task = run,
    }
    keep(data, task_id, &all)
}

/// Notes how the run of a side ended, once: a run that has its end is not told again.
pub fn ended(data: &Path, task_id: &str, side: &str, exit: u32) -> Result<()> {
    let mut all = runs(data, task_id);
    let run = match side {
        "base" => &mut all.base,
        _ => &mut all.task,
    };
    match run {
        Some(run) if run.exit.is_none() => run.exit = Some(exit),
        _ => return Ok(()),
    }
    keep(data, task_id, &all)
}

/// The copy of the base, when the command has run to its end there and the copy is still the one it
/// ran in: then what the files of the copy hold is the "before" of the task's numbers.
pub fn base_that_ran(data: &Path, task_id: &str, runs: &Runs) -> Option<PathBuf> {
    let run = runs.base.as_ref().filter(|run| run.exit.is_some())?;
    let copied = perf::base_commit(data, task_id)?;
    (run.commit.as_deref() == Some(copied.as_str())).then(|| perf::base_folder(data, task_id))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("ae-metrics-run-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn write(&self, file: &str, text: &str) {
            std::fs::write(self.0.join(file), text).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_command_that_writes_the_numbers_is_found_in_the_project_when_it_says_so() {
        let project = Folder::new("found");
        assert_eq!(found(&project.0), None);
        project.write("package.json", r#"{ "scripts": { "dev": "vite", "test": "vitest" } }"#);
        assert_eq!(found(&project.0), None, "a test is not what writes the numbers");

        // The stage of dvc.yaml that lists metrics, with its command as it stands.
        project.write(
            "dvc.yaml",
            "stages:\n  prepare:\n    cmd: python prepare.py\n  train:\n    cmd:\n      - python train.py\n      - python eval.py\n    metrics:\n      - out/metrics.json\n",
        );
        assert_eq!(
            found(&project.0),
            Some(Found {
                command: "python train.py && python eval.py".into(),
                from: "the stage train of dvc.yaml".into()
            })
        );

        // A script of package.json that is called for it comes first, started the way the project installs.
        project.write("package.json", r#"{ "scripts": { "dev": "vite", "evaluate": "node eval.mjs" } }"#);
        project.write("pnpm-lock.yaml", "");
        assert_eq!(
            found(&project.0),
            Some(Found { command: "pnpm run evaluate".into(), from: "the script evaluate of package.json".into() })
        );
    }

    #[test]
    fn a_run_is_noted_when_it_starts_and_once_when_it_ends() {
        let data = Folder::new("runs");
        assert!(runs(&data.0, "t1").task.is_none());
        started(&data.0, "t1", "task", "sh eval.sh", None).unwrap();
        started(&data.0, "t1", "base", "sh eval.sh", Some("abc".into())).unwrap();
        let all = runs(&data.0, "t1");
        assert_eq!(
            (all.task.as_ref().unwrap().exit, all.base.as_ref().unwrap().commit.as_deref()),
            (None, Some("abc"))
        );
        // While it runs, and when it was stopped, there is nothing of the base to read.
        assert_eq!(base_that_ran(&data.0, "t1", &all), None);

        ended(&data.0, "t1", "base", 0).unwrap();
        ended(&data.0, "t1", "base", 7).unwrap();
        let all = runs(&data.0, "t1");
        assert_eq!(all.base.as_ref().unwrap().exit, Some(0), "its end is told once");
        assert_eq!(all.task.as_ref().unwrap().exit, None);
        // It ended, but there is no copy of that commit (it was made anew, or the task is gone).
        assert_eq!(base_that_ran(&data.0, "t1", &all), None);
        // Asked about a side that never ran, nothing is written.
        ended(&data.0, "t2", "task", 0).unwrap();
        assert!(runs(&data.0, "t2").task.is_none());
    }
}
