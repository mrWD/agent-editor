//! The few git commands the core needs so far, run through the `git` program.
//!
//! Each task gets its own working copy (a git worktree) on its own branch, so
//! ten tasks in one project never touch each other's files.

use anyhow::{Context, Result, bail};
use std::path::Path;
use tokio::process::Command;

async fn git(repo: &Path, args: &[&str]) -> Result<std::process::Output> {
    Command::new("git")
        .arg("-C")
        .arg(repo)
        // A command that only reads must not take the index lock: others run at the same time.
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(args)
        .output()
        .await
        .context("Could not run git. Is it installed?")
}

/// True when `path` is inside a git repository that has at least one commit.
/// A repository without commits cannot have working copies.
pub async fn is_repo_with_commits(path: &Path) -> bool {
    match git(path, &["rev-parse", "--verify", "--quiet", "HEAD"]).await {
        Ok(output) => output.status.success(),
        Err(_) => false,
    }
}

/// The branch `repo` has checked out, or `None` when it is on no branch.
pub async fn current_branch(repo: &Path) -> Option<String> {
    let output = git(repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).await.ok()?;
    let name = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (output.status.success() && !name.is_empty()).then_some(name)
}

/// Creates a new working copy of `repo` in `dir`, on a new branch.
pub async fn add_worktree(repo: &Path, dir: &Path, branch: &str) -> Result<()> {
    if let Some(parent) = dir.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let dir_text = dir.to_string_lossy();
    let output = git(repo, &["worktree", "add", "-b", branch, &dir_text]).await?;
    if !output.status.success() {
        bail!("git could not make a working copy: {}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(())
}

/// The remote a repository is pushed to: `origin`, or else its first one. `None` for one without remotes.
pub async fn remote_name(repo: &Path) -> Option<String> {
    let output = git(repo, &["remote"]).await.ok()?;
    let listed = String::from_utf8_lossy(&output.stdout).into_owned();
    let mut names = listed.lines().map(str::trim).filter(|name| !name.is_empty());
    let first = names.next()?.to_string();
    Some(if first == "origin" || names.any(|name| name == "origin") { "origin".into() } else { first })
}

async fn has_ref(repo: &Path, name: &str) -> bool {
    git(repo, &["show-ref", "--verify", "--quiet", name]).await.is_ok_and(|output| output.status.success())
}

/// Creates a working copy of `repo` in `dir` on a branch that is there already: the branch of a
/// request a task goes on with. What the remote has of it is fetched first. A branch this
/// repository has itself is used as it is and brought up to the remote where that only adds to
/// it; one it has not is made from the remote's. The branch is never made anew and never reset:
/// what is on it, pushed or not, is the work to go on with.
pub async fn add_worktree_on(repo: &Path, dir: &Path, branch: &str) -> Result<()> {
    if let Some(parent) = dir.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let remote = remote_name(repo).await;
    let mut fetch_said = String::new();
    if let Some(remote) = &remote {
        let spec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
        // Not fatal by itself: without the network the branch may still be here.
        if let Ok(output) = git(repo, &["fetch", remote, &spec]).await
            && !output.status.success()
        {
            fetch_said = String::from_utf8_lossy(&output.stderr).trim().to_string();
        }
    }
    let theirs = remote.map(|remote| format!("{remote}/{branch}"));
    let here = has_ref(repo, &format!("refs/heads/{branch}")).await;
    let there = match &theirs {
        Some(theirs) => has_ref(repo, &format!("refs/remotes/{theirs}")).await,
        None => false,
    };
    let dir_text = dir.to_string_lossy();
    let output = match (here, &theirs) {
        (true, _) => git(repo, &["worktree", "add", &dir_text, branch]).await?,
        (false, Some(theirs)) if there => {
            git(repo, &["worktree", "add", "--track", "-b", branch, &dir_text, theirs]).await?
        }
        _ => {
            let why = if fetch_said.is_empty() { String::new() } else { format!(" git said: {fetch_said}") };
            bail!("The branch {branch} is neither in this project's folder nor on its remote.{why}");
        }
    };
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr).trim().to_string();
        // One branch cannot be open in two folders at once.
        if said.contains("already checked out") || said.contains("already used by worktree") {
            bail!(
                "The branch {branch} is open in another folder of this project. Switch that folder to another branch, \
                 or start the task on a new branch. git said: {said}"
            );
        }
        bail!("git could not make a working copy: {said}");
    }
    if here && there {
        // What was pushed since this folder last saw the branch. A branch that went its own way is left as it is.
        let _ = git(dir, &["merge", "--ff-only", theirs.as_deref().unwrap_or_default()]).await;
    }
    Ok(())
}

