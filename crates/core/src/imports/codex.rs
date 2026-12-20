//! The conversations of Codex.
//!
//! Codex keeps each conversation ("rollout") as a file of lines under
//! `~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<id>.jsonl` (`$CODEX_HOME` instead of
//! `~/.codex` when that is set). Every line has a `timestamp`, a `type` and a `payload`:
//!
//! - `session_meta`: the conversation's `id`, the folder it ran in (`cwd`), when it began, and, from
//!   git, the `branch` it was on. A helper Codex started for itself says so in `source`
//!   (`{ "subagent": … }`), `thread_source` or `parent_thread_id`: such a one is not listed.
//! - `turn_context`: the model and folder of the turn that begins.
//! - `event_msg`: what was shown, `user_message` (the user's words as they typed them) and
//!   `agent_message` (the agent's) among them.
//! - `response_item`: what went to the model and came back: `message` (the user's words wrapped in
//!   what the program adds, `<environment_context>` and such, and the agent's), and the tool calls,
//!   `function_call` (its `arguments` a JSON text), `custom_tool_call` (its `input` a text, the
//!   patch of `apply_patch`), `local_shell_call`, and their answers `function_call_output` and
//!   `custom_tool_call_output` by `call_id`.
//!
//! How a command ended is in its answer: `{"output": …, "metadata": {"exit_code": N}}`, or a line
//! "Exit code: N" or "Process exited with code N" in the text, or an `exec_command_end` event.

use super::{Conversation, Found, HEAD, Turns, cut, peek_all, piece, title_of};
use anyhow::{Context, Result, anyhow};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead as _, Read as _};
use std::path::{Path, PathBuf};

pub(super) const AGENT: &str = "codex";

fn time_of(row: &Value) -> Option<u64> {
    let text = row.get("timestamp").and_then(Value::as_str)?;
    Some(crate::hosts::parse_time(text)).filter(|at| *at > 0)
}

fn kind_of(row: &Value) -> (&str, &str) {
    let outer = row.get("type").and_then(Value::as_str).unwrap_or_default();
    let inner = row.pointer("/payload/type").and_then(Value::as_str).unwrap_or_default();
    (outer, inner)
}

/// A conversation Codex had with itself: a helper it started, or one that reviews another's step.
fn is_helper(meta: &Value) -> bool {
    meta.pointer("/source/subagent").is_some()
        || meta.get("parent_thread_id").is_some_and(|parent| !parent.is_null())
        || meta.get("thread_source").and_then(Value::as_str).is_some_and(|source| source != "user")
}

/// Whether text the user line holds is what the program put there for the model alone: a block
/// such as `<environment_context>…</environment_context>`, or the instructions of `AGENTS.md`.
fn is_wrapped(text: &str) -> bool {
    let text = text.trim();
    if text.starts_with("# AGENTS.md instructions") {
        return true;
    }
    let Some(rest) = text.strip_prefix('<') else { return false };
    let name: String = rest.chars().take_while(|sign| sign.is_ascii_lowercase() || *sign == '_').collect();
    !name.is_empty() && rest[name.len()..].starts_with('>') && text.ends_with(&format!("</{name}>"))
}

/// The text of a `message` item: its `input_text` or `output_text` parts.
fn message_text(payload: &Value) -> String {
    let parts: Vec<&str> = payload
        .get("content")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|part| matches!(part.get("type").and_then(Value::as_str), Some("input_text" | "output_text" | "text")))
        .filter_map(|part| part.get("text").and_then(Value::as_str))
        .filter(|text| !is_wrapped(text))
        .collect();
    parts.join("\n").trim().to_string()
}

