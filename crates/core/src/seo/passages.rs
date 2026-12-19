//! The text of a page passage by passage, as "AI search" in Checks shows it.
//!
//! A crawler of an AI search reads the HTML the server sends and lifts passages
//! out of it: a heading, the paragraph under it, an item of a list. The block
//! shows the page that way, from the top to the bottom, and marks the passages
//! the lines of the look are about: the paragraph that is too long to be quoted
//! whole, the question with no short answer under it, the date the markup does
//! not name, the text that exists only after JavaScript. Which passage a line is
//! about is read off the page by the same rules that made the line (`quotable`,
//! `without`), never guessed.

use super::dom::{Dom, Id};
use super::findings::Place;
use super::page::stretches;
use super::quotable::Mark;
use serde::Serialize;

/// How many passages of one page are handed to the interface, and how many characters in all.
const MOST_PASSAGES: usize = 600;
const MOST_CHARS: usize = 60_000;
/// How much of one passage is handed over: a longer one is cut, and says how many words it has.
const MOST_PASSAGE: usize = 3_000;
/// The parts of a page that stand around its content, the same on every page.
const AROUND: [&str; 4] = ["nav", "header", "footer", "aside"];

/// What a line of the look says of one passage.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Note {
    /// The kind of the line, such as "quote.paragraphs".
    pub kind: &'static str,
    pub level: Mark,
    /// What it is, in a few words, as the passage is labelled with it.
    pub said: String,
    /// How many passages it is about, from this one on: a question and the answer under it are two.
    pub span: usize,
}

impl Note {
    pub fn new(kind: &'static str, level: Mark, said: impl Into<String>) -> Note {
        Note { kind, level, said: said.into(), span: 1 }
    }
}

/// One passage of the page: a heading, a paragraph, an item of a list, a cell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Passage {
    /// The element it stands in: "h2", "p", "li", "td", "div".
    pub tag: String,
    /// The level of the heading it is, when it is one.
    pub level: Option<u8>,
    pub text: String,
    /// How many words it has, however much of it was handed over.
    pub words: usize,
    /// Whether it stands around the content, in a `nav`, `header`, `footer` or `aside`.
    pub around: bool,
    pub notes: Vec<Note>,
    /// Where it was written in the task's code, when that is known exactly.
    pub place: Option<Place>,
    #[serde(skip)]
    pub id: Id,
}

impl Passage {
    /// Whether a line of this kind says something of it.
    pub fn noted(&self, kind: &str) -> bool {
        self.notes.iter().any(|note| note.kind == kind)
    }
}

/// The passages of a page in the order a reader meets them. `scripting` is how the tree was read.
pub fn of(dom: &Dom, scripting: bool) -> Vec<Passage> {
    stretches(dom, scripting)
        .into_iter()
        .map(|stretch| {
            let element = dom.element(stretch.id);
            let tag = element.map(|element| element.name.clone()).unwrap_or_default();
            let around = AROUND.iter().any(|name| dom.is(stretch.id, name) || dom.inside(stretch.id, name));
            Passage {
                tag: if tag == "body" { "div".into() } else { tag },
                level: stretch.level,
                words: stretch.text.split_whitespace().count(),
                text: stretch.text,
                around,
                notes: Vec::new(),
                place: None,
                id: stretch.id,
            }
        })
        .collect()
}

/// The passages as they are handed over: at most so many, each at most so long. Says whether
/// any was left out or cut.
pub fn handed(all: &[Passage]) -> (Vec<Passage>, bool) {
    let mut out = Vec::new();
    let mut chars = 0usize;
    let mut cut = false;
    for passage in all {
        if out.len() >= MOST_PASSAGES || chars >= MOST_CHARS {
            cut = true;
            break;
        }
        let mut passage = passage.clone();
        if passage.text.chars().count() > MOST_PASSAGE {
            passage.text = format!("{}…", passage.text.chars().take(MOST_PASSAGE).collect::<String>());
            cut = true;
        }
        chars += passage.text.chars().count();
        out.push(passage);
    }
    (out, cut)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_read_passage_by_passage_each_with_the_element_it_stands_in() {
        let dom = Dom::parse(
            "<body><header><nav><a href='/'>Home</a></nav></header><main><h1>Green tea</h1>
            <p>Loose <b>leaf</b>, from Uji.</p><ul><li>Warm the pot.</li></ul>
            <table><tr><th>Tea</th><td>75</td></tr></table></main><footer>© Tea shop</footer></body>",
            false,
        );
        let passages = of(&dom, false);
        let read: Vec<(&str, Option<u8>, &str, usize, bool)> = passages
            .iter()
            .map(|one| (one.tag.as_str(), one.level, one.text.as_str(), one.words, one.around))
            .collect();
        assert_eq!(
            read,
            [
                ("nav", None, "Home", 1, true),
                ("h1", Some(1), "Green tea", 2, false),
                ("p", None, "Loose leaf, from Uji.", 4, false),
                ("li", None, "Warm the pot.", 3, false),
                ("th", None, "Tea", 1, false),
                ("td", None, "75", 1, false),
                ("footer", None, "© Tea shop", 3, true),
            ]
        );
    }

    #[test]
    fn what_is_handed_over_is_cut_where_it_grows_too_long_and_says_so() {
        let long = "word ".repeat(1_000);
        let dom = Dom::parse(&format!("<body><p>{long}</p><p>Short.</p></body>"), false);
        let (given, cut) = handed(&of(&dom, false));
        assert!(cut);
        assert_eq!(given.len(), 2);
        assert_eq!(given[0].words, 1_000, "the words are counted whole");
        assert!(given[0].text.ends_with('…'));
        assert_eq!(given[0].text.chars().count(), MOST_PASSAGE + 1);
        let (whole, cut) = handed(&of(&Dom::parse("<body><p>Short.</p></body>", false), false));
        assert_eq!((whole.len(), cut), (1, false));
    }
}
