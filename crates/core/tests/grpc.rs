//! A task's service that speaks gRPC: what it offers by reflection, a request written as JSON
//! and sent as protobuf, an answer that failed, a stream, and what the task changed.
//!
//! "The service" is the practice one, `ae-mock-agent grpc`: a real server of gRPC over HTTP/2
//! with reflection, started as a program of its own. Nothing outside this computer is asked.

mod common;

use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};

/// The practice service, running. It is stopped when the value is dropped.
struct Practice {
    address: String,
    child: Child,
}

impl Practice {
    /// Starts it on a free port, with the arguments given, and waits until it says where it listens.
    fn start(arguments: &[&str]) -> Practice {
        let mut child = Command::new(mock_agent())
            .arg("grpc")
            .args(arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .spawn()
            .expect("the practice service starts");
        let mut first = String::new();
        BufReader::new(child.stdout.take().expect("its output")).read_line(&mut first).expect("its first line");
        let address = first.trim().strip_prefix("listening on ").expect("where it listens").to_string();
        Practice { address, child }
    }
}

impl Drop for Practice {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

async fn state_with_task(sandbox: &Sandbox) -> (AppState, String) {
    let state = AppState::new(sandbox.manager());
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&project.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (state, task.row.id)
}

fn ids(found: &Value) -> Vec<&str> {
    found["operations"].as_array().unwrap().iter().map(|one| one["id"].as_str().unwrap()).collect()
}

fn example(operation: &Value) -> Value {
    serde_json::from_str(operation["body"]["example"].as_str().unwrap()).unwrap()
}

fn body(answer: &Value) -> Value {
    serde_json::from_str(answer["body"].as_str().unwrap()).unwrap()
}

fn header<'a>(answer: &'a Value, name: &str) -> Option<&'a str> {
    answer["headers"].as_array().unwrap().iter().find(|pair| pair[0] == name).and_then(|pair| pair[1].as_str())
}

#[tokio::test]
async fn a_service_that_speaks_grpc_is_asked_what_it_offers_and_every_method_is_an_operation() {
    let sandbox = Sandbox::new("grpc-offers");
    let (state, task_id) = state_with_task(&sandbox).await;
    let shop = Practice::start(&[]);

    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [shop.address] })).await.unwrap();
    assert_eq!(found["note"], Value::Null, "{}", found["note"]);
    assert_eq!(found["address"], shop.address.as_str());
    assert_eq!(found["source"], json!({ "kind": "grpc", "where": "grpc.reflection.v1" }));
    // The methods of the shop, and none of the service that answered the question itself.
    assert_eq!(
        ids(&found),
        [
            "shop.Orders/GetOrder",
            "shop.Orders/PlaceOrder",
            "shop.Orders/ListOrders",
            "shop.Orders/ImportOrders",
            "shop.Orders/Talk",
            "shop.Orders/CancelOrder"
        ]
    );
    let operations = found["operations"].as_array().unwrap();
    let ways: Vec<&str> = operations.iter().map(|one| one["grpc"].as_str().unwrap()).collect();
    assert_eq!(ways, ["unary", "unary", "server", "client", "both", "unary"]);
    let placing = &operations[1];
    assert_eq!((placing["method"].as_str(), placing["path"].as_str()), (Some("POST"), Some("/shop.Orders/PlaceOrder")));
    assert_eq!(placing["summary"], "Takes shop.NewOrder and gives shop.Order.");
    assert_eq!(operations[2]["summary"], "Takes shop.ListOrdersRequest and gives a stream of shop.Order.");
    assert_eq!(operations[4]["summary"], "Takes a stream of shop.Note and gives a stream of shop.Note.");
    // A request starts from the message the method takes: what is always sent stands empty, a
    // message inside it too, and what may be left out or is one of several is left out.
    assert_eq!(
        example(placing),
        json!({ "sku": "", "count": 0, "to": { "city": "", "street": "" }, "tags": [] }),
        "`note` may be left out, and `card` and `wrap` are one of two"
    );
    assert_eq!(example(&operations[2]), json!({ "state": "STATE_UNKNOWN", "first": 0 }));
    assert!(found["contractNote"].as_str().unwrap().starts_with("To see what this task changes in what the service"));
}

