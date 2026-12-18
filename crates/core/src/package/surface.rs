//! What a source file hands out to the code that uses it, and what differs
//! between two states of it.
//!
//! "Hands out" is read from the file by the rules of its language: `export`
//! in JavaScript and TypeScript, `pub` in Rust, a name without a leading
//! underscore (or one listed in `__all__`) in Python, a capital first letter
//! in Go. Each such definition is kept with its signature: the head of a
//! function up to its body, a constant up to its value, the head of a class,
//! and the whole text of a type, an interface, a struct, an enum or a trait,
//! whose inside is what its users lean on.
//!
//! It is read by eye, with the scanners of the Map, not by a compiler: what a
//! package hands on to its own users through other files is not followed, and
//! neither are types.

use serde::Serialize;
use std::collections::BTreeMap;

/// How much of a signature is shown. All of it is compared.
const SHOWN: usize = 320;
/// How far a function's head is read for its end.
const HEAD: usize = 1200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Lang {
    Js,
    Rust,
    Python,
    Go,
}

fn lang_of(path: &str) -> Option<Lang> {
    let ending = path.rsplit('/').next()?.rsplit_once('.')?.1;
    Some(match ending {
        "ts" | "tsx" | "mts" | "cts" | "js" | "jsx" | "mjs" | "cjs" => Lang::Js,
        "rs" => Lang::Rust,
        "py" | "pyi" => Lang::Python,
        "go" => Lang::Go,
        _ => return None,
    })
}

/// Whether a file is a test, a benchmark or an example: what it defines is handed out to nobody.
pub fn is_aside(path: &str) -> bool {
    let lower = path.to_lowercase();
    let name = lower.rsplit('/').next().unwrap_or(&lower);
    let folders = ["tests", "test", "__tests__", "e2e", "benches", "examples", "testdata", "fixtures"];
    lower.split('/').rev().skip(1).any(|part| folders.contains(&part))
        || name.contains(".test.")
        || name.contains(".spec.")
        || name.ends_with("_test.go")
        || name.ends_with("_test.py")
        || name.starts_with("test_")
        || name == "conftest.py"
}

/// One thing a file hands out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub name: String,
    /// "function", "const", "class", "type" and the like; "re-export" for what is handed on from another file.
    pub kind: &'static str,
    /// What its users lean on, on one line.
    pub signature: String,
    /// The line it is written on, from 1.
    pub line: u32,
}

fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The head of a function: from the start of its line to where its body begins.
fn function_head(lang: Lang, name: &str, from: &str) -> String {
    let from: String = from.chars().take(HEAD).collect();
    // The brackets of its parameters are the first ones after its name; in Go a receiver stands before it.
    let short = name.rsplit(['.', ':']).next().unwrap_or(name);
    let at = from.find(short).map_or(0, |at| at + short.len());
    let Some(open) = from[at..].find('(').map(|open| at + open) else {
        return one_line(from.lines().next().unwrap_or_default());
    };
    let mut depth = 0i32;
    let mut close = from.len();
    for (index, letter) in from[open..].char_indices() {
        match letter {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            _ => {}
        }
        if depth <= 0 {
            close = open + index + 1;
            break;
        }
    }
    // After the brackets comes what it gives back, up to the body.
    let rest = &from[close..];
    let mut end = rest.len();
    let (mut depth, mut braces) = (0i32, 0i32);
    let mut before = ')';
    let letters: Vec<(usize, char)> = rest.char_indices().collect();
    for (at, (index, letter)) in letters.iter().enumerate() {
        let next = letters.get(at + 1).map(|(_, next)| *next);
        let outside = depth <= 0 && braces <= 0;
        match letter {
            '(' | '[' => depth += 1,
            ')' | ']' => depth -= 1,
            // In TypeScript a brace after a colon, a bar or a comma opens a type, not the body.
            '{' if lang == Lang::Js && (braces > 0 || matches!(before, ':' | '|' | '&' | ',' | '<')) => braces += 1,
            '}' if braces > 0 => braces -= 1,
            // The body: a brace, the arrow of an arrow function, the end of a declaration.
            '{' | ';' if outside => {
                end = *index;
                break;
            }
            '=' if outside && next == Some('>') => {
                end = *index;
                break;
            }
            // In Python the colon that ends the head is the last thing on its line.
            ':' if lang == Lang::Python && outside => {
                let after = &rest[index + 1..];
                let line = after[..after.find('\n').unwrap_or(after.len())].trim();
                if line.is_empty() || line.starts_with('#') {
                    end = *index;
                    break;
                }
            }
            '\n' if lang == Lang::Go && outside => {
                end = *index;
                break;
            }
            _ => {}
        }
        if !letter.is_whitespace() {
            before = *letter;
        }
    }
    one_line(&from[..close + end])
}

