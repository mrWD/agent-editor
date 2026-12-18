//! What is known for sure of an agent's steps beyond their words: how many lines a change added to
//! a file and took out of it, and how a command ended.
//!
//! An agent tells of each step as a tool call of the Agent Client Protocol, and every agent fills
//! one in its own way. What is read here, and from whom:
//!
//! - **A change** comes as `diff` blocks of old and new text. Codex sends one block for each piece
//!   of a file that changed, with a few lines around it; Gemini sends the whole file before and
//!   after; the practice agent the lines it changed. Old and new are compared line by line, so a
//!   block that holds only a part of a file counts as rightly as the whole file. What counts is
//!   what a step holds once it is done: a step that is not done has changed nothing yet.
//! - Claude Code's adapter sends, before the change is made, the piece of text to be replaced and
//!   what replaces it. That piece may begin in the middle of a line or be replaced in many places,
//!   so it says too little to count from. Once the change is made the adapter sends Claude Code's
//!   own account of it (`_meta.claudeCode.toolResponse`), with its patch of the file: only that is
//!   counted.
//! - **How a command ended**: Codex sends the exit code (`rawOutput.exit_code`, and also
//!   `_meta.terminal_exit` to a client that shows terminals). Claude Code's adapter begins the
//!   output of a command that failed with "Exit code N". A command it says was done exited with 0,
//!   unless Claude Code took another code for a success (a search that found nothing) or left the
//!   command running in the background: its account of the command says which.
//!
//! Gemini says a command was done whatever its exit code, and puts the code nowhere it can be read
//! for sure, so how its commands ended is not known. Nothing is said then, and nothing is said of a
//! change whose agent sent no `diff` block, or a patch it did not make.

use serde::Serialize;
use serde_json::{Value, json};
use similar::{Algorithm, DiffOp};
use std::collections::{HashMap, HashSet};
use std::time::{Duration, Instant};

/// The longest two texts are compared for. A comparison that takes longer would be cut short, and
/// its count could be too high: the change is then left uncounted.
const COUNT_TIME: Duration = Duration::from_millis(300);

/// The lines one step added to a file and took out of it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Lines {
    /// The file, as the agent named it.
    pub path: String,
    pub added: usize,
    pub removed: usize,
}

/// How a command ended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Ended {
    /// It exited with 0.
    pub passed: bool,
    /// The code it exited with. A command that a signal stopped has none.
    pub code: Option<i64>,
}

/// What is kept of one step until what it came to is known.
#[derive(Default)]
struct Step {
    kind: String,
    status: String,
    /// The `diff` blocks the step holds now: the file, its old text (none for a new file) and its
    /// new text. Let go of once they are counted.
    diffs: Vec<(String, Option<String>, String)>,
    /// The count of those blocks, once the step is done.
    counted: Option<Vec<Lines>>,
    /// Sent by Claude Code's adapter: its account of a change is counted, not its blocks.
    claude: bool,
    /// The count of Claude Code's own patch of the file, once it has sent it.
    patched: Option<Lines>,
    /// Claude Code said the command exited with 0.
    exited_zero: bool,
    /// The command was left running in the background: how it ends is not known yet.
    background: bool,
    /// The exit code the agent sent, or that the output of a failed command of Claude Code begins with.
    code: Option<i64>,
    /// A signal stopped the command.
    signal: bool,
    /// What was last said of the step, so that the same is not said twice.
    told: Value,
}

/// The steps of one agent session, by the id the agent gave each.
#[derive(Default)]
pub struct Steps {
    steps: HashMap<String, Step>,
}

impl Steps {
    /// Takes note of one update the agent sent. Returns what is known of its step when that changed
    /// with this update: `{ "lines": [...], "ended": { "passed", "code" } }`, each part there once
    /// it is known.
    pub fn note(&mut self, update: &Value) -> Option<Value> {
        let what = update.get("sessionUpdate").and_then(Value::as_str)?;
        if what != "tool_call" && what != "tool_call_update" {
            return None;
        }
        let id = update.get("toolCallId").and_then(Value::as_str)?;
        let step = self.steps.entry(id.to_string()).or_default();
        if what == "tool_call" {
            // A step is told of once: told again, it starts over.
            *step = Step::default();
        }
        step.take(update);
        let known = step.known();
        if known == step.told {
            return None;
        }
        step.told = known.clone();
        Some(known)
    }
}

