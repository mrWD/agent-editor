//! A limit on the processor: the editor keeps the computer under it, one task at a time.
//!
//! Several tasks at work are several agents, and each starts things of its
//! own: tests, builds, local servers. The agent itself mostly waits for its
//! model and takes next to nothing; what it started is what fills the
//! machine. The user sets a limit in Settings, as a percentage of all
//! processors together, and the editor does three things with it:
//!
//! - it measures (`measure`): how busy the whole machine is, and how much of
//!   that the processes of each task take. Everything else on the computer is
//!   one number, "everything else". The load is the average over a window, so
//!   a short burst is no reason to act;
//! - it decides (`ladder`): over the limit for a while, it takes one step and
//!   waits to see what the step did. First nothing new is started by the
//!   editor itself. Then, for one task at a time: its agent is asked to
//!   lighten the load, its busy commands are slowed down (`slow`) and the
//!   containers of its services get less of the processor (`containers`), its
//!   next turn is held. When the load falls the tasks are let go one by one, the
//!   last one held first;
//! - it says so: every step is a line in the task's conversation, with the
//!   numbers, and the header of the editor shows the load, the limit and who
//!   is held and why. A task that is held can be let go by hand.
//!
//! The limit is for the whole machine, because that is what the user feels.
//! The editor can act only on what it started.

pub mod containers;
pub mod ladder;
pub mod measure;
pub mod slow;

use crate::tasks::{Manager, TaskState};
use anyhow::{Result, bail};
use ladder::{Doing, Held, Ladder, Pace, Seen, Step, Why};
use measure::{Measured, Probe, Root, TaskUse};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Where the limit is kept: a number of percent, or nothing for "no limit".
const SETTING: &str = "cpuLimit";
/// How often the load is looked at, in milliseconds. `AE_LOAD_EVERY_MS` shortens it for tests.
const EVERY_MS: u64 = 3000;
/// Where the limit on memory is kept: percent of the memory there is, or nothing for "no limit".
const MEMORY_SETTING: &str = "memoryLimit";
/// "on" when the limit on the processor is lower while the computer runs on its battery.
const BATTERY_SETTING: &str = "cpuLimitOnBattery";
/// By how many points it is lower then.
const LOWER_ON_BATTERY: u8 = 20;
/// The lowest limit that can be set: under it the editor would hold everything all the time.
const LOWEST: u64 = 10;
/// Docker is asked about the containers every this many looks: it takes a second or two to answer.
const CONTAINERS_EVERY: u64 = 3;
/// How much memory Docker has is asked again after this long, in milliseconds.
const MEMORY_ASKED_EVERY_MS: u64 = 10 * 60 * 1000;
/// A container is worth holding back when it takes at least this much of one processor.
const BUSY_CONTAINER: f64 = 0.05;
/// Where the containers the editor has limited are written down, each with what it was allowed
/// before: a container outlives the editor, and must not stay limited because the editor went away.
const LIMITED: &str = "load.limited";

/// Something that says what the load is, in place of the system. Tests give one: they must not
/// heat the machine they run on to see what the editor does about a hot machine.
pub type StandIn = Arc<dyn Fn(&HashMap<String, Vec<Root>>) -> Option<Measured> + Send + Sync>;

/// What Docker last said about the containers of the tasks' services.
#[derive(Default)]
struct Listed {
    /// When it was asked.
    at: Option<u64>,
    by_task: HashMap<String, Vec<containers::Running>>,
    /// The memory Docker has for all its containers and what they hold of it. Asked only while
    /// memory has a limit and a task has containers.
    pool: Option<measure::Memory>,
    /// How much memory Docker has, and when it said so.
    there_is: Option<(u64, u64)>,
}

/// What a limit is on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Of {
    /// All processors of the computer together.
    Processor,
    /// The memory of the computer.
    Memory,
    /// The memory Docker has for its containers, where it keeps a virtual machine of a set size.
    DockerMemory,
}

impl Of {
    /// The name the interface knows it by.
    fn key(self) -> &'static str {
        match self {
            Of::Processor => "processor",
            Of::Memory => "memory",
            Of::DockerMemory => "docker",
        }
    }

    /// What it is called in a sentence.
    fn subject(self) -> &'static str {
        match self {
            Of::Processor => "the processor",
            Of::Memory => "the memory of this computer",
            Of::DockerMemory => "the memory Docker has for its containers",
        }
    }

    /// "took 35% of the machine", "held 35% of it": what a task did with its share.
    fn took(self, share: &str) -> String {
        match self {
            Of::Processor => format!("took {share} of the machine"),
            Of::Memory | Of::DockerMemory => format!("held {share} of it"),
        }
    }
}

/// What the ladder goes by at a moment: of everything that has a limit, what is furthest over it.
struct Driving {
    of: Of,
    /// How much of it is taken, in percent, averaged over the window.
    busy: f64,
    limit: u8,
    /// What each task takes of it, in percent.
    shares: HashMap<String, f64>,
}

/// What the editor knows about the load and what it is doing about it.
pub struct Load {
    every_ms: AtomicU64,
    probe: Mutex<Probe>,
    stand_in: Mutex<Option<StandIn>>,
    /// The looks of the last window, each with when it was taken.
    looks: Mutex<VecDeque<(u64, Measured)>>,
    ladder: Mutex<Ladder>,
    /// The task each connected window shows.
    shown: Mutex<HashMap<u64, String>>,
    /// The tasks whose agent is to be asked as soon as its turn is over.
    to_tell: Mutex<HashSet<String>>,
    /// The processes the editor has slowed down, by task.
    slowed: Mutex<HashMap<String, HashSet<u32>>>,
    /// When Docker was last asked about the containers of the tasks' services, and what it said, by task.
    containers: Mutex<Listed>,
    /// The containers the editor has limited, by task, each with what it was allowed before.
    limited: Mutex<HashMap<String, Vec<(String, containers::Before)>>>,
    /// What each task that is held back is held back for: the processor, or memory.
    held_of: Mutex<HashMap<String, Of>>,
    /// True while the entrants of races that waited are being started, so they are started once.
    races_starting: std::sync::atomic::AtomicBool,
    /// Checks an automation wanted to start while nothing new was started: (task, which).
    checks: Mutex<Vec<(String, Option<String>)>>,
    /// What else waits for the load to fall, by name: automations.
    waiting: Mutex<BTreeSet<String>>,
    /// What the interface was last told, so it is told only what is new.
    said: Mutex<Value>,
}

impl Default for Load {
    fn default() -> Self {
        let every = std::env::var("AE_LOAD_EVERY_MS").ok().and_then(|text| text.parse::<u64>().ok());
        Self {
            every_ms: AtomicU64::new(every.unwrap_or(EVERY_MS).max(20)),
            probe: Default::default(),
            stand_in: Mutex::new(std::env::var("AE_LOAD_STAND_IN").ok().map(|file| from_file(file.into()))),
            looks: Default::default(),
            ladder: Default::default(),
            shown: Default::default(),
            to_tell: Default::default(),
            slowed: Default::default(),
            containers: Default::default(),
            limited: Default::default(),
            held_of: Default::default(),
            races_starting: Default::default(),
            checks: Default::default(),
            waiting: Default::default(),
            said: Mutex::new(Value::Null),
        }
    }
}

