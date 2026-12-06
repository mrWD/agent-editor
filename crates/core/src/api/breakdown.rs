//! Where the time of one request went: the database, other services, the service's own code.
//!
//! "It is slow" says little. "Four fifths of it is the service's own code"
//! says where to look, and that an index will not help. The spans a service
//! sends for one request (see `otlp`) are enough to say it: the request as a
//! whole is one span, every query and every call to another service is a span
//! inside it, and what is left of the whole is the service's own work.
//!
//! The findings under the numbers are rules, not guesses: the same query sent
//! many times in one request, a request that asks other services dozens of
//! times, a call that is answered with an error. Each is said with the numbers
//! it was made of.
//!
//! What the spans do not carry is not made up. The instrumentation of
//! SQLAlchemy, for one, gives the text of a query without its values and
//! without the number of rows it read. Two rules need exactly those: "the
//! same query with the same values was sent again" and "far more rows were
//! read than the answer holds". They are said only when a span does carry
//! what they are made of, and the editor's own sampler makes the spans of a
//! Python service carry it (see `profile_sampler.py`): the number of rows a
//! query gave back, and a mark of its values. The mark is a hash made inside
//! the service. The values themselves never come here.

use super::otlp::{Kind, Span};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};

/// From how many sendings of one query in one request it is worth saying.
const MANY_OF_ONE_QUERY: usize = 5;
/// From how many sendings of one query with the same values it is worth saying: the second
/// may be a check, the third is a habit.
const MANY_OF_THE_SAME: usize = 3;
/// From how many rows read it is worth setting them against what the answer holds.
const MANY_ROWS: u64 = 1_000;
/// How many times more rows than the answer holds things is "far more".
const FAR_MORE: u64 = 20;
/// From how many calls to other services in one request it is worth saying.
const MANY_CALLS: usize = 10;
/// A request shorter than this has nowhere to look yet, in milliseconds.
const WORTH_SPLITTING: f64 = 20.0;
/// This much of a query or an address is shown.
const MOST_SHOWN: usize = 300;
/// A query longer than this is not kept whole: it is shown cut, and no plan can be asked for it.
const MOST_KEPT: usize = 20_000;
/// How many queries and calls are listed. The rest are counted.
const MOST_LISTED: usize = 50;

/// One query as it was sent, however many times.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Query {
    /// The text, without its values: that is how the instrumentation gives it. On one line, and
    /// cut where a table would no longer show it.
    pub text: String,
    /// All of the text, when `text` is cut: the database is asked for the plan of a whole query,
    /// and the queries a real service sends are mostly longer than what a table shows.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub whole: Option<String>,
    pub times: usize,
    /// The time of all its sendings together, in milliseconds.
    pub took: f64,
    /// The rows it read, when the spans say. Most do not.
    pub rows: Option<u64>,
    /// The most times it was sent with one and the same values, when the spans mark the values.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub same: Option<usize>,
}

/// One address of another service, with the status it answered.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Call {
    pub method: String,
    /// The address without its query.
    pub url: String,
    /// `None` when the call got no answer at all.
    pub status: Option<u16>,
    pub times: usize,
    pub took: f64,
}

/// Something the numbers show, said in words.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Finding {
    /// "repeated", "same-values", "not-database", "many-calls", "failing-call", "rows".
    pub kind: &'static str,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Breakdown {
    /// The request as the service saw it, such as `GET /orders/{id}`.
    pub name: String,
    /// All of it, in milliseconds, as the service measured.
    pub total: f64,
    /// The time some query was going. Queries that ran at once are counted once.
    pub sql: f64,
    pub queries: usize,
    /// The time some call to another service was going.
    pub calls: f64,
    pub called: usize,
    /// What is left: the service's own code, and whatever it waited for that no span covers.
    pub own: f64,
    pub by_query: Vec<Query>,
    pub more_queries: usize,
    pub by_call: Vec<Call>,
    pub more_calls: usize,
    pub findings: Vec<Finding>,
}

fn ms(nanos: u64) -> f64 {
    (nanos as f64 / 100_000.0).round() / 10.0
}

fn cut(text: &str) -> String {
    cut_line(&on_one_line(text))
}

fn on_one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn cut_line(one_line: &str) -> String {
    match one_line.char_indices().nth(MOST_SHOWN) {
        Some((at, _)) => format!("{}…", &one_line[..at]),
        None => one_line.to_string(),
    }
}

