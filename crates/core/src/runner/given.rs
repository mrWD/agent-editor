//! What a service is given to work with: how many processes answer its
//! requests, and how much of the processor and of memory it may use.
//!
//! A screen asks for many things at once. Whether a service answers them at
//! once is decided before the first request: by how many workers it was
//! started with, and by how much of the computer it was allowed. A request
//! that is quick alone and slow among thirty others is most often explained
//! by these two numbers, and neither is in a trace or in a log.
//!
//! Everything here is read, nothing is asked of a running program:
//!
//! - **Workers** from the command a service is started with and from its
//!   environment. Only the servers whose ways are known are read: what they
//!   take as the number, and what they do when they are told nothing. A
//!   command of another program says nothing, and nothing is said of it.
//! - **Limits** from the compose file as Docker resolved it. A container
//!   without a limit of its own shares what Docker as a whole has, which
//!   Docker is asked for elsewhere (see `resources`).

use serde::Serialize;
use serde_json::Value;

/// What one service is given.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Given {
    /// How many processes answer requests. `None` when the command does not show it.
    pub workers: Option<u32>,
    /// Where that number is from, in a few words.
    pub workers_from: Option<String>,
    /// The most of the processor it may use, in processors. `None` without a limit of its own.
    pub cpus: Option<f64>,
    /// The most memory it may use, in bytes. `None` without a limit of its own.
    pub memory: Option<u64>,
}

impl Given {
    fn says_something(&self) -> bool {
        self.workers.is_some() || self.cpus.is_some() || self.memory.is_some()
    }
}

/// The words of a command, as a shell would part them. Enough for reading options: quotes hold
/// a word together, and nothing is expanded.
fn words(command: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut word = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for sign in command.chars() {
        match (quote, sign) {
            (Some(open), _) if sign == open => quote = None,
            (Some(_), _) => word.push(sign),
            (None, '\'' | '"') => {
                quote = Some(sign);
                started = true;
            }
            (None, _) if sign.is_whitespace() => {
                if started || !word.is_empty() {
                    found.push(std::mem::take(&mut word));
                    started = false;
                }
            }
            (None, _) => word.push(sign),
        }
    }
    if started || !word.is_empty() {
        found.push(word);
    }
    found
}

/// A number that is written out, or named by a value of the environment: `4`, `$WEB_CONCURRENCY`,
/// `${WEB_CONCURRENCY:-2}`.
fn number(text: &str, env: &dyn Fn(&str) -> Option<String>) -> Option<u32> {
    let text = text.trim();
    if let Some(inner) = text.strip_prefix("${").and_then(|rest| rest.strip_suffix('}')) {
        let (name, otherwise) = match inner.split_once(":-").or_else(|| inner.split_once('-')) {
            Some((name, otherwise)) => (name, Some(otherwise)),
            None => (inner, None),
        };
        let said = env(name).filter(|value| !value.trim().is_empty());
        return said.as_deref().or(otherwise)?.trim().parse().ok();
    }
    if let Some(name) = text.strip_prefix('$') {
        return env(name)?.trim().parse().ok();
    }
    text.parse().ok()
}

/// The value of an option among the words after a program: `--workers 4`, `--workers=4`, `-w 4`, `-w4`.
fn option(rest: &[String], long: &str, short: Option<&str>, env: &dyn Fn(&str) -> Option<String>) -> Option<u32> {
    for (at, word) in rest.iter().enumerate() {
        if word == long || short.is_some_and(|short| word == short) {
            return number(rest.get(at + 1)?, env);
        }
        if let Some(value) = word.strip_prefix(long).and_then(|rest| rest.strip_prefix('=')) {
            return number(value, env);
        }
        if let Some(value) = short.and_then(|short| word.strip_prefix(short)).filter(|value| !value.is_empty()) {
            // `-w4`, and not another option that only begins the same.
            if value.chars().all(|sign| sign.is_ascii_digit()) {
                return number(value, env);
            }
        }
    }
    None
}

