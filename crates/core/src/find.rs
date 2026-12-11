//! Find in the whole project, and replace what was found.
//!
//! The quick search (`search`) answers "where was that word?" with a handful
//! of lines. This one is the panel of an editor: it takes letter case, whole
//! words and regular expressions, looks only in the files the user names, and
//! says where on each line every match is, so the interface can mark them and
//! replace them.
//!
//! The same files are read as in the quick search: what git ignores is left
//! out, and so are files that are not text or are larger than a megabyte.
//! A query is matched line by line, so a match never runs over a line break.
//!
//! Places on a line are counted the way the editor in the interface counts
//! them: in UTF-16 units from the start of the line, from 0.
//!
//! Everything here reads the disk and blocks. Call it from `spawn_blocking`.

use crate::files;
use crate::marks::Author;
use crate::search::{relative, walker};
use crate::tasks::Manager;
use anyhow::{Result, anyhow, bail};
use ignore::WalkState;
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use regex::{Captures, Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Files larger than this are not searched, as in the quick search.
const MAX_TEXT_BYTES: u64 = 1024 * 1024;
/// A line up to this long is sent whole; the interface trims it to its own width.
const WHOLE_LINE_BYTES: usize = 400;
/// Of a longer line, this many characters are sent around a match.
const PIECE_CHARS: usize = 240;
/// How many of them come before the match, so the eye sees what leads to it.
const LEAD_CHARS: usize = 40;
/// How many matches are sent when the interface does not say.
pub const DEFAULT_LIMIT: usize = 2000;
/// The most matches one answer holds, whatever is asked for.
pub const MAX_LIMIT: usize = 10_000;
/// The most threads that read files at once.
const MAX_READERS: usize = 8;

/// What to look for, as the user set it in the panel.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Query {
    #[serde(rename = "query")]
    pub text: String,
    /// "Limit" does not find "limit".
    pub match_case: bool,
    /// "limit" does not find "limits".
    pub whole_word: bool,
    /// The text is a regular expression.
    pub regex: bool,
    /// Only files that match one of these globs are read. Separated by commas.
    pub include: String,
    /// Files that match one of these globs are not read. Separated by commas.
    pub exclude: String,
}

/// Why a search could not be made: which box holds the mistake, and the mistake in plain words.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Unreadable {
    /// "query", "include" or "exclude".
    pub field: &'static str,
    pub problem: String,
}

/// A line with matches, or a piece of a very long one.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LineFound {
    /// Line number, from 1.
    pub line: usize,
    /// The line, or the piece of it around the matches.
    pub text: String,
    /// Where `text` starts on the line. 0 unless the line was cut.
    pub offset: usize,
    /// The line goes on after `text`.
    pub more: bool,
    /// Every match in `text`, as `[from, to]` on the whole line.
    pub ranges: Vec<[usize; 2]>,
}

/// The matches of one file.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileFound {
    pub path: String,
    /// The fingerprint of the file as it was searched. A replace sends it back,
    /// so a file that changed meanwhile is left alone.
    pub version: String,
    pub lines: Vec<LineFound>,
}

/// What a search found.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Found {
    /// By path, each with its lines from the top.
    pub files: Vec<FileFound>,
    /// How many matches `files` holds.
    pub matches: usize,
    /// There are more matches than were asked for; `files` holds the first ones.
    pub capped: bool,
}

// ----- the newest search of a window -----

/// The number of the newest search each window asked for. A search that is
/// no longer the newest stops reading files: its answer would be thrown away.
#[derive(Default)]
pub struct Newest {
    tickets: Mutex<HashMap<u64, u64>>,
}

impl Newest {
    /// A window asks for a search: every search it asked for before is out of date from now on.
    pub fn take(&self, window: u64) -> u64 {
        let mut tickets = self.tickets.lock().unwrap();
        let ticket = tickets.entry(window).or_insert(0);
        *ticket += 1;
        *ticket
    }

    /// Whether no search was asked for by the window after this one.
    pub fn is_newest(&self, window: u64, ticket: u64) -> bool {
        self.tickets.lock().unwrap().get(&window).is_none_or(|newest| *newest == ticket)
    }

    /// The window is gone.
    pub fn forget(&self, window: u64) {
        self.tickets.lock().unwrap().remove(&window);
    }

    /// Forgets the window when what is given back is dropped: when its connection ends, however it ends.
    pub fn until_gone(&self, window: u64) -> impl Drop + '_ {
        Gone { newest: self, window }
    }
}

struct Gone<'n> {
    newest: &'n Newest,
    window: u64,
}

impl Drop for Gone<'_> {
    fn drop(&mut self) {
        self.newest.forget(self.window);
    }
}

// ----- the query -----

/// A query made ready to be matched against lines.
pub struct Matcher {
    expression: Regex,
    /// The replacement may name what the groups of the expression caught.
    groups: bool,
}

