//! The conversations of Claude Code.
//!
//! Claude Code keeps each conversation as a file of lines under
//! `~/.claude/projects/<the folder it ran in, every sign a dash>/<session>.jsonl`: one line for
//! everything the user typed, the model said, a tool was asked and answered. Each line names the
//! folder it ran in (`cwd`), the branch that folder was on (`gitBranch`) and when (`timestamp`).
//! A helper agent's own conversation lies in a folder of its own beside the file, and its lines in
//! the file itself are marked `isSidechain`.

use super::{Conversation, Found, HEAD, Turns, cut, peek_all, piece, time_of, title_of};
use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead as _, Read as _};
use std::path::{Path, PathBuf};

/// What a list is told the agent is called.
pub(super) const AGENT: &str = "claude";

/// A line of such a file that is part of the conversation itself: not a helper agent's own
/// conversation, not a note of the program, not the summary that replaces an older part.
fn counts(row: &Value) -> bool {
    !["isSidechain", "isMeta", "isCompactSummary"]
        .iter()
        .any(|flag| row.get(*flag).and_then(Value::as_bool) == Some(true))
}

/// Text without what the program put into the user's message for the model alone.
pub(super) fn without_reminders(text: &str) -> String {
    let (open, close) = ("<system-reminder>", "</system-reminder>");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find(open) {
        out.push_str(&rest[..start]);
        match rest[start..].find(close) {
            Some(end) => rest = &rest[start + end + close.len()..],
            // One that never ends takes the rest with it.
            None => rest = "",
        }
    }
    out.push_str(rest);
    out
}

/// What the user typed in a "user" line, or nothing when the line is not the user's words:
/// the answer of a tool, the output of a command they ran, a notice of the program.
pub(super) fn said(content: &Value) -> String {
    const NOT_THE_USER: [&str; 9] = [
        "<task-notification",
        "<local-command",
        "<command-name",
        "<command-message",
        "<bash-input",
        "<bash-stdout",
        "<bash-stderr",
        "[Request interrupted",
        "<user-prompt-submit-hook",
    ];
    let parts: Vec<&str> = match content {
        Value::String(text) => vec![text.as_str()],
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect(),
        _ => vec![],
    };
    let text = without_reminders(&parts.join("\n")).trim().to_string();
    if NOT_THE_USER.iter().any(|start| text.starts_with(start)) { String::new() } else { text }
}

/// What a tool answered, as text.
pub(super) fn result_text(content: Option<&Value>) -> String {
    let text = match content {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => {
            let lines: Vec<String> = parts
                .iter()
                .filter_map(|part| match part.get("type").and_then(Value::as_str)? {
                    "text" => part.get("text").and_then(Value::as_str).map(str::to_string),
                    "image" => Some("(an image)".to_string()),
                    _ => None,
                })
                .collect();
            lines.join("\n")
        }
        _ => String::new(),
    };
    cut(text)
}

/// A tool call of Claude Code as the conversation shows the calls of any agent.
pub(super) fn call(part: &Value) -> Value {
    let name = part.get("name").and_then(Value::as_str).unwrap_or("tool");
    let given = part.get("input").cloned().unwrap_or_else(|| json!({}));
    let word = |key: &str| given.get(key).and_then(Value::as_str);
    let path = word("file_path").or_else(|| word("notebook_path"));
    let file = path.and_then(|path| Path::new(path).file_name()).map(|name| name.to_string_lossy().into_owned());
    let named = |what: &str| format!("{what} {}", file.clone().unwrap_or_default()).trim().to_string();
    let (title, kind) = match name {
        "Bash" => (format!("`{}`", word("command").unwrap_or("").chars().take(400).collect::<String>()), "execute"),
        "Read" => (named("Read"), "read"),
        "Edit" | "MultiEdit" | "Write" | "NotebookEdit" => (named(name), "edit"),
        "Grep" | "Glob" | "ToolSearch" | "WebSearch" => (name.to_string(), "search"),
        "Agent" | "Task" => (format!("Agent: {}", word("description").unwrap_or("")).trim().to_string(), "think"),
        _ => (name.to_string(), "other"),
    };
    let mut update = json!({
        "sessionUpdate": "tool_call",
        "toolCallId": part.get("id"),
        "status": "pending",
        "title": title,
        "kind": kind,
        "rawInput": given,
        "content": [],
        "_meta": { "claudeCode": { "toolName": name } }
    });
    if let Some(path) = path {
        update["locations"] = json!([{ "path": path }]);
    }
    update
}

