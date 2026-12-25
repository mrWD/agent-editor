//! Jira as a place issues come from.
//!
//! A project of the editor can take its issues from a project of Jira, and
//! the issues assigned to the user are listed whichever project they are of.
//! Starting a task moves its issue to a status that says work goes on; merging
//! the task's request moves it to one that says it is done.
//!
//! There are two kinds of Jira, and both are spoken to:
//!
//! - **Jira Cloud** (`acme.atlassian.net`): the e-mail of an Atlassian account
//!   and an API token made under it, sent together as a name and a password.
//! - **Jira Data Center**, on a server of a company's own: a personal access
//!   token by itself. Without an e-mail it is taken that it is this one.
//!
//! Both are asked over the second version of the API. The third is Cloud's
//! alone, and gives texts as a tree of its own in which a picture does not say
//! which attachment it is; the second gives them in Jira's markup, which names
//! it (see `markup`).
//!
//! The address, the e-mail and the token are kept with the other settings on
//! this computer. The token is never handed to the interface.
//!
//! The functions that ask Jira block and use the network. Call them from
//! `spawn_blocking`.

mod markup;

use crate::details::{Detail, Note};
use crate::hosts::{Issue, IssueLink, parse_time};
use crate::store::TaskIssue;
use crate::tasks::Manager;
use anyhow::{Result, anyhow, bail};
use base64::Engine as _;
use markup::{Around, Attached, markdown, speaks_of};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::time::Duration;
use url::Url;

const URL: &str = "jira.url";
const EMAIL: &str = "jira.email";
const TOKEN: &str = "jira.token";
/// How long a request to Jira may take.
const PATIENCE: Duration = Duration::from_secs(20);
/// How many issues of a list are read, the ones changed last.
const MOST_ISSUES: &str = "100";
/// How many projects are read at once, and how many times: a large company has hundreds.
const PROJECTS_AT_ONCE: usize = 100;
const PROJECT_PAGES: usize = 10;
/// What is asked of an issue for a list.
const LISTED: &str = "summary,description,status,labels,assignee,updated,project,priority";
/// What is asked of one issue by itself.
const WHOLE: &str =
    "summary,description,status,labels,assignee,reporter,created,updated,project,priority,attachment,comment";

fn project_setting(project_id: &str) -> String {
    format!("project.{project_id}.jiraProject")
}

/// Where Jira is and who asks it.
#[derive(Clone)]
pub struct Jira {
    url: String,
    /// The e-mail of an account of Jira Cloud. Empty for a server of one's own.
    email: String,
    token: String,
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

/// The address of a Jira out of what was typed: the address of any page of it will do.
fn address_of(typed: &str) -> Result<String> {
    const SAY: &str = "Give the address of your Jira, such as https://acme.atlassian.net";
    let typed = typed.trim();
    let whole = if typed.contains("://") { typed.to_string() } else { format!("https://{typed}") };
    let url = Url::parse(&whole).map_err(|_| anyhow!(SAY))?;
    let host = url.host_str().unwrap_or_default().to_string();
    let local = ["127.0.0.1", "localhost", "[::1]"].contains(&host.as_str());
    if url.scheme() == "http" && !local {
        bail!("The address of your Jira has to begin with https://: the token must not travel in the open");
    }
    if !["https", "http"].contains(&url.scheme()) || !(local || host.contains('.')) {
        bail!(SAY);
    }
    // A server of one's own may keep Jira under a path. What comes after the first page's name is not that path.
    let pages = ["browse", "projects", "issues", "secure", "software", "rest", "plugins", "login.jsp"];
    let path: Vec<&str> = match is_cloud(&host) {
        true => vec![],
        false => url
            .path_segments()
            .into_iter()
            .flatten()
            .take_while(|piece| !piece.is_empty() && !pages.contains(piece))
            .collect(),
    };
    let port = url.port().map(|port| format!(":{port}")).unwrap_or_default();
    let path = path.iter().map(|piece| format!("/{piece}")).collect::<String>();
    Ok(format!("{}://{host}{port}{path}", url.scheme()))
}

fn is_cloud(host: &str) -> bool {
    host.ends_with(".atlassian.net") || host.ends_with(".jira.com")
}

/// Whether text can be the key of a project ("APP") and so stand in a question to Jira as it is.
fn is_project_key(key: &str) -> bool {
    key.starts_with(|sign: char| sign.is_ascii_alphabetic())
        && key.len() <= 100
        && key.chars().all(|sign| sign.is_ascii_alphanumeric() || sign == '_')
}

/// Whether text can be what an issue is called ("APP-214"), or its number inside Jira.
fn is_issue_key(key: &str) -> bool {
    let number = |text: &str| !text.is_empty() && text.chars().all(|sign| sign.is_ascii_digit());
    number(key) || key.rsplit_once('-').is_some_and(|(project, rest)| is_project_key(project) && number(rest))
}

/// What kind of state a status is, in the words the lists are ordered by. Jira puts every status in
/// one of three categories, whatever a team calls it.
fn state_type(status: &Value) -> &'static str {
    match at(status, "/statusCategory/key").as_str() {
        "" => "",
        "new" | "undefined" => "unstarted",
        "done" | "completed" => "completed",
        _ => "started",
    }
}

