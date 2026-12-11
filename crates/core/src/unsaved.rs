//! What the user typed and has not saved yet, kept by the core so that it
//! outlives the window: closing it, quitting the app, a crash or a killed process.
//!
//! The interface sends the text of every open file with edits that are not
//! saved a moment after each edit, and the tabs of the task with their places.
//! At the next start it reads them back and opens the task as it was left.
//!
//! The copies live in the editor's data folder, never in the project:
//! `unsaved/<project>/<task>/layout.json` holds the tabs, and
//! `unsaved/<project>/<task>/files/<name>.json` one file each. Every write goes
//! to a file of its own first and is then renamed over the old one, so a
//! process killed in the middle of a write leaves the copy before it, whole.
//!
//! A save of the file throws its copy away; so does a copy that reads the same
//! as the file on disk. A task that is archived keeps its copies for as long as
//! a deleted file is kept, then they go.

use crate::files::version_of;
use crate::tasks::Manager;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime};

/// The largest file a copy is kept of: the largest the editor opens.
pub const MAX_FILE_BYTES: usize = 16 * 1024 * 1024;
/// The most room the steps of undo of one file may take. Past it they are left out, and undo starts anew.
pub const MAX_UNDO_BYTES: usize = 2 * 1024 * 1024;
/// All copies of one project together.
pub const MAX_PROJECT_BYTES: u64 = 64 * 1024 * 1024;
/// What the tabs of a task with their places may take.
const MAX_LAYOUT_BYTES: usize = 1024 * 1024;
/// How long the copies of an archived task are kept: as long as a deleted file.
const ARCHIVED_KEPT_FOR: Duration = Duration::from_secs(30 * 24 * 60 * 60);
const MB: usize = 1024 * 1024;

/// "Keep mine" was pressed: the user chose their text over the version on disk named here.
/// `None` until that version has been read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KeptOver {
    pub version: Option<String>,
}

/// The text of one file as the user left it, not saved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileCopy {
    /// The file, relative to the task's folder.
    pub path: String,
    pub text: String,
    /// The version on disk the edits were made on. `None`: save over whatever is there.
    pub version: Option<String>,
    #[serde(default)]
    pub kept_over: Option<KeptOver>,
    /// The steps the editor goes back through with undo, as the editor wrote them down for this
    /// very text. The core keeps them and does not look into them. Left out when there are none,
    /// and when they would take more room than `MAX_UNDO_BYTES`: the text is kept all the same.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub undo: Option<Value>,
    /// When the copy was written, in milliseconds since 1970. Set by the core.
    #[serde(default)]
    pub at: u64,
}

/// What could not be kept, and why. `path` is `None` for the tabs themselves.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Problem {
    pub path: Option<String>,
    pub message: String,
}

/// What the interface sends: the tabs (when they changed), the copies that
/// changed, and the files whose copies are not needed any more.
#[derive(Debug, Default, Deserialize)]
pub struct Put {
    #[serde(default)]
    pub layout: Option<Value>,
    #[serde(default)]
    pub files: Vec<FileCopy>,
    #[serde(default)]
    pub drop: Vec<String>,
}

/// What was kept of one task.
#[derive(Debug, Default, Serialize)]
pub struct TaskCopies {
    pub layout: Option<Value>,
    pub files: Vec<FileCopy>,
}

/// The copies on disk, under one folder of the data folder.
pub struct Copies {
    root: PathBuf,
}

/// What names the file a copy is kept in: a hash of its path, so any path makes a plain name.
fn file_name(path: &str) -> String {
    format!("{}.json", version_of(path.as_bytes()))
}

/// A name for a file written next to its place before it takes that place.
fn temporary(next_to: &Path) -> PathBuf {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let name = next_to.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    next_to.with_file_name(format!(".{name}.{}-{n}.tmp", std::process::id()))
}

/// Writes a file whole or not at all: a process killed in the middle leaves the old one as it was.
fn write_whole(target: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    if let Some(folder) = target.parent() {
        std::fs::create_dir_all(folder)?;
    }
    let scratch = temporary(target);
    let written = (|| {
        let mut file = std::fs::File::create(&scratch)?;
        file.write_all(bytes)?;
        // On disk, not only in the system's cache, before it takes the old one's place.
        file.sync_all()?;
        std::fs::rename(&scratch, target)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&scratch);
    }
    written
}

