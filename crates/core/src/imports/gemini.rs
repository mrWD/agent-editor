//! The conversations of Gemini CLI.
//!
//! Gemini CLI keeps them by project: `~/.gemini/tmp/<project>/chats/session-<time>-<id>.jsonl`
//! (`$GEMINI_CLI_HOME/.gemini` when that is set). `<project>` is a short name of the folder it ran
//! in, and the folder itself is written in `.project_root` beside `chats` and in
//! `~/.gemini/projects.json` (`{ "projects": { "<folder>": "<short name>" } }`). Older versions
//! named it after the SHA-256 of the folder instead, which can only be matched to a known folder.
//!
//! A file is a line of what the conversation is (`sessionId`, `startTime`, `lastUpdated`, `kind`),
//! then a line for each message, `{ id, timestamp, type, content, displayContent?, toolCalls?,
//! model? }`, a message written again by its id taking the place of the one before, and lines that
//! change what is there: `$set` (of what it is, or of all its messages), `$rewindTo` (the messages
//! from this one on are taken back), `$patch` (the content of a message, the answer of a tool call,
//! messages taken out or put in another order). Older versions wrote it whole as one JSON, `.json`.
//!
//! The user's words are `user` messages (`displayContent` when what was typed differs from what
//! was sent), Gemini's are `gemini` messages, with the tool calls they made: `{ id, name, args,
//! result, status, resultDisplay }`. A command's answer ends with "Exit Code: N" when it was not 0.

use super::{Conversation, Found, HEAD, Turns, cut, peek_all, piece, title_of};
use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::io::{BufRead as _, Read as _};
use std::path::{Path, PathBuf};

pub(super) const AGENT: &str = "gemini";

fn time_of(text: Option<&Value>) -> Option<u64> {
    Some(crate::hosts::parse_time(text?.as_str()?)).filter(|at| *at > 0)
}

/// The text of a list of parts, as Gemini writes a message: a text, a part, or a list of parts.
/// What the model thought is not part of what it said.
fn text_of(parts: &Value) -> String {
    match parts {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts.iter().map(text_of).collect::<Vec<_>>().join(""),
        Value::Object(part) if part.get("thought").and_then(Value::as_bool) != Some(true) => {
            part.get("text").and_then(Value::as_str).unwrap_or_default().to_string()
        }
        _ => String::new(),
    }
}

/// What the user typed in a message, or nothing for what Gemini itself would not take up again:
/// a command (`/…`, `?`) or a block of context the program put in.
fn said(message: &Value) -> String {
    let shown = message.get("displayContent").filter(|shown| !shown.is_null());
    let text = text_of(shown.or_else(|| message.get("content")).unwrap_or(&Value::Null));
    let text = text.trim();
    let ignored = ["/", "?", "<session_context>", "<hook_context>"].iter().any(|start| text.starts_with(start));
    if ignored { String::new() } else { text.to_string() }
}

/// A conversation's messages as Gemini reads them back, line after line.
#[derive(Default)]
struct Record {
    about: Map<String, Value>,
    order: Vec<String>,
    messages: HashMap<String, Value>,
}

impl Record {
    fn put(&mut self, message: &Value) {
        let Some(id) = message.get("id").and_then(Value::as_str) else { return };
        if self.messages.insert(id.to_string(), message.clone()).is_none() {
            self.order.push(id.to_string());
        }
    }

    fn patch(&mut self, patch: &Value) {
        let Some(message) = patch.get("id").and_then(Value::as_str).and_then(|id| self.messages.get_mut(id)) else {
            return;
        };
        if let Some(content) = patch.get("content") {
            message["content"] = content.clone();
        }
        for answer in patch.get("toolCalls").and_then(Value::as_array).into_iter().flatten() {
            let id = answer.get("id").and_then(Value::as_str);
            let calls = message.get_mut("toolCalls").and_then(Value::as_array_mut);
            let call =
                calls.and_then(|calls| calls.iter_mut().find(|call| call.get("id").and_then(Value::as_str) == id));
            if let (Some(call), Some(result)) = (call, answer.get("result")) {
                call["result"] = result.clone();
            }
        }
    }

