//! Errors from Sentry as tasks.
//!
//! "Sentry" is a small server of the test's own that answers as Sentry does:
//! it takes one token that was made by hand, and signs in through the browser
//! as the real one is documented to. The real one is never reached, and the
//! practice agent takes the tasks.

mod common;

use ae_core::server::{AppState, dispatch};
use axum::Router;
use axum::extract::{Path, RawQuery};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post};
use common::*;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use tokio::net::TcpListener;

/// What the user did on the stand-in's page of a sign-in: nothing yet, "approved" or "denied".
static ANSWERED: Mutex<&str> = Mutex::new("");
/// Whether the first token of a sign-in has run out.
static RAN_OUT: AtomicBool = AtomicBool::new(false);

fn shown(headers: &HeaderMap) -> &str {
    headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default()
}

/// A token made by hand, or one a sign-in gave that has not run out.
fn allowed(headers: &HeaderMap) -> bool {
    match shown(headers) {
        "Bearer sntryu_good" | "Bearer signed_in_again" => true,
        "Bearer signed_in" => !RAN_OUT.load(Ordering::SeqCst),
        _ => false,
    }
}

/// The part of the stand-in that signs in, as RFC 8628 and Sentry's documentation have it.
fn signing_in(address: String) -> Router {
    let refused = |why: &str| (StatusCode::BAD_REQUEST, axum::Json(json!({ "error": why })));
    Router::new()
        .route("/oauth/device/code/", post(move |axum::Form(form): axum::Form<HashMap<String, String>>| async move {
            if form.get("client_id").map(String::as_str) != Some("ae-tests") {
                return refused("invalid_client");
            }
            if form.get("scope").map(String::as_str) != Some("org:read project:read event:read") {
                return refused("invalid_scope");
            }
            (StatusCode::OK, axum::Json(json!({
                "device_code": "device-1", "user_code": "ABCD-EFGH",
                "verification_uri": format!("{address}/oauth/device/"),
                "verification_uri_complete": format!("{address}/oauth/device/?user_code=ABCD-EFGH"),
                "expires_in": 600, "interval": 1
            })))
        }))
        .route("/oauth/token/", post(move |axum::Form(form): axum::Form<HashMap<String, String>>| async move {
            let said = |name: &str| form.get(name).map(String::as_str).unwrap_or_default();
            let given = |token: &str, next: &str| (StatusCode::OK, axum::Json(json!({
                "access_token": token, "refresh_token": next, "expires_in": 2_591_999, "token_type": "bearer"
            })));
            match (said("grant_type"), said("client_id")) {
                ("urn:ietf:params:oauth:grant-type:device_code", "ae-tests") if said("device_code") == "device-1" => {
                    match *ANSWERED.lock().unwrap() {
                        "approved" => given("signed_in", "renew-1"),
                        "denied" => refused("access_denied"),
                        _ => refused("authorization_pending"),
                    }
                }
                ("refresh_token", "ae-tests") if said("refresh_token") == "renew-1" => given("signed_in_again", "renew-2"),
                _ => refused("invalid_grant"),
            }
        }))
}

fn issue() -> Value {
    json!({
        "id": "4001", "shortId": "SHOP-1A", "title": "TypeError: cart.user is undefined",
        "culprit": "submit(src/checkout/submit)", "level": "error", "count": "1204", "userCount": 87,
        "firstSeen": "2026-11-01T08:00:00Z", "lastSeen": "2026-11-13T17:40:12Z",
        "permalink": "https://acme.sentry.io/issues/4001/"
    })
}

/// Answers `body` to whoever shows the token, and "no" to anybody else.
fn guarded(headers: HeaderMap, body: Value) -> (StatusCode, axum::Json<Value>) {
    match allowed(&headers) {
        true => (StatusCode::OK, axum::Json(body)),
        false => (StatusCode::UNAUTHORIZED, axum::Json(json!({ "detail": "Invalid token" }))),
    }
}

