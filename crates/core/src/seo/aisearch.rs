//! Whether an AI search can read the site a task serves, and quote its pages.
//!
//! Assistants and AI search engines answer from pages their crawlers fetched.
//! Whether a site is in those answers is settled by plain things, long before
//! any model reads a word: whether the crawler is let in, whether the server
//! answers it, whether the text is in the HTML, whether the page is written
//! so that a passage can be lifted from it. This looks at those things on the
//! task's own service, and asks no model:
//!
//! - **the crawlers**: for each known crawler of an AI company (the list is
//!   data, `crawlers.json`, and says what each is for), what robots.txt tells
//!   it, route by route, and what the server really answers when a page is
//!   asked for under its name. A site may let a crawler in by robots.txt and
//!   turn it away at the door, with a 403 or a page that asks whether it is
//!   human; that is an error;
//! - **what the page tells AI systems**: `noai`, `noimageai` and the like in
//!   its robots tags and headers;
//! - **the text without JavaScript**: how much of what a reader sees is in the
//!   HTML (`without`), when the page was handed over as it stands;
//! - **llms.txt** and **llms-full.txt** (`llms`): there or not, read by the
//!   format, and whether the links answer;
//! - **how quotable the page is** (`quotable`), rule by rule.
//!
//! A model is asked only when the user presses for it, and not by the editor:
//! `draft` and `question` write a message for the task's own agent, which the
//! interface shows before it is sent.

use super::crawl;
use super::dom::{Dom, Id};
use super::fetch::{Answer, Asked, Asker, Caller, MAX_PAGE, Robot, Site, Whose};
use super::findings::{Finding, Level, Place};
use super::llms;
use super::lookup::{self, Files, Needle};
use super::page::{At, Directives, Facts, in_order};
use super::passages::{self, Note, Passage};
use super::quotable::{self, Line, Mark};
use super::robots::{Robots, Standing};
use super::sitemap::Day;
use super::source::{self, Sources};
use super::without;
use super::{Shown, base_said, base_target, kept, project_key, text};
use crate::server::AppState;
use crate::tasks::{Manager, now_ms};
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::Path;
use std::sync::OnceLock;
use std::sync::atomic::AtomicBool;
use std::time::{Duration, Instant};
use url::Url;

/// How long one address may take to answer.
const PATIENCE: Duration = Duration::from_secs(8);
/// How long robots.txt and the sitemaps may take together.
const FILES_PATIENCE: Duration = Duration::from_secs(15);
/// How many routes of the site each crawler's rules are held against.
const MOST_ROUTES: usize = 200;
/// How many of the routes a crawler is kept from are named.
const MOST_NAMED: usize = 5;
/// How much of an answer to a crawler is read: enough to tell a page from a page that turns it away.
const MAX_ANSWER: u64 = 512 * 1024;
/// How many links of llms.txt are asked on the task's service, and on other sites when that is allowed.
const MOST_LINKS: usize = 60;
const MOST_OUTSIDE: usize = 10;
/// How long the links of llms.txt may take together.
const LINKS_PATIENCE: Duration = Duration::from_secs(20);
/// A page that sends less than this share of its text in the HTML is nearly empty to a crawler, in percent.
const LITTLE_TEXT: u8 = 50;
/// And one that sends at least this much is whole.
const WHOLE_TEXT: u8 = 90;
/// How far the walk for a draft of llms.txt goes: a draft names the main pages, not every one.
const DRAFT_CAPS: crawl::Caps = crawl::Caps { pages: 40, seconds: 20 };
/// How much of a page's text is put before a model, in characters.
const MAX_QUESTION: usize = 30_000;
/// How many of the passages a line marks are looked for in the task's code before it is given up.
const MOST_TRIES: usize = 5;

/// A crawler of an AI company, as the list has it.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Crawler {
    /// The name it looks for itself under in robots.txt.
    token: String,
    by: String,
    /// "training", "search" or "user".
    purpose: String,
    what: String,
    /// What it calls itself to a server. `None` for a name that only speaks in robots.txt.
    user_agent: Option<String>,
    /// Who fetches for it, when it fetches nothing under its own name.
    fetched_by: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Known {
    crawlers: Vec<Crawler>,
    /// What a page that turns a robot away says, in small letters.
    challenges: Vec<String>,
}

fn known() -> &'static Known {
    static KNOWN: OnceLock<Known> = OnceLock::new();
    KNOWN.get_or_init(|| serde_json::from_str(include_str!("crawlers.json")).expect("the list of crawlers is JSON"))
}

/// What the server answered a crawler at one address, set against what it answers a browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Door {
    pub path: String,
    /// `None` when it gave no answer.
    pub status: Option<u16>,
    /// "same", "refused", "challenge", "different" or "silent".
    pub verdict: &'static str,
    /// What differs, in words. Empty when nothing does.
    pub said: String,
}

/// One crawler: what robots.txt tells it, and what the server answers it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    pub token: String,
    pub by: String,
    pub purpose: String,
    pub what: String,
    /// The lines of robots.txt it goes by: "own" for a group that names it, "*" for the group for all, `None` for none.
    pub goes_by: Option<&'static str>,
    /// Whether robots.txt closes the whole site to it.
    pub whole: bool,
    /// What it is kept from, as robots.txt writes it.
    pub patterns: Vec<String>,
    /// How many routes of the site its rules were held against, how many of them it is kept from, and the first of those.
    pub routes: usize,
    pub closed_count: usize,
    pub closed_routes: Vec<String>,
    /// What the server answered under its name. Empty for a name that fetches nothing itself.
    pub doors: Vec<Door>,
    pub fetched_by: Option<String>,
    pub level: Mark,
    /// How it stands, in a sentence.
    pub text: String,
    /// "new" when it stands otherwise than on the base, "before" when it stands out and the base's does too.
    pub against: Option<&'static str>,
    /// How it stood on the base, when otherwise.
    pub was: Option<String>,
    /// The line of robots.txt that keeps it out, when robots.txt is a file of the task.
    pub place: Option<Place>,
}

impl Row {
    /// What two rows are the same by, however many routes each site has.
    fn stands(&self) -> (bool, bool, Mark, Vec<&'static str>) {
        (self.whole, self.closed_count > 0, self.level, self.doors.iter().map(|door| door.verdict).collect())
    }
}

/// An llms.txt or llms-full.txt as it was found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LlmsFile {
    pub path: &'static str,
    /// "there", "absent", "notfile" for a page of HTML sent in its place, or "silent".
    pub state: &'static str,
    pub status: Option<u16>,
    pub bytes: usize,
    pub title: Option<String>,
    pub summary: Option<String>,
    pub sections: Vec<llms::Section>,
    pub links: usize,
    /// The file of the task that was sent as it, when it is one.
    pub file: Option<String>,
}

/// What one look at a site gave.
#[derive(Debug, Clone)]
pub struct Looked {
    /// The page the lines are about.
    pub path: String,
    /// The second address the crawlers were asked for, beside the first page.
    pub second: Option<String>,
    pub robots: Standing,
    pub robots_note: Option<String>,
    pub rows: Vec<Row>,
    /// How the page stands: what it tells AI systems, its text without JavaScript, how quotable it is.
    pub page: Vec<Line>,
    pub files: Vec<LlmsFile>,
    /// How llms.txt stands.
    pub llms: Vec<Line>,
    /// The links of llms.txt on other sites that were not asked.
    pub not_asked: usize,
    /// The text of the page, passage by passage. `None` when the address is no page.
    pub text: Option<Text>,
}

/// A tag of the page's head, or a header of its answer, that tells AI systems something.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Told {
    /// The kind of the line it made, such as "ai.nosnippet".
    pub kind: &'static str,
    /// The subject of that line: "meta" for a tag of the head, "header" for a header of the
    /// answer, or the name of the crawler a tag of its own is for.
    pub subject: String,
    /// What it says, as written: "index, follow, nosnippet".
    pub said: String,
    /// Where it was written in the task's code, when that is known exactly.
    pub place: Option<Place>,
    #[serde(skip)]
    at: Option<At>,
}

/// The text of the page, passage by passage, as the block shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Text {
    /// The page as the server sends it: what a crawler that runs no scripts reads.
    pub sent: Vec<Passage>,
    /// The page as it stands after its scripts ran, when it was shown here: what a reader sees.
    pub shown: Option<Vec<Passage>>,
    /// What the page's tags and the headers of its answer tell AI systems.
    pub told: Vec<Told>,
    /// Whether a passage was left out or cut where the text grew too long.
    pub cut: bool,
    /// The words of the page as sent.
    pub words: usize,
    /// The words a reader sees, and how many of them the HTML has, when the page was shown.
    pub seen: Option<usize>,
    #[serde(rename = "inHtml")]
    pub in_html: Option<usize>,
}

/// Everything a look is given.
pub struct Asking<'a> {
    pub site: Site,
    /// The page the lines are about, from the site's own top.
    pub path: &'a str,
    /// The page as it stands after its scripts ran, when the interface could show it.
    pub shown: Option<&'a Shown>,
    /// Whether links to other sites may be asked whether they answer.
    pub outside: bool,
    pub today: Day,
    /// The folder the task works in.
    pub root: Option<&'a Path>,
}

fn words_of(answer: &Answer) -> usize {
    if !answer.is_page() {
        return 0;
    }
    Facts::read(&Dom::parse(&answer.text(), false), false).words().len()
}

