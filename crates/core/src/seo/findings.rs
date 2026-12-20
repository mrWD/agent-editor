//! What is wrong with one page, for a search robot that reads it.
//!
//! Each finding is an error or a warning by one table, the one the feature was
//! asked for with (the title, the description, the canonical address, what
//! robots are told, headings, language, pictures, the tags for shared links,
//! the viewport, schema.org). Nothing here is a matter of taste and nothing
//! asks a model: a finding is a fact about the page that can be read off its
//! HTML, or off the answer of an address the page names.
//!
//! Two rows of the table need more than one page. "The same title on different
//! pages" is checked against the other pages of the task that were looked at
//! (see `Other`). "`noindex` on a page that is in the sitemap" needs the
//! sitemap, which is read when the whole site is gone through: that row is a
//! finding of `indexing` (`sitemap.noindex`), not of a page looked at alone.

use super::dom::Dom;
use super::fetch::{Asked, Asker, Whose};
use super::lookup::Sought;
use super::page::{At, Directives, Facts, Said};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;
use url::Url;

/// A title shorter than this says little in a list of results; search results cut one at about `TITLE_LONG`.
const TITLE_SHORT: usize = 15;
const TITLE_LONG: usize = 60;
/// Search results cut a description at about this many characters.
const DESCRIPTION_LONG: usize = 160;
/// How many findings of a kind that can repeat down a page are said one by one.
const MOST_ALIKE: usize = 15;
/// How many pages in other languages are asked whether they name this one in return.
const MOST_LANGUAGES: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Error,
    Warning,
}

/// Where in the code of the task something was written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Place {
    /// As the page or the project names it; the interface tells whether the editor can open it.
    pub file: String,
    pub line: Option<u32>,
    pub column: Option<u32>,
    /// The place is that of what stands around the thing, not of the thing itself.
    pub nearby: bool,
}

/// One thing that is wrong with a page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Finding {
    /// Which row of the table it is, such as "title.missing". With `subject` it tells the same
    /// finding on the base from another one.
    pub kind: &'static str,
    pub level: Level,
    /// What is wrong, in a sentence a person outside the trade can read.
    pub text: String,
    /// What tells this finding from another of its kind on the same page: the picture, the type.
    pub subject: String,
    /// The tag it is about, as written. `None` for something that is missing.
    pub element: Option<String>,
    /// The element the finding is about, or, when something is missing, the one it would be written in.
    #[serde(skip)]
    pub at: Option<At>,
    /// Where it was written, once that was looked for (see `source`, and `lookup` for the third way).
    pub place: Option<Place>,
    /// Where the text it is about stands in the task's files, when it was looked for there: the
    /// place when it stands on one line, and every line it stands on when it stands on several.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sought: Option<Sought>,
    /// "new" or "before", once the page was compared with the base.
    pub against: Option<&'static str>,
    /// Whether `at` is where the missing thing would be written, not the thing.
    #[serde(skip)]
    pub near: bool,
    /// How the page script finds the element again in the frames of the Preview, when it said so
    /// (see `ShownPlace`). `None` for what is about the page as a whole.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selector: Option<String>,
}

impl Finding {
    pub(super) fn new(level: Level, kind: &'static str, text: String) -> Finding {
        Finding {
            kind,
            level,
            text,
            subject: String::new(),
            element: None,
            at: None,
            place: None,
            sought: None,
            against: None,
            near: false,
            selector: None,
        }
    }

    pub(super) fn error(kind: &'static str, text: String) -> Finding {
        Finding::new(Level::Error, kind, text)
    }

    pub(super) fn warning(kind: &'static str, text: String) -> Finding {
        Finding::new(Level::Warning, kind, text)
    }

    /// The finding is about this element.
    pub(super) fn on(mut self, at: &At) -> Finding {
        self.element = Some(at.written.clone());
        self.at = Some(at.clone());
        self
    }

    /// The finding is about something that is not there; it would be written in this element.
    fn missing_from(mut self, at: Option<&At>) -> Finding {
        self.at = at.cloned();
        self.near = true;
        self
    }

    pub(super) fn about(mut self, subject: impl Into<String>) -> Finding {
        self.subject = subject.into();
        self
    }

    /// What tells this finding from every other one: the same on the base means "as before".
    pub fn key(&self) -> String {
        format!("{} {}", self.kind, self.subject)
    }
}

/// Another page of the task that was looked at, for what must differ from page to page.
#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize, Serialize)]
pub struct Other {
    pub path: String,
    pub title: String,
    pub description: String,
    /// The address it names as its canonical one, as `canonical_of` says it; empty when it names none.
    #[serde(default)]
    pub canonical: String,
}

/// The canonical address a page names, said the same way for every page of a site, so that two
/// pages which name the same one can be told to be one page under two addresses. Empty when the
/// page names none.
pub fn canonical_of(facts: &Facts, url: &Url, site: &super::fetch::Site) -> String {
    let named = facts.canonicals.iter().find(|one| !one.text.is_empty());
    match named.and_then(|said| site.resolve(url, &said.text)).map(|url| site.whose(&url)) {
        Some(Whose::Own(path)) => path,
        Some(Whose::Other(other)) => other.to_string(),
        None => String::new(),
    }
}

/// The other pages a page must differ from: all that were looked at, but the ones that name the
/// same canonical address as this one. Those are this page under another address, which is what
/// a canonical is for.
fn other_pages<'a>(facts: &Facts, about: &'a About, site: &super::fetch::Site) -> Vec<&'a Other> {
    let own = canonical_of(facts, about.url, site);
    about.others.iter().filter(|other| own.is_empty() || other.canonical != own).collect()
}

/// What is known of a page beside its HTML.
pub struct About<'a> {
    /// The address of the page on the task's service.
    pub url: &'a Url,
    /// What the answer told robots in its headers.
    pub headers: &'a [Directives],
    /// The other pages of the task looked at so far.
    pub others: &'a [Other],
}

/// A text between quotation marks, cut short when it is long.
fn quoted(text: &str) -> String {
    let short: String = text.chars().take(80).collect();
    match short.len() < text.len() {
        true => format!("“{short}…”"),
        false => format!("“{short}”"),
    }
}

fn listed(pages: &[&str]) -> String {
    let named: Vec<String> = pages.iter().take(3).map(|page| format!("`{page}`")).collect();
    match pages.len() {
        0..=3 => named.join(", "),
        more => format!("{} and {} more", named.join(", "), more - 3),
    }
}

