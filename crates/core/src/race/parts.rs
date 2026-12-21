//! What the Compare view of a race shows of the results' files, worked out from the files
//! themselves, and nothing else:
//!
//! - every result's version of one file laid along the lines of the base, so the same line of
//!   each result stands on the same row;
//! - the kept result's version of one file set against one or more of the others, cut into the
//!   parts where any of them differs, and a mix made from the parts the user took, from any of
//!   them;
//! - the answer of an agent that was asked to pick the best result, read back;
//! - the dependencies a result adds, read from the files that declare them.
//!
//! No model is asked for any of it.

use serde::Serialize;
use serde_json::Value;
use similar::{Algorithm, DiffOp};
use std::collections::{BTreeMap, BTreeSet};
use std::hash::{Hash, Hasher};
use std::time::{Duration, Instant};

/// A file larger than this is not laid out line by line: it is compared as a whole.
pub const LARGEST: usize = 2 * 1024 * 1024;

/// How long the search for the fewest changed lines may take before it settles for more.
const SEARCH_TIME: Duration = Duration::from_secs(2);

/// The lines of a text, each with its own line ending, so that joined they are the text again.
pub fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

/// A line as it is shown: without its ending.
fn shown(line: &str) -> String {
    line.trim_end_matches(['\n', '\r']).to_string()
}

fn ops(old: &[&str], new: &[&str]) -> Vec<DiffOp> {
    similar::capture_diff_slices_deadline(Algorithm::Myers, old, new, Some(Instant::now() + SEARCH_TIME))
}

/// The text of a file's bytes, or `None` when they are not text or too large to lay out.
pub fn text_of(bytes: &[u8]) -> Option<&str> {
    if bytes.len() > LARGEST || bytes.contains(&0) {
        return None;
    }
    std::str::from_utf8(bytes).ok()
}

/// The text of a file a result may not have: a file it does not have is no lines at all. `None`
/// when its bytes are not text or too large to lay out.
pub fn text_or_nothing(bytes: Option<&[u8]>) -> Option<&str> {
    bytes.map_or(Some(""), text_of)
}

// ---------- every result laid along the base ----------

/// One result's line on a row: the base's line kept or taken out, a line it put in, or nothing.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Cell {
    /// "same", "removed", "added" or "none".
    pub kind: &'static str,
    /// Its number in the result's file. None for a line taken out, and for nothing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no: Option<usize>,
    /// The text of a line the result put in. The other kinds show the base's line.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

impl Cell {
    const NONE: Self = Self { kind: "none", no: None, text: None };
}

/// One row of the file: a line of the base, or a row of lines that results put in between two of them.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Row {
    /// The number of the base's line on this row. None on a row of lines put in.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// One for each result, in the order they were given.
    pub cells: Vec<Cell>,
}

/// Lays every version of a file along the lines of its base. A version of `None` is a file that
/// result does not have; a base of `None` is a file that is new in every result that has it.
///
/// Lines a result put in between two lines of the base stand on rows of their own, between those
/// two; where several results put lines in at the same place, their first lines share a row, and
/// so on. A line that was replaced is a line taken out, with the new one put in after it.
pub fn align(base: Option<&str>, versions: &[Option<&str>]) -> Vec<Row> {
    let old = lines(base.unwrap_or(""));
    let count = old.len();
    // For each version: the number each line of the base has in it, and what it put in before each line.
    let mut kept: Vec<Vec<Option<usize>>> = Vec::new();
    let mut put: Vec<Vec<Vec<(usize, String)>>> = Vec::new();
    for version in versions {
        let mut numbers = vec![None; count];
        let mut before: Vec<Vec<(usize, String)>> = vec![Vec::new(); count + 1];
        if let Some(text) = version {
            let new = lines(text);
            for op in ops(&old, &new) {
                match op {
                    DiffOp::Equal { old_index, new_index, len } => {
                        for k in 0..len {
                            numbers[old_index + k] = Some(new_index + k + 1);
                        }
                    }
                    DiffOp::Delete { .. } => {}
                    DiffOp::Insert { old_index, new_index, new_len } => {
                        before[old_index].extend((0..new_len).map(|k| (new_index + k + 1, shown(new[new_index + k]))));
                    }
                    DiffOp::Replace { old_index, old_len, new_index, new_len } => {
                        before[old_index + old_len]
                            .extend((0..new_len).map(|k| (new_index + k + 1, shown(new[new_index + k]))));
                    }
                }
            }
        }
        kept.push(numbers);
        put.push(before);
    }

    let mut rows = Vec::new();
    for at in 0..=count {
        let most = put.iter().map(|before| before[at].len()).max().unwrap_or(0);
        for k in 0..most {
            let cells = put
                .iter()
                .map(|before| match before[at].get(k) {
                    Some((no, text)) => Cell { kind: "added", no: Some(*no), text: Some(text.clone()) },
                    None => Cell::NONE,
                })
                .collect();
            rows.push(Row { base: None, text: None, cells });
        }
        if at < count {
            let cells = kept
                .iter()
                .map(|numbers| match numbers[at] {
                    Some(no) => Cell { kind: "same", no: Some(no), text: None },
                    None => Cell { kind: "removed", no: None, text: None },
                })
                .collect();
            rows.push(Row { base: Some(at + 1), text: Some(shown(old[at])), cells });
        }
    }
    rows
}

