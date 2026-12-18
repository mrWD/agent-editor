//! A set of requests sent in rounds: how long each takes, and whether the task answers as the base does.
//!
//! Making a service faster ends in the same work every time: the old code and
//! the new are run in turns, the times are put side by side, and the answers
//! are shown to be the same. This is that work.
//!
//! - **Rounds.** Every request of the set is sent once in a round, and there
//!   are several rounds: one time says little, the middle one of several says
//!   more. A round before the first is not counted: it wakes both services up.
//! - **Turns.** With a base, each request goes to both services one right
//!   after the other, and which of them goes first changes with every round.
//!   Whatever else loads the computer then falls on both alike.
//! - **Answers.** The first answers of the two are compared as JSON (see
//!   `answers`). A field that one service gives differently to two calls of
//!   its own is not a difference between the two: it is said to change from
//!   call to call.
//!
//! - **Queries.** In the last round every request names a trace. A service
//!   that runs with instrumentation then says what it did for it (see
//!   `traces`), and the two can be compared by more than the clock: 27
//!   queries in the base, 20 in the task.
//!
//! Requests are sent one at a time. This says how long a request takes, not
//! how many a service can take at once.
//!
//! A set that was recorded off a screen is the exception: a person waits for
//! the screen, not for a request, and a screen asks for many things at once.
//! Such a set is sent as the page sent it, so many requests in flight
//! together, and the time of the whole screen is measured beside the time of
//! each request. The round that warms up still goes one request after
//! another, and what the requests took alone is kept: when the screen takes
//! as long as all of them one after another, the service is answering them
//! one at a time, however many it was sent.
//!
//! How many workers would make it faster is said from the same round. A
//! service that sends traces says how long each request, alone, stood in the
//! service's own code. That is the time it holds a worker for: while it waits
//! for the database a worker can let another request in, while it computes it
//! cannot. So over a screen the time in the service's own code adds up and
//! is shared out among the workers, and no screen is faster than its slowest
//! request (see [`by_workers`]).
//!
//! Only readings are sent unless the user says otherwise: a request that
//! changes data would change it once in every round, in both services.

use super::answers::{self, Difference};
use super::sets::{self, Request};
use super::timing;
use super::{Failed, Got, HEARD_LATELY, base_address, call, millis, sender, text, traces, with_kept};
use crate::preview::Target;
use crate::tasks::Manager;
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// How many rounds a set is sent in when nobody says, and at most.
const USUAL_ROUNDS: u64 = 5;
const MOST_ROUNDS: u64 = 50;
/// How long one request of a run may take. Less than a request tried by hand: there are many.
const RUN_PATIENCE: Duration = Duration::from_secs(30);
/// This much of an answer is compared. A longer one is said not to have been.
const MAX_COMPARED: u64 = 4 * 1024 * 1024;
/// How much of all the answers of a run is held to compare. Past it, the rest are not compared.
const MAX_HELD: usize = 256 * 1024 * 1024;
/// How many differences of one request are given. The rest are counted.
const MOST_GIVEN: usize = 20;
/// How long the traces of the last round are waited for, all of them together.
const TRACES_PATIENCE: Duration = Duration::from_secs(4);
/// How long a service that was never heard from is given to send its first trace. Every run
/// against a service without instrumentation ends this much later, so it is short: enough for
/// one that sends half a second after a request, as "Trace requests" starts it.
const FIRST_TRACE_PATIENCE: Duration = Duration::from_millis(800);

/// The runs that are going, by task, each with the word that ends it.
static GOING: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Default::default);

/// A run that is going. When it is dropped the task can start another.
struct Going {
    task_id: String,
    stop: Arc<AtomicBool>,
}

impl Going {
    /// One run of a task at a time: two would load the services for each other.
    fn begin(task_id: &str) -> Result<Going> {
        let mut going = GOING.lock().unwrap();
        if going.contains_key(task_id) {
            bail!("A set of this task is being sent already. Wait for it, or stop it.");
        }
        let stop = Arc::new(AtomicBool::new(false));
        going.insert(task_id.to_string(), stop.clone());
        Ok(Going { task_id: task_id.to_string(), stop })
    }

    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }
}

impl Drop for Going {
    fn drop(&mut self) {
        GOING.lock().unwrap().remove(&self.task_id);
    }
}

/// Ends the run of a task after the request it is at. What it gathered so far is still given.
pub(crate) fn stop(params: &Value) -> Result<Value> {
    let found = GOING.lock().unwrap().get(text(params, "taskId")?).cloned();
    if let Some(stop) = &found {
        stop.store(true, Ordering::Relaxed);
    }
    Ok(json!({ "stopped": found.is_some() }))
}

