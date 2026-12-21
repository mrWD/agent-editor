//! Where in the task's code a thing of a page was written.
//!
//! A finding is worth more with the file and the line to change. There are two
//! ways to know them, and no third: nothing here guesses.
//!
//! - **The page says so.** In development, frameworks and build plugins leave
//!   on an element where it was written, and the page script of the Preview
//!   reads that (the same reading "Pick an element" shows). The script marks
//!   the elements it knows the place of in the page it hands over, and gives
//!   the places beside it.
//! - **The page is a file.** A static site is served as its files are: when
//!   the server sent, byte for byte, a file of the project that stands where
//!   the page's address says, an element's line in the page is its line in
//!   that file.
//!
//! When neither holds, a finding has no place, and the interface says so.

use super::dom::{Dom, Id};
use super::findings::{Finding, Place};
use std::collections::HashMap;
use std::path::{Component, Path};

/// The folders of a project a static site is commonly served from, the project itself first.
/// What a build puts out is left aside: a line there is not where the page was written.
const SERVED_FROM: [&str; 7] = ["", "public", "static", "site", "www", "docs", "src"];

/// The file of the project that the server sent as this page, byte for byte, when there is one.
/// `path` is the page's address on the service, `body` what the server sent.
pub fn file_served(root: &Path, path: &str, body: &str) -> Option<String> {
    let plain = path.split(['?', '#']).next().unwrap_or_default().trim_start_matches('/');
    // An address written with signs for other signs, or one that climbs out, names no file here.
    if plain.contains('%') || Path::new(plain).components().any(|part| !matches!(part, Component::Normal(_))) {
        return None;
    }
    let mut names = Vec::new();
    match plain {
        "" => names.push("index.html".to_string()),
        dir if dir.ends_with('/') => names.push(format!("{dir}index.html")),
        file => {
            names.push(file.to_string());
            if Path::new(file).extension().is_none() {
                names.push(format!("{file}.html"));
                names.push(format!("{file}/index.html"));
            }
        }
    }
    let real_root = root.canonicalize().ok()?;
    for top in SERVED_FROM {
        for name in &names {
            let inside = if top.is_empty() { name.clone() } else { format!("{top}/{name}") };
            let Ok(real) = root.join(&inside).canonicalize() else { continue };
            let same_size =
                std::fs::metadata(&real).is_ok_and(|meta| meta.is_file() && meta.len() == body.len() as u64);
            if real.starts_with(&real_root)
                && same_size
                && std::fs::read(&real).is_ok_and(|bytes| bytes == body.as_bytes())
            {
                return Some(inside);
            }
        }
    }
    None
}

/// The line an opening tag begins on, given the line it ends on: a tag written over several
/// lines is read as standing on its last one, and whoever opens the file wants its first.
fn tag_start(lines: &[&str], end: u32, name: &str) -> u32 {
    let open = format!("<{name}");
    let last = (end as usize).min(lines.len());
    (1..=last)
        .rev()
        .take(40)
        .find(|line| lines[line - 1].to_ascii_lowercase().contains(&open))
        .map_or(end, |line| line as u32)
}

/// The opening tags of a page, each with the elements that are written exactly so, in order.
fn by_tag(dom: &Dom) -> HashMap<String, Vec<Id>> {
    let mut found: HashMap<String, Vec<Id>> = HashMap::new();
    for id in dom.elements() {
        found.entry(dom.element(id).expect("listed as an element").written()).or_default().push(id);
    }
    found
}

/// A page that is a file of the project: the file, and the page as the server sent it.
struct Served<'a> {
    file: String,
    lines: Vec<&'a str>,
    sent: &'a Dom,
    /// The page as sent, by its opening tags.
    tags: HashMap<String, Vec<Id>>,
}

/// Everything that is known about where a page was written.
pub struct Sources<'a> {
    /// The places the page script gave, by the number it marked the element with.
    marks: &'a [Place],
    served: Option<Served<'a>>,
    /// The page the findings were read from, by its opening tags.
    read: HashMap<String, Vec<Id>>,
}