/// Sets what a crawler was answered against what a browser was.
fn door(path: &str, browser: &Answer, browser_words: usize, crawler: Result<Answer>) -> Door {
    let answer = match crawler {
        Ok(answer) => answer,
        Err(why) => {
            return Door {
                path: path.to_string(),
                status: None,
                verdict: "silent",
                said: format!("gives no answer ({why})"),
            };
        }
    };
    let said = |verdict: &'static str, said: String| Door {
        path: path.to_string(),
        status: Some(answer.status),
        verdict,
        said,
    };
    let page_for_browser = (200..300).contains(&browser.status);
    if answer.status != browser.status {
        return match answer.status {
            401 | 403 | 406 | 429 | 451 | 500..=599 if page_for_browser => {
                said("refused", format!("answers {} where a browser gets {}", answer.status, browser.status))
            }
            _ => said("different", format!("answers {} where a browser gets {}", answer.status, browser.status)),
        };
    }
    if !page_for_browser {
        return said("same", String::new());
    }
    let (theirs, ours) = (answer.text().to_lowercase(), browser.text().to_lowercase());
    if let Some(phrase) =
        known().challenges.iter().find(|phrase| theirs.contains(phrase.as_str()) && !ours.contains(phrase.as_str()))
    {
        return said(
            "challenge",
            format!("is sent a page that turns robots away (it says “{phrase}”), not the page a browser gets"),
        );
    }
    let words = words_of(&answer);
    if browser_words >= 20 && words * 2 < browser_words {
        return said(
            "different",
            format!(
                "is sent a page of {words} {} where a browser gets {browser_words}",
                if words == 1 { "word" } else { "words" }
            ),
        );
    }
    said("same", String::new())
}

/// The table of crawlers for a site whose first page a browser was answered `first` for, and
/// `second` for one more address.
fn rows_of(
    caller: &Caller,
    robots: &Robots,
    robots_file: Option<&str>,
    routes: &[String],
    first: &Answer,
    second: Option<(&str, &Answer)>,
) -> Vec<Row> {
    let asked: Vec<(&str, &Answer, usize)> =
        std::iter::once(("/", first)).chain(second).map(|(path, answer)| (path, answer, words_of(answer))).collect();
    known()
        .crawlers
        .iter()
        .map(|crawler| {
            let (_, goes_by) = robots.rules_for(&crawler.token);
            let whole = robots.closes_all(&crawler.token);
            let closed: Vec<&String> = routes.iter().filter(|route| !robots.allows(&crawler.token, route).allowed).collect();
            let doors: Vec<Door> = match &crawler.user_agent {
                None => Vec::new(),
                Some(name) => asked
                    .iter()
                    .map(|(path, browser, words)| door(path, browser, *words, caller.ask(path, name, PATIENCE, MAX_ANSWER)))
                    .collect(),
            };
            // A crawler robots.txt keeps out is not expected at the door: what the server says to it there is no finding.
            let turned_away = doors.iter().find(|door| {
                matches!(door.verdict, "refused" | "challenge" | "silent") && robots.allows(&crawler.token, &door.path).allowed
            });
            let differs = doors.iter().find(|door| door.verdict == "different");
            // The line that keeps it out of the first route it is kept from, in the task's file.
            let place = robots_file.zip(closed.first()).and_then(|(file, route)| {
                let rule = robots.allows(&crawler.token, route).rule?;
                Some(Place { file: file.to_string(), line: Some(rule.line).filter(|line| *line > 0), column: None, nearby: false })
            });
            let under = match goes_by {
                Some("own") => "in the lines that name it",
                Some(_) => "under `User-agent: *`",
                None => "",
            };
            let (level, text) = if let Some(door) = turned_away {
                (
                    Mark::Error,
                    format!(
                        "`/robots.txt` lets it in, and at `{}` it {}. A firewall or the server itself turns away a crawler the site means to let in.",
                        door.path, door.said
                    ),
                )
            } else if whole {
                (Mark::Note, format!("Closed: `/robots.txt` keeps it from the whole site, {under}."))
            } else if !closed.is_empty() {
                let named: Vec<String> = closed.iter().take(MOST_NAMED).map(|route| format!("`{route}`")).collect();
                let more = if closed.len() > MOST_NAMED { " and more" } else { "" };
                (
                    Mark::Note,
                    format!(
                        "Kept from {} of {} routes by `/robots.txt`, {under}: {}{more}.",
                        closed.len(),
                        routes.len(),
                        named.join(", ")
                    ),
                )
            } else if let Some(door) = differs {
                (Mark::Warning, format!("`/robots.txt` lets it in, and at `{}` it {}.", door.path, door.said))
            } else if let Some(fetcher) = &crawler.fetched_by {
                (
                    Mark::Good,
                    format!("Let in by `/robots.txt`. It asks for nothing under its own name: {fetcher} fetches for it, so only `/robots.txt` speaks to it."),
                )
            } else {
                (Mark::Good, "Let in by `/robots.txt`, and the server answers it as it answers a browser.".to_string())
            };
            Row {
                token: crawler.token.clone(),
                by: crawler.by.clone(),
                purpose: crawler.purpose.clone(),
                what: crawler.what.clone(),
                goes_by,
                whole,
                patterns: robots.closed_for(&crawler.token),
                routes: routes.len(),
                closed_count: closed.len(),
                closed_routes: closed.into_iter().take(MOST_NAMED).cloned().collect(),
                doors,
                fetched_by: crawler.fetched_by.clone(),
                level,
                text,
                against: None,
                was: None,
                place,
            }
        })
        .collect()
}

/// The words of a robots tag or header, each by itself and in small letters.
fn words_said(said: &Directives) -> Vec<String> {
    let lower = said.said.to_lowercase();
    let rest = lower.strip_prefix(&format!("{}:", said.who)).unwrap_or(&lower);
    rest.split(',').map(|word| word.split_whitespace().collect::<String>()).collect()
}

/// What the page tells AI systems, in its robots tags and in the headers it came with: the lines,
/// and the tags and headers that made them.
fn told_to_ai(dom: &Dom, facts: &Facts, headers: &[Directives]) -> (Vec<Line>, Vec<Told>) {
    let why = "These are requests, not locks, and worth knowing of when they are there by accident: a template or a header set for the whole site.";
    let mut lines = Vec::new();
    let mut told = Vec::new();
    let wheres = facts.robots.iter().map(|said| (said, "meta")).chain(headers.iter().map(|said| (said, "header")));
    for (said, place) in wheres {
        let before = lines.len();
        let words = words_said(said);
        let has = |word: &str| words.iter().any(|known| known == word);
        let stands = match place {
            "meta" => format!("`{}` in `meta name=\"{}\"`", said.said, said.who),
            _ => format!("the header `X-Robots-Tag: {}`", said.said),
        };
        if has("noai") {
            let text = format!(
                "The page asks AI systems not to use its text ({stands}). `noai` is no standard: a few crawlers obey it, most have never heard of it."
            );
            lines.push(Line::new(Mark::Note, "ai.noai", text, why).about(place));
        }
        if has("noimageai") {
            let text = format!(
                "The page asks AI systems not to use its pictures ({stands}). `noimageai` is no standard either."
            );
            lines.push(Line::new(Mark::Note, "ai.noimageai", text, why).about(place));
        }
        if has("nosnippet") || has("max-snippet:0") {
            let text = format!(
                "The page tells search engines to show no piece of its text ({stands}). Google then leaves it out of its AI answers as well."
            );
            lines.push(Line::new(Mark::Note, "ai.nosnippet", text, why).about(place));
        }
        if said.noindex && said.who == "robots" {
            let text = format!(
                "The page keeps itself out of the index ({stands}). An AI search that answers from a search index then does not find it."
            );
            lines.push(Line::new(Mark::Note, "ai.noindex", text, why).about(place));
        }
        for line in &lines[before..] {
            let at = said.at.clone().filter(|_| place == "meta");
            told.push(Told { kind: line.kind, subject: place.into(), said: said.said.clone(), place: None, at });
        }
    }
    // A tag for one crawler by its name, which the reading of a page for search robots does not keep.
    for id in dom.named(0, "meta") {
        let Some(meta) = dom.element(id) else { continue };
        let name = meta.attr("name").unwrap_or_default().trim();
        let content = meta.attr("content").unwrap_or_default().trim();
        if let Some(crawler) = known().crawlers.iter().find(|crawler| crawler.token.eq_ignore_ascii_case(name))
            && !content.is_empty()
        {
            let text = format!("The page tells {} in a tag of its own: `{content}`.", crawler.token);
            lines.push(Line::new(Mark::Note, "ai.named", text, why).about(crawler.token.clone()));
            let at = at_of(dom, id);
            told.push(Told { kind: "ai.named", subject: crawler.token.clone(), said: content.into(), place: None, at });
        }
    }
    if lines.is_empty() {
        let text = "Nothing in the page or in its headers asks AI systems to stay away from it (`noai`, `noimageai`, `nosnippet`, `noindex`).";
        lines.push(Line::new(Mark::Good, "ai.told", text.into(), why));
    }
    (lines, told)
}

/// Where an element stands in the page, as the readings of a page say it.
fn at_of(dom: &Dom, id: Id) -> Option<At> {
    let element = dom.element(id)?;
    Some(At {
        id,
        line: element.line,
        mark: element.attr("data-ae-at").and_then(|mark| mark.parse().ok()),
        written: element.written(),
    })
}

/// How much of the page's text is in the HTML, for a reader that runs no scripts: the line, and
/// the two readings set against each other when the page was shown as it stands.
fn text_in_html(
    sent: &Facts,
    headers: &[Directives],
    shown: Option<&Facts>,
    site: &Site,
    url: &Url,
) -> (Line, Option<without::Without>) {
    let why = "Nearly every AI crawler reads the HTML the server sends and runs none of its scripts: what is built in the browser is not on the page for it.";
    let Some(stands) = shown else {
        let text = "The page was not shown here as it stands after its scripts ran, so its text could not be set against the HTML the server sends. SEO in the Preview shows the same under “Without JavaScript”.";
        return (Line::new(Mark::Note, "ai.text", text.into(), why), None);
    };
    let compared = without::compare(sent, headers, stands, site, url);
    let (level, text) = match compared.share {
        None => (Mark::Note, "The page shows no text, with JavaScript or without.".to_string()),
        Some(share) => {
            let level = match share {
                0..LITTLE_TEXT => Mark::Error,
                LITTLE_TEXT..WHOLE_TEXT => Mark::Warning,
                _ => Mark::Good,
            };
            let said = format!(
                "{share}% of the text a reader sees is in the HTML the server sends ({} of {} words).",
                compared.sent, compared.words
            );
            let missing =
                compared.lacks.iter().filter(|lack| matches!(lack.kind, "js.heading" | "js.paragraph")).count();
            match missing {
                0 => (level, said),
                count => (level, format!("{said} {count} of its headings and paragraphs exist only after JavaScript.")),
            }
        }
    };
    (Line::new(level, "ai.text", text, why), Some(compared))
}

