//! Several chats in one task: beside the task's own conversation, more chats,
//! each with an agent of its own.
//!
//! The task's own conversation is the main chat. It is what a task always
//! was, and nothing about it is kept here: its agent, its events and its
//! settings are the task's. A chat of this module is a second conversation in
//! the same folder: its own agent process and session, its own events, its
//! own settings. Chats run at the same time as the main one and as each other.
//!
//! A chat only reads until the user says otherwise, because two agents that
//! write in one folder can overwrite each other's work and nothing here keeps
//! them apart. The editor does not carry out an agent's tool calls, so it
//! cannot make reading certain. What it does:
//!
//! - the agent is told, with the first message of each session and again
//!   when it changes, that it only reads here;
//! - its session is held in the mode that reads, when the agent offers one
//!   ("read-only", "plan"), and otherwise in the mode the session opened in;
//!   the user cannot pick another while the chat only reads;
//! - a permission the agent asks for to edit, delete or move a file, or to
//!   leave that mode, is refused at once, and the chat says so;
//! - an edit the agent reports as done without having asked is said in the
//!   chat, and the turn is stopped when the file is in the task's folder.
//!
//! What this does not catch: an agent that changes files without asking and
//! without reporting it, and a command it runs that writes. Commands are
//! asked of the user where the agent asks at all.
//!
//! What a chat takes no part in: the task's plan, team and race, checkpoints
//! and rewinding, the note about what the user changed by hand, and the
//! editor's own tools (there is one key to those per task, and it is the main
//! agent's). Its agent's processes are counted in the task's load.

use super::{Live, Manager, TaskState, is_mode, left_open, note_touched, now_ms, recap, title_from, values_of};
use crate::acp::Incoming;
use crate::agents::{AgentDef, Speaks};
use crate::marks::Author;
use crate::review;
use crate::store::{ChatRow, TaskRow};
use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use tokio::sync::mpsc;

/// A chat as the interface sees it: what is stored plus its live state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatInfo {
    #[serde(flatten)]
    pub row: ChatRow,
    pub state: TaskState,
    /// What the running agent lets the user set for this session. `None` while no agent is running.
    pub config: Option<Value>,
}

/// The running agent of one chat.
struct Side {
    live: Arc<Live>,
    task_id: String,
    chat_id: String,
    /// The agent's name, for what the editor says in the chat.
    name: String,
    /// Whether the agent may change files, as the user last said.
    writes: AtomicBool,
    /// What this session was last told about that. It is told again only when it has changed.
    told: Mutex<Option<bool>>,
    /// The mode the session opened in: the agent's own choice, and the one to go back to.
    opened_mode: Option<String>,
    /// True once the agent changed a file in a turn of a chat that only reads.
    wrote: AtomicBool,
}

/// Every chat's running agent, and the number the next event of each chat gets.
#[derive(Default)]
pub(crate) struct Chats {
    live: RwLock<HashMap<String, Arc<Side>>>,
    seqs: Mutex<HashMap<String, u64>>,
}

/// One tool call of a chat's agent, as far as the agent has said: a later word about the same
/// call often leaves out what it is and which file it names.
#[derive(Default)]
struct Call {
    kind: Option<String>,
    path: Option<String>,
    /// True when the user was asked about it.
    asked: bool,
}

/// True for the kinds of tool call that change files, and for leaving the mode a session is held in.
fn changes_files(kind: &str) -> bool {
    matches!(kind, "edit" | "delete" | "move" | "switch_mode")
}

/// The answer that says no, among the answers an agent offers to a question: "not this time"
/// before "never".
fn refusal_of(options: &Value) -> Option<String> {
    let of_kind = |kind: &str| {
        options
            .as_array()
            .into_iter()
            .flatten()
            .find(|option| option.get("kind").and_then(Value::as_str) == Some(kind))
            .and_then(|option| option.get("optionId")?.as_str().map(str::to_string))
    };
    of_kind("reject_once").or_else(|| of_kind("reject_always"))
}

/// The mode a chat that only reads is held in, among the ones its agent offers: one that says of
/// itself that it only reads, else one that only plans, else the mode the session opened in. The
/// last is the agent's own choice for a new session, and with the agents the editor knows it asks
/// before it edits. `None` when the agent offers none of these.
fn reading_mode(option: &Value, opened_with: Option<&str>) -> Option<String> {
    let plain = |text: &str| -> String {
        text.chars().filter(char::is_ascii_alphanumeric).map(|letter| letter.to_ascii_lowercase()).collect()
    };
    let offered: Vec<(String, String, String)> = option
        .get("options")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|one| {
            let value = one.get("value")?.as_str()?;
            let name = one.get("name").and_then(Value::as_str).unwrap_or_default();
            Some((value.to_string(), plain(value), plain(name)))
        })
        .collect();
    let says = |test: &dyn Fn(&str) -> bool| {
        offered.iter().find(|(_, id, name)| test(id) || test(name)).map(|(value, ..)| value.clone())
    };
    says(&|word| word.contains("readonly"))
        .or_else(|| says(&|word| word.starts_with("plan")))
        .or_else(|| opened_with.filter(|mode| offered.iter().any(|(value, ..)| value == mode)).map(str::to_string))
}

/// The setting of a session that says how much the agent may do without asking: its id and what it is set to.
fn mode_of(options: &Value) -> Option<(String, String)> {
    let option = options.as_array()?.iter().find(|option| is_mode(option))?;
    Some((option.get("id")?.as_str()?.to_string(), option.get("currentValue")?.as_str()?.to_string()))
}

