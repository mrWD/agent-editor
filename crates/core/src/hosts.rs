//! The services a project lives on: GitHub, GitLab and Bitbucket for code and
//! merge requests, the first two for issues as well, Linear for issues. Jira,
//! the other place for issues, has a file of its own (see `jira`).
//!
//! GitHub and GitLab are reached through their own command-line tools, `gh`
//! and `glab`. That way the core never holds their passwords or tokens: the
//! user signs in once with the tool, and the core asks the tool. Linear has no
//! such tool, so it is asked over its API with a key the user gives, and so is
//! Bitbucket, whose side of every question here is in `bitbucket`.
//!
//! Everything here blocks and may use the network. Call it from `spawn_blocking`.

use crate::bitbucket::Bitbucket;
use crate::tools::find_program;
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, RwLock};
use std::time::Duration;

/// How long a request to Linear may take.
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum HostKind {
    GitHub,
    GitLab,
    Bitbucket,
}

impl HostKind {
    pub fn name(self) -> &'static str {
        match self {
            HostKind::GitHub => "GitHub",
            HostKind::GitLab => "GitLab",
            HostKind::Bitbucket => "Bitbucket",
        }
    }
    /// The command-line tool the host is reached through. Bitbucket has none: nothing here is run
    /// or installed for it, it is asked over its API.
    pub fn tool(self) -> &'static str {
        match self {
            HostKind::GitHub => "gh",
            HostKind::GitLab => "glab",
            HostKind::Bitbucket => "",
        }
    }
    /// The page that says how to install the tool, for a computer this app cannot install it on.
    pub fn tool_page(self) -> &'static str {
        match self {
            HostKind::GitHub => "https://cli.github.com",
            HostKind::GitLab => "https://gitlab.com/gitlab-org/cli#installation",
            HostKind::Bitbucket => "",
        }
    }
    /// The tool's name in winget, the package manager of Windows.
    fn winget_id(self) -> &'static str {
        match self {
            HostKind::GitHub => "GitHub.cli",
            HostKind::GitLab => "GLab.GLab",
            HostKind::Bitbucket => "",
        }
    }
    /// What is said when the tool is not on this computer. The interface offers to install it
    /// when it reads these words, so they stay as they are.
    pub fn tool_missing(self) -> String {
        format!("The `{}` command was not found. Install it to work with {} from here.", self.tool(), self.name())
    }
    /// What a request to merge a branch is called there.
    pub fn request_word(self) -> &'static str {
        match self {
            HostKind::GitHub | HostKind::Bitbucket => "pull request",
            HostKind::GitLab => "merge request",
        }
    }
    /// The same, as short as people say it.
    pub fn request_short(self) -> &'static str {
        match self {
            HostKind::GitHub | HostKind::Bitbucket => "PR",
            HostKind::GitLab => "MR",
        }
    }
    /// The name it goes by between the core and the interface.
    pub fn id(self) -> &'static str {
        match self {
            HostKind::GitHub => "github",
            HostKind::GitLab => "gitlab",
            HostKind::Bitbucket => "bitbucket",
        }
    }
}

/// Where a repository lives, read from the address of its remote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub kind: HostKind,
    /// The server, such as `github.com`.
    pub host: String,
    /// The owner and the repository: `owner/name`, or `group/subgroup/name` on GitLab. On a
    /// Bitbucket of a company's own the owner is the key of a project, or `~name` for a person.
    pub slug: String,
}

/// What moving an issue fails with when the Linear key may only read.
pub const READ_ONLY_KEY: &str = "the Linear key kept here may only read";

/// What is said of a project whose remote is none of the hosts this app knows.
pub(crate) const NOWHERE: &str = "This project's remote is not on GitHub, GitLab or Bitbucket";

/// Reads `git@github.com:owner/repo.git`, `https://gitlab.com/group/repo` and the like.
/// `None` for an address that is on none of the hosts, such as a folder on disk.
pub fn parse_remote(address: &str) -> Option<Remote> {
    let address = address.trim();
    let after = ["https://", "http://", "ssh://"].iter().find_map(|scheme| address.strip_prefix(scheme));
    let (place, path) = match after {
        Some(after) => after.split_once('/')?,
        // `git@host:path`: what follows the colon is no port here.
        None => address.split_once(':').filter(|(left, _)| left.contains('@') && !left.contains('/'))?,
    };
    // A name and password before the host are not part of where it lives.
    let place = place.rsplit('@').next()?;
    let (host, port) = place.split_once(':').map_or((place, None), |(host, port)| (host, Some(port)));
    let host = host.to_lowercase();
    let slug = path.trim_matches('/').trim_end_matches(".git").to_string();
    if slug.is_empty() || !slug.contains('/') {
        return None;
    }
    if host == "github.com" || host.starts_with("github.") {
        Some(Remote { kind: HostKind::GitHub, host, slug })
    } else if host.contains("gitlab") {
        Some(Remote { kind: HostKind::GitLab, host, slug })
    } else if host == "bitbucket.org" || host.ends_with(".bitbucket.org") {
        // `altssh.bitbucket.org` is the same place, for those whose network lets only port 443 out.
        Some(Remote { kind: HostKind::Bitbucket, host: "bitbucket.org".into(), slug })
    } else {
        let slug = on_own_bitbucket(&host, port, &slug)?;
        Some(Remote { kind: HostKind::Bitbucket, host, slug })
    }
}

/// `project/repository` on a Bitbucket of a company's own, which may be called anything: over https
/// it says `scm` before the two, wherever it is, and over ssh it listens on a port of its own.
fn on_own_bitbucket(host: &str, port: Option<&str>, path: &str) -> Option<String> {
    let pieces: Vec<&str> = path.split('/').collect();
    let (before, last) = pieces.split_at(pieces.len().checked_sub(2)?);
    let named = host.contains("bitbucket") || host.starts_with("stash.") || port == Some("7999");
    (before.last() == Some(&"scm") || (before.is_empty() && named)).then(|| last.join("/"))
}

/// The address of a service on a server of the user's own ("Jira", "Bitbucket") out of what was
/// typed: the address of any page of it will do. `pages` are the names its pages begin with; what
/// stands before them is a path the server may keep the service under.
pub(crate) fn address_typed(typed: &str, service: &str, example: &str, pages: &[&str]) -> Result<String> {
    let say = || anyhow!("Give the address of your {service}, such as {example}");
    let typed = typed.trim();
    let whole = if typed.contains("://") { typed.to_string() } else { format!("https://{typed}") };
    let url = url::Url::parse(&whole).map_err(|_| say())?;
    let host = url.host_str().unwrap_or_default().to_string();
    let local = ["127.0.0.1", "localhost", "[::1]"].contains(&host.as_str());
    if url.scheme() == "http" && !local {
        bail!("The address of your {service} has to begin with https://: the token must not travel in the open");
    }
    if !["https", "http"].contains(&url.scheme()) || !(local || host.contains('.')) {
        return Err(say());
    }
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    let pieces = url.path_segments().into_iter().flatten();
    let path = pieces.take_while(|piece| !piece.is_empty() && !pages.contains(piece));
    let path = path.map(|piece| format!("/{piece}")).collect::<String>();
    Ok(format!("{}://{host}{port}{path}", url.scheme()))
}

/// Where the repository in `root` lives, by its `origin` remote (or its first remote).
/// The address is read as it is written in the configuration, before any rewriting rules.
pub fn remote_of(root: &Path) -> Option<Remote> {
    let ask = |args: &[&str]| -> Option<String> {
        let output = Command::new("git").arg("-C").arg(root).args(args).output().ok()?;
        output.status.success().then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
    };
    let address =
        ask(&["config", "--get", "remote.origin.url"]).filter(|address| !address.is_empty()).or_else(|| {
            // "remote.<name>.url <address>" for every remote; the first one will do.
            let all = ask(&["config", "--get-regexp", r"^remote\..*\.url$"])?;
            all.lines().next()?.split_once(' ').map(|(_, address)| address.to_string())
        })?;
    parse_remote(&address)
}

/// Something to do, from a tracker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Issue {
    /// How people call it: `#12` on GitHub and GitLab, `APP-214` in Linear and Jira.
    pub key: String,
    /// What the tracker's own commands need: the number, or Linear's id.
    pub id: String,
    pub title: String,
    pub url: String,
    /// The tracker's name for where it stands, such as "open" or "In progress".
    pub state: String,
    pub body: String,
    pub labels: Vec<String>,
    pub assignee: Option<String>,
    /// When it last changed, in milliseconds.
    pub updated_at: u64,
    /// What is attached to it in the tracker: a title and an address each. Linear
    /// keeps here what other services say about the issue, such as the error in
    /// Sentry it was made from; an issue may have nothing but that.
    #[serde(default)]
    pub links: Vec<IssueLink>,
    /// What kind of state it is in, where the tracker says: Linear's "triage", "backlog",
    /// "unstarted" or "started". A list is put in the order of the work by this, not by the
    /// names a team gave its states. Empty where the tracker has no such thing.
    #[serde(default)]
    pub state_type: String,
    /// The cycle it is planned for, where the tracker has cycles and it is in one.
    #[serde(default)]
    pub cycle: Option<IssueCycle>,
    /// The project it belongs to, where the tracker has projects (Linear's, such as "Appose Agent").
    #[serde(default)]
    pub project: Option<String>,
    /// How urgent it is, as Linear numbers it: 1 urgent, 2 high, 3 medium, 4 low, 0 none set.
    #[serde(default)]
    pub priority: u8,
    /// The tracker's word for the priority: "Urgent", "High", "Medium", "Low", "No priority".
    /// Empty where the tracker has no priority.
    #[serde(default)]
    pub priority_label: String,
}

/// A cycle of Linear: a stretch of days a team plans its work for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IssueCycle {
    pub number: u64,
    /// The name the team gave it. Empty for one that has only its number.
    pub name: String,
    /// When it begins and ends, in milliseconds.
    pub starts_at: u64,
    pub ends_at: u64,
}

/// Something attached to an issue.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssueLink {
    pub title: String,
    pub url: String,
}

/// How the automatic checks of a request stand.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Checks {
    /// "none", "pending", "waiting" (for someone to start a manual job), "passed" or "failed".
    pub state: &'static str,
    pub passed: usize,
    pub failed: usize,
    pub pending: usize,
}

/// A pull request or merge request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub number: u64,
    pub title: String,
    pub url: String,
    /// "open", "merged" or "closed".
    pub state: &'static str,
    pub draft: bool,
    /// False when it conflicts with its target; `None` when the host has not worked it out yet.
    pub mergeable: Option<bool>,
    pub checks: Checks,
    /// "approved", "changes_requested", "review_required" or "none".
    pub review: &'static str,
}