/// What a list needs to know of one conversation, read from its start and its end only.
pub(super) fn peek(path: &Path) -> Option<Found> {
    let mut file = std::fs::File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let (mut id, mut cwd, mut started, mut branch, mut title) = (None, None, None, None, String::new());
    let mut lines = std::io::BufReader::new(&mut file).take(HEAD);
    let mut line = Vec::new();
    loop {
        line.clear();
        if lines.read_until(b'\n', &mut line).ok()? == 0 {
            break;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&line) else { continue };
        let payload = row.get("payload").unwrap_or(&Value::Null);
        match kind_of(&row) {
            ("session_meta", _) => {
                if is_helper(payload) {
                    return None;
                }
                id = id.or_else(|| payload.get("id").and_then(Value::as_str).map(str::to_string));
                cwd = cwd.or_else(|| payload.get("cwd").and_then(Value::as_str).map(str::to_string));
                started = started.or_else(|| time_of(payload)).or_else(|| time_of(&row));
                branch = branch.or_else(|| payload.pointer("/git/branch").and_then(Value::as_str).map(str::to_string));
            }
            ("turn_context", _) => {
                cwd = cwd.or_else(|| payload.get("cwd").and_then(Value::as_str).map(str::to_string));
            }
            ("event_msg", "user_message") if title.is_empty() => {
                title = title_of(payload.get("message").and_then(Value::as_str).unwrap_or_default());
            }
            ("response_item", "message")
                if title.is_empty() && payload.get("role").and_then(Value::as_str) == Some("user") =>
            {
                title = title_of(&message_text(payload));
            }
            _ => {}
        }
        started = started.or_else(|| time_of(&row));
        if !title.is_empty() && id.is_some() && cwd.is_some() {
            break;
        }
    }
    if title.is_empty() {
        return None;
    }
    let tail = piece(&mut file, length.saturating_sub(super::TAIL), super::TAIL)?;
    let last = tail
        .lines()
        .rev()
        .filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
        .find_map(|row| time_of(&row));
    let (id, cwd, started_at) = (id?, cwd?, started?);
    Some(Found {
        agent: AGENT,
        id,
        title,
        started_at,
        last_at: last.unwrap_or(started_at).max(started_at),
        folder_there: Path::new(&cwd).is_dir(),
        cwd,
        branch: branch.filter(|name| !name.is_empty() && name != "HEAD"),
        task_id: None,
        task_title: None,
        project_id: None,
    })
}

/// The files of the conversations, wherever under `sessions` they are.
fn rollouts(root: &Path, depth: usize, files: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(root) else { return };
    for path in entries.flatten().map(|entry| entry.path()) {
        if path.is_dir() && depth < 4 {
            rollouts(&path, depth + 1, files);
        } else if path.is_file()
            && path.extension().is_some_and(|ending| ending == "jsonl")
            && path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("rollout-"))
        {
            files.push(path);
        }
    }
}

/// Every conversation Codex keeps, each as a list shows it. `None` when Codex keeps none here.
pub(super) fn list(home: &Path) -> Result<Option<Vec<(PathBuf, Found)>>> {
    let root = home.join("sessions");
    if !root.is_dir() {
        return Ok(None);
    }
    // The top is read here so that a folder that cannot be read says so, rather than having nothing.
    std::fs::read_dir(&root).with_context(|| format!("Could not read {}", root.display()))?;
    let mut files = Vec::new();
    rollouts(&root, 0, &mut files);
    files.sort();
    Ok(Some(peek_all(files, peek)))
}

/// The file of a conversation, by its id: its name ends with it.
pub(super) fn find(home: &Path, session: &str) -> Option<PathBuf> {
    let mut files = Vec::new();
    rollouts(&home.join("sessions"), 0, &mut files);
    let ending = format!("-{session}.jsonl");
    files.into_iter().find(|path| path.file_name().is_some_and(|name| name.to_string_lossy().ends_with(&ending)))
}

