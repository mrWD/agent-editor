//! Bitbucket as a place code lives on: its pull requests with their checks and
//! comments, and its pipelines.
//!
//! GitHub and GitLab are reached through tools of their own, which keep the
//! user's sign-in. Bitbucket has no such tool, so it is asked over its API with
//! a token the user gives once. There are two kinds of it:
//!
//! - **Bitbucket Cloud** (`bitbucket.org`): the e-mail of an Atlassian account
//!   and an API token with scopes made under it, sent as a name and a password.
//! - **Bitbucket Data Center**, on a server of a company's own: an HTTP access
//!   token by itself.
//!
//! The two have nothing in common but the name: each has an API of its own, and
//! so a file of its own here (`cloud` and `server`). Both answer in the words the
//! rest of the core knows (see `Api`).
//!
//! Neither keeps issues. Data Center never did, and those of Cloud were taken
//! away in August 2026: the issues of such a project come from Linear or Jira.
//!
//! The address, the e-mail and the token are kept with the other settings on
//! this computer. The token is never handed to the interface, and git is not
//! given it either: fetching and pushing go the way the user's git is set up.
//!
//! The functions that ask Bitbucket block and use the network. Call them from
//! `spawn_blocking`.

mod cloud;
mod server;

use crate::ci::{Job, Pipeline, Run, State, worst};
use crate::details::Detail;
use crate::hosts::{Approval, Checks, Comment, Hosts, Remote, Request, RequestBranch};
use crate::store::Store;
use crate::tasks::Manager;
use anyhow::{Result, anyhow, bail};
use base64::Engine as _;
use serde_json::{Value, json};
use std::time::Duration;
use ureq::typestate::{WithBody, WithoutBody};
use url::Url;

const URL: &str = "bitbucket.url";
const EMAIL: &str = "bitbucket.email";
const TOKEN: &str = "bitbucket.token";
/// Whose token it is, as Bitbucket's own calls name the person, and as people do.
const ME: &str = "bitbucket.me";
const NAME: &str = "bitbucket.name";

/// Where Bitbucket Cloud is, for everybody.
pub(crate) const CLOUD: &str = "bitbucket.org";
/// How long a question to Bitbucket may take.
const PATIENCE: Duration = Duration::from_secs(20);

/// What the core asks of either kind of Bitbucket. `slug` is `workspace/repository` in the cloud,
/// `PROJECT/repository` on a server of one's own.
pub(crate) trait Api {
    /// Whose token it is: the name Bitbucket's calls use, and the one people do.
    fn whose(&self) -> Result<(String, String)>;
    /// The request for a branch, if there is one: the open one, else the last that was made.
    fn request(&self, slug: &str, branch: &str) -> Result<Option<Request>>;
    fn open_requests(&self, slug: &str) -> Result<Vec<RequestBranch>>;
    fn request_by_number(&self, slug: &str, number: u64) -> Result<RequestBranch>;
    fn detail(&self, slug: &str, number: u64) -> Result<Detail>;
    fn create_request(&self, slug: &str, branch: &str, base: &str, title: &str, body: &str) -> Result<()>;
    /// What was written about lines of a request and nobody has settled yet.
    fn comments(&self, slug: &str, number: u64) -> Result<Vec<Comment>>;
    fn reply(&self, slug: &str, number: u64, comment: u64, body: &str) -> Result<()>;
    fn merge(&self, slug: &str, number: u64, squash: bool, delete_branch: bool) -> Result<()>;
    fn approval(&self, slug: &str, number: u64) -> Result<Approval>;
    fn approve(&self, slug: &str, number: u64, approve: bool) -> Result<()>;
    fn set_ready(&self, slug: &str, number: u64, ready: bool) -> Result<()>;
    /// What runs for the newest commit of a branch.
    fn pipeline(&self, slug: &str, branch: &str, request: Option<u64>) -> Result<Option<Pipeline>>;
    /// Does one of the things `can` allows to a pipeline (see `ci`).
    fn pipeline_act(&self, slug: &str, branch: &str, what: &str, id: &str) -> Result<()>;
    /// Whether it runs pipelines of its own, which can be started and stopped from here. A server
    /// of one's own only shows what other services say of their builds.
    fn runs_pipelines(&self) -> bool;
}