#[tokio::test]
async fn a_request_is_written_as_json_and_the_answer_comes_back_as_json_with_the_status_of_grpc() {
    let sandbox = Sandbox::new("grpc-send");
    let (state, task_id) = state_with_task(&sandbox).await;
    let shop = Practice::start(&[]);
    let send = |method: &str, body: Value, more: Value| {
        let mut params = json!({
            "taskId": task_id, "address": shop.address, "method": "POST", "path": format!("/shop.Orders/{method}"),
            "grpc": true, "body": body.to_string()
        });
        params.as_object_mut().unwrap().extend(more.as_object().cloned().unwrap_or_default());
        params
    };
    // A header kept for the project goes with every request, as metadata.
    asked(&state, "api.set", json!({ "taskId": task_id, "headers": [["Authorization", "Bearer shop-key"]] }))
        .await
        .unwrap();

    // One message asked, one given: the status is the one of gRPC, and the message is JSON.
    let placed = asked(
        &state,
        "api.send",
        send("PlaceOrder", json!({ "sku": "tea-9", "count": 4, "to": { "city": "Oslo" } }), json!({})),
    )
    .await
    .unwrap();
    assert_eq!(
        (placed["status"].as_u64(), placed["reason"].as_str(), placed["kind"].as_str()),
        (Some(0), Some("OK"), Some("json"))
    );
    assert_eq!(
        placed["grpc"],
        json!({ "code": "OK", "message": "", "stream": false, "messages": 1, "cut": null, "listened": 10 })
    );
    assert_eq!(
        body(&placed),
        json!({
            "id": "8", "sku": "tea-9", "count": 4, "state": "OPEN",
            // A whole number of 64 bits is a text in JSON, and a moment is written as people write it.
            "totalCents": "1250", "placed": "2023-11-14T22:13:20Z", "to": { "city": "Oslo", "street": "" }
        }),
        "a field with nothing in it is written too"
    );
    assert_eq!(
        placed["sent"],
        json!({ "method": "POST", "url": format!("http://{}/shop.Orders/PlaceOrder", shop.address) })
    );
    assert!(
        placed["size"].as_u64().unwrap() < placed["body"].as_str().unwrap().len() as u64,
        "the size is of the bytes that came"
    );
    assert!(placed["took"].is_u64() && placed["trace"].is_string());

    // The headers of the answer are the metadata the service sent, and the project's own header went with the request.
    let got = asked(
        &state,
        "api.send",
        send(
            "GetOrder",
            json!({ "id": "7" }),
            json!({ "headers": [["Content-Type", "application/json"], ["X-Trace", "t-1"]] }),
        ),
    )
    .await
    .unwrap();
    assert_eq!(got["reason"], "OK");
    assert_eq!(body(&got)["state"], "PAID");
    assert_eq!(header(&got, "x-served-by"), Some("practice"));
    assert_eq!(header(&got, "x-asked-as"), Some("Bearer shop-key"));

    // A status that is not OK is an answer that failed, with what the service said and what followed it.
    let missing = asked(&state, "api.send", send("GetOrder", json!({ "id": "" }), json!({}))).await.unwrap();
    assert_eq!((missing["status"].as_u64(), missing["reason"].as_str()), (Some(5), Some("NOT_FOUND")));
    assert_eq!(missing["grpc"]["message"], "No order has the id \"\"");
    assert_eq!((missing["body"].as_str(), missing["size"].as_u64()), (Some(""), Some(0)));
    assert_eq!(header(&missing, "x-looked-in"), Some("orders"));
    let refused = asked(&state, "api.send", send("PlaceOrder", json!({}), json!({}))).await.unwrap();
    assert_eq!(
        (refused["reason"].as_str(), refused["grpc"]["message"].as_str()),
        (Some("INVALID_ARGUMENT"), Some("A sku is needed"))
    );

    // Sent many times, the service is asked what the method takes once, and every status that came is said.
    let many = asked(&state, "api.send", send("GetOrder", json!({ "id": "7" }), json!({ "times": 5 }))).await.unwrap();
    assert_eq!(many["runs"].as_array().unwrap().len(), 5);
    assert_eq!(many["statuses"], json!([0]));

    // What cannot be sent is said before anything is sent.
    for (method, body, words) in [
        ("PlaceOrder", "{\"skuu\": \"tea\"}", "The body is not a shop.NewOrder written as JSON"),
        ("PlaceOrder", "{\"count\": \"many\"}", "The body is not a shop.NewOrder written as JSON"),
        ("PlaceOrder", "{\"card\": \"hi\", \"wrap\": true}", "The body is not a shop.NewOrder written as JSON"),
        (
            "ImportOrders",
            "{}",
            "shop.Orders/ImportOrders takes a stream of messages, and a stream cannot be sent from here yet",
        ),
        ("Talk", "{}", "shop.Orders/Talk takes a stream of messages"),
        ("Nothing", "{}", "has no method shop.Orders/Nothing"),
    ] {
        let mut params = send(method, json!({}), json!({}));
        params["body"] = json!(body);
        let error = asked(&state, "api.send", params).await.unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }
    let nowhere =
        json!({ "taskId": task_id, "address": shop.address, "method": "POST", "path": "/shop.Orders", "grpc": true });
    let error = asked(&state, "api.send", nowhere).await.unwrap_err().to_string();
    assert!(error.contains("goes to the path of a method"), "{error}");
}

