//! Making, renaming and deleting files by hand.

mod common;

use ae_core::marks::Author;
use common::*;
use serde_json::Value;
use std::path::PathBuf;

const FILE: &str = "src/middleware/rateLimit.ts";

async fn started(sandbox: &Sandbox) -> (std::sync::Arc<ae_core::tasks::Manager>, String, PathBuf) {
    let project_dir = git_project(sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (manager, task.row.id.clone(), PathBuf::from(&task.row.cwd))
}

fn file_events(manager: &ae_core::tasks::Manager, id: &str) -> Vec<Value> {
    manager.history(id).unwrap().into_iter().filter(|e| is(e, "user_file")).collect()
}

#[tokio::test]
async fn a_new_file_starts_as_its_place_says_and_a_package_folder_gets_its_init() {
    let sandbox = Sandbox::new("file-starter");
    let (manager, id, root) = started(&sandbox).await;

    // A Java file starts with its package and its class, and the lines count as the user's.
    let made = manager.file_create(&id, "app/src/main/java/com/shop/Wallet.java", false, false).unwrap();
    assert_eq!(made["started"], true);
    assert_eq!(
        std::fs::read_to_string(root.join("app/src/main/java/com/shop/Wallet.java")).unwrap(),
        "package com.shop;\n\npublic class Wallet {\n}\n"
    );
    let changed = manager.changed_files(&id).unwrap();
    let review = changed.iter().find(|file| file.path.ends_with("Wallet.java")).expect("the new file is listed");
    assert_eq!((review.your_lines, review.agent_lines), (4, 0));
    // The next one reads the package off the file beside it, also where the folders say something else.
    std::fs::create_dir_all(root.join("odd")).unwrap();
    std::fs::write(root.join("odd/Seen.kt"), "package org.example.seen\n").unwrap();
    manager.file_create(&id, "odd/Entry.kt", false, false).unwrap();
    assert_eq!(
        std::fs::read_to_string(root.join("odd/Entry.kt")).unwrap(),
        "package org.example.seen\n\nclass Entry\n"
    );
    // Any other file starts empty, and says so.
    let plain = manager.file_create(&id, "app/notes.md", false, false).unwrap();
    assert_eq!(plain["started"], false);
    assert_eq!(std::fs::read_to_string(root.join("app/notes.md")).unwrap(), "");

    // A folder that is asked for with its `__init__.py` gets it, and both are told of.
    let folder = manager.file_create(&id, "app/repository", true, true).unwrap();
    assert_eq!(folder["path"], "app/repository");
    assert_eq!(std::fs::read_to_string(root.join("app/repository/__init__.py")).unwrap(), "");
    let made: Vec<String> = file_events(&manager, &id)
        .iter()
        .filter(|event| event["action"] == "created")
        .map(|event| event["path"].as_str().unwrap().to_string())
        .collect();
    assert!(made.ends_with(&["app/repository".to_string(), "app/repository/__init__.py".to_string()]), "{made:?}");
    // Not asked for, there is none.
    manager.file_create(&id, "app/plain", true, false).unwrap();
    assert!(!root.join("app/plain/__init__.py").exists());
}

#[tokio::test]
async fn a_new_file_is_made_with_its_folders_and_counts_as_the_users() {
    let sandbox = Sandbox::new("file-create");
    let (manager, id, root) = started(&sandbox).await;

    let made = manager.file_create(&id, "src/limits/config.ts", false, false).unwrap();
    assert_eq!(made["path"], "src/limits/config.ts");
    assert_eq!(std::fs::read_to_string(root.join("src/limits/config.ts")).unwrap(), "");
    manager.file_create(&id, "docs", true, false).unwrap();
    assert!(root.join("docs").is_dir());

    // It is waiting for review as a file the user made, and the agent will be told.
    let changed = manager.changed_files(&id).unwrap();
    let review = changed.iter().find(|file| file.path == "src/limits/config.ts").expect("the new file is listed");
    assert!(review.exists && !review.existed);
    let told = file_events(&manager, &id);
    assert_eq!(told[0]["action"], "created");
    // A point to rewind to was saved before the first change by hand.
    let points = manager.checkpoints(&id).unwrap();
    assert_eq!(points["checkpoints"].as_array().unwrap().last().unwrap()["kind"], "edit");

    // What cannot be made says why, and makes nothing.
    for (path, why) in [
        ("src/limits/config.ts", "already something called"),
        ("../outside.ts", "\"..\""),
        ("", "Give a name"),
        ("a//b.ts", "empty parts"),
    ] {
        let error = manager.file_create(&id, path, false, false).unwrap_err().to_string();
        assert!(error.contains(why), "{path}: {error}");
    }
    assert!(!root.parent().unwrap().join("outside.ts").exists());
}

#[tokio::test]
async fn a_renamed_file_keeps_what_is_known_about_its_lines() {
    let sandbox = Sandbox::new("file-rename");
    let (manager, id, root) = started(&sandbox).await;
    // The agent changes one line of the file first.
    let mut events = manager.subscribe();
    manager.prompt(&id, "Fix the limit".into()).await.unwrap();
    let seen = until(&mut events, &id, |e| is(e, "permission_request")).await;
    let request = seen.last().unwrap()["requestId"].as_str().unwrap().to_string();
    manager.answer_permission(&id, &request, Some("allow-once".into())).unwrap();
    until(&mut events, &id, |e| state_is(e, "idle")).await;

    let done = manager.file_rename(&id, FILE, "src/middleware/limiter.ts").unwrap();
    assert_eq!(done["moved"][0]["from"], FILE);
    assert_eq!(done["moved"][0]["to"], "src/middleware/limiter.ts");
    assert!(!root.join(FILE).exists());
    assert!(root.join("src/middleware/limiter.ts").is_file());
    // The agent's line is still the agent's under the new name.
    let review = manager.review_of(&id, "src/middleware/limiter.ts").unwrap();
    assert_eq!(review.agent_lines, 1);
    assert_eq!(review.your_lines, 0);
    assert_eq!(file_events(&manager, &id).last().unwrap()["to"], "src/middleware/limiter.ts");

    // A whole folder moves with everything in it.
    let done = manager.file_rename(&id, "src/middleware", "src/guards").unwrap();
    assert_eq!(done["moved"][0]["to"], "src/guards/limiter.ts");
    assert_eq!(done["to"], "src/guards");
    assert!(root.join("src/guards/limiter.ts").is_file());
    assert_eq!(manager.review_of(&id, "src/guards/limiter.ts").unwrap().agent_lines, 1);

    // A name that is taken, or a file that is not there, is refused.
    let error = manager.file_rename(&id, "README.md", "src/guards/limiter.ts").unwrap_err().to_string();
    assert!(error.contains("already something called"), "{error}");
    assert!(manager.file_rename(&id, "nothing.ts", "x.ts").is_err());
    assert!(root.join("README.md").is_file());
}

#[tokio::test]
async fn a_deleted_file_is_kept_and_can_be_put_back() {
    let sandbox = Sandbox::new("file-delete");
    let (manager, id, root) = started(&sandbox).await;
    // A file git does not know is the one that could be lost for good.
    std::fs::write(root.join(".env"), "SECRET=1\n").unwrap();
    manager.observe(&id, ".env", Author::You, None).unwrap();

    let gone = manager.file_delete(&id, ".env").unwrap();
    assert_eq!(gone["files"][0], ".env");
    assert!(!root.join(".env").exists());
    let kept = gone["keptAs"].as_str().unwrap().to_string();
    assert!(sandbox.data().join("trash").join(&id).join(&kept).join(".env").is_file(), "it is kept, not destroyed");

    let back = manager.file_restore(&id, &kept).unwrap();
    assert_eq!(back["path"], ".env");
    assert_eq!(std::fs::read_to_string(root.join(".env")).unwrap(), "SECRET=1\n");
    assert!(manager.file_restore(&id, &kept).is_err(), "it can be put back once");
    let actions: Vec<String> =
        file_events(&manager, &id).iter().map(|e| e["action"].as_str().unwrap().to_string()).collect();
    assert_eq!(actions, ["deleted", "restored"]);

    // A folder goes and comes back whole; a file known to git shows as deleted in between.
    let gone = manager.file_delete(&id, "src").unwrap();
    assert_eq!(gone["files"][0], FILE);
    assert!(!root.join("src").exists());
    let deleted = manager.changed_files(&id).unwrap();
    assert!(deleted.iter().any(|file| file.path == FILE && !file.exists && file.existed));
    manager.file_restore(&id, gone["keptAs"].as_str().unwrap()).unwrap();
    assert!(root.join(FILE).is_file());

    // What must never go: the folder itself, what belongs to git, anything outside.
    assert!(manager.file_delete(&id, "").is_err());
    assert!(manager.file_delete(&id, ".git").unwrap_err().to_string().contains("belongs to git"));
    assert!(manager.file_delete(&id, "../project").is_err());
    assert!(manager.file_restore(&id, "../../etc").is_err());
    // Putting back onto a name that is taken again is refused.
    let gone = manager.file_delete(&id, "README.md").unwrap();
    std::fs::write(root.join("README.md"), "new\n").unwrap();
    let error = manager.file_restore(&id, gone["keptAs"].as_str().unwrap()).unwrap_err().to_string();
    assert!(error.contains("again"), "{error}");
    assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "new\n");
}