/// A stand-in that reads the load from a file each time it is asked: `{ "busy": 85, "tasks":
/// { "<task id>": 40 }, "memory": { "used": 60, "tasks": { "<task id>": 20 } }, "battery": true }`,
/// all in percent; the parts about memory and the battery may be left out. For the tests that drive a whole core from outside.
fn from_file(file: std::path::PathBuf) -> StandIn {
    /// The computer of these tests has 16 GB.
    const TOTAL: u64 = 16 << 30;
    Arc::new(move |roots| {
        let said: Value = serde_json::from_str(&std::fs::read_to_string(&file).ok()?).ok()?;
        let of = |part: &Value| -> HashMap<String, f64> {
            let tasks = part.get("tasks").and_then(Value::as_object);
            tasks.into_iter().flatten().filter_map(|(id, share)| Some((id.clone(), share.as_f64()? / 100.0))).collect()
        };
        let held = of(&said["memory"]);
        let mut tasks: HashMap<String, TaskUse> = HashMap::new();
        for (task_id, share) in of(&said) {
            let commands: Vec<u32> =
                roots.get(&task_id).into_iter().flatten().filter(|root| !root.agent).map(|root| root.pid).collect();
            let used = tasks.entry(task_id).or_default();
            used.share = share;
            used.parts = vec![("what it runs".into(), share)];
            used.hot = commands.clone();
            used.all = commands;
        }
        for (task_id, share) in held {
            let used = tasks.entry(task_id).or_default();
            used.memory = (share * TOTAL as f64) as u64;
            used.memory_parts = vec![("what it runs".into(), used.memory)];
        }
        let memory = said["memory"]["used"]
            .as_f64()
            .map(|used| measure::Memory { used: (used / 100.0 * TOTAL as f64) as u64, total: TOTAL });
        let on_battery = said.get("battery").and_then(Value::as_bool);
        Some(Measured { busy: said.get("busy")?.as_f64()? / 100.0, tasks, memory, docker: None, on_battery })
    })
}

/// A share of the machine as the user reads it.
fn percent(value: f64) -> String {
    format!("{}%", value.round().clamp(0.0, 100.0) as u64)
}

/// An amount of memory as the user reads it.
fn size(bytes: u64) -> String {
    let megabytes = bytes as f64 / (1u64 << 20) as f64;
    if megabytes >= 1000.0 { format!("{:.1} GB", megabytes / 1024.0) } else { format!("{megabytes:.0} MB") }
}

/// A length of time as the user reads it.
fn span(ms: u64) -> String {
    let seconds = ms.div_ceil(1000);
    if seconds < 120 { format!("{seconds} s") } else { format!("{} min", (seconds + 30) / 60) }
}

/// What a round knows when it carries out a step.
struct Now {
    at: u64,
    /// The load in percent, averaged over the window.
    busy: f64,
    limit: Option<u8>,
    /// What each task takes, in percent, averaged over the window.
    shares: HashMap<String, f64>,
    /// What all of that is of.
    of: Of,
}

impl Manager {
    // ----- the setting -----

    fn limit_kept(&self, key: &str) -> Option<u8> {
        let kept = self.store().setting(key).ok().flatten()?;
        kept.parse::<u8>().ok().filter(|limit| (LOWEST..=100).contains(&u64::from(*limit)))
    }

    fn keep_limit(&self, key: &str, limit: Option<u64>) -> Result<()> {
        if let Some(why) = measure::unavailable().filter(|_| limit.is_some()) {
            bail!("{why}");
        }
        if let Some(limit) = limit.filter(|limit| !(LOWEST..=100).contains(limit)) {
            bail!("A limit is between {LOWEST} and 100 percent, and {limit} is not.");
        }
        self.store().set_setting(key, limit.map(|limit| limit.to_string()).as_deref())?;
        self.load_say(crate::tasks::now_ms());
        Ok(())
    }

    /// The limit the user set: percent of all processors together. `None` for no limit.
    pub fn cpu_limit(&self) -> Option<u8> {
        self.limit_kept(SETTING)
    }

    /// Sets the limit, or takes it away. Whatever is held is let go at the next look.
    pub fn set_cpu_limit(&self, limit: Option<u64>) -> Result<()> {
        self.keep_limit(SETTING, limit)
    }

    /// The limit the user set on memory: percent of the memory there is, of the computer and of
    /// Docker each. `None` for no limit.
    pub fn memory_limit(&self) -> Option<u8> {
        self.limit_kept(MEMORY_SETTING)
    }

    pub fn set_memory_limit(&self, limit: Option<u64>) -> Result<()> {
        self.keep_limit(MEMORY_SETTING, limit)
    }

    /// The limit on memory as Settings shows it.
    pub(crate) fn memory_limit_as_set(&self) -> Value {
        json!({
            "limit": self.memory_limit(),
            "available": measure::unavailable().is_none(),
            "note": measure::unavailable(),
            "lowest": LOWEST
        })
    }

    /// Whether the limit on the processor is lower while the computer runs on its battery.
    pub fn battery_lowers(&self) -> bool {
        self.store().setting(BATTERY_SETTING).ok().flatten().as_deref() == Some("on")
    }

    pub fn set_battery_lowers(&self, on: bool) -> Result<()> {
        self.store().set_setting(BATTERY_SETTING, on.then_some("on"))?;
        self.load_say(crate::tasks::now_ms());
        Ok(())
    }

    /// Whether the computer ran on its battery at the last look. `None` when that is not known.
    fn load_on_battery(&self) -> Option<bool> {
        self.load.looks.lock().unwrap().back().and_then(|(_, look)| look.on_battery)
    }

    /// The limit on the processor as it counts right now: the one the user set, and lower by a
    /// fixed number of points while the computer runs on its battery, when the user wants that.
    /// A limit of 100 limits nothing, on the battery or off it.
    fn load_processor_limit(&self) -> Option<u8> {
        let set = self.cpu_limit()?;
        let lowered = set < 100 && self.battery_lowers() && self.load_on_battery() == Some(true);
        Some(if lowered { set.saturating_sub(LOWER_ON_BATTERY).max(LOWEST as u8) } else { set })
    }

    /// Marks a task as one that matters, or takes the mark away: when the computer is too busy,
    /// its turn to be held back comes after every task without the mark.
    pub fn load_set_important(&self, task_id: &str, on: bool) -> Result<()> {
        self.store().task(task_id)?;
        self.store().set_setting(&important_key(task_id), on.then_some("on"))?;
        self.load_say(crate::tasks::now_ms());
        Ok(())
    }

    fn load_important(&self, task_id: &str) -> bool {
        self.store().setting(&important_key(task_id)).ok().flatten().is_some()
    }

    /// The limit as Settings shows it: what it is, whether this system can be measured (`note`
    /// says why not), and whether it can slow a process down.
    pub(crate) fn cpu_limit_as_set(&self) -> Value {
        json!({
            "onBattery": self.battery_lowers(),
            "lowerBy": LOWER_ON_BATTERY,
            "limit": self.cpu_limit(),
            "available": measure::unavailable().is_none(),
            "note": measure::unavailable(),
            "canSlow": slow::available(),
            "window": self.load_pace().window / 1000,
            "lowest": LOWEST
        })
    }