/// A constant or a variable up to its value: the value is how it behaves, not what its users are promised.
fn constant_head(line: &str) -> String {
    let mut depth = 0i32;
    let mut end = line.len();
    let letters: Vec<(usize, char)> = line.char_indices().collect();
    for (at, (index, letter)) in letters.iter().enumerate() {
        let next = letters.get(at + 1).map(|(_, next)| *next);
        let before = at.checked_sub(1).and_then(|at| letters.get(at)).map(|(_, before)| *before);
        match letter {
            '<' | '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            // The end of a list of types, not the head of an arrow.
            '>' if before != Some('=') && before != Some('-') => depth -= 1,
            // A sign of its own: not a part of "==", "=>", "<=", ">=" or "!=".
            '=' if depth <= 0
                && !matches!(next, Some('=') | Some('>'))
                && !matches!(before, Some('=') | Some('!') | Some('<') | Some('>')) =>
            {
                end = *index;
                break;
            }
            ';' if depth <= 0 => {
                end = *index;
                break;
            }
            _ => {}
        }
    }
    one_line(&line[..end])
}

/// The head of a class: its name and what it is built on, up to its body.
fn class_head(lang: Lang, from: &str) -> String {
    let stop = match lang {
        Lang::Python => from.find(":\n").or_else(|| from.find(':')),
        _ => from.find('{'),
    };
    one_line(&from[..stop.unwrap_or_else(|| from.find('\n').unwrap_or(from.len()))])
}

/// The names a JavaScript file hands out in a list of its own: `export { a, b as c }` and `export default a`.
/// Each as it is called inside the file.
fn listed_exports(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(start) = text[at..].find("export").map(|next| at + next) {
        at = start + 6;
        let rest = text[at..].trim_start();
        if let Some(list) = rest.strip_prefix('{') {
            let Some(end) = list.find('}') else { continue };
            // A list that is handed on from another file names nothing of this one.
            if list[end + 1..].trim_start().starts_with("from") {
                continue;
            }
            for one in list[..end].split(',') {
                let inside = one.split_whitespace().find(|word| *word != "type").unwrap_or_default();
                if !inside.is_empty() {
                    found.push(inside.to_string());
                }
            }
        } else if let Some(name) = rest.strip_prefix("default ") {
            let word: String =
                name.trim_start().chars().take_while(|l| l.is_alphanumeric() || "_$".contains(*l)).collect();
            if !word.is_empty() && !matches!(word.as_str(), "function" | "class" | "async" | "abstract") {
                found.push(word);
            }
        }
    }
    found
}

/// The names in Python's `__all__`, when a file has one written as a plain list.
fn all_of(text: &str) -> Option<Vec<String>> {
    let after = text.split_once("__all__")?.1.trim_start().strip_prefix('=')?.trim_start();
    let close = if after.starts_with('[') {
        ']'
    } else if after.starts_with('(') {
        ')'
    } else {
        return None;
    };
    let inside = &after[1..after.find(close)?];
    Some(
        inside
            .split(',')
            .map(|one| one.trim().trim_matches(['"', '\'']).to_string())
            .filter(|one| !one.is_empty())
            .collect(),
    )
}

