//! Requests kept together under a name, such as "the reads of the dashboard".
//!
//! One request says little about a change that is meant to make a screen
//! faster: a screen asks for many things. So the requests a person tried are
//! kept as a set and sent together again, after every change.
//!
//! A set is kept for the project, on this computer, beside the headers kept
//! for it: a request of a set may carry a header of its own, and that may be
//! a key.

use super::{graphql, header, project_key, request_method, request_path, text};
use crate::tasks::Manager;
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

/// How many sets a project keeps, and how many requests one holds.
const MOST_SETS: usize = 30;
const MOST_REQUESTS: usize = 200;
/// How long a body kept in a set may be.
const MAX_BODY: usize = 256 * 1024;
/// How many fields of an answer can be named to be left out of a comparison.
const MOST_LEFT_OUT: usize = 50;

/// One request of a set, as it is sent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Request {
    pub method: String,
    /// The path with its query, as it goes after the address.
    pub path: String,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    #[serde(default)]
    pub body: String,
}

impl Request {
    /// "GET /orders/7": what a request is called in a table and in a note. A request of GraphQL is
    /// called by what it asks, "query orders": its method and its path are those of every other.
    pub fn name(&self) -> String {
        self.graphql().unwrap_or_else(|| format!("{} {}", self.method, self.path))
    }

    /// What a request of GraphQL asks, "query orders". `None` for any other request.
    pub fn graphql(&self) -> Option<String> {
        let asked = if self.method == "POST" { graphql::asked_by(&self.body) } else { None };
        asked.map(|(word, field)| format!("{word} {field}"))
    }

