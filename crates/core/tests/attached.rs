//! What goes with a message besides pictures: files and folders of the project, files from the
//! computer, text, a commit. Each reaches the agent in the form it takes, and all of it is checked first.

mod common;

use ae_core::attached::{Attached, MAX_ATTACHED, MAX_FILE_BYTES, MAX_TEXT_BYTES, What};
use ae_core::server::{AppState, dispatch};
use ae_core::tasks::Manager;
use base64::Engine;
use common::*;
use serde_json::{Value, json};
use std::sync::Arc;

fn base64_of(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

fn file(name: &str, kind: &str, bytes: &[u8]) -> Attached {
    Attached::File { name: name.into(), mime_type: kind.into(), data: base64_of(bytes) }
}

fn text(name: &str, what: What, text: &str) -> Attached {
    Attached::Text { name: name.into(), what, text: text.into() }
}

fn path(path: &str) -> Attached {
    Attached::Path(path.into())
}

/// A PDF in all but length: bytes that are no text.
const PDF: &[u8] = b"%PDF-1.4\n\x00\x01\x02\xff\xfe binary";

/// What the agent was told in words, as it thought it back.
fn thought(turn: &[Value]) -> String {
    turn.iter()
        .filter(|e| e["update"]["sessionUpdate"] == "agent_thought_chunk")
        .filter_map(|e| e["update"]["content"]["text"].as_str())
        .collect()
}

async fn sent(manager: &Arc<Manager>, id: &str, words: &str, attached: Vec<Attached>) -> Result<(), String> {
    manager.prompt_with(id, words.into(), vec![], attached).await.map_err(|error| format!("{error:#}"))
}

#[tokio::test]
async fn each_thing_reaches_an_agent_that_takes_only_the_least_and_is_named_in_the_conversation() {
    let sandbox = Sandbox::new("attached");
    let manager = sandbox.manager();
    let project_dir = git_project(&sandbox);
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    // The agent said at its start what it takes; the interface is told.
    let config = manager.list().unwrap()[0].config.clone().unwrap();
    assert_eq!((config["audio"].as_bool(), config["embedded"].as_bool()), (Some(false), Some(false)));

    let head = git(std::path::Path::new(&task.row.cwd), &["rev-parse", "HEAD"]);
    sent(
        &manager,
        &id,
        "What is this about?",
        vec![
            path("src/middleware/rateLimit.ts"),
            path("src/middleware"),
            // The same file twice is one file.
            path("/src/middleware/rateLimit.ts"),
            file("C:\\docs\\notes.txt", "text/plain", b"five a minute\nis the limit\n"),
            file("spec.pdf", "application/pdf", PDF),
            text("Pasted text", What::Pasted, "```\nfenced already\n```"),
            Attached::Commit(head[..8].to_string()),
        ],
    )
    .await
    .unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    // The file and the folder are pointed at where they are, and are there. This agent takes no text
    // beside the message, so the text is written into it; the PDF is pointed at where its copy is kept.
    let size = std::fs::metadata(project_dir.join("src/middleware/rateLimit.ts")).unwrap().len();
    assert_eq!(
        answer_text(&turn),
        format!(
            "I was given: text in the message called notes.txt, 26 bytes; \
             text in the message called Pasted text, 22 bytes; \
             a link to src/middleware/rateLimit.ts, {size} bytes (a file that is there); \
             a link to src/middleware (a folder that is there); \
             a link to spec.pdf, {} bytes (a file that is there). Nothing was changed.",
            PDF.len()
        )
    );
    // What goes in words stands in front of what the user wrote, and a commit is named, not sent.
    let told = thought(&turn);
    assert!(told.contains("Attached by the user: notes.txt\n\n```\nfive a minute\nis the limit\n```"), "{told}");
    // Text that holds a fence of its own is fenced with a longer one.
    assert!(told.contains("Attached by the user: Pasted text\n\n````\n```\nfenced already\n```\n````"), "{told}");
    assert!(told.contains(&format!("Attached by the user: the commit {} (\"Start\").", &head[..7])), "{told}");
    assert!(told.trim_end().ends_with("What is this about?"), "{told}");

    // The conversation names each thing and how it went; no bytes and no text are in it.
    let said = turn.iter().find(|e| is(e, "user_message")).unwrap();
    assert_eq!(said["text"], "What is this about?");
    let named = said["attached"].as_array().unwrap();
    assert_eq!(named.len(), 6);
    assert_eq!(named[0], json!({ "kind": "path", "path": "src/middleware/rateLimit.ts", "folder": false }));
    assert_eq!(named[1], json!({ "kind": "path", "path": "src/middleware", "folder": true }));
    assert_eq!(
        (named[2]["kind"].as_str(), named[2]["name"].as_str(), named[2]["sent"].as_str(), named[2]["size"].as_u64()),
        (Some("file"), Some("notes.txt"), Some("inline"), Some(27))
    );
    assert_eq!((named[3]["name"].as_str(), named[3]["sent"].as_str()), (Some("spec.pdf"), Some("link")));
    assert_eq!(
        (named[4]["kind"].as_str(), named[4]["what"].as_str(), named[4]["lines"].as_u64()),
        (Some("text"), Some("pasted"), Some(3))
    );
    assert_eq!(named[5], json!({ "kind": "commit", "hash": head, "short": &head[..7], "subject": "Start" }));
    assert!(said.to_string().len() < 1500, "nothing of the files is in the event");

    // Each kept file is on disk under its own name, and only its own name is a way to it.
    let pdf = named[3]["id"].as_str().unwrap();
    let (kept, name, is_text) = manager.attached(&id, pdf).unwrap();
    assert_eq!((name.as_str(), is_text), ("spec.pdf", false));
    assert_eq!(std::fs::read(&kept).unwrap(), PDF);
    assert!(kept.starts_with(manager.data_dir().join("attached").join(&id)));
    let (_, name, is_text) = manager.attached(&id, named[4]["id"].as_str().unwrap()).unwrap();
    assert_eq!((name.as_str(), is_text), ("Pasted text.txt", true));
    assert!(manager.attached(&id, "../../ae.db").is_none());
    assert!(manager.attached(&id, "..").is_none());
    assert!(manager.attached("..", pdf).is_none());
    assert!(manager.attached(&id, "00000000-0000-0000-0000-000000000000").is_none());

    // Something attached needs no words with it.
    sent(&manager, &id, "", vec![path("README.md")]).await.unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert_eq!(
        answer_text(&turn),
        "I was given: a link to README.md, 7 bytes (a file that is there). Nothing was changed."
    );
    // A picture is a picture, whichever list it comes in.
    let pixel = base64::engine::general_purpose::STANDARD
        .decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
        .unwrap();
    sent(&manager, &id, "Look", vec![file("shot.png", "image/png", &pixel), path("README.md")]).await.unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert_eq!(
        answer_text(&turn),
        "I see one picture: image/png, 70 bytes. I was given: a link to README.md, 7 bytes (a file that is there). Nothing was changed."
    );
    let said = turn.iter().find(|e| is(e, "user_message")).unwrap();
    assert_eq!((said["images"].as_array().unwrap().len(), said["attached"].as_array().unwrap().len()), (1, 1));

    // A new agent is told what went with the earlier messages, by name: the things are not sent again.
    manager.stop_agent(&id).await.unwrap();
    until(&mut events, &id, |e| state_is(e, "asleep")).await;
    manager.prompt(&id, "And now?".into()).await.unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    let told = thought(&turn);
    assert!(
        told.contains(&format!(
            "User: What is this about? (attached: `src/middleware/rateLimit.ts`, `src/middleware`, notes.txt, spec.pdf, Pasted text, commit {})",
            &head[..7]
        )),
        "{told}"
    );
    assert!(told.contains("User: (attached: `README.md`)"), "{told}");
    assert!(told.contains("User: Look (with a picture the user showed) (attached: `README.md`)"), "{told}");

    // Archived, the task keeps nothing on disk.
    manager.archive(&id).await.unwrap();
    assert!(manager.attached(&id, pdf).is_none());
    assert!(!manager.data_dir().join("attached").join(&id).exists());
}

#[tokio::test]
async fn an_agent_that_takes_more_gets_text_beside_the_message_and_sound() {
    let sandbox = Sandbox::new("attached-all");
    let manager = sandbox.manager();
    let project = manager.add_project(&git_project(&sandbox).to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock-takes-all", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    let config = manager.list().unwrap()[0].config.clone().unwrap();
    assert_eq!((config["audio"].as_bool(), config["embedded"].as_bool()), (Some(true), Some(true)));

    let long = "x".repeat(MAX_TEXT_BYTES + 1);
    sent(
        &manager,
        &id,
        "Listen, and read",
        vec![
            file("notes.txt", "text/plain", b"five a minute\n"),
            text("Problems of rateLimit.ts", What::Problems, "rateLimit.ts:3 error: no such name"),
            file("memo.wav", "audio/wav", b"RIFF\x00\x00\x00\x00WAVE"),
            // Text too long to go into a message is kept as a file, and the agent is pointed at it.
            text("Output of Terminal", What::Terminal, &long),
        ],
    )
    .await
    .unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert_eq!(
        answer_text(&turn),
        format!(
            "I was given: text beside the message called notes.txt, 14 bytes; \
             text beside the message called Problems of rateLimit.ts.txt, 34 bytes; \
             sound, audio/wav, 12 bytes; \
             a link to Output of Terminal, {} bytes (a file that is there). Nothing was changed.",
            long.len()
        )
    );
    // Nothing of it is written into the message.
    assert_eq!(thought(&turn).trim_end(), "The user asked: Listen, and read");
    assert!(!thought(&turn).contains("Attached by the user"));
    let said = turn.iter().find(|e| is(e, "user_message")).unwrap();
    let how: Vec<&str> = said["attached"].as_array().unwrap().iter().filter_map(|one| one["sent"].as_str()).collect();
    assert_eq!(how, ["embedded", "embedded", "audio", "link"]);
    manager.stop_all().await;
}

#[tokio::test]
async fn what_cannot_go_is_refused_with_the_reason_and_leaves_nothing_behind() {
    let sandbox = Sandbox::new("attached-refused");
    let manager = sandbox.manager();
    let project_dir = git_project(&sandbox);
    // A way out of the project that looks like a file of it.
    std::fs::write(sandbox.0.join("secret.txt"), "not the project's").unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(sandbox.0.join("secret.txt"), project_dir.join("way-out.txt")).unwrap();
        git(&project_dir, &["add", "."]);
        git(&project_dir, &["commit", "-q", "-m", "A link"]);
    }
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    // And a file next to the task's working copy, one step up from it.
    std::fs::write(std::path::Path::new(&task.row.cwd).parent().unwrap().join("secret.txt"), "nor this").unwrap();
    let refused = |attached: Vec<Attached>| {
        let (manager, id) = (manager.clone(), id.clone());
        async move { sent(&manager, &id, "Look", attached).await.unwrap_err() }
    };

    // A path must be in the task's folder as it really is, and be there.
    assert!(refused(vec![path("../secret.txt")]).await.contains("`../secret.txt` is outside the task's folder"));
    assert!(refused(vec![path("src/../../secret.txt")]).await.contains("is outside the task's folder"));
    #[cfg(unix)]
    assert!(refused(vec![path("way-out.txt")]).await.contains("`way-out.txt` is outside the task's folder"));
    assert!(refused(vec![path("src/gone.ts")]).await.contains("There is no `src/gone.ts` in the task's folder"));
    assert!(refused(vec![path("/")]).await.contains("needs its path"));
    assert!(refused(vec![path("src/..")]).await.contains("is where the agent works already"));

    // Files: whole, not empty, not too large, not too many.
    let broken =
        Attached::File { name: "cut.pdf".into(), mime_type: "application/pdf".into(), data: "not base64!".into() };
    assert!(refused(vec![broken]).await.contains("cut.pdf did not arrive whole"));
    assert!(refused(vec![file("nothing.txt", "text/plain", b"")]).await.contains("nothing.txt is empty"));
    assert!(refused(vec![text("Pasted text", What::Pasted, " \n ")]).await.contains("Pasted text is empty"));
    let large = vec![0u8; MAX_FILE_BYTES + 1];
    assert!(refused(vec![file("large.bin", "", &large)]).await.contains("large.bin is larger than 5 MB"));
    let half = vec![0u8; MAX_FILE_BYTES - 1];
    let three = (0..3).map(|n| file(&format!("{n}.bin"), "", &half)).collect();
    assert!(refused(three).await.contains("larger than 10 MB together"));
    let many = (0..=MAX_ATTACHED).map(|_| path("README.md")).collect();
    assert!(refused(many).await.contains("20 files and other things at most"));
    let wordy = (0..3).map(|n| text(&format!("Text {n}"), What::Pasted, &"x".repeat(MAX_TEXT_BYTES))).collect();
    assert!(refused(wordy).await.contains("longer than 512 KB"));

    // What this agent does not take is not sent, and the editor says who does not take it.
    let sound = refused(vec![file("memo.wav", "audio/wav", b"RIFF")]).await;
    assert_eq!(sound, "Practice agent does not take sound. Say it in words, or hand the task to an agent that does.");
    // A commit must be one of this project.
    assert!(refused(vec![Attached::Commit("0123456789abcdef".into())]).await.contains("no commit 0123456789abcdef"));
    assert!(refused(vec![Attached::Commit("HEAD; rm -rf".into())]).await.contains("not the id of a commit"));

    // One thing that cannot go holds back the whole message: nothing of it is kept or said.
    let mixed = refused(vec![file("fine.txt", "text/plain", b"fine"), path("src/gone.ts")]).await;
    assert!(mixed.contains("There is no `src/gone.ts`"), "{mixed}");
    assert!(!manager.data_dir().join("attached").join(&id).exists());
    assert_eq!(manager.history(&id).unwrap().iter().filter(|e: &&Value| is(e, "user_message")).count(), 1);
    // The task is still ready for the next message.
    manager.prompt(&id, "What does it do?".into()).await.unwrap();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    manager.stop_all().await;
}

#[tokio::test]
async fn the_command_asks_for_the_list_and_the_kept_file_is_served_so_that_nothing_in_it_runs() {
    let sandbox = Sandbox::new("attached-served");
    let state = AppState::new(sandbox.manager());
    let manager = state.manager.clone();
    let project_dir = git_project(&sandbox);
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;

    // The command of the interface: `images` as ever, and one list for everything else.
    let page = "<script>window.hacked = 1</script>";
    dispatch(
        &state,
        "tasks.prompt",
        &json!({
            "taskId": id,
            "text": "",
            "attached": [
                { "kind": "path", "path": "README.md" },
                { "kind": "file", "name": "page.html", "mimeType": "text/html", "data": base64_of(page.as_bytes()) },
                { "kind": "file", "name": "spec.pdf", "mimeType": "application/pdf", "data": base64_of(PDF) }
            ]
        }),
    )
    .await
    .unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert!(
        answer_text(&turn)
            .starts_with("I was given: text in the message called page.html, 34 bytes; a link to README.md")
    );
    let said = turn.iter().find(|e| is(e, "user_message")).unwrap();
    let named = said["attached"].as_array().unwrap();

    // Served to the conversation: text as plain text whatever it holds, anything else only to be saved.
    let router = ae_core::server::router(state.clone(), None);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let fetch = |id_of: String| {
        let url = format!("http://{address}/api/attached/{id}/{id_of}");
        tokio::task::spawn_blocking(move || {
            let mut answer = ureq::get(&url).config().http_status_as_error(false).build().call().unwrap();
            let header =
                |name: &str| answer.headers().get(name).and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
            let about = (
                answer.status().as_u16(),
                header("content-type"),
                header("content-disposition"),
                header("x-content-type-options"),
            );
            (about, answer.body_mut().read_to_vec().unwrap())
        })
    };
    let ((status, kind, how, sniff), body) = fetch(named[1]["id"].as_str().unwrap().to_string()).await.unwrap();
    assert_eq!(
        (status, kind.as_str(), how.as_str(), sniff.as_str()),
        (200, "text/plain; charset=utf-8", "inline", "nosniff")
    );
    assert_eq!(body, page.as_bytes());
    let ((status, kind, how, sniff), body) = fetch(named[2]["id"].as_str().unwrap().to_string()).await.unwrap();
    assert_eq!((status, kind.as_str(), sniff.as_str()), (200, "application/octet-stream", "nosniff"));
    assert_eq!(how, "attachment; filename*=UTF-8''spec.pdf");
    assert_eq!(body, PDF);
    let ((status, ..), _) = fetch("no-such-file".to_string()).await.unwrap();
    assert_eq!(status, 404);
    let ((status, ..), _) = fetch("..%2F..%2Fae.db".to_string()).await.unwrap();
    assert_eq!(status, 404);

    // The changes of the task so far, as text to send along: what is committed on its branch and what is not.
    let cwd = std::path::PathBuf::from(&task.row.cwd);
    // Before the task has a commit of its own, the commits to pick from are the project's.
    let recent = dispatch(&state, "git.recent", &json!({ "taskId": id })).await.unwrap();
    assert_eq!(
        (recent["commits"][0]["subject"].as_str(), recent["commits"][0]["onBranch"].as_bool()),
        (Some("Start"), Some(false))
    );
    let nothing = dispatch(&state, "git.patch", &json!({ "taskId": id })).await.unwrap_err();
    assert_eq!(nothing.to_string(), "Nothing has changed in this task so far.");
    std::fs::write(cwd.join("README.md"), "# Shop\n\nWith a limit.\n").unwrap();
    git(&cwd, &["commit", "-q", "-am", "Say there is a limit"]);
    std::fs::write(cwd.join("src/middleware/rateLimit.ts"), "export const loginLimiter = 1;\n").unwrap();
    std::fs::write(cwd.join("NEW.md"), "brand new\n").unwrap();
    let patch = dispatch(&state, "git.patch", &json!({ "taskId": id })).await.unwrap();
    assert_eq!((patch["files"].as_u64(), patch["cut"].as_bool()), (Some(3), Some(false)));
    // The task's own commit is the newest of them now.
    let recent = dispatch(&state, "git.recent", &json!({ "taskId": id })).await.unwrap();
    let subjects: Vec<&str> =
        recent["commits"].as_array().unwrap().iter().filter_map(|c| c["subject"].as_str()).collect();
    assert_eq!(subjects, ["Say there is a limit", "Start"]);
    assert_eq!(recent["commits"][0]["onBranch"], true);
    let text = patch["text"].as_str().unwrap();
    assert!(text.contains("+With a limit."), "{text}");
    assert!(text.contains("+export const loginLimiter = 1;"), "{text}");
    assert!(text.contains("new file, not added to git yet: NEW.md\n+brand new\n"), "{text}");
    // A change too long for a message is cut at the end of a line, and says so.
    std::fs::write(cwd.join("LONG.md"), "a line of some length, again and again\n".repeat(4000)).unwrap();
    let patch = dispatch(&state, "git.patch", &json!({ "taskId": id })).await.unwrap();
    assert_eq!(patch["cut"], true);
    let text = patch["text"].as_str().unwrap();
    assert!(text.len() < 70 * 1024);
    assert!(text.contains("(The rest is left out: the changes are "), "{}", &text[text.len() - 300..]);
    assert!(text.trim_end().ends_with("shows all of them.)"));
    manager.stop_all().await;
}

#[tokio::test]
async fn a_message_that_begins_with_a_command_of_the_agent_reaches_it_as_one() {
    let sandbox = Sandbox::new("attached-command");
    let manager = sandbox.manager();
    let project = manager.add_project(&git_project(&sandbox).to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    // The agent said which commands it knows; the interface is given them to offer.
    let config = manager.list().unwrap()[0].config.clone().unwrap();
    let commands: Vec<&str> =
        config["commands"].as_array().unwrap().iter().filter_map(|c| c["name"].as_str()).collect();
    assert_eq!(commands, ["explain", "review"]);
    assert_eq!(config["commands"][0]["input"]["hint"], "a file of the project");

    manager.prompt(&id, "/explain src/middleware/rateLimit.ts".into()).await.unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert_eq!(
        answer_text(&turn),
        "That was the command explain, with: src/middleware/rateLimit.ts. Nothing was changed."
    );

    // A fresh agent has to be told what was said before. The command still stands first, alone, and
    // what the editor adds follows it; so does what goes along in words.
    manager.stop_agent(&id).await.unwrap();
    until(&mut events, &id, |e| state_is(e, "asleep")).await;
    sent(&manager, &id, "/review", vec![text("Pasted text", What::Pasted, "be strict")]).await.unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    let told = thought(&turn);
    assert!(told.starts_with("The user asked: /review This task continues an earlier conversation."), "{told}");
    assert!(told.contains("Attached by the user: Pasted text"), "{told}");
    assert!(!told.contains("Now the user says"), "{told}");
    // The practice agent says what it was given before anything else; the command was the first thing in the message.
    assert!(answer_text(&turn).starts_with("I was given: text in the message called Pasted text, 9 bytes."));

    // A word after a slash that is no command of this agent is a message like any other.
    manager.prompt(&id, "/nonsense please".into()).await.unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert!(answer_text(&turn).starts_with("The limiter allows five attempts"));
    manager.stop_all().await;
}

#[cfg(unix)]
#[tokio::test]
async fn a_program_in_a_terminal_is_told_in_words_where_the_files_are() {
    // Named here and not at the top: this is the one test that types into a terminal, and it runs on Unix only.
    use ae_core::attached::MAX_TYPED_BYTES;
    let sandbox = Sandbox::new("attached-terminal");
    let state = AppState::new(sandbox.manager());
    state.manager.set_terminal_quiet(std::time::Duration::from_millis(300));
    let manager = state.manager.clone();
    let project = manager.add_project(&git_project(&sandbox).to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock-terminal", "Describe the limiter").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    let screen = || {
        let info = state.terminals.find(&id, ae_core::terminals::AGENT).expect("the agent has a terminal");
        let (kept, _) = state.terminals.scrollback(info.term_id).unwrap();
        // The terminal breaks long lines where it is wide: the words are looked for without the breaks.
        ae_core::terminals::strip_codes(&String::from_utf8_lossy(&kept)).replace(['\r', '\n'], "")
    };

    let long = "y".repeat(MAX_TYPED_BYTES + 1);
    sent(
        &manager,
        &id,
        "What is this about?",
        vec![
            path("src/middleware/rateLimit.ts"),
            path("src"),
            text("Pasted text", What::Pasted, "five a minute"),
            file("spec.pdf", "application/pdf", PDF),
            // Too long to type in: kept, and the program is told where.
            text("Output of Terminal", What::Terminal, &long),
        ],
    )
    .await
    .unwrap();
    let turn = until(&mut events, &id, |e| state_is(e, "idle")).await;
    let said = turn.iter().find(|e| is(e, "user_message")).unwrap();
    let named = said["attached"].as_array().unwrap();
    let how: Vec<&str> = named.iter().filter_map(|one| one["sent"].as_str()).collect();
    assert_eq!(how, ["inline", "link", "link"]);
    let (pdf, ..) = manager.attached(&id, named[3]["id"].as_str().unwrap()).unwrap();
    let (output, ..) = manager.attached(&id, named[4]["id"].as_str().unwrap()).unwrap();
    assert_eq!(std::fs::read_to_string(&output).unwrap(), long);

    let typed = screen();
    let squeezed = |text: &str| text.replace(' ', "");
    for words in [
        "Attached by the user: the file `src/middleware/rateLimit.ts` of the project.".to_string(),
        "Attached by the user: the folder `src` of the project.".to_string(),
        "Attached by the user: Pasted text ``` five a minute ```".to_string(),
        format!("Attached by the user: spec.pdf, kept for you to read at `{}`.", pdf.display()),
        format!("Attached by the user: Output of Terminal, kept for you to read at `{}`.", output.display()),
        "What is this about?".to_string(),
    ] {
        assert!(squeezed(&typed).contains(&squeezed(&words)), "{words}\n\n{typed}");
    }
    assert!(!typed.contains("yyyyyyyyyyyyyyyy"));

    // Pictures and sound are not typed: the program would neither see nor hear them.
    let pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    let picture =
        ae_core::pictures::Picture { name: "a.png".into(), mime_type: "image/png".into(), data: pixel.into() };
    let error = manager.prompt_with_pictures(&id, "Look".into(), vec![picture]).await.unwrap_err();
    assert!(error.to_string().contains("runs in a terminal and takes no pictures"), "{error}");
    let error = sent(&manager, &id, "Listen", vec![file("memo.wav", "audio/wav", b"RIFF")]).await.unwrap_err();
    assert_eq!(
        error,
        "Practice agent in a terminal runs in a terminal and takes no sound. Say it in words, or hand the task to an agent that does."
    );
    manager.stop_all().await;
}
