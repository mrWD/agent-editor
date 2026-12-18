//! Conversations of Claude Code brought in as tasks.
//!
//! The "files of Claude Code" are written here, into a folder of the test:
//! nothing is read from the real `~/.claude`, and no agent with a model is started.

mod common;

use ae_core::agents::{AgentDef, Registry};
use ae_core::tasks::Manager;
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// One line of a conversation, as Claude Code writes them.
fn line(session: &str, cwd: &Path, branch: &str, at: &str, kind: &str, content: Value) -> String {
    json!({
        "type": kind, "sessionId": session, "cwd": cwd, "gitBranch": branch, "timestamp": at,
        "message": { "role": kind, "content": content }
    })
    .to_string()
}

/// Writes a conversation where Claude Code would keep it for the folder it ran in.
fn keep(claude: &Path, folder: &str, session: &str, lines: &[String]) -> PathBuf {
    let dir = claude.join("projects").join(folder);
    std::fs::create_dir_all(&dir).unwrap();
    let file = dir.join(format!("{session}.jsonl"));
    std::fs::write(&file, lines.join("\n") + "\n").unwrap();
    file
}

/// The name Claude Code gives the folder it keeps a folder's conversations in: every sign a dash.
fn dashed(folder: &Path) -> String {
    folder.to_string_lossy().chars().map(|sign| if sign.is_ascii_alphanumeric() { sign } else { '-' }).collect()
}

const FIRST: &str = "11111111-aaaa-4bbb-8ccc-000000000001";
const SECOND: &str = "22222222-aaaa-4bbb-8ccc-000000000002";
const ELSEWHERE: &str = "33333333-aaaa-4bbb-8ccc-000000000003";
const SILENT: &str = "44444444-aaaa-4bbb-8ccc-000000000004";
const GONE: &str = "55555555-aaaa-4bbb-8ccc-000000000005";
/// Sorts before every other name: the first conversation looked at in a folder.
const SHARED: &str = "00000000-aaaa-4bbb-8ccc-000000000006";
const PICTURE: &str = "66666666-aaaa-4bbb-8ccc-000000000007";

/// A project with two conversations of its own (one in the project's folder, one in a folder inside
/// it), one where nobody said anything, and a conversation of a neighbour whose name begins the same.
fn kept(sandbox: &Sandbox) -> (PathBuf, PathBuf) {
    let project = git_project(sandbox);
    let claude = sandbox.0.join("claude");
    let user = |text: &str| json!([{ "type": "text", "text": text }]);
    let folder = dashed(&project);
    keep(
        &claude,
        &folder,
        FIRST,
        &[
            // What the program put before the user's words is not what they said.
            line(FIRST, &project, "main", "2026-11-10T09:00:00.000Z", "user", json!("<command-name>/clear</command-name>")),
            line(
                FIRST,
                &project,
                "main",
                "2026-11-10T09:00:05.000Z",
                "user",
                user("<system-reminder>Today is Tuesday.</system-reminder>\nTake the login limit from config\nand keep the tests green"),
            ),
            line(
                FIRST,
                &project,
                "main",
                "2026-11-10T09:00:09.000Z",
                "assistant",
                json!([
                    { "type": "thinking", "thinking": "Where is the limit?" },
                    { "type": "text", "text": "I will read the limiter first." },
                    { "type": "tool_use", "id": "t1", "name": "Read", "input": { "file_path": project.join("src/middleware/rateLimit.ts") } }
                ]),
            ),
            line(
                FIRST,
                &project,
                "main",
                "2026-11-10T09:00:10.000Z",
                "user",
                json!([{ "type": "tool_result", "tool_use_id": "t1", "content": "export const loginLimiter = …" }]),
            ),
            line(
                FIRST,
                &project,
                "fix/login-limit",
                "2026-11-10T09:01:00.000Z",
                "assistant",
                json!([
                    { "type": "tool_use", "id": "t2", "name": "Bash", "input": { "command": "npm test" } }
                ]),
            ),
            line(
                FIRST,
                &project,
                "fix/login-limit",
                "2026-11-10T09:01:30.000Z",
                "user",
                json!([{ "type": "tool_result", "tool_use_id": "t2", "is_error": true, "content": [{ "type": "text", "text": "Exit code 1\n1 failed" }] }]),
            ),
            line(FIRST, &project, "fix/login-limit", "2026-11-10T09:02:00.000Z", "assistant", json!([{ "type": "text", "text": "One test fails; the limit now comes from config." }])),
            // A helper agent's own conversation is not this one's.
            json!({ "type": "assistant", "isSidechain": true, "sessionId": FIRST, "cwd": project, "timestamp": "2026-11-10T09:02:10.000Z",
                    "message": { "role": "assistant", "content": [{ "type": "text", "text": "from a helper" }] } })
            .to_string(),
            line(FIRST, &project, "fix/login-limit", "2026-11-10T09:05:00.000Z", "user", user("Fix that test too")),
            line(FIRST, &project, "fix/login-limit", "2026-11-10T09:06:00.000Z", "assistant", json!([{ "type": "text", "text": "Done: all green." }])),
            "this line is not JSON and is passed over".to_string(),
        ],
    );
    let inside = project.join("packages/web");
    std::fs::create_dir_all(&inside).unwrap();
    keep(
        &claude,
        &dashed(&inside),
        SECOND,
        &[
            line(SECOND, &inside, "HEAD", "2026-11-12T10:00:00.000Z", "user", json!("Why is the cart slow?")),
            line(
                SECOND,
                &inside,
                "HEAD",
                "2026-11-12T10:00:20.000Z",
                "assistant",
                json!([{ "type": "text", "text": "It asks for every price twice." }]),
            ),
        ],
    );
    keep(
        &claude,
        &folder,
        SILENT,
        &[line(
            SILENT,
            &project,
            "main",
            "2026-11-13T08:00:00.000Z",
            "user",
            json!("<local-command-stdout>ok</local-command-stdout>"),
        )],
    );
    // A neighbour: Claude Code's name for its folder begins like the project's, the folder is another.
    let neighbour = sandbox.0.join("project-two");
    std::fs::create_dir_all(&neighbour).unwrap();
    keep(
        &claude,
        &dashed(&neighbour),
        ELSEWHERE,
        &[line(ELSEWHERE, &neighbour, "main", "2026-11-13T09:00:00.000Z", "user", json!("Not of this project"))],
    );
    // Another neighbour, whose folder has Claude Code's very name for the project's: "project.x" and
    // "project-x" are one name with every sign a dash. Its conversation lies in the same folder as
    // the project's own, and is the first one looked at there.
    let twin = sandbox.0.join("project.x");
    std::fs::create_dir_all(&twin).unwrap();
    std::fs::create_dir_all(sandbox.0.join("project-x")).unwrap();
    assert_eq!(dashed(&twin), dashed(&sandbox.0.join("project-x")));
    keep(
        &claude,
        &folder,
        SHARED,
        &[line(SHARED, &twin, "main", "2026-11-13T11:00:00.000Z", "user", json!("Of the twin, not of this project"))],
    );
    (project, claude)
}