/// What a chat's agent is told about where it is and what it may do there.
fn standing_note(task_title: &str, writes: bool) -> String {
    let place = format!(
        "Note from the editor: this is a chat beside the main conversation of a task in the user's editor. \
         The task is called “{task_title}”. Another agent may be at work in this folder right now."
    );
    if writes {
        format!(
            "{place} The user lets you change files in this chat. Read a file again right before you change it, \
             and change only what you were asked to."
        )
    } else {
        format!(
            "{place} In this chat you only read: do not create, change, move or delete files, and run no command \
             that changes anything. The editor refuses an edit you ask permission for. When something should be \
             changed, say what and where, and leave the change to the user."
        )
    }
}

impl Manager {
    // ----- reading chats -----

    fn side_of(&self, chat_id: &str) -> Option<Arc<Side>> {
        self.chats.live.read().unwrap().get(chat_id).cloned()
    }

    fn chat_info(&self, row: ChatRow) -> ChatInfo {
        let side = self.side_of(&row.id);
        let state = side.as_ref().map_or(TaskState::Asleep, |side| *side.live.state.lock().unwrap());
        ChatInfo { row, state, config: side.map(|side| side.live.config()) }
    }

    /// The chats of one task, or of every open task, oldest first. The task's own conversation is not among them.
    pub fn chats(&self, task_id: Option<&str>) -> Result<Vec<ChatInfo>> {
        let rows = match task_id {
            Some(task_id) => {
                self.store.task(task_id)?;
                self.store.chats(task_id)?
            }
            None => self.store.all_chats()?,
        };
        Ok(rows.into_iter().map(|row| self.chat_info(row)).collect())
    }

    pub fn chat(&self, chat_id: &str) -> Result<ChatInfo> {
        Ok(self.chat_info(self.store.chat(chat_id)?))
    }

    /// Every event of a chat so far, oldest first.
    pub fn chat_history(&self, chat_id: &str) -> Result<Vec<Value>> {
        self.store.chat(chat_id)?;
        self.store.chat_events(chat_id)
    }

    /// The processes the agents of a task's chats run as, for counting what the task takes of the computer.
    pub(crate) fn chat_pids(&self, task_id: &str) -> Vec<u32> {
        let live = self.chats.live.read().unwrap();
        live.values().filter(|side| side.task_id == task_id).filter_map(|side| side.live.conn.pid()).collect()
    }

    fn name_of_agent(&self, agent_id: &str) -> String {
        self.registry().get(agent_id).map_or_else(|| agent_id.to_string(), |agent| agent.name.clone())
    }

    /// An agent that can have a chat: one that is installed and that the editor talks to directly.
    fn chat_agent(&self, agent_id: &str) -> Result<AgentDef> {
        if agent_id == crate::byhand::BY_HAND {
            bail!("Nobody works on this task, so there is no agent to give the chat. Pick one for it.");
        }
        let agent = self.agent(agent_id)?;
        if agent.speaks == Speaks::Terminal {
            bail!(
                "{} runs in a terminal, and that terminal is the task's own conversation. Pick an agent the editor talks to directly.",
                agent.name
            );
        }
        Ok(agent)
    }

    // ----- events -----

    /// Stores an event of a chat and sends it to every connected interface.
    fn emit_chat(&self, task_id: &str, chat_id: &str, mut event: Value) {
        // The computer is kept awake for an agent that works in a chat as for any other.
        if event["type"] == "state" {
            self.agent_works(chat_id, event["state"] == "running");
        }
        // Held until the event is sent, so that events go out in the order of their numbers (see `emit`).
        let mut seqs = self.chats.seqs.lock().unwrap();
        let seq = match seqs.get(chat_id) {
            Some(n) => *n,
            None => self.store.next_chat_seq(chat_id).unwrap_or(0),
        };
        seqs.insert(chat_id.to_string(), seq + 1);
        let at = now_ms();
        event["taskId"] = json!(task_id);
        event["chatId"] = json!(chat_id);
        event["seq"] = json!(seq);
        event["at"] = json!(at);
        if let Err(error) = self.store.insert_chat_event(chat_id, seq, at, &event) {
            tracing::error!("Could not store an event of chat {chat_id}: {error:#}");
        }
        self.broadcast("chat.event", event);
    }

    fn emit_side(&self, side: &Side, event: Value) {
        self.emit_chat(&side.task_id, &side.chat_id, event);
    }

    fn set_side_state(&self, side: &Side, state: TaskState) {
        {
            let mut current = side.live.state.lock().unwrap();
            if *current == state {
                return;
            }
            *current = state;
        }
        self.emit_side(side, json!({ "type": "state", "state": state }));
    }

    fn tell_config(&self, side: &Side) {
        self.broadcast(
            "chat.config",
            json!({ "taskId": side.task_id, "chatId": side.chat_id, "config": side.live.config() }),
        );
    }

    // ----- adding and closing -----