/// The service that runs the base, when it runs on this computer. Times measured against a
/// service somewhere else are times of the network, and the headers kept for the project would
/// leave this computer with every request.
pub(super) fn base_here(kept: &str) -> Result<Target> {
    if kept.trim().is_empty() {
        bail!(
            "Give the address of a service that runs the base branch, in Set up, or start the base of a service in Run: the editor then runs it itself, on a port of its own."
        );
    }
    let (origin, _) = base_address(kept)?;
    Target::parse(&origin).map_err(|_| {
        anyhow!(
            "The base is at {}, which is not on this computer. Times and answers are compared only with a service that runs here: start the base branch on another port and give its address in Set up.",
            kept.trim()
        )
    })
}

/// Sends some requests of a set to one service at the same time, at most `together` in flight, the
/// way a page that loads sends them. Gives what each came back with, in the order of the set.
fn at_once(
    agent: &ureq::Agent,
    origin: &str,
    sent: &[&Request],
    headers: &[Vec<(String, String)>],
    wave: &[usize],
    together: usize,
) -> Vec<(usize, Result<Got, Failed>)> {
    let next = std::sync::atomic::AtomicUsize::new(0);
    let answers = Mutex::new(Vec::with_capacity(wave.len()));
    std::thread::scope(|scope| {
        for _ in 0..together.min(wave.len()) {
            scope.spawn(|| {
                while let Some(&at) = wave.get(next.fetch_add(1, Ordering::Relaxed)) {
                    let url = format!("{origin}{}", sent[at].path);
                    let answer = call(agent, &sent[at].method, &url, &headers[at], &sent[at].body, MAX_COMPARED);
                    answers.lock().unwrap().push((at, answer));
                }
            });
        }
    });
    let mut answers = answers.into_inner().unwrap();
    answers.sort_by_key(|(at, _)| *at);
    answers
}

/// The numbers of workers a screen is reckoned for.
const WORKERS: [u32; 4] = [1, 2, 4, 8];

/// How long a screen would take by how many workers answer it. `alone` is what each request
/// took by itself, `own` how much of that was the service's own code; all in milliseconds.
///
/// The time in the service's own code is work only a worker can do, one request at a time, so
/// with `n` workers it takes the `n`th part of all of it at best. And however many there are,
/// the screen is not done before its slowest request is. Each number is a floor: what is waited
/// for together, the database and other services, may slow down under the load of a screen, and
/// that is not reckoned.
///
/// Gives the time in own code in all, the slowest request, and the floor for 1, 2, 4 and 8
/// workers, up to the first number of them that more workers would not better.
fn by_workers(alone: &[f64], own: &[f64]) -> Option<Value> {
    if alone.is_empty() || alone.len() != own.len() {
        return None;
    }
    let round = |ms: f64| (ms * 10.0).round() / 10.0;
    let longest = alone.iter().copied().fold(0.0, f64::max);
    let busy: f64 = own.iter().sum();
    let mut floors: Vec<Value> = Vec::new();
    for workers in WORKERS {
        let shared = busy / f64::from(workers);
        floors.push(json!({ "workers": workers, "about": round(shared.max(longest)) }));
        if shared <= longest {
            break;
        }
    }
    Some(json!({ "own": round(busy), "longest": round(longest), "workers": floors }))
}

/// What one of the two services said to one request, over the rounds.
#[derive(Default)]
struct Side {
    /// The time of each counted round, in milliseconds.
    times: Vec<f64>,
    /// Every status that came, the first one first.
    statuses: Vec<u16>,
    size: usize,
    /// Why there is no answer, when there is none.
    problem: Option<String>,
    /// The body of the first counted answer, to compare. `None` when it is too long to hold.
    first: Option<Vec<u8>>,
    answered: bool,
    /// Where this service's own answers differed from call to call.
    unsteady: BTreeSet<String>,
    /// The same, for answers that are not JSON: they are compared as text.
    unsteady_text: bool,
    /// The trace the request of the last round named.
    trace: Option<String>,
    /// What the service said it did for that request: how many queries, how long in the database.
    split: Option<Value>,
}

/// A body as it is compared: JSON when it reads as JSON, else the text, else only the bytes.
enum Body<'a> {
    Json(Value),
    Text(&'a str),
    Bytes,
}

fn body(bytes: &[u8]) -> Body<'_> {
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Body::Text("");
    }
    match serde_json::from_slice::<Value>(bytes) {
        Ok(read) => Body::Json(read),
        Err(_) => std::str::from_utf8(bytes).map_or(Body::Bytes, Body::Text),
    }
}

