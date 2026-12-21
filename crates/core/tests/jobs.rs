//! The background jobs of a project: found in its files, started with arguments, watched to their end.
//!
//! Nothing of Celery or Django is installed here: the jobs are found by reading, and they are
//! "started" with command lines of the test's own, the way a project replaces the usual ones.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::time::Duration;

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

async fn idle_task(state: &AppState, project_id: &str) -> String {
    let mut events = state.manager.subscribe();
    let task = state.manager.create(project_id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    task.row.id
}

/// Asks how a job stands until `done` is satisfied, and gives that answer.
async fn state_until(state: &AppState, task_id: &str, id: &str, done: impl Fn(&Value) -> bool) -> Value {
    let mut last = Value::Null;
    for _ in 0..400 {
        last = asked(state, "jobs.state", json!({ "taskId": task_id, "id": id })).await.unwrap();
        if done(&last) {
            return last;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the job never got there; it stands as {last}");
}

/// The runs of one job of a task, the newest first, as the list of every job's runs tells them.
async fn runs_of(state: &AppState, task_id: &str, id: &str) -> Vec<Value> {
    let all = asked(state, "jobs.runs", json!({ "taskId": task_id })).await.unwrap();
    all["runs"][id].as_array().cloned().unwrap_or_default()
}

const TASKS: &str =
    "from celery import shared_task\n\n@shared_task\ndef send_receipt(order_id, copy_to=None):\n    ...\n";

#[tokio::test]
async fn the_jobs_of_a_project_are_listed_with_the_ones_the_task_touched_first() {
    let sandbox = Sandbox::new("jobs-list");
    let project = git_project(&sandbox);
    std::fs::create_dir_all(project.join("shop")).unwrap();
    std::fs::write(project.join("shop/__init__.py"), "").unwrap();
    std::fs::write(project.join("shop/celery.py"), "from celery import Celery\napp = Celery('shop')\n").unwrap();
    std::fs::write(project.join("shop/tasks.py"), TASKS).unwrap();
    std::fs::write(
        project.join("shop/mail.py"),
        "from celery import shared_task\n\n@shared_task\ndef digest():\n    ...\n",
    )
    .unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "Tasks"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let folder = state.manager.cwd(&task_id).unwrap();

    let before = asked(&state, "jobs.get", json!({ "taskId": task_id })).await.unwrap();
    let names = |found: &Value| -> Vec<(String, bool)> {
        found["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .map(|job| (job["name"].as_str().unwrap().to_string(), job["changed"].as_bool().unwrap()))
            .collect()
    };
    assert_eq!(
        names(&before),
        [("shop.mail.digest".to_string(), false), ("shop.tasks.send_receipt".to_string(), false)]
    );
    assert_eq!(before["celeryApp"], "shop.celery:app");
    assert_eq!(before["jobs"][1]["takes"], json!(["order_id", "copy_to=None"]));
    assert!(before["templates"]["celery"].as_str().unwrap().starts_with("id=$(celery -A shop.celery:app call {name}"));

    // The task writes a job and touches the file of another: both come first.
    std::fs::write(folder.join("shop/tasks.py"), format!("{TASKS}\n@shared_task\ndef refund(order_id):\n    ...\n"))
        .unwrap();
    let after = asked(&state, "jobs.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        names(&after),
        [
            ("shop.tasks.refund".to_string(), true),
            ("shop.tasks.send_receipt".to_string(), true),
            ("shop.mail.digest".to_string(), false)
        ]
    );
}

#[tokio::test]
async fn a_job_is_started_with_its_arguments_and_what_it_printed_is_kept_after_it_ends() {
    let sandbox = Sandbox::new("jobs-run");
    let project = sandbox.project();
    std::fs::write(project.join("tasks.py"), TASKS).unwrap();
    std::fs::write(project.join(".env"), "SHOP_KEY=sk-secret-value-123\n").unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let id = "celery:tasks.send_receipt";
    let run = |args: &str, kwargs: &str| json!({ "taskId": task_id, "id": id, "args": args, "kwargs": kwargs });

    // The project's own line stands in for Celery: it says what it was given, three ways.
    let own = "echo called {name} with {args} and {kwargs}; echo \"from the environment: $AE_ARGS $AE_KWARGS\"; echo \"key $SHOP_KEY\"; exit 4";
    asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "celery", "template": own })).await.unwrap();
    assert!(asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "cron", "template": "x" })).await.is_err());
    let kept = asked(&state, "jobs.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(kept["settings"]["celery"], own);

    let never = asked(&state, "jobs.state", json!({ "taskId": task_id, "id": id })).await.unwrap();
    assert_eq!(
        never,
        json!({
            "running": false, "termId": null, "exit": null, "output": null, "startedAt": null, "tookMs": null,
            "command": null, "here": false
        })
    );

    let started = asked(&state, "jobs.run", run("[42, \"tea\"]", "{\"copy_to\": \"a@b.c\"}")).await.unwrap();
    assert!(started["termId"].is_u64());
    assert!(
        started["command"]
            .as_str()
            .unwrap()
            .starts_with("echo called tasks.send_receipt with '[42,\"tea\"]' and '{\"copy_to\":\"a@b.c\"}'")
    );
    let ended = state_until(&state, &task_id, id, |now| now["running"] == false && now["exit"].is_u64()).await;
    assert_eq!(ended["exit"], 4, "how it ended is kept");
    let printed = ended["output"].as_str().unwrap();
    assert!(printed.contains("called tasks.send_receipt with [42,\"tea\"] and {\"copy_to\":\"a@b.c\"}"), "{printed}");
    assert!(printed.contains("from the environment: [42,\"tea\"] {\"copy_to\":\"a@b.c\"}"), "{printed}");
    assert!(
        printed.contains("key ") && !printed.contains("sk-secret-value-123"),
        "a secret of the task is never shown: {printed}"
    );

    // What is not JSON never reaches a shell, and a job that is not there is not started.
    assert!(
        asked(&state, "jobs.run", run("[42", ""))
            .await
            .unwrap_err()
            .to_string()
            .starts_with("The arguments are not JSON")
    );
    let unknown =
        asked(&state, "jobs.run", json!({ "taskId": task_id, "id": "celery:nowhere" })).await.unwrap_err().to_string();
    assert_eq!(unknown, "This project has no job celery:nowhere");

    // One run of a job at a time; a run can be stopped.
    asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "celery", "template": "echo started; sleep 30" }))
        .await
        .unwrap();
    asked(&state, "jobs.run", run("", "")).await.unwrap();
    let going =
        state_until(&state, &task_id, id, |now| now["output"].as_str().is_some_and(|text| text.contains("started")))
            .await;
    assert_eq!(going["running"], true);
    let twice = asked(&state, "jobs.run", run("", "")).await.unwrap_err().to_string();
    assert_eq!(twice, "tasks.send_receipt is running already. Stop it first, or wait for it to end.");
    asked(&state, "jobs.stop", json!({ "taskId": task_id, "id": id })).await.unwrap();
    state_until(&state, &task_id, id, |now| now["running"] == false).await;
    state.terminals.close_all();
}