/// How a command ended, as the text of its answer says: the exit code, and the text without the
/// JSON it may be wrapped in.
fn answered(output: &Value) -> (String, Option<i64>) {
    let text = match output {
        Value::String(text) => text.clone(),
        Value::Array(parts) => {
            parts.iter().filter_map(|part| part.get("text").and_then(Value::as_str)).collect::<Vec<_>>().join("\n")
        }
        Value::Object(_) => output
            .get("content")
            .or_else(|| output.get("output"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        _ => String::new(),
    };
    // The answer of a command of older Codex: `{"output": "...", "metadata": {"exit_code": 0, ...}}`.
    if text.starts_with('{')
        && let Ok(wrapped) = serde_json::from_str::<Value>(&text)
        && let Some(inner) = wrapped.get("output").and_then(Value::as_str)
    {
        let code = wrapped.pointer("/metadata/exit_code").and_then(Value::as_i64);
        return (inner.to_string(), code);
    }
    let code = text.lines().take(8).find_map(|line| {
        let line = line.trim();
        line.strip_prefix("Exit code: ")
            .or_else(|| line.strip_prefix("Process exited with code "))
            .and_then(|code| code.trim().parse::<i64>().ok())
    });
    (text, code)
}

/// What a patch of `apply_patch` changes: each file, as it names it, with the lines it adds and
/// takes out. A file it deletes is named with no count: the patch does not hold its lines.
pub(super) fn patched(patch: &str) -> Vec<(String, Option<(usize, usize)>)> {
    let mut files: Vec<(String, Option<(usize, usize)>)> = Vec::new();
    for line in patch.lines() {
        let header = |prefix: &str| line.strip_prefix(prefix).map(str::trim).map(str::to_string);
        if let Some(path) = header("*** Add File: ").or_else(|| header("*** Update File: ")) {
            files.push((path, Some((0, 0))));
        } else if let Some(path) = header("*** Delete File: ") {
            files.push((path, None));
        } else if let Some(path) = header("*** Move to: ") {
            if let Some(last) = files.last_mut() {
                last.0 = path;
            }
        } else if line.starts_with("***") || line.starts_with("@@") {
            continue;
        } else if let Some((_, Some((added, removed)))) = files.last_mut() {
            if line.starts_with('+') {
                *added += 1;
            } else if line.starts_with('-') {
                *removed += 1;
            }
        }
    }
    files
}

/// A path as an agent named it, made whole from the folder it worked in, with the slashes the folder
/// is written with. On Windows Codex works in `C:\w\shop` and its patches name `src/cart.ts`: joined
/// as they are, the two make `C:\w\shop\src/cart.ts`, which no other agent writes.
fn whole(path: &str, cwd: &str) -> String {
    whole_on(path, cwd, cfg!(windows))
}

/// [`whole`] on Windows, where `\` parts a path as `/` does, or on another system, where `\` is part
/// of a name.
fn whole_on(path: &str, cwd: &str, windows: bool) -> String {
    if cwd.is_empty() || Path::new(path).is_absolute() || Path::new(path).has_root() {
        return path.to_string();
    }
    let slashes: &[char] = if windows { &['/', '\\'] } else { &['/'] };
    let slash = if windows && cwd.contains('\\') { '\\' } else { '/' };
    let mut whole = cwd.trim_end_matches(slashes).to_string();
    for part in path.split(slashes).filter(|part| !part.is_empty() && *part != ".") {
        whole.push(slash);
        whole.push_str(part);
    }
    whole
}

/// A command given as its words: `["bash", "-lc", "npm test"]` is `npm test`.
fn command_of(words: &[Value]) -> String {
    let words: Vec<&str> = words.iter().filter_map(Value::as_str).collect();
    match words.as_slice() {
        [shell, flag, script] if ["bash", "sh", "zsh"].contains(shell) && ["-lc", "-c"].contains(flag) => {
            script.to_string()
        }
        _ => words.join(" "),
    }
}

/// What is kept of a call until its answer comes.
struct Asked {
    name: String,
    kind: &'static str,
    /// The files a patch changes, with what it adds and takes out of each.
    files: Vec<(String, Option<(usize, usize)>)>,
}

/// A tool call of Codex as the conversation shows the calls of any agent.
fn call(name: &str, input: &Value, id: &str, cwd: &str) -> (Value, Asked) {
    let word = |key: &str| input.get(key).and_then(Value::as_str);
    let workdir = word("workdir").unwrap_or(cwd).to_string();
    let command = match name {
        "shell" | "container.exec" | "local_shell" => {
            input.get("command").and_then(Value::as_array).map(|words| command_of(words))
        }
        "shell_command" => word("command").map(str::to_string),
        "exec_command" => word("cmd").map(str::to_string),
        _ => None,
    };
    let patch = match name {
        "apply_patch" => input.as_str().or_else(|| word("input")).or_else(|| word("patch")),
        _ => None,
    };
    let mut asked = Asked { name: name.to_string(), kind: "other", files: vec![] };
    let mut locations = Vec::new();
    let title = if let Some(command) = command {
        asked.kind = "execute";
        format!("`{}`", command.chars().take(400).collect::<String>())
    } else if let Some(patch) = patch {
        asked.kind = "edit";
        asked.files = patched(patch).into_iter().map(|(path, lines)| (whole(&path, &workdir), lines)).collect();
        locations = asked.files.iter().map(|(path, _)| json!({ "path": path })).collect();
        let named: Vec<String> = asked
            .files
            .iter()
            .filter_map(|(path, _)| Path::new(path).file_name())
            .map(|name| name.to_string_lossy().into_owned())
            .collect();
        match named.as_slice() {
            [] => "Edit".to_string(),
            [one] => format!("Edit {one}"),
            [one, rest @ ..] => format!("Edit {one} and {} more", rest.len()),
        }
    } else if name == "view_image" {
        asked.kind = "read";
        format!(
            "Look at {}",
            word("path").and_then(|path| Path::new(path).file_name()?.to_str()).unwrap_or("a picture")
        )
    } else if name == "update_plan" {
        asked.kind = "think";
        "Plan".to_string()
    } else {
        name.to_string()
    };
    let mut update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": id,
        "status": "pending",
        "title": title,
        "kind": asked.kind,
        "rawInput": input,
        "content": [],
        "_meta": { "codex": { "toolName": name } }
    });
    if !locations.is_empty() {
        update["locations"] = json!(locations);
    }
    (update, asked)
}

