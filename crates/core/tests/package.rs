//! A package in the Preview: what the task changed in what the code hands out, and the examples of
//! the README, run as a reader would run them.
//!
//! The examples here are commands of the shell itself (`echo`, `cat`, `exit`): nothing is
//! installed, and the ones that would reach outside the project are never let run.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

const INDEX: &str = "export function total(list: number[]): number {\n  return list.length;\n}\n\n\
    export function legacy(): void {}\n\nexport const limit = 5;\n\nexport interface Order {\n  id: number;\n}\n\nfunction helper() {}\n";

const README: &str = "# Shop\n\n## Install\n\n```bash\nnpm install -g shop-cli\n```\n\n## Use\n\n```sh\necho \"orders: $(cat orders.txt)\"\n```\n";

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

fn write(folder: &Path, path: &str, text: &str) {
    let file = folder.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

/// A core with one idle task in a git project that is a small library with a README.
async fn core_with_a_package(sandbox: &Sandbox) -> (AppState, String, PathBuf) {
    let project = git_project(sandbox);
    write(&project, "src/index.ts", INDEX);
    write(&project, "src/index.test.ts", "export function onlyForTests() {}\n");
    write(&project, "README.md", README);
    write(&project, "orders.txt", "3\n");
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "A library"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let folder = state.manager.cwd(&task.row.id).unwrap();
    (state, task.row.id, folder)
}

/// Waits for an example to end and gives how it stood then.
async fn ended(state: &AppState, task_id: &str, id: &str) -> Value {
    let mut last = Value::Null;
    for _ in 0..600 {
        last = asked(state, "package.state", json!({ "taskId": task_id, "id": id })).await.unwrap();
        if last["running"] == false && last["exit"].is_number() {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("it never ended; it stands as {last}");
}

#[tokio::test]
async fn what_the_task_changed_in_what_the_code_hands_out_is_told_by_what_it_does_to_its_users() {
    let sandbox = Sandbox::new("package-surface");
    let (state, task_id, folder) = core_with_a_package(&sandbox).await;
    let get = || async { asked(&state, "package.get", json!({ "taskId": task_id })).await.unwrap() };

    // Nothing was touched yet: nothing differs, and no file was read for it.
    let found = get().await;
    assert_eq!(
        (found["changes"].clone(), found["files"].as_u64(), found["note"].clone()),
        (json!([]), Some(0), Value::Null)
    );

    // The task takes one function away, gives another one more parameter, changes a type, moves the
    // constant to a file of its own, adds a function, and touches what is handed out to nobody.
    let changed = INDEX
        .replace("export function legacy(): void {}\n\n", "")
        .replace("total(list: number[])", "total(list: number[], tax = 0)")
        .replace("return list.length;", "return list.length * (1 + tax);")
        .replace("export const limit = 5;\n\n", "")
        .replace("id: number;", "id: string;")
        .replace(
            "function helper() {}",
            "function helper() { return 1; }\nexport function count(): number {\n  return 0;\n}",
        );
    write(&folder, "src/index.ts", &changed);
    write(&folder, "src/limits.ts", "export const limit = 5;\n");
    write(&folder, "src/index.test.ts", "export function onlyForTests(more: boolean) {}\n");
    write(&folder, "docs/notes.md", "# Notes\n");
    let found = get().await;
    assert_eq!(found["files"].as_u64(), Some(2), "a test and a file of notes are not read");
    let told: Vec<(String, String, String, String)> = found["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|change| {
            let word = |key: &str| change[key].as_str().unwrap().to_string();
            (word("level"), word("change"), word("path"), word("name"))
        })
        .collect();
    let own = |list: &[(&str, &str, &str, &str)]| -> Vec<(String, String, String, String)> {
        list.iter().map(|(a, b, c, d)| (a.to_string(), b.to_string(), c.to_string(), d.to_string())).collect()
    };
    assert_eq!(
        told,
        own(&[
            ("breaking", "removed", "src/index.ts", "legacy"),
            ("careful", "changed", "src/index.ts", "Order"),
            ("careful", "moved", "src/index.ts", "limit"),
            ("careful", "changed", "src/index.ts", "total"),
            ("safe", "added", "src/index.ts", "count"),
        ])
    );
    let total = &found["changes"][3];
    assert_eq!(total["before"], "export function total(list: number[]): number");
    assert_eq!(total["after"], "export function total(list: number[], tax = 0): number");
    assert_eq!(found["changes"][2]["to"], "src/limits.ts");
    assert_eq!(found["changes"][0]["after"], Value::Null);
    state.manager.stop_all().await;
}

#[tokio::test]
async fn an_example_of_the_readme_is_run_as_a_reader_would_run_it_and_one_that_reaches_out_is_asked_for_twice() {
    let sandbox = Sandbox::new("package-examples");
    let (state, task_id, folder) = core_with_a_package(&sandbox).await;
    let get = || async { asked(&state, "package.get", json!({ "taskId": task_id })).await.unwrap() };

    assert_eq!(asked(&state, "package.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));
    let found = get().await;
    assert_eq!(found["readme"], "README.md");
    let examples = found["examples"].as_array().unwrap().clone();
    assert_eq!(examples.len(), 2);
    assert_eq!(
        (examples[0]["heading"].as_str(), examples[0]["script"].as_str(), examples[0]["new"].as_bool()),
        (Some("Install"), Some("npm install -g shop-cli"), Some(false))
    );
    assert_eq!(examples[0]["danger"], "It installs something on this computer, outside the project.");
    assert_eq!((examples[1]["heading"].as_str(), examples[1]["danger"].is_null()), (Some("Use"), true));

    // It runs at the top of the task's folder, on the files as the task left them.
    write(&folder, "orders.txt", "7\n");
    let use_id = examples[1]["id"].as_str().unwrap();
    asked(&state, "package.run", json!({ "taskId": task_id, "id": use_id })).await.unwrap();
    let ran = ended(&state, &task_id, use_id).await;
    assert_eq!(ran["exit"].as_u64(), Some(0));
    assert_eq!(ran["output"].as_str().map(str::trim), Some("orders: 7"));

    // One that installs outside the project is not run by one press, whoever asks.
    let install_id = examples[0]["id"].as_str().unwrap();
    let refused = asked(&state, "package.run", json!({ "taskId": task_id, "id": install_id })).await.unwrap_err();
    assert_eq!(
        refused.to_string(),
        "It installs something on this computer, outside the project. Ask for it once more to run it all the same."
    );
    let never = asked(&state, "package.state", json!({ "taskId": task_id, "id": install_id })).await.unwrap();
    assert_eq!((never["running"].as_bool(), never["exit"].is_null()), (Some(false), true), "it was not started");

    // The task rewrites the README: its new example is marked, one that fails says how it ended, and one
    // that is no longer there is not run under its old name.
    let more = "\n## Check\n\n```console\n$ echo checking\nchecking\n$ exit 3\n```\n\n```sh\nsudo echo never\n```\n";
    write(
        &folder,
        "README.md",
        &format!("{}{more}", README.replace("```sh\necho \"orders: $(cat orders.txt)\"\n```\n", "")),
    );
    let found = get().await;
    let examples = found["examples"].as_array().unwrap().clone();
    let told: Vec<(&str, bool)> =
        examples.iter().map(|one| (one["script"].as_str().unwrap(), one["new"].as_bool().unwrap())).collect();
    assert_eq!(
        told,
        vec![("npm install -g shop-cli", false), ("echo checking\nexit 3", true), ("sudo echo never", true)]
    );
    let check_id = examples[1]["id"].as_str().unwrap();
    asked(&state, "package.run", json!({ "taskId": task_id, "id": check_id })).await.unwrap();
    let ran = ended(&state, &task_id, check_id).await;
    assert_eq!((ran["exit"].as_u64(), ran["output"].as_str().map(str::trim)), (Some(3), Some("checking")));
    let gone = asked(&state, "package.run", json!({ "taskId": task_id, "id": use_id })).await.unwrap_err();
    assert_eq!(gone.to_string(), "The README has no such example any more. Look again.");
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_project_with_nothing_to_show_is_not_offered_the_view_until_the_task_touches_what_is_handed_out() {
    let sandbox = Sandbox::new("package-none");
    let project = git_project(&sandbox);
    write(&project, "src/total.ts", "export function total(): number {\n  return 0;\n}\n");
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "A function"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let task_id = task.row.id.clone();
    let folder = state.manager.cwd(&task_id).unwrap();
    let has = || async { asked(&state, "package.has", json!({ "taskId": task_id })).await.unwrap()["has"].clone() };

    // Its README has no commands, and nothing that is handed out was touched.
    assert_eq!(has().await, false);
    write(&folder, "src/total.ts", "export function total(): number {\n  return 1;\n}\n");
    assert_eq!(has().await, false, "another body is no other signature");
    write(&folder, "src/total.ts", "export function total(tax: number): number {\n  return tax;\n}\n");
    assert_eq!(has().await, true);
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_package_says_what_it_is_where_its_names_are_and_what_goes_into_it_when_asked() {
    let sandbox = Sandbox::new("package-before-it-goes-out");
    let project = git_project(&sandbox);
    write(&project, "src/index.ts", INDEX);
    write(&project, "README.md", README);
    write(&project, "package.json", "{\n  \"name\": \"shop-client\",\n  \"version\": \"1.4.2\"\n}\n");
    write(&project, "CHANGELOG.md", "# Changelog\n\n## 1.4.2\n\n- Totals.\n");
    // A stand-in for npm that prints what npm prints, for a computer without npm: the project's
    // environment puts it on the path. Where npm is installed, a login shell may find that one first.
    let tools = sandbox.project().with_file_name("standins");
    write(&tools, "npm", "#!/bin/sh\necho \"npm $*\"\necho 'Tarball Contents'\necho '1.2kB src/index.ts'\n");
    std::fs::set_permissions(tools.join("npm"), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    write(&project, ".env", &format!("PATH={}:/usr/bin:/bin\n", tools.display()));
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "A library"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let task_id = task.row.id.clone();
    let folder = state.manager.cwd(&task_id).unwrap();
    let get = || async { asked(&state, "package.get", json!({ "taskId": task_id })).await.unwrap() };

    let found = get().await;
    assert_eq!(
        found["manifest"],
        json!({ "ecosystem": "npm", "path": "package.json", "name": "shop-client", "version": "1.4.2", "versionLine": 3, "private": false })
    );
    assert_eq!(found["changelog"], json!({ "path": "CHANGELOG.md", "heading": "1.4.2", "line": 3, "touched": false }));
    assert_eq!(
        found["commands"].as_array().unwrap().iter().map(|one| one["id"].as_str().unwrap()).collect::<Vec<_>>(),
        ["pack", "try"]
    );
    // Each example knows its line in the README.
    assert_eq!(found["examples"][1]["line"], 12);

    // The task takes a function away and adds one, and writes in the changelog: each name says its line,
    // what was taken away the line it was on.
    write(
        &folder,
        "src/index.ts",
        &INDEX.replace("export function legacy(): void {}\n\n", "").replace(
            "function helper() {}",
            "function helper() {}\n\nexport function count(): number {\n  return 0;\n}",
        ),
    );
    write(&folder, "CHANGELOG.md", "# Changelog\n\n## Unreleased\n\n- Count.\n\n## 1.4.2\n\n- Totals.\n");
    let found = get().await;
    let lines: Vec<(&str, u64)> = found["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|change| (change["name"].as_str().unwrap(), change["line"].as_u64().unwrap()))
        .collect();
    assert_eq!(lines, [("legacy", 5), ("count", 13)]);
    assert_eq!(
        found["changelog"],
        json!({ "path": "CHANGELOG.md", "heading": "Unreleased", "line": 3, "touched": true })
    );

    // What goes into the package is asked of npm, at the top of the task's folder; nothing is published.
    let started = asked(&state, "package.run", json!({ "taskId": task_id, "id": "pack" })).await.unwrap();
    assert_eq!(started["command"], "npm pack --dry-run");
    let ran = ended(&state, &task_id, "pack").await;
    assert_eq!(ran["exit"].as_u64(), Some(0));
    let printed = ran["output"].as_str().unwrap();
    assert!(printed.contains("Tarball Contents") && printed.contains("src/index.ts"), "{printed}");
    // A command of the package is not an example of the README, and the other way round.
    let never = asked(&state, "package.state", json!({ "taskId": task_id, "id": found["examples"][1]["id"] })).await;
    assert_eq!(never.unwrap()["exit"], Value::Null);

    // Without a version there is nothing to pack, and the command is no longer offered.
    write(&folder, "package.json", "{ \"name\": \"shop-client\" }\n");
    assert_eq!(get().await["commands"], json!([]));
    let refused = asked(&state, "package.run", json!({ "taskId": task_id, "id": "pack" })).await.unwrap_err();
    assert_eq!(refused.to_string(), "This package has no such command any more. Look again.");
    state.manager.stop_all().await;
}
