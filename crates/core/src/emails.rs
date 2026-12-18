//! The emails of a project in the Preview.
//!
//! An email is a page nobody opens in a browser: it is read in a mail client,
//! in a narrow column, often in the dark and often with its pictures held
//! back. Its preview is the template itself, shown at a few widths in light
//! and in dark, with what mail clients are known to do to it said beside it.
//!
//! The templates are found by the files a project keeps: HTML and the files
//! of the usual template languages in a place whose name says mail
//! (`emails/`, `app/views/user_mailer/`, `password_reset_email.html`), and
//! any MJML file. One is read as it is written: what a template language
//! fills in when the message is sent stays as it stands, and is listed. MJML
//! is not HTML yet; it becomes HTML through the project's own `mjml`, when the
//! project has it installed. Nothing else is run, and nothing is ever sent.
//!
//! Beside the template as it is written stands the message as a reader gets
//! it: the same template with values put where it fills something in (see
//! `fill`). The values are the user's, kept for the project.

pub mod fill;

use crate::gitops;
use crate::server::AppState;
use crate::tools;
use anyhow::{Result, anyhow, bail};
use base64::Engine;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsString;
use std::ops::Range;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

/// How many files of a project are looked at, and how many templates are listed.
const MOST_FILES: usize = 6000;
const MOST_TEMPLATES: usize = 300;
/// The longest template that is read.
const MAX_TEMPLATE: u64 = 2 * 1024 * 1024;
/// The largest picture of the project that is put into the page, and how much of them in all.
const MAX_PICTURE: u64 = 2 * 1024 * 1024;
const MAX_PICTURES: usize = 8 * 1024 * 1024;
/// How long the project's `mjml` may take over one file.
const MJML_LIMIT: Duration = Duration::from_secs(30);
/// Gmail shows this much of a message and hides the rest behind a link.
const CLIPPED_AT: usize = 102 * 1024;
/// How many of the places a template fills in are listed.
const MOST_PLACES: usize = 40;
/// How many of the elements a note is about are pointed out in the template, and how much of a line is shown.
const MOST_SPOTS: usize = 20;
const SPOT_CHARS: usize = 160;
/// How long a value the user gives may be, and how many are kept for a project.
const MAX_VALUE: usize = 20_000;
const MOST_VALUES: usize = 500;

/// The endings of the files a template of a message is written in, HTML first.
const ENDINGS: [&str; 18] = [
    ".html",
    ".htm",
    ".mjml",
    ".hbs",
    ".handlebars",
    ".mustache",
    ".liquid",
    ".njk",
    ".ejs",
    ".twig",
    ".jinja",
    ".jinja2",
    ".html.j2",
    ".html.erb",
    ".html.eex",
    ".html.heex",
    ".blade.php",
    ".gohtml",
];

/// Whether a file of a project is the template of an email, by its name and place alone.
pub fn is_email(path: &str) -> bool {
    let lower = path.to_lowercase();
    if !ENDINGS.iter().any(|ending| lower.ends_with(ending)) {
        return false;
    }
    let apart = lower.split('/').any(|part| matches!(part, "node_modules" | "vendor"));
    // MJML is written for nothing else. Any other is one when its place or its name says mail:
    // "emails", "mailers", "user_mailer", "welcome_email.html".
    !apart && (lower.ends_with(".mjml") || lower.split('/').any(|part| part.contains("mail")))
}

/// The files of a project that are templates of emails, by name.
fn candidates(root: &Path) -> Vec<String> {
    let walk = ignore::WalkBuilder::new(root).hidden(true).max_depth(Some(12)).build();
    let mut found: Vec<String> = walk
        .flatten()
        .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))
        .take(MOST_FILES)
        .filter_map(|entry| {
            let inside = entry.path().strip_prefix(root).ok()?;
            Some(inside.to_string_lossy().replace('\\', "/"))
        })
        .filter(|path| is_email(path))
        .collect();
    found.sort();
    found
}

/// Whether a project has any template of an email.
pub fn has_any(root: &Path) -> bool {
    !candidates(root).is_empty()
}

/// A template as the list shows it.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Template {
    pub path: String,
    /// "mjml" for a file that has to be made into HTML first, "html" for any other.
    pub kind: &'static str,
    /// "added" or "modified" when the task touched it.
    pub change: Option<&'static str>,
}

fn kind_of(path: &str) -> &'static str {
    if path.to_lowercase().ends_with(".mjml") { "mjml" } else { "html" }
}

/// The templates of a project, the ones the task touched first. `start` is where the task's branch
/// left its base, when that is known.
pub fn list(root: &Path, start: Option<&str>) -> Result<(Vec<Template>, usize)> {
    let touched = match start {
        Some(start) => gitops::changed_since(root, start)?,
        None => Vec::new(),
    };
    let change = |path: &str| {
        touched.iter().find(|(one, change)| one == path && *change != "deleted").map(|(_, change)| *change)
    };
    let mut found: Vec<Template> = candidates(root)
        .into_iter()
        .map(|path| Template { kind: kind_of(&path), change: change(&path), path })
        .collect();
    found.sort_by(|a, b| (a.change.is_none(), &a.path).cmp(&(b.change.is_none(), &b.path)));
    let more = found.len().saturating_sub(MOST_TEMPLATES);
    found.truncate(MOST_TEMPLATES);
    Ok((found, more))
}