#[tokio::test]
async fn the_conversations_of_a_project_are_listed_newest_first_and_only_its_own() {
    let sandbox = Sandbox::new("imports-list");
    let (project_dir, claude) = kept(&sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();

    let found = manager.claude_sessions(&project.id, &claude).unwrap();
    let told: Vec<(&str, &str, Option<&str>)> =
        found.iter().map(|one| (one.id.as_str(), one.title.as_str(), one.branch.as_deref())).collect();
    assert_eq!(
        told,
        [
            // The one in a folder inside the project; "HEAD" is Claude Code's word for no branch.
            (SECOND, "Why is the cart slow?", None),
            // Its title is the first thing the user said, and its branch the one it ended on.
            (FIRST, "Take the login limit from config", Some("fix/login-limit")),
        ],
        "the neighbour's conversation and the one nobody spoke in are left out"
    );
    assert_eq!(found[1].started_at, 1_794_301_200_000);
    assert_eq!(found[1].last_at, 1_794_301_560_000);
    assert!(found.iter().all(|one| one.folder_there && one.task_id.is_none()));
    assert_eq!(found[0].cwd, project_dir.join("packages/web").to_string_lossy());

    // A conversation that begins with a pasted picture: one line of more than half a megabyte stands
    // before the user's first words, and it is listed all the same.
    let picture = json!([
        { "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": "A".repeat(700_000) } },
        { "type": "text", "text": "What is wrong on this screen?" }
    ]);
    keep(
        &claude,
        &dashed(&project_dir),
        PICTURE,
        &[
            line(PICTURE, &project_dir, "main", "2026-11-13T12:00:00.000Z", "user", picture),
            line(
                PICTURE,
                &project_dir,
                "main",
                "2026-11-13T12:00:30.000Z",
                "assistant",
                json!([{ "type": "text", "text": "The button overlaps the title." }]),
            ),
        ],
    );
    let found = manager.claude_sessions(&project.id, &claude).unwrap();
    assert_eq!((found[0].id.as_str(), found[0].title.as_str()), (PICTURE, "What is wrong on this screen?"));
    assert_eq!(found.len(), 3);

    // A computer without Claude Code has nothing to list, and that is not a failure.
    assert_eq!(manager.claude_sessions(&project.id, &sandbox.0.join("no-claude")).unwrap(), vec![]);
    assert!(manager.claude_sessions("no-such-project", &claude).is_err());
}

