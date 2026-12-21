//! What a page says of itself to a search robot.
//!
//! A robot does not look at a page, it reads it: the title and the other tags
//! of its head, its headings, its pictures and their descriptions, its links,
//! what it says in schema.org, and its text. `Facts` is all of that, read from
//! the tree of a page once, so that every check and every comparison asks the
//! same reading and none reads the HTML again in its own way.
//!
//! The same reading is made of the page as the server sends it and of the page
//! as it stands after its scripts ran: what differs between the two is what a
//! robot without JavaScript does not get (see `without`).

use super::dom::{Dom, Element, Id, Kind};
use serde_json::{Map, Value};

/// The element a fact was read from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct At {
    pub id: Id,
    /// The line of the text the page was read from.
    pub line: u32,
    /// The number the page script gave the element, when it knows where the element was written.
    pub mark: Option<usize>,
    /// The opening tag, to show which element is meant.
    pub written: String,
}

/// A text a tag gives, with the tag it stands in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Said {
    pub text: String,
    pub at: At,
}

/// What a page tells robots to do with it, in one tag or one header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Directives {
    /// Whom it is said to: "robots" for all of them, else the name of one, in small letters.
    pub who: String,
    pub noindex: bool,
    pub nofollow: bool,
    /// The words as they stand.
    pub said: String,
    /// The tag, for one said in the page. A header has none.
    pub at: Option<At>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Heading {
    /// 1 for `<h1>` to 6 for `<h6>`.
    pub level: u8,
    pub text: String,
    pub at: At,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Image {
    pub src: String,
    /// `None` when the picture has no `alt` at all; an empty one says "this is decoration".
    pub alt: Option<String>,
    /// Whether the page itself says the picture carries no meaning, or it is too small or too hidden to.
    pub decorative: bool,
    pub at: At,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Link {
    /// Where it leads, as written. `None` for a link with no `href`.
    pub href: Option<String>,
    pub text: String,
    /// Whether a script answers a click on it, as far as the page script could tell.
    pub click: bool,
    pub at: At,
}

impl Link {
    /// Whether the link leads somewhere a robot can follow: it has an address that is not a
    /// place on the same page or a line of script.
    pub fn leads(&self) -> bool {
        self.href.as_deref().map(str::trim).is_some_and(|href| {
            let lower = href.to_ascii_lowercase();
            !href.is_empty() && !href.starts_with('#') && !lower.starts_with("javascript:")
        })
    }
}

/// The same page in another language, as the page names it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Alternate {
    pub lang: String,
    pub href: String,
    pub at: At,
}

/// A stretch of text a reader sees as one: a heading, a paragraph, an item of a list, a label.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Block {
    pub text: String,
    /// The level, when the text is a heading.
    pub heading: Option<u8>,
    /// The element it stands in: "p", "li", "div".
    pub tag: String,
    /// That element, where it stands in the page.
    pub at: At,
}

/// Everything the checks ask of one page.
#[derive(Debug, Clone, Default)]
pub struct Facts {
    /// `<html lang>`, when it is there and not empty.
    pub lang: Option<String>,
    /// The `<html>`, `<head>` and `<body>` themselves: where something that is missing would be written.
    pub root: Option<At>,
    pub head: Option<At>,
    pub body: Option<At>,
    /// Every `<title>` of the page; the first is the one that counts.
    pub titles: Vec<Said>,
    pub descriptions: Vec<Said>,
    /// `<link rel="canonical">`, each with its address as written.
    pub canonicals: Vec<Said>,
    pub robots: Vec<Directives>,
    pub viewports: Vec<Said>,
    pub headings: Vec<Heading>,
    pub images: Vec<Image>,
    pub links: Vec<Link>,
    pub alternates: Vec<Alternate>,
    /// Open Graph and Twitter Card tags by name ("og:title", "twitter:card"), in the order written.
    pub social: Vec<(String, Said)>,
    /// Each `<script type="application/ld+json">` with its text.
    pub json_ld: Vec<Said>,
    /// What the page says in microdata, each thing in the shape JSON-LD has for it.
    pub microdata: Vec<(Value, At)>,
    /// The text a reader sees, in the order it stands.
    pub blocks: Vec<Block>,
}