/// Every question about transactions the stand-in was asked, as it stood in the address.
static ASKED: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// What the stand-in says about transactions. The project `shop-web` is asked the way of today,
/// by spans; `shop-old` is a Sentry that knows only the older way and refuses the other.
fn transactions(query: &str) -> (StatusCode, axum::Json<Value>) {
    ASKED.lock().unwrap().push(query.to_string());
    let old = query.contains("project=shop-old");
    let by_spans = query.contains("dataset=spans");
    if old && by_spans {
        return (StatusCode::BAD_REQUEST, axum::Json(json!({ "detail": "Invalid dataset" })));
    }
    let (method, duration) = match by_spans {
        true => ("transaction.method", "span.duration"),
        false => ("http.method", "transaction.duration"),
    };
    let marked = if by_spans { "is_transaction%3Atrue" } else { "event.type%3Atransaction" };
    if !query.contains(marked) || !query.contains("statsPeriod=14d") {
        return (StatusCode::BAD_REQUEST, axum::Json(json!({ "detail": "not asked as expected" })));
    }
    // The times of one transaction, by environment.
    if query.contains("field=environment") {
        let wanted = "transaction%3A%22%2Forders%2F%7Border_id%7D%22%20";
        if !query.contains(&format!("{wanted}{method}%3AGET")) {
            return (StatusCode::OK, axum::Json(json!({ "data": [] })));
        }
        let row = |environment: &str, p50: f64, p95: f64, count: u64| json!({ "environment": environment, format!("p50({duration})"): p50, format!("p95({duration})"): p95, "count()": count });
        return (
            StatusCode::OK,
            axum::Json(
                json!({ "data": [row("production", 412.26, 1890.0, 18_204), row("staging", 97.0, 240.44, 311)] }),
            ),
        );
    }
    // The names of the project's transactions.
    let named = |name: &str, of: &str, count: u64| json!({ "transaction": name, method: of, "count()": count });
    (
        StatusCode::OK,
        axum::Json(json!({ "data": [
            named("/orders", "GET", 40_112),
            named("/orders/{order_id}", "GET", 18_515),
            named("/orders/{order_id}", "DELETE", 12),
            named("shop.jobs.nightly", "", 14)
        ] })),
    )
}

/// Starts the stand-in and gives its address.
async fn sentry() -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("http://{}", listener.local_addr().unwrap());
    let app = signing_in(address.clone())
        // The organizations a token sees: one, but for the token of somebody who is in two, and of nobody's.
        .route("/api/0/organizations/", get(|headers: HeaderMap| async move {
            let acme = json!({ "slug": "acme", "name": "Acme" });
            match shown(&headers) {
                "Bearer sntryu_two" => (StatusCode::OK, axum::Json(json!([acme, { "slug": "globex", "name": "Globex" }]))),
                "Bearer sntryu_none" => (StatusCode::OK, axum::Json(json!([]))),
                _ => guarded(headers, json!([acme])),
            }
        }))
        .route("/api/0/organizations/acme/events/", get(|RawQuery(query): RawQuery, headers: HeaderMap| async move {
            match allowed(&headers) {
                true => transactions(&query.unwrap_or_default()),
                false => (StatusCode::UNAUTHORIZED, axum::Json(json!({ "detail": "Invalid token" }))),
            }
        }))
        .route("/api/0/organizations/{org}/", get(|Path(org): Path<String>, headers: HeaderMap| async move {
            if org != "acme" {
                return (StatusCode::NOT_FOUND, axum::Json(json!({ "detail": "The requested resource does not exist" })));
            }
            guarded(headers, json!({ "slug": "acme" }))
        }))
        .route("/api/0/organizations/acme/projects/", get(|headers: HeaderMap| async move {
            guarded(headers, json!([{ "slug": "shop-web", "name": "Shop web" }, { "slug": "shop-api", "name": "Shop API" }]))
        }))
        .route("/api/0/projects/acme/shop-web/issues/", get(|headers: HeaderMap| async move {
            let second = json!({ "id": "4002", "shortId": "SHOP-1B", "title": "Slow page", "level": "warning", "count": 3, "userCount": 0,
                                 "firstSeen": "2026-11-12T08:00:00Z", "lastSeen": "2026-11-12T09:00:00Z", "permalink": "https://acme.sentry.io/issues/4002/" });
            guarded(headers, json!([issue(), second]))
        }))
        .route("/api/0/organizations/acme/issues/4001/", get(|headers: HeaderMap| async move { guarded(headers, issue()) }))
        .route("/api/0/organizations/acme/issues/4001/events/latest/", get(|headers: HeaderMap| async move {
            guarded(headers, json!({
                "tags": [{ "key": "release", "value": "1.4.2" }],
                "entries": [{ "type": "exception", "data": { "values": [{
                    "type": "TypeError", "value": "cart.user is undefined",
                    "stacktrace": { "frames": [
                        { "filename": "node_modules/express/lib/router.js", "function": "handle", "lineNo": 280, "inApp": false },
                        { "filename": "src/checkout/submit.ts", "function": "submit", "lineNo": 42, "colNo": 17, "inApp": true,
                          "context": [[41, "  const cart = await load();"], [42, "  return cart.user.id;"], [43, "}"]] }
                    ] }
                }] } }]
            }))
        }));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

