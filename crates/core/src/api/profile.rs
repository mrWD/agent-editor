//! Which of the project's own functions a request spent its time in.
//!
//! The breakdown of a request (see `breakdown`) ends at "most of it is the
//! service's own code". This says which code. A Python service that was
//! started with "Profile Python code" has a thread of its own that looks,
//! every few milliseconds, at where every other thread stands, and posts what
//! it saw to the core (the sampler is `profile_sampler.py`). The core keeps
//! the last minutes of that, and for a request it knows when it sent it:
//! the samples of that time are the profile of the request.
//!
//! A sample is counted for the innermost function of the project on the
//! stack: the time is that function's own, or a library's that it called, or
//! a wait it stood in. Functions of libraries are not listed: a project can
//! change what it calls and how often, not what a library does inside.
//!
//! Where a thread stands does not say whether it works or waits: a function
//! asleep in `time.sleep`, or waiting for a database inside a driver written
//! in C, looks the same as one that computes. The time of the processor
//! tells them apart. Between two looks the sampler notes how much of it the
//! service used; a look over a stretch the processor sat idle in is a wait,
//! whatever the stack says.
//!
//! Three more things come with the samples, and none of them is in a trace:
//! how long the collector of garbage ran, how busy the processor was, and
//! how regularly the sampler got to look. A sampler that was held up for a
//! good part of a request saw too little of it, and the profile says so
//! rather than give shares nobody should trust.

use anyhow::{Result, anyhow};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use std::sync::{Condvar, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// How long what a service sent is kept, in nanoseconds: a request is asked about right after it.
const KEEP_FOR: u64 = 180 * 1_000_000_000;
/// How many samples of one process are kept at most.
const MOST_SAMPLES: usize = 400_000;
/// The longest body of samples that is read.
pub const MAX_BODY: usize = 16 * 1024 * 1024;
/// How many functions are listed. The rest are counted.
const MOST_LISTED: usize = 25;
/// A request shorter than this has too few samples to say anything of, in milliseconds.
const WORTH_SPLITTING: f64 = 20.0;
/// With fewer looks than this the shares are rough: one look more or less moves them by percents.
const FEW_LOOKS: usize = 40;
/// From this share of a request, one function is worth a sentence of its own.
const ONE_FUNCTION: f64 = 0.4;
/// From this share, the collector of garbage is.
const MUCH_GARBAGE: f64 = 0.15;
/// From this share, the processor was busy for all of the request.
const BUSY: f64 = 0.85;

/// What a thread was doing at its innermost when it was looked at.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Doing {
    /// Running the project's own code.
    Own,
    /// Running a library the project called.
    Lib,
    /// Waiting: for an answer, a lock, a clock.
    Wait,
}

/// One look at one thread: when, what it was doing, and the functions of the project on its stack.
#[derive(Debug, Clone, Deserialize)]
struct Sample(u64, Doing, Vec<(String, String, u32)>);

/// What the sampler of one process posts.
#[derive(Debug, Deserialize)]
struct Posted {
    pid: u64,
    #[serde(default)]
    samples: Vec<Sample>,
    /// When it looked, and the time of the processor the process had used by then. Both in nanoseconds.
    #[serde(default)]
    ticks: Vec<(u64, u64)>,
    /// When the collector of garbage ran, and for how long.
    #[serde(default)]
    collections: Vec<(u64, u64)>,
    /// When this was posted, by the clock of the service.
    #[serde(default)]
    now: Option<u64>,
}

#[derive(Default)]
struct OfProcess {
    samples: VecDeque<Sample>,
    ticks: VecDeque<(u64, u64)>,
    collections: VecDeque<(u64, u64)>,
    /// How far the clock of the service was behind this computer's at each of its last posts,
    /// in nanoseconds; ahead, when below nothing. With the time the post took to get here in it.
    behind: VecDeque<i64>,
}

/// How many posts back the clock of a service is judged by.
const POSTS_JUDGED: usize = 24;
/// A clock this close to this computer's is the same clock: the difference is the post's way here.
const SAME_CLOCK: i64 = 20_000_000;

