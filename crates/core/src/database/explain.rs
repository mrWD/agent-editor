//! How a database means to answer a query, read and said in words.
//!
//! A trace says a query took long. The plan says why: it reads all of a large
//! table to find a few rows, it sorts far more rows than it gives back, the
//! planner expected ten rows and got fifty thousand. `EXPLAIN` gives the plan
//! without running the query, so asking costs nothing and changes nothing.
//!
//! A query from a trace comes without its values: `where status = ?`. So it
//! is planned the way the database plans a statement whose values it does not
//! know yet: prepared, with the plan for any values asked for. That is the
//! plan a service gets too once it has sent the same statement a few times.
//!
//! `EXPLAIN ANALYZE` runs the query for real and says what happened beside
//! what was expected. It is asked for only when the user says so, only for a
//! query that has its values, and in a session that cannot write.
//!
//! Only PostgreSQL is read so far.

use super::catalogue::{LARGE, rows_words};
use anyhow::{Result, anyhow, bail};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;

/// A sort of this many rows is worth a word.
const LARGE_SORT: u64 = 50_000;
/// The planner's guess is off when it and what came differ this many times over, on this many rows or more.
const FAR_OFF: f64 = 10.0;
const FAR_OFF_FROM: u64 = 1_000;
/// How deep a plan is followed.
const DEEPEST: usize = 64;

/// A query with its values written as `$1`, `$2`, …, and how many there are.
///
/// Drivers write a value that comes later in their own ways: `?`, `%s`,
/// `%(name)s`, `:name`. PostgreSQL itself knows only the numbered one. A name
/// used twice is one value. What stands in quotes is left alone, and so is a
/// cast (`::text`).
pub fn numbered(sql: &str) -> (String, usize) {
    let signs: Vec<char> = sql.chars().collect();
    let mut out = String::with_capacity(sql.len() + 8);
    let mut names: Vec<String> = Vec::new();
    let mut count = 0usize;
    let mut at = 0;
    let named = |name: String, names: &mut Vec<String>, count: &mut usize| -> usize {
        match names.iter().position(|known| *known == name) {
            Some(place) => place + 1,
            None => {
                names.push(name);
                *count = names.len().max(*count);
                names.len()
            }
        }
    };
    let word = |from: usize| -> usize {
        let mut end = from;
        while end < signs.len() && (signs[end].is_alphanumeric() || signs[end] == '_') {
            end += 1;
        }
        end
    };
    while at < signs.len() {
        let sign = signs[at];
        let next = signs.get(at + 1).copied();
        match sign {
            // What stands in quotes is text or a name, not a place for a value.
            '\'' | '"' => {
                let mut end = at + 1;
                while end < signs.len() {
                    if signs[end] == sign {
                        if signs.get(end + 1) == Some(&sign) {
                            end += 2;
                            continue;
                        }
                        break;
                    }
                    end += 1;
                }
                let end = (end + 1).min(signs.len());
                out.extend(&signs[at..end]);
                at = end;
            }
            // A value that is numbered already: the highest number says how many there are.
            '$' if next.is_some_and(|sign| sign.is_ascii_digit()) => {
                let end = word(at + 1);
                let digits: String = signs[at + 1..end].iter().collect();
                count = count.max(digits.parse().unwrap_or(0));
                out.push('$');
                out.push_str(&digits);
                at = end;
            }
            '?' => {
                // Each `?` is a value of its own; it gets a name nobody else has.
                let number = named(format!("?{at}"), &mut names, &mut count);
                out.push_str(&format!("${number}"));
                at += 1;
            }
            '%' if next == Some('%') => {
                out.push('%');
                at += 2;
            }
            '%' if next == Some('s') => {
                let number = named(format!("%{at}"), &mut names, &mut count);
                out.push_str(&format!("${number}"));
                at += 2;
            }
            '%' if next == Some('(') => {
                let end = word(at + 2);
                if signs.get(end) == Some(&')') && signs.get(end + 1) == Some(&'s') && end > at + 2 {
                    let number = named(signs[at + 2..end].iter().collect(), &mut names, &mut count);
                    out.push_str(&format!("${number}"));
                    at = end + 2;
                } else {
                    out.push(sign);
                    at += 1;
                }
            }
            // "::text" is a cast, and so is what follows it.
            ':' if next == Some(':') => {
                out.push_str("::");
                at += 2;
            }
            ':' if next.is_some_and(|sign| sign.is_alphabetic() || sign == '_') => {
                let end = word(at + 1);
                let number = named(signs[at + 1..end].iter().collect(), &mut names, &mut count);
                out.push_str(&format!("${number}"));
                at = end;
            }
            _ => {
                out.push(sign);
                at += 1;
            }
        }
    }
    (out, count)
}

