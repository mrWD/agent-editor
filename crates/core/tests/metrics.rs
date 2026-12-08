//! The numbers and the tables a task changes, where its branch left the base and now.
//!
//! Nothing is trained and nothing is queried: the "results" are files the test writes, the way a
//! run of a model or of a query would have written them.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

fn write(folder: &Path, path: &str, text: &str) {
    let file = folder.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

/// A core with one idle task in a git project. `before` writes what the project holds at the start.
async fn core_with(sandbox: &Sandbox, before: impl Fn(&Path)) -> (AppState, String, PathBuf) {
    let project = git_project(sandbox);
    before(&project);
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "--allow-empty", "-m", "Results"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let folder = state.manager.cwd(&task.row.id).unwrap();
    (state, task.row.id, folder)
}

#[tokio::test]
async fn the_metrics_a_task_changed_stand_beside_those_of_the_base_and_say_which_way_they_went() {
    let sandbox = Sandbox::new("metrics-files");
    let (state, task_id, folder) = core_with(&sandbox, |project| {
        write(project, "metrics.json", r#"{ "eval": { "accuracy": 0.9, "loss": 0.3 }, "epochs": 3, "rows": 100 }"#);
        write(project, "results/baseline.yaml", "f1: 0.5\nlatency: 120\n");
        write(project, "out/numbers.json", r#"{ "auc": 0.7 }"#);
        write(project, "dvc.yaml", "stages:\n  train:\n    cmd: python train.py\n    metrics:\n      - out/numbers.json:\n          cache: false\n");
        write(project, "config/settings.yaml", "threshold: 0.5\n");
        write(project, "package.json", "{ \"version\": 3 }\n");
    })
    .await;
    let get = || async { asked(&state, "metrics.get", json!({ "taskId": task_id })).await.unwrap() };

    assert_eq!(asked(&state, "metrics.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));
    // Nothing was touched: every file is listed with nothing that differs, and what a tool keeps for
    // itself is no file of metrics.
    let found = get().await;
    assert_eq!(found["note"], Value::Null);
    assert_eq!(
        found["metrics"],
        json!([
            { "path": "metrics.json", "change": null, "rows": [], "same": 4 },
            { "path": "out/numbers.json", "change": null, "rows": [], "same": 1 },
            { "path": "results/baseline.yaml", "change": null, "rows": [], "same": 2 },
        ]),
        "the one a dvc.yaml lists is a file of metrics, whatever it is called"
    );
    assert_eq!(found["tables"], json!([]));

    // A run of the task writes other numbers, a new file, and takes one away. None of it is committed.
    write(
        &folder,
        "metrics.json",
        r#"{ "eval": { "accuracy": 0.93, "loss": 0.35 }, "epochs": 3, "rows": 120, "val": { "f1": 0.6 } }"#,
    );
    write(&folder, "results/tuned.yaml", "f1: 0.58\n");
    std::fs::remove_file(folder.join("out/numbers.json")).unwrap();
    let found = get().await;
    let files = found["metrics"].as_array().unwrap();
    let paths: Vec<(&str, &str)> =
        files.iter().map(|file| (file["path"].as_str().unwrap(), file["change"].as_str().unwrap_or("-"))).collect();
    assert_eq!(
        paths,
        vec![
            ("metrics.json", "modified"),
            ("out/numbers.json", "deleted"),
            ("results/tuned.yaml", "added"),
            ("results/baseline.yaml", "-"),
        ],
        "the ones the task touched come first"
    );
    assert_eq!(
        files[0]["rows"],
        json!([
            { "name": "eval.accuracy", "base": 0.9, "task": 0.93, "verdict": "better" },
            { "name": "eval.loss", "base": 0.3, "task": 0.35, "verdict": "worse" },
            { "name": "rows", "base": 100.0, "task": 120.0, "verdict": "changed" },
            { "name": "val.f1", "base": null, "task": 0.6, "verdict": null },
        ])
    );
    assert_eq!(files[0]["same"], 1);
    assert_eq!(files[1]["rows"], json!([{ "name": "auc", "base": 0.7, "task": null, "verdict": null }]));
    assert_eq!(files[2]["rows"], json!([{ "name": "f1", "base": null, "task": 0.58, "verdict": null }]));
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_table_the_task_wrote_is_shown_with_its_shape_and_what_its_columns_hold_on_both_sides() {
    let sandbox = Sandbox::new("metrics-tables");
    let (state, task_id, folder) = core_with(&sandbox, |project| {
        write(project, "data/predictions.csv", "id,label,score\n1,cat,0.9\n2,dog,0.4\n3,cat,\n");
        write(project, "data/untouched.csv", "a,b\n1,2\n");
    })
    .await;

    // A project with no file of metrics is offered nothing until the task touches a table.
    assert_eq!(asked(&state, "metrics.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": false }));
    write(
        &folder,
        "data/predictions.csv",
        "id,label,score,model\n1,cat,0.9,small\n2,dog,0.6,small\n3,cat,0.8,small\n4,bird,0.7,small\n",
    );
    write(&folder, "out/rows.jsonl", "{\"id\": 1, \"ok\": true}\n{\"id\": 2, \"ok\": false}\n");
    assert_eq!(asked(&state, "metrics.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));

    let found = asked(&state, "metrics.get", json!({ "taskId": task_id })).await.unwrap();
    let tables = found["tables"].as_array().unwrap();
    assert_eq!(tables.len(), 2, "a table the task did not touch is not shown: {tables:?}");
    let table = tables.iter().find(|table| table["path"] == "data/predictions.csv").unwrap();
    assert_eq!(table["change"], "modified");
    assert_eq!(table["base"], json!({ "rows": 3, "columns": 3, "cut": false }));
    assert_eq!(table["task"], json!({ "rows": 4, "columns": 4, "cut": false }));
    assert_eq!(table["names"], json!(["id", "label", "score", "model"]));
    assert_eq!(table["head"][3], json!(["4", "bird", "0.7", "small"]));
    let columns: Vec<(&str, &str)> = table["columns"]
        .as_array()
        .unwrap()
        .iter()
        .map(|column| (column["name"].as_str().unwrap(), column["change"].as_str().unwrap_or("-")))
        .collect();
    assert_eq!(columns, vec![("id", "changed"), ("label", "changed"), ("score", "changed"), ("model", "added")]);
    let score = &table["columns"][2];
    assert_eq!((score["base"]["empty"].as_u64(), score["task"]["empty"].as_u64()), (Some(1), Some(0)));
    assert_eq!((score["base"]["max"].as_f64(), score["task"]["min"].as_f64()), (Some(0.9), Some(0.6)));
    assert_eq!(
        (table["columns"][1]["base"]["distinct"].as_u64(), table["columns"][1]["task"]["distinct"].as_u64()),
        (Some(2), Some(3))
    );
    assert_eq!(table["columns"][3]["base"], Value::Null);

    // One the task wrote has no "before".
    let rows = tables.iter().find(|table| table["path"] == "out/rows.jsonl").unwrap();
    assert_eq!(
        (rows["change"].as_str(), rows["base"].is_null(), rows["task"]["rows"].as_u64()),
        (Some("added"), true, Some(2))
    );
    assert!(rows["columns"].as_array().unwrap().iter().all(|column| column["change"].is_null()));
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_task_without_a_base_shows_the_numbers_as_they_stand() {
    let sandbox = Sandbox::new("metrics-none");
    // A folder that is no git repository: the task works in it as it is.
    write(&sandbox.project(), "eval/summary.json", r#"{ "accuracy": 0.8 }"#);
    let state = AppState::new(sandbox.manager());
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&project.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;

    let found = asked(&state, "metrics.get", json!({ "taskId": task.row.id })).await.unwrap();
    assert_eq!(
        found["note"],
        "This task has no base branch: the numbers are shown as they stand, with nothing to compare them with."
    );
    assert_eq!(
        found["metrics"],
        json!([{ "path": "eval/summary.json", "change": null, "same": 0, "rows": [{ "name": "accuracy", "base": null, "task": 0.8, "verdict": null }] }])
    );
    state.manager.stop_all().await;
}
