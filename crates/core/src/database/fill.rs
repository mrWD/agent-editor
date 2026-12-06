//! The snapshot of a project, put into the database of a task when the task is first started.
//!
//! A task gets a database of its own, and it is empty. Whatever is measured
//! on it is measured on nothing until somebody puts the project's snapshot
//! into it, in the Database view, with two presses. For one task that is two
//! presses. For five tasks written from one measurement it is ten, and each
//! one easy to forget: the request is then "fast" for having nothing to read.
//!
//! A project can say that this is to be done by itself. It is a switch, off
//! until the user turns it on, and what it does is narrow on purpose:
//!
//! - **Once for a task**, at its first start from the Run tab. What it did,
//!   or why it did nothing, is kept and shown in the Database view; it is
//!   never tried again by itself.
//! - **Only into a database that is empty.** One that has a single table is
//!   left exactly as it is: putting a snapshot back replaces everything a
//!   database holds, and that is only ever done unasked where there is
//!   nothing to replace.
//! - **Never into a database other tasks may keep their rows in.**
//! - **The database first.** A service that finds an empty database as it
//!   starts may run its own migrations over it, in the very moment the
//!   snapshot is being put in. So the database is started alone, the
//!   snapshot goes in, the migrations of the task's branch run over it, and
//!   only then is the rest started.

use super::snapshot::{self, Kind};
use super::{Db, Engine, Trying, Way, ask, databases_of, migrate, plan, sqlite_query, trying};
use crate::runner::{Place, Runner};
use crate::tasks::Manager;
use anyhow::{Result, anyhow};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// How long a database that was just started is waited for.
const READY_PATIENCE: Duration = Duration::from_secs(120);
/// How many tables a PostgreSQL has that are the project's own.
const OWN_TABLES: &str = "select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace \
                          where c.relkind in ('r', 'p') and n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
const OWN_TABLES_SQLITE: &str = "select count(*) from sqlite_master where type = 'table' and name not like 'sqlite_%'";

/// Whether a project puts its snapshot into the new database of a task by itself.
pub fn switch_key(project_id: &str) -> String {
    format!("project.{project_id}.db.snapshotOnStart")
}

/// What was done about the snapshot when a task was first started.
pub fn done_key(task_id: &str) -> String {
    format!("task.{task_id}.db.filled")
}

/// What was done for a task, as it was kept: `{ at, database, put, ok, note }`. `None` before its first start.
pub fn done(manager: &Manager, task_id: &str) -> Option<Value> {
    serde_json::from_str(&manager.store().setting(&done_key(task_id)).ok().flatten()?).ok()
}

/// The databases of a task a snapshot of this kind can be put into: the task's own, of the kind
/// the snapshot is of.
fn fitting(runner: &Runner, place: &Place, kind: &Kind) -> Vec<Db> {
    databases_of(runner, place)
        .into_iter()
        .filter(|db| !db.shared)
        .filter(|db| {
            matches!(
                (kind, db.engine, &db.way),
                (Kind::Sqlite, _, Way::File(_))
                    | (Kind::PostgresDump | Kind::Sql, Engine::Postgres, Way::Compose { .. } | Way::Client { .. })
            )
        })
        .collect()
}

/// Whether a database holds no table of the project's own.
fn is_empty(runner: &Runner, place: &Place, db: &Db) -> Result<bool> {
    let counted = match &db.way {
        // A file that is not there yet is as empty as a database gets.
        Way::File(file) if !file.is_file() => return Ok(true),
        Way::File(file) => sqlite_query(file, OWN_TABLES_SQLITE, false, 1)?,
        _ => ask(runner, place, db, OWN_TABLES, false, 1)?,
    };
    let count = counted.rows.first().and_then(|row| row.first()).map(|count| count.trim().to_string());
    match count.as_deref() {
        Some("0") => Ok(true),
        Some(_) => Ok(false),
        None => Err(anyhow!("{} did not say how many tables it has", db.name)),
    }
}