/// The first of some names a span has something said under. Names changed between the
/// versions of the conventions: `db.statement` became `db.query.text`, and so on.
fn said<'a>(span: &'a Span, names: &[&str]) -> Option<&'a str> {
    names.iter().find_map(|name| span.attributes.get(*name)).map(String::as_str)
}

fn is_query(span: &Span) -> bool {
    span.kind == Kind::Client && said(span, &["db.system", "db.system.name", "db.statement", "db.query.text"]).is_some()
}

fn is_call(span: &Span) -> bool {
    span.kind == Kind::Client
        && !is_query(span)
        && said(span, &["http.method", "http.request.method", "http.url", "url.full"]).is_some()
}

/// How long some of these spans was going, in nanoseconds, inside `from..to`: two that ran at
/// once are counted once.
fn covered(spans: &[&Span], from: u64, to: u64) -> u64 {
    let mut parts: Vec<(u64, u64)> = spans
        .iter()
        .map(|span| (span.start.clamp(from, to), span.end.clamp(from, to)))
        .filter(|(start, end)| end > start)
        .collect();
    parts.sort_unstable();
    let (mut sum, mut until) = (0u64, from);
    for (start, end) in parts {
        if end > until {
            sum += end - start.max(until);
            until = end;
        }
    }
    sum
}

/// The text of a query on one line, when its span has one.
fn text_of(span: &Span) -> Option<String> {
    said(span, &["db.statement", "db.query.text"]).map(on_one_line)
}

/// The queries among these spans, each once.
///
/// A service is often instrumented at two layers at once: SQLAlchemy, and the driver under it.
/// One query is then two spans, and neither is the parent of the other: the one of the driver
/// lies inside the time of the one of SQLAlchemy, with the same text, made by another
/// instrumentation. Counted as they come, every query of such a service would be two. So a span
/// that lies within a span of another instrumentation with the same text is the same query seen
/// again, and is left out. Two spans of one instrumentation are two queries, however they lie:
/// a service may well send the same query twice at once.
fn each_once<'a>(queries: &[&'a Span]) -> Vec<&'a Span> {
    let mut by_text: HashMap<String, Vec<&Span>> = HashMap::new();
    let mut kept: Vec<&Span> = Vec::new();
    for span in queries {
        match text_of(span) {
            Some(text) => by_text.entry(text).or_default().push(span),
            // Without a text there is nothing to tell it by: it stays.
            None => kept.push(span),
        }
    }
    for mut group in by_text.into_values() {
        // The one that began first comes first, and of two that began together the longer one.
        group.sort_by_key(|span| (span.start, std::cmp::Reverse(span.end)));
        // How late a span of each instrumentation, among those that have begun, ends.
        let mut ends: HashMap<&str, u64> = HashMap::new();
        for span in group {
            let within = ends.iter().any(|(scope, end)| *scope != span.scope.as_str() && *end >= span.end);
            if !within {
                kept.push(span);
                let end = ends.entry(span.scope.as_str()).or_default();
                *end = (*end).max(span.end);
            }
        }
    }
    kept.sort_by_key(|span| (span.start, span.end));
    kept
}

/// An address without its query and without a name and password, should it carry them.
fn plain_address(url: &str) -> String {
    let without_query = url.split(['?', '#']).next().unwrap_or_default();
    match without_query.split_once("://") {
        Some((scheme, rest)) => {
            let (host, path) = rest.split_once('/').map_or((rest, ""), |(host, path)| (host, path));
            let host = host.rsplit_once('@').map_or(host, |(_, host)| host);
            format!("{scheme}://{host}{}{path}", if rest.contains('/') { "/" } else { "" })
        }
        None => without_query.to_string(),
    }
}

/// How many things an answer holds, for setting against the rows that were read for it: every
/// object in it, and every value of a list that holds no objects. A list of forty orders with
/// three lines each is 160 things; a sum in one object is one.
pub fn things(answer: &serde_json::Value) -> u64 {
    use serde_json::Value;
    match answer {
        Value::Object(fields) => 1 + fields.values().map(things).sum::<u64>(),
        Value::Array(items) => {
            items.iter().map(|item| if item.is_object() || item.is_array() { things(item) } else { 1 }).sum()
        }
        _ => 0,
    }
}