    fn take(&mut self, row: Value) {
        if let Some(back_to) = row.get("$rewindTo").and_then(Value::as_str) {
            match self.order.iter().position(|id| id == back_to) {
                Some(at) => self.order.drain(at..).for_each(|id| drop(self.messages.remove(&id))),
                None => {
                    self.order.clear();
                    self.messages.clear();
                }
            }
        } else if let Some(patch) = row.get("$patch") {
            self.patch(patch);
            for one in patch.get("updates").and_then(Value::as_array).into_iter().flatten() {
                self.patch(one);
            }
            for id in patch.get("removeIds").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                self.order.retain(|kept| kept != id);
                self.messages.remove(id);
            }
            if let Some(ids) = patch.get("orderIds").and_then(Value::as_array) {
                let named: Vec<String> = ids
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|id| self.messages.contains_key(*id))
                    .map(str::to_string)
                    .collect();
                self.order.retain(|id| !named.contains(id));
                self.order.extend(named);
            }
        } else if let Some(set) = row.get("$set").and_then(Value::as_object) {
            if let Some(messages) = set.get("messages").and_then(Value::as_array) {
                self.order.clear();
                self.messages.clear();
                messages.iter().for_each(|message| self.put(message));
            }
            self.about.extend(
                set.iter().filter(|(key, _)| *key != "messages").map(|(key, value)| (key.clone(), value.clone())),
            );
        } else if row.get("id").and_then(Value::as_str).is_some() {
            self.put(&row);
        } else if let Some(about) = row.as_object().filter(|about| about.contains_key("sessionId")) {
            for message in about.get("messages").and_then(Value::as_array).into_iter().flatten() {
                self.put(message);
            }
            self.about.extend(
                about.iter().filter(|(key, _)| *key != "messages").map(|(key, value)| (key.clone(), value.clone())),
            );
        }
    }

    fn messages(&self) -> impl Iterator<Item = &Value> {
        self.order.iter().filter_map(|id| self.messages.get(id))
    }

    fn is_helper(&self) -> bool {
        self.about.get("kind").and_then(Value::as_str) == Some("subagent")
    }
}

/// A file of an older Gemini, written whole, or of a newer one, line by line.
fn record(path: &Path) -> Result<Record> {
    let text = std::fs::read_to_string(path).with_context(|| format!("Could not read {}", path.display()))?;
    let mut record = Record::default();
    if path.extension().is_some_and(|ending| ending == "json") {
        record.take(serde_json::from_str(&text).with_context(|| format!("Could not read {}", path.display()))?);
    } else {
        text.lines()
            .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
            .for_each(|row| record.take(row));
    }
    Ok(record)
}

/// What a list needs to know of one conversation. A file of lines is read from its start and its
/// end; a whole one, of an older Gemini, whole.
pub(super) fn peek(path: &Path, cwd: &str) -> Option<Found> {
    let found = |about: &Map<String, Value>, title: String, last: Option<u64>| {
        let id = about.get("sessionId").and_then(Value::as_str)?.to_string();
        let started_at = time_of(about.get("startTime"))?;
        let last_at = last.or_else(|| time_of(about.get("lastUpdated"))).unwrap_or(started_at).max(started_at);
        (!title.is_empty()).then(|| Found {
            agent: AGENT,
            id,
            title,
            started_at,
            last_at,
            folder_there: Path::new(cwd).is_dir(),
            cwd: cwd.to_string(),
            branch: None,
            task_id: None,
            task_title: None,
            project_id: None,
        })
    };
    if path.extension().is_some_and(|ending| ending == "json") {
        let whole = record(path).ok()?;
        if whole.is_helper() {
            return None;
        }
        let title =
            whole.messages().filter(|message| message["type"] == "user").map(said).find(|words| !words.is_empty());
        let last = whole.messages().filter_map(|message| time_of(message.get("timestamp"))).max();
        return found(&whole.about, title_of(&title.unwrap_or_default()), last);
    }
    let mut file = std::fs::File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let mut head = Record::default();
    let mut title = String::new();
    let mut lines = std::io::BufReader::new(&mut file).take(HEAD);
    let mut line = Vec::new();
    loop {
        line.clear();
        if lines.read_until(b'\n', &mut line).ok()? == 0 {
            break;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&line) else { continue };
        if title.is_empty() && row.get("type").and_then(Value::as_str) == Some("user") {
            title = title_of(&said(&row));
        }
        head.take(row);
        if !title.is_empty() && head.about.contains_key("sessionId") {
            break;
        }
    }
    if head.is_helper() {
        return None;
    }
    // When it was last spoken in: its last message, or what it last said of itself.
    let tail = piece(&mut file, length.saturating_sub(super::TAIL), super::TAIL)?;
    let last = tail.lines().rev().filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok()).find_map(|row| {
        time_of(row.pointer("/$set/lastUpdated"))
            .or_else(|| time_of(row.get("lastUpdated")))
            .or_else(|| row.get("id").and_then(|_| time_of(row.get("timestamp"))))
    });
    found(&head.about, title, last)
}