#[tokio::test]
async fn a_conversation_becomes_a_sleeping_task_with_its_words_and_tool_calls() {
    let sandbox = Sandbox::new("imports-take");
    let (project_dir, claude) = kept(&sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut windows = manager.subscribe();

    let task = manager.import_claude_session(&project.id, FIRST, &claude).await.unwrap();
    assert_eq!(task.row.title, "Take the login limit from config");
    assert_eq!(task.row.cwd, project_dir.to_string_lossy(), "it works where the conversation worked");
    assert_eq!(task.row.branch.as_deref(), Some("main"), "on the branch that folder is on now");
    assert_eq!(task.row.created_at, 1_794_301_200_000);
    assert_eq!(serde_json::to_value(task.state).unwrap(), "asleep");
    // These tests know no Claude: the task goes to an agent that can start, and has no session to pick up.
    assert_eq!((task.row.agent_id.as_str(), task.row.agent_session.as_deref()), ("mock-paid", None));
    let told = windows.try_recv().expect("every window is told");
    assert_eq!(
        (told["event"].as_str(), told["data"]["id"].as_str()),
        (Some("task.created"), Some(task.row.id.as_str()))
    );

    let history = manager.history(&task.row.id).unwrap();
    let kinds: Vec<String> = history
        .iter()
        .map(|event| match event["type"].as_str().unwrap() {
            "update" => event["update"]["sessionUpdate"].as_str().unwrap().to_string(),
            "state" => format!("state:{}", event["state"].as_str().unwrap()),
            other => other.to_string(),
        })
        .collect();
    assert_eq!(
        kinds,
        [
            "agent_started",
            "user_message",
            "state:running",
            "agent_message_chunk",
            "tool_call",
            "tool_call_update",
            "tool_call",
            "tool_call_update",
            "agent_message_chunk",
            "turn_end",
            "state:idle",
            "user_message",
            "state:running",
            "agent_message_chunk",
            "turn_end",
            "state:idle",
            "tracker",
            "state:asleep",
        ],
        "the helper's words, the model's thinking and the program's own lines are not in it"
    );
    // Numbered from nought without a gap, each with the time it was said, and all of it read already.
    assert!(history.iter().enumerate().all(|(n, event)| event["seq"] == n && event["taskId"] == task.row.id.as_str()));
    assert_eq!(history[1]["at"], 1_794_301_205_000_u64);
    assert_eq!(task.row.seen_seq, history.len() as i64 - 1);
    assert_eq!(history[1]["text"], "Take the login limit from config\nand keep the tests green");
    assert_eq!(history[4]["update"]["title"], "Read rateLimit.ts");
    assert_eq!(history[6]["update"]["title"], "`npm test`");
    assert_eq!(
        (history[7]["update"]["status"].as_str(), history[7]["update"]["toolCallId"].as_str()),
        (Some("failed"), Some("t2"))
    );
    assert_eq!(history[7]["update"]["content"][0]["content"]["text"], "Exit code 1\n1 failed");
    assert_eq!(history[7]["update"]["_meta"]["claudeCode"]["toolName"], "Bash");
    // How the command ended, as Claude Code wrote it at the head of its output.
    assert_eq!(history[7]["step"], json!({ "ended": { "passed": false, "code": 1 } }));
    assert!(history[5].get("step").is_none(), "a file that was read came to nothing to tell");
    assert!(history[16]["text"].as_str().unwrap().starts_with("This conversation was brought in from Claude Code."));

    // Nothing of Claude Code's was changed.
    let file = claude.join("projects").join(dashed(&project_dir)).join(format!("{FIRST}.jsonl"));
    assert!(std::fs::read_to_string(file).unwrap().contains("this line is not JSON"));

    // What cannot be brought in says why.
    let refused = |session: &'static str| {
        let (manager, project, claude) = (manager.clone(), project.id.clone(), claude.clone());
        async move { manager.import_claude_session(&project, session, &claude).await.unwrap_err().to_string() }
    };
    assert_eq!(refused("../../etc/passwd").await, "That is not the name of a conversation");
    assert_eq!(refused(ELSEWHERE).await, "That conversation is not among the ones of this project any more");
    assert_eq!(refused(SHARED).await, "That conversation is not among the ones of this project any more");
    assert_eq!(refused(SILENT).await, "Nobody said anything in that conversation, so there is nothing to bring in");

    // The next message wakes an agent in it, which is told what was said.
    let mut events = manager.subscribe();
    manager.switch_agent(&task.row.id, "mock").await.unwrap();
    manager.prompt(&task.row.id, "And the docs?".into()).await.unwrap();
    let seen = until(&mut events, &task.row.id, |event| state_is(event, "idle")).await;
    let thought = seen
        .iter()
        .find(|event| event["update"]["sessionUpdate"] == "agent_thought_chunk")
        .and_then(|event| event["update"]["content"]["text"].as_str())
        .unwrap_or_default()
        .to_string();
    assert!(thought.contains("User: Take the login limit from config"), "{thought}");
    assert!(thought.contains("Agent: Done: all green."), "{thought}");
    manager.stop_all().await;
}

