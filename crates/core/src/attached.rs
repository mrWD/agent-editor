//! What goes with a message besides pictures.
//!
//! A file or a folder of the project, a file from the computer, long text that
//! was pasted, what the editor itself knows (the problems, what a terminal
//! printed, the changes so far) and a commit. Each goes to the agent in the
//! form that agent takes: a link to a file where it is, the sound itself, text
//! as a resource of its own or written into the message, and plain words for
//! a program that sits in a terminal. Nothing the interface sends is trusted:
//! every path, size and byte is checked here again, and all of it before
//! anything is kept or said.

use crate::pictures::Picture;
use crate::store::TaskRow;
use crate::tasks::Manager;
use anyhow::{Context, Result, bail};
use base64::Engine;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

/// How many things one message can carry, pictures aside.
pub const MAX_ATTACHED: usize = 20;
/// How large one file from the computer can be, and all of them together.
pub const MAX_FILE_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_ALL_BYTES: usize = 10 * 1024 * 1024;
/// Text up to this size goes into the message whole. A longer text is kept as a file the agent is pointed at.
pub const MAX_TEXT_BYTES: usize = 256 * 1024;
/// How much text all the things of one message put into it together.
pub const MAX_ALL_TEXT_BYTES: usize = 512 * 1024;
/// How much text is typed into a program in a terminal. Longer text is kept as a file the program is pointed at.
pub const MAX_TYPED_BYTES: usize = 4 * 1024;
/// How much of a task's changes goes with a message. The agent has git for the rest.
pub const MAX_CHANGES_BYTES: usize = 64 * 1024;

/// The kinds of picture agents take as pictures. A file of one of them is a picture wherever it was put.
const PICTURE_KINDS: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];

/// Where a text came from, for the words it is told to the agent with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum What {
    Pasted,
    Problems,
    Terminal,
    Changes,
}

impl What {
    fn from(word: &str) -> What {
        match word {
            "problems" => What::Problems,
            "terminal" => What::Terminal,
            "changes" => What::Changes,
            _ => What::Pasted,
        }
    }

    fn word(self) -> &'static str {
        match self {
            What::Pasted => "pasted",
            What::Problems => "problems",
            What::Terminal => "terminal",
            What::Changes => "changes",
        }
    }

    /// The ending the text is kept under.
    fn ending(self) -> &'static str {
        if self == What::Changes { "diff" } else { "txt" }
    }
}

/// One thing that goes with a message, as the interface sends it.
#[derive(Debug, Clone)]
pub enum Attached {
    /// A file or a folder of the task's working copy, by its path from there.
    Path(String),
    /// A file from the computer, its bytes in base64.
    File { name: String, mime_type: String, data: String },
    /// Text: what was pasted, or what the editor gathered.
    Text { name: String, what: What, text: String },
    /// A commit, by its id.
    Commit(String),
}

impl Attached {
    /// Reads what goes with a `tasks.prompt` command. Nothing given means nothing goes along.
    pub fn list_from(params: &Value) -> Result<Vec<Attached>> {
        let Some(list) = params.get("attached").and_then(Value::as_array) else { return Ok(vec![]) };
        list.iter()
            .map(|one| {
                let text = |key: &str| one.get(key).and_then(Value::as_str).map(str::to_string);
                Ok(match one.get("kind").and_then(Value::as_str) {
                    Some("path") => Attached::Path(text("path").context("A file of the project needs its path")?),
                    Some("file") => Attached::File {
                        name: text("name").unwrap_or_else(|| "file".into()),
                        mime_type: text("mimeType").unwrap_or_default(),
                        data: text("data").context("A file needs its bytes (data)")?,
                    },
                    Some("text") => Attached::Text {
                        name: text("name").unwrap_or_else(|| "Text".into()),
                        what: What::from(&text("what").unwrap_or_default()),
                        text: text("text").context("A text needs its words (text)")?,
                    },
                    Some("commit") => Attached::Commit(text("hash").context("A commit needs its id (hash)")?),
                    other => {
                        bail!("The editor does not know what to do with {}", other.unwrap_or("a thing of no kind"))
                    }
                })
            })
            .collect()
    }

