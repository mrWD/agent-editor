//! A budget over a set of requests: a line of "Done when" that a machine checks.
//!
//! A change that made a screen faster stays made only while somebody looks.
//! So what was measured by hand once is written down as a check, beside the
//! project's lint and tests: the set is sent to the task's service and to the
//! one that runs the base, and the check passes when what was asked of it
//! holds.
//!
//! Three things can be asked:
//!
//! - **the answers are those of the base**: the surest of the three, and on
//!   by default;
//! - **no request makes more queries than in the base**: a number that does
//!   not move with the load of the computer. It needs both services to send
//!   traces, and fails in words when they do not;
//! - **no request is more than so many percent slower than the base**. Time
//!   on a busy computer is noise, so this one is measured against the base
//!   in the same run, turn by turn, never against a number written down,
//!   and a difference under a millisecond is not held against anybody.
//!
//! A budget is kept as one line a person can read, the way a command is.

use super::measure;
use crate::tasks::Manager;
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};

/// How many rounds a budget sends its set in: enough for a middle time, short enough for a check.
const ROUNDS: u64 = 3;
/// A request this much slower in the task than in the base is slower for no reason worth a failure.
const NOT_WORTH_IT: f64 = 1.0;
/// How many requests a failure names. The rest are counted.
const MOST_NAMED: usize = 5;

/// What is asked of a set of requests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Budget {
    /// The name of the set.
    pub set: String,
    pub answers: bool,
    pub queries: bool,
    /// How many percent slower than the base a request may be. `None` when time is not asked about.
    pub slower: Option<u32>,
}

impl Budget {
    /// The budget as the one line it is kept as.
    pub fn written(&self) -> String {
        let mut asked = Vec::new();
        if self.answers {
            asked.push("answers as the base".to_string());
        }
        if self.queries {
            asked.push("no more queries than the base".to_string());
        }
        if let Some(percent) = self.slower {
            asked.push(format!("at most {percent} % slower than the base"));
        }
        format!("requests \"{}\": {}", self.set, asked.join(", "))
    }

    /// Reads the line back.
    pub fn read(line: &str) -> Result<Budget> {
        let unread = || anyhow!("This is not a budget over a set of requests: {line}");
        let rest = line.trim().strip_prefix("requests \"").ok_or_else(unread)?;
        let (set, asked) = rest.rsplit_once("\": ").ok_or_else(unread)?;
        let mut budget = Budget { set: set.to_string(), answers: false, queries: false, slower: None };
        for part in asked.split(", ") {
            match part.trim() {
                "answers as the base" => budget.answers = true,
                "no more queries than the base" => budget.queries = true,
                other => {
                    let percent = other
                        .strip_prefix("at most ")
                        .and_then(|rest| rest.strip_suffix(" % slower than the base"))
                        .and_then(|number| number.trim().parse::<u32>().ok())
                        .ok_or_else(unread)?;
                    budget.slower = Some(percent);
                }
            }
        }
        budget.sound()?;
        Ok(budget)
    }

    /// A budget asks at least one thing, of a set that has a name.
    pub fn sound(&self) -> Result<()> {
        if self.set.trim().is_empty() || self.set.contains('\n') {
            bail!("A budget is over a set of requests: name the set");
        }
        if !self.answers && !self.queries && self.slower.is_none() {
            bail!("A budget asks at least one thing of its set");
        }
        if self.slower.is_some_and(|percent| percent > 1000) {
            bail!("How much slower a request may be is between 0 and 1000 percent");
        }
        Ok(())
    }

    /// What the check is called in the list.
    pub fn title(&self) -> String {
        format!("Requests of \"{}\" against the base", self.set)
    }
}

fn median(times: &[f64]) -> Option<f64> {
    let mut sorted: Vec<f64> = times.to_vec();
    sorted.sort_by(f64::total_cmp);
    match sorted.len() {
        0 => None,
        count if count % 2 == 1 => Some(sorted[count / 2]),
        count => Some((sorted[count / 2 - 1] + sorted[count / 2]) / 2.0),
    }
}

fn ms(time: f64) -> String {
    if time >= 9.95 { format!("{} ms", time.round()) } else { format!("{time:.1} ms") }
}