impl Side {
    /// Takes in one counted answer. `held` is how much all the answers held so far come to.
    fn take(&mut self, got: Got, held: &mut usize) {
        self.times.push(millis(got.took));
        if !self.statuses.contains(&got.status) {
            self.statuses.push(got.status);
        }
        if !self.answered {
            self.answered = true;
            self.size = got.bytes.len();
            if !got.cut && *held + got.bytes.len() <= MAX_HELD {
                *held += got.bytes.len();
                self.first = Some(got.bytes);
            }
            return;
        }
        // A later answer of the same service: where it differs from the first, the field moves by itself.
        let Some(first) = self.first.as_deref().filter(|_| !got.cut) else { return };
        if first == got.bytes.as_slice() {
            return;
        }
        match (body(first), body(&got.bytes)) {
            (Body::Json(before), Body::Json(after)) => {
                self.unsteady.extend(answers::differences(&before, &after).iter().map(|one| answers::open(&one.path)));
            }
            _ => self.unsteady_text = true,
        }
    }

    fn shown(&self) -> Value {
        json!({
            "status": self.statuses.first(),
            "statuses": self.statuses,
            "times": self.times,
            // The middle time and the 95th percentile of the counted rounds.
            "timing": timing::of(&self.times),
            "size": self.size,
            "problem": self.problem,
            "split": self.split
        })
    }
}

/// How the answers of the two services to one request compare.
struct Compared {
    /// "same", "unsteady" (the same but for what changes from call to call), "differs", or "unknown".
    answers: &'static str,
    differences: Vec<Difference>,
    /// How many more differences there are than are given.
    more: usize,
    /// The fields that differ and change from call to call in one service alone.
    unsteady: Vec<String>,
    /// How many differences were in fields the user named to be left out.
    ignored: usize,
    note: Option<String>,
}

fn compare(base: &Side, task: &Side, ignore: &[String]) -> Compared {
    let mut out =
        Compared { answers: "unknown", differences: Vec::new(), more: 0, unsteady: Vec::new(), ignored: 0, note: None };
    if base.problem.is_some() || task.problem.is_some() || !base.answered || !task.answered {
        return out;
    }
    let mut found: Vec<Difference> = Vec::new();
    if base.statuses.first() != task.statuses.first() {
        let said = |side: &Side| side.statuses.first().map(u16::to_string);
        found.push(Difference { path: "status".into(), base: said(base), task: said(task) });
    }
    let mut moving: BTreeSet<String> = BTreeSet::new();
    match (base.first.as_deref(), task.first.as_deref()) {
        (Some(before), Some(after)) if before == after => {}
        (Some(before), Some(after)) => match (body(before), body(after)) {
            (Body::Json(before), Body::Json(after)) => {
                let moves: Vec<&String> = base.unsteady.iter().chain(&task.unsteady).collect();
                for one in answers::differences(&before, &after) {
                    let place = answers::open(&one.path);
                    let under = |top: &str| {
                        place == top || place.strip_prefix(top).is_some_and(|rest| rest.starts_with(['.', '[']))
                    };
                    if answers::left_out(&one.path, ignore) {
                        out.ignored += 1;
                    } else if let Some(top) = moves.iter().find(|top| under(top.as_str())) {
                        moving.insert(if top.is_empty() { "the whole answer".to_string() } else { (*top).clone() });
                    } else {
                        found.push(one);
                    }
                }
            }
            (Body::Text(before), Body::Text(after)) => match answers::first_line(before, after) {
                Some(_) if base.unsteady_text || task.unsteady_text => {
                    moving.insert("the text of the answer".into());
                }
                Some(one) => found.push(one),
                None => {}
            },
            _ => {
                let said = |side: &Side| Some(format!("{} bytes", side.size));
                found.push(Difference { path: String::new(), base: said(base), task: said(task) });
                out.note = Some("The two answers are not the same kind of thing, or are not text.".into());
            }
        },
        // One of them was too long to hold: what was read of it says nothing about the rest.
        _ if found.is_empty() => {
            out.note = Some(format!(
                "The answers are longer than {} MB, or there were too many to hold, and were not compared.",
                MAX_COMPARED / 1024 / 1024
            ));
            return out;
        }
        _ => {}
    }
    out.unsteady = moving.into_iter().collect();
    out.answers = match (found.is_empty(), out.unsteady.is_empty()) {
        (false, _) => "differs",
        (true, false) => "unsteady",
        (true, true) => "same",
    };
    out.more = found.len().saturating_sub(MOST_GIVEN);
    found.truncate(MOST_GIVEN);
    out.differences = found;
    out
}