// ---------- reading the HTML of a message ----------

/// One opening tag of a page: where it stands, its name, and each of its attributes with where its
/// value stands.
#[derive(Debug)]
struct Tag {
    /// From its `<` to its `>`.
    at: Range<usize>,
    name: String,
    attrs: Vec<(String, Range<usize>)>,
}

impl Tag {
    fn value<'a>(&self, html: &'a str, name: &str) -> Option<&'a str> {
        self.attrs.iter().find(|(one, _)| one == name).map(|(_, at)| &html[at.clone()])
    }

    fn has(&self, name: &str) -> bool {
        self.attrs.iter().any(|(one, _)| one == name)
    }
}

/// The opening tags of a page, in order. Comments are passed over, and so is what stands inside
/// `<style>` and `<script>`, where a `<` is not the start of a tag. Read by eye, not by a
/// browser's rules: a page that is broken is read as far as it makes sense.
fn tags(html: &str) -> Vec<Tag> {
    let bytes = html.as_bytes();
    let mut found = Vec::new();
    let mut at = 0;
    while let Some(open) = html[at..].find('<').map(|next| at + next) {
        if html[open..].starts_with("<!--") {
            at = html[open..].find("-->").map_or(html.len(), |end| open + end + 3);
            continue;
        }
        let mut cursor = open + 1;
        let start = cursor;
        while cursor < bytes.len() && (bytes[cursor].is_ascii_alphanumeric() || b":-".contains(&bytes[cursor])) {
            cursor += 1;
        }
        if cursor == start || !bytes[start].is_ascii_alphabetic() {
            at = open + 1;
            continue;
        }
        let name = html[start..cursor].to_ascii_lowercase();
        let mut attrs = Vec::new();
        loop {
            while cursor < bytes.len() && (bytes[cursor].is_ascii_whitespace() || bytes[cursor] == b'/') {
                cursor += 1;
            }
            if cursor >= bytes.len() || bytes[cursor] == b'>' {
                break;
            }
            let from = cursor;
            while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() && !b"=>".contains(&bytes[cursor]) {
                cursor += 1;
            }
            let attr = html[from..cursor].to_ascii_lowercase();
            if attr.is_empty() {
                // A sign no attribute begins with: passed over.
                cursor += 1;
                continue;
            }
            while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                cursor += 1;
            }
            let mut value = cursor..cursor;
            if cursor < bytes.len() && bytes[cursor] == b'=' {
                cursor += 1;
                while cursor < bytes.len() && bytes[cursor].is_ascii_whitespace() {
                    cursor += 1;
                }
                if cursor < bytes.len() && (bytes[cursor] == b'"' || bytes[cursor] == b'\'') {
                    let quote = bytes[cursor];
                    let begin = cursor + 1;
                    let end = bytes[begin..].iter().position(|byte| *byte == quote).map_or(bytes.len(), |n| begin + n);
                    value = begin..end;
                    cursor = (end + 1).min(bytes.len());
                } else {
                    let begin = cursor;
                    while cursor < bytes.len() && !bytes[cursor].is_ascii_whitespace() && bytes[cursor] != b'>' {
                        cursor += 1;
                    }
                    value = begin..cursor;
                }
            }
            attrs.push((attr, value));
        }
        let whole = open..(cursor + 1).min(html.len());
        at = (cursor + 1).min(html.len());
        if name == "style" || name == "script" {
            let close = format!("</{name}");
            let rest = html[at..].to_ascii_lowercase();
            at = rest.find(&close).map_or(html.len(), |end| at + end);
        }
        found.push(Tag { at: whole, name, attrs });
    }
    found
}

/// Whether the address of a picture is filled in when the message is sent, not written here.
fn is_filled_in(address: &str) -> bool {
    ["{{", "{%", "<%", "${", "*|", "@{"].iter().any(|mark| address.contains(mark))
}

/// Whether the address of a picture names a file, not a place on the net or a part of the message.
fn is_a_path(address: &str) -> bool {
    let lower = address.trim().to_ascii_lowercase();
    let elsewhere = ["http:", "https:", "//", "data:", "cid:", "mailto:", "#"];
    !lower.is_empty() && !elsewhere.iter().any(|start| lower.starts_with(start)) && !is_filled_in(address)
}

