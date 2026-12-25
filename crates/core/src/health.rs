//! Health: what each project is missing.
//!
//! Every finding here is read from the project's own files, or from its
//! package manager's own audit when the user asks for one: a project with no
//! test command, a pipeline that never runs the lint, a file with secrets in
//! git, dependencies with known vulnerabilities. No model looks at anything,
//! so nothing is spent and nothing is guessed. "Fix" starts a task with an
//! agent and a plain description of what is missing.

use crate::checks;
use crate::hosts::remote_of;
use crate::store::Project;
use crate::tasks::{Manager, now_ms};
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

const IGNORED_KEY: &str = "health.ignored";
const AUDIT_KEY: &str = "health.audit";

pub(crate) struct Finding {
    pub(crate) kind: &'static str,
    pub(crate) category: &'static str,
    pub(crate) title: String,
    pub(crate) detail: String,
    /// What an agent is told when the user presses "Fix".
    pub(crate) fix: String,
}

pub(crate) fn finding(kind: &'static str, category: &'static str, title: &str, detail: &str, fix: &str) -> Finding {
    Finding { kind, category, title: title.into(), detail: detail.into(), fix: fix.into() }
}

/// A pipeline file of a project: its path from the project's top, its jobs when it is a file of GitLab or
/// GitHub, whose jobs the editor can read, and what it runs outside them.
struct PipelineFile {
    path: String,
    /// Each job by its name, with the commands it runs, in lower case.
    jobs: Option<Vec<(String, String)>>,
    /// In lower case, what runs outside the jobs: GitLab's scripts for every job. For a file whose jobs are
    /// not read, all of it.
    rest: String,
    /// A pipeline of GitLab that brings in jobs from other files, which are not counted here.
    includes: bool,
}

/// The commands of a job: GitLab's scripts, GitHub's steps. What image it runs in is not one of them.
fn commands_of(job: &Value) -> String {
    let mut said = Vec::new();
    for key in ["before_script", "script", "after_script"] {
        match job.get(key) {
            Some(Value::String(text)) => said.push(text.clone()),
            Some(Value::Array(lines)) => said.extend(lines.iter().filter_map(Value::as_str).map(str::to_string)),
            _ => {}
        }
    }
    for step in job.get("steps").and_then(Value::as_array).into_iter().flatten() {
        for key in ["name", "uses", "run"] {
            if let Some(text) = step.get(key).and_then(Value::as_str) {
                said.push(text.to_string());
            }
        }
    }
    said.join("\n").to_lowercase()
}

/// Every pipeline file of a project, by path. A file with nothing in it is no pipeline.
fn pipeline_files(root: &Path) -> Vec<PipelineFile> {
    let mut paths: Vec<String> = std::fs::read_dir(root.join(".github").join("workflows"))
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            (name.ends_with(".yml") || name.ends_with(".yaml")).then(|| format!(".github/workflows/{name}"))
        })
        .collect();
    paths.sort();
    paths.extend(
        [".gitlab-ci.yml", ".circleci/config.yml", "azure-pipelines.yml", "Jenkinsfile", "bitbucket-pipelines.yml"]
            .map(str::to_string),
    );
    paths
        .into_iter()
        .filter_map(|path| {
            let text = std::fs::read_to_string(root.join(&path)).ok().filter(|text| !text.trim().is_empty())?;
            let whole = || PipelineFile { path: path.clone(), jobs: None, rest: text.to_lowercase(), includes: false };
            if path == ".gitlab-ci.yml" {
                let document = crate::infra::read::first_document(&text);
                let Some(top) = document.as_object() else { return Some(whole()) };
                let jobs = top
                    .iter()
                    // A name that starts with a dot is a template for jobs, not a job.
                    .filter(|(name, job)| {
                        !crate::infra::read::GITLAB_WORDS.contains(&name.as_str())
                            && !name.starts_with('.')
                            && job.is_object()
                    })
                    .map(|(name, job)| (name.clone(), commands_of(job)))
                    .collect();
                let rest = [commands_of(&document), document.get("default").map(commands_of).unwrap_or_default()];
                Some(PipelineFile {
                    jobs: Some(jobs),
                    rest: rest.join("\n"),
                    includes: top.contains_key("include"),
                    path,
                })
            } else if path.starts_with(".github/") {
                let document = crate::infra::read::first_document(&text);
                let Some(jobs) = document.get("jobs").and_then(Value::as_object) else { return Some(whole()) };
                let jobs = jobs.iter().map(|(name, job)| (name.clone(), commands_of(job))).collect();
                Some(PipelineFile { jobs: Some(jobs), rest: String::new(), includes: false, path })
            } else {
                Some(whole())
            }
        })
        .collect()
}