/// How many processes answer for a command, and where the number is from. `None` for a command
/// of a program whose ways are not known here.
fn workers(command: &str, env: &dyn Fn(&str) -> Option<String>) -> Option<(u32, String)> {
    // "cd folder && program": the program is what comes last.
    let last = command.rsplit("&&").next().unwrap_or(command);
    let words = words(last);
    let name = |word: &String| word.rsplit('/').next().unwrap_or_default().to_string();
    let has = |flag: &str| words.iter().any(|word| word == flag);
    let from_env = |variable: &str| {
        let said = env(variable)?;
        Some((said.trim().parse::<u32>().ok()?, format!("`{variable}`")))
    };
    let told = |count: u32, by: &str| (count, format!("`{by}`"));

    // Django's own server and Flask's are found by what follows the program, not by its name.
    if words.iter().any(|word| name(word) == "manage.py") && has("runserver") {
        return Some((1, "Django's `runserver` is one process".into()));
    }
    let at = words.iter().position(|word| {
        matches!(
            name(word).as_str(),
            "uvicorn" | "gunicorn" | "hypercorn" | "granian" | "daphne" | "fastapi" | "flask" | "celery"
        )
    })?;
    let rest = &words[at + 1..];
    let found = match name(&words[at]).as_str() {
        "uvicorn" => {
            if has("--reload") {
                // With `--reload` uvicorn does not start workers at all, whatever else it is told.
                (1, "`--reload` runs one process".to_string())
            } else if let Some(count) = option(rest, "--workers", None, env) {
                told(count, "--workers")
            } else {
                from_env("WEB_CONCURRENCY").unwrap_or((1, "uvicorn runs one unless told".into()))
            }
        }
        "fastapi" => match rest.first().map(String::as_str) {
            Some("dev") => (1, "`fastapi dev` runs one process".to_string()),
            Some("run") => match option(rest, "--workers", None, env) {
                Some(count) => told(count, "--workers"),
                None => (1, "`fastapi run` runs one unless told".to_string()),
            },
            _ => return None,
        },
        "gunicorn" => match option(rest, "--workers", Some("-w"), env) {
            Some(count) => told(count, "--workers"),
            None => from_env("WEB_CONCURRENCY").unwrap_or((1, "gunicorn runs one unless told".into())),
        },
        "hypercorn" => match option(rest, "--workers", Some("-w"), env) {
            Some(count) => told(count, "--workers"),
            None => (1, "hypercorn runs one unless told".to_string()),
        },
        "granian" => match option(rest, "--workers", None, env) {
            Some(count) => told(count, "--workers"),
            None => from_env("GRANIAN_WORKERS").unwrap_or((1, "granian runs one unless told".into())),
        },
        "daphne" => (1, "daphne is one process".to_string()),
        "flask" if has("run") => (1, "`flask run` is one process".to_string()),
        // Left to itself a worker of Celery starts as many as the computer has processors, and
        // which computer that is cannot be read from a command.
        "celery" if has("worker") => told(option(rest, "--concurrency", Some("-c"), env)?, "--concurrency"),
        _ => return None,
    };
    (found.0 > 0).then_some(found)
}

/// What a command that runs on this computer is given: its workers. Nothing limits it but the
/// computer itself. `None` when the command does not show how many answer.
pub fn of_command(command: &str, env: &[(String, String)]) -> Option<Given> {
    let lookup = |name: &str| env.iter().find(|(known, _)| known == name).map(|(_, value)| value.clone());
    let (count, from) = workers(command, &lookup)?;
    Some(Given { workers: Some(count), workers_from: Some(from), ..Given::default() })
}