impl OfProcess {
    /// Notes how the clock of the service stood against this computer's when it posted, and
    /// gives by how much its times are to be moved to be times of this computer.
    ///
    /// A service of this computer goes by the same clock as the editor, and a request is found
    /// among the samples by when the editor sent it. A container has a clock of its own, which
    /// may be a moment off, or seconds after the computer slept. Every post says when it was
    /// made; it arrives a little later than that, never earlier, so the smallest difference of
    /// the last posts is the nearest to how far the clocks are apart.
    fn moved_by(&mut self, posted_at: Option<u64>, arrived: u64) -> i64 {
        let Some(posted_at) = posted_at else { return 0 };
        self.behind.push_back(arrived as i64 - posted_at as i64);
        while self.behind.len() > POSTS_JUDGED {
            self.behind.pop_front();
        }
        let nearest = self.behind.iter().copied().min().unwrap_or(0);
        if nearest.abs() < SAME_CLOCK { 0 } else { nearest }
    }
}

fn now_nanos() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_nanos() as u64)
}

#[derive(Default)]
struct OfTask {
    processes: HashMap<u64, OfProcess>,
    heard: Option<Instant>,
}

#[derive(Default)]
struct Kept {
    tasks: Mutex<HashMap<String, OfTask>>,
    came: Condvar,
}

static KEPT: LazyLock<Kept> = LazyLock::new(Kept::default);

/// Where a task's service posts what its sampler saw.
pub fn address(base: &str, task_id: &str) -> String {
    format!("{base}/profile/{task_id}")
}

/// Whether the service of a task has posted samples lately.
pub fn heard(task_id: &str, within: Duration) -> bool {
    let tasks = KEPT.tasks.lock().unwrap();
    tasks.get(task_id).and_then(|of_task| of_task.heard).is_some_and(|at| at.elapsed() <= within)
}

/// Takes in what a sampler posted. Gives how many samples it was.
pub fn take_in(task_id: &str, body: &[u8]) -> Result<usize> {
    take_in_at(task_id, body, now_nanos())
}

/// The same, for a post that arrived at `arrived`, in nanoseconds since 1970.
fn take_in_at(task_id: &str, body: &[u8], arrived: u64) -> Result<usize> {
    let posted: Posted = serde_json::from_slice(body).map_err(|error| anyhow!("These are not samples: {error}"))?;
    let count = posted.samples.len();
    {
        let mut tasks = KEPT.tasks.lock().unwrap();
        let of_task = tasks.entry(task_id.to_string()).or_default();
        of_task.heard = Some(Instant::now());
        let process = of_task.processes.entry(posted.pid).or_default();
        // The times of a service whose clock is another are made times of this computer.
        let by = process.moved_by(posted.now, arrived);
        let moved = |at: u64| at.saturating_add_signed(by);
        process
            .samples
            .extend(posted.samples.into_iter().map(|Sample(at, doing, stack)| Sample(moved(at), doing, stack)));
        process.ticks.extend(posted.ticks.into_iter().map(|(at, used)| (moved(at), used)));
        process.collections.extend(posted.collections.into_iter().map(|(at, took)| (moved(at), took)));
        // What is older than a request anybody would still ask about is let go.
        let newest = process.ticks.back().map_or(0, |tick| tick.0);
        let oldest = newest.saturating_sub(KEEP_FOR);
        while process.ticks.front().is_some_and(|tick| tick.0 < oldest) {
            process.ticks.pop_front();
        }
        while process.samples.front().is_some_and(|sample| sample.0 < oldest) || process.samples.len() > MOST_SAMPLES {
            process.samples.pop_front();
        }
        while process.collections.front().is_some_and(|one| one.0 < oldest) {
            process.collections.pop_front();
        }
        // A process that is gone, such as one a reload replaced, is let go with what it sent.
        of_task.processes.retain(|_, process| process.ticks.back().is_some_and(|tick| tick.0 + KEEP_FOR >= newest));
    }
    KEPT.came.notify_all();
    Ok(count)
}

