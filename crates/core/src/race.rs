//! A race: one task text goes to several agents at once, each in its own copy
//! of the code. The user compares what they did and picks one result; the
//! others are removed.
//!
//! Every entrant is an ordinary task. The race itself is a small record that
//! names them. It is kept with its project's settings, under
//! `project.<project id>.race.<n>`, so it goes when the project is removed;
//! the id of a race is `<project id>:<n>` for that reason. Each entrant points
//! back at its race under `task.<task id>.race`.
//!
//! While the computer is over the limit its user set for it (see `load`), a
//! race starts with one entrant, because the user started it, and the others
//! wait: the record names the agents that are still to start, and they are
//! started when the load is down.
//!
//! Nothing here asks a model for anything on its own: what a race says about an entrant is read
//! from that task's events, its branch and its checks. An agent is asked only when the user asks
//! it to review a result or to pick the best one, and its answer is shown as it gave it.
//!
//! Before the race is decided the user may set a result aside ("archive": its copy of the code
//! stays, and it can be brought back), remove one for good, and take files or parts of files from
//! the other results into the one that is kept (see `parts`). Taking a result may also hand its
//! task to the user, to finish by hand.

mod parts;

use crate::checkpoints::happened_since;
use crate::gitops;
use crate::server::AppState;
use crate::tasks::{Manager, TaskInfo, TaskState, now_ms};
use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

/// One agent alone is no race, and more than four results are too many to compare.
const MIN_AGENTS: usize = 2;
const MAX_AGENTS: usize = 4;

/// Where the races are listed whose entrants wait for the computer to be less busy.
const WAITING: &str = "races.waiting";

/// How much of a change travels to the reviewer, in characters. A longer one is cut and says so.
const REVIEW_LIMIT: usize = 24_000;

/// The races that are being decided right now. Picking and discarding remove
/// working copies, so a race is decided by one press at a time: a second one
/// that comes meanwhile (from another window, say) is refused, not queued.
static DECIDING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

/// Holds a race while it is being decided, and lets go of it when dropped.
#[derive(Debug)]
struct Deciding(String);

impl Deciding {
    fn begin(race_id: &str) -> Result<Self> {
        if !DECIDING.lock().unwrap().insert(race_id.to_string()) {
            bail!("This race is being decided right now");
        }
        Ok(Self(race_id.to_string()))
    }
}

impl Drop for Deciding {
    fn drop(&mut self) {
        DECIDING.lock().unwrap().remove(&self.0);
    }
}

/// One agent's task in a race.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entrant {
    task_id: String,
    /// The agent the task was started with.
    agent_id: String,
    /// Where its copy of the code is and on which branch. Kept here too, so the
    /// copy can still be removed after the task itself was archived by hand.
    cwd: String,
    branch: Option<String>,
}

/// A race as it is stored.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    id: String,
    project_id: String,
    text: String,
    /// The agents the race was asked for. "Run the race again" starts these.
    agent_ids: Vec<String>,
    entrants: Vec<Entrant>,
    started_at: u64,
    /// The task whose result the user took.
    picked: Option<String>,
    /// True when the user threw every result away.
    discarded: bool,
    decided_at: Option<u64>,
    /// The agents whose entrant is still to start: the computer was too busy when the race began.
    #[serde(default)]
    waiting: Vec<String>,
    /// The entrants the user set aside. Their copies of the code stay until the race is decided.
    #[serde(default)]
    archived: Vec<String>,
    /// The agent last asked to pick the best result.
    #[serde(default)]
    judge: Option<Judge>,
    /// The branch every entrant started from, each on a branch of its own, when the race went on
    /// with a request or a branch. `None`: they started from what the project has checked out.
    #[serde(default)]
    from_branch: Option<String>,
}

/// An agent of the race that was asked to pick the best of its results.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Judge {
    /// The task it was asked in: its own, as an entrant.
    task_id: String,
    asked_at: u64,
    /// The results it was asked to pick from, in the order they were shown to it.
    among: Vec<String>,
    /// The user said "Not this one" to its pick.
    #[serde(default)]
    dismissed: bool,
}

/// One thing taken into the result that is kept: another result's file, whole, or the parts of it
/// that are numbered in `parts` (see `parts::pieces`, which numbers them). Parts of one file may
/// come from several results, one of these for each; a file taken whole comes from one.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Taken {
    pub path: String,
    /// The task of the result it comes from.
    pub from: String,
    #[serde(default)]
    pub parts: Option<Vec<usize>>,
    /// The results the kept file was set against when its parts were numbered, `from` among
    /// them. Just `from` when it is not given.
    #[serde(default)]
    pub against: Option<Vec<String>>,
    /// What `race.versus` said the files were when it numbered the parts.
    #[serde(default)]
    pub fingerprint: Option<String>,
}

impl Taken {
    fn against(&self) -> Vec<String> {
        self.against.clone().unwrap_or_else(|| vec![self.from.clone()])
    }
}

/// What taking writes into the kept copy: a file's new bytes, or `None` where the file goes.
type Writes = Vec<(PathBuf, Option<Vec<u8>>)>;

impl Record {
    fn decided(&self) -> bool {
        self.picked.is_some() || self.discarded
    }

    fn task_ids(&self) -> Vec<String> {
        self.entrants.iter().map(|entrant| entrant.task_id.clone()).collect()
    }

    fn has(&self, task_id: &str) -> bool {
        self.entrants.iter().any(|entrant| entrant.task_id == task_id)
    }
}

/// What a task says about the race it is in: enough for the interface to find the other entrants.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RaceRef {
    pub id: String,
    /// Every task the race started with, in the order of its agents.
    pub tasks: Vec<String>,
}

/// Where a race is kept. `None` for an id that was never a race's.
fn record_key(race_id: &str) -> Option<String> {
    let (project_id, n) = race_id.split_once(':')?;
    (!project_id.is_empty() && !n.is_empty()).then(|| format!("project.{project_id}.race.{n}"))
}

fn pointer_key(task_id: &str) -> String {
    format!("task.{task_id}.race")
}

/// The marks that say the message before them asked an agent to look at results of the race:
/// to review one, or to pick the best.
const ASIDE: [&str; 2] = ["race_review", "race_judge"];

/// For each event of an entrant: whether it belongs to a turn in which it looked at results for
/// the user (a review, a pick of the best) instead of working on its own.
fn aside(events: &[Value]) -> Vec<bool> {
    // The mark comes right after the message that asks.
    let mut asking = BTreeSet::new();
    let mut last_message = None;
    for (index, event) in events.iter().enumerate() {
        match event["type"].as_str() {
            Some("user_message") => last_message = Some(index),
            Some(kind) if ASIDE.contains(&kind) => asking.extend(last_message),
            _ => {}
        }
    }
    let mut inside = false;
    events
        .iter()
        .enumerate()
        .map(|(index, event)| {
            if event["type"] == "user_message" {
                inside = asking.contains(&index);
            }
            inside || event["type"].as_str().is_some_and(|kind| ASIDE.contains(&kind))
        })
        .collect()
}

/// The events of an entrant that are about its own result. A turn in which it
/// reviewed another entrant's change, or picked the best result, is left out: what
/// it said there is about someone else's work, and the time it took is not time
/// spent on the task.
fn own_events(events: Vec<Value>) -> Vec<Value> {
    let aside = aside(&events);
    events.into_iter().zip(aside).filter(|(_, aside)| !aside).map(|(event, _)| event).collect()
}

/// What an entrant's own turns cost, as its agent reported it. `None` when the agent reported
/// no cost. A session's cost only grows and a new one counts from zero, so what a turn cost is
/// the step up its notes made; the steps made in a review or a pick are not the result's.
fn own_cost(events: &[Value]) -> Option<f64> {
    let aside = aside(events);
    let mut last: Option<f64> = None;
    let mut total: Option<f64> = None;
    for (event, aside) in events.iter().zip(aside) {
        if event["type"] == "agent_started" {
            if event["loaded"] != true {
                last = None;
            }
            continue;
        }
        let Some(amount) = event["update"].pointer("/cost/amount").and_then(Value::as_f64) else { continue };
        let before = last.replace(amount).unwrap_or(0.0);
        let step = if amount >= before { amount - before } else { amount };
        let sum = total.get_or_insert(0.0);
        if !aside && step > 0.0 {
            *sum += step;
        }
    }
    total.map(|sum| (sum * 10_000.0).round() / 10_000.0)
}

