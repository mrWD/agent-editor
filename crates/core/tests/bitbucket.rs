//! Bitbucket, from connecting it to a request that is merged.
//!
//! Bitbucket is stood in for by a small server of the test's own, which answers as Bitbucket Cloud
//! does to an e-mail with its token (under `/2.0`) and as a company's own Data Center does to a token
//! alone (under `/rest`). The two have nothing in common there either. No real Bitbucket is asked.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use common::*;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

/// "ann@example.com:good" as a name and a password are sent.
const CLOUD: &str = "Basic YW5uQGV4YW1wbGUuY29tOmdvb2Q=";
/// A token of a company's own server.
const OWN: &str = "Bearer good";

#[derive(Default)]
struct Desk {
    origin: String,
    /// The request, once it is opened: what was sent to open it, and what became of it since.
    opened: Option<Value>,
    state: &'static str,
    draft: bool,
    approved: bool,
    /// Whoever holds the request until more people approve it.
    held: bool,
    /// The step that waits for a person was told to go on.
    went_on: bool,
    /// How often the request was looked at since it was asked to merge: the merge takes a while.
    merging: Option<u32>,
    /// What was asked: the way, the place with its question, and what was sent.
    asked: Vec<String>,
}

type Shared = Arc<Mutex<Desk>>;

fn say(status: StatusCode, body: Value) -> Response {
    (status, axum::Json(body)).into_response()
}

fn page(values: Vec<Value>) -> Response {
    say(StatusCode::OK, json!({ "values": values, "isLastPage": true }))
}

async fn answer(State(desk): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let mut desk = desk.lock().unwrap();
    let question = uri.query().unwrap_or_default().to_string();
    let sent: Value = serde_json::from_slice(&body).unwrap_or_default();
    desk.asked.push(format!("{method} {}?{question} {sent}", uri.path()));
    let who = headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default().to_string();
    if let Some(place) = uri.path().strip_prefix("/2.0/") {
        return match who == CLOUD {
            true => cloud(&mut desk, method.as_str(), place, &question, sent),
            false => StatusCode::UNAUTHORIZED.into_response(),
        };
    }
    if who != OWN {
        return say(StatusCode::UNAUTHORIZED, json!({ "errors": [{ "message": "Authentication failed." }] }));
    }
    let place = uri.path().strip_prefix("/rest/").unwrap_or_default().to_string();
    let mut answer = own(&mut desk, method.as_str(), &place, sent);
    answer.headers_mut().insert("X-AUSERNAME", "ann.lee".parse().unwrap());
    answer
}

// ----- the cloud -----

fn cloud_request(desk: &Desk) -> Value {
    let opened = desk.opened.clone().unwrap_or_default();
    json!({
        "id": 7, "title": opened["title"], "state": desk.state, "draft": desk.draft,
        "summary": { "raw": opened["description"] },
        "author": { "display_name": "Bob Ray", "uuid": "{bob}" },
        "source": { "branch": opened["source"]["branch"], "commit": { "hash": "abcdef012345" }, "repository": { "full_name": "acme/shop" } },
        "destination": { "branch": { "name": opened["destination"]["branch"]["name"], "merge_strategies": ["merge_commit", "squash"] },
            "repository": { "full_name": "acme/shop" } },
        "participants": if desk.approved { json!([{ "user": { "uuid": "{ann}", "display_name": "Ann Lee" }, "approved": true, "state": "approved",
            "participated_on": "2026-11-12T12:00:00+00:00" }]) } else { json!([]) },
        "reviewers": [{ "display_name": "Ann Lee" }],
        "links": { "html": { "href": "https://bitbucket.org/acme/shop/pull-requests/7" } },
        "created_on": "2026-11-12T08:00:00+00:00", "updated_on": "2026-11-12T09:00:00+00:00",
    })
}

