//! What a robot that runs no scripts does not get of a page.
//!
//! Many robots, and nearly all of the ones that feed AI search, read the HTML
//! the server sends and stop there. A page that builds itself in the browser
//! looks whole to a person and empty to them. So the same reading (`Facts`) is
//! made of the page as it was sent and as it stands after its scripts ran, and
//! the two are set against each other: how much of the text a reader sees was
//! in the HTML, what exists only after JavaScript (headings, paragraphs,
//! links, the title and the other tags of the head, schema.org), what a script
//! changes that the server said otherwise, and which links are no links at all
//! without a script.
//!
//! With the base beside it, the same reading says whether the task moved
//! content out of the HTML into the browser: what the base sent, the task no
//! longer sends, and the page still shows.

use super::fetch::{Site, Whose};
use super::findings::{Finding, Level};
use super::page::{Block, Directives, Facts, Said};
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use url::Url;

/// How many things of one kind that exist only after JavaScript are said one by one.
const MOST_ALIKE: usize = 12;
/// A stretch of text shorter than this is a label or a button, not a paragraph worth naming.
const PARAGRAPH: usize = 40;

/// The page as it was sent, set against the page as it stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Without {
    /// How much of the text a reader sees is in the HTML the server sent, in percent of its words.
    /// `None` for a page that shows no text.
    pub share: Option<u8>,
    /// The words a reader sees, and how many of them the HTML has.
    pub words: usize,
    pub sent: usize,
    /// What is missing or different without JavaScript, the gravest first.
    pub lacks: Vec<Finding>,
}

fn lack(level: Level, kind: &'static str, subject: &str, text: String) -> Finding {
    Finding {
        kind,
        level,
        text,
        subject: subject.to_string(),
        element: None,
        at: None,
        place: None,
        sought: None,
        against: None,
        near: false,
        selector: None,
    }
}

fn on(mut finding: Finding, said: &Said) -> Finding {
    finding.element = Some(said.at.written.clone());
    finding.at = Some(said.at.clone());
    finding
}

fn quoted(text: &str) -> String {
    let short: String = text.chars().take(100).collect();
    match short.len() < text.len() {
        true => format!("“{short}…”"),
        false => format!("“{short}”"),
    }
}

/// How many of the words a reader sees are among the words that were sent: each word that was
/// sent stands for one word seen, so a page that sends "Loading" has one word of a thousand.
fn words_sent(shown: &Facts, sent: &Facts) -> (usize, usize) {
    let mut bag: HashMap<&str, usize> = HashMap::new();
    for word in sent.words() {
        *bag.entry(word).or_insert(0) += 1;
    }
    let seen = shown.words();
    let found = seen
        .iter()
        .filter(|word| match bag.get_mut(*word) {
            Some(left) if *left > 0 => {
                *left -= 1;
                true
            }
            _ => false,
        })
        .count();
    (seen.len(), found)
}

/// All the text of a page in one line, to ask whether a stretch of text stands in it.
fn whole_text(facts: &Facts) -> String {
    facts.blocks.iter().map(|block| block.text.as_str()).collect::<Vec<_>>().join(" ")
}

/// The page as it was sent, to ask whether a stretch of the page as it stands was in it.
pub struct Sent {
    headings: HashSet<String>,
    text: String,
}

impl Sent {
    pub fn of(sent: &Facts) -> Sent {
        Sent { headings: sent.headings.iter().map(|heading| heading.text.clone()).collect(), text: whole_text(sent) }
    }

    /// Whether a heading, or a block of text in the element `tag`, of the page as it stands exists
    /// only after JavaScript: a heading the HTML has no heading of that text for, a paragraph (a
    /// `<p>`, or text long enough to be one) the HTML has nowhere in its text.
    pub fn lacks(&self, heading: bool, tag: &str, text: &str) -> bool {
        match heading {
            _ if text.is_empty() => false,
            true => !self.headings.contains(text),
            false => (text.chars().count() >= PARAGRAPH || tag == "p") && !self.text.contains(text),
        }
    }
}