fn mime_of(path: &Path) -> Option<&'static str> {
    let ending = path.extension()?.to_str()?.to_ascii_lowercase();
    Some(match ending.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

/// The file of the project a picture of a template names, when there is one inside the project.
fn picture_file(root: &Path, folder: &Path, address: &str) -> Option<PathBuf> {
    let plain = address.split(['?', '#']).next().unwrap_or(address).trim();
    let places: Vec<PathBuf> = match plain.strip_prefix('/') {
        // From the top: of the project, or of the folder a site serves its files from.
        Some(rest) => ["", "public", "static", "assets"].iter().map(|top| root.join(top).join(rest)).collect(),
        None => vec![folder.join(plain)],
    };
    let root = root.canonicalize().ok()?;
    places.into_iter().find_map(|place| {
        let real = place.canonicalize().ok()?;
        (real.starts_with(&root) && real.is_file()).then_some(real)
    })
}

/// The page with the pictures of the project put into it, so that a frame which is given the page as
/// text shows them. A picture that lies elsewhere, or is too large, stays as it is written.
fn with_pictures(html: &str, root: &Path, folder: &Path) -> String {
    let mut places: Vec<(Range<usize>, String)> = Vec::new();
    let mut weight = 0;
    for tag in tags(html).iter().filter(|tag| tag.name == "img") {
        let Some((_, at)) = tag.attrs.iter().find(|(name, _)| name == "src") else { continue };
        let address = &html[at.clone()];
        if !is_a_path(address) {
            continue;
        }
        let Some(file) = picture_file(root, folder, address) else { continue };
        let Some(mime) = mime_of(&file) else { continue };
        let small = std::fs::metadata(&file).is_ok_and(|meta| meta.len() <= MAX_PICTURE);
        let Some(bytes) = small.then(|| std::fs::read(&file).ok()).flatten() else { continue };
        weight += bytes.len();
        if weight > MAX_PICTURES {
            break;
        }
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes);
        places.push((at.clone(), format!("data:{mime};base64,{data}")));
    }
    let mut page = String::with_capacity(html.len() + weight * 4 / 3);
    let mut from = 0;
    for (at, data) in places {
        page.push_str(&html[from..at.start]);
        page.push_str(&data);
        from = at.end;
    }
    page.push_str(&html[from..]);
    page
}

/// The places of a template that are filled in when the message is sent, as they are written,
/// each once, in the order they first stand.
fn places_filled_in(text: &str) -> Vec<String> {
    let pairs = [("{{{", "}}}"), ("{{", "}}"), ("<%=", "%>"), ("${", "}"), ("*|", "|*")];
    let mut found: Vec<(usize, String)> = Vec::new();
    let mut seen = BTreeSet::new();
    for (open, close) in pairs {
        let mut at = 0;
        while let Some(start) = text[at..].find(open).map(|next| at + next) {
            let inside = start + open.len();
            let Some(end) = text[inside..].find(close).map(|next| inside + next) else { break };
            at = end + close.len();
            let said = text[inside..end].trim();
            // "{{{" is found as "{{" as well: the longer one was counted already.
            let whole = text[start..at].to_string();
            let plain = !said.is_empty() && said.len() <= 80 && !said.contains('\n') && !said.starts_with('{');
            if plain && seen.insert(said.to_string()) {
                found.push((start, whole));
            }
        }
    }
    found.sort();
    found.into_iter().map(|(_, whole)| whole).take(MOST_PLACES).collect()
}

/// Something a mail client is known to do to a message like this one.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Note {
    /// "clipped", "script", "stylesheet", "alt", "paths" or "dark".
    pub kind: &'static str,
    pub text: String,
    /// Whether a reader would see the message broken, not only different.
    pub danger: bool,
    /// The elements of the message it is about, each where the template has it (see [`pin`]).
    /// Empty for what is said of the message as a whole: its weight, the dark.
    pub spots: Vec<Spot>,
    /// Where those elements stand in the page that was looked at.
    #[serde(skip)]
    tags: Vec<Range<usize>>,
}

/// An element a note is about, as the template has it.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct Spot {
    /// The line of the template it is written on, from 1. `None` when that cannot be told for sure.
    pub line: Option<usize>,
    /// That line of the template; without a line, the element as the message has it.
    pub text: String,
}

fn kb(bytes: usize) -> usize {
    bytes.div_ceil(1024)
}

/// Whether a page is a whole message, not a part that a layout is put around when it is sent.
fn is_whole(found: &[Tag]) -> bool {
    found.iter().any(|tag| tag.name == "html" || tag.name == "body")
}

/// A note about the message as a whole.
fn note(kind: &'static str, text: String, danger: bool) -> Note {
    Note { kind, text, danger, spots: Vec::new(), tags: Vec::new() }
}

/// A note about some of the elements of the message.
fn note_on(kind: &'static str, text: String, danger: bool, about: &[&Tag]) -> Note {
    Note { tags: about.iter().take(MOST_SPOTS).map(|tag| tag.at.clone()).collect(), ..note(kind, text, danger) }
}