fn cloud(desk: &mut Desk, way: &str, place: &str, question: &str, sent: Value) -> Response {
    if place == "user" {
        return say(StatusCode::OK, json!({ "uuid": "{ann}", "display_name": "Ann Lee" }));
    }
    let Some(place) = place.strip_prefix("repositories/acme/shop/") else {
        return say(StatusCode::NOT_FOUND, json!({ "type": "error", "error": { "message": "Repository not found" } }));
    };
    let steps = "pipelines/%7B0a-1%7D/steps";
    match (way, place) {
        ("GET", "pullrequests") => {
            // The branch is asked for by name, and in every state it may be in.
            let of_branch = question.contains("q=source.branch.name") && question.contains("state=MERGED");
            assert!(of_branch || question.contains("state=OPEN"), "{question}");
            page(desk.opened.is_some().then(|| cloud_request(desk)).into_iter().collect())
        }
        ("POST", "pullrequests") => {
            (desk.opened, desk.state) = (Some(sent), "OPEN");
            say(StatusCode::CREATED, cloud_request(desk))
        }
        ("GET", "pullrequests/7") => {
            if let Some(looks) = &mut desk.merging {
                *looks += 1;
                if *looks > 1 {
                    desk.state = "MERGED";
                }
            }
            say(StatusCode::OK, cloud_request(desk))
        }
        ("PUT", "pullrequests/7") => {
            desk.draft = sent["draft"] == true;
            say(StatusCode::OK, cloud_request(desk))
        }
        ("GET", "pullrequests/7/statuses") => page(vec![
            json!({ "key": "unit", "name": "unit", "state": "FAILED", "updated_on": "2026-11-12T09:00:00+00:00" }),
            json!({ "key": "unit", "name": "unit", "state": "SUCCESSFUL", "updated_on": "2026-11-12T10:00:00+00:00" }),
        ]),
        ("GET", "pullrequests/7/mergeability/checks") => page(vec![
            json!({ "type": "git_mergeability_check", "status": "PASSED", "reason": "clean", "blocking": false }),
            json!({ "type": "standard_merge_check", "blocking": desk.held, "check": { "kind": "minimum_approvals" } }),
        ]),
        ("GET", "pullrequests/7/comments") if !question.contains("page=2") => {
            // In two pages, to see that the second is asked for where Bitbucket says it is.
            let next = format!("{}/2.0/repositories/acme/shop/pullrequests/7/comments?page=2", desk.origin);
            let settled = json!({ "id": 1, "content": { "raw": "Settled" }, "inline": { "path": "a.ts", "to": 1 }, "resolution": { "type": "x" } });
            say(StatusCode::OK, json!({ "values": [settled], "next": next }))
        }
        ("GET", "pullrequests/7/comments") => page(vec![
            json!({ "id": 2, "content": { "raw": "Why five?" }, "user": { "display_name": "Bob Ray" }, "inline": { "path": "limit.txt", "to": 1 },
                "created_on": "2026-11-12T11:00:00+00:00", "links": { "html": { "href": "https://bitbucket.org/c/2" } } }),
            json!({ "id": 3, "content": { "raw": "Yes, why?" }, "parent": { "id": 2 }, "inline": { "path": "limit.txt", "to": 1 } }),
            json!({ "id": 4, "content": { "raw": "Looks good" }, "user": { "display_name": "Cy" } }),
        ]),
        ("POST", "pullrequests/7/comments") => say(StatusCode::CREATED, json!({ "id": 5 })),
        ("POST", "pullrequests/7/approve") => {
            desk.approved = true;
            say(StatusCode::OK, json!({}))
        }
        ("DELETE", "pullrequests/7/approve") => {
            desk.approved = false;
            StatusCode::NO_CONTENT.into_response()
        }
        ("POST", "pullrequests/7/merge") if desk.held => {
            say(StatusCode::BAD_REQUEST, json!({ "error": { "message": "Two approvals are needed." } }))
        }
        ("POST", "pullrequests/7/merge") => {
            desk.merging = Some(0);
            let task = format!("{}/2.0/repositories/acme/shop/pullrequests/7/merge/task-status/9", desk.origin);
            (StatusCode::ACCEPTED, [("location", task)]).into_response()
        }
        ("GET", "pullrequests/7/merge/task-status/9") => say(StatusCode::OK, json!({ "task_status": "PENDING" })),
        ("GET", "pipelines") => page(vec![json!({
            "uuid": "{0a-1}", "build_number": 12,
            "state": { "name": "IN_PROGRESS", "stage": { "name": if desk.went_on { "RUNNING" } else { "PAUSED" } } },
            "target": { "type": "pipeline_ref_target", "ref_name": "x", "commit": { "hash": "abcdef0123456789" }, "selector": { "type": "default" } }
        })]),
        ("POST", "pipelines") => say(StatusCode::CREATED, json!({ "uuid": "{0a-2}" })),
        ("GET", place) if place == steps => {
            let deploy = if desk.went_on {
                json!({ "name": "IN_PROGRESS" })
            } else {
                json!({ "name": "PENDING", "stage": { "name": "PAUSED" } })
            };
            page(vec![
                json!({ "uuid": "{b-1}", "name": "Test", "state": { "name": "COMPLETED", "result": { "name": "SUCCESSFUL" } } }),
                json!({ "uuid": "{b-2}", "name": "Deploy", "state": deploy }),
            ])
        }
        ("POST", place) if place == format!("{steps}/%7Bb-2%7D/start") => {
            desk.went_on = true;
            say(StatusCode::ACCEPTED, json!({}))
        }
        ("POST", "pipelines/%7B0a-1%7D/stopPipeline") => StatusCode::NO_CONTENT.into_response(),
        _ => panic!("the cloud was asked for something it does not have: {way} {place}?{question}"),
    }
}