/// Everything that is wrong with a page by the table. `asker` asks the addresses the page names,
/// within what it is allowed (see `fetch`).
pub fn of(facts: &Facts, about: &About, asker: &mut Asker) -> Vec<Finding> {
    let mut found = Vec::new();
    let others = other_pages(facts, about, asker.site());
    title(facts, &others, &mut found);
    description(facts, &others, &mut found);
    canonical(facts, about, asker, &mut found);
    robots(facts, about, &mut found);
    headings(facts, &mut found);
    languages(facts, about, asker, &mut found);
    pictures(facts, &mut found);
    social(facts, about, asker, &mut found);
    viewport(facts, &mut found);
    structured(facts, &mut found);
    // Two findings may be about things that are written the same (two pictures at one address):
    // each still has a name of its own, so that one of them fixed is not both of them fixed.
    let mut seen: HashMap<String, usize> = HashMap::new();
    for finding in &mut found {
        let count = seen.entry(finding.key()).or_insert(0);
        *count += 1;
        if *count > 1 {
            finding.subject = format!("{} #{count}", finding.subject);
        }
    }
    found
}

fn title(facts: &Facts, others: &[&Other], found: &mut Vec<Finding>) {
    let Some(title) = facts.title() else {
        found.push(Finding::error("title.missing", "The page has no title.".into()).missing_from(facts.head.as_ref()));
        return;
    };
    if title.text.is_empty() {
        found.push(Finding::error("title.missing", "The page's title is empty.".into()).on(&title.at));
        return;
    }
    let same: Vec<&str> =
        others.iter().filter(|other| other.title == title.text).map(|other| other.path.as_str()).collect();
    if !same.is_empty() {
        let text = format!(
            "The title {} is also the title of {}. Each page needs a title of its own to be told apart in search results.",
            quoted(&title.text),
            listed(&same)
        );
        found.push(Finding::error("title.same", text).on(&title.at));
    }
    let length = title.text.chars().count();
    if length < TITLE_SHORT {
        let text = format!(
            "The title is {length} characters long: {}. Under {TITLE_SHORT} it says little in a list of results.",
            quoted(&title.text)
        );
        found.push(Finding::warning("title.short", text).on(&title.at));
    } else if length > TITLE_LONG {
        let text = format!("The title is {length} characters long. Search results cut a title at about {TITLE_LONG}.");
        found.push(Finding::warning("title.long", text).on(&title.at));
    }
}

fn description(facts: &Facts, others: &[&Other], found: &mut Vec<Finding>) {
    let said: Vec<&Said> = facts.descriptions.iter().filter(|one| !one.text.is_empty()).collect();
    let Some(first) = said.first() else {
        let text = "The page has no description (`meta name=\"description\"`). Search results then show a piece of the page that the robot picks.";
        let finding = Finding::warning("description.missing", text.into());
        found.push(match facts.descriptions.first() {
            Some(empty) => finding.on(&empty.at),
            None => finding.missing_from(facts.head.as_ref()),
        });
        return;
    };
    if said.len() > 1 {
        let text = format!(
            "The page has {} descriptions. A robot takes one of them, and not always the one that was meant.",
            said.len()
        );
        found.push(Finding::warning("description.twice", text).on(&said[1].at));
    }
    let same: Vec<&str> =
        others.iter().filter(|other| other.description == first.text).map(|other| other.path.as_str()).collect();
    if !same.is_empty() {
        let text = format!(
            "The description is the same as on {}. A description says what this page has that the others do not.",
            listed(&same)
        );
        found.push(Finding::warning("description.same", text).on(&first.at));
    }
    let length = first.text.chars().count();
    if length > DESCRIPTION_LONG {
        let text =
            format!("The description is {length} characters long. Search results cut one at about {DESCRIPTION_LONG}.");
        found.push(Finding::warning("description.long", text).on(&first.at));
    }
}

/// An address as it is said in a finding: from the top of the site when it is the site's own.
fn shown(asker: &Asker, url: &Url) -> String {
    match asker.site().whose(url) {
        Whose::Own(path) => path,
        Whose::Other(other) => other.to_string(),
    }
}

fn canonical(facts: &Facts, about: &About, asker: &mut Asker, found: &mut Vec<Finding>) {
    let Some(said) = facts.canonicals.iter().find(|one| !one.text.is_empty()) else {
        let text = "The page does not name its canonical address (`link rel=\"canonical\"`). When the same page answers at several addresses, the robot then picks one by itself.";
        found.push(Finding::warning("canonical.missing", text.into()).missing_from(facts.head.as_ref()));
        return;
    };
    let Some(url) = asker.site().resolve(about.url, &said.text) else {
        let text = format!("The canonical address `{}` is not an address of the web.", said.text);
        found.push(Finding::error("canonical.gone", text).on(&said.at));
        return;
    };
    let path = match asker.site().whose(&url) {
        Whose::Other(other) => {
            let host = other.host_str().unwrap_or_default().to_string();
            let text = format!(
                "The canonical address points at another host, `{host}`: robots are told the page belongs there. If `{host}` is where this site is published, give it as the site's address, and the canonical is checked on this task's service."
            );
            found.push(Finding::error("canonical.elsewhere", text).on(&said.at));
            return;
        }
        Whose::Own(path) => path,
    };
    // The page names itself: it was just read, so it answers.
    if asker.site().whose(about.url) == Whose::Own(path.clone()) {
        return;
    }
    match asker.ask(&url, false) {
        Asked::Answer { status: 300..=399, to, .. } => {
            let to = to.map_or_else(String::new, |to| format!(" to `{to}`"));
            let text = format!(
                "The canonical address `{path}` redirects{to}. A canonical names the page itself, not a way to it."
            );
            found.push(Finding::error("canonical.redirects", text).on(&said.at));
        }
        Asked::Answer { status, .. } if status >= 400 => {
            let text = format!(
                "The canonical address `{path}` answers {status}: robots are sent to a page that is not there."
            );
            found.push(Finding::error("canonical.gone", text).on(&said.at));
        }
        Asked::Silent(why) => {
            let text = format!("The canonical address `{path}` does not answer ({why}).");
            found.push(Finding::error("canonical.gone", text).on(&said.at));
        }
        Asked::Answer { .. } | Asked::NotAsked => {}
    }
}

