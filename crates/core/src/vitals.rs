//! How fast the page of a task loads, measured in a browser on this computer.
//!
//! Search engines rank a page by how it loads for the people who visit it: when
//! its largest part is drawn, whether it moves under the reader's finger, and
//! how long it leaves a tap unanswered. Those are numbers of a real browser,
//! and the window of the desktop app cannot give them on every system. So the
//! core starts the browser it takes screenshots with (see `shots` and
//! `chrome`), loads the page in it several times, and reads what the browser
//! itself says about each load.
//!
//! - **What is measured.** When the first byte came (TTFB), when anything was
//!   drawn (FCP), when the largest thing on the first screen was drawn and what
//!   it is (LCP), how much moved by itself and what (CLS), and for how long
//!   scripts held the page up (TBT). The delay of a real tap (INP) needs a
//!   person who taps; the blocking time stands in for it, as it does in every
//!   laboratory measurement. Beside them: what the page weighed, by kind of
//!   thing, and which of the usual causes it shows (`causes`).
//! - **Profiles.** A phone (a small screen, a slow network, a slowed
//!   processor) or a desktop (nothing slowed). The numbers of each are said
//!   wherever the profile is offered.
//! - **Loads.** One load says little. The page is loaded several times, each
//!   time in a page that has seen nothing before, and the middle one is told
//!   with the spread; a first load is not counted, since it wakes the browser
//!   and the service up. Loads that disagree are said to (`numbers::spread`).
//! - **Against the base.** With a base running on this computer (the one the
//!   SEO check compares with), the same page of the base is loaded in the same
//!   measurement, in turns with the task's, and who goes first changes with
//!   every round. The times of the two are compared with each other only, and
//!   the task may be worse by so many percent before it is marked.
//!
//! Only the task's own service is loaded, and the base. What their pages ask of
//! other sites is asked, as in any browser: the page is really loaded.
//!
//! What comes after builds on `measure` (one measurement from its asking to
//! its result) and on `last` (what the last one of a task came to).

pub mod causes;
pub mod chrome;
pub mod numbers;

use crate::preview::Target;
use crate::server::AppState;
use crate::shots::find_browser;
use crate::tasks::{Manager, now_ms};
use anyhow::{Result, anyhow, bail};
use chrome::{Chrome, Failed};
use numbers::{Element, Metric, Shift, Task};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

/// How many times a page is loaded when nobody says, and the fewest and the most.
pub const USUAL_LOADS: u64 = 5;
const FEWEST_LOADS: u64 = 3;
const MOST_LOADS: u64 = 9;
/// By how many percent the task may be worse than the base when nobody says.
pub const USUAL_PERCENT: f64 = 10.0;
/// How long a page must have been quiet for its load to be over: it has loaded, and nothing it
/// asked for is on its way. What a page does a moment after it loaded (a banner, an answer it
/// waited for) is part of how it loads.
pub const QUIET: Duration = Duration::from_millis(2000);
/// A page that never goes quiet is measured up to here.
pub const LOAD_LIMIT: Duration = Duration::from_secs(45);
/// What the panel says when no browser is found. The words name what to install.
pub const NEEDS: &str = "Measuring a page needs Chrome, Chromium or Edge on this computer: it is loaded in that browser, without a window. Install one of them and press Measure again.";

/// What a request brought, as the weight of a page is told by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Document,
    Script,
    Style,
    Picture,
    Font,
    #[default]
    Other,
}

impl Kind {
    const ALL: [Kind; 6] = [Kind::Document, Kind::Script, Kind::Style, Kind::Picture, Kind::Font, Kind::Other];
}

/// One request a page made while it loaded.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Request {
    pub url: String,
    pub kind: Kind,
    pub mime: String,
    /// What came over the wire, packed as the server packed it.
    pub bytes: u64,
    pub status: u16,
    pub failed: bool,
    /// When it was asked for, and when the last of its answer came, by the page's own clock (see
    /// [`Loaded::time_requests`]). `None` when the page did not name it: a request of a frame
    /// inside the page, or one that was sent on to another address.
    pub start: Option<f64>,
    pub end: Option<f64>,
}

/// When the page says one of its requests went and came back: in milliseconds since the page
/// was asked for, the clock all the other times of a load are counted by.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Timing {
    pub url: String,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Size {
    pub width: f64,
    pub height: f64,
}

/// The largest thing drawn on the first screen: a picture or a block of text.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Largest {
    pub time: f64,
    /// How much of the screen it covers, in pixels of area.
    pub size: f64,
    /// The address of the picture, when it is one.
    pub url: String,
    pub element: Option<Element>,
}

/// A picture that stands in the page, as the script in the page saw it.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Picture {
    pub url: String,
    pub selector: String,
    /// The page keeps its room before it has come: by `width` and `height`, or by its styles.
    pub room: bool,
    /// It lies over the page, so nothing moves when it comes.
    pub apart: bool,
    pub lazy: bool,
    /// How far down the page it stands, in pixels.
    pub top: f64,
    pub width: f64,
    pub height: f64,
}

/// A font a style sheet of the page declares.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Face {
    pub family: String,
    /// Its `font-display`, as written. Empty when it has none.
    pub display: String,
    pub urls: Vec<String>,
}

/// One load of a page: what the browser said of it and what the script in the page noted.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Loaded {
    pub url: String,
    /// What the server answered for the page itself. 0 when that is not known.
    pub status: u16,
    /// The end of the load, in milliseconds since the page was asked for. All times are counted so.
    pub now: f64,
    /// The page went quiet. `false` when it never did and the load was ended by the limit.
    pub quiet: bool,
    pub viewport: Size,
    pub first_byte: Option<f64>,
    pub first_paint: Option<f64>,
    pub largest: Option<Largest>,
    pub shifts: Vec<Shift>,
    pub tasks: Vec<Task>,
    pub pictures: Vec<Picture>,
    pub fonts: Vec<Face>,
    /// Style sheets of other sites, whose rules a page may not read.
    pub unreadable: u32,
    /// The addresses of what the browser waited for before it drew anything.
    pub blocking: Vec<String>,
    pub requests: Vec<Request>,
    /// When the page's requests went and came back, as the page noted them. Given to the
    /// requests by [`Loaded::time_requests`].
    pub timings: Vec<Timing>,
}

impl Loaded {
    /// One of the numbers of this load. `None` when the browser named none: a page that drew nothing has no first paint.
    pub fn number(&self, metric: Metric) -> Option<f64> {
        match metric {
            Metric::Ttfb => self.first_byte.filter(|time| *time > 0.0),
            Metric::Fcp => self.first_paint,
            Metric::Lcp => self.largest.as_ref().map(|largest| largest.time),
            Metric::Cls => Some(numbers::layout_shift(&self.shifts)),
            Metric::Tbt => self.first_paint.map(|first| numbers::blocking_time(&self.tasks, first, self.now)),
        }
    }