fn times_of(side: &Value) -> Vec<f64> {
    side["times"].as_array().into_iter().flatten().filter_map(Value::as_f64).collect()
}

/// "GET /a, GET /b and 3 more": the requests a failure is about.
fn named(names: &[String]) -> String {
    let shown = names.iter().take(MOST_NAMED).cloned().collect::<Vec<_>>().join(", ");
    match names.len().saturating_sub(MOST_NAMED) {
        0 => shown,
        more => format!("{shown} and {more} more"),
    }
}

/// Judges how a set went against what was asked of it. Gives whether it holds, and what there
/// is to read: a line for each request, then the verdict.
pub fn judge(budget: &Budget, went: &Value) -> (bool, String) {
    let mut lines = Vec::new();
    let against = went["against"].as_str().unwrap_or("the base");
    lines.push(format!(
        "\"{}\" was sent to the task ({}) and to the base ({against}), {} rounds, the two taking turns to go first.",
        budget.set,
        went["address"].as_str().unwrap_or_default(),
        went["rounds"].as_u64().unwrap_or(0)
    ));
    lines.push(String::new());

    let (mut unanswered, mut differ, mut uncompared) = (Vec::new(), Vec::new(), Vec::new());
    let (mut more_queries, mut untraced, mut slower) = (Vec::new(), Vec::new(), Vec::new());
    for row in went["rows"].as_array().into_iter().flatten() {
        let word = |name: &str| row[name].as_str().unwrap_or_default();
        // A request of GraphQL goes by what it asks.
        let name = match row["name"].as_str() {
            Some(asked) => asked.to_string(),
            None => format!("{} {}", word("method"), word("path")),
        };
        let (base, task) = (&row["base"], &row["task"]);
        let mut said = Vec::new();
        if let Some(problem) = task["problem"].as_str().or(base["problem"].as_str()) {
            unanswered.push(name.clone());
            lines.push(format!("{name}: {problem}"));
            continue;
        }
        let (before, after) = (median(&times_of(base)), median(&times_of(task)));
        if let (Some(before), Some(after)) = (before, after) {
            said.push(format!("base {}, task {}", ms(before), ms(after)));
            if let Some(percent) = budget.slower {
                let allowed = before * (1.0 + f64::from(percent) / 100.0);
                if after > allowed && after - before > NOT_WORTH_IT {
                    slower.push(format!("{name} ({} -> {})", ms(before), ms(after)));
                }
            }
        }
        match row["answers"].as_str() {
            Some("same") => said.push("answers the same".into()),
            Some("unsteady") => said.push("answers the same but for what changes by itself".into()),
            Some("differs") => {
                let first = &row["differences"][0];
                let place = match first["path"].as_str() {
                    Some("") | None => "the answer".to_string(),
                    Some(path) => path.to_string(),
                };
                let side = |value: &Value| value.as_str().unwrap_or("nothing").to_string();
                said.push(format!(
                    "answers differ ({place}: {} in the base, {} in the task)",
                    side(&first["base"]),
                    side(&first["task"])
                ));
                differ.push(name.clone());
            }
            _ => {
                said.push("answers not compared".into());
                uncompared.push(name.clone());
            }
        }
        match (base["split"]["queries"].as_u64(), task["split"]["queries"].as_u64()) {
            (Some(before), Some(after)) => {
                said.push(match before == after {
                    true => format!("{after} queries"),
                    false => format!("{before} -> {after} queries"),
                });
                if after > before {
                    more_queries.push(format!("{name} ({before} -> {after})"));
                }
            }
            _ => untraced.push(name.clone()),
        }
        lines.push(format!("{name}: {}", said.join("; ")));
    }
    for skipped in went["skipped"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        lines.push(format!("{skipped}: not sent, it changes data"));
    }
    lines.push(String::new());

    let mut failures = Vec::new();
    if let Some(broke) = went["broke"].as_str() {
        failures.push(broke.to_string());
    }
    if !unanswered.is_empty() {
        failures.push(format!("{} got no answer: {}", count(unanswered.len(), "request"), named(&unanswered)));
    }
    if budget.answers {
        if !differ.is_empty() {
            failures.push(format!(
                "{} from the base: {}",
                if differ.len() == 1 {
                    "1 answer differs".to_string()
                } else {
                    format!("{} answers differ", differ.len())
                },
                named(&differ)
            ));
        }
        if !uncompared.is_empty() {
            failures.push(format!(
                "The answers of {} could not be compared: {}",
                count(uncompared.len(), "request"),
                named(&uncompared)
            ));
        }
    }
    if budget.queries {
        if !more_queries.is_empty() {
            failures.push(format!(
                "{} more queries than in the base: {}",
                if more_queries.len() == 1 {
                    "1 request makes".to_string()
                } else {
                    format!("{} requests make", more_queries.len())
                },
                named(&more_queries)
            ));
        }
        if !untraced.is_empty() {
            failures.push(format!(
                "How many queries {} cannot be told: the task's service and the base must both send traces (\"Trace requests\" in Run): {}",
                if untraced.len() == 1 { "1 request makes".to_string() } else { format!("{} requests make", untraced.len()) },
                named(&untraced)
            ));
        }
    }
    if let Some(percent) = budget.slower.filter(|_| !slower.is_empty()) {
        failures.push(format!(
            "{} more than {percent} % slower than the base: {}",
            if slower.len() == 1 { "1 request is".to_string() } else { format!("{} requests are", slower.len()) },
            named(&slower)
        ));
    }
    if went["rows"].as_array().is_none_or(Vec::is_empty) {
        failures.push("No request of the set was sent".into());
    }
    match failures.is_empty() {
        true => {
            let mut held = Vec::new();
            if budget.answers {
                held.push("the answers are those of the base".to_string());
            }
            if budget.queries {
                held.push("no request makes more queries".to_string());
            }
            if let Some(percent) = budget.slower {
                held.push(format!("none is more than {percent} % slower"));
            }
            lines.push(format!("PASSED: {}.", held.join("; ")));
        }
        false => lines.extend(failures.iter().map(|failure| format!("FAILED: {failure}"))),
    }
    (failures.is_empty(), lines.join("\n"))
}