/// `nofollow` on the whole page, in a tag or in a header. `noindex` is not a finding by itself:
/// see the top of this file.
fn robots(facts: &Facts, about: &About, found: &mut Vec<Finding>) {
    let all = |said: &&Directives| said.who == "robots" && said.nofollow;
    if let Some(said) = facts.robots.iter().find(all) {
        let text = format!(
            "The page tells robots not to follow any of its links (`{}` in `meta name=\"robots\"`).",
            said.said
        );
        let finding = Finding::warning("robots.nofollow", text).about("meta");
        found.push(match &said.at {
            Some(at) => finding.on(at),
            None => finding,
        });
    }
    if let Some(said) = about.headers.iter().find(all) {
        let text = format!(
            "The server tells robots not to follow any link of the page (the header `X-Robots-Tag: {}`).",
            said.said
        );
        found.push(Finding::warning("robots.nofollow", text).about("header"));
    }
}

fn headings(facts: &Facts, found: &mut Vec<Finding>) {
    let mains: Vec<_> = facts.headings.iter().filter(|heading| heading.level == 1).collect();
    match mains.len() {
        0 => {
            let text = "The page has no main heading (`<h1>`): nothing says what the page is about.";
            found.push(Finding::error("h1.missing", text.into()).missing_from(facts.body.as_ref()));
        }
        1 => {}
        many => {
            let names: Vec<String> = mains.iter().take(3).map(|heading| quoted(&heading.text)).collect();
            let text = format!(
                "The page has {many} main headings (`<h1>`): {}. One says what the page is about; the rest are parts of it.",
                names.join(", ")
            );
            found.push(Finding::warning("h1.several", text).on(&mains[1].at));
        }
    }
    let jumps: Vec<_> = facts.headings.windows(2).filter(|pair| pair[1].level > pair[0].level + 1).collect();
    for pair in jumps.iter().take(MOST_ALIKE) {
        let (before, after) = (&pair[0], &pair[1]);
        let text = format!(
            "The headings skip a level: `<h{}>` {} comes right under `<h{}>` {}.",
            after.level,
            quoted(&after.text),
            before.level,
            quoted(&before.text)
        );
        let subject = format!("h{} {} under h{}", after.level, after.text, before.level);
        found.push(Finding::warning("headings.jump", text).on(&after.at).about(subject));
    }
    if jumps.len() > MOST_ALIKE {
        let text = format!("The headings skip a level in {} more places.", jumps.len() - MOST_ALIKE);
        found.push(Finding::warning("headings.jump", text).about("more"));
    }
}

/// The codes `hreflang` takes, read once from the table kept beside this file.
struct Codes {
    languages: HashSet<String>,
    regions: HashSet<String>,
    mistaken: HashMap<String, String>,
}

fn codes() -> &'static Codes {
    static CODES: OnceLock<Codes> = OnceLock::new();
    CODES.get_or_init(|| {
        let table: Value =
            serde_json::from_str(include_str!("languages.json")).expect("the table of languages is JSON");
        let words = |name: &str| table[name].as_str().unwrap_or_default().split(' ').map(str::to_string).collect();
        let mistaken = table["mistaken"].as_object().into_iter().flatten();
        Codes {
            languages: words("languages"),
            regions: words("regions"),
            mistaken: mistaken
                .filter_map(|(wrong, right)| Some((wrong.clone(), right.as_str()?.to_string())))
                .collect(),
        }
    })
}

/// What is wrong with a code of `hreflang`, in words. `None` for one that is right.
pub fn wrong_code(code: &str) -> Option<String> {
    let codes = codes();
    if code.eq_ignore_ascii_case("x-default") {
        return None;
    }
    if code.is_empty() {
        return Some("it is empty".into());
    }
    if code.contains('_') {
        return Some(format!("it is written with an underscore; with a hyphen it is `{}`", code.replace('_', "-")));
    }
    let mut parts = code.split('-');
    let language = parts.next().unwrap_or_default();
    let letters = |part: &str| part.chars().all(|sign| sign.is_ascii_alphabetic());
    match language.len() {
        2 if codes.languages.contains(&language.to_ascii_lowercase()) => {}
        // Languages that have no code of two letters have one of three; those are not listed here.
        3 if letters(language) => {}
        _ => return Some(format!("`{language}` is not the code of a language")),
    }
    let rest: Vec<&str> = parts.collect();
    let (script, region) = match rest.as_slice() {
        [] => (None, None),
        [one] if one.len() == 4 => (Some(*one), None),
        [one] => (None, Some(*one)),
        [script, region] => (Some(*script), Some(*region)),
        _ => return Some("it has more parts than a language, a script and a region".into()),
    };
    if script.is_some_and(|script| script.len() != 4 || !letters(script)) {
        return Some(format!("`{}` is not the code of a script", script.unwrap_or_default()));
    }
    let region = region?;
    let upper = region.to_ascii_uppercase();
    let number = region.len() == 3 && region.chars().all(|sign| sign.is_ascii_digit());
    if codes.regions.contains(&upper) || number {
        return None;
    }
    Some(match codes.mistaken.get(&upper) {
        Some(right) => format!("`{region}` is not the code of a region; `{language}-{right}` is what is meant"),
        None => format!("`{region}` is not the code of a region"),
    })
}

fn languages(facts: &Facts, about: &About, asker: &mut Asker, found: &mut Vec<Finding>) {
    if facts.lang.is_none() {
        let text = "The page does not say what language it is in (`<html lang>`).";
        let finding = Finding::error("lang.missing", text.into());
        found.push(match &facts.root {
            Some(root) => finding.on(root),
            None => finding,
        });
    }
    let mut named = HashSet::new();
    let mut asked = 0;
    for alternate in &facts.alternates {
        if let Some(why) = wrong_code(&alternate.lang) {
            let text = format!("`{}` is not a code `hreflang` takes: {why}. Robots drop the line.", alternate.lang);
            found.push(Finding::error("hreflang.code", text).on(&alternate.at).about(alternate.lang.clone()));
            continue;
        }
        if alternate.lang.eq_ignore_ascii_case("x-default") {
            continue;
        }
        named.insert(alternate.lang.to_ascii_lowercase());
        let Some(url) = asker.site().resolve(about.url, &alternate.href) else { continue };
        // The page naming itself in its own language has nothing to be named back by.
        if asker.site().same_page(&url, about.url) || asked >= MOST_LANGUAGES {
            continue;
        }
        asked += 1;
        let there = shown(asker, &url);
        let lang = &alternate.lang;
        let problem = match asker.ask(&url, true) {
            Asked::Answer { status: 200, body: Some(body), .. } => {
                let other = Facts::read(&Dom::parse(&body, false), false);
                let returns = other.alternates.iter().any(|back| {
                    asker.site().resolve(&url, &back.href).is_some_and(|back| asker.site().same_page(&back, about.url))
                });
                (!returns).then(|| format!("`{there}`, named as this page in `{lang}`, does not name this page in return. Robots take `hreflang` only when both pages name each other."))
            }
            Asked::Answer { status, .. } => Some(format!(
                "`{there}`, named as this page in `{lang}`, answers {status}, so it cannot name this page in return."
            )),
            Asked::Silent(why) => Some(format!("`{there}`, named as this page in `{lang}`, does not answer ({why}).")),
            Asked::NotAsked => None,
        };
        if let Some(text) = problem {
            found.push(Finding::error("hreflang.noreturn", text).on(&alternate.at).about(alternate.lang.clone()));
        }
    }
    let has_default = facts.alternates.iter().any(|alternate| alternate.lang.eq_ignore_ascii_case("x-default"));
    if named.len() > 1 && !has_default {
        let text = format!(
            "The page names itself in {} languages and has no `hreflang=\"x-default\"`: nothing says which one a reader of any other language gets.",
            named.len()
        );
        found.push(Finding::warning("hreflang.default", text).missing_from(facts.head.as_ref()));
    }
}