/// Forgets everything kept for a task.
pub fn forget(task_id: &str) {
    KEPT.tasks.lock().unwrap().remove(task_id);
}

/// One function of the project, with the time of a request that was counted for it. Times in milliseconds.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Function {
    pub file: String,
    pub name: String,
    pub line: u32,
    /// The time it was the innermost function of the project and the processor was at work: its
    /// own code and the libraries it called.
    pub took: f64,
    /// Of that, its own code alone.
    pub own: f64,
    /// The time it was the innermost function and the processor sat idle: asleep, or waiting
    /// for an answer. Counted apart: a wait costs no processor.
    pub waited: f64,
    /// The time it was anywhere on the stack: itself and everything it called.
    pub with_calls: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Finding {
    /// "one-function", "garbage" or "busy".
    pub kind: &'static str,
    pub text: String,
}

/// The profile of one request.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// The time asked about, in milliseconds: from the request sent to its answer read.
    pub window: f64,
    /// How many times the sampler looked in that time.
    pub looks: usize,
    /// The time the project's own code, or what it called, was running.
    pub working: f64,
    /// The time the project's code stood waiting.
    pub waiting: f64,
    /// The time of the processor the service used.
    pub processor: f64,
    /// How long the collector of garbage ran, and how many times.
    pub garbage: f64,
    pub collections: usize,
    pub functions: Vec<Function>,
    pub more: usize,
    pub findings: Vec<Finding>,
    /// Why the shares should not be leaned on, when they should not.
    pub coarse: Option<String>,
    /// Why the shares are only roughly right, when there were few looks.
    pub rough: Option<String>,
}

fn ms(nanos: f64) -> f64 {
    (nanos / 100_000.0).round() / 10.0
}