/// The names of `<meta>` that speak to robots: all of them, or one by its name.
const ROBOT_METAS: [&str; 8] =
    ["robots", "googlebot", "googlebot-news", "bingbot", "yandex", "slurp", "duckduckbot", "baiduspider"];

/// Elements that stand inside a line of text and do not break it.
const INLINE: [&str; 36] = [
    "a", "abbr", "b", "bdi", "bdo", "big", "br", "cite", "code", "data", "del", "dfn", "em", "font", "i", "img", "ins",
    "kbd", "label", "mark", "picture", "q", "s", "samp", "small", "source", "span", "strong", "sub", "sup", "time",
    "tt", "u", "var", "wbr", "nobr",
];

/// Elements whose text is not text of the page: code, styles, and what a form control holds.
const NOT_TEXT: [&str; 11] =
    ["script", "style", "template", "select", "datalist", "textarea", "iframe", "object", "canvas", "audio", "video"];

/// Runs of spaces and line ends made one space, and none at the ends: text as a reader sees it.
pub fn squash(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Reads what a `content` of robots says: whether the page is kept out of the index, and whether its
/// links are not to be followed. "none" says both.
pub fn robots_of(content: &str) -> (bool, bool) {
    let words: Vec<String> = content.split(',').map(|word| word.trim().to_ascii_lowercase()).collect();
    let has = |word: &str| words.iter().any(|known| known == word);
    (has("noindex") || has("none"), has("nofollow") || has("none"))
}

/// The directives of robots that carry a value after a colon.
const VALUED: [&str; 4] = ["unavailable_after", "max-snippet", "max-image-preview", "max-video-preview"];

/// Reads one `X-Robots-Tag` header. It may begin with the name of the robot it is for
/// (`googlebot: noindex`); without one it is for all.
pub fn header_robots(value: &str) -> Directives {
    let value = value.trim();
    // Some directives are written with a colon too ("max-snippet:20"), and name no robot.
    let valued = |name: &str| VALUED.iter().any(|known| name.trim().eq_ignore_ascii_case(known));
    let (who, rest) = match value.split_once(':') {
        Some((name, rest)) if !name.contains([',', ' ']) && !valued(name) => (name.trim().to_ascii_lowercase(), rest),
        _ => ("robots".to_string(), value),
    };
    let (noindex, nofollow) = robots_of(rest);
    Directives { who, noindex, nofollow, said: value.to_string(), at: None }
}

fn hidden_by_style(element: &Element) -> bool {
    element.attr("style").is_some_and(|style| {
        let plain: String = style.chars().filter(|sign| !sign.is_whitespace()).collect::<String>().to_ascii_lowercase();
        plain.contains("display:none") || plain.contains("visibility:hidden")
    })
}

/// Whether an element, and so all that is in it, is kept from the reader: by the page's own word
/// (`hidden`, a style on the element) or, in a page the page script handed over, by its styles.
fn is_off(element: &Element) -> bool {
    element.has("hidden") || element.has("data-ae-off") || hidden_by_style(element)
}

impl Facts {
    /// Reads a page. `scripting` is how the tree was read (see `Dom::parse`): only a reader
    /// without scripts sees what stands in `<noscript>`.
    pub fn read(dom: &Dom, scripting: bool) -> Facts {
        let mut facts = Facts::default();
        let at = |id: Id| {
            let element = dom.element(id).expect("only elements are asked where they stand");
            At {
                id,
                line: element.line,
                mark: element.attr("data-ae-at").and_then(|mark| mark.parse().ok()),
                written: element.written(),
            }
        };
        facts.root = dom.html().map(at);
        facts.head = dom.head().map(at);
        facts.body = dom.body().map(at);
        facts.lang = dom
            .html()
            .and_then(|id| dom.element(id))
            .and_then(|html| html.attr("lang"))
            .map(str::trim)
            .filter(|lang| !lang.is_empty())
            .map(str::to_string);

        for id in dom.elements() {
            let element = dom.element(id).expect("listed as an element");
            if !element.html {
                continue;
            }
            match element.name.as_str() {
                "title" => facts.titles.push(Said { text: squash(&dom.text(id)), at: at(id) }),
                "meta" => facts.meta(element, at(id)),
                "link" => facts.link(element, at(id)),
                "script" => {
                    let kind = element.attr("type").unwrap_or_default().trim().to_ascii_lowercase();
                    if kind == "application/ld+json" {
                        facts.json_ld.push(Said { text: dom.text(id), at: at(id) });
                    }
                }
                _ => {}
            }
        }
        if let Some(body) = dom.body() {
            facts.read_body(dom, body, scripting, &at);
        }
        facts.microdata = microdata(dom).into_iter().map(|(item, id)| (item, at(id))).collect();
        facts
    }

    fn meta(&mut self, element: &Element, at: At) {
        // Open Graph is written with `property`, the rest with `name`; pages mix the two up, and
        // the robots that read them take either.
        let name = element.attr("name").or_else(|| element.attr("property")).unwrap_or_default();
        let name = name.trim().to_ascii_lowercase();
        let content = element.attr("content").unwrap_or_default().trim().to_string();
        if name == "description" {
            self.descriptions.push(Said { text: squash(&content), at });
        } else if name == "viewport" {
            self.viewports.push(Said { text: content, at });
        } else if ROBOT_METAS.contains(&name.as_str()) {
            let (noindex, nofollow) = robots_of(&content);
            self.robots.push(Directives { who: name, noindex, nofollow, said: content, at: Some(at) });
        } else if name.starts_with("og:") || name.starts_with("twitter:") {
            self.social.push((name, Said { text: content, at }));
        }
    }

    fn link(&mut self, element: &Element, at: At) {
        let rel = element.attr("rel").unwrap_or_default().to_ascii_lowercase();
        let is = |word: &str| rel.split_whitespace().any(|known| known == word);
        let href = element.attr("href").unwrap_or_default().trim().to_string();
        if is("canonical") {
            self.canonicals.push(Said { text: href, at });
        } else if is("alternate")
            && let Some(lang) = element.attr("hreflang")
        {
            self.alternates.push(Alternate { lang: lang.trim().to_string(), href, at });
        }
    }

    /// Reads the body: headings, pictures, links, and the text a reader sees.
    fn read_body(&mut self, dom: &Dom, body: Id, scripting: bool, at: &dyn Fn(Id) -> At) {
        /// What is known on the way down: whether a reader sees this part, and the element whose
        /// line of text it belongs to.
        struct Down {
            id: Id,
            off: bool,
            block: usize,
        }
        // Each block of text is gathered under the element that holds its line: (element, text).
        let mut gathered: Vec<(Id, String)> = vec![(body, String::new())];
        let mut stack = vec![Down { id: body, off: false, block: 0 }];
        while let Some(Down { id, off, block }) = stack.pop() {
            match dom.kind(id) {
                Kind::Text(text) if !off => gathered[block].1.push_str(text),
                Kind::Element(element) => {
                    let name = element.name.as_str();
                    // To a browser with scripts on, what stands in <noscript> is text nobody is shown.
                    let silent = !element.html || NOT_TEXT.contains(&name) || (scripting && name == "noscript");
                    let off = off || silent || is_off(element);
                    if element.html {
                        self.element(dom, id, element, off, at);
                    }
                    let block = match element.html && !INLINE.contains(&name) && id != body {
                        true => {
                            gathered.push((id, String::new()));
                            gathered.len() - 1
                        }
                        false => {
                            // A line break inside a line is a space to whoever reads it.
                            if name == "br" && !off {
                                gathered[block].1.push(' ');
                            }
                            block
                        }
                    };
                    // Pushed backwards, so they come off in the order they are written.
                    for child in dom.children(id).iter().rev() {
                        stack.push(Down { id: *child, off, block });
                    }
                }
                _ => {}
            }
        }
        // The text of a block that holds other blocks is cut where they begin, so the pieces
        // stand in the list in an order that is close to the order on the page, not exactly it.
        // The comparisons ask which texts there are, never where.
        for (id, text) in gathered {
            let text = squash(&text);
            if text.is_empty() {
                continue;
            }
            let element = dom.element(id).expect("text is gathered under elements");
            let own = heading_level(&element.name);
            let heading = own.or_else(|| (1..=6).find(|level| dom.inside(id, &format!("h{level}"))));
            self.blocks.push(Block { text, heading, tag: element.name.clone(), at: at(id) });
        }
    }

    fn element(&mut self, dom: &Dom, id: Id, element: &Element, off: bool, at: &dyn Fn(Id) -> At) {
        let name = element.name.as_str();
        if let Some(level) = heading_level(name) {
            let mut text = squash(&dom.text(id));
            // A heading that is a picture reads as the picture's description.
            if text.is_empty() {
                text = dom
                    .named(id, "img")
                    .first()
                    .and_then(|img| dom.element(*img))
                    .and_then(|img| img.attr("alt"))
                    .map(squash)
                    .unwrap_or_default();
            }
            self.headings.push(Heading { level, text, at: at(id) });
        } else if name == "img" {
            let tiny = |side: &str| {
                element.attr(side).and_then(|size| size.trim().parse::<u32>().ok()).is_some_and(|size| size <= 2)
            };
            let role = element.attr("role").unwrap_or_default().to_ascii_lowercase();
            let decorative = off
                || matches!(role.as_str(), "presentation" | "none")
                || element.attr("aria-hidden").is_some_and(|hidden| hidden.eq_ignore_ascii_case("true"))
                || (tiny("width") && tiny("height"));
            let src = ["src", "data-src", "srcset"].iter().find_map(|name| element.attr(name)).unwrap_or_default();
            self.images.push(Image {
                src: src.trim().to_string(),
                alt: element.attr("alt").map(squash),
                decorative,
                at: at(id),
            });
        } else if name == "a" || element.attr("role").is_some_and(|role| role.eq_ignore_ascii_case("link")) {
            let mut text = squash(&dom.text(id));
            if text.is_empty() {
                let alt =
                    dom.named(id, "img").first().and_then(|img| dom.element(*img)).and_then(|img| img.attr("alt"));
                text = squash(element.attr("aria-label").or(alt).or(element.attr("title")).unwrap_or_default());
            }
            self.links.push(Link {
                href: element.attr("href").map(str::to_string),
                text,
                click: element.has("data-ae-click"),
                at: at(id),
            });
        }
    }

    /// The title that counts: the first one.
    pub fn title(&self) -> Option<&Said> {
        self.titles.first()
    }

    pub fn description(&self) -> Option<&Said> {
        self.descriptions.first()
    }

    pub fn canonical(&self) -> Option<&Said> {
        self.canonicals.first()
    }

    /// What a social tag of this name says, when the page has one that says anything.
    pub fn social(&self, name: &str) -> Option<&Said> {
        self.social.iter().find(|(known, said)| known == name && !said.text.is_empty()).map(|(_, said)| said)
    }

    /// The words a reader sees on the page, in order.
    pub fn words(&self) -> Vec<&str> {
        self.blocks.iter().flat_map(|block| block.text.split(' ')).collect()
    }

    /// What the page tells all robots, put together from its tags: whether it keeps itself out of
    /// the index, and whether it forbids following its links.
    pub fn told(&self) -> (bool, bool) {
        let all = || self.robots.iter().filter(|said| said.who == "robots");
        (all().any(|said| said.noindex), all().any(|said| said.nofollow))
    }
}

/// The text a reader sees, from the top of the page to its bottom: each stretch with the level
/// of the heading it is, when it is one. `Facts::blocks` keeps the text of a block together and
/// so cannot say what stands under what; this breaks a block where another begins inside it,
/// and every stretch stands where the reader meets it. For what reads a page in order: the
/// paragraph under a heading, the text put before a model.
pub fn in_order(dom: &Dom, scripting: bool) -> Vec<(Option<u8>, String)> {
    stretches(dom, scripting).into_iter().map(|stretch| (stretch.level, stretch.text)).collect()
}

/// One stretch of the text a reader sees (see `in_order`), with the element it stands in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stretch {
    /// The level of the heading it is, when it is one.
    pub level: Option<u8>,
    pub text: String,
    /// The block the text stands in: the paragraph, the item of a list, the cell, the heading.
    pub id: Id,
}

