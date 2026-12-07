//! Errors of the running app, from Sentry, as work for an agent.
//!
//! Sentry groups the errors an app sends it into issues. A project of the
//! editor can be joined to a project of Sentry; its unresolved issues are then
//! listed on the Issues screen under the tracker's, the most frequent first.
//! "Start" makes a task of one. Its first message is what a person would look
//! up before starting: how often it happens and since when, in which release
//! and environment, and the newest event itself: the exception, the frames of
//! the app's own code with the lines around each, the request it happened in
//! and the last things the app did before it.
//!
//! Sentry is only read. An issue is not resolved from here: Sentry does that
//! itself when a commit that says "Fixes SHOP-1A" reaches it, which is what
//! the merge request of such a task says by default.
//!
//! Sentry is connected in one of two ways. A token the user makes in Sentry
//! and pastes: it needs to read events, projects and the organization
//! (`event:read`, `project:read`, `org:read`), and the organization is found
//! by it. Or a sign-in through the browser (the device authorization grant,
//! RFC 8628): Sentry shows a short code, the user approves there, and the
//! editor is given a token for the organization that was picked. That way
//! needs the editor to be registered at that Sentry (see `sentry_client`).
//! Either token is kept with the other settings on this computer.

mod times;

use crate::store::TaskIssue;
use crate::tasks::{Manager, TaskInfo};
use anyhow::{Result, anyhow, bail};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const TOKEN: &str = "sentry.token";
const ORG: &str = "sentry.org";
const URL: &str = "sentry.url";
/// What a sign-in through the browser gave for getting a new token when the one in use runs out.
const REFRESH: &str = "sentry.refresh";
/// The name the editor is registered under at a Sentry of the user's own, when they registered it there.
const CLIENT: &str = "sentry.client";
/// The name the editor is registered under at sentry.io, for signing in through the browser. It is
/// no secret: an application without a server of its own has none to keep. Empty until the editor
/// is registered there; until then only a token connects.
const CLIENT_AT_SENTRY_IO: &str = "";
/// What the editor asks to be allowed, by either way: to read, and nothing else.
const SCOPES: &str = "org:read project:read event:read";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Where Sentry is when the user did not say: the one Sentry itself runs.
const SENTRY_IO: &str = "https://sentry.io";
const PATIENCE: Duration = Duration::from_secs(20);
/// How many issues of a project are listed.
const MOST_ISSUES: usize = 25;
/// How many frames of the app's own code go into a message, counted from where it broke.
const MOST_FRAMES: usize = 12;
/// How many of the last things the app did go into a message.
const MOST_CRUMBS: usize = 8;
/// The longest line of code that is quoted. A minified line runs to thousands of signs.
const LONGEST_LINE: usize = 200;

fn project_setting(project_id: &str) -> String {
    format!("project.{project_id}.sentry")
}

/// Whether text can be the name Sentry gives an organization or a project in an address.
fn is_slug(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 100
        && text.chars().all(|sign| sign.is_ascii_alphanumeric() || "-_.".contains(sign))
}

/// The organization out of what was typed for it: its name, or an address of Sentry that has it,
/// as `https://acme.sentry.io/issues/` and `https://sentry.io/organizations/acme/` do. An address
/// of a Sentry of the user's own says where that Sentry is as well.
fn org_of(typed: &str) -> Option<(String, Option<String>)> {
    let typed = typed.trim();
    let Some((scheme, rest)) = typed.split_once("://") else {
        return is_slug(typed).then(|| (typed.to_string(), None));
    };
    let (host, path) = rest.split_once('/').unwrap_or((rest, ""));
    let ours = host == "sentry.io" || host.ends_with(".sentry.io");
    let mut pieces = path.split(['/', '?', '#']).skip_while(|piece| *piece != "organizations").skip(1);
    if let Some(named) = pieces.next().filter(|named| is_slug(named)) {
        return Some((named.to_string(), (!ours).then(|| format!("{scheme}://{host}"))));
    }
    // Sentry's own puts the organization at the head of the address; `de` and `us` are where it keeps the data.
    let first = host.strip_suffix(".sentry.io")?;
    (is_slug(first) && !first.contains('.') && !["www", "de", "us", "docs"].contains(&first))
        .then(|| (first.to_string(), None))
}

/// A sign-in through the browser that waits for the user to approve it in Sentry.
pub struct SignIn {
    /// Which sign-in this is: one that was cancelled or begun anew is no longer waited for.
    number: u64,
    /// The short code Sentry shows the user, so they can tell that it is this editor asking.
    code: String,
    /// The page of Sentry where it is approved.
    open: String,
    /// When the code runs out, in milliseconds since 1970.
    until: u64,
}

/// What of Sentry is under way in this core.
#[derive(Default)]
pub struct UnderWay {
    /// The sign-in through the browser that waits for the user to approve it there.
    signin: std::sync::Mutex<Option<SignIn>>,
    /// The token that ran out last and the one that took its place. Held while a new one is
    /// asked for: what gets the next token is used up by it, so a second asker takes what the first got.
    renewed: std::sync::Mutex<Option<(String, String)>>,
}

/// What the wait for an approval needs to ask Sentry with.
pub struct Waiting {
    number: u64,
    base: String,
    client: String,
    device: String,
    every: Duration,
}