/// The SHA-256 of a text, in small hexadecimal: the name older Gemini gave a folder's own folder.
fn sha256(text: &str) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
        0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
        0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
        0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
        0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
        0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
        0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut state: [u32; 8] =
        [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let mut bytes = text.as_bytes().to_vec();
    let bits = (bytes.len() as u64).wrapping_mul(8);
    bytes.push(0x80);
    while bytes.len() % 64 != 56 {
        bytes.push(0);
    }
    bytes.extend_from_slice(&bits.to_be_bytes());
    for block in bytes.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in block.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut h] = state;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let choice = (e & f) ^ (!e & g);
            let t1 = h.wrapping_add(s1).wrapping_add(choice).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let most = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(most);
            (h, g, f, e, d, c, b, a) = (g, f, e, d.wrapping_add(t1), c, b, a, t1.wrapping_add(t2));
        }
        for (kept, now) in state.iter_mut().zip([a, b, c, d, e, f, g, h]) {
            *kept = kept.wrapping_add(now);
        }
    }
    state.iter().map(|word| format!("{word:08x}")).collect()
}

/// The folder each of Gemini's project folders is for: from the folder's own `.project_root`, from
/// `projects.json`, or, for an older one named after a hash, from the known folders it is the hash of.
fn folders(home: &Path, known: &[PathBuf]) -> Result<Vec<(PathBuf, String)>> {
    let root = home.join("tmp");
    let registered: HashMap<String, String> = std::fs::read_to_string(home.join("projects.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .and_then(|value| value.get("projects").and_then(Value::as_object).cloned())
        .map(|projects| {
            projects.into_iter().filter_map(|(folder, short)| Some((short.as_str()?.to_string(), folder))).collect()
        })
        .unwrap_or_default();
    let hashed: HashMap<String, String> = known
        .iter()
        .map(|folder| folder.to_string_lossy().into_owned())
        .map(|folder| (sha256(&folder), folder))
        .collect();
    let mut found = Vec::new();
    for dir in std::fs::read_dir(&root).with_context(|| format!("Could not read {}", root.display()))?.flatten() {
        let dir = dir.path();
        if !dir.join("chats").is_dir() {
            continue;
        }
        let name = dir.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let marked = std::fs::read_to_string(dir.join(".project_root")).ok().map(|text| text.trim().to_string());
        let folder = marked
            .filter(|folder| !folder.is_empty())
            .or_else(|| registered.get(&name).cloned())
            .or_else(|| hashed.get(&name).cloned());
        if let Some(folder) = folder {
            found.push((dir.join("chats"), folder));
        }
    }
    Ok(found)
}

/// The files of the conversations in one project's `chats`: not those of helpers, which lie in folders inside.
fn chats(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else { return vec![] };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.is_file()
                && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("session-"))
                && path.extension().is_some_and(|ending| ending == "jsonl" || ending == "json")
        })
        .collect();
    files.sort();
    files
}