#[tokio::test]
async fn a_conversation_whose_folder_is_gone_gets_a_working_copy_of_its_own() {
    let sandbox = Sandbox::new("imports-gone");
    let (project_dir, claude) = kept(&sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    // It worked in a working copy inside the project that was removed since.
    let gone = project_dir.join(".claude/worktrees/old");
    std::fs::create_dir_all(&gone).unwrap();
    keep(
        &claude,
        &dashed(&gone),
        GONE,
        &[
            line(GONE, &gone, "task/old", "2026-11-09T10:00:00.000Z", "user", json!("Rename the limiter")),
            line(
                GONE,
                &gone,
                "task/old",
                "2026-11-09T10:00:20.000Z",
                "assistant",
                json!([{ "type": "text", "text": "Renamed." }]),
            ),
        ],
    );
    // Claude Code's folder is told from its conversations while the folder they worked in is there…
    assert!(
        manager.claude_sessions(&project.id, &claude).unwrap().iter().any(|one| one.id == GONE && one.folder_there)
    );
    std::fs::remove_dir_all(&gone).unwrap();
    // …and when it is gone, the conversation is still the project's: it began inside it.
    let listed = manager.claude_sessions(&project.id, &claude).unwrap();
    let one = listed.iter().find(|one| one.id == GONE).expect("it is still listed");
    assert!(!one.folder_there);

    let task = manager.import_claude_session(&project.id, GONE, &claude).await.unwrap();
    assert!(Path::new(&task.row.cwd).starts_with(sandbox.data().join("worktrees")), "{}", task.row.cwd);
    assert!(Path::new(&task.row.cwd).join("README.md").is_file());
    assert!(task.row.branch.as_deref().is_some_and(|branch| branch.starts_with("task/rename-the-limiter-")));
    assert_eq!(task.row.agent_session, None, "a session cannot be picked up in another folder");
    let history = manager.history(&task.row.id).unwrap();
    let note = history.iter().find(|event| is(event, "tracker")).unwrap();
    assert!(note["text"].as_str().unwrap().contains("The folder it worked in is gone"), "{note}");
    manager.stop_all().await;
}

/// On a computer that knows Claude, the task is Claude's and holds the session, so Claude picks it up.
#[tokio::test]
async fn claude_takes_the_task_with_its_session_and_a_conversation_is_not_brought_in_twice() {
    let sandbox = Sandbox::new("imports-claude");
    let (project_dir, claude) = kept(&sandbox);
    // "Claude" here is the practice agent that can pick an earlier session up. Nothing is spent.
    let stand_in = AgentDef {
        id: "claude".into(),
        name: "Claude".into(),
        short: "Cl".into(),
        vendor: "Agent Editor".into(),
        program: mock_agent().to_string_lossy().into_owned(),
        args: vec![],
        env: vec![("AE_MOCK_DELAY_MS".into(), "0".into()), ("AE_MOCK_LOAD".into(), "1".into())],
        available: true,
        note: None,
        about: None,
        spends_tokens: false,
        speaks: Default::default(),
    };
    let mut agents = vec![stand_in];
    agents.extend(registry().list().iter().cloned());
    let manager = Manager::with_hosts(Registry::with(agents), sandbox.store(), sandbox.data(), no_services());
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();

    let task = manager.import_claude_session(&project.id, SECOND, &claude).await.unwrap();
    assert_eq!((task.row.agent_id.as_str(), task.row.agent_session.as_deref()), ("claude", Some(SECOND)));
    assert_eq!(task.row.cwd, project_dir.join("packages/web").to_string_lossy());

    // It is listed as the task it is now, and is not brought in twice.
    let found = manager.claude_sessions(&project.id, &claude).unwrap();
    let by_id = |id: &str| found.iter().find(|one| one.id == id).unwrap().task_id.clone();
    assert_eq!((by_id(SECOND), by_id(FIRST)), (Some(task.row.id.clone()), None));
    let again = manager.import_claude_session(&project.id, SECOND, &claude).await.unwrap_err().to_string();
    assert_eq!(again, "That conversation is a task here already: Why is the cart slow?");

    // The next message wakes Claude with the session the conversation had.
    let mut events = manager.subscribe();
    manager.prompt(&task.row.id, "And who calls it?".into()).await.unwrap();
    let seen = until(&mut events, &task.row.id, |event| state_is(event, "idle")).await;
    let started = seen.iter().find(|event| is(event, "agent_started")).expect("the agent started");
    assert_eq!(started["resumed"], true, "{started}");
    // This stand-in never had that session, so it began a new one and was told what was said. The
    // task is still that conversation: it stays marked in the list.
    assert_ne!(manager.task(&task.row.id).unwrap().row.agent_session.as_deref(), Some(SECOND));
    let found = manager.claude_sessions(&project.id, &claude).unwrap();
    assert_eq!(found.iter().find(|one| one.id == SECOND).unwrap().task_id.as_deref(), Some(task.row.id.as_str()));
    manager.stop_all().await;
    // Once the task is archived, the conversation can be brought in again.
    manager.archive(&task.row.id).await.unwrap();
    let found = manager.claude_sessions(&project.id, &claude).unwrap();
    assert_eq!(found.iter().find(|one| one.id == SECOND).unwrap().task_id, None);
    manager.import_claude_session(&project.id, SECOND, &claude).await.unwrap();
}

// ----- every agent's conversations -----

const CODEX: &str = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
const CODEX_HELPER: &str = "0199a1b2-c3d4-7e5f-8a9b-00000000000f";
const CODEX_ELSEWHERE: &str = "0199a1b2-c3d4-7e5f-8a9b-0000000000e1";
const GEMINI: &str = "5f0c3a1e-2b4d-4e6f-8a9b-1c2d3e4f5a6b";

/// One line of a conversation of Codex, in the shape Codex writes them.
fn codex_line(at: &str, kind: &str, payload: Value) -> String {
    json!({ "timestamp": at, "type": kind, "payload": payload }).to_string()
}

/// Writes a conversation where Codex keeps them: by the day it began.
fn keep_codex(codex: &Path, id: &str, lines: &[String]) {
    let dir = codex.join("sessions/2026/12/01");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join(format!("rollout-2026-12-01T10-00-00-{id}.jsonl")), lines.join("\n") + "\n").unwrap();
}