/// How many lines each result put in and took out, read from the rows.
pub fn counted(rows: &[Row], results: usize) -> Vec<(usize, usize)> {
    (0..results)
        .map(|at| {
            rows.iter().fold((0, 0), |(added, removed), row| match row.cells[at].kind {
                "added" => (added + 1, removed),
                "removed" => (added, removed + 1),
                _ => (added, removed),
            })
        })
        .collect()
}

// ---------- the kept result against the others ----------

/// A stretch of lines, numbered from `from` in its own file.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Stretch {
    /// The number of its first line. For no lines at all, where they would be.
    pub from: usize,
    pub lines: Vec<String>,
}

/// One way the other results have a part of the file, and which of them have it so.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Version {
    /// The results that have these lines there, by the names they were given, in their order.
    pub by: Vec<String>,
    /// Where the lines start in each of them: the number of the first, or for no lines at all,
    /// where they would be.
    pub at: Vec<usize>,
    pub lines: Vec<String>,
}

/// One piece of the kept version of a file set against the others: lines every one of them has
/// as the kept one does, or a part where at least one of them differs.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum Piece {
    Same {
        a: usize,
        lines: Vec<String>,
    },
    /// `a` holds the kept version's lines there, and `versions` every other way the others have
    /// them, in the order of the first result that has each. A result that has the kept lines
    /// there is in none of them. Two versions or more are a choice: one of them, or the kept lines.
    Part {
        index: usize,
        a: Stretch,
        versions: Vec<Version>,
    },
}

/// A stretch of two versions: whether they agree there, and where it is in `a` and in `b`, as
/// the lines `from..to` of each.
type Segment = (bool, (usize, usize), (usize, usize));

/// Where two versions agree and where they differ, in order. Neighbouring changes are one part.
fn segments(a: &[&str], b: &[&str]) -> Vec<Segment> {
    let mut found: Vec<Segment> = Vec::new();
    for op in ops(a, b) {
        let (same, old, new) = match op {
            DiffOp::Equal { old_index, new_index, len } => {
                (true, (old_index, old_index + len), (new_index, new_index + len))
            }
            DiffOp::Delete { old_index, old_len, new_index } => {
                (false, (old_index, old_index + old_len), (new_index, new_index))
            }
            DiffOp::Insert { old_index, new_index, new_len } => {
                (false, (old_index, old_index), (new_index, new_index + new_len))
            }
            DiffOp::Replace { old_index, old_len, new_index, new_len } => {
                (false, (old_index, old_index + old_len), (new_index, new_index + new_len))
            }
        };
        match found.last_mut() {
            // A part right after a part is the same part: one place where the two differ.
            Some(last) if !last.0 && !same => {
                last.1.1 = old.1;
                last.2.1 = new.1;
            }
            _ => found.push((same, old, new)),
        }
    }
    found
}

/// A place where at least one of the others differs from the kept version: the kept lines
/// `from..to`, and for each other, by its place among them, the lines `from..to` of its own that
/// stand there, or `None` where it has the kept lines.
struct Place {
    from: usize,
    to: usize,
    theirs: Vec<Option<(usize, usize)>>,
}

/// A part where one of the others differs from the kept version: which of them, and where the
/// part is in the kept version and in that other, as the lines `from..to` of each.
type Differs = (usize, (usize, usize), (usize, usize));

