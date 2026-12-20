//! Tasks nobody but the user works on.
//!
//! A task usually has an agent. One that is opened "by hand" has none: no agent
//! process is started for it and nothing is sent to a model. It is a folder to
//! work in with the editor, the terminal and the Changes view, and it can be
//! handed to an agent later, like a task is handed from one agent to another.
//!
//! Where such a task works is the user's choice:
//!
//! - the project's folder as it is, with git or without;
//! - a working copy of its own on a new branch, as a task with an agent gets;
//! - a working copy the project has already, made with `git worktree` outside the editor.
//!
//! The editor removes only working copies it made itself (see `clean_up`), so
//! the project's folder and the user's own working copies are never touched by
//! finishing such a task.

use crate::git;
use crate::store::TaskRow;
use crate::tasks::{Manager, TaskInfo, TaskState, now_ms};
use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// What stands in a task for its agent when it has none.
pub const BY_HAND: &str = "hand";

/// Where a task that is opened by hand works.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Place {
    /// The project's folder itself, as it is.
    Folder,
    /// A working copy of its own on a new branch. With a name, that is the branch's name;
    /// without one, the name is made from the task's title, as for a task with an agent.
    NewBranch(Option<String>),
    /// A working copy the project has already, by its folder.
    Worktree(String),
}

/// A working copy of a project, as `git worktree list` knows it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    pub path: String,
    /// The branch it is on; `None` when it is on no branch.
    pub branch: Option<String>,
}

/// Where the work of a project can be done by hand.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Places {
    /// Whether the project's folder is a git repository with commits: only then are there branches and working copies.
    pub git: bool,
    /// The branch the project's folder is on.
    pub branch: Option<String>,
    /// The working copies the project has besides its own folder and those the editor made for its tasks.
    pub worktrees: Vec<Worktree>,
}

/// Reads what `git worktree list --porcelain` printed: one block of lines for each working copy.
fn worktrees_in(listed: &str) -> Vec<Worktree> {
    let mut found = Vec::new();
    for block in listed.split("\n\n") {
        let mut path = None;
        let mut branch = None;
        let mut bare = false;
        for line in block.lines() {
            if let Some(dir) = line.strip_prefix("worktree ") {
                path = Some(dir.to_string());
            } else if let Some(name) = line.strip_prefix("branch ") {
                branch = Some(name.strip_prefix("refs/heads/").unwrap_or(name).to_string());
            } else if line == "bare" {
                bare = true;
            }
        }
        // A bare repository has no files to work on.
        if let (Some(path), false) = (path, bare) {
            found.push(Worktree { path, branch });
        }
    }
    found
}

/// The working copies of a repository, its own folder first.
pub(crate) async fn worktrees_of(repo: &Path) -> Vec<Worktree> {
    let listed = tokio::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["worktree", "list", "--porcelain"])
        .output()
        .await;
    match listed {
        Ok(output) if output.status.success() => worktrees_in(&String::from_utf8_lossy(&output.stdout)),
        _ => Vec::new(),
    }
}

/// The same folder, however each side spells it.
fn same_folder(one: &Path, other: &Path) -> bool {
    match (crate::paths::real_path(one), crate::paths::real_path(other)) {
        (Ok(one), Ok(other)) => one == other,
        _ => one == other,
    }
}

impl Manager {
    /// Whether nobody but the user works on a task.
    pub fn is_by_hand(&self, task_id: &str) -> bool {
        self.store().task(task_id).is_ok_and(|task| task.agent_id == BY_HAND)
    }

    /// Where the work of a project can be done by hand: its folder, and for a git repository the
    /// working copies it has already.
    pub async fn places(&self, project_id: &str) -> Result<Places> {
        let project = self.store().project(project_id)?;
        let folder = PathBuf::from(&project.path);
        if !git::is_repo_with_commits(&folder).await {
            return Ok(Places { git: false, branch: None, worktrees: Vec::new() });
        }
        let own = self.data_root().join("worktrees");
        let worktrees = worktrees_of(&folder)
            .await
            .into_iter()
            // The project's folder is offered by itself, and what the editor made belongs to a task that is there already.
            .filter(|copy| !same_folder(Path::new(&copy.path), &folder) && !Path::new(&copy.path).starts_with(&own))
            .filter(|copy| Path::new(&copy.path).is_dir())
            .collect();
        Ok(Places { git: true, branch: git::current_branch(&folder).await, worktrees })
    }

