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
//! With `uv` the program is started as a module (`python -m uvicorn`), not by
//! its name. Tried on a real project: the program by its name is the one of
//! the project's own environment, and that one does not see the packages
//! that came along, so the instrumentation failed to load.

use std::path::Path;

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

/// The address as a container reaches it: this computer has another name in there.
pub fn in_container(address: &str) -> String {
    address.replacen("//127.0.0.1", "//host.docker.internal", 1).replacen("//localhost", "//host.docker.internal", 1)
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
        return whole(format!("uv run {with}{WRAPPER} {inner}"));
    }
    for runner in ["poetry run ", "pipenv run "] {
        if let Some(inner) = rest.strip_prefix(runner) {
            return if is_python(inner) { whole(format!("{runner}{WRAPPER} {inner}")) } else { unchanged(None) };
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
        return whole(format!("{bin}/{WRAPPER} {rest}"));
    }
    whole(format!("{WRAPPER} {rest}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wrapped(root: &Path, line: &str) -> String {
        command(root, line).command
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
    fn a_container_reaches_this_computer_by_another_name() {
        assert_eq!(in_container("http://127.0.0.1:50127/otlp/t1"), "http://host.docker.internal:50127/otlp/t1");
        let given = env("http://127.0.0.1:50127/otlp/t1");
        assert_eq!(given[0], ("OTEL_EXPORTER_OTLP_ENDPOINT".into(), "http://127.0.0.1:50127/otlp/t1".into()));
        assert!(given.iter().any(|(name, value)| name == "OTEL_TRACES_EXPORTER" && value == "otlp"));
    }
}