/// Looks at `/llms.txt` and `/llms-full.txt`, and asks the links of the first.
fn llms_of(caller: &Caller, site: &Site, outside: bool, root: Option<&Path>) -> (Vec<LlmsFile>, Vec<Line>, usize) {
    let why = "llms.txt is a proposal that few crawlers ask for yet. A site that has one wants it right: a model handed a list of dead links reads nothing.";
    let mut files = Vec::new();
    let mut lines = Vec::new();
    let mut not_asked = 0usize;
    let mut read: Option<llms::Llms> = None;
    for path in ["/llms.txt", "/llms-full.txt"] {
        let mut file = LlmsFile {
            path,
            state: "absent",
            status: None,
            bytes: 0,
            title: None,
            summary: None,
            sections: Vec::new(),
            links: 0,
            file: None,
        };
        match caller.ask(path, Robot::Browser.user_agent(), PATIENCE, MAX_PAGE) {
            Err(_) => file.state = "silent",
            Ok(answer) => {
                file.status = Some(answer.status);
                let sent = answer.text();
                // A site that answers every address with its page answers these too: that is not the file.
                if answer.is_page()
                    || (answer.status == 200 && sent.trim_start().to_lowercase().starts_with("<!doctype html"))
                {
                    file.state = "notfile";
                } else if answer.status == 200 {
                    file.state = "there";
                    file.bytes = answer.bytes.len();
                    file.file = root.and_then(|root| super::source::file_served(root, path, &sent));
                    if path == "/llms.txt" {
                        let parsed = llms::parse(&sent);
                        file.title = parsed.title.clone();
                        file.summary = parsed.summary.clone();
                        file.sections = parsed.sections.clone();
                        file.links = parsed.links.len();
                        read = Some(parsed);
                    }
                }
            }
        }
        files.push(file);
    }
    let (first, full) = (&files[0], &files[1]);
    // A line of llms.txt is a line of the task's file, when the server sent that file as it is.
    let at_line = |line: u32| {
        first.file.clone().filter(|_| line > 0).map(|file| Place {
            file,
            line: Some(line),
            column: None,
            nearby: false,
        })
    };
    match first.state {
        "there" => {}
        "notfile" => {
            let text = "`/llms.txt` answers with a page of HTML, not with the file: the site sends its page for every address. A crawler that asks for it gets nothing it can use.";
            lines.push(Line::new(Mark::Warning, "llms.notfile", text.into(), why));
        }
        _ => {
            let text = "The site has no `/llms.txt`. That is no fault: it is a proposal, not a standard. “Draft llms.txt” has the agent write one from the sitemap.";
            lines.push(Line::new(Mark::Note, "llms.none", text.into(), why));
        }
    }
    if let Some(parsed) = &read {
        for problem in &parsed.problems {
            let text = match problem.line {
                0 => format!("`/llms.txt`: {}", problem.text),
                line => format!("`/llms.txt`, line {line}: {}", problem.text),
            };
            let line = Line::new(Mark::Warning, "llms.form", text, why).about(problem.text.clone());
            lines.push(Line { place: at_line(problem.line), ..line });
        }
        // The links: those of the site are asked here; those of other sites only when that was allowed.
        let top = site.url_of("/llms.txt");
        let started = Instant::now();
        let mut asker = Asker::with(site.clone(), outside, 0, MOST_OUTSIDE, LINKS_PATIENCE);
        let (mut asked, mut dead) = (0usize, 0usize);
        let mut seen = HashSet::new();
        for link in parsed.links.iter().filter(|link| seen.insert(link.href.as_str())) {
            let Some(url) = site.resolve(&top, &link.href) else {
                let text = format!("`/llms.txt`, line {}: `{}` is not an address of the web.", link.line, link.href);
                let line = Line::new(Mark::Error, "llms.link", text, why).about(link.href.clone());
                lines.push(Line { place: at_line(link.line), ..line });
                dead += 1;
                continue;
            };
            let (status, kind, silent) = match site.whose(&url) {
                Whose::Own(path) => {
                    if asked >= MOST_LINKS || started.elapsed() >= LINKS_PATIENCE {
                        not_asked += 1;
                        continue;
                    }
                    asked += 1;
                    match caller.ask(&path, Robot::Browser.user_agent(), PATIENCE, 2048) {
                        Ok(answer) => (Some(answer.status), answer.kind, None),
                        Err(why) => (None, String::new(), Some(why.to_string())),
                    }
                }
                Whose::Other(other) => match asker.ask(&other, false) {
                    Asked::Answer { status, .. } => {
                        asked += 1;
                        (Some(status), String::new(), None)
                    }
                    Asked::Silent(why) => {
                        asked += 1;
                        (None, String::new(), Some(why))
                    }
                    Asked::NotAsked => {
                        not_asked += 1;
                        continue;
                    }
                },
            };
            let problem = match (status, silent) {
                (Some(200), _) => None,
                (Some(status), _) => Some(format!("answers {status}")),
                (None, why) => Some(format!("does not answer ({})", why.unwrap_or_default())),
            };
            if let Some(problem) = problem {
                dead += 1;
                let text = format!("`/llms.txt`, line {}: the link to `{}` {problem}.", link.line, link.href);
                let line = Line::new(Mark::Error, "llms.link", text, why).about(link.href.clone());
                lines.push(Line { place: at_line(link.line), ..line });
            } else if link.href.split(['?', '#']).next().unwrap_or_default().ends_with(".md") && kind.contains("html") {
                let text = format!(
                    "`/llms.txt`, line {}: `{}` is named as the Markdown of a page, and the server answers it with HTML. A model that asks for it gets the page with all its tags, or the site's page for an unknown address.",
                    link.line, link.href
                );
                let line = Line::new(Mark::Warning, "llms.markdown", text, why).about(link.href.clone());
                lines.push(Line { place: at_line(link.line), ..line });
            }
        }
        if lines.is_empty() {
            let name = parsed.title.as_deref().unwrap_or_default();
            let links = match (asked, dead) {
                (0, _) => "none of its links was asked".to_string(),
                (asked, 0) if not_asked == 0 => format!("all {asked} of its links answer"),
                (asked, _) => format!("the {asked} of its links that were asked answer"),
            };
            let text = format!(
                "`/llms.txt` is there and reads as the format asks: “{name}”, {} with {}; {links}.",
                match parsed.sections.len() {
                    1 => "one section".to_string(),
                    count => format!("{count} sections"),
                },
                match parsed.links.len() {
                    1 => "one link".to_string(),
                    count => format!("{count} links"),
                },
            );
            lines.push(Line::new(Mark::Good, "llms.reads", text, why));
        }
    }
    let about_full = "llms-full.txt is the text of the site's pages in one file, for a model that is handed the whole of it at once.";
    match full.state {
        "there" => {
            let text = format!("`/llms-full.txt` is there too ({} KB).", full.bytes.div_ceil(1024).max(1));
            lines.push(Line::new(Mark::Good, "llms.full", text, about_full));
        }
        _ if first.state == "there" => {
            let text = "There is no `/llms-full.txt`. Some sites add one beside `/llms.txt`; nothing asks for it.";
            lines.push(Line::new(Mark::Note, "llms.full", text.into(), about_full));
        }
        _ => {}
    }
    (files, lines, not_asked)
}

/// The page whose passages are placed in the task's code.
struct Read<'a> {
    /// The folder the task works in.
    root: &'a Path,
    /// The page's address on the service, and what the server sent there.
    path: &'a str,
    html: &'a str,
    dom: &'a Dom,
    facts: &'a Facts,
    headers: &'a [Directives],
    /// The page as it stands, as it was handed over and as it reads, when it was shown.
    shown: Option<(&'a Shown, &'a Dom, &'a Facts)>,
}

/// A finding about nothing but an element, to ask `source` and `lookup` where it was written.
fn about(at: At) -> Finding {
    Finding {
        kind: "ai.place",
        level: Level::Warning,
        text: String::new(),
        subject: String::new(),
        element: None,
        at: Some(at),
        place: None,
        sought: None,
        against: None,
        near: false,
        selector: None,
    }
}

/// Finds where the things the lines of the page are about were written, the ways SEO in the
/// Preview finds them, and gives each line the place of the first of them that has one: the tag
/// that tells AI systems something, the first passage it marks. Only an exact place is taken: one
/// the page script gave, the line of a file the server sent as the page byte for byte, or the one
/// line of the task's files the text stands on.
fn place_page(
    read: &Read,
    sent: &mut [Passage],
    mut shown: Option<&mut Vec<Passage>>,
    told: &mut [Told],
    page: &mut [Line],
) {
    let served = source::file_served(read.root, read.path, read.html);
    let as_sent = Sources::new(read.dom, &[], served.clone().map(|file| (file, read.html, read.dom)));
    let marks = read.shown.map(|(given, _, _)| given.places()).unwrap_or_default();
    let as_shown = read
        .shown
        .map(|(_, dom, _)| (dom, Sources::new(dom, &marks, served.clone().map(|file| (file, read.html, read.dom)))));
    let mut files: Option<Files> = None;
    let mut by_text = |needle: Option<Needle>| -> Option<Place> {
        let sought = files.get_or_insert_with(|| Files::of(read.root)).sought(&needle?, false);
        match (sought.places.as_slice(), sought.more, sought.sure) {
            ([one], 0, true) => Some(one.clone()),
            _ => None,
        }
    };

    for one in told.iter_mut() {
        let Some(at) = one.at.clone() else { continue };
        let finding = about(at);
        one.place = as_sent.place(&finding).or_else(|| by_text(lookup::needle(&finding, read.facts, read.headers)));
    }

    for line in page.iter_mut() {
        let (kind, level) = (line.kind, line.level);
        if kind.starts_with("ai.") && kind != "ai.text" {
            let made = told.iter().find(|one| one.kind == kind && one.subject == line.subject);
            line.place = made.and_then(|one| one.place.clone());
            continue;
        }
        // The passages the line is about, as it marks them: a passing answer is not where a line
        // that warns of the others points.
        let noted = |passage: &Passage| passage.notes.iter().any(|note| note.kind == kind && note.level == level);
        let mut tries = 0;
        // What the server sent: the file it is, else the same passage of the page as it stands,
        // else its text in the task's files.
        for passage in sent.iter_mut().filter(|passage| noted(passage)) {
            if tries == MOST_TRIES || line.place.is_some() {
                break;
            }
            tries += 1;
            let twin = as_shown.as_ref().zip(shown.as_deref()).and_then(|((dom, sources), stands)| {
                let same = stands.iter().find(|one| one.level == passage.level && one.text == passage.text)?;
                sources.place(&about(at_of(dom, same.id)?))
            });
            passage.place = at_of(read.dom, passage.id)
                .and_then(|at| as_sent.place(&about(at)))
                .or(twin)
                .or_else(|| by_text(lookup::passage(&passage.text, passage.level)));
            line.place = passage.place.clone();
        }
        // What only the page as it stands has: the page script's word, the file, the text.
        if let (Some(stands), Some((dom, sources))) = (shown.as_deref_mut(), as_shown.as_ref()) {
            for passage in stands.iter_mut().filter(|passage| noted(passage)) {
                if tries == MOST_TRIES || line.place.is_some() {
                    break;
                }
                tries += 1;
                passage.place = at_of(dom, passage.id)
                    .and_then(|at| sources.place(&about(at)))
                    .or_else(|| by_text(lookup::passage(&passage.text, passage.level)));
                line.place = passage.place.clone();
            }
        }
    }
}

