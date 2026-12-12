//! A service that speaks GraphQL.
//!
//! Such a service has no description to read as a file of JSON at a usual
//! path: it is asked what it offers with a query of its own language, the
//! introspection query, and answers with its schema. Out of the schema come
//! the same things a description of OpenAPI gives:
//!
//! - **the operations**: every field of the type queries are asked of, and of
//!   the type mutations are asked of. All of them go by `POST` to one path, so
//!   an operation is told by its field, `query orders` or `mutation placeOrder`,
//!   and not by a method and a path.
//! - **a request to start from**: a document that asks for the field, with its
//!   arguments as variables and with what it gives picked two levels down, and
//!   the variables the field cannot do without.
//! - **what the task changed**: two schemas compared, weighed the way two
//!   descriptions are (see `contract`).
//!
//! An answer of GraphQL says that it failed in its body: the status is 200 and
//! the body has `errors`. That is read here too (see `errors`).
//!
//! The form of the introspection answer is the one of the GraphQL
//! specification. A schema kept as a file (`schema.graphql`) is not read.

use super::contract::Change;
use super::spec::{Body, Operation};
use super::{MAX_SPEC, SPEC_PATIENCE, TooSlow};
use anyhow::{Result, bail};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::io::Read;

/// Where a service is asked for its schema when nobody says where.
pub const USUAL_PATHS: [&str; 2] = ["/graphql", "/api/graphql"];
/// How many levels of what a field gives a document picks, and how far a change of a type is
/// counted as a change of the operation that gives it.
const LEVELS: usize = 2;
/// How many fields of one type a document picks: at the first level, and under it.
const MOST_PICKED: [usize; 2] = [40, 12];
/// How many types a thing that is one of several is picked apart into.
const MOST_ALTERNATIVES: usize = 6;
/// How deep the values of a variable are made. An input that holds itself ends here.
const MOST_DEPTH: usize = 4;
/// How many differences are said, as for two descriptions.
const MOST_CHANGES: usize = 400;
/// How many errors of one answer are said.
const MOST_ERRORS: usize = 20;

/// The query a service is asked for its schema with.
pub const INTROSPECTION: &str = "query IntrospectionQuery { __schema { queryType { name } mutationType { name } \
    types { kind name description \
    fields(includeDeprecated: true) { name description isDeprecated \
    args { name defaultValue type { ...TypeRef } } type { ...TypeRef } } \
    inputFields { name defaultValue type { ...TypeRef } } \
    enumValues(includeDeprecated: true) { name } possibleTypes { name } } } } \
    fragment TypeRef on __Type { kind name ofType { kind name ofType { kind name ofType { kind name \
    ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } } } }";

/// The type of a field or of an argument.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Kind {
    /// As it is written in a schema: `[Order!]!`.
    pub written: String,
    /// The type at the bottom of it: `Order`.
    pub named: String,
}

impl Kind {
    /// Whether it may not be null.
    fn required(&self) -> bool {
        self.written.ends_with('!')
    }

    /// As it is written, without saying whether the whole may be null.
    fn bare(&self) -> &str {
        self.written.strip_suffix('!').unwrap_or(&self.written)
    }
}

/// Something a field takes, or a field of an input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Arg {
    pub name: String,
    pub kind: Kind,
    /// The schema gives it a value when the request gives none.
    pub has_default: bool,
}

