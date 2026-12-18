//! The speed of a page, measured for real: a browser of this computer is started and loads a
//! small page that is served here.
//!
//! The page does what slow pages do, on purpose and by known amounts: its picture is heavy and
//! has no sizes, a banner comes late and pushes the text down, and a script holds the page for
//! a third of a second. So the numbers can be checked for sense, not only for being there.
//!
//! A computer without Chrome, Chromium or Edge cannot make these measurements. The tests that
//! need one then say so and pass without having measured anything; the arithmetic is tested in
//! the core itself, with loads made up for the purpose.
#![cfg(unix)]

mod common;

use ae_core::preview::Previews;
use ae_core::server::{AppState, dispatch};
use ae_core::shots::find_browser;
use ae_core::tools::Tools;
use axum::Router;
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::IntoResponse;
use common::*;
use serde_json::{Value, json};
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::broadcast::Receiver;

/// One measurement at a time, as the core itself insists: the tests of this file take turns.
static ONE_AT_A_TIME: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether this computer has a browser to measure with. Says so when it has none.
fn has_browser(test: &str) -> bool {
    let found = find_browser(&Tools::default());
    if found.is_none() {
        eprintln!("{test}: skipped. No Chrome, Chromium or Edge was found on this computer, so nothing was measured.");
    }
    found.is_some()
}

/// A PNG of noise, which does not pack: it weighs what a photograph weighs.
fn heavy_png(width: u32, height: u32) -> Vec<u8> {
    let mut rows = Vec::new();
    let mut seed = 7u32;
    for _ in 0..height {
        // Each row begins with a byte that says its pixels are written as they are.
        let mut row = vec![0u8];
        row.extend((0..width * 3).map(|_| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12_345);
            (seed >> 16) as u8
        }));
        rows.extend(row);
    }
    let mut packer = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    packer.write_all(&rows).unwrap();
    let part = |kind: &[u8; 4], body: &[u8]| {
        let mut check = flate2::Crc::new();
        check.update(kind);
        check.update(body);
        let mut part = (body.len() as u32).to_be_bytes().to_vec();
        part.extend_from_slice(kind);
        part.extend_from_slice(body);
        part.extend_from_slice(&check.sum().to_be_bytes());
        part
    };
    let mut head = Vec::new();
    head.extend_from_slice(&width.to_be_bytes());
    head.extend_from_slice(&height.to_be_bytes());
    head.extend_from_slice(&[8, 2, 0, 0, 0]);
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    out.extend(part(b"IHDR", &head));
    out.extend(part(b"IDAT", &packer.finish().unwrap()));
    out.extend(part(b"IEND", &[]));
    out
}

/// How a page of these tests is made slow.
#[derive(Clone, Copy)]
struct Slow {
    /// For how long a script holds the page, a moment after it loaded. In milliseconds.
    blocks: u32,
    /// The picture has no sizes, a banner comes late, and a script in the head is waited for.
    careless: bool,
}

