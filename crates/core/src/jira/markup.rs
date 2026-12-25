//! Jira's own markup, read as Markdown.
//!
//! A description and a comment of Jira come as text in a notation of its own:
//! `h2.` for a heading, `*word*` for bold, `{code:java}` around code, a table
//! drawn with bars. The panel at the side and the agents read Markdown, so the
//! text is turned into that. What is not known here is left as it was written:
//! a text with a stray mark in it is better than one with a piece missing.

use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

/// A file attached to an issue: a text names it by its name alone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attached {
    pub name: String,
    pub url: String,
    pub picture: bool,
}

/// What a text speaks of without saying it whole: the files it shows, and the people it calls by an id.
#[derive(Debug, Default)]
pub struct Around {
    pub files: Vec<Attached>,
    /// Names of people by their account id, or by their user name on a server of one's own.
    pub people: HashMap<String, String>,
}

static BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{(code|noformat)(?::([^}\n]*))?\}").unwrap());
static BOXES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{quote\}|\{panel(?::[^}\n]*)?\}").unwrap());
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^h([1-6])\.\s+(.*)$").unwrap());
static ITEM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([*#]+|-+)\s+(.+)$").unwrap());
static RULE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-{4,}$").unwrap());
static UNSEEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\{(?:color|anchor)(?::[^}\n]*)?\}").unwrap());
/// A mark set between braces, as Jira writes one that stands inside a word: `un{*}bold{*}ed`.
static BRACED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\{([*_+^~-])\}").unwrap());
static MEDIA: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[^|/]+\.(png|jpe?g|gif|webp|avif|bmp|svg|heic|mp4|mov|webm)$").unwrap());

/// A text of Jira as Markdown.
pub fn markdown(source: &str, around: &Around) -> String {
    let source = source.replace("\r\n", "\n").replace('\r', "\n").replace('\u{a0}', " ");
    let mut page = Page { around, lines: Vec::new(), boxes: Vec::new(), counted: Vec::new(), inside: None };
    let mut from = 0;
    while let Some(open) = BLOCK.captures_at(&source, from) {
        let whole = open.get(0).unwrap();
        let end = format!("{{{}}}", &open[1]);
        // One that is never closed is no block: Jira shows its mark as text, and so is it here.
        let Some(length) = source[whole.end()..].find(&end) else { break };
        page.text(&source[from..whole.start()]);
        page.code(open.get(2).map_or("", |said| said.as_str()), &source[whole.end()..whole.end() + length]);
        from = whole.end() + length + end.len();
    }
    page.text(&source[from..]);
    page.lines.join("\n").trim().to_string()
}

/// The Markdown as it is written, line by line.
struct Page<'a> {
    around: &'a Around,
    lines: Vec<String>,
    /// The quotes and panels that are open: `quote` and `panel`, the innermost last.
    boxes: Vec<&'static str>,
    /// For a list: the number of the last item at each depth.
    counted: Vec<usize>,
    /// How far in the text of the last item stands, while a line may still go on with it.
    inside: Option<usize>,
}

