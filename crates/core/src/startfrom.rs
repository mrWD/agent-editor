//! What a new task starts from. The usual is a branch of its own, made from what the project has
//! checked out. A task may instead go on with work that is under way: an open merge request of the
//! project's repository, or a branch that is there already, in the project's folder or on its
//! remote. Such a task works on that very branch, in a working copy of its own, and a request is
//! its own from the first moment: the editor finds the request of a task by the task's branch. A
//! branch that has an open request goes on with that request.
//!
//! One branch cannot be open in two working copies at once. A branch an open task works on is not
//! opened a second time: that task is named instead, to go on there. A race that starts from a
//! request or a branch gives each of its agents a branch of its own made from it.
//!
//! When the user says nothing of what to do, the agent is told to go on with the request, with
//! its title and description, or with the branch, with its last commit.

use crate::git;
use crate::hosts::{RequestBranch, remote_of};
use crate::integrations::going_on_note;
use crate::store::TaskRow;
use crate::tasks::{Manager, OnBranch, TaskInfo};
use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

/// How long the remote has to give what it has before the branches are listed as they were known.
const FETCH_PATIENCE: Duration = Duration::from_secs(20);

/// What a task goes on with, as the interface sends it: `{ "request": 128 }` or `{ "branch": "feat/pages" }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StartFrom {
    /// An open request of the project's repository, by its number.
    Request(u64),
    /// A branch of the project, here or on its remote, by its name.
    Branch(String),
}

impl StartFrom {
    /// Reads what a command says a task starts from: nothing, which is a branch of its own as ever, or one of the two.
    pub fn of(params: &Value) -> Result<Option<Self>> {
        match params.get("from") {
            None | Some(Value::Null) => Ok(None),
            Some(from) => serde_json::from_value(from.clone())
                .map(Some)
                .map_err(|_| anyhow!("A task starts from {{ \"request\": <number> }} or {{ \"branch\": <name> }}")),
        }
    }
}

/// What a request or a branch becomes for a new task: the branch it is on, and the first message to its agent.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Start {
    pub on: OnBranch,
    pub text: String,
}

/// An open request, listed for a new task to start from, with the open task that is on its branch.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RequestRow {
    #[serde(flatten)]
    request: RequestBranch,
    task_id: Option<String>,
}

/// A branch, listed for a new task to start from: with the open task that is on it, or else the
/// folder that has it checked out, where one does. Neither can be opened a second time.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BranchRow {
    #[serde(flatten)]
    tip: git::BranchTip,
    task_id: Option<String>,
    open_in: Option<String>,
}

/// What tells the agent of a race where it starts: from the work on a branch, on a branch of its own.
fn apart_note(place: &str) -> String {
    format!(
        "\n\nThe work on this is {place}. You start from what is committed there, in a copy of the code of your own \
         and on a branch of your own: other agents start from the same place, and one result is kept."
    )
}

/// The first message of a task that goes on with a request: what the user said, or else the
/// request's title and description; then where the work is.
pub(crate) fn request_text(request: &RequestBranch, said: &str, apart: bool) -> String {
    let mut text = match said.trim() {
        "" => {
            let mut text = format!("Go on with {}: {}", request.name, request.title.trim());
            let body = request.body.trim();
            if !body.is_empty() {
                text.push_str(&format!("\n\n{body}"));
            }
            text
        }
        said => said.to_string(),
    };
    text.push_str(&if apart {
        apart_note(&format!("in {} ({}), on its branch `{}`", request.name, request.url, request.branch))
    } else {
        going_on_note(request)
    });
    text
}

