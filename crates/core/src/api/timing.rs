//! The times of a request sent many times, in a few numbers.
//!
//! One time says little: a service on this computer answers in a few
//! milliseconds, and the computer itself moves that by as much. Sent many
//! times, a request has a middle time (the 50th percentile) and a time that
//! only one sending in twenty is slower than (the 95th). Both are read off the
//! times as they came, sorted, between the two closest of them where a
//! percentile falls between two: the way a spreadsheet and NumPy reckon it, so
//! the middle of an even number of times is the mean of the two in the middle.
//!
//! With few times the 95th percentile lies close to the slowest one: of five,
//! it is four fifths of the way from the fourth to the fifth. It is not
//! made up for what was not measured.

use serde::Serialize;

/// The times of one request at one service, in milliseconds.
#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Timing {
    /// How many times were counted.
    pub count: usize,
    pub min: f64,
    pub p50: f64,
    pub p95: f64,
    pub max: f64,
}

/// The `share` percentile of times that are sorted from the fastest, between the two closest
/// where it falls between two. `None` when there are no times.
pub fn percentile(sorted: &[f64], share: f64) -> Option<f64> {
    let last = sorted.len().checked_sub(1)?;
    let at = share.clamp(0.0, 1.0) * last as f64;
    let (low, high) = (at.floor() as usize, at.ceil() as usize);
    let part = at - low as f64;
    Some(round(sorted[low] + (sorted[high] - sorted[low]) * part))
}

/// A time with one sign after the point, as every time of the view is given.
fn round(ms: f64) -> f64 {
    (ms * 10.0).round() / 10.0
}

/// The few numbers of some times. A time that is no number is left out; `None` when none is left.
pub fn of(times: &[f64]) -> Option<Timing> {
    let mut sorted: Vec<f64> = times.iter().copied().filter(|time| time.is_finite()).collect();
    sorted.sort_by(f64::total_cmp);
    Some(Timing {
        count: sorted.len(),
        min: *sorted.first()?,
        p50: percentile(&sorted, 0.5)?,
        p95: percentile(&sorted, 0.95)?,
        max: *sorted.last()?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_middle_time_and_the_95th_percentile_are_read_between_the_two_closest_times() {
        let found = of(&[50.0, 10.0, 40.0, 20.0, 30.0]).unwrap();
        assert_eq!(found, Timing { count: 5, min: 10.0, p50: 30.0, p95: 48.0, max: 50.0 });
        // An even number of times has the mean of the two in the middle as its middle.
        let even = of(&[40.0, 10.0, 30.0, 20.0]).unwrap();
        assert_eq!((even.p50, even.p95), (25.0, 38.5));
    }

    #[test]
    fn twenty_one_times_have_a_95th_percentile_short_of_the_slowest() {
        let times: Vec<f64> = (1..=21).map(f64::from).collect();
        let found = of(&times).unwrap();
        assert_eq!((found.p50, found.p95, found.max), (11.0, 20.0, 21.0));
        // One slow sending in a hundred barely moves the 95th percentile; the slowest says it.
        let mut hundred: Vec<f64> = vec![12.0; 99];
        hundred.push(900.0);
        let found = of(&hundred).unwrap();
        assert_eq!((found.p50, found.p95, found.max), (12.0, 12.0, 900.0));
    }

    #[test]
    fn one_time_is_all_of_them_and_no_time_is_no_numbers() {
        assert_eq!(of(&[7.2]).unwrap(), Timing { count: 1, min: 7.2, p50: 7.2, p95: 7.2, max: 7.2 });
        assert_eq!(of(&[]), None);
        assert_eq!(of(&[f64::NAN]), None, "what is no number is left out");
        assert_eq!(of(&[f64::NAN, 3.0]).unwrap().count, 1);
        assert_eq!(percentile(&[1.0, 2.0], 2.0), Some(2.0), "a share past the whole is the whole");
    }
}
