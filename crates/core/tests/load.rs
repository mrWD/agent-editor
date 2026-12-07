//! The limit on the processor: what the editor does when the computer is too busy.
//!
//! No processor is heated here. A stand-in says what the load is, and a clock
//! of the test's own says what time it is, so half a minute of overload takes
//! a few milliseconds. The tasks are real ones with the practice agent, and
//! their "heavy" commands are real processes that only sleep.

// Where the load cannot be measured there is one test here, and it needs none of the helpers.
#![cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code, unused_imports))]

mod common;

use ae_core::automations::{Then, When};
use ae_core::load::measure::{Measured, Memory, Root, TaskUse};
use ae_core::server::{AppState, dispatch};
use ae_core::tasks::Manager;
use common::*;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// The memory of the computer these tests pretend to run on.
const TOTAL: u64 = 16 << 30;

/// What the stand-in says, and what it was asked about last.
#[derive(Default)]
struct Machine {
    /// Percent of the whole machine that is busy.
    busy: f64,
    /// Percent each task takes.
    tasks: HashMap<String, f64>,
    /// Percent of the computer's memory that is taken, when the test says, and percent each task holds.
    memory: Option<f64>,
    held: HashMap<String, f64>,
    /// Whether the computer runs on its battery, when the test says.
    on_battery: Option<bool>,
    /// What the editor had started for each task at the last look.
    roots: HashMap<String, Vec<Root>>,
}

/// A core whose load is whatever the test says, looked at "every second" on the test's clock:
/// a window of 10 s, 7 s over the limit before a step, 10 s between steps and before letting go.
fn machine(manager: &Arc<Manager>) -> Arc<Mutex<Machine>> {
    let machine = Arc::new(Mutex::new(Machine::default()));
    let said = machine.clone();
    manager.load_measured_by(Arc::new(move |roots| {
        let mut machine = said.lock().unwrap();
        machine.roots = roots.clone();
        let tasks = machine
            .tasks
            .iter()
            .map(|(task_id, share)| {
                // What a task runs beside its agent is what took the time.
                let commands: Vec<u32> =
                    roots.get(task_id).into_iter().flatten().filter(|root| !root.agent).map(|root| root.pid).collect();
                let used = TaskUse {
                    share: share / 100.0,
                    parts: vec![("its commands".into(), share / 100.0)],
                    hot: commands.clone(),
                    all: commands,
                    // What it holds in memory, when the test says.
                    memory: machine.held.get(task_id).map_or(0, |share| (share / 100.0 * TOTAL as f64) as u64),
                    ..Default::default()
                };
                (task_id.clone(), used)
            })
            .collect();
        let memory = machine.memory.map(|used| Memory { used: (used / 100.0 * TOTAL as f64) as u64, total: TOTAL });
        Some(Measured { busy: machine.busy / 100.0, tasks, memory, docker: None, on_battery: machine.on_battery })
    }));
    manager.load_looked_at_every(1000);
    machine
}

/// Looks at the load once a second of the test's clock, from `from` up to but not including `to`.
async fn seconds(manager: &Arc<Manager>, from: u64, to: u64) {
    for second in from..to {
        manager.load_round_at(second * 1000).await;
    }
}

/// The lines the editor wrote into a task's conversation about the load: (step, text).
fn said(manager: &Manager, task_id: &str) -> Vec<(String, String)> {
    manager
        .history(task_id)
        .unwrap()
        .iter()
        .filter(|event| is(event, "tracker") && event.get("load").is_some())
        .map(|event| (event["load"]["step"].as_str().unwrap().to_string(), event["text"].as_str().unwrap().to_string()))
        .collect()
}

fn steps(manager: &Manager, task_id: &str) -> Vec<String> {
    said(manager, task_id).into_iter().map(|(step, _)| step).collect()
}

/// A task of the practice agent whose first turn is over.
async fn idle_task(manager: &Arc<Manager>, project_id: &str, text: &str) -> String {
    let mut events = manager.subscribe();
    let task = manager.create(project_id, "mock", text).await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    task.row.id
}

/// Starts a command of the task that does nothing but sleep, as one of its checks, and returns its process.
async fn sleeper(manager: &Arc<Manager>, machine: &Arc<Mutex<Machine>>, task_id: &str) -> u32 {
    manager.check_add(task_id, "Heavy", "exec sleep 600").unwrap();
    let state = manager.checks_state(task_id).unwrap();
    let check = state["checks"].as_array().unwrap().iter().find(|check| check["title"] == "Heavy").unwrap();
    manager.checks_run(task_id, check["id"].as_str()).unwrap();
    // The next look lists it among what the task runs.
    manager.load_round_at(0).await;
    let machine = machine.lock().unwrap();
    machine.roots[task_id].iter().find(|root| !root.agent).expect("the check runs as a process").pid
}

async fn set(state: &AppState, change: Value) -> Value {
    dispatch(state, "settings.set", &change).await.unwrap()
}

fn thought(events: &[Value]) -> String {
    events
        .iter()
        .filter(|e| e["update"]["sessionUpdate"] == "agent_thought_chunk")
        .filter_map(|e| e["update"]["content"]["text"].as_str())
        .collect()
}