/// Who approved a request, and what the signed-in user may do about it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    /// The names of the people who approved it.
    pub by: Vec<String>,
    /// The signed-in user is among them.
    pub mine: bool,
    /// The signed-in user may approve it: not its author on GitHub and Bitbucket, as GitLab's rules say there.
    pub can_approve: bool,
    /// An approval of one's own can be taken back from here: on GitLab and Bitbucket. GitHub has no command for it.
    pub can_take_back: bool,
}

/// What a reviewer wrote about a line of a pull request or merge request, and nobody has settled yet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Comment {
    /// What the host needs to answer it.
    pub id: String,
    pub author: String,
    /// When it was written, in milliseconds. 0 when the host does not say.
    pub at: u64,
    /// The file and line it is about, when it is about a line.
    pub path: Option<String>,
    pub line: Option<u64>,
    pub body: String,
    pub url: String,
}

/// The open review threads of a pull request, asked of GitHub in one question.
const GITHUB_THREADS: &str = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100){nodes{isResolved comments(first:1){nodes{databaseId author{login} path line originalLine body url createdAt}}}}}}}";

/// Review threads as GitHub's GraphQL answers them. Settled threads are left out.
pub fn parse_github_comments(json: &str) -> Result<Vec<Comment>> {
    let value: Value = serde_json::from_str(json).context("GitHub's answer is not JSON")?;
    let threads = value
        .pointer("/data/repository/pullRequest/reviewThreads/nodes")
        .and_then(Value::as_array)
        .ok_or_else(|| anyhow!("GitHub's answer has no review threads in it"))?;
    let mut comments = Vec::new();
    for thread in threads.iter().filter(|thread| thread["isResolved"] != true) {
        let first = &thread["comments"]["nodes"][0];
        let Some(id) = first["databaseId"].as_u64() else { continue };
        comments.push(Comment {
            id: id.to_string(),
            author: first["author"]["login"].as_str().unwrap_or("someone").to_string(),
            at: first["createdAt"].as_str().map(parse_time).unwrap_or(0),
            path: first["path"].as_str().map(str::to_string),
            line: first["line"].as_u64().or_else(|| first["originalLine"].as_u64()),
            body: first["body"].as_str().unwrap_or_default().trim().to_string(),
            url: first["url"].as_str().unwrap_or_default().to_string(),
        });
    }
    Ok(comments)
}

/// Discussions of a merge request as GitLab's API lists them. Settled ones and
/// GitLab's own notes ("changed the description") are left out.
pub fn parse_gitlab_comments(json: &str) -> Result<Vec<Comment>> {
    let value: Value = serde_json::from_str(json).context("GitLab's answer is not JSON")?;
    let discussions = value.as_array().ok_or_else(|| anyhow!("GitLab's answer is not a list of discussions"))?;
    let mut comments = Vec::new();
    for discussion in discussions {
        let first = &discussion["notes"][0];
        if first["system"] == true || first["resolvable"] != true || first["resolved"] == true {
            continue;
        }
        let Some(id) = discussion["id"].as_str() else { continue };
        comments.push(Comment {
            id: id.to_string(),
            author: first["author"]["username"].as_str().unwrap_or("someone").to_string(),
            at: first["created_at"].as_str().map(parse_time).unwrap_or(0),
            path: first["position"]["new_path"].as_str().map(str::to_string),
            line: first["position"]["new_line"].as_u64().or_else(|| first["position"]["old_line"].as_u64()),
            body: first["body"].as_str().unwrap_or_default().trim().to_string(),
            url: String::new(),
        });
    }
    Ok(comments)
}

/// A GitLab project's path as its API wants it: `group/sub/name` with the slashes written out.
fn gitlab_project(slug: &str) -> String {
    slug.replace('/', "%2F")
}

impl Request {
    /// Open, no conflicts, checks green or absent, and nobody asked for changes.
    pub fn ready(&self) -> bool {
        self.state == "open"
            && !self.draft
            && self.mergeable != Some(false)
            && matches!(self.checks.state, "passed" | "none")
            && self.review != "changes_requested"
    }
}

/// Whether a tool's complaint means that the host has no such repository, or none this account may
/// see: the two are told alike, on purpose.
fn no_such_repository(complaint: &str) -> bool {
    let said = complaint.to_lowercase();
    said.contains("http 404")
        || said.contains("404 project not found")
        || said.contains("could not resolve to a repository")
}

/// What a host's tool complained of, in a sentence a person can act on where the tool gave an
/// address and a code. Anything else is passed on as the tool said it.
pub(crate) fn said_plainly(remote: &Remote, error: anyhow::Error) -> anyhow::Error {
    if !no_such_repository(&format!("{error:#}")) {
        return error;
    }
    anyhow!(
        "{} knows no repository {} that this account can see. Push the project there first, or sign in to an account that can see it.",
        remote.kind.name(),
        remote.slug
    )
}

/// Why a tool did not start, in words for the user. Only a tool that is not there is "not found":
/// one that is there and cannot be started says what stopped it.
fn could_not_start(kind: HostKind, tool: &Path, error: &std::io::Error) -> anyhow::Error {
    if error.kind() == std::io::ErrorKind::NotFound {
        anyhow!("{}", kind.tool_missing())
    } else {
        anyhow!("`{}` is at {} but could not be started: {error}", kind.tool(), tool.display())
    }
}

/// The end of what a package manager printed, where it says what went wrong: a few lines, on one line.
fn last_words(said: &str) -> String {
    let lines: Vec<&str> = said.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let end = lines[lines.len().saturating_sub(3)..].join(" ");
    let end = end.trim_end_matches('.');
    if end.chars().count() > 400 {
        let cut: String = end.chars().rev().take(400).collect::<Vec<_>>().into_iter().rev().collect();
        format!("…{cut}")
    } else if end.is_empty() {
        "it said nothing".into()
    } else {
        end.to_string()
    }
}

/// Milliseconds since 1970 for a time like `2026-11-12T19:05:30Z`. Zero when it cannot be read.
pub(crate) fn parse_time(text: &str) -> u64 {
    let digits = |from: usize, len: usize| text.get(from..from + len).and_then(|part| part.parse::<i64>().ok());
    let (Some(year), Some(month), Some(day)) = (digits(0, 4), digits(5, 2), digits(8, 2)) else {
        return 0;
    };
    let (hour, minute, second) = (digits(11, 2).unwrap_or(0), digits(14, 2).unwrap_or(0), digits(17, 2).unwrap_or(0));
    // Days from 1970-01-01, by the usual civil-calendar arithmetic.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let year_of_era = y.rem_euclid(400);
    let day_of_year = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second;
    u64::try_from(seconds).unwrap_or(0) * 1000
}

