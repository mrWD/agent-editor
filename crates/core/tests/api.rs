//! The API of a task's service: its description, a request to try, what the task changed in the
//! contract, and how a set of requests goes against the base.
//!
//! "The service" is a small server of the test's own. It describes itself at
//! `/openapi.json` the way FastAPI does, and answers a few requests.

mod common;

use ae_core::server::{AppState, dispatch};
use axum::Router;
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use common::*;
use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

/// The description of the shop's API. `with_gift` is how the task's branch has it: a field more
/// is needed to place an order, an order no longer says its total, and there is a new operation.
fn description(with_gift: bool) -> Value {
    let mut order = json!({
        "type": "object", "required": ["id", "total"],
        "properties": { "id": { "type": "integer" }, "total": { "type": "number" } }
    });
    let mut placing = json!({
        "type": "object", "required": ["sku"],
        "properties": { "sku": { "type": "string", "example": "tea-1" } }
    });
    let mut paths = json!({
        "/health": { "get": { "summary": "Whether it is up", "responses": { "200": {} } } },
        "/orders": { "post": {
            "summary": "Place an order",
            "requestBody": { "required": true, "content": { "application/json": { "schema": placing.clone() } } },
            "responses": { "201": { "content": { "application/json": { "schema": order.clone() } } } }
        } }
    });
    if with_gift {
        order["required"] = json!(["id"]);
        order["properties"].as_object_mut().unwrap().remove("total");
        placing["required"] = json!(["sku", "count"]);
        placing["properties"]["count"] = json!({ "type": "integer", "minimum": 1 });
        paths["/orders"]["post"]["requestBody"]["content"]["application/json"]["schema"] = placing;
        paths["/orders"]["post"]["responses"]["201"]["content"]["application/json"]["schema"] = order;
        paths["/gifts"] = json!({ "get": { "summary": "What can be given", "responses": { "200": {} } } });
    }
    json!({ "openapi": "3.1.0", "info": { "title": "Shop", "version": "0.3" }, "paths": paths })
}

/// Starts the stand-in and gives its address, without the scheme.
async fn service(with_gift: bool) -> String {
    let app = Router::new()
        .route("/openapi.json", get(move || async move { axum::Json(description(with_gift)) }))
        .route("/health", get(|| async { axum::Json(json!({ "up": true })) }))
        .route(
            "/orders",
            post(|headers: HeaderMap, body: String| async move {
                if headers.get("authorization").and_then(|value| value.to_str().ok()) != Some("Bearer shop-key") {
                    return (StatusCode::UNAUTHORIZED, axum::Json(json!({ "detail": "Not signed in" })));
                }
                let asked: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
                (StatusCode::CREATED, axum::Json(json!({ "id": 7, "sku": asked["sku"], "trace": headers.get("x-trace").and_then(|v| v.to_str().ok()) })))
            }),
        )
        .route("/moved", get(|| async { (StatusCode::FOUND, [("location", "/health")]) }))
        .route("/logo", get(|| async { ([("content-type", "image/png")], vec![0x89u8, b'P', b'N', b'G', 0, 1, 2]) }));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

async fn idle_task(state: &AppState, project_id: &str) -> String {
    let mut events = state.manager.subscribe();
    let task = state.manager.create(project_id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    task.row.id
}

async fn state_with_task(sandbox: &Sandbox) -> (AppState, String) {
    let state = AppState::new(sandbox.manager());
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &project.id).await;
    (state, task_id)
}

fn ids(found: &Value) -> Vec<&str> {
    found["operations"].as_array().unwrap().iter().map(|one| one["id"].as_str().unwrap()).collect()
}

/// A large service writes its description when it is first asked, and takes seconds over it.
/// Seen on a real one: asked once, the editor gave up after five seconds and said "Nothing
/// answers", of a service that was running.
#[tokio::test]
async fn a_service_that_takes_its_time_over_its_description_is_waited_for() {
    let sandbox = Sandbox::new("api-slow-description");
    let (state, task_id) = state_with_task(&sandbox).await;
    let app = Router::new().route(
        "/openapi.json",
        get(|| async {
            tokio::time::sleep(std::time::Duration::from_millis(6500)).await;
            axum::Json(description(false))
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [address] })).await.unwrap();
    assert_eq!(found["note"], Value::Null, "{}", found["note"]);
    assert_eq!(found["title"], "Shop");
    assert_eq!(found["address"], address.as_str());
}

#[tokio::test]
async fn the_running_service_of_a_task_is_asked_for_its_description() {
    let sandbox = Sandbox::new("api-service");
    let (state, task_id) = state_with_task(&sandbox).await;

    // Nothing runs and no file describes it: that is said, and nothing is made up.
    let nothing = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(nothing["operations"], json!([]));
    assert_eq!(
        nothing["note"],
        "No description of the API was found among the files, and no service of this task is running to ask."
    );

    // Of the services that run, the one that describes itself is the one requests go to.
    let address = service(false).await;
    let silent = "127.0.0.1:9";
    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [silent, address] })).await.unwrap();
    assert_eq!(found["address"], address);
    assert_eq!(found["source"], json!({ "kind": "service", "where": "/openapi.json" }));
    assert_eq!((found["title"].as_str(), found["version"].as_str()), (Some("Shop"), Some("0.3")));
    assert_eq!(ids(&found), ["GET /health", "POST /orders"]);
    let placing = &found["operations"][1];
    assert_eq!(placing["body"]["kind"], "application/json");
    assert_eq!(
        serde_json::from_str::<Value>(placing["body"]["example"].as_str().unwrap()).unwrap(),
        json!({ "sku": "tea-1" })
    );
    assert_eq!(found["contract"], Value::Null);
    assert!(found["contractNote"].as_str().unwrap().starts_with("To see what this task changes in the contract"));

    // An address the user gives is kept for the task, and only one on this computer is taken.
    let far = asked(&state, "api.set", json!({ "taskId": task_id, "address": "example.com:80" })).await;
    assert!(far.unwrap_err().to_string().contains("this computer"), "requests never leave this computer");
    asked(&state, "api.set", json!({ "taskId": task_id, "address": silent })).await.unwrap();
    let unreachable = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [address] })).await.unwrap();
    assert_eq!(unreachable["address"], silent, "what the user gave is not guessed over");
    assert_eq!(
        unreachable["note"],
        "Nothing answers at 127.0.0.1:9. Start the service in Run, or give another address."
    );
    asked(&state, "api.set", json!({ "taskId": task_id, "address": "" })).await.unwrap();
    let again = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [address] })).await.unwrap();
    assert_eq!(again["address"], address);
}

#[tokio::test]
async fn a_request_is_sent_to_the_service_and_the_answer_comes_back_whole() {
    let sandbox = Sandbox::new("api-send");
    let (state, task_id) = state_with_task(&sandbox).await;
    let address = service(false).await;
    let send = |method: &str, path: &str, extra: Value| {
        let mut params = json!({ "taskId": task_id, "address": address, "method": method, "path": path });
        params.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
        params
    };

    let up = asked(&state, "api.send", send("get", "/health", json!({}))).await.unwrap();
    assert_eq!(
        (up["status"].as_u64(), up["reason"].as_str(), up["kind"].as_str()),
        (Some(200), Some("OK"), Some("json"))
    );
    assert_eq!(serde_json::from_str::<Value>(up["body"].as_str().unwrap()).unwrap(), json!({ "up": true }));
    assert_eq!(up["sent"]["url"], format!("http://{address}/health"));
    assert!(up["took"].is_u64() && up["size"].as_u64() == Some(11));

    // An answer that says "no" is an answer, not a failure.
    let body = json!({ "body": "{\"sku\":\"tea-1\"}", "headers": [["Content-Type", "application/json"]] });
    let refused = asked(&state, "api.send", send("POST", "/orders", body.clone())).await.unwrap();
    assert_eq!(refused["status"], 401);
    assert_eq!(serde_json::from_str::<Value>(refused["body"].as_str().unwrap()).unwrap()["detail"], "Not signed in");

    // The headers kept for the project go with every request; one of the request's own says otherwise.
    asked(
        &state,
        "api.set",
        json!({ "taskId": task_id, "headers": [["Authorization", "Bearer shop-key"], ["X-Trace", "kept"], ["", ""]] }),
    )
    .await
    .unwrap();
    let kept = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(kept["settings"]["headers"], json!([["Authorization", "Bearer shop-key"], ["X-Trace", "kept"]]));
    let mut with_trace = body.clone();
    with_trace["headers"] = json!([["Content-Type", "application/json"], ["x-trace", "mine"]]);
    let placed = asked(&state, "api.send", send("POST", "/orders", with_trace)).await.unwrap();
    assert_eq!(placed["status"], 201);
    let answer: Value = serde_json::from_str(placed["body"].as_str().unwrap()).unwrap();
    assert_eq!(answer, json!({ "id": 7, "sku": "tea-1", "trace": "mine" }));

    // A redirect is shown, not followed; bytes that are not text are not shown as text.
    let moved = asked(&state, "api.send", send("GET", "/moved", json!({}))).await.unwrap();
    assert_eq!(moved["status"], 302);
    assert!(moved["headers"].as_array().unwrap().contains(&json!(["location", "/health"])));
    let logo = asked(&state, "api.send", send("GET", "/logo", json!({}))).await.unwrap();
    assert_eq!(
        (logo["kind"].as_str(), logo["body"].as_str(), logo["size"].as_u64()),
        (Some("binary"), Some(""), Some(7))
    );

    // What cannot be sent is said before anything is sent.
    for (method, path, address, words) in [
        ("GET", "health", address.as_str(), "starts with /"),
        ("GET", "/a b", address.as_str(), "starts with /"),
        ("TRACE", "/health", address.as_str(), "not a method"),
        ("GET", "/health", "example.com", "this computer"),
        ("GET", "/health", "127.0.0.1:9", "Nothing answers at 127.0.0.1:9"),
    ] {
        let params = json!({ "taskId": task_id, "address": address, "method": method, "path": path });
        let error = asked(&state, "api.send", params).await.unwrap_err().to_string();
        assert!(error.contains(words), "{method} {path} at {address}: {error}");
    }
}

