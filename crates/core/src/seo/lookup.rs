//! Where in the task's files the thing a finding is about is written, found by its text.
//!
//! The third way to a place, for a finding the two of `source` could not place: the page said
//! nothing of where its element was written, and the page is no file of the project. What the
//! finding is about is then looked for, as it is written, in the files of the task: the text of
//! the title or of the description, the address of a picture, the words of a heading, the
//! address a canonical names, the type a block of schema.org describes. Nothing is guessed:
//!
//! - found on one line of one file, that line is the place;
//! - found on several, every one of them is named and none is picked;
//! - found nowhere, or a finding about no text (a main heading that is missing), has no place.
//!
//! A text that stands in many places is narrowed by what stands beside it in the code: a title
//! by the word "title" within two lines, a heading of the third level by `<h3` or `###`. When
//! nothing stands beside any of them, every place the text stands in is named, for a text, and
//! none, for a word as common as the name of a type.
//!
//! What is missing from a page is written in its head. The head is looked for by what writes
//! one: the `<head>` of an HTML file, `<Head>` of Next.js, `<Helmet>`, `useHead(` of Vue,
//! `<svelte:head>`, the `metadata` a page of Next.js exports. Found once, that is where the
//! missing thing goes, and it is said to be near.
//!
//! Only files that can make a page are read (see `makes_pages`): no tests, no builds, no packages
//! of others, nothing git ignores, nothing larger than a megabyte.
//!
//! Everything here reads the disk and blocks.

use super::findings::{Finding, Place};
use super::page::{Directives, Facts};
use serde::Serialize;
use std::path::Path;

/// The most files that are read for one check, and the most bytes in all.
const MOST_FILES: usize = 10_000;
const MOST_READ: u64 = 32 * 1024 * 1024;
/// A file larger than this is no page anybody writes by hand.
const MOST_BYTES: u64 = 1024 * 1024;
/// How many places of one text are named; the rest are counted.
const MOST_NAMED: usize = 8;
/// A text longer than this is looked for by its start: code breaks long texts over lines.
const MOST_NEEDLE: usize = 80;
/// A text shorter than this stands everywhere and says nothing of where it was written.
const SHORTEST: usize = 3;
/// How many lines above and below a place are read for the words that stand beside the text.
const AROUND: usize = 2;

/// Folders that hold no page of the project: what a build put out, packages of others, tests.
const NOT_PAGES: [&str; 33] = [
    ".git",
    "node_modules",
    "bower_components",
    "vendor",
    "dist",
    "build",
    "out",
    "target",
    "coverage",
    ".next",
    ".nuxt",
    ".output",
    ".svelte-kit",
    ".astro",
    ".vercel",
    ".netlify",
    ".turbo",
    ".cache",
    ".parcel-cache",
    ".venv",
    "venv",
    "__pycache__",
    ".idea",
    ".vscode",
    ".github",
    ".storybook",
    "__tests__",
    "__mocks__",
    "__snapshots__",
    "test",
    "tests",
    "e2e",
    "cypress",
];

/// The kinds of file a page is written in, by their ending.
const CODE: [&str; 44] = [
    "html",
    "htm",
    "xhtml",
    "js",
    "jsx",
    "mjs",
    "cjs",
    "ts",
    "tsx",
    "mts",
    "cts",
    "vue",
    "svelte",
    "astro",
    "mdx",
    "php",
    "erb",
    "haml",
    "slim",
    "hbs",
    "handlebars",
    "mustache",
    "njk",
    "liquid",
    "ejs",
    "pug",
    "jade",
    "twig",
    "jinja",
    "jinja2",
    "j2",
    "py",
    "rb",
    "go",
    "templ",
    "rs",
    "cs",
    "cshtml",
    "razor",
    "java",
    "kt",
    "ex",
    "exs",
    "heex",
];
/// Kinds of file that hold the words of a page without being code: texts, translations, settings.
const WORDS: [&str; 9] = ["md", "markdown", "json", "yml", "yaml", "toml", "txt", "xml", "conf"];
/// Files that tell a server what to answer, named without an ending.
const SERVER_FILES: [&str; 2] = ["_headers", ".htaccess"];

