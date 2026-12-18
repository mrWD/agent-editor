//! The API of a task's service: what it offers, a request to try, and what the task changed in it.
//!
//! A page can be looked at. A service that answers in JSON cannot, so its
//! preview is another thing: the list of what it can be asked, a request sent
//! to the task's own running service, and the answer with its status and the
//! time it took.
//!
//! The list comes from a description of the API, OpenAPI or Swagger (see
//! `spec`). It is looked for in two places:
//!
//! - **a file of the project**, such as `openapi.yaml`, for a project that
//!   writes the description first;
//! - **the running service**, at one of the paths frameworks serve it under,
//!   such as `/openapi.json`, for a project whose description is made of its code.
//!
//! A service that gives no such description may speak GraphQL: it is then
//! asked for its schema in its own language, at `/graphql`, and the list is
//! made of that (see `graphql`). And one that answers neither may speak
//! gRPC: it is asked what it offers by the reflection of gRPC, and the list is
//! made of its methods (see `grpc`).
//!
//! The description of the base is found the same way: the same file as it was
//! where the task's branch started, or a service that runs the base branch,
//! whose address the user gives. The two are compared (see `contract`), and
//! the operations the task touched come first in the list.
//!
//! Requests go only to this computer, as with the page preview. The
//! description of the base may be read from anywhere: it is only read. For a
//! service that describes itself only in its code, and with no base running,
//! the description of the base can be printed by a command of the project in
//! a copy of the base (see `described`).
//!
//! What the task changed in the contract is one question. What it changed in
//! how the service behaves is another: a request can be sent many times to
//! see how long it really takes, and requests kept together as a set (see
//! `sets`) are sent to the task's service and to one that runs the base, in
//! turns, to say how the times and the answers of the two compare (see
//! `measure` and `answers`).
//!
//! And where the time of a request went is a third: a service that runs with
//! OpenTelemetry's instrumentation says what it did for a request, the core
//! takes that in (see `traces` and `otlp`) and splits the time into the
//! database, other services and the service's own code (see `breakdown`).
//!
//! And which of its own code is a fourth: a Python service started with the
//! editor's sampler says which functions of the project a request spent its
//! time in (see `profile`).

pub mod answers;
pub mod breakdown;
pub mod budget;
pub mod contract;
pub mod described;
pub mod graphql;
pub mod grpc;
pub mod measure;
pub mod otlp;
pub mod profile;
pub mod sets;
pub mod spec;
pub mod timing;
pub mod traces;

use crate::gitops;
use crate::preview::Target;
use crate::server::AppState;
use crate::tasks::Manager;
use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;
use std::time::{Duration, Instant};

/// The names a description goes by as a file. A file whose name starts as one of these does is taken too.
const FILE_NAMES: [&str; 6] =
    ["openapi.json", "openapi.yaml", "openapi.yml", "swagger.json", "swagger.yaml", "swagger.yml"];
/// The folders of a project a description is looked for in.
const FILE_FOLDERS: [&str; 10] = ["", "docs", "doc", "api", "spec", "specs", "openapi", "schema", "public", "static"];
/// Where frameworks serve the description of a running service.
const SERVICE_PATHS: [&str; 12] = [
    "/openapi.json",
    "/api/openapi.json",
    "/api/v1/openapi.json",
    "/openapi.yaml",
    "/swagger.json",
    "/v3/api-docs",
    "/api-docs",
    "/api-json",
    "/docs-json",
    "/api/schema/",
    "/swagger/v1/swagger.json",
    "/swagger/doc.json",
];
/// A description longer than this is not read.
const MAX_SPEC: u64 = 16 * 1024 * 1024;
/// This much of an answer is shown. The rest is said to be there.
const MAX_ANSWER: u64 = 2 * 1024 * 1024;
/// How long a service may take to give its description. A large service writes it when it is
/// first asked, and that takes its time: twelve seconds on a real one of some five hundred
/// operations, with the instrumentation in it. An address where nothing listens says so at once,
/// so the wait is only ever for a service that is there.
const SPEC_PATIENCE: Duration = Duration::from_secs(20);
/// How long a request that is tried may take.
const SEND_PATIENCE: Duration = Duration::from_secs(60);
/// How many headers are kept for a project, and how long one may be.
const MOST_HEADERS: usize = 20;
const MAX_HEADER: usize = 4096;
/// The methods a request can be sent with.
const SEND_METHODS: [&str; 7] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
/// How many times one request may be sent in a row, to see how long it takes.
const MOST_TIMES: u64 = 50;

fn address_key(task_id: &str) -> String {
    format!("task.{task_id}.api.address")
}

/// Where a request of the task last went: what a check that sends requests by itself goes by,
/// when the user gave no address of their own.
fn went_key(task_id: &str) -> String {
    format!("task.{task_id}.api.went")
}

/// Where the service of a task answers, as far as the core knows without being told: the address
/// the user gave, else where the last request of the task went.
pub(crate) fn known_address(manager: &Manager, task_id: &str) -> Option<String> {
    let kept = |key: String| manager.store().setting(&key).ok().flatten().filter(|at| !at.is_empty());
    kept(address_key(task_id)).or_else(|| kept(went_key(task_id)))
}

fn project_key(project_id: &str, name: &str) -> String {
    format!("project.{project_id}.api.{name}")
}

/// Where the base of a task runs: the base the editor itself started for the task in Run, while
/// there is one, else the address the user gave for the project. Empty when there is neither.
pub(crate) fn base_kept(manager: &Manager, task_id: &str, project_id: &str) -> String {
    let kept = |key: String| manager.store().setting(&key).ok().flatten().filter(|at| !at.trim().is_empty());
    kept(crate::runner::base_key(task_id)).or_else(|| kept(project_key(project_id, "base"))).unwrap_or_default()
}

/// Where a description was read from.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Source {
    /// A file of the task's folder, by its path in it.
    File(String),
    /// The running service, at this path.
    Service(String),
    /// The running service, asked for its schema in GraphQL at this path.
    Graphql(String),
    /// The running service, asked what it offers by the reflection of gRPC, under this name of the protocol.
    Grpc(&'static str),
}

impl Source {
    fn shown(&self) -> Value {
        match self {
            Source::File(path) => json!({ "kind": "file", "where": path }),
            Source::Service(path) => json!({ "kind": "service", "where": path }),
            Source::Graphql(path) => json!({ "kind": "graphql", "where": path }),
            Source::Grpc(reflection) => json!({ "kind": "grpc", "where": reflection }),
        }
    }
}

/// What one address answered when asked for a description.
enum Asked {
    Found(Value),
    /// It answered, and not with a description.
    NotThere,
    /// Nothing answers there at all.
    Silent(String),
    /// Something is there, and did not answer in the time it was given.
    Slow,
}

/// A service that is there and did not give its description in time.
#[derive(Debug)]
struct TooSlow;

impl std::fmt::Display for TooSlow {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "no answer in {} seconds", SPEC_PATIENCE.as_secs())
    }
}