impl Step {
    fn take(&mut self, update: &Value) {
        let word = |key: &str| update.get(key).and_then(Value::as_str);
        if let Some(kind) = word("kind") {
            self.kind = kind.to_string();
        }
        if let Some(status) = word("status") {
            self.status = status.to_string();
        }
        if let Some(claude) = update.pointer("/_meta/claudeCode") {
            self.claude = true;
            self.diffs.clear();
            if let Some(response) = claude.get("toolResponse") {
                self.patched = patched(response).or(self.patched.take());
                self.exited_zero = exited_zero(response);
            }
        }
        if update.pointer("/rawInput/run_in_background").and_then(Value::as_bool) == Some(true) {
            self.background = true;
        }
        // A list of content without a `diff` block says nothing new of the change: words about it, or output.
        let blocks: Vec<_> = update
            .get("content")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("diff"))
            .map(|block| {
                let text = |key: &str| block.get(key).and_then(Value::as_str).map(str::to_string);
                (text("path").unwrap_or_default(), text("oldText"), text("newText").unwrap_or_default())
            })
            .collect();
        if !blocks.is_empty() && !self.claude {
            self.diffs = blocks;
            self.counted = None;
        }
        if self.status == "completed" && self.counted.is_none() && !self.diffs.is_empty() {
            self.counted = Some(count_blocks(&self.diffs));
            self.diffs = Vec::new();
        } else if self.status == "failed" {
            // A change that was not made has nothing to count.
            self.diffs = Vec::new();
        }
        let exit = update.pointer("/_meta/terminal_exit");
        let code = exit
            .and_then(|exit| exit.get("exit_code"))
            .and_then(Value::as_i64)
            .or_else(|| update.pointer("/rawOutput/exit_code").and_then(Value::as_i64));
        if code.is_some() {
            self.code = code;
        } else if exit.and_then(|exit| exit.get("signal")).and_then(Value::as_str).is_some() {
            self.signal = true;
        }
        if self.claude && self.status == "failed" {
            self.code = self.code.or_else(|| update.get("rawOutput").and_then(Value::as_str).and_then(failed_code));
        }
    }

    /// What is known of the step now: `Null` while nothing is.
    fn known(&self) -> Value {
        let mut known = serde_json::Map::new();
        if let Some(lines) = self.lines() {
            known.insert("lines".into(), json!(lines));
        }
        if let Some(ended) = self.ended() {
            known.insert("ended".into(), json!(ended));
        }
        if known.is_empty() { Value::Null } else { Value::Object(known) }
    }

    /// The lines the step changed, by file, once it is done.
    fn lines(&self) -> Option<Vec<Lines>> {
        if self.status != "completed" {
            return None;
        }
        if self.claude {
            return self.patched.clone().map(|lines| vec![lines]);
        }
        self.counted.clone().filter(|lines| !lines.is_empty())
    }

    /// How a command ended, once it has.
    fn ended(&self) -> Option<Ended> {
        if self.kind != "execute" || !matches!(self.status.as_str(), "completed" | "failed") {
            return None;
        }
        if let Some(code) = self.code {
            return Some(Ended { passed: code == 0, code: Some(code) });
        }
        if self.signal {
            return Some(Ended { passed: false, code: None });
        }
        let zero = self.claude && self.status == "completed" && self.exited_zero && !self.background;
        zero.then_some(Ended { passed: true, code: Some(0) })
    }
}

/// The lines of a text, without their line breaks. A break at the very end ends the last line;
/// it does not begin another.
fn lines_of(text: &str) -> Vec<&str> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if text.is_empty() || text.ends_with('\n') {
        lines.pop();
    }
    lines
}

