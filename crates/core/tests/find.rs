//! Find in the whole project, and replacing what was found, as the interface asks for them.

mod common;

use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const DEMO: &str = "src/middleware/rateLimit.ts";

/// A task whose agent has changed one line of the demo file, and the folder it works in.
async fn task_with_an_edit(sandbox: &Sandbox) -> (AppState, String, PathBuf) {
    let state = AppState::new(sandbox.manager());
    let manager = state.manager.clone();
    let project = manager.add_project(&git_project(sandbox).to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "Change the limit").await.unwrap();
    let id = task.row.id.clone();
    let seen = until(&mut events, &id, |e| is(e, "permission_request")).await;
    let request = seen.last().unwrap()["requestId"].as_str().unwrap().to_string();
    manager.answer_permission(&id, &request, Some("allow-once".into())).unwrap();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    let cwd = manager.cwd(&id).unwrap();
    (state, id, cwd)
}

fn read(dir: &Path, file: &str) -> String {
    std::fs::read_to_string(dir.join(file)).unwrap()
}

/// Every match of an answer as "path:line:from-to".
fn places(found: &Value) -> Vec<String> {
    let mut list = Vec::new();
    for file in found["files"].as_array().unwrap() {
        for line in file["lines"].as_array().unwrap() {
            for range in line["ranges"].as_array().unwrap() {
                list.push(format!("{}:{}:{}-{}", file["path"].as_str().unwrap(), line["line"], range[0], range[1]));
            }
        }
    }
    list
}

/// What a replace is asked to change: every match of the named files of an answer.
fn every_match(found: &Value, paths: &[&str]) -> Value {
    let files: Vec<Value> = found["files"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|file| paths.contains(&file["path"].as_str().unwrap()))
        .map(|file| {
            let matches: Vec<Value> = file["lines"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|line| {
                    line["ranges"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|range| json!({ "line": line["line"], "from": range[0], "to": range[1] }))
                        .collect::<Vec<_>>()
                })
                .collect();
            json!({ "path": file["path"], "version": file["version"], "matches": matches })
        })
        .collect();
    json!(files)
}

#[tokio::test]
async fn the_whole_project_is_searched_with_the_place_of_every_match() {
    let sandbox = Sandbox::new("find-all");
    let (state, id, cwd) = task_with_an_edit(&sandbox).await;
    std::fs::create_dir_all(cwd.join("config")).unwrap();
    std::fs::write(cwd.join("config/limits.ts"), "export const limits = { login: 5, limit: 9 };\n").unwrap();

    let found = dispatch(&state, "search.find", &json!({ "taskId": id, "query": "limit" })).await.unwrap();
    assert_eq!(
        places(&found),
        vec![
            "config/limits.ts:1:13-18",
            "config/limits.ts:1:34-39",
            "src/middleware/rateLimit.ts:1:18-23",
            "src/middleware/rateLimit.ts:1:32-37",
            "src/middleware/rateLimit.ts:3:2-7",
            "src/middleware/rateLimit.ts:3:9-14",
        ]
    );
    assert_eq!((found["matches"].as_u64(), found["capped"].as_bool()), (Some(6), Some(false)));
    assert_eq!(found["files"][1]["lines"][1]["text"], "  limit: limits.login,");

    // The switches of the panel, and the boxes that name files.
    let narrowed = dispatch(
        &state,
        "search.find",
        &json!({ "taskId": id, "query": r"\blimit\b", "regex": true, "matchCase": true, "exclude": "config" }),
    )
    .await
    .unwrap();
    assert_eq!(places(&narrowed), vec!["src/middleware/rateLimit.ts:3:2-7"]);
    let words = dispatch(
        &state,
        "search.find",
        &json!({ "taskId": id, "query": "limit", "wholeWord": true, "include": "*.ts", "limit": 1 }),
    )
    .await
    .unwrap();
    assert_eq!(places(&words), vec!["config/limits.ts:1:34-39"]);
    assert_eq!(words["capped"], true);

    // A query that cannot be read is an answer, not a failure: it names the box and says why.
    let unreadable =
        dispatch(&state, "search.find", &json!({ "taskId": id, "query": "limit(", "regex": true })).await.unwrap();
    assert_eq!(
        unreadable["unreadable"],
        json!({ "field": "query", "problem": "This expression cannot be read: unclosed group." })
    );

    // A search that a newer one of the same window took the place of gives nothing back.
    let old = state.search.finds.take(7);
    let newer = state.search.finds.take(7);
    let asked = |ticket: u64| json!({ "taskId": id, "query": "limit", "window": 7, "ticket": ticket });
    assert_eq!(dispatch(&state, "search.find", &asked(old)).await.unwrap(), json!({ "superseded": true }));
    assert_eq!(dispatch(&state, "search.find", &asked(newer)).await.unwrap()["matches"], 6);

    // The quick search still answers as it did.
    let quick = dispatch(&state, "search.text", &json!({ "taskId": id, "query": "limit" })).await.unwrap();
    assert_eq!(quick["hits"].as_array().unwrap().len(), 3);
    assert_eq!(quick["hits"][0]["path"], "config/limits.ts");
}