/// A conversation of Codex in `cwd`: it adds a file, changes the README, runs the tests twice.
fn codex_conversation(id: &str, cwd: &Path, source: Value) -> Vec<String> {
    let meta = json!({ "id": id, "timestamp": "2026-12-01T10:00:00.000Z", "cwd": cwd, "originator": "codex_cli_rs",
        "cli_version": "0.60.0", "source": source, "git": { "branch": "main" } });
    vec![
        codex_line("2026-12-01T10:00:00.000Z", "session_meta", meta),
        codex_line("2026-12-01T10:00:01.000Z", "turn_context", json!({ "cwd": cwd, "model": "gpt-5-codex" })),
        codex_line(
            "2026-12-01T10:00:01.000Z",
            "event_msg",
            json!({ "type": "user_message", "message": "Add a health check" }),
        ),
        codex_line(
            "2026-12-01T10:00:05.000Z",
            "response_item",
            json!({ "type": "custom_tool_call", "status": "completed", "call_id": "p1",
            "name": "apply_patch", "input": "*** Begin Patch\n*** Add File: src/health.ts\n+export const ok = true;\n+export const up = 1;\n*** Update File: README.md\n@@\n # Shop\n+Health: /health\n*** End Patch\n" }),
        ),
        codex_line(
            "2026-12-01T10:00:06.000Z",
            "response_item",
            json!({ "type": "custom_tool_call_output", "call_id": "p1",
            "output": "Success. Updated the following files:\nA src/health.ts\nM README.md\n" }),
        ),
        codex_line(
            "2026-12-01T10:00:07.000Z",
            "response_item",
            json!({ "type": "function_call", "name": "shell_command",
            "arguments": "{\"command\":\"npm test\"}", "call_id": "s1" }),
        ),
        codex_line(
            "2026-12-01T10:00:09.000Z",
            "response_item",
            json!({ "type": "function_call_output", "call_id": "s1",
            "output": "Exit code: 1\nWall time: 2 seconds\nOutput:\n1 failed" }),
        ),
        codex_line(
            "2026-12-01T10:00:10.000Z",
            "event_msg",
            json!({ "type": "agent_message", "message": "The health check is in; one test fails." }),
        ),
        codex_line(
            "2026-12-01T10:05:00.000Z",
            "event_msg",
            json!({ "type": "user_message", "message": "Make it pass" }),
        ),
        codex_line(
            "2026-12-01T10:05:05.000Z",
            "response_item",
            json!({ "type": "function_call", "name": "shell_command",
            "arguments": "{\"command\":\"npm test\"}", "call_id": "s2" }),
        ),
        codex_line(
            "2026-12-01T10:05:09.000Z",
            "response_item",
            json!({ "type": "function_call_output", "call_id": "s2",
            "output": "Exit code: 0\nWall time: 2 seconds\nOutput:\n4 passed" }),
        ),
        codex_line(
            "2026-12-01T10:05:10.000Z",
            "event_msg",
            json!({ "type": "agent_message", "message": "All four pass now." }),
        ),
    ]
}

