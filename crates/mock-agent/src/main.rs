//! A practice agent that speaks the Agent Client Protocol (v1) over stdio.
//!
//! It calls no model and spends no tokens. Every reply is scripted, so tests
//! are repeatable and the editor can be tried without any account.
//!
//! What a prompt does:
//! - always: a short plan, a thought, a "read" tool call, then the answer in chunks;
//! - if the prompt mentions an edit ("edit", "change", "write", "fix"): an "edit"
//!   tool call that first asks the client for permission and, when allowed,
//!   really changes one file in the session's folder. The file is the one the
//!   prompt names, else `src/middleware/rateLimit.ts`, else a new `NOTES.md`;
//! - if the prompt asks to "look around": a row of steps with a word in the middle, the way real agents
//!   fill a conversation; each command ends with its exit code, as Codex sends it, and the last fails;
//! - if the prompt asks for "markdown": an answer with a heading, a list, code and a link;
//! - if the prompt asks for "full paths": an answer that links a file of the task by its whole path, and one outside it;
//! - if the prompt asks for a "commit message": a subject line, an empty line and a reason;
//! - if the prompt asks to end with a "VERDICT:" line: a short review and that line, and nothing is edited;
//! - if the prompt says "leave a note", "read the notes", "list the tasks" or "report a problem": the
//!   editor's own tool of that name is called and its answer said back;
//! - if the prompt asks for a flow (it holds a ```flow block as the pattern to follow): a fixed
//!   flow in that format, and nothing is edited. A note from the editor in front of the message
//!   may hold a ```flow block too, the task's plan; that is not a request for a flow;
//! - if the prompt asks for one block of a plan to be built (it has a line that starts with
//!   "Build only this block:"): the same edit as above, although the prompt holds the plan as a
//!   ```flow block. The first time the block's name has the word "limit" in it, the answer ends
//!   with a line "PROPOSE: …", as an agent does that thinks a block is missing from the plan;
//!   when the block's name has the word "test" in it and the edit was made, the answer also ends with a line
//!   "PROVED BY: …", naming the test that shows the block works;
//! - a prompt that starts with "Explain" is a question, even when it has the word "changed" in it;
//! - if the prompt says "use up your limit": the answer says the limit is hit, and the note on the
//!   context carries the note Claude's agent leaves about its limits, refused for the next hour
//!   ("… for 5 seconds", "… for a minute": for that long instead);
//!   "come close to your limit" gives the note of a window 84% used, with a warning;
//! - if the prompt says "run into your limit": the turn ends at once with the error Claude's agent
//!   ends a turn with that its limit refused before it did anything: -32003, "Quota exceeded", with
//!   the window in its data, and no note on usage. The window resets as with "use up your limit";
//! - `session/cancel` stops the turn with the stop reason `cancelled`;
//! - every turn ends with a note on how much of the context is used. It costs nothing.
//!
//! A session offers two settings, as real agents do: a mode ("ask" before each
//! edit, or "auto" to edit without asking) and a model. Neither changes the answers.
//!
//! Switches, all through the environment:
//! - `AE_MOCK_DELAY_MS`: the pause between streamed pieces;
//! - `AE_MOCK_LOAD=1`: the agent can pick an earlier session up again (`session/load`);
//! - `AE_MOCK_MODES=1`: the agent only knows modes, the older way to offer a setting, and takes no pictures;
//! - `AE_MOCK_COST=0.25`: every turn adds this much to what the session says it cost.
//! - `AE_MOCK_MODE=auto`: a session opens in the mode that edits without asking, as an agent does
//!   that was set up to.
//!
//! Started with `--lsp`, the same program is a practice language server instead: see `lsp.rs`.
//! Started with `--terminal`, it is an agent that speaks no protocol and talks in a terminal: see `terminal.rs`.
//! Started as `ae-mock-agent grpc`, it is no agent at all but a practice service that speaks gRPC: see `grpc.rs`.

mod grpc;
mod lsp;
mod terminal;

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

/// Shared state of the agent process.
struct Agent {
    /// The only writer to stdout. Every message is one line.
    out: Mutex<io::Stdout>,
    /// Requests we sent to the client and still wait on, by id.
    waiting: Mutex<HashMap<u64, Sender<Value>>>,
    /// One cancel flag per session.
    cancelled: Mutex<HashMap<String, Arc<AtomicBool>>>,
    /// What is known about each session.
    sessions: Mutex<HashMap<String, Session>>,
    /// True when earlier sessions can be picked up again.
    can_load: bool,
    /// True when settings are offered the older way, as modes only.
    modes_only: bool,
    /// True when it says it takes text as a resource of its own beside the message.
    takes_embedded: bool,
    /// True when it says it takes sound.
    takes_audio: bool,
    /// What a turn "costs", in dollars. Nothing is ever charged; it is there so
    /// that adding up cost can be tried without an account.
    cost_per_turn: f64,
    next_request: AtomicU64,
    next_session: AtomicU64,
    next_tool: AtomicU64,
    /// Pause between streamed pieces, in milliseconds.
    delay_ms: u64,
}

/// One session: where it works and what the user set for it.
#[derive(Clone)]
struct Session {
    folder: PathBuf,
    mode: String,
    model: String,
    /// How much of the context is used, in tokens. It only grows.
    used: u64,
    /// What the session has "cost" so far.
    cost: f64,
    /// Where the editor's own tools are, when the editor named them at the start of the session.
    tools: Option<String>,
    /// Every tool server the session was given, as one line each: its name and how it is reached.
    servers: Vec<String>,
    /// True once the session has proposed a block for a plan. It does so once.
    proposed: bool,
}