#[tokio::test]
async fn the_limit_is_a_setting_and_only_a_sensible_number_is_taken() {
    let sandbox = Sandbox::new("load-setting");
    let state = AppState::new(sandbox.manager());
    let fresh = dispatch(&state, "settings.get", &json!({})).await.unwrap();
    assert_eq!(fresh["cpuLimit"]["limit"], Value::Null, "no limit until the user sets one");
    assert_eq!(fresh["cpuLimit"]["available"], cfg!(any(target_os = "macos", target_os = "linux")));
    assert_eq!(fresh["cpuLimit"]["canSlow"], cfg!(target_os = "macos"));
    if cfg!(not(any(target_os = "macos", target_os = "linux"))) {
        // A system that cannot be measured says so and takes no limit.
        assert!(fresh["cpuLimit"]["note"].as_str().unwrap().contains("Not available"));
        assert!(dispatch(&state, "settings.set", &json!({ "cpuLimit": 70 })).await.is_err());
        return;
    }

    assert_eq!(set(&state, json!({ "cpuLimit": 70 })).await["cpuLimit"]["limit"], 70);
    assert_eq!(state.manager.cpu_limit(), Some(70));
    for wrong in [json!(5), json!(101), json!("70"), json!(-1), json!(70.5)] {
        let refused = dispatch(&state, "settings.set", &json!({ "cpuLimit": wrong })).await.unwrap_err().to_string();
        assert!(refused.contains("between 10 and 100") || refused.contains("a number of percent"), "{refused}");
    }
    assert_eq!(state.manager.cpu_limit(), Some(70), "a refused number changes nothing");
    assert_eq!(set(&state, json!({ "cpuLimit": null })).await["cpuLimit"]["limit"], Value::Null);
    assert_eq!(dispatch(&state, "load.get", &json!({})).await.unwrap()["limit"], Value::Null);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn over_the_limit_the_heaviest_task_is_asked_once_then_slowed_and_let_go_when_the_load_falls() {
    let sandbox = Sandbox::new("load-ladder");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let heavy = idle_task(manager, &project.id, "What does the limiter do?").await;
    let light = idle_task(manager, &project.id, "And who calls it?").await;
    set(&state, json!({ "cpuLimit": 70 })).await;
    let pid = sleeper(manager, &machine, &heavy).await;
    let mut events = manager.subscribe();

    // A burst: six seconds over the limit, then under again. Nothing is done about it.
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 82.0;
        machine.tasks = HashMap::from([(heavy.clone(), 35.0), (light.clone(), 2.0)]);
    }
    seconds(manager, 1, 7).await;
    machine.lock().unwrap().busy = 40.0;
    seconds(manager, 7, 20).await;
    assert_eq!(steps(manager, &heavy), Vec::<String>::new());
    let shown = manager.load_state();
    assert_eq!(
        (shown["limit"].as_u64(), shown["over"].as_bool(), shown["holdingNew"].as_bool()),
        (Some(70), Some(false), Some(false))
    );

    // Over for good. The average of the window has to climb over the limit first, then seven
    // seconds pass: the agent of the heaviest task is asked, in a turn of its own.
    machine.lock().unwrap().busy = 82.0;
    seconds(manager, 20, 40).await;
    let asked = until(&mut events, &heavy, |e| state_is(e, "idle")).await;
    let told = thought(&asked);
    assert!(told.contains("this computer is over the limit its user set for the processor"), "{told}");
    assert!(told.contains("the limit is 70%") && told.contains("takes 35% of the machine"), "{told}");
    assert!(told.contains("its commands 35%"), "what of the task takes it is said: {told}");
    let lines = said(manager, &heavy);
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(lines[0].0, "told");
    assert!(lines[0].1.starts_with("The editor asked Practice agent to lighten the load"), "{}", lines[0].1);
    assert!(
        lines[0].1.contains("above your limit of 70%") && lines[0].1.contains("took 35% of the machine"),
        "{}",
        lines[0].1
    );
    // It is said as the editor's line, not as something the user wrote.
    assert!(
        !manager
            .history(&heavy)
            .unwrap()
            .iter()
            .any(|e| is(e, "user_message") && e["text"].as_str().unwrap().contains("over the limit"))
    );
    assert_eq!(steps(manager, &light), Vec::<String>::new(), "a task that takes next to nothing is left alone");

    // Still over ten seconds later: the next rung. Where the system can slow a process down and put
    // it back, the task's command is slowed; elsewhere an idle task has no rung left.
    seconds(manager, 40, 70).await;
    let shown = manager.load_state();
    assert_eq!(
        (shown["busy"].as_f64(), shown["over"].as_bool(), shown["holdingNew"].as_bool()),
        (Some(82.0), Some(true), Some(true))
    );
    assert_eq!(shown["tasks"][0], json!({ "taskId": heavy, "title": "What does the limiter do?", "share": 35.0 }));
    assert_eq!(shown["other"], 45.0, "what is not the editor's is one number");
    assert_eq!(shown["asked"], json!([heavy]));
    if cfg!(target_os = "macos") {
        assert_eq!(steps(manager, &heavy), ["told", "slowed"]);
        let line = &said(manager, &heavy)[1].1;
        assert!(
            line.starts_with("Slowed down by the editor: the processor has been above your limit of 70% for"),
            "{line}"
        );
        assert!(line.contains("nothing is stopped and nothing is lost"), "{line}");
        assert_eq!(ae_core::load::slow::is_slow(pid), Some(true), "the command runs in the background class");
        assert_eq!(shown["held"][0]["taskId"], heavy.as_str());
        assert_eq!(
            (shown["held"][0]["slowed"].as_bool(), shown["held"][0]["held"].as_bool()),
            (Some(true), Some(false))
        );
        assert!(
            shown["held"][0]["why"].as_str().unwrap().contains("this task took 35%"),
            "{}",
            shown["held"][0]["why"]
        );
    } else {
        assert_eq!(steps(manager, &heavy), ["told"]);
        assert_eq!(shown["held"], json!([]));
    }
    // An agent is asked once in one overload, however long it lasts.
    assert_eq!(steps(manager, &heavy).iter().filter(|step| *step == "told").count(), 1);
    assert!(shown["stuck"].is_string(), "the editor says that it has nothing more to hold back: {shown}");

    // The load falls under the limit by the margin and stays there: the task is let go, then what waited may start.
    machine.lock().unwrap().busy = 40.0;
    seconds(manager, 70, 110).await;
    let shown = manager.load_state();
    assert_eq!(
        (shown["held"].clone(), shown["holdingNew"].as_bool(), shown["over"].as_bool()),
        (json!([]), Some(false), Some(false))
    );
    if cfg!(target_os = "macos") {
        assert_eq!(steps(manager, &heavy), ["told", "slowed", "released"]);
        let line = &said(manager, &heavy)[2].1;
        assert!(line.starts_with("Let go by the editor: the processor is down to 4"), "{line}");
        assert_eq!(ae_core::load::slow::is_slow(pid), Some(false), "back at full speed");
    }
    state.manager.stop_checks(None);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_held_task_begins_no_new_turn_until_the_load_falls_and_goes_on_from_where_it_was() {
    let sandbox = Sandbox::new("load-hold");
    git_project(&sandbox);
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    // A practice agent slow enough to be caught at work.
    dispatch(
        &state,
        "agents.save",
        &json!({ "name": "Slow", "short": "Sl", "program": mock_agent().to_string_lossy(), "env": [["AE_MOCK_DELAY_MS", "120"]] }),
    )
    .await
    .unwrap();
    let team = idle_task(manager, &project.id, "Take the login limit from config").await;
    let other = idle_task(manager, &project.id, "What does the limiter do?").await;
    set(&state, json!({ "cpuLimit": 70 })).await;
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 90.0;
        machine.tasks = HashMap::from([(team.clone(), 40.0), (other.clone(), 10.0)]);
    }

    // Two tasks at work: a team whose planner has just begun, and another task in the middle of a turn.
    let mut events = manager.subscribe();
    manager.switch_agent(&other, "own-slow").await.unwrap();
    manager.prompt(&other, "And who calls it?".into()).await.unwrap();
    manager.team_start(&team, "own-slow", "mock", None, None).await.unwrap();
    until(&mut events, &team, |e| state_is(e, "running")).await;
    assert_eq!(manager.task(&other).unwrap().state, ae_core::tasks::TaskState::Running);

    // Over the limit for seven seconds. The team writes to its agents itself, so the editor does
    // not ask the agent; an agent alone has nothing to slow down; what is left is the next turn.
    seconds(manager, 0, 8).await;
    assert_eq!(steps(manager, &team), ["held"]);
    let line = &said(manager, &team)[0].1;
    assert!(
        line.starts_with(
            "Held by the editor after this turn: the processor has been above your limit of 70% for 7 s (90% now)"
        ),
        "{line}"
    );
    assert!(line.contains("what this task runs took 40% of the machine"), "{line}");
    assert!(line.contains("The turn that is under way finishes; the next one begins when the load falls."), "{line}");
    let shown = manager.load_state();
    assert_eq!(
        (shown["held"][0]["taskId"].as_str(), shown["held"][0]["held"].as_bool()),
        (Some(team.as_str()), Some(true))
    );
    // The other one is the last task that is working: it is never held, however long this lasts.
    seconds(manager, 8, 40).await;
    assert_eq!(steps(manager, &other), Vec::<String>::new());
    assert!(manager.load_state()["stuck"].as_str().unwrap().contains("the last task that is working"));

    // The planner finishes its turn, and the builder does not begin: the step waits.
    until(&mut events, &team, |e| state_is(e, "idle")).await;
    tokio::time::sleep(Duration::from_millis(600)).await;
    let roles = |manager: &Manager| -> Vec<(String, String)> {
        manager.team(&team).unwrap().steps.iter().map(|step| (step.role.clone(), step.state.clone())).collect()
    };
    assert_eq!(
        roles(manager)[..2],
        [("plan".to_string(), "done".to_string()), ("build".to_string(), "waiting".to_string())]
    );
    assert!(manager.team(&team).unwrap().running, "the team is not stopped, it waits");
    assert_eq!(manager.task(&team).unwrap().state, ae_core::tasks::TaskState::Idle);

    // The load falls: the task is let go, and the team goes on with the step it was at.
    machine.lock().unwrap().busy = 40.0;
    let mut events = manager.subscribe();
    seconds(manager, 40, 70).await;
    assert_eq!(steps(manager, &team), ["held", "released"]);
    let handed = until(&mut events, &team, |e| is(e, "team_note") && e["role"] == "build").await;
    assert!(handed.iter().any(|e| is(e, "team_note")), "the builder was handed the plan");
    assert_eq!(roles(manager)[1], ("build".to_string(), "running".to_string()));
    manager.team_stop(&team).unwrap();
    manager.stop_agent_and_wait(&team).await.unwrap();
    manager.stop_agent_and_wait(&other).await.unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn the_task_on_screen_is_never_held_and_one_the_user_lets_go_stays_let_go() {
    let sandbox = Sandbox::new("load-screen");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let watched = idle_task(manager, &project.id, "What does the limiter do?").await;
    let second = idle_task(manager, &project.id, "And who calls it?").await;
    set(&state, json!({ "cpuLimit": 50 })).await;
    sleeper(manager, &machine, &watched).await;
    let pid = sleeper(manager, &machine, &second).await;
    // A window of the editor shows the heaviest task. It need not be in front.
    let window = manager.window_opened();
    let shows = |task: Option<&str>| json!({ "window": window.id(), "front": false, "taskId": task });
    dispatch(&state, "notifications.attention", &shows(Some(&watched))).await.unwrap();
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 90.0;
        machine.tasks = HashMap::from([(watched.clone(), 50.0), (second.clone(), 20.0)]);
    }
    let mut events = manager.subscribe();
    seconds(manager, 0, 12).await;
    until(&mut events, &second, |e| state_is(e, "idle")).await;
    seconds(manager, 12, 40).await;
    assert_eq!(steps(manager, &watched), Vec::<String>::new(), "the task on screen is left alone");
    let expected: &[&str] = if cfg!(target_os = "macos") { &["told", "slowed"] } else { &["told"] };
    assert_eq!(steps(manager, &second), expected);
    if cfg!(not(target_os = "macos")) {
        return;
    }

    // The user lets it go by hand: it is back at full speed at once, and it is not held again
    // while this overload lasts, although it is the only one the editor could hold.
    let shown = dispatch(&state, "load.release", &json!({ "taskId": second })).await.unwrap();
    assert_eq!(shown["held"], json!([]));
    assert_eq!(ae_core::load::slow::is_slow(pid), Some(false));
    assert_eq!(said(manager, &second).last().unwrap().1, "Let go: you let this task go on.");
    seconds(manager, 40, 80).await;
    assert_eq!(steps(manager, &second), ["told", "slowed", "released"]);

    // The window turns to another task: now the first one can be held, and opening it lets it go.
    dispatch(&state, "notifications.attention", &shows(Some(&second))).await.unwrap();
    seconds(manager, 80, 81).await;
    until(&mut events, &watched, |e| state_is(e, "idle")).await;
    seconds(manager, 81, 100).await;
    assert_eq!(steps(manager, &watched), ["told", "slowed"]);
    dispatch(&state, "notifications.attention", &shows(Some(&watched))).await.unwrap();
    seconds(manager, 100, 101).await;
    let lines = said(manager, &watched);
    assert_eq!(
        lines.last().unwrap().1,
        "Let go: you opened this task, and the editor never holds back the task on screen."
    );
    // A window that is closed shows nothing any more.
    drop(window);
    state.manager.stop_checks(None);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn nothing_new_is_started_by_the_editor_itself_while_the_load_is_over_the_limit() {
    const DAY: u64 = 24 * 60 * 60 * 1000;
    let sandbox = Sandbox::new("load-new");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    set(&state, json!({ "cpuLimit": 70 })).await;
    manager
        .automation_save(
            None,
            "Morning look",
            When::Daily { at: "03:00".into() },
            Then::StartTask { agent_id: "mock".into(), text: "What does the limiter do?".into() },
            vec![],
        )
        .unwrap();
    machine.lock().unwrap().busy = 95.0;
    seconds(manager, 0, 8).await;
    assert_eq!(manager.load_state()["holdingNew"], true);

    // The automation is due, and waits.
    manager.automations_tick(20_000 * DAY + 4 * 60 * 60 * 1000).await;
    assert_eq!(manager.list().unwrap().len(), 0);
    assert_eq!(manager.load_state()["waiting"], json!(["Morning look"]));

    // A task the user starts is started all the same, and says what the load is.
    let mut events = manager.subscribe();
    let started = dispatch(
        &state,
        "tasks.create",
        &json!({ "projectId": project.id, "agentId": "mock", "text": "And who calls it?" }),
    )
    .await
    .unwrap();
    let mine = started["id"].as_str().unwrap().to_string();
    until(&mut events, &mine, |e| state_is(e, "idle")).await;
    let lines = said(manager, &mine);
    assert_eq!(lines[0].0, "warned");
    assert!(
        lines[0].1.starts_with("The processor is above your limit of 70% (95% now). This task starts all the same"),
        "{}",
        lines[0].1
    );

    // Checks an automation starts when a request is opened wait too, and are not forgotten.
    manager
        .automation_save(
            None,
            "Checks on a request",
            When::RequestOpened,
            Then::RunChecks { which: "all".into() },
            vec![],
        )
        .unwrap();
    manager.check_add(&mine, "Always fine", "true").unwrap();
    let ran = |manager: &Manager| {
        let state = manager.checks_state(&mine).unwrap();
        let check = state["checks"].as_array().unwrap().iter().find(|check| check["title"] == "Always fine").cloned();
        check.is_some_and(|check| check["state"] != "none")
    };
    assert!(manager.on_request_event(&mine, false).is_empty());
    assert!(!ran(manager), "{}", manager.checks_state(&mine).unwrap());
    assert_eq!(manager.load_state()["waiting"], json!(["Checks on a request", "Morning look"]));
    let noted = manager.automations().into_iter().find(|one| one.name == "Checks on a request").unwrap().last_note;
    assert_eq!(noted.as_deref(), Some("The checks of “And who calls it?” wait for the processor to be less busy"));

    // The load falls: the checks that waited start, at the next look the automation starts its
    // task, and that task is marked as one the editor started by itself.
    machine.lock().unwrap().busy = 30.0;
    seconds(manager, 8, 40).await;
    let shown = manager.load_state();
    assert_eq!((shown["holdingNew"].as_bool(), shown["waiting"].clone()), (Some(false), json!([])));
    for _ in 0..400 {
        if ran(manager) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(ran(manager), "the checks that waited were started: {}", manager.checks_state(&mine).unwrap());
    manager.automations_tick(20_000 * DAY + 4 * 60 * 60 * 1000 + 60_000).await;
    let tasks = manager.list().unwrap();
    assert_eq!(tasks.len(), 2);
    let by_itself = tasks.iter().find(|task| task.row.id != mine).unwrap().row.id.clone();
    until(&mut events, &by_itself, |e| state_is(e, "idle")).await;
    assert_eq!(steps(manager, &by_itself), Vec::<String>::new(), "started under the limit: nothing to warn of");
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn an_agent_is_told_the_limit_and_can_ask_how_the_load_stands() {
    let sandbox = Sandbox::new("load-tool");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let call = |task_id: &str| {
        let message =
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "machine_load" } });
        let answer = manager.mcp_answer(task_id, &message).unwrap();
        assert_eq!(answer["result"]["isError"], false);
        answer["result"]["content"][0]["text"].as_str().unwrap().to_string()
    };

    // Without a limit an agent is told nothing about one, and the tool says there is none.
    let mut events = manager.subscribe();
    let before = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap().row.id;
    let seen = until(&mut events, &before, |e| state_is(e, "idle")).await;
    assert!(!thought(&seen).contains("a limit for it"), "{}", thought(&seen));
    assert!(call(&before).starts_with("The user has set no limit for the processor"));

    // With one, every agent is told once, with its first message after the limit was set.
    set(&state, json!({ "cpuLimit": 70 })).await;
    manager.prompt(&before, "And who calls it?".into()).await.unwrap();
    let seen = until(&mut events, &before, |e| state_is(e, "idle")).await;
    let told = thought(&seen);
    assert!(told.contains("the user has set a limit for it: 70% of the processor, all cores together"), "{told}");
    assert!(told.contains("Do not start a second copy of a service that already runs"), "{told}");
    manager.prompt(&before, "Thanks".into()).await.unwrap();
    let seen = until(&mut events, &before, |e| state_is(e, "idle")).await;
    assert!(!thought(&seen).contains("a limit for it"), "told once, not with every message");

    // Asking the tool interrupts nobody and says the load, the limit and the task's own share.
    assert!(call(&before).contains("has not measured the load yet"), "{}", call(&before));
    let other = idle_task(manager, &project.id, "Something else").await;
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 60.0;
        machine.tasks = HashMap::from([(before.clone(), 30.0), (other.clone(), 12.0)]);
    }
    seconds(manager, 0, 3).await;
    let report = call(&before);
    assert_eq!(
        report,
        "Processor of this computer, averaged over the last 10 s: 60% of all cores are busy. The user’s limit is 70%.\n\
         What this task has started takes 30%: its commands 30%.\n\
         The other tasks of the editor take 12%, and everything else on the computer 18%.\n\
         There is room for about 10% more before the limit."
    );
    machine.lock().unwrap().busy = 95.0;
    seconds(manager, 3, 20).await;
    let report = call(&other);
    assert!(report.contains("95% of all cores are busy") && report.contains("The load is over the limit."), "{report}");
    assert!(report.contains("What this task has started takes 12%"), "{report}");
    manager.stop_agent_and_wait(&before).await.unwrap();
    manager.stop_agent_and_wait(&other).await.unwrap();
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn turning_the_limit_off_lets_everything_go_and_a_hundred_only_shows_the_load() {
    let sandbox = Sandbox::new("load-off");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let first = idle_task(manager, &project.id, "What does the limiter do?").await;
    let second = idle_task(manager, &project.id, "And who calls it?").await;
    // A limit of 100 limits nothing, and the load is shown all the same.
    set(&state, json!({ "cpuLimit": 100 })).await;
    let pid = sleeper(manager, &machine, &first).await;
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 99.0;
        machine.tasks = HashMap::from([(first.clone(), 60.0), (second.clone(), 5.0)]);
    }
    seconds(manager, 1, 20).await;
    let mut changes = manager.subscribe();
    seconds(manager, 20, 40).await;
    let shown = manager.load_state();
    assert_eq!(
        (shown["busy"].as_f64(), shown["limit"].as_u64(), shown["over"].as_bool()),
        (Some(99.0), Some(100), Some(false))
    );
    assert_eq!(shown["held"], json!([]));
    assert_eq!(steps(manager, &first), Vec::<String>::new());
    // The interface is told when what it shows changes, not with every look.
    let mut told = 0;
    while let Ok(message) = changes.try_recv() {
        told += usize::from(message["event"] == "load.changed");
    }
    assert_eq!(told, 0, "twenty looks at a load that stays the same are no news");

    if cfg!(not(target_os = "macos")) {
        return;
    }
    // A real limit: the task is asked and slowed. Then the limit is turned off.
    set(&state, json!({ "cpuLimit": 70 })).await;
    let mut events = manager.subscribe();
    seconds(manager, 40, 48).await;
    until(&mut events, &first, |e| state_is(e, "idle")).await;
    seconds(manager, 48, 60).await;
    assert_eq!(steps(manager, &first), ["told", "slowed"]);
    assert_eq!(ae_core::load::slow::is_slow(pid), Some(true));
    set(&state, json!({ "cpuLimit": null })).await;
    seconds(manager, 60, 61).await;
    assert_eq!(said(manager, &first).last().unwrap().1, "Let go: there is no limit any more.");
    assert_eq!(ae_core::load::slow::is_slow(pid), Some(false));
    let shown = manager.load_state();
    assert_eq!(
        (shown["limit"].clone(), shown["busy"].clone(), shown["held"].clone()),
        (Value::Null, Value::Null, json!([]))
    );
    state.manager.stop_checks(None);
}