/// How many lines `new` has that `old` has not, and how many `old` has that `new` has not, in the
/// fewest lines that turn one into the other. An old text of `None` is a file that was not there.
/// `None` when the two take too long to compare for the count to be sure.
pub fn count(old: Option<&str>, new: &str) -> Option<(usize, usize)> {
    let old = old.map(lines_of).unwrap_or_default();
    let new = lines_of(new);
    // A file written anew from top to bottom: every line went, every line came.
    let kept: HashSet<&str> = old.iter().copied().collect();
    if !new.iter().any(|line| kept.contains(line)) {
        return Some((new.len(), old.len()));
    }
    let deadline = Instant::now() + COUNT_TIME;
    // The plain search finds the fewest changed lines; the quicker one may settle for more.
    let ops = similar::capture_diff_slices_deadline(Algorithm::RawMyers, &old, &new, Some(deadline));
    if Instant::now() > deadline {
        return None;
    }
    Some(ops.iter().fold((0, 0), |(added, removed), op| match *op {
        DiffOp::Equal { .. } => (added, removed),
        DiffOp::Delete { old_len, .. } => (added, removed + old_len),
        DiffOp::Insert { new_len, .. } => (added + new_len, removed),
        DiffOp::Replace { old_len, new_len, .. } => (added + new_len, removed + old_len),
    }))
}

/// The lines a step's `diff` blocks changed, by file, in the order the files were named. Blocks of
/// the same file add up: an agent may send one for each piece of it that changed. A file one of
/// whose blocks could not be counted is left out.
fn count_blocks(blocks: &[(String, Option<String>, String)]) -> Vec<Lines> {
    let mut files: Vec<(String, Option<(usize, usize)>)> = Vec::new();
    for (path, old, new) in blocks {
        let counted = count(old.as_deref(), new);
        match files.iter_mut().find(|(named, _)| named == path) {
            Some((_, sum)) => {
                *sum = sum.zip(counted).map(|((added, removed), (more, fewer))| (added + more, removed + fewer));
            }
            None => files.push((path.clone(), counted)),
        }
    }
    files.into_iter().filter_map(|(path, sum)| sum.map(|(added, removed)| Lines { path, added, removed })).collect()
}

/// The lines Claude Code's patch of a file added and took out, from its account of an edit or a
/// write. A file it wrote anew counts every line it holds. `None` when the account has no patch.
fn patched(response: &Value) -> Option<Lines> {
    let path = response.get("filePath").and_then(Value::as_str)?.to_string();
    let hunks = response.get("structuredPatch").and_then(Value::as_array)?;
    let content = response.get("content").and_then(Value::as_str);
    if response.get("type").and_then(Value::as_str) == Some("create") {
        return Some(Lines { path, added: lines_of(content?).len(), removed: 0 });
    }
    if hunks.is_empty() {
        // A file written over that Claude Code made no patch of: its whole text before and after, when both are there.
        let before = response.get("originalFile").and_then(Value::as_str)?;
        let (added, removed) = count(Some(before), content?)?;
        return Some(Lines { path, added, removed });
    }
    let (mut added, mut removed) = (0, 0);
    for hunk in hunks {
        for line in hunk.get("lines").and_then(Value::as_array)?.iter().filter_map(Value::as_str) {
            match line.chars().next() {
                Some('+') => added += 1,
                Some('-') => removed += 1,
                _ => {}
            }
        }
    }
    Some(Lines { path, added, removed })
}

/// Whether Claude Code's account of a command says it exited with 0: it is done, it was not
/// stopped, no other code was taken for a success, and Claude Code saw no failure that the exit
/// code hid (tests that failed in output piped through `tail`). That account has no exit code of its own.
fn exited_zero(response: &Value) -> bool {
    let has = |key: &str| response.get(key).is_some_and(|value| !value.is_null() && *value != Value::Bool(false));
    response.get("stdout").is_some_and(Value::is_string)
        && !has("interrupted")
        && !has("returnCodeInterpretation")
        && !has("backgroundTaskId")
        && !has("hiddenRunFailure")
}