impl Page<'_> {
    fn push(&mut self, line: &str) {
        let bars = ">".repeat(self.boxes.len());
        self.lines.push(match (bars.is_empty(), line.is_empty()) {
            (true, _) => line.to_string(),
            (false, true) => bars,
            (false, false) => format!("{bars} {line}"),
        });
    }

    /// An empty line, unless there is one already.
    fn gap(&mut self) {
        let empty = self.lines.last().is_none_or(|line| line.trim_matches(['>', ' ']).is_empty());
        if !empty {
            self.push("");
        }
        self.inside = None;
    }

    fn inline(&self, text: &str) -> String {
        inline(text, self.around)
    }

    fn code(&mut self, said: &str, body: &str) {
        let mut language = "";
        let mut title = "";
        for part in said.split('|').map(str::trim) {
            match part.split_once('=') {
                Some(("title", name)) => title = name,
                Some(("language", name)) => language = name,
                Some(_) => {}
                None => language = part,
            }
        }
        if !language.chars().all(|sign| sign.is_ascii_alphanumeric() || "+#-_".contains(sign)) {
            language = "";
        }
        self.gap();
        if !title.is_empty() {
            self.push(&format!("**{title}**"));
            self.gap();
        }
        let body = body.strip_prefix('\n').unwrap_or(body).trim_end();
        // A fence longer than any in the code itself.
        let mut fence = "```".to_string();
        while body.contains(&fence) {
            fence.push('`');
        }
        self.push(&format!("{fence}{language}"));
        for line in body.lines() {
            self.push(line);
        }
        self.push(&fence);
        self.gap();
    }

    /// A quote or a panel opens, or the one that is open closes.
    fn turn(&mut self, mark: &str) {
        self.gap();
        let kind = if mark == "{quote}" { "quote" } else { "panel" };
        if self.boxes.last() == Some(&kind) {
            // The line that parts it from what follows stands outside of it.
            if self.lines.last().is_some_and(|line| line.trim_matches(['>', ' ']).is_empty()) {
                self.lines.pop();
            }
            self.boxes.pop();
            self.gap();
            return;
        }
        self.boxes.push(kind);
        let title = mark.split(['{', ':', '|', '}']).find_map(|part| part.trim().strip_prefix("title="));
        if let Some(title) = title {
            self.push(&format!("**{title}**"));
            self.gap();
        }
    }

    fn text(&mut self, text: &str) {
        let apart = BOXES.replace_all(text, "\n$0\n");
        let lines: Vec<&str> = apart.split('\n').map(str::trim).collect();
        let mut at = 0;
        while at < lines.len() {
            let line = lines[at];
            at += 1;
            if !ITEM.is_match(line) && self.inside.is_none() {
                self.counted.clear();
            }
            if line.is_empty() {
                self.gap();
            } else if BOXES.find(line).is_some_and(|found| found.as_str() == line) {
                self.turn(line);
            } else if let Some(heading) = HEADING.captures(line) {
                self.gap();
                let depth: usize = heading[1].parse().unwrap_or(1);
                let words = self.inline(&heading[2]);
                self.push(&format!("{} {words}", "#".repeat(depth)));
                self.gap();
            } else if let Some(quoted) = line.strip_prefix("bq. ") {
                self.gap();
                let words = self.inline(quoted);
                self.push(&format!("> {words}"));
                self.gap();
            } else if RULE.is_match(line) {
                self.gap();
                self.push("---");
                self.gap();
            } else if let Some(item) = ITEM.captures(line) {
                self.item(&item[1], &item[2]);
            } else if line.starts_with('|') {
                let mut rows = vec![line.to_string()];
                // A cell may hold several lines: its row goes on until a bar ends it.
                while at < lines.len() && !lines[at].is_empty() {
                    let open = !rows.last().unwrap().ends_with('|');
                    if lines[at].starts_with('|') && !open {
                        rows.push(lines[at].to_string());
                    } else if open {
                        let row = rows.last_mut().unwrap();
                        row.push(' ');
                        row.push_str(lines[at]);
                    } else {
                        break;
                    }
                    at += 1;
                }
                self.table(&rows);
            } else {
                let words = self.inline(line);
                let indent = " ".repeat(self.inside.unwrap_or(0));
                for piece in words.split('\n') {
                    self.push(format!("{indent}{piece}").trim_end());
                }
            }
        }
    }

    fn item(&mut self, marks: &str, words: &str) {
        // A list right under a line of text begins a block of its own.
        if self.inside.is_none() && self.counted.is_empty() {
            self.gap();
        }
        let depth = marks.len();
        self.counted.resize(depth, 0);
        self.counted[depth - 1] += 1;
        // An item stands under the text of the one it belongs to: "1. " takes three places, "- " two.
        let outer: usize = marks[..depth - 1].chars().map(|mark| if mark == '#' { 3 } else { 2 }).sum();
        let mark = match marks.ends_with('#') {
            true => format!("{}.", self.counted[depth - 1]),
            false => "-".to_string(),
        };
        let words = self.inline(words);
        let own = outer + mark.len() + 1;
        for (index, piece) in words.split('\n').enumerate() {
            match index {
                0 => self.push(&format!("{}{mark} {piece}", " ".repeat(outer))),
                _ => self.push(&format!("{}{}", " ".repeat(own), piece.trim_start())),
            }
        }
        self.inside = Some(own);
    }

    fn table(&mut self, rows: &[String]) {
        let rows: Vec<Vec<(bool, String)>> = rows.iter().map(|row| cells(row)).collect();
        let width = rows.iter().map(Vec::len).max().unwrap_or(0);
        if width == 0 {
            return;
        }
        let headed = rows[0].iter().all(|(head, _)| *head);
        let line = |cells: Vec<String>| {
            let mut cells = cells;
            cells.resize(width, String::new());
            format!("| {} |", cells.join(" | "))
        };
        let shown = |(head, cell): &(bool, String), top: bool| {
            let words = self.inline(cell.trim()).replace('\n', " ").replace('|', "\\|");
            if *head && !top && !words.is_empty() { format!("**{words}**") } else { words }
        };
        let mut made = Vec::new();
        // Markdown has no table without a head: one that has none gets an empty one.
        made.push(line(if headed { rows[0].iter().map(|cell| shown(cell, true)).collect() } else { vec![] }));
        made.push(line(vec!["---".to_string(); width]));
        for row in rows.iter().skip(usize::from(headed)) {
            made.push(line(row.iter().map(|cell| shown(cell, false)).collect()));
        }
        self.gap();
        for row in made {
            self.push(&row);
        }
        self.gap();
    }
}

