//! Conversations agents had on this computer, brought into the editor as tasks.
//!
//! Three agents keep theirs where they can be read, each in its own way:
//!
//! - Claude Code, under `~/.claude/projects` (see `claude`);
//! - Codex, under `~/.codex/sessions` (see `codex`);
//! - Gemini CLI, under `~/.gemini/tmp` (see `gemini`).
//!
//! The editor reads such a conversation and makes a task of it: the same words, the same tool calls,
//! in the folder the conversation worked in and on the branch that folder is on. The task sleeps. The
//! next message wakes the agent the conversation was had with, and that agent picks its own session
//! up again (`session/load`): the adapters of all three can, by the conversation's own id. When it
//! cannot after all, or another agent takes the task, the agent is told what was said instead.
//!
//! Nothing of theirs is changed: their files are only read.

mod claude;
mod codex;
mod gemini;

use crate::store::{Project, TaskRow};
use crate::tasks::{Manager, TaskInfo, TaskState, now_ms};
use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::io::{Read as _, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

/// How much of the start of a file is read, at most, to find the first thing the user said. That is
/// near the start, but not always in the first lines: a picture pasted into the first message is one
/// line of more than half a megabyte.
const HEAD: u64 = 8 * 1024 * 1024;
/// How much of its end is read, for the branch it ended on and when.
const TAIL: u64 = 96 * 1024;
/// The longest answer of a tool that is kept. More than this is cut: it was read by the model, not by a person.
const MOST_TEXT: usize = 20_000;
/// How many conversations are listed for one project, newest first.
const MOST_LISTED: usize = 200;
/// What the task a conversation became is kept under, followed by the agent and the name of the conversation.
const BROUGHT_IN: &str = "imported.";
/// How many of the last things said "where it stopped" shows, and how long each may be.
const LAST_SAID: usize = 6;
const LAST_WORDS: usize = 4_000;
/// The same, when the whole conversation is asked for.
const MOST_SAID: usize = 2_000;
const MOST_WORDS: usize = 1_500;
/// How many of the steps after one thing the agent said are shown, the last ones.
const STEPS_SHOWN: usize = 10;

/// One of the agents whose conversations are read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Claude,
    Codex,
    Gemini,
}

impl Source {
    pub const ALL: [Source; 3] = [Source::Claude, Source::Codex, Source::Gemini];

    /// Its id, which is also the id of the agent that goes on with its conversations here.
    pub fn id(self) -> &'static str {
        match self {
            Source::Claude => claude::AGENT,
            Source::Codex => codex::AGENT,
            Source::Gemini => gemini::AGENT,
        }
    }

    /// What it is called: the program the conversations were had in.
    pub fn name(self) -> &'static str {
        match self {
            Source::Claude => "Claude Code",
            Source::Codex => "Codex",
            Source::Gemini => "Gemini CLI",
        }
    }

    pub fn of(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|source| source.id() == id)
    }

    /// What the task's first line says started it.
    fn info(self) -> Value {
        let name = match self {
            Source::Claude => "claude-code",
            Source::Codex => "codex",
            Source::Gemini => "gemini-cli",
        };
        json!({ "name": name, "title": self.name(), "version": "brought in" })
    }
}

/// Where each agent keeps its files on this computer.
#[derive(Clone, Debug, Default)]
pub struct Homes {
    pub claude: Option<PathBuf>,
    pub codex: Option<PathBuf>,
    pub gemini: Option<PathBuf>,
}

impl Homes {
    /// Where the core was told, where the agent itself is told (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
    /// `GEMINI_CLI_HOME`), or the agent's own folder in the home folder.
    pub fn here() -> Self {
        let named = |name: &str| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from);
        let home = dirs::home_dir();
        let inside = |folder: &str| home.as_ref().map(|home| home.join(folder));
        Homes {
            claude: named("AE_CLAUDE_DIR").or_else(|| named("CLAUDE_CONFIG_DIR")).or_else(|| inside(".claude")),
            codex: named("AE_CODEX_DIR").or_else(|| named("CODEX_HOME")).or_else(|| inside(".codex")),
            gemini: named("AE_GEMINI_DIR")
                .or_else(|| named("GEMINI_CLI_HOME").map(|home| home.join(".gemini")))
                .or_else(|| inside(".gemini")),
        }
    }

    /// Claude Code's alone, in a folder of a test.
    pub fn only_claude(claude: &Path) -> Self {
        Homes { claude: Some(claude.to_path_buf()), ..Homes::default() }
    }

    pub fn of(&self, source: Source) -> Option<&Path> {
        match source {
            Source::Claude => self.claude.as_deref(),
            Source::Codex => self.codex.as_deref(),
            Source::Gemini => self.gemini.as_deref(),
        }
    }
}

/// A conversation as it is listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// The agent it was had with: "claude", "codex" or "gemini".
    pub agent: &'static str,
    /// The name the agent gave the session.
    pub id: String,
    /// The first thing the user said, as one short line.
    pub title: String,
    pub started_at: u64,
    pub last_at: u64,
    /// The folder it worked in, and whether that folder is still there.
    pub cwd: String,
    pub folder_there: bool,
    /// The branch it ended on, as the agent noted it.
    pub branch: Option<String>,
    /// The open task it is, when it is one: brought in before, or begun here.
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    /// The project whose folder it worked in.
    pub project_id: Option<String>,
}