    // ----- for tests -----

    /// Asks `stand_in` what the load is, in place of the system.
    pub fn load_measured_by(&self, stand_in: StandIn) {
        *self.load.stand_in.lock().unwrap() = Some(stand_in);
    }

    /// Sets how often the load is looked at; every other length of time follows from it.
    pub fn load_looked_at_every(&self, ms: u64) {
        self.load.every_ms.store(ms.max(1), Ordering::SeqCst);
    }

    // ----- looking -----

    pub fn load_every(&self) -> Duration {
        Duration::from_millis(self.load.every_ms.load(Ordering::SeqCst))
    }

    fn load_pace(&self) -> Pace {
        Pace::of(self.load.every_ms.load(Ordering::SeqCst))
    }

    /// Takes note of the task a window shows, or that it shows none.
    pub fn window_shows(&self, window: u64, task_id: Option<&str>) {
        let mut shown = self.load.shown.lock().unwrap();
        match task_id {
            Some(task_id) => shown.insert(window, task_id.to_string()),
            None => shown.remove(&window),
        };
    }

    /// What the editor started for each open task: the agent, the terminals, the checks.
    fn load_roots(&self, tasks: &[crate::store::TaskRow]) -> HashMap<String, Vec<Root>> {
        let terminals = self.lent_terminals();
        let mut roots = HashMap::new();
        for task in tasks {
            let mut found = Vec::new();
            if let Some(pid) = self.agent_pid(&task.id) {
                found.push(Root { name: "the agent and its commands".into(), pid, agent: true });
            }
            // The agents of the chats beside the task's own conversation work for the task too.
            for pid in self.chat_pids(&task.id) {
                found.push(Root { name: "the agent of another chat and its commands".into(), pid, agent: true });
            }
            for term in terminals.iter().flat_map(|terminals| terminals.list(&task.id)) {
                let Some(pid) = terminals.as_ref().and_then(|terminals| terminals.pid(term.term_id)) else { continue };
                let agent = term.purpose == crate::terminals::AGENT;
                let name = match term.purpose.strip_prefix("run:") {
                    Some(service) => service.to_string(),
                    None if agent => "the agent and its commands".to_string(),
                    None => term.title.clone(),
                };
                found.push(Root { name, pid, agent });
            }
            for (check, pid) in self.checks.running(&task.id) {
                found.push(Root { name: format!("the check “{check}”"), pid, agent: false });
            }
            if let Some(pid) = self.tests.running(&task.id) {
                found.push(Root { name: "the tests".into(), pid, agent: false });
            }
            if !found.is_empty() {
                roots.insert(task.id.clone(), found);
            }
        }
        roots
    }

    /// The compose project the Run tab started for a task, as it was written down at that start.
    /// A task whose services were never started here has none, and no container is its own.
    fn load_compose_project(&self, task_id: &str) -> Option<String> {
        let noted = std::fs::read_to_string(self.data_dir().join("run").join(task_id).join("project")).ok()?;
        Some(noted.trim().to_string()).filter(|name| !name.is_empty())
    }

    /// Asks Docker what the containers of the open tasks take, every few looks. With no task
    /// that has services of its own Docker is not asked at all.
    fn load_containers(&self, task_ids: &[String], at: u64) {
        let every = CONTAINERS_EVERY * self.load.every_ms.load(Ordering::SeqCst);
        if self.load.containers.lock().unwrap().at.is_some_and(|last| at.saturating_sub(last) < every) {
            return;
        }
        let projects: Vec<(String, String)> = task_ids
            .iter()
            .filter_map(|task_id| Some((task_id.clone(), self.load_compose_project(task_id)?)))
            .collect();
        let names: Vec<String> = projects.iter().map(|(_, project)| project.clone()).collect();
        let mut by_task: HashMap<String, Vec<containers::Running>> = HashMap::new();
        let docker = self.docker_path();
        // How full Docker's own memory is matters only while memory has a limit, and only where
        // a task has something in it: then one answer of Docker's says both.
        let whole = self.memory_limit().is_some();
        let (found, held) = containers::running(&docker, &names, whole);
        for one in found {
            if let Some((task_id, _)) = projects.iter().find(|(_, project)| *project == one.project) {
                by_task.entry(task_id.clone()).or_default().push(one);
            }
        }
        // How much memory Docker has does not change while it runs: asked once, and again after a while.
        let known = self.load.containers.lock().unwrap().there_is;
        let there_is = match (held, known) {
            (None, _) => known,
            (Some(_), Some((total, asked))) if at.saturating_sub(asked) < MEMORY_ASKED_EVERY_MS => Some((total, asked)),
            (Some(_), _) => containers::memory_there_is(&docker).map(|total| (total, at)),
        };
        let pool = held.zip(there_is).map(|(used, (total, _))| measure::Memory { used, total });
        *self.load.containers.lock().unwrap() = Listed { at: Some(at), by_task, pool, there_is };
    }

    /// The containers of a task that are busy enough to be worth holding back.
    fn load_busy_containers(&self, task_id: &str) -> Vec<containers::Running> {
        let known = self.load.containers.lock().unwrap();
        known.by_task.get(task_id).into_iter().flatten().filter(|one| one.cores >= BUSY_CONTAINER).cloned().collect()
    }

    /// Adds what the containers of each task take to a look at the machine. Their work is done
    /// inside Docker, where the look at the task's own processes does not reach.
    fn load_add_containers(&self, look: &mut Measured) {
        let processors = measure::processors();
        let known = self.load.containers.lock().unwrap();
        // Docker's memory is a pool of its own where it is not the computer's: a virtual machine
        // of a set size. Where containers run on the computer itself, their memory is the computer's.
        let apart = known.pool.filter(|pool| {
            look.memory.is_none_or(|computer| pool.total.abs_diff(computer.total) > computer.total / 10)
        });
        look.docker = apart;
        for (task_id, running) in known.by_task.iter() {
            let used = look.tasks.entry(task_id.clone()).or_default();
            for one in running {
                let share = (one.cores / processors).min(1.0);
                used.share = (used.share + share).min(1.0);
                let name = format!("the container “{}”", one.service);
                used.parts.push((name.clone(), share));
                let held = one.memory.unwrap_or(0);
                if apart.is_some() {
                    used.docker_memory += held;
                } else {
                    used.memory += held;
                }
                used.memory_parts.push((name, held));
            }
        }
    }

    /// Writes down which containers are limited and what each had, or that none is.
    fn load_note_limited(&self) {
        let limited = self.load.limited.lock().unwrap();
        let all: Vec<Value> = limited
            .iter()
            .flat_map(|(task_id, list)| {
                list.iter().map(move |(id, had)| json!({ "taskId": task_id, "id": id, "had": had }))
            })
            .collect();
        let text = (!all.is_empty()).then(|| Value::Array(all).to_string());
        if let Err(error) = self.store().set_setting(LIMITED, text.as_deref()) {
            tracing::warn!("Could not write down which containers are limited: {error:#}");
        }
    }