/// For each other in a place: where its first part there starts and its last ends, as
/// `[first in a, first in its own, last in a, last in its own]`.
type Edges = Vec<Option<[usize; 4]>>;

/// Where the others differ from `a`, in order. The parts of two others that overlap or touch
/// are one place, so what stands there is one choice and no line is taken twice or out of
/// order. The parts of one other never touch: between any two of them is a line it has as `a`
/// does.
fn places(a: &[&str], others: &[Vec<&str>]) -> Vec<Place> {
    let mut found: Vec<Differs> = Vec::new();
    for (k, other) in others.iter().enumerate() {
        found
            .extend(segments(a, other).into_iter().filter(|(same, _, _)| !same).map(|(_, in_a, in_b)| (k, in_a, in_b)));
    }
    found.sort_by_key(|&(k, in_a, _)| (in_a.0, in_a.1, k));
    let mut spans: Vec<(usize, usize, Edges)> = Vec::new();
    for (k, (a_from, a_to), (b_from, b_to)) in found {
        match spans.last_mut() {
            Some((_, to, _)) if a_from <= *to => *to = (*to).max(a_to),
            _ => spans.push((a_from, a_to, vec![None; others.len()])),
        }
        let (_, _, theirs) = spans.last_mut().expect("a place was just made or grown");
        theirs[k] = Some(match theirs[k] {
            Some([first_a, first_b, _, _]) => [first_a, first_b, a_to, b_to],
            None => [a_from, b_from, a_to, b_to],
        });
    }
    spans
        .into_iter()
        .map(|(from, to, theirs)| Place {
            from,
            to,
            // Between the edges of the place and its own parts, an other has the kept lines, one for one.
            theirs: theirs
                .into_iter()
                .map(|span| {
                    span.map(|[first_a, first_b, last_a, last_b]| (first_b - (first_a - from), last_b + (to - last_a)))
                })
                .collect(),
        })
        .collect()
}

/// The kept version of a file and the others' versions, each named, cut into pieces: the lines
/// every one has as the kept one does, and the parts where at least one differs, numbered from 0
/// in order. With one other these are the parts where the two differ.
pub fn pieces(a: &str, others: &[(&str, &str)]) -> Vec<Piece> {
    let a_lines = lines(a);
    let theirs: Vec<Vec<&str>> = others.iter().map(|(_, text)| lines(text)).collect();
    let show = |all: &[&str]| all.iter().map(|line| shown(line)).collect::<Vec<_>>();
    let mut found = Vec::new();
    let mut at = 0;
    for (index, place) in places(&a_lines, &theirs).into_iter().enumerate() {
        if place.from > at {
            found.push(Piece::Same { a: at + 1, lines: show(&a_lines[at..place.from]) });
        }
        // Others with the same lines there have one version: taking it from any of them is the same.
        let mut versions: Vec<(&[&str], Version)> = Vec::new();
        for (k, span) in place.theirs.iter().enumerate() {
            let Some((from, to)) = *span else { continue };
            let raw = &theirs[k][from..to];
            match versions.iter_mut().find(|(same, _)| *same == raw) {
                Some((_, version)) => {
                    version.by.push(others[k].0.to_string());
                    version.at.push(from + 1);
                }
                None => versions
                    .push((raw, Version { by: vec![others[k].0.to_string()], at: vec![from + 1], lines: show(raw) })),
            }
        }
        found.push(Piece::Part {
            index,
            a: Stretch { from: place.from + 1, lines: show(&a_lines[place.from..place.to]) },
            versions: versions.into_iter().map(|(_, version)| version).collect(),
        });
        at = place.to;
    }
    if at < a_lines.len() {
        found.push(Piece::Same { a: at + 1, lines: show(&a_lines[at..]) });
    }
    found
}

