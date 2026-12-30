//! The pipeline of a task's branch: what runs for it on GitLab or GitHub, job
//! by job, and the few things a person does to it without leaving the editor:
//! run a failed job again, start a manual one, start every job that waits for
//! a person at once, run or cancel the whole thing, start a new one.
//!
//! GitLab has one pipeline for a commit, made of jobs in stages. GitHub has
//! one run for each workflow, made of jobs. Both are shown the same way here:
//! a pipeline of runs, each with its jobs. GitLab's pipeline is one run; its
//! jobs say which stage they are in. Bitbucket Cloud has a pipeline for each
//! thing that started one (a push, a request, a person), made of steps: each is
//! a run, and the steps are its jobs. A Bitbucket of a company's own runs none,
//! and shows the builds other services report to it.
//!
//! A job that waits for a person is a manual one on GitLab (`when: manual`),
//! which anyone who may run the pipeline starts. Bitbucket holds a pipeline at
//! such a step until it is told to go on. GitHub has no such job; what
//! comes nearest is a job that deploys to an environment whose reviewers must
//! let it go first. Such a job waits, and only those reviewers may approve
//! it: GitHub says, environment by environment, whether the signed-in user is
//! one of them. An environment that only waits for its timer needs nobody,
//! and its jobs are "pending" here.
//!
//! Everything goes through the hosts' own programs, as the rest does: `glab
//! api` for GitLab's REST API, `gh run` and `gh api` for GitHub. No token is
//! kept here. Bitbucket has no such program: see `bitbucket`.

use crate::hosts::{HostKind, Hosts, Remote};
use crate::tasks::Manager;
use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::sync::Arc;

/// How many pages of a hundred jobs are read of one pipeline. Past that it is cut: a thousand jobs is a pipeline nobody reads by hand.
const MOST_JOB_PAGES: usize = 10;

/// How many lines from the end of a job's log are handed on: what went wrong is said there, and the rest is the host's to show.
const LOG_LINES: usize = 60;
/// A line of a log longer than this is cut: a minified file or a picture printed whole says nothing.
const LOG_WIDTH: usize = 400;

/// Where a job, a run or a whole pipeline stands. One of: "passed", "failed",
/// "running", "pending", "manual" (waits for someone to start it),
/// "canceled", "skipped".
pub type State = &'static str;

/// One job of a run.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub id: String,
    pub name: String,
    /// GitLab's stage; empty elsewhere, where the run is the group.
    pub stage: String,
    pub state: State,
    pub url: String,
    /// True for a job whose failure does not fail the pipeline.
    pub allowed_to_fail: bool,
}

/// A pipeline of GitLab or Bitbucket, or one workflow run on GitHub.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    /// The workflow's name on GitHub; "Pipeline #123" elsewhere.
    pub name: String,
    pub state: State,
    pub url: String,
    pub jobs: Vec<Job>,
    /// On GitHub: the environments whose reviewers must let the run's waiting jobs go. Empty on GitLab.
    pub reviews: Vec<Review>,
}

/// An environment a GitHub run waits on, because people must approve what deploys there first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Review {
    /// GitHub's number for the environment: what an approval names.
    pub id: String,
    pub environment: String,
    /// The signed-in user is one of those who may approve it.
    pub can_approve: bool,
    /// Who may: people by their login, teams by their name.
    pub reviewers: Vec<String>,
}

/// What came of starting every job that waits for a person.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    /// What was started: the jobs, or on GitHub the environments that were approved.
    pub started: Vec<String>,
    /// What the host would not start, each with what it said.
    pub refused: Vec<Refusal>,
}

/// One thing a host refused, and its words for why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Refusal {
    pub name: String,
    pub said: String,
}

/// Everything that runs for the newest commit of a branch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Pipeline {
    pub state: State,
    /// The commit it runs for, shortened.
    pub commit: String,
    pub runs: Vec<Run>,
}

/// GitLab's word for where a job or a pipeline stands, as ours.
fn gitlab_state(status: &str) -> State {
    match status {
        "success" => "passed",
        "failed" => "failed",
        "running" => "running",
        "manual" | "blocked" => "manual",
        "canceled" | "canceling" => "canceled",
        "skipped" => "skipped",
        // created, pending, preparing, scheduled, waiting_for_resource and whatever comes next.
        _ => "pending",
    }
}

/// GitHub's two words (how far it is, and how it ended) as ours.
fn github_state(status: &str, conclusion: &str) -> State {
    match (status.to_ascii_lowercase().as_str(), conclusion.to_ascii_lowercase().as_str()) {
        ("completed", "success") => "passed",
        ("completed", "cancelled") => "canceled",
        ("completed", "skipped" | "neutral") => "skipped",
        ("completed", _) => "failed",
        ("in_progress", _) => "running",
        // Held by an environment's rules: its reviewers, or its timer (see `Hosts::pipeline`).
        ("waiting", _) => "manual",
        _ => "pending",
    }
}

