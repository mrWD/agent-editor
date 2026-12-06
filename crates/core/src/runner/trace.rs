//! Starting a service so that it says where its time goes.
//!
//! OpenTelemetry's instrumentation is switched on from outside a program: a
//! few values in its environment say where the traces go, and, for Python, a
//! command put before its own loads the instrumentation as it starts. The
//! project's code is not touched.
//!
//! This is a switch of the Run tab, off unless the user turns it on: a service
//! started this way is started another way than the project says, and that
//! must never happen unasked. With the switch off, nothing here is used.
//!
//! - **Any service** gets the values: an SDK that is already in the project,
//!   in any language, reads them.
//! - **A Python service** also gets `opentelemetry-instrument` before its
//!   command. With `uv` the packages come along for this one run and the
//!   project's environment and its lock file stay as they are; otherwise
//!   they must be there already, and a note says what to install when they
//!   are not.
//!
//! A second switch, "Profile Python code", loads the editor's own sampler
//! into a Python service (see `api::profile`): a file named `sitecustomize`,
//! which Python imports by itself as it starts, in a folder put first on
//! `PYTHONPATH`. OpenTelemetry's command gets in the same way, and only one
//! `sitecustomize` is ever imported: the first on the path. So with both
//! switches on, that command is left out and the sampler starts the
//! instrumentation itself (see [`for_sampler`]).
//!
//! A service in a container gets the sampler the same way: the folder is
//! mounted into it, read-only, and put first on its path. It posts to the
//! editor by the name a container has for this computer.
//!
//! With `uv` the program is started as a module (`python -m uvicorn`), not by
//! its name. Tried on a real project: the program by its name is the one of
//! the project's own environment, and that one does not see the packages
//! that came along, so the instrumentation failed to load.

use anyhow::{Context, Result};
use std::path::{Path, PathBuf};

/// The sampler, as the file Python imports by itself.
const SAMPLER: &str = include_str!("../profile_sampler.py");

/// Where the folder of the sampler is mounted in a container.
pub const SAMPLER_IN_CONTAINER: &str = "/ae-python-sampler";

/// The folder the sampler lies in, made when it is first wanted. It is put first on `PYTHONPATH`.
pub fn sampler_folder(data_dir: &Path) -> Result<PathBuf> {
    let folder = data_dir.join("python-sampler");
    let file = folder.join("sitecustomize.py");
    // Written anew only when it is not what this version of the editor has.
    if std::fs::read_to_string(&file).ok().as_deref() != Some(SAMPLER) {
        std::fs::create_dir_all(&folder).with_context(|| format!("{} could not be made", folder.display()))?;
        std::fs::write(&file, SAMPLER).with_context(|| format!("{} could not be written", file.display()))?;
    }
    Ok(folder)
}

/// What a Python service is given to load the sampler and to know where to post: the folder
/// first on its path, with whatever path it had after it.
pub fn sampler_env(
    folder: &Path,
    post_to: &str,
    root: &Path,
    before: Option<&str>,
    with_traces: bool,
) -> Vec<(String, String)> {
    let path = match before.filter(|before| !before.is_empty()) {
        Some(before) => format!("{}{}{before}", folder.display(), if cfg!(windows) { ';' } else { ':' }),
        None => folder.display().to_string(),
    };
    let mut given = vec![
        ("PYTHONPATH".to_string(), path),
        ("AE_PROFILE_TO".to_string(), post_to.to_string()),
        ("AE_PROFILE_ROOT".to_string(), root.display().to_string()),
    ];
    if with_traces {
        given.push(("AE_PROFILE_OTEL".to_string(), "1".to_string()));
    }
    given
}