/// What a link leads to, said the same whichever of the site's names the page used for it.
fn destination(site: &Site, page: &Url, href: &str) -> Option<String> {
    let url = site.resolve(page, href)?;
    Some(match site.whose(&url) {
        Whose::Own(path) => path,
        Whose::Other(other) => other.to_string(),
    })
}

/// The types a block of JSON-LD describes, to name it by: "Product", "Article and Person".
fn types_of(value: &Value, into: &mut Vec<String>) {
    match value {
        Value::Array(list) => list.iter().for_each(|one| types_of(one, into)),
        Value::Object(fields) => {
            match fields.get("@type") {
                Some(Value::String(kind)) => into.push(kind.clone()),
                Some(Value::Array(kinds)) => into.extend(kinds.iter().filter_map(Value::as_str).map(str::to_string)),
                _ => {}
            }
            if let Some(graph) = fields.get("@graph") {
                types_of(graph, into);
            }
        }
        _ => {}
    }
}

/// A block of JSON-LD in a shape that is the same however it was spaced.
fn same_json(text: &str) -> String {
    serde_json::from_str::<Value>(text).map_or_else(|_| text.split_whitespace().collect(), |value| value.to_string())
}

/// Says the rest of a long list in one line.
fn and_more(lacks: &mut Vec<Finding>, kind: &'static str, all: usize, what: &str) {
    if all > MOST_ALIKE {
        let text = format!("{} more {what} exist only after JavaScript.", all - MOST_ALIKE);
        lacks.push(lack(Level::Warning, kind, "more", text));
    }
}