/// Whether the pipeline runs something named by one of `words`, and if so, the job that does: one whose
/// name says it first, else the first whose commands do. `Some(None)`: it runs outside any job the editor
/// reads.
fn runs(pipeline: &[PipelineFile], words: &[&str]) -> Option<Option<String>> {
    let says = |text: &str| words.iter().any(|word| text.contains(word));
    let jobs: Vec<&(String, String)> = pipeline.iter().flat_map(|file| file.jobs.iter().flatten()).collect();
    let job = jobs
        .iter()
        .find(|(name, _)| says(&name.to_lowercase()))
        .or_else(|| jobs.iter().find(|(_, commands)| says(commands)));
    match job {
        Some((name, _)) => Some(Some(name.clone())),
        None => pipeline.iter().any(|file| says(&file.rest)).then_some(None),
    }
}

/// Files in git that look like they hold secrets.
fn secrets_in_git(root: &Path) -> Vec<String> {
    let Ok(output) = Command::new("git")
        .arg("-C")
        .arg(root)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .args(["ls-files", "-z"])
        .stdin(Stdio::null())
        .output()
    else {
        return vec![];
    };
    String::from_utf8_lossy(&output.stdout)
        .split('\0')
        .filter(|path| {
            let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
            let example = ["example", "sample", "template", "dist"].iter().any(|word| name.contains(word));
            let env = name == ".env" || (name.starts_with(".env.") && !example);
            env || name.ends_with(".pem") || name == "id_rsa" || name == "id_ed25519"
        })
        .take(5)
        .map(str::to_string)
        .collect()
}

/// The lock files of package managers the editor knows, the ones of `package.json` first.
const LOCK_FILES: [&str; 14] = [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "bun.lock",
    "Cargo.lock",
    "uv.lock",
    "poetry.lock",
    "Pipfile.lock",
    "pdm.lock",
    "go.sum",
    "Gemfile.lock",
    "composer.lock",
    "mix.lock",
];

/// What the editor reads in a project's files for Health: each thing it looks for, in place or not, with the
/// name it has there. What is missing is found from this.
struct Seen {
    /// The project has a file of code the editor knows, so it is held to tests and lint.
    code: bool,
    test: Option<checks::CheckDef>,
    lint: Option<checks::CheckDef>,
    /// Where the project lives on GitHub, GitLab or Bitbucket: `owner/name`.
    host: Option<String>,
    pipeline: Vec<PipelineFile>,
    runs_lint: Option<Option<String>>,
    runs_tests: Option<Option<String>>,
    git: bool,
    secrets: Vec<String>,
    gitignore: bool,
    lock: Option<&'static str>,
    /// A `package.json` with dependencies: the project is held to a lock file.
    wants_lock: bool,
    /// npm can audit it: it has a `package-lock.json`.
    auditable: bool,
}

/// What Health looks for in the files of the project in `root`, with the checks `found` in them.
fn see(root: &Path, found: &[checks::CheckDef]) -> Seen {
    let first = |kind: &str| found.iter().find(|check| check.kind == kind).cloned();
    let pipeline = pipeline_files(root);
    let wants_lock = std::fs::read_to_string(root.join("package.json"))
        .is_ok_and(|text| text.contains("\"dependencies\"") || text.contains("\"devDependencies\""));
    Seen {
        code: ["package.json", "Cargo.toml", "go.mod", "pyproject.toml", "Makefile"]
            .iter()
            .any(|name| root.join(name).is_file()),
        test: first("test"),
        lint: first("lint"),
        host: remote_of(root).map(|remote| remote.slug),
        runs_lint: runs(&pipeline, &["lint", "clippy", "ruff", "vet", "golangci"]),
        runs_tests: runs(&pipeline, &["test", "vitest", "jest"]),
        pipeline,
        git: root.join(".git").exists(),
        secrets: secrets_in_git(root),
        gitignore: root.join(".gitignore").is_file(),
        lock: LOCK_FILES.into_iter().find(|name| root.join(name).is_file()),
        wants_lock,
        auditable: root.join("package-lock.json").is_file(),
    }
}