#[tokio::test]
async fn a_stream_is_read_up_to_a_limit_and_shown_as_a_list() {
    let sandbox = Sandbox::new("grpc-stream");
    let (state, task_id) = state_with_task(&sandbox).await;
    let shop = Practice::start(&[]);
    let list = |first: i64| {
        json!({
            "taskId": task_id, "address": shop.address, "method": "POST", "path": "/shop.Orders/ListOrders",
            "grpc": true, "body": json!({ "state": "PAID", "first": first }).to_string()
        })
    };

    let few = asked(&state, "api.send", list(3)).await.unwrap();
    assert_eq!((few["reason"].as_str(), few["cut"].as_bool()), (Some("OK"), Some(false)));
    assert_eq!(
        few["grpc"],
        json!({ "code": "OK", "message": "", "stream": true, "messages": 3, "cut": null, "listened": 10 })
    );
    let orders = body(&few);
    assert_eq!(orders.as_array().unwrap().len(), 3);
    assert_eq!((orders[2]["id"].as_str(), orders[2]["state"].as_str()), (Some("3"), Some("PAID")));

    // More messages than are shown: the stream is left, and no status is made up for it.
    let long = asked(&state, "api.send", list(500)).await.unwrap();
    assert_eq!(
        long["grpc"],
        json!({ "code": null, "message": "", "stream": true, "messages": 200, "cut": "count", "listened": 10 })
    );
    assert_eq!((long["reason"].as_str(), long["cut"].as_bool()), (Some(""), Some(true)));
    assert_eq!(body(&long).as_array().unwrap().len(), 200);
    // The service is still there for the next request.
    assert_eq!(asked(&state, "api.send", list(1)).await.unwrap()["grpc"]["messages"], 1);
}

