//! The arithmetic of a measurement: what one load comes to, the middle of several loads, and how
//! the task stands against the base and against the thresholds Google publishes.
//!
//! Nothing here asks a browser anything. It is given what a browser said and works on that, so
//! every rule in it is tried with entries made up for the purpose.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// One of the numbers a load is measured by.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Metric {
    /// When the largest thing on the first screen was drawn (Largest Contentful Paint).
    Lcp,
    /// How much of the screen moved by itself while the page loaded (Cumulative Layout Shift).
    Cls,
    /// For how long the page could not answer a tap or a key (Total Blocking Time).
    Tbt,
    /// When the first text or picture was drawn (First Contentful Paint).
    Fcp,
    /// When the first byte of the page arrived (Time To First Byte).
    Ttfb,
}

impl Metric {
    /// In the order they are shown: the three that are marked on the frames first.
    pub const ALL: [Metric; 5] = [Metric::Lcp, Metric::Cls, Metric::Tbt, Metric::Fcp, Metric::Ttfb];

    pub fn id(self) -> &'static str {
        match self {
            Metric::Lcp => "lcp",
            Metric::Cls => "cls",
            Metric::Tbt => "tbt",
            Metric::Fcp => "fcp",
            Metric::Ttfb => "ttfb",
        }
    }

    /// What Google publishes: up to the first number is good, above the second is poor, between
    /// them the page needs work. Milliseconds, but for the shifts, which have no unit. The pair
    /// for the blocking time is the one Lighthouse marks a phone's load by.
    pub fn thresholds(self) -> (f64, f64) {
        match self {
            Metric::Lcp => (2500.0, 4000.0),
            Metric::Cls => (0.1, 0.25),
            Metric::Tbt => (200.0, 600.0),
            Metric::Fcp => (1800.0, 3000.0),
            Metric::Ttfb => (800.0, 1800.0),
        }
    }

    /// The smallest difference between the task and the base that is called one. Under it two
    /// loads of the very same page differ, so a percentage of it would be a percentage of noise:
    /// 3 ms against 4 ms is a third slower and nothing anybody could tell.
    pub fn least_change(self) -> f64 {
        match self {
            Metric::Cls => 0.01,
            _ => 20.0,
        }
    }

    /// How far apart the loads of one page may lie whatever their middle is. A page that blocks
    /// for 8 ms in one load and 30 in the next is steady, though the one is four times the other.
    fn least_spread(self) -> f64 {
        match self {
            Metric::Cls => 0.02,
            _ => 50.0,
        }
    }

    pub(crate) fn rounded(self, value: f64) -> f64 {
        match self {
            Metric::Cls => (value * 10_000.0).round() / 10_000.0,
            _ => (value * 10.0).round() / 10.0,
        }
    }
}

/// How a number stands against Google's thresholds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Rating {
    Good,
    /// Between the two thresholds: "needs improvement", as Google words it.
    Needs,
    Poor,
}

pub fn rating(metric: Metric, value: f64) -> Rating {
    let (good, poor) = metric.thresholds();
    if value <= good {
        Rating::Good
    } else if value <= poor {
        Rating::Needs
    } else {
        Rating::Poor
    }
}

/// A stretch of time a script held the page for without a pause: a "long task", when it is
/// longer than 50 ms. Milliseconds since the page was asked for.
#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Task {
    pub start: f64,
    pub duration: f64,
}

/// What of a task counts as blocking: all of it past its first 50 ms. A person does not notice a
/// wait shorter than that.
const UNNOTICED: f64 = 50.0;

/// The blocking time of a load: the time, between the first paint and the end of the window, for
/// which the page could not have answered a tap. Each long task gives what it lasted beyond its
/// first 50 ms; of a task that began before the first paint, only what of that fell after it.
pub fn blocking_time(tasks: &[Task], first_paint: f64, end: f64) -> f64 {
    tasks
        .iter()
        .map(|task| {
            let from = (task.start + UNNOTICED).max(first_paint);
            let to = (task.start + task.duration).min(end);
            (to - from).max(0.0)
        })
        .sum()
}