/// Every conversation Gemini CLI keeps whose folder is known, each as a list shows it. `None` when
/// it keeps none here. `known` are the folders an older Gemini's hashed names are matched against.
pub(super) fn list(home: &Path, known: &[PathBuf]) -> Result<Option<Vec<(PathBuf, Found)>>> {
    if !home.join("tmp").is_dir() {
        return Ok(None);
    }
    let mut files = Vec::new();
    for (dir, folder) in folders(home, known)? {
        files.extend(chats(&dir).into_iter().map(|file| (file, folder.clone())));
    }
    let folder_of: HashMap<PathBuf, String> = files.iter().cloned().collect();
    let paths = files.into_iter().map(|(file, _)| file).collect();
    Ok(Some(peek_all(paths, |path| peek(path, folder_of.get(path)?))))
}

/// The file of a conversation, by its id, and the folder it worked in. Its name holds the first
/// eight signs of the id; the id itself is read from it.
pub(super) fn find(home: &Path, session: &str, known: &[PathBuf]) -> Option<(PathBuf, String)> {
    let short: String = session.chars().take(8).collect();
    for (dir, folder) in folders(home, known).ok()? {
        for file in chats(&dir) {
            if !file.file_name().is_some_and(|name| name.to_string_lossy().contains(&short)) {
                continue;
            }
            if peek(&file, &folder).is_some_and(|found| found.id == session) {
                return Some((file, folder));
            }
        }
    }
    None
}

/// What a tool answered, as text: what it gave the model.
fn answer_of(result: &Value) -> String {
    let text = match result {
        Value::Array(parts) => parts.iter().map(answer_of).collect::<Vec<_>>().join("\n"),
        Value::Object(part) => match part.get("functionResponse").and_then(|answer| answer.get("response")) {
            Some(response) => match response.get("output").or_else(|| response.get("error")) {
                Some(Value::String(text)) => text.clone(),
                Some(other) => other.to_string(),
                None => response.to_string(),
            },
            None => part.get("text").and_then(Value::as_str).unwrap_or_default().to_string(),
        },
        Value::String(text) => text.clone(),
        _ => String::new(),
    };
    text.trim_end().to_string()
}

/// How a command of Gemini ended, from what it answered: "Exit Code: N" when it was not 0, and its
/// output alone ("Output: …", no code, no signal) when it was. Left running, it has not ended.
fn ended(answer: &str, status: &str, background: bool) -> Option<Value> {
    let line = |start: &str| answer.lines().find_map(|line| line.trim().strip_prefix(start).map(str::trim));
    if let Some(code) = line("Exit Code:").and_then(|code| code.parse::<i64>().ok()) {
        return Some(json!({ "passed": code == 0, "code": code }));
    }
    let output_only =
        answer.trim_start().starts_with("Output:") && line("Signal:").is_none() && line("Error:").is_none();
    (status == "success" && output_only && !background).then(|| json!({ "passed": true, "code": 0 }))
}