/// How urgent a priority is, 1 to 4, by the names Jira comes with, today's and those of older servers.
/// 0 for a name of a team's own: where it stands among the others is not said.
fn priority_of(name: &str) -> u8 {
    match name.to_lowercase().as_str() {
        "blocker" | "highest" | "urgent" => 1,
        "critical" | "high" => 2,
        "major" | "medium" => 3,
        "minor" | "low" | "trivial" | "lowest" => 4,
        _ => 0,
    }
}

/// The files attached to an issue, and the names of the people its texts may call by an id.
fn around(fields: &Value) -> Around {
    let mut people = HashMap::new();
    let named = ["/assignee", "/reporter"].iter().filter_map(|place| fields.pointer(place));
    for person in named.chain(list(fields, "/comment/comments").filter_map(|comment| comment.get("author"))) {
        for id in ["accountId", "name"] {
            let (id, name) = (text(person, id), text(person, "displayName"));
            if !id.is_empty() && !name.is_empty() {
                people.insert(id, name);
            }
        }
    }
    let files = list(fields, "/attachment")
        .map(|file| Attached {
            name: text(file, "filename"),
            url: text(file, "content"),
            picture: text(file, "mimeType").starts_with("image/"),
        })
        .filter(|file| !file.name.is_empty() && file.url.starts_with("http"))
        .collect();
    Around { files, people }
}

/// What Jira says of why it refused, in its own words: a list of them, and one for each field.
fn refusal(answer: &Value) -> String {
    let fields = answer.get("errors").and_then(Value::as_object).into_iter().flat_map(|errors| errors.values());
    let said: Vec<&str> = list(answer, "/errorMessages").chain(fields).filter_map(Value::as_str).collect();
    said.join(" ")
}

/// The step to take out of those a workflow offers, to a status of the kind `kind`. A workflow may
/// offer several: the one people mean by the word is taken first. A step that gives an issue up
/// ("Won't do", "Duplicate") says of merged work what is not so, and is never taken.
fn step_to<'a>(steps: &'a [Value], kind: &str) -> Option<&'a Value> {
    const GIVEN_UP: [&str; 9] =
        ["won't", "won’t", "wont", "cancel", "reject", "declin", "duplicate", "abandon", "obsolete"];
    let usual: &[&str] = match kind {
        "completed" => &["done", "closed", "resolved"],
        _ => &["in progress", "in development", "doing"],
    };
    steps
        .iter()
        .filter(|step| step.get("to").is_some_and(|status| state_type(status) == kind))
        .filter(|step| {
            let names = format!("{}\n{}", text(step, "name"), at(step, "/to/name")).to_lowercase();
            !GIVEN_UP.iter().any(|word| names.contains(word))
        })
        .min_by_key(|step| {
            let name = at(step, "/to/name").to_lowercase();
            usual.iter().position(|one| *one == name).unwrap_or(usual.len())
        })
}

impl Jira {
    fn new(url: &str, email: &str, token: &str) -> Result<Self> {
        let jira = Self { url: address_of(url)?, email: email.trim().to_string(), token: token.trim().to_string() };
        if jira.token.is_empty() {
            bail!("Paste the token Jira gave you");
        }
        let host = Url::parse(&jira.url)?.host_str().unwrap_or_default().to_string();
        if jira.email.is_empty() && is_cloud(&host) {
            bail!("Give the e-mail of the Atlassian account the token was made under: {host} wants both");
        }
        Ok(jira)
    }

