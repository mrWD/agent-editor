//! The SEO check of a page in the Preview, from the command to the answer.
//!
//! The "sites" are small servers started here, on this machine: one whose server sends its pages
//! whole (as server rendering gives them), one that sends a shell and builds the page in the
//! browser, and one that serves the files of the task as they are. Nothing runs a browser here:
//! the page "as it stands" is handed over the way the page script of the Preview would hand it,
//! as HTML with the places of its elements beside it.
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

/// A page that has everything the checks ask for but a description, with one picture nobody described.
const WHOLE: &str = r#"<!doctype html>
<html lang="en">
<head>
<title>Green tea from Uji, loose leaf</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="/tea">
<meta property="og:title" content="Green tea from Uji">
<meta property="og:description" content="Loose leaf green tea.">
<meta property="og:image" content="/tea.png">
</head>
<body>
<h1>Green tea</h1>
<p>Picked in May on the slopes above the river.</p>
<img src="/leaf.png">
<a href="/cups">Cups</a>
</body>
</html>
"#;

/// What a site that builds its pages in the browser sends for every one of them.
const SHELL: &str = r#"<!doctype html>
<html lang="en">
<head>
<title>Shop</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
</head>
<body>
<div id="root"></div>
<script src="/app.js"></script>
</body>
</html>
"#;

fn html(page: impl Into<String>) -> Response {
    ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], page.into()).into_response()
}

fn missing() -> Response {
    (StatusCode::NOT_FOUND, "No such page").into_response()
}

/// A site on a free port of this machine: every request is answered by `answer`, which is given
/// the path with what follows the question mark, and the headers. Returns the port.
async fn site(answer: impl Fn(&str, &HeaderMap) -> Response + Clone + Send + Sync + 'static) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let app = Router::new().fallback(move |uri: Uri, headers: HeaderMap| {
        let answer = answer.clone();
        async move { answer(uri.path_and_query().map_or("/", |asked| asked.as_str()), &headers) }
    });
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    port
}

/// A site that sends `page` at `/tea`, answers for the pictures and the pages it names, and has
/// nothing else.
async fn tea_site(page: &'static str) -> u16 {
    site(move |path, _| match path {
        "/tea" => html(page),
        "/tea.png" | "/leaf.png" | "/cups" => StatusCode::OK.into_response(),
        _ => missing(),
    })
    .await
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

/// Shows the app at `port` in the Preview of the task, as the interface does before any check.
async fn show(state: &AppState, task_id: &str, port: u16) {
    let target = format!("localhost:{port}");
    asked(state, "preview.open", json!({ "taskId": task_id, "target": target, "origin": "http://127.0.0.1:4477" }))
        .await
        .unwrap();
}

fn kinds(findings: &Value) -> Vec<String> {
    findings.as_array().unwrap().iter().map(|one| one["kind"].as_str().unwrap().to_string()).collect()
}

fn finding<'a>(result: &'a Value, kind: &str) -> &'a Value {
    let all = result["findings"].as_array().unwrap();
    all.iter().find(|one| one["kind"] == kind).unwrap_or_else(|| panic!("no finding {kind} in {all:?}"))
}