/// A size as a compose file writes it: bytes as Docker prints them when it resolves a file, or a
/// number with a unit, `512m`, `1g`, `1.5gb`, in multiples of 1024.
fn size(value: &Value) -> Option<u64> {
    let text = match value {
        Value::Number(number) => return number.as_u64().filter(|bytes| *bytes > 0),
        Value::String(text) => text.trim().to_lowercase(),
        _ => return None,
    };
    let split = text.find(|sign: char| !(sign.is_ascii_digit() || sign == '.')).unwrap_or(text.len());
    let (amount, unit) = text.split_at(split);
    let amount: f64 = amount.parse().ok()?;
    let times = match unit.trim() {
        "" | "b" => 1.0,
        "k" | "kb" | "kib" => 1024.0,
        "m" | "mb" | "mib" => 1024.0 * 1024.0,
        "g" | "gb" | "gib" => 1024.0 * 1024.0 * 1024.0,
        _ => return None,
    };
    let bytes = (amount * times).round() as u64;
    (bytes > 0).then_some(bytes)
}

/// A count of processors: `2`, `0.5`, `"0.50"`.
fn processors(value: &Value) -> Option<f64> {
    let count = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => text.trim().parse().ok()?,
        _ => return None,
    };
    (count > 0.0).then_some(count)
}