/// Writes a conversation where Gemini CLI keeps them, in its own folder for `cwd`, which names `cwd`.
fn keep_gemini(gemini: &Path, cwd: &Path) {
    let dir = gemini.join("tmp/project/chats");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(gemini.join("tmp/project/.project_root"), cwd.to_string_lossy().as_bytes()).unwrap();
    let message = |id: &str, at: &str, kind: &str, content: Value| json!({ "id": id, "timestamp": at, "type": kind, "content": content });
    let mut answer = message("m2", "2026-12-02T09:00:05.000Z", "gemini", json!("It asks for every price twice."));
    answer["model"] = json!("gemini-2.5-pro");
    let lines = [
        json!({ "sessionId": GEMINI, "projectHash": "h", "startTime": "2026-12-02T09:00:00.000Z", "lastUpdated": "2026-12-02T09:00:05.000Z", "kind": "main" }),
        message("m1", "2026-12-02T09:00:01.000Z", "user", json!("Why is the cart slow on Gemini?")),
        answer,
    ];
    let text: Vec<String> = lines.iter().map(Value::to_string).collect();
    std::fs::write(dir.join("session-2026-12-02T09-00-5f0c3a1e.jsonl"), text.join("\n") + "\n").unwrap();
}

/// The practice agent standing in for an agent that can pick an earlier session up. Nothing is spent.
fn stand_in(id: &str, name: &str) -> AgentDef {
    AgentDef {
        id: id.into(),
        name: name.into(),
        short: name[..2].into(),
        vendor: "Agent Editor".into(),
        program: mock_agent().to_string_lossy().into_owned(),
        args: vec![],
        env: vec![("AE_MOCK_DELAY_MS".into(), "0".into()), ("AE_MOCK_LOAD".into(), "1".into())],
        available: true,
        note: None,
        about: None,
        spends_tokens: false,
        speaks: Default::default(),
    }
}

/// Claude Code's, Codex's and Gemini CLI's own folders, in the test's.
fn homes(sandbox: &Sandbox) -> ae_core::imports::Homes {
    ae_core::imports::Homes {
        claude: Some(sandbox.0.join("claude")),
        codex: Some(sandbox.0.join("codex")),
        gemini: Some(sandbox.0.join("gemini")),
    }
}

#[tokio::test]
async fn the_conversations_of_every_agent_are_listed_by_project_and_the_others_by_folder() {
    let sandbox = Sandbox::new("imports-every");
    let (project_dir, _) = kept(&sandbox);
    let homes = homes(&sandbox);
    let codex = homes.codex.clone().unwrap();
    keep_codex(&codex, CODEX, &codex_conversation(CODEX, &project_dir, json!("cli")));
    // A helper Codex started for itself is not a conversation of the user's.
    keep_codex(
        &codex,
        CODEX_HELPER,
        &codex_conversation(CODEX_HELPER, &project_dir, json!({ "subagent": { "other": "review" } })),
    );
    // A folder that is no project yet.
    let scripts = sandbox.0.join("scripts");
    std::fs::create_dir_all(&scripts).unwrap();
    keep_codex(&codex, CODEX_ELSEWHERE, &codex_conversation(CODEX_ELSEWHERE, &scripts, json!("vscode")));
    keep_gemini(homes.gemini.as_ref().unwrap(), &project_dir);
    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();

    let listing = manager.conversations(&homes).unwrap();
    let seen: Vec<(&str, usize)> = listing.sources.iter().map(|one| (one.agent, one.found)).collect();
    // Claude Code's: the two of the project, the neighbour's, the twin's.
    assert_eq!(seen, [("claude", 4), ("codex", 2), ("gemini", 1)]);
    let told: Vec<(&str, &str, Option<&str>)> =
        listing.conversations.iter().map(|one| (one.agent, one.title.as_str(), one.project_id.as_deref())).collect();
    let of_project = Some(project.id.as_str());
    assert_eq!(
        told,
        [
            ("gemini", "Why is the cart slow on Gemini?", of_project),
            ("codex", "Add a health check", of_project),
            ("claude", "Why is the cart slow?", of_project),
            ("claude", "Take the login limit from config", of_project),
        ],
        "newest first, each with its agent; the helper's is left out"
    );
    let codex_one = listing.conversations.iter().find(|one| one.agent == "codex").unwrap();
    assert_eq!((codex_one.branch.as_deref(), codex_one.cwd.as_str()), (Some("main"), project_dir.to_str().unwrap()));
    // The folders that are no project yet, by how lately they were worked in, with the agents that did.
    let others: Vec<(String, usize, Vec<&str>)> =
        listing.others.iter().map(|one| (one.folder.clone(), one.count, one.agents.clone())).collect();
    assert!(others.contains(&(scripts.to_string_lossy().into_owned(), 1, vec!["codex"])), "{others:?}");
    // The neighbours whose names begin like the project's are folders of their own.
    assert!(others.iter().all(|(folder, ..)| !Path::new(folder).starts_with(&project_dir)), "{others:?}");
    assert!(others.iter().any(|(folder, ..)| folder.ends_with("project-two")), "{others:?}");

    // Added as a project, a folder's conversations are listed with it.
    let added = manager.add_project(&scripts.to_string_lossy(), None).unwrap();
    let listing = manager.conversations(&homes).unwrap();
    let moved = listing.conversations.iter().find(|one| one.id == CODEX_ELSEWHERE).unwrap();
    assert_eq!(moved.project_id.as_deref(), Some(added.id.as_str()));
    assert!(listing.others.iter().all(|one| one.folder != scripts.to_string_lossy()));

    // An agent whose files cannot be read says so; one with none here is not listed.
    let tmp = homes.gemini.as_ref().unwrap().join("tmp");
    // A folder that cannot be read is made so by its mode, which Windows does not have.
    let closed = |mode: u32| {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode)).unwrap();
        }
        #[cfg(not(unix))]
        let _ = (&tmp, mode);
    };
    closed(0o000);
    let listing = manager.conversations(&ae_core::imports::Homes { claude: None, ..homes.clone() }).unwrap();
    closed(0o755);
    let seen: Vec<(&str, usize, bool)> =
        listing.sources.iter().map(|one| (one.agent, one.found, one.problem.is_some())).collect();
    if cfg!(unix) {
        assert_eq!(seen, [("codex", 2), ("gemini", 0)].map(|(agent, found)| (agent, found, agent == "gemini")));
        assert!(listing.sources[1].problem.as_deref().unwrap().starts_with("Could not read "), "{:?}", listing.sources);
    }
    let none = ae_core::imports::Homes { claude: Some(sandbox.0.join("no-claude")), codex: None, gemini: None };
    assert!(manager.conversations(&none).unwrap().sources.is_empty());
}