    /// Takes the files that are pictures out of the list: they go the way pictures go, whatever list they came in.
    pub fn pictures_out_of(list: Vec<Attached>) -> (Vec<Picture>, Vec<Attached>) {
        let mut pictures = Vec::new();
        let mut rest = Vec::new();
        for one in list {
            match one {
                Attached::File { name, mime_type, data } if PICTURE_KINDS.contains(&mime_type.as_str()) => {
                    pictures.push(Picture { name, mime_type, data })
                }
                other => rest.push(other),
            }
        }
        (pictures, rest)
    }
}

/// What the agent of a task takes besides words, pictures and links to files.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Takes {
    /// Sound, as the agent said at its start.
    pub audio: bool,
    /// Text as a resource of its own, beside the message.
    pub embedded: bool,
    /// The agent is a program in a terminal: everything it gets is typed.
    pub typed: bool,
}

/// How a kept file reaches the agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Sent {
    /// As sound.
    Audio,
    /// As a text resource beside the message.
    Embedded,
    /// Written into the message.
    Inline,
    /// As the place of its kept copy.
    Link,
}

impl Sent {
    fn word(self) -> &'static str {
        match self {
            Sent::Audio => "audio",
            Sent::Embedded => "embedded",
            Sent::Inline => "inline",
            Sent::Link => "link",
        }
    }
}

/// A file or a text that is kept on disk for the conversation, checked and ready.
pub(crate) struct KeptFile {
    /// The folder of its own the copy is kept in: the name it is asked for by.
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub bytes: Vec<u8>,
    /// Set for text the editor gathered or the user pasted; a file from the computer has none.
    pub what: Option<What>,
    pub sent: Sent,
    /// Where the copy is, once it is written.
    pub path: PathBuf,
}

impl KeptFile {
    /// The text of a file that is text. Checked when the file was taken in.
    fn text(&self) -> &str {
        std::str::from_utf8(&self.bytes).unwrap_or_default()
    }
}

/// One thing that goes with a message, checked and ready.
pub(crate) enum Ready {
    Path {
        /// From the task's folder, with forward slashes.
        path: String,
        full: PathBuf,
        folder: bool,
        size: u64,
    },
    Kept(KeptFile),
    Commit {
        hash: String,
        short: String,
        subject: String,
    },
}

/// What goes along with a message in the end.
#[derive(Default)]
pub(crate) struct Along {
    /// Said in words in front of what the user wrote: text that is written into the message, a commit,
    /// and for a program in a terminal the places of the files.
    pub words: String,
    /// What follows the words as parts of their own, for an agent that speaks the protocol.
    pub blocks: Vec<Value>,
    /// How the conversation names each thing. No bytes are in it.
    pub named: Vec<Value>,
}

/// The name something is kept and shown under: its own, without folders, safe as the name of a file.
fn plain_name(name: &str, fallback: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let clean: String = last
        .chars()
        .map(|letter| match letter {
            letter if letter.is_control() => ' ',
            ':' | '"' | '<' | '>' | '|' | '?' | '*' => '_',
            letter => letter,
        })
        .collect();
    let short: String = clean.trim().chars().take(80).collect();
    let short = short.trim().to_string();
    if short.is_empty() || short.chars().all(|letter| letter == '.') { fallback.to_string() } else { short }
}

/// A path as the address of a file, the way the protocol names files.
pub(crate) fn file_uri(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let mut uri = String::from("file://");
    if !text.starts_with('/') {
        // "C:/work/a" becomes "file:///C:/work/a".
        uri.push('/');
    }
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' | b':' => uri.push(byte as char),
            other => uri.push_str(&format!("%{other:02X}")),
        }
    }
    uri
}