/// What is sent to the database to get the plan of a query, as JSON. `Err` for what is not one
/// query, and for a real run of a query that has no values.
pub fn question(sql: &str, analyze: bool) -> Result<String> {
    let sql = sql.trim().trim_end_matches(';').trim();
    if sql.is_empty() {
        bail!("Write a query first");
    }
    let (numbered, values) = numbered(sql);
    // One statement: what follows a semicolon would be run, not explained.
    let mut bare = String::new();
    let mut quote: Option<char> = None;
    for sign in numbered.chars() {
        match quote {
            Some(open) if sign == open => quote = None,
            Some(_) => {}
            None if sign == '\'' || sign == '"' => quote = Some(sign),
            None => bare.push(sign),
        }
    }
    if bare.contains(';') {
        bail!("Only one query can be explained at a time");
    }
    let options = if analyze { "analyze, buffers, format json" } else { "format json" };
    if values == 0 {
        return Ok(format!("explain ({options}) {numbered}"));
    }
    if analyze {
        bail!(
            "This query has places for values and no values, so it cannot be run for real. Put values in their places to see what it does"
        );
    }
    let nothing = vec!["null"; values].join(", ");
    Ok(format!(
        "set plan_cache_mode = force_generic_plan; prepare ae_explained as {numbered}; explain ({options}) execute ae_explained({nothing})"
    ))
}

/// One step of a plan, as a line.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Line {
    pub depth: usize,
    pub text: String,
}

/// A plan as it is shown: its steps from the outermost in, and what they show.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Reading {
    pub lines: Vec<Line>,
    /// What is wrong with the plan, in sentences. Empty when nothing stands out.
    pub findings: Vec<String>,
    /// The query was run for real, and the lines have what happened beside what was expected.
    pub analyzed: bool,
    /// The plan is the one for values that are not known: the query came without them.
    pub generic: bool,
    /// How long the run took, in milliseconds, when it was run.
    pub took: Option<f64>,
}

fn text_of<'a>(node: &'a Value, name: &str) -> &'a str {
    node.get(name).and_then(Value::as_str).unwrap_or_default()
}

fn count_of(node: &Value, name: &str) -> Option<u64> {
    node.get(name).and_then(Value::as_f64).map(|n| n.max(0.0) as u64)
}

/// What a step reads: "Seq Scan on orders", "Index Scan using ix_orders_buyer on orders".
fn step_words(node: &Value) -> String {
    let mut words = text_of(node, "Node Type").to_string();
    let join = text_of(node, "Join Type");
    if !join.is_empty() && join != "Inner" {
        words = format!("{join} {words}");
    }
    let index = text_of(node, "Index Name");
    if !index.is_empty() {
        words.push_str(&format!(" using {index}"));
    }
    let relation = text_of(node, "Relation Name");
    if !relation.is_empty() {
        words.push_str(&format!(" on {relation}"));
    }
    words
}

/// Whether what came from a step is far from what the planner expected of it.
fn far_off(node: &Value) -> bool {
    let (Some(expected), Some(came)) = (count_of(node, "Plan Rows"), count_of(node, "Actual Rows")) else {
        return false;
    };
    let (low, high) = (expected.min(came).max(1) as f64, expected.max(came) as f64);
    high >= FAR_OFF_FROM as f64 && high / low >= FAR_OFF
}