#[tokio::test]
async fn sentry_is_connected_with_a_token_that_was_tried_and_a_project_is_joined_to_one_of_its_own() {
    let sandbox = Sandbox::new("sentry-connect");
    let state = AppState::new(sandbox.manager());
    let url = sentry().await;
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let before = asked(&state, "sentry.status", json!({})).await.unwrap();
    assert_eq!(
        before,
        json!({ "connected": false, "url": "https://sentry.io", "org": "", "projects": {},
                "signedIn": false, "canSignIn": false, "pending": null })
    );

    // A token Sentry does not take is not kept, and neither is one for an organization it does not know.
    let wrong = asked(&state, "sentry.connect", json!({ "token": "sntryu_bad", "org": "acme", "url": url })).await;
    assert_eq!(
        wrong.unwrap_err().to_string(),
        "Sentry did not accept the token. Make a new one under User settings, Personal Tokens."
    );
    let nowhere = asked(&state, "sentry.connect", json!({ "token": "sntryu_good", "org": "nobody", "url": url })).await;
    assert!(nowhere.unwrap_err().to_string().starts_with("Sentry knows nothing by that name"));
    let odd = asked(&state, "sentry.connect", json!({ "token": "sntryu_good", "org": "a/b", "url": url })).await;
    assert!(odd.unwrap_err().to_string().starts_with("Give the organization"));
    assert_eq!(asked(&state, "sentry.status", json!({})).await.unwrap()["connected"], false);

    let connected =
        asked(&state, "sentry.connect", json!({ "token": " sntryu_good ", "org": "acme", "url": format!("{url}/") }))
            .await
            .unwrap();
    assert_eq!(
        connected,
        json!({ "connected": true, "url": url, "org": "acme", "projects": {},
                "signedIn": false, "canSignIn": false, "pending": null }),
        "the token is never said back"
    );

    // Its projects are there to pick from, and one is joined to the editor's project.
    let projects = asked(&state, "sentry.projects", json!({})).await.unwrap();
    assert_eq!(
        projects["projects"],
        json!([{ "slug": "shop-web", "name": "Shop web" }, { "slug": "shop-api", "name": "Shop API" }])
    );
    let unjoined = asked(&state, "sentry.issues", json!({ "projectId": project.id })).await.unwrap();
    assert_eq!(
        unjoined,
        json!({ "slug": null, "issues": [] }),
        "a project that is joined to nothing has nothing to list"
    );
    let joined = asked(&state, "sentry.join", json!({ "projectId": project.id, "slug": "shop-web" })).await.unwrap();
    assert_eq!(joined["projects"], json!({ project.id.clone(): "shop-web" }));
    assert!(asked(&state, "sentry.join", json!({ "projectId": project.id, "slug": "a b" })).await.is_err());

    // Kept across a start of the core; an empty token takes everything about Sentry away but the joins.
    let again = AppState::new(sandbox.manager());
    assert_eq!(asked(&again, "sentry.status", json!({})).await.unwrap()["connected"], true);
    let gone = asked(&again, "sentry.connect", json!({ "token": "" })).await.unwrap();
    assert_eq!((gone["connected"].as_bool(), gone["org"].as_str()), (Some(false), Some("")));
    let listing = asked(&again, "sentry.issues", json!({ "projectId": project.id })).await;
    assert_eq!(listing.unwrap_err().to_string(), "Sentry is not connected yet");
}