/// The address of a Sentry, tidied: https, or http on this computer for one of the user's own.
fn tidy_url(text: &str) -> Result<String> {
    let url = text.trim().trim_end_matches('/');
    if url.is_empty() {
        return Ok(SENTRY_IO.to_string());
    }
    let local = ["http://127.0.0.1", "http://localhost"].iter().any(|start| url.starts_with(start));
    let rest = url.strip_prefix("https://").unwrap_or_default();
    if !(local || !rest.is_empty() && !rest.starts_with('/')) || url.contains(char::is_whitespace) {
        bail!("Give the address of your Sentry, beginning with https://, or leave it empty for sentry.io");
    }
    Ok(url.to_string())
}

fn text(item: &Value, name: &str) -> String {
    item.get(name).and_then(Value::as_str).unwrap_or_default().to_string()
}

/// A number Sentry may write as a number or as text.
fn count(item: &Value, name: &str) -> u64 {
    let value = item.get(name);
    value
        .and_then(Value::as_u64)
        .or_else(|| value.and_then(Value::as_str).and_then(|text| text.parse().ok()))
        .unwrap_or(0)
}

/// "2026-11-13" out of a time as Sentry writes it.
fn day(time: &str) -> &str {
    time.get(..10).unwrap_or(time)
}

/// One line of code, short enough to quote.
fn line_of(code: &str) -> String {
    let code = code.trim_end();
    match code.char_indices().nth(LONGEST_LINE) {
        Some((cut, _)) => format!("{}…", &code[..cut]),
        None => code.to_string(),
    }
}

/// An issue as the list shows it.
pub fn listed(issue: &Value) -> Option<Value> {
    let id = text(issue, "id");
    if id.is_empty() || !id.chars().all(|digit| digit.is_ascii_digit()) {
        return None;
    }
    let url = text(issue, "permalink");
    Some(json!({
        "id": id,
        "key": text(issue, "shortId"),
        "title": text(issue, "title"),
        "culprit": text(issue, "culprit"),
        "level": text(issue, "level"),
        "count": count(issue, "count"),
        "users": count(issue, "userCount"),
        "firstSeen": crate::hosts::parse_time(&text(issue, "firstSeen")),
        "lastSeen": crate::hosts::parse_time(&text(issue, "lastSeen")),
        // Only an address of the web goes behind a link.
        "url": if url.starts_with("https://") || url.starts_with("http://") { url } else { String::new() },
    }))
}

/// The frames of one exception as lines of a message: where it broke first, the app's own code with
/// the lines around each place, and a count of what was the libraries'.
fn frames_of(exception: &Value) -> Vec<String> {
    let frames = exception.pointer("/stacktrace/frames").and_then(Value::as_array).cloned().unwrap_or_default();
    // Sentry lists the oldest call first; a person reads from where it broke.
    let newest_first: Vec<&Value> = frames.iter().rev().collect();
    let own = |frame: &&Value| frame.get("inApp").and_then(Value::as_bool) == Some(true);
    // An event without a single frame of the app's own (a minified bundle with no source map) shows what there is.
    let any_own = newest_first.iter().any(own);
    let shown: Vec<&Value> =
        newest_first.iter().filter(|frame| !any_own || own(frame)).take(MOST_FRAMES).copied().collect();
    let mut lines = Vec::new();
    for frame in &shown {
        let file = [text(frame, "filename"), text(frame, "module"), text(frame, "absPath")]
            .into_iter()
            .find(|name| !name.is_empty())
            .unwrap_or_else(|| "(unknown file)".into());
        let line = frame.get("lineNo").and_then(Value::as_u64);
        let place = match (line, frame.get("colNo").and_then(Value::as_u64)) {
            (Some(line), Some(column)) => format!("{file}:{line}:{column}"),
            (Some(line), None) => format!("{file}:{line}"),
            _ => file,
        };
        let function = text(frame, "function");
        lines.push(if function.is_empty() { format!("  at {place}") } else { format!("  at {function} ({place})") });
        // The lines around the place, with the one it broke on marked.
        for pair in frame.get("context").and_then(Value::as_array).into_iter().flatten() {
            let (Some(number), Some(code)) = (pair.get(0).and_then(Value::as_u64), pair.get(1).and_then(Value::as_str))
            else {
                continue;
            };
            // Two lines either side are enough to find the place; the file itself is in the repository.
            if line.is_some_and(|line| number.abs_diff(line) <= 2) {
                let mark = if Some(number) == line { ">" } else { " " };
                // An empty line is told by its number alone, with nothing hanging after the bar.
                lines.push(format!("      {mark} {number:>5} | {}", line_of(code)).trim_end().to_string());
            }
        }
    }
    let left_out = frames.len() - shown.len();
    if left_out > 0 {
        let whose = if any_own { " of libraries and of the app" } else { "" };
        lines.push(format!("  ({left_out} more {}{whose} left out)", if left_out == 1 { "frame" } else { "frames" }));
    }
    lines
}