    /// Opens a task to be worked on by hand. No agent is started and nothing is sent anywhere.
    /// A place that is open by hand already is not opened twice: its task is given back.
    pub async fn open_by_hand(self: &Arc<Self>, project_id: &str, title: &str, place: Place) -> Result<TaskInfo> {
        let project = self.store().project(project_id)?;
        let folder = PathBuf::from(&project.path);
        if !folder.is_dir() {
            bail!("The project's folder is gone: {}", project.path);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let title = title.trim();
        let with_git = git::is_repo_with_commits(&folder).await;

        let (cwd, branch, base_branch) = match &place {
            Place::Folder => {
                let branch = if with_git { git::current_branch(&folder).await } else { None };
                (folder.clone(), branch, None)
            }
            Place::NewBranch(_) if !with_git => bail!(
                "This project's folder is not a git repository with commits, so there is no branch to start a new one from. Open the folder itself."
            ),
            Place::NewBranch(None) => {
                if title.is_empty() {
                    bail!("Name the new branch, or say what you are going to do: the branch is named after it.");
                }
                self.prepare_folder(&project, &id, title, None).await?
            }
            Place::NewBranch(Some(name)) => {
                let name = name.trim();
                let valid = tokio::process::Command::new("git")
                    .args(["check-ref-format", "--branch", name])
                    .output()
                    .await
                    .is_ok_and(|output| output.status.success());
                if name.is_empty() || !valid {
                    bail!("\"{name}\" cannot be the name of a branch.");
                }
                let dir = self
                    .data_root()
                    .join("worktrees")
                    .join(format!("{}-{}", git::slug(&project.name), &project.id[..4]))
                    .join(format!("{}-{}", git::slug(name), &id[..4]));
                // The new branch starts from whatever the project has checked out now.
                let base = git::current_branch(&folder).await;
                git::add_worktree(&folder, &dir, name).await?;
                (dir, Some(name.to_string()), base)
            }
            Place::Worktree(path) => {
                // Only a working copy git itself lists for this project: not any folder that was named.
                let copies = worktrees_of(&folder).await;
                let Some(copy) = copies.iter().find(|copy| same_folder(Path::new(&copy.path), Path::new(path))) else {
                    bail!("{path} is not a working copy of this project.");
                };
                let dir = crate::paths::real_path(Path::new(&copy.path))
                    .with_context(|| format!("The working copy is gone: {}", copy.path))?;
                let base = git::current_branch(&folder).await.filter(|base| Some(base) != copy.branch.as_ref());
                (dir, copy.branch.clone(), base)
            }
        };

        // The same place opened again is the task that is there.
        let cwd_text = cwd.to_string_lossy().into_owned();
        if let Some(there) =
            self.store().tasks()?.into_iter().find(|task| task.agent_id == BY_HAND && task.cwd == cwd_text)
        {
            return self.task(&there.id);
        }

        let title = if !title.is_empty() {
            title.to_string()
        } else {
            match &branch {
                Some(branch) => format!("By hand on {branch}"),
                None => format!("By hand in {}", project.name),
            }
        };
        let row = TaskRow {
            id: id.clone(),
            project_id: project.id.clone(),
            title,
            agent_id: BY_HAND.to_string(),
            cwd: cwd_text,
            branch,
            base_branch,
            issue: None,
            agent_session: None,
            created_at: now_ms(),
            seen_seq: -1,
        };
        self.store().insert_task(&row)?;
        self.broadcast(
            "task.created",
            json!(TaskInfo { row: row.clone(), state: TaskState::Asleep, config: None, race: None }),
        );
        // The first line of its history says what it is: whoever reads it later, a person or an
        // agent the task is handed to, knows that nothing here was done by an agent.
        self.emit(
            &id,
            json!({
                "type": "tracker",
                "text": "This task was opened to be worked on by hand. No agent was started for it."
            }),
        );
        self.task(&id)
    }

    /// Keeps the branch a task is said to be on in step with its folder, for a task that is
    /// worked on by hand: a branch changed in the terminal is the branch of the task from then on.
    /// The same goes for any task that works in the project's folder itself, where git was started
    /// after the task: that folder is the user's, and so is the branch it is on.
    pub(crate) fn follow_branch(&self, task_id: &str, now_on: Option<&str>) {
        let Ok(task) = self.store().task(task_id) else { return };
        let Some(now_on) = now_on else { return };
        if task.branch.as_deref() == Some(now_on) || task.branch.is_none() {
            return;
        }
        let in_the_folder = || self.store().project(&task.project_id).is_ok_and(|project| project.path == task.cwd);
        if task.agent_id != BY_HAND && !in_the_folder() {
            return;
        }
        if self.store().set_task_branch(task_id, now_on, task.base_branch.as_deref()).is_ok()
            && let Ok(info) = self.task(task_id)
        {
            self.broadcast("task.updated", json!(info));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_working_copies_git_lists_are_read() {
        let listed = "worktree /work/shop\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\n\
                      worktree /work/shop-login\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/feat/login\n\n\
                      worktree /work/shop-detached\nHEAD 3333333333333333333333333333333333333333\ndetached\n\n\
                      worktree /work/shop.git\nbare\n";
        assert_eq!(
            worktrees_in(listed),
            vec![
                Worktree { path: "/work/shop".into(), branch: Some("main".into()) },
                Worktree { path: "/work/shop-login".into(), branch: Some("feat/login".into()) },
                Worktree { path: "/work/shop-detached".into(), branch: None },
            ]
        );
        assert!(worktrees_in("").is_empty());
    }
}
