//! What a task changes in the contract of an API.
//!
//! Two descriptions are compared: the one of the base and the one of the
//! task's branch. Every difference is said in a sentence and weighed by what
//! it does to a client that was written against the base:
//!
//! - **breaking**: such a client stops working. An operation is gone, a
//!   request needs something it did not need, an answer lost a field or a
//!   field changed its kind.
//! - **careful**: such a client keeps working unless it leaned on the detail.
//!   A field may now be missing or nothing, a value it never saw may come back.
//! - **safe**: only more is offered.
//!
//! The weighing follows who writes and who reads. A request is written by the
//! client, so what the service newly demands breaks it. An answer is read by
//! the client, so what the service no longer gives breaks it.

use super::spec::{self, Leaf, METHODS, Shape};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

/// How many differences are said. A description that changed more than this was rewritten.
const MOST: usize = 400;

/// One difference between the base and the branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Change {
    /// The operation it is about, as the branch spells it (or the base, for one that is gone).
    pub operation: String,
    /// "breaking", "careful" or "safe".
    pub level: &'static str,
    pub text: String,
    /// What changed, field by field, the base before the branch: `query month.required: false → true`,
    /// `200 · total: number → string`. `None` where the sentence says it all: an operation gone or new.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<String>,
    /// Why it matters to a client written against the base, in a sentence. `None` where no
    /// sentence was written for the kind of change.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
}

impl Change {
    /// A difference said in a sentence alone, with no field-level change and no reason.
    pub fn plain(operation: impl Into<String>, level: &'static str, text: impl Into<String>) -> Change {
        Change { operation: operation.into(), level, text: text.into(), delta: None, why: None }
    }
}

/// Why each kind of difference matters to a client that was written against the base.
mod why {
    pub const SAFE: &str = "Only more is offered: a client written against the base works as before.";
    pub const NEEDED: &str =
        "A client written against the base does not send it, so its requests no longer meet the contract.";
    pub const NOW_NEEDED: &str =
        "A client written against the base may leave it out, and such a request no longer meets the contract.";
    pub const NARROWER: &str = "A client written against the base may send a value the contract no longer takes.";
    pub const NOT_NULL: &str =
        "A client written against the base may send null here, and the contract no longer takes it.";
    pub const NO_LONGER_TAKEN: &str =
        "A client that still sends it may be refused by a strict service, or have it ignored.";
    pub const GONE_FIELD: &str = "A client that reads it finds nothing there now.";
    pub const MAY_BE_MISSING: &str = "A client that counts on it being there may now find it missing.";
    pub const MAY_BE_NULL: &str = "A client that does not check it for null may fail on it.";
    pub const NEW_VALUES: &str = "A client that knows only the values it was written for may not handle the new ones.";
    pub const DEPRECATED: &str = "Clients still work, but the description says it is on its way out.";
    pub const STATUS_GONE: &str =
        "A client written against the base waits for this status, and the contract no longer lists it.";
    pub const OTHER_STATUS_GONE: &str = "A client that handles this status will not see it again, by the contract.";
    pub const UNDESCRIBED: &str = "A client that reads this answer by its description has nothing to read it by now.";
    pub const NEW_STATUS: &str = "A client that knows only the statuses it was written for may not handle this one.";
    pub const GONE_OPERATION: &str =
        "A client written against the base still calls it, and it is no longer in the contract.";
    pub const BODY_NEEDED: &str = "A client written against the base sends no body, and the contract now asks for one.";
    pub const BODY_NOW_NEEDED: &str =
        "A client written against the base may send no body, and such a request no longer meets the contract.";

    /// A kind changed in what the client writes.
    pub fn sent(was: &str, now: &str) -> String {
        format!("A client written against the base sends {was} here, and the contract now asks for {now}.")
    }

    /// A kind changed in what the client reads.
    pub fn read(was: &str, now: &str) -> String {
        format!("A client written against the base reads {was} here, and now gets {now}.")
    }
}