/// What a file hands on from other files: `export * from`, `pub use`, the imports of an `__init__.py`.
fn handed_on(lang: Lang, path: &str, text: &str) -> Vec<Item> {
    let mut found = Vec::new();
    // The line a statement starts on, told by where it starts in the text.
    let line_of = |at: usize| u32::try_from(text[..at].matches('\n').count() + 1).unwrap_or(u32::MAX);
    let mut keep = |said: &str, at: usize| {
        let said = one_line(said.trim().trim_end_matches(';'));
        found.push(Item { name: said.clone(), kind: "re-export", signature: said, line: line_of(at) });
    };
    match lang {
        Lang::Js => {
            // One statement may run over lines: it is read from `export` to its semicolon or the end of its line.
            let mut at = 0;
            while let Some(start) = text[at..].find("export").map(|next| at + next) {
                at = start + 6;
                let first = start == 0 || text[..start].ends_with('\n') || text[..start].trim_end().ends_with(';');
                let rest = text[at..].trim_start();
                if !first || !(rest.starts_with('*') || rest.starts_with('{') || rest.starts_with("type {")) {
                    continue;
                }
                // A list ends at its brace, and the statement at the semicolon or the end of the line after it.
                let list = if rest.starts_with('*') { Some(0) } else { text[start..].find('}') };
                let Some(list) = list else { continue };
                let tail = &text[start + list..];
                let end = list + tail.find([';', '\n']).unwrap_or(tail.len());
                let said = &text[start..start + end];
                if said.contains(" from ") || said.contains("}from") {
                    keep(said, start);
                }
            }
        }
        Lang::Rust => {
            let mut at = 0;
            while let Some(start) = text[at..].find("pub use ").map(|next| at + next) {
                at = start + 8;
                if start == 0 || text[..start].ends_with('\n') {
                    let end = text[start..].find(';').unwrap_or(text.len() - start);
                    keep(&text[start..start + end], start);
                }
            }
        }
        Lang::Python if path.rsplit('/').next() == Some("__init__.py") => {
            let mut at = 0;
            for line in text.split_inclusive('\n') {
                if line.starts_with("from ") && line.contains(" import ") {
                    keep(line.trim_end(), at);
                }
                at += line.len();
            }
        }
        _ => {}
    }
    found
}

/// What a source file hands out, in the order it stands in the file. `None` for a language that is not read.
pub fn items(path: &str, text: &str) -> Option<Vec<Item>> {
    let lang = lang_of(path)?;
    let defs = crate::map::definitions(path, text)?;
    let starts: Vec<usize> = std::iter::once(0).chain(text.match_indices('\n').map(|(at, _)| at + 1)).collect();
    let start_of = |line: u32| starts.get(line.saturating_sub(1) as usize).copied().unwrap_or(text.len());
    let line_at = |line: u32| text[start_of(line)..].lines().next().unwrap_or_default();
    let listed = if lang == Lang::Js { listed_exports(text) } else { Vec::new() };
    let all = if lang == Lang::Python { all_of(text) } else { None };

    // Whether a name of the top of the file is handed out.
    let top_is_out = |name: &str, line: u32| match lang {
        Lang::Js => line_at(line).trim_start().starts_with("export ") || listed.iter().any(|one| one == name),
        Lang::Rust => line_at(line).trim_start().starts_with("pub "),
        Lang::Python => match &all {
            Some(all) => all.iter().any(|one| one == name),
            None => !name.starts_with('_'),
        },
        Lang::Go => name.chars().next().is_some_and(char::is_uppercase),
    };
    let tops: BTreeMap<&str, bool> = defs
        .iter()
        .filter(|(name, ..)| !name.contains(['.', ':']))
        .map(|(name, _, line, _)| (name.as_str(), top_is_out(name, *line)))
        .collect();

    let mut found = Vec::new();
    for (name, kind, line, end) in &defs {
        if matches!(*kind, "route" | "test") || name == "__all__" {
            continue;
        }
        let owner = name.rsplit_once("::").or_else(|| name.rsplit_once('.'));
        let out = match owner {
            None => top_is_out(name, *line),
            Some((owner, method)) => {
                let head = line_at(*line).trim_start();
                // A method of something that is not handed out is not either. An owner this file does
                // not define (an `impl` for a type of another file) is taken to be.
                let owner_out = tops.get(owner).copied().unwrap_or(true);
                owner_out
                    && match lang {
                        Lang::Js => {
                            !method.starts_with(['_', '#'])
                                && !head.starts_with("private ")
                                && !head.starts_with("protected ")
                        }
                        Lang::Rust => head.starts_with("pub "),
                        Lang::Python => {
                            !method.starts_with('_') || (method.starts_with("__") && method.ends_with("__"))
                        }
                        Lang::Go => method.chars().next().is_some_and(char::is_uppercase),
                    }
            }
        };
        if !out {
            continue;
        }
        let from = &text[start_of(*line)..];
        let whole = &text[start_of(*line)..start_of(end + 1).min(text.len())];
        let signature = match *kind {
            "function" => function_head(lang, name, from),
            "const" | "variable" | "static" => constant_head(line_at(*line)),
            "class" => class_head(lang, from),
            _ => one_line(whole),
        };
        found.push(Item { name: name.clone(), kind, signature, line: *line });
    }
    found.extend(handed_on(lang, path, text));
    Some(found)
}