/// Says what is wrong with an expression in a sentence, without the drawing the parser adds.
fn expression_problem(error: &regex::Error) -> String {
    match error {
        regex::Error::Syntax(text) => {
            let reason = text
                .lines()
                .rev()
                .find_map(|line| line.trim().strip_prefix("error: "))
                .unwrap_or("it is not a regular expression");
            format!("This expression cannot be read: {reason}.")
        }
        regex::Error::CompiledTooBig(_) => "This expression is too large to search with.".to_string(),
        _ => "This expression cannot be read.".to_string(),
    }
}

fn is_word(letter: char) -> bool {
    letter.is_alphanumeric() || letter == '_'
}

impl Matcher {
    /// Reads the query. An expression that cannot be read gives the reason in plain words.
    pub fn new(query: &Query) -> Result<Self, Unreadable> {
        let pattern = match (query.regex, query.whole_word) {
            (true, true) => format!(r"\b(?:{})\b", query.text),
            (true, false) => query.text.clone(),
            (false, whole) => {
                // A word ends where letters end. A query that starts or ends with a sign, like
                // "limit(", has no such edge there, and asking for one would never match.
                let edge = |at: Option<char>| if whole && at.is_some_and(is_word) { r"\b" } else { "" };
                let (first, last) = (query.text.chars().next(), query.text.chars().next_back());
                format!("{}{}{}", edge(first), regex::escape(&query.text), edge(last))
            }
        };
        RegexBuilder::new(&pattern)
            .case_insensitive(!query.match_case)
            // The start and the end of an expression are those of a line, whichever way lines end.
            .multi_line(true)
            .crlf(true)
            .build()
            .map(|expression| Self { expression, groups: query.regex })
            .map_err(|error| Unreadable { field: "query", problem: expression_problem(&error) })
    }

    /// Every match on a line, as bytes from its start. A match of no length is no match.
    fn on_line<'l>(&'l self, line: &'l str) -> impl Iterator<Item = Captures<'l>> + 'l {
        self.expression.captures_iter(line).filter(|caught| !caught[0].is_empty())
    }
}

/// The lines of a text with the byte each starts at. A line break is `\n` or `\r\n`.
fn lines_of(text: &str) -> impl Iterator<Item = (usize, usize, &str)> {
    let mut start = 0;
    text.split('\n').enumerate().map(move |(index, raw)| {
        let at = start;
        start += raw.len() + 1;
        (index + 1, at, raw.strip_suffix('\r').unwrap_or(raw))
    })
}

/// How long a piece of text is in the units the editor counts columns in.
fn units(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.encode_utf16().count() }
}

/// The byte `count` characters after `from`, or the end of the line.
fn forward(line: &str, from: usize, count: usize) -> usize {
    line[from..].char_indices().nth(count).map_or(line.len(), |(at, _)| from + at)
}

/// The byte `count` characters before `from`, or the start of the line.
fn back(line: &str, from: usize, count: usize) -> usize {
    if count == 0 {
        return from;
    }
    line[..from].char_indices().rev().nth(count - 1).map_or(0, |(at, _)| at)
}

/// Turns the matches of one line, given in bytes, into what is sent: the line
/// whole, or, for a very long line, a piece around each group of matches.
fn pieces(number: usize, line: &str, found: &[(usize, usize)]) -> Vec<LineFound> {
    // Matches come from left to right, so the columns are counted in one pass: each from the
    // one before it. A piece may start a little before the end of the match before it.
    let mut counted = (0, 0);
    let mut column = |byte: usize| {
        let at = if byte >= counted.0 {
            counted.1 + units(&line[counted.0..byte])
        } else {
            counted.1 - units(&line[byte..counted.0])
        };
        counted = (byte, at);
        at
    };
    if line.len() <= WHOLE_LINE_BYTES {
        let ranges = found.iter().map(|(from, to)| [column(*from), column(*to)]).collect();
        return vec![LineFound { line: number, text: line.to_string(), offset: 0, more: false, ranges }];
    }
    let mut list: Vec<LineFound> = Vec::new();
    let mut piece_end = 0;
    for (from, to) in found {
        // A match that fits in the piece before it is shown there; else a new piece starts a little before it.
        let fits = list.last().is_some() && *to <= piece_end;
        if !fits {
            let start = back(line, *from, LEAD_CHARS);
            piece_end = forward(line, start, PIECE_CHARS);
            list.push(LineFound {
                line: number,
                text: line[start..piece_end].to_string(),
                offset: column(start),
                more: piece_end < line.len(),
                ranges: Vec::new(),
            });
        }
        let range = [column(*from), column(*to)];
        list.last_mut().expect("a piece was just made").ranges.push(range);
    }
    list
}

