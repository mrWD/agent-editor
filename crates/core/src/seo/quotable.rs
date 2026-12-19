//! How quotable a page is to an AI search, by rules a person can check.
//!
//! An AI answer is put together from passages of pages: a heading, the
//! paragraph under it, a row of a table, with the name of the source beside
//! it. Some pages give such passages up easily and some do not, and the
//! difference is in how the page is written, which can be read off its HTML:
//! one main heading, sections, an answer right under a heading that asks, lists
//! and tables, who wrote it and when, links to where its claims come from,
//! what it says of itself in schema.org, numbers in text.
//!
//! Each rule gives one line that says how the page stands and why that
//! matters. There is no score: a number out of a hundred would hide which
//! line it came from, and nobody knows the weights. Nothing here asks a model.
//! The page is read as the server sends it, with no script run, since that is
//! what nearly every AI crawler reads.

use super::dom::{Dom, Id};
use super::fetch::{Site, Whose};
use super::findings::{Place, wide_type};
use super::page::{Facts, in_order, squash};
use super::passages::{Note, Passage};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::sync::OnceLock;
use url::Url;

/// A page shorter than this needs no sections, lists or sources to be quoted whole.
const SHORT_PAGE: usize = 150;
/// A page of this many words or more is held to having a list or a table.
const LONG_PAGE: usize = 300;
/// The longest answer under a heading that asks which still reads as a direct one, in words.
const ANSWER_WORDS: usize = 80;
/// A paragraph longer than this is not quoted whole, in words.
const LONG_PARAGRAPH: usize = 150;
/// The words in the name or the description of a picture that make it a chart or a table.
const CHART_WORDS: [&str; 12] = [
    "chart",
    "graph",
    "diagram",
    "infographic",
    "table",
    "stats",
    "statistic",
    "pricing",
    "prices",
    "plot",
    "figures",
    "benchmark",
];
/// The parts of a page that are not its content: what stands in them is the same on every page.
const AROUND: [&str; 4] = ["nav", "header", "footer", "aside"];

/// How a line stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mark {
    /// It stands in the way of the page being read at all.
    Error,
    /// The page is harder to find or to quote for it.
    Warning,
    /// Worth knowing, and nothing to fix by itself.
    Note,
    /// As it should be.
    Good,
}

/// One line of the block "AI search": how something stands, and why it matters.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Line {
    /// Which rule it is, such as "quote.h1".
    pub kind: &'static str,
    pub level: Mark,
    pub text: String,
    /// Why it matters to an AI search, in a sentence.
    pub why: &'static str,
    /// What tells this line from another of its kind.
    pub subject: String,
    /// "new" or "before", once it was set against the base.
    pub against: Option<&'static str>,
    /// Where in the task's code the thing it is about was written, when that is known exactly.
    pub place: Option<Place>,
}

impl Line {
    pub fn new(level: Mark, kind: &'static str, text: String, why: &'static str) -> Line {
        Line { kind, level, text, why, subject: String::new(), against: None, place: None }
    }

    pub fn about(mut self, subject: impl Into<String>) -> Line {
        self.subject = subject.into();
        self
    }

    /// What tells this line from every other one: the same on the base means "as before".
    pub fn key(&self) -> String {
        format!("{} {}", self.kind, self.subject)
    }

    /// Whether there is something to do about it or to know of it: a line that is as it should be has neither.
    pub fn stands_out(&self) -> bool {
        self.level != Mark::Good
    }
}

fn quoted(text: &str) -> String {
    let short: String = text.chars().take(80).collect();
    if short.len() < text.len() { format!("“{short}…”") } else { format!("“{short}”") }
}

fn many(count: usize, one: &str, more: &str) -> String {
    format!("{count} {}", if count == 1 { one } else { more })
}

fn words_of(text: &str) -> usize {
    text.split_whitespace().count()
}

/// Whether an element is part of what the page is about, not of what stands around it on every page.
fn in_content(dom: &Dom, id: Id) -> bool {
    !AROUND.iter().any(|name| dom.inside(id, name) || dom.is(id, name))
}

/// Every value a thing of JSON-LD gives under one name, however deep it stands.
fn values_of<'a>(value: &'a Value, name: &str, into: &mut Vec<&'a Value>) {
    match value {
        Value::Array(list) => list.iter().for_each(|one| values_of(one, name, into)),
        Value::Object(fields) => {
            for (known, inner) in fields {
                if known == name {
                    into.push(inner);
                }
                values_of(inner, name, into);
            }
        }
        _ => {}
    }
}

/// What the page says of itself in schema.org, JSON-LD and microdata together.
fn described(facts: &Facts) -> Vec<Value> {
    let blocks = facts.json_ld.iter().filter_map(|block| serde_json::from_str::<Value>(&block.text).ok());
    blocks.chain(facts.microdata.iter().map(|(item, _)| item.clone())).collect()
}

fn says(described: &[Value], name: &str) -> bool {
    let mut found = Vec::new();
    described.iter().for_each(|value| values_of(value, name, &mut found));
    found.iter().any(|value| !value.is_null() && value.as_str() != Some(""))
}