/// Reads what the core tells every window until one message is the one waited for.
async fn told(events: &mut tokio::sync::broadcast::Receiver<Value>, wanted: impl Fn(&Value) -> bool) -> Value {
    let wait = async {
        loop {
            let message = events.recv().await.expect("event stream stays open");
            if wanted(&message) {
                return message;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), wait).await.expect("the core never said so")
}

fn names(list: &Value, one: &str) -> bool {
    list.as_array().is_some_and(|all| all.iter().any(|entry| entry == one))
}

#[tokio::test]
async fn what_another_program_does_in_the_folder_is_told_and_counts_as_changed() {
    let sandbox = Sandbox::new("file-watch");
    let (manager, id, root) = started(&sandbox).await;
    let about = |message: &Value, event: &str| message["event"] == event && message["data"]["taskId"] == id.as_str();

    // A window shows the files of the task. Nothing is watched before that.
    manager.files_watch(7, &id, vec![]).unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let mut events = manager.subscribe();

    // A folder and a file made the way a terminal or another program makes them: not through the editor.
    std::fs::create_dir(root.join("made-outside")).unwrap();
    std::fs::write(root.join("made-outside/notes.txt"), "one line\n").unwrap();
    // The tree is told which folder lists other entries now.
    told(&mut events, |message| about(message, "files.disk") && names(&message["data"]["folders"], "")).await;
    // And the file counts as changed, by the user: no agent was at work.
    told(&mut events, |message| {
        about(message, "review.changed") && names(&message["data"]["paths"], "made-outside/notes.txt")
    })
    .await;
    told(&mut events, |message| about(message, "git.changed")).await;
    let changed = manager.changed_files(&id).unwrap();
    let review = changed.iter().find(|file| file.path == "made-outside/notes.txt").expect("the new file is listed");
    assert!(review.exists && !review.existed);
    assert_eq!((review.your_lines, review.agent_lines), (1, 0));

    // Removed again from outside: it is no change any more.
    std::fs::remove_dir_all(root.join("made-outside")).unwrap();
    told(&mut events, |message| {
        about(message, "review.changed") && names(&message["data"]["paths"], "made-outside/notes.txt")
    })
    .await;
    assert!(!manager.changed_files(&id).unwrap().iter().any(|file| file.path == "made-outside/notes.txt"));

    // With no window on the task, its folder is not watched.
    manager.files_unwatch(7, &id);
    let mut events = manager.subscribe();
    std::fs::write(root.join("unseen.txt"), "x\n").unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(900)).await;
    while let Ok(message) = events.try_recv() {
        assert!(message["event"] != "files.disk", "{message}");
    }
}