/// The size of everything under a folder, in bytes.
fn size_of(folder: &Path) -> u64 {
    let Ok(entries) = std::fs::read_dir(folder) else { return 0 };
    entries
        .flatten()
        .map(|entry| match entry.file_type() {
            Ok(kind) if kind.is_dir() => size_of(&entry.path()),
            Ok(_) => entry.metadata().map(|meta| meta.len()).unwrap_or(0),
            Err(_) => 0,
        })
        .sum()
}

fn now_ms() -> u64 {
    crate::tasks::now_ms()
}

/// What an error of the disk says to a person.
fn said(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::PermissionDenied => "the editor may not write to its data folder".into(),
        std::io::ErrorKind::StorageFull => "the disk is full".into(),
        std::io::ErrorKind::QuotaExceeded => "the disk quota is used up".into(),
        std::io::ErrorKind::ReadOnlyFilesystem => "the disk is read-only".into(),
        _ => error.to_string(),
    }
}

impl Copies {
    /// The copies kept under `<data>/unsaved`.
    pub fn new(data_dir: &Path) -> Self {
        Self { root: data_dir.join("unsaved") }
    }

    fn project_folder(&self, project_id: &str) -> PathBuf {
        self.root.join(project_id)
    }

    fn task_folder(&self, project_id: &str, task_id: &str) -> PathBuf {
        self.project_folder(project_id).join(task_id)
    }

    fn copy_file(&self, project_id: &str, task_id: &str, path: &str) -> PathBuf {
        self.task_folder(project_id, task_id).join("files").join(file_name(path))
    }

    /// Everything kept of a task. A copy that cannot be read is left out and said in the log.
    pub fn read(&self, project_id: &str, task_id: &str) -> TaskCopies {
        let folder = self.task_folder(project_id, task_id);
        let layout = std::fs::read(folder.join("layout.json")).ok().and_then(|bytes| {
            serde_json::from_slice::<Value>(&bytes)
                .map_err(|error| tracing::warn!("The tabs kept for task {task_id} cannot be read: {error}"))
                .ok()
        });
        let mut files = Vec::new();
        if let Ok(entries) = std::fs::read_dir(folder.join("files")) {
            for entry in entries.flatten() {
                let place = entry.path();
                // What a write that was cut short left behind is not a copy.
                if place.extension().is_none_or(|ending| ending != "json") {
                    continue;
                }
                match std::fs::read(&place)
                    .map_err(anyhow::Error::from)
                    .and_then(|bytes| serde_json::from_slice::<FileCopy>(&bytes).context("not a copy of a file"))
                {
                    Ok(copy) if place.file_name().is_some_and(|name| *name == *file_name(&copy.path)) => {
                        files.push(copy)
                    }
                    Ok(_) => tracing::warn!("{} is not where a copy of its file belongs", place.display()),
                    Err(error) => {
                        tracing::warn!("A copy of an unsaved file cannot be read, {}: {error:#}", place.display())
                    }
                }
            }
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        TaskCopies { layout, files }
    }

    /// Keeps what the interface sent. Whatever cannot be kept is said, the rest is kept all the same.
    pub fn put(&self, project_id: &str, task_id: &str, put: Put) -> Vec<Problem> {
        let mut problems = Vec::new();
        for path in &put.drop {
            self.drop_file(project_id, task_id, path);
        }
        if let Some(layout) = put.layout {
            let bytes = layout.to_string().into_bytes();
            if bytes.len() > MAX_LAYOUT_BYTES {
                problems.push(Problem { path: None, message: "The list of open tabs is too long to keep".into() });
            } else if let Err(error) = write_whole(&self.task_folder(project_id, task_id).join("layout.json"), &bytes) {
                problems.push(Problem {
                    path: None,
                    message: format!("The open tabs could not be kept: {}", said(&error)),
                });
            }
        }
        for mut copy in put.files {
            let place = self.copy_file(project_id, task_id, &copy.path);
            if copy.text.len() > MAX_FILE_BYTES {
                problems.push(Problem {
                    path: Some(copy.path.clone()),
                    message: format!(
                        "No copy is kept of a file over {} MB. Save it to keep your edits",
                        MAX_FILE_BYTES / MB
                    ),
                });
                continue;
            }
            // The steps of undo go with the text while they are of a reasonable size. They are a help,
            // not the text: too large, they are left out and nothing is refused.
            let undo_bytes = copy.undo.as_ref().map_or(0, |undo| undo.to_string().len());
            if undo_bytes > MAX_UNDO_BYTES {
                copy.undo = None;
            }
            let undo_bytes = if copy.undo.is_some() { undo_bytes } else { 0 };
            // What the project's copies would take with this one in place of the one it replaces.
            let replaced = std::fs::metadata(&place).map(|meta| meta.len()).unwrap_or(0);
            let total = size_of(&self.project_folder(project_id)).saturating_sub(replaced)
                + copy.text.len() as u64
                + undo_bytes as u64;
            if total > MAX_PROJECT_BYTES {
                problems.push(Problem {
                    path: Some(copy.path.clone()),
                    message: format!(
                        "The copies of unsaved files of this project would take more than {} MB. Save some files to keep the rest safe",
                        MAX_PROJECT_BYTES / MB as u64
                    ),
                });
                continue;
            }
            copy.at = now_ms();
            let bytes = match serde_json::to_vec(&copy) {
                Ok(bytes) => bytes,
                Err(error) => {
                    problems.push(Problem { path: Some(copy.path.clone()), message: error.to_string() });
                    continue;
                }
            };
            if let Err(error) = write_whole(&place, &bytes) {
                tracing::warn!("Could not keep a copy of {} of task {task_id}: {error}", copy.path);
                problems.push(Problem {
                    path: Some(copy.path.clone()),
                    message: format!("No copy could be kept: {}", said(&error)),
                });
            }
        }
        problems
    }

    /// Throws away the copy of one file, if there is one.
    pub fn drop_file(&self, project_id: &str, task_id: &str, path: &str) {
        let place = self.copy_file(project_id, task_id, path);
        match std::fs::remove_file(&place) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => tracing::warn!("Could not throw away the copy of {path}: {error}"),
        }
    }