/// What is said of one difference: its weight, its sentence, what changed, and why it matters.
type Say<'a> = &'a mut dyn FnMut(&'static str, String, String, String);

/// "`at`: was → now", the way a field-level change is shown. Nothing on a side is a dash.
fn delta(at: &str, was: &str, now: &str) -> String {
    format!("{at}: {was} → {now}")
}

/// Where a place of a body or an answer is, for a field-level change: `body · count`, `200 · total`,
/// or the top alone for the whole of it.
fn spot(top: &str, name: &str) -> String {
    if name.is_empty() { top.to_string() } else { format!("{top} · {name}") }
}

/// The values a place may take, as a field-level change shows them: at most a few.
fn values_shown(values: &[String]) -> String {
    const MOST_VALUES: usize = 6;
    let mut shown: Vec<String> = values.iter().take(MOST_VALUES).map(|value| format!("\"{value}\"")).collect();
    if values.len() > MOST_VALUES {
        shown.push("…".into());
    }
    if shown.is_empty() { "any".into() } else { shown.join(" | ") }
}

/// Everything of one operation that a client depends on.
struct Detail {
    /// The method and the path as written.
    id: String,
    deprecated: bool,
    /// By where it goes and its name: whether it is required, and its kind.
    parameters: BTreeMap<(String, String), (bool, String)>,
    /// Whether a body must be sent, and its shape.
    body: Option<(bool, Shape)>,
    /// The shape of each answer, by status. An answer without a described body has no shape.
    answers: BTreeMap<String, Option<Shape>>,
}

/// A path with the names of its blanks taken out: `/users/{id}` and `/users/{user_id}` are the same path.
fn blank(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    let mut inside = false;
    for sign in path.chars() {
        match sign {
            '{' => {
                inside = true;
                out.push_str("{}");
            }
            '}' => inside = false,
            _ if inside => {}
            other => out.push(other),
        }
    }
    out
}

fn details(spec: &Value) -> BTreeMap<String, Detail> {
    let mut found = BTreeMap::new();
    let Some(paths) = spec.get("paths").and_then(Value::as_object) else { return found };
    for (path, item) in paths {
        let item = spec::resolve(spec, item);
        for method in METHODS {
            let Some(operation) = item.get(method).filter(|one| one.is_object()) else { continue };
            let parameters = spec::parameters_of(spec, item, operation)
                .into_iter()
                .map(|one| {
                    let word = |name: &str| one.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
                    let (name, place) = (word("name"), word("in"));
                    let required = one.get("required").and_then(Value::as_bool).unwrap_or(false) || place == "path";
                    // The name of a blank in the path is the author's own business.
                    let name = if place == "path" { String::new() } else { name };
                    ((place, name), (required, spec::kind_of(spec, spec::parameter_schema(one))))
                })
                .collect();
            let body = spec::body_of(spec, operation).map(|(required, _, content)| {
                (required, content.get("schema").map(|schema| spec::shape(spec, schema)).unwrap_or_default())
            });
            let answers = operation
                .get("responses")
                .and_then(Value::as_object)
                .map(|all| {
                    all.iter()
                        .map(|(status, answer)| {
                            (status.clone(), spec::answer_schema(spec, answer).map(|schema| spec::shape(spec, schema)))
                        })
                        .collect()
                })
                .unwrap_or_default();
            found.insert(
                format!("{} {}", method.to_uppercase(), blank(path)),
                Detail {
                    id: format!("{} {path}", method.to_uppercase()),
                    deprecated: operation.get("deprecated").and_then(Value::as_bool).unwrap_or(false),
                    parameters,
                    body,
                    answers,
                },
            );
        }
    }
    found
}

/// How a place is said: its way from the top in code marks, or "the whole" for the top itself.
fn place(name: &str) -> String {
    if name.is_empty() { "the whole of it".into() } else { format!("`{name}`") }
}

/// Whether everything above a place is required too: only then is the place itself certain to matter.
fn certain(shape: &Shape, name: &str) -> bool {
    let mut at = name;
    loop {
        if !shape.get(at).is_some_and(|leaf| leaf.required) {
            return false;
        }
        // One step up: over a field's dot or a list's brackets.
        let up = match (at.rfind('.'), at.rfind("[]")) {
            (Some(dot), Some(list)) => dot.max(list),
            (Some(dot), None) => dot,
            (None, Some(list)) => list,
            (None, None) => return true,
        };
        at = &at[..up];
    }
}

/// Whether the thing a place is in is itself missing from the other shape: saying that thing says it all.
fn goes_with_parent(other: &Shape, name: &str) -> bool {
    name.rfind(['.', '[']).is_some_and(|up| !name[..up].is_empty() && !other.contains_key(&name[..up]))
}

fn values_lost(before: &Leaf, after: &Leaf) -> Vec<String> {
    if after.values.is_empty() {
        return Vec::new();
    }
    before.values.iter().filter(|value| !after.values.contains(value)).cloned().collect()
}

fn values_gained(before: &Leaf, after: &Leaf) -> Vec<String> {
    if before.values.is_empty() {
        return Vec::new();
    }
    after.values.iter().filter(|value| !before.values.contains(value)).cloned().collect()
}

fn quoted(values: &[String]) -> String {
    values.iter().map(|value| format!("\"{value}\"")).collect::<Vec<_>>().join(", ")
}

/// Whether a place is one the holder must have, as a field-level change says it.
fn needed(required: bool) -> &'static str {
    if required { "required" } else { "optional" }
}

