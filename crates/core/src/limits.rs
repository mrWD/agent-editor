//! What is done by itself when an agent hits its limit in a task.
//!
//! Each agent has a rule for that moment. "Ask", the default, leaves the question to the Agents
//! screen. "Switch" hands the task at once to the agent the rule names, which is asked to go on
//! where the task stopped, as the screen's "Continue with …" does. "Wait" keeps the moment the
//! limit resets, through a restart of the core too, and then asks the same agent to go on.
//!
//! How a refusal is known. Claude's adapter ends a turn its limit refused with an error: code
//! -32003, "Quota exceeded", or an internal error, whose data has `errorKind: "rate_limit"` and the
//! window that refused in `rateLimit`. A turn that got as far as using something also leaves that
//! window in its note on usage (`_claude/rateLimit`). Either is read here. Codex and Gemini tell
//! no limits, so their rule never comes into play.

use crate::tasks::{Manager, TaskInfo, TaskState, now_ms};
use crate::usage::refused_until;
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// Where each agent's rule is kept, after its id.
const RULE: &str = "limit.rule.";
/// Where each task that waits for a reset is kept, after its id.
const WAIT: &str = "limit.wait.";
/// Where what each agent's rule did lately is kept, after the agent's id.
const DID: &str = "limit.did.";
/// How many of the things a rule did are kept for its agent's card.
const KEPT: usize = 5;
/// How long after the moment a limit resets the task goes on: the agent tells the moment in whole
/// seconds, and its clock and this computer's may differ a little.
const AFTER_RESET_MS: u64 = 1_000;
/// The longest a timer sleeps before it looks at the clock again. A computer that sleeps stops the
/// timers' clock but not the wall clock, and a reset must not be missed by the hours it slept.
const LOOK_AGAIN: Duration = Duration::from_secs(30);
/// ACP's error for a quota that is used up.
const QUOTA_EXCEEDED: i64 = -32003;

/// What the agent that takes a task over is told. The Agents screen sends the same words.
pub const GO_ON: &str =
    "Go on with this task where it stopped. The agent before you hit its usage limit before it finished.";
/// What the same agent is told once its limit has reset.
pub const GO_ON_AFTER_RESET: &str = "Go on with this task where it stopped. Your usage limit has reset.";

/// Taking a wait that is due happens one at a time: a timer that was started twice acts once.
static TAKING: Mutex<()> = Mutex::new(());

/// What is done when the agent hits its limit in a task.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Then {
    /// The user is asked, on the Agents screen.
    #[default]
    Ask,
    /// The task is handed to another agent at once.
    Switch,
    /// The same agent goes on once its limit resets.
    Wait,
}

/// An agent's rule for its limit.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct OnLimit {
    pub then: Then,
    /// The agent a task is handed to, for `Switch`.
    #[serde(default)]
    pub to: Option<String>,
}

/// A task that waits for its agent's limit to reset.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Waiting {
    agent_id: String,
    /// When the limit resets, in milliseconds.
    resets_at: u64,
}

/// One thing an agent's rule did, as its card tells it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Did {
    pub at: u64,
    pub task_id: String,
    pub title: String,
    /// "handed": to another agent; "waits": for the reset; "went_on": after the reset; "failed": it could not.
    pub act: String,
    /// The agent the task was handed to, or was to be.
    #[serde(default)]
    pub to: Option<String>,
    #[serde(default)]
    pub to_name: Option<String>,
    /// When the limit resets, for a task that waits for it.
    #[serde(default)]
    pub resets_at: Option<u64>,
    /// Why it could not, for "failed".
    #[serde(default)]
    pub why: Option<String>,
}

impl Did {
    fn of(task: &crate::store::TaskRow, act: &str) -> Self {
        Self {
            at: now_ms(),
            task_id: task.id.clone(),
            title: task.title.clone(),
            act: act.into(),
            to: None,
            to_name: None,
            resets_at: None,
            why: None,
        }
    }
}

