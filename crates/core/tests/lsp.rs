//! Language servers: starting one for a task, carrying messages both ways, and stopping it with nothing left behind.
//!
//! The practice language server runs here (the practice agent started with
//! `--lsp`). The one real server started is Pyright, by one test, and only when
//! this computer has it. Nothing is installed.
#![cfg(unix)]

mod common;

use ae_core::lsp::{Lsp, ServerDef, known_servers, practice_server};
use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;
use tokio::sync::broadcast::Receiver;

/// A word on the command line of everything one test's server starts, to find its processes by.
fn marker() -> String {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    format!("ae-practice-lsp-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst))
}

/// How many processes carry the marker.
fn running(marker: &str) -> usize {
    let found = std::process::Command::new("pgrep").args(["-f", marker]).output().expect("pgrep runs");
    String::from_utf8_lossy(&found.stdout).split_whitespace().count()
}

async fn none_left(marker: &str) {
    for _ in 0..150 {
        if running(marker) == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{} processes of the language server are still running", running(marker));
}

/// The practice server behind a launcher that also starts a helper, the way a
/// real server starts a compiler next to itself. The helper keeps the server's
/// output open and would outlive it, if only the server itself were stopped.
fn practice_with_helper(marker: &str) -> ServerDef {
    let script = format!("sh -c 'sleep 30; true' \"$0\" & exec '{}' --lsp \"$0\"", mock_agent().display());
    let mut def = practice_server(Path::new("/bin/sh"));
    def.launches[0].args = vec!["-c".into(), script, marker.into()];
    def
}

/// A core's state whose language servers are the given ones, and a task with a file of the practice language.
async fn task_with(sandbox: &Sandbox, table: Vec<ServerDef>, idle: Duration) -> (AppState, String, String) {
    task_on(sandbox, |manager| Lsp::with(manager, table, idle)).await
}

/// A core's state whose language servers are the ones made here, and a task of the sandbox's project.
async fn task_on(
    sandbox: &Sandbox,
    lsp: impl FnOnce(Arc<ae_core::tasks::Manager>) -> Lsp,
) -> (AppState, String, String) {
    let manager = sandbox.manager();
    let mut state = AppState::new(manager.clone());
    state.lsp = Arc::new(lsp(manager.clone()));
    std::fs::write(sandbox.project().join("notes.practice"), "one\n").unwrap();
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (state, task.row.id, project.id)
}

/// Waits for an event of one kind that satisfies `wanted`.
async fn event(events: &mut Receiver<Value>, name: &str, wanted: impl Fn(&Value) -> bool) -> Value {
    let wait = async {
        loop {
            let message = events.recv().await.expect("event stream stays open");
            if message["event"] == name && wanted(&message["data"]) {
                return message["data"].clone();
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), wait).await.unwrap_or_else(|_| panic!("no {name} event in time"))
}

/// Sends one message to the practice server of a task, as a window would.
async fn send(state: &AppState, task_id: &str, window: u64, message: Value) -> anyhow::Result<Value> {
    let params = json!({ "taskId": task_id, "language": "practice", "window": window, "message": message });
    dispatch(state, "lsp.send", &params).await
}

fn opened(uri: &str, text: &str) -> Value {
    json!({
        "method": "textDocument/didOpen",
        "params": { "textDocument": { "uri": uri, "languageId": "practice", "version": 1, "text": text } }
    })
}

fn changed(uri: &str, text: &str) -> Value {
    json!({
        "method": "textDocument/didChange",
        "params": { "textDocument": { "uri": uri, "version": 7 }, "contentChanges": [{ "text": text }] }
    })
}

fn closed(uri: &str) -> Value {
    json!({ "method": "textDocument/didClose", "params": { "textDocument": { "uri": uri } } })
}

fn hover(id: &str, uri: &str, line: u64, character: u64) -> Value {
    json!({
        "id": id,
        "method": "textDocument/hover",
        "params": { "textDocument": { "uri": uri }, "position": { "line": line, "character": character } }
    })
}

/// The answer to the request with this id.
async fn answer(events: &mut Receiver<Value>, id: &str) -> Value {
    event(events, "lsp.message", |data| data["message"]["id"] == id).await["message"].clone()
}

/// What the server says is wrong in a file, the next time it says so.
async fn diagnostics(events: &mut Receiver<Value>, uri: &str) -> Vec<Value> {
    let said = event(events, "lsp.message", |data| {
        data["message"]["method"] == "textDocument/publishDiagnostics" && data["message"]["params"]["uri"] == uri
    })
    .await;
    said["message"]["params"]["diagnostics"].as_array().unwrap().clone()
}

#[tokio::test]
async fn a_server_starts_for_a_file_answers_and_is_stopped_with_its_task() {
    let sandbox = Sandbox::new("lsp-start");
    let marker = marker();
    let (state, task_id, _) = task_with(&sandbox, vec![practice_with_helper(&marker)], Duration::from_secs(60)).await;
    let mut events = state.manager.subscribe();

    let started = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.unwrap();
    assert_eq!(started["state"], "running", "{started}");
    assert_eq!(
        (&started["language"], &started["name"], &started["languageId"]),
        (&json!("practice"), &json!("Practice"), &json!("practice"))
    );
    assert_eq!(started["server"]["name"], "Practice language server");
    assert_eq!(started["capabilities"]["documentFormattingProvider"], true);
    assert_eq!(started["formatOnSave"], true, "files are formatted on save unless the user says no");
    // The server works in the task's folder.
    let root = started["root"].as_str().unwrap().to_string();
    assert_eq!(root, ae_core::lsp::file_uri(&state.manager.cwd(&task_id).unwrap()));
    assert_eq!(running(&marker), 2, "the server and the helper it started");
    assert_eq!(state.lsp.running(Some(&task_id)), 1);

    // The server asked its client for settings right after the start; the core answered for every window.
    let configured = event(&mut events, "lsp.message", |data| data["message"]["method"] == "practice/configured").await;
    assert_eq!(configured["message"]["params"]["answer"], json!([null, null]), "not a server of Python: no Python");
    assert!(started.get("python").is_none());
    assert_eq!((&configured["taskId"], &configured["language"]), (&json!(task_id), &json!("practice")));

    // A file is opened: the server says what is wrong in it.
    let uri = format!("{root}/notes.practice");
    send(&state, &task_id, 1, opened(&uri, "limits\n  FIXME here\n")).await.unwrap();
    let found = diagnostics(&mut events, &uri).await;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0]["range"]["start"], json!({ "line": 1, "character": 2 }));

    // A request goes to the server as it is; its answer comes back as an event with the same id.
    send(&state, &task_id, 1, hover("w1:1", &uri, 0, 2)).await.unwrap();
    let hovered = answer(&mut events, "w1:1").await;
    assert!(hovered["result"]["contents"]["value"].as_str().unwrap().contains("practice language server"), "{hovered}");

    // The same file a second time is the same server, not a second one.
    let again = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "other.practice" })).await.unwrap();
    assert_eq!(again["run"], started["run"]);
    assert_eq!(running(&marker), 2);

    // Archiving the task stops its server and everything the server started.
    dispatch(&state, "tasks.archive", &json!({ "taskId": task_id })).await.unwrap();
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!((&stopped["reason"], &stopped["language"]), (&json!("task"), &json!("practice")));
    none_left(&marker).await;
    assert_eq!(state.lsp.running(None), 0);
    let refused = send(&state, &task_id, 1, hover("w1:2", &uri, 0, 2)).await.unwrap_err();
    assert_eq!(refused.to_string(), "The language server is not running");
}