/// The programs a Python service is started with.
const PYTHON_PROGRAMS: [&str; 11] = [
    "uvicorn",
    "gunicorn",
    "hypercorn",
    "daphne",
    "granian",
    "flask",
    "fastapi",
    "celery",
    "python",
    "python3",
    "django-admin",
];
/// What loads the instrumentation as a Python program starts.
const WRAPPER: &str = "opentelemetry-instrument";
/// The programs among them that are also a module of the same name: `python -m uvicorn`.
const AS_MODULES: [&str; 8] = ["uvicorn", "gunicorn", "hypercorn", "daphne", "granian", "flask", "fastapi", "celery"];
/// The packages a run with `uv` brings along: the wrapper, the exporter, and the instrumentation
/// of what services are usually made of. One for a library the project does not use does nothing.
/// `greenlet` is what the instrumentation of SQLAlchemy asks for when it looks at its async side.
const PACKAGES: [&str; 18] = [
    "greenlet",
    "opentelemetry-distro",
    "opentelemetry-exporter-otlp-proto-http",
    "opentelemetry-instrumentation-fastapi",
    "opentelemetry-instrumentation-flask",
    "opentelemetry-instrumentation-django",
    "opentelemetry-instrumentation-sqlalchemy",
    "opentelemetry-instrumentation-psycopg2",
    "opentelemetry-instrumentation-psycopg",
    "opentelemetry-instrumentation-asyncpg",
    "opentelemetry-instrumentation-pymysql",
    "opentelemetry-instrumentation-sqlite3",
    "opentelemetry-instrumentation-httpx",
    "opentelemetry-instrumentation-requests",
    "opentelemetry-instrumentation-urllib3",
    "opentelemetry-instrumentation-aiohttp-client",
    "opentelemetry-instrumentation-redis",
    "opentelemetry-instrumentation-celery",
];

/// What a service is given to send its traces to `address`: the values every OpenTelemetry SDK reads.
pub fn env(address: &str) -> Vec<(String, String)> {
    [
        ("OTEL_EXPORTER_OTLP_ENDPOINT", address),
        ("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf"),
        ("OTEL_TRACES_EXPORTER", "otlp"),
        ("OTEL_METRICS_EXPORTER", "none"),
        ("OTEL_LOGS_EXPORTER", "none"),
        // A trace is sent half a second after the request, not five: the API view waits for it.
        ("OTEL_BSP_SCHEDULE_DELAY", "500"),
    ]
    .into_iter()
    .map(|(name, value)| (name.to_string(), value.to_string()))
    .collect()
}

/// The name a container has for this computer.
pub const HOST_IN_CONTAINER: &str = "host.docker.internal";

/// The address as a container reaches it: this computer has another name in there. Where the
/// editor opened a door for containers (see `Runner::door_for_containers`), that is where they
/// come in, and it has a port of its own.
pub fn in_container(address: &str, door: Option<u16>) -> String {
    let named = format!("//{HOST_IN_CONTAINER}");
    let address = address.replacen("//127.0.0.1", &named, 1).replacen("//localhost", &named, 1);
    let (Some(door), Some(at)) = (door, address.find(&named)) else { return address };
    let (before, rest) = address.split_at(at + named.len());
    // The port that was there, if one was, gives way to the door's.
    let after = rest.strip_prefix(':').map_or(rest, |rest| rest.trim_start_matches(|c: char| c.is_ascii_digit()));
    format!("{before}:{door}{after}")
}

/// The address of this computer on Docker's own network, out of what
/// `docker network inspect bridge` says of it: one line for each range, the gateway and then the
/// range. A Docker that was never told its gateway says only the range; the gateway is then the
/// first address in it.
pub fn bridge_gateway(said: &str) -> Option<std::net::Ipv4Addr> {
    use std::net::Ipv4Addr;
    said.lines().find_map(|line| {
        let words: Vec<&str> = line.split_whitespace().collect();
        let gateway = words.iter().find_map(|word| word.parse::<Ipv4Addr>().ok());
        gateway.or_else(|| {
            words.iter().find_map(|word| {
                let network: Ipv4Addr = word.split_once('/')?.0.parse().ok()?;
                Some(Ipv4Addr::from(u32::from(network).checked_add(1)?))
            })
        })
    })
}