/// The matches in a text, line by line, and how many they are. No more than `limit` are counted.
fn matches_in(matcher: &Matcher, text: &str, limit: usize) -> (Vec<LineFound>, usize) {
    let mut lines = Vec::new();
    let mut count = 0;
    // Most files hold no match at all, and one look at the whole text tells.
    if limit == 0 || !matcher.expression.is_match(text) {
        return (lines, count);
    }
    for (number, _, line) in lines_of(text) {
        let found: Vec<(usize, usize)> = matcher
            .on_line(line)
            .take(limit - count)
            .map(|caught| caught.get(0).map_or((0, 0), |whole| (whole.start(), whole.end())))
            .collect();
        if found.is_empty() {
            continue;
        }
        count += found.len();
        lines.extend(pieces(number, line, &found));
        if count >= limit {
            break;
        }
    }
    (lines, count)
}

// ----- which files -----

/// The globs typed into one box, one by one. A comma between braces, as in
/// "*.{ts,tsx}", belongs to its glob, and so does one with a backslash before it.
fn globs_typed(typed: &str) -> Vec<&str> {
    let mut globs = Vec::new();
    let (mut start, mut depth, mut escaped) = (0, 0usize, false);
    for (at, sign) in typed.char_indices() {
        match sign {
            _ if escaped => {}
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ',' if depth == 0 => {
                globs.push(&typed[start..at]);
                start = at + 1;
            }
            _ => {}
        }
        escaped = sign == '\\' && !escaped;
    }
    globs.push(&typed[start..]);
    globs.into_iter().map(str::trim).filter(|glob| !glob.is_empty()).collect()
}

/// The globs of one box.
fn globs(field: &'static str, typed: &str) -> Result<Option<Gitignore>, Unreadable> {
    // A glob is read the way a line of `.gitignore` is: "*.ts" anywhere, "src/**" from the top.
    let mut builder = GitignoreBuilder::new("");
    let mut any = false;
    for glob in globs_typed(typed) {
        // "./src" is the folder at the top, not any folder called "src".
        let glob = glob.strip_prefix("./").map_or(glob.to_string(), |rest| format!("/{rest}"));
        builder.add_line(None, &glob).map_err(|_| Unreadable {
            field,
            problem: format!("\u{201c}{glob}\u{201d} is not a pattern of file names. Write it like src/**, *.ts."),
        })?;
        any = true;
    }
    if !any {
        return Ok(None);
    }
    builder.build().map(Some).map_err(|_| Unreadable {
        field,
        problem: "These patterns of file names cannot be read. Write them like src/**, *.ts.".to_string(),
    })
}

/// Which files the user wants read.
struct Wanted {
    include: Option<Gitignore>,
    exclude: Option<Gitignore>,
}

impl Wanted {
    fn new(query: &Query) -> Result<Self, Unreadable> {
        Ok(Self { include: globs("include", &query.include)?, exclude: globs("exclude", &query.exclude)? })
    }

    fn reads(&self, file: &str) -> bool {
        let named = |globs: &Gitignore| globs.matched_path_or_any_parents(file, false).is_ignore();
        self.include.as_ref().is_none_or(named) && !self.exclude.as_ref().is_some_and(named)
    }
}

/// The files to read under `root`, by path.
fn files_to_read(root: &Path, wanted: &Wanted) -> Vec<(String, PathBuf)> {
    let found = Mutex::new(Vec::new());
    let mut builder = walker(root);
    let top = root.to_path_buf();
    // This takes the place of the filter the walker came with, so git's own folder is named again.
    let walks_into = {
        let exclude = wanted.exclude.clone();
        move |entry: &ignore::DirEntry| {
            if entry.file_name() == ".git" {
                return false;
            }
            let folder = entry.file_type().is_some_and(|kind| kind.is_dir());
            let Some(globs) = exclude.as_ref().filter(|_| folder && entry.depth() > 0) else { return true };
            !globs.matched(relative(&top, entry.path()), true).is_ignore()
        }
    };
    builder.filter_entry(walks_into);
    builder.build_parallel().run(|| {
        Box::new(|entry| {
            let Ok(entry) = entry else { return WalkState::Continue };
            if !entry.file_type().is_some_and(|kind| kind.is_file()) {
                return WalkState::Continue;
            }
            let path = relative(root, entry.path());
            if wanted.reads(&path) && entry.metadata().is_ok_and(|meta| meta.len() <= MAX_TEXT_BYTES) {
                found.lock().unwrap().push((path, entry.into_path()));
            }
            WalkState::Continue
        })
    });
    let mut files = found.into_inner().unwrap();
    files.sort();
    files
}

/// The text of a file as it is searched, with its fingerprint. `None` for what is not text.
fn text_of(path: &Path) -> Option<(String, String)> {
    let bytes = std::fs::read(path).ok()?;
    // A zero byte near the start means this is not text.
    if bytes.iter().take(8000).any(|byte| *byte == 0) {
        return None;
    }
    let version = files::version_of(&bytes);
    String::from_utf8(bytes).ok().map(|text| (text, version))
}

