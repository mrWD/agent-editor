//! A package in the Preview: a library or a command-line tool, whose users are
//! other people's code and other people's shells.
//!
//! For them "what does it look like" has two answers, and both are here.
//!
//! - **What it hands out.** The files the task touched are read as they were
//!   where the branch left its base and as they are, and what each hands out
//!   to the code that uses it is compared (see [`surface`]): what was taken
//!   away, what changed its signature, what moved to another file, what is new.
//! - **The examples of its README.** The blocks of commands a reader would
//!   paste into a shell (see [`examples`]), each to be run in a terminal of the
//!   task, with what it prints.
//!
//! Reading runs nothing. An example runs when its button is pressed, and one
//! that reaches outside the project (it installs, publishes, removes, asks to
//! be an administrator) has to be asked for twice.
//!
//! Before it goes out, three more things are told: what the package says it is
//! (its manifest, see [`manifest_of`]), the newest entry of its changelog (see
//! [`changelog_of`]), and the commands that show what its users would get (see
//! [`commands_of`]): what goes into it, and whether it is used in a project of
//! its own. Those too run only when their button is pressed, and never publish.

pub mod examples;
pub mod surface;

use crate::gitops;
use crate::runner;
use crate::server::AppState;
use crate::tasks::Manager;
use crate::terminals::Terminals;
use anyhow::{Result, anyhow, bail};
use examples::Example;
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use surface::Change;

/// How many changed files are read, and how long one may be.
const MOST_FILES: usize = 300;
const MAX_FILE: u64 = 1024 * 1024;
/// The names a README goes by, in the order they are looked for.
const READMES: [&str; 4] = ["README.md", "readme.md", "Readme.md", "README.markdown"];

fn readme_of(root: &Path) -> Option<&'static str> {
    READMES.iter().copied().find(|name| root.join(name).is_file())
}

/// The examples of the project's README, with the ones the task wrote marked. `start` is where the
/// task's branch left its base, when that is known.
pub fn examples_of(root: &Path, start: Option<&str>) -> (Option<&'static str>, Vec<Example>) {
    let Some(name) = readme_of(root) else { return (None, Vec::new()) };
    let now = std::fs::read_to_string(root.join(name)).unwrap_or_default();
    let before = start.and_then(|start| gitops::bytes_at(root, start, name).ok().flatten());
    let before = before.map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
    // A README the task wrote itself is new from its first line: every example in it is the task's.
    let base = start.map(|_| before.unwrap_or_default());
    (Some(name), examples::examples(&now, base.as_deref()))
}

/// What the task changed in what the files of the project hand out, and how many files were read for it.
pub fn surface_of(root: &Path, start: &str) -> Result<(Vec<Change>, usize)> {
    let mut changes = Vec::new();
    let mut read = 0;
    for (path, change) in gitops::changed_since(root, start)? {
        if surface::is_aside(&path) || read >= MOST_FILES {
            continue;
        }
        let before = match change {
            "added" => None,
            _ => gitops::bytes_at(root, start, &path)?.filter(|bytes| bytes.len() as u64 <= MAX_FILE),
        };
        let file = root.join(&path);
        let short = std::fs::metadata(&file).is_ok_and(|meta| meta.len() <= MAX_FILE);
        let after = match change {
            "deleted" => None,
            _ if short => std::fs::read(&file).ok(),
            _ => None,
        };
        let items = |bytes: Option<Vec<u8>>| match bytes {
            Some(bytes) => surface::items(&path, &String::from_utf8_lossy(&bytes)),
            None => Some(Vec::new()),
        };
        // A language that is not read gives nothing to compare.
        let (Some(was), Some(now)) = (items(before), items(after)) else { continue };
        read += 1;
        changes.extend(surface::compare(&path, &was, &now));
    }
    surface::settle_moves(&mut changes);
    Ok((changes, read))
}

// ----- what the package says it is, its changelog, and what its users would get -----

/// What a project says it is published as, in the manifest at its top.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    /// "npm", "cargo", "python" or "go".
    pub ecosystem: &'static str,
    /// The file it is said in: `package.json`, `Cargo.toml`, `pyproject.toml`, `go.mod`.
    pub path: &'static str,
    pub name: Option<String>,
    /// As written, when it is written there.
    pub version: Option<String>,
    /// The line its version is written on, from 1.
    pub version_line: Option<usize>,
    /// It says it is not to be published: `"private": true`, `publish = false`.
    pub private: bool,
}

