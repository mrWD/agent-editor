//! Whether a search robot can read the pages a task serves.
//!
//! A task that works on a site changes how robots see it, and nobody looks:
//! a title goes missing, a page that used to arrive whole now builds itself in
//! the browser. This is the part of the Preview that looks. It works on the
//! task's own service on this computer, never on the published site, and it
//! asks no model: everything is read off the HTML of a page and off the answers
//! of the addresses the page names.
//!
//! One page is taken two ways (`page::Facts` is the reading of either):
//!
//! - **as the server sends it**: the core asks the task's service for the page
//!   itself, runs none of its scripts, and keeps the status, the redirects and
//!   the headers beside the HTML (`fetch`);
//! - **as it stands**: the document after its scripts ran, which the page
//!   script of the Preview writes out of the frame the user has open and the
//!   interface hands over (`Shown`).
//!
//! From those come the findings of the page as it stands, each an error or a
//! warning by one table (`findings`), each with the file and line it was
//! written in when that is known (`source`), or else where the text it is about
//! stands in the task's files (`lookup`); and what a robot that runs no
//! scripts does not get of the page (`without`). With a base running on this
//! computer, the same page of the base is read the same way, and every finding
//! is marked as new with the task or as it was before; what the task fixed is
//! listed too.
//!
//! The whole site is looked at too, in Checks: a walk through it from its
//! first page and from its sitemap (`crawl`), with what is wrong for a search
//! robot said by `indexing`. Both go by the site's robots.txt (`robots`) and
//! its sitemap (`sitemap`), read by their standards.
//!
//! And what an AI search makes of the site (`aisearch`): which crawlers of AI
//! companies are let in and what the server answers them, the site's llms.txt
//! (`llms`), and how quotable a page is, rule by rule (`quotable`).
//!
//! Any of this can be written down as a line of "Done when" that a machine
//! checks (`sitelines`). A check that runs by itself has nobody to show it a
//! page, so it gathers what it needs here: `known` says where the site of a
//! task is served, and `rendered` loads a page in a browser without a window
//! to see it as it stands.

pub mod aisearch;
pub mod crawl;
pub mod dom;
pub mod fetch;
pub mod findings;
pub mod indexing;
pub mod llms;
pub mod lookup;
pub mod page;
pub mod passages;
pub mod quotable;
pub mod robots;
pub mod sitemap;
pub mod source;
pub mod without;

use crate::preview::{Previews, Target};
use crate::server::AppState;
use crate::tasks::Manager;
use anyhow::{Result, anyhow, bail};
use dom::Dom;
use fetch::{Asker, Fetched, Robot, Site};
use findings::{About, Finding, Other, Place};
use page::Facts;
use serde::Deserialize;
use serde_json::{Value, json};
use source::Sources;
use std::collections::HashSet;
use std::path::Path;

/// The longest page the page script may hand over, as text.
const MAX_SHOWN: usize = 4 * 1024 * 1024;
/// How many places of elements come with a page that is handed over.
const MOST_PLACES: usize = 4000;
/// How many pages of a task are remembered, to tell when two of them have the same title.
const MOST_PAGES: usize = 200;

/// A page as it stands after its scripts ran: what the page script wrote out of the frame.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Shown {
    pub html: String,
    /// Where the elements the script marked were written (`data-ae-at` is the place in this list).
    #[serde(default)]
    pub places: Vec<ShownPlace>,
}

/// A place as the page script says it: the same as "Pick an element" reads off an element.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct ShownPlace {
    #[serde(default)]
    pub file: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    #[serde(default)]
    pub nearby: bool,
    /// How the page script finds the element again, in its frame and in the others, made as "Pick
    /// an element" makes one. Given for the elements of the body a finding may be about and that
    /// can be pointed at on the page: pictures, headings, things described in microdata.
    #[serde(default)]
    pub selector: Option<String>,
}

/// A selector longer than this is not passed on: no page needs one so long to find an element.
const MOST_SELECTOR: usize = 1000;

impl Shown {
    /// Reads what the interface handed over. Nothing in it is trusted further than as a page to read.
    fn read(given: &Value) -> Result<Shown> {
        let mut shown: Shown = serde_json::from_value(given.clone())
            .map_err(|_| anyhow!("The page as it stands was not handed over in a shape that can be read."))?;
        if shown.html.len() > MAX_SHOWN {
            bail!("The page is larger than 4 MB as text, which is more than is checked.");
        }
        shown.places.truncate(MOST_PLACES);
        Ok(shown)
    }

    /// The selector the page script gave the element it marked with this number, when it gave one.
    fn selector(&self, mark: usize) -> Option<String> {
        let selector = self.places.get(mark)?.selector.as_deref()?.trim();
        (!selector.is_empty() && selector.len() <= MOST_SELECTOR).then(|| selector.to_string())
    }

