//! What the user typed and has not saved: kept by the core outside the project,
//! read back after a restart, thrown away by a save, and asked for before the app closes.

mod common;

use ae_core::byhand::Place;
use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

/// A folder with one file and no git, opened as a task worked on by hand.
async fn task_by_hand(sandbox: &Sandbox) -> (AppState, String, std::path::PathBuf) {
    let folder = sandbox.project();
    std::fs::create_dir_all(folder.join("app")).unwrap();
    std::fs::write(folder.join("app/main.py"), "print('hello')\n").unwrap();
    let state = AppState::new(sandbox.manager());
    let project = state.manager.add_project(&folder.to_string_lossy(), None).unwrap();
    let task = state.manager.open_by_hand(&project.id, "Edit by hand", Place::Folder).await.unwrap();
    (state, task.row.id, folder)
}

fn files_under(dir: &Path) -> Vec<String> {
    let mut found = Vec::new();
    let mut waiting = vec![dir.to_path_buf()];
    while let Some(next) = waiting.pop() {
        for entry in std::fs::read_dir(&next).unwrap().flatten() {
            if entry.file_type().unwrap().is_dir() {
                waiting.push(entry.path());
            } else {
                // With "/" between the parts on every system, as the core names paths in a task.
                let relative = entry.path().strip_prefix(dir).unwrap().to_path_buf();
                let parts: Vec<String> =
                    relative.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect();
                found.push(parts.join("/"));
            }
        }
    }
    found.sort();
    found
}

#[tokio::test]
async fn unsaved_text_is_kept_outside_the_project_and_read_back_by_a_core_started_again() {
    let sandbox = Sandbox::new("unsaved-kept");
    let (state, id, folder) = task_by_hand(&sandbox).await;
    let opened = dispatch(&state, "files.read", &json!({ "taskId": id, "path": "app/main.py" })).await.unwrap();
    let version = opened["file"]["version"].clone();
    let layout =
        json!({ "tabs": [{ "path": "app/main.py", "anchor": 20, "head": 20, "top": 1 }], "current": "app/main.py" });

    let answer = dispatch(
        &state,
        "unsaved.put",
        &json!({
            "taskId": id,
            "layout": layout,
            "files": [{ "path": "app/main.py", "text": "print('hello')\nprint('mine')\n", "version": version }],
        }),
    )
    .await
    .unwrap();
    assert_eq!(answer["problems"], json!([]));
    // Nothing was written to the project: the file is as it was, and nothing new is in its folder.
    assert_eq!(std::fs::read_to_string(folder.join("app/main.py")).unwrap(), "print('hello')\n");
    assert_eq!(files_under(&folder), ["app/main.py"]);
    assert!(files_under(&sandbox.data().join("unsaved")).iter().any(|file| file.ends_with(".json")));

    // A core started again on the same data reads it all back.
    drop(state);
    let again = AppState::new(sandbox.manager());
    let kept = dispatch(&again, "unsaved.read", &json!({ "taskId": id })).await.unwrap();
    assert_eq!(kept["layout"], layout);
    assert_eq!(kept["files"].as_array().unwrap().len(), 1);
    assert_eq!(kept["files"][0]["path"], "app/main.py");
    assert_eq!(kept["files"][0]["text"], "print('hello')\nprint('mine')\n");
    assert_eq!(kept["files"][0]["version"], version);
}