/// The first message of a task that goes on with a branch: what the user said, or else the
/// branch and its last commit; then where the work is.
pub(crate) fn branch_text(branch: &str, last: Option<&str>, said: &str, apart: bool) -> String {
    let mut text = match said.trim() {
        "" => {
            let mut text = format!("Go on with the branch {branch}");
            if let Some(last) = last.map(str::trim).filter(|last| !last.is_empty()) {
                text.push_str(&format!("\n\nIts last commit: {last}"));
            }
            text
        }
        said => said.to_string(),
    };
    text.push_str(&if apart {
        apart_note(&format!("on the branch `{branch}`"))
    } else {
        format!(
            "\n\nThe work on this is on the branch `{branch}`: you are on that branch, and what is committed there \
             already is part of this task."
        )
    });
    text
}

/// Why a branch is not opened for a new task: an open task works on it.
fn taken_words(task: &TaskRow, branch: &str) -> String {
    format!(
        "The task “{}” works on {branch} already. Open it to go on there: one branch cannot be open in two copies of the code.",
        task.title
    )
}

impl Manager {
    /// The open task of a project that works on a branch, if one does.
    pub(crate) fn task_on_branch(&self, project_id: &str, branch: &str) -> Option<TaskRow> {
        let tasks = self.store().tasks().ok()?;
        tasks.into_iter().find(|task| task.project_id == project_id && task.branch.as_deref() == Some(branch))
    }

    /// The open requests of a project's repository a new task can start from, the latest changed
    /// first, each with the open task that is on its branch. A host that cannot be asked is said
    /// as a problem, in words. Asks the host: call it from `spawn_blocking`.
    pub fn requests_to_start_from(&self, project_id: &str) -> Result<Value> {
        let project = self.store().project(project_id)?;
        let Some(remote) = remote_of(Path::new(&project.path)) else {
            return Ok(json!({ "host": null, "requests": [], "problem": null }));
        };
        let host = json!({
            "kind": remote.kind,
            "name": remote.kind.name(),
            "word": remote.kind.request_word(),
            "slug": remote.slug,
        });
        let tasks: Vec<TaskRow> =
            self.store().tasks()?.into_iter().filter(|task| task.project_id == project_id).collect();
        let (rows, problem) = match self.hosts.open_requests(&remote) {
            Ok(found) => {
                let rows: Vec<RequestRow> = found
                    .into_iter()
                    .map(|request| RequestRow {
                        task_id: tasks
                            .iter()
                            .find(|task| request.own && task.branch.as_deref() == Some(request.branch.as_str()))
                            .map(|task| task.id.clone()),
                        request,
                    })
                    .collect();
                (rows, None)
            }
            Err(error) => (Vec::new(), Some(format!("{:#}", crate::hosts::said_plainly(&remote, error)))),
        };
        Ok(json!({ "host": host, "requests": rows, "problem": problem }))
    }

    /// The branches of a project a new task can start from: its own and its remote's, fetched
    /// first, the latest committed to first. Each says the open task that works on it, or else the
    /// folder that has it checked out. A fetch that fails leaves the branches as they were known,
    /// and says why.
    pub async fn branches_to_start_from(&self, project_id: &str) -> Result<Value> {
        let project = self.store().project(project_id)?;
        let folder = PathBuf::from(&project.path);
        if !git::is_repo_with_commits(&folder).await {
            return Ok(json!({ "git": false, "remote": null, "current": null, "branches": [], "problem": null }));
        }
        let remote = git::remote_name(&folder).await;
        let problem = match &remote {
            Some(remote) => git::fetch_all(&folder, remote, FETCH_PATIENCE)
                .await
                .map(|said| format!("What {remote} has could not be fetched, so its branches are as this computer last knew them. git said: {said}")),
            None => None,
        };
        let tips = git::branch_tips(&folder, remote.as_deref()).await?;
        let copies = crate::byhand::worktrees_of(&folder).await;
        let tasks: Vec<TaskRow> =
            self.store().tasks()?.into_iter().filter(|task| task.project_id == project_id).collect();
        let rows: Vec<BranchRow> = tips
            .into_iter()
            .map(|tip| {
                let task_id = tasks
                    .iter()
                    .find(|task| task.branch.as_deref() == Some(tip.name.as_str()))
                    .map(|task| task.id.clone());
                let open_in = copies
                    .iter()
                    .find(|copy| task_id.is_none() && copy.branch.as_deref() == Some(tip.name.as_str()))
                    .map(|copy| copy.path.clone());
                BranchRow { tip, task_id, open_in }
            })
            .collect();
        Ok(json!({
            "git": true,
            "remote": remote,
            "current": git::current_branch(&folder).await,
            "folder": project.path,
            "branches": rows,
            "problem": problem,
        }))
    }