/// Makes sure `branch` is a branch of `repo` itself, as far along as the remote has it, for working
/// copies to branch off it: the start of a race's entrants. What the remote has is fetched first.
/// A branch only the remote has is made here from it, following it. One this repository has is
/// brought up to the remote only where that adds to it and the branch is not open in a folder;
/// it is never reset, and never moved back.
pub async fn branch_here(repo: &Path, branch: &str) -> Result<()> {
    let (theirs, there, fetch_said) = fetch_branch(repo, branch).await;
    let here = has_ref(repo, &format!("refs/heads/{branch}")).await;
    match (here, &theirs) {
        (true, Some(theirs)) if there => {
            // Only a step forward: git refuses anything else, and a branch that is open in a folder.
            let _ = git(repo, &["fetch", ".", &format!("refs/remotes/{theirs}:refs/heads/{branch}")]).await;
        }
        (true, _) => {}
        (false, Some(theirs)) if there => {
            let output = git(repo, &["branch", "--track", branch, theirs]).await?;
            if !output.status.success() {
                bail!("git could not make the branch {branch}: {}", String::from_utf8_lossy(&output.stderr).trim());
            }
        }
        _ => {
            let why = if fetch_said.is_empty() { String::new() } else { format!(" git said: {fetch_said}") };
            bail!("The branch {branch} is neither in this project's folder nor on its remote.{why}");
        }
    }
    Ok(())
}