impl Seen {
    /// What Health says of it, for the interface. The names are those of the project's own files.
    fn said(&self) -> Value {
        let check = |check: &Option<checks::CheckDef>| {
            check.as_ref().map(|check| json!({ "command": check.command, "from": check.from }))
        };
        let job = |runs: &Option<Option<String>>| runs.as_ref().map(|job| json!({ "job": job }));
        json!({
            "code": self.code,
            "test": check(&self.test),
            "lint": check(&self.lint),
            "host": self.host,
            "pipeline": self.pipeline.iter().map(|file| json!({
                "file": file.path,
                "jobs": file.jobs.as_ref().map(Vec::len),
                "includes": file.includes,
            })).collect::<Vec<_>>(),
            "runsLint": job(&self.runs_lint),
            "runsTests": job(&self.runs_tests),
            "git": self.git,
            "secrets": self.secrets,
            "gitignore": self.gitignore,
            "lock": self.lock,
            "wantsLock": self.wants_lock,
            "auditable": self.auditable,
        })
    }

    /// What is missing in the project.
    fn missing(&self) -> Vec<Finding> {
        let mut found = Vec::new();
        if !self.secrets.is_empty() {
            found.push(finding(
                "secrets",
                "Security",
                &format!("A file that may hold secrets is in git: {}", self.secrets.join(", ")),
                "Everyone with the repository can read it, and it stays in the history.",
                &format!(
                    "These files are tracked by git and may hold secrets: {}. Take them out of git without deleting them from disk, add them to .gitignore, and add an example file with the names of the settings but no values. Say which secrets should be changed because they were in the history.",
                    self.secrets.join(", ")
                ),
            ));
        }
        if self.code && self.test.is_none() {
            found.push(finding(
                "no-tests",
                "Tests",
                "There is no command that runs tests",
                "Nothing in the project's own files says how to test it, so no task can prove it broke nothing.",
                "This project has no command that runs tests. Set up a test runner that fits the project, add one small real test, and add the command to the project's own files so the tests run with one command. Say what you chose and why.",
            ));
        }
        if self.code && self.lint.is_none() {
            found.push(finding(
                "no-lint",
                "Tests",
                "There is no lint command",
                "Mistakes a linter would catch are left for the review.",
                "This project has no lint command. Set up the linter that is usual for its language with sensible rules, add the command to the project's own files, and fix what it reports only where the fix is obvious. Say what you chose.",
            ));
        }
        if self.pipeline.is_empty() {
            if self.host.is_some() && self.code {
                found.push(finding(
                    "no-pipeline",
                    "Pipeline",
                    "Nothing runs before a merge",
                    "The project lives on a code host but has no pipeline, so a merge request is never checked by a machine.",
                    "This project has no pipeline. Add one for its code host that runs the project's own lint and test commands on every merge request. Keep it small. Say what it runs.",
                ));
            }
        } else {
            if self.lint.is_some() && self.runs_lint.is_none() {
                found.push(finding(
                    "pipeline-no-lint",
                    "Pipeline",
                    "Lint does not run before merging",
                    "The project has a lint command, but its pipeline never runs it.",
                    "The pipeline of this project does not run its lint command. Add a step that runs it on every merge request. Change nothing else in the pipeline.",
                ));
            }
            if self.test.is_some() && self.runs_tests.is_none() {
                found.push(finding(
                    "pipeline-no-tests",
                    "Pipeline",
                    "Tests do not run before merging",
                    "The project has a test command, but its pipeline never runs it.",
                    "The pipeline of this project does not run its tests. Add a step that runs them on every merge request. Change nothing else in the pipeline.",
                ));
            }
        }
        if self.git && !self.gitignore {
            found.push(finding(
                "no-gitignore",
                "Housekeeping",
                "There is no .gitignore",
                "Build output and local settings can end up in commits.",
                "This project has no .gitignore. Add one that fits its language and tools. Do not remove any file from git; only list what should not be added from now on.",
            ));
        }
        if self.wants_lock && !self.lock.is_some_and(|name| LOCK_FILES[..5].contains(&name)) {
            found.push(finding(
                "no-lockfile",
                "Housekeeping",
                "Dependencies have no lock file",
                "Two installs can bring different versions, so a bug may show on one machine only.",
                "This project has dependencies but no lock file. Create the lock file with the package manager the project uses and say which one that is.",
            ));
        }
        found
    }
}

