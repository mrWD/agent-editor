//! How long an endpoint takes where the app is deployed, from Sentry.
//!
//! A time measured on this computer says how one request does alone, on a
//! fast processor, with a database next door. Where the app is deployed the
//! same request shares a slower processor with every other user, and it is
//! that time people wait for. A project that sends its traces to Sentry has
//! the number already: the middle time and the 95th percentile of every
//! endpoint, by environment. They are put beside the local time, so a local
//! measurement that looks fine is not taken for the whole story.
//!
//! Sentry calls what a service did for one request a transaction, and names
//! it the way the SDK of the framework does: `/users/{user_id}` for FastAPI,
//! `GET /users/:id` for Express, the name of a view for a Django that was told
//! to. The names of a project are asked for once, the hundred most frequent,
//! and kept for a few minutes; an endpoint is found among them by the shape
//! of its path, whatever the framework calls the parts that stand for a
//! value. A project whose transactions are not named after paths has no match,
//! and that is said rather than guessed around.
//!
//! Sentry has asked for this in two ways over time. The one of today is tried
//! first: spans, of which a transaction is one. A Sentry that does not know
//! it, such as an older one a company runs itself, is asked the older way.

use crate::tasks::Manager;
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

/// The time looked back over.
const PERIOD: &str = "14d";
/// How long the names of a project's transactions are kept before Sentry is asked again.
const KEPT_FOR: Duration = Duration::from_secs(300);
/// How many environments of one endpoint are given, the busiest first.
const MOST_ENVIRONMENTS: usize = 4;

/// One way of asking Sentry about transactions.
struct Way {
    /// Which records are asked: what goes into the address before everything else.
    records: &'static str,
    /// What picks the transactions out of them.
    only: &'static str,
    method: &'static str,
    duration: &'static str,
}

/// The way of today, and the way an older Sentry knows.
const WAYS: [Way; 2] = [
    Way {
        records: "dataset=spans&",
        only: "is_transaction:true",
        method: "transaction.method",
        duration: "span.duration",
    },
    Way { records: "", only: "event.type:transaction", method: "http.method", duration: "transaction.duration" },
];

/// A transaction of a project as Sentry names it, with the method it answers to when Sentry knows.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Named {
    name: String,
    method: String,
}

/// The names of each Sentry project's transactions, with when they were asked for and which way
/// answered. A project is told by where its Sentry is as well as by its own name: connected to
/// another Sentry, the same name is another project.
static KEPT: LazyLock<Mutex<HashMap<String, Names>>> = LazyLock::new(Default::default);

/// The names of one project: when they were asked for, which way answered, and the names.
type Names = (Instant, usize, Vec<Named>);

/// A piece of an address made safe to stand in one.
fn encoded(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// The shape of a path: every part that stands for a value becomes `*`, whatever the framework
/// writes there, and so does a part that is a value: a number, or a long row of hex signs.
/// `/users/{user_id}/`, `/users/:id`, `/users/<int:pk>` and `/users/42` are all `/users/*`.
fn shape(path: &str) -> String {
    let path = path.split(['?', '#']).next().unwrap_or_default();
    let parts: Vec<&str> = path.split('/').filter(|part| !part.is_empty()).collect();
    let stands_for_a_value = |part: &str| {
        part.starts_with(['{', ':', '<', '['])
            || part.chars().all(|sign| sign.is_ascii_digit())
            || (part.len() >= 16 && part.chars().all(|sign| sign.is_ascii_hexdigit() || sign == '-'))
    };
    let shaped: Vec<&str> = parts.iter().map(|part| if stands_for_a_value(part) { "*" } else { part }).collect();
    format!("/{}", shaped.join("/"))
}

/// The method and the path a transaction is named after. `None` for one that is not named after
/// a path: a function, a job, a page.
fn named_after(named: &Named) -> Option<(Option<String>, String)> {
    let (first, rest) = named.name.split_once(' ').unwrap_or(("", &named.name));
    let is_method = !first.is_empty() && first.len() <= 7 && first.chars().all(|sign| sign.is_ascii_uppercase());
    let (method, path) = match is_method {
        true => (Some(first.to_string()), rest.trim()),
        false => ((!named.method.is_empty()).then(|| named.method.to_uppercase()), named.name.as_str()),
    };
    path.starts_with('/').then(|| (method, path.to_string()))
}

/// The transaction of an endpoint among the names of a project: the same shape of path, and the
/// same method where Sentry says one.
fn found_among<'a>(names: &'a [Named], method: &str, paths: &[&str]) -> Option<&'a Named> {
    let wanted: Vec<String> = paths.iter().filter(|path| !path.is_empty()).map(|path| shape(path)).collect();
    let fits = |named: &&Named, with_method: bool| {
        named_after(named).is_some_and(|(of, path)| {
            wanted.contains(&shape(&path))
                && match (with_method, of) {
                    (true, Some(of)) => of.eq_ignore_ascii_case(method),
                    (true, None) => false,
                    (false, of) => of.is_none(),
                }
        })
    };
    // One that names the method is the surer match; one that names none answers to every method.
    names.iter().find(|named| fits(named, true)).or_else(|| names.iter().find(|named| fits(named, false)))
}