/// One difference in what a file hands out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Change {
    pub path: String,
    pub name: String,
    pub kind: &'static str,
    /// "removed", "changed", "moved" or "added".
    pub change: &'static str,
    /// "breaking" for what its users lose, "careful" for what they may trip over, "safe" for what is new.
    pub level: &'static str,
    pub before: Option<String>,
    pub after: Option<String>,
    /// For what moved: the file it is in now.
    pub to: Option<String>,
    /// The line it is written on, from 1: where it is now, in `to` for what moved, and for what was
    /// taken away, where it was in the base. `None` when that is not known.
    pub line: Option<u32>,
    /// The signatures in full, to tell what only moved. Not sent to the interface.
    #[serde(skip)]
    full: (Option<String>, Option<String>),
}

fn shown(signature: &str) -> String {
    match signature.char_indices().nth(SHOWN) {
        Some((cut, _)) => format!("{}…", &signature[..cut]),
        None => signature.to_string(),
    }
}

/// The items of a file by name, each with its kind, its signature and the line of its first one.
/// Several of one name (the overloads of a function) are one thing to its users, with all their
/// signatures.
fn by_name(items: &[Item]) -> BTreeMap<&str, (&'static str, String, u32)> {
    let mut found: BTreeMap<&str, (&'static str, Vec<&str>, u32)> = BTreeMap::new();
    for item in items {
        found.entry(&item.name).or_insert((item.kind, Vec::new(), item.line)).1.push(&item.signature);
    }
    found.into_iter().map(|(name, (kind, signatures, line))| (name, (kind, signatures.join(" | "), line))).collect()
}

/// What differs in what one file hands out, between two states of it.
pub fn compare(path: &str, before: &[Item], after: &[Item]) -> Vec<Change> {
    let (was, now) = (by_name(before), by_name(after));
    let mut changes = Vec::new();
    let change = |name: &str, kind, change, level, before: Option<&String>, after: Option<&String>, line| Change {
        path: path.to_string(),
        name: name.to_string(),
        kind,
        change,
        level,
        before: before.map(|text| shown(text)),
        after: after.map(|text| shown(text)),
        to: None,
        line: Some(line),
        full: (before.cloned(), after.cloned()),
    };
    for (name, (kind, signature, line)) in &was {
        match now.get(name) {
            None => changes.push(change(name, kind, "removed", "breaking", Some(signature), None, *line)),
            Some((_, new, at)) if new != signature => {
                changes.push(change(name, kind, "changed", "careful", Some(signature), Some(new), *at))
            }
            Some(_) => {}
        }
    }
    for (name, (kind, signature, line)) in &now {
        if !was.contains_key(name) {
            changes.push(change(name, kind, "added", "safe", None, Some(signature), *line));
        }
    }
    changes
}

/// Among the differences of several files, what was removed from one and added to another unchanged
/// is told as moved: its users find it elsewhere, which breaks only the ones that name the file.
pub fn settle_moves(changes: &mut Vec<Change>) {
    let mut gone = Vec::new();
    for at in 0..changes.len() {
        if changes[at].change != "removed" {
            continue;
        }
        let twin = (0..changes.len()).find(|other| {
            let (one, two) = (&changes[at], &changes[*other]);
            two.change == "added"
                && two.name == one.name
                && two.path != one.path
                && two.full.1 == one.full.0
                && !gone.contains(other)
        });
        if let Some(twin) = twin {
            let (to, line) = (changes[twin].path.clone(), changes[twin].line);
            let moved = &mut changes[at];
            (moved.change, moved.level, moved.to, moved.line) = ("moved", "careful", Some(to), line);
            moved.after = moved.before.clone();
            gone.push(twin);
        }
    }
    gone.sort_unstable();
    for at in gone.into_iter().rev() {
        changes.remove(at);
    }
    // What breaks comes first, then what deserves a look, then what is new; within each, by file and name.
    let order = |level: &str| ["breaking", "careful", "safe"].iter().position(|one| *one == level);
    changes.sort_by(|a, b| (order(a.level), &a.path, &a.name).cmp(&(order(b.level), &b.path, &b.name)));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn told(path: &str, text: &str) -> Vec<(String, &'static str, String)> {
        items(path, text).unwrap().into_iter().map(|item| (item.name, item.kind, item.signature)).collect()
    }

    fn own(list: &[(&str, &'static str, &str)]) -> Vec<(String, &'static str, String)> {
        list.iter().map(|(name, kind, signature)| (name.to_string(), *kind, signature.to_string())).collect()
    }

    #[test]
    fn what_a_typescript_file_exports_is_read_with_its_signatures() {
        let text = "import { a } from './a';\n\nexport function total(list: number[]): number {\n  return 1;\n}\n\n\
            export const limit = 5;\nexport const add = (a: number, b: number): number => a + b;\nfunction hidden() {}\n\
            export interface Order {\n  id: number;\n  total: number;\n}\nexport type Id = string | number;\n\
            export class Repo extends Base {\n  find(id: Id): Order | null {\n    return null;\n  }\n  private secret() {}\n  _inner() {}\n}\n\
            export default function main() {}\nexport enum Color { Red, Green }\nconst later = 1;\nconst never = 2;\n\
            export { later, hidden as shown };\nexport * from './more';\nexport { one,\n  two } from './pair';\n\
            export async function load<T extends object>(\n  url: string,\n  options?: { retry: number },\n): Promise<Map<string, T>> {\n  return new Map();\n}\n";
        assert_eq!(
            told("src/index.ts", text),
            own(&[
                ("total", "function", "export function total(list: number[]): number"),
                ("limit", "const", "export const limit"),
                ("add", "function", "export const add = (a: number, b: number): number"),
                ("hidden", "function", "function hidden()"),
                ("Order", "interface", "export interface Order { id: number; total: number; }"),
                ("Id", "type", "export type Id = string | number;"),
                ("Repo", "class", "export class Repo extends Base"),
                ("Repo.find", "function", "find(id: Id): Order | null"),
                ("main", "function", "export default function main()"),
                ("Color", "enum", "export enum Color { Red, Green }"),
                ("later", "const", "const later"),
                (
                    "load",
                    "function",
                    "export async function load<T extends object>( url: string, options?: { retry: number }, ): Promise<Map<string, T>>"
                ),
                ("export * from './more'", "re-export", "export * from './more'"),
                ("export { one, two } from './pair'", "re-export", "export { one, two } from './pair'"),
            ])
        );
        assert_eq!(items("notes.md", "# Notes"), None, "a language that is not read");
    }

    #[test]
    fn what_a_rust_file_makes_pub_is_read_and_what_is_pub_for_the_crate_alone_is_not() {
        let text = "use std::fmt;\n\n/// Doc.\n#[derive(Debug)]\npub struct Order {\n    pub id: u32,\n    total: u64,\n}\n\n\
            pub(crate) fn inner() {}\n\npub fn total<T: Into<u64>>(\n    list: &[T],\n) -> Result<u64, Error>\nwhere\n    T: Copy,\n{\n    Ok(0)\n}\n\n\
            impl Order {\n    pub fn new(id: u32) -> Self {\n        Self { id, total: 0 }\n    }\n    fn private(&self) {}\n}\n\n\
            pub trait Weigh {\n    fn weigh(&self) -> u64;\n}\n\npub enum Kind { A, B }\npub const LIMIT: usize = 5;\npub type Id = u32;\n\
            pub use crate::other::{\n    Thing,\n    Other,\n};\nfn hidden() {}\n";
        assert_eq!(
            told("src/lib.rs", text),
            own(&[
                ("Order", "struct", "pub struct Order { pub id: u32, total: u64, }"),
                ("total", "function", "pub fn total<T: Into<u64>>( list: &[T], ) -> Result<u64, Error> where T: Copy,"),
                ("Order::new", "function", "pub fn new(id: u32) -> Self"),
                ("Weigh", "trait", "pub trait Weigh { fn weigh(&self) -> u64; }"),
                ("Kind", "enum", "pub enum Kind { A, B }"),
                ("LIMIT", "const", "pub const LIMIT: usize"),
                ("Id", "type", "pub type Id = u32;"),
                ("pub use crate::other::{ Thing, Other, }", "re-export", "pub use crate::other::{ Thing, Other, }"),
            ])
        );
    }

    #[test]
    fn what_a_python_file_hands_out_is_its_names_without_an_underscore_or_what_all_says() {
        let text = "from .orders import Order\n\nLIMIT = 5\n\ndef total(items: list[int], *, tax: float = 0.2) -> float:\n    return 0.0\n\n\
            def _hidden():\n    pass\n\nclass Repo(Base):\n    def __init__(self, url: str):\n        self.url = url\n\n    def find(\n        self,\n        id: int,\n    ) -> dict[str, int]:\n        return {}\n\n    def _secret(self):\n        pass\n\nasync def fetch(url):  # over the net\n    pass\n";
        assert_eq!(
            told("shop/repo.py", text),
            own(&[
                ("LIMIT", "const", "LIMIT"),
                ("total", "function", "def total(items: list[int], *, tax: float = 0.2) -> float"),
                ("Repo", "class", "class Repo(Base)"),
                ("Repo.__init__", "function", "def __init__(self, url: str)"),
                ("Repo.find", "function", "def find( self, id: int, ) -> dict[str, int]"),
                ("fetch", "function", "async def fetch(url)"),
            ])
        );
        // With `__all__`, that list is what is handed out; an `__init__.py` hands on what it imports.
        let listed = format!("__all__ = [\"total\", 'Repo']\n\n{text}");
        let names: Vec<String> = told("shop/__init__.py", &listed).into_iter().map(|(name, ..)| name).collect();
        assert_eq!(names, vec!["total", "Repo", "Repo.__init__", "Repo.find", "from .orders import Order"]);
    }

    #[test]
    fn what_a_go_file_hands_out_is_what_begins_with_a_capital() {
        let text = "package shop\n\nimport \"fmt\"\n\ntype Order struct {\n\tID    int\n\ttotal int\n}\n\nconst Limit = 5\n\nvar Default = Order{}\n\n\
            func Total(list []int) (int, error) {\n\treturn 0, nil\n}\n\nfunc hidden() {}\n\nfunc (o *Order) Weigh() int {\n\treturn o.total\n}\n\n\
            func (o *Order) secret() {}\n\ntype Weigher interface {\n\tWeigh() int\n}\n\ntype inner struct{}\n";
        assert_eq!(
            told("shop/shop.go", text),
            own(&[
                ("Order", "struct", "type Order struct { ID int total int }"),
                ("Limit", "const", "const Limit"),
                ("Default", "variable", "var Default"),
                ("Total", "function", "func Total(list []int) (int, error)"),
                ("Order.Weigh", "function", "func (o *Order) Weigh() int"),
                ("Weigher", "interface", "type Weigher interface { Weigh() int }"),
            ])
        );
    }

    #[test]
    fn a_test_a_benchmark_and_an_example_hand_out_nothing() {
        for path in [
            "src/total.test.ts",
            "tests/api.rs",
            "pkg/shop_test.go",
            "shop/test_repo.py",
            "e2e/app.spec.ts",
            "benches/parse.rs",
            "examples/basic.py",
            "src/__tests__/a.ts",
            "shop/conftest.py",
        ] {
            assert!(is_aside(path), "{path}");
        }
        for path in ["src/total.ts", "src/lib.rs", "shop/repo.py", "pkg/shop.go", "src/testing.ts", "src/latest/api.ts"]
        {
            assert!(!is_aside(path), "{path}");
        }
    }

    #[test]
    fn what_was_taken_away_breaks_what_changed_deserves_a_look_and_what_is_new_is_safe() {
        let before = items(
            "src/index.ts",
            "export function total(list: number[]): number { return 1; }\nexport const limit = 5;\nexport function gone() {}\n\
             export interface Order {\n  id: number;\n}\nexport function same(): void {}\n",
        )
        .unwrap();
        let after = items(
            "src/index.ts",
            "export function total(list: number[], tax = 0): number { return 2; }\nexport const limit = 7;\n\
             export interface Order {\n  id: string;\n}\nexport function added(): void {}\nexport function same(): void { return; }\n",
        )
        .unwrap();
        let mut changes = compare("src/index.ts", &before, &after);
        settle_moves(&mut changes);
        let told: Vec<_> = changes.iter().map(|change| (change.name.as_str(), change.change, change.level)).collect();
        assert_eq!(
            told,
            vec![
                ("gone", "removed", "breaking"),
                ("Order", "changed", "careful"),
                ("total", "changed", "careful"),
                ("added", "added", "safe"),
            ],
            "another value of a constant and another body of a function are no difference"
        );
        // Each says the line it is on: where it is now, and what was taken away where it was.
        let lines: Vec<_> = changes.iter().map(|change| change.line).collect();
        assert_eq!(lines, [Some(3), Some(3), Some(1), Some(6)], "{changes:?}");
        let total = &changes[2];
        assert_eq!(total.before.as_deref(), Some("export function total(list: number[]): number"));
        assert_eq!(total.after.as_deref(), Some("export function total(list: number[], tax = 0): number"));
        // What is inside a type is what its users lean on.
        assert_eq!(changes[1].after.as_deref(), Some("export interface Order { id: string; }"));
        // Two things of one name are one thing to their users, with both signatures.
        let two = [
            Item { name: "over".into(), kind: "function", signature: "over(a: string)".into(), line: 1 },
            Item { name: "over".into(), kind: "function", signature: "over(a: number)".into(), line: 2 },
        ];
        let one = compare("src/a.ts", &two, &two[..1]);
        assert_eq!(one[0].before.as_deref(), Some("over(a: string) | over(a: number)"));
        assert_eq!((one[0].change, one[0].after.as_deref()), ("changed", Some("over(a: string)")));
    }

    #[test]
    fn what_went_from_one_file_to_another_unchanged_is_told_as_moved() {
        let helper = "export function total(list: number[]): number { return 1; }\n";
        let mut changes = compare("src/old.ts", &items("src/old.ts", helper).unwrap(), &[]);
        changes.extend(compare(
            "src/new.ts",
            &[],
            &items("src/new.ts", &format!("{helper}export const more = 1;\n")).unwrap(),
        ));
        settle_moves(&mut changes);
        let told: Vec<_> = changes
            .iter()
            .map(|change| (change.path.as_str(), change.name.as_str(), change.change, change.to.as_deref()))
            .collect();
        assert_eq!(
            told,
            vec![("src/old.ts", "total", "moved", Some("src/new.ts")), ("src/new.ts", "more", "added", None)]
        );
        assert_eq!(changes[0].level, "careful");
        assert_eq!((changes[0].line, changes[1].line), (Some(1), Some(2)), "what moved is found where it is now");
        // A long signature is shown cut, and compared whole.
        let long = format!(
            "export type Wide = {{ {} }};\n",
            (0..80).map(|n| format!("field{n}: string")).collect::<Vec<_>>().join("; ")
        );
        let wide = compare("src/a.ts", &[], &items("src/a.ts", &long).unwrap());
        assert!(wide[0].after.as_ref().unwrap().ends_with('…'));
        assert_eq!(wide[0].after.as_ref().unwrap().chars().count(), SHOWN + 1);
    }
}