/// What the editor read of a project's files: what Health looks for, and the checks the files bring.
struct Read {
    /// The state of the files it was read from (see `stamp_of`).
    stamp: u64,
    seen: Seen,
    /// The checks found in the project's files (see `checks::detect`).
    found: Vec<checks::CheckDef>,
}

/// What was read of each project's files, by the project's folder. It is given again for as long as the
/// files are as they were, so Health opens at once on many projects and reads only those that changed.
#[derive(Default)]
pub struct Kept(Mutex<HashMap<PathBuf, Arc<Read>>>);

impl Kept {
    /// What was read of the project in `root`, while its files are as they were then.
    fn get(&self, root: &Path, stamp: u64) -> Option<Arc<Read>> {
        self.0.lock().unwrap().get(root).filter(|read| read.stamp == stamp).cloned()
    }

    fn keep(&self, root: &Path, read: Arc<Read>) {
        self.0.lock().unwrap().insert(root.to_path_buf(), read);
    }

    /// Forgets the projects that are no longer there.
    fn only(&self, roots: &[&Path]) {
        self.0.lock().unwrap().retain(|root, _| roots.contains(&root.as_path()));
    }
}

/// How long ago the newest of a project's files must have changed for what was read of them to be kept.
/// A file changed a moment ago may change again within the same tick of the file system's clock (a
/// second on some), and that second change would look like none.
const SETTLED: Duration = Duration::from_secs(2);

/// At most this many projects are read side by side: each asks git a few things.
const MOST_AT_ONCE: usize = 8;

/// The state of the files that what is read of a project depends on, as one number, and when the newest
/// of them changed. Only names, times and sizes are looked at, never what is in the files, so this is
/// quick even for many projects.
///
/// It covers: the names at the top of the project, the time and size of each file there (`package.json`,
/// the lock files, `.gitignore`, the pipelines of GitLab and the others), what is added to or taken out of
/// each of the project's own folders at the top (a folder of tests, `tests/conftest.py`), the workflows of
/// GitHub, the configuration of CircleCI, and git's index and configuration (what is tracked, where the
/// project lives). A file of tests added deeper down, and not yet given to git, is seen with the next
/// change of any of these.
fn stamp_of(root: &Path) -> (u64, SystemTime) {
    let mut hasher = DefaultHasher::new();
    let mut newest = SystemTime::UNIX_EPOCH;
    let mut note = |path: &Path, hasher: &mut DefaultHasher| {
        let meta = std::fs::metadata(path).ok();
        let modified = meta.as_ref().and_then(|meta| meta.modified().ok());
        (path, meta.map(|meta| (meta.is_dir(), meta.len())), modified).hash(hasher);
        if let Some(modified) = modified {
            newest = newest.max(modified);
        }
    };
    let names = |dir: &Path| {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    };
    for name in names(root) {
        let path = root.join(&name);
        name.hash(&mut hasher);
        // A folder that starts with a dot, or holds what was installed or built, is there or not; what is in
        // it is not read, but for the ones below.
        let ours = !name.starts_with('.') && !crate::testrun::runners::NOT_OURS.contains(&name.as_str());
        if !path.is_dir() || ours {
            note(&path, &mut hasher);
        }
    }
    let workflows = root.join(".github").join("workflows");
    for name in names(&workflows) {
        note(&workflows.join(name), &mut hasher);
    }
    note(&root.join(".circleci").join("config.yml"), &mut hasher);
    if let Some(git) = git_dir(root) {
        note(&git.join("index"), &mut hasher);
        note(&git.join("config"), &mut hasher);
        // A worktree of git keeps its configuration with the repository it is of.
        if let Ok(common) = std::fs::read_to_string(git.join("commondir")) {
            note(&git.join(common.trim()).join("config"), &mut hasher);
        }
    }
    (hasher.finish(), newest)
}

