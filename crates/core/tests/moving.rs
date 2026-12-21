//! A task moved to another project's folder, against the practice agent.

mod common;

use common::*;
use std::path::{Path, PathBuf};

/// A second repository beside the sandbox's project: the frontend of the same product.
fn frontend(sandbox: &Sandbox) -> PathBuf {
    let dir = sandbox.0.join("frontend");
    std::fs::create_dir_all(dir.join("src")).unwrap();
    std::fs::write(dir.join("src/login.tsx"), "export const Login = () => null;\n").unwrap();
    git(&dir, &["init", "-q", "-b", "main"]);
    git(&dir, &["config", "user.name", "Test"]);
    git(&dir, &["config", "user.email", "test@example.com"]);
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "-q", "-m", "Start"]);
    dir
}

#[tokio::test]
async fn a_task_moves_to_another_folder_keeping_or_throwing_away_what_was_done() {
    let sandbox = Sandbox::new("moving");
    let manager = sandbox.manager();
    let back_dir = git_project(&sandbox);
    let front_dir = frontend(&sandbox);
    let back = manager.add_project(&back_dir.to_string_lossy(), None).unwrap();
    let front = manager.add_project(&front_dir.to_string_lossy(), None).unwrap();

    let mut events = manager.subscribe();
    let task = manager.create(&back.id, "mock", "The login page shows no error").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    let old_cwd = PathBuf::from(&task.row.cwd);
    std::fs::write(old_cwd.join("notes.txt"), "started in the backend\n").unwrap();

    // Moved without a word to the agent, and with the backend's work kept where it is.
    let moved = manager.move_task(&id, &front.id, false, false).await.unwrap();
    assert_eq!(moved.row.project_id, front.id);
    let new_cwd = PathBuf::from(&moved.row.cwd);
    assert_ne!(new_cwd, old_cwd);
    assert!(new_cwd.join("src/login.tsx").is_file(), "the new working copy is the frontend's");
    let branch = moved.row.branch.clone().unwrap();
    assert!(branch.starts_with("task/"), "{branch}");
    assert_eq!(git(&front_dir, &["branch", "--list", &branch]).trim_start_matches(['*', '+', ' ']), branch);
    assert_eq!(moved.row.agent_session, None, "the old agent's session means nothing in the new folder");
    assert_eq!(std::fs::read_to_string(old_cwd.join("notes.txt")).unwrap(), "started in the backend\n");
    let said = manager.history(&id).unwrap();
    let note = said.iter().rev().find(|e| is(e, "task_moved")).unwrap();
    assert_eq!((note["fromName"].as_str(), note["toName"].as_str()), (Some("project"), Some("frontend")));
    assert_eq!((note["discarded"].as_bool(), note["told"].as_bool()), (Some(false), Some(false)));
    assert!(!said.iter().any(|e| is(e, "user_message") && e["text"].as_str().unwrap().contains("moved")));

    // The same folder again is refused; a task that is not there neither.
    let again = manager.move_task(&id, &front.id, false, false).await.unwrap_err().to_string();
    assert!(again.contains("already"), "{again}");
    assert!(manager.move_task("no-such-task", &back.id, false, false).await.is_err());

    // Moved back with the frontend's work thrown away, and the agent told at once: it works there.
    std::fs::write(new_cwd.join("src/login.tsx"), "export const Login = () => 'error';\n").unwrap();
    let back_again = manager.move_task(&id, &back.id, true, true).await.unwrap();
    assert_eq!(back_again.row.project_id, back.id);
    assert!(!new_cwd.exists(), "the frontend's working copy is gone");
    assert_eq!(git(&front_dir, &["branch", "--list", &branch]), "", "and its branch with it");
    assert_eq!(std::fs::read_to_string(front_dir.join("src/login.tsx")).unwrap(), "export const Login = () => null;\n");
    let seen = until(&mut events, &id, |e| is(e, "user_message")).await;
    let told = seen.iter().rev().find(|e| is(e, "user_message")).unwrap()["text"].as_str().unwrap().to_string();
    assert!(told.contains("This task has moved to another folder: project"), "{told}");
    assert!(told.contains("What was done in frontend was thrown away."), "{told}");
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    // Back where it began, it finds what it left there: the same working copy, with its notes.
    let now = manager.task(&id).unwrap();
    assert_eq!(PathBuf::from(&now.row.cwd), old_cwd);
    assert!(Path::new(&now.row.cwd).join("src/middleware/rateLimit.ts").is_file());
    assert_eq!(std::fs::read_to_string(old_cwd.join("notes.txt")).unwrap(), "started in the backend\n");
}
