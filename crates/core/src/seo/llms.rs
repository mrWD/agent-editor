//! A site's llms.txt, read by the format it is proposed in.
//!
//! `/llms.txt` is a page of Markdown a site writes for language models: what
//! the site is, in a few lines, and where its pages worth reading are. It is a
//! proposal (llmstxt.org), not a standard, and few crawlers ask for it yet; a
//! site that has one wants it to be right. The format is small:
//!
//! - a first line `# Name`: the only part that must be there;
//! - a summary in a quotation (`> …`);
//! - any text, but no headings;
//! - sections `## Name`, each a list of links `- [Title](address): what it is`;
//!   a section called "Optional" holds what a model may skip.
//!
//! `/llms-full.txt` is the companion some sites add: the text of the pages
//! themselves in one file. It has no format of its own to hold it to.

use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;

/// How many problems of one file are listed.
const MOST_PROBLEMS: usize = 30;

/// A link of a section.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Link {
    pub name: String,
    /// Where it leads, as written.
    pub href: String,
    /// The section it stands in.
    pub section: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Section {
    pub name: String,
    /// How many links it lists.
    pub links: usize,
    pub line: u32,
}

/// A line that is not what the format asks for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    pub line: u32,
    pub text: String,
}

/// An llms.txt as it reads.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize)]
pub struct Llms {
    /// The name of the site: its first line. `None` when the file does not begin with one.
    pub title: Option<String>,
    pub summary: Option<String>,
    pub sections: Vec<Section>,
    pub links: Vec<Link>,
    pub problems: Vec<Problem>,
}

/// A line that is an item of a list: `- text`, `* text`, `+ text`.
fn item(line: &str) -> Option<&str> {
    let line = line.trim_start();
    ["- ", "* ", "+ "].iter().find_map(|mark| line.strip_prefix(mark)).map(str::trim)
}

/// A heading of Markdown: how deep it is, and what it says.
fn heading(line: &str) -> Option<(usize, &str)> {
    let depth = line.bytes().take_while(|byte| *byte == b'#').count();
    let rest = &line[depth..];
    ((1..=6).contains(&depth) && (rest.is_empty() || rest.starts_with([' ', '\t'])))
        .then(|| (depth, rest.trim().trim_end_matches('#').trim()))
}