/// `in_order`, with the element each stretch stands in.
pub fn stretches(dom: &Dom, scripting: bool) -> Vec<Stretch> {
    enum Step {
        Enter(Id, bool),
        /// A block ends: the level that held before it began.
        Leave(Option<u8>),
    }
    let mut out = Vec::new();
    let Some(body) = dom.body() else { return out };
    let mut flush = |run: &mut String, level: Option<u8>, id: Id| {
        let text = squash(run);
        if !text.is_empty() {
            out.push(Stretch { level, text, id });
        }
        run.clear();
    };
    let mut run = String::new();
    let mut level: Option<u8> = None;
    // The blocks the walk is inside, the innermost last: the text gathered stands in that one.
    let mut blocks: Vec<Id> = vec![body];
    let mut stack = vec![Step::Enter(body, false)];
    while let Some(step) = stack.pop() {
        match step {
            Step::Leave(before) => {
                flush(&mut run, level, *blocks.last().unwrap_or(&body));
                if blocks.len() > 1 {
                    blocks.pop();
                }
                level = before;
            }
            Step::Enter(id, off) => match dom.kind(id) {
                Kind::Text(text) if !off => run.push_str(text),
                Kind::Element(element) => {
                    let name = element.name.as_str();
                    let silent = !element.html || NOT_TEXT.contains(&name) || (scripting && name == "noscript");
                    let off = off || silent || is_off(element);
                    if name == "br" && !off {
                        run.push(' ');
                    }
                    if element.html && !INLINE.contains(&name) {
                        flush(&mut run, level, *blocks.last().unwrap_or(&body));
                        stack.push(Step::Leave(level));
                        if id != body {
                            blocks.push(id);
                        }
                        level = heading_level(name).or(level);
                    }
                    for child in dom.children(id).iter().rev() {
                        stack.push(Step::Enter(*child, off));
                    }
                }
                _ => {}
            },
        }
    }
    flush(&mut run, level, *blocks.last().unwrap_or(&body));
    out
}