/// The folder of git of the repository in `root`: `.git`, or where a `.git` file of a worktree points.
fn git_dir(root: &Path) -> Option<PathBuf> {
    let dot = root.join(".git");
    if dot.is_dir() {
        return Some(dot);
    }
    let text = std::fs::read_to_string(&dot).ok()?;
    Some(root.join(text.trim().strip_prefix("gitdir:")?.trim()))
}

/// Reads the files of the project in `root`, or gives what was read of them before when they have not
/// changed since. What is read is kept when its files are older than `SETTLED` at `now`.
fn read_project(kept: &Kept, root: &Path, now: SystemTime) -> Arc<Read> {
    let (stamp, newest) = stamp_of(root);
    if let Some(read) = kept.get(root, stamp) {
        return read;
    }
    let found = checks::detect(root);
    let read = Arc::new(Read { stamp, seen: see(root, &found), found });
    if now.duration_since(newest).is_ok_and(|age| age >= SETTLED) {
        kept.keep(root, read.clone());
    }
    read
}

/// Does `work` for each of `items`, a few side by side, and gives the answers in the order of the items.
fn side_by_side<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get()).min(MOST_AT_ONCE).min(items.len());
    if threads <= 1 {
        return items.iter().map(work).collect();
    }
    let next = AtomicUsize::new(0);
    let mut done: Vec<(usize, R)> = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..threads)
            .map(|_| {
                scope.spawn(|| {
                    let mut mine = Vec::new();
                    loop {
                        let at = next.fetch_add(1, Ordering::Relaxed);
                        let Some(item) = items.get(at) else { break mine };
                        mine.push((at, work(item)));
                    }
                })
            })
            .collect();
        workers.into_iter().flat_map(|worker| worker.join().expect("a project is read without a panic")).collect()
    });
    done.sort_by_key(|(at, _)| *at);
    done.into_iter().map(|(_, answer)| answer).collect()
}

/// How a stamp of files is said to the interface.
fn stamp_text(stamp: u64) -> String {
    format!("{stamp:016x}")
}

/// What Health says of every project alike, read once for all of them.
struct Asked {
    ignored: HashSet<String>,
    /// The package managers' audit, as it was kept.
    audit: Value,
    /// What agents noticed while they worked.
    noticed: Vec<Value>,
}

/// What `npm audit --json` says: how many dependencies have known vulnerabilities, by how bad.
pub fn read_npm_audit(json: &str) -> Option<(u64, u64, u64)> {
    let value: Value = serde_json::from_str(json).ok()?;
    let counts = value.pointer("/metadata/vulnerabilities")?;
    let of = |name: &str| counts.get(name).and_then(Value::as_u64).unwrap_or(0);
    Some((of("total"), of("high"), of("critical")))
}

