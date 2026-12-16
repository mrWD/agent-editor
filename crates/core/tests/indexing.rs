//! The walk through the site of a task, from the command to what is kept.
//!
//! The "sites" are small servers started here, on this machine. A walk is started with a
//! command that answers at once, runs beside everything else, says how far it is, can be stopped,
//! and leaves what it found with the task.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use axum::Router;
use axum::http::{StatusCode, Uri, header};
use axum::response::{IntoResponse, Redirect, Response};
use common::*;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast::Receiver;

fn page(title: &str, body: &str) -> Response {
    let html = format!(
        "<!doctype html><html lang=\"en\"><head><title>{title}</title></head><body><h1>{title}</h1>{body}</body></html>"
    );
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], html).into_response()
}

fn file(kind: &'static str, text: impl Into<String>) -> Response {
    ([(header::CONTENT_TYPE, kind)], text.into()).into_response()
}

fn missing() -> Response {
    (StatusCode::NOT_FOUND, "No such page").into_response()
}

/// A site on a free port of this machine: every request is answered by `answer`, which is given
/// the path with what follows the question mark. Returns the port.
async fn site<Made>(answer: impl Fn(String) -> Made + Clone + Send + Sync + 'static) -> u16
where
    Made: Future<Output = Response> + Send,
{
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().fallback(move |uri: Uri| {
        let answer = answer.clone();
        async move { answer(uri.path_and_query().map_or("/", |asked| asked.as_str()).to_string()).await }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

const ROBOTS: &str = "User-agent: *\nDisallow: /private/\nCrawl-delay: 5\n";

/// A small shop: a first page, a page of tea, a link that leads nowhere, and a redirect "for now"
/// between two ways of writing one address.
async fn shop(path: String) -> Response {
    match path.as_str() {
        "/" => page("Tea shop", "<a href=\"/tea\">Tea</a> <a href=\"/Tea\">Tea</a> <a href=\"/gone\">Gone</a>"),
        "/tea" => page("Green tea", "<p>Loose leaf.</p>"),
        "/Tea" => Redirect::temporary("/tea").into_response(),
        "/robots.txt" => file("text/plain", ROBOTS),
        "/sitemap.xml" => file(
            "application/xml",
            "<urlset><url><loc>https://shop.example/</loc></url><url><loc>https://shop.example/tea</loc></url></urlset>",
        ),
        _ => missing(),
    }
}

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

/// A core with one idle task in a git project. Returns the folder the task works in.
async fn core_with_task(sandbox: &Sandbox) -> (AppState, String, PathBuf) {
    let project = git_project(sandbox);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let folder = state.manager.cwd(&task.row.id).unwrap();
    (state, task.row.id, folder)
}

/// Waits for the core to say `event` of the task, and gives what it said.
async fn heard(events: &mut Receiver<Value>, event: &str, task_id: &str) -> Value {
    let wait = async {
        loop {
            let message = events.recv().await.expect("event stream stays open");
            if message["event"] == event && message["data"]["taskId"] == task_id {
                return message["data"].clone();
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(30), wait).await.unwrap_or_else(|_| panic!("the core never said {event}"))
}

/// Starts a walk and waits for it to end. Gives what `indexing.get` says then.
async fn walked(state: &AppState, task_id: &str, params: Value) -> Value {
    let mut events = state.manager.subscribe();
    let mut with_task = params;
    with_task["taskId"] = json!(task_id);
    assert_eq!(asked(state, "indexing.run", with_task).await.unwrap(), json!({ "running": true }));
    heard(&mut events, "indexing.changed", task_id).await;
    asked(state, "indexing.get", json!({ "taskId": task_id })).await.unwrap()
}

fn kinds(result: &Value) -> Vec<(String, String)> {
    let all = result["findings"].as_array().unwrap();
    all.iter()
        .map(|one| (one["kind"].as_str().unwrap().to_string(), one["subject"].as_str().unwrap().to_string()))
        .collect()
}

#[tokio::test]
async fn a_walk_is_started_by_a_command_and_what_it_found_is_kept_with_the_task() {
    let sandbox = Sandbox::new("indexing-walk");
    let (state, task_id, folder) = core_with_task(&sandbox).await;
    let port = site(shop).await;
    // The robots.txt the site serves is a file of the task, byte for byte.
    std::fs::create_dir_all(folder.join("public")).unwrap();
    std::fs::write(folder.join("public/robots.txt"), ROBOTS).unwrap();

    // Nobody said where the site of the task is, and nothing shows it.
    let before = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((before["service"].as_str(), before["serviceFrom"].clone()), (Some(""), Value::Null));
    assert_eq!(before["caps"], json!({ "pages": 200, "seconds": 60 }));
    assert_eq!((before["running"].clone(), before["result"].clone()), (json!(false), Value::Null));
    let refused = asked(&state, "indexing.run", json!({ "taskId": task_id })).await.unwrap_err().to_string();
    assert_eq!(
        refused,
        "No service of this task is known. Start the app in Run, show it in the Preview, or give its address here."
    );
    let elsewhere = asked(&state, "indexing.set", json!({ "taskId": task_id, "service": "shop.example" })).await;
    assert!(elsewhere.unwrap_err().to_string().starts_with("Only an app on this computer can be shown"));

    asked(&state, "indexing.set", json!({ "taskId": task_id, "service": format!("http://localhost:{port}/tea") }))
        .await
        .unwrap();
    let said = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (said["service"].as_str(), said["serviceFrom"].as_str()),
        (Some(format!("localhost:{port}").as_str()), Some("here"))
    );

    let state_after = walked(&state, &task_id, json!({})).await;
    assert_eq!((state_after["running"].clone(), state_after["problem"].clone()), (json!(false), Value::Null));
    let result = &state_after["result"];
    assert_eq!(result["site"], format!("localhost:{port}"));
    assert_eq!((result["cut"].clone(), result["left"].clone()), (Value::Null, json!(0)));
    assert_eq!(result["takenForOwn"], "shop.example");
    assert_eq!(result["base"]["state"], "none");
    assert_eq!(
        kinds(result),
        [
            ("link.broken".to_string(), "/gone".to_string()),
            (
                "robots.line".to_string(),
                "`Crawl-delay` is not part of the standard: Google ignores it, and other robots may or may not obey it."
                    .to_string()
            ),
            ("sitemap.unnamed".to_string(), "/sitemap.xml".to_string()),
            ("redirect.temporary".to_string(), "/Tea".to_string()),
        ]
    );
    assert_eq!(result["counts"], json!({ "errors": 1, "warnings": 3, "new": 0, "fixed": 0 }));

    // robots.txt is shown as it was sent, with what it closes to the search robots.
    let robots = &result["robots"];
    assert_eq!(
        (robots["standing"].as_str(), robots["status"].as_u64(), robots["text"].as_str()),
        (Some("read"), Some(200), Some(ROBOTS))
    );
    assert_eq!(robots["file"], "public/robots.txt");
    assert_eq!(
        robots["closed"],
        json!([
            { "robot": "Googlebot", "goesBy": "*", "patterns": ["/private/"], "whole": false },
            { "robot": "Bingbot", "goesBy": "*", "patterns": ["/private/"], "whole": false },
            { "robot": "*", "goesBy": "own", "patterns": ["/private/"], "whole": false },
        ])
    );
    // A finding about a line of the file leads to that line of the task's file.
    let line = result["findings"].as_array().unwrap().iter().find(|one| one["kind"] == "robots.line").unwrap();
    assert_eq!(line["place"], json!({ "file": "public/robots.txt", "line": 3, "column": null, "nearby": false }));
    assert_eq!(line["text"].as_str().unwrap().split(": ").next(), Some("`/robots.txt`, line 3"));

    // The table: every address that was asked, the ones with something wrong first.
    let rows = result["pages"].as_array().unwrap();
    let paths: Vec<&str> = rows.iter().map(|row| row["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["/gone", "/Tea", "/", "/tea"]);
    assert_eq!(
        rows[0],
        json!({
            "path": "/gone", "status": 404, "silent": null, "to": null, "isPage": false, "title": "", "canonical": "",
            "canonicalOwn": false, "inSitemap": false, "closed": [], "noindex": false, "linked": 1, "errors": 1, "warnings": 0,
            "against": null,
        })
    );
    assert_eq!((rows[1]["status"].as_u64(), rows[1]["to"].as_str()), (Some(307), Some("/tea")));
    assert_eq!((rows[3]["inSitemap"].clone(), rows[3]["title"].as_str()), (json!(true), Some("Green tea")));
    assert_eq!(result["sitemaps"][0]["path"], "/sitemap.xml");
    assert_eq!((result["sitemaps"][0]["count"].as_u64(), result["listed"].as_u64()), (Some(2), Some(2)));

    // A service that stops answering is said in words, and the last walk stays.
    asked(&state, "indexing.set", json!({ "taskId": task_id, "service": "localhost:9" })).await.unwrap();
    let dead = walked(&state, &task_id, json!({})).await;
    assert_eq!(dead["problem"], "Nothing answers at localhost:9. Start the app, then go through the site again.");
    assert_eq!(dead["result"]["site"], format!("localhost:{port}"), "what was found before is not thrown away");
}

#[tokio::test]
async fn how_far_a_walk_may_go_is_kept_for_the_project_and_said_when_it_cut_the_walk_short() {
    let sandbox = Sandbox::new("indexing-caps");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    // A site with no end: every page links to the next two.
    let port = site(|path: String| async move {
        let n: u32 = path.trim_start_matches("/p/").parse().unwrap_or(0);
        match path.starts_with("/p/") || path == "/" {
            true => page(
                &format!("Page {n}"),
                &format!("<a href=\"/p/{}\">a</a><a href=\"/p/{}\">b</a>", n * 2 + 1, n * 2 + 2),
            ),
            false => missing(),
        }
    })
    .await;
    asked(
        &state,
        "indexing.set",
        json!({ "taskId": task_id, "service": format!("localhost:{port}"), "pages": 7, "seconds": 30 }),
    )
    .await
    .unwrap();
    let kept = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(kept["caps"], json!({ "pages": 7, "seconds": 30 }));
    for wrong in
        [json!({ "pages": 0 }), json!({ "pages": 5001 }), json!({ "seconds": 4 }), json!({ "seconds": "long" })]
    {
        let mut params = wrong.clone();
        params["taskId"] = json!(task_id);
        let refused = asked(&state, "indexing.set", params).await.unwrap_err().to_string();
        assert!(refused.starts_with("A walk is held to "), "{wrong}: {refused}");
    }

    let result = walked(&state, &task_id, json!({})).await["result"].clone();
    assert_eq!(result["cut"], "pages");
    assert_eq!(result["pages"].as_array().unwrap().len(), 7);
    assert_eq!(result["caps"], json!({ "pages": 7, "seconds": 30 }));
    assert!(
        result["left"].as_u64().unwrap() >= 7,
        "the addresses that were known and not asked are counted: {}",
        result["left"]
    );
}

#[tokio::test]
async fn a_walk_says_how_far_it_is_and_stops_when_told() {
    let sandbox = Sandbox::new("indexing-stop");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    // A slow site with no end, so the walk is still going when it is told to stop.
    let port = site(|path: String| async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let n: u32 = path.trim_start_matches("/p/").parse().unwrap_or(0);
        match path.starts_with("/p/") || path == "/" {
            true => page(&format!("Page {n}"), &format!("<a href=\"/p/{}\">next</a>", n + 1)),
            false => missing(),
        }
    })
    .await;
    asked(&state, "indexing.set", json!({ "taskId": task_id, "service": format!("localhost:{port}") })).await.unwrap();

    let mut events = state.manager.subscribe();
    asked(&state, "indexing.run", json!({ "taskId": task_id })).await.unwrap();
    let twice = asked(&state, "indexing.run", json!({ "taskId": task_id })).await.unwrap_err().to_string();
    assert_eq!(twice, "The site of this task is being gone through already. Wait for it, or stop it.");
    let progress = heard(&mut events, "indexing.progress", &task_id).await;
    assert_eq!(progress["progress"]["side"], "task");
    assert!(progress["progress"]["read"].as_u64().unwrap() >= 1);
    let going = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(going["running"], true);
    assert_eq!(going["progress"]["side"], "task");

    assert_eq!(asked(&state, "indexing.stop", json!({ "taskId": task_id })).await.unwrap(), json!({ "stopped": true }));
    heard(&mut events, "indexing.changed", &task_id).await;
    let after = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((after["running"].clone(), after["progress"].clone()), (json!(false), Value::Null));
    assert_eq!(after["result"]["cut"], "stopped", "what it gathered before it was stopped is still judged and kept");
    let read = after["result"]["pages"].as_array().unwrap().len();
    assert!((1..100).contains(&read), "{read} pages were read");
    assert_eq!(
        asked(&state, "indexing.stop", json!({ "taskId": task_id })).await.unwrap(),
        json!({ "stopped": false })
    );
}

#[tokio::test]
async fn with_a_base_on_this_computer_the_walk_is_set_against_the_same_walk_through_the_base() {
    let sandbox = Sandbox::new("indexing-base");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let base = site(shop).await;
    // The task added a page nobody put into the sitemap, and mended the link that led nowhere.
    let task = site(|path: String| async move {
        match path.as_str() {
            "/" => page("Tea shop", "<a href=\"/tea\">Tea</a> <a href=\"/Tea\">Tea</a> <a href=\"/cups\">Cups</a>"),
            "/cups" => page("Cups", "<p>Small cups.</p>"),
            _ => shop(path).await,
        }
    })
    .await;
    asked(&state, "indexing.set", json!({ "taskId": task_id, "service": format!("localhost:{task}") })).await.unwrap();
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{base}") })).await.unwrap();
    let said = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (said["base"].as_str(), said["baseFrom"].as_str()),
        (Some(format!("localhost:{base}").as_str()), Some("here"))
    );

    let result = walked(&state, &task_id, json!({})).await["result"].clone();
    assert_eq!(result["base"]["state"], "compared");
    assert_eq!(result["base"]["address"], format!("localhost:{base}"));
    let marked: Vec<(&str, &str, &str)> = result["findings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| (one["kind"].as_str().unwrap(), one["subject"].as_str().unwrap(), one["against"].as_str().unwrap()))
        .collect();
    assert_eq!(
        marked.iter().filter(|(_, _, against)| *against == "new").collect::<Vec<_>>(),
        [&("sitemap.lacks", "/cups", "new")]
    );
    assert!(marked.contains(&("redirect.temporary", "/Tea", "before")));
    assert_eq!(result["fixed"][0]["kind"], "link.broken");
    assert_eq!(result["counts"], json!({ "errors": 0, "warnings": 4, "new": 1, "fixed": 1 }));
    let cups = result["pages"].as_array().unwrap().iter().find(|row| row["path"] == "/cups").unwrap().clone();
    assert_eq!((cups["against"].as_str(), cups["inSitemap"].clone()), (Some("new"), json!(false)));

    // Left out when asked, and refused in words when the base is the task itself.
    let alone = walked(&state, &task_id, json!({ "compare": false })).await["result"].clone();
    assert_eq!(alone["base"]["state"], "none");
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{task}") })).await.unwrap();
    let same = walked(&state, &task_id, json!({})).await["result"].clone();
    assert_eq!(same["base"]["state"], "refused");
    assert!(same["base"]["note"].as_str().unwrap().starts_with("The base and the task are one service"));
}

#[tokio::test]
async fn the_site_is_the_app_the_preview_shows_when_no_address_was_given() {
    let sandbox = Sandbox::new("indexing-preview");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let port = site(shop).await;
    let target = format!("localhost:{port}");
    asked(&state, "preview.open", json!({ "taskId": task_id, "target": target, "origin": "http://127.0.0.1:4477" }))
        .await
        .unwrap();
    let said = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((said["service"].as_str(), said["serviceFrom"].as_str()), (Some(target.as_str()), Some("preview")));
    let result = walked(&state, &task_id, json!({})).await["result"].clone();
    assert_eq!(result["site"], target);
    // With the Preview closed, the address it was last told to show still says where the site is.
    asked(&state, "preview.close", json!({ "taskId": task_id })).await.unwrap();
    let settings = json!({ "address": format!("{target}/tea") });
    asked(&state, "preview.remember", json!({ "taskId": task_id, "settings": settings })).await.unwrap();
    let said = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((said["service"].as_str(), said["serviceFrom"].as_str()), (Some(target.as_str()), Some("preview")));
}