/// The types the page describes, each as the type of the table it is held to: `BlogPosting` as `Article`.
fn types_described(described: &[Value]) -> HashSet<String> {
    let mut found = Vec::new();
    described.iter().for_each(|value| values_of(value, "@type", &mut found));
    let names = found.into_iter().flat_map(|value| match value {
        Value::String(kind) => vec![kind.as_str()],
        Value::Array(kinds) => kinds.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    });
    names.map(|kind| wide_type(kind).to_string()).collect()
}

/// A `<meta>` of the page by its name or its property, when it says anything.
fn meta<'a>(dom: &'a Dom, name: &str) -> Option<&'a str> {
    dom.elements().into_iter().filter_map(|id| dom.element(id)).find_map(|element| {
        let named = element.attr("name").or_else(|| element.attr("property"))?;
        let content = element.attr("content")?.trim();
        (element.name == "meta" && named.trim().eq_ignore_ascii_case(name) && !content.is_empty()).then_some(content)
    })
}

/// Whether an element is marked as naming something: by `rel`, by `itemprop`, or by a class.
fn marked(dom: &Dom, id: Id, words: &[&str]) -> bool {
    let Some(element) = dom.element(id) else { return false };
    let has = |attr: &str| {
        element.attr(attr).is_some_and(|value| {
            let value = value.to_ascii_lowercase();
            value.split(|sign: char| !sign.is_ascii_alphanumeric()).any(|part| words.contains(&part))
        })
    };
    has("rel") || has("itemprop") || has("class")
}

/// A day written out in a text: `2026-05-01`, `1 May 2026`, `May 1, 2026`, `01.05.2026`.
fn has_date(text: &str) -> bool {
    static DATE: OnceLock<Regex> = OnceLock::new();
    let date = DATE.get_or_init(|| {
        let month = "jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december";
        Regex::new(&format!(
            r"(?i)\b(?:(?:19|20)\d\d-\d\d-\d\d|\d{{1,2}}\.\d{{1,2}}\.(?:19|20)\d\d|\d{{1,2}}/\d{{1,2}}/(?:19|20)\d\d|\d{{1,2}}(?:st|nd|rd|th)?\s+(?:{month})\.?,?\s+(?:19|20)\d\d|(?:{month})\.?\s+\d{{1,2}}(?:st|nd|rd|th)?,?\s+(?:19|20)\d\d)\b"
        ))
        .expect("the shapes a day is written in")
    });
    date.is_match(text)
}

fn main_heading(facts: &Facts) -> Line {
    let why =
        "A model names a page by its main heading; with none, or with several, it has to guess what the page is about.";
    let mains: Vec<&str> =
        facts.headings.iter().filter(|heading| heading.level == 1).map(|heading| heading.text.as_str()).collect();
    match mains.as_slice() {
        [] => Line::new(Mark::Warning, "quote.h1", "The page has no main heading (`<h1>`).".into(), why),
        [one] => Line::new(Mark::Good, "quote.h1", format!("The page has one main heading: {}.", quoted(one)), why),
        several => {
            let text = format!(
                "The page has {} main headings (`<h1>`), such as {} and {}.",
                several.len(),
                quoted(several[0]),
                quoted(several[1])
            );
            Line::new(Mark::Warning, "quote.h1", text, why)
        }
    }
}

fn sections(facts: &Facts, words: usize) -> Line {
    let why = "A model quotes a passage with the heading it stands under; text with no headings is one undivided block to it.";
    let under =
        facts.headings.iter().filter(|heading| matches!(heading.level, 2 | 3) && !heading.text.is_empty()).count();
    let (level, text) = match (under, words) {
        (0, 0..SHORT_PAGE) => {
            (Mark::Good, format!("The page is short ({}), so it needs no sections.", many(words, "word", "words")))
        }
        (0, _) => (
            Mark::Warning,
            format!("The page has {words} words and no heading under the main one (`<h2>`, `<h3>`) to part them."),
        ),
        _ => (
            Mark::Good,
            format!("The text is parted into {} under `<h2>` and `<h3>`.", many(under, "section", "sections")),
        ),
    };
    Line::new(level, "quote.sections", text, why)
}

/// What stands right under a heading that is a question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Under {
    /// A short answer.
    Answer,
    /// Another heading, not an answer.
    Heading,
    /// Another question.
    Question,
    /// A paragraph of this many words.
    Long(usize),
}

/// The headings that are questions, in the text of a page in order (see `in_order`): where each
/// stands in it, and what stands right under it.
fn questions(read: &[(Option<u8>, String)]) -> Vec<(usize, Under)> {
    let mut found = Vec::new();
    for (index, (level, text)) in read.iter().enumerate() {
        if level.is_none() || !text.ends_with('?') {
            continue;
        }
        // The answer is what stands right under the question: a text, not the next heading.
        let under = read.get(index + 1).filter(|(level, _)| level.is_none()).map(|(_, text)| text);
        let stands = match under.map(|next| (words_of(next), next.ends_with('?'))) {
            None => Under::Heading,
            Some((_, true)) => Under::Question,
            Some((count, _)) if count > ANSWER_WORDS => Under::Long(count),
            Some(_) => Under::Answer,
        };
        found.push((index, stands));
    }
    found
}

