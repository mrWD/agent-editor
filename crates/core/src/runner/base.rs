//! The base of a task, run by the editor: the same service at the code the task started from.
//!
//! Times, answers and profiles are compared with a service that runs the base
//! (see `api::measure`). Until now the user had to start one: another copy of
//! the project, on another port, by hand, and by hand again with the right
//! values for it to be traced or profiled. Here the editor does it.
//!
//! - **The code** is the commit where the task's branch left its base, checked
//!   out as a working copy of its own under the editor's data, beside what
//!   else is kept for running the task. Nothing in the task's folder is
//!   touched. The copy is brought to that commit again at every start, so a
//!   task that was updated from its base is compared with the newer one.
//! - **The command** is the one the base itself names for the service: a
//!   service the task added has no base to compare with.
//! - **The port** is a free one, given as `PORT`. A service that takes its
//!   port from elsewhere starts where the task's own already is, and fails;
//!   that is said, with its log to read.
//! - **The environment** is the task's own. So the base reads the same
//!   database, and it is traced and profiled like the task's service when
//!   those switches are on, which is what a comparison of two profiles needs.
//!
//! Only a command of this computer is started this way. The base of a service
//! that runs in a container is still the user's to start.

use super::{Place, Runner, env, install_command, package_json, scripts, wants_packages};
use crate::gitops;
use anyhow::{Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use std::net::TcpListener;
use std::path::PathBuf;

/// What a terminal that runs the base of a service is for, before the service's name.
pub(crate) const BASE: &str = "base:";

/// What is kept about the base that was last started for a task.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct Started {
    /// The service it is the base of.
    name: String,
    /// The commit it runs.
    commit: String,
    /// The branch that commit is the task's start on.
    branch: String,
    /// The port it was given.
    port: u16,
}

/// The base of a service as the Run tab shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Base {
    /// The service it is the base of.
    pub name: String,
    /// "starting", "running" or "failed". A base that was stopped is not listed.
    pub state: &'static str,
    /// Where it answers.
    pub address: Option<String>,
    /// The branch it is the task's start on, and the commit, short.
    pub branch: String,
    pub commit: String,
    pub note: Option<String>,
    pub term_id: Option<u32>,
}

impl Runner {
    /// Where the working copy of a task's base is kept.
    pub(crate) fn base_folder(&self, task_id: &str) -> PathBuf {
        self.task_folder(task_id).join("base")
    }

    fn base_file(&self, task_id: &str) -> PathBuf {
        self.task_folder(task_id).join("base.json")
    }

    fn base_started(&self, task_id: &str) -> Option<Started> {
        serde_json::from_str(&std::fs::read_to_string(self.base_file(task_id)).ok()?).ok()
    }

    /// The address a base that was started for the task answers at, while it runs.
    pub fn base_address(&self, task_id: &str) -> Option<String> {
        let started = self.base_started(task_id)?;
        let running = self.terminals.find(task_id, &format!("{BASE}{}", started.name))?;
        Some(self.terminals.address(running.term_id).unwrap_or_else(|| format!("localhost:{}", started.port)))
    }

    /// The base of the task as the Run tab shows it. `None` when none was started, or it was stopped.
    pub fn base(&self, place: &Place) -> Option<Base> {
        let task_id = place.task_id.as_str();
        let started = self.base_started(task_id)?;
        let purpose = format!("{BASE}{}", started.name);
        let running = self.terminals.find(task_id, &purpose);
        let (state, address, note) = match (&running, self.terminals.last_exit(task_id, &purpose)) {
            (Some(info), _) => match self.terminals.address(info.term_id) {
                Some(address) => ("running", Some(address), None),
                // It has not said where it listens: it is still coming up, or does not say at all.
                None => ("starting", Some(format!("localhost:{}", started.port)), None),
            },
            (None, Some(code)) if code != 0 => {
                // Its last words are the best guess at why.
                let said = self.terminals.last_output(task_id, &purpose).unwrap_or_default();
                let last = said.lines().rev().map(str::trim).find(|line| !line.is_empty());
                let last: String = last.unwrap_or_default().chars().take(240).collect();
                let why = if last.is_empty() { String::new() } else { format!(" Its last words: {last}") };
                ("failed", None, Some(env::scrub(&format!("It stopped with code {code}.{why}"), &place.secrets)))
            }
            // Stopped on purpose, or ended with nothing wrong: there is no base to speak of.
            _ => return None,
        };
        Some(Base {
            name: started.name,
            state,
            address,
            branch: started.branch,
            commit: started.commit.chars().take(7).collect(),
            note,
            term_id: running.map(|info| info.term_id),
        })
    }