    /// Whether any file of the task has a copy.
    pub fn has_copies(&self, project_id: &str, task_id: &str) -> bool {
        std::fs::read_dir(self.task_folder(project_id, task_id).join("files"))
            .is_ok_and(|mut entries| entries.any(|entry| entry.is_ok()))
    }

    /// Notes that the task was archived: from now on its copies are kept for a while, not for ever.
    pub fn archived(&self, project_id: &str, task_id: &str) {
        let folder = self.task_folder(project_id, task_id);
        if !folder.exists() {
            return;
        }
        if !self.has_copies(project_id, task_id) {
            let _ = std::fs::remove_dir_all(&folder);
            return;
        }
        if let Err(error) = write_whole(&folder.join("archived"), now_ms().to_string().as_bytes()) {
            tracing::warn!("Could not note that the copies of task {task_id} belong to an archived task: {error}");
        }
    }

    /// Throws away what is kept of tasks that are no longer open: the copies of an archived task once
    /// they are older than a deleted file is kept, and anything of a task that is gone altogether.
    /// `open` is every task that is not archived.
    pub fn empty_old(&self, open: &HashSet<String>) {
        let Ok(projects) = std::fs::read_dir(&self.root) else { return };
        let now = SystemTime::now();
        for project in projects.flatten() {
            let Ok(tasks) = std::fs::read_dir(project.path()) else { continue };
            for task in tasks.flatten() {
                let name = task.file_name().to_string_lossy().into_owned();
                if open.contains(&name) {
                    continue;
                }
                // Since when the task is archived; a folder that never got the note counts from its last change.
                let since = std::fs::metadata(task.path().join("archived"))
                    .or_else(|_| task.metadata())
                    .and_then(|meta| meta.modified())
                    .ok()
                    .and_then(|at| now.duration_since(at).ok());
                if since.is_none_or(|age| age > ARCHIVED_KEPT_FOR) {
                    let _ = std::fs::remove_dir_all(task.path());
                }
            }
            // An empty project folder is removed; one that still holds something is left alone.
            let _ = std::fs::remove_dir(project.path());
        }
    }
}

/// The windows asked to send what they have not sent yet, before the app closes.
#[derive(Default)]
pub struct Flushes {
    next: AtomicU64,
    /// For each ask still open, the windows that have answered it.
    answered: Mutex<HashMap<u64, HashSet<u64>>>,
    wake: tokio::sync::Notify,
}

impl Flushes {
    /// Something changed that a flush may be waiting for: an answer, or a window that went away.
    pub(crate) fn wake(&self) {
        self.wake.notify_waiters();
    }
}