/// The exit code the output of a failed command of Claude Code begins with: "Exit code 1".
/// A command that was refused or could not start names none.
fn failed_code(output: &str) -> Option<i64> {
    let rest = output.strip_prefix("Exit code ")?;
    let digits = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
    if digits == 0 || !(rest[digits..].is_empty() || rest[digits..].starts_with('\n')) {
        return None;
    }
    rest[..digits].parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Everything said of a run of updates, in order.
    fn told(updates: &[Value]) -> Vec<Value> {
        let mut steps = Steps::default();
        updates.iter().filter_map(|update| steps.note(update)).collect()
    }

    #[test]
    fn lines_are_counted_by_their_text_and_a_break_at_the_end_starts_no_line() {
        assert_eq!(lines_of(""), Vec::<&str>::new());
        assert_eq!(lines_of("a"), vec!["a"]);
        assert_eq!(lines_of("a\n"), vec!["a"]);
        assert_eq!(lines_of("a\n\n"), vec!["a", ""]);
        assert_eq!(count(None, "hello\nworld\n"), Some((2, 0)));
        assert_eq!(count(Some("bye\n"), ""), Some((0, 1)));
        assert_eq!(count(Some("same\n"), "same\n"), Some((0, 0)));
    }

    #[test]
    fn a_piece_of_a_file_counts_the_lines_that_changed_not_the_size_of_the_texts() {
        // One line of a hunk changed, with the lines around it on both sides.
        let old = "fn a() {\n    let limit = 5;\n    limit\n}\n";
        let new = "fn a() {\n    let limit = limits::LOGIN;\n    limit\n}\n";
        assert_eq!(count(Some(old), new), Some((1, 1)));
        // A line added between two that stay, and one taken out further down.
        let old = "one\ntwo\nthree\nfour\nfive\n";
        let new = "one\ntwo\nand a half\nthree\nfour\n";
        assert_eq!(count(Some(old), new), Some((1, 1)));
        // A block moved down counts as taken out where it was and added where it went.
        assert_eq!(count(Some("a\nb\nc\n"), "b\nc\na\n"), Some((1, 1)));
        // A piece without a break at its end, as hunks are often joined.
        assert_eq!(count(Some("a\nb"), "a\nb\nc"), Some((1, 0)));
    }

    #[test]
    fn a_long_file_is_counted_at_once_whether_one_line_or_all_of_it_changed() {
        let old: String = (0..20_000).map(|n| format!("line {n}\n")).collect();
        let new = old.replacen("line 10000\n", "line ten thousand\nand one more\n", 1);
        let began = Instant::now();
        assert_eq!(count(Some(&old), &new), Some((2, 1)));
        let other: String = (0..15_000).map(|n| format!("row {n}\n")).collect();
        assert_eq!(count(Some(&old), &other), Some((15_000, 20_000)));
        assert!(began.elapsed() < COUNT_TIME);
    }

    #[test]
    fn a_change_of_codex_is_counted_when_it_is_done_one_hunk_after_another() {
        // As Codex sends a change: one block for each hunk, then "completed" with no content.
        let started = json!({ "sessionUpdate": "tool_call", "toolCallId": "fc-1", "kind": "edit", "status": "in_progress",
            "title": "Editing files", "locations": [{ "path": "/w/src/app.ts" }, { "path": "/w/new.txt" }],
            "content": [
                { "type": "diff", "path": "/w/src/app.ts", "oldText": "const a = 1;\nexport {a};\n", "newText": "const a = 2;\nexport {a};\n" },
                { "type": "diff", "path": "/w/src/app.ts", "oldText": "x\ny\n", "newText": "x\ny\nz\nw\n" },
                { "type": "diff", "path": "/w/new.txt", "oldText": null, "newText": "hello\nworld\n" }
            ] });
        let done = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "fc-1", "status": "completed" });
        assert_eq!(
            told(&[started, done]),
            vec![json!({ "lines": [
                { "path": "/w/src/app.ts", "added": 3, "removed": 1 },
                { "path": "/w/new.txt", "added": 2, "removed": 0 }
            ] })]
        );
    }

    #[test]
    fn a_change_that_is_not_done_counts_nothing() {
        let asked = json!({ "sessionUpdate": "tool_call", "toolCallId": "e1", "kind": "edit", "status": "pending",
            "content": [{ "type": "diff", "path": "/w/a.ts", "oldText": "a\n", "newText": "b\n" }] });
        let refused = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "e1", "status": "failed" });
        assert!(told(std::slice::from_ref(&asked)).is_empty());
        assert!(told(&[asked, refused]).is_empty());
    }

    #[test]
    fn the_whole_file_before_and_after_from_gemini_counts_only_what_changed() {
        let before: String = (1..=50).map(|n| format!("line {n}\n")).collect();
        let after = before.replace("line 7\n", "line seven\n").replace("line 40\n", "");
        let done = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "g1", "kind": "edit", "status": "completed",
            "content": [{ "type": "diff", "path": "/w/a.txt", "oldText": before, "newText": after }] });
        assert_eq!(told(&[done]), vec![json!({ "lines": [{ "path": "/w/a.txt", "added": 1, "removed": 2 }] })]);
    }

    #[test]
    fn words_sent_after_a_change_do_not_take_its_count_back() {
        let started = json!({ "sessionUpdate": "tool_call", "toolCallId": "e2", "kind": "edit", "status": "in_progress",
            "content": [{ "type": "diff", "path": "/w/a.ts", "oldText": "a\n", "newText": "b\n" }] });
        let done = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "e2", "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "Edited." } }] });
        assert_eq!(told(&[started, done]), vec![json!({ "lines": [{ "path": "/w/a.ts", "added": 1, "removed": 1 }] })]);
    }

    /// The updates of an edit as Claude Code's adapter sends them to a client like this one, from its
    /// own recorded scenario: the piece to replace before, and Claude Code's patch after.
    fn claude_edit(replace_all: bool) -> Vec<Value> {
        let meta = json!({ "claudeCode": { "toolName": "Edit" } });
        let patch = if replace_all {
            json!([
                " line 1",
                "-const value = 1;",
                "-let value = 1;",
                "+const value = 2;",
                "+let value = 2;",
                " line 4"
            ])
        } else {
            json!([" line 1", "-const value = 1;", "+const value = 2;", " let value = 1;"])
        };
        vec![
            json!({ "_meta": meta, "sessionUpdate": "tool_call", "toolCallId": "toolu_edit", "kind": "edit", "status": "pending",
                "title": "Edit", "content": [], "locations": [] }),
            json!({ "_meta": meta, "sessionUpdate": "tool_call_update", "toolCallId": "toolu_edit", "kind": "edit",
                "locations": [{ "path": "/w/src/app.ts" }],
                "rawInput": { "file_path": "/w/src/app.ts", "old_string": "value = 1", "new_string": "value = 2", "replace_all": replace_all },
                "content": [{ "type": "diff", "path": "/w/src/app.ts", "oldText": "value = 1", "newText": "value = 2" }] }),
            json!({ "_meta": meta, "sessionUpdate": "tool_call_update", "toolCallId": "toolu_edit", "status": "completed",
                "rawOutput": "The file /w/src/app.ts has been updated successfully." }),
            json!({ "_meta": { "claudeCode": { "toolName": "Edit", "toolResponse": {
                    "filePath": "/w/src/app.ts", "oldString": "value = 1", "newString": "value = 2", "replaceAll": replace_all,
                    "originalFile": "line 1\nconst value = 1;\nlet value = 1;\nline 4\n",
                    "structuredPatch": [{ "oldStart": 1, "oldLines": 4, "newStart": 1, "newLines": 4, "lines": patch }] } } },
                "sessionUpdate": "tool_call_update", "toolCallId": "toolu_edit",
                "content": [{ "type": "diff", "path": "/w/src/app.ts", "oldText": "line 1\nconst value = 1;", "newText": "line 1\nconst value = 2;" }] }),
        ]
    }

    #[test]
    fn an_edit_of_claude_code_is_counted_from_its_own_patch_once_that_has_come() {
        let updates = claude_edit(false);
        // "Completed" comes before the patch: the piece that was to be replaced is not counted.
        assert!(told(&updates[..3]).is_empty());
        assert_eq!(told(&updates), vec![json!({ "lines": [{ "path": "/w/src/app.ts", "added": 1, "removed": 1 }] })]);
        // A piece replaced in every place it stood counts every line it changed.
        assert_eq!(
            told(&claude_edit(true)),
            vec![json!({ "lines": [{ "path": "/w/src/app.ts", "added": 2, "removed": 2 }] })]
        );
    }

    #[test]
    fn a_file_claude_code_writes_counts_what_it_held_before_or_every_line_when_it_is_new() {
        let meta = json!({ "claudeCode": { "toolName": "Write" } });
        let begun = |id: &str| {
            json!({ "_meta": meta, "sessionUpdate": "tool_call", "toolCallId": id, "kind": "edit", "status": "pending",
                "content": [{ "type": "diff", "path": "/w/x.ts", "oldText": null, "newText": "export const x = 1;\n" }] })
        };
        let done = |id: &str| json!({ "_meta": meta, "sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed" });
        let response = |id: &str, response: Value| {
            json!({ "_meta": { "claudeCode": { "toolName": "Write", "toolResponse": response } },
                "sessionUpdate": "tool_call_update", "toolCallId": id })
        };
        // Written over a file that was there: the block before said "new", the patch says otherwise.
        let over = response(
            "w1",
            json!({ "type": "update", "filePath": "/w/x.ts", "content": "export const x = 1;\n", "originalFile": "export const x = 0;\n",
                "structuredPatch": [{ "lines": ["-export const x = 0;", "+export const x = 1;"] }] }),
        );
        assert_eq!(
            told(&[begun("w1"), done("w1"), over]),
            vec![json!({ "lines": [{ "path": "/w/x.ts", "added": 1, "removed": 1 }] })]
        );
        let new = response(
            "w2",
            json!({ "type": "create", "filePath": "/w/x.ts", "content": "a\nb\nc\n", "originalFile": null, "structuredPatch": [] }),
        );
        assert_eq!(
            told(&[begun("w2"), done("w2"), new]),
            vec![json!({ "lines": [{ "path": "/w/x.ts", "added": 3, "removed": 0 }] })]
        );
        // Written over a file too large for Claude Code to make a patch of: counted here from both texts.
        let large = response(
            "w3",
            json!({ "type": "update", "filePath": "/w/x.ts", "content": "a\nB\nc\n", "originalFile": "a\nb\nc\n", "structuredPatch": [] }),
        );
        assert_eq!(
            told(&[begun("w3"), done("w3"), large]),
            vec![json!({ "lines": [{ "path": "/w/x.ts", "added": 1, "removed": 1 }] })]
        );
        // An account without a patch or the texts says nothing.
        let bare = response("w4", json!({ "filePath": "/w/x.ts", "structuredPatch": [] }));
        assert!(told(&[begun("w4"), done("w4"), bare]).is_empty());
    }

    #[test]
    fn a_command_of_codex_ends_with_the_code_it_sends() {
        let start = |id: &str| json!({ "sessionUpdate": "tool_call", "toolCallId": id, "kind": "execute", "status": "in_progress", "title": "npm test" });
        let failed = json!({ "_meta": { "terminal_exit": { "exit_code": 1, "signal": null, "terminal_id": "c1" } },
            "rawOutput": { "exit_code": 1, "formatted_output": "cat: missing.txt: No such file\n" },
            "sessionUpdate": "tool_call_update", "status": "failed", "toolCallId": "c1" });
        assert_eq!(told(&[start("c1"), failed]), vec![json!({ "ended": { "passed": false, "code": 1 } })]);
        let passed = json!({ "rawOutput": { "exit_code": 0, "formatted_output": "ok\n" },
            "sessionUpdate": "tool_call_update", "status": "completed", "toolCallId": "c2" });
        assert_eq!(told(&[start("c2"), passed]), vec![json!({ "ended": { "passed": true, "code": 0 } })]);
        // Stopped by a signal: it failed, with no code.
        let killed = json!({ "_meta": { "terminal_exit": { "exit_code": null, "signal": "SIGKILL" } },
            "sessionUpdate": "tool_call_update", "status": "failed", "toolCallId": "c3" });
        assert_eq!(told(&[start("c3"), killed]), vec![json!({ "ended": { "passed": false, "code": null } })]);
    }

    #[test]
    fn a_command_that_still_runs_says_nothing_yet() {
        let start =
            json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "kind": "execute", "status": "in_progress" });
        let output = json!({ "_meta": { "terminal_output_delta": { "data": "…" } }, "sessionUpdate": "tool_call_update", "toolCallId": "c1" });
        assert!(told(&[start, output]).is_empty());
    }

    /// A command as Claude Code's adapter sends it to a client like this one, from its recorded scenarios.
    fn claude_command(id: &str, input: Value, end: Value) -> Vec<Value> {
        let meta = json!({ "claudeCode": { "toolName": "Bash" } });
        let mut end = end;
        end["_meta"] = meta.clone();
        end["sessionUpdate"] = json!("tool_call_update");
        end["toolCallId"] = json!(id);
        vec![
            json!({ "_meta": meta, "sessionUpdate": "tool_call", "toolCallId": id, "kind": "execute", "status": "pending", "title": "Terminal", "rawInput": {} }),
            json!({ "_meta": meta, "sessionUpdate": "tool_call_update", "toolCallId": id, "kind": "execute", "rawInput": input }),
            end,
        ]
    }

    #[test]
    fn a_command_of_claude_code_that_failed_names_the_code_its_output_begins_with() {
        let failed = claude_command(
            "b1",
            json!({ "command": "false" }),
            json!({ "status": "failed", "rawOutput": "Exit code 1\nboom" }),
        );
        assert_eq!(told(&failed), vec![json!({ "ended": { "passed": false, "code": 1 } })]);
        // Refused: it never ran, so it did not end in any way.
        let refused = claude_command(
            "b2",
            json!({ "command": "rm -rf /" }),
            json!({ "status": "failed", "rawOutput": "Permission to use Bash has been denied." }),
        );
        assert!(told(&refused).is_empty());
        assert_eq!(failed_code("Exit code 127"), Some(127));
        assert_eq!(failed_code("Exit code 1 and more"), None);
        assert_eq!(failed_code("Exit code \n"), None);
    }

    #[test]
    fn a_command_of_claude_code_passed_once_its_account_says_it_exited_with_0() {
        let mut updates = claude_command(
            "b3",
            json!({ "command": "ls -la" }),
            json!({ "status": "completed", "rawOutput": "a.ts\nb.ts" }),
        );
        // "Completed" alone does not tell an exit of 0 from a search that found nothing.
        assert!(told(&updates).is_empty());
        let account = |response: Value| {
            json!({ "_meta": { "claudeCode": { "toolName": "Bash", "toolResponse": response } },
                "sessionUpdate": "tool_call_update", "toolCallId": "b3" })
        };
        updates.push(account(json!({ "interrupted": false, "isImage": false, "stderr": "", "stdout": "a.ts\nb.ts" })));
        assert_eq!(told(&updates), vec![json!({ "ended": { "passed": true, "code": 0 } })]);

        updates.pop();
        updates.push(account(
            json!({ "interrupted": false, "stderr": "", "stdout": "", "returnCodeInterpretation": "No matches found" }),
        ));
        assert!(told(&updates).is_empty());
        // A failure the exit code hid, as tests that failed in output piped through `tail`.
        updates.pop();
        updates.push(account(
            json!({ "interrupted": false, "stderr": "", "stdout": "1 failed", "hiddenRunFailure": "tests" }),
        ));
        assert!(told(&updates).is_empty());
    }

    #[test]
    fn a_command_of_claude_code_left_running_in_the_background_has_not_ended() {
        let updates = claude_command(
            "b4",
            json!({ "command": "sleep 100", "run_in_background": true }),
            json!({ "status": "completed", "rawOutput": "Command running in background with ID: bash_1." }),
        );
        assert!(told(&updates).is_empty());
    }

    #[test]
    fn a_command_of_gemini_is_done_whatever_its_code_so_nothing_is_said() {
        // Gemini says "completed" for a command that exited with 1, and sends only its output.
        let start =
            json!({ "sessionUpdate": "tool_call", "toolCallId": "s1", "kind": "execute", "status": "in_progress" });
        let done = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "s1", "kind": "execute", "status": "completed",
            "content": [{ "type": "content", "content": { "type": "text", "text": "Command exited with code: 1" } }] });
        assert!(told(&[start, done]).is_empty());
    }

    #[test]
    fn what_is_known_is_said_once_and_a_step_told_of_again_starts_over() {
        let mut steps = Steps::default();
        let start =
            json!({ "sessionUpdate": "tool_call", "toolCallId": "c1", "kind": "execute", "status": "in_progress" });
        let done = json!({ "sessionUpdate": "tool_call_update", "toolCallId": "c1", "status": "completed", "rawOutput": { "exit_code": 0 } });
        assert_eq!(steps.note(&start), None);
        assert_eq!(steps.note(&done), Some(json!({ "ended": { "passed": true, "code": 0 } })));
        assert_eq!(steps.note(&done), None);
        assert_eq!(steps.note(&start), None);
        assert_eq!(steps.note(&done), Some(json!({ "ended": { "passed": true, "code": 0 } })));
        assert_eq!(steps.note(&json!({ "sessionUpdate": "agent_message_chunk" })), None);
    }
}