/// What changed in something the client writes. `top` is where it is, for a field-level change: `body`.
fn written(before: &Shape, after: &Shape, what: &str, top: &str, say: Say) {
    for (name, now) in after {
        let at = spot(top, name);
        match before.get(name) {
            None if goes_with_parent(before, name) => {}
            None if certain(after, name) => say(
                "breaking",
                format!("{what} now needs {}", place(name)),
                delta(&at, "—", "required"),
                why::NEEDED.into(),
            ),
            None => say(
                "safe",
                format!("{what} takes a new {}", place(name)),
                delta(&at, "—", "optional"),
                why::SAFE.into(),
            ),
            Some(was) => {
                if was.kind != now.kind {
                    say(
                        "breaking",
                        format!("{} in {what} is now {} (it was {})", place(name), now.kind, was.kind),
                        delta(&at, &was.kind, &now.kind),
                        why::sent(&was.kind, &now.kind),
                    );
                }
                if !was.required && now.required && certain(after, name) {
                    say(
                        "breaking",
                        format!("{what} now needs {}", place(name)),
                        delta(&format!("{at}.required"), "false", "true"),
                        why::NOW_NEEDED.into(),
                    );
                }
                let lost = values_lost(was, now);
                if !lost.is_empty() || (was.values.is_empty() && !now.values.is_empty() && was.kind == now.kind) {
                    let which = match lost.is_empty() {
                        true => format!("takes only {}", quoted(&now.values)),
                        false => format!("no longer takes {}", quoted(&lost)),
                    };
                    say(
                        "breaking",
                        format!("{} in {what} {which}", place(name)),
                        delta(&at, &values_shown(&was.values), &values_shown(&now.values)),
                        why::NARROWER.into(),
                    );
                }
                if was.nullable && !now.nullable {
                    say(
                        "breaking",
                        format!("{} in {what} may no longer be null", place(name)),
                        delta(&format!("{at}.nullable"), "true", "false"),
                        why::NOT_NULL.into(),
                    );
                }
            }
        }
    }
    for (name, was) in before.iter().filter(|(name, _)| !after.contains_key(*name)) {
        if !goes_with_parent(after, name) {
            say(
                "careful",
                format!("{what} no longer takes {}", place(name)),
                delta(&spot(top, name), needed(was.required), "—"),
                why::NO_LONGER_TAKEN.into(),
            );
        }
    }
}