/// What an agent is told about an issue: Sentry's numbers, then the newest event.
pub fn first_message(issue: &Value, event: Option<&Value>) -> String {
    let title = text(issue, "title");
    let key = text(issue, "shortId");
    let mut out = format!("{title}\n\n");
    let (times, users) = (count(issue, "count"), count(issue, "userCount"));
    out.push_str(&format!(
        "This is Sentry issue {key} ({}). It happened {} {}{}, first on {} and last on {}.",
        text(issue, "permalink"),
        times,
        if times == 1 { "time" } else { "times" },
        match users {
            0 => String::new(),
            1 => " to one user".into(),
            users => format!(" to {users} users"),
        },
        day(&text(issue, "firstSeen")),
        day(&text(issue, "lastSeen")),
    ));
    let culprit = text(issue, "culprit");
    if !culprit.is_empty() {
        out.push_str(&format!(" Sentry names {culprit} as where it comes from."));
    }
    out.push('\n');

    let Some(event) = event else {
        out.push_str("\nSentry gave no event for it, so there is no stack trace here. Open the issue to read one.\n");
        out.push_str(CLOSING);
        return out;
    };
    let tag = |name: &str| {
        let tags = event.get("tags").and_then(Value::as_array).cloned().unwrap_or_default();
        tags.iter().find(|tag| tag["key"] == name).map(|tag| text(tag, "value")).filter(|value| !value.is_empty())
    };
    let known: Vec<String> = [
        ("release", "Release"),
        ("environment", "Environment"),
        ("browser", "Browser"),
        ("os", "System"),
        ("transaction", "Transaction"),
    ]
    .into_iter()
    .filter_map(|(name, word)| tag(name).map(|value| format!("{word}: {value}")))
    .collect();
    if !known.is_empty() {
        out.push_str(&format!("{}.\n", known.join(". ")));
    }
    let entries = event.get("entries").and_then(Value::as_array).cloned().unwrap_or_default();
    let entry = |kind: &str| entries.iter().find(|entry| entry["type"] == kind).map(|entry| entry["data"].clone());
    if let Some(request) = entry("request") {
        let (method, url) = (text(&request, "method"), text(&request, "url"));
        if !url.is_empty() {
            out.push_str(&format!("Request: {} {url}\n", if method.is_empty() { "GET".into() } else { method }));
        }
    }

    out.push_str("\nThe newest event:\n\n");
    let exceptions =
        entry("exception").and_then(|data| data.get("values").and_then(Value::as_array).cloned()).unwrap_or_default();
    if exceptions.is_empty() {
        let message = [text(event, "message"), text(event, "title")].into_iter().find(|said| !said.is_empty());
        out.push_str(&format!(
            "{}\n(The event carries no exception, so there is no stack trace.)\n",
            message.unwrap_or_default()
        ));
    }
    // A chain of exceptions is listed with the cause first; the one that was thrown last is what the user saw.
    for (index, exception) in exceptions.iter().rev().enumerate() {
        if index > 0 {
            out.push_str("\nCaused by:\n");
        }
        out.push_str(&format!("{}: {}\n", text(exception, "type"), text(exception, "value")));
        for line in frames_of(exception) {
            out.push_str(&line);
            out.push('\n');
        }
    }

    let crumbs =
        entry("breadcrumbs").and_then(|data| data.get("values").and_then(Value::as_array).cloned()).unwrap_or_default();
    let told: Vec<String> = crumbs
        .iter()
        .rev()
        .take(MOST_CRUMBS)
        .rev()
        .filter_map(|crumb| {
            let said = match (text(crumb, "message"), crumb.get("data")) {
                (message, _) if !message.is_empty() => message,
                // A request the app made says itself in its data: the method, the address, how it ended.
                (_, Some(data)) if data.is_object() => {
                    let piece =
                        |name: &str| data.get(name).map(|value| value.to_string().trim_matches('"').to_string());
                    [piece("method"), piece("url"), piece("status_code")]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" ")
                }
                _ => String::new(),
            };
            (!said.trim().is_empty()).then(|| format!("  {}: {}", text(crumb, "category"), line_of(&said)))
        })
        .collect();
    if !told.is_empty() {
        out.push_str("\nThe last things the app did before it, oldest first:\n");
        out.push_str(&told.join("\n"));
        out.push('\n');
    }
    out.push_str(CLOSING);
    out
}

const CLOSING: &str = "\nFind the cause in this repository and fix it. Say what the cause was, and what you could not tell from the code alone.";

impl Manager {
    fn sentry_place(&self) -> Option<(String, String, String)> {
        let kept = |key: &str| self.store().setting(key).ok().flatten().filter(|value| !value.is_empty());
        Some((kept(URL).unwrap_or_else(|| SENTRY_IO.into()), kept(ORG)?, kept(TOKEN)?))
    }

    /// Asks Sentry one thing and gives the JSON it answered. What it refuses is said in words.
    fn sentry_get(&self, base: &str, token: &str, path: &str) -> Result<Value> {
        let ask = |token: &str| {
            ureq::get(&format!("{base}/api/0/{path}"))
                .header("Authorization", &format!("Bearer {token}"))
                .config()
                .timeout_global(Some(PATIENCE))
                .http_status_as_error(false)
                .build()
                .call()
                .map_err(|error| anyhow!("Sentry could not be reached: {error}"))
        };
        let mut response = ask(token)?;
        // A token of a sign-in runs out after a month; what came with it gets the next one.
        if response.status().as_u16() == 401
            && let Some(renewed) = self.sentry_renewed(base, token)?
        {
            response = ask(&renewed)?;
        }
        match response.status().as_u16() {
            200..=299 => response.body_mut().read_json().map_err(|_| anyhow!("Sentry's answer could not be read")),
            401 => bail!("Sentry did not accept the token. Make a new one under User settings, Personal Tokens."),
            403 => bail!("The token may not read that. It needs event:read, project:read and org:read."),
            404 => bail!("Sentry knows nothing by that name. Check the organization and the project."),
            other => bail!("Sentry answered with an error ({other})"),
        }
    }