    /// Gives back what they had to the containers a run of the editor that ended without warning
    /// left limited. Called once at start.
    pub(crate) fn load_restore_left_over(&self) {
        let Some(noted) = self.store().setting(LIMITED).ok().flatten() else { return };
        let docker = self.docker_path();
        for one in serde_json::from_str::<Vec<Value>>(&noted).unwrap_or_default() {
            let had = serde_json::from_value::<containers::Before>(one["had"].clone());
            if let (Some(id), Ok(had)) = (one["id"].as_str(), had) {
                // One that is gone needs nothing; Docker says so, and that is fine.
                containers::restore(&docker, id, &had);
            }
        }
        let _ = self.store().set_setting(LIMITED, None);
    }

    /// One look at the machine, by the stand-in when there is one.
    fn load_look(&self, roots: &HashMap<String, Vec<Root>>) -> Option<Measured> {
        let stand_in = self.load.stand_in.lock().unwrap().clone();
        match stand_in {
            Some(stand_in) => stand_in(roots),
            None => self.load.probe.lock().unwrap().look(roots),
        }
    }

    /// The load and each task's share, in percent, averaged over the looks of the window.
    fn load_average(&self) -> Option<(f64, HashMap<String, f64>)> {
        let looks = self.load.looks.lock().unwrap();
        if looks.is_empty() {
            return None;
        }
        let count = looks.len() as f64;
        let busy = looks.iter().map(|(_, look)| look.busy).sum::<f64>() / count * 100.0;
        let mut shares: HashMap<String, f64> = HashMap::new();
        for (_, look) in looks.iter() {
            for (task_id, used) in &look.tasks {
                *shares.entry(task_id.clone()).or_default() += used.share / count * 100.0;
            }
        }
        Some((busy, shares))
    }

    /// How full memory is and what each task holds of it, in percent, averaged over the looks of
    /// the window: of the computer, and of Docker where that is a pool of its own.
    fn load_memory(&self) -> Vec<(Of, f64, HashMap<String, f64>)> {
        let looks = self.load.looks.lock().unwrap();
        let mut pools = Vec::new();
        for of in [Of::Memory, Of::DockerMemory] {
            let pool = |look: &Measured| if of == Of::Memory { look.memory } else { look.docker };
            let with: Vec<(&Measured, measure::Memory)> = looks
                .iter()
                .filter_map(|(_, look)| Some((look, pool(look).filter(|memory| memory.total > 0)?)))
                .collect();
            if with.is_empty() {
                continue;
            }
            let count = with.len() as f64;
            let taken = with.iter().map(|(_, memory)| memory.used as f64 / memory.total as f64).sum::<f64>() / count;
            let mut shares: HashMap<String, f64> = HashMap::new();
            for (look, memory) in &with {
                for (task_id, used) in &look.tasks {
                    let held = if of == Of::Memory { used.memory } else { used.docker_memory };
                    if held > 0 {
                        *shares.entry(task_id.clone()).or_default() +=
                            held as f64 / memory.total as f64 / count * 100.0;
                    }
                }
            }
            pools.push((of, (taken * 100.0).min(100.0), shares));
        }
        pools
    }

    /// What the ladder goes by right now: of everything that has a limit under 100, what is
    /// furthest over its limit, or nearest to it. `None` when nothing is limited or measured.
    fn load_driving(&self) -> Option<Driving> {
        let mut all = Vec::new();
        if let (Some(limit), Some((busy, shares))) = (self.load_processor_limit(), self.load_average()) {
            all.push(Driving { of: Of::Processor, busy, limit, shares });
        }
        if let Some(limit) = self.memory_limit() {
            all.extend(self.load_memory().into_iter().map(|(of, busy, shares)| Driving { of, busy, limit, shares }));
        }
        // A limit of 100 limits nothing.
        all.retain(|one| one.limit < 100);
        all.into_iter().max_by(|a, b| (a.busy - f64::from(a.limit)).total_cmp(&(b.busy - f64::from(b.limit))))
    }

    /// What a task had running at the last look.
    fn load_last(&self, task_id: &str) -> TaskUse {
        let looks = self.load.looks.lock().unwrap();
        looks.back().and_then(|(_, look)| look.tasks.get(task_id).cloned()).unwrap_or_default()
    }

    /// The tasks as the ladder sees them.
    fn load_seen(&self, tasks: &[crate::store::TaskRow], shares: &HashMap<String, f64>, of: Of) -> Vec<Seen> {
        let on_screen: HashSet<String> = self.load.shown.lock().unwrap().values().cloned().collect();
        tasks
            .iter()
            .map(|task| {
                let team = self.team(&task.id).is_some_and(|team| team.running);
                let by_itself = self.store().setting(&started_by_key(&task.id)).ok().flatten().is_some();
                Seen {
                    id: task.id.clone(),
                    share: shares.get(&task.id).copied().unwrap_or(0.0),
                    doing: match self.state_of(&task.id) {
                        TaskState::Running => Doing::Working,
                        TaskState::Idle => Doing::Idle,
                        TaskState::WaitingPermission => Doing::Asks,
                        TaskState::Asleep => Doing::Asleep,
                    },
                    on_screen: on_screen.contains(&task.id),
                    background: by_itself || self.race_ref(&task.id).is_some(),
                    important: self.load_important(&task.id),
                    // A team writes to its agents itself; a note of the editor's in between would cross it.
                    can_be_told: !team && self.agent_can_be_told(&task.id),
                    // Commands, where this system can slow a process and put it back; containers anywhere.
                    // Slowing frees no memory, so for memory there is no such step.
                    can_be_slowed: of == Of::Processor
                        && ((slow::available() && !self.load_last(&task.id).hot.is_empty())
                            || !self.load_busy_containers(&task.id).is_empty()),
                    has_next_turn: team,
                }
            })
            .collect()
    }

    /// Looks at the load now and does what there is to do about it.
    pub async fn load_round(self: &Arc<Self>) {
        self.load_round_at(crate::tasks::now_ms()).await;
    }