impl<'a> Sources<'a> {
    /// `read` is the page the findings were read from; `marks` what the page script said of it.
    /// `served` is the file that was sent as the page, when one was, with the page as it was sent.
    pub fn new(read: &Dom, marks: &'a [Place], served: Option<(String, &'a str, &'a Dom)>) -> Sources<'a> {
        Sources {
            marks,
            served: served.map(|(file, text, sent)| Served {
                file,
                lines: text.lines().collect(),
                sent,
                tags: by_tag(sent),
            }),
            read: by_tag(read),
        }
    }

    /// Where the thing a finding is about was written, when that is known.
    pub fn place(&self, finding: &Finding) -> Option<Place> {
        let at = finding.at.as_ref()?;
        // A place without a file is the page script saying it knows none.
        if let Some(place) = at.mark.and_then(|mark| self.marks.get(mark)).filter(|place| !place.file.is_empty()) {
            return Some(Place { nearby: place.nearby || finding.near, ..place.clone() });
        }
        let served = self.served.as_ref()?;
        // The same element in the page as it was sent: the one written the same, at the same
        // count from the top. When scripts added or took away such elements, the count no longer
        // says which is which, and nothing is claimed.
        let (alike, sent_alike) = (self.read.get(&at.written)?, served.tags.get(&at.written)?);
        let twin = (alike.len() == sent_alike.len()).then(|| alike.iter().position(|id| *id == at.id)).flatten()?;
        let element = served.sent.element(sent_alike[twin])?;
        Some(Place {
            file: served.file.clone(),
            line: Some(tag_start(&served.lines, element.line, &element.name)),
            column: None,
            nearby: finding.near,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::seo::findings::Level;
    use crate::seo::page::Facts;

    fn sandbox(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-seo-source-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    #[test]
    fn the_file_that_was_sent_as_the_page_is_found_only_when_it_is_the_same_byte_for_byte() {
        let root = sandbox("served");
        write(&root, "index.html", "<h1>Home</h1>\n");
        write(&root, "about.html", "<h1>About</h1>\n");
        write(&root, "public/tea/index.html", "<h1>Tea</h1>\n");
        write(&root, "dist/cups.html", "<h1>Cups</h1>\n");
        let served = |path: &str, body: &str| file_served(&root, path, body);
        assert_eq!(served("/", "<h1>Home</h1>\n").as_deref(), Some("index.html"));
        assert_eq!(served("/index.html?x=1#top", "<h1>Home</h1>\n").as_deref(), Some("index.html"));
        assert_eq!(served("/about", "<h1>About</h1>\n").as_deref(), Some("about.html"));
        assert_eq!(served("/tea/", "<h1>Tea</h1>\n").as_deref(), Some("public/tea/index.html"));
        assert_eq!(served("/tea", "<h1>Tea</h1>\n").as_deref(), Some("public/tea/index.html"));
        // A server that changed the page on its way, or built it, sent no file of the project.
        assert_eq!(served("/", "<h1>Home</h1>\n<script src=\"/reload.js\"></script>\n"), None);
        assert_eq!(served("/cups.html", "<h1>Cups</h1>\n"), None, "what a build put out is not where it was written");
        assert_eq!(served("/../index.html", "<h1>Home</h1>\n"), None);
        assert_eq!(served("/missing", "<h1>Home</h1>\n"), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    fn finding(at: &crate::seo::page::At, near: bool) -> Finding {
        Finding {
            kind: "test",
            level: Level::Warning,
            text: String::new(),
            subject: String::new(),
            element: None,
            at: Some(at.clone()),
            place: None,
            sought: None,
            against: None,
            near,
            selector: None,
        }
    }

    #[test]
    fn a_place_the_page_gave_is_taken_and_a_missing_thing_is_placed_near_what_holds_it() {
        let marks = [
            Place { file: "app/layout.tsx".into(), line: Some(12), column: Some(5), nearby: false },
            Place { file: "app/page.tsx".into(), line: Some(3), column: None, nearby: true },
            Place { file: "app/page.tsx".into(), line: Some(9), column: Some(7), nearby: false },
            Place { file: "app/Steps.tsx".into(), line: Some(4), column: Some(9), nearby: false },
        ];
        let html = r#"<head data-ae-at="0"><title data-ae-at="1">Tea</title></head><body><h1>Tea</h1>
            <p data-ae-at="2">Loose leaf,
            from Uji.</p><ul><li data-ae-at="3">Warm the pot.</li></ul></body>"#;
        let dom = Dom::parse(html, true);
        let facts = Facts::read(&dom, true);
        let sources = Sources::new(&dom, &marks, None);
        assert_eq!(sources.place(&finding(&facts.title().unwrap().at, false)), Some(marks[1].clone()));
        // A paragraph and an item of a list, as a heading: where the page script says they begin.
        let block = |text: &str| facts.blocks.iter().find(|block| block.text == text).unwrap().at.clone();
        assert_eq!(sources.place(&finding(&block("Loose leaf, from Uji."), false)), Some(marks[2].clone()));
        assert_eq!(sources.place(&finding(&block("Warm the pot."), false)), Some(marks[3].clone()));
        let missing = sources.place(&finding(facts.head.as_ref().unwrap(), true)).unwrap();
        assert_eq!((missing.file.as_str(), missing.line, missing.nearby), ("app/layout.tsx", Some(12), true));
        assert_eq!(
            sources.place(&finding(&facts.headings[0].at, false)),
            None,
            "the page said nothing of it: no guess"
        );
        let nameless = [Place { file: String::new(), line: Some(1), column: None, nearby: false }];
        assert_eq!(Sources::new(&dom, &nameless, None).place(&finding(facts.head.as_ref().unwrap(), true)), None);
    }

    #[test]
    fn in_a_page_that_is_a_file_an_element_is_on_the_line_the_file_has_it_on() {
        let file = "<!doctype html>\n<html lang=\"en\">\n<head>\n<title>Tea</title>\n</head>\n<body>\n<h1>Tea</h1>\n<img src=\"/a.png\">\n<p>One</p>\n<img\n  src=\"/a.png\"\n>\n<img src=\"/b.png\"\n     class=\"wide\">\n</body>\n</html>\n";
        let sent = Dom::parse(file, false);
        // The page as it stands: a script gave the heading a class and added a paragraph.
        let standing = file.replace("<h1>", "<h1 class=\"ready\">").replace("<p>One</p>", "<p>One</p><p>Two</p>");
        let shown = Dom::parse(&standing, true);
        let facts = Facts::read(&shown, true);
        let sources = Sources::new(&shown, &[], Some(("site/index.html".into(), file, &sent)));
        let line = |at: &crate::seo::page::At| sources.place(&finding(at, false)).map(|place| (place.file, place.line));
        assert_eq!(line(&facts.title().unwrap().at), Some(("site/index.html".into(), Some(4))));
        assert_eq!(line(&facts.images[0].at), Some(("site/index.html".into(), Some(8))));
        assert_eq!(
            line(&facts.images[1].at),
            Some(("site/index.html".into(), Some(10))),
            "a tag over several lines is where it begins"
        );
        assert_eq!(line(&facts.images[2].at), Some(("site/index.html".into(), Some(13))));
        assert_eq!(line(&facts.headings[0].at), None, "a script changed the tag: it is not the file's any more");
        let near = sources.place(&finding(facts.head.as_ref().unwrap(), true)).unwrap();
        assert_eq!((near.line, near.nearby), (Some(3), true));
        // Read from the page as it was sent, every element is its own twin.
        let sent_facts = Facts::read(&sent, false);
        let own = Sources::new(&sent, &[], Some(("site/index.html".into(), file, &sent)));
        assert_eq!(own.place(&finding(&sent_facts.headings[0].at, false)).unwrap().line, Some(7));
    }
}