#[tokio::test]
async fn a_server_is_told_of_files_that_are_made_changed_and_removed_in_its_task() {
    let sandbox = Sandbox::new("lsp-files");
    let table = vec![practice_server(&mock_agent())];
    let (state, task_id, _) = task_with(&sandbox, table, Duration::from_secs(600)).await;
    let mut events = state.manager.subscribe();
    let started = state.lsp.start(&task_id, "notes.practice").await.unwrap();
    assert_eq!(started["state"], "running");
    let root = state.manager.cwd(&task_id).unwrap();
    let uri = |path: &str| ae_core::lsp::file_uri(&root.join(path));
    /// What the practice server says it was told about files, the next time it says so.
    async fn told(events: &mut Receiver<Value>) -> Value {
        event(events, "lsp.message", |data| data["message"]["method"] == "practice/files").await["message"]["params"]
            ["changes"]
            .clone()
    }

    // A file made in the tree: the server hears that it is new, at once.
    state.manager.file_create(&task_id, "app/database.practice", false, false).unwrap();
    assert_eq!(told(&mut events).await, json!([{ "uri": uri("app/database.practice"), "type": 1 }]));

    // Renamed: the old name is gone, the new one is there.
    state.manager.file_rename(&task_id, "app/database.practice", "app/models.practice").unwrap();
    assert_eq!(
        told(&mut events).await,
        json!([
            { "uri": uri("app/database.practice"), "type": 3 },
            { "uri": uri("app/models.practice"), "type": 1 }
        ])
    );

    // Deleted.
    state.manager.file_delete(&task_id, "app/models.practice").unwrap();
    assert_eq!(told(&mut events).await, json!([{ "uri": uri("app/models.practice"), "type": 3 }]));

    // What another program does is heard through the watch on the folder, which stands while a window
    // shows the task: a file that is made, and then written again.
    state.manager.files_watch(1, &task_id, vec![]).unwrap();
    std::fs::write(root.join("fresh.practice"), "one\n").unwrap();
    let made = told(&mut events).await;
    assert!(made.as_array().unwrap().contains(&json!({ "uri": uri("fresh.practice"), "type": 1 })), "{made}");
    // Written again: changed. (Some systems report a rewrite as a new file, so "changed" is said beside it.)
    tokio::time::sleep(Duration::from_millis(700)).await;
    std::fs::write(root.join("fresh.practice"), "two\n").unwrap();
    let written = told(&mut events).await;
    assert!(written.as_array().unwrap().contains(&json!({ "uri": uri("fresh.practice"), "type": 2 })), "{written}");

    // Another task's servers hear nothing of this one's files, and a task without a server is fine.
    state.manager.archive(&task_id).await.unwrap();
}