#[tokio::test]
async fn what_was_found_is_replaced_as_the_users_own_edit() {
    let sandbox = Sandbox::new("find-replace");
    let (state, id, cwd) = task_with_an_edit(&sandbox).await;
    let manager = &state.manager;
    std::fs::create_dir_all(cwd.join("config")).unwrap();
    // A file that ends its lines the other way: it has to end them so afterwards.
    std::fs::write(cwd.join("config/limits.ts"), "export const limits = {\r\n  login: 5,\r\n};\r\n").unwrap();
    std::fs::write(cwd.join("notes.md"), "The limits are in config.\n").unwrap();
    // The agent wrote line 3 of the demo file; the two new files are told to the core as the user's.
    manager.sweep(&id, ae_core::marks::Author::You, &["config/limits.ts".into(), "notes.md".into()]).unwrap();
    assert_eq!(manager.review_of(&id, DEMO).unwrap().agent_lines, 1);

    let query = json!({ "taskId": id, "query": r"limits(\.\w+)?", "regex": true, "matchCase": true });
    let found = dispatch(&state, "search.find", &query).await.unwrap();
    assert_eq!(
        places(&found),
        vec!["config/limits.ts:1:13-19", "notes.md:1:4-10", "src/middleware/rateLimit.ts:3:9-21"]
    );

    // One of the files changes after the search: it is left alone, the others are replaced.
    std::fs::write(cwd.join("notes.md"), "The limits are in config. See there.\n").unwrap();
    let mut asked = query.clone();
    asked["replacement"] = json!("caps$1");
    asked["files"] = every_match(&found, &["config/limits.ts", "notes.md", DEMO]);
    let done = dispatch(&state, "search.replace", &asked).await.unwrap();
    assert_eq!((done["replaced"].as_u64(), done["fileCount"].as_u64()), (Some(2), Some(2)));
    let by_path =
        |path: &str| done["files"].as_array().unwrap().iter().find(|file| file["path"] == path).cloned().unwrap();
    assert_eq!(by_path("notes.md")["problem"], "It changed since the search. Search again.");
    assert_eq!(by_path("notes.md")["replaced"], 0);
    assert_eq!(by_path(DEMO)["replaced"], 1);
    assert_eq!(read(&cwd, "notes.md"), "The limits are in config. See there.\n");
    assert_eq!(read(&cwd, "config/limits.ts"), "export const caps = {\r\n  login: 5,\r\n};\r\n");
    assert!(read(&cwd, DEMO).contains("  limit: caps.login,\n"), "{}", read(&cwd, DEMO));
    // The answer tells what each file is now, so the next replace in it is not taken for a stale one.
    let after = dispatch(&state, "search.find", &json!({ "taskId": id, "query": "caps" })).await.unwrap();
    assert_eq!(after["files"][0]["version"], by_path("config/limits.ts")["version"]);

    // The line the agent wrote is the user's now, and so is the line of the other file.
    let review = manager.review_of(&id, DEMO).unwrap();
    assert_eq!((review.agent_lines, review.your_lines), (0, 1));
    assert_eq!(manager.review_of(&id, "config/limits.ts").unwrap().agent_lines, 0);
    // A point to look back at was saved first, and the agent will be told of both files.
    let points = manager.checkpoints(&id).unwrap();
    assert_eq!(points["checkpoints"].as_array().unwrap().last().unwrap()["kind"], "edit");
    let told: Vec<String> = manager
        .history(&id)
        .unwrap()
        .into_iter()
        .filter(|event| is(event, "user_edit"))
        .map(|event| event["path"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(told, vec!["config/limits.ts", DEMO]);

    // A match that is no longer where it was found, in a file whose fingerprint is right: nothing is written.
    let found = dispatch(&state, "search.find", &json!({ "taskId": id, "query": "caps" })).await.unwrap();
    let mut wrong = json!({ "taskId": id, "query": "caps", "replacement": "limits" });
    wrong["files"] = every_match(&found, &["config/limits.ts"]);
    wrong["files"][0]["matches"][0]["from"] = json!(14);
    let refused = dispatch(&state, "search.replace", &wrong).await.unwrap();
    assert_eq!(refused["replaced"], 0);
    assert!(refused["files"][0]["problem"].as_str().unwrap().contains("no longer there"), "{refused}");
    // A path that leads out of the task's folder is refused like any file that is not the task's.
    wrong["files"] =
        json!([{ "path": "../outside.ts", "version": "0", "matches": [{ "line": 1, "from": 0, "to": 4 }] }]);
    let outside = dispatch(&state, "search.replace", &wrong).await.unwrap();
    assert_eq!((outside["replaced"].as_u64(), outside["fileCount"].as_u64()), (Some(0), Some(0)));
    assert!(outside["files"][0]["problem"].is_string());
    assert_eq!(read(&cwd, "config/limits.ts"), "export const caps = {\r\n  login: 5,\r\n};\r\n");

    // Replacing with nothing takes the matches out.
    let mut none = json!({ "taskId": id, "query": "caps", "replacement": "" });
    none["files"] = every_match(&found, &["config/limits.ts"]);
    assert_eq!(dispatch(&state, "search.replace", &none).await.unwrap()["replaced"], 1);
    assert_eq!(read(&cwd, "config/limits.ts"), "export const  = {\r\n  login: 5,\r\n};\r\n");
}