/// Looks at one site: the crawlers, the files for models, and one page. An error is a service
/// that does not answer at all.
pub fn look(asking: &Asking) -> Result<Looked> {
    let caller = Caller::new(asking.site.target.clone());
    let browser = Robot::Browser.user_agent();
    let first = match caller.ask("/", browser, PATIENCE, MAX_PAGE) {
        Ok(answer) => answer,
        Err(why) if why.to_string() == "nothing answers there" => {
            bail!("Nothing answers at {}. Start the app, then look again.", asking.site.target.authority())
        }
        Err(why) => bail!("{} did not send its first page: {why}.", asking.site.target.authority()),
    };
    let (site, robots, listed) = crawl::files_of(&asking.site, asking.today, FILES_PATIENCE);
    let first_facts = Facts::read(&Dom::parse(&first.text(), false), false);
    let top = site.url_of("/");

    // The second address the crawlers are asked for: the page the lines are about, or, when
    // that is the first page itself, the first page the first page links to.
    let second = match asking.path {
        "/" => first_facts.links.iter().filter(|link| link.leads()).find_map(|link| {
            match site.resolve(&top, link.href.as_deref()?).map(|url| site.whose(&url)) {
                Some(Whose::Own(path)) if path != "/" => Some(path),
                _ => None,
            }
        }),
        path => Some(path.to_string()),
    };
    let second_answer = second.as_deref().and_then(|path| caller.ask(path, browser, PATIENCE, MAX_PAGE).ok());

    let mut routes: Vec<String> = vec!["/".to_string()];
    routes.extend(second.iter().cloned());
    routes.extend(listed.into_iter().map(|listed| listed.path));
    let mut seen = HashSet::new();
    routes.retain(|route| seen.insert(route.clone()));
    routes.truncate(MOST_ROUTES);
    let asked_second = second.as_deref().zip(second_answer.as_ref());
    let robots_file = asking.root.and_then(|root| source::file_served(root, "/robots.txt", &robots.sent));
    let rows = rows_of(&caller, &robots.robots, robots_file.as_deref(), &routes, &first, asked_second);

    // The page the lines are about, as the server sends it.
    let (answer, url) = match (asking.path, &second_answer) {
        ("/", _) => (Some(&first), top.clone()),
        (path, answer) => (answer.as_ref(), site.url_of(path)),
    };
    let mut page = Vec::new();
    let mut text = None;
    match answer.filter(|answer| answer.is_page()) {
        Some(answer) => {
            let html = answer.text();
            let dom = Dom::parse(&html, false);
            let facts = Facts::read(&dom, false);
            let headers = answer.robots();
            let (lines, told) = told_to_ai(&dom, &facts, &headers);
            page.extend(lines);
            let shown = asking.shown.map(|shown| {
                let dom = Dom::parse(&shown.html, true);
                let facts = Facts::read(&dom, true);
                (dom, facts)
            });
            let (in_html, compared) =
                text_in_html(&facts, &headers, shown.as_ref().map(|(_, facts)| facts), &site, &url);
            let level = in_html.level;
            page.push(in_html);
            page.extend(quotable::of(&dom, &facts, &site, &url));

            // The text passage by passage, the passages the lines are about marked.
            let mut sent = passages::of(&dom, false);
            quotable::mark(&dom, &facts, &mut sent);
            let mut seen = shown.as_ref().map(|(shown_dom, _)| {
                let was_sent = without::Sent::of(&facts);
                let mut all = passages::of(shown_dom, true);
                for passage in all.iter_mut().filter(|one| was_sent.lacks(one.level.is_some(), &one.tag, &one.text)) {
                    passage.notes.push(Note::new("ai.text", level, "only after JavaScript"));
                }
                all
            });
            let mut told = told;
            if let Some(root) = asking.root {
                let read = Read {
                    root,
                    path: url.path(),
                    html: &html,
                    dom: &dom,
                    facts: &facts,
                    headers: &headers,
                    shown: asking.shown.zip(shown.as_ref()).map(|(given, (dom, facts))| (given, dom, facts)),
                };
                place_page(&read, &mut sent, seen.as_mut(), &mut told, &mut page);
            }
            let (sent, cut_sent) = passages::handed(&sent);
            let (seen, cut_seen) = match seen {
                Some(all) => {
                    let (handed, cut) = passages::handed(&all);
                    (Some(handed), cut)
                }
                None => (None, false),
            };
            text = Some(Text {
                sent,
                shown: seen,
                told,
                cut: cut_sent || cut_seen,
                words: facts.words().len(),
                seen: compared.as_ref().map(|compared| compared.words),
                in_html: compared.as_ref().map(|compared| compared.sent),
            });
        }
        None => {
            let said = match answer {
                Some(answer) => format!(
                    "answers {}{}",
                    answer.status,
                    if answer.kind.is_empty() { String::new() } else { format!(" ({})", answer.kind) }
                ),
                None => "gives no answer".to_string(),
            };
            let text = format!("`{}` {said}, which is not a page: there is nothing to read or to quote.", asking.path);
            page.push(Line::new(
                Mark::Error,
                "ai.page",
                text,
                "A crawler takes from an address what the server sends it there.",
            ));
        }
    }
    let (files, llms, not_asked) = llms_of(&caller, &site, asking.outside, asking.root);
    Ok(Looked {
        path: asking.path.to_string(),
        second,
        robots: robots.robots.standing.clone(),
        robots_note: robots.note,
        rows,
        page,
        files,
        llms,
        not_asked,
        text,
    })
}

/// Marks the lines of the task against those of the base, and gives what the base had and the task has not.
fn against_base(mine: &mut [Line], theirs: &[Line]) -> Vec<Line> {
    let stood_out: HashSet<String> = theirs.iter().filter(|line| line.stands_out()).map(Line::key).collect();
    let stands_out: HashSet<String> = mine.iter().filter(|line| line.stands_out()).map(Line::key).collect();
    for line in mine.iter_mut().filter(|line| line.stands_out()) {
        line.against = Some(if stood_out.contains(&line.key()) { "before" } else { "new" });
    }
    theirs.iter().filter(|line| line.stands_out() && !stands_out.contains(&line.key())).cloned().collect()
}

fn count(lines: &[Line], rows: &[Row], level: Mark) -> usize {
    lines.iter().filter(|line| line.level == level).count() + rows.iter().filter(|row| row.level == level).count()
}

/// Looks at the site of a task and, when a base is given, at the base the same way; says how the
/// two differ. `base` is the site of the base, or the words that say why there is none to compare with.
pub fn check(asking: &Asking, base: Option<Result<Site>>) -> Result<Value> {
    let mut looked = look(asking)?;
    let mut fixed: Vec<Line> = Vec::new();
    let mut said = json!({ "state": "none" });
    match base {
        None => {}
        Some(Err(why)) => said = json!({ "state": "refused", "note": why.to_string() }),
        Some(Ok(site)) => {
            let at = site.target.authority();
            // The page of the base is not shown here, so its text after JavaScript is not looked at.
            let theirs =
                look(&Asking { site, path: asking.path, shown: None, outside: false, today: asking.today, root: None });
            match theirs {
                Err(why) => said = json!({ "state": "silent", "address": at, "note": why.to_string() }),
                Ok(theirs) => {
                    for row in &mut looked.rows {
                        let Some(before) = theirs.rows.iter().find(|before| before.token == row.token) else {
                            continue;
                        };
                        if row.stands() != before.stands() {
                            row.against = Some("new");
                            row.was = Some(before.text.clone());
                        } else if row.level != Mark::Good {
                            row.against = Some("before");
                        }
                    }
                    // What only a page as it stands can say is not set against a base that was not shown.
                    let their_page: Vec<Line> =
                        theirs.page.iter().filter(|line| line.kind != "ai.text").cloned().collect();
                    fixed.extend(against_base(&mut looked.page, &their_page));
                    for line in looked.page.iter_mut().filter(|line| line.kind == "ai.text") {
                        line.against = None;
                    }
                    fixed.extend(against_base(&mut looked.llms, &theirs.llms));
                    // How the base stood by itself: what a summary of the task says it was.
                    let their_lines: Vec<Line> = their_page.iter().chain(theirs.llms.iter()).cloned().collect();
                    said = json!({
                        "state": "compared", "address": at,
                        "counts": {
                            "errors": count(&their_lines, &theirs.rows, Mark::Error),
                            "warnings": count(&their_lines, &theirs.rows, Mark::Warning),
                        },
                    });
                }
            }
        }
    }
    let all: Vec<Line> = looked.page.iter().chain(looked.llms.iter()).cloned().collect();
    Ok(json!({
        "site": asking.site.target.authority(),
        "at": now_ms(),
        "path": looked.path,
        "second": looked.second,
        "shown": asking.shown.is_some(),
        "robots": { "standing": looked.robots, "note": looked.robots_note },
        "crawlers": looked.rows,
        "page": looked.page,
        "files": looked.files,
        "llms": looked.llms,
        "notAsked": looked.not_asked,
        "text": looked.text,
        "outside": asking.outside,
        "fixed": fixed,
        "counts": {
            "errors": count(&all, &looked.rows, Mark::Error),
            "warnings": count(&all, &looked.rows, Mark::Warning),
            "new": all.iter().filter(|line| line.against == Some("new")).count()
                + looked.rows.iter().filter(|row| row.against == Some("new")).count(),
            "fixed": fixed.len(),
        },
        "base": said,
    }))
}