    /// The same at a moment that is given. Tests pass their own clock.
    pub async fn load_round_at(self: &Arc<Self>, at: u64) {
        let pace = self.load_pace();
        // The entrants of races that waited for the load to fall start as soon as nothing is held
        // back any more: after an overload, and after a restart of the editor in the middle of
        // one. They start by themselves: an agent may take a while, and the looks must go on.
        if !self.load_holds_starts() && self.races_wait() && !self.load.races_starting.swap(true, Ordering::SeqCst) {
            let manager = self.clone();
            tokio::spawn(async move {
                manager.race_start_waiting().await;
                manager.load.races_starting.store(false, Ordering::SeqCst);
            });
        }
        let nothing = |at: u64| Now { at, busy: 0.0, limit: None, shares: HashMap::new(), of: Of::Processor };
        if self.cpu_limit().is_none() && self.memory_limit().is_none() {
            // No limit: nothing is measured, and whatever was held is let go.
            let steps = self.load.ladder.lock().unwrap().round(at, 0.0, None, &[], &pace);
            for step in steps {
                self.load_carry_out(step, &nothing(at)).await;
            }
            self.load.looks.lock().unwrap().clear();
            *self.load.probe.lock().unwrap() = Probe::default();
            self.load.to_tell.lock().unwrap().clear();
            self.load_say(at);
            return;
        }
        let tasks = self.store().tasks().unwrap_or_default();
        let roots = self.load_roots(&tasks);
        let manager = self.clone();
        let ids: Vec<String> = tasks.iter().map(|task| task.id.clone()).collect();
        let looked = tokio::task::spawn_blocking(move || {
            manager.load_containers(&ids, at);
            manager.load_look(&roots)
        });
        let Ok(Some(mut look)) = looked.await else {
            // The first look has nothing to compare with yet.
            self.load_say(at);
            return;
        };
        self.load_add_containers(&mut look);
        {
            let mut looks = self.load.looks.lock().unwrap();
            looks.push_back((at, look));
            while looks.front().is_some_and(|(taken, _)| at.saturating_sub(*taken) >= pace.window) {
                looks.pop_front();
            }
        }
        let Some(driving) = self.load_driving() else {
            // Every limit there is limits nothing: the load is shown, and whatever was held is let go.
            let steps = self.load.ladder.lock().unwrap().round(at, 0.0, None, &[], &pace);
            for step in steps {
                self.load_carry_out(step, &nothing(at)).await;
            }
            self.load.to_tell.lock().unwrap().clear();
            self.load_say(at);
            return;
        };
        let seen = self.load_seen(&tasks, &driving.shares, driving.of);
        let steps = self.load.ladder.lock().unwrap().round(at, driving.busy, Some(driving.limit), &seen, &pace);
        let now = Now { at, busy: driving.busy, limit: Some(driving.limit), shares: driving.shares, of: driving.of };
        for step in steps {
            self.load_carry_out(step, &now).await;
        }
        self.load_keep_slow();
        self.load_tell_those_waiting(&now).await;
        self.load_say(at);
    }

    /// Does what a step of the ladder says, and says so in the task's conversation.
    async fn load_carry_out(self: &Arc<Self>, step: Step, now: &Now) {
        let ladder_over = self.load.ladder.lock().unwrap().over_for(now.at).unwrap_or(0);
        let limit = now.limit.map_or_else(String::new, |limit| percent(f64::from(limit)));
        let numbers = |task_id: &str| {
            format!(
                "{} has been above your limit of {limit} for {} ({} now), and what this task runs {}",
                now.of.subject(),
                span(ladder_over),
                percent(now.busy),
                now.of.took(&percent(now.shares.get(task_id).copied().unwrap_or(0.0)))
            )
        };
        let facts = |step: &str, task_id: &str| {
            json!({
                "step": step, "of": now.of.key(), "busy": now.busy.round(), "limit": now.limit,
                "share": now.shares.get(task_id).copied().unwrap_or(0.0).round(), "overFor": ladder_over / 1000
            })
        };
        match step {
            Step::HoldNew => {}
            Step::LetNew => {
                self.load.waiting.lock().unwrap().clear();
                let checks: Vec<_> = self.load.checks.lock().unwrap().drain(..).collect();
                for (task_id, only) in checks {
                    if let Err(error) = self.checks_run(&task_id, only.as_deref()) {
                        tracing::debug!("Could not start the checks of {task_id} that waited: {error:#}");
                    }
                }
            }
            Step::Tell { task_id } => {
                self.load.to_tell.lock().unwrap().insert(task_id);
            }
            Step::Slow { task_id } => {
                self.load.held_of.lock().unwrap().insert(task_id.clone(), now.of);
                let hot = self.load_last(&task_id).hot;
                let done: HashSet<u32> = hot.into_iter().filter(|pid| slow::slow(*pid)).collect();
                let commands = !done.is_empty();
                self.load.slowed.lock().unwrap().entry(task_id.clone()).or_default().extend(done);
                // A container is left half of what it was taking, and what it had is written down first.
                let docker = self.docker_path();
                let limited: Vec<(String, containers::Before)> = self
                    .load_busy_containers(&task_id)
                    .into_iter()
                    .filter_map(|one| Some((one.id.clone(), containers::limit(&docker, &one.id, one.cores / 2.0)?)))
                    .collect();
                let in_docker = !limited.is_empty();
                if in_docker {
                    self.load.limited.lock().unwrap().entry(task_id.clone()).or_default().extend(limited);
                    self.load_note_limited();
                }
                let how = match (commands, in_docker) {
                    (true, true) => {
                        "Its commands keep running, in the system’s background class, and its containers with half the processor they were taking: nothing is stopped and nothing is lost. All of it is back at full speed when the load falls."
                    }
                    (true, false) => {
                        "Its commands keep running, in the system’s background class: nothing is stopped and nothing is lost. They are back at full speed when the load falls."
                    }
                    (false, true) => {
                        "Its containers keep running, with half the processor they were taking: nothing is stopped and nothing is lost. They get back what they had when the load falls."
                    }
                    (false, false) => "What it runs could not be slowed down this time; nothing was changed.",
                };
                self.emit(
                    &task_id,
                    json!({
                        "type": "tracker",
                        "text": format!("Slowed down by the editor: {}. {how}", numbers(&task_id)),
                        "load": facts("slowed", &task_id)
                    }),
                );
            }
            Step::Hold { task_id } => {
                self.load.held_of.lock().unwrap().entry(task_id.clone()).or_insert(now.of);
                self.emit(
                    &task_id,
                    json!({
                        "type": "tracker",
                        "text": format!(
                            "Held by the editor after this turn: {}. The turn that is under way finishes; the next one begins when the load falls. Nothing is lost.",
                            numbers(&task_id)
                        ),
                        "load": facts("held", &task_id)
                    }),
                );
            }
            Step::Release { held, why } => self.load_let_go(&held, why, now),
        }
    }

    /// Puts a task back as it was and says why.
    fn load_let_go(&self, held: &Held, why: Why, now: &Now) {
        let task_id = &held.task_id;
        // Back to full speed: what was slowed, and whatever those started since, which is slow with them.
        let mut pids = self.load.slowed.lock().unwrap().remove(task_id).unwrap_or_default();
        if held.slowed {
            pids.extend(self.load_last(task_id).all);
        }
        for pid in pids {
            slow::restore(pid);
        }
        // The containers get back what they had.
        let limited = self.load.limited.lock().unwrap().remove(task_id);
        if let Some(limited) = limited {
            let docker = self.docker_path();
            for (id, had) in &limited {
                containers::restore(&docker, id, had);
            }
            self.load_note_limited();
        }
        self.load.to_tell.lock().unwrap().remove(task_id);
        self.load.held_of.lock().unwrap().remove(task_id);
        let limit = percent(f64::from(now.limit.unwrap_or(held.limit)));
        let text = match why {
            Why::Gone => return,
            Why::Lower => format!(
                "Let go by the editor: {} is down to {}, under your limit of {limit}. This task goes on as before.",
                now.of.subject(),
                percent(now.busy)
            ),
            Why::Waited => format!(
                "Let go by the editor: this task was held back for {}, which is as long as the editor holds one. If the load is still too high, another task takes its place.",
                span(now.at.saturating_sub(held.since))
            ),
            Why::Opened => "Let go: you opened this task, and the editor never holds back the task on screen.".into(),
            Why::Wrote => "Let go: you wrote to this task.".into(),
            Why::ByHand => "Let go: you let this task go on.".into(),
            Why::NoLimit => "Let go: there is no limit any more.".into(),
        };
        self.emit(
            task_id,
            json!({
                "type": "tracker", "text": text,
                "load": { "step": "released", "busy": now.busy.round(), "limit": now.limit }
            }),
        );
    }

