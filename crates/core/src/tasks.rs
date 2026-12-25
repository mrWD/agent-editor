//! Tasks: the unit of work. A task belongs to a project, has one conversation
//! with an agent, and lives in its own folder.
//!
//! A task is stored; its agent is not. The agent is a process that exists only
//! while the core runs. A task without a running agent is "asleep": everything
//! said so far is kept, and the next message wakes it with a fresh agent that
//! is told what was said before.
//!
//! Everything that happens in a task becomes an event. Events are written to
//! the store and sent to every connected interface at the same time.
//!
//! An agent speaks ACP, and what follows here is about that. One that does
//! not runs in a terminal instead: see `terminal`.
//!
//! A task can have more chats beside its own conversation, each with an agent
//! of its own: see `chats`. Nothing here knows of them but the few places that
//! must stop their agents with the task's.

mod chats;
mod terminal;

pub use chats::ChatInfo;

use crate::acp::{Connection, Incoming, RpcError};
use crate::agents::{AgentDef, Registry, Speaks};
use crate::git;
use crate::hosts::Hosts;
use crate::marks::Author;
use crate::review;
use crate::store::{Project, Store, TaskIssue, TaskRow};
use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::{broadcast, mpsc};

/// How long an agent may take to answer `initialize` and `session/new`.
/// Generous on purpose: the first start of a real agent downloads it.
const START_TIMEOUT: Duration = Duration::from_secs(180);

/// How much of the earlier conversation a newly woken agent is told, in characters.
const RECAP_LIMIT: usize = 4000;

/// Where a task stands right now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    /// The agent finished its turn and waits for the next message.
    Idle,
    /// The agent is working on a message.
    Running,
    /// The agent asked for permission and waits for the answer.
    WaitingPermission,
    /// No agent process. The next message starts one.
    Asleep,
}

/// A task as the interface sees it: what is stored plus its live state.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskInfo {
    #[serde(flatten)]
    pub row: TaskRow,
    pub state: TaskState,
    /// What the running agent lets the user set for this session (mode, model and
    /// the like) and the commands it knows. `None` while no agent is running.
    pub config: Option<Value>,
    /// The race this task is an entrant of, while that race is not decided. See `race`.
    pub race: Option<crate::race::RaceRef>,
}

/// The running agent of one task.
struct Live {
    conn: Arc<Connection>,
    /// The id the agent gave its session.
    acp_session_id: String,
    state: Mutex<TaskState>,
    /// Permission requests waiting for the user: our request id -> the agent's JSON-RPC id.
    permissions: Mutex<HashMap<String, Value>>,
    /// The folder the agent works in.
    cwd: PathBuf,
    /// Files the agent named in its tool calls this turn, relative to `cwd`.
    touched: Mutex<BTreeSet<String>>,
    /// The settings the agent offers for this session, as the agent describes them.
    options: Mutex<Value>,
    /// The commands the agent says it knows, such as its slash commands.
    commands: Mutex<Value>,
    /// True when the agent takes settings through `session/set_config_option`;
    /// older agents only know `session/set_mode`.
    has_config_options: bool,
    /// The project's rules as this session was last told them. They are told
    /// again only when they have changed.
    rules_told: Mutex<Option<String>>,
    /// True when the agent said it takes images in a message.
    takes_images: bool,
    /// True when the agent said it takes sound in a message.
    takes_audio: bool,
    /// True when the agent said it takes text as a resource of its own beside the message.
    takes_embedded: bool,
    /// What is known for sure of the agent's steps: the lines a change made, how a command ended.
    steps: Mutex<crate::steps::Steps>,
    /// The last thing the agent said about its limits in this turn (`_claude/rateLimit`), if it did:
    /// whether a limit refused the turn is read from it when the turn is over (see `limits`).
    limit_note: Mutex<Option<Value>>,
}

impl Live {
    /// The event of an update the agent sent. An update of a step carries, as `step`, what has just
    /// become known of it for sure: the lines a change made, how a command ended (see `steps`).
    fn event_of(&self, update: Value) -> Value {
        let step = self.steps.lock().unwrap().note(&update);
        let mut event = json!({ "type": "update", "update": update });
        if let Some(step) = step {
            event["step"] = step;
        }
        event
    }

    /// What the agent offers to set and the commands it knows, for the interface.
    fn config(&self) -> Value {
        json!({
            "options": self.options.lock().unwrap().clone(),
            "commands": self.commands.lock().unwrap().clone(),
            "images": self.takes_images,
            "audio": self.takes_audio,
            "embedded": self.takes_embedded
        })
    }

    /// Whether a message begins with one of the commands the agent said it knows, as in "/review the last commit".
    fn begins_with_command(&self, text: &str) -> bool {
        let Some(name) = text.strip_prefix('/').and_then(|rest| rest.split_whitespace().next()) else {
            return false;
        };
        self.commands
            .lock()
            .unwrap()
            .as_array()
            .is_some_and(|all| all.iter().any(|command| command.get("name").and_then(Value::as_str) == Some(name)))
    }

    /// Takes in an update about settings or commands. Returns false for any other update.
    fn note_config(&self, update: &Value) -> bool {
        match update.get("sessionUpdate").and_then(Value::as_str) {
            Some("config_option_update") => {
                if let Some(options) = update.get("configOptions").filter(|options| options.is_array()) {
                    *self.options.lock().unwrap() = options.clone();
                }
                true
            }
            Some("current_mode_update") => {
                if let Some(mode) = update.get("currentModeId").and_then(Value::as_str) {
                    set_current(&mut self.options.lock().unwrap(), "mode", mode);
                }
                true
            }
            Some("available_commands_update") => {
                *self.commands.lock().unwrap() = update.get("availableCommands").cloned().unwrap_or(json!([]));
                true
            }
            _ => false,
        }
    }
}

/// The settings a session offers, from the agent's answer to opening it. Agents
/// that only know modes get one setting, "mode", made from them.
fn options_of(session: &Value) -> Value {
    if let Some(options) = session.get("configOptions").filter(|options| options.is_array()) {
        return options.clone();
    }
    let Some(modes) = session.pointer("/modes/availableModes").and_then(Value::as_array) else {
        return json!([]);
    };
    let values: Vec<Value> = modes
        .iter()
        .map(
            |mode| json!({ "value": mode.get("id"), "name": mode.get("name"), "description": mode.get("description") }),
        )
        .collect();
    json!([{
        "id": "mode",
        "name": "Mode",
        "category": "mode",
        "type": "select",
        "currentValue": session.pointer("/modes/currentModeId"),
        "options": values
    }])
}

/// Marks `value` as the current one of a setting.
fn set_current(options: &mut Value, option_id: &str, value: &str) {
    for option in options.as_array_mut().into_iter().flatten() {
        if option.get("id").and_then(Value::as_str) == Some(option_id) {
            option["currentValue"] = json!(value);
        }
    }
}

/// Where the user's choice of a setting is kept, per agent.
fn option_setting(agent_id: &str, option_id: &str) -> String {
    format!("agent.{agent_id}.{option_id}")
}

/// Where a task's own choice of a setting is kept.
fn task_setting(task_id: &str, option_id: &str) -> String {
    format!("task.{task_id}.{option_id}")
}

/// Where the settings an agent offered last are kept: what a new task can be given before its agent has started.
fn offers_setting(agent_id: &str) -> String {
    format!("offers.{agent_id}")
}

/// The values a setting can take, as the agent listed them.
fn values_of(option: &Value) -> Vec<String> {
    option
        .get("options")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|one| one.get("value")?.as_str().map(str::to_string))
        .collect()
}

/// True for the setting that says how much the agent may do without asking.
fn is_mode(option: &Value) -> bool {
    option.get("category").and_then(Value::as_str) == Some("mode")
        || option.get("id").and_then(Value::as_str) == Some("mode")
}

/// A branch that is there already, for a task that goes on with the work of a request or of a
/// branch instead of starting on a branch of its own made from what the project has checked out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OnBranch {
    pub branch: String,
    /// The branch the request is to be merged into: what the task's changes are compared with.
    pub base: Option<String>,
    /// True when the task works apart from the branch: on a branch of its own made from it, which
    /// is then what its changes are compared with. An entrant of a race does, since one branch
    /// cannot be open in two working copies at once. The branch must be one the project has
    /// itself (see `git::branch_here`).
    pub apart: bool,
}