    /// Posts a form to the part of Sentry that signs in, and gives how it answered: what it refuses
    /// there is an answer too, with its reason in `error`.
    fn sentry_post(&self, base: &str, path: &str, form: &[(&str, &str)]) -> Result<(u16, Value)> {
        let mut response = ureq::post(&format!("{base}/oauth/{path}"))
            .config()
            .timeout_global(Some(PATIENCE))
            .http_status_as_error(false)
            .build()
            .send_form(form.iter().copied())
            .map_err(|error| anyhow!("Sentry could not be reached: {error}"))?;
        let status = response.status().as_u16();
        Ok((status, response.body_mut().read_json().unwrap_or(Value::Null)))
    }

    /// The name the editor is registered under at the Sentry at `base`, when it is registered there.
    /// For a Sentry of the user's own it is kept in the settings (`sentry.client`) or told to the
    /// core as `AE_SENTRY_CLIENT`; for sentry.io it is the editor's own.
    fn sentry_client(&self, base: &str) -> Option<String> {
        let kept = self.store().setting(CLIENT).ok().flatten();
        let told = std::env::var("AE_SENTRY_CLIENT").ok();
        let own = (base == SENTRY_IO).then(|| CLIENT_AT_SENTRY_IO.to_string());
        kept.or(told).or(own).filter(|name| !name.is_empty())
    }

    /// The token that took the place of `token`, when that one was of a sign-in and ran out.
    /// `None` when there is nothing to get a new one with.
    fn sentry_renewed(&self, base: &str, token: &str) -> Result<Option<String>> {
        let mut last = self.sentry.renewed.lock().unwrap();
        if let Some((old, new)) = last.as_ref()
            && old == token
        {
            return Ok(Some(new.clone()));
        }
        let kept = |key: &str| self.store().setting(key).ok().flatten().filter(|value| !value.is_empty());
        let (Some(refresh), Some(client)) = (kept(REFRESH), self.sentry_client(base)) else { return Ok(None) };
        if kept(TOKEN).as_deref() != Some(token) {
            return Ok(None);
        }
        let form =
            [("grant_type", "refresh_token"), ("client_id", client.as_str()), ("refresh_token", refresh.as_str())];
        let (status, answer) = self.sentry_post(base, "token/", &form)?;
        let new = text(&answer, "access_token");
        if status != 200 || new.is_empty() {
            bail!("Sentry no longer takes the sign-in. Sign in again.");
        }
        self.store().set_setting(TOKEN, Some(&new))?;
        if let Some(next) = Some(text(&answer, "refresh_token")).filter(|next| !next.is_empty()) {
            self.store().set_setting(REFRESH, Some(&next))?;
        }
        *last = Some((token.to_string(), new.clone()));
        Ok(Some(new))
    }

    /// The organizations a token sees, for finding the one it is for: `[{ slug, name }]`.
    fn sentry_orgs(&self, base: &str, token: &str) -> Result<Vec<Value>> {
        let found = self.sentry_get(base, token, "organizations/")?;
        Ok(found
            .as_array()
            .into_iter()
            .flatten()
            .filter(|one| is_slug(&text(one, "slug")))
            .map(|one| json!({ "slug": text(one, "slug"), "name": text(one, "name") }))
            .collect())
    }

    /// Begins a sign-in through the browser: Sentry gives a code for the user and a page to approve
    /// it on. What comes back is what the wait for the approval asks with.
    pub fn sentry_signin(&self, url: &str) -> Result<Waiting> {
        let base = tidy_url(url)?;
        let Some(client) = self.sentry_client(&base) else {
            bail!("Signing in through the browser is not set up for this Sentry. Connect it with a token.");
        };
        let (status, answer) = self.sentry_post(&base, "device/code/", &[("client_id", &client), ("scope", SCOPES)])?;
        let (device, code) = (text(&answer, "device_code"), text(&answer, "user_code"));
        let plain =
            |code: &str| code.len() <= 20 && code.chars().all(|sign| sign.is_ascii_alphanumeric() || sign == '-');
        if status != 200 || device.is_empty() || code.is_empty() || !plain(&code) {
            let why = Some(text(&answer, "error")).filter(|why| !why.is_empty() && plain(&why.replace('_', "-")));
            bail!("Sentry did not begin the sign-in ({}). Connect it with a token.", why.unwrap_or(status.to_string()));
        }
        // Only a page of that same Sentry is opened, whatever the answer names.
        let page = format!("{base}/oauth/device/");
        let open = Some(text(&answer, "verification_uri_complete"))
            .filter(|open| open.starts_with(&page))
            .unwrap_or_else(|| format!("{page}?user_code={code}"));
        let number = crate::tasks::now_ms();
        let lasts = answer.get("expires_in").and_then(Value::as_u64).unwrap_or(600).clamp(30, 3600);
        let every = answer.get("interval").and_then(Value::as_u64).unwrap_or(5).clamp(1, 60);
        *self.sentry.signin.lock().unwrap() = Some(SignIn { number, code, open, until: number + lasts * 1000 });
        self.broadcast("integrations.changed", json!({}));
        Ok(Waiting { number, base, client, device, every: Duration::from_secs(every) })
    }

