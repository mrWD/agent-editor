//! The Python a project's language server works with.
//!
//! A Python project keeps its packages in an environment of its own (`python -m venv venv`).
//! A language server that is not told about it takes the first Python on PATH, which has none
//! of those packages, and every import of one is "could not be resolved". So before the server
//! of a Python file starts, the core looks for the project's environment, in this order:
//!
//! 1. the one the project names for Pyright itself: `venv`, in `venvPath` or else in the folder
//!    of the config, in `pyrightconfig.json`, or in `[tool.pyright]` of `pyproject.toml` when
//!    there is no `pyrightconfig.json` (Pyright reads them the same way);
//! 2. `.venv`;
//! 3. `venv`.
//!
//! An environment is a folder with `pyvenv.cfg` in it, the sign `gitstart.rs` and `watch.rs`
//! know one by, and with its interpreter. It is looked for in the task's folder, then in the
//! project's: a task of a git project works in a copy of its own, and an environment is
//! commonly kept out of git, so the copy has none.
//!
//! The server is told in both ways servers listen to: Pyright asks its client for the
//! `python` settings and is given `pythonPath`; and the server's process has the environment's
//! programs first on PATH and `VIRTUAL_ENV` set, as `activate` does it, which is how `pylsp`
//! finds it. Without an environment nothing changes: the server takes the first Python on PATH.

use crate::map::resolve::loosen_json;
use serde_json::{Value, json};
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// The names an environment usually has, in the order they are looked for.
const USUAL_NAMES: [&str; 2] = [".venv", "venv"];

/// Who chose the Python.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Chosen {
    /// The project's config for Pyright: the name of the file it is in.
    Config(&'static str),
    /// Found under one of the usual names.
    Found,
    /// Nobody: the project has no environment, and the first Python on PATH is used.
    Path,
}

/// The Python of a project, as its language server is to use it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PythonEnv {
    /// The environment's folder. `None` when the project has no environment.
    pub folder: Option<PathBuf>,
    /// The environment's name for the user: its path from the folder it was found in, as `venv`.
    pub name: Option<String>,
    /// The interpreter: the environment's, or else the first on PATH, when there is one.
    pub interpreter: Option<PathBuf>,
    /// The version `pyvenv.cfg` says the environment was made with.
    pub version: Option<String>,
    pub chosen: Chosen,
    /// Whether the environment is in the project's folder, not in the task's own.
    pub in_project: bool,
    /// A config of the project that names an environment which is not there: the file and the name.
    pub missing: Option<(&'static str, String)>,
    /// When the folder the environment keeps its packages in last changed. Installing or
    /// removing a package changes it, so a server that knew the old packages is told apart.
    pub packages_changed: Option<SystemTime>,
}

impl PythonEnv {
    /// What Pyright is given when it asks for the settings in the section `python`.
    pub fn settings(&self) -> Value {
        match (&self.folder, &self.interpreter) {
            (Some(_), Some(interpreter)) => json!({ "pythonPath": interpreter }),
            _ => Value::Null,
        }
    }

    /// The PATH the server's process gets: the environment's programs before everything else.
    /// `None` when there is no environment, and the server keeps the PATH it would have had.
    pub fn path_with_programs_first(&self, path: Option<&OsStr>) -> Option<OsString> {
        self.folder.as_ref()?;
        let programs = self.interpreter.as_deref()?.parent()?;
        let mut places = vec![programs.to_path_buf()];
        places.extend(path.into_iter().flat_map(std::env::split_paths).filter(|place| place != programs));
        std::env::join_paths(places).ok()
    }

    /// What the interface is told.
    pub fn to_json(&self) -> Value {
        json!({
            "environment": self.name,
            "interpreter": self.interpreter,
            "version": self.version,
            "chosenBy": match self.chosen {
                Chosen::Config(file) => file,
                Chosen::Found => "found",
                Chosen::Path => "path",
            },
            "inProject": self.in_project,
            "missing": self.missing.as_ref().map(|(file, name)| json!({ "file": file, "name": name })),
        })
    }
}