/// Where Bitbucket is and who asks it.
#[derive(Clone)]
pub struct Bitbucket {
    url: String,
    /// The e-mail of an Atlassian account, for the cloud. Empty for a server of one's own.
    email: String,
    token: String,
    me: String,
    agent: ureq::Agent,
}

impl std::fmt::Debug for Bitbucket {
    /// Without the e-mail and the token: this may end in a log.
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.debug_struct("Bitbucket").field("url", &self.url).finish_non_exhaustive()
    }
}

/// What came back: how it went, where it says to look next, and what it says.
struct Answer {
    status: u16,
    location: Option<String>,
    /// The name a server of one's own knows the asking person by.
    user: Option<String>,
    body: Option<Value>,
}

fn text(item: &Value, name: &str) -> String {
    item.get(name).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn at(item: &Value, pointer: &str) -> String {
    item.pointer(pointer).and_then(Value::as_str).unwrap_or_default().to_string()
}

fn list<'a>(item: &'a Value, pointer: &str) -> impl Iterator<Item = &'a Value> {
    item.pointer(pointer).and_then(Value::as_array).into_iter().flatten()
}

fn flag(item: &Value, name: &str) -> bool {
    item.get(name).and_then(Value::as_bool).unwrap_or(false)
}

fn number(item: &Value, name: &str) -> u64 {
    item.get(name).and_then(Value::as_u64).unwrap_or(0)
}

fn is_local(host: &str) -> bool {
    ["127.0.0.1", "localhost", "[::1]"].contains(&host)
}

fn host_of(url: &str) -> String {
    Url::parse(url).ok().and_then(|url| url.host_str().map(str::to_string)).unwrap_or_default()
}

/// The address of a Bitbucket out of what was typed: the address of any page of it will do.
fn address_of(typed: &str) -> Result<String> {
    let pages = ["projects", "users", "scm", "dashboard", "repos", "profile", "account", "admin", "plugins", "rest"];
    let url = crate::hosts::address_typed(typed, "Bitbucket", "https://bitbucket.org", &pages)?;
    let host = host_of(&url);
    if host == CLOUD || host.ends_with(".bitbucket.org") {
        return Ok(format!("https://{CLOUD}"));
    }
    Ok(url)
}

/// What Bitbucket says of why it refused, in its own words. The cloud says one thing and may add
/// which scopes the token lacks; a server of one's own says a list, and what holds back a merge.
fn refusal(answer: &Value) -> String {
    let mut said: Vec<String> = vec![at(answer, "/error/message"), at(answer, "/error/detail")];
    let lacks: Vec<&str> = list(answer, "/error/detail/required").filter_map(Value::as_str).collect();
    if !lacks.is_empty() {
        said.push(format!("The token needs: {}. Make a new one with it.", lacks.join(", ")));
    }
    for error in list(answer, "/errors") {
        said.push(text(error, "message"));
        said.extend(list(error, "/vetoes").map(|veto| text(veto, "summaryMessage")));
    }
    said.retain(|one| !one.trim().is_empty());
    said.dedup();
    said.join(" ")
}

/// How the builds reported for a commit stand together.
fn checks(builds: &[Value]) -> Checks {
    let mut checks = Checks::default();
    for build in builds {
        match build_state(&text(build, "state")) {
            "passed" => checks.passed += 1,
            "running" => checks.pending += 1,
            _ => checks.failed += 1,
        }
    }
    counted(checks)
}

/// The word for all the checks together, by how many of them stand how.
fn counted(mut checks: Checks) -> Checks {
    checks.state = match (checks.failed, checks.pending, checks.passed) {
        (0, 0, 0) => "none",
        (0, 0, _) => "passed",
        (0, _, _) => "pending",
        _ => "failed",
    };
    checks
}