    /// Waits for the user to approve the sign-in in Sentry, asking as often as Sentry allows, and
    /// keeps what it gives. A sign-in that was cancelled or begun anew meanwhile is let go.
    pub async fn sentry_await(self: Arc<Self>, mut waiting: Waiting) {
        let ended: Result<()> = loop {
            tokio::time::sleep(waiting.every).await;
            let until = match self.sentry.signin.lock().unwrap().as_ref() {
                Some(waited) if waited.number == waiting.number => waited.until,
                _ => return,
            };
            if crate::tasks::now_ms() > until {
                break Err(anyhow!("The code ran out before it was approved in Sentry. Sign in again."));
            }
            let (asking, base, client, device) =
                (self.clone(), waiting.base.clone(), waiting.client.clone(), waiting.device.clone());
            let asked = tokio::task::spawn_blocking(move || -> Result<Option<String>> {
                let form =
                    [("client_id", client.as_str()), ("device_code", device.as_str()), ("grant_type", DEVICE_GRANT)];
                let (status, answer) = asking.sentry_post(&base, "token/", &form)?;
                let token = text(&answer, "access_token");
                if status == 200 && !token.is_empty() {
                    asking.sentry_signed_in(waiting.number, &base, &token, &text(&answer, "refresh_token"))?;
                    return Ok(None);
                }
                Ok(Some(text(&answer, "error")))
            })
            .await;
            match asked {
                Ok(Ok(None)) => break Ok(()),
                Ok(Ok(Some(why))) => match why.as_str() {
                    "authorization_pending" => {}
                    "slow_down" => waiting.every += Duration::from_secs(5),
                    "access_denied" => break Err(anyhow!("The sign-in was refused in Sentry.")),
                    "expired_token" => {
                        break Err(anyhow!("The code ran out before it was approved in Sentry. Sign in again."));
                    }
                    _ => break Err(anyhow!("Sentry ended the sign-in. Sign in again, or connect it with a token.")),
                },
                // What it gave could not be kept or used: that is said.
                Ok(Err(error)) if !error.to_string().starts_with("Sentry could not be reached") => break Err(error),
                // Not reached this once: the next asking may.
                _ => {}
            }
        };
        {
            let mut waited = self.sentry.signin.lock().unwrap();
            if waited.as_ref().is_some_and(|waited| waited.number == waiting.number) {
                *waited = None;
            }
        }
        if let Err(problem) = ended {
            self.broadcast("sentry.signin", json!({ "problem": problem.to_string() }));
        }
        self.broadcast("integrations.changed", json!({}));
    }

    /// Keeps what an approved sign-in gave. Its token is for the one organization the user picked in Sentry.
    fn sentry_signed_in(&self, number: u64, base: &str, token: &str, refresh: &str) -> Result<()> {
        let orgs = self.sentry_orgs(base, token)?;
        let Some(org) = orgs.first().and_then(|org| org["slug"].as_str()) else {
            bail!("Sentry signed in, but gave no organization to read. Sign in again and pick one.");
        };
        // Kept and no longer waited for in one step: whoever asks what is connected sees it waited
        // for or connected, never the half of it. Cancelled while Sentry was asked: nothing is kept.
        let mut waited = self.sentry.signin.lock().unwrap();
        if !waited.as_ref().is_some_and(|waited| waited.number == number) {
            return Ok(());
        }
        self.store().set_setting(URL, (base != SENTRY_IO).then_some(base))?;
        self.store().set_setting(REFRESH, (!refresh.is_empty()).then_some(refresh))?;
        self.store().set_setting(ORG, Some(org))?;
        self.store().set_setting(TOKEN, Some(token))?;
        *waited = None;
        Ok(())
    }

    /// Stops waiting for a sign-in the user gave up on.
    pub fn sentry_signin_cancel(&self) {
        *self.sentry.signin.lock().unwrap() = None;
        self.broadcast("integrations.changed", json!({}));
    }

    /// What is connected: no token is ever said back, only that there is one.
    pub fn sentry_status(&self) -> Value {
        let kept = |key: &str| self.store().setting(key).ok().flatten().unwrap_or_default();
        let waited = self.sentry.signin.lock().unwrap();
        let pending =
            waited.as_ref().map(|waited| json!({ "code": waited.code, "open": waited.open, "until": waited.until }));
        let mut projects = serde_json::Map::new();
        for project in self.store().projects().unwrap_or_default() {
            if let Some(slug) = self.store().setting(&project_setting(&project.id)).ok().flatten() {
                projects.insert(project.id, json!(slug));
            }
        }
        json!({
            "connected": self.sentry_place().is_some(),
            "url": if kept(URL).is_empty() { SENTRY_IO.to_string() } else { kept(URL) },
            "org": kept(ORG),
            "projects": projects,
            // Whether it was a sign-in through the browser that connected it, and not a pasted token.
            "signedIn": self.sentry_place().is_some() && !kept(REFRESH).is_empty(),
            "canSignIn": self.sentry_client(SENTRY_IO).is_some(),
            "pending": pending
        })
    }

    /// Connects Sentry with a token the user made there: it is tried on the organization before it
    /// is kept. An empty token disconnects. Without an organization the one the token sees is
    /// taken; when it sees several, nothing is kept and they are given back to pick from.
    pub fn sentry_connect(&self, token: &str, org: &str, url: &str) -> Result<Vec<Value>> {
        let token = token.trim();
        if token.is_empty() {
            for key in [TOKEN, REFRESH, ORG, URL] {
                self.store().set_setting(key, None)?;
            }
            *self.sentry.signin.lock().unwrap() = None;
            self.broadcast("integrations.changed", json!({}));
            return Ok(Vec::new());
        }
        let named = match org.trim() {
            "" => None,
            typed => Some(org_of(typed).ok_or_else(|| {
                anyhow!("Give the organization as it stands in Sentry's address: <this>.sentry.io. Or leave it empty: the token finds it.")
            })?),
        };
        if token.contains(char::is_whitespace) || token.len() > 400 {
            bail!("That is not a token of Sentry");
        }
        // An address pasted for the organization says where a Sentry of the user's own is, unless they said so themselves.
        let theirs = named.as_ref().and_then(|(_, base)| base.clone()).unwrap_or_default();
        let url = tidy_url(if url.trim().is_empty() { &theirs } else { url })?;
        let org = match named {
            Some((org, _)) => {
                self.sentry_get(&url, token, &format!("organizations/{org}/"))?;
                org
            }
            None => {
                let mut seen = self.sentry_orgs(&url, token)?;
                match seen.len() {
                    0 => bail!(
                        "The token sees no organization. Give yours as it stands in Sentry's address: <this>.sentry.io"
                    ),
                    1 => text(&seen.remove(0), "slug"),
                    _ => return Ok(seen),
                }
            }
        };
        self.store().set_setting(TOKEN, Some(token))?;
        self.store().set_setting(REFRESH, None)?;
        self.store().set_setting(ORG, Some(&org))?;
        self.store().set_setting(URL, (url != SENTRY_IO).then_some(url.as_str()))?;
        *self.sentry.signin.lock().unwrap() = None;
        self.broadcast("integrations.changed", json!({}));
        Ok(Vec::new())
    }