/// A tool call of Gemini, and its answer, as the conversation shows the calls of any agent.
fn calls(call: &Value) -> (Value, Value, Option<Value>) {
    let id = call.get("id").and_then(Value::as_str).unwrap_or_default();
    let name = call.get("name").and_then(Value::as_str).unwrap_or("tool");
    let given = call.get("args").cloned().unwrap_or_else(|| json!({}));
    let word = |key: &str| given.get(key).and_then(Value::as_str);
    let path = word("file_path").or_else(|| word("absolute_path"));
    let file = path.and_then(|path| Path::new(path).file_name()).map(|name| name.to_string_lossy().into_owned());
    let named = |what: &str| format!("{what} {}", file.clone().unwrap_or_default()).trim().to_string();
    let (title, kind) = match name {
        "run_shell_command" => {
            (format!("`{}`", word("command").unwrap_or("").chars().take(400).collect::<String>()), "execute")
        }
        "replace" => (named("Edit"), "edit"),
        "write_file" => (named("Write"), "edit"),
        "read_file" => (named("Read"), "read"),
        "read_many_files" => ("Read files".to_string(), "read"),
        "glob" | "grep_search" | "search_file_content" | "list_directory" | "google_web_search" => {
            (call.get("displayName").and_then(Value::as_str).unwrap_or(name).to_string(), "search")
        }
        "web_fetch" => ("Fetch".to_string(), "fetch"),
        _ => (call.get("displayName").and_then(Value::as_str).unwrap_or(name).to_string(), "other"),
    };
    let mut asked = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": id,
        "status": "pending",
        "title": title,
        "kind": kind,
        "rawInput": given,
        "content": [],
        "_meta": { "gemini": { "toolName": name } }
    });
    if let Some(path) = path {
        asked["locations"] = json!([{ "path": path }]);
    }
    let status = call.get("status").and_then(Value::as_str).unwrap_or_default();
    let answer = answer_of(call.get("result").unwrap_or(&Value::Null));
    let done = status == "success";
    let update = json!({
        "sessionUpdate": "tool_call_update",
        "toolCallId": id,
        "status": if done { "completed" } else { "failed" },
        "_meta": { "gemini": { "toolName": name } },
        "content": [{ "type": "content", "content": { "type": "text", "text": cut(answer.clone()) } }]
    });
    let step = match kind {
        "execute" => {
            let background = given.get("is_background").and_then(Value::as_bool) == Some(true);
            ended(&answer, status, background).map(|ended| json!({ "ended": ended }))
        }
        // Gemini's own count of the lines its change made, or, for a file it wrote anew, every line.
        "edit" if done => {
            let shown = call.get("resultDisplay").unwrap_or(&Value::Null);
            let stat = |key: &str| shown.pointer(&format!("/diffStat/{key}")).and_then(Value::as_u64);
            let counted = match (stat("model_added_lines"), stat("model_removed_lines")) {
                (Some(added), Some(removed)) => Some((added as usize, removed as usize)),
                _ if shown.get("isNewFile").and_then(Value::as_bool) == Some(true)
                    || shown.get("originalContent") == Some(&Value::Null) =>
                {
                    shown.get("newContent").and_then(Value::as_str).map(|text| (text.lines().count(), 0))
                }
                _ => None,
            };
            counted.zip(path).map(
                |((added, removed), path)| json!({ "lines": [{ "path": path, "added": added, "removed": removed }] }),
            )
        }
        _ => None,
    };
    (asked, update, step)
}