/// Sets the page as it was sent against the page as it stands. `headers` is what the answer told
/// robots; `url` is the page's address on the task's service.
pub fn compare(sent: &Facts, headers: &[Directives], shown: &Facts, site: &Site, url: &Url) -> Without {
    let mut lacks = Vec::new();

    // What robots are told: a script that says otherwise than the server leaves each robot with
    // the word it happens to read.
    // The header is the server's word whatever the scripts do, so it holds for both readings.
    let by_header = {
        let all = || headers.iter().filter(|said| said.who == "robots");
        (all().any(|said| said.noindex), all().any(|said| said.nofollow))
    };
    let with_header = |told: (bool, bool)| (told.0 || by_header.0, told.1 || by_header.1);
    let (told_by_server, told_after) = (with_header(sent.told()), with_header(shown.told()));
    let robots_tag = shown.robots.iter().find(|said| said.who == "robots");
    let word = |noindex: bool| if noindex { "kept out of the index (`noindex`)" } else { "open to the index" };
    if told_by_server.0 != told_after.0 {
        let text = format!(
            "A script changes what robots are told: as the server sends it the page is {}, after its scripts ran it is {}. A robot that runs no scripts goes by the first, one that runs them by the second.",
            word(told_by_server.0),
            word(told_after.0)
        );
        let mut finding = lack(Level::Error, "js.robots.changed", "", text);
        if let Some(at) = robots_tag.and_then(|said| said.at.as_ref()) {
            finding.element = Some(at.written.clone());
            finding.at = Some(at.clone());
        }
        lacks.push(finding);
    } else if let Some(said) = robots_tag
        && !sent.robots.iter().any(|sent| sent.who == "robots")
    {
        let text = format!(
            "What robots are told (`{}`) is written only after JavaScript. A robot that runs no scripts never reads it.",
            said.said
        );
        let mut finding = lack(Level::Warning, "js.robots", "", text);
        if let Some(at) = &said.at {
            finding.element = Some(at.written.clone());
            finding.at = Some(at.clone());
        }
        lacks.push(finding);
    }

    let canonical = |facts: &Facts| facts.canonicals.iter().find(|one| !one.text.is_empty()).cloned();
    match (canonical(sent), canonical(shown)) {
        (Some(before), Some(after)) if destination(site, url, &before.text) != destination(site, url, &after.text) => {
            let text = format!(
                "A script changes the canonical address: the server sends `{}`, after its scripts ran the page names `{}`.",
                before.text, after.text
            );
            lacks.push(on(lack(Level::Error, "js.canonical.changed", "", text), &after));
        }
        (None, Some(after)) => {
            let text = format!(
                "The canonical address (`{}`) is written only after JavaScript. The HTML the server sends names none.",
                after.text
            );
            lacks.push(on(lack(Level::Warning, "js.canonical", "", text), &after));
        }
        _ => {}
    }

    let title = |facts: &Facts| facts.title().filter(|title| !title.text.is_empty()).cloned();
    match (title(sent), title(shown)) {
        (Some(before), Some(after)) if before.text != after.text => {
            let text = format!(
                "A script changes the title: the server sends {}, the page shows {}. A robot that runs no scripts lists the page under the first.",
                quoted(&before.text),
                quoted(&after.text)
            );
            lacks.push(on(lack(Level::Warning, "js.title.changed", "", text), &after));
        }
        (None, Some(after)) => {
            let text = format!(
                "The title {} exists only after JavaScript. The HTML the server sends has none.",
                quoted(&after.text)
            );
            lacks.push(on(lack(Level::Warning, "js.title", "", text), &after));
        }
        _ => {}
    }

    let description = |facts: &Facts| facts.descriptions.iter().find(|one| !one.text.is_empty()).cloned();
    match (description(sent), description(shown)) {
        (Some(before), Some(after)) if before.text != after.text => {
            let text = format!(
                "A script changes the description: the server sends {}, the page has {}.",
                quoted(&before.text),
                quoted(&after.text)
            );
            lacks.push(on(lack(Level::Warning, "js.description.changed", "", text), &after));
        }
        (None, Some(after)) => {
            let text = "The description exists only after JavaScript. The HTML the server sends has none.";
            lacks.push(on(lack(Level::Warning, "js.description", "", text.into()), &after));
        }
        _ => {}
    }

    let sent_blocks: HashSet<String> = sent.json_ld.iter().map(|block| same_json(&block.text)).collect();
    for block in shown.json_ld.iter().filter(|block| !sent_blocks.contains(&same_json(&block.text))) {
        let mut kinds = Vec::new();
        if let Ok(value) = serde_json::from_str::<Value>(&block.text) {
            types_of(&value, &mut kinds);
        }
        let what = match kinds.is_empty() {
            true => "A block of JSON-LD".to_string(),
            false => format!("The JSON-LD that describes `{}`", kinds.join("`, `")),
        };
        let text =
            format!("{what} exists only after JavaScript. A robot that runs no scripts gets no schema.org from it.");
        lacks.push(on(lack(Level::Warning, "js.jsonld", &kinds.join(" "), text), block));
    }

    let was_sent = Sent::of(sent);
    let headings: Vec<_> = shown.headings.iter().filter(|heading| was_sent.lacks(true, "", &heading.text)).collect();
    for heading in headings.iter().take(MOST_ALIKE) {
        let text =
            format!("The heading `<h{}>` {} exists only after JavaScript.", heading.level, quoted(&heading.text));
        let mut finding = lack(Level::Warning, "js.heading", &heading.text, text);
        finding.element = Some(heading.at.written.clone());
        finding.at = Some(heading.at.clone());
        lacks.push(finding);
    }
    and_more(&mut lacks, "js.heading", headings.len(), "headings");

    let paragraphs: Vec<&Block> = shown
        .blocks
        .iter()
        .filter(|block| block.heading.is_none() && was_sent.lacks(false, &block.tag, &block.text))
        .collect();
    for block in paragraphs.iter().take(MOST_ALIKE) {
        let text = format!("This text exists only after JavaScript: {}", quoted(&block.text));
        // The element it stands in, as for a heading: where the page script says it was written.
        let mut finding = lack(Level::Warning, "js.paragraph", &block.text, text);
        finding.element = Some(block.at.written.clone());
        finding.at = Some(block.at.clone());
        lacks.push(finding);
    }
    and_more(&mut lacks, "js.paragraph", paragraphs.len(), "paragraphs");

    let sent_links: HashSet<String> = sent
        .links
        .iter()
        .filter(|link| link.leads())
        .filter_map(|link| destination(site, url, link.href.as_deref()?))
        .collect();
    let mut named = HashSet::new();
    let links: Vec<_> = shown
        .links
        .iter()
        .filter(|link| link.leads())
        .filter_map(|link| Some((destination(site, url, link.href.as_deref()?)?, link)))
        .filter(|(to, _)| !sent_links.contains(to) && named.insert(to.clone()))
        .collect();
    for (to, link) in links.iter().take(MOST_ALIKE) {
        let name = if link.text.is_empty() { String::new() } else { format!(" ({})", quoted(&link.text)) };
        let text = format!(
            "The link to `{to}`{name} exists only after JavaScript. A robot that runs no scripts does not find that page through this one."
        );
        let mut finding = lack(Level::Warning, "js.link", to, text);
        finding.element = Some(link.at.written.clone());
        finding.at = Some(link.at.clone());
        lacks.push(finding);
    }
    and_more(&mut lacks, "js.link", links.len(), "links");

    // A link without an address is no link to a robot, with scripts or without.
    for link in shown.links.iter().filter(|link| link.click && !link.leads()).take(MOST_ALIKE) {
        let name = if link.text.is_empty() { "A link".to_string() } else { quoted(&link.text) };
        let text = format!(
            "{name} works only through a script: it has no address (`href`) a robot could follow, and no reader can open it in a new tab."
        );
        let mut finding = lack(Level::Warning, "js.click", &link.text, text);
        finding.element = Some(link.at.written.clone());
        finding.at = Some(link.at.clone());
        lacks.push(finding);
    }

    // The gravest first: what contradicts the server before what is merely late.
    lacks.sort_by_key(|finding| finding.level != Level::Error);
    let (words, found) = words_sent(shown, sent);
    Without { share: (words > 0).then(|| (found * 100 / words) as u8), words, sent: found, lacks }
}