// ----- the containers of a task's services -----

/// A stand-in for Docker: it lists and measures what two files say, calls a container free of
/// any limit unless a file says otherwise, and writes down every call.
#[cfg(unix)]
fn docker_stand_in(sandbox: &Sandbox) -> (ae_core::hosts::Hosts, std::path::PathBuf) {
    let tools = sandbox.0.join("tools");
    let script = r#"here="$(cd "$(dirname "$0")" && pwd)"
echo "$*" >> "$here/calls.log"
case "$1" in
  ps) cat "$here/ps.txt" 2>/dev/null ;;
  stats) cat "$here/stats.txt" 2>/dev/null ;;
  info) cat "$here/info.txt" 2>/dev/null ;;
  inspect) cat "$here/inspect.txt" 2>/dev/null || echo "0 0 0" ;;
esac
exit 0
"#;
    let docker = fake_tool(&tools, "docker", script);
    let missing = |name: &str| std::path::PathBuf::from(format!("/nonexistent/ae-test/{name}"));
    let hosts =
        ae_core::hosts::Hosts::with(missing("gh"), missing("glab"), docker, "http://127.0.0.1:9/graphql".into());
    (hosts, tools)
}

/// What the stand-in for Docker was called with, the calls of one kind.
#[cfg(unix)]
fn docker_calls(tools: &std::path::Path, kind: &str) -> Vec<String> {
    let log = std::fs::read_to_string(tools.join("calls.log")).unwrap_or_default();
    log.lines().filter(|line| line.split(' ').next() == Some(kind)).map(str::to_string).collect()
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn the_containers_of_a_task_count_as_its_own_and_get_less_of_the_processor_and_back() {
    let sandbox = Sandbox::new("load-containers");
    let (hosts, tools) = docker_stand_in(&sandbox);
    let state = AppState::new(sandbox.manager_with(hosts));
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let with_services = idle_task(manager, &project.id, "What does the limiter do?").await;
    let plain = idle_task(manager, &project.id, "And who calls it?").await;
    // The Run tab started services for the first task: it wrote down their compose project.
    let noted = sandbox.data().join("run").join(&with_services);
    std::fs::create_dir_all(&noted).unwrap();
    std::fs::write(noted.join("project"), "ae-shop-1a2b\n").unwrap();
    // Docker runs the task's database, which takes four tenths of the whole machine, and a
    // container of somebody else's that is busier still.
    let processors = std::thread::available_parallelism().unwrap().get() as f64;
    std::fs::write(tools.join("ps.txt"), "aaa111bbb222\tae-shop-1a2b\tdb\nccc333ddd444\tsomebody-elses\tbackend\n")
        .unwrap();
    let percent = 40.0 * processors;
    std::fs::write(
        tools.join("stats.txt"),
        format!("aaa111bbb222\t{percent:.2}%\t120MiB / 7.6GiB\nccc333ddd444\t790.00%\t2GiB / 7.6GiB\n"),
    )
    .unwrap();

    // Without a limit Docker is not asked anything.
    manager.load_round_at(0).await;
    assert_eq!(docker_calls(&tools, "ps"), Vec::<String>::new());

    set(&state, json!({ "cpuLimit": 70 })).await;
    machine.lock().unwrap().busy = 90.0;
    let mut events = manager.subscribe();
    seconds(manager, 0, 3).await;
    // The task's share is what its containers take; nobody else's container was asked about.
    let shown = manager.load_state();
    assert_eq!(
        shown["tasks"],
        json!([{ "taskId": with_services, "title": "What does the limiter do?", "share": 40.0 }])
    );
    assert_eq!(shown["other"], 50.0);
    let asked = docker_calls(&tools, "stats");
    assert!(asked[0].ends_with(" aaa111bbb222") && !asked[0].contains("ccc333"), "{asked:?}");
    assert_eq!(asked.len(), 1, "Docker is asked every few looks, not at each: {asked:?}");
    let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "machine_load" } });
    let report = manager.mcp_answer(&with_services, &call).unwrap()["result"]["content"][0]["text"].to_string();
    assert!(report.contains("What this task has started takes 40%: the container “db” 40%."), "{report}");

    // Over the limit: the agent is asked first, and ten seconds later the container is left half
    // of what it was taking. What it had is written down before it is changed.
    seconds(manager, 3, 8).await;
    until(&mut events, &with_services, |e| state_is(e, "idle")).await;
    seconds(manager, 8, 30).await;
    assert_eq!(steps(manager, &with_services), ["told", "slowed"]);
    let line = &said(manager, &with_services)[1].1;
    assert!(line.contains("Its containers keep running, with half the processor they were taking"), "{line}");
    let quota = (0.2 * processors * 100_000.0).round() as i64;
    assert_eq!(
        docker_calls(&tools, "update"),
        [format!("update --cpu-period 100000 --cpu-quota {quota} aaa111bbb222")]
    );
    let kept = sandbox.store().setting("load.limited").unwrap().unwrap();
    assert!(kept.contains("aaa111bbb222") && kept.contains(&with_services), "{kept}");
    assert_eq!(manager.load_state()["held"][0]["slowed"], true);
    assert_eq!(steps(manager, &plain), Vec::<String>::new());

    // The load falls: the container gets back what it had, which was no limit at all.
    machine.lock().unwrap().busy = 30.0;
    seconds(manager, 30, 70).await;
    assert_eq!(steps(manager, &with_services), ["told", "slowed", "released"]);
    assert_eq!(docker_calls(&tools, "update")[1], "update --cpu-quota -1 aaa111bbb222");
    assert_eq!(sandbox.store().setting("load.limited").unwrap(), None);
    assert_eq!(docker_calls(&tools, "update").len(), 2, "nothing of somebody else's was ever changed");
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_container_left_limited_by_a_run_that_ended_without_warning_gets_back_what_it_had() {
    let sandbox = Sandbox::new("load-left-over");
    let (hosts, tools) = docker_stand_in(&sandbox);
    // The last run limited two containers and never let them go: one had a limit of its own, one had none.
    let noted = json!([
        { "taskId": "t1", "id": "aaa111bbb222", "had": { "nano": 1_500_000_000i64, "quota": 0, "period": 0 } },
        { "taskId": "t2", "id": "ccc333ddd444", "had": { "nano": 0, "quota": 0, "period": 0 } }
    ]);
    sandbox.store().set_setting("load.limited", Some(&noted.to_string())).unwrap();
    let manager = sandbox.manager_with(hosts);
    manager.recover().unwrap();
    assert_eq!(
        docker_calls(&tools, "update"),
        ["update --cpus 1.5 aaa111bbb222", "update --cpu-quota -1 ccc333ddd444"]
    );
    assert_eq!(sandbox.store().setting("load.limited").unwrap(), None);
    // And once is enough.
    manager.recover().unwrap();
    assert_eq!(docker_calls(&tools, "update").len(), 2);
}