fn text_of(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn names(value: &Value, key: &str, field: &str) -> Vec<String> {
    value
        .get(key)
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                // GitHub gives objects with a name; GitLab gives plain words.
                .filter_map(|item| item.as_str().or_else(|| item.get(field).and_then(Value::as_str)))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Issues as `gh issue list --json …` prints them.
pub fn parse_github_issues(json: &str) -> Result<Vec<Issue>> {
    let list: Vec<Value> = serde_json::from_str(json).context("GitHub's answer could not be read")?;
    Ok(list
        .iter()
        .map(|item| {
            let number = item.get("number").and_then(Value::as_u64).unwrap_or(0);
            Issue {
                key: format!("#{number}"),
                id: number.to_string(),
                title: text_of(item, "title"),
                url: text_of(item, "url"),
                state: text_of(item, "state").to_lowercase(),
                body: text_of(item, "body"),
                labels: names(item, "labels", "name"),
                assignee: names(item, "assignees", "login").into_iter().next(),
                updated_at: parse_time(&text_of(item, "updatedAt")),
                links: vec![],
                state_type: String::new(),
                cycle: None,
                project: None,
                priority: 0,
                priority_label: String::new(),
            }
        })
        .collect())
}

/// Issues as `glab issue list --output json` prints them.
pub fn parse_gitlab_issues(json: &str) -> Result<Vec<Issue>> {
    let list: Vec<Value> = serde_json::from_str(json).context("GitLab's answer could not be read")?;
    Ok(list
        .iter()
        .map(|item| {
            let number = item.get("iid").and_then(Value::as_u64).unwrap_or(0);
            let state = text_of(item, "state");
            Issue {
                key: format!("#{number}"),
                id: number.to_string(),
                title: text_of(item, "title"),
                url: text_of(item, "web_url"),
                state: if state == "opened" { "open".into() } else { state },
                body: text_of(item, "description"),
                labels: names(item, "labels", "name"),
                assignee: names(item, "assignees", "username").into_iter().next(),
                updated_at: parse_time(&text_of(item, "updated_at")),
                links: vec![],
                state_type: String::new(),
                cycle: None,
                project: None,
                priority: 0,
                priority_label: String::new(),
            }
        })
        .collect())
}

/// A pull request as `gh pr view --json …` prints it.
pub fn parse_github_request(json: &str) -> Result<Request> {
    let item: Value = serde_json::from_str(json).context("GitHub's answer could not be read")?;
    let mut checks = Checks::default();
    for check in item.get("statusCheckRollup").and_then(Value::as_array).into_iter().flatten() {
        // A check run has a status and, once done, a conclusion; an older "status" has only a state.
        let done = check.get("status").and_then(Value::as_str).is_none_or(|status| status == "COMPLETED");
        let result = check.get("conclusion").or_else(|| check.get("state")).and_then(Value::as_str).unwrap_or_default();
        match (done, result) {
            (false, _) | (true, "PENDING" | "EXPECTED" | "") => checks.pending += 1,
            (true, "SUCCESS" | "NEUTRAL" | "SKIPPED") => checks.passed += 1,
            (true, _) => checks.failed += 1,
        }
    }
    checks.state = match (checks.failed, checks.pending, checks.passed) {
        (0, 0, 0) => "none",
        (0, 0, _) => "passed",
        (0, _, _) => "pending",
        _ => "failed",
    };
    Ok(Request {
        number: item.get("number").and_then(Value::as_u64).unwrap_or(0),
        title: text_of(&item, "title"),
        url: text_of(&item, "url"),
        state: match text_of(&item, "state").as_str() {
            "MERGED" => "merged",
            "CLOSED" => "closed",
            _ => "open",
        },
        draft: item.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        mergeable: match text_of(&item, "mergeable").as_str() {
            "MERGEABLE" => Some(true),
            "CONFLICTING" => Some(false),
            _ => None,
        },
        checks,
        review: match text_of(&item, "reviewDecision").as_str() {
            "APPROVED" => "approved",
            "CHANGES_REQUESTED" => "changes_requested",
            "REVIEW_REQUIRED" => "review_required",
            _ => "none",
        },
    })
}

/// A request with the branches it joins: what a task needs to go on with it instead of starting anew.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestBranch {
    pub number: u64,
    /// How people call it: "PR #128", "MR !48".
    pub name: String,
    pub title: String,
    pub url: String,
    /// "open", "merged" or "closed".
    pub state: &'static str,
    pub draft: bool,
    /// The branch the work is on.
    pub branch: String,
    /// The branch it is to be merged into.
    pub base: String,
    /// False for a request from a fork: its branch is in another repository, and cannot be gone on with here.
    pub own: bool,
    /// Who opened it, as the host names people: a login on GitHub, a user name on GitLab. Empty when not said.
    pub author: String,
    /// When it last changed, in milliseconds. Zero when not said.
    pub updated_at: u64,
    /// What it says of itself, in Markdown. Empty when not said.
    pub body: String,
}

/// The number of a request, read from its address, when the address is of a request in this very
/// repository: `https://github.com/owner/repo/pull/128`, `https://gitlab.com/group/repo/-/merge_requests/48`.
/// Whatever follows the number (`/diffs`, `#note_3`) is left out. `None` for any other address.
pub fn request_number_in(remote: &Remote, url: &str) -> Option<u64> {
    let rest = url.trim().strip_prefix("https://").or_else(|| url.trim().strip_prefix("http://"))?;
    let (host, path) = rest.split_once('/')?;
    if host.to_lowercase() != remote.host {
        return None;
    }
    let mark = match remote.kind {
        HostKind::GitHub => "/pull/",
        HostKind::GitLab => "/-/merge_requests/",
        HostKind::Bitbucket => "/pull-requests/",
    };
    let (slug, after) = path.split_once(mark)?;
    // A Bitbucket of a company's own: `projects/SHOP/repos/web`, or `users/ann/repos/web` for `~ann/web`.
    let pieces: Vec<&str> = slug.split('/').collect();
    let slug = match pieces.as_slice() {
        [.., "projects", project, "repos", name] if remote.kind == HostKind::Bitbucket => format!("{project}/{name}"),
        [.., "users", person, "repos", name] if remote.kind == HostKind::Bitbucket => format!("~{person}/{name}"),
        _ => slug.to_string(),
    };
    if !slug.eq_ignore_ascii_case(&remote.slug) {
        return None;
    }
    let digits: String = after.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

/// The fields of a pull request that `github_request_branch` reads, for `gh pr view` and `gh pr list`.
const GITHUB_REQUEST_BRANCH: &str =
    "number,title,url,state,isDraft,headRefName,baseRefName,isCrossRepository,author,updatedAt,body";

/// A pull request as `gh pr view --json number,title,url,state,isDraft,headRefName,baseRefName,isCrossRepository` prints it.
pub fn parse_github_request_branch(json: &str) -> Result<RequestBranch> {
    let item: Value = serde_json::from_str(json).context("GitHub's answer could not be read")?;
    Ok(github_request_branch(&item))
}

/// The open pull requests of a repository as `gh pr list --json …` prints them, the latest changed first.
pub fn parse_github_request_list(json: &str) -> Result<Vec<RequestBranch>> {
    let list: Vec<Value> = serde_json::from_str(json).context("GitHub's answer could not be read")?;
    let mut found: Vec<RequestBranch> = list.iter().map(github_request_branch).collect();
    found.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(b.number.cmp(&a.number)));
    Ok(found)
}

fn github_request_branch(item: &Value) -> RequestBranch {
    let number = item.get("number").and_then(Value::as_u64).unwrap_or(0);
    RequestBranch {
        number,
        name: format!("PR #{number}"),
        title: text_of(item, "title"),
        url: text_of(item, "url"),
        state: match text_of(item, "state").as_str() {
            "MERGED" => "merged",
            "CLOSED" => "closed",
            _ => "open",
        },
        draft: item.get("isDraft").and_then(Value::as_bool).unwrap_or(false),
        branch: text_of(item, "headRefName"),
        base: text_of(item, "baseRefName"),
        own: !item.get("isCrossRepository").and_then(Value::as_bool).unwrap_or(false),
        author: item.pointer("/author/login").and_then(Value::as_str).unwrap_or_default().to_string(),
        updated_at: parse_time(&text_of(item, "updatedAt")),
        body: text_of(item, "body"),
    }
}

/// A merge request as GitLab's API gives it.
pub fn parse_gitlab_request_branch(json: &str) -> Result<RequestBranch> {
    let item: Value = serde_json::from_str(json).context("GitLab's answer could not be read")?;
    Ok(gitlab_request_branch(&item))
}

/// The open merge requests of a project as GitLab's API lists them, the latest changed first.
pub fn parse_gitlab_request_list(json: &str) -> Result<Vec<RequestBranch>> {
    let list: Vec<Value> = serde_json::from_str(json).context("GitLab's answer could not be read")?;
    let mut found: Vec<RequestBranch> = list.iter().map(gitlab_request_branch).collect();
    found.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(b.number.cmp(&a.number)));
    Ok(found)
}

fn gitlab_request_branch(item: &Value) -> RequestBranch {
    let number = item.get("iid").and_then(Value::as_u64).unwrap_or(0);
    let project = |key: &str| item.get(key).and_then(Value::as_u64);
    RequestBranch {
        number,
        name: format!("MR !{number}"),
        title: text_of(item, "title"),
        url: text_of(item, "web_url"),
        state: match text_of(item, "state").as_str() {
            "merged" => "merged",
            "closed" | "locked" => "closed",
            _ => "open",
        },
        draft: item.get("draft").and_then(Value::as_bool).unwrap_or(false),
        branch: text_of(item, "source_branch"),
        base: text_of(item, "target_branch"),
        // Where the two are not said, the request is taken to be the repository's own.
        own: project("source_project_id") == project("target_project_id"),
        author: item.pointer("/author/username").and_then(Value::as_str).unwrap_or_default().to_string(),
        updated_at: parse_time(&text_of(item, "updated_at")),
        body: text_of(item, "description"),
    }
}

/// A merge request as `glab mr view --output json` prints it.
pub fn parse_gitlab_request(json: &str) -> Result<Request> {
    let item: Value = serde_json::from_str(json).context("GitLab's answer could not be read")?;
    let pipeline = item
        .get("head_pipeline")
        .or_else(|| item.get("pipeline"))
        .and_then(|p| p.get("status"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    let mut checks = Checks::default();
    checks.state = match pipeline {
        "" => "none",
        "success" | "skipped" => {
            checks.passed = 1;
            "passed"
        }
        // The pipeline stopped at a job that blocks it until someone starts it.
        "manual" => {
            checks.pending = 1;
            "waiting"
        }
        "failed" | "canceled" => {
            checks.failed = 1;
            "failed"
        }
        _ => {
            checks.pending = 1;
            "pending"
        }
    };
    let merge_status = text_of(&item, "detailed_merge_status");
    Ok(Request {
        number: item.get("iid").and_then(Value::as_u64).unwrap_or(0),
        title: text_of(&item, "title"),
        url: text_of(&item, "web_url"),
        state: match text_of(&item, "state").as_str() {
            "merged" => "merged",
            "closed" | "locked" => "closed",
            _ => "open",
        },
        draft: item.get("draft").and_then(Value::as_bool).unwrap_or(false),
        mergeable: match item.get("has_conflicts").and_then(Value::as_bool) {
            Some(true) => Some(false),
            Some(false) if merge_status != "checking" && merge_status != "unchecked" => Some(true),
            _ => None,
        },
        checks,
        review: match merge_status.as_str() {
            "not_approved" => "review_required",
            "requested_changes" => "changes_requested",
            _ => "none",
        },
    })
}

/// Who approved a pull request, from `gh pr view --json author,latestReviews`, for the user `me`.
pub fn parse_github_approval(json: &str, me: &str) -> Result<Approval> {
    let item: Value = serde_json::from_str(json).context("GitHub's answer could not be read")?;
    let author = item.pointer("/author/login").and_then(Value::as_str).unwrap_or_default();
    let by: Vec<String> = item
        .get("latestReviews")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|review| text_of(review, "state") == "APPROVED")
        .filter_map(|review| review.pointer("/author/login").and_then(Value::as_str).map(str::to_string))
        .collect();
    let mine = !me.is_empty() && by.iter().any(|login| login == me);
    // GitHub never lets the author approve their own pull request.
    Ok(Approval { mine, can_approve: !mine && !me.is_empty() && author != me, can_take_back: false, by })
}

/// Who approved a merge request, from GitLab's `approvals` of it, which speaks for the signed-in user.
pub fn parse_gitlab_approval(json: &str) -> Result<Approval> {
    let item: Value = serde_json::from_str(json).context("GitLab's answer could not be read")?;
    let by = item
        .get("approved_by")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|one| {
            let user = one.get("user")?;
            user.get("name").or_else(|| user.get("username")).and_then(Value::as_str).map(str::to_string)
        })
        .collect();
    let flag = |key: &str| item.get(key).and_then(Value::as_bool).unwrap_or(false);
    let mine = flag("user_has_approved");
    Ok(Approval { by, mine, can_approve: !mine && flag("user_can_approve"), can_take_back: mine })
}

