//! How fast the page of a task loads: what the loads of a page come to.
//!
//! Search engines rank a page by how it loads for the people who visit it: when
//! its largest part is drawn, whether it moves under the reader's finger, and
//! how long it leaves a tap unanswered. A browser says these things about each
//! load of a page. This is what is made of what it says:
//!
//! - **What is measured.** When the first byte came (TTFB), when anything was
//!   drawn (FCP), when the largest thing on the first screen was drawn and what
//!   it is (LCP), how much moved by itself and what (CLS), and for how long
//!   scripts held the page up (TBT). The delay of a real tap (INP) needs a
//!   person who taps; the blocking time stands in for it, as it does in every
//!   laboratory measurement. Beside them: what the page weighed, by kind of
//!   thing, and which of the usual causes it shows (`causes`).
//! - **Loads.** One load says little. Of several loads the middle one is told
//!   with the spread, and loads that disagree are said to (`numbers::spread`).
//! - **Against the base.** Given the loads of the same page of the base, each
//!   number is set against the base's and against nothing else, and the task
//!   may be worse by so many percent before it is marked (`numbers::against`).
//!
//! Nothing here loads a page: `summary` is given loads and works on them.

pub mod causes;
pub mod numbers;

use numbers::{Element, Metric, Shift, Task};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::Duration;

/// By how many percent the task may be worse than the base when nobody says.
pub const USUAL_PERCENT: f64 = 10.0;
/// How long a page must have been quiet for its load to be over: it has loaded, and nothing it
/// asked for is on its way. What a page does a moment after it loaded (a banner, an answer it
/// waited for) is part of how it loads.
pub const QUIET: Duration = Duration::from_millis(2000);
/// A page that never goes quiet is measured up to here.
pub const LOAD_LIMIT: Duration = Duration::from_secs(45);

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
    })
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
                },
                Request {
                    url: "http://localhost:5173/hero.png".into(),
                    kind: Kind::Picture,
                    mime: "image/png".into(),
                    bytes: 812_000,
                    status: 200,
                    failed: false,
                },
            ],
            ..Loaded::default()
        }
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
}