/// Finds `query` in the files under `root`.
///
/// No more than `limit` matches are sent back: the first ones, by path and
/// line, the same ones every time. `live` is asked now and then whether the
/// answer is still wanted; when it is not, the search stops and gives `None`.
pub fn find(
    root: &Path,
    query: &Query,
    limit: usize,
    live: &(dyn Fn() -> bool + Sync),
) -> Result<Option<Found>, Unreadable> {
    if query.text.is_empty() {
        return Ok(Some(Found::default()));
    }
    let matcher = Matcher::new(query)?;
    let wanted = Wanted::new(query)?;
    let files = files_to_read(root, &wanted);

    // The files are handed out in the order of their paths, and one that is taken is read to its
    // end. So when enough is found, every file before the last one taken has been read whole,
    // and the first `limit` matches are the same whichever thread was quicker.
    let next = AtomicUsize::new(0);
    let count = AtomicUsize::new(0);
    let found: Mutex<Vec<(usize, FileFound, usize)>> = Mutex::new(Vec::new());
    let readers = std::thread::available_parallelism().map_or(2, |n| n.get()).min(MAX_READERS).min(files.len().max(1));
    std::thread::scope(|scope| {
        for _ in 0..readers {
            scope.spawn(|| {
                // One match more than asked for is looked for: it tells "exactly that many" from "more".
                while count.load(Ordering::Relaxed) <= limit && live() {
                    let index = next.fetch_add(1, Ordering::Relaxed);
                    let Some((path, full)) = files.get(index) else { break };
                    let Some((text, version)) = text_of(full) else { continue };
                    let (lines, matches) = matches_in(&matcher, &text, limit + 1);
                    if matches > 0 {
                        count.fetch_add(matches, Ordering::Relaxed);
                        found.lock().unwrap().push((index, FileFound { path: path.clone(), version, lines }, matches));
                    }
                }
            });
        }
    });
    if !live() {
        return Ok(None);
    }

    let mut found = found.into_inner().unwrap();
    found.sort_by_key(|(index, ..)| *index);
    let total: usize = found.iter().map(|(.., matches)| matches).sum();
    let mut answer = Found { files: Vec::new(), matches: 0, capped: total > limit };
    for (_, mut file, matches) in found {
        let room = limit - answer.matches;
        if room == 0 {
            break;
        }
        if matches > room {
            cut_to(&mut file.lines, room);
        }
        answer.matches += matches.min(room);
        answer.files.push(file);
    }
    Ok(Some(answer))
}

/// Keeps the first `room` matches of a file's lines.
fn cut_to(lines: &mut Vec<LineFound>, mut room: usize) {
    lines.retain_mut(|line| {
        line.ranges.truncate(room);
        room -= line.ranges.len();
        !line.ranges.is_empty()
    });
}

// ----- replacing -----

/// One match to replace: where the search found it.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq, Hash)]
pub struct Place {
    /// Line number, from 1.
    pub line: usize,
    pub from: usize,
    pub to: usize,
}

/// The matches to replace in one file, and the fingerprint the file had when they were found.
#[derive(Debug, Clone, Deserialize)]
pub struct FileToChange {
    pub path: String,
    pub version: String,
    pub matches: Vec<Place>,
}

/// What became of one file of a replace.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChanged {
    pub path: String,
    /// How many matches were replaced. 0 when the file was left as it is.
    pub replaced: usize,
    /// The fingerprint of the file as it is now, when it was written.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Why the file was left as it is.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// What one match is replaced with.
///
/// For plain text that is the replacement as typed. For an expression, `$1`
/// is what its first group caught (`$0` or `$&` the whole match, `${name}` a
/// named group, `$$` a dollar sign), and `\n` and `\t` are a line break and a tab.
fn replacement_for(typed: &str, caught: &Captures, matcher: &Matcher, line_break: &str) -> String {
    if !matcher.groups {
        return typed.to_string();
    }
    let group = |index: usize| caught.get(index).map_or("", |part| part.as_str());
    let mut out = String::with_capacity(typed.len());
    let mut rest = typed;
    while let Some(at) = rest.find(['$', '\\']) {
        out.push_str(&rest[..at]);
        let sign = &rest[at..at + 1];
        let after = &rest[at + 1..];
        // How much of `after` belongs to the sign, and what stands in its place. `None`: the sign is just a sign.
        let read: Option<(usize, String)> = match (sign, after.chars().next()) {
            ("\\", Some('n')) => Some((1, line_break.to_string())),
            ("\\", Some('t')) => Some((1, "\t".to_string())),
            ("\\", Some('\\')) => Some((1, "\\".to_string())),
            ("$", Some('$')) => Some((1, "$".to_string())),
            ("$", Some('&')) => Some((1, group(0).to_string())),
            ("$", Some('{')) => after.find('}').and_then(|end| {
                let name = &after[1..end];
                // A name the expression does not have is left as typed: it is more likely text than a mistake.
                let part = match name.parse::<usize>() {
                    Ok(index) if index < caught.len() => caught.get(index),
                    Err(_) if matcher.expression.capture_names().flatten().any(|known| known == name) => {
                        caught.name(name)
                    }
                    _ => return None,
                };
                Some((end + 1, part.map_or("", |found| found.as_str()).to_string()))
            }),
            ("$", Some(digit)) if digit.is_ascii_digit() => {
                // "$12" is group 12 when there is one, else group 1 followed by a "2".
                let digits = after.bytes().take(2).take_while(u8::is_ascii_digit).count();
                (1..=digits).rev().find_map(|length| {
                    let index: usize = after[..length].parse().ok()?;
                    (index < caught.len()).then(|| (length, group(index).to_string()))
                })
            }
            _ => None,
        };
        match read {
            Some((length, text)) => {
                out.push_str(&text);
                rest = &after[length..];
            }
            None => {
                out.push_str(sign);
                rest = after;
            }
        }
    }
    out.push_str(rest);
    out
}