fn heading_level(name: &str) -> Option<u8> {
    match name.as_bytes() {
        [b'h', level @ b'1'..=b'6'] => Some(level - b'0'),
        _ => None,
    }
}

/// The last part of the address of a schema.org type: "Product" of "https://schema.org/Product".
fn type_name(address: &str) -> &str {
    address.trim().trim_end_matches('/').rsplit(['/', '#']).next().unwrap_or_default()
}

/// The things a page describes in microdata, each as JSON-LD would say it, with the element it
/// starts at. A thing that is the value of a property of another is said inside that one.
fn microdata(dom: &Dom) -> Vec<(Value, Id)> {
    let scopes: Vec<Id> = dom
        .elements()
        .into_iter()
        .filter(|id| dom.element(*id).is_some_and(|element| element.has("itemscope") && !element.has("itemprop")))
        .collect();
    scopes.into_iter().map(|id| (item(dom, id, 0), id)).collect()
}

/// One thing said in microdata: its type and its properties.
fn item(dom: &Dom, scope: Id, depth: usize) -> Value {
    let mut said = Map::new();
    let element = dom.element(scope).expect("a scope is an element");
    if let Some(kind) = element.attr("itemtype").and_then(|kind| kind.split_whitespace().next()) {
        // The address of the type says where it is from, as "@context" does in JSON-LD.
        let from = kind.trim_end_matches(type_name(kind)).trim_end_matches('/');
        if !from.is_empty() {
            said.insert("@context".into(), Value::String(from.to_string()));
        }
        said.insert("@type".into(), Value::String(type_name(kind).to_string()));
    }
    // Properties are the marked elements under the scope, not those of a thing nested in it.
    let mut stack: Vec<Id> = dom.children(scope).iter().rev().copied().collect();
    while let Some(id) = stack.pop() {
        let Some(element) = dom.element(id) else { continue };
        let nested = element.has("itemscope");
        if let Some(names) = element.attr("itemprop") {
            let value = match nested {
                // A page that nests things in a ring would never end.
                true if depth < 8 => item(dom, id, depth + 1),
                true => Value::Null,
                false => Value::String(property_value(dom, id, element)),
            };
            for name in names.split_whitespace() {
                match said.get_mut(name) {
                    Some(Value::Array(list)) => list.push(value.clone()),
                    Some(one) => *one = Value::Array(vec![one.take(), value.clone()]),
                    None => {
                        said.insert(name.to_string(), value.clone());
                    }
                }
            }
        }
        if !nested {
            stack.extend(dom.children(id).iter().rev());
        }
    }
    Value::Object(said)
}