/// What the task moved out of the HTML into the browser, as far as the base can tell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Moved {
    /// Stretches of text the base sent in its HTML, the task no longer sends, and the page still shows.
    pub texts: Vec<String>,
    /// How many more there are than are listed.
    pub more: usize,
    /// How many words of text the HTML of the base had, and the HTML of the task has.
    pub base_words: usize,
    pub task_words: usize,
}

/// Sets the HTML the base sends against the HTML the task sends, with the page the task shows.
pub fn moved(base_sent: &Facts, sent: &Facts, shown: &Facts) -> Moved {
    let (sent_text, shown_text) = (whole_text(sent), whole_text(shown));
    let all: Vec<&str> = base_sent
        .blocks
        .iter()
        .filter(|block| block.heading.is_some() || block.text.chars().count() >= PARAGRAPH / 2)
        .map(|block| block.text.as_str())
        .filter(|text| !sent_text.contains(text) && shown_text.contains(text))
        .collect();
    Moved {
        texts: all.iter().take(MOST_ALIKE).map(|text| text.chars().take(160).collect()).collect(),
        more: all.len().saturating_sub(MOST_ALIKE),
        base_words: base_sent.words().len(),
        task_words: sent.words().len(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::preview::Target;
    use crate::seo::dom::Dom;
    use crate::seo::page::header_robots;

    fn site() -> Site {
        let mut site = Site::of(Target::parse("localhost:3000").unwrap());
        site.relays = vec![5999];
        site
    }

    fn sent(html: &str) -> Facts {
        Facts::read(&Dom::parse(html, false), false)
    }

    fn shown(html: &str) -> Facts {
        Facts::read(&Dom::parse(html, true), true)
    }

    fn compared(server: &str, browser: &str) -> Without {
        let site = site();
        compare(&sent(server), &[], &shown(browser), &site, &site.url_of("/tea"))
    }

    fn kinds(without: &Without) -> Vec<&'static str> {
        without.lacks.iter().map(|finding| finding.kind).collect()
    }

    const WHOLE: &str = r#"<html><head><title>Green tea from Uji</title>
        <meta name="description" content="Loose leaf."><link rel="canonical" href="/tea">
        <script type="application/ld+json">{"@type": "Product", "name": "Sencha"}</script></head>
        <body><h1>Green tea</h1><p>Picked in May on the slopes above the river.</p>
        <a href="/cups">Cups</a><a href="/pots">Pots</a></body></html>"#;

    #[test]
    fn a_page_that_is_sent_whole_lacks_nothing_without_scripts() {
        // The browser sees the same page; a script only marked it up a little.
        let after = WHOLE
            .replace("<h1>", "<h1 class=\"ready\">")
            .replace(r#"{"@type": "Product", "name": "Sencha"}"#, r#"{"name":"Sencha","@type":"Product"}"#);
        let without = compared(WHOLE, &after);
        assert_eq!(without.lacks, []);
        assert_eq!((without.share, without.words, without.sent), (Some(100), 12, 12));
    }

    #[test]
    fn a_page_built_in_the_browser_is_nearly_empty_to_a_robot_without_scripts() {
        let shell = r#"<html><head><title>Shop</title></head><body><div id="root">Loading the shop</div>
            <noscript>This shop needs JavaScript.</noscript><script src="/app.js"></script></body></html>"#;
        let built = WHOLE.replace(
            "<a href=\"/pots\">Pots</a>",
            "<a data-ae-click>Cart</a><a href=\"#top\" data-ae-click>Up</a><a>Plain</a>",
        );
        let without = compared(shell, &built);
        assert_eq!(
            kinds(&without),
            [
                "js.canonical",
                "js.title.changed",
                "js.description",
                "js.jsonld",
                "js.heading",
                "js.paragraph",
                "js.link",
                "js.click",
                "js.click"
            ]
        );
        // Of the twelve words a reader sees, the shell has one: "the".
        assert_eq!((without.share, without.words, without.sent), (Some(8), 12, 1));
        let text = |kind: &str| without.lacks.iter().find(|finding| finding.kind == kind).unwrap().text.clone();
        assert_eq!(
            text("js.title.changed"),
            "A script changes the title: the server sends “Shop”, the page shows “Green tea from Uji”. A robot that runs no scripts lists the page under the first."
        );
        assert_eq!(text("js.heading"), "The heading `<h1>` “Green tea” exists only after JavaScript.");
        assert_eq!(
            text("js.paragraph"),
            "This text exists only after JavaScript: “Picked in May on the slopes above the river.”"
        );
        assert!(text("js.link").starts_with("The link to `/cups` (“Cups”) exists only after JavaScript."));
        assert!(text("js.jsonld").starts_with("The JSON-LD that describes `Product` exists only after JavaScript."));
        assert!(text("js.click").starts_with("“Cart” works only through a script: it has no address (`href`)"));
        assert_eq!(without.lacks[4].element.as_deref(), Some("<h1>"));
        // Text that exists only after JavaScript is about the element it stands in, as a heading is.
        assert_eq!(without.lacks[5].element.as_deref(), Some("<p>"));
        assert!(without.lacks[5].at.is_some());
    }

    #[test]
    fn a_title_that_is_only_there_after_scripts_and_a_page_without_text() {
        let without = compared(
            "<body><div id=app></div></body>",
            "<head><title>Tea</title></head><body><div id=app></div></body>",
        );
        assert_eq!(kinds(&without), ["js.title"]);
        assert_eq!(
            without.lacks[0].text,
            "The title “Tea” exists only after JavaScript. The HTML the server sends has none."
        );
        assert_eq!((without.share, without.words), (None, 0), "a page that shows no text has no share of it");
    }

    #[test]
    fn a_script_that_says_otherwise_than_the_server_is_the_gravest() {
        let server = WHOLE.replace("<title>", r#"<meta name="robots" content="index, follow"><title>"#);
        let browser = server.replace("index, follow", "noindex").replace(r#"href="/tea""#, r#"href="/tea?ref=home""#);
        let without = compared(&server, &browser);
        assert_eq!(kinds(&without), ["js.robots.changed", "js.canonical.changed"]);
        assert!(without.lacks.iter().all(|finding| finding.level == Level::Error));
        assert_eq!(
            without.lacks[0].text,
            "A script changes what robots are told: as the server sends it the page is open to the index, after its scripts ran it is kept out of the index (`noindex`). A robot that runs no scripts goes by the first, one that runs them by the second."
        );
        assert_eq!(
            without.lacks[1].text,
            "A script changes the canonical address: the server sends `/tea`, after its scripts ran the page names `/tea?ref=home`."
        );

        // The header counts as the server's word: a tag that repeats it changes nothing.
        let site = site();
        let tagged = WHOLE.replace("<title>", r#"<meta name="robots" content="noindex"><title>"#);
        let same = compare(&sent(WHOLE), &[header_robots("noindex")], &shown(&tagged), &site, &site.url_of("/tea"));
        assert_eq!(kinds(&same), ["js.robots"], "said by the header, written into the page only by a script");
        let lifted = compare(&sent(WHOLE), &[header_robots("noindex")], &shown(WHOLE), &site, &site.url_of("/tea"));
        assert_eq!(kinds(&lifted), [] as [&str; 0], "the header holds whatever the page says after its scripts ran");
    }

    #[test]
    fn the_same_address_under_another_of_the_sites_names_is_the_same_address() {
        // A script wrote the canonical and a link from the address of the frame, which is the relay's.
        let browser = WHOLE
            .replace(
                r#"<link rel="canonical" href="/tea">"#,
                r#"<link rel="canonical" href="http://127.0.0.1:5999/tea">"#,
            )
            .replace(r#"href="/cups""#, r#"href="http://127.0.0.1:5999/cups""#);
        assert_eq!(compared(WHOLE, &browser).lacks, []);
    }

    #[test]
    fn a_long_list_of_what_is_missing_is_cut_and_counted() {
        let links: String = (0..20)
            .map(|n| format!("<div><a href=\"/p/{n}\">Page {n}</a> <a href=\"/p/{n}\">again</a></div>"))
            .collect();
        let without = compared("<body></body>", &format!("<body>{links}</body>"));
        assert_eq!(without.lacks.len(), MOST_ALIKE + 1, "each address once");
        assert_eq!(without.lacks.last().unwrap().text, "8 more links exist only after JavaScript.");
    }

    #[test]
    fn text_the_base_sent_and_the_task_only_builds_in_the_browser_was_moved() {
        let base = sent(WHOLE);
        let shell = sent("<body><div id=root></div><p>Tea, cups and pots, shipped in a week.</p></body>");
        let page = shown(&WHOLE.replace("</body>", "<p>Tea, cups and pots, shipped in a week.</p></body>"));
        let moved_out = moved(&base, &shell, &page);
        assert_eq!(moved_out.texts, ["Green tea", "Picked in May on the slopes above the river."]);
        assert_eq!((moved_out.more, moved_out.base_words, moved_out.task_words), (0, 12, 8));
        // Text the task took off the page altogether was not moved, it was removed.
        let gone = moved(&base, &shell, &shown("<body><p>Tea, cups and pots, shipped in a week.</p></body>"));
        assert!(gone.texts.is_empty());
        // And a task that still sends everything moved nothing.
        assert!(moved(&base, &base, &page).texts.is_empty());
    }
}
