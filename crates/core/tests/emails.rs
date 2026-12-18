//! The emails of a project in the Preview: found by their files, read as they are written, and
//! told what mail clients do to them.
//!
//! Nothing is sent and no mail client is asked. MJML is "made into HTML" by a stand-in that lies
//! where the project's own `mjml` would: a shell script in `node_modules/.bin`.
#![cfg(unix)]

mod common;

use ae_core::server::{AppState, dispatch};
use base64::Engine;
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const WELCOME: &str = r#"<!doctype html>
<html>
<head><meta name="color-scheme" content="light dark"><title>Welcome</title></head>
<body>
<img src="logo.png" alt="Shop" width="120">
<img src="https://cdn.example.com/hero.png">
<h1>Welcome, {{ user.name }}</h1>
<p>Your code is {{ code }}.</p>
</body>
</html>
"#;

const RESET: &str = "<h1>Reset your password</h1>\n<p><%= link_to 'Choose a new one', @url %></p>\n";

const NEWS: &str = "<mjml><mj-body><mj-section><mj-column><mj-text>The news of May</mj-text></mj-column></mj-section></mj-body></mjml>\n";

/// The smallest PNG there is.
const PIXEL: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/// What stands where the project's `mjml` would: it "makes" a page of the text of a file, writes
/// down what it was asked, and fails on a file that says so.
const MJML: &str = r#"here="$(cd "$(dirname "$0")" && pwd)"
echo "$@" >> "$here/mjml.log"
if grep -q "mj-broken" "$1"; then echo "Error: Element mj-broken doesn't exist or is not registered" >&2; exit 1; fi
printf '<html><head><meta name="color-scheme" content="light dark"></head><body><table><tr><td>'
grep -o '<mj-text>[^<]*' "$1" | sed 's/<mj-text>//' | tr -d '\n'
grep -o '<mj-image src="[^"]*"' "$1" | sed 's/^<mj-image /<img /; s/$/>/' | tr -d '\n'
printf '</td></tr></table></body></html>\n'
"#;