    /// An open request of the repository whose branch is `branch`, when the project is on a host
    /// that says so. Not being told is no reason to stop a task: it is then taken that there is none.
    async fn open_request_of_branch(
        self: &Arc<Self>,
        project_id: &str,
        folder: &Path,
        branch: &str,
    ) -> Option<RequestBranch> {
        let remote = remote_of(folder)?;
        let (hosts, asked) = (self.hosts.clone(), branch.to_string());
        let found = tokio::task::spawn_blocking(move || hosts.request(&remote, &asked)).await.ok()?;
        let number = match found {
            Ok(Some(request)) if request.state == "open" => request.number,
            Ok(_) => return None,
            Err(error) => {
                tracing::debug!("Could not ask for the request of {branch}: {error:#}");
                return None;
            }
        };
        self.request_to_go_on(project_id, number).await.ok().filter(|request| request.branch == branch)
    }

    /// What a task that goes on with a request or a branch is on, and what its agent is told
    /// first: what the user `said`, or when nothing, what the request or the branch is about. A
    /// branch that has an open request goes on with that request. With `apart`, for a race, the
    /// task gets a branch of its own made from that branch.
    pub(crate) async fn start_point(
        self: &Arc<Self>,
        project_id: &str,
        said: &str,
        from: &StartFrom,
        apart: bool,
    ) -> Result<Start> {
        let on_request = |request: RequestBranch| Start {
            text: request_text(&request, said, apart),
            on: OnBranch {
                base: Some(request.base.clone()).filter(|base| !base.is_empty()),
                branch: request.branch,
                apart,
            },
        };
        match from {
            StartFrom::Request(number) => Ok(on_request(self.request_to_go_on(project_id, *number).await?)),
            StartFrom::Branch(branch) => {
                let branch = branch.trim();
                let project = self.store().project(project_id)?;
                let folder = PathBuf::from(&project.path);
                if !git::is_repo_with_commits(&folder).await {
                    bail!("This project's folder is not a git repository with commits: it has no branch to go on with");
                }
                if !git::is_branch_name(&folder, branch).await {
                    bail!("“{branch}” is not the name of a branch");
                }
                if let Some(request) = self.open_request_of_branch(project_id, &folder, branch).await {
                    return Ok(on_request(request));
                }
                let last = git::last_subject(&folder, branch).await;
                Ok(Start {
                    on: OnBranch { branch: branch.to_string(), base: None, apart },
                    text: branch_text(branch, last.as_deref(), said, apart),
                })
            }
        }
    }

    /// Starts a task that goes on with an open request or with a branch that is there already,
    /// on that branch. What the user said may be empty: the agent is then told to go on with it.
    /// Refused, with the task named, when an open task works on that branch already.
    pub async fn start_from(
        self: &Arc<Self>,
        project_id: &str,
        agent_id: &str,
        said: &str,
        choices: &[(String, String)],
        from: &StartFrom,
    ) -> Result<TaskInfo> {
        // Before the host is asked: the branch of a request is known only from it, a branch by its name.
        if let StartFrom::Branch(branch) = from
            && let Some(task) = self.task_on_branch(project_id, branch.trim())
        {
            bail!("{}", taken_words(&task, branch.trim()));
        }
        let start = self.start_point(project_id, said, from, false).await?;
        if let Some(task) = self.task_on_branch(project_id, &start.on.branch) {
            bail!("{}", taken_words(&task, &start.on.branch));
        }
        self.create_on(project_id, agent_id, &start.text, None, choices, Some(start.on)).await
    }
}