/// What an agent answered to the message before the mark at `mark`: the text of its answer so
/// far, and whether its turn has ended.
fn answer_to(events: &[Value], mark: usize) -> (String, bool) {
    let asked = events[..mark].iter().rposition(|event| event["type"] == "user_message").unwrap_or(mark);
    let mut text = String::new();
    for event in &events[asked + 1..] {
        match event["type"].as_str() {
            Some("turn_end" | "error") => return (text, true),
            Some("user_message") => return (text, true),
            Some("update") if event["update"]["sessionUpdate"] == "agent_message_chunk" => {
                text.push_str(event["update"]["content"]["text"].as_str().unwrap_or_default());
            }
            _ => {}
        }
    }
    (text, false)
}

/// The first paragraph of a text.
fn first_paragraph(text: &str) -> Option<String> {
    text.trim().split("\n\n").next().map(|first| first.trim().to_string()).filter(|first| !first.is_empty())
}

/// A path inside a working copy, as the user gave it: relative, and with no way out of it.
fn inside(path: &str) -> Result<&Path> {
    let place = Path::new(path);
    if path.is_empty() || !place.components().all(|part| matches!(part, Component::Normal(_))) {
        bail!("{path} is not a path inside the project");
    }
    Ok(place)
}

/// How each agent did in the races that were decided: how many it ran in, and how many
/// of them it won. A race whose results were all thrown away was run and won by nobody;
/// one that still waits for the user's choice is not counted yet.
fn tally<'a>(records: impl IntoIterator<Item = &'a Record>) -> BTreeMap<String, (u64, u64)> {
    let mut by_agent: BTreeMap<String, (u64, u64)> = BTreeMap::new();
    for record in records.into_iter().filter(|record| record.decided()) {
        // An agent that ran twice in one race ran in one race.
        let agents: BTreeSet<&str> = record.entrants.iter().map(|entrant| entrant.agent_id.as_str()).collect();
        for agent in agents {
            by_agent.entry(agent.to_string()).or_default().0 += 1;
        }
        let winner = record.entrants.iter().find(|entrant| record.picked.as_deref() == Some(entrant.task_id.as_str()));
        if let Some(winner) = winner {
            by_agent.entry(winner.agent_id.clone()).or_default().1 += 1;
        }
    }
    by_agent
}

/// When an entrant got its first message and when its last turn ended.
fn timing(events: &[Value]) -> (Option<u64>, Option<u64>) {
    let at = |event: &Value| event["at"].as_u64();
    let started = events.iter().find(|event| event["type"] == "user_message").and_then(at);
    // A turn that failed has ended too.
    let ended = events.iter().rev().find(|event| event["type"] == "turn_end" || event["type"] == "error").and_then(at);
    (started, ended.filter(|ended| started.is_some_and(|started| *ended >= started)))
}

impl Manager {
    fn race_record(&self, race_id: &str) -> Result<Record> {
        record_key(race_id)
            .and_then(|key| self.store().setting(&key).ok().flatten())
            .and_then(|text| serde_json::from_str(&text).ok())
            .ok_or_else(|| anyhow!("No such race"))
    }

    fn save_race(&self, record: &Record) -> Result<()> {
        let key = record_key(&record.id).ok_or_else(|| anyhow!("No such race"))?;
        self.store().set_setting(&key, Some(&serde_json::to_string(record)?))
    }

    /// The race a task is an entrant of, while that race waits for the user's choice.
    /// Once a result is picked the winner is an ordinary task again.
    pub(crate) fn race_ref(&self, task_id: &str) -> Option<RaceRef> {
        let race_id = self.store().setting(&pointer_key(task_id)).ok().flatten()?;
        let record = self.race_record(&race_id).ok()?;
        (!record.decided()).then(|| RaceRef { tasks: record.task_ids(), id: record.id })
    }

    /// For each agent that ran in a decided race: how many races it ran in, and how many it won.
    /// Races are kept with their projects, so the races of a removed project are not counted.
    pub fn races_by_agent(&self) -> Result<BTreeMap<String, (u64, u64)>> {
        let records: Vec<Record> = self
            .store()
            .settings_like("project.%.race.%")?
            .into_iter()
            .filter_map(|(_, text)| serde_json::from_str(&text).ok())
            .collect();
        Ok(tally(&records))
    }

    /// The id of the race a task was started in, decided or not.
    pub fn race_of_task(&self, task_id: &str) -> Result<String> {
        self.store().setting(&pointer_key(task_id))?.ok_or_else(|| anyhow!("This task is not part of a race"))
    }

    /// Tells every interface that a race started or was decided, so its tasks can be shown as what they are now.
    fn race_announce(&self, record: &Record) {
        self.broadcast(
            "race.changed",
            json!({ "raceId": record.id, "tasks": record.task_ids(), "decided": record.decided(), "picked": record.picked }),
        );
    }

    /// Sends one task text to several agents at once. Each gets an ordinary
    /// task with its own working copy; the race is the record that names them.
    ///
    /// An agent that fails to start does not stop the others: they are kept,
    /// and the answer says who failed and why. With fewer than two started
    /// there is nothing to compare, so no race is recorded.
    pub async fn race_start(self: &Arc<Self>, project_id: &str, agent_ids: &[String], text: &str) -> Result<Value> {
        self.race_start_from(project_id, agent_ids, text, None).await
    }

    /// A race that goes on with an open request or a branch, when `from` says one: every entrant
    /// starts from that branch, each on a branch of its own, and the text may be empty: the agents
    /// are then told to go on with the request or the branch.
    pub async fn race_start_from(
        self: &Arc<Self>,
        project_id: &str,
        agent_ids: &[String],
        text: &str,
        from: Option<&crate::startfrom::StartFrom>,
    ) -> Result<Value> {
        let Some(from) = from else { return self.race_begin(project_id, agent_ids, text, None).await };
        self.race_check(project_id, agent_ids).await?;
        let start = self.start_point(project_id, text, from, true).await?;
        self.race_begin(project_id, agent_ids, &start.text, Some(start.on.branch)).await
    }

    /// Whether a race of these agents can start in a project: two to four of them, each once and
    /// installed, and a project with git, since each works in its own copy of the code.
    async fn race_check(&self, project_id: &str, agent_ids: &[String]) -> Result<crate::store::Project> {
        if !(MIN_AGENTS..=MAX_AGENTS).contains(&agent_ids.len()) {
            bail!("A race needs two to four agents, and {} were picked", agent_ids.len());
        }
        for (index, agent_id) in agent_ids.iter().enumerate() {
            let Some(agent) = self.registry().get(agent_id).cloned() else { bail!("Unknown agent: {agent_id}") };
            if agent_ids[..index].contains(agent_id) {
                bail!("{} is in the race twice. Pick each agent once.", agent.name);
            }
            if !agent.available {
                bail!(
                    "{} is not available: {}",
                    agent.name,
                    agent.note.as_deref().unwrap_or("its command was not found")
                );
            }
        }
        let project = self.store().project(project_id)?;
        if !Path::new(&project.path).is_dir() {
            bail!("The project's folder is gone: {}", project.path);
        }
        // Without git every agent would write into the same folder, over each other's work.
        if !crate::git::is_repo_with_commits(Path::new(&project.path)).await {
            bail!(
                "A race needs git: each agent works in its own copy of the code, and {} is a folder without git or without a first commit",
                project.name
            );
        }
        Ok(project)
    }