/// What each agent keeps here, as a list says: how many conversations, or why they could not be read.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Seen {
    pub agent: &'static str,
    pub name: &'static str,
    pub found: usize,
    pub problem: Option<String>,
}

/// A folder conversations worked in that is no project yet.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Other {
    pub folder: String,
    pub count: usize,
    pub last_at: u64,
    pub agents: Vec<&'static str>,
}

/// Everything there is to bring in: the conversations of the projects, newest first, and the
/// folders of the others.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Listing {
    /// The home folder, for paths to be shown from it.
    pub home: Option<String>,
    pub sources: Vec<Seen>,
    pub conversations: Vec<Found>,
    pub others: Vec<Other>,
}

/// A conversation read whole, ready to become a task.
#[derive(Debug)]
struct Conversation {
    agent: &'static str,
    session: String,
    cwd: String,
    title: String,
    started_at: u64,
    /// The model that answered last.
    model: Option<String>,
    branch: Option<String>,
    /// Each event with the time it happened; `seq`, `at` and the task are put in when it is stored.
    events: Events,
}

/// The events of a conversation, each with the time it happened.
type Events = Vec<(u64, Value)>;

/// The events of a task, made from a conversation one thing at a time, at the time of what is read.
#[derive(Default)]
struct Turns {
    at: u64,
    started: Option<u64>,
    events: Events,
    open: bool,
    title: String,
}

impl Turns {
    /// The time of what is read next.
    fn saw(&mut self, at: Option<u64>) {
        if let Some(at) = at.filter(|at| *at > 0) {
            self.at = at;
            self.started.get_or_insert(at);
        }
    }

    fn end(&mut self) {
        if self.open {
            self.events.push((self.at, json!({ "type": "turn_end", "stopReason": "end_turn" })));
            self.events.push((self.at, json!({ "type": "state", "state": "idle" })));
        }
        self.open = false;
    }

    /// What the user said begins a turn. Nothing said is nothing.
    fn user(&mut self, words: &str) {
        if words.trim().is_empty() {
            return;
        }
        self.end();
        if self.title.is_empty() {
            self.title = title_of(words);
        }
        self.events.push((self.at, json!({ "type": "user_message", "text": words, "edited": [] })));
        self.events.push((self.at, json!({ "type": "state", "state": "running" })));
        self.open = true;
    }

    /// What the agent said.
    fn words(&mut self, words: &str) {
        if !words.trim().is_empty() {
            let update =
                json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": words } });
            self.events.push((self.at, json!({ "type": "update", "update": update })));
        }
    }

    /// A tool call, or its answer, with what it came to when that is known.
    fn update(&mut self, update: Value, step: Option<Value>) {
        let mut event = json!({ "type": "update", "update": update });
        if let Some(step) = step {
            event["step"] = step;
        }
        self.events.push((self.at, event));
    }

    /// The title, when it began, and the events, once everything is read.
    fn done(mut self) -> Result<(String, u64, Events)> {
        self.end();
        if self.title.is_empty() {
            bail!("Nobody said anything in that conversation, so there is nothing to bring in");
        }
        Ok((self.title, self.started.unwrap_or_else(now_ms), self.events))
    }
}

fn time_of(row: &Value) -> Option<u64> {
    let text = row.get("timestamp").and_then(Value::as_str)?;
    Some(crate::hosts::parse_time(text)).filter(|at| *at > 0)
}

/// The first line of what was said, short enough for a list. A first line that only announces what
/// follows ("Background (from the session that started this one):") gives way to the line after it.
fn title_of(text: &str) -> String {
    let mut lines = text.lines().map(str::trim).filter(|line| !line.is_empty());
    let first = lines.next().unwrap_or("");
    let line = match lines.next() {
        Some(next) if first.ends_with(':') => next,
        _ => first,
    };
    let mut title: String = line.chars().take(90).collect();
    if line.chars().count() > 90 {
        title.push('…');
    }
    title
}

/// A text no longer than a tool's answer is kept, saying so when it was cut.
fn cut(text: String) -> String {
    match text.char_indices().nth(MOST_TEXT) {
        Some((at, _)) => format!("{}\n(the rest was left out)", &text[..at]),
        None => text,
    }
}

/// Reads up to `most` bytes of a file from `from`, as text.
fn piece(file: &mut std::fs::File, from: u64, most: u64) -> Option<String> {
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut bytes = Vec::new();
    file.take(most).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// The size and time of a file, by which what was read of it is known to be what it holds still.
type Stamp = (u64, Option<SystemTime>);
type Peeked = HashMap<PathBuf, (Stamp, Option<Found>)>;

/// What was read of each file already: a file that has not changed since is not read again.
fn peeked() -> &'static Mutex<Peeked> {
    static PEEKED: OnceLock<Mutex<Peeked>> = OnceLock::new();
    PEEKED.get_or_init(Default::default)
}