/// What a property of microdata is worth: where the element keeps its value depends on the element.
fn property_value(dom: &Dom, id: Id, element: &Element) -> String {
    let from = match element.name.as_str() {
        "meta" => element.attr("content"),
        "a" | "link" | "area" => element.attr("href"),
        "img" | "audio" | "video" | "source" | "embed" | "iframe" | "track" => element.attr("src"),
        "object" => element.attr("data"),
        "data" | "meter" => element.attr("value"),
        "time" => element.attr("datetime"),
        _ => None,
    };
    from.map_or_else(|| squash(&dom.text(id)), |value| value.trim().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(html: &str) -> Facts {
        Facts::read(&Dom::parse(html, true), true)
    }

    #[test]
    fn the_tags_of_the_head_are_read_whatever_way_they_are_written() {
        let facts = read(
            r#"<html lang=" en-GB "><head>
            <title>  Green   tea
              from Uji </title>
            <META NAME="Description" CONTENT=" Loose   leaf tea. ">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <meta name="robots" content="NOINDEX , follow">
            <meta name="googlebot" content="none">
            <link rel="shortcut icon" href="/icon.png">
            <link REL="Canonical" href=" https://shop.example/tea ">
            <link rel="alternate" hreflang="de" href="/de/tea">
            <link rel="alternate" type="application/rss+xml" href="/feed">
            <meta property="og:title" content="Green tea">
            <meta name="og:image" content="/tea.png">
            <meta name="twitter:card" content="summary">
            <meta property="og:description" content="">
            </head><body><title>Second</title></body></html>"#,
        );
        assert_eq!(facts.lang.as_deref(), Some("en-GB"));
        assert_eq!(facts.title().unwrap().text, "Green tea from Uji");
        assert_eq!(facts.titles.len(), 2, "every title is kept, the first counts");
        assert_eq!(facts.description().unwrap().text, "Loose leaf tea.");
        assert_eq!(facts.viewports[0].text, "width=device-width, initial-scale=1");
        assert_eq!(facts.canonical().unwrap().text, "https://shop.example/tea");
        assert_eq!(facts.canonicals.len(), 1, "an icon is not a canonical");
        assert_eq!(facts.alternates.len(), 1, "a feed is not another language");
        assert_eq!((facts.alternates[0].lang.as_str(), facts.alternates[0].href.as_str()), ("de", "/de/tea"));
        assert_eq!(facts.social("og:title").unwrap().text, "Green tea");
        assert_eq!(facts.social("og:image").unwrap().text, "/tea.png", "written with name, read all the same");
        assert_eq!(facts.social("twitter:card").unwrap().text, "summary");
        assert!(facts.social("og:description").is_none(), "a tag that says nothing is as good as none");
        let robots: Vec<_> = facts.robots.iter().map(|said| (said.who.as_str(), said.noindex, said.nofollow)).collect();
        assert_eq!(robots, [("robots", true, false), ("googlebot", true, true)]);
        assert_eq!(facts.told(), (true, false), "what one robot is told is not what all are told");
        assert!(read("").lang.is_none() && read("<html lang>").lang.is_none());
    }

    #[test]
    fn a_header_of_robots_may_name_the_robot_it_is_for() {
        let read = |value: &str| {
            let said = header_robots(value);
            (said.who, said.noindex, said.nofollow)
        };
        assert_eq!(read("noindex, nofollow"), ("robots".into(), true, true));
        assert_eq!(read("googlebot: nofollow"), ("googlebot".into(), false, true));
        assert_eq!(read("NONE"), ("robots".into(), true, true));
        assert_eq!(read("unavailable_after: 25 Jun 2030 15:00:00 PST"), ("robots".into(), false, false));
        assert_eq!(read("max-snippet:20, noindex"), ("robots".into(), true, false));
    }

    #[test]
    fn headings_pictures_and_links_are_read_from_the_body() {
        let facts = read(
            r##"<body>
            <h1><img src="/logo.svg" alt="Tea  shop"></h1>
            <h2>Green <em>tea</em></h2><h4 hidden>Hidden</h4>
            <img src="/a.png"><img src="/b.png" alt=""><img src="/c.png" alt=" A cup ">
            <img src="/pixel.gif" width="1" height="1"><img src="/d.png" role="presentation">
            <img data-src="/lazy.png"><div style="display: none"><img src="/e.png"></div>
            <a href="/tea">Tea</a><a href="#top">Up</a><a href="javascript:void(0)" data-ae-click>Go</a>
            <a data-ae-click>Cart</a><a><img src="/f.png" alt="Home"></a>
            <span role="link" data-ae-click>More</span><a href="/x" aria-label="Close"></a>
            </body>"##,
        );
        let headings: Vec<_> = facts.headings.iter().map(|one| (one.level, one.text.as_str())).collect();
        assert_eq!(headings, [(1, "Tea shop"), (2, "Green tea"), (4, "Hidden")]);
        let images: Vec<_> =
            facts.images.iter().map(|one| (one.src.as_str(), one.alt.as_deref(), one.decorative)).collect();
        assert_eq!(
            images,
            [
                ("/logo.svg", Some("Tea shop"), false),
                ("/a.png", None, false),
                ("/b.png", Some(""), false),
                ("/c.png", Some("A cup"), false),
                ("/pixel.gif", None, true),
                ("/d.png", None, true),
                ("/lazy.png", None, false),
                ("/e.png", None, true),
                ("/f.png", Some("Home"), false),
            ]
        );
        let links: Vec<_> = facts.links.iter().map(|one| (one.text.as_str(), one.leads(), one.click)).collect();
        assert_eq!(
            links,
            [
                ("Tea", true, false),
                ("Up", false, false),
                ("Go", false, true),
                ("Cart", false, true),
                ("Home", false, false),
                ("More", false, true),
                ("Close", true, false),
            ]
        );
    }

    #[test]
    fn the_text_of_a_page_is_what_a_reader_sees_in_blocks() {
        let facts = read(
            "<head><title>Not text</title><style>p{}</style></head><body>
            <h1>Green tea</h1>
            <p>Loose <b>leaf</b>,<br>from  Uji.</p>
            <ul><li>One</li><li><a href='/two'>Two</a> cups</li></ul>
            <div>Shipping <span>is free</span><p>Inside</p> today</div>
            <script>var hidden = 'no';</script><style>.x{}</style>
            <p hidden>Hidden</p><p style='display:none'>Styled away</p><p data-ae-off>Off by a class</p>
            <select><option>Choice</option></select><noscript>Turn on JavaScript</noscript>
            <svg><text>Chart</text></svg><button>Buy</button></body>",
        );
        let blocks: Vec<_> =
            facts.blocks.iter().map(|one| (one.tag.as_str(), one.text.as_str(), one.heading)).collect();
        assert_eq!(
            blocks,
            [
                ("h1", "Green tea", Some(1)),
                ("p", "Loose leaf, from Uji.", None),
                ("li", "One", None),
                ("li", "Two cups", None),
                ("div", "Shipping is free today", None),
                ("p", "Inside", None),
                ("button", "Buy", None),
            ]
        );
        assert_eq!(facts.words().len(), 15);
        // Without scripts, what stands in <noscript> is read like the rest.
        let html = "<body><noscript><p>Turn on JavaScript</p></noscript></body>";
        let robot = Facts::read(&Dom::parse(html, false), false);
        assert_eq!(robot.blocks[0].text, "Turn on JavaScript");
        assert!(read(html).blocks.is_empty());
    }

    #[test]
    fn the_text_of_a_page_in_the_order_a_reader_meets_it() {
        let dom = Dom::parse(
            "<body>Before<div>Shipping <span>is free</span><h2>When does it <em>ship</em>?</h2> today<p>By noon.</p>
            <p hidden>Hidden</p><script>var no;</script></div><ul><li>One<br>line</li></ul>After</body>",
            true,
        );
        let all = in_order(&dom, true);
        let read: Vec<(Option<u8>, &str)> = all.iter().map(|(level, text)| (*level, text.as_str())).collect();
        assert_eq!(
            read,
            [
                (None, "Before"),
                (None, "Shipping is free"),
                (Some(2), "When does it ship?"),
                (None, "today"),
                (None, "By noon."),
                (None, "One line"),
                (None, "After"),
            ]
        );
        assert!(in_order(&Dom::parse("", true), true).is_empty());
        // Each stretch with the block it stands in: text between blocks stands in the one around them.
        let held: Vec<String> =
            stretches(&dom, true).iter().map(|stretch| dom.element(stretch.id).unwrap().name.clone()).collect();
        assert_eq!(held, ["body", "div", "h2", "div", "p", "li", "body"]);
    }

    #[test]
    fn microdata_is_read_into_the_shape_json_ld_has() {
        let facts = read(
            r#"<div itemscope itemtype="https://schema.org/Product">
              <h2 itemprop="name"> Sencha </h2>
              <img itemprop="image" src="/sencha.png"><img itemprop="image" src="/sencha-2.png">
              <div itemprop="offers" itemscope itemtype="https://schema.org/Offer">
                <meta itemprop="price" content="12.50"><link itemprop="availability" href="https://schema.org/InStock">
              </div>
              <time itemprop="releaseDate" datetime="2026-05-01">May</time>
            </div>
            <span itemscope>No type</span>"#,
        );
        assert_eq!(facts.microdata.len(), 2);
        assert_eq!(
            facts.microdata[0].0,
            serde_json::json!({
                "@context": "https://schema.org",
                "@type": "Product",
                "name": "Sencha",
                "image": ["/sencha.png", "/sencha-2.png"],
                "offers": {
                    "@context": "https://schema.org", "@type": "Offer",
                    "price": "12.50", "availability": "https://schema.org/InStock"
                },
                "releaseDate": "2026-05-01",
            })
        );
        assert_eq!(facts.microdata[1].0, serde_json::json!({}));
        assert!(facts.microdata[0].1.written.starts_with("<div itemscope"));
    }

    #[test]
    fn an_element_carries_the_mark_the_page_script_left_on_it() {
        let facts = read(r#"<head data-ae-at="0"><title data-ae-at="7">Tea</title></head><h1>Tea</h1>"#);
        assert_eq!(facts.title().unwrap().at.mark, Some(7));
        assert_eq!(facts.title().unwrap().at.written, "<title>", "our mark is not part of the page");
        assert_eq!(facts.head.as_ref().unwrap().mark, Some(0));
        assert_eq!(facts.headings[0].at.mark, None);
    }
}