/// Starts what a task was asked to start, with the snapshot put into its new database first.
///
/// Gives `false` when there is nothing of that to do, and nothing was started: the switch is off,
/// the task was started before, the project keeps no snapshot, or the task has no database of
/// its own that the snapshot fits. The caller then starts as it always did.
pub fn start_with_snapshot(
    manager: &Arc<Manager>,
    runner: &Arc<Runner>,
    place: &Place,
    project_id: &str,
    only: Option<Vec<String>>,
) -> Result<bool> {
    let task_id = place.task_id.as_str();
    let kept = |key: String| manager.store().setting(&key).ok().flatten().filter(|value| !value.is_empty());
    if kept(switch_key(project_id)).as_deref() != Some("on") || done(manager, task_id).is_some() {
        return Ok(false);
    }
    let Some(at) = kept(snapshot::key(project_id)) else { return Ok(false) };
    let Ok(kind) = snapshot::kind_of(Path::new(&at)) else { return Ok(false) };
    let Some(target) = fitting(runner, place, &kind).into_iter().next() else { return Ok(false) };
    if runner.filling(task_id).is_some() {
        // It is on its way already: a second press of Start adds nothing.
        return Ok(true);
    }

    // The database alone first, when it is a service to start: the rest waits for the snapshot.
    let service = match &target.way {
        Way::Compose { service } => Some(service.clone()),
        _ => None,
    };
    // A start of one other service is not a start of the database: nothing is put in by it.
    if let (Some(service), Some(names)) = (&service, &only)
        && !names.contains(service)
    {
        return Ok(false);
    }
    if let Some(service) = &service {
        runner.start(place, Some(std::slice::from_ref(service)))?;
    }
    runner.set_filling(
        task_id,
        Some(format!(
            "The snapshot is put into {} first, since this task is started for the first time. The rest starts when it is in.",
            target.name
        )),
    );
    let (manager, place, project_id) = (manager.clone(), place.clone(), project_id.to_string());
    // The one in the thread; the one here is still needed should the thread not start.
    let of_thread = runner.clone();
    let made = std::thread::Builder::new().name("db-fill".into()).spawn(move || {
        let runner = of_thread;
        let task_id = place.task_id.clone();
        let done = put_in(&manager, &runner, &place, &project_id, &target.id, Path::new(&at), &kind);
        // Kept whatever came of it: this is done once, and what happened is there to read.
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
        let record = json!({
            "at": now.map_or(0, |since| since.as_millis() as u64),
            "database": target.name, "put": done.put, "ok": done.ok, "note": done.note
        });
        let _ = manager.store().set_setting(&done_key(&task_id), Some(&record.to_string()));
        // Stopped meanwhile: what was asked for is no longer wanted. Else the rest is started now,
        // and only then is the waiting said to be over: whoever sees it over sees the rest started.
        if runner.filling(&task_id).is_some() {
            // The start of the database itself has to have ended: two starts at once are refused.
            for _ in 0..600 {
                if !runner.is_starting(&task_id) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            let _ = runner.start(&place, only.as_deref());
        }
        runner.set_filling(&task_id, None);
        manager.broadcast_run_changed(&task_id);
    });
    if let Err(error) = made {
        runner.set_filling(task_id, None);
        return Err(anyhow!("The snapshot could not be put in: {error}"));
    }
    Ok(true)
}

/// What came of it.
struct Done {
    /// Whether the snapshot is in the database now.
    put: bool,
    /// False when something went wrong: the database never came up, the snapshot was refused,
    /// the migrations over it failed. A database that was left alone for having tables is not that.
    ok: bool,
    note: Option<String>,
}

/// Waits for the database, and puts the snapshot into it when it is empty.
fn put_in(
    manager: &Manager,
    runner: &Runner,
    place: &Place,
    project_id: &str,
    id: &str,
    at: &Path,
    kind: &Kind,
) -> Done {
    let left_alone = |why: String| Done { put: false, ok: true, note: Some(why) };
    let failed = |why: String| Done { put: false, ok: false, note: Some(why) };
    let started = Instant::now();
    let db = loop {
        let found = fitting(runner, place, kind).into_iter().find(|db| db.id == id);
        // A file needs no waiting for: it is written whole.
        match found {
            Some(db) if db.ready || matches!(db.way, Way::File(_)) => {
                // A database that takes connections may still be coming up: asked until it answers.
                match is_empty(runner, place, &db) {
                    Ok(true) => break db,
                    Ok(false) => {
                        return left_alone(format!(
                            "{} has tables already, so the snapshot was not put into it. It can be put back by hand.",
                            db.name
                        ));
                    }
                    Err(error) if started.elapsed() >= READY_PATIENCE => {
                        return failed(format!("The snapshot was not put in: {error:#}"));
                    }
                    Err(_) => {}
                }
            }
            _ if started.elapsed() >= READY_PATIENCE => {
                return failed(format!(
                    "The snapshot was not put in: the database did not come up in {} seconds.",
                    READY_PATIENCE.as_secs()
                ));
            }
            _ => {}
        }
        if runner.filling(&place.task_id).is_none() {
            return left_alone(
                "The task was stopped before its database was up, so the snapshot was not put in.".into(),
            );
        }
        std::thread::sleep(Duration::from_millis(500));
    };
    if !trying().lock().unwrap().insert(place.task_id.clone()) {
        return left_alone("The database of this task was being worked on, so the snapshot was not put in.".into());
    }
    let _guard = Trying(place.task_id.clone());
    if let Err(error) = snapshot::restore(runner, place, &db, at) {
        return failed(format!("The snapshot was not put in: {error:#}"));
    }
    // The snapshot has the tables of the day it was taken: the migrations bring them to this branch.
    let over = plan(manager, place, project_id).ok().filter(|plan| !plan.up.is_empty()).map(|plan| {
        let folder = place.root.join(plan.tool.as_ref().map(|tool| tool.folder.as_str()).unwrap_or_default());
        migrate(place, &folder, "up", &plan.up)
    });
    match over {
        Some(step) if !step.ok => Done {
            put: true,
            ok: false,
            note: Some(format!("The snapshot is in, and the migrations over it failed: {}", step.output)),
        },
        _ => Done { put: true, ok: true, note: None },
    }
}