impl std::error::Error for TooSlow {}

/// What is said when a service is there and its description did not come in time.
fn slow_words(authority: &str) -> String {
    format!(
        "The service at {authority} is there, and did not give its description in {} seconds. A large service writes it when it is first asked: look again in a moment.",
        SPEC_PATIENCE.as_secs()
    )
}

/// Asks one address for a description. `follow` lets the answer send the question on to another
/// address: never for the task's own service, which is asked with the headers kept for the project,
/// and those must not leave this computer.
fn ask(url: &str, headers: &[(String, String)], follow: bool) -> Asked {
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(SPEC_PATIENCE))
        .http_status_as_error(false)
        .max_redirects(if follow { 3 } else { 0 })
        .max_redirects_will_error(false)
        .build()
        .into();
    let mut request = agent.get(url).header("Accept", "application/json, application/yaml, */*");
    for (name, value) in headers {
        request = request.header(name, value);
    }
    let mut response = match request.call() {
        Ok(response) => response,
        Err(ureq::Error::Timeout(_)) => return Asked::Slow,
        Err(error) => return Asked::Silent(error.to_string()),
    };
    if response.status().as_u16() != 200 {
        return Asked::NotThere;
    }
    let mut bytes = Vec::new();
    if response.body_mut().as_reader().take(MAX_SPEC).read_to_end(&mut bytes).is_err() {
        return Asked::NotThere;
    }
    match spec::read(&bytes) {
        Ok(found) => Asked::Found(found),
        Err(_) => Asked::NotThere,
    }
}

/// Looks for the description of a running service: at the one path given, or at the usual ones.
/// `Err` when nothing answers at the address.
fn from_service(
    origin: &str,
    path: Option<&str>,
    headers: &[(String, String)],
    follow: bool,
) -> Result<Option<(String, Value)>> {
    let paths: Vec<&str> = match path {
        Some(one) => vec![one],
        None => SERVICE_PATHS.to_vec(),
    };
    for path in paths {
        match ask(&format!("{origin}{path}"), headers, follow) {
            Asked::Found(found) => return Ok(Some((path.to_string(), found))),
            Asked::NotThere => {}
            Asked::Silent(why) => bail!("{why}"),
            Asked::Slow => return Err(TooSlow.into()),
        }
    }
    Ok(None)
}

/// What a running service says of what it offers.
enum Said {
    /// A description of OpenAPI or Swagger, and the path it is served at.
    Described(String, Value),
    /// A schema of GraphQL, and the path it was asked for at.
    Schema(String, graphql::Schema),
    /// GraphQL is spoken at this path, and the schema was not given. With what the service said.
    Refused(String, String),
    /// What a service of gRPC offers, as its reflection gave it.
    Methods(grpc::Offered),
    /// gRPC is spoken, and the question of reflection was not answered. With what the service said.
    Mute(String),
    Nothing,
}

/// Asks a running service what it offers: for a description first, then for a schema of GraphQL,
/// then by the reflection of gRPC. `Err` when nothing answers at the address, or not in time.
fn from_running(origin: &str, path: Option<&str>, headers: &[(String, String)], follow: bool) -> Result<Said> {
    let in_http = || -> Result<Said> {
        if let Some((path, spec)) = from_service(origin, path, headers, follow)? {
            return Ok(Said::Described(path, spec));
        }
        Ok(match graphql::from_service(origin, path, headers, follow)? {
            graphql::Found::Schema(path, schema) => Said::Schema(path, schema),
            graphql::Found::Refused(path, why) => Said::Refused(path, why),
            graphql::Found::Nothing => Said::Nothing,
        })
    };
    let said = in_http();
    // A service of gRPC speaks HTTP/2 alone: asked the way the two above are asked, it hangs up,
    // which reads as nothing being there, or says it knows no such path.
    let unanswered = match &said {
        Ok(Said::Nothing) => true,
        Err(why) => !why.is::<TooSlow>(),
        Ok(_) => false,
    };
    if unanswered {
        match grpc::from_service(origin, headers) {
            grpc::Found::Offered(offered) => return Ok(Said::Methods(offered)),
            grpc::Found::Mute(why) => return Ok(Said::Mute(why)),
            grpc::Found::Nothing => {}
        }
    }
    said
}

/// What the list of operations is made of.
enum Offered {
    Described(Value),
    Schema(graphql::Schema),
    Methods(grpc::Offered),
}

/// A path inside the task's folder, as the user may type it. Nothing that leads out of the folder.
fn inside(path: &str) -> Option<String> {
    let path = path.trim().trim_start_matches("./").replace('\\', "/");
    let fine = !path.is_empty()
        && !path.starts_with('/')
        && path.split('/').all(|part| !part.is_empty() && part != ".." && part != ".");
    fine.then_some(path)
}

/// Looks for the description among the files of a folder: the one named, or one under a usual name.
fn from_files(root: &Path, named: Option<&str>) -> Result<Option<(String, Value)>> {
    if let Some(path) = named {
        let bytes =
            std::fs::read(root.join(path)).map_err(|_| anyhow!("There is no file {path} in the task's folder"))?;
        let found = spec::read(&bytes).with_context(|| format!("{path} could not be read"))?;
        return Ok(Some((path.to_string(), found)));
    }
    for folder in FILE_FOLDERS {
        // The usual names first, then whatever else starts as they do: `openapi.snapshot.json`, `swagger-v2.yaml`.
        let mut names: Vec<String> = FILE_NAMES.iter().map(|name| name.to_string()).collect();
        let mut others: Vec<String> = std::fs::read_dir(root.join(folder))
            .into_iter()
            .flatten()
            .flatten()
            .map(|one| one.file_name().to_string_lossy().into_owned())
            .filter(|name| {
                let lower = name.to_lowercase();
                (lower.starts_with("openapi") || lower.starts_with("swagger"))
                    && [".json", ".yaml", ".yml"].iter().any(|end| lower.ends_with(end))
                    && !names.contains(name)
            })
            .collect();
        others.sort();
        names.extend(others.into_iter().take(8));
        for name in names {
            let path = if folder.is_empty() { name.to_string() } else { format!("{folder}/{name}") };
            let Ok(meta) = std::fs::metadata(root.join(&path)) else { continue };
            if !meta.is_file() || meta.len() > MAX_SPEC {
                continue;
            }
            if let Some(found) = std::fs::read(root.join(&path)).ok().and_then(|bytes| spec::read(&bytes).ok()) {
                return Ok(Some((path, found)));
            }
        }
    }
    Ok(None)
}