/// Reads a conversation whole and turns it into the events of a task.
pub(super) fn read(path: &Path, cwd: &str) -> Result<Conversation> {
    let record = record(path)?;
    let session = record
        .about
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("That conversation does not say its name"))?;
    if record.is_helper() {
        bail!("That conversation is one Gemini had with a helper of its own");
    }
    let mut turns = Turns::default();
    turns.saw(time_of(record.about.get("startTime")));
    let mut model = None;
    for message in record.messages() {
        turns.saw(time_of(message.get("timestamp")));
        match message.get("type").and_then(Value::as_str) {
            Some("user") => turns.user(&said(message)),
            Some("gemini") => {
                if let Some(name) = message.get("model").and_then(Value::as_str).filter(|name| !name.is_empty()) {
                    model = Some(name.to_string());
                }
                turns.words(&text_of(message.get("content").unwrap_or(&Value::Null)));
                for call in message.get("toolCalls").and_then(Value::as_array).into_iter().flatten() {
                    let (asked, answered, step) = calls(call);
                    turns.update(asked, None);
                    turns.update(answered, step);
                }
            }
            _ => {}
        }
    }
    let (title, started_at, events) = turns.done()?;
    Ok(Conversation {
        agent: AGENT,
        session: session.to_string(),
        cwd: cwd.to_string(),
        title,
        started_at,
        model,
        branch: None,
        events,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(id: &str, at: &str, kind: &str, content: Value) -> Value {
        json!({ "id": id, "timestamp": at, "type": kind, "content": content })
    }

    /// A conversation in the shape Gemini CLI writes them, line by line, made up here.
    fn lines() -> Vec<String> {
        let mut answer = message("m2", "2026-12-02T09:00:05.000Z", "gemini", json!([{ "text": "Let me look." }]));
        answer["model"] = json!("gemini-2.5-pro");
        answer["toolCalls"] = json!([
            { "id": "c1", "name": "run_shell_command", "args": { "command": "npm test" }, "status": "success",
              "timestamp": "2026-12-02T09:00:06.000Z",
              "result": [{ "functionResponse": { "id": "c1", "name": "run_shell_command",
                  "response": { "output": "Output: 1 failed\nExit Code: 1\nProcess Group PGID: 7" } } }] },
            { "id": "c2", "name": "replace", "args": { "file_path": "/w/shop/src/cart.ts", "old_string": "a", "new_string": "b" },
              "status": "success", "timestamp": "2026-12-02T09:00:07.000Z",
              "resultDisplay": { "fileDiff": "…", "fileName": "cart.ts", "filePath": "/w/shop/src/cart.ts", "originalContent": "a", "newContent": "b",
                  "diffStat": { "model_added_lines": 3, "model_removed_lines": 1, "model_added_chars": 0, "model_removed_chars": 0,
                      "user_added_lines": 0, "user_removed_lines": 0, "user_added_chars": 0, "user_removed_chars": 0 } } },
            { "id": "c3", "name": "run_shell_command", "args": { "command": "npm test" }, "status": "success",
              "timestamp": "2026-12-02T09:00:09.000Z",
              "result": [{ "functionResponse": { "id": "c3", "name": "run_shell_command", "response": { "output": "Output: 4 passed\nProcess Group PGID: 8" } } }] }
        ]);
        let rows = [
            json!({ "sessionId": "5f0c3a1e-2b4d-4e6f-8a9b-1c2d3e4f5a6b", "projectHash": "h", "startTime": "2026-12-02T09:00:00.000Z",
                "lastUpdated": "2026-12-02T09:00:00.000Z", "kind": "main" }),
            message("m0", "2026-12-02T09:00:01.000Z", "user", json!("/stats")),
            {
                let mut first = message(
                    "m1",
                    "2026-12-02T09:00:02.000Z",
                    "user",
                    json!([{ "text": "Why is the cart slow?\n--- Content from referenced files ---\n…" }]),
                );
                first["displayContent"] = json!("Why is the cart slow?");
                first
            },
            message("m2", "2026-12-02T09:00:05.000Z", "gemini", json!([{ "text": "Thinking", "thought": true }])),
            // Written again by its id: it takes the place of the one before.
            answer,
            message("m3", "2026-12-02T09:01:00.000Z", "user", json!("Try another way")),
            message("m4", "2026-12-02T09:01:05.000Z", "gemini", json!("A way that went wrong")),
            json!({ "$rewindTo": "m3" }),
            message("m5", "2026-12-02T09:02:00.000Z", "user", json!("Fix it")),
            message("m6", "2026-12-02T09:02:30.000Z", "gemini", json!("Fixed.")),
            json!({ "$patch": { "id": "m6", "content": "Fixed: it asks once now." } }),
            json!({ "$set": { "lastUpdated": "2026-12-02T09:03:00.000Z" } }),
        ];
        rows.iter().map(Value::to_string).collect()
    }

    fn written(name: &str, file: &str, text: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-gemini-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join(file);
        std::fs::write(&path, text).unwrap();
        path
    }

    #[test]
    fn a_conversation_of_gemini_is_listed_by_what_the_user_typed() {
        let file = written("peek", "session-2026-12-02T09-00-5f0c3a1e.jsonl", &(lines().join("\n") + "\n"));
        let found = peek(&file, "/w/shop").unwrap();
        assert_eq!(
            (found.id.as_str(), found.title.as_str()),
            ("5f0c3a1e-2b4d-4e6f-8a9b-1c2d3e4f5a6b", "Why is the cart slow?")
        );
        assert_eq!((found.cwd.as_str(), found.branch.as_deref(), found.agent), ("/w/shop", None, "gemini"));
        assert_eq!(found.last_at, crate::hosts::parse_time("2026-12-02T09:03:00Z"));

        // A helper's conversation is not listed.
        let helper = lines().join("\n").replace("\"kind\":\"main\"", "\"kind\":\"subagent\"");
        assert!(peek(&written("helper", "session-x.jsonl", &helper), "/w/shop").is_none());

        // An older Gemini wrote the conversation whole, as one JSON.
        let whole = json!({ "sessionId": "abc", "projectHash": "h", "startTime": "2026-12-01T08:00:00.000Z", "lastUpdated": "2026-12-01T08:10:00.000Z",
            "messages": [message("a", "2026-12-01T08:00:00.000Z", "user", json!("Rename the limiter")),
                         message("b", "2026-12-01T08:09:00.000Z", "gemini", json!("Renamed."))] });
        let old = peek(&written("whole", "session-2026-12-01T08-00-abc.json", &whole.to_string()), "/w/shop").unwrap();
        assert_eq!(
            (old.title.as_str(), old.last_at),
            ("Rename the limiter", crate::hosts::parse_time("2026-12-01T08:09:00Z"))
        );
    }

    #[test]
    fn a_conversation_of_gemini_becomes_words_and_calls_as_gemini_reads_it_back() {
        let file = written("read", "session-2026-12-02T09-00-5f0c3a1e.jsonl", &lines().join("\n"));
        let conversation = read(&file, "/w/shop").unwrap();
        assert_eq!((conversation.model.as_deref(), conversation.cwd.as_str()), (Some("gemini-2.5-pro"), "/w/shop"));
        let said: Vec<String> = conversation
            .events
            .iter()
            .filter_map(|(_, event)| match event["type"].as_str() {
                Some("user_message") => Some(format!("you: {}", event["text"].as_str()?)),
                Some("update") if event["update"]["sessionUpdate"] == "agent_message_chunk" => {
                    Some(format!("gemini: {}", event["update"]["content"]["text"].as_str()?))
                }
                Some("update") => Some(format!(
                    "{}: {}",
                    event["update"]["sessionUpdate"].as_str()?,
                    event["update"]["toolCallId"].as_str()?
                )),
                _ => None,
            })
            .collect();
        assert_eq!(
            said,
            [
                "you: Why is the cart slow?",
                "gemini: Let me look.",
                "tool_call: c1",
                "tool_call_update: c1",
                "tool_call: c2",
                "tool_call_update: c2",
                "tool_call: c3",
                "tool_call_update: c3",
                "you: Fix it",
                "gemini: Fixed: it asks once now.",
            ],
            "the command, the words taken back and the thought are not in it; a message written again or patched is as it ended"
        );
        let steps: Vec<&Value> = conversation.events.iter().filter_map(|(_, event)| event.get("step")).collect();
        assert_eq!(
            steps,
            vec![
                &json!({ "ended": { "passed": false, "code": 1 } }),
                &json!({ "lines": [{ "path": "/w/shop/src/cart.ts", "added": 3, "removed": 1 }] }),
                &json!({ "ended": { "passed": true, "code": 0 } }),
            ]
        );
        assert_eq!(conversation.started_at, crate::hosts::parse_time("2026-12-02T09:00:00Z"));
    }

    #[test]
    fn the_folder_of_gemini_s_own_is_found_by_its_mark_its_list_or_its_hash() {
        assert_eq!(sha256(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let home = std::env::temp_dir().join(format!("ae-gemini-home-{}", std::process::id()));
        let made = |name: &str| {
            let dir = home.join("tmp").join(name).join("chats");
            std::fs::create_dir_all(&dir).unwrap();
            dir
        };
        made("shop");
        std::fs::write(home.join("tmp/shop/.project_root"), "/w/shop\n").unwrap();
        made("cart-1");
        std::fs::write(home.join("projects.json"), json!({ "projects": { "/w/cart": "cart-1" } }).to_string()).unwrap();
        made(&sha256("/w/old"));
        made(&sha256("/w/unknown"));
        let mut found: Vec<String> =
            folders(&home, &[PathBuf::from("/w/old")]).unwrap().into_iter().map(|(_, folder)| folder).collect();
        found.sort();
        assert_eq!(found, ["/w/cart", "/w/old", "/w/shop"], "a hash of a folder nobody knows says nothing");
        std::fs::remove_dir_all(&home).unwrap();
    }
}