    /// Starts the entrants of a race and keeps its record. `from_branch`: the branch each starts
    /// from, on a branch of its own; brought up to what the remote has of it first.
    async fn race_begin(
        self: &Arc<Self>,
        project_id: &str,
        agent_ids: &[String],
        text: &str,
        from_branch: Option<String>,
    ) -> Result<Value> {
        if text.trim().is_empty() {
            bail!("Describe the task first");
        }
        let project = self.race_check(project_id, agent_ids).await?;
        if let Some(branch) = &from_branch {
            crate::git::branch_here(Path::new(&project.path), branch).await?;
        }

        // The entrants are started one after another, not side by side. Git cannot add two
        // working copies to one repository at the same moment: the second reads the notes
        // of the first while they are half written and gives up. Each entrant's time is
        // counted from its own first message, so the later ones lose nothing by it.
        //
        // Over the user's limit on the processor or on memory, one entrant starts, because the
        // user started the race, and the others wait for the load to fall.
        let holds = self.load_holds_starts();
        let mut started: Vec<TaskInfo> = Vec::new();
        let mut failed = Vec::new();
        let mut waiting: Vec<String> = Vec::new();
        for agent_id in agent_ids {
            if holds && !started.is_empty() {
                waiting.push(agent_id.clone());
                continue;
            }
            match self.race_entrant(project_id, agent_id, text, from_branch.as_deref()).await {
                Ok(task) => started.push(task),
                Err(error) => failed.push(json!({
                    "agentId": agent_id,
                    "agentName": self.agent_name(agent_id),
                    "message": format!("{error:#}"),
                })),
            }
        }
        if started.is_empty() {
            let reasons: Vec<&str> = failed.iter().filter_map(|one| one["message"].as_str()).collect();
            bail!("No agent started. {}", reasons.join(" "));
        }
        if holds {
            // It starts all the same, and says what the load is.
            self.load_warns_new(&started[0].row.id);
        }
        if started.len() + waiting.len() < MIN_AGENTS {
            // One agent alone is no race: its task stays as the ordinary task it is.
            return Ok(json!({ "race": null, "tasks": started, "failed": failed, "waiting": [] }));
        }
        let named = |agent_ids: &[String]| -> Vec<Value> {
            agent_ids.iter().map(|id| json!({ "agentId": id, "agentName": self.agent_name(id) })).collect()
        };

        let record = Record {
            id: format!("{}:{}", project.id, uuid::Uuid::new_v4().simple()),
            project_id: project.id.clone(),
            text: text.to_string(),
            agent_ids: agent_ids.to_vec(),
            entrants: started
                .iter()
                .map(|task| Entrant {
                    task_id: task.row.id.clone(),
                    agent_id: task.row.agent_id.clone(),
                    cwd: task.row.cwd.clone(),
                    branch: task.row.branch.clone(),
                })
                .collect(),
            started_at: now_ms(),
            picked: None,
            discarded: false,
            decided_at: None,
            waiting,
            archived: Vec::new(),
            judge: None,
            from_branch,
        };
        self.save_race(&record)?;
        for entrant in &record.entrants {
            self.store().set_setting(&pointer_key(&entrant.task_id), Some(&record.id))?;
        }
        if !record.waiting.is_empty() {
            let names: Vec<String> = record.waiting.iter().map(|id| self.agent_name(id)).collect();
            self.load_holds_new(&format!("a race: {}", names.join(", ")));
            let mut races = self.races_waiting();
            races.push(record.id.clone());
            self.store().set_setting(WAITING, Some(&json!(races).to_string()))?;
        }
        self.race_announce(&record);
        // The tasks as they are now: each knows its race.
        let tasks: Vec<TaskInfo> = started.iter().filter_map(|task| self.task(&task.row.id).ok()).collect();
        Ok(json!({
            "race": RaceRef { tasks: record.task_ids(), id: record.id.clone() },
            "tasks": tasks, "failed": failed, "waiting": named(&record.waiting)
        }))
    }