/// The kept version `a` with each part numbered in `take` as the other it names has it, by the
/// other's place in `others`. Every other line is `a`'s. Each part is taken from one other at
/// most, so of two that differ there only one can be. A number that is no part of these
/// versions is refused.
pub fn mix(a: &str, others: &[&str], take: &BTreeMap<usize, usize>) -> Result<String, String> {
    let a_lines = lines(a);
    let theirs: Vec<Vec<&str>> = others.iter().map(|text| lines(text)).collect();
    let found = places(&a_lines, &theirs);
    if let Some(part) = take.keys().find(|&&part| part >= found.len()) {
        return Err(format!(
            "The files have {} parts that differ, and part {} is not one of them",
            found.len(),
            part + 1
        ));
    }
    if let Some(part) = take.iter().find_map(|(part, &other)| (other >= others.len()).then_some(part)) {
        return Err(format!("Part {} is taken from a result it was not set against", part + 1));
    }
    let mut text = String::with_capacity(others.iter().map(|one| one.len()).max().unwrap_or(0).max(a.len()));
    let mut at = 0;
    for (index, place) in found.iter().enumerate() {
        text.extend(a_lines[at..place.from].iter().copied());
        // An other that has the kept lines there gives the kept lines.
        match take.get(&index).and_then(|&other| place.theirs[other].map(|span| (other, span))) {
            Some((other, (from, to))) => text.extend(theirs[other][from..to].iter().copied()),
            None => text.extend(a_lines[place.from..place.to].iter().copied()),
        }
        at = place.to;
    }
    text.extend(a_lines[at..].iter().copied());
    Ok(text)
}

/// What says that the kept version and the others are still those the parts were numbered on.
pub fn fingerprint(a: &str, others: &[&str]) -> String {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    a.hash(&mut hasher);
    for other in others {
        other.hash(&mut hasher);
    }
    format!("{:016x}", hasher.finish())
}

// ---------- an agent's pick, read back ----------

/// One reason an agent gave for its pick.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Reason {
    /// "for" when it speaks for the pick, "doubt" for a doubt or a gap, "plain" for neither.
    pub kind: &'static str,
    pub text: String,
}

/// What an agent that was asked to pick the best result answered: the name on its `PICK:`
/// line, as written, and the reasons on the lines that follow. `None` when no line names a pick.
pub fn read_pick(answer: &str) -> (Option<String>, Vec<Reason>) {
    let mut pick = None;
    let mut reasons = Vec::new();
    for line in answer.lines() {
        // Agents dress the line up: in bold, as a heading, in quotes.
        let bare = line.trim().trim_start_matches(['#', '>', '*', '`', ' ']).trim();
        if pick.is_none() && bare.len() >= 5 && bare[..5].eq_ignore_ascii_case("pick:") {
            let name = bare[5..].trim().trim_matches(['*', '`', '"', '\'', '“', '”', '.', ' ']);
            let name = name.strip_suffix("'s result").or_else(|| name.strip_suffix("’s result")).unwrap_or(name);
            if !name.is_empty() {
                pick = Some(name.trim().to_string());
            }
            continue;
        }
        let trimmed = line.trim();
        let (kind, rest) = if let Some(rest) = trimmed.strip_prefix("+ ") {
            ("for", rest)
        } else if let Some(rest) = trimmed.strip_prefix("! ") {
            ("doubt", rest)
        } else if let Some(rest) = trimmed.strip_prefix("- ") {
            ("plain", rest)
        } else {
            continue;
        };
        if !rest.trim().is_empty() {
            reasons.push(Reason { kind, text: rest.trim().to_string() });
        }
    }
    (pick, reasons)
}

// ---------- the dependencies a result adds ----------

/// The files that declare dependencies that are read here, by their names.
const READ: [&str; 6] = ["package.json", "composer.json", "Cargo.toml", "pyproject.toml", "go.mod", "requirements.txt"];

/// Files that declare dependencies too, in a way that is not read here: a change to one is named, not read.
const NOT_READ: [&str; 12] = [
    "Gemfile",
    "Pipfile",
    "setup.py",
    "setup.cfg",
    "build.gradle",
    "build.gradle.kts",
    "pom.xml",
    "Package.swift",
    "Podfile",
    "mix.exs",
    "pubspec.yaml",
    "deno.json",
];

fn file_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// Whether a file of this name declares dependencies: `Some(true)` when they are read here,
/// `Some(false)` when they are not, `None` for any other file.
pub fn declares(path: &str) -> Option<bool> {
    let name = file_name(path);
    let requirements = name.starts_with("requirements") && (name.ends_with(".txt") || name.ends_with(".in"));
    if READ.contains(&name) || requirements {
        return Some(true);
    }
    (NOT_READ.contains(&name) || name.ends_with(".gemspec")).then_some(false)
}