/// What a list needs of each file, read four at a time, and only of the files that changed since
/// they were read last. Whether a folder is there is asked anew each time.
fn peek_all(files: Vec<PathBuf>, peek: impl Fn(&Path) -> Option<Found> + Sync) -> Vec<(PathBuf, Found)> {
    let stamps: Vec<Option<Stamp>> =
        files.iter().map(|path| std::fs::metadata(path).ok().map(|meta| (meta.len(), meta.modified().ok()))).collect();
    let mut known: Vec<Option<Option<Found>>> = {
        let kept = peeked().lock().unwrap();
        files
            .iter()
            .zip(&stamps)
            .map(|(path, stamp)| kept.get(path).filter(|(was, _)| Some(*was) == *stamp).map(|(_, found)| found.clone()))
            .collect()
    };
    let wanted: Vec<usize> = (0..files.len()).filter(|at| known[*at].is_none()).collect();
    let read: Vec<(usize, Option<Found>)> = std::thread::scope(|scope| {
        let peek = &peek;
        let files = &files;
        let workers: Vec<_> = wanted
            .chunks(wanted.len().div_ceil(4).max(1))
            .map(|chunk| scope.spawn(move || chunk.iter().map(|at| (*at, peek(&files[*at]))).collect::<Vec<_>>()))
            .collect();
        workers.into_iter().flat_map(|worker| worker.join().unwrap_or_default()).collect()
    });
    {
        let mut kept = peeked().lock().unwrap();
        // A list of files many times over: those of folders since removed are let go of.
        if kept.len() > 100_000 {
            kept.clear();
        }
        for (at, found) in read {
            if let Some(stamp) = stamps[at] {
                kept.insert(files[at].clone(), (stamp, found.clone()));
            }
            known[at] = Some(found);
        }
    }
    files
        .into_iter()
        .zip(known)
        .filter_map(|(path, found)| {
            let mut found = found.flatten()?;
            found.folder_there = Path::new(&found.cwd).is_dir();
            Some((path, found))
        })
        .collect()
}

/// Whether text can be the name of a session: it becomes the name of a file, or a part of one.
fn is_session_name(text: &str) -> bool {
    !text.is_empty() && text.len() <= 100 && text.chars().all(|letter| letter.is_ascii_alphanumeric() || letter == '-')
}

/// The project a folder belongs to: the deepest project it is in, or the project of a task that works in it.
fn project_of(projects: &[Project], tasks: &[TaskRow], cwd: &Path) -> Option<String> {
    let deepest = projects
        .iter()
        .filter(|project| cwd.starts_with(&project.path))
        .max_by_key(|project| project.path.len())
        .map(|project| project.id.clone());
    deepest.or_else(|| tasks.iter().find(|task| cwd.starts_with(&task.cwd)).map(|task| task.project_id.clone()))
}

/// A path as it is on the disk, links followed: git names folders so. One that is gone is made so
/// from the folder it was in.
fn real(path: &Path) -> PathBuf {
    if let Ok(real) = std::fs::canonicalize(path) {
        return real;
    }
    match (path.parent().and_then(|parent| std::fs::canonicalize(parent).ok()), path.file_name()) {
        (Some(parent), Some(name)) => parent.join(name),
        _ => path.to_path_buf(),
    }
}

/// A conversation shown before it is brought in.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    #[serde(flatten)]
    pub found: Found,
    pub model: Option<String>,
    /// The branch its folder is on now.
    pub branch_now: Option<String>,
    /// How many times the user spoke in it, and how many tool calls the agent made.
    pub turns: usize,
    pub tool_calls: usize,
    /// How many files it changed.
    pub edited: usize,
    /// What of those is still not committed in its folder. `None` when the folder is gone.
    pub changed: Option<Changed>,
    /// Where it stopped: the last things said, or all of them.
    pub said: Vec<Said>,
    /// How many of the things said before those are not shown.
    pub said_before: usize,
    /// Who goes on with it, and how.
    pub taker: Taker,
}

/// What a conversation changed that is still not committed in its folder.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Changed {
    /// False when the folder is not in git: what is left of the changes is then not known.
    pub git: bool,
    pub files: Vec<Left>,
}

/// A file a conversation changed, as it stands now against the last commit.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Left {
    /// From the folder the conversation worked in.
    pub path: String,
    /// "added", "modified" or "deleted".
    pub kind: &'static str,
    pub added: usize,
    pub removed: usize,
    pub binary: bool,
}

/// One thing said: the user's words, or the agent's with the steps it took after them.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Said {
    /// "you" or "agent".
    pub who: &'static str,
    pub text: String,
    pub at: u64,
    pub steps: Vec<Step>,
    /// How many steps came before the ones shown.
    pub steps_before: usize,
}

/// A tool call, and what it came to.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    /// The tool, as the agent calls it: "Bash", "apply_patch", "run_shell_command".
    pub tool: String,
    /// The command, or the file from the conversation's folder, or what the call is called.
    pub what: String,
    pub kind: String,
    pub failed: bool,
    pub added: Option<usize>,
    pub removed: Option<usize>,
    /// How a command ended, when that is known.
    pub passed: Option<bool>,
    pub code: Option<i64>,
}

/// The agent that goes on with a conversation, and whether it picks its own session up.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Taker {
    pub agent_id: Option<String>,
    pub name: Option<String>,
    /// It is woken with the conversation's own session, and remembers it by itself.
    pub resumes: bool,
    /// Why it does not: "gone" (the folder, so it works in a copy of its own), "missing" (the
    /// conversation's agent is not set up here and another takes it), "none" (no agent can).
    pub why: Option<&'static str>,
    /// Why the agent cannot start yet, when it cannot.
    pub note: Option<String>,
}