    /// The races whose entrants wait for the computer to be less busy.
    fn races_waiting(&self) -> Vec<String> {
        let kept = self.store().setting(WAITING).ok().flatten();
        kept.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    /// Whether any race has entrants that are still to start.
    pub(crate) fn races_wait(&self) -> bool {
        !self.races_waiting().is_empty()
    }

    /// Starts the entrants that waited for the load to fall, one after another, and puts each
    /// into its race. A race that was decided meanwhile gets none: there is nothing to compare
    /// with any more. An agent that does not start is named in the conversation of the race's
    /// first entrant.
    pub(crate) async fn race_start_waiting(self: &Arc<Self>) {
        let races = self.races_waiting();
        if races.is_empty() {
            return;
        }
        // Taken off the list first: a second call that comes meanwhile finds nothing to start.
        let _ = self.store().set_setting(WAITING, None);
        for race_id in races {
            let Ok(record) = self.race_record(&race_id) else { continue };
            let mut joined = Vec::new();
            for agent_id in record.waiting.iter().filter(|_| !record.decided()) {
                match self.race_entrant(&record.project_id, agent_id, &record.text, record.from_branch.as_deref()).await
                {
                    Ok(task) => {
                        let _ = self.store().set_setting(&pointer_key(&task.row.id), Some(&record.id));
                        joined.push(Entrant {
                            task_id: task.row.id.clone(),
                            agent_id: task.row.agent_id.clone(),
                            cwd: task.row.cwd.clone(),
                            branch: task.row.branch.clone(),
                        });
                    }
                    Err(error) => {
                        if let Some(first) = record.entrants.first() {
                            let text = format!(
                                "{} did not join the race when the computer was less busy: {error:#}",
                                self.agent_name(agent_id)
                            );
                            self.emit(&first.task_id, json!({ "type": "tracker", "text": text, "failed": true }));
                        }
                    }
                }
            }
            // Read again: the user may have picked a result while the entrants were starting.
            let Ok(mut now) = self.race_record(&race_id) else { continue };
            now.waiting.clear();
            now.entrants.extend(joined);
            if self.save_race(&now).is_ok() {
                self.race_announce(&now);
            }
        }
    }

    /// Starts a new race with the text and the agents of an earlier one, from where that one
    /// started. The earlier one stays as it is.
    pub async fn race_again(self: &Arc<Self>, race_id: &str) -> Result<Value> {
        let record = self.race_record(race_id)?;
        self.race_begin(&record.project_id, &record.agent_ids, &record.text, record.from_branch.clone()).await
    }

    /// One entrant's task: an ordinary one, on a branch of its own made from `from_branch` when
    /// there is one, else from what the project has checked out.
    async fn race_entrant(
        self: &Arc<Self>,
        project_id: &str,
        agent_id: &str,
        text: &str,
        from_branch: Option<&str>,
    ) -> Result<TaskInfo> {
        let on =
            from_branch.map(|branch| crate::tasks::OnBranch { branch: branch.to_string(), base: None, apart: true });
        self.create_on(project_id, agent_id, text, None, &[], on).await
    }

    /// Where an entrant's branch left the branch it started from: the base its change is
    /// measured from. Runs git.
    fn start_of(&self, cwd: &str, remembered: Option<&str>) -> Option<String> {
        let root = Path::new(cwd);
        let base = gitops::resolve_base(root, remembered)?;
        gitops::fork_point(root, &base)
    }

    /// The dependencies an entrant's change adds: by name and file, from the files that declare
    /// them and are read here; and the files of that kind it changed that are not read here.
    fn added_dependencies(&self, task: &crate::store::TaskRow, files: &[Value]) -> Value {
        let mut added: Vec<Value> = Vec::new();
        let mut unread: Vec<String> = Vec::new();
        let mut start: Option<Option<String>> = None;
        for file in files {
            let path = file["path"].as_str().unwrap_or_default();
            match parts::declares(path) {
                None => continue,
                Some(false) => {
                    unread.push(path.to_string());
                    continue;
                }
                Some(true) => {}
            }
            let start = start.get_or_insert_with(|| self.start_of(&task.cwd, task.base_branch.as_deref()));
            let before = match start {
                Some(commit) => gitops::bytes_at(Path::new(&task.cwd), commit, path).ok().flatten(),
                None => None,
            };
            let now = std::fs::read(Path::new(&task.cwd).join(path)).ok();
            let read = |bytes: &Option<Vec<u8>>| match bytes {
                None => Some(BTreeSet::new()),
                Some(bytes) => parts::text_of(bytes).and_then(|text| parts::declared(path, text)),
            };
            match (read(&before), read(&now)) {
                (Some(before), Some(now)) => {
                    added.extend(now.difference(&before).map(|name| json!({ "name": name, "file": path })));
                }
                _ => unread.push(path.to_string()),
            }
        }
        json!({ "added": added, "unread": unread })
    }

    /// How one entrant stands: what it says about itself, what it changed and
    /// how its checks ended. `None` for a task that is gone (archived or cleaned
    /// up by hand): it is simply no longer in the race.
    fn entrant_state(&self, entrant: &Entrant, archived: bool) -> Option<Value> {
        let task = self.store().task(&entrant.task_id).ok()?;
        let agent = self.registry().get(&task.agent_id).cloned();
        let name = agent.as_ref().map_or_else(|| task.agent_id.clone(), |agent| agent.name.clone());
        let all = self.store().events(&task.id).unwrap_or_default();
        let cost = own_cost(&all);
        let events = own_events(all);
        let (started, ended) = timing(&events);
        let (_, said) = happened_since(&[], &events, &name, &task.cwd);
        // The same comparison the Changes view makes for "Branch": commits and what is not committed, together.
        let (files, problem) = match self.files_between(&task.id, "branch") {
            Ok(listed) => (listed["files"].as_array().cloned().unwrap_or_default(), None),
            Err(error) => (Vec::new(), Some(format!("{error:#}"))),
        };
        let sum = |name: &str| files.iter().filter_map(|file| file[name].as_u64()).sum::<u64>();
        let checks = self.checks_state(&task.id).ok().map(|state| {
            json!({ "done": state["done"], "total": state["total"], "failed": state["failed"], "running": state["running"] })
        });
        let tests = self.tests_tally(&task.id).map(|(passed, failed)| json!({ "passed": passed, "failed": failed }));
        let dependencies = self.added_dependencies(&task, &files);
        Some(json!({
            "taskId": task.id,
            "agentId": task.agent_id,
            "agentName": name,
            "short": agent.map(|agent| agent.short.clone()),
            "state": self.state_of(&task.id),
            "startedAt": started,
            "endedAt": ended,
            // From its first message to the end of its last turn.
            "ms": started.zip(ended).map(|(started, ended)| ended - started),
            "said": said,
            "added": sum("added"),
            "removed": sum("removed"),
            "files": files,
            "checks": checks,
            "tests": tests,
            "cost": cost,
            "dependencies": dependencies,
            "archived": archived,
            "problem": problem,
        }))
    }

    /// What the other entrants said when they were asked to review this one's result, oldest first.
    fn reviews_of(&self, task_id: &str, record: &Record) -> Vec<Value> {
        let mut found = Vec::new();
        for reviewer in record.entrants.iter().filter(|entrant| entrant.task_id != task_id) {
            let Ok(task) = self.store().task(&reviewer.task_id) else { continue };
            let events = self.store().events(&task.id).unwrap_or_default();
            for (at, event) in events.iter().enumerate() {
                if event["type"] != "race_review" || event["of"] != task_id {
                    continue;
                }
                let (text, done) = answer_to(&events, at);
                found.push(json!({
                    "taskId": task.id,
                    "agentName": self.agent_name(&task.agent_id),
                    "at": event["at"],
                    "said": first_paragraph(&text),
                    "done": done,
                }));
            }
        }
        found
    }

    /// What the agent asked to pick the best result answered, read from its conversation.
    fn judge_state(&self, record: &Record) -> Option<Value> {
        let judge = record.judge.as_ref()?;
        let task = self.store().task(&judge.task_id).ok();
        let name = task.as_ref().map(|task| self.agent_name(&task.agent_id));
        let names: Vec<(String, String)> = judge
            .among
            .iter()
            .map(|id| {
                let agent =
                    record.entrants.iter().find(|entrant| &entrant.task_id == id).map(|one| one.agent_id.clone());
                (id.clone(), self.agent_name(&agent.unwrap_or_default()))
            })
            .collect();
        let events = task.as_ref().map(|task| self.store().events(&task.id).unwrap_or_default()).unwrap_or_default();
        let mark = events.iter().rposition(|event| event["type"] == "race_judge");
        let (text, done) = mark.map(|mark| answer_to(&events, mark)).unwrap_or_default();
        let (named, reasons) = if done { parts::read_pick(&text) } else { (None, Vec::new()) };
        // The name it gave, matched to one of the results it was shown: by the agent's name, or as "Result 2".
        let pick = named.as_ref().and_then(|named| {
            let named = named.trim().to_lowercase();
            names.iter().find(|(_, name)| name.to_lowercase() == named).map(|(id, _)| id.clone()).or_else(|| {
                let number: usize = named.strip_prefix("result ")?.trim().parse().ok()?;
                names.get(number.checked_sub(1)?).map(|(id, _)| id.clone())
            })
        });
        let state = match (&task, mark, done) {
            (None, ..) => "gone",
            (_, None, _) => "asked",
            (_, Some(_), false) => "working",
            (_, Some(_), true) => "answered",
        };
        Some(json!({
            "taskId": judge.task_id,
            "agentName": name,
            "askedAt": judge.asked_at,
            "among": judge.among,
            "dismissed": judge.dismissed,
            "state": state,
            "text": if done { Some(text.trim().to_string()) } else { None },
            "named": named,
            "pick": pick,
            "reasons": reasons,
        }))
    }

    /// A race as the interface shows it: every entrant that is still there,
    /// whether the race is over (nobody is working or waiting for an answer),
    /// when it finished and what was picked. Runs git; call it from `spawn_blocking`.
    pub fn race_get(&self, race_id: &str) -> Result<Value> {
        let record = self.race_record(race_id)?;
        // Each entrant is its own working copy, so they are read side by side.
        let mut entrants: Vec<Value> = std::thread::scope(|scope| {
            let reading: Vec<_> = record
                .entrants
                .iter()
                .map(|entrant| {
                    let archived = record.archived.contains(&entrant.task_id);
                    scope.spawn(move || self.entrant_state(entrant, archived))
                })
                .collect();
            reading.into_iter().filter_map(|one| one.join().ok().flatten()).collect()
        });
        for entrant in &mut entrants {
            let task_id = entrant["taskId"].as_str().unwrap_or_default().to_string();
            entrant["reviews"] = json!(self.reviews_of(&task_id, &record));
        }
        let over = !entrants.iter().any(|entrant| {
            entrant["state"] == json!(TaskState::Running) || entrant["state"] == json!(TaskState::WaitingPermission)
        });
        let finished_at =
            if over { entrants.iter().filter_map(|entrant| entrant["endedAt"].as_u64()).max() } else { None };
        let costs: Vec<f64> = entrants.iter().filter_map(|entrant| entrant["cost"].as_f64()).collect();
        Ok(json!({
            "id": record.id,
            "projectId": record.project_id,
            "text": record.text,
            "agentIds": record.agent_ids,
            "tasks": record.task_ids(),
            "startedAt": record.started_at,
            "entrants": entrants,
            // The agents whose entrant starts when the computer is less busy. A race that is
            // decided waits for nobody.
            "waiting": record.waiting.iter().filter(|_| !record.decided()).map(|id| {
                json!({ "agentId": id, "agentName": self.agent_name(id) })
            }).collect::<Vec<_>>(),
            "over": over && (record.waiting.is_empty() || record.decided()),
            "finishedAt": finished_at,
            // What the entrants that are still there cost together, of those whose agents tell.
            "cost": (!costs.is_empty()).then(|| (costs.iter().sum::<f64>() * 10_000.0).round() / 10_000.0),
            "judge": self.judge_state(&record),
            "picked": record.picked,
            "discarded": record.discarded,
            "decidedAt": record.decided_at,
        }))
    }

    /// The base the results of a race are laid along: where the first entrant that is still
    /// there left the branch it started from, in that entrant's copy. Runs git.
    fn race_base(&self, record: &Record) -> Result<(PathBuf, String)> {
        for entrant in &record.entrants {
            let Ok(task) = self.store().task(&entrant.task_id) else { continue };
            if let Some(start) = self.start_of(&task.cwd, task.base_branch.as_deref()) {
                return Ok((PathBuf::from(task.cwd), start));
            }
        }
        bail!("The branch the results started from is not known")
    }

    /// The entrants that are still there and not set aside, with their tasks.
    fn race_shown(&self, record: &Record) -> Vec<crate::store::TaskRow> {
        record
            .entrants
            .iter()
            .filter(|entrant| !record.archived.contains(&entrant.task_id))
            .filter_map(|entrant| self.store().task(&entrant.task_id).ok())
            .collect()
    }

    /// One file of every result that is not set aside, laid along the base's lines (see
    /// `parts::align`). Runs git; call it from `spawn_blocking`.
    pub fn race_file(&self, race_id: &str, path: &str) -> Result<Value> {
        let record = self.race_record(race_id)?;
        let place = inside(path)?;
        let (root, start) = self.race_base(&record)?;
        let base = gitops::bytes_at(&root, &start, path)?;
        let shown = self.race_shown(&record);
        let versions: Vec<Option<Vec<u8>>> =
            shown.iter().map(|task| std::fs::read(Path::new(&task.cwd).join(place)).ok()).collect();
        // Every entrant that started from another commit is measured from its own; here they share one.
        let same_base = shown
            .iter()
            .all(|task| self.start_of(&task.cwd, task.base_branch.as_deref()).is_none_or(|own| own == start));
        let base_text = base.as_deref().map(parts::text_of);
        let texts: Vec<Option<Option<&str>>> =
            versions.iter().map(|bytes| bytes.as_deref().map(parts::text_of)).collect();
        let binary = base_text == Some(None) || texts.contains(&Some(None));
        let describe = |at: usize, task: &crate::store::TaskRow, counts: Option<(usize, usize)>| {
            let there = versions[at].is_some();
            let same = versions[at] == base;
            json!({
                "taskId": task.id,
                "agentId": task.agent_id,
                "agentName": self.agent_name(&task.agent_id),
                "there": there,
                // Whether its file is the base's, byte for byte: it did not touch it.
                "same": same,
                "added": counts.map(|(added, _)| added),
                "removed": counts.map(|(_, removed)| removed),
            })
        };
        if binary {
            let entrants: Vec<Value> = shown.iter().enumerate().map(|(at, task)| describe(at, task, None)).collect();
            return Ok(
                json!({ "path": path, "binary": true, "base": base.is_some(), "sameBase": same_base, "entrants": entrants, "rows": [] }),
            );
        }
        let versions_text: Vec<Option<&str>> = texts.iter().map(|text| text.flatten()).collect();
        let rows = parts::align(base_text.flatten(), &versions_text);
        let counts = parts::counted(&rows, shown.len());
        let entrants: Vec<Value> =
            shown.iter().enumerate().map(|(at, task)| describe(at, task, Some(counts[at]))).collect();
        Ok(json!({
            "path": path, "binary": false, "base": base.is_some(), "sameBase": same_base,
            "entrants": entrants, "rows": rows,
        }))
    }

    /// One file of the result that would be kept, `a`, set against the same file of one or more
    /// of the others, the ones parts would be taken from, and cut into the parts where any of
    /// them differs (see `parts::pieces`).
    pub fn race_versus(&self, race_id: &str, path: &str, a: &str, others: &[String]) -> Result<Value> {
        let record = self.race_record(race_id)?;
        let place = inside(path)?;
        if others.is_empty() || others.iter().any(|other| other == a) {
            bail!("Pick two different results to set against each other");
        }
        if others.iter().enumerate().any(|(at, other)| others[..at].contains(other)) {
            bail!("Set each result against this one once");
        }
        let read = |task_id: &str| -> Result<(String, Option<Vec<u8>>)> {
            let entrant = record
                .entrants
                .iter()
                .find(|entrant| entrant.task_id == task_id)
                .ok_or_else(|| anyhow!("That result is not part of this race"))?;
            if !Path::new(&entrant.cwd).is_dir() {
                bail!("That result's copy of the code is gone");
            }
            Ok((self.agent_name(&entrant.agent_id), std::fs::read(Path::new(&entrant.cwd).join(place)).ok()))
        };
        let (a_name, a_bytes) = read(a)?;
        let theirs: Vec<(String, Option<Vec<u8>>)> = others.iter().map(|other| read(other)).collect::<Result<_>>()?;
        let side = |task_id: &str, name: &str, bytes: &Option<Vec<u8>>| json!({ "taskId": task_id, "agentName": name, "there": bytes.is_some() });
        let sides: Vec<Value> =
            others.iter().zip(&theirs).map(|(task_id, (name, bytes))| side(task_id, name, bytes)).collect();
        let a_text = parts::text_or_nothing(a_bytes.as_deref());
        let texts: Option<Vec<&str>> =
            theirs.iter().map(|(_, bytes)| parts::text_or_nothing(bytes.as_deref())).collect();
        let (Some(a_text), Some(texts)) = (a_text, texts) else {
            return Ok(json!({
                "path": path, "binary": true, "a": side(a, &a_name, &a_bytes), "others": sides,
                "pieces": [], "fingerprint": null,
            }));
        };
        let named: Vec<(&str, &str)> = others.iter().map(String::as_str).zip(texts.iter().copied()).collect();
        Ok(json!({
            "path": path,
            "binary": false,
            "a": side(a, &a_name, &a_bytes),
            "others": sides,
            "pieces": parts::pieces(a_text, &named),
            "fingerprint": parts::fingerprint(a_text, &texts),
        }))
    }

    /// What taking `taken` into the result of `keep` writes into its copy, worked out before
    /// anything is written: every file is read and every mix is made first, so a part that cannot
    /// be taken leaves every file as it was. The parts of one file may come from several results.
    fn plan_take(&self, record: &Record, keep: &str, taken: &[Taken]) -> Result<(Writes, Vec<String>)> {
        let kept = record
            .entrants
            .iter()
            .find(|entrant| entrant.task_id == keep)
            .ok_or_else(|| anyhow!("That task is not part of this race"))?;
        let busy = |task_id: &str| matches!(self.state_of(task_id), TaskState::Running | TaskState::WaitingPermission);
        let kept_name = self.agent_name(&kept.agent_id);
        if busy(keep) {
            bail!("{kept_name} is still working. Wait for it or stop its turn, then take its result.");
        }
        // A result a file is read from: one of the race, with its copy still there.
        let result = |task_id: &str| -> Result<(&Entrant, String)> {
            let entrant = record
                .entrants
                .iter()
                .find(|entrant| entrant.task_id == task_id)
                .ok_or_else(|| anyhow!("That result is not part of this race"))?;
            let name = self.agent_name(&entrant.agent_id);
            if !Path::new(&entrant.cwd).is_dir() {
                bail!("{name}'s copy of the code is gone, so nothing can be taken from it");
            }
            Ok((entrant, name))
        };
        // Every file once, with all that is taken into it, in the order it was given.
        let mut files: Vec<(&str, Vec<&Taken>)> = Vec::new();
        for one in taken {
            match files.iter_mut().find(|(path, _)| *path == one.path) {
                Some((_, all)) => all.push(one),
                None => files.push((one.path.as_str(), vec![one])),
            }
        }
        let mut writes: Writes = Vec::new();
        let mut said = Vec::new();
        for (path, all) in files {
            let place = inside(path)?;
            let target = Path::new(&kept.cwd).join(place);
            for one in &all {
                if one.from == keep || one.against().iter().any(|id| id == keep) {
                    bail!("{path} is already {kept_name}'s: take parts from another result");
                }
                let (from, name) = result(&one.from)?;
                if busy(&from.task_id) {
                    bail!(
                        "{name} is still working, so its files may still change. Wait for it or stop its turn first."
                    );
                }
            }
            let first = all[0];
            if all.len() > 1 && all.iter().any(|one| one.parts.is_none()) {
                bail!("{path} is taken twice. Take each file from one result.");
            }
            if first.parts.is_none() {
                let (from, name) = result(&first.from)?;
                said.push(format!("{path} from {name}, the whole file"));
                writes.push((target, std::fs::read(Path::new(&from.cwd).join(place)).ok()));
                continue;
            }
            // In parts: numbered once, on the kept file set against the same results, so that
            // each number is one place, whichever of them it is taken from.
            let against = first.against();
            if all.iter().any(|one| one.against() != against || one.fingerprint != first.fingerprint) {
                bail!("The parts of {path} were picked in two comparisons. Look at it again, then take them.");
            }
            if against.iter().enumerate().any(|(at, id)| against[..at].contains(id)) {
                bail!("{path} was set against one result twice. Look at it again, then take its parts.");
            }
            let mut read = Vec::new();
            for task_id in &against {
                let (entrant, name) = result(task_id)?;
                read.push((name, std::fs::read(Path::new(&entrant.cwd).join(place)).ok()));
            }
            let mine = std::fs::read(&target).ok();
            let theirs: Option<Vec<&str>> =
                read.iter().map(|(_, bytes)| parts::text_or_nothing(bytes.as_deref())).collect();
            let (Some(a), Some(theirs)) = (parts::text_or_nothing(mine.as_deref()), theirs) else {
                bail!("{path} is not text, so it is taken whole or not at all");
            };
            if first.fingerprint.as_deref() != Some(parts::fingerprint(a, &theirs).as_str()) {
                bail!("{path} changed since its parts were shown. Look at them again, then take them.");
            }
            // Each part from one result: of two that differ there, one or the other.
            let mut take: BTreeMap<usize, usize> = BTreeMap::new();
            let mut sources: Vec<usize> = Vec::new();
            for one in &all {
                let other = against.iter().position(|id| *id == one.from).ok_or_else(|| {
                    anyhow!("{path}: a part is taken from a result it was not set against. Look at it again.")
                })?;
                if !sources.contains(&other) {
                    sources.push(other);
                }
                for &part in one.parts.as_deref().unwrap_or_default() {
                    if let Some(before) = take.insert(part, other)
                        && before != other
                    {
                        bail!("Part {} of {path} is taken from two results. Take it from one.", part + 1);
                    }
                }
            }
            let mixed = parts::mix(a, &theirs, &take).map_err(|problem| anyhow!("{path}: {problem}"))?;
            let from: Vec<String> = sources
                .iter()
                .map(|&other| {
                    let count = take.values().filter(|&&one| one == other).count();
                    let count = if count == 1 { "one part".to_string() } else { format!("{count} parts") };
                    format!("from {}, {count}", read[other].0)
                })
                .collect();
            said.push(format!("{path} {}", from.join(", and ")));
            writes.push((target, if mine.is_none() && mixed.is_empty() { None } else { Some(mixed.into_bytes()) }));
        }
        Ok((writes, said))
    }

    /// Hands a task that was taken from a race to the user: its agent is stopped and nobody works
    /// on it until the user hands it to an agent again.
    async fn hand_to_user(&self, task_id: &str) -> Result<()> {
        let task = self.store().task(task_id)?;
        let name = self.agent_name(&task.agent_id);
        self.stop_agent_and_wait(task_id).await?;
        self.store().set_task_agent(task_id, crate::byhand::BY_HAND)?;
        self.emit(
            task_id,
            json!({
                "type": "tracker",
                "text": format!("You took {name}'s result to finish it by hand. No agent works on this task now; hand it to one whenever you like.")
            }),
        );
        let info = self.task(task_id)?;
        self.broadcast("task.updated", json!(info));
        Ok(())
    }

    /// The change a result holds as text for another agent, or a line that says it changed nothing. Runs git.
    fn race_change_or_nothing(&self, task_id: &str) -> String {
        match self.files_between(task_id, "branch") {
            Ok(listed) if listed["files"].as_array().is_none_or(Vec::is_empty) => "(It changed no file.)\n".to_string(),
            _ => self
                .race_change_text(task_id)
                .unwrap_or_else(|error| format!("(Its change could not be read: {error:#})\n")),
        }
    }

    /// Asks one entrant's agent to pick the best of the results that are not set aside, and to
    /// say why. It gets every change as text, in its own task; nothing else changes. Its answer
    /// is read back from its conversation (see `judge_state`).
    pub async fn race_judge(self: &Arc<Self>, race_id: &str, judge_id: &str) -> Result<()> {
        let record = self.race_record(race_id)?;
        if record.decided() {
            bail!("This race is already decided");
        }
        if !record.has(judge_id) {
            bail!("The agent that picks must be one of this race");
        }
        let judge = self.store().task(judge_id).map_err(|_| anyhow!("That agent's task is gone: it was archived"))?;
        let judge_name = self.agent_name(&judge.agent_id);
        if matches!(self.state_of(judge_id), TaskState::Running | TaskState::WaitingPermission) {
            bail!("{judge_name} is still working. Wait for it or stop its turn, then ask again.");
        }
        let among: Vec<(String, String, String)> = self
            .race_shown(&record)
            .into_iter()
            .map(|task| (task.id.clone(), self.agent_name(&task.agent_id), task.cwd.clone()))
            .collect();
        if among.len() < 2 {
            bail!("Only one result is left, so there is nothing to pick between");
        }
        let (manager, listed) = (self.clone(), among.clone());
        let results: Vec<(String, Option<String>)> = tokio::task::spawn_blocking(move || {
            listed
                .iter()
                .map(|(id, name, cwd)| {
                    let events = own_events(manager.store().events(id).unwrap_or_default());
                    let (_, said) = happened_since(&[], &events, name, cwd);
                    (manager.race_change_or_nothing(id), said)
                })
                .collect()
        })
        .await?;
        let mut message = format!(
            "{} agents worked on the same task, each in its own copy of the code. Pick the best result. \
             Do not change any file.\n\nThe task was:\n\n{}\n\n",
            among.len(),
            record.text.trim()
        );
        for (at, ((_, name, _), (change, said))) in among.iter().zip(&results).enumerate() {
            message.push_str(&format!(
                "### Result {}: {name}\n\nWhat {name} said at the end: {}\n\n```diff\n{change}```\n\n",
                at + 1,
                said.as_deref().unwrap_or("nothing")
            ));
        }
        if let Some(at) = among.iter().position(|(id, _, _)| id == judge_id) {
            message.push_str(&format!("Result {} is your own. Judge it as you judge the others.\n\n", at + 1));
        }
        message.push_str(
            "Answer in this form and with nothing more. The first line is PICK: and the name of the result you pick, \
             as it is written after the number above. Then one line for each reason: start it with + for what speaks \
             for the result, or with ! for a doubt or something it lacks.",
        );
        self.prompt(judge_id, message).await?;
        let ids: Vec<String> = among.iter().map(|(id, _, _)| id.clone()).collect();
        let names: Vec<String> = among.iter().map(|(_, name, _)| name.clone()).collect();
        // The mark that says the message above asked for a pick. See `own_events`.
        self.emit(judge_id, json!({ "type": "race_judge", "among": ids, "names": names }));
        // Read again: the race may have changed while the changes were being read.
        let mut now = self.race_record(race_id)?;
        now.judge = Some(Judge { task_id: judge_id.to_string(), asked_at: now_ms(), among: ids, dismissed: false });
        self.save_race(&now)?;
        self.race_announce(&now);
        Ok(())
    }

    /// The user said "Not this one" to what the agent picked: its answer is put away.
    pub fn race_judge_dismiss(&self, race_id: &str) -> Result<()> {
        let mut record = self.race_record(race_id)?;
        let Some(judge) = record.judge.as_mut() else { bail!("No agent was asked to pick the best result") };
        judge.dismissed = true;
        self.save_race(&record)?;
        self.race_announce(&record);
        Ok(())
    }

    /// The change an entrant's branch holds, as text another agent can read. Runs git.
    fn race_change_text(&self, task_id: &str) -> Result<String> {
        let listed = self.files_between(task_id, "branch")?;
        let files = listed["files"].as_array().cloned().unwrap_or_default();
        if files.is_empty() {
            bail!("There is nothing to review: this result changes no file");
        }
        let mut text = String::new();
        let mut left_out = 0;
        for file in &files {
            if text.len() >= REVIEW_LIMIT {
                left_out += 1;
                continue;
            }
            let path = file["path"].as_str().unwrap_or_default();
            let (kind, added, removed) =
                (file["kind"].as_str().unwrap_or("modified"), file["added"].as_u64(), file["removed"].as_u64());
            text.push_str(&format!("--- {path} ({kind}, +{} -{})\n", added.unwrap_or(0), removed.unwrap_or(0)));
            if file["binary"] == true {
                text.push_str("(not text, or too large to show line by line)\n");
                continue;
            }
            let diff = self.diff_between(task_id, path, "branch")?;
            'file: for hunk in diff["hunks"].as_array().into_iter().flatten() {
                text.push_str(&format!("@@ line {} @@\n", hunk["fromLine"]));
                for line in hunk["lines"].as_array().into_iter().flatten() {
                    if text.len() >= REVIEW_LIMIT {
                        text.push_str("(the rest of this file is left out: the change is too long for one message)\n");
                        break 'file;
                    }
                    let sign = match line["kind"].as_str() {
                        Some("add") => '+',
                        Some("remove") => '-',
                        _ => ' ',
                    };
                    text.push(sign);
                    text.push_str(line["text"].as_str().unwrap_or_default());
                    text.push('\n');
                }
            }
        }
        if left_out > 0 {
            let files =
                if left_out == 1 { "one more file is".to_string() } else { format!("{left_out} more files are") };
            text.push_str(&format!("({files} left out: the change is too long for one message)\n"));
        }
        Ok(text)
    }