/// What is known of a file's name: whether a page may be written in it, and whether it is code.
fn kind_of(path: &str) -> Option<bool> {
    let name = path.rsplit('/').next().unwrap_or(path);
    if SERVER_FILES.contains(&name) {
        return Some(false);
    }
    // Tests, stories and what a package manager writes say the words of a page without making it.
    let lower = name.to_ascii_lowercase();
    let not_page = [".test.", ".spec.", ".stories.", ".story."].iter().any(|part| lower.contains(part))
        || lower == "package.json"
        || lower.ends_with("-lock.json")
        || lower.ends_with("lock.yaml")
        || lower.ends_with(".lock");
    if not_page {
        return None;
    }
    let ending = lower.rsplit_once('.').map(|(_, ending)| ending)?;
    if CODE.contains(&ending) {
        Some(true)
    } else if WORDS.contains(&ending) {
        Some(false)
    } else {
        None
    }
}

/// What a finding is about, as it is looked for in the files.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Needle {
    /// The text as the user is told it was looked for.
    pub text: String,
    /// What it is: "text" for the thing itself, "head" for the head a missing thing is written in.
    pub what: &'static str,
    /// The ways it may stand in code: as it is, and with the signs HTML and strings write otherwise.
    forms: Vec<String>,
    /// Words, in small letters, of which one stands within `AROUND` lines of the place that writes
    /// it. Empty when every place counts.
    beside: Vec<String>,
    /// Whether every place the text stands in counts when no place has a word of `beside` near it.
    or_anywhere: bool,
    /// Whether a form is a name to be matched whole: `<head` and not `<header`.
    whole: bool,
    /// Whether only code is read, not texts and settings: a `<head>` in a README writes no page.
    code_only: bool,
}

impl Needle {
    /// A text of the page, as a person or a translation wrote it.
    fn text(text: &str, beside: &[&str]) -> Option<Needle> {
        let text = text.trim();
        if text.chars().count() < SHORTEST {
            return None;
        }
        let text: String = text.chars().take(MOST_NEEDLE).collect();
        let html = text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;");
        let mut forms = vec![
            text.clone(),
            html.clone(),
            html.replace('\'', "&#39;"),
            html.replace('\'', "&apos;"),
            text.replace('\'', "\\'"),
            text.replace('"', "\\\""),
        ];
        forms.sort();
        forms.dedup();
        Some(Needle {
            text,
            what: "text",
            forms,
            beside: beside.iter().map(|word| word.to_lowercase()).collect(),
            or_anywhere: true,
            whole: false,
            code_only: false,
        })
    }

    /// The name of a type of schema.org, which is a common word: only where it is named a type.
    fn schema_type(kind: &str) -> Option<Needle> {
        let kind = kind.trim();
        if kind.len() < SHORTEST || !kind.chars().all(|sign| sign.is_ascii_alphanumeric()) {
            return None;
        }
        Some(Needle {
            text: kind.to_string(),
            what: "text",
            forms: vec![format!("\"{kind}\""), format!("'{kind}'"), format!("schema.org/{kind}")],
            beside: vec!["@type".into(), "itemtype".into()],
            or_anywhere: false,
            whole: false,
            code_only: false,
        })
    }

    /// The `<html>` of the page: the only one in the code, when there is one.
    fn root() -> Needle {
        Needle {
            text: "<html>".into(),
            what: "text",
            forms: vec!["<html".into()],
            beside: Vec::new(),
            or_anywhere: true,
            whole: true,
            code_only: true,
        }
    }

    /// Whatever writes the head of a page, in the ways frameworks write one.
    pub fn head() -> Needle {
        let forms = [
            "<head",
            "<Head",
            "<Helmet",
            "<svelte:head",
            "useHead(",
            "useSeoMeta(",
            "export const metadata",
            "function generateMetadata",
            "export const meta",
            "export function meta",
        ];
        Needle {
            text: "<head>".into(),
            what: "head",
            forms: forms.iter().map(|form| form.to_string()).collect(),
            beside: Vec::new(),
            or_anywhere: true,
            whole: true,
            code_only: true,
        }
    }