/// Where a build that some service reported stands. Both kinds of Bitbucket use the same words.
fn build_state(said: &str) -> State {
    match said {
        "SUCCESSFUL" => "passed",
        "FAILED" => "failed",
        "STOPPED" | "CANCELLED" => "canceled",
        // INPROGRESS, and UNKNOWN: what is not known to have gone well is waited for.
        _ => "running",
    }
}

/// The builds other services report for a commit (Jenkins, TeamCity, Bamboo), shown as a run whose
/// jobs lead to them. Nothing can be done to them from here. `None` when there are none.
fn reported(builds: &[Value], commit: &str) -> Option<Pipeline> {
    let jobs: Vec<Job> = builds
        .iter()
        .map(|build| Job {
            id: String::new(),
            name: [text(build, "name"), text(build, "key")]
                .into_iter()
                .find(|name| !name.is_empty())
                .unwrap_or_default(),
            stage: String::new(),
            state: build_state(&text(build, "state")),
            url: Some(text(build, "url")).filter(|url| url.starts_with("http")).unwrap_or_default(),
            allowed_to_fail: false,
        })
        .collect();
    let state = worst(jobs.iter().map(|job| job.state));
    let run = Run { id: "builds".into(), name: "Builds".into(), state, url: String::new(), jobs, reviews: Vec::new() };
    (!run.jobs.is_empty()).then(|| Pipeline { state, commit: commit.chars().take(8).collect(), runs: vec![run] })
}

/// The open request among those of a branch, else the one made last.
fn of_branch(mut found: Vec<Value>) -> Option<Value> {
    found.sort_by_key(|request| (text(request, "state") == "OPEN", number(request, "id")));
    found.pop()
}

fn request_state(said: &str) -> &'static str {
    match said {
        "OPEN" => "open",
        "MERGED" => "merged",
        // DECLINED, and SUPERSEDED: another request took its place.
        _ => "closed",
    }
}

impl Bitbucket {
    fn new(url: &str, email: &str, token: &str) -> Result<Self> {
        let url = address_of(url)?;
        let host = host_of(&url);
        // A server of one's own takes the token alone. One on this very computer may be either.
        let email = if host == CLOUD || is_local(&host) { email.trim() } else { "" };
        let token = token.trim();
        if token.is_empty() {
            bail!("Paste the token Bitbucket gave you");
        }
        if host == CLOUD && email.is_empty() {
            bail!("Give the e-mail of the Atlassian account the token was made under: {CLOUD} wants both");
        }
        Ok(Self::kept(url, email.to_string(), token.to_string(), String::new()))
    }