/// The cells of one row of a table, each with whether it is a head. A bar inside a link, a picture or code parts nothing.
fn cells(row: &str) -> Vec<(bool, String)> {
    let mut found: Vec<(bool, String)> = Vec::new();
    let mut rest = row;
    while let Some(sign) = rest.chars().next() {
        let whole = match sign {
            '|' => {
                let head = rest.starts_with("||");
                rest = &rest[if head { 2 } else { 1 }..];
                found.push((head, String::new()));
                continue;
            }
            '\\' => rest.char_indices().nth(2).map_or(rest.len(), |(at, _)| at),
            '[' => rest.find(']').map_or(1, |at| at + 1),
            '{' if rest.starts_with("{{") => rest.find("}}").map_or(1, |at| at + 2),
            '!' => {
                let end = rest[1..].find('!').map(|at| at + 1);
                end.filter(|end| MEDIA.is_match(rest[1..*end].split('|').next().unwrap_or(""))).map_or(1, |at| at + 1)
            }
            other => other.len_utf8(),
        };
        if let Some((_, cell)) = found.last_mut() {
            cell.push_str(&rest[..whole]);
        }
        rest = &rest[whole..];
    }
    // The bar at the end of the row begins no cell.
    if found.last().is_some_and(|(_, cell)| cell.trim().is_empty()) {
        found.pop();
    }
    found
}

/// Whether a mark may open or close words beside this sign: not in the middle of a word.
fn apart(sign: Option<char>) -> bool {
    sign.is_none_or(|sign| !sign.is_alphanumeric())
}

/// The words between two of the same mark at the head of `text`, as `*so*` or `-so-`, when they are marked by them.
fn between(text: &str, mark: char) -> Option<&str> {
    let inner = &text[mark.len_utf8()..];
    let first = inner.chars().next()?;
    if first.is_whitespace() || first == mark {
        return None;
    }
    let mut before = None;
    for (at, sign) in inner.char_indices() {
        let after = inner[at + sign.len_utf8()..].chars().next();
        if sign == mark
            && at > 0
            && before.is_some_and(|sign: char| !sign.is_whitespace())
            && apart(after)
            && after != Some(mark)
        {
            return Some(&inner[..at]);
        }
        before = Some(sign);
    }
    None
}