    /// Where on a line a form of the needle begins, in characters from 1. `None` when it is not there.
    fn on(&self, line: &str) -> Option<usize> {
        let word = |sign: Option<char>| sign.is_some_and(|sign| sign.is_alphanumeric() || sign == '_' || sign == '-');
        let whole = |form: &str, at: usize| {
            let before = line[..at].chars().next_back();
            let after = line[at + form.len()..].chars().next();
            let starts_word = form.chars().next().is_some_and(|first| first.is_alphanumeric());
            !(word(after) || (starts_word && word(before)))
        };
        self.forms
            .iter()
            .filter_map(|form| {
                line.match_indices(form.as_str()).map(|(at, _)| at).find(|at| !self.whole || whole(form, *at))
            })
            .min()
            .map(|at| line[..at].chars().count() + 1)
    }
}

/// A picture's address as it was written in the code. Image services of frameworks serve a
/// picture under an address of their own that names the one that was written.
fn picture(src: &str) -> String {
    let src = src.trim();
    if src.contains("/_next/image?")
        && let Ok(url) = url::Url::parse(&format!("http://page{}", &src[src.find("/_next/image?").unwrap_or(0)..]))
        && let Some((_, written)) = url.query_pairs().find(|(name, _)| name == "url")
    {
        return written.into_owned();
    }
    // Nuxt Image: `/_ipx/w_80&f_webp/img/tea.png`.
    if let Some(rest) = src.split_once("/_ipx/").map(|(_, rest)| rest)
        && let Some((_, written)) = rest.split_once('/')
    {
        return format!("/{written}");
    }
    src.to_string()
}

/// What to look for to find where a passage of a page's text was written: a heading with its tag
/// or its marks of Markdown beside it, any other text by its words alone.
pub fn passage(text: &str, level: Option<u8>) -> Option<Needle> {
    match level {
        Some(level) => {
            let marks = format!("{} ", "#".repeat(level as usize));
            Needle::text(text, &[format!("<h{level}").as_str(), marks.as_str()])
        }
        None => Needle::text(text, &[]),
    }
}

/// What to look for to find where a finding was written. `facts` is the page the findings were
/// read from, `headers` what its answer told robots. `None` for a finding about nothing that
/// is written: a heading that is missing, or a count of more of the same.
pub fn needle(finding: &Finding, facts: &Facts, headers: &[Directives]) -> Option<Needle> {
    // "And 12 more pictures": a count, not a thing of the page.
    if finding.at.is_none() && finding.subject == "more" {
        return None;
    }
    // Text that exists only after JavaScript is looked for by its words, whatever element holds it.
    if finding.kind == "js.paragraph" {
        return Needle::text(&finding.subject, &[]);
    }
    let Some(at) = finding.at.as_ref() else {
        return match finding.kind {
            "robots.nofollow" => headers
                .iter()
                .find(|said| said.who == "robots" && said.nofollow)
                .and_then(|said| Needle::text(&said.said, &["x-robots-tag"]))
                .map(|needle| Needle { or_anywhere: false, ..needle }),
            _ => None,
        };
    };
    let id = at.id;
    if finding.near {
        // Something missing: it is written in the head, when the head is where it would stand.
        return (facts.head.as_ref().map(|head| head.id) == Some(id)).then(Needle::head);
    }
    let said = |list: &[super::page::Said]| list.iter().find(|said| said.at.id == id).map(|said| said.text.clone());
    if facts.root.as_ref().is_some_and(|root| root.id == id) {
        return Some(Needle::root());
    }
    if let Some(text) = said(&facts.titles) {
        return Needle::text(&text, &["title"]);
    }
    if let Some(text) = said(&facts.descriptions) {
        return Needle::text(&text, &["description"]);
    }
    if let Some(text) = said(&facts.canonicals) {
        return Needle::text(&text, &["canonical"]);
    }
    if let Some(text) = said(&facts.viewports) {
        return Needle::text(&text, &["viewport"]);
    }
    if let Some(robots) = facts.robots.iter().find(|said| said.at.as_ref().is_some_and(|at| at.id == id)) {
        return Needle::text(&robots.said, &["robots", robots.who.as_str()]);
    }
    if let Some(heading) = facts.headings.iter().find(|heading| heading.at.id == id) {
        let marks = format!("{} ", "#".repeat(heading.level as usize));
        return Needle::text(&heading.text, &[format!("<h{}", heading.level).as_str(), marks.as_str()]);
    }
    if let Some(image) = facts.images.iter().find(|image| image.at.id == id) {
        return Needle::text(&picture(&image.src), &[]);
    }
    if let Some(alternate) = facts.alternates.iter().find(|alternate| alternate.at.id == id) {
        return Needle::text(&alternate.href, &[alternate.lang.as_str(), "hreflang", "alternate", "languages"]);
    }
    if let Some((name, said)) = facts.social.iter().find(|(_, said)| said.at.id == id) {
        let short = name.rsplit(':').next().unwrap_or(name);
        return Needle::text(&said.text, &[name.as_str(), short]);
    }
    if let Some(link) = facts.links.iter().find(|link| link.at.id == id) {
        return match link.href.as_deref().map(str::trim).filter(|href| !href.is_empty()) {
            Some(href) => Needle::text(href, &["href", "to=", "<a", "<link"]),
            None => Needle::text(&link.text, &["<a", "onclick", "button"]),
        };
    }
    let schema =
        facts.json_ld.iter().any(|block| block.at.id == id) || facts.microdata.iter().any(|(_, at)| at.id == id);
    if schema && (finding.kind.starts_with("schema.") || finding.kind == "js.jsonld") {
        // "Product", "Product.offers", "Product #2", "Product Offer": the type comes first.
        return Needle::schema_type(finding.subject.split([' ', '.']).next().unwrap_or_default());
    }
    None
}