/// The Python of a project: its environment, looked for in the task's folder and then in the
/// project's, or else the first Python on PATH.
pub fn environment(task_folder: &Path, project_folder: Option<&Path>) -> PythonEnv {
    let mut places = vec![(task_folder, false)];
    places.extend(project_folder.filter(|project| *project != task_folder).map(|project| (project, true)));
    let mut missing = None;
    for (place, in_project) in places {
        let named = configured(place);
        let mut candidates = Vec::new();
        if let Some((file, folder, name)) = &named {
            candidates.push((folder.clone(), Chosen::Config(file)));
            missing.get_or_insert((*file, name.clone()));
        }
        candidates.extend(USUAL_NAMES.iter().map(|name| (place.join(name), Chosen::Found)));
        for (folder, chosen) in candidates {
            let Some((interpreter, version)) = environment_at(&folder) else { continue };
            return PythonEnv {
                name: Some(shown_name(place, &folder)),
                interpreter: Some(interpreter),
                version,
                chosen,
                in_project,
                // A name the config gave is "missing" only when no config's name was found.
                missing: if matches!(chosen, Chosen::Config(_)) { None } else { missing },
                packages_changed: packages_changed(&folder),
                folder: Some(folder),
            };
        }
    }
    PythonEnv {
        folder: None,
        name: None,
        interpreter: first_python_on_path(),
        version: None,
        chosen: Chosen::Path,
        in_project: false,
        missing,
        packages_changed: None,
    }
}

/// The environment a project's config for Pyright names in a folder: the file it is named in,
/// the environment's folder, and the name as it is written.
fn configured(place: &Path) -> Option<(&'static str, PathBuf, String)> {
    // Pyright reads `pyproject.toml` only when there is no `pyrightconfig.json`.
    let (file, venv_path, venv) = match std::fs::read_to_string(place.join("pyrightconfig.json")) {
        Ok(text) => {
            let config: Value = serde_json::from_str(&loosen_json(&text)).ok()?;
            let text_of = |key: &str| config.get(key).and_then(Value::as_str).map(str::to_string);
            ("pyrightconfig.json", text_of("venvPath"), text_of("venv")?)
        }
        Err(_) => {
            let (venv_path, venv) = tool_pyright(&std::fs::read_to_string(place.join("pyproject.toml")).ok()?);
            ("pyproject.toml", venv_path, venv?)
        }
    };
    // A relative `venvPath` is read from the folder of the config, and without one the folder itself is meant.
    let base = venv_path.map_or_else(|| place.to_path_buf(), |venv_path| place.join(venv_path));
    Some((file, base.join(&venv), venv))
}

/// `venvPath` and `venv` from the table `[tool.pyright]` of a `pyproject.toml`. Only lines
/// `key = "value"` of that table are read: the way these two are written.
fn tool_pyright(text: &str) -> (Option<String>, Option<String>) {
    let (mut inside, mut venv_path, mut venv) = (false, None, None);
    for line in text.lines() {
        let line = line.trim();
        if line.starts_with('[') {
            let header: String = line.split('#').next().unwrap_or_default().split_whitespace().collect();
            inside = header == "[tool.pyright]";
            continue;
        }
        let Some((key, value)) = line.split_once('=').filter(|_| inside) else { continue };
        let key = key.trim().trim_matches(['"', '\'']);
        match key {
            "venvPath" => venv_path = toml_string(value.trim()),
            "venv" => venv = toml_string(value.trim()),
            _ => {}
        }
    }
    (venv_path, venv)
}

/// The text of a TOML string: `"basic"`, with its escapes, or `'literal'`. Whatever follows it is a comment.
fn toml_string(value: &str) -> Option<String> {
    if let Some(literal) = value.strip_prefix('\'') {
        return literal.split_once('\'').map(|(text, _)| text.to_string());
    }
    let mut text = String::new();
    let mut chars = value.strip_prefix('"')?.chars();
    while let Some(sign) = chars.next() {
        match sign {
            '"' => return Some(text),
            '\\' => match chars.next()? {
                'n' => text.push('\n'),
                't' => text.push('\t'),
                other => text.push(other),
            },
            other => text.push(other),
        }
    }
    None
}

/// The interpreter of the environment in a folder, and the version it was made with.
/// `None` when the folder is not an environment, or not a whole one yet.
fn environment_at(folder: &Path) -> Option<(PathBuf, Option<String>)> {
    let config = std::fs::read_to_string(folder.join("pyvenv.cfg")).ok()?;
    let interpreter = interpreter_in(folder)?;
    Some((interpreter, version_in(&config)))
}

/// Where an environment keeps its interpreter: `bin/python`, or `Scripts\python.exe` on Windows.
fn interpreter_in(folder: &Path) -> Option<PathBuf> {
    let places: &[&str] =
        if cfg!(windows) { &["Scripts/python.exe", "bin/python.exe"] } else { &["bin/python", "bin/python3"] };
    // A link to an interpreter that was taken away (an upgraded Python, say) is no interpreter.
    places.iter().map(|place| folder.join(place)).find(|interpreter| interpreter.is_file())
}

