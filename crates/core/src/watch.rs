//! Watching the folders of tasks for what happens in them from outside the editor.
//!
//! The file tree of a task reads a folder when it is opened, and "who wrote what" is looked at
//! when the editor saves or an agent ends a step. A folder made in a terminal, a file an agent
//! or another program wrote: nobody would say that they are there. This module does. While a
//! window shows a task, its folder is watched; what happens there is gathered for a moment and
//! handed on as one batch: which folders have other entries now, which files changed.
//!
//! Two things keep it light:
//!
//! - A flood (`npm install`, a new `venv`: thousands of files in seconds) is not passed on file
//!   by file. A batch names sixty-four places at most; past that it only says "much changed",
//!   and the next batch waits a second.
//! - How a folder is watched depends on the system (see `How`). macOS and Windows watch a whole
//!   tree with one watch, whatever is in it. Linux needs a watch for every folder, so there the
//!   folders that hold no source (`node_modules`, a `venv`, a build cache, what `.gitignore`
//!   names) are left out, except those the user has opened in the tree.
//!
//! What git keeps for itself in `.git` is never reported.

use crate::tasks::Manager;
use ::notify::event::ModifyKind;
use ::notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use anyhow::{Context, Result};
use ignore::gitignore::{Gitignore, GitignoreBuilder};
use serde_json::json;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// How long nothing must happen in a folder before what happened is handed on.
const QUIET: Duration = Duration::from_millis(120);
/// The longest a change waits to be handed on while more keep coming.
const LONGEST_WAIT: Duration = Duration::from_millis(400);
/// How long the next batch waits after one that was too large to name its places.
const AFTER_A_FLOOD: Duration = Duration::from_millis(1000);
/// How many folders, and how many files, one batch names.
const MOST_NAMED: usize = 64;
/// How many folders of one task get a watch of their own, where each needs one.
const MOST_FOLDERS: usize = 4096;
/// The pause between two looks at "who wrote what" while a task's files keep changing.
const BETWEEN_SWEEPS: Duration = Duration::from_millis(500);

/// How the folder of a task is watched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum How {
    /// One watch on the task's folder covers everything under it. What macOS and Windows offer:
    /// it costs the same whatever the folder holds.
    Whole,
    /// A watch on every folder that is worth one. What Linux offers; a watch there is a thing
    /// the system counts, so folders of dependencies and caches get none.
    Folders,
}

impl How {
    /// The way that suits the system the core runs on.
    pub fn here() -> Self {
        if cfg!(any(target_os = "macos", windows)) { How::Whole } else { How::Folders }
    }
}

/// What happened in the folder of one task since the last batch.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Batch {
    pub task_id: String,
    /// The folders that have other entries now: something was made, removed or renamed in
    /// them. Relative to the task's folder, with forward slashes; "" is the task's folder itself.
    pub folders: Vec<String>,
    /// The files and folders that were touched, the same way.
    pub paths: Vec<String>,
    /// More happened than is named above: everything on screen is worth another look.
    pub all: bool,
    /// Something changed that is not a dependency, a cache or ignored by git: worth a look at
    /// who wrote what.
    pub tracked: bool,
}

/// Who is told what happened. Called from the watch's own thread.
pub type Sink = Arc<dyn Fn(Batch) + Send + Sync>;

/// What is gathered for a task until it is handed on.
#[derive(Default)]
struct Pending {
    folders: BTreeSet<String>,
    paths: BTreeSet<String>,
    all: bool,
    tracked: bool,
    /// When the first and the last of it was heard.
    first: Option<Instant>,
    last: Option<Instant>,
}

impl Pending {
    fn name(set: &mut BTreeSet<String>, all: &mut bool, one: String) {
        if set.len() < MOST_NAMED || set.contains(&one) {
            set.insert(one);
        } else {
            *all = true;
        }
    }
}

/// The folder of one task while somebody looks at it.
struct Watched {
    root: PathBuf,
    /// The windows that show the task, each with the folders it has open in its tree.
    viewers: HashMap<u64, BTreeSet<String>>,
    watcher: RecommendedWatcher,
    how: How,
    /// With `How::Folders`: the folders that have a watch.
    folders: HashSet<PathBuf>,
    /// What the `.gitignore` at the top of the folder names, when there is one.
    ignored: Option<Gitignore>,
    pending: Pending,
    /// When the last batch was handed on, and whether it was a flood.
    handed_on: Option<(Instant, bool)>,
}

