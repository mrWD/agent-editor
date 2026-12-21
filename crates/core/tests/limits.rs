//! What is done by itself when an agent hits its limit: the rule set for the agent.
//!
//! Only practice agents run here. "Use up your limit" makes one leave the note Claude leaves when
//! its limit refused it; "run into your limit" makes its turn end with the error Claude's adapter
//! ends such a turn with. "… for 2 seconds" makes the window reset that soon.

mod common;

use common::*;
use serde_json::{Value, json};

fn agent<'a>(summary: &'a Value, id: &str) -> &'a Value {
    summary["agents"].as_array().unwrap().iter().find(|agent| agent["id"] == id).expect("the agent is listed")
}

fn ids(list: &Value) -> Vec<String> {
    list.as_array().unwrap().iter().map(|task| task["taskId"].as_str().unwrap().to_string()).collect()
}

fn said(events: &[Value], kind: &str) -> Vec<String> {
    events.iter().filter(|e| is(e, kind)).map(|e| e["text"].as_str().unwrap_or_default().to_string()).collect()
}

#[tokio::test]
async fn a_turn_its_limit_refused_with_an_error_stops_the_task_as_a_note_would() {
    let sandbox = Sandbox::new("limit-error");
    let manager = sandbox.manager();
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock-paid", "Run into your limit").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;

    // The conversation says the agent failed, and the error keeps the window that refused it.
    let history = manager.history(&id).unwrap();
    let error = history.iter().find(|e| is(e, "error")).expect("the turn ended with an error");
    assert_eq!((error["code"].as_i64(), error["message"].as_str()), (Some(-32003), Some("Quota exceeded")));
    assert_eq!(error["limit"]["status"], "rejected");

    // That is what the agent said of its limits: the task is stopped, until the window resets.
    let summary = manager.usage_summary(0, 0).unwrap();
    let paid = agent(&summary, "mock-paid");
    assert_eq!(ids(&paid["stopped"]), [id.as_str()]);
    assert_eq!(paid["limit"]["info"]["rateLimitType"], "five_hour");
    assert_eq!(paid["onLimit"], json!({ "then": "ask", "to": null }));
    // Asking is the rule: nothing was done by itself.
    assert!(paid["ruleDid"].as_array().unwrap().is_empty());
    assert_eq!(manager.task(&id).unwrap().row.agent_id, "mock-paid");
}