/// The link an item of a section is: its name and its address.
fn link_of(text: &str) -> Option<(String, String)> {
    static LINK: OnceLock<Regex> = OnceLock::new();
    let link = LINK.get_or_init(|| {
        Regex::new(r#"^\[([^\]]*)\]\(\s*<?([^)\s>]*)>?(?:\s+"[^"]*")?\s*\)(?:\s*:\s*.*)?$"#)
            .expect("the shape of a link")
    });
    let found = link.captures(text)?;
    Some((found[1].trim().to_string(), found[2].to_string()))
}

/// Reads the text of an llms.txt.
pub fn parse(text: &str) -> Llms {
    let mut llms = Llms::default();
    let mut more = 0usize;
    let mut problems: Vec<Problem> = Vec::new();
    let mut problem = |line: u32, text: String| match problems.len() < MOST_PROBLEMS {
        true => problems.push(Problem { line, text }),
        false => more += 1,
    };
    let mut summary: Vec<&str> = Vec::new();
    // Whether what stands inside a fence of code is being skipped: it is shown, not meant.
    let mut fenced = false;
    let mut begun = false;
    for (index, raw) in text.trim_start_matches('\u{feff}').lines().enumerate() {
        let number = index as u32 + 1;
        let line = raw.trim_end();
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
            continue;
        }
        if fenced || line.trim().is_empty() {
            continue;
        }
        if !begun {
            begun = true;
            match heading(line) {
                Some((1, name)) if !name.is_empty() => {
                    llms.title = Some(name.to_string());
                    continue;
                }
                _ => problem(
                    number,
                    "The file does not begin with the name of the site as a title (`# Name`). It is the one part the format cannot do without.".into(),
                ),
            }
        }
        match heading(line) {
            Some((1, name)) => problem(
                number,
                format!(
                    "`# {name}` is a second title. The format has one, on the first line; a part of the file begins with `##`."
                ),
            ),
            Some((2, name)) => llms.sections.push(Section { name: name.to_string(), links: 0, line: number }),
            Some((depth, name)) if llms.sections.is_empty() => problem(
                number,
                format!(
                    "`{} {name}` stands before the first section. Between the title and the sections the format takes text and lists, and no headings.",
                    "#".repeat(depth)
                ),
            ),
            Some(_) => {}
            None => match (llms.sections.last_mut(), item(line)) {
                (Some(section), Some(text)) => match link_of(text) {
                    Some((name, href)) if !href.is_empty() => {
                        section.links += 1;
                        llms.links.push(Link { name, href, section: section.name.clone(), line: number });
                    }
                    Some(_) => problem(number, format!("The link `{text}` names no address.")),
                    None => problem(
                        number,
                        format!(
                            "`- {}` is not a link. An item of a section is written `- [Title](address)`, with `: what it is` after it if wanted.",
                            text.chars().take(80).collect::<String>()
                        ),
                    ),
                },
                (None, _) if line.trim_start().starts_with('>') => {
                    summary.push(line.trim_start().trim_start_matches('>').trim());
                }
                _ => {}
            },
        }
    }
    for section in llms.sections.iter().filter(|section| section.links == 0) {
        problem(
            section.line,
            format!(
                "The section `## {}` lists no links. A section is a list of links to pages worth reading.",
                section.name
            ),
        );
    }
    if begun && llms.sections.is_empty() {
        problem(
            0,
            "The file has no section (`## Name`) with links: it says what the site is and not where to read more."
                .into(),
        );
    }
    if more > 0 {
        problems.push(Problem { line: 0, text: format!("{more} more lines are not what the format asks for.") });
    }
    let summary = summary.join(" ");
    llms.summary = (!summary.is_empty()).then_some(summary);
    llms.problems = problems;
    llms
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A file in the shape of the example the proposal gives: a title, a summary, text and a list
    /// that are not links, then sections of links, the last of them for what may be skipped.
    const PROPOSED: &str = "# Tea shop

> Tea shop sells loose leaf tea from Uji, and writes about how it is grown, picked and brewed.

Important notes:

- Prices are in euros and include tax
- Every page has a version in Markdown at the same address with `.md` after it

## Docs

- [How to brew green tea](https://shop.example/guides/brewing.html.md): Water, time and cups, in a page
- [Shipping](https://shop.example/shipping.md): Where we ship and what it costs

## Examples

- [A tin of sencha](https://shop.example/tea/sencha.md): A page of one tea, as all of them are written

## Optional

- [The history of the shop](https://shop.example/about/history.md)
";

    #[test]
    fn a_file_in_the_shape_the_proposal_gives_is_read() {
        let llms = parse(PROPOSED);
        assert_eq!(llms.title.as_deref(), Some("Tea shop"));
        assert!(llms.summary.as_deref().unwrap().starts_with("Tea shop sells loose leaf tea from Uji"));
        let sections: Vec<_> = llms.sections.iter().map(|section| (section.name.as_str(), section.links)).collect();
        assert_eq!(sections, [("Docs", 2), ("Examples", 1), ("Optional", 1)]);
        assert_eq!(llms.links.len(), 4);
        assert_eq!(
            (
                llms.links[0].name.as_str(),
                llms.links[0].href.as_str(),
                llms.links[0].section.as_str(),
                llms.links[0].line
            ),
            ("How to brew green tea", "https://shop.example/guides/brewing.html.md", "Docs", 12)
        );
        assert_eq!(llms.problems, [], "the list before the first section is text, not links");
    }

    #[test]
    fn what_is_not_what_the_format_asks_for_is_listed_with_its_line() {
        let llms = parse(
            "Tea shop\n\n# Tea shop\n### Notes\n## Pages\n- [Tea](/tea.md): green\n- just words\n* [Cups]( /cups \"All cups\" )\n- [Nowhere]()\n```\n- not an item\n```\n## Empty\nSome words.\n",
        );
        let said: Vec<(u32, &str)> =
            llms.problems.iter().map(|problem| (problem.line, problem.text.as_str())).collect();
        assert_eq!(
            said,
            [
                (
                    1,
                    "The file does not begin with the name of the site as a title (`# Name`). It is the one part the format cannot do without."
                ),
                (
                    3,
                    "`# Tea shop` is a second title. The format has one, on the first line; a part of the file begins with `##`."
                ),
                (
                    4,
                    "`### Notes` stands before the first section. Between the title and the sections the format takes text and lists, and no headings."
                ),
                (
                    7,
                    "`- just words` is not a link. An item of a section is written `- [Title](address)`, with `: what it is` after it if wanted."
                ),
                (9, "The link `[Nowhere]()` names no address."),
                (13, "The section `## Empty` lists no links. A section is a list of links to pages worth reading."),
            ]
        );
        assert_eq!(llms.title, None);
        let links: Vec<_> = llms.links.iter().map(|link| (link.name.as_str(), link.href.as_str())).collect();
        assert_eq!(links, [("Tea", "/tea.md"), ("Cups", "/cups")], "what stands in a fence of code is not read");

        let bare = parse("# Tea shop\n\n> We sell tea.\n> Since 1999.\n");
        assert_eq!(bare.summary.as_deref(), Some("We sell tea. Since 1999."));
        assert_eq!(bare.problems.len(), 1);
        assert!(bare.problems[0].text.starts_with("The file has no section"));
        assert_eq!(parse("").problems, []);
    }
}