    /// A task that is slowed stays slowed: what became busy in it since is slowed too.
    fn load_keep_slow(&self) {
        let tasks: Vec<String> = self.load.slowed.lock().unwrap().keys().cloned().collect();
        for task_id in tasks {
            let hot = self.load_last(&task_id).hot;
            let mut slowed = self.load.slowed.lock().unwrap();
            let Some(known) = slowed.get_mut(&task_id) else { continue };
            for pid in hot {
                if !known.contains(&pid) && slow::slow(pid) {
                    known.insert(pid);
                }
            }
        }
    }

    /// Asks the agents that were to be asked and whose turn is over. One that is still at work
    /// waits; when the load is back under the limit nobody is asked any more.
    async fn load_tell_those_waiting(self: &Arc<Self>, now: &Now) {
        let waiting: Vec<String> = self.load.to_tell.lock().unwrap().iter().cloned().collect();
        let Some(limit) = now.limit else { return };
        for task_id in waiting {
            if now.busy <= f64::from(limit) {
                self.load.to_tell.lock().unwrap().remove(&task_id);
                continue;
            }
            if self.state_of(&task_id) != TaskState::Idle || !self.agent_can_be_told(&task_id) {
                // Asleep or gone: there is nobody to ask. At work: after its turn.
                if matches!(self.state_of(&task_id), TaskState::Asleep) {
                    self.load.to_tell.lock().unwrap().remove(&task_id);
                }
                continue;
            }
            self.load.to_tell.lock().unwrap().remove(&task_id);
            let over = self.load.ladder.lock().unwrap().over_for(now.at).unwrap_or(0);
            let share = now.shares.get(&task_id).copied().unwrap_or(0.0);
            let parts: Vec<String> = match now.of {
                Of::Processor => self
                    .load_parts(&task_id)
                    .into_iter()
                    .filter(|(_, part)| *part >= 0.5)
                    .map(|(name, part)| format!("{name} {}", percent(part)))
                    .collect(),
                _ => self
                    .load_last(&task_id)
                    .memory_parts
                    .into_iter()
                    .filter(|(_, held)| *held >= 10 << 20)
                    .map(|(name, held)| format!("{name} {}", size(held)))
                    .collect(),
            };
            let of_which = if parts.is_empty() { String::new() } else { format!(" ({})", parts.join(", ")) };
            let window = self.load_pace().window / 1000;
            let (busy, limit_said, share_said) = (percent(now.busy), percent(f64::from(limit)), percent(share));
            let closing = "What can go is yours to decide. The editor’s tool machine_load says how the load stands at any time.\n\nSay in a line what you did, then carry on where you were. You are asked this once.";
            let (note, asked_to) = match now.of {
                Of::Processor => (
                    format!(
                        "Note from the editor: this computer is over the limit its user set for the processor. Over the last {window} s {busy} of all its processors were busy, and the limit is {limit_said}. What this task has started takes {share_said} of the machine{of_which}. Please lighten that: stop local servers you do not need right now, start no new ones, and run tests in fewer workers or only the tests you need. {closing}"
                    ),
                    "lighten the load",
                ),
                of => (
                    format!(
                        "Note from the editor: this computer is over the limit its user set for memory. Over the last {window} s {busy} of {} was taken, and the limit is {limit_said}. What this task has started holds {share_said} of it{of_which}. Please free some of it: stop local servers and containers you do not need right now, and start no new ones. {closing}",
                        of.subject()
                    ),
                    "free memory",
                ),
            };
            let agent = self.store().task(&task_id).map(|task| self.agent_name(&task.agent_id)).unwrap_or_default();
            let shown = json!({
                "type": "tracker",
                "text": format!(
                    "The editor asked {agent} to {asked_to}: {} has been above your limit of {limit_said} for {} ({busy} now), and what this task runs {}. It is asked once.",
                    now.of.subject(), span(over), now.of.took(&share_said)
                ),
                "load": { "step": "told", "of": now.of.key(), "busy": now.busy.round(), "limit": limit, "share": share.round(), "overFor": over / 1000 }
            });
            if let Err(error) = self.prompt_as(&task_id, note, Some(shown)).await {
                tracing::debug!("Could not ask the agent of {task_id} to lighten the load: {error:#}");
            }
        }
    }

    /// What a task takes by what the editor started for it, in percent, averaged over the window.
    fn load_parts(&self, task_id: &str) -> Vec<(String, f64)> {
        let looks = self.load.looks.lock().unwrap();
        let count = looks.len().max(1) as f64;
        let mut parts: Vec<(String, f64)> = Vec::new();
        for (_, look) in looks.iter() {
            for (name, share) in look.tasks.get(task_id).into_iter().flat_map(|used| &used.parts) {
                match parts.iter_mut().find(|(known, _)| known == name) {
                    Some((_, sum)) => *sum += share / count * 100.0,
                    None => parts.push((name.clone(), share / count * 100.0)),
                }
            }
        }
        parts
    }

    // ----- what the user and the rest of the core do with it -----

    /// Lets a task go because the user says so. It is not held again while this overload lasts.
    pub fn load_release(&self, task_id: &str) -> Result<()> {
        self.store().task(task_id)?;
        self.load_released(task_id, Why::ByHand);
        Ok(())
    }

    /// The user wrote to a task: it is the one they work with, so it is let go.
    pub(crate) fn load_user_wrote(&self, task_id: &str) {
        self.load_released(task_id, Why::Wrote);
    }

    fn load_released(&self, task_id: &str, why: Why) {
        let step = self.load.ladder.lock().unwrap().release(task_id, why);
        let Some(Step::Release { held, why }) = step else { return };
        let at = crate::tasks::now_ms();
        let now = match self.load_driving() {
            Some(driving) => {
                Now { at, busy: driving.busy, limit: Some(driving.limit), shares: driving.shares, of: driving.of }
            }
            None => Now { at, busy: 0.0, limit: None, shares: HashMap::new(), of: Of::Processor },
        };
        self.load_let_go(&held, why, &now);
        self.load_say(at);
    }

    /// Whether the editor holds back what would start now, without noting anyone as waiting.
    pub(crate) fn load_holds_starts(&self) -> bool {
        self.load.ladder.lock().unwrap().episode
    }

    /// Whether the editor starts nothing new by itself right now. `who` is noted as waiting.
    pub(crate) fn load_holds_new(&self, who: &str) -> bool {
        let holds = self.load.ladder.lock().unwrap().episode;
        if holds && self.load.waiting.lock().unwrap().insert(who.to_string()) {
            self.load_say(crate::tasks::now_ms());
        }
        holds
    }