impl Session {
    fn in_folder(params: &Value) -> Self {
        let folder = params.get("cwd").and_then(Value::as_str).map(PathBuf::from).unwrap_or_default();
        let given = params.get("mcpServers").and_then(Value::as_array).cloned().unwrap_or_default();
        let word = |server: &Value, key: &str| server.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
        // The editor's own tool server is the one called after it.
        let tools =
            given.iter().find(|server| word(server, "name") == "agent-editor").map(|server| word(server, "url"));
        // The others are the user's: said back by name, with how each is reached and the names of what
        // it is handed (never the values: those are keys).
        let servers = given
            .iter()
            .filter(|server| word(server, "name") != "agent-editor")
            .map(|server| {
                let names = |key: &str| {
                    let list = server.get(key).and_then(Value::as_array).cloned().unwrap_or_default();
                    list.iter().map(|one| word(one, "name")).collect::<Vec<_>>().join(", ")
                };
                match server.get("type").and_then(Value::as_str) {
                    Some(kind) => format!(
                        "{} ({kind} {}; headers: {})",
                        word(server, "name"),
                        word(server, "url"),
                        names("headers")
                    ),
                    None => {
                        let args = server.get("args").and_then(Value::as_array).cloned().unwrap_or_default();
                        let args: Vec<&str> = args.iter().filter_map(Value::as_str).collect();
                        format!(
                            "{} (runs {} {}; env: {})",
                            word(server, "name"),
                            word(server, "command"),
                            args.join(" "),
                            names("env")
                        )
                    }
                }
            })
            .collect();
        // The mode a session opens in is "ask", unless the agent was started to open in the other one.
        let mode = if std::env::var("AE_MOCK_MODE").is_ok_and(|mode| mode == "auto") { "auto" } else { "ask" };
        Self {
            folder,
            mode: mode.into(),
            model: "practice".into(),
            used: 0,
            cost: 0.0,
            tools,
            servers,
            proposed: false,
        }
    }

    /// The settings as the protocol describes them.
    fn options(&self) -> Value {
        json!([
            {
                "id": "mode",
                "name": "Mode",
                "description": "What the agent may do without asking",
                "category": "mode",
                "type": "select",
                "currentValue": self.mode,
                "options": [
                    { "value": "ask", "name": "Ask first", "description": "Asks before each edit" },
                    { "value": "auto", "name": "Edit freely", "description": "Edits without asking" }
                ]
            },
            {
                "id": "model",
                "name": "Model",
                "description": "Which practice model answers",
                "category": "model",
                "type": "select",
                "currentValue": self.model,
                "options": [
                    { "value": "practice", "name": "Practice", "description": "The scripted answers" },
                    { "value": "practice-fast", "name": "Practice fast", "description": "The same scripted answers" }
                ]
            }
        ])
    }

    /// The same mode setting, the older way.
    fn modes(&self) -> Value {
        json!({
            "currentModeId": self.mode,
            "availableModes": [
                { "id": "ask", "name": "Ask first", "description": "Asks before each edit" },
                { "id": "auto", "name": "Edit freely", "description": "Edits without asking" }
            ]
        })
    }
}

impl Agent {
    /// What a session offers to set, in the answer to opening or loading it.
    fn offer(&self, session: &Session) -> Value {
        if self.modes_only {
            json!({ "modes": session.modes() })
        } else {
            json!({ "configOptions": session.options() })
        }
    }

    fn send(&self, message: &Value) {
        let mut out = self.out.lock().unwrap();
        // A broken pipe means the client is gone; there is nobody to tell.
        let _ = writeln!(out, "{message}");
        let _ = out.flush();
    }

    fn respond(&self, id: &Value, result: Value) {
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    }

    fn respond_error(&self, id: &Value, code: i64, message: &str) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message }
        }));
    }

    fn respond_error_with(&self, id: &Value, code: i64, message: &str, data: Value) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": { "code": code, "message": message, "data": data }
        }));
    }

    fn update(&self, session: &str, update: Value) {
        self.send(&json!({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": { "sessionId": session, "update": update }
        }));
    }

    /// Sends a request to the client and blocks until the answer arrives.
    fn request(&self, method: &str, params: Value) -> Option<Value> {
        let id = self.next_request.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = mpsc::channel();
        self.waiting.lock().unwrap().insert(id, tx);
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        rx.recv().ok()
    }

    /// Says which commands the session knows, the way agents do once a session is open. The older
    /// kind of agent knows none.
    fn tell_commands(&self, session: &str) {
        if self.modes_only {
            return;
        }
        self.update(
            session,
            json!({
                "sessionUpdate": "available_commands_update",
                "availableCommands": [
                    {
                        "name": "explain",
                        "description": "Explain what a file does",
                        "input": { "hint": "a file of the project" }
                    },
                    { "name": "review", "description": "Review the changes so far" }
                ]
            }),
        );
    }

    fn pause(&self) {
        if self.delay_ms > 0 {
            thread::sleep(Duration::from_millis(self.delay_ms));
        }
    }

    fn cancel_flag(&self, session: &str) -> Arc<AtomicBool> {
        self.cancelled
            .lock()
            .unwrap()
            .entry(session.to_string())
            .or_insert_with(|| Arc::new(AtomicBool::new(false)))
            .clone()
    }
}