fn pictures(facts: &Facts, found: &mut Vec<Finding>) {
    let bare: Vec<_> = facts.images.iter().filter(|image| image.alt.is_none() && !image.decorative).collect();
    for image in bare.iter().take(MOST_ALIKE) {
        let which = if image.src.is_empty() {
            String::new()
        } else {
            format!(": `{}`", image.src.chars().take(120).collect::<String>())
        };
        let text = format!(
            "A picture has no description (`alt`){which}. A robot cannot see it, and neither can a screen reader. A picture that is only decoration says so with `alt=\"\"`."
        );
        found.push(Finding::warning("img.alt", text).on(&image.at).about(image.src.clone()));
    }
    if bare.len() > MOST_ALIKE {
        let text = format!("{} more pictures have no description (`alt`).", bare.len() - MOST_ALIKE);
        found.push(Finding::warning("img.alt", text).about("more"));
    }
}

fn social(facts: &Facts, about: &About, asker: &mut Asker, found: &mut Vec<Finding>) {
    let what = [
        ("og:title", "og.title", "a title"),
        ("og:description", "og.description", "a description"),
        ("og:image", "og.image", "a picture"),
    ];
    for (name, kind, thing) in what {
        if facts.social(name).is_none() {
            let text = format!(
                "The page has no `{name}`: a link to it shared in a chat or a social network gets {thing} that the network picks by itself, or none."
            );
            found.push(Finding::warning(kind, text).missing_from(facts.head.as_ref()));
        }
    }
    let mut asked: Vec<Url> = Vec::new();
    for (name, kind) in [("og:image", "og.image.answer"), ("twitter:image", "twitter.image.answer")] {
        let Some(said) = facts.social(name) else { continue };
        let Some(url) = asker.site().resolve(about.url, &said.text) else {
            let text =
                format!("The picture for shared links (`{name}`) is not at an address of the web: `{}`.", said.text);
            found.push(Finding::error(kind, text).on(&said.at));
            continue;
        };
        // The same picture under both names is asked once.
        if asked.contains(&url) {
            continue;
        }
        asked.push(url.clone());
        let there = shown(asker, &url);
        let problem = match asker.ask(&url, false) {
            Asked::Answer { status: 200, .. } | Asked::NotAsked => None,
            Asked::Answer { status, .. } => Some(format!("answers {status}")),
            Asked::Silent(why) => Some(format!("does not answer ({why})")),
        };
        if let Some(problem) = problem {
            let text = format!(
                "The picture for shared links (`{name}`) {problem}: `{there}`. A shared link is then shown without a picture."
            );
            found.push(Finding::error(kind, text).on(&said.at));
        }
    }
}

fn viewport(facts: &Facts, found: &mut Vec<Finding>) {
    let Some(said) = facts.viewports.first() else {
        let text = "The page has no `meta name=\"viewport\"`, so a phone shows it as a desktop page made small, and robots count it as not made for phones.";
        found.push(Finding::error("viewport.missing", text.into()).missing_from(facts.head.as_ref()));
        return;
    };
    let plain: String = said.text.chars().filter(|sign| !sign.is_whitespace()).collect::<String>().to_ascii_lowercase();
    if plain.split([',', ';']).any(|part| matches!(part, "user-scalable=no" | "user-scalable=0")) {
        let text = "The page forbids zooming (`user-scalable=no`): a reader who needs larger letters cannot have them.";
        found.push(Finding::warning("viewport.noscale", text.into()).on(&said.at));
    }
}

/// What is known of schema.org, read once from the table kept beside this file.
struct Schema {
    required: HashMap<String, Vec<String>>,
    /// A narrower type, and the type of the table it is held to.
    like: HashMap<String, String>,
    known: HashSet<String>,
}

fn schema() -> &'static Schema {
    static SCHEMA: OnceLock<Schema> = OnceLock::new();
    SCHEMA.get_or_init(|| {
        let table: Value = serde_json::from_str(include_str!("schema.json")).expect("the table of schema.org is JSON");
        let words = |value: &Value| -> Vec<String> {
            value.as_array().into_iter().flatten().filter_map(|word| word.as_str().map(str::to_string)).collect()
        };
        let pairs = |name: &str| table[name].as_object().cloned().unwrap_or_default();
        Schema {
            required: pairs("required").iter().map(|(kind, fields)| (kind.clone(), words(fields))).collect(),
            like: pairs("like")
                .iter()
                .flat_map(|(wide, narrow)| words(narrow).into_iter().map(move |narrow| (narrow, wide.clone())))
                .collect(),
            known: words(&table["known"]).into_iter().collect(),
        }
    })
}

/// The type of the table a type is held to: `BlogPosting` is held to what an `Article` must have.
/// A type the table does not narrow is held to itself.
pub(super) fn wide_type(kind: &str) -> &str {
    let kind = plain(kind);
    schema().like.get(kind).map_or(kind, String::as_str)
}

/// A name of schema.org without what says it is one: "name" of "schema:name" and of "https://schema.org/name".
fn plain(name: &str) -> &str {
    let name = name.trim();
    ["https://schema.org/", "http://schema.org/", "schema:"]
        .iter()
        .find_map(|start| name.strip_prefix(start))
        .unwrap_or(name)
}

/// Whether a block says its words are those of schema.org, or does not say whose they are.
fn speaks_schema_org(block: &Value) -> bool {
    match block.get("@context") {
        None => true,
        Some(context) => context.to_string().contains("schema.org"),
    }
}

fn has_value(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::String(text)) => !text.trim().is_empty(),
        Some(Value::Array(list)) => !list.is_empty(),
        Some(Value::Object(fields)) => !fields.is_empty(),
        Some(_) => true,
    }
}