#[tokio::test]
async fn how_every_job_of_a_task_stands_is_told_in_one_answer_with_the_line_it_was_started_with() {
    let sandbox = Sandbox::new("jobs-runs");
    let project = sandbox.project();
    std::fs::write(project.join("tasks.py"), format!("{TASKS}\n@shared_task\ndef digest():\n    ...\n")).unwrap();
    std::fs::write(project.join(".env"), "SHOP_KEY=sk-secret-value-123\n").unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let runs = || asked(&state, "jobs.runs", json!({ "taskId": task_id }));
    assert_eq!(runs().await.unwrap(), json!({ "runs": {} }), "nothing ran yet");

    // One ends by itself; the other is still running when it is asked about.
    let own = "echo \"{name} with $AE_ARGS and $SHOP_KEY\"; case {name} in *digest) sleep 30;; esac; exit 2";
    asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "celery", "template": own })).await.unwrap();
    let receipt = "celery:tasks.send_receipt";
    asked(&state, "jobs.run", json!({ "taskId": task_id, "id": receipt, "args": "[42]" })).await.unwrap();
    state_until(&state, &task_id, receipt, |now| now["exit"].is_u64()).await;
    asked(&state, "jobs.run", json!({ "taskId": task_id, "id": "celery:tasks.digest" })).await.unwrap();
    state_until(&state, &task_id, "celery:tasks.digest", |now| now["running"] == true).await;

    let all = runs().await.unwrap();
    let all = all["runs"].as_object().unwrap();
    assert_eq!(
        all.keys().map(String::as_str).collect::<Vec<_>>(),
        ["celery:tasks.digest", "celery:tasks.send_receipt"]
    );
    // Each ran one way, the usual one: a list of one run each.
    assert_eq!((all[receipt].as_array().unwrap().len(), all["celery:tasks.digest"].as_array().unwrap().len()), (1, 1));
    let ended = &all[receipt][0];
    assert_eq!((ended["running"].as_bool(), ended["exit"].as_u64()), (Some(false), Some(2)));
    assert_eq!(ended["here"], false);
    assert!(ended["output"].as_str().unwrap().contains("tasks.send_receipt with [42]"));
    assert!(ended["tookMs"].is_u64() && ended["startedAt"].is_u64(), "{ended}");
    let command = ended["command"].as_str().unwrap();
    assert!(command.starts_with("echo \"tasks.send_receipt with $AE_ARGS"), "{command}");
    assert!(!ended["output"].as_str().unwrap().contains("sk-secret-value-123"), "a secret is never shown");
    let going = &all["celery:tasks.digest"][0];
    assert_eq!((going["running"].as_bool(), going["tookMs"].is_null()), (Some(true), true));
    assert!(going["command"].as_str().unwrap().starts_with("echo \"tasks.digest with"), "{going}");

    // Stopped by hand, it is no longer anything to tell of.
    asked(&state, "jobs.stop", json!({ "taskId": task_id, "id": "celery:tasks.digest" })).await.unwrap();
    state_until(&state, &task_id, "celery:tasks.digest", |now| now["running"] == false).await;
    let all = runs().await.unwrap();
    assert_eq!(all["runs"].as_object().unwrap().keys().collect::<Vec<_>>(), [receipt]);
    // Asked of one job, the answer is of that job alone.
    let one = asked(&state, "jobs.runs", json!({ "taskId": task_id, "id": receipt })).await.unwrap();
    assert_eq!(one["runs"].as_object().unwrap().keys().collect::<Vec<_>>(), [receipt]);
    let none = asked(&state, "jobs.runs", json!({ "taskId": task_id, "id": "celery:tasks.digest" })).await.unwrap();
    assert_eq!(none, json!({ "runs": {} }));
    state.terminals.close_all();
}