#[tokio::test]
async fn a_page_the_server_sends_whole_is_judged_as_it_stands_with_the_places_the_page_gave() {
    let sandbox = Sandbox::new("seo-whole");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    show(&state, &task_id, tea_site(WHOLE).await).await;

    // The page as the page script hands it over: the same page, with the elements whose place it
    // knows marked, and what is hidden by a style marked as off.
    let standing = WHOLE
        .replace("<head>", "<head data-ae-at=\"0\">")
        .replace("<img src=\"/leaf.png\">", "<img src=\"/leaf.png\" data-ae-at=\"1\"><p data-ae-off>Not shown</p>");
    let shown = json!({
        "html": standing,
        "places": [
            { "file": "app/layout.tsx", "line": 12, "column": 5, "nearby": false },
            { "file": "/somewhere/else/Leaf.tsx", "line": 7, "column": null, "nearby": true, "selector": "body > img" },
        ],
    });
    let result =
        asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/tea#reviews", "shown": shown })).await.unwrap();

    assert_eq!(result["read"], "shown");
    assert_eq!(kinds(&result["findings"]), ["description.missing", "img.alt"]);
    let description = finding(&result, "description.missing");
    assert_eq!(description["level"], "warning");
    assert_eq!(description["element"], Value::Null, "what is missing has no tag of its own");
    assert_eq!(
        description["place"],
        json!({ "file": "app/layout.tsx", "line": 12, "column": 5, "nearby": true }),
        "it would be written in the head, whose place the page gave"
    );
    let picture = finding(&result, "img.alt");
    assert_eq!(picture["element"], "<img src=\"/leaf.png\">");
    assert_eq!(picture["place"]["file"], "/somewhere/else/Leaf.tsx", "the file is passed on as the page names it");
    assert_eq!(picture["against"], Value::Null, "there is no base to set it against");
    // How the page script finds the picture again in the frames, to put the finding's number on it.
    assert_eq!(picture["selector"], "body > img");
    assert_eq!(description["selector"], Value::Null, "what is missing is about the page as a whole");
    assert_eq!(result["base"], json!({ "state": "none" }));

    // As the server sent it: found, a page, and every word of it in the HTML.
    assert_eq!(result["fetched"]["status"], 200);
    assert_eq!(result["fetched"]["isPage"], true);
    assert_eq!(result["fetched"]["html"], WHOLE);
    assert_eq!(result["without"]["share"], 100);
    assert_eq!(result["without"]["lacks"], json!([]));
    assert_eq!(result["title"], "Green tea from Uji, loose leaf");
    assert_eq!(result["pages"], 1);
}

#[tokio::test]
async fn a_page_built_in_the_browser_is_judged_as_it_stands_and_shown_to_be_empty_without_scripts() {
    let sandbox = Sandbox::new("seo-built");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let port = site(|path, _| match path {
        // An app that keeps its pages in the browser answers every address with the same shell.
        "/tea.png" | "/leaf.png" | "/cups" | "/app.js" => StatusCode::OK.into_response(),
        _ => html(SHELL),
    })
    .await;
    show(&state, &task_id, port).await;

    // What the scripts made of the shell: the whole page, with a link that is no link. The page
    // script knows where the paragraph was written, as it knows for a heading.
    let built = WHOLE
        .replace("<a href=\"/cups\">Cups</a>", "<a href=\"/cups\">Cups</a><a data-ae-click>Cart</a>")
        .replace("<p>Picked", "<p data-ae-at=\"0\">Picked");
    let places = json!([{ "file": "src/pages/Tea.tsx", "line": 14, "column": 7, "nearby": false }]);
    let result = asked(
        &state,
        "seo.check",
        json!({ "taskId": task_id, "path": "/tea", "shown": { "html": built, "places": places } }),
    )
    .await
    .unwrap();
    assert_eq!(kinds(&result["findings"]), ["description.missing", "img.alt"], "the page a reader sees is judged");
    assert_eq!(finding(&result, "img.alt")["place"], Value::Null, "the page gave no place, and none is made up");

    let without = &result["without"];
    assert_eq!(without["share"], 0, "none of the words a reader sees are in the HTML");
    assert_eq!(
        kinds(&without["lacks"]),
        ["js.canonical", "js.title.changed", "js.heading", "js.paragraph", "js.link", "js.click"]
    );
    let paragraph = &without["lacks"][3];
    assert_eq!(paragraph["element"], "<p>");
    assert_eq!(
        paragraph["place"],
        json!({ "file": "src/pages/Tea.tsx", "line": 14, "column": 7, "nearby": false }),
        "where the page script says the paragraph begins"
    );
    assert_eq!(
        without["lacks"][1]["text"],
        "A script changes the title: the server sends “Shop”, the page shows “Green tea from Uji, loose leaf”. A robot that runs no scripts lists the page under the first."
    );

    // With no page to stand, as when the page in the frame does not answer, the shell is all there is.
    let bare = asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/tea" })).await.unwrap();
    assert_eq!(bare["read"], "sent");
    assert_eq!(bare["without"], Value::Null);
    let said = kinds(&bare["findings"]);
    for kind in ["title.short", "description.missing", "canonical.missing", "h1.missing", "og.title"] {
        assert!(said.contains(&kind.to_string()), "{kind} in {said:?}");
    }
}