/// The headers kept for a project: sent with every request, such as the one that says who asks.
fn kept_headers(manager: &Manager, project_id: &str) -> Vec<(String, String)> {
    manager
        .store()
        .setting(&project_key(project_id, "headers"))
        .ok()
        .flatten()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

/// A header as it may be sent: a name of plain signs and a value on one line.
fn header(name: &str, value: &str) -> Result<(String, String)> {
    let (name, value) = (name.trim(), value.trim());
    let plain = !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    if !plain {
        bail!("\"{name}\" is not a name a header can have");
    }
    if value.len() > MAX_HEADER || value.chars().any(char::is_control) {
        bail!("The value of {name} is too long or is not on one line");
    }
    Ok((name.to_string(), value.to_string()))
}

fn headers_param(params: &Value) -> Result<Vec<(String, String)>> {
    let mut headers = Vec::new();
    for pair in params.get("headers").and_then(Value::as_array).map_or(&[][..], Vec::as_slice) {
        let part = |at: usize| pair.get(at).and_then(Value::as_str).unwrap_or_default();
        if part(0).trim().is_empty() {
            continue;
        }
        headers.push(header(part(0), part(1))?);
    }
    if headers.len() > MOST_HEADERS {
        bail!("That is more headers than are kept: {MOST_HEADERS} at most");
    }
    Ok(headers)
}

/// An address of the base as the user gives it: where it is, and the path of the description when one is given.
fn base_address(text: &str) -> Result<(String, Option<String>)> {
    let text = text.trim();
    let with_scheme = if text.contains("://") { text.to_string() } else { format!("http://{text}") };
    let (scheme, rest) = with_scheme.split_once("://").unwrap_or_default();
    if !matches!(scheme, "http" | "https") || rest.is_empty() || rest.contains(char::is_whitespace) {
        bail!("\"{text}\" is not an address. Give one such as localhost:8000 or https://staging.example.com");
    }
    let (host, path) = match rest.find('/') {
        Some(at) => (&rest[..at], rest[at..].trim_end_matches('/')),
        None => (rest, ""),
    };
    if host.is_empty() {
        bail!("\"{text}\" is not an address. Give one such as localhost:8000 or https://staging.example.com");
    }
    Ok((format!("{scheme}://{host}"), (!path.is_empty()).then(|| path.to_string())))
}

/// What the view shows of a service that speaks GraphQL: its operations, and what the task
/// changed in its schema against a service that runs the base. The base is asked at the path
/// its address names, else at the path the task's service was asked at.
fn of_schema(schema: &graphql::Schema, source: &Source, the_base: &str) -> Value {
    let Source::Graphql(path) = source else { return json!({}) };
    let mut operations = graphql::operations(schema, path);
    let mut contract_note: Option<String> = None;
    let mut contract = Value::Null;
    if the_base.is_empty() {
        contract_note = Some(
            "To see what this task changes in the schema, give the address of a service that runs the base branch: \
             the project's own folder on another port, or a staging server."
                .into(),
        );
    } else {
        let asked = base_address(the_base).and_then(|(origin, given)| {
            let at = given.as_deref().unwrap_or(path);
            match graphql::from_service(&origin, Some(at), &[], true) {
                Ok(graphql::Found::Schema(_, base)) => Ok(base),
                Ok(graphql::Found::Refused(_, why)) => {
                    bail!("The service at {the_base} did not give its schema at {at}: {why}")
                }
                Ok(graphql::Found::Nothing) => bail!("The service at {the_base} gave no schema of GraphQL at {at}"),
                Err(why) if why.is::<TooSlow>() => bail!("{}", slow_words(the_base)),
                Err(why) => bail!("Nothing answers at {the_base}, where the base should run ({why})"),
            }
        });
        match asked {
            Ok(base) => {
                let compared = graphql::compare(&base, schema);
                mark(&mut operations, &compared.changes, &compared.touches);
                contract = json!({ "against": the_base, "changes": compared.changes, "touches": compared.touches });
            }
            Err(error) => contract_note = Some(format!("{error:#}")),
        }
    }
    operations.sort_by_key(|operation| operation.change.is_none());
    json!({
        "source": source.shown(),
        "title": "",
        "version": "",
        "prefix": "",
        "operations": operations,
        "note": null,
        "contract": contract,
        "contractNote": contract_note
    })
}

/// Marks the operations a comparison found new or changed. `touches` has, by operation, the types
/// that changed among what it takes and gives: a change of a type is said once, under the type.
fn mark(operations: &mut [spec::Operation], changes: &[contract::Change], touches: &BTreeMap<String, Vec<String>>) {
    for operation in operations {
        let mine: Vec<_> = changes.iter().filter(|one| one.operation == operation.id).collect();
        operation.change = match mine.as_slice() {
            [only] if only.text == "It is new" => Some("new"),
            // A type it gives or takes changed, though nothing of its own did.
            [] if !touches.contains_key(&operation.id) => None,
            _ => Some("changed"),
        };
    }
}

/// What the view shows of a service that speaks gRPC: its methods, and what the task changed in
/// them against a service that runs the base, which is asked what it offers the same way.
fn of_methods(offered: &grpc::Offered, source: &Source, the_base: &str) -> Value {
    let mut operations = grpc::operations(&offered.pool);
    let mut contract_note: Option<String> = None;
    let mut contract = Value::Null;
    if the_base.is_empty() {
        contract_note = Some(
            "To see what this task changes in what the service offers, give the address of a service that runs the \
             base branch: the project's own folder on another port."
                .into(),
        );
    } else {
        let asked = base_address(the_base).and_then(|(origin, _)| match grpc::from_service(&origin, &[]) {
            grpc::Found::Offered(base) => Ok(base),
            grpc::Found::Mute(why) => {
                bail!(
                    "The service at {the_base} speaks gRPC and did not answer the reflection question{}",
                    in_brackets(&why)
                )
            }
            grpc::Found::Nothing => bail!("Nothing answers in gRPC at {the_base}, where the base should run"),
        });
        match asked {
            Ok(base) => {
                let compared = grpc::compare(&base.pool, &offered.pool);
                mark(&mut operations, &compared.changes, &compared.touches);
                contract = json!({ "against": the_base, "changes": compared.changes, "touches": compared.touches });
            }
            Err(error) => contract_note = Some(format!("{error:#}")),
        }
    }
    operations.sort_by_key(|operation| operation.change.is_none());
    json!({
        "source": source.shown(),
        "title": "",
        "version": "",
        "prefix": "",
        "operations": operations,
        "note": null,
        "contract": contract,
        "contractNote": contract_note
    })
}

/// " (words)", or nothing when there are no words.
fn in_brackets(words: &str) -> String {
    if words.is_empty() { String::new() } else { format!(" ({words})") }
}

/// Everything the API view of a task shows.
fn get(manager: &Manager, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let task = manager.store().task(task_id)?;
    let (root, project_id) = (Path::new(&task.cwd), task.project_id.as_str());
    let kept = |name: &str| manager.store().setting(&project_key(project_id, name)).ok().flatten().unwrap_or_default();
    let (set_address, set_spec, set_base) =
        (manager.store().setting(&address_key(task_id))?.unwrap_or_default(), kept("spec"), kept("base"));
    let set_describe = kept("describe");
    let headers = kept_headers(manager, project_id);

    // Where requests go: what the user gave, else the one of the running services that describes
    // itself, else the first of them.
    let guesses: Vec<String> = params
        .get("guess")
        .and_then(Value::as_array)
        .map(|all| all.iter().filter_map(Value::as_str).map(str::to_string).collect())
        .unwrap_or_default();
    let candidates: Vec<String> = if set_address.is_empty() { guesses } else { vec![set_address.clone()] };

    let on_service = set_spec.starts_with('/').then_some(set_spec.as_str());
    let in_file = if set_spec.is_empty() || on_service.is_some() { None } else { inside(&set_spec) };
    if !set_spec.is_empty() && on_service.is_none() && in_file.is_none() {
        bail!("\"{set_spec}\" is neither a path on the service (those start with /) nor a file of the project");
    }

    let mut note: Option<String> = None;
    let mut found: Option<(Source, Offered)> = None;
    let mut address: Option<String> = None;
    // A file is the description the project itself keeps: it is taken before what a service says.
    if on_service.is_none() {
        match from_files(root, in_file.as_deref()) {
            Ok(Some((path, spec))) => found = Some((Source::File(path), Offered::Described(spec))),
            Ok(None) => {}
            Err(error) => note = Some(format!("{error:#}")),
        }
    }
    for candidate in &candidates {
        let Ok(target) = Target::parse(candidate) else {
            note = Some(format!(
                "\"{candidate}\" is not an address on this computer. Requests are only sent to this computer."
            ));
            continue;
        };
        if address.is_none() {
            address = Some(target.authority());
        }
        if found.is_some() || in_file.is_some() {
            // The description is a file. Of the services that run, the one that describes itself is
            // the API; a page of the same project may run beside it, and requests are not for that.
            let describes = || matches!(from_service(&target.origin(), None, &headers, false), Ok(Some(_)));
            if set_address.is_empty() && describes() {
                address = Some(target.authority());
                break;
            }
            continue;
        }
        match from_running(&target.origin(), on_service, &headers, false) {
            Ok(Said::Described(path, spec)) => {
                address = Some(target.authority());
                found = Some((Source::Service(path), Offered::Described(spec)));
                break;
            }
            Ok(Said::Schema(path, schema)) => {
                address = Some(target.authority());
                found = Some((Source::Graphql(path), Offered::Schema(schema)));
                break;
            }
            Ok(Said::Methods(offered)) => {
                address = Some(target.authority());
                found = Some((Source::Grpc(offered.reflection), Offered::Methods(offered)));
                break;
            }
            Ok(Said::Mute(why)) if note.is_none() => {
                note = Some(format!(
                    "The service at {} speaks gRPC and does not answer the reflection question{}, so its methods \
                     cannot be listed. Turn reflection on in the service: files of .proto are not read yet.",
                    target.authority(),
                    in_brackets(&why)
                ));
            }
            Ok(Said::Refused(path, why)) if note.is_none() => {
                note = Some(format!(
                    "The service at {} speaks GraphQL at {path} and did not give its schema: {why}. \
                     Introspection may be turned off there.",
                    target.authority()
                ));
            }
            Ok(Said::Nothing) if note.is_none() => {
                let looked = on_service.map_or_else(|| SERVICE_PATHS[..5].join(", "), str::to_string);
                note = Some(format!(
                    "The service at {} gave no description of its API. It was asked at {looked}{}.",
                    target.authority(),
                    match on_service {
                        Some(_) =>
                            ", for a description and for a schema of GraphQL, and by the reflection of gRPC".to_string(),
                        None => format!(
                            " and other usual paths, for a schema of GraphQL at {}, and by the reflection of gRPC",
                            graphql::USUAL_PATHS[0]
                        ),
                    }
                ));
            }
            Ok(_) => {}
            // Slow is not silent: a service that is running must not be said to need starting.
            Err(error) if note.is_none() && error.is::<TooSlow>() => note = Some(slow_words(&target.authority())),
            Err(_) if note.is_none() => {
                note = Some(format!(
                    "Nothing answers at {}. Start the service in Run, or give another address.",
                    target.authority()
                ));
            }
            Err(_) => {}
        }
    }
    if found.is_none() && note.is_none() {
        note = Some(match candidates.is_empty() {
            true => {
                "No description of the API was found among the files, and no service of this task is running to ask."
                    .into()
            }
            false => "No description of the API was found.".into(),
        });
    }

    let settings = json!({
        "address": set_address, "spec": set_spec, "base": set_base, "headers": headers,
        "describe": set_describe, "describeFound": described::found(root)
    });
    // What the task is compared with: the base the editor runs for it, else the one the user gave.
    let the_base = base_kept(manager, task_id, project_id);
    let sets = sets::kept(manager, project_id);
    // Times and answers are compared only with a base that runs on this computer.
    let compare_with = measure::base_here(&the_base).ok().map(|base| base.authority());
    // Where a service of this task sends its traces, when the core listens at all.
    let traces_to = manager.own_address().map(|base| traces::address(&base, task_id));
    let profile_to = manager.own_address().map(|base| profile::address(&base, task_id));
    // The folder of the sampler: what a service the user starts by hand, such as one that runs
    // the base, has first on its path to be profiled as well.
    let sampler = manager.data_dir().join("python-sampler").to_string_lossy().into_owned();
    let Some((source, offered)) = found else {
        return Ok(json!({
            "address": address, "source": null, "title": "", "version": "", "prefix": "", "operations": [],
            "note": note, "contract": null, "contractNote": null, "settings": settings,
            "sets": sets, "compareWith": compare_with, "tracesTo": traces_to, "profileTo": profile_to,
            "samplerFolder": sampler
        }));
    };
    let branch = match offered {
        Offered::Described(branch) => branch,
        // A service that speaks GraphQL or gRPC has its own list and its own comparison.
        other => {
            let mut answer = match &other {
                Offered::Methods(offered) => of_methods(offered, &source, &the_base),
                Offered::Schema(schema) => of_schema(schema, &source, &the_base),
                Offered::Described(_) => json!({}),
            };
            for (name, value) in [
                ("address", json!(address)),
                ("settings", settings),
                ("sets", json!(sets)),
                ("compareWith", json!(compare_with)),
                ("tracesTo", json!(traces_to)),
                ("profileTo", json!(profile_to)),
                ("samplerFolder", json!(sampler)),
            ] {
                answer[name] = value;
            }
            return Ok(answer);
        }
    };

    // The description of the base, to say what the task changed.
    let mut contract_note: Option<String> = None;
    let mut against: Option<(String, Option<Value>)> = None;
    // Whether the base is described by what a command printed, not by a file or a service.
    let mut described_base = false;
    if !the_base.is_empty() {
        match base_address(&the_base).and_then(|(origin, path)| {
            from_service(&origin, path.as_deref(), &[], true)
                .map_err(|why| match why.is::<TooSlow>() {
                    true => anyhow!("{}", slow_words(&the_base)),
                    false => anyhow!("Nothing answers at {the_base}, where the base should run ({why})"),
                })?
                .ok_or_else(|| anyhow!("The service at {the_base} gave no description of its API"))
        }) {
            Ok((_, base)) => against = Some((the_base.clone(), Some(base))),
            Err(error) => contract_note = Some(format!("{error:#}")),
        }
    } else if let Source::File(path) = &source {
        let base = task.branch.as_ref().and_then(|_| gitops::resolve_base(root, task.base_branch.as_deref()));
        match base.as_deref().and_then(|base| gitops::fork_point(root, base).map(|start| (base, start))) {
            Some((base, start)) => match gitops::bytes_at(root, &start, path) {
                Ok(Some(bytes)) => match spec::read(&bytes) {
                    Ok(before) => against = Some((base.to_string(), Some(before))),
                    Err(_) => {
                        contract_note = Some(format!(
                            "{path} as it is in {base} could not be read, so there is nothing to compare with."
                        ))
                    }
                },
                // The file is the task's own: all of it is new.
                Ok(None) => against = Some((base.to_string(), None)),
                Err(error) => contract_note = Some(format!("{error:#}")),
            },
            None => contract_note = Some("This task has no base branch to compare the description with.".into()),
        }
    } else {
        // The service describes itself only in its code. With no base that runs, the description of
        // the base is the one a command of the project printed in the copy of the base, if it did.
        let start = crate::infra::start_of(manager, task_id, root)?;
        let printed = start.as_deref().and_then(|start| described::kept(manager.data_dir(), task_id, start));
        match (printed, start) {
            (Some((base, _)), Some(start)) => {
                // The command itself may be a long line: it is said where the button is, not in every heading.
                let short: String = start.chars().take(7).collect();
                against = Some((format!("the base at {short}, as a command of the project prints it"), Some(base)));
                described_base = true;
            }
            _ => {
                contract_note = Some(
                    "To see what this task changes in the contract, give the address of a service that runs the base \
                     branch (the project's own folder on another port, or a staging server), or press \"Describe the \
                     base\": a command of the project prints the description in a copy of the base, with no service started."
                        .into(),
                )
            }
        }
    }

    let mut operations = spec::operations(&branch);
    let contract = against.map(|(name, base)| {
        let empty = json!({ "paths": {} });
        let changes = contract::compare(base.as_ref().unwrap_or(&empty), &branch);
        for operation in &mut operations {
            let mine: Vec<_> = changes.iter().filter(|change| change.operation == operation.id).collect();
            operation.change = match mine.as_slice() {
                [] => None,
                [only] if only.text == "It is new" => Some("new"),
                _ => Some("changed"),
            };
        }
        json!({ "against": name, "changes": changes })
    });
    // What the task touched comes first; the rest keeps its order.
    operations.sort_by_key(|operation| operation.change.is_none());
    let (title, version) = spec::title(&branch);
    Ok(json!({
        "address": address,
        "source": source.shown(),
        "title": title,
        "version": version,
        "prefix": spec::prefix(&branch),
        "operations": operations,
        "note": if address.is_none() { Some("No service of this task is running. Start one in Run, or give its address, to send requests.".to_string()) } else { None },
        "contract": contract,
        "contractNote": contract_note,
        "describedBase": described_base,
        // Whether the base can be described by a command: the service describes itself in its code alone.
        "canDescribe": matches!(source, Source::Service(_)),
        "settings": settings,
        "sets": sets,
        "compareWith": compare_with,
        "tracesTo": traces_to,
        "profileTo": profile_to,
        "samplerFolder": sampler
    }))
}

const NO_DESCRIBE: &str = "Name the command that prints the description of the API first, under Set up.";
const NO_BASE: &str = "This task has no base branch, so there is no base to describe.";

/// The run of the command that prints the description of the API, in the copy of the base.
fn describe(
    manager: &Manager,
    terminals: &std::sync::Arc<crate::terminals::Terminals>,
    method: &str,
    params: &Value,
) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let (place, project_id) = crate::runner::place_of(manager, task_id)?;
    let root = place.root.as_path();
    let data = manager.data_dir();
    match method {
        "api.describe" => {
            let start = crate::infra::start_of(manager, task_id, root)?.ok_or_else(|| anyhow!(NO_BASE))?;
            if terminals.find(task_id, described::PURPOSE).is_some() {
                bail!("The base is being described already. Stop it first, or wait for it to end.");
            }
            let copy = crate::perf::copy_base(root, data, task_id, &start)?;
            // The command the project named, or the one its framework has, as the base itself has it.
            let own = manager.store().setting(&project_key(&project_id, "describe")).ok().flatten().unwrap_or_default();
            let command = Some(own.trim().to_string())
                .filter(|own| !own.is_empty())
                .or_else(|| described::found(&copy))
                .ok_or_else(|| anyhow!(NO_DESCRIBE))?;
            // The copy is given its packages the way the Perf view gives them.
            let run = match crate::perf::packages_for_base(root, &copy, "") {
                "installs" => format!("{} && {command}", crate::runner::install_command(&copy)),
                _ => command.clone(),
            };
            described::forget(data, task_id);
            let line = described::line(&run, data, task_id);
            let info = terminals.run(task_id, &copy, &line, described::PURPOSE, &place.env)?;
            described::started(data, task_id, &start, &command)?;
            Ok(json!({ "termId": info.term_id, "command": command }))
        }
        "api.described" => {
            let mut state = crate::jobs::run_state(terminals, task_id, described::PURPOSE, &place.secrets);
            if state["running"] == false
                && let Some(exit) = state["exit"].as_u64()
            {
                state["problem"] = json!(described::ended(data, task_id, exit));
            }
            Ok(state)
        }
        _ => {
            if let Some(info) = terminals.find(task_id, described::PURPOSE) {
                terminals.stop(info.term_id)?;
            }
            Ok(json!({}))
        }
    }
}

