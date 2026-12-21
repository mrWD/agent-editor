//! A task moved to another project's folder. A task started in the backend can turn out to be
//! about the frontend: the user moves it there, and from then on it works in the frontend's
//! folder, on a branch of its own there. Its conversation goes with it; its agent starts
//! afresh in the new folder and is told what was said before, as after a hand-over.

use crate::git;
use crate::store::Project;
use crate::tasks::{Manager, TaskInfo, TaskState};
use anyhow::{Result, bail};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Whether a git command in `repo` succeeds.
async fn succeeds(repo: &Path, args: &[&str]) -> bool {
    tokio::process::Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .output()
        .await
        .is_ok_and(|output| output.status.success())
}

impl Manager {
    /// Where a task works in `project`. A task that comes back to a folder it was moved out of
    /// finds what it left there: its working copy, when that is still there, or its branch.
    /// Anywhere else it gets a working copy and a branch of its own, as a new task does.
    async fn place_in(
        &self,
        project: &Project,
        task_id: &str,
        title: &str,
    ) -> Result<(PathBuf, Option<String>, Option<String>)> {
        let repo = Path::new(&project.path);
        let slug = git::slug(title);
        let short = &task_id[..4];
        let branch = format!("task/{slug}-{short}");
        let dir = self
            .data_root()
            .join("worktrees")
            .join(format!("{}-{}", git::slug(&project.name), &project.id[..4]))
            .join(format!("{slug}-{short}"));
        let left = git::is_repo_with_commits(repo).await
            && succeeds(repo, &["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")]).await;
        if !left {
            return self.prepare_folder(project, task_id, title, None).await;
        }
        if !dir.is_dir() {
            git::add_worktree_on(repo, &dir, &branch).await?;
        }
        Ok((dir, Some(branch), git::current_branch(repo).await))
    }

    /// Moves a task to the folder of `project_id`. With `discard`, what was done in the old
    /// folder is thrown away: its working copy and its branch go, when the core made them. With
    /// `tell`, the agent is told at once where it is now and goes on working there.
    pub async fn move_task(
        self: &Arc<Self>,
        task_id: &str,
        project_id: &str,
        tell: bool,
        discard: bool,
    ) -> Result<TaskInfo> {
        let task = self.store().task(task_id)?;
        if task.project_id == project_id {
            bail!("The task is in that folder already");
        }
        if matches!(self.state_of(task_id), TaskState::Running | TaskState::WaitingPermission) {
            bail!("The agent is working. Stop its turn first, then move the task.");
        }
        let from = self.store().project(&task.project_id)?;
        let to = self.store().project(project_id)?;
        self.stop_agent_and_wait(task_id).await?;
        // The new place first: when it cannot be made, the task stays where it was, untouched.
        let (cwd, branch, base) = self.place_in(&to, task_id, &task.title).await?;

        // Only a working copy the core made itself is ever removed, never a project's own folder.
        let own_copy = Path::new(&task.cwd).starts_with(self.data_root().join("worktrees"));
        let thrown = discard && own_copy && task.branch.is_some();
        if thrown && let Some(old_branch) = &task.branch {
            crate::git::remove_worktree(Path::new(&from.path), Path::new(&task.cwd), old_branch).await;
            // Its checkpoints go with it: there is nothing left there to rewind.
            self.drop_checkpoints(Path::new(&from.path), task_id);
        }
        self.store().move_task(task_id, project_id, &cwd.to_string_lossy(), branch.as_deref(), base.as_deref())?;
        // What was known of the request of the old branch is of no use any more.
        self.remembered.requests.lock().unwrap().remove(task_id);

        let left = if thrown {
            format!("What was done in {} was thrown away.", from.name)
        } else {
            format!("What was done in {} stays there, in {}.", from.name, task.cwd)
        };
        let place = match &branch {
            Some(branch) => format!("{} ({}, on the branch {branch})", to.name, cwd.display()),
            None => format!("{} ({})", to.name, cwd.display()),
        };
        self.emit(
            task_id,
            json!({
                "type": "task_moved",
                "fromName": from.name,
                "toName": to.name,
                "cwd": cwd.to_string_lossy(),
                "branch": branch,
                "discarded": thrown,
                "told": tell,
            }),
        );
        let info = self.task(task_id)?;
        self.broadcast("task.updated", json!(info));
        self.broadcast("task.moved", json!({ "taskId": task_id, "from": from.id, "to": to.id }));
        if tell {
            let text = format!(
                "This task has moved to another folder: {place}. Work there from now on: the files, the \
                 commands and the branch are that folder's. {left}"
            );
            self.prompt(task_id, text).await?;
        }
        self.task(task_id)
    }
}