#[tokio::test]
async fn a_conversation_shows_what_it_left_uncommitted_where_it_stopped_and_who_goes_on_with_it() {
    let sandbox = Sandbox::new("imports-show");
    let project_dir = git_project(&sandbox);
    let homes = homes(&sandbox);
    keep_codex(homes.codex.as_ref().unwrap(), CODEX, &codex_conversation(CODEX, &project_dir, json!("cli")));
    // What the patch did is in the folder: the new file is still there, the README change was committed since.
    std::fs::create_dir_all(project_dir.join("src")).unwrap();
    std::fs::write(project_dir.join("src/health.ts"), "export const ok = true;\nexport const up = 1;\n").unwrap();
    std::fs::write(project_dir.join("README.md"), "# Shop\nHealth: /health\n").unwrap();
    git(&project_dir, &["commit", "-q", "-am", "Health in the README"]);
    // A change of the user's own, which the conversation did not make, is not its.
    std::fs::write(project_dir.join("src/middleware/rateLimit.ts"), "export {};\n").unwrap();
    let mut agents = vec![stand_in("codex", "Codex")];
    agents.extend(registry().list().iter().cloned());
    let manager = Manager::with_hosts(Registry::with(agents), sandbox.store(), sandbox.data(), no_services());
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();

    let shown = manager.conversation(ae_core::imports::Source::Codex, CODEX, &homes, false).await.unwrap();
    assert_eq!((shown.found.title.as_str(), shown.model.as_deref()), ("Add a health check", Some("gpt-5-codex")));
    assert_eq!((shown.turns, shown.tool_calls, shown.edited), (2, 3, 2));
    assert_eq!(shown.found.project_id.as_deref(), Some(project.id.as_str()));
    assert_eq!(shown.branch_now.as_deref(), Some("main"));
    let changed = shown.changed.as_ref().unwrap();
    let left: Vec<(&str, &str, usize, usize)> =
        changed.files.iter().map(|file| (file.path.as_str(), file.kind, file.added, file.removed)).collect();
    assert_eq!(
        left,
        [("src/health.ts", "added", 2, 0)],
        "the README was committed since; rateLimit.ts was not its change"
    );
    // Where it stopped: the last two turns, the user's words and the agent's with its steps.
    let said: Vec<(&str, &str)> = shown.said.iter().map(|one| (one.who, one.text.as_str())).collect();
    assert_eq!(
        said,
        [
            ("you", "Add a health check"),
            ("agent", ""),
            ("agent", "The health check is in; one test fails."),
            ("you", "Make it pass"),
            ("agent", ""),
            ("agent", "All four pass now.")
        ]
    );
    let first = &shown.said[1].steps;
    assert_eq!(
        (first[0].tool.as_str(), first[0].what.as_str(), first[0].added, first[0].removed),
        ("apply_patch", "src/health.ts", Some(3), Some(0))
    );
    assert_eq!((first[1].what.as_str(), first[1].passed, first[1].code), ("npm test", Some(false), Some(1)));
    assert_eq!(shown.said[4].steps[0].passed, Some(true));
    // Codex is known here and its folder is there: it picks its own session up.
    let taker = &shown.taker;
    assert_eq!(
        (taker.agent_id.as_deref(), taker.name.as_deref(), taker.resumes, taker.why),
        (Some("codex"), Some("Codex"), true, None)
    );

    // A computer that does not know Codex gives it to another agent, which is told what was said.
    let other = sandbox.manager();
    let shown = other.conversation(ae_core::imports::Source::Codex, CODEX, &homes, false).await.unwrap();
    assert_eq!((shown.taker.resumes, shown.taker.why), (false, Some("missing")));
    assert!(other.conversation(ae_core::imports::Source::Codex, "../x", &homes, false).await.is_err());
}