    fn kept(url: String, email: String, token: String, me: String) -> Self {
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(PATIENCE))
            .http_status_as_error(false)
            .build()
            .new_agent();
        Self { url, email, token, me, agent }
    }

    /// Bitbucket Cloud, as opposed to a server of one's own.
    fn is_cloud(&self) -> bool {
        !self.email.is_empty()
    }

    fn api(self) -> Box<dyn Api> {
        match self.is_cloud() {
            true => Box::new(cloud::Cloud(self)),
            false => Box::new(server::Server(self)),
        }
    }

    /// Where its API begins.
    fn base(&self) -> String {
        match self.is_cloud() {
            true if host_of(&self.url) == CLOUD => format!("https://api.{CLOUD}/2.0"),
            true => format!("{}/2.0", self.url),
            false => format!("{}/rest", self.url),
        }
    }

    /// Whether a repository whose remote names `host` is one of this Bitbucket. git may be reached
    /// at another name of the same company (`ssh.bitbucket.acme.com`), and a Bitbucket reached at
    /// this very computer, through a tunnel, may be any of them. The token goes to the address it
    /// was given for whatever this says.
    fn serves(&self, host: &str) -> bool {
        let own = host_of(&self.url);
        let company =
            |host: &str| host.split_once('.').map(|(_, rest)| rest.to_string()).filter(|rest| rest.contains('.'));
        own == host
            || is_local(&own)
            || (own != CLOUD && host != CLOUD && company(&own).is_some() && company(&own) == company(host))
    }

    fn authorization(&self) -> String {
        match self.is_cloud() {
            true => {
                let both = format!("{}:{}", self.email, self.token);
                format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(both))
            }
            false => format!("Bearer {}", self.token),
        }
    }

    /// The whole address of a place in the API. Bitbucket itself gives whole ones, for what comes
    /// next: the token is sent only to those that are its own.
    fn at(&self, place: &str) -> Result<String> {
        let base = self.base();
        if place.starts_with("http") {
            if !place.starts_with(&format!("{base}/")) {
                bail!("Bitbucket pointed to an address that is not its own, so it was not asked");
            }
            return Ok(place.to_string());
        }
        Ok(format!("{base}{place}"))
    }

    fn signed<Any>(&self, request: ureq::RequestBuilder<Any>) -> ureq::RequestBuilder<Any> {
        request.header("Authorization", self.authorization()).header("Accept", "application/json")
    }

    /// What came back, or why it did not, in words for the user.
    fn read(&self, answer: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Answer> {
        let mut answer = answer.map_err(|error| anyhow!("Bitbucket could not be reached at {}: {error}", self.url))?;
        let status = answer.status().as_u16();
        let header = |name: &str| answer.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_string);
        let (location, user) = (header("location"), header("x-ausername"));
        let body: Option<Value> = answer.body_mut().read_json().ok();
        let why = body.as_ref().map(refusal).unwrap_or_default();
        match status {
            200..=299 => Ok(Answer { status, location, user, body }),
            401 if self.is_cloud() => bail!(
                "Bitbucket did not accept the e-mail and the token. A token runs out after a year at most, and an app password is not one: make a new API token with scopes, under this e-mail."
            ),
            401 => {
                bail!("Bitbucket did not accept the token. It may have run out: make a new one in your account there.")
            }
            429 => bail!("Bitbucket asks to wait: it was asked too much in a short time. Try again in a minute."),
            // The number is what tells the rest of the core that there is no such repository.
            404 => bail!("Bitbucket does not know what it was asked for (HTTP 404). {why}"),
            _ if !why.is_empty() => bail!("Bitbucket refused: {why}"),
            403 => bail!("Bitbucket does not let this account do that"),
            _ => bail!("Bitbucket answered with an error ({status})"),
        }
    }

    fn look(&self, place: &str) -> Result<Answer> {
        let request: ureq::RequestBuilder<WithoutBody> = self.agent.get(self.at(place)?);
        self.read(self.signed(request).call())
    }

    fn get(&self, place: &str) -> Result<Value> {
        self.look(place)?.body.ok_or_else(|| {
            anyhow!("What answered at {} is not Bitbucket, or wants a sign-in in the browser first", self.url)
        })
    }

    /// Sends something. `Null` sends nothing with it.
    fn send(&self, request: ureq::RequestBuilder<WithBody>, body: &Value) -> Result<Answer> {
        let request = self.signed(request);
        self.read(if body.is_null() { request.send_empty() } else { request.send_json(body) })
    }

    fn post(&self, place: &str, body: &Value) -> Result<Answer> {
        self.send(self.agent.post(self.at(place)?), body)
    }

    fn put(&self, place: &str, body: &Value) -> Result<Answer> {
        self.send(self.agent.put(self.at(place)?), body)
    }

    fn delete(&self, place: &str, body: &Value) -> Result<Answer> {
        let request = self.agent.delete(self.at(place)?);
        match body.is_null() {
            true => self.read(self.signed(request).call()),
            false => self.send(request.force_send_body(), body),
        }
    }
}

impl Hosts {
    /// The Bitbucket a repository lives on, to be asked. The interface offers to connect it when it
    /// reads "Bitbucket is not connected at", and the address after it, so those words stay as they are.
    pub(crate) fn bitbucket(&self, remote: &Remote) -> Result<Box<dyn Api>> {
        let connected = self.bitbucket.read().unwrap().clone();
        match connected {
            Some(one) if one.serves(&remote.host) => Ok(one.api()),
            Some(other) => bail!(
                "Bitbucket is not connected at {}, where this project lives. The one that is connected is {}.",
                remote.host,
                host_of(&other.url)
            ),
            None => bail!("Bitbucket is not connected at {}, where this project lives.", remote.host),
        }
    }