/// A number Sentry gives as a number, in milliseconds, with one sign after the point.
fn millis(row: &Value, field: &str) -> Option<f64> {
    row.get(field).and_then(Value::as_f64).map(|value| (value * 10.0).round() / 10.0)
}

impl Manager {
    /// Asks Sentry for a table of a project's transactions, grouped by `fields`, the busiest
    /// first: the way of today first, from the way numbered `from` on. `of` narrows the
    /// transactions down. Gives the rows and which way answered.
    fn sentry_table(
        &self,
        slug: &str,
        from: usize,
        fields: &dyn Fn(&Way) -> Vec<String>,
        of: &dyn Fn(&Way) -> String,
    ) -> Result<(usize, Vec<Value>)> {
        let (url, org, token) = self.sentry_place().ok_or_else(|| anyhow!("Sentry is not connected yet"))?;
        let mut last = anyhow!("Sentry gave no answer");
        for (at, way) in WAYS.iter().enumerate().skip(from) {
            let fields: String = fields(way).iter().map(|field| format!("&field={}", encoded(field))).collect();
            let path = format!(
                "organizations/{org}/events/?{}project={}&statsPeriod={PERIOD}&per_page=100&sort=-count()&query={}&field=count(){fields}",
                way.records,
                encoded(slug),
                encoded(format!("{} {}", way.only, of(way)).trim()),
            );
            match self.sentry_get(&url, &token, &path) {
                Ok(answer) => {
                    let rows = answer.get("data").and_then(Value::as_array).cloned().unwrap_or_default();
                    return Ok((at, rows));
                }
                // A question Sentry does not understand is asked the older way; a token it does
                // not take, or a project it does not know, would be refused that way too.
                Err(error) if error.to_string().contains("(400)") => last = error,
                Err(error) => return Err(error),
            }
        }
        Err(last)
    }

    /// The names of the transactions of a Sentry project, the most frequent first.
    fn sentry_transactions(&self, slug: &str) -> Result<(usize, Vec<Named>)> {
        let (url, org, _) = self.sentry_place().ok_or_else(|| anyhow!("Sentry is not connected yet"))?;
        let key = format!("{url} {org} {slug}");
        if let Some((at, way, names)) = KEPT.lock().unwrap().get(&key)
            && at.elapsed() < KEPT_FOR
        {
            return Ok((*way, names.clone()));
        }
        let fields = |way: &Way| vec!["transaction".to_string(), way.method.to_string()];
        let (way, rows) = self.sentry_table(slug, 0, &fields, &|_| String::new())?;
        let text = |row: &Value, field: &str| row.get(field).and_then(Value::as_str).unwrap_or_default().to_string();
        let names: Vec<Named> = rows
            .iter()
            .map(|row| Named { name: text(row, "transaction"), method: text(row, WAYS[way].method) })
            .filter(|named| !named.name.is_empty())
            .collect();
        KEPT.lock().unwrap().insert(key, (Instant::now(), way, names.clone()));
        Ok((way, names))
    }