/// Keeps what the user chose: the address for the task, the rest for its project. An empty text forgets.
fn set(manager: &Manager, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let task = manager.store().task(task_id)?;
    let given = |name: &str| params.get(name).and_then(Value::as_str).map(str::trim);
    if let Some(address) = given("address") {
        if !address.is_empty() {
            Target::parse(address)?;
        }
        manager.store().set_setting(&address_key(task_id), (!address.is_empty()).then_some(address))?;
    }
    if let Some(place) = given("spec") {
        if !place.is_empty() && !place.starts_with('/') && inside(place).is_none() {
            bail!("\"{place}\" is neither a path on the service (those start with /) nor a file of the project");
        }
        manager.store().set_setting(&project_key(&task.project_id, "spec"), (!place.is_empty()).then_some(place))?;
    }
    if let Some(base) = given("base") {
        if !base.is_empty() {
            base_address(base)?;
        }
        manager.store().set_setting(&project_key(&task.project_id, "base"), (!base.is_empty()).then_some(base))?;
    }
    if let Some(command) = given("describe") {
        if command.len() > 2000 || command.contains('\n') {
            bail!("A command is one line");
        }
        let key = project_key(&task.project_id, "describe");
        manager.store().set_setting(&key, (!command.is_empty()).then_some(command))?;
    }
    if params.get("headers").is_some() {
        let headers = headers_param(params)?;
        let text = serde_json::to_string(&headers)?;
        manager
            .store()
            .set_setting(&project_key(&task.project_id, "headers"), (!headers.is_empty()).then_some(text.as_str()))?;
    }
    Ok(json!({}))
}