// ----- memory -----

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn memory_has_a_limit_of_its_own_and_nothing_is_slowed_down_for_it() {
    let sandbox = Sandbox::new("load-memory");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let heavy = idle_task(manager, &project.id, "What does the limiter do?").await;
    let light = idle_task(manager, &project.id, "And who calls it?").await;

    // A setting of its own, with the same numbers as the one for the processor.
    let fresh = dispatch(&state, "settings.get", &json!({})).await.unwrap();
    assert_eq!(
        (fresh["memoryLimit"]["limit"].clone(), fresh["memoryLimit"]["available"].as_bool()),
        (Value::Null, Some(true))
    );
    let refused = dispatch(&state, "settings.set", &json!({ "memoryLimit": 5 })).await.unwrap_err().to_string();
    assert!(refused.contains("between 10 and 100"), "{refused}");
    let set_to = set(&state, json!({ "memoryLimit": 80 })).await;
    assert_eq!((set_to["memoryLimit"]["limit"].as_u64(), set_to["cpuLimit"]["limit"].clone()), (Some(80), Value::Null));

    // The processor has nothing to do, and memory is nearly full; the heavy task has a command running.
    let pid = sleeper(manager, &machine, &heavy).await;
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 20.0;
        machine.tasks = HashMap::from([(heavy.clone(), 5.0), (light.clone(), 1.0)]);
        machine.memory = Some(90.0);
        machine.held = HashMap::from([(heavy.clone(), 30.0), (light.clone(), 2.0)]);
    }
    let mut events = manager.subscribe();
    seconds(manager, 1, 12).await;
    let asked = until(&mut events, &heavy, |e| state_is(e, "idle")).await;
    let told = thought(&asked);
    assert!(told.contains("this computer is over the limit its user set for memory"), "{told}");
    assert!(told.contains("of the memory of this computer was taken, and the limit is 80%"), "{told}");
    assert!(told.contains("What this task has started holds 30% of it"), "{told}");
    assert!(told.contains("stop local servers and containers you do not need right now"), "{told}");
    // Every agent is told the limit once, with the rules: this one hears it with this message.
    assert!(told.contains("the user has set a limit for it: 80% of its memory."), "{told}");
    let lines = said(manager, &heavy);
    assert_eq!(lines[0].0, "told");
    assert!(lines[0].1.starts_with("The editor asked Practice agent to free memory: the memory of this computer has been above your limit of 80% for"), "{}", lines[0].1);
    assert!(lines[0].1.ends_with("and what this task runs held 30% of it. It is asked once."), "{}", lines[0].1);

    // Slowing a command down frees no memory: that step is not taken, on any system.
    seconds(manager, 12, 60).await;
    assert_eq!(steps(manager, &heavy), ["told"]);
    assert!(!ae_core::load::slow::is_slow(pid).unwrap_or(false));
    let shown = manager.load_state();
    assert_eq!(
        (shown["limit"].clone(), shown["busy"].clone(), shown["over"].as_bool()),
        (Value::Null, Value::Null, Some(false))
    );
    assert_eq!((shown["driving"].as_str(), shown["holdingNew"].as_bool()), (Some("memory"), Some(true)));
    assert_eq!(
        shown["memory"],
        json!({
            "limit": 80, "over": true,
            "pools": [{
                "of": "memory", "used": 90.0, "over": true, "other": 58.0,
                "tasks": [
                    { "taskId": heavy, "title": "What does the limiter do?", "share": 30.0 },
                    { "taskId": light, "title": "And who calls it?", "share": 2.0 }
                ]
            }]
        })
    );
    let call = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": { "name": "machine_load" } });
    let report =
        manager.mcp_answer(&heavy, &call).unwrap()["result"]["content"][0]["text"].as_str().unwrap().to_string();
    assert_eq!(
        report,
        "The memory of this computer: 90% is taken, and the user’s limit is 80%. What this task has started holds 30% of it. \
         That is over the limit: start nothing that needs much memory, and stop local servers and containers you do not need right now."
    );

    // With a limit on the processor too, the editor goes by whichever is further over its limit.
    set(&state, json!({ "cpuLimit": 70 })).await;
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 95.0;
        machine.tasks = HashMap::from([(heavy.clone(), 40.0), (light.clone(), 1.0)]);
        machine.memory = Some(85.0);
    }
    seconds(manager, 60, 90).await;
    let shown = manager.load_state();
    assert_eq!(
        (shown["driving"].as_str(), shown["over"].as_bool(), shown["memory"]["over"].as_bool()),
        (Some("processor"), Some(true), Some(true))
    );
    if cfg!(target_os = "macos") {
        // For the processor a command can be slowed, and is.
        assert_eq!(steps(manager, &heavy), ["told", "slowed"]);
        assert_eq!(shown["held"][0]["of"], "processor");
    }
    // The processor calms down and memory does not: nothing is let go, because memory is still over.
    machine.lock().unwrap().busy = 20.0;
    seconds(manager, 90, 130).await;
    let shown = manager.load_state();
    assert_eq!((shown["driving"].as_str(), shown["holdingNew"].as_bool()), (Some("memory"), Some(true)));
    assert_eq!(steps(manager, &heavy).iter().filter(|step| *step == "released").count(), 0);
    // Memory falls under the limit by the margin: everything is let go.
    machine.lock().unwrap().memory = Some(50.0);
    seconds(manager, 130, 170).await;
    let shown = manager.load_state();
    assert_eq!(
        (shown["held"].clone(), shown["holdingNew"].as_bool(), shown["memory"]["over"].as_bool()),
        (json!([]), Some(false), Some(false))
    );
    if cfg!(target_os = "macos") {
        let lines = said(manager, &heavy);
        assert_eq!(
            lines.last().unwrap().1,
            "Let go by the editor: the memory of this computer is down to 50%, under your limit of 80%. This task goes on as before."
        );
    }
    state.manager.stop_checks(None);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn the_memory_docker_has_for_its_containers_is_a_pool_of_its_own() {
    let sandbox = Sandbox::new("load-docker-memory");
    let (hosts, tools) = docker_stand_in(&sandbox);
    let state = AppState::new(sandbox.manager_with(hosts));
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let with_services = idle_task(manager, &project.id, "What does the limiter do?").await;
    let noted = sandbox.data().join("run").join(&with_services);
    std::fs::create_dir_all(&noted).unwrap();
    std::fs::write(noted.join("project"), "ae-shop-1a2b\n").unwrap();
    // Docker keeps a machine of 8 GB. The task's database holds 2 GB of it, and what somebody
    // else runs there holds 5.2 GB: together nine tenths.
    std::fs::write(tools.join("ps.txt"), "aaa111bbb222\tae-shop-1a2b\tdb\nccc333ddd444\tsomebody-elses\tbackend\n")
        .unwrap();
    std::fs::write(tools.join("stats.txt"), "aaa111bbb222\t1.00%\t2GiB / 8GiB\nccc333ddd444\t3.00%\t5.2GiB / 8GiB\n")
        .unwrap();
    std::fs::write(tools.join("info.txt"), format!("{}\n", 8u64 << 30)).unwrap();

    // With a limit on the processor alone, nobody asks how full Docker's memory is.
    set(&state, json!({ "cpuLimit": 70 })).await;
    machine.lock().unwrap().busy = 20.0;
    seconds(manager, 0, 4).await;
    assert_eq!(docker_calls(&tools, "info"), Vec::<String>::new());

    set(&state, json!({ "cpuLimit": null, "memoryLimit": 80 })).await;
    let mut events = manager.subscribe();
    seconds(manager, 4, 20).await;
    // How much memory Docker has is asked once; what is held, with the containers, in one answer.
    assert_eq!(docker_calls(&tools, "info"), ["info --format {{.MemTotal}}"]);
    assert!(docker_calls(&tools, "stats").last().unwrap().ends_with("{{.MemUsage}}"), "every container is asked");
    until(&mut events, &with_services, |e| state_is(e, "idle")).await;
    let lines = said(manager, &with_services);
    assert!(
        lines[0].1.starts_with("The editor asked Practice agent to free memory: the memory Docker has for its containers has been above your limit of 80% for"),
        "{}",
        lines[0].1
    );
    assert!(
        lines[0].1.ends_with("(90% now), and what this task runs held 25% of it. It is asked once."),
        "{}",
        lines[0].1
    );
    let shown = manager.load_state();
    assert_eq!(shown["driving"], "docker");
    assert_eq!(
        shown["memory"]["pools"],
        json!([{
            "of": "docker", "used": 90.0, "over": true, "other": 65.0,
            "tasks": [{ "taskId": with_services, "title": "What does the limiter do?", "share": 25.0 }]
        }])
    );
    // Nothing of anybody's was changed for it.
    seconds(manager, 20, 50).await;
    assert_eq!(docker_calls(&tools, "update"), Vec::<String>::new());
}