// ----- a company's own -----

fn own_request(desk: &Desk) -> Value {
    let opened = desk.opened.clone().unwrap_or_default();
    let end = |name: &str| {
        let id = opened[name]["id"].as_str().unwrap_or_default().to_string();
        json!({ "id": id, "displayId": id.trim_start_matches("refs/heads/"), "latestCommit": "abcdef0123456789",
            "repository": { "slug": "web", "project": { "key": "SHOP" } } })
    };
    json!({
        "id": 7, "version": 3, "title": opened["title"], "description": opened["description"], "state": desk.state, "draft": desk.draft,
        "createdDate": 1_794_470_400_000_u64, "updatedDate": 1_794_474_000_000_u64,
        "fromRef": end("fromRef"), "toRef": end("toRef"),
        "author": { "user": { "name": "bob", "slug": "bob", "displayName": "Bob Ray" } },
        "reviewers": [{ "user": { "name": "ann.lee", "slug": "ann-lee", "displayName": "Ann Lee" },
            "status": if desk.approved { "APPROVED" } else { "UNAPPROVED" }, "approved": desk.approved }],
        "links": { "self": [{ "href": "https://bitbucket.acme.com/projects/SHOP/repos/web/pull-requests/7" }] },
    })
}

fn own(desk: &mut Desk, way: &str, place: &str, sent: Value) -> Response {
    let commit = "abcdef0123456789";
    if place == "api/latest/users" {
        return page(vec![json!({ "name": "ann.lee", "slug": "ann-lee", "displayName": "Ann Lee" })]);
    }
    if place == format!("build-status/latest/commits/stats/{commit}") {
        return say(
            StatusCode::OK,
            json!({ "successful": 2, "failed": 1, "inProgress": 0, "cancelled": 0, "unknown": 0 }),
        );
    }
    if place == format!("build-status/latest/commits/{commit}") {
        return page(vec![
            json!({ "key": "web-unit", "name": "Unit tests", "state": "FAILED", "url": "https://jenkins.acme.com/1" }),
            json!({ "key": "web-lint", "state": "SUCCESSFUL", "url": "https://jenkins.acme.com/2" }),
        ]);
    }
    if place == "branch-utils/latest/projects/shop/repos/web/branches" {
        assert_eq!(way, "DELETE");
        return StatusCode::NO_CONTENT.into_response();
    }
    let Some(place) = place.strip_prefix("api/latest/projects/shop/repos/web/") else {
        let said = "Project shop does not exist.";
        return say(StatusCode::NOT_FOUND, json!({ "errors": [{ "message": said }] }));
    };
    match (way, place) {
        ("GET", "commits") => page(vec![json!({ "id": commit })]),
        ("GET", "pull-requests") => page(desk.opened.is_some().then(|| own_request(desk)).into_iter().collect()),
        ("POST", "pull-requests") => {
            (desk.opened, desk.state) = (Some(sent), "OPEN");
            say(StatusCode::CREATED, own_request(desk))
        }
        ("GET", "pull-requests/7") => say(StatusCode::OK, own_request(desk)),
        ("PUT", "pull-requests/7") => {
            desk.draft = sent["draft"] == true;
            say(StatusCode::OK, own_request(desk))
        }
        ("GET", "pull-requests/7/merge") => {
            say(StatusCode::OK, json!({ "canMerge": true, "conflicted": false, "vetoes": [] }))
        }
        ("GET", "pull-requests/7/activities") => page(vec![json!({
            "action": "COMMENTED", "commentAction": "ADDED", "commentAnchor": { "path": "limit.txt", "line": 1 },
            "comment": { "id": 2, "text": "Why five?", "createdDate": 1_794_474_000_000_u64, "author": { "displayName": "Bob Ray" } }
        })]),
        ("POST", "pull-requests/7/comments") => say(StatusCode::CREATED, json!({ "id": 5 })),
        ("PUT", "pull-requests/7/participants/ann-lee") => {
            desk.approved = sent["status"] == "APPROVED";
            say(StatusCode::OK, json!({}))
        }
        ("POST", "pull-requests/7/merge") if desk.held => say(
            StatusCode::CONFLICT,
            json!({ "errors": [{ "message": "The merge is held.", "vetoes": [{ "summaryMessage": "Two approvals are needed." }] }] }),
        ),
        ("POST", "pull-requests/7/merge") => {
            desk.state = "MERGED";
            say(StatusCode::OK, own_request(desk))
        }
        _ => panic!("the server was asked for something it does not have: {way} {place}"),
    }
}

