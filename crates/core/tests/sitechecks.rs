//! The lines of "Done when" about the site of a task, from the press that keeps one to the
//! verdict of the look it asks for.
//!
//! The "sites" are small servers started here, on this machine: one stands for the task's
//! service and one for the base. No real browser is started: where a page is loaded in one, a
//! script stands in for it, and where a page is measured, loads written beforehand do.
#![cfg(unix)]

mod common;

use ae_core::hosts::Hosts;
use ae_core::preview::Previews;
use ae_core::server::{AppState, dispatch};
use ae_core::tools::Tools;
use axum::Router;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use common::*;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::net::TcpListener;

fn html(text: impl Into<String>) -> Response {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], text.into()).into_response()
}

fn file(kind: &'static str, text: impl Into<String>) -> Response {
    ([(header::CONTENT_TYPE, kind)], text.into()).into_response()
}

const DESCRIPTION: &str = "Loose leaf green tea, picked in spring in the hills and sold by the tin, with notes on how to brew a cup of it at home.";

/// A page of the shop at `path`. `title` is left out when it is empty: that is what a task breaks here.
fn page_at(path: &str, title: &str, body: &str) -> String {
    let title = if title.is_empty() { String::new() } else { format!("<title>{title}</title>") };
    format!(
        "<!doctype html><html lang=\"en\"><head>{title}<meta name=\"description\" content=\"{DESCRIPTION}\">\
         <link rel=\"canonical\" href=\"{path}\"><meta name=\"viewport\" content=\"width=device-width\"></head>\
         <body><h1>Green tea</h1>{body}</body></html>"
    )
}

fn tea_page(title: &str, body: &str) -> String {
    page_at("/tea", title, body)
}

const TEXT: &str = "<p>Loose leaf, picked in spring in the hills above the river.</p><p>Brew it at eighty degrees for two minutes, and no longer.</p>";

/// What a shop is asked to be like.
#[derive(Clone, Default)]
struct Shop {
    /// The page of tea has no title.
    untitled: Arc<AtomicBool>,
    /// robots.txt keeps GPTBot out of the whole site.
    shuts_out: Arc<AtomicBool>,
    /// The first page links to a page that is not there.
    dead_link: Arc<AtomicBool>,
}