/// The profile of the time `from..to` (nanoseconds since 1970) out of what one process sent.
fn of_process(process: &OfProcess, from: u64, to: u64) -> Option<Profile> {
    let ticks: Vec<&(u64, u64)> = process.ticks.iter().filter(|tick| tick.0 >= from && tick.0 <= to).collect();
    let (first, last) = (ticks.first()?, ticks.last()?);
    let window = to.saturating_sub(from) as f64;
    // Each look stands for the stretch of time since the look before it. The looks are not evenly
    // spaced: a thread that computes lets the sampler in less often than one that waits, and
    // counting every look alike would make waiting look longer than it was.
    // With the stretch goes how busy the processor was in it: 1 when the service used all of
    // that time, 0 when it used none.
    let mut stretch_at: HashMap<u64, (f64, f64)> = HashMap::new();
    let mut before: Option<&(u64, u64)> = None;
    for tick in &process.ticks {
        if let Some(before) = before.filter(|before| tick.0 > before.0)
            && tick.0 >= from
            && tick.0 <= to
        {
            let used = tick.1.saturating_sub(before.1) as f64 / (tick.0 - before.0) as f64;
            stretch_at.insert(tick.0, ((tick.0 - before.0.max(from)) as f64, used.clamp(0.0, 1.0)));
        }
        before = Some(tick);
    }
    let even = window / ticks.len() as f64;
    let mut by_function: HashMap<(&str, &str, u32), [f64; 4]> = HashMap::new();
    let (mut working, mut waiting) = (0.0, 0.0);
    for Sample(at, doing, stack) in process.samples.iter().filter(|sample| sample.0 >= from && sample.0 <= to) {
        let Some(innermost) = stack.last() else { continue };
        // A thread seen in a wait waited; any other worked for as much of the stretch as the processor did.
        let (each, used) = stretch_at.get(at).copied().unwrap_or((even, 1.0));
        let busy = if *doing == Doing::Wait { 0.0 } else { used };
        let (worked, waited) = (each * busy, each * (1.0 - busy));
        let entry = by_function.entry((innermost.0.as_str(), innermost.1.as_str(), innermost.2)).or_default();
        entry[0] += worked;
        if *doing == Doing::Own {
            entry[1] += worked;
        }
        entry[2] += waited;
        working += worked;
        waiting += waited;
        // A function that calls itself is on the stack many times and is counted once.
        let mut seen: Vec<&(String, String, u32)> = Vec::new();
        for frame in stack {
            if !seen.contains(&frame) {
                seen.push(frame);
                by_function.entry((frame.0.as_str(), frame.1.as_str(), frame.2)).or_default()[3] += each;
            }
        }
    }
    let mut functions: Vec<Function> = by_function
        .into_iter()
        .map(|((file, name, line), [took, own, waited, with_calls])| Function {
            file: file.to_string(),
            name: name.to_string(),
            line,
            took: ms(took),
            own: ms(own),
            waited: ms(waited),
            with_calls: ms(with_calls),
        })
        .collect();
    functions.sort_by(|a, b| {
        b.took.total_cmp(&a.took).then(b.with_calls.total_cmp(&a.with_calls)).then(a.name.cmp(&b.name))
    });
    let collected: Vec<&(u64, u64)> = process.collections.iter().filter(|one| one.0 >= from && one.0 <= to).collect();
    let garbage: u64 = collected.iter().map(|one| one.1).sum();

    // How regularly the sampler got to look: one long gap hides whatever ran in it.
    let mut gaps: Vec<u64> = ticks.windows(2).map(|pair| pair[1].0 - pair[0].0).collect();
    gaps.push(first.0.saturating_sub(from));
    gaps.push(to.saturating_sub(last.0));
    let longest = gaps.iter().copied().max().unwrap_or(0) as f64;
    let coarse = (longest > (window * 0.25).max(25_000_000.0)).then(|| {
        format!(
            "The sampler was held up for {} ms of these {} ms, so what ran then is not in the shares. That happens when the computer is busy: send the request again.",
            ms(longest),
            ms(window)
        )
    });
    // Few looks are not a fault of anybody's: a short request is over before the sampler has
    // looked often. The same request sent many times with one press is profiled as one.
    let rough = (coarse.is_none() && ticks.len() < FEW_LOOKS).then(|| {
        format!(
            "The sampler looked {} times in these {} ms, so the shares are rough. Send the request 10 or 20 times with one press: the profile is then of all of them together.",
            ticks.len(),
            ms(window)
        )
    });

    let mut profile = Profile {
        window: ms(window),
        looks: ticks.len(),
        working: ms(working),
        waiting: ms(waiting),
        processor: ms(last.1.saturating_sub(first.1) as f64),
        garbage: ms(garbage as f64),
        collections: collected.len(),
        more: functions.len().saturating_sub(MOST_LISTED),
        functions,
        findings: Vec::new(),
        coarse,
        rough,
    };
    profile.findings = findings(&profile);
    profile.functions.truncate(MOST_LISTED);
    Some(profile)
}

fn percent(part: f64, whole: f64) -> u32 {
    if whole <= 0.0 { 0 } else { (part / whole * 100.0).round() as u32 }
}

/// What the numbers of a profile show, by rule.
fn findings(profile: &Profile) -> Vec<Finding> {
    let mut out = Vec::new();
    if profile.window < WORTH_SPLITTING || profile.coarse.is_some() {
        return out;
    }
    if let Some(top) = profile.functions.first().filter(|top| top.took >= profile.window * ONE_FUNCTION) {
        out.push(Finding {
            kind: "one-function",
            text: format!(
                "`{}` in `{}` is {} % of the request: {} ms of {} ms",
                top.name,
                top.file,
                percent(top.took, profile.window),
                top.took,
                profile.window
            ),
        });
    }
    if profile.garbage >= profile.window * MUCH_GARBAGE {
        out.push(Finding {
            kind: "garbage",
            text: format!(
                "The collector of garbage ran {} times and took {} ms, {} % of the request: a great many objects are made and dropped",
                profile.collections,
                profile.garbage,
                percent(profile.garbage, profile.window)
            ),
        });
    }
    if profile.processor >= profile.window * BUSY {
        out.push(Finding {
            kind: "busy",
            text: format!(
                "The processor was busy for {} % of the request: the service did this work itself, it did not wait for it. While it does, a service that answers on one loop answers nobody else",
                percent(profile.processor, profile.window).min(100)
            ),
        });
    }
    out
}

