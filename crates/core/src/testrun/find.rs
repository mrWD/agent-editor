//! The tests a file holds, read from its text.
//!
//! No tool is asked: the rules of each language's usual runner are followed, by what the text
//! says. That is quick enough to do on every keystroke, and it works for a file that does not
//! run yet. What it cannot know is what only running tells: tests made in a loop, names put
//! together from values, a class of tests that is taken in from another file.
//!
//! - Python, as pytest collects it: `def test…` and `async def test…` of a module, the methods
//!   `test…` of a class `Test…`, and those of a class that is a `TestCase` of `unittest`.
//! - JavaScript and TypeScript, as vitest and jest name them: `describe`, `it` and `test` with a
//!   name written as a text, with their `.only`, `.skip`, `.each` and the like.
//! - Rust: a `fn` under `#[test]` or an attribute that ends in `test`, such as `#[tokio::test]`,
//!   with the `mod`s of the file it is in.
//! - Go: `func TestXxx(t *testing.T)`.

use serde::Serialize;

/// One test of a file, or a group of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// The whole name: the groups it is in and its own, joined the way its runner joins them.
    pub name: String,
    /// Its own name.
    pub title: String,
    /// The line it starts on, counted from 1.
    pub line: usize,
    /// Its last line.
    pub end_line: usize,
    /// A group of tests: a class, a `describe`, a `mod`.
    pub group: bool,
    /// How many groups it is in.
    pub depth: usize,
}

/// The languages whose tests are found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Language {
    Python,
    Js,
    Rust,
    Go,
}

impl Language {
    /// The language of a file, by its name.
    pub fn of(path: &str) -> Option<Self> {
        let name = path.rsplit('/').next().unwrap_or(path);
        let extension = name.rsplit_once('.').map(|(_, extension)| extension)?;
        match extension {
            "py" => Some(Self::Python),
            "js" | "jsx" | "ts" | "tsx" | "mjs" | "cjs" | "mts" | "cts" => Some(Self::Js),
            "rs" => Some(Self::Rust),
            "go" => Some(Self::Go),
            _ => None,
        }
    }

    /// What stands between a group's name and the name of a test in it.
    pub fn separator(self) -> &'static str {
        match self {
            Self::Python | Self::Rust => "::",
            Self::Js => " > ",
            Self::Go => "/",
        }
    }
}

/// Whether a file is one that holds tests, by the name its runner looks for. A file of Rust
/// holds its tests beside the code, so any of them may.
pub fn named_as_tests(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path);
    match Language::of(path) {
        Some(Language::Python) => {
            let stem = name.strip_suffix(".py").unwrap_or(name);
            stem.starts_with("test_") || stem.ends_with("_test")
        }
        Some(Language::Js) => {
            let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
            stem.ends_with(".test") || stem.ends_with(".spec") || path.split('/').any(|part| part == "__tests__")
        }
        Some(Language::Rust) => true,
        Some(Language::Go) => name.ends_with("_test.go"),
        None => false,
    }
}

/// The tests of a file, in the order they are written. Empty for a file that is not one of tests.
pub fn tests_in(path: &str, text: &str) -> Vec<Found> {
    if !named_as_tests(path) {
        return Vec::new();
    }
    let mut found = match Language::of(path) {
        Some(Language::Python) => python(text),
        Some(Language::Js) => javascript(text),
        Some(Language::Rust) => rust(text),
        Some(Language::Go) => go(text),
        None => Vec::new(),
    };
    // A group with no test in it is nothing to run.
    let separator = Language::of(path).map_or("::", Language::separator);
    let tests: Vec<String> = found.iter().filter(|one| !one.group).map(|one| one.name.clone()).collect();
    found.retain(|one| {
        !one.group
            || tests.iter().any(|test| test.strip_prefix(&one.name).is_some_and(|rest| rest.starts_with(separator)))
    });
    found
}

// ----- Python -----

/// How far in a line stands. A tab goes to the next stop of eight, as Python reads it.
fn indent_of(line: &str) -> usize {
    let mut width = 0;
    for sign in line.chars() {
        match sign {
            ' ' => width += 1,
            '\t' => width = (width / 8 + 1) * 8,
            _ => break,
        }
    }
    width
}