/// One line of text: bold, code, links, pictures, people.
fn inline(text: &str, around: &Around) -> String {
    let mut out = String::new();
    let mut rest = text;
    let mut before: Option<char> = None;
    while let Some(sign) = rest.chars().next() {
        let mut taken = sign.len_utf8();
        let mut made: Option<String> = None;
        let mut take = |length: usize, words: String| {
            taken = length;
            made = Some(words);
        };
        match sign {
            '{' if rest.starts_with("{{") => {
                if let Some(mut end) = rest[2..].find("}}").map(|at| at + 2) {
                    while rest[end + 2..].starts_with('}') {
                        end += 1;
                    }
                    let code = &rest[2..end];
                    let code = code.strip_prefix("{}").unwrap_or(code);
                    let code = code.strip_suffix("{}").unwrap_or(code).trim();
                    if !code.is_empty() {
                        let tick = if code.contains('`') { "``" } else { "`" };
                        take(end + 2, format!("{tick}{code}{tick}"));
                    }
                }
            }
            '{' => {
                if let Some(unseen) = UNSEEN.find(rest) {
                    take(unseen.end(), String::new());
                } else if let Some(braced) = BRACED.captures(rest) {
                    let mark = match &braced[1] {
                        "*" => "**",
                        "_" => "*",
                        "-" => "~~",
                        _ => "",
                    };
                    take(3, mark.to_string());
                }
            }
            '\\' => match rest[1..].chars().next() {
                // Two of them, with nothing after, break the line. In `\\server` they are what is meant.
                Some('\\') if rest[2..].chars().next().is_none_or(char::is_whitespace) => {
                    take(2, "\n".to_string());
                }
                Some(next) if "{}-+^~!?".contains(next) => take(2, next.to_string()),
                Some(next) if next.is_ascii_punctuation() => take(2, format!("\\{next}")),
                _ => {}
            },
            '[' => {
                if let Some(end) = rest.find(']')
                    && let Some(link) = link(&rest[1..end], around)
                {
                    take(end + 1, link);
                }
            }
            '!' if apart(before) => {
                if let Some(end) = rest[1..].find('!').map(|at| at + 1)
                    && let Some(picture) = picture(&rest[1..end], around)
                {
                    take(end + 1, picture);
                }
            }
            '*' if apart(before) => {
                if let Some(words) = between(rest, '*') {
                    take(words.len() + 2, format!("**{}**", inline(words, around)));
                }
            }
            '-' if before.is_none_or(|sign| sign.is_whitespace() || "([|".contains(sign)) => {
                if let Some(words) = between(rest, '-') {
                    take(words.len() + 2, format!("~~{}~~", inline(words, around)));
                }
            }
            // An address is left as it is, whatever marks are in it.
            'h' if apart(before) && is_address(rest) => {
                let end = rest.find(|sign: char| sign.is_whitespace() || "|]<>\"{}".contains(sign));
                let end = end.unwrap_or(rest.len());
                take(end, rest[..end].to_string());
            }
            // Jira shows a tag as the text it is; in Markdown it would be a tag, and not be seen.
            '<' if rest[1..].starts_with(|sign: char| sign.is_ascii_alphabetic() || "/!?".contains(sign)) => {
                take(1, "\\<".to_string());
            }
            _ => {}
        }
        match made {
            Some(words) => out.push_str(&words),
            None => out.push(sign),
        }
        before = rest[..taken].chars().last();
        rest = &rest[taken..];
    }
    out
}

fn is_address(text: &str) -> bool {
    ["https://", "http://", "mailto:"].iter().any(|start| text.starts_with(start))
}

/// An address as Markdown takes one between round brackets.
fn target(url: &str) -> String {
    url.trim().replace(' ', "%20").replace('(', "%28").replace(')', "%29")
}

fn label(words: &str) -> String {
    words.trim().replace('[', "\\[").replace(']', "\\]")
}

fn file<'a>(name: &str, around: &'a Around) -> Option<&'a Attached> {
    // Of two files of one name Jira shows the one that was attached last.
    around.files.iter().rev().find(|file| file.name == name.trim())
}