/// What a limit said when it refused a turn that ended with this error, if a limit refused it: the
/// window, as a note on limits reads (see `usage::refused_until`). "Quota exceeded" is a limit used up
/// even when the error names no window; then the moment it resets is read from the error, if it is
/// there. An internal error of the kind `rate_limit` is a refusal only with the window that refused:
/// without one it may be a burst of requests turned away, which is no limit used up.
pub(crate) fn refusal_of(code: i64, data: Option<&Value>) -> Option<Value> {
    let nothing = Value::Null;
    let data = data.unwrap_or(&nothing);
    let window = data.get("rateLimit").filter(|window| window.is_object()).cloned();
    if code == QUOTA_EXCEEDED {
        return Some(window.unwrap_or_else(|| {
            // Given as a time like 2026-12-20T18:40:00Z; the window gives seconds.
            let resets = data["resetsAt"].as_str().map(crate::hosts::parse_time).filter(|at| *at > 0);
            json!({ "status": "rejected", "resetsAt": resets.map(|at| at / 1000) })
        }));
    }
    if data["errorKind"] == "rate_limit" { window } else { None }
}

/// A moment in words on the user's clock, from `now`: "at 18:40", "tomorrow at 09:00",
/// "on Monday at 09:00", "in 9 days, at 09:00". `offset` is the user's clock, in minutes ahead of UTC.
fn moment_words(at: u64, now: u64, offset: i64) -> String {
    let local = |ms: u64| ms as i64 + offset * 60_000;
    let day = |ms: u64| local(ms).div_euclid(86_400_000);
    let minutes = local(at).rem_euclid(86_400_000) / 60_000;
    let time = format!("{:02}:{:02}", minutes / 60, minutes % 60);
    let days = day(at) - day(now);
    match days {
        ..=0 => format!("at {time}"),
        1 => format!("tomorrow at {time}"),
        2..=6 => {
            // The first of January 1970 was a Thursday.
            const DAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
            format!("on {} at {time}", DAYS[(day(at) + 4).rem_euclid(7) as usize])
        }
        _ => format!("in {days} days, at {time}"),
    }
}

