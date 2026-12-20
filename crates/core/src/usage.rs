//! What the agents cost and how close they are to their limits, and handing
//! a task from one agent to another.
//!
//! Agents report, with their answers, how much of the context is in use and
//! what the session has cost so far. The core keeps those notes with the
//! task's events; here they are added up. Nothing is estimated: an agent that
//! reports no cost shows none.

use crate::tasks::{Manager, TaskInfo, TaskState, now_ms};
use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::sync::Arc;

#[derive(Default, Clone)]
struct Spent {
    today: f64,
    week: f64,
    total: f64,
}

impl Spent {
    fn add(&mut self, amount: f64, at: u64, day_start: u64, week_start: u64) {
        self.total += amount;
        if at >= week_start {
            self.week += amount;
        }
        if at >= day_start {
            self.today += amount;
        }
    }
}

/// What one task cost, and what each agent that worked on it spent, in the order they came.
struct TaskSpent {
    spent: Spent,
    agents: Vec<(String, Spent)>,
    title: String,
    project_id: String,
    archived: bool,
}

fn round(amount: f64) -> f64 {
    (amount * 10_000.0).round() / 10_000.0
}

/// Whether a note an agent left about its limits says it can do no more for now: a window
/// it was refused in, that has not reset yet at `now`. When the note says when that is, the
/// moment the last such window resets, in milliseconds. An agent that goes on with extra
/// usage was not stopped. The note is Claude's (`_claude/rateLimit`): either one window,
/// `{ status, resetsAt, rateLimitType, utilization }`, or several under `unifiedWindows`.
pub(crate) fn refused_until(limit: &Value, now: u64) -> Option<Option<u64>> {
    let refused = |window: &Value| -> Option<Option<u64>> {
        let status = window["status"].as_str()?;
        if matches!(status, "allowed" | "allowed_warning") || window["isUsingOverage"] == true {
            return None;
        }
        // The agent gives the moment in seconds.
        let resets = window["resetsAt"].as_f64().map(|seconds| (seconds * 1000.0) as u64);
        if resets.is_some_and(|at| at <= now) {
            return None;
        }
        Some(resets)
    };
    let mut found: Vec<Option<u64>> = limit["unifiedWindows"]
        .as_object()
        .map(|windows| windows.values().filter_map(refused).collect())
        .unwrap_or_default();
    found.extend(refused(limit));
    if found.is_empty() {
        return None;
    }
    // Work goes on only once every window it was refused in has reset; when one of them does not say when, nobody knows.
    Some(found.iter().copied().collect::<Option<Vec<u64>>>().and_then(|all| all.into_iter().max()))
}