    /// The projects of the organization, for picking one: `[{ slug, name }]`.
    pub fn sentry_projects(&self) -> Result<Vec<Value>> {
        let (url, org, token) = self.sentry_place().ok_or_else(|| anyhow!("Sentry is not connected yet"))?;
        let found = self.sentry_get(&url, &token, &format!("organizations/{org}/projects/?per_page=100"))?;
        let list = found.as_array().cloned().unwrap_or_default();
        Ok(list
            .iter()
            .map(|one| json!({ "slug": text(one, "slug"), "name": text(one, "name") }))
            .filter(|one| one["slug"] != "")
            .collect())
    }

    /// Joins a project of the editor to a project of Sentry; an empty name parts them.
    pub fn sentry_join(&self, project_id: &str, slug: &str) -> Result<()> {
        self.store().project(project_id)?;
        let slug = slug.trim();
        if !slug.is_empty() && !is_slug(slug) {
            bail!("Give the project as it stands in Sentry's address: letters, digits and dashes");
        }
        self.store().set_setting(&project_setting(project_id), (!slug.is_empty()).then_some(slug))?;
        self.broadcast("integrations.changed", json!({}));
        Ok(())
    }

    /// The unresolved issues of the Sentry project a project is joined to, the most frequent first,
    /// each with the task that works on it.
    pub fn sentry_issues(&self, project_id: &str) -> Result<Value> {
        self.store().project(project_id)?;
        let Some(slug) = self.store().setting(&project_setting(project_id))? else {
            return Ok(json!({ "slug": Value::Null, "issues": [] }));
        };
        let (url, org, token) = self.sentry_place().ok_or_else(|| anyhow!("Sentry is not connected yet"))?;
        let path = format!("projects/{org}/{slug}/issues/?query=is%3Aunresolved&sort=freq&limit={MOST_ISSUES}");
        let found = self.sentry_get(&url, &token, &path)?;
        let tasks = self.store().tasks()?;
        let issues: Vec<Value> = found
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(listed)
            .map(|mut issue| {
                let mine = tasks.iter().find(|task| {
                    task.project_id == project_id
                        && task.issue.as_ref().is_some_and(|known| {
                            known.source == "sentry" && known.id == issue["id"].as_str().unwrap_or_default()
                        })
                });
                issue["taskId"] = json!(mine.map(|task| task.id.clone()));
                issue
            })
            .collect();
        Ok(json!({ "slug": slug, "issues": issues }))
    }

    /// Starts a task for an issue of Sentry. Its first message is the issue with its newest event.
    pub async fn sentry_start(
        self: &Arc<Self>,
        project_id: &str,
        issue_id: &str,
        agent_id: &str,
        choices: &[(String, String)],
    ) -> Result<TaskInfo> {
        if issue_id.is_empty() || !issue_id.chars().all(|digit| digit.is_ascii_digit()) {
            bail!("That is not the number of an issue of Sentry");
        }
        let already = self.store().tasks()?.into_iter().any(|task| {
            task.project_id == project_id
                && task.issue.as_ref().is_some_and(|issue| issue.source == "sentry" && issue.id == issue_id)
        });
        if already {
            bail!("A task for that issue of Sentry is already open");
        }
        let (manager, id) = (self.clone(), issue_id.to_string());
        let (issue, event) = tokio::task::spawn_blocking(move || -> Result<(Value, Option<Value>)> {
            let (url, org, token) = manager.sentry_place().ok_or_else(|| anyhow!("Sentry is not connected yet"))?;
            let issue = manager.sentry_get(&url, &token, &format!("organizations/{org}/issues/{id}/"))?;
            // An issue without an event that can still be read is told without one.
            let event =
                manager.sentry_get(&url, &token, &format!("organizations/{org}/issues/{id}/events/latest/")).ok();
            Ok((issue, event))
        })
        .await??;
        let attached = TaskIssue {
            key: text(&issue, "shortId"),
            id: issue_id.to_string(),
            url: text(&issue, "permalink"),
            title: text(&issue, "title"),
            source: "sentry".into(),
        };
        self.create_with(project_id, agent_id, &first_message(&issue, event.as_ref()), Some(attached), choices).await
    }
}