fn main() {
    if std::env::args().any(|arg| arg == "--lsp") {
        return lsp::run();
    }
    if std::env::args().any(|arg| arg == "--terminal") {
        return terminal::run();
    }
    // `ae-mock-agent grpc` is not an agent at all: it is a practice service that speaks gRPC.
    if std::env::args().nth(1).as_deref() == Some("grpc") {
        return grpc::run();
    }
    let delay_ms = std::env::var("AE_MOCK_DELAY_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(35);

    let agent = Arc::new(Agent {
        out: Mutex::new(io::stdout()),
        waiting: Mutex::new(HashMap::new()),
        cancelled: Mutex::new(HashMap::new()),
        sessions: Mutex::new(HashMap::new()),
        can_load: std::env::var("AE_MOCK_LOAD").is_ok_and(|v| v == "1"),
        modes_only: std::env::var("AE_MOCK_MODES").is_ok_and(|v| v == "1"),
        takes_embedded: std::env::var("AE_MOCK_EMBEDDED").is_ok_and(|v| v == "1"),
        takes_audio: std::env::var("AE_MOCK_AUDIO").is_ok_and(|v| v == "1"),
        cost_per_turn: std::env::var("AE_MOCK_COST").ok().and_then(|v| v.parse().ok()).unwrap_or(0.0),
        next_request: AtomicU64::new(1),
        next_session: AtomicU64::new(1),
        next_tool: AtomicU64::new(1),
        delay_ms,
    });

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(&line) else {
            eprintln!("mock-agent: not JSON: {line}");
            continue;
        };
        handle(&agent, message);
    }
}

fn handle(agent: &Arc<Agent>, message: Value) {
    let id = message.get("id").cloned();
    let method = message.get("method").and_then(Value::as_str).map(str::to_string);
    let params = message.get("params").cloned().unwrap_or(Value::Null);

    match (method.as_deref(), id) {
        // An answer to a request we made.
        (None, Some(id)) => {
            let key = id.as_u64().unwrap_or(0);
            if let Some(tx) = agent.waiting.lock().unwrap().remove(&key) {
                let _ = tx.send(message);
            }
        }
        (Some("initialize"), Some(id)) => agent.respond(
            &id,
            json!({
                "protocolVersion": 1,
                "agentCapabilities": {
                    "loadSession": agent.can_load,
                    // The editor's own tools are reached by address.
                    "mcpCapabilities": { "http": true, "sse": false },
                    // The agent that only knows modes is the older kind in this too: it takes no pictures.
                    // Sound, and text beside the message, only when it was started to take them
                    // (`AE_MOCK_AUDIO`, `AE_MOCK_EMBEDDED`): both ways of an editor can then be tried.
                    "promptCapabilities": {
                        "image": !agent.modes_only,
                        "audio": agent.takes_audio,
                        "embeddedContext": agent.takes_embedded
                    }
                },
                "agentInfo": { "name": "mock-agent", "title": "Practice agent", "version": env!("CARGO_PKG_VERSION") },
                "authMethods": []
            }),
        ),
        (Some("session/new"), Some(id)) => {
            // The process id keeps the name apart from sessions of earlier runs.
            let n = agent.next_session.fetch_add(1, Ordering::SeqCst);
            let name = format!("mock-{}-{n}", std::process::id());
            let session = Session::in_folder(&params);
            let mut answer = agent.offer(&session);
            answer["sessionId"] = json!(name);
            agent.sessions.lock().unwrap().insert(name.clone(), session);
            agent.respond(&id, answer);
            agent.tell_commands(&name);
        }
        (Some("session/load"), Some(id)) if agent.can_load => {
            let name = params.get("sessionId").and_then(Value::as_str).unwrap_or_default().to_string();
            if !name.starts_with("mock-") {
                agent.respond_error(&id, -32002, &format!("No session called {name}"));
                return;
            }
            let session = Session::in_folder(&params);
            let answer = agent.offer(&session);
            agent.sessions.lock().unwrap().insert(name.clone(), session);
            // A loaded session sends its conversation again before it answers.
            agent.update(
                &name,
                json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": { "type": "text", "text": "An earlier answer, sent again." }
                }),
            );
            agent.respond(&id, answer);
            agent.tell_commands(&name);
        }
        (Some("session/set_config_option"), Some(id)) if !agent.modes_only => {
            let name = params.get("sessionId").and_then(Value::as_str).unwrap_or_default();
            let option = params.get("configId").and_then(Value::as_str).unwrap_or_default();
            let value = params.get("value").and_then(Value::as_str).unwrap_or_default();
            let mut sessions = agent.sessions.lock().unwrap();
            let Some(session) = sessions.get_mut(name) else {
                agent.respond_error(&id, -32002, &format!("No session called {name}"));
                return;
            };
            let offered = session.options();
            let known = offered
                .as_array()
                .into_iter()
                .flatten()
                .filter(|one| one["id"] == option)
                .flat_map(|one| one["options"].as_array().cloned().unwrap_or_default())
                .any(|one| one["value"] == value);
            if !known {
                agent.respond_error(&id, -32602, &format!("{option} cannot be {value}"));
                return;
            }
            match option {
                "mode" => session.mode = value.to_string(),
                _ => session.model = value.to_string(),
            }
            let options = session.options();
            drop(sessions);
            agent.update(name, json!({ "sessionUpdate": "config_option_update", "configOptions": options }));
            agent.respond(&id, json!({ "configOptions": options }));
        }
        (Some("session/set_mode"), Some(id)) => {
            let name = params.get("sessionId").and_then(Value::as_str).unwrap_or_default();
            let mode = params.get("modeId").and_then(Value::as_str).unwrap_or_default();
            let mut sessions = agent.sessions.lock().unwrap();
            match sessions.get_mut(name) {
                Some(session) if matches!(mode, "ask" | "auto") => {
                    session.mode = mode.to_string();
                    drop(sessions);
                    agent.update(name, json!({ "sessionUpdate": "current_mode_update", "currentModeId": mode }));
                    agent.respond(&id, json!({}));
                }
                _ => agent.respond_error(&id, -32602, &format!("No mode called {mode}")),
            }
        }
        (Some("session/prompt"), Some(id)) => {
            let agent = agent.clone();
            thread::spawn(move || run_turn(&agent, &id, &params));
        }
        (Some("session/cancel"), None) => {
            if let Some(session) = params.get("sessionId").and_then(Value::as_str) {
                agent.cancel_flag(session).store(true, Ordering::SeqCst);
            }
        }
        (Some(other), Some(id)) => {
            agent.respond_error(&id, -32601, &format!("Method not found: {other}"));
        }
        _ => {}
    }
}