/// Whether bytes are text a person can read, by what the service says they are and by what they are.
fn readable(kind: &str, bytes: &[u8]) -> bool {
    let kind = kind.to_ascii_lowercase();
    let texty = ["text/", "json", "xml", "yaml", "javascript", "x-www-form-urlencoded", "html", "csv"];
    let said_text = texty.iter().any(|word| kind.contains(word));
    (said_text || kind.is_empty() || !bytes.contains(&0)) && std::str::from_utf8(bytes).is_ok()
}

/// A method as a request can be sent with it.
fn request_method(given: &str) -> Result<String> {
    let method = given.trim().to_ascii_uppercase();
    if !SEND_METHODS.contains(&method.as_str()) {
        bail!("{method} is not a method a request can be sent with here");
    }
    Ok(method)
}

/// A path as a request can go to it.
fn request_path(path: &str) -> Result<()> {
    if !path.starts_with('/') || path.len() > 8192 || path.chars().any(|sign| sign.is_control() || sign == ' ') {
        bail!("The path of a request starts with / and has no spaces in it. Write a space as %20.");
    }
    Ok(())
}

/// What sends requests: with this much patience for each, and with no redirect followed.
/// One of these keeps its connection, so requests sent one after another do not each open their own.
fn sender(patience: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(patience))
        .http_status_as_error(false)
        // A redirect is an answer to look at, not one to follow.
        .max_redirects(0)
        .max_redirects_will_error(false)
        .build()
        .into()
}

