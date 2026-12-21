//! Automations: work that starts without the user.
//!
//! An automation is "when this happens, do that", for all projects or some:
//! - when a request is merged: clean up after the task;
//! - when a request is opened: run the task's checks;
//! - every day, or every weekday, at a time: start a task with an agent and a text;
//! - when a new issue has a label: start a task from that issue.
//!
//! Two are built in and can only be turned on and off; the rest are the
//! user's. Every run that starts an agent shows up as a normal task, so
//! nothing an automation does is hidden, and each run is written down with
//! what came of it. An automation never does what the user could not do by
//! hand, and the one that deletes things holds back when there is work that
//! would be lost.

use crate::gitops;
use crate::tasks::{Manager, now_ms};
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

/// What sets an automation off.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum When {
    /// A task's request was merged, here or on the host.
    Merged,
    /// A request was opened for a task.
    RequestOpened,
    /// Every day at this time of the user's clock, as "HH:MM".
    Daily { at: String },
    /// Monday to Friday at this time of the user's clock, as "HH:MM".
    Weekdays { at: String },
    /// A new open issue of a project carries this label.
    IssueLabeled { label: String },
}

/// What an automation does.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Then {
    /// Archive the task and delete its working copy and branch.
    CleanUp,
    /// Run the task's checks: "all" that are on, or the end-to-end ones.
    RunChecks { which: String },
    /// Start a task with this agent and this text.
    StartTask {
        #[serde(rename = "agentId")]
        agent_id: String,
        text: String,
    },
}

/// What came of one run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// It did what it is for.
    Done,
    /// It waited on purpose: files were not committed, or the processor was too busy.
    HeldBack,
    /// Some or all of it could not be done; the note says what.
    Failed,
}

/// One run of an automation, as it is written down.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub at: u64,
    pub outcome: Outcome,
    /// What came of it, in words.
    pub note: String,
    /// The tasks it started or acted on.
    #[serde(default)]
    pub tasks: Vec<String>,
    /// True when the user ran it with "Run now", not its time or an event.
    #[serde(default)]
    pub by_hand: bool,
}

impl Run {
    fn new(outcome: Outcome, note: impl Into<String>, tasks: Vec<String>) -> Self {
        Run { at: 0, outcome, note: note.into(), tasks, by_hand: false }
    }
}

/// How long every run is kept for, and how many of the newest are kept of any age, at most.
const RUNS_WEEK_MS: u64 = 7 * 24 * 60 * 60 * 1000;
const RUNS_KEPT_OLDER: usize = 10;
pub const RUNS_KEPT_MAX: usize = 200;