/// One move of the page by itself: what share of the screen moved, and how far.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Shift {
    pub time: f64,
    pub value: f64,
    /// It followed a tap or a key within half a second: the person asked for it, and it is not counted.
    pub input: bool,
    pub sources: Vec<Moved>,
}

/// An element that was moved by a shift, with where it stood before and after.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Moved {
    pub element: Option<Element>,
    pub from: Option<Rect>,
    pub to: Option<Rect>,
}

#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// An element of the measured page, as the script in it described it.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct Element {
    pub tag: String,
    pub id: Option<String>,
    pub classes: Vec<String>,
    pub text: String,
    pub width: f64,
    pub height: f64,
    /// How the element is found again in a page. `None` for one that had left the page by the end of the load.
    pub selector: Option<String>,
}

/// Shifts that follow each other within a second are one burst, and a burst is cut off after five.
const BURST_GAP: f64 = 1000.0;
const BURST_LENGTH: f64 = 5000.0;

/// The shift of a load as Google counts it: the shifts are gathered into bursts, and the
/// heaviest burst is the number. A page that moves a little now and then over a long visit is not
/// charged for all of it at once.
pub fn layout_shift(shifts: &[Shift]) -> f64 {
    let mut counted: Vec<&Shift> = shifts.iter().filter(|shift| !shift.input).collect();
    counted.sort_by(|a, b| a.time.total_cmp(&b.time));
    let (mut worst, mut sum, mut began, mut last) = (0.0f64, 0.0f64, 0.0f64, f64::NEG_INFINITY);
    for shift in counted {
        if shift.time - last >= BURST_GAP || shift.time - began >= BURST_LENGTH {
            (sum, began) = (0.0, shift.time);
        }
        sum += shift.value;
        last = shift.time;
        worst = worst.max(sum);
    }
    worst
}

/// An element that moved, with all the shifts it was part of put together.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Shifted {
    pub element: Option<Element>,
    /// The sum of the shifts it was named in. Several elements share one shift, so these do not add up to the page's number.
    pub sum: f64,
    pub times: usize,
    /// How far it moved in its largest shift, in pixels: to the right and down.
    pub moved: (f64, f64),
    /// When that was, in milliseconds since the page was asked for.
    pub at: f64,
}

/// How many moved elements are named. A page that moves whole names its largest parts.
const MOST_SHIFTED: usize = 5;

/// The elements a load moved, the one that moved most first.
pub fn shifted(shifts: &[Shift]) -> Vec<Shifted> {
    let mut found: Vec<(Shifted, f64)> = Vec::new();
    for shift in shifts.iter().filter(|shift| !shift.input) {
        for source in &shift.sources {
            let key = source.element.as_ref().and_then(|element| element.selector.clone());
            let far = match (source.from, source.to) {
                (Some(from), Some(to)) => (to.x - from.x, to.y - from.y),
                _ => (0.0, 0.0),
            };
            let known = found.iter_mut().find(|(one, _)| {
                // Elements that left the page have no selector, and are told apart by what they were.
                match (&one.element, &source.element) {
                    (Some(a), Some(b)) => a.selector == key && (key.is_some() || a == b),
                    (None, None) => true,
                    _ => false,
                }
            });
            match known {
                Some((one, largest)) => {
                    one.sum += shift.value;
                    one.times += 1;
                    if shift.value > *largest {
                        (*largest, one.moved, one.at) = (shift.value, far, shift.time);
                    }
                }
                None => found.push((
                    Shifted { element: source.element.clone(), sum: shift.value, times: 1, moved: far, at: shift.time },
                    shift.value,
                )),
            }
        }
    }
    let mut found: Vec<Shifted> = found.into_iter().map(|(one, _)| one).collect();
    found.sort_by(|a, b| b.sum.total_cmp(&a.sum));
    found.truncate(MOST_SHIFTED);
    for one in &mut found {
        one.sum = Metric::Cls.rounded(one.sum);
        one.at = one.at.round();
    }
    found
}