/// What changed in something the client reads. `top` is where it is, for a field-level change: `200`.
fn read(before: &Shape, after: &Shape, what: &str, top: &str, say: Say) {
    for (name, was) in before {
        let at = spot(top, name);
        match after.get(name) {
            None => {
                if !goes_with_parent(after, name) {
                    say(
                        "breaking",
                        format!("{what} no longer has {}", place(name)),
                        delta(&at, &was.kind, "—"),
                        why::GONE_FIELD.into(),
                    );
                }
            }
            Some(now) => {
                if was.kind != now.kind {
                    say(
                        "breaking",
                        format!("{} in {what} is now {} (it was {})", place(name), now.kind, was.kind),
                        delta(&at, &was.kind, &now.kind),
                        why::read(&was.kind, &now.kind),
                    );
                }
                if was.required && !now.required {
                    say(
                        "careful",
                        format!("{} may now be missing from {what}", place(name)),
                        delta(&format!("{at}.required"), "true", "false"),
                        why::MAY_BE_MISSING.into(),
                    );
                }
                if !was.nullable && now.nullable {
                    say(
                        "careful",
                        format!("{} in {what} may now be null", place(name)),
                        delta(&format!("{at}.nullable"), "false", "true"),
                        why::MAY_BE_NULL.into(),
                    );
                }
                let gained = values_gained(was, now);
                if !gained.is_empty() {
                    say(
                        "careful",
                        format!("{} in {what} can now be {}", place(name), quoted(&gained)),
                        delta(&at, &values_shown(&was.values), &values_shown(&now.values)),
                        why::NEW_VALUES.into(),
                    );
                }
            }
        }
    }
    for (name, now) in after.iter().filter(|(name, _)| !before.contains_key(*name)) {
        if !goes_with_parent(before, name) {
            say(
                "safe",
                format!("{what} has a new {}", place(name)),
                delta(&spot(top, name), "—", &now.kind),
                why::SAFE.into(),
            );
        }
    }
}

fn parameter(key: &(String, String)) -> String {
    match (key.0.as_str(), key.1.as_str()) {
        ("path", _) => "the blank in the path".into(),
        (place, name) => format!("the {place} parameter `{name}`"),
    }
}

/// A parameter as a field-level change names it: `query month`, or `path` for a blank in the path.
fn parameter_at(key: &(String, String)) -> String {
    match (key.0.as_str(), key.1.as_str()) {
        ("path", _) => "path".into(),
        (place, name) => format!("{place} {name}"),
    }
}