/// The spans of one request, split into where its time went. `None` when the span of the
/// request itself is not among them yet: a service sends its spans a moment after it answers.
pub fn of(spans: &[Span], trace: &str) -> Option<Breakdown> {
    of_answered(spans, trace, None)
}

/// The same, for a request whose answer is known to hold `answered` things (see [`things`]):
/// the rows that were read for it can then be set against what was given back.
pub fn of_answered(spans: &[Span], trace: &str, answered: Option<u64>) -> Option<Breakdown> {
    let mine: Vec<&Span> = spans.iter().filter(|span| span.trace == trace).collect();
    let by_id: HashMap<&str, &Span> = mine.iter().map(|span| (span.id.as_str(), *span)).collect();
    // The request: the server span whose parent is not one of these. Its parent is the request
    // the editor sent, which is no span of the service.
    let root = mine
        .iter()
        .filter(|span| span.kind == Kind::Server && !by_id.contains_key(span.parent.as_str()))
        .min_by_key(|span| span.start)?;
    // What the service did for this request itself: a request it sent to itself is a request
    // of its own, and what happened inside that one is counted there.
    let direct = |span: &&&Span| {
        let mut at = **span;
        for _ in 0..64 {
            if at.id == root.id {
                return true;
            }
            match by_id.get(at.parent.as_str()) {
                Some(parent) if parent.kind == Kind::Server && parent.id != root.id => return false,
                Some(parent) => at = parent,
                None => return false,
            }
        }
        false
    };
    let inside: Vec<&Span> = mine.iter().filter(direct).copied().collect();
    let queries: Vec<&Span> = inside.iter().filter(|span| is_query(span)).copied().collect();
    let calls: Vec<&Span> = inside.iter().filter(|span| is_call(span)).copied().collect();
    let both: Vec<&Span> = queries.iter().chain(&calls).copied().collect();

    let total = root.end.saturating_sub(root.start);
    let sql = covered(&queries, root.start, root.end);
    let called = covered(&calls, root.start, root.end);
    let own = total.saturating_sub(covered(&both, root.start, root.end));

    // The queries, by their text. A span with no text (a connection being opened) is time, not a query.
    let mut by_text: BTreeMap<String, Query> = BTreeMap::new();
    // How many times each query went with each mark of its values.
    let mut by_values: HashMap<(String, &str), usize> = HashMap::new();
    for span in &each_once(&queries) {
        // By all of the text: two queries that start alike and end differently are two queries.
        let Some(all) = text_of(span) else { continue };
        let text = cut_line(&all);
        let whole = (text != all && all.len() <= MOST_KEPT).then(|| all.clone());
        let rows = said(span, &["db.response.returned_rows"]).and_then(|rows| rows.parse::<u64>().ok());
        // A statement that frames a transaction goes with no values: that it went "with the same
        // ones" again says nothing, and is not said.
        if let Some(mark) = said(span, &["ae.db.values"])
            && !frames_a_transaction(&all)
        {
            *by_values.entry((all.clone(), mark)).or_default() += 1;
        }
        let one = by_text.entry(all).or_insert(Query { text, whole, times: 0, took: 0.0, rows: None, same: None });
        one.times += 1;
        one.took += ms(span.end.saturating_sub(span.start));
        if let Some(rows) = rows {
            one.rows = Some(one.rows.unwrap_or(0) + rows);
        }
    }
    for ((text, _), times) in by_values {
        if let Some(one) = by_text.get_mut(&text) {
            one.same = one.same.max(Some(times));
        }
    }
    let mut by_query: Vec<Query> = by_text.into_values().collect();
    for one in &mut by_query {
        one.took = (one.took * 10.0).round() / 10.0;
    }
    by_query.sort_by(|a, b| b.took.total_cmp(&a.took).then(b.times.cmp(&a.times)));
    let sent: usize = by_query.iter().map(|one| one.times).sum();

    let mut by_address: BTreeMap<(String, String, Option<u16>), Call> = BTreeMap::new();
    for span in &calls {
        let method = said(span, &["http.method", "http.request.method"]).unwrap_or("GET").to_string();
        let url = cut(&plain_address(said(span, &["http.url", "url.full"]).unwrap_or(&span.name)));
        let status =
            said(span, &["http.status_code", "http.response.status_code"]).and_then(|code| code.parse::<u16>().ok());
        let one = by_address.entry((method.clone(), url.clone(), status)).or_insert(Call {
            method,
            url,
            status,
            times: 0,
            took: 0.0,
        });
        one.times += 1;
        one.took += ms(span.end.saturating_sub(span.start));
    }
    let mut by_call: Vec<Call> = by_address.into_values().collect();
    for one in &mut by_call {
        one.took = (one.took * 10.0).round() / 10.0;
    }
    by_call.sort_by(|a, b| b.took.total_cmp(&a.took).then(b.times.cmp(&a.times)));

    let mut found = Breakdown {
        name: root.name.clone(),
        total: ms(total),
        sql: ms(sql),
        queries: sent,
        calls: ms(called),
        called: calls.len(),
        own: ms(own),
        more_queries: by_query.len().saturating_sub(MOST_LISTED),
        more_calls: by_call.len().saturating_sub(MOST_LISTED),
        by_query,
        by_call,
        findings: Vec::new(),
    };
    found.findings = findings(&found, answered);
    found.by_query.truncate(MOST_LISTED);
    found.by_call.truncate(MOST_LISTED);
    Some(found)
}