/// A shop on a free port of this machine. Returns the port.
async fn shop(like: Shop) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().fallback(move |uri: Uri, _headers: HeaderMap| {
        let like = like.clone();
        async move {
            let on = |flag: &AtomicBool| flag.load(Ordering::SeqCst);
            match uri.path() {
                "/" => {
                    let gone = if on(&like.dead_link) { "<a href=\"/gone\">Gone</a>" } else { "" };
                    html(page_at("/", "Tea shop", &format!("<a href=\"/tea\">Tea</a> {gone}{TEXT}")))
                }
                "/tea" => html(tea_page(if on(&like.untitled) { "" } else { "Green tea" }, TEXT)),
                "/robots.txt" => file(
                    "text/plain",
                    if on(&like.shuts_out) {
                        "User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n"
                    } else {
                        "User-agent: *\nAllow: /\n"
                    },
                ),
                "/llms.txt" => file(
                    "text/plain",
                    "# Tea shop\n\n> A small shop that sells tea.\n\n## Pages\n\n- [Tea](/tea): the tea\n",
                ),
                _ => (StatusCode::NOT_FOUND, "No such page").into_response(),
            }
        }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

/// A browser that is named and is not there: a page is read as its server sends it, and nothing real is started.
fn no_browser() -> Tools {
    Tools { browser: Some(PathBuf::from("/nonexistent/ae-test/browser")), ..Tools::default() }
}

/// A core with one idle task in a git project, and the programs it may run.
async fn core_with_task(sandbox: &Sandbox, tools: Tools, first: &str) -> (AppState, String, String) {
    let project = git_project(sandbox);
    // A stand-in for `gh` that knows of no pull request: no real code host is ever asked.
    let gh = fake_tool(
        &sandbox.0.join("hosts"),
        "gh",
        "case \"$1 $2\" in \"auth status\") exit 0 ;; *) echo \"no pull requests found\" >&2; exit 1 ;; esac\n",
    );
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    let hosts = Hosts::with(gh, missing.clone(), missing, "http://127.0.0.1:9/graphql".into());
    let mut state = AppState::new(sandbox.manager_with(hosts));
    state.previews = Arc::new(Previews::with_tools(tools));
    state.manager.lend_previews(state.previews.clone());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", first).await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (state, task.row.id, added.id)
}

/// Says where the site of the task and its base are served.
async fn served(state: &AppState, task_id: &str, port: u16, base: Option<u16>) {
    asked(state, "indexing.set", json!({ "taskId": task_id, "service": format!("localhost:{port}") })).await.unwrap();
    if let Some(base) = base {
        asked(state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{base}") })).await.unwrap();
    }
}

async fn checks(state: &AppState, task_id: &str) -> Value {
    asked(state, "checks.state", json!({ "taskId": task_id })).await.unwrap()
}

fn check_of(all: &Value, id: &str) -> Value {
    all["checks"].as_array().unwrap().iter().find(|check| check["id"] == id).cloned().unwrap_or(Value::Null)
}

/// Keeps a line and gives the id of its check.
async fn kept(state: &AppState, task_id: &str, mut line: Value) -> String {
    line["taskId"] = json!(task_id);
    asked(state, "checks.addSite", line).await.unwrap()["id"].as_str().unwrap().to_string()
}

/// Runs one check and waits for its verdict.
async fn ran(state: &AppState, task_id: &str, id: &str) -> Value {
    asked(state, "checks.run", json!({ "taskId": task_id, "id": id })).await.unwrap();
    let wait = async {
        loop {
            let check = check_of(&checks(state, task_id).await, id);
            if matches!(check["state"].as_str(), Some("passed" | "failed")) {
                return check;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(90), wait).await.expect("the check came to a verdict")
}

fn failures(check: &Value) -> Vec<String> {
    let tail = check["tail"].as_str().unwrap_or_default();
    tail.lines().filter(|line| line.starts_with("FAILED")).map(str::to_string).collect()
}

#[tokio::test]
async fn a_line_kept_about_a_page_is_a_check_of_its_own_kind_that_the_core_runs_itself() {
    let sandbox = Sandbox::new("sitechecks-page");
    let (state, task_id, _) = core_with_task(&sandbox, no_browser(), "What is here?").await;
    let like = Shop::default();
    like.untitled.store(true, Ordering::SeqCst);
    let (port, base) = (shop(like.clone()).await, shop(Shop::default()).await);

    let params = json!({ "kind": "seo", "path": "/tea", "errors": "new", "same": ["canonical", "title"] });
    let id = kept(&state, &task_id, params).await;
    let all = checks(&state, &task_id).await;
    let check = check_of(&all, &id);
    assert_eq!(
        (check["kind"].as_str(), check["command"].as_str(), check["title"].as_str(), check["from"].as_str()),
        (
            Some("seo"),
            Some("seo \"/tea\": no new errors, canonical and title as the base"),
            Some("SEO of \"/tea\""),
            Some("you")
        )
    );
    // It counts in the task it was kept from, whatever the task changed.
    assert_eq!(
        (check["on"].clone(), check["state"].clone(), check["site"]["here"].clone()),
        (json!(true), json!("none"), json!(true))
    );

    // Nobody said where the site is: the check fails in words, and says how to say it.
    let nowhere = ran(&state, &task_id, &id).await;
    assert_eq!(nowhere["state"], "failed");
    assert!(nowhere["tail"].as_str().unwrap().contains("FAILED: No service of this task is known."), "{nowhere}");

    // With the site known and no base, what is new cannot be told.
    served(&state, &task_id, port, None).await;
    let alone = ran(&state, &task_id, &id).await;
    assert_eq!(failures(&alone).len(), 1, "{alone}");
    assert!(failures(&alone)[0].contains("No base is known for this task. Start the base branch"), "{alone}");

    // With the base beside it: the task took the title away, and the line names both things.
    served(&state, &task_id, port, Some(base)).await;
    let broken = ran(&state, &task_id, &id).await;
    assert_eq!((broken["state"].as_str(), broken["exitCode"].as_i64()), (Some("failed"), Some(1)));
    let tail = broken["tail"].as_str().unwrap();
    assert!(
        tail.starts_with(&format!("`/tea` at localhost:{port} was read as its server sends it, without JavaScript (")),
        "{tail}"
    );
    assert!(tail.contains(&format!("and set against the base at localhost:{base}.")), "{tail}");
    assert!(tail.contains("error, new with this task: "), "{tail}");
    assert_eq!(
        failures(&broken),
        [
            "FAILED: 1 new error on `/tea`",
            "FAILED: The title of `/tea` is not the base's: “Green tea” on the base, none with this task"
        ]
    );
    assert_eq!(checks(&state, &task_id).await["failed"], 1);

    // The page is a file of the task, sent as it is: the finding opens that file, as a problem a linter names does.
    let folder = state.manager.cwd(&task_id).unwrap();
    std::fs::create_dir_all(folder.join("public")).unwrap();
    std::fs::write(folder.join("public/tea.html"), tea_page("", TEXT)).unwrap();
    let placed = ran(&state, &task_id, &id).await;
    let problems = placed["problems"].as_array().cloned().unwrap_or_default();
    let named = problems.iter().find(|problem| problem["path"] == "public/tea.html");
    let named = named.unwrap_or_else(|| panic!("no finding names the file: {placed}"));
    assert!(named["line"].as_u64().is_some_and(|line| line >= 1), "{named}");
    assert!(named["message"].as_str().unwrap().starts_with("error, new with this task: "), "{named}");

    // The title is back: the same line holds, and says what it held.
    like.untitled.store(false, Ordering::SeqCst);
    let mended = ran(&state, &task_id, &id).await;
    assert_eq!(mended["state"], "passed", "{mended}");
    assert!(
        mended["tail"]
            .as_str()
            .unwrap()
            .ends_with("PASSED: no new errors; the canonical address and title are those of the base.")
    );

    // One line for one page: asked again otherwise, it takes the place of the one that was there.
    let again = kept(&state, &task_id, json!({ "kind": "seo", "path": "/tea", "errors": "any" })).await;
    assert_eq!(again, id);
    let all = checks(&state, &task_id).await;
    assert_eq!(check_of(&all, &id)["command"], "seo \"/tea\": no errors");
    assert_eq!(all["checks"].as_array().unwrap().iter().filter(|c| c["kind"] == "seo").count(), 1);

    // A line typed by hand is the line, not a command for a shell; one that does not read says so.
    asked(&state, "checks.add", json!({ "taskId": task_id, "command": "indexing: no new errors" })).await.unwrap();
    let typed = checks(&state, &task_id).await;
    let walk = typed["checks"].as_array().unwrap().iter().find(|c| c["kind"] == "indexing").cloned().unwrap();
    assert_eq!(
        (walk["title"].as_str(), walk["command"].as_str()),
        (Some("Indexing of the site"), Some("indexing: no new errors"))
    );
    let unread = asked(&state, "checks.add", json!({ "taskId": task_id, "command": "seo \"/tea\": be good" })).await;
    assert!(unread.unwrap_err().to_string().contains("not a line about the SEO of a page that can be checked"));
    let unknown =
        asked(&state, "checks.addSite", json!({ "taskId": task_id, "kind": "geo", "allowed": ["TeaBot"] })).await;
    assert!(unknown.unwrap_err().to_string().contains("TeaBot is not a crawler that is looked at"));

    // It is taken away like any check somebody added.
    asked(&state, "checks.remove", json!({ "taskId": task_id, "id": id })).await.unwrap();
    assert_eq!(check_of(&checks(&state, &task_id).await, &id), Value::Null);
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_walk_and_a_look_for_ai_search_leave_what_they_found_where_their_panels_show_it() {
    let sandbox = Sandbox::new("sitechecks-site");
    let (state, task_id, _) = core_with_task(&sandbox, no_browser(), "What is here?").await;
    let like = Shop::default();
    like.dead_link.store(true, Ordering::SeqCst);
    like.shuts_out.store(true, Ordering::SeqCst);
    let (port, base) = (shop(like.clone()).await, shop(Shop::default()).await);
    served(&state, &task_id, port, Some(base)).await;

    let walk = kept(&state, &task_id, json!({ "kind": "indexing", "errors": "new" })).await;
    let walked = ran(&state, &task_id, &walk).await;
    assert_eq!(walked["state"], "failed", "{walked}");
    let tail = walked["tail"].as_str().unwrap();
    assert!(tail.contains("Address  Answer  Errors  Warnings\n/gone    404     1       0"), "{tail}");
    assert!(tail.contains("error, new with this task: /gone answers 404"), "{tail}");
    assert_eq!(failures(&walked), ["FAILED: 1 new error on the site"]);
    // The panel of Checks has the walk the line made.
    let panel = asked(&state, "indexing.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(panel["result"]["counts"]["new"], 1);
    assert_eq!(panel["result"]["base"]["counts"]["errors"], 0);

    let geo = kept(
        &state,
        &task_id,
        json!({ "kind": "geo", "allowed": ["gptbot", "ClaudeBot"], "llmsLinks": true, "errors": "new" }),
    )
    .await;
    let all = checks(&state, &task_id).await;
    assert_eq!(
        check_of(&all, &geo)["command"],
        "geo: GPTBot and ClaudeBot are allowed; llms.txt links answer 200; no new errors"
    );
    let looked = ran(&state, &task_id, &geo).await;
    assert_eq!(looked["state"], "failed", "{looked}");
    let failed = failures(&looked);
    assert_eq!(failed.len(), 1, "{looked}");
    assert!(
        failed[0].starts_with("FAILED: GPTBot is not let in. Closed: /robots.txt keeps it from the whole site"),
        "{looked}"
    );
    let block = asked(&state, "aisearch.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(block["result"]["base"]["state"], "compared");
    assert!(block["result"]["base"]["counts"]["errors"].is_u64());

    // Both mended, both hold.
    like.dead_link.store(false, Ordering::SeqCst);
    like.shuts_out.store(false, Ordering::SeqCst);
    assert_eq!(ran(&state, &task_id, &walk).await["state"], "passed");
    let let_in = ran(&state, &task_id, &geo).await;
    assert_eq!(let_in["state"], "passed", "{let_in}");
    assert!(
        let_in["tail"]
            .as_str()
            .unwrap()
            .ends_with("PASSED: GPTBot and ClaudeBot are let in; the links of llms.txt answer 200; no new errors.")
    );

    // What was found is what the description of a merge request starts with.
    let summary = ae_core::sitechecks::summary(&state.manager, &task_id, None).unwrap();
    assert!(summary.starts_with("**SEO / AI search / Vitals: was → is**\n\n"), "{summary}");
    let walk_line =
        summary.lines().find(|line| line.starts_with("- Indexing of the site, ")).expect("the walk is in the summary");
    assert!(walk_line.contains(": no errors, ") && walk_line.contains(" → no errors, "), "{summary}");
    assert!(summary.contains("\n- AI search: "), "{summary}");
    // The request card offers it as the description, under what the commits say. The branch was
    // never pushed, so no code host is asked for anything.
    let folder = state.manager.cwd(&task_id).unwrap();
    git(&folder, &["remote", "add", "origin", "git@github.com:x/shop.git"]);
    let card = asked(&state, "mr.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(card["defaults"]["body"], format!("{summary}\n"));
    // Looked at before the newest commit, it says so.
    let later = ae_core::sitechecks::summary(&state.manager, &task_id, Some(u64::MAX)).unwrap();
    assert!(later.lines().filter(|line| line.ends_with(", checked before the last commit")).count() >= 2, "{later}");
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_summary_tells_a_handful_of_pages_and_counts_the_rest() {
    let sandbox = Sandbox::new("sitechecks-summary");
    let (state, task_id, _) = core_with_task(&sandbox, no_browser(), "What is here?").await;
    // A site with a page at every address, as the Preview walks through when somebody clicks about.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app =
        Router::new().fallback(|uri: Uri| async move { html(page_at(uri.path(), "Green tea of the hills", TEXT)) });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let shown = json!({ "taskId": task_id, "target": format!("localhost:{port}"), "origin": "http://127.0.0.1:4477" });
    asked(&state, "preview.open", shown).await.unwrap();
    assert_eq!(ae_core::sitechecks::summary(&state.manager, &task_id, None), None, "nothing was looked at yet");

    // The Preview looks at every page it shows: eleven of them here.
    for at in 0..11 {
        let page = json!({ "taskId": task_id, "path": format!("/p{at}"), "compare": false });
        asked(&state, "seo.check", page).await.unwrap();
    }
    // And one page has a line of "Done when", which looked at it itself.
    let id = kept(&state, &task_id, json!({ "kind": "seo", "path": "/kept", "errors": "any" })).await;
    ran(&state, &task_id, &id).await;

    let summary = ae_core::sitechecks::summary(&state.manager, &task_id, None).unwrap();
    let pages: Vec<&str> = summary.lines().filter(|line| line.starts_with("- SEO of ")).collect();
    assert_eq!(pages.len(), 8, "{summary}");
    assert!(
        pages[0].starts_with("- SEO of `/kept`: "),
        "the page with a line is told whatever else was looked at: {summary}"
    );
    assert!(pages.iter().all(|line| line.ends_with("(the base was not compared with)")), "{summary}");
    assert!(summary.contains("\n- 4 more pages were looked at in the Preview and not told here"), "{summary}");
    state.manager.stop_all().await;
}

/// A browser that writes out a page it was given beforehand: the task's, or the base's by the port asked for.
fn dom_browser(sandbox: &Sandbox, base_port: u16) -> Tools {
    let dir = sandbox.0.join("tools");
    let script = format!(
        "here=\"$(dirname \"$0\")\"\nfor word in \"$@\"; do url=\"$word\"; done\ncase \"$*\" in *--dump-dom*) ;; *) exit 3;; esac\n\
         case \"$url\" in *:{base_port}/*) cat \"$here/base.html\";; *) cat \"$here/task.html\";; esac\n"
    );
    Tools { browser: Some(fake_tool(&dir, "browser", &script)), ..Tools::default() }
}

#[tokio::test]
async fn a_page_is_loaded_in_a_browser_to_hold_it_to_what_it_sends_without_javascript() {
    let sandbox = Sandbox::new("sitechecks-nojs");
    let base = shop(Shop::default()).await;
    let tools = dom_browser(&sandbox, base);
    let (state, task_id, _) = core_with_task(&sandbox, tools, "What is here?").await;
    // The task's server sends a page that says "Loading"; the browser shows the page whole.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let sends_whole = Arc::new(AtomicBool::new(false));
    let whole = sends_whole.clone();
    let app = Router::new().fallback(move || {
        let whole = whole.clone();
        async move { html(tea_page("Green tea", if whole.load(Ordering::SeqCst) { TEXT } else { "<p>Loading</p>" })) }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    std::fs::write(sandbox.0.join("tools/task.html"), tea_page("Green tea", TEXT)).unwrap();
    std::fs::write(sandbox.0.join("tools/base.html"), tea_page("Green tea", TEXT)).unwrap();
    served(&state, &task_id, port, Some(base)).await;

    let id = kept(
        &state,
        &task_id,
        json!({ "kind": "nojs", "path": "/tea", "share": 90, "notLess": true, "notMoved": true }),
    )
    .await;
    let check = check_of(&checks(&state, &task_id).await, &id);
    assert_eq!(
        check["command"],
        "nojs \"/tea\": at least 90 % of the text in the HTML, no less of the text in the HTML than on the base, nothing moved out of the HTML"
    );
    let moved = ran(&state, &task_id, &id).await;
    assert_eq!(moved["state"], "failed", "{moved}");
    let tail = moved["tail"].as_str().unwrap();
    assert!(tail.contains("loaded in a browser to see what a reader sees"), "{tail}");
    assert!(tail.contains("On the base: 100 %."), "{tail}");
    assert!(
        tail.contains(
            "moved out of the HTML with this task: “Loose leaf, picked in spring in the hills above the river.”"
        ),
        "{tail}"
    );
    let failed = failures(&moved);
    assert_eq!(failed.len(), 3, "{tail}");
    assert!(failed[0].contains("of the text of `/tea` is in the HTML, and at least 90 % was asked"), "{tail}");
    assert!(
        failed[1].starts_with("FAILED: Less of the text of `/tea` is in the HTML than on the base: 100 % on the base"),
        "{tail}"
    );
    assert!(
        failed[2].starts_with("FAILED: 2 stretches of text the base sends in its HTML come only after JavaScript now"),
        "{tail}"
    );

    // The SEO of the same page is read as it stands, since a browser showed it.
    let seo = kept(&state, &task_id, json!({ "kind": "seo", "path": "/tea", "errors": "new" })).await;
    let stands = ran(&state, &task_id, &seo).await;
    assert_eq!(stands["state"], "passed", "{stands}");
    assert!(
        stands["tail"]
            .as_str()
            .unwrap()
            .contains("was read as it stands after its scripts ran, and set against the base"),
        "{stands}"
    );

    // The server sends the page whole again.
    sends_whole.store(true, Ordering::SeqCst);
    let held = ran(&state, &task_id, &id).await;
    assert_eq!(held["state"], "passed", "{held}");
    assert!(held["tail"].as_str().unwrap().ends_with(
        "PASSED: 100 % of the text is in the HTML; no less of the text than on the base; nothing moved out of the HTML."
    ));
    let summary = ae_core::sitechecks::summary(&state.manager, &task_id, None).unwrap();
    assert!(summary.contains("- SEO of `/tea`: "), "{summary}");
    assert!(summary.contains("- Text of `/tea` that is in the HTML without JavaScript: 100 % → 100 %"), "{summary}");
    // Nothing a browser was given to write in is left behind.
    let left: Vec<_> =
        std::fs::read_dir(sandbox.data().join("tmp/pages")).map(|all| all.flatten().collect()).unwrap_or_default();
    assert!(left.is_empty(), "{left:?}");

    // Without a browser the line cannot be checked, and says what it needs.
    state.manager.lend_previews(Arc::new(Previews::with_tools(no_browser())));
    let blind = ran(&state, &task_id, &id).await;
    assert_eq!(blind["state"], "failed");
    assert!(
        blind["tail"]
            .as_str()
            .unwrap()
            .contains("FAILED: Seeing a page as a reader sees it needs Chrome, Chromium or Edge"),
        "{blind}"
    );
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_real_browser_shows_what_a_page_builds_after_its_scripts_ran() {
    if ae_core::shots::find_browser(&Tools::default()).is_none() {
        eprintln!(
            "a_real_browser_shows_what_a_page_builds_after_its_scripts_ran: skipped. No Chrome, Chromium or Edge was found on this computer, so no page was loaded."
        );
        return;
    }
    let sandbox = Sandbox::new("sitechecks-real");
    let (state, task_id, _) = core_with_task(&sandbox, Tools::default(), "What is here?").await;
    // A page that sends a word and writes its text a moment after it loaded, as an app built in the browser does.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().fallback(|| async {
        let script = "<script>setTimeout(function () { document.getElementById('app').innerHTML = \
                      '<p>Loose leaf, picked in spring in the hills above the river.</p><p>Brew it at eighty degrees for two minutes, and no longer.</p>'; }, 300);</script>";
        html(tea_page("Green tea", &format!("<div id=\"app\">Loading</div>{script}")))
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    served(&state, &task_id, port, None).await;

    let id = kept(&state, &task_id, json!({ "kind": "nojs", "path": "/tea", "share": 90 })).await;
    let built = ran(&state, &task_id, &id).await;
    let tail = built["tail"].as_str().unwrap();
    assert_eq!(built["state"], "failed", "{tail}");
    // The browser saw the two paragraphs the script wrote; the HTML has the heading alone.
    let share: u64 = tail
        .lines()
        .find_map(|line| line.strip_suffix(" words.")?.split(" % of the text a reader sees").next()?.parse().ok())
        .unwrap_or_else(|| panic!("no share was said: {tail}"));
    assert!((1..40).contains(&share), "{tail}");
    assert!(failures(&built)[0].contains("and at least 90 % was asked"), "{tail}");
    let left: Vec<_> =
        std::fs::read_dir(sandbox.data().join("tmp/pages")).map(|all| all.flatten().collect()).unwrap_or_default();
    assert!(left.is_empty(), "{left:?}");
    state.manager.stop_all().await;
}

/// Loads as a browser would have measured them: `task` and `base` are the largest paint of each.
fn loads(task: f64, base: f64, shift: f64) -> Value {
    let load = |largest: f64, shift: f64| {
        json!({
            "status": 200, "now": largest + 3000.0, "quiet": true,
            "viewport": { "width": 412, "height": 823 },
            "firstByte": 300, "firstPaint": largest - 200.0,
            "largest": { "time": largest, "size": 144_000, "url": "/hero.png",
                "element": { "tag": "img", "selector": "#hero", "width": 480, "height": 300 } },
            "shifts": if shift > 0.0 { json!([{ "time": largest + 400.0, "value": shift, "sources": [] }]) } else { json!([]) },
            "tasks": [],
            "requests": [{ "url": "/tea", "kind": "document", "mime": "text/html", "bytes": 1244, "status": 200 }],
        })
    };
    json!({ "task": [load(task, shift), load(task - 20.0, shift), load(task + 30.0, shift)],
            "base": [load(base, 0.0), load(base - 20.0, 0.0), load(base + 30.0, 0.0)] })
}

#[tokio::test]
async fn a_line_about_speed_measures_the_page_itself_with_no_preview_open() {
    let sandbox = Sandbox::new("sitechecks-speed");
    let stand_in = sandbox.0.join("loads.json");
    std::fs::write(&stand_in, loads(1900.0, 1600.0, 0.3).to_string()).unwrap();
    // The browser is any file that is there: with loads written beforehand it is never started.
    let tools = Tools { browser: std::env::current_exe().ok(), vitals: Some(stand_in.clone()), ..Tools::default() };
    let (state, task_id, _) = core_with_task(&sandbox, tools, "What is here?").await;
    let (port, base) = (shop(Shop::default()).await, shop(Shop::default()).await);
    served(&state, &task_id, port, Some(base)).await;

    let id = kept(
        &state,
        &task_id,
        json!({ "kind": "vitals", "path": "/tea", "profile": "mobile",
                "against": [{ "metric": "lcp", "percent": 10 }], "atMost": [{ "metric": "cls", "value": 0.1 }] }),
    )
    .await;
    let check = check_of(&checks(&state, &task_id).await, &id);
    assert_eq!(
        (check["title"].as_str(), check["command"].as_str()),
        (
            Some("Speed of \"/tea\" on mobile"),
            Some("vitals \"/tea\" mobile: LCP not slower than the base by more than 10 %, CLS ≤ 0.1")
        )
    );
    let slow = ran(&state, &task_id, &id).await;
    assert_eq!(slow["state"], "failed", "{slow}");
    let tail = slow["tail"].as_str().unwrap();
    assert!(tail.contains(&format!("`/tea` at localhost:{port} was loaded 5 times")), "{tail}");
    assert!(tail.contains(&format!("in turns with the base at localhost:{base}.")), "{tail}");
    assert!(tail.contains("\nLCP     1.9 s   1.6 s   +18.8 %   1.88 s to 1.93 s\n"), "{tail}");
    assert!(tail.contains("\nTBT     0 ms    0 ms    the same  0 ms to 0 ms\n"), "{tail}");
    assert_eq!(
        failures(&slow),
        [
            "FAILED: LCP of `/tea` is worse than the base by more than 10 %: 1.6 s on the base, 1.9 s with this task (+18.8 %)",
            "FAILED: CLS of `/tea` is 0.3, and at most 0.1 was asked"
        ]
    );
    // What it measured is the task's last measurement, as one started in the Preview is.
    let known = asked(&state, "vitals.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(known["last"]["mobile"]["metrics"]["lcp"]["median"], 1900.0);
    assert_eq!((known["last"]["mobile"]["path"].as_str(), known["going"].clone()), (Some("/tea"), Value::Null));

    // The page loads as the base's does: the same line holds.
    std::fs::write(&stand_in, loads(1650.0, 1600.0, 0.02).to_string()).unwrap();
    let fast = ran(&state, &task_id, &id).await;
    assert_eq!(fast["state"], "passed", "{fast}");
    let summary = ae_core::sitechecks::summary(&state.manager, &task_id, None).unwrap();
    assert!(summary.contains("- Vitals of `/tea` on mobile: LCP 1.6 s → 1.65 s, CLS 0 → 0.02"), "{summary}");

    // A check that is stopped gets no verdict, and the place to measure is free again.
    std::fs::write(
        &stand_in,
        json!({ "task": loads(1650.0, 1600.0, 0.0)["task"], "base": [], "waitMs": 60_000 }).to_string(),
    )
    .unwrap();
    asked(&state, "checks.run", json!({ "taskId": task_id, "id": id })).await.unwrap();
    let going = async {
        while asked(&state, "vitals.get", json!({ "taskId": task_id })).await.unwrap()["going"].is_null() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), going).await.expect("the measurement began");
    asked(&state, "checks.stop", json!({ "taskId": task_id, "id": id })).await.unwrap();
    let freed = async {
        while !asked(&state, "vitals.get", json!({ "taskId": task_id })).await.unwrap()["going"].is_null() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(20), freed)
        .await
        .expect("the measurement ended when the check was stopped");
    assert_eq!(check_of(&checks(&state, &task_id).await, &id)["state"], "none");
    state.manager.stop_all().await;
}

#[tokio::test]
async fn the_set_of_a_project_reaches_every_task_that_changes_the_frontend() {
    let sandbox = Sandbox::new("sitechecks-set");
    let (state, task_id, project_id) = core_with_task(&sandbox, no_browser(), "What is here?").await;
    let folder = state.manager.cwd(&task_id).unwrap();

    // A project starts with a set that asks nothing.
    let before = asked(&state, "health.siteSet", json!({ "projectId": project_id })).await.unwrap();
    assert_eq!(before["lines"], json!([]));
    assert_eq!((before["set"]["routes"].clone(), before["set"]["everyTask"].clone()), (json!(["/"]), json!(false)));
    assert_eq!(before["set"]["percent"], 10.0);
    assert!(before["set"]["frontend"].as_array().unwrap().contains(&json!("*.tsx")));

    let mut set = before["set"].clone();
    set["routes"] = json!(["/", "/tea"]);
    set["seo"] = json!(true);
    set["indexing"] = json!(true);
    let kept = asked(&state, "health.siteSet", json!({ "projectId": project_id, "set": set })).await.unwrap();
    assert_eq!(
        kept["lines"],
        json!([
            "seo \"/\": no new errors, canonical and title as the base",
            "seo \"/tea\": no new errors, canonical and title as the base",
            "indexing: no new errors"
        ])
    );

    // The task changed no file of the frontend: the lines are there, off, and do not count.
    let all = checks(&state, &task_id).await;
    let of_set: Vec<Value> =
        all["checks"].as_array().unwrap().iter().filter(|c| c["from"] == "the project's set").cloned().collect();
    assert_eq!(of_set.len(), 3);
    assert!(of_set.iter().all(|check| check["on"] == false && check["site"]["applies"] == false), "{of_set:?}");
    assert_eq!(of_set[0]["site"]["files"], json!([]));
    let total = all["total"].as_u64().unwrap();

    // A file that no page is made of changes nothing; a page does.
    std::fs::write(folder.join("src/server.rs"), "fn main() {}\n").unwrap();
    state.manager.checks.note_change(&task_id);
    assert!(
        checks(&state, &task_id).await["checks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["from"] != "the project's set" || c["on"] == false)
    );
    std::fs::create_dir_all(folder.join("src/pages")).unwrap();
    std::fs::write(folder.join("src/pages/Tea.tsx"), "export const Tea = () => <h1>Tea</h1>;\n").unwrap();
    state.manager.checks.note_change(&task_id);
    let all = checks(&state, &task_id).await;
    let of_set: Vec<Value> =
        all["checks"].as_array().unwrap().iter().filter(|c| c["from"] == "the project's set").cloned().collect();
    assert!(of_set.iter().all(|check| check["on"] == true), "{of_set:?}");
    assert_eq!(of_set[0]["site"]["files"], json!(["src/pages/Tea.tsx"]));
    assert_eq!(all["total"].as_u64().unwrap(), total + 3);

    // A task that begins after the set was kept has the lines from its first moment, and they
    // wait for it to change the frontend like any other's.
    let mut events = state.manager.subscribe();
    let second = state.manager.create(&project_id, "mock", "Something else").await.unwrap().row.id;
    until(&mut events, &second, |e| state_is(e, "idle")).await;
    let fresh = checks(&state, &second).await;
    let lines: Vec<&str> = fresh["checks"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|c| c["from"] == "the project's set")
        .filter_map(|c| c["command"].as_str())
        .collect();
    assert_eq!(lines.len(), 3, "{fresh}");
    assert!(fresh["checks"].as_array().unwrap().iter().all(|c| c["from"] != "the project's set" || c["on"] == false));

    // One of them is wanted in this task all the same, and one is not wanted in the first.
    let walk = fresh["checks"].as_array().unwrap().iter().find(|c| c["kind"] == "indexing").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    asked(&state, "checks.turnHere", json!({ "taskId": second, "id": walk, "on": true })).await.unwrap();
    assert_eq!(check_of(&checks(&state, &second).await, &walk)["on"], true);
    asked(&state, "checks.turnHere", json!({ "taskId": task_id, "id": walk, "on": false })).await.unwrap();
    let off_here = check_of(&checks(&state, &task_id).await, &walk);
    assert_eq!((off_here["on"].clone(), off_here["site"]["here"].clone()), (json!(false), json!(false)));
    assert_eq!(off_here["site"]["project"], true, "it is off here and on for the project");
    // That word is taken back: the line stands as the project has it.
    asked(&state, "checks.turnHere", json!({ "taskId": task_id, "id": walk })).await.unwrap();
    assert_eq!(check_of(&checks(&state, &task_id).await, &walk)["on"], true);
    let lint = asked(&state, "checks.turnHere", json!({ "taskId": task_id, "id": "lint", "on": false })).await;
    assert!(lint.unwrap_err().to_string().starts_with("Only a line about the site of a task"));

    // A line somebody keeps by hand about the same page stands for the set's.
    let own =
        asked(&state, "checks.addSite", json!({ "taskId": task_id, "kind": "seo", "path": "/tea", "errors": "any" }))
            .await
            .unwrap();
    let all = checks(&state, &task_id).await;
    let about_tea: Vec<&Value> =
        all["checks"].as_array().unwrap().iter().filter(|c| c["title"] == "SEO of \"/tea\"").collect();
    assert_eq!(about_tea.len(), 1);
    assert_eq!((about_tea[0]["id"].clone(), about_tea[0]["from"].clone()), (own["id"].clone(), json!("you")));

    // The project says every task: the second task has them on though it changed nothing.
    let mut every = kept["set"].clone();
    every["everyTask"] = json!(true);
    asked(&state, "health.siteSet", json!({ "projectId": project_id, "set": every })).await.unwrap();
    let all = checks(&state, &second).await;
    assert!(
        all["checks"].as_array().unwrap().iter().filter(|c| c["from"] == "the project's set").all(|c| c["on"] == true)
    );

    // A line of the set is turned off for the project like any check, and cannot be removed.
    let seo_home = all["checks"].as_array().unwrap().iter().find(|c| c["title"] == "SEO of \"/\"").unwrap()["id"]
        .as_str()
        .unwrap()
        .to_string();
    let removed = asked(&state, "checks.remove", json!({ "taskId": second, "id": seo_home })).await;
    assert!(removed.unwrap_err().to_string().contains("written from the project's set, can be turned off"));
    asked(&state, "health.turnCheck", json!({ "projectId": project_id, "id": seo_home, "on": false })).await.unwrap();
    let turned_off = check_of(&checks(&state, &second).await, &seo_home);
    assert_eq!((turned_off["on"].clone(), turned_off["site"]["project"].clone()), (json!(false), json!(false)));
    // The health of the projects shows the set and its lines.
    let health = asked(&state, "health.get", json!({})).await.unwrap();
    let project =
        health["projects"].as_array().unwrap().iter().find(|p| p["projectId"] == project_id.as_str()).unwrap().clone();
    assert_eq!(project["site"]["routes"], json!(["/", "/tea"]));
    assert!(health["crawlers"].as_array().unwrap().contains(&json!("GPTBot")));
    assert!(health["frontend"].as_array().unwrap().contains(&json!("public/**")));
    assert!(project["checks"].as_array().unwrap().iter().any(|c| c["command"] == "indexing: no new errors"));

    // A set that cannot be kept says why, and what was kept stays.
    let wrong =
        asked(&state, "health.siteSet", json!({ "projectId": project_id, "set": { "routes": ["tea"], "seo": true } }))
            .await;
    assert!(wrong.unwrap_err().to_string().contains("is not a page of the site"));
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_task_written_from_findings_brings_the_lines_of_its_done_when_with_it() {
    let sandbox = Sandbox::new("sitechecks-own");
    let first = "Fix what search robots find wrong on /tea: 1 finding\n\n- [error] The page has no title.\n\nDone when:\n- seo \"/tea\": no errors\n- the page looks and works as it did\n";
    let (state, task_id, project_id) = core_with_task(&sandbox, no_browser(), first).await;
    let all = checks(&state, &task_id).await;
    let own: Vec<Value> =
        all["checks"].as_array().unwrap().iter().filter(|c| c["from"] == "this task").cloned().collect();
    assert_eq!(own.len(), 1, "{all}");
    assert_eq!(
        (own[0]["kind"].as_str(), own[0]["command"].as_str(), own[0]["on"].clone(), own[0]["state"].as_str()),
        (Some("seo"), Some("seo \"/tea\": no errors"), json!(true), Some("none"))
    );
    assert_eq!(own[0]["site"]["own"], true);
    // Nothing ran by being written down.
    assert_eq!(all["running"], 0);

    // It is the task's alone: another task of the project has no such line.
    let mut events = state.manager.subscribe();
    let other = state.manager.create(&project_id, "mock", "Something else").await.unwrap().row.id;
    until(&mut events, &other, |e| state_is(e, "idle")).await;
    assert!(checks(&state, &other).await["checks"].as_array().unwrap().iter().all(|c| c["from"] != "this task"));

    // It runs like any line about the site, is turned off in the task, and is taken out of the task.
    let port = shop(Shop::default()).await;
    served(&state, &task_id, port, None).await;
    let id = own[0]["id"].as_str().unwrap().to_string();
    let held = ran(&state, &task_id, &id).await;
    assert_eq!(held["state"], "passed", "{held}");
    asked(&state, "checks.turn", json!({ "taskId": task_id, "id": id, "on": false })).await.unwrap();
    assert_eq!(check_of(&checks(&state, &task_id).await, &id)["on"], false);
    asked(&state, "checks.remove", json!({ "taskId": task_id, "id": id })).await.unwrap();
    assert_eq!(check_of(&checks(&state, &task_id).await, &id), Value::Null);
    state.manager.stop_all().await;
}