/// The value of `key = "value"` on a line of TOML, when the line is that.
fn toml_text(line: &str, key: &str) -> Option<String> {
    let rest = line.trim().strip_prefix(key)?.trim_start().strip_prefix('=')?.trim();
    let quote = rest.chars().next().filter(|sign| *sign == '"' || *sign == '\'')?;
    rest[1..].split(quote).next().map(str::to_string)
}

/// What a table of a TOML manifest says of its package.
#[derive(Debug, Default)]
struct Said {
    name: Option<String>,
    /// The version, with the line it is written on.
    version: Option<(String, usize)>,
    private: bool,
}

/// The name, the version with its line, and whether it may be published, of the first of `tables`
/// in a TOML file that has a name. Read line by line, as a person reads it.
fn toml_package(text: &str, tables: &[&str]) -> Option<Said> {
    let mut found: Option<Said> = None;
    for (at, line) in text.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with('[') {
            if found.as_ref().is_some_and(|said| said.name.is_some()) {
                break;
            }
            let table = trimmed.trim_matches(['[', ']']).trim();
            found = tables.contains(&table).then(Said::default);
            continue;
        }
        let Some(said) = &mut found else { continue };
        if let Some(value) = toml_text(trimmed, "name") {
            said.name = Some(value);
        } else if let Some(value) = toml_text(trimmed, "version") {
            said.version = Some((value, at + 1));
        } else if trimmed.replace(' ', "") == "publish=false" {
            said.private = true;
        }
    }
    found.filter(|said| said.name.is_some())
}

/// What the project says it is published as, from the first manifest at its top: `package.json`,
/// `Cargo.toml`, `pyproject.toml` or `go.mod`.
pub fn manifest_of(root: &Path) -> Option<Manifest> {
    let read = |name: &str| std::fs::read_to_string(root.join(name)).ok();
    if let Some(text) = read("package.json") {
        let json: Value = serde_json::from_str(&text).ok()?;
        let version = json.get("version").and_then(Value::as_str).map(str::to_string);
        let version_line = version
            .as_ref()
            .and_then(|_| text.lines().position(|line| line.trim_start().starts_with("\"version\"")))
            .map(|at| at + 1);
        return Some(Manifest {
            ecosystem: "npm",
            path: "package.json",
            name: json.get("name").and_then(Value::as_str).map(str::to_string),
            version,
            version_line,
            private: json.get("private").and_then(Value::as_bool) == Some(true),
        });
    }
    for (path, ecosystem, tables) in
        [("Cargo.toml", "cargo", &["package"][..]), ("pyproject.toml", "python", &["project", "tool.poetry"][..])]
    {
        let Some(text) = read(path) else { continue };
        let Some(said) = toml_package(&text, tables) else { continue };
        let (version, version_line) = said.version.map_or((None, None), |(version, line)| (Some(version), Some(line)));
        return Some(Manifest { ecosystem, path, name: said.name, version, version_line, private: said.private });
    }
    let text = read("go.mod")?;
    let module = text.lines().find_map(|line| line.trim().strip_prefix("module ")).map(|name| name.trim().to_string());
    Some(Manifest { ecosystem: "go", path: "go.mod", name: module, version: None, version_line: None, private: false })
}

/// The names a changelog goes by, in the order they are looked for.
const CHANGELOGS: [&str; 6] = ["CHANGELOG.md", "changelog.md", "Changelog.md", "CHANGES.md", "HISTORY.md", "CHANGELOG"];

/// The changelog of a project, with its newest entry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Changelog {
    pub path: &'static str,
    /// The heading of its newest entry, the first one under its title, without its `#`.
    pub heading: Option<String>,
    /// The line of that heading, from 1; the first line when it has none.
    pub line: usize,
    /// Whether the task wrote in it since its branch left its base.
    pub touched: bool,
}