fn answers(dom: &Dom) -> (Line, usize) {
    let why = "A heading that is the question people ask, with the answer in a sentence or two right under it, is what an AI answer lifts whole.";
    let read = in_order(dom, false);
    let found = questions(&read);
    let asked = found.len();
    let mut unanswered: Vec<String> = Vec::new();
    for (index, under) in found {
        let problem = match under {
            Under::Heading => "is followed by another heading, not by an answer".to_string(),
            Under::Question => "is followed by another question".to_string(),
            Under::Long(count) => format!("is followed by a paragraph of {count} words; the answer is somewhere in it"),
            Under::Answer => continue,
        };
        unanswered.push(format!("{} {problem}", quoted(&read[index].1)));
    }
    let (level, text) = match (asked, unanswered.len()) {
        (0, _) => (
            Mark::Note,
            "No heading of the page is a question, so there is no answer under one to look for.".to_string(),
        ),
        (_, 0) => (
            Mark::Good,
            format!(
                "{} followed by a short answer (up to {ANSWER_WORDS} words).",
                if asked == 1 {
                    "The one heading that is a question is".to_string()
                } else {
                    format!("All {asked} headings that are questions are")
                }
            ),
        ),
        (_, without) => (
            Mark::Warning,
            format!(
                "{without} of {} that are questions {} no short answer right under {}: {}.",
                many(asked, "heading", "headings"),
                if without == 1 { "has" } else { "have" },
                if without == 1 { "it" } else { "them" },
                unanswered.iter().take(3).cloned().collect::<Vec<_>>().join("; ")
            ),
        ),
    };
    (Line::new(level, "quote.answers", text, why), asked)
}

fn lists_and_tables(dom: &Dom, words: usize) -> Line {
    let why = "Steps, choices and figures set out as a list or a table are taken over as they are; out of a paragraph they have to be dug.";
    let count = |names: &[&str]| {
        let found = dom.elements().into_iter().filter(|id| names.iter().any(|name| dom.is(*id, name)));
        // A list inside a list is one list to a reader.
        found.filter(|id| in_content(dom, *id) && !names.iter().any(|name| dom.inside(*id, name))).count()
    };
    let (lists, tables) = (count(&["ul", "ol", "dl"]), count(&["table"]));
    let (level, text) = match (lists + tables, words) {
        (0, 0..LONG_PAGE) => {
            (Mark::Good, format!("The page is short ({}), so it needs no list or table.", many(words, "word", "words")))
        }
        (0, _) => (Mark::Warning, format!("The page has {words} words of running text and no list or table in it.")),
        _ => (
            Mark::Good,
            format!(
                "The page has {} and {} in its content.",
                many(lists, "list", "lists"),
                many(tables, "table", "tables")
            ),
        ),
    };
    Line::new(level, "quote.lists", text, why)
}

/// Whether a block is a paragraph too long to be quoted whole.
fn too_long(heading: Option<u8>, tag: &str, words: usize) -> bool {
    heading.is_none() && tag == "p" && words > LONG_PARAGRAPH
}

fn paragraphs(facts: &Facts) -> Line {
    let why =
        "A passage is quoted whole or not at all: a paragraph that says one thing is quotable, a wall of text is not.";
    let long: Vec<usize> = facts
        .blocks
        .iter()
        .filter(|block| too_long(block.heading, &block.tag, words_of(&block.text)))
        .map(|block| words_of(&block.text))
        .collect();
    match long.iter().max() {
        None => Line::new(
            Mark::Good,
            "quote.paragraphs",
            format!("No paragraph is longer than {LONG_PARAGRAPH} words."),
            why,
        ),
        Some(longest) => {
            let text = format!(
                "{} longer than {LONG_PARAGRAPH} words; the longest has {longest}.",
                if long.len() == 1 { "One paragraph is".to_string() } else { format!("{} paragraphs are", long.len()) }
            );
            Line::new(Mark::Warning, "quote.paragraphs", text, why)
        }
    }
}

/// A line that says who wrote the page: "By Jo Example".
fn by_line(text: &str) -> bool {
    let lower = text.to_lowercase();
    ["by ", "written by ", "author: ", "posted by "].iter().any(|start| lower.starts_with(start))
        && words_of(text) <= 12
}

/// The elements the page marks as naming its author.
fn authors(dom: &Dom) -> Vec<Id> {
    dom.elements().into_iter().filter(|id| marked(dom, *id, &["author", "byline"])).collect()
}

/// Whether the page names its author in the markup, and whether in the text a reader sees.
fn author_named(dom: &Dom, facts: &Facts, described: &[Value]) -> (bool, bool) {
    let named = authors(dom);
    let in_markup = says(described, "author") || meta(dom, "author").is_some() || !named.is_empty();
    let in_text = named.iter().any(|id| !squash(&dom.text(*id)).is_empty())
        || facts.blocks.iter().any(|block| block.heading.is_none() && by_line(&block.text));
    (in_markup, in_text)
}

fn author(dom: &Dom, facts: &Facts, described: &[Value]) -> Line {
    let why = "An answer that names its sources prefers one with a name on it: a model reads the author off the text, a search index off the markup.";
    let (level, text) = match author_named(dom, facts, described) {
        (true, true) => (Mark::Good, "The page names its author in the markup and in the text a reader sees."),
        (true, false) => (Mark::Warning, "The page names its author in the markup, and not in the text a reader sees."),
        (false, true) => (
            Mark::Warning,
            "The page names its author in its text, and not in the markup (`author` in JSON-LD, `meta name=\"author\"` or `rel=\"author\"`).",
        ),
        (false, false) => (Mark::Warning, "The page does not say who wrote it, in the markup or in the text."),
    };
    Line::new(level, "quote.author", text.into(), why)
}