/// Owns every task and every running agent.
pub struct Manager {
    /// The agents found at start, with the commands they come with.
    registry: Registry,
    /// The agents as they are started now: the ones above with what the user changed in Settings, and the user's own.
    pub(crate) agents_now: RwLock<Arc<Registry>>,
    /// Who is looking at the editor, and how the user is told when nobody is.
    pub(crate) notifier: crate::notify::Notifier,
    /// The helper that keeps the computer awake while an agent works.
    pub(crate) awake: crate::awake::KeepAwake,
    /// The load of the computer and what the editor is doing to keep it under the user's limit.
    pub(crate) load: crate::load::Load,
    /// The folders of the tasks on screen, watched for what other programs do in them.
    pub(crate) watch: crate::watch::Watch,
    store: Store,
    data_dir: PathBuf,
    live: RwLock<HashMap<String, Arc<Live>>>,
    /// The chats beside the tasks' own conversations, and their running agents.
    chats: chats::Chats,
    /// The agents that run in a terminal because they do not speak the protocol, by task.
    seated: RwLock<HashMap<String, Arc<terminal::Seat>>>,
    /// The terminals such agents run in, lent by the server once it has them.
    terminals: OnceLock<Arc<crate::terminals::Terminals>>,
    /// The relays of the Preview and the programs it runs, lent by the server: a check of a
    /// task's site that runs by itself finds the site and the browser through them.
    previews: RwLock<Option<Arc<crate::preview::Previews>>>,
    /// How long such an agent must print nothing for its turn to be over, in
    /// milliseconds. Zero: as long as the core was started to wait.
    terminal_quiet_ms: std::sync::atomic::AtomicU64,
    /// Where the shells of this core's terminals keep their settings and their history, when
    /// that is not the user's own home. Set by tests alone.
    shells_apart: Mutex<Option<PathBuf>>,
    /// The number the next event of each task gets.
    seqs: Mutex<HashMap<String, u64>>,
    /// Files the user changed by hand that the task's agent has not been told about yet.
    manual: Mutex<HashMap<String, BTreeSet<String>>>,
    /// Tasks whose user is in the middle of a run of edits by hand: one checkpoint covers the run.
    pub(crate) hand_edits: Mutex<std::collections::HashSet<String>>,
    /// The checks that were run in each task, and how they ended.
    pub checks: crate::checks::Checks,
    /// The tests that were run in each task from the code, and how each went.
    pub tests: crate::testrun::Tests,
    /// Where the core's own web server listens, once it does. Agents are given this address for the editor's tools.
    pub(crate) mcp_base: Mutex<Option<String>>,
    /// The keys agents call the editor's tools with, each with the task it was made for.
    pub(crate) mcp_keys: Mutex<HashMap<String, String>>,
    /// The pictures of the message that is on its way to a task's agent.
    pictures: Mutex<HashMap<String, Vec<crate::pictures::Picture>>>,
    /// What else goes with that message: files, text, a commit.
    attached: Mutex<HashMap<String, Vec<crate::attached::Attached>>>,
    /// The way out to GitHub, GitLab, Bitbucket, Linear and Docker.
    pub(crate) hosts: Hosts,
    /// What was last read from those services, so screens do not ask them on every look.
    pub(crate) remembered: crate::integrations::Remembered,
    /// What each task's agent is doing for the task's plan right now.
    pub(crate) plans: crate::plan::Plans,
    /// Which run of each task's team is the one that counts: a run that was stopped and gone on from is not.
    pub(crate) team_runs: Mutex<HashMap<String, u64>>,
    /// What of Sentry is under way: a sign-in that waits to be approved, a token that was renewed.
    pub(crate) sentry: crate::sentry::UnderWay,
    /// The windows asked to send the text they have not saved, before the app closes.
    pub(crate) flushes: crate::unsaved::Flushes,
    /// What Health read of each project's files, given again while they have not changed.
    pub(crate) health_kept: crate::health::Kept,
    events: broadcast::Sender<Value>,
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The first line of a message, cut to a length that fits a list row.
fn title_from(text: &str) -> String {
    let line = text.trim().lines().next().unwrap_or("").trim();
    let mut title: String = line.chars().take(90).collect();
    if line.chars().count() > 90 {
        title.push('…');
    }
    title
}

impl Manager {
    pub fn new(registry: Registry, store: Store, data_dir: PathBuf) -> Arc<Self> {
        Self::with_hosts(registry, store, data_dir, Hosts::detect())
    }

    /// Like `new`, with the way out to GitHub, GitLab, Linear and Docker given. Tests pass stand-ins.
    pub fn with_hosts(registry: Registry, store: Store, data_dir: PathBuf, hosts: Hosts) -> Arc<Self> {
        let (events, _) = broadcast::channel(4096);
        let agents_now = RwLock::new(Arc::new(crate::settings::agents_as_set(&registry, &store)));
        hosts.use_bitbucket(&store);
        Arc::new(Self {
            registry,
            agents_now,
            notifier: Default::default(),
            awake: Default::default(),
            load: Default::default(),
            watch: Default::default(),
            store,
            data_dir,
            live: RwLock::new(HashMap::new()),
            chats: Default::default(),
            seated: RwLock::new(HashMap::new()),
            terminals: OnceLock::new(),
            previews: RwLock::new(None),
            terminal_quiet_ms: Default::default(),
            shells_apart: Mutex::new(None),
            seqs: Mutex::new(HashMap::new()),
            manual: Mutex::new(HashMap::new()),
            hand_edits: Mutex::new(Default::default()),
            sentry: Default::default(),
            checks: Default::default(),
            tests: Default::default(),
            mcp_base: Mutex::new(None),
            mcp_keys: Mutex::new(HashMap::new()),
            pictures: Mutex::new(HashMap::new()),
            attached: Mutex::new(HashMap::new()),
            hosts,
            remembered: Default::default(),
            plans: Default::default(),
            team_runs: Default::default(),
            flushes: Default::default(),
            health_kept: Default::default(),
            events,
        })
    }

    /// The agents as they are started now. What comes back is the list of this
    /// moment: a change made in Settings afterwards is in the next one asked for.
    pub fn registry(&self) -> Arc<Registry> {
        self.agents_now.read().unwrap().clone()
    }

    /// The agents as they were found at start, before anything the user changed.
    pub(crate) fn agents_found(&self) -> &Registry {
        &self.registry
    }

    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    /// Puts the stored history right after the core was stopped without warning.
    ///
    /// At start no agent is running, so every task is asleep. If the last run
    /// ended abruptly, a task's history may still end with "working" or with a
    /// question nobody can answer any more. This closes those questions and
    /// records that the task is asleep. Call once, before serving.
    pub fn recover(&self) -> Result<()> {
        for row in self.store.tasks()? {
            let (open, was_awake) = left_open(&self.store.events(&row.id)?);
            for request_id in open {
                self.emit(
                    &row.id,
                    json!({ "type": "permission_resolved", "requestId": request_id, "optionId": Value::Null }),
                );
            }
            if was_awake {
                // The last run ended without a word. The task says so, not only that it sleeps.
                self.emit(
                    &row.id,
                    json!({
                        "type": "tracker",
                        "text": "The editor stopped without warning while this task’s agent was running. Nothing said so far is lost: your next message starts the agent again."
                    }),
                );
                self.emit(&row.id, json!({ "type": "state", "state": TaskState::Asleep }));
            }
        }
        // The chats beside the tasks' own conversations are put right the same way.
        self.recover_chats()?;
        // Deleted files are kept for a while, not for ever; so is what was not saved in tasks that are archived.
        self.empty_old_trash();
        self.unsaved_empty_old();
        // A team that was in the middle of a step is not any more.
        self.settle_teams();
        // Containers that were limited for the load when the last run ended get back what they had.
        self.load_restore_left_over();
        Ok(())
    }

    /// Live events, already wrapped for the interface.
    pub fn subscribe(&self) -> broadcast::Receiver<Value> {
        self.events.subscribe()
    }

    /// Writes one setting down. For the few places outside this crate's modules that keep a note.
    pub(crate) fn store_setting(&self, key: &str, value: &str) -> Result<()> {
        self.store.set_setting(key, Some(value))
    }

    pub(crate) fn store(&self) -> &Store {
        &self.store
    }

    pub(crate) fn broadcast(&self, event: &str, data: Value) {
        // No receivers is fine: nothing is lost that the store does not have.
        let _ = self.events.send(json!({ "event": event, "data": data }));
    }

    // ----- projects -----

    pub fn projects(&self) -> Result<Vec<Project>> {
        self.store.projects()
    }

    /// Adds a folder as a project. Adding the same folder again returns the project it already is.
    pub fn add_project(&self, path: &str, name: Option<String>) -> Result<Project> {
        let path = path.trim();
        if path.is_empty() {
            bail!("Give the folder of the project");
        }
        let real = crate::paths::real_path(Path::new(path)).with_context(|| format!("No such folder: {path}"))?;
        if !real.is_dir() {
            bail!("Not a folder: {path}");
        }
        let real_text = real.to_string_lossy().into_owned();
        if let Some(existing) = self.store.project_by_path(&real_text)? {
            return Ok(existing);
        }
        let fallback = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| real_text.clone());
        let project = Project {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.map(|n| n.trim().to_string()).filter(|n| !n.is_empty()).unwrap_or(fallback),
            path: real_text,
            folder: None,
            created_at: now_ms(),
        };
        self.store.insert_project(&project)?;
        // A new project starts with what Settings say new projects start with.
        self.start_project_as_set(&project.id);
        self.broadcast("projects.changed", json!({}));
        Ok(project)
    }

