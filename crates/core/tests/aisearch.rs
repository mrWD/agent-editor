//! The block "AI search" of Checks, from the command to what is kept.
//!
//! The "sites" are small servers started here, on this machine. One of them has a firewall that
//! knows a crawler by its name, as the firewalls of real sites do. Nothing asks a model: the two
//! commands that are for one give back a message, and send nothing.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use axum::Router;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use common::*;
use serde_json::{Value, json};
use std::path::PathBuf;
use tokio::net::TcpListener;

/// A page written to be read without scripts, with a question and its answer.
const TEA: &str = r#"<!doctype html>
<html lang="en">
<head>
<title>How to brew green tea</title>
</head>
<body>
<h1>How to brew green tea</h1>
<h2>How hot should the water be?</h2>
<p>Between 70 and 80 degrees. Hotter water makes the tea bitter.</p>
<a href="/cups">Cups</a>
</body>
</html>
"#;

const LLMS: &str =
    "# Tea shop\n\n> Loose leaf tea from Uji.\n\n## Pages\n\n- [Brewing](/tea): how to brew\n- [Lost](/lost.md)\n";

fn html(page: impl Into<String>) -> Response {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], page.into()).into_response()
}

fn file(text: &'static str) -> Response {
    ([(header::CONTENT_TYPE, "text/plain; charset=utf-8")], text).into_response()
}