/// Gives a service of a compose file the name a container has for this computer.
///
/// Docker Desktop gives every container that name by itself. A Docker that runs on this computer
/// itself, as on Linux, does not: the service is told that the name stands for "the computer the
/// container runs on", which Docker knows the address of. A service that names it already is
/// left as it is.
pub fn name_the_host(service: &mut serde_json::Map<String, serde_json::Value>) {
    use serde_json::{Value, json};
    let names_it = |line: &str| {
        line.strip_prefix(HOST_IN_CONTAINER).is_some_and(|rest| rest.starts_with(':') || rest.starts_with('='))
    };
    match service.entry("extra_hosts").or_insert_with(|| json!([])) {
        Value::Array(lines) => {
            if !lines.iter().filter_map(Value::as_str).any(names_it) {
                lines.push(json!(format!("{HOST_IN_CONTAINER}:host-gateway")));
            }
        }
        Value::Object(hosts) => {
            if !hosts.contains_key(HOST_IN_CONTAINER) {
                // Compose writes the addresses of a name as a list in its newer versions and as
                // one word in the older ones, and reads back what it wrote.
                let as_list = hosts.values().any(Value::is_array);
                hosts.insert(
                    HOST_IN_CONTAINER.into(),
                    if as_list { json!(["host-gateway"]) } else { json!("host-gateway") },
                );
            }
        }
        other => *other = json!([format!("{HOST_IN_CONTAINER}:host-gateway")]),
    }
}

/// The settings of a Django service, as the file its command starts from names them:
/// `shop.settings` out of `os.environ.setdefault("DJANGO_SETTINGS_MODULE", "shop.settings")`.
///
/// Django learns which settings are its own when `manage.py`, or the project's `wsgi.py`, runs.
/// The instrumentation is loaded before either, finds no settings named, and gives Django empty
/// ones: the project's own are then never read, and the service stops at once with a complaint
/// about a setting it does have. Named in the environment beforehand, they are found in time.
pub fn django_settings(root: &Path, command: &str) -> Option<String> {
    // "cd folder && program": the folder the program starts in, and the program.
    let (lead, rest) = command.rsplit_once("&& ").unwrap_or(("", command));
    let folder = match lead.trim().strip_prefix("cd ") {
        Some(folder) => root.join(folder.trim().trim_end_matches("&&").trim().trim_matches(['\'', '"'])),
        None => root.to_path_buf(),
    };
    let file = rest.split_whitespace().find_map(|word| {
        let word = word.trim_matches(['\'', '"']);
        if word.rsplit('/').next() == Some("manage.py") {
            return Some(folder.join(word));
        }
        // `gunicorn shop.wsgi`, `uvicorn shop.asgi:application`: the module is a file of the project.
        let module = word.split(':').next().unwrap_or_default();
        let named = module.ends_with(".wsgi") || module.ends_with(".asgi");
        let plain = module.chars().all(|sign| sign.is_alphanumeric() || sign == '_' || sign == '.');
        (named && plain).then(|| folder.join(format!("{}.py", module.replace('.', "/"))))
    })?;
    let text = std::fs::read_to_string(file).ok()?;
    let after = text.split("DJANGO_SETTINGS_MODULE").nth(1)?;
    // What closes the quotes of the name, what stands between the two, and the module in quotes
    // of its own: `", "shop.settings"` after `setdefault(`, `"] = "shop.settings"` after `environ[`.
    let mut quoted = after.split(['\'', '"']);
    let (_, between, named) = (quoted.next()?, quoted.next()?, quoted.next()?.trim());
    if !matches!(between.trim(), "," | "] =" | "]=") {
        return None;
    }
    let sound = !named.is_empty() && named.chars().all(|sign| sign.is_alphanumeric() || sign == '_' || sign == '.');
    sound.then(|| named.to_string())
}

/// A command as it is started when traces are wanted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Wrapped {
    pub command: String,
    /// Why the command is started as it was, though it is a Python service. `None` when all is well.
    pub note: Option<String>,
}

fn is_python(rest: &str) -> bool {
    let program = rest.split_whitespace().next().unwrap_or_default();
    let name = program.rsplit('/').next().unwrap_or_default();
    PYTHON_PROGRAMS.contains(&name)
}

/// Puts the instrumentation before the command of a Python service. Any other command is left as it is.
pub fn command(root: &Path, command: &str) -> Wrapped {
    wrapped(root, command, true)
}