/// Checks one thing a page describes, and the things inside it. `how` is "JSON-LD" or "microdata".
fn thing(value: &Value, how: &str, at: &At, depth: usize, found: &mut Vec<Finding>) {
    // A page that nests things without end is not followed there.
    if depth > 12 {
        return;
    }
    match value {
        Value::Array(list) => list.iter().for_each(|one| thing(one, how, at, depth + 1, found)),
        Value::Object(fields) => {
            let schema = schema();
            let kinds: Vec<&str> = match fields.get("@type") {
                Some(Value::String(kind)) => vec![plain(kind)],
                Some(Value::Array(kinds)) => kinds.iter().filter_map(Value::as_str).map(plain).collect(),
                _ => Vec::new(),
            };
            let has = |field: &str| fields.iter().any(|(name, value)| plain(name) == field && has_value(Some(value)));
            for kind in kinds {
                if !schema.known.contains(kind) {
                    let text = format!(
                        "`{kind}` in the page's {how} is not a type of schema.org that is known here. If it is misspelt, robots read nothing of what it describes."
                    );
                    found.push(Finding::warning("schema.unknown", text).on(at).about(kind));
                    continue;
                }
                let held_to = schema.like.get(kind).map_or(kind, String::as_str);
                for field in schema.required.get(held_to).into_iter().flatten().filter(|field| !has(field)) {
                    let text = format!(
                        "The `{kind}` the page describes in {how} has no `{field}`. Without it robots do not take the description."
                    );
                    found.push(Finding::error("schema.required", text).on(at).about(format!("{kind}.{field}")));
                }
            }
            for (_, inner) in fields.iter().filter(|(name, _)| name.as_str() != "@context") {
                thing(inner, how, at, depth + 1, found);
            }
        }
        _ => {}
    }
}