/// The version a `pyvenv.cfg` names: `version` (venv) or `version_info` (uv, virtualenv).
fn version_in(config: &str) -> Option<String> {
    let value_of = |wanted: &str| {
        config.lines().find_map(|line| {
            let (key, value) = line.split_once('=')?;
            (key.trim() == wanted).then(|| value.trim().to_string()).filter(|value| !value.is_empty())
        })
    };
    let version = value_of("version").or_else(|| value_of("version_info"))?;
    // virtualenv writes "3.12.11.final.0": the numbers are what is read.
    let numbers: Vec<&str> = version.split('.').take_while(|part| part.parse::<u32>().is_ok()).take(3).collect();
    (!numbers.is_empty()).then(|| numbers.join("."))
}

/// The environment's name as the user knows it: its path from the folder it was found in.
fn shown_name(place: &Path, folder: &Path) -> String {
    let shown = folder.strip_prefix(place).unwrap_or(folder);
    shown.to_string_lossy().replace('\\', "/")
}

/// The folders an environment keeps its packages in: `Lib/site-packages` on Windows,
/// `lib/python3.12/site-packages` everywhere else.
pub(super) fn packages_folders(folder: &Path) -> Vec<PathBuf> {
    let mut found = vec![folder.join("Lib").join("site-packages")];
    if let Ok(entries) = std::fs::read_dir(folder.join("lib")) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with("python") {
                found.push(entry.path().join("site-packages"));
            }
        }
    }
    found.retain(|path| path.is_dir());
    found
}

/// Modules that come with Python itself and are imported often enough to be worth offering.
/// Not all of the standard library: its long tail is rarely typed, and would crowd the list.
const STANDARD: &[&str] = &[
    "abc",
    "argparse",
    "asyncio",
    "base64",
    "collections",
    "contextlib",
    "copy",
    "csv",
    "dataclasses",
    "datetime",
    "decimal",
    "enum",
    "functools",
    "glob",
    "hashlib",
    "heapq",
    "http",
    "importlib",
    "inspect",
    "io",
    "itertools",
    "json",
    "logging",
    "math",
    "operator",
    "os",
    "pathlib",
    "pickle",
    "platform",
    "pprint",
    "queue",
    "random",
    "re",
    "secrets",
    "shutil",
    "signal",
    "socket",
    "sqlite3",
    "statistics",
    "string",
    "subprocess",
    "sys",
    "tempfile",
    "textwrap",
    "threading",
    "time",
    "timeit",
    "traceback",
    "types",
    "typing",
    "unittest",
    "urllib",
    "uuid",
    "warnings",
    "weakref",
    "zipfile",
    "zoneinfo",
];

/// Whether a name can stand after `import`: letters, digits and underscores, not starting with a digit.
pub(super) fn importable(name: &str) -> bool {
    let mut letters = name.chars();
    letters.next().is_some_and(|first| first.is_alphabetic() || first == '_')
        && letters.all(|letter| letter.is_alphanumeric() || letter == '_')
}

/// The modules one folder offers to `import`: its packages (folders with Python in them) and its
/// single-file modules. Names that begin with an underscore are someone's own business.
pub(super) fn modules_in(folder: &Path, found: &mut std::collections::BTreeSet<String>) {
    let Ok(entries) = std::fs::read_dir(folder) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let path = entry.path();
        let module = if path.is_dir() {
            // A package has `__init__.py`; one without it still imports when it holds modules.
            let holds_python = path.join("__init__.py").is_file()
                || std::fs::read_dir(&path)
                    .map(|inside| inside.flatten().any(|one| one.path().extension().is_some_and(|end| end == "py")))
                    .unwrap_or(false);
            holds_python.then_some(name)
        } else {
            // `module.py`, or a compiled one: `module.cpython-312-darwin.so`, `module.pyd`.
            let (stem, ends) = name.split_once('.').unwrap_or((name.as_str(), ""));
            (ends == "py" || ends.ends_with("so") || ends.ends_with("pyd")).then(|| stem.to_string())
        };
        if let Some(module) = module.filter(|module| importable(module) && !module.starts_with('_')) {
            found.insert(module);
        }
    }
}