#[tokio::test]
async fn a_server_that_is_not_installed_is_reported_with_how_to_install_it() {
    let sandbox = Sandbox::new("lsp-missing");
    // The known servers under names nothing on this machine has, so no real one is ever started here.
    let mut table = known_servers();
    for def in &mut table {
        for launch in &mut def.launches {
            launch.program = format!("ae-test-no-such-{}", launch.program);
        }
    }
    let (state, task_id, _) = task_with(&sandbox, table, Duration::from_secs(60)).await;
    let start = |path: &'static str| {
        let (state, task_id) = (state.clone(), task_id.clone());
        async move { dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": path })).await.unwrap() }
    };

    let missing = start("src/app.ts").await;
    assert_eq!(
        missing,
        json!({
            "state": "missing",
            "language": "typescript",
            "name": "TypeScript and JavaScript",
            "command": "ae-test-no-such-typescript-language-server",
            "install": "npm install -g typescript-language-server typescript"
        })
    );
    assert_eq!(start("main.go").await["install"], "go install golang.org/x/tools/gopls@latest");
    assert_eq!(start("src/lib.rs").await["install"], "rustup component add rust-analyzer");
    assert_eq!(start("tool.PY").await["language"], "python", "the ending counts whatever its case");
    assert_eq!(start("package.json").await["install"], "npm install -g vscode-langservers-extracted");

    // A file of no known language is nobody's: the editor works as it always did.
    assert_eq!(start("README.md").await, json!({ "state": "none" }));
    assert_eq!(start("Makefile").await, json!({ "state": "none" }));
    assert_eq!(start("notes.practice").await, json!({ "state": "none" }), "this table has no practice server");
    assert_eq!(state.lsp.running(None), 0, "nothing was started");

    // There is nothing to send a message to.
    let refused = send(&state, &task_id, 1, json!({ "method": "initialized", "params": {} })).await.unwrap_err();
    assert_eq!(refused.to_string(), "The language server is not running");
    // A task that does not exist has no server either.
    assert!(dispatch(&state, "lsp.start", &json!({ "taskId": "nobody", "path": "a.ts" })).await.is_err());
}

/// A server the user has not installed is still found when the project
/// brings its own in `node_modules/.bin`. (One on PATH would come first: what
/// is in the task's folder is written by agents and must not replace the user's own.)
#[tokio::test]
async fn a_server_the_project_brings_is_used_when_none_is_installed_and_stopping_all_ends_it() {
    let sandbox = Sandbox::new("lsp-node-modules");
    let marker = marker();
    // The real table, with the TypeScript server under a name nothing on this
    // machine has: no real server can be started by this test.
    let mut table = known_servers();
    let ours = "ae-test-project-ts-server";
    for def in &mut table {
        for launch in &mut def.launches {
            launch.program = if def.language == "typescript" {
                ours.to_string()
            } else {
                format!("ae-test-no-such-{}", launch.program)
            };
        }
    }
    // The project's "TypeScript server" is a script that starts the practice server and a helper.
    let script = format!("sh -c 'sleep 30; true' {marker} &\nexec '{}' --lsp {marker}", mock_agent().display());
    fake_tool(&sandbox.project().join("node_modules").join(".bin"), ours, &script);
    std::fs::write(sandbox.project().join("app.ts"), "const limits = 1; // FIXME\n").unwrap();
    let (state, task_id, _) = task_with(&sandbox, table, Duration::from_secs(60)).await;

    let started = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "app.ts" })).await.unwrap();
    assert_eq!(started["state"], "running", "{started}");
    assert_eq!((&started["language"], &started["languageId"]), (&json!("typescript"), &json!("typescript")));
    assert_eq!(started["server"]["name"], "Practice language server");
    assert_eq!(running(&marker), 2, "the server and its helper");

    // Quitting the app ends every language server: none may outlive the core.
    state.lsp.stop_all().await;
    none_left(&marker).await;
}