    /// Jira Cloud, as opposed to a server of one's own.
    fn cloud(&self) -> bool {
        !self.email.is_empty()
    }

    pub(crate) fn authorization(&self) -> String {
        match self.cloud() {
            true => {
                let both = format!("{}:{}", self.email, self.token);
                format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(both))
            }
            false => format!("Bearer {}", self.token),
        }
    }

    /// What came back, or why it did not, in words for the user.
    fn read(&self, answer: Result<ureq::http::Response<ureq::Body>, ureq::Error>) -> Result<Value> {
        let mut answer = answer.map_err(|error| anyhow!("Jira could not be reached at {}: {error}", self.url))?;
        let status = answer.status().as_u16();
        let body: Option<Value> = answer.body_mut().read_json().ok();
        let why = body.as_ref().map(refusal).unwrap_or_default();
        match status {
            204 => Ok(Value::Null),
            200..=299 => body.ok_or_else(|| {
                anyhow!("What answered at {} is not Jira, or wants a sign-in in the browser first", self.url)
            }),
            401 if self.cloud() => bail!(
                "Jira did not accept the e-mail and the token. A token runs out after a year at most: make a new one, and check that it was made under this e-mail."
            ),
            401 => bail!("Jira did not accept the token. It may have run out: make a new one in your profile there."),
            429 => bail!("Jira asks to wait: it was asked too much in a short time. Try again in a minute."),
            _ if !why.is_empty() => bail!("Jira refused: {why}"),
            403 => bail!("Jira does not let this account do that"),
            404 => bail!("There is no Jira at {}, or it does not know what it was asked for", self.url),
            _ => bail!("Jira answered with an error ({status})"),
        }
    }

    fn get(&self, path: &str, query: &[(&str, &str)]) -> Result<Value> {
        let mut request = ureq::get(&format!("{}/rest/api/2/{path}", self.url))
            .header("Authorization", &self.authorization())
            .header("Accept", "application/json");
        for (name, value) in query {
            request = request.query(name, value);
        }
        self.read(request.config().timeout_global(Some(PATIENCE)).http_status_as_error(false).build().call())
    }

    fn post(&self, path: &str, body: &Value) -> Result<Value> {
        let request = ureq::post(&format!("{}/rest/api/2/{path}", self.url))
            .header("Authorization", &self.authorization())
            .header("Accept", "application/json");
        self.read(request.config().timeout_global(Some(PATIENCE)).http_status_as_error(false).build().send_json(body))
    }

    fn issue_of(&self, item: &Value, around: &Around) -> Issue {
        let fields = item.get("fields").unwrap_or(&Value::Null);
        let key = text(item, "key");
        let priority = at(fields, "/priority/name");
        Issue {
            url: format!("{}/browse/{key}", self.url),
            id: text(item, "id"),
            title: text(fields, "summary"),
            state: at(fields, "/status/name"),
            body: markdown(&text(fields, "description"), around),
            labels: list(fields, "/labels").filter_map(Value::as_str).map(str::to_string).collect(),
            assignee: Some(at(fields, "/assignee/displayName")).filter(|name| !name.is_empty()),
            updated_at: parse_time(&text(fields, "updated")),
            links: Vec::new(),
            state_type: fields.get("status").map(state_type).unwrap_or_default().to_string(),
            cycle: None,
            project: Some(at(fields, "/project/name")).filter(|name| !name.is_empty()),
            priority: priority_of(&priority),
            priority_label: priority,
            key,
        }
    }

    /// The issues a question in Jira's own language finds, the ones changed last first.
    fn found(&self, question: &str) -> Result<Vec<Issue>> {
        // Cloud took the older of the two away; a server of one's own knows no other.
        let path = if self.cloud() { "search/jql" } else { "search" };
        let asked = format!("{question} AND statusCategory != Done ORDER BY updated DESC");
        let answer = self.get(path, &[("jql", &asked), ("maxResults", MOST_ISSUES), ("fields", LISTED)])?;
        let issues = answer
            .get("issues")
            .and_then(Value::as_array)
            .ok_or_else(|| anyhow!("Jira's answer has no issues in it"))?;
        Ok(issues.iter().map(|item| self.issue_of(item, &Around::default())).collect())
    }

    /// The open issues of a project of Jira.
    pub fn issues(&self, project: &str) -> Result<Vec<Issue>> {
        if !is_project_key(project) {
            bail!("“{project}” is not the key of a project of Jira");
        }
        self.found(&format!("project = \"{project}\""))
    }

    /// The open issues assigned to the person whose token it is, in every project.
    pub fn mine(&self) -> Result<Vec<Issue>> {
        self.found("assignee = currentUser()")
    }

    /// One issue as Jira gives it, with what its texts speak of.
    fn whole(&self, key: &str) -> Result<(Value, Around)> {
        if !is_issue_key(key) {
            bail!("“{key}” is not the key of an issue of Jira");
        }
        let item = self.get(&format!("issue/{key}"), &[("fields", WHOLE)])?;
        let around = around(item.get("fields").unwrap_or(&Value::Null));
        Ok((item, around))
    }

    /// What is attached to an issue: links to other places, and the files its texts do not show.
    fn links(&self, key: &str, around: &Around, texts: &[&str]) -> Vec<IssueLink> {
        // A Jira may have links to other places turned off: an issue is read without them then.
        let elsewhere = self.get(&format!("issue/{key}/remotelink"), &[]).unwrap_or_default();
        let mut links: Vec<IssueLink> = list(&elsewhere, "")
            .map(|link| IssueLink { title: at(link, "/object/title"), url: at(link, "/object/url") })
            .filter(|link| link.url.starts_with("https://") || link.url.starts_with("http://"))
            .collect();
        for file in &around.files {
            if !texts.iter().any(|text| speaks_of(text, file)) {
                links.push(IssueLink { title: file.name.clone(), url: file.url.clone() });
            }
        }
        links
    }

    /// One issue, by the name people call it ("APP-214"), with what is attached to it.
    pub fn issue(&self, key: &str) -> Result<Issue> {
        let (item, around) = self.whole(key)?;
        let mut issue = self.issue_of(&item, &around);
        issue.links = self.links(key, &around, &[&issue.body]);
        Ok(issue)
    }

    /// One issue in full, with what was written under it.
    pub fn detail(&self, key: &str) -> Result<Detail> {
        let (item, around) = self.whole(key)?;
        let issue = self.issue_of(&item, &around);
        let fields = &item["fields"];
        let notes: Vec<Note> = list(fields, "/comment/comments")
            .map(|comment| Note {
                author: at(comment, "/author/displayName"),
                at: parse_time(&text(comment, "created")),
                body: markdown(&text(comment, "body"), &around),
                kind: "comment",
                about: String::new(),
            })
            .collect();
        let mut texts: Vec<&str> = notes.iter().map(|note| note.body.as_str()).collect();
        texts.push(&issue.body);
        let links = self.links(key, &around, &texts);
        Ok(Detail {
            source: "jira",
            key: issue.key,
            title: issue.title,
            url: issue.url,
            state: issue.state,
            draft: false,
            author: at(fields, "/reporter/displayName"),
            assignees: issue.assignee.into_iter().collect(),
            reviewers: Vec::new(),
            labels: issue.labels,
            created_at: parse_time(&text(fields, "created")),
            updated_at: issue.updated_at,
            body: issue.body,
            links,
            notes: crate::details::sorted(notes),
            branch: None,
            base: None,
        })
    }

    /// Whose token it is. This is also how it is known that Jira takes it.
    fn whose(&self) -> Result<Value> {
        let me = self.get("myself", &[])?;
        let name = [text(&me, "displayName"), text(&me, "emailAddress"), text(&me, "name")];
        let site = self.url.split_once("://").map_or(self.url.as_str(), |(_, rest)| rest);
        Ok(json!({ "name": name.into_iter().find(|name| !name.is_empty()), "site": site }))
    }

    /// Whose token it is, and the projects that person sees, for the screen to offer.
    pub fn account(&self) -> Result<Value> {
        let mut account = self.whose()?;
        let named = |project: &Value| json!({ "key": text(project, "key"), "name": text(project, "name") });
        let mut projects = Vec::new();
        if self.cloud() {
            for _ in 0..PROJECT_PAGES {
                let (from, most) = (projects.len().to_string(), PROJECTS_AT_ONCE.to_string());
                let page = self.get("project/search", &[("startAt", &from), ("maxResults", &most)])?;
                let before = projects.len();
                projects.extend(list(&page, "/values").map(named));
                if projects.len() == before || page.get("isLast").and_then(Value::as_bool) != Some(false) {
                    break;
                }
            }
        } else {
            projects.extend(list(&self.get("project", &[])?, "").map(named));
        }
        account["projects"] = Value::Array(projects);
        Ok(account)
    }

    /// Moves an issue to a status of a kind, "started" or "completed", and says which one it is now.
    /// `None` when there is nothing to move: it is there already, or further on.
    pub fn advance(&self, issue: &str, kind: &str) -> Result<Option<String>> {
        if !is_issue_key(issue) {
            bail!("“{issue}” is not an issue of Jira");
        }
        let now = self.get(&format!("issue/{issue}"), &[("fields", "status")])?;
        let status = now.pointer("/fields/status").unwrap_or(&Value::Null);
        let stands = state_type(status);
        if stands == kind || stands == "completed" {
            return Ok(None);
        }
        // What a workflow lets this account do from where the issue stands; empty when it may do nothing.
        let offered = self.get(&format!("issue/{issue}/transitions"), &[])?;
        let steps = offered.get("transitions").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default();
        let Some(step) = step_to(steps, kind) else {
            bail!(
                "from “{}” Jira offers this account no step to a status that says {}",
                text(status, "name"),
                if kind == "completed" { "it is done" } else { "work goes on" }
            );
        };
        self.post(&format!("issue/{issue}/transitions"), &json!({ "transition": { "id": text(step, "id") } }))?;
        Ok(Some(at(step, "/to/name")))
    }

    /// Whether an address is that of a file attached to an issue of this Jira: only there is the
    /// token sent for a picture, whatever address a text names.
    pub(crate) fn keeps(&self, src: &str) -> bool {
        let (Ok(own), Ok(asked)) = (Url::parse(&self.url), Url::parse(src)) else { return false };
        if own.origin() != asked.origin() || !asked.username().is_empty() || asked.password().is_some() {
            return false;
        }
        let pieces: Vec<&str> = asked.path_segments().into_iter().flatten().collect();
        // A server of one's own may keep Jira under a path.
        let pieces = match pieces.iter().position(|piece| ["rest", "secure"].contains(piece)) {
            Some(first) if first <= 1 => &pieces[first..],
            _ => return false,
        };
        let number = |text: &str| !text.is_empty() && text.chars().all(|sign| sign.is_ascii_digit());
        match pieces {
            ["rest", "api", "2" | "3", "attachment", "content", id] => number(id),
            ["secure", "attachment", id, name] => number(id) && !name.is_empty(),
            _ => false,
        }
    }
}