    /// Takes up the Bitbucket that was connected before, or the one that was connected now.
    pub(crate) fn use_bitbucket(&self, store: &Store) {
        let kept = |key: &str| store.setting(key).ok().flatten().filter(|value| !value.is_empty());
        let one = kept(URL).zip(kept(TOKEN)).map(|(url, token)| {
            Bitbucket::kept(url, kept(EMAIL).unwrap_or_default(), token, kept(ME).unwrap_or_default())
        });
        *self.bitbucket.write().unwrap() = one;
    }
}

impl Manager {
    /// What the interface is told of Bitbucket: that it is connected, where, and as whom. Never the token.
    pub(crate) fn bitbucket_state(&self) -> Value {
        let kept = |key: &str| self.store().setting(key).ok().flatten().filter(|value| !value.is_empty());
        let url = kept(URL).filter(|_| kept(TOKEN).is_some());
        json!({ "connected": url.is_some(), "url": url, "name": kept(NAME) })
    }

    /// Connects a Bitbucket. It is asked whose token it is first: one it does not take is not kept,
    /// and what was connected before stays.
    pub fn connect_bitbucket(&self, url: &str, email: &str, token: &str) -> Result<Value> {
        let one = Bitbucket::new(url, email, token)?;
        let (me, name) = one.clone().api().whose()?;
        for (key, value) in [(URL, &one.url), (EMAIL, &one.email), (TOKEN, &one.token), (ME, &me), (NAME, &name)] {
            self.store().set_setting(key, Some(value.as_str()).filter(|value| !value.is_empty()))?;
        }
        self.bitbucket_changed();
        Ok(self.bitbucket_state())
    }

    /// Forgets the address, the e-mail and the token.
    pub fn forget_bitbucket(&self) -> Result<()> {
        for key in [URL, EMAIL, TOKEN, ME, NAME] {
            self.store().set_setting(key, None)?;
        }
        self.bitbucket_changed();
        Ok(())
    }