// ----- an important task, and the battery -----

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_task_the_user_marked_as_important_is_held_back_after_the_others() {
    let sandbox = Sandbox::new("load-important");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let heavy = idle_task(manager, &project.id, "What does the limiter do?").await;
    let lighter = idle_task(manager, &project.id, "And who calls it?").await;
    set(&state, json!({ "cpuLimit": 70 })).await;

    // The mark is kept with the task and said with the load.
    assert!(dispatch(&state, "load.important", &json!({ "taskId": "no-such-task" })).await.is_err());
    let shown = dispatch(&state, "load.important", &json!({ "taskId": heavy, "on": true })).await.unwrap();
    assert_eq!(shown["important"], json!([heavy]));
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 90.0;
        machine.tasks = HashMap::from([(heavy.clone(), 40.0), (lighter.clone(), 20.0)]);
    }
    // Over the limit the heaviest task would be asked first. It is important, so the other one is.
    let mut events = manager.subscribe();
    seconds(manager, 0, 8).await;
    until(&mut events, &lighter, |e| state_is(e, "idle")).await;
    assert_eq!(steps(manager, &lighter), ["told"]);
    assert_eq!(steps(manager, &heavy), Vec::<String>::new());
    // It is last, not spared: with the other one done with, its turn comes.
    seconds(manager, 8, 30).await;
    until(&mut events, &heavy, |e| state_is(e, "idle")).await;
    assert_eq!(steps(manager, &heavy), ["told"]);

    let shown = dispatch(&state, "load.important", &json!({ "taskId": heavy, "on": false })).await.unwrap();
    assert_eq!(shown["important"], json!([]));
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn on_its_battery_the_computer_gets_a_lower_limit_when_the_user_wants_that() {
    let sandbox = Sandbox::new("load-battery");
    let state = AppState::new(sandbox.manager());
    let manager = &state.manager;
    let machine = machine(manager);
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let task = idle_task(manager, &project.id, "What does the limiter do?").await;
    let set_to = set(&state, json!({ "cpuLimit": 70 })).await;
    assert_eq!(
        (set_to["cpuLimit"]["onBattery"].as_bool(), set_to["cpuLimit"]["lowerBy"].as_u64()),
        (Some(false), Some(20))
    );
    // Busy, but under the limit, and running on the battery.
    {
        let mut machine = machine.lock().unwrap();
        machine.busy = 60.0;
        machine.tasks = HashMap::from([(task.clone(), 30.0)]);
        machine.on_battery = Some(true);
    }
    seconds(manager, 0, 20).await;
    let shown = manager.load_state();
    assert_eq!((shown["limit"].as_u64(), shown["over"].as_bool()), (Some(70), Some(false)));
    assert_eq!(shown["battery"], json!({ "on": true, "lowers": false, "by": 20, "set": 70 }));
    assert_eq!(steps(manager, &task), Vec::<String>::new());

    // The user wants a lower limit on the battery: 70 is 50 for now, and 60 is over it.
    let set_to = set(&state, json!({ "cpuLimitOnBattery": true })).await;
    assert_eq!(
        (set_to["cpuLimit"]["onBattery"].as_bool(), set_to["cpuLimit"]["limit"].as_u64()),
        (Some(true), Some(70))
    );
    let mut events = manager.subscribe();
    seconds(manager, 20, 30).await;
    until(&mut events, &task, |e| state_is(e, "idle")).await;
    let shown = manager.load_state();
    assert_eq!((shown["limit"].as_u64(), shown["over"].as_bool()), (Some(50), Some(true)));
    assert_eq!(shown["battery"], json!({ "on": true, "lowers": true, "by": 20, "set": 70 }));
    let line = &said(manager, &task)[0].1;
    assert!(line.contains("the processor has been above your limit of 50% for"), "{line}");

    // Plugged in again: the limit is the one that was set.
    machine.lock().unwrap().on_battery = Some(false);
    seconds(manager, 30, 32).await;
    let shown = manager.load_state();
    assert_eq!(
        (shown["limit"].as_u64(), shown["over"].as_bool(), shown["battery"]["on"].as_bool()),
        (Some(70), Some(false), Some(false))
    );

    // A limit of 100 limits nothing, on the battery as well; and the lowest a limit goes is 10.
    machine.lock().unwrap().on_battery = Some(true);
    set(&state, json!({ "cpuLimit": 100 })).await;
    seconds(manager, 32, 34).await;
    assert_eq!(manager.load_state()["limit"], 100);
    set(&state, json!({ "cpuLimit": 20 })).await;
    seconds(manager, 34, 36).await;
    assert_eq!(manager.load_state()["limit"], 10);
    let refused =
        dispatch(&state, "settings.set", &json!({ "cpuLimitOnBattery": "yes" })).await.unwrap_err().to_string();
    assert!(refused.contains("on or off"), "{refused}");
}