/// The commands of the interface that are about Sentry.
///
/// - `sentry.status` gives `{ connected, url, org, projects: { <projectId>: slug }, signedIn,
///   canSignIn, pending }`. `canSignIn` says whether a sign-in through the browser can be offered;
///   `pending` is `{ code, open, until }` while one waits to be approved in Sentry, else `null`.
/// - `sentry.connect { token, org?, url? }` tries the token and keeps it; an empty token disconnects.
///   `org` may be an address of Sentry that has the organization in it. Without it the organization
///   the token sees is taken; when it sees several, nothing is kept and the status comes with
///   `orgs: [{ slug, name }]` to pick from.
/// - `sentry.signin { url? }` begins a sign-in through the browser and gives the status, with the
///   code and the page to open in `pending`. When it is approved or given up `integrations.changed`
///   is said; what went wrong is said as `sentry.signin { problem }`.
/// - `sentry.signin.cancel` stops waiting for it.
/// - `sentry.projects` gives `{ projects: [{ slug, name }] }` of the organization.
/// - `sentry.join { projectId, slug }` joins a project to one of Sentry's; an empty slug parts them.
/// - `sentry.issues { projectId }` gives `{ slug, issues: [{ id, key, title, culprit, level, count,
///   users, firstSeen, lastSeen, url, taskId }] }`.
/// - `sentry.start { projectId, issueId, agentId, options? }` starts the task and gives it. `options`
///   is what was chosen for the task ahead of its agent, as for `tasks.create`.
/// - `sentry.times { projectId | taskId, method, path, template? }` gives how long an endpoint takes where
///   the app is deployed (see `times`): `{ slug, period, name, environments: [{ environment, p50,
///   p95, count }] }`, with `slug: null` for a project joined to none of Sentry's and `name: null`
///   when Sentry has no transaction of that path.
pub async fn command(manager: &Arc<Manager>, method: &str, params: &Value) -> Result<Value> {
    let word = |name: &str| params.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
    let needed = |name: &str| {
        params.get(name).and_then(Value::as_str).map(str::to_string).ok_or_else(|| anyhow!("Missing parameter: {name}"))
    };
    let asking = manager.clone();
    match method {
        "sentry.status" => {}
        "sentry.connect" => {
            let (token, org, url) = (word("token"), word("org"), word("url"));
            let orgs = tokio::task::spawn_blocking(move || asking.sentry_connect(&token, &org, &url)).await??;
            if !orgs.is_empty() {
                let mut status = manager.sentry_status();
                status["orgs"] = json!(orgs);
                return Ok(status);
            }
        }
        "sentry.signin" => {
            let url = word("url");
            let waiting = tokio::task::spawn_blocking(move || asking.sentry_signin(&url)).await??;
            tokio::spawn(manager.clone().sentry_await(waiting));
        }
        "sentry.signin.cancel" => manager.sentry_signin_cancel(),
        "sentry.projects" => {
            let projects = tokio::task::spawn_blocking(move || asking.sentry_projects()).await??;
            return Ok(json!({ "projects": projects }));
        }
        "sentry.join" => manager.sentry_join(&needed("projectId")?, &word("slug"))?,
        "sentry.issues" => {
            let project = needed("projectId")?;
            return tokio::task::spawn_blocking(move || asking.sentry_issues(&project)).await?;
        }
        "sentry.times" => {
            // Asked from a task's view of its service: the project is the task's.
            let project = match word("taskId").as_str() {
                "" => needed("projectId")?,
                task => manager.store().task(task)?.project_id,
            };
            let (method, path, template) = (needed("method")?, needed("path")?, word("template"));
            return tokio::task::spawn_blocking(move || asking.sentry_times(&project, &method, &[&path, &template]))
                .await?;
        }
        "sentry.start" => {
            let choices = crate::server::choices_of(params);
            let task =
                manager.sentry_start(&needed("projectId")?, &needed("issueId")?, &needed("agentId")?, &choices).await?;
            return Ok(json!(task));
        }
        other => bail!("Unknown method: {other}"),
    }
    Ok(manager.sentry_status())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_organization_is_read_out_of_its_name_or_out_of_an_address_of_sentry() {
        let named = |name: &str, base: Option<&str>| Some((name.to_string(), base.map(str::to_string)));
        assert_eq!(org_of(" acme "), named("acme", None));
        // As Sentry's own writes it today, and as it did before.
        assert_eq!(org_of("https://acme.sentry.io"), named("acme", None));
        assert_eq!(org_of("https://acme.sentry.io/issues/?project=1"), named("acme", None));
        assert_eq!(org_of("https://sentry.io/organizations/acme/issues/"), named("acme", None));
        assert_eq!(org_of("https://de.sentry.io/organizations/acme/"), named("acme", None));
        // A Sentry of the user's own: where it is comes with the name.
        assert_eq!(
            org_of("https://sentry.example.com/organizations/acme/projects/"),
            named("acme", Some("https://sentry.example.com"))
        );
        // No organization in it: Sentry's own pages, where it keeps the data, somebody's host, no name at all.
        for none in
            ["https://sentry.io/", "https://sentry.io/settings/", "https://de.sentry.io/", "https://a.b.sentry.io/"]
        {
            assert_eq!(org_of(none), None, "{none}");
        }
        for none in ["https://sentry.example.com/", "a/b", "two words", ""] {
            assert_eq!(org_of(none), None, "{none}");
        }
    }

    fn issue() -> Value {
        json!({
            "id": "4001", "shortId": "SHOP-1A", "title": "TypeError: Cannot read properties of undefined (reading 'id')",
            "culprit": "submit(src/checkout/submit)", "level": "error", "count": "1204", "userCount": 87,
            "firstSeen": "2026-11-01T08:00:00Z", "lastSeen": "2026-11-13T17:40:12.5Z",
            "permalink": "https://acme.sentry.io/issues/4001/"
        })
    }

    #[test]
    fn an_issue_is_listed_with_its_numbers_whether_sentry_writes_them_as_text_or_not() {
        let one = listed(&issue()).unwrap();
        assert_eq!(
            (one["key"].as_str(), one["count"].as_u64(), one["users"].as_u64()),
            (Some("SHOP-1A"), Some(1204), Some(87))
        );
        assert_eq!(one["lastSeen"], 1_794_591_612_000_u64);
        assert_eq!(one["url"], "https://acme.sentry.io/issues/4001/");
        // What is no number is no issue, and what is no address of the web is no link.
        assert!(listed(&json!({ "id": "../x", "title": "t" })).is_none());
        assert_eq!(listed(&json!({ "id": "5", "permalink": "javascript:alert(1)" })).unwrap()["url"], "");
    }

    #[test]
    fn the_first_message_tells_the_numbers_then_the_event_from_where_it_broke() {
        let event = json!({
            "tags": [{ "key": "release", "value": "1.4.2" }, { "key": "environment", "value": "production" }, { "key": "handled", "value": "no" }],
            "entries": [
                { "type": "exception", "data": { "values": [
                    { "type": "NetworkError", "value": "fetch failed", "stacktrace": { "frames": [
                        { "filename": "node_modules/undici/index.js", "function": "fetch", "lineNo": 9, "inApp": false }
                    ] } },
                    { "type": "TypeError", "value": "Cannot read properties of undefined (reading 'id')", "stacktrace": { "frames": [
                        { "filename": "node_modules/express/lib/router.js", "function": "handle", "lineNo": 280, "colNo": 7, "inApp": false },
                        { "filename": "src/routes/checkout.ts", "function": "handler", "lineNo": 12, "inApp": true },
                        { "filename": "src/checkout/submit.ts", "function": "submit", "lineNo": 42, "colNo": 17, "inApp": true,
                          "context": [[39, "export async function submit() {"], [40, "  const cart = await load();"], [41, ""],
                                      [42, "  return cart.user.id;"], [43, "}"], [44, ""], [45, "// far below"]] }
                    ] } }
                ] } },
                { "type": "breadcrumbs", "data": { "values": [
                    { "category": "console", "message": "cart loaded" },
                    { "category": "xhr", "message": null, "data": { "method": "POST", "url": "/api/checkout", "status_code": 500 } },
                    { "category": "ui.click", "message": "" }
                ] } },
                { "type": "request", "data": { "method": "POST", "url": "https://shop.example.com/checkout" } }
            ]
        });
        let message = first_message(&issue(), Some(&event));
        let expected = "TypeError: Cannot read properties of undefined (reading 'id')

This is Sentry issue SHOP-1A (https://acme.sentry.io/issues/4001/). It happened 1204 times to 87 users, first on 2026-11-01 and last on 2026-11-13. Sentry names submit(src/checkout/submit) as where it comes from.
Release: 1.4.2. Environment: production.
Request: POST https://shop.example.com/checkout

The newest event:

TypeError: Cannot read properties of undefined (reading 'id')
  at submit (src/checkout/submit.ts:42:17)
           40 |   const cart = await load();
           41 |
      >    42 |   return cart.user.id;
           43 | }
           44 |
  at handler (src/routes/checkout.ts:12)
  (1 more frame of libraries and of the app left out)

Caused by:
NetworkError: fetch failed
  at fetch (node_modules/undici/index.js:9)

The last things the app did before it, oldest first:
  console: cart loaded
  xhr: POST /api/checkout 500

Find the cause in this repository and fix it. Say what the cause was, and what you could not tell from the code alone.";
        assert_eq!(message, expected);
    }

    #[test]
    fn an_issue_without_an_event_or_without_an_exception_says_so() {
        let alone = first_message(&issue(), None);
        assert!(alone.contains("Sentry gave no event for it, so there is no stack trace here."), "{alone}");
        assert!(alone.ends_with("what you could not tell from the code alone."));
        let said = first_message(
            &json!({ "title": "Slow page", "shortId": "SHOP-2", "count": 1 }),
            Some(&json!({ "message": "LCP was 9 s", "entries": [] })),
        );
        assert!(said.contains("It happened 1 time, first on"), "{said}");
        assert!(said.contains("LCP was 9 s\n(The event carries no exception, so there is no stack trace.)"), "{said}");
        // A minified line is cut, not quoted whole.
        let long = json!({ "entries": [{ "type": "exception", "data": { "values": [{ "type": "E", "value": "v", "stacktrace": { "frames": [
            { "filename": "app.min.js", "lineNo": 1, "inApp": true, "context": [[1, "x".repeat(5000)]] }
        ] } }] } }] });
        let cut = first_message(&issue(), Some(&long));
        assert!(cut.lines().all(|line| line.chars().count() < 400), "a line of code is cut");
    }

    #[test]
    fn a_name_and_an_address_are_told_from_what_is_none() {
        assert!(is_slug("acme-inc") && is_slug("shop_web.v2") && !is_slug("") && !is_slug("a/b") && !is_slug("a b"));
        assert_eq!(tidy_url("").unwrap(), "https://sentry.io");
        assert_eq!(tidy_url(" https://sentry.example.com/ ").unwrap(), "https://sentry.example.com");
        assert_eq!(tidy_url("http://127.0.0.1:9000").unwrap(), "http://127.0.0.1:9000");
        for wrong in ["sentry.example.com", "http://sentry.example.com", "https://", "https://a b"] {
            assert!(tidy_url(wrong).is_err(), "{wrong}");
        }
    }
}