/// How many more brackets a line of Python opens than it closes, outside its texts and comment.
fn brackets_opened(line: &str) -> i32 {
    let mut depth = 0;
    let mut quote: Option<char> = None;
    let mut chars = line.chars();
    while let Some(sign) = chars.next() {
        match (quote, sign) {
            (Some(_), '\\') => {
                chars.next();
            }
            (Some(open), sign) if sign == open => quote = None,
            (Some(_), _) => {}
            (None, '#') => break,
            (None, '"' | '\'') => quote = Some(sign),
            (None, '(' | '[' | '{') => depth += 1,
            (None, ')' | ']' | '}') => depth -= 1,
            _ => {}
        }
    }
    depth
}

fn python(text: &str) -> Vec<Found> {
    /// A `class` or a `def` that is open: how far in it stands, and what it is.
    struct Scope {
        indent: usize,
        /// The name of a class whose tests pytest collects.
        collecting: Option<String>,
        found: Option<usize>,
    }
    let mut found: Vec<Found> = Vec::new();
    let mut scopes: Vec<Scope> = Vec::new();
    // A text over several lines that is open, by the quotes that close it.
    let mut in_text: Option<&str> = None;
    // Brackets left open by the lines before: what follows is the same statement.
    let mut open_brackets = 0;
    let mut last_code = 0;

    for (index, raw) in text.lines().enumerate() {
        let number = index + 1;
        if let Some(quotes) = in_text {
            if raw.matches(quotes).count() % 2 == 1 {
                in_text = None;
            }
            last_code = number;
            continue;
        }
        let line = raw.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let continues = open_brackets > 0;
        open_brackets = (open_brackets + brackets_opened(line)).max(0);
        in_text = ["\"\"\"", "'''"].into_iter().find(|quotes| line.matches(quotes).count() % 2 == 1);
        if continues {
            last_code = number;
            continue;
        }

        let indent = indent_of(raw);
        while scopes.last().is_some_and(|top| indent <= top.indent) {
            let closed = scopes.pop().expect("there is one");
            if let Some(at) = closed.found {
                found[at].end_line = last_code;
            }
        }
        last_code = number;

        // Tests are collected from a module and from a class of tests, not from inside a function.
        let outer_collects = scopes.last().is_none_or(|top| top.collecting.is_some());
        let groups: Vec<&str> = scopes.iter().filter_map(|scope| scope.collecting.as_deref()).collect();
        let named = |title: &str| {
            let mut parts = groups.clone();
            parts.push(title);
            parts.join("::")
        };
        if let Some(rest) = line.strip_prefix("class ") {
            let name: String = rest.chars().take_while(|sign| sign.is_alphanumeric() || *sign == '_').collect();
            let bases = rest[name.len()..].trim_start();
            let test_case =
                bases.starts_with('(') && bases.split(')').next().is_some_and(|inside| inside.contains("TestCase"));
            let collects = outer_collects && !name.is_empty() && (name.starts_with("Test") || test_case);
            let at = collects.then(|| {
                found.push(Found {
                    name: named(&name),
                    title: name.clone(),
                    line: number,
                    end_line: number,
                    group: true,
                    depth: groups.len(),
                });
                found.len() - 1
            });
            scopes.push(Scope { indent, collecting: collects.then_some(name), found: at });
        } else if let Some(rest) = line.strip_prefix("async def ").or_else(|| line.strip_prefix("def ")) {
            let name: String = rest.chars().take_while(|sign| sign.is_alphanumeric() || *sign == '_').collect();
            let at = (outer_collects && name.starts_with("test")).then(|| {
                found.push(Found {
                    name: named(&name),
                    title: name.clone(),
                    line: number,
                    end_line: number,
                    group: false,
                    depth: groups.len(),
                });
                found.len() - 1
            });
            scopes.push(Scope { indent, collecting: None, found: at });
        }
    }
    for scope in scopes {
        if let Some(at) = scope.found {
            found[at].end_line = last_code;
        }
    }
    found
}

// ----- JavaScript and TypeScript -----

/// The words a test or a group of tests is made with.
const JS_TESTS: [&str; 5] = ["it", "test", "xit", "fit", "xtest"];
const JS_GROUPS: [&str; 4] = ["describe", "xdescribe", "fdescribe", "suite"];
/// What may stand between such a word and the bracket of its call, and takes brackets of its own.
const JS_WITH_BRACKETS: [&str; 4] = ["each", "for", "skipIf", "runIf"];

fn is_word(sign: char) -> bool {
    sign.is_alphanumeric() || sign == '_' || sign == '$'
}

/// A reader of JavaScript that knows where it is: which sign, and which line.
struct Js<'a> {
    chars: &'a [char],
    at: usize,
    line: usize,
}