#[tokio::test]
async fn the_older_name_of_reflection_is_asked_too_and_a_service_without_reflection_is_said_to_have_none() {
    let sandbox = Sandbox::new("grpc-reflection");
    let (state, task_id) = state_with_task(&sandbox).await;

    // Many servers still answer only to the older name.
    let older = Practice::start(&["--reflection", "v1alpha"]);
    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [older.address] })).await.unwrap();
    assert_eq!(found["source"], json!({ "kind": "grpc", "where": "grpc.reflection.v1alpha" }));
    assert_eq!(ids(&found).len(), 6);
    let send = json!({
        "taskId": task_id, "address": older.address, "method": "POST", "path": "/shop.Orders/GetOrder",
        "grpc": true, "body": "{\"id\": \"7\"}"
    });
    assert_eq!(asked(&state, "api.send", send).await.unwrap()["reason"], "OK");

    // A service that keeps reflection off speaks gRPC all the same: that is said, and not "nothing answers".
    let mute = Practice::start(&["--reflection", "none"]);
    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [mute.address] })).await.unwrap();
    assert_eq!(found["source"], Value::Null);
    assert_eq!(found["address"], mute.address.as_str());
    assert_eq!(
        found["note"],
        format!(
            "The service at {} speaks gRPC and does not answer the reflection question (UNIMPLEMENTED), so its methods \
             cannot be listed. Turn reflection on in the service: files of .proto are not read yet.",
            mute.address
        )
    );
    let send = json!({
        "taskId": task_id, "address": mute.address, "method": "POST", "path": "/shop.Orders/GetOrder",
        "grpc": true, "body": "{}"
    });
    let error = asked(&state, "api.send", send).await.unwrap_err().to_string();
    assert!(error.contains("did not say what shop.Orders takes (UNIMPLEMENTED)"), "{error}");

    // And where nothing listens, nothing is said to speak gRPC.
    let gone = mute.address.clone();
    drop(mute);
    let found = asked(&state, "api.get", json!({ "taskId": task_id, "guess": [gone] })).await.unwrap();
    assert!(found["note"].as_str().unwrap().starts_with("Nothing answers at"), "{}", found["note"]);
    let send =
        json!({ "taskId": task_id, "address": gone, "method": "POST", "path": "/shop.Orders/GetOrder", "grpc": true });
    let error = asked(&state, "api.send", send).await.unwrap_err().to_string();
    assert!(error.starts_with("Nothing answers at"), "{error}");
}

#[tokio::test]
async fn what_the_task_changed_is_compared_with_a_service_that_runs_the_base() {
    let sandbox = Sandbox::new("grpc-base");
    let (state, task_id) = state_with_task(&sandbox).await;
    let (base, branch) = (Practice::start(&["--base"]), Practice::start(&[]));
    asked(&state, "api.set", json!({ "taskId": task_id, "address": branch.address, "base": base.address }))
        .await
        .unwrap();

    let found = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(found["contractNote"], Value::Null, "{}", found["contractNote"]);
    assert_eq!(found["contract"]["against"], base.address.as_str());
    let said: Vec<(&str, &str, &str)> = found["contract"]["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| (one["operation"].as_str().unwrap(), one["level"].as_str().unwrap(), one["text"].as_str().unwrap()))
        .collect();
    assert_eq!(
        said,
        [
            ("message shop.Order", "breaking", "`total` is gone"),
            ("enum shop.State", "careful", "It can now be `SENT`"),
            ("shop.Orders/CancelOrder", "safe", "It is new"),
            ("message shop.NewOrder", "safe", "`count` is new")
        ]
    );
    // A change of a message is said once, and every method that takes or gives the message is told of it.
    assert_eq!(found["contract"]["touches"]["shop.Orders/GetOrder"], json!(["message shop.Order", "enum shop.State"]));
    assert_eq!(
        found["contract"]["touches"]["shop.Orders/PlaceOrder"],
        json!(["message shop.NewOrder", "message shop.Order", "enum shop.State"])
    );
    assert_eq!(found["contract"]["touches"]["shop.Orders/Talk"], Value::Null);
    // What the task touched comes first.
    let marks: Vec<(&str, Option<&str>)> = found["operations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| (one["id"].as_str().unwrap(), one["change"].as_str()))
        .collect();
    assert_eq!(
        marks,
        [
            ("shop.Orders/GetOrder", Some("changed")),
            ("shop.Orders/PlaceOrder", Some("changed")),
            ("shop.Orders/ListOrders", Some("changed")),
            ("shop.Orders/ImportOrders", Some("changed")),
            ("shop.Orders/CancelOrder", Some("new")),
            ("shop.Orders/Talk", None)
        ]
    );

    // A base that speaks no gRPC is said in words.
    let nowhere = base.address.clone();
    drop(base);
    let alone = asked(&state, "api.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(alone["contract"], Value::Null);
    assert_eq!(alone["contractNote"], format!("Nothing answers in gRPC at {nowhere}, where the base should run"));
}