    /// Starts the base of one service of the task: the commit the task's branch left `base` at,
    /// in a working copy of its own, on a free port.
    pub fn start_base(&self, place: &Place, base: Option<&str>, service: &str) -> Result<()> {
        let (task_id, root) = (place.task_id.as_str(), place.root.as_path());
        if !scripts(root).iter().any(|script| script.name == service) {
            bail!(
                "{service} is not a command this task runs on this computer. The base of a service in a container is not started from here."
            );
        }
        let branch = gitops::resolve_base(root, base)
            .ok_or_else(|| anyhow!("This task has no base branch to run: it is not on a branch of a repository"))?;
        let commit = gitops::fork_point(root, &branch)
            .ok_or_else(|| anyhow!("Where this task's branch left {branch} could not be found"))?;
        // One base of a task at a time: another service's base takes the place of the one before.
        self.stop_base(task_id);

        let folder = self.base_folder(task_id);
        gitops::checkout_at(root, &folder, &commit)?;
        let script = scripts(&folder).into_iter().find(|script| script.name == service).ok_or_else(|| {
            anyhow!("The base, {branch}, has no {service} to run: this task added it, so there is nothing to compare it with")
        })?;

        let port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        let mut of_base = place.clone();
        of_base.root = folder.clone();
        let given = |name: &str, value: String, env: &mut Vec<(String, String)>| {
            env.retain(|(known, _)| known != name);
            env.push((name.to_string(), value));
        };
        given("PORT", port.to_string(), &mut of_base.env);
        // The files of the base are the ones under its own folder: a sampler told the task's
        // folder would take every function of the base for a library's.
        if of_base.env.iter().any(|(name, _)| name == "AE_PROFILE_ROOT") {
            given("AE_PROFILE_ROOT", folder.display().to_string(), &mut of_base.env);
        }
        let mut command = of_base.started_as(&script.command);
        // A working copy that was just made has no packages yet. They are installed in the same
        // terminal, before the service, so one log tells both.
        let needs_packages = package_json(&folder).as_ref().is_some_and(wants_packages)
            && !folder.join("node_modules").is_dir()
            && !folder.join(".pnp.cjs").is_file();
        if needs_packages {
            command = format!("{} && {command}", install_command(&folder));
        }
        let started = Started { name: service.to_string(), commit, branch, port };
        std::fs::write(self.base_file(task_id), serde_json::to_string(&started)?)?;
        let given = of_base.env_for(&script.command);
        self.terminals.run(task_id, &folder, &command, &format!("{BASE}{service}"), &given)?;
        Ok(())
    }

    /// Stops the base of the task, if one runs. Its working copy stays for the next start.
    pub fn stop_base(&self, task_id: &str) {
        for info in self.terminals.list(task_id) {
            if info.purpose.starts_with(BASE) {
                let _ = self.terminals.stop(info.term_id);
            }
        }
        // A program is gone a moment after it is told to end; the next start waits for that.
        for _ in 0..100 {
            if !self.terminals.list(task_id).iter().any(|info| info.purpose.starts_with(BASE)) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let _ = std::fs::remove_file(self.base_file(task_id));
    }
}