/// One answer as the view was given it: its status, its body, and whether the body was cut short.
fn answered(params: &Value, name: &str) -> Result<(Side, bool)> {
    let one = params.get(name).ok_or_else(|| anyhow!("Missing parameter: {name}"))?;
    let status = one.get("status").and_then(Value::as_u64).and_then(|status| u16::try_from(status).ok());
    let status = status.ok_or_else(|| anyhow!("The {name} answer has no status"))?;
    let body = one.get("body").and_then(Value::as_str).unwrap_or_default();
    let cut = one.get("cut").and_then(Value::as_bool).unwrap_or(false);
    let side = Side {
        statuses: vec![status],
        size: body.len(),
        first: (!cut).then(|| body.as_bytes().to_vec()),
        answered: true,
        ..Side::default()
    };
    Ok((side, cut))
}

/// Compares two answers to one request, the base's and the task's, the way a run compares the
/// answers of a set. Each was sent once here, so what changes from call to call by itself is not
/// told apart from what the task changed: a set sent in rounds does that.
pub(crate) fn differ(params: &Value) -> Result<Value> {
    let ((base, base_cut), (task, task_cut)) = (answered(params, "base")?, answered(params, "task")?);
    // What was read of an answer that was cut says nothing about the rest of it.
    if base_cut || task_cut {
        let which = if base_cut && task_cut {
            "Both answers were"
        } else if base_cut {
            "The base's answer was"
        } else {
            "The task's answer was"
        };
        return Ok(json!({
            "answers": "unknown",
            "differences": [],
            "more": 0,
            "ignored": 0,
            "note": format!("{which} cut short where the view stops reading, and the two were not compared.")
        }));
    }
    let ignore: Vec<String> = params
        .get("ignore")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_string)
        .collect();
    let compared = compare(&base, &task, &ignore);
    Ok(json!({
        "answers": compared.answers,
        "differences": compared.differences,
        "more": compared.more,
        "ignored": compared.ignored,
        "note": compared.note
    }))
}