/// What a request came back with.
struct Got {
    status: u16,
    reason: &'static str,
    headers: Vec<(String, String)>,
    /// The body, up to what was asked for.
    bytes: Vec<u8>,
    /// There was more of it than was read.
    cut: bool,
    took: Duration,
    /// What an answer of gRPC says of itself: `status` and `reason` are then the status of gRPC,
    /// and the bytes are its messages written as JSON.
    grpc: Option<grpc::Said>,
}

/// Why a request got no answer.
enum Failed {
    /// Nothing came in the time given.
    Late,
    /// Nothing listens at the address.
    Silent,
    Other(String),
}

impl Failed {
    /// The failure in words, for a service at `authority` asked with this much patience.
    fn worded(&self, authority: &str, patience: Duration) -> String {
        match self {
            Failed::Late => format!("No answer came in {} seconds", patience.as_secs()),
            Failed::Silent => {
                format!("Nothing answers at {authority}. Start the service in Run, or give another address.")
            }
            Failed::Other(why) => why.clone(),
        }
    }
}

/// Sends one request and reads at most `most` bytes of the answer. The time is from the first
/// byte sent to the last byte read.
fn call(
    agent: &ureq::Agent,
    method: &str,
    url: &str,
    headers: &[(String, String)],
    body: &str,
    most: u64,
) -> Result<Got, Failed> {
    let mut request = ureq::http::Request::builder().method(method).uri(url);
    for (name, value) in headers {
        request = request.header(name, value);
    }
    let unmade = |error: ureq::http::Error| Failed::Other(format!("The request could not be made: {error}"));
    let started = Instant::now();
    let sent = match body.is_empty() {
        true => agent.run(request.body(()).map_err(unmade)?),
        false => agent.run(request.body(body.as_bytes()).map_err(unmade)?),
    };
    let mut response = match sent {
        Ok(response) => response,
        Err(ureq::Error::Timeout(_)) => return Err(Failed::Late),
        Err(ureq::Error::Io(_) | ureq::Error::ConnectionFailed) => return Err(Failed::Silent),
        Err(error) => return Err(Failed::Other(format!("The request could not be sent: {error}"))),
    };
    let mut bytes = Vec::new();
    let read = response.body_mut().as_reader().take(most + 1).read_to_end(&mut bytes);
    let took = started.elapsed();
    if let Err(error) = read {
        return Err(Failed::Other(format!("The answer broke off while it was read: {error}")));
    }
    let cut = bytes.len() as u64 > most;
    bytes.truncate(most as usize);
    let headers = response
        .headers()
        .iter()
        .map(|(name, value)| (name.as_str().to_string(), String::from_utf8_lossy(value.as_bytes()).into_owned()))
        .collect();
    Ok(Got {
        status: response.status().as_u16(),
        reason: response.status().canonical_reason().unwrap_or_default(),
        headers,
        bytes,
        cut,
        took,
        grpc: None,
    })
}

/// A time in milliseconds with one sign after the point: a service on this computer answers in a few.
fn millis(took: Duration) -> f64 {
    (took.as_secs_f64() * 10_000.0).round() / 10.0
}

/// The headers a request of a project goes with: the ones kept for the project first, so the
/// ones of the request itself can say otherwise.
fn with_kept(manager: &Manager, project_id: &str, own: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut headers = kept_headers(manager, project_id);
    for (name, value) in own {
        headers.retain(|(known, _)| !known.eq_ignore_ascii_case(&name));
        headers.push((name, value));
    }
    headers
}

