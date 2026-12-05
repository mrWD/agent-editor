//! Two answers to the same request, compared: one from the base, one from the task.
//!
//! A change that makes a service faster must not change what it says. So the
//! two answers are read as JSON and walked side by side, and every place where
//! they part is named by its path, such as `items[3].total`. The order of the
//! keys of an object means nothing; the order of a list does.
//!
//! Some fields change from call to call with no change of the code: the time
//! an answer was made, an id made anew. Those can be named and left out (see
//! [`left_out`]), and the ones a service gives differently to two calls of its
//! own are found by comparing those two calls the same way.

use serde::Serialize;
use serde_json::Value;

/// One place where two answers part. A side that has nothing there is `None`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Difference {
    /// Where, such as `items[3].total`. Empty for the answer as a whole.
    pub path: String,
    pub base: Option<String>,
    pub task: Option<String>,
}

/// This much of a value is shown. The rest is said to be there.
const MOST_SHOWN: usize = 120;
/// No more places than this are looked for: past it the answers are simply different.
pub const MOST_FOUND: usize = 500;

/// A value as it is shown in a difference: on one line, and not all of a long one.
fn shown(value: &Value) -> String {
    let text = match value {
        Value::Array(items) if items.len() > 3 => format!("a list of {}", items.len()),
        Value::Object(fields) if fields.len() > 3 => format!("an object of {} fields", fields.len()),
        other => other.to_string(),
    };
    match text.char_indices().nth(MOST_SHOWN) {
        Some((at, _)) => format!("{}…", &text[..at]),
        None => text,
    }
}

/// The path of a field of an object. A name of plain signs follows a dot; any other is quoted.
fn under(path: &str, name: &str) -> String {
    let plain = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    match (plain, path.is_empty()) {
        (true, true) => name.to_string(),
        (true, false) => format!("{path}.{name}"),
        (false, _) => format!("{path}[{}]", Value::from(name)),
    }
}

/// Two numbers are the same when they count the same: `1` and `1.0` are.
fn same_number(base: &serde_json::Number, task: &serde_json::Number) -> bool {
    base == task || matches!((base.as_f64(), task.as_f64()), (Some(one), Some(other)) if one == other)
}

fn walk(path: &str, base: &Value, task: &Value, found: &mut Vec<Difference>) {
    if found.len() >= MOST_FOUND {
        return;
    }
    match (base, task) {
        (Value::Object(before), Value::Object(after)) => {
            for (name, value) in before {
                match after.get(name) {
                    Some(other) => walk(&under(path, name), value, other, found),
                    None => found.push(Difference { path: under(path, name), base: Some(shown(value)), task: None }),
                }
            }
            for (name, value) in after {
                if !before.contains_key(name) {
                    found.push(Difference { path: under(path, name), base: None, task: Some(shown(value)) });
                }
            }
        }
        (Value::Array(before), Value::Array(after)) => {
            if before.len() != after.len() {
                let count = |n: usize| format!("{n} {}", if n == 1 { "item" } else { "items" });
                found.push(Difference {
                    path: path.to_string(),
                    base: Some(count(before.len())),
                    task: Some(count(after.len())),
                });
            }
            for (at, (one, other)) in before.iter().zip(after).enumerate() {
                walk(&format!("{path}[{at}]"), one, other, found);
            }
        }
        (Value::Number(before), Value::Number(after)) if same_number(before, after) => {}
        (before, after) if before == after => {}
        (before, after) => {
            found.push(Difference { path: path.to_string(), base: Some(shown(before)), task: Some(shown(after)) })
        }
    }
}

/// Every place where two answers part: the fields of an object by name, what the task added
/// after what both have. At most [`MOST_FOUND`].
pub fn differences(base: &Value, task: &Value) -> Vec<Difference> {
    let mut found = Vec::new();
    walk("", base, task, &mut found);
    found.truncate(MOST_FOUND);
    found
}

/// A path with the place in each list left open: `items[3].total` is `items[].total`.
/// The same field of every item of a list is one field to a person.
pub fn open(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut signs = path.chars().peekable();
    while let Some(sign) = signs.next() {
        out.push(sign);
        if sign == '[' && signs.peek().is_some_and(char::is_ascii_digit) {
            while signs.peek().is_some_and(char::is_ascii_digit) {
                signs.next();
            }
        }
    }
    out
}

/// Whether a path is one of those named, or lies under one of them.
///
/// A name alone, such as `updated_at`, means that field wherever it is. A path,
/// such as `items[].id`, means that place alone, with `[]` for any item of a list.
pub fn left_out(path: &str, named: &[String]) -> bool {
    let path = open(path);
    named.iter().map(|one| open(one.trim())).filter(|one| !one.is_empty()).any(|one| {
        let under_it = |whole: &str| {
            whole == one || whole.strip_prefix(one.as_str()).is_some_and(|rest| rest.starts_with(['.', '[']))
        };
        if under_it(&path) {
            return true;
        }
        // A name alone: any field of that name on the way down.
        let plain = !one.contains(['.', '[']);
        plain && path.split(['.', '[']).any(|part| part == one)
    })
}

