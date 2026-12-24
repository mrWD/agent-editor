//! Jira, from connecting it to an issue that is done.
//!
//! Jira is stood in for by a small server of the test's own, which answers as Jira Cloud does to an
//! e-mail with its token and as a company's own server does to a token alone. No real Jira is asked.
#![cfg(unix)]

mod common;

use ae_core::hosts::Hosts;
use ae_core::server::{AppState, dispatch};
use axum::Router;
use axum::body::Bytes;
use axum::extract::State;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::net::TcpListener;

/// "ann@example.com:good" as a name and a password are sent.
const CLOUD: &str = "Basic YW5uQGV4YW1wbGUuY29tOmdvb2Q=";
/// A token of a company's own server.
const OWN: &str = "Bearer good";
/// The smallest thing that begins as a PNG does.
const PNG: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];

#[derive(Default)]
struct Desk {
    origin: String,
    /// The status each issue is in, by its key. One that is not here is in "To Do".
    status: std::collections::HashMap<String, &'static str>,
    /// What was asked: the way, the place with its question, and what was sent.
    asked: Vec<String>,
    /// Jira wants a field filled in before an issue may be done.
    wants_resolution: bool,
    /// Who asked for the bytes of a picture, where Jira Cloud keeps its files.
    media_asked_by: Option<String>,
}

type Shared = Arc<Mutex<Desk>>;

fn status_of(name: &str) -> Value {
    let category = match name {
        "To Do" => "new",
        "Done" | "Won't do" => "done",
        _ => "indeterminate",
    };
    json!({ "name": name, "statusCategory": { "key": category } })
}

fn issue(desk: &Desk, key: &str, whole: bool) -> Value {
    let (id, summary) = match key {
        "APP-214" => ("10214", "Login allows unlimited attempts"),
        "APP-215" => ("10215", "Orders need pagination"),
        _ => ("10007", "Rotate the keys"),
    };
    let at = desk.origin.clone();
    let mut fields = json!({
        "summary": summary,
        "description": "h2. What is wrong\r\n*Anyone* may try {{/login}} as often as they like.\r\n!shot 1.png|width=400!",
        "status": status_of(desk.status.get(key).copied().unwrap_or("To Do")),
        "labels": ["auth"],
        "assignee": { "accountId": "a1", "name": "ann", "displayName": "Ann Lee" },
        "updated": "2026-11-12T19:05:30.000+0000",
        "project": { "key": key.split('-').next(), "name": "The app" },
        "priority": { "name": "High" }
    });
    if whole {
        fields["reporter"] = json!({ "accountId": "b2", "name": "bob", "displayName": "Bob Ray" });
        fields["created"] = json!("2026-11-10T08:00:00.000+0000");
        fields["attachment"] = json!([
            { "id": "1", "filename": "shot 1.png", "mimeType": "image/png", "content": format!("{at}/rest/api/2/attachment/content/1") },
            { "id": "2", "filename": "trace.txt", "mimeType": "text/plain", "content": format!("{at}/rest/api/2/attachment/content/2") }
        ]);
        fields["comment"] = json!({ "comments": [
            { "author": { "accountId": "b2", "name": "bob", "displayName": "Bob Ray" }, "created": "2026-11-11T08:00:00.000+0000",
              "body": "[~accountid:a1] five a minute is _enough_" }
        ] });
    }
    json!({ "id": id, "key": key, "fields": fields })
}