/// A site on a free port of this machine: every request is answered by `answer`, which is given
/// the path and the name the reader gave itself. Returns the port.
async fn site(answer: impl Fn(&str, &str) -> Response + Clone + Send + Sync + 'static) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().fallback(move |uri: Uri, headers: HeaderMap| {
        let answer = answer.clone();
        async move {
            let name = headers.get(header::USER_AGENT).and_then(|name| name.to_str().ok()).unwrap_or_default();
            answer(uri.path(), name)
        }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

/// A shop that lets every crawler in by its robots.txt, and whose firewall turns one of them away.
fn shop(path: &str, name: &str) -> Response {
    match path {
        "/robots.txt" => file("User-agent: *\nDisallow: /admin\n"),
        "/llms.txt" => file(LLMS),
        "/" | "/tea" | "/cups" if name.contains("PerplexityBot") => StatusCode::FORBIDDEN.into_response(),
        "/" => html(TEA.replace("How to brew green tea", "Tea shop")),
        "/tea" => html(TEA),
        "/cups" => html(TEA.replace("How to brew green tea", "Cups")),
        _ => (StatusCode::NOT_FOUND, "No such page").into_response(),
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

fn by<'a>(list: &'a Value, name: &str, value: &str) -> &'a Value {
    let all = list.as_array().unwrap();
    all.iter().find(|one| one[name] == value).unwrap_or_else(|| panic!("nothing with {name} {value} in {all:?}"))
}

#[tokio::test]
async fn one_command_looks_at_the_crawlers_the_files_for_models_and_one_page_and_keeps_what_it_found() {
    let sandbox = Sandbox::new("aisearch-check");
    let (state, task_id, folder) = core_with_task(&sandbox).await;
    let port = site(shop).await;
    // The llms.txt the site serves is a file of the task.
    std::fs::create_dir_all(folder.join("public")).unwrap();
    std::fs::write(folder.join("public/llms.txt"), LLMS).unwrap();

    let before = asked(&state, "aisearch.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (before["service"].as_str(), before["path"].as_str(), before["crawlers"].as_u64()),
        (Some(""), Some("/"), Some(18))
    );
    assert_eq!(before["result"], Value::Null);
    let refused = asked(&state, "aisearch.check", json!({ "taskId": task_id })).await.unwrap_err().to_string();
    assert!(refused.starts_with("No service of this task is known."), "{refused}");

    let service = format!("localhost:{port}");
    asked(&state, "aisearch.set", json!({ "taskId": task_id, "service": service, "path": "/tea#steps" }))
        .await
        .unwrap();
    let kept = asked(&state, "aisearch.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((kept["service"].as_str(), kept["path"].as_str()), (Some(service.as_str()), Some("/tea")));
    let elsewhere = asked(&state, "aisearch.set", json!({ "taskId": task_id, "path": "//other.example/" })).await;
    assert!(elsewhere.is_err(), "only a page of the app is looked at");

    // The page as the page script would hand it over: the same page, after its scripts ran.
    let shown = json!({ "html": TEA });
    let result = asked(&state, "aisearch.check", json!({ "taskId": task_id, "shown": shown })).await.unwrap();
    assert_eq!(
        (result["site"].as_str(), result["path"].as_str(), result["second"].as_str()),
        (Some(service.as_str()), Some("/tea"), Some("/tea"))
    );
    assert_eq!(result["shown"], true);
    assert_eq!(result["base"]["state"], "none");

    let crawlers = &result["crawlers"];
    assert_eq!(crawlers.as_array().unwrap().len(), 18);
    let turned_away = by(crawlers, "token", "PerplexityBot");
    assert_eq!(
        (turned_away["level"].as_str(), turned_away["purpose"].as_str(), turned_away["goesBy"].as_str()),
        (Some("error"), Some("search"), Some("*"))
    );
    assert_eq!(
        turned_away["doors"],
        json!([
            { "path": "/", "status": 403, "verdict": "refused", "said": "answers 403 where a browser gets 200" },
            { "path": "/tea", "status": 403, "verdict": "refused", "said": "answers 403 where a browser gets 200" },
        ])
    );
    let let_in = by(crawlers, "token", "ClaudeBot");
    assert_eq!(
        (let_in["level"].as_str(), let_in["by"].as_str(), let_in["purpose"].as_str()),
        (Some("good"), Some("Anthropic"), Some("training"))
    );
    assert_eq!(let_in["patterns"], json!(["/admin"]));
    assert_eq!((let_in["routes"].as_u64(), let_in["closedCount"].as_u64()), (Some(2), Some(0)));

    // The lines of the page: what it tells AI systems, its text without JavaScript, how quotable it is.
    let page = &result["page"];
    assert_eq!(by(page, "kind", "ai.told")["level"], "good");
    let text = by(page, "kind", "ai.text");
    assert_eq!(text["text"], "100% of the text a reader sees is in the HTML the server sends (23 of 23 words).");
    let answers = by(page, "kind", "quote.answers");
    assert_eq!(
        (answers["level"].as_str(), answers["text"].as_str()),
        (Some("good"), Some("The one heading that is a question is followed by a short answer (up to 80 words)."))
    );
    assert!(!answers["why"].as_str().unwrap().is_empty());
    assert_eq!(by(page, "kind", "quote.author")["level"], "warning");
    assert!(
        page.as_array().unwrap().iter().all(|line| line.get("score").is_none()),
        "a line is words, never a number out of a hundred"
    );

    // llms.txt: read by its format, its links asked, and known as a file of the task.
    let first = &result["files"][0];
    assert_eq!(
        (first["path"].as_str(), first["state"].as_str(), first["title"].as_str()),
        (Some("/llms.txt"), Some("there"), Some("Tea shop"))
    );
    assert_eq!((first["links"].as_u64(), first["file"].as_str()), (Some(2), Some("public/llms.txt")));
    assert_eq!(result["files"][1]["state"], "absent");
    let dead = by(&result["llms"], "kind", "llms.link");
    assert_eq!(
        (dead["level"].as_str(), dead["text"].as_str()),
        (Some("error"), Some("`/llms.txt`, line 8: the link to `/lost.md` answers 404."))
    );
    assert_eq!(result["counts"]["errors"], 2, "the crawler that is turned away, and the dead link");

    // What was found is kept with the task.
    let kept = asked(&state, "aisearch.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(kept["result"]["at"], result["at"]);
    assert_eq!(kept["result"]["crawlers"], result["crawlers"]);

    // Whoever hands a page over says which page it is: that one is looked at, whatever is kept.
    let first = asked(&state, "aisearch.check", json!({ "taskId": task_id, "path": "/", "shown": { "html": TEA } }))
        .await
        .unwrap();
    assert_eq!((first["path"].as_str(), first["second"].as_str()), (Some("/"), Some("/cups")));

    // Without the page as it stands, the line on text says that it could not be compared.
    let alone = asked(&state, "aisearch.check", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (alone["shown"].clone(), by(&alone["page"], "kind", "ai.text")["level"].as_str()),
        (json!(false), Some("note"))
    );
}

#[tokio::test]
async fn with_a_base_what_the_task_changed_for_ai_search_is_marked() {
    let sandbox = Sandbox::new("aisearch-base");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let base = site(shop).await;
    // The task closed the site to one crawler and took the dead link out of llms.txt.
    let task = site(|path, name| match path {
        "/robots.txt" => file("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nDisallow: /admin\n"),
        "/llms.txt" => file("# Tea shop\n\n> Loose leaf tea from Uji.\n\n## Pages\n\n- [Brewing](/tea): how to brew\n"),
        _ => shop(path, name),
    })
    .await;
    asked(&state, "aisearch.set", json!({ "taskId": task_id, "service": format!("localhost:{task}") })).await.unwrap();
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{base}") })).await.unwrap();

    let result = asked(&state, "aisearch.check", json!({ "taskId": task_id })).await.unwrap();
    // How the base stood by itself goes along: a crawler turned away and a dead link of llms.txt are its two errors.
    assert_eq!(
        result["base"],
        json!({ "state": "compared", "address": format!("localhost:{base}"), "from": "here", "counts": { "errors": 2, "warnings": 3 } })
    );
    let closed = by(&result["crawlers"], "token", "GPTBot");
    assert_eq!((closed["against"].as_str(), closed["whole"].clone()), (Some("new"), json!(true)));
    assert_eq!(closed["was"], "Let in by `/robots.txt`, and the server answers it as it answers a browser.");
    assert_eq!(by(&result["crawlers"], "token", "PerplexityBot")["against"], "before", "turned away on the base too");
    assert_eq!(by(&result["crawlers"], "token", "ClaudeBot")["against"], Value::Null);
    let fixed: Vec<&str> =
        result["fixed"].as_array().unwrap().iter().map(|line| line["kind"].as_str().unwrap()).collect();
    assert_eq!(fixed, ["llms.link"]);
    assert_eq!(by(&result["page"], "kind", "quote.author")["against"], "before");

    let alone = asked(&state, "aisearch.check", json!({ "taskId": task_id, "compare": false })).await.unwrap();
    assert_eq!(alone["base"]["state"], "none");
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{task}") })).await.unwrap();
    let same = asked(&state, "aisearch.check", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(same["base"]["state"], "refused");
    assert_eq!(same["base"]["address"], format!("localhost:{task}"));
}

#[tokio::test]
async fn a_model_is_asked_only_through_a_message_the_user_sees_first() {
    let sandbox = Sandbox::new("aisearch-model");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let port = site(shop).await;
    asked(&state, "aisearch.set", json!({ "taskId": task_id, "service": format!("localhost:{port}"), "path": "/tea" }))
        .await
        .unwrap();
    let said_before = state.manager.history(&task_id).unwrap().len();

    let draft = asked(&state, "aisearch.draft", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(draft["pages"], 2, "the first page and the one it links to; the site has no sitemap");
    let message = draft["message"].as_str().unwrap();
    assert!(message.starts_with("Draft an `llms.txt` for this site:"), "{message}");
    assert!(message.contains("- `/cups`: “Cups”. Headings: Cups; How hot should the water be?"), "{message}");
    assert!(
        message.contains("If the project does not say what that is, ask me."),
        "nobody said where the site is published"
    );

    let question = asked(&state, "aisearch.question", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((question["words"].as_u64(), question["cut"].clone()), (Some(23), json!(false)));
    let message = question["message"].as_str().unwrap();
    assert!(message.starts_with("Below is the text of the page `/tea` (“How to brew green tea”)"), "{message}");
    assert!(message.contains("Write 3 to 5 questions"));
    assert!(
        message.contains(
            "## How hot should the water be?\n\nBetween 70 and 80 degrees. Hotter water makes the tea bitter."
        ),
        "{message}"
    );

    // Nothing was sent: the agent of the task heard nothing of either.
    assert_eq!(state.manager.history(&task_id).unwrap().len(), said_before);
}

#[tokio::test]
async fn the_page_can_be_shown_through_a_way_of_its_own_to_be_asked_how_it_stands() {
    let sandbox = Sandbox::new("aisearch-frame");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let port = site(shop).await;
    asked(&state, "aisearch.set", json!({ "taskId": task_id, "service": format!("localhost:{port}") })).await.unwrap();
    let opened =
        asked(&state, "aisearch.frame", json!({ "taskId": task_id, "origin": "http://127.0.0.1:4477" })).await.unwrap();
    let relay = opened["port"].as_u64().unwrap() as u16;
    assert!(relay != 0 && relay != port);
    // The way leads to the task's site, and the page that comes through it carries the page's script.
    let through = tokio::task::spawn_blocking(move || {
        ureq::get(&format!("http://127.0.0.1:{relay}/tea")).call().unwrap().body_mut().read_to_string().unwrap()
    })
    .await
    .unwrap();
    assert!(through.contains("How to brew green tea") && through.contains("/__ae_preview/page.js"), "{through}");
    // It is not the Preview of the task: that one was never opened.
    assert_eq!(asked(&state, "preview.state", json!({ "taskId": task_id })).await.unwrap()["relay"], Value::Null);
}