#[tokio::test]
async fn two_windows_share_a_server_and_a_file_is_closed_when_the_last_one_lets_go() {
    let sandbox = Sandbox::new("lsp-windows");
    let marker = marker();
    let (state, task_id, _) =
        task_with(&sandbox, vec![practice_with_helper(&marker)], Duration::from_millis(300)).await;
    let mut events = state.manager.subscribe();
    let started = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.unwrap();
    let uri = format!("{}/notes.practice", started["root"].as_str().unwrap());

    // Two windows open the same file. The second "open" reaches the server as new text, not as a second opening.
    let (first, second) = (state.lsp.window(), state.lsp.window());
    assert_ne!(first.id(), second.id());
    send(&state, &task_id, first.id(), opened(&uri, "limits\n")).await.unwrap();
    assert!(diagnostics(&mut events, &uri).await.is_empty());
    send(&state, &task_id, second.id(), opened(&uri, "limits FIXME\n")).await.unwrap();
    assert_eq!(diagnostics(&mut events, &uri).await.len(), 1);

    // The first window closes the file; the second still has it, so the server keeps it and still answers.
    send(&state, &task_id, first.id(), closed(&uri)).await.unwrap();
    send(&state, &task_id, second.id(), changed(&uri, "x limits\n")).await.unwrap();
    assert!(diagnostics(&mut events, &uri).await.is_empty());
    send(&state, &task_id, second.id(), hover("w2:1", &uri, 0, 3)).await.unwrap();
    assert!(
        answer(&mut events, "w2:1").await["result"]["contents"].is_object(),
        "the file is still open in the server"
    );

    // While a file is open the server stays, however long nothing is said.
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(state.lsp.running(Some(&task_id)), 1);

    // The second window goes away without a word, as a closed tab does. Its file is closed for it,
    drop(second);
    assert!(diagnostics(&mut events, &uri).await.is_empty(), "the server was told the file is closed");
    // and after a while with no open file the server is stopped.
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!(stopped["reason"], "idle");
    none_left(&marker).await;
    drop(first);

    // The next file that is opened starts it again.
    let again = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.unwrap();
    assert_eq!(again["state"], "running");
    assert_ne!(again["run"], started["run"], "a new start is told apart from the old one");
    state.lsp.stop_all().await;
    none_left(&marker).await;
    // A core that is stopping starts nothing.
    assert!(dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.is_err());
}

#[tokio::test]
async fn a_server_that_crashes_is_reported_once_and_starts_again_with_the_next_file() {
    let sandbox = Sandbox::new("lsp-crash");
    let marker = marker();
    let (state, task_id, _) = task_with(&sandbox, vec![practice_with_helper(&marker)], Duration::from_secs(60)).await;
    let mut events = state.manager.subscribe();
    let started = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.unwrap();
    let uri = format!("{}/notes.practice", started["root"].as_str().unwrap());
    send(&state, &task_id, 1, opened(&uri, "fine\n")).await.unwrap();
    diagnostics(&mut events, &uri).await;

    // The practice server ends at once when it reads this word, as a crash would.
    send(&state, &task_id, 1, changed(&uri, "CRASH-NOW\n")).await.unwrap();
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!(stopped["reason"], "crashed");
    assert_eq!(stopped["name"], "Practice");
    assert!(
        stopped["message"].as_str().unwrap().contains("asked to crash"),
        "what it wrote last is passed on: {stopped}"
    );
    // The helper it had started is not left behind, although nobody asked for the server to stop.
    none_left(&marker).await;
    assert_eq!(state.lsp.running(None), 0);
    assert!(send(&state, &task_id, 1, changed(&uri, "fine\n")).await.is_err());

    // Nothing restarts it by itself.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(running(&marker), 0);
    // The next opened file does.
    let again = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.unwrap();
    assert_eq!(again["state"], "running");
    assert_ne!(again["run"], started["run"]);
    // It knows nothing of the files the old one had open: a change to one of them is not passed on.
    send(&state, &task_id, 1, changed(&uri, "FIXME\n")).await.unwrap();
    send(&state, &task_id, 1, opened(&uri, "FIXME\nFIXME\n")).await.unwrap();
    assert_eq!(
        diagnostics(&mut events, &uri).await.len(),
        2,
        "the first thing the new server hears of the file is its opening"
    );
    state.lsp.stop_all().await;
    none_left(&marker).await;
}