    fn places(&self) -> Vec<Place> {
        self.places
            .iter()
            .map(|place| Place {
                file: place.file.chars().take(600).collect(),
                line: place.line.filter(|line| *line > 0),
                column: place.column.filter(|column| *column > 0),
                nearby: place.nearby,
            })
            .collect()
    }
}

/// The base a page is compared with: where it runs, and its page as it stands when the interface
/// could show it.
pub struct Base {
    pub target: Target,
    pub shown: Option<Shown>,
}

/// Everything a check of one page is given.
pub struct Asking<'a> {
    /// Where the task's service runs, and the Preview's relay in front of it.
    pub site: Site,
    /// The page, as the Preview has it: `/pricing?plan=1#top`.
    pub path: &'a str,
    pub robot: Robot,
    /// The page as it stands. Without it the page is judged as the server sends it.
    pub shown: Option<Shown>,
    pub base: Option<Base>,
    /// The folder the task works in: to tell a page that is a file of it.
    pub root: &'a Path,
    /// Whether addresses on other hosts may be asked (see `fetch`).
    pub outside: bool,
    /// The other pages of the task looked at so far.
    pub others: &'a [Other],
}

/// One page, read: as sent, as it stands, or both.
struct Read {
    sent: Option<(Fetched, Dom, Facts)>,
    shown: Option<(Dom, Facts)>,
}

impl Read {
    fn new(fetched: Option<Fetched>, shown: Option<&Shown>) -> Read {
        Read {
            sent: fetched.map(|fetched| {
                // A robot without scripts reads what stands in <noscript>; an answer that is not a
                // page is read as an empty one, which is what a robot makes of it.
                let html =
                    if fetched.kind.contains("html") || fetched.kind.is_empty() { fetched.html.as_str() } else { "" };
                let dom = Dom::parse(html, false);
                let facts = Facts::read(&dom, false);
                (fetched, dom, facts)
            }),
            shown: shown.map(|shown| {
                let dom = Dom::parse(&shown.html, true);
                let facts = Facts::read(&dom, true);
                (dom, facts)
            }),
        }
    }

    /// The reading the findings are made of: the page as it stands, else the page as it was sent.
    fn judged(&self) -> Option<(&Dom, &Facts)> {
        let sent = self.sent.as_ref().map(|(_, dom, facts)| (dom, facts));
        self.shown.as_ref().map(|(dom, facts)| (dom, facts)).or(sent)
    }
}

fn fetched_json(fetched: &Fetched) -> Value {
    json!({
        "robot": fetched.robot.id(),
        "status": fetched.status,
        "landed": fetched.landed,
        "hops": fetched.hops,
        "leaves": fetched.leaves,
        "kind": fetched.kind,
        "robots": fetched.robots().iter().map(|said| said.said.clone()).collect::<Vec<_>>(),
        "isPage": fetched.is_page(),
        "bytes": fetched.html.len(),
        "cut": fetched.cut,
        "html": fetched.html,
    })
}

/// The kinds of finding that are about several pages of the task: the base, read one page at a
/// time, has nothing to set them against.
const BETWEEN_PAGES: [&str; 2] = ["title.same", "description.same"];