/// A change as the system reported it, with the task whose folder it is in.
struct Heard {
    task_id: String,
    event: ::notify::Result<::notify::Event>,
}

struct Inner {
    how: How,
    tasks: Mutex<HashMap<String, Watched>>,
    /// The way to the thread that gathers changes, once it runs.
    queue: Mutex<Option<mpsc::Sender<Heard>>>,
    /// Tasks whose files are being looked at for "who wrote what"; true when more changed meanwhile.
    sweeping: Mutex<HashMap<String, bool>>,
}

/// Watches the folders of the tasks that are on screen somewhere.
pub struct Watch {
    inner: Arc<Inner>,
}

impl Default for Watch {
    fn default() -> Self {
        Self::new(How::here())
    }
}

/// The parts of a path inside the task's folder, or `None` for a path outside it.
fn parts_of(root: &Path, path: &Path) -> Option<Vec<String>> {
    let inside = path.strip_prefix(root).ok()?;
    Some(inside.components().map(|part| part.as_os_str().to_string_lossy().into_owned()).collect())
}

/// A folder nobody edits by hand and programs fill with thousands of files: the packages of
/// Node, a Python environment, or a cache that says so the way caches do.
fn is_heavy(dir: &Path) -> bool {
    dir.file_name().is_some_and(|name| name == "node_modules")
        || dir.join("pyvenv.cfg").is_file()
        || dir.join("CACHEDIR.TAG").is_file()
}

/// Whether `dir`, or a folder above it inside `root`, is such a folder.
fn in_heavy(root: &Path, dir: &Path) -> bool {
    dir.ancestors().take_while(|above| above.starts_with(root) && *above != root).any(is_heavy)
}

fn rules_of(root: &Path) -> Option<Gitignore> {
    let file = root.join(".gitignore");
    if !file.is_file() {
        return None;
    }
    let mut builder = GitignoreBuilder::new(root);
    builder.add(file);
    builder.build().ok()
}

impl Watched {
    fn is_ignored(&self, inside: &Path, is_dir: bool) -> bool {
        self.ignored.as_ref().is_some_and(|rules| rules.matched_path_or_any_parents(inside, is_dir).is_ignore())
    }

    /// Gives `dir` a watch of its own, and every folder under it that is worth one.
    fn watch_tree(&mut self, dir: &Path) {
        let mut walk = ignore::WalkBuilder::new(dir);
        // Hidden folders are folders like any other; `.gitignore` counts in a folder without git too.
        walk.hidden(false).require_git(false).follow_links(false);
        let top = dir.to_path_buf();
        walk.filter_entry(move |entry| {
            let is_dir = entry.file_type().is_some_and(|kind| kind.is_dir());
            is_dir && entry.file_name() != ".git" && (entry.path() == top || !is_heavy(entry.path()))
        });
        for entry in walk.build().flatten() {
            self.watch_one(entry.path());
        }
    }

    /// Gives one folder a watch, unless it has one or the task has as many as it gets.
    fn watch_one(&mut self, dir: &Path) {
        if self.folders.contains(dir) || self.folders.len() >= MOST_FOLDERS {
            return;
        }
        match self.watcher.watch(dir, RecursiveMode::NonRecursive) {
            Ok(()) => {
                self.folders.insert(dir.to_path_buf());
            }
            // Gone again already, or the system has no watch left to give: the tree then learns
            // of this folder's changes the next time it is opened.
            Err(error) => tracing::debug!("Could not watch {}: {error}", dir.display()),
        }
    }

    /// Keeps the watches in step with the folders, where each folder has its own: a new folder
    /// gets one, a folder that is gone gives its up.
    fn keep_up(&mut self, path: &Path) {
        if self.how != How::Folders {
            return;
        }
        if path.is_dir() && !path.is_symlink() {
            if self.folders.contains(path) {
                return;
            }
            let inside = path.strip_prefix(&self.root).unwrap_or(path).to_path_buf();
            if !in_heavy(&self.root, path) && !self.is_ignored(&inside, true) {
                self.watch_tree(path);
            }
        } else if !path.exists() {
            let gone: Vec<PathBuf> = self.folders.iter().filter(|dir| dir.starts_with(path)).cloned().collect();
            for dir in gone {
                let _ = self.watcher.unwatch(&dir);
                self.folders.remove(&dir);
            }
        }
    }