#[tokio::test]
async fn a_page_that_is_a_file_of_the_task_has_its_findings_on_the_lines_of_that_file() {
    let sandbox = Sandbox::new("seo-file");
    let (state, task_id, folder) = core_with_task(&sandbox).await;
    let page = "<!doctype html>\n<html>\n<head>\n<title>Tea</title>\n<meta name=\"viewport\" content=\"width=device-width\">\n</head>\n<body>\n<h1>Tea</h1>\n<h3>Cups</h3>\n<img\n  src=\"/cup.png\">\n</body>\n</html>\n";
    std::fs::create_dir_all(folder.join("public")).unwrap();
    std::fs::write(folder.join("public/about.html"), page).unwrap();
    // A server of files: it sends what is on the disk, as it is.
    let served = folder.join("public");
    let port = site(move |path, _| match std::fs::read_to_string(served.join(path.trim_start_matches('/'))) {
        Ok(text) => html(text),
        Err(_) => missing(),
    })
    .await;
    show(&state, &task_id, port).await;

    // As it stands in a browser the page is the same: nothing in it runs.
    for shown in [json!(null), json!({ "html": page })] {
        let result = asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/about.html", "shown": shown }))
            .await
            .unwrap();
        assert_eq!(result["file"], "public/about.html");
        let place = |kind: &str| finding(&result, kind)["place"].clone();
        let at = |line: u32, nearby: bool| json!({ "file": "public/about.html", "line": line, "column": null, "nearby": nearby });
        assert_eq!(place("title.short"), at(4, false));
        assert_eq!(place("headings.jump"), at(9, false));
        assert_eq!(place("img.alt"), at(10, false), "a tag over two lines is where it begins");
        assert_eq!(place("lang.missing"), at(2, false));
        assert_eq!(place("description.missing"), at(3, true), "what is missing would be written in the head");
    }

    // A server that puts something of its own into the page did not send the file, so no line is
    // claimed by it. What the findings are about is then looked for in the files by its text.
    let port = site(move |_, _| html(page.replace("</body>", "<script src=\"/reload.js\"></script></body>"))).await;
    show(&state, &task_id, port).await;
    let result = asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/about.html" })).await.unwrap();
    assert_eq!(result["file"], Value::Null);
    let title = finding(&result, "title.short");
    assert_eq!(title["place"], json!({ "file": "public/about.html", "line": 4, "column": 8, "nearby": false }));
    assert_eq!(title["sought"]["what"], "text");
    // A picture is found by its address; the tag that is written over two lines, where its address is.
    assert_eq!(finding(&result, "img.alt")["place"]["line"], 11);
}