/// Issues as Linear's API returns them.
pub fn parse_linear_issues(answer: &Value) -> Result<Vec<Issue>> {
    if let Some(errors) = answer.get("errors").and_then(Value::as_array).filter(|list| !list.is_empty()) {
        bail!("Linear refused: {}", text_of(&errors[0], "message"));
    }
    // A team's issues, the ones assigned to the person whose key it is, or one issue on its own.
    let one = answer.pointer("/data/issue").filter(|issue| issue.is_object()).map(std::slice::from_ref);
    let nodes = answer
        .pointer("/data/issues/nodes")
        .or_else(|| answer.pointer("/data/viewer/assignedIssues/nodes"))
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .or(one)
        .ok_or_else(|| anyhow!("Linear's answer has no issues in it"))?;
    Ok(nodes
        .iter()
        .map(|item| Issue {
            key: text_of(item, "identifier"),
            id: text_of(item, "id"),
            title: text_of(item, "title"),
            url: text_of(item, "url"),
            state: item.pointer("/state/name").and_then(Value::as_str).unwrap_or_default().to_string(),
            body: text_of(item, "description"),
            labels: item
                .pointer("/labels/nodes")
                .and_then(Value::as_array)
                .map(|list| list.iter().map(|label| text_of(label, "name")).collect())
                .unwrap_or_default(),
            assignee: item.pointer("/assignee/name").and_then(Value::as_str).map(str::to_string),
            updated_at: parse_time(&text_of(item, "updatedAt")),
            links: item
                .pointer("/attachments/nodes")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|link| IssueLink { title: text_of(link, "title"), url: text_of(link, "url") })
                .filter(|link| !link.url.is_empty())
                .collect(),
            state_type: item.pointer("/state/type").and_then(Value::as_str).unwrap_or_default().to_string(),
            cycle: item.get("cycle").filter(|cycle| cycle.is_object()).map(|cycle| IssueCycle {
                // Linear writes the number of a cycle as a number with a point.
                number: cycle.get("number").and_then(Value::as_f64).unwrap_or(0.0) as u64,
                name: text_of(cycle, "name"),
                starts_at: parse_time(&text_of(cycle, "startsAt")),
                ends_at: parse_time(&text_of(cycle, "endsAt")),
            }),
            project: item.pointer("/project/name").and_then(Value::as_str).map(str::to_string),
            // Linear writes the priority as a number with a point, as it does a cycle's.
            priority: item.get("priority").and_then(Value::as_f64).unwrap_or(0.0) as u8,
            priority_label: text_of(item, "priorityLabel"),
        })
        .collect())
}

/// Whether one of the command-line tools is there and signed in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolState {
    pub installed: bool,
    pub signed_in: bool,
    /// What to do when it is not ready, in words for the user.
    pub hint: Option<String>,
}

/// The way out to the services. Tests swap the tools for scripts and Linear for a local server.
///
/// A tool is named by its bare name, or by a path when it was set (`AE_GH`, `AE_GLAB`, `AE_DOCKER`
/// or a test). A bare name is looked for each time the tool is needed: see [`find_program`].
#[derive(Debug, Clone)]
pub struct Hosts {
    gh: PathBuf,
    glab: PathBuf,
    docker: PathBuf,
    installer: Installer,
    linear_url: String,
    /// The Bitbucket that is connected, if one is. The same for every copy of this.
    pub(crate) bitbucket: Arc<RwLock<Option<Bitbucket>>>,
}

/// What installs a missing `gh` or `glab`.
#[derive(Debug, Clone)]
enum Installer {
    /// Homebrew, or winget on Windows, wherever it is on this computer.
    Look,
    /// This program, which takes the arguments of Homebrew (`AE_BREW`, or a test's stand-in).
    At(PathBuf),
    /// Nothing: tests that never install.
    Nothing,
}

impl Default for Hosts {
    fn default() -> Self {
        Self::detect()
    }
}

impl Hosts {
    pub fn detect() -> Self {
        let named = |variable: &str| std::env::var_os(variable).filter(|value| !value.is_empty()).map(PathBuf::from);
        Self {
            gh: named("AE_GH").unwrap_or_else(|| PathBuf::from("gh")),
            glab: named("AE_GLAB").unwrap_or_else(|| PathBuf::from("glab")),
            docker: named("AE_DOCKER").unwrap_or_else(|| PathBuf::from("docker")),
            installer: named("AE_BREW").map_or(Installer::Look, Installer::At),
            linear_url: std::env::var("AE_LINEAR_URL").unwrap_or_else(|_| "https://api.linear.app/graphql".into()),
            bitbucket: Default::default(),
        }
    }

    pub fn with(gh: PathBuf, glab: PathBuf, docker: PathBuf, linear_url: String) -> Self {
        Self { gh, glab, docker, installer: Installer::Nothing, linear_url, bitbucket: Default::default() }
    }

    /// The same, with a stand-in for Homebrew that installs a missing tool.
    pub fn installing_with(mut self, brew: PathBuf) -> Self {
        self.installer = Installer::At(brew);
        self
    }

    /// Where the Docker program is, or its bare name when it is nowhere.
    pub fn docker(&self) -> PathBuf {
        find_program(&self.docker).unwrap_or_else(|| self.docker.clone())
    }

    fn named(&self, kind: HostKind) -> &Path {
        match kind {
            HostKind::GitHub => &self.gh,
            HostKind::GitLab => &self.glab,
            HostKind::Bitbucket => Path::new(""),
        }
    }

    /// Where the tool for a host is, or what it was named when it is nowhere: then starting it fails as "not found".
    fn tool(&self, kind: HostKind) -> PathBuf {
        find_program(self.named(kind)).unwrap_or_else(|| self.named(kind).to_path_buf())
    }

    /// Whether the tool for a host is on this computer.
    pub fn has_tool(&self, kind: HostKind) -> bool {
        find_program(self.named(kind)).is_some()
    }

    /// Installs the tool for a host with the package manager of this computer: Homebrew, or winget on
    /// Windows. Signing in stays with the user. Takes as long as the package manager takes.
    pub fn install(&self, kind: HostKind) -> Result<()> {
        let name = kind.tool();
        let by_hand = format!("Install `{name}` as {} says, then press Look again.", kind.tool_page());
        let program = match &self.installer {
            Installer::Nothing => None,
            Installer::At(path) => path.is_file().then(|| path.clone()),
            Installer::Look => find_program(Path::new(if cfg!(windows) { "winget" } else { "brew" })),
        };
        let Some(program) = program else {
            let manager = if cfg!(windows) { "winget" } else { "Homebrew" };
            bail!("{manager} is not on this computer, so `{name}` cannot be installed from here. {by_hand}");
        };
        let winget = program.file_stem().is_some_and(|stem| stem.eq_ignore_ascii_case("winget"));
        let by = if winget { "winget" } else { "Homebrew" };
        let mut command = Command::new(&program);
        if winget {
            command.args(["install", "--id", kind.winget_id(), "--exact", "--silent"]);
            command.args(["--accept-package-agreements", "--accept-source-agreements"]);
        } else {
            command
                .args(["install", name])
                // Only the one tool: updating every formula first may take minutes.
                .env("HOMEBREW_NO_AUTO_UPDATE", "1")
                .env("HOMEBREW_NO_ENV_HINTS", "1")
                .env("NONINTERACTIVE", "1");
        }
        let output = command
            .stdin(std::process::Stdio::null())
            .output()
            .with_context(|| format!("Could not start {}", program.display()))?;
        if !output.status.success() {
            let said =
                format!("{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
            bail!("{by} could not install `{name}`: {}. {by_hand}", last_words(&said));
        }
        if !self.has_tool(kind) {
            bail!(
                "{by} installed `{name}`, but it is not where this app looks for programs. Quit the app and open it again."
            );
        }
        Ok(())
    }

    /// Runs one of the tools against one server and returns what it printed, or its complaint as the error. Without it `gh` asks github.com and `glab` asks gitlab.com,
    /// whatever server the project lives on: a company's own GitLab answers "not found" and "not signed in".
    pub(crate) fn run_at(&self, kind: HostKind, host: Option<&str>, args: &[&str]) -> Result<String> {
        Ok(String::from_utf8_lossy(&self.run_bytes_at(kind, host, args)?).into_owned())
    }

    /// The same, giving what the tool printed as it is: for an answer that is not text, such as a picture.
    pub(crate) fn run_bytes_at(&self, kind: HostKind, host: Option<&str>, args: &[&str]) -> Result<Vec<u8>> {
        if kind == HostKind::Bitbucket {
            bail!("Bitbucket has no command-line tool to ask");
        }
        let tool = self.tool(kind);
        let mut command = Command::new(&tool);
        if let Some(host) = host {
            command.env(if kind == HostKind::GitHub { "GH_HOST" } else { "GITLAB_HOST" }, host);
        }
        let output = command
            .args(args)
            // Never stop to ask; plain text without colours, so it can be read by code.
            .env("GH_PROMPT_DISABLED", "1")
            .env("NO_COLOR", "1")
            .env("GLAB_NO_PROMPT", "1")
            .stdin(std::process::Stdio::null())
            .output()
            .map_err(|error| could_not_start(kind, &tool, &error))?;
        if !output.status.success() {
            let complaint = String::from_utf8_lossy(&output.stderr);
            let complaint =
                if complaint.trim().is_empty() { String::from_utf8_lossy(&output.stdout) } else { complaint };
            bail!("{}", complaint.trim());
        }
        Ok(output.stdout)
    }

    /// Whether the tool for a host is installed and signed in to every server the projects live on.
    /// With no project on such a server, signed in anywhere is enough.
    pub fn tool_state(&self, kind: HostKind, servers: &[String]) -> ToolState {
        let name = kind.tool();
        if !self.has_tool(kind) {
            return ToolState {
                installed: false,
                signed_in: false,
                hint: Some(format!("Install the `{name}` command, then run `{name} auth login` in a terminal.")),
            };
        }
        if servers.is_empty() {
            let signed_in = self.signed_in(kind, None);
            return ToolState {
                installed: true,
                signed_in,
                hint: (!signed_in)
                    .then(|| format!("Run `{name} auth login` in a terminal to sign in to {}.", kind.name())),
            };
        }
        let out: Vec<&String> = servers.iter().filter(|server| !self.signed_in(kind, Some(server))).collect();
        let hint = match out.as_slice() {
            [] => None,
            [one] => Some(format!("Run `{name} auth login --hostname {one}` in a terminal to sign in to {one}.")),
            many => Some(format!(
                "Sign in to {} with `{name} auth login --hostname <server>` in a terminal.",
                many.iter().map(|server| server.as_str()).collect::<Vec<_>>().join(" and ")
            )),
        };
        ToolState { installed: true, signed_in: out.is_empty(), hint }
    }

    /// Whether the tool is signed in to one server, or to any.
    ///
    /// `auth status` without a server checks every server the tool has heard of and fails when any one of them
    /// is not signed in, so someone signed in to their company's GitLab only would read as signed out. Asked
    /// about the project's own server, the answer is about that server.
    fn signed_in(&self, kind: HostKind, server: Option<&str>) -> bool {
        let mut args = vec!["auth", "status"];
        if let Some(server) = server {
            args.extend(["--hostname", server]);
        }
        let Ok(output) = Command::new(self.tool(kind))
            .args(&args)
            .env("NO_COLOR", "1")
            .env("GH_PROMPT_DISABLED", "1")
            .env("GLAB_NO_PROMPT", "1")
            .stdin(std::process::Stdio::null())
            .output()
        else {
            return false;
        };
        if output.status.success() {
            return true;
        }
        // Signed in somewhere, with another server failing: for the question "any", that is a yes.
        let said = format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        server.is_none() && said.contains("Logged in to")
    }

    /// Whether Docker is installed and its engine is running.
    pub fn docker_state(&self) -> ToolState {
        let docker = self.docker();
        if !docker.is_file() {
            return ToolState {
                installed: false,
                signed_in: false,
                hint: Some("Docker is not installed on this machine.".into()),
            };
        }
        let running = Command::new(&docker)
            .args(["info", "--format", "{{.ServerVersion}}"])
            .stdin(std::process::Stdio::null())
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false);
        ToolState {
            installed: true,
            signed_in: running,
            hint: (!running).then(|| "Docker is installed but not running. Start Docker Desktop.".into()),
        }
    }