    /// Asks one entrant's agent to review another entrant's result. The
    /// reviewer gets the change as text, in its own task; nothing else changes.
    pub async fn race_review(self: &Arc<Self>, race_id: &str, task_id: &str, reviewer_id: &str) -> Result<()> {
        let record = self.race_record(race_id)?;
        if record.decided() {
            bail!("This race is already decided");
        }
        if !record.has(task_id) || !record.has(reviewer_id) {
            bail!("Both tasks must be part of this race");
        }
        if task_id == reviewer_id {
            bail!("An agent cannot review its own result. Ask another agent of the race.");
        }
        let task = self.store().task(task_id).map_err(|_| anyhow!("That result is gone: its task was archived"))?;
        let reviewer =
            self.store().task(reviewer_id).map_err(|_| anyhow!("The reviewer's task is gone: it was archived"))?;
        if matches!(self.state_of(reviewer_id), TaskState::Running | TaskState::WaitingPermission) {
            bail!(
                "{} is still working. Wait for it or stop its turn, then ask again.",
                self.agent_name(&reviewer.agent_id)
            );
        }
        let author = self.agent_name(&task.agent_id);
        let (manager, id) = (self.clone(), task_id.to_string());
        let change = tokio::task::spawn_blocking(move || manager.race_change_text(&id)).await??;
        let message = format!(
            "Another agent, {author}, worked on the same task as you, in its own copy of the code. \
             Review its change. Do not change any file.\n\n\
             The task was:\n\n{}\n\n\
             {author}'s change:\n\n```diff\n{change}```\n\n\
             Say whether it does what the task asks, what is wrong or risky in it, and whether you would use it.",
            record.text.trim()
        );
        self.prompt(reviewer_id, message).await?;
        // The mark that says the message above asked for a review. See `own_events`.
        self.emit(reviewer_id, json!({ "type": "race_review", "of": task_id, "ofName": author }));
        Ok(())
    }