/// Checks one page: what is wrong with it for a robot, what a robot without scripts does not get,
/// and what of that the task brought. Asks the task's service and, when there is one, the base;
/// so it is not to be called from where waiting is not allowed.
pub fn check(asking: Asking) -> Result<Value> {
    let site = asking.site.clone();
    let url = site.url_of(asking.path.split('#').next().unwrap_or("/"));
    let fetched = fetch::page(&site.target, asking.path, asking.robot);
    let problem = fetched.as_ref().err().map(|why| why.to_string());
    let read = Read::new(fetched.ok(), asking.shown.as_ref());
    let Some((judged_dom, judged)) = read.judged() else {
        bail!("{}", problem.unwrap_or_else(|| "There is no page to check.".into()));
    };
    let headers = read.sent.as_ref().map(|(fetched, _, _)| fetched.robots()).unwrap_or_default();
    let mut asker = Asker::new(site.clone(), asking.outside);
    let about = About { url: &url, headers: &headers, others: asking.others };
    let mut found = findings::of(judged, &about, &mut asker);
    let mut without = match (&read.sent, &read.shown) {
        (Some((_, _, sent)), Some((_, shown))) => Some(without::compare(sent, &headers, shown, &site, &url)),
        _ => None,
    };

    // Where each thing was written: the page's own word first, else the file the page is.
    let marks = asking.shown.as_ref().map(Shown::places).unwrap_or_default();
    let served = read.sent.as_ref().filter(|(fetched, _, _)| fetched.is_page()).and_then(|(fetched, dom, _)| {
        source::file_served(asking.root, &fetched.landed, &fetched.html).map(|file| (file, fetched.html.as_str(), dom))
    });
    let page_is_file = served.as_ref().map(|(file, _, _)| file.clone());
    let sources = Sources::new(judged_dom, &marks, served);
    for finding in found.iter_mut().chain(without.iter_mut().flat_map(|without| without.lacks.iter_mut())) {
        finding.place = sources.place(finding);
    }
    // Where each finding about an element of the page as it stands is on the page, for the
    // interface to put its number there in every frame. What is about the page as a whole, or
    // about something missing from it, has no element to point at.
    if let Some(shown) = asking.shown.as_ref().filter(|_| read.shown.is_some()) {
        for finding in found.iter_mut().filter(|finding| !finding.near) {
            finding.selector = finding.at.as_ref().and_then(|at| at.mark).and_then(|mark| shown.selector(mark));
        }
    }
    // What neither says, the text it is about may: looked for in the task's files.
    lookup::place_by_text(
        found.iter_mut().chain(without.iter_mut().flat_map(|without| without.lacks.iter_mut())),
        judged,
        &headers,
        asking.root,
    );

    // The same page of the base, read the same way.
    let mut fixed: Vec<Finding> = Vec::new();
    let mut base = json!({ "state": "none" });
    let mut not_asked = asker.not_asked.clone();
    if let Some(given) = &asking.base {
        let at = given.target.authority();
        match fetch::page(&given.target, asking.path, asking.robot) {
            Err(why) => base = json!({ "state": "silent", "address": at, "note": why.to_string() }),
            Ok(theirs) if theirs.status == 404 || theirs.status == 410 => {
                for finding in found.iter_mut().filter(|finding| !BETWEEN_PAGES.contains(&finding.kind)) {
                    finding.against = Some("new");
                }
                base = json!({
                    "state": "absent", "address": at, "status": theirs.status,
                    "note": format!("The base at {at} has no page at {} (it answers {}), so everything here is new with this task.", theirs.path, theirs.status),
                });
            }
            Ok(theirs) => {
                // The page of the base as it stands is used only when the task's own is: a page as it
                // stands is not set against a page as it was sent.
                let base_shown = given.shown.as_ref().filter(|_| read.shown.is_some());
                let how = if base_shown.is_some() { "shown" } else { "sent" };
                let status = theirs.status;
                let base_read = Read::new(Some(theirs), base_shown);
                // Without its page as it stands, the base is judged as it was sent.
                let (_, base_judged) = base_read.judged().expect("the base was read");
                let base_site =
                    Site { target: given.target.clone(), relays: Vec::new(), published: site.published.clone() };
                let base_url = base_site.url_of(url.path());
                let base_headers = base_read.sent.as_ref().map(|(fetched, _, _)| fetched.robots()).unwrap_or_default();
                let mut base_asker = Asker::new(base_site.clone(), asking.outside);
                let base_about = About { url: &base_url, headers: &base_headers, others: &[] };
                let theirs = findings::of(base_judged, &base_about, &mut base_asker);
                let base_errors = theirs.iter().filter(|finding| finding.level == findings::Level::Error).count();
                let base_warnings = theirs.len() - base_errors;
                // What the task is set against the base by: the same reading of its own page.
                let mine: Vec<Finding> = match (how, &read.sent) {
                    ("sent", Some((_, _, sent))) if read.shown.is_some() => {
                        findings::of(sent, &about, &mut Asker::new(site.clone(), asking.outside))
                    }
                    _ => found.clone(),
                };
                let (their_keys, my_keys): (HashSet<String>, HashSet<String>) =
                    (theirs.iter().map(Finding::key).collect(), mine.iter().map(Finding::key).collect());
                for finding in found.iter_mut().filter(|finding| !BETWEEN_PAGES.contains(&finding.kind)) {
                    // A finding of the page as it stands that the page as sent does not have cannot be
                    // set against a base that was read as sent: it stays unmarked.
                    finding.against = match (their_keys.contains(&finding.key()), my_keys.contains(&finding.key())) {
                        (true, _) => Some("before"),
                        (false, true) => Some("new"),
                        (false, false) => None,
                    };
                }
                fixed = theirs.into_iter().filter(|finding| !my_keys.contains(&finding.key())).collect();
                for skipped in base_asker.not_asked {
                    if !not_asked.contains(&skipped) {
                        not_asked.push(skipped);
                    }
                }
                // Whether the task moved content out of the HTML into the browser.
                let base_share = match (&base_read.sent, &base_read.shown) {
                    (Some((_, _, sent)), Some((_, shown))) => {
                        without::compare(sent, &base_headers, shown, &base_site, &base_url).share
                    }
                    _ => None,
                };
                let moved = match (&base_read.sent, &read.sent, &read.shown) {
                    (Some((_, _, base_sent)), Some((_, _, sent)), Some((_, shown))) => {
                        Some(without::moved(base_sent, sent, shown))
                    }
                    _ => None,
                };
                base = json!({
                    "state": "compared", "address": at, "status": status, "read": how,
                    "share": base_share, "moved": moved,
                    // What a line of "Done when" holds the task's page to, and what a summary says it was.
                    "title": base_judged.title().map(|title| title.text.clone()).unwrap_or_default(),
                    "description": base_judged.description().map(|said| said.text.clone()).unwrap_or_default(),
                    "canonical": findings::canonical_of(base_judged, &base_url, &base_site),
                    "counts": { "errors": base_errors, "warnings": base_warnings },
                    "note": (how == "sent" && read.shown.is_some()).then_some(
                        "The page of the base could not be shown here, so the two are compared as their servers send them, without JavaScript.",
                    ),
                });
            }
        }
    }

    Ok(json!({
        "path": asking.path,
        "read": if read.shown.is_some() { "shown" } else { "sent" },
        "robot": asking.robot.id(),
        "fetched": read.sent.as_ref().map(|(fetched, _, _)| fetched_json(fetched)),
        "problem": problem,
        "title": judged.title().map(|title| title.text.clone()).unwrap_or_default(),
        "description": judged.description().map(|said| said.text.clone()).unwrap_or_default(),
        "canonical": findings::canonical_of(judged, &url, &site),
        "findings": found,
        "fixed": fixed,
        "without": without,
        "base": base,
        "notAsked": not_asked,
        "file": page_is_file,
    }))
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

fn project_key(project_id: &str, name: &str) -> String {
    format!("project.{project_id}.seo.{name}")
}

fn pages_key(task_id: &str) -> String {
    format!("task.{task_id}.seo.pages")
}

fn kept(manager: &Manager, key: &str) -> Option<String> {
    manager.store().setting(key).ok().flatten().filter(|value| !value.trim().is_empty())
}

/// The pages of a task that were looked at, with their titles and descriptions.
fn pages_of(manager: &Manager, task_id: &str) -> Vec<Other> {
    kept(manager, &pages_key(task_id)).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

/// Where the base of a task's pages runs, and who said so: the address given for pages ("here"),
/// else the base the API view compares with ("api"), which is the one Run starts when there is one.
pub(crate) fn base_said(manager: &Manager, task_id: &str, project_id: &str) -> (String, &'static str) {
    match kept(manager, &project_key(project_id, "base")) {
        Some(here) => (here, "here"),
        None => (crate::api::base_kept(manager, task_id, project_id), "api"),
    }
}

/// The base as a service of this computer, or why it is none. Pages are read only from here.
pub(crate) fn base_target(said: &str, task: &Target) -> Result<Target> {
    let plain = said.trim().trim_start_matches("http://");
    let target = Target::parse(plain).map_err(|_| {
        anyhow!("The base is at {}, which is not on this computer. Pages are compared only with a base that runs here: start the base branch on another port and give its address.", said.trim())
    })?;
    if target.port == task.port {
        bail!(
            "The base and the task are one service, at port {}: there is nothing to compare. Start the base branch on another port.",
            task.port
        );
    }
    Ok(target)
}

/// The name the relay of a task's base goes by among the relays of the Preview.
fn base_relay(task_id: &str) -> String {
    crate::preview::beside(task_id, "base")
}

/// The site a task serves, from what the Preview shows of it.
fn site_of(previews: &Previews, manager: &Manager, task_id: &str, project_id: &str) -> Result<Site> {
    let relay = previews
        .state(task_id)
        .ok_or_else(|| anyhow!("Show the app in the Preview first: there is no page to check."))?;
    let mut site = Site::of(Target::parse(&relay.target)?);
    site.relays = vec![relay.port];
    site.published = kept(manager, &project_key(project_id, "site")).and_then(|at| Site::published_at(&at).ok());
    Ok(site)
}

fn service_key(task_id: &str) -> String {
    format!("task.{task_id}.seo.service")
}

/// Keeps the address of the site of a task, as the user gave it. An empty one takes it away.
fn keep_service(manager: &Manager, task_id: &str, address: &str) -> Result<()> {
    let kept = match address.is_empty() {
        true => None,
        false => Some(Target::parse(address)?.authority()),
    };
    manager.store().set_setting(&service_key(task_id), kept.as_deref())?;
    // Indexing and AI search of Checks both go by this address: whichever did not ask for the
    // change hears of it here.
    manager.broadcast("site.changed", json!({ "taskId": task_id }));
    Ok(())
}

/// Where the site of a task is served, and who said so: the address given for the whole site
/// ("here"); else the app the Preview shows or was last told to show ("preview"); else what a
/// command of Run serves right now ("run"). `None` when nobody knows.
async fn service_said(state: &AppState, task_id: &str) -> Option<(String, &'static str)> {
    service_of(&state.manager, Some(&state.previews), Some(&state.terminals), task_id)
}

/// The same for whoever has no whole core at hand, such as a check that runs by itself: the
/// Preview and the terminals are looked at when they are given.
fn service_of(
    manager: &Manager,
    previews: Option<&Previews>,
    terminals: Option<&crate::terminals::Terminals>,
    task_id: &str,
) -> Option<(String, &'static str)> {
    if let Some(here) = kept(manager, &service_key(task_id)) {
        return Some((here, "here"));
    }
    if let Some(relay) = previews.and_then(|previews| previews.state(task_id)) {
        return Some((relay.target, "preview"));
    }
    if let Some(target) = crate::preview::kept_target(manager, task_id) {
        return Some((target.authority(), "preview"));
    }
    let (root, terminals) = (manager.cwd(task_id).ok()?, terminals?);
    let served = crate::runner::scripts(&root).into_iter().find_map(|script| {
        let running = terminals.find(task_id, &format!("run:{}", script.name))?;
        terminals.address(running.term_id)
    })?;
    Target::parse(&served).ok().map(|target| (target.authority(), "run"))
}

/// The site of a task for what goes through all of it, or the words that say how to give one.
async fn site_known(state: &AppState, task_id: &str, project_id: &str) -> Result<Site> {
    site_at(&state.manager, Some(&state.previews), service_said(state, task_id).await, task_id, project_id)
}

fn site_at(
    manager: &Manager,
    previews: Option<&Previews>,
    service: Option<(String, &'static str)>,
    task_id: &str,
    project_id: &str,
) -> Result<Site> {
    let Some((service, _)) = service else {
        bail!(
            "No service of this task is known. Start the app in Run, show it in the Preview, or give its address here."
        );
    };
    let mut site = Site::of(Target::parse(&service)?);
    // A page shown through the Preview's relay takes that address for its own.
    site.relays = previews.and_then(|previews| previews.state(task_id)).map(|relay| relay.port).into_iter().collect();
    site.published = kept(manager, &project_key(project_id, "site")).and_then(|at| Site::published_at(&at).ok());
    Ok(site)
}

/// What a check that runs by itself knows of the site of a task (see `sitechecks`).
pub(crate) struct Known {
    pub site: Site,
    /// The base as a service of this computer, or the words that say why it is none to compare
    /// with. `None` when no base is known at all.
    pub base: Option<Result<Target>>,
    /// The folder the task works in.
    pub root: std::path::PathBuf,
    pub project_id: String,
    /// Whether addresses on other hosts may be asked: by a check of one page, and by a walk.
    pub outside: bool,
    pub walk_outside: bool,
}

impl Known {
    /// The base to compare with, when there is one and it is a service of this computer.
    pub fn base_target(&self) -> Option<Target> {
        self.base.as_ref().and_then(|base| base.as_ref().ok()).cloned()
    }

    /// Why the base that is known cannot be compared with, as a look says it of itself.
    pub fn base_refused(&self) -> Option<Value> {
        let why = self.base.as_ref()?.as_ref().err()?;
        Some(json!({ "state": "refused", "note": why.to_string() }))
    }
}

/// Gathers what is known of the site of a task without anybody showing it: where it is served,
/// where its base runs, and what the project allows. An error says how to give the address.
pub(crate) fn known(manager: &Manager, task_id: &str) -> Result<Known> {
    let (place, project_id) = crate::runner::place_of(manager, task_id)?;
    let previews = manager.lent_previews();
    let terminals = manager.lent_terminals();
    let service = service_of(manager, previews.as_deref(), terminals.as_deref(), task_id);
    let site = site_at(manager, previews.as_deref(), service, task_id, &project_id).map_err(|_| {
        anyhow!("No service of this task is known. Start the app in Run, show it in the Preview, or give its address in the Indexing panel of Checks. The check goes where that says.")
    })?;
    let (said, _) = base_said(manager, task_id, &project_id);
    let base = (!said.is_empty()).then(|| base_target(&said, &site.target));
    Ok(Known {
        site,
        base,
        root: place.root.clone(),
        outside: kept(manager, &project_key(&project_id, "outside")).is_some(),
        walk_outside: kept(manager, &project_key(&project_id, "walk.outside")).is_some(),
        project_id,
    })
}

/// How long a browser may take to load a page and write it out.
const RENDER_LIMIT: std::time::Duration = std::time::Duration::from_secs(40);
/// How long the scripts of a page are given before the page is written out, in the browser's
/// own time, which runs ahead while nothing happens: a page that waits for an answer and then
/// draws has drawn by then.
const RENDER_BUDGET_MS: u32 = 8000;
/// What a check says when no browser is found. The words name what to install.
pub(crate) const NEEDS_BROWSER: &str = "Seeing a page as a reader sees it needs Chrome, Chromium or Edge on this computer: the page is loaded in that browser, without a window. Install one of them and run this again.";

/// A page as it stands after its scripts ran, with nobody showing it: the browser of this
/// computer loads it without a window and writes the document out. What the Preview hands over
/// when a person looks is this, for a check that looks by itself. The places things were written
/// in are not known this way.
pub(crate) async fn rendered(
    tools: &crate::tools::Tools,
    data_dir: &Path,
    target: &Target,
    path: &str,
) -> Result<Shown> {
    let browser = crate::shots::find_browser(tools).ok_or_else(|| anyhow!(NEEDS_BROWSER))?;
    let scratch = crate::shots::Scratch::new(data_dir, "pages")?;
    let asked = path.split('#').next().unwrap_or("/");
    let mut profile = std::ffi::OsString::from("--user-data-dir=");
    profile.push(scratch.0.join("profile").as_os_str());
    let mut args = crate::tools::words([
        "--headless=new",
        "--dump-dom",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--mute-audio",
        // Nothing but the page is asked for: the browser's own errands are left undone.
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-default-apps",
    ]);
    args.push(format!("--virtual-time-budget={RENDER_BUDGET_MS}").into());
    // A profile of its own, thrown away afterwards: with the user's own, a Chrome that is
    // already open would be handed the address and nothing would be written out.
    args.push(profile);
    args.push(format!("{}{asked}", target.origin()).into());
    let ran = crate::tools::run(&browser.program, args, tools.limit(RENDER_LIMIT)).await?;
    if ran.timed_out {
        bail!("{} took too long over `{asked}` and was stopped, so the page a reader sees is not known.", browser.name);
    }
    let html = ran.text();
    if html.trim().is_empty() {
        bail!("{} wrote out no page for `{asked}`. It said: {}", browser.name, ran.last_words());
    }
    Shown::read(&json!({ "html": html }))
}

fn stood_key(task_id: &str) -> String {
    format!("task.{task_id}.seo.stood")
}

/// How the pages of a task stood when each was last checked, by page: what a summary of the
/// task is written from (see `sitechecks::summary`). `{ "<path>": { at, read, line, errors,
/// warnings, base: { errors, warnings } | null, share, baseShare } }`. `line` says a line of "Done
/// when" looked at the page, and not only somebody passing through it in the Preview.
pub(crate) fn stood(manager: &Manager, task_id: &str) -> Value {
    kept(manager, &stood_key(task_id)).and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_else(|| json!({}))
}

/// Notes how a page stood, from what `check` gave. Only the last look at each page is kept.
/// `by_line` says a line of "Done when" made the look.
pub(crate) fn note_stood(manager: &Manager, task_id: &str, path: &str, result: &Value, by_line: bool) {
    let count = |level: &str| {
        result["findings"].as_array().into_iter().flatten().filter(|finding| finding["level"] == level).count()
    };
    let compared = result["base"]["state"] == "compared";
    let mut all = stood(manager, task_id);
    let key = page_key(path);
    let line = by_line || all[&key]["line"] == true;
    all[key] = json!({
        "at": crate::tasks::now_ms(),
        "read": result["read"],
        "line": line,
        "errors": count("error"),
        "warnings": count("warning"),
        "base": compared.then(|| result["base"]["counts"].clone()),
        "share": result["without"]["share"],
        "baseShare": result["base"]["share"],
    });
    // The pages looked at last are the ones kept.
    if let Some(pages) = all.as_object_mut()
        && pages.len() > MOST_PAGES
    {
        let mut by_age: Vec<(String, u64)> =
            pages.iter().map(|(path, said)| (path.clone(), said["at"].as_u64().unwrap_or(0))).collect();
        by_age.sort_by_key(|(_, at)| *at);
        for (path, _) in by_age.iter().take(pages.len() - MOST_PAGES) {
            pages.remove(path);
        }
    }
    let _ = manager.store().set_setting(&stood_key(task_id), Some(&all.to_string()));
}

/// The commands of the SEO part of the Preview.
///
/// - `seo.get { taskId }` gives what is kept: `{ base, baseFrom, site, outside, pages }`. `base` is the
///   address the page is compared with and `baseFrom` who gave it ("here", "api" or null).
/// - `seo.set { taskId, base?, site?, outside? }` keeps the address of the base for pages, the address the
///   site is published at, and whether other hosts may be asked. An empty text takes one away.
/// - `seo.base { taskId, origin?, path? }` opens a way to the page of the base, for the interface to show
///   it beside the task's: `{ port, target, page }`, or `{ port: null, note }` when there is no base to
///   show. `page` says whether the base answers `path` with a page.
/// - `seo.check { taskId, path, robot?, shown?, base?, compare? }` checks one page (see `check`).
///   `shown` and `base` are pages as they stand, `{ html, places }`; `compare: false` leaves the base out.
/// - `seo.forget { taskId }` forgets the pages of the task that were looked at.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = state.manager.clone();
    let task_id = text(params, "taskId")?.to_string();
    let (place, project_id) = crate::runner::place_of(&manager, &task_id)?;
    match method {
        "seo.get" => {
            let (base, from) = base_said(&manager, &task_id, &project_id);
            Ok(json!({
                "base": base,
                "baseFrom": (!base.is_empty()).then_some(from),
                "site": kept(&manager, &project_key(&project_id, "site")).unwrap_or_default(),
                "outside": kept(&manager, &project_key(&project_id, "outside")).is_some(),
                "pages": pages_of(&manager, &task_id).into_iter().map(|page| page.path).collect::<Vec<_>>(),
            }))
        }
        "seo.set" => {
            let given = |name: &str| params.get(name).and_then(Value::as_str).map(str::trim);
            if let Some(base) = given("base") {
                if !base.is_empty() {
                    // Said now, not at the next check: an address that can never be compared with.
                    Target::parse(base.trim_start_matches("http://")).map_err(|_| {
                        anyhow!("\"{base}\" is not a service on this computer. Pages are compared only with a base that runs here, such as localhost:4000.")
                    })?;
                }
                manager.store().set_setting(&project_key(&project_id, "base"), (!base.is_empty()).then_some(base))?;
            }
            if let Some(site) = given("site") {
                let kept = match site.is_empty() {
                    true => None,
                    false => Some(Site::published_at(site)?.origin().ascii_serialization()),
                };
                manager.store().set_setting(&project_key(&project_id, "site"), kept.as_deref())?;
            }
            if let Some(outside) = params.get("outside").and_then(Value::as_bool) {
                manager.store().set_setting(&project_key(&project_id, "outside"), outside.then_some("on"))?;
            }
            Ok(json!({}))
        }
        "seo.base" => {
            let site = site_of(&state.previews, &manager, &task_id, &project_id)?;
            let (said, _) = base_said(&manager, &task_id, &project_id);
            if said.is_empty() {
                return Ok(json!({ "port": null, "note": null }));
            }
            match base_target(&said, &site.target) {
                Ok(target) => {
                    let origin = params.get("origin").and_then(Value::as_str);
                    let opened = state.previews.open(&base_relay(&task_id), &target.authority(), origin, None)?;
                    // Whether the base has a page there at all. One that answers in data, as the base
                    // the API view compares with may, has nothing to show, and nobody waits for it.
                    let page = match params.get("path").and_then(Value::as_str) {
                        Some(path) => {
                            let path = crate::preview::page_path(path)?;
                            tokio::task::spawn_blocking(move || {
                                fetch::page(&target, &path, Robot::Browser).is_ok_and(|fetched| fetched.is_page())
                            })
                            .await?
                        }
                        None => true,
                    };
                    Ok(json!({ "port": opened.port, "target": opened.target, "page": page }))
                }
                Err(why) => Ok(json!({ "port": null, "note": why.to_string() })),
            }
        }
        "seo.check" => {
            let path = crate::preview::page_path(text(params, "path")?)?;
            let robot = Robot::parse(params.get("robot").and_then(Value::as_str).unwrap_or("browser"))?;
            let site = site_of(&state.previews, &manager, &task_id, &project_id)?;
            let shown = params.get("shown").filter(|given| given.is_object()).map(Shown::read).transpose()?;
            let compare = params.get("compare").and_then(Value::as_bool).unwrap_or(true);
            let (said, from) = base_said(&manager, &task_id, &project_id);
            let mut base_note = None;
            let base = match (compare && !said.is_empty()).then(|| base_target(&said, &site.target)) {
                Some(Ok(target)) => {
                    let shown = params.get("base").filter(|given| given.is_object()).map(Shown::read).transpose()?;
                    Some(Base { target, shown })
                }
                Some(Err(why)) => {
                    base_note = Some(why.to_string());
                    None
                }
                None => None,
            };
            let outside = kept(&manager, &project_key(&project_id, "outside")).is_some();
            let key = page_key(&path);
            let mut pages = pages_of(&manager, &task_id);
            let others: Vec<Other> = pages.iter().filter(|page| page.path != key).cloned().collect();
            let root = place.root.clone();
            let asked_path = path.clone();
            let mut result = tokio::task::spawn_blocking(move || {
                check(Asking { site, path: &asked_path, robot, shown, base, root: &root, outside, others: &others })
            })
            .await??;
            if let Some(note) = base_note {
                result["base"] = json!({ "state": "refused", "address": said, "note": note });
            }
            if result["base"]["state"] != "none" {
                result["base"]["from"] = json!(from);
            }
            // A page that answered as a page is remembered, to tell later when another has its title.
            let answered = result["fetched"]["isPage"].as_bool().unwrap_or(result["read"] == "shown");
            if answered {
                let page = Other {
                    path: key.clone(),
                    title: result["title"].as_str().unwrap_or_default().to_string(),
                    description: result["description"].as_str().unwrap_or_default().to_string(),
                    canonical: result["canonical"].as_str().unwrap_or_default().to_string(),
                };
                pages.retain(|known| known.path != key);
                pages.push(page);
                if pages.len() > MOST_PAGES {
                    pages.drain(..pages.len() - MOST_PAGES);
                }
                manager.store().set_setting(&pages_key(&task_id), Some(&serde_json::to_string(&pages)?))?;
            }
            result["pages"] = json!(pages.len());
            note_stood(&manager, &task_id, &path, &result, false);
            Ok(result)
        }
        "seo.forget" => {
            manager.store().set_setting(&pages_key(&task_id), None)?;
            manager.store().set_setting(&stood_key(&task_id), None)?;
            Ok(json!({}))
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// What a page is remembered by: its address without the part after "#", unless that part is the
/// page itself, as it is in an app that keeps its pages there (`/#/pricing`).
fn page_key(path: &str) -> String {
    match path.split_once('#') {
        Some((before, after)) if after.starts_with('/') || after.starts_with('!') => format!("{before}#{after}"),
        Some((before, _)) => before.to_string(),
        None => path.to_string(),
    }
}

/// A small site for the tests of this module: a server on a free port of this computer that
/// answers each request with what a function says.
#[cfg(test)]
pub(crate) mod testing {
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    pub struct Request {
        pub method: String,
        /// The path with what follows the question mark.
        pub path: String,
        pub headers: Vec<(String, String)>,
        /// The port the site listens on, for an answer that names the site itself.
        pub port: u16,
    }

    impl Request {
        pub fn header(&self, name: &str) -> Option<&str> {
            self.headers.iter().find(|(known, _)| known.eq_ignore_ascii_case(name)).map(|(_, value)| value.as_str())
        }
    }

    pub struct Answer {
        status: u16,
        headers: Vec<(String, String)>,
        body: String,
    }

    impl Answer {
        pub fn status(status: u16) -> Answer {
            Answer { status, headers: Vec::new(), body: String::new() }
        }

        pub fn html(body: &str) -> Answer {
            Answer::status(200).with("Content-Type", "text/html; charset=utf-8").body(body)
        }

        pub fn redirect(status: u16, to: &str) -> Answer {
            Answer::status(status).with("Location", to)
        }

        pub fn with(mut self, name: &str, value: &str) -> Answer {
            self.headers.push((name.to_string(), value.to_string()));
            self
        }

        pub fn body(mut self, body: &str) -> Answer {
            self.body = body.to_string();
            self
        }
    }

    /// Starts the site and gives its port. It answers until the tests end.
    pub fn serve(answer: impl Fn(&Request) -> Answer + Send + 'static) -> u16 {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let mut lines = BufReader::new(stream.try_clone().unwrap()).lines();
                let first = lines.next().and_then(Result::ok).unwrap_or_default();
                let mut words = first.split_whitespace();
                let (method, path) = (words.next().unwrap_or_default(), words.next().unwrap_or_default());
                let headers = lines
                    .map_while(Result::ok)
                    .take_while(|line| !line.is_empty())
                    .filter_map(|line| {
                        line.split_once(':').map(|(name, value)| (name.trim().to_string(), value.trim().to_string()))
                    })
                    .collect();
                let request = Request { method: method.to_string(), path: path.to_string(), headers, port };
                let said = answer(&request);
                let mut head = format!("HTTP/1.1 {} Said\r\nConnection: close\r\n", said.status);
                for (name, value) in &said.headers {
                    head.push_str(&format!("{name}: {value}\r\n"));
                }
                head.push_str(&format!("Content-Length: {}\r\n\r\n", said.body.len()));
                // Asked with HEAD, a server says how long the body would be and sends none.
                let body = if request.method == "HEAD" { "" } else { said.body.as_str() };
                let _ = stream.write_all(format!("{head}{body}").as_bytes());
            }
        });
        port
    }
}