/// Sends the requests of a set in rounds and says how they went.
pub(crate) fn run(manager: &Manager, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let task = manager.store().task(task_id)?;
    let target = Target::parse(text(params, "address")?)?;
    let name = text(params, "name")?.trim();
    let set = sets::kept(manager, &task.project_id)
        .into_iter()
        .find(|set| set.name == name)
        .ok_or_else(|| anyhow!("There is no set called \"{name}\""))?;
    let rounds = params.get("rounds").and_then(Value::as_u64).unwrap_or(USUAL_ROUNDS);
    if !(1..=MOST_ROUNDS).contains(&rounds) {
        bail!("A set is sent in 1 to {MOST_ROUNDS} rounds");
    }
    let flag = |name: &str| params.get(name).and_then(Value::as_bool).unwrap_or(false);
    let base = match flag("base") {
        true => {
            let kept = super::base_kept(manager, task_id, &task.project_id);
            let base = base_here(&kept)?;
            if base.port == target.port {
                bail!(
                    "The base and the task are one service, at port {}: there is nothing to compare. Start the base branch on another port.",
                    base.port
                );
            }
            Some(base)
        }
        false => None,
    };

    // A request that changes data would change it in every round, in both services.
    let (sent, skipped): (Vec<&Request>, Vec<&Request>) =
        set.requests.iter().partition(|request| flag("changing") || !request.changes_data());
    if sent.is_empty() {
        bail!(match skipped.is_empty() {
            true => format!("The set \"{name}\" has no requests in it yet"),
            false => format!("Every request of \"{name}\" changes data, and those are sent only when you say so"),
        });
    }

    let going = Going::begin(task_id)?;
    let _ = manager.store().set_setting(&super::went_key(task_id), Some(&target.authority()));
    let started = Instant::now();
    // One sender for each service: it keeps its connection, as a client that asks for a screen does.
    let (to_task, to_base) = (sender(RUN_PATIENCE), sender(RUN_PATIENCE));
    let headers: Vec<Vec<(String, String)>> =
        sent.iter().map(|request| with_kept(manager, &task.project_id, request.headers.clone())).collect();
    let mut of_task: Vec<Side> = sent.iter().map(|_| Side::default()).collect();
    let mut of_base: Vec<Side> = sent.iter().map(|_| Side::default()).collect();
    // A request one of the services gave no answer to in time is not asked again.
    let mut given_up: HashSet<usize> = HashSet::new();
    let mut held = 0usize;
    // How many requests are in flight at once: more than one for a set recorded off a screen.
    let together = set.together.max(1) as usize;
    let as_a_screen = together > 1 && sent.len() > 1;
    // A screen is always warmed up one request after another: that round says what each takes alone.
    let warm = rounds > 1 || as_a_screen;
    let mut alone: Vec<Option<f64>> = sent.iter().map(|_| None).collect();
    // The trace each request of a screen names when it is sent alone: what it then spends in the
    // service's own code is what it holds a worker for.
    let mut alone_trace: Vec<Option<String>> = sent.iter().map(|_| None).collect();
    let (mut screens_of_task, mut screens_of_base): (Vec<f64>, Vec<f64>) = (Vec::new(), Vec::new());
    let sides = if base.is_some() { 2 } else { 1 };
    let all = sent.len() as u64 * (rounds + u64::from(warm)) * sides;
    let (mut done, mut counted) = (0u64, 0u64);
    let mut broke: Option<String> = None;

    'rounds: for round in 0..rounds + u64::from(warm) {
        let counts = !warm || round > 0;
        let last = round + 1 == rounds + u64::from(warm);
        if as_a_screen && counts {
            // The whole screen at one service, then at the other; who goes first changes with the round.
            let order: &[bool] = match (&base, round % 2) {
                (None, _) => &[false],
                (Some(_), 0) => &[false, true],
                (Some(_), _) => &[true, false],
            };
            for &to_the_base in order {
                if going.stopped() {
                    break 'rounds;
                }
                let (agent, service) = match (to_the_base, &base) {
                    (true, Some(base)) => (&to_base, base),
                    _ => (&to_task, &target),
                };
                let wave: Vec<usize> = (0..sent.len()).filter(|at| !given_up.contains(at)).collect();
                // In the last round each request says which trace it is, unless it names one itself.
                let mut sent_with = headers.clone();
                if last {
                    for &at in &wave {
                        if headers[at].iter().any(|(name, _)| name.eq_ignore_ascii_case("traceparent")) {
                            continue;
                        }
                        let (id, header) = traces::begin(task_id);
                        sent_with[at].push(("traceparent".into(), header));
                        let side = if to_the_base { &mut of_base[at] } else { &mut of_task[at] };
                        side.trace = Some(id);
                    }
                }
                let began = Instant::now();
                let answers = at_once(agent, &service.origin(), &sent, &sent_with, &wave, together);
                let whole = millis(began.elapsed());
                done += sent.len() as u64;
                let mut silent = false;
                for (at, answer) in answers {
                    let side = if to_the_base { &mut of_base[at] } else { &mut of_task[at] };
                    match answer {
                        Ok(got) => side.take(got, &mut held),
                        Err(Failed::Silent) => silent = true,
                        Err(failed) => {
                            side.problem = Some(failed.worded(&service.authority(), RUN_PATIENCE));
                            given_up.insert(at);
                        }
                    }
                }
                if silent {
                    let whose = if to_the_base { ", where the base should run" } else { "" };
                    broke = Some(format!("Nothing answers at {}{whose}. The run ended there.", service.authority()));
                    break 'rounds;
                }
                match to_the_base {
                    true => screens_of_base.push(whole),
                    false => screens_of_task.push(whole),
                }
                manager.broadcast("api.progress", json!({ "taskId": task_id, "done": done, "of": all }));
            }
            counted += 1;
            continue;
        }
        for (at, request) in sent.iter().enumerate() {
            // The task first in one round, the base first in the next.
            let order: &[bool] = match (&base, round % 2) {
                (None, _) => &[false],
                (Some(_), 0) => &[false, true],
                (Some(_), _) => &[true, false],
            };
            for &to_the_base in order {
                if going.stopped() {
                    break 'rounds;
                }
                done += 1;
                if given_up.contains(&at) {
                    continue;
                }
                let (agent, service, side) = match (to_the_base, &base) {
                    (true, Some(base)) => (&to_base, base, &mut of_base[at]),
                    _ => (&to_task, &target, &mut of_task[at]),
                };
                let url = format!("{}{}", service.origin(), request.path);
                // In the last round the request says which trace it is, unless it names one itself.
                // So does a request of a screen in the round that warms up, at the task's service:
                // that is the one time it is asked alone.
                let alone_of_a_screen = as_a_screen && !counts && !to_the_base;
                let mut with_trace = None;
                if (last || alone_of_a_screen)
                    && !headers[at].iter().any(|(name, _)| name.eq_ignore_ascii_case("traceparent"))
                {
                    let (id, header) = traces::begin(task_id);
                    let mut named = headers[at].clone();
                    named.push(("traceparent".into(), header));
                    match alone_of_a_screen {
                        true => alone_trace[at] = Some(id),
                        false => side.trace = Some(id),
                    }
                    with_trace = Some(named);
                }
                let sent_with = with_trace.as_ref().unwrap_or(&headers[at]);
                match call(agent, &request.method, &url, sent_with, &request.body, MAX_COMPARED) {
                    Ok(got) if counts => side.take(got, &mut held),
                    // The round that warms up: what the task's service took for this request alone.
                    Ok(got) => {
                        if !to_the_base {
                            alone[at] = Some(millis(got.took));
                        }
                    }
                    Err(Failed::Silent) => {
                        let whose = if to_the_base { ", where the base should run" } else { "" };
                        let why = format!("Nothing answers at {}{whose}.", service.authority());
                        // Before anything was measured there is nothing to give; later, a service that
                        // fell over in the middle is something to know, with what came before.
                        if counted == 0 && of_task.iter().chain(&of_base).all(|side| side.times.is_empty()) {
                            bail!("{why} Start the service, or give another address.");
                        }
                        broke = Some(format!("{why} The run ended there."));
                        break 'rounds;
                    }
                    Err(failed) => {
                        side.problem = Some(failed.worded(&service.authority(), RUN_PATIENCE));
                        given_up.insert(at);
                    }
                }
                manager.broadcast("api.progress", json!({ "taskId": task_id, "done": done, "of": all }));
            }
        }
        counted += u64::from(counts);
    }

    // What each service did for its last request, when it says. Traces come a moment after the
    // answers. A service that was never heard from is given a short while to send its first: a
    // quick run ends before an instrumented service has sent anything at all. Once one trace has
    // come, the rest are waited for as those of a service that sends them.
    let asked_at = Instant::now();
    let mut until = asked_at
        + match traces::heard(task_id, HEARD_LATELY) {
            true => TRACES_PATIENCE,
            false => FIRST_TRACE_PATIENCE,
        };
    for side in of_task.iter_mut().chain(of_base.iter_mut()) {
        let Some(id) = side.trace.clone() else { continue };
        let left = until.saturating_duration_since(Instant::now());
        let found = traces::wait(task_id, &id, left);
        if found.is_some() {
            until = until.max(asked_at + TRACES_PATIENCE);
        }
        side.split = found.map(|found| {
            json!({
                "total": found.total, "sql": found.sql, "queries": found.queries,
                "calls": found.calls, "called": found.called, "own": found.own
            })
        });
    }

    // What each request of a screen spent in the service's own code when it was asked alone.
    // Those traces went out first, so they are long here if they come at all.
    let own_alone: Option<Vec<f64>> = alone_trace
        .iter()
        .map(|id| {
            let left = until.saturating_duration_since(Instant::now());
            traces::wait(task_id, id.as_deref()?, left).map(|found| found.own)
        })
        .collect();

    let rows: Vec<Value> = sent
        .iter()
        .enumerate()
        .map(|(at, request)| {
            let mut row = json!({
                "method": request.method,
                "path": request.path,
                "task": of_task[at].shown(),
                "base": Value::Null,
                "answers": Value::Null
            });
            // What a request of GraphQL asks: its method and its path do not tell it from another.
            if let Some(asked) = request.graphql() {
                row["name"] = json!(asked);
                // And it says that it failed in its body, under a status that says all is well.
                let said = of_task[at].first.as_deref().and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok());
                let said = said.map(|answer| super::graphql::errors(&answer)).unwrap_or_default();
                if !said.is_empty() {
                    row["errors"] = json!(said);
                }
            }
            if base.is_some() {
                let compared = compare(&of_base[at], &of_task[at], &set.ignore);
                row["base"] = of_base[at].shown();
                row["answers"] = json!(compared.answers);
                row["differences"] = json!(compared.differences);
                row["more"] = json!(compared.more);
                row["unsteady"] = json!(compared.unsteady);
                row["ignored"] = json!(compared.ignored);
                row["note"] = json!(compared.note);
            }
            row
        })
        .collect();
    // What the requests took one after another, when every one of them was answered alone.
    let one_by_one: Option<f64> = alone.iter().copied().sum::<Option<f64>>().filter(|_| as_a_screen);
    // What more workers would do for the screen: only when every request was answered alone and
    // the service said, for every one, where its time went.
    let every_alone: Option<Vec<f64>> = alone.iter().copied().collect();
    let reckoned = match (as_a_screen, every_alone, own_alone) {
        (true, Some(alone), Some(own)) => by_workers(&alone, &own),
        _ => None,
    };
    let screen = as_a_screen.then(|| {
        json!({
            "together": together,
            "task": screens_of_task,
            "base": base.as_ref().map(|_| json!(screens_of_base)),
            "alone": one_by_one.map(|sum| (sum * 10.0).round() / 10.0),
            "byWorkers": reckoned
        })
    });
    Ok(json!({
        "name": set.name,
        "screen": screen,
        "address": target.authority(),
        "against": base.map(|base| base.authority()),
        "rounds": counted,
        "asked": rounds,
        "warmed": warm,
        "stopped": going.stopped(),
        "broke": broke,
        "skipped": skipped.iter().map(|request| request.name()).collect::<Vec<_>>(),
        "ignore": set.ignore,
        "took": started.elapsed().as_millis() as u64,
        "rows": rows
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn side(status: u16, body: &str) -> Side {
        let mut side = Side::default();
        let got = Got {
            status,
            reason: "",
            headers: Vec::new(),
            bytes: body.as_bytes().to_vec(),
            cut: false,
            took: Duration::from_millis(3),
            grpc: None,
        };
        side.take(got, &mut 0);
        side
    }

    fn again(side: &mut Side, body: &str) {
        let got = Got {
            status: 200,
            reason: "",
            headers: Vec::new(),
            bytes: body.as_bytes().to_vec(),
            cut: false,
            took: Duration::from_millis(4),
            grpc: None,
        };
        side.take(got, &mut 0);
    }

    #[test]
    fn answers_that_say_the_same_are_the_same_and_a_field_that_parts_is_named() {
        let same = compare(&side(200, r#"{"a": 1, "b": [1, 2]}"#), &side(200, r#"{"b": [1, 2], "a": 1.0}"#), &[]);
        assert_eq!((same.answers, same.differences.len()), ("same", 0));

        let parted = compare(&side(200, r#"{"total": 12}"#), &side(200, r#"{"total": 13}"#), &[]);
        assert_eq!(parted.answers, "differs");
        assert_eq!(parted.differences[0].path, "total");

        // Another status is a difference whatever the bodies say.
        let refused = compare(&side(200, "{}"), &side(500, "{}"), &[]);
        assert_eq!((refused.answers, refused.differences[0].path.as_str()), ("differs", "status"));
    }

    #[test]
    fn a_field_named_to_be_left_out_is_counted_and_not_a_difference() {
        let named = ["made_at".to_string()];
        let found = compare(&side(200, r#"{"made_at": 1, "n": 2}"#), &side(200, r#"{"made_at": 9, "n": 2}"#), &named);
        assert_eq!((found.answers, found.ignored), ("same", 1));
    }

    #[test]
    fn a_field_one_service_gives_differently_to_two_calls_of_its_own_is_not_a_difference() {
        let mut base = side(200, r#"{"items": [{"id": 1, "seen": "10:00"}], "total": 5}"#);
        again(&mut base, r#"{"items": [{"id": 1, "seen": "10:01"}], "total": 5}"#);
        assert_eq!(base.unsteady.iter().collect::<Vec<_>>(), ["items[].seen"]);
        assert_eq!(base.times.len(), 2);

        let task = side(200, r#"{"items": [{"id": 1, "seen": "10:02"}], "total": 5}"#);
        let found = compare(&base, &task, &[]);
        assert_eq!((found.answers, found.unsteady.as_slice()), ("unsteady", &["items[].seen".to_string()][..]));

        // A field that holds still and differs is a difference all the same.
        let other = side(200, r#"{"items": [{"id": 1, "seen": "10:02"}], "total": 6}"#);
        let found = compare(&base, &other, &[]);
        assert_eq!((found.answers, found.differences[0].path.as_str()), ("differs", "total"));
        assert_eq!(found.unsteady, ["items[].seen"]);
    }

    #[test]
    fn two_answers_sent_by_hand_are_compared_as_a_run_compares_them() {
        let one = |status: u16, body: &str, cut: bool| json!({ "status": status, "body": body, "cut": cut });
        let said = differ(&json!({
            "base": one(200, r#"{"id": 7, "total": 149.9, "made": "09:00"}"#, false),
            "task": one(200, r#"{"made": "09:01", "total": "149.90", "id": 7.0}"#, false),
            "ignore": ["made"]
        }))
        .unwrap();
        assert_eq!(said["answers"], "differs");
        assert_eq!(said["differences"], json!([{ "path": "total", "base": "149.9", "task": "\"149.90\"" }]));
        assert_eq!(said["ignored"], 1);

        let same = differ(&json!({ "base": one(200, "{}", false), "task": one(200, "{ }", false) })).unwrap();
        assert_eq!(same["answers"], "same");
        // Another status is a difference whatever the bodies say.
        let refused = differ(&json!({ "base": one(404, "{}", false), "task": one(201, "{}", false) })).unwrap();
        assert_eq!(refused["differences"][0], json!({ "path": "status", "base": "404", "task": "201" }));
        // An answer that was cut short is not compared, and that is said.
        let cut = differ(&json!({ "base": one(200, "{\"a\":", true), "task": one(200, "{}", false) })).unwrap();
        assert_eq!(cut["answers"], "unknown");
        assert_eq!(
            cut["note"],
            "The base's answer was cut short where the view stops reading, and the two were not compared."
        );
        assert!(differ(&json!({ "base": one(200, "{}", false) })).is_err(), "both answers are needed");
    }

    #[test]
    fn a_side_of_a_run_gives_the_middle_time_and_the_95th_percentile() {
        let mut one = side(200, "{}");
        again(&mut one, "{}");
        let shown = one.shown();
        assert_eq!(shown["timing"]["count"], 2);
        assert_eq!(shown["timing"]["p50"], 3.5);
        let p95 = shown["timing"]["p95"].as_f64().unwrap();
        assert!((3.9..=4.0).contains(&p95), "{p95}");
        assert!(Side::default().shown()["timing"].is_null(), "no time, no numbers");
    }

    #[test]
    fn answers_that_are_not_json_are_compared_as_text() {
        let found = compare(&side(200, "up\nfast"), &side(200, "up\nslow"), &[]);
        assert_eq!((found.answers, found.differences[0].path.as_str()), ("differs", "line 2"));
        assert_eq!(compare(&side(204, ""), &side(204, " \n"), &[]).answers, "same");
    }

    #[test]
    fn an_answer_too_long_to_hold_is_said_not_to_have_been_compared() {
        let mut long = Side::default();
        let got = Got {
            status: 200,
            reason: "",
            headers: Vec::new(),
            bytes: vec![b'x'; 8],
            cut: true,
            took: Duration::ZERO,
            grpc: None,
        };
        long.take(got, &mut 0);
        let found = compare(&long, &side(200, "x"), &[]);
        assert_eq!(found.answers, "unknown");
        assert!(found.note.unwrap().contains("were not compared"));
    }

    #[test]
    fn a_screen_is_reckoned_by_workers_from_what_each_request_does_in_the_services_own_code() {
        // Six requests of 100 ms, 80 of them the service's own code: one worker does 480 ms of
        // work, two halve it, four are held up by nothing but the slowest request, and eight add nothing.
        let found = by_workers(&[100.0; 6], &[80.0; 6]).unwrap();
        assert_eq!(
            found,
            json!({ "own": 480.0, "longest": 100.0, "workers": [
                { "workers": 1, "about": 480.0 }, { "workers": 2, "about": 240.0 },
                { "workers": 4, "about": 120.0 }, { "workers": 8, "about": 100.0 }
            ] })
        );
        // Requests that only wait hold no worker: one answers the screen as fast as it can be answered.
        let waiting = by_workers(&[100.0, 250.0, 90.0], &[4.0, 6.0, 2.0]).unwrap();
        assert_eq!(waiting["workers"], json!([{ "workers": 1, "about": 250.0 }]));
        assert_eq!(by_workers(&[], &[]), None);
        assert_eq!(by_workers(&[10.0], &[]), None, "a request the service said nothing of is not guessed at");
    }

    #[test]
    fn the_base_is_compared_with_only_on_this_computer() {
        assert_eq!(base_here("localhost:8001").unwrap().authority(), "localhost:8001");
        assert_eq!(base_here("http://127.0.0.1:8001/openapi.json").unwrap().port, 8001);
        assert!(base_here("https://staging.example.com").unwrap_err().to_string().contains("not on this computer"));
        assert!(base_here(" ").unwrap_err().to_string().contains("Give the address"));
    }

    #[test]
    fn a_task_sends_one_set_at_a_time_and_a_run_that_ended_frees_it() {
        let first = Going::begin("measure-test").unwrap();
        assert!(Going::begin("measure-test").is_err());
        assert_eq!(stop(&json!({ "taskId": "measure-test" })).unwrap()["stopped"], true);
        assert!(first.stopped());
        std::mem::drop(first);
        assert_eq!(stop(&json!({ "taskId": "measure-test" })).unwrap()["stopped"], false);
        assert!(Going::begin("measure-test").is_ok());
    }
}
