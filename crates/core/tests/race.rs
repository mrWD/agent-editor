//! A race: one task text to several agents, each in its own copy; the user picks one result.
//!
//! Only practice agents run here. They are told apart by a word on their
//! command line, so a test can count which of them are still running.
#![cfg(unix)]

mod common;

use ae_core::agents::{AgentDef, Registry, Speaks};
use ae_core::server::{AppState, dispatch};
use ae_core::tasks::{Manager, TaskState};
use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const DEMO: &str = "src/middleware/rateLimit.ts";
/// A question: the practice agent answers and changes nothing.
const ASK: &str = "What does the limiter do?";
/// A request for an edit: the practice agent asks before it changes the demo file.
const EDIT: &str = "Fix the login limit";

/// A core with practice agents that can race ("red", "green", "blue" and two more), one that is a
/// program in a terminal ("term"), one whose program ends at once ("broken") and one that is not
/// installed ("missing").
struct Track {
    sandbox: Sandbox,
    repo: PathBuf,
    state: AppState,
    manager: Arc<Manager>,
    project_id: String,
    /// The word on the command line of every agent this core starts.
    marker: String,
}

impl Track {
    fn new(name: &str) -> Self {
        let sandbox = Sandbox::new(name);
        let repo = git_project(&sandbox);
        Self::in_folder(sandbox, repo, name)
    }

    fn in_folder(sandbox: Sandbox, repo: PathBuf, name: &str) -> Self {
        let marker = format!("ae-race-{name}-{}", std::process::id());
        let practice = |id: &str, title: &str| AgentDef {
            id: id.into(),
            name: title.into(),
            short: title[..2].into(),
            vendor: "Agent Editor".into(),
            program: mock_agent().to_string_lossy().into_owned(),
            // The practice agent ignores words it does not know.
            args: vec![marker.clone()],
            env: vec![("AE_MOCK_DELAY_MS".into(), "0".into())],
            available: true,
            note: None,
            about: None,
            spends_tokens: false,
            speaks: Default::default(),
        };
        let mut broken = practice("broken", "Broken agent");
        broken.program = "false".into();
        let mut missing = practice("missing", "Missing agent");
        missing.available = false;
        missing.note = Some("Install it first".into());
        // The practice agent as a program in a terminal, which the editor types into.
        let mut term = practice("term", "Terminal agent");
        term.args.insert(0, "--terminal".into());
        term.speaks = Speaks::Terminal;
        let registry = Registry::with(vec![
            practice("red", "Red agent"),
            practice("green", "Green agent"),
            practice("blue", "Blue agent"),
            practice("grey", "Grey agent"),
            practice("pink", "Pink agent"),
            term,
            broken,
            missing,
        ]);
        let manager = Manager::with_hosts(registry, sandbox.store(), sandbox.data(), no_services());
        // A program in a terminal is taken to be done after a short quiet.
        manager.set_terminal_quiet(Duration::from_millis(300));
        let project_id = manager.add_project(&repo.to_string_lossy(), Some("Shop".into())).unwrap().id;
        Self { state: AppState::new(manager.clone()), sandbox, repo, manager, project_id, marker }
    }

    async fn ask(&self, method: &str, params: Value) -> anyhow::Result<Value> {
        dispatch(&self.state, method, &params).await
    }

    /// Starts a race and returns what the core answered.
    async fn start(&self, agents: &[&str], text: &str) -> Value {
        self.ask("race.start", json!({ "projectId": self.project_id, "agentIds": agents, "text": text }))
            .await
            .expect("the race starts")
    }

    async fn get(&self, race_id: &str) -> Value {
        self.ask("race.get", json!({ "raceId": race_id })).await.expect("the race is read")
    }

    /// Waits until a task is in `state`.
    async fn until_state(&self, task_id: &str, state: TaskState) {
        for _ in 0..2000 {
            if self.manager.task(task_id).is_ok_and(|task| task.state == state) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("task {task_id} never became {state:?}: {:#?}", self.manager.history(task_id));
    }

    /// Answers the question an entrant asked before its edit, and waits for the end of its turn.
    async fn answer(&self, task_id: &str, option: &str) {
        self.until_state(task_id, TaskState::WaitingPermission).await;
        let history = self.manager.history(task_id).unwrap();
        let request = history.iter().rev().find(|event| is(event, "permission_request")).expect("it asked");
        self.manager
            .answer_permission(task_id, request["requestId"].as_str().unwrap(), Some(option.to_string()))
            .unwrap();
        self.until_state(task_id, TaskState::Idle).await;
    }

    /// How many agent processes of this core are running.
    fn agents_running(&self) -> usize {
        let found = std::process::Command::new("pgrep").args(["-f", &self.marker]).output().expect("pgrep runs");
        String::from_utf8_lossy(&found.stdout).split_whitespace().count()
    }

    /// Waits until exactly `count` agent processes are left.
    async fn until_running(&self, count: usize) {
        for _ in 0..300 {
            if self.agents_running() == count {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("{} agents are running, not {count}", self.agents_running());
    }

    /// The working copies the core has made and not removed.
    fn copies(&self) -> Vec<PathBuf> {
        walk(&self.sandbox.data().join("worktrees")).into_iter().filter(|path| path.join(".git").exists()).collect()
    }

    /// The task branches the project's repository has.
    fn branches(&self) -> Vec<String> {
        git(&self.repo, &["branch", "--list", "task/*", "--format=%(refname:short)"])
            .lines()
            .map(str::to_string)
            .collect()
    }
}

/// Every folder under `dir`, at any depth.
fn walk(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if path.is_dir() {
            found.extend(walk(&path));
            found.push(path);
        }
    }
    found
}

fn ids(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_string()).collect()
}

fn entrant<'a>(race: &'a Value, task_id: &str) -> &'a Value {
    race["entrants"].as_array().unwrap().iter().find(|one| one["taskId"] == task_id).expect("the entrant is listed")
}

fn refusal(outcome: anyhow::Result<Value>) -> String {
    format!("{:#}", outcome.expect_err("it is refused"))
}