#[tokio::test]
async fn conversations_of_codex_and_gemini_become_tasks_their_agents_pick_up() {
    let sandbox = Sandbox::new("imports-others");
    let project_dir = git_project(&sandbox);
    let homes = homes(&sandbox);
    keep_codex(homes.codex.as_ref().unwrap(), CODEX, &codex_conversation(CODEX, &project_dir, json!("cli")));
    keep_gemini(homes.gemini.as_ref().unwrap(), &project_dir);
    let mut agents = vec![stand_in("codex", "Codex"), stand_in("gemini", "Gemini")];
    agents.extend(registry().list().iter().cloned());
    let manager = Manager::with_hosts(Registry::with(agents), sandbox.store(), sandbox.data(), no_services());
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    use ae_core::imports::Source;

    // The project is the one whose folder it worked in: it need not be named.
    let task = manager.bring_in(Source::Codex, CODEX, &homes, None).await.unwrap();
    assert_eq!((task.row.agent_id.as_str(), task.row.agent_session.as_deref()), ("codex", Some(CODEX)));
    assert_eq!(
        (task.row.project_id.as_str(), task.row.cwd.as_str()),
        (project.id.as_str(), project_dir.to_str().unwrap())
    );
    assert_eq!(task.row.title, "Add a health check");
    let history = manager.history(&task.row.id).unwrap();
    assert_eq!(history[0]["agentInfo"]["title"], "Codex");
    let note = history.iter().find(|event| is(event, "tracker")).unwrap();
    assert_eq!(note["text"], "This conversation was brought in from Codex. Your next message wakes Codex in it.");
    let again = manager.bring_in(Source::Codex, CODEX, &homes, None).await.unwrap_err().to_string();
    assert_eq!(again, "That conversation is a task here already: Add a health check");

    let gemini = manager.bring_in(Source::Gemini, GEMINI, &homes, None).await.unwrap();
    assert_eq!((gemini.row.agent_id.as_str(), gemini.row.agent_session.as_deref()), ("gemini", Some(GEMINI)));
    let listing = manager.conversations(&homes).unwrap();
    let task_of = |id: &str| listing.conversations.iter().find(|one| one.id == id).and_then(|one| one.task_id.clone());
    assert_eq!((task_of(CODEX), task_of(GEMINI)), (Some(task.row.id.clone()), Some(gemini.row.id.clone())));

    // The next message wakes Codex with the conversation's session.
    let mut events = manager.subscribe();
    manager.prompt(&task.row.id, "And the docs?".into()).await.unwrap();
    let seen = until(&mut events, &task.row.id, |event| state_is(event, "idle")).await;
    let started = seen.iter().find(|event| is(event, "agent_started")).expect("the agent started");
    assert_eq!((started["agentId"].as_str(), started["resumed"].as_bool()), (Some("codex"), Some(true)));
    manager.stop_all().await;

    // A folder that is no project cannot take a conversation until it is one.
    let scripts = sandbox.0.join("scripts");
    std::fs::create_dir_all(&scripts).unwrap();
    keep_codex(
        homes.codex.as_ref().unwrap(),
        CODEX_ELSEWHERE,
        &codex_conversation(CODEX_ELSEWHERE, &scripts, json!("cli")),
    );
    let refused = manager.bring_in(Source::Codex, CODEX_ELSEWHERE, &homes, None).await.unwrap_err().to_string();
    assert_eq!(refused, "The folder that conversation worked in is no project here: add it as a project first");
    let missing =
        manager.bring_in(Source::Gemini, "00000000-0000-0000-0000-000000000000", &homes, None).await.unwrap_err();
    assert_eq!(missing.to_string(), "That conversation is not on this computer any more");
}