fn share(part: f64, whole: f64) -> u32 {
    if whole <= 0.0 { 0 } else { (part / whole * 100.0).round() as u32 }
}

/// True for a statement that only opens or closes a transaction, and for one that says nothing
/// at all. A request that asks for a session six times sends `BEGIN` and `ROLLBACK` six times:
/// that is how its sessions are handed out, not one query for each row of a list, and there is
/// nothing in it to rewrite. A lone `;` is how a pool asks a connection whether it is still
/// there before it hands it out (SQLAlchemy over asyncpg does): the same thing, every time, by
/// design.
fn frames_a_transaction(text: &str) -> bool {
    if text.chars().all(|c| c.is_whitespace() || c == ';') {
        return true;
    }
    let first = text.trim_start().split(|c: char| c.is_whitespace() || c == ';').next().unwrap_or_default();
    ["begin", "commit", "rollback", "savepoint", "release", "start", "end"]
        .iter()
        .any(|word| first.eq_ignore_ascii_case(word))
}

/// What the numbers of a request show, by rule. `answered` is how many things its answer holds,
/// when that is known.
fn findings(found: &Breakdown, answered: Option<u64>) -> Vec<Finding> {
    let mut out = Vec::new();
    // The same query with the same values, sent again: the answer was there after the first.
    let asked_again =
        |query: &&Query| query.same.is_some_and(|same| same >= MANY_OF_THE_SAME) && !frames_a_transaction(&query.text);
    for query in found.by_query.iter().filter(asked_again) {
        let same = query.same.unwrap_or_default();
        out.push(Finding {
            kind: "same-values",
            text: format!(
                "One query was sent {same} times with the very same values for this one request: after the first the answer was known. `{}`",
                query.text
            ),
        });
    }
    // The same query, sent again and again: one query for a list, then one more for each of its rows.
    // One that went with the same values every time has been said already, and said better.
    let again_and_again = found.by_query.iter().filter(|query| {
        query.times >= MANY_OF_ONE_QUERY
            && !frames_a_transaction(&query.text)
            && !(asked_again(query) && query.same == Some(query.times))
    });
    for query in again_and_again {
        out.push(Finding {
            kind: "repeated",
            text: format!(
                "One query was sent {} times for this one request, {} ms in all: `{}`",
                query.times, query.took, query.text
            ),
        });
    }
    // More rows read than a request can have a use for is only known when the spans count rows.
    let rows: Option<u64> =
        found.by_query.iter().filter_map(|query| query.rows).reduce(|sum, rows| sum.saturating_add(rows));
    match (rows, answered) {
        // Set against what was given back: read, and then summed up, picked from or thrown away.
        (Some(rows), Some(held)) if rows >= MANY_ROWS && rows >= held.max(1).saturating_mul(FAR_MORE) => {
            out.push(Finding {
                kind: "rows",
                text: format!(
                    "The queries of this one request read {rows} rows, and its answer holds {held} {}: most of what was read was not given back",
                    if held == 1 { "thing" } else { "things" }
                ),
            });
        }
        (Some(rows), _) if rows >= 10_000 => {
            out.push(Finding { kind: "rows", text: format!("The queries of this one request read {rows} rows") });
        }
        _ => {}
    }
    if found.total >= WORTH_SPLITTING && share(found.sql, found.total) < 25 && share(found.own, found.total) >= 50 {
        out.push(Finding {
            kind: "not-database",
            text: format!(
                "{} % of the time is the service's own code and {} % is the database: an index will not make this request faster",
                share(found.own, found.total),
                share(found.sql, found.total)
            ),
        });
    }
    if found.called >= MANY_CALLS {
        out.push(Finding {
            kind: "many-calls",
            text: format!(
                "The service called other services {} times for this one request, {} ms in all",
                found.called, found.calls
            ),
        });
    }
    for call in &found.by_call {
        let failed = match call.status {
            Some(status) if status >= 400 => format!("answered {status}"),
            None => "got no answer".to_string(),
            Some(_) => continue,
        };
        out.push(Finding {
            kind: "failing-call",
            text: format!(
                "{} {} {failed}{}",
                call.method,
                call.url,
                if call.times > 1 { format!(", {} times", call.times) } else { String::new() }
            ),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::otlp;

    const TRACE: &str = "0af7651916cd43dd8448eb211c80319c";
    const MS: u64 = 1_000_000;

    /// A span of the trace, from `start` to `end` in milliseconds, with what is said about it.
    fn span(id: &str, parent: &str, kind: Kind, start: u64, end: u64, said: &[(&str, &str)]) -> Span {
        Span {
            trace: TRACE.into(),
            id: id.into(),
            parent: parent.into(),
            name: id.into(),
            kind,
            start: start * MS,
            end: end * MS,
            attributes: said.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect(),
            failed: false,
            scope: String::new(),
        }
    }

    fn query(id: &str, start: u64, end: u64, text: &str) -> Span {
        span(id, "request", Kind::Client, start, end, &[("db.system", "postgresql"), ("db.statement", text)])
    }

    fn call(id: &str, start: u64, end: u64, url: &str, status: &str) -> Span {
        span(
            id,
            "request",
            Kind::Client,
            start,
            end,
            &[("http.method", "GET"), ("http.url", url), ("http.status_code", status)],
        )
    }

    fn request(end: u64) -> Span {
        span("request", "the editor", Kind::Server, 0, end, &[])
    }

    fn kinds(found: &Breakdown) -> Vec<&str> {
        found.findings.iter().map(|one| one.kind).collect()
    }

    #[test]
    fn the_time_of_a_real_request_is_split_into_the_database_other_services_and_its_own_code() {
        let spans = otlp::from_protobuf(include_bytes!("../../tests/fixtures/otlp-orders.bin")).unwrap();
        let found = of(&spans, TRACE).unwrap();
        assert_eq!(found.name, "GET /orders");
        assert_eq!((found.queries, found.called), (6, 2));
        // The parts never come to more than the whole, and this request was mostly its own code.
        assert!(found.sql + found.calls + found.own <= found.total + 0.3, "{found:?}");
        assert!(found.own > found.total / 2.0, "{found:?}");
        let texts: Vec<(&str, usize)> = found.by_query.iter().map(|query| (query.text.as_str(), query.times)).collect();
        assert!(texts.contains(&("select sku from orders where id = ?", 5)), "{texts:?}");
        assert!(texts.contains(&("select id from orders", 1)));
        assert_eq!(found.by_query[0].rows, None, "this instrumentation does not count rows");
        // What it did inside the request it sent to itself is that request's, not this one's.
        let statuses: Vec<Option<u16>> = found.by_call.iter().map(|call| call.status).collect();
        assert!(statuses.contains(&Some(200)) && statuses.contains(&Some(404)), "{statuses:?}");
        assert_eq!(kinds(&found), ["repeated", "not-database", "failing-call"]);
        assert!(found.findings[0].text.starts_with("One query was sent 5 times for this one request"));
        assert!(found.findings[2].text.contains("/nope answered 404"));
    }

    #[test]
    fn what_ran_at_once_is_counted_once_and_the_rest_is_the_services_own() {
        let spans = [
            request(100),
            // Two queries that overlap from 10 to 40, and a call from 50 to 70.
            query("q1", 10, 30, "select 1"),
            query("q2", 20, 40, "select 2"),
            call("c1", 50, 70, "http://prices.local/v1/now?key=secret", "200"),
        ];
        let found = of(&spans, TRACE).unwrap();
        assert_eq!((found.total, found.sql, found.calls, found.own), (100.0, 30.0, 20.0, 50.0));
        assert_eq!((found.queries, found.called), (2, 1));
        assert_eq!(found.by_call[0].url, "http://prices.local/v1/now", "the query of an address may hold a key");
        assert_eq!(kinds(&found), Vec::<&str>::new(), "three tenths of it is the database: that is still worth a look");
    }

    #[test]
    fn a_request_that_is_mostly_the_database_is_not_told_that_an_index_will_not_help() {
        let found = of(&[request(100), query("q1", 5, 85, "select * from big")], TRACE).unwrap();
        assert_eq!((found.sql, found.own), (80.0, 20.0));
        assert_eq!(kinds(&found), Vec::<&str>::new());
        // A request too short to split has nowhere to look yet.
        let short = of(&[request(10)], TRACE).unwrap();
        assert_eq!((short.own, kinds(&short)), (10.0, Vec::new()));
    }

    #[test]
    fn a_long_query_is_shown_cut_and_kept_whole_for_its_plan() {
        // Longer than a table shows, as most queries of a real service are; two that differ only at the end.
        let columns: Vec<String> = (0..60).map(|at| format!("orders.column_{at}")).collect();
        let long = |end: &str| format!("select {}\n  from orders where {end}", columns.join(", "));
        let spans = vec![
            request(400),
            query("q1", 0, 10, &long("id = ?")),
            query("q2", 20, 30, &long("id = ?")),
            query("q3", 40, 50, &long("buyer_id = ?")),
            query("q4", 60, 70, "select 1"),
        ];
        let found = of(&spans, TRACE).unwrap();
        assert_eq!(found.by_query.len(), 3, "the two long ones are not one, though they are shown alike");
        let twice = found.by_query.iter().find(|query| query.times == 2).unwrap();
        assert!(twice.text.ends_with('…') && twice.text.chars().count() == MOST_SHOWN + 1);
        let whole = twice.whole.as_deref().unwrap();
        assert!(whole.ends_with("from orders where id = ?") && !whole.contains('\n'), "{whole}");
        // A query that is shown whole has nothing more to keep.
        let short = found.by_query.iter().find(|query| query.text == "select 1").unwrap();
        assert_eq!(short.whole, None);
        assert!(!serde_json::to_string(short).unwrap().contains("whole"));
    }

    #[test]
    fn opening_and_closing_a_transaction_many_times_is_not_a_query_sent_again_and_again() {
        // What SQLAlchemy sends for a request that takes a session six times, as seen on a real service.
        let mut spans = vec![request(400)];
        for at in 0..6 {
            spans.push(query(&format!("b{at}"), at * 30, at * 30 + 1, "BEGIN;"));
            spans.push(query(&format!("q{at}"), at * 30 + 2, at * 30 + 20, &format!("select name from table_{at}")));
            spans.push(query(&format!("r{at}"), at * 30 + 21, at * 30 + 22, "ROLLBACK;"));
        }
        let found = of(&spans, TRACE).unwrap();
        // They are still listed with their time: only the rule passes them over.
        assert!(found.by_query.iter().any(|query| query.text == "BEGIN;" && query.times == 6));
        assert!(!kinds(&found).contains(&"repeated"), "{:?}", kinds(&found));

        for framing in [
            "begin",
            "COMMIT",
            " Rollback;",
            "SAVEPOINT sa_savepoint_1",
            "RELEASE SAVEPOINT x",
            "START TRANSACTION",
            // What a pool sends to see that a connection is still there.
            ";",
            " ; ",
        ] {
            assert!(frames_a_transaction(framing), "{framing}");
        }
        for query in ["select 1", "UPDATE begin_log SET n = 1", "ENDPOINTS", "WITH x AS (SELECT 1) SELECT * FROM x"] {
            assert!(!frames_a_transaction(query), "{query}");
        }
    }

    #[test]
    fn one_query_sent_again_and_again_and_dozens_of_calls_are_said_with_their_numbers() {
        let mut spans = vec![request(400)];
        for at in 0..13 {
            spans.push(query(&format!("q{at}"), at * 10, at * 10 + 4, "select  *\n  from lines where order_id = ?"));
        }
        for at in 0..12 {
            let status = if at < 3 { "404" } else { "200" };
            spans.push(call(
                &format!("c{at}"),
                200 + at * 10,
                205 + at * 10,
                "https://user:pw@stats.local/item",
                status,
            ));
        }
        let found = of(&spans, TRACE).unwrap();
        assert_eq!(found.by_query.len(), 1);
        assert_eq!((found.by_query[0].times, found.by_query[0].took), (13, 52.0));
        assert_eq!(found.by_query[0].text, "select * from lines where order_id = ?", "on one line");
        assert_eq!(kinds(&found), ["repeated", "not-database", "many-calls", "failing-call"]);
        assert_eq!(
            found.findings[2].text,
            "The service called other services 12 times for this one request, 60 ms in all"
        );
        assert_eq!(
            found.findings[3].text, "GET https://stats.local/item answered 404, 3 times",
            "no name and password"
        );
    }

    #[test]
    fn rows_are_said_only_when_the_spans_count_them() {
        let mut big = query("q1", 0, 50, "select * from events");
        big.attributes.insert("db.response.returned_rows".into(), "82000".into());
        let found = of(&[request(60), big], TRACE).unwrap();
        assert_eq!(found.by_query[0].rows, Some(82_000));
        assert_eq!(kinds(&found), ["rows"]);
    }

    #[test]
    fn a_query_seen_by_two_instrumentations_is_one_query() {
        // As a real service sends it: SQLAlchemy's span, and the driver's inside its time. Both
        // hang under the request, not one under the other.
        let seen = |id: &str, scope: &str, start: u64, end: u64, text: &str| {
            let mut one = query(id, start, end, text);
            one.scope = scope.into();
            one
        };
        let (orm, driver) = ("opentelemetry.instrumentation.sqlalchemy", "opentelemetry.instrumentation.psycopg2");
        let by_id = "select sku from orders where id = %(id)s";
        let mut spans = vec![request(200)];
        for at in 0..7u64 {
            let mut outer = seen(&format!("o{at}"), orm, at * 10, at * 10 + 6, by_id);
            outer.attributes.insert("ae.db.values".into(), "aa".into());
            outer.attributes.insert("db.response.returned_rows".into(), "1".into());
            spans.push(outer);
            spans.push(seen(
                &format!("d{at}"),
                driver,
                at * 10 + 1,
                at * 10 + 5,
                "select sku\n  from orders where id = %(id)s",
            ));
        }
        // Two of one instrumentation that ran at once are two queries.
        spans.push(seen("p1", orm, 100, 120, "select 1"));
        spans.push(seen("p2", orm, 105, 115, "select 1"));
        // One the driver sent by itself, with no SQLAlchemy around it, is a query too.
        spans.push(seen("lone", driver, 150, 155, "select now()"));
        let found = of(&spans, TRACE).unwrap();
        assert_eq!(found.queries, 10, "seven, two and one: {:?}", found.by_query);
        let asked = found.by_query.iter().find(|query| query.text == by_id).unwrap();
        assert_eq!((asked.times, asked.took, asked.rows, asked.same), (7, 42.0, Some(7), Some(7)));
        // The time in the database is what it was: spans that overlap were always counted once.
        assert_eq!(found.sql, 42.0 + 20.0 + 5.0);
        assert_eq!(kinds(&found), ["same-values"]);
    }

    #[test]
    fn rows_are_set_against_what_the_answer_holds_when_that_is_known() {
        let read = |rows: &str| {
            let mut big = query("q1", 0, 50, "select * from events");
            big.attributes.insert("db.response.returned_rows".into(), rows.into());
            [request(60), big]
        };
        // 4 800 rows for an answer of 12 things: far fewer rows than are worth a word by
        // themselves, and still four hundred times what was given back.
        let found = of_answered(&read("4800"), TRACE, Some(12)).unwrap();
        assert_eq!(
            found.findings[0].text,
            "The queries of this one request read 4800 rows, and its answer holds 12 things: most of what was read was not given back"
        );
        // A list that gives back what it read is as it should be, however long.
        assert_eq!(kinds(&of_answered(&read("4800"), TRACE, Some(4801)).unwrap()), Vec::<&str>::new());
        // A handful of rows is never worth it, and an empty answer is not a division by nothing.
        assert_eq!(kinds(&of_answered(&read("900"), TRACE, Some(0)).unwrap()), Vec::<&str>::new());
        assert!(of_answered(&read("2000"), TRACE, Some(0)).unwrap().findings[0].text.contains("holds 0 things"));
        // Without the answer, a great many rows are still said by themselves.
        assert_eq!(
            of_answered(&read("82000"), TRACE, None).unwrap().findings[0].text,
            "The queries of this one request read 82000 rows"
        );

        let answer = serde_json::json!({ "total": 2, "orders": [
            { "id": 1, "lines": [{ "sku": "tea" }, { "sku": "cup" }], "tags": ["new", "gift"] },
            { "id": 2, "lines": [], "tags": [] }
        ] });
        assert_eq!(things(&answer), 7, "the answer, two orders, two lines and two tags");
        assert_eq!(things(&serde_json::json!([1, 2, 3])), 3);
        assert_eq!(things(&serde_json::json!("up")), 0);
    }

    #[test]
    fn one_query_sent_again_with_the_same_values_is_said_when_the_spans_mark_the_values() {
        let marked = |id: &str, at: u64, text: &str, mark: &str| {
            let mut one = query(id, at, at + 2, text);
            one.attributes.insert("ae.db.values".into(), mark.into());
            one
        };
        let by_id = "select sku from orders where id = $1";
        let mut spans = vec![request(200)];
        // The same order asked for four times, and two others once each.
        for (at, mark) in ["aa", "aa", "bb", "aa", "cc", "aa"].into_iter().enumerate() {
            spans.push(marked(&format!("q{at}"), at as u64 * 10, by_id, mark));
        }
        // A setting read twice is not a habit yet; a transaction opened many times is how sessions are handed out.
        spans.push(marked("s1", 100, "select value from settings where name = $1", "dd"));
        spans.push(marked("s2", 110, "select value from settings where name = $1", "dd"));
        for at in 0..4 {
            spans.push(marked(&format!("b{at}"), 120 + at * 5, "BEGIN;", "ee"));
        }
        // So is the lone `;` a pool sends to see that a connection is still there, as a driver
        // marked from the editor has it: seen on a real service, where it was said to be a query
        // sent again.
        for at in 0..4 {
            spans.push(marked(&format!("p{at}"), 150 + at * 5, ";", "ff"));
        }
        let found = of(&spans, TRACE).unwrap();
        let asked = found.by_query.iter().find(|query| query.text == by_id).unwrap();
        assert_eq!((asked.times, asked.same), (6, Some(4)));
        // They are listed with how many times they went, and nothing is said of their values.
        for framing in ["BEGIN;", ";"] {
            let one = found.by_query.iter().find(|query| query.text == framing).unwrap();
            assert_eq!((one.times, one.same), (4, None), "{framing}");
        }
        // Six sendings of which four were the same: both are true, and both are said.
        assert_eq!(kinds(&found), ["same-values", "repeated", "not-database"]);
        assert_eq!(
            found.findings[0].text,
            format!(
                "One query was sent 4 times with the very same values for this one request: after the first the answer was known. `{by_id}`"
            )
        );

        // Sent five times, every time with the same values: said once, as what it is.
        let mut spans = vec![request(200)];
        for at in 0..5 {
            spans.push(marked(&format!("q{at}"), at * 10, by_id, "aa"));
        }
        assert_eq!(kinds(&of(&spans, TRACE).unwrap()), ["same-values", "not-database"]);
        // Spans that mark no values say nothing of them, and the field is not there at all.
        let plain = of(&[request(60), query("q1", 0, 5, "select 1")], TRACE).unwrap();
        assert_eq!(plain.by_query[0].same, None);
        assert!(!serde_json::to_string(&plain.by_query[0]).unwrap().contains("same"));
    }

    #[test]
    fn there_is_no_breakdown_before_the_span_of_the_request_itself_has_come() {
        // The queries are sent first; the request ends last and comes last.
        assert_eq!(of(&[query("q1", 0, 5, "select 1")], TRACE), None);
        assert_eq!(of(&[request(10)], "another trace"), None);
    }

    #[test]
    fn the_names_of_the_newer_conventions_are_read_as_well() {
        let newer = span(
            "q1",
            "request",
            Kind::Client,
            0,
            10,
            &[("db.system.name", "postgresql"), ("db.query.text", "select 1")],
        );
        let called = span(
            "c1",
            "request",
            Kind::Client,
            10,
            20,
            &[
                ("http.request.method", "POST"),
                ("url.full", "http://mail.local/send"),
                ("http.response.status_code", "503"),
            ],
        );
        let found = of(&[request(30), newer, called], TRACE).unwrap();
        assert_eq!((found.queries, found.called), (1, 1));
        assert_eq!((found.by_call[0].method.as_str(), found.by_call[0].status), ("POST", Some(503)));
    }
}