fn walk(
    node: &Value,
    depth: usize,
    under_limit: bool,
    sizes: &HashMap<String, u64>,
    analyzed: bool,
    out: &mut Reading,
) {
    if depth > DEEPEST {
        return;
    }
    let kind = text_of(node, "Node Type");
    let relation = text_of(node, "Relation Name");
    let expected = count_of(node, "Plan Rows").unwrap_or(0);
    let came = count_of(node, "Actual Rows");
    let loops = count_of(node, "Actual Loops").unwrap_or(1).max(1);

    let mut text = step_words(node);
    for (name, label) in [("Filter", "where"), ("Index Cond", "by"), ("Hash Cond", "on"), ("Merge Cond", "on")] {
        let said = text_of(node, name);
        if !said.is_empty() {
            text.push_str(&format!(", {label} {said}"));
        }
    }
    if let Some(keys) = node.get("Sort Key").and_then(Value::as_array) {
        let keys: Vec<&str> = keys.iter().filter_map(Value::as_str).collect();
        text.push_str(&format!(", by {}", keys.join(", ")));
    }
    text.push_str(&match came {
        Some(came) => format!(": expected {expected} rows, got {}", came * loops),
        None => format!(": {}", rows_words(expected)),
    });
    out.lines.push(Line { depth, text });

    // The whole of a large table read to find some of it.
    let size = sizes.get(relation).copied().unwrap_or(0);
    if kind == "Seq Scan" && size >= LARGE && !under_limit {
        let filter = text_of(node, "Filter");
        out.findings.push(match filter.is_empty() {
            true => format!("All of `{relation}` is read ({}): the query asks for every row of it", rows_words(size)),
            false => format!(
                "All of `{relation}` is read ({}) to find the rows where `{filter}`: no index serves that",
                rows_words(size)
            ),
        });
    }
    // A sort of many rows, and one that did not fit in memory.
    if kind == "Sort" {
        let keys: Vec<&str> =
            node.get("Sort Key").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).collect();
        let method = text_of(node, "Sort Method");
        let space = text_of(node, "Sort Space Type");
        if space == "Disk" || method.contains("external") {
            let used = count_of(node, "Sort Space Used").map_or(String::new(), |kb| format!(" ({kb} kB)"));
            out.findings
                .push(format!("The sort by `{}` did not fit in memory and went to disk{used}", keys.join(", ")));
        } else if expected >= LARGE_SORT && !under_limit {
            out.findings.push(format!(
                "{} are sorted by `{}`: an index in that order would give them sorted",
                capital(&rows_words(expected)),
                keys.join(", ")
            ));
        }
    }
    let children: Vec<&Value> = node.get("Plans").and_then(Value::as_array).into_iter().flatten().collect();
    // What the planner expected against what came. A guess that is off at the bottom is off all
    // the way up: it is said once, at the step where it starts.
    if far_off(node) && !children.iter().any(|child| far_off(child)) {
        let whose = if relation.is_empty() { step_words(node) } else { format!("`{relation}`") };
        out.findings.push(format!(
            "The planner expected {expected} rows from {whose} and got {}: what it knows of the table is out of date, and `analyze` brings it up to date",
            came.unwrap_or(0)
        ));
    }
    // For every row of the one side, all of a large table on the other.
    if kind == "Nested Loop" {
        if let Some(inner) = children.get(1) {
            let inner_relation = text_of(inner, "Relation Name");
            let inner_size = sizes.get(inner_relation).copied().unwrap_or(0);
            if text_of(inner, "Node Type") == "Seq Scan" && inner_size >= LARGE {
                out.findings.push(format!(
                    "For every row of the one side, all of `{inner_relation}` is read ({}): the join has no index to go by",
                    rows_words(inner_size)
                ));
            }
        }
    }
    let limited = under_limit || kind == "Limit";
    for child in children {
        walk(child, depth + 1, limited, sizes, analyzed, out);
    }
}

fn capital(text: &str) -> String {
    let mut signs = text.chars();
    match signs.next() {
        Some(first) => first.to_uppercase().collect::<String>() + signs.as_str(),
        None => String::new(),
    }
}