#[tokio::test]
async fn the_organization_is_found_by_the_token_or_read_out_of_an_address_that_was_pasted_for_it() {
    let sandbox = Sandbox::new("sentry-org");
    let state = AppState::new(sandbox.manager());
    let url = sentry().await;
    let connect = |token: &str, org: &str, url: &str| {
        asked(&state, "sentry.connect", json!({ "token": token, "org": org, "url": url }))
    };
    let forget = || asked(&state, "sentry.connect", json!({ "token": "" }));

    // A token alone is enough: the one organization it sees is the one.
    let found = connect("sntryu_good", "", &url).await.unwrap();
    assert_eq!((found["connected"].as_bool(), found["org"].as_str()), (Some(true), Some("acme")));
    assert!(found.get("orgs").is_none());
    forget().await.unwrap();

    // A token that sees several is not kept: they are given to pick from, and the pick connects.
    let several = connect("sntryu_two", "", &url).await.unwrap();
    assert_eq!(several["connected"], false);
    assert_eq!(several["orgs"], json!([{ "slug": "acme", "name": "Acme" }, { "slug": "globex", "name": "Globex" }]));
    assert_eq!(asked(&state, "sentry.status", json!({})).await.unwrap()["connected"], false);
    let nobody = connect("sntryu_none", "", &url).await.unwrap_err().to_string();
    assert!(nobody.starts_with("The token sees no organization."), "{nobody}");

    // The address of a page of Sentry, pasted where the name was asked for, gives the name. With
    // the address of a Sentry of one's own, it says where that Sentry is too.
    let pasted = connect("sntryu_good", &format!("{url}/organizations/acme/issues/?project=1"), "").await.unwrap();
    assert_eq!(
        (pasted["connected"].as_bool(), pasted["org"].as_str(), pasted["url"].as_str()),
        (Some(true), Some("acme"), Some(url.as_str()))
    );
    forget().await.unwrap();
    // Sentry's own has the organization at the head of the address. The name is read out of it;
    // the Sentry that is asked here is one that is not there, so nothing of the real one is reached.
    let theirs = connect("sntryu_good", "https://nobody-of-this-test.sentry.io/issues/", "http://127.0.0.1:9").await;
    assert!(theirs.unwrap_err().to_string().starts_with("Sentry could not be reached"));
    // What is neither a name nor an address with one says how the name looks today.
    let odd = connect("sntryu_good", "https://sentry.io/settings/", &url).await.unwrap_err().to_string();
    assert!(odd.starts_with("Give the organization as it stands in Sentry's address: <this>.sentry.io."), "{odd}");
}