/// A row of backticks longer than any in the text, so the text cannot end the section it is shown in.
fn fence_for(text: &str) -> String {
    let mut longest = 0;
    let mut run = 0;
    for letter in text.chars() {
        run = if letter == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    "`".repeat((longest + 1).max(3))
}

/// A text written into the message: named, and fenced so that it is clear where it ends.
fn written_in(name: &str, text: &str) -> String {
    let fence = fence_for(text);
    format!("Attached by the user: {name}\n\n{fence}\n{}\n{fence}", text.trim_end_matches('\n'))
}

/// Two parts of a message with an empty line between them; a part that is empty takes no room.
pub(crate) fn joined(first: &str, second: &str) -> String {
    match (first.trim().is_empty(), second.trim().is_empty()) {
        (true, _) => second.to_string(),
        (_, true) => first.to_string(),
        _ => format!("{first}\n\n{second}"),
    }
}

/// What the agent gets for the things of a message, and how the conversation names them.
pub(crate) fn along(ready: &[Ready], takes: Takes) -> Along {
    let mut words: Vec<String> = Vec::new();
    let mut gone = Along::default();
    for one in ready {
        match one {
            Ready::Path { path, full, folder, size } => {
                if takes.typed {
                    let what = if *folder { "the folder" } else { "the file" };
                    words.push(format!("Attached by the user: {what} `{path}` of the project."));
                } else {
                    let mut link = json!({ "type": "resource_link", "uri": file_uri(full), "name": path });
                    if *folder {
                        link["mimeType"] = json!("inode/directory");
                    } else {
                        link["size"] = json!(size);
                    }
                    gone.blocks.push(link);
                }
                gone.named.push(json!({ "kind": "path", "path": path, "folder": folder }));
            }
            Ready::Kept(kept) => {
                match kept.sent {
                    Sent::Audio => gone.blocks.push(json!({
                        "type": "audio",
                        "mimeType": kept.mime_type,
                        "data": base64::engine::general_purpose::STANDARD.encode(&kept.bytes)
                    })),
                    Sent::Embedded => gone.blocks.push(json!({
                        "type": "resource",
                        "resource": { "uri": file_uri(&kept.path), "mimeType": kept.mime_type, "text": kept.text() }
                    })),
                    Sent::Inline => words.push(written_in(&kept.name, kept.text())),
                    Sent::Link if takes.typed => words.push(format!(
                        "Attached by the user: {}, kept for you to read at `{}`.",
                        kept.name,
                        kept.path.display()
                    )),
                    Sent::Link => gone.blocks.push(json!({
                        "type": "resource_link",
                        "uri": file_uri(&kept.path),
                        "name": kept.name,
                        "mimeType": kept.mime_type,
                        "size": kept.bytes.len()
                    })),
                }
                let mut named = json!({
                    "kind": if kept.what.is_some() { "text" } else { "file" },
                    "id": kept.id,
                    "name": kept.name,
                    "mimeType": kept.mime_type,
                    "size": kept.bytes.len(),
                    "sent": kept.sent.word()
                });
                if let Some(what) = kept.what {
                    named["what"] = json!(what.word());
                    named["lines"] = json!(kept.text().lines().count());
                }
                gone.named.push(named);
            }
            Ready::Commit { hash, short, subject } => {
                // The agent has git and the working copy: the name of the commit is all it needs.
                words.push(format!(
                    "Attached by the user: the commit {short} (\"{subject}\"). Look at it with git if you need what it changed."
                ));
                gone.named.push(json!({ "kind": "commit", "hash": hash, "short": short, "subject": subject }));
            }
        }
    }
    gone.words = words.join("\n\n");
    gone
}

/// What went with an earlier message, in a few words, for an agent that is told the conversation again.
/// The things themselves are not told again; that they were there can be.
pub(crate) fn told_again(event: &Value) -> Option<String> {
    let names: Vec<String> = event
        .get("attached")?
        .as_array()?
        .iter()
        .filter_map(|one| {
            let word = |key: &str| one.get(key).and_then(Value::as_str);
            match word("kind")? {
                "path" => Some(format!("`{}`", word("path")?)),
                "commit" => Some(format!("commit {}", word("short")?)),
                _ => word("name").map(str::to_string),
            }
        })
        .collect();
    (!names.is_empty()).then(|| format!("(attached: {})", names.join(", ")))
}

/// True for bytes that are text a person can read: whole letters, and none of the marks a binary file is full of.
fn is_text(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes)
        .is_ok_and(|text| !text.chars().any(|letter| letter.is_control() && !matches!(letter, '\n' | '\r' | '\t')))
}