// ----- what is put before a model, when the user asks for that -----

/// The message that asks the task's agent to draft an llms.txt, with the pages of the site in it:
/// their addresses, titles and headings, as a short walk finds them. Gives the message and how
/// many pages it names.
pub fn draft(site: &Site, today: Day) -> Result<(String, usize)> {
    let stop = AtomicBool::new(false);
    let walk = crawl::walk(&crawl::Asking {
        site: site.clone(),
        caps: DRAFT_CAPS,
        outside: false,
        stop: &stop,
        progress: &|_, _| {},
        today,
    })?;
    let pages: Vec<&crawl::Page> = walk
        .pages
        .iter()
        .filter(|page| {
            page.is_page && page.status == 200 && !page.noindex && !page.says_not_found && page.is_own_canonical()
        })
        .collect();
    if pages.is_empty() {
        bail!("No page of {} could be read, so there is nothing to draft an llms.txt from.", site.target.authority());
    }
    let published = walk.site.published.as_ref().map(|url| url.origin().ascii_serialization());
    let mut lines = vec![
        "Draft an `llms.txt` for this site: a file of Markdown that tells a language model what the site is and which of its pages are worth reading. Write it where the site keeps the files it serves as they are, so that it answers at `/llms.txt`.".to_string(),
        String::new(),
        "The format (llmstxt.org): the first line is `# ` and the name of the site; then a line `> ` with one or two sentences on what the site is; then sections `## Name`, each a list of links written `- [Title](address): what the page is for`. Pages a model may skip go under `## Optional`.".to_string(),
        String::new(),
        match &published {
            Some(origin) => format!("Write every address whole, at {origin}, where the site is published."),
            None => "Write every address whole, at the address the site is published at. If the project does not say what that is, ask me.".to_string(),
        },
        String::new(),
        format!(
            "The pages of the site, as found on {} by its sitemap and its links ({}):",
            site.target.authority(),
            if pages.len() == 1 { "one page".to_string() } else { format!("{} pages", pages.len()) }
        ),
        String::new(),
    ];
    for page in &pages {
        let title = if page.title.is_empty() { "no title".to_string() } else { format!("“{}”", page.title) };
        let headings = match page.headings.is_empty() {
            true => String::new(),
            false => format!(". Headings: {}", page.headings.join("; ")),
        };
        lines.push(format!("- `{}`: {title}{headings}", page.path));
    }
    if walk.cut.is_some() {
        lines.push(format!("- and {} more addresses that were not read", walk.left));
    }
    lines.extend([
        String::new(),
        "Group the pages into a few sections by what they are for, and leave out those a model has no use for (a cart, a login, a search). This is a draft for me to correct: at the end, say what you were unsure of.".to_string(),
    ]);
    Ok((lines.join("\n"), pages.len()))
}

/// The message that asks the task's agent to answer questions from the text of one page alone,
/// and to show which paragraphs it quoted. Gives the message, the words of the page, and whether
/// the text was cut.
pub fn question(site: &Site, path: &str) -> Result<(String, usize, bool)> {
    let caller = Caller::new(site.target.clone());
    let answer = caller
        .ask(path, Robot::Browser.user_agent(), PATIENCE, MAX_PAGE)
        .map_err(|why| anyhow::anyhow!("{} did not send `{path}`: {why}.", site.target.authority()))?;
    if !answer.is_page() {
        bail!("`{path}` answers {}, which is not a page: there is no text to ask about.", answer.status);
    }
    let dom = Dom::parse(&answer.text(), false);
    let facts = Facts::read(&dom, false);
    let words = facts.words().len();
    if words == 0 {
        bail!(
            "`{path}` has no text in the HTML the server sends, so a model that reads it has nothing to answer from. See the line on text without JavaScript."
        );
    }
    let mut body = String::new();
    let mut cut = false;
    for (heading, text) in in_order(&dom, false) {
        let line = match heading {
            Some(level) => format!("{} {text}\n\n", "#".repeat(level as usize)),
            None => format!("{text}\n\n"),
        };
        if body.chars().count() + line.chars().count() > MAX_QUESTION {
            cut = true;
            break;
        }
        body.push_str(&line);
    }
    let title = facts.title().map(|title| title.text.clone()).unwrap_or_default();
    let message = [
        format!("Below is the text of the page `{path}`{}, as its server sends it, with no script run. That is what the crawler of an AI search reads. Work from this text alone, and change no files.", if title.is_empty() { String::new() } else { format!(" (“{title}”)") }),
        String::new(),
        "1. Write 3 to 5 questions a person might put to an AI search that this page ought to answer.".to_string(),
        "2. Answer each from the text below and from nothing else. Where the text does not answer a question, say so; do not fill in from what you know.".to_string(),
        "3. Under each answer, quote the paragraph or paragraphs you took it from, word for word.".to_string(),
        "4. Then say in a few lines what made the page easy or hard to quote from.".to_string(),
        String::new(),
        format!("--- the text of {path}{} ---", if cut { ", cut where it grew too long" } else { "" }),
        String::new(),
        body.trim_end().to_string(),
    ]
    .join("\n");
    Ok((message, words, cut))
}

// ----- the commands -----

fn result_key(task_id: &str) -> String {
    format!("task.{task_id}.aisearch.result")
}

fn path_key(task_id: &str) -> String {
    format!("task.{task_id}.aisearch.path")
}

/// What the last look at the site of a task found, as `check` gave it. `None` before the first.
pub fn kept_result(manager: &Manager, task_id: &str) -> Option<Value> {
    kept(manager, &result_key(task_id)).and_then(|text| serde_json::from_str(&text).ok())
}

/// Keeps what a look found as the last of its task, and says so: the block shows it whoever
/// looked, a press or a line of "Done when".
pub(crate) fn keep(manager: &Manager, task_id: &str, result: &Value) {
    let _ = manager.store().set_setting(&result_key(task_id), Some(&result.to_string()));
    manager.broadcast("aisearch.changed", json!({ "taskId": task_id }));
}

/// The names the known crawlers go by in robots.txt.
pub(crate) fn tokens() -> Vec<&'static str> {
    known().crawlers.iter().map(|crawler| crawler.token.as_str()).collect()
}

/// The name the relay goes by that shows the task's page to be asked how it stands.
fn frame_relay(task_id: &str) -> String {
    crate::preview::beside(task_id, "aisearch")
}