fn compare_one(was: &Detail, now: &Detail, say: Say) {
    if !was.deprecated && now.deprecated {
        say(
            "careful",
            "It is marked as deprecated".into(),
            delta("deprecated", "false", "true"),
            why::DEPRECATED.into(),
        );
    }
    for (key, (required, kind)) in &now.parameters {
        let at = parameter_at(key);
        match was.parameters.get(key) {
            None if *required => say(
                "breaking",
                format!("It now needs {}", parameter(key)),
                delta(&at, "—", "required"),
                why::NEEDED.into(),
            ),
            None => say(
                "safe",
                format!("It takes a new {}", &parameter(key)[4..]),
                delta(&at, "—", "optional"),
                why::SAFE.into(),
            ),
            Some((needed_before, before)) => {
                if !needed_before && *required {
                    say(
                        "breaking",
                        format!("It now needs {}", parameter(key)),
                        delta(&format!("{at}.required"), "false", "true"),
                        why::NOW_NEEDED.into(),
                    );
                }
                if before != kind {
                    say(
                        "breaking",
                        format!("{} is now {kind} (it was {before})", capital(&parameter(key))),
                        delta(&at, before, kind),
                        why::sent(before, kind),
                    );
                }
            }
        }
    }
    for (key, (required, _)) in was.parameters.iter().filter(|(key, _)| !now.parameters.contains_key(*key)) {
        say(
            "careful",
            format!("It no longer takes {}", parameter(key)),
            delta(&parameter_at(key), needed(*required), "—"),
            why::NO_LONGER_TAKEN.into(),
        );
    }

    match (&was.body, &now.body) {
        (None, Some((true, _))) => {
            say("breaking", "It now needs a body".into(), delta("body", "—", "required"), why::BODY_NEEDED.into())
        }
        (None, Some((false, _))) => {
            say("safe", "It takes a body now".into(), delta("body", "—", "optional"), why::SAFE.into())
        }
        (Some((required, _)), None) => say(
            "careful",
            "It no longer takes a body".into(),
            delta("body", needed(*required), "—"),
            why::NO_LONGER_TAKEN.into(),
        ),
        (Some((needed_before, before)), Some((required, after))) => {
            if !needed_before && *required {
                say(
                    "breaking",
                    "It now needs a body".into(),
                    delta("body.required", "false", "true"),
                    why::BODY_NOW_NEEDED.into(),
                );
            }
            written(before, after, "the body", "body", say);
        }
        (None, None) => {}
    }

    for (status, before) in &was.answers {
        match now.answers.get(status) {
            None if status.starts_with('2') => say(
                "breaking",
                format!("It no longer answers {status}"),
                delta(status, "answered", "—"),
                why::STATUS_GONE.into(),
            ),
            None => say(
                "careful",
                format!("It no longer answers {status}"),
                delta(status, "answered", "—"),
                why::OTHER_STATUS_GONE.into(),
            ),
            Some(after) => match (before, after) {
                (Some(before), Some(after)) => read(before, after, &format!("the {status} answer"), status, say),
                (Some(_), None) => say(
                    "breaking",
                    format!("The {status} answer no longer says what it holds"),
                    delta(&format!("{status} body"), "described", "—"),
                    why::UNDESCRIBED.into(),
                ),
                _ => {}
            },
        }
    }
    for status in now.answers.keys().filter(|status| !was.answers.contains_key(*status)) {
        say("careful", format!("It can now answer {status}"), delta(status, "—", "answered"), why::NEW_STATUS.into());
    }
}

fn capital(text: &str) -> String {
    let mut signs = text.chars();
    match signs.next() {
        Some(first) => first.to_uppercase().chain(signs).collect(),
        None => String::new(),
    }
}