fn structured(facts: &Facts, found: &mut Vec<Finding>) {
    for (index, block) in facts.json_ld.iter().enumerate() {
        match serde_json::from_str::<Value>(&block.text) {
            Ok(value) if speaks_schema_org(&value) => thing(&value, "JSON-LD", &block.at, 0, found),
            Ok(_) => {}
            Err(why) => {
                let text = format!(
                    "A block of JSON-LD cannot be read: {why}. A robot that cannot read a block takes nothing from it."
                );
                found.push(Finding::error("jsonld.broken", text).on(&block.at).about((index + 1).to_string()));
            }
        }
    }
    for (item, at) in &facts.microdata {
        if speaks_schema_org(item) {
            thing(item, "microdata", at, 0, found);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preview::Target;
    use crate::seo::fetch::Site;
    use crate::seo::testing::{Answer, serve};

    /// A page that has everything the table asks for.
    const GOOD: &str = r#"<!doctype html><html lang="en"><head>
        <title>Green tea from Uji, loose leaf</title>
        <meta name="description" content="Loose leaf green tea, picked in May and shipped in a week.">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <link rel="canonical" href="/tea">
        <meta property="og:title" content="Green tea from Uji">
        <meta property="og:description" content="Loose leaf green tea.">
        <meta property="og:image" content="/tea.png">
        <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"Sencha"}</script>
        </head><body><h1>Green tea</h1><h2>Sencha</h2><h3>How to brew</h3><h2>Shipping</h2>
        <img src="/tea.png" alt="A cup of sencha"><p>Picked in May.</p></body></html>"#;

    /// The findings of a page that stands at `/tea` of a service that answers for nothing else.
    fn found_with(html: &str, others: &[Other], headers: &[Directives]) -> Vec<Finding> {
        let port = serve(|request| match request.path.as_str() {
            "/tea" | "/tea.png" => Answer::status(200),
            _ => Answer::status(404),
        });
        let site = Site::of(Target::parse(&format!("localhost:{port}")).unwrap());
        let url = site.url_of("/tea");
        let facts = Facts::read(&Dom::parse(html, true), true);
        of(&facts, &About { url: &url, headers, others }, &mut Asker::new(site, false))
    }

    fn found(html: &str) -> Vec<Finding> {
        found_with(html, &[], &[])
    }

    fn kinds(found: &[Finding]) -> Vec<(&'static str, Level)> {
        found.iter().map(|finding| (finding.kind, finding.level)).collect()
    }

    /// The good page with one piece of it written another way.
    fn with(from: &str, to: &str) -> Vec<Finding> {
        assert!(GOOD.contains(from), "the good page has no {from}");
        found(&GOOD.replace(from, to))
    }

    use Level::{Error, Warning};

    #[test]
    fn a_page_that_has_everything_has_no_findings() {
        assert_eq!(found(GOOD), []);
    }

    #[test]
    fn a_missing_an_empty_a_short_and_a_long_title() {
        let none = with("<title>Green tea from Uji, loose leaf</title>", "");
        assert_eq!(kinds(&none), [("title.missing", Error)]);
        assert_eq!(none[0].text, "The page has no title.");
        assert!(none[0].element.is_none() && none[0].near, "what is missing is said to be near the head");
        assert_eq!(none[0].at.as_ref().unwrap().written, "<head>");

        let empty = with("Green tea from Uji, loose leaf", "  ");
        assert_eq!(kinds(&empty), [("title.missing", Error)]);
        assert_eq!(empty[0].text, "The page's title is empty.");
        assert_eq!(empty[0].element.as_deref(), Some("<title>"));

        let short = with("Green tea from Uji, loose leaf", "Tea shop");
        assert_eq!(kinds(&short), [("title.short", Warning)]);
        assert_eq!(
            short[0].text,
            "The title is 8 characters long: “Tea shop”. Under 15 it says little in a list of results."
        );
        // Fifteen characters are enough, sixty are not too many; letters count, not bytes.
        assert_eq!(with("Green tea from Uji, loose leaf", "Зелёный чай Удзи"), []);
        assert_eq!(with("Green tea from Uji, loose leaf", &"x".repeat(60)), []);
        let long = with("Green tea from Uji, loose leaf", &"x".repeat(61));
        assert_eq!(kinds(&long), [("title.long", Warning)]);
        assert_eq!(long[0].text, "The title is 61 characters long. Search results cut a title at about 60.");
    }

    #[test]
    fn the_same_title_or_description_as_another_page_of_the_task() {
        let other = |path: &str, title: &str, description: &str| Other {
            path: path.into(),
            title: title.into(),
            description: description.into(),
            canonical: String::new(),
        };
        let others = [
            other("/about", "Green tea from Uji, loose leaf", "About us."),
            other("/cups", "Cups", "Loose leaf green tea, picked in May and shipped in a week."),
            other("/pots", "Green tea from Uji, loose leaf", ""),
        ];
        let said = found_with(GOOD, &others, &[]);
        assert_eq!(kinds(&said), [("title.same", Error), ("description.same", Warning)]);
        assert_eq!(
            said[0].text,
            "The title “Green tea from Uji, loose leaf” is also the title of `/about`, `/pots`. Each page needs a title of its own to be told apart in search results."
        );
        assert!(said[1].text.starts_with("The description is the same as on `/cups`."), "{}", said[1].text);
        // The same page under another address names the same canonical: it is one page, not two alike.
        let twin = Other { canonical: "/tea".into(), ..other("/tea?size=2", "Green tea from Uji, loose leaf", "") };
        assert_eq!(found_with(GOOD, std::slice::from_ref(&twin), &[]), []);
        let nameless = GOOD.replace(r#"<link rel="canonical" href="/tea">"#, "");
        assert_eq!(
            kinds(&found_with(&nameless, &[twin], &[])),
            [("title.same", Error), ("canonical.missing", Warning)]
        );
    }

    #[test]
    fn a_missing_a_doubled_and_a_long_description() {
        let line = r#"<meta name="description" content="Loose leaf green tea, picked in May and shipped in a week.">"#;
        let none = with(line, "");
        assert_eq!(kinds(&none), [("description.missing", Warning)]);
        assert!(none[0].text.starts_with("The page has no description"));
        assert_eq!(kinds(&with(line, r#"<meta name="description" content=" ">"#)), [("description.missing", Warning)]);
        let twice = with(line, &format!("{line}{}", line.replace("Loose", "Fine")));
        assert_eq!(kinds(&twice), [("description.twice", Warning)]);
        let long = with("Loose leaf green tea, picked in May and shipped in a week.", &"y".repeat(161));
        assert_eq!(kinds(&long), [("description.long", Warning)]);
        assert_eq!(long[0].text, "The description is 161 characters long. Search results cut one at about 160.");
        assert_eq!(with("Loose leaf green tea, picked in May and shipped in a week.", &"y".repeat(160)), []);
    }

    #[test]
    fn a_canonical_that_is_missing_elsewhere_gone_or_a_redirect() {
        let line = r#"<link rel="canonical" href="/tea">"#;
        let none = with(line, "");
        assert_eq!(kinds(&none), [("canonical.missing", Warning)]);
        let away = with(line, r#"<link rel="canonical" href="https://other.example/tea">"#);
        assert_eq!(kinds(&away), [("canonical.elsewhere", Error)]);
        assert!(
            away[0].text.starts_with("The canonical address points at another host, `other.example`"),
            "{}",
            away[0].text
        );
        let gone = with(line, r#"<link rel="canonical" href="/tea-old">"#);
        assert_eq!(kinds(&gone), [("canonical.gone", Error)]);
        assert_eq!(
            gone[0].text,
            "The canonical address `/tea-old` answers 404: robots are sent to a page that is not there."
        );
        assert_eq!(gone[0].element.as_deref(), Some(r#"<link rel="canonical" href="/tea-old">"#));
        let not_one = with(line, r#"<link rel="canonical" href="javascript:void(0)">"#);
        assert_eq!(kinds(&not_one), [("canonical.gone", Error)]);
    }

    #[test]
    fn a_canonical_is_asked_on_the_tasks_own_service_once_the_site_says_where_it_is_published() {
        let port = serve(|request| match request.path.as_str() {
            "/tea" | "/tea.png" => Answer::status(200),
            "/old" => Answer::redirect(301, "/tea"),
            _ => Answer::status(404),
        });
        let check = |canonical: &str, published: Option<&str>| {
            let mut site = Site::of(Target::parse(&format!("localhost:{port}")).unwrap());
            site.published = published.map(|at| Site::published_at(at).unwrap());
            let url = site.url_of("/tea");
            let html = GOOD.replace(r#"href="/tea""#, &format!("href=\"{canonical}\""));
            let facts = Facts::read(&Dom::parse(&html, true), true);
            of(&facts, &About { url: &url, headers: &[], others: &[] }, &mut Asker::new(site, false))
        };
        assert_eq!(kinds(&check("https://shop.example/tea", None)), [("canonical.elsewhere", Error)]);
        assert_eq!(check("https://shop.example/tea", Some("shop.example")), []);
        let moved = check("https://shop.example/old", Some("shop.example"));
        assert_eq!(kinds(&moved), [("canonical.redirects", Error)]);
        assert_eq!(
            moved[0].text,
            "The canonical address `/old` redirects to `/tea`. A canonical names the page itself, not a way to it."
        );
        assert_eq!(kinds(&check("https://shop.example/gone", Some("shop.example"))), [("canonical.gone", Error)]);
        // Another host stays another host.
        assert_eq!(kinds(&check("https://other.example/tea", Some("shop.example"))), [("canonical.elsewhere", Error)]);
    }

    #[test]
    fn nofollow_on_the_whole_page_in_a_tag_or_in_a_header() {
        let tag = with("<title>", r#"<meta name="robots" content="index, nofollow"><title>"#);
        assert_eq!(kinds(&tag), [("robots.nofollow", Warning)]);
        assert!(tag[0].text.contains("`index, nofollow` in `meta name=\"robots\"`"), "{}", tag[0].text);
        // Said to one robot only, it is not said of the whole page; and noindex alone is no finding here.
        assert_eq!(with("<title>", r#"<meta name="googlebot" content="nofollow"><title>"#), []);
        assert_eq!(with("<title>", r#"<meta name="robots" content="noindex"><title>"#), []);
        let header = found_with(GOOD, &[], &[crate::seo::page::header_robots("none")]);
        assert_eq!(kinds(&header), [("robots.nofollow", Warning)]);
        assert!(header[0].text.contains("the header `X-Robots-Tag: none`"), "{}", header[0].text);
        assert_eq!(found_with(GOOD, &[], &[crate::seo::page::header_robots("googlebot: nofollow")]), []);
    }

    #[test]
    fn no_main_heading_several_of_them_and_levels_that_jump() {
        let none = with("<h1>Green tea</h1>", "<h2>Green tea</h2>");
        assert_eq!(kinds(&none), [("h1.missing", Error)]);
        assert_eq!(none[0].at.as_ref().unwrap().written, "<body>");
        let several = with("<h2>Shipping</h2>", "<h1>Shipping</h1><h1>More</h1>");
        assert_eq!(kinds(&several), [("h1.several", Warning)]);
        assert!(several[0].text.starts_with("The page has 3 main headings (`<h1>`): “Green tea”, “Shipping”, “More”."));
        let jump = with("<h3>How to brew</h3>", "<h4>How to brew</h4><h6>Water</h6>");
        assert_eq!(kinds(&jump), [("headings.jump", Warning), ("headings.jump", Warning)]);
        assert_eq!(jump[0].text, "The headings skip a level: `<h4>` “How to brew” comes right under `<h2>` “Sencha”.");
        assert_ne!(jump[0].key(), jump[1].key());
        // Going back up any number of levels is how a page is written.
        assert_eq!(with("<h2>Shipping</h2>", "<h4>Deep</h4><h2>Shipping</h2>"), []);
    }

    #[test]
    fn the_language_of_the_page_and_the_codes_of_its_other_languages() {
        let none = with(r#"<html lang="en">"#, "<html>");
        assert_eq!(kinds(&none), [("lang.missing", Error)]);
        assert_eq!(none[0].text, "The page does not say what language it is in (`<html lang>`).");

        for right in ["en", "EN-gb", "de-AT", "zh-Hant", "zh-Hans-CN", "es-419", "x-default", "fil"] {
            assert_eq!(wrong_code(right), None, "{right}");
        }
        assert_eq!(wrong_code("en-UK").unwrap(), "`UK` is not the code of a region; `en-GB` is what is meant");
        assert_eq!(wrong_code("en_US").unwrap(), "it is written with an underscore; with a hyphen it is `en-US`");
        assert_eq!(wrong_code("xx").unwrap(), "`xx` is not the code of a language");
        assert_eq!(wrong_code("english").unwrap(), "`english` is not the code of a language");
        assert_eq!(wrong_code("en-USA").unwrap(), "`USA` is not the code of a region");
        assert!(wrong_code("").is_some() && wrong_code("en-Latn-US-x").is_some());

        let wrong = with("<title>", r#"<link rel="alternate" hreflang="en-UK" href="/tea"><title>"#);
        assert_eq!(kinds(&wrong), [("hreflang.code", Error)]);
        assert!(wrong[0].text.starts_with("`en-UK` is not a code `hreflang` takes: `UK` is not the code of a region"));
    }

    #[test]
    fn a_page_in_another_language_must_name_this_one_in_return() {
        let port = serve(|request| match request.path.as_str() {
            "/de/tea" => Answer::html(r#"<link rel="alternate" hreflang="en" href="/tea">"#),
            "/fr/tea" => Answer::html(r#"<link rel="alternate" hreflang="en" href="/coffee">"#),
            "/tea.png" => Answer::status(200),
            _ => Answer::status(404),
        });
        let site = Site::of(Target::parse(&format!("localhost:{port}")).unwrap());
        let url = site.url_of("/tea");
        let check = |links: &str| {
            let facts = Facts::read(&Dom::parse(&GOOD.replace("<title>", &format!("{links}<title>")), true), true);
            of(&facts, &About { url: &url, headers: &[], others: &[] }, &mut Asker::new(site.clone(), false))
        };
        let link = |lang: &str, href: &str| format!(r#"<link rel="alternate" hreflang="{lang}" href="{href}">"#);
        // Both name each other, and the page may name itself: nothing to say but the missing x-default.
        let good = check(&format!("{}{}", link("en", "/tea"), link("de", "/de/tea")));
        assert_eq!(kinds(&good), [("hreflang.default", Warning)]);
        assert!(good[0].text.starts_with("The page names itself in 2 languages and has no `hreflang=\"x-default\"`"));
        assert_eq!(check(&format!("{}{}{}", link("en", "/tea"), link("de", "/de/tea"), link("x-default", "/tea"))), []);

        let one_way = check(&format!("{}{}", link("fr", "/fr/tea"), link("x-default", "/tea")));
        assert_eq!(kinds(&one_way), [("hreflang.noreturn", Error)]);
        assert!(
            one_way[0].text.starts_with("`/fr/tea`, named as this page in `fr`, does not name this page in return.")
        );
        let gone = check(&link("it", "/it/tea"));
        assert_eq!(kinds(&gone), [("hreflang.noreturn", Error)]);
        assert_eq!(
            gone[0].text,
            "`/it/tea`, named as this page in `it`, answers 404, so it cannot name this page in return."
        );
        // A page on another host is not asked unless that was allowed, and then nothing is said of it.
        assert_eq!(check(&link("ja", "https://jp.shop.example/tea")), []);
    }

    #[test]
    fn a_picture_that_carries_meaning_needs_a_description() {
        let bare = with(r#"<img src="/tea.png" alt="A cup of sencha">"#, r#"<img src="/tea.png"><img src="/tea.png">"#);
        assert_eq!(kinds(&bare), [("img.alt", Warning), ("img.alt", Warning)]);
        assert!(bare[0].text.starts_with("A picture has no description (`alt`): `/tea.png`."));
        assert_eq!((bare[0].subject.as_str(), bare[1].subject.as_str()), ("/tea.png", "/tea.png #2"));
        // Decoration that says so, a pixel for counting visits, and a picture nobody is shown are left alone.
        let quiet = r#"<img src="/a.png" alt=""><img src="/p.gif" width="1" height="1"><img src="/b.png" aria-hidden="true"><div hidden><img src="/c.png"></div>"#;
        assert_eq!(with(r#"<img src="/tea.png" alt="A cup of sencha">"#, quiet), []);
        let many: String = (0..20).map(|n| format!(r#"<img src="/{n}.png">"#)).collect();
        let said = with(r#"<img src="/tea.png" alt="A cup of sencha">"#, &many);
        assert_eq!(said.len(), 16);
        assert_eq!(said[15].text, "5 more pictures have no description (`alt`).");
    }

    #[test]
    fn the_tags_for_shared_links_and_whether_their_picture_answers() {
        let none = with(r#"<meta property="og:title" content="Green tea from Uji">"#, "");
        assert_eq!(kinds(&none), [("og.title", Warning)]);
        assert!(none[0].text.starts_with("The page has no `og:title`: a link to it shared"));
        let bare = found(&GOOD.replace("og:description", "x:description").replace("og:image", "x:image"));
        assert_eq!(kinds(&bare), [("og.description", Warning), ("og.image", Warning)]);
        let gone = with(r#"content="/tea.png""#, r#"content="/missing.png""#);
        assert_eq!(kinds(&gone), [("og.image.answer", Error)]);
        assert_eq!(
            gone[0].text,
            "The picture for shared links (`og:image`) answers 404: `/missing.png`. A shared link is then shown without a picture."
        );
        let card = with("<title>", r#"<meta name="twitter:image" content="/card.png"><title>"#);
        assert_eq!(kinds(&card), [("twitter.image.answer", Error)]);
        // The same picture under both names is one picture.
        assert_eq!(with("<title>", r#"<meta name="twitter:image" content="/tea.png"><title>"#), []);
        // On another host it is not asked unless that was allowed.
        assert_eq!(with(r#"content="/tea.png""#, r#"content="https://cdn.example/tea.png""#), []);
    }

    #[test]
    fn a_picture_on_another_host_is_asked_when_that_is_allowed() {
        let own = serve(|_| Answer::status(200));
        let cdn =
            serve(
                |request| {
                    if request.path == "/tea.png" { Answer::status(200) } else { Answer::redirect(302, "/tea.png") }
                },
            );
        let site = Site::of(Target::parse(&format!("localhost:{own}")).unwrap());
        let url = site.url_of("/tea");
        let check = |picture: &str, outside: bool| {
            let html = GOOD.replace(r#"content="/tea.png""#, &format!("content=\"http://localhost:{cdn}{picture}\""));
            let mut asker = Asker::new(site.clone(), outside);
            let said = of(
                &Facts::read(&Dom::parse(&html, true), true),
                &About { url: &url, headers: &[], others: &[] },
                &mut asker,
            );
            (said, asker.not_asked)
        };
        let (said, not_asked) = check("/moved.png", false);
        assert_eq!(said, []);
        assert_eq!(not_asked, [format!("http://localhost:{cdn}/moved.png")], "what was not asked is told");
        let (said, not_asked) = check("/moved.png", true);
        assert_eq!(kinds(&said), [("og.image.answer", Error)]);
        assert!(said[0].text.contains("answers 302"), "a redirect is not the picture: {}", said[0].text);
        assert!(not_asked.is_empty());
        assert_eq!(check("/tea.png", true).0, []);
    }

    #[test]
    fn no_viewport_and_one_that_forbids_zooming() {
        let line = r#"<meta name="viewport" content="width=device-width, initial-scale=1">"#;
        assert_eq!(kinds(&with(line, "")), [("viewport.missing", Error)]);
        for fixed in ["width=device-width, user-scalable=no", "width=device-width,USER-SCALABLE = 0"] {
            let said = with(line, &format!(r#"<meta name="viewport" content="{fixed}">"#));
            assert_eq!(kinds(&said), [("viewport.noscale", Warning)], "{fixed}");
        }
        assert_eq!(with(line, r#"<meta name="viewport" content="width=device-width, user-scalable=yes">"#), []);
    }

    #[test]
    fn schema_org_that_cannot_be_read_lacks_a_field_or_names_an_unknown_type() {
        let block = r#"{"@context":"https://schema.org","@type":"Product","name":"Sencha"}"#;
        let json = |text: &str| with(block, text);
        let broken = json(r#"{"@type":"Product", name: "Sencha"}"#);
        assert_eq!(kinds(&broken), [("jsonld.broken", Error)]);
        assert!(
            broken[0].text.starts_with("A block of JSON-LD cannot be read: key must be a string at line 1 column 21."),
            "{}",
            broken[0].text
        );

        let nameless =
            json(r#"{"@context":"https://schema.org","@type":"Product","name":" ","offers":{"@type":"Offer"}}"#);
        assert_eq!(kinds(&nameless), [("schema.required", Error)]);
        assert_eq!(
            nameless[0].text,
            "The `Product` the page describes in JSON-LD has no `name`. Without it robots do not take the description."
        );
        assert_eq!(nameless[0].subject, "Product.name");

        // A narrower type is held to the type it is a kind of; several things may stand in a graph.
        let graph = json(
            r#"{"@context":"https://schema.org","@graph":[
                {"@type":"BlogPosting","author":{"@type":"Person"}},
                {"@type":["WebSite","Thing"],"schema:name":"Tea","https://schema.org/url":"https://shop.example"},
                {"@type":"BreadcrumbList","itemListElement":[{"@type":"ListItem","position":1},{"@type":"ListItem"}]},
                {"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"Hot?","acceptedAnswer":{"@type":"Answer"}}]},
                {"@id":"_:organization"}]}"#,
        );
        let subjects: Vec<_> = graph.iter().map(|finding| finding.subject.as_str()).collect();
        assert_eq!(subjects, ["BlogPosting.headline", "Person.name", "ListItem.position", "Answer.text"]);
        assert!(graph.iter().all(|finding| finding.kind == "schema.required"));

        let unknown = json(r#"{"@context":"https://schema.org","@type":"Prodcut","name":"Sencha"}"#);
        assert_eq!(kinds(&unknown), [("schema.unknown", Warning)]);
        assert!(
            unknown[0]
                .text
                .starts_with("`Prodcut` in the page's JSON-LD is not a type of schema.org that is known here.")
        );
        // Words of another vocabulary are not judged by schema.org.
        assert_eq!(json(r#"{"@context":"https://example.org/terms","@type":"Prodcut"}"#), []);
        assert_eq!(json(r#"[{"@context":"https://schema.org","@type":"Organization","name":"Tea"}]"#), []);
    }

    #[test]
    fn microdata_is_held_to_the_same_table() {
        let said = with(
            "<p>Picked in May.</p>",
            r#"<div itemscope itemtype="https://schema.org/Article"><span itemprop="author" itemscope itemtype="https://schema.org/Person"><b itemprop="name">Aiko</b></span></div>
               <div itemscope itemtype="https://schema.org/Teapot"></div><div itemscope itemtype="https://example.org/Thing"></div>"#,
        );
        assert_eq!(kinds(&said), [("schema.required", Error), ("schema.unknown", Warning)]);
        assert_eq!(
            said[0].text,
            "The `Article` the page describes in microdata has no `headline`. Without it robots do not take the description."
        );
        assert_eq!(said[1].subject, "Teapot");
    }

    #[test]
    fn the_tables_kept_as_data_can_be_read() {
        let schema = schema();
        assert_eq!(schema.required["Product"], ["name"]);
        assert_eq!(schema.like["NewsArticle"], "Article");
        for kind in ["Product", "Article", "FAQPage", "Organization", "Person", "BreadcrumbList", "WebSite"] {
            assert!(schema.required.contains_key(kind) && schema.known.contains(kind), "{kind}");
        }
        assert!(schema.like.keys().all(|narrow| schema.known.contains(narrow)));
        let codes = codes();
        assert_eq!((codes.languages.len(), codes.regions.len()), (184, 249));
    }
}