    /// Gives each request the times the page noted for it. The browser tells what was asked for
    /// and what came back, the page when: the two are put together by the address, each time
    /// given once, in the order both were made. The page names an address up to 600 characters,
    /// and without what follows a "#".
    pub fn time_requests(&mut self) {
        let key = |url: &str| url.split('#').next().unwrap_or(url).chars().take(600).collect::<String>();
        let mut noted: HashMap<String, std::collections::VecDeque<Timing>> = HashMap::new();
        for timing in std::mem::take(&mut self.timings) {
            noted.entry(key(&timing.url)).or_default().push_back(timing);
        }
        for request in &mut self.requests {
            if let Some(timing) = noted.get_mut(&key(&request.url)).and_then(|times| times.pop_front()) {
                let start = timing.start.max(0.0);
                // A request that failed may have no end the page could name: it ends where it began.
                (request.start, request.end) = (Some(start), Some(timing.end.max(start)));
            }
        }
    }
}

/// How the network is slowed for a profile.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Network {
    /// How long each answer is held back, in milliseconds.
    pub delay_ms: f64,
    /// How fast an answer comes and a request goes, in kilobits a second.
    pub down_kbit: f64,
    pub up_kbit: f64,
}

/// The conditions a page is loaded under.
#[derive(Debug, Clone, PartialEq)]
pub struct Profile {
    pub id: &'static str,
    pub name: &'static str,
    pub width: u32,
    pub height: u32,
    /// How many pixels of the screen one pixel of the page takes.
    pub scale: f64,
    pub mobile: bool,
    pub network: Option<Network>,
    /// How many times slower the processor is made. 1 leaves it as it is.
    pub cpu: f64,
}

impl Profile {
    /// The two profiles. Their numbers are the ones Lighthouse measures a phone and a desktop
    /// with, so a number from here can be set beside one from there: a mid-priced phone's
    /// screen, the "slow 4G" of Chrome's own tools as it is applied to each request (150 ms of
    /// delay and 1.6 Mbit/s become 562.5 ms and 1.44 Mbit/s), and a processor four times slower.
    pub fn all() -> [Profile; 2] {
        [
            Profile {
                id: "mobile",
                name: "Mobile",
                width: 412,
                height: 823,
                scale: 1.75,
                mobile: true,
                network: Some(Network { delay_ms: 562.5, down_kbit: 1474.56, up_kbit: 675.0 }),
                cpu: 4.0,
            },
            Profile {
                id: "desktop",
                name: "Desktop",
                width: 1350,
                height: 940,
                scale: 1.0,
                mobile: false,
                network: None,
                cpu: 1.0,
            },
        ]
    }

    pub fn of(id: &str) -> Result<Profile> {
        Profile::all()
            .into_iter()
            .find(|profile| profile.id == id)
            .ok_or_else(|| anyhow!("A page is measured as \"mobile\" or as \"desktop\", not as \"{id}\"."))
    }

    /// The conditions in a sentence, with their numbers.
    pub fn says(&self) -> String {
        let screen = format!("a screen {} by {} pixels", self.width, self.height);
        match &self.network {
            Some(network) => format!(
                "A phone: {screen}, a slow 4G network (every answer waits {} ms and then comes at {:.1} Mbit/s) and a processor slowed {} times.",
                network.delay_ms.round(),
                network.down_kbit / 1000.0,
                self.cpu
            ),
            None => format!("A desktop: {screen}, the network and the processor as they are on this computer."),
        }
    }

    fn json(&self) -> Value {
        json!({ "id": self.id, "name": self.name, "says": self.says(), "width": self.width, "height": self.height })
    }
}

/// What the requests of a load weighed, by kind, in the order the kinds are shown.
fn weight(loaded: &Loaded) -> Value {
    let kinds: Vec<Value> = Kind::ALL
        .iter()
        .map(|kind| {
            let of: Vec<&Request> = loaded.requests.iter().filter(|request| request.kind == *kind).collect();
            json!({ "kind": kind, "requests": of.len(), "bytes": of.iter().map(|request| request.bytes).sum::<u64>() })
        })
        .collect();
    json!({
        "requests": loaded.requests.len(),
        "bytes": loaded.requests.iter().map(|request| request.bytes).sum::<u64>(),
        "kinds": kinds,
    })
}

/// How many of the longest tasks of a load are listed.
const MOST_TASKS: usize = 5;
/// How many requests the line of a load names, the earliest first. The rest are counted.
const MOST_ON_LINE: usize = 300;

/// One load on a line of time, by the page's own clock: what it asked for and when, when it was
/// first drawn and when its largest thing was, when it moved and by how much, and when scripts
/// held it up, with the two numbers of this load those make. With the loads of the base, each
/// request is new with the task (no load of the base asked for it) or as before; the task and
/// the base serve at different addresses, so a request of their own service is known by its
/// path. `requests` leaves them out, for a load whose requests are not shown.
fn timeline(load: &Loaded, base: &[Loaded], requests: bool) -> Value {
    let origin = causes::origin_of(load);
    let theirs: HashSet<String> = base
        .iter()
        .flat_map(|other| {
            let origin = causes::origin_of(other);
            other.requests.iter().map(move |request| causes::plain(&causes::shown(&request.url, &origin)).to_string())
        })
        .collect();
    let mut timed: Vec<&Request> = load.requests.iter().filter(|request| requests && request.start.is_some()).collect();
    timed.sort_by(|a, b| a.start.unwrap_or_default().total_cmp(&b.start.unwrap_or_default()));
    let shifts: Vec<&Shift> = load.shifts.iter().filter(|shift| !shift.input).collect();
    let largest = load.largest.as_ref().map(|largest| largest.time);
    // The line reaches as far as the last thing on it.
    let end = timed
        .iter()
        .filter_map(|request| request.end)
        .chain(load.first_paint)
        .chain(largest)
        .chain(shifts.iter().map(|shift| shift.time))
        .chain(load.tasks.iter().map(|task| task.start + task.duration))
        .fold(0.0, f64::max);
    let untimed = if requests { load.requests.len() - timed.len() } else { 0 };
    let more = timed.len().saturating_sub(MOST_ON_LINE);
    timed.truncate(MOST_ON_LINE);
    let listed: Vec<Value> = timed
        .iter()
        .map(|request| {
            let name = causes::shown(&request.url, &origin);
            let against =
                (!base.is_empty()).then(|| if theirs.contains(causes::plain(&name)) { "before" } else { "new" });
            json!({
                "name": name, "kind": request.kind, "bytes": request.bytes, "status": request.status,
                "failed": request.failed, "against": against,
                "start": request.start.unwrap_or_default().round(), "end": request.end.unwrap_or_default().round(),
            })
        })
        .collect();
    let moved: Vec<Value> = shifts
        .iter()
        .map(|shift| json!({ "time": shift.time.round(), "value": Metric::Cls.rounded(shift.value) }))
        .collect();
    let held: Vec<Value> = load
        .tasks
        .iter()
        .map(|task| json!({ "start": task.start.round(), "duration": task.duration.round() }))
        .collect();
    json!({
        "firstPaint": load.first_paint.map(f64::round),
        "largest": largest.map(f64::round),
        "end": end.round(),
        "requests": listed,
        "untimed": untimed,
        "more": more,
        "shifts": moved,
        "tasks": held,
        "blocking": load.number(Metric::Tbt).map(|value| Metric::Tbt.rounded(value)),
        "shift": load.number(Metric::Cls).map(|value| Metric::Cls.rounded(value)),
    })
}