    /// Puts a project into a folder of projects. The folder is only a name: it is there while a project carries
    /// it, and an empty name takes the project out.
    pub fn set_project_folder(&self, id: &str, folder: Option<&str>) -> Result<Project> {
        let name = folder.map(str::trim).filter(|name| !name.is_empty());
        if name.is_some_and(|name| name.chars().count() > 40) {
            bail!("A folder's name is 40 characters at most.");
        }
        self.store.set_project_folder(id, name)?;
        self.broadcast("projects.changed", json!({}));
        self.store.project(id)
    }

    pub fn remove_project(&self, id: &str) -> Result<()> {
        self.store.remove_project(id)?;
        self.broadcast("projects.changed", json!({}));
        Ok(())
    }

    // ----- reading tasks -----

    pub(crate) fn data_root(&self) -> &Path {
        &self.data_dir
    }

    fn live_of(&self, task_id: &str) -> Option<Arc<Live>> {
        self.live.read().unwrap().get(task_id).cloned()
    }

    pub(crate) fn state_of(&self, task_id: &str) -> TaskState {
        self.live_of(task_id)
            .map(|live| *live.state.lock().unwrap())
            .or_else(|| self.seat_of(task_id).map(|seat| seat.state()))
            .unwrap_or(TaskState::Asleep)
    }

    /// The process a task's agent runs as, when it speaks the protocol and is running.
    pub(crate) fn agent_pid(&self, task_id: &str) -> Option<u32> {
        self.live_of(task_id)?.conn.pid()
    }

    /// Whether a task's agent can be sent a message of the editor's own: it speaks the protocol and is running.
    pub(crate) fn agent_can_be_told(&self, task_id: &str) -> bool {
        self.live_of(task_id).is_some_and(|live| !live.conn.has_ended())
    }

    /// The terminals the server lent, once it has.
    pub(crate) fn lent_terminals(&self) -> Option<Arc<crate::terminals::Terminals>> {
        self.terminals.get().cloned()
    }

    /// Lends the relays of the Preview to what runs without a whole core at hand. Lent again, the
    /// newer ones take the place of the older.
    pub fn lend_previews(&self, previews: Arc<crate::preview::Previews>) {
        // What the app's page on a simulator or an emulator says reaches the windows as an event.
        previews.devices.tell_through(self.events.clone());
        *self.previews.write().unwrap() = Some(previews);
    }

    /// The relays of the Preview the server lent, once it has.
    pub(crate) fn lent_previews(&self) -> Option<Arc<crate::preview::Previews>> {
        self.previews.read().unwrap().clone()
    }

    fn info(&self, row: TaskRow) -> TaskInfo {
        let state = self.state_of(&row.id);
        let config =
            self.live_of(&row.id).map(|live| live.config()).or_else(|| self.seat_of(&row.id).map(|seat| seat.config()));
        let race = self.race_ref(&row.id);
        TaskInfo { row, state, config, race }
    }

    /// The tasks finished at `since` or later: archived after the editor merged their request.
    pub fn finished_since(&self, since: u64) -> Result<Vec<crate::store::Finished>> {
        self.store.finished_since(since)
    }

    pub fn list(&self) -> Result<Vec<TaskInfo>> {
        Ok(self.store.tasks()?.into_iter().map(|row| self.info(row)).collect())
    }

    pub fn task(&self, task_id: &str) -> Result<TaskInfo> {
        Ok(self.info(self.store.task(task_id)?))
    }

    /// Every event of a task so far, oldest first.
    pub fn history(&self, task_id: &str) -> Result<Vec<Value>> {
        self.store.task(task_id)?;
        self.store.events(task_id)
    }

    /// The folder a task works in.
    pub fn cwd(&self, task_id: &str) -> Result<PathBuf> {
        Ok(PathBuf::from(self.store.task(task_id)?.cwd))
    }

    /// Remembers how far the user has read in a task.
    pub fn seen(&self, task_id: &str, seq: i64) -> Result<()> {
        self.store.set_seen(task_id, seq)
    }

    // ----- events -----

    /// Stores an event and sends it to every connected interface.
    pub(crate) fn emit(&self, task_id: &str, mut event: Value) {
        // Events are sent in the order of their numbers: an interface takes one that comes after a
        // later one for an event it has already, and leaves it out. So the number is held until
        // the event is on its way. Nothing done until then may write another event.
        let mut seqs = self.seqs.lock().unwrap();
        let seq = match seqs.get(task_id) {
            Some(n) => *n,
            None => self.store.next_seq(task_id).unwrap_or(0),
        };
        seqs.insert(task_id.to_string(), seq + 1);
        let at = now_ms();
        event["taskId"] = json!(task_id);
        event["seq"] = json!(seq);
        event["at"] = json!(at);
        if let Err(error) = self.store.insert_event(task_id, seq, at, &event) {
            tracing::error!("Could not store an event of task {task_id}: {error:#}");
        }
        // Some events are worth telling a user who is not looking, and say whether an agent is at work.
        self.after_event(task_id, &event);
        self.broadcast("task.event", event);
    }

    fn set_state(&self, task_id: &str, live: &Live, state: TaskState) {
        {
            let mut current = live.state.lock().unwrap();
            if *current == state {
                return;
            }
            *current = state;
        }
        self.emit(task_id, json!({ "type": "state", "state": state }));
    }

    // ----- starting agents -----

    fn agent(&self, agent_id: &str) -> Result<AgentDef> {
        let agent = self.registry().get(agent_id).ok_or_else(|| anyhow!("Unknown agent: {agent_id}"))?.clone();
        if !agent.available {
            bail!("{} is not available: {}", agent.name, agent.note.as_deref().unwrap_or("its command was not found"));
        }
        Ok(agent)
    }

    /// Starts the agent process in `cwd` and opens a session in it. With `resume`,
    /// and an agent that can, the session with that id is picked up again instead
    /// of a new one: the agent then remembers the conversation by itself.
    /// Returns the agent, what it sends, its answer to `initialize`, and whether
    /// the old session was picked up.
    ///
    /// `tools_for` is the task whose agent this is to be: it is given the editor's own tools.
    /// There is one key to those per task, so the agent of a chat beside the task's own
    /// conversation is started without (`None`): a key made for it would take the task's away.
    ///
    /// `task_id` is the task the agent works for, its own or a chat's: the agent and everything it
    /// starts carry it in their environment, so the load of what it leaves running is known to be
    /// the task's (see `load::measure`).
    async fn start_agent(
        &self,
        agent: &AgentDef,
        cwd: &Path,
        resume: Option<&str>,
        tools_for: Option<&str>,
        task_id: &str,
    ) -> Result<(Arc<Live>, mpsc::UnboundedReceiver<Incoming>, Value, bool)> {
        if !cwd.is_dir() {
            bail!("The task's folder is gone: {}", cwd.display());
        }
        let mut env = agent.env.clone();
        env.push((crate::load::measure::MARK.to_string(), task_id.to_string()));
        let (conn, mut incoming) = Connection::spawn(&agent.program, &agent.args, cwd, &env)?;

        let handshake = async {
            let init = conn
                .request(
                    "initialize",
                    json!({
                        "protocolVersion": 1,
                        "clientCapabilities": {
                            "fs": { "readTextFile": false, "writeTextFile": false },
                            "terminal": false
                        },
                        "clientInfo": {
                            "name": "agent-editor",
                            "title": "Agent Editor",
                            "version": env!("CARGO_PKG_VERSION")
                        }
                    }),
                )
                .await?;
            let can_load = init.pointer("/agentCapabilities/loadSession").and_then(Value::as_bool).unwrap_or(false);
            // The editor's own tools, for an agent that can reach a tool server by address.
            let can_reach =
                init.pointer("/agentCapabilities/mcpCapabilities/http").and_then(Value::as_bool).unwrap_or(false);
            let mut servers: Vec<Value> = match tools_for {
                Some(task_id) if can_reach => self.mcp_server_for(task_id).into_iter().collect(),
                _ => vec![],
            };
            // Then the tool servers of the user's own, as far as this agent can reach them.
            let can_sse =
                init.pointer("/agentCapabilities/mcpCapabilities/sse").and_then(Value::as_bool).unwrap_or(false);
            let (own, left_out) = self.tool_servers_for(crate::toolservers::Reach { http: can_reach, sse: can_sse });
            let given: Vec<Value> = own.iter().filter_map(|server| server.get("name").cloned()).collect();
            servers.extend(own);
            let tools = json!({
                "given": given,
                "leftOut": left_out.iter().map(|(name, why)| json!({ "name": name, "why": why })).collect::<Vec<_>>()
            });
            if let (Some(id), true) = (resume, can_load) {
                // A session the agent no longer has is not an error: a new one is opened below.
                if let Ok(mut loaded) =
                    conn.request("session/load", json!({ "sessionId": id, "cwd": cwd, "mcpServers": servers })).await
                {
                    loaded["sessionId"] = json!(id);
                    return Ok((init, loaded, true, tools));
                }
            }
            let created = conn.request("session/new", json!({ "cwd": cwd, "mcpServers": servers })).await?;
            Ok::<_, RpcError>((init, created, false, tools))
        };

        let (mut init, session, loaded, tools) = match tokio::time::timeout(START_TIMEOUT, handshake).await {
            Ok(Ok(found)) => found,
            Ok(Err(error)) => {
                conn.kill().await;
                bail!("{} did not start: {error}{}", agent.name, stderr_tail(&mut incoming));
            }
            Err(_) => {
                conn.kill().await;
                bail!("{} did not answer in time{}", agent.name, stderr_tail(&mut incoming));
            }
        };
        let Some(acp_session_id) = session.get("sessionId").and_then(Value::as_str) else {
            conn.kill().await;
            bail!("{} gave no session id", agent.name);
        };
        // While loading, the agent sends the old conversation again. It is in the
        // task's history already, so it is dropped; only what it says about its
        // settings and commands is kept.
        let mut replayed = Vec::new();
        if loaded {
            while let Ok(message) = incoming.try_recv() {
                if let Incoming::Notification { params, .. } = message {
                    replayed.push(params);
                }
            }
        }

        let has_config_options = session.get("configOptions").is_some_and(Value::is_array);
        // What the agent said it takes in a message besides words. What it did not say, it does not take.
        let takes = |what: &str| {
            init.pointer(&format!("/agentCapabilities/promptCapabilities/{what}"))
                .and_then(Value::as_bool)
                .unwrap_or(false)
        };
        let (takes_images, takes_audio, takes_embedded) = (takes("image"), takes("audio"), takes("embeddedContext"));
        let live = Arc::new(Live {
            conn,
            acp_session_id: acp_session_id.to_string(),
            state: Mutex::new(TaskState::Idle),
            permissions: Mutex::new(HashMap::new()),
            cwd: cwd.to_path_buf(),
            touched: Mutex::new(BTreeSet::new()),
            options: Mutex::new(options_of(&session)),
            commands: Mutex::new(json!([])),
            has_config_options,
            rules_told: Mutex::new(None),
            takes_images,
            takes_audio,
            takes_embedded,
            steps: Mutex::new(crate::steps::Steps::default()),
            limit_note: Mutex::new(None),
        });
        for params in &replayed {
            live.note_config(params.get("update").unwrap_or(&Value::Null));
        }
        // Which of the user's tool servers this session was given goes back with what the agent said of itself.
        init["toolServers"] = tools;
        Ok((live, incoming, init, loaded))
    }