fn write(folder: &Path, path: &str, text: &str) {
    let file = folder.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

/// A core with one idle task in a git project that keeps three templates of emails and a page that
/// is none. Returns the folder the task works in.
async fn core_with_emails(sandbox: &Sandbox) -> (AppState, String, PathBuf) {
    let project = git_project(sandbox);
    write(&project, "emails/welcome.html", WELCOME);
    std::fs::write(project.join("emails/logo.png"), base64::engine::general_purpose::STANDARD.decode(PIXEL).unwrap())
        .unwrap();
    write(&project, "app/views/user_mailer/reset.html.erb", RESET);
    write(&project, "emails/news.mjml", NEWS);
    write(&project, "public/index.html", "<html><body>The shop</body></html>\n");
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "Emails"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&added.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let folder = state.manager.cwd(&task.row.id).unwrap();
    (state, task.row.id, folder)
}

#[tokio::test]
async fn the_templates_of_a_project_are_listed_and_the_ones_the_task_touched_come_first() {
    let sandbox = Sandbox::new("emails-list");
    let (state, task_id, folder) = core_with_emails(&sandbox).await;

    assert_eq!(asked(&state, "emails.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));
    let listed = asked(&state, "emails.list", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        listed,
        json!({ "more": 0, "note": null, "templates": [
            { "path": "app/views/user_mailer/reset.html.erb", "kind": "html", "change": null },
            { "path": "emails/news.mjml", "kind": "mjml", "change": null },
            { "path": "emails/welcome.html", "kind": "html", "change": null },
        ] }),
        "a page of the site is no email"
    );

    // The task changes one and writes another: both come first, each with what happened to it.
    write(&folder, "emails/welcome.html", &WELCOME.replace("Welcome,", "Hello,"));
    write(&folder, "emails/receipt.html", "<html><body>Thank you</body></html>\n");
    std::fs::remove_file(folder.join("emails/news.mjml")).unwrap();
    let listed = asked(&state, "emails.list", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        listed["templates"],
        json!([
            { "path": "emails/receipt.html", "kind": "html", "change": "added" },
            { "path": "emails/welcome.html", "kind": "html", "change": "modified" },
            { "path": "app/views/user_mailer/reset.html.erb", "kind": "html", "change": null },
        ]),
        "one that the task removed is not listed"
    );
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_template_is_read_as_it_is_written_with_the_pictures_of_the_project_put_in() {
    let sandbox = Sandbox::new("emails-read");
    let (state, task_id, folder) = core_with_emails(&sandbox).await;

    let email = asked(&state, "emails.get", json!({ "taskId": task_id, "path": "emails/welcome.html" })).await.unwrap();
    assert_eq!(email["made"], "as it is written");
    assert_eq!(email["bytes"], WELCOME.len(), "the weight is that of the message, not of the pictures put in");
    assert_eq!((email["part"].as_bool(), email["needs"].is_null()), (Some(false), true));
    // The picture that lies beside it in the project is in the page; the one at an address stays an address.
    let page = email["html"].as_str().unwrap();
    assert!(
        page.contains(&format!("<img src=\"data:image/png;base64,{PIXEL}\" alt=\"Shop\" width=\"120\">")),
        "{page}"
    );
    assert!(page.contains("<img src=\"https://cdn.example.com/hero.png\">"));
    // What is filled in when it is sent stands as it is written, and is listed.
    assert!(page.contains("Welcome, {{ user.name }}"));
    assert_eq!(email["places"], json!(["{{ user.name }}", "{{ code }}"]));
    let kinds: Vec<&str> =
        email["notes"].as_array().unwrap().iter().map(|note| note["kind"].as_str().unwrap()).collect();
    assert_eq!(kinds, vec!["alt", "paths"]);
    assert_eq!(
        email["notes"][0],
        json!({ "kind": "alt", "danger": false, "text": "1 of its 2 pictures has no alt. Where pictures are held back, nothing stands in their place.",
                "spots": [{ "line": 6, "text": "<img src=\"https://cdn.example.com/hero.png\">" }] }),
        "the picture is where the template has it"
    );

    // A template of a view is a part: the layout around it is not shown, and it is not asked about the dark.
    let part =
        asked(&state, "emails.get", json!({ "taskId": task_id, "path": "app/views/user_mailer/reset.html.erb" }))
            .await
            .unwrap();
    assert_eq!(part["part"], true);
    assert_eq!(part["places"], json!(["<%= link_to 'Choose a new one', @url %>"]));
    assert_eq!(part["notes"], json!([]));

    // Only a template of the task's folder is read through here.
    write(&sandbox.0, "outside/mail.html", "<p>Not of this project</p>");
    let refused = |path: &'static str| {
        let (state, task_id) = (&state, task_id.clone());
        async move { asked(state, "emails.get", json!({ "taskId": task_id, "path": path })).await.unwrap_err().to_string() }
    };
    assert_eq!(
        refused("../../outside/mail.html").await,
        "../../outside/mail.html is not a template of an email in this project"
    );
    assert_eq!(refused("public/index.html").await, "public/index.html is not a template of an email in this project");
    assert_eq!(refused("emails/gone.html").await, "emails/gone.html is not there any more. Look again.");
    // A link that leads out of the folder is not followed out of it.
    std::os::unix::fs::symlink(sandbox.0.join("outside/mail.html"), folder.join("emails/linked.html")).unwrap();
    assert_eq!(refused("emails/linked.html").await, "emails/linked.html is not a file of this project");
    state.manager.stop_all().await;
}

#[tokio::test]
async fn mjml_becomes_a_page_through_the_projects_own_mjml_and_says_what_it_needs_without_it() {
    let sandbox = Sandbox::new("emails-mjml");
    let (state, task_id, folder) = core_with_emails(&sandbox).await;
    let get = |path: &'static str| {
        let (state, task_id) = (&state, task_id.clone());
        async move { asked(state, "emails.get", json!({ "taskId": task_id, "path": path })).await.unwrap() }
    };

    // The project has no mjml installed: no page, and what to do about it.
    let email = get("emails/news.mjml").await;
    assert_eq!((email["kind"].as_str(), email["html"].is_null()), (Some("mjml"), true));
    assert_eq!(
        email["needs"],
        "This is MJML, which is not HTML yet. It is made into HTML by the project's own mjml, and the project has none installed: install the packages of the project (mjml among them), then look again."
    );

    // Installed, it is asked for the page, and what is said of the message is said of what it made.
    let bin = folder.join("node_modules/.bin");
    fake_tool(&bin, "mjml", MJML);
    let email = get("emails/news.mjml").await;
    assert_eq!(email["made"], "by the project's mjml");
    assert_eq!(
        email["html"],
        "<html><head><meta name=\"color-scheme\" content=\"light dark\"></head><body><table><tr><td>The news of May</td></tr></table></body></html>\n"
    );
    assert_eq!((email["notes"].clone(), email["part"].as_bool()), (json!([]), Some(false)));
    let log = std::fs::read_to_string(bin.join("mjml.log")).unwrap();
    assert_eq!(log.trim(), format!("{} --stdout", folder.join("emails/news.mjml").display()));

    // What is said of the page mjml made points at the line of the template the element comes from,
    // found by its address: only when the template writes that address once.
    write(
        &folder,
        "emails/promo.mjml",
        "<mjml>\n<mj-body>\n  <mj-text>Sale</mj-text>\n  <mj-image src=\"img/button.png\" />\n  <mj-image src=\"img/rule.png\" />\n  <mj-image src=\"img/rule.png\" />\n</mj-body>\n</mjml>\n",
    );
    let email = get("emails/promo.mjml").await;
    let alt = email["notes"].as_array().unwrap().iter().find(|note| note["kind"] == "alt").unwrap();
    assert_eq!(
        alt["spots"],
        json!([
            { "line": 4, "text": "<mj-image src=\"img/button.png\" />" },
            { "line": null, "text": "<img src=\"img/rule.png\">" },
            { "line": null, "text": "<img src=\"img/rule.png\">" },
        ])
    );

    // A file it will not take: its own words, and no page.
    write(&folder, "emails/broken.mjml", "<mjml><mj-body><mj-broken/></mj-body></mjml>\n");
    let email = get("emails/broken.mjml").await;
    assert!(email["html"].is_null());
    assert_eq!(
        email["needs"],
        "The project's mjml did not make it into HTML. It said: Error: Element mj-broken doesn't exist or is not registered"
    );
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_template_is_shown_with_the_values_of_the_user_put_in_and_inside_its_layout() {
    let sandbox = Sandbox::new("emails-values");
    let (state, task_id, folder) = core_with_emails(&sandbox).await;
    let get = async |path: &str| asked(&state, "emails.get", json!({ "taskId": task_id, "path": path })).await.unwrap();
    let give = async |key: &str, value: Value| {
        asked(&state, "emails.value", json!({ "taskId": task_id, "key": key, "value": value })).await
    };

    // With no value given the places stay as written, and the pictures are put in all the same.
    let email = get("emails/welcome.html").await;
    let filled = &email["filled"];
    assert!(filled["html"].as_str().unwrap().contains("<h1>Welcome, {{ user.name }}</h1>"));
    assert!(filled["html"].as_str().unwrap().contains(&format!("<img src=\"data:image/png;base64,{PIXEL}\"")));
    assert_eq!(
        filled["asks"],
        json!([
            { "key": "user.name", "kind": "text", "written": "{{ user.name }}", "value": null },
            { "key": "code", "kind": "text", "written": "{{ code }}", "value": null },
        ])
    );
    assert_eq!(filled["part"], false);
    assert!(email["html"].as_str().unwrap().contains("{{ user.name }}"), "as it is written stays beside it");

    give("user.name", json!("Ann <Lee>")).await.unwrap();
    give("code", json!("4711")).await.unwrap();
    let email = get("emails/welcome.html").await;
    let html = email["filled"]["html"].as_str().unwrap();
    assert!(html.contains("<h1>Welcome, Ann &lt;Lee&gt;</h1>") && html.contains("Your code is 4711."), "{html}");
    assert_eq!(email["filled"]["asks"][0]["value"], "Ann <Lee>");
    assert!(email["html"].as_str().unwrap().contains("{{ user.name }}"));

    // A template that names a layout is shown inside it. The layout is no email by its place: it is
    // found above the template. A file that is included lies elsewhere and is found by its name.
    write(
        &folder,
        "templates/layouts/base.html",
        "<html><body><h1>{{ title }}</h1>{% block content %}{% endblock %}\
         {% if show_help %}<p>{% trans %}Any questions?{% endtrans %}</p>{% endif %}\
         {% include \"partials/sign.html\" %}{% include \"notes.txt\" %}</body></html>\n",
    );
    write(&folder, "app/partials/sign.html", "<i>{{ user.name }}</i>");
    write(&folder, "templates/notes.txt", "not a template");
    write(
        &folder,
        "templates/emails/order.html",
        "{% extends \"layouts/base.html\" %}\n{% block content %}<p>Order {{ code }}</p>{% endblock %}\n",
    );
    let email = get("templates/emails/order.html").await;
    assert_eq!(email["part"], true, "as it is written it is a part");
    let filled = &email["filled"];
    assert_eq!(filled["part"], false);
    assert_eq!(filled["layout"], "templates/layouts/base.html");
    assert_eq!(
        filled["html"],
        "<html><body><h1>{{ title }}</h1><p>Order 4711</p><p>Any questions?</p><i>Ann &lt;Lee&gt;</i></body></html>\n"
    );
    assert_eq!(filled["left"], json!(["{% include \"notes.txt\" %} (the file was not found)"]));
    let keys: Vec<&str> = filled["asks"].as_array().unwrap().iter().map(|ask| ask["key"].as_str().unwrap()).collect();
    assert_eq!(keys, vec!["title", "show_help", "user.name", "code"]);

    // The user says a condition does not hold; an empty value takes one away again.
    give("show_help", json!("no")).await.unwrap();
    give("code", json!("")).await.unwrap();
    let html = get("templates/emails/order.html").await["filled"]["html"].as_str().unwrap().to_string();
    assert!(!html.contains("Any questions?") && html.contains("<p>Order {{ code }}</p>"), "{html}");

    // The values belong to the project: another task of it has them too.
    let mut events = state.manager.subscribe();
    let project_id = state.manager.projects().unwrap()[0].id.clone();
    let other = state.manager.create(&project_id, "mock", "And here?").await.unwrap();
    until(&mut events, &other.row.id, |e| state_is(e, "idle")).await;
    let there =
        asked(&state, "emails.get", json!({ "taskId": other.row.id, "path": "emails/welcome.html" })).await.unwrap();
    assert!(there["filled"]["html"].as_str().unwrap().contains("Welcome, Ann &lt;Lee&gt;"));

    // What is no name of a place, or far too long, is refused; and all of them can be taken away.
    assert!(give("  ", json!("x")).await.is_err());
    let long = give("title", json!("x".repeat(20_001))).await.unwrap_err().to_string();
    assert_eq!(long, "A value is at most 20,000 characters long");
    asked(&state, "emails.forget", json!({ "taskId": task_id })).await.unwrap();
    let email = get("emails/welcome.html").await;
    assert!(email["filled"]["html"].as_str().unwrap().contains("Welcome, {{ user.name }}"));

    // A template that fills nothing in has nothing to put in.
    write(&folder, "emails/plain.html", "<html><body>Thank you</body></html>\n");
    assert!(get("emails/plain.html").await["filled"].is_null());
    state.manager.stop_all().await;
}

#[tokio::test]
async fn a_project_without_emails_has_none_and_a_task_without_a_base_lists_them_all_the_same() {
    let sandbox = Sandbox::new("emails-none");
    // A folder that is no git repository: the task works in it as it is.
    let state = AppState::new(sandbox.manager());
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = state.manager.subscribe();
    let task = state.manager.create(&project.id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let task_id = task.row.id;

    assert_eq!(asked(&state, "emails.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": false }));
    write(&sandbox.project(), "templates/mail/invite.hbs", "<p>{{inviter}} invites you</p>");
    assert_eq!(asked(&state, "emails.has", json!({ "taskId": task_id })).await.unwrap(), json!({ "has": true }));
    let listed = asked(&state, "emails.list", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(listed["templates"], json!([{ "path": "templates/mail/invite.hbs", "kind": "html", "change": null }]));
    assert_eq!(
        listed["note"],
        "This task has no base branch, so the templates it changed cannot be told from the rest."
    );
    state.manager.stop_all().await;
}