    /// Adds a chat to a task. No agent is started yet: the first message starts it. Without an
    /// agent named, the chat gets the task's.
    pub fn add_chat(&self, task_id: &str, agent_id: Option<&str>) -> Result<ChatInfo> {
        let task = self.store.task(task_id)?;
        if self.race_ref(task_id).is_some() {
            bail!("An entrant of a race works alone. Pick a result first; the task can have more chats then.");
        }
        let agent = self.chat_agent(agent_id.unwrap_or(&task.agent_id))?;
        // The main chat is the first, so the first chat added is the second.
        let number = self.store.chats_made(task_id)? + 2;
        let row = ChatRow {
            id: uuid::Uuid::new_v4().to_string(),
            task_id: task.id,
            title: format!("Chat {number}"),
            named: false,
            agent_id: agent.id,
            agent_session: None,
            writes: false,
            created_at: now_ms(),
        };
        self.store.insert_chat(&row)?;
        let info = self.chat_info(row);
        self.broadcast("chat.added", json!(info));
        Ok(info)
    }

    /// Closes a chat: its agent is stopped and the chat leaves its task. What was said stays stored.
    pub async fn close_chat(&self, chat_id: &str) -> Result<()> {
        let chat = self.store.chat(chat_id)?;
        self.stop_chat_and_wait(chat_id).await?;
        self.store.close_chat(chat_id, now_ms())?;
        self.chats.seqs.lock().unwrap().remove(chat_id);
        self.broadcast("chat.closed", json!({ "taskId": chat.task_id, "chatId": chat_id }));
        Ok(())
    }