impl Manager {
    /// An agent's rule for its limit. Asking is the rule until the user sets another.
    pub fn on_limit(&self, agent_id: &str) -> OnLimit {
        self.store()
            .setting(&format!("{RULE}{agent_id}"))
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    /// Sets an agent's rule: "ask", "switch" with the agent `to`, or "wait". Tasks that wait for a
    /// reset by the rule before are the user's to decide again under any other rule.
    pub fn set_on_limit(&self, agent_id: &str, then: &str, to: Option<&str>) -> Result<()> {
        let registry = self.registry();
        if registry.get(agent_id).is_none() {
            bail!("No such agent: {agent_id}");
        }
        let rule = match then {
            "ask" => OnLimit::default(),
            "wait" => OnLimit { then: Then::Wait, to: None },
            "switch" => {
                let Some(to) = to.filter(|to| !to.is_empty()) else { bail!("Say which agent takes the task over") };
                if to == agent_id {
                    bail!("An agent cannot take a task over from itself");
                }
                if registry.get(to).is_none() {
                    bail!("No such agent: {to}");
                }
                OnLimit { then: Then::Switch, to: Some(to.to_string()) }
            }
            _ => bail!("When an agent hits its limit, the editor asks, switches or waits"),
        };
        let key = format!("{RULE}{agent_id}");
        if rule == OnLimit::default() {
            self.store().set_setting(&key, None)?;
        } else {
            self.store().set_setting(&key, Some(&serde_json::to_string(&rule)?))?;
        }
        if rule.then != Then::Wait {
            for (task_id, waiting) in self.limit_waits() {
                if waiting.agent_id == agent_id {
                    self.store().set_setting(&format!("{WAIT}{task_id}"), None)?;
                }
            }
        }
        self.broadcast("usage.changed", json!({}));
        Ok(())
    }

    /// What an agent's rule did lately, the newest first.
    pub fn limit_did(&self, agent_id: &str) -> Vec<Did> {
        self.store()
            .setting(&format!("{DID}{agent_id}"))
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default()
    }

    fn limit_note_did(&self, agent_id: &str, did: Did) {
        let mut list = self.limit_did(agent_id);
        list.insert(0, did);
        list.truncate(KEPT);
        if let Ok(text) = serde_json::to_string(&list) {
            let _ = self.store().set_setting(&format!("{DID}{agent_id}"), Some(&text));
        }
    }

    /// Every task that waits for a reset, with what it waits for.
    fn limit_waits(&self) -> Vec<(String, Waiting)> {
        self.store()
            .settings_like(&format!("{WAIT}%"))
            .unwrap_or_default()
            .into_iter()
            .filter_map(|(key, text)| Some((key.strip_prefix(WAIT)?.to_string(), serde_json::from_str(&text).ok()?)))
            .collect()
    }

    /// The open tasks that wait for their agent's limit to reset, by agent, the soonest first: a task
    /// that was archived or handed to another agent meanwhile waits for nothing.
    pub(crate) fn limit_waiting(&self, live: &[TaskInfo]) -> HashMap<String, Vec<Value>> {
        let mut found: HashMap<String, Vec<Value>> = HashMap::new();
        for (task_id, waiting) in self.limit_waits() {
            let Some(task) = live.iter().find(|task| task.row.id == task_id) else { continue };
            if task.row.agent_id != waiting.agent_id {
                continue;
            }
            found.entry(waiting.agent_id).or_default().push(json!({
                "taskId": task.row.id, "title": task.row.title, "projectId": task.row.project_id,
                "resetsAt": waiting.resets_at,
            }));
        }
        for tasks in found.values_mut() {
            tasks.sort_by_key(|task| task["resetsAt"].as_u64());
        }
        found
    }

    /// The task goes on in some other way: the user wrote to it, or it was handed over. Its reset is
    /// waited for no more.
    pub(crate) fn limit_wait_forget(&self, task_id: &str) {
        let key = format!("{WAIT}{task_id}");
        if self.store().setting(&key).ok().flatten().is_some() {
            let _ = self.store().set_setting(&key, None);
            self.broadcast("usage.changed", json!({}));
        }
    }

    /// A turn of a task's own conversation is over, and `limit` is the last thing its agent said of
    /// its limits in it. When that is a refusal, the agent's rule is followed.
    pub(crate) fn limit_turn_ended(self: &Arc<Self>, task_id: &str, limit: &Value) {
        let Some(resets) = refused_until(limit, now_ms()) else { return };
        let Ok(task) = self.store().task(task_id) else { return };
        // A team runs its steps by itself: what happens when one ends is the team's to say.
        if self.team(task_id).is_some_and(|team| team.running) {
            return;
        }
        let rule = self.on_limit(&task.agent_id);
        if rule.then == Then::Ask {
            return;
        }
        let manager = self.clone();
        tokio::spawn(async move { manager.limit_follow(task, rule, resets).await });
    }

    async fn limit_follow(self: Arc<Self>, task: crate::store::TaskRow, rule: OnLimit, resets: Option<u64>) {
        let name = self.agent_name(&task.agent_id);
        let tell = |text: String, failed: bool| {
            self.emit(&task.id, json!({ "type": "tracker", "text": text, "failed": failed }));
        };
        match rule.then {
            Then::Ask => return,
            Then::Switch => {
                let to = rule.to.unwrap_or_default();
                let to_name = self.agent_name(&to);
                let mut did = Did::of(&task, "handed");
                did.to = Some(to.clone());
                did.to_name = Some(to_name.clone());
                match self.limit_can_take(&task.id, &to).await {
                    Err(why) => {
                        tell(
                            format!(
                                "{name} hit its limit. Its rule hands the task to {to_name}, but {why}. The task waits for you."
                            ),
                            true,
                        );
                        did.act = "failed".into();
                        did.why = Some(why);
                    }
                    Ok(()) => {
                        tell(
                            format!("{name} hit its limit. As its rule says, {to_name} goes on with the task."),
                            false,
                        );
                        let handed = async {
                            self.switch_agent(&task.id, &to).await?;
                            self.prompt(&task.id, GO_ON.into()).await
                        };
                        if let Err(error) = handed.await {
                            tell(format!("The task could not be handed to {to_name}: {error:#}"), true);
                            did.act = "failed".into();
                            did.why = Some(format!("{error:#}"));
                        }
                    }
                }
                self.limit_note_did(&task.agent_id, did);
            }
            Then::Wait => {
                let mut did = Did::of(&task, "waits");
                match resets {
                    None => {
                        tell(
                            format!(
                                "{name} hit its limit and did not say when it resets, so the task cannot wait for that. It waits for you."
                            ),
                            true,
                        );
                        did.act = "failed".into();
                        did.why = Some(format!("{name} did not say when its limit resets"));
                    }
                    Some(at) => {
                        let waiting = Waiting { agent_id: task.agent_id.clone(), resets_at: at };
                        let kept = serde_json::to_string(&waiting)
                            .map_err(anyhow::Error::from)
                            .and_then(|text| self.store().set_setting(&format!("{WAIT}{}", task.id), Some(&text)));
                        if let Err(error) = kept {
                            tell(format!("{name} hit its limit, and the reset could not be kept: {error:#}"), true);
                            return;
                        }
                        let when = moment_words(at, now_ms(), self.utc_offset());
                        tell(
                            format!(
                                "{name} hit its limit. As its rule says, the task waits for the reset {when} and then goes on by itself."
                            ),
                            false,
                        );
                        did.resets_at = Some(at);
                        self.limit_wait_schedule(&task.id, at);
                    }
                }
                self.limit_note_did(&task.agent_id, did);
            }
        }
        self.broadcast("usage.changed", json!({}));
    }

    /// Whether the agent `to` can take the task over now, and if not, why not, in words that follow
    /// "but": it is installed, the task is not one of a race, and its own limit does not refuse it.
    async fn limit_can_take(self: &Arc<Self>, task_id: &str, to: &str) -> Result<(), String> {
        let to_name = self.agent_name(to);
        // In a race each agent keeps its own task: another agent's work would be no result of this one.
        if self.race_of_task(task_id).is_ok() {
            return Err("the task is one of a race, where each agent keeps its own".into());
        }
        match self.registry().get(to) {
            None => return Err(format!("{to_name} is not set up any more")),
            Some(agent) if !agent.available => return Err(format!("{to_name} is not installed")),
            Some(_) => {}
        }
        let manager = self.clone();
        let summary = tokio::task::spawn_blocking(move || manager.usage_summary(0, 0)).await;
        let refused = summary.ok().and_then(Result::ok).is_some_and(|summary| {
            summary["agents"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|agent| agent["id"] == to && refused_until(&agent["limit"]["info"], now_ms()).is_some())
        });
        if refused {
            return Err(format!("{to_name} hit its limit too"));
        }
        Ok(())
    }

    /// Waits for a task's reset, then goes on with it.
    fn limit_wait_schedule(self: &Arc<Self>, task_id: &str, resets_at: u64) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        let (manager, task_id) = (self.clone(), task_id.to_string());
        runtime.spawn(async move {
            let due = resets_at + AFTER_RESET_MS;
            loop {
                let now = now_ms();
                if now >= due {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(due - now).min(LOOK_AGAIN)).await;
            }
            manager.limit_wait_due(&task_id, resets_at).await;
        });
    }