impl Manager {
    fn copies(&self) -> Copies {
        Copies::new(self.data_root())
    }

    /// Which project a task belongs to, for where its copies are kept.
    fn project_of(&self, task_id: &str) -> Result<String> {
        Ok(self.store().task(task_id)?.project_id)
    }

    /// The tabs of a task and the copies of its unsaved files, as they were left.
    pub fn unsaved_read(&self, task_id: &str) -> Result<Value> {
        let project = self.project_of(task_id)?;
        let kept = self.copies().read(&project, task_id);
        Ok(serde_json::to_value(kept)?)
    }

    /// Keeps the tabs of a task and the copies the interface sent, and throws away those it no longer needs.
    /// A copy that reads the same as the file on disk is not needed either: it is thrown away instead.
    pub fn unsaved_put(&self, task_id: &str, mut put: Put) -> Result<Value> {
        let project = self.project_of(task_id)?;
        let root = self.cwd(task_id)?;
        let (same, differ): (Vec<_>, Vec<_>) = put
            .files
            .into_iter()
            .partition(|copy| crate::files::read_text(&root, &copy.path).is_ok_and(|disk| disk.text == copy.text));
        put.drop.extend(same.into_iter().map(|copy| copy.path));
        put.files = differ;
        let problems = self.copies().put(&project, task_id, put);
        Ok(json!({ "problems": problems }))
    }

    /// The file was saved: its copy is not needed any more.
    pub fn unsaved_saved(&self, task_id: &str, path: &str) {
        if let Ok(project) = self.project_of(task_id) {
            self.copies().drop_file(&project, task_id, path);
        }
    }

    /// Called as a task is archived, while it can still be found.
    pub(crate) fn unsaved_archived(&self, task_id: &str) {
        if let Ok(project) = self.project_of(task_id) {
            self.copies().archived(&project, task_id);
        }
    }

    /// At start: what is kept of tasks that are archived or gone is thrown away once it is old.
    pub(crate) fn unsaved_empty_old(&self) {
        let Ok(tasks) = self.store().tasks() else { return };
        let open = tasks.into_iter().map(|task| task.id).collect();
        self.copies().empty_old(&open);
    }

    /// Asks every window to send what it has not sent yet, and waits until each has answered,
    /// has gone away, or `within` has passed. Returns whether every window answered.
    pub async fn flush_unsaved(&self, within: Duration) -> bool {
        let windows = self.notifier.window_ids();
        if windows.is_empty() {
            return true;
        }
        let ticket = self.flushes.next.fetch_add(1, Ordering::SeqCst) + 1;
        self.flushes.answered.lock().unwrap().insert(ticket, HashSet::new());
        self.broadcast("unsaved.flush", json!({ "ticket": ticket }));
        let deadline = tokio::time::Instant::now() + within;
        let all = loop {
            // Made before the look, so an answer that comes between the look and the wait is not missed.
            let woken = self.flushes.wake.notified();
            let open = self.notifier.window_ids();
            let done = {
                let answered = self.flushes.answered.lock().unwrap();
                let answered = answered.get(&ticket);
                windows
                    .iter()
                    .filter(|window| open.contains(window))
                    .all(|window| answered.is_some_and(|answered| answered.contains(window)))
            };
            if done {
                break true;
            }
            if tokio::time::timeout_at(deadline, woken).await.is_err() {
                break false;
            }
        };
        self.flushes.answered.lock().unwrap().remove(&ticket);
        all
    }