#[tokio::test]
async fn two_agents_get_the_same_task_each_in_its_own_copy() {
    let track = Track::new("two");
    let mut windows = track.manager.subscribe();
    let started = track.start(&["red", "green"], ASK).await;

    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    assert_eq!(tasks.len(), 2);
    assert_eq!(started["failed"], json!([]));
    let listed = started["tasks"].as_array().unwrap();
    assert_eq!((listed[0]["agentId"].as_str(), listed[1]["agentId"].as_str()), (Some("red"), Some("green")));
    for task in listed {
        assert_eq!(task["title"], ASK, "every entrant is an ordinary task with the same text");
        assert_eq!(task["race"], json!({ "id": race_id, "tasks": tasks }), "each knows its race");
        assert!(Path::new(task["cwd"].as_str().unwrap()).starts_with(track.sandbox.data().join("worktrees")));
        assert!(Path::new(task["cwd"].as_str().unwrap()).join(DEMO).is_file(), "the copy has the project's files");
    }
    assert_ne!(listed[0]["cwd"], listed[1]["cwd"], "two entrants never share a folder");
    assert_ne!(listed[0]["branch"], listed[1]["branch"], "nor a branch");
    assert_eq!((track.copies().len(), track.branches().len()), (2, 2));

    // Every window is told, and the list of tasks says the same.
    let mut told = false;
    while let Ok(message) = windows.try_recv() {
        told |= message["event"] == "race.changed"
            && message["data"] == json!({ "raceId": race_id, "tasks": tasks, "decided": false, "picked": null });
    }
    assert!(told, "the start of a race is announced");
    for task in track.manager.list().unwrap() {
        assert_eq!(task.race.as_ref().map(|race| race.id.as_str()), Some(race_id.as_str()));
        assert_eq!(track.manager.history(&task.row.id).unwrap()[1]["text"], ASK, "the same first message");
    }

    for id in &tasks {
        track.until_state(id, TaskState::Idle).await;
    }
    let race = track.get(&race_id).await;
    assert_eq!((race["text"].as_str(), race["projectId"].as_str()), (Some(ASK), Some(track.project_id.as_str())));
    assert_eq!(race["agentIds"], json!(["red", "green"]));
    assert_eq!(race["tasks"], json!(tasks));
    assert!(race["startedAt"].as_u64().unwrap() > 0);
    assert_eq!(
        (race["over"].as_bool(), race["picked"].is_null(), race["discarded"].as_bool()),
        (Some(true), true, Some(false))
    );
    let names: Vec<&str> =
        race["entrants"].as_array().unwrap().iter().map(|one| one["agentName"].as_str().unwrap()).collect();
    assert_eq!(names, ["Red agent", "Green agent"]);
    // The same race is found from any of its tasks.
    let by_task = track.ask("race.get", json!({ "taskId": tasks[1] })).await.unwrap();
    assert_eq!(by_task["id"], race_id.as_str());
    track.manager.stop_all().await;
}