/// Keeps what the list of runs (newest first) can still tell: every run of the last seven days and
/// the ten newest of any age, never more than 200.
fn keep_runs(runs: &mut Vec<Run>, now: u64) {
    let week_ago = now.saturating_sub(RUNS_WEEK_MS);
    let mut index = 0;
    runs.retain(|run| {
        index += 1;
        index <= RUNS_KEPT_OLDER || run.at >= week_ago
    });
    runs.truncate(RUNS_KEPT_MAX);
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Automation {
    pub id: String,
    pub name: String,
    pub on: bool,
    pub when: When,
    pub then: Then,
    /// The projects it is for. Empty means all.
    #[serde(default)]
    pub projects: Vec<String>,
    #[serde(default)]
    pub built_in: bool,
    /// When it last ran, and what came of it.
    #[serde(default)]
    pub last_run: Option<u64>,
    #[serde(default)]
    pub last_note: Option<String>,
    /// How many times it ran on the day of `last_run` (the user's day).
    #[serde(default)]
    pub runs_that_day: u32,
    /// For "every day": the day it last ran on, counted in days since 1970 on the user's clock.
    #[serde(default)]
    pub ran_on_day: Option<i64>,
    /// For "new issue with a label": the issues it has already seen, so each starts one task.
    #[serde(default)]
    pub seen: Vec<String>,
    /// What it did, newest first: every run of the last seven days, and the ten newest of any age.
    #[serde(default)]
    pub runs: Vec<Run>,
}

const KEY: &str = "automations";
const CLOCK_KEY: &str = "automations.utcOffsetMinutes";
/// When the hosts were last asked for new issues, and how long to leave them alone after.
const ISSUES_KEY: &str = "automations.issuesLookedAt";
const ISSUES_EVERY_MS: u64 = 5 * 60 * 1000;

fn built_in() -> Vec<Automation> {
    let make = |id: &str, name: &str, when: When, then: Then| Automation {
        id: id.into(),
        name: name.into(),
        // Both are off until the user turns them on: the first deletes things, the second takes machine time.
        on: false,
        when,
        then,
        projects: vec![],
        built_in: true,
        last_run: None,
        last_note: None,
        runs_that_day: 0,
        ran_on_day: None,
        seen: vec![],
        runs: vec![],
    };
    vec![
        make("clean-up", "Archive the task and delete its working copy and branch", When::Merged, Then::CleanUp),
        make("e2e", "Start the end-to-end tests", When::RequestOpened, Then::RunChecks { which: "e2e".into() }),
    ]
}

/// "HH:MM" as minutes of the day.
fn minutes_of(at: &str) -> Option<i64> {
    let (hours, minutes) = at.split_once(':')?;
    let (hours, minutes) = (hours.trim().parse::<i64>().ok()?, minutes.trim().parse::<i64>().ok()?);
    ((0..24).contains(&hours) && (0..60).contains(&minutes)).then_some(hours * 60 + minutes)
}

/// Whether a day, counted in days since 1970, is Monday to Friday. The 1st of January 1970 was a Thursday.
fn is_weekday(day: i64) -> bool {
    (day + 3).rem_euclid(7) < 5
}

/// When an automation that goes by the clock runs next, in milliseconds since 1970: at its time on
/// the next day it runs on, or `now` when its time has passed today and it has not run yet (the
/// next look starts it). `None` for one that is off and for one that waits for something to happen.
pub fn next_run(one: &Automation, utc_offset_minutes: i64, now: u64) -> Option<u64> {
    let (at, weekdays) = match &one.when {
        When::Daily { at } => (at, false),
        When::Weekdays { at } => (at, true),
        _ => return None,
    };
    let due = minutes_of(at).filter(|_| one.on)?;
    let local = (now / 60_000) as i64 + utc_offset_minutes;
    let (minute, today) = (local.rem_euclid(24 * 60), local.div_euclid(24 * 60));
    for day in today..today + 8 {
        if (weekdays && !is_weekday(day)) || one.ran_on_day == Some(day) {
            continue;
        }
        if day == today && minute >= due {
            return Some(now);
        }
        return u64::try_from((day * 24 * 60 + due - utc_offset_minutes) * 60_000).ok();
    }
    None
}

impl Manager {
    /// Every automation: the built-in ones first, then the user's.
    pub fn automations(&self) -> Vec<Automation> {
        let stored: Vec<Automation> = self
            .store()
            .setting(KEY)
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        let mut all = built_in();
        for one in &mut all {
            if let Some(kept) = stored.iter().find(|kept| kept.id == one.id) {
                // A built-in one keeps what it does; only its switch, its projects and its record are the user's.
                let (when, then, name) = (one.when.clone(), one.then.clone(), one.name.clone());
                *one = Automation { when, then, name, built_in: true, ..kept.clone() };
            }
        }
        all.extend(stored.into_iter().filter(|one| !one.built_in));
        all
    }

    fn save_automations(&self, all: &[Automation]) -> Result<()> {
        self.store().set_setting(KEY, Some(&serde_json::to_string(all)?))?;
        self.broadcast("automations.changed", json!({}));
        Ok(())
    }

    /// Turns an automation on or off.
    pub fn automation_turn(&self, id: &str, on: bool) -> Result<()> {
        let mut all = self.automations();
        let Some(one) = all.iter_mut().find(|one| one.id == id) else { bail!("No such automation") };
        one.on = on;
        if on && matches!(one.when, When::IssueLabeled { .. }) {
            // Issues that are open already are not news: only ones that come from now on start a task.
            one.seen = vec!["*".into()];
        }
        self.save_automations(&all)
    }

    /// Adds an automation of the user's own, or changes one. Returns its id.
    pub fn automation_save(
        &self,
        id: Option<&str>,
        name: &str,
        when: When,
        then: Then,
        projects: Vec<String>,
    ) -> Result<String> {
        let name = name.trim();
        if name.is_empty() {
            bail!("Give the automation a name");
        }
        match &when {
            When::Daily { at } | When::Weekdays { at } if minutes_of(at).is_none() => {
                bail!("Give the time as hours and minutes, such as 03:00")
            }
            When::IssueLabeled { label } if label.trim().is_empty() => bail!("Give the label to look for"),
            _ => {}
        }
        if let Then::StartTask { agent_id, text } = &then {
            if text.trim().is_empty() {
                bail!("Say what the agent should do");
            }
            if self.registry().get(agent_id).is_none() {
                bail!("No such agent: {agent_id}");
            }
        }
        match (&when, &then) {
            (When::Daily { .. } | When::Weekdays { .. } | When::IssueLabeled { .. }, Then::StartTask { .. }) => {}
            (When::Merged, Then::CleanUp) | (When::RequestOpened | When::Merged, Then::RunChecks { .. }) => {}
            _ => bail!("These two do not go together: nothing here tells which task is meant"),
        }
        let known: HashSet<String> = self.store().projects()?.into_iter().map(|project| project.id).collect();
        if let Some(missing) = projects.iter().find(|id| !known.contains(*id)) {
            bail!("No such project: {missing}");
        }
        let mut all = self.automations();
        let id = match id {
            Some(id) => {
                let Some(one) = all.iter_mut().find(|one| one.id == id && !one.built_in) else {
                    bail!("Only an automation you made can be changed")
                };
                (one.name, one.when, one.then, one.projects) = (name.into(), when, then, projects);
                id.to_string()
            }
            None => {
                let id = format!("own-{}", uuid::Uuid::new_v4().simple().to_string().split_at(8).0);
                // Open issues at the time it is made are not news to it.
                let seen = if matches!(when, When::IssueLabeled { .. }) { vec!["*".into()] } else { vec![] };
                all.push(Automation {
                    id: id.clone(),
                    name: name.into(),
                    on: true,
                    when,
                    then,
                    projects,
                    built_in: false,
                    last_run: None,
                    last_note: None,
                    runs_that_day: 0,
                    ran_on_day: None,
                    seen,
                    runs: vec![],
                });
                id
            }
        };
        self.save_automations(&all)?;
        Ok(id)
    }

    pub fn automation_remove(&self, id: &str) -> Result<()> {
        let mut all = self.automations();
        let before = all.len();
        all.retain(|one| one.id != id || one.built_in);
        if all.len() == before {
            bail!("Only an automation you made can be removed. A built-in one can be turned off.");
        }
        self.save_automations(&all)
    }

    /// The user's clock, as minutes ahead of UTC. The interface tells it: the
    /// core cannot know where the user's day begins.
    pub fn set_clock(&self, utc_offset_minutes: i64) -> Result<()> {
        if !(-14 * 60..=14 * 60).contains(&utc_offset_minutes) {
            bail!("That is not an offset a clock can have");
        }
        self.store().set_setting(CLOCK_KEY, Some(&utc_offset_minutes.to_string()))
    }

    /// The user's clock, as minutes ahead of UTC; 0 until the interface has told it.
    pub(crate) fn utc_offset(&self) -> i64 {
        self.store().setting(CLOCK_KEY).ok().flatten().and_then(|text| text.parse::<i64>().ok()).unwrap_or(0)
    }

    /// The minute of the user's day and the user's day number, for a moment.
    fn clock(&self, at_ms: u64) -> (i64, i64) {
        let local_minutes = (at_ms / 60_000) as i64 + self.utc_offset();
        (local_minutes.rem_euclid(24 * 60), local_minutes.div_euclid(24 * 60))
    }

    /// Every automation as the interface shows it: with `nextRun`, when one that goes by the clock
    /// runs next (see [`next_run`]).
    pub fn automations_listed(&self, now: u64) -> Vec<serde_json::Value> {
        let offset = self.utc_offset();
        self.automations()
            .into_iter()
            .map(|one| {
                let next = next_run(&one, offset, now);
                let mut value = serde_json::to_value(&one).unwrap_or_default();
                value["nextRun"] = json!(next);
                value
            })
            .collect()
    }

    /// Writes down that an automation ran, with what came of it.
    fn note_run(&self, id: &str, mut run: Run, change: impl FnOnce(&mut Automation)) {
        let mut all = self.automations();
        let now = now_ms();
        let (_, today) = self.clock(now);
        if let Some(one) = all.iter_mut().find(|one| one.id == id) {
            let same_day = one.last_run.is_some_and(|at| self.clock(at).1 == today);
            one.runs_that_day = if same_day { one.runs_that_day + 1 } else { 1 };
            one.last_run = Some(now);
            one.last_note = Some(run.note.clone());
            run.at = now;
            one.runs.insert(0, run);
            keep_runs(&mut one.runs, now);
            change(one);
        }
        if let Err(error) = self.save_automations(&all) {
            tracing::debug!("Could not write down a run of {id}: {error:#}");
        }
    }

    fn is_for(one: &Automation, project_id: &str) -> bool {
        one.projects.is_empty() || one.projects.iter().any(|id| id == project_id)
    }

    /// Something happened to a task's request: the automations that wait for it run.
    /// Returns the tasks to clean up; the caller does that, because it also
    /// stops what the task runs.
    pub fn on_request_event(self: &Arc<Self>, task_id: &str, merged: bool) -> Vec<String> {
        let Ok(task) = self.store().task(task_id) else { return vec![] };
        let mut clean = Vec::new();
        for one in self.automations().into_iter().filter(|one| one.on && Self::is_for(one, &task.project_id)) {
            let fits = matches!((&one.when, merged), (When::Merged, true) | (When::RequestOpened, false));
            if !fits {
                continue;
            }
            match &one.then {
                Then::CleanUp => {
                    // Work that is nowhere else must not be deleted behind the user's back.
                    let root = Path::new(&task.cwd);
                    let dirty = gitops::changes(root).map(|files| files.len()).unwrap_or(0);
                    if dirty > 0 {
                        let note = format!("Held back for “{}”: {dirty} files are not committed", task.title);
                        self.note_run(&one.id, Run::new(Outcome::HeldBack, note, vec![task_id.into()]), |_| {});
                        self.emit(task_id, json!({ "type": "tracker", "text": format!("Not cleaned up by itself: {dirty} files are not committed"), "failed": true }));
                        continue;
                    }
                    let note = format!("Cleaned up “{}”", task.title);
                    self.note_run(&one.id, Run::new(Outcome::Done, note, vec![task_id.into()]), |_| {});
                    clean.push(task_id.to_string());
                }
                Then::RunChecks { which } => {
                    let only = (which == "e2e").then_some("e2e");
                    // Over the user's limit on the processor nothing new is started: the checks wait for the load to fall.
                    if self.load_defers_checks(task_id, only, &one.name) {
                        let note = format!("The checks of “{}” wait for the processor to be less busy", task.title);
                        self.note_run(&one.id, Run::new(Outcome::HeldBack, note, vec![task_id.into()]), |_| {});
                        continue;
                    }
                    let (outcome, note) = match self.checks_run(task_id, only) {
                        Ok(()) => (Outcome::Done, format!("Started the checks of “{}”", task.title)),
                        Err(error) => {
                            (Outcome::Failed, format!("Could not start the checks of “{}”: {error:#}", task.title))
                        }
                    };
                    self.note_run(&one.id, Run::new(outcome, note, vec![task_id.into()]), |_| {});
                }
                Then::StartTask { .. } => {}
            }
        }
        clean
    }

    /// Looked at now and then: starts what is due by the clock or by a new issue.
    /// `now_ms` is passed in so that tests can set the time.
    pub async fn automations_tick(self: &Arc<Self>, now: u64) {
        let (minute, day) = self.clock(now);
        // The hosts are asked for new issues now and then, not on every look.
        let polled = self.store().setting(ISSUES_KEY).ok().flatten().and_then(|text| text.parse::<u64>().ok());
        let look_at_issues = polled.is_none_or(|at| now.saturating_sub(at) >= ISSUES_EVERY_MS);
        let mut looked = false;
        for one in self.automations().into_iter().filter(|one| one.on) {
            let Then::StartTask { agent_id, text } = &one.then else { continue };
            let projects: Vec<_> = self
                .store()
                .projects()
                .unwrap_or_default()
                .into_iter()
                .filter(|project| Self::is_for(&one, &project.id))
                .collect();
            match &one.when {
                When::Daily { at } | When::Weekdays { at } => {
                    let Some(due) = minutes_of(at) else { continue };
                    // Once a day, at or after its time: a core that was off at 03:00 runs it when it is next on that day.
                    if minute < due || one.ran_on_day == Some(day) {
                        continue;
                    }
                    if matches!(one.when, When::Weekdays { .. }) && !is_weekday(day) {
                        continue;
                    }
                    // Over the user's limit on the processor it waits: it is due at the next look as well.
                    if self.load_holds_new(&one.name) {
                        continue;
                    }
                    let run = self.start_by_clock(agent_id, text, &projects, false).await;
                    self.note_run(&one.id, run, |one| one.ran_on_day = Some(day));
                }
                When::IssueLabeled { label } => {
                    // Not looked at while nothing new is started: an issue that is new now is new at the next look.
                    if !look_at_issues || self.load_holds_new(&one.name) {
                        continue;
                    }
                    looked = true;
                    let wanted = label.trim().to_lowercase();
                    let mut seen: HashSet<String> = one.seen.iter().cloned().collect();
                    // "*" marks an automation that has not looked yet: what is open now is not news.
                    let first_look = seen.remove("*");
                    let (mut started, mut tasks, mut failed) = (Vec::new(), Vec::new(), false);
                    for project in &projects {
                        let manager = self.clone();
                        let id = project.id.clone();
                        let Ok(Ok(listed)) = tokio::task::spawn_blocking(move || manager.project_issues(&id)).await
                        else {
                            continue;
                        };
                        for row in &listed.issues {
                            let issue = &row.issue;
                            let mark = format!("{}:{}", project.id, issue.key);
                            let labeled = issue.labels.iter().any(|one| one.to_lowercase() == wanted);
                            if !labeled || !seen.insert(mark) || first_look || row.task_id.is_some() {
                                continue;
                            }
                            match self.start_issue(&project.id, &issue.key, agent_id, None, &[]).await {
                                Ok(task) => {
                                    self.started_by_itself(&task.row.id);
                                    // What the automation is for goes after what the issue says.
                                    let _ = self.prompt_when_idle(&task.row.id, text.clone());
                                    started.push(format!("{} in {}", issue.key, project.name));
                                    tasks.push(task.row.id.clone());
                                }
                                Err(error) => {
                                    failed = true;
                                    started.push(format!("could not start {}: {error:#}", issue.key))
                                }
                            }
                        }
                    }
                    let seen: Vec<String> = seen.into_iter().collect();
                    if !started.is_empty() {
                        let outcome = if failed { Outcome::Failed } else { Outcome::Done };
                        let note = format!("Started a task for {}", started.join(", "));
                        self.note_run(&one.id, Run::new(outcome, note, tasks), |one| one.seen = seen);
                    } else if first_look || seen.len() != one.seen.len() {
                        let mut all = self.automations();
                        if let Some(kept) = all.iter_mut().find(|kept| kept.id == one.id) {
                            kept.seen = seen;
                        }
                        let _ = self.save_automations(&all);
                    }
                }
                _ => {}
            }
        }
        if looked {
            let _ = self.store().set_setting(ISSUES_KEY, Some(&now.to_string()));
        }
    }

    /// Starts the task of an automation that goes by the clock, in each project it is for, and says
    /// what came of it. One the user ran by hand starts tasks of the user's; one that ran by its time
    /// starts tasks that are held back first when the computer is too busy.
    async fn start_by_clock(
        self: &Arc<Self>,
        agent_id: &str,
        text: &str,
        projects: &[crate::store::Project],
        by_hand: bool,
    ) -> Run {
        let (mut started, mut tasks, mut failed) = (Vec::new(), Vec::new(), false);
        for project in projects {
            match self.create(&project.id, agent_id, text).await {
                Ok(task) => {
                    if !by_hand {
                        self.started_by_itself(&task.row.id);
                    }
                    started.push(format!("“{}” in {}", task.row.title, project.name));
                    tasks.push(task.row.id.clone());
                }
                Err(error) => {
                    failed = true;
                    started.push(format!("could not start in {}: {error:#}", project.name))
                }
            }
        }
        let mut run = if started.is_empty() {
            Run::new(Outcome::Failed, "No project to run in", tasks)
        } else {
            let outcome = if failed { Outcome::Failed } else { Outcome::Done };
            Run::new(outcome, format!("Started {}", started.join(", ")), tasks)
        };
        run.by_hand = by_hand;
        run
    }

    /// Runs an automation that goes by the clock now, because the user asked: its task starts at
    /// once in each project it is for, also when it is off. Its own time stays as it is: one that is
    /// due later today still runs then.
    pub async fn automation_run_now(self: &Arc<Self>, id: &str) -> Result<()> {
        let Some(one) = self.automations().into_iter().find(|one| one.id == id) else { bail!("No such automation") };
        let (When::Daily { .. } | When::Weekdays { .. }, Then::StartTask { agent_id, text }) = (&one.when, &one.then)
        else {
            bail!(
                "Only an automation that starts a task by the clock can be run now: the others wait for something to happen"
            )
        };
        let projects: Vec<_> =
            self.store().projects()?.into_iter().filter(|project| Self::is_for(&one, &project.id)).collect();
        let run = self.start_by_clock(agent_id, text, &projects, true).await;
        self.note_run(&one.id, run, |_| {});
        Ok(())
    }

    /// Finds the requests that were merged on the host, not from here, and lets
    /// the automations that wait for a merge run, once for each. Returns the
    /// tasks to clean up. Asks the hosts only when such an automation is on.
    pub fn merged_elsewhere(self: &Arc<Self>) -> Vec<String> {
        let waits = self.automations().into_iter().any(|one| one.on && one.when == When::Merged);
        if !waits {
            return vec![];
        }
        let mut clean = Vec::new();
        for task_id in self.merged_since_last_look() {
            let key = format!("task.{task_id}.mergeHandled");
            if self.store().setting(&key).ok().flatten().is_some() {
                continue;
            }
            let _ = self.store().set_setting(&key, Some("1"));
            clean.extend(self.on_request_event(&task_id, true));
        }
        clean
    }

    /// Notes that a task was started by an automation, not by the user: when the computer is too
    /// busy, such a task is held back before one the user started.
    fn started_by_itself(&self, task_id: &str) {
        let _ = self.store().set_setting(&crate::load::started_by_key(task_id), Some("automation"));
    }

    /// Sends a message to a task as soon as its agent has finished the turn it is in.
    fn prompt_when_idle(self: &Arc<Self>, task_id: &str, text: String) -> Result<()> {
        let (manager, id) = (self.clone(), task_id.to_string());
        tokio::spawn(async move {
            for _ in 0..600 {
                match manager.state_of(&id) {
                    crate::tasks::TaskState::Idle => {
                        // A task that is held back for the load begins no new turn until it is let go.
                        manager.load_gate(&id, || true).await;
                        let _ = manager.prompt(&id, text).await;
                        return;
                    }
                    crate::tasks::TaskState::Asleep => return,
                    _ => tokio::time::sleep(std::time::Duration::from_millis(500)).await,
                }
            }
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_time_of_day_is_read_as_minutes() {
        assert_eq!(minutes_of("03:00"), Some(180));
        assert_eq!(minutes_of(" 23:59 "), Some(23 * 60 + 59));
        assert_eq!(minutes_of("24:00"), None);
        assert_eq!(minutes_of("3"), None);
        assert_eq!(minutes_of("ab:cd"), None);
    }

    #[test]
    fn what_sets_it_off_and_what_it_does_are_stored_by_name() {
        let when: When = serde_json::from_value(json!({ "kind": "daily", "at": "03:00" })).unwrap();
        assert_eq!(when, When::Daily { at: "03:00".into() });
        let then = Then::StartTask { agent_id: "claude".into(), text: "Update the dependencies".into() };
        assert_eq!(
            serde_json::to_value(&then).unwrap(),
            json!({ "kind": "startTask", "agentId": "claude", "text": "Update the dependencies" })
        );
        assert_eq!(serde_json::to_value(When::IssueLabeled { label: "bug".into() }).unwrap()["kind"], "issueLabeled");
        assert_eq!(
            serde_json::to_value(When::Weekdays { at: "09:00".into() }).unwrap(),
            json!({ "kind": "weekdays", "at": "09:00" })
        );
        let run = Run { at: 5, outcome: Outcome::HeldBack, note: "n".into(), tasks: vec!["t".into()], by_hand: true };
        assert_eq!(
            serde_json::to_value(&run).unwrap(),
            json!({ "at": 5, "outcome": "heldBack", "note": "n", "tasks": ["t"], "byHand": true })
        );
        // What was written down before runs were kept still reads.
        let old: Automation = serde_json::from_value(json!({
            "id": "own-1", "name": "n", "on": true, "when": { "kind": "merged" }, "then": { "kind": "cleanUp" }
        }))
        .unwrap();
        assert!(old.runs.is_empty());
    }

    const MINUTE: u64 = 60 * 1000;
    const DAY: u64 = 24 * 60 * MINUTE;
    /// Midnight UTC of the 18th of December 2026, a Friday: day 20805 since 1970.
    const FRIDAY: u64 = 20_805 * DAY;

    fn clocked(when: When, on: bool, ran_on_day: Option<i64>) -> Automation {
        let mut one = built_in().remove(0);
        (one.when, one.on, one.ran_on_day, one.built_in) = (when, on, ran_on_day, false);
        one
    }

    #[test]
    fn monday_to_friday_are_counted_from_a_thursday() {
        let days: Vec<bool> = (0..7).map(is_weekday).collect();
        // 1970 began on a Thursday: Thursday, Friday, then the weekend, then Monday to Wednesday.
        assert_eq!(days, [true, true, false, false, true, true, true]);
        assert!(is_weekday(20_805), "18.12.2026 is a Friday");
        assert!(!is_weekday(20_806) && !is_weekday(20_807));
        assert!(is_weekday(-3), "29.12.1969 was a Monday");
    }

    #[test]
    fn the_next_run_is_its_time_on_the_next_day_it_runs_on() {
        let daily = |ran| clocked(When::Daily { at: "03:00".into() }, true, ran);
        let today = (FRIDAY / DAY) as i64;
        // Before its time: today at its time. After it, not run yet: now, the next look starts it.
        assert_eq!(next_run(&daily(None), 0, FRIDAY + 120 * MINUTE), Some(FRIDAY + 180 * MINUTE));
        assert_eq!(next_run(&daily(None), 0, FRIDAY + 300 * MINUTE), Some(FRIDAY + 300 * MINUTE));
        // Run today: tomorrow, a Saturday, at its time.
        assert_eq!(next_run(&daily(Some(today)), 0, FRIDAY + 300 * MINUTE), Some(FRIDAY + DAY + 180 * MINUTE));
        // On a clock two hours ahead of UTC, 03:00 is 01:00 UTC.
        assert_eq!(next_run(&daily(None), 120, FRIDAY), Some(FRIDAY + 60 * MINUTE));

        let weekdays = |ran| clocked(When::Weekdays { at: "09:30".into() }, true, ran);
        // Friday, run: Monday. Saturday and Sunday: Monday.
        assert_eq!(next_run(&weekdays(Some(today)), 0, FRIDAY + 600 * MINUTE), Some(FRIDAY + 3 * DAY + 570 * MINUTE));
        assert_eq!(next_run(&weekdays(None), 0, FRIDAY + DAY + 600 * MINUTE), Some(FRIDAY + 3 * DAY + 570 * MINUTE));
        assert_eq!(next_run(&weekdays(None), 0, FRIDAY + 2 * DAY), Some(FRIDAY + 3 * DAY + 570 * MINUTE));

        // Off, or waiting for something to happen: no time.
        assert_eq!(next_run(&clocked(When::Daily { at: "03:00".into() }, false, None), 0, FRIDAY), None);
        assert_eq!(next_run(&clocked(When::Merged, true, None), 0, FRIDAY), None);
        assert_eq!(next_run(&clocked(When::IssueLabeled { label: "bug".into() }, true, None), 0, FRIDAY), None);
    }

    #[test]
    fn the_runs_of_the_last_week_are_kept_and_ten_older_ones() {
        let run = |at| Run { at, ..Run::new(Outcome::Done, "", vec![]) };
        let now = FRIDAY;
        // Five of this week, then twenty-five older ones, newest first.
        let mut runs: Vec<Run> =
            (0..5).map(|n| run(now - n * DAY)).chain((0..25).map(|n| run(now - 8 * DAY - n * DAY))).collect();
        keep_runs(&mut runs, now);
        assert_eq!(runs.len(), 10);
        assert_eq!(runs[9].at, now - 12 * DAY);
        // A busy week is kept whole, up to two hundred runs.
        let mut busy: Vec<Run> = (0..250).map(|n| run(now - n * MINUTE)).collect();
        keep_runs(&mut busy, now);
        assert_eq!(busy.len(), RUNS_KEPT_MAX);
        assert_eq!(busy[0].at, now);
    }
}