#[tokio::test]
async fn a_page_with_no_trace_of_where_it_was_written_has_its_findings_found_in_the_files_by_their_text() {
    let sandbox = Sandbox::new("seo-text");
    let (state, task_id, folder) = core_with_task(&sandbox).await;
    let write = |path: &str, text: &str| {
        let file = folder.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    // An app of one HTML file and components, as Vite makes one: the head in index.html, the rest
    // written by React. The page the server sends is built, so no file of the task is the page.
    write(
        "index.html",
        "<!doctype html>\n<html lang=\"en\">\n  <head>\n    <meta charset=\"utf-8\">\n  </head>\n  <body><div id=\"root\"></div></body>\n</html>\n",
    );
    write(
        "src/Tea.tsx",
        "export const Tea = () => {\n  useEffect(() => { document.title = 'Tea shop'; }, []);\n  return (\n    <main>\n      <h1>Green tea</h1>\n      <h3>Cups</h3>\n      <img src=\"/leaf.png\" />\n    </main>\n  );\n};\n",
    );
    write("src/Gallery.tsx", "export const Gallery = () => <img src=\"/leaf.png\" alt=\"\" />;\n");
    write("src/Tea.test.tsx", "expect(document.title).toBe('Tea shop');\n");
    let page = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<title>Tea shop</title>\n<meta name=\"viewport\" content=\"width=device-width\">\n<link rel=\"canonical\" href=\"/tea\">\n<meta property=\"og:title\" content=\"Tea\">\n<meta property=\"og:description\" content=\"Tea.\">\n<meta property=\"og:image\" content=\"/tea.png\">\n</head>\n<body>\n<h1>Green tea</h1>\n<h3>Cups</h3>\n<img src=\"/leaf.png\">\n</body>\n</html>\n";
    show(&state, &task_id, tea_site(page).await).await;
    // As it stands, with no place of any element given: the page script knew none.
    let shown = json!({ "html": page, "places": [] });
    let result =
        asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/tea", "shown": shown })).await.unwrap();

    assert_eq!(kinds(&result["findings"]), ["title.short", "description.missing", "headings.jump", "img.alt"]);
    // Found once, beside the word that says it is the title: that line is the place. The test is no page.
    let title = finding(&result, "title.short");
    assert_eq!(title["place"], json!({ "file": "src/Tea.tsx", "line": 2, "column": 39, "nearby": false }));
    assert_eq!(
        title["sought"],
        json!({ "text": "Tea shop", "what": "text", "places": [title["place"]], "more": 0, "sure": true, "cut": false })
    );
    assert_eq!(finding(&result, "headings.jump")["place"]["line"], 6);
    // What is missing goes in the head, which index.html writes.
    let description = finding(&result, "description.missing");
    assert_eq!(description["place"], json!({ "file": "index.html", "line": 3, "column": 3, "nearby": true }));
    assert_eq!(description["sought"]["what"], "head");
    // The picture is in two files: both are named, and neither is the place.
    let picture = finding(&result, "img.alt");
    assert_eq!(picture["place"], Value::Null);
    let named: Vec<(String, u64)> = picture["sought"]["places"]
        .as_array()
        .unwrap()
        .iter()
        .map(|place| (place["file"].as_str().unwrap().to_string(), place["line"].as_u64().unwrap()))
        .collect();
    assert_eq!(named, [("src/Gallery.tsx".to_string(), 1), ("src/Tea.tsx".to_string(), 7)]);

    // The page's own word stands first: an element whose place it gave is not looked for.
    let marked = page.replace("<img src=\"/leaf.png\">", "<img src=\"/leaf.png\" data-ae-at=\"0\">");
    let shown = json!({ "html": marked, "places": [{ "file": "src/Tea.tsx", "line": 7, "column": 7 }] });
    let result =
        asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/tea", "shown": shown })).await.unwrap();
    let picture = finding(&result, "img.alt");
    assert_eq!(picture["place"], json!({ "file": "src/Tea.tsx", "line": 7, "column": 7, "nearby": false }));
    assert!(picture.get("sought").is_none(), "nothing was looked for");
}

#[tokio::test]
async fn with_the_base_running_each_finding_is_new_or_as_before_and_what_the_task_fixed_is_listed() {
    let sandbox = Sandbox::new("seo-base");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    // The base has no description and one picture without one. The task wrote the description,
    // and lost the main heading on the way.
    let base = tea_site(WHOLE).await;
    let task_page: &'static str = Box::leak(
        WHOLE
            .replace("<title>", "<meta name=\"description\" content=\"Loose leaf green tea from Uji.\">\n<title>")
            .replace("<h1>Green tea</h1>", "<h2>Green tea</h2>")
            .into_boxed_str(),
    );
    let task = site(move |path, _| match path {
        "/tea" => html(task_page),
        // Another page, which names itself and has the title of the first.
        "/new" => html(task_page.replace("href=\"/tea\"", "href=\"/new\"")),
        "/tea.png" | "/leaf.png" | "/cups" => StatusCode::OK.into_response(),
        _ => missing(),
    })
    .await;
    show(&state, &task_id, task).await;
    let check = |path: &'static str| asked(&state, "seo.check", json!({ "taskId": task_id, "path": path }));

    // Without a base, the findings stand as they are.
    let alone = check("/tea").await.unwrap();
    assert_eq!(alone["base"], json!({ "state": "none" }));
    assert!(alone["findings"].as_array().unwrap().iter().all(|one| one["against"].is_null()));

    // Only a service of this computer is a base for pages, and the refusal says so.
    let elsewhere = asked(&state, "seo.set", json!({ "taskId": task_id, "base": "https://staging.example.com" }))
        .await
        .unwrap_err()
        .to_string();
    assert!(elsewhere.contains("is not a service on this computer"), "{elsewhere}");

    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{base}") })).await.unwrap();
    let kept = asked(&state, "seo.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (kept["base"].as_str(), kept["baseFrom"].as_str()),
        (Some(format!("localhost:{base}").as_str()), Some("here"))
    );

    let compared = check("/tea").await.unwrap();
    assert_eq!(compared["base"]["state"], "compared");
    assert_eq!(compared["base"]["read"], "sent");
    let marks: Vec<(String, Value)> = compared["findings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| (one["kind"].as_str().unwrap().to_string(), one["against"].clone()))
        .collect();
    assert_eq!(marks, [("h1.missing".to_string(), json!("new")), ("img.alt".to_string(), json!("before"))]);
    assert_eq!(kinds(&compared["fixed"]), ["description.missing"], "what the base had wrong and the task has not");

    // A page the base does not have is new altogether.
    let new = check("/new").await.unwrap();
    assert_eq!(new["base"]["state"], "absent");
    assert_eq!(
        new["base"]["note"],
        format!(
            "The base at localhost:{base} has no page at /new (it answers 404), so everything here is new with this task."
        )
    );
    // What is said between two pages of the task (this one has the title of `/tea`) is not set
    // against the base, which was read one page at a time.
    for one in new["findings"].as_array().unwrap() {
        let between = matches!(one["kind"].as_str(), Some("title.same" | "description.same"));
        assert_eq!(one["against"], if between { Value::Null } else { json!("new") }, "{one}");
    }
    assert_eq!(finding(&new, "title.same")["level"], "error");
    asked(&state, "seo.forget", json!({ "taskId": task_id })).await.unwrap();

    // The comparison can be left out, as it is while nobody looks at the list.
    let quick =
        asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/tea", "compare": false })).await.unwrap();
    assert_eq!(quick["base"], json!({ "state": "none" }));

    // A base that is the task itself, and one that is not running, are said in words.
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("127.0.0.1:{task}") })).await.unwrap();
    let same = check("/tea").await.unwrap();
    assert_eq!(same["base"]["state"], "refused");
    assert!(same["base"]["note"].as_str().unwrap().starts_with("The base and the task are one service"), "{same}");
    let free = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{free}") })).await.unwrap();
    let silent = check("/tea").await.unwrap();
    assert_eq!(silent["base"]["state"], "silent");
    assert_eq!(
        silent["base"]["note"],
        format!("Nothing answers at localhost:{free}. Start the app, then check again.")
    );
    assert_eq!(kinds(&silent["findings"]), ["h1.missing", "img.alt"], "the findings are there all the same");
}