    /// Stops the agent of a chat and waits until everything its end leaves in the chat is written.
    async fn stop_chat_and_wait(&self, chat_id: &str) -> Result<()> {
        if let Some(side) = self.side_of(chat_id) {
            side.live.conn.kill().await;
        }
        for _ in 0..200 {
            if self.side_of(chat_id).is_none() {
                return Ok(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        bail!("The agent did not stop in time")
    }

    /// Stops the agents of a task's chats. For a task that is archived.
    pub(super) async fn stop_chats_of(&self, task_id: &str) {
        let sides: Vec<Arc<Side>> =
            self.chats.live.read().unwrap().values().filter(|side| side.task_id == task_id).cloned().collect();
        for side in sides {
            side.live.conn.kill().await;
        }
    }

    /// Stops every chat's agent. Called when the core shuts down.
    pub(super) async fn stop_all_chats(&self) {
        let sides: Vec<Arc<Side>> = self.chats.live.read().unwrap().values().cloned().collect();
        for side in &sides {
            self.emit_side(
                side,
                json!({
                    "type": "tracker",
                    "text": "The editor was closed, so this chat’s agent was stopped. Nothing said so far is lost: your next message starts it again."
                }),
            );
        }
        for side in sides {
            side.live.conn.kill().await;
        }
    }

    /// Puts the stored chats right after the core was stopped without warning: see `recover`.
    pub(super) fn recover_chats(&self) -> Result<()> {
        for chat in self.store.all_chats()? {
            let (open, was_awake) = left_open(&self.store.chat_events(&chat.id)?);
            for request_id in open {
                self.emit_chat(
                    &chat.task_id,
                    &chat.id,
                    json!({ "type": "permission_resolved", "requestId": request_id, "optionId": Value::Null }),
                );
            }
            if was_awake {
                self.emit_chat(
                    &chat.task_id,
                    &chat.id,
                    json!({
                        "type": "tracker",
                        "text": "The editor stopped without warning while this chat’s agent was running. Nothing said so far is lost: your next message starts the agent again."
                    }),
                );
                self.emit_chat(&chat.task_id, &chat.id, json!({ "type": "state", "state": TaskState::Asleep }));
            }
        }
        Ok(())
    }

    // ----- starting agents -----

    /// Starts a fresh agent for a chat.
    async fn wake_chat(self: &Arc<Self>, chat: &ChatRow, task: &TaskRow) -> Result<(Arc<Side>, bool)> {
        let agent = self.chat_agent(&chat.agent_id)?;
        let (live, incoming, init, loaded) =
            self.start_agent(&agent, Path::new(&task.cwd), chat.agent_session.as_deref(), None, &task.id).await?;
        if chat.agent_session.as_deref() != Some(live.acp_session_id.as_str()) {
            self.store.set_chat_session(&chat.id, Some(&live.acp_session_id))?;
        }
        let opened_mode = mode_of(&live.options.lock().unwrap()).map(|(_, current)| current);
        // The chat's own choices, then the ones made for this agent elsewhere. A chat's mode is
        // never among them: it is not kept (see `set_chat_option`).
        self.apply_remembered(&live, &agent.id, &chat.id).await;
        let side = Arc::new(Side {
            live: live.clone(),
            task_id: task.id.clone(),
            chat_id: chat.id.clone(),
            name: agent.name.clone(),
            writes: AtomicBool::new(chat.writes),
            told: Mutex::new(None),
            opened_mode,
            wrote: AtomicBool::new(false),
        });
        self.settle_mode(&side).await;
        self.emit_side(
            &side,
            json!({
                "type": "agent_started",
                "agentId": agent.id,
                // A chat is named by its first message, so one with a name has had an agent before.
                "resumed": chat.named,
                "loaded": loaded,
                "agentInfo": init.get("agentInfo").cloned().unwrap_or(Value::Null),
                "toolServers": init.get("toolServers").cloned().unwrap_or(Value::Null)
            }),
        );
        self.chats.live.write().unwrap().insert(chat.id.clone(), side.clone());
        // As with a task's agent: its answers are read in line with its other messages.
        live.conn.answers_in_order();
        let manager = self.clone();
        let pumped = side.clone();
        tokio::spawn(async move { manager.pump_chat(pumped, incoming).await });
        self.tell_config(&side);
        Ok((side, loaded))
    }

    /// Puts a session in the mode that fits what its chat may do. A chat that only reads is held
    /// in the mode that reads. One that may change files is left where it is, unless it is still
    /// in a mode that only reads or plans: then it goes back to the mode the session opened in,
    /// or the switch would have done nothing.
    async fn settle_mode(&self, side: &Side) {
        let writes = side.writes.load(Ordering::SeqCst);
        let wanted = {
            let options = side.live.options.lock().unwrap();
            let Some(option) = options.as_array().and_then(|all| all.iter().find(|option| is_mode(option))) else {
                return;
            };
            let Some((id, current)) = mode_of(&options) else { return };
            let opened = side.opened_mode.as_deref();
            let reading = reading_mode(option, opened);
            let wanted = if !writes {
                reading
            } else if reading.as_deref() == Some(current.as_str()) {
                opened.filter(|mode| values_of(option).iter().any(|value| value == mode)).map(str::to_string)
            } else {
                None
            };
            wanted.filter(|mode| *mode != current).map(|mode| (id, mode))
        };
        if let Some((option_id, mode)) = wanted
            && let Err(error) = self.send_option(&side.live, &option_id, &mode).await
        {
            tracing::debug!("Could not put chat {} in the mode {mode}: {}", side.chat_id, error.message);
        }
    }

    /// The agent a message goes to: the one that runs, or a fresh one. The second value says
    /// whether it has to be told what was said before. See `agent_for_message`.
    async fn chat_agent_for_message(self: &Arc<Self>, chat: &ChatRow, task: &TaskRow) -> Result<(Arc<Side>, bool)> {
        if let Some(side) = self.side_of(&chat.id) {
            if !side.live.conn.has_ended() {
                return Ok((side, false));
            }
            // What it left is still being written. Its end is waited for, never for long.
            for _ in 0..200 {
                if !self.side_of(&chat.id).is_some_and(|current| Arc::ptr_eq(&current, &side)) {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
        }
        let (side, loaded) = self.wake_chat(chat, task).await?;
        Ok((side, !loaded))
    }

    /// Turns what a chat's agent sends into events of the chat until the agent ends.
    async fn pump_chat(self: Arc<Self>, side: Arc<Side>, mut incoming: mpsc::UnboundedReceiver<Incoming>) {
        let live = &side.live;
        let mut calls: HashMap<String, Call> = HashMap::new();
        while let Some(message) = incoming.recv().await {
            match message {
                Incoming::Notification { method, params } if method == "session/update" => {
                    let update = params.get("update").cloned().unwrap_or(Value::Null);
                    if live.note_config(&update) {
                        self.tell_config(&side);
                        continue;
                    }
                    let finished_call = note_touched(live, &update);
                    let unasked = note_call(&mut calls, &update, side.writes.load(Ordering::SeqCst));
                    let event = live.event_of(update);
                    self.emit_side(&side, event);
                    if let Some(path) = unasked {
                        self.unasked_write(&side, path.as_deref());
                    } else if finished_call && side.writes.load(Ordering::SeqCst) {
                        // The agent just changed something: mark its lines right away.
                        self.look_at_touched(&side.task_id, live).await;
                    }
                }
                Incoming::Notification { .. } => {}
                Incoming::Request { id, method, params } if method == "session/request_permission" => {
                    let asked = params.get("toolCall").cloned().unwrap_or(Value::Null);
                    let call_id = asked.get("toolCallId").and_then(Value::as_str).unwrap_or_default().to_string();
                    let call = calls.entry(call_id).or_default();
                    if let Some(kind) = asked.get("kind").and_then(Value::as_str) {
                        call.kind = Some(kind.to_string());
                    }
                    if !side.writes.load(Ordering::SeqCst) && call.kind.as_deref().is_some_and(changes_files) {
                        self.refuse(&side, &id, &asked, params.get("options").unwrap_or(&Value::Null));
                        continue;
                    }
                    call.asked = true;
                    let request_id = uuid::Uuid::new_v4().to_string();
                    live.permissions.lock().unwrap().insert(request_id.clone(), id);
                    self.set_side_state(&side, TaskState::WaitingPermission);
                    self.emit_side(
                        &side,
                        json!({
                            "type": "permission_request",
                            "requestId": request_id,
                            "toolCall": asked,
                            "options": params.get("options").cloned().unwrap_or(json!([]))
                        }),
                    );
                }
                Incoming::Request { id, method, .. } => {
                    live.conn.respond_error(&id, -32601, &format!("Not supported: {method}"));
                }
                Incoming::Answer { id, outcome } => live.conn.settle(id, outcome),
                Incoming::Stderr(text) => tracing::debug!("agent of chat {}: {text}", side.chat_id),
                Incoming::Closed => break,
            }
        }

        // The agent is gone. That is said only if it is still the chat's current agent.
        let is_current =
            || self.chats.live.read().unwrap().get(&side.chat_id).is_some_and(|current| Arc::ptr_eq(current, &side));
        if !is_current() {
            return;
        }
        let open: Vec<String> = live.permissions.lock().unwrap().drain().map(|(id, _)| id).collect();
        for request_id in open {
            self.emit_side(
                &side,
                json!({ "type": "permission_resolved", "requestId": request_id, "optionId": Value::Null }),
            );
        }
        *live.state.lock().unwrap() = TaskState::Asleep;
        self.emit_side(&side, json!({ "type": "state", "state": TaskState::Asleep }));
        // Off the record last, with all of the above said: whoever waits for that starts the next agent then.
        let mut all = self.chats.live.write().unwrap();
        if all.get(&side.chat_id).is_some_and(|current| Arc::ptr_eq(current, &side)) {
            all.remove(&side.chat_id);
        }
    }

    /// Says no to a question of an agent in a chat that only reads, and says so in the chat.
    fn refuse(&self, side: &Side, rpc_id: &Value, asked: &Value, options: &Value) {
        let outcome = match refusal_of(options) {
            Some(option) => json!({ "outcome": "selected", "optionId": option }),
            // An agent that offers no way to say no is told that its question was called off.
            None => json!({ "outcome": "cancelled" }),
        };
        side.live.conn.respond(rpc_id, json!({ "outcome": outcome }));
        // Agents name files by their full path; inside a task the path from its folder reads better.
        let folder = format!("{}/", side.live.cwd.to_string_lossy());
        let what = asked.get("title").and_then(Value::as_str).unwrap_or_default().replace(&folder, "");
        let what = if what.trim().is_empty() { "a change to a file".to_string() } else { what };
        self.emit_side(
            side,
            json!({ "type": "tracker", "text": format!("This chat only reads, so the editor refused: {what}.") }),
        );
    }

    /// An agent changed a file in a chat that only reads, without asking. Nothing can take that
    /// back; the chat says what happened, and the turn is stopped before more of the task's
    /// folder is changed. A file outside the folder cannot collide with anybody's work here, so
    /// the turn goes on.
    fn unasked_write(&self, side: &Side, path: Option<&str>) {
        side.wrote.store(true, Ordering::SeqCst);
        let name = &side.name;
        let inside = path.and_then(|path| review::relative_to(&side.live.cwd, path));
        let text = match (path, &inside) {
            (Some(_), Some(file)) => format!(
                "This chat only reads, but {name} changed {file} without asking. The editor could not prevent that, so it stopped the turn. Look at the file before you go on."
            ),
            (Some(path), None) => format!(
                "This chat only reads, but {name} wrote to {path}, outside the task’s folder, without asking. The editor could not prevent that."
            ),
            (None, _) => format!(
                "This chat only reads, but {name} said it changed a file without asking. The editor could not prevent that, so it stopped the turn. Look at the task’s changes before you go on."
            ),
        };
        self.emit_side(side, json!({ "type": "tracker", "text": text, "failed": true }));
        if path.is_none() || inside.is_some() {
            self.cancel_side(side);
        }
    }

    // ----- talking to the agent -----

    /// Sends a message to a chat's agent, with everything that goes with it. Returns once the
    /// agent has it; the answer arrives as events of the chat.
    pub async fn prompt_chat(
        self: &Arc<Self>,
        chat_id: &str,
        text: String,
        mut pictures: Vec<crate::pictures::Picture>,
        attached: Vec<crate::attached::Attached>,
    ) -> Result<()> {
        // A file that is a picture goes the way pictures go, whichever list it came in.
        let (more, attached) = crate::attached::Attached::pictures_out_of(attached);
        pictures.extend(more);
        if text.trim().is_empty() && pictures.is_empty() && attached.is_empty() {
            bail!("The message is empty");
        }
        let chat = self.store.chat(chat_id)?;
        let task = self.store.task(&chat.task_id)?;
        let name = self.name_of_agent(&chat.agent_id);
        let (side, needs_recap) = self.chat_agent_for_message(&chat, &task).await?;
        let live = side.live.clone();
        // Starting an agent takes a while. The task may have been archived meanwhile: its chats'
        // agents were stopped then, and this one was not there yet to be stopped.
        if self.store.chat(chat_id).is_err() {
            live.conn.kill().await;
            bail!("No such chat");
        }
        if *live.state.lock().unwrap() != TaskState::Idle {
            bail!("The agent is still working. Wait for it or stop the turn.");
        }
        if !pictures.is_empty() && !live.takes_images {
            bail!("{name} does not take pictures. Say it in words, or give the chat to an agent that does.");
        }
        // Everything is checked before anything is kept: a message that is refused leaves nothing behind.
        // What goes with a message is kept with the task's own, and leaves with the task.
        let takes = crate::attached::Takes { audio: live.takes_audio, embedded: live.takes_embedded, typed: false };
        let mut ready = self.take_attached(&task, attached, takes, &name).await?;
        let pictures = self.keep_pictures(&task.id, &pictures)?;
        self.keep_attached(&task.id, &mut ready)?;
        let along = crate::attached::along(&ready, takes);
        live.touched.lock().unwrap().clear();
        side.wrote.store(false, Ordering::SeqCst);

        // As in the main chat: a command of the agent's own goes first and alone.
        let command = live.begins_with_command(&text);
        let said = if command { along.words.clone() } else { crate::attached::joined(&along.words, &text) };
        // A fresh agent knows nothing of the chat: tell it what was said before.
        let mut sent = if needs_recap {
            match recap(&self.store.chat_events(chat_id)?) {
                Some(before) if command => crate::attached::joined(
                    &format!("This chat continues an earlier conversation. What was said before:\n\n{before}"),
                    &said,
                ),
                Some(before) => format!(
                    "This chat continues an earlier conversation. What was said before:\n\n{before}\n\nNow the user says:\n\n{said}"
                ),
                None => said,
            }
        } else {
            said
        };
        // Where the agent is and what it may do there: told once to each session, and again when it changes.
        let writes = side.writes.load(Ordering::SeqCst);
        {
            let mut told = side.told.lock().unwrap();
            if *told != Some(writes) {
                sent = crate::attached::joined(&standing_note(&task.title, writes), &sent);
                *told = Some(writes);
            }
        }
        // The project's rules and the limit on the load hold for every agent that works in the project.
        let standing: Vec<String> = [self.rules_note(&task.project_id, &chat.agent_id), self.load_note_for_agent()]
            .into_iter()
            .flatten()
            .collect();
        let rules = (!standing.is_empty()).then(|| standing.join("\n\n"));
        {
            let mut told = live.rules_told.lock().unwrap();
            if *told != rules {
                if let Some(note) = &rules {
                    sent = crate::attached::joined(note, &sent);
                }
                *told = rules;
            }
        }

        // A chat is called after the first thing said in it.
        if !chat.named {
            let title = title_from(&text);
            if !title.is_empty() {
                self.store.name_chat(chat_id, &title)?;
                self.broadcast("chat.updated", json!(self.chat(chat_id)?));
            }
        }
        let mut shown = json!({ "type": "user_message", "text": text, "edited": [] });
        if !pictures.is_empty() {
            shown["images"] = pictures.iter().map(crate::pictures::Kept::named).collect();
        }
        if !along.named.is_empty() {
            shown["attached"] = json!(along.named);
        }
        self.emit_side(&side, shown);
        let mut blocks = Vec::new();
        if command {
            blocks.push(json!({ "type": "text", "text": text }));
        }
        if !sent.trim().is_empty() {
            blocks.push(json!({ "type": "text", "text": sent }));
        }
        blocks.extend(pictures.iter().map(crate::pictures::Kept::block));
        blocks.extend(along.blocks);
        self.set_side_state(&side, TaskState::Running);

        let manager = self.clone();
        tokio::spawn(async move {
            let live = &side.live;
            let result = live
                .conn
                .request("session/prompt", json!({ "sessionId": live.acp_session_id, "prompt": blocks }))
                .await;
            match result {
                Ok(answer) => {
                    let stop = answer.get("stopReason").cloned().unwrap_or(Value::Null);
                    manager.emit_side(&side, json!({ "type": "turn_end", "stopReason": stop }));
                }
                Err(error) => {
                    manager.emit_side(&side, json!({ "type": "error", "message": error.message, "code": error.code }));
                }
            }
            // What a chat changed is an agent's doing, like any agent's. A chat that only read
            // has changed nothing, and what others changed meanwhile is not looked at for it.
            if side.writes.load(Ordering::SeqCst) || side.wrote.load(Ordering::SeqCst) {
                let touched: Vec<String> = live.touched.lock().unwrap().iter().cloned().collect();
                manager.sweep_in_background(&side.task_id, Author::Agent, touched).await;
            }
            if *live.state.lock().unwrap() != TaskState::Asleep {
                manager.set_side_state(&side, TaskState::Idle);
            }
        });
        Ok(())
    }

    fn running_side(&self, chat_id: &str) -> Result<Arc<Side>> {
        self.store.chat(chat_id)?;
        self.side_of(chat_id).ok_or_else(|| anyhow!("The agent of this chat is not running"))
    }

    /// Answers a permission request of a chat's agent. `option_id` of `None` means "cancelled".
    pub fn answer_chat_permission(&self, chat_id: &str, request_id: &str, option_id: Option<String>) -> Result<()> {
        let side = self.running_side(chat_id)?;
        let live = &side.live;
        let rpc_id = live
            .permissions
            .lock()
            .unwrap()
            .remove(request_id)
            .ok_or_else(|| anyhow!("This question was already answered"))?;
        let outcome = match &option_id {
            Some(option) => json!({ "outcome": "selected", "optionId": option }),
            None => json!({ "outcome": "cancelled" }),
        };
        live.conn.respond(&rpc_id, json!({ "outcome": outcome }));
        self.emit_side(&side, json!({ "type": "permission_resolved", "requestId": request_id, "optionId": option_id }));
        if live.permissions.lock().unwrap().is_empty() && *live.state.lock().unwrap() == TaskState::WaitingPermission {
            self.set_side_state(&side, TaskState::Running);
        }
        Ok(())
    }

    /// Asks a chat's agent to stop the current turn.
    pub fn cancel_chat(&self, chat_id: &str) -> Result<()> {
        let side = self.running_side(chat_id)?;
        self.cancel_side(&side);
        Ok(())
    }

    fn cancel_side(&self, side: &Side) {
        let live = &side.live;
        // The protocol wants every open permission request answered with "cancelled".
        let open: Vec<(String, Value)> = live.permissions.lock().unwrap().drain().collect();
        for (request_id, rpc_id) in open {
            live.conn.respond(&rpc_id, json!({ "outcome": { "outcome": "cancelled" } }));
            self.emit_side(
                side,
                json!({ "type": "permission_resolved", "requestId": request_id, "optionId": Value::Null }),
            );
        }
        live.conn.notify("session/cancel", json!({ "sessionId": live.acp_session_id }));
    }

    /// Changes one setting of a chat's agent, such as its model. The model and the like are
    /// remembered for the chat and for the next tasks with the same agent, as a task's are. The
    /// mode is not kept at all: a chat's agent that is started again asks before it edits, and
    /// while the chat only reads the mode is the editor's to hold.
    pub async fn set_chat_option(&self, chat_id: &str, option_id: &str, value: &str) -> Result<Value> {
        let chat = self.store.chat(chat_id)?;
        let Some(side) = self.side_of(chat_id) else {
            bail!("No agent is running in this chat. Send a message first; it starts one.");
        };
        let live = &side.live;
        let mode = mode_of(&live.options.lock().unwrap()).is_some_and(|(id, _)| id == option_id);
        if mode && !side.writes.load(Ordering::SeqCst) {
            bail!("This chat only reads, so its mode stays as it is. Let it change files first.");
        }
        self.send_option(live, option_id, value).await.map_err(|error| anyhow!("{}", error.message))?;
        if !mode {
            self.store.set_setting(&super::task_setting(chat_id, option_id), Some(value))?;
            self.store.set_setting(&super::option_setting(&chat.agent_id, option_id), Some(value))?;
        }
        self.remember_offers(&chat.agent_id, live);
        self.tell_config(&side);
        Ok(live.config())
    }

    /// Gives a chat to another agent. The new one has none of the old one's memory, so with the
    /// next message it is told what was said in the chat so far.
    pub async fn set_chat_agent(&self, chat_id: &str, agent_id: &str) -> Result<ChatInfo> {
        let chat = self.store.chat(chat_id)?;
        if chat.agent_id == agent_id {
            return self.chat(chat_id);
        }
        let agent = self.chat_agent(agent_id)?;
        let state = self.side_of(chat_id).map(|side| *side.live.state.lock().unwrap());
        if matches!(state, Some(TaskState::Running | TaskState::WaitingPermission)) {
            bail!("The agent is working. Stop its turn first, then give the chat to another.");
        }
        self.stop_chat_and_wait(chat_id).await?;
        self.store.set_chat_agent(chat_id, agent_id)?;
        self.emit_chat(
            &chat.task_id,
            chat_id,
            json!({
                "type": "agent_switched",
                "from": chat.agent_id,
                "fromName": self.name_of_agent(&chat.agent_id),
                "to": agent.id,
                "toName": agent.name,
                // The interface says "this chat" where it would say "the task".
                "chat": true
            }),
        );
        let info = self.chat(chat_id)?;
        self.broadcast("chat.updated", json!(info));
        Ok(info)
    }

    /// Says whether a chat's agent may change files. A running agent is told with the next
    /// message; its questions are answered by the new word from this moment on.
    pub async fn set_chat_writes(&self, chat_id: &str, writes: bool) -> Result<ChatInfo> {
        let chat = self.store.chat(chat_id)?;
        if chat.writes == writes {
            return self.chat(chat_id);
        }
        self.store.set_chat_writes(chat_id, writes)?;
        if let Some(side) = self.side_of(chat_id) {
            side.writes.store(writes, Ordering::SeqCst);
            self.settle_mode(&side).await;
            self.tell_config(&side);
        }
        let name = self.name_of_agent(&chat.agent_id);
        let text = if writes {
            format!(
                "You let {name} change files in this chat. Two agents that write in one folder can overwrite each other’s work."
            )
        } else {
            format!(
                "This chat only reads again: {name} is told not to change files, and the editor refuses the edits it asks for."
            )
        };
        self.emit_chat(&chat.task_id, chat_id, json!({ "type": "tracker", "text": text }));
        let info = self.chat(chat_id)?;
        self.broadcast("chat.updated", json!(info));
        Ok(info)
    }
}

/// Takes note of what a tool call is and which file it names. Returns the file (`Some(None)`
/// when the agent named none) when the update says that a call which changes files is done, in
/// a chat that only reads and without the user having been asked: the agent wrote without asking.
fn note_call(calls: &mut HashMap<String, Call>, update: &Value, writes: bool) -> Option<Option<String>> {
    let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
    if kind != "tool_call" && kind != "tool_call_update" {
        return None;
    }
    let id = update.get("toolCallId").and_then(Value::as_str)?;
    let call = calls.entry(id.to_string()).or_default();
    if let Some(kind) = update.get("kind").and_then(Value::as_str) {
        call.kind = Some(kind.to_string());
    }
    let located = update.pointer("/locations/0/path").and_then(Value::as_str);
    let in_diff = update
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|part| part.get("type").and_then(Value::as_str) == Some("diff"))
        .and_then(|part| part.get("path")?.as_str());
    if let Some(path) = in_diff.or(located) {
        call.path = Some(path.to_string());
    }
    let done = update.get("status").and_then(Value::as_str) == Some("completed");
    // Leaving a mode writes no file: only what changes files counts here.
    let writing = call.kind.as_deref().is_some_and(|kind| kind != "switch_mode" && changes_files(kind));
    (done && writing && !writes && !call.asked).then(|| call.path.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn modes(values: &[(&str, &str)]) -> Value {
        let options: Vec<Value> = values.iter().map(|(value, name)| json!({ "value": value, "name": name })).collect();
        json!({ "id": "mode", "category": "mode", "currentValue": values[0].0, "options": options })
    }

    #[test]
    fn a_reading_chat_is_held_in_the_mode_that_reads() {
        // An agent that has a mode for reading only is put in it, whatever it opened in.
        let codex = modes(&[("auto", "Auto"), ("read-only", "Read Only"), ("full-access", "Full Access")]);
        assert_eq!(reading_mode(&codex, Some("auto")).as_deref(), Some("read-only"));
        // One that can only plan is the next best: it changes nothing while it plans.
        let claude = modes(&[
            ("default", "Default"),
            ("acceptEdits", "Accept Edits"),
            ("plan", "Plan Mode"),
            ("bypassPermissions", "Bypass Permissions"),
        ]);
        assert_eq!(reading_mode(&claude, Some("default")).as_deref(), Some("plan"));
        // The mode is found by its name too, when its id says nothing.
        let named = modes(&[("m1", "Edit freely"), ("m2", "Read-only")]);
        assert_eq!(reading_mode(&named, Some("m1")).as_deref(), Some("m2"));
        // With neither, the session stays in the mode it opened in: the agent's own choice.
        let practice = modes(&[("ask", "Ask first"), ("auto", "Edit freely")]);
        assert_eq!(reading_mode(&practice, Some("ask")).as_deref(), Some("ask"));
        // A mode the agent no longer offers is not asked for, and without a mode there is none to hold.
        assert_eq!(reading_mode(&practice, Some("gone")), None);
        assert_eq!(reading_mode(&practice, None), None);
        // "Explain" has the letters of "plan" in it, but not in a row: it is not taken for planning.
        let explain = modes(&[("explain", "Explain"), ("auto", "Auto")]);
        assert_eq!(reading_mode(&explain, Some("auto")).as_deref(), Some("auto"));
    }

    #[test]
    fn what_changes_files_is_refused_and_the_rest_is_asked() {
        for kind in ["edit", "delete", "move", "switch_mode"] {
            assert!(changes_files(kind), "{kind}");
        }
        for kind in ["read", "search", "execute", "fetch", "think", "other"] {
            assert!(!changes_files(kind), "{kind}");
        }
    }

    #[test]
    fn a_question_is_refused_with_the_gentlest_no_the_agent_offers() {
        let both = json!([
            { "optionId": "yes", "kind": "allow_once" },
            { "optionId": "never", "kind": "reject_always" },
            { "optionId": "no", "kind": "reject_once" }
        ]);
        assert_eq!(refusal_of(&both).as_deref(), Some("no"));
        let never =
            json!([{ "optionId": "yes", "kind": "allow_once" }, { "optionId": "never", "kind": "reject_always" }]);
        assert_eq!(refusal_of(&never).as_deref(), Some("never"));
        assert_eq!(refusal_of(&json!([{ "optionId": "yes", "kind": "allow_once" }])), None);
        assert_eq!(refusal_of(&Value::Null), None);
    }

    #[test]
    fn an_edit_that_was_done_without_asking_is_noticed() {
        let update =
            |status: &str| json!({ "sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": status });
        let begun = json!({
            "sessionUpdate": "tool_call", "toolCallId": "t1", "kind": "edit", "status": "pending",
            "locations": [{ "path": "/code/a.ts" }]
        });

        // Announced and waiting, it has changed nothing yet. Done, it has: the kind and the file are remembered.
        let mut calls = HashMap::new();
        assert_eq!(note_call(&mut calls, &begun, false), None);
        assert_eq!(note_call(&mut calls, &update("failed"), false), None, "an edit that was refused changed nothing");
        assert_eq!(note_call(&mut calls, &update("completed"), false), Some(Some("/code/a.ts".to_string())));

        // In a chat that may change files, and for an edit the user was asked about, there is nothing to notice.
        let mut calls = HashMap::new();
        note_call(&mut calls, &begun, true);
        assert_eq!(note_call(&mut calls, &update("completed"), true), None);
        let mut calls = HashMap::new();
        note_call(&mut calls, &begun, false);
        calls.get_mut("t1").unwrap().asked = true;
        assert_eq!(note_call(&mut calls, &update("completed"), false), None);

        // Reading is never noticed, and an edit that names no file is noticed without one.
        let mut calls = HashMap::new();
        let read = json!({ "sessionUpdate": "tool_call", "toolCallId": "t2", "kind": "read", "status": "completed" });
        assert_eq!(note_call(&mut calls, &read, false), None);
        let bare = json!({ "sessionUpdate": "tool_call", "toolCallId": "t3", "kind": "delete", "status": "completed" });
        assert_eq!(note_call(&mut calls, &bare, false), Some(None));
        // The file of a change is the one in its diff, when it shows one.
        let diff = json!({
            "sessionUpdate": "tool_call", "toolCallId": "t4", "kind": "edit", "status": "completed",
            "locations": [{ "path": "/code/near.ts" }],
            "content": [{ "type": "diff", "path": "/code/b.ts", "newText": "x" }]
        });
        assert_eq!(note_call(&mut calls, &diff, false), Some(Some("/code/b.ts".to_string())));
    }

    #[test]
    fn the_agent_is_told_where_it_is_and_what_it_may_do() {
        let reads = standing_note("Fix the login", false);
        assert!(reads.starts_with("Note from the editor:"), "{reads}");
        assert!(reads.contains("“Fix the login”") && reads.contains("you only read"), "{reads}");
        let writes = standing_note("Fix the login", true);
        assert!(writes.contains("lets you change files") && !writes.contains("you only read"), "{writes}");
        // One paragraph each, so the message itself stays the last paragraph of what is sent.
        assert!(!reads.contains("\n\n") && !writes.contains("\n\n"));
    }
}