/// Every difference between two descriptions, the heaviest first, and within a weight in the order of the paths.
pub fn compare(base: &Value, branch: &Value) -> Vec<Change> {
    let (before, after) = (details(base), details(branch));
    let mut changes: Vec<Change> = Vec::new();
    for (key, was) in &before {
        match after.get(key) {
            None => changes.push(Change {
                why: Some(why::GONE_OPERATION.into()),
                ..Change::plain(was.id.clone(), "breaking", "It is gone")
            }),
            Some(now) => {
                let mut said: Vec<(&'static str, String, String, String)> = Vec::new();
                compare_one(was, now, &mut |level, text, delta, why| said.push((level, text, delta, why)));
                // The same sentence can come from two parts of one schema.
                said.dedup();
                changes.extend(said.into_iter().map(|(level, text, delta, why)| Change {
                    operation: now.id.clone(),
                    level,
                    text: capital(&text),
                    delta: Some(delta),
                    why: Some(why),
                }));
            }
        }
    }
    for (key, now) in &after {
        if !before.contains_key(key) {
            changes.push(Change { why: Some(why::SAFE.into()), ..Change::plain(now.id.clone(), "safe", "It is new") });
        }
    }
    let weight = |level: &str| match level {
        "breaking" => 0,
        "careful" => 1,
        _ => 2,
    };
    changes.sort_by_key(|change| weight(change.level));
    changes.truncate(MOST);
    changes
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spec(paths: Value) -> Value {
        json!({ "openapi": "3.0.3", "paths": paths })
    }

    fn order(properties: Value, required: Value) -> Value {
        json!({ "type": "object", "required": required, "properties": properties })
    }

    fn orders(method: &str, body: Option<Value>, answer: Value) -> Value {
        let mut operation =
            json!({ "responses": { "200": { "content": { "application/json": { "schema": answer } } } } });
        if let Some(body) = body {
            operation["requestBody"] = json!({ "content": { "application/json": { "schema": body } } });
        }
        spec(json!({ "/orders": { method: operation } }))
    }

    fn told(base: &Value, branch: &Value) -> Vec<(&'static str, String)> {
        compare(base, branch).into_iter().map(|change| (change.level, change.text)).collect()
    }

    #[test]
    fn two_descriptions_that_are_the_same_differ_in_nothing() {
        let one = orders("get", None, order(json!({ "id": { "type": "integer" } }), json!(["id"])));
        assert!(compare(&one, &one).is_empty());
    }

    #[test]
    fn an_operation_that_is_gone_breaks_and_a_new_one_is_safe() {
        let base =
            spec(json!({ "/orders": { "get": { "responses": {} } }, "/users/{id}": { "get": { "responses": {} } } }));
        let branch = spec(
            json!({ "/users/{user_id}": { "get": { "responses": {} } }, "/carts": { "post": { "responses": {} } } }),
        );
        let changes = compare(&base, &branch);
        assert_eq!(changes.len(), 2, "a blank in a path may be renamed: {changes:?}");
        assert_eq!(
            (changes[0].operation.as_str(), changes[0].level, changes[0].text.as_str()),
            ("GET /orders", "breaking", "It is gone")
        );
        assert_eq!(
            (changes[1].operation.as_str(), changes[1].level, changes[1].text.as_str()),
            ("POST /carts", "safe", "It is new")
        );
    }

    #[test]
    fn what_a_request_newly_needs_breaks() {
        let base = orders(
            "post",
            Some(order(json!({ "sku": { "type": "string" }, "note": { "type": "string" } }), json!(["sku"]))),
            json!({}),
        );
        let branch = orders(
            "post",
            Some(order(
                json!({ "sku": { "type": "string" }, "count": { "type": "integer" }, "gift": { "type": "boolean" } }),
                json!(["sku", "count"]),
            )),
            json!({}),
        );
        let said = told(&base, &branch);
        assert!(said.contains(&("breaking", "The body now needs `count`".into())), "{said:?}");
        assert!(said.contains(&("safe", "The body takes a new `gift`".into())), "{said:?}");
        assert!(said.contains(&("careful", "The body no longer takes `note`".into())), "{said:?}");
        assert_eq!(said[0].0, "breaking", "the heaviest is said first");
    }

    #[test]
    fn a_new_required_field_inside_something_optional_does_not_break() {
        let address = |required: Value| {
            order(
                json!({ "address": order(json!({ "city": { "type": "string" }, "zip": { "type": "string" } }), required) }),
                json!([]),
            )
        };
        let base = orders("post", Some(order(json!({}), json!([]))), json!({}));
        let branch = orders("post", Some(address(json!(["zip"]))), json!({}));
        let said = told(&base, &branch);
        assert!(said.iter().all(|(level, _)| *level == "safe"), "{said:?}");
        assert_eq!(said.len(), 1, "the new object is said once, not field by field: {said:?}");
    }

    #[test]
    fn what_an_answer_no_longer_gives_breaks() {
        let base = orders(
            "get",
            None,
            order(
                json!({ "id": { "type": "integer" }, "total": { "type": "number" }, "state": { "type": "string", "enum": ["open"] }, "buyer": order(json!({ "name": { "type": "string" } }), json!([])) }),
                json!(["id", "total"]),
            ),
        );
        let branch = orders(
            "get",
            None,
            order(
                json!({ "id": { "type": "string" }, "total": { "type": "number", "nullable": true }, "state": { "type": "string", "enum": ["open", "held"] }, "placed": { "type": "string" } }),
                json!(["id"]),
            ),
        );
        let said = told(&base, &branch);
        assert!(
            said.contains(&("breaking", "`id` in the 200 answer is now string (it was integer)".into())),
            "{said:?}"
        );
        assert!(said.contains(&("breaking", "The 200 answer no longer has `buyer`".into())), "{said:?}");
        assert!(!said.iter().any(|(_, text)| text.contains("buyer.name")), "what was under it goes with it: {said:?}");
        assert!(said.contains(&("careful", "`total` may now be missing from the 200 answer".into())), "{said:?}");
        assert!(said.contains(&("careful", "`total` in the 200 answer may now be null".into())), "{said:?}");
        assert!(said.contains(&("careful", "`state` in the 200 answer can now be \"held\"".into())), "{said:?}");
        assert!(said.contains(&("safe", "The 200 answer has a new `placed`".into())), "{said:?}");
    }

    #[test]
    fn parameters_and_statuses_are_weighed_too() {
        let operation = |parameters: Value, responses: Value| {
            spec(json!({ "/orders": { "get": { "parameters": parameters, "responses": responses } } }))
        };
        let base = operation(
            json!([{ "name": "page", "in": "query", "schema": { "type": "integer" } }, { "name": "sort", "in": "query", "schema": { "type": "string" } }]),
            json!({ "200": {}, "404": {} }),
        );
        let branch = operation(
            json!([{ "name": "page", "in": "query", "required": true, "schema": { "type": "string" } }, { "name": "shop", "in": "header", "required": true, "schema": { "type": "string" } }]),
            json!({ "201": {} }),
        );
        let said = told(&base, &branch);
        for expected in [
            ("breaking", "It now needs the query parameter `page`"),
            ("breaking", "The query parameter `page` is now string (it was integer)"),
            ("breaking", "It now needs the header parameter `shop`"),
            ("careful", "It no longer takes the query parameter `sort`"),
            ("breaking", "It no longer answers 200"),
            ("careful", "It no longer answers 404"),
            ("careful", "It can now answer 201"),
        ] {
            assert!(said.contains(&(expected.0, expected.1.to_string())), "{expected:?} is not in {said:?}");
        }
    }

    /// Each difference with its field-level change and why it matters, by its sentence.
    fn told_whole(base: &Value, branch: &Value) -> Vec<(String, Option<String>, Option<String>)> {
        compare(base, branch).into_iter().map(|change| (change.text, change.delta, change.why)).collect()
    }

    fn of<'a>(said: &'a [(String, Option<String>, Option<String>)], text: &str) -> (&'a str, &'a str) {
        let found = said.iter().find(|(one, _, _)| one == text).unwrap_or_else(|| panic!("{text} is not in {said:?}"));
        (found.1.as_deref().unwrap_or_default(), found.2.as_deref().unwrap_or_default())
    }

    #[test]
    fn every_difference_says_what_changed_field_by_field_and_why_it_matters() {
        let export = |month_required: bool, total: &str| {
            spec(json!({
                "/orders/export": { "get": {
                    "parameters": [
                        { "name": "month", "in": "query", "required": month_required, "schema": { "type": "string" } },
                        { "name": "status", "in": "query", "schema": { "type": "string" } }
                    ],
                    "responses": { "200": { "content": { "application/json": { "schema":
                        order(json!({ "total": { "type": total }, "id": { "type": "integer" } }), json!(["id", "total"]))
                    } } } }
                } }
            }))
        };
        let said = told_whole(&export(false, "number"), &export(true, "string"));
        assert_eq!(
            of(&said, "It now needs the query parameter `month`"),
            (
                "query month.required: false → true",
                "A client written against the base may leave it out, and such a request no longer meets the contract."
            )
        );
        assert_eq!(
            of(&said, "`total` in the 200 answer is now string (it was number)"),
            (
                "200 · total: number → string",
                "A client written against the base reads number here, and now gets string."
            )
        );
        assert_eq!(said.len(), 2, "{said:?}");
    }

    #[test]
    fn what_is_gone_new_or_looser_says_its_change_too() {
        let base = orders(
            "post",
            Some(order(json!({ "sku": { "type": "string" }, "note": { "type": "string" } }), json!(["sku"]))),
            order(
                json!({ "id": { "type": "integer" }, "state": { "type": "string", "enum": ["open"] }, "buyer": { "type": "string" } }),
                json!(["id"]),
            ),
        );
        let branch = orders(
            "post",
            Some(order(
                json!({ "sku": { "type": "string" }, "count": { "type": "integer" } }),
                json!(["sku", "count"]),
            )),
            order(
                json!({ "id": { "type": "integer", "nullable": true }, "state": { "type": "string", "enum": ["open", "held"] }, "placed": { "type": "string" } }),
                json!([]),
            ),
        );
        let said = told_whole(&base, &branch);
        assert_eq!(of(&said, "The body now needs `count`").0, "body · count: — → required");
        assert_eq!(of(&said, "The body no longer takes `note`").0, "body · note: optional → —");
        assert_eq!(
            of(&said, "The 200 answer no longer has `buyer`"),
            ("200 · buyer: string → —", "A client that reads it finds nothing there now.")
        );
        assert_eq!(of(&said, "`id` may now be missing from the 200 answer").0, "200 · id.required: true → false");
        assert_eq!(of(&said, "`id` in the 200 answer may now be null").0, "200 · id.nullable: false → true");
        assert_eq!(
            of(&said, "`state` in the 200 answer can now be \"held\"").0,
            "200 · state: \"open\" → \"open\" | \"held\""
        );
        assert_eq!(
            of(&said, "The 200 answer has a new `placed`"),
            ("200 · placed: — → string", "Only more is offered: a client written against the base works as before.")
        );
    }

    #[test]
    fn an_operation_gone_or_new_says_why_and_needs_no_field_level_change() {
        let base = spec(json!({ "/orders": { "get": { "responses": {} } } }));
        let branch = spec(json!({ "/carts": { "post": { "responses": { "201": {} } } } }));
        let changes = compare(&base, &branch);
        assert_eq!(changes[0].text, "It is gone");
        assert_eq!(changes[0].delta, None);
        assert_eq!(
            changes[0].why.as_deref(),
            Some("A client written against the base still calls it, and it is no longer in the contract.")
        );
        assert_eq!((changes[1].text.as_str(), changes[1].delta.as_deref()), ("It is new", None));
        // What the view is given leaves out what is not there, as before.
        let shown = serde_json::to_value(&changes[1]).unwrap();
        assert!(shown.get("delta").is_none(), "{shown}");
        assert_eq!(shown["why"], "Only more is offered: a client written against the base works as before.");
    }

    #[test]
    fn a_status_that_is_gone_or_new_and_a_deprecation_are_said_with_their_change() {
        let operation = |deprecated: bool, responses: Value| {
            spec(json!({ "/orders": { "get": { "deprecated": deprecated, "responses": responses } } }))
        };
        let said =
            told_whole(&operation(false, json!({ "200": {}, "404": {} })), &operation(true, json!({ "201": {} })));
        assert_eq!(of(&said, "It is marked as deprecated").0, "deprecated: false → true");
        assert_eq!(of(&said, "It no longer answers 200").0, "200: answered → —");
        assert_eq!(
            of(&said, "It no longer answers 404").1,
            "A client that handles this status will not see it again, by the contract."
        );
        assert_eq!(of(&said, "It can now answer 201").0, "201: — → answered");
    }

    #[test]
    fn a_narrower_list_of_values_in_a_request_breaks() {
        let state = |values: Value| {
            orders("post", Some(order(json!({ "state": { "type": "string", "enum": values } }), json!([]))), json!({}))
        };
        let said = told(&state(json!(["open", "held", "paid"])), &state(json!(["open"])));
        assert_eq!(said, [("breaking", "`state` in the body no longer takes \"held\", \"paid\"".to_string())]);
    }
}