/// What deserves a look in the HTML of a message, by rules that need no mail client to check.
pub fn notes(html: &str) -> Vec<Note> {
    let mut notes = Vec::new();
    let found = tags(html);
    if html.len() > CLIPPED_AT {
        notes.push(note(
            "clipped",
            format!(
                "It weighs {} KB. Gmail shows the first 102 KB of a message and hides the rest behind a link.",
                kb(html.len())
            ),
            true,
        ));
    }
    let scripts: Vec<&Tag> = found.iter().filter(|tag| tag.name == "script").collect();
    if !scripts.is_empty() {
        let text = "It has a script. Mail clients take scripts out, so nothing in it runs.".into();
        notes.push(note_on("script", text, true, &scripts));
    }
    let sheets: Vec<&Tag> = found
        .iter()
        .filter(|tag| {
            tag.name == "link"
                && tag.value(html, "rel").is_some_and(|rel| rel.to_ascii_lowercase().contains("stylesheet"))
        })
        .collect();
    if let Some(sheet) = sheets.first() {
        let file = sheet.value(html, "href").filter(|href| !href.is_empty()).map_or(String::new(), |href| {
            let short: String = href.chars().take(80).collect();
            format!(" (`{short}`)")
        });
        let text = format!(
            "Its styles are in a file of their own{file}. Most mail clients do not fetch one: the styles belong in the message itself."
        );
        notes.push(note_on("stylesheet", text, true, &sheets));
    }
    let pictures: Vec<&Tag> = found.iter().filter(|tag| tag.name == "img").collect();
    let bare: Vec<&Tag> = pictures.iter().copied().filter(|tag| !tag.has("alt")).collect();
    if !bare.is_empty() {
        let which = match (bare.len(), pictures.len()) {
            (1, 1) => "Its picture has no alt".to_string(),
            (bare, all) if bare == all => format!("None of its {all} pictures has an alt"),
            (1, all) => format!("1 of its {all} pictures has no alt"),
            (bare, all) => format!("{bare} of its {all} pictures have no alt"),
        };
        let text = format!("{which}. Where pictures are held back, nothing stands in their place.");
        notes.push(note_on("alt", text, false, &bare));
    }
    let by_path: Vec<&Tag> =
        pictures.iter().copied().filter(|tag| tag.value(html, "src").is_some_and(is_a_path)).collect();
    if let Some(first) = by_path.first().and_then(|tag| tag.value(html, "src")) {
        let short: String = first.chars().take(80).collect();
        let text = format!(
            "{} named by a path (`{short}`). That is a file of this computer: a message that is sent shows it only when what sends it puts the picture in or gives it an address.",
            if by_path.len() == 1 { "1 picture is".to_string() } else { format!("{} pictures are", by_path.len()) },
        );
        notes.push(note_on("paths", text, false, &by_path));
    }
    let lower = html.to_ascii_lowercase();
    let says = found.iter().any(|tag| {
        tag.name == "meta"
            && tag.value(html, "name").is_some_and(|name| {
                matches!(name.to_ascii_lowercase().as_str(), "color-scheme" | "supported-color-schemes")
            })
    });
    // A part says nothing of it by itself: the layout around it may.
    if is_whole(&found) && !says && !lower.contains("prefers-color-scheme") {
        notes.push(note(
            "dark",
            "It says nothing of dark: no color-scheme, and no styles for it. Each mail client then decides by itself how the message looks in the dark, and the dark frame here shows it as in the light.".into(),
            false,
        ));
    }
    notes
}

/// The line of a text an offset stands on, from 1.
fn line_at(text: &str, offset: usize) -> usize {
    text.as_bytes()[..offset.min(text.len())].iter().filter(|byte| **byte == b'\n').count() + 1
}

/// A line of a text, trimmed and cut short, for being shown.
fn line_text(text: &str, line: usize) -> String {
    let said = text.lines().nth(line - 1).unwrap_or_default().trim();
    shortened(said)
}

fn shortened(text: &str) -> String {
    let plain = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if plain.chars().count() <= SPOT_CHARS {
        return plain;
    }
    let cut: String = plain.chars().take(SPOT_CHARS - 1).collect();
    format!("{cut}…")
}

/// Where in a text `value` is written as the whole value of an attribute: `src="value"`,
/// `src='value'` or `src=value`. Each place is the offset the value begins at.
fn as_attribute(text: &str, value: &str) -> Vec<usize> {
    if value.is_empty() {
        return Vec::new();
    }
    let bytes = text.as_bytes();
    text.match_indices(value)
        .map(|(at, _)| at)
        .filter(|&at| {
            let before = at.checked_sub(1).map(|one| bytes[one]);
            let after = bytes.get(at + value.len()).copied();
            match before {
                Some(quote @ (b'"' | b'\'')) => after == Some(quote),
                Some(b'=') => after.is_none_or(|sign| sign.is_ascii_whitespace() || sign == b'>' || sign == b'/'),
                _ => false,
            }
        })
        .collect()
}

/// The attribute that tells an element apart: what a picture or a script shows, what a sheet names.
fn distinctive(tag: &Tag) -> &'static str {
    if tag.name == "link" { "href" } else { "src" }
}

/// Puts each element a note is about where the template has it.
///
/// A template that is the message itself has every element at its own place, and the line is the
/// one it stands on. A template that was made into the message first (MJML) is not: there the
/// element is looked for by what tells it apart, the address of its picture, script or sheet. That
/// address must stand once in the message and once in the template, as the whole value of an
/// attribute; then that is where it is written. Anything else gives no line: an element made by
/// the tool itself, an address written twice, one the tool wrote differently.
pub fn pin(notes: &mut [Note], html: &str, written: &str) {
    let same = html == written;
    for note in notes.iter_mut() {
        note.spots = note
            .tags
            .iter()
            .map(|at| {
                let line = if same {
                    Some(line_at(html, at.start))
                } else {
                    tags(&html[at.clone()]).first().and_then(|tag| {
                        let value = tag.value(&html[at.clone()], distinctive(tag))?;
                        let (there, here) = (as_attribute(html, value), as_attribute(written, value));
                        (there.len() == 1 && here.len() == 1).then(|| line_at(written, here[0]))
                    })
                };
                let text = match line {
                    Some(line) => line_text(written, line),
                    None => shortened(&html[at.clone()]),
                };
                Spot { line, text }
            })
            .collect();
    }
}