    /// Keeps a run of checks an automation wanted for when the load is down. False when nothing
    /// is being held and the checks can start now.
    pub(crate) fn load_defers_checks(&self, task_id: &str, only: Option<&str>, who: &str) -> bool {
        if !self.load_holds_new(who) {
            return false;
        }
        let wanted = (task_id.to_string(), only.map(str::to_string));
        let mut checks = self.load.checks.lock().unwrap();
        if !checks.contains(&wanted) {
            checks.push(wanted);
        }
        true
    }

    /// Waits for as long as a task's next turn is held and `goes_on` says the wait is still wanted.
    pub(crate) async fn load_gate(&self, task_id: &str, goes_on: impl Fn() -> bool) {
        while self.load.ladder.lock().unwrap().holds_turn(task_id) && goes_on() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// A task the user started while the load is over the limit starts all the same, and says so.
    pub(crate) fn load_warns_new(&self, task_id: &str) {
        if !self.load.ladder.lock().unwrap().episode {
            return;
        }
        let Some(driving) = self.load_driving() else { return };
        let mut subject = driving.of.subject().to_string();
        subject[..1].make_ascii_uppercase();
        self.emit(
            task_id,
            json!({
                "type": "tracker",
                "text": format!(
                    "{subject} is above your limit of {} ({} now). This task starts all the same, because you started it; what the editor starts by itself waits for the load to fall.",
                    percent(f64::from(driving.limit)), percent(driving.busy)
                ),
                "load": { "step": "warned", "of": driving.of.key(), "busy": driving.busy.round(), "limit": driving.limit }
            }),
        );
    }

    /// What every agent is told once about the limit, with the project's rules.
    pub(crate) fn load_note_for_agent(&self) -> Option<String> {
        let processor = self.cpu_limit().filter(|limit| *limit < 100);
        let memory = self.memory_limit().filter(|limit| *limit < 100);
        let limits: Vec<String> = [
            processor.map(|limit| format!("{limit}% of the processor, all cores together")),
            memory.map(|limit| format!("{limit}% of its memory")),
        ]
        .into_iter()
        .flatten()
        .collect();
        if limits.is_empty() {
            return None;
        }
        Some(format!(
            "Note from the editor: this computer is shared with the user’s own work and with other tasks, and the user has set a limit for it: {}. Do not start a second copy of a service that already runs. Run only the tests you need first, and the whole suite last. Before anything heavy (a full test run, a build, another set of services), ask the editor’s tool machine_load how the load stands, if you have the editor’s tools.",
            limits.join(", and ")
        ))
    }

    /// The load in words, for the agent of a task that asks through the editor's tools.
    pub(crate) fn load_report(&self, task_id: &str) -> String {
        let (processor, memory) = (self.load_processor_limit(), self.memory_limit());
        if processor.is_none() && memory.is_none() {
            return "The user has set no limit for the processor or for memory, so the editor does not measure the load. Be considerate all the same: the computer is shared with the user’s own work.".into();
        }
        let mut lines = Vec::new();
        match (processor, self.load_average()) {
            (Some(limit), None) => lines.push(format!(
                "The user’s limit for the processor is {limit}% of all cores together. The editor has not measured the load yet; ask again in a few seconds."
            )),
            (Some(limit), Some((busy, shares))) => {
                let mine = shares.get(task_id).copied().unwrap_or(0.0);
                let others: f64 = shares.iter().filter(|(id, _)| id.as_str() != task_id).map(|(_, share)| share).sum();
                let parts: Vec<String> = self
                    .load_parts(task_id)
                    .into_iter()
                    .filter(|(_, part)| *part >= 0.5)
                    .map(|(name, part)| format!("{name} {}", percent(part)))
                    .collect();
                lines.push(format!(
                    "Processor of this computer, averaged over the last {} s: {} of all cores are busy. The user’s limit is {limit}%{}.",
                    self.load_pace().window / 1000,
                    percent(busy),
                    if limit >= 100 { ", which limits nothing" } else { "" }
                ));
                lines.push(format!(
                    "What this task has started takes {}{}.",
                    percent(mine),
                    if parts.is_empty() { String::new() } else { format!(": {}", parts.join(", ")) }
                ));
                lines.push(format!(
                    "The other tasks of the editor take {}, and everything else on the computer {}.",
                    percent(others),
                    percent((busy - mine - others).max(0.0))
                ));
                if busy > f64::from(limit) && limit < 100 {
                    lines.push("The load is over the limit. Before you start something heavy, wait or make it smaller: only the tests you need, fewer workers, a service that already runs instead of a second one. Stop local servers you do not need right now.".into());
                } else if limit < 100 {
                    lines.push(format!(
                        "There is room for about {} more before the limit.",
                        percent(f64::from(limit) - busy)
                    ));
                }
            }
            (None, _) => {}
        }
        if let Some(limit) = memory {
            let pools = self.load_memory();
            if pools.is_empty() {
                lines.push(format!(
                    "The user’s limit for memory is {limit}%. The editor has not measured it yet; ask again in a few seconds."
                ));
            }
            for (of, taken, shares) in pools {
                let mine = shares.get(task_id).copied().unwrap_or(0.0);
                let mut subject = of.subject().to_string();
                subject[..1].make_ascii_uppercase();
                let over = if taken > f64::from(limit) && limit < 100 {
                    " That is over the limit: start nothing that needs much memory, and stop local servers and containers you do not need right now."
                } else {
                    ""
                };
                lines.push(format!(
                    "{subject}: {} is taken, and the user’s limit is {limit}%. What this task has started holds {} of it.{over}",
                    percent(taken),
                    percent(mine)
                ));
            }
        }
        let ladder = self.load.ladder.lock().unwrap();
        if let Some(held) = ladder.holds(task_id) {
            let what = match (held.slowed, held.held) {
                (true, true) => "its commands run slowed down, and its next turn waits",
                (true, false) => "its commands run slowed down",
                _ => "its next turn waits",
            };
            lines.push(format!("The editor is holding this task back until the load falls: {what}."));
        }
        lines.join("\n")
    }

    // ----- telling the interface -----

    /// Where the load stands, for the header of the editor.
    pub fn load_state(&self) -> Value {
        self.load_state_at(crate::tasks::now_ms())
    }

    fn load_state_at(&self, at: u64) -> Value {
        // The limit that counts right now: lower than the one that was set while on the battery.
        let (limit, memory_limit) = (self.load_processor_limit(), self.memory_limit());
        let pace = self.load_pace();
        let mut state = json!({
            "limit": limit,
            "available": measure::unavailable().is_none(),
            "note": measure::unavailable(),
            "window": pace.window / 1000,
            "busy": null, "tasks": [], "other": null,
            "over": false, "overFor": null, "holdingNew": false, "waiting": [],
            "held": [], "asked": [], "stuck": null,
            "memory": { "limit": memory_limit, "over": false, "pools": [] },
            "driving": null,
            "battery": {
                "on": self.load_on_battery(), "lowers": self.battery_lowers(),
                "by": LOWER_ON_BATTERY, "set": self.cpu_limit()
            },
            "important": []
        });
        if limit.is_none() && memory_limit.is_none() {
            return state;
        }
        let tasks = self.store().tasks().unwrap_or_default();
        state["important"] =
            tasks.iter().filter(|task| self.load_important(&task.id)).map(|task| json!(task.id)).collect();
        let title = |task_id: &str| tasks.iter().find(|task| task.id == task_id).map(|task| task.title.clone());
        // The tasks that take a whole percent or more, the heaviest first, and what all tasks take together.
        let rows = |shares: &HashMap<String, f64>| -> (Vec<Value>, f64) {
            let mut rows: Vec<(&String, f64)> = shares.iter().map(|(id, share)| (id, *share)).collect();
            rows.sort_by(|a, b| b.1.total_cmp(&a.1).then(a.0.cmp(b.0)));
            let listed = rows
                .iter()
                .filter(|(_, share)| share.round() >= 1.0)
                .filter_map(|(id, share)| Some(json!({ "taskId": id, "title": title(id)?, "share": share.round() })))
                .collect();
            (listed, rows.iter().map(|(_, share)| share).sum())
        };
        let mut over = false;
        if let (Some(limit), Some((busy, shares))) = (limit, self.load_average()) {
            let (listed, editor) = rows(&shares);
            state["busy"] = json!(busy.round());
            state["other"] = json!((busy - editor).max(0.0).round());
            state["tasks"] = json!(listed);
            over = limit < 100 && busy > f64::from(limit);
            state["over"] = json!(over);
        }
        if let Some(limit) = memory_limit {
            let mut pools = Vec::new();
            for (of, taken, shares) in self.load_memory() {
                let (listed, editor) = rows(&shares);
                let full = limit < 100 && taken > f64::from(limit);
                over |= full;
                state["memory"]["over"] = json!(state["memory"]["over"] == true || full);
                pools.push(json!({
                    "of": of.key(), "used": taken.round(), "over": full,
                    "tasks": listed, "other": (taken - editor).max(0.0).round()
                }));
            }
            state["memory"]["pools"] = json!(pools);
        }
        let driving = self.load_driving();
        let ladder = self.load.ladder.lock().unwrap();
        state["driving"] = json!(driving.as_ref().map(|driving| driving.of.key()));
        state["overFor"] = json!(ladder.over_for(at).filter(|_| over).map(|ms| ms / 1000));
        state["holdingNew"] = json!(ladder.episode);
        state["waiting"] = json!(*self.load.waiting.lock().unwrap());
        let held_of = self.load.held_of.lock().unwrap();
        state["held"] = ladder
            .held
            .iter()
            .filter_map(|held| {
                let of = held_of.get(&held.task_id).copied().unwrap_or(Of::Processor);
                let took = match of {
                    Of::Processor => format!("took {}", percent(held.share)),
                    _ => format!("held {} of it", percent(held.share)),
                };
                Some(json!({
                    "taskId": held.task_id, "title": title(&held.task_id)?,
                    "slowed": held.slowed, "held": held.held, "since": held.since,
                    "share": held.share.round(), "of": of.key(),
                    "why": format!(
                        "{} was above {} for {} ({}), and this task {took}",
                        of.subject(), percent(f64::from(held.limit)), span(held.over_for), percent(held.busy)
                    )
                }))
            })
            .collect();
        // One whose agent is still in its turn has not been asked yet: it is asked when the turn is over.
        let to_tell = self.load.to_tell.lock().unwrap();
        let mut asked: Vec<&String> = ladder.told.iter().filter(|task_id| !to_tell.contains(*task_id)).collect();
        asked.sort();
        state["asked"] = json!(asked);
        if let Some(driving) = &driving {
            state["stuck"] = json!(ladder.stuck(&self.load_seen(&tasks, &driving.shares, driving.of)));
        }
        state
    }

    /// Tells every interface where the load stands, when that is not what it was last told.
    fn load_say(&self, at: u64) {
        let state = self.load_state_at(at);
        let mut said = self.load.said.lock().unwrap();
        // How long the load has been over grows every second; it alone is no news.
        let mut compared = state.clone();
        compared["overFor"] = Value::Null;
        if *said != compared {
            *said = compared;
            self.broadcast("load.changed", state);
        }
    }

    /// Puts every process the editor slowed down back to full speed, and gives every container it
    /// limited what it had. Called when the core stops.
    pub(crate) fn load_stop(&self) {
        let slowed: Vec<u32> = self.load.slowed.lock().unwrap().drain().flat_map(|(_, pids)| pids).collect();
        for pid in slowed {
            slow::restore(pid);
        }
        // Containers go on running after the editor: they must not stay limited behind its back.
        let limited: Vec<(String, containers::Before)> =
            self.load.limited.lock().unwrap().drain().flat_map(|(_, list)| list).collect();
        if !limited.is_empty() {
            let docker = self.docker_path();
            for (id, had) in &limited {
                containers::restore(&docker, id, had);
            }
            self.load_note_limited();
        }
    }
}

/// Where it is kept that the user marked a task as one that matters.
fn important_key(task_id: &str) -> String {
    format!("task.{task_id}.important")
}

/// Where it is kept that a task was started by the editor itself, not by the user.
pub(crate) fn started_by_key(task_id: &str) -> String {
    format!("task.{task_id}.startedBy")
}

/// The commands of the interface that are about the load.
pub fn command(manager: &Arc<Manager>, method: &str, params: &Value) -> Result<Value> {
    match method {
        "load.get" => {}
        "load.release" => {
            let Some(task_id) = params.get("taskId").and_then(Value::as_str) else {
                bail!("Missing parameter: taskId")
            };
            manager.load_release(task_id)?;
        }
        "load.important" => {
            let Some(task_id) = params.get("taskId").and_then(Value::as_str) else {
                bail!("Missing parameter: taskId")
            };
            manager.load_set_important(task_id, params.get("on").and_then(Value::as_bool).unwrap_or(true))?;
        }
        other => bail!("Unknown method: {other}"),
    }
    Ok(manager.load_state())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_are_said_the_way_they_are_read() {
        assert_eq!(percent(71.6), "72%");
        assert_eq!(percent(-3.0), "0%");
        assert_eq!(percent(140.0), "100%");
        assert_eq!(span(0), "0 s");
        assert_eq!(span(40_200), "41 s");
        assert_eq!(span(119_000), "119 s");
        assert_eq!(span(600_000), "10 min");
    }

    #[test]
    fn a_stand_in_read_from_a_file_says_what_the_file_says() {
        let file = std::env::temp_dir().join(format!("ae-load-stand-in-{}.json", std::process::id()));
        let stand_in = from_file(file.clone());
        let roots = HashMap::from([(
            "a".to_string(),
            vec![
                Root { name: "agent".into(), pid: 10, agent: true },
                Root { name: "web".into(), pid: 11, agent: false },
            ],
        )]);
        assert_eq!(stand_in(&roots), None, "no file yet: no look");
        std::fs::write(&file, r#"{ "busy": 85, "tasks": { "a": 40, "gone": 5 } }"#).unwrap();
        let look = stand_in(&roots).unwrap();
        assert!((look.busy - 0.85).abs() < 1e-9);
        assert!((look.tasks["a"].share - 0.4).abs() < 1e-9);
        // What the task runs beside its agent is what can be slowed.
        assert_eq!(look.tasks["a"].hot, vec![11]);
        assert!(look.tasks["gone"].hot.is_empty());
        let _ = std::fs::remove_file(file);
    }
}