/// Where the thing a finding is about was found in the task's files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Sought {
    /// What was looked for, as the user is told it.
    pub text: String,
    /// "text" for the thing itself, "head" for the head a missing thing is written in.
    pub what: &'static str,
    /// Every place it was found, up to `MOST_NAMED`, by file and line.
    pub places: Vec<Place>,
    /// How many places it was found in besides those named.
    pub more: usize,
    /// Whether the places are known to write the thing: the text stands there with what says what
    /// it is beside it, such as "title" by a title, or it needs nothing beside it. When no place
    /// has that, the places the text merely stands in are named, and none of them is the place.
    pub sure: bool,
    /// Whether the task has more files than are read for a check: then "nowhere" means nowhere
    /// in those that were read.
    pub cut: bool,
}

/// The files of a task that can make a page, read once for all the findings of a check.
pub struct Files {
    /// Each file by its path from the task's folder, with its text and whether it is code.
    list: Vec<(String, String, bool)>,
    /// Whether there were more files than are read.
    cut: bool,
}

impl Files {
    pub fn of(root: &Path) -> Files {
        Files::at_most(root, MOST_FILES, MOST_READ)
    }

    fn at_most(root: &Path, most_files: usize, most_read: u64) -> Files {
        let mut builder = crate::search::walker(root);
        // This takes the place of the filter the walker came with, so git's own folder is among these.
        builder.filter_entry(|entry| {
            let folder = entry.file_type().is_some_and(|kind| kind.is_dir());
            let name = entry.file_name().to_string_lossy();
            !(folder && entry.depth() > 0 && NOT_PAGES.iter().any(|skipped| *skipped == name))
        });
        let mut list = Vec::new();
        let mut read = 0;
        let mut cut = false;
        for entry in builder.build().flatten() {
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                continue;
            }
            let path = crate::search::relative(root, entry.path());
            let Some(code) = kind_of(&path) else { continue };
            let Some(size) = entry.metadata().ok().map(|meta| meta.len()).filter(|size| *size <= MOST_BYTES) else {
                continue;
            };
            if read + size > most_read || list.len() >= most_files {
                cut = true;
                break;
            }
            let Ok(bytes) = std::fs::read(entry.path()) else { continue };
            // A zero byte near the start means this is not text.
            if bytes.iter().take(8000).any(|byte| *byte == 0) {
                continue;
            }
            let Ok(text) = String::from_utf8(bytes) else { continue };
            read += size;
            list.push((path, text, code));
        }
        list.sort();
        Files { list, cut }
    }

    /// Every line the needle stands on: the file, the line and the column from 1, and whether a
    /// word that tells it stands beside it.
    fn hits(&self, needle: &Needle) -> Vec<(&str, usize, usize, bool)> {
        let mut hits = Vec::new();
        for (path, text, code) in &self.list {
            if (needle.code_only && !code) || !needle.forms.iter().any(|form| text.contains(form.as_str())) {
                continue;
            }
            let lines: Vec<&str> = text.lines().collect();
            for (index, line) in lines.iter().enumerate() {
                let Some(column) = needle.on(line) else { continue };
                let beside = needle.beside.is_empty() || {
                    let around = lines[index.saturating_sub(AROUND)..(index + AROUND + 1).min(lines.len())]
                        .join("\n")
                        .to_lowercase();
                    needle.beside.iter().any(|word| around.contains(word.as_str()))
                };
                hits.push((path.as_str(), index + 1, column, beside));
            }
        }
        hits
    }

    /// Where the needle stands in the files. `nearby` says the place is that of what stands around
    /// the thing, not of the thing: the head a missing tag would be written in.
    pub fn sought(&self, needle: &Needle, nearby: bool) -> Sought {
        let hits = self.hits(needle);
        let told: Vec<_> = hits.iter().filter(|(_, _, _, beside)| *beside).collect();
        let sure = !told.is_empty() || needle.beside.is_empty();
        let chosen: Vec<_> = match (told.is_empty(), needle.or_anywhere) {
            (false, _) => told,
            (true, true) => hits.iter().collect(),
            (true, false) => Vec::new(),
        };
        Sought {
            text: needle.text.clone(),
            what: needle.what,
            places: chosen
                .iter()
                .take(MOST_NAMED)
                .map(|(file, line, column, _)| Place {
                    file: file.to_string(),
                    line: Some(*line as u32),
                    column: Some(*column as u32),
                    nearby,
                })
                .collect(),
            more: chosen.len().saturating_sub(MOST_NAMED),
            sure,
            cut: self.cut,
        }
    }
}