#[tokio::test]
async fn the_contract_is_compared_with_a_service_that_runs_the_base() {
    let sandbox = Sandbox::new("api-base-service");
    let (state, task_id) = state_with_task(&sandbox).await;
    let (base, branch) = (service(false).await, service(true).await);

    asked(&state, "api.set", json!({ "taskId": task_id, "address": branch, "base": format!("http://{base}/") }))
        .await
        .unwrap();
    let found = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(ids(&found), ["GET /gifts", "POST /orders", "GET /health"], "what the task touched comes first");
    let marks: Vec<_> = found["operations"].as_array().unwrap().iter().map(|one| one["change"].clone()).collect();
    assert_eq!(marks, [json!("new"), json!("changed"), Value::Null]);
    assert_eq!(found["contract"]["against"], format!("http://{base}/"));
    assert_eq!(
        found["contract"]["changes"],
        json!([
            { "operation": "POST /orders", "level": "breaking", "text": "The body now needs `count`",
              "delta": "body · count: — → required",
              "why": "A client written against the base does not send it, so its requests no longer meet the contract." },
            { "operation": "POST /orders", "level": "breaking", "text": "The 201 answer no longer has `total`",
              "delta": "201 · total: number → —", "why": "A client that reads it finds nothing there now." },
            { "operation": "GET /gifts", "level": "safe", "text": "It is new",
              "why": "Only more is offered: a client written against the base works as before." }
        ])
    );

    // A base that does not answer leaves the list as it is and says why there is nothing to compare.
    asked(&state, "api.set", json!({ "taskId": task_id, "base": "127.0.0.1:9" })).await.unwrap();
    let alone = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(alone["contract"], Value::Null);
    assert!(
        alone["contractNote"]
            .as_str()
            .unwrap()
            .starts_with("Nothing answers at 127.0.0.1:9, where the base should run")
    );
    assert_eq!(ids(&alone), ["GET /gifts", "GET /health", "POST /orders"]);
    assert!(asked(&state, "api.set", json!({ "taskId": task_id, "base": "not an address" })).await.is_err());
}

#[tokio::test]
async fn a_description_kept_as_a_file_is_compared_with_the_file_where_the_branch_started() {
    let sandbox = Sandbox::new("api-file");
    let project = git_project(&sandbox);
    std::fs::create_dir_all(project.join("docs")).unwrap();
    std::fs::write(project.join("docs/openapi.json"), description(false).to_string()).unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "Describe the API"]);
    let (state, task_id) = state_with_task(&sandbox).await;
    let folder = state.manager.cwd(&task_id).unwrap();
    assert_ne!(folder, project, "the task works in a folder of its own");

    // Untouched, the file differs from its base in nothing.
    let same = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(same["source"], json!({ "kind": "file", "where": "docs/openapi.json" }));
    assert_eq!(same["contract"], json!({ "against": "main", "changes": [] }));
    assert_eq!(same["address"], Value::Null);
    assert!(same["note"].as_str().unwrap().starts_with("No service of this task is running"));

    // The task rewrites it, in YAML's place or not: what it changed is said without committing anything.
    std::fs::write(folder.join("docs/openapi.json"), description(true).to_string()).unwrap();
    let changed = asked(&state, "api.get", json!({ "taskId": task_id, "guess": ["127.0.0.1:9"] })).await.unwrap();
    assert_eq!(ids(&changed)[..2], ["GET /gifts", "POST /orders"]);
    assert_eq!(changed["contract"]["changes"].as_array().unwrap().len(), 3);
    assert_eq!(changed["address"], "127.0.0.1:9", "requests still have somewhere to go");

    // A file of the task's own, named by hand, is new as a whole; one that leads out of the folder is refused.
    std::fs::write(folder.join("fresh.yaml"), "openapi: 3.0.0\npaths:\n  /ping:\n    get:\n      responses: {}\n")
        .unwrap();
    asked(&state, "api.set", json!({ "taskId": task_id, "spec": "fresh.yaml" })).await.unwrap();
    let fresh = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(fresh["operations"][0]["change"], "new");
    assert!(asked(&state, "api.set", json!({ "taskId": task_id, "spec": "../other.yaml" })).await.is_err());
    // Left to itself, the finder takes a file whose name only starts the usual way, after the usual ones.
    asked(&state, "api.set", json!({ "taskId": task_id, "spec": "" })).await.unwrap();
    std::fs::rename(folder.join("docs/openapi.json"), folder.join("openapi.snapshot.json")).unwrap();
    let snapshot = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(snapshot["source"], json!({ "kind": "file", "where": "openapi.snapshot.json" }));
    asked(&state, "api.set", json!({ "taskId": task_id, "spec": "missing.yaml" })).await.unwrap();
    let missing = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(missing["note"], "There is no file missing.yaml in the task's folder");
}
// ----- a service that speaks GraphQL -----

/// A type as introspection nests it: `Order`, `Order!`, `[Order!]!`.
fn gql_type(written: &str) -> Value {
    if let Some(inner) = written.strip_suffix('!') {
        return json!({ "kind": "NON_NULL", "name": null, "ofType": gql_type(inner) });
    }
    if let Some(inner) = written.strip_prefix('[').and_then(|rest| rest.strip_suffix(']')) {
        return json!({ "kind": "LIST", "name": null, "ofType": gql_type(inner) });
    }
    let kind = match written {
        "Order" | "Buyer" => "OBJECT",
        "NewOrder" => "INPUT_OBJECT",
        "State" => "ENUM",
        _ => "SCALAR",
    };
    json!({ "kind": kind, "name": written, "ofType": null })
}

fn gql_field(name: &str, args: &[(&str, &str)], gives: &str) -> Value {
    let args: Vec<Value> =
        args.iter().map(|(name, kind)| json!({ "name": name, "defaultValue": null, "type": gql_type(kind) })).collect();
    json!({ "name": name, "description": null, "isDeprecated": false, "args": args, "type": gql_type(gives) })
}

/// The schema of the shop, as its introspection gives it. `with_gift` is how the task's branch
/// has it: a count more is needed to place an order, an order no longer says its total, and
/// there is a new query.
fn schema(with_gift: bool) -> Value {
    let mut queries = vec![
        gql_field("orders", &[("state", "State")], "[Order!]!"),
        gql_field("order", &[("id", "ID!")], "Order"),
        gql_field("up", &[], "Boolean!"),
    ];
    let mut order =
        vec![gql_field("id", &[], "ID!"), gql_field("total", &[], "Float!"), gql_field("buyer", &[], "Buyer")];
    let mut placing = vec![json!({ "name": "sku", "defaultValue": null, "type": gql_type("String!") })];
    if with_gift {
        queries.push(gql_field("gifts", &[], "[String!]!"));
        order.remove(1);
        placing.push(json!({ "name": "count", "defaultValue": null, "type": gql_type("Int!") }));
    }
    json!({ "data": { "__schema": {
        "queryType": { "name": "Query" },
        "mutationType": { "name": "Mutation" },
        "types": [
            { "kind": "OBJECT", "name": "Query", "fields": queries },
            { "kind": "OBJECT", "name": "Mutation", "fields": [gql_field("placeOrder", &[("order", "NewOrder!")], "Order!")] },
            { "kind": "OBJECT", "name": "Order", "fields": order },
            { "kind": "OBJECT", "name": "Buyer", "fields": [gql_field("name", &[], "String!")] },
            { "kind": "INPUT_OBJECT", "name": "NewOrder", "inputFields": placing },
            { "kind": "ENUM", "name": "State", "enumValues": [{ "name": "OPEN" }, { "name": "PAID" }] },
            { "kind": "SCALAR", "name": "String" }, { "kind": "SCALAR", "name": "ID" }
        ]
    } } })
}

