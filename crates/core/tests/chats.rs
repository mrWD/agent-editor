//! Several chats in one task: each with its own agent and history, at the same time; a chat that
//! only reads; what survives a restart; closing a chat; and the main chat left as it was.
//!
//! Only practice agents run here, so nothing is spent on anyone's account.

mod common;

use ae_core::agents::Registry;
use ae_core::store::Store;
use ae_core::tasks::{ChatInfo, Manager, TaskState};
use common::*;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast::Receiver;

const DEMO_FILE: &str = "src/middleware/rateLimit.ts";
const PLAIN_ANSWER: &str = "The limiter allows five attempts a minute and answers 429 after that. Nothing was changed.";

/// Reads events of one chat until one satisfies `done`, and returns everything read.
async fn until_chat(events: &mut Receiver<Value>, chat_id: &str, done: impl Fn(&Value) -> bool) -> Vec<Value> {
    let mut seen = Vec::new();
    let wait = async {
        loop {
            let message = events.recv().await.expect("event stream stays open");
            if message["event"] != "chat.event" || message["data"]["chatId"] != chat_id {
                continue;
            }
            let event = message["data"].clone();
            let stop = done(&event);
            seen.push(event);
            if stop {
                break;
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(20), wait)
        .await
        .unwrap_or_else(|_| panic!("timed out; events of the chat so far: {seen:#?}"));
    seen
}

/// What the agent was sent, read from its thought: the practice agent repeats it there.
fn thought(events: &[Value]) -> String {
    events
        .iter()
        .filter(|e| e["update"]["sessionUpdate"] == "agent_thought_chunk")
        .filter_map(|e| e["update"]["content"]["text"].as_str())
        .collect()
}

/// What the editor itself said in a conversation.
fn said_by_editor(events: &[Value]) -> Vec<String> {
    events.iter().filter(|e| is(e, "tracker")).filter_map(|e| e["text"].as_str().map(str::to_string)).collect()
}

fn mode_of(chat: &ChatInfo) -> Option<String> {
    let options = chat.config.as_ref()?["options"].as_array()?.clone();
    options.iter().find(|one| one["id"] == "mode")?["currentValue"].as_str().map(str::to_string)
}

/// The files of a task that wait for review: the ones somebody changed.
fn changed(manager: &Manager, task_id: &str) -> Vec<String> {
    manager.changed_files(task_id).unwrap().into_iter().map(|file| file.path).collect()
}

/// A task of the practice agent in a git project, with its first turn over.
async fn task_in(sandbox: &Sandbox, manager: &Arc<Manager>, agent: &str) -> (String, String) {
    let project_dir = git_project(sandbox);
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, agent, "What does the limiter do?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (task.row.id, task.row.cwd)
}

#[tokio::test]
async fn a_task_has_more_chats_each_with_its_own_agent_and_history_at_the_same_time() {
    let sandbox = Sandbox::new("chats");
    let manager = sandbox.manager();
    let (task_id, _) = task_in(&sandbox, &manager, "mock").await;
    let main_before = manager.history(&task_id).unwrap().len();

    // A new chat has the task's agent, a name by its number, no agent running, and only reads.
    let mut windows = manager.subscribe();
    let second = manager.add_chat(&task_id, None).unwrap();
    assert_eq!((second.row.title.as_str(), second.row.agent_id.as_str()), ("Chat 2", "mock"));
    assert_eq!((second.state, second.row.writes), (TaskState::Asleep, false));
    assert!(second.config.is_none(), "no agent runs before the first message");
    let told = loop {
        let message = windows.recv().await.unwrap();
        if message["event"] == "chat.added" {
            break message["data"].clone();
        }
    };
    assert_eq!((told["id"].as_str(), told["taskId"].as_str()), (Some(second.row.id.as_str()), Some(task_id.as_str())));
    // Another one can have another agent.
    let third = manager.add_chat(&task_id, Some("mock-load")).unwrap();
    assert_eq!((third.row.title.as_str(), third.row.agent_id.as_str()), ("Chat 3", "mock-load"));

    // The second chat is in the middle of a turn: its agent asked something and waits for the answer.
    manager.set_chat_writes(&second.row.id, true).await.unwrap();
    let mut second_events = manager.subscribe();
    manager.prompt_chat(&second.row.id, "Change the limit\nand say why".into(), vec![], vec![]).await.unwrap();
    until_chat(&mut second_events, &second.row.id, |e| is(e, "permission_request")).await;

    // Meanwhile the main chat and the third chat each have a whole turn of their own.
    let mut main_events = manager.subscribe();
    let mut third_events = manager.subscribe();
    let (a, b) = tokio::join!(
        manager.prompt(&task_id, "And who calls it?".into()),
        manager.prompt_chat(&third.row.id, "Where is the limit set?".into(), vec![], vec![]),
    );
    a.unwrap();
    b.unwrap();
    let in_main = until(&mut main_events, &task_id, |e| state_is(e, "idle")).await;
    let in_third = until_chat(&mut third_events, &third.row.id, |e| state_is(e, "idle")).await;
    assert_eq!(answer_text(&in_main), PLAIN_ANSWER);
    assert_eq!(answer_text(&in_third), PLAIN_ANSWER);
    assert!(in_third.iter().all(|e| e["taskId"] == task_id.as_str() && e["chatId"] == third.row.id.as_str()));
    // A first start is not a start "again", and the agent is the chat's own.
    let started = in_third.iter().find(|e| is(e, "agent_started")).unwrap();
    assert_eq!((started["agentId"].as_str(), started["resumed"].as_bool()), (Some("mock-load"), Some(false)));
    // The second chat still waits: nothing that happened beside it answered its question or ended its turn.
    assert_eq!(manager.chat(&second.row.id).unwrap().state, TaskState::WaitingPermission);
    assert_eq!(manager.task(&task_id).unwrap().state, TaskState::Idle);
    // Stopping its turn stops that turn alone.
    manager.cancel_chat(&second.row.id).unwrap();
    let in_second = until_chat(&mut second_events, &second.row.id, |e| state_is(e, "idle")).await;
    assert_eq!(in_second.iter().find(|e| is(e, "turn_end")).unwrap()["stopReason"], "cancelled");

    // Each has its own history, numbered from zero; the main one holds nothing of the others.
    let history = |id: &str| manager.chat_history(id).unwrap();
    let texts = |events: &[Value]| -> Vec<String> {
        events.iter().filter(|e| is(e, "user_message")).map(|e| e["text"].as_str().unwrap().to_string()).collect()
    };
    assert_eq!(texts(&history(&second.row.id)), ["Change the limit\nand say why"]);
    assert_eq!(texts(&history(&third.row.id)), ["Where is the limit set?"]);
    assert_eq!(history(&third.row.id)[0]["seq"], 0);
    let main = manager.history(&task_id).unwrap();
    assert_eq!(texts(&main), ["What does the limiter do?", "And who calls it?"]);
    assert!(main.len() > main_before && main.iter().all(|e| e.get("chatId").is_none()));

    // A chat is called after its first message, and the running agent offers its settings.
    let chats = manager.chats(Some(&task_id)).unwrap();
    let titles: Vec<&str> = chats.iter().map(|chat| chat.row.title.as_str()).collect();
    assert_eq!(titles, ["Change the limit", "Where is the limit set?"]);
    assert_eq!(mode_of(&chats[0]).as_deref(), Some("ask"));
    assert_eq!(manager.chats(None).unwrap().len(), 2, "all chats of all open tasks can be asked for at once");

    // The model can be picked for a chat alone; the main chat's stays.
    let config = manager.set_chat_option(&second.row.id, "model", "practice-fast").await.unwrap();
    assert_eq!(config["options"][1]["currentValue"], "practice-fast");
    assert_eq!(manager.task(&task_id).unwrap().config.unwrap()["options"][1]["currentValue"], "practice");
    manager.stop_all().await;
}

#[tokio::test]
async fn a_chat_only_reads_until_the_user_lets_it_change_files() {
    let sandbox = Sandbox::new("chat-reads");
    let manager = sandbox.manager();
    let (task_id, cwd) = task_in(&sandbox, &manager, "mock").await;
    let file = Path::new(&cwd).join(DEMO_FILE);
    let before = std::fs::read_to_string(&file).unwrap();
    let chat = manager.add_chat(&task_id, None).unwrap().row.id;
    let mut events = manager.subscribe();

    // Asked to edit, the agent asks; the editor says no by itself, and the user is not asked.
    manager.prompt_chat(&chat, "Change the limit".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    assert!(!seen.iter().any(|e| is(e, "permission_request")), "nothing is asked of the user");
    assert!(!seen.iter().any(|e| state_is(e, "waiting_permission")));
    assert_eq!(said_by_editor(&seen), [format!("This chat only reads, so the editor refused: Edit {DEMO_FILE}.")]);
    assert_eq!(answer_text(&seen), "I left the file as it was, because the edit was not allowed.");
    assert_eq!(std::fs::read_to_string(&file).unwrap(), before, "the file is as it was");
    // The agent was told where it is and that it only reads, in front of the message.
    let told = thought(&seen);
    assert!(told.contains("Note from the editor: this is a chat beside the main conversation"), "{told}");
    assert!(told.contains("“What does the limiter do?”") && told.contains("In this chat you only read"), "{told}");
    assert!(told.ends_with("Change the limit"), "{told}");
    // While it only reads, its mode is not the user's to change.
    let refused = manager.set_chat_option(&chat, "mode", "auto").await.unwrap_err().to_string();
    assert!(refused.contains("This chat only reads"), "{refused}");
    assert!(changed(&manager, &task_id).is_empty(), "a chat that only read left nothing to review in the task");

    // The switch: said in the chat, told to every window, and to the agent with the next message.
    let mut windows = manager.subscribe();
    let let_write = manager.set_chat_writes(&chat, true).await.unwrap();
    assert!(let_write.row.writes);
    let told = loop {
        let message = windows.recv().await.unwrap();
        if message["event"] == "chat.updated" {
            break message["data"].clone();
        }
    };
    assert_eq!((told["id"].as_str(), told["writes"].as_bool()), (Some(chat.as_str()), Some(true)));
    manager.prompt_chat(&chat, "Change the limit".into(), vec![], vec![]).await.unwrap();
    let asked = until_chat(&mut events, &chat, |e| is(e, "permission_request")).await;
    assert!(said_by_editor(&asked)[0].contains("can overwrite each other’s work"), "{asked:#?}");
    assert!(thought(&asked).contains("The user lets you change files in this chat"));
    assert_eq!(manager.chat(&chat).unwrap().state, TaskState::WaitingPermission);
    let request = asked.last().unwrap()["requestId"].as_str().unwrap().to_string();
    manager.answer_chat_permission(&chat, &request, Some("allow-once".into())).unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    assert!(answer_text(&seen).starts_with("Done."), "{}", answer_text(&seen));
    assert!(std::fs::read_to_string(&file).unwrap().contains("limit: limits.login,"));
    // What it changed is an agent's, in the task's own marks.
    assert_eq!(changed(&manager, &task_id), [DEMO_FILE]);

    // Now its mode is the user's to pick. Back to reading, the editor puts the asking mode back.
    manager.set_chat_option(&chat, "mode", "auto").await.unwrap();
    assert_eq!(mode_of(&manager.chat(&chat).unwrap()).as_deref(), Some("auto"));
    let reads = manager.set_chat_writes(&chat, false).await.unwrap();
    assert_eq!((reads.row.writes, mode_of(&reads).as_deref()), (false, Some("ask")));
    manager.prompt_chat(&chat, "Change the README.md".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    assert!(said_by_editor(&seen).iter().any(|text| text.ends_with("refused: Edit README.md.")), "{seen:#?}");
    assert!(thought(&seen).contains("In this chat you only read"), "it is told again when it changes");
    assert_eq!(std::fs::read_to_string(Path::new(&cwd).join("README.md")).unwrap(), "# Shop\n");
    manager.stop_all().await;
}

#[tokio::test]
async fn an_agent_that_writes_without_asking_in_a_chat_that_only_reads_is_stopped() {
    let sandbox = Sandbox::new("chat-unasked");
    // A practice agent that was set up to edit without asking, beside the usual one.
    let mut eager = registry().get("mock").unwrap().clone();
    eager.id = "mock-eager".into();
    eager.name = "Eager practice agent".into();
    // It pauses between its pieces, so that a turn which is stopped is stopped before it is over.
    eager.env = vec![("AE_MOCK_DELAY_MS".into(), "40".into()), ("AE_MOCK_MODE".into(), "auto".into())];
    let agents = Registry::with(vec![registry().get("mock").unwrap().clone(), eager]);
    let store = Store::open(&sandbox.data().join("test.db")).unwrap();
    let manager = Manager::with_hosts(agents, store, sandbox.data(), no_services());
    let (task_id, cwd) = task_in(&sandbox, &manager, "mock").await;
    let chat = manager.add_chat(&task_id, Some("mock-eager")).unwrap().row.id;
    let mut events = manager.subscribe();

    manager.prompt_chat(&chat, "Change the limit and explain it at length".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    // The agent offers no mode that only reads, so it stayed in the one it opened in, and wrote.
    assert_eq!(mode_of(&manager.chat(&chat).unwrap()).as_deref(), Some("auto"));
    assert!(std::fs::read_to_string(Path::new(&cwd).join(DEMO_FILE)).unwrap().contains("limit: limits.login,"));
    // The chat says so plainly, and the turn was stopped.
    let said = seen.iter().find(|e| is(e, "tracker")).expect("the editor says what happened");
    assert_eq!(
        said["text"],
        format!(
            "This chat only reads, but Eager practice agent changed {DEMO_FILE} without asking. The editor could not prevent that, so it stopped the turn. Look at the file before you go on."
        )
    );
    assert_eq!(said["failed"], true);
    assert_eq!(seen.iter().find(|e| is(e, "turn_end")).unwrap()["stopReason"], "cancelled");
    // The change is marked as an agent's in the task, where the user reviews it.
    assert_eq!(changed(&manager, &task_id), [DEMO_FILE]);
    manager.stop_all().await;
}

#[tokio::test]
async fn chats_survive_a_restart_of_the_core_and_their_agents_are_told_what_was_said() {
    let sandbox = Sandbox::new("chat-restart");
    let (task_id, chat) = {
        let manager = sandbox.manager();
        let (task_id, _) = task_in(&sandbox, &manager, "mock").await;
        let chat = manager.add_chat(&task_id, None).unwrap().row.id;
        let mut events = manager.subscribe();
        manager.prompt_chat(&chat, "Explain the window".into(), vec![], vec![]).await.unwrap();
        until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
        manager.set_chat_writes(&chat, true).await.unwrap();
        // The core is closed the polite way: the chat says why its agent stopped.
        manager.stop_all().await;
        until_chat(&mut events, &chat, |e| state_is(e, "asleep")).await;
        (task_id, chat)
    };

    let manager = sandbox.manager();
    manager.recover().unwrap();
    let chats = manager.chats(Some(&task_id)).unwrap();
    assert_eq!(chats.len(), 1);
    assert_eq!(
        (chats[0].row.title.as_str(), chats[0].state, chats[0].row.writes),
        ("Explain the window", TaskState::Asleep, true)
    );
    let history = manager.chat_history(&chat).unwrap();
    assert_eq!(answer_text(&history), PLAIN_ANSWER);
    assert!(
        said_by_editor(&history).iter().any(|text| text.starts_with("The editor was closed, so this chat’s agent"))
    );
    let events_before = history.len();

    // The next message starts a new agent, which is told the chat and nothing of the main one.
    let mut events = manager.subscribe();
    manager.prompt_chat(&chat, "And the limit?".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    assert_eq!(seen.iter().find(|e| is(e, "agent_started")).unwrap()["resumed"], true);
    let told = thought(&seen);
    assert!(told.contains("This chat continues an earlier conversation. What was said before:"), "{told}");
    assert!(told.contains("User: Explain the window") && told.contains(&format!("Agent: {PLAIN_ANSWER}")), "{told}");
    assert!(!told.contains("User: What does the limiter do?"), "the main chat is not told to it: {told}");
    assert!(told.ends_with("Now the user says:\n\nAnd the limit?"), "{told}");
    assert_eq!(seen[0]["seq"].as_u64(), Some(events_before as u64), "the numbering goes on where it stopped");
    // The main chat was not woken by that, and nothing was added to it.
    assert_eq!(manager.task(&task_id).unwrap().state, TaskState::Asleep);
    manager.stop_all().await;
}

#[tokio::test]
async fn a_core_that_stopped_without_warning_leaves_the_chats_question_closed_and_the_chat_asleep() {
    let sandbox = Sandbox::new("chat-killed");
    let first = sandbox.manager();
    let (task_id, _) = task_in(&sandbox, &first, "mock").await;
    let chat = first.add_chat(&task_id, None).unwrap().row.id;
    first.set_chat_writes(&chat, true).await.unwrap();
    let mut events = first.subscribe();
    first.prompt_chat(&chat, "Change the limit".into(), vec![], vec![]).await.unwrap();
    let asked = until_chat(&mut events, &chat, |e| is(e, "permission_request")).await;
    let request = asked.last().unwrap()["requestId"].as_str().unwrap().to_string();

    // A second core over the same data, as after a crash: the first never said goodbye.
    let manager = sandbox.manager();
    manager.recover().unwrap();
    let history = manager.chat_history(&chat).unwrap();
    let resolved = history.iter().find(|e| is(e, "permission_resolved")).expect("the question is closed");
    assert_eq!((resolved["requestId"].as_str(), resolved["optionId"].is_null()), (Some(request.as_str()), true));
    assert!(
        said_by_editor(&history).iter().any(|text| text.contains("stopped without warning while this chat’s agent"))
    );
    assert!(state_is(history.last().unwrap(), "asleep"));
    assert_eq!(manager.chat(&chat).unwrap().state, TaskState::Asleep);
    // Recovering twice says nothing twice.
    manager.recover().unwrap();
    assert_eq!(manager.chat_history(&chat).unwrap().len(), history.len());
    assert_eq!(manager.chats(Some(&task_id)).unwrap().len(), 1);
    first.stop_all().await;
}

#[tokio::test]
async fn closing_a_chat_stops_its_agent_and_leaves_the_main_chat_alone() {
    let sandbox = Sandbox::new("chat-close");
    let manager = sandbox.manager();
    let (task_id, _) = task_in(&sandbox, &manager, "mock").await;
    let main_before = manager.history(&task_id).unwrap();
    let chat = manager.add_chat(&task_id, None).unwrap().row.id;
    let kept = manager.add_chat(&task_id, None).unwrap().row.id;
    let mut events = manager.subscribe();
    manager.prompt_chat(&chat, "Explain the window".into(), vec![], vec![]).await.unwrap();
    until_chat(&mut events, &chat, |e| state_is(e, "running")).await;

    // Closed in the middle of a turn: the agent is stopped, the chat is gone from the task.
    let mut windows = manager.subscribe();
    manager.close_chat(&chat).await.unwrap();
    let told = loop {
        let message = windows.recv().await.unwrap();
        if message["event"] == "chat.closed" {
            break message["data"].clone();
        }
    };
    assert_eq!(told, json!({ "taskId": task_id, "chatId": chat }));
    let left: Vec<String> = manager.chats(Some(&task_id)).unwrap().into_iter().map(|chat| chat.row.id).collect();
    assert_eq!(left, std::slice::from_ref(&kept));
    assert!(manager.chat(&chat).is_err() && manager.chat_history(&chat).is_err());
    let refused = manager.prompt_chat(&chat, "Are you there?".into(), vec![], vec![]).await.unwrap_err().to_string();
    assert_eq!(refused, "No such chat");
    // What was said in it is still stored, and the next chat does not take its name.
    assert!(!sandbox.store().chat_events(&chat).unwrap().is_empty());
    assert_eq!(manager.add_chat(&task_id, None).unwrap().row.title, "Chat 4");

    // The main chat is as it was: the same events, the same agent still running.
    assert_eq!(manager.history(&task_id).unwrap(), main_before);
    assert_eq!(manager.task(&task_id).unwrap().state, TaskState::Idle);

    // Archiving the task stops the agents of its chats; the chats leave the lists with it.
    manager.prompt_chat(&kept, "Explain the window".into(), vec![], vec![]).await.unwrap();
    until_chat(&mut events, &kept, |e| state_is(e, "running")).await;
    manager.archive(&task_id).await.unwrap();
    until_chat(&mut events, &kept, |e| state_is(e, "asleep")).await;
    assert!(manager.chats(None).unwrap().is_empty());
    assert!(manager.chat(&kept).is_err(), "a chat of an archived task cannot be written to");
}

#[tokio::test]
async fn a_chat_can_be_given_to_another_agent_which_is_told_what_was_said() {
    let sandbox = Sandbox::new("chat-agent");
    let manager = sandbox.manager();
    let (task_id, _) = task_in(&sandbox, &manager, "mock").await;
    let chat = manager.add_chat(&task_id, None).unwrap().row.id;
    let mut events = manager.subscribe();
    manager.prompt_chat(&chat, "Explain the window".into(), vec![], vec![]).await.unwrap();
    until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;

    let given = manager.set_chat_agent(&chat, "mock-modes").await.unwrap();
    assert_eq!((given.row.agent_id.as_str(), given.state), ("mock-modes", TaskState::Asleep));
    assert_eq!(manager.task(&task_id).unwrap().row.agent_id, "mock", "the task's own agent stays");
    let history = manager.chat_history(&chat).unwrap();
    let switched = history.iter().find(|e| is(e, "agent_switched")).unwrap();
    assert_eq!(
        (switched["from"].as_str(), switched["to"].as_str(), switched["chat"].as_bool()),
        (Some("mock"), Some("mock-modes"), Some(true))
    );

    manager.prompt_chat(&chat, "And the limit?".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    assert!(thought(&seen).contains("User: Explain the window"), "{}", thought(&seen));
    // An agent that only knows modes is held in the asking one the same way.
    assert_eq!(mode_of(&manager.chat(&chat).unwrap()).as_deref(), Some("ask"));

    // Who cannot have a chat: an agent that is not installed, and one that runs in a terminal.
    let missing = manager.set_chat_agent(&chat, "mock-missing").await.unwrap_err().to_string();
    assert!(missing.contains("is not available"), "{missing}");
    let terminal = manager.add_chat(&task_id, Some("mock-terminal")).unwrap_err().to_string();
    assert!(terminal.contains("runs in a terminal"), "{terminal}");
    assert!(manager.add_chat("no-such-task", None).is_err());
    manager.stop_all().await;
}

#[tokio::test]
async fn a_task_worked_on_by_hand_can_have_a_chat_with_an_agent_that_is_picked_for_it() {
    let sandbox = Sandbox::new("chat-byhand");
    let manager = sandbox.manager();
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let task = manager.open_by_hand(&project.id, "Look around", ae_core::byhand::Place::Folder).await.unwrap();
    let nobody = manager.add_chat(&task.row.id, None).unwrap_err().to_string();
    assert!(nobody.contains("Nobody works on this task"), "{nobody}");

    let chat = manager.add_chat(&task.row.id, Some("mock")).unwrap().row.id;
    let mut events = manager.subscribe();
    manager.prompt_chat(&chat, "Explain the window".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    assert_eq!(answer_text(&seen), PLAIN_ANSWER);
    assert_eq!(manager.task(&task.row.id).unwrap().row.agent_id, ae_core::byhand::BY_HAND, "the task is still by hand");
    manager.stop_all().await;
}

#[tokio::test]
async fn the_tasks_own_agent_keeps_the_editors_tools_when_a_chat_starts() {
    let sandbox = Sandbox::new("chat-tools");
    let manager = sandbox.manager();
    // Nothing listens there; the address only has to be handed out.
    manager.set_mcp_base("http://127.0.0.1:9".into());
    let (task_id, _) = task_in(&sandbox, &manager, "mock").await;
    let address = manager.mcp_address_of(&task_id).expect("the task's agent was given the editor's tools");

    let chat = manager.add_chat(&task_id, None).unwrap().row.id;
    let mut events = manager.subscribe();
    manager.prompt_chat(&chat, "Leave a note".into(), vec![], vec![]).await.unwrap();
    let seen = until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    // There is one key per task, and it is still the main agent's: the chat's agent got none.
    assert_eq!(manager.mcp_address_of(&task_id).as_deref(), Some(address.as_str()));
    assert_eq!(answer_text(&seen), "The editor gave this session no tools.");
    manager.stop_all().await;
}

#[tokio::test]
async fn what_a_chat_costs_is_counted_with_its_task() {
    let sandbox = Sandbox::new("chat-usage");
    let manager = sandbox.manager();
    let (task_id, _) = task_in(&sandbox, &manager, "mock-paid").await;
    let chat = manager.add_chat(&task_id, None).unwrap().row.id;
    let mut events = manager.subscribe();
    for text in ["Explain the window", "And the limit?"] {
        manager.prompt_chat(&chat, text.into(), vec![], vec![]).await.unwrap();
        until_chat(&mut events, &chat, |e| state_is(e, "idle")).await;
    }
    // The task's own session said 0.25; the chat's own session said 0.25, then 0.50.
    let summary = manager.usage_summary(0, 0).unwrap();
    assert_eq!(summary["today"], 0.75);
    assert_eq!(
        (summary["tasks"][0]["taskId"].as_str(), summary["tasks"][0]["today"].as_f64()),
        (Some(task_id.as_str()), Some(0.75))
    );
    assert_eq!(summary["tasks"].as_array().unwrap().len(), 1, "a chat is no task of its own");
    manager.stop_all().await;
}