    /// Watches the folders the windows have open, whatever they hold: a `node_modules` the user
    /// looks into is followed like any other folder, only not what is under it.
    fn watch_open(&mut self) {
        if self.how != How::Folders {
            return;
        }
        let open: Vec<PathBuf> = self
            .viewers
            .values()
            .flatten()
            .filter(|folder| !folder.split('/').any(|part| part == ".." || part == ".git"))
            .map(|folder| self.root.join(folder))
            .collect();
        for dir in open {
            if dir.is_dir() {
                self.watch_one(&dir);
            }
        }
    }

    /// Takes one change in: where it was, and what it says about the folders and the files.
    fn take_in(&mut self, event: &::notify::Event, now: Instant) {
        // Reading a file changes nothing.
        if matches!(event.kind, EventKind::Access(_)) {
            return;
        }
        // Text or dates of a file changed: the folder it is in lists the same entries as before.
        let same_entries = matches!(event.kind, EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_)));
        for path in &event.paths {
            let Some(parts) = parts_of(&self.root, path) else { continue };
            let Some(name) = parts.last() else { continue };
            if name == ".DS_Store" || parts.iter().any(|part| part == ".git") {
                continue;
            }
            let inside: PathBuf = parts.iter().collect();
            if parts.len() == 1 && name == ".gitignore" {
                self.ignored = rules_of(&self.root);
            }
            let heavy = parts.iter().any(|part| part == "node_modules")
                || (self.ignored.is_some() && self.is_ignored(&inside, path.is_dir()));
            self.pending.tracked |= !heavy;
            Pending::name(&mut self.pending.paths, &mut self.pending.all, parts.join("/"));
            if !same_entries {
                let folder = parts[..parts.len() - 1].join("/");
                Pending::name(&mut self.pending.folders, &mut self.pending.all, folder);
                self.keep_up(path);
            }
            self.pending.first.get_or_insert(now);
            self.pending.last = Some(now);
        }
    }

    /// When what is gathered is due to be handed on, if anything is.
    fn due(&self) -> Option<Instant> {
        let (first, last) = (self.pending.first?, self.pending.last?);
        let mut due = (last + QUIET).min(first + LONGEST_WAIT);
        // After a flood the next batch holds back: whoever redraws for it gets a second to do so.
        if let Some((at, true)) = self.handed_on {
            due = due.max(at + AFTER_A_FLOOD);
        }
        Some(due)
    }

    fn hand_on(&mut self, task_id: &str, now: Instant) -> Batch {
        let pending = std::mem::take(&mut self.pending);
        self.handed_on = Some((now, pending.all));
        Batch {
            task_id: task_id.to_string(),
            folders: pending.folders.into_iter().collect(),
            paths: pending.paths.into_iter().collect(),
            all: pending.all,
            tracked: pending.tracked,
        }
    }
}

impl Inner {
    /// Gathers what the system reports and hands it on in batches, until nobody can report any more.
    fn gather(self: Arc<Self>, heard: mpsc::Receiver<Heard>, sink: Sink) {
        loop {
            let now = Instant::now();
            let next = self.tasks.lock().unwrap().values().filter_map(Watched::due).min();
            let wait = next.map_or(Duration::from_secs(3600), |due| due.saturating_duration_since(now));
            match heard.recv_timeout(wait) {
                Ok(Heard { task_id, event }) => match event {
                    Ok(event) => {
                        if let Some(watched) = self.tasks.lock().unwrap().get_mut(&task_id) {
                            watched.take_in(&event, Instant::now());
                        }
                    }
                    Err(error) => tracing::debug!("The watch of {task_id} said: {error}"),
                },
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
            }
            let now = Instant::now();
            let due: Vec<Batch> = self
                .tasks
                .lock()
                .unwrap()
                .iter_mut()
                .filter(|(_, watched)| watched.due().is_some_and(|due| due <= now))
                .map(|(task_id, watched)| watched.hand_on(task_id, now))
                .collect();
            // Told with nothing held: whoever is told may ask the watch something in turn.
            for batch in due {
                sink(batch);
            }
        }
    }
}