/// What can be imported by name in a task: the packages installed in its environment, the
/// packages and modules at the top of its own folder, and the usual ones of Python itself.
///
/// The language server offers a module to import only once it has read it, which is after some
/// open file imports it. The first `@pytest` of a project is typed before that; the editor offers
/// these names itself.
pub fn modules(environment: Option<&Path>, task_folder: &Path) -> Vec<String> {
    let mut found: std::collections::BTreeSet<String> = STANDARD.iter().map(|name| name.to_string()).collect();
    for folder in environment.into_iter().flat_map(packages_folders) {
        modules_in(&folder, &mut found);
    }
    modules_in(task_folder, &mut found);
    // The environment itself lies in the folder and is no module of the project.
    if let Some(inside) = environment.and_then(|folder| folder.strip_prefix(task_folder).ok())
        && let Some(first) = inside.components().next()
    {
        found.remove(&*first.as_os_str().to_string_lossy());
    }
    found.into_iter().collect()
}

/// When an environment's packages last changed: the newest of its `site-packages` folders.
fn packages_changed(folder: &Path) -> Option<SystemTime> {
    let changed = |path: PathBuf| std::fs::metadata(path).and_then(|meta| meta.modified()).ok();
    // `Lib/site-packages` on Windows, `lib/python3.12/site-packages` everywhere else.
    let mut found: Vec<SystemTime> = changed(folder.join("Lib").join("site-packages")).into_iter().collect();
    if let Ok(entries) = std::fs::read_dir(folder.join("lib")) {
        for entry in entries.flatten() {
            if entry.file_name().to_string_lossy().starts_with("python") {
                found.extend(changed(entry.path().join("site-packages")));
            }
        }
    }
    found.into_iter().max()
}