#[tokio::test]
async fn a_job_of_a_queue_is_run_here_past_its_queue_and_a_command_has_no_queue_to_pass() {
    let sandbox = Sandbox::new("jobs-here");
    let project = sandbox.project();
    std::fs::write(project.join("tasks.py"), TASKS).unwrap();
    std::fs::create_dir_all(project.join("shop/management/commands")).unwrap();
    std::fs::write(
        project.join("shop/management/commands/expire_carts.py"),
        "from django.core.management.base import BaseCommand\n\nclass Command(BaseCommand):\n    pass\n",
    )
    .unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let id = "celery:tasks.send_receipt";

    // The lines that run a job here are told apart from the ones for the queue, and only queues have them.
    let found = asked(&state, "jobs.get", json!({ "taskId": task_id })).await.unwrap();
    let here = found["hereTemplates"].as_object().unwrap();
    assert_eq!(here.keys().map(String::as_str).collect::<Vec<_>>(), vec!["activejob", "celery", "dramatiq", "sidekiq"]);
    assert!(here["celery"].as_str().unwrap().contains("job.apply(args="), "{}", here["celery"]);
    assert_eq!(found["hereSettings"]["celery"], "");

    // Each has a line of the project's own, kept apart from the other.
    let queue = "echo \"put on the queue: $AE_ARGS\"";
    let own = "echo \"done here: {name} $AE_ARGS $AE_KWARGS\"";
    asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "celery", "template": queue })).await.unwrap();
    asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "celery", "template": own, "here": true }))
        .await
        .unwrap();
    let found = asked(&state, "jobs.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (found["settings"]["celery"].as_str(), found["hereSettings"]["celery"].as_str()),
        (Some(queue), Some(own))
    );

    // Run here: the line for here, with the same arguments, and the answer says which way it went.
    let run = |here: bool| json!({ "taskId": task_id, "id": id, "args": "[42]", "kwargs": "{\"copy_to\": \"a@b.c\"}", "here": here });
    let started = asked(&state, "jobs.run", run(true)).await.unwrap();
    assert_eq!(started["here"], true);
    let ended = state_until(&state, &task_id, id, |now| now["running"] == false && now["exit"].is_u64()).await;
    assert_eq!(
        ended["output"].as_str().map(str::trim),
        Some("done here: tasks.send_receipt [42] {\"copy_to\":\"a@b.c\"}")
    );
    // And the queue is still where "Run" sends it.
    let started = asked(&state, "jobs.run", run(false)).await.unwrap();
    assert_eq!(started["here"], false);
    let ended = state_until(&state, &task_id, id, |now| {
        now["running"] == false && now["output"].as_str().is_some_and(|text| text.contains("queue"))
    })
    .await;
    assert_eq!(ended["output"].as_str().map(str::trim), Some("put on the queue: [42]"));

    // A command runs here already: it has no queue to pass, and no line for it.
    let command = found["jobs"].as_array().unwrap().iter().find(|job| job["kind"] == "django").unwrap()["id"].clone();
    let refused =
        asked(&state, "jobs.run", json!({ "taskId": task_id, "id": command, "here": true })).await.unwrap_err();
    assert_eq!(refused.to_string(), "Only a job of a queue can be run past its queue: this one runs here already.");
    let refused =
        asked(&state, "jobs.set", json!({ "taskId": task_id, "kind": "django", "template": "x", "here": true })).await;
    assert_eq!(
        refused.unwrap_err().to_string(),
        "Only a job of a queue can be run past its queue: this one runs here already."
    );
    state.terminals.close_all();
}