    fn bitbucket_changed(&self) {
        self.hosts.use_bitbucket(self.store());
        self.tracker_changed();
        // Every card that could not ask it looks again.
        self.broadcast("tools.changed", json!({ "tool": "bitbucket" }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cloud_is_one_address_and_a_server_of_ones_own_keeps_its_path() {
        let is = |typed: &str| address_of(typed).unwrap();
        for typed in
            ["bitbucket.org", "https://bitbucket.org/acme/shop/pull-requests/1", "https://api.bitbucket.org/2.0"]
        {
            assert_eq!(is(typed), "https://bitbucket.org", "{typed}");
        }
        assert_eq!(is("https://bitbucket.acme.com/projects/SHOP/repos/web"), "https://bitbucket.acme.com");
        assert_eq!(
            is("https://tools.acme.com:8443/bitbucket/scm/shop/web.git"),
            "https://tools.acme.com:8443/bitbucket"
        );
        assert!(address_of("http://bitbucket.acme.com").unwrap_err().to_string().contains("https://"));
        assert!(address_of("").unwrap_err().to_string().starts_with("Give the address of your Bitbucket"));
    }

    #[test]
    fn the_cloud_wants_an_email_and_a_server_of_ones_own_a_token_alone() {
        let cloud = Bitbucket::new("bitbucket.org", " ann@example.com ", " secret ").unwrap();
        assert_eq!(cloud.authorization(), "Basic YW5uQGV4YW1wbGUuY29tOnNlY3JldA==");
        assert_eq!(cloud.base(), "https://api.bitbucket.org/2.0");
        // An e-mail typed for a server of one's own is not sent along.
        let own = Bitbucket::new("https://bitbucket.acme.com", "ann@example.com", "secret").unwrap();
        assert_eq!(
            (own.authorization().as_str(), own.base().as_str()),
            ("Bearer secret", "https://bitbucket.acme.com/rest")
        );
        assert!(Bitbucket::new("bitbucket.org", "", "secret").unwrap_err().to_string().contains("e-mail"));
        assert!(Bitbucket::new("bitbucket.org", "a@b.c", " ").unwrap_err().to_string().contains("token"));
        // What may end in a log says nothing of the person or the token.
        let shown = format!("{cloud:?}");
        assert!(!shown.contains("secret") && !shown.contains("ann@"), "{shown}");
    }

    #[test]
    fn the_token_goes_only_to_the_api_it_was_given_for() {
        let cloud = Bitbucket::new("bitbucket.org", "a@b.c", "secret").unwrap();
        assert_eq!(cloud.at("/user").unwrap(), "https://api.bitbucket.org/2.0/user");
        assert!(cloud.at("https://api.bitbucket.org/2.0/repositories/x/y?page=2").is_ok());
        for other in ["https://evil.example.com/2.0/user", "https://api.bitbucket.org.evil.example.com/2.0/user"] {
            assert!(cloud.at(other).is_err(), "{other}");
        }
    }

    #[test]
    fn a_repository_is_asked_of_the_bitbucket_it_lives_on() {
        let serves = |url: &str, host: &str| Bitbucket::new(url, "a@b.c", "secret").unwrap().serves(host);
        assert!(serves("bitbucket.org", "bitbucket.org"));
        assert!(!serves("bitbucket.org", "bitbucket.acme.com"));
        assert!(serves("https://bitbucket.acme.com", "bitbucket.acme.com"));
        assert!(serves("https://bitbucket.acme.com", "git.acme.com"), "git is reached at another name");
        assert!(!serves("https://bitbucket.acme.com", "bitbucket.other.com"));
        assert!(!serves("https://bitbucket.acme.com", "bitbucket.org"));
        assert!(serves("http://127.0.0.1:7990", "bitbucket.acme.com"), "through a tunnel");
    }

    #[test]
    fn a_refusal_is_said_in_the_words_of_either_kind() {
        let scopes = json!({ "type": "error", "error": { "message": "Your credentials lack one or more required privilege scopes.",
            "detail": { "granted": ["read:user:bitbucket"], "required": ["write:pullrequest:bitbucket"] } } });
        assert_eq!(
            refusal(&scopes),
            "Your credentials lack one or more required privilege scopes. The token needs: write:pullrequest:bitbucket. Make a new one with it."
        );
        let vetoed = json!({ "errors": [{ "message": "The request can not be merged.",
            "vetoes": [{ "summaryMessage": "Not enough approvals", "detailedMessage": "…" }] }] });
        assert_eq!(refusal(&vetoed), "The request can not be merged. Not enough approvals");
        assert_eq!(refusal(&json!({})), "");
    }

    #[test]
    fn builds_are_counted_and_shown_as_jobs_that_lead_to_them() {
        let builds = [
            json!({ "key": "a", "name": "unit", "state": "SUCCESSFUL", "url": "https://ci.example.com/1" }),
            json!({ "key": "lint", "state": "FAILED", "url": "javascript:alert(1)" }),
            json!({ "key": "c", "name": "e2e", "state": "INPROGRESS", "url": "https://ci.example.com/3" }),
        ];
        assert_eq!(checks(&builds), Checks { state: "failed", passed: 1, failed: 1, pending: 1 });
        assert_eq!(checks(&builds[..1]).state, "passed");
        assert_eq!(checks(&[]).state, "none");
        let shown = reported(&builds, "0123456789abcdef").unwrap();
        assert_eq!((shown.state, shown.commit.as_str()), ("failed", "01234567"));
        let jobs: Vec<_> =
            shown.runs[0].jobs.iter().map(|job| (job.name.as_str(), job.state, job.url.as_str())).collect();
        assert_eq!(jobs[0], ("unit", "passed", "https://ci.example.com/1"));
        assert_eq!(jobs[1], ("lint", "failed", ""));
        assert_eq!(reported(&[], "0123"), None);
    }
}