/// Sends one request to the task's service and gives the answer with the time it took.
/// With `times`, it is sent that many times one after another: the answer is the last one, and
/// `runs` has the time of each, to see how much the time moves by itself.
///
/// With `base`, the same request goes to the service that runs the base instead: what it takes
/// there, and which of its code the time goes to, is then set against the task's.
fn send(manager: &Manager, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let task = manager.store().task(task_id)?;
    let address = text(params, "address")?;
    let to_the_base = params.get("base").and_then(Value::as_bool).unwrap_or(false);
    let target = match to_the_base {
        false => Target::parse(address)?,
        true => {
            let kept = base_kept(manager, task_id, &task.project_id);
            let base = measure::base_here(&kept)?;
            if Target::parse(address).is_ok_and(|task| task.port == base.port) {
                bail!(
                    "The base and the task are one service, at port {}: there is nothing to compare. Start the base branch on another port.",
                    base.port
                );
            }
            // The sampler is there for a base the user starts by hand to have on its path.
            let _ = crate::runner::trace::sampler_folder(manager.data_dir());
            base
        }
    };
    // A request of GraphQL is a document and its variables: it goes by POST, as JSON.
    let asked = params.get("graphql").filter(|asked| !asked.is_null());
    // A request of gRPC is a message written as JSON: it goes by POST over HTTP/2, as protobuf,
    // to the path of its method.
    let as_grpc = params.get("grpc").and_then(Value::as_bool).unwrap_or(false);
    let method = match asked {
        Some(_) => "POST".to_string(),
        None if as_grpc => "POST".to_string(),
        None => request_method(text(params, "method")?)?,
    };
    let path = text(params, "path")?;
    request_path(path)?;
    let made = asked.map(graphql::envelope).transpose()?;
    let body = made.as_deref().unwrap_or_else(|| params.get("body").and_then(Value::as_str).unwrap_or_default());
    let times = params.get("times").and_then(Value::as_u64).unwrap_or(1);
    if !(1..=MOST_TIMES).contains(&times) {
        bail!("A request is sent between 1 and {MOST_TIMES} times");
    }

    let mut headers = with_kept(manager, &task.project_id, headers_param(params)?);
    if asked.is_some() && !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("content-type")) {
        headers.push(("Content-Type".into(), "application/json".into()));
    }
    let url = format!("{}{path}", target.origin());
    // Where the task's service is, for a check that sends by itself: not where the base is.
    if !to_the_base {
        let _ = manager.store().set_setting(&went_key(task_id), Some(&target.authority()));
    }
    let agent = sender(SEND_PATIENCE);
    // The service is asked what the method takes once, however many times the request goes.
    let mut ready = match as_grpc {
        true => Some(grpc::ready(&target.origin(), &target.authority(), path, body, &headers)?),
        false => None,
    };
    let mut runs: Vec<f64> = Vec::new();
    let mut statuses: Vec<u16> = Vec::new();
    let mut last: Option<Got> = None;
    // When the first sending went out and the last one, by the clock of this computer: a sampler
    // in the service goes by the same clock, and what it saw from the first sending to the last
    // answer is the profile. Many sendings give it many looks, and with them surer shares.
    let (mut first_sent_at, mut last_sent_at) = (0u64, 0u64);
    // The last sending says which trace it is: a service that runs with instrumentation then
    // sends what it did for it (see `traces`). One that does not takes the header for nothing.
    let mut trace: Option<String> = None;
    let traced = !headers.iter().any(|(name, _)| name.eq_ignore_ascii_case("traceparent"));
    for turn in 1..=times {
        if turn == times && traced {
            let (id, header) = traces::begin(task_id);
            headers.push(("traceparent".into(), header));
            trace = Some(id);
        }
        last_sent_at = micros_now();
        if turn == 1 {
            first_sent_at = last_sent_at;
        }
        let sent = match ready.as_mut() {
            Some(ready) => ready.call(&headers),
            None => call(&agent, &method, &url, &headers, body, MAX_ANSWER),
        };
        match sent {
            Ok(got) => {
                runs.push(millis(got.took));
                if !statuses.contains(&got.status) {
                    statuses.push(got.status);
                }
                last = Some(got);
            }
            Err(failed) => {
                let why = failed.worded(&target.authority(), SEND_PATIENCE);
                match times {
                    1 => bail!("{why}"),
                    _ => bail!("Request {turn} of {times}: {why}"),
                }
            }
        }
    }
    let got = last.expect("a request is sent at least once");
    // What the answer holds, for the trace of the request: the rows the service read for it are
    // set against it. Only an answer that was read whole, and reads as JSON, is counted.
    if let Some(trace) = trace.as_deref().filter(|_| !got.cut)
        && let Ok(answer) = serde_json::from_slice::<Value>(&got.bytes)
    {
        traces::answered(task_id, trace, breakdown::things(&answer));
    }
    let kind =
        got.headers.iter().find(|(name, _)| name == "content-type").map(|(_, value)| value.clone()).unwrap_or_default();
    // A text cut in the middle of a sign is still text up to there.
    let whole = match std::str::from_utf8(&got.bytes) {
        Err(error) if got.cut => &got.bytes[..error.valid_up_to()],
        _ => &got.bytes[..],
    };
    let said = got.grpc.as_ref();
    let is_text = said.is_some() || readable(&kind, whole);
    // An answer of GraphQL that failed says so in its body, under a status that says all is well.
    let errors = asked
        .filter(|_| !got.cut)
        .and_then(|_| serde_json::from_slice::<Value>(&got.bytes).ok())
        .map(|answer| graphql::errors(&answer))
        .filter(|said| !said.is_empty());
    Ok(json!({
        "status": got.status,
        "reason": got.reason,
        "headers": got.headers,
        "body": if is_text { String::from_utf8_lossy(whole).into_owned() } else { String::new() },
        "kind": if !is_text { "binary" } else if said.is_some() || kind.contains("json") { "json" } else { "text" },
        // Of an answer of gRPC, the size is that of its messages as they came, and not as they are shown.
        "size": said.map_or(got.bytes.len(), |said| said.size),
        "cut": got.cut,
        "took": got.took.as_millis() as u64,
        // The time of each sending, and every status that came: only when it was sent more than once.
        "runs": if times > 1 { json!(runs) } else { Value::Null },
        // The middle time and the 95th percentile of those times.
        "timing": if times > 1 { json!(timing::of(&runs)) } else { Value::Null },
        "statuses": if times > 1 { json!(statuses) } else { Value::Null },
        "trace": trace,
        "errors": errors,
        "grpc": said.map(grpc::Said::shown),
        // In microseconds since 1970: a number of that size is whole in every language.
        "at": { "from": first_sent_at, "to": last_sent_at + got.took.as_micros() as u64 },
        "sent": { "method": method, "url": url }
    }))
}

fn micros_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_micros() as u64)
}

/// How long the samples of a request are waited for: a sampler posts every quarter of a second.
const PROFILE_PATIENCE: Duration = Duration::from_millis(1500);
const PROFILE_PATIENCE_UNHEARD: Duration = Duration::from_millis(400);

/// Which of the project's functions a request spent its time in, by when it was sent. `profile`
/// is `null` when no sampler of the task covers that time.
fn profile_of(manager: &Manager, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    manager.store().task(task_id)?;
    let micros =
        |name: &str| params.get(name).and_then(Value::as_u64).ok_or_else(|| anyhow!("Missing parameter: {name}"));
    let (from, to) = (micros("from")?, micros("to")?);
    if to <= from || to - from > 10 * 60 * 1_000_000 {
        bail!("A profile is of one request: from when it was sent to when it was answered");
    }
    let heard = profile::heard(task_id, HEARD_LATELY);
    let patience = if heard { PROFILE_PATIENCE } else { PROFILE_PATIENCE_UNHEARD };
    let found = profile::wait(task_id, from * 1000, to * 1000, patience);
    Ok(json!({ "profile": found, "heard": heard || profile::heard(task_id, HEARD_LATELY) }))
}

/// How long the trace of a request is waited for: a service sends its spans in batches, a
/// moment after it answers. One that was never heard from most likely sends none.
const TRACE_PATIENCE: Duration = Duration::from_secs(7);
const TRACE_PATIENCE_UNHEARD: Duration = Duration::from_millis(1500);
/// A service heard from this lately is taken to be instrumented still.
const HEARD_LATELY: Duration = Duration::from_secs(15 * 60);