/// The name a requirement of Python starts with, the way pip compares names.
fn python_name(requirement: &str) -> Option<String> {
    let requirement = requirement.trim();
    let name: String =
        requirement.chars().take_while(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')).collect();
    (!name.is_empty()).then(|| name.to_lowercase().replace(['_', '.'], "-"))
}

/// The quoted strings of a TOML array, which may run over several lines.
fn quoted(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find(['"', '\'']) {
        let quote = &rest[start..=start];
        let after = &rest[start + 1..];
        let Some(end) = after.find(quote) else { break };
        found.push(after[..end].to_string());
        rest = &after[end + 1..];
    }
    found
}

/// The name a line of a TOML table gives a key: `serde = "1"`, `"serde" = { … }` or `serde.workspace = true`.
fn toml_key(line: &str) -> Option<String> {
    let (key, _) = line.split_once('=')?;
    let key = key.trim().trim_matches(['"', '\'']);
    let key = key.split('.').next().unwrap_or(key).trim().trim_matches(['"', '\'']);
    (!key.is_empty() && !key.starts_with('#')).then(|| key.to_string())
}

/// The dependencies a TOML file of Rust or of Python declares, read line by line: the keys of
/// its tables of dependencies, and the requirements in its arrays of them.
fn toml_dependencies(text: &str, rust: bool) -> BTreeSet<String> {
    let mut found = BTreeSet::new();
    let mut table = String::new();
    // An array of requirements that runs over several lines, as it is read.
    let mut open: Option<String> = None;
    for line in text.lines() {
        let line = line.split(" #").next().unwrap_or(line).trim();
        if let Some(gathered) = open.as_mut() {
            gathered.push_str(line);
            gathered.push('\n');
            if line.contains(']') {
                found.extend(quoted(gathered).iter().filter_map(|one| python_name(one)));
                open = None;
            }
            continue;
        }
        if line.starts_with('[') && !line.starts_with("[[") {
            table = line.trim_matches(['[', ']', ' ']).to_string();
            // `[dependencies.serde]` is a table for one dependency.
            if rust {
                for kind in ["dependencies.", "dev-dependencies.", "build-dependencies."] {
                    if let Some((_, name)) = table.split_once(kind) {
                        found.insert(name.trim_matches(['"', '\'']).to_string());
                    }
                }
            }
            continue;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if rust {
            let of_dependencies = ["dependencies", "dev-dependencies", "build-dependencies"]
                .iter()
                .any(|kind| table == *kind || table.ends_with(&format!(".{kind}")));
            if of_dependencies && let Some(key) = toml_key(line) {
                found.insert(key);
            }
            continue;
        }
        // Python: the arrays of PEP 621 and of dependency groups, and the tables of Poetry.
        let poetry = table.starts_with("tool.poetry") && table.ends_with("dependencies");
        if poetry {
            if let Some(key) = toml_key(line).filter(|key| key != "python") {
                found.insert(key.to_lowercase().replace('_', "-"));
            }
            continue;
        }
        let arrays = (table == "project" && line.starts_with("dependencies"))
            || table == "project.optional-dependencies"
            || table == "dependency-groups";
        if arrays && let Some((_, value)) = line.split_once('=') {
            if value.contains(']') {
                found.extend(quoted(value).iter().filter_map(|one| python_name(one)));
            } else {
                open = Some(format!("{value}\n"));
            }
        }
    }
    found
}

/// The dependencies a file declares, by name. `None` when it is not a file read here, or when it
/// cannot be read as what its name says it is.
pub fn declared(path: &str, text: &str) -> Option<BTreeSet<String>> {
    let name = file_name(path);
    let keys = |json: &Value, tables: &[&str]| -> BTreeSet<String> {
        tables.iter().filter_map(|table| json[*table].as_object()).flat_map(|table| table.keys().cloned()).collect()
    };
    match name {
        "package.json" => {
            let json: Value = serde_json::from_str(text).ok()?;
            Some(keys(&json, &["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]))
        }
        "composer.json" => {
            let json: Value = serde_json::from_str(text).ok()?;
            let all = keys(&json, &["require", "require-dev"]);
            // PHP itself and its extensions are not packages.
            Some(all.into_iter().filter(|name| name != "php" && !name.starts_with("ext-")).collect())
        }
        "Cargo.toml" => Some(toml_dependencies(text, true)),
        "pyproject.toml" => Some(toml_dependencies(text, false)),
        "go.mod" => {
            let mut found = BTreeSet::new();
            let mut block = false;
            for line in text.lines().map(str::trim) {
                if line.starts_with("require (") || line == "require(" {
                    block = true;
                } else if block && line.starts_with(')') {
                    block = false;
                } else if let Some(rest) = line.strip_prefix("require ").or(if block { Some(line) } else { None })
                    && let Some(module) = rest.split_whitespace().next().filter(|module| !module.starts_with("//"))
                {
                    found.insert(module.to_string());
                }
            }
            Some(found)
        }
        _ if declares(path) == Some(true) => Some(
            text.lines()
                .map(|line| line.split('#').next().unwrap_or("").trim())
                .filter(|line| !line.is_empty() && !line.starts_with('-'))
                .filter_map(python_name)
                .collect(),
        ),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(rows: &[Row], at: usize) -> String {
        rows.iter()
            .map(|row| match row.cells[at].kind {
                "same" => '=',
                "removed" => '-',
                "added" => '+',
                _ => '.',
            })
            .collect()
    }

    #[test]
    fn every_result_stands_on_the_lines_of_the_base() {
        let base = "a\nb\nc\nd\n";
        // One changes "b"; one puts a line in after "a"; one does not touch the file; one deleted it.
        let changed = "a\nB\nc\nd\n";
        let put_in = "a\nnew\nb\nc\nd\n";
        let rows = align(Some(base), &[Some(changed), Some(put_in), Some(base), None]);
        // a, (put in), b, (B in place of b), c, d
        assert_eq!(
            rows.iter().map(|row| row.base).collect::<Vec<_>>(),
            [Some(1), None, Some(2), None, Some(3), Some(4)]
        );
        assert_eq!(kinds(&rows, 0), "=.-+==");
        assert_eq!(kinds(&rows, 1), "=+=.==");
        assert_eq!(kinds(&rows, 2), "=.=.==");
        assert_eq!(kinds(&rows, 3), "-.-.--");
        // Lines put in at the same place by two results share the row.
        assert_eq!(rows[1].cells[1], Cell { kind: "added", no: Some(2), text: Some("new".into()) });
        assert_eq!(rows[3].cells[0], Cell { kind: "added", no: Some(2), text: Some("B".into()) });
        // The numbers are each result's own.
        assert_eq!(rows[2].cells[1].no, Some(3));
        assert_eq!(counted(&rows, 4), [(1, 1), (1, 0), (0, 0), (0, 4)]);
    }

    #[test]
    fn a_file_new_in_some_results_has_no_base() {
        let rows = align(None, &[Some("x\ny\n"), None]);
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row.base.is_none() && row.cells[1].kind == "none"));
        assert_eq!(counted(&rows, 2), [(2, 0), (0, 0)]);
    }

    /// Parts taken, each from the other at that place among those it was set against.
    fn taking(parts: &[(usize, usize)]) -> BTreeMap<usize, usize> {
        parts.iter().copied().collect()
    }

    #[test]
    fn two_versions_are_cut_where_they_differ_and_mixed_from_the_parts_taken() {
        let a = "import a\n\nsetup a\n\ntest one\n";
        let b = "import b\n\nsetup b\n\ntest two\nextra\n";
        let found = pieces(a, &[("b", b)]);
        let parts: Vec<&Piece> = found.iter().filter(|piece| matches!(piece, Piece::Part { .. })).collect();
        assert_eq!(parts.len(), 3);
        assert_eq!(
            found[0],
            Piece::Part {
                index: 0,
                a: Stretch { from: 1, lines: vec!["import a".into()] },
                versions: vec![Version { by: vec!["b".into()], at: vec![1], lines: vec!["import b".into()] }],
            }
        );
        assert_eq!(found[1], Piece::Same { a: 2, lines: vec![String::new()] });
        // Nothing taken is `a` as it is; everything taken is `b`.
        assert_eq!(mix(a, &[b], &BTreeMap::new()).unwrap(), a);
        assert_eq!(mix(a, &[b], &taking(&[(0, 0), (1, 0), (2, 0)])).unwrap(), b);
        assert_eq!(mix(a, &[b], &taking(&[(2, 0)])).unwrap(), "import a\n\nsetup a\n\ntest two\nextra\n");
        assert!(mix(a, &[b], &taking(&[(3, 0)])).unwrap_err().contains("part 4 is not one of them"));
        assert!(mix(a, &[b], &taking(&[(0, 1)])).unwrap_err().contains("not set against"));
        // A part only one side has: taken from the side without it, the lines go.
        assert_eq!(mix("one\ntwo\n", &["one\n"], &taking(&[(0, 0)])).unwrap(), "one\n");
        assert_eq!(fingerprint(a, &[b]), fingerprint(a, &[b]));
        assert_ne!(fingerprint(a, &[b]), fingerprint(b, &[a]));
    }

    #[test]
    fn the_kept_version_is_cut_against_several_others_and_mixed_from_any_of_them() {
        let a = "a1\na2\na3\na4\na5\na6\na7\na8\na9\n";
        // Both put the same line at the top and change line 8, each its own way; x changes
        // line 2 alone, y line 5 alone.
        let x = "top\na1\nx2\na3\na4\na5\na6\na7\nx8\na9\n";
        let y = "top\na1\na2\na3\na4\ny5\na6\na7\ny8\na9\n";
        let found = pieces(a, &[("x", x), ("y", y)]);
        let version = |by: &[&str], at: &[usize], lines: &[&str]| Version {
            by: by.iter().map(|one| one.to_string()).collect(),
            at: at.to_vec(),
            lines: lines.iter().map(|one| one.to_string()).collect(),
        };
        let part = |index: usize, from: usize, kept: &[&str], versions: Vec<Version>| Piece::Part {
            index,
            a: Stretch { from, lines: kept.iter().map(|one| one.to_string()).collect() },
            versions,
        };
        let same =
            |a: usize, lines: &[&str]| Piece::Same { a, lines: lines.iter().map(|one| one.to_string()).collect() };
        assert_eq!(
            found,
            [
                part(0, 1, &[], vec![version(&["x", "y"], &[1, 1], &["top"])]),
                same(1, &["a1"]),
                part(1, 2, &["a2"], vec![version(&["x"], &[3], &["x2"])]),
                same(3, &["a3", "a4"]),
                part(2, 5, &["a5"], vec![version(&["y"], &[6], &["y5"])]),
                same(6, &["a6", "a7"]),
                part(3, 8, &["a8"], vec![version(&["x"], &[9], &["x8"]), version(&["y"], &[9], &["y8"])]),
                same(9, &["a9"]),
            ]
        );
        // One part from x and two from y, line 8 as y has it: the kept file with both their changes.
        assert_eq!(
            mix(a, &[x, y], &taking(&[(1, 0), (2, 1), (3, 1)])).unwrap(),
            "a1\nx2\na3\na4\ny5\na6\na7\ny8\na9\n"
        );
        // The line both put in, taken from either of them, is there once.
        assert_eq!(mix(a, &[x, y], &taking(&[(0, 1)])).unwrap(), format!("top\n{a}"));
        assert_eq!(mix(a, &[x, y], &taking(&[(0, 0)])).unwrap(), format!("top\n{a}"));
        // A part taken from one that has the kept lines there leaves them.
        assert_eq!(mix(a, &[x, y], &taking(&[(1, 1)])).unwrap(), a);
        assert!(mix(a, &[x, y], &taking(&[(4, 0)])).unwrap_err().contains("4 parts that differ, and part 5"));
        assert_ne!(fingerprint(a, &[x, y]), fingerprint(a, &[y, x]));
    }

    #[test]
    fn changes_of_two_others_that_overlap_or_touch_are_one_choice() {
        let a = "a1\na2\na3\na4\na5\n";
        // x changes line 2, y line 3 right under it, and z puts a line in before line 3.
        let x = "a1\nx2\na3\na4\na5\n";
        let y = "a1\na2\ny3\na4\na5\n";
        let z = "a1\na2\nnew\na3\na4\na5\n";
        let found = pieces(a, &[("x", x), ("y", y), ("z", z)]);
        let parts: Vec<&Piece> = found.iter().filter(|piece| matches!(piece, Piece::Part { .. })).collect();
        assert_eq!(parts.len(), 1, "{found:#?}");
        let Piece::Part { a: kept, versions, .. } = parts[0] else { unreachable!() };
        assert_eq!(kept.lines, ["a2", "a3"]);
        // Each has the whole place its own way: its change and the kept lines around it.
        assert_eq!(
            versions.iter().map(|one| (one.by[0].as_str(), one.lines.join(" "))).collect::<Vec<_>>(),
            [("x", "x2 a3".to_string()), ("y", "a2 y3".to_string()), ("z", "a2 new a3".to_string())]
        );
        assert_eq!(mix(a, &[x, y, z], &taking(&[(0, 2)])).unwrap(), z);
        assert_eq!(mix(a, &[x, y, z], &taking(&[(0, 1)])).unwrap(), y);
        // Apart by a line, they are parts of their own and can all be taken.
        let far = "a1\na2\na3\na4\nfar5\n";
        let found = pieces(a, &[("x", x), ("far", far)]);
        assert_eq!(found.iter().filter(|piece| matches!(piece, Piece::Part { .. })).count(), 2);
        assert_eq!(mix(a, &[x, far], &taking(&[(0, 0), (1, 1)])).unwrap(), "a1\nx2\na3\na4\nfar5\n");
        // A file the kept result does not have, against two that differ.
        let found = pieces("", &[("x", "one\n"), ("y", "two\n")]);
        assert_eq!(found.len(), 1);
        assert_eq!(mix("", &["one\n", "two\n"], &taking(&[(0, 1)])).unwrap(), "two\n");
    }

    #[test]
    fn a_pick_is_read_from_its_line_and_the_reasons_from_theirs() {
        let answer = "**PICK:** Claude's result\n\n+ It passes all 3 checks.\n! No test runs two workers.\n- It is short.\nSomething else.";
        let (pick, reasons) = read_pick(answer);
        assert_eq!(pick.as_deref(), Some("Claude"));
        assert_eq!(
            reasons,
            [
                Reason { kind: "for", text: "It passes all 3 checks.".into() },
                Reason { kind: "doubt", text: "No test runs two workers.".into() },
                Reason { kind: "plain", text: "It is short.".into() },
            ]
        );
        assert_eq!(read_pick("Pick: \"Second practice agent\".").0.as_deref(), Some("Second practice agent"));
        assert_eq!(read_pick("I cannot choose.").0, None);
        assert_eq!(read_pick("PICK:").0, None);
    }

    #[test]
    fn the_dependencies_a_file_declares_are_read_by_its_kind() {
        let names = |path: &str, text: &str| declared(path, text).map(|set| set.into_iter().collect::<Vec<_>>());
        assert_eq!(
            names(
                "web/package.json",
                r#"{"scripts":{"build":"vite"},"dependencies":{"react":"1"},"devDependencies":{"vite":"5"}}"#
            ),
            Some(vec!["react".into(), "vite".into()])
        );
        assert_eq!(names("package.json", "{ not json"), None);
        assert_eq!(
            names("composer.json", r#"{"require":{"php":">=8","ext-json":"*","monolog/monolog":"3"}}"#),
            Some(vec!["monolog/monolog".into()])
        );
        let cargo = "[package]\nname = \"x\"\n\n[dependencies]\nserde = \"1\"\ntokio = { version = \"1\" }\nanyhow.workspace = true\n\n[dev-dependencies]\ntempfile = \"3\"\n\n[dependencies.regex]\nversion = \"1\"\n\n[target.'cfg(unix)'.dependencies]\nlibc = \"0.2\"\n";
        assert_eq!(
            names("Cargo.toml", cargo),
            Some(vec![
                "anyhow".into(),
                "libc".into(),
                "regex".into(),
                "serde".into(),
                "tempfile".into(),
                "tokio".into()
            ])
        );
        let pyproject = "[project]\nname = \"api\"\ndependencies = [\n  \"fastapi>=0.110\",\n  \"Redis_Py[hiredis]\",\n]\n\n[project.optional-dependencies]\ndev = [\"pytest\"]\n\n[tool.poetry.dependencies]\npython = \"^3.12\"\nslowapi = \"0.1\"\n";
        assert_eq!(
            names("pyproject.toml", pyproject),
            Some(vec!["fastapi".into(), "pytest".into(), "redis-py".into(), "slowapi".into()])
        );
        let gomod = "module x\n\ngo 1.22\n\nrequire github.com/a/b v1.0.0\n\nrequire (\n\tgithub.com/c/d v1.2.0 // indirect\n)\n";
        assert_eq!(names("go.mod", gomod), Some(vec!["github.com/a/b".into(), "github.com/c/d".into()]));
        assert_eq!(
            names("requirements-dev.txt", "# tools\n-r requirements.txt\nslowapi==0.1.9\nRedis>=5\n"),
            Some(vec!["redis".into(), "slowapi".into()])
        );
        assert_eq!(declares("Gemfile"), Some(false));
        assert_eq!(declares("app/main.py"), None);
        assert_eq!(names("Gemfile", "gem 'rails'"), None);
    }
}