/// How a pipeline of several runs stands: by its worst run.
pub(crate) fn worst(states: impl Iterator<Item = State>) -> State {
    let rank = |state: State| match state {
        "failed" => 6,
        "running" => 5,
        "pending" => 4,
        "manual" => 3,
        "canceled" => 2,
        "passed" => 1,
        _ => 0,
    };
    states.max_by_key(|state| rank(state)).unwrap_or("skipped")
}

fn text(item: &Value, name: &str) -> String {
    item.get(name).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn number(item: &Value, name: &str) -> String {
    item.get(name).and_then(Value::as_u64).map(|n| n.to_string()).unwrap_or_default()
}

pub(crate) fn short(sha: &str) -> String {
    sha.chars().take(8).collect()
}

/// A pipeline as GitLab's API gives it, with its jobs as a second answer.
/// Jobs come newest first; here they stand in the order they were made, which is the order of the stages.
pub fn parse_gitlab_pipeline(pipeline: &str, jobs: &str) -> Result<Pipeline> {
    let item: Value = serde_json::from_str(pipeline).context("GitLab's answer about the pipeline could not be read")?;
    let list: Vec<Value> = serde_json::from_str(jobs).context("GitLab's answer about the jobs could not be read")?;
    let mut jobs: Vec<(u64, Job)> = list
        .iter()
        .map(|job| {
            let id = job.get("id").and_then(Value::as_u64).unwrap_or(0);
            (
                id,
                Job {
                    id: id.to_string(),
                    name: text(job, "name"),
                    stage: text(job, "stage"),
                    state: gitlab_state(&text(job, "status")),
                    url: text(job, "web_url"),
                    allowed_to_fail: job.get("allow_failure").and_then(Value::as_bool).unwrap_or(false),
                },
            )
        })
        .collect();
    jobs.sort_by_key(|(id, _)| *id);
    let id = number(&item, "id");
    let state = gitlab_state(&text(&item, "status"));
    Ok(Pipeline {
        state,
        commit: short(&text(&item, "sha")),
        runs: vec![Run {
            name: format!("Pipeline #{id}"),
            id,
            state,
            url: text(&item, "web_url"),
            jobs: jobs.into_iter().map(|(_, job)| job).collect(),
            reviews: Vec::new(),
        }],
    })
}

/// The runs of a branch as `gh run list --json …` prints them, newest first: the commit they are
/// for, and the runs. Only the ones for the newest commit are a pipeline; older ones are history.
pub fn parse_github_runs(json: &str) -> Result<(String, Vec<Run>)> {
    let list: Vec<Value> = serde_json::from_str(json).context("GitHub's answer about the runs could not be read")?;
    let newest = list.first().map(|run| text(run, "headSha")).unwrap_or_default();
    let mut runs: Vec<Run> = Vec::new();
    for run in list.iter().filter(|run| text(run, "headSha") == newest) {
        let workflow = text(run, "workflowName");
        // A workflow that was run again is listed twice: only its newest run counts.
        if runs.iter().any(|known| known.name == workflow) {
            continue;
        }
        runs.push(Run {
            id: number(run, "databaseId"),
            name: workflow,
            state: github_state(&text(run, "status"), &text(run, "conclusion")),
            url: text(run, "url"),
            jobs: vec![],
            reviews: Vec::new(),
        });
    }
    Ok((short(&newest), runs))
}

/// The jobs of one run as `gh run view --json jobs` prints them.
pub fn parse_github_jobs(json: &str) -> Result<Vec<Job>> {
    let item: Value = serde_json::from_str(json).context("GitHub's answer about the jobs could not be read")?;
    Ok(item
        .get("jobs")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|job| Job {
            id: number(job, "databaseId"),
            name: text(job, "name"),
            stage: String::new(),
            state: github_state(&text(job, "status"), &text(job, "conclusion")),
            url: text(job, "url"),
            allowed_to_fail: false,
        })
        .collect())
}

/// What a runner prints after a job is over, whatever the job was. It would push what went wrong out of the end of the log.
const LOG_LEFTOVERS: [&str; 5] = [
    "Cleaning up project directory",
    "Cleaning up file based variables",
    "ERROR: Job failed",
    "Process completed with exit code",
    "Post job cleanup",
];