impl Manager {
    /// The Jira that is connected, if one is.
    pub(crate) fn jira(&self) -> Option<Jira> {
        let kept = |key: &str| self.store().setting(key).ok().flatten().filter(|value| !value.is_empty());
        Some(Jira { url: kept(URL)?, email: kept(EMAIL).unwrap_or_default(), token: kept(TOKEN)? })
    }

    /// The same, or the word that there is none.
    pub(crate) fn jira_or_say(&self) -> Result<Jira> {
        self.jira().ok_or_else(|| anyhow!("Jira is not connected yet. Connect it in Issues."))
    }

    /// What the interface is told of Jira: that it is connected and where. Never the token.
    pub(crate) fn jira_state(&self) -> Value {
        let jira = self.jira();
        json!({ "connected": jira.is_some(), "url": jira.map(|jira| jira.url) })
    }

    /// Connects a Jira. It is asked whose token it is first: one it does not take is not kept, and
    /// what was connected before stays.
    pub fn connect_jira(&self, url: &str, email: &str, token: &str) -> Result<Value> {
        let jira = Jira::new(url, email, token)?;
        let whose = jira.whose()?;
        self.store().set_setting(URL, Some(&jira.url))?;
        self.store().set_setting(EMAIL, Some(jira.email.as_str()).filter(|email| !email.is_empty()))?;
        self.store().set_setting(TOKEN, Some(&jira.token))?;
        self.tracker_changed();
        Ok(whose)
    }