/// What stands between square brackets, when it is a link, a file or a person. `None` for brackets that are only brackets.
fn link(said: &str, around: &Around) -> Option<String> {
    if let Some(who) = said.strip_prefix('~') {
        let id = who.strip_prefix("accountid:").unwrap_or(who);
        return Some(match around.people.get(id) {
            Some(name) => format!("@{name}"),
            // An account's id says nothing to a reader; the name of a user on one's own server does.
            None if id != who => "@someone".to_string(),
            None => format!("@{who}"),
        });
    }
    let mut parts: Vec<&str> = said.split('|').map(str::trim).collect();
    if parts.len() > 2 && parts.last().is_some_and(|last| !is_address(last)) {
        // `[text|address|smart-link]`: how Jira itself draws it.
        parts.truncate(2);
    }
    let (words, to) = match parts.as_slice() {
        [only] => (*only, *only),
        [words, to] => (*words, *to),
        _ => return None,
    };
    if let Some(name) = to.strip_prefix('^') {
        let words = label(words.strip_prefix('^').unwrap_or(words));
        return Some(match file(name, around) {
            Some(file) => format!("[{words}]({})", target(&file.url)),
            None => words,
        });
    }
    if is_address(to) {
        let plain = to.strip_prefix("mailto:").unwrap_or(to);
        return Some(match words == to || words == plain || words.is_empty() {
            true => plain.to_string(),
            false => format!("[{}]({})", label(words), target(to)),
        });
    }
    // A place in the same text: there is nowhere to go to from here.
    (to.starts_with('#') && words != to).then(|| words.to_string())
}

/// What stands between two exclamation marks, when it is a picture or another file. `None` for words that are called out.
fn picture(said: &str, around: &Around) -> Option<String> {
    let name = said.split('|').next().unwrap_or_default();
    if name.is_empty() || name.starts_with(char::is_whitespace) {
        return None;
    }
    if let Some(file) = file(name, around) {
        let mark = if file.picture { "!" } else { "" };
        return Some(format!("{mark}[{}]({})", label(name), target(&file.url)));
    }
    if is_address(name) && !name.contains(char::is_whitespace) {
        return Some(format!("![{}]({})", label(name), target(name)));
    }
    MEDIA.is_match(name).then(|| format!("({name})"))
}