/// What a page says of when it was written: in the markup, when it was published and changed,
/// and whether a `<time datetime>` names a day; and whether its text shows a date.
struct Dated {
    published: bool,
    modified: bool,
    in_markup: bool,
    in_text: bool,
}

fn dated(dom: &Dom, facts: &Facts, described: &[Value]) -> Dated {
    let times: Vec<Id> = dom.named(0, "time");
    let published = says(described, "datePublished") || meta(dom, "article:published_time").is_some();
    let modified = says(described, "dateModified") || meta(dom, "article:modified_time").is_some();
    let timed = times.iter().any(|id| dom.element(*id).is_some_and(|time| time.has("datetime")));
    let in_text = times.iter().any(|id| !squash(&dom.text(*id)).is_empty())
        || facts.blocks.iter().any(|block| has_date(&block.text));
    Dated { published, modified, in_markup: published || modified || timed, in_text }
}

fn dates(dom: &Dom, facts: &Facts, described: &[Value]) -> Line {
    let why = "A model weighs how fresh a page is. With no date it cannot, and a page that looks undated loses to one that says when it was written.";
    let Dated { published, modified, in_markup, in_text } = dated(dom, facts, described);
    let (level, text) = match (in_markup, in_text) {
        (true, true) => {
            let which = match (published, modified) {
                (true, true) => {
                    "The page says when it was published and when it was last changed, in the markup, and shows a date in its text."
                }
                (true, false) => {
                    "The page says when it was published, in the markup and in its text. It does not say when it was last changed (`dateModified`)."
                }
                (false, true) => {
                    "The page says when it was last changed, in the markup and in its text. It does not say when it was published (`datePublished`)."
                }
                (false, false) => {
                    "The page shows a date in its text and marks it with `<time>`. Schema.org would say which date it is (`datePublished`, `dateModified`)."
                }
            };
            (if published { Mark::Good } else { Mark::Warning }, which)
        }
        (true, false) => (Mark::Warning, "The page has a date in its markup, and none in the text a reader sees."),
        (false, true) => (
            Mark::Warning,
            "The page shows a date in its text, and does not say in the markup what it is (`datePublished` and `dateModified` in JSON-LD, or `<time datetime>`).",
        ),
        (false, false) => {
            (Mark::Warning, "The page does not say when it was published or changed, in the markup or in the text.")
        }
    };
    Line::new(level, "quote.dates", text.into(), why)
}

fn sources(dom: &Dom, site: &Site, url: &Url, words: usize) -> Line {
    let why = "A claim with a link to where it comes from is one a model trusts enough to repeat, and can check.";
    let mut hosts: HashSet<String> = HashSet::new();
    let mut links = 0usize;
    for id in dom.named(0, "a").into_iter().filter(|id| in_content(dom, *id)) {
        let href = dom.element(id).and_then(|link| link.attr("href")).unwrap_or_default();
        if let Some(Whose::Other(other)) = site.resolve(url, href).map(|to| site.whose(&to)) {
            links += 1;
            hosts.insert(other.host_str().unwrap_or_default().to_string());
        }
    }
    let (level, text) = match (links, words) {
        (0, 0..SHORT_PAGE) => (Mark::Note, "The page is short and links to no source outside the site.".to_string()),
        (0, _) => (
            Mark::Warning,
            "The text links to no source outside the site: nothing shows where its claims come from.".to_string(),
        ),
        _ => (
            Mark::Good,
            format!(
                "The text links to {} on {}.",
                many(links, "source", "sources"),
                many(hosts.len(), "other site", "other sites")
            ),
        ),
    };
    Line::new(level, "quote.sources", text, why)
}

fn schema(described: &[Value], questions: usize) -> Line {
    let why = "Schema.org says in so many words who published a page, who wrote it and what kind of page it is, so a model need not guess.";
    let found = types_described(described);
    let wanted = ["Article", "Organization", "Person", "FAQPage"];
    let (has, lacks): (Vec<&str>, Vec<&str>) = wanted.into_iter().partition(|kind| found.contains(*kind));
    let named = |kinds: &[&str]| kinds.iter().map(|kind| format!("`{kind}`")).collect::<Vec<_>>().join(", ");
    let (level, mut text) = match has.is_empty() {
        true => (Mark::Warning, format!("The page describes none of {} in schema.org.", named(&wanted))),
        false if lacks.is_empty() => (Mark::Good, format!("The page describes {} in schema.org.", named(&has))),
        false => (Mark::Good, format!("The page describes {} in schema.org, and not {}.", named(&has), named(&lacks))),
    };
    if questions >= 2 && !found.contains("FAQPage") {
        text.push_str(&format!(" It has {questions} headings that are questions, which is what `FAQPage` is for."));
    }
    Line::new(level, "quote.schema", text, why)
}