    /// Removes what an entrant left on disk after its task was archived by
    /// hand: archiving keeps the working copy and the branch, a decided race does not.
    async fn race_remove_copy(&self, project_id: &str, entrant: &Entrant) {
        let Ok(project) = self.store().project(project_id) else { return };
        let project_root = Path::new(&project.path);
        // Only a working copy the core made itself is removed, never the project's own folder.
        let inside = Path::new(&entrant.cwd).starts_with(self.data_root().join("worktrees"));
        if let Some(branch) = entrant.branch.as_deref().filter(|_| inside) {
            crate::git::remove_worktree(project_root, Path::new(&entrant.cwd), branch).await;
        }
        self.drop_checkpoints(project_root, &entrant.task_id);
    }
}

impl AppState {
    /// Takes one entrant out for good: stops what it runs, removes its working
    /// copy and branch and archives it. The same steps as "Clean up".
    async fn race_remove(&self, project_id: &str, entrant: &Entrant) {
        if self.manager.task(&entrant.task_id).is_err() {
            return self.manager.race_remove_copy(project_id, entrant).await;
        }
        self.stop_everything(&entrant.task_id).await;
        if let Err(error) = self.manager.clean_up(&entrant.task_id, true, true).await {
            tracing::debug!("Could not clean up {} of a race: {error:#}", entrant.task_id);
        }
    }