#[tokio::test]
async fn an_agent_whose_rule_is_to_switch_hands_a_refused_task_over_by_itself() {
    let sandbox = Sandbox::new("limit-switch");
    let manager = sandbox.manager();
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();

    // A rule names an agent there is, and not the agent itself.
    assert!(manager.set_on_limit("mock-paid", "switch", None).is_err());
    assert!(manager.set_on_limit("mock-paid", "switch", Some("mock-paid")).is_err());
    assert!(manager.set_on_limit("mock-paid", "switch", Some("nobody")).is_err());
    assert!(manager.set_on_limit("mock-paid", "sulk", None).is_err());
    manager.set_on_limit("mock-paid", "switch", Some("mock")).unwrap();
    let summary = manager.usage_summary(0, 0).unwrap();
    assert_eq!(agent(&summary, "mock-paid")["onLimit"], json!({ "then": "switch", "to": "mock" }));

    // Refused: the task goes to the other agent with no question, and it is asked to go on.
    let task = manager.create(&project.id, "mock-paid", "Use up your limit").await.unwrap();
    let id = task.row.id.clone();
    let seen = until(&mut events, &id, |e| is(e, "user_message") && e["text"] == ae_core::limits::GO_ON).await;
    assert!(
        said(&seen, "tracker").contains(
            &"Paid practice agent hit its limit. As its rule says, Practice agent goes on with the task.".to_string()
        ),
        "{seen:#?}"
    );
    let switched = seen.iter().find(|e| is(e, "agent_switched")).expect("the task was handed over");
    assert_eq!((switched["from"].as_str(), switched["to"].as_str()), (Some("mock-paid"), Some("mock")));
    let seen = until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert!(seen.iter().any(|e| is(e, "turn_end") && e["stopReason"] == "end_turn"), "the other agent went on");
    assert_eq!(manager.task(&id).unwrap().row.agent_id, "mock");

    // Nobody's limit stops it now, and the card says what the rule did.
    let summary = manager.usage_summary(0, 0).unwrap();
    let paid = agent(&summary, "mock-paid");
    assert!(ids(&paid["stopped"]).is_empty() && ids(&agent(&summary, "mock")["stopped"]).is_empty());
    let did = &paid["ruleDid"][0];
    assert_eq!((did["act"].as_str(), did["taskId"].as_str()), (Some("handed"), Some(id.as_str())));
    assert_eq!((did["to"].as_str(), did["toName"].as_str()), (Some("mock"), Some("Practice agent")));
    assert_eq!(did["title"], "Use up your limit");

    // A turn refused with an error is handed over the same way.
    let refused = manager.create(&project.id, "mock-paid", "Run into your limit").await.unwrap();
    until(&mut events, &refused.row.id, |e| is(e, "agent_switched")).await;
    until(&mut events, &refused.row.id, |e| state_is(e, "idle")).await;
    assert_eq!(manager.task(&refused.row.id).unwrap().row.agent_id, "mock");

    // An agent that cannot take it leaves the task where it is, and the question to the user.
    manager.set_on_limit("mock-paid", "switch", Some("mock-missing")).unwrap();
    let stays = manager.create(&project.id, "mock-paid", "Use up your limit").await.unwrap();
    let seen = until(&mut events, &stays.row.id, |e| is(e, "tracker")).await;
    let failed = seen.last().unwrap();
    assert_eq!(failed["failed"], true);
    assert_eq!(
        failed["text"],
        "Paid practice agent hit its limit. Its rule hands the task to Practice agent, but Practice agent is not installed. The task waits for you."
    );
    let summary = manager.usage_summary(0, 0).unwrap();
    let paid = agent(&summary, "mock-paid");
    assert_eq!(ids(&paid["stopped"]), [stays.row.id.as_str()]);
    assert_eq!(paid["ruleDid"][0]["act"], "failed");
    assert_eq!(paid["ruleDid"][0]["why"], "Practice agent is not installed");
    assert_eq!(manager.task(&stays.row.id).unwrap().row.agent_id, "mock-paid");

    // Back to asking: a refusal does nothing by itself.
    manager.set_on_limit("mock-paid", "ask", None).unwrap();
    let asks = manager.create(&project.id, "mock-paid", "Use up your limit").await.unwrap();
    until(&mut events, &asks.row.id, |e| state_is(e, "idle")).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(manager.history(&asks.row.id).unwrap().iter().all(|e| !is(e, "tracker")));
    assert_eq!(agent(&manager.usage_summary(0, 0).unwrap(), "mock-paid")["onLimit"]["then"], "ask");
}