impl Js<'_> {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.chars.get(self.at + ahead).copied()
    }

    /// Goes one sign on, counting the lines.
    fn step(&mut self) -> Option<char> {
        let sign = self.peek(0)?;
        self.at += 1;
        if sign == '\n' {
            self.line += 1;
        }
        Some(sign)
    }

    fn skip_space(&mut self) {
        loop {
            match (self.peek(0), self.peek(1)) {
                (Some(sign), _) if sign.is_whitespace() => {
                    self.step();
                }
                (Some('/'), Some('/')) => self.skip_line(),
                (Some('/'), Some('*')) => self.skip_comment(),
                _ => return,
            }
        }
    }

    fn skip_line(&mut self) {
        while self.peek(0).is_some_and(|sign| sign != '\n') {
            self.step();
        }
    }

    fn skip_comment(&mut self) {
        self.at += 2;
        while self.peek(0).is_some() && !(self.peek(0) == Some('*') && self.peek(1) == Some('/')) {
            self.step();
        }
        self.at = (self.at + 2).min(self.chars.len());
    }

    /// Reads a text in quotes, which starts here, and gives what it says.
    fn text(&mut self) -> String {
        let Some(quote) = self.step() else { return String::new() };
        let mut said = String::new();
        while let Some(sign) = self.step() {
            match sign {
                '\\' => match self.step() {
                    Some('n') => said.push('\n'),
                    Some('t') => said.push('\t'),
                    Some(other) => said.push(other),
                    None => {}
                },
                // A value put into a text in backticks: kept as it is written, brackets and all.
                '$' if quote == '`' && self.peek(0) == Some('{') => {
                    said.push('$');
                    let mut depth = 0;
                    while let Some(inner) = self.step() {
                        said.push(inner);
                        match inner {
                            '{' => depth += 1,
                            '}' => {
                                depth -= 1;
                                if depth == 0 {
                                    break;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                sign if sign == quote => break,
                '\n' if quote != '`' => break,
                other => said.push(other),
            }
        }
        said
    }

    /// Goes past a pattern written between slashes, when one starts here and ends on this line.
    fn skip_pattern(&mut self) -> bool {
        let mut ahead = 1;
        let mut in_class = false;
        loop {
            match self.peek(ahead) {
                None | Some('\n') => return false,
                Some('\\') => ahead += 1,
                Some('[') => in_class = true,
                Some(']') => in_class = false,
                Some('/') if !in_class => break,
                _ => {}
            }
            ahead += 1;
        }
        self.at += ahead + 1;
        true
    }

    /// Goes past brackets that open here, to after the one that closes them.
    fn skip_brackets(&mut self) {
        let mut depth = 0;
        loop {
            self.skip_space();
            match self.peek(0) {
                None => return,
                Some('\'' | '"' | '`') => {
                    self.text();
                }
                Some('(' | '[' | '{') => {
                    depth += 1;
                    self.step();
                }
                Some(')' | ']' | '}') => {
                    depth -= 1;
                    self.step();
                    if depth <= 0 {
                        return;
                    }
                }
                Some(_) => {
                    self.step();
                }
            }
        }
    }

    fn word(&mut self) -> String {
        let mut word = String::new();
        while let Some(sign) = self.peek(0).filter(|sign| is_word(*sign)) {
            word.push(sign);
            self.at += 1;
        }
        word
    }
}

fn javascript(text: &str) -> Vec<Found> {
    let chars: Vec<char> = text.chars().collect();
    let mut js = Js { chars: &chars, at: 0, line: 1 };
    let mut found: Vec<Found> = Vec::new();
    // Every bracket that is open; the one of a call of `describe` or `it` knows what it found.
    let mut open: Vec<Option<usize>> = Vec::new();
    // The last sign that was not space: it tells a pattern between slashes from a division.
    let mut before = '\n';

    while let Some(sign) = js.peek(0) {
        match sign {
            sign if sign.is_whitespace() => {
                js.step();
                continue;
            }
            '/' if js.peek(1) == Some('/') => {
                js.skip_line();
                continue;
            }
            '/' if js.peek(1) == Some('*') => {
                js.skip_comment();
                continue;
            }
            '/' if "(,=:[!&|?{};+-*%<>~^\n".contains(before) && js.skip_pattern() => {}
            '\'' | '"' | '`' => {
                js.text();
            }
            '(' | '[' | '{' => {
                open.push(None);
                js.step();
            }
            ')' | ']' | '}' => {
                if let Some(Some(at)) = open.pop() {
                    found[at].end_line = js.line;
                }
                js.step();
            }
            sign if is_word(sign) => {
                let line = js.line;
                let word = js.word();
                let group = JS_GROUPS.contains(&word.as_str());
                if before != '.' && (group || JS_TESTS.contains(&word.as_str())) {
                    // Looked at ahead, and taken only when it is a call with a name written as a text.
                    let mut ahead = Js { chars: &chars, at: js.at, line: js.line };
                    if let Some(title) = js_call_name(&mut ahead) {
                        let groups: Vec<&str> = open
                            .iter()
                            .flatten()
                            .filter(|at| found[**at].group)
                            .map(|at| found[*at].title.as_str())
                            .collect();
                        let mut parts = groups.clone();
                        parts.push(&title);
                        found.push(Found {
                            name: parts.join(" > "),
                            title: title.clone(),
                            line,
                            end_line: ahead.line,
                            group,
                            depth: groups.len(),
                        });
                        // The bracket of the call stays open until what is called with ends.
                        open.push(Some(found.len() - 1));
                        js = ahead;
                    }
                }
                before = 'a';
                continue;
            }
            _ => {
                js.step();
            }
        }
        before = sign;
    }
    found
}

/// After `describe`, `it` or `test`: goes to the name the call is given, and gives it. The reader
/// is left right after the name, inside the brackets of the call.
fn js_call_name(js: &mut Js) -> Option<String> {
    let mut last = String::new();
    loop {
        js.skip_space();
        match js.peek(0)? {
            '.' => {
                js.step();
                last = js.word();
            }
            // `.each([...])` and `.each` with a table in backticks come before the call itself.
            '(' if JS_WITH_BRACKETS.contains(&last.as_str()) => {
                js.skip_brackets();
                last.clear();
            }
            '`' if last == "each" => {
                js.text();
                last.clear();
            }
            '(' => break,
            _ => return None,
        }
    }
    js.step();
    js.skip_space();
    match js.peek(0)? {
        '\'' | '"' | '`' => Some(js.text()).filter(|name| !name.is_empty()),
        _ => None,
    }
}

// ----- Rust -----

/// Whether an attribute, as written between `#[` and `]`, makes the `fn` under it a test.
fn rust_test_attribute(attribute: &str) -> bool {
    let path: String = attribute.split('(').next().unwrap_or_default().split_whitespace().collect();
    matches!(path.rsplit("::").next(), Some("test" | "rstest"))
}

fn rust(text: &str) -> Vec<Found> {
    /// What a `{` that is open belongs to.
    enum Opened {
        Mod(String, Option<usize>),
        Test(usize),
        Other,
    }
    let chars: Vec<char> = text.chars().collect();
    let mut found: Vec<Found> = Vec::new();
    let mut open: Vec<Opened> = Vec::new();
    let (mut at, mut line) = (0, 1);
    // An attribute of tests was read, and the `fn` it is for is yet to come.
    let mut awaited = false;
    // What the next `{` opens: a `mod`, or the test that was just found.
    let mut next: Option<Opened> = None;
    let word_at = |at: usize| -> String { chars[at..].iter().take_while(|sign| is_word(**sign)).collect() };

    while at < chars.len() {
        let sign = chars[at];
        let following = chars.get(at + 1).copied();
        match sign {
            '\n' => line += 1,
            '/' if following == Some('/') => {
                while at + 1 < chars.len() && chars[at + 1] != '\n' {
                    at += 1;
                }
            }
            '/' if following == Some('*') => {
                // Comments of this kind may hold others.
                let mut depth = 0;
                while at < chars.len() {
                    match (chars[at], chars.get(at + 1)) {
                        ('/', Some('*')) => {
                            depth += 1;
                            at += 1;
                        }
                        ('*', Some('/')) => {
                            depth -= 1;
                            at += 1;
                            if depth == 0 {
                                break;
                            }
                        }
                        ('\n', _) => line += 1,
                        _ => {}
                    }
                    at += 1;
                }
            }
            '"' => {
                // A raw text ends at its quote with as many `#` as it began with.
                let mut hashes = 0;
                while at > hashes && chars[at - 1 - hashes] == '#' {
                    hashes += 1;
                }
                let raw = at > hashes && chars[at - 1 - hashes] == 'r';
                at += 1;
                while at < chars.len() {
                    match chars[at] {
                        '\\' if !raw => at += 1,
                        '\n' => line += 1,
                        '"' if !raw
                            || chars[at + 1..].iter().take(hashes).filter(|sign| **sign == '#').count() == hashes =>
                        {
                            break;
                        }
                        _ => {}
                    }
                    at += 1;
                }
            }
            // A sign in quotes, as against the name of a lifetime.
            '\'' if following == Some('\\') => {
                at += 2;
                while at < chars.len() && chars[at] != '\'' {
                    at += 1;
                }
            }
            '\'' if chars.get(at + 2) == Some(&'\'') => at += 2,
            '#' if following == Some('[') => {
                let start = at + 2;
                let mut depth = 1;
                at = start;
                while at < chars.len() && depth > 0 {
                    match chars[at] {
                        '[' => depth += 1,
                        ']' => depth -= 1,
                        '\n' => line += 1,
                        _ => {}
                    }
                    at += 1;
                }
                let attribute: String = chars[start..at.saturating_sub(1)].iter().collect();
                awaited |= rust_test_attribute(&attribute);
                continue;
            }
            '{' => open.push(next.take().unwrap_or(Opened::Other)),
            '}' => {
                awaited = false;
                match open.pop() {
                    Some(Opened::Test(index)) | Some(Opened::Mod(_, Some(index))) => found[index].end_line = line,
                    _ => {}
                }
            }
            // `mod name;` is in a file of its own, and an item that ends here opens nothing.
            ';' => {
                awaited = false;
                next = None;
            }
            sign if is_word(sign) && (at == 0 || !is_word(chars[at - 1])) => {
                let word = word_at(at);
                at += word.len();
                if word == "mod" || word == "fn" {
                    let mut name_at = at;
                    while chars.get(name_at).is_some_and(|sign| sign.is_whitespace()) {
                        name_at += 1;
                    }
                    let name = word_at(name_at);
                    let mods: Vec<&str> = open
                        .iter()
                        .filter_map(|opened| match opened {
                            Opened::Mod(name, _) => Some(name.as_str()),
                            _ => None,
                        })
                        .collect();
                    let mut parts = mods.clone();
                    parts.push(&name);
                    let one = Found {
                        name: parts.join("::"),
                        title: name.clone(),
                        line,
                        end_line: line,
                        group: word == "mod",
                        depth: mods.len(),
                    };
                    if word == "mod" && !name.is_empty() {
                        found.push(one);
                        next = Some(Opened::Mod(name, Some(found.len() - 1)));
                    } else if word == "fn" && awaited && !name.is_empty() {
                        found.push(one);
                        next = Some(Opened::Test(found.len() - 1));
                        awaited = false;
                    }
                }
                continue;
            }
            _ => {}
        }
        at += 1;
    }
    found
}

// ----- Go -----

fn go(text: &str) -> Vec<Found> {
    let mut found: Vec<Found> = Vec::new();
    for (index, line) in text.lines().enumerate() {
        // A function ends at the bracket that stands at the start of a line, as `gofmt` writes it.
        if line.starts_with('}')
            && let Some(last) = found.last_mut().filter(|last| last.end_line == last.line)
        {
            last.end_line = index + 1;
        }
        let Some(rest) = line.strip_prefix("func Test") else { continue };
        let Some((tail, arguments)) = rest.split_once('(') else { continue };
        // `TestMain` sets the others up, and `Testify` is no test: the name goes on with a capital, or not at all.
        let goes_on = tail.chars().next().is_none_or(|sign| !sign.is_lowercase());
        let all_word = tail.chars().all(is_word);
        if !goes_on || !all_word || tail == "Main" || !arguments.contains("testing.T") {
            continue;
        }
        let name = format!("Test{tail}");
        found.push(Found { title: name.clone(), name, line: index + 1, end_line: index + 1, group: false, depth: 0 });
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn brief(found: &[Found]) -> Vec<String> {
        found
            .iter()
            .map(|one| format!("{}{} {}-{}", if one.group { "group " } else { "" }, one.name, one.line, one.end_line))
            .collect()
    }

    #[test]
    fn which_files_hold_tests_is_told_by_their_names() {
        for path in [
            "tests/test_demo.py",
            "app/users_test.py",
            "src/sum.test.ts",
            "src/App.spec.tsx",
            "src/__tests__/sum.js",
            "pkg/sum_test.go",
            "src/lib.rs",
        ] {
            assert!(named_as_tests(path), "{path}");
        }
        for path in ["app/main.py", "tests/conftest.py", "src/sum.ts", "pkg/sum.go", "README.md", "testing.py"] {
            assert!(!named_as_tests(path), "{path}");
        }
        assert!(tests_in("app/main.py", "def test_here():\n    pass\n").is_empty());
    }

    #[test]
    fn the_tests_of_python_are_found_as_pytest_collects_them() {
        let text = include_str!("../../tests/fixtures/testrun/test_demo.py");
        assert_eq!(
            brief(&tests_in("tests/test_demo.py", text)),
            [
                "test_demo 8-9",
                "test_fails 12-14",
                "test_async_skipped 17-18",
                "test_each 22-23",
                "test_raises_deep 26-27",
                "test_skipped 31-32",
                "group TestGroup 35-44",
                "TestGroup::test_in_class 36-37",
                "TestGroup::test_in_class_fails 39-40",
                "group TestGroup::TestInner 42-44",
                "TestGroup::TestInner::test_nested 43-44",
                "group Old 47-49",
                "Old::test_old 48-49",
                "test_setup_error 57-58",
            ]
        );
    }

    #[test]
    fn what_only_looks_like_a_test_of_python_is_left_out() {
        let text = "\
\"\"\"
def test_in_a_text():
    pass
\"\"\"
import pytest


def helper():
    def test_inside_a_function():
        pass


class Helper:
    def test_of_no_test_class(self):
        pass


class TestEmpty:
    value = 1


def test_long(
    first,
    second,
):
    assert first == [
        second,
    ]
# test_in_a_comment
def tested():
    pass
";
        assert_eq!(brief(&tests_in("test_x.py", text)), ["test_long 22-28", "tested 30-31"]);
    }

    #[test]
    fn the_tests_of_javascript_are_found_with_the_groups_they_are_in() {
        let text = include_str!("../../tests/fixtures/testrun/sum.test.ts");
        assert_eq!(
            brief(&tests_in("src/sum.test.ts", text)),
            [
                "adds 4-6",
                "adds wrong 8-10",
                "group sum 12-31",
                "sum > is commutative 13-15",
                "group sum > edge cases (odd) 17-23",
                "sum > edge cases (odd) > throws deep 18-20",
                "sum > edge cases (odd) > is skipped 21-21",
                "sum > edge cases (odd) > is to do 22-22",
                "sum > adds %i and %i 25-30",
            ]
        );
    }

    #[test]
    fn what_only_looks_like_a_test_of_javascript_is_left_out() {
        let text = "\
// it('in a comment', () => {});
/* test('in another', () => {}); */
const words = 'it(\"in a text\")';
const pattern = /it\\('in a pattern'\\)/;
const half = total / 2; it('after a division', () => {});
wrapper.it('of something else', () => {});
describe(Thing.name, () => {
  it(`has a ${kind} name`, () => {});
  it.each`
    a | b
    ${1} | ${2}
  `('adds $a to $b', () => {});
  test.skipIf(process.env.CI)(\"is \\\"quoted\\\"\", () => {});
});
it(named, () => {});
";
        assert_eq!(
            brief(&tests_in("a.test.js", text)),
            ["after a division 5-5", "has a ${kind} name 8-8", "adds $a to $b 9-12", "is \"quoted\" 13-13"]
        );
    }

    #[test]
    fn the_tests_of_rust_are_found_with_their_modules() {
        let text = "\
pub fn add(a: i32, b: i32) -> i32 { a + b }

fn not_a_test() {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn adds() {
        assert_eq!(add(1, 2), 3, \"{} }}\", '}');
    }

    #[tokio::test(flavor = \"multi_thread\")]
    #[ignore]
    async fn waits<'a>() {
        let _text = r#\"a } \" b\"#;
    }

    mod deeper {
        #[test]
        fn is_deep() {}
    }

    mod helpers {
        pub fn help() {}
    }
}

mod elsewhere;
";
        assert_eq!(
            brief(&tests_in("src/lib.rs", text)),
            [
                "group tests 6-28",
                "tests::adds 10-12",
                "tests::waits 16-18",
                "group tests::deeper 20-23",
                "tests::deeper::is_deep 22-22",
            ]
        );
    }

    #[test]
    fn the_tests_of_go_are_found() {
        let text = "\
package sum

import \"testing\"

func TestAdds(t *testing.T) {
	if Add(1, 2) != 3 {
		t.Fatal(\"off\")
	}
}

func TestMain(m *testing.M) {}
func Testify(t *testing.T) {}
func helper(t *testing.T) {}
func Test_under(t *testing.T) {
}
";
        assert_eq!(brief(&tests_in("sum_test.go", text)), ["TestAdds 5-9", "Test_under 14-15"]);
        assert!(tests_in("sum.go", text).is_empty());
    }
}