/// The things said in a conversation, from its events, with the index each turn begins at.
fn sayings(events: &[(u64, Value)], cwd: &str) -> (Vec<Said>, Vec<usize>) {
    let mut said: Vec<Said> = Vec::new();
    let mut turns = Vec::new();
    let mut calls: HashMap<String, (usize, usize)> = HashMap::new();
    // As the rest of the editor names a file: from the folder, with `/`, also where the system writes `\`.
    let from_cwd = |path: &str| crate::review::relative_to(Path::new(cwd), path).unwrap_or_else(|| path.to_string());
    for (at, event) in events {
        match event.get("type").and_then(Value::as_str) {
            Some("user_message") => {
                turns.push(said.len());
                let text = event.get("text").and_then(Value::as_str).unwrap_or_default().to_string();
                said.push(Said { who: "you", text, at: *at, steps: vec![], steps_before: 0 });
            }
            Some("update") => {
                let update = &event["update"];
                match update.get("sessionUpdate").and_then(Value::as_str) {
                    Some("agent_message_chunk") => {
                        let words = update.pointer("/content/text").and_then(Value::as_str).unwrap_or_default();
                        match said.last_mut() {
                            Some(last) if last.who == "agent" && last.steps.is_empty() => {
                                last.text.push_str("\n\n");
                                last.text.push_str(words);
                            }
                            _ => said.push(Said {
                                who: "agent",
                                text: words.to_string(),
                                at: *at,
                                steps: vec![],
                                steps_before: 0,
                            }),
                        }
                    }
                    Some("tool_call") => {
                        if said.last().is_none_or(|last| last.who != "agent") {
                            said.push(Said {
                                who: "agent",
                                text: String::new(),
                                at: *at,
                                steps: vec![],
                                steps_before: 0,
                            });
                        }
                        let kind = update.get("kind").and_then(Value::as_str).unwrap_or("other").to_string();
                        let title = update.get("title").and_then(Value::as_str).unwrap_or_default();
                        let place = update.pointer("/locations/0/path").and_then(Value::as_str);
                        let what = match (kind.as_str(), place) {
                            ("execute", _) => title.trim_matches('`').to_string(),
                            ("edit" | "read", Some(path)) => from_cwd(path),
                            _ => title.to_string(),
                        };
                        let meta = update.get("_meta");
                        let tool = ["claudeCode", "codex", "gemini"]
                            .iter()
                            .find_map(|agent| meta?.get(*agent)?.get("toolName")?.as_str())
                            .unwrap_or(title)
                            .to_string();
                        let last = said.len() - 1;
                        said[last].steps.push(Step {
                            tool,
                            what,
                            kind,
                            failed: false,
                            added: None,
                            removed: None,
                            passed: None,
                            code: None,
                        });
                        if let Some(id) = update.get("toolCallId").and_then(Value::as_str) {
                            calls.insert(id.to_string(), (last, said[last].steps.len() - 1));
                        }
                    }
                    Some("tool_call_update") => {
                        let id = update.get("toolCallId").and_then(Value::as_str).unwrap_or_default();
                        let Some((at, nth)) = calls.get(id).copied() else { continue };
                        let step = &mut said[at].steps[nth];
                        if update.get("status").and_then(Value::as_str) == Some("failed") {
                            step.failed = true;
                        }
                        let lines = event.pointer("/step/lines").and_then(Value::as_array);
                        if let Some(lines) = lines {
                            let sum =
                                |key: &str| lines.iter().filter_map(|one| one.get(key)?.as_u64()).sum::<u64>() as usize;
                            step.added = Some(sum("added"));
                            step.removed = Some(sum("removed"));
                        }
                        if let Some(ended) = event.pointer("/step/ended") {
                            step.passed = ended.get("passed").and_then(Value::as_bool);
                            step.code = ended.get("code").and_then(Value::as_i64);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    (said, turns)
}

/// The files a conversation changed, by the paths it named, made whole from its folder: only
/// changes that were made, not those that failed.
fn edited(events: &[(u64, Value)], cwd: &str) -> BTreeSet<PathBuf> {
    let mut asked: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut made = BTreeSet::new();
    for (_, event) in events {
        let update = &event["update"];
        let id = update.get("toolCallId").and_then(Value::as_str).unwrap_or_default();
        match update.get("sessionUpdate").and_then(Value::as_str) {
            Some("tool_call") if update.get("kind").and_then(Value::as_str) == Some("edit") => {
                let paths = update.get("locations").and_then(Value::as_array).into_iter().flatten();
                asked.insert(id, paths.filter_map(|place| place.get("path")?.as_str()).collect());
            }
            Some("tool_call_update") if update.get("status").and_then(Value::as_str) != Some("failed") => {
                for path in asked.remove(id).unwrap_or_default() {
                    made.insert(Path::new(cwd).join(path));
                }
            }
            _ => {}
        }
    }
    made
}

/// What of the files a conversation changed is still not committed in its folder, as git says.
fn left(cwd: &Path, edited: &BTreeSet<PathBuf>) -> Changed {
    let top = std::process::Command::new("git")
        .arg("-C")
        .arg(cwd)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["rev-parse", "--show-toplevel"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| PathBuf::from(String::from_utf8_lossy(&output.stdout).trim()));
    let Some(top) = top else { return Changed { git: false, files: vec![] } };
    let Ok(changes) = crate::gitops::changes(&top) else { return Changed { git: false, files: vec![] } };
    let (top, here) = (real(&top), real(cwd));
    let wanted: BTreeSet<PathBuf> = edited.iter().map(|path| real(path)).collect();
    let files = changes
        .into_iter()
        .filter_map(|file| {
            let whole = top.join(&file.path);
            wanted.contains(&whole).then(|| Left {
                // From the folder it worked in, with `/` as git writes it: on Windows `whole` is written with `\`.
                path: crate::review::relative_to(&here, &whole.to_string_lossy()).unwrap_or_else(|| file.path.clone()),
                kind: file.kind,
                added: file.added,
                removed: file.removed,
                binary: file.binary,
            })
        })
        .collect();
    Changed { git: true, files }
}

impl Manager {
    /// The open task a conversation is: brought in before, or begun here with the agent's own session.
    ///
    /// One brought in is kept under the conversation's own name, not read from the task's session: an
    /// agent that could not pick the session up starts a new one, and the task is the same conversation
    /// all the same.
    fn task_of<'a>(&self, tasks: &'a [TaskRow], agent: &str, session: &str) -> Option<&'a TaskRow> {
        let kept = self.store().setting(&format!("{BROUGHT_IN}{agent}.{session}")).ok().flatten();
        // One that was archived since is out of sight: the conversation can be brought in again.
        kept.and_then(|id| tasks.iter().find(|task| task.id == id)).or_else(|| {
            tasks.iter().find(|task| task.agent_id == agent && task.agent_session.as_deref() == Some(session))
        })
    }

    /// Who goes on with a conversation of `source`: its own agent, when this computer knows it, which
    /// picks its session up when the conversation's folder is there; otherwise the agent new tasks
    /// get, or the first one that can start, told what was said.
    fn taker(&self, source: Source, folder_there: bool) -> Taker {
        let registry = self.registry();
        if let Some(agent) = registry.get(source.id()) {
            return Taker {
                agent_id: Some(agent.id.clone()),
                name: Some(agent.name.clone()),
                resumes: folder_there,
                why: (!folder_there).then_some("gone"),
                note: if agent.available { None } else { agent.note.clone() },
            };
        }
        let other = self
            .default_agent()
            .and_then(|id| registry.get(&id).cloned())
            .or_else(|| registry.list().iter().find(|agent| agent.available).cloned());
        match other {
            Some(agent) => Taker {
                agent_id: Some(agent.id.clone()),
                name: Some(agent.name.clone()),
                resumes: false,
                why: Some(if folder_there { "missing" } else { "gone" }),
                note: None,
            },
            None => Taker { agent_id: None, name: None, resumes: false, why: Some("none"), note: None },
        }
    }

    /// Every conversation the agents keep on this computer: those of the projects, each with its
    /// project and the task it is, newest first; and the folders of the others that are still there.
    pub fn conversations(&self, homes: &Homes) -> Result<Listing> {
        let projects = self.store().projects()?;
        let tasks = self.store().tasks()?;
        let known: Vec<PathBuf> = projects.iter().map(|project| PathBuf::from(&project.path)).collect();
        let mut sources = Vec::new();
        let mut all: Vec<Found> = Vec::new();
        for source in Source::ALL {
            let Some(home) = homes.of(source) else { continue };
            let read = match source {
                Source::Claude => claude::list(home),
                Source::Codex => codex::list(home),
                Source::Gemini => gemini::list(home, &known),
            };
            match read {
                Ok(None) => {}
                Ok(Some(found)) => {
                    if !found.is_empty() {
                        sources.push(Seen {
                            agent: source.id(),
                            name: source.name(),
                            found: found.len(),
                            problem: None,
                        });
                    }
                    all.extend(found.into_iter().map(|(_, one)| one));
                }
                Err(error) => sources.push(Seen {
                    agent: source.id(),
                    name: source.name(),
                    found: 0,
                    problem: Some(format!("{error:#}")),
                }),
            }
        }
        all.sort_by(|a, b| b.last_at.cmp(&a.last_at).then_with(|| a.id.cmp(&b.id)));

        let mut conversations = Vec::new();
        let mut per_project: HashMap<String, usize> = HashMap::new();
        let mut others: BTreeMap<String, Other> = BTreeMap::new();
        let ours = self.data_dir().to_path_buf();
        for mut one in all {
            match project_of(&projects, &tasks, Path::new(&one.cwd)) {
                Some(project) => {
                    let listed = per_project.entry(project.clone()).or_default();
                    *listed += 1;
                    if *listed > MOST_LISTED {
                        continue;
                    }
                    if let Some(task) = self.task_of(&tasks, one.agent, &one.id) {
                        one.task_id = Some(task.id.clone());
                        one.task_title = Some(task.title.clone());
                    }
                    one.project_id = Some(project);
                    conversations.push(one);
                }
                // A folder of the editor's own (a working copy of a task) is not one to add as a project.
                None if one.folder_there && !Path::new(&one.cwd).starts_with(&ours) => {
                    let other = others.entry(one.cwd.clone()).or_insert_with(|| Other {
                        folder: one.cwd.clone(),
                        count: 0,
                        last_at: 0,
                        agents: vec![],
                    });
                    other.count += 1;
                    other.last_at = other.last_at.max(one.last_at);
                    if !other.agents.contains(&one.agent) {
                        other.agents.push(one.agent);
                    }
                }
                None => {}
            }
        }
        let mut others: Vec<Other> = others.into_values().collect();
        others.sort_by(|a, b| b.last_at.cmp(&a.last_at).then_with(|| a.folder.cmp(&b.folder)));
        Ok(Listing {
            home: dirs::home_dir().map(|home| home.to_string_lossy().into_owned()),
            sources,
            conversations,
            others,
        })
    }

    /// The conversations Claude Code had in a project's folder, newest first.
    pub fn claude_sessions(&self, project_id: &str, claude: &Path) -> Result<Vec<Found>> {
        let project = self.store().project(project_id)?;
        let listing = self.conversations(&Homes::only_claude(claude))?;
        Ok(listing
            .conversations
            .into_iter()
            .filter(|one| one.project_id.as_deref() == Some(project.id.as_str()))
            .collect())
    }

    /// Finds a conversation of `source` by its name and reads it whole. With `root`, only one that
    /// began inside that folder is taken.
    async fn read_one(
        &self,
        source: Source,
        session: &str,
        homes: &Homes,
        root: Option<PathBuf>,
    ) -> Result<Conversation> {
        if !is_session_name(session) {
            bail!("That is not the name of a conversation");
        }
        let home = homes
            .of(source)
            .ok_or_else(|| anyhow!("This computer has no home folder to look for {} in", source.name()))?
            .to_path_buf();
        let known: Vec<PathBuf> = self.store().projects()?.iter().map(|project| PathBuf::from(&project.path)).collect();
        let session = session.to_string();
        let gone = if root.is_some() {
            "That conversation is not among the ones of this project any more"
        } else {
            "That conversation is not on this computer any more"
        };
        // A name is never used as a path: it was checked above to be letters, digits and dashes.
        let read = tokio::task::spawn_blocking(move || -> Result<Conversation> {
            let read = match source {
                Source::Claude => {
                    let file = claude::find(&home, &session).ok_or_else(|| anyhow!(gone))?;
                    // One that cannot be listed (nobody spoke in it) is read anyway, to be refused in those words.
                    let inside =
                        |root: &PathBuf| claude::peek(&file).is_none_or(|one| Path::new(&one.cwd).starts_with(root));
                    if !root.as_ref().is_none_or(inside) {
                        bail!(gone);
                    }
                    claude::read(&file)?
                }
                Source::Codex => codex::read(&codex::find(&home, &session).ok_or_else(|| anyhow!(gone))?)?,
                Source::Gemini => {
                    let (file, cwd) = gemini::find(&home, &session, &known).ok_or_else(|| anyhow!(gone))?;
                    gemini::read(&file, &cwd)?
                }
            };
            // Read whole, it says for certain where it worked.
            if root.as_ref().is_some_and(|root| !Path::new(&read.cwd).starts_with(root)) {
                bail!(gone);
            }
            Ok(read)
        })
        .await??;
        Ok(read)
    }

    /// A conversation as it is shown before it is brought in: who had it, with which model, what it
    /// changed that is still not committed in its folder, and where it stopped. With `all`, every
    /// thing said in it, each cut shorter.
    pub async fn conversation(&self, source: Source, session: &str, homes: &Homes, all: bool) -> Result<Detail> {
        let read = self.read_one(source, session, homes, None).await?;
        let projects = self.store().projects()?;
        let tasks = self.store().tasks()?;
        let task = self.task_of(&tasks, read.agent, &read.session);
        let folder_there = Path::new(&read.cwd).is_dir();
        let (said, turns) = sayings(&read.events, &read.cwd);
        let tool_calls = read
            .events
            .iter()
            .filter(|(_, event)| event.pointer("/update/sessionUpdate").and_then(Value::as_str) == Some("tool_call"))
            .count();
        let made = edited(&read.events, &read.cwd);
        let cwd = PathBuf::from(&read.cwd);
        let (changed, branch_now) = if folder_there {
            let edited = made.clone();
            tokio::task::spawn_blocking(move || (Some(left(&cwd, &edited)), crate::gitops::current_branch(&cwd)))
                .await?
        } else {
            (None, None)
        };
        // Where it stopped: from the turn before the last on, the last few; or everything.
        let (most, words) = if all { (MOST_SAID, MOST_WORDS) } else { (LAST_SAID, LAST_WORDS) };
        let from = if all { 0 } else { turns.len().checked_sub(2).map_or(0, |turn| turns[turn]) };
        let from = from.max(said.len().saturating_sub(most));
        let said_before = from;
        let said: Vec<Said> = said
            .into_iter()
            .skip(from)
            .map(|mut one| {
                if let Some((at, _)) = one.text.char_indices().nth(words) {
                    one.text.truncate(at);
                    one.text.push('…');
                }
                one.steps_before = one.steps.len().saturating_sub(STEPS_SHOWN);
                one.steps.drain(..one.steps_before);
                one
            })
            .collect();
        let last_at = read.events.last().map_or(read.started_at, |(at, _)| *at);
        Ok(Detail {
            found: Found {
                agent: read.agent,
                id: read.session.clone(),
                title: read.title.clone(),
                started_at: read.started_at,
                last_at,
                cwd: read.cwd.clone(),
                folder_there,
                branch: read.branch.clone(),
                task_id: task.map(|task| task.id.clone()),
                task_title: task.map(|task| task.title.clone()),
                project_id: project_of(&projects, &tasks, Path::new(&read.cwd)),
            },
            model: read.model,
            branch_now,
            turns: turns.len(),
            tool_calls,
            edited: made.len(),
            changed,
            said,
            said_before,
            taker: self.taker(source, folder_there),
        })
    }

    /// Makes a task of one conversation of Claude Code in a project: its words and tool calls, in
    /// the folder it worked in.
    pub async fn import_claude_session(
        self: &Arc<Self>,
        project_id: &str,
        session: &str,
        claude: &Path,
    ) -> Result<TaskInfo> {
        self.bring_in(Source::Claude, session, &Homes::only_claude(claude), Some(project_id)).await
    }

    /// Makes a task of one conversation: its words and tool calls, in the folder it worked in, in the
    /// project whose folder that is (or the one given, which it has to be in).
    pub async fn bring_in(
        self: &Arc<Self>,
        source: Source,
        session: &str,
        homes: &Homes,
        project_id: Option<&str>,
    ) -> Result<TaskInfo> {
        if !is_session_name(session) {
            bail!("That is not the name of a conversation");
        }
        let given = project_id.map(|id| self.store().project(id)).transpose()?;
        let tasks = self.store().tasks()?;
        if let Some(task) = self.task_of(&tasks, source.id(), session) {
            bail!("That conversation is a task here already: {}", task.title);
        }
        let read =
            self.read_one(source, session, homes, given.as_ref().map(|project| PathBuf::from(&project.path))).await?;
        let project = match given {
            Some(project) => project,
            None => {
                let projects = self.store().projects()?;
                let id = project_of(&projects, &tasks, Path::new(&read.cwd)).ok_or_else(|| {
                    anyhow!("The folder that conversation worked in is no project here: add it as a project first")
                })?;
                self.store().project(&id)?
            }
        };

        let id = uuid::Uuid::new_v4().to_string();
        let project_path = PathBuf::from(&project.path);
        let there = Path::new(&read.cwd).is_dir();
        // Its own folder, on the branch that folder is on now. When the folder is gone (a working copy
        // that was removed), the task gets one of its own, as any new task does, and the agent cannot
        // pick its session up there: it is told what was said instead.
        let (cwd, branch, base_branch) = if there {
            let cwd = PathBuf::from(&read.cwd);
            let in_git = crate::git::is_repo_with_commits(&cwd).await;
            let branch = if in_git { crate::git::current_branch(&cwd).await } else { None };
            let base = if in_git { crate::git::current_branch(&project_path).await } else { None };
            (cwd, branch, base)
        } else {
            self.prepare_folder(&project, &id, &read.title, None).await?
        };
        let taker = self.taker(source, there);
        let agent_id = taker.agent_id.clone().ok_or_else(|| anyhow!("No agent is set up to take the conversation"))?;
        let agent_name = taker.name.clone().unwrap_or_else(|| agent_id.clone());

        let mut events = Vec::with_capacity(read.events.len() + 3);
        let started = json!({
            "type": "agent_started", "agentId": agent_id, "resumed": false, "imported": true, "agentInfo": source.info()
        });
        events.push((read.started_at, started));
        events.extend(read.events);
        let last_at = events.last().map_or(read.started_at, |(at, _)| *at);
        let from = source.name();
        let note = match taker.why {
            None => {
                format!("This conversation was brought in from {from}. Your next message wakes {agent_name} in it.")
            }
            Some("gone") => format!(
                "This conversation was brought in from {from}. The folder it worked in is gone, so the task has a working copy of its own; the agent is told what was said."
            ),
            Some(_) => format!(
                "This conversation was brought in from {from}. {from} is not set up here, so {agent_name} takes it and is told what was said."
            ),
        };
        events.push((last_at, json!({ "type": "tracker", "text": note })));
        events.push((last_at, json!({ "type": "state", "state": TaskState::Asleep })));
        let stored: Vec<(u64, u64, Value)> = events
            .into_iter()
            .enumerate()
            .map(|(seq, (at, mut event))| {
                event["taskId"] = json!(id);
                event["seq"] = json!(seq);
                event["at"] = json!(at);
                (seq as u64, at, event)
            })
            .collect();

        let row = TaskRow {
            id: id.clone(),
            project_id: project.id.clone(),
            title: read.title,
            agent_id,
            cwd: cwd.to_string_lossy().into_owned(),
            branch,
            base_branch,
            issue: None,
            agent_session: taker.resumes.then(|| read.session.clone()),
            created_at: read.started_at,
            // Everything in it was read already, where it was said.
            seen_seq: stored.len() as i64 - 1,
        };
        self.store().insert_task(&row)?;
        self.store().insert_events(&id, &stored)?;
        self.store().set_setting(&format!("{BROUGHT_IN}{}.{}", source.id(), read.session), Some(&id))?;
        let info = self.task(&id)?;
        self.broadcast("task.created", json!(info));
        Ok(info)
    }
}

/// The commands that bring conversations in.
///
/// - `import.list {}` gives every conversation there is to bring in (see `Listing`).
/// - `import.show { agent, sessionId, all? }` gives one as it is shown before (see `Detail`).
/// - `import.take { agent, sessionId, projectId? }` makes the task and gives it.
pub async fn command(manager: &Arc<Manager>, method: &str, params: &Value) -> Result<Value> {
    let text =
        |name: &str| params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"));
    let homes = Homes::here();
    let source = || {
        let agent = text("agent")?;
        Source::of(agent).ok_or_else(|| anyhow!("Conversations of {agent} cannot be brought in"))
    };
    match method {
        "import.list" => {
            let manager = manager.clone();
            let listing = tokio::task::spawn_blocking(move || manager.conversations(&homes)).await??;
            Ok(json!(listing))
        }
        "import.show" => {
            let all = params.get("all").and_then(Value::as_bool).unwrap_or(false);
            Ok(json!(manager.conversation(source()?, text("sessionId")?, &homes, all).await?))
        }
        "import.take" => {
            let project = params.get("projectId").and_then(Value::as_str);
            let info = manager
                .bring_in(source()?, text("sessionId")?, &homes, project)
                .await
                .context("Could not bring it in")?;
            Ok(json!(info))
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_is_the_first_line_that_says_something() {
        assert_eq!(title_of("\n  Fix the login limit  \nand more"), "Fix the login limit");
        assert_eq!(
            title_of("Background (from the session that started this one):\n\nRename the limiter"),
            "Rename the limiter"
        );
        assert_eq!(title_of("Only a heading:"), "Only a heading:");
        assert_eq!(title_of(&"x".repeat(200)).chars().count(), 91);
        assert_eq!(title_of(""), "");
    }

    #[test]
    fn the_name_of_a_session_is_never_a_path() {
        assert!(is_session_name("44ad9d37-c7c7-4257-8277-3c1d6c74921e"));
        assert!(!is_session_name("../../etc/passwd") && !is_session_name("") && !is_session_name("a/b"));
    }

    #[test]
    fn what_was_said_is_told_as_the_user_s_words_and_the_agent_s_with_the_steps_after_them() {
        let mut turns = Turns::default();
        turns.saw(Some(1_000));
        turns.user("Fix the cart");
        turns.words("Looking.");
        turns.words("Found it.");
        let call = |id: &str, kind: &str, title: &str, path: Option<&str>| {
            let mut update = json!({ "sessionUpdate": "tool_call", "toolCallId": id, "kind": kind, "title": title,
                "_meta": { "codex": { "toolName": if kind == "edit" { "apply_patch" } else { "shell" } } } });
            if let Some(path) = path {
                update["locations"] = json!([{ "path": path }]);
            }
            update
        };
        let done =
            |id: &str, status: &str| json!({ "sessionUpdate": "tool_call_update", "toolCallId": id, "status": status });
        // A made-up folder, whole on every system; the file in it as the system joins the two, which on
        // Windows is with `\`.
        let shop = crate::paths::here("/w/shop");
        let cart = Path::new(&shop).join("src").join("cart.ts").to_string_lossy().into_owned();
        turns.update(call("e1", "edit", "Edit cart.ts", Some(&cart)), None);
        turns.update(done("e1", "completed"), Some(json!({ "lines": [{ "path": cart, "added": 3, "removed": 1 }] })));
        turns.update(call("e2", "edit", "Edit gone.ts", Some(&crate::paths::here("/w/shop/src/gone.ts"))), None);
        turns.update(done("e2", "failed"), None);
        turns.update(call("c1", "execute", "`npm test`", None), None);
        turns.update(done("c1", "failed"), Some(json!({ "ended": { "passed": false, "code": 1 } })));
        turns.words("One fails.");
        turns.saw(Some(2_000));
        turns.user("Fix it too");
        turns.words("Done.");
        let (title, started, events) = turns.done().unwrap();
        assert_eq!((title.as_str(), started), ("Fix the cart", 1_000));

        let (said, starts) = sayings(&events, &shop);
        assert_eq!(starts, [0, 3]);
        let told: Vec<(&str, &str, usize)> =
            said.iter().map(|one| (one.who, one.text.as_str(), one.steps.len())).collect();
        assert_eq!(
            told,
            [
                ("you", "Fix the cart", 0),
                ("agent", "Looking.\n\nFound it.", 3),
                ("agent", "One fails.", 0),
                ("you", "Fix it too", 0),
                ("agent", "Done.", 0)
            ]
        );
        let steps = &said[1].steps;
        assert_eq!(
            (steps[0].tool.as_str(), steps[0].what.as_str(), steps[0].added, steps[0].removed),
            ("apply_patch", "src/cart.ts", Some(3), Some(1)),
            "named from the folder with `/`, as everywhere in the editor"
        );
        assert!(steps[1].failed && steps[1].added.is_none());
        assert_eq!((steps[2].what.as_str(), steps[2].passed, steps[2].code), ("npm test", Some(false), Some(1)));
        // Only the change that was made is counted as one.
        assert_eq!(edited(&events, &shop), BTreeSet::from([PathBuf::from(crate::paths::here("/w/shop/src/cart.ts"))]));
    }

    #[test]
    fn a_folder_is_the_deepest_project_s_it_is_in_or_that_of_a_task_working_in_it() {
        let project = |id: &str, path: &str| Project {
            id: id.into(),
            name: id.into(),
            path: path.into(),
            folder: None,
            created_at: 0,
        };
        let projects = [project("outer", "/w"), project("inner", "/w/shop")];
        let task = TaskRow {
            id: "t".into(),
            project_id: "inner".into(),
            title: "t".into(),
            agent_id: "codex".into(),
            cwd: "/data/worktrees/t".into(),
            branch: None,
            base_branch: None,
            issue: None,
            agent_session: None,
            created_at: 0,
            seen_seq: -1,
        };
        assert_eq!(project_of(&projects, &[], Path::new("/w/shop/web")).as_deref(), Some("inner"));
        assert_eq!(project_of(&projects, &[], Path::new("/w/other")).as_deref(), Some("outer"));
        assert_eq!(
            project_of(&projects, &[], Path::new("/w-two")),
            None,
            "a neighbour whose name begins the same is not inside"
        );
        assert_eq!(
            project_of(&projects, std::slice::from_ref(&task), Path::new("/data/worktrees/t/web")).as_deref(),
            Some("inner")
        );
    }
}