#[tokio::test]
async fn an_agent_whose_rule_is_to_wait_goes_on_by_itself_once_its_limit_resets() {
    let sandbox = Sandbox::new("limit-wait");
    let manager = sandbox.manager();
    let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    manager.set_on_limit("mock-paid", "wait", None).unwrap();

    let task = manager.create(&project.id, "mock-paid", "Use up your limit for 2 seconds").await.unwrap();
    let id = task.row.id.clone();
    let seen = until(&mut events, &id, |e| is(e, "tracker")).await;
    let waits = seen.last().unwrap()["text"].as_str().unwrap().to_string();
    assert!(
        waits.starts_with("Paid practice agent hit its limit. As its rule says, the task waits for the reset ")
            && waits.ends_with(" and then goes on by itself."),
        "{waits}"
    );
    // Until then it is one the rule waits for, and when.
    let summary = manager.usage_summary(0, 0).unwrap();
    let paid = agent(&summary, "mock-paid");
    assert_eq!(ids(&paid["waiting"]), [id.as_str()]);
    let resets = paid["waiting"][0]["resetsAt"].as_u64().unwrap();
    assert_eq!(paid["stopped"][0]["resetsAt"].as_u64(), Some(resets));
    assert_eq!(
        (paid["ruleDid"][0]["act"].as_str(), paid["ruleDid"][0]["resetsAt"].as_u64()),
        (Some("waits"), Some(resets))
    );

    // The limit resets: the same agent is asked to go on, and does.
    let after_reset = |e: &Value| is(e, "user_message") && e["text"] == ae_core::limits::GO_ON_AFTER_RESET;
    let seen = until(&mut events, &id, after_reset).await;
    assert!(
        said(&seen, "tracker")
            .contains(&"Paid practice agent's limit has reset. The task goes on where it stopped.".to_string())
    );
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    assert!(now >= resets, "it went on at {now}, after the reset at {resets}");
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert_eq!(manager.task(&id).unwrap().row.agent_id, "mock-paid");
    let summary = manager.usage_summary(0, 0).unwrap();
    let paid = agent(&summary, "mock-paid");
    assert!(ids(&paid["waiting"]).is_empty() && ids(&paid["stopped"]).is_empty());
    assert_eq!(paid["ruleDid"][0]["act"], "went_on");

    // A task the user goes on with meanwhile waits no more; nor does one under another rule.
    let early = manager.create(&project.id, "mock-paid", "Use up your limit").await.unwrap();
    until(&mut events, &early.row.id, |e| is(e, "tracker")).await;
    assert_eq!(ids(&agent(&manager.usage_summary(0, 0).unwrap(), "mock-paid")["waiting"]), [early.row.id.as_str()]);
    manager.prompt(&early.row.id, "And who calls it?".into()).await.unwrap();
    assert!(ids(&agent(&manager.usage_summary(0, 0).unwrap(), "mock-paid")["waiting"]).is_empty());
    until(&mut events, &early.row.id, |e| state_is(e, "idle")).await;
    let later = manager.create(&project.id, "mock-paid", "Use up your limit").await.unwrap();
    until(&mut events, &later.row.id, |e| is(e, "tracker")).await;
    manager.set_on_limit("mock-paid", "ask", None).unwrap();
    let summary = manager.usage_summary(0, 0).unwrap();
    assert!(ids(&agent(&summary, "mock-paid")["waiting"]).is_empty());
    assert_eq!(ids(&agent(&summary, "mock-paid")["stopped"]), [later.row.id.as_str()]);
}

#[test]
fn a_reset_that_is_waited_for_is_kept_through_a_restart_of_the_core() {
    let sandbox = Sandbox::new("limit-restart");
    let runtime = || tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();

    // The first run: the limit refuses, and the rule waits for the reset. The core stops before it.
    let first = runtime();
    let (id, resets) = first.block_on(async {
        let manager = sandbox.manager();
        let project = manager.add_project(&sandbox.project().to_string_lossy(), None).unwrap();
        let mut events = manager.subscribe();
        manager.set_on_limit("mock-paid", "wait", None).unwrap();
        let task = manager.create(&project.id, "mock-paid", "Run into your limit for 3 seconds").await.unwrap();
        let id = task.row.id.clone();
        until(&mut events, &id, |e| is(e, "tracker")).await;
        let summary = manager.usage_summary(0, 0).unwrap();
        let resets = agent(&summary, "mock-paid")["waiting"][0]["resetsAt"].as_u64().unwrap();
        manager.stop_all().await;
        (id, resets)
    });
    // Everything the first run had going is gone with it, its timers too.
    first.shutdown_timeout(std::time::Duration::from_secs(5));

    // The second run starts before the reset and goes on with the task once it is there.
    let second = runtime();
    second.block_on(async {
        let manager = sandbox.manager();
        manager.recover().unwrap();
        let mut events = manager.subscribe();
        assert_eq!(ids(&agent(&manager.usage_summary(0, 0).unwrap(), "mock-paid")["waiting"]), [id.as_str()]);
        manager.limit_waits_resume();
        until(&mut events, &id, |e| is(e, "user_message") && e["text"] == ae_core::limits::GO_ON_AFTER_RESET).await;
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
        assert!(now >= resets, "it went on at {now}, after the reset at {resets}");
        until(&mut events, &id, |e| state_is(e, "idle")).await;
        let history = manager.history(&id).unwrap();
        assert!(history.iter().any(|e| is(e, "turn_end") && e["stopReason"] == "end_turn"));
        assert!(ids(&agent(&manager.usage_summary(0, 0).unwrap(), "mock-paid")["waiting"]).is_empty());
        manager.stop_all().await;
    });
}