/// What a list needs to know of one conversation, read from its start and its end only:
/// such a file runs to many megabytes, and a list has hundreds of them.
pub(super) fn peek(path: &Path) -> Option<Found> {
    let id = path.file_stem()?.to_string_lossy().into_owned();
    let mut file = std::fs::File::open(path).ok()?;
    let length = file.metadata().ok()?.len();
    let (mut cwd, mut started, mut branch, mut title, mut last) = (None, None, None, String::new(), None);
    // Line by line, and no further than the first thing the user said: how it ended is at its end.
    let mut lines = std::io::BufReader::new(&mut file).take(HEAD);
    let mut line = Vec::new();
    loop {
        line.clear();
        if lines.read_until(b'\n', &mut line).ok()? == 0 {
            break;
        }
        let Ok(row) = serde_json::from_slice::<Value>(&line) else { continue };
        if !counts(&row) {
            continue;
        }
        cwd = cwd.or_else(|| row.get("cwd").and_then(Value::as_str).map(str::to_string));
        started = started.or_else(|| time_of(&row));
        last = time_of(&row).or(last);
        branch = row.get("gitBranch").and_then(Value::as_str).map(str::to_string).or(branch);
        if title.is_empty() && row.get("type").and_then(Value::as_str) == Some("user") {
            title =
                title_of(&said(row.get("message").and_then(|message| message.get("content")).unwrap_or(&Value::Null)));
        }
        if !title.is_empty() && cwd.is_some() && started.is_some() {
            break;
        }
    }
    // A conversation nobody said anything in is not one to bring in.
    if title.is_empty() {
        return None;
    }
    // How it ended is in its last lines: read from the end back, until the time and the branch are found.
    // Read from the middle of the file, the first line of this piece is the end of one: it is passed over.
    let tail = piece(&mut file, length.saturating_sub(super::TAIL), super::TAIL)?;
    let (mut last_seen, mut branch_seen) = (None, None);
    for row in tail.lines().rev().filter_map(|line| serde_json::from_str::<Value>(line.trim()).ok()) {
        if !counts(&row) {
            continue;
        }
        last_seen = last_seen.or_else(|| time_of(&row));
        branch_seen = branch_seen.or_else(|| row.get("gitBranch").and_then(Value::as_str).map(str::to_string));
        if last_seen.is_some() && branch_seen.is_some() {
            break;
        }
    }
    let cwd = cwd?;
    let started_at = started?;
    Some(Found {
        agent: AGENT,
        id,
        title,
        started_at,
        last_at: last_seen.or(last).unwrap_or(started_at),
        folder_there: Path::new(&cwd).is_dir(),
        cwd,
        // Claude Code writes "HEAD" for a folder that is on no branch.
        branch: branch_seen.or(branch).filter(|name| !name.is_empty() && name != "HEAD"),
        task_id: None,
        task_title: None,
        project_id: None,
    })
}