/// The text of a line without what is for the terminal only: colours, cursor moves and the marks of folded sections.
fn plain_line(line: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut letters = line.chars().peekable();
    while let Some(letter) = letters.next() {
        if letter == '\u{1b}' {
            // "ESC [ … letter" is a colour or a move; any other escape is one letter long.
            if letters.next() == Some('[') {
                for next in letters.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
        } else if letter == '\t' || !letter.is_control() || letter == '\r' {
            out.push(letter);
        }
    }
    // A line that was written over shows what was written last.
    out.trim_end_matches('\r').rsplit('\r').next().unwrap_or_default().trim_end().to_string()
}

/// A moment as the hosts put it before a line of a log: "2026-11-12T10:00:00.1234567Z".
fn is_moment(word: &str) -> bool {
    word.len() >= 20 && word.ends_with('Z') && word.as_bytes()[4] == b'-' && word.as_bytes()[10] == b'T'
}

/// The end of a job's log, as a person reads it: without colours, the moment of each line, the
/// marks of folded sections, and what the runner says after the job is over.
pub fn log_end(log: &str) -> String {
    let mut lines: Vec<String> = Vec::new();
    for raw in log.trim_start_matches('\u{feff}').lines() {
        let line = plain_line(raw);
        // `gh run view --log-failed` puts the job and the step before each line.
        let line = match line.splitn(3, '\t').nth(2) {
            Some(rest) if is_moment(rest.trim_start_matches('\u{feff}').split(' ').next().unwrap_or_default()) => {
                rest.trim_start_matches('\u{feff}')
            }
            _ => line.as_str(),
        };
        let line = match line.split_once(' ') {
            Some((moment, rest)) if is_moment(moment) => rest,
            _ if is_moment(line) => "",
            _ => line,
        };
        if line.starts_with("section_start:") || line.starts_with("section_end:") || line.starts_with("##[endgroup]") {
            continue;
        }
        let line = line.trim_start_matches("##[group]").trim_start_matches("##[error]");
        if line.trim().is_empty() && lines.last().is_none_or(|last| last.is_empty()) {
            continue;
        }
        lines.push(if line.chars().count() > LOG_WIDTH {
            line.chars().take(LOG_WIDTH).chain(['…']).collect()
        } else {
            line.trim_end().to_string()
        });
    }
    let whole = lines.clone();
    while lines.last().is_some_and(|last| last.is_empty() || LOG_LEFTOVERS.iter().any(|said| last.contains(said))) {
        lines.pop();
    }
    // A job that said nothing else: what the runner said is better than nothing.
    if lines.is_empty() {
        lines = whole;
    }
    lines[lines.len().saturating_sub(LOG_LINES)..].join("\n").trim_matches('\n').to_string()
}

/// The environments a GitHub run waits on, as `gh api …/actions/runs/<id>/pending_deployments`
/// answers. One that only waits for its timer has no reviewers, and nobody approves it.
pub fn parse_pending_deployments(json: &str) -> Result<Vec<Review>> {
    let list: Vec<Value> =
        serde_json::from_str(json).context("GitHub's answer about the waiting deployments could not be read")?;
    Ok(list
        .iter()
        .map(|pending| Review {
            id: pending.pointer("/environment/id").and_then(Value::as_u64).map(|n| n.to_string()).unwrap_or_default(),
            environment: pending.pointer("/environment/name").and_then(Value::as_str).unwrap_or_default().to_string(),
            can_approve: pending.get("current_user_can_approve").and_then(Value::as_bool).unwrap_or(false),
            reviewers: pending
                .get("reviewers")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|one| {
                    let who = one.get("reviewer")?;
                    let name = if text(one, "type") == "Team" { text(who, "name") } else { text(who, "login") };
                    (!name.is_empty()).then_some(name)
                })
                .collect(),
        })
        .filter(|review| !review.id.is_empty() && !review.reviewers.is_empty())
        .collect())
}

/// Tells apart the jobs of a GitHub run that wait for a person from those that wait for time. The
/// run's environments that people must approve are `reviews`; without one, nothing waits for a person.
fn held_by(run: &mut Run, reviews: Vec<Review>) {
    if reviews.is_empty() {
        for job in run.jobs.iter_mut().filter(|job| job.state == "manual") {
            job.state = "pending";
        }
        if run.state == "manual" {
            run.state = "pending";
        }
    }
    run.reviews = reviews;
}