/// Of what the processes of a task sent, the profile of the one that did the work in `from..to`.
fn of_task(of_task: &OfTask, from: u64, to: u64) -> Option<Profile> {
    of_task
        .processes
        .values()
        .filter_map(|process| of_process(process, from, to))
        // The process that answered is the one whose code was seen at work. Another service of
        // the task that stood by, a worker waiting for a job, waits in its own code for all of
        // the time and would look the busiest of all if waiting counted. Only when none of them
        // worked is it the one that used the processor, and then the one that waited.
        .max_by(|a, b| {
            a.working
                .total_cmp(&b.working)
                .then(a.processor.total_cmp(&b.processor))
                .then(a.waiting.total_cmp(&b.waiting))
        })
}

/// The profile of the time `from..to`, waited for at most this long: the sampler posts every
/// quarter of a second, so what it saw at the end of a request comes a moment after the answer.
/// `None` when no sampler of the task covers the time.
pub fn wait(task_id: &str, from: u64, to: u64, patience: Duration) -> Option<Profile> {
    let until = Instant::now() + patience;
    let mut tasks = KEPT.tasks.lock().unwrap();
    loop {
        // Whole once some process has looked after the end of the time asked about.
        let whole = tasks.get(task_id).is_some_and(|of_task| {
            of_task.processes.values().any(|process| process.ticks.back().is_some_and(|tick| tick.0 >= to))
        });
        if whole {
            return tasks.get(task_id).and_then(|kept| of_task(kept, from, to));
        }
        let Some(left) = until.checked_duration_since(Instant::now()) else {
            return tasks.get(task_id).and_then(|kept| of_task(kept, from, to));
        };
        tasks = KEPT.came.wait_timeout(tasks, left).unwrap().0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const MS: u64 = 1_000_000;

    /// What a thread was doing, and the functions of the project on its stack.
    type Seen = Option<(&'static str, Vec<(&'static str, &'static str, u32)>)>;

    /// A sampler that looked every 5 ms from `from` to `to` (milliseconds), and what it saw each time.
    /// The collector of garbage ran once, for 30 ms, from 120.
    fn posted(pid: u64, from: u64, to: u64, saw: &dyn Fn(u64) -> Seen) -> Vec<u8> {
        let mut samples = Vec::new();
        let mut ticks = Vec::new();
        for at in (from..=to).step_by(5) {
            // The processor is busy whenever the project's code is running.
            let busy = saw(at).is_some_and(|(doing, _)| doing != "wait");
            let used = ticks.last().map_or(0, |tick: &serde_json::Value| tick[1].as_u64().unwrap())
                + if busy { 5 * MS } else { 0 };
            ticks.push(json!([at * MS, used]));
            if let Some((doing, stack)) = saw(at) {
                samples.push(json!([at * MS, doing, stack]));
            }
        }
        json!({ "pid": pid, "every": 5, "samples": samples, "ticks": ticks, "collections": [[120 * MS, 30 * MS]] })
            .to_string()
            .into_bytes()
    }

    /// A request from 100 to 300: a quadratic walk for 120 ms, a library under `rows` for 40, a wait for 40.
    fn report(at: u64) -> Seen {
        let handler = ("app.py", "report", 28);
        match at {
            100..=219 => Some(("own", vec![handler, ("app.py", "pairs", 12)])),
            220..=259 => Some(("lib", vec![handler, ("app.py", "rows", 21)])),
            260..=299 => Some(("wait", vec![handler])),
            _ => None,
        }
    }

    #[test]
    fn the_time_of_a_request_is_counted_for_the_innermost_function_of_the_project() {
        let task = "profile-test-functions";
        assert!(!heard(task, Duration::from_secs(60)));
        assert_eq!(take_in(task, &posted(7, 0, 400, &report)).unwrap(), 40);
        assert!(heard(task, Duration::from_secs(60)));
        let found = wait(task, 100 * MS, 300 * MS, Duration::from_millis(10)).unwrap();
        assert_eq!((found.window, found.looks), (200.0, 41));
        let listed: Vec<(&str, f64, f64, f64, f64)> = found
            .functions
            .iter()
            .map(|one| (one.name.as_str(), one.took, one.own, one.waited, one.with_calls))
            .collect();
        // Each look stands for a little under 5 ms: 200 ms over 41 looks.
        assert_eq!(listed[0].0, "pairs");
        assert!((115.0..=122.0).contains(&listed[0].1) && listed[0].1 == listed[0].2, "{listed:?}");
        // The time under `rows` was a library's: it is the function's, and not its own code.
        assert_eq!(listed[1].0, "rows");
        assert!((36.0..=42.0).contains(&listed[1].1) && listed[1].2 == 0.0, "{listed:?}");
        // The handler only waited itself, and had everything else under it.
        assert_eq!((listed[2].0, listed[2].1), ("report", 0.0));
        assert!((36.0..=42.0).contains(&listed[2].3) && listed[2].4 > 190.0, "{listed:?}");
        assert!((150.0..=165.0).contains(&found.working) && (36.0..=42.0).contains(&found.waiting));
        assert_eq!((found.garbage, found.collections), (30.0, 1));
        assert!((155.0..=165.0).contains(&found.processor), "{}", found.processor);
        assert_eq!(found.coarse, None);

        let kinds: Vec<&str> = found.findings.iter().map(|one| one.kind).collect();
        assert_eq!(kinds, ["one-function", "garbage"]);
        assert!(found.findings[0].text.starts_with("`pairs` in `app.py` is "), "{}", found.findings[0].text);
        assert!(
            found.findings[1]
                .text
                .starts_with("The collector of garbage ran 1 times and took 30 ms, 15 % of the request")
        );
        forget(task);
        assert_eq!(wait(task, 100 * MS, 300 * MS, Duration::from_millis(5)), None);
    }

    #[test]
    fn a_service_whose_clock_is_another_has_its_times_made_times_of_this_computer() {
        let task = "profile-test-clock";
        // A container whose clock is three seconds behind: what it saw from 100 to 300 by its own
        // clock happened from 3100 to 3300 by this computer's. Each post says when it was made,
        // and arrives a few milliseconds after that.
        let behind = 3_000;
        let post = |from: u64, to: u64, took: u64| {
            let mut body: serde_json::Value = serde_json::from_slice(&posted(1, from, to, &report)).unwrap();
            body["now"] = json!(to * MS);
            take_in_at(task, body.to_string().as_bytes(), (to + behind + took) * MS).unwrap();
        };
        // The first post was slow on its way, the later ones quick: the quickest says how far the clocks are apart.
        post(0, 50, 40);
        post(55, 200, 2);
        post(205, 400, 9);
        assert_eq!(wait(task, 100 * MS, 300 * MS, Duration::from_millis(5)).map(|found| found.looks), None);
        let found = wait(task, (behind + 102) * MS, (behind + 302) * MS, Duration::from_millis(10)).unwrap();
        assert_eq!(found.functions[0].name, "pairs");
        // All of the walk is there. A look or two at the seam of two posts may count as a wait:
        // this stand-in counts the processor's time anew in each post.
        let walk = &found.functions[0];
        assert!((115.0..=122.0).contains(&(walk.took + walk.waited)), "{walk:?}");
        forget(task);

        // A service of this computer posts a moment after it looked: its times are left as they are.
        let near = "profile-test-same-clock";
        let mut body: serde_json::Value = serde_json::from_slice(&posted(1, 0, 400, &report)).unwrap();
        body["now"] = json!(400 * MS);
        take_in_at(near, body.to_string().as_bytes(), 412 * MS).unwrap();
        assert_eq!(wait(near, 100 * MS, 300 * MS, Duration::from_millis(10)).unwrap().looks, 41);
        forget(near);
    }

    #[test]
    fn a_processor_busy_for_the_whole_request_is_said() {
        let task = "profile-test-busy";
        let all_work = |at: u64| (100..=300).contains(&at).then_some(("own", vec![("calc.py", "walk", 3)]));
        take_in(task, &posted(1, 0, 400, &all_work)).unwrap();
        let found = wait(task, 100 * MS, 300 * MS, Duration::from_millis(10)).unwrap();
        let kinds: Vec<&str> = found.findings.iter().map(|one| one.kind).collect();
        assert_eq!(kinds, ["one-function", "garbage", "busy"]);
        assert!(found.findings[2].text.starts_with("The processor was busy for 100 % of the request"));
        forget(task);
    }

    #[test]
    fn of_several_processes_the_one_that_did_the_work_is_the_one_profiled() {
        let task = "profile-test-processes";
        // The process that watches the files, and the one that answers.
        take_in(task, &posted(1, 0, 400, &|_| None)).unwrap();
        take_in(task, &posted(2, 0, 400, &report)).unwrap();
        let found = wait(task, 100 * MS, 300 * MS, Duration::from_millis(10)).unwrap();
        assert_eq!(found.functions[0].name, "pairs");
        forget(task);
    }

    #[test]
    fn a_service_that_stood_by_waiting_is_not_taken_for_the_one_that_answered() {
        let task = "profile-test-stood-by";
        // A worker of the same task, waiting for a job in its own code from start to end, and the
        // service that answered: it worked for 20 ms of the 200 and waited for the database.
        let stood_by = |_: u64| Some(("wait", vec![("worker.py", "wait_for_job", 8)]));
        let answered = |at: u64| match at {
            100..=119 => Some(("own", vec![("app.py", "report", 28)])),
            120..=299 => Some(("wait", vec![("app.py", "report", 28), ("app.py", "rows", 21)])),
            _ => None,
        };
        take_in(task, &posted(1, 0, 400, &stood_by)).unwrap();
        take_in(task, &posted(2, 0, 400, &answered)).unwrap();
        let found = wait(task, 100 * MS, 300 * MS, Duration::from_millis(10)).unwrap();
        let names: Vec<&str> = found.functions.iter().map(|one| one.name.as_str()).collect();
        assert_eq!(names, ["report", "rows"], "the worker waited longer than the service worked, and is not it");
        forget(task);
    }

    #[test]
    fn a_sampler_that_was_held_up_says_so_and_gives_no_findings() {
        let task = "profile-test-coarse";
        // It looked until 140, then not again until 260: the walk in between was not seen.
        let held_up = |at: u64| if (140..260).contains(&at) { None } else { report(at) };
        let mut body: serde_json::Value = serde_json::from_slice(&posted(1, 0, 400, &held_up)).unwrap();
        let ticks = body["ticks"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|tick| !(141 * MS..260 * MS).contains(&tick[0].as_u64().unwrap()));
        body["ticks"] = json!(ticks.collect::<Vec<_>>());
        take_in(task, body.to_string().as_bytes()).unwrap();
        let found = wait(task, 100 * MS, 300 * MS, Duration::from_millis(10)).unwrap();
        assert!(
            found.coarse.as_deref().unwrap().starts_with("The sampler was held up for 120 ms of these 200 ms"),
            "{:?}",
            found.coarse
        );
        assert_eq!(found.findings, []);
        forget(task);
    }

    #[test]
    fn what_comes_a_moment_after_the_answer_is_waited_for_and_what_is_not_samples_is_refused() {
        let task = "profile-test-wait";
        // The sampler has posted up to 200; the request ended at 300.
        take_in(task, &posted(1, 0, 200, &report)).unwrap();
        let waiting = std::thread::spawn(move || wait("profile-test-wait", 100 * MS, 300 * MS, Duration::from_secs(5)));
        std::thread::sleep(Duration::from_millis(50));
        take_in(task, &posted(1, 205, 400, &report)).unwrap();
        let found = waiting.join().unwrap().expect("told when the rest came");
        assert_eq!(found.looks, 41);
        assert!(take_in(task, b"not json").unwrap_err().to_string().starts_with("These are not samples"));
        // A time nobody sampled has no profile.
        assert_eq!(wait(task, 900 * MS, 950 * MS, Duration::from_millis(5)), None);
        forget(task);
    }
}