/// The commands of the new task's "start from", as the interface sends them.
pub async fn command(manager: &Arc<Manager>, method: &str, params: &Value) -> Result<Value> {
    let project_id = params
        .get("projectId")
        .and_then(Value::as_str)
        .ok_or_else(|| anyhow!("Missing parameter: projectId"))?
        .to_string();
    match method {
        "projects.requests" => {
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.requests_to_start_from(&project_id)).await?
        }
        "projects.branches" => manager.branches_to_start_from(&project_id).await,
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(body: &str) -> RequestBranch {
        RequestBranch {
            number: 128,
            name: "PR #128".into(),
            title: "Allow six attempts ".into(),
            url: "https://github.com/x/shop/pull/128".into(),
            state: "open",
            draft: false,
            branch: "feat/six-attempts".into(),
            base: "main".into(),
            own: true,
            author: "ann".into(),
            updated_at: 0,
            body: body.into(),
        }
    }

    #[test]
    fn a_task_on_a_request_is_told_its_title_and_description_when_the_user_said_nothing() {
        let note = "\n\nThe work on this goes on in PR #128 (https://github.com/x/shop/pull/128), on its branch \
                    `feat/six-attempts`: you are on that branch, and what is committed there already is part of this task.";
        assert_eq!(
            request_text(&request("Six a minute.\n"), "  ", false),
            format!("Go on with PR #128: Allow six attempts\n\nSix a minute.{note}")
        );
        assert_eq!(request_text(&request(""), "", false), format!("Go on with PR #128: Allow six attempts{note}"));
        // What the user said comes first, in place of the request's own words.
        assert_eq!(
            request_text(&request("Six a minute."), " Answer the review\n", false),
            format!("Answer the review{note}")
        );
        // An entrant of a race starts from there, apart.
        let apart = request_text(&request(""), "", true);
        assert!(
            apart.ends_with(
                "The work on this is in PR #128 (https://github.com/x/shop/pull/128), on its branch `feat/six-attempts`. \
                 You start from what is committed there, in a copy of the code of your own and on a branch of your own: \
                 other agents start from the same place, and one result is kept."
            ),
            "{apart}"
        );
    }

    #[test]
    fn a_task_on_a_branch_is_told_its_last_commit_when_the_user_said_nothing() {
        let note = "\n\nThe work on this is on the branch `feat/pages`: you are on that branch, and what is committed \
                    there already is part of this task.";
        assert_eq!(
            branch_text("feat/pages", Some("Pages of fifty"), "", false),
            format!("Go on with the branch feat/pages\n\nIts last commit: Pages of fifty{note}")
        );
        assert_eq!(branch_text("feat/pages", None, "", false), format!("Go on with the branch feat/pages{note}"));
        assert_eq!(branch_text("feat/pages", Some("x"), "Add tests", false), format!("Add tests{note}"));
        assert!(branch_text("feat/pages", None, "", true).ends_with("one result is kept."));
    }

    #[test]
    fn what_a_task_starts_from_is_read_from_the_command() {
        assert_eq!(StartFrom::of(&json!({})).unwrap(), None);
        assert_eq!(StartFrom::of(&json!({ "from": null })).unwrap(), None);
        assert_eq!(StartFrom::of(&json!({ "from": { "request": 128 } })).unwrap(), Some(StartFrom::Request(128)));
        assert_eq!(
            StartFrom::of(&json!({ "from": { "branch": "feat/pages" } })).unwrap(),
            Some(StartFrom::Branch("feat/pages".into()))
        );
        assert!(StartFrom::of(&json!({ "from": { "tag": "v1" } })).is_err());
        assert!(StartFrom::of(&json!({ "from": { "request": "x" } })).is_err());
    }
}