#[tokio::test]
async fn a_server_that_will_not_start_says_why_and_leaves_nothing_running() {
    let sandbox = Sandbox::new("lsp-failed");
    let marker = marker();
    // It writes a line, leaves a helper behind and ends before it has said hello.
    let broken = fake_tool(
        &sandbox.0.join("tools"),
        "broken-server",
        &format!("sh -c 'sleep 30; true' {marker} &\necho 'broken-server: no such toolchain' >&2\nexit 1"),
    );
    let mut def = practice_server(&broken);
    def.launches[0].args.clear();
    let (state, task_id, _) = task_with(&sandbox, vec![def], Duration::from_secs(60)).await;
    let mut events = state.manager.subscribe();

    let failed = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "notes.practice" })).await.unwrap();
    assert_eq!(failed["state"], "failed", "{failed}");
    assert!(failed["message"].as_str().unwrap().contains("broken-server: no such toolchain"), "{failed}");
    none_left(&marker).await;
    assert_eq!(state.lsp.running(None), 0);
    // A server that never started is not announced as stopped.
    tokio::time::sleep(Duration::from_millis(100)).await;
    while let Ok(message) = events.try_recv() {
        assert_ne!(message["event"], "lsp.stopped", "{message}");
    }
}

#[tokio::test]
async fn formatting_on_save_is_a_choice_kept_for_the_project() {
    let sandbox = Sandbox::new("lsp-format");
    let marker = marker();
    let (state, task_id, project_id) =
        task_with(&sandbox, vec![practice_with_helper(&marker)], Duration::from_secs(60)).await;
    let mut events = state.manager.subscribe();
    let start = json!({ "taskId": task_id, "path": "notes.practice" });
    assert_eq!(dispatch(&state, "lsp.start", &start).await.unwrap()["formatOnSave"], true);

    let off = dispatch(&state, "lsp.setFormatOnSave", &json!({ "projectId": project_id, "on": false })).await.unwrap();
    assert_eq!(off, json!({ "on": false }));
    // Every window hears of it.
    let told = event(&mut events, "lsp.settings", |_| true).await;
    assert_eq!(told, json!({ "projectId": project_id, "formatOnSave": false }));
    assert_eq!(dispatch(&state, "lsp.start", &start).await.unwrap()["formatOnSave"], false);
    // The choice is in the core's settings: another look at the same data finds it.
    assert!(!Lsp::new(sandbox.manager()).format_on_save(&project_id));

    dispatch(&state, "lsp.setFormatOnSave", &json!({ "projectId": project_id, "on": true })).await.unwrap();
    assert_eq!(dispatch(&state, "lsp.start", &start).await.unwrap()["formatOnSave"], true);
    // A project that does not exist has no choice to keep.
    assert!(dispatch(&state, "lsp.setFormatOnSave", &json!({ "projectId": "nobody", "on": false })).await.is_err());
    assert!(dispatch(&state, "lsp.setFormatOnSave", &json!({ "projectId": project_id })).await.is_err());
    state.lsp.stop_all().await;
    none_left(&marker).await;
}

/// The known servers, with the practice server in place of the Python one and every other
/// under a name nothing on this machine has.
fn practice_for_python() -> Vec<ServerDef> {
    let practice = practice_server(&mock_agent());
    let mut table = known_servers();
    for def in &mut table {
        if def.language == "python" {
            def.launches = practice.launches.clone();
        } else {
            for launch in &mut def.launches {
                launch.program = format!("ae-test-no-such-{}", launch.program);
            }
        }
    }
    table
}

/// An environment in a folder, as `python -m venv` makes one, with the packages named installed in it.
fn environment(folder: &Path, packages: &[&str]) -> PathBuf {
    std::fs::create_dir_all(folder).unwrap();
    std::fs::write(folder.join("pyvenv.cfg"), "home = /usr/bin\nversion = 3.12.11\n").unwrap();
    for package in packages {
        std::fs::create_dir_all(folder.join("lib/python3.12/site-packages").join(package)).unwrap();
    }
    fake_tool(&folder.join("bin"), "python", "exit 0")
}

/// What the server says about a file, the first time it is what is wanted.
async fn diagnostics_until(events: &mut Receiver<Value>, uri: &str, wanted: impl Fn(&[Value]) -> bool) -> Vec<Value> {
    let wait = async {
        loop {
            let found = diagnostics(events, uri).await;
            if wanted(&found) {
                return found;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(60), wait).await.expect("the server says what is wanted in time")
}

fn messages(diagnostics: &[Value]) -> Vec<String> {
    diagnostics.iter().map(|one| one["message"].as_str().unwrap_or_default().to_string()).collect()
}

/// A git project with a Python file in its commit and its environments kept out of git: a task
/// works in a copy of its own, which has no environment.
fn python_project(sandbox: &Sandbox, main: &str) -> PathBuf {
    let project = git_project(sandbox);
    std::fs::write(project.join("main.py"), main).unwrap();
    std::fs::write(project.join(".gitignore"), "venv/\n.venv/\n").unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "The app"]);
    project
}