/// Every conversation Claude Code keeps, each as a list shows it. `None` when Claude Code keeps none here.
pub(super) fn list(home: &Path) -> Result<Option<Vec<(PathBuf, Found)>>> {
    let root = home.join("projects");
    if !root.is_dir() {
        return Ok(None);
    }
    let folders = std::fs::read_dir(&root).with_context(|| format!("Could not read {}", root.display()))?;
    let mut files = Vec::new();
    for folder in folders.flatten().map(|entry| entry.path()).filter(|path| path.is_dir()) {
        let Ok(inside) = std::fs::read_dir(&folder) else { continue };
        files.extend(
            inside
                .flatten()
                .map(|entry| entry.path())
                .filter(|path| path.extension().is_some_and(|ending| ending == "jsonl") && path.is_file()),
        );
    }
    files.sort();
    Ok(Some(peek_all(files, peek)))
}

/// The file of a conversation, looked for by its name among Claude Code's folders. The name was
/// checked to be letters, digits and dashes: it is never a path.
pub(super) fn find(home: &Path, session: &str) -> Option<PathBuf> {
    let named = format!("{session}.jsonl");
    let folders = std::fs::read_dir(home.join("projects")).ok()?;
    folders.flatten().map(|entry| entry.path().join(&named)).find(|path| path.is_file())
}