    /// Whether sending it may change what the service keeps. A reading can be sent any number of
    /// times, and a query of GraphQL is a reading though it goes by `POST`.
    pub fn changes_data(&self) -> bool {
        match self.graphql() {
            Some(asked) => !asked.starts_with("query "),
            None => !matches!(self.method.as_str(), "GET" | "HEAD" | "OPTIONS"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Set {
    pub name: String,
    pub requests: Vec<Request>,
    /// The fields of an answer that change from call to call and are left out of a comparison.
    #[serde(default)]
    pub ignore: Vec<String>,
    /// How many of its requests a screen had in flight at once, for a set that was recorded off a
    /// screen: it is sent the same way. 1 for a set put together by hand, sent one request after another.
    #[serde(default = "one_at_a_time")]
    pub together: u32,
}

fn one_at_a_time() -> u32 {
    1
}

/// More requests at once than this no page sends to one service.
const MOST_TOGETHER: u64 = 32;

/// The sets kept for a project, in the order they were made.
pub fn kept(manager: &Manager, project_id: &str) -> Vec<Set> {
    manager
        .store()
        .setting(&project_key(project_id, "sets"))
        .ok()
        .flatten()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn write(manager: &Manager, project_id: &str, sets: &[Set]) -> Result<()> {
    let text = serde_json::to_string(sets)?;
    manager.store().set_setting(&project_key(project_id, "sets"), (!sets.is_empty()).then_some(text.as_str()))
}

/// The name of a set as it is kept: on one line, and not a long one.
fn set_name(given: &str) -> Result<String> {
    let name = given.trim();
    if name.is_empty() {
        bail!("Give the set a name");
    }
    if name.chars().count() > 80 || name.chars().any(char::is_control) {
        bail!("The name of a set is one line of 80 signs at most");
    }
    Ok(name.to_string())
}

/// One request as it was given, checked the way a request that is sent is checked.
fn request(given: &Value) -> Result<Request> {
    let method = request_method(given.get("method").and_then(Value::as_str).unwrap_or_default())?;
    let path = given.get("path").and_then(Value::as_str).unwrap_or_default().trim().to_string();
    request_path(&path)?;
    let mut headers = Vec::new();
    for pair in given.get("headers").and_then(Value::as_array).map_or(&[][..], Vec::as_slice) {
        let part = |at: usize| pair.get(at).and_then(Value::as_str).unwrap_or_default();
        if !part(0).trim().is_empty() {
            headers.push(header(part(0), part(1))?);
        }
    }
    let body = given.get("body").and_then(Value::as_str).unwrap_or_default().to_string();
    if body.len() > MAX_BODY {
        bail!("The body of {method} {path} is too long to keep in a set");
    }
    Ok(Request { method, path, headers, body })
}

/// Keeps a set under its name: a new one, or in the place of the one it was. `was` is the name
/// the set had until now, when it is given another.
pub(super) fn keep(manager: &Manager, params: &Value) -> Result<Value> {
    let task = manager.store().task(text(params, "taskId")?)?;
    let name = set_name(text(params, "name")?)?;
    let was = params.get("was").and_then(Value::as_str).map(str::trim).filter(|was| !was.is_empty());
    let given = params.get("requests").and_then(Value::as_array).map_or(&[][..], Vec::as_slice);
    if given.len() > MOST_REQUESTS {
        bail!("A set holds {MOST_REQUESTS} requests at most");
    }
    let mut requests: Vec<Request> = Vec::new();
    for one in given {
        let one = request(one)?;
        // The same request twice says nothing more.
        if !requests.contains(&one) {
            requests.push(one);
        }
    }
    let ignore: Vec<String> = params
        .get("ignore")
        .and_then(Value::as_array)
        .map(|all| all.iter().filter_map(Value::as_str).map(str::trim).filter(|one| !one.is_empty()))
        .map(|all| all.map(str::to_string).take(MOST_LEFT_OUT).collect())
        .unwrap_or_default();

    let mut sets = kept(manager, &task.project_id);
    let place = sets.iter().position(|set| set.name == was.unwrap_or(&name));
    // Said anew, or what the set had: changing its requests does not change how it is sent.
    let together = match params.get("together").and_then(Value::as_u64) {
        Some(given) if (1..=MOST_TOGETHER).contains(&given) => given as u32,
        Some(_) => bail!("A set sends between 1 and {MOST_TOGETHER} requests at once"),
        None => place.map_or(1, |at| sets[at].together),
    };
    if sets.iter().enumerate().any(|(at, set)| set.name == name && Some(at) != place) {
        bail!("There is a set called \"{name}\" already");
    }
    let set = Set { name, requests, ignore, together };
    match place {
        Some(at) => sets[at] = set,
        None if sets.len() >= MOST_SETS => bail!("A project keeps {MOST_SETS} sets at most. Remove one first."),
        None => sets.push(set),
    }
    write(manager, &task.project_id, &sets)?;
    Ok(json!({ "sets": sets }))
}

/// Forgets a set.
pub(super) fn drop(manager: &Manager, params: &Value) -> Result<Value> {
    let task = manager.store().task(text(params, "taskId")?)?;
    let name = text(params, "name")?.trim();
    let mut sets = kept(manager, &task.project_id);
    sets.retain(|set| set.name != name);
    write(manager, &task.project_id, &sets)?;
    Ok(json!({ "sets": sets }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn posted(body: &str) -> Request {
        Request { method: "POST".into(), path: "/graphql".into(), headers: Vec::new(), body: body.into() }
    }

    #[test]
    fn a_request_of_graphql_is_called_by_what_it_asks_and_a_query_is_a_reading() {
        let query = posted(r#"{"query": "query Open { orders(state: OPEN) { id } }"}"#);
        assert_eq!((query.name().as_str(), query.changes_data()), ("query orders", false));
        let mutation = posted(r#"{"query": "mutation { placeOrder(order: {sku: \"tea-1\"}) { id } }"}"#);
        assert_eq!((mutation.name().as_str(), mutation.changes_data()), ("mutation placeOrder", true));
        // A body that only happens to have a `query` in it is a request like any other.
        let search = posted(r#"{"query": "tea", "page": 2}"#);
        assert_eq!((search.name().as_str(), search.changes_data()), ("POST /graphql", true));
        let read = Request { method: "GET".into(), ..posted("") };
        assert_eq!((read.name().as_str(), read.changes_data()), ("GET /graphql", false));
    }
}