    /// A window has sent everything it had, as asked by `flush_unsaved`.
    pub fn unsaved_flushed(&self, window: u64, ticket: u64) {
        if let Some(answered) = self.flushes.answered.lock().unwrap().get_mut(&ticket) {
            answered.insert(window);
        }
        self.flushes.wake();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-unsaved-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn copy(path: &str, text: &str) -> FileCopy {
        FileCopy {
            path: path.into(),
            text: text.into(),
            version: Some("v1".into()),
            kept_over: None,
            undo: None,
            at: 0,
        }
    }

    fn put(files: Vec<FileCopy>) -> Put {
        Put { files, ..Put::default() }
    }

    #[test]
    fn the_steps_of_undo_go_with_the_text_and_are_left_out_when_they_are_too_many() {
        let data = sandbox("undo");
        let store = Copies::new(&data);
        let steps = json!({ "history": { "done": [{ "changes": [3, [0, "abc"]] }], "undone": [] } });
        let mut with_steps = copy("src/a.ts", "let a = 1;\n");
        with_steps.undo = Some(steps.clone());
        // Far more than is kept: the text stays, the steps go, and nothing is called a problem.
        let mut with_too_many = copy("src/b.ts", "let b = 2;\n");
        with_too_many.undo = Some(json!({ "history": "x".repeat(MAX_UNDO_BYTES + 1) }));
        assert_eq!(store.put("p1", "t1", put(vec![with_steps, with_too_many, copy("src/c.ts", "c")])), vec![]);

        let kept = store.read("p1", "t1");
        let of = |path: &str| kept.files.iter().find(|file| file.path == path).unwrap();
        assert_eq!(of("src/a.ts").undo, Some(steps));
        assert_eq!((of("src/b.ts").text.as_str(), &of("src/b.ts").undo), ("let b = 2;\n", &None));
        assert_eq!(of("src/c.ts").undo, None);
        // A copy without steps is written as before: an older editor reads it the same.
        let written = std::fs::read_to_string(store.copy_file("p1", "t1", "src/c.ts")).unwrap();
        assert!(!written.contains("undo"), "{written}");
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_copy_and_the_tabs_are_read_back_as_they_were_kept() {
        let data = sandbox("round");
        let store = Copies::new(&data);
        let layout =
            json!({ "tabs": [{ "path": "src/a.ts", "anchor": 3, "head": 5, "top": 1 }], "current": "src/a.ts" });
        let mut kept_over = copy("src/b.ts", "mine");
        kept_over.version = None;
        kept_over.kept_over = Some(KeptOver { version: Some("v9".into()) });
        let problems = store.put(
            "p1",
            "t1",
            Put {
                layout: Some(layout.clone()),
                files: vec![copy("src/a.ts", "let a = 1;\nlet ü = 'ü';\n"), kept_over.clone()],
                drop: vec![],
            },
        );
        assert_eq!(problems, vec![]);

        let kept = store.read("p1", "t1");
        assert_eq!(kept.layout, Some(layout));
        assert_eq!(kept.files.len(), 2);
        assert_eq!(kept.files[0].path, "src/a.ts");
        assert_eq!(kept.files[0].text, "let a = 1;\nlet ü = 'ü';\n");
        assert_eq!(kept.files[0].version.as_deref(), Some("v1"));
        assert!(kept.files[0].at > 0, "the core notes when the copy was written");
        assert_eq!(kept.files[1].kept_over, kept_over.kept_over);
        assert_eq!(kept.files[1].version, None);
        // Another task of the same project keeps its own.
        assert!(store.read("p1", "t2").files.is_empty());
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_newer_copy_takes_the_place_of_the_older_one_and_a_dropped_one_is_gone() {
        let data = sandbox("replace");
        let store = Copies::new(&data);
        store.put("p1", "t1", put(vec![copy("a.txt", "one"), copy("b.txt", "two")]));
        store.put("p1", "t1", put(vec![copy("a.txt", "one more")]));
        let kept = store.read("p1", "t1");
        assert_eq!(
            kept.files.iter().map(|c| (c.path.as_str(), c.text.as_str())).collect::<Vec<_>>(),
            [("a.txt", "one more"), ("b.txt", "two")]
        );

        store.put("p1", "t1", Put { drop: vec!["b.txt".into(), "never-kept.txt".into()], ..Put::default() });
        store.drop_file("p1", "t1", "a.txt");
        assert!(store.read("p1", "t1").files.is_empty());
        assert!(!store.has_copies("p1", "t1"));
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn what_a_cut_short_write_left_behind_is_not_read_as_a_copy() {
        let data = sandbox("torn");
        let store = Copies::new(&data);
        store.put("p1", "t1", put(vec![copy("a.txt", "whole")]));
        let files = data.join("unsaved/p1/t1/files");
        // A process killed in the middle of a write leaves its scratch file and the old copy.
        std::fs::write(files.join(".x.json.123-0.tmp"), "{\"path\":\"a.txt\",\"te").unwrap();
        // A copy damaged some other way, and one that sits under a name not its own.
        std::fs::write(files.join("0000000000000000.json"), "not json").unwrap();
        std::fs::write(files.join("1111111111111111.json"), serde_json::to_vec(&copy("b.txt", "lost")).unwrap())
            .unwrap();
        std::fs::write(data.join("unsaved/p1/t1/layout.json"), "{ cut sho").unwrap();
        let kept = store.read("p1", "t1");
        assert_eq!(kept.files.len(), 1);
        assert_eq!(kept.files[0].text, "whole");
        assert_eq!(kept.layout, None, "tabs that cannot be read are as good as none");
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn a_file_over_the_limit_is_refused_with_a_reason_and_the_others_are_kept() {
        let data = sandbox("large");
        let store = Copies::new(&data);
        let large = "x".repeat(MAX_FILE_BYTES + 1);
        let problems = store.put("p1", "t1", put(vec![copy("big.log", &large), copy("small.txt", "fine")]));
        assert_eq!(problems.len(), 1);
        assert_eq!(problems[0].path.as_deref(), Some("big.log"));
        assert!(problems[0].message.contains("over 16 MB"), "{}", problems[0].message);
        assert_eq!(store.read("p1", "t1").files.len(), 1);
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn the_copies_of_one_project_together_stay_under_their_limit() {
        let data = sandbox("project");
        let store = Copies::new(&data);
        let ten = "y".repeat(10 * MB);
        for n in 0..6 {
            let problems = store.put("p1", &format!("t{n}"), put(vec![copy("a.txt", &ten)]));
            assert_eq!(problems, vec![], "copy {n} fits");
        }
        // The seventh would be over 64 MB for the project...
        let problems = store.put("p1", "t6", put(vec![copy("a.txt", &ten)]));
        assert_eq!(problems.len(), 1);
        assert!(problems[0].message.contains("more than 64 MB"), "{}", problems[0].message);
        // ...while a copy that replaces one of the same size still fits, and another project has room of its own.
        assert_eq!(store.put("p1", "t0", put(vec![copy("a.txt", &ten)])), vec![]);
        assert_eq!(store.put("p2", "t0", put(vec![copy("a.txt", &ten)])), vec![]);
        std::fs::remove_dir_all(data).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_data_folder_that_cannot_be_written_is_said_plainly() {
        use std::os::unix::fs::PermissionsExt;
        let data = sandbox("readonly");
        let store = Copies::new(&data);
        std::fs::create_dir_all(data.join("unsaved")).unwrap();
        std::fs::set_permissions(data.join("unsaved"), std::fs::Permissions::from_mode(0o500)).unwrap();
        let problems = store.put(
            "p1",
            "t1",
            Put { layout: Some(json!({ "tabs": [] })), files: vec![copy("a.txt", "mine")], drop: vec![] },
        );
        std::fs::set_permissions(data.join("unsaved"), std::fs::Permissions::from_mode(0o700)).unwrap();
        // Running as root writes anyway; then there is nothing to tell.
        if !problems.is_empty() {
            assert_eq!(problems.len(), 2);
            assert_eq!(problems[0].path, None);
            assert!(problems[0].message.contains("may not write to its data folder"), "{}", problems[0].message);
            assert_eq!(problems[1].path.as_deref(), Some("a.txt"));
            assert!(problems[1].message.starts_with("No copy could be kept"), "{}", problems[1].message);
        }
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn an_archived_task_keeps_its_copies_for_a_while_and_an_open_one_for_good() {
        let data = sandbox("archived");
        let store = Copies::new(&data);
        store.put("p1", "open", put(vec![copy("a.txt", "mine")]));
        store.put("p1", "archived", put(vec![copy("a.txt", "mine")]));
        store.put("p1", "nothing", Put { layout: Some(json!({ "tabs": [] })), ..Put::default() });
        store.archived("p1", "archived");
        store.archived("p1", "nothing");
        let open: HashSet<String> = ["open".to_string()].into();

        store.empty_old(&open);
        assert!(store.has_copies("p1", "open"));
        assert!(store.has_copies("p1", "archived"), "archived today: still kept");
        assert!(!data.join("unsaved/p1/nothing").exists(), "a task with no copies keeps nothing once archived");

        // A month and a day later.
        let long_ago = SystemTime::now() - ARCHIVED_KEPT_FOR - Duration::from_secs(86_400);
        let note = std::fs::File::options().write(true).open(data.join("unsaved/p1/archived/archived")).unwrap();
        note.set_modified(long_ago).unwrap();
        store.empty_old(&open);
        assert!(!data.join("unsaved/p1/archived").exists());
        assert!(store.has_copies("p1", "open"));
        std::fs::remove_dir_all(data).unwrap();
    }
}