/// Reads what `EXPLAIN (FORMAT JSON)` gave. `sizes` is how many rows each table has, to tell a
/// large table from a small one: a whole reading of ten rows is how ten rows are best read.
pub fn read(plan: &str, sizes: &HashMap<String, u64>, generic: bool) -> Result<Reading> {
    let parsed: Value =
        serde_json::from_str(plan).map_err(|_| anyhow!("The database gave a plan that could not be read"))?;
    let top = parsed.get(0).ok_or_else(|| anyhow!("The database gave no plan"))?;
    let root = top.get("Plan").ok_or_else(|| anyhow!("The database gave no plan"))?;
    let analyzed = root.get("Actual Rows").is_some();
    let mut out = Reading {
        lines: Vec::new(),
        findings: Vec::new(),
        analyzed,
        generic,
        took: top.get("Execution Time").and_then(Value::as_f64),
    };
    walk(root, 0, false, sizes, analyzed, &mut out);
    // A step that stands under a nested loop is walked once and may be found twice by two rules.
    let mut seen = Vec::new();
    out.findings.retain(|one| {
        let new = !seen.contains(one);
        seen.push(one.clone());
        new
    });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sizes() -> HashMap<String, u64> {
        [("orders", 120_000u64), ("lines", 300_000), ("buyers", 200)]
            .into_iter()
            .map(|(name, rows)| (name.to_string(), rows))
            .collect()
    }

    #[test]
    fn the_places_for_values_of_every_driver_become_numbered_ones() {
        assert_eq!(
            numbered("select * from t where a = ? and b = ?"),
            ("select * from t where a = $1 and b = $2".into(), 2)
        );
        assert_eq!(
            numbered("select * from t where a = %s and b like 'x%%y'"),
            ("select * from t where a = $1 and b like 'x%%y'".into(), 1)
        );
        // A name used twice is one value; a cast is not a name.
        assert_eq!(
            numbered("select :id::text, x from t where id = :id or owner = :owner"),
            ("select $1::text, x from t where id = $1 or owner = $2".into(), 2)
        );
        assert_eq!(numbered("where a = %(first)s or b = %(first)s"), ("where a = $1 or b = $1".into(), 1));
        // Numbered already: the highest number says how many.
        assert_eq!(numbered("where a = $2 and b = $1").1, 2);
        // What stands in quotes is left alone.
        assert_eq!(numbered("select '?', \"a?b\", ':x', 'it''s ?' from t").1, 0);
        assert_eq!(numbered("select 10 % 3").0, "select 10 % 3");
    }

    #[test]
    fn a_query_without_its_values_is_planned_for_any_values() {
        assert_eq!(question("select 1;", false).unwrap(), "explain (format json) select 1");
        assert_eq!(
            question("select * from orders where status = ? and sku = ?", false).unwrap(),
            "set plan_cache_mode = force_generic_plan; prepare ae_explained as select * from orders where status = $1 and sku = $2; explain (format json) execute ae_explained(null, null)"
        );
        assert_eq!(question("select 1", true).unwrap(), "explain (analyze, buffers, format json) select 1");
        // It is never run for real without values, and two statements are never sent as one.
        assert!(question("select * from t where a = ?", true).unwrap_err().to_string().contains("no values"));
        assert!(question("select 1; drop table t", false).unwrap_err().to_string().contains("one query"));
        assert!(question("select ';' from t", false).is_ok());
        assert!(question("  ", false).is_err());
    }

    #[test]
    fn a_large_table_read_whole_and_a_large_sort_are_said() {
        let plan = json!([{ "Plan": {
            "Node Type": "Sort", "Plan Rows": 60000, "Sort Key": ["made_at"],
            "Plans": [{ "Node Type": "Seq Scan", "Relation Name": "orders", "Plan Rows": 60000, "Filter": "(status = $1)" }]
        } }]);
        let found = read(&plan.to_string(), &sizes(), true).unwrap();
        assert_eq!(
            found.lines,
            [
                Line { depth: 0, text: "Sort, by made_at: about 60,000 rows".into() },
                Line { depth: 1, text: "Seq Scan on orders, where (status = $1): about 60,000 rows".into() }
            ]
        );
        assert_eq!(
            found.findings,
            [
                "About 60,000 rows are sorted by `made_at`: an index in that order would give them sorted",
                "All of `orders` is read (about 120,000 rows) to find the rows where `(status = $1)`: no index serves that"
            ]
        );
        assert!((found.generic, found.analyzed, found.took) == (true, false, None));
    }

    #[test]
    fn a_small_table_read_whole_and_a_reading_by_an_index_are_as_they_should_be() {
        let plan = json!([{ "Plan": {
            "Node Type": "Hash Join", "Join Type": "Left", "Plan Rows": 60, "Hash Cond": "(o.buyer_id = b.id)",
            "Plans": [
                { "Node Type": "Index Scan", "Index Name": "ix_orders_buyer", "Relation Name": "orders", "Plan Rows": 60, "Index Cond": "(buyer_id = 7)" },
                { "Node Type": "Hash", "Plan Rows": 200, "Plans": [{ "Node Type": "Seq Scan", "Relation Name": "buyers", "Plan Rows": 200 }] }
            ]
        } }]);
        let found = read(&plan.to_string(), &sizes(), false).unwrap();
        assert_eq!(found.findings, Vec::<String>::new());
        assert_eq!(found.lines[0].text, "Left Hash Join, on (o.buyer_id = b.id): about 60 rows");
        assert_eq!(found.lines[1].text, "Index Scan using ix_orders_buyer on orders, by (buyer_id = 7): about 60 rows");
        assert_eq!(found.lines[3].depth, 2);
        // The first rows of a large table, under a limit, are not "all of it".
        let limited = json!([{ "Plan": { "Node Type": "Limit", "Plan Rows": 10,
            "Plans": [{ "Node Type": "Seq Scan", "Relation Name": "orders", "Plan Rows": 120000 }] } }]);
        assert_eq!(read(&limited.to_string(), &sizes(), false).unwrap().findings, Vec::<String>::new());
    }

    #[test]
    fn a_run_for_real_says_where_the_planner_was_far_off_and_what_went_to_disk() {
        let plan = json!([{ "Execution Time": 412.5, "Plan": {
            "Node Type": "Sort", "Plan Rows": 10, "Actual Rows": 48000, "Actual Loops": 1, "Sort Key": ["total"],
            "Sort Method": "external merge", "Sort Space Used": 9216, "Sort Space Type": "Disk",
            "Plans": [{ "Node Type": "Nested Loop", "Plan Rows": 10, "Actual Rows": 48000, "Actual Loops": 1, "Plans": [
                { "Node Type": "Index Scan", "Index Name": "ix_orders_buyer", "Relation Name": "orders", "Plan Rows": 60, "Actual Rows": 60, "Actual Loops": 1 },
                { "Node Type": "Seq Scan", "Relation Name": "lines", "Plan Rows": 3, "Actual Rows": 800, "Actual Loops": 60, "Filter": "(order_id = o.id)" }
            ] }]
        } }]);
        let found = read(&plan.to_string(), &sizes(), false).unwrap();
        assert!((found.analyzed, found.took) == (true, Some(412.5)));
        assert_eq!(found.lines[0].text, "Sort, by total: expected 10 rows, got 48000");
        assert_eq!(found.lines[3].text, "Seq Scan on lines, where (order_id = o.id): expected 3 rows, got 48000");
        assert_eq!(
            found.findings,
            [
                "The sort by `total` did not fit in memory and went to disk (9216 kB)",
                "The planner expected 10 rows from Nested Loop and got 48000: what it knows of the table is out of date, and `analyze` brings it up to date",
                "For every row of the one side, all of `lines` is read (about 300,000 rows): the join has no index to go by",
                "All of `lines` is read (about 300,000 rows) to find the rows where `(order_id = o.id)`: no index serves that"
            ]
        );
    }

    #[test]
    fn what_is_not_a_plan_is_refused_in_words() {
        assert!(read("not json", &sizes(), false).is_err());
        assert!(read("[]", &sizes(), false).unwrap_err().to_string().contains("no plan"));
    }
}