#[tokio::test]
async fn a_python_server_is_told_the_project_environment_and_starts_again_when_it_changes() {
    let sandbox = Sandbox::new("lsp-python");
    let project = python_project(&sandbox, "import sqlalchemy\nimport fastapi\n");
    let interpreter = environment(&project.join("venv"), &["sqlalchemy"]);
    let (state, task_id, _) = task_on(&sandbox, |manager| {
        Lsp::with(manager, practice_for_python(), Duration::from_secs(60))
            .looking_at_python_every(Duration::from_millis(100))
    })
    .await;
    let folder = state.manager.cwd(&task_id).unwrap();
    assert_ne!(folder, project, "the task works in a copy of its own");
    assert!(!folder.join("venv").exists(), "which has no environment");
    let mut events = state.manager.subscribe();
    let start = json!({ "taskId": task_id, "path": "main.py" });
    let send_python = |message: Value| {
        let params = json!({ "taskId": task_id, "language": "python", "window": 1, "message": message });
        let state = state.clone();
        async move { dispatch(&state, "lsp.send", &params).await.unwrap() }
    };
    let open_main = |uri: String| {
        json!({
            "method": "textDocument/didOpen",
            "params": { "textDocument": { "uri": uri, "languageId": "python", "version": 1, "text": "import sqlalchemy\nimport fastapi\n" } }
        })
    };

    // The project's environment is used, and the interface is told which it is.
    let started = dispatch(&state, "lsp.start", &start).await.unwrap();
    assert_eq!((&started["state"], &started["language"]), (&json!("running"), &json!("python")), "{started}");
    assert_eq!(
        started["python"],
        json!({
            "environment": "venv",
            "interpreter": interpreter,
            "version": "3.12.11",
            "chosenBy": "found",
            "inProject": true,
            "missing": null
        })
    );
    // Asked for the settings of `python`, the core names the interpreter: Pyright's way. The process
    // has the environment first on PATH and VIRTUAL_ENV set: pylsp's way.
    let configured = event(&mut events, "lsp.message", |data| data["message"]["method"] == "practice/configured").await;
    let said = &configured["message"]["params"];
    assert_eq!(said["answer"], json!([null, { "pythonPath": interpreter }]));
    assert_eq!(said["virtualEnv"], json!(project.join("venv")));
    assert_eq!(said["firstOnPath"], json!(project.join("venv/bin")));
    // What only the environment has is found; what it does not have is not.
    let uri = format!("{}/main.py", started["root"].as_str().unwrap());
    send_python(open_main(uri.clone())).await;
    let found = diagnostics_until(&mut events, &uri, |_| true).await;
    assert_eq!(messages(&found), ["Import \"fastapi\" could not be resolved"]);

    // While nothing changes, the server stays as it is.
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(dispatch(&state, "lsp.start", &start).await.unwrap()["run"], started["run"]);

    // An environment of the task's own is made, with nothing in it yet: it comes first. The server is
    // stopped for that reason, and the next start is with the new environment.
    environment(&folder.join(".venv"), &[]);
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!((&stopped["reason"], &stopped["run"]), (&json!("environment"), &started["run"]));
    let again = dispatch(&state, "lsp.start", &start).await.unwrap();
    assert_ne!(again["run"], started["run"]);
    assert_eq!((&again["python"]["environment"], &again["python"]["inProject"]), (&json!(".venv"), &json!(false)));
    send_python(open_main(uri.clone())).await;
    let found = diagnostics_until(&mut events, &uri, |found| found.len() == 2).await;
    assert_eq!(
        messages(&found),
        ["Import \"sqlalchemy\" could not be resolved", "Import \"fastapi\" could not be resolved"]
    );

    // `pip install sqlalchemy fastapi` in it: once the packages stop changing, the server starts again and knows them.
    for package in ["sqlalchemy", "fastapi"] {
        std::fs::create_dir_all(folder.join(".venv/lib/python3.12/site-packages").join(package)).unwrap();
    }
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!((&stopped["reason"], &stopped["run"]), (&json!("environment"), &again["run"]));
    let installed = dispatch(&state, "lsp.start", &start).await.unwrap();
    // (What it says before its settings arrive is said again after them, as Pyright does.)
    send_python(open_main(uri.clone())).await;
    diagnostics_until(&mut events, &uri, <[Value]>::is_empty).await;

    // Both environments are taken away: the first Python on PATH, which knows neither package.
    std::fs::remove_dir_all(folder.join(".venv")).unwrap();
    std::fs::remove_dir_all(project.join("venv")).unwrap();
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!((&stopped["reason"], &stopped["run"]), (&json!("environment"), &installed["run"]));
    let plain = dispatch(&state, "lsp.start", &start).await.unwrap();
    assert_eq!((&plain["python"]["environment"], &plain["python"]["chosenBy"]), (&Value::Null, &json!("path")));
    let configured = event(&mut events, "lsp.message", |data| data["message"]["method"] == "practice/configured").await;
    assert_eq!(configured["message"]["params"]["answer"], json!([null, null]), "Pyright is told nothing, as before");
    send_python(open_main(uri.clone())).await;
    assert_eq!(diagnostics_until(&mut events, &uri, |found| found.len() == 2).await.len(), 2);
    state.lsp.stop_all().await;
}