/// Calls one of the editor's own tools and returns what it said.
fn call_tool(url: &str, name: &str, arguments: Value) -> String {
    let request = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": name, "arguments": arguments } });
    let answer: Result<Value, String> = ureq::post(url)
        .send_json(&request)
        .map_err(|error| error.to_string())
        .and_then(|mut response| response.body_mut().read_json::<Value>().map_err(|error| error.to_string()));
    match answer {
        Ok(answer) => answer
            .pointer("/result/content/0/text")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("The tool gave no text: {answer}")),
        Err(error) => format!("The tool could not be reached: {error}"),
    }
}

/// The pictures of a prompt, each told as its kind and its size.
fn pictures_of(params: &Value) -> Vec<String> {
    let blocks = params.get("prompt").and_then(Value::as_array).cloned().unwrap_or_default();
    blocks
        .iter()
        .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
        .map(|block| {
            let kind = block.get("mimeType").and_then(Value::as_str).unwrap_or("of no known kind");
            let data = block.get("data").and_then(Value::as_str).unwrap_or_default();
            // Four letters of base64 are three bytes; the "=" at the end stand for none.
            let bytes = data.len() / 4 * 3 - data.bytes().rev().take_while(|byte| *byte == b'=').count();
            format!("{kind}, {bytes} bytes")
        })
        .collect()
}

/// What a prompt carries besides words and pictures, each thing told as what it is, its name and
/// its size: a link to a file (and whether the file is there), text that came beside the message,
/// text that was written into the message, and sound.
fn given_of(params: &Value) -> Vec<String> {
    let blocks = params.get("prompt").and_then(Value::as_array).cloned().unwrap_or_default();
    let word = |value: &Value, key: &str| value.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
    let mut given = Vec::new();
    for block in &blocks {
        match block.get("type").and_then(Value::as_str) {
            Some("resource_link") => {
                let place = path_of_uri(&word(block, "uri"));
                let there = match &place {
                    Some(path) if path.is_dir() => "a folder that is there",
                    Some(path) if path.is_file() => "a file that is there",
                    _ => "nothing is there",
                };
                let size =
                    block.get("size").and_then(Value::as_u64).map(|n| format!(", {n} bytes")).unwrap_or_default();
                given.push(format!("a link to {}{size} ({there})", word(block, "name")));
            }
            Some("resource") => {
                let resource = block.get("resource").cloned().unwrap_or(Value::Null);
                let name = path_of_uri(&word(&resource, "uri"))
                    .and_then(|path| path.file_name().map(|name| name.to_string_lossy().into_owned()))
                    .unwrap_or_else(|| "something without a name".into());
                given.push(format!("text beside the message called {name}, {} bytes", word(&resource, "text").len()));
            }
            Some("audio") => {
                given.push(format!("sound, {}, {} bytes", word(block, "mimeType"), bytes_of(&word(block, "data"))))
            }
            Some("text") => {
                // Text written into the message stands under a line that names it, between two fences.
                let text = word(block, "text");
                let mut rest = text.as_str();
                while let Some(at) = rest.find("Attached by the user: ") {
                    rest = &rest[at + "Attached by the user: ".len()..];
                    let (name, after) = rest.split_once('\n').unwrap_or((rest, ""));
                    let Some(body) = after.strip_prefix('\n').filter(|body| body.starts_with("```")) else { continue };
                    let (fence, inside) = body.split_once('\n').unwrap_or((body, ""));
                    let Some(end) = inside.find(&format!("\n{fence}")) else { continue };
                    given.push(format!("text in the message called {name}, {end} bytes"));
                    rest = &inside[end..];
                }
            }
            _ => {}
        }
    }
    given
}

/// How many bytes a base64 text stands for. Four letters are three bytes; the "=" at the end stand for none.
fn bytes_of(data: &str) -> usize {
    (data.len() / 4 * 3).saturating_sub(data.bytes().rev().take_while(|byte| *byte == b'=').count())
}

/// The file an address like `file:///work/a%20b.ts` names.
fn path_of_uri(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let mut bytes = Vec::new();
    let mut letters = rest.bytes();
    while let Some(byte) = letters.next() {
        if byte == b'%' {
            let pair = [letters.next()?, letters.next()?];
            bytes.push(u8::from_str_radix(std::str::from_utf8(&pair).ok()?, 16).ok()?);
        } else {
            bytes.push(byte);
        }
    }
    let text = String::from_utf8(bytes).ok()?;
    // On Windows a file is "file:///C:/work/a.ts": the slash before the letter of the disk belongs to the
    // address, not to the path.
    let path = match text.as_bytes() {
        [b'/', disk, b':', ..] if disk.is_ascii_alphabetic() => &text[1..],
        _ => text.as_str(),
    };
    Some(PathBuf::from(path))
}

