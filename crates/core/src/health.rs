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
use std::collections::HashSet;
use std::path::Path;
use std::process::{Command, Stdio};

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
    /// Where the project lives on GitHub or GitLab: `owner/name`.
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

fn see(root: &Path) -> Seen {
    let found = checks::detect(root);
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
    /// out, and for each project its checks with whether each is on.
    pub fn health(&self) -> Result<Value> {
        let ignored = self.ignored_findings();
        let audit: Value =
            self.store().setting(AUDIT_KEY)?.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or(Value::Null);
        let mut findings = Vec::new();
        let mut left_out = 0;
        let mut projects = Vec::new();
        for project in self.store().projects()? {
            let root = Path::new(&project.path);
            let seen = see(root);
            let mut found = seen.missing();
            // The package manager's audit, as far as it was asked since the project is here.
            let asked = audit.get("at").and_then(Value::as_u64).is_some_and(|at| at >= project.created_at);
            let counts = audit.pointer(&format!("/projects/{}", project.id)).filter(|_| asked).and_then(|counts| {
                Some((counts["total"].as_u64()?, counts["high"].as_u64()?, counts["critical"].as_u64()?))
            });
            let audited = match counts {
                Some((total, high, critical)) => {
                    json!({ "state": "read", "total": total, "high": high, "critical": critical })
                }
                // npm was asked and gave no answer: the project has no package-lock.json, or npm could not be run.
                None if asked => json!({ "state": "noAnswer" }),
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
            for one in self.noticed().iter().filter(|one| one["projectId"] == project.id.as_str()) {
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
            projects.push(json!({
                "projectId": project.id,
                "checks": self.project_checks_list(&project)?,
                // The set of checks of the project's site (see `sitechecks`).
                "site": self.site_set(&project.id),
                // What the editor looks for in the project's files, in place or not, by the names it has there.
                "seen": seen.said(),
                "audit": audited,
                "ignored": ignored_here,
            }));
        }
        Ok(json!({
            "findings": findings,
            "ignored": left_out,
            "auditedAt": audit.get("at").cloned().unwrap_or(Value::Null),
            "projects": projects,
            // What a set of checks of a site may name and starts from: the crawlers that are
            // known, and the files a page is made of when a project does not say.
            "crawlers": crate::seo::aisearch::tokens(),
            "frontend": crate::sitechecks::FRONTEND.to_vec(),
            "sonar": self.sonar_status(),
        }))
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

    /// The checks of a project with whether each is on. See `checks`.
    fn project_checks_list(&self, project: &Project) -> Result<Value> {
        Ok(json!(self.project_check_defs(&project.id, Path::new(&project.path))))
    }
}