// ----- the tests -----

async fn fake_bitbucket() -> (String, Shared) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let desk: Shared = Arc::new(Mutex::new(Desk { origin: origin.clone(), ..Desk::default() }));
    let app = Router::new().fallback(answer).with_state(desk.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (origin, desk)
}

/// What was changed there: the way and the place, with what was sent, in the order it was asked for.
fn changes(desk: &Shared) -> Vec<String> {
    let asked = desk.lock().unwrap().asked.clone();
    let changed = asked.into_iter().filter(|line| !line.starts_with("GET "));
    changed.map(|line| line.replace("repositories/acme/shop/", "").replace("projects/shop/repos/web/", "")).collect()
}

async fn ask(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

async fn done(state: &AppState, method: &str, params: Value) -> Value {
    ask(state, method, params).await.unwrap_or_else(|error| panic!("{method}: {error:#}"))
}

async fn refused(state: &AppState, method: &str, params: Value) -> String {
    ask(state, method, params).await.unwrap_err().to_string()
}

/// A task in a project whose remote is `address`, with a commit to be merged. Its pushes go to a folder beside it.
async fn task_with_a_commit(sandbox: &Sandbox, state: &AppState, address: &str) -> (String, String) {
    let repo = git_project(sandbox);
    let bare = sandbox.0.join("remote.git");
    git(&repo, &["init", "-q", "--bare", &bare.to_string_lossy()]);
    git(&repo, &["remote", "add", "origin", address]);
    git(&repo, &["config", &format!("url.{}.insteadOf", bare.to_string_lossy()), address]);
    let project = done(state, "projects.add", json!({ "path": repo.to_string_lossy() })).await;
    let project = project["id"].as_str().or(project["project"]["id"].as_str()).unwrap().to_string();
    let mut events = state.manager.subscribe();
    let task =
        done(state, "tasks.create", json!({ "projectId": project, "agentId": "mock", "text": "Limit logins" })).await;
    let id = task["id"].as_str().or(task["task"]["id"].as_str()).unwrap().to_string();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    let cwd = state.manager.task(&id).unwrap().row.cwd;
    std::fs::write(Path::new(&cwd).join("limit.txt"), "five\n").unwrap();
    let commit = json!({ "taskId": id, "message": "Limit logins", "picks": [{ "path": "limit.txt" }] });
    done(state, "git.commit", commit).await;
    (project, id)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_goes_from_its_commit_to_a_merge_on_bitbucket_cloud() {
    let sandbox = Sandbox::new("bitbucket-cloud");
    let (origin, desk) = fake_bitbucket().await;
    let state = AppState::new(sandbox.manager_with(no_services()));
    let (project, task) = task_with_a_commit(&sandbox, &state, "git@bitbucket.org:acme/shop.git").await;
    let of_task = || json!({ "taskId": task });

    // Before: it is known where the project lives, and said that nobody is connected there. It has no
    // issues of its own, and that is no fault.
    assert_eq!(
        refused(&state, "mr.get", of_task()).await,
        "Bitbucket is not connected at bitbucket.org, where this project lives."
    );
    let listed = done(&state, "issues.list", json!({})).await["projects"][0].clone();
    assert_eq!(
        (listed["source"].as_str(), listed["label"].as_str(), listed["host"].as_str(), &listed["problem"]),
        (Some("bitbucket"), Some("Bitbucket acme/shop"), Some("bitbucket"), &Value::Null)
    );
    assert!(state.manager.setup_report().contains("- Bitbucket: not connected."));

    // A token it does not take is not kept; the one it takes never comes back.
    let typed = |token: &str| json!({ "url": origin, "email": " ann@example.com ", "token": token });
    let said = refused(&state, "integrations.connectBitbucket", typed("wrong")).await;
    assert!(said.starts_with("Bitbucket did not accept the e-mail and the token."), "{said}");
    let status = async || done(&state, "integrations.status", json!({})).await["bitbucket"].clone();
    assert_eq!(status().await, json!({ "connected": false, "url": null, "name": null }));
    let mut events = state.manager.subscribe();
    let connected = done(&state, "integrations.connectBitbucket", typed(" good ")).await;
    assert_eq!(connected, json!({ "connected": true, "url": origin, "name": "Ann Lee" }));
    assert_eq!(status().await, connected);
    let mut told = Vec::new();
    while let Ok(event) = events.try_recv() {
        told.push(event["event"].as_str().unwrap_or_default().to_string());
    }
    assert!(told.contains(&"tools.changed".into()), "the cards that could not ask look again: {told:?}");

    // The request is opened for the pushed branch.
    let before = done(&state, "mr.get", of_task()).await;
    assert_eq!(
        before["host"],
        json!({ "kind": "bitbucket", "name": "Bitbucket", "word": "pull request", "slug": "acme/shop" })
    );
    assert_eq!(before["request"], Value::Null);
    let opened =
        done(&state, "mr.create", json!({ "taskId": task, "title": "Limit logins", "body": "Five a minute." })).await;
    let request = &opened["request"];
    assert_eq!((request["number"].as_u64(), request["state"].as_str()), (Some(7), Some("open")));
    assert_eq!((request["mergeable"].as_bool(), request["checks"]["state"].as_str()), (Some(true), Some("passed")));
    let sent = desk.lock().unwrap().opened.clone().unwrap();
    let branch = state.manager.task(&task).unwrap().row.branch.unwrap();
    assert_eq!(sent["source"]["branch"]["name"], branch.as_str());
    assert_eq!(
        (sent["destination"]["branch"]["name"].as_str(), sent["description"].as_str()),
        (Some("main"), Some("Five a minute."))
    );
    assert!(git(&sandbox.0.join("remote.git"), &["branch", "--list", &branch]).contains(&branch), "it was pushed");

    // Its pipeline waits at a step for a person, who lets it go on from here.
    let ran = done(&state, "ci.get", of_task()).await;
    let run = &ran["pipeline"]["runs"][0];
    assert_eq!(
        (ran["host"].as_str(), run["name"].as_str(), run["state"].as_str()),
        (Some("Bitbucket"), Some("Pipeline #12"), Some("manual"))
    );
    assert_eq!((run["jobs"][1]["name"].as_str(), run["jobs"][1]["state"].as_str()), (Some("Deploy"), Some("manual")));
    let can = &ran["can"];
    assert_eq!(
        (&can["runNew"], &can["playJob"], &can["cancelRun"], &can["retryFailed"]),
        (&json!(true), &json!(true), &json!(true), &json!(false))
    );
    let after = done(&state, "ci.startWaiting", of_task()).await;
    assert_eq!(after["started"]["started"], json!(["Deploy"]));
    assert_eq!(after["pipeline"]["state"], "running");
    let act = |what: &str, id: &str| json!({ "taskId": task, "what": what, "id": id, "name": "Pipeline #12" });
    done(&state, "ci.act", act("cancelRun", run["id"].as_str().unwrap())).await;
    done(&state, "ci.act", act("runNew", "")).await;
    assert!(refused(&state, "ci.act", act("cancelRun", "../../x")).await.contains("not the id"));
    assert!(refused(&state, "ci.act", act("retryJob", "0a-1:b-1")).await.contains("open the pipeline on Bitbucket"));

    // Of the comments only the one about a line that nobody settled is listed, and it is answered in its thread.
    let comments = done(&state, "mr.comments", of_task()).await["comments"].clone();
    assert_eq!(comments.as_array().unwrap().len(), 1, "{comments}");
    assert_eq!(
        (comments[0]["id"].as_str(), comments[0]["path"].as_str(), comments[0]["line"].as_u64()),
        (Some("2"), Some("limit.txt"), Some(1))
    );
    done(&state, "mr.reply", json!({ "taskId": task, "commentId": "2", "body": "It is enough." })).await;
    let detail = done(&state, "mr.detail", of_task()).await;
    assert_eq!(
        (detail["source"].as_str(), detail["key"].as_str(), detail["body"].as_str()),
        (Some("bitbucket"), Some("#7"), Some("Five a minute."))
    );
    assert_eq!(detail["notes"].as_array().unwrap().len(), 4);

    // Bob opened it, so Ann may approve it, and take that back.
    let approval = async || done(&state, "mr.approval", of_task()).await["approval"].clone();
    assert_eq!(approval().await, json!({ "by": [], "mine": false, "canApprove": true, "canTakeBack": false }));
    done(&state, "mr.approve", of_task()).await;
    assert_eq!(approval().await, json!({ "by": ["Ann Lee"], "mine": true, "canApprove": false, "canTakeBack": true }));
    assert_eq!(done(&state, "mr.get", json!({ "taskId": task, "fresh": true })).await["request"]["review"], "approved");
    done(&state, "mr.approve", json!({ "taskId": task, "approve": false })).await;
    assert_eq!(done(&state, "mr.ready", json!({ "taskId": task, "ready": false })).await["request"]["draft"], true);
    done(&state, "mr.ready", json!({ "taskId": task, "ready": true })).await;

    // A new task can start from it.
    let from = done(&state, "projects.requests", json!({ "projectId": project })).await;
    assert_eq!(
        (from["requests"][0]["name"].as_str(), from["requests"][0]["taskId"].as_str()),
        (Some("PR #7"), Some(task.as_str()))
    );

    // The token is not told to anybody, and is there again when the core is started anew.
    assert!(!format!("{connected}{}", state.manager.setup_report()).contains("good"));
    {
        let again = AppState::new(sandbox.manager_with(no_services()));
        assert_eq!(done(&again, "mr.get", of_task()).await["request"]["number"], 7);
    }

    // Why it does not merge is said in Bitbucket's words; then it merges, which takes it a while.
    desk.lock().unwrap().held = true;
    let merge = json!({ "taskId": task, "squash": true, "deleteBranch": true, "archive": false });
    assert_eq!(refused(&state, "mr.merge", merge.clone()).await, "Bitbucket refused: Two approvals are needed.");
    desk.lock().unwrap().held = false;
    assert_eq!(done(&state, "mr.merge", merge).await["request"]["state"], "merged");
    assert_eq!(desk.lock().unwrap().state, "MERGED", "it was waited for");

    let changed = changes(&desk);
    let squashed = r#"POST /2.0/pullrequests/7/merge? {"close_source_branch":true,"merge_strategy":"squash"}"#;
    let expected = [
        r#"POST /2.0/pipelines/%7B0a-1%7D/steps/%7Bb-2%7D/start? null"#.to_string(),
        r#"POST /2.0/pipelines/%7B0a-1%7D/stopPipeline? null"#.into(),
        format!(
            r#"POST /2.0/pipelines? {{"target":{{"ref_name":"{branch}","ref_type":"branch","type":"pipeline_ref_target"}}}}"#
        ),
        r#"POST /2.0/pullrequests/7/comments? {"content":{"raw":"It is enough."},"parent":{"id":2}}"#.into(),
        r#"POST /2.0/pullrequests/7/approve? null"#.into(),
        r#"DELETE /2.0/pullrequests/7/approve? null"#.into(),
        r#"PUT /2.0/pullrequests/7? {"draft":true,"title":"Limit logins"}"#.into(),
        r#"PUT /2.0/pullrequests/7? {"draft":false,"title":"Limit logins"}"#.into(),
        squashed.into(),
        squashed.into(),
    ];
    assert_eq!(changed[1..], expected);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_goes_from_its_commit_to_a_merge_on_a_bitbucket_of_the_companys_own() {
    let sandbox = Sandbox::new("bitbucket-own");
    let (origin, desk) = fake_bitbucket().await;
    let state = AppState::new(sandbox.manager_with(no_services()));
    let address = "ssh://git@bitbucket.acme.com:7999/shop/web.git";
    let (_, task) = task_with_a_commit(&sandbox, &state, address).await;
    let of_task = || json!({ "taskId": task });

    let branch = state.manager.task(&task).unwrap().row.branch.unwrap();

    // One that is another company's is not asked about this project.
    assert_eq!(
        refused(&state, "mr.get", of_task()).await,
        "Bitbucket is not connected at bitbucket.acme.com, where this project lives."
    );
    let wrong = refused(&state, "integrations.connectBitbucket", json!({ "url": origin, "token": "wrong" })).await;
    assert!(wrong.starts_with("Bitbucket did not accept the token."), "{wrong}");
    let connected = done(
        &state,
        "integrations.connectBitbucket",
        json!({ "url": format!("{origin}/projects/SHOP"), "token": "good" }),
    )
    .await;
    assert_eq!(connected, json!({ "connected": true, "url": origin, "name": "Ann Lee" }));

    done(&state, "mr.create", json!({ "taskId": task, "title": "Limit logins", "body": "Five a minute." })).await;
    let request = done(&state, "mr.get", of_task()).await["request"].clone();
    assert_eq!((request["state"].as_str(), request["mergeable"].as_bool()), (Some("open"), Some(true)));
    assert_eq!(request["checks"], json!({ "state": "failed", "passed": 2, "failed": 1, "pending": 0 }));

    // What other services say of their builds is shown, each leading to it; nothing is done to them from here.
    let ran = done(&state, "ci.get", of_task()).await;
    let run = &ran["pipeline"]["runs"][0];
    assert_eq!((run["name"].as_str(), run["state"].as_str()), (Some("Builds"), Some("failed")));
    assert_eq!(
        (run["jobs"][0]["name"].as_str(), run["jobs"][0]["url"].as_str()),
        (Some("Unit tests"), Some("https://jenkins.acme.com/1"))
    );
    assert!(ran["can"].as_object().unwrap().values().all(|can| can == false), "{}", ran["can"]);

    let comments = done(&state, "mr.comments", of_task()).await["comments"].clone();
    assert_eq!(comments[0]["url"], format!("{origin}/projects/shop/repos/web/pull-requests/7/overview?commentId=2"));
    done(&state, "mr.reply", json!({ "taskId": task, "commentId": "2", "body": "It is enough." })).await;
    done(&state, "mr.approve", of_task()).await;
    assert_eq!(done(&state, "mr.approval", of_task()).await["approval"]["mine"], true);
    done(&state, "mr.ready", json!({ "taskId": task, "ready": false })).await;
    desk.lock().unwrap().held = true;
    let merge = json!({ "taskId": task, "squash": true, "deleteBranch": true, "archive": false });
    assert_eq!(
        refused(&state, "mr.merge", merge.clone()).await,
        "Bitbucket refused: The merge is held. Two approvals are needed."
    );
    desk.lock().unwrap().held = false;
    done(&state, "mr.merge", merge).await;

    let place = "/rest/api/latest/pull-requests/7";
    let merged = format!(r#"POST {place}/merge?version=3 {{"strategyId":"squash","version":3}}"#);
    assert_eq!(
        changes(&desk),
        [
            format!(
                r#"POST /rest/api/latest/pull-requests? {{"description":"Five a minute.","fromRef":{{"id":"refs/heads/{branch}"}},"title":"Limit logins","toRef":{{"id":"refs/heads/main"}}}}"#
            ),
            format!(r#"POST {place}/comments? {{"parent":{{"id":2}},"text":"It is enough."}}"#),
            format!(r#"PUT {place}/participants/ann-lee? {{"status":"APPROVED"}}"#),
            format!(
                r#"PUT {place}? {{"description":"Five a minute.","draft":true,"reviewers":[{{"user":{{"name":"ann.lee"}}}}],"title":"Limit logins","version":3}}"#
            ),
            merged.clone(),
            merged,
            format!(r#"DELETE /rest/branch-utils/latest/branches? {{"dryRun":false,"name":"refs/heads/{branch}"}}"#),
        ]
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_repository_bitbucket_does_not_know_is_said_in_a_sentence() {
    let sandbox = Sandbox::new("bitbucket-unknown");
    let (origin, _) = fake_bitbucket().await;
    let state = AppState::new(sandbox.manager_with(no_services()));
    let (_, task) = task_with_a_commit(&sandbox, &state, "https://bitbucket.org/acme/other.git").await;
    let typed = json!({ "url": origin, "email": "ann@example.com", "token": "good" });
    done(&state, "integrations.connectBitbucket", typed).await;
    let said = refused(&state, "mr.get", json!({ "taskId": task })).await;
    assert!(said.starts_with("Bitbucket knows no repository acme/other that this account can see."), "{said}");

    // Forgotten, it is asked no more, and the card says what is wanted again.
    done(&state, "integrations.forgetBitbucket", json!({})).await;
    assert_eq!(done(&state, "integrations.status", json!({})).await["bitbucket"]["connected"], false);
    let said = refused(&state, "mr.get", json!({ "taskId": task, "fresh": true })).await;
    assert!(said.starts_with("Bitbucket is not connected at bitbucket.org"), "{said}");
}