/// The text with the named matches replaced. Every one of them has to be
/// where the search found it; if one is not, nothing is replaced and the reason is given.
pub fn rewrite(matcher: &Matcher, text: &str, replacement: &str, places: &[Place]) -> Result<String, String> {
    let mut by_line: HashMap<usize, Vec<(usize, usize)>> = HashMap::new();
    for place in places {
        by_line.entry(place.line).or_default().push((place.from, place.to));
    }
    let line_break = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut out = String::with_capacity(text.len());
    let mut copied = 0;
    let mut replaced = 0;
    for (number, start, line) in lines_of(text) {
        let Some(wanted) = by_line.get(&number) else { continue };
        let mut counted = (0, 0);
        for caught in matcher.on_line(line) {
            let whole = caught.get(0).expect("a match has a whole");
            let from = counted.1 + units(&line[counted.0..whole.start()]);
            let to = from + units(whole.as_str());
            counted = (whole.end(), to);
            if !wanted.contains(&(from, to)) {
                continue;
            }
            out.push_str(&text[copied..start + whole.start()]);
            out.push_str(&replacement_for(replacement, &caught, matcher, line_break));
            copied = start + whole.end();
            replaced += 1;
        }
    }
    let asked: std::collections::HashSet<&Place> = places.iter().collect();
    if replaced != asked.len() {
        return Err("What was found in it is no longer there. Search again.".to_string());
    }
    out.push_str(&text[copied..]);
    Ok(out)
}