fn page(slow: Slow) -> String {
    let (sizes, head_script) = match slow.careless {
        true => ("", r#"<script src="/head.js"></script>"#),
        false => (r#" width="480" height="300""#, r#"<script src="/head.js" defer></script>"#),
    };
    let banner = match slow.careless {
        true => {
            r#"var banner = document.createElement('div');
      banner.id = 'banner';
      banner.textContent = 'Free delivery this week';
      banner.style.cssText = 'height: 90px; padding: 10px';
      document.getElementById('slot').appendChild(banner);"#
        }
        false => "",
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Tea</title>
<style>body {{ margin: 20px; font: 16px/1.5 sans-serif }}</style>
{head_script}
</head>
<body>
<h1>Green tea</h1>
<div id="slot"></div>
<img id="hero" src="/hero.png" alt="A field of tea"{sizes}>
<p id="text">Picked in May on the slopes above the river.</p>
<script>
  window.addEventListener('load', function () {{
    setTimeout(function () {{
      {banner}
    }}, 500);
    setTimeout(function () {{
      var until = performance.now() + {blocks};
      while (performance.now() < until) {{}}
    }}, 150);
  }});
</script>
</body>
</html>"#,
        blocks = slow.blocks
    )
}

/// What a site of these tests was asked: how often for its page, and under what names.
#[derive(Default)]
struct Asked {
    pages: AtomicUsize,
    agents: Mutex<Vec<String>>,
}

/// A site on a free port of this machine that serves one page at `/tea` with its picture and its
/// script. `/never` is a page whose picture never comes.
async fn site(slow: Slow) -> (u16, Arc<Asked>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let asked = Arc::new(Asked::default());
    let seen = asked.clone();
    let picture = Arc::new(heavy_png(480, 300));
    let app = Router::new().fallback(move |uri: Uri, headers: HeaderMap| {
        let (seen, picture) = (seen.clone(), picture.clone());
        async move {
            let html = |page: String| ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], page).into_response();
            match uri.path() {
                "/tea" => {
                    seen.pages.fetch_add(1, Ordering::SeqCst);
                    let agent =
                        headers.get(header::USER_AGENT).and_then(|value| value.to_str().ok()).unwrap_or_default();
                    seen.agents.lock().unwrap().push(agent.to_string());
                    html(page(slow))
                }
                "/never" => html(
                    r#"<!doctype html><title>Waiting</title><h1>Waiting</h1><img src="/stuck.png" alt="">"#.to_string(),
                ),
                // The picture comes a moment after the page, as one does from a real server.
                "/hero.png" => {
                    tokio::time::sleep(Duration::from_millis(80)).await;
                    ([(header::CONTENT_TYPE, "image/png")], picture.as_ref().clone()).into_response()
                }
                "/head.js" => {
                    tokio::time::sleep(Duration::from_millis(40)).await;
                    ([(header::CONTENT_TYPE, "text/javascript")], "window.shop = {};").into_response()
                }
                "/stuck.png" => {
                    tokio::time::sleep(Duration::from_secs(600)).await;
                    StatusCode::NOT_FOUND.into_response()
                }
                _ => (StatusCode::NOT_FOUND, "No such page").into_response(),
            }
        }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (port, asked)
}

/// A core with one idle task, and the browser this computer has.
async fn core_with_task(sandbox: &Sandbox, tools: Tools) -> (AppState, String) {
    let project = git_project(sandbox);
    let mut state = AppState::new(sandbox.manager());
    state.previews = Arc::new(Previews::with_tools(tools));
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (state, task.row.id)
}

/// Shows the app at `port` in the Preview of the task, as the interface does before anything is measured.
async fn show(state: &AppState, task_id: &str, port: u16) {
    let target = format!("localhost:{port}");
    let params = json!({ "taskId": task_id, "target": target, "origin": "http://127.0.0.1:4477" });
    dispatch(state, "preview.open", &params).await.unwrap();
}

/// Waits for something the core says about the speed of the task's page.
async fn said(events: &mut Receiver<Value>, task_id: &str, event: &str, patience: Duration) -> Value {
    let wait = async {
        loop {
            let message = events.recv().await.expect("event stream stays open");
            if message["event"] == event && message["data"]["taskId"] == task_id {
                return message["data"].clone();
            }
        }
    };
    tokio::time::timeout(patience, wait).await.unwrap_or_else(|_| panic!("the core never said {event}"))
}

/// Measures a page to the end and gives the result, or why there is none.
async fn measured(state: &AppState, task_id: &str, ask: Value) -> Result<Value, String> {
    let mut events = state.manager.subscribe();
    let mut params = ask;
    params["taskId"] = json!(task_id);
    let profile = params["profile"].as_str().unwrap_or("mobile").to_string();
    dispatch(state, "vitals.run", &params).await.map_err(|why| why.to_string())?;
    let done = said(&mut events, task_id, "vitals.done", Duration::from_secs(240)).await;
    match done["problem"].as_str() {
        Some(problem) => Err(problem.to_string()),
        None => {
            Ok(dispatch(state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap()["last"][profile].clone())
        }
    }
}

/// What is left of the browsers that were started: the folders of their profiles, and the
/// programs that were started with one of them.
fn left_behind(sandbox: &Sandbox) -> (Vec<PathBuf>, Vec<String>) {
    let kept = sandbox.data().join("tmp").join("vitals");
    let folders =
        std::fs::read_dir(&kept).map(|all| all.flatten().map(|entry| entry.path()).collect()).unwrap_or_default();
    let listed = std::process::Command::new("ps").args(["-axo", "command"]).output().unwrap();
    let listed = String::from_utf8_lossy(&listed.stdout).into_owned();
    let within = kept.to_string_lossy().into_owned();
    let running = listed.lines().filter(|line| line.contains(&within)).map(str::to_string).collect();
    (folders, running)
}

/// Waits for the programs of a browser to be gone: they are stopped, and stopping takes a moment.
async fn nothing_left(sandbox: &Sandbox) {
    for _ in 0..100 {
        let (folders, running) = left_behind(sandbox);
        if folders.is_empty() && running.is_empty() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("something of the browser outlived the measurement: {:?}", left_behind(sandbox));
}

fn number(result: &Value, metric: &str) -> f64 {
    result["metrics"][metric]["median"].as_f64().unwrap_or_else(|| panic!("no {metric} in {result:#}"))
}

fn kinds(causes: &Value) -> Vec<&str> {
    causes.as_array().unwrap().iter().map(|cause| cause["kind"].as_str().unwrap()).collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_is_measured_in_a_real_browser_and_its_numbers_make_sense() {
    let _turn = ONE_AT_A_TIME.lock().await;
    if !has_browser("a_page_is_measured_in_a_real_browser_and_its_numbers_make_sense") {
        return;
    }
    let sandbox = Sandbox::new("vitals-real");
    let (state, task_id) = core_with_task(&sandbox, Tools::default()).await;
    let (port, asked) = site(Slow { blocks: 300, careless: true }).await;
    show(&state, &task_id, port).await;

    let before = dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap();
    assert!(before["browser"].is_string(), "the browser is named before anything is measured: {before}");
    assert_eq!(
        (&before["needs"], &before["going"], &before["last"]["desktop"]),
        (&Value::Null, &Value::Null, &Value::Null)
    );

    let result = measured(&state, &task_id, json!({ "path": "/tea", "profile": "desktop", "loads": 3 })).await.unwrap();
    assert_eq!(
        (result["loads"].as_u64(), result["asked"].as_u64(), &result["stopped"]),
        (Some(3), Some(3), &json!(false))
    );
    assert_eq!(result["status"], 200);
    assert_eq!(result["base"]["state"], "none");
    // One load that is not counted, then the three that are.
    assert_eq!(asked.pages.load(Ordering::SeqCst), 4);

    // The times come in the order things happen in, and none is absurd for a page served from here.
    let (ttfb, fcp, lcp) = (number(&result, "ttfb"), number(&result, "fcp"), number(&result, "lcp"));
    assert!(ttfb > 0.0 && ttfb <= fcp && fcp <= lcp, "first byte {ttfb}, first paint {fcp}, largest paint {lcp}");
    assert!(lcp >= 80.0, "the picture is the largest thing, and it takes 80 ms to come: {lcp}");
    assert!(lcp < 20_000.0, "a page of this computer does not take {lcp} ms");
    // The picture is the largest thing drawn, in every load, and is named so it can be found again.
    let largest = &result["largest"];
    assert_eq!((&largest["element"]["tag"], &largest["element"]["selector"]), (&json!("img"), &json!("#hero")));
    assert_eq!(largest["element"]["text"], "A field of tea");
    assert!(largest["url"].as_str().unwrap().ends_with("/hero.png"));
    assert_eq!(largest["same"], 3);

    // The banner pushed the picture and the text down by its height, after the page had loaded.
    let cls = number(&result, "cls");
    assert!(cls > 0.01 && cls < 1.0, "the page moved by {cls}");
    let moved: Vec<&str> =
        result["shifted"].as_array().unwrap().iter().filter_map(|one| one["element"]["selector"].as_str()).collect();
    assert!(moved.contains(&"#text") && moved.contains(&"#hero"), "what moved: {moved:?}");
    let text = result["shifted"].as_array().unwrap().iter().find(|one| one["element"]["selector"] == "#text").unwrap();
    assert!(text["moved"][1].as_f64().unwrap() >= 100.0, "the text went down by the banner's 110 pixels: {text}");

    // The script held the page for 300 ms: 250 of them count as blocking. A busy computer adds to that, never takes away.
    let tbt = number(&result, "tbt");
    assert!((200.0..5000.0).contains(&tbt), "the page was blocked for {tbt} ms");
    assert!(result["tasks"]["longest"][0]["duration"].as_f64().unwrap() >= 290.0);

    // What it weighed, by kind: the page, its script and its picture, which is most of it.
    let weight = &result["weight"];
    let of_kind =
        |kind: &str| weight["kinds"].as_array().unwrap().iter().find(|one| one["kind"] == kind).unwrap().clone();
    assert_eq!((of_kind("document")["requests"].as_u64(), of_kind("script")["requests"].as_u64()), (Some(1), Some(1)));
    assert_eq!(of_kind("picture")["requests"], 1);
    assert!(of_kind("picture")["bytes"].as_u64().unwrap() > 400_000, "noise does not pack: {weight}");
    assert!(weight["bytes"].as_u64().unwrap() > of_kind("picture")["bytes"].as_u64().unwrap());

    // The load whose weight is told, on a line of time by the page's own clock: the page first,
    // asked for at 0, then its script and its picture, each taking as long as the server held it.
    let line = &result["timeline"];
    let on_line = line["requests"].as_array().unwrap();
    let span_of = |name: &str| {
        let one = on_line.iter().find(|one| one["name"] == name).unwrap_or_else(|| panic!("no {name} in {line:#}"));
        (one["start"].as_f64().unwrap(), one["end"].as_f64().unwrap())
    };
    assert_eq!((&on_line[0]["name"], &on_line[0]["start"]), (&json!("/tea"), &json!(0.0)), "{line:#}");
    let (picture, script) = (span_of("/hero.png"), span_of("/head.js"));
    assert!(picture.1 - picture.0 >= 75.0, "the picture is held back 80 ms: {picture:?}");
    assert!(script.1 - script.0 >= 35.0, "the script is held back 40 ms: {script:?}");
    // The picture is drawn once it has come, and the line reaches past both.
    let largest = line["largest"].as_f64().unwrap();
    assert!(picture.1 <= largest + 1.0, "the picture came at {} and was drawn at {largest}", picture.1);
    assert!(line["end"].as_f64().unwrap() >= largest.max(picture.1));
    // What moved in that load and what held it up are on the line too, with the numbers they make.
    assert!(line["shifts"].as_array().unwrap().iter().any(|shift| shift["value"].as_f64().unwrap() > 0.0));
    assert!(line["tasks"].as_array().unwrap().iter().any(|task| task["duration"].as_f64().unwrap() >= 290.0));
    assert!(line["blocking"].as_f64().unwrap() >= 200.0, "{line:#}");

    // And the usual causes it shows, each with the thing it is about.
    assert_eq!(kinds(&result["causes"]), ["picture.unsized", "blocking.script", "picture.format"]);
    assert_eq!(result["causes"][0]["items"][0]["selector"], "#hero");
    assert_eq!(result["causes"][1]["items"][0]["name"], "/head.js");
    assert_eq!(result["causes"][2]["items"][0]["name"], "/hero.png");

    // The browser named itself as one with a window, to a site that might care.
    let agents = asked.agents.lock().unwrap().clone();
    assert!(agents.iter().all(|agent| agent.contains("Chrome/") && !agent.contains("Headless")), "{agents:?}");
    // Nothing of it is left: no program, no profile.
    nothing_left(&sandbox).await;
    state.manager.stop_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_base_is_loaded_in_turns_with_the_task_and_the_task_is_set_against_it() {
    let _turn = ONE_AT_A_TIME.lock().await;
    if !has_browser("the_base_is_loaded_in_turns_with_the_task_and_the_task_is_set_against_it") {
        return;
    }
    let sandbox = Sandbox::new("vitals-base");
    let (state, task_id) = core_with_task(&sandbox, Tools::default()).await;
    // The task made the page careless, and its script heavy: the base holds the page for nothing.
    let (port, asked) = site(Slow { blocks: 600, careless: true }).await;
    let (base_port, base_asked) = site(Slow { blocks: 0, careless: false }).await;
    show(&state, &task_id, port).await;
    let base = json!({ "taskId": task_id, "base": format!("localhost:{base_port}") });
    dispatch(&state, "seo.set", &base).await.unwrap();

    let result = measured(&state, &task_id, json!({ "path": "/tea", "profile": "desktop", "loads": 3 })).await.unwrap();
    assert_eq!(result["base"]["state"], "compared");
    assert_eq!(result["base"]["address"], format!("localhost:{base_port}"));
    // Both were loaded as often: once uncounted, three times counted.
    assert_eq!((asked.pages.load(Ordering::SeqCst), base_asked.pages.load(Ordering::SeqCst)), (4, 4));
    assert_eq!(result["metrics"]["lcp"]["base"]["values"].as_array().unwrap().len(), 3);

    // 600 ms of blocking against none: worse, by more than any allowance, and beyond doubt.
    let blocked = &result["metrics"]["tbt"];
    assert!(blocked["base"]["median"].as_f64().unwrap() < 100.0, "the base blocks for next to nothing: {blocked}");
    assert_eq!((&blocked["against"]["verdict"], &blocked["against"]["over"]), (&json!("worse"), &json!(true)));
    // The base keeps room for its picture and shows no banner: nothing moves there.
    assert_eq!(result["metrics"]["cls"]["base"]["median"], 0.0);
    assert_eq!(result["metrics"]["cls"]["against"]["over"], true);
    // What the task brought is marked as new; the heavy picture was there before.
    let causes = &result["causes"];
    assert_eq!(kinds(causes), ["picture.unsized", "blocking.script", "picture.format"]);
    assert_eq!(causes[0]["items"][0]["against"], "new");
    assert_eq!(causes[1]["items"][0]["against"], "new");
    assert_eq!(causes[2]["items"][0]["against"], "before");
    assert_eq!(result["base"]["largest"]["element"]["selector"], "#hero");
    // The base asks for the same page, script and picture: on the line of time nothing is new.
    let on_line = result["timeline"]["requests"].as_array().unwrap();
    assert!(on_line.len() >= 3 && on_line.iter().all(|one| one["against"] == "before"), "{on_line:#?}");
    assert!(result["base"]["timeline"]["largest"].as_f64().unwrap() > 0.0, "the base's moments: {:#}", result["base"]);

    // A base that is the task's own service is refused, in words, and the page is measured alone.
    let same = json!({ "taskId": task_id, "base": format!("localhost:{port}") });
    dispatch(&state, "seo.set", &same).await.unwrap();
    let alone = measured(&state, &task_id, json!({ "path": "/tea", "profile": "desktop", "loads": 3 })).await.unwrap();
    assert_eq!(alone["base"]["state"], "refused");
    assert!(alone["base"]["note"].as_str().unwrap().contains("are one service"));
    assert_eq!(alone["metrics"]["lcp"]["against"], Value::Null);
    nothing_left(&sandbox).await;
    state.manager.stop_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_phone_is_a_slow_network_a_small_screen_and_a_name_of_its_own() {
    let _turn = ONE_AT_A_TIME.lock().await;
    if !has_browser("the_phone_is_a_slow_network_a_small_screen_and_a_name_of_its_own") {
        return;
    }
    let sandbox = Sandbox::new("vitals-phone");
    let (state, task_id) = core_with_task(&sandbox, Tools::default()).await;
    let (port, asked) = site(Slow { blocks: 0, careless: false }).await;
    show(&state, &task_id, port).await;

    let result = measured(&state, &task_id, json!({ "path": "/tea", "profile": "mobile", "loads": 3 })).await.unwrap();
    assert_eq!(result["profile"]["id"], "mobile");
    // Every answer is held back by more than half a second, the page's own first of all.
    let ttfb = number(&result, "ttfb");
    assert!(ttfb >= 500.0, "the first byte came after {ttfb} ms on a network that holds each answer for 563");
    // The picture of half a megabyte takes seconds at 1.5 Mbit/s.
    assert!(number(&result, "lcp") >= 2000.0, "the largest paint came after {} ms", number(&result, "lcp"));
    let agents = asked.agents.lock().unwrap().clone();
    assert!(agents.iter().all(|agent| agent.contains("Android") && agent.contains("Mobile")), "{agents:?}");

    // The measurement of each profile is kept by itself.
    let kept = dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((&kept["last"]["mobile"]["path"], &kept["last"]["desktop"]), (&json!("/tea"), &Value::Null));
    nothing_left(&sandbox).await;
    state.manager.stop_all().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_measurement_that_is_stopped_or_fails_leaves_no_browser_behind() {
    let _turn = ONE_AT_A_TIME.lock().await;
    if !has_browser("a_measurement_that_is_stopped_or_fails_leaves_no_browser_behind") {
        return;
    }
    let sandbox = Sandbox::new("vitals-stop");
    let (state, task_id) = core_with_task(&sandbox, Tools::default()).await;
    let (port, _) = site(Slow { blocks: 0, careless: false }).await;
    show(&state, &task_id, port).await;

    // A page whose picture never comes would be waited for until the limit. It is stopped instead.
    let mut events = state.manager.subscribe();
    let ask = json!({ "taskId": task_id, "path": "/never", "profile": "desktop", "loads": 3 });
    assert_eq!(dispatch(&state, "vitals.run", &ask).await.unwrap(), json!({ "started": true }));
    let doing = said(&mut events, &task_id, "vitals.progress", Duration::from_secs(60)).await;
    assert_eq!((&doing["warming"], &doing["base"], doing["of"].as_u64()), (&json!(true), &json!(false), Some(4)));
    // While it goes, a second one is refused, and anyone who asks is told what it is doing.
    let again = dispatch(&state, "vitals.run", &ask).await.unwrap_err().to_string();
    assert_eq!(again, "The page of this task is being measured already. Wait for it, or stop it.");
    let going = dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(going["going"]["warming"], true);
    // The browser is running by now, or about to: once it is, it is stopped with the measurement.
    for _ in 0..200 {
        if !left_behind(&sandbox).1.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(!left_behind(&sandbox).1.is_empty(), "the browser was started for the measurement");
    assert_eq!(
        dispatch(&state, "vitals.stop", &json!({ "taskId": task_id })).await.unwrap(),
        json!({ "stopped": true })
    );
    let done = said(&mut events, &task_id, "vitals.done", Duration::from_secs(60)).await;
    assert_eq!(done["problem"], "The measurement was stopped before a load was counted, so there is nothing to show.");
    nothing_left(&sandbox).await;
    let after = dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((&after["going"], &after["problem"]), (&Value::Null, &done["problem"]));
    assert_eq!(
        dispatch(&state, "vitals.stop", &json!({ "taskId": task_id })).await.unwrap(),
        json!({ "stopped": false })
    );

    // A service that is not there: said in words to act on, and the browser is gone again.
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let nobody = listener.local_addr().unwrap().port();
    drop(listener);
    show(&state, &task_id, nobody).await;
    let failed =
        measured(&state, &task_id, json!({ "path": "/tea", "profile": "desktop", "loads": 3 })).await.unwrap_err();
    assert_eq!(
        failed,
        format!("Nothing answers at localhost:{nobody}. Start the service, or show another address in the Preview.")
    );
    nothing_left(&sandbox).await;
    state.manager.stop_all().await;
}

#[tokio::test]
async fn without_a_browser_or_a_page_nothing_is_started_and_the_reason_is_said() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let sandbox = Sandbox::new("vitals-none");
    // A browser that was named and is not there: never the real one of this computer.
    let missing = Tools { browser: Some(PathBuf::from("/nonexistent/ae-test/browser")), ..Tools::default() };
    let (mut state, task_id) = core_with_task(&sandbox, missing).await;
    let (port, asked) = site(Slow { blocks: 0, careless: false }).await;
    show(&state, &task_id, port).await;
    let needs = "Measuring a page needs Chrome, Chromium or Edge on this computer: it is loaded in that browser, without a window. Install one of them and press Measure again.";

    let known = dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((&known["browser"], &known["needs"]), (&Value::Null, &json!(needs)));
    // What can be chosen is said all the same: the profiles with their numbers, and how many loads.
    assert_eq!(known["loads"], json!({ "usual": 5, "fewest": 3, "most": 9 }));
    assert_eq!(known["profiles"][0]["id"], "mobile");
    assert!(known["profiles"][0]["says"].as_str().unwrap().contains("a processor slowed 4 times"));
    assert_eq!(known["percent"], 10.0);
    let ask = json!({ "taskId": task_id, "path": "/tea" });
    assert_eq!(dispatch(&state, "vitals.run", &ask).await.unwrap_err().to_string(), needs);
    assert_eq!(asked.pages.load(Ordering::SeqCst), 0, "the page was not asked for");

    // The allowance against the base is kept for the project, and read with care.
    dispatch(&state, "vitals.set", &json!({ "taskId": task_id, "percent": 25 })).await.unwrap();
    assert_eq!(dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap()["percent"], 25.0);
    let refused = dispatch(&state, "vitals.set", &json!({ "taskId": task_id, "percent": -3 })).await.unwrap_err();
    assert_eq!(refused.to_string(), "The allowance is a number of percent from 0 to 500.");

    // With a browser and no page on show there is nothing to measure. The browser is any file: it is never started.
    let any = Tools { browser: std::env::current_exe().ok(), ..Tools::default() };
    state.previews = Arc::new(Previews::with_tools(any));
    let said = dispatch(&state, "vitals.run", &ask).await.unwrap_err().to_string();
    assert_eq!(said, "Show the app in the Preview first: there is no page to measure.");
    assert!(dispatch(&state, "vitals.get", &json!({ "taskId": "no-such-task" })).await.is_err());
    assert_eq!(left_behind(&sandbox), (Vec::new(), Vec::new()));
    state.manager.stop_all().await;
}

/// The loads a stand-in hands out: the task's page blocks and moves, the base's does neither.
fn stand_in_loads() -> Value {
    let load = |largest: f64, shift: f64, blocks: f64| {
        json!({
            "status": 200, "now": largest + 3000.0, "quiet": true,
            "viewport": { "width": 412, "height": 823 },
            "firstByte": 570, "firstPaint": largest - 200.0,
            "largest": {
                "time": largest, "size": 144_000, "url": "/hero.png",
                "element": { "tag": "img", "id": "hero", "text": "A field of tea", "width": 480, "height": 300, "selector": "#hero" },
            },
            "shifts": if shift > 0.0 { json!([{ "time": largest + 400.0, "value": shift, "sources": [
                { "element": { "tag": "p", "selector": "#text" }, "from": { "y": 414 }, "to": { "y": 524 } },
            ] }]) } else { json!([]) },
            "tasks": if blocks > 0.0 { json!([{ "start": largest + 100.0, "duration": blocks }]) } else { json!([]) },
            "requests": [
                { "url": "/tea", "kind": "document", "mime": "text/html", "bytes": 1244, "status": 200 },
                { "url": "/hero.png", "kind": "picture", "mime": "image/png", "bytes": 812_000, "status": 200 },
            ],
        })
    };
    json!({
        "task": [load(1900.0, 0.07, 500.0), load(1880.0, 0.07, 480.0), load(1930.0, 0.07, 520.0)],
        "base": [load(1600.0, 0.0, 0.0), load(1580.0, 0.0, 0.0), load(1640.0, 0.0, 0.0)],
    })
}

#[tokio::test]
async fn loads_written_beforehand_stand_in_for_a_browser_and_go_through_the_same_arithmetic() {
    let _turn = ONE_AT_A_TIME.lock().await;
    let sandbox = Sandbox::new("vitals-canned");
    let file = sandbox.0.join("loads.json");
    std::fs::write(&file, stand_in_loads().to_string()).unwrap();
    // The browser is any file that is there: with loads written beforehand it is never started.
    let tools = Tools { browser: std::env::current_exe().ok(), vitals: Some(file.clone()), ..Tools::default() };
    let (state, task_id) = core_with_task(&sandbox, tools).await;
    let (port, asked) = site(Slow { blocks: 0, careless: false }).await;
    let (base_port, _) = site(Slow { blocks: 0, careless: false }).await;
    show(&state, &task_id, port).await;
    let base = json!({ "taskId": task_id, "base": format!("localhost:{base_port}") });
    dispatch(&state, "seo.set", &base).await.unwrap();

    let mut events = state.manager.subscribe();
    let ask = json!({ "taskId": task_id, "path": "/tea", "profile": "mobile", "loads": 3 });
    dispatch(&state, "vitals.run", &ask).await.unwrap();
    // What it is doing is said before every load: the two that are not counted, then the task and the
    // base in turns, with who goes first changing from round to round.
    let mut order = Vec::new();
    loop {
        let message = tokio::time::timeout(Duration::from_secs(30), events.recv()).await.unwrap().unwrap();
        if message["data"]["taskId"] != task_id.as_str() {
            continue;
        }
        match message["event"].as_str() {
            Some("vitals.progress") => {
                let doing = &message["data"];
                let side = if doing["base"] == true { "base" } else { "task" };
                order.push(match doing["warming"] == true {
                    true => format!("{side} uncounted"),
                    false => format!("{side} {}", doing["load"]),
                });
                assert_eq!(doing["of"], 8);
            }
            Some("vitals.done") => {
                assert_eq!(message["data"]["problem"], Value::Null);
                break;
            }
            _ => {}
        }
    }
    assert_eq!(order, ["task uncounted", "base uncounted", "task 1", "base 1", "base 2", "task 2", "task 3", "base 3"]);
    assert_eq!(asked.pages.load(Ordering::SeqCst), 0, "no browser asked the site for anything");

    let result = dispatch(&state, "vitals.get", &json!({ "taskId": task_id })).await.unwrap()["last"]["mobile"].clone();
    assert_eq!(result["metrics"]["lcp"]["median"], 1900.0);
    assert_eq!(
        result["metrics"]["lcp"]["against"],
        json!({ "change": 18.8, "verdict": "worse", "over": true, "doubt": null })
    );
    assert_eq!(result["base"]["state"], "compared");
    assert_eq!(result["base"]["weight"]["bytes"], 813_244);
    assert_eq!(result["percent"], 10.0);
    // The addresses of the loads are those of the page that was asked for.
    assert_eq!(result["causes"][0]["items"][0]["name"], "/hero.png");
    assert_eq!(result["largest"]["url"], format!("http://localhost:{port}/hero.png"));

    // A base nothing answers at is left out, in words, and the task's page is measured alone.
    let mut alone = stand_in_loads();
    alone["base"] = json!([]);
    std::fs::write(&file, alone.to_string()).unwrap();
    let result = measured(&state, &task_id, ask.clone()).await.unwrap();
    assert_eq!(result["base"]["state"], "silent");
    assert_eq!(
        result["base"]["note"],
        format!(
            "Nothing answers at localhost:{base_port}, where the base should run, so the page was measured without it."
        )
    );
    assert_eq!((result["loads"].as_u64(), &result["metrics"]["lcp"]["against"]), (Some(3), &Value::Null));
    state.manager.stop_all().await;
}