    /// Ends a race. With `keep`, that entrant stays as an ordinary task and the
    /// others are removed, the ones set aside too; without it, all of them are.
    /// What is `taken` from the others is written into the kept copy first, and
    /// with `by_hand` the kept task is handed to the user afterwards.
    async fn race_decide(&self, race_id: &str, keep: Option<&str>, taken: &[Taken], by_hand: bool) -> Result<Value> {
        let _one_at_a_time = Deciding::begin(race_id)?;
        let manager = &self.manager;
        let mut record = manager.race_record(race_id)?;
        if record.decided() {
            bail!("This race is already decided");
        }
        if let Some(task_id) = keep {
            if !record.has(task_id) {
                bail!("That task is not part of this race");
            }
            if manager.task(task_id).is_err() {
                bail!("That result is gone: its task was archived. Pick another one.");
            }
        }
        let (writes, said) = match keep {
            Some(task_id) if !taken.is_empty() || by_hand => manager.plan_take(&record, task_id, taken)?,
            _ => (Vec::new(), Vec::new()),
        };
        // The parts of the others go into the kept copy while the others are still there to read.
        for (place, bytes) in &writes {
            match bytes {
                Some(bytes) => {
                    if let Some(parent) = place.parent() {
                        std::fs::create_dir_all(parent)?;
                    }
                    std::fs::write(place, bytes)?;
                }
                None if place.exists() => std::fs::remove_file(place)?,
                None => {}
            }
        }
        if let (Some(task_id), false) = (keep, said.is_empty()) {
            let text = format!("Taken into this result from the others: {}.", said.join("; "));
            manager.emit(task_id, json!({ "type": "tracker", "text": text }));
        }
        // The copies go first and the race is marked last: if this is cut short,
        // the race is still open and the same press finishes the work.
        for entrant in record.entrants.iter().filter(|entrant| Some(entrant.task_id.as_str()) != keep) {
            self.race_remove(&record.project_id, entrant).await;
        }
        record.picked = keep.map(str::to_string);
        record.discarded = keep.is_none();
        record.decided_at = Some(now_ms());
        manager.save_race(&record)?;
        manager.race_announce(&record);
        if let (Some(task_id), true) = (keep, by_hand) {
            manager.hand_to_user(task_id).await?;
        }
        let (manager, id) = (manager.clone(), record.id);
        tokio::task::spawn_blocking(move || manager.race_get(&id)).await?
    }

    /// Takes one entrant's result. Every other entrant is stopped and cleaned up.
    pub async fn race_pick(&self, race_id: &str, task_id: &str) -> Result<Value> {
        self.race_decide(race_id, Some(task_id), &[], false).await
    }

    /// Takes one entrant's result with files or parts of files from the others written into it,
    /// and with `by_hand` hands it to the user to finish. The others are removed.
    pub async fn race_take(&self, race_id: &str, task_id: &str, taken: &[Taken], by_hand: bool) -> Result<Value> {
        self.race_decide(race_id, Some(task_id), taken, by_hand).await
    }

    /// Throws every result of a race away.
    pub async fn race_discard(&self, race_id: &str) -> Result<Value> {
        self.race_decide(race_id, None, &[], false).await
    }

    /// Sets one result aside, or brings it back. One that is set aside keeps its task and its
    /// copy of the code, and is left out of what is compared and of a pick of the best. A turn
    /// it is in the middle of is stopped.
    pub async fn race_archive(&self, race_id: &str, task_id: &str, archived: bool) -> Result<Value> {
        let manager = &self.manager;
        {
            let _one_at_a_time = Deciding::begin(race_id)?;
            let mut record = manager.race_record(race_id)?;
            if record.decided() {
                bail!("This race is already decided");
            }
            if !record.has(task_id) {
                bail!("That task is not part of this race");
            }
            if manager.task(task_id).is_err() {
                bail!("That result is gone: its task was archived");
            }
            record.archived.retain(|id| id != task_id);
            if archived {
                if matches!(manager.state_of(task_id), TaskState::Running | TaskState::WaitingPermission) {
                    let _ = manager.cancel(task_id);
                }
                record.archived.push(task_id.to_string());
            }
            manager.save_race(&record)?;
            manager.race_announce(&record);
        }
        let (manager, id) = (manager.clone(), race_id.to_string());
        tokio::task::spawn_blocking(move || manager.race_get(&id)).await?
    }

    /// Removes one result for good, the way a decided race removes the ones not taken: its agent
    /// is stopped, its copy of the code and its branch are removed and its task is archived.
    /// The race goes on with the others.
    pub async fn race_remove_one(&self, race_id: &str, task_id: &str) -> Result<Value> {
        let manager = &self.manager;
        {
            let _one_at_a_time = Deciding::begin(race_id)?;
            let mut record = manager.race_record(race_id)?;
            if record.decided() {
                bail!("This race is already decided");
            }
            let Some(entrant) = record.entrants.iter().find(|entrant| entrant.task_id == task_id).cloned() else {
                bail!("That task is not part of this race");
            };
            self.race_remove(&record.project_id, &entrant).await;
            record.archived.retain(|id| id != task_id);
            manager.save_race(&record)?;
            manager.race_announce(&record);
        }
        let (manager, id) = (manager.clone(), race_id.to_string());
        tokio::task::spawn_blocking(move || manager.race_get(&id)).await?
    }
}