impl Manager {
    /// Cost by agent and by task, and what each agent last said about its limits.
    /// `day_start` and `week_start` are moments in milliseconds: the interface
    /// knows where the user's day begins, the core does not.
    pub fn usage_summary(&self, day_start: u64, week_start: u64) -> Result<Value> {
        let mut by_agent: HashMap<String, Spent> = HashMap::new();
        let mut by_task: BTreeMap<String, TaskSpent> = BTreeMap::new();
        let mut limits: HashMap<String, (u64, Value)> = HashMap::new();
        // The last note on usage in each task's own conversation: by which agent, what it said
        // about its limits, if anything, and when.
        let mut last_note: HashMap<String, (String, Option<Value>, u64)> = HashMap::new();
        let mut currency = "USD".to_string();

        // A session's cost only grows, and a new session counts from zero again.
        // So what was spent is the sum of the steps up, each at its own moment.
        let mut last: HashMap<String, f64> = HashMap::new();
        let mut agent_of: HashMap<String, String> = HashMap::new();
        for row in self.store().usage_events()? {
            let event = &row.body;
            // Each conversation has sessions of its own: the task's own, and every chat beside it.
            let talk = row.chat_id.as_ref().unwrap_or(&row.task_id);
            if event["type"] == "agent_started" {
                if let Some(agent) = event["agentId"].as_str() {
                    agent_of.insert(talk.clone(), agent.to_string());
                }
                // An agent that picked its session up may go on counting where it was, or from zero.
                // Any other start is a new session, by this agent or the one the task was handed to:
                // it counts from zero, even when its first note says as much as the old one's last.
                if event["loaded"] != true {
                    last.remove(talk);
                }
                continue;
            }
            if event["type"] == "error" {
                // A turn a limit refused before the agent had any usage to tell ends with an error that
                // names the window (see `limits::refusal_of`): that is what the agent said of its limits.
                let Some(limit) = event.get("limit").filter(|limit| limit.is_object()) else { continue };
                let agent = agent_of.get(talk).cloned().unwrap_or_else(|| row.agent_id.clone());
                limits.insert(agent.clone(), (row.at, limit.clone()));
                if row.chat_id.is_none() {
                    last_note.insert(row.task_id.clone(), (agent, Some(limit.clone()), row.at));
                }
                continue;
            }
            let update = &event["update"];
            let agent = agent_of.get(talk).cloned().unwrap_or_else(|| row.agent_id.clone());
            let limit = update.pointer("/_meta/_claude~1rateLimit").filter(|limit| limit.is_object());
            if let Some(limit) = limit {
                limits.insert(agent.clone(), (row.at, limit.clone()));
            }
            if row.chat_id.is_none() {
                last_note.insert(row.task_id.clone(), (agent.clone(), limit.cloned(), row.at));
            }
            let Some(amount) = update.pointer("/cost/amount").and_then(Value::as_f64) else { continue };
            if let Some(name) = update.pointer("/cost/currency").and_then(Value::as_str) {
                currency = name.to_string();
            }
            let before = last.insert(talk.clone(), amount).unwrap_or(0.0);
            let step = if amount >= before { amount - before } else { amount };
            if step <= 0.0 {
                continue;
            }
            by_agent.entry(agent.clone()).or_default().add(step, row.at, day_start, week_start);
            let task = by_task.entry(row.task_id.clone()).or_insert_with(|| TaskSpent {
                spent: Spent::default(),
                agents: Vec::new(),
                title: row.title.clone(),
                project_id: row.project_id.clone(),
                archived: row.archived,
            });
            task.spent.add(step, row.at, day_start, week_start);
            match task.agents.iter_mut().find(|(id, _)| *id == agent) {
                Some((_, spent)) => spent.add(step, row.at, day_start, week_start),
                None => {
                    let mut spent = Spent::default();
                    spent.add(step, row.at, day_start, week_start);
                    task.agents.push((agent, spent));
                }
            }
        }

        let live = self.list()?;
        let races = self.races_by_agent()?;
        // A task its agent's limit stopped: the last thing the agent said in it was that it was
        // refused, the window has not reset yet, the task still has that agent and is not at work.
        // Any later answer of an agent in the task leaves a later note, and the question is gone.
        let now = now_ms();
        let mut stopped: HashMap<String, Vec<Value>> = HashMap::new();
        for task in &live {
            if matches!(task.state, TaskState::Running | TaskState::WaitingPermission) {
                continue;
            }
            let Some((agent, Some(limit), at)) = last_note.get(&task.row.id) else { continue };
            if *agent != task.row.agent_id {
                continue;
            }
            if let Some(resets) = refused_until(limit, now) {
                stopped.entry(agent.clone()).or_default().push(json!({
                    "taskId": task.row.id, "title": task.row.title, "projectId": task.row.project_id,
                    "at": at, "resetsAt": resets,
                }));
            }
        }
        for tasks in stopped.values_mut() {
            tasks.sort_by_key(|task| task["at"].as_u64());
        }
        let waiting = self.limit_waiting(&live);
        let agents: Vec<Value> = self
            .registry()
            .list()
            .iter()
            .map(|agent| {
                let spent = by_agent.get(&agent.id).cloned().unwrap_or_default();
                let mine: Vec<&TaskInfo> = live.iter().filter(|task| task.row.agent_id == agent.id).collect();
                let working = mine
                    .iter()
                    .filter(|t| matches!(t.state, TaskState::Running | TaskState::WaitingPermission))
                    .count();
                json!({
                    "id": agent.id,
                    "name": agent.name,
                    "short": agent.short,
                    "vendor": agent.vendor,
                    "available": agent.available,
                    "note": agent.note,
                    "spendsTokens": agent.spends_tokens,
                    "tasks": mine.len(),
                    "working": working,
                    "today": round(spent.today),
                    "week": round(spent.week),
                    "total": round(spent.total),
                    // What the agent itself last said about its limits, and when. Shown as it is.
                    "limit": limits.get(&agent.id).map(|(at, limit)| json!({ "at": at, "info": limit })),
                    // Its tasks that its limit stopped, the earliest first.
                    "stopped": stopped.get(&agent.id).cloned().unwrap_or_default(),
                    // What is done by itself when it hits its limit, what that did lately, and the
                    // tasks that wait for its limit to reset by that rule (see `limits`).
                    "onLimit": self.on_limit(&agent.id),
                    "ruleDid": self.limit_did(&agent.id),
                    "waiting": waiting.get(&agent.id).cloned().unwrap_or_default(),
                    // The decided races it ran in, and how many of them it won.
                    "racesRun": races.get(&agent.id).map_or(0, |(run, _)| *run),
                    "racesWon": races.get(&agent.id).map_or(0, |(_, won)| *won),
                })
            })
            .collect();
        let mut tasks: Vec<Value> = by_task
            .into_iter()
            .filter(|(_, task)| task.spent.today > 0.0)
            .map(|(id, task)| {
                let names: Vec<&String> = task.agents.iter().map(|(agent, _)| agent).collect();
                // What each agent spent on it today: a task handed over is paid by both.
                let today_by: serde_json::Map<String, Value> =
                    task.agents.iter().map(|(agent, spent)| (agent.clone(), json!(round(spent.today)))).collect();
                json!({ "taskId": id, "title": task.title, "projectId": task.project_id, "agents": names,
                        "todayBy": today_by, "today": round(task.spent.today), "total": round(task.spent.total),
                        "archived": task.archived })
            })
            .collect();
        tasks
            .sort_by(|a, b| b["today"].as_f64().partial_cmp(&a["today"].as_f64()).unwrap_or(std::cmp::Ordering::Equal));
        let today: f64 = by_agent.values().map(|spent| spent.today).sum();

        Ok(json!({
            "agents": agents,
            "tasks": tasks,
            "today": round(today),
            "currency": currency,
            "budget": self.budget(),
        }))
    }