/// A template, read to be shown.
#[derive(Debug, Serialize)]
pub struct Email {
    pub path: String,
    pub kind: &'static str,
    /// The page the frames show. `None` when the template could not be made into one.
    pub html: Option<String>,
    /// What stands in place of the page then: what is needed, or what went wrong.
    pub needs: Option<String>,
    /// How the page was made: "as it is written", or "by the project's mjml".
    pub made: &'static str,
    /// How much the HTML of the message weighs, pictures aside.
    pub bytes: usize,
    pub notes: Vec<Note>,
    /// The places that are filled in when the message is sent, as they are written.
    pub places: Vec<String>,
    /// Whether this is a part of a message: a layout is put around it when it is sent, and is not shown here.
    pub part: bool,
    /// The message with values put in. `None` when the template fills nothing in, or there is no page.
    pub filled: Option<fill::Filled>,
}

/// The project's own `mjml`, looked for from the folder of the template up to the folder of the task.
fn mjml_of(root: &Path, folder: &Path) -> Option<PathBuf> {
    let name = if cfg!(windows) { "mjml.cmd" } else { "mjml" };
    folder
        .ancestors()
        .take_while(|place| place.starts_with(root))
        .map(|place| place.join("node_modules").join(".bin").join(name))
        .find(|program| program.is_file())
}

const NEEDS_MJML: &str = "This is MJML, which is not HTML yet. It is made into HTML by the project's own mjml, and the project has none installed: install the packages of the project (mjml among them), then look again.";

/// The file of the task a path of the list names. Only a template is ever read through here.
fn file_of(root: &Path, path: &str) -> Result<PathBuf> {
    let inside = Path::new(path).components().all(|part| matches!(part, Component::Normal(_)));
    if !inside || !is_email(path) {
        bail!("{path} is not a template of an email in this project");
    }
    let file = root.join(path);
    let real = file.canonicalize().map_err(|_| anyhow!("{path} is not there any more. Look again."))?;
    if !real.starts_with(root.canonicalize()?) || !real.is_file() {
        bail!("{path} is not a file of this project");
    }
    if std::fs::metadata(&real)?.len() > MAX_TEMPLATE {
        bail!("{path} is larger than 2 MB, which is more than is read as a message");
    }
    Ok(real)
}

/// A file of the project that a template names as its layout, or includes: looked for beside the
/// template, then in each folder above it, then anywhere in the project under that name. Only a
/// file written in a template language is read, and only inside the project.
fn template_named(root: &Path, folder: &Path, name: &str) -> Option<(String, String)> {
    let name = name.trim().replace('\\', "/");
    let plain = name.trim_start_matches("./").trim_start_matches('/');
    let lower = plain.to_lowercase();
    if plain.is_empty() || !ENDINGS.iter().any(|ending| lower.ends_with(ending)) {
        return None;
    }
    let inside = |place: PathBuf| {
        let real = place.canonicalize().ok()?;
        (real.starts_with(root) && real.is_file()).then_some(real)
    };
    let near =
        folder.ancestors().take_while(|place| place.starts_with(root)).find_map(|place| inside(place.join(plain)));
    let real = near.or_else(|| {
        let ending = format!("/{lower}");
        let walk = ignore::WalkBuilder::new(root).hidden(true).max_depth(Some(12)).build();
        let mut found: Vec<PathBuf> = walk
            .flatten()
            .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))
            .take(MOST_FILES)
            .map(|entry| entry.into_path())
            .filter(|file| file.to_string_lossy().replace('\\', "/").to_lowercase().ends_with(&ending))
            .collect();
        found.sort();
        found.into_iter().find_map(inside)
    })?;
    if std::fs::metadata(&real).ok()?.len() > MAX_TEMPLATE {
        return None;
    }
    let text = String::from_utf8_lossy(&std::fs::read(&real).ok()?).into_owned();
    let shown = real.strip_prefix(root).ok()?.to_string_lossy().replace('\\', "/");
    Some((shown, text))
}