/// The middle load of several by one number: the load the details are taken from.
fn middle(loads: &[Loaded], metric: Metric) -> Option<&Loaded> {
    let values: Vec<Option<f64>> = loads.iter().map(|load| load.number(metric)).collect();
    numbers::middle_of(&values).map(|at| &loads[at])
}

/// The largest thing of the middle load, with in how many of the loads it was the same element.
fn largest_of(loads: &[Loaded]) -> Value {
    let Some(largest) = middle(loads, Metric::Lcp).and_then(|load| load.largest.as_ref()) else { return Value::Null };
    let selector = |one: &Largest| one.element.as_ref().and_then(|element| element.selector.clone());
    let named: Vec<&Largest> = loads.iter().filter_map(|load| load.largest.as_ref()).collect();
    let same = named.iter().filter(|other| selector(other) == selector(largest)).count();
    json!({
        "time": largest.time.round(), "size": largest.size, "url": largest.url, "element": largest.element,
        "same": same, "of": named.len(),
    })
}

/// What several loads of a page come to: the middle of each number with its spread, and the
/// details of the load in the middle. With loads of the base, each number is set against the
/// base's, and each cause is marked as new with the task or as it was before.
pub fn summary(task: &[Loaded], base: &[Loaded], percent: f64) -> Value {
    let mut metrics = serde_json::Map::new();
    for metric in Metric::ALL {
        let values = |loads: &[Loaded]| loads.iter().filter_map(|load| load.number(metric)).collect::<Vec<f64>>();
        let mine = numbers::spread(metric, &values(task));
        let theirs = numbers::spread(metric, &values(base));
        let said = match &mine {
            None => Value::Null,
            Some(mine) => {
                let mut said = mine.json();
                said["rating"] = json!(numbers::rating(metric, mine.median));
                said["base"] = theirs.as_ref().map_or(Value::Null, numbers::Spread::json);
                said["against"] = theirs
                    .as_ref()
                    .map_or(Value::Null, |theirs| numbers::against(metric, theirs, mine, percent).json());
                said
            }
        };
        metrics.insert(metric.id().to_string(), said);
    }
    // The details are those of one load that really happened: the one in the middle by each number.
    let by_largest = middle(task, Metric::Lcp).or(task.first());
    let by_shift = middle(task, Metric::Cls);
    let by_blocking = middle(task, Metric::Tbt);
    let tasks = by_blocking.map_or(Value::Null, |load| {
        let first = load.first_paint.unwrap_or_default();
        let mut counted: Vec<&Task> = load.tasks.iter().filter(|task| task.start + task.duration > first).collect();
        let count = counted.len();
        counted.sort_by(|a, b| b.duration.total_cmp(&a.duration));
        counted.truncate(MOST_TASKS);
        let longest: Vec<Value> = counted
            .iter()
            .map(|task| json!({ "start": task.start.round(), "duration": task.duration.round() }))
            .collect();
        json!({ "count": count, "longest": longest })
    });
    let mut found = by_largest.map(causes::of).unwrap_or_default();
    let base_middle = middle(base, Metric::Lcp).or(base.first());
    let fixed = match base_middle {
        Some(theirs) => causes::set_against(&mut found, &causes::of(theirs)),
        None => Vec::new(),
    };
    let limited = task.iter().filter(|load| !load.quiet).count();
    let mut notes: Vec<String> = Vec::new();
    if let Some(status) = by_largest.map(|load| load.status).filter(|status| *status >= 400) {
        notes
            .push(format!("The server answered {status} for this page: what was measured is the page of that answer."));
    }
    if limited > 0 {
        notes.push(format!(
            "In {limited} of {} loads the page never went quiet, and the load was ended after {} seconds.",
            task.len(),
            LOAD_LIMIT.as_secs()
        ));
    }
    if let Some(unread) = by_largest.map(|load| load.unreadable).filter(|unread| *unread > 0) {
        let fonts = by_largest.is_some_and(|load| load.requests.iter().any(|request| request.kind == Kind::Font));
        if fonts {
            notes.push(format!(
                "{unread} style {} from other sites, which keep their rules to themselves: whether the fonts they bring say `font-display` could not be checked.",
                if unread == 1 { "sheet comes" } else { "sheets come" }
            ));
        }
    }
    json!({
        "status": by_largest.map_or(0, |load| load.status),
        "metrics": metrics,
        "largest": largest_of(task),
        "shifted": by_shift.map(|load| numbers::shifted(&load.shifts)).unwrap_or_default(),
        "tasks": tasks,
        "weight": by_largest.map_or(Value::Null, weight),
        "causes": found,
        "fixed": fixed,
        "notes": notes,
        "baseWeight": base_middle.map_or(Value::Null, weight),
        "baseLargest": largest_of(base),
        // The line of time is of the load the weight and the causes are told of: the middle one by its largest paint.
        "timeline": by_largest.map_or(Value::Null, |load| timeline(load, base, true)),
        "baseTimeline": base_middle.map_or(Value::Null, |load| timeline(load, &[], false)),
    })
}

// ---------- one measurement ----------

/// What a measurement is asked to do.
#[derive(Debug, Clone, PartialEq)]
pub struct Ask {
    /// The page, as the Preview has it: `/pricing?plan=1`.
    pub path: String,
    pub profile: Profile,
    pub loads: u64,
    /// `false` leaves the base out even when one is known.
    pub compare: bool,
}

impl Ask {
    fn read(params: &Value) -> Result<Ask> {
        let loads = params.get("loads").and_then(Value::as_u64).unwrap_or(USUAL_LOADS);
        if !(FEWEST_LOADS..=MOST_LOADS).contains(&loads) {
            bail!("A page is loaded {FEWEST_LOADS} to {MOST_LOADS} times: fewer say little, more take long.");
        }
        Ok(Ask {
            path: crate::preview::page_path(text(params, "path")?)?,
            profile: Profile::of(params.get("profile").and_then(Value::as_str).unwrap_or("mobile"))?,
            loads,
            compare: params.get("compare").and_then(Value::as_bool).unwrap_or(true),
        })
    }
}

/// A measurement that is going: the word that ends it, and what it is doing now.
pub struct Run {
    stop: AtomicBool,
    doing: Mutex<Value>,
}

impl Run {
    fn new() -> Run {
        Run { stop: AtomicBool::new(false), doing: Mutex::new(Value::Null) }
    }
}

/// The measurement that is going, by its task, and why the last one of a task gave nothing.
static GOING: LazyLock<Mutex<HashMap<String, Arc<Run>>>> = LazyLock::new(Default::default);
static FAILED: LazyLock<Mutex<HashMap<String, String>>> = LazyLock::new(Default::default);

/// Holds the one place there is for a measurement. When it is dropped another can begin.
struct Going {
    task_id: String,
    run: Arc<Run>,
}