    /// The user's daily budget: how much, and whether to ask before a new task once it is spent.
    pub fn budget(&self) -> Value {
        let daily = self.store().setting("budget.daily").ok().flatten().and_then(|text| text.parse::<f64>().ok());
        let ask = self.store().setting("budget.ask").ok().flatten().is_none_or(|text| text != "0");
        json!({ "daily": daily, "ask": ask })
    }

    pub fn set_budget(&self, daily: Option<Option<f64>>, ask: Option<bool>) -> Result<()> {
        if let Some(daily) = daily {
            if daily.is_some_and(|amount| !amount.is_finite() || amount < 0.0) {
                bail!("A budget is a number of dollars, zero or more");
            }
            self.store().set_setting("budget.daily", daily.map(|amount| amount.to_string()).as_deref())?;
        }
        if let Some(ask) = ask {
            self.store().set_setting("budget.ask", Some(if ask { "1" } else { "0" }))?;
        }
        self.broadcast("usage.changed", json!({}));
        Ok(())
    }

    /// Hands a task from its agent to another one. The new agent has none of
    /// the old one's memory, so with the user's next message it is told what
    /// was said so far: this is how agents of different makers share a task.
    pub async fn switch_agent(self: &Arc<Self>, task_id: &str, agent_id: &str) -> Result<TaskInfo> {
        let task = self.store().task(task_id)?;
        if task.agent_id == agent_id {
            return self.task(task_id);
        }
        let Some(agent) = self.registry().get(agent_id).cloned() else { bail!("No such agent: {agent_id}") };
        if !agent.available {
            bail!(
                "{} is not available on this computer{}",
                agent.name,
                agent.note.map(|n| format!(": {n}")).unwrap_or_default()
            );
        }
        if matches!(self.state_of(task_id), TaskState::Running | TaskState::WaitingPermission) {
            bail!("The agent is working. Stop its turn first, then hand the task over.");
        }
        self.stop_agent_and_wait(task_id).await?;
        self.store().set_task_agent(task_id, agent_id)?;
        // Another agent goes on with it: the old one's reset is nothing to wait for.
        self.limit_wait_forget(task_id);
        let from = match self.registry().get(&task.agent_id) {
            Some(agent) => agent.name.clone(),
            // A task that was worked on by hand had nobody to take it from.
            None if task.agent_id == crate::byhand::BY_HAND => "nobody".to_string(),
            None => task.agent_id.clone(),
        };
        self.emit(
            task_id,
            json!({ "type": "agent_switched", "from": task.agent_id, "fromName": from, "to": agent.id, "toName": agent.name }),
        );
        let info = self.task(task_id)?;
        self.broadcast("task.updated", json!(info));
        Ok(info)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_limit_stops_work_while_a_window_refuses_and_has_not_reset() {
        let now = 1_000_000;
        // One window, as Claude tells it: refused until a moment in seconds.
        let refused =
            json!({ "status": "rejected", "rateLimitType": "five_hour", "resetsAt": 1_500, "utilization": 1.0 });
        assert_eq!(refused_until(&refused, now), Some(Some(1_500_000)));
        // Near the limit, or within it, nothing is stopped.
        assert_eq!(refused_until(&json!({ "status": "allowed_warning", "utilization": 0.84 }), now), None);
        assert_eq!(refused_until(&json!({ "status": "allowed" }), now), None);
        // A window that reset already stops nothing any more; one that does not say when stops until further notice.
        assert_eq!(refused_until(&json!({ "status": "rejected", "resetsAt": 900 }), now), None);
        assert_eq!(refused_until(&json!({ "status": "rejected" }), now), Some(None));
        // Going on with extra usage is going on.
        assert_eq!(refused_until(&json!({ "status": "rejected", "isUsingOverage": true }), now), None);
        // A note says nothing of a status: nothing is guessed.
        assert_eq!(refused_until(&json!({ "utilization": 1.0 }), now), None);

        // Several windows: work goes on once the last refusing one has reset.
        let windows = json!({ "unifiedWindows": {
            "five_hour": { "status": "rejected", "resetsAt": 1_200 },
            "seven_day": { "status": "rejected", "resetsAt": 4_000 },
            "seven_day_opus": { "status": "allowed", "resetsAt": 9_000 },
        } });
        assert_eq!(refused_until(&windows, now), Some(Some(4_000_000)));
        assert_eq!(refused_until(&windows, 4_000_000), None);
        let unknown = json!({ "unifiedWindows": {
            "five_hour": { "status": "rejected", "resetsAt": 1_200 },
            "seven_day": { "status": "rejected" },
        } });
        assert_eq!(refused_until(&unknown, now), Some(None));
    }
}