/// The Python a server takes when it is told none: the first `python3`, else `python`, on PATH.
fn first_python_on_path() -> Option<PathBuf> {
    which::which("python3").or_else(|_| which::which("python")).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder for one test, removed when the value is dropped.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("ae-pyenv-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(crate::paths::real_path(&dir).unwrap())
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.0.join(path);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        /// An environment as `python -m venv` makes one, with a package in it.
        fn environment(&self, path: &str, version: &str) -> PathBuf {
            self.write(&format!("{path}/pyvenv.cfg"), &format!("home = /usr/bin\nversion = {version}\n"));
            let interpreter = if cfg!(windows) { "Scripts/python.exe" } else { "bin/python" };
            self.write(&format!("{path}/{interpreter}"), "");
            let packages =
                if cfg!(windows) { "Lib/site-packages".to_string() } else { "lib/python3.12/site-packages".into() };
            self.write(&format!("{path}/{packages}/orders/__init__.py"), "");
            self.0.join(path).join(interpreter)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn the_modules_a_task_can_import_are_those_installed_those_of_its_own_and_the_usual_ones() {
        let root = std::env::temp_dir().join(format!("ae-python-modules-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let packages =
            root.join("venv").join(if cfg!(windows) { "Lib/site-packages" } else { "lib/python3.12/site-packages" });
        for made in ["pytest", "sqlalchemy/orm", "pytest-9.0.dist-info", "_pytest", "namespace_only/inner", "empty"] {
            std::fs::create_dir_all(packages.join(made)).unwrap();
        }
        for file in [
            "pytest/__init__.py",
            "sqlalchemy/__init__.py",
            "_pytest/__init__.py",
            "namespace_only/part.py",
            "six.py",
            "fast.cpython-312-darwin.so",
            "not-a-name.py",
            "README.txt",
        ] {
            std::fs::write(packages.join(file), "").unwrap();
        }
        std::fs::write(root.join("venv").join("pyvenv.cfg"), "version = 3.12.1\n").unwrap();
        // The project's own: a package, a module, and a folder that is neither.
        std::fs::create_dir_all(root.join("app")).unwrap();
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::write(root.join("app").join("__init__.py"), "").unwrap();
        std::fs::write(root.join("main.py"), "").unwrap();
        std::fs::write(root.join("docs").join("notes.md"), "").unwrap();

        let found = modules(Some(&root.join("venv")), &root);
        for wanted in ["pytest", "sqlalchemy", "six", "fast", "namespace_only", "app", "main", "json", "os"] {
            assert!(found.contains(&wanted.to_string()), "{wanted} is missing from {found:?}");
        }
        for unwanted in ["_pytest", "pytest-9", "empty", "docs", "venv", "README", "not-a-name", "not"] {
            assert!(!found.contains(&unwanted.to_string()), "{unwanted} must not be offered: {found:?}");
        }
        let mut sorted = found.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(found, sorted, "each once, in order");
        // Without an environment the usual ones and the project's own are still there.
        let bare = modules(None, &root);
        assert!(
            bare.contains(&"json".to_string())
                && bare.contains(&"app".to_string())
                && !bare.contains(&"pytest".to_string())
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn dot_venv_comes_before_venv_and_a_folder_without_pyvenv_cfg_is_no_environment() {
        let folder = Folder::new("names");
        let root = &folder.0;
        // A folder called venv that is not an environment, and nothing else: the first Python on PATH.
        folder.write("venv/notes.txt", "");
        let none = environment(root, None);
        assert_eq!((&none.folder, &none.name, none.chosen), (&None, &None, Chosen::Path));
        assert_eq!(none.interpreter, first_python_on_path());
        assert_eq!(none.settings(), Value::Null, "Pyright is told nothing and keeps to its own way");

        let venv = folder.environment("venv", "3.12.11");
        let found = environment(root, None);
        assert_eq!(found.folder.as_deref(), Some(root.join("venv").as_path()));
        assert_eq!(found.name.as_deref(), Some("venv"));
        assert_eq!(found.interpreter.as_deref(), Some(venv.as_path()));
        assert_eq!(found.version.as_deref(), Some("3.12.11"));
        assert_eq!((found.chosen, found.in_project, &found.missing), (Chosen::Found, false, &None));
        assert_eq!(found.settings(), json!({ "pythonPath": venv }));
        assert!(found.packages_changed.is_some());

        let dot = folder.environment(".venv", "3.13.1");
        let preferred = environment(root, None);
        assert_eq!(preferred.name.as_deref(), Some(".venv"));
        assert_eq!(preferred.interpreter.as_deref(), Some(dot.as_path()));
    }

    #[test]
    fn an_environment_whose_interpreter_is_not_there_yet_is_not_taken() {
        let folder = Folder::new("half");
        // `python -m venv` writes pyvenv.cfg first and the interpreter after it.
        folder.write(".venv/pyvenv.cfg", "home = /usr/bin\n");
        folder.environment("venv", "3.11.4");
        assert_eq!(environment(&folder.0, None).name.as_deref(), Some("venv"));
    }

    #[test]
    fn the_environment_the_project_names_for_pyright_wins() {
        let folder = Folder::new("config");
        let root = &folder.0;
        folder.environment(".venv", "3.12.11");
        let named = folder.environment("envs/py311", "3.11.9");

        // pyproject.toml, read only in its table [tool.pyright], comments and all.
        folder.write(
            "pyproject.toml",
            "[project]\nname = \"shop\"\nvenv = \"not-this\"\n\n[tool.pyright]  # types\nvenvPath = \"envs\" # where\nvenv = 'py311'\n\n[tool.ruff]\nvenv = \"nor-this\"\n",
        );
        let from_pyproject = environment(root, None);
        assert_eq!(from_pyproject.chosen, Chosen::Config("pyproject.toml"));
        assert_eq!(from_pyproject.interpreter.as_deref(), Some(named.as_path()));
        assert_eq!(from_pyproject.name.as_deref(), Some("envs/py311"));
        assert_eq!(from_pyproject.version.as_deref(), Some("3.11.9"));

        // pyrightconfig.json, with the comments Pyright allows in it, takes the place of pyproject.toml.
        folder.write(
            "pyrightconfig.json",
            "{\n  // the project's own\n  \"venvPath\": \".\",\n  \"venv\": \".venv\",\n}\n",
        );
        let from_config = environment(root, None);
        assert_eq!(from_config.chosen, Chosen::Config("pyrightconfig.json"));
        assert_eq!(from_config.name.as_deref(), Some(".venv"));

        // Without venvPath, the folder of the config is meant.
        folder.write("pyrightconfig.json", "{ \"venv\": \"envs/py311\" }");
        assert_eq!(environment(root, None).name.as_deref(), Some("envs/py311"));

        // A config that names nothing leaves the choice to the usual names.
        folder.write("pyrightconfig.json", "{ \"typeCheckingMode\": \"strict\" }");
        let unnamed = environment(root, None);
        assert_eq!((unnamed.name.as_deref(), unnamed.chosen, unnamed.missing), (Some(".venv"), Chosen::Found, None));
    }

    #[test]
    fn an_environment_a_config_names_and_that_is_not_there_is_said() {
        let folder = Folder::new("missing");
        let root = &folder.0;
        folder.write("pyrightconfig.json", "{ \"venvPath\": \".\", \"venv\": \"env\" }");
        let none = environment(root, None);
        assert_eq!(none.chosen, Chosen::Path);
        assert_eq!(none.missing, Some(("pyrightconfig.json", "env".to_string())));
        assert_eq!(
            none.to_json()["missing"],
            json!({ "file": "pyrightconfig.json", "name": "env" }),
            "the interface can say why the usual Python is used"
        );

        // As Pyright does, the usual names are looked at next; what the config named is still said.
        folder.environment("venv", "3.12.11");
        let found = environment(root, None);
        assert_eq!((found.name.as_deref(), found.chosen), (Some("venv"), Chosen::Found));
        assert_eq!(found.missing, Some(("pyrightconfig.json", "env".to_string())));
    }

    #[test]
    fn a_task_in_a_working_copy_of_its_own_uses_the_environment_of_the_project() {
        let project = Folder::new("project");
        let task = Folder::new("worktree");
        // The project's config is in git, so the task's copy has it too; the environment is not.
        let text = "{ \"venvPath\": \".\", \"venv\": \"venv\" }";
        project.write("pyrightconfig.json", text);
        task.write("pyrightconfig.json", text);
        let interpreter = project.environment("venv", "3.12.11");

        let used = environment(&task.0, Some(&project.0));
        assert_eq!(used.interpreter.as_deref(), Some(interpreter.as_path()));
        assert_eq!((used.name.as_deref(), used.in_project), (Some("venv"), true));
        assert_eq!((used.chosen, &used.missing), (Chosen::Config("pyrightconfig.json"), &None));
        assert_eq!(used.to_json()["inProject"], true);

        // An environment of the task's own comes first.
        let own = task.environment(".venv", "3.13.1");
        let preferred = environment(&task.0, Some(&project.0));
        assert_eq!(preferred.interpreter.as_deref(), Some(own.as_path()));
        assert!(!preferred.in_project);
        // The project's folder is looked in once, when the task works in it.
        assert!(!environment(&project.0, Some(&project.0)).in_project);
    }

    #[test]
    fn installing_a_package_is_seen_in_when_the_packages_changed() {
        let folder = Folder::new("packages");
        folder.environment("venv", "3.12.11");
        let before = environment(&folder.0, None);
        std::thread::sleep(std::time::Duration::from_millis(20));
        let packages = if cfg!(windows) { "venv/Lib/site-packages" } else { "venv/lib/python3.12/site-packages" };
        std::fs::create_dir(folder.0.join(packages).join("sqlalchemy")).unwrap();
        let after = environment(&folder.0, None);
        assert_ne!(before.packages_changed, after.packages_changed);
        assert_ne!(before, after, "a server that knew the old packages is told apart");
        // Nothing changed, nothing is told apart.
        assert_eq!(after, environment(&folder.0, None));
    }

    #[test]
    fn the_programs_of_the_environment_come_first_on_path() {
        let folder = Folder::new("path");
        let interpreter = folder.environment("venv", "3.12.11");
        let programs = interpreter.parent().unwrap().to_path_buf();
        let env = environment(&folder.0, None);
        let others = std::env::join_paths([PathBuf::from("/usr/local/bin"), programs.clone()]).unwrap();
        let path = env.path_with_programs_first(Some(&others)).unwrap();
        let places: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(places, [programs, PathBuf::from("/usr/local/bin")], "first, and only once");
        // Without an environment the PATH is left as it is.
        let none = environment(&folder.0.join("nowhere"), None);
        assert_eq!(none.path_with_programs_first(Some(&others)), None);
    }

    #[test]
    fn versions_and_strings_are_read_the_way_their_tools_write_them() {
        assert_eq!(version_in("home = /usr/bin\nversion = 3.12.11\n").as_deref(), Some("3.12.11"));
        assert_eq!(version_in("home = /usr/bin\nversion_info = 3.13.1\nuv = 0.9.0\n").as_deref(), Some("3.13.1"));
        assert_eq!(version_in("version_info = 3.12.11.final.0\n").as_deref(), Some("3.12.11"));
        assert_eq!(version_in("home = /usr/bin\n"), None);
        assert_eq!(toml_string("\"C:\\\\envs\\\\py\" # a comment").as_deref(), Some("C:\\envs\\py"));
        assert_eq!(toml_string("'C:\\envs'").as_deref(), Some("C:\\envs"));
        assert_eq!(toml_string("\"not closed"), None);
        assert_eq!(toml_string("true"), None);
    }
}