/// The commands of the block "AI search" in Checks.
///
/// - `aisearch.get { taskId }` gives what is kept: `{ service, serviceFrom, base, baseFrom, outside, path,
///   crawlers, result }`. `path` is the page the lines are about and `crawlers` how many are known.
/// - `aisearch.set { taskId, service?, path? }` keeps the address of the task's site and the page.
/// - `aisearch.frame { taskId, origin? }` opens a way to the task's site for the interface to show the
///   page in, to be asked how it stands: `{ port }`.
/// - `aisearch.check { taskId, path?, shown?, compare? }` looks at the site (see `check`) and keeps what
///   it found. `shown` is the page as it stands, `{ html }`, and `path` the page it is: whoever shows a
///   page says which one, so the two readings are of one page. `compare: false` leaves the base out.
/// - `aisearch.draft { taskId }` gives the message that asks the agent for a draft of llms.txt:
///   `{ message, pages }`. `aisearch.question { taskId }` gives the one that asks it to answer from the
///   page's text: `{ message, words, cut }`. Neither sends anything.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = state.manager.clone();
    let task_id = text(params, "taskId")?.to_string();
    let (place, project_id) = crate::runner::place_of(&manager, &task_id)?;
    let path = kept(&manager, &path_key(&task_id)).unwrap_or_else(|| "/".to_string());
    let outside = kept(&manager, &project_key(&project_id, "walk.outside")).is_some();
    match method {
        "aisearch.get" => {
            let (service, from) = super::service_said(state, &task_id).await.unzip();
            let (base, base_from) = base_said(&manager, &task_id, &project_id);
            Ok(json!({
                "service": service.unwrap_or_default(),
                "serviceFrom": from,
                "base": base,
                "baseFrom": (!base.is_empty()).then_some(base_from),
                "outside": outside,
                "path": path,
                "crawlers": known().crawlers.len(),
                "result": kept_result(&manager, &task_id),
            }))
        }
        "aisearch.set" => {
            if let Some(service) = params.get("service").and_then(Value::as_str).map(str::trim) {
                super::keep_service(&manager, &task_id, service)?;
            }
            if let Some(path) = params.get("path").and_then(Value::as_str).map(str::trim) {
                let kept = match path.is_empty() || path == "/" {
                    true => None,
                    // What follows "#" never reaches a server, so it is no part of the page that is asked for.
                    false => Some(crate::preview::page_path(path)?.split('#').next().unwrap_or("/").to_string()),
                };
                manager.store().set_setting(&path_key(&task_id), kept.as_deref())?;
            }
            Ok(json!({}))
        }
        "aisearch.frame" => {
            let site = super::site_known(state, &task_id, &project_id).await?;
            let origin = params.get("origin").and_then(Value::as_str);
            let opened = state.previews.open(&frame_relay(&task_id), &site.target.authority(), origin, None)?;
            Ok(json!({ "port": opened.port }))
        }
        "aisearch.check" => {
            let site = super::site_known(state, &task_id, &project_id).await?;
            let shown = params.get("shown").filter(|given| given.is_object()).map(Shown::read).transpose()?;
            let path = match params.get("path").and_then(Value::as_str) {
                Some(given) => crate::preview::page_path(given)?.split('#').next().unwrap_or("/").to_string(),
                None => path,
            };
            let compare = params.get("compare").and_then(Value::as_bool).unwrap_or(true);
            let (said, from) = base_said(&manager, &task_id, &project_id);
            let base = (compare && !said.is_empty()).then(|| {
                base_target(&said, &site.target).map(|target| Site {
                    target,
                    relays: Vec::new(),
                    published: site.published.clone(),
                })
            });
            let root = place.root.clone();
            let mut result = tokio::task::spawn_blocking(move || {
                let asking = Asking {
                    site,
                    path: &path,
                    shown: shown.as_ref(),
                    outside,
                    today: Day::today(),
                    root: Some(&root),
                };
                check(&asking, base)
            })
            .await??;
            if result["base"]["state"] != "none" {
                result["base"]["from"] = json!(from);
                if result["base"]["address"].is_null() {
                    result["base"]["address"] = json!(said);
                }
            }
            manager.store().set_setting(&result_key(&task_id), Some(&result.to_string()))?;
            Ok(result)
        }
        "aisearch.draft" => {
            let site = super::site_known(state, &task_id, &project_id).await?;
            let (message, pages) = tokio::task::spawn_blocking(move || draft(&site, Day::today())).await??;
            Ok(json!({ "message": message, "pages": pages }))
        }
        "aisearch.question" => {
            let site = super::site_known(state, &task_id, &project_id).await?;
            let (message, words, cut) = tokio::task::spawn_blocking(move || question(&site, &path)).await??;
            Ok(json!({ "message": message, "words": words, "cut": cut }))
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preview::Target;
    use crate::seo::testing::{Answer, Request, serve};
    use std::sync::Mutex;

    fn site_at(port: u16) -> Site {
        Site::of(Target::parse(&format!("localhost:{port}")).unwrap())
    }

    fn looked(port: u16, path: &str, shown: Option<&Shown>, outside: bool) -> Looked {
        look(&Asking { site: site_at(port), path, shown, outside, today: Day::today(), root: None }).unwrap()
    }

    fn row<'a>(looked: &'a Looked, token: &str) -> &'a Row {
        looked.rows.iter().find(|row| row.token == token).unwrap_or_else(|| panic!("no crawler {token}"))
    }

    fn line<'a>(lines: &'a [Line], kind: &str) -> &'a Line {
        let all: Vec<&str> = lines.iter().map(|line| line.kind).collect();
        lines.iter().find(|line| line.kind == kind).unwrap_or_else(|| panic!("no line {kind} in {all:?}"))
    }

    const TEA: &str = r#"<!doctype html><html lang="en"><head><title>Green tea</title></head><body>
        <h1>Green tea</h1><p>Loose leaf green tea, picked in May on the slopes above the river, dried the same day
        and packed by hand in tins of fifty grams that keep it fresh for a year.</p><a href="/cups">Cups</a></body></html>"#;

    /// A shop whose robots.txt lets most crawlers in, and whose server does not treat them all alike.
    fn shop(request: &Request) -> Answer {
        let name = request.header("user-agent").unwrap_or_default();
        let robots = "User-agent: GPTBot\nDisallow: /\n\nUser-agent: ClaudeBot\nDisallow: /private/\n\nUser-agent: *\nDisallow: /admin\n\nSitemap: /sitemap.xml\n";
        match request.path.as_str() {
            "/robots.txt" => Answer::status(200).with("Content-Type", "text/plain").body(robots),
            "/sitemap.xml" => Answer::status(200).body(
                "<urlset><url><loc>https://shop.example/</loc></url><url><loc>https://shop.example/cups</loc></url><url><loc>https://shop.example/private/notes</loc></url></urlset>",
            ),
            // A firewall in front of the pages: it knows some crawlers by name.
            "/" | "/cups" if name.contains("PerplexityBot") || name.contains("GPTBot") => Answer::status(403),
            "/" | "/cups" if name.contains("CCBot") => Answer::html("<title>Just a moment...</title><p>Verify you are human to go on.</p>"),
            "/" | "/cups" if name.contains("Bytespider") => Answer::html("<title>Shop</title><p>Hello.</p>"),
            "/" => Answer::html(TEA),
            "/cups" => Answer::html(&TEA.replace("Green tea", "Cups")),
            _ => Answer::status(404),
        }
    }

    #[test]
    fn each_known_crawler_is_told_by_robots_txt_and_asked_for_at_the_door_under_its_own_name() {
        let names: &'static Mutex<Vec<(String, String)>> = Box::leak(Box::default());
        let port = serve(move |request| {
            names
                .lock()
                .unwrap()
                .push((request.path.clone(), request.header("user-agent").unwrap_or_default().to_string()));
            shop(request)
        });
        let looked = looked(port, "/", None, false);
        let tokens: Vec<&str> = looked.rows.iter().map(|row| row.token.as_str()).collect();
        assert_eq!(
            tokens,
            [
                "GPTBot",
                "OAI-SearchBot",
                "ChatGPT-User",
                "ClaudeBot",
                "Claude-SearchBot",
                "Claude-User",
                "PerplexityBot",
                "Perplexity-User",
                "Google-Extended",
                "Applebot-Extended",
                "CCBot",
                "Bytespider",
                "Amazonbot",
                "Amzn-SearchBot",
                "Amzn-User",
                "meta-externalagent",
                "meta-webindexer",
                "meta-externalfetcher"
            ]
        );
        assert!(
            looked
                .rows
                .iter()
                .all(|row| matches!(row.purpose.as_str(), "training" | "search" | "user") && !row.what.is_empty())
        );
        assert_eq!(looked.second.as_deref(), Some("/cups"), "beside the first page, the first page it links to");

        // Closed by its own lines: that the firewall turns it away too is what robots.txt says.
        let gpt = row(&looked, "GPTBot");
        assert_eq!((gpt.level, gpt.whole, gpt.goes_by), (Mark::Note, true, Some("own")));
        assert_eq!(gpt.text, "Closed: `/robots.txt` keeps it from the whole site, in the lines that name it.");
        assert_eq!(
            gpt.doors.iter().map(|door| (door.status, door.verdict)).collect::<Vec<_>>(),
            [(Some(403), "refused"), (Some(403), "refused")]
        );
        // Kept from one route of the three the sitemap and the pages name.
        let claude = row(&looked, "ClaudeBot");
        assert_eq!((claude.level, claude.routes, claude.closed_count), (Mark::Note, 3, 1));
        assert_eq!(
            claude.text,
            "Kept from 1 of 3 routes by `/robots.txt`, in the lines that name it: `/private/notes`."
        );
        assert_eq!(claude.patterns, ["/private/"]);
        // Let in by robots.txt and turned away at the door: the error this table is for.
        let perplexity = row(&looked, "PerplexityBot");
        assert_eq!((perplexity.level, perplexity.goes_by), (Mark::Error, Some("*")));
        assert_eq!(
            perplexity.text,
            "`/robots.txt` lets it in, and at `/` it answers 403 where a browser gets 200. A firewall or the server itself turns away a crawler the site means to let in."
        );
        let common = row(&looked, "CCBot");
        assert_eq!((common.level, common.doors[0].verdict), (Mark::Error, "challenge"));
        assert!(
            common.text.contains("is sent a page that turns robots away (it says “verify you are human”)"),
            "{}",
            common.text
        );
        let byte = row(&looked, "Bytespider");
        assert_eq!((byte.level, byte.doors[1].verdict), (Mark::Warning, "different"));
        assert!(byte.text.ends_with("at `/` it is sent a page of 1 word where a browser gets 36."), "{}", byte.text);
        // A name that only speaks in robots.txt is asked for nothing.
        let extended = row(&looked, "Google-Extended");
        assert_eq!(
            (extended.level, extended.doors.len(), extended.fetched_by.as_deref()),
            (Mark::Good, 0, Some("Googlebot"))
        );
        let search = row(&looked, "OAI-SearchBot");
        assert_eq!(
            (search.level, search.text.as_str()),
            (Mark::Good, "Let in by `/robots.txt`, and the server answers it as it answers a browser.")
        );
        assert_eq!(search.doors.iter().map(|door| door.verdict).collect::<Vec<_>>(), ["same", "same"]);

        // Each was asked under the name the list gives it, at the two addresses and nowhere else.
        let names = names.lock().unwrap();
        let as_claude: Vec<&str> =
            names.iter().filter(|(_, name)| name.contains("ClaudeBot/")).map(|(path, _)| path.as_str()).collect();
        assert_eq!(as_claude, ["/", "/cups"]);
        let meta = names.iter().find(|(_, name)| name.starts_with("meta-externalagent/")).unwrap();
        assert_eq!(meta.1, "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)");
        assert!(!names.iter().any(|(_, name)| name.contains("Google-Extended")));
    }

    #[test]
    fn what_a_page_tells_ai_systems_is_read_from_its_tags_and_its_headers() {
        let port = serve(|request| match request.path.as_str() {
            "/" => Answer::html(TEA),
            "/kept" => Answer::html(&TEA.replace(
                "<title>",
                "<meta name=\"robots\" content=\"NoAI, noimageai\"><meta name=\"GPTBot\" content=\"noindex\"><title>",
            ))
            .with("X-Robots-Tag", "nosnippet")
            .with("X-Robots-Tag", "googlebot: max-snippet: 0"),
            "/data.json" => Answer::status(200).with("Content-Type", "application/json").body("{}"),
            _ => Answer::status(404),
        });
        let open = looked(port, "/", None, false);
        assert_eq!(line(&open.page, "ai.told").level, Mark::Good);
        let kept = looked(port, "/kept", None, false);
        let told: Vec<(&str, &str, Mark)> = kept
            .page
            .iter()
            .take_while(|line| line.kind != "ai.text")
            .map(|line| (line.kind, line.subject.as_str(), line.level))
            .collect();
        assert_eq!(
            told,
            [
                ("ai.noai", "meta", Mark::Note),
                ("ai.noimageai", "meta", Mark::Note),
                ("ai.nosnippet", "header", Mark::Note),
                ("ai.nosnippet", "header", Mark::Note),
                ("ai.named", "GPTBot", Mark::Note),
            ]
        );
        assert_eq!(
            line(&kept.page, "ai.noai").text,
            "The page asks AI systems not to use its text (`NoAI, noimageai` in `meta name=\"robots\"`). `noai` is no standard: a few crawlers obey it, most have never heard of it."
        );
        assert_eq!(line(&kept.page, "ai.named").text, "The page tells GPTBot in a tag of its own: `noindex`.");
        // An address that is no page has one line, and it is an error.
        let data = looked(port, "/data.json", None, false);
        assert_eq!(data.page.len(), 1);
        assert_eq!((data.page[0].kind, data.page[0].level), ("ai.page", Mark::Error));
        assert_eq!(
            data.page[0].text,
            "`/data.json` answers 200 (application/json), which is not a page: there is nothing to read or to quote."
        );
    }

    #[test]
    fn the_text_of_the_page_is_set_against_the_html_when_the_page_was_handed_over() {
        let shell =
            "<!doctype html><html><head><title>Shop</title></head><body><div id=\"root\">Loading</div></body></html>";
        let port = serve(move |request| match request.path.as_str() {
            "/" => Answer::html(shell),
            "/whole" => Answer::html(TEA),
            _ => Answer::status(404),
        });
        let not_shown = looked(port, "/", None, false);
        assert_eq!(line(&not_shown.page, "ai.text").level, Mark::Note);
        assert!(
            line(&not_shown.page, "ai.text")
                .text
                .starts_with("The page was not shown here as it stands after its scripts ran")
        );

        let standing = Shown { html: TEA.to_string(), places: Vec::new() };
        let built = looked(port, "/", Some(&standing), false);
        let text = line(&built.page, "ai.text");
        assert_eq!(text.level, Mark::Error);
        assert_eq!(
            text.text,
            "0% of the text a reader sees is in the HTML the server sends (0 of 36 words). 2 of its headings and paragraphs exist only after JavaScript."
        );
        let whole = looked(port, "/whole", Some(&standing), false);
        assert_eq!(line(&whole.page, "ai.text").level, Mark::Good);
        assert_eq!(
            line(&whole.page, "ai.text").text,
            "100% of the text a reader sees is in the HTML the server sends (36 of 36 words)."
        );
        // How quotable the page is, is read from the HTML the server sends: a shell has nothing to quote.
        assert_eq!(line(&built.page, "quote.h1").level, Mark::Warning);
        assert_eq!(line(&whole.page, "quote.h1").level, Mark::Good);
        assert_eq!(whole.page.iter().filter(|line| line.kind.starts_with("quote.")).count(), 10);
    }

    #[test]
    fn llms_txt_is_read_by_its_format_and_its_links_are_asked() {
        let knocks: &'static Mutex<Vec<String>> = Box::leak(Box::default());
        let other = serve(move |request| {
            knocks.lock().unwrap().push(format!("{} {}", request.method, request.path));
            Answer::status(if request.path == "/guide.md" { 200 } else { 404 })
        });
        let file = move || {
            format!(
                "# Tea shop\n\n> Loose leaf tea from Uji.\n\n## Docs\n\n- [Tea](/docs/tea.md): what we sell\n- [Gone](/docs/gone.md)\n- [Page](/docs/page.md)\n- [Guide](http://localhost:{other}/guide.md)\n- [Dead](http://localhost:{other}/dead.md)\n- no link here\n\n## Optional\n"
            )
        };
        let port = serve(move |request| match request.path.as_str() {
            "/" => Answer::html(TEA),
            "/llms.txt" => Answer::status(200).with("Content-Type", "text/plain").body(&file()),
            "/llms-full.txt" => {
                Answer::status(200).with("Content-Type", "text/plain").body(&"# Tea shop\n".repeat(200))
            }
            "/docs/tea.md" => Answer::status(200).with("Content-Type", "text/markdown").body("# Tea"),
            // The site's page for an address it does not know, sent with 200.
            "/docs/page.md" => Answer::html(TEA),
            _ => Answer::status(404),
        });

        let closed = looked(port, "/", None, false);
        let first = &closed.files[0];
        assert_eq!(
            (first.path, first.state, first.title.as_deref(), first.links),
            ("/llms.txt", "there", Some("Tea shop"), 5)
        );
        assert_eq!(first.summary.as_deref(), Some("Loose leaf tea from Uji."));
        assert_eq!(
            first.sections.iter().map(|section| (section.name.as_str(), section.links)).collect::<Vec<_>>(),
            [("Docs", 5), ("Optional", 0)]
        );
        assert_eq!((closed.files[1].state, closed.files[1].bytes), ("there", 2200));
        let said: Vec<(&str, Mark, &str)> =
            closed.llms.iter().map(|line| (line.kind, line.level, line.text.as_str())).collect();
        assert_eq!(
            said,
            [
                (
                    "llms.form",
                    Mark::Warning,
                    "`/llms.txt`, line 12: `- no link here` is not a link. An item of a section is written `- [Title](address)`, with `: what it is` after it if wanted."
                ),
                (
                    "llms.form",
                    Mark::Warning,
                    "`/llms.txt`, line 14: The section `## Optional` lists no links. A section is a list of links to pages worth reading."
                ),
                ("llms.link", Mark::Error, "`/llms.txt`, line 8: the link to `/docs/gone.md` answers 404."),
                (
                    "llms.markdown",
                    Mark::Warning,
                    "`/llms.txt`, line 9: `/docs/page.md` is named as the Markdown of a page, and the server answers it with HTML. A model that asks for it gets the page with all its tags, or the site's page for an unknown address."
                ),
                ("llms.full", Mark::Good, "`/llms-full.txt` is there too (3 KB)."),
            ]
        );
        assert_eq!(closed.not_asked, 2, "the two links to another site were not asked");
        assert_eq!(*knocks.lock().unwrap(), Vec::<String>::new());

        let open = looked(port, "/", None, true);
        assert_eq!(open.not_asked, 0);
        let mut asked = knocks.lock().unwrap().clone();
        asked.sort();
        assert_eq!(asked, ["HEAD /dead.md", "HEAD /guide.md"]);
        let dead: Vec<&str> =
            open.llms.iter().filter(|line| line.kind == "llms.link").map(|line| line.subject.as_str()).collect();
        assert_eq!(dead, ["/docs/gone.md".to_string(), format!("http://localhost:{other}/dead.md")]);

        // A site without the file is told so in a note; one that sends its page for every address, in a warning.
        let none = looked(
            serve(|request| if request.path == "/" { Answer::html(TEA) } else { Answer::status(404) }),
            "/",
            None,
            false,
        );
        assert_eq!(
            none.llms.iter().map(|line| (line.kind, line.level)).collect::<Vec<_>>(),
            [("llms.none", Mark::Note)]
        );
        assert_eq!((none.files[0].state, none.files[1].state), ("absent", "absent"));
        let shell = looked(serve(|_| Answer::html(TEA)), "/", None, false);
        assert_eq!(
            shell.llms.iter().map(|line| (line.kind, line.level)).collect::<Vec<_>>(),
            [("llms.notfile", Mark::Warning)]
        );
        // One that is as the format asks has one line that says so.
        let good = looked(
            serve(|request| match request.path.as_str() {
                "/" | "/tea" => Answer::html(TEA),
                "/llms.txt" => Answer::status(200).body("# Tea shop\n\n## Pages\n\n- [Tea](/tea)\n"),
                _ => Answer::status(404),
            }),
            "/",
            None,
            false,
        );
        assert_eq!(
            good.llms[0].text,
            "`/llms.txt` is there and reads as the format asks: “Tea shop”, one section with one link; all 1 of its links answer."
        );
        assert_eq!(good.llms[1].kind, "llms.full");
    }

    /// A folder of its own for a test, with files written into it.
    fn folder(name: &str, files: &[(&str, &str)]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-aisearch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        for (path, text) in files {
            let file = dir.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        dir
    }

    fn noted<'a>(passages: &'a [Passage], kind: &str) -> Vec<&'a Passage> {
        passages.iter().filter(|passage| passage.noted(kind)).collect()
    }

    fn at(place: &Option<Place>) -> Option<(&str, u32)> {
        place.as_ref().map(|place| (place.file.as_str(), place.line.unwrap_or(0)))
    }

    #[test]
    fn the_page_is_read_passage_by_passage_and_what_a_line_is_about_is_found_in_the_tasks_files() {
        let long = "word ".repeat(160);
        let page = format!(
            "<!doctype html>\n<html lang=\"en\">\n<head>\n<title>Tea</title>\n<meta name=\"robots\" content=\"index, follow, nosnippet\">\n</head>\n<body>\n<h1>Green tea</h1>\n<p>Updated 3 December 2026</p>\n<h2>How hot should the water be?</h2>\n<p>{long}</p>\n<div id=\"faq\"></div>\n</body>\n</html>\n"
        );
        let robots = "User-agent: GPTBot\nDisallow: /\n";
        let llms = "# Tea\n\n> Loose leaf tea.\n\n## Pages\n\n- [Lost](/lost.md)\n";
        // A static site: the server sends the project's files as they are.
        let root = folder("static", &[("index.html", &page), ("robots.txt", robots), ("llms.txt", llms)]);
        let sent = page.clone();
        let port = serve(move |request| match request.path.as_str() {
            "/" => Answer::html(&sent),
            "/robots.txt" => Answer::status(200).with("Content-Type", "text/plain").body(robots),
            "/llms.txt" => Answer::status(200).with("Content-Type", "text/plain").body(llms),
            _ => Answer::status(404),
        });
        // After its scripts ran, the page shows questions the HTML does not have; the page script
        // knows where the heading of them was written.
        let standing = Shown {
            html: page.replace(
                "<div id=\"faq\"></div>",
                "<div id=\"faq\"><h2 data-ae-at=\"0\">Questions</h2><p>Every member chooses a new password at the next sign in.</p></div>",
            ),
            places: vec![crate::seo::ShownPlace {
                file: "src/Faq.tsx".into(),
                line: Some(22),
                column: Some(5),
                ..Default::default()
            }],
        };
        let asking = Asking {
            site: site_at(port),
            path: "/",
            shown: Some(&standing),
            outside: false,
            today: Day::today(),
            root: Some(&root),
        };
        let looked = look(&asking).unwrap();
        let text = looked.text.as_ref().expect("the page is read");

        // The page as a crawler gets it, passage by passage, and what the lines say of each.
        let read: Vec<(&str, &str)> =
            text.sent.iter().map(|passage| (passage.tag.as_str(), passage.text.split(' ').next().unwrap())).collect();
        assert_eq!(read, [("h1", "Green"), ("p", "Updated"), ("h2", "How"), ("p", "word")]);
        assert_eq!(noted(&text.sent, "quote.dates")[0].text, "Updated 3 December 2026");
        assert_eq!(noted(&text.sent, "quote.paragraphs")[0].words, 160);
        assert_eq!(noted(&text.sent, "quote.answers").len(), 1);
        assert_eq!(text.words, 1 + 2 + 3 + 6 + 160);
        // As a reader sees it: what exists only after JavaScript is marked, and the rest is not.
        let shown = text.shown.as_ref().expect("the page was shown");
        let late: Vec<&str> = noted(shown, "ai.text").iter().map(|passage| passage.text.as_str()).collect();
        assert_eq!(late, ["Questions", "Every member chooses a new password at the next sign in."]);
        assert_eq!((text.seen, text.in_html), (Some(184), Some(172)));
        // What the head tells AI systems, as written.
        assert_eq!(text.told.len(), 1);
        assert_eq!((text.told[0].kind, text.told[0].said.as_str()), ("ai.nosnippet", "index, follow, nosnippet"));

        // Each line has the place of the first thing it is about: the lines of the file the page is…
        let place = |kind: &str| at(&line(&looked.page, kind).place);
        assert_eq!(place("ai.nosnippet"), Some(("index.html", 5)));
        assert_eq!(place("quote.dates"), Some(("index.html", 9)));
        assert_eq!(place("quote.answers"), Some(("index.html", 10)));
        assert_eq!(place("quote.paragraphs"), Some(("index.html", 11)));
        // …what the page script said of what only the page as it stands has…
        assert_eq!(place("ai.text"), Some(("src/Faq.tsx", 22)));
        // …and nothing for what is missing: there is no element to point at.
        assert_eq!(place("quote.author"), None);
        assert_eq!(place("quote.schema"), None);
        // The line of robots.txt that keeps a crawler out, and the line of llms.txt a dead link stands on.
        assert_eq!(at(&row(&looked, "GPTBot").place), Some(("robots.txt", 2)));
        assert_eq!(row(&looked, "ClaudeBot").place, None, "let in: no line keeps it out");
        assert_eq!(at(&line(&looked.llms, "llms.link").place), Some(("llms.txt", 7)));
        std::fs::remove_dir_all(&root).unwrap();

        // A page the server builds: its text is looked for in the task's files, and only a text
        // that stands on one line is a place.
        let built = page.replace("<title>Tea</title>", "<title>Tea</title><script src=\"/app.js\"></script>");
        let root = folder(
            "built",
            &[("src/Page.tsx", "export function Page() {\n  return (\n    <p>Updated 3 December 2026</p>\n  );\n}\n")],
        );
        let sent = built.clone();
        let port = serve(move |request| match request.path.as_str() {
            "/" => Answer::html(&sent),
            _ => Answer::status(404),
        });
        let asking = Asking {
            site: site_at(port),
            path: "/",
            shown: None,
            outside: false,
            today: Day::today(),
            root: Some(&root),
        };
        let looked = look(&asking).unwrap();
        assert_eq!(at(&line(&looked.page, "quote.dates").place), Some(("src/Page.tsx", 3)));
        assert_eq!(line(&looked.page, "quote.paragraphs").place, None, "its words are written nowhere");
        assert!(looked.text.as_ref().unwrap().shown.is_none());

        // The same page in a development build, its paragraph written over several lines of JSX:
        // the page script says where the paragraph begins, and that is its place, as for a heading.
        let standing = Shown {
            html: built.replace(&format!("<p>{long}</p>"), &format!("<p data-ae-at=\"0\">{long}</p>")),
            places: vec![crate::seo::ShownPlace {
                file: "src/Guide.tsx".into(),
                line: Some(14),
                column: Some(7),
                ..Default::default()
            }],
        };
        let looked = look(&Asking { shown: Some(&standing), ..asking }).unwrap();
        assert_eq!(at(&line(&looked.page, "quote.paragraphs").place), Some(("src/Guide.tsx", 14)));
        let long_one = noted(&looked.text.as_ref().unwrap().sent, "quote.paragraphs")[0].place.clone();
        assert_eq!(at(&long_one), Some(("src/Guide.tsx", 14)), "the passage has the place too");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn against_the_base_a_crawler_the_task_shut_out_and_a_line_it_brought_are_new() {
        let before = serve(|request| match request.path.as_str() {
            "/" => Answer::html(&TEA.replace("<h1>Green tea</h1>", "")),
            "/robots.txt" => Answer::status(200).body("User-agent: Bytespider\nDisallow: /\n"),
            _ => Answer::status(404),
        });
        let after = serve(|request| match request.path.as_str() {
            "/" => Answer::html(&TEA.replace("<title>", "<meta name=\"robots\" content=\"noai\"><title>")),
            "/robots.txt" => {
                Answer::status(200).body("User-agent: Bytespider\nDisallow: /\n\nUser-agent: ClaudeBot\nDisallow: /\n")
            }
            _ => Answer::status(404),
        });
        let asking =
            Asking { site: site_at(after), path: "/", shown: None, outside: false, today: Day::today(), root: None };
        let result = check(&asking, Some(Ok(site_at(before)))).unwrap();
        let crawler = |token: &str| {
            let rows = result["crawlers"].as_array().unwrap();
            rows.iter().find(|row| row["token"] == token).unwrap().clone()
        };
        assert_eq!(crawler("ClaudeBot")["against"], "new");
        assert_eq!(
            crawler("ClaudeBot")["was"],
            "Let in by `/robots.txt`, and the server answers it as it answers a browser."
        );
        assert_eq!(crawler("Bytespider")["against"], "before", "closed on the base too");
        assert_eq!(crawler("GPTBot")["against"], Value::Null, "let in on both: nothing to say");
        let page = result["page"].as_array().unwrap();
        let of = |kind: &str| page.iter().find(|line| line["kind"] == kind).unwrap()["against"].clone();
        assert_eq!(of("ai.noai"), "new");
        assert_eq!(of("quote.author"), "before");
        assert_eq!(of("quote.h1"), Value::Null, "a line that is as it should be is not marked");
        assert_eq!(of("ai.text"), Value::Null, "the base was not shown, so its text is not compared");
        let fixed: Vec<&str> =
            result["fixed"].as_array().unwrap().iter().map(|line| line["kind"].as_str().unwrap()).collect();
        assert_eq!(fixed, ["quote.h1"], "the base had no main heading");
        assert_eq!(result["base"]["state"], "compared");
        assert_eq!(result["counts"]["fixed"], 1);

        // A base that cannot be compared with is said so, and nothing is marked.
        let refused = check(&asking, Some(Err(anyhow::anyhow!("The base and the task are one service.")))).unwrap();
        assert_eq!(refused["base"], json!({ "state": "refused", "note": "The base and the task are one service." }));
        assert!(refused["page"].as_array().unwrap().iter().all(|line| line["against"].is_null()));
    }

    #[test]
    fn what_is_put_before_a_model_is_a_message_made_of_the_sites_own_pages() {
        let port = serve(|request| match request.path.as_str() {
            "/" => Answer::html(TEA),
            "/cups" => {
                Answer::html("<title>Cups</title><h1>Cups</h1><h2>Small cups</h2><h2>Large cups</h2><p>For tea.</p>")
            }
            "/sitemap.xml" => {
                Answer::status(200).body("<urlset><url><loc>https://shop.example/cups</loc></url></urlset>")
            }
            "/empty" => Answer::html("<title>Shop</title><div id=\"root\"></div>"),
            _ => Answer::status(404),
        });
        let (message, pages) = draft(&site_at(port), Day::today()).unwrap();
        assert_eq!(pages, 2);
        assert!(message.starts_with("Draft an `llms.txt` for this site:"), "{message}");
        assert!(
            message.contains("Write every address whole, at https://shop.example, where the site is published."),
            "{message}"
        );
        assert!(
            message.contains(
                "- `/`: “Green tea”. Headings: Green tea\n- `/cups`: “Cups”. Headings: Cups; Small cups; Large cups"
            ),
            "{message}"
        );

        let (message, words, cut) = question(&site_at(port), "/").unwrap();
        assert_eq!((words, cut), (36, false));
        assert!(message.starts_with(
            "Below is the text of the page `/` (“Green tea”), as its server sends it, with no script run."
        ));
        assert!(message.contains("1. Write 3 to 5 questions"));
        assert!(
            message
                .contains("3. Under each answer, quote the paragraph or paragraphs you took it from, word for word.")
        );
        assert!(
            message.contains("--- the text of / ---\n\n# Green tea\n\nLoose leaf green tea, picked in May"),
            "{message}"
        );
        assert!(message.ends_with("Cups"));
        assert_eq!(
            question(&site_at(port), "/empty").unwrap_err().to_string(),
            "`/empty` has no text in the HTML the server sends, so a model that reads it has nothing to answer from. See the line on text without JavaScript."
        );
        assert!(
            question(&site_at(port), "/none")
                .unwrap_err()
                .to_string()
                .starts_with("`/none` answers 404, which is not a page")
        );
    }
}