    /// Forgets the address, the e-mail and the token.
    pub fn forget_jira(&self) -> Result<()> {
        for key in [URL, EMAIL, TOKEN] {
            self.store().set_setting(key, None)?;
        }
        self.tracker_changed();
        Ok(())
    }

    /// Who is connected, and the projects of Jira that person sees.
    pub fn jira_account(&self) -> Result<Value> {
        self.jira_or_say()?.account()
    }

    /// The project of Jira a project's issues come from.
    pub(crate) fn jira_project(&self, project_id: &str) -> Option<String> {
        self.store().setting(&project_setting(project_id)).ok().flatten()
    }

    /// Says which project of Jira a project's issues come from; `None` goes back to the code host.
    /// A project has one tracker: a team of Linear it had goes.
    pub fn set_jira_project(&self, project_id: &str, key: Option<&str>) -> Result<()> {
        self.store().project(project_id)?;
        let key = key.map(|key| key.trim().to_uppercase()).filter(|key| !key.is_empty());
        if let Some(key) = &key {
            if !is_project_key(key) {
                bail!(
                    "“{key}” is not the key of a project of Jira. It is what stands before the number of its issues, such as APP."
                );
            }
            self.store().set_setting(&crate::integrations::team_setting(project_id), None)?;
        }
        self.keep_jira_project(project_id, key.as_deref())?;
        self.project_tracker_changed(project_id);
        Ok(())
    }