/// Reads one template: its page, what mail clients do to it, what is filled in later, and the page
/// with the values of the user put in.
pub async fn read(root: &Path, path: &str, values: &BTreeMap<String, String>) -> Result<Email> {
    let file = file_of(root, path)?;
    let folder = file.parent().unwrap_or(root).to_path_buf();
    let kind = kind_of(path);
    let written = String::from_utf8_lossy(&std::fs::read(&file)?).into_owned();
    let places = places_filled_in(&written);
    let none = |needs: String, made| Email {
        path: path.to_string(),
        kind,
        html: None,
        needs: Some(needs),
        made,
        bytes: written.len(),
        notes: Vec::new(),
        places: places.clone(),
        part: false,
        filled: None,
    };
    let (html, made) = match kind {
        "mjml" => {
            let real_root = root.canonicalize()?;
            let Some(mjml) = mjml_of(&real_root, &folder) else {
                return Ok(none(NEEDS_MJML.into(), "as it is written"));
            };
            let args: Vec<OsString> = vec![file.clone().into_os_string(), "--stdout".into()];
            let ran = tools::run(&mjml, args, MJML_LIMIT).await?;
            if !ran.ok() || ran.text().trim().is_empty() {
                let said = if ran.timed_out { "it did not answer in time".to_string() } else { ran.last_words() };
                return Ok(none(
                    format!("The project's mjml did not make it into HTML. It said: {said}"),
                    "by the project's mjml",
                ));
            }
            (ran.text(), "by the project's mjml")
        }
        _ => (written.clone(), "as it is written"),
    };
    let real_root = root.canonicalize()?;
    let filled =
        fill::fill(&html, values, &|name| template_named(&real_root, &folder, name)).map(|filled| fill::Filled {
            part: !is_whole(&tags(&filled.html)),
            html: with_pictures(&filled.html, root, &folder),
            ..filled
        });
    let mut notes = notes(&html);
    pin(&mut notes, &html, &written);
    Ok(Email {
        path: path.to_string(),
        kind,
        bytes: html.len(),
        notes,
        html: Some(with_pictures(&html, root, &folder)),
        needs: None,
        made,
        places,
        part: !is_whole(&tags(&html)),
        filled,
    })
}

fn values_key(project_id: &str) -> String {
    format!("project.{project_id}.emails.values")
}