impl Going {
    /// One measurement at a time on this computer: two would slow each other's pages down.
    fn begin(task_id: &str) -> Result<Going> {
        let mut going = GOING.lock().unwrap();
        if going.contains_key(task_id) {
            bail!("The page of this task is being measured already. Wait for it, or stop it.");
        }
        if !going.is_empty() {
            bail!(
                "A page of another task is being measured. Two at once would slow each other down: wait for it, or stop it there."
            );
        }
        let run = Arc::new(Run::new());
        going.insert(task_id.to_string(), run.clone());
        FAILED.lock().unwrap().remove(task_id);
        Ok(Going { task_id: task_id.to_string(), run })
    }
}

impl Drop for Going {
    fn drop(&mut self) {
        GOING.lock().unwrap().remove(&self.task_id);
    }
}

/// Where loads come from: a browser, or, for the tests that drive a whole core from outside, a
/// file of loads written beforehand (`AE_VITALS_STAND_IN`).
enum Loads {
    Browser(Box<Chrome>),
    Canned(PathBuf),
}

impl Loads {
    /// One load. `counted` is which counted load of its side it is; `None` for the one that warms up.
    async fn one(
        &mut self,
        of_base: bool,
        counted: Option<u64>,
        url: &str,
        profile: &Profile,
        stop: &AtomicBool,
    ) -> Result<Loaded, Failed> {
        match self {
            Loads::Browser(browser) => browser.load(url, profile, stop).await,
            Loads::Canned(file) => canned(file, of_base, counted, url, stop).await,
        }
    }

    async fn close(self) {
        if let Loads::Browser(browser) = self {
            browser.close().await;
        }
    }
}