impl Arg {
    /// Whether a request must give it.
    fn needed(&self) -> bool {
        self.kind.required() && !self.has_default
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Field {
    pub name: String,
    pub about: String,
    pub args: Vec<Arg>,
    pub kind: Kind,
    pub deprecated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Type {
    /// What kind of type it is, as introspection says it: `OBJECT`, `INTERFACE`, `UNION`, `ENUM`,
    /// `INPUT_OBJECT` or `SCALAR`.
    pub sort: String,
    pub fields: Vec<Field>,
    /// The fields of an input.
    pub inputs: Vec<Arg>,
    /// The values of an enum.
    pub values: Vec<String>,
    /// The types a union is one of.
    pub possible: Vec<String>,
}

/// What a service offers, as its introspection says it.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Schema {
    /// The type queries are asked of, and the one mutations are asked of. Empty when there is none.
    pub query: String,
    pub mutation: String,
    pub types: BTreeMap<String, Type>,
}

impl Schema {
    /// Whether a type is a value by itself, with nothing to pick in it.
    fn leaf(&self, named: &str) -> bool {
        self.types.get(named).is_none_or(|kind| matches!(kind.sort.as_str(), "SCALAR" | "ENUM"))
    }

    /// The fields of the type queries or mutations are asked of.
    fn asked_of(&self, root: &str) -> &[Field] {
        self.types.get(root).map_or(&[], |kind| kind.fields.as_slice())
    }

    /// Both kinds of operation, each with the word it is asked with.
    fn roots(&self) -> [(&'static str, &str); 2] {
        [("query", self.query.as_str()), ("mutation", self.mutation.as_str())]
    }
}

fn text(node: &Value, name: &str) -> String {
    node.get(name).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn list<'a>(node: &'a Value, name: &str) -> &'a [Value] {
    node.get(name).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// A type as introspection nests it, written the way a schema writes it.
fn kind(node: &Value) -> Kind {
    fn written(node: &Value, depth: usize) -> (String, String) {
        let inner = |depth| written(node.get("ofType").unwrap_or(&Value::Null), depth);
        match node.get("kind").and_then(Value::as_str) {
            Some("NON_NULL") if depth < 8 => {
                let (written, named) = inner(depth + 1);
                (format!("{written}!"), named)
            }
            Some("LIST") if depth < 8 => {
                let (written, named) = inner(depth + 1);
                (format!("[{written}]"), named)
            }
            _ => (text(node, "name"), text(node, "name")),
        }
    }
    let (written, named) = written(node, 0);
    Kind { written, named }
}

fn arg(node: &Value) -> Arg {
    Arg {
        name: text(node, "name"),
        kind: kind(node.get("type").unwrap_or(&Value::Null)),
        has_default: node.get("defaultValue").is_some_and(|value| !value.is_null()),
    }
}

/// Reads a schema out of the answer to the introspection query.
pub fn read(answer: &Value) -> Result<Schema> {
    let found = answer.pointer("/data/__schema").or_else(|| answer.get("__schema")).filter(|one| one.is_object());
    let Some(schema) = found else { bail!("It is not the answer to an introspection query: it has no `__schema`") };
    let root = |name: &str| schema.get(name).map(|one| text(one, "name")).unwrap_or_default();
    let mut types = BTreeMap::new();
    for one in list(schema, "types") {
        let name = text(one, "name");
        // The types of introspection itself are not what the service offers.
        if name.is_empty() || name.starts_with("__") {
            continue;
        }
        let fields = list(one, "fields")
            .iter()
            .map(|field| Field {
                name: text(field, "name"),
                about: text(field, "description"),
                args: list(field, "args").iter().map(arg).collect(),
                kind: kind(field.get("type").unwrap_or(&Value::Null)),
                deprecated: field.get("isDeprecated").and_then(Value::as_bool).unwrap_or(false),
            })
            .collect();
        types.insert(
            name,
            Type {
                sort: text(one, "kind"),
                fields,
                inputs: list(one, "inputFields").iter().map(arg).collect(),
                values: list(one, "enumValues").iter().map(|value| text(value, "name")).collect(),
                possible: list(one, "possibleTypes").iter().map(|value| text(value, "name")).collect(),
            },
        );
    }
    let schema = Schema { query: root("queryType"), mutation: root("mutationType"), types };
    if schema.roots().iter().all(|(_, root)| schema.asked_of(root).is_empty()) {
        bail!("The schema has no query and no mutation to ask");
    }
    Ok(schema)
}

/// What one address answered when asked for its schema.
pub(super) enum Found {
    /// The schema, and the path it was asked at.
    Schema(String, Schema),
    /// GraphQL is spoken at this path, and the schema was not given: introspection is often
    /// turned off where a service is deployed. With what the service said.
    Refused(String, String),
    Nothing,
}

/// Asks a running service for its schema: at the one path given, or at the usual ones.
/// `Err` when nothing answers at the address, or not in time. `follow` is as for a description.
pub(super) fn from_service(
    origin: &str,
    path: Option<&str>,
    headers: &[(String, String)],
    follow: bool,
) -> Result<Found> {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(SPEC_PATIENCE))
        .http_status_as_error(false)
        .max_redirects(if follow { 3 } else { 0 })
        .max_redirects_will_error(false)
        .build()
        .into();
    let asking = json!({ "query": INTROSPECTION }).to_string();
    let paths: Vec<&str> = match path {
        Some(one) => vec![one],
        None => USUAL_PATHS.to_vec(),
    };
    let mut refused: Option<Found> = None;
    for path in paths {
        let mut request = agent
            .post(format!("{origin}{path}"))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json");
        for (name, value) in headers {
            if !name.eq_ignore_ascii_case("content-type") && !name.eq_ignore_ascii_case("accept") {
                request = request.header(name, value);
            }
        }
        let mut response = match request.send(asking.as_str()) {
            Ok(response) => response,
            Err(ureq::Error::Timeout(_)) => return Err(TooSlow.into()),
            Err(error) => bail!("{error}"),
        };
        let status = response.status().as_u16();
        let mut bytes = Vec::new();
        if response.body_mut().as_reader().take(MAX_SPEC).read_to_end(&mut bytes).is_err() {
            continue;
        }
        let Ok(answer) = serde_json::from_slice::<Value>(&bytes) else { continue };
        if let Ok(schema) = read(&answer) {
            return Ok(Found::Schema(path.to_string(), schema));
        }
        // "No" said the way GraphQL says it. Other services answer a path they do not know in
        // other ways, and those are not taken for GraphQL.
        let said = errors(&answer);
        if matches!(status, 200 | 400) && !said.is_empty() && refused.is_none() {
            refused = Some(Found::Refused(path.to_string(), said[0].clone()));
        }
    }
    Ok(refused.unwrap_or(Found::Nothing))
}

/// What a document picks of a type, a line each, nested lines set in.
fn picked(schema: &Schema, named: &str, level: usize) -> Vec<String> {
    let Some(kind) = schema.types.get(named) else { return Vec::new() };
    let within = |name: String, inner: Vec<String>, lines: &mut Vec<String>| {
        lines.push(format!("{name} {{"));
        lines.extend(inner.iter().map(|line| format!("  {line}")));
        lines.push("}".into());
    };
    let mut lines = Vec::new();
    match kind.sort.as_str() {
        "OBJECT" | "INTERFACE" => {
            let most = MOST_PICKED[if level == 1 { 0 } else { 1 }];
            // A field that cannot be asked without a value is left for the user to write.
            for field in kind.fields.iter().filter(|field| !field.args.iter().any(Arg::needed)).take(most) {
                if schema.leaf(&field.kind.named) {
                    lines.push(field.name.clone());
                } else if level < LEVELS {
                    within(field.name.clone(), picked(schema, &field.kind.named, level + 1), &mut lines);
                }
            }
        }
        "UNION" => {
            lines.push("__typename".into());
            if level < LEVELS {
                for possible in kind.possible.iter().take(MOST_ALTERNATIVES) {
                    within(format!("... on {possible}"), picked(schema, possible, level + 1), &mut lines);
                }
            }
        }
        _ => return Vec::new(),
    }
    // Something must be picked of a thing that has parts: its name is always there.
    if lines.is_empty() {
        lines.push("__typename".into());
    }
    lines
}

/// A document that asks for one field: its arguments as variables, and what it gives picked
/// two levels down.
pub fn document(schema: &Schema, word: &str, field: &Field) -> String {
    let declared: Vec<String> = field
        .args
        .iter()
        // An argument the schema has a value for is declared as one that may be left out:
        // the value of the schema then holds.
        .map(|arg| format!("${}: {}", arg.name, if arg.has_default { arg.kind.bare() } else { &arg.kind.written }))
        .collect();
    let passed: Vec<String> = field.args.iter().map(|arg| format!("{}: ${}", arg.name, arg.name)).collect();
    let (mut head, mut call) = (format!("{word} {}", field.name), field.name.clone());
    if !field.args.is_empty() {
        head = format!("{head}({})", declared.join(", "));
        call = format!("{call}({})", passed.join(", "));
    }
    let inner = picked(schema, &field.kind.named, 1);
    if inner.is_empty() {
        return format!("{head} {{\n  {call}\n}}");
    }
    let inner: Vec<String> = inner.iter().map(|line| format!("    {line}")).collect();
    format!("{head} {{\n  {call} {{\n{}\n  }}\n}}", inner.join("\n"))
}

/// A value of a type, for a variable that must be given: an empty one, for the user to fill.
fn empty(schema: &Schema, kind: &Kind, depth: usize) -> Value {
    if kind.bare().starts_with('[') {
        return json!([]);
    }
    match kind.named.as_str() {
        "Int" | "Float" => json!(0),
        "Boolean" => json!(false),
        "String" | "ID" => json!(""),
        named => match schema.types.get(named) {
            Some(one) if one.sort == "ENUM" => one.values.first().map_or(Value::Null, |value| json!(value)),
            Some(one) if one.sort == "INPUT_OBJECT" && depth < MOST_DEPTH => {
                let needed = one.inputs.iter().filter(|input| input.needed());
                Value::Object(needed.map(|input| (input.name.clone(), empty(schema, &input.kind, depth + 1))).collect())
            }
            Some(one) if one.sort == "INPUT_OBJECT" => json!({}),
            // A scalar of the service's own: only the service knows how it is written.
            _ => json!(""),
        },
    }
}

/// The variables a field cannot be asked without. The others are left out: a value given for
/// them, even null, would stand in the place of the one the schema has.
pub fn variables(schema: &Schema, field: &Field) -> Value {
    let needed = field.args.iter().filter(|arg| arg.needed());
    Value::Object(needed.map(|arg| (arg.name.clone(), empty(schema, &arg.kind, 0))).collect())
}

/// Every operation of a schema: the queries, then the mutations. All go by `POST` to `path`.
pub fn operations(schema: &Schema, path: &str) -> Vec<Operation> {
    let mut found = Vec::new();
    for (word, root) in schema.roots() {
        for field in schema.asked_of(root) {
            let body = json!({ "query": document(schema, word, field), "variables": variables(schema, field) });
            found.push(Operation {
                id: format!("{word} {}", field.name),
                method: "POST".into(),
                path: path.to_string(),
                summary: field.about.lines().next().unwrap_or_default().trim().to_string(),
                tags: Vec::new(),
                deprecated: field.deprecated,
                parameters: Vec::new(),
                body: Some(Body {
                    kind: "application/json".into(),
                    required: true,
                    example: serde_json::to_string_pretty(&body).unwrap_or_default(),
                }),
                responses: Vec::new(),
                change: None,
                graphql: Some(word),
                grpc: None,
            });
        }
    }
    found
}

/// The body a request of GraphQL goes with: the document, and the variables when there are any.
pub fn envelope(asked: &Value) -> Result<String> {
    let document = asked.get("query").and_then(Value::as_str).unwrap_or_default();
    if document.trim().is_empty() {
        bail!("Write the document of the request first: a query or a mutation");
    }
    let mut body = Map::new();
    body.insert("query".into(), json!(document));
    match asked.get("variables") {
        None | Some(Value::Null) => {}
        Some(Value::Object(given)) => {
            body.insert("variables".into(), Value::Object(given.clone()));
        }
        Some(_) => bail!("The variables of a request are an object of JSON, such as {{\"id\": 7}}"),
    }
    Ok(Value::Object(body).to_string())
}

/// What an answer of GraphQL says went wrong, a sentence for each error. Empty when it says nothing did.
pub fn errors(answer: &Value) -> Vec<String> {
    let said = |error: &Value| {
        let message = match error.get("message").and_then(Value::as_str) {
            Some(message) if !message.trim().is_empty() => message.trim().to_string(),
            _ => return None,
        };
        // Where in the answer it went wrong: `orders.0.total`.
        let place: Vec<String> = list(error, "path")
            .iter()
            .map(|part| part.as_str().map_or_else(|| part.to_string(), str::to_string))
            .collect();
        Some(if place.is_empty() { message } else { format!("{message} (at {})", place.join(".")) })
    };
    list(answer, "errors").iter().filter_map(said).take(MOST_ERRORS).collect()
}

// ----- telling a request of GraphQL by what it carries -----

/// What stands before the next thing of a document: spaces, commas and comments.
fn skip(mut rest: &str) -> &str {
    loop {
        rest = rest.trim_start_matches(|sign: char| sign.is_whitespace() || sign == ',' || sign == '\u{feff}');
        match rest.strip_prefix('#') {
            Some(comment) => rest = comment.find('\n').map_or("", |end| &comment[end..]),
            None => return rest,
        }
    }
}

/// The name a text starts with, and what follows it.
fn name_at(rest: &str) -> Option<(&str, &str)> {
    let end = rest.find(|sign: char| !(sign.is_ascii_alphanumeric() || sign == '_')).unwrap_or(rest.len());
    let starts = rest.chars().next().is_some_and(|sign| sign.is_ascii_alphabetic() || sign == '_');
    (starts && end > 0).then(|| rest.split_at(end))
}

/// What follows the brackets a text starts with. A bracket inside a text in quotes is not one.
fn past_brackets(rest: &str) -> Option<&str> {
    let (mut depth, mut quoted, mut escaped) = (0usize, false, false);
    for (at, sign) in rest.char_indices() {
        match sign {
            _ if escaped => escaped = false,
            '\\' if quoted => escaped = true,
            '"' => quoted = !quoted,
            '(' if !quoted => depth += 1,
            ')' if !quoted => {
                depth = depth.checked_sub(1)?;
                if depth == 0 {
                    return Some(&rest[at + 1..]);
                }
            }
            _ => {}
        }
    }
    None
}

/// What a document asks: `query`, `mutation` or `subscription`, and the first field it asks for.
/// `None` for a text that is not a document.
pub fn asks(document: &str) -> Option<(&'static str, String)> {
    let mut rest = skip(document);
    let mut word = "query";
    if !rest.starts_with('{') {
        let (said, after) = name_at(rest)?;
        word = ["query", "mutation", "subscription"].into_iter().find(|known| *known == said)?;
        rest = skip(after);
        // The name of the operation, its variables and its directives: none of them is the field.
        if let Some((_, after)) = name_at(rest) {
            rest = skip(after);
        }
        if rest.starts_with('(') {
            rest = skip(past_brackets(rest)?);
        }
        while let Some(directive) = rest.strip_prefix('@') {
            rest = skip(name_at(directive)?.1);
            if rest.starts_with('(') {
                rest = skip(past_brackets(rest)?);
            }
        }
    }
    let (first, after) = name_at(skip(rest.strip_prefix('{')?))?;
    // `mine: orders` asks for `orders` and calls it `mine`.
    match skip(after).strip_prefix(':') {
        Some(aliased) => name_at(skip(aliased)).map(|(field, _)| (word, field.to_string())),
        None => Some((word, first.to_string())),
    }
}

/// What a request asks, when its body is the body of a request of GraphQL: `{"query": "…"}`
/// with a document in it. A body that only happens to have a `query` in it has no document there.
pub fn asked_by(body: &str) -> Option<(&'static str, String)> {
    if !body.trim_start().starts_with('{') {
        return None;
    }
    let sent: Value = serde_json::from_str(body).ok()?;
    asks(sent.get("query")?.as_str()?)
}

// ----- what a task changes in a schema -----

/// Two schemas compared.
#[derive(Debug, Default)]
pub struct Compared {
    /// Every difference, the heaviest first. One of an operation is under its name, `query orders`;
    /// one of a type is under the type's, `type Order`, and is said once however many operations give it.
    pub changes: Vec<Change>,
    /// By operation: the types that changed among what it takes and what it gives two levels down.
    pub touches: BTreeMap<String, Vec<String>>,
}

/// How an argument, or a field of an input, differs between two schemas.
enum Moved {
    /// It is new, and a request must give it.
    NewNeeded,
    New,
    /// It was there, and a request must now give it.
    NowNeeded,
    NoLongerNeeded,
    Gone,
    /// It is of another type now: as it is written now, and as it was.
    Kind(String, String),
}

impl Moved {
    /// A request that gives what it gave before is refused by all of these but two: a service of
    /// GraphQL checks a request against its schema, and one that names what is not there fails whole.
    fn level(&self) -> &'static str {
        match self {
            Moved::New | Moved::NoLongerNeeded => "safe",
            _ => "breaking",
        }
    }
}

fn moves(was: &[Arg], now: &[Arg]) -> Vec<(String, Moved)> {
    let mut found = Vec::new();
    for arg in now {
        let moved = match was.iter().find(|before| before.name == arg.name) {
            None if arg.needed() => Moved::NewNeeded,
            None => Moved::New,
            Some(before) if before.kind.bare() != arg.kind.bare() => {
                Moved::Kind(arg.kind.written.clone(), before.kind.written.clone())
            }
            Some(before) if !before.needed() && arg.needed() => Moved::NowNeeded,
            Some(before) if before.needed() && !arg.needed() => Moved::NoLongerNeeded,
            Some(_) => continue,
        };
        found.push((arg.name.clone(), moved));
    }
    for before in was.iter().filter(|before| !now.iter().any(|arg| arg.name == before.name)) {
        found.push((before.name.clone(), Moved::Gone));
    }
    found
}

/// What changed in one field. `it` is how the field is said: "It" for an operation, its name in
/// code marks for a field of a type.
fn field_changes(it: &str, was: &Field, now: &Field, say: &mut dyn FnMut(&'static str, String)) {
    let of_type = it != "It";
    if !was.deprecated && now.deprecated {
        say("careful", format!("{it} is marked as deprecated"));
    }
    for (name, moved) in moves(&was.args, &now.args) {
        let text = match &moved {
            Moved::NewNeeded | Moved::NowNeeded => format!("{it} now needs the argument `{name}`"),
            Moved::New => format!("{it} takes a new argument `{name}`"),
            Moved::NoLongerNeeded => format!("{it} no longer needs the argument `{name}`"),
            Moved::Gone => format!("{it} no longer takes the argument `{name}`"),
            Moved::Kind(after, before) if of_type => {
                format!("The argument `{name}` of {it} is now `{after}` (it was `{before}`)")
            }
            Moved::Kind(after, before) => format!("The argument `{name}` is now `{after}` (it was `{before}`)"),
        };
        say(moved.level(), text);
    }
    if was.kind.written == now.kind.written {
        return;
    }
    let gives = if of_type { "be" } else { "give" };
    if was.kind.bare() != now.kind.bare() {
        let verb = if of_type { "is now" } else { "now gives" };
        say("breaking", format!("{it} {verb} `{}` (it was `{}`)", now.kind.written, was.kind.written));
    } else if now.kind.required() {
        say("safe", format!("{it} can no longer {gives} null"));
    } else {
        say("careful", format!("{it} may now {gives} null"));
    }
}

/// The word a type goes by in a schema.
fn sort_word(sort: &str) -> &'static str {
    match sort {
        "INTERFACE" => "interface",
        "UNION" => "union",
        "ENUM" => "enum",
        "INPUT_OBJECT" => "input",
        "SCALAR" => "scalar",
        _ => "type",
    }
}

/// What changed in one type that is in both schemas.
fn type_changes(was: &Type, now: &Type, say: &mut dyn FnMut(&'static str, String)) {
    if was.sort != now.sort {
        say("breaking", format!("It is now {} (it was {})", sort_word(&now.sort), sort_word(&was.sort)));
        return;
    }
    for before in &was.fields {
        let named = format!("`{}`", before.name);
        match now.fields.iter().find(|field| field.name == before.name) {
            None => say("breaking", format!("{named} is gone")),
            Some(field) => field_changes(&named, before, field, say),
        }
    }
    for field in now.fields.iter().filter(|field| !was.fields.iter().any(|before| before.name == field.name)) {
        say("safe", format!("`{}` is new", field.name));
    }
    for (name, moved) in moves(&was.inputs, &now.inputs) {
        let text = match &moved {
            Moved::NewNeeded | Moved::NowNeeded => format!("It now needs `{name}`"),
            Moved::New => format!("It takes a new `{name}`"),
            Moved::NoLongerNeeded => format!("`{name}` is no longer needed"),
            Moved::Gone => format!("It no longer takes `{name}`"),
            Moved::Kind(after, before) => format!("`{name}` is now `{after}` (it was `{before}`)"),
        };
        say(moved.level(), text);
    }
    // A value that is gone can no longer be sent. A new one may come back to a client that never saw it.
    for value in was.values.iter().filter(|value| !now.values.contains(value)) {
        say("breaking", format!("It no longer has the value `{value}`"));
    }
    for value in now.values.iter().filter(|value| !was.values.contains(value)) {
        say("careful", format!("It can now be `{value}`"));
    }
    for possible in was.possible.iter().filter(|one| !now.possible.contains(one)) {
        if was.sort == "UNION" {
            say("breaking", format!("It can no longer be `{possible}`"));
        }
    }
    for possible in now.possible.iter().filter(|one| !was.possible.contains(one)) {
        if was.sort == "UNION" {
            say("careful", format!("It can now be `{possible}`"));
        }
    }
}

/// The types an operation has to do with: what it gives, as far down as a document picks and one
/// step on (the values of what is picked there), and everything it takes.
fn reach(schema: &Schema, field: &Field) -> BTreeSet<String> {
    let mut seen = BTreeSet::new();
    let mut level = vec![field.kind.named.clone()];
    for _ in 0..=LEVELS {
        let mut next = Vec::new();
        for name in level {
            if let Some(kind) = schema.types.get(&name).filter(|_| seen.insert(name.clone())) {
                next.extend(kind.fields.iter().map(|field| field.kind.named.clone()));
                if kind.sort == "UNION" {
                    next.extend(kind.possible.iter().cloned());
                }
            }
        }
        level = next;
    }
    let mut taken: Vec<String> = field.args.iter().map(|arg| arg.kind.named.clone()).collect();
    while let Some(name) = taken.pop() {
        if let Some(kind) = schema.types.get(&name).filter(|_| seen.insert(name.clone())) {
            taken.extend(kind.inputs.iter().map(|input| input.kind.named.clone()));
        }
    }
    seen
}

/// Every difference between the schema of the base and the one of the branch.
pub fn compare(base: &Schema, branch: &Schema) -> Compared {
    let mut changes: Vec<Change> = Vec::new();
    let mut push = |operation: &str, said: Vec<(&'static str, String)>| {
        changes.extend(said.into_iter().map(|(level, text)| Change { operation: operation.to_string(), level, text }));
    };

    // The operations: the fields of the two types everything is asked of.
    for ((word, was_root), (_, now_root)) in base.roots().into_iter().zip(branch.roots()) {
        let (was, now) = (base.asked_of(was_root), branch.asked_of(now_root));
        for before in was {
            let id = format!("{word} {}", before.name);
            let mut said = Vec::new();
            match now.iter().find(|field| field.name == before.name) {
                None => said.push(("breaking", "It is gone".to_string())),
                Some(field) => field_changes("It", before, field, &mut |level, text| said.push((level, text))),
            }
            push(&id, said);
        }
        for field in now.iter().filter(|field| !was.iter().any(|before| before.name == field.name)) {
            push(&format!("{word} {}", field.name), vec![("safe", "It is new".to_string())]);
        }
    }

    // The types those operations take and give. A type that is new is said where it is given.
    let asked_of = |schema: &Schema, name: &str| name == schema.query || name == schema.mutation;
    let mut changed: BTreeMap<&str, String> = BTreeMap::new();
    for (name, was) in &base.types {
        if was.sort == "SCALAR" || asked_of(base, name) || asked_of(branch, name) {
            continue;
        }
        let label = format!("{} {name}", sort_word(&was.sort));
        let mut said = Vec::new();
        match branch.types.get(name) {
            None => said.push(("breaking", "It is gone".to_string())),
            Some(now) => type_changes(was, now, &mut |level, text| said.push((level, text))),
        }
        if !said.is_empty() {
            changed.insert(name.as_str(), label.clone());
            push(&label, said);
        }
    }

    let mut touches = BTreeMap::new();
    for (word, root) in branch.roots() {
        for field in branch.asked_of(root) {
            let within = reach(branch, field);
            let mine: Vec<String> =
                changed.iter().filter(|(name, _)| within.contains(**name)).map(|(_, label)| label.clone()).collect();
            if !mine.is_empty() {
                touches.insert(format!("{word} {}", field.name), mine);
            }
        }
    }

    let weight = |level: &str| match level {
        "breaking" => 0,
        "careful" => 1,
        _ => 2,
    };
    changes.sort_by_key(|change| weight(change.level));
    changes.truncate(MOST_CHANGES);
    Compared { changes, touches }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(name: &str) -> Value {
        let kind = match name {
            "Order" | "Buyer" | "Placed" => "OBJECT",
            "State" => "ENUM",
            "NewOrder" | "Address" => "INPUT_OBJECT",
            "Hit" => "UNION",
            _ => "SCALAR",
        };
        json!({ "kind": kind, "name": name, "ofType": null })
    }

    fn must(of: Value) -> Value {
        json!({ "kind": "NON_NULL", "name": null, "ofType": of })
    }

    fn many(of: Value) -> Value {
        json!({ "kind": "LIST", "name": null, "ofType": of })
    }

    fn field(name: &str, args: Value, kind: Value) -> Value {
        json!({ "name": name, "description": null, "isDeprecated": false, "args": args, "type": kind })
    }

    fn input(name: &str, kind: Value) -> Value {
        json!({ "name": name, "defaultValue": null, "type": kind })
    }

    /// The schema of a shop, as its introspection gives it.
    fn shop() -> Value {
        let mut orders = field(
            "orders",
            json!([
                input("state", named("State")),
                { "name": "first", "defaultValue": "10", "type": must(named("Int")) }
            ]),
            must(many(must(named("Order")))),
        );
        orders["description"] = json!("The orders of the shop.\nThe newest first.");
        json!({ "data": { "__schema": {
            "queryType": { "name": "Query" },
            "mutationType": { "name": "Mutation" },
            "types": [
                { "kind": "OBJECT", "name": "Query", "fields": [
                    orders,
                    field("order", json!([input("id", must(named("ID")))]), named("Order")),
                    field("find", json!([input("text", must(named("String")))]), must(many(must(named("Hit"))))),
                    field("up", json!([]), must(named("Boolean")))
                ] },
                { "kind": "OBJECT", "name": "Mutation", "fields": [
                    field("placeOrder", json!([input("order", must(named("NewOrder")))]), must(named("Placed")))
                ] },
                { "kind": "OBJECT", "name": "Order", "fields": [
                    field("id", json!([]), must(named("ID"))),
                    field("total", json!([]), must(named("Float"))),
                    field("state", json!([]), must(named("State"))),
                    field("buyer", json!([]), named("Buyer")),
                    field("lines", json!([input("first", must(named("Int")))]), must(many(named("String"))))
                ] },
                { "kind": "OBJECT", "name": "Buyer", "fields": [
                    field("name", json!([]), must(named("String"))),
                    field("orders", json!([]), must(many(must(named("Order")))))
                ] },
                { "kind": "OBJECT", "name": "Placed", "fields": [field("order", json!([]), must(named("Order")))] },
                { "kind": "UNION", "name": "Hit", "possibleTypes": [{ "name": "Order" }, { "name": "Buyer" }] },
                { "kind": "ENUM", "name": "State", "enumValues": [{ "name": "OPEN" }, { "name": "PAID" }] },
                { "kind": "INPUT_OBJECT", "name": "NewOrder", "inputFields": [
                    input("sku", must(named("String"))),
                    input("note", named("String")),
                    input("to", must(named("Address")))
                ] },
                { "kind": "INPUT_OBJECT", "name": "Address", "inputFields": [input("city", must(named("String")))] },
                { "kind": "SCALAR", "name": "ID" }, { "kind": "SCALAR", "name": "String" },
                { "kind": "OBJECT", "name": "__Schema", "fields": [] }
            ]
        } } })
    }

    fn said(found: &Compared) -> Vec<(&str, &str, &str)> {
        found.changes.iter().map(|one| (one.operation.as_str(), one.level, one.text.as_str())).collect()
    }

    #[test]
    fn a_schema_is_read_from_the_answer_to_introspection() {
        let schema = read(&shop()).unwrap();
        assert_eq!((schema.query.as_str(), schema.mutation.as_str()), ("Query", "Mutation"));
        assert!(!schema.types.contains_key("__Schema"), "the types of introspection are not the service's");
        let orders = &schema.asked_of("Query")[0];
        assert_eq!(orders.kind, Kind { written: "[Order!]!".into(), named: "Order".into() });
        assert!(!orders.args[1].needed(), "the schema has a value for it");
        assert!(read(&json!({ "data": { "orders": [] } })).unwrap_err().to_string().contains("no `__schema`"));
        let hollow = json!({ "data": { "__schema": { "queryType": { "name": "Query" }, "types": [] } } });
        assert!(read(&hollow).unwrap_err().to_string().contains("no query and no mutation"));
    }

    #[test]
    fn every_field_of_the_query_and_the_mutation_type_is_an_operation_told_by_its_field() {
        let found = operations(&read(&shop()).unwrap(), "/graphql");
        let ids: Vec<&str> = found.iter().map(|one| one.id.as_str()).collect();
        assert_eq!(ids, ["query orders", "query order", "query find", "query up", "mutation placeOrder"]);
        let orders = &found[0];
        assert_eq!((orders.method.as_str(), orders.path.as_str(), orders.graphql), ("POST", "/graphql", Some("query")));
        assert_eq!(orders.summary, "The orders of the shop.");
        assert!(orders.parameters.is_empty());
        assert_eq!(found[4].graphql, Some("mutation"));
    }

    #[test]
    fn a_document_to_start_from_has_the_arguments_as_variables_and_picks_two_levels() {
        let schema = read(&shop()).unwrap();
        let found = operations(&schema, "/graphql");
        let body: Value = serde_json::from_str(&found[0].body.as_ref().unwrap().example).unwrap();
        assert_eq!(
            body["query"].as_str().unwrap(),
            "query orders($state: State, $first: Int) {\n  orders(state: $state, first: $first) {\n    id\n    total\n    state\n    buyer {\n      name\n    }\n  }\n}",
            "a field that needs a value, `lines`, is left out, and so is what lies three levels down"
        );
        assert_eq!(body["variables"], json!({}), "nothing it cannot be asked without");
        assert_eq!(asks(body["query"].as_str().unwrap()), Some(("query", "orders".into())));

        // A variable that must be given starts empty, in the form of its type.
        let one: Value = serde_json::from_str(&found[1].body.as_ref().unwrap().example).unwrap();
        assert!(one["query"].as_str().unwrap().starts_with("query order($id: ID!) {\n  order(id: $id) {"));
        assert_eq!(one["variables"], json!({ "id": "" }));
        let placing: Value = serde_json::from_str(&found[4].body.as_ref().unwrap().example).unwrap();
        assert_eq!(placing["variables"], json!({ "order": { "sku": "", "to": { "city": "" } } }));
        assert!(placing["query"].as_str().unwrap().contains("placeOrder(order: $order) {\n    order {\n      id"));

        // One of several types is picked apart, and a value by itself has nothing to pick.
        let finding: Value = serde_json::from_str(&found[2].body.as_ref().unwrap().example).unwrap();
        let document = finding["query"].as_str().unwrap();
        assert!(document.contains("__typename\n    ... on Order {\n      id"), "{document}");
        assert!(document.contains("... on Buyer {\n      name\n    }"), "{document}");
        let up: Value = serde_json::from_str(&found[3].body.as_ref().unwrap().example).unwrap();
        assert_eq!(up["query"], "query up {\n  up\n}");
    }

    #[test]
    fn what_a_document_asks_is_read_off_its_first_field() {
        assert_eq!(asks("{ orders { id } }"), Some(("query", "orders".into())));
        assert_eq!(
            asks("# the open ones\nquery { mine: orders(state: OPEN) { id } }"),
            Some(("query", "orders".into()))
        );
        assert_eq!(
            asks(
                "mutation Place($order: NewOrder! = { note: \"a ) in a note\" }) @live(if: true) { placeOrder(order: $order) { order { id } } }"
            ),
            Some(("mutation", "placeOrder".into()))
        );
        assert_eq!(asks("subscription { placed { id } }"), Some(("subscription", "placed".into())));
        assert_eq!(asks("tea"), None);
        assert_eq!(asks("query Orders("), None);
        assert_eq!(asks("{ ...Everything }"), None);

        assert_eq!(
            asked_by(r#"{"query": "query { orders { id } }", "variables": {}}"#),
            Some(("query", "orders".into()))
        );
        assert_eq!(asked_by(r#"{"query": "tea", "page": 2}"#), None, "a search for tea is not a document");
        assert_eq!(asked_by("query { orders { id } }"), None);
    }

    #[test]
    fn the_body_of_a_request_is_the_document_and_the_variables() {
        let body = envelope(&json!({ "query": "{ up }", "variables": { "id": 7 } })).unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&body).unwrap(),
            json!({ "query": "{ up }", "variables": { "id": 7 } })
        );
        let bare = envelope(&json!({ "query": "{ up }", "variables": null })).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&bare).unwrap(), json!({ "query": "{ up }" }));
        assert!(envelope(&json!({ "query": "  " })).unwrap_err().to_string().contains("Write the document"));
        assert!(envelope(&json!({ "query": "{ up }", "variables": [1] })).unwrap_err().to_string().contains("object"));
    }

    #[test]
    fn an_answer_says_what_went_wrong_in_its_body() {
        let answer = json!({ "data": { "orders": null }, "errors": [
            { "message": "Not signed in", "path": ["orders", 0, "total"] },
            { "message": "Cannot query field \"gift\" on type \"Order\"." },
            { "locations": [] }
        ] });
        assert_eq!(
            errors(&answer),
            ["Not signed in (at orders.0.total)", "Cannot query field \"gift\" on type \"Order\"."]
        );
        assert!(errors(&json!({ "data": { "up": true } })).is_empty());
        assert!(errors(&json!({ "errors": "none" })).is_empty());
    }

    #[test]
    fn two_schemas_are_compared_by_what_a_client_written_against_the_base_would_meet() {
        let base = read(&shop()).unwrap();
        let mut branch = shop();
        let types = branch["data"]["__schema"]["types"].as_array_mut().unwrap();
        // Queries: one is gone, one needs a value more, one gives another thing, one is new.
        let queries = types[0]["fields"].as_array_mut().unwrap();
        queries.remove(3);
        queries[0]["args"].as_array_mut().unwrap().push(input("after", must(named("ID"))));
        queries[1]["type"] = must(named("Buyer"));
        queries.push(field("gifts", json!([]), must(many(must(named("String"))))));
        // An order no longer says its total, may have no state, and says a new thing.
        let order = types[2]["fields"].as_array_mut().unwrap();
        order.remove(1);
        order[1]["type"] = named("State");
        order.push(field("gift", json!([]), named("String")));
        // A value more to come back, and a field more to send.
        types[6]["enumValues"].as_array_mut().unwrap().push(json!({ "name": "SENT" }));
        types[7]["inputFields"].as_array_mut().unwrap().push(input("count", must(named("Int"))));
        let found = compare(&base, &read(&branch).unwrap());

        assert_eq!(
            said(&found),
            [
                ("query orders", "breaking", "It now needs the argument `after`"),
                ("query order", "breaking", "It now gives `Buyer!` (it was `Order`)"),
                ("query up", "breaking", "It is gone"),
                ("input NewOrder", "breaking", "It now needs `count`"),
                ("type Order", "breaking", "`total` is gone"),
                ("type Order", "careful", "`state` may now be null"),
                ("enum State", "careful", "It can now be `SENT`"),
                ("query gifts", "safe", "It is new"),
                ("type Order", "safe", "`gift` is new")
            ]
        );
        // A change of a type is said once, and every operation that gives or takes the type is told of it.
        assert_eq!(found.touches["query orders"], ["type Order", "enum State"]);
        assert_eq!(found.touches["query find"], ["type Order", "enum State"]);
        assert_eq!(found.touches["mutation placeOrder"], ["input NewOrder", "type Order", "enum State"]);
        assert!(!found.touches.contains_key("query gifts"));
        assert!(compare(&base, &base).changes.is_empty());
    }

    #[test]
    fn what_a_request_may_send_and_what_it_may_get_back_weigh_differently() {
        let base = read(&shop()).unwrap();
        let mut branch = shop();
        let types = branch["data"]["__schema"]["types"].as_array_mut().unwrap();
        let queries = types[0]["fields"].as_array_mut().unwrap();
        queries[0]["args"] = json!([input("state", named("State")), input("first", named("String"))]);
        queries[0]["isDeprecated"] = json!(true);
        queries[1]["args"] = json!([input("id", named("ID")), input("expand", named("Boolean"))]);
        queries[1]["type"] = must(named("Order"));
        types[2]["fields"][4]["args"] = json!([]);
        types[5]["possibleTypes"] = json!([{ "name": "Order" }, { "name": "Placed" }]);
        types[6]["enumValues"] = json!([{ "name": "OPEN" }]);
        types[7]["inputFields"].as_array_mut().unwrap().remove(1);
        types[8]["kind"] = json!("ENUM");
        let found = compare(&base, &read(&branch).unwrap());
        assert_eq!(
            said(&found),
            [
                ("query orders", "breaking", "The argument `first` is now `String` (it was `Int!`)"),
                ("input Address", "breaking", "It is now enum (it was input)"),
                ("union Hit", "breaking", "It can no longer be `Buyer`"),
                ("input NewOrder", "breaking", "It no longer takes `note`"),
                ("type Order", "breaking", "`lines` no longer takes the argument `first`"),
                ("enum State", "breaking", "It no longer has the value `PAID`"),
                ("query orders", "careful", "It is marked as deprecated"),
                ("union Hit", "careful", "It can now be `Placed`"),
                ("query order", "safe", "It no longer needs the argument `id`"),
                ("query order", "safe", "It takes a new argument `expand`"),
                ("query order", "safe", "It can no longer give null")
            ]
        );
    }
}