#[tokio::test]
async fn the_base_as_it_stands_is_set_against_the_task_as_it_stands_and_moved_text_is_named() {
    let sandbox = Sandbox::new("seo-moved");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    // The base sends the page whole. The task sends a shell and builds the same page in the browser.
    let base = tea_site(WHOLE).await;
    let task = site(|path, _| match path {
        "/tea" => html(SHELL),
        "/tea.png" | "/leaf.png" | "/cups" | "/app.js" => StatusCode::OK.into_response(),
        _ => missing(),
    })
    .await;
    show(&state, &task_id, task).await;
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{base}") })).await.unwrap();

    let result = asked(
        &state,
        "seo.check",
        json!({ "taskId": task_id, "path": "/tea", "shown": { "html": WHOLE }, "base": { "html": WHOLE } }),
    )
    .await
    .unwrap();
    assert_eq!(result["base"]["read"], "shown");
    // As they stand the two pages are the same page: nothing is new and nothing was fixed.
    assert!(result["findings"].as_array().unwrap().iter().all(|one| one["against"] == "before"), "{result}");
    assert_eq!(result["fixed"], json!([]));
    // But the task no longer sends what the base sent.
    assert_eq!(result["without"]["share"], 0);
    assert_eq!(result["base"]["share"], 100);
    assert_eq!(
        result["base"]["moved"],
        json!({
            "texts": ["Green tea", "Picked in May on the slopes above the river."],
            "more": 0, "baseWords": 12, "taskWords": 0,
        })
    );

    // When the page of the base could not be shown, the two are set against each other as sent,
    // and a finding only the standing page has is left unmarked.
    let half = asked(&state, "seo.check", json!({ "taskId": task_id, "path": "/tea", "shown": { "html": WHOLE } }))
        .await
        .unwrap();
    assert_eq!(half["base"]["read"], "sent");
    assert!(half["base"]["note"].as_str().unwrap().contains("compared as their servers send them"));
    assert_eq!(finding(&half, "img.alt")["against"], "before");
    assert_eq!(finding(&half, "description.missing")["against"], "before");
}