#[tokio::test]
async fn a_save_or_a_copy_that_reads_as_the_disk_throws_the_copy_away() {
    let sandbox = Sandbox::new("unsaved-saved");
    let (state, id, folder) = task_by_hand(&sandbox).await;
    let opened = dispatch(&state, "files.read", &json!({ "taskId": id, "path": "app/main.py" })).await.unwrap();
    let version = opened["file"]["version"].clone();
    let copies = |state: &AppState| {
        let (state, id) = (state.clone(), id.clone());
        async move {
            let kept = dispatch(&state, "unsaved.read", &json!({ "taskId": id })).await.unwrap();
            kept["files"]
                .as_array()
                .unwrap()
                .iter()
                .map(|copy| copy["path"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        }
    };
    let put =
        |text: &str| json!({ "taskId": id, "files": [{ "path": "app/main.py", "text": text, "version": version }] });

    dispatch(&state, "unsaved.put", &put("print('mine')\n")).await.unwrap();
    assert_eq!(copies(&state).await, ["app/main.py"]);
    let saved = dispatch(
        &state,
        "files.write",
        &json!({ "taskId": id, "path": "app/main.py", "text": "print('mine')\n", "version": version }),
    )
    .await
    .unwrap();
    assert!(copies(&state).await.is_empty(), "a save throws the copy away");

    // A copy that comes after the save, with the text that was saved, is not kept: there is nothing to lose.
    dispatch(&state, "unsaved.put", &put("print('mine')\n")).await.unwrap();
    assert!(copies(&state).await.is_empty());
    assert_eq!(std::fs::read_to_string(folder.join("app/main.py")).unwrap(), "print('mine')\n");

    // Typed on, then the copy is given up ("Discard"): it goes, the file stays.
    let version = saved["file"]["version"].clone();
    dispatch(
        &state,
        "unsaved.put",
        &json!({ "taskId": id, "files": [{ "path": "app/main.py", "text": "more", "version": version }] }),
    )
    .await
    .unwrap();
    assert_eq!(copies(&state).await, ["app/main.py"]);
    dispatch(&state, "unsaved.put", &json!({ "taskId": id, "drop": ["app/main.py"] })).await.unwrap();
    assert!(copies(&state).await.is_empty());
}

#[tokio::test]
async fn an_archived_task_keeps_its_copies_until_they_are_old() {
    let sandbox = Sandbox::new("unsaved-archived");
    let (state, id, _folder) = task_by_hand(&sandbox).await;
    dispatch(
        &state,
        "unsaved.put",
        &json!({ "taskId": id, "files": [{ "path": "app/main.py", "text": "mine", "version": null }] }),
    )
    .await
    .unwrap();
    state.manager.archive(&id).await.unwrap();
    // The archived task cannot be asked about any more, but what it kept is still on disk, with a note.
    assert!(dispatch(&state, "unsaved.read", &json!({ "taskId": id })).await.is_err());
    let kept = files_under(&sandbox.data().join("unsaved"));
    assert!(kept.iter().any(|file| file.ends_with("/archived")), "{kept:?}");
    assert!(kept.iter().any(|file| file.contains("/files/")), "{kept:?}");
    // A start of the core a day later keeps it; only after a month is it thrown away (see the unit tests).
    sandbox.manager().recover().unwrap();
    assert!(files_under(&sandbox.data().join("unsaved")).iter().any(|file| file.contains("/files/")));
}

#[tokio::test]
async fn before_the_app_closes_every_window_is_asked_for_what_it_has_not_sent() {
    let sandbox = Sandbox::new("unsaved-flush");
    let manager = sandbox.manager();

    // No window: nothing to wait for.
    assert!(manager.flush_unsaved(Duration::from_secs(5)).await);

    // Two windows: the flush ends once both have answered.
    let first = manager.window_opened();
    let second = manager.window_opened();
    let mut events = manager.subscribe();
    let waiting = tokio::spawn({
        let manager = manager.clone();
        async move { manager.flush_unsaved(Duration::from_secs(5)).await }
    });
    let asked: Value = loop {
        let event = events.recv().await.unwrap();
        if event["event"] == "unsaved.flush" {
            break event;
        }
    };
    let ticket = asked["data"]["ticket"].as_u64().unwrap();
    manager.unsaved_flushed(first.id(), ticket);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(!waiting.is_finished(), "one window has not answered yet");
    manager.unsaved_flushed(second.id(), ticket);
    assert!(waiting.await.unwrap());

    // A window that goes away is not waited for.
    let waiting = tokio::spawn({
        let manager = manager.clone();
        async move { manager.flush_unsaved(Duration::from_secs(5)).await }
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    drop(first);
    drop(second);
    assert!(tokio::time::timeout(Duration::from_secs(1), waiting).await.unwrap().unwrap());

    // A window that never answers holds the app back no longer than it was given.
    let _silent = manager.window_opened();
    let started = std::time::Instant::now();
    assert!(!manager.flush_unsaved(Duration::from_millis(200)).await);
    assert!(started.elapsed() < Duration::from_secs(2));
}