/// Looks for what each of the findings that have no place yet is about, in the files under
/// `root`, which are read only when one of them is about something written. A finding found
/// surely on one line has that line for its place; every one that was looked for says where it
/// was found.
pub fn place_by_text<'a>(
    findings: impl Iterator<Item = &'a mut Finding>,
    facts: &Facts,
    headers: &[Directives],
    root: &Path,
) {
    let mut files: Option<Files> = None;
    for finding in findings.filter(|finding| finding.place.is_none()) {
        let Some(needle) = needle(finding, facts, headers) else { continue };
        let sought = files.get_or_insert_with(|| Files::of(root)).sought(&needle, finding.near);
        if let ([one], 0, true) = (sought.places.as_slice(), sought.more, sought.sure) {
            finding.place = Some(one.clone());
        }
        finding.sought = Some(sought);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seo::dom::Dom;
    use crate::seo::findings::{About, Other};
    use crate::seo::page::header_robots;

    fn sandbox(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-seo-lookup-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    /// The findings of a page, each looked for in the files under `root`, as `check` does.
    fn placed(root: &Path, html: &str, headers: &[Directives]) -> Vec<Finding> {
        let dom = Dom::parse(html, true);
        let facts = Facts::read(&dom, true);
        let url = url::Url::parse("http://localhost:4000/tea").unwrap();
        let site = crate::seo::fetch::Site::of(crate::preview::Target::parse("localhost:4000").unwrap());
        let mut asker = crate::seo::fetch::Asker::new(site, false);
        let others: [Other; 0] = [];
        let about = About { url: &url, headers, others: &others };
        let mut found = crate::seo::findings::of(&facts, &about, &mut asker);
        place_by_text(found.iter_mut(), &facts, headers, root);
        found
    }

    fn of<'a>(found: &'a [Finding], kind: &str) -> &'a Finding {
        found.iter().find(|finding| finding.kind == kind).unwrap_or_else(|| panic!("no {kind} in {found:?}"))
    }

    fn at(place: &Option<Place>) -> Option<(String, u32, bool)> {
        place.as_ref().map(|place| (place.file.clone(), place.line.unwrap(), place.nearby))
    }

    fn places(sought: &Option<Sought>) -> Vec<(String, u32)> {
        sought
            .iter()
            .flat_map(|sought| sought.places.iter())
            .map(|place| (place.file.clone(), place.line.unwrap()))
            .collect()
    }

    /// A page the server sent whole, with no trace of where its tags were written: the title
    /// short, no description, no picture for shared links, a heading that skips a level, a
    /// picture nobody described, no `lang`. It names no address that would be asked.
    const PAGE: &str = r#"<!doctype html>
<html>
<head>
<title>Tea shop</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="canonical" href="/tea">
<meta property="og:title" content="Green tea from Uji">
<meta property="og:description" content="Loose leaf green tea.">
</head>
<body>
<h1>Green tea</h1>
<h3>Cups &amp; pots</h3>
<img src="/leaf.png">
</body>
</html>
"#;

    #[test]
    fn a_text_found_on_one_line_is_the_place_and_one_found_on_several_names_them_all() {
        let root = sandbox("text");
        write(
            &root,
            "index.html",
            "<!doctype html>\n<html>\n  <head>\n    <meta charset=\"utf-8\">\n  </head>\n  <body><div id=\"root\"></div></body>\n</html>\n",
        );
        write(
            &root,
            "src/pages/Tea.tsx",
            "export function Tea() {\n  return (\n    <main>\n      <Helmet><title>Tea shop</title></Helmet>\n      <h1>Green tea</h1>\n      <h3>Cups &amp; pots</h3>\n      <img src=\"/leaf.png\" />\n    </main>\n  );\n}\n",
        );
        // The same picture in another file, and the name of the shop in a link: neither is the title.
        write(&root, "src/Gallery.tsx", "export const Gallery = () => <img src=\"/leaf.png\" alt=\"\" />;\n");
        write(&root, "src/Nav.tsx", "export const Nav = () => <a href=\"/\">Tea shop</a>;\n");
        let found = placed(&root, PAGE, &[]);

        // The title: twice in the code, once with "title" beside it.
        let title = of(&found, "title.short");
        assert!(title.sought.as_ref().unwrap().sure);
        assert_eq!(at(&title.place), Some(("src/pages/Tea.tsx".into(), 4, false)));
        let sought = title.sought.as_ref().unwrap();
        assert_eq!((sought.text.as_str(), sought.what, sought.more), ("Tea shop", "text", 0));
        assert_eq!(sought.places[0].column, Some(22), "where on the line it begins, in characters from 1");
        // The heading is written with `&amp;` in the code, as the page has it.
        assert_eq!(at(&of(&found, "headings.jump").place), Some(("src/pages/Tea.tsx".into(), 6, false)));
        // The picture stands in two files, and nothing tells one from the other: both are named, none is the place.
        let picture = of(&found, "img.alt");
        assert_eq!(picture.place, None);
        assert_eq!(places(&picture.sought), [("src/Gallery.tsx".into(), 1), ("src/pages/Tea.tsx".into(), 7)]);
        // What is missing goes in the head: written in two files here, so it is not placed but named.
        let description = of(&found, "description.missing");
        assert_eq!(description.place, None);
        assert_eq!(description.sought.as_ref().unwrap().what, "head");
        assert_eq!(places(&description.sought), [("index.html".into(), 3), ("src/pages/Tea.tsx".into(), 4)]);
        // `<html>` without `lang`: there is one `<html` in the code.
        assert_eq!(at(&of(&found, "lang.missing").place), Some(("index.html".into(), 2, false)));

        // Without the title in the code, the name of the shop stands only in the link: it is named
        // where it stands, and it is not the place, for nothing there says it is the title.
        write(&root, "src/pages/Tea.tsx", "<h3>Cups &amp; pots</h3>\n");
        let found = placed(&root, PAGE, &[]);
        let title = of(&found, "title.short");
        assert_eq!(title.place, None);
        assert_eq!(places(&title.sought), [("src/Nav.tsx".into(), 1)]);
        assert!(!title.sought.as_ref().unwrap().sure);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn what_is_missing_is_placed_in_the_one_head_of_the_project_and_said_to_be_near() {
        let root = sandbox("head");
        write(
            &root,
            "index.html",
            "<!doctype html>\n<html lang=\"en\">\n  <head>\n    <title>Tea shop</title>\n  </head>\n</html>\n",
        );
        // Nothing of this writes a head: a header, a provider of Helmet, a word in a text.
        write(&root, "src/App.tsx", "<HelmetProvider>\n  <header>Shop</header>\n  <Header />\n</HelmetProvider>\n");
        write(&root, "README.md", "The page has a `<head>` in index.html.\n");
        let found = placed(&root, PAGE, &[]);
        let description = of(&found, "description.missing");
        assert_eq!(at(&description.place), Some(("index.html".into(), 3, true)));
        assert_eq!(at(&of(&found, "og.image").place), Some(("index.html".into(), 3, true)));
        // A heading that is missing is written nowhere yet, and the body stands everywhere: no place.
        let headless = placed(&root, "<html><head><title>Tea shop</title></head><body><p>Tea</p></body></html>", &[]);
        let missing = of(&headless, "h1.missing");
        assert_eq!((&missing.place, &missing.sought), (&None, &None));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_head_is_known_by_what_writes_one_in_each_framework() {
        let head = Needle::head();
        for line in [
            "<head>",
            "  <head lang=\"en\">",
            "import Head from 'next/head'; <Head>",
            "<Helmet>",
            "<svelte:head>",
            "useHead({ title: 'Tea' })",
            "useSeoMeta({",
            "export const metadata: Metadata = {",
            "export async function generateMetadata({ params }) {",
            "export const meta: MetaFunction = () => [",
        ] {
            assert!(head.on(line).is_some(), "{line}");
        }
        for line in [
            "<header>",
            "<Header />",
            "<HelmetProvider>",
            "<Headline>",
            "const headers = {}",
            "export const metadataBase",
        ] {
            assert_eq!(head.on(line), None, "{line}");
        }
    }

    #[test]
    fn a_text_is_found_as_code_writes_it_and_not_where_tests_builds_or_other_packages_stand() {
        let root = sandbox("forms");
        write(&root, ".gitignore", "generated/\n");
        let found = |html: &str| {
            let dom = Dom::parse(html, true);
            let facts = Facts::read(&dom, true);
            let title = facts.title().unwrap().clone();
            let finding = Finding::warning("title.short", String::new()).on(&title.at);
            Files::of(&root).sought(&needle(&finding, &facts, &[]).unwrap(), false)
        };
        // In HTML with its signs written out, in a string with its quote escaped.
        write(&root, "src/a.html", "<title>Tea &amp; cups</title>\n");
        write(&root, "src/b.ts", "const title = 'Tom\\'s tea';\n");
        write(&root, "src/c.vue", "useHead({ title: \"Tom's tea\" })\n");
        assert_eq!(places(&Some(found("<title>Tea &amp; cups</title>"))), [("src/a.html".into(), 1)]);
        assert_eq!(places(&Some(found("<title>Tom's tea</title>"))), [("src/b.ts".into(), 1), ("src/c.vue".into(), 1)]);
        // What tests, builds, packages and git's ignored files say is not where the page is written.
        for path in [
            "src/Tea.test.tsx",
            "src/Tea.stories.tsx",
            "e2e/tea.spec.ts",
            "tests/tea.ts",
            "node_modules/shop/index.js",
            "dist/index.html",
            ".next/server/page.js",
            "generated/page.html",
            "package.json",
            "logo.png",
        ] {
            write(&root, path, "<title>Green tea</title>\n");
        }
        let nowhere = found("<title>Green tea</title>");
        assert_eq!((nowhere.places.len(), nowhere.more), (0, 0));
        // A text in a file of words counts too: translations hold the words of many pages.
        write(&root, "locales/en.json", "{\n  \"title\": \"Green tea\"\n}\n");
        assert_eq!(places(&Some(found("<title>Green tea</title>"))), [("locales/en.json".into(), 2)]);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_task_with_more_files_than_are_read_says_so() {
        let root = sandbox("cut");
        for at in 0..3 {
            write(&root, &format!("src/page{at}.tsx"), "<title>Tea shop</title>\n");
        }
        let dom = Dom::parse("<title>Tea shop</title>", true);
        let facts = Facts::read(&dom, true);
        let title = Finding::warning("title.short", String::new()).on(&facts.title().unwrap().at);
        let needle = needle(&title, &facts, &[]).unwrap();
        let all = Files::of(&root).sought(&needle, false);
        assert_eq!((all.places.len(), all.cut), (3, false));
        let some = Files::at_most(&root, 2, MOST_READ).sought(&needle, false);
        assert_eq!((some.places.len(), some.cut), (2, true));
        let none = Files::at_most(&root, MOST_FILES, 10).sought(&needle, false);
        assert_eq!((none.places.len(), none.cut), (0, true));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_text_found_in_many_places_names_eight_and_counts_the_rest() {
        let root = sandbox("many");
        for at in 0..11 {
            write(&root, &format!("src/page{at:02}.tsx"), "<img src=\"/leaf.png\" />\n");
        }
        let found = placed(&root, PAGE, &[]);
        let sought = of(&found, "img.alt").sought.clone().unwrap();
        assert_eq!((sought.places.len(), sought.more), (8, 3));
        assert_eq!(sought.places[0].file, "src/page00.tsx");
        assert_eq!(of(&found, "img.alt").place, None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_type_of_schema_org_is_found_only_where_it_is_named_a_type_and_a_header_only_where_it_is_sent() {
        let root = sandbox("schema");
        write(
            &root,
            "src/Product.tsx",
            "// A Product page.\nconst data = {\n  '@context': 'https://schema.org',\n  '@type': 'Product',\n};\n",
        );
        write(&root, "src/types.ts", "export type Kind = 'Product' | 'Order';\n");
        write(&root, "next.config.js", "headers: [{ key: 'X-Robots-Tag', value: 'noindex, nofollow' }]\n");
        write(&root, "docs/robots.md", "We send noindex, nofollow on staging.\n");
        let page = r#"<html lang="en"><head><title>Green tea from Uji, loose leaf</title>
<script type="application/ld+json">{"@context":"https://schema.org","@type":"Product"}</script>
</head><body><h1>Tea</h1></body></html>"#;
        let headers = [header_robots("noindex, nofollow")];
        let found = placed(&root, page, &headers);
        let schema = of(&found, "schema.required");
        assert_eq!(at(&schema.place), Some(("src/Product.tsx".into(), 4, false)));
        let header =
            found.iter().find(|finding| finding.kind == "robots.nofollow" && finding.subject == "header").unwrap();
        assert_eq!(at(&header.place), Some(("next.config.js".into(), 1, false)));
        // A type named nowhere as a type is found nowhere, though the word stands in comments.
        write(&root, "src/Product.tsx", "// A Product page.\n");
        let found = placed(&root, page, &headers);
        let schema = of(&found, "schema.required");
        assert_eq!((schema.place.as_ref(), schema.sought.as_ref().map(|sought| sought.places.len())), (None, Some(0)));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_address_an_image_service_serves_a_picture_at_names_the_one_that_was_written() {
        assert_eq!(picture("/_next/image?url=%2Fimg%2Fshield.svg&w=64&q=75"), "/img/shield.svg");
        assert_eq!(picture("http://localhost:3000/_next/image?url=%2Fa.png&w=8"), "/a.png");
        assert_eq!(picture("/_ipx/w_80&f_webp/img/tea.png"), "/img/tea.png");
        assert_eq!(picture(" /leaf.png "), "/leaf.png");
    }

    #[test]
    fn a_finding_about_nothing_written_is_not_looked_for() {
        let dom = Dom::parse(PAGE, true);
        let facts = Facts::read(&dom, true);
        let more = Finding::warning("img.alt", String::new()).about("more");
        assert_eq!(needle(&more, &facts, &[]), None, "a count of more pictures");
        let short = Finding::warning("title.short", String::new()).on(&Facts::read(
            &Dom::parse("<title>Te</title>", true),
            true,
        )
        .title()
        .unwrap()
        .at);
        assert_eq!(
            needle(&short, &Facts::read(&Dom::parse("<title>Te</title>", true), true), &[]),
            None,
            "too short to tell"
        );
    }
}