/// The command of a Python service that the sampler is loaded into as well: the sampler starts
/// the instrumentation itself, so nothing is put before the command. With `uv` the packages
/// still come along, and the program is still started as a module to see them.
pub fn for_sampler(root: &Path, command: &str) -> Wrapped {
    wrapped(root, command, false)
}

fn wrapped(root: &Path, command: &str, with_wrapper: bool) -> Wrapped {
    // What stands before the program: OpenTelemetry's command and a space, or nothing.
    let before = if with_wrapper { format!("{WRAPPER} ") } else { String::new() };
    let unchanged = |note: Option<String>| Wrapped { command: command.to_string(), note };
    // "cd folder && program": the program is what comes last.
    let (lead, rest) = match command.rsplit_once("&& ") {
        Some((lead, rest)) => (format!("{lead}&& "), rest),
        None => (String::new(), command),
    };
    if rest.contains(WRAPPER) {
        return unchanged(None);
    }
    let whole = |wrapped: String| Wrapped { command: format!("{lead}{wrapped}"), note: None };
    if let Some(inner) = rest.strip_prefix("uv run ") {
        if !is_python(inner) {
            return unchanged(None);
        }
        let with: String = PACKAGES.iter().map(|package| format!("--with {package} ")).collect();
        // By its name the program would be the one of the project's environment, which does not
        // see what came along: as a module it runs in the environment that has both.
        let program = inner.split_whitespace().next().unwrap_or_default();
        let inner = match AS_MODULES.contains(&program) {
            true => format!("python -m {inner}"),
            false => inner.to_string(),
        };
        return whole(format!("uv run {with}{before}{inner}"));
    }
    for runner in ["poetry run ", "pipenv run "] {
        if let Some(inner) = rest.strip_prefix(runner) {
            return if is_python(inner) { whole(format!("{runner}{before}{inner}")) } else { unchanged(None) };
        }
    }
    if !is_python(rest) {
        return unchanged(None);
    }
    // A program of an environment in the project: the wrapper must be in the same one.
    let program = rest.split_whitespace().next().unwrap_or_default();
    if let Some((bin, _)) = program.rsplit_once('/') {
        if !root.join(bin).join(WRAPPER).is_file() {
            return unchanged(Some(format!(
                "{WRAPPER} is not in {bin}, so `{program}` was started without it. Add opentelemetry-distro and opentelemetry-exporter-otlp-proto-http to the environment and run `opentelemetry-bootstrap -a install` in it once."
            )));
        }
        return match with_wrapper {
            true => whole(format!("{bin}/{WRAPPER} {rest}")),
            false => unchanged(None),
        };
    }
    whole(format!("{before}{rest}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wrapped(root: &Path, line: &str) -> String {
        command(root, line).command
    }

    #[test]
    fn the_address_of_this_computer_on_docker_s_network_is_read_from_what_docker_says() {
        let at = |said: &str| bridge_gateway(said).map(|found| found.to_string());
        assert_eq!(at("172.17.0.1 172.17.0.0/16\n").as_deref(), Some("172.17.0.1"));
        // A Docker that was never told its gateway says the range alone.
        assert_eq!(at(" 172.17.0.0/16\n").as_deref(), Some("172.17.0.1"));
        assert_eq!(at("<no value> 10.200.0.0/24\n").as_deref(), Some("10.200.0.1"));
        // An address of the newer kind is passed over for the older one after it.
        assert_eq!(at("fd00::1 fd00::/80\n192.168.5.1 192.168.5.0/24\n").as_deref(), Some("192.168.5.1"));
        assert_eq!(at(""), None);
        assert_eq!(at("no such network"), None);
    }

    #[test]
    fn a_service_is_given_the_name_of_this_computer_unless_it_has_it() {
        use serde_json::json;
        let named = |service: serde_json::Value| {
            let mut service = service.as_object().unwrap().clone();
            name_the_host(&mut service);
            service["extra_hosts"].clone()
        };
        assert_eq!(named(json!({})), json!(["host.docker.internal:host-gateway"]));
        assert_eq!(
            named(json!({ "extra_hosts": ["db.test:10.0.0.4"] })),
            json!(["db.test:10.0.0.4", "host.docker.internal:host-gateway"])
        );
        // As Compose writes them back, in its older and its newer way.
        assert_eq!(
            named(json!({ "extra_hosts": { "db.test": "10.0.0.4" } })),
            json!({ "db.test": "10.0.0.4", "host.docker.internal": "host-gateway" })
        );
        assert_eq!(
            named(json!({ "extra_hosts": { "db.test": ["10.0.0.4"] } })),
            json!({ "db.test": ["10.0.0.4"], "host.docker.internal": ["host-gateway"] })
        );
        // The project's own word for it stays.
        assert_eq!(
            named(json!({ "extra_hosts": ["host.docker.internal:172.17.0.1"] })),
            json!(["host.docker.internal:172.17.0.1"])
        );
        assert_eq!(
            named(json!({ "extra_hosts": { "host.docker.internal": "172.17.0.1" } })),
            json!({ "host.docker.internal": "172.17.0.1" })
        );
    }

    #[test]
    fn a_python_service_gets_the_instrumentation_before_its_command() {
        let root = Path::new("/nowhere");
        assert_eq!(
            wrapped(root, "uvicorn main:app --reload --port ${PORT:-8000}"),
            "opentelemetry-instrument uvicorn main:app --reload --port ${PORT:-8000}"
        );
        assert_eq!(
            wrapped(root, "poetry run gunicorn shop.wsgi"),
            "poetry run opentelemetry-instrument gunicorn shop.wsgi"
        );
        assert_eq!(
            wrapped(root, "python manage.py runserver 8000"),
            "opentelemetry-instrument python manage.py runserver 8000"
        );
        // The folder a worker is started from stays in front.
        assert_eq!(
            wrapped(root, "cd 'back end' && celery -A shop worker"),
            "cd 'back end' && opentelemetry-instrument celery -A shop worker"
        );
    }

    #[test]
    fn with_uv_the_packages_come_along_for_this_one_run() {
        let line = wrapped(Path::new("/nowhere"), "uv run uvicorn main:app");
        assert!(
            line.starts_with(
                "uv run --with greenlet --with opentelemetry-distro --with opentelemetry-exporter-otlp-proto-http "
            ),
            "{line}"
        );
        assert!(line.contains("--with opentelemetry-instrumentation-sqlalchemy "));
        // As a module: by its name the program would not see the packages that came along.
        assert!(line.ends_with(" opentelemetry-instrument python -m uvicorn main:app"), "{line}");
        let django = wrapped(Path::new("/nowhere"), "uv run python manage.py runserver");
        assert!(django.ends_with(" opentelemetry-instrument python manage.py runserver"), "{django}");
    }

    #[test]
    fn what_is_not_a_python_service_is_started_as_it_was() {
        let root = Path::new("/nowhere");
        for line in ["npm run dev", "bin/rails server -p 3000", "go run .", "uv run ruff check", "poetry run pytest"] {
            assert_eq!(command(root, line), Wrapped { command: line.to_string(), note: None });
        }
        // One that has the instrumentation in its own command is not given it twice.
        let own = "opentelemetry-instrument uvicorn main:app";
        assert_eq!(wrapped(root, own), own);
    }

    #[test]
    fn a_program_of_the_projects_own_environment_needs_the_wrapper_there() {
        let root = std::env::temp_dir().join(format!("ae-trace-{}", std::process::id()));
        std::fs::create_dir_all(root.join(".venv/bin")).unwrap();
        let missing = command(&root, ".venv/bin/uvicorn main:app");
        assert_eq!(missing.command, ".venv/bin/uvicorn main:app", "started as it was");
        assert!(missing.note.unwrap().starts_with("opentelemetry-instrument is not in .venv/bin"));

        std::fs::write(root.join(".venv/bin/opentelemetry-instrument"), "").unwrap();
        assert_eq!(
            command(&root, ".venv/bin/uvicorn main:app"),
            Wrapped { command: ".venv/bin/opentelemetry-instrument .venv/bin/uvicorn main:app".into(), note: None }
        );
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn with_the_sampler_nothing_stands_before_the_program_and_the_sampler_is_first_on_the_path() {
        let root = Path::new("/nowhere");
        // The sampler starts the instrumentation itself: OpenTelemetry's command is left out.
        assert_eq!(for_sampler(root, "uvicorn main:app").command, "uvicorn main:app");
        assert_eq!(for_sampler(root, "poetry run gunicorn shop.wsgi").command, "poetry run gunicorn shop.wsgi");
        // A program of the project's own environment starts as it was; without the packages there
        // it sends no traces, and that is still said.
        let own = for_sampler(root, ".venv/bin/uvicorn main:app");
        assert_eq!(own.command, ".venv/bin/uvicorn main:app");
        assert!(own.note.unwrap().starts_with("opentelemetry-instrument is not in .venv/bin"));
        // With `uv` the packages still come along, and the program is still a module to see them.
        let line = for_sampler(root, "uv run uvicorn main:app").command;
        assert!(line.starts_with("uv run --with greenlet --with opentelemetry-distro "), "{line}");
        assert!(line.ends_with("--with opentelemetry-instrumentation-celery python -m uvicorn main:app"), "{line}");

        let data = std::env::temp_dir().join(format!("ae-sampler-{}", std::process::id()));
        let folder = sampler_folder(&data).unwrap();
        let written = std::fs::read_to_string(folder.join("sitecustomize.py")).unwrap();
        assert!(written.contains("AE_PROFILE_TO") && written.contains("sys._current_frames()"));
        assert_eq!(sampler_folder(&data).unwrap(), folder, "asked for again, it is where it was");
        let given = sampler_env(&folder, "http://127.0.0.1:50127/profile/t1", root, Some("/opt/lib"), true);
        // The folders of a path are parted the way this system parts them.
        let parted = if cfg!(windows) { ';' } else { ':' };
        assert_eq!(given[0], ("PYTHONPATH".into(), format!("{}{parted}/opt/lib", folder.display())));
        assert_eq!(given[1], ("AE_PROFILE_TO".into(), "http://127.0.0.1:50127/profile/t1".into()));
        assert_eq!(given[2], ("AE_PROFILE_ROOT".into(), "/nowhere".into()));
        assert_eq!(given[3], ("AE_PROFILE_OTEL".into(), "1".into()));
        // Without traces the sampler starts nothing but itself, and a path that was empty stays one folder.
        let alone = sampler_env(&folder, "http://x/profile/t1", root, None, false);
        assert_eq!((alone.len(), alone[0].1.as_str()), (3, folder.to_str().unwrap()));
        std::fs::remove_dir_all(&data).unwrap();
    }

    #[test]
    fn the_settings_of_a_django_service_are_read_from_the_file_its_command_starts_from() {
        let root = std::env::temp_dir().join(format!("ae-django-{}", std::process::id()));
        std::fs::create_dir_all(root.join("back end/shop")).unwrap();
        let manage =
            "import os\n\ndef main():\n    os.environ.setdefault(\"DJANGO_SETTINGS_MODULE\", \"shop.settings\")\n";
        std::fs::write(root.join("manage.py"), manage).unwrap();
        std::fs::write(root.join("back end/manage.py"), manage.replace("shop.settings", "shop.settings.dev")).unwrap();
        std::fs::write(root.join("back end/shop/wsgi.py"), "os.environ['DJANGO_SETTINGS_MODULE'] = 'shop.live'\n")
            .unwrap();

        let found = |command: &str| django_settings(&root, command);
        assert_eq!(found("uv run python manage.py runserver ${PORT:-8000}").as_deref(), Some("shop.settings"));
        // In the folder the command goes to first, and by the module a server is given.
        assert_eq!(found("cd 'back end' && python manage.py runserver").as_deref(), Some("shop.settings.dev"));
        assert_eq!(found("cd 'back end' && gunicorn shop.wsgi -w 4").as_deref(), Some("shop.live"));
        assert_eq!(found("cd 'back end' && gunicorn shop.wsgi:application").as_deref(), Some("shop.live"));
        // What is not Django's, or names its settings in no way that is read here, gives nothing.
        assert_eq!(found("uvicorn main:app"), None);
        assert_eq!(found("gunicorn other.wsgi"), None);
        std::fs::write(root.join("manage.py"), "os.environ.setdefault(\"DJANGO_SETTINGS_MODULE\", settings_of())\n")
            .unwrap();
        assert_eq!(found("python manage.py runserver"), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn a_container_reaches_this_computer_by_another_name() {
        assert_eq!(in_container("http://127.0.0.1:50127/otlp/t1", None), "http://host.docker.internal:50127/otlp/t1");
        // Through a door of the editor's, the port is the door's.
        assert_eq!(
            in_container("http://127.0.0.1:50127/otlp/t1", Some(40001)),
            "http://host.docker.internal:40001/otlp/t1"
        );
        assert_eq!(
            in_container("http://localhost/profile/t1", Some(40001)),
            "http://host.docker.internal:40001/profile/t1"
        );
        // An address that is not of this computer is left as it is, door or no door.
        assert_eq!(in_container("http://10.0.0.7:50127/otlp/t1", Some(40001)), "http://10.0.0.7:50127/otlp/t1");
        let given = env("http://127.0.0.1:50127/otlp/t1");
        assert_eq!(given[0], ("OTEL_EXPORTER_OTLP_ENDPOINT".into(), "http://127.0.0.1:50127/otlp/t1".into()));
        assert!(given.iter().any(|(name, value)| name == "OTEL_TRACES_EXPORTER" && value == "otlp"));
    }

    /// The marks of a query a service sends to its driver itself, as the sampler puts them on:
    /// run in a real Python, with stand-ins for the two instrumentations it reaches into. They
    /// call what they are handed inside a span, as the real ones do. What the real ones do with
    /// real drivers is checked by hand (see docs/TEST-CASES.md).
    #[test]
    fn a_query_sent_straight_to_a_driver_is_marked_with_its_rows_and_its_values() {
        let python = ["python3", "python"].into_iter().find(|name| {
            std::process::Command::new(name).arg("--version").output().is_ok_and(|out| out.status.success())
        });
        // A machine without Python has no Python service to mark.
        let Some(python) = python else { return };
        let root = std::env::temp_dir().join(format!("ae-marks-{}", std::process::id()));
        let package = root.join("opentelemetry/instrumentation");
        std::fs::create_dir_all(&package).unwrap();
        std::fs::write(root.join("sampler.py"), SAMPLER).unwrap();
        std::fs::write(root.join("opentelemetry/__init__.py"), "").unwrap();
        std::fs::write(package.join("__init__.py"), "").unwrap();
        std::fs::write(
            root.join("opentelemetry/trace.py"),
            r#"
class SpanKind:
    CLIENT = "client"
    SERVER = "server"

class Span:
    def __init__(self, kind, attributes):
        self.kind, self.attributes = kind, dict(attributes)
    def is_recording(self):
        return True
    def set_attribute(self, name, value):
        self.attributes[name] = value

current = Span(SpanKind.SERVER, {})
made = []

def get_current_span():
    return current

class around:
    def __init__(self, text):
        self.span = Span(SpanKind.CLIENT, {"db.system": "postgresql", "db.statement": text})
    def __enter__(self):
        global current
        self.before, current = current, self.span
        made.append(self.span)
    def __exit__(self, *more):
        global current
        current = self.before
"#,
        )
        .unwrap();
        std::fs::write(
            package.join("dbapi.py"),
            r#"
from opentelemetry import trace

class CursorTracer:
    def traced_execution(self, cursor, query_method, *args, **kwargs):
        assert query_method.__name__ in ("execute", "executemany"), query_method.__name__
        with trace.around(args[0]):
            return query_method(*args, **kwargs)

    async def traced_execution_async(self, cursor, query_method, *args, **kwargs):
        with trace.around(args[0]):
            return await query_method(*args, **kwargs)
"#,
        )
        .unwrap();
        std::fs::write(
            package.join("asyncpg.py"),
            r#"
from opentelemetry import trace

class AsyncPGInstrumentor:
    async def _do_execute(self, func, instance, args, kwargs):
        with trace.around(args[0]):
            return await func(*args, **kwargs)

    async def _do_prepared_execute(self, func, instance, args, kwargs):
        with trace.around(instance.query):
            return await func(*args, **kwargs)
"#,
        )
        .unwrap();
        std::fs::write(
            root.join("try.py"),
            r#"
import asyncio, json, runpy, sys
sampler = runpy.run_path(sys.argv[1])
sampler["_ae_mark_drivers"]()
sampler["_ae_mark_drivers"]()  # a second time changes nothing
from opentelemetry import trace
from opentelemetry.instrumentation.dbapi import CursorTracer
from opentelemetry.instrumentation.asyncpg import AsyncPGInstrumentor

class Cursor:
    description, rowcount = None, -1
    def execute(self, query, vars=None):
        gives = query.startswith("select")
        self.description, self.rowcount = (("sku",),) if gives else None, 3 if gives else 1
    def executemany(self, query, rows):
        self.description, self.rowcount = None, len(rows)
    async def execute_awaited(self, query, params=None):
        self.execute(query, params)

class Statement:
    query = "select sku from t where id > $1"
    async def fetch(self, *args):
        return [1, 2, 3, 4, 5]

class Connection:
    async def fetch(self, query, *args):
        return [1, 2]
    async def fetchrow(self, query, *args):
        return None
    async def execute(self, query, *args):
        return "UPDATE 1"

tracer, cursor = CursorTracer(), Cursor()
tracer.traced_execution(cursor, cursor.execute, "select sku from t where id = %s", (1,))
tracer.traced_execution(cursor, cursor.execute, "select sku from t where id = %s", (1,))
tracer.traced_execution(cursor, cursor.execute, "select sku from t where id = %s", vars=(2,))
tracer.traced_execution(cursor, cursor.execute, "update t set sku = %s", ("tea",))
tracer.traced_execution(cursor, cursor.executemany, "insert into t values (%s)", [(1,), (2,)])
asyncio.run(tracer.traced_execution_async(cursor, cursor.execute_awaited, "select 1"))

async def with_asyncpg():
    wraps, connection, statement = AsyncPGInstrumentor(), Connection(), Statement()
    await wraps._do_execute(connection.fetch, connection, ("select sku from t where id = $1", 1), {})
    await wraps._do_execute(connection.fetchrow, connection, ("select sku from t where id = $1", 9), {})
    await wraps._do_execute(connection.execute, connection, ("update t set sku = $1", "tea"), {})
    await wraps._do_prepared_execute(statement.fetch, statement, (2,), {})
asyncio.run(with_asyncpg())

said = [[span.attributes.get("db.response.returned_rows"), span.attributes.get("ae.db.values")] for span in trace.made]
print(json.dumps({"queries": said, "around": trace.current.attributes}))
"#,
        )
        .unwrap();
        let out = std::process::Command::new(python)
            .arg(root.join("try.py"))
            .arg(root.join("sampler.py"))
            .env("PYTHONPATH", &root)
            .env_remove("AE_PROFILE_TO")
            .env_remove("AE_PROFILE_OTEL")
            .output()
            .unwrap();
        let _ = std::fs::remove_dir_all(&root);
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let said: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        let queries = said["queries"].as_array().unwrap();
        let (rows, marks): (Vec<_>, Vec<_>) =
            queries.iter().map(|one| (one[0].as_u64(), one[1].as_str().unwrap_or_default())).unzip();
        // A statement that gives rows back says how many; one that gives none, and a batch, say nothing.
        assert_eq!(rows, [Some(3), Some(3), Some(3), None, None, Some(3), Some(2), Some(0), None, Some(5)], "{said}");
        // Every query carries a mark; the same values make the same mark, however they were handed over.
        assert!(marks.iter().all(|mark| mark.len() == 16), "{said}");
        assert_eq!(marks[0], marks[1]);
        assert_ne!(marks[0], marks[2]);
        assert_eq!(marks[0], marks[6], "the value 1, to a driver of either kind");
        // The span around the queries, of the request itself, is left as it was.
        assert_eq!(said["around"], serde_json::json!({}));
    }
}