/// The folder a kept file is asked for by: letters, digits and dashes, as the editor makes them.
fn plain_id(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

impl Manager {
    fn attached_dir(&self, task_id: &str) -> PathBuf {
        self.data_dir().join("attached").join(task_id)
    }

    /// Checks everything that goes with a message, and says how each thing will reach an agent
    /// that takes what `takes` says. Nothing is written yet: a message that is refused leaves
    /// nothing behind. Looks at files and asks git, so it is not for the event loop.
    pub(crate) fn check_attached(
        &self,
        row: &TaskRow,
        list: &[Attached],
        takes: Takes,
        agent_name: &str,
    ) -> Result<Vec<Ready>> {
        if list.len() > MAX_ATTACHED {
            bail!("A message takes {MAX_ATTACHED} files and other things at most, pictures aside. Leave some out.");
        }
        let root = Path::new(&row.cwd);
        let mut ready: Vec<Ready> = Vec::new();
        let (mut all_bytes, mut all_text) = (0usize, 0usize);
        for one in list {
            match one {
                Attached::Path(path) => {
                    let (path, full) = self.path_in(root, path)?;
                    if ready.iter().any(|other| matches!(other, Ready::Path { path: known, .. } if *known == path)) {
                        continue;
                    }
                    let about = std::fs::metadata(&full)?;
                    ready.push(Ready::Path { path, full, folder: about.is_dir(), size: about.len() });
                }
                Attached::File { name, mime_type, data } => {
                    let name = plain_name(name, "file");
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(data.trim())
                        .with_context(|| format!("{name} did not arrive whole. Add it again."))?;
                    if bytes.is_empty() {
                        bail!("{name} is empty.");
                    }
                    if bytes.len() > MAX_FILE_BYTES {
                        bail!("{name} is larger than {} MB.", MAX_FILE_BYTES / 1024 / 1024);
                    }
                    all_bytes += bytes.len();
                    let sound = mime_type.starts_with("audio/");
                    let sent = if sound {
                        if takes.typed {
                            bail!(
                                "{agent_name} runs in a terminal and takes no sound. Say it in words, or hand the task to an agent that does."
                            );
                        }
                        if !takes.audio {
                            bail!(
                                "{agent_name} does not take sound. Say it in words, or hand the task to an agent that does."
                            );
                        }
                        Sent::Audio
                    } else if is_text(&bytes) {
                        how_text_goes(bytes.len(), takes, &mut all_text)
                    } else {
                        Sent::Link
                    };
                    let mime_type = match (sent, mime_type.trim()) {
                        (Sent::Audio, kind) => kind.to_string(),
                        (Sent::Embedded | Sent::Inline, kind) if kind.starts_with("text/") => kind.to_string(),
                        (Sent::Embedded | Sent::Inline, _) => "text/plain".to_string(),
                        (Sent::Link, "") => "application/octet-stream".to_string(),
                        (Sent::Link, kind) => kind.to_string(),
                    };
                    ready.push(Ready::Kept(KeptFile {
                        id: uuid::Uuid::new_v4().to_string(),
                        name,
                        mime_type,
                        bytes,
                        what: None,
                        sent,
                        path: PathBuf::new(),
                    }));
                }
                Attached::Text { name, what, text } => {
                    let name = plain_name(name, "Text");
                    if text.trim().is_empty() {
                        bail!("{name} is empty.");
                    }
                    if text.len() > MAX_FILE_BYTES {
                        bail!("{name} is larger than {} MB.", MAX_FILE_BYTES / 1024 / 1024);
                    }
                    all_bytes += text.len();
                    let sent = how_text_goes(text.len(), takes, &mut all_text);
                    ready.push(Ready::Kept(KeptFile {
                        id: uuid::Uuid::new_v4().to_string(),
                        name,
                        mime_type: if *what == What::Changes { "text/x-diff".into() } else { "text/plain".into() },
                        bytes: text.clone().into_bytes(),
                        what: Some(*what),
                        sent,
                        path: PathBuf::new(),
                    }));
                }
                Attached::Commit(id) => {
                    if row.branch.is_none() {
                        bail!("This task works in a folder without git, so it has no commits.");
                    }
                    let (hash, short, subject) = crate::gitops::commit_brief(root, id)?;
                    if ready.iter().any(|other| matches!(other, Ready::Commit { hash: known, .. } if *known == hash)) {
                        continue;
                    }
                    ready.push(Ready::Commit { hash, short, subject });
                }
            }
        }
        if all_bytes > MAX_ALL_BYTES {
            bail!(
                "The files of this message are larger than {} MB together. Leave one out.",
                MAX_ALL_BYTES / 1024 / 1024
            );
        }
        if all_text > MAX_ALL_TEXT_BYTES {
            bail!(
                "The text that goes with this message is longer than {} KB. Leave something out.",
                MAX_ALL_TEXT_BYTES / 1024
            );
        }
        Ok(ready)
    }

    /// A path of the project as it really is: links followed, `..` taken out, still inside the
    /// task's folder, and there. Gives it from the task's folder and in full.
    fn path_in(&self, root: &Path, path: &str) -> Result<(String, PathBuf)> {
        let shown = path.trim().trim_start_matches(['/', '\\']).replace('\\', "/");
        if shown.is_empty() {
            bail!("A file of the project needs its path.");
        }
        let real_root = crate::paths::real_path(root).with_context(|| "The task's folder is gone.".to_string())?;
        let Ok(full) = crate::paths::real_path(&real_root.join(&shown)) else {
            bail!("There is no `{shown}` in the task's folder. It may have been moved or deleted: leave it out.");
        };
        let Ok(inside) = full.strip_prefix(&real_root) else {
            bail!("`{shown}` is outside the task's folder. Only what is inside it can go with a message this way.");
        };
        let relative: Vec<String> =
            inside.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect();
        if relative.is_empty() {
            bail!("The task's folder itself is where the agent works already.");
        }
        Ok((relative.join("/"), full))
    }

    /// Writes the files of a checked message to disk, each into a folder of its own under its own name:
    /// an agent that is pointed at the copy then reads a file called what the user called it.
    pub(crate) fn keep_attached(&self, task_id: &str, ready: &mut [Ready]) -> Result<()> {
        for one in ready.iter_mut() {
            let Ready::Kept(kept) = one else { continue };
            let dir = self.attached_dir(task_id).join(&kept.id);
            std::fs::create_dir_all(&dir)?;
            let name = match kept.what {
                Some(what) => format!("{}.{}", kept.name, what.ending()),
                None => kept.name.clone(),
            };
            kept.path = dir.join(name);
            std::fs::write(&kept.path, &kept.bytes)?;
        }
        Ok(())
    }

    /// Checks what goes with a message and keeps it, off the event loop.
    pub(crate) async fn take_attached(
        self: &std::sync::Arc<Self>,
        row: &TaskRow,
        list: Vec<Attached>,
        takes: Takes,
        agent_name: &str,
    ) -> Result<Vec<Ready>> {
        if list.is_empty() {
            return Ok(vec![]);
        }
        let (manager, row, name) = (self.clone(), row.clone(), agent_name.to_string());
        tokio::task::spawn_blocking(move || manager.check_attached(&row, &list, takes, &name)).await?
    }

    /// Where a kept file is, the name it was given, and whether it is text. `None` for anything that is not
    /// the name of a kept file.
    pub fn attached(&self, task_id: &str, id: &str) -> Option<(PathBuf, String, bool)> {
        if !plain_id(task_id) || !plain_id(id) {
            return None;
        }
        let dir = self.attached_dir(task_id).join(id);
        // The folder holds the one file it was made for.
        let path = std::fs::read_dir(dir).ok()?.filter_map(|entry| entry.ok()).map(|entry| entry.path()).next()?;
        if !path.is_file() {
            return None;
        }
        let name = path.file_name()?.to_string_lossy().into_owned();
        let text = std::fs::read(&path).is_ok_and(|bytes| is_text(&bytes));
        Some((path, name, text))
    }

    /// Forgets what was kept for the messages of a task that is gone for good.
    pub(crate) fn drop_attached(&self, task_id: &str) {
        let _ = std::fs::remove_dir_all(self.attached_dir(task_id));
    }

    /// Everything a task changed so far, as text to send along with a message.
    pub fn changes_so_far(&self, task_id: &str) -> Result<Value> {
        let task = self.store().task(task_id)?;
        if task.branch.is_none() {
            bail!("This task works in a folder without git, so its changes cannot be told from the rest.");
        }
        let patch = crate::gitops::patch_so_far(Path::new(&task.cwd), task.base_branch.as_deref(), MAX_CHANGES_BYTES)?;
        if patch.files == 0 {
            bail!("Nothing has changed in this task so far.");
        }
        Ok(json!({ "text": patch.text, "files": patch.files, "cut": patch.cut }))
    }
}

/// How a text of `size` bytes reaches the agent: beside the message, in it, or as a file when it is too long for either.
fn how_text_goes(size: usize, takes: Takes, all_text: &mut usize) -> Sent {
    let most = if takes.typed { MAX_TYPED_BYTES } else { MAX_TEXT_BYTES };
    if size > most {
        return Sent::Link;
    }
    *all_text += size;
    if takes.embedded && !takes.typed { Sent::Embedded } else { Sent::Inline }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_goes_with_a_command_is_read() {
        let params = json!({ "attached": [
            { "kind": "path", "path": "src/a.ts" },
            { "kind": "file", "name": "a.pdf", "mimeType": "application/pdf", "data": "AA==" },
            { "kind": "file", "name": "shot.png", "mimeType": "image/png", "data": "AA==" },
            { "kind": "text", "name": "Pasted text", "what": "pasted", "text": "hello" },
            { "kind": "commit", "hash": "abc1234" }
        ] });
        let list = Attached::list_from(&params).unwrap();
        assert_eq!(list.len(), 5);
        // A picture is a picture, whichever list it came in.
        let (pictures, rest) = Attached::pictures_out_of(list);
        assert_eq!((pictures.len(), pictures[0].name.as_str(), rest.len()), (1, "shot.png", 4));
        assert!(matches!(&rest[0], Attached::Path(path) if path == "src/a.ts"));
        assert!(matches!(&rest[3], Attached::Commit(hash) if hash == "abc1234"));

        assert!(Attached::list_from(&json!({})).unwrap().is_empty());
        assert!(Attached::list_from(&json!({ "attached": [{ "kind": "path" }] })).is_err());
        assert!(Attached::list_from(&json!({ "attached": [{ "kind": "file", "name": "a" }] })).is_err());
        let unknown = Attached::list_from(&json!({ "attached": [{ "kind": "spell" }] })).unwrap_err();
        assert!(unknown.to_string().contains("does not know what to do with spell"));
    }

    #[test]
    fn a_name_is_safe_as_the_name_of_a_file() {
        assert_eq!(plain_name("C:\\docs\\spec v2.pdf", "file"), "spec v2.pdf");
        assert_eq!(plain_name("/tmp/../etc/passwd", "file"), "passwd");
        assert_eq!(plain_name("a:b?.txt", "file"), "a_b_.txt");
        assert_eq!(plain_name("..", "file"), "file");
        assert_eq!(plain_name(" \n ", "Text"), "Text");
        assert_eq!(plain_name(&"x".repeat(200), "file").chars().count(), 80);
    }

    #[test]
    fn a_path_becomes_an_address_any_agent_reads() {
        assert_eq!(file_uri(Path::new("/work/shop/src/a.ts")), "file:///work/shop/src/a.ts");
        assert_eq!(file_uri(Path::new("/work/my shop/ё#1.ts")), "file:///work/my%20shop/%D1%91%231.ts");
        assert_eq!(file_uri(Path::new("C:\\work\\a.ts")), "file:///C:/work/a.ts");
    }

    #[test]
    fn text_in_a_message_cannot_end_its_own_section() {
        assert_eq!(written_in("notes.txt", "one\ntwo\n"), "Attached by the user: notes.txt\n\n```\none\ntwo\n```");
        let fenced = written_in("README.md", "```js\ncode\n```");
        assert!(fenced.starts_with("Attached by the user: README.md\n\n````\n```js"));
        assert!(fenced.ends_with("```\n````"));
    }

    #[test]
    fn text_is_told_from_bytes_that_are_not() {
        assert!(is_text("plain words\n\twith a tab, and кириллица".as_bytes()));
        assert!(!is_text(b"%PDF-1.4\n\x00\x01\x02"));
        assert!(!is_text(&[0xff, 0xfe, 0x00]));
    }

    #[test]
    fn each_thing_goes_in_the_form_the_agent_takes() {
        let kept = |sent: Sent, what: Option<What>, text: &str| {
            Ready::Kept(KeptFile {
                id: "id-1".into(),
                name: "notes.txt".into(),
                mime_type: "text/plain".into(),
                bytes: text.as_bytes().to_vec(),
                what,
                sent,
                path: PathBuf::from("/data/attached/t/id-1/notes.txt"),
            })
        };
        let file = Ready::Path { path: "src/a.ts".into(), full: "/work/src/a.ts".into(), folder: false, size: 12 };
        let folder = Ready::Path { path: "src".into(), full: "/work/src".into(), folder: true, size: 96 };
        let commit =
            Ready::Commit { hash: "abc1234def".into(), short: "abc1234".into(), subject: "Add a limit".into() };

        // An agent that speaks the protocol: links to the files where they are, the text beside the message.
        let takes = Takes { audio: false, embedded: true, typed: false };
        let gone = along(&[file, folder, kept(Sent::Embedded, None, "hello"), commit], takes);
        assert_eq!(
            gone.blocks,
            vec![
                json!({ "type": "resource_link", "uri": "file:///work/src/a.ts", "name": "src/a.ts", "size": 12 }),
                json!({ "type": "resource_link", "uri": "file:///work/src", "name": "src", "mimeType": "inode/directory" }),
                json!({ "type": "resource", "resource": {
                    "uri": "file:///data/attached/t/id-1/notes.txt", "mimeType": "text/plain", "text": "hello"
                } }),
            ]
        );
        assert_eq!(
            gone.words,
            "Attached by the user: the commit abc1234 (\"Add a limit\"). Look at it with git if you need what it changed."
        );
        assert_eq!(gone.named[0], json!({ "kind": "path", "path": "src/a.ts", "folder": false }));
        assert_eq!(gone.named[2]["sent"], "embedded");
        assert_eq!(
            gone.named[3],
            json!({ "kind": "commit", "hash": "abc1234def", "short": "abc1234", "subject": "Add a limit" })
        );

        // One that takes no text beside the message has it written in; a file that is not text is pointed at.
        let gone = along(
            &[kept(Sent::Inline, Some(What::Pasted), "one\ntwo"), kept(Sent::Link, None, "%PDF")],
            Takes::default(),
        );
        assert_eq!(gone.words, "Attached by the user: notes.txt\n\n```\none\ntwo\n```");
        assert_eq!(gone.blocks.len(), 1);
        assert_eq!(gone.blocks[0]["type"], "resource_link");
        assert_eq!(gone.blocks[0]["uri"], "file:///data/attached/t/id-1/notes.txt");
        assert_eq!((gone.named[0]["kind"].as_str(), gone.named[0]["lines"].as_u64()), (Some("text"), Some(2)));
        assert_eq!(gone.named[0]["what"], "pasted");
        assert!(gone.named[1].get("what").is_none());

        // A program in a terminal gets words and nothing else.
        let typed = Takes { typed: true, ..Takes::default() };
        let file = Ready::Path { path: "src/a.ts".into(), full: "/work/src/a.ts".into(), folder: false, size: 12 };
        let folder = Ready::Path { path: "src".into(), full: "/work/src".into(), folder: true, size: 96 };
        let gone = along(&[file, folder, kept(Sent::Link, None, "%PDF")], typed);
        assert!(gone.blocks.is_empty());
        assert_eq!(
            gone.words,
            "Attached by the user: the file `src/a.ts` of the project.\n\n\
             Attached by the user: the folder `src` of the project.\n\n\
             Attached by the user: notes.txt, kept for you to read at `/data/attached/t/id-1/notes.txt`."
        );
    }

    #[test]
    fn long_text_is_pointed_at_instead_of_written_in() {
        let mut all = 0;
        assert_eq!(how_text_goes(100, Takes::default(), &mut all), Sent::Inline);
        assert_eq!(how_text_goes(100, Takes { embedded: true, ..Takes::default() }, &mut all), Sent::Embedded);
        assert_eq!(
            how_text_goes(MAX_TEXT_BYTES + 1, Takes { embedded: true, ..Takes::default() }, &mut all),
            Sent::Link
        );
        // Only what goes into the message counts towards what a message holds.
        assert_eq!(all, 200);
        let typed = Takes { typed: true, embedded: true, audio: true };
        assert_eq!(how_text_goes(MAX_TYPED_BYTES, typed, &mut all), Sent::Inline);
        assert_eq!(how_text_goes(MAX_TYPED_BYTES + 1, typed, &mut all), Sent::Link);
    }

    #[test]
    fn an_agent_told_the_conversation_again_hears_what_was_attached() {
        let event = json!({ "attached": [
            { "kind": "path", "path": "src/a.ts", "folder": false },
            { "kind": "file", "id": "x", "name": "spec.pdf" },
            { "kind": "text", "id": "y", "name": "Pasted text" },
            { "kind": "commit", "hash": "abc1234def", "short": "abc1234", "subject": "Add a limit" }
        ] });
        assert_eq!(told_again(&event).unwrap(), "(attached: `src/a.ts`, spec.pdf, Pasted text, commit abc1234)");
        assert!(told_again(&json!({ "attached": [] })).is_none());
        assert!(told_again(&json!({})).is_none());
    }

    #[test]
    fn parts_of_a_message_are_joined_without_empty_room() {
        assert_eq!(joined("a", "b"), "a\n\nb");
        assert_eq!(joined("", "b"), "b");
        assert_eq!(joined("a", " "), "a");
    }
}