/// The values the user gave for the emails of a project, by the name a template has for each.
fn values_of(manager: &crate::tasks::Manager, project_id: &str) -> BTreeMap<String, String> {
    let kept = manager.store().setting(&values_key(project_id)).ok().flatten();
    kept.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

/// The commands of the Emails view.
///
/// - `emails.has { taskId }` says whether the project has any template of an email.
/// - `emails.list { taskId }` gives `{ templates: [{ path, kind, change }], more, note }`: the templates,
///   the ones the task touched first; `more` is how many were left out of a very long list.
/// - `emails.get { taskId, path }` gives one of them to be shown: `{ path, kind, html, needs, made,
///   bytes, notes: [{ kind, text, danger, spots: [{ line, text }] }], places, part, filled }`. `html`
///   has the pictures of the project put in; `needs` says why there is no page when there is none.
///   `spots` are the elements a note is about, each with the line of the template it is written on
///   (null when that cannot be told) and that line, or the element itself when there is none. `filled` is the same message
///   with values put in: `{ html, asks: [{ key, kind, written, value }], layout, left, part }`, or
///   null for a template that fills nothing in.
/// - `emails.value { taskId, key, value }` keeps a value for the emails of the project, under the name a
///   template has for it. No value, or an empty one, takes it away.
/// - `emails.forget { taskId }` takes all of them away.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = state.manager.clone();
    let task_id = text(params, "taskId")?.to_string();
    let (place, project_id) = crate::runner::place_of(&manager, &task_id)?;
    let root = place.root.clone();
    match method {
        "emails.has" => {
            let has = tokio::task::spawn_blocking(move || has_any(&root)).await?;
            Ok(json!({ "has": has }))
        }
        "emails.list" => {
            tokio::task::spawn_blocking(move || {
                let start = crate::infra::start_of(&manager, &task_id, &root)?;
                let (templates, more) = list(&root, start.as_deref())?;
                let note = start.is_none().then_some(
                    "This task has no base branch, so the templates it changed cannot be told from the rest.",
                );
                Ok(json!({ "templates": templates, "more": more, "note": note }))
            })
            .await?
        }
        "emails.get" => {
            let values = values_of(&manager, &project_id);
            Ok(serde_json::to_value(read(&root, text(params, "path")?, &values).await?)?)
        }
        "emails.value" => {
            let key = text(params, "key")?.trim();
            if key.is_empty() || key.len() > 300 {
                bail!("That is not the name of a place in a template");
            }
            let value = params.get("value").and_then(Value::as_str).filter(|value| !value.is_empty());
            if value.is_some_and(|value| value.len() > MAX_VALUE) {
                bail!("A value is at most 20,000 characters long");
            }
            let mut values = values_of(&manager, &project_id);
            match value {
                Some(value) => values.insert(key.to_string(), value.to_string()),
                None => values.remove(key),
            };
            if values.len() > MOST_VALUES {
                bail!("There are {MOST_VALUES} values for the emails of this project already. Take some away first.");
            }
            let kept = (!values.is_empty()).then(|| serde_json::to_string(&values)).transpose()?;
            manager.store().set_setting(&values_key(&project_id), kept.as_deref())?;
            Ok(json!({ "ok": true }))
        }
        "emails.forget" => {
            manager.store().set_setting(&values_key(&project_id), None)?;
            Ok(json!({ "ok": true }))
        }
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_template_of_an_email_is_told_by_its_ending_and_by_a_place_that_says_mail() {
        for path in [
            "emails/welcome.html",
            "templates/emails/receipt.html",
            "app/views/user_mailer/welcome.html.erb",
            "resources/views/emails/orders/shipped.blade.php",
            "templates/registration/password_reset_email.html",
            "src/mail/invite.hbs",
            "notifications/digest.mjml",
            "Emails/Welcome.HTML",
        ] {
            assert!(is_email(path), "{path}");
        }
        for path in [
            "public/index.html",
            "emails/welcome.txt",
            "emails/send.py",
            "app/views/user_mailer/welcome.text.erb",
            "node_modules/mjml/test/a.mjml",
            "vendor/mailer/templates/a.html",
            "src/pages/settings.html",
        ] {
            assert!(!is_email(path), "{path}");
        }
    }

    #[test]
    fn the_tags_of_a_page_are_read_with_their_attributes_and_not_inside_comments_styles_or_scripts() {
        let html = r#"<!doctype html><html><head>
            <!-- <img src="in-a-comment.png"> -->
            <style>a > b { color: red } .x::after { content: "<img src=in-css.png>" }</style>
            <META name="color-scheme" content="light dark">
            </head><body>
            <img src="a.png" alt="A > B" width=600><IMG SRC='b.png'><img
              alt="" src=c.png/>
            <a href="{{ url }}" {% if x %}class="a"{% endif %}>go</a>
            <script>if (a < b) document.write("<img src=in-script.png>")</script>
            <p>1 < 2</p>"#;
        let found = tags(html);
        let pictures: Vec<_> =
            found.iter().filter(|tag| tag.name == "img").map(|tag| tag.value(html, "src").unwrap()).collect();
        assert_eq!(pictures, vec!["a.png", "b.png", "c.png/"]);
        let first = found.iter().find(|tag| tag.name == "img").unwrap();
        assert_eq!(first.value(html, "alt"), Some("A > B"), "a > inside quotes does not end the tag");
        assert_eq!(first.value(html, "width"), Some("600"));
        assert!(found.iter().any(|tag| tag.name == "meta" && tag.value(html, "name") == Some("color-scheme")));
        let link = found.iter().find(|tag| tag.name == "a").unwrap();
        assert_eq!(link.value(html, "href"), Some("{{ url }}"));
        assert!(found.iter().any(|tag| tag.name == "p"), "it reads on after a script");
        // A page that ends in the middle of a tag is read as far as it goes.
        assert_eq!(tags("<p><img src=\"a.png").len(), 2);
        assert!(tags("").is_empty());
    }

    #[test]
    fn what_mail_clients_do_to_a_message_is_said_by_rule() {
        let kinds = |html: &str| notes(html).into_iter().map(|note| note.kind).collect::<Vec<_>>();
        let good = r#"<html><head><meta name="color-scheme" content="light dark"><style>p{}</style></head>
            <body><img src="https://cdn.example/logo.png" alt="Shop"><img src="cid:sign" alt=""></body></html>"#;
        assert!(notes(good).is_empty(), "{:?}", notes(good));
        // Styles for the dark say as much as the meta does.
        assert!(notes("<html><style>@media (prefers-color-scheme: dark) { p {} }</style></html>").is_empty());
        // A part of a message is not asked about the dark: the layout around it may say.
        assert!(notes("<h1>Welcome</h1><p>{{ name }}</p>").is_empty());
        assert_eq!(kinds("<body><h1>Welcome</h1></body>"), vec!["dark"]);

        let poor = r#"<html><head><link rel="stylesheet" href="mail.css"><script src="t.js"></script></head>
            <body><img src="logo.png"><img src="/img/hero.jpg" alt="Hero"><img src="{{ avatar }}"></body></html>"#;
        assert_eq!(kinds(poor), vec!["script", "stylesheet", "alt", "paths", "dark"]);
        let said = notes(poor);
        assert!(said[1].text.contains("(`mail.css`)"), "{}", said[1].text);
        assert_eq!(
            said[2].text,
            "2 of its 3 pictures have no alt. Where pictures are held back, nothing stands in their place."
        );
        assert!(said[3].text.starts_with("2 pictures are named by a path (`logo.png`)."), "{}", said[3].text);
        assert_eq!(
            said.iter().filter(|note| note.danger).map(|note| note.kind).collect::<Vec<_>>(),
            vec!["script", "stylesheet"]
        );
        assert_eq!(
            notes(r#"<meta name="color-scheme" content="light"><img src="https://a/b.png">"#)[0].text,
            "Its picture has no alt. Where pictures are held back, nothing stands in their place."
        );

        let long = format!("<p>{}</p>", "x".repeat(110 * 1024));
        let said = notes(&long);
        assert_eq!(said.len(), 1);
        assert_eq!(
            said[0].text,
            "It weighs 111 KB. Gmail shows the first 102 KB of a message and hides the rest behind a link."
        );
    }

    fn spots(note: &Note) -> Vec<(Option<usize>, &str)> {
        note.spots.iter().map(|spot| (spot.line, spot.text.as_str())).collect()
    }

    #[test]
    fn each_element_a_note_is_about_names_the_line_of_a_template_that_is_the_message_itself() {
        let html = [
            "<html><head>",
            "<link rel=\"stylesheet\" href=\"mail.css\">",
            "<script",
            "  src=\"track.js\"></script>",
            "</head><body>",
            "  <img src=\"logo.png\">   <img src=\"https://cdn.example.com/hero.png\" alt=\"\">",
            "  <p>Hello</p>",
            "  <img src=\"logo.png\">",
            "</body></html>",
        ]
        .join("\n");
        let mut said = notes(&html);
        pin(&mut said, &html, &html);
        let by = |kind: &str| said.iter().find(|note| note.kind == kind).unwrap();
        assert_eq!(spots(by("stylesheet")), vec![(Some(2), "<link rel=\"stylesheet\" href=\"mail.css\">")]);
        assert_eq!(spots(by("script")), vec![(Some(3), "<script")], "the line a tag begins on");
        assert_eq!(
            spots(by("alt")),
            vec![
                (Some(6), "<img src=\"logo.png\"> <img src=\"https://cdn.example.com/hero.png\" alt=\"\">"),
                (Some(8), "<img src=\"logo.png\">")
            ],
            "the same picture twice is two places, each where it stands"
        );
        assert_eq!(by("paths").spots.len(), 2);
        assert!(by("dark").spots.is_empty(), "what is said of the whole message points nowhere");
    }

    #[test]
    fn an_element_of_a_message_made_from_the_template_is_found_by_its_address_only_when_that_is_written_once() {
        // What the project's mjml wrote, and what the template says.
        let written = [
            "<mjml><mj-body>",
            "  <mj-image src=\"img/header.png\" />",
            "  <mj-image",
            "    src='img/button.png' href=\"{{ url }}\" />",
            "  <mj-image src=\"img/line.png\" /><mj-image src=\"img/line.png\" />",
            "  <mj-text>See img/footer.png</mj-text><mj-image src=\"img/footer.png\" />",
            "  <mj-image src=\"img/wide.png\" />",
            "</mj-body></mjml>",
        ]
        .join("\n");
        let html = concat!(
            "<html><body>",
            "<img src=\"img/header.png\"><img src=\"img/button.png\">",
            "<img src=\"img/line.png\"><img src=\"img/line.png\">",
            "<img src=\"img/footer.png\">",
            "<img src=\"img/wide.png\"><img src=\"img/wide.png\" alt=\"x\">",
            "<img src=\"img/made-by-the-tool.png\"><img data-x=\"1\">",
            "</body></html>"
        );
        let mut said = notes(html);
        pin(&mut said, html, &written);
        let alt = said.iter().find(|note| note.kind == "alt").unwrap();
        assert_eq!(
            spots(alt),
            vec![
                (Some(2), "<mj-image src=\"img/header.png\" />"),
                (Some(4), "src='img/button.png' href=\"{{ url }}\" />"),
                // Written twice in the template: which one is meant cannot be told.
                (None, "<img src=\"img/line.png\">"),
                (None, "<img src=\"img/line.png\">"),
                // The address stands once as an attribute; the words that name it do not count.
                (Some(6), "<mj-text>See img/footer.png</mj-text><mj-image src=\"img/footer.png\" />"),
                // Once in the template, twice in the message: one of the two came from elsewhere.
                (None, "<img src=\"img/wide.png\">"),
                // Not in the template at all, and an element with no address.
                (None, "<img src=\"img/made-by-the-tool.png\">"),
                (None, "<img data-x=\"1\">"),
            ]
        );
    }

    #[test]
    fn an_address_counts_only_as_the_whole_value_of_an_attribute() {
        let text = r#"<a href="a.png"> <b src='a.png'> <c src=a.png> <d src=a.png/> x a.png "a.png.bak" src="b/a.png""#;
        assert_eq!(as_attribute(text, "a.png").len(), 4);
        assert!(as_attribute(text, "").is_empty());
        assert_eq!(line_at("a\nb\nc", 0), 1);
        assert_eq!(line_at("a\nb\nc", 4), 3);
        assert_eq!(shortened(&"x".repeat(400)).chars().count(), SPOT_CHARS);
    }

    #[test]
    fn the_places_a_template_fills_in_are_listed_once_each_in_their_order() {
        let text = "Hi {{ user.name }}, <%= @order.total %> for ${count} items. {{{ body }}} {{ user.name }} *|FNAME|*\n\
            {% if paid %}paid{% endif %} {{}} {{ a\nb }}";
        assert_eq!(
            places_filled_in(text),
            vec!["{{ user.name }}", "<%= @order.total %>", "${count}", "{{{ body }}}", "*|FNAME|*"]
        );
        assert!(places_filled_in("<p>Plain</p>").is_empty());
        assert_eq!(places_filled_in("{{ never closed").len(), 0);
    }

    #[test]
    fn an_address_is_a_path_only_when_it_names_a_file() {
        for address in ["logo.png", "./img/a.png", "/static/a.png", "../a.png"] {
            assert!(is_a_path(address), "{address}");
        }
        for address in [
            "https://a/b.png",
            "HTTP://a/b.png",
            "//cdn/a.png",
            "data:image/png;base64,AA",
            "cid:logo",
            "",
            "{{ url }}",
            "<%= image_url %>",
        ] {
            assert!(!is_a_path(address), "{address}");
        }
    }
}