/// What `lsp.pythonNames` answers for a task, asked until the answer is what is wanted. The list
/// behind it is made in the background, so the first answers may be without it.
async fn names_until(state: &AppState, task_id: &str, asked: Value, wanted: impl Fn(&Value) -> bool) -> Value {
    let mut params = asked;
    params["taskId"] = json!(task_id);
    // Six seconds: less than the age at which a list is made again by itself.
    for _ in 0..300 {
        let answer = dispatch(state, "lsp.pythonNames", &params).await.unwrap();
        if wanted(&answer) {
            return answer;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("the names never became what was wanted: {params}");
}

#[tokio::test]
async fn the_names_a_python_task_can_import_are_listed_in_the_background_and_follow_what_is_installed_and_written() {
    let sandbox = Sandbox::new("lsp-names");
    let project = python_project(&sandbox, "from fastapi import FastAPI\n\napp = FastAPI()\n");
    environment(&project.join("venv"), &["fastapi", "starlette"]);
    let packages = project.join("venv/lib/python3.12/site-packages");
    let reexport = "from starlette.staticfiles import StaticFiles as StaticFiles  # noqa\n";
    std::fs::write(packages.join("fastapi/__init__.py"), "class FastAPI: ...\n").unwrap();
    std::fs::write(packages.join("fastapi/staticfiles.py"), reexport).unwrap();
    std::fs::write(packages.join("starlette/staticfiles.py"), "class StaticFiles: ...\n").unwrap();
    let (state, task_id, _) = task_on(&sandbox, |manager| {
        Lsp::with(manager, practice_for_python(), Duration::from_secs(60))
            .looking_at_python_every(Duration::from_millis(100))
    })
    .await;
    let folder = state.manager.cwd(&task_id).unwrap();
    assert_ne!(folder, project, "the task works in a copy of its own, and the environment is the project's");
    let names = |answer: &Value| -> Vec<String> {
        let listed = answer["names"].as_array().unwrap().iter();
        listed
            .map(|one| format!("{} from {}", one["name"].as_str().unwrap(), one["module"].as_str().unwrap()))
            .collect()
    };

    // Nobody waits for the list: the first question is answered at once, with nothing.
    let typed = json!({ "taskId": task_id, "typed": "StaticFi" });
    let first = dispatch(&state, "lsp.pythonNames", &typed).await.unwrap();
    assert_eq!(first, json!({ "ready": false, "names": [], "more": false, "used": [] }));
    // Then it is there: the name comes from the package the project imports, not from the one that defines it.
    let listed = names_until(&state, &task_id, typed, |answer| answer["ready"] == true).await;
    assert_eq!(names(&listed), ["StaticFiles from fastapi.staticfiles"]);
    assert_eq!(listed["used"], json!(["fastapi", "main"]));
    assert_eq!(listed["names"][0]["own"], false);
    // A fix asks for the name as it is written.
    let exact = dispatch(&state, "lsp.pythonNames", &json!({ "taskId": task_id, "name": "app" })).await.unwrap();
    assert_eq!((names(&exact), &exact["names"][0]["own"]), (vec!["app from main".to_string()], &json!(true)));
    let none = dispatch(&state, "lsp.pythonNames", &json!({ "taskId": task_id, "name": "Order" })).await.unwrap();
    assert_eq!(none["names"], json!([]));

    // `pip install orders` while a file is open: the server starts again for it, and the names of the
    // new package are listed without anybody waiting for the list to grow old.
    let started = dispatch(&state, "lsp.start", &json!({ "taskId": task_id, "path": "main.py" })).await.unwrap();
    assert_eq!(started["state"], "running", "{started}");
    let mut events = state.manager.subscribe();
    std::fs::create_dir_all(packages.join("orders-1.0.dist-info")).unwrap();
    std::fs::write(packages.join("orders-1.0.dist-info/REQUESTED"), "").unwrap();
    std::fs::create_dir_all(packages.join("orders")).unwrap();
    std::fs::write(packages.join("orders/__init__.py"), "class Order: ...\n").unwrap();
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!(stopped["reason"], "environment");
    let installed =
        names_until(&state, &task_id, json!({ "name": "Order" }), |answer| answer["names"] != json!([])).await;
    assert_eq!(names(&installed), ["Order from orders"]);

    // A file of the project written by another program is heard through the watch on the folder.
    state.manager.files_watch(1, &task_id, vec![]).unwrap();
    std::fs::create_dir_all(folder.join("app")).unwrap();
    std::fs::write(folder.join("app/models.py"), "class Invoice: ...\n").unwrap();
    let written = names_until(&state, &task_id, json!({ "typed": "Inv" }), |answer| answer["names"] != json!([])).await;
    assert_eq!(names(&written), ["Invoice from app.models"]);
    assert_eq!(written["names"][0]["own"], true);
    state.lsp.stop_all().await;
}

/// The real Pyright, when this computer has it and a Python to make an environment with: a
/// project whose environment holds a package that the Python on PATH does not have. Its import
/// is not "could not be resolved"; one of a package nobody has is. The environment is made while
/// the file is open, as one is in a project that has none yet.
#[tokio::test]
async fn pyright_resolves_what_only_the_project_environment_has() {
    let sandbox = Sandbox::new("lsp-pyright");
    let main = "import ae_only_in_the_venv\nimport ae_nowhere_at_all\n\nprint(ae_only_in_the_venv.ORDERS)\n";
    let project = python_project(&sandbox, main);
    let (Ok(_), Ok(python)) = (which::which("pyright-langserver"), which::which("python3")) else {
        eprintln!("skipped: this computer has no pyright-langserver or python3");
        return;
    };
    let mut table = known_servers();
    table.retain(|def| def.language == "python");
    table[0].launches.truncate(1);
    let (state, task_id, _) = task_on(&sandbox, |manager| {
        Lsp::with(manager, table, Duration::from_secs(60)).looking_at_python_every(Duration::from_millis(250))
    })
    .await;
    let mut events = state.manager.subscribe();
    let start = json!({ "taskId": task_id, "path": "main.py" });
    let open = |uri: &str| {
        let message = json!({
            "method": "textDocument/didOpen",
            "params": { "textDocument": { "uri": uri, "languageId": "python", "version": 1, "text": main } }
        });
        let params = json!({ "taskId": task_id, "language": "python", "window": 1, "message": message });
        let state = state.clone();
        async move { dispatch(&state, "lsp.send", &params).await.unwrap() }
    };
    let unresolved = |found: &[Value]| {
        let mut names: Vec<String> =
            messages(found).into_iter().filter(|message| message.contains("could not be resolved")).collect();
        names.sort();
        names
    };
    let nowhere = "Import \"ae_nowhere_at_all\" could not be resolved".to_string();
    let only_in_venv = "Import \"ae_only_in_the_venv\" could not be resolved".to_string();

    // No environment yet: Pyright resolves imports in the Python on PATH, which has neither package.
    let started = dispatch(&state, "lsp.start", &start).await.unwrap();
    assert_eq!(started["state"], "running", "{started}");
    assert_eq!(started["python"]["chosenBy"], "path");
    let uri = format!("{}/main.py", started["root"].as_str().unwrap());
    open(&uri).await;
    let before = diagnostics_until(&mut events, &uri, |found| unresolved(found).contains(&nowhere)).await;
    assert_eq!(unresolved(&before), [nowhere.clone(), only_in_venv.clone()]);

    // The project gets its environment, made the usual way, with the package in it. In the project's
    // folder, not in the task's copy, where Pyright on its own would never look.
    let venv = project.join("venv");
    let made = std::process::Command::new(&python).args(["-m", "venv", "--without-pip"]).arg(&venv).output().unwrap();
    assert!(made.status.success(), "python3 -m venv: {}", String::from_utf8_lossy(&made.stderr));
    let packages = std::process::Command::new(venv.join("bin/python"))
        .args(["-c", "import sysconfig; print(sysconfig.get_path('purelib'))"])
        .output()
        .unwrap();
    let packages = PathBuf::from(String::from_utf8_lossy(&packages.stdout).trim());
    std::fs::create_dir_all(packages.join("ae_only_in_the_venv")).unwrap();
    std::fs::write(packages.join("ae_only_in_the_venv/__init__.py"), "ORDERS = 3\n").unwrap();

    // The server starts again with it, as the interface asks once it hears why the old one stopped.
    let stopped = event(&mut events, "lsp.stopped", |data| data["taskId"] == task_id.as_str()).await;
    assert_eq!(stopped["reason"], "environment");
    let again = dispatch(&state, "lsp.start", &start).await.unwrap();
    assert_eq!((&again["python"]["environment"], &again["python"]["inProject"]), (&json!("venv"), &json!(true)));
    assert_eq!(again["python"]["interpreter"], json!(venv.join("bin/python")));
    open(&uri).await;
    let after = diagnostics_until(&mut events, &uri, |found| unresolved(found).contains(&nowhere)).await;
    assert_eq!(unresolved(&after), [nowhere], "what only the environment has is found: {after:#?}");
    state.lsp.stop_all().await;
}