impl Watch {
    /// A watch that works the given way. `Watch::default()` picks the way of this system.
    pub fn new(how: How) -> Self {
        Self {
            inner: Arc::new(Inner {
                how,
                tasks: Mutex::new(HashMap::new()),
                queue: Mutex::new(None),
                sweeping: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// The way to the gathering thread. It is started with the first folder that is watched;
    /// `sink` is asked for then, and is the one every later batch goes to.
    fn queue(&self, sink: impl FnOnce() -> Sink) -> Result<mpsc::Sender<Heard>> {
        let mut queue = self.inner.queue.lock().unwrap();
        if let Some(open) = queue.as_ref() {
            return Ok(open.clone());
        }
        let (sender, heard) = mpsc::channel();
        let (inner, sink) = (self.inner.clone(), sink());
        std::thread::Builder::new()
            .name("files-watch".into())
            .spawn(move || inner.gather(heard, sink))
            .context("Could not start watching files")?;
        *queue = Some(sender.clone());
        Ok(sender)
    }

    /// A window shows a task: its folder `root` is watched from now on, if it is not already.
    /// `open` are the folders the window has open in its tree. Called again when they change.
    pub fn look(
        &self,
        window: u64,
        task_id: &str,
        root: &Path,
        open: Vec<String>,
        sink: impl FnOnce() -> Sink,
    ) -> Result<()> {
        let queue = self.queue(sink)?;
        let mut tasks = self.inner.tasks.lock().unwrap();
        // The task works somewhere else now (its working copy was made anew): the old watch is of no use.
        if tasks.get(task_id).is_some_and(|watched| watched.root != root) {
            tasks.remove(task_id);
        }
        if !tasks.contains_key(task_id) {
            let about = task_id.to_string();
            let watcher = ::notify::recommended_watcher(move |event| {
                // Nobody gathers any more: the core is on its way out.
                let _ = queue.send(Heard { task_id: about.clone(), event });
            })
            .context("Could not watch the task's folder")?;
            let mut watched = Watched {
                root: root.to_path_buf(),
                viewers: HashMap::new(),
                watcher,
                how: self.inner.how,
                folders: HashSet::new(),
                ignored: rules_of(root),
                pending: Pending::default(),
                handed_on: None,
            };
            match watched.how {
                How::Whole => watched
                    .watcher
                    .watch(root, RecursiveMode::Recursive)
                    .with_context(|| format!("Could not watch {}", root.display()))?,
                How::Folders => watched.watch_tree(root),
            }
            tasks.insert(task_id.to_string(), watched);
        }
        let watched = tasks.get_mut(task_id).expect("it was put there above");
        watched.viewers.insert(window, open.into_iter().collect());
        watched.watch_open();
        Ok(())
    }

    /// A window no longer shows a task. With no window left, its folder is no longer watched.
    pub fn look_away(&self, window: u64, task_id: &str) {
        let mut tasks = self.inner.tasks.lock().unwrap();
        if let Some(watched) = tasks.get_mut(task_id) {
            watched.viewers.remove(&window);
            if watched.viewers.is_empty() {
                tasks.remove(task_id);
            }
        }
    }

    /// A window is gone: it shows nothing any more.
    pub fn window_closed(&self, window: u64) {
        self.inner.tasks.lock().unwrap().retain(|_, watched| {
            watched.viewers.remove(&window);
            !watched.viewers.is_empty()
        });
    }

    /// The tasks whose folders are watched right now.
    pub fn watched(&self) -> Vec<String> {
        let mut tasks: Vec<String> = self.inner.tasks.lock().unwrap().keys().cloned().collect();
        tasks.sort();
        tasks
    }

    /// The folders of a task that have a watch of their own, where each folder needs one.
    #[cfg(all(test, not(windows)))]
    fn folders_of(&self, task_id: &str) -> Vec<PathBuf> {
        let tasks = self.inner.tasks.lock().unwrap();
        let mut folders: Vec<PathBuf> =
            tasks.get(task_id).map(|watched| watched.folders.iter().cloned().collect()).unwrap_or_default();
        folders.sort();
        folders
    }
}

impl Manager {
    /// A window shows the files of a task, with these folders open: from now on every window is
    /// told what happens in the task's folder (`files.disk`), and "who wrote what" follows it.
    pub fn files_watch(self: &Arc<Self>, window: u64, task_id: &str, open: Vec<String>) -> Result<()> {
        let cwd = self.cwd(task_id)?;
        let root = crate::paths::real_path(&cwd).with_context(|| format!("No such folder: {}", cwd.display()))?;
        let manager: Weak<Manager> = Arc::downgrade(self);
        self.watch.look(window, task_id, &root, open, move || {
            Arc::new(move |batch| {
                if let Some(manager) = manager.upgrade() {
                    manager.files_heard(batch);
                }
            })
        })
    }

    /// A window no longer shows the files of a task.
    pub fn files_unwatch(&self, window: u64, task_id: &str) {
        self.watch.look_away(window, task_id);
    }

    /// Tells every window what happened in a task's folder, and has "who wrote what" looked at again.
    fn files_heard(self: &Arc<Self>, batch: Batch) {
        self.broadcast(
            "files.disk",
            json!({ "taskId": batch.task_id, "folders": batch.folders, "paths": batch.paths, "all": batch.all }),
        );
        if !batch.tracked {
            return;
        }
        // One look at a time for a task. What changes while it runs is seen by one more look after it.
        {
            let mut sweeping = self.watch.inner.sweeping.lock().unwrap();
            if let Some(again) = sweeping.get_mut(&batch.task_id) {
                *again = true;
                return;
            }
            sweeping.insert(batch.task_id.clone(), false);
        }
        let (manager, task_id) = (self.clone(), batch.task_id);
        let started = std::thread::Builder::new().name("files-sweep".into()).spawn({
            let task_id = task_id.clone();
            move || {
                loop {
                    manager.sweep_from_disk(&task_id);
                    let mut sweeping = manager.watch.inner.sweeping.lock().unwrap();
                    if sweeping.get(&task_id).copied() != Some(true) {
                        sweeping.remove(&task_id);
                        return;
                    }
                    sweeping.insert(task_id.clone(), false);
                    drop(sweeping);
                    std::thread::sleep(BETWEEN_SWEEPS);
                }
            }
        });
        if started.is_err() {
            self.watch.inner.sweeping.lock().unwrap().remove(&task_id);
        }
    }

    /// Looks at the files of a task after something changed them from outside the editor.
    /// Whoever has the turn is the author: the agent while it works, the user otherwise.
    fn sweep_from_disk(&self, task_id: &str) {
        let Ok(task) = self.store().task(task_id) else { return };
        if let Err(error) = self.sweep(task_id, self.acting_now(task_id), &[]) {
            tracing::debug!("Could not look at the files of {task_id}: {error:#}");
        }
        // What is committed and what is not is read from git again by whoever shows it.
        if task.branch.is_some() {
            self.broadcast("git.changed", json!({ "taskId": task_id }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-watch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src/deep")).unwrap();
        std::fs::write(dir.join("src/a.txt"), "first").unwrap();
        crate::paths::real_path(&dir).unwrap()
    }

    /// A watch of `root` as task "t", and the batches it hands on.
    fn watching(how: How, root: &Path, open: &[&str]) -> (Watch, mpsc::Receiver<Batch>) {
        let watch = Watch::new(how);
        let (told, batches) = mpsc::channel();
        let open = open.iter().map(|folder| folder.to_string()).collect();
        watch
            .look(1, "t", root, open, move || {
                let told = Mutex::new(told);
                Arc::new(move |batch| {
                    let _ = told.lock().unwrap().send(batch);
                })
            })
            .unwrap();
        // The system needs a moment before it reports from a folder it was just asked to watch.
        std::thread::sleep(Duration::from_millis(300));
        // What was made before the watch may still be reported: it is not what a test waits for.
        while batches.recv_timeout(Duration::from_millis(300)).is_ok() {}
        (watch, batches)
    }

    /// Everything handed on until `done` says it is enough, as one batch.
    fn until(batches: &mpsc::Receiver<Batch>, done: impl Fn(&Batch) -> bool) -> Batch {
        let started = Instant::now();
        let mut seen = Batch { task_id: "t".into(), folders: vec![], paths: vec![], all: false, tracked: false };
        while !done(&seen) {
            let left = Duration::from_secs(10).saturating_sub(started.elapsed());
            let Ok(batch) = batches.recv_timeout(left) else { panic!("nothing more was heard; so far: {seen:?}") };
            seen.folders.extend(batch.folders);
            seen.paths.extend(batch.paths);
            seen.all |= batch.all;
            seen.tracked |= batch.tracked;
        }
        seen
    }

    fn has(list: &[String], one: &str) -> bool {
        list.iter().any(|entry| entry == one)
    }

    /// Ends a test: the watch first, then its folder. Windows does not let go of a folder that
    /// is still watched at once, and a folder left in the temp folder fails no test.
    fn tidy(watch: Watch, root: &Path) {
        drop(watch);
        let _ = std::fs::remove_dir_all(root);
    }

    /// The same story under both ways of watching: each must tell it on every system.
    fn follows_what_happens_on_disk(how: How) {
        let root = sandbox(&format!("follow-{how:?}"));
        let (watch, batches) = watching(how, &root, &[]);

        // A folder made at the top, as `mkdir` in a terminal would: the top lists another entry.
        std::fs::create_dir(root.join("made")).unwrap();
        let heard = until(&batches, |seen| has(&seen.folders, ""));
        assert!(has(&heard.paths, "made"), "{heard:?}");
        assert!(heard.tracked);

        // A file made in a folder that was there before the watch, and one in the folder made just now.
        std::fs::write(root.join("src/deep/new.txt"), "x").unwrap();
        until(&batches, |seen| has(&seen.folders, "src/deep") && has(&seen.paths, "src/deep/new.txt"));
        std::fs::write(root.join("made/inside.txt"), "x").unwrap();
        until(&batches, |seen| has(&seen.folders, "made"));

        // New text in a file is a change of the file.
        std::fs::write(root.join("src/a.txt"), "second").unwrap();
        until(&batches, |seen| has(&seen.paths, "src/a.txt"));

        // Renamed and removed: the folder is told again.
        std::fs::rename(root.join("src/a.txt"), root.join("src/b.txt")).unwrap();
        until(&batches, |seen| has(&seen.folders, "src") && has(&seen.paths, "src/b.txt"));
        std::fs::remove_dir_all(root.join("made")).unwrap();
        until(&batches, |seen| has(&seen.folders, "") && has(&seen.paths, "made"));
        tidy(watch, &root);
    }

    #[test]
    fn a_whole_tree_under_one_watch_follows_what_happens_on_disk() {
        follows_what_happens_on_disk(How::Whole);
    }

    // A watch on every folder is the way of Linux. It is tried on macOS too, where it works as
    // well; on Windows a folder with a watch of its own cannot be removed while it is watched,
    // and the core never watches that way there.
    #[cfg(not(windows))]
    #[test]
    fn a_watch_on_every_folder_follows_what_happens_on_disk() {
        follows_what_happens_on_disk(How::Folders);
    }

    #[test]
    fn a_flood_is_one_batch_that_names_no_more_than_it_may() {
        let root = sandbox("flood");
        let (watch, batches) = watching(How::here(), &root, &[]);
        for folder in 0..40 {
            let dir = root.join(format!("pkg{folder}"));
            std::fs::create_dir(&dir).unwrap();
            for file in 0..50 {
                std::fs::write(dir.join(format!("f{file}.js")), "x").unwrap();
            }
        }
        // Two thousand files: told in a handful of batches, each within its limit, and it is said that more happened.
        let started = Instant::now();
        let mut count = 0;
        let mut flooded = false;
        while let Ok(batch) = batches.recv_timeout(Duration::from_millis(1500)) {
            count += 1;
            flooded |= batch.all;
            assert!(batch.paths.len() <= MOST_NAMED && batch.folders.len() <= MOST_NAMED, "{batch:?}");
            assert!(started.elapsed() < Duration::from_secs(20), "the flood never ended");
        }
        assert!(flooded, "two thousand files are more than a batch names");
        // Not one for each file: at most a few for each second the writing took.
        assert!((1..=40).contains(&count), "{count} batches");
        tidy(watch, &root);
    }

    #[test]
    fn what_git_keeps_is_not_reported_and_what_it_ignores_is_not_worth_a_sweep() {
        let root = sandbox("ignored");
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "out/\n").unwrap();
        std::fs::create_dir_all(root.join("out")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/left-pad")).unwrap();
        let (watch, batches) = watching(How::Whole, &root, &[]);

        std::fs::write(root.join(".git/index"), "x").unwrap();
        std::fs::write(root.join("out/built.js"), "x").unwrap();
        std::fs::write(root.join("node_modules/left-pad/index.js"), "x").unwrap();
        // The tree is told, in case those folders are open; the marks of the task are not looked at.
        let heard = until(&batches, |seen| has(&seen.folders, "out") && has(&seen.folders, "node_modules/left-pad"));
        assert!(!heard.tracked, "{heard:?}");
        assert!(!heard.paths.iter().any(|path| path.starts_with(".git")), "{heard:?}");

        // A source file next to them is.
        std::fs::write(root.join("src/a.txt"), "changed").unwrap();
        assert!(until(&batches, |seen| has(&seen.paths, "src/a.txt")).tracked);
        tidy(watch, &root);
    }

    #[cfg(not(windows))]
    #[test]
    fn where_each_folder_has_its_watch_dependencies_get_none_unless_they_are_open() {
        let root = sandbox("heavy");
        std::fs::write(root.join(".gitignore"), "out/\n").unwrap();
        std::fs::create_dir_all(root.join("out/chunks")).unwrap();
        std::fs::create_dir_all(root.join("node_modules/left-pad/lib")).unwrap();
        std::fs::create_dir_all(root.join("venv/lib/site-packages")).unwrap();
        std::fs::write(root.join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        std::fs::create_dir_all(root.join(".git/objects")).unwrap();
        let (watch, batches) = watching(How::Folders, &root, &["node_modules"]);

        let watched: Vec<String> =
            watch.folders_of("t").iter().map(|dir| parts_of(&root, dir).unwrap().join("/")).collect();
        // The source folders, and `node_modules` itself because the tree shows it; nothing under it,
        // nothing of the Python environment, of the ignored build or of git.
        assert_eq!(watched, ["", "node_modules", "src", "src/deep"]);

        // A package that appears in the open folder is told; a folder made in a source folder gets a watch.
        std::fs::create_dir(root.join("node_modules/chalk")).unwrap();
        until(&batches, |seen| has(&seen.folders, "node_modules"));
        std::fs::create_dir_all(root.join("src/fresh")).unwrap();
        until(&batches, |seen| has(&seen.folders, "src"));
        std::fs::write(root.join("src/fresh/x.txt"), "x").unwrap();
        until(&batches, |seen| has(&seen.folders, "src/fresh"));
        // And a folder that is gone gives its watch up.
        std::fs::remove_dir_all(root.join("src/deep")).unwrap();
        until(&batches, |seen| has(&seen.paths, "src/deep"));
        assert!(!watch.folders_of("t").contains(&root.join("src/deep")));
        assert!(!watch.folders_of("t").contains(&root.join("node_modules/chalk")));
        tidy(watch, &root);
    }

    #[test]
    fn a_folder_is_watched_while_a_window_shows_its_task() {
        let root = sandbox("windows");
        let (watch, _batches) = watching(How::here(), &root, &[]);
        let nobody = || -> Sink { unreachable!("the thread that gathers runs already") };
        watch.look(2, "t", &root, vec![], nobody).unwrap();
        assert_eq!(watch.watched(), ["t"]);
        watch.look_away(1, "t");
        assert_eq!(watch.watched(), ["t"], "another window still shows it");
        watch.window_closed(2);
        assert!(watch.watched().is_empty());
        tidy(watch, &root);
    }

    #[test]
    fn a_batch_is_due_after_a_quiet_moment_or_a_long_wait_and_later_after_a_flood() {
        let start = Instant::now();
        let mut pending = Pending::default();
        Pending::name(&mut pending.folders, &mut pending.all, "src".into());
        assert!(!pending.all);
        for n in 0..MOST_NAMED + 5 {
            Pending::name(&mut pending.paths, &mut pending.all, format!("src/{n}"));
        }
        assert!(pending.all && pending.paths.len() == MOST_NAMED);

        let root = sandbox("due");
        let watcher = ::notify::recommended_watcher(|_| {}).unwrap();
        let mut watched = Watched {
            root: root.clone(),
            viewers: HashMap::new(),
            watcher,
            how: How::Whole,
            folders: HashSet::new(),
            ignored: None,
            pending: Pending::default(),
            handed_on: None,
        };
        assert_eq!(watched.due(), None);
        watched.pending.first = Some(start);
        watched.pending.last = Some(start + Duration::from_millis(50));
        assert_eq!(watched.due(), Some(start + Duration::from_millis(50) + QUIET));
        // Changes that keep coming do not put it off for ever.
        watched.pending.last = Some(start + Duration::from_secs(5));
        assert_eq!(watched.due(), Some(start + LONGEST_WAIT));
        // The batch after a flood waits.
        watched.handed_on = Some((start, true));
        assert_eq!(watched.due(), Some(start + AFTER_A_FLOOD));
        drop(watched);
        let _ = std::fs::remove_dir_all(root);
    }
}
