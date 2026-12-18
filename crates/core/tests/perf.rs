//! The size of a build and the speed of a benchmark, measured on a task and on the commit its
//! branch left the base at.
//!
//! No package is installed and no real benchmark runs: the "benchmark" is a shell script of the
//! project that prints a line the way Go does, with a number it reads from a file of the project,
//! and a "build" is a folder of files the test writes where a build would.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::time::Duration;

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

fn write(folder: &Path, path: &str, text: &str) {
    let file = folder.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

/// Runs something on one side and waits for its end. Gives how it stood then.
async fn run(state: &AppState, task_id: &str, id: &str, side: &str) -> Value {
    asked(state, "perf.run", json!({ "taskId": task_id, "id": id, "side": side })).await.unwrap();
    let mut last = Value::Null;
    for _ in 0..600 {
        last = asked(state, "perf.state", json!({ "taskId": task_id, "id": id, "side": side })).await.unwrap();
        if last["running"] == false && last["exit"].is_number() {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("it never ended; it stands as {last}");
}

/// A core with one idle task in a git project whose benchmark prints the number in `speed.txt`.
/// Returns the folder the task works in and the folder the core keeps its own files in.
async fn core_with_a_benchmark(sandbox: &Sandbox) -> (AppState, String, PathBuf, PathBuf) {
    let project = git_project(sandbox);
    write(&project, "speed.txt", "1000\n");
    write(
        &project,
        "bench.sh",
        "echo \"goos: test\"\necho \"BenchmarkParse-8   	 100	 $(cat speed.txt) ns/op\"\necho PASS\n",
    );
    write(&project, "package.json", "{ \"scripts\": { \"build\": \"node build.mjs\" } }\n");
    write(&project, ".gitignore", "dist/\nnode_modules/\n");
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "A benchmark"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let folder = state.manager.cwd(&task.row.id).unwrap();
    (state, task.row.id, folder, sandbox.data())
}

#[tokio::test]
async fn a_benchmark_is_run_on_the_task_and_on_a_copy_of_the_base_and_the_two_are_put_side_by_side() {
    let sandbox = Sandbox::new("perf-bench");
    let (state, task_id, folder, data) = core_with_a_benchmark(&sandbox).await;
    let get = || async { asked(&state, "perf.get", json!({ "taskId": task_id })).await.unwrap() };
    let fork = git(&folder, &["rev-parse", "HEAD"]);

    // The project builds something, so there is something to measure; its benchmark is named by hand.
    assert_eq!(asked(&state, "perf.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));
    asked(&state, "perf.set", json!({ "taskId": task_id, "bench": " sh bench.sh " })).await.unwrap();
    let found = get().await;
    assert_eq!(found["own"], "sh bench.sh");
    assert_eq!(found["base"], json!({ "commit": &fork[..7], "copied": null, "note": null }));
    assert_eq!(
        found["benches"],
        json!([{ "id": "bench::own", "folder": "", "command": "sh bench.sh", "taskAt": null, "baseAt": null, "rows": [] }])
    );

    // The task makes it faster, and does not commit yet: what is measured is the folder as it stands.
    write(&folder, "speed.txt", "700\n");
    let ended = run(&state, &task_id, "bench::own", "task").await;
    assert_eq!((ended["exit"].as_u64(), ended["results"].as_u64()), (Some(0), Some(1)), "{ended}");
    assert!(ended["output"].as_str().unwrap().contains("BenchmarkParse-8"));
    let found = get().await;
    assert_eq!(
        found["benches"][0]["rows"],
        json!([{ "name": "BenchmarkParse", "unit": "ns", "base": null, "task": 700.0, "change": null, "verdict": null }])
    );

    // The base is the project as it was where the branch left it: copied out of git, and run there.
    let worktrees = git(&folder, &["worktree", "list"]);
    let on_task = ended;
    let ended = run(&state, &task_id, "bench::own", "base").await;
    assert_eq!((ended["exit"].as_u64(), ended["results"].as_u64()), (Some(0), Some(1)), "{ended}");
    // Each side has a time of its own: the base was started after the task's run had ended.
    let end_of_task = on_task["startedAt"].as_u64().unwrap() + on_task["tookMs"].as_u64().unwrap();
    assert!(ended["startedAt"].as_u64().unwrap() >= end_of_task, "{on_task} {ended}");
    let copy = data.join("perf").join(&task_id).join("base");
    assert_eq!(std::fs::read_to_string(copy.join("speed.txt")).unwrap(), "1000\n", "the task's change is not in it");
    assert!(!copy.join(".git").exists(), "the copy is files, not a working copy of the project");
    assert_eq!(git(&folder, &["worktree", "list"]), worktrees, "the project is told of no other working copy");
    let found = get().await;
    assert_eq!(found["base"]["copied"], &fork[..7]);
    assert_eq!(
        found["benches"][0]["rows"],
        json!([{ "name": "BenchmarkParse", "unit": "ns", "base": 1000.0, "task": 700.0, "change": -30.0, "verdict": "faster" }])
    );
    assert!(found["benches"][0]["taskAt"].as_u64() <= found["benches"][0]["baseAt"].as_u64());

    // Run again after another change, the newer result takes the place of the older.
    write(&folder, "speed.txt", "1050\n");
    run(&state, &task_id, "bench::own", "task").await;
    let row = &get().await["benches"][0]["rows"][0];
    assert_eq!(
        (row["task"].as_f64(), row["change"].as_f64(), row["verdict"].as_str()),
        (Some(1050.0), Some(5.0), Some("same"))
    );

    // The task is finished for good: the copy of its base goes with it.
    asked(&state, "tasks.cleanUp", json!({ "taskId": task_id })).await.unwrap();
    assert!(!data.join("perf").join(&task_id).exists());
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_build_is_weighed_on_both_sides_and_what_differs_most_is_listed() {
    let sandbox = Sandbox::new("perf-size");
    let (state, task_id, folder, data) = core_with_a_benchmark(&sandbox).await;
    let get = || async { asked(&state, "perf.get", json!({ "taskId": task_id })).await.unwrap() };

    // Nothing was built yet: the build is known, and has no weight on either side.
    let found = get().await;
    let build = &found["builds"][0];
    assert_eq!(
        (build["id"].as_str(), build["command"].as_str(), build["out"].is_null()),
        (Some("build"), Some("npm run build"), true)
    );
    assert_eq!(
        (build["task"].clone(), build["base"].clone(), build["changes"].clone()),
        (Value::Null, Value::Null, json!([]))
    );

    // What a build of the task wrote. The map is nothing a reader loads.
    let script = "export const total = (list) => list.reduce((sum, one) => sum + one, 0);\n";
    let page = "<!doctype html><div id=\"app\"></div>\n";
    let chart = "export const chart = () => 'a chart of what was sold';\n";
    write(&folder, "dist/index.html", page);
    write(&folder, "dist/assets/index-B3xK9aQz.js", &script.repeat(300));
    write(&folder, "dist/assets/index-B3xK9aQz.js.map", &"m".repeat(9000));
    write(&folder, "dist/assets/charts-Qw8RtY2u.js", &chart.repeat(200));
    let found = get().await;
    let build = &found["builds"][0];
    assert_eq!(build["out"], "dist");
    assert_eq!((build["task"]["files"].as_u64(), build["task"]["maps"].as_u64()), (Some(3), Some(9000)));
    assert_eq!(build["task"]["raw"].as_u64(), Some((script.len() * 300 + chart.len() * 200 + page.len()) as u64));
    assert!(build["task"]["gzip"].as_u64().unwrap() < 2000, "repeated text packs small: {}", build["task"]);
    assert_eq!(build["base"], Value::Null, "the base was not built");

    // The copy of the base is made by the first thing that runs on it; then its build is "written".
    asked(&state, "perf.set", json!({ "taskId": task_id, "bench": "true" })).await.unwrap();
    run(&state, &task_id, "bench::own", "base").await;
    let copy = data.join("perf").join(&task_id).join("base");
    write(&copy, "dist/index.html", page);
    write(&copy, "dist/assets/index-A1b2C3d4.js", &script.repeat(100));
    write(&copy, "dist/assets/old-Zx9YwV8u.js", "export const old = 1;\n");
    let found = get().await;
    let build = &found["builds"][0];
    assert_eq!(build["base"]["files"].as_u64(), Some(3));
    let changes: Vec<(String, bool, bool)> = build["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|change| {
            (change["name"].as_str().unwrap().to_string(), change["base"].is_null(), change["task"].is_null())
        })
        .collect();
    // The page weighs the same on both sides and is no difference; the script is one file under two names.
    assert_eq!(changes.len(), 3, "{changes:?}");
    assert!(changes.contains(&("assets/charts-*.js".to_string(), true, false)), "{changes:?}");
    assert!(changes.contains(&("assets/index-*.js".to_string(), false, false)), "{changes:?}");
    assert!(changes.contains(&("assets/old-*.js".to_string(), false, true)), "{changes:?}");

    // A project that builds into a folder of its own names it; a path that leads out is not taken.
    write(&folder, "public/app/main.js", "export {};\n");
    asked(&state, "perf.set", json!({ "taskId": task_id, "id": "build", "out": "/public/app/" })).await.unwrap();
    let build = get().await["builds"][0].clone();
    assert_eq!(
        (build["out"].as_str(), build["named"].as_str(), build["task"]["files"].as_u64()),
        (Some("public/app"), Some("public/app"), Some(1))
    );
    let refused = asked(&state, "perf.set", json!({ "taskId": task_id, "id": "build", "out": "../elsewhere" })).await;
    assert!(refused.unwrap_err().to_string().contains("without \"..\""));
    asked(&state, "perf.set", json!({ "taskId": task_id, "id": "build", "out": "" })).await.unwrap();
    assert_eq!(get().await["builds"][0]["out"], "dist");
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_run_that_fails_keeps_no_numbers_and_a_task_without_a_base_has_nothing_to_be_measured_against() {
    let sandbox = Sandbox::new("perf-none");
    // A folder that is no git repository: the task works in it as it is.
    let state = AppState::new(sandbox.manager());
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&project.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let task_id = task.row.id;

    assert_eq!(asked(&state, "perf.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": false }));
    asked(&state, "perf.set", json!({ "taskId": task_id, "bench": "echo 'no numbers here'; exit 3" })).await.unwrap();
    assert_eq!(asked(&state, "perf.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));
    let found = asked(&state, "perf.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        found["base"],
        json!({ "commit": null, "copied": null, "note": "This task has no base branch, so there is nothing to measure it against." })
    );

    let ended = run(&state, &task_id, "bench::own", "task").await;
    assert_eq!((ended["exit"].as_u64(), ended["results"].as_u64()), (Some(3), Some(0)), "{ended}");
    assert!(ended["output"].as_str().unwrap().contains("no numbers here"));
    let found = asked(&state, "perf.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((found["benches"][0]["rows"].clone(), found["benches"][0]["taskAt"].clone()), (json!([]), Value::Null));

    let refused = |params: Value| {
        let state = &state;
        async move { asked(state, "perf.run", params).await.unwrap_err().to_string() }
    };
    assert_eq!(
        refused(json!({ "taskId": task_id, "id": "bench::own", "side": "base" })).await,
        "This task has no base branch, so there is nothing to measure it against."
    );
    assert_eq!(
        refused(json!({ "taskId": task_id, "id": "bench::gone", "side": "task" })).await,
        "This project has nothing called bench::gone"
    );
    assert_eq!(
        refused(json!({ "taskId": task_id, "id": "bench::own", "side": "both" })).await,
        "Missing parameter: side (task or base)"
    );

    // One that still runs is not started twice, and stops when told to.
    asked(&state, "perf.set", json!({ "taskId": task_id, "bench": "echo started; sleep 30" })).await.unwrap();
    asked(&state, "perf.run", json!({ "taskId": task_id, "id": "bench::own", "side": "task" })).await.unwrap();
    assert_eq!(
        refused(json!({ "taskId": task_id, "id": "bench::own", "side": "task" })).await,
        "It is running already. Stop it first, or wait for it to end."
    );
    asked(&state, "perf.stop", json!({ "taskId": task_id, "id": "bench::own", "side": "task" })).await.unwrap();
    for _ in 0..400 {
        let now = asked(&state, "perf.state", json!({ "taskId": task_id, "id": "bench::own", "side": "task" }))
            .await
            .unwrap();
        if now["running"] == false {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_run_is_timed_by_the_core_and_all_it_printed_opens_again_in_a_shell_of_the_task() {
    let sandbox = Sandbox::new("perf-output");
    let (state, task_id, folder, data) = core_with_a_benchmark(&sandbox).await;
    let output = |side: &str| {
        let (state, task_id, side) = (&state, task_id.clone(), side.to_string());
        async move { asked(state, "perf.output", json!({ "taskId": task_id, "id": "bench::own", "side": side })).await }
    };
    // It prints far more than the view is given of its end, takes its time, and fails.
    let command =
        "i=1; while [ $i -le 900 ]; do echo \"line $i of what the build says\"; i=$((i+1)); done; sleep 0.4; exit 2";
    asked(&state, "perf.set", json!({ "taskId": task_id, "bench": command })).await.unwrap();
    assert_eq!(output("task").await.unwrap_err().to_string(), "Nothing it printed is kept any more. Run it again.");

    let before = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let ended = run(&state, &task_id, "bench::own", "task").await;
    assert_eq!(ended["exit"].as_u64(), Some(2));
    // How long it ran is measured by the core, from its start to its end.
    let (started, took) = (ended["startedAt"].as_u64().unwrap(), ended["tookMs"].as_u64().unwrap());
    assert!(started >= before.saturating_sub(1000) && started <= before + 5000, "{started} {before}");
    assert!((400..20_000).contains(&took), "{took}");
    assert!(!ended["output"].as_str().unwrap().contains("line 1 of"), "the view is given the end of it only");

    // All of it was kept in a file, as it was printed.
    let file = data.join("perf").join(&task_id).join("output").join("task-bench_3a_3aown.log");
    // What it printed last may still be on its way from the terminal when its end is known.
    let mut kept = String::new();
    for _ in 0..400 {
        kept = String::from_utf8(std::fs::read(&file).unwrap()).unwrap();
        if kept.contains("line 900 of") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(kept.starts_with("line 1 of what the build says\r\n") && kept.contains("line 900 of"), "{}", &kept[..80]);

    // It opens in a new shell of the task: what it printed, then the shell right under it.
    let opened = output("task").await.unwrap();
    let term_id = opened["termId"].as_u64().unwrap() as u32;
    let listed = state.terminals.list(&task_id);
    let shell = listed.iter().find(|info| info.term_id == term_id).unwrap();
    assert_eq!((shell.purpose.as_str(), shell.number), ("shell", Some(1)));
    let (shown, _) = state.terminals.scrollback(term_id).unwrap();
    let shown = ae_core::terminals::strip_codes(&String::from_utf8_lossy(&shown));
    assert!(
        shown.starts_with(&format!("$ {command}\r\nWhat it printed on the task. It ended with code 2 after ")),
        "{}",
        &shown[..200]
    );
    assert!(shown.contains("\r\n\r\nline 1 of what the build says\r\n"));
    assert!(shown.contains(&format!(
        "line 900 of what the build says\r\n\r\nThat is all it printed. It is kept whole in {} until it runs there again.\r\n",
        file.display()
    )));
    assert!(state.terminals.started_at(term_id).is_some(), "the shell runs");
    assert_eq!(folder.canonicalize().unwrap(), state.manager.cwd(&task_id).unwrap().canonicalize().unwrap());

    // While it runs again, it is on show as it prints; the new run is kept in place of the old one.
    asked(&state, "perf.set", json!({ "taskId": task_id, "bench": "echo again; sleep 1" })).await.unwrap();
    asked(&state, "perf.run", json!({ "taskId": task_id, "id": "bench::own", "side": "task" })).await.unwrap();
    assert_eq!(
        output("task").await.unwrap_err().to_string(),
        "It is still running: what it prints is on show here as it prints it."
    );
    let running =
        asked(&state, "perf.state", json!({ "taskId": task_id, "id": "bench::own", "side": "task" })).await.unwrap();
    assert!(running["startedAt"].is_u64() && running["tookMs"].is_null(), "{running}");
    let mut ended = running;
    for _ in 0..400 {
        ended = asked(&state, "perf.state", json!({ "taskId": task_id, "id": "bench::own", "side": "task" }))
            .await
            .unwrap();
        if ended["running"] == false {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!((ended["exit"].as_u64(), ended["tookMs"].as_u64().is_some_and(|took| took >= 1000)), (Some(0), true));
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "again\r\n", "it was there long before its end");

    // The task is finished for good: what was kept goes with it.
    asked(&state, "tasks.cleanUp", json!({ "taskId": task_id })).await.unwrap();
    assert!(!file.exists());
    state.terminals.close_all();
    state.manager.stop_all().await;
}