/// Where the time of a request went, once the service has said. `breakdown` is `null` when it
/// did not say in time; `heard` then tells a service that sends traces from one that does not.
fn trace(manager: &Manager, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    manager.store().task(task_id)?;
    let id = text(params, "trace")?;
    let heard = traces::heard(task_id, HEARD_LATELY);
    let found = traces::wait(task_id, id, if heard { TRACE_PATIENCE } else { TRACE_PATIENCE_UNHEARD });
    Ok(json!({
        "breakdown": found,
        "heard": heard || traces::heard(task_id, HEARD_LATELY),
        "tracesTo": manager.own_address().map(|base| traces::address(&base, task_id))
    }))
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

/// The commands of the API view.
///
/// - `api.get { taskId, guess? }` gives the address, the operations and what the task changed.
///   `guess` is the addresses of the services that run, to ask when the user gave none.
/// - `api.set { taskId, address?, spec?, base?, headers? }` keeps a choice.
/// - `api.send { taskId, address, method, path, headers?, body?, times?, base?, graphql?, grpc? }` gives
///   the answer of the service; with `times`, the last of that many, and the time of each. With `base`,
///   the request goes to the service that runs the base. With `graphql { query, variables? }`, the
///   request is one of GraphQL: it goes by `POST` with the two as its body, and `errors` in the
///   answer has what the service said went wrong, whatever the status. With `grpc: true`, the
///   request is one of gRPC: `path` is the method, `/shop.Orders/ListOrders`, `body` is the message
///   it takes written as JSON, and the headers go as metadata. `status` and `reason` in the answer
///   are then the status of gRPC, `5` and `NOT_FOUND`, `body` is the message that came back as
///   JSON (the messages of a stream as a list), and `grpc` has what the service said of a status
///   that is not `OK`, and whether a stream was left before its end.
/// - `api.keepSet { taskId, name, was?, requests, ignore? }` keeps requests together under a name,
///   for the project. `was` is the name the set had, when it is given another.
/// - `api.dropSet { taskId, name }` forgets a set.
/// - `api.run { taskId, address, name, rounds?, base?, changing? }` sends the requests of a set, in
///   rounds; with `base`, to the service that runs the base as well, and compares the two.
///   `api.progress` is broadcast while it goes.
/// - `api.differ { base: { status, body, cut? }, task: { status, body, cut? }, ignore? }` compares
///   two answers to one request, the base's and the task's, as a set's run compares them: field by
///   field for JSON, by the first line that parts for text.
/// - `api.stop { taskId }` ends a run that is going after the request it is at.
/// - `api.trace { taskId, trace }` gives where the time of a request went, by the trace
///   `api.send` named, once the service has sent it.
/// - `api.profile { taskId, from, to }` gives which functions of the project the time `from..to`
///   was spent in (`api.send` says when its request went), once the service's sampler has posted it.
///
/// - `api.describe { taskId }` runs the command that prints the description of the API in the copy
///   of the base, in a terminal of the task. `api.described { taskId }` says whether it still
///   runs, how it ended, what it complained about, and in `problem` why what it printed is no
///   description, when it is none. `api.describeStop { taskId }` stops it.
///
/// They wait for a service, so they run off the event loop.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = state.manager.clone();
    if matches!(method, "api.describe" | "api.described" | "api.describeStop") {
        let (terminals, method, params) = (state.terminals.clone(), method.to_string(), params.clone());
        return tokio::task::spawn_blocking(move || describe(&manager, &terminals, &method, &params)).await?;
    }
    // The port containers come in at, where they have a door of their own: what a service in a
    // container that is started by hand is to be given goes by it.
    let door = state.runner.door_known();
    let with_door = move |answer: Result<Value>| {
        answer.map(|mut answer| {
            answer["door"] = json!(door);
            answer
        })
    };
    let (method, params, terminals) = (method.to_string(), params.clone(), state.terminals.clone());
    tokio::task::spawn_blocking(move || match method.as_str() {
        "api.get" => {
            // A run that ended while nobody watched it is read now: what it printed is the base to compare with.
            let task_id = params.get("taskId").and_then(Value::as_str).unwrap_or_default();
            if described::pending(manager.data_dir(), task_id) {
                let _ = describe(&manager, &terminals, "api.described", &params);
            }
            with_door(get(&manager, &params))
        }
        "api.set" => set(&manager, &params),
        "api.send" => send(&manager, &params),
        "api.keepSet" => sets::keep(&manager, &params),
        "api.dropSet" => sets::drop(&manager, &params),
        "api.run" => measure::run(&manager, &params),
        "api.differ" => measure::differ(&params),
        "api.stop" => measure::stop(&params),
        "api.trace" => with_door(trace(&manager, &params)),
        "api.profile" => profile_of(&manager, &params),
        other => bail!("Unknown method: {other}"),
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_service_that_is_slow_with_its_description_is_not_said_to_need_starting() {
        let words = slow_words("localhost:8000");
        assert!(
            words
                .starts_with("The service at localhost:8000 is there, and did not give its description in 20 seconds.")
        );
        assert!(!words.contains("Start the service"), "{words}");
        // The patience covers a large service that writes its description when first asked.
        assert!(SPEC_PATIENCE >= Duration::from_secs(15));
    }

    #[test]
    fn a_path_of_a_file_never_leads_out_of_the_folder() {
        assert_eq!(inside("docs/openapi.yaml").as_deref(), Some("docs/openapi.yaml"));
        assert_eq!(inside("./api/spec.json").as_deref(), Some("api/spec.json"));
        assert_eq!(inside("../secrets.json"), None);
        assert_eq!(inside("docs/../../x.json"), None);
        assert_eq!(inside("/etc/passwd"), None);
    }

    #[test]
    fn the_address_of_the_base_may_be_anywhere_and_may_name_the_description() {
        assert_eq!(base_address("localhost:8001").unwrap(), ("http://localhost:8001".into(), None));
        assert_eq!(
            base_address("https://staging.example.com/api/openapi.json").unwrap(),
            ("https://staging.example.com".into(), Some("/api/openapi.json".into()))
        );
        assert!(base_address("ftp://example.com").is_err());
        assert!(base_address("two words").is_err());
    }

    #[test]
    fn a_header_is_a_plain_name_and_one_line() {
        assert_eq!(header(" Authorization ", " Bearer abc ").unwrap(), ("Authorization".into(), "Bearer abc".into()));
        assert!(header("X Bad", "1").is_err());
        assert!(header("X-Fine", "two\nlines").is_err());
    }

    #[test]
    fn bytes_are_text_when_they_read_as_text() {
        assert!(readable("application/json", b"{\"a\":1}"));
        assert!(readable("", b"plain"));
        assert!(!readable("application/octet-stream", &[0, 159, 146, 150]));
        assert!(!readable("image/png", &[0x89, b'P', b'N', b'G', 0]));
    }
}