/// Every command of a race, as the interface sends it.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = &state.manager;
    let text =
        |name: &str| params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"));
    match method {
        "race.start" => {
            let agents: Vec<String> = params
                .get("agentIds")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow!("Missing parameter: agentIds"))?
                .iter()
                .filter_map(|id| id.as_str().map(str::to_string))
                .collect();
            // From an open request or a branch, every entrant starts from that branch.
            let from = crate::startfrom::StartFrom::of(params)?;
            manager.race_start_from(text("projectId")?, &agents, text("text")?, from.as_ref()).await
        }
        "race.get" => {
            // By the race's own id, or by the id of one of its tasks.
            let race_id = match params.get("raceId").and_then(Value::as_str) {
                Some(id) => id.to_string(),
                None => manager.race_of_task(text("taskId")?)?,
            };
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.race_get(&race_id)).await?
        }
        "race.pick" => state.race_pick(text("raceId")?, text("taskId")?).await,
        "race.take" => {
            let taken: Vec<Taken> = match params.get("taken") {
                Some(listed) => serde_json::from_value(listed.clone())?,
                None => Vec::new(),
            };
            let by_hand = params.get("byHand").and_then(Value::as_bool).unwrap_or(false);
            state.race_take(text("raceId")?, text("taskId")?, &taken, by_hand).await
        }
        "race.discard" => state.race_discard(text("raceId")?).await,
        "race.again" => manager.race_again(text("raceId")?).await,
        "race.review" => {
            manager.race_review(text("raceId")?, text("taskId")?, text("reviewerTaskId")?).await?;
            Ok(json!({}))
        }
        "race.archive" | "race.bringBack" => {
            state.race_archive(text("raceId")?, text("taskId")?, method == "race.archive").await
        }
        "race.remove" => state.race_remove_one(text("raceId")?, text("taskId")?).await,
        "race.judge" => {
            manager.race_judge(text("raceId")?, text("judgeTaskId")?).await?;
            Ok(json!({}))
        }
        "race.judgeDismiss" => {
            manager.race_judge_dismiss(text("raceId")?)?;
            Ok(json!({}))
        }
        "race.file" => {
            let (race_id, path) = (text("raceId")?.to_string(), text("path")?.to_string());
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.race_file(&race_id, &path)).await?
        }
        "race.versus" => {
            let (race_id, path) = (text("raceId")?.to_string(), text("path")?.to_string());
            let a = text("a")?.to_string();
            // Against several others at once, or one, as `b`.
            let others: Vec<String> = match params.get("others").and_then(Value::as_array) {
                Some(listed) => listed.iter().filter_map(|id| id.as_str().map(str::to_string)).collect(),
                None => vec![text("b")?.to_string()],
            };
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.race_versus(&race_id, &path, &a, &others)).await?
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn said(text: &str, at: u64) -> Value {
        json!({ "type": "user_message", "text": text, "at": at })
    }
    fn chunk(text: &str, at: u64) -> Value {
        json!({ "type": "update", "at": at, "update": { "sessionUpdate": "agent_message_chunk", "content": { "text": text } } })
    }
    fn turn_end(at: u64) -> Value {
        json!({ "type": "turn_end", "at": at, "stopReason": "end_turn" })
    }

    fn race(agents: &[&str], picked: Option<usize>, discarded: bool) -> Record {
        let entrants: Vec<Entrant> = agents
            .iter()
            .enumerate()
            .map(|(at, agent)| Entrant {
                task_id: format!("t{at}"),
                agent_id: agent.to_string(),
                cwd: String::new(),
                branch: None,
            })
            .collect();
        Record {
            id: "p:1".into(),
            project_id: "p".into(),
            text: String::new(),
            agent_ids: agents.iter().map(|agent| agent.to_string()).collect(),
            picked: picked.map(|at| entrants[at].task_id.clone()),
            entrants,
            started_at: 0,
            discarded,
            decided_at: None,
            waiting: vec![],
            archived: vec![],
            judge: None,
            from_branch: None,
        }
    }

    #[test]
    fn an_agent_has_won_the_races_whose_result_was_picked_from_it() {
        let races = [
            race(&["claude", "codex"], Some(0), false),
            race(&["claude", "codex", "gemini"], Some(1), false),
            // Every result thrown away: run by both, won by neither.
            race(&["claude", "gemini"], None, true),
            // Still waiting for the user's choice: not counted yet.
            race(&["claude", "codex"], None, false),
            // The same agent twice ran in one race, and won it once.
            race(&["codex", "codex"], Some(1), false),
        ];
        let tally = tally(&races);
        assert_eq!(tally.get("claude"), Some(&(3, 1)));
        assert_eq!(tally.get("codex"), Some(&(3, 2)));
        assert_eq!(tally.get("gemini"), Some(&(2, 0)));
        assert_eq!(tally.len(), 3);
    }

    #[test]
    fn a_race_is_kept_with_its_project() {
        assert_eq!(record_key("p1:abc").as_deref(), Some("project.p1.race.abc"));
        assert_eq!(record_key("abc"), None, "an id that was never a race's finds nothing");
        assert_eq!(record_key(":abc"), None);
        assert_eq!(record_key("p1:"), None);
    }

    #[test]
    fn a_race_is_decided_by_one_press_at_a_time() {
        let first = Deciding::begin("p9:one").unwrap();
        assert!(Deciding::begin("p9:one").unwrap_err().to_string().contains("being decided right now"));
        // Another race is not held up by it.
        drop(Deciding::begin("p9:two").unwrap());
        drop(first);
        drop(Deciding::begin("p9:one").unwrap());
    }

    #[test]
    fn time_runs_from_the_first_message_to_the_end_of_the_last_turn() {
        let events = vec![
            said("Fix the test", 100),
            chunk("Done.", 150),
            turn_end(160),
            said("Shorter, please", 400),
            chunk("Shorter now.", 450),
            turn_end(460),
        ];
        assert_eq!(timing(&events), (Some(100), Some(460)));
        // A turn that is still going has not ended: the last end stands.
        assert_eq!(timing(&events[..5]), (Some(100), Some(160)));
        assert_eq!(timing(&events[..2]), (Some(100), None));
        assert_eq!(timing(&[]), (None, None));
        // A turn that failed has ended too.
        let failed = vec![said("Fix the test", 100), json!({ "type": "error", "at": 130, "message": "no" })];
        assert_eq!(timing(&failed), (Some(100), Some(130)));
    }

    fn cost(amount: f64, at: u64) -> Value {
        json!({ "type": "update", "at": at, "update": { "sessionUpdate": "usage_update", "cost": { "amount": amount, "currency": "USD" } } })
    }

    #[test]
    fn a_result_costs_what_its_own_turns_cost() {
        let events = vec![
            said("Fix the test", 100),
            cost(0.25, 150),
            turn_end(160),
            // Picking the best result is not work on its own result.
            said("Pick the best", 300),
            json!({ "type": "race_judge", "at": 301, "among": ["t1", "t2"] }),
            cost(0.40, 350),
            turn_end(360),
            said("Shorter, please", 500),
            cost(0.55, 550),
            turn_end(560),
            // A new session counts from zero again.
            json!({ "type": "agent_started", "at": 600 }),
            said("And the test", 610),
            cost(0.05, 650),
            turn_end(660),
        ];
        assert_eq!(own_cost(&events), Some(0.45));
        assert_eq!(own_cost(&events[..3]), Some(0.25));
        // An agent that tells no cost has none.
        assert_eq!(own_cost(&[said("Fix the test", 100), turn_end(160)]), None);
    }

    #[test]
    fn what_an_agent_answered_is_read_from_after_the_message_that_asked() {
        let events = vec![
            said("Fix the test", 100),
            chunk("Done.", 150),
            turn_end(160),
            said("Pick the best", 300),
            chunk("PICK: Claude\n", 320),
            json!({ "type": "race_judge", "at": 301, "among": ["t1", "t2"] }),
            chunk("+ It is short.", 350),
        ];
        assert_eq!(answer_to(&events, 5), ("PICK: Claude\n+ It is short.".to_string(), false));
        let mut ended = events;
        ended.push(turn_end(400));
        assert!(answer_to(&ended, 5).1);
        // Its own result is told from its own turns only.
        assert_eq!(timing(&own_events(ended)), (Some(100), Some(160)));
    }

    #[test]
    fn a_path_to_take_stays_inside_the_copy() {
        assert!(inside("src/app.ts").is_ok());
        for outside in ["", "/etc/hosts", "../shop/x", "src/../../x", "./x"] {
            assert!(inside(outside).is_err(), "{outside} must be refused");
        }
    }

    #[test]
    fn a_turn_spent_reviewing_another_result_is_not_the_entrants_own() {
        let events = vec![
            said("Fix the test", 100),
            chunk("I wait for the frame.", 150),
            turn_end(160),
            said("Review its change", 300),
            json!({ "type": "race_review", "at": 301, "of": "t2", "ofName": "Codex" }),
            chunk("It looks right.", 350),
            turn_end(360),
        ];
        let own = own_events(events.clone());
        assert_eq!(own.len(), 3);
        assert_eq!(timing(&own), (Some(100), Some(160)));
        assert_eq!(happened_since(&[], &own, "Claude", "/work").1.as_deref(), Some("I wait for the frame."));
        // What the user says after the review is about the entrant's own result again.
        let mut later = events;
        later.extend([said("Use a shorter wait", 500), chunk("Shorter now.", 550), turn_end(560)]);
        let own = own_events(later);
        assert_eq!(timing(&own), (Some(100), Some(560)));
        assert_eq!(happened_since(&[], &own, "Claude", "/work").1.as_deref(), Some("Shorter now."));
    }
}