#[tokio::test]
async fn the_last_run_through_the_queue_and_the_last_run_here_are_kept_apart_and_one_runs_at_a_time() {
    let sandbox = Sandbox::new("jobs-ways");
    let project = sandbox.project();
    std::fs::write(project.join("tasks.py"), TASKS).unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let id = "celery:tasks.send_receipt";
    let set =
        |template: &str, here: bool| json!({ "taskId": task_id, "kind": "celery", "template": template, "here": here });
    let run = |args: &str, here: bool| json!({ "taskId": task_id, "id": id, "args": args, "here": here });
    // Each run as (here, exit, what it printed).
    let told = |runs: &[Value]| -> Vec<(bool, Option<u64>, String)> {
        runs.iter()
            .map(|run| {
                let printed = run["output"].as_str().unwrap_or_default().trim().to_string();
                (run["here"].as_bool().unwrap(), run["exit"].as_u64(), printed)
            })
            .collect()
    };
    asked(&state, "jobs.set", set("echo \"queue $AE_ARGS\"; exit 3", false)).await.unwrap();
    asked(&state, "jobs.set", set("echo \"here $AE_ARGS\"", true)).await.unwrap();

    // Through the queue, then here: both are kept, each with what it printed and how it ended.
    asked(&state, "jobs.run", run("[1]", false)).await.unwrap();
    state_until(&state, &task_id, id, |now| now["exit"] == 3).await;
    asked(&state, "jobs.run", run("[2]", true)).await.unwrap();
    state_until(&state, &task_id, id, |now| now["here"] == true && now["exit"] == 0).await;
    let both = runs_of(&state, &task_id, id).await;
    assert_eq!(
        told(&both),
        [(true, Some(0), "here [2]".to_string()), (false, Some(3), "queue [1]".to_string())],
        "the newest first"
    );
    assert!(both[0]["startedAt"].as_u64() >= both[1]["startedAt"].as_u64());
    assert_eq!(both[0]["command"], "echo \"here $AE_ARGS\"");
    assert_eq!(both[1]["command"], "echo \"queue $AE_ARGS\"; exit 3");
    // Each way is asked about by itself too.
    let queue = asked(&state, "jobs.state", json!({ "taskId": task_id, "id": id, "here": false })).await.unwrap();
    assert_eq!((queue["exit"].as_u64(), queue["here"].as_bool()), (Some(3), Some(false)));

    // A new run of one way takes the place of the last of that way alone.
    asked(&state, "jobs.run", run("[3]", false)).await.unwrap();
    state_until(&state, &task_id, id, |now| now["here"] == false && now["exit"] == 3).await;
    assert_eq!(
        told(&runs_of(&state, &task_id, id).await),
        [(false, Some(3), "queue [3]".to_string()), (true, Some(0), "here [2]".to_string())]
    );

    // One run at a time: while one goes through the queue, none is started here, and the other way around.
    asked(&state, "jobs.set", set("echo started; sleep 30", false)).await.unwrap();
    asked(&state, "jobs.run", run("[4]", false)).await.unwrap();
    state_until(&state, &task_id, id, |now| now["output"].as_str().is_some_and(|text| text.contains("started"))).await;
    let refused = asked(&state, "jobs.run", run("[5]", true)).await.unwrap_err().to_string();
    assert_eq!(refused, "tasks.send_receipt is running already. Stop it first, or wait for it to end.");
    let now = runs_of(&state, &task_id, id).await;
    assert_eq!((now[0]["running"].as_bool(), now[0]["here"].as_bool()), (Some(true), Some(false)));
    assert_eq!(told(&now[1..]), [(true, Some(0), "here [2]".to_string())], "the run here is as it was");
    // Stop stops it whichever way it went; stopped by hand, it is nothing to tell of, and the other stays.
    asked(&state, "jobs.stop", json!({ "taskId": task_id, "id": id })).await.unwrap();
    state_until(&state, &task_id, id, |now| now["running"] == false).await;
    assert_eq!(told(&runs_of(&state, &task_id, id).await), [(true, Some(0), "here [2]".to_string())]);

    asked(&state, "jobs.set", set("echo started; sleep 30", true)).await.unwrap();
    asked(&state, "jobs.run", run("[6]", true)).await.unwrap();
    state_until(&state, &task_id, id, |now| now["running"] == true).await;
    let refused = asked(&state, "jobs.run", run("[7]", false)).await.unwrap_err().to_string();
    assert_eq!(refused, "tasks.send_receipt is running already. Stop it first, or wait for it to end.");
    asked(&state, "jobs.stop", json!({ "taskId": task_id, "id": id })).await.unwrap();
    state_until(&state, &task_id, id, |now| now["running"] == false).await;
    state.terminals.close_all();
}