fn count(n: usize, what: &str) -> String {
    format!("{n} {what}{}", if n == 1 { "" } else { "s" })
}

/// Sends the set of a budget to the task's service and to the base, and judges how it went.
/// `address` is where the task's service answers.
pub fn check(manager: &Manager, task_id: &str, budget: &Budget, address: &str) -> (bool, String) {
    let params = json!({
        "taskId": task_id, "address": address, "name": budget.set, "rounds": ROUNDS, "base": true
    });
    match measure::run(manager, &params) {
        Ok(went) => judge(budget, &went),
        Err(error) => (false, format!("The set \"{}\" could not be sent: {error:#}", budget.set)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn budget(answers: bool, queries: bool, slower: Option<u32>) -> Budget {
        Budget { set: "Dashboard reads".into(), answers, queries, slower }
    }

    fn side(times: &[f64], queries: Option<u64>) -> Value {
        json!({ "times": times, "problem": null, "split": queries.map(|queries| json!({ "queries": queries })) })
    }

    fn went(rows: Value) -> Value {
        json!({ "address": "127.0.0.1:8000", "against": "127.0.0.1:8001", "rounds": 3, "rows": rows, "skipped": [], "broke": null })
    }

    #[test]
    fn a_budget_is_kept_as_a_line_a_person_can_read_and_is_read_back() {
        let all = budget(true, true, Some(20));
        assert_eq!(
            all.written(),
            "requests \"Dashboard reads\": answers as the base, no more queries than the base, at most 20 % slower than the base"
        );
        assert_eq!(Budget::read(&all.written()).unwrap(), all);
        let one = budget(true, false, None);
        assert_eq!(one.written(), "requests \"Dashboard reads\": answers as the base");
        assert_eq!(Budget::read(&one.written()).unwrap(), one);
        assert_eq!(all.title(), "Requests of \"Dashboard reads\" against the base");
        // A name with a quote and a colon in it comes back whole.
        let odd = Budget { set: "The \"big\": reads".into(), ..one.clone() };
        assert_eq!(Budget::read(&odd.written()).unwrap(), odd);
        for line in ["npm test", "requests \"X\": something else", "requests \"\": answers as the base"] {
            assert!(Budget::read(line).is_err(), "{line}");
        }
        assert!(budget(false, false, None).sound().unwrap_err().to_string().contains("at least one thing"));
    }

    #[test]
    fn a_set_that_keeps_what_was_asked_of_it_passes_with_a_line_for_each_request() {
        let rows = json!([
            { "method": "GET", "path": "/orders", "base": side(&[12.0, 13.0, 30.0], Some(27)), "task": side(&[6.0, 7.0, 8.0], Some(20)), "answers": "same" },
            { "method": "GET", "path": "/now", "base": side(&[2.0, 2.0, 2.0], Some(1)), "task": side(&[2.2, 2.4, 2.9], Some(1)), "answers": "unsteady" }
        ]);
        let (held, text) = judge(&budget(true, true, Some(10)), &went(rows));
        assert!(held, "{text}");
        assert_eq!(
            text.lines().collect::<Vec<_>>(),
            [
                "\"Dashboard reads\" was sent to the task (127.0.0.1:8000) and to the base (127.0.0.1:8001), 3 rounds, the two taking turns to go first.",
                "",
                "GET /orders: base 13 ms, task 7.0 ms; answers the same; 27 -> 20 queries",
                // A fifth slower, and under a millisecond: not held against anybody.
                "GET /now: base 2.0 ms, task 2.4 ms; answers the same but for what changes by itself; 1 queries",
                "",
                "PASSED: the answers are those of the base; no request makes more queries; none is more than 10 % slower."
            ]
        );
    }

    #[test]
    fn a_request_of_graphql_is_named_by_what_it_asks() {
        let rows = json!([
            { "method": "POST", "path": "/graphql", "name": "query orders", "base": side(&[5.0, 5.0, 5.0], None),
              "task": side(&[5.0, 5.0, 5.0], None), "answers": "same" }
        ]);
        let (held, text) = judge(&budget(true, false, None), &went(rows));
        assert!(held, "{text}");
        assert!(text.contains("\nquery orders: base 5.0 ms, task 5.0 ms; answers the same"), "{text}");
        assert!(!text.contains("POST /graphql"), "{text}");
    }

    #[test]
    fn what_does_not_hold_fails_and_names_the_requests() {
        let rows = json!([
            { "method": "GET", "path": "/report", "base": side(&[13.0, 13.0, 13.0], Some(3)), "task": side(&[40.0, 41.0, 42.0], Some(9)),
              "answers": "differs", "differences": [{ "path": "rows[0].sum", "base": "40", "task": "41" }] },
            { "method": "GET", "path": "/slow", "base": side(&[5.0], None), "task": { "times": [], "problem": "No answer came in 30 seconds" }, "answers": "unknown" },
            { "method": "GET", "path": "/big", "base": side(&[5.0], None), "task": side(&[5.0], None), "answers": "unknown" }
        ]);
        let (held, text) = judge(&budget(true, true, Some(20)), &went(rows.clone()));
        assert!(!held);
        let failed: Vec<&str> = text.lines().filter(|line| line.starts_with("FAILED")).collect();
        assert_eq!(
            failed,
            [
                "FAILED: 1 request got no answer: GET /slow",
                "FAILED: 1 answer differs from the base: GET /report",
                "FAILED: The answers of 1 request could not be compared: GET /big",
                "FAILED: 1 request makes more queries than in the base: GET /report (3 -> 9)",
                "FAILED: How many queries 1 request makes cannot be told: the task's service and the base must both send traces (\"Trace requests\" in Run): GET /big",
                "FAILED: 1 request is more than 20 % slower than the base: GET /report (13 ms -> 41 ms)"
            ]
        );
        assert!(text.contains("GET /report: base 13 ms, task 41 ms; answers differ (rows[0].sum: 40 in the base, 41 in the task); 3 -> 9 queries"));
        // Asked only about the answers, the queries and the time are said and not judged.
        let (_, only) = judge(&budget(true, false, None), &went(rows));
        assert_eq!(only.lines().filter(|line| line.starts_with("FAILED")).count(), 3);
        // A set of which nothing went is not a set that holds.
        assert!(!judge(&budget(true, false, None), &went(json!([]))).0);
    }
}