/// The changelog at the top of a project, when it has one. `changed` is what the task changed.
pub fn changelog_of(root: &Path, changed: &[(String, &'static str)]) -> Option<Changelog> {
    let path = CHANGELOGS.iter().copied().find(|name| root.join(name).is_file())?;
    let text = std::fs::read_to_string(root.join(path)).unwrap_or_default();
    // The title is the one heading of the first level; an entry is a heading under it.
    let entry = text.lines().enumerate().find(|(_, line)| {
        let marks = line.chars().take_while(|sign| *sign == '#').count();
        marks >= 2 && line[marks..].starts_with(' ')
    });
    Some(Changelog {
        path,
        heading: entry.map(|(_, line)| line.trim_start_matches('#').trim().to_string()),
        line: entry.map_or(1, |(at, _)| at + 1),
        touched: changed.iter().any(|(file, _)| file == path),
    })
}

/// A command that shows what the users of the package would get. It never publishes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Command {
    /// "pack": what goes into the package; "try": the package used in a project of its own.
    pub id: &'static str,
    pub command: String,
    /// What it does besides, said before it runs.
    pub note: Option<&'static str>,
}

/// The ids of the commands, which are never the id of an example (those are eight hex digits).
const COMMANDS: [&str; 2] = ["pack", "try"];

/// Whether a name is one npm takes, and so one that can stand in a command line as it is.
fn npm_name(name: &str) -> bool {
    let plain = |part: &str| {
        !part.is_empty()
            && !part.starts_with(['.', '_'])
            && part.chars().all(|sign| sign.is_ascii_lowercase() || sign.is_ascii_digit() || "-._~".contains(sign))
    };
    match name.strip_prefix('@').and_then(|scoped| scoped.split_once('/')) {
        Some((scope, rest)) => plain(scope) && plain(rest),
        None => plain(name),
    }
}

const FETCHES: &str =
    "Its dependencies are fetched from the registry into a temporary folder; nothing is installed in the project.";
const BUILDS: &str = "Cargo builds the crate from what goes into it alone, under target/package.";

/// The commands a package offers: what goes into it, and whether it is used in a project of its
/// own. Only for a manifest that names the package and its version, which packing needs.
pub fn commands_of(manifest: Option<&Manifest>) -> Vec<Command> {
    let Some(manifest) = manifest else { return Vec::new() };
    let (Some(name), Some(_)) = (&manifest.name, &manifest.version) else { return Vec::new() };
    match manifest.ecosystem {
        "npm" if npm_name(name) => {
            // Packed into a folder of its own, installed into a project made there, and loaded the way
            // its users load it, by `require` or, for a package of modules alone, by `import`; what it
            // hands out is printed.
            let use_it = format!(
                "const name = '{name}'; const said = (m) => console.log('It loads, and hands out: ' + (Object.keys(m).join(', ') || 'nothing')); \
                 try {{ said(require(name)); }} catch (first) {{ import(name).then(said, () => {{ console.error(String(first)); process.exit(1); }}); }}"
            );
            let try_it = [
                "set -e".to_string(),
                "dir=$(mktemp -d)".to_string(),
                "echo \"Packed into $dir\"".to_string(),
                "npm pack --pack-destination \"$dir\"".to_string(),
                "cd \"$dir\"".to_string(),
                "npm init -y > /dev/null".to_string(),
                "npm install --no-audit --no-fund ./*.tgz".to_string(),
                format!("node -e {}", runner::quote(&use_it)),
            ]
            .join("\n");
            vec![
                Command { id: "pack", command: "npm pack --dry-run".into(), note: None },
                Command { id: "try", command: try_it, note: Some(FETCHES) },
            ]
        }
        "cargo" => vec![
            Command { id: "pack", command: "cargo package --list --allow-dirty".into(), note: None },
            Command { id: "try", command: "cargo package --allow-dirty".into(), note: Some(BUILDS) },
        ],
        _ => Vec::new(),
    }
}

fn purpose(id: &str) -> String {
    if COMMANDS.contains(&id) { format!("package:{id}") } else { format!("example:{id}") }
}

fn text<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

const NO_BASE: &str = "This task has no base branch, so what it changed in what the code hands out cannot be told.";

fn handle(manager: &Manager, terminals: &Arc<Terminals>, method: &str, params: &Value) -> Result<Value> {
    let task_id = text(params, "taskId")?;
    let (place, _) = runner::place_of(manager, task_id)?;
    let root = place.root.as_path();
    let start = crate::infra::start_of(manager, task_id, root)?;
    match method {
        "package.has" => {
            let (_, examples) = examples_of(root, start.as_deref());
            let touched = match &start {
                Some(start) if examples.is_empty() => !surface_of(root, start)?.0.is_empty(),
                _ => false,
            };
            Ok(json!({ "has": !examples.is_empty() || touched }))
        }
        "package.get" => {
            let (readme, examples) = examples_of(root, start.as_deref());
            let (changes, files) = match &start {
                Some(start) => surface_of(root, start)?,
                None => (Vec::new(), 0),
            };
            let touched = match &start {
                Some(start) => gitops::changed_since(root, start).unwrap_or_default(),
                None => Vec::new(),
            };
            let manifest = manifest_of(root);
            Ok(json!({
                "readme": readme, "examples": examples,
                "changes": changes, "files": files, "note": start.is_none().then_some(NO_BASE),
                "commands": commands_of(manifest.as_ref()), "manifest": manifest,
                "changelog": changelog_of(root, &touched),
            }))
        }
        "package.run" if COMMANDS.contains(&text(params, "id")?) => {
            let id = text(params, "id")?;
            let command = commands_of(manifest_of(root).as_ref())
                .into_iter()
                .find(|one| one.id == id)
                .ok_or_else(|| anyhow!("This package has no such command any more. Look again."))?;
            if terminals.find(task_id, &purpose(id)).is_some() {
                bail!("It is running already. Stop it first, or wait for it to end.");
            }
            let info = terminals.run(task_id, root, &command.command, &purpose(id), &place.env)?;
            Ok(json!({ "termId": info.term_id, "command": command.command }))
        }
        "package.run" => {
            let id = text(params, "id")?;
            let (_, examples) = examples_of(root, start.as_deref());
            let example = examples
                .into_iter()
                .find(|one| one.id == id)
                .ok_or_else(|| anyhow!("The README has no such example any more. Look again."))?;
            // One that reaches outside the project is run only when it was asked for knowingly.
            if let Some(why) = example.danger
                && params.get("sure").and_then(Value::as_bool) != Some(true)
            {
                bail!("{why} Ask for it once more to run it all the same.");
            }
            if terminals.find(task_id, &purpose(id)).is_some() {
                bail!("It is running already. Stop it first, or wait for it to end.");
            }
            let info = terminals.run(task_id, root, &example.script, &purpose(id), &place.env)?;
            Ok(json!({ "termId": info.term_id }))
        }
        "package.state" => {
            Ok(crate::jobs::run_state(terminals, task_id, &purpose(text(params, "id")?), &place.secrets))
        }
        "package.stop" => {
            if let Some(info) = terminals.find(task_id, &purpose(text(params, "id")?)) {
                terminals.stop(info.term_id)?;
            }
            Ok(json!({}))
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// The commands of the Package view.
///
/// - `package.has { taskId }` says whether there is anything to show: the README has examples, or the
///   task changed what the code hands out.
/// - `package.get { taskId }` gives `{ readme, examples, changes, files, note }`. An example is
///   `{ id, heading, script, danger, new }`. A change is `{ path, name, kind, change, level, before,
///   after, to }`: `change` is "removed", "changed", "moved" or "added", `level` is "breaking",
///   "careful" or "safe". `files` is how many of the files the task touched were read.
///   It also gives `manifest` (`{ ecosystem, path, name, version, versionLine, private }`, or null),
///   `changelog` (`{ path, heading, line, touched }`, or null) and `commands`, each `{ id, command,
///   note }`: "pack" says what goes into the package, "try" uses it in a project of its own.
/// - `package.run { taskId, id, sure? }` runs an example in a terminal of the task, from the top of the
///   project. One with a `danger` runs only with `sure: true`. With the id of a command, it runs
///   that command there.
/// - `package.state { taskId, id }` says whether it still runs, how it ended and what it printed.
/// - `package.stop { taskId, id }` stops it.
///
/// They read many files, so they run off the event loop.
pub async fn command(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let (manager, terminals) = (state.manager.clone(), state.terminals.clone());
    let (method, params) = (method.to_string(), params.clone());
    tokio::task::spawn_blocking(move || handle(&manager, &terminals, &method, &params)).await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ae-package-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn write(&self, path: &str, text: &str) {
            std::fs::write(self.0.join(path), text).unwrap();
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn what_a_package_says_it_is_is_read_from_its_manifest() {
        let npm = Folder::new("npm");
        assert_eq!(manifest_of(&npm.0), None, "no manifest, nothing said");
        npm.write(
            "package.json",
            "{\n  \"name\": \"@shop/client\",\n  \"private\": true,\n  \"version\": \"1.4.2\"\n}\n",
        );
        npm.write("Cargo.toml", "[package]\nname = \"not-this-one\"\n");
        assert_eq!(
            manifest_of(&npm.0),
            Some(Manifest {
                ecosystem: "npm",
                path: "package.json",
                name: Some("@shop/client".into()),
                version: Some("1.4.2".into()),
                version_line: Some(4),
                private: true,
            })
        );

        let cargo = Folder::new("cargo");
        cargo.write(
            "Cargo.toml",
            "[workspace]\nmembers = []\n\n[package]\nname = \"shop\" # the crate\nversion = '0.3.0'\npublish = false\n\n[dependencies]\nname = \"x\"\n",
        );
        let read = manifest_of(&cargo.0).unwrap();
        assert_eq!(
            (read.ecosystem, read.name.as_deref(), read.version.as_deref(), read.version_line, read.private),
            ("cargo", Some("shop"), Some("0.3.0"), Some(6), true)
        );

        // A version Cargo takes from the workspace is no version written here.
        cargo.write("Cargo.toml", "[package]\nname = \"shop\"\nversion.workspace = true\n");
        assert_eq!(manifest_of(&cargo.0).unwrap().version, None);

        let python = Folder::new("python");
        python.write(
            "pyproject.toml",
            "[build-system]\nrequires = []\n\n[tool.poetry]\nname = \"orders-client\"\nversion = \"1.4.2\"\n",
        );
        let read = manifest_of(&python.0).unwrap();
        assert_eq!(
            (read.ecosystem, read.name.as_deref(), read.version_line),
            ("python", Some("orders-client"), Some(6))
        );

        let go = Folder::new("go");
        go.write("go.mod", "module example.com/shop\n\ngo 1.22\n");
        let read = manifest_of(&go.0).unwrap();
        assert_eq!((read.ecosystem, read.name.as_deref(), read.version), ("go", Some("example.com/shop"), None));
    }

    #[test]
    fn the_newest_entry_of_a_changelog_is_its_first_heading_under_its_title() {
        let project = Folder::new("changelog");
        assert_eq!(changelog_of(&project.0, &[]), None);
        project.write(
            "CHANGELOG.md",
            "# Changelog\n\nAll notable changes.\n\n## [1.4.2] - 2026-11-02\n\n- Fixed\n\n## [1.4.1]\n",
        );
        let touched = [("CHANGELOG.md".to_string(), "modified")];
        assert_eq!(
            changelog_of(&project.0, &touched),
            Some(Changelog {
                path: "CHANGELOG.md",
                heading: Some("[1.4.2] - 2026-11-02".into()),
                line: 5,
                touched: true
            })
        );
        project.write("CHANGELOG.md", "#Not a heading\nJust words.\n");
        assert_eq!(
            changelog_of(&project.0, &[]),
            Some(Changelog { path: "CHANGELOG.md", heading: None, line: 1, touched: false })
        );
    }

    #[test]
    #[cfg_attr(windows, ignore = "the lines are spelled for a POSIX shell")]
    fn what_goes_into_a_package_and_its_use_in_a_project_of_its_own_are_offered_only_where_they_work() {
        let manifest = |ecosystem, name: Option<&str>, version: Option<&str>| Manifest {
            ecosystem,
            path: "package.json",
            name: name.map(str::to_string),
            version: version.map(str::to_string),
            version_line: None,
            private: false,
        };
        let npm = commands_of(Some(&manifest("npm", Some("@shop/client"), Some("1.0.0"))));
        assert_eq!(npm.iter().map(|one| one.id).collect::<Vec<_>>(), ["pack", "try"]);
        assert_eq!(npm[0].command, "npm pack --dry-run");
        let try_it = &npm[1].command;
        assert!(try_it.starts_with("set -e\ndir=$(mktemp -d)\n"), "{try_it}");
        assert!(
            try_it.contains("npm install --no-audit --no-fund ./*.tgz\nnode -e 'const name = '\\''@shop/client'\\'';")
        );
        assert!(!try_it.contains("publish"), "nothing is ever published");
        assert_eq!(npm[1].note, Some(FETCHES));

        let cargo = commands_of(Some(&manifest("cargo", Some("shop"), Some("0.3.0"))));
        assert_eq!(
            cargo.iter().map(|one| one.command.as_str()).collect::<Vec<_>>(),
            ["cargo package --list --allow-dirty", "cargo package --allow-dirty"]
        );

        // Packing needs a name and a version; a name a shell would read as more than a name is never let in.
        assert!(commands_of(Some(&manifest("npm", Some("shop"), None))).is_empty());
        assert!(commands_of(Some(&manifest("npm", Some("shop'; rm -rf ~; '"), Some("1.0.0")))).is_empty());
        assert!(commands_of(Some(&manifest("npm", Some("Shop"), Some("1.0.0")))).is_empty());
        // Python and Go are not packed here.
        assert!(commands_of(Some(&manifest("python", Some("shop"), Some("1.0.0")))).is_empty());
        assert!(commands_of(None).is_empty());
        assert_eq!(purpose("pack"), "package:pack");
        assert_eq!(purpose("0a1b2c3d"), "example:0a1b2c3d");
    }
}