    /// Sets what the user chose earlier on a session that has just started: the
    /// task's own choices first, then the ones made for this agent in other tasks.
    /// The mode is never carried from one task to another: a task that may edit
    /// without asking must not make every later task do the same. A choice the
    /// agent no longer offers is left alone.
    async fn apply_remembered(&self, live: &Live, agent_id: &str, task_id: &str) {
        let ids: Vec<String> = live
            .options
            .lock()
            .unwrap()
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|option| option.get("id")?.as_str().map(str::to_string))
            .collect();
        for option_id in ids {
            // Read anew each time: setting one thing, the model say, may change what another offers.
            let Some((mode, current, values)) = self.offered(live, &option_id) else { continue };
            let own = self.store.setting(&task_setting(task_id, &option_id)).ok().flatten();
            let shared = || self.store.setting(&option_setting(agent_id, &option_id)).ok().flatten();
            let Some(wanted) = own.or_else(|| if mode { None } else { shared() }) else { continue };
            if wanted != current
                && values.contains(&wanted)
                && let Err(error) = self.send_option(live, &option_id, &wanted).await
            {
                tracing::debug!("Could not set {option_id} for {agent_id}: {}", error.message);
            }
        }
        self.remember_offers(agent_id, live);
    }

    /// One setting as a session offers it now: whether it is the mode, what it is set to, and what it can be set to.
    fn offered(&self, live: &Live, option_id: &str) -> Option<(bool, String, Vec<String>)> {
        let options = live.options.lock().unwrap();
        let option =
            options.as_array()?.iter().find(|option| option.get("id").and_then(Value::as_str) == Some(option_id))?;
        Some((is_mode(option), option.get("currentValue")?.as_str()?.to_string(), values_of(option)))
    }

    /// Keeps what a session offers to set, so the next new task of this agent can be given its
    /// model before the agent has started. Kept as the agent said it; nothing is kept for an
    /// agent that offers nothing.
    fn remember_offers(&self, agent_id: &str, live: &Live) {
        let options = live.options.lock().unwrap().clone();
        if options.as_array().is_some_and(|all| !all.is_empty())
            && let Err(error) = self.store.set_setting(&offers_setting(agent_id), Some(&options.to_string()))
        {
            tracing::debug!("Could not keep what {agent_id} offers: {error}");
        }
    }

    /// What a new task of an agent can be given before the agent starts: the settings its last
    /// session offered, each on the choice made for this agent last. The mode is left out: how
    /// much an agent may do without asking is decided in the task, never ahead of it. Empty for an
    /// agent that has not run yet.
    pub fn offers(&self, agent_id: &str) -> Value {
        let kept = self.store.setting(&offers_setting(agent_id)).ok().flatten();
        let mut options: Vec<Value> = kept
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|all| all.as_array().cloned())
            .unwrap_or_default();
        options.retain(|option| !is_mode(option) && !values_of(option).is_empty());
        for option in &mut options {
            let Some(id) = option.get("id").and_then(Value::as_str) else { continue };
            let chosen = self.store.setting(&option_setting(agent_id, id)).ok().flatten();
            if let Some(chosen) = chosen.filter(|chosen| values_of(option).contains(chosen)) {
                option["currentValue"] = json!(chosen);
            }
        }
        json!(options)
    }

    /// Keeps what was chosen for a task before its agent started, so that `apply_remembered`
    /// sets it on the session: for this task, and as the choice of the next tasks of the agent,
    /// the same as a choice made in a running task. A choice of mode, of a setting the session
    /// does not offer, or of a value it does not list, is dropped.
    fn keep_choices(&self, live: &Live, agent_id: &str, task_id: &str, choices: &[(String, String)]) -> Result<()> {
        for (option_id, value) in choices {
            let Some((mode, _, values)) = self.offered(live, option_id) else { continue };
            if mode || !values.contains(value) {
                continue;
            }
            self.store.set_setting(&task_setting(task_id, option_id), Some(value))?;
            self.store.set_setting(&option_setting(agent_id, option_id), Some(value))?;
        }
        Ok(())
    }

    /// Tells the agent to change one setting of its session and keeps what it answers.
    async fn send_option(&self, live: &Live, option_id: &str, value: &str) -> Result<(), RpcError> {
        if live.has_config_options {
            let answer = live
                .conn
                .request(
                    "session/set_config_option",
                    json!({ "sessionId": live.acp_session_id, "configId": option_id, "value": value }),
                )
                .await?;
            if let Some(options) = answer.get("configOptions").filter(|options| options.is_array()) {
                *live.options.lock().unwrap() = options.clone();
                return Ok(());
            }
        } else if option_id == "mode" {
            live.conn.request("session/set_mode", json!({ "sessionId": live.acp_session_id, "modeId": value })).await?;
        } else {
            return Err(RpcError {
                code: -32601,
                message: format!("This agent has no setting called {option_id}"),
                data: None,
            });
        }
        set_current(&mut live.options.lock().unwrap(), option_id, value);
        Ok(())
    }

    /// Changes one setting of a task's agent, such as its model or its mode, and
    /// remembers the choice for the next tasks with the same agent.
    pub async fn set_option(&self, task_id: &str, option_id: &str, value: &str) -> Result<Value> {
        let row = self.store.task(task_id)?;
        let Some(live) = self.live_of(task_id) else {
            bail!("No agent is running in this task. Send a message first; it starts one.");
        };
        let mode = live
            .options
            .lock()
            .unwrap()
            .as_array()
            .into_iter()
            .flatten()
            .any(|option| option.get("id").and_then(Value::as_str) == Some(option_id) && is_mode(option));
        self.send_option(&live, option_id, value).await.map_err(|error| anyhow!("{}", error.message))?;
        self.store.set_setting(&task_setting(task_id, option_id), Some(value))?;
        if !mode {
            self.store.set_setting(&option_setting(&row.agent_id, option_id), Some(value))?;
        }
        self.remember_offers(&row.agent_id, &live);
        let config = live.config();
        self.broadcast("task.config", json!({ "taskId": task_id, "config": config }));
        Ok(config)
    }

    /// Registers a started agent as the task's live agent and begins reading what it sends.
    fn attach(self: &Arc<Self>, task_id: &str, live: Arc<Live>, incoming: mpsc::UnboundedReceiver<Incoming>) {
        self.live.write().unwrap().insert(task_id.to_string(), live.clone());
        // From here on the agent's answers are read in line with its other messages,
        // so the end of a turn is never seen before the last words of that turn.
        live.conn.answers_in_order();
        let manager = self.clone();
        let task_id = task_id.to_string();
        tokio::spawn(async move { manager.pump(task_id, live, incoming).await });
    }

    /// Where a new task of `project` works: its own working copy when the project
    /// is a git repository with commits, the project folder itself otherwise.
    pub(crate) async fn prepare_folder(
        &self,
        project: &Project,
        task_id: &str,
        title: &str,
        on: Option<&OnBranch>,
    ) -> Result<(PathBuf, Option<String>, Option<String>)> {
        let project_path = PathBuf::from(&project.path);
        if !project_path.is_dir() {
            bail!("The project's folder is gone: {}", project.path);
        }
        if !git::is_repo_with_commits(&project_path).await {
            if let Some(on) = on {
                bail!(
                    "This project's folder is not a git repository with commits: there is no branch {} to go on with",
                    on.branch
                );
            }
            return Ok((project_path, None, None));
        }
        let short = &task_id[..4];
        if let Some(on) = on.filter(|on| on.apart) {
            // A branch of the task's own, made from the one given, which stays as it is.
            let slug = git::slug(title);
            let branch = format!("task/{slug}-{short}");
            let dir = self
                .data_dir
                .join("worktrees")
                .join(format!("{}-{}", git::slug(&project.name), &project.id[..4]))
                .join(format!("{slug}-{short}"));
            git::add_worktree_from(&project_path, &dir, &branch, &on.branch).await?;
            return Ok((dir, Some(branch), Some(on.branch.clone())));
        }
        if let Some(on) = on {
            // The work goes on where it is: the working copy is on the branch of the request, as it stands.
            let dir = self
                .data_dir
                .join("worktrees")
                .join(format!("{}-{}", git::slug(&project.name), &project.id[..4]))
                .join(format!("{}-{short}", git::slug(&on.branch)));
            git::add_worktree_on(&project_path, &dir, &on.branch).await?;
            let base = match &on.base {
                Some(base) => Some(base.clone()),
                None => git::current_branch(&project_path).await,
            };
            return Ok((dir, Some(on.branch.clone()), base));
        }
        let slug = git::slug(title);
        let branch = format!("task/{slug}-{short}");
        let dir = self
            .data_dir
            .join("worktrees")
            .join(format!("{}-{}", git::slug(&project.name), &project.id[..4]))
            .join(format!("{slug}-{short}"));
        // The new branch starts from whatever the project has checked out now.
        let base = git::current_branch(&project_path).await;
        git::add_worktree(&project_path, &dir, &branch).await?;
        Ok((dir, Some(branch), base))
    }

    /// Leaves nothing behind for a task that never existed: its working copy goes, and its branch
    /// with it, unless the branch was there before the task (`kept`): that one is somebody's work.
    pub(crate) async fn drop_folder(&self, project: &Project, cwd: &Path, branch: Option<&str>, kept: bool) {
        let Some(branch) = branch else { return };
        if kept {
            git::remove_worktree_only(Path::new(&project.path), cwd).await;
        } else {
            git::remove_worktree(Path::new(&project.path), cwd, branch).await;
        }
    }

    /// Creates a task in a project, starts its agent and sends the first message.
    pub async fn create(self: &Arc<Self>, project_id: &str, agent_id: &str, text: &str) -> Result<TaskInfo> {
        self.create_for(project_id, agent_id, text, None).await
    }

    /// Creates a task, optionally for an issue. The task's title is then the issue's.
    pub async fn create_for(
        self: &Arc<Self>,
        project_id: &str,
        agent_id: &str,
        text: &str,
        issue: Option<TaskIssue>,
    ) -> Result<TaskInfo> {
        self.create_with(project_id, agent_id, text, issue, &[]).await
    }

    /// Creates a task with what was chosen for it ahead of its agent: its model, how hard it
    /// thinks, whatever the agent offered last time. Each is a setting's id and the value picked.
    pub async fn create_with(
        self: &Arc<Self>,
        project_id: &str,
        agent_id: &str,
        text: &str,
        issue: Option<TaskIssue>,
        choices: &[(String, String)],
    ) -> Result<TaskInfo> {
        self.create_on(project_id, agent_id, text, issue, choices, None).await
    }

    /// Creates a task that goes on with a branch that is there already, when one is given: its
    /// working copy is on that branch and nothing is branched off. Without one, the task gets a
    /// branch of its own, as ever.
    pub async fn create_on(
        self: &Arc<Self>,
        project_id: &str,
        agent_id: &str,
        text: &str,
        issue: Option<TaskIssue>,
        choices: &[(String, String)],
        on: Option<OnBranch>,
    ) -> Result<TaskInfo> {
        if text.trim().is_empty() {
            bail!("Describe the task first");
        }
        let project = self.store.project(project_id)?;
        let agent = self.agent(agent_id)?;
        if agent.speaks == Speaks::Terminal {
            return self.create_seated(project, agent, text, issue, on).await;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let title = match &issue {
            Some(issue) => title_from(&issue.title),
            None => title_from(text),
        };

        let (cwd, branch, base_branch) = self.prepare_folder(&project, &id, &title, on.as_ref()).await?;
        let (live, incoming, init, _) = match self.start_agent(&agent, &cwd, None, Some(&id), &id).await {
            Ok(started) => started,
            Err(error) => {
                self.drop_folder(&project, &cwd, branch.as_deref(), on.as_ref().is_some_and(|on| !on.apart)).await;
                return Err(error);
            }
        };

        let row = TaskRow {
            id: id.clone(),
            project_id: project.id.clone(),
            title,
            agent_id: agent.id.clone(),
            cwd: cwd.to_string_lossy().into_owned(),
            branch,
            base_branch,
            issue,
            agent_session: Some(live.acp_session_id.clone()),
            created_at: now_ms(),
            seen_seq: -1,
        };
        self.store.insert_task(&row)?;
        self.keep_choices(&live, &agent.id, &row.id, choices)?;
        self.apply_remembered(&live, &agent.id, &row.id).await;
        self.broadcast(
            "task.created",
            json!(TaskInfo { row: row.clone(), state: TaskState::Idle, config: Some(live.config()), race: None }),
        );
        self.emit(
            &id,
            json!({
                "type": "agent_started",
                "agentId": agent.id,
                "resumed": false,
                "agentInfo": init.get("agentInfo").cloned().unwrap_or(Value::Null),
                "toolServers": init.get("toolServers").cloned().unwrap_or(Value::Null)
            }),
        );
        self.attach(&id, live, incoming);
        self.prompt(&id, text.to_string()).await?;
        self.task(&id)
    }

    /// Starts a fresh agent for a task that is asleep.
    async fn wake(self: &Arc<Self>, row: &TaskRow) -> Result<(Arc<Live>, bool)> {
        let agent = self.agent(&row.agent_id)?;
        let (live, incoming, init, loaded) =
            self.start_agent(&agent, Path::new(&row.cwd), row.agent_session.as_deref(), Some(&row.id), &row.id).await?;
        if row.agent_session.as_deref() != Some(live.acp_session_id.as_str()) {
            self.store.set_agent_session(&row.id, &live.acp_session_id)?;
        }
        self.apply_remembered(&live, &agent.id, &row.id).await;
        self.emit(
            &row.id,
            json!({
                "type": "agent_started",
                "agentId": agent.id,
                "resumed": true,
                // True when the agent picked up its own session and so remembers the conversation itself.
                "loaded": loaded,
                "agentInfo": init.get("agentInfo").cloned().unwrap_or(Value::Null),
                "toolServers": init.get("toolServers").cloned().unwrap_or(Value::Null)
            }),
        );
        self.attach(&row.id, live.clone(), incoming);
        self.broadcast("task.config", json!({ "taskId": row.id, "config": live.config() }));
        Ok((live, loaded))
    }

    /// The agent a message goes to: the one that runs, or a fresh one for a task that is asleep.
    /// The second value says whether the agent has to be told what was said before: one that
    /// was started afresh knows nothing of the task, unless it picked up its old session.
    ///
    /// An agent that has just ended is still on record until everything it left is written to the
    /// conversation. A message that comes in that moment must not go to it: nobody would answer,
    /// and the task would stay "running". Its end is waited for, and a fresh agent is started.
    async fn agent_for_message(self: &Arc<Self>, row: &TaskRow) -> Result<(Arc<Live>, bool)> {
        if let Some(live) = self.live_of(&row.id) {
            if !live.conn.has_ended() {
                return Ok((live, false));
            }
            self.forgotten(&row.id, &live).await;
        }
        let (live, loaded) = self.wake(row).await?;
        Ok((live, !loaded))
    }

    /// Waits until an agent that has ended is no longer the agent of its task: what it left is
    /// written by then, and the task is asleep. Given up on after two seconds, so that a message
    /// is never held for long; the fresh agent then takes the place of the old one as it is.
    async fn forgotten(&self, task_id: &str, ended: &Arc<Live>) {
        for _ in 0..200 {
            if !self.live_of(task_id).is_some_and(|current| Arc::ptr_eq(&current, ended)) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    /// Turns what the agent sends into events until the agent ends.
    async fn pump(self: Arc<Self>, task_id: String, live: Arc<Live>, mut incoming: mpsc::UnboundedReceiver<Incoming>) {
        while let Some(message) = incoming.recv().await {
            match message {
                Incoming::Notification { method, params } if method == "session/update" => {
                    let update = params.get("update").cloned().unwrap_or(Value::Null);
                    // What the agent offers to set is not part of the conversation: it is
                    // kept with the running agent and shown as it stands now.
                    if live.note_config(&update) {
                        self.broadcast("task.config", json!({ "taskId": task_id, "config": live.config() }));
                        continue;
                    }
                    let finished_call = note_touched(&live, &update);
                    if let Some(limit) = update.pointer("/_meta/_claude~1rateLimit").filter(|limit| limit.is_object()) {
                        *live.limit_note.lock().unwrap() = Some(limit.clone());
                    }
                    let event = live.event_of(update);
                    self.emit(&task_id, event);
                    if finished_call {
                        // The agent just changed something: mark its lines right away.
                        self.look_at_touched(&task_id, &live).await;
                    }
                }
                Incoming::Notification { .. } => {}
                Incoming::Request { id, method, params } if method == "session/request_permission" => {
                    let request_id = uuid::Uuid::new_v4().to_string();
                    live.permissions.lock().unwrap().insert(request_id.clone(), id);
                    self.set_state(&task_id, &live, TaskState::WaitingPermission);
                    self.emit(
                        &task_id,
                        json!({
                            "type": "permission_request",
                            "requestId": request_id,
                            "toolCall": params.get("toolCall").cloned().unwrap_or(Value::Null),
                            "options": params.get("options").cloned().unwrap_or(json!([]))
                        }),
                    );
                }
                Incoming::Request { id, method, .. } => {
                    // File and terminal access for agents is not offered yet.
                    live.conn.respond_error(&id, -32601, &format!("Not supported: {method}"));
                }
                Incoming::Answer { id, outcome } => live.conn.settle(id, outcome),
                Incoming::Stderr(text) => tracing::debug!("agent of {task_id}: {text}"),
                Incoming::Closed => break,
            }
        }

        // The agent is gone. That is said only if it is still the task's current agent.
        let is_current = || self.live.read().unwrap().get(&task_id).is_some_and(|current| Arc::ptr_eq(current, &live));
        if !is_current() {
            return;
        }
        let open: Vec<String> = live.permissions.lock().unwrap().drain().map(|(id, _)| id).collect();
        for request_id in open {
            self.emit(
                &task_id,
                json!({ "type": "permission_resolved", "requestId": request_id, "optionId": Value::Null }),
            );
        }
        *live.state.lock().unwrap() = TaskState::Asleep;
        self.emit(&task_id, json!({ "type": "state", "state": TaskState::Asleep }));
        // It is taken off the record last, with all of the above said. Whoever waits for it to be
        // off (`stop_agent_and_wait`, `forgotten`) starts the next agent then, and listens to it:
        // an "asleep" that came after that would be read as the end of the new agent, not of this one.
        let mut live_map = self.live.write().unwrap();
        if live_map.get(&task_id).is_some_and(|current| Arc::ptr_eq(current, &live)) {
            live_map.remove(&task_id);
        }
    }

    // ----- talking to the agent -----

    /// Sends a message. Returns once the agent has it; the answer arrives as events.
    pub async fn prompt(self: &Arc<Self>, task_id: &str, text: String) -> Result<()> {
        self.prompt_as(task_id, text, None).await
    }

    /// Sends a message with pictures in it. A message of pictures alone needs no words.
    pub async fn prompt_with_pictures(
        self: &Arc<Self>,
        task_id: &str,
        text: String,
        pictures: Vec<crate::pictures::Picture>,
    ) -> Result<()> {
        self.prompt_with(task_id, text, pictures, vec![]).await
    }

    /// Sends a message with everything that goes with it: pictures, and files, text or a commit
    /// (see `attached`). A message that carries something needs no words.
    pub async fn prompt_with(
        self: &Arc<Self>,
        task_id: &str,
        text: String,
        mut pictures: Vec<crate::pictures::Picture>,
        attached: Vec<crate::attached::Attached>,
    ) -> Result<()> {
        // A file that is a picture goes the way pictures go, whichever list it came in.
        let (more, attached) = crate::attached::Attached::pictures_out_of(attached);
        pictures.extend(more);
        if pictures.is_empty() && attached.is_empty() {
            return self.prompt(task_id, text).await;
        }
        self.pictures.lock().unwrap().insert(task_id.to_string(), pictures);
        self.attached.lock().unwrap().insert(task_id.to_string(), attached);
        let sent = self.prompt_as(task_id, text, None).await;
        // Whatever happened, all of it belonged to this message only.
        self.pictures.lock().unwrap().remove(task_id);
        self.attached.lock().unwrap().remove(task_id);
        sent
    }

    /// Sends a message to a task's agent. With `shown`, that event is put in
    /// the conversation in place of "the user said": for messages the editor
    /// writes itself, such as the hand-over note between two agents of a team.
    pub(crate) async fn prompt_as(self: &Arc<Self>, task_id: &str, text: String, shown: Option<Value>) -> Result<()> {
        let pictures = self.pictures.lock().unwrap().remove(task_id).unwrap_or_default();
        let attached = self.attached.lock().unwrap().remove(task_id).unwrap_or_default();
        if text.trim().is_empty() && pictures.is_empty() && attached.is_empty() {
            bail!("The message is empty");
        }
        let row = self.store.task(task_id)?;
        if row.agent_id == crate::byhand::BY_HAND {
            bail!("Nobody is working on this task. Hand it to an agent first, then say what it should do.");
        }
        let name = self.registry().get(&row.agent_id).map(|agent| agent.name.clone()).unwrap_or(row.agent_id.clone());
        if self.in_terminal(&row) {
            if !pictures.is_empty() {
                bail!(
                    "{name} runs in a terminal and takes no pictures. Say it in words, or hand the task to an agent that does."
                );
            }
            // A program in a terminal is typed to: what goes along is told in words, files by where they are.
            let takes = crate::attached::Takes { typed: true, ..Default::default() };
            let ready = self.take_attached(&row, attached, takes, &name).await?;
            return self.prompt_seated(row, text, shown, ready).await;
        }
        let (mut live, mut needs_recap) = self.agent_for_message(&row).await?;
        if *live.state.lock().unwrap() != TaskState::Idle {
            bail!("The agent is still working. Wait for it or stop the turn.");
        }
        if !pictures.is_empty() && !live.takes_images {
            bail!("{name} does not take pictures. Say it in words, or hand the task to an agent that does.");
        }
        // Everything is checked before anything is kept: a message that is refused leaves nothing behind.
        let takes = crate::attached::Takes { audio: live.takes_audio, embedded: live.takes_embedded, typed: false };
        let mut ready = self.take_attached(&row, attached, takes, &name).await?;
        let pictures = self.keep_pictures(task_id, &pictures)?;
        self.keep_attached(task_id, &mut ready)?;
        let along = crate::attached::along(&ready, takes);

        // The code as the user leaves it for this turn: a point to look back at and rewind to.
        {
            let (manager, id, said) = (self.clone(), task_id.to_string(), text.clone());
            let _ = tokio::task::spawn_blocking(move || manager.checkpoint_before_message(&id, &said)).await;
        }
        // Whatever changed on disk before this turn is not the agent's doing.
        self.sweep_in_background(task_id, Author::You, vec![]).await;
        // Looking at the code took a moment, and the agent may have ended in it: it was stopped,
        // or it fell over. Nothing below waits, so from here the message goes to an agent that is there.
        if live.conn.has_ended() {
            (live, needs_recap) = self.agent_for_message(&row).await?;
        }
        live.touched.lock().unwrap().clear();
        live.limit_note.lock().unwrap().take();
        let edited: Vec<String> =
            self.manual.lock().unwrap().remove(task_id).map(|set| set.into_iter().collect()).unwrap_or_default();

        // A message that begins with one of the agent's own commands ("/review …") is a command only
        // while it stands first, as the user wrote it. So it goes first, alone, and whatever the
        // editor has to add follows it as a part of its own.
        let command = shown.is_none() && live.begins_with_command(&text);
        // What goes along in words stands in front of what the user wrote: the newest word is the user's.
        let said = if command { along.words.clone() } else { crate::attached::joined(&along.words, &text) };
        // A fresh agent knows nothing of the task: tell it what was said before.
        let mut sent = if needs_recap {
            match recap(&self.store.events(task_id)?) {
                Some(before) if command => crate::attached::joined(
                    &format!("This task continues an earlier conversation. What was said before:\n\n{before}"),
                    &said,
                ),
                Some(before) => format!(
                    "This task continues an earlier conversation. What was said before:\n\n{before}\n\nNow the user says:\n\n{said}"
                ),
                None => said,
            }
        } else {
            said
        };
        if !edited.is_empty() {
            sent = crate::attached::joined(&manual_edit_note(&edited), &sent);
        }
        // What stands for the whole task goes in front: the plan the agent must keep to,
        // and the project's rules, told once to each session and again when they change.
        if let Some(note) = self.plan_note(task_id) {
            sent = crate::attached::joined(&note, &sent);
        }
        // The limit on the processor is told with the rules: once, and again when it changes.
        let standing: Vec<String> = [self.rules_note(&row.project_id, &row.agent_id), self.load_note_for_agent()]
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

        // The task goes on now: a reset it waited for is waited for no more.
        self.limit_wait_forget(task_id);
        match shown {
            Some(event) => self.emit(task_id, event),
            None => {
                let mut said = json!({ "type": "user_message", "text": text, "edited": edited });
                if !pictures.is_empty() {
                    said["images"] = pictures.iter().map(crate::pictures::Kept::named).collect();
                }
                if !along.named.is_empty() {
                    said["attached"] = json!(along.named);
                }
                self.emit(task_id, said)
            }
        }
        let mut blocks = Vec::new();
        if command {
            blocks.push(json!({ "type": "text", "text": text }));
        }
        if !sent.trim().is_empty() {
            blocks.push(json!({ "type": "text", "text": sent }));
        }
        blocks.extend(pictures.iter().map(crate::pictures::Kept::block));
        blocks.extend(along.blocks);
        self.set_state(task_id, &live, TaskState::Running);

        let manager = self.clone();
        let task_id = task_id.to_string();
        // Taken as the turn starts, so its end is never mistaken for the end of a later turn with the same words.
        let turn = crate::plan::turn_number();
        tokio::spawn(async move {
            let result = live
                .conn
                .request(
                    "session/prompt",
                    json!({
                        "sessionId": live.acp_session_id,
                        "prompt": blocks
                    }),
                )
                .await;
            let ended_well = result.as_ref().is_ok_and(|answer| answer["stopReason"] == "end_turn");
            // What the agent last said of its limits in this turn: a turn a limit refused ends with an
            // error that names the window, or with a note on usage that says the window refused it.
            let mut limit = live.limit_note.lock().unwrap().take();
            match result {
                Ok(answer) => {
                    let stop = answer.get("stopReason").cloned().unwrap_or(Value::Null);
                    manager.emit(&task_id, json!({ "type": "turn_end", "stopReason": stop }));
                }
                Err(error) => {
                    let mut said = json!({ "type": "error", "message": error.message, "code": error.code });
                    if let Some(refused) = crate::limits::refusal_of(error.code, error.data.as_ref()) {
                        said["limit"] = refused.clone();
                        limit = Some(refused);
                    }
                    manager.emit(&task_id, said);
                }
            }
            // Everything that changed during the turn is the agent's.
            let touched: Vec<String> = live.touched.lock().unwrap().iter().cloned().collect();
            manager.sweep_in_background(&task_id, Author::Agent, touched).await;
            // The plan hears how the turn ended: a block that was being built is built now, or planned again.
            manager.plan_turn_ended(&task_id, &text, turn, ended_well).await;
            if *live.state.lock().unwrap() != TaskState::Asleep {
                manager.set_state(&task_id, &live, TaskState::Idle);
            }
            // A limit that refused the turn may have a rule of what to do now.
            if let Some(limit) = limit {
                manager.limit_turn_ended(&task_id, &limit);
            }
        });
        Ok(())
    }

    /// Runs a sweep off the event loop and waits for it. Failures are logged:
    /// line marks are a convenience and must never stop a turn.
    async fn sweep_in_background(self: &Arc<Self>, task_id: &str, who: Author, also: Vec<String>) {
        let manager = self.clone();
        let id = task_id.to_string();
        let done = tokio::task::spawn_blocking(move || manager.sweep(&id, who, &also)).await;
        if let Ok(Err(error)) = done {
            tracing::debug!("Could not look at the files of {task_id}: {error:#}");
        }
    }

    /// Looks at the files the agent named so far in this turn.
    async fn look_at_touched(self: &Arc<Self>, task_id: &str, live: &Live) {
        let touched: Vec<String> = live.touched.lock().unwrap().iter().cloned().collect();
        if touched.is_empty() {
            return;
        }
        let manager = self.clone();
        let id = task_id.to_string();
        let _ = tokio::task::spawn_blocking(move || {
            let mut changed = Vec::new();
            for path in touched {
                if let Ok(true) = manager.observe(&id, &path, Author::Agent, None) {
                    changed.push(path);
                }
            }
            manager.announce_review(&id, &changed);
        })
        .await;
    }

    /// Records that the user changed a file by hand: it shows in the
    /// conversation, and the agent is told with the next message.
    /// Like `note_manual_edit`, for a change that is told to the conversation in its own words.
    pub(crate) fn note_manual_quietly(&self, task_id: &str, path: &str) {
        self.manual.lock().unwrap().entry(task_id.to_string()).or_default().insert(path.to_string());
    }

    pub fn note_manual_edit(&self, task_id: &str, path: &str) {
        let first_since_last_turn =
            self.manual.lock().unwrap().entry(task_id.to_string()).or_default().insert(path.to_string());
        if first_since_last_turn {
            self.emit(task_id, json!({ "type": "user_edit", "path": path }));
        }
    }

    fn live_or_asleep(&self, task_id: &str) -> Result<Arc<Live>> {
        self.store.task(task_id)?;
        self.live_of(task_id).ok_or_else(|| anyhow!("The agent of this task is not running"))
    }

    /// Answers a permission request. `option_id` of `None` means "cancelled".
    pub fn answer_permission(&self, task_id: &str, request_id: &str, option_id: Option<String>) -> Result<()> {
        let live = self.live_or_asleep(task_id)?;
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
        self.emit(task_id, json!({ "type": "permission_resolved", "requestId": request_id, "optionId": option_id }));
        if live.permissions.lock().unwrap().is_empty() && *live.state.lock().unwrap() == TaskState::WaitingPermission {
            self.set_state(task_id, &live, TaskState::Running);
        }
        Ok(())
    }

    /// Asks the agent to stop the current turn.
    pub fn cancel(&self, task_id: &str) -> Result<()> {
        if let Some(seat) = self.seat_of(task_id) {
            return self.cancel_seated(&seat);
        }
        let live = self.live_or_asleep(task_id)?;
        // The protocol wants every open permission request answered with "cancelled".
        let open: Vec<(String, Value)> = live.permissions.lock().unwrap().drain().collect();
        for (request_id, rpc_id) in open {
            live.conn.respond(&rpc_id, json!({ "outcome": { "outcome": "cancelled" } }));
            self.emit(
                task_id,
                json!({ "type": "permission_resolved", "requestId": request_id, "optionId": Value::Null }),
            );
        }
        live.conn.notify("session/cancel", json!({ "sessionId": live.acp_session_id }));
        Ok(())
    }

    /// Stops the agent process of a task. The task falls asleep and keeps its conversation.
    pub async fn stop_agent(&self, task_id: &str) -> Result<()> {
        self.store.task(task_id)?;
        if let Some(live) = self.live_of(task_id) {
            live.conn.kill().await;
        }
        if let Some(seat) = self.seat_of(task_id) {
            self.stop_seated(&seat);
        }
        Ok(())
    }

    /// Stops the agent of a task and waits until the task is asleep: everything
    /// the agent's end leaves in the conversation has been written by then.
    pub async fn stop_agent_and_wait(&self, task_id: &str) -> Result<()> {
        self.stop_agent(task_id).await?;
        for _ in 0..200 {
            if self.live_of(task_id).is_none() && self.seat_of(task_id).is_none() {
                return Ok(());
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        bail!("The agent did not stop in time")
    }

    /// Takes a task off every list. Its agent is stopped; its folder and branch stay.
    pub async fn archive(&self, task_id: &str) -> Result<()> {
        self.stop_agent(task_id).await?;
        // The chats beside its own conversation go with it: their agents are stopped, what was said stays stored.
        self.stop_chats_of(task_id).await;
        // Its copies of unsaved files are kept for a while: the task cannot be found once it is archived.
        self.unsaved_archived(task_id);
        self.store.archive_task(task_id, now_ms())?;
        self.drop_pictures(task_id);
        self.drop_attached(task_id);
        self.broadcast("task.archived", json!({ "taskId": task_id }));
        Ok(())
    }

    /// Stops every agent. Called when the core shuts down.
    pub async fn stop_all(&self) {
        // A task whose agent is stopped here says why: otherwise it is just found asleep later.
        let live: Vec<String> = self.live.read().unwrap().keys().cloned().collect();
        let seated: Vec<String> = self.seated.read().unwrap().keys().cloned().collect();
        for task_id in live.iter().chain(seated.iter()) {
            self.emit(
                task_id,
                json!({
                    "type": "tracker",
                    "text": "The editor was closed, so this task’s agent was stopped. Nothing said so far is lost: your next message starts it again."
                }),
            );
        }
        self.stop_checks(None);
        self.tests.stop(None);
        // Nothing of the core's may outlive it, the helper that keeps the computer awake least of all.
        self.awake.stop();
        // What was slowed down is put back before it is stopped: nothing of that may be left behind either.
        self.load_stop();
        let all: Vec<_> = self.live.read().unwrap().values().cloned().collect();
        for live in all {
            live.conn.kill().await;
        }
        self.stop_all_chats().await;
        self.stop_all_seated();
    }
}

/// What a conversation whose agent is gone still says is going on: the questions nobody
/// answered, and whether its last word on its state was anything but "asleep".
fn left_open(events: &[Value]) -> (Vec<String>, bool) {
    let mut open: Vec<String> = Vec::new();
    let mut last_state: Option<&str> = None;
    for event in events {
        let request = event.get("requestId").and_then(Value::as_str);
        match (event.get("type").and_then(Value::as_str), request) {
            (Some("permission_request"), Some(id)) => open.push(id.to_string()),
            (Some("permission_resolved"), Some(id)) => open.retain(|other| other != id),
            (Some("state"), _) => last_state = event.get("state").and_then(Value::as_str),
            _ => {}
        }
    }
    (open, last_state.is_some_and(|state| state != "asleep"))
}

/// What the agent is told when the user changed files by hand since its last turn.
fn manual_edit_note(paths: &[String]) -> String {
    let list = paths.iter().map(|p| format!("`{p}`")).collect::<Vec<_>>().join(", ");
    format!(
        "Note from the editor: since your last turn the user changed these files by hand: {list}. \
         What is on disk now is what the user wants. Read these files again before you change them, \
         and keep the user's changes."
    )
}

/// Remembers the files a tool call names. Returns true when the update says a
/// tool call has finished, which is the moment its changes are on disk.
fn note_touched(live: &Live, update: &Value) -> bool {
    let kind = update.get("sessionUpdate").and_then(Value::as_str).unwrap_or_default();
    if kind != "tool_call" && kind != "tool_call_update" {
        return false;
    }
    let mut named: Vec<&str> = Vec::new();
    if let Some(locations) = update.get("locations").and_then(Value::as_array) {
        named.extend(locations.iter().filter_map(|l| l.get("path").and_then(Value::as_str)));
    }
    if let Some(content) = update.get("content").and_then(Value::as_array) {
        named.extend(
            content
                .iter()
                .filter(|c| c.get("type").and_then(Value::as_str) == Some("diff"))
                .filter_map(|c| c.get("path").and_then(Value::as_str)),
        );
    }
    if !named.is_empty() {
        let mut touched = live.touched.lock().unwrap();
        for path in named {
            if let Some(relative) = review::relative_to(&live.cwd, path) {
                touched.insert(relative);
            }
        }
    }
    update.get("status").and_then(Value::as_str) == Some("completed")
}

/// The earlier conversation in plain lines, newest part kept when it is too long.
fn recap(events: &[Value]) -> Option<String> {
    let mut lines: Vec<String> = Vec::new();
    let mut agent = String::new();
    let flush = |agent: &mut String, lines: &mut Vec<String>| {
        if !agent.trim().is_empty() {
            lines.push(format!("Agent: {}", agent.trim()));
        }
        agent.clear();
    };
    for event in events {
        match event.get("type").and_then(Value::as_str) {
            Some("user_message") => {
                flush(&mut agent, &mut lines);
                if let Some(text) = event.get("text").and_then(Value::as_str) {
                    // A picture cannot be told again in words; that there was one can.
                    let shown = match event.get("images").and_then(Value::as_array).map(Vec::len) {
                        Some(1) => "(with a picture the user showed)".to_string(),
                        Some(count) if count > 1 => format!("(with {count} pictures the user showed)"),
                        _ => String::new(),
                    };
                    // The same goes for a file or a pasted text: it is named, not sent again.
                    let attached = crate::attached::told_again(event).unwrap_or_default();
                    let said: Vec<&str> = [text.trim(), shown.as_str(), attached.as_str()]
                        .into_iter()
                        .filter(|part| !part.is_empty())
                        .collect();
                    lines.push(format!("User: {}", said.join(" ")));
                }
            }
            Some("update") if event["update"]["sessionUpdate"] == "agent_message_chunk" => {
                if let Some(text) = event["update"]["content"]["text"].as_str() {
                    agent.push_str(text);
                }
            }
            // A note an agent left for whoever comes next is exactly what the next agent must hear.
            Some("agent_note") => {
                flush(&mut agent, &mut lines);
                if let Some(text) = event.get("text").and_then(Value::as_str) {
                    let from = event.get("from").and_then(Value::as_str).unwrap_or("an agent");
                    lines.push(format!("Note left by {from}: {}", text.trim()));
                }
            }
            _ => {}
        }
    }
    flush(&mut agent, &mut lines);
    if lines.is_empty() {
        return None;
    }
    let whole = lines.join("\n");
    let count = whole.chars().count();
    if count <= RECAP_LIMIT {
        return Some(whole);
    }
    let tail: String = whole.chars().skip(count - RECAP_LIMIT).collect();
    Some(format!("(earlier part left out)\n…{tail}"))
}

/// The last few stderr lines an agent wrote before it failed, as a readable suffix.
pub(crate) fn stderr_tail(incoming: &mut mpsc::UnboundedReceiver<Incoming>) -> String {
    let mut lines = Vec::new();
    while let Ok(message) = incoming.try_recv() {
        if let Incoming::Stderr(line) = message {
            lines.push(line);
        }
    }
    if lines.is_empty() {
        return String::new();
    }
    let tail: Vec<_> = lines.iter().rev().take(6).rev().cloned().collect();
    format!(". It wrote: {}", tail.join(" | "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recap_joins_chunks_and_keeps_the_order() {
        let events = vec![
            json!({ "type": "user_message", "text": "Add a limit" }),
            json!({ "type": "update", "update": { "sessionUpdate": "agent_message_chunk", "content": { "text": "Done. " } } }),
            json!({ "type": "update", "update": { "sessionUpdate": "tool_call", "title": "Read" } }),
            json!({ "type": "update", "update": { "sessionUpdate": "agent_message_chunk", "content": { "text": "One file." } } }),
            json!({ "type": "user_message", "text": "Thanks" }),
        ];
        assert_eq!(recap(&events).unwrap(), "User: Add a limit\nAgent: Done. One file.\nUser: Thanks");
        assert!(recap(&[]).is_none());
    }

    #[test]
    fn recap_keeps_the_newest_part_when_long() {
        let events: Vec<Value> =
            (0..400).map(|n| json!({ "type": "user_message", "text": format!("message number {n}") })).collect();
        let text = recap(&events).unwrap();
        assert!(text.starts_with("(earlier part left out)"));
        assert!(text.ends_with("message number 399"));
        assert!(text.chars().count() < RECAP_LIMIT + 40);
    }

    #[test]
    fn what_a_stopped_agent_left_open_is_found() {
        let events = vec![
            json!({ "type": "state", "state": "running" }),
            json!({ "type": "permission_request", "requestId": "a" }),
            json!({ "type": "permission_resolved", "requestId": "a" }),
            json!({ "type": "permission_request", "requestId": "b" }),
            json!({ "type": "state", "state": "waiting_permission" }),
        ];
        assert_eq!(left_open(&events), (vec!["b".to_string()], true));
        let asleep =
            vec![json!({ "type": "state", "state": "running" }), json!({ "type": "state", "state": "asleep" })];
        assert_eq!(left_open(&asleep), (vec![], false));
        assert_eq!(left_open(&[]), (vec![], false), "a conversation with nothing in it was never awake");
    }

    /// The agent and the editor write in one conversation at the same time, each from its own thread.
    #[test]
    fn events_are_sent_in_the_order_of_their_numbers_whoever_writes_them() {
        const EACH: u64 = 200;
        let registry = Registry::with(vec![]);
        let folder = std::env::temp_dir();
        let manager = Manager::with_hosts(registry, Store::in_memory().unwrap(), folder, Hosts::detect());
        let mut sent = manager.subscribe();
        std::thread::scope(|scope| {
            for writer in 0..4 {
                let manager = &manager;
                scope.spawn(move || {
                    for n in 0..EACH {
                        manager.emit("task", json!({ "type": "tracker", "text": format!("{writer}: {n}") }));
                    }
                });
            }
        });
        let mut numbers = Vec::new();
        while let Ok(message) = sent.try_recv() {
            numbers.push(message["data"]["seq"].as_u64().unwrap());
        }
        assert_eq!(numbers, (0..4 * EACH).collect::<Vec<_>>());
    }

    #[test]
    fn titles_are_one_short_line() {
        assert_eq!(title_from("  Fix the crash\nand more"), "Fix the crash");
        assert_eq!(title_from(&"a".repeat(200)).chars().count(), 91);
    }
}