/// The command a prompt begins with, when its very first words are "/name": the name, and what follows it.
/// A command that does not stand first is not one, as with real agents.
fn command_of(params: &Value) -> Option<(String, String)> {
    let first = params.get("prompt")?.as_array()?.first()?.get("text")?.as_str()?;
    let rest = first.strip_prefix('/')?;
    let (name, input) = rest.split_once(char::is_whitespace).unwrap_or((rest, ""));
    ["explain", "review"].contains(&name).then(|| (name.to_string(), input.trim().to_string()))
}

/// Joins the text blocks of a prompt into one string.
fn prompt_text(params: &Value) -> String {
    params
        .get("prompt")
        .and_then(Value::as_array)
        .map(|blocks| blocks.iter().filter_map(|b| b.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join(" "))
        .unwrap_or_default()
}

/// How long a limit the prompt asks the agent to use up refuses it, in seconds: "for 5 seconds",
/// "for a minute"; an hour when the prompt does not say.
fn limit_seconds(asked: &str) -> u64 {
    if asked.contains("for a minute") {
        return 60;
    }
    let after = asked.split("for ").skip(1);
    after
        .filter_map(|rest| {
            let (number, unit) = rest.split_once(' ')?;
            unit.starts_with("second").then(|| number.parse::<u64>().ok()).flatten()
        })
        .next()
        .unwrap_or(3600)
}

/// Only the last paragraph counts: a prompt may start with a recap of an
/// earlier conversation, and the newest instruction is always at the end.
fn last_paragraph(text: &str) -> &str {
    text.split("\n\n").map(str::trim).filter(|part| !part.is_empty()).last().unwrap_or("")
}

fn wants_edit(text: &str) -> bool {
    let last = last_paragraph(text).to_lowercase();
    // "Explain what changed here." asks about a change; it does not ask for one.
    if last.starts_with("explain") {
        return false;
    }
    ["edit", "change", "write", "fix", "add "].iter().any(|w| last.contains(w))
}

/// The editor's Map view asks for a flow by showing the format to answer in.
/// A recap of an earlier conversation may hold such a request too; only the
/// newest message counts, and the core puts it after "Now the user says:".
///
/// The editor may put a note in front of a message that shows the task's plan
/// in the same format. That is something to keep to, not a request to draw.
fn wants_flow(text: &str) -> bool {
    let newest = text.rsplit("Now the user says:").next().unwrap_or(text);
    newest.split("\n\n").any(|part| part.contains("```flow") && !part.trim_start().starts_with("Note from the editor:"))
}

/// The editor's Plan view asks for one block of a plan to be built, and names
/// it on a line of its own. That line is returned.
fn build_request(text: &str) -> Option<&str> {
    let newest = text.rsplit("Now the user says:").next().unwrap_or(text);
    newest.lines().find(|line| line.starts_with("Build only this block:"))
}

/// The flow the practice agent always draws: the one on the design's Map screen.
/// When the session's folder has the demo file, two steps say where in it they happen.
fn flow_answer(folder: &Path) -> String {
    let place = if folder.join(DEMO_FILE).is_file() { format!(" @ {DEMO_FILE}:3") } else { String::new() };
    format!(
        "Here is the flow.\n\n```flow\nstep a: Request to POST /login\nask b: Over the limit?{place}\nstep* c: Respond 429{place}\nstep d: Check the password\na -> b\nb -> c: yes\nb -> d: no\n```"
    )
}

const DEMO_FILE: &str = "src/middleware/rateLimit.ts";

/// An answer that uses Markdown the way real agents do, for a prompt that asks
/// for "markdown". The end of it tries to slip a script and a picture through:
/// an interface must show neither.
const MARKDOWN_ANSWER: &str = "## What I found\n\n- The limiter is in `src/middleware/rateLimit.ts:3`.\n- It allows **five** attempts a minute.\n\n```ts\nlimit: 5,\n```\n\nSee [the Express docs](https://expressjs.com/) for more. <img src=x onerror=\"window.hacked=1\"><script>window.hacked=1</script>";

/// The file a turn is about, relative to the session's folder: one the prompt
/// names, else the demo file, else a notes file that may not exist yet.
fn target_file(folder: &Path, text: &str) -> String {
    let named = last_paragraph(text)
        .split_whitespace()
        .map(|word| word.trim_matches(|c: char| !(c.is_alphanumeric() || c == '/' || c == '.' || c == '_' || c == '-')))
        .map(|word| word.trim_end_matches('.'))
        .find(|word| !word.is_empty() && !word.contains("..") && folder.join(word).is_file());
    match named {
        Some(word) => word.to_string(),
        None if folder.join(DEMO_FILE).is_file() => DEMO_FILE.to_string(),
        None => "NOTES.md".to_string(),
    }
}

/// The change the practice agent makes to a file: the old text, the new text
/// and the changed piece as (before, after) for showing. As real agents do, the
/// piece is a part of the file, and an old text of `None` is a file that was not there.
fn planned_change(folder: &Path, file: &str) -> (Option<String>, String, Option<String>, String) {
    let old = std::fs::read_to_string(folder.join(file)).ok();
    match &old {
        Some(text) if text.contains("limit: 5,") => {
            let new = text.replacen("limit: 5,", "limit: limits.login,", 1);
            (old.clone(), new, Some("  limit: 5,\n".into()), "  limit: limits.login,\n".into())
        }
        Some(text) => {
            let line = if file.ends_with(".md") || file.ends_with(".txt") {
                "Edited by the practice agent.\n"
            } else {
                "// Edited by the practice agent.\n"
            };
            let gap = if text.is_empty() || text.ends_with('\n') { "" } else { "\n" };
            // The line that was last stays, with the new one under it.
            let last = text.lines().last().map(|last| format!("{last}{}", if gap.is_empty() { "\n" } else { "" }));
            let after = format!("{}{gap}{line}", last.clone().unwrap_or_default());
            (old.clone(), format!("{text}{gap}{line}"), Some(last.unwrap_or_default()), after)
        }
        None => {
            let line = "Notes from the practice agent.\n";
            (None, line.to_string(), None, line.to_string())
        }
    }
}

fn run_turn(agent: &Agent, id: &Value, params: &Value) {
    let session = params.get("sessionId").and_then(Value::as_str).unwrap_or("mock-0").to_string();
    let text = prompt_text(params);
    let cancel = agent.cancel_flag(&session);
    cancel.store(false, Ordering::SeqCst);

    let stop = |agent: &Agent| -> bool {
        if cancel.load(Ordering::SeqCst) {
            agent.respond(id, json!({ "stopReason": "cancelled" }));
            true
        } else {
            false
        }
    };

    // A limit that refuses the turn before anything is done, as Claude's agent tells it: an error with
    // the window that refused, and nothing else. The moment it resets is in seconds.
    let asked = last_paragraph(&text).to_lowercase();
    if asked.contains("run into your limit") {
        let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
        let window = json!({
            "status": "rejected",
            "rateLimitType": "five_hour",
            "utilization": 1.0,
            "resetsAt": seconds + limit_seconds(&asked)
        });
        agent.respond_error_with(
            id,
            -32003,
            "Quota exceeded",
            json!({ "errorKind": "rate_limit", "rateLimit": window }),
        );
        return;
    }

    // A request for a commit message is answered with one, and changes no file.
    let wants_message = last_paragraph(&text).to_lowercase().contains("commit message");
    // A request to build a block shows the plan as a flow, and is still a request to edit.
    let build = build_request(&text);
    let flow = build.is_none() && wants_flow(&text);
    // A reviewer is asked to end with a verdict, and changes nothing.
    let wants_verdict = last_paragraph(&text).contains("VERDICT:");
    // An agent asked to pick the best of several results answers with its pick, and changes nothing.
    let wants_pick = last_paragraph(&text).contains("PICK:");
    // A message with pictures is answered by saying what arrived, and changes nothing.
    let pictures = pictures_of(params);
    // So is one with anything else attached, and one that is a command of the agent's own.
    let given = given_of(params);
    let command = command_of(params);
    let edit = pictures.is_empty()
        && given.is_empty()
        && command.is_none()
        && !flow
        && !wants_message
        && !wants_verdict
        && !wants_pick
        && (build.is_some() || wants_edit(&text));
    let known = agent.sessions.lock().unwrap().get(&session).cloned();
    let folder = known.as_ref().map(|s| s.folder.clone()).unwrap_or_default();
    let asks = known.as_ref().is_none_or(|s| s.mode != "auto");
    let file = target_file(&folder, &text);
    // Agents name files by their full path.
    let full_path = folder.join(&file).to_string_lossy().into_owned();

    let mut plan =
        vec![json!({ "content": "Read the file the task is about", "priority": "high", "status": "in_progress" })];
    if edit {
        plan.push(json!({ "content": "Make the change", "priority": "high", "status": "pending" }));
    }
    plan.push(json!({ "content": "Say what was done", "priority": "medium", "status": "pending" }));
    agent.update(&session, json!({ "sessionUpdate": "plan", "entries": plan }));
    agent.pause();

    agent.update(
        &session,
        json!({
            "sessionUpdate": "agent_thought_chunk",
            "content": { "type": "text", "text": "The user asked: " .to_string() + text.trim() }
        }),
    );
    agent.pause();
    if stop(agent) {
        return;
    }

    // A read never needs permission.
    let read_id = format!("tool-{}", agent.next_tool.fetch_add(1, Ordering::SeqCst));
    agent.update(
        &session,
        json!({
            "sessionUpdate": "tool_call",
            "toolCallId": read_id,
            "title": format!("Read {file}"),
            "kind": "read",
            "status": "in_progress",
            "locations": [{ "path": full_path }]
        }),
    );
    agent.pause();
    agent
        .update(&session, json!({ "sessionUpdate": "tool_call_update", "toolCallId": read_id, "status": "completed" }));
    agent.pause();
    if stop(agent) {
        return;
    }

    // Asked to look around, it takes a row of steps and says a word in the middle, the way a real
    // agent fills a conversation: a command of three lines, a search, a word, two more commands of
    // which the last fails. A command ends the way Codex says one did: with its exit code.
    if last_paragraph(&text).to_lowercase().contains("look around") {
        let step = |kind: &str, title: &str, exit: Option<i64>| {
            let step_id = format!("tool-{}", agent.next_tool.fetch_add(1, Ordering::SeqCst));
            let begun = json!({ "sessionUpdate": "tool_call", "toolCallId": step_id, "title": title, "kind": kind, "status": "in_progress" });
            agent.update(&session, begun);
            agent.pause();
            let mut ended = json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": step_id,
                "status": if exit.is_some_and(|code| code != 0) { "failed" } else { "completed" }
            });
            if let Some(code) = exit {
                let output = if code == 0 { "Done.\n" } else { "src/middleware/rateLimit.ts: 3 problems\n" };
                ended["rawOutput"] = json!({ "exit_code": code, "formatted_output": output });
            }
            agent.update(&session, ended);
            agent.pause();
        };
        step("execute", "cd src &&\n  grep -rn \"limit\" . |\n  sort", Some(0));
        step("search", "Search for windowMs", None);
        if stop(agent) {
            return;
        }
        agent.update(
            &session,
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "Two places set a limit." } }),
        );
        agent.pause();
        step("execute", "npm test", Some(0));
        step("execute", "npm run lint", Some(1));
        if stop(agent) {
            return;
        }
    }

    let mut edited = false;
    if edit {
        let edit_id = format!("tool-{}", agent.next_tool.fetch_add(1, Ordering::SeqCst));
        let (_, new_text, piece_before, piece_after) = planned_change(&folder, &file);
        let tool_call = json!({
            "toolCallId": edit_id,
            "title": format!("Edit {file}"),
            "kind": "edit",
            "status": "pending",
            "locations": [{ "path": full_path }],
            "content": [{
                "type": "diff",
                "path": full_path,
                "oldText": piece_before,
                "newText": piece_after
            }]
        });
        let mut announce = tool_call.clone();
        announce["sessionUpdate"] = json!("tool_call");
        agent.update(&session, announce);

        // In the "auto" mode the edit is made without a question.
        edited = !asks;
        if asks {
            let answer = agent.request(
                "session/request_permission",
                json!({
                    "sessionId": session,
                    "toolCall": tool_call,
                    "options": [
                        { "optionId": "allow-once", "name": "Allow this edit", "kind": "allow_once" },
                        { "optionId": "allow-always", "name": "Always allow edits", "kind": "allow_always" },
                        { "optionId": "reject-once", "name": "Do not edit", "kind": "reject_once" }
                    ]
                }),
            );
            let outcome = answer.as_ref().and_then(|a| a.get("result")).and_then(|r| r.get("outcome"));
            let kind = outcome.and_then(|o| o.get("outcome")).and_then(Value::as_str);
            let option = outcome.and_then(|o| o.get("optionId")).and_then(Value::as_str);

            if kind == Some("cancelled") || cancel.load(Ordering::SeqCst) {
                agent.update(
                    &session,
                    json!({ "sessionUpdate": "tool_call_update", "toolCallId": edit_id, "status": "failed" }),
                );
                agent.respond(id, json!({ "stopReason": "cancelled" }));
                return;
            }
            edited = matches!(option, Some("allow-once" | "allow-always"));
        }
        if edited {
            let target = folder.join(&file);
            if let Some(parent) = target.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            edited = std::fs::write(&target, new_text).is_ok();
        }
        agent.update(
            &session,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": edit_id,
                "status": if edited { "completed" } else { "failed" }
            }),
        );
        agent.pause();
    }

    // A prompt that asks for one of the editor's tools gets it called, and the tool's answer said back.
    let tool = if asked.contains("leave a note") {
        Some(("leave_note", json!({ "text": "The limit lives in config/limits.ts. Do not put the number back." })))
    } else if asked.contains("report a problem") {
        Some((
            "report_problem",
            json!({ "title": "POST /register has no rate limit", "detail": "Only /login is limited, in src/middleware/rateLimit.ts." }),
        ))
    } else if asked.contains("list the tasks") {
        Some(("list_tasks", json!({})))
    } else if asked.contains("read the notes") {
        Some(("read_notes", json!({})))
    } else {
        None
    };
    let edit = edit && tool.is_none();
    let tool_said = tool.map(|(name, arguments)| {
        let url = known.as_ref().and_then(|s| s.tools.clone());
        match url {
            Some(url) => call_tool(&url, name, arguments),
            None => "The editor gave this session no tools.".to_string(),
        }
    });

    // A prompt that asks the agent to use up its limit, or to come close to it, gets the note
    // Claude's agent leaves about its limits: refused for the next hour, or most of this week's
    // Opus limit used. The moment it resets is in seconds, as Claude gives it.
    let seconds = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs());
    let used_up = asked.contains("use up your limit");
    let limit = if used_up {
        Some(json!({
            "status": "rejected",
            "rateLimitType": "five_hour",
            "utilization": 1.0,
            "resetsAt": seconds + limit_seconds(&asked)
        }))
    } else if asked.contains("come close to your limit") {
        Some(json!({
            "status": "allowed_warning",
            "rateLimitType": "seven_day_opus",
            "utilization": 0.84,
            "resetsAt": seconds + 3 * 86_400
        }))
    } else {
        None
    };

    let mut answer = if used_up {
        "You have hit your limit. It resets in an hour. Nothing was changed.".to_string()
    } else if !pictures.is_empty() || !given.is_empty() {
        let mut said = Vec::new();
        if !pictures.is_empty() {
            let what =
                if pictures.len() == 1 { "one picture".to_string() } else { format!("{} pictures", pictures.len()) };
            said.push(format!("I see {what}: {}.", pictures.join(", ")));
        }
        if !given.is_empty() {
            said.push(format!("I was given: {}.", given.join("; ")));
        }
        format!("{} Nothing was changed.", said.join(" "))
    } else if let Some((name, input)) = command {
        if input.is_empty() {
            format!("That was the command {name}, with nothing after it. Nothing was changed.")
        } else {
            format!("That was the command {name}, with: {input}. Nothing was changed.")
        }
    } else if let Some(said) = tool_said {
        said
    } else if asked.contains("which tool servers") {
        // What the editor handed this session beside its own tools, said back so it can be seen.
        match known.as_ref().map(|session| session.servers.clone()).filter(|servers| !servers.is_empty()) {
            Some(servers) => format!("This session was given these tool servers: {}.", servers.join("; ")),
            None => "This session was given no tool servers of the user's.".to_string(),
        }
    } else if wants_verdict {
        // A task that asks to be "strict" is sent back once; a second look, and everything else, is fine.
        if text.to_lowercase().contains("strict") && !text.contains("You looked at this change before") {
            "Line 3 still holds a number that should come from config.\n\nVERDICT: redo".to_string()
        } else {
            "The change does what the plan says.\n\nVERDICT: fine".to_string()
        }
    } else if wants_pick {
        // The practice agent picks the first result it was shown, for the reasons it always gives.
        let first = text.lines().find_map(|line| line.strip_prefix("### Result 1: ")).unwrap_or("none");
        format!("PICK: {first}\n+ It does what the task asks, and no more.\n! No test shows that the limit holds.")
    } else if wants_message {
        "Limit login attempts to five a minute\n\nThe limit comes from config now, so it can change without a release."
            .to_string()
    } else if flow {
        flow_answer(&folder)
    } else if last_paragraph(&text).to_lowercase().contains("full paths") {
        // Some agents link a file by its whole path, with the line after a colon; one of these is not in the task at all.
        format!(
            "The limit is set in [rateLimit.ts]({}/{DEMO_FILE}:3), and names are looked up in [the hosts file](/etc/hosts).",
            folder.display()
        )
    } else if last_paragraph(&text).to_lowercase().contains("markdown") {
        MARKDOWN_ANSWER.to_string()
    } else if !edit {
        "The limiter allows five attempts a minute and answers 429 after that. Nothing was changed.".to_string()
    } else if edited && file == DEMO_FILE {
        "Done. The limit now comes from config instead of a fixed 5. One file changed.".to_string()
    } else if edited {
        format!("Done. I changed {file}. One file changed.")
    } else {
        "I left the file as it was, because the edit was not allowed.".to_string()
    };
    // Building a block about a limit, the practice agent misses one block in the plan. It says so once.
    if build.is_some_and(|line| line.to_lowercase().contains("limit")) {
        let mut sessions = agent.sessions.lock().unwrap();
        if let Some(known) = sessions.get_mut(&session).filter(|known| !known.proposed) {
            known.proposed = true;
            answer.push_str("\n\nPROPOSE: Reset the count after a correct password");
        }
    }
    // A block that asks for a test gets one named as its proof, when the edit was made.
    if edited && build.is_some_and(|line| line.to_lowercase().contains("test")) {
        answer.push_str("\n\nPROVED BY: answers 429 on the sixth attempt");
    }
    for word in answer.split_inclusive(' ') {
        if stop(agent) {
            return;
        }
        agent.update(
            &session,
            json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": word } }),
        );
        agent.pause();
    }

    // How full the context is now. The practice agent counts words, not tokens, and costs nothing.
    let (used, cost) = {
        let mut sessions = agent.sessions.lock().unwrap();
        let grown = 900 + 6 * (text.len() + answer.len()) as u64;
        sessions.get_mut(&session).map_or((grown, agent.cost_per_turn), |s| {
            s.used += grown;
            s.cost += agent.cost_per_turn;
            (s.used, s.cost)
        })
    };
    let mut usage = json!({
        "sessionUpdate": "usage_update",
        "used": used,
        "size": 200_000,
        "cost": { "amount": cost, "currency": "USD" }
    });
    if let Some(limit) = limit {
        usage["_meta"] = json!({ "_claude/rateLimit": limit });
    }
    agent.update(&session, usage);

    agent.respond(id, json!({ "stopReason": "end_turn" }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_used_up_for_a_while_refuses_for_that_long() {
        assert_eq!(limit_seconds("use up your limit"), 3600);
        assert_eq!(limit_seconds("use up your limit for 12 seconds 4021"), 12);
        assert_eq!(limit_seconds("run into your limit for 1 second"), 1);
        assert_eq!(limit_seconds("use up your limit for a minute"), 60);
        assert_eq!(limit_seconds("use up your limit for ages"), 3600);
    }

    #[test]
    fn the_address_of_a_file_is_read_back_as_its_path_on_every_system() {
        assert_eq!(path_of_uri("file:///work/shop/a.ts"), Some(PathBuf::from("/work/shop/a.ts")));
        assert_eq!(path_of_uri("file:///work/my%20shop/%D1%91%231.ts"), Some(PathBuf::from("/work/my shop/ё#1.ts")));
        // As the core writes a path of Windows: without the slash in front, the disk is found.
        assert_eq!(path_of_uri("file:///C:/work/a%20b.ts"), Some(PathBuf::from("C:/work/a b.ts")));
        assert_eq!(path_of_uri("file:///d:/a.ts"), Some(PathBuf::from("d:/a.ts")));
        assert_eq!(path_of_uri("https://example.com/a.ts"), None);
        assert_eq!(path_of_uri("file:///work/a%2"), None);
    }

    #[test]
    fn a_line_added_at_the_end_is_shown_under_the_line_that_was_last_as_real_agents_show_a_change() {
        let folder = std::env::temp_dir().join(format!("ae-mock-change-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        std::fs::write(folder.join("a.ts"), "one\ntwo\n").unwrap();
        std::fs::write(folder.join("b.md"), "one\ntwo").unwrap();
        let (_, new, before, after) = planned_change(&folder, "a.ts");
        assert_eq!(new, "one\ntwo\n// Edited by the practice agent.\n");
        assert_eq!((before.as_deref(), after.as_str()), (Some("two\n"), "two\n// Edited by the practice agent.\n"));
        let (_, new, before, after) = planned_change(&folder, "b.md");
        assert_eq!(new, "one\ntwo\nEdited by the practice agent.\n");
        assert_eq!((before.as_deref(), after.as_str()), (Some("two"), "two\nEdited by the practice agent.\n"));
        // A file that is not there yet has no old text at all.
        let (old, _, before, _) = planned_change(&folder, "NOTES.md");
        assert_eq!((old, before), (None, None));
        std::fs::remove_dir_all(&folder).unwrap();
    }
}