impl Manager {
    /// Replaces matches of `query` in files of a task, each file written once.
    ///
    /// A file is left as it is, with the reason, when it is not what the
    /// search read: it changed, is gone, or no longer holds a match where one
    /// was found. The edits are the user's own, like a save from the editor:
    /// a checkpoint is taken first, the lines count as the user's, and the
    /// agent is told with the next message.
    pub fn replace_found(
        &self,
        task_id: &str,
        query: &Query,
        replacement: &str,
        wanted: &[FileToChange],
    ) -> Result<Value> {
        let root = self.cwd(task_id)?;
        let matcher = Matcher::new(query).map_err(|unreadable| anyhow!(unreadable.problem))?;
        if query.text.is_empty() {
            bail!("There is nothing to replace: the search is empty");
        }
        let mut checkpointed = false;
        let mut written = Vec::new();
        let mut done = Vec::new();
        for file in wanted {
            let outcome = (|| -> Result<(String, usize, String)> {
                let path = crate::review::relative_to(&root, &file.path)
                    .ok_or_else(|| anyhow!("It is outside the task's folder."))?;
                let full = files::resolve(&root, &path).map_err(|_| anyhow!("It is no longer there."))?;
                let bytes = std::fs::read(&full).map_err(|_| anyhow!("It could not be read."))?;
                if files::version_of(&bytes) != file.version {
                    bail!("It changed since the search. Search again.");
                }
                let before = String::from_utf8(bytes).map_err(|_| anyhow!("It is not a text file."))?;
                if file.matches.is_empty() {
                    bail!("Nothing in it was named to replace.");
                }
                let after = rewrite(&matcher, &before, replacement, &file.matches).map_err(|reason| anyhow!(reason))?;
                // The code before a run of edits by hand: a point to look back at.
                if !checkpointed {
                    self.checkpoint_before_edit(task_id);
                    checkpointed = true;
                }
                // Whatever changed in the file before this is credited first, so only the replaced lines become the user's.
                let _ = self.observe(task_id, &path, self.acting_now(task_id), None);
                // Written over the file that is there: its line endings, and whatever else it
                // holds outside the matches, stay byte for byte.
                std::fs::write(&full, &after).map_err(|error| anyhow!("It could not be written: {error}."))?;
                let _ = self.observe(task_id, &path, Author::You, Some(Some(before)));
                self.note_manual_edit(task_id, &path);
                let replaced = file.matches.iter().collect::<std::collections::HashSet<_>>().len();
                Ok((path, replaced, files::version_of(after.as_bytes())))
            })();
            done.push(match outcome {
                Ok((path, replaced, version)) => {
                    written.push(path.clone());
                    FileChanged { path, replaced, version: Some(version), problem: None }
                }
                Err(reason) => FileChanged {
                    path: file.path.clone(),
                    replaced: 0,
                    version: None,
                    problem: Some(reason.to_string()),
                },
            });
        }
        // Every window reads the files again: an open editor shows the new text, the Changes view the new lines.
        self.announce_review(task_id, &written);
        if !written.is_empty() {
            self.broadcast("git.changed", json!({ "taskId": task_id }));
        }
        let replaced: usize = done.iter().map(|file| file.replaced).sum();
        Ok(json!({ "files": done, "replaced": replaced, "fileCount": written.len() }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-find-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src/middleware")).unwrap();
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::create_dir_all(dir.join("node_modules/pkg")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        std::fs::write(dir.join(".gitignore"), "node_modules/\n").unwrap();
        std::fs::write(dir.join(".git/config"), "limit\n").unwrap();
        std::fs::write(
            dir.join("src/middleware/rateLimit.ts"),
            "export const LIMIT = 5;\n// the limit, and the limits of the limit\n",
        )
        .unwrap();
        std::fs::write(dir.join("config/limits.ts"), "export const limits = { login: 5 };\n").unwrap();
        std::fs::write(dir.join("node_modules/pkg/limit.js"), "limit\n").unwrap();
        std::fs::write(dir.join("README.md"), "Nothing here.\n").unwrap();
        std::fs::write(dir.join("logo.bin"), [0u8, 1, 2, b'l', b'i', b'm', b'i', b't']).unwrap();
        dir
    }

    fn query(text: &str) -> Query {
        Query { text: text.to_string(), ..Query::default() }
    }

    fn found(root: &Path, query: &Query) -> Found {
        find(root, query, DEFAULT_LIMIT, &|| true).unwrap().unwrap()
    }

    /// Every match as (path, line, from, to).
    fn places(found: &Found) -> Vec<(&str, usize, usize, usize)> {
        found
            .files
            .iter()
            .flat_map(|file| {
                file.lines
                    .iter()
                    .flat_map(move |line| line.ranges.iter().map(move |r| (file.path.as_str(), line.line, r[0], r[1])))
            })
            .collect()
    }

    #[test]
    fn finds_every_match_of_a_line_in_any_case_and_skips_binary_and_ignored_files() {
        let root = sandbox("plain");
        let all = found(&root, &query("limit"));
        assert_eq!(
            places(&all),
            vec![
                ("config/limits.ts", 1, 13, 18),
                ("src/middleware/rateLimit.ts", 1, 13, 18),
                ("src/middleware/rateLimit.ts", 2, 7, 12),
                ("src/middleware/rateLimit.ts", 2, 22, 27),
                ("src/middleware/rateLimit.ts", 2, 36, 41),
            ]
        );
        assert_eq!((all.matches, all.capped), (5, false));
        assert_eq!(all.files[1].lines[1].text, "// the limit, and the limits of the limit");
        assert_eq!(all.files[0].version, files::version_of(b"export const limits = { login: 5 };\n"));
        // Nothing asked for is nothing found, and no mistake.
        assert_eq!(found(&root, &query("")), Found::default());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn letter_case_whole_words_and_expressions_narrow_what_is_found() {
        let root = sandbox("options");
        let case = found(&root, &Query { match_case: true, ..query("LIMIT") });
        assert_eq!(places(&case), vec![("src/middleware/rateLimit.ts", 1, 13, 18)]);

        // "limits" is not the word "limit".
        let word = found(&root, &Query { whole_word: true, ..query("limit") });
        assert_eq!(
            places(&word),
            vec![
                ("src/middleware/rateLimit.ts", 1, 13, 18),
                ("src/middleware/rateLimit.ts", 2, 7, 12),
                ("src/middleware/rateLimit.ts", 2, 36, 41),
            ]
        );
        // A query that ends with a sign has no edge of a word there to ask for.
        let sign = found(&root, &Query { whole_word: true, ..query("limits =") });
        assert_eq!(places(&sign), vec![("config/limits.ts", 1, 13, 21)]);

        let expression = found(&root, &Query { regex: true, match_case: true, ..query(r"limits?\b") });
        assert_eq!(expression.matches, 4);
        // The start and the end of an expression are those of a line.
        let whole_line = found(&root, &Query { regex: true, ..query("^Nothing here.$") });
        assert_eq!(places(&whole_line), vec![("README.md", 1, 0, 13)]);
        // Without "expression" the same signs are just signs.
        assert_eq!(found(&root, &query(r"limits?\b")).matches, 0);
        // An expression that matches nothing at all is not found on every line.
        assert_eq!(found(&root, &Query { regex: true, ..query("q*") }).matches, 0);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_expression_that_cannot_be_read_says_why_in_a_sentence() {
        let root = sandbox("unreadable");
        let refused = find(&root, &Query { regex: true, ..query("limit(") }, 10, &|| true).unwrap_err();
        assert_eq!(refused.field, "query");
        assert_eq!(refused.problem, "This expression cannot be read: unclosed group.");
        // As plain text the same query is fine.
        assert!(find(&root, &query("limit("), 10, &|| true).is_ok());

        let glob = find(&root, &Query { include: "src/{a".into(), ..query("limit") }, 10, &|| true).unwrap_err();
        assert_eq!(glob.field, "include");
        assert!(glob.problem.contains("src/{a") && glob.problem.contains("src/**, *.ts"), "{}", glob.problem);
        let glob = find(&root, &Query { exclude: "*.ts, {".into(), ..query("limit") }, 10, &|| true).unwrap_err();
        assert_eq!(glob.field, "exclude");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_the_named_files_are_read() {
        let root = sandbox("globs");
        std::fs::create_dir_all(root.join("docs/src")).unwrap();
        std::fs::write(root.join("docs/src/notes.md"), "the limit\n").unwrap();
        let paths = |include: &str, exclude: &str| -> Vec<String> {
            let asked = Query { include: include.into(), exclude: exclude.into(), ..query("limit") };
            found(&root, &asked).files.into_iter().map(|file| file.path).collect()
        };
        assert_eq!(paths("", ""), vec!["config/limits.ts", "docs/src/notes.md", "src/middleware/rateLimit.ts"]);
        assert_eq!(paths("*.md", ""), vec!["docs/src/notes.md"]);
        assert_eq!(paths("src/**, config", ""), vec!["config/limits.ts", "src/middleware/rateLimit.ts"]);
        // A bare name is any folder or file of that name; "./" pins it to the top.
        assert_eq!(paths("src", ""), vec!["docs/src/notes.md", "src/middleware/rateLimit.ts"]);
        assert_eq!(paths("./src", ""), vec!["src/middleware/rateLimit.ts"]);
        assert_eq!(paths("src/middleware", ""), vec!["src/middleware/rateLimit.ts"]);
        assert_eq!(paths("", "*.ts"), vec!["docs/src/notes.md"]);
        assert_eq!(paths("", "docs, config/**"), vec!["src/middleware/rateLimit.ts"]);
        assert_eq!(paths("*.ts", "src"), vec!["config/limits.ts"]);
        // A comma between braces belongs to the glob.
        assert_eq!(paths("*.{md,json}, config", ""), vec!["config/limits.ts", "docs/src/notes.md"]);
        // Signs of a glob that are part of a name have a backslash before them, as the interface writes them.
        std::fs::create_dir_all(root.join("app/[id], draft")).unwrap();
        std::fs::write(root.join("app/[id], draft/page.ts"), "limit\n").unwrap();
        std::fs::write(root.join("app/i.ts"), "limit\n").unwrap();
        assert_eq!(paths(r"./app/\[id\]\, draft, *.md", ""), vec!["app/[id], draft/page.ts", "docs/src/notes.md"]);
        // What git ignores stays out, also when it is named.
        assert_eq!(paths("node_modules/**", ""), Vec::<String>::new());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn no_more_than_the_limit_is_sent_and_always_the_first_ones() {
        let root = sandbox("limit");
        for n in 0..40 {
            std::fs::write(root.join(format!("src/file{n:02}.ts")), "limit limit\nlimit\n").unwrap();
        }
        let first = find(&root, &query("limit"), 7, &|| true).unwrap().unwrap();
        assert!(first.capped);
        assert_eq!(first.matches, 7);
        assert_eq!(
            places(&first),
            vec![
                ("config/limits.ts", 1, 13, 18),
                ("src/file00.ts", 1, 0, 5),
                ("src/file00.ts", 1, 6, 11),
                ("src/file00.ts", 2, 0, 5),
                ("src/file01.ts", 1, 0, 5),
                ("src/file01.ts", 1, 6, 11),
                ("src/file01.ts", 2, 0, 5),
            ]
        );
        for _ in 0..5 {
            assert_eq!(find(&root, &query("limit"), 7, &|| true).unwrap().unwrap(), first);
        }
        // A limit that cuts a line in two keeps the matches before the cut.
        let cut = find(&root, &query("limit"), 2, &|| true).unwrap().unwrap();
        assert_eq!(places(&cut), vec![("config/limits.ts", 1, 13, 18), ("src/file00.ts", 1, 0, 5)]);
        // Exactly as many as there are is not "more than".
        let exact = find(&root, &Query { include: "config".into(), ..query("limit") }, 1, &|| true).unwrap().unwrap();
        assert_eq!((exact.matches, exact.capped), (1, false));
        // A search nobody waits for any more gives nothing.
        assert_eq!(find(&root, &query("limit"), 7, &|| false).unwrap(), None);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn places_are_counted_the_way_the_editor_counts_them() {
        // "ё" is one unit, the emoji two; in bytes they are two and four.
        let line = "// ёж 🦔 limit";
        let asked = Matcher::new(&query("limit")).unwrap();
        let (lines, count) = matches_in(&asked, &format!("first\r\n{line}\r\nlast"), 10);
        assert_eq!(count, 1);
        assert_eq!((lines[0].line, lines[0].text.as_str(), lines[0].ranges.clone()), (2, line, vec![[9, 14]]));
    }

    #[test]
    fn a_very_long_line_is_sent_as_pieces_around_its_matches() {
        let line = format!("{}limit and limit{}limit{}", "a".repeat(1000), "é".repeat(1000), "b".repeat(1000));
        let asked = Matcher::new(&Query { match_case: true, ..query("limit") }).unwrap();
        let (lines, count) = matches_in(&asked, &line, 10);
        assert_eq!(count, 3);
        // The first two are close enough for one piece; the third has a piece of its own.
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].ranges, vec![[1000, 1005], [1010, 1015]]);
        assert_eq!(lines[1].ranges, vec![[2015, 2020]]);
        for piece in &lines {
            assert_eq!(piece.line, 1);
            assert!(piece.more && piece.offset > 0);
            assert_eq!(piece.text.chars().count(), PIECE_CHARS);
            let units: Vec<u16> = piece.text.encode_utf16().collect();
            for [from, to] in &piece.ranges {
                let shown = String::from_utf16(&units[from - piece.offset..to - piece.offset]).unwrap();
                assert_eq!(shown, "limit");
            }
        }
        assert_eq!(lines[0].offset, 1000 - LEAD_CHARS);
    }

    #[test]
    fn the_named_matches_are_replaced_and_the_rest_of_the_file_stays_byte_for_byte() {
        let text = "\u{feff}const limit = 5;\r\n// the limit of limits\r\nlimit\r\n";
        let asked = Matcher::new(&Query { whole_word: true, ..query("limit") }).unwrap();
        let one = rewrite(&asked, text, "cap", &[Place { line: 2, from: 7, to: 12 }]).unwrap();
        assert_eq!(one, "\u{feff}const limit = 5;\r\n// the cap of limits\r\nlimit\r\n");
        let all =
            [Place { line: 1, from: 7, to: 12 }, Place { line: 2, from: 7, to: 12 }, Place { line: 3, from: 0, to: 5 }];
        assert_eq!(
            rewrite(&asked, text, "$1", &all).unwrap(),
            "\u{feff}const $1 = 5;\r\n// the $1 of limits\r\n$1\r\n",
            "for plain text the replacement is taken as typed"
        );
        // A match that is not where it was found: nothing is replaced.
        for gone in
            [Place { line: 2, from: 8, to: 13 }, Place { line: 9, from: 0, to: 5 }, Place { line: 2, from: 16, to: 21 }]
        {
            let refused = rewrite(&asked, text, "cap", &[all[0], gone]).unwrap_err();
            assert!(refused.contains("no longer there"), "{refused}");
        }
    }

    #[test]
    fn an_expression_puts_what_its_groups_caught_into_the_replacement() {
        let text = "let a = get(x);\r\nlet bee = get(why);\r\n";
        let asked = Matcher::new(&Query { regex: true, ..query(r"let (\w+) = get\((?<arg>\w+)\)") }).unwrap();
        let both = [Place { line: 1, from: 0, to: 14 }, Place { line: 2, from: 0, to: 18 }];
        let out = |replacement: &str| rewrite(&asked, text, replacement, &both).unwrap();
        assert_eq!(out("const $1 = read($2)"), "const a = read(x);\r\nconst bee = read(why);\r\n");
        assert_eq!(out("${arg}: $1s"), "x: as;\r\nwhy: bees;\r\n");
        assert_eq!(
            out("[$&] [$0]"),
            "[let a = get(x)] [let a = get(x)];\r\n[let bee = get(why)] [let bee = get(why)];\r\n"
        );
        // There is no group 21: "$21" is group 2 and a "1". A dollar sign that names nothing is a dollar sign.
        assert_eq!(out("$21 $$1 $9 $ ${no}"), "x1 $1 $9 $ ${no};\r\nwhy1 $1 $9 $ ${no};\r\n");
        // A line break is written the way the file writes its own.
        assert_eq!(out(r"$1\n\t$2\\n"), "a\r\n\tx\\n;\r\nbee\r\n\twhy\\n;\r\n");
    }

    #[test]
    fn the_newest_search_of_a_window_is_the_only_one_still_wanted() {
        let newest = Newest::default();
        let first = newest.take(1);
        let other_window = newest.take(2);
        assert!(newest.is_newest(1, first) && newest.is_newest(2, other_window));
        let second = newest.take(1);
        assert!(!newest.is_newest(1, first) && newest.is_newest(1, second));
        assert!(newest.is_newest(2, other_window), "another window's search goes on");
        drop(newest.until_gone(1));
        assert!(newest.is_newest(1, first), "nothing is kept of a window that is gone");
    }
}