fn numbers(dom: &Dom, facts: &Facts) -> Line {
    let why = "A model reads text, not pictures: a number that is only in a chart is not on the page for it.";
    let in_text = facts.words().iter().filter(|word| word.chars().any(|sign| sign.is_ascii_digit())).count();
    let has_table = !dom.named(0, "table").is_empty();
    let charts: Vec<&str> = facts
        .images
        .iter()
        .filter(|image| !image.decorative)
        .filter(|image| {
            let name = image.src.rsplit('/').next().unwrap_or_default().to_ascii_lowercase();
            let alt = image.alt.as_deref().unwrap_or_default().to_lowercase();
            let is_chart = CHART_WORDS.iter().any(|word| name.contains(word) || alt.contains(word));
            is_chart && !alt.chars().any(|sign| sign.is_ascii_digit())
        })
        .map(|image| image.src.as_str())
        .collect();
    let (level, text) = match (charts.first(), has_table, in_text) {
        (Some(first), false, _) => (
            Mark::Warning,
            format!(
                "{} a chart or a table by {} (`{}`), with a description that says none of its numbers, and the page has no table. Say the numbers in the text, in a table, or in the description.",
                if charts.len() == 1 { "A picture is".to_string() } else { format!("{} pictures are", charts.len()) },
                if charts.len() == 1 { "its name" } else { "their names" },
                first.chars().take(120).collect::<String>()
            ),
        ),
        (_, _, 0) => (Mark::Note, "The page states no numbers in its text.".to_string()),
        _ => (
            Mark::Good,
            format!(
                "The page states {} in its text, and no picture looks like a chart that keeps its numbers to itself.",
                many(in_text, "number", "numbers")
            ),
        ),
    };
    Line::new(level, "quote.numbers", text, why)
}

/// The lines of one page. `dom` and `facts` are the page as the server sent it; `url` is its
/// address on the task's service.
pub fn of(dom: &Dom, facts: &Facts, site: &Site, url: &Url) -> Vec<Line> {
    let words = facts.words().len();
    let described = described(facts);
    let (answers, questions) = answers(dom);
    vec![
        main_heading(facts),
        sections(facts, words),
        answers,
        lists_and_tables(dom, words),
        paragraphs(facts),
        author(dom, facts, &described),
        dates(dom, facts, &described),
        sources(dom, site, url, words),
        schema(&described, questions),
        numbers(dom, facts),
    ]
}

/// Whether `inner` is `outer` or stands inside it.
fn holds(dom: &Dom, outer: Id, inner: Id) -> bool {
    let mut at = Some(inner);
    while let Some(id) = at {
        if id == outer {
            return true;
        }
        at = dom.parent(id);
    }
    false
}