    pub(crate) fn keep_jira_project(&self, project_id: &str, key: Option<&str>) -> Result<()> {
        self.store().set_setting(&project_setting(project_id), key)
    }

    /// Moves a task's issue in Jira and says so in the conversation. Failures are said there too.
    pub(crate) fn move_jira_issue(&self, task_id: &str, issue: &TaskIssue, kind: &str) {
        let Some(jira) = self.jira() else { return };
        let said = if !issue.url.starts_with(&format!("{}/", jira.url)) {
            // Another Jira was connected since: an issue of the same number there is another issue.
            Err(anyhow!("it is in another Jira than the one connected now"))
        } else {
            jira.advance(&issue.id, kind)
        };
        match said {
            Ok(Some(state)) => {
                self.emit(task_id, json!({ "type": "tracker", "text": format!("The issue is now “{state}” in Jira.") }))
            }
            Ok(None) => {}
            Err(error) => self.emit(
                task_id,
                json!({ "type": "tracker", "text": format!("The issue could not be moved in Jira: {error:#}"), "failed": true }),
            ),
        }
    }

    /// Sets the project of Jira for an agent that sets the editor up: it must be one the account
    /// sees. An empty key, or "none", sends the project's issues back to its code host.
    pub fn setup_jira_project(&self, project: &str, key: &str) -> Result<String> {
        let project = self.project_named(project)?;
        let key = key.trim();
        if key.is_empty() || key.eq_ignore_ascii_case("none") {
            self.set_jira_project(&project.id, None)?;
            return Ok(format!("{}: issues come from its code host again.", project.name));
        }
        let account = self
            .jira()
            .ok_or_else(|| {
                anyhow!("Jira is not connected yet. Ask the user to connect it in the Issues screen first.")
            })?
            .account()?;
        let keys: Vec<&str> = list(&account, "/projects").filter_map(|one| one["key"].as_str()).collect();
        let Some(found) = keys.iter().find(|known| known.eq_ignore_ascii_case(key)) else {
            bail!("Jira shows this account no project \"{key}\". It sees: {}.", keys.join(", "));
        };
        self.set_jira_project(&project.id, Some(found))?;
        Ok(format!("{}: issues now come from Jira project {found}.", project.name))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_is_found_in_the_address_of_any_page() {
        let is = |typed: &str| address_of(typed).unwrap();
        assert_eq!(is(" acme.atlassian.net "), "https://acme.atlassian.net");
        assert_eq!(
            is("https://acme.atlassian.net/jira/software/projects/APP/boards/1?x=1"),
            "https://acme.atlassian.net"
        );
        assert_eq!(is("https://jira.example.com/browse/APP-1"), "https://jira.example.com");
        assert_eq!(
            is("https://tools.example.com:8443/jira/secure/Dashboard.jspa"),
            "https://tools.example.com:8443/jira"
        );
        assert_eq!(is("http://127.0.0.1:8080/"), "http://127.0.0.1:8080");
        for wrong in ["", "jira", "ftp://jira.example.com", "https://"] {
            assert!(address_of(wrong).unwrap_err().to_string().starts_with("Give the address"), "{wrong}");
        }
        // A token is not sent in the open, and a name that only begins like this computer's is not this computer.
        for open in ["http://jira.example.com", "http://localhost.example.com"] {
            assert!(address_of(open).unwrap_err().to_string().contains("https://"), "{open}");
        }
    }

    #[test]
    fn cloud_wants_an_email_and_a_server_of_ones_own_a_token_alone() {
        let cloud = Jira::new("acme.atlassian.net", " ann@example.com ", " secret ").unwrap();
        assert_eq!(cloud.authorization(), "Basic YW5uQGV4YW1wbGUuY29tOnNlY3JldA==");
        assert_eq!(Jira::new("https://jira.example.com", "", "secret").unwrap().authorization(), "Bearer secret");
        let refused = Jira::new("acme.atlassian.net", "", "secret").err().unwrap().to_string();
        assert!(refused.contains("e-mail"), "{refused}");
        assert!(Jira::new("acme.atlassian.net", "ann@example.com", " ").is_err());
    }

    #[test]
    fn only_keys_go_into_a_question() {
        assert!(is_issue_key("APP-214") && is_issue_key("A_1-2") && is_issue_key("10002"));
        for wrong in ["", "APP", "APP-", "-1", "APP-1/transitions", "../myself", "APP-1?x", "1APP-2"] {
            assert!(!is_issue_key(wrong), "{wrong}");
        }
        assert!(!is_project_key("APP\" OR project = \"X"));
    }

    #[test]
    fn the_token_goes_only_to_the_files_of_this_jira() {
        let jira = Jira::new("https://acme.atlassian.net", "a@b.c", "t").unwrap();
        for own in [
            "https://acme.atlassian.net/rest/api/2/attachment/content/10001",
            "https://acme.atlassian.net/jira/rest/api/3/attachment/content/10001",
            "https://acme.atlassian.net/secure/attachment/10001/shot%201.png",
        ] {
            assert!(jira.keeps(own), "{own}");
        }
        for other in [
            "https://acme.atlassian.net.evil.example/rest/api/2/attachment/content/1",
            "https://acme.atlassian.net@evil.example/rest/api/2/attachment/content/1",
            "https://me:you@acme.atlassian.net/rest/api/2/attachment/content/1",
            "http://acme.atlassian.net/rest/api/2/attachment/content/1",
            "https://acme.atlassian.net/rest/api/2/myself",
            "https://acme.atlassian.net/rest/api/2/attachment/content/../../myself",
            "https://acme.atlassian.net/secure/attachment/1",
            "/secure/attachment/1/a.png",
        ] {
            assert!(!jira.keeps(other), "{other}");
        }
    }

    #[test]
    fn the_step_people_mean_is_taken_and_giving_up_never_is() {
        let step = |id: &str, name: &str, to: &str, category: &str| json!({ "id": id, "name": name, "to": { "name": to, "statusCategory": { "key": category } } });
        let steps = [
            step("1", "Reject", "Rejected", "done"),
            step("2", "Won't fix", "Closed", "done"),
            step("3", "Review", "In Review", "indeterminate"),
            step("4", "Start", "In Progress", "indeterminate"),
            step("5", "Ship", "Released", "done"),
            step("6", "Finish", "Done", "done"),
        ];
        let taken = |steps: &[Value], kind: &str| step_to(steps, kind).map(|step| text(step, "id"));
        assert_eq!(taken(&steps, "started").as_deref(), Some("4"));
        assert_eq!(taken(&steps, "completed").as_deref(), Some("6"));
        // Without the usual name the first that fits; with nothing but giving up, none.
        assert_eq!(taken(&steps[..3], "started").as_deref(), Some("3"));
        assert_eq!(taken(&steps[..5], "completed").as_deref(), Some("5"));
        assert_eq!(taken(&steps[..2], "completed"), None);
    }

    #[test]
    fn a_status_and_a_priority_are_read_whatever_a_team_calls_them() {
        let kind = |key: &str| state_type(&json!({ "name": "Whatever", "statusCategory": { "key": key } }));
        assert_eq!((kind("new"), kind("indeterminate"), kind("done")), ("unstarted", "started", "completed"));
        assert_eq!(state_type(&json!({ "name": "Open" })), "");
        assert_eq!(
            (priority_of("Highest"), priority_of("Major"), priority_of("Lowest"), priority_of("P1")),
            (1, 3, 4, 0)
        );
    }

    #[test]
    fn what_jira_refuses_is_said_in_its_words() {
        let answer =
            json!({ "errorMessages": ["No such issue."], "errors": { "resolution": "Resolution is required." } });
        assert_eq!(refusal(&answer), "No such issue. Resolution is required.");
        assert_eq!(refusal(&json!({})), "");
    }
}