/// Asks npm for its audit of a project. `None` when the project is not one npm can audit, or npm cannot be asked.
fn npm_audit(root: &Path) -> Option<String> {
    if !root.join("package-lock.json").is_file() {
        return None;
    }
    let output = Command::new("npm")
        .args(["audit", "--json"])
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    // npm ends with a code other than zero when it finds something; its answer is still the report.
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

impl Manager {
    fn ignored_findings(&self) -> HashSet<String> {
        self.store()
            .setting(IGNORED_KEY)
            .ok()
            .flatten()
            .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
            .map(|list| list.into_iter().collect())
            .unwrap_or_default()
    }

    /// Everything the projects are missing, the user's ignored findings left
    /// out, and for each project its checks with whether each is on. The projects are read side by side,
    /// each from what was kept of it while its files have not changed.
    pub fn health(&self) -> Result<Value> {
        self.health_with(false)
    }

    /// The same at once, from what was kept alone: a project whose files changed since they were read, or
    /// that was never read, is given as `{ projectId, reading: true, stamp }`, and read with
    /// `health_project`. The interface asks this first, and then the projects it shows first.
    pub fn health_kept(&self) -> Result<Value> {
        self.health_with(true)
    }

    /// One project's part of Health, its files read now or kept from before: `{ project, findings }`, the
    /// same as its column and its findings in `health`.
    pub fn health_project(&self, project_id: &str) -> Result<Value> {
        let project = self.store().project(project_id)?;
        let read = read_project(&self.health_kept, Path::new(&project.path), SystemTime::now());
        let (entry, findings) = self.project_part(&project, &read, &self.asked()?);
        Ok(json!({ "project": entry, "findings": findings }))
    }

    fn health_with(&self, kept_only: bool) -> Result<Value> {
        let asked = self.asked()?;
        let projects = self.store().projects()?;
        let roots: Vec<&Path> = projects.iter().map(|project| Path::new(&project.path)).collect();
        let kept = &self.health_kept;
        kept.only(&roots);
        let now = SystemTime::now();
        // What was kept, or the stamp of the files that changed since.
        let reads: Vec<Result<Arc<Read>, u64>> = side_by_side(&roots, |root| {
            if kept_only {
                let (stamp, _) = stamp_of(root);
                kept.get(root, stamp).ok_or(stamp)
            } else {
                Ok(read_project(kept, root, now))
            }
        });
        let mut findings = Vec::new();
        let mut left_out = 0;
        let mut entries = Vec::new();
        for (project, read) in projects.iter().zip(reads) {
            match read {
                Ok(read) => {
                    let (entry, found) = self.project_part(project, &read, &asked);
                    left_out += entry["ignoredCount"].as_u64().unwrap_or(0);
                    findings.extend(found);
                    entries.push(entry);
                }
                Err(stamp) => {
                    entries.push(json!({ "projectId": project.id, "reading": true, "stamp": stamp_text(stamp) }))
                }
            }
        }
        Ok(json!({
            "findings": findings,
            "ignored": left_out,
            "auditedAt": asked.audit.get("at").cloned().unwrap_or(Value::Null),
            "projects": entries,
            // What a set of checks of a site may name and starts from: the crawlers that are
            // known, and the files a page is made of when a project does not say.
            "crawlers": crate::seo::aisearch::tokens(),
            "frontend": crate::sitechecks::FRONTEND.to_vec(),
            "sonar": self.sonar_status(),
        }))
    }

    /// What Health says of every project alike.
    fn asked(&self) -> Result<Asked> {
        let audit = self.store().setting(AUDIT_KEY)?.and_then(|text| serde_json::from_str(&text).ok());
        Ok(Asked { ignored: self.ignored_findings(), audit: audit.unwrap_or(Value::Null), noticed: self.noticed() })
    }

    /// A project's column of Health and what it is missing, the user's ignored findings left out: from what
    /// was read of its files, and what was asked of the package manager, SonarQube and the agents.
    fn project_part(&self, project: &Project, read: &Read, asked: &Asked) -> (Value, Vec<Value>) {
        let (seen, audit, ignored) = (&read.seen, &asked.audit, &asked.ignored);
        let mut findings = Vec::new();
        let mut left_out = 0;
        let mut found = seen.missing();
        // The package manager's audit, as far as it was asked since the project is here.
        let audit_asked = audit.get("at").and_then(Value::as_u64).is_some_and(|at| at >= project.created_at);
        let counts = audit.pointer(&format!("/projects/{}", project.id)).filter(|_| audit_asked).and_then(|counts| {
            Some((counts["total"].as_u64()?, counts["high"].as_u64()?, counts["critical"].as_u64()?))
        });
        let audited = match counts {
            Some((total, high, critical)) => {
                json!({ "state": "read", "total": total, "high": high, "critical": critical })
            }
            // npm was asked and gave no answer: the project has no package-lock.json, or npm could not be run.
            None if audit_asked => json!({ "state": "noAnswer" }),
            None => json!({ "state": "notAsked" }),
        };
        if let Some((total, high, critical)) = counts
            && total > 0
        {
            let bad = match (critical, high) {
                (0, 0) => String::new(),
                (0, high) => format!(", {high} of them high"),
                (critical, 0) => format!(", {critical} of them critical"),
                (critical, high) => format!(", {critical} critical and {high} high"),
            };
            found.push(finding(
                "audit",
                "Security",
                &format!("{total} {} known vulnerabilities{bad}", if total == 1 { "dependency has" } else { "dependencies have" }),
                "Found by the package manager's own audit the last time it was asked.",
                "The package manager's audit reports dependencies with known vulnerabilities. Run the audit, update what can be updated without breaking the project, run the tests, and say what could not be updated and why.",
            ));
        }
        // What SonarQube said of the project the last time it was asked.
        found.extend(self.sonar_findings(&project.id));
        // What matters most comes first.
        found.sort_by_key(|one| {
            ["Security", "Quality", "Tests", "Pipeline", "Housekeeping"].iter().position(|c| *c == one.category)
        });
        // The kinds of finding the user ignores in this project, so a place that is missing is not shown in place.
        let mut ignored_here = Vec::new();
        for one in found {
            let id = format!("{}:{}", project.id, one.kind);
            if ignored.contains(&id) {
                left_out += 1;
                ignored_here.push(one.kind);
                continue;
            }
            findings.push(json!({
                "id": id,
                "kind": one.kind,
                "projectId": project.id,
                "category": one.category,
                "title": one.title,
                "detail": one.detail,
                "fix": one.fix,
            }));
        }
        // What agents noticed in passing and reported through the editor's tools.
        for one in asked.noticed.iter().filter(|one| one["projectId"] == project.id.as_str()) {
            let id = format!("{}:noticed-{}", project.id, one["id"].as_str().unwrap_or(""));
            if ignored.contains(&id) {
                left_out += 1;
                continue;
            }
            let (title, detail) = (one["title"].as_str().unwrap_or(""), one["detail"].as_str().unwrap_or(""));
            let by = format!(
                "Noticed by {} while it worked on “{}”.",
                one["agent"].as_str().unwrap_or("an agent"),
                one["taskTitle"].as_str().unwrap_or("a task")
            );
            findings.push(json!({
                "id": id,
                "kind": "noticed",
                "projectId": project.id,
                "category": "Noticed",
                "title": title,
                "detail": if detail.is_empty() { by.clone() } else { format!("{detail} {by}") },
                "fix": format!("An agent noticed this while working on another task: {title}. {detail}\n\nLook into it and put it right. Say what you found."),
            }));
        }
        let entry = json!({
            "projectId": project.id,
            "checks": self.project_check_defs(&project.id, read.found.clone()),
            // The set of checks of the project's site (see `sitechecks`).
            "site": self.site_set(&project.id),
            // What the editor looks for in the project's files, in place or not, by the names it has there.
            "seen": seen.said(),
            "audit": audited,
            "ignored": ignored_here,
            // How many of its findings the user ignores, what was noticed among them.
            "ignoredCount": left_out,
            // The state of the files it was read from.
            "stamp": stamp_text(read.stamp),
        });
        (entry, findings)
    }

    /// Ignores a finding, or brings every ignored one back (`id` is `None`).
    pub fn health_ignore(&self, id: Option<&str>) -> Result<()> {
        let mut ignored = self.ignored_findings();
        match id {
            Some(id) => {
                ignored.insert(id.to_string());
            }
            None => ignored.clear(),
        }
        self.keep_ignored(&ignored)
    }

    /// Shows one ignored finding again, where it is missing.
    pub fn health_show_again(&self, id: &str) -> Result<()> {
        let mut ignored = self.ignored_findings();
        ignored.remove(id);
        self.keep_ignored(&ignored)
    }

    fn keep_ignored(&self, ignored: &HashSet<String>) -> Result<()> {
        let mut list: Vec<&String> = ignored.iter().collect();
        list.sort();
        self.store().set_setting(IGNORED_KEY, Some(&serde_json::to_string(&list)?))
    }

    /// Asks each project's package manager for its audit and keeps the answers.
    /// This reaches the network; it runs only when the user asks.
    pub fn health_audit(&self) -> Result<()> {
        self.health_audit_with(&npm_audit)?;
        // And SonarQube, when it is connected: the same press, the same "this reaches the network".
        self.sonar_check()
    }

    /// The same with the asking given from outside, so it can be tried without a network.
    pub fn health_audit_with(&self, ask: &dyn Fn(&Path) -> Option<String>) -> Result<()> {
        let mut projects = serde_json::Map::new();
        for project in self.store().projects()? {
            let Some((total, high, critical)) = ask(Path::new(&project.path)).as_deref().and_then(read_npm_audit)
            else {
                continue;
            };
            projects.insert(project.id, json!({ "total": total, "high": high, "critical": critical }));
        }
        let audit = json!({ "at": now_ms(), "projects": projects });
        self.store().set_setting(AUDIT_KEY, Some(&audit.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-health-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }

    fn git(root: &Path, args: &[&str]) {
        let done = Command::new("git").arg("-C").arg(root).args(args).output().unwrap();
        assert!(done.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&done.stderr));
    }

    /// A while after now: every file is settled by then, so what is read is kept.
    fn later() -> SystemTime {
        SystemTime::now() + Duration::from_secs(3600)
    }

    #[test]
    fn a_project_is_read_again_only_when_its_files_changed() {
        let root = folder("again");
        write(&root, "package.json", r#"{ "scripts": { "test": "vitest run" } }"#);
        write(&root, "src/app.ts", "export {};\n");
        git(&root, &["init", "-q"]);
        let kept = Kept::default();
        let first = read_project(&kept, &root, later());
        assert!(Arc::ptr_eq(&first, &read_project(&kept, &root, later())), "nothing changed: what was read is kept");

        // What changes what is read: the file of a package, a new name at the top, a workflow, git's index.
        let changes: [(&str, &dyn Fn()); 4] = [
            ("package.json", &|| {
                write(&root, "package.json", r#"{ "scripts": { "test": "vitest", "lint": "eslint ." } }"#)
            }),
            ("a new file", &|| write(&root, ".gitignore", "node_modules/\n")),
            ("a workflow", &|| write(&root, ".github/workflows/ci.yml", "jobs: {}\n")),
            ("git's index", &|| git(&root, &["add", "package.json"])),
        ];
        let mut before = first;
        for (what, change) in changes {
            change();
            let now = read_project(&kept, &root, later());
            assert!(!Arc::ptr_eq(&before, &now), "{what} changed: it is read again");
            assert!(Arc::ptr_eq(&now, &read_project(&kept, &root, later())), "after {what}, it is kept again");
            before = now;
        }
        assert_eq!(before.seen.lint.as_ref().map(|lint| lint.command.as_str()), Some("npm run lint"));
        assert!(before.seen.gitignore);
        assert_eq!(before.seen.pipeline.len(), 1);

        // A file of tests added to a folder of the project's own, and more installed, which is not read.
        std::fs::create_dir_all(root.join("tests")).unwrap();
        std::fs::create_dir_all(root.join("node_modules")).unwrap();
        let before = read_project(&kept, &root, later());
        // A folder's time moves with the next tick of the file system's clock: on some systems a few milliseconds.
        std::thread::sleep(Duration::from_millis(100));
        write(&root, "tests/conftest.py", "");
        let now = read_project(&kept, &root, later());
        assert!(!Arc::ptr_eq(&before, &now), "a folder of the project's own changed");
        write(&root, "node_modules/left-pad/index.js", "module.exports = 1;\n");
        assert!(Arc::ptr_eq(&now, &read_project(&kept, &root, later())), "what is installed is not looked at");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn what_was_read_of_files_changed_a_moment_ago_is_not_kept() {
        let root = folder("moment");
        write(&root, "Cargo.toml", "[package]\nname = \"x\"\n");
        let kept = Kept::default();
        // Now: the file changed within the last two seconds, and might change again unseen in the same tick.
        let first = read_project(&kept, &root, SystemTime::now());
        assert!(!Arc::ptr_eq(&first, &read_project(&kept, &root, SystemTime::now())));
        // Forgotten when the project is no longer there.
        read_project(&kept, &root, later());
        kept.only(&[]);
        assert!(kept.0.lock().unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_worktree_of_git_is_stamped_by_its_own_index() {
        let root = folder("worktree");
        let main = root.join("main");
        write(&main, "README.md", "# x\n");
        git(&main, &["init", "-q", "-b", "main"]);
        git(&main, &["add", "."]);
        git(&main, &["-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-qm", "Start"]);
        let tree = root.join("tree");
        git(&main, &["worktree", "add", "-q", "-b", "side", tree.to_str().unwrap()]);
        let own = git_dir(&tree).unwrap();
        assert!(own.join("index").is_file(), "the index of the worktree is found through its .git file");
        let (stamp, _) = stamp_of(&tree);
        write(&tree, "more.txt", "more\n");
        git(&tree, &["add", "more.txt"]);
        assert_ne!(stamp_of(&tree).0, stamp);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn work_side_by_side_is_given_in_the_order_of_the_items() {
        let items: Vec<u64> = (0..50).collect();
        assert_eq!(side_by_side(&items, |n| n * 2), items.iter().map(|n| n * 2).collect::<Vec<_>>());
        assert!(side_by_side(&[] as &[u64], |n| *n).is_empty());
    }
}