/// A piece of an address, with everything that would mean something else made plain: a
/// project is named `group/project` and a branch `fix/x`, and both stand inside a path.
pub(crate) fn in_path(piece: &str) -> String {
    let mut out = String::with_capacity(piece.len());
    for byte in piece.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(byte as char),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// An id the interface sent back: digits only, so it can stand in an address or on a command line as it is.
fn id_of(given: &str) -> Result<&str> {
    if given.is_empty() || given.len() > 20 || !given.bytes().all(|byte| byte.is_ascii_digit()) {
        bail!("That is not the number of a job or a run");
    }
    Ok(given)
}

impl Hosts {
    fn gitlab(&self, remote: &Remote, method: &str, path: &str) -> Result<String> {
        let endpoint = format!("projects/{}/{path}", in_path(&remote.slug));
        let mut args = vec!["api"];
        if method != "GET" {
            args.extend(["--method", method]);
        }
        args.push(&endpoint);
        self.run_at(HostKind::GitLab, Some(&remote.host), &args)
    }

    /// What runs for the newest commit of a branch; `None` when nothing ever ran for it. With the
    /// number of the branch's merge request, GitLab is asked for that request's pipelines first:
    /// a project may run its pipelines for requests only, and those are not listed under the branch.
    pub fn pipeline(&self, remote: &Remote, branch: &str, request: Option<u64>) -> Result<Option<Pipeline>> {
        match remote.kind {
            HostKind::GitLab => {
                let newest = |listed: String| -> Result<Option<u64>> {
                    let list: Vec<Value> = serde_json::from_str(&listed)
                        .context("GitLab's answer about the pipelines could not be read")?;
                    Ok(list.first().and_then(|pipeline| pipeline.get("id")).and_then(Value::as_u64))
                };
                let of_request = match request {
                    Some(number) => {
                        newest(self.gitlab(remote, "GET", &format!("merge_requests/{number}/pipelines?per_page=1"))?)?
                    }
                    None => None,
                };
                let id = match of_request {
                    Some(id) => Some(id),
                    None => {
                        newest(self.gitlab(remote, "GET", &format!("pipelines?ref={}&per_page=1", in_path(branch)))?)?
                    }
                };
                let Some(id) = id else { return Ok(None) };
                let pipeline = self.gitlab(remote, "GET", &format!("pipelines/{id}"))?;
                // GitLab hands the jobs out a hundred at a time, newest first. All of them are asked for:
                // the oldest are the first stages, and a pipeline cut short would hide what failed there.
                let mut jobs: Vec<Value> = Vec::new();
                for page in 1..=MOST_JOB_PAGES {
                    let listed =
                        self.gitlab(remote, "GET", &format!("pipelines/{id}/jobs?per_page=100&page={page}"))?;
                    let more: Vec<Value> =
                        serde_json::from_str(&listed).context("GitLab's answer about the jobs could not be read")?;
                    let full = more.len() >= 100;
                    jobs.extend(more);
                    if !full {
                        break;
                    }
                }
                parse_gitlab_pipeline(&pipeline, &Value::Array(jobs).to_string()).map(Some)
            }
            HostKind::GitHub => {
                let fields = "databaseId,status,conclusion,workflowName,url,headSha";
                let listed = self.run_at(
                    HostKind::GitHub,
                    Some(&remote.host),
                    &["run", "list", "--branch", branch, "-R", &remote.slug, "--limit", "20", "--json", fields],
                )?;
                let (commit, found) = parse_github_runs(&listed)?;
                if found.is_empty() {
                    return Ok(None);
                }
                let mut runs = Vec::new();
                for mut run in found {
                    let jobs = self.run_at(
                        HostKind::GitHub,
                        Some(&remote.host),
                        &["run", "view", &run.id, "-R", &remote.slug, "--json", "jobs"],
                    )?;
                    run.jobs = parse_github_jobs(&jobs)?;
                    if run.state == "manual" || run.jobs.iter().any(|job| job.state == "manual") {
                        // Whether a person is waited for, and who. When GitHub does not say, nobody
                        // can be named as the one it waits for: the jobs are only waiting.
                        let reviews = self.pending_deployments(remote, &run.id).unwrap_or_default();
                        held_by(&mut run, reviews);
                    }
                    runs.push(run);
                }
                Ok(Some(Pipeline { state: worst(runs.iter().map(|run| run.state)), commit, runs }))
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.pipeline(&remote.slug, branch, request),
        }
    }

    /// The environments a GitHub run waits on for people to approve.
    fn pending_deployments(&self, remote: &Remote, run: &str) -> Result<Vec<Review>> {
        let path = format!("repos/{}/actions/runs/{}/pending_deployments", remote.slug, id_of(run)?);
        parse_pending_deployments(&self.run_at(HostKind::GitHub, Some(&remote.host), &["api", &path])?)
    }

    /// Starts every job of the branch's pipeline that waits for a person, as the host has them now.
    /// On GitLab and Bitbucket each manual job is started; on GitHub each environment the user may
    /// approve is approved, which lets the jobs that wait for it go. What the host refuses is said with its
    /// words, and the rest is still started. Nothing to start is a refusal of its own.
    pub fn start_waiting(&self, remote: &Remote, branch: &str, request: Option<u64>) -> Result<Started> {
        let pipeline = self.pipeline(remote, branch, request)?.ok_or_else(|| anyhow!("Nothing ran for this branch"))?;
        let mut done = Started::default();
        let mut tried = false;
        for run in &pipeline.runs {
            match remote.kind {
                HostKind::GitLab | HostKind::Bitbucket => {
                    for job in run.jobs.iter().filter(|job| job.state == "manual") {
                        tried = true;
                        match self.pipeline_act(remote, branch, "playJob", &job.id) {
                            Ok(_) => done.started.push(job.name.clone()),
                            Err(error) => {
                                done.refused.push(Refusal { name: job.name.clone(), said: error.to_string() })
                            }
                        }
                    }
                }
                HostKind::GitHub => {
                    let mine: Vec<&Review> = run.reviews.iter().filter(|review| review.can_approve).collect();
                    if mine.is_empty() {
                        continue;
                    }
                    tried = true;
                    let path = format!("repos/{}/actions/runs/{}/pending_deployments", remote.slug, id_of(&run.id)?);
                    let mut args = vec!["api".to_string(), "--method".into(), "POST".into(), path];
                    for review in &mine {
                        args.extend(["-F".into(), format!("environment_ids[]={}", id_of(&review.id)?)]);
                    }
                    args.extend(["-f".into(), "state=approved".into(), "-f".into(), "comment=".into()]);
                    let args: Vec<&str> = args.iter().map(String::as_str).collect();
                    let names = mine.iter().map(|review| review.environment.clone());
                    match self.run_at(HostKind::GitHub, Some(&remote.host), &args) {
                        Ok(_) => done.started.extend(names),
                        Err(error) => {
                            let said = error.to_string();
                            done.refused.extend(names.map(|name| Refusal { name, said: said.clone() }));
                        }
                    }
                }
            }
        }
        if !tried {
            bail!(match remote.kind {
                HostKind::GitLab | HostKind::Bitbucket => "No job waits to be started any more",
                HostKind::GitHub => "Nothing waits for your approval any more",
            });
        }
        Ok(done)
    }

    /// Does one thing to a job, a run, or the branch. `what` is one of "retryJob", "playJob",
    /// "cancelJob", "retryRun", "retryFailed", "cancelRun", "runNew"; `id` is the job's or the run's.
    pub fn pipeline_act(&self, remote: &Remote, branch: &str, what: &str, id: &str) -> Result<()> {
        let github = |args: &[&str]| {
            let mut all = args.to_vec();
            all.extend(["-R", remote.slug.as_str()]);
            self.run_at(HostKind::GitHub, Some(&remote.host), &all).map(|_| ())
        };
        match (remote.kind, what) {
            (HostKind::GitLab, "retryJob") => {
                self.gitlab(remote, "POST", &format!("jobs/{}/retry", id_of(id)?)).map(|_| ())
            }
            (HostKind::GitLab, "playJob") => {
                self.gitlab(remote, "POST", &format!("jobs/{}/play", id_of(id)?)).map(|_| ())
            }
            (HostKind::GitLab, "cancelJob") => {
                self.gitlab(remote, "POST", &format!("jobs/{}/cancel", id_of(id)?)).map(|_| ())
            }
            // GitLab runs again what failed or was canceled; the jobs that passed are kept.
            (HostKind::GitLab, "retryRun" | "retryFailed") => {
                self.gitlab(remote, "POST", &format!("pipelines/{}/retry", id_of(id)?)).map(|_| ())
            }
            (HostKind::GitLab, "cancelRun") => {
                self.gitlab(remote, "POST", &format!("pipelines/{}/cancel", id_of(id)?)).map(|_| ())
            }
            (HostKind::GitLab, "runNew") => {
                self.gitlab(remote, "POST", &format!("pipeline?ref={}", in_path(branch))).map(|_| ())
            }
            (HostKind::GitHub, "retryJob") => github(&["run", "rerun", "--job", id_of(id)?]),
            (HostKind::GitHub, "retryRun") => github(&["run", "rerun", id_of(id)?]),
            (HostKind::GitHub, "retryFailed") => github(&["run", "rerun", id_of(id)?, "--failed"]),
            (HostKind::GitHub, "cancelRun") => github(&["run", "cancel", id_of(id)?]),
            (HostKind::GitHub, "playJob" | "cancelJob" | "runNew") => {
                bail!("GitHub has no way to do that from here: open the run on GitHub")
            }
            (HostKind::Bitbucket, _) => self.bitbucket(remote)?.pipeline_act(&remote.slug, branch, what, id),
            (_, other) => bail!("Unknown thing to do with a pipeline: {other}"),
        }
    }

    /// The end of what a job printed. On GitHub of the step that failed, where it says which.
    pub fn job_log(&self, remote: &Remote, id: &str) -> Result<String> {
        let id = id_of(id)?;
        let log = match remote.kind {
            HostKind::GitLab => self.gitlab(remote, "GET", &format!("jobs/{id}/trace"))?,
            HostKind::GitHub => {
                let github = |args: &[&str]| self.run_at(HostKind::GitHub, Some(&remote.host), args);
                let failed = github(&["run", "view", "--job", id, "--log-failed", "-R", &remote.slug]);
                match failed {
                    Ok(log) if !log.trim().is_empty() => log,
                    // `gh` gives no log while other jobs of the run are still going; GitHub itself does.
                    _ => github(&["api", &format!("repos/{}/actions/jobs/{id}/logs", remote.slug)])?,
                }
            }
            HostKind::Bitbucket => bail!("The log of a step is read on Bitbucket"),
        };
        Ok(log_end(&log))
    }

    /// What can be done to a pipeline on its host, each by the name the interface knows it under.
    fn pipeline_can(&self, remote: &Remote) -> Value {
        let (github, gitlab) = (remote.kind == HostKind::GitHub, remote.kind == HostKind::GitLab);
        // Bitbucket Cloud starts, stops and goes on; it runs nothing of a pipeline again by itself.
        let bitbucket = remote.kind == HostKind::Bitbucket
            && self.bitbucket(remote).is_ok_and(|bitbucket| bitbucket.runs_pipelines());
        json!({
            // GitLab starts a pipeline for a branch on request, and has jobs that wait to be started
            // and jobs that can be stopped one by one. On GitHub a run starts from what its workflow listens to.
            "runNew": gitlab || bitbucket,
            "playJob": gitlab || bitbucket,
            "cancelJob": gitlab,
            "cancelRun": github || gitlab || bitbucket,
            "retryRun": github || gitlab,
            "retryJob": github || gitlab,
            "retryFailed": github || gitlab,
            "readLog": github || gitlab,
        })
    }
}

impl Manager {
    /// The pipeline of a task's branch, with what can be done to it on that host.
    pub fn pipeline_of(&self, task_id: &str) -> Result<Value> {
        let (_, _, branch, remote) = self.request_place(task_id)?;
        let pipeline = self
            .hosts
            .pipeline(&remote, &branch, self.request_number(task_id))
            .map_err(|error| crate::hosts::said_plainly(&remote, error))?;
        Ok(json!({
            "host": remote.kind.name(),
            "branch": branch,
            "pipeline": pipeline,
            "can": self.hosts.pipeline_can(&remote),
        }))
    }

    /// Does one thing to the pipeline of a task's branch and says so in the conversation.
    pub fn pipeline_act(&self, task_id: &str, what: &str, id: &str, name: &str) -> Result<()> {
        let (_, _, branch, remote) = self.request_place(task_id)?;
        self.hosts.pipeline_act(&remote, &branch, what, id)?;
        let name: String = name.chars().filter(|letter| !letter.is_control()).take(80).collect();
        let host = remote.kind.name();
        let said = match what {
            "retryJob" => format!("The job “{name}” was started again on {host}."),
            "playJob" => format!("The job “{name}” was started on {host}."),
            "cancelJob" => format!("The job “{name}” was stopped on {host}."),
            "retryRun" => format!("“{name}” was started again on {host}."),
            "retryFailed" => format!("The failed jobs of “{name}” were started again on {host}."),
            "cancelRun" => format!("“{name}” was stopped on {host}."),
            _ => format!("A new pipeline was started for {branch} on {host}."),
        };
        self.emit(task_id, json!({ "type": "tracker", "text": said }));
        Ok(())
    }

    /// The end of the log of one job of a task's branch.
    pub fn pipeline_log(&self, task_id: &str, id: &str) -> Result<Value> {
        let (_, _, _, remote) = self.request_place(task_id)?;
        let log = self.hosts.job_log(&remote, id).map_err(|error| crate::hosts::said_plainly(&remote, error))?;
        Ok(json!({ "log": log }))
    }

    /// Starts every job of the pipeline of a task's branch that waits for a person, says in the
    /// conversation what came of it, and answers that with how the pipeline looks right after.
    pub fn pipeline_start_waiting(&self, task_id: &str) -> Result<Value> {
        let (_, _, branch, remote) = self.request_place(task_id)?;
        let done = self
            .hosts
            .start_waiting(&remote, &branch, self.request_number(task_id))
            .map_err(|error| crate::hosts::said_plainly(&remote, error))?;
        self.emit(task_id, json!({ "type": "tracker", "text": started_words(&done, remote.kind) }));
        // The request's checks moved: whatever shows them reads them again.
        self.broadcast("mr.changed", json!({ "taskId": task_id }));
        let mut info = self.pipeline_of(task_id)?;
        info["started"] = json!(done);
        Ok(info)
    }
}

/// What starting the waiting jobs came to, in a sentence for the conversation.
fn started_words(done: &Started, kind: HostKind) -> String {
    let host = kind.name();
    let mut said = Vec::new();
    if !done.started.is_empty() {
        let list = done.started.iter().map(|name| format!("“{name}”")).collect::<Vec<_>>().join(", ");
        said.push(match kind {
            HostKind::GitLab | HostKind::Bitbucket => format!("Started on {host}: {list}."),
            HostKind::GitHub => format!("Approved {list} on {host}: the jobs that waited for it go on."),
        });
    }
    for refusal in &done.refused {
        said.push(format!("{host} refused “{}”: {}", refusal.name, refusal.said.trim_end_matches('.')));
    }
    said.join(" ")
}

/// The commands of the interface that are about pipelines.
pub async fn command(manager: &Arc<Manager>, method: &str, params: &Value) -> Result<Value> {
    let text =
        |name: &str| params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"));
    let task_id = text("taskId")?.to_string();
    let manager = manager.clone();
    match method {
        "ci.get" => tokio::task::spawn_blocking(move || manager.pipeline_of(&task_id)).await?,
        "ci.startWaiting" => tokio::task::spawn_blocking(move || manager.pipeline_start_waiting(&task_id)).await?,
        "ci.log" => {
            let id = text("id")?.to_string();
            tokio::task::spawn_blocking(move || manager.pipeline_log(&task_id, &id)).await?
        }
        "ci.act" => {
            let (what, id) = (text("what")?.to_string(), text("id").unwrap_or_default().to_string());
            let name = text("name").unwrap_or_default().to_string();
            tokio::task::spawn_blocking(move || {
                manager.pipeline_act(&task_id, &what, &id, &name)?;
                // What it looks like right after: the host needs a moment, so this may still show the old state.
                manager.pipeline_of(&task_id)
            })
            .await?
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_end_of_a_log_is_read_without_what_is_for_the_terminal() {
        // As GitLab's runner writes it: colours, folded sections, and its own words after the job.
        let gitlab = "\u{1b}[0KRunning with gitlab-runner\u{1b}[0;m\nsection_start:1731405600:step_script\r\u{1b}[0K\u{1b}[36;1mExecuting\u{1b}[0;m\n\u{1b}[31m✕\u{1b}[39m policy.spec.ts:41 saves a policy\n  expected \"Saved\"\n\nsection_end:1731405601:step_script\r\u{1b}[0Ksection_start:1731405601:cleanup\r\u{1b}[0KCleaning up project directory and file based variables\n\u{1b}[31;1mERROR: Job failed: exit code 1\n";
        assert_eq!(
            log_end(gitlab),
            "Running with gitlab-runner\nExecuting\n✕ policy.spec.ts:41 saves a policy\n  expected \"Saved\""
        );
        // As `gh run view --log-failed` prints it, and as GitHub's API gives the same.
        let github = "e2e\tRun tests\t\u{feff}2026-11-12T10:00:00.1234567Z ##[group]Run npm test\ne2e\tRun tests\t2026-11-12T10:00:00.2234567Z ##[endgroup]\ne2e\tRun tests\t2026-11-12T10:00:01.1234567Z   1 failed\ne2e\tRun tests\t2026-11-12T10:00:02.1234567Z ##[error]Process completed with exit code 1.\n";
        assert_eq!(log_end(github), "Run npm test\n  1 failed");
        assert_eq!(log_end("2026-11-12T10:00:00.1234567Z a\tb\tc\n2026-11-12T10:00:00.1234567Z\n"), "a\tb\tc");
        // Nothing but the runner's words is still something; an empty log is empty.
        assert_eq!(log_end("ERROR: Job failed: exit code 1\n"), "ERROR: Job failed: exit code 1");
        assert_eq!(log_end(""), "");
        // Only the end of a long one, and no line without an end.
        let long: String = (1..=200).map(|n| format!("line {n}\n")).collect();
        let end = log_end(&long);
        assert_eq!((end.lines().count(), end.lines().next()), (LOG_LINES, Some("line 141")));
        assert_eq!(log_end(&"x".repeat(5000)).chars().count(), LOG_WIDTH + 1);
    }

    #[test]
    fn a_gitlab_pipeline_is_one_run_with_its_jobs_in_the_order_of_the_stages() {
        let pipeline = r#"{"id":991,"status":"failed","sha":"0123456789abcdef","web_url":"https://gitlab.example.com/g/p/-/pipelines/991"}"#;
        // Newest first, as GitLab answers.
        let jobs = r#"[
            {"id":5003,"name":"deploy","stage":"deploy","status":"manual","web_url":"u3","allow_failure":false},
            {"id":5002,"name":"unit","stage":"test","status":"failed","web_url":"u2","allow_failure":false},
            {"id":5001,"name":"lint","stage":"test","status":"success","web_url":"u1","allow_failure":true}
        ]"#;
        let read = parse_gitlab_pipeline(pipeline, jobs).unwrap();
        assert_eq!((read.state, read.commit.as_str()), ("failed", "01234567"));
        assert_eq!(read.runs.len(), 1);
        let run = &read.runs[0];
        assert_eq!((run.id.as_str(), run.name.as_str(), run.state), ("991", "Pipeline #991", "failed"));
        let jobs: Vec<(&str, &str, State)> =
            run.jobs.iter().map(|j| (j.name.as_str(), j.stage.as_str(), j.state)).collect();
        assert_eq!(jobs, [("lint", "test", "passed"), ("unit", "test", "failed"), ("deploy", "deploy", "manual")]);
        assert!(run.jobs[0].allowed_to_fail && !run.jobs[1].allowed_to_fail);
    }

    #[test]
    fn gitlabs_words_and_githubs_words_become_the_same_few() {
        for (theirs, ours) in [
            ("success", "passed"),
            ("failed", "failed"),
            ("running", "running"),
            ("created", "pending"),
            ("waiting_for_resource", "pending"),
            ("manual", "manual"),
            ("canceled", "canceled"),
            ("skipped", "skipped"),
            ("a word of next year", "pending"),
        ] {
            assert_eq!(gitlab_state(theirs), ours, "{theirs}");
        }
        for ((status, conclusion), ours) in [
            (("completed", "success"), "passed"),
            (("completed", "failure"), "failed"),
            (("completed", "timed_out"), "failed"),
            (("completed", "cancelled"), "canceled"),
            (("completed", "skipped"), "skipped"),
            (("in_progress", ""), "running"),
            (("queued", ""), "pending"),
            // Held by an environment until its reviewers or its timer let it go.
            (("waiting", ""), "manual"),
            // `gh` prints them in capitals in some of its answers.
            (("COMPLETED", "SUCCESS"), "passed"),
        ] {
            assert_eq!(github_state(status, conclusion), ours, "{status} {conclusion}");
        }
        assert_eq!(worst(["passed", "running", "failed"].into_iter()), "failed");
        assert_eq!(worst(["passed", "pending"].into_iter()), "pending");
        assert_eq!(worst(["passed", "skipped"].into_iter()), "passed");
        assert_eq!(worst(std::iter::empty()), "skipped");
    }

    #[test]
    fn githubs_runs_for_the_newest_commit_are_the_pipeline_each_workflow_once() {
        let listed = r#"[
            {"databaseId":30,"status":"completed","conclusion":"failure","workflowName":"CI","url":"r30","headSha":"aaaa1111bbbb"},
            {"databaseId":29,"status":"completed","conclusion":"success","workflowName":"Docs","url":"r29","headSha":"aaaa1111bbbb"},
            {"databaseId":28,"status":"completed","conclusion":"failure","workflowName":"CI","url":"r28","headSha":"aaaa1111bbbb"},
            {"databaseId":20,"status":"completed","conclusion":"success","workflowName":"CI","url":"r20","headSha":"0000oldcommit"}
        ]"#;
        let (commit, runs) = parse_github_runs(listed).unwrap();
        assert_eq!(commit, "aaaa1111");
        let names: Vec<(&str, &str, State)> =
            runs.iter().map(|run| (run.id.as_str(), run.name.as_str(), run.state)).collect();
        // The older try of CI for the same commit and the run for the older commit are history.
        assert_eq!(names, [("30", "CI", "failed"), ("29", "Docs", "passed")]);
        assert!(parse_github_runs("[]").unwrap().1.is_empty());

        let jobs = parse_github_jobs(
            r#"{"jobs":[{"databaseId":77,"name":"test (ubuntu)","status":"completed","conclusion":"failure","url":"j77"},
                        {"databaseId":78,"name":"lint","status":"in_progress","conclusion":"","url":"j78"}]}"#,
        )
        .unwrap();
        let read: Vec<(&str, &str, State)> = jobs.iter().map(|j| (j.id.as_str(), j.name.as_str(), j.state)).collect();
        assert_eq!(read, [("77", "test (ubuntu)", "failed"), ("78", "lint", "running")]);
    }

    #[test]
    fn a_github_run_waits_for_a_person_only_when_an_environment_has_reviewers() {
        let pending = r#"[
            {"environment":{"id":161,"name":"production"},"wait_timer":0,"current_user_can_approve":true,
             "reviewers":[{"type":"User","reviewer":{"login":"jonas"}},{"type":"Team","reviewer":{"name":"Platform","slug":"platform"}}]},
            {"environment":{"id":162,"name":"staging"},"wait_timer":30,"current_user_can_approve":false,"reviewers":[]}
        ]"#;
        let reviews = parse_pending_deployments(pending).unwrap();
        // The one that only waits for its timer needs nobody, and nobody approves it.
        assert_eq!(
            reviews,
            [Review {
                id: "161".into(),
                environment: "production".into(),
                can_approve: true,
                reviewers: vec!["jonas".into(), "Platform".into()],
            }]
        );

        let jobs = parse_github_jobs(
            r#"{"jobs":[{"databaseId":80,"name":"build","status":"completed","conclusion":"success","url":"j80"},
                        {"databaseId":81,"name":"deploy","status":"waiting","conclusion":"","url":"j81"}]}"#,
        )
        .unwrap();
        let run = |jobs: Vec<Job>| Run {
            id: "31".into(),
            name: "Deploy".into(),
            state: "manual",
            url: "r31".into(),
            jobs,
            reviews: vec![],
        };
        let mut held = run(jobs.clone());
        held_by(&mut held, reviews);
        assert_eq!((held.state, held.jobs[1].state, held.reviews.len()), ("manual", "manual", 1));
        // A timer is waited for by itself: the job is only pending.
        let mut timed = run(jobs);
        let only_a_timer = r#"[{"environment":{"id":162,"name":"staging"},"wait_timer":30,"reviewers":[]}]"#;
        held_by(&mut timed, parse_pending_deployments(only_a_timer).unwrap());
        assert_eq!((timed.state, timed.jobs[1].state, timed.reviews.len()), ("pending", "pending", 0));
        assert_eq!(timed.jobs[0].state, "passed");
    }

    #[test]
    fn what_came_of_starting_the_waiting_jobs_is_said_in_a_sentence() {
        let done = Started {
            started: vec!["deploy-staging".into(), "smoke".into()],
            refused: vec![Refusal { name: "deploy-prod".into(), said: "403 Forbidden.".into() }],
        };
        assert_eq!(
            started_words(&done, HostKind::GitLab),
            "Started on GitLab: “deploy-staging”, “smoke”. GitLab refused “deploy-prod”: 403 Forbidden"
        );
        let approved = Started { started: vec!["production".into()], refused: vec![] };
        assert_eq!(
            started_words(&approved, HostKind::GitHub),
            "Approved “production” on GitHub: the jobs that waited for it go on."
        );
    }

    #[test]
    fn a_project_and_a_branch_stand_in_an_address_as_one_piece_each() {
        assert_eq!(in_path("group/sub/project"), "group%2Fsub%2Fproject");
        assert_eq!(in_path("fix/app-12330 hide&seek"), "fix%2Fapp-12330%20hide%26seek");
        assert_eq!(in_path("plain-name_1.2~x"), "plain-name_1.2~x");
    }

    #[test]
    fn only_a_number_is_taken_for_a_job_or_a_run() {
        assert_eq!(id_of("5002").unwrap(), "5002");
        for bad in ["", "12/retry", "-1", "1 2", "../x", "123456789012345678901"] {
            assert!(id_of(bad).is_err(), "{bad}");
        }
    }
}