/// Marks the passages the lines of `of` are about, by the rules that made the lines: each main
/// heading when there are several, each heading that is a question with what stands under it,
/// each paragraph too long to be quoted whole, the line that names the author when the markup
/// does not, and each date the markup does not name. `passages` are those of `dom` read without
/// scripts (`passages::of(dom, false)`), so they are the text the rules read, in its order.
pub fn mark(dom: &Dom, facts: &Facts, passages: &mut [Passage]) {
    let described = described(facts);

    let mains = facts.headings.iter().filter(|heading| heading.level == 1).count();
    if mains > 1 {
        for passage in passages.iter_mut().filter(|passage| passage.tag == "h1") {
            let said = format!("one of {mains} main headings");
            passage.notes.push(Note::new("quote.h1", Mark::Warning, said));
        }
    }

    let read: Vec<(Option<u8>, String)> =
        passages.iter().map(|passage| (passage.level, passage.text.clone())).collect();
    for (index, under) in questions(&read) {
        let (level, said, span) = match under {
            Under::Answer => (Mark::Good, "a short answer right under the question".to_string(), 2),
            Under::Heading => (Mark::Warning, "no answer under it: another heading".to_string(), 1),
            Under::Question => (Mark::Warning, "no answer under it: another question".to_string(), 1),
            Under::Long(count) => (Mark::Warning, format!("no short answer: {count} words under it"), 2),
        };
        passages[index].notes.push(Note { kind: "quote.answers", level, said, span });
    }

    for passage in passages.iter_mut().filter(|passage| too_long(passage.level, &passage.tag, passage.words)) {
        let said = format!("{} words in one paragraph", passage.words);
        passage.notes.push(Note::new("quote.paragraphs", Mark::Warning, said));
    }

    // The author is marked where the text names one and the markup does not.
    if let (false, true) = author_named(dom, facts, &described) {
        let named = authors(dom);
        for passage in passages.iter_mut().filter(|passage| passage.level.is_none()) {
            let marked_here = named.iter().any(|id| {
                let said = squash(&dom.text(*id));
                (holds(dom, passage.id, *id) || holds(dom, *id, passage.id))
                    && !said.is_empty()
                    && passage.text.contains(&said)
            });
            if marked_here || by_line(&passage.text) {
                passage.notes.push(Note::new("quote.author", Mark::Warning, "names the author; the markup does not"));
            }
        }
    }

    // A date is marked where the text shows one and the markup does not say what it is.
    let dated = dated(dom, facts, &described);
    if dated.in_text && !dated.published {
        let said = match dated.in_markup {
            false => "a date the markup does not name",
            true => "a date; the markup has no datePublished",
        };
        let times: Vec<(Id, String)> = dom
            .named(0, "time")
            .into_iter()
            .map(|id| (id, squash(&dom.text(id))))
            .filter(|(_, text)| !text.is_empty())
            .collect();
        for passage in passages.iter_mut() {
            let timed = times.iter().any(|(id, text)| holds(dom, passage.id, *id) && passage.text.contains(text));
            if timed || has_date(&passage.text) {
                passage.notes.push(Note::new("quote.dates", Mark::Warning, said));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preview::Target;

    /// A page written to be quoted: everything the rules ask for.
    const GOOD: &str = r#"<!doctype html><html lang="en"><head><title>How to brew green tea</title>
        <meta name="author" content="Jo Example">
        <script type="application/ld+json">{"@context":"https://schema.org","@graph":[
          {"@type":"BlogPosting","headline":"How to brew green tea","datePublished":"2026-05-01","dateModified":"2026-06-10",
           "author":{"@type":"Person","name":"Jo Example"},"publisher":{"@type":"Organization","name":"Tea shop"}},
          {"@type":"FAQPage","mainEntity":[]}]}</script></head>
        <body><header><nav><ul><li><a href="/">Home</a></li></ul></nav></header>
        <article><h1>How to brew green tea</h1>
        <p class="byline">By <a rel="author" href="/people/jo">Jo Example</a>, <time datetime="2026-05-01">1 May 2026</time></p>
        <h2>How hot should the water be?</h2>
        <p>Between 70 and 80 degrees. Hotter water makes the tea bitter, as <a href="https://tea.example/study">a study of 2019</a> found.</p>
        <h2>How long does it steep?</h2>
        <p>One to two minutes for the first cup.</p>
        <h3>Steps</h3>
        <ol><li>Warm the pot.</li><li>Add 5 grams of leaves.</li></ol>
        <table><tr><th>Tea</th><th>Degrees</th></tr><tr><td>Sencha</td><td>75</td></tr></table>
        </article><footer><a href="https://social.example/teashop">Follow us</a></footer></body></html>"#;

    fn lines(html: &str) -> Vec<Line> {
        let site = Site::of(Target::parse("localhost:3000").unwrap());
        let dom = Dom::parse(html, false);
        let facts = Facts::read(&dom, false);
        of(&dom, &facts, &site, &site.url_of("/brew"))
    }

    fn line(lines: &[Line], kind: &str) -> (Mark, String) {
        let found = lines.iter().find(|line| line.kind == kind).unwrap_or_else(|| panic!("no line {kind}"));
        (found.level, found.text.clone())
    }

    /// The good page with one piece of it written another way.
    fn with(from: &str, to: &str, kind: &str) -> (Mark, String) {
        assert!(GOOD.contains(from), "the good page has no {from}");
        line(&lines(&GOOD.replace(from, to)), kind)
    }

    #[test]
    fn a_page_written_to_be_quoted_has_every_line_as_it_should_be() {
        let found = lines(GOOD);
        let said: Vec<(&str, Mark)> = found.iter().map(|line| (line.kind, line.level)).collect();
        assert_eq!(
            said,
            [
                ("quote.h1", Mark::Good),
                ("quote.sections", Mark::Good),
                ("quote.answers", Mark::Good),
                ("quote.lists", Mark::Good),
                ("quote.paragraphs", Mark::Good),
                ("quote.author", Mark::Good),
                ("quote.dates", Mark::Good),
                ("quote.sources", Mark::Good),
                ("quote.schema", Mark::Good),
                ("quote.numbers", Mark::Good),
            ]
        );
        assert!(found.iter().all(|line| !line.why.is_empty()), "every line says why it matters");
        assert_eq!(line(&found, "quote.h1").1, "The page has one main heading: “How to brew green tea”.");
        assert_eq!(line(&found, "quote.sections").1, "The text is parted into 3 sections under `<h2>` and `<h3>`.");
        assert_eq!(
            line(&found, "quote.answers").1,
            "All 2 headings that are questions are followed by a short answer (up to 80 words)."
        );
        assert_eq!(
            line(&found, "quote.lists").1,
            "The page has 1 list and 1 table in its content.",
            "the list of the menu is not content"
        );
        assert_eq!(
            line(&found, "quote.sources").1,
            "The text links to 1 source on 1 other site.",
            "the link of the footer is not a source"
        );
        assert_eq!(
            line(&found, "quote.schema").1,
            "The page describes `Article`, `Organization`, `Person`, `FAQPage` in schema.org.",
            "a BlogPosting is an Article"
        );
        assert_eq!(
            line(&found, "quote.dates").1,
            "The page says when it was published and when it was last changed, in the markup, and shows a date in its text."
        );
    }

    #[test]
    fn the_main_heading_and_the_sections() {
        assert_eq!(
            with("<h1>How to brew green tea</h1>", "", "quote.h1"),
            (Mark::Warning, "The page has no main heading (`<h1>`).".into())
        );
        let (level, text) = with("<h3>Steps</h3>", "<h1>Steps</h1>", "quote.h1");
        assert_eq!(
            (level, text.as_str()),
            (Mark::Warning, "The page has 2 main headings (`<h1>`), such as “How to brew green tea” and “Steps”.")
        );

        let long = format!("<h1>Tea</h1><p>{}</p>", "word ".repeat(200));
        assert_eq!(
            line(&lines(&long), "quote.sections"),
            (
                Mark::Warning,
                "The page has 201 words and no heading under the main one (`<h2>`, `<h3>`) to part them.".into()
            )
        );
        assert_eq!(
            line(&lines("<h1>Tea</h1><p>Green.</p>"), "quote.sections"),
            (Mark::Good, "The page is short (2 words), so it needs no sections.".into())
        );
    }

    #[test]
    fn a_heading_that_asks_wants_its_answer_right_under_it() {
        let wordy = format!("<p>{}</p>", "word ".repeat(120));
        let (level, text) = with("<p>One to two minutes for the first cup.</p>", &wordy, "quote.answers");
        assert_eq!(level, Mark::Warning);
        assert_eq!(
            text,
            "1 of 2 headings that are questions has no short answer right under it: “How long does it steep?” is followed by a paragraph of 120 words; the answer is somewhere in it."
        );
        let (_, text) = with("<p>One to two minutes for the first cup.</p>", "", "quote.answers");
        assert!(
            text.ends_with("“How long does it steep?” is followed by another heading, not by an answer."),
            "{text}"
        );
        let none = lines("<h1>Tea</h1><h2>Brewing</h2><p>Warm the pot.</p>");
        assert_eq!(line(&none, "quote.answers").0, Mark::Note);
        // Two questions and nothing that says so in schema.org: the line of schema.org names what would.
        let (_, text) = with(r#"{"@type":"FAQPage","mainEntity":[]}"#, "{}", "quote.schema");
        assert_eq!(
            text,
            "The page describes `Article`, `Organization`, `Person` in schema.org, and not `FAQPage`. It has 2 headings that are questions, which is what `FAQPage` is for."
        );
    }

    #[test]
    fn lists_tables_and_paragraphs() {
        let running = format!(
            "<h1>Tea</h1><nav><ul><li>Home</li></ul></nav><p>{}</p><p>{}</p>",
            "word ".repeat(160),
            "word ".repeat(170)
        );
        let found = lines(&running);
        assert_eq!(
            line(&found, "quote.lists"),
            (Mark::Warning, "The page has 332 words of running text and no list or table in it.".into())
        );
        assert_eq!(
            line(&found, "quote.paragraphs"),
            (Mark::Warning, "2 paragraphs are longer than 150 words; the longest has 170.".into())
        );
        let nested =
            lines("<h1>Tea</h1><ul><li>Green<ul><li>Sencha</li></ul></li></ul><dl><dt>Cup</dt><dd>90 ml</dd></dl>");
        assert_eq!(
            line(&nested, "quote.lists").1,
            "The page has 2 lists and 0 tables in its content.",
            "a list in a list is one"
        );
    }

    #[test]
    fn who_wrote_it_and_when_in_the_markup_and_in_the_text() {
        let no_markup = GOOD
            .replace(r#"<meta name="author" content="Jo Example">"#, "")
            .replace(r#""author":{"@type":"Person","name":"Jo Example"},"#, "")
            .replace(r#"<p class="byline">By <a rel="author" href="/people/jo">Jo Example</a>"#, "<p>By Jo Example");
        assert_eq!(line(&lines(&no_markup), "quote.author").0, Mark::Warning);
        assert!(
            line(&lines(&no_markup), "quote.author")
                .1
                .starts_with("The page names its author in its text, and not in the markup")
        );
        let (level, text) =
            with(r#"<p class="byline">By <a rel="author" href="/people/jo">Jo Example</a>, "#, "<p>", "quote.author");
        assert_eq!(
            (level, text.as_str()),
            (Mark::Warning, "The page names its author in the markup, and not in the text a reader sees.")
        );
        assert_eq!(
            line(&lines("<h1>Tea</h1><p>Green.</p>"), "quote.author").1,
            "The page does not say who wrote it, in the markup or in the text."
        );

        let (level, text) = with(r#","dateModified":"2026-06-10""#, "", "quote.dates");
        assert_eq!(level, Mark::Good);
        assert!(text.ends_with("It does not say when it was last changed (`dateModified`)."), "{text}");
        let (level, text) = with(r#", <time datetime="2026-05-01">1 May 2026</time>"#, "", "quote.dates");
        assert_eq!(
            (level, text.as_str()),
            (Mark::Warning, "The page has a date in its markup, and none in the text a reader sees.")
        );
        let plain = lines("<h1>Tea</h1><p>Updated on March 3, 2026.</p>");
        assert!(
            line(&plain, "quote.dates")
                .1
                .starts_with("The page shows a date in its text, and does not say in the markup what it is")
        );
        for written in [
            "2026-05-01",
            "1 May 2026",
            "1st of May", /* not one */
            "May 1, 2026",
            "01.05.2026",
            "5/1/2026",
            "Sept. 3, 2025",
        ] {
            assert_eq!(has_date(written), written != "1st of May", "{written}");
        }
        assert!(!has_date("Call 555-01-2026 or read chapter 2026."));
    }

    #[test]
    fn sources_schema_and_numbers() {
        let (level, _) =
            with(r#"<a href="https://tea.example/study">a study of 2019</a>"#, "a study of 2019", "quote.sources");
        assert_eq!(level, Mark::Note, "a short page is not held to having sources");
        let long = format!("<h1>Tea</h1><p>{}<a href='/cups'>Cups</a></p>", "word ".repeat(200));
        assert_eq!(line(&lines(&long), "quote.sources").0, Mark::Warning, "a link inside the site is not a source");

        assert_eq!(
            line(&lines("<h1>Tea</h1><p>Green.</p>"), "quote.schema"),
            (
                Mark::Warning,
                "The page describes none of `Article`, `Organization`, `Person`, `FAQPage` in schema.org.".into()
            )
        );
        let micro = lines(
            r#"<h1>Tea</h1><div itemscope itemtype="https://schema.org/Organization"><span itemprop="name">Tea shop</span></div>"#,
        );
        assert_eq!(
            line(&micro, "quote.schema").1,
            "The page describes `Organization` in schema.org, and not `Article`, `Person`, `FAQPage`."
        );

        let chart = lines(
            r#"<h1>Prices</h1><p>See below.</p><img src="/img/prices-chart.png" alt="Our prices"><img src="/logo.png" alt="Tea shop">"#,
        );
        let (level, text) = line(&chart, "quote.numbers");
        assert_eq!(level, Mark::Warning);
        assert!(text.starts_with("A picture is a chart or a table by its name (`/img/prices-chart.png`), with a description that says none of its numbers"), "{text}");
        let told = lines(r#"<h1>Prices</h1><img src="/img/prices-chart.png" alt="Sencha costs 12 euros, gyokuro 30">"#);
        assert_eq!(line(&told, "quote.numbers").0, Mark::Note, "the description says the numbers; the text has none");
        assert_eq!(line(&lines(GOOD), "quote.numbers").0, Mark::Good);
    }

    /// The passages of a page with the notes the rules put on them, each as (text, [(kind, level, said, span)]).
    type Said = (&'static str, Mark, String, usize);

    fn marked(html: &str) -> Vec<(String, Vec<Said>)> {
        let dom = Dom::parse(html, false);
        let facts = Facts::read(&dom, false);
        let mut passages = crate::seo::passages::of(&dom, false);
        mark(&dom, &facts, &mut passages);
        passages
            .into_iter()
            .map(|passage| {
                let notes =
                    passage.notes.into_iter().map(|note| (note.kind, note.level, note.said, note.span)).collect();
                (passage.text, notes)
            })
            .collect()
    }

    #[test]
    fn the_passages_a_line_is_about_are_marked_by_the_rule_that_made_it() {
        let long = "word ".repeat(160);
        let page = format!(
            r#"<h1>Custom password policies</h1><p>Updated 3 December 2026</p><p>By Jo Example</p>
            <h2>What can a policy require?</h2><p>A minimum length from 8 to 64 characters.</p>
            <h2>Can admins require a change?</h2><p>Yes. {long}</p>
            <h2>Who is asked?</h2><h2>Plans</h2><p>Team and Business.</p>"#
        );
        let found = marked(&page);
        let notes = |text: &str| {
            found
                .iter()
                .find(|(said, _)| said.starts_with(text))
                .map(|(_, notes)| notes.clone())
                .unwrap_or_else(|| panic!("no passage {text}"))
        };
        let note = |kind, level, said: &str, span| (kind, level, said.to_string(), span);
        assert_eq!(notes("Custom password policies"), [], "one main heading is no finding");
        assert_eq!(
            notes("Updated 3 December 2026"),
            [note("quote.dates", Mark::Warning, "a date the markup does not name", 1)]
        );
        assert_eq!(
            notes("By Jo Example"),
            [note("quote.author", Mark::Warning, "names the author; the markup does not", 1)]
        );
        // A question with its short answer, which is what an AI answer lifts whole: both are marked.
        assert_eq!(
            notes("What can a policy require?"),
            [note("quote.answers", Mark::Good, "a short answer right under the question", 2)]
        );
        assert_eq!(notes("A minimum length"), []);
        assert_eq!(
            notes("Can admins require a change?"),
            [note("quote.answers", Mark::Warning, "no short answer: 161 words under it", 2)]
        );
        assert_eq!(notes("Yes."), [note("quote.paragraphs", Mark::Warning, "161 words in one paragraph", 1)]);
        assert_eq!(
            notes("Who is asked?"),
            [note("quote.answers", Mark::Warning, "no answer under it: another heading", 1)]
        );
        assert_eq!(notes("Plans"), []);

        // What the markup says is not marked again in the text: the date and the author are named there.
        let named = format!(
            r#"<head><meta name="author" content="Jo Example"><script type="application/ld+json">{{"@type":"Article","datePublished":"2026-12-03"}}</script></head>{page}"#
        );
        let found = marked(&named);
        assert!(
            found
                .iter()
                .all(|(_, notes)| notes.iter().all(|(kind, ..)| !matches!(*kind, "quote.dates" | "quote.author")))
        );
        // Several main headings: each is marked.
        let several = marked("<h1>Tea</h1><p>Green.</p><h1>Cups</h1>");
        assert_eq!(several[0].1, [note("quote.h1", Mark::Warning, "one of 2 main headings", 1)]);
        assert_eq!(several[2].1, [note("quote.h1", Mark::Warning, "one of 2 main headings", 1)]);
        // A date in a <time> that names no day for machines.
        let timed = marked(r#"<h1>Tea</h1><p class="byline">Written <span>on <time>3 May 2026</time></span></p>"#);
        assert_eq!(timed[1].1, [note("quote.dates", Mark::Warning, "a date the markup does not name", 1)]);
    }
}