#[tokio::test]
async fn two_pages_of_a_task_with_one_title_are_told_and_the_pages_can_be_forgotten() {
    let sandbox = Sandbox::new("seo-titles");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let port = site(|path, _| match path {
        "/tea" | "/tea?size=2" => html(WHOLE),
        // Another page, which names itself and has the title of the first.
        "/coffee" => html(WHOLE.replace("href=\"/tea\"", "href=\"/coffee\"")),
        "/tea.png" | "/leaf.png" | "/cups" => StatusCode::OK.into_response(),
        _ => missing(),
    })
    .await;
    show(&state, &task_id, port).await;
    let check = |path: &'static str| asked(&state, "seo.check", json!({ "taskId": task_id, "path": path }));

    let first = check("/tea").await.unwrap();
    assert!(!kinds(&first["findings"]).contains(&"title.same".to_string()));
    // The same page again, with another place on it, is still that page.
    let again = check("/tea#reviews").await.unwrap();
    assert!(!kinds(&again["findings"]).contains(&"title.same".to_string()));
    assert_eq!(again["pages"], 1);

    let second = check("/coffee").await.unwrap();
    let same = finding(&second, "title.same");
    assert_eq!(same["level"], "error");
    assert!(same["text"].as_str().unwrap().contains("is also the title of `/tea`"), "{same}");
    assert_eq!(second["pages"], 2);
    // A page that did not answer as a page is not remembered.
    let gone = check("/nothing").await.unwrap();
    assert_eq!((gone["fetched"]["status"].as_u64(), gone["pages"].as_u64()), (Some(404), Some(2)));

    // The same page asked with something after a question mark names the same canonical address:
    // it is `/tea` under another address, so only the page that is really another one is named.
    let sized = check("/tea?size=2").await.unwrap();
    let text = finding(&sized, "title.same")["text"].as_str().unwrap().to_string();
    assert!(text.contains("is also the title of `/coffee`. Each page"), "{text}");

    let kept = asked(&state, "seo.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(kept["pages"], json!(["/tea", "/coffee", "/tea?size=2"]));
    asked(&state, "seo.forget", json!({ "taskId": task_id })).await.unwrap();
    let fresh = check("/coffee").await.unwrap();
    assert!(!kinds(&fresh["findings"]).contains(&"title.same".to_string()));
}

#[tokio::test]
async fn a_page_is_asked_for_as_a_robot_and_what_is_kept_for_the_project_is_checked_when_it_is_given() {
    let sandbox = Sandbox::new("seo-robot");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let port = site(|path, headers| {
        let reader = headers.get(header::USER_AGENT).and_then(|value| value.to_str().ok()).unwrap_or_default();
        match path {
            // A site that sends robots a page of their own, and tells one of them to stay out.
            "/tea" if reader.contains("GPTBot") => (
                [(header::CONTENT_TYPE, "text/html"), (header::HeaderName::from_static("x-robots-tag"), "noindex")],
                "<title>For GPTBot</title>",
            )
                .into_response(),
            "/tea" if reader.contains("Googlebot") => html("<title>For Googlebot</title>"),
            "/tea" => html(WHOLE.replace("href=\"/tea\"", "href=\"https://shop.example/tea\"")),
            "/old" => (StatusCode::MOVED_PERMANENTLY, [(header::LOCATION, "/tea")]).into_response(),
            "/tea.png" | "/leaf.png" | "/cups" => StatusCode::OK.into_response(),
            _ => missing(),
        }
    })
    .await;
    show(&state, &task_id, port).await;
    let check = |params: Value| {
        let mut all = json!({ "taskId": task_id, "path": "/tea" });
        all.as_object_mut().unwrap().extend(params.as_object().unwrap().clone());
        asked(&state, "seo.check", all)
    };

    let person = check(json!({})).await.unwrap();
    assert_eq!(person["robot"], "browser");
    assert!(person["fetched"]["html"].as_str().unwrap().contains("Green tea"));
    let google = check(json!({ "robot": "googlebot" })).await.unwrap();
    assert_eq!(google["fetched"]["html"], "<title>For Googlebot</title>");
    let gpt = check(json!({ "robot": "gptbot" })).await.unwrap();
    assert_eq!(gpt["fetched"]["robots"], json!(["noindex"]));
    let nobody = check(json!({ "robot": "nobody" })).await.unwrap_err().to_string();
    assert!(nobody.contains("is not a reader the page can be asked as"), "{nobody}");

    // A redirect on the way is listed.
    let moved = check(json!({ "path": "/old" })).await.unwrap();
    assert_eq!(moved["fetched"]["hops"], json!([{ "status": 301, "from": "/old", "to": "/tea" }]));
    assert_eq!(moved["fetched"]["landed"], "/tea");

    // The canonical names the published site: another host, until the project says it is its own.
    assert_eq!(finding(&person, "canonical.elsewhere")["level"], "error");
    let wrong = asked(&state, "seo.set", json!({ "taskId": task_id, "site": "not an address" })).await.unwrap_err();
    assert!(wrong.to_string().contains("is not the address of a site"), "{wrong}");
    asked(&state, "seo.set", json!({ "taskId": task_id, "site": "shop.example/", "outside": true })).await.unwrap();
    let kept = asked(&state, "seo.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((kept["site"].as_str(), kept["outside"].as_bool()), (Some("https://shop.example"), Some(true)));
    let own = check(json!({})).await.unwrap();
    assert!(!kinds(&own["findings"]).contains(&"canonical.elsewhere".to_string()), "{}", own["findings"]);
    asked(&state, "seo.set", json!({ "taskId": task_id, "site": "", "outside": false })).await.unwrap();
    let kept = asked(&state, "seo.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!((kept["site"].as_str(), kept["outside"].as_bool()), (Some(""), Some(false)));

    // Only a page of the app is checked, and only while the app is on show.
    assert!(check(json!({ "path": "//elsewhere.example/" })).await.is_err());
    asked(&state, "preview.close", json!({ "taskId": task_id })).await.unwrap();
    let closed = check(json!({})).await.unwrap_err().to_string();
    assert_eq!(closed, "Show the app in the Preview first: there is no page to check.");
}

#[tokio::test]
async fn the_page_of_the_base_comes_through_a_relay_of_its_own_that_ends_with_the_tasks() {
    let sandbox = Sandbox::new("seo-relay");
    let (state, task_id, _) = core_with_task(&sandbox).await;
    let (task, base) = (tea_site(WHOLE).await, tea_site(WHOLE).await);
    show(&state, &task_id, task).await;
    let ask = || asked(&state, "seo.base", json!({ "taskId": task_id, "origin": "http://127.0.0.1:4477" }));

    // No base is known: there is nothing to show beside the task's page.
    assert_eq!(ask().await.unwrap(), json!({ "port": null, "note": null }));
    asked(&state, "seo.set", json!({ "taskId": task_id, "base": format!("localhost:{base}") })).await.unwrap();
    let opened = ask().await.unwrap();
    assert_eq!(opened["target"], format!("localhost:{base}"));
    let port = opened["port"].as_u64().unwrap() as u16;
    assert_ne!(
        Some(port),
        asked(&state, "preview.state", json!({ "taskId": task_id })).await.unwrap()["relay"]["port"]
            .as_u64()
            .map(|port| port as u16)
    );
    assert!(state.previews.serves(port));
    // The page of the base comes through it with the page script in it, as the task's own does.
    let page = tokio::task::spawn_blocking(move || {
        ureq::get(&format!("http://127.0.0.1:{port}/tea")).call().unwrap().body_mut().read_to_string().unwrap()
    })
    .await
    .unwrap();
    assert!(page.contains("<script src=\"/__ae_preview/page.js\"></script>") && page.contains("Green tea"), "{page}");
    assert_eq!(ask().await.unwrap()["port"], port, "asked again, it is the same way");
    // Asked about a page, it says whether the base has one there: nobody waits for a page that is none.
    let has = |path: &'static str| asked(&state, "seo.base", json!({ "taskId": task_id, "path": path }));
    assert_eq!(has("/tea").await.unwrap()["page"], true);
    assert_eq!(has("/tea.png").await.unwrap()["page"], false, "an answer that is not HTML is no page");
    assert_eq!(has("/nothing").await.unwrap()["page"], false);

    asked(&state, "preview.close", json!({ "taskId": task_id })).await.unwrap();
    assert!(!state.previews.serves(port), "the way to the base ends with the task's own");
}
