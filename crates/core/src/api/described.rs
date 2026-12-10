//! The description of the base, got without a base that runs.
//!
//! A service that describes itself only in its code has no file to read the
//! base's description from. Until now a service that runs the base branch had
//! to be there for the contract to be compared: one the user started, or one
//! started from Run. But many such services can print their description
//! without serving anything (`app.openapi()` in FastAPI, a script of the
//! project for others). The project names the command that does. It is run,
//! by a press, in the copy of the project as it was where the task's branch
//! left its base (the copy the Perf view makes), and what it printed is kept
//! as the description of the base, for as long as the base is that commit.
//!
//! What it prints goes to a file, not through the terminal: a description is
//! too long for what a terminal keeps. What it complains about stays in the
//! terminal, where it can be read.

use super::spec;
use crate::perf;
use crate::runner::{python_app, python_prefix, quote};
use anyhow::Result;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// What a terminal that prints the description of the base is for.
pub(crate) const PURPOSE: &str = "api:describe";
/// The longest description that is read.
const MAX_DESCRIPTION: u64 = 16 * 1024 * 1024;

/// The command of a project that prints its description, where the project is one whose framework
/// can: a FastAPI app writes it when asked, with nothing served.
pub fn found(root: &Path) -> Option<String> {
    let app = python_app(root, "FastAPI(")?;
    let (module, name) = app.split_once(':')?;
    let print = format!("import json; from {module} import {name} as app; print(json.dumps(app.openapi()))");
    Some(format!("{} -c {}", python_prefix(root, "python"), quote(&print)))
}

fn out_file(data: &Path, task_id: &str) -> PathBuf {
    perf::home(data, task_id).join("described.out")
}

fn mark_file(data: &Path, task_id: &str) -> PathBuf {
    perf::home(data, task_id).join("described.json")
}

/// The line a terminal is given: the command, with what it prints written to the core's own file.
pub fn line(command: &str, data: &Path, task_id: &str) -> String {
    format!("({command}) > {}", quote(&out_file(data, task_id).to_string_lossy()))
}

/// Forgets what was kept, before the command is run anew: a run that fails must not leave the
/// description of an earlier one standing as if it were its own.
pub fn forget(data: &Path, task_id: &str) {
    let _ = std::fs::remove_file(out_file(data, task_id));
    let _ = std::fs::remove_file(mark_file(data, task_id));
}

/// Notes which commit and which command a run that has just been started is of.
pub fn started(data: &Path, task_id: &str, commit: &str, command: &str) -> Result<()> {
    std::fs::create_dir_all(perf::home(data, task_id))?;
    let note = serde_json::json!({ "commit": commit, "command": command, "ended": false });
    std::fs::write(mark_file(data, task_id), note.to_string())?;
    Ok(())
}

/// What the command printed, read as a description. An error says why it is none.
fn printed(data: &Path, task_id: &str) -> Result<Value, String> {
    let file = out_file(data, task_id);
    let size = std::fs::metadata(&file).map(|meta| meta.len()).unwrap_or(0);
    if size == 0 {
        return Err("The command printed nothing: it has to print the description of the API, as JSON or YAML.".into());
    }
    if size > MAX_DESCRIPTION {
        return Err("What the command printed is too long to be a description of an API.".into());
    }
    let bytes = std::fs::read(&file).map_err(|error| format!("What the command printed could not be read: {error}"))?;
    spec::read(&bytes).map_err(|_| {
        "What the command printed is not a description of an API (an OpenAPI or Swagger document, as JSON or YAML). \
         Something else it prints may stand before it."
            .to_string()
    })
}

/// Whether a run was started whose end nobody has looked at yet.
pub fn pending(data: &Path, task_id: &str) -> bool {
    std::fs::read_to_string(mark_file(data, task_id))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .is_some_and(|note| note["ended"] == false)
}

/// Notes that the run has ended. With a code of zero what it printed is read; whatever else is
/// wrong with it is given back in words, and nothing is kept as the description then.
pub fn ended(data: &Path, task_id: &str, exit: u64) -> Option<String> {
    let text = std::fs::read_to_string(mark_file(data, task_id)).ok()?;
    let mut note: Value = serde_json::from_str(&text).ok()?;
    if note["ended"] == true {
        return note["problem"].as_str().map(str::to_string);
    }
    let problem = match exit {
        0 => printed(data, task_id).err(),
        code => Some(format!("The command ended with code {code}. What it said is in its terminal.")),
    };
    note["ended"] = Value::Bool(true);
    note["problem"] = problem.clone().map_or(Value::Null, Value::String);
    let _ = std::fs::write(mark_file(data, task_id), note.to_string());
    problem
}