async fn answer(State(desk): State<Shared>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    let mut desk = desk.lock().unwrap();
    let who = headers.get("authorization").and_then(|value| value.to_str().ok()).map(str::to_string);
    let question = uri.query().unwrap_or_default().to_string();
    let sent = String::from_utf8_lossy(&body).to_string();
    desk.asked.push(format!("{method} {}?{question} {sent}", uri.path()));
    let say = |status: StatusCode, body: Value| (status, axum::Json(body)).into_response();
    if uri.path() == "/media/1" {
        desk.media_asked_by = who;
        return PNG.to_vec().into_response();
    }
    let cloud = who.as_deref() == Some(CLOUD);
    if !cloud && who.as_deref() != Some(OWN) {
        return (StatusCode::UNAUTHORIZED, "Client must be authenticated to access this resource.").into_response();
    }
    let place = uri.path().strip_prefix("/rest/api/2/").unwrap_or_default().to_string();
    let project = json!([{ "key": "APP", "name": "The app" }, { "key": "OPS", "name": "Operations" }]);
    match (method.as_str(), place.as_str()) {
        ("GET", "myself") => say(StatusCode::OK, json!({ "displayName": "Ann Lee", "accountId": "a1" })),
        // Each kind of Jira knows only its own way to search and to list projects.
        ("GET", "search/jql") if cloud => found(&desk, &question),
        ("GET", "search") if !cloud => found(&desk, &question),
        ("GET", "search") => say(StatusCode::GONE, json!({ "errorMessages": ["The requested API has been removed."] })),
        ("GET", "project/search") if cloud => {
            // One at a time, to see that the rest is asked for.
            let from = usize::from(!question.contains("startAt=0"));
            say(StatusCode::OK, json!({ "values": [project[from]], "isLast": from == 1 }))
        }
        ("GET", "project") if !cloud => say(StatusCode::OK, project),
        ("GET", "attachment/content/1") => {
            (StatusCode::SEE_OTHER, [("location", format!("{}/media/1", desk.origin))]).into_response()
        }
        (way, place) if place.starts_with("issue/") => {
            let mut pieces = place.split('/').skip(1);
            let (asked, what) = (pieces.next().unwrap_or_default(), pieces.next());
            let key = match asked {
                "10214" => "APP-214",
                "10007" => "OPS-7",
                other => other,
            };
            if !["APP-214", "APP-215", "OPS-7"].contains(&key) {
                return say(
                    StatusCode::NOT_FOUND,
                    json!({ "errorMessages": ["Issue does not exist or you do not have permission to see it."], "errors": {} }),
                );
            }
            match (way, what) {
                ("GET", None) => say(StatusCode::OK, issue(&desk, key, true)),
                ("GET", Some("remotelink")) => say(
                    StatusCode::OK,
                    json!([
                        { "object": { "title": "The design", "url": "https://design.example.com/1" } },
                        { "object": { "title": "not a page", "url": "javascript:alert(1)" } }
                    ]),
                ),
                ("GET", Some("transitions")) => {
                    let step = |id: &str, name: &str, to: &str| json!({ "id": id, "name": name, "to": status_of(to) });
                    say(
                        StatusCode::OK,
                        json!({ "transitions": [
                            step("3", "Give up", "Won't do"), step("4", "Review", "In Review"),
                            step("5", "Start", "In Progress"), step("6", "Finish", "Done")
                        ] }),
                    )
                }
                ("POST", Some("transitions")) => {
                    let id = serde_json::from_str::<Value>(&sent).unwrap()["transition"]["id"].clone();
                    if id == "6" && desk.wants_resolution {
                        return say(
                            StatusCode::BAD_REQUEST,
                            json!({ "errorMessages": [], "errors": { "resolution": "Resolution is required." } }),
                        );
                    }
                    let to = if id == "6" { "Done" } else { "In Progress" };
                    desk.status.insert(key.to_string(), to);
                    StatusCode::NO_CONTENT.into_response()
                }
                _ => StatusCode::NOT_FOUND.into_response(),
            }
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

/// What a question in Jira's own language finds here: the user's own issues, or those of a project.
fn found(desk: &Desk, question: &str) -> Response {
    let keys: &[&str] = if question.contains("currentUser") { &["APP-214", "OPS-7"] } else { &["APP-214", "APP-215"] };
    let issues: Vec<Value> = keys.iter().map(|key| issue(desk, key, false)).collect();
    axum::Json(json!({ "issues": issues, "isLast": true })).into_response()
}

async fn fake_jira() -> (String, Shared) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let desk: Shared = Arc::new(Mutex::new(Desk { origin: origin.clone(), ..Desk::default() }));
    let app = Router::new().fallback(answer).with_state(desk.clone());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (origin, desk)
}

/// The steps that were asked for, each as the place and what was sent, without the spaces in it.
fn moves(desk: &Shared) -> Vec<String> {
    let asked = desk.lock().unwrap().asked.clone();
    asked.iter().filter_map(|line| line.strip_prefix("POST ")).map(|line| line.split_whitespace().collect()).collect()
}

fn missing() -> PathBuf {
    PathBuf::from("/nonexistent/ae-test/tool")
}

async fn ask(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

async fn refused(state: &AppState, method: &str, params: Value) -> String {
    ask(state, method, params).await.unwrap_err().to_string()
}

#[tokio::test(flavor = "multi_thread")]
async fn jira_cloud_is_connected_its_issues_are_listed_and_a_started_one_is_moved() {
    let sandbox = Sandbox::new("jira-cloud");
    let (origin, desk) = fake_jira().await;
    let state = AppState::new(sandbox.manager_with(no_services()));
    let manager = &state.manager;
    let project = manager.add_project(&git_project(&sandbox).to_string_lossy(), None).unwrap();

    // Before: nothing is connected, and the lists say so by leaving Jira out.
    let status = ask(&state, "integrations.status", json!({})).await.unwrap();
    assert_eq!(status["jira"], json!({ "connected": false, "url": null }));
    assert_eq!(ask(&state, "issues.list", json!({})).await.unwrap()["jira"], Value::Null);

    // A token Jira does not take is not kept.
    let wrong = json!({ "url": origin, "email": "ann@example.com", "token": "wrong" });
    let said = refused(&state, "integrations.connectJira", wrong).await;
    assert!(said.starts_with("Jira did not accept the e-mail and the token."), "{said}");
    assert_eq!(ask(&state, "integrations.status", json!({})).await.unwrap()["jira"]["connected"], false);

    // The address of any page of it will do, and the token never comes back.
    let typed = json!({ "url": format!("{origin}/browse/APP-1"), "email": " ann@example.com ", "token": " good " });
    let who = ask(&state, "integrations.connectJira", typed).await.unwrap();
    assert_eq!(who, json!({ "name": "Ann Lee", "site": origin.trim_start_matches("http://") }));
    let status = ask(&state, "integrations.status", json!({})).await.unwrap();
    assert_eq!(status["jira"], json!({ "connected": true, "url": origin }));
    let account = ask(&state, "integrations.jiraAccount", json!({})).await.unwrap();
    assert_eq!(
        account["projects"],
        json!([{ "key": "APP", "name": "The app" }, { "key": "OPS", "name": "Operations" }])
    );
    assert!(!format!("{status}{account}").contains("good"), "the token is not told");

    // The user's own issues are listed without a project of Jira set for any project here.
    let listed = ask(&state, "issues.list", json!({})).await.unwrap();
    assert_eq!(listed["projects"][0]["source"], "none");
    let mine = &listed["jira"]["issues"];
    assert_eq!((mine[0]["key"].as_str(), mine[1]["key"].as_str()), (Some("APP-214"), Some("OPS-7")));
    assert_eq!(mine[0]["url"], format!("{origin}/browse/APP-214"));
    assert_eq!(
        (mine[0]["state"].as_str(), mine[0]["stateType"].as_str(), mine[0]["project"].as_str()),
        (Some("To Do"), Some("unstarted"), Some("The app"))
    );
    assert_eq!((mine[0]["priority"].as_u64(), mine[0]["priorityLabel"].as_str()), (Some(2), Some("High")));

    // A project takes its issues from a project of Jira; a Linear team it had goes, and the other way round.
    let set = |key: Value| json!({ "projectId": project.id, "key": key });
    let odd = refused(&state, "integrations.setJiraProject", set(json!("APP\" OR 1=1"))).await;
    assert!(odd.contains("is not the key of a project of Jira"), "{odd}");
    ask(&state, "integrations.setLinearTeam", json!({ "projectId": project.id, "team": "WEB" })).await.unwrap();
    ask(&state, "integrations.setJiraProject", set(json!(" app "))).await.unwrap();
    let listed = ask(&state, "issues.list", json!({})).await.unwrap();
    let own = &listed["projects"][0];
    assert_eq!((own["source"].as_str(), own["label"].as_str()), (Some("jira"), Some("Jira project APP")));
    assert_eq!((&own["linearTeam"], own["jiraProject"].as_str()), (&Value::Null, Some("APP")));
    assert_eq!(own["issues"][1]["key"], "APP-215");
    let asked = desk.lock().unwrap().asked.join("\n");
    assert!(asked.contains("/search/jql?jql=project") && asked.contains("statusCategory"), "{asked}");

    // Starting a task moves the issue to the status people mean by it, and the agent is told what the issue says.
    let mut events = manager.subscribe();
    let start = json!({ "projectId": project.id, "key": "APP-214", "agentId": "mock", "source": "jira" });
    let task = ask(&state, "issues.start", start.clone()).await.unwrap();
    let id = task["id"].as_str().unwrap().to_string();
    assert_eq!((task["issue"]["source"].as_str(), task["issue"]["id"].as_str()), (Some("jira"), Some("10214")));
    let seen = until(&mut events, &id, |e| is(e, "tracker")).await;
    assert_eq!(seen.last().unwrap()["text"], "The issue is now “In Progress” in Jira.");
    let said = seen.iter().find(|e| is(e, "user_message")).expect("the first message")["text"].as_str().unwrap();
    assert!(said.contains("## What is wrong\n\n**Anyone** may try `/login` as often as they like."), "{said}");
    assert!(said.contains("- The design: https://design.example.com/1\n"), "{said}");
    assert!(said.contains(&format!("- trace.txt: {origin}/rest/api/2/attachment/content/2")), "{said}");
    assert!(!said.contains("javascript:") && !said.contains("- shot 1.png"), "{said}");
    assert_eq!(moves(&desk), [r#"/rest/api/2/issue/10214/transitions?{"transition":{"id":"5"}}"#]);

    // Its task is known by the lists, and a second one is not started for it.
    let listed = ask(&state, "issues.list", json!({})).await.unwrap();
    assert_eq!(listed["jira"]["issues"][0]["taskId"], id.as_str());
    assert_eq!(listed["projects"][0]["issues"][0]["taskId"], id.as_str());
    assert!(ask(&state, "issues.start", start).await.is_err());

    // Forgotten, nothing of it is left but which project of Jira was picked.
    ask(&state, "integrations.forgetJira", json!({})).await.unwrap();
    let listed = ask(&state, "issues.list", json!({})).await.unwrap();
    assert_eq!(listed["jira"], Value::Null);
    assert_eq!(listed["projects"][0]["problem"], "Jira is not connected yet. Connect it in Issues.");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jira_of_ones_own_takes_a_token_alone_and_an_issue_is_read_whole_with_its_picture() {
    let sandbox = Sandbox::new("jira-own");
    let (origin, desk) = fake_jira().await;
    let state = AppState::new(sandbox.manager_with(no_services()));
    let project = state.manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let detail = |key: &str| json!({ "projectId": project.id, "key": key, "source": "jira" });
    assert_eq!(
        refused(&state, "issues.detail", detail("APP-214")).await,
        "Jira is not connected yet. Connect it in Issues."
    );
    ask(&state, "integrations.connectJira", json!({ "url": origin, "token": "good" })).await.unwrap();
    assert_eq!(ask(&state, "issues.list", json!({})).await.unwrap()["jira"]["issues"][1]["key"], "OPS-7");
    let account = ask(&state, "integrations.jiraAccount", json!({})).await.unwrap();
    assert_eq!(account["projects"][1]["key"], "OPS");

    let read = ask(&state, "issues.detail", detail("APP-214")).await.unwrap();
    assert_eq!(
        (read["source"].as_str(), read["author"].as_str(), read["assignees"][0].as_str(), read["state"].as_str()),
        (Some("jira"), Some("Bob Ray"), Some("Ann Lee"), Some("To Do"))
    );
    let picture = format!("{origin}/rest/api/2/attachment/content/1");
    assert!(read["body"].as_str().unwrap().ends_with(&format!("![shot 1.png]({picture})")), "{}", read["body"]);
    assert_eq!(read["notes"][0]["body"], "@Ann Lee five a minute is _enough_");
    assert_eq!(read["notes"][0]["at"], 1_794_384_000_000_u64);
    // What the text shows is not listed as attached once more.
    let attached: Vec<&str> =
        read["links"].as_array().unwrap().iter().filter_map(|one| one["title"].as_str()).collect();
    assert_eq!(attached, ["The design", "trace.txt"]);
    assert_eq!(
        refused(&state, "issues.detail", detail("APP-999")).await,
        "Jira refused: Issue does not exist or you do not have permission to see it."
    );
    assert!(refused(&state, "issues.detail", detail("../myself")).await.contains("is not the key of an issue"));

    // The picture comes with the token, which is not sent along to where Jira keeps its files; nothing
    // but the files of its issues is fetched at all.
    let fetch = async |src: String| {
        let (manager, project) = (state.manager.clone(), project.id.clone());
        tokio::task::spawn_blocking(move || manager.tracker_picture(&project, &src)).await.unwrap()
    };
    assert_eq!(fetch(picture).await.unwrap(), (PNG.to_vec(), "image/png"));
    assert_eq!(desk.lock().unwrap().media_asked_by, None);
    assert!(fetch(format!("{origin}/rest/api/2/myself")).await.is_err());
}

/// A stand-in for `gh` that keeps the pull request, once "created", in a file next to itself.
fn fake_gh(dir: &Path) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    std::fs::write(
        dir.join("template.json"),
        r#"{"number":128,"title":"Limit","url":"https://github.com/x/shop/pull/128","state":"OPEN","isDraft":false,
            "mergeable":"MERGEABLE","reviewDecision":"","statusCheckRollup":[]}"#,
    )
    .unwrap();
    fake_tool(
        dir,
        "gh",
        r#"here="$(dirname "$0")"
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr view")
    if [ -f "$here/pull.json" ]; then cat "$here/pull.json"; else echo "no pull requests found for branch \"$3\"" >&2; exit 1; fi ;;
  "pr create") cp "$here/template.json" "$here/pull.json"; echo "https://github.com/x/shop/pull/128" ;;
  "pr merge") sed 's/"OPEN"/"MERGED"/' "$here/pull.json" > "$here/pull.tmp" && mv "$here/pull.tmp" "$here/pull.json" ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
"#,
    )
}

#[tokio::test(flavor = "multi_thread")]
async fn merging_moves_the_issue_to_done_and_a_refusal_is_said_in_the_words_of_jira() {
    let sandbox = Sandbox::new("jira-merge");
    let (origin, desk) = fake_jira().await;
    let gh = fake_gh(&sandbox.0.join("tools"));
    let hosts = Hosts::with(gh, missing(), missing(), "http://127.0.0.1:9/graphql".into());
    let state = AppState::new(sandbox.manager_with(hosts));
    let manager = &state.manager;
    let repo = git_project(&sandbox);
    git(&repo, &["config", "user.name", "Test"]);
    git(&repo, &["config", "user.email", "test@example.com"]);
    let bare = sandbox.0.join("remote.git");
    git(&repo, &["init", "-q", "--bare", &bare.to_string_lossy()]);
    git(&repo, &["remote", "add", "origin", "git@github.com:x/shop.git"]);
    git(&repo, &["config", &format!("url.{}.insteadOf", bare.to_string_lossy()), "git@github.com:x/shop.git"]);
    let project = manager.add_project(&repo.to_string_lossy(), None).unwrap();
    let typed = json!({ "url": origin, "email": "ann@example.com", "token": "good" });
    ask(&state, "integrations.connectJira", typed).await.unwrap();

    // Somebody works on it already: it is left where it stands when the task starts.
    desk.lock().unwrap().status.insert("APP-214".into(), "In Review");
    let mut events = manager.subscribe();
    let start = json!({ "projectId": project.id, "key": "APP-214", "agentId": "mock", "source": "jira" });
    let task = ask(&state, "issues.start", start).await.unwrap();
    let id = task["id"].as_str().unwrap().to_string();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    std::fs::write(Path::new(task["cwd"].as_str().unwrap()).join("limit.txt"), "five\n").unwrap();
    let commit = json!({ "taskId": id, "message": "Limit logins", "picks": [{ "path": "limit.txt" }] });
    ask(&state, "git.commit", commit).await.unwrap();
    let before = ask(&state, "mr.get", json!({ "taskId": id })).await.unwrap();
    assert_eq!(before["defaults"]["body"], "Closes APP-214.\n");
    ask(&state, "mr.create", json!({ "taskId": id, "title": "Limit logins", "body": "" })).await.unwrap();
    assert!(moves(&desk).is_empty(), "nothing was moved until the merge");

    // The task stays, so that what is said in it can be read.
    desk.lock().unwrap().wants_resolution = true;
    let merge = json!({ "taskId": id, "archive": false, "deleteBranch": false });
    ask(&state, "mr.merge", merge).await.unwrap();
    let seen = until(&mut events, &id, |e| is(e, "tracker")).await;
    let said = seen.last().unwrap();
    assert_eq!(said["text"], "The issue could not be moved in Jira: Jira refused: Resolution is required.");
    assert_eq!(said["failed"], true);
    assert_eq!(moves(&desk), [r#"/rest/api/2/issue/10214/transitions?{"transition":{"id":"6"}}"#]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_that_sets_the_editor_up_picks_a_project_of_jira_the_account_sees() {
    let sandbox = Sandbox::new("jira-setup");
    let (origin, _) = fake_jira().await;
    let state = AppState::new(sandbox.manager_with(no_services()));
    let manager = &state.manager;
    manager.add_project(&git_project(&sandbox).to_string_lossy(), Some("shop".into())).unwrap();
    assert!(manager.setup_report().contains("## Jira\nNot connected. The user connects it in the Issues screen"));
    let early = manager.setup_jira_project("shop", "APP").unwrap_err().to_string();
    assert!(early.contains("connect it in the Issues screen first"), "{early}");

    manager.connect_jira(&origin, "ann@example.com", "good").unwrap();
    let report = manager.setup_report();
    assert!(report.contains("Connected as Ann Lee at 127.0.0.1"), "{report}");
    assert!(report.contains("Projects it sees: APP (The app), OPS (Operations)."), "{report}");
    let wrong = manager.setup_jira_project("shop", "WEB").unwrap_err().to_string();
    assert_eq!(wrong, "Jira shows this account no project \"WEB\". It sees: APP, OPS.");
    assert_eq!(manager.setup_jira_project("SHOP", "app").unwrap(), "shop: issues now come from Jira project APP.");
    assert!(manager.setup_report().contains("issues come from Jira project APP."));
    assert_eq!(manager.setup_jira_project("shop", "none").unwrap(), "shop: issues come from its code host again.");
}