    // ----- issues -----

    pub fn issues(&self, remote: &Remote) -> Result<Vec<Issue>> {
        match remote.kind {
            HostKind::GitHub => {
                let fields = "number,title,url,state,body,labels,assignees,updatedAt";
                let json = self.run_at(
                    HostKind::GitHub,
                    Some(&remote.host),
                    &["issue", "list", "-R", &remote.slug, "--state", "open", "--limit", "100", "--json", fields],
                )?;
                parse_github_issues(&json)
            }
            HostKind::GitLab => {
                let json = self.run_at(
                    HostKind::GitLab,
                    Some(&remote.host),
                    &["issue", "list", "-R", &remote.slug, "--per-page", "100", "--output", "json"],
                )?;
                parse_gitlab_issues(&json)
            }
            // It keeps none: the issues of such a project are in Linear or Jira.
            HostKind::Bitbucket => Ok(vec![]),
        }
    }

    /// Where what is uploaded to Linear is kept, when Linear is not the real one: a stand-in keeps
    /// its uploads beside itself. Empty for the real Linear, whose place for uploads is known.
    pub(crate) fn linear_uploads(&self) -> String {
        if self.linear_url.starts_with("https://api.linear.app/") {
            return String::new();
        }
        let scheme_end = self.linear_url.find("://").map_or(0, |at| at + 3);
        let origin_end = self.linear_url[scheme_end..].find('/').map_or(self.linear_url.len(), |at| at + scheme_end);
        format!("{}/uploads/", &self.linear_url[..origin_end])
    }

    /// Asks Linear one question, for the parts of the core that have questions of their own.
    pub(crate) fn linear_ask(&self, key: &str, query: &str, variables: Value) -> Result<Value> {
        self.linear(key, query, variables)
    }