/// Where two texts that are not JSON part: the first line that differs, as a difference.
pub fn first_line(base: &str, task: &str) -> Option<Difference> {
    if base == task {
        return None;
    }
    let cut = |line: &str| match line.char_indices().nth(MOST_SHOWN) {
        Some((at, _)) => format!("{}…", &line[..at]),
        None => line.to_string(),
    };
    let (mut before, mut after) = (base.lines(), task.lines());
    let mut number = 1;
    loop {
        match (before.next(), after.next()) {
            (Some(one), Some(other)) if one == other => number += 1,
            // Only how the last line ends: nothing a reader of the answer sees.
            (None, None) => return None,
            (one, other) => {
                return Some(Difference { path: format!("line {number}"), base: one.map(cut), task: other.map(cut) });
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn places(found: &[Difference]) -> Vec<&str> {
        found.iter().map(|one| one.path.as_str()).collect()
    }

    #[test]
    fn answers_that_say_the_same_have_no_difference_whatever_the_order_of_their_keys() {
        let base: Value =
            serde_json::from_str(r#"{"id": 7, "total": 12.0, "lines": [{"sku": "tea", "n": 1}]}"#).unwrap();
        let task: Value =
            serde_json::from_str(r#"{"lines": [{"n": 1.0, "sku": "tea"}], "total": 12, "id": 7}"#).unwrap();
        assert_eq!(differences(&base, &task), []);
    }

    #[test]
    fn every_place_where_two_answers_part_is_named_by_its_path() {
        let base =
            json!({ "id": 7, "total": 12, "buyer": { "name": "Ann" }, "lines": [{ "sku": "tea" }, { "sku": "cup" }] });
        let task =
            json!({ "id": 7, "total": "12", "buyer": {}, "lines": [{ "sku": "tea" }, { "sku": "mug" }], "odd key": 1 });
        let found = differences(&base, &task);
        assert_eq!(places(&found), ["buyer.name", "lines[1].sku", "total", "[\"odd key\"]"]);
        assert_eq!((found[2].base.as_deref(), found[2].task.as_deref()), (Some("12"), Some("\"12\"")));
        assert_eq!((found[0].base.as_deref(), found[0].task.as_deref()), (Some("\"Ann\""), None), "gone in the task");
        assert_eq!((found[3].base.as_deref(), found[3].task.as_deref()), (None, Some("1")), "new in the task");
    }

    #[test]
    fn a_list_of_another_length_is_said_once_and_what_both_have_is_still_compared() {
        let found = differences(&json!([1, 2, 3]), &json!([1, 5]));
        assert_eq!(places(&found), ["", "[1]"]);
        assert_eq!((found[0].base.as_deref(), found[0].task.as_deref()), (Some("3 items"), Some("2 items")));
    }

    #[test]
    fn a_long_value_is_not_shown_whole() {
        let found = differences(&json!({ "rows": [1, 2, 3, 4] }), &json!({ "rows": "x".repeat(400) }));
        assert_eq!(found[0].base.as_deref(), Some("a list of 4"));
        assert_eq!(found[0].task.as_ref().unwrap().chars().count(), MOST_SHOWN + 1);
    }

    #[test]
    fn a_field_is_left_out_by_its_name_anywhere_or_by_its_path() {
        let named = |all: &[&str]| all.iter().map(|one| one.to_string()).collect::<Vec<_>>();
        assert_eq!(open("items[12].lines[0].id"), "items[].lines[].id");
        // A name alone is that field wherever it is, and everything under it.
        assert!(left_out("updated_at", &named(&["updated_at"])));
        assert!(left_out("items[3].updated_at", &named(&["updated_at"])));
        assert!(left_out("meta.trace.span", &named(&["trace"])));
        assert!(!left_out("items[3].updated_at_all", &named(&["updated_at"])));
        // A path is that place alone.
        assert!(left_out("items[3].id", &named(&["items[].id"])));
        assert!(left_out("items[3].id", &named(&[" items[0].id "])), "the item named is any item");
        assert!(!left_out("buyer.id", &named(&["items[].id"])));
        assert!(!left_out("id", &named(&[""])));
    }

    #[test]
    fn texts_that_are_not_json_part_at_a_line() {
        assert_eq!(first_line("a\nb\n", "a\nb\n"), None);
        let found = first_line("a\nb\nc", "a\nB\nc").unwrap();
        assert_eq!(
            (found.path.as_str(), found.base.as_deref(), found.task.as_deref()),
            ("line 2", Some("b"), Some("B"))
        );
        assert_eq!(first_line("a", "a\nb").unwrap().base, None, "the base ends first");
    }
}