/// Creates a new working copy of `repo` in `dir`, on a new branch made from `start`, a branch
/// `repo` has, which stays as it is.
pub async fn add_worktree_from(repo: &Path, dir: &Path, branch: &str, start: &str) -> Result<()> {
    if let Some(parent) = dir.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let dir_text = dir.to_string_lossy();
    let output = git(repo, &["worktree", "add", "--no-track", "-b", branch, &dir_text, start]).await?;
    if !output.status.success() {
        bail!("git could not make a working copy: {}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(())
}

/// Whether `name` may be the name of a branch, as git says: no spaces, no `..`, not starting with
/// a dash, and so on. A name that is not one never reaches another git command.
pub async fn is_branch_name(repo: &Path, name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && git(repo, &["check-ref-format", "--branch", name]).await.is_ok_and(|output| output.status.success())
}

/// The subject of the last commit of a branch: of the one this repository has, else of the remote's.
pub async fn last_subject(repo: &Path, branch: &str) -> Option<String> {
    let mut places = vec![format!("refs/heads/{branch}")];
    if let Some(remote) = remote_name(repo).await {
        places.push(format!("refs/remotes/{remote}/{branch}"));
    }
    for place in places {
        let Ok(output) = git(repo, &["log", "-1", "--format=%s", &place, "--"]).await else { continue };
        let subject = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if output.status.success() && !subject.is_empty() {
            return Some(subject);
        }
    }
    None
}

/// Fetches every branch of the remote, so that what was pushed from elsewhere can be listed.
/// Gives up after `patience`: a remote that asks for a password, or a network that is down,
/// must not hold the list. `Some` with what went wrong when it did not fetch.
pub async fn fetch_all(repo: &Path, remote: &str, patience: std::time::Duration) -> Option<String> {
    let fetching = Command::new("git")
        .arg("-C")
        .arg(repo)
        // Never a prompt for a password: nobody is there to answer it.
        .env("GIT_TERMINAL_PROMPT", "0")
        .args(["fetch", "--quiet", remote])
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(patience, fetching).await {
        Ok(Ok(output)) if output.status.success() => None,
        Ok(Ok(output)) => Some(String::from_utf8_lossy(&output.stderr).trim().to_string()),
        Ok(Err(error)) => Some(format!("Could not run git: {error}")),
        Err(_) => Some(format!("{remote} did not answer in {} seconds", patience.as_secs())),
    }
}

/// A branch of a repository: here, on the remote, or both, with its last commit.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchTip {
    pub name: String,
    /// This repository has it.
    pub local: bool,
    /// The remote has it, as far as the last fetch knows.
    pub remote: bool,
    /// When its last commit was made, in milliseconds: the later of the two where both have it.
    pub at: u64,
    pub subject: String,
    pub author: String,
}

/// What `git for-each-ref` prints in `TIPS_FORMAT`.
const TIPS_FORMAT: &str = "%(refname)%09%(committerdate:unix)%09%(authorname)%09%(subject)";

/// Reads the branches out of what `git for-each-ref --format=TIPS_FORMAT` printed for
/// `refs/heads/` and the remote's `refs/remotes/<remote>/`. A branch both have is one row; the
/// remote's own `HEAD` is no branch. The latest committed to come first.
pub fn tips_in(listed: &str, remote: Option<&str>) -> Vec<BranchTip> {
    let theirs = remote.map(|remote| format!("refs/remotes/{remote}/"));
    let mut found: Vec<BranchTip> = Vec::new();
    for line in listed.lines() {
        let mut parts = line.splitn(4, '\t');
        let (Some(reference), Some(at), Some(author), subject) =
            (parts.next(), parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let (name, local) = if let Some(name) = reference.strip_prefix("refs/heads/") {
            (name, true)
        } else if let Some(name) = theirs.as_deref().and_then(|theirs| reference.strip_prefix(theirs)) {
            (name, false)
        } else {
            continue;
        };
        if name.is_empty() || (!local && name == "HEAD") {
            continue;
        }
        let at = at.trim().parse::<u64>().unwrap_or(0) * 1000;
        let subject = subject.unwrap_or_default().trim().to_string();
        match found.iter_mut().find(|tip| tip.name == name) {
            Some(tip) => {
                tip.local |= local;
                tip.remote |= !local;
                if at > tip.at {
                    (tip.at, tip.subject, tip.author) = (at, subject, author.to_string());
                }
            }
            None => found.push(BranchTip {
                name: name.to_string(),
                local,
                remote: !local,
                at,
                subject,
                author: author.to_string(),
            }),
        }
    }
    found.sort_by(|a, b| b.at.cmp(&a.at).then_with(|| a.name.cmp(&b.name)));
    found
}

/// The branches of a repository, its own and the remote's, the latest committed to first. Only
/// what is known here is read: `fetch_all` brings in what the remote has.
pub async fn branch_tips(repo: &Path, remote: Option<&str>) -> Result<Vec<BranchTip>> {
    let format = format!("--format={TIPS_FORMAT}");
    let mut args = vec!["for-each-ref".to_string(), format, "refs/heads/".to_string()];
    if let Some(remote) = remote {
        args.push(format!("refs/remotes/{remote}/"));
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let output = git(repo, &args).await?;
    if !output.status.success() {
        bail!("git could not list the branches: {}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(tips_in(&String::from_utf8_lossy(&output.stdout), remote))
}

/// What the remote has of a branch, fetched: `true` when it has the branch. Without the network
/// it says what was known before.
async fn fetch_branch(repo: &Path, branch: &str) -> (Option<String>, bool, String) {
    let remote = remote_name(repo).await;
    let mut said = String::new();
    if let Some(remote) = &remote {
        let spec = format!("+refs/heads/{branch}:refs/remotes/{remote}/{branch}");
        if let Ok(output) = git(repo, &["fetch", remote, &spec]).await
            && !output.status.success()
        {
            said = String::from_utf8_lossy(&output.stderr).trim().to_string();
        }
    }
    let theirs = remote.map(|remote| format!("{remote}/{branch}"));
    let there = match &theirs {
        Some(theirs) => has_ref(repo, &format!("refs/remotes/{theirs}")).await,
        None => false,
    };
    (theirs, there, said)
}

/// How many files of a working copy are not as the last commit has them.
pub async fn dirty_count(dir: &Path) -> Result<usize> {
    let output = git(dir, &["status", "--porcelain"]).await?;
    if !output.status.success() {
        bail!("git could not say how the folder stands: {}", String::from_utf8_lossy(&output.stderr).trim());
    }
    Ok(String::from_utf8_lossy(&output.stdout).lines().filter(|line| !line.trim().is_empty()).count())
}

/// How many commits the working copy has that neither `branch` (as the remote has it) nor
/// `base` holds: the work of its own that going over to `branch` would leave behind.
pub async fn commits_of_its_own(dir: &Path, branch: &str, base: Option<&str>) -> usize {
    let (theirs, there, _) = fetch_branch(dir, branch).await;
    let mut args: Vec<String> = vec!["rev-list".into(), "--count".into(), "HEAD".into(), "--not".into()];
    if let (Some(theirs), true) = (theirs, there) {
        args.push(theirs);
    }
    if has_ref(dir, &format!("refs/heads/{branch}")).await {
        args.push(branch.to_string());
    }
    if let Some(base) = base
        && git(dir, &["rev-parse", "--verify", "--quiet", base]).await.is_ok_and(|output| output.status.success())
    {
        args.push(base.to_string());
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    match git(dir, &args).await {
        Ok(output) if output.status.success() => String::from_utf8_lossy(&output.stdout).trim().parse().unwrap_or(0),
        _ => 0,
    }
}

/// Puts a working copy that is there already onto another branch that is there already: the
/// branch of a request its task goes over to. The same care as `add_worktree_on`: the branch is
/// fetched, used as it is where the repository has it, made from the remote's where it has not,
/// and never reset. The working copy has to be clean; the caller sees to that.
pub async fn switch_worktree_to(dir: &Path, branch: &str) -> Result<()> {
    let (theirs, there, fetch_said) = fetch_branch(dir, branch).await;
    let here = has_ref(dir, &format!("refs/heads/{branch}")).await;
    let output = match (here, &theirs) {
        (true, _) => git(dir, &["checkout", branch]).await?,
        (false, Some(theirs)) if there => git(dir, &["checkout", "--track", "-b", branch, theirs]).await?,
        _ => {
            let why = if fetch_said.is_empty() { String::new() } else { format!(" git said: {fetch_said}") };
            bail!("The branch {branch} is neither in this project's folder nor on its remote.{why}");
        }
    };
    if !output.status.success() {
        let said = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if said.contains("already checked out") || said.contains("already used by worktree") {
            bail!(
                "The branch {branch} is open in another folder of this project. Switch that folder to another branch \
                 first. git said: {said}"
            );
        }
        bail!("git could not go over to {branch}: {said}");
    }
    if here && there {
        let _ = git(dir, &["merge", "--ff-only", theirs.as_deref().unwrap_or_default()]).await;
    }
    Ok(())
}

/// Removes a branch that holds nothing of its own any more. One that does is left: git refuses.
pub async fn drop_merged_branch(repo: &Path, branch: &str) {
    let _ = git(repo, &["branch", "-d", branch]).await;
}

/// Removes a working copy and leaves its branch: for a task that could not start on a branch that
/// was there before it.
pub async fn remove_worktree_only(repo: &Path, dir: &Path) {
    let dir_text = dir.to_string_lossy();
    let _ = git(repo, &["worktree", "remove", "--force", &dir_text]).await;
}

/// Removes a working copy and its branch. Used when a task could not start.
pub async fn remove_worktree(repo: &Path, dir: &Path, branch: &str) {
    let dir_text = dir.to_string_lossy();
    let _ = git(repo, &["worktree", "remove", "--force", &dir_text]).await;
    let _ = git(repo, &["branch", "-D", branch]).await;
}

/// Turns a task title into something safe for a branch or folder name.
pub fn slug(title: &str) -> String {
    let mut out = String::new();
    let mut dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
        if out.len() >= 40 {
            break;
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() { "task".into() } else { out }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_short_lowercase_and_safe() {
        assert_eq!(slug("Add rate limiting to /login"), "add-rate-limiting-to-login");
        assert_eq!(slug("  Fix: crash!!  "), "fix-crash");
        assert_eq!(slug("Починить вход"), "task");
        assert!(slug(&"word ".repeat(30)).len() <= 40);
    }

    #[test]
    fn branches_here_and_on_the_remote_are_one_list_the_latest_first() {
        let listed = "refs/heads/main\t1794500000\tAnn\tStart\n\
                      refs/heads/feat/pages\t1794510000\tAnn\tPages of fifty\n\
                      refs/remotes/origin/HEAD\t1794500000\tAnn\tStart\n\
                      refs/remotes/origin/main\t1794500000\tAnn\tStart\n\
                      refs/remotes/origin/feat/pages\t1794520000\tBo\tPages of twenty\twith a tab\n\
                      refs/remotes/origin/feat/only-there\t1794490000\tCy\tFar away\n\
                      refs/remotes/upstream/feat/elsewhere\t1794530000\tDee\tNot ours\n\
                      broken line\n";
        let tips = tips_in(listed, Some("origin"));
        let names: Vec<&str> = tips.iter().map(|tip| tip.name.as_str()).collect();
        assert_eq!(names, ["feat/pages", "main", "feat/only-there"]);
        // Where both have it, the newer commit is the one told.
        assert_eq!(
            tips[0],
            BranchTip {
                name: "feat/pages".into(),
                local: true,
                remote: true,
                at: 1_794_520_000_000,
                subject: "Pages of twenty\twith a tab".into(),
                author: "Bo".into(),
            }
        );
        assert_eq!((tips[1].local, tips[1].remote), (true, true));
        assert_eq!((tips[2].local, tips[2].remote, tips[2].author.as_str()), (false, true, "Cy"));
        // Without a remote, only the branches here are read.
        let alone: Vec<String> = tips_in(listed, None).into_iter().map(|tip| tip.name).collect();
        assert_eq!(alone, ["feat/pages", "main"]);
    }
}