    /// Starts waiting again for the resets that were waited for when the core stopped. A reset that
    /// passed meanwhile is gone on from at once.
    pub fn limit_waits_resume(self: &Arc<Self>) {
        for (task_id, waiting) in self.limit_waits() {
            self.limit_wait_schedule(&task_id, waiting.resets_at);
        }
    }

    /// The limit a task waited for has reset: its agent is asked to go on, unless the task went on
    /// in some other way meanwhile.
    async fn limit_wait_due(self: &Arc<Self>, task_id: &str, resets_at: u64) {
        let key = format!("{WAIT}{task_id}");
        let waiting = {
            let _one = TAKING.lock().unwrap();
            let kept = self.store().setting(&key).ok().flatten();
            let Some(waiting) = kept.and_then(|text| serde_json::from_str::<Waiting>(&text).ok()) else { return };
            // A later refusal waits for a later reset, with a timer of its own.
            if waiting.resets_at != resets_at {
                return;
            }
            let _ = self.store().set_setting(&key, None);
            waiting
        };
        self.broadcast("usage.changed", json!({}));
        let Ok(task) = self.store().task(task_id) else { return };
        if task.agent_id != waiting.agent_id
            || matches!(self.state_of(task_id), TaskState::Running | TaskState::WaitingPermission)
        {
            return;
        }
        let name = self.agent_name(&waiting.agent_id);
        self.emit(
            task_id,
            json!({ "type": "tracker", "text": format!("{name}'s limit has reset. The task goes on where it stopped.") }),
        );
        let mut did = Did::of(&task, "went_on");
        if let Err(error) = self.prompt(task_id, GO_ON_AFTER_RESET.into()).await {
            self.emit(
                task_id,
                json!({ "type": "tracker", "text": format!("The task could not go on by itself: {error:#}"), "failed": true }),
            );
            did.act = "failed".into();
            did.why = Some(format!("{error:#}"));
        }
        self.limit_note_did(&waiting.agent_id, did);
        self.broadcast("usage.changed", json!({}));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_turn_a_limit_refused_is_told_by_its_error() {
        let window = json!({ "status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_500 });
        // Quota exceeded, with the window, as Claude's adapter ends such a turn.
        let data = json!({ "errorKind": "rate_limit", "rateLimit": window, "resetsAt": "2026-12-20T18:40:00Z" });
        assert_eq!(refusal_of(-32003, Some(&data)), Some(window.clone()));
        // Without the window: when the quota resets is read from the error.
        let alone = json!({ "resetsAt": "1970-01-01T00:25:00Z" });
        assert_eq!(refusal_of(-32003, Some(&alone)), Some(json!({ "status": "rejected", "resetsAt": 1_500 })));
        assert_eq!(refusal_of(-32003, None), Some(json!({ "status": "rejected", "resetsAt": null })));
        // The older internal error says the same with its window; without one it may be a burst of requests.
        assert_eq!(refusal_of(-32603, Some(&json!({ "errorKind": "rate_limit", "rateLimit": window }))), Some(window));
        assert_eq!(refusal_of(-32603, Some(&json!({ "errorKind": "rate_limit" }))), None);
        assert_eq!(refusal_of(-32603, Some(&json!({ "errorKind": "authentication_failed" }))), None);
        assert_eq!(refusal_of(-32000, None), None);
    }

    #[test]
    fn the_moment_of_a_reset_is_said_on_the_users_clock() {
        // Sunday 20 December 2026, 14:00 UTC.
        let now = 1_797_775_200_000;
        let hour = 3_600_000;
        assert_eq!(moment_words(now + 4 * hour + 40 * 60_000, now, 0), "at 18:40");
        // Three hours ahead of UTC, the same moment is 21:40, and 23:00 UTC is already tomorrow.
        assert_eq!(moment_words(now + 4 * hour + 40 * 60_000, now, 180), "at 21:40");
        assert_eq!(moment_words(now + 9 * hour, now, 180), "tomorrow at 02:00");
        assert_eq!(moment_words(now + 19 * hour, now, 0), "tomorrow at 09:00");
        assert_eq!(moment_words(now + 43 * hour, now, 0), "on Tuesday at 09:00");
        assert_eq!(moment_words(now + 9 * 24 * hour, now, 0), "in 9 days, at 14:00");
    }
}