/// Whether a text of Markdown made here shows a file or leads to it.
pub fn speaks_of(markdown: &str, file: &Attached) -> bool {
    markdown.contains(&format!("({})", target(&file.url)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn around() -> Around {
        Around {
            files: vec![
                Attached { name: "shot 1.png".into(), url: "https://x.atlassian.net/a/1".into(), picture: true },
                Attached { name: "log.txt".into(), url: "https://x.atlassian.net/a/2".into(), picture: false },
            ],
            people: HashMap::from([("5b10".to_string(), "Mia Krystof".to_string())]),
        }
    }

    fn read(text: &str) -> String {
        markdown(text, &around())
    }

    #[test]
    fn words_are_marked_the_way_markdown_marks_them() {
        assert_eq!(read("A *bold* and _slanted_ word"), "A **bold** and _slanted_ word");
        assert_eq!(read("*Steps:* open it"), "**Steps:** open it");
        assert_eq!(read("Call {{limit(5)}} or {{{}a{}}}"), "Call `limit(5)` or `a`");
        assert_eq!(read("un{*}bold{*}ed and -gone- now"), "un**bold**ed and ~~gone~~ now");
        assert_eq!(read("{color:#ff0000}red{color} text"), "red text");
        // What only looks like a mark stays as it is.
        assert_eq!(read("2 * 3 * 4, 2026-12-24, a - b - c, --flag -v"), "2 * 3 * 4, 2026-12-24, a - b - c, --flag -v");
        assert_eq!(read("Stop! Now! [WIP] [x]"), "Stop! Now! [WIP] [x]");
        assert_eq!(read(r"\\server\share and \{not a macro\}"), r"\\server\share and {not a macro}");
        assert_eq!(read("The <Button> is gone, 3 < 4"), "The \\<Button> is gone, 3 < 4");
        assert_eq!(read(r"one\\ two"), "one\n two");
    }

    #[test]
    fn links_files_and_people_are_said_whole() {
        assert_eq!(read("[the page|https://a.example/b(1)]"), "[the page](https://a.example/b%281%29)");
        assert_eq!(read("[https://a.example/x_y_z]"), "https://a.example/x_y_z");
        assert_eq!(read("[https://a.example|https://a.example|smart-link]"), "https://a.example");
        assert_eq!(read("See https://a.example/-a-/*b* there"), "See https://a.example/-a-/*b* there");
        assert_eq!(read("[a@b.example|mailto:a@b.example]"), "a@b.example");
        assert_eq!(read("[^log.txt] [below|#end]"), "[log.txt](https://x.atlassian.net/a/2) below");
        assert_eq!(read("[~accountid:5b10], [~accountid:77], [~ann]"), "@Mia Krystof, @someone, @ann");
        assert_eq!(read("!shot 1.png|width=400,height=300!"), "![shot 1.png](https://x.atlassian.net/a/1)");
        assert_eq!(read("!log.txt! !gone.png|thumbnail!"), "[log.txt](https://x.atlassian.net/a/2) (gone.png)");
        assert!(speaks_of(&read("!shot 1.png!"), &around().files[0]));
        assert!(!speaks_of(&read("!shot 1.png!"), &around().files[1]));
    }

    #[test]
    fn code_is_kept_word_for_word() {
        assert_eq!(
            read("Before\n{code:title=Limit.java|language=java}\nint *a* = 1;\n\n  // [x|y]\n{code}\nAfter"),
            "Before\n\n**Limit.java**\n\n```java\nint *a* = 1;\n\n  // [x|y]\n```\n\nAfter"
        );
        assert_eq!(read("{noformat}a ``` b{noformat}"), "````\na ``` b\n````");
        assert_eq!(read("{code:sql}select 1{code}"), "```sql\nselect 1\n```");
        // One that is never closed is text.
        assert_eq!(read("{code}\nleft *open*"), "{code}\nleft **open**");
    }

    #[test]
    fn headings_lists_and_quotes_keep_their_shape() {
        assert_eq!(read("h2. What *is*\nText\n----\nMore"), "## What **is**\n\nText\n\n---\n\nMore");
        assert_eq!(
            read("Do this:\n# open\n#* one\n#* two\nstill two\n# close\n\nThen\n* a\n** b\n- c"),
            "Do this:\n\n1. open\n   - one\n   - two\n     still two\n2. close\n\nThen\n\n- a\n  - b\n- c"
        );
        assert_eq!(read("bq. said once\nafter"), "> said once\n\nafter");
        assert_eq!(read("{quote}first\n\nsecond{quote}\nafter"), "> first\n>\n> second\n\nafter");
        assert_eq!(
            read("{panel:title=Note|bgColor=#fff}\n{code}x{code}\n{panel}\nafter"),
            "> **Note**\n>\n> ```\n> x\n> ```\n\nafter"
        );
    }

    #[test]
    fn a_table_is_a_table_with_a_head_or_without() {
        assert_eq!(
            read("||Name||Value||\n|a|[b|https://x.example]|\n|c|line\nmore|\nafter"),
            "| Name | Value |\n| --- | --- |\n| a | [b](https://x.example) |\n| c | line more |\n\nafter"
        );
        assert_eq!(read("|a|b|\n||c|d|"), "|  |  |\n| --- | --- |\n| a | b |\n| **c** | d |");
        assert_eq!(
            read("|!shot 1.png|width=9!|{{x|y}}|"),
            "|  |  |\n| --- | --- |\n| ![shot 1.png](https://x.atlassian.net/a/1) | `x\\|y` |"
        );
    }

    #[test]
    fn nothing_breaks_on_text_that_is_not_markup() {
        for odd in [
            "",
            "|",
            "||",
            "{",
            "{{",
            "{{}}",
            "!",
            "!!",
            "*",
            "**",
            "[",
            "[]",
            "[|]",
            "\\",
            "-",
            "h1.",
            "é*é*é",
            "🙂!🙂!",
        ] {
            let _ = read(odd);
        }
        assert_eq!(read("Привет, *мир*!"), "Привет, **мир**!");
    }
}