    /// How long an endpoint takes where the app is deployed: its middle time and its 95th
    /// percentile over the last two weeks, by environment, the busiest first.
    ///
    /// `paths` are the path as it was sent and as the description of the API writes it; either
    /// may find the transaction. `slug` is `null` for a project that is joined to no project of
    /// Sentry, and `name` is `null` when Sentry has no transaction of that shape.
    pub fn sentry_times(&self, project_id: &str, method: &str, paths: &[&str]) -> Result<Value> {
        self.store().project(project_id)?;
        let Some(slug) = self.store().setting(&super::project_setting(project_id))? else {
            return Ok(json!({ "slug": Value::Null }));
        };
        let (way, names) = self.sentry_transactions(&slug)?;
        let none = |seen: usize| json!({ "slug": slug, "period": PERIOD, "name": Value::Null, "seen": seen });
        let Some(found) = found_among(&names, method, paths) else {
            return Ok(none(names.len()));
        };
        let duration = WAYS[way].duration;
        let fields = |way: &Way| {
            vec!["environment".to_string(), format!("p50({})", way.duration), format!("p95({})", way.duration)]
        };
        let of = |way: &Way| {
            let name = format!("transaction:\"{}\"", found.name.replace('"', "\\\""));
            match found.method.is_empty() {
                true => name,
                false => format!("{name} {}:{}", way.method, found.method),
            }
        };
        // Asked the way the names were: a Sentry that answered one way is asked that way again.
        let (_, rows) = self.sentry_table(&slug, way, &fields, &of)?;
        let environments: Vec<Value> = rows
            .iter()
            .filter_map(|row| {
                Some(json!({
                    "environment": row.get("environment").and_then(Value::as_str).unwrap_or_default(),
                    "p50": millis(row, &format!("p50({duration})"))?,
                    "p95": millis(row, &format!("p95({duration})"))?,
                    "count": row.get("count()").and_then(Value::as_u64).unwrap_or(0),
                }))
            })
            .take(MOST_ENVIRONMENTS)
            .collect();
        if environments.is_empty() {
            return Ok(none(names.len()));
        }
        Ok(json!({ "slug": slug, "period": PERIOD, "name": found.name, "environments": environments }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(name: &str, method: &str) -> Named {
        Named { name: name.into(), method: method.into() }
    }

    #[test]
    fn a_path_has_one_shape_whatever_a_framework_calls_its_values() {
        for path in
            ["/users/{user_id}/", "/users/:id", "/users/<int:pk>", "/users/42", "/users/42?full=1", "users/[id]"]
        {
            assert_eq!(shape(path), "/users/*", "{path}");
        }
        assert_eq!(shape("/orders/3f2a9c1e-7b0d-4c11-9a61-0f5b2d7e8a90/lines"), "/orders/*/lines");
        // A word is a word, however short: `me` is not a value.
        assert_eq!(shape("/users/me"), "/users/me");
        assert_eq!(shape("/"), "/");
    }

    #[test]
    fn an_endpoint_is_found_by_the_shape_of_its_path_and_its_method() {
        let names = [
            named("GET /users/:id", ""),
            named("/users/{user_id}", "DELETE"),
            named("/orders", "GET"),
            named("shop.views.report", "GET"),
            named("/health", ""),
        ];
        // The method in the name, as Express writes it; the path as it was sent.
        assert_eq!(found_among(&names, "GET", &["/users/42"]).unwrap().name, "GET /users/:id");
        // The method beside the name, as the SDK for Python gives it; the path as the description writes it.
        assert_eq!(found_among(&names, "DELETE", &["/users/alice", "/users/{id}"]).unwrap().name, "/users/{user_id}");
        // Another method of the same path is another transaction, and Sentry has none.
        assert_eq!(found_among(&names, "PATCH", &["/users/42"]), None);
        // A transaction with no method answers to every method.
        assert_eq!(found_among(&names, "HEAD", &["/health"]).unwrap().name, "/health");
        // One that is named after a function is never taken for a path.
        assert_eq!(found_among(&names, "GET", &["/report"]), None);
        assert_eq!(found_among(&names, "GET", &["", ""]), None);
    }

    #[test]
    fn a_piece_of_an_address_is_made_safe() {
        assert_eq!(encoded("transaction:\"GET /users/:id\""), "transaction%3A%22GET%20%2Fusers%2F%3Aid%22");
        assert_eq!(encoded("shop-api_2.x~"), "shop-api_2.x~");
    }
}