/// A stand-in that speaks GraphQL at `path`: it gives its schema when asked for it, unless
/// `closed`, and answers two queries and a mutation. It writes down every body it was sent.
async fn graphql_service(path: &'static str, with_gift: bool, closed: bool, got: Arc<Mutex<Vec<Value>>>) -> String {
    let answer = move |headers: HeaderMap, body: String| {
        let got = got.clone();
        async move {
            let sent: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
            let document = sent["query"].as_str().unwrap_or_default().to_string();
            if headers.get("content-type").and_then(|value| value.to_str().ok()) != Some("application/json") {
                return (StatusCode::UNSUPPORTED_MEDIA_TYPE, axum::Json(json!({ "detail": "Send JSON" })));
            }
            if document.contains("__schema") {
                return match closed {
                    true => (
                        StatusCode::BAD_REQUEST,
                        axum::Json(json!({ "errors": [{ "message": "Introspection is not allowed here" }] })),
                    ),
                    false => (StatusCode::OK, axum::Json(schema(with_gift))),
                };
            }
            got.lock().unwrap().push(sent.clone());
            let said = if document.contains("placeOrder") {
                match sent["variables"]["order"]["sku"].as_str() {
                    Some(sku) if !sku.is_empty() => json!({ "data": { "placeOrder": { "id": "8", "sku": sku } } }),
                    // The way GraphQL says "no": all is well by the status, and not by the body.
                    _ => json!({ "data": null, "errors": [{ "message": "A sku is needed", "path": ["placeOrder"] }] }),
                }
            } else if document.contains("orders") {
                json!({ "data": { "orders": [{ "id": "7", "total": if with_gift { 13.0 } else { 12.5 } }] } })
            } else if document.contains("up") {
                json!({ "data": { "up": true } })
            } else {
                json!({ "errors": [{ "message": "Cannot query that" }] })
            };
            (StatusCode::OK, axum::Json(said))
        }
    };
    let app = Router::new().route(path, post(answer));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

fn example(operation: &Value) -> Value {
    serde_json::from_str(operation["body"]["example"].as_str().unwrap()).unwrap()
}

#[tokio::test]
async fn a_service_that_speaks_graphql_is_asked_for_its_schema_and_every_field_is_an_operation() {
    let sandbox = Sandbox::new("api-graphql");
    let (state, task_id) = state_with_task(&sandbox).await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let address = graphql_service("/graphql", false, false, got.clone()).await;

    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [address] })).await.unwrap();
    assert_eq!(found["note"], Value::Null, "{}", found["note"]);
    assert_eq!(found["address"], address);
    assert_eq!(found["source"], json!({ "kind": "graphql", "where": "/graphql" }));
    assert_eq!(ids(&found), ["query orders", "query order", "query up", "mutation placeOrder"]);
    let orders = &found["operations"][0];
    assert_eq!(
        (orders["method"].as_str(), orders["path"].as_str(), orders["graphql"].as_str()),
        (Some("POST"), Some("/graphql"), Some("query"))
    );
    assert_eq!(found["operations"][3]["graphql"], "mutation");
    let start = example(orders);
    assert_eq!(
        start["query"],
        "query orders($state: State) {\n  orders(state: $state) {\n    id\n    total\n    buyer {\n      name\n    }\n  }\n}"
    );
    assert_eq!(start["variables"], json!({}));
    assert!(found["contractNote"].as_str().unwrap().starts_with("To see what this task changes in the schema"));

    // The request goes as the document and its variables, and the answer comes back whole.
    let send = |asking: Value| json!({ "taskId": task_id, "address": address, "method": "POST", "path": "/graphql", "graphql": asking });
    let answered = asked(&state, "api.send", send(start.clone())).await.unwrap();
    assert_eq!((answered["status"].as_u64(), answered["kind"].as_str()), (Some(200), Some("json")));
    assert_eq!(answered["errors"], Value::Null);
    assert_eq!(answered["sent"], json!({ "method": "POST", "url": format!("http://{address}/graphql") }));
    let body: Value = serde_json::from_str(answered["body"].as_str().unwrap()).unwrap();
    assert_eq!(body["data"]["orders"][0]["id"], "7");
    assert_eq!(got.lock().unwrap().as_slice(), [start], "the service got the document and the variables, as JSON");

    // An answer that failed says so in its body, under a status that says all is well: it is told apart.
    let placing = example(&found["operations"][3]);
    assert_eq!(placing["variables"], json!({ "order": { "sku": "" } }), "what must be given starts empty");
    let failed = asked(&state, "api.send", send(placing.clone())).await.unwrap();
    assert_eq!(failed["status"], 200);
    assert_eq!(failed["errors"], json!(["A sku is needed (at placeOrder)"]));
    let mut filled = placing.clone();
    filled["variables"]["order"]["sku"] = json!("tea-1");
    let placed = asked(&state, "api.send", send(filled)).await.unwrap();
    assert_eq!(placed["errors"], Value::Null);
    assert!(placed["body"].as_str().unwrap().contains("\"sku\":\"tea-1\""));

    // What cannot be sent is said before anything is sent.
    for (asking, words) in [
        (json!({ "query": " " }), "Write the document"),
        (json!({ "query": "{ up }", "variables": "none" }), "object of JSON"),
    ] {
        let error = asked(&state, "api.send", send(asking)).await.unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }
    // Sent by hand, without saying it is GraphQL, the same body is a request like any other.
    let by_hand = json!({
        "taskId": task_id, "address": address, "method": "POST", "path": "/graphql",
        "headers": [["Content-Type", "application/json"]], "body": placing.to_string()
    });
    let plain = asked(&state, "api.send", by_hand).await.unwrap();
    assert_eq!((plain["status"].as_u64(), plain["errors"].clone()), (Some(200), Value::Null));
}

#[tokio::test]
async fn the_path_of_graphql_can_be_given_and_a_service_that_keeps_its_schema_to_itself_is_said_to() {
    let sandbox = Sandbox::new("api-graphql-path");
    let (state, task_id) = state_with_task(&sandbox).await;
    let got = Arc::new(Mutex::new(Vec::new()));

    // At a path of its own, the service is not found until the path is given.
    let aside = graphql_service("/api/query", false, false, got.clone()).await;
    let unfound = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [aside] })).await.unwrap();
    assert_eq!(unfound["source"], Value::Null);
    let note = unfound["note"].as_str().unwrap();
    assert!(note.contains("gave no description of its API"), "{note}");
    assert!(note.ends_with("for a schema of GraphQL at /graphql, and by the reflection of gRPC."), "{note}");
    asked(&state, "api.set", json!({ "taskId": task_id, "spec": "/api/query" })).await.unwrap();
    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [aside] })).await.unwrap();
    assert_eq!(found["source"], json!({ "kind": "graphql", "where": "/api/query" }));
    assert_eq!(found["operations"][0]["path"], "/api/query");

    // Introspection turned off: the service is there and speaks GraphQL, and that is what is said.
    asked(&state, "api.set", json!({ "taskId": task_id, "spec": "" })).await.unwrap();
    let closed = graphql_service("/graphql", false, true, got.clone()).await;
    let kept = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [closed] })).await.unwrap();
    assert_eq!((kept["source"].clone(), kept["address"].as_str()), (Value::Null, Some(closed.as_str())));
    assert_eq!(
        kept["note"],
        format!(
            "The service at {closed} speaks GraphQL at /graphql and did not give its schema: Introspection is not allowed here. Introspection may be turned off there."
        )
    );
}

#[tokio::test]
async fn the_schema_is_compared_with_the_one_of_a_service_that_runs_the_base() {
    let sandbox = Sandbox::new("api-graphql-base");
    let (state, task_id) = state_with_task(&sandbox).await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let base = graphql_service("/graphql", false, false, got.clone()).await;
    let branch = graphql_service("/graphql", true, false, got.clone()).await;

    asked(&state, "api.set", json!({ "taskId": task_id, "address": branch, "base": base })).await.unwrap();
    let found = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        ids(&found),
        ["query orders", "query order", "query gifts", "mutation placeOrder", "query up"],
        "what the task touched comes first"
    );
    let marks: Vec<_> = found["operations"].as_array().unwrap().iter().map(|one| one["change"].clone()).collect();
    assert_eq!(marks, [json!("changed"), json!("changed"), json!("new"), json!("changed"), Value::Null]);
    assert_eq!(found["contract"]["against"], base);
    assert_eq!(
        found["contract"]["changes"],
        json!([
            { "operation": "input NewOrder", "level": "breaking", "text": "It now needs `count`" },
            { "operation": "type Order", "level": "breaking", "text": "`total` is gone" },
            { "operation": "query gifts", "level": "safe", "text": "It is new" }
        ])
    );
    // A type is said once, and the operations that give or take it are told which types they are.
    assert_eq!(
        found["contract"]["touches"],
        json!({
            "query orders": ["type Order"],
            "query order": ["type Order"],
            "mutation placeOrder": ["input NewOrder", "type Order"]
        })
    );

    // A base that speaks no GraphQL, or does not answer, leaves the list and says why nothing is compared.
    let rest = service(false).await;
    asked(&state, "api.set", json!({ "taskId": task_id, "base": rest })).await.unwrap();
    let alone = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(alone["contract"], Value::Null);
    assert_eq!(alone["contractNote"], format!("The service at {rest} gave no schema of GraphQL at /graphql"));
    assert_eq!(ids(&alone)[4], "mutation placeOrder", "the order of the schema, with nothing marked");
    asked(&state, "api.set", json!({ "taskId": task_id, "base": "127.0.0.1:9" })).await.unwrap();
    let silent = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert!(
        silent["contractNote"]
            .as_str()
            .unwrap()
            .starts_with("Nothing answers at 127.0.0.1:9, where the base should run")
    );
}