/// Reads a conversation whole and turns it into the events of a task.
pub(super) fn read(path: &Path) -> Result<Conversation> {
    let file = std::fs::File::open(path).with_context(|| format!("Could not read {}", path.display()))?;
    let session = path.file_stem().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let mut turns = Turns::default();
    let mut tools: HashMap<String, String> = HashMap::new();
    let mut steps = crate::steps::Steps::default();
    let (mut cwd, mut model, mut branch) = (None::<String>, None::<String>, None::<String>);
    // Line by line: a file of Claude Code can hold most of a gigabyte.
    let lines = std::io::BufReader::new(file).split(b'\n');
    for line in lines {
        let line = line.with_context(|| format!("Could not read {}", path.display()))?;
        let Ok(row) = serde_json::from_slice::<Value>(&line) else { continue };
        if !counts(&row) {
            continue;
        }
        cwd = cwd.or_else(|| row.get("cwd").and_then(Value::as_str).map(str::to_string));
        branch = row.get("gitBranch").and_then(Value::as_str).map(str::to_string).or(branch);
        turns.saw(time_of(&row));
        let content = row.get("message").and_then(|message| message.get("content"));
        match row.get("type").and_then(Value::as_str) {
            Some("user") => {
                turns.user(&content.map(said).unwrap_or_default());
                // The answers of the tools the model asked for come back as lines of the user.
                let results: Vec<&Value> = content
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .filter(|part| part.get("type").and_then(Value::as_str) == Some("tool_result"))
                    .collect();
                for part in &results {
                    let call_id = part.get("tool_use_id").and_then(Value::as_str).unwrap_or_default();
                    let failed = part.get("is_error").and_then(Value::as_bool) == Some(true);
                    let text = result_text(part.get("content"));
                    let update = json!({
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": call_id,
                        "status": if failed { "failed" } else { "completed" },
                        "_meta": { "claudeCode": { "toolName": tools.get(call_id).cloned().unwrap_or_else(|| "tool".into()) } },
                        "content": [{ "type": "content", "content": { "type": "text", "text": text } }]
                    });
                    // What the step came to, read as from a running Claude (see `steps`): from the
                    // tool's own account on the line, when the line answers one call. The account is
                    // not kept, as it can hold a whole file.
                    let mut told = update.clone();
                    told["rawOutput"] = json!(text);
                    if let (Some(account), 1) = (row.get("toolUseResult"), results.len()) {
                        told["_meta"]["claudeCode"]["toolResponse"] = account.clone();
                    }
                    turns.update(update, steps.note(&told));
                }
            }
            Some("assistant") => {
                let named = row.pointer("/message/model").and_then(Value::as_str);
                // A line the program wrote in the model's place names no model of its own.
                if let Some(name) = named.filter(|name| !name.is_empty() && !name.starts_with('<')) {
                    model = Some(name.to_string());
                }
                for part in content.and_then(Value::as_array).into_iter().flatten() {
                    match part.get("type").and_then(Value::as_str) {
                        Some("text") => turns.words(part.get("text").and_then(Value::as_str).unwrap_or_default()),
                        Some("tool_use") => {
                            if let Some(id) = part.get("id").and_then(Value::as_str) {
                                let name = part.get("name").and_then(Value::as_str).unwrap_or("tool");
                                tools.insert(id.to_string(), name.to_string());
                            }
                            let update = call(part);
                            steps.note(&update);
                            turns.update(update, None);
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    let (title, started_at, events) = turns.done()?;
    let cwd = cwd.ok_or_else(|| anyhow!("That conversation does not say which folder it worked in"))?;
    if session.is_empty() {
        bail!("That conversation has no name");
    }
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

    #[test]
    fn what_the_user_typed_is_told_from_what_the_program_put_around_it() {
        assert_eq!(said(&json!("Fix the login limit")), "Fix the login limit");
        let wrapped = json!([
            { "type": "text", "text": "<system-reminder>\nToday is Friday.\n</system-reminder>\nFix the login limit" },
            { "type": "text", "text": "and add a test<system-reminder>hidden</system-reminder>" },
            { "type": "tool_result", "tool_use_id": "t1", "content": "not the user" }
        ]);
        assert_eq!(said(&wrapped), "Fix the login limit\nand add a test");
        // The output of a command they ran, a notice, a stop: none is something they said.
        for other in [
            "<bash-input>git status</bash-input>",
            "<local-command-stdout>ok</local-command-stdout>",
            "<command-name>/clear</command-name>",
            "[Request interrupted by user]",
            "<task-notification>done</task-notification>",
        ] {
            assert_eq!(said(&json!(other)), "", "{other}");
        }
        assert_eq!(said(&json!([{ "type": "tool_result", "content": "x" }])), "");
        assert_eq!(said(&Value::Null), "");
        assert_eq!(without_reminders("a<system-reminder>never ends"), "a");
    }

    #[test]
    fn a_tool_call_reads_like_the_calls_of_any_agent() {
        let bash = call(&json!({ "id": "t1", "name": "Bash", "input": { "command": "npm test" } }));
        assert_eq!((bash["title"].as_str(), bash["kind"].as_str()), (Some("`npm test`"), Some("execute")));
        assert_eq!(bash["toolCallId"], "t1");
        let edit = call(&json!({ "id": "t2", "name": "Edit", "input": { "file_path": "/shop/src/limit.ts" } }));
        assert_eq!((edit["title"].as_str(), edit["kind"].as_str()), (Some("Edit limit.ts"), Some("edit")));
        assert_eq!(edit["locations"], json!([{ "path": "/shop/src/limit.ts" }]));
        let other = call(&json!({ "id": "t3", "name": "mcp__linear__get_issue" }));
        assert_eq!((other["title"].as_str(), other["kind"].as_str()), (Some("mcp__linear__get_issue"), Some("other")));
    }

    #[test]
    fn a_conversation_brought_in_says_what_its_steps_came_to_from_the_accounts_of_claude_code() {
        let row = |kind: &str, content: Value, account: Option<Value>| {
            let mut row = json!({ "type": kind, "cwd": "/shop", "timestamp": "2026-11-10T09:00:00.000Z",
                "message": { "role": kind, "content": content } });
            if let Some(account) = account {
                row["toolUseResult"] = account;
            }
            row.to_string()
        };
        let used = |id: &str, name: &str, input: Value| {
            row("assistant", json!([{ "type": "tool_use", "id": id, "name": name, "input": input }]), None)
        };
        let answered = |id: &str, failed: bool, text: &str, account: Value| {
            row(
                "user",
                json!([{ "type": "tool_result", "tool_use_id": id, "is_error": failed, "content": text }]),
                Some(account),
            )
        };
        let lines = [
            row("user", json!("Take the limit from config"), None),
            used(
                "e1",
                "Edit",
                json!({ "file_path": "/shop/src/limit.ts", "old_string": "5", "new_string": "limits.login" }),
            ),
            answered(
                "e1",
                false,
                "The file /shop/src/limit.ts has been updated.",
                json!({ "filePath": "/shop/src/limit.ts", "originalFile": "a\nlimit: 5\nb\n", "replaceAll": false,
                    "structuredPatch": [{ "lines": [" a", "-limit: 5", "+limit: limits.login", "+// from config", " b"] }] }),
            ),
            used("b1", "Bash", json!({ "command": "npm test" })),
            answered(
                "b1",
                false,
                "12 passed",
                json!({ "stdout": "12 passed", "stderr": "", "interrupted": false, "isImage": false }),
            ),
            used("b2", "Bash", json!({ "command": "npm run lint" })),
            answered("b2", true, "Exit code 2\n3 problems", json!("Error: Exit code 2\n3 problems")),
        ];
        let file = std::env::temp_dir().join(format!("ae-import-steps-{}.jsonl", std::process::id()));
        std::fs::write(&file, lines.join("\n")).unwrap();
        let conversation = read(&file).unwrap();
        std::fs::remove_file(&file).unwrap();

        let told: Vec<&Value> = conversation.events.iter().filter_map(|(_, event)| event.get("step")).collect();
        assert_eq!(
            told,
            vec![
                &json!({ "lines": [{ "path": "/shop/src/limit.ts", "added": 2, "removed": 1 }] }),
                &json!({ "ended": { "passed": true, "code": 0 } }),
                &json!({ "ended": { "passed": false, "code": 2 } })
            ]
        );
        // The account itself, which can hold a whole file, is not kept.
        assert!(
            conversation
                .events
                .iter()
                .all(|(_, event)| event.pointer("/update/_meta/claudeCode/toolResponse").is_none())
        );
        assert!(conversation.events.iter().all(|(_, event)| event.pointer("/update/rawOutput").is_none()));
    }

    #[test]
    fn a_long_answer_of_a_tool_is_cut_and_says_so() {
        let long = "я".repeat(super::super::MOST_TEXT + 5);
        let cut = result_text(Some(&json!(long)));
        assert!(cut.ends_with("\n(the rest was left out)"));
        assert_eq!(cut.chars().filter(|letter| *letter == 'я').count(), super::super::MOST_TEXT);
        let parts = json!([{ "type": "text", "text": "one" }, { "type": "image" }, { "type": "text", "text": "two" }]);
        assert_eq!(result_text(Some(&parts)), "one\n(an image)\ntwo");
        assert_eq!(result_text(None), "");
    }

    #[test]
    fn the_model_is_the_last_one_that_answered_and_the_branch_the_last_one_named() {
        let line = |kind: &str, branch: &str, model: Option<&str>, content: Value| {
            let mut row = json!({ "type": kind, "cwd": "/shop", "gitBranch": branch, "timestamp": "2026-11-10T09:00:00.000Z",
                "message": { "role": kind, "content": content } });
            if let Some(model) = model {
                row["message"]["model"] = json!(model);
            }
            row.to_string()
        };
        let lines = [
            line("user", "main", None, json!("Begin")),
            line("assistant", "main", Some("claude-sonnet"), json!([{ "type": "text", "text": "One" }])),
            line("assistant", "fix/x", Some("claude-opus"), json!([{ "type": "text", "text": "Two" }])),
            line("assistant", "fix/x", Some("<synthetic>"), json!([{ "type": "text", "text": "Stopped" }])),
        ];
        let file = std::env::temp_dir().join(format!("ae-import-model-{}.jsonl", std::process::id()));
        std::fs::write(&file, lines.join("\n")).unwrap();
        let conversation = read(&file).unwrap();
        std::fs::remove_file(&file).unwrap();
        assert_eq!(conversation.model.as_deref(), Some("claude-opus"));
        assert_eq!(conversation.branch.as_deref(), Some("fix/x"));
    }
}