/// What a service of a resolved compose file is given: the workers its command names, and the
/// limits the file puts on its container. `None` when the file says neither.
pub fn of_service(service: &Value) -> Option<Given> {
    // The environment of a service, written as names with values or as lines.
    let lookup = |name: &str| match service.get("environment") {
        Some(Value::Object(values)) => values.get(name).and_then(|value| match value {
            Value::String(text) => Some(text.clone()),
            Value::Number(number) => Some(number.to_string()),
            _ => None,
        }),
        Some(Value::Array(lines)) => lines
            .iter()
            .filter_map(Value::as_str)
            .find_map(|line| line.strip_prefix(name)?.strip_prefix('='))
            .map(str::to_string),
        _ => None,
    };
    // What the container runs: the words the file gives in place of the image's own.
    let line = |field: &str| match service.get(field) {
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(parts)) => {
            let parts: Vec<String> = parts.iter().filter_map(Value::as_str).map(super::quote).collect();
            parts.join(" ")
        }
        _ => String::new(),
    };
    let command = format!("{} {}", line("entrypoint"), line("command"));
    let mut given = Given::default();
    if let Some((count, from)) = workers(command.trim(), &lookup) {
        given.workers = Some(count);
        given.workers_from = Some(from);
    }
    let limits = service.pointer("/deploy/resources/limits");
    given.cpus = limits.and_then(|limits| limits.get("cpus")).or_else(|| service.get("cpus")).and_then(processors);
    given.memory = limits.and_then(|limits| limits.get("memory")).or_else(|| service.get("mem_limit")).and_then(size);
    given.says_something().then_some(given)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn count(command: &str, env: &[(&str, &str)]) -> Option<(u32, String)> {
        let env: Vec<(String, String)> =
            env.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect();
        let given = of_command(command, &env)?;
        Some((given.workers?, given.workers_from?))
    }

    #[test]
    fn the_workers_of_a_server_are_read_from_its_command() {
        assert_eq!(count("gunicorn shop.wsgi -w 4", &[]), Some((4, "`--workers`".into())));
        assert_eq!(count("gunicorn -w4 shop.wsgi", &[]), Some((4, "`--workers`".into())));
        assert_eq!(count("uv run uvicorn main:app --workers=3 --port 8000", &[]), Some((3, "`--workers`".into())));
        assert_eq!(count(".venv/bin/hypercorn main:app --workers 2", &[]), Some((2, "`--workers`".into())));
        assert_eq!(count("cd 'back end' && celery -A shop worker -c 8", &[]), Some((8, "`--concurrency`".into())));
        // A worker of Celery that is told nothing takes the processors of wherever it runs: not read.
        assert_eq!(count("celery -A shop worker --loglevel=info", &[]), None);
        // `--worker-class` begins as `--workers` does and is not it.
        assert_eq!(
            count("gunicorn shop.wsgi --worker-class gevent", &[]),
            Some((1, "gunicorn runs one unless told".into()))
        );
    }

    #[test]
    fn a_server_that_is_told_nothing_runs_what_it_runs_by_itself() {
        assert_eq!(
            count("uvicorn main:app --port ${PORT:-8000}", &[]),
            Some((1, "uvicorn runs one unless told".into()))
        );
        assert_eq!(
            count("python manage.py runserver 8000", &[]),
            Some((1, "Django's `runserver` is one process".into()))
        );
        assert_eq!(count("fastapi dev main.py", &[]), Some((1, "`fastapi dev` runs one process".into())));
        assert_eq!(count("flask --app shop run --debug", &[]), Some((1, "`flask run` is one process".into())));
        // With `--reload` the workers it is told of are not started.
        assert_eq!(
            count("uvicorn main:app --reload --workers 4", &[("WEB_CONCURRENCY", "8")]),
            Some((1, "`--reload` runs one process".into()))
        );
    }

    #[test]
    fn the_environment_says_how_many_when_the_command_does_not_or_names_it() {
        assert_eq!(count("uvicorn main:app", &[("WEB_CONCURRENCY", "6")]), Some((6, "`WEB_CONCURRENCY`".into())));
        assert_eq!(count("gunicorn shop.wsgi", &[("WEB_CONCURRENCY", "3")]), Some((3, "`WEB_CONCURRENCY`".into())));
        // The command says: the environment is not asked.
        assert_eq!(
            count("gunicorn shop.wsgi --workers 2", &[("WEB_CONCURRENCY", "3")]),
            Some((2, "`--workers`".into()))
        );
        // The command names a value of the environment, with what to take without it.
        assert_eq!(count("gunicorn shop.wsgi -w ${WORKERS:-5}", &[]), Some((5, "`--workers`".into())));
        assert_eq!(count("gunicorn shop.wsgi -w ${WORKERS:-5}", &[("WORKERS", "9")]), Some((9, "`--workers`".into())));
        assert_eq!(count("gunicorn shop.wsgi -w $WORKERS", &[("WORKERS", "7")]), Some((7, "`--workers`".into())));
    }

    #[test]
    fn a_program_whose_ways_are_not_known_says_nothing() {
        for command in ["npm run dev", "bin/rails server -p 3000", "go run .", "node server.js --workers 4", ""] {
            assert_eq!(of_command(command, &[]), None, "{command}");
        }
    }

    #[test]
    fn the_limits_of_a_container_are_read_as_docker_resolves_them() {
        let service = json!({
            "image": "shop-api",
            "command": ["gunicorn", "shop.wsgi", "--workers", "4"],
            "deploy": { "resources": { "limits": { "cpus": "0.50", "memory": "536870912" } } }
        });
        assert_eq!(
            of_service(&service),
            Some(Given {
                workers: Some(4),
                workers_from: Some("`--workers`".into()),
                cpus: Some(0.5),
                memory: Some(512 * 1024 * 1024)
            })
        );
        // The older spelling, and a size with a unit.
        let older = json!({ "image": "redis", "cpus": 2, "mem_limit": "1g" });
        assert_eq!(
            of_service(&older),
            Some(Given { workers: None, workers_from: None, cpus: Some(2.0), memory: Some(1024 * 1024 * 1024) })
        );
        // The workers may be named in the environment of the service, in either of its two shapes.
        let named = json!({ "command": "uvicorn main:app --host 0.0.0.0", "environment": { "WEB_CONCURRENCY": "3" } });
        assert_eq!(of_service(&named).unwrap().workers, Some(3));
        let lines = json!({ "command": "uvicorn main:app", "environment": ["DEBUG=1", "WEB_CONCURRENCY=2"] });
        assert_eq!(of_service(&lines).unwrap().workers, Some(2));
        // A service the file says nothing of: an image's own command is not known here.
        assert_eq!(of_service(&json!({ "image": "postgres:16" })), None);
    }
}