#[tokio::test]
async fn a_query_of_graphql_in_a_set_is_a_reading_named_by_its_field() {
    let sandbox = Sandbox::new("api-graphql-set");
    let (state, task_id) = state_with_task(&sandbox).await;
    let got = Arc::new(Mutex::new(Vec::new()));
    let base = graphql_service("/graphql", false, false, got.clone()).await;
    let address = graphql_service("/graphql", true, false, got.clone()).await;
    let one = |asking: Value| json!({ "method": "POST", "path": "/graphql", "headers": [["Content-Type", "application/json"]], "body": asking.to_string() });
    let requests = json!([
        one(json!({ "query": "query { orders { id total } }" })),
        one(json!({ "query": "{ nothing }" })),
        one(json!({ "query": "mutation { placeOrder(order: { sku: \"tea-1\" }) { id } }" }))
    ]);
    asked(&state, "api.keepSet", json!({ "taskId": task_id, "name": "Shop", "requests": requests })).await.unwrap();
    asked(&state, "api.set", json!({ "taskId": task_id, "base": base })).await.unwrap();

    // The two queries are sent though they go by POST; the mutation changes data, and waits to be told.
    let went = asked(
        &state,
        "api.run",
        json!({ "taskId": task_id, "address": address, "name": "Shop", "rounds": 1, "base": true }),
    )
    .await
    .unwrap();
    assert_eq!(went["skipped"], json!(["mutation placeOrder"]));
    let rows = went["rows"].as_array().unwrap();
    let names: Vec<_> = rows.iter().map(|row| row["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["query orders", "query nothing"]);
    assert_eq!((rows[0]["method"].as_str(), rows[0]["path"].as_str()), (Some("POST"), Some("/graphql")));
    assert_eq!((rows[0]["answers"].as_str(), rows[0]["errors"].clone()), (Some("differs"), Value::Null));
    assert_eq!(rows[0]["differences"][0]["path"], "data.orders[0].total");
    // Both services refuse the second in the same words, with a status that says all is well.
    assert_eq!(rows[1]["task"]["status"], 200);
    assert_eq!((rows[1]["answers"].as_str(), rows[1]["errors"].clone()), (Some("same"), json!(["Cannot query that"])));
}

/// A second stand-in, for what a set of requests is sent to. It writes down every request it
/// gets under its own name, so the order the two services were asked in can be read back.
/// `quick` is how the task's branch answers: the same orders, and a report with another total.
async fn counted(name: &'static str, quick: bool, asked: Arc<Mutex<Vec<String>>>) -> String {
    let note = move |asked: &Arc<Mutex<Vec<String>>>, what: &str| asked.lock().unwrap().push(format!("{name} {what}"));
    // Each service counts its own calls, from a number of its own.
    let calls = Arc::new(AtomicU64::new(if quick { 100 } else { 0 }));
    let (a, b, c, d) = (asked.clone(), asked.clone(), asked.clone(), asked.clone());
    let app = Router::new()
        .route(
            "/orders",
            get(move || async move {
                note(&a, "GET /orders");
                // The same orders, with the keys in another order and a whole number written another way.
                match quick {
                    true => r#"{"total": 2.0, "items": [{"sku": "tea", "id": 1}, {"sku": "cup", "id": 2}]}"#,
                    false => r#"{"items": [{"id": 1, "sku": "tea"}, {"id": 2, "sku": "cup"}], "total": 2}"#,
                }
            })
            .post(move || async move {
                note(&b, "POST /orders");
                (StatusCode::CREATED, "{}")
            }),
        )
        .route(
            "/report",
            get(move || async move {
                note(&c, "GET /report");
                axum::Json(json!({ "rows": [{ "day": "Mon", "sum": if quick { 41 } else { 40 } }] }))
            }),
        )
        .route(
            "/slow",
            get(|| async {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                "{}"
            }),
        )
        .route(
            "/queued",
            // A service with one worker: whoever asks waits for whoever asked before.
            get(|| async {
                static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
                let _turn = ONE_AT_A_TIME.lock().await;
                tokio::time::sleep(std::time::Duration::from_millis(80)).await;
                "{}"
            }),
        )
        .route(
            "/now",
            get(move || {
                let calls = calls.clone();
                async move {
                    note(&d, "GET /now");
                    // A field that is another with every call, and one that holds still.
                    axum::Json(json!({ "made": calls.fetch_add(1, Ordering::Relaxed), "zone": "UTC" }))
                }
            }),
        );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

fn request(method: &str, path: &str) -> Value {
    json!({ "method": method, "path": path })
}

#[tokio::test]
async fn a_request_sent_many_times_gives_the_time_of_each() {
    let sandbox = Sandbox::new("api-times");
    let (state, task_id) = state_with_task(&sandbox).await;
    let asked_of = Arc::new(Mutex::new(Vec::new()));
    let address = counted("task", true, asked_of.clone()).await;
    let send = |times: Value| json!({ "taskId": task_id, "address": address, "method": "GET", "path": "/now", "times": times });

    // Once, as before: one time, and nothing said about runs.
    let once = asked(&state, "api.send", send(Value::Null)).await.unwrap();
    assert_eq!((once["runs"].clone(), once["statuses"].clone()), (Value::Null, Value::Null));

    let many = asked(&state, "api.send", send(json!(4))).await.unwrap();
    assert_eq!(many["runs"].as_array().unwrap().len(), 4);
    assert!(many["runs"].as_array().unwrap().iter().all(|one| one.as_f64().is_some_and(|ms| ms >= 0.0)));
    assert_eq!(many["statuses"], json!([200]));
    // The answer on show is the last one.
    assert_eq!(serde_json::from_str::<Value>(many["body"].as_str().unwrap()).unwrap()["made"], 104);
    assert_eq!(asked_of.lock().unwrap().len(), 5);

    for times in [0, 51] {
        let error = asked(&state, "api.send", send(json!(times))).await.unwrap_err().to_string();
        assert!(error.contains("between 1 and 50 times"), "{error}");
    }
}

#[tokio::test]
async fn requests_are_kept_together_as_a_set_of_the_project() {
    let sandbox = Sandbox::new("api-sets");
    let state = AppState::new(sandbox.manager());
    let project_id = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap().id;
    let task_id = idle_task(&state, &project_id).await;
    let keep = |name: &str, extra: Value| {
        let mut params = json!({ "taskId": task_id, "name": name });
        params.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
        params
    };
    assert_eq!(asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap()["sets"], json!([]));

    // The same request twice is kept once; the method is written the usual way.
    let reads = json!({ "requests": [request("get", "/orders"), request("GET", "/orders"), request("GET", "/now")], "ignore": [" made ", ""] });
    asked(&state, "api.keepSet", keep(" Dashboard reads ", reads)).await.unwrap();
    asked(
        &state,
        "api.keepSet",
        keep(
            "Writes",
            json!({ "requests": [{ "method": "POST", "path": "/orders", "headers": [["X-Try", "1"]], "body": "{}" }] }),
        ),
    )
    .await
    .unwrap();
    let kept = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        kept["sets"],
        json!([
            { "name": "Dashboard reads", "ignore": ["made"], "together": 1, "requests": [
                { "method": "GET", "path": "/orders", "headers": [], "body": "" },
                { "method": "GET", "path": "/now", "headers": [], "body": "" }
            ] },
            { "name": "Writes", "ignore": [], "together": 1, "requests": [
                { "method": "POST", "path": "/orders", "headers": [["X-Try", "1"]], "body": "{}" }
            ] }
        ])
    );

    // A set is given another name in its place; a name that is taken is refused, and so is what cannot be sent.
    asked(
        &state,
        "api.keepSet",
        keep("Reads", json!({ "was": "Dashboard reads", "requests": [request("GET", "/report")] })),
    )
    .await
    .unwrap();
    let renamed = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    let names: Vec<_> = renamed["sets"].as_array().unwrap().iter().map(|set| set["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Reads", "Writes"]);
    for (params, words) in [
        (keep("Writes", json!({ "was": "Reads", "requests": [] })), "already"),
        (keep("", json!({ "requests": [] })), "Give the set a name"),
        (keep("Odd", json!({ "requests": [request("GET", "orders")] })), "starts with /"),
        (keep("Odd", json!({ "requests": [request("TRACE", "/orders")] })), "not a method"),
    ] {
        let error = asked(&state, "api.keepSet", params).await.unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }

    // The sets are the project's: another task of it has them. A set that is dropped is gone.
    let other = idle_task(&state, &project_id).await;
    assert_eq!(asked(&state, "api.get", json!({ "taskId": other })).await.unwrap()["sets"], renamed["sets"]);
    asked(&state, "api.dropSet", json!({ "taskId": other, "name": "Reads" })).await.unwrap();
    let left = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(left["sets"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn a_set_is_sent_in_rounds_and_only_its_readings_unless_told_otherwise() {
    let sandbox = Sandbox::new("api-run");
    let (state, task_id) = state_with_task(&sandbox).await;
    let asked_of = Arc::new(Mutex::new(Vec::new()));
    let address = counted("task", true, asked_of.clone()).await;
    let requests = json!([request("GET", "/orders"), request("POST", "/orders"), request("GET", "/report")]);
    asked(&state, "api.keepSet", json!({ "taskId": task_id, "name": "Shop", "requests": requests })).await.unwrap();
    let run = |extra: Value| {
        let mut params = json!({ "taskId": task_id, "address": address, "name": "Shop" });
        params.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
        params
    };

    let mut events = state.manager.subscribe();
    let went = asked(&state, "api.run", run(json!({ "rounds": 3 }))).await.unwrap();
    assert_eq!(
        (went["rounds"].as_u64(), went["warmed"].as_bool(), went["against"].clone()),
        (Some(3), Some(true), Value::Null)
    );
    assert_eq!(went["skipped"], json!(["POST /orders"]), "what changes data is left out and said");
    let rows = went["rows"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!((rows[0]["method"].as_str(), rows[0]["path"].as_str()), (Some("GET"), Some("/orders")));
    assert_eq!(rows[0]["task"]["times"].as_array().unwrap().len(), 3, "the round that warms up is not counted");
    assert_eq!(
        (rows[0]["task"]["status"].as_u64(), rows[0]["base"].clone(), rows[0]["answers"].clone()),
        (Some(200), Value::Null, Value::Null)
    );
    // Four rounds of two readings went out, the first of them to warm up; the writing never did.
    let sent = asked_of.lock().unwrap().clone();
    assert_eq!(sent.len(), 8);
    assert!(sent.iter().all(|one| one != "task POST /orders"));
    // How far it is was said along the way.
    let mut last = Value::Null;
    while let Ok(event) = events.try_recv() {
        if event["event"] == "api.progress" && event["data"]["taskId"] == task_id.as_str() {
            last = event["data"].clone();
        }
    }
    assert_eq!((last["done"].as_u64(), last["of"].as_u64()), (Some(8), Some(8)));

    // Told to, it sends what changes data too. One round is one sending, with nothing to warm up.
    asked_of.lock().unwrap().clear();
    let all = asked(&state, "api.run", run(json!({ "rounds": 1, "changing": true }))).await.unwrap();
    assert_eq!(
        (all["rows"].as_array().unwrap().len(), all["warmed"].as_bool(), all["skipped"].clone()),
        (3, Some(false), json!([]))
    );
    assert_eq!(all["rows"][1]["task"]["status"], 201);
    assert_eq!(asked_of.lock().unwrap().as_slice(), ["task GET /orders", "task POST /orders", "task GET /report"]);

    // What cannot be run is said in words.
    for (params, words) in [
        (run(json!({ "name": "Nope" })), "There is no set called \"Nope\""),
        (run(json!({ "rounds": 0 })), "1 to 50 rounds"),
        (run(json!({ "base": true })), "Give the address of a service that runs the base branch"),
        (run(json!({ "address": "127.0.0.1:9" })), "Nothing answers at 127.0.0.1:9"),
    ] {
        let error = asked(&state, "api.run", params).await.unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }
    asked(
        &state,
        "api.keepSet",
        json!({ "taskId": task_id, "name": "Writes", "requests": [request("POST", "/orders")] }),
    )
    .await
    .unwrap();
    let error = asked(&state, "api.run", run(json!({ "name": "Writes" }))).await.unwrap_err().to_string();
    assert!(error.contains("changes data"), "{error}");
}

#[tokio::test]
async fn a_set_is_sent_to_the_base_and_to_the_task_in_turns_and_their_answers_are_compared() {
    let sandbox = Sandbox::new("api-compare");
    let (state, task_id) = state_with_task(&sandbox).await;
    let asked_of = Arc::new(Mutex::new(Vec::new()));
    let (base, branch) =
        (counted("base", false, asked_of.clone()).await, counted("task", true, asked_of.clone()).await);
    let requests = json!([request("GET", "/orders"), request("GET", "/report"), request("GET", "/now")]);
    asked(&state, "api.keepSet", json!({ "taskId": task_id, "name": "Shop", "requests": requests })).await.unwrap();
    let run = json!({ "taskId": task_id, "address": branch, "name": "Shop", "rounds": 2, "base": true });

    // A base somewhere else is not compared with: the times would be the network's.
    asked(&state, "api.set", json!({ "taskId": task_id, "base": "https://staging.example.com" })).await.unwrap();
    assert_eq!(asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap()["compareWith"], Value::Null);
    let far = asked(&state, "api.run", run.clone()).await.unwrap_err().to_string();
    assert!(far.contains("not on this computer"), "{far}");
    // Nor is the task with itself.
    asked(&state, "api.set", json!({ "taskId": task_id, "base": branch })).await.unwrap();
    let itself = asked(&state, "api.run", run.clone()).await.unwrap_err().to_string();
    assert!(itself.contains("one service"), "{itself}");

    asked(&state, "api.set", json!({ "taskId": task_id, "base": format!("http://{base}/openapi.json") }))
        .await
        .unwrap();
    assert_eq!(asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap()["compareWith"], base.as_str());
    asked_of.lock().unwrap().clear();
    let went = asked(&state, "api.run", run.clone()).await.unwrap();
    assert_eq!((went["against"].as_str(), went["address"].as_str()), (Some(base.as_str()), Some(branch.as_str())));
    assert_eq!(
        (went["rounds"].as_u64(), went["stopped"].as_bool(), went["broke"].clone()),
        (Some(2), Some(false), Value::Null)
    );

    // Each request goes to both, one right after the other, and who goes first changes with the round.
    let sent = asked_of.lock().unwrap().clone();
    assert_eq!(sent.len(), 18, "three requests, two services, two rounds and one to warm up");
    assert_eq!(
        sent[..6],
        [
            "task GET /orders",
            "base GET /orders",
            "task GET /report",
            "base GET /report",
            "task GET /now",
            "base GET /now"
        ]
    );
    assert_eq!(sent[6..8], ["base GET /orders", "task GET /orders"]);
    assert_eq!(sent[12..14], ["task GET /orders", "base GET /orders"]);

    let rows = went["rows"].as_array().unwrap();
    for row in rows {
        assert_eq!(
            (row["task"]["times"].as_array().unwrap().len(), row["base"]["times"].as_array().unwrap().len()),
            (2, 2)
        );
    }
    // The same orders in another order of keys are the same answer.
    assert_eq!((rows[0]["answers"].as_str(), rows[0]["differences"].clone()), (Some("same"), json!([])));
    // A number that is another is a difference, named by where it is.
    assert_eq!(rows[1]["answers"], "differs");
    assert_eq!(rows[1]["differences"], json!([{ "path": "rows[0].sum", "base": "40", "task": "41" }]));
    // What each service gives differently to two calls of its own is not held against the task.
    assert_eq!((rows[2]["answers"].as_str(), rows[2]["unsteady"].clone()), (Some("unsteady"), json!(["made"])));
    assert_eq!(rows[2]["differences"], json!([]));

    // A field named to be left out is left out, in one round as well, where nothing shows that it moves.
    asked(
        &state,
        "api.keepSet",
        json!({ "taskId": task_id, "name": "Shop", "requests": requests, "ignore": ["made", "sum"] }),
    )
    .await
    .unwrap();
    let mut once = run.clone();
    once["rounds"] = json!(1);
    let went = asked(&state, "api.run", once).await.unwrap();
    let rows = went["rows"].as_array().unwrap();
    assert_eq!((rows[1]["answers"].as_str(), rows[1]["ignored"].as_u64()), (Some("same"), Some(1)));
    assert_eq!((rows[2]["answers"].as_str(), rows[2]["ignored"].as_u64()), (Some("same"), Some(1)));

    // A base that does not answer is said before anything is measured.
    asked(&state, "api.set", json!({ "taskId": task_id, "base": "127.0.0.1:9" })).await.unwrap();
    let silent = asked(&state, "api.run", run).await.unwrap_err().to_string();
    assert!(silent.contains("Nothing answers at 127.0.0.1:9, where the base should run"), "{silent}");
}

#[tokio::test]
async fn a_run_that_is_stopped_gives_what_it_gathered_and_frees_the_task() {
    let sandbox = Sandbox::new("api-stop");
    let (state, task_id) = state_with_task(&sandbox).await;
    let address = counted("task", true, Arc::new(Mutex::new(Vec::new()))).await;
    asked(&state, "api.keepSet", json!({ "taskId": task_id, "name": "Slow", "requests": [request("GET", "/slow")] }))
        .await
        .unwrap();
    let run = json!({ "taskId": task_id, "address": address, "name": "Slow", "rounds": 40 });

    // Nothing is going: there is nothing to stop.
    assert_eq!(asked(&state, "api.stop", json!({ "taskId": task_id })).await.unwrap()["stopped"], false);

    let going = {
        let (state, run) = (state.clone(), run.clone());
        tokio::spawn(async move { asked(&state, "api.run", run).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(450)).await;
    // While it goes, the task sends no other set.
    let second = asked(&state, "api.run", run.clone()).await.unwrap_err().to_string();
    assert!(second.contains("being sent already"), "{second}");
    assert_eq!(asked(&state, "api.stop", json!({ "taskId": task_id })).await.unwrap()["stopped"], true);

    let went = going.await.unwrap().unwrap();
    assert_eq!(went["stopped"], true);
    let counted = went["rounds"].as_u64().unwrap();
    assert!((1..40).contains(&counted), "it ended early, with what it had: {counted} rounds");
    assert!(went["rows"][0]["task"]["times"].as_array().unwrap().len() as u64 >= counted);
    assert_eq!(went["asked"], 40);

    // The task is free again.
    let mut short = run;
    short["rounds"] = json!(1);
    assert_eq!(asked(&state, "api.run", short).await.unwrap()["stopped"], false);
}

/// A stand-in for a service that runs with OpenTelemetry's instrumentation. Asked at `/traced`,
/// it posts what it "did" for the request to where it was started to send traces, under the
/// trace the request named: a list read, one row read thirteen times, a call that got a 404.
/// Asked at `/plain`, it sends nothing, as a service without instrumentation does.
/// Asked at `/read`, it is a service the editor's sampler runs in: its spans also say how many
/// rows a query gave back and carry a mark of its values. It read 4 800 rows three times over,
/// with the same values each time, and answers with a sum.
async fn instrumented(traces_to: String) -> String {
    let read_to = traces_to.clone();
    let read = get(move |headers: HeaderMap| {
        let traces_to = read_to.clone();
        async move {
            let parent = headers.get("traceparent").and_then(|value| value.to_str().ok()).unwrap_or_default();
            let parts: Vec<String> = parent.split('-').map(str::to_string).collect();
            if parts.len() >= 4 {
                let span = |id: &str, parent: &str, kind: u8, from: u64, to: u64, attributes: Value| {
                    json!({
                        "traceId": parts[1], "spanId": id, "parentSpanId": parent, "name": "GET /read", "kind": kind,
                        "startTimeUnixNano": (from * 1_000_000).to_string(),
                        "endTimeUnixNano": (to * 1_000_000).to_string(),
                        "attributes": attributes
                    })
                };
                let mut spans = vec![span("00000000000000aa", &parts[2], 2, 0, 100, json!([]))];
                for at in 0..3u64 {
                    // The rows are a number on the span, as the sampler sets it; the mark is text.
                    let said = json!([
                        { "key": "db.system", "value": { "stringValue": "postgresql" } },
                        { "key": "db.statement", "value": { "stringValue": "select * from events where day = $1" } },
                        { "key": "db.response.returned_rows", "value": { "intValue": "4800" } },
                        { "key": "ae.db.values", "value": { "stringValue": "8d62dc863706f4d6" } }
                    ]);
                    spans.push(span(
                        &format!("00000000000000b{at}"),
                        "00000000000000aa",
                        3,
                        at * 20,
                        at * 20 + 15,
                        said,
                    ));
                }
                let body = json!({ "resourceSpans": [{ "scopeSpans": [{ "scope": { "name": "stand-in" }, "spans": spans }] }] });
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                    tokio::task::spawn_blocking(move || {
                        ureq::post(format!("{traces_to}/v1/traces"))
                            .send_json(&body)
                            .expect("the core takes the trace");
                    });
                });
            }
            axum::Json(json!({ "sum": 12, "days": [1, 2, 3] }))
        }
    });
    let app = Router::new().route("/read", read).route("/plain", get(|| async { "{}" })).route(
        "/traced",
        get(move |headers: HeaderMap| {
            let traces_to = traces_to.clone();
            async move {
                let parent = headers.get("traceparent").and_then(|value| value.to_str().ok()).unwrap_or_default();
                let parts: Vec<String> = parent.split('-').map(str::to_string).collect();
                // A request that names no trace gets one of the service's own, which nobody here asked for.
                if parts.len() < 4 {
                    return "{}";
                }
                let span = |id: &str, parent: &str, kind: u8, from: u64, to: u64, said: Value| {
                    let attributes: Vec<Value> = said
                        .as_object()
                        .unwrap()
                        .iter()
                        .map(|(key, value)| json!({ "key": key, "value": { "stringValue": value } }))
                        .collect();
                    json!({
                        "traceId": parts[1], "spanId": id, "parentSpanId": parent, "name": "GET /traced", "kind": kind,
                        "startTimeUnixNano": (from * 1_000_000).to_string(),
                        "endTimeUnixNano": (to * 1_000_000).to_string(),
                        "attributes": attributes
                    })
                };
                let mut spans = vec![span("00000000000000aa", &parts[2], 2, 0, 200, json!({ "http.route": "/traced" }))];
                let read = |text: &str| json!({ "db.system": "postgresql", "db.statement": text });
                spans.push(span("00000000000000b0", "00000000000000aa", 3, 2, 10, read("select id from orders")));
                for at in 0..13u64 {
                    let id = format!("00000000000000c{at:x}");
                    let one = read("select sku from orders where id = $1");
                    spans.push(span(&id, "00000000000000aa", 3, 12 + at * 2, 13 + at * 2, one));
                }
                let called = json!({ "http.method": "GET", "http.url": "http://prices.local/now?key=k", "http.status_code": "404" });
                spans.push(span("00000000000000d0", "00000000000000aa", 3, 50, 80, called));
                let body = json!({ "resourceSpans": [{ "scopeSpans": [{ "scope": { "name": "stand-in" }, "spans": spans }] }] });
                // A real exporter sends a moment after the answer has gone.
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                    tokio::task::spawn_blocking(move || {
                        ureq::post(format!("{traces_to}/v1/traces")).send_json(&body).expect("the core takes the trace");
                    });
                });
                "{}"
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap().to_string();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

#[tokio::test]
async fn a_service_that_sends_traces_has_the_time_of_a_request_split_and_weighed() {
    let sandbox = Sandbox::new("api-trace");
    let options = ae_core::Options { port: ae_core::Port::Free { prefer: None }, ..Default::default() };
    let core = ae_core::startup::serve(sandbox.manager(), &options).await.unwrap();
    let state = core.state().clone();
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &project.id).await;

    // The view says where a service of this task sends its traces: the core's own address, under the task.
    let found = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    let traces_to = found["tracesTo"].as_str().expect("a core that listens takes traces").to_string();
    assert!(traces_to.starts_with("http://127.0.0.1:") && traces_to.ends_with(&format!("/otlp/{task_id}")));
    let address = instrumented(traces_to.clone()).await;
    let send = |path: &str, extra: Value| {
        let mut params = json!({ "taskId": task_id, "address": address, "method": "GET", "path": path });
        params.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
        params
    };

    // A service that sends no traces: the request names a trace all the same, and none comes.
    let plain = asked(&state, "api.send", send("/plain", json!({}))).await.unwrap();
    let trace = plain["trace"].as_str().unwrap();
    assert_eq!(trace.len(), 32);
    let none = asked(&state, "api.trace", json!({ "taskId": task_id, "trace": trace })).await.unwrap();
    assert_eq!((none["breakdown"].clone(), none["heard"].as_bool()), (Value::Null, Some(false)));
    assert_eq!(none["tracesTo"], traces_to.as_str());

    // One that does: the time is split, the queries are counted by their text, and what the numbers show is said.
    let traced = asked(&state, "api.send", send("/traced", json!({ "times": 3 }))).await.unwrap();
    let trace = traced["trace"].as_str().unwrap();
    let got = asked(&state, "api.trace", json!({ "taskId": task_id, "trace": trace })).await.unwrap();
    assert_eq!(got["heard"], true);
    let split = &got["breakdown"];
    assert_eq!(split["name"], "GET /traced");
    assert_eq!(
        (split["total"].as_f64(), split["sql"].as_f64(), split["calls"].as_f64()),
        (Some(200.0), Some(21.0), Some(30.0))
    );
    assert_eq!(
        (split["own"].as_f64(), split["queries"].as_u64(), split["called"].as_u64()),
        (Some(149.0), Some(14), Some(1))
    );
    assert_eq!(
        split["byQuery"],
        json!([
            { "text": "select sku from orders where id = $1", "times": 13, "took": 13.0, "rows": null },
            { "text": "select id from orders", "times": 1, "took": 8.0, "rows": null }
        ])
    );
    assert_eq!(
        split["byCall"],
        json!([{ "method": "GET", "url": "http://prices.local/now", "status": 404, "times": 1, "took": 30.0 }])
    );
    let kinds: Vec<&str> =
        split["findings"].as_array().unwrap().iter().map(|one| one["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["repeated", "not-database", "failing-call"]);
    assert_eq!(
        split["findings"][1]["text"],
        "75 % of the time is the service's own code and 11 % is the database: an index will not make this request faster"
    );

    // A service the sampler runs in says more on its spans: the rows of a query and a mark of its
    // values. Then the two things no trace says by itself are said: the same query went three
    // times with the same values, and far more was read than the answer, which the editor read
    // itself, holds.
    let read = asked(&state, "api.send", send("/read", json!({}))).await.unwrap();
    let trace = read["trace"].as_str().unwrap();
    let got = asked(&state, "api.trace", json!({ "taskId": task_id, "trace": trace })).await.unwrap();
    let split = &got["breakdown"];
    assert_eq!(
        split["byQuery"],
        json!([{ "text": "select * from events where day = $1", "times": 3, "took": 45.0, "rows": 14_400, "same": 3 }])
    );
    let said: Vec<&str> =
        split["findings"].as_array().unwrap().iter().map(|one| one["text"].as_str().unwrap()).collect();
    assert_eq!(
        said,
        [
            "One query was sent 3 times with the very same values for this one request: after the first the answer was known. `select * from events where day = $1`",
            "The queries of this one request read 14400 rows, and its answer holds 4 things: most of what was read was not given back"
        ]
    );

    // A set sent to the task and to a base that both send traces: the last round names a trace for
    // each, and the table can say what each asked its database, not only how long it took.
    let base = instrumented(traces_to.clone()).await;
    asked(&state, "api.set", json!({ "taskId": task_id, "base": base })).await.unwrap();
    let reads = json!({ "taskId": task_id, "name": "Traced", "requests": [request("GET", "/traced"), request("GET", "/plain")] });
    asked(&state, "api.keepSet", reads).await.unwrap();
    let run = json!({ "taskId": task_id, "address": address, "name": "Traced", "rounds": 2, "base": true });
    let went = asked(&state, "api.run", run).await.unwrap();
    for side in ["task", "base"] {
        let split = &went["rows"][0][side]["split"];
        assert_eq!(
            (split["queries"].as_u64(), split["sql"].as_f64(), split["called"].as_u64()),
            (Some(14), Some(21.0), Some(1))
        );
        // A request the service sent no trace for has none, and the run does not wait for ever for it.
        assert_eq!(went["rows"][1][side]["split"], Value::Null);
    }
    assert!(went["took"].as_u64().unwrap() < 12_000, "the traces of a run are waited for together, not one by one");

    // A set recorded off a screen, at a service that sends traces: asked alone, each request
    // says how long it stood in the service's own code, 149 ms, and that is what a worker is
    // held for. Three of them are 447 ms of work for one worker, and half of that for two.
    let three: Vec<Value> = (1..=3).map(|n| request("GET", &format!("/traced?n={n}"))).collect();
    let screen = json!({ "taskId": task_id, "name": "Screen", "requests": three, "together": 3 });
    asked(&state, "api.keepSet", screen).await.unwrap();
    let shown = json!({ "taskId": task_id, "address": address, "name": "Screen", "rounds": 1 });
    let shown = asked(&state, "api.run", shown).await.unwrap();
    let reckoned = &shown["screen"]["byWorkers"];
    assert_eq!(reckoned["own"], 447.0, "{shown:#}");
    let floors = reckoned["workers"].as_array().unwrap();
    assert_eq!(floors[0], json!({ "workers": 1, "about": 447.0 }));
    assert_eq!(floors[1], json!({ "workers": 2, "about": 223.5 }));
    assert!(reckoned["longest"].as_f64().unwrap() < 100.0, "the stand-in answers at once: {reckoned}");
    // The requests of the screen itself named traces of their own: the table has their split as before.
    assert_eq!(shown["rows"][0]["task"]["split"]["queries"], 14);

    // A request that names its own trace is left to it.
    let own = send(
        "/plain",
        json!({ "headers": [["traceparent", "00-11111111111111111111111111111111-2222222222222222-01"]] }),
    );
    assert_eq!(asked(&state, "api.send", own).await.unwrap()["trace"], Value::Null);

    // The address takes traces for a task that is there, and only what reads as traces.
    let post = |url: String, body: &str| {
        let body = body.to_string();
        tokio::task::spawn_blocking(move || {
            let sent = ureq::post(url)
                .config()
                .http_status_as_error(false)
                .build()
                .header("content-type", "application/json")
                .send(body.as_bytes());
            sent.unwrap().status().as_u16()
        })
    };
    assert_eq!(post(format!("{traces_to}/v1/traces"), "{}").await.unwrap(), 200);
    assert_eq!(post(format!("{traces_to}/v1/traces"), "{").await.unwrap(), 400);
    let elsewhere = traces_to.replace(&task_id, "no-such-task");
    assert_eq!(post(format!("{elsewhere}/v1/traces"), "{}").await.unwrap(), 404);
    core.stop().await.unwrap();
}

/// Runs one check of a task and gives how it ended, with what it printed.
async fn check_ran(state: &AppState, task_id: &str, title: &str) -> (String, String) {
    let listed = asked(state, "checks.state", json!({ "taskId": task_id })).await.unwrap();
    let id = listed["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|check| check["title"] == title)
        .unwrap_or_else(|| panic!("no check called {title}: {listed}"))["id"]
        .as_str()
        .unwrap()
        .to_string();
    asked(state, "checks.run", json!({ "taskId": task_id, "id": id })).await.unwrap();
    for _ in 0..400 {
        let now = asked(state, "checks.state", json!({ "taskId": task_id })).await.unwrap();
        let check = now["checks"].as_array().unwrap().iter().find(|check| check["id"] == id.as_str()).unwrap().clone();
        if matches!(check["state"].as_str(), Some("passed" | "failed")) {
            return (
                check["state"].as_str().unwrap().to_string(),
                check["tail"].as_str().unwrap_or_default().to_string(),
            );
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("the check {title} did not end");
}

#[tokio::test]
async fn a_budget_over_a_set_of_requests_is_a_check_of_done_when_that_the_core_runs_itself() {
    let sandbox = Sandbox::new("api-budget");
    let (state, task_id) = state_with_task(&sandbox).await;
    let asked_of = Arc::new(Mutex::new(Vec::new()));
    let (base, branch) =
        (counted("base", false, asked_of.clone()).await, counted("task", true, asked_of.clone()).await);
    let keep = |name: &str, paths: &[&str]| {
        let requests: Vec<Value> = paths.iter().map(|path| request("GET", path)).collect();
        json!({ "taskId": task_id, "name": name, "requests": requests })
    };
    asked(&state, "api.keepSet", keep("Orders", &["/orders", "/now"])).await.unwrap();
    asked(&state, "api.keepSet", keep("Report", &["/orders", "/report"])).await.unwrap();
    let budget = |set: &str, extra: Value| {
        let mut params = json!({ "taskId": task_id, "set": set, "answers": true });
        params.as_object_mut().unwrap().extend(extra.as_object().cloned().unwrap_or_default());
        params
    };

    // What cannot be a budget is refused before it is kept.
    for (params, words) in [
        (budget("Nope", json!({})), "There is no set called \"Nope\""),
        (json!({ "taskId": task_id, "set": "Orders" }), "at least one thing"),
    ] {
        let error = asked(&state, "checks.addRequests", params).await.unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }

    asked(&state, "checks.addRequests", budget("Orders", json!({}))).await.unwrap();
    let listed = asked(&state, "checks.state", json!({ "taskId": task_id })).await.unwrap();
    let kept = listed["checks"].as_array().unwrap().iter().find(|check| check["kind"] == "requests").unwrap();
    assert_eq!(kept["title"], "Requests of \"Orders\" against the base");
    assert_eq!(kept["command"], "requests \"Orders\": answers as the base");
    assert_eq!((kept["from"].as_str(), kept["on"].as_bool()), (Some("you"), Some(true)));

    // Before the core knows where the service answers, the check fails and says what to do.
    let (state_of, said) = check_ran(&state, &task_id, "Requests of \"Orders\" against the base").await;
    assert_eq!(state_of, "failed");
    assert!(said.contains("Where the service of this task answers is not known yet"), "{said}");
    // A request sent from the API view tells it; without a base there is nothing to compare with.
    asked(&state, "api.send", json!({ "taskId": task_id, "address": branch, "method": "GET", "path": "/now" }))
        .await
        .unwrap();
    let (state_of, said) = check_ran(&state, &task_id, "Requests of \"Orders\" against the base").await;
    assert_eq!(state_of, "failed");
    assert!(
        said.contains("could not be sent") && said.contains("Give the address of a service that runs the base branch"),
        "{said}"
    );

    // With a base: the same orders pass, and a number that changes by itself is not held against the task.
    asked(&state, "api.set", json!({ "taskId": task_id, "base": base })).await.unwrap();
    let (state_of, said) = check_ran(&state, &task_id, "Requests of \"Orders\" against the base").await;
    assert_eq!(state_of, "passed", "{said}");
    assert!(said.contains("GET /orders: base ") && said.contains("answers the same"), "{said}");
    assert!(said.contains("GET /now: ") && said.contains("answers the same but for what changes by itself"), "{said}");
    assert!(said.ends_with("PASSED: the answers are those of the base."), "{said}");

    // Asked for again with more, the budget of a set takes the place of the one that was there.
    asked(&state, "checks.addRequests", budget("Orders", json!({ "queries": true, "slower": 50 }))).await.unwrap();
    let listed = asked(&state, "checks.state", json!({ "taskId": task_id })).await.unwrap();
    let budgets: Vec<&Value> =
        listed["checks"].as_array().unwrap().iter().filter(|check| check["kind"] == "requests").collect();
    assert_eq!(budgets.len(), 1);
    assert_eq!(
        budgets[0]["command"],
        "requests \"Orders\": answers as the base, no more queries than the base, at most 50 % slower than the base"
    );
    // These services send no traces: how many queries they make cannot be told, and that fails in words.
    let (state_of, said) = check_ran(&state, &task_id, "Requests of \"Orders\" against the base").await;
    assert_eq!(state_of, "failed");
    assert!(said.contains("FAILED: How many queries 2 requests make cannot be told"), "{said}");

    // A report the task counts differently fails, and says where the answers part.
    asked(&state, "checks.addRequests", budget("Report", json!({}))).await.unwrap();
    let (state_of, said) = check_ran(&state, &task_id, "Requests of \"Report\" against the base").await;
    assert_eq!(state_of, "failed");
    assert!(said.contains("answers differ (rows[0].sum: 40 in the base, 41 in the task)"), "{said}");
    assert!(said.ends_with("FAILED: 1 answer differs from the base: GET /report"), "{said}");
    // It counts among the checks of "Done when" like any other.
    let now = asked(&state, "checks.state", json!({ "taskId": task_id })).await.unwrap();
    assert!(now["failed"].as_u64().unwrap() >= 2, "{now}");
}

#[tokio::test]
async fn a_set_recorded_off_a_screen_is_sent_as_the_screen_sends_it_and_a_service_that_queues_is_seen() {
    let sandbox = Sandbox::new("api-screen");
    let (state, task_id) = state_with_task(&sandbox).await;
    let address = counted("task", true, Arc::new(Mutex::new(Vec::new()))).await;
    let four = |path: &str| -> Vec<Value> { (1..=4).map(|n| request("GET", &format!("{path}?n={n}"))).collect() };
    let keep =
        |name: &str, path: &str| json!({ "taskId": task_id, "name": name, "requests": four(path), "together": 4 });
    asked(&state, "api.keepSet", keep("Side by side", "/slow")).await.unwrap();
    asked(&state, "api.keepSet", keep("In a queue", "/queued")).await.unwrap();
    let kept = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(kept["sets"][0]["together"], 4);
    // Changing the requests of a set does not change how it is sent; a number no page reaches is refused.
    asked(&state, "api.keepSet", json!({ "taskId": task_id, "name": "Side by side", "requests": four("/slow") }))
        .await
        .unwrap();
    assert_eq!(asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap()["sets"][0]["together"], 4);
    let many = json!({ "taskId": task_id, "name": "Side by side", "requests": four("/slow"), "together": 99 });
    assert!(asked(&state, "api.keepSet", many).await.unwrap_err().to_string().contains("between 1 and 32"));

    let run = |name: &str| json!({ "taskId": task_id, "address": address, "name": name, "rounds": 2 });
    // A service that answers four at once: the screen takes about as long as one request.
    let apart = asked(&state, "api.run", run("Side by side")).await.unwrap();
    let screen = &apart["screen"];
    assert_eq!(screen["together"], 4);
    let wholes: Vec<f64> = screen["task"].as_array().unwrap().iter().filter_map(Value::as_f64).collect();
    assert_eq!(wholes.len(), 2, "one time of the whole screen for each counted round");
    let alone = screen["alone"].as_f64().unwrap();
    assert!((390.0..700.0).contains(&alone), "four requests of 100 ms one after another: {alone}");
    assert!(wholes.iter().all(|whole| *whole < alone * 0.6), "at once they take far less: {wholes:?} of {alone}");
    // This service sends no traces, so what more workers would do for the screen is not reckoned.
    assert_eq!(screen["byWorkers"], Value::Null);
    assert_eq!((apart["warmed"].as_bool(), apart["rounds"].as_u64()), (Some(true), Some(2)));
    assert_eq!(apart["rows"][0]["task"]["times"].as_array().unwrap().len(), 2);

    // A service that answers one at a time: sent at once, the four still take four times as long.
    let queued = asked(&state, "api.run", run("In a queue")).await.unwrap();
    let wholes: Vec<f64> = queued["screen"]["task"].as_array().unwrap().iter().filter_map(Value::as_f64).collect();
    let alone = queued["screen"]["alone"].as_f64().unwrap();
    assert!(wholes.iter().all(|whole| *whole >= alone * 0.8), "the screen waits in the queue: {wholes:?} of {alone}");
    // The last of them waited for the three before it.
    let slowest = queued["rows"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|row| row["task"]["times"][0].as_f64())
        .fold(0.0, f64::max);
    assert!(slowest >= 240.0, "{slowest}");

    // A set put together by hand goes one request after another, and has no screen to speak of.
    asked(&state, "api.keepSet", json!({ "taskId": task_id, "name": "By hand", "requests": four("/slow") }))
        .await
        .unwrap();
    let plain =
        asked(&state, "api.run", json!({ "taskId": task_id, "address": address, "name": "By hand", "rounds": 1 }))
            .await
            .unwrap();
    assert_eq!((plain["screen"].clone(), plain["warmed"].as_bool()), (Value::Null, Some(false)));
}

#[tokio::test]
async fn a_service_with_the_sampler_in_it_has_a_request_profiled_by_the_functions_of_the_project() {
    let sandbox = Sandbox::new("api-profile");
    let options = ae_core::Options { port: ae_core::Port::Free { prefer: None }, ..Default::default() };
    let core = ae_core::startup::serve(sandbox.manager(), &options).await.unwrap();
    let state = core.state().clone();
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &project.id).await;
    let found = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    let post_to = found["profileTo"].as_str().expect("a core that listens takes samples").to_string();
    assert!(post_to.ends_with(&format!("/profile/{task_id}")), "{post_to}");

    // A request says when it went out and when its answer was read, by the clock of this computer.
    let address = counted("task", true, Arc::new(Mutex::new(Vec::new()))).await;
    let sent =
        asked(&state, "api.send", json!({ "taskId": task_id, "address": address, "method": "GET", "path": "/slow" }))
            .await
            .unwrap();
    let (from, to) = (sent["at"]["from"].as_u64().unwrap(), sent["at"]["to"].as_u64().unwrap());
    assert!((95_000..400_000).contains(&(to - from)), "a request of 100 ms, in microseconds: {}", to - from);

    // No sampler has posted: there is no profile, and the service was not heard from.
    let none = asked(&state, "api.profile", json!({ "taskId": task_id, "from": from, "to": to })).await.unwrap();
    assert_eq!((none["profile"].clone(), none["heard"].as_bool()), (Value::Null, Some(false)));

    // What a sampler in the service would post for that time: it looked every 5 ms, and saw the
    // handler call a quadratic walk for most of it.
    let nanos = |micros: u64| micros * 1000;
    let step = 5_000_000u64;
    let (mut samples, mut ticks) = (Vec::new(), Vec::new());
    let mut at = nanos(from).saturating_sub(4 * step);
    let mut used = 0u64;
    while at <= nanos(to) + 4 * step {
        if at >= nanos(from) && at <= nanos(to) {
            let walking = at < nanos(from) + (nanos(to) - nanos(from)) * 3 / 4;
            let stack = match walking {
                true => json!([["app/reports.py", "report", 30], ["app/pairs.py", "pairs", 12]]),
                false => json!([["app/reports.py", "report", 30]]),
            };
            samples.push(json!([at, if walking { "own" } else { "wait" }, stack]));
            used += if walking { step } else { 0 };
        }
        ticks.push(json!([at, used]));
        at += step;
    }
    let body = json!({ "pid": 4242, "every": 5, "samples": samples, "ticks": ticks, "collections": [] }).to_string();
    let post = |url: String, body: String| {
        tokio::task::spawn_blocking(move || {
            let sent = ureq::post(url)
                .config()
                .http_status_as_error(false)
                .build()
                .header("content-type", "application/json")
                .send(body.as_bytes());
            sent.unwrap().status().as_u16()
        })
    };
    assert_eq!(post(post_to.clone(), body).await.unwrap(), 204);
    assert_eq!(post(post_to.clone(), "not samples".into()).await.unwrap(), 400);
    assert_eq!(post(post_to.replace(&task_id, "no-such-task"), "{}".into()).await.unwrap(), 404);

    let got = asked(&state, "api.profile", json!({ "taskId": task_id, "from": from, "to": to })).await.unwrap();
    assert_eq!(got["heard"], true);
    let profile = &got["profile"];
    let window = profile["window"].as_f64().unwrap();
    assert!((window - (to - from) as f64 / 1000.0).abs() < 0.2, "{window}");
    assert_eq!(profile["functions"][0]["name"], "pairs");
    assert_eq!(profile["functions"][0]["file"], "app/pairs.py");
    let took = profile["functions"][0]["took"].as_f64().unwrap();
    assert!(took > window * 0.6 && took < window * 0.85, "three quarters of {window}: {took}");
    assert_eq!(profile["functions"][1]["name"], "report");
    assert!(profile["functions"][1]["waited"].as_f64().unwrap() > window * 0.15);
    assert_eq!(profile["coarse"], Value::Null);
    assert_eq!(profile["findings"][0]["kind"], "one-function");
    assert!(profile["findings"][0]["text"].as_str().unwrap().starts_with("`pairs` in `app/pairs.py` is "));

    // What is not the time of one request is refused in words.
    let odd = asked(&state, "api.profile", json!({ "taskId": task_id, "from": to, "to": from })).await.unwrap_err();
    assert!(odd.to_string().contains("of one request"), "{odd}");

    // The same request to the service that runs the base, to set the two profiles against each
    // other. Without a base that is refused with what to do; so is a base that is the task itself.
    let to_base = || json!({ "taskId": task_id, "address": address, "method": "GET", "path": "/report", "base": true });
    let no_base = asked(&state, "api.send", to_base()).await.unwrap_err().to_string();
    assert!(no_base.starts_with("Give the address of a service that runs the base branch"), "{no_base}");
    asked(&state, "api.set", json!({ "taskId": task_id, "base": address })).await.unwrap();
    let same = asked(&state, "api.send", to_base()).await.unwrap_err().to_string();
    assert!(same.starts_with("The base and the task are one service"), "{same}");

    let seen = Arc::new(Mutex::new(Vec::new()));
    let base = counted("base", false, seen.clone()).await;
    asked(&state, "api.set", json!({ "taskId": task_id, "base": base })).await.unwrap();
    let there = asked(&state, "api.send", to_base()).await.unwrap();
    // It was the base that answered: its report has the base's sum, and says where it went.
    assert_eq!(*seen.lock().unwrap(), ["base GET /report"]);
    assert!(there["body"].as_str().unwrap().contains("\"sum\":40"), "{there}");
    assert_eq!(there["sent"]["url"], format!("http://{base}/report"));
    assert!(there["at"]["to"].as_u64().unwrap() > there["at"]["from"].as_u64().unwrap());
    let state_now = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    // What a base that is started by hand has first on its path: the sampler, which is there to be found.
    let folder = state_now["samplerFolder"].as_str().unwrap();
    assert!(std::path::Path::new(folder).join("sitecustomize.py").is_file(), "{folder}");
    core.stop().await.unwrap();
}

/// Asks how the describing of the base stands until it has ended, and gives that answer.
#[cfg(unix)]
async fn described(state: &AppState, task_id: &str) -> Value {
    let mut last = Value::Null;
    for _ in 0..600 {
        last = asked(state, "api.described", json!({ "taskId": task_id })).await.unwrap();
        if last["running"] == false && last["exit"].is_number() {
            return last;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    panic!("it never ended; it stands as {last}");
}

/// A service that describes itself only in its code, and no base that runs: the description of the
/// base is what a command of the project prints in the copy of the base.
#[cfg(unix)]
#[tokio::test]
async fn the_contract_is_compared_with_what_a_command_prints_in_a_copy_of_the_base() {
    let sandbox = Sandbox::new("api-described");
    // The "framework" here is a file the command prints: in the base it is the API as it was.
    let project = git_project(&sandbox);
    std::fs::write(project.join("api.json"), description(false).to_string()).unwrap();
    std::fs::write(project.join("print_api.sh"), "echo 'reading the routes' >&2\ncat api.json\n").unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "The API"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let folder = state.manager.cwd(&task_id).unwrap();
    let fork = git(&folder, &["rev-parse", "HEAD"]);
    // The task's own service describes itself the way the task left it.
    let branch = service(true).await;
    asked(&state, "api.set", json!({ "taskId": task_id, "address": branch })).await.unwrap();

    // With no base that runs there is nothing to compare with yet, and the view says what can be done.
    let alone = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (alone["contract"].clone(), alone["canDescribe"].as_bool(), alone["describedBase"].as_bool()),
        (Value::Null, Some(true), Some(false))
    );
    assert!(
        alone["contractNote"].as_str().unwrap().contains("or press \"Describe the base\""),
        "{}",
        alone["contractNote"]
    );
    assert_eq!(
        alone["settings"]["describeFound"],
        Value::Null,
        "this project has no framework that prints one by itself"
    );
    // Nothing is run for a project that names no command.
    let refused = asked(&state, "api.describe", json!({ "taskId": task_id })).await.unwrap_err();
    assert_eq!(refused.to_string(), "Name the command that prints the description of the API first, under Set up.");

    // The project names it; it runs in the copy of the base, and what it printed is the description of the base.
    asked(&state, "api.set", json!({ "taskId": task_id, "describe": " sh print_api.sh " })).await.unwrap();
    let started = asked(&state, "api.describe", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(started["command"], "sh print_api.sh");
    let ended = described(&state, &task_id).await;
    assert_eq!((ended["exit"].as_u64(), ended["problem"].clone()), (Some(0), Value::Null), "{ended}");
    // What it printed went to a file; what it complained about is what the terminal shows.
    assert_eq!(ended["output"].as_str().map(str::trim), Some("reading the routes"));
    let found = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(found["describedBase"], true);
    assert_eq!(
        found["contract"]["against"],
        format!("the base at {}, as a command of the project prints it", &fork[..7])
    );
    assert_eq!(
        found["contract"]["changes"],
        json!([
            { "operation": "POST /orders", "level": "breaking", "text": "The body now needs `count`",
              "delta": "body · count: — → required",
              "why": "A client written against the base does not send it, so its requests no longer meet the contract." },
            { "operation": "POST /orders", "level": "breaking", "text": "The 201 answer no longer has `total`",
              "delta": "201 · total: number → —", "why": "A client that reads it finds nothing there now." },
            { "operation": "GET /gifts", "level": "safe", "text": "It is new",
              "why": "Only more is offered: a client written against the base works as before." }
        ])
    );
    assert_eq!(ids(&found), ["GET /gifts", "POST /orders", "GET /health"]);
    assert_eq!(found["contractNote"], Value::Null);
    // The copy is the base, not the task: what the task changed in the file is not in it. And a run
    // nobody watched to its end is read by the next look at the API.
    std::fs::write(folder.join("api.json"), description(true).to_string()).unwrap();
    asked(&state, "api.describe", json!({ "taskId": task_id })).await.unwrap();
    let mut again = Value::Null;
    for _ in 0..600 {
        again = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
        if again["describedBase"] == true {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(again["contract"]["changes"].as_array().map(Vec::len), Some(3), "{again}");

    // A command that prints something else, and one that fails, leave nothing to compare with and say why.
    asked(&state, "api.set", json!({ "taskId": task_id, "describe": "echo 'Loading settings'" })).await.unwrap();
    asked(&state, "api.describe", json!({ "taskId": task_id })).await.unwrap();
    let ended = described(&state, &task_id).await;
    assert!(
        ended["problem"].as_str().unwrap().starts_with("What the command printed is not a description of an API"),
        "{ended}"
    );
    let none = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((none["contract"].clone(), none["describedBase"].as_bool()), (Value::Null, Some(false)));
    asked(&state, "api.set", json!({ "taskId": task_id, "describe": "echo 'no module named app' >&2; exit 2" }))
        .await
        .unwrap();
    asked(&state, "api.describe", json!({ "taskId": task_id })).await.unwrap();
    let ended = described(&state, &task_id).await;
    assert_eq!(ended["problem"], "The command ended with code 2. What it said is in its terminal.");
    assert!(ended["output"].as_str().unwrap().contains("no module named app"));

    // A base that runs is still what is compared with, when one is given.
    let base = service(false).await;
    asked(&state, "api.set", json!({ "taskId": task_id, "base": base, "describe": "sh print_api.sh" })).await.unwrap();
    let with_base = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (with_base["contract"]["against"].as_str(), with_base["describedBase"].as_bool()),
        (Some(base.as_str()), Some(false))
    );
    state.terminals.close_all();
}

/// A task without a base branch has no base to describe.
#[cfg(unix)]
#[tokio::test]
async fn a_task_without_a_base_has_no_base_to_describe() {
    let sandbox = Sandbox::new("api-described-none");
    let (state, task_id) = state_with_task(&sandbox).await;
    asked(&state, "api.set", json!({ "taskId": task_id, "describe": "cat api.json" })).await.unwrap();
    let refused = asked(&state, "api.describe", json!({ "taskId": task_id })).await.unwrap_err();
    assert_eq!(refused.to_string(), "This task has no base branch, so there is no base to describe.");
    let state_of = asked(&state, "api.described", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        state_of,
        json!({ "running": false, "termId": null, "exit": null, "output": null, "startedAt": null, "tookMs": null })
    );
    assert!(asked(&state, "api.set", json!({ "taskId": task_id, "describe": "a\nb" })).await.is_err());
}