    fn linear(&self, key: &str, query: &str, variables: Value) -> Result<Value> {
        let mut response = ureq::post(&self.linear_url)
            .header("Authorization", key)
            .config()
            .timeout_global(Some(HTTP_TIMEOUT))
            .http_status_as_error(false)
            .build()
            .send_json(json!({ "query": query, "variables": variables }))
            .map_err(|error| anyhow!("Linear could not be reached: {error}"))?;
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            bail!("Linear did not accept the key. Check it in the Issues section.");
        }
        let answer: Value =
            response.body_mut().read_json().map_err(|_| anyhow!("Linear's answer could not be read"))?;
        if status >= 400 && answer.get("errors").is_none() {
            bail!("Linear answered with an error ({status})");
        }
        Ok(answer)
    }

    /// The open issues of a Linear team, newest change first.
    pub fn linear_issues(&self, key: &str, team: &str) -> Result<Vec<Issue>> {
        let query = "query($team: String!) { issues(first: 100, orderBy: updatedAt, filter: { \
                     team: { key: { eq: $team } }, state: { type: { nin: [\"completed\", \"canceled\"] } } }) { \
                     nodes { id identifier title url description updatedAt state { name type } \
                     cycle { number name startsAt endsAt } project { name } priority priorityLabel assignee { name } labels { nodes { name } } } } }";
        parse_linear_issues(&self.linear(key, query, json!({ "team": team }))?)
    }

    /// The open issues assigned to the person whose key it is, in every team, newest change first.
    pub fn linear_mine(&self, key: &str) -> Result<Vec<Issue>> {
        let query = "query { viewer { assignedIssues(first: 100, orderBy: updatedAt, filter: { \
                     state: { type: { nin: [\"completed\", \"canceled\"] } } }) { \
                     nodes { id identifier title url description updatedAt state { name type } \
                     cycle { number name startsAt endsAt } project { name } priority priorityLabel assignee { name } labels { nodes { name } } } } } }";
        parse_linear_issues(&self.linear(key, query, json!({}))?)
    }

    /// One issue, by the name people call it ("APP-214").
    pub fn linear_issue(&self, key: &str, identifier: &str) -> Result<Issue> {
        // One issue is asked for with what is attached to it. The lists are not: a hundred
        // issues with their attachments is more than Linear answers in one question.
        let query = "query($id: String!) { issue(id: $id) { id identifier title url description updatedAt \
                     state { name type } cycle { number name startsAt endsAt } project { name } priority priorityLabel assignee { name } \
                     labels { nodes { name } } \
                     attachments(first: 10) { nodes { title url } } } }";
        parse_linear_issues(&self.linear(key, query, json!({ "id": identifier }))?)?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("Linear has no issue {identifier}"))
    }

    /// Who the key belongs to and in which workspace, and the teams there, for the screen to offer.
    pub fn linear_account(&self, key: &str) -> Result<Value> {
        let answer = self.linear(
            key,
            "query { viewer { name email } organization { name } teams(first: 100) { nodes { key name } } }",
            json!({}),
        )?;
        if let Some(error) = answer.pointer("/errors/0/message").and_then(Value::as_str) {
            bail!("Linear refused: {error}");
        }
        let teams: Vec<Value> = answer
            .pointer("/data/teams/nodes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|team| json!({ "key": text_of(team, "key"), "name": text_of(team, "name") }))
            .collect();
        Ok(json!({
            "name": answer.pointer("/data/viewer/name").and_then(Value::as_str),
            "workspace": answer.pointer("/data/organization/name").and_then(Value::as_str),
            "teams": teams,
        }))
    }

    /// Moves a Linear issue to the team's first state of a kind: "started" or "completed".
    pub fn linear_move(&self, key: &str, team: &str, issue_id: &str, kind: &str) -> Result<String> {
        let states = self.linear(
            key,
            "query($team: String!) { workflowStates(filter: { team: { key: { eq: $team } } }) { nodes { id name type position } } }",
            json!({ "team": team }),
        )?;
        let mut of_kind: Vec<&Value> = states
            .pointer("/data/workflowStates/nodes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|state| state.get("type").and_then(Value::as_str) == Some(kind))
            .collect();
        of_kind.sort_by(|a, b| {
            let position = |state: &Value| state.get("position").and_then(Value::as_f64).unwrap_or(0.0);
            position(a).total_cmp(&position(b))
        });
        let state = of_kind.first().ok_or_else(|| anyhow!("Team {team} has no state of the kind \"{kind}\""))?;
        let answer = self.linear(
            key,
            "mutation($id: String!, $state: String!) { issueUpdate(id: $id, input: { stateId: $state }) { success } }",
            json!({ "id": issue_id, "state": text_of(state, "id") }),
        )?;
        if answer.pointer("/data/issueUpdate/success").and_then(Value::as_bool) != Some(true) {
            let reason = answer.pointer("/errors/0/message").and_then(Value::as_str).unwrap_or("no reason given");
            // A key that may only read is the user's to replace, and is told apart from every other refusal.
            if reason.contains("Invalid scope") {
                bail!("{READ_ONLY_KEY}");
            }
            bail!("Linear did not move the issue: {reason}");
        }
        Ok(text_of(state, "name"))
    }

    // ----- merge requests -----

    /// The request for a branch, if there is one.
    pub fn request(&self, remote: &Remote, branch: &str) -> Result<Option<Request>> {
        match remote.kind {
            HostKind::GitHub => {
                let fields = "number,title,url,state,isDraft,mergeable,reviewDecision,statusCheckRollup";
                match self.run_at(
                    HostKind::GitHub,
                    Some(&remote.host),
                    &["pr", "view", branch, "-R", &remote.slug, "--json", fields],
                ) {
                    Ok(json) => parse_github_request(&json).map(Some),
                    Err(error) if error.to_string().contains("no pull requests found") => Ok(None),
                    Err(error) => Err(error),
                }
            }
            HostKind::GitLab => {
                match self.run_at(
                    HostKind::GitLab,
                    Some(&remote.host),
                    &["mr", "view", branch, "-R", &remote.slug, "--output", "json"],
                ) {
                    Ok(json) => parse_gitlab_request(&json).map(Some),
                    Err(error) => {
                        let text = error.to_string().to_lowercase();
                        if text.contains("no open merge request")
                            || text.contains("no merge request")
                            || text.contains("404")
                        {
                            Ok(None)
                        } else {
                            Err(error)
                        }
                    }
                }
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.request(&remote.slug, branch),
        }
    }

    /// The addresses of the requests a host's own issue is joined to: on GitHub the pull requests
    /// that close it, on GitLab its related merge requests. They may be of other repositories.
    pub fn issue_request_links(&self, remote: &Remote, number: u64) -> Result<Vec<String>> {
        let number = number.to_string();
        let (answer, key) = match remote.kind {
            HostKind::GitHub => {
                let args = ["issue", "view", &number, "-R", &remote.slug, "--json", "closedByPullRequestsReferences"];
                let answer: Value = serde_json::from_str(&self.run_at(HostKind::GitHub, Some(&remote.host), &args)?)
                    .context("GitHub's answer could not be read")?;
                (answer.get("closedByPullRequestsReferences").cloned().unwrap_or(Value::Null), "url")
            }
            HostKind::GitLab => {
                let path = format!("projects/{}/issues/{number}/related_merge_requests", gitlab_project(&remote.slug));
                let args = ["api", "--hostname", &remote.host, &path];
                let answer: Value = serde_json::from_str(&self.run_at(HostKind::GitLab, Some(&remote.host), &args)?)
                    .context("GitLab's answer could not be read")?;
                (answer, "web_url")
            }
            HostKind::Bitbucket => return Ok(vec![]),
        };
        Ok(answer
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|one| one.get(key)?.as_str().map(str::to_string))
            .collect())
    }

    /// The open requests of a repository, with the branches they join, the latest changed first.
    /// At most a hundred: the ones changed last.
    pub fn open_requests(&self, remote: &Remote) -> Result<Vec<RequestBranch>> {
        match remote.kind {
            HostKind::GitHub => {
                let args = [
                    "pr",
                    "list",
                    "-R",
                    &remote.slug,
                    "--state",
                    "open",
                    "--limit",
                    "100",
                    "--json",
                    GITHUB_REQUEST_BRANCH,
                ];
                parse_github_request_list(&self.run_at(HostKind::GitHub, Some(&remote.host), &args)?)
            }
            HostKind::GitLab => {
                let path = format!(
                    "projects/{}/merge_requests?state=opened&order_by=updated_at&per_page=100",
                    gitlab_project(&remote.slug)
                );
                let args = ["api", "--hostname", &remote.host, &path];
                parse_gitlab_request_list(&self.run_at(HostKind::GitLab, Some(&remote.host), &args)?)
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.open_requests(&remote.slug),
        }
    }

    /// One request of a repository by its number, with the branches it joins.
    pub fn request_by_number(&self, remote: &Remote, number: u64) -> Result<RequestBranch> {
        let id = number;
        let number = number.to_string();
        match remote.kind {
            HostKind::GitHub => {
                let args = ["pr", "view", &number, "-R", &remote.slug, "--json", GITHUB_REQUEST_BRANCH];
                parse_github_request_branch(&self.run_at(HostKind::GitHub, Some(&remote.host), &args)?)
            }
            HostKind::GitLab => {
                let path = format!("projects/{}/merge_requests/{number}", gitlab_project(&remote.slug));
                let args = ["api", "--hostname", &remote.host, &path];
                parse_gitlab_request_branch(&self.run_at(HostKind::GitLab, Some(&remote.host), &args)?)
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.request_by_number(&remote.slug, id),
        }
    }

    /// Opens a request to merge `branch` into `base`. The branch must be pushed already.
    pub fn create_request(
        &self,
        remote: &Remote,
        branch: &str,
        base: &str,
        title: &str,
        body: &str,
    ) -> Result<Request> {
        match remote.kind {
            HostKind::GitHub => {
                self.run_at(
                    HostKind::GitHub,
                    Some(&remote.host),
                    &[
                        "pr",
                        "create",
                        "-R",
                        &remote.slug,
                        "--head",
                        branch,
                        "--base",
                        base,
                        "--title",
                        title,
                        "--body",
                        body,
                    ],
                )?;
            }
            HostKind::GitLab => {
                self.run_at(
                    HostKind::GitLab,
                    Some(&remote.host),
                    &[
                        "mr",
                        "create",
                        "-R",
                        &remote.slug,
                        "--source-branch",
                        branch,
                        "--target-branch",
                        base,
                        "--title",
                        title,
                        "--description",
                        body,
                        "--yes",
                    ],
                )?;
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.create_request(&remote.slug, branch, base, title, body)?,
        }
        self.request(remote, branch)?
            .ok_or_else(|| anyhow!("The {} was opened but cannot be read back yet", remote.kind.request_word()))
    }

    /// Merges a request. With `delete_branch` the branch is removed on the host afterwards.
    /// What reviewers wrote about lines of a request and nobody has settled yet.
    pub fn comments(&self, remote: &Remote, number: u64) -> Result<Vec<Comment>> {
        match remote.kind {
            HostKind::GitHub => {
                let (owner, name) = remote.slug.split_once('/').ok_or_else(|| anyhow!("Odd repository name"))?;
                let json = self.run_at(
                    HostKind::GitHub,
                    Some(&remote.host),
                    &[
                        "api",
                        "graphql",
                        "--hostname",
                        &remote.host,
                        "-f",
                        &format!("query={GITHUB_THREADS}"),
                        "-F",
                        &format!("owner={owner}"),
                        "-F",
                        &format!("name={name}"),
                        "-F",
                        &format!("number={number}"),
                    ],
                )?;
                parse_github_comments(&json)
            }
            HostKind::GitLab => {
                let path = format!(
                    "projects/{}/merge_requests/{number}/discussions?per_page=100",
                    gitlab_project(&remote.slug)
                );
                parse_gitlab_comments(&self.run_at(
                    HostKind::GitLab,
                    Some(&remote.host),
                    &["api", "--hostname", &remote.host, &path],
                )?)
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.comments(&remote.slug, number),
        }
    }

    /// Answers a reviewer's comment in its own thread.
    pub fn reply(&self, remote: &Remote, number: u64, comment_id: &str, body: &str) -> Result<()> {
        if !comment_id.chars().all(|c| c.is_ascii_alphanumeric()) {
            bail!("No such comment");
        }
        let text = format!("body={body}");
        match remote.kind {
            HostKind::GitHub => {
                let path = format!("repos/{}/pulls/{number}/comments/{comment_id}/replies", remote.slug);
                self.run_at(
                    HostKind::GitHub,
                    Some(&remote.host),
                    &["api", "--hostname", &remote.host, "-X", "POST", &path, "-f", &text],
                )?;
            }
            HostKind::GitLab => {
                let path = format!(
                    "projects/{}/merge_requests/{number}/discussions/{comment_id}/notes",
                    gitlab_project(&remote.slug)
                );
                self.run_at(
                    HostKind::GitLab,
                    Some(&remote.host),
                    &["api", "--hostname", &remote.host, "-X", "POST", &path, "-f", &text],
                )?;
            }
            HostKind::Bitbucket => {
                let comment = comment_id.parse().map_err(|_| anyhow!("No such comment"))?;
                self.bitbucket(remote)?.reply(&remote.slug, number, comment, body)?;
            }
        }
        Ok(())
    }

    pub fn merge_request(&self, remote: &Remote, number: u64, squash: bool, delete_branch: bool) -> Result<()> {
        let id = number;
        let number = number.to_string();
        match remote.kind {
            HostKind::GitHub => {
                let mut args =
                    vec!["pr", "merge", &number, "-R", &remote.slug, if squash { "--squash" } else { "--merge" }];
                if delete_branch {
                    args.push("--delete-branch");
                }
                self.run_at(HostKind::GitHub, Some(&remote.host), &args)?;
            }
            HostKind::GitLab => {
                let mut args = vec!["mr", "merge", &number, "-R", &remote.slug, "--yes"];
                if squash {
                    args.push("--squash");
                }
                if delete_branch {
                    args.push("--remove-source-branch");
                }
                self.run_at(HostKind::GitLab, Some(&remote.host), &args)?;
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.merge(&remote.slug, id, squash, delete_branch)?,
        }
        Ok(())
    }

    /// Who approved a request, and whether the signed-in user may approve it.
    pub fn approval(&self, remote: &Remote, number: u64) -> Result<Approval> {
        let id = number;
        let number = number.to_string();
        match remote.kind {
            HostKind::GitHub => {
                let me = self.run_at(HostKind::GitHub, Some(&remote.host), &["api", "user", "--jq", ".login"])?;
                let args = ["pr", "view", &number, "-R", &remote.slug, "--json", "author,latestReviews"];
                let answer = self.run_at(HostKind::GitHub, Some(&remote.host), &args)?;
                parse_github_approval(&answer, me.trim())
            }
            HostKind::GitLab => {
                let path = format!("projects/{}/merge_requests/{number}/approvals", gitlab_project(&remote.slug));
                let answer =
                    self.run_at(HostKind::GitLab, Some(&remote.host), &["api", "--hostname", &remote.host, &path])?;
                parse_gitlab_approval(&answer)
            }
            HostKind::Bitbucket => self.bitbucket(remote)?.approval(&remote.slug, id),
        }
    }

    /// Approves a request in the signed-in user's name, or takes that approval back (not on GitHub).
    pub fn approve(&self, remote: &Remote, number: u64, approve: bool) -> Result<()> {
        let id = number;
        let number = number.to_string();
        let slug = remote.slug.as_str();
        let args = match (remote.kind, approve) {
            (HostKind::GitHub, true) => vec!["pr", "review", &number, "-R", slug, "--approve"],
            (HostKind::GitHub, false) => bail!("GitHub takes an approval back only on the pull request's page"),
            (HostKind::GitLab, true) => vec!["mr", "approve", &number, "-R", slug],
            (HostKind::GitLab, false) => vec!["mr", "revoke", &number, "-R", slug],
            (HostKind::Bitbucket, _) => return self.bitbucket(remote)?.approve(slug, id, approve),
        };
        self.run_at(remote.kind, Some(&remote.host), &args).map(drop)
    }

    /// Takes a request out of draft, so it can be reviewed and merged, or puts it back into draft.
    pub fn set_request_ready(&self, remote: &Remote, number: u64, ready: bool) -> Result<()> {
        let id = number;
        let number = number.to_string();
        let slug = remote.slug.as_str();
        let args = match (remote.kind, ready) {
            (HostKind::GitHub, true) => vec!["pr", "ready", &number, "-R", slug],
            (HostKind::GitHub, false) => vec!["pr", "ready", &number, "-R", slug, "--undo"],
            (HostKind::GitLab, true) => vec!["mr", "update", &number, "-R", slug, "--ready"],
            (HostKind::GitLab, false) => vec!["mr", "update", &number, "-R", slug, "--draft"],
            (HostKind::Bitbucket, _) => return self.bitbucket(remote)?.set_ready(slug, id, ready),
        };
        self.run_at(remote.kind, Some(&remote.host), &args).map(drop)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn who_approved_is_read_and_the_author_may_not_approve_on_github() {
        let pull = r#"{"author":{"login":"viktor"},"latestReviews":[
            {"author":{"login":"anna"},"state":"APPROVED"},
            {"author":{"login":"bob"},"state":"CHANGES_REQUESTED"}]}"#;
        let mine = super::parse_github_approval(pull, "viktor").unwrap();
        assert_eq!(mine.by, ["anna"]);
        assert!(!mine.mine && !mine.can_approve && !mine.can_take_back, "the author cannot approve: {mine:?}");
        let theirs = super::parse_github_approval(pull, "bob").unwrap();
        assert!(theirs.can_approve);
        assert!(super::parse_github_approval(pull, "anna").unwrap().mine);

        let gitlab = r#"{"approved_by":[{"user":{"name":"Anna Lee","username":"anna"}}],
            "user_has_approved":false,"user_can_approve":true,"approvals_left":1}"#;
        let open = super::parse_gitlab_approval(gitlab).unwrap();
        assert_eq!((open.by.as_slice(), open.mine, open.can_approve), (&["Anna Lee".to_string()][..], false, true));
        let given =
            super::parse_gitlab_approval(r#"{"approved_by":[],"user_has_approved":true,"user_can_approve":false}"#)
                .unwrap();
        assert!(given.mine && given.can_take_back && !given.can_approve);
    }

    #[test]
    fn review_comments_are_read_and_settled_ones_left_out() {
        let github = r#"{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[
            {"isResolved":false,"comments":{"nodes":[{"databaseId":55,"author":{"login":"anna"},"path":"src/a.ts","line":5,"originalLine":4,"body":" Should the limit come from config? ","url":"https://github.com/o/n/pull/1#discussion_r55"}]}},
            {"isResolved":true,"comments":{"nodes":[{"databaseId":56,"author":{"login":"anna"},"path":"src/b.ts","line":1,"body":"done","url":""}]}},
            {"isResolved":false,"comments":{"nodes":[{"databaseId":57,"author":null,"path":"src/c.ts","line":null,"originalLine":12,"body":"On a line that is gone","url":""}]}}
        ]}}}}}"#;
        let comments = super::parse_github_comments(github).unwrap();
        assert_eq!(comments.len(), 2);
        assert_eq!((comments[0].id.as_str(), comments[0].author.as_str()), ("55", "anna"));
        assert_eq!((comments[0].path.as_deref(), comments[0].line), (Some("src/a.ts"), Some(5)));
        assert_eq!(comments[0].body, "Should the limit come from config?");
        assert_eq!((comments[1].author.as_str(), comments[1].line), ("someone", Some(12)));
        assert!(super::parse_github_comments("{}").is_err());

        let gitlab = r#"[
            {"id":"abc123","notes":[{"system":false,"resolvable":true,"resolved":false,"author":{"username":"boris"},"body":"Put the limiter on /register too.","position":{"new_path":"routes/auth.ts","new_line":12}}]},
            {"id":"sys","notes":[{"system":true,"resolvable":false,"body":"changed the description"}]},
            {"id":"done","notes":[{"system":false,"resolvable":true,"resolved":true,"author":{"username":"boris"},"body":"ok"}]}
        ]"#;
        let comments = super::parse_gitlab_comments(gitlab).unwrap();
        assert_eq!(comments.len(), 1);
        assert_eq!((comments[0].id.as_str(), comments[0].author.as_str()), ("abc123", "boris"));
        assert_eq!((comments[0].path.as_deref(), comments[0].line), (Some("routes/auth.ts"), Some(12)));
        assert_eq!(super::gitlab_project("group/sub/name"), "group%2Fsub%2Fname");
    }

    use super::*;

    #[test]
    fn a_repository_the_host_does_not_know_is_said_in_a_sentence_and_other_trouble_as_it_was() {
        assert!(no_such_repository(
            "failed to get runs: HTTP 404: Not Found (https://api.github.com/repos/x/y/actions/runs)"
        ));
        assert!(no_such_repository("GraphQL: Could not resolve to a Repository with the name 'x/y'. (repository)"));
        assert!(no_such_repository("glab: 404 Project Not Found (HTTP 404)"));
        assert!(!no_such_repository("HTTP 401: Bad credentials"));
        let remote = Remote { kind: HostKind::GitHub, host: "github.com".into(), slug: "x/y".into() };
        assert_eq!(
            said_plainly(&remote, anyhow!("GraphQL: Could not resolve to a Repository with the name 'x/y'."))
                .to_string(),
            "GitHub knows no repository x/y that this account can see. Push the project there first, or sign in to an account that can see it."
        );
        assert_eq!(
            said_plainly(&remote, anyhow!("HTTP 401: Bad credentials")).to_string(),
            "HTTP 401: Bad credentials"
        );
    }

    #[test]
    fn reads_where_a_repository_lives_from_its_address() {
        let github = Remote { kind: HostKind::GitHub, host: "github.com".into(), slug: "mrx/shop".into() };
        assert_eq!(parse_remote("git@github.com:mrx/shop.git"), Some(github.clone()));
        assert_eq!(parse_remote("https://github.com/mrx/shop"), Some(github.clone()));
        assert_eq!(parse_remote("https://user:secret@github.com/mrx/shop.git\n"), Some(github.clone()));
        assert_eq!(parse_remote("ssh://git@github.com/mrx/shop.git"), Some(github));
        assert_eq!(
            parse_remote("git@gitlab.example.org:group/sub/shop.git"),
            Some(Remote { kind: HostKind::GitLab, host: "gitlab.example.org".into(), slug: "group/sub/shop".into() })
        );
        assert_eq!(
            parse_remote("https://gitlab.com:8443/group/shop.git"),
            Some(Remote { kind: HostKind::GitLab, host: "gitlab.com".into(), slug: "group/shop".into() })
        );
        // A folder on disk, another host, an address without an owner: not a known host.
        assert_eq!(parse_remote("/tmp/remote.git"), None);
        assert_eq!(parse_remote("git@git.sr.ht:~mrx/shop"), None);
        assert_eq!(parse_remote("https://github.com/shop"), None);
        assert_eq!(parse_remote(""), None);
    }

    #[test]
    fn a_port_in_an_address_of_ssh_is_not_part_of_the_name() {
        let read = parse_remote("ssh://git@gitlab.example.org:2222/group/sub/shop.git").unwrap();
        assert_eq!((read.host.as_str(), read.slug.as_str()), ("gitlab.example.org", "group/sub/shop"));
    }

    #[test]
    fn a_bitbucket_is_known_by_its_name_or_by_the_shape_of_its_addresses() {
        let read = |address: &str| {
            let remote = parse_remote(address)?;
            assert_eq!(remote.kind, HostKind::Bitbucket, "{address}");
            Some((remote.host, remote.slug))
        };
        let is = |host: &str, slug: &str| Some((host.to_string(), slug.to_string()));
        for cloud in [
            "git@bitbucket.org:acme/shop.git",
            "https://ann@bitbucket.org/acme/shop.git",
            "ssh://git@altssh.bitbucket.org:443/acme/shop.git",
        ] {
            assert_eq!(read(cloud), is("bitbucket.org", "acme/shop"), "{cloud}");
        }
        assert_eq!(read("https://bitbucket.acme.com/scm/SHOP/web.git"), is("bitbucket.acme.com", "SHOP/web"));
        assert_eq!(read("ssh://git@bitbucket.acme.com:7999/shop/web.git"), is("bitbucket.acme.com", "shop/web"));
        // One that is called something else: by `scm` before the project, or by the port ssh is on.
        assert_eq!(read("https://tools.acme.com:8443/git/scm/SHOP/web.git"), is("tools.acme.com", "SHOP/web"));
        assert_eq!(read("ssh://git@code.acme.com:7999/~ann/web.git"), is("code.acme.com", "~ann/web"));
        // Not one: a page of it, and a server of another kind that has `scm` in its addresses.
        assert_eq!(parse_remote("https://bitbucket.acme.com/projects/SHOP/repos/web"), None);
        assert_eq!(parse_remote("https://code.acme.com/scm/repo/ann/web"), None);
        assert_eq!(parse_remote("ssh://git@code.acme.com/ann/web.git"), None);
    }

    #[test]
    fn the_number_of_a_request_is_found_in_its_address_on_bitbucket() {
        let cloud = parse_remote("git@bitbucket.org:acme/shop.git").unwrap();
        let number = |url: &str| request_number_in(&cloud, url);
        assert_eq!(number("https://bitbucket.org/acme/shop/pull-requests/12/diff"), Some(12));
        assert_eq!(number("https://bitbucket.org/acme/other/pull-requests/12"), None);
        let own = parse_remote("ssh://git@bitbucket.acme.com:7999/shop/web.git").unwrap();
        let page = "https://bitbucket.acme.com/projects/SHOP/repos/web/pull-requests/7/overview";
        assert_eq!(request_number_in(&own, page), Some(7));
        let person = parse_remote("ssh://git@bitbucket.acme.com:7999/~ann/web.git").unwrap();
        let page = "https://bitbucket.acme.com/users/ann/repos/web/pull-requests/3";
        assert_eq!((request_number_in(&person, page), request_number_in(&own, page)), (Some(3), None));
    }

    #[test]
    fn reads_times_as_the_hosts_write_them() {
        assert_eq!(parse_time("1970-01-01T00:00:00Z"), 0);
        assert_eq!(parse_time("2000-03-01T00:00:00Z"), 951_868_800_000);
        assert_eq!(parse_time("2026-11-12T19:05:30.123Z"), 1_794_510_330_000);
        assert_eq!(parse_time("not a time"), 0);
    }

    #[test]
    fn reads_github_issues() {
        let json = r##"[{"number":12,"title":"Login allows unlimited attempts","url":"https://github.com/mrx/shop/issues/12",
            "state":"OPEN","body":"Five a minute is enough.","labels":[{"name":"bug"},{"name":"auth"}],
            "assignees":[{"login":"mrx"}],"updatedAt":"2026-11-12T19:05:30Z"},
            {"number":13,"title":"No body","url":"u","state":"OPEN","body":"","labels":[],"assignees":[],"updatedAt":""}]"##;
        let issues = parse_github_issues(json).unwrap();
        assert_eq!(issues.len(), 2);
        assert_eq!(issues[0].key, "#12");
        assert_eq!(issues[0].state, "open");
        assert_eq!(issues[0].labels, vec!["bug", "auth"]);
        assert_eq!(issues[0].assignee.as_deref(), Some("mrx"));
        assert_eq!(issues[0].updated_at, 1_794_510_330_000);
        assert_eq!((issues[1].assignee.clone(), issues[1].updated_at), (None, 0));
        assert!(parse_github_issues("gh: not logged in").is_err());
    }

    #[test]
    fn reads_gitlab_issues() {
        let json = r##"[{"iid":7,"title":"Search ignores accents","web_url":"https://gitlab.com/g/p/-/issues/7","state":"opened",
            "description":"Cafe and café should match.","labels":["search"],"assignees":[{"username":"ann"}],
            "updated_at":"2026-11-12T19:05:30.000Z"}]"##;
        let issues = parse_gitlab_issues(json).unwrap();
        assert_eq!((issues[0].key.as_str(), issues[0].state.as_str()), ("#7", "open"));
        assert_eq!(issues[0].labels, vec!["search"]);
        assert_eq!(issues[0].assignee.as_deref(), Some("ann"));
    }

    #[test]
    fn reads_a_github_pull_request_and_knows_when_it_can_merge() {
        let open = |checks: &str, review: &str, mergeable: &str| {
            format!(
                r#"{{"number":128,"title":"Limit logins","url":"https://github.com/mrx/shop/pull/128","state":"OPEN",
                "isDraft":false,"mergeable":"{mergeable}","reviewDecision":"{review}","statusCheckRollup":[{checks}]}}"#
            )
        };
        let green = r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"},{"__typename":"StatusContext","state":"SUCCESS"}"#;
        let request = parse_github_request(&open(green, "APPROVED", "MERGEABLE")).unwrap();
        assert_eq!((request.number, request.state, request.review), (128, "open", "approved"));
        assert_eq!(request.checks, Checks { state: "passed", passed: 2, failed: 0, pending: 0 });
        assert!(request.ready());

        let running = r#"{"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""},{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}"#;
        let request = parse_github_request(&open(running, "", "UNKNOWN")).unwrap();
        assert_eq!((request.checks.state, request.checks.pending, request.mergeable), ("pending", 1, None));
        assert!(!request.ready());

        let red = r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"}"#;
        assert_eq!(parse_github_request(&open(red, "", "MERGEABLE")).unwrap().checks.state, "failed");
        // No checks at all is not a reason to wait; a conflict and a requested change are.
        assert!(parse_github_request(&open("", "", "MERGEABLE")).unwrap().ready());
        assert!(!parse_github_request(&open("", "", "CONFLICTING")).unwrap().ready());
        assert!(!parse_github_request(&open("", "CHANGES_REQUESTED", "MERGEABLE")).unwrap().ready());

        let merged = r#"{"number":5,"title":"t","url":"u","state":"MERGED","isDraft":false,"mergeable":"UNKNOWN","reviewDecision":"","statusCheckRollup":[]}"#;
        let request = parse_github_request(merged).unwrap();
        assert_eq!(request.state, "merged");
        assert!(!request.ready());
    }

    #[test]
    fn the_number_of_a_request_is_read_from_its_address_only_for_this_very_repository() {
        let github = parse_remote("git@github.com:x/shop.git").unwrap();
        assert_eq!(request_number_in(&github, "https://github.com/x/shop/pull/128"), Some(128));
        assert_eq!(request_number_in(&github, " https://GitHub.com/X/Shop/pull/128/files#diff-1 "), Some(128));
        assert_eq!(request_number_in(&github, "https://github.com/x/web/pull/128"), None);
        assert_eq!(request_number_in(&github, "https://github.com/x/shop/issues/128"), None);
        assert_eq!(request_number_in(&github, "https://example.com/x/shop/pull/128"), None);
        assert_eq!(request_number_in(&github, "https://github.com/x/shop/pull/new"), None);

        let gitlab = parse_remote("git@gitlab.example.com:group/sub/shop.git").unwrap();
        let address = "https://gitlab.example.com/group/sub/shop/-/merge_requests/2811";
        assert_eq!(request_number_in(&gitlab, address), Some(2811));
        assert_eq!(request_number_in(&gitlab, &format!("{address}/diffs")), Some(2811));
        assert_eq!(request_number_in(&gitlab, "https://gitlab.example.com/group/sub/web/-/merge_requests/3248"), None);
        assert_eq!(request_number_in(&gitlab, "https://2811.preview.example.com"), None);
    }

    #[test]
    fn a_request_is_read_with_the_branches_it_joins() {
        let pull = r#"{"number":128,"title":"Pages","url":"https://github.com/x/shop/pull/128","state":"OPEN","isDraft":true,
            "headRefName":"feat/pages","baseRefName":"main","isCrossRepository":false}"#;
        let read = parse_github_request_branch(pull).unwrap();
        assert_eq!((read.name.as_str(), read.state, read.draft, read.own), ("PR #128", "open", true, true));
        assert_eq!((read.branch.as_str(), read.base.as_str()), ("feat/pages", "main"));
        let fork = pull.replace(r#""isCrossRepository":false"#, r#""isCrossRepository":true"#);
        assert!(!parse_github_request_branch(&fork).unwrap().own);

        let merge = r#"{"iid":2811,"title":"Skills","web_url":"https://gitlab.example.com/g/p/-/merge_requests/2811",
            "state":"opened","draft":false,"source_branch":"feat/skills","target_branch":"develop",
            "source_project_id":7,"target_project_id":7}"#;
        let read = parse_gitlab_request_branch(merge).unwrap();
        assert_eq!((read.name.as_str(), read.state, read.own), ("MR !2811", "open", true));
        assert_eq!((read.branch.as_str(), read.base.as_str()), ("feat/skills", "develop"));
        let fork = merge.replace(r#""source_project_id":7"#, r#""source_project_id":9"#);
        assert!(!parse_gitlab_request_branch(&fork).unwrap().own);
        assert_eq!(parse_gitlab_request_branch(r#"{"iid":1,"state":"merged"}"#).unwrap().state, "merged");
    }

    #[test]
    fn the_open_requests_of_a_repository_are_read_with_who_opened_them_the_latest_changed_first() {
        let pulls = r#"[
            {"number":127,"title":"Old","url":"u","state":"OPEN","isDraft":false,"headRefName":"feat/old",
             "baseRefName":"main","isCrossRepository":false,"author":{"login":"bo"},"updatedAt":"2026-11-01T10:00:00Z","body":""},
            {"number":128,"title":"Pages","url":"u","state":"OPEN","isDraft":true,"headRefName":"feat/pages",
             "baseRefName":"main","isCrossRepository":true,"author":{"login":"ann"},"updatedAt":"2026-11-12T19:05:30Z",
             "body":"Fifty a page."}]"#;
        let read = parse_github_request_list(pulls).unwrap();
        assert_eq!(read.iter().map(|one| one.number).collect::<Vec<_>>(), [128, 127]);
        assert_eq!((read[0].author.as_str(), read[0].body.as_str(), read[0].own), ("ann", "Fifty a page.", false));
        assert_eq!(read[0].updated_at, 1_794_510_330_000);
        assert!(read[0].draft && !read[1].draft);
        assert!(parse_github_request_list("[]").unwrap().is_empty());
        assert!(parse_github_request_list("not json").is_err());

        let merges = r#"[
            {"iid":48,"title":"Skills","web_url":"u","state":"opened","draft":false,"source_branch":"feat/skills",
             "target_branch":"develop","source_project_id":7,"target_project_id":7,"author":{"username":"ann"},
             "updated_at":"2026-11-12T19:05:30.000Z","description":"Adds skills."},
            {"iid":49,"title":"Newer","web_url":"u","state":"opened","draft":true,"source_branch":"feat/newer",
             "target_branch":"develop","source_project_id":7,"target_project_id":7,"updated_at":"2026-11-13T08:00:00.000Z"}]"#;
        let read = parse_gitlab_request_list(merges).unwrap();
        assert_eq!(read.iter().map(|one| one.name.as_str()).collect::<Vec<_>>(), ["MR !49", "MR !48"]);
        assert_eq!((read[1].author.as_str(), read[1].body.as_str()), ("ann", "Adds skills."));
        assert_eq!((read[0].author.as_str(), read[0].body.as_str()), ("", ""));
    }

    #[test]
    fn reads_a_gitlab_merge_request() {
        let json = r#"{"iid":66,"title":"Speed up search","web_url":"https://gitlab.com/g/p/-/merge_requests/66","state":"opened",
            "draft":false,"has_conflicts":false,"detailed_merge_status":"mergeable","head_pipeline":{"status":"success"}}"#;
        let request = parse_gitlab_request(json).unwrap();
        assert_eq!(
            (request.number, request.state, request.mergeable, request.checks.state),
            (66, "open", Some(true), "passed")
        );
        assert!(request.ready());

        let waiting = r#"{"iid":67,"title":"t","web_url":"u","state":"opened","draft":false,"has_conflicts":false,
            "detailed_merge_status":"not_approved","head_pipeline":{"status":"running"}}"#;
        let request = parse_gitlab_request(waiting).unwrap();
        assert_eq!((request.review, request.checks.state), ("review_required", "pending"));
        // A pipeline stopped at a manual job that blocks it has not passed: it waits for someone.
        let manual = r#"{"iid":69,"title":"t","web_url":"u","state":"opened","draft":false,"has_conflicts":false,
            "detailed_merge_status":"ci_must_pass","head_pipeline":{"status":"manual"}}"#;
        let request = parse_gitlab_request(manual).unwrap();
        assert_eq!(request.checks.state, "waiting");
        assert!(!request.ready());
        let conflict = r#"{"iid":68,"title":"t","web_url":"u","state":"opened","has_conflicts":true,"detailed_merge_status":"conflict"}"#;
        assert_eq!(parse_gitlab_request(conflict).unwrap().mergeable, Some(false));
        assert_eq!(parse_gitlab_request(r#"{"iid":1,"state":"merged"}"#).unwrap().state, "merged");
    }

    #[test]
    fn reads_linear_issues_and_its_refusals() {
        let answer = json!({ "data": { "issues": { "nodes": [{
            "id": "uuid-1", "identifier": "APP-214", "title": "Login allows unlimited attempts",
            "url": "https://linear.app/x/issue/APP-214", "description": "Limit it.", "updatedAt": "2026-11-12T19:05:30.000Z",
            "state": { "name": "In Progress", "type": "started" }, "assignee": { "name": "Ann" },
            "labels": { "nodes": [{ "name": "Auth" }] },
            "cycle": { "number": 42.0, "name": null, "startsAt": "2026-11-09T00:00:00.000Z", "endsAt": "2026-11-23T00:00:00.000Z" },
            "project": { "name": "Appose Agent" }, "priority": 2.0, "priorityLabel": "High"
        }, {
            "id": "uuid-2", "identifier": "APP-215", "title": "Some day", "url": "", "description": "",
            "updatedAt": "", "state": { "name": "Backlog", "type": "backlog" }, "cycle": null
        }] } } });
        let issues = parse_linear_issues(&answer).unwrap();
        assert_eq!(
            (issues[0].key.as_str(), issues[0].id.as_str(), issues[0].state.as_str()),
            ("APP-214", "uuid-1", "In Progress")
        );
        assert_eq!(issues[0].labels, vec!["Auth"]);
        assert_eq!(issues[0].assignee.as_deref(), Some("Ann"));
        // What kind of state it is, and the cycle it is planned for: a cycle without a name has its number.
        assert_eq!(issues[0].state_type, "started");
        let cycle = issues[0].cycle.clone().unwrap();
        assert_eq!((cycle.number, cycle.name.as_str()), (42, ""));
        assert_eq!(cycle.ends_at - cycle.starts_at, 14 * 24 * 60 * 60 * 1000);
        assert_eq!((issues[1].state_type.as_str(), issues[1].cycle.clone()), ("backlog", None));
        // Its project and how urgent it is; an issue with neither has none.
        assert_eq!(issues[0].project.as_deref(), Some("Appose Agent"));
        assert_eq!((issues[0].priority, issues[0].priority_label.as_str()), (2, "High"));
        assert_eq!((issues[1].project.clone(), issues[1].priority, issues[1].priority_label.as_str()), (None, 0, ""));

        let refused = json!({ "errors": [{ "message": "Authentication required" }] });
        assert!(parse_linear_issues(&refused).unwrap_err().to_string().contains("Authentication required"));
        assert!(parse_linear_issues(&json!({ "data": {} })).is_err());
    }
}