/// Reads a conversation whole and turns it into the events of a task.
pub(super) fn read(path: &Path) -> Result<Conversation> {
    let file = std::fs::File::open(path).with_context(|| format!("Could not read {}", path.display()))?;
    let rows: Vec<Value> = std::io::BufReader::new(file)
        .split(b'\n')
        .map_while(Result::ok)
        .filter_map(|line| serde_json::from_slice::<Value>(&line).ok())
        .collect();
    // Newer Codex writes the words of both sides twice: as shown (`event_msg`) and as sent to the model
    // (`response_item`). The shown ones are taken when there are any: they are what was typed.
    let shown = |what: &str| rows.iter().any(|row| kind_of(row) == ("event_msg", what));
    let (users_shown, agents_shown) = (shown("user_message"), shown("agent_message"));
    // How commands and patches ended, when Codex wrote it down apart from their answers.
    let mut codes: HashMap<String, i64> = HashMap::new();
    let mut applied: HashMap<String, bool> = HashMap::new();
    for row in &rows {
        let payload = row.get("payload").unwrap_or(&Value::Null);
        let call_id = payload.get("call_id").and_then(Value::as_str).unwrap_or_default().to_string();
        match kind_of(row) {
            ("event_msg", "exec_command_end") => {
                if let Some(code) = payload.get("exit_code").and_then(Value::as_i64) {
                    codes.insert(call_id, code);
                }
            }
            ("event_msg", "patch_apply_end") => {
                if let Some(success) = payload.get("success").and_then(Value::as_bool) {
                    applied.insert(call_id, success);
                }
            }
            _ => {}
        }
    }

    let mut turns = Turns::default();
    let mut asked: HashMap<String, Asked> = HashMap::new();
    let (mut session, mut cwd, mut model, mut branch) =
        (None::<String>, None::<String>, None::<String>, None::<String>);
    for row in &rows {
        let payload = row.get("payload").unwrap_or(&Value::Null);
        turns.saw(time_of(row));
        let text = |key: &str| payload.get(key).and_then(Value::as_str).unwrap_or_default();
        match kind_of(row) {
            ("session_meta", _) => {
                session = session.or_else(|| payload.get("id").and_then(Value::as_str).map(str::to_string));
                cwd = cwd.or_else(|| payload.get("cwd").and_then(Value::as_str).map(str::to_string));
                branch = branch.or_else(|| payload.pointer("/git/branch").and_then(Value::as_str).map(str::to_string));
            }
            ("turn_context", _) => {
                cwd = cwd.or_else(|| payload.get("cwd").and_then(Value::as_str).map(str::to_string));
                if let Some(name) = payload.get("model").and_then(Value::as_str).filter(|name| !name.is_empty()) {
                    model = Some(name.to_string());
                }
            }
            // Newer Codex says which model a conversation runs on as its settings are set.
            ("event_msg", "thread_settings_applied") => {
                let named = payload.pointer("/thread_settings/model").and_then(Value::as_str);
                if let Some(name) = named.filter(|name| !name.is_empty()) {
                    model = Some(name.to_string());
                }
            }
            ("event_msg", "user_message") if users_shown => turns.user(text("message")),
            ("event_msg", "agent_message") if agents_shown => turns.words(text("message")),
            ("response_item", "message") => match payload.get("role").and_then(Value::as_str) {
                Some("user") if !users_shown => turns.user(&message_text(payload)),
                Some("assistant") if !agents_shown => turns.words(&message_text(payload)),
                _ => {}
            },
            ("response_item", kind @ ("function_call" | "custom_tool_call" | "local_shell_call")) => {
                let id =
                    payload.get("call_id").or_else(|| payload.get("id")).and_then(Value::as_str).unwrap_or_default();
                let (name, input) = match kind {
                    "function_call" => {
                        let given = text("arguments");
                        (text("name"), serde_json::from_str::<Value>(given).unwrap_or_else(|_| json!(given)))
                    }
                    "custom_tool_call" => (text("name"), json!(text("input"))),
                    _ => ("local_shell", payload.get("action").cloned().unwrap_or(Value::Null)),
                };
                let (update, what) = call(name, &input, id, cwd.as_deref().unwrap_or_default());
                asked.insert(id.to_string(), what);
                turns.update(update, None);
            }
            ("response_item", "web_search_call") => {
                let id = text("id");
                let query = payload.pointer("/action/query").and_then(Value::as_str).unwrap_or_default();
                let title =
                    if query.is_empty() { "Search the web".to_string() } else { format!("Search the web: {query}") };
                let update = json!({ "sessionUpdate": "tool_call", "toolCallId": id, "status": "completed", "title": title,
                    "kind": "search", "rawInput": payload.get("action"), "content": [], "_meta": { "codex": { "toolName": "web_search" } } });
                turns.update(update, None);
            }
            ("response_item", "function_call_output" | "custom_tool_call_output") => {
                let id = text("call_id");
                let (said, code) = answered(payload.get("output").unwrap_or(&Value::Null));
                let code = code.or_else(|| codes.get(id).copied());
                let what = asked.remove(id);
                let name = what.as_ref().map_or("tool", |what| what.name.as_str());
                // A patch was made when Codex said so: its code, its account, or the "Success." it answers with.
                let made = what.as_ref().is_some_and(|what| what.kind == "edit")
                    && (code == Some(0)
                        || applied.get(id) == Some(&true)
                        || (code.is_none() && said.starts_with("Success")));
                let failed = code.is_some_and(|code| code != 0) || applied.get(id) == Some(&false);
                let update = json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": id,
                    "status": if failed { "failed" } else { "completed" },
                    "_meta": { "codex": { "toolName": name } },
                    "content": [{ "type": "content", "content": { "type": "text", "text": cut(said) } }]
                });
                let step = match &what {
                    Some(what) if what.kind == "execute" => {
                        code.map(|code| json!({ "ended": { "passed": code == 0, "code": code } }))
                    }
                    Some(what) if made => {
                        let lines: Vec<Value> = what
                            .files
                            .iter()
                            .filter_map(|(path, lines)| {
                                let (added, removed) = (*lines)?;
                                Some(json!({ "path": path, "added": added, "removed": removed }))
                            })
                            .collect();
                        (!lines.is_empty()).then(|| json!({ "lines": lines }))
                    }
                    _ => None,
                };
                turns.update(update, step);
            }
            _ => {}
        }
    }
    let (title, started_at, events) = turns.done()?;
    let session = session.ok_or_else(|| anyhow!("That conversation does not say its name"))?;
    let cwd = cwd.ok_or_else(|| anyhow!("That conversation does not say which folder it worked in"))?;
    Ok(Conversation {
        agent: AGENT,
        session,
        cwd,
        title,
        started_at,
        model,
        branch: branch.filter(|name| !name.is_empty() && name != "HEAD"),
        events,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One line of a conversation, in the shape Codex writes them.
    fn line(at: &str, kind: &str, payload: Value) -> String {
        json!({ "timestamp": at, "type": kind, "payload": payload }).to_string()
    }

    /// A conversation in the shape of the files of Codex, made up here.
    fn conversation() -> Vec<String> {
        let meta = json!({ "id": "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", "timestamp": "2026-12-01T10:00:00.000Z",
            "cwd": "/w/shop", "originator": "codex_cli_rs", "cli_version": "0.60.0", "source": "cli",
            "git": { "commit_hash": "abc", "branch": "fix/cart", "repository_url": "git@example.com:shop.git" } });
        let user_item = |text: &str| json!({ "type": "message", "role": "user", "content": [{ "type": "input_text", "text": text }] });
        vec![
            line("2026-12-01T10:00:00.000Z", "session_meta", meta),
            line(
                "2026-12-01T10:00:00.100Z",
                "response_item",
                user_item("<environment_context>\n  <cwd>/w/shop</cwd>\n</environment_context>"),
            ),
            line(
                "2026-12-01T10:00:01.000Z",
                "turn_context",
                json!({ "cwd": "/w/shop", "model": "gpt-5-codex", "approval_policy": "on-request" }),
            ),
            line("2026-12-01T10:00:01.100Z", "response_item", user_item("Why is the cart slow?")),
            line(
                "2026-12-01T10:00:01.100Z",
                "event_msg",
                json!({ "type": "user_message", "message": "Why is the cart slow?", "images": [] }),
            ),
            line(
                "2026-12-01T10:00:05.000Z",
                "response_item",
                json!({ "type": "reasoning", "summary": [], "encrypted_content": "…" }),
            ),
            line(
                "2026-12-01T10:00:06.000Z",
                "response_item",
                json!({ "type": "function_call", "name": "shell",
                "arguments": "{\"command\":[\"bash\",\"-lc\",\"npm test\"],\"workdir\":\"/w/shop\"}", "call_id": "call_1" }),
            ),
            line(
                "2026-12-01T10:00:09.000Z",
                "response_item",
                json!({ "type": "function_call_output", "call_id": "call_1",
                "output": "{\"output\":\"2 failed\\n\",\"metadata\":{\"exit_code\":1,\"duration_seconds\":2.5}}" }),
            ),
            line(
                "2026-12-01T10:00:10.000Z",
                "response_item",
                json!({ "type": "custom_tool_call", "status": "completed", "call_id": "call_2",
                "name": "apply_patch", "input": "*** Begin Patch\n*** Update File: src/cart.ts\n@@\n-const a = 1;\n+const a = 2;\n+const b = 3;\n*** Add File: src/new.ts\n+export {};\n*** End Patch\n" }),
            ),
            line(
                "2026-12-01T10:00:11.000Z",
                "response_item",
                json!({ "type": "custom_tool_call_output", "call_id": "call_2",
                "output": "Success. Updated the following files:\nM src/cart.ts\nA src/new.ts\n" }),
            ),
            line(
                "2026-12-01T10:00:12.000Z",
                "response_item",
                json!({ "type": "function_call", "name": "exec_command",
                "arguments": "{\"cmd\":\"npm test\"}", "call_id": "call_3" }),
            ),
            line(
                "2026-12-01T10:00:15.000Z",
                "response_item",
                json!({ "type": "function_call_output", "call_id": "call_3",
                "output": "Chunk ID: 1\nWall time: 2.1 seconds\nProcess exited with code 0\nOutput:\n4 passed" }),
            ),
            line(
                "2026-12-01T10:00:16.000Z",
                "response_item",
                json!({ "type": "message", "role": "assistant",
                "content": [{ "type": "output_text", "text": "It asks for every price twice." }] }),
            ),
            line(
                "2026-12-01T10:00:16.000Z",
                "event_msg",
                json!({ "type": "agent_message", "message": "It asks for every price twice." }),
            ),
            line("2026-12-01T10:00:16.500Z", "event_msg", json!({ "type": "token_count", "info": null })),
            line(
                "2026-12-01T10:05:00.000Z",
                "event_msg",
                json!({ "type": "user_message", "message": "Fix it", "images": [] }),
            ),
            line("2026-12-01T10:06:00.000Z", "event_msg", json!({ "type": "agent_message", "message": "Done." })),
        ]
    }

    fn written(name: &str, lines: &[String]) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-codex-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("rollout-2026-12-01T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl");
        std::fs::write(&file, lines.join("\n") + "\n").unwrap();
        file
    }

    #[test]
    fn a_conversation_of_codex_is_listed_by_what_the_user_typed_and_where() {
        let file = written("peek", &conversation());
        let found = peek(&file).unwrap();
        assert_eq!(found.id, "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
        assert_eq!(found.title, "Why is the cart slow?", "the program's own block is not the title");
        assert_eq!((found.cwd.as_str(), found.branch.as_deref()), ("/w/shop", Some("fix/cart")));
        assert_eq!(found.started_at, crate::hosts::parse_time("2026-12-01T10:00:00Z"));
        assert_eq!(found.last_at, crate::hosts::parse_time("2026-12-01T10:06:00Z"));
        assert_eq!(found.agent, "codex");

        // A helper Codex started for itself is not a conversation of the user's.
        let mut helper = conversation();
        helper[0] = line(
            "2026-12-01T10:00:00.000Z",
            "session_meta",
            json!({ "id": "x", "cwd": "/w/shop", "source": { "subagent": { "other": "review" } } }),
        );
        assert!(peek(&written("helper", &helper)).is_none());
        // Nor one nobody said anything in.
        assert!(peek(&written("silent", &conversation()[..3])).is_none());
        std::fs::remove_dir_all(file.parent().unwrap()).ok();
    }

    #[test]
    fn a_conversation_of_codex_becomes_words_calls_and_what_each_came_to() {
        let conversation = read(&written("read", &conversation())).unwrap();
        assert_eq!(conversation.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(conversation.title, "Why is the cart slow?");
        let kinds: Vec<String> = conversation
            .events
            .iter()
            .map(|(_, event)| match event["type"].as_str().unwrap() {
                "update" => event["update"]["sessionUpdate"].as_str().unwrap().to_string(),
                "state" => format!("state:{}", event["state"].as_str().unwrap()),
                other => other.to_string(),
            })
            .collect();
        assert_eq!(
            kinds,
            [
                "user_message",
                "state:running",
                "tool_call",
                "tool_call_update",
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
                "state:idle"
            ],
            "the words come once, though Codex wrote them twice; its own block and its thinking are left out"
        );
        let update = |n: usize| &conversation.events[n].1;
        assert_eq!(update(2)["update"]["title"], "`npm test`");
        assert_eq!(
            (update(3)["update"]["status"].as_str(), update(3)["step"].clone()),
            (Some("failed"), json!({ "ended": { "passed": false, "code": 1 } }))
        );
        assert_eq!(update(3)["update"]["content"][0]["content"]["text"], "2 failed\n");
        assert_eq!(update(4)["update"]["title"], "Edit cart.ts and 1 more");
        assert_eq!(
            update(4)["update"]["locations"],
            json!([{ "path": "/w/shop/src/cart.ts" }, { "path": "/w/shop/src/new.ts" }])
        );
        assert_eq!(
            update(5)["step"],
            json!({ "lines": [{ "path": "/w/shop/src/cart.ts", "added": 2, "removed": 1 }, { "path": "/w/shop/src/new.ts", "added": 1, "removed": 0 }] })
        );
        assert_eq!(update(7)["step"], json!({ "ended": { "passed": true, "code": 0 } }));
    }

    #[test]
    fn older_codex_without_shown_words_is_read_from_what_went_to_the_model() {
        let lines: Vec<String> = conversation().into_iter().filter(|line| !line.contains("\"event_msg\"")).collect();
        let conversation = read(&written("older", &lines)).unwrap();
        let said: Vec<&str> = conversation
            .events
            .iter()
            .filter_map(|(_, event)| event.get("text").or_else(|| event.pointer("/update/content/text")))
            .filter_map(Value::as_str)
            .collect();
        assert_eq!(said, ["Why is the cart slow?", "It asks for every price twice."]);
    }

    #[test]
    fn a_patch_names_each_file_with_the_lines_it_adds_and_takes_out() {
        let patch = "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@ fn a\n-x\n+y\n context\n*** Delete File: c.ts\n*** End Patch";
        assert_eq!(patched(patch), vec![("b.ts".to_string(), Some((1, 1))), ("c.ts".to_string(), None)]);
        assert!(is_wrapped("<user_instructions>\nbe brief\n</user_instructions>"));
        assert!(is_wrapped("# AGENTS.md instructions for /w\n\nx"));
        assert!(!is_wrapped("<b>bold</b> is wrong here") && !is_wrapped("Fix <div>"));
        assert_eq!(answered(&json!("Exit code: 2\nWall time: 1 s\nOutput:\nno")).1, Some(2));
        assert_eq!(
            answered(&json!([{ "type": "input_text", "text": "Script completed" }])),
            ("Script completed".into(), None)
        );
    }

    #[test]
    fn a_file_a_patch_names_is_made_whole_with_the_slashes_of_its_folder() {
        // On Windows: the folder as Codex says it, the file as its patch names it.
        assert_eq!(whole_on("src/cart.ts", r"C:\w\shop", true), r"C:\w\shop\src\cart.ts");
        assert_eq!(whole_on(r".\src\cart.ts", r"C:\w\shop\", true), r"C:\w\shop\src\cart.ts");
        assert_eq!(whole_on(r"src\cart.ts", "C:/w/shop", true), "C:/w/shop/src/cart.ts");
        assert_eq!(whole_on("src/cart.ts", "/w/shop", true), "/w/shop/src/cart.ts");
        // Elsewhere `\` is a letter of a name.
        assert_eq!(whole_on("./src/cart.ts", "/w/shop/", false), "/w/shop/src/cart.ts");
        assert_eq!(whole_on(r"src\cart.ts", "/w/shop", false), r"/w/shop/src\cart.ts");
        assert_eq!(whole_on("src/cart.ts", "/", false), "/src/cart.ts");
        // A path that is whole already stays as it is.
        assert_eq!(whole_on("/w/other/a.ts", "/w/shop", false), "/w/other/a.ts");
        // This system's own.
        let folder = if cfg!(windows) { r"C:\w\shop" } else { "/w/shop" };
        let file = if cfg!(windows) { r"C:\w\shop\src\cart.ts" } else { "/w/shop/src/cart.ts" };
        assert_eq!(whole("src/cart.ts", folder), file);
    }
}