/// One number over several loads: each load's own, the middle one, and how far apart they lie.
#[derive(Debug, Clone, PartialEq)]
pub struct Spread {
    /// In the order the loads were made.
    pub values: Vec<f64>,
    pub median: f64,
    pub min: f64,
    pub max: f64,
    /// Whether the loads agree well enough for the middle one to be told (see [`spread`]).
    pub steady: bool,
}

impl Spread {
    pub fn json(&self) -> Value {
        json!({ "values": self.values, "median": self.median, "min": self.min, "max": self.max, "steady": self.steady })
    }
}

/// How far apart the loads may lie, as a share of their middle, and still be called steady.
const STEADY_SHARE: f64 = 0.25;

/// The middle of some loads and their spread. `None` when there are none.
///
/// The middle is the median: one load that went wrong (the computer was busy for a moment) does
/// not move it. Whether the loads are steady is judged the same way: of five loads or more, the
/// fastest and the slowest are set aside, and the rest must lie within a quarter of the middle of
/// each other (or within a small fixed room, for numbers near nothing). When they do not, the
/// computer or the page changed between the loads, and the middle is a guess.
pub fn spread(metric: Metric, values: &[f64]) -> Option<Spread> {
    if values.is_empty() {
        return None;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let half = sorted.len() / 2;
    let median = if sorted.len() % 2 == 1 { sorted[half] } else { (sorted[half - 1] + sorted[half]) / 2.0 };
    let kept = if sorted.len() >= 5 { &sorted[1..sorted.len() - 1] } else { &sorted[..] };
    let apart = kept[kept.len() - 1] - kept[0];
    Some(Spread {
        values: values.iter().map(|value| metric.rounded(*value)).collect(),
        median: metric.rounded(median),
        min: metric.rounded(sorted[0]),
        max: metric.rounded(sorted[sorted.len() - 1]),
        steady: apart <= (median * STEADY_SHARE).max(metric.least_spread()),
    })
}

/// How the task stands against the base in one number.
#[derive(Debug, Clone, PartialEq)]
pub struct Against {
    /// By how many percent of the base the task is worse (above zero) or better (below). `None`
    /// when the base has nothing to take a share of: no blocking at all, no shift at all.
    pub change: Option<f64>,
    /// "worse", "better" or "same".
    pub verdict: &'static str,
    /// Worse than the base by more than was allowed.
    pub over: bool,
    /// Why the verdict may not hold: "unsteady" when either side's loads disagree among
    /// themselves, "overlap" when some load of the one was no worse than some load of the other.
    pub doubt: Option<&'static str>,
}

impl Against {
    pub fn json(&self) -> Value {
        json!({ "change": self.change, "verdict": self.verdict, "over": self.over, "doubt": self.doubt })
    }
}

/// Sets the task against the base. `percent` is how much worse than the base the task may be.
///
/// The two were loaded in turns in one measurement, so whatever else loaded the computer fell on
/// both alike, and their middles are compared with each other and with nothing else.
pub fn against(metric: Metric, base: &Spread, task: &Spread, percent: f64) -> Against {
    let by = task.median - base.median;
    let change = (base.median > 0.0).then(|| (by / base.median * 1000.0).round() / 10.0);
    if by.abs() < metric.least_change() {
        return Against { change, verdict: "same", over: false, doubt: None };
    }
    let worse = by > 0.0;
    let apart = if worse { task.min > base.max } else { task.max < base.min };
    let doubt = match (base.steady && task.steady, apart) {
        (false, _) => Some("unsteady"),
        (true, false) => Some("overlap"),
        (true, true) => None,
    };
    Against {
        change,
        verdict: if worse { "worse" } else { "better" },
        // Against a base that had none of it at all, any amount past the least that counts is over.
        over: worse && change.is_none_or(|change| change > percent),
        doubt,
    }
}

/// The place of the middle value among `values`: the load to take the details of. For an even
/// number of loads, the lower of the two in the middle. `None` when there are none.
pub fn middle_of(values: &[Option<f64>]) -> Option<usize> {
    let mut known: Vec<(usize, f64)> =
        values.iter().enumerate().filter_map(|(at, value)| Some((at, (*value)?))).collect();
    known.sort_by(|a, b| a.1.total_cmp(&b.1));
    known.get(known.len().checked_sub(1)? / 2).map(|(at, _)| *at)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(start: f64, duration: f64) -> Task {
        Task { start, duration }
    }

    #[test]
    fn a_long_task_blocks_for_what_it_lasts_beyond_its_first_fifty_milliseconds() {
        // Two tasks after the first paint: 500 ms blocks for 450, 80 ms for 30.
        assert_eq!(blocking_time(&[task(300.0, 500.0), task(1000.0, 80.0)], 100.0, 5000.0), 480.0);
        // A task of exactly 50 ms, or shorter, blocks nobody.
        assert_eq!(blocking_time(&[task(300.0, 50.0), task(400.0, 12.0)], 100.0, 5000.0), 0.0);
        assert_eq!(blocking_time(&[], 100.0, 5000.0), 0.0);
    }

    #[test]
    fn what_blocked_before_the_first_paint_or_after_the_window_is_not_counted() {
        // Began at 0 and ran to 400; the page first showed something at 300: the 100 ms after that count.
        assert_eq!(blocking_time(&[task(0.0, 400.0)], 300.0, 5000.0), 100.0);
        // Over before the first paint: nobody was waiting for anything yet.
        assert_eq!(blocking_time(&[task(0.0, 200.0)], 300.0, 5000.0), 0.0);
        // Began 10 ms before the first paint: its first 50 ms are unnoticed all the same, so 150 of its 200 count.
        assert_eq!(blocking_time(&[task(290.0, 200.0)], 300.0, 5000.0), 150.0);
        // Still running when the window ended at 1000: counted up to there.
        assert_eq!(blocking_time(&[task(800.0, 600.0)], 100.0, 1000.0), 150.0);
        assert_eq!(blocking_time(&[task(1200.0, 600.0)], 100.0, 1000.0), 0.0);
    }

    fn shift(time: f64, value: f64) -> Shift {
        Shift { time, value, input: false, sources: Vec::new() }
    }

    #[test]
    fn shifts_are_counted_by_their_heaviest_burst() {
        assert_eq!(layout_shift(&[]), 0.0);
        assert_eq!(layout_shift(&[shift(100.0, 0.07)]), 0.07);
        // Two within a second of each other are one burst; one three seconds later is another.
        let two_bursts = [shift(100.0, 0.05), shift(900.0, 0.04), shift(4000.0, 0.06)];
        assert!((layout_shift(&two_bursts) - 0.09).abs() < 1e-9);
        // In whatever order the browser handed them over.
        let mixed = [shift(4000.0, 0.06), shift(900.0, 0.04), shift(100.0, 0.05)];
        assert!((layout_shift(&mixed) - 0.09).abs() < 1e-9);
        // A burst is cut off five seconds after it began, however closely the shifts follow.
        let long: Vec<Shift> = (0..8).map(|n| shift(n as f64 * 900.0, 0.01)).collect();
        assert!((layout_shift(&long) - 0.06).abs() < 1e-9, "six shifts fit into five seconds: {}", layout_shift(&long));
    }

    #[test]
    fn a_shift_the_person_asked_for_is_not_counted() {
        let asked = Shift { input: true, ..shift(100.0, 0.5) };
        assert_eq!(layout_shift(&[asked.clone(), shift(200.0, 0.02)]), 0.02);
        assert!(shifted(&[asked]).is_empty());
    }

    fn element(selector: &str) -> Element {
        Element { tag: "p".into(), selector: Some(selector.into()), ..Element::default() }
    }

    fn moved(selector: &str, from_y: f64, to_y: f64) -> Moved {
        let rect = |y| Some(Rect { x: 20.0, y, width: 300.0, height: 24.0 });
        Moved { element: Some(element(selector)), from: rect(from_y), to: rect(to_y) }
    }

    #[test]
    fn the_elements_that_moved_are_named_the_one_that_moved_most_first() {
        let shifts = [
            Shift { sources: vec![moved("#text", 100.0, 110.0)], ..shift(90.0, 0.01) },
            Shift { sources: vec![moved("#hero", 91.0, 201.0), moved("#text", 110.0, 220.0)], ..shift(700.0, 0.07) },
            Shift { sources: vec![Moved::default()], ..shift(800.0, 0.002) },
        ];
        let found = shifted(&shifts);
        assert_eq!(found.len(), 3);
        // The text moved twice: its shifts are put together, and how far is told of the larger one.
        assert_eq!(found[0].element.as_ref().unwrap().selector.as_deref(), Some("#text"));
        assert_eq!((found[0].sum, found[0].times, found[0].moved, found[0].at), (0.08, 2, (0.0, 110.0), 700.0));
        assert_eq!(found[1].element.as_ref().unwrap().selector.as_deref(), Some("#hero"));
        assert_eq!((found[1].sum, found[1].times), (0.07, 1));
        // What left the page since is still counted, without a name.
        assert_eq!((found[2].element.clone(), found[2].sum), (None, 0.002));

        // More than five are cut to the five that moved most.
        let many: Vec<Shift> = (0..9)
            .map(|n| Shift {
                sources: vec![moved(&format!("#p{n}"), 0.0, 10.0)],
                ..shift(n as f64, 0.01 * (n + 1) as f64)
            })
            .collect();
        let found = shifted(&many);
        assert_eq!(found.len(), 5);
        assert_eq!(found[0].element.as_ref().unwrap().selector.as_deref(), Some("#p8"));
    }

    #[test]
    fn the_middle_of_several_loads_is_their_median() {
        let odd = spread(Metric::Lcp, &[1900.0, 1850.04, 2400.0, 1700.0, 1950.0]).unwrap();
        assert_eq!((odd.median, odd.min, odd.max), (1900.0, 1700.0, 2400.0));
        // Each load's own number stays in the order the loads were made, rounded as it is shown.
        assert_eq!(odd.values, [1900.0, 1850.0, 2400.0, 1700.0, 1950.0]);
        let even = spread(Metric::Lcp, &[100.0, 300.0, 200.0, 400.0]).unwrap();
        assert_eq!(even.median, 250.0);
        assert_eq!(spread(Metric::Cls, &[0.071234, 0.07, 0.0699]).unwrap().median, 0.07);
        assert_eq!(spread(Metric::Lcp, &[]), None);
    }

    #[test]
    fn loads_that_disagree_are_said_to_be_too_far_apart_to_trust() {
        let steady = |values: &[f64]| spread(Metric::Lcp, values).unwrap().steady;
        // One load of five that went wrong is set aside with the fastest: the rest agree.
        assert!(steady(&[1900.0, 1850.0, 5200.0, 1800.0, 1950.0]));
        // Two that went wrong are not: the middle three lie further apart than a quarter of the middle.
        assert!(!steady(&[1900.0, 1850.0, 5200.0, 4100.0, 1950.0]));
        // Of three loads nothing is set aside.
        assert!(steady(&[1900.0, 2000.0, 2300.0]));
        assert!(!steady(&[1900.0, 2000.0, 2600.0]));
        // Near nothing, a quarter of the middle is nothing too: 8 ms and 40 ms of blocking agree.
        assert!(spread(Metric::Tbt, &[8.0, 40.0, 12.0]).unwrap().steady);
        assert!(!spread(Metric::Tbt, &[8.0, 140.0, 12.0]).unwrap().steady);
        assert!(spread(Metric::Cls, &[0.0, 0.015, 0.0]).unwrap().steady);
        assert!(!spread(Metric::Cls, &[0.0, 0.2, 0.1]).unwrap().steady);
    }

    #[test]
    fn a_number_stands_against_googles_thresholds_in_three_steps() {
        assert_eq!(rating(Metric::Lcp, 1900.0), Rating::Good);
        assert_eq!(rating(Metric::Lcp, 2500.0), Rating::Good, "the threshold itself is still good");
        assert_eq!(rating(Metric::Lcp, 2501.0), Rating::Needs);
        assert_eq!(rating(Metric::Lcp, 4000.0), Rating::Needs);
        assert_eq!(rating(Metric::Lcp, 4000.1), Rating::Poor);
        assert_eq!(
            [0.1, 0.11, 0.25, 0.26].map(|value| rating(Metric::Cls, value)),
            [Rating::Good, Rating::Needs, Rating::Needs, Rating::Poor]
        );
        assert_eq!(
            [0.0, 200.0, 201.0, 600.0, 601.0].map(|value| rating(Metric::Tbt, value)),
            [Rating::Good, Rating::Good, Rating::Needs, Rating::Needs, Rating::Poor]
        );
        assert_eq!(serde_json::to_value(Rating::Needs).unwrap(), "needs");
    }

    fn of(metric: Metric, values: &[f64]) -> Spread {
        spread(metric, values).unwrap()
    }

    #[test]
    fn the_task_is_set_against_the_base_by_their_middles() {
        let base = of(Metric::Lcp, &[1600.0, 1580.0, 1640.0]);
        let task = of(Metric::Lcp, &[1900.0, 1880.0, 1930.0]);
        let found = against(Metric::Lcp, &base, &task, 10.0);
        assert_eq!((found.change, found.verdict, found.over, found.doubt), (Some(18.8), "worse", true, None));
        // The same difference under a wider allowance is worse, and allowed.
        assert!(!against(Metric::Lcp, &base, &task, 20.0).over);
        // Faster is never over, whatever the allowance.
        let faster = against(Metric::Lcp, &task, &base, 0.0);
        assert_eq!((faster.change, faster.verdict, faster.over), (Some(-15.8), "better", false));
    }

    #[test]
    fn a_difference_nobody_could_tell_is_called_the_same() {
        // 3 ms against 4 ms is a third slower, and nothing.
        let found =
            against(Metric::Ttfb, &of(Metric::Ttfb, &[3.0, 3.1, 2.9]), &of(Metric::Ttfb, &[4.0, 4.2, 3.9]), 10.0);
        assert_eq!((found.verdict, found.over, found.doubt), ("same", false, None));
        let shifts = against(Metric::Cls, &of(Metric::Cls, &[0.0, 0.0, 0.0]), &of(Metric::Cls, &[0.004; 3]), 10.0);
        assert_eq!((shifts.verdict, shifts.change), ("same", None));
    }

    #[test]
    fn against_a_base_that_had_none_of_it_any_amount_that_counts_is_over() {
        let found =
            against(Metric::Tbt, &of(Metric::Tbt, &[0.0, 0.0, 0.0]), &of(Metric::Tbt, &[450.0, 440.0, 460.0]), 10.0);
        assert_eq!((found.change, found.verdict, found.over), (None, "worse", true));
        let shifts = against(Metric::Cls, &of(Metric::Cls, &[0.0; 3]), &of(Metric::Cls, &[0.07; 3]), 50.0);
        assert!(shifts.over);
    }

    #[test]
    fn a_verdict_is_doubted_when_the_loads_of_the_two_overlap_or_disagree() {
        // The slowest load of the base was slower than the fastest of the task.
        let base = of(Metric::Lcp, &[1600.0, 1580.0, 1900.0]);
        let task = of(Metric::Lcp, &[1890.0, 1880.0, 1930.0]);
        assert_eq!(against(Metric::Lcp, &base, &task, 10.0).doubt, Some("overlap"));
        // The loads of the task disagree among themselves: that is said first.
        let wild = of(Metric::Lcp, &[1900.0, 2600.0, 3900.0]);
        assert!(!wild.steady);
        assert_eq!(
            against(Metric::Lcp, &of(Metric::Lcp, &[1600.0, 1580.0, 1640.0]), &wild, 10.0).doubt,
            Some("unsteady")
        );
    }

    #[test]
    fn the_load_whose_details_are_shown_is_the_one_in_the_middle() {
        assert_eq!(middle_of(&[Some(1900.0), Some(1700.0), Some(2400.0)]), Some(0));
        // A load that has no such number is not the middle one.
        assert_eq!(middle_of(&[None, Some(1700.0), Some(2400.0), Some(1800.0)]), Some(3));
        assert_eq!(middle_of(&[Some(10.0), Some(20.0)]), Some(0), "of two, the lower");
        assert_eq!(middle_of(&[None, None]), None);
        assert_eq!(middle_of(&[]), None);
    }
}