#[tokio::test]
async fn a_race_is_read_while_it_runs_and_when_it_has_finished() {
    let track = Track::new("read");
    // The project brings a lint of its own, so the entrants have a check.
    std::fs::write(track.repo.join("package.json"), json!({ "scripts": { "lint": "echo 'no problems'" } }).to_string())
        .unwrap();
    git(&track.repo, &["add", "."]);
    git(&track.repo, &["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "Scripts"]);

    let started = track.start(&["red", "green", "blue"], EDIT).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    assert_eq!(tasks.len(), 3, "three agents, three tasks");
    for id in &tasks {
        track.until_state(id, TaskState::WaitingPermission).await;
    }

    // Everyone waits for an answer: the race is not over, nobody has a time or a change yet.
    let running = track.get(&race_id).await;
    assert_eq!((running["over"].as_bool(), running["finishedAt"].is_null()), (Some(false), true));
    for id in &tasks {
        let one = entrant(&running, id);
        assert_eq!(one["state"], "waiting_permission");
        assert!(one["ms"].is_null() && one["endedAt"].is_null() && one["startedAt"].as_u64().is_some());
        assert_eq!((one["files"].as_array().unwrap().len(), one["added"].as_u64()), (0, Some(0)));
        assert_eq!(one["checks"], json!({ "done": 0, "total": 1, "failed": 0, "running": 0 }));
    }

    // Red and green make the change, blue is not allowed to.
    track.answer(&tasks[0], "allow-once").await;
    let half = track.get(&race_id).await;
    assert_eq!(half["over"], false, "two are still waiting");
    assert!(entrant(&half, &tasks[0])["ms"].as_u64().is_some(), "the one that finished has its time already");
    track.answer(&tasks[1], "allow-once").await;
    track.answer(&tasks[2], "reject-once").await;
    // Red's lint is run; the others' is not.
    track.manager.checks_run(&tasks[0], None).unwrap();
    let mut race = track.get(&race_id).await;
    for _ in 0..400 {
        if entrant(&race, &tasks[0])["checks"]["running"] == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
        race = track.get(&race_id).await;
    }

    assert_eq!(race["over"], true);
    let red = entrant(&race, &tasks[0]);
    assert_eq!(
        (red["agentId"].as_str(), red["short"].as_str(), red["state"].as_str()),
        (Some("red"), Some("Re"), Some("idle"))
    );
    assert_eq!(red["said"], "Done. The limit now comes from config instead of a fixed 5. One file changed.");
    assert_eq!(red["files"].as_array().unwrap().len(), 1);
    assert_eq!((red["files"][0]["path"].as_str(), red["files"][0]["kind"].as_str()), (Some(DEMO), Some("modified")));
    assert_eq!((red["added"].as_u64(), red["removed"].as_u64()), (Some(1), Some(1)));
    assert_eq!(red["checks"], json!({ "done": 1, "total": 1, "failed": 0, "running": 0 }));
    assert_eq!(red["ms"].as_u64(), Some(red["endedAt"].as_u64().unwrap() - red["startedAt"].as_u64().unwrap()));
    assert!(red["problem"].is_null());
    let blue = entrant(&race, &tasks[2]);
    assert_eq!(blue["said"], "I left the file as it was, because the edit was not allowed.");
    assert_eq!(
        (blue["files"].as_array().unwrap().len(), blue["added"].as_u64(), blue["removed"].as_u64()),
        (0, Some(0), Some(0))
    );
    assert_eq!(blue["checks"]["done"], 0);
    // The race finished when its last entrant did.
    let last = race["entrants"].as_array().unwrap().iter().filter_map(|one| one["endedAt"].as_u64()).max();
    assert_eq!(race["finishedAt"].as_u64(), last);

    // The change is in the entrant's own copy only: the project and the other copies are as they were.
    let cwd = |id: &str| PathBuf::from(track.manager.task(id).unwrap().row.cwd);
    assert!(std::fs::read_to_string(cwd(&tasks[0]).join(DEMO)).unwrap().contains("limits.login"));
    assert!(std::fs::read_to_string(cwd(&tasks[2]).join(DEMO)).unwrap().contains("limit: 5,"));
    assert!(std::fs::read_to_string(track.repo.join(DEMO)).unwrap().contains("limit: 5,"));
    track.manager.stop_all().await;
}

#[tokio::test]
async fn what_cannot_race_is_refused_with_a_reason() {
    let track = Track::new("refused");
    let start = |agents: Value, text: &str| {
        track.ask("race.start", json!({ "projectId": track.project_id, "agentIds": agents, "text": text }))
    };
    assert!(refusal(start(json!(["red"]), ASK).await).contains("A race needs two to four agents, and 1 were picked"));
    let five = json!(["red", "green", "blue", "grey", "pink"]);
    assert!(refusal(start(five, ASK).await).contains("two to four agents, and 5 were picked"));
    assert!(refusal(start(json!(["red", "red"]), ASK).await).contains("Red agent is in the race twice"));
    assert!(refusal(start(json!(["red", "nobody"]), ASK).await).contains("Unknown agent: nobody"));
    let missing = refusal(start(json!(["red", "missing"]), ASK).await);
    assert!(missing.contains("Missing agent is not available: Install it first"), "{missing}");
    assert!(refusal(start(json!(["red", "green"]), "   ").await).contains("Describe the task first"));
    let nowhere = track.ask("race.start", json!({ "projectId": "no-such", "agentIds": ["red", "green"], "text": ASK }));
    assert!(refusal(nowhere.await).contains("No such project"));
    assert!(
        refusal(track.ask("race.start", json!({ "projectId": track.project_id, "text": ASK })).await)
            .contains("Missing parameter: agentIds")
    );

    assert!(refusal(track.ask("race.get", json!({ "raceId": "no-such-race" })).await).contains("No such race"));
    assert!(refusal(track.ask("race.pick", json!({ "raceId": "p:1", "taskId": "t" })).await).contains("No such race"));
    assert!(refusal(track.ask("race.discard", json!({ "raceId": "p:1" })).await).contains("No such race"));
    assert!(refusal(track.ask("race.again", json!({ "raceId": "p:1" })).await).contains("No such race"));

    // An ordinary task is in no race.
    let alone = track.manager.create(&track.project_id, "red", ASK).await.unwrap();
    assert!(alone.race.is_none());
    let error = refusal(track.ask("race.get", json!({ "taskId": alone.row.id })).await);
    assert!(error.contains("This task is not part of a race"), "{error}");

    // None of the refused races left a task, a copy or an agent behind.
    assert_eq!(track.manager.list().unwrap().len(), 1);
    assert_eq!((track.copies().len(), track.branches().len()), (1, 1));
    track.until_running(1).await;
    track.manager.stop_all().await;
}

#[tokio::test]
async fn a_folder_without_git_cannot_hold_a_race() {
    let sandbox = Sandbox::new("nogit");
    let folder = sandbox.project();
    std::fs::write(folder.join("README.md"), "# Shop\n").unwrap();
    let track = Track::in_folder(sandbox, folder, "nogit");

    let error = refusal(
        track
            .ask("race.start", json!({ "projectId": track.project_id, "agentIds": ["red", "green"], "text": ASK }))
            .await,
    );
    assert!(
        error.contains(
            "A race needs git: each agent works in its own copy of the code, and Shop is a folder without git"
        ),
        "{error}"
    );
    assert!(track.manager.list().unwrap().is_empty(), "no task was made");
    assert_eq!(track.agents_running(), 0, "and no agent was started");
    // One agent alone still works there, in the folder itself.
    let alone = track.manager.create(&track.project_id, "red", ASK).await.unwrap();
    assert_eq!(alone.row.branch, None);
    track.manager.stop_all().await;
}

#[tokio::test]
async fn an_agent_that_does_not_start_is_named_and_the_others_race_on() {
    let track = Track::new("nostart");
    let started = track.start(&["red", "broken", "green"], ASK).await;
    let tasks = ids(&started["race"]["tasks"]);
    assert_eq!(tasks.len(), 2, "the two that started are the race");
    let failed = started["failed"].as_array().unwrap();
    assert_eq!(failed.len(), 1);
    assert_eq!(
        (failed[0]["agentId"].as_str(), failed[0]["agentName"].as_str()),
        (Some("broken"), Some("Broken agent"))
    );
    assert!(failed[0]["message"].as_str().unwrap().contains("Broken agent did not start"), "{failed:?}");
    assert_eq!((track.copies().len(), track.branches().len()), (2, 2), "the one that failed left no copy behind");
    let race = track.get(started["race"]["id"].as_str().unwrap()).await;
    assert_eq!(race["agentIds"], json!(["red", "broken", "green"]), "the race remembers who was asked");
    assert_eq!(race["entrants"].as_array().unwrap().len(), 2);

    // With one agent left there is nothing to compare: its task is kept, as an ordinary one.
    let alone = track.start(&["broken", "blue"], ASK).await;
    assert!(alone["race"].is_null());
    assert_eq!(alone["failed"].as_array().unwrap().len(), 1);
    let kept = alone["tasks"].as_array().unwrap();
    assert_eq!((kept.len(), kept[0]["agentId"].as_str(), kept[0]["race"].is_null()), (1, Some("blue"), true));
    assert!(track.manager.task(kept[0]["id"].as_str().unwrap()).unwrap().race.is_none());
    assert_eq!(track.manager.list().unwrap().len(), 3);
    track.manager.stop_all().await;
}

#[tokio::test]
async fn picking_a_result_removes_every_other_entrant() {
    let track = Track::new("pick");
    let started = track.start(&["red", "green", "blue"], EDIT).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    // Red and green finish; blue is still waiting for an answer when the user picks.
    track.answer(&tasks[0], "allow-once").await;
    track.answer(&tasks[1], "allow-once").await;
    track.until_state(&tasks[2], TaskState::WaitingPermission).await;
    assert_eq!((track.copies().len(), track.branches().len(), track.agents_running()), (3, 3, 3));
    let losers: Vec<(String, String)> = tasks[1..]
        .iter()
        .map(|id| track.manager.task(id).unwrap().row)
        .map(|row| (row.cwd, row.branch.unwrap()))
        .collect();
    let winner = track.manager.task(&tasks[0]).unwrap().row;

    // What is not an entrant cannot be picked.
    let other = track.manager.create(&track.project_id, "grey", ASK).await.unwrap();
    let error = refusal(track.ask("race.pick", json!({ "raceId": race_id, "taskId": other.row.id })).await);
    assert!(error.contains("That task is not part of this race"), "{error}");

    let mut windows = track.manager.subscribe();
    let race = track.ask("race.pick", json!({ "raceId": race_id, "taskId": tasks[0] })).await.unwrap();
    assert_eq!(race["picked"], tasks[0].as_str());
    assert!(race["decidedAt"].as_u64().is_some() && race["discarded"] == false);
    let left: Vec<&str> =
        race["entrants"].as_array().unwrap().iter().map(|one| one["taskId"].as_str().unwrap()).collect();
    assert_eq!(left, [tasks[0].as_str()], "only the picked one is still there");

    // The others are archived, their copies and branches are gone, their agents are stopped.
    for (id, (cwd, branch)) in tasks[1..].iter().zip(&losers) {
        assert!(track.manager.task(id).is_err(), "a loser is off the lists");
        assert!(!Path::new(cwd).exists(), "its working copy is removed: {cwd}");
        assert!(!track.branches().contains(branch), "its branch is removed: {branch}");
    }
    assert!(
        git(&track.repo, &["for-each-ref", "refs/ae/checkpoints"])
            .lines()
            .all(|line| !tasks[1..].iter().any(|id| line.contains(id.as_str()))),
        "their checkpoints are gone"
    );
    // The picked one and the task that never raced.
    track.until_running(2).await;
    assert_eq!(track.copies().len(), 2);

    // The picked one stays as an ordinary task, with its change and its conversation.
    let kept = track.manager.task(&tasks[0]).unwrap();
    assert!(kept.race.is_none(), "it is no entrant any more");
    assert_eq!((kept.state, kept.row.cwd.as_str()), (TaskState::Idle, winner.cwd.as_str()));
    assert!(std::fs::read_to_string(Path::new(&winner.cwd).join(DEMO)).unwrap().contains("limits.login"));
    assert!(track.branches().contains(winner.branch.as_ref().unwrap()));
    track.manager.prompt(&tasks[0], ASK.into()).await.unwrap();
    track.until_state(&tasks[0], TaskState::Idle).await;

    // Every window learns that the race is decided and which tasks left.
    let (mut decided, mut archived) = (false, 0);
    while let Ok(message) = windows.try_recv() {
        decided |= message["event"] == "race.changed"
            && message["data"]["decided"] == true
            && message["data"]["picked"] == tasks[0].as_str();
        archived += usize::from(message["event"] == "task.archived");
    }
    assert!(decided && archived == 2, "decided: {decided}, archived: {archived}");

    // Agents shows who won: red ran in one race and won it; green and blue ran in it and lost.
    let summary = track.manager.usage_summary(0, 0).unwrap();
    let races = |id: &str| {
        let agent = summary["agents"].as_array().unwrap().iter().find(|agent| agent["id"] == id).unwrap();
        (agent["racesRun"].as_u64(), agent["racesWon"].as_u64())
    };
    assert_eq!(
        (races("red"), races("green"), races("blue")),
        ((Some(1), Some(1)), (Some(1), Some(0)), (Some(1), Some(0)))
    );
    assert_eq!(races("grey"), (Some(0), Some(0)), "an agent that never raced ran in none");

    // A decided race stays decided.
    let again = refusal(track.ask("race.pick", json!({ "raceId": race_id, "taskId": tasks[0] })).await);
    assert!(again.contains("This race is already decided"), "{again}");
    let discard = refusal(track.ask("race.discard", json!({ "raceId": race_id })).await);
    assert!(discard.contains("This race is already decided"), "{discard}");
    assert!(track.manager.task(&tasks[0]).is_ok(), "the picked task is not touched by the refused discard");
    // It is still found from its task, and says what was picked.
    assert_eq!(track.ask("race.get", json!({ "taskId": tasks[0] })).await.unwrap()["picked"], tasks[0].as_str());
    track.manager.stop_all().await;
}

#[tokio::test]
async fn discarding_a_race_leaves_nothing_behind() {
    let track = Track::new("discard");
    let started = track.start(&["red", "green"], EDIT).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    track.answer(&tasks[0], "allow-once").await;
    track.until_state(&tasks[1], TaskState::WaitingPermission).await;
    assert_eq!((track.copies().len(), track.branches().len(), track.agents_running()), (2, 2, 2));

    let race = track.ask("race.discard", json!({ "raceId": race_id })).await.unwrap();
    assert_eq!(
        (race["discarded"].as_bool(), race["picked"].is_null(), race["over"].as_bool()),
        (Some(true), true, Some(true))
    );
    assert_eq!(race["entrants"], json!([]));
    assert!(track.manager.list().unwrap().is_empty(), "every entrant is archived");
    // Both ran in a race and neither won it.
    let summary = track.manager.usage_summary(0, 0).unwrap();
    for agent in summary["agents"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|agent| ["red", "green"].contains(&agent["id"].as_str().unwrap()))
    {
        assert_eq!((agent["racesRun"].as_u64(), agent["racesWon"].as_u64()), (Some(1), Some(0)), "{}", agent["id"]);
    }
    assert_eq!((track.copies().len(), track.branches().len()), (0, 0), "no copy and no branch is left");
    assert_eq!(git(&track.repo, &["for-each-ref", "refs/ae/checkpoints"]), "", "nor a checkpoint");
    track.until_running(0).await;
    // The project itself is as it was.
    assert_eq!(git(&track.repo, &["status", "--porcelain"]), "");
    assert_eq!(git(&track.repo, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");

    // With its tasks archived the project can be removed, and the race's record goes with it.
    let key = format!("project.{}.race.{}", track.project_id, race_id.split_once(':').unwrap().1);
    assert!(track.sandbox.store().setting(&key).unwrap().is_some(), "the record is kept with the project");
    track.manager.remove_project(&track.project_id).unwrap();
    assert!(track.sandbox.store().setting(&key).unwrap().is_none());
}

#[tokio::test]
async fn a_race_is_run_again_with_the_same_text_and_agents() {
    let track = Track::new("again");
    let first = track.start(&["red", "green"], ASK).await;
    let first_id = first["race"]["id"].as_str().unwrap().to_string();
    let first_tasks = ids(&first["race"]["tasks"]);
    for id in &first_tasks {
        track.until_state(id, TaskState::Idle).await;
    }

    let second = track.ask("race.again", json!({ "raceId": first_id })).await.unwrap();
    let second_id = second["race"]["id"].as_str().unwrap().to_string();
    let second_tasks = ids(&second["race"]["tasks"]);
    assert_ne!(second_id, first_id);
    assert!(second_tasks.iter().all(|id| !first_tasks.contains(id)), "a new race has tasks of its own");
    let agents: Vec<&str> =
        second["tasks"].as_array().unwrap().iter().map(|task| task["agentId"].as_str().unwrap()).collect();
    assert_eq!(agents, ["red", "green"]);
    assert_eq!(track.get(&second_id).await["text"], ASK);
    // The first race is as it was: its entrants are still there to pick from.
    assert_eq!(track.get(&first_id).await["entrants"].as_array().unwrap().len(), 2);
    assert_eq!(track.manager.task(&first_tasks[0]).unwrap().race.unwrap().id, first_id);
    assert_eq!(track.manager.list().unwrap().len(), 4);

    // A race that was thrown away can be run again too.
    track.ask("race.discard", json!({ "raceId": first_id })).await.unwrap();
    let third = track.ask("race.again", json!({ "raceId": first_id })).await.unwrap();
    assert_eq!(ids(&third["race"]["tasks"]).len(), 2);
    track.manager.stop_all().await;
}

#[tokio::test]
async fn one_entrant_reviews_the_change_of_another() {
    let track = Track::new("review");
    let started = track.start(&["red", "green", "blue"], EDIT).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    track.answer(&tasks[0], "allow-once").await;
    track.answer(&tasks[2], "reject-once").await;
    let review =
        |of: &str, by: &str| track.ask("race.review", json!({ "raceId": race_id, "taskId": of, "reviewerTaskId": by }));

    // What cannot be: a review of itself, by an agent that is busy, of a result that changed nothing.
    assert!(refusal(review(&tasks[0], &tasks[0]).await).contains("An agent cannot review its own result"));
    let busy = refusal(review(&tasks[0], &tasks[1]).await);
    assert!(busy.contains("Green agent is still working. Wait for it or stop its turn"), "{busy}");
    let nothing = refusal(review(&tasks[2], &tasks[0]).await);
    assert!(nothing.contains("There is nothing to review: this result changes no file"), "{nothing}");
    track.answer(&tasks[1], "allow-once").await;

    let before = track.get(&race_id).await;
    let red_events = track.manager.history(&tasks[0]).unwrap().len();
    review(&tasks[0], &tasks[1]).await.unwrap();
    track.until_state(&tasks[1], TaskState::Idle).await;

    // The reviewer got a message of its own with the task and the change as text.
    let history = track.manager.history(&tasks[1]).unwrap();
    let asked = history.iter().rev().find(|event| is(event, "user_message")).unwrap()["text"].as_str().unwrap();
    assert!(asked.starts_with("Another agent, Red agent, worked on the same task as you"), "{asked}");
    assert!(asked.contains(&format!("The task was:\n\n{EDIT}\n")), "{asked}");
    assert!(asked.contains(&format!("--- {DEMO} (modified, +1 -1)\n@@ line 3 @@\n")), "{asked}");
    assert!(asked.contains("\n-  limit: 5,\n+  limit: limits.login,\n"), "{asked}");
    assert!(asked.contains("\n   windowMs: 60 * 1000,\n"), "the lines around the change are there too: {asked}");
    let marks: Vec<&Value> = history.iter().filter(|event| is(event, "race_review")).collect();
    assert_eq!(marks.len(), 1);
    assert_eq!((marks[0]["of"].as_str(), marks[0]["ofName"].as_str()), (Some(tasks[0].as_str()), Some("Red agent")));
    // It answered, and changed nothing: the practice agent says so itself.
    assert!(answer_text(&history).ends_with("Nothing was changed."));

    // Nothing else changed: the reviewed entrant heard nothing, and the race reads as before.
    assert_eq!(track.manager.history(&tasks[0]).unwrap().len(), red_events);
    let after = track.get(&race_id).await;
    for id in &tasks {
        let (was, is_now) = (entrant(&before, id), entrant(&after, id));
        for field in ["said", "ms", "endedAt", "added", "removed", "files", "state"] {
            assert_eq!(was[field], is_now[field], "{field} of {id}");
        }
    }
    assert_eq!(
        entrant(&after, &tasks[1])["said"],
        "Done. The limit now comes from config instead of a fixed 5. One file changed.",
        "the reviewer's card still says what it did itself"
    );
    assert_eq!(after["finishedAt"], before["finishedAt"]);
    assert!(after["picked"].is_null());
    track.manager.stop_all().await;
}

#[tokio::test]
async fn an_entrant_archived_or_cleaned_up_by_hand_does_not_break_the_race() {
    let track = Track::new("byhand");
    let started = track.start(&["red", "green", "blue", "grey"], EDIT).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    assert_eq!(tasks.len(), 4, "four agents is the most a race takes");
    for id in &tasks {
        track.answer(id, "allow-once").await;
    }
    let archived = track.manager.task(&tasks[1]).unwrap().row;

    // Green is archived by hand: its copy stays, as for any archived task. Blue is cleaned up by hand.
    track.ask("tasks.archive", json!({ "taskId": tasks[1] })).await.unwrap();
    track.ask("tasks.cleanUp", json!({ "taskId": tasks[2] })).await.unwrap();
    assert!(Path::new(&archived.cwd).exists());

    let race = track.get(&race_id).await;
    let left: Vec<&str> =
        race["entrants"].as_array().unwrap().iter().map(|one| one["taskId"].as_str().unwrap()).collect();
    assert_eq!(left, [tasks[0].as_str(), tasks[3].as_str()], "the two that are still there");
    assert_eq!(race["tasks"], json!(tasks), "the race remembers everyone it started with");
    assert_eq!(race["over"], true);
    assert_eq!(track.manager.task(&tasks[0]).unwrap().race.unwrap().tasks, tasks);

    // A result that is gone cannot be picked or reviewed.
    let gone = refusal(track.ask("race.pick", json!({ "raceId": race_id, "taskId": tasks[1] })).await);
    assert!(gone.contains("That result is gone: its task was archived"), "{gone}");
    let review = track.ask("race.review", json!({ "raceId": race_id, "taskId": tasks[1], "reviewerTaskId": tasks[0] }));
    assert!(refusal(review.await).contains("That result is gone"));

    // Picking one of the rest ends the race, and takes the archived entrant's leftovers with it.
    track.ask("race.pick", json!({ "raceId": race_id, "taskId": tasks[3] })).await.unwrap();
    assert!(!Path::new(&archived.cwd).exists(), "the copy of the entrant archived by hand is removed too");
    assert_eq!((track.copies().len(), track.branches().len()), (1, 1), "only the picked one is left");
    assert_eq!(track.manager.list().unwrap().len(), 1);
    track.until_running(1).await;
    track.manager.stop_all().await;
}

#[tokio::test]
async fn a_program_in_a_terminal_races_like_any_agent_and_goes_with_its_copy_when_it_loses() {
    let track = Track::new("terminal");
    let started = track.start(&["red", "term"], ASK).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    assert_eq!((tasks.len(), started["failed"].clone()), (2, json!([])));
    for id in &tasks {
        track.until_state(id, TaskState::Idle).await;
    }

    // The program is in a terminal of its own task, in its own copy, and was typed the same text.
    let terminal = track.state.terminals.find(&tasks[1], ae_core::terminals::AGENT).expect("it has a terminal");
    let (kept, _) = track.state.terminals.scrollback(terminal.term_id).unwrap();
    let shown = ae_core::terminals::strip_codes(&String::from_utf8_lossy(&kept));
    assert!(shown.contains(&format!("You said: {ASK}")), "{shown}");
    assert!(track.state.terminals.find(&tasks[0], ae_core::terminals::AGENT).is_none());
    let copies: Vec<String> = tasks.iter().map(|id| track.manager.task(id).unwrap().row.cwd).collect();
    assert_ne!(copies[0], copies[1]);
    let race = track.get(&race_id).await;
    assert_eq!(race["over"], true, "a turn that ended by its quiet is an end like any other");
    assert_eq!((track.copies().len(), track.agents_running()), (2, 2));

    // The other result is picked: the program is stopped, its terminal closed, its copy and branch removed.
    track.ask("race.pick", json!({ "raceId": race_id, "taskId": tasks[0] })).await.unwrap();
    assert!(track.manager.task(&tasks[1]).is_err(), "the loser is off the lists");
    assert!(track.state.terminals.find(&tasks[1], ae_core::terminals::AGENT).is_none());
    assert!(!Path::new(&copies[1]).exists(), "its working copy is removed");
    assert_eq!((track.copies().len(), track.branches().len()), (1, 1));
    track.until_running(1).await;
    track.manager.stop_all().await;
}

// ----- a race while the computer is too busy -----

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn over_the_limit_a_race_starts_with_one_entrant_and_the_others_join_when_the_load_falls() {
    use ae_core::load::measure::Measured;
    use std::sync::atomic::{AtomicU64, Ordering};

    let track = Track::new("load");
    let manager = &track.manager;
    // The load is what the test says, looked at "every second" of the test's own clock.
    let busy = Arc::new(AtomicU64::new(95));
    let said = busy.clone();
    manager.load_measured_by(Arc::new(move |_| {
        Some(Measured { busy: said.load(Ordering::SeqCst) as f64 / 100.0, ..Default::default() })
    }));
    manager.load_looked_at_every(1000);
    manager.set_cpu_limit(Some(70)).unwrap();
    for second in 0..8 {
        manager.load_round_at(second * 1000).await;
    }
    assert_eq!(manager.load_state()["holdingNew"], true);

    // The user starts a race of three. One entrant starts, because the user started it, and says
    // what the load is; the other two wait.
    let started = track.start(&["red", "green", "blue"], ASK).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let first = ids(&started["race"]["tasks"]);
    assert_eq!(first.len(), 1);
    assert_eq!(started["tasks"][0]["agentId"], "red");
    assert_eq!(
        started["waiting"],
        json!([{ "agentId": "green", "agentName": "Green agent" }, { "agentId": "blue", "agentName": "Blue agent" }])
    );
    assert_eq!(started["failed"], json!([]));
    assert_eq!(manager.list().unwrap().len(), 1);
    let warned = manager.history(&first[0]).unwrap().into_iter().find(|event| event["load"]["step"] == "warned");
    assert!(
        warned.is_some_and(|event| event["text"]
            .as_str()
            .unwrap()
            .starts_with("The processor is above your limit of 70%"))
    );
    assert_eq!(manager.load_state()["waiting"], json!(["a race: Green agent, Blue agent"]));
    // The race is one already, and it is not over while entrants are still to start.
    track.until_state(&first[0], TaskState::Idle).await;
    let race = track.get(&race_id).await;
    assert_eq!((race["entrants"].as_array().unwrap().len(), race["over"].as_bool()), (1, Some(false)));
    assert_eq!(race["waiting"], started["waiting"]);
    assert_eq!(race["agentIds"], json!(["red", "green", "blue"]));

    // The load falls. When nothing is held back any more, the two that waited start, in their order.
    busy.store(30, Ordering::SeqCst);
    for second in 8..40 {
        manager.load_round_at(second * 1000).await;
    }
    assert_eq!(manager.load_state()["holdingNew"], false);
    for _ in 0..2000 {
        if manager.list().unwrap().len() == 3 && track.get(&race_id).await["waiting"] == json!([]) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let race = track.get(&race_id).await;
    assert_eq!(race["waiting"], json!([]));
    let names: Vec<&str> =
        race["entrants"].as_array().unwrap().iter().map(|one| one["agentName"].as_str().unwrap()).collect();
    assert_eq!(names, ["Red agent", "Green agent", "Blue agent"]);
    let tasks = ids(&race["tasks"]);
    for task in manager.list().unwrap() {
        assert_eq!(task.race.as_ref().map(|race| race.tasks.clone()), Some(tasks.clone()), "each knows its race");
        assert_eq!(manager.history(&task.row.id).unwrap()[1]["text"], ASK, "the same first message");
    }
    assert_eq!((track.copies().len(), track.branches().len()), (3, 3));
    // Started once: more looks start nobody else.
    for second in 40..45 {
        manager.load_round_at(second * 1000).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(manager.list().unwrap().len(), 3);

    // Under the limit a race starts whole, as ever.
    let whole = track.start(&["red", "green"], ASK).await;
    assert_eq!((ids(&whole["race"]["tasks"]).len(), whole["waiting"].clone()), (2, json!([])));
    manager.stop_all().await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_race_that_is_decided_while_entrants_wait_gets_no_more_of_them() {
    use ae_core::load::measure::Measured;
    use std::sync::atomic::{AtomicU64, Ordering};

    let track = Track::new("load-decided");
    let manager = &track.manager;
    let busy = Arc::new(AtomicU64::new(95));
    let said = busy.clone();
    manager.load_measured_by(Arc::new(move |_| {
        Some(Measured { busy: said.load(Ordering::SeqCst) as f64 / 100.0, ..Default::default() })
    }));
    manager.load_looked_at_every(1000);
    manager.set_cpu_limit(Some(70)).unwrap();
    for second in 0..8 {
        manager.load_round_at(second * 1000).await;
    }
    let started = track.start(&["red", "green"], ASK).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let first = ids(&started["race"]["tasks"]);
    track.until_state(&first[0], TaskState::Idle).await;
    // The user takes the one result there is, without waiting for the other agent.
    track.ask("race.pick", json!({ "raceId": race_id, "taskId": first[0] })).await.unwrap();
    assert_eq!(track.get(&race_id).await["waiting"], json!([]), "a decided race waits for nobody");

    busy.store(30, Ordering::SeqCst);
    for second in 8..45 {
        manager.load_round_at(second * 1000).await;
    }
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(manager.list().unwrap().len(), 1, "nobody joined a race that is over");
    manager.stop_all().await;
}

/// Waits until a race says what the agent asked to pick the best result answered.
async fn until_judged(track: &Track, race_id: &str) -> Value {
    for _ in 0..400 {
        let race = track.get(race_id).await;
        if race["judge"]["state"] == "answered" {
            return race;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the agent never answered: {:#}", track.get(race_id).await["judge"]);
}

#[tokio::test]
async fn a_result_is_set_aside_and_brought_back_an_agent_picks_the_best_and_parts_are_taken_into_the_kept_one() {
    let track = Track::new("mix");
    let started = track.start(&["red", "green", "blue"], EDIT).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    let (red, green, blue) = (&tasks[0], &tasks[1], &tasks[2]);
    track.answer(red, "allow-once").await;
    track.answer(green, "allow-once").await;
    track.answer(blue, "reject-once").await;
    let cwd = |id: &str| PathBuf::from(track.manager.task(id).unwrap().row.cwd);
    // Green does more than red: a line at the top of the file, one more file, and a new dependency.
    let demo = std::fs::read_to_string(cwd(green).join(DEMO)).unwrap();
    std::fs::write(cwd(green).join(DEMO), format!("// Login limits.\n{demo}")).unwrap();
    std::fs::write(cwd(green).join("src/limits.ts"), "export const limits = { login: 5 };\n").unwrap();
    std::fs::write(cwd(green).join("package.json"), r#"{"dependencies":{"express-rate-limit":"7"}}"#).unwrap();

    // Every result's file laid along the base: the line all three have, the one two changed, the one green put in.
    let file = track.ask("race.file", json!({ "raceId": race_id, "path": DEMO })).await.unwrap();
    assert_eq!(file["binary"], false);
    let names: Vec<&str> =
        file["entrants"].as_array().unwrap().iter().map(|one| one["agentName"].as_str().unwrap()).collect();
    assert_eq!(names, ["Red agent", "Green agent", "Blue agent"]);
    assert_eq!(file["entrants"][2]["same"], true, "blue did not touch it");
    assert_eq!((file["entrants"][1]["added"].as_u64(), file["entrants"][1]["removed"].as_u64()), (Some(2), Some(1)));
    let rows = file["rows"].as_array().unwrap();
    assert_eq!(rows[0]["cells"][1], json!({ "kind": "added", "no": 1, "text": "// Login limits." }));
    assert_eq!(rows[0]["cells"][0]["kind"], "none");
    let old = rows.iter().find(|row| row["text"] == "  limit: 5,").expect("the base's line");
    assert_eq!(
        old["cells"].as_array().unwrap().iter().map(|cell| cell["kind"].as_str().unwrap()).collect::<Vec<_>>(),
        ["removed", "removed", "same"]
    );
    // What green adds is read from its package.json.
    let race = track.get(&race_id).await;
    assert_eq!(
        entrant(&race, green)["dependencies"]["added"],
        json!([{ "name": "express-rate-limit", "file": "package.json" }])
    );
    assert_eq!(entrant(&race, red)["dependencies"]["added"], json!([]));
    assert!(entrant(&race, red)["tests"].is_null(), "no test was run");

    // Blue is set aside: it is left out of the comparison and keeps its copy. It comes back.
    let aside = track.ask("race.archive", json!({ "raceId": race_id, "taskId": blue })).await.unwrap();
    assert_eq!(entrant(&aside, blue)["archived"], true);
    let file = track.ask("race.file", json!({ "raceId": race_id, "path": DEMO })).await.unwrap();
    assert_eq!(file["entrants"].as_array().unwrap().len(), 2);
    assert!(cwd(blue).is_dir());
    let back = track.ask("race.bringBack", json!({ "raceId": race_id, "taskId": blue })).await.unwrap();
    assert_eq!(entrant(&back, blue)["archived"], false);
    track.ask("race.archive", json!({ "raceId": race_id, "taskId": blue })).await.unwrap();

    // Blue picks the best of the two left. It gets both changes as text, and its answer is read back.
    track.ask("race.judge", json!({ "raceId": race_id, "judgeTaskId": blue })).await.unwrap();
    let asked = track.manager.history(blue).unwrap();
    let message =
        asked.iter().rev().find(|event| is(event, "user_message")).unwrap()["text"].as_str().unwrap().to_string();
    assert!(message.contains("### Result 1: Red agent") && message.contains("### Result 2: Green agent"), "{message}");
    assert!(!message.contains("Blue agent"), "the one set aside is not shown");
    assert!(message.contains("+// Login limits."));
    let race = until_judged(&track, &race_id).await;
    let judge = &race["judge"];
    assert_eq!((judge["taskId"].as_str(), judge["agentName"].as_str()), (Some(blue.as_str()), Some("Blue agent")));
    assert_eq!(judge["among"], json!([red, green]));
    assert_eq!(judge["pick"], json!(red));
    assert_eq!(
        judge["reasons"].as_array().unwrap().iter().map(|one| one["kind"].as_str().unwrap()).collect::<Vec<_>>(),
        ["for", "doubt"]
    );
    // Picking is not blue's own work: its time and what it said are still those of its own result.
    assert_eq!(entrant(&race, blue)["said"], "I left the file as it was, because the edit was not allowed.");
    track.ask("race.judgeDismiss", json!({ "raceId": race_id })).await.unwrap();
    assert_eq!(track.get(&race_id).await["judge"]["dismissed"], true);

    // Red's file against green's: one part differs, the line green put at the top.
    let versus =
        track.ask("race.versus", json!({ "raceId": race_id, "path": DEMO, "a": red, "b": green })).await.unwrap();
    let parts: Vec<&Value> =
        versus["pieces"].as_array().unwrap().iter().filter(|piece| piece["kind"] == "part").collect();
    assert_eq!(parts.len(), 1);
    assert_eq!(parts[0]["versions"], json!([{ "by": [green], "at": [1], "lines": ["// Login limits."] }]));
    assert_eq!(parts[0]["a"]["lines"], json!([]));
    assert_eq!(versus["others"][0]["agentName"], "Green agent");
    let fingerprint = versus["fingerprint"].as_str().unwrap().to_string();
    // Parts numbered on files that changed since are refused, and nothing is written.
    let stale = json!({ "raceId": race_id, "taskId": red, "taken": [{ "path": DEMO, "from": green, "parts": [0], "fingerprint": "0" }] });
    assert!(refusal(track.ask("race.take", stale).await).contains("changed since its parts were shown"));
    let outside = json!({ "raceId": race_id, "taskId": red, "taken": [{ "path": "../x", "from": green }] });
    assert!(refusal(track.ask("race.take", outside).await).contains("is not a path inside the project"));
    assert!(track.get(&race_id).await["picked"].is_null(), "the race is still open");

    // Red's result is taken with green's part and green's new file, to be finished by hand.
    let taken = json!({
        "raceId": race_id, "taskId": red, "byHand": true,
        "taken": [
            { "path": DEMO, "from": green, "parts": [0], "fingerprint": fingerprint },
            { "path": "src/limits.ts", "from": green },
        ],
    });
    let decided = track.ask("race.take", taken).await.unwrap();
    assert_eq!(decided["picked"], json!(red));
    let mixed = std::fs::read_to_string(cwd(red).join(DEMO)).unwrap();
    assert!(mixed.starts_with("// Login limits.\n") && mixed.contains("limits.login"), "{mixed}");
    assert_eq!(
        std::fs::read_to_string(cwd(red).join("src/limits.ts")).unwrap(),
        "export const limits = { login: 5 };\n"
    );
    assert!(!cwd(red).join("package.json").exists(), "what was not taken stays out");
    // Nobody works on it now; the others are gone, the one set aside too.
    let kept = track.manager.task(red).unwrap();
    assert_eq!(kept.row.agent_id, "hand");
    assert!(kept.race.is_none());
    let said = track.manager.history(red).unwrap();
    assert!(said.iter().any(|event| {
        event["text"].as_str().is_some_and(|text| text.starts_with("Taken into this result from the others: "))
    }));
    assert!(said.iter().any(|event| event["text"].as_str().is_some_and(|text| text.contains("to finish it by hand"))));
    assert!(track.manager.task(green).is_err() && track.manager.task(blue).is_err());
    assert_eq!(track.copies().len(), 1);
    track.manager.stop_all().await;
}

#[tokio::test]
async fn parts_of_one_file_are_taken_from_two_results_and_of_two_that_differ_only_one() {
    let track = Track::new("mix-three");
    let started = track.start(&["red", "green", "blue"], ASK).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    let (red, green, blue) = (&tasks[0], &tasks[1], &tasks[2]);
    for id in &tasks {
        track.until_state(id, TaskState::Idle).await;
    }
    let cwd = |id: &str| PathBuf::from(track.manager.task(id).unwrap().row.cwd);
    const FILE: &str = "src/limits.ts";
    let base = "export const limits = {\n  login: 5,\n  signup: 3,\n  reset: 2,\n};\n\nexport const windows = {\n  login: 60,\n  signup: 600,\n  reset: 3600,\n};\n";
    // Each changes the file in its own place; blue also changes the line red changed, its own way.
    let red_text = base.replace("login: 5,", "login: 10,");
    let green_text = base.replace("login: 60,", "login: 30,");
    let blue_text = base.replace("login: 5,", "login: 8,").replace("reset: 3600,", "reset: 900,");
    std::fs::write(cwd(red).join(FILE), &red_text).unwrap();
    std::fs::write(cwd(green).join(FILE), &green_text).unwrap();
    std::fs::write(cwd(blue).join(FILE), &blue_text).unwrap();

    // Red's file against both: the line red changed differs in each of them, the other two
    // places in one of them only.
    let ask = json!({ "raceId": race_id, "path": FILE, "a": red, "others": [green, blue] });
    let versus = track.ask("race.versus", ask.clone()).await.unwrap();
    assert_eq!(versus["binary"], false);
    let names: Vec<&str> =
        versus["others"].as_array().unwrap().iter().map(|one| one["agentName"].as_str().unwrap()).collect();
    assert_eq!(names, ["Green agent", "Blue agent"]);
    let parts: Vec<&Value> =
        versus["pieces"].as_array().unwrap().iter().filter(|piece| piece["kind"] == "part").collect();
    assert_eq!(parts.len(), 3);
    assert_eq!(parts[0]["a"]["lines"], json!(["  login: 10,"]));
    assert_eq!(
        parts[0]["versions"],
        json!([
            { "by": [green], "at": [2], "lines": ["  login: 5,"] },
            { "by": [blue], "at": [2], "lines": ["  login: 8,"] },
        ])
    );
    assert_eq!(parts[1]["versions"], json!([{ "by": [green], "at": [8], "lines": ["  login: 30,"] }]));
    assert_eq!(parts[2]["versions"], json!([{ "by": [blue], "at": [10], "lines": ["  reset: 900,"] }]));
    let fingerprint = versus["fingerprint"].as_str().unwrap().to_string();
    let take = |taken: Value| json!({ "raceId": race_id, "taskId": red, "taken": taken });
    let from = |task_id: &str, parts: &[usize], fingerprint: &str| json!({ "path": FILE, "from": task_id, "parts": parts, "against": [green, blue], "fingerprint": fingerprint });

    // Of two that differ in one place only one can be taken, and nothing is written.
    let both = take(json!([from(green, &[0], &fingerprint), from(blue, &[0, 2], &fingerprint)]));
    let refused = refusal(track.ask("race.take", both).await);
    assert!(refused.contains("Part 1 of src/limits.ts is taken from two results"), "{refused}");
    // A file that changed after its parts were shown is refused, and nothing is written.
    std::fs::write(cwd(blue).join(FILE), blue_text.replace("signup: 600,", "signup: 300,")).unwrap();
    let stale = take(json!([from(green, &[1], &fingerprint), from(blue, &[2], &fingerprint)]));
    assert!(refusal(track.ask("race.take", stale).await).contains("changed since its parts were shown"));
    // Parts picked in two comparisons are refused too.
    let mixed_up = take(json!([
        from(green, &[1], &fingerprint),
        { "path": FILE, "from": blue, "parts": [2], "fingerprint": fingerprint },
    ]));
    assert!(refusal(track.ask("race.take", mixed_up).await).contains("were picked in two comparisons"));
    assert_eq!(std::fs::read_to_string(cwd(red).join(FILE)).unwrap(), red_text);
    assert!(track.get(&race_id).await["picked"].is_null(), "the race is still open");

    // Shown again, green's change in one place and blue's in another go into red's file together.
    std::fs::write(cwd(blue).join(FILE), &blue_text).unwrap();
    let versus = track.ask("race.versus", ask).await.unwrap();
    assert_eq!(versus["fingerprint"], json!(fingerprint), "the same files are the same parts");
    let decided =
        track.ask("race.take", take(json!([from(green, &[1], &fingerprint), from(blue, &[2], &fingerprint)]))).await;
    assert_eq!(decided.unwrap()["picked"], json!(red));
    assert_eq!(
        std::fs::read_to_string(cwd(red).join(FILE)).unwrap(),
        red_text.replace("login: 60,", "login: 30,").replace("reset: 3600,", "reset: 900,")
    );
    let said = track.manager.history(red).unwrap();
    assert!(
        said.iter().any(|event| event["text"].as_str()
            == Some("Taken into this result from the others: src/limits.ts from Green agent, one part, and from Blue agent, one part.")),
        "{said:#?}"
    );
    assert!(track.manager.task(green).is_err() && track.manager.task(blue).is_err());
    track.manager.stop_all().await;
}

#[tokio::test]
async fn one_result_is_removed_for_good_and_the_race_goes_on() {
    let track = Track::new("remove-one");
    let started = track.start(&["red", "green", "blue"], ASK).await;
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let tasks = ids(&started["race"]["tasks"]);
    for id in &tasks {
        track.until_state(id, TaskState::Idle).await;
    }
    let copy = PathBuf::from(track.manager.task(&tasks[2]).unwrap().row.cwd);
    let race = track.ask("race.remove", json!({ "raceId": race_id, "taskId": tasks[2] })).await.unwrap();
    assert_eq!(race["entrants"].as_array().unwrap().len(), 2);
    assert!(race["picked"].is_null() && race["discarded"] == false, "the race goes on");
    assert!(track.manager.task(&tasks[2]).is_err());
    assert!(!copy.exists());
    assert_eq!(track.branches().len(), 2);
    // Only one is left to judge it with the other: one result alone has nothing to be picked from.
    track.ask("race.remove", json!({ "raceId": race_id, "taskId": tasks[1] })).await.unwrap();
    let alone = json!({ "raceId": race_id, "judgeTaskId": tasks[0] });
    assert!(refusal(track.ask("race.judge", alone).await).contains("Only one result is left"));
    track.manager.stop_all().await;
}

#[tokio::test]
async fn a_race_from_a_branch_starts_every_agent_from_it_each_on_a_branch_of_its_own() {
    let track = Track::new("from-branch");
    // Work under way on a branch of its own, which the project's folder has left again.
    git(&track.repo, &["checkout", "-q", "-b", "feat/pages"]);
    std::fs::write(track.repo.join("pages.txt"), "fifty a page\n").unwrap();
    git(&track.repo, &["add", "pages.txt"]);
    git(&track.repo, &["commit", "-q", "-m", "Pages of fifty"]);
    let tip = git(&track.repo, &["rev-parse", "feat/pages"]);
    git(&track.repo, &["checkout", "-q", "main"]);

    // Nothing said: every agent is told to go on with the branch, and that it starts from there apart.
    let from = json!({ "projectId": track.project_id, "agentIds": ["red", "green"], "text": "", "from": { "branch": "feat/pages" } });
    let started = track.ask("race.start", from).await.expect("the race starts");
    let race_id = started["race"]["id"].as_str().unwrap().to_string();
    let listed = started["tasks"].as_array().unwrap().clone();
    assert_eq!(listed.len(), 2);
    for task in &listed {
        assert_eq!(task["title"], "Go on with the branch feat/pages");
        assert_eq!(task["baseBranch"], "feat/pages", "what it changes is measured from the branch it started from");
        assert!(task["branch"].as_str().unwrap().starts_with("task/"), "{}", task["branch"]);
        let cwd = PathBuf::from(task["cwd"].as_str().unwrap());
        assert_eq!(std::fs::read_to_string(cwd.join("pages.txt")).unwrap(), "fifty a page\n");
    }
    assert_ne!(listed[0]["branch"], listed[1]["branch"]);
    // The branch they started from is as it was: nobody works on it.
    assert_eq!(git(&track.repo, &["rev-parse", "feat/pages"]), tip);
    for task in &listed {
        let id = task["id"].as_str().unwrap();
        track.until_state(id, TaskState::Idle).await;
        let said = track.manager.history(id).unwrap()[1]["text"].as_str().unwrap().to_string();
        assert!(said.starts_with("Go on with the branch feat/pages\n\nIts last commit: Pages of fifty"), "{said}");
        assert!(said.ends_with("other agents start from the same place, and one result is kept."), "{said}");
    }
    // What came with the branch is not counted as the entrants' own.
    let race = track.get(&race_id).await;
    for task in &listed {
        assert_eq!(entrant(&race, task["id"].as_str().unwrap())["files"], json!([]));
    }

    // Run again, the race starts from the same branch.
    let again = track.ask("race.again", json!({ "raceId": race_id })).await.unwrap();
    for task in again["tasks"].as_array().unwrap() {
        assert_eq!(task["baseBranch"], "feat/pages");
        assert!(PathBuf::from(task["cwd"].as_str().unwrap()).join("pages.txt").is_file());
    }
    track.manager.stop_all().await;
}