/// The description of the base that the command printed, when it was run to its end for this very
/// commit and printed one. With it, the command it was printed by.
pub fn kept(data: &Path, task_id: &str, commit: &str) -> Option<(Value, String)> {
    let text = std::fs::read_to_string(mark_file(data, task_id)).ok()?;
    let note: Value = serde_json::from_str(&text).ok()?;
    let good = note["ended"] == true && note["problem"].is_null() && note["commit"] == commit;
    good.then(|| printed(data, task_id).ok())
        .flatten()
        .map(|read| (read, note["command"].as_str().unwrap_or_default().to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!("ae-described-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const DESCRIPTION: &str =
        r#"{ "openapi": "3.0.3", "info": { "title": "Shop", "version": "1" }, "paths": { "/orders": { "get": {} } } }"#;

    #[test]
    fn a_fastapi_project_can_print_its_description_with_nothing_served() {
        let project = Folder::new("found");
        assert_eq!(found(&project.0), None);
        std::fs::create_dir_all(project.0.join("app")).unwrap();
        std::fs::write(project.0.join("app/main.py"), "from fastapi import FastAPI\n\napi = FastAPI(title='Shop')\n")
            .unwrap();
        std::fs::write(project.0.join("uv.lock"), "").unwrap();
        let command = found(&project.0).unwrap();
        assert!(command.starts_with("uv run python -c "), "{command}");
        assert!(command.contains("from app.main import api as app; print(json.dumps(app.openapi()))"), "{command}");
    }

    #[test]
    #[cfg_attr(windows, ignore = "the line is spelled for a POSIX shell")]
    fn what_the_command_prints_goes_to_a_file_of_the_cores_own() {
        let data = Path::new("/data of the editor");
        assert_eq!(
            line("python print_api.py", data, "t1"),
            "(python print_api.py) > '/data of the editor/perf/t1/described.out'"
        );
    }

    #[test]
    fn a_description_is_kept_only_from_a_run_that_ended_well_for_the_same_commit() {
        let data = Folder::new("kept");
        let write = |text: &str| std::fs::write(out_file(&data.0, "t1"), text).unwrap();
        assert_eq!(kept(&data.0, "t1", "abc"), None, "nothing was run");
        assert_eq!(ended(&data.0, "t1", 0), None, "and there is no run to end");

        // While it runs there is nothing to compare with yet.
        started(&data.0, "t1", "abc", "python print_api.py").unwrap();
        write(DESCRIPTION);
        assert_eq!(kept(&data.0, "t1", "abc"), None);
        assert_eq!(ended(&data.0, "t1", 0), None);
        let (read, command) = kept(&data.0, "t1", "abc").unwrap();
        assert_eq!((read["info"]["title"].as_str(), command.as_str()), (Some("Shop"), "python print_api.py"));
        // The base has moved to another commit: what was printed is of the old one.
        assert_eq!(kept(&data.0, "t1", "def"), None);

        // A run that failed, one that printed nothing, and one that printed something else keep nothing and say why.
        started(&data.0, "t1", "abc", "x").unwrap();
        assert_eq!(
            ended(&data.0, "t1", 3).as_deref(),
            Some("The command ended with code 3. What it said is in its terminal.")
        );
        assert_eq!(
            ended(&data.0, "t1", 0).as_deref(),
            Some("The command ended with code 3. What it said is in its terminal."),
            "its end is told once"
        );
        assert_eq!(kept(&data.0, "t1", "abc"), None);
        started(&data.0, "t1", "abc", "x").unwrap();
        write("");
        assert!(ended(&data.0, "t1", 0).unwrap().starts_with("The command printed nothing"));
        started(&data.0, "t1", "abc", "x").unwrap();
        write("Loading settings...\n{ \"openapi\": \"3.0.3\" ");
        assert!(
            ended(&data.0, "t1", 0).unwrap().starts_with("What the command printed is not a description of an API")
        );
        started(&data.0, "t1", "abc", "x").unwrap();
        write("{ \"name\": \"shop\" }");
        assert!(ended(&data.0, "t1", 0).unwrap().contains("is not a description of an API"));
        // YAML is a description too.
        started(&data.0, "t1", "abc", "x").unwrap();
        write("openapi: 3.0.3\ninfo:\n  title: Shop\npaths:\n  /orders:\n    get: {}\n");
        assert_eq!(ended(&data.0, "t1", 0), None);
        assert!(kept(&data.0, "t1", "abc").is_some());
        forget(&data.0, "t1");
        assert_eq!(kept(&data.0, "t1", "abc"), None);
    }
}