/// A load read from the stand-in's file: `{ "task": [<load>, …], "base": [<load>, …], "waitMs": 0 }`.
/// Each side's loads are handed out in turn, and again from the first when they run out; a side
/// that has none is a service nothing answers at. `waitMs` is how long each load takes.
async fn canned(
    file: &Path,
    of_base: bool,
    counted: Option<u64>,
    url: &str,
    stop: &AtomicBool,
) -> Result<Loaded, Failed> {
    let said =
        std::fs::read_to_string(file).map_err(|_| anyhow!("The stand-in for the browser has no file to read."))?;
    let said: Value = serde_json::from_str(&said).map_err(|_| anyhow!("The stand-in's file cannot be read."))?;
    let wait = Duration::from_millis(said["waitMs"].as_u64().unwrap_or(0));
    let began = Instant::now();
    while began.elapsed() < wait {
        if stop.load(Ordering::Relaxed) {
            return Err(Failed::Stopped);
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let loads = said[if of_base { "base" } else { "task" }].as_array().cloned().unwrap_or_default();
    if loads.is_empty() {
        return Err(Failed::Unanswered("net::ERR_CONNECTION_REFUSED".into()));
    }
    let at = counted.unwrap_or(0) as usize % loads.len();
    let mut loaded: Loaded =
        serde_json::from_value(loads[at].clone()).map_err(|_| anyhow!("A load of the stand-in cannot be read."))?;
    // The loads are written without an address: they are of whatever page was asked for.
    let origin = url.split('/').take(3).collect::<Vec<_>>().join("/");
    let whole = |address: &mut String| {
        if address.starts_with('/') {
            *address = format!("{origin}{address}");
        }
    };
    loaded.url = url.to_string();
    loaded.requests.iter_mut().for_each(|request| whole(&mut request.url));
    loaded.pictures.iter_mut().for_each(|picture| whole(&mut picture.url));
    loaded.blocking.iter_mut().for_each(&whole);
    loaded.fonts.iter_mut().flat_map(|face| face.urls.iter_mut()).for_each(&whole);
    if let Some(largest) = &mut loaded.largest {
        whole(&mut largest.url);
    }
    Ok(loaded)
}

/// What the rounds of a measurement gathered.
#[derive(Default)]
struct Gathered {
    task: Vec<Loaded>,
    base: Vec<Loaded>,
    /// Why the base was left out, when it was known and could not be loaded.
    base_silent: Option<String>,
    stopped: bool,
    /// Why the rounds ended before they were all made.
    broke: Option<String>,
}

/// What the browser said when it could not get a page, as a reason a person can act on.
fn unanswered(why: &str, authority: &str) -> String {
    match why {
        "net::ERR_CONNECTION_REFUSED" | "net::ERR_EMPTY_RESPONSE" | "net::ERR_CONNECTION_RESET" => {
            format!("Nothing answers at {authority}")
        }
        other => format!("The browser could not load the page at {authority} ({other})"),
    }
}

/// Loads the page of the task, and of the base when there is one, in rounds. Says what it is
/// doing before each load.
async fn rounds(
    loads: &mut Loads,
    task: &Target,
    base: Option<&Target>,
    ask: &Ask,
    run: &Run,
    say: &(dyn Fn(Value) + Send + Sync),
) -> Result<Gathered> {
    let mut gathered = Gathered::default();
    let url = |target: &Target| format!("{}{}", target.origin(), ask.path);
    let mut base = base;
    let all = |with_base: bool| (ask.loads + 1) * if with_base { 2 } else { 1 };
    let mut done = 0u64;
    let stop = &run.stop;

    // A load that is not counted: the browser draws its first page slower than its later ones, and a
    // dev server builds a page the first time it is asked for it.
    say(json!({ "done": done, "of": all(base.is_some()), "base": false, "warming": true }));
    match loads.one(false, None, &url(task), &ask.profile, stop).await {
        Ok(_) => done += 1,
        Err(Failed::Stopped) => {
            bail!("The measurement was stopped before a load was counted, so there is nothing to show.")
        }
        Err(Failed::Unanswered(why)) => {
            bail!("{}. Start the service, or show another address in the Preview.", unanswered(&why, &task.authority()))
        }
        Err(Failed::Broken(why)) => return Err(why),
    }
    if let Some(target) = base {
        say(json!({ "done": done, "of": all(true), "base": true, "warming": true }));
        match loads.one(true, None, &url(target), &ask.profile, stop).await {
            Ok(_) => done += 1,
            Err(Failed::Stopped) => {
                bail!("The measurement was stopped before a load was counted, so there is nothing to show.")
            }
            Err(Failed::Unanswered(why)) => {
                gathered.base_silent = Some(format!(
                    "{}, where the base should run, so the page was measured without it.",
                    unanswered(&why, &target.authority())
                ));
                base = None;
            }
            Err(Failed::Broken(why)) => return Err(why),
        }
    }

    'rounds: for round in 0..ask.loads {
        // The task first in one round, the base first in the next: whatever else loads the computer falls on both alike.
        let order: &[bool] = match (base.is_some(), round % 2) {
            (false, _) => &[false],
            (true, 0) => &[false, true],
            (true, _) => &[true, false],
        };
        for &of_base in order {
            if stop.load(Ordering::Relaxed) {
                gathered.stopped = true;
                break 'rounds;
            }
            let target = match (of_base, base) {
                (true, Some(base)) => base,
                _ => task,
            };
            say(json!({
                "done": done, "of": all(base.is_some()), "base": of_base, "warming": false,
                "load": round + 1, "loads": ask.loads,
            }));
            match loads.one(of_base, Some(round), &url(target), &ask.profile, stop).await {
                Ok(loaded) if of_base => gathered.base.push(loaded),
                Ok(loaded) => gathered.task.push(loaded),
                Err(Failed::Stopped) => {
                    gathered.stopped = true;
                    break 'rounds;
                }
                Err(Failed::Unanswered(why)) => {
                    let whose = if of_base { ", where the base runs," } else { "" };
                    gathered.broke = Some(format!(
                        "{}{whose} any more. The measurement ended there.",
                        unanswered(&why, &target.authority())
                    ));
                    break 'rounds;
                }
                Err(Failed::Broken(why)) => return Err(why),
            }
            done += 1;
        }
    }
    // Only whole rounds are counted: a load of the one without its turn of the other was made
    // under conditions the other never saw.
    if base.is_some() {
        let whole = gathered.task.len().min(gathered.base.len());
        gathered.task.truncate(whole);
        gathered.base.truncate(whole);
    }
    if gathered.task.is_empty() {
        bail!(match gathered.broke {
            Some(why) => why,
            None => "The measurement was stopped before a load was counted, so there is nothing to show.".to_string(),
        });
    }
    Ok(gathered)
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

fn kept(manager: &Manager, key: &str) -> Option<String> {
    manager.store().setting(key).ok().flatten().filter(|value| !value.trim().is_empty())
}

fn percent_key(project_id: &str) -> String {
    format!("project.{project_id}.vitals.percent")
}

fn last_key(task_id: &str) -> String {
    format!("task.{task_id}.vitals.last")
}

/// By how many percent the pages of a project may be worse than the base.
pub fn percent_of(manager: &Manager, project_id: &str) -> f64 {
    kept(manager, &percent_key(project_id)).and_then(|said| said.parse::<f64>().ok()).unwrap_or(USUAL_PERCENT)
}

/// What the last measurements of a task came to, by profile: `{ "mobile": <result> | null,
/// "desktop": <result> | null }`. Each result says which page it is of.
pub fn last(manager: &Manager, task_id: &str) -> Value {
    let said = kept(manager, &last_key(task_id)).and_then(|said| serde_json::from_str::<Value>(&said).ok());
    let said = said.unwrap_or_default();
    json!({ "mobile": said.get("mobile"), "desktop": said.get("desktop") })
}

/// Measures one page of a task from the asking to the result, and keeps the result as the task's
/// last for its profile. Starts a browser and stops it; so it takes as long as the loads take.
pub async fn measure(state: &AppState, task_id: &str, ask: &Ask, run: &Run) -> Result<Value> {
    let relay = state
        .previews
        .state(task_id)
        .ok_or_else(|| anyhow!("Show the app in the Preview first: there is no page to measure."))?;
    let target = Target::parse(&relay.target)?;
    measure_at(&state.manager, state.previews.tools(), task_id, &target, ask, run).await
}

/// The same for a service whose address is known without the Preview showing it.
async fn measure_at(
    manager: &Manager,
    tools: &crate::tools::Tools,
    task_id: &str,
    target: &Target,
    ask: &Ask,
    run: &Run,
) -> Result<Value> {
    let (_, project_id) = crate::runner::place_of(manager, task_id)?;
    let browser = find_browser(tools).ok_or_else(|| anyhow!(NEEDS))?;
    let percent = percent_of(manager, &project_id);

    // The base is the one the SEO check compares pages with.
    let (said, from) = crate::seo::base_said(manager, task_id, &project_id);
    let mut base_state = json!({ "state": "none" });
    let base = match (ask.compare && !said.is_empty()).then(|| crate::seo::base_target(&said, target)) {
        Some(Ok(base)) => Some(base),
        Some(Err(why)) => {
            base_state = json!({ "state": "refused", "address": said.trim(), "note": why.to_string(), "from": from });
            None
        }
        None => None,
    };

    let started = Instant::now();
    let mut loads = match &tools.vitals {
        Some(file) => Loads::Canned(file.clone()),
        None => Loads::Browser(Box::new(Chrome::start(&browser, manager.data_dir()).await?)),
    };
    let told = |mut doing: Value| {
        doing["taskId"] = json!(task_id);
        doing["profile"] = json!(ask.profile.id);
        *run.doing.lock().unwrap() = doing.clone();
        manager.broadcast("vitals.progress", doing);
    };
    let gathered = rounds(&mut loads, target, base.as_ref(), ask, run, &told).await;
    // The browser is stopped whatever came of the loads.
    loads.close().await;
    let gathered = gathered?;

    if let Some(base) = &base {
        base_state = match &gathered.base_silent {
            Some(note) => json!({ "state": "silent", "address": base.authority(), "note": note, "from": from }),
            None => json!({ "state": "compared", "address": base.authority(), "note": null, "from": from }),
        };
    }
    let mut result = summary(&gathered.task, &gathered.base, percent);
    // What the base's page weighed and what its largest thing was stand with the rest about the base.
    if let Some(fields) = result.as_object_mut() {
        base_state["weight"] = fields.remove("baseWeight").unwrap_or_default();
        base_state["largest"] = fields.remove("baseLargest").unwrap_or_default();
        base_state["timeline"] = fields.remove("baseTimeline").unwrap_or_default();
    }
    for (name, value) in [
        ("path", json!(ask.path)),
        ("profile", ask.profile.json()),
        ("browser", json!(browser.name)),
        ("address", json!(target.authority())),
        ("at", json!(now_ms())),
        ("took", json!(started.elapsed().as_millis() as u64)),
        ("asked", json!(ask.loads)),
        ("loads", json!(gathered.task.len())),
        ("stopped", json!(gathered.stopped)),
        ("broke", json!(gathered.broke)),
        ("percent", json!(percent)),
        ("quiet", json!(QUIET.as_millis() as u64)),
        ("limit", json!(LOAD_LIMIT.as_millis() as u64)),
        ("base", base_state),
    ] {
        result[name] = value;
    }
    let mut both = last(manager, task_id);
    both[ask.profile.id] = result.clone();
    manager.store().set_setting(&last_key(task_id), Some(&both.to_string()))?;
    Ok(result)
}

/// How often a check that waits for its turn to measure looks whether the place is free.
const TURN_EVERY: Duration = Duration::from_millis(500);
/// How long it waits at most. A measurement takes two minutes at its longest, and a project
/// keeps a handful of them.
const TURN_PATIENCE: Duration = Duration::from_secs(20 * 60);

/// Measures one page of a task for a line of "Done when": at the address the site of the task
/// is known to be served at, whether or not the Preview shows it, and in its turn. One page is
/// measured at a time on this computer, so a check waits for whoever measures now, a person in
/// the Preview or another check, and does not fail for it. `stop` ends the wait and the
/// measurement. What it measured is kept as the task's last for the profile, as a measurement
/// started in the Preview is, and the Preview is told.
pub(crate) async fn measure_in_turn(
    manager: &Manager,
    tools: &crate::tools::Tools,
    task_id: &str,
    target: &Target,
    ask: &Ask,
    stop: &AtomicBool,
) -> Result<Value> {
    let began = Instant::now();
    let going = loop {
        if stop.load(Ordering::Relaxed) {
            bail!("The check was stopped while it waited for its turn to measure.");
        }
        match Going::begin(task_id) {
            Ok(going) => break going,
            Err(_) if began.elapsed() < TURN_PATIENCE => tokio::time::sleep(TURN_EVERY).await,
            Err(why) => bail!("{why} It did not end in {} minutes.", TURN_PATIENCE.as_secs() / 60),
        }
    };
    let outcome = {
        let measuring = measure_at(manager, tools, task_id, target, ask, &going.run);
        tokio::pin!(measuring);
        loop {
            tokio::select! {
                outcome = &mut measuring => break outcome,
                () = tokio::time::sleep(Duration::from_millis(100)) => {
                    if stop.load(Ordering::Relaxed) {
                        going.run.stop.store(true, Ordering::Relaxed);
                    }
                }
            }
        }
    };
    let problem = outcome.as_ref().err().map(|why| format!("{why:#}"));
    if let Some(problem) = &problem {
        FAILED.lock().unwrap().insert(task_id.to_string(), problem.clone());
    }
    let said = json!({ "taskId": task_id, "profile": ask.profile.id, "problem": problem });
    // Free before it is said to be over: whoever hears that may start the next one at once.
    drop(going);
    manager.broadcast("vitals.done", said);
    outcome
}

/// The commands of the speed part of the Preview.
///
/// - `vitals.get { taskId }` gives `{ browser, needs, base, baseFrom, percent, loads: { usual, fewest, most },
///   profiles: [{ id, name, says }], going, problem, last: { mobile, desktop } }`. `going` is what a
///   measurement that runs is doing (as `vitals.progress` says it), `problem` why the last one gave nothing.
/// - `vitals.set { taskId, percent }` keeps, for the project, by how many percent a page may be worse than the base.
/// - `vitals.run { taskId, path, profile?, loads?, compare? }` starts a measurement and answers at once.
///   What it is doing comes as `vitals.progress { taskId, profile, done, of, base, warming, load, loads }`,
///   and its end as `vitals.done { taskId, profile, problem }`; the result is then in `vitals.get`.
/// - `vitals.stop { taskId }` ends the measurement of a task after the load it is at, which is given up.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = state.manager.clone();
    let task_id = text(params, "taskId")?.to_string();
    let (_, project_id) = crate::runner::place_of(&manager, &task_id)?;
    match method {
        "vitals.get" => {
            let browser = find_browser(state.previews.tools());
            let (base, from) = crate::seo::base_said(&manager, &task_id, &project_id);
            let going = GOING.lock().unwrap().get(&task_id).map(|run| run.doing.lock().unwrap().clone());
            Ok(json!({
                "browser": browser.as_ref().map(|browser| browser.name.clone()),
                "needs": browser.is_none().then_some(NEEDS),
                "base": base,
                "baseFrom": (!base.is_empty()).then_some(from),
                "percent": percent_of(&manager, &project_id),
                "loads": { "usual": USUAL_LOADS, "fewest": FEWEST_LOADS, "most": MOST_LOADS },
                "profiles": Profile::all().iter().map(Profile::json).collect::<Vec<_>>(),
                "going": going,
                "problem": FAILED.lock().unwrap().get(&task_id),
                "last": last(&manager, &task_id),
            }))
        }
        "vitals.set" => {
            let percent =
                params.get("percent").and_then(Value::as_f64).filter(|percent| (0.0..=500.0).contains(percent));
            let percent = percent.ok_or_else(|| anyhow!("The allowance is a number of percent from 0 to 500."))?;
            manager.store().set_setting(&percent_key(&project_id), Some(&percent.to_string()))?;
            Ok(json!({}))
        }
        "vitals.run" => {
            let ask = Ask::read(params)?;
            // Said now, not from a measurement nobody waits for: what cannot begin at all.
            if find_browser(state.previews.tools()).is_none() {
                bail!(NEEDS);
            }
            if state.previews.state(&task_id).is_none() {
                bail!("Show the app in the Preview first: there is no page to measure.");
            }
            let going = Going::begin(&task_id)?;
            let state = state.clone();
            // It goes on by itself: a window that is closed or loaded anew finds it going, or done.
            tokio::spawn(async move {
                let outcome = measure(&state, &going.task_id, &ask, &going.run).await;
                let problem = outcome.err().map(|why| format!("{why:#}"));
                if let Some(problem) = &problem {
                    FAILED.lock().unwrap().insert(going.task_id.clone(), problem.clone());
                }
                let said = json!({ "taskId": going.task_id, "profile": ask.profile.id, "problem": problem });
                // Free before it is said to be over: whoever hears that may start the next one at once.
                let manager = state.manager.clone();
                drop(going);
                manager.broadcast("vitals.done", said);
            });
            Ok(json!({ "started": true }))
        }
        "vitals.stop" => {
            let found = GOING.lock().unwrap().get(&task_id).cloned();
            if let Some(run) = &found {
                run.stop.store(true, Ordering::Relaxed);
            }
            Ok(json!({ "stopped": found.is_some() }))
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use numbers::{Moved, Rect};

    /// A load of a page with a picture as its largest thing, as a browser would report it.
    fn load(largest: f64, shift: f64, long_task: f64) -> Loaded {
        let hero = Element {
            tag: "img".into(),
            selector: Some("#hero".into()),
            width: 480.0,
            height: 300.0,
            ..Element::default()
        };
        Loaded {
            url: "http://localhost:5173/tea".into(),
            status: 200,
            now: largest + 3000.0,
            quiet: true,
            viewport: Size { width: 412.0, height: 823.0 },
            first_byte: Some(570.0),
            first_paint: Some(largest - 200.0),
            largest: Some(Largest {
                time: largest,
                size: 144_000.0,
                url: "http://localhost:5173/hero.png".into(),
                element: Some(hero.clone()),
            }),
            shifts: (shift > 0.0)
                .then(|| Shift {
                    time: largest + 400.0,
                    value: shift,
                    input: false,
                    sources: vec![Moved {
                        element: Some(hero),
                        from: Some(Rect::default()),
                        to: Some(Rect { y: 110.0, ..Rect::default() }),
                    }],
                })
                .into_iter()
                .collect(),
            tasks: (long_task > 0.0)
                .then_some(Task { start: largest + 100.0, duration: long_task })
                .into_iter()
                .collect(),
            requests: vec![
                Request {
                    url: "http://localhost:5173/tea".into(),
                    kind: Kind::Document,
                    mime: "text/html".into(),
                    bytes: 1244,
                    status: 200,
                    failed: false,
                    start: Some(0.0),
                    end: Some(600.0),
                },
                Request {
                    url: "http://localhost:5173/hero.png".into(),
                    kind: Kind::Picture,
                    mime: "image/png".into(),
                    bytes: 812_000,
                    status: 200,
                    failed: false,
                    start: Some(700.0),
                    end: Some(largest - 50.0),
                },
            ],
            ..Loaded::default()
        }
    }

    #[test]
    fn the_browser_tells_what_was_asked_for_and_the_page_when() {
        let request = |url: &str| Request { url: url.into(), ..Request::default() };
        let timing = |url: &str, start: f64, end: f64| Timing { url: url.into(), start, end };
        let mut loaded = Loaded {
            requests: vec![
                request("http://localhost:5173/tea#top"),
                request("http://localhost:5173/app.js"),
                request("http://localhost:5173/me"),
                request("http://localhost:5173/me"),
                // Sent on to another address: the page names the one it asked for, so this one has no times.
                request("http://localhost:5173/new-place.png"),
                request("http://localhost:5173/gone.css"),
            ],
            timings: vec![
                timing("http://localhost:5173/tea", 0.0, 600.4),
                timing("http://localhost:5173/me", 900.0, 1300.0),
                timing("http://localhost:5173/app.js", 610.0, 1270.0),
                timing("http://localhost:5173/me", 1500.0, 1700.0),
                timing("http://localhost:5173/old-place.png", 700.0, 900.0),
                // A request that failed: the page names no end for it.
                timing("http://localhost:5173/gone.css", 620.0, 0.0),
            ],
            ..Loaded::default()
        };
        loaded.time_requests();
        let times: Vec<(Option<f64>, Option<f64>)> =
            loaded.requests.iter().map(|request| (request.start, request.end)).collect();
        assert_eq!(
            times,
            [
                (Some(0.0), Some(600.4)),
                (Some(610.0), Some(1270.0)),
                // The same address twice: each time once, in the order both were made.
                (Some(900.0), Some(1300.0)),
                (Some(1500.0), Some(1700.0)),
                (None, None),
                (Some(620.0), Some(620.0)),
            ]
        );
        assert!(loaded.timings.is_empty(), "what the page noted is given away");
    }

    #[test]
    fn the_middle_load_is_laid_on_a_line_of_time_with_what_the_task_asked_for_new() {
        let mut task = [load(1900.0, 0.07, 500.0), load(1700.0, 0.07, 480.0), load(2400.0, 0.0, 520.0)];
        // The middle load by its largest paint asks for one more thing, which no load of the base asks for.
        task[0].requests.push(Request {
            url: "http://localhost:5173/policy.json".into(),
            kind: Kind::Other,
            bytes: 300,
            status: 200,
            start: Some(1650.0),
            end: Some(2170.4),
            ..Request::default()
        });
        // One the page did not time is counted, not drawn.
        task[0].requests.push(Request { url: "http://localhost:5173/frame.html".into(), ..Request::default() });
        let mut base = [load(1600.0, 0.0, 0.0), load(1580.0, 0.0, 0.0), load(1640.0, 0.0, 0.0)];
        // The base serves elsewhere: its page and picture are the same ones by their paths.
        for one in &mut base {
            one.url = one.url.replace("5173", "5174");
            for request in &mut one.requests {
                request.url = request.url.replace("5173", "5174");
            }
        }
        let found = summary(&task, &base, USUAL_PERCENT);
        let line = &found["timeline"];
        let named: Vec<(&str, &str, f64, f64)> = line["requests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|one| {
                (
                    one["name"].as_str().unwrap(),
                    one["against"].as_str().unwrap(),
                    one["start"].as_f64().unwrap(),
                    one["end"].as_f64().unwrap(),
                )
            })
            .collect();
        assert_eq!(
            named,
            [
                ("/tea", "before", 0.0, 600.0),
                ("/hero.png", "before", 700.0, 1850.0),
                ("/policy.json", "new", 1650.0, 2170.0)
            ]
        );
        assert_eq!(line["requests"][2]["kind"], "other");
        assert_eq!((line["untimed"].as_u64(), line["more"].as_u64()), (Some(1), Some(0)));
        // The numbers of this one load, and its moments: drawn, largest, moved, held up.
        assert_eq!((line["firstPaint"].as_f64(), line["largest"].as_f64()), (Some(1700.0), Some(1900.0)));
        assert_eq!(line["shifts"], json!([{ "time": 2300.0, "value": 0.07 }]));
        assert_eq!(line["tasks"], json!([{ "start": 2000.0, "duration": 500.0 }]));
        assert_eq!((line["blocking"].as_f64(), line["shift"].as_f64()), (Some(450.0), Some(0.07)));
        // It reaches to the last thing on it: the end of the long task.
        assert_eq!(line["end"], 2500.0);

        // The base's middle load gives its moments, not its requests.
        let theirs = &found["baseTimeline"];
        assert_eq!((theirs["largest"].as_f64(), theirs["requests"].as_array().map(Vec::len)), (Some(1600.0), Some(0)));
        assert_eq!(theirs["shifts"], json!([]));
        // Without a base no request is new or old.
        assert_eq!(summary(&task, &[], USUAL_PERCENT)["timeline"]["requests"][0]["against"], Value::Null);
    }

    #[test]
    fn each_number_of_a_load_is_read_off_what_the_browser_said() {
        let one = load(1900.0, 0.07, 500.0);
        assert_eq!(one.number(Metric::Ttfb), Some(570.0));
        assert_eq!(one.number(Metric::Fcp), Some(1700.0));
        assert_eq!(one.number(Metric::Lcp), Some(1900.0));
        assert_eq!(one.number(Metric::Cls), Some(0.07));
        assert_eq!(one.number(Metric::Tbt), Some(450.0));
        // A page that drew nothing has no first paint, and so no blocking time either: nobody waited to tap it.
        let blank = Loaded { first_paint: None, largest: None, ..one };
        assert_eq!(
            (blank.number(Metric::Fcp), blank.number(Metric::Lcp), blank.number(Metric::Tbt)),
            (None, None, None)
        );
        assert_eq!(blank.number(Metric::Cls), Some(0.07), "what moved is known all the same");
    }

    #[test]
    fn several_loads_come_to_their_middle_with_the_details_of_the_load_in_the_middle() {
        let loads = [load(1900.0, 0.07, 500.0), load(1700.0, 0.07, 480.0), load(2400.0, 0.0, 520.0)];
        let found = summary(&loads, &[], USUAL_PERCENT);
        let lcp = &found["metrics"]["lcp"];
        assert_eq!(lcp["median"], 1900.0);
        assert_eq!((lcp["min"].as_f64(), lcp["max"].as_f64()), (Some(1700.0), Some(2400.0)));
        assert_eq!(lcp["rating"], "good");
        assert_eq!(lcp["values"], json!([1900.0, 1700.0, 2400.0]));
        // No base: nothing to set it against.
        assert_eq!((&lcp["base"], &lcp["against"]), (&Value::Null, &Value::Null));
        assert_eq!(found["metrics"]["tbt"]["median"], 450.0);
        assert_eq!(found["metrics"]["tbt"]["rating"], "needs");
        assert_eq!(found["metrics"]["cls"]["median"], 0.07);

        assert_eq!(found["largest"]["element"]["selector"], "#hero");
        assert_eq!((found["largest"]["time"].as_f64(), found["largest"]["same"].as_u64()), (Some(1900.0), Some(3)));
        assert_eq!(found["shifted"][0]["element"]["selector"], "#hero");
        assert_eq!(found["shifted"][0]["moved"], json!([0.0, 110.0]));
        assert_eq!(found["tasks"], json!({ "count": 1, "longest": [{ "start": 2000.0, "duration": 500.0 }] }));
        assert_eq!(found["weight"]["bytes"], 813_244);
        assert_eq!(found["weight"]["kinds"][3], json!({ "kind": "picture", "requests": 1, "bytes": 812_000 }));
        assert_eq!(found["causes"][0]["kind"], "picture.format");
        assert_eq!(found["causes"][0]["items"][0]["against"], Value::Null);
        assert_eq!(found["status"], 200);
        assert_eq!(found["notes"], json!([]));
    }

    #[test]
    fn against_the_base_every_number_says_how_much_worse_and_whether_that_is_allowed() {
        let task = [load(1900.0, 0.07, 500.0), load(1880.0, 0.07, 480.0), load(1930.0, 0.07, 520.0)];
        let mut base = [load(1600.0, 0.0, 0.0), load(1580.0, 0.0, 0.0), load(1640.0, 0.0, 0.0)];
        // The picture of the base is a WebP: the task brought the PNG.
        for one in &mut base {
            one.requests[1].mime = "image/webp".into();
        }
        let found = summary(&task, &base, 10.0);
        let lcp = &found["metrics"]["lcp"];
        assert_eq!(lcp["base"]["median"], 1600.0);
        assert_eq!(lcp["against"], json!({ "change": 18.8, "verdict": "worse", "over": true, "doubt": null }));
        // The base had no blocking and no shift at all: any amount is over, with no percentage to say.
        assert_eq!(
            found["metrics"]["tbt"]["against"],
            json!({ "change": null, "verdict": "worse", "over": true, "doubt": null })
        );
        assert_eq!(found["metrics"]["cls"]["against"]["over"], true);
        // The first byte came as fast from both.
        assert_eq!(found["metrics"]["ttfb"]["against"]["verdict"], "same");
        assert_eq!(found["causes"][0]["items"][0]["against"], "new");
        assert_eq!(found["baseWeight"]["bytes"], 813_244);
        assert_eq!(found["baseLargest"]["time"], 1600.0);

        // Under a wider allowance the same loads are worse, and allowed.
        assert_eq!(summary(&task, &base, 25.0)["metrics"]["lcp"]["against"]["over"], false);
    }

    #[test]
    fn a_page_that_answered_with_an_error_or_never_went_quiet_is_said_so() {
        let mut loads = [load(1900.0, 0.0, 0.0), load(1900.0, 0.0, 0.0), load(1900.0, 0.0, 0.0)];
        for one in &mut loads {
            one.status = 404;
        }
        loads[2].quiet = false;
        let found = summary(&loads, &[], USUAL_PERCENT);
        assert_eq!(
            found["notes"],
            json!([
                "The server answered 404 for this page: what was measured is the page of that answer.",
                "In 1 of 3 loads the page never went quiet, and the load was ended after 45 seconds."
            ])
        );
    }

    #[test]
    fn a_page_that_drew_nothing_has_no_number_where_the_browser_named_none() {
        let blank = Loaded { first_paint: None, largest: None, ..load(1900.0, 0.0, 0.0) };
        let found = summary(&[blank.clone(), blank.clone(), blank], &[], USUAL_PERCENT);
        assert_eq!(found["metrics"]["lcp"], Value::Null);
        assert_eq!(found["metrics"]["tbt"], Value::Null);
        assert_eq!(found["metrics"]["cls"]["median"], 0.0);
        assert_eq!(found["largest"], Value::Null);
        assert_eq!(found["weight"]["requests"], 2, "what it weighed is known all the same");
    }

    #[test]
    fn the_profiles_say_their_own_numbers() {
        let [mobile, desktop] = Profile::all();
        assert_eq!(
            mobile.says(),
            "A phone: a screen 412 by 823 pixels, a slow 4G network (every answer waits 563 ms and then comes at 1.5 Mbit/s) and a processor slowed 4 times."
        );
        assert_eq!(
            desktop.says(),
            "A desktop: a screen 1350 by 940 pixels, the network and the processor as they are on this computer."
        );
        assert_eq!(Profile::of("desktop").unwrap(), desktop);
        assert!(Profile::of("tablet").unwrap_err().to_string().contains("\"mobile\" or as \"desktop\""));
    }

    #[test]
    fn what_to_measure_is_read_with_care() {
        let ask =
            Ask::read(&json!({ "path": "/tea?a=1", "profile": "desktop", "loads": 3, "compare": false })).unwrap();
        assert_eq!((ask.path.as_str(), ask.profile.id, ask.loads, ask.compare), ("/tea?a=1", "desktop", 3, false));
        let usual = Ask::read(&json!({ "path": "/" })).unwrap();
        assert_eq!((usual.profile.id, usual.loads, usual.compare), ("mobile", USUAL_LOADS, true));
        let refused = |params: Value| Ask::read(&params).unwrap_err().to_string();
        assert!(refused(json!({ "path": "/", "loads": 2 })).contains("3 to 9 times"));
        assert!(refused(json!({ "path": "/", "loads": 10 })).contains("3 to 9 times"));
        assert!(refused(json!({ "path": "//example.com" })).contains("not a page of the app"));
        assert!(refused(json!({})).contains("Missing parameter: path"));
    }

    #[test]
    fn one_page_is_measured_at_a_time_on_this_computer() {
        let first = Going::begin("vitals-test-a").unwrap();
        assert!(Going::begin("vitals-test-a").err().unwrap().to_string().contains("being measured already"));
        assert!(Going::begin("vitals-test-b").err().unwrap().to_string().contains("another task"));
        drop(first);
        assert!(Going::begin("vitals-test-b").is_ok());
    }

    #[test]
    fn the_selector_of_an_element_is_made_as_the_preview_makes_it() {
        // An element named in the measured page is looked for in the frames of the Preview by its
        // selector, so both scripts have to write the same one: the function is held to the same text.
        let function = |script: &str| {
            // A checkout on Windows ends its lines the Windows way.
            let script = &script.replace("\r\n", "\n");
            let from = script.find("  function selectorOf(el) {").expect("the script has the function");
            let to = script[from..].find("\n  }\n").expect("the function ends") + from;
            script[from..to].to_string()
        };
        assert_eq!(function(chrome::PAGE_SCRIPT), function(include_str!("preview_page.js")));
    }

    #[test]
    fn why_a_page_could_not_be_loaded_is_said_in_words_to_act_on() {
        assert_eq!(unanswered("net::ERR_CONNECTION_REFUSED", "localhost:5173"), "Nothing answers at localhost:5173");
        assert_eq!(
            unanswered("net::ERR_NAME_NOT_RESOLVED", "localhost:5173"),
            "The browser could not load the page at localhost:5173 (net::ERR_NAME_NOT_RESOLVED)"
        );
    }
}