#[tokio::test]
async fn sentry_is_signed_in_to_through_the_browser_and_its_token_is_renewed_when_it_runs_out() {
    let sandbox = Sandbox::new("sentry-signin");
    let state = AppState::new(sandbox.manager());
    let url = sentry().await;
    let status = || asked(&state, "sentry.status", json!({}));
    let begin = || asked(&state, "sentry.signin", json!({ "url": url }));
    // Waits for what `done` wants of the status; a sign-in is asked after once a second.
    let state_ref = &state;
    let settled = |done: fn(&Value) -> bool| async move {
        for _ in 0..100 {
            let now = asked(state_ref, "sentry.status", json!({})).await.unwrap();
            if done(&now) {
                return now;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        panic!("the sign-in did not settle");
    };

    // An editor that is not registered at that Sentry says so, and offers no sign-in.
    assert_eq!(status().await.unwrap()["canSignIn"], false);
    assert_eq!(
        begin().await.unwrap_err().to_string(),
        "Signing in through the browser is not set up for this Sentry. Connect it with a token."
    );
    sandbox.store().set_setting("sentry.client", Some("ae-tests")).unwrap();

    // Begun, it has a code for the user and the page of that Sentry to approve it on.
    let mut events = state.manager.subscribe();
    let begun = begin().await.unwrap();
    assert_eq!((begun["canSignIn"].as_bool(), begun["connected"].as_bool()), (Some(true), Some(false)));
    assert_eq!(begun["pending"]["code"], "ABCD-EFGH");
    assert_eq!(begun["pending"]["open"], format!("{url}/oauth/device/?user_code=ABCD-EFGH"));

    // Refused in Sentry: said once, and nothing is connected or waited for.
    *ANSWERED.lock().unwrap() = "denied";
    let problem = loop {
        let event = tokio::time::timeout(std::time::Duration::from_secs(10), events.recv()).await.unwrap().unwrap();
        if event["event"] == "sentry.signin" {
            break event["data"]["problem"].as_str().unwrap().to_string();
        }
    };
    assert_eq!(problem, "The sign-in was refused in Sentry.");
    let refused = status().await.unwrap();
    assert_eq!((refused["connected"].as_bool(), refused["pending"].is_null()), (Some(false), true));

    // Given up by the user: it is no longer waited for.
    *ANSWERED.lock().unwrap() = "";
    begin().await.unwrap();
    let cancelled = asked(&state, "sentry.signin.cancel", json!({})).await.unwrap();
    assert!(cancelled["pending"].is_null());

    // Approved: connected to the organization that was picked in Sentry, with no name typed.
    begin().await.unwrap();
    *ANSWERED.lock().unwrap() = "approved";
    let signed = settled(|now| now["connected"] == true).await;
    assert_eq!(
        signed,
        json!({ "connected": true, "url": url, "org": "acme", "projects": {},
                "signedIn": true, "canSignIn": true, "pending": null })
    );
    assert_eq!(sandbox.store().setting("sentry.token").unwrap().as_deref(), Some("signed_in"));
    assert_eq!(asked(&state, "sentry.projects", json!({})).await.unwrap()["projects"][0]["slug"], "shop-web");

    // The token runs out after a month. What came with it gets the next one, and the user sees nothing of it.
    RAN_OUT.store(true, Ordering::SeqCst);
    assert_eq!(asked(&state, "sentry.projects", json!({})).await.unwrap()["projects"][1]["slug"], "shop-api");
    assert_eq!(sandbox.store().setting("sentry.token").unwrap().as_deref(), Some("signed_in_again"));
    assert_eq!(sandbox.store().setting("sentry.refresh").unwrap().as_deref(), Some("renew-2"));

    // Signing out forgets both.
    let out = asked(&state, "sentry.connect", json!({ "token": "" })).await.unwrap();
    assert_eq!((out["connected"].as_bool(), out["signedIn"].as_bool()), (Some(false), Some(false)));
    assert_eq!(sandbox.store().setting("sentry.refresh").unwrap(), None);
}

#[tokio::test]
async fn an_issue_of_sentry_becomes_a_task_whose_first_message_is_the_issue_with_its_newest_event() {
    let sandbox = Sandbox::new("sentry-start");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let url = sentry().await;
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    asked(&state, "sentry.connect", json!({ "token": "sntryu_good", "org": "acme", "url": url })).await.unwrap();
    asked(&state, "sentry.join", json!({ "projectId": project.id, "slug": "shop-web" })).await.unwrap();

    // As Sentry orders them, with the numbers as numbers and no task on any yet.
    let listed = asked(&state, "sentry.issues", json!({ "projectId": project.id })).await.unwrap();
    assert_eq!(listed["slug"], "shop-web");
    let rows = listed["issues"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(
        (rows[0]["key"].as_str(), rows[0]["count"].as_u64(), rows[0]["users"].as_u64(), rows[0]["taskId"].is_null()),
        (Some("SHOP-1A"), Some(1204), Some(87), true)
    );

    let mut events = manager.subscribe();
    let started =
        asked(&state, "sentry.start", json!({ "projectId": project.id, "issueId": "4001", "agentId": "mock" }))
            .await
            .unwrap();
    let task_id = started["id"].as_str().unwrap().to_string();
    assert_eq!(started["title"], "TypeError: cart.user is undefined");
    assert_eq!(
        started["issue"],
        json!({ "key": "SHOP-1A", "id": "4001", "url": "https://acme.sentry.io/issues/4001/",
                "title": "TypeError: cart.user is undefined", "source": "sentry" })
    );
    // The message asks for a fix, so the practice agent stops to ask before it edits: that is far enough.
    until(&mut events, &task_id, |event| is(event, "permission_request") || state_is(event, "idle")).await;
    let history = manager.history(&task_id).unwrap();
    let said = history.iter().find(|event| is(event, "user_message")).unwrap()["text"].as_str().unwrap().to_string();
    assert!(said.starts_with("TypeError: cart.user is undefined\n\nThis is Sentry issue SHOP-1A"), "{said}");
    assert!(said.contains("It happened 1204 times to 87 users, first on 2026-11-01 and last on 2026-11-13."), "{said}");
    assert!(said.contains("Release: 1.4.2."), "{said}");
    assert!(said.contains("  at submit (src/checkout/submit.ts:42:17)\n           41 |   const cart = await load();\n      >    42 |   return cart.user.id;"), "{said}");
    assert!(said.contains("(1 more frame of libraries and of the app left out)"), "{said}");

    // The issue is listed with its task now, and is not started twice.
    let listed = asked(&state, "sentry.issues", json!({ "projectId": project.id })).await.unwrap();
    assert_eq!(listed["issues"][0]["taskId"], task_id.as_str());
    assert!(listed["issues"][1]["taskId"].is_null());
    let twice =
        asked(&state, "sentry.start", json!({ "projectId": project.id, "issueId": "4001", "agentId": "mock" })).await;
    assert_eq!(twice.unwrap_err().to_string(), "A task for that issue of Sentry is already open");
    // What is no number of an issue never reaches an address.
    let odd =
        asked(&state, "sentry.start", json!({ "projectId": project.id, "issueId": "../../users", "agentId": "mock" }))
            .await;
    assert_eq!(odd.unwrap_err().to_string(), "That is not the number of an issue of Sentry");
    manager.stop_all().await;
}

#[tokio::test]
async fn an_endpoint_says_how_long_it_takes_where_the_app_is_deployed() {
    let sandbox = Sandbox::new("sentry-times");
    let state = AppState::new(sandbox.manager());
    let url = sentry().await;
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let times = |method: &str, path: &str, template: &str| {
        asked(
            &state,
            "sentry.times",
            json!({ "projectId": project.id, "method": method, "path": path, "template": template }),
        )
    };

    // A project that is joined to nothing has nothing to say, and Sentry is not asked.
    assert_eq!(times("GET", "/orders/7", "").await.unwrap(), json!({ "slug": null }));
    asked(&state, "sentry.join", json!({ "projectId": project.id, "slug": "shop-web" })).await.unwrap();
    assert_eq!(times("GET", "/orders/7", "").await.unwrap_err().to_string(), "Sentry is not connected yet");
    asked(&state, "sentry.connect", json!({ "token": "sntryu_good", "org": "acme", "url": url })).await.unwrap();

    // Found by the shape of the path as it was sent: the middle time and the 95th percentile of
    // each environment, the busiest first.
    let found = times("GET", "/orders/7?full=1", "").await.unwrap();
    assert_eq!(
        found,
        json!({ "slug": "shop-web", "period": "14d", "name": "/orders/{order_id}", "environments": [
            { "environment": "production", "p50": 412.3, "p95": 1890.0, "count": 18_204 },
            { "environment": "staging", "p50": 97.0, "p95": 240.4, "count": 311 }
        ] })
    );
    // Sentry has no transaction of this path, of which it was shown four; one named after a
    // function is never taken for a path.
    let none = times("GET", "/reports/monthly", "/reports/{period}").await.unwrap();
    assert_eq!(none, json!({ "slug": "shop-web", "period": "14d", "name": null, "seen": 4 }));
    // A transaction Sentry lists and then has no times for is the same to the user.
    assert_eq!(times("DELETE", "/orders/7", "").await.unwrap()["name"], Value::Null);
    // The names were asked for once for all of these, by spans.
    let of_web = |asked: &str| asked.contains("project=shop-web") && asked.contains("field=transaction");
    let names: Vec<String> = ASKED.lock().unwrap().iter().filter(|asked| of_web(asked)).cloned().collect();
    assert_eq!(names.len(), 1, "{names:?}");
    assert!(names[0].starts_with("dataset=spans&project=shop-web&statsPeriod=14d&per_page=100&sort=-count()"));

    // A Sentry that does not know spans is asked the older way, for the names and for the times.
    asked(&state, "sentry.join", json!({ "projectId": project.id, "slug": "shop-old" })).await.unwrap();
    let older = times("GET", "/orders/alice", "/orders/{id}").await.unwrap();
    assert_eq!(
        (older["name"].as_str(), older["environments"][0]["p95"].as_f64()),
        (Some("/orders/{order_id}"), Some(1890.0))
    );
    let of_old: Vec<String> =
        ASKED.lock().unwrap().iter().filter(|asked| asked.contains("project=shop-old")).cloned().collect();
    assert_eq!(of_old.len(), 3, "refused by spans once, then the names and the times the older way: {of_old:?}");
    assert!(of_old[2].contains("field=p95%28transaction.duration%29") && !of_old[2].contains("dataset="));

    // A token Sentry no longer takes is said, not hidden behind "no numbers".
    asked(&state, "sentry.join", json!({ "projectId": project.id, "slug": "shop-new" })).await.unwrap();
    sandbox.store().set_setting("sentry.token", Some("sntryu_old")).unwrap();
    let refused = times("GET", "/orders/7", "").await.unwrap_err().to_string();
    assert!(refused.starts_with("Sentry did not accept the token"), "{refused}");
}
