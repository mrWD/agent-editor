//! The database of a task: its migrations read and tried, its tables and its rows.
//!
//! One test works on a real file of SQLite, with "migrations" that are two
//! shell lines of the test's own. The other reaches Postgres the way the core
//! does, through `docker compose exec`, where `docker` is a stand-in that
//! answers as `psql` inside a container would.
#![cfg(unix)]

mod common;

use ae_core::hosts::Hosts;
use ae_core::server::{AppState, dispatch};
use common::*;
use rusqlite::Connection;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

async fn asked(state: &AppState, method: &str, params: Value) -> anyhow::Result<Value> {
    dispatch(state, method, &params).await
}

async fn idle_task(state: &AppState, project_id: &str) -> String {
    let mut events = state.manager.subscribe();
    let task = state.manager.create(project_id, "mock", "What is here?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    task.row.id
}

/// A file of SQLite with the shop's tables: as they are on the base, or as the task's migration leaves them.
fn shop_db(file: &Path, with_gifts: bool) {
    let _ = std::fs::remove_file(file);
    let conn = Connection::open(file).unwrap();
    conn.execute_batch(
        "create table orders (id integer primary key, sku text not null, total numeric);
         create index ix_orders_sku on orders (sku);
         insert into orders (sku, total) values ('tea-1', 4.5), ('cup-2', null);",
    )
    .unwrap();
    if with_gifts {
        conn.execute_batch(
            "create table gifts (id integer primary key, name text);
             alter table orders add column count integer not null default 1;",
        )
        .unwrap();
    }
}

#[tokio::test]
async fn the_migrations_of_a_task_are_read_tried_and_taken_back_on_its_own_database() {
    let sandbox = Sandbox::new("database-sqlite");
    let project = git_project(&sandbox);
    std::fs::create_dir_all(project.join("migrations")).unwrap();
    std::fs::write(project.join("migrations/0001_start.sql"), "create table orders (id integer primary key);\n")
        .unwrap();
    std::fs::write(project.join(".env"), "DATABASE_URL=sqlite:///app.db\n").unwrap();
    std::fs::write(project.join(".gitignore"), "app.db\n").unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "Keep migrations"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let folder = state.manager.cwd(&task_id).unwrap();

    // Untouched, the task has no migrations of its own. Plain files of SQL have no command to run them.
    let before = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(before["tool"]["kind"], "sql");
    assert_eq!((before["up"].as_str(), before["down"].as_str()), (Some(""), Some("")));
    assert_eq!(before["migrations"], json!([]));
    assert_eq!(
        before["databases"],
        json!([{ "id": "file:app.db", "name": "app.db", "engine": "sqlite", "via": "file", "ready": false,
                 "note": "The file is not there yet. The migrations make it.", "shared": false }])
    );
    let nothing = asked(&state, "db.try", json!({ "taskId": task_id })).await.unwrap_err().to_string();
    assert!(nothing.starts_with("No command that runs the migrations is known"), "{nothing}");

    // The task writes a migration and changes an old one: both are read, the new one step by step.
    std::fs::write(
        folder.join("migrations/0002_gifts.sql"),
        "create table gifts (id integer primary key, name text);\nalter table orders add column count integer not null default 1;\nalter table orders drop column note;\n",
    )
    .unwrap();
    std::fs::write(
        folder.join("migrations/0001_start.sql"),
        "create table orders (id integer primary key, sku text);\n",
    )
    .unwrap();
    std::fs::write(folder.join("migrations/README.md"), "not a migration\n").unwrap();
    let read = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    let paths: Vec<_> = read["migrations"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| (one["path"].as_str().unwrap(), one["change"].as_str().unwrap()))
        .collect();
    assert_eq!(paths, [("migrations/0001_start.sql", "modified"), ("migrations/0002_gifts.sql", "added")]);
    let said: Vec<_> = read["migrations"][1]["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|step| json!({ "text": step["text"], "danger": step["danger"], "locks": step["locks"] }))
        .collect();
    assert_eq!(
        said,
        [
            json!({ "text": "Creates table `gifts`", "danger": null, "locks": null }),
            json!({ "text": "Adds `orders.count` (integer not null default 1)", "danger": null, "locks": null }),
            json!({ "text": "Drops `orders.note`", "danger": "What it held is gone, and code that still reads it breaks.", "locks": null })
        ]
    );
    // Each step keeps its line and its statement, and the lock PostgreSQL would take for it.
    let third = &read["migrations"][1]["steps"][2];
    assert_eq!(
        (&third["line"], &third["code"], &third["kind"], &third["table"], &third["risk"]),
        (
            &json!(3),
            &json!("alter table orders drop column note"),
            &json!("drop-column"),
            &json!("orders"),
            &json!("loses")
        )
    );
    assert_eq!(
        third["pg"],
        json!({ "mode": "ACCESS EXCLUSIVE", "stops": "everything", "holds": "moment", "instead": null })
    );
    assert_eq!((&read["migrations"][1]["name"], &read["migrations"][1]["back"]), (&json!("0002_gifts"), &json!(null)));
    // Every migration of the project is listed in the order it runs, the task's own marked; what is not one is not.
    assert_eq!(
        read["listed"],
        json!([
            { "path": "migrations/0001_start.sql", "name": "0001_start", "change": "modified", "after": null },
            { "path": "migrations/0002_gifts.sql", "name": "0002_gifts", "change": "added", "after": "migrations/0001_start.sql" }
        ])
    );
    // One the task left alone is read when it is asked for; what is not a migration is refused.
    let alone =
        asked(&state, "db.migration", json!({ "taskId": task_id, "path": "migrations/0002_gifts.sql" })).await.unwrap();
    assert_eq!((&alone["change"], alone["steps"].as_array().map(Vec::len)), (&json!("unchanged"), Some(3)));
    assert!(asked(&state, "db.migration", json!({ "taskId": task_id, "path": "migrations/README.md" })).await.is_err());
    assert!(asked(&state, "db.migration", json!({ "taskId": task_id, "path": "../migrations/x.sql" })).await.is_err());

    // The project's own commands are kept, and the trial runs them: up, down, up again.
    let (base, head) = (sandbox.0.join("base.db"), sandbox.0.join("head.db"));
    shop_db(&base, false);
    shop_db(&head, true);
    std::fs::copy(&base, folder.join("app.db")).unwrap();
    let up = format!("echo migrating with $SHOP_KEY && cp '{}' app.db", head.display());
    let down = format!("cp '{}' app.db", base.display());
    std::fs::write(folder.join(".env"), "DATABASE_URL=sqlite:///app.db\nSHOP_KEY=sk-secret-value-123\n").unwrap();
    asked(&state, "db.set", json!({ "taskId": task_id, "up": up, "down": down })).await.unwrap();
    assert!(asked(&state, "db.set", json!({ "taskId": task_id, "up": "two\nlines" })).await.is_err());
    let tried = asked(&state, "db.try", json!({ "taskId": task_id, "database": "file:app.db" })).await.unwrap();
    let steps: Vec<_> = tried["steps"]
        .as_array()
        .unwrap()
        .iter()
        .map(|step| (step["name"].as_str().unwrap(), step["ok"].as_bool().unwrap()))
        .collect();
    assert_eq!(steps, [("up", true), ("down", true), ("up again", true)]);
    assert_eq!(tried["steps"][0]["command"], up);
    let printed = tried["steps"][0]["output"].as_str().unwrap();
    assert!(
        printed.starts_with("migrating with ") && !printed.contains("sk-secret-value-123"),
        "a secret of the task is never shown: {printed}"
    );
    assert_eq!(
        tried["does"],
        json!(["Table `gifts` is new, with 2 columns", "`orders.count` is new: integer, never empty, 1 by default"])
    );
    assert_eq!(
        (tried["back"].as_str(), tried["left"].clone(), tried["again"].as_bool()),
        (Some("same"), json!([]), Some(true))
    );

    // Tried once more, the migrations are in already: what they do is still told, by taking them back.
    let again = asked(&state, "db.try", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(again["does"].as_array().unwrap().len(), 2);
    assert_eq!(again["back"], "unknown");

    // A way back that leaves something behind is said to; a command that fails stops the trial there.
    let left = sandbox.0.join("left.db");
    shop_db(&left, false);
    Connection::open(&left).unwrap().execute_batch("create table gifts (id integer primary key, name text);").unwrap();
    std::fs::copy(&base, folder.join("app.db")).unwrap();
    asked(&state, "db.set", json!({ "taskId": task_id, "down": format!("cp '{}' app.db", left.display()) }))
        .await
        .unwrap();
    let sloppy = asked(&state, "db.try", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (sloppy["back"].as_str(), sloppy["left"].clone()),
        (Some("differs"), json!(["Table `gifts` is new, with 2 columns"]))
    );
    asked(
        &state,
        "db.set",
        json!({ "taskId": task_id, "up": "echo 'relation \"orders\" already exists' >&2; exit 3" }),
    )
    .await
    .unwrap();
    let failed = asked(&state, "db.try", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(failed["steps"].as_array().unwrap().len(), 1);
    assert_eq!(
        (failed["steps"][0]["ok"].as_bool(), failed["steps"][0]["output"].as_str()),
        (Some(false), Some("relation \"orders\" already exists"))
    );
    assert_eq!(failed["does"], Value::Null);
}

#[tokio::test]
async fn a_file_of_sqlite_anywhere_in_the_folder_is_read_when_it_is_named_and_nothing_else_is() {
    let sandbox = Sandbox::new("database-anywhere");
    let project = sandbox.project();
    // Not where databases are looked for, and not named like one: it is told by how it begins.
    std::fs::create_dir_all(project.join("reports/2026")).unwrap();
    shop_db(&project.join("reports/2026/sales.bin"), true);
    std::fs::write(project.join("reports/notes.db"), "not a database at all").unwrap();
    std::fs::write(project.join("reports/empty.db"), "").unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let schema = |name: &str| json!({ "taskId": task_id, "database": format!("file:{name}") });

    // It is not among the databases of the task: nothing looks into every folder for one.
    let found = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(found["databases"], json!([]));
    let tables = asked(&state, "db.schema", schema("reports/2026/sales.bin")).await.unwrap();
    assert_eq!(
        tables["tables"].as_array().unwrap().iter().map(|table| table["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["gifts", "orders"]
    );
    let rows = asked(
        &state,
        "db.query",
        json!({ "taskId": task_id, "database": "file:reports/2026/sales.bin", "sql": "select count(*) from orders" }),
    )
    .await
    .unwrap();
    assert_eq!(rows["rows"].as_array().unwrap().len(), 1);
    // A database nothing was put into yet has no tables, and says so without an error.
    assert_eq!(asked(&state, "db.schema", schema("reports/empty.db")).await.unwrap()["tables"], json!([]));

    // A file that is not one, a file that is not there, and a path out of the folder are no database.
    for name in ["reports/notes.db", "reports/nothing.db", "../outside.db", "/etc/hosts"] {
        let refused = asked(&state, "db.schema", schema(name)).await.unwrap_err().to_string();
        assert!(refused.contains("has no database"), "{name}: {refused}");
    }
}

#[tokio::test]
async fn the_tables_and_the_rows_of_a_file_of_sqlite_are_read_and_changed_only_when_allowed() {
    let sandbox = Sandbox::new("database-rows");
    let project = sandbox.project();
    shop_db(&project.join("db.sqlite3"), true);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;

    // No address names it: a file with a usual name in the folder is found by itself.
    let found = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(found["databases"][0]["id"], "file:db.sqlite3");
    assert_eq!(found["tool"], Value::Null);
    let ask = |sql: &str, write: bool| json!({ "taskId": task_id, "database": "file:db.sqlite3", "sql": sql, "write": write });

    let tables = asked(&state, "db.schema", json!({ "taskId": task_id, "database": "file:db.sqlite3" })).await.unwrap();
    assert_eq!(
        tables["tables"].as_array().unwrap().iter().map(|table| table["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["gifts", "orders"]
    );
    assert_eq!(
        tables["tables"][1]["columns"],
        json!([
            { "name": "id", "kind": "integer", "nullable": true, "default": "" },
            { "name": "sku", "kind": "text", "nullable": false, "default": "" },
            { "name": "total", "kind": "numeric", "nullable": true, "default": "" },
            { "name": "count", "kind": "integer", "nullable": false, "default": "1" }
        ])
    );
    assert_eq!(tables["tables"][1]["indexes"], json!([{ "name": "ix_orders_sku", "on": "sku", "unique": false }]));

    let rows = asked(&state, "db.query", ask("select id, sku, total from orders order by id;", false)).await.unwrap();
    assert_eq!(rows["columns"], json!(["id", "sku", "total"]));
    assert_eq!(rows["rows"], json!([["1", "tea-1", "4.5"], ["2", "cup-2", "∅"]]), "nothing is not an empty text");
    assert!(rows["took"].is_u64() && rows["more"] == false);

    // A query is for reading unless it is said to be more.
    let refused = asked(&state, "db.query", ask("update orders set total = 1", false)).await.unwrap_err().to_string();
    assert!(refused.ends_with("Allow changes to run one that writes."), "{refused}");
    let changed = asked(&state, "db.query", ask("update orders set total = 1", true)).await.unwrap();
    assert_eq!(changed["said"], "Done. 2 rows changed.");
    let wrong = asked(&state, "db.query", ask("select * from nowhere", false)).await.unwrap_err().to_string();
    assert!(wrong.contains("no such table: nowhere"), "{wrong}");
    let two = asked(&state, "db.query", ask("select 1; select 2", false)).await.unwrap_err().to_string();
    assert_eq!(two, "One statement at a time, please");
    assert!(asked(&state, "db.query", ask("  ", false)).await.is_err());
    assert!(
        asked(&state, "db.query", json!({ "taskId": task_id, "database": "file:other.db", "sql": "select 1" }))
            .await
            .is_err()
    );

    // More rows than are shown are said to be there.
    let many = "with recursive n(i) as (select 1 union all select i + 1 from n where i < 700) select i from n";
    let long = asked(&state, "db.query", ask(many, false)).await.unwrap();
    assert_eq!((long["rows"].as_array().unwrap().len(), long["more"].as_bool()), (500, Some(true)));
}

/// A stand-in for `docker` with one Postgres service. What is asked inside the container is written
/// down, and answered as `psql --csv` would.
fn fake_docker(dir: &Path, volume_name: Option<&str>) -> PathBuf {
    std::fs::create_dir_all(dir).unwrap();
    let volume = match volume_name {
        Some(name) => json!({ "name": name }),
        None => json!({ "name": "__PROJECT___pgdata" }),
    };
    let config = json!({ "name": "shop", "services": {
        "db": { "image": "postgres:16", "environment": { "POSTGRES_PASSWORD": "pw" },
                "volumes": [{ "type": "volume", "source": "pgdata", "target": "/var/lib/postgresql/data" }] },
        "cache": { "image": "redis:7" }
    }, "volumes": { "pgdata": volume } });
    std::fs::write(dir.join("config.json"), config.to_string()).unwrap();
    fake_tool(
        dir,
        "docker",
        r#"here="$(dirname "$0")"
if [ "$1" = "info" ]; then echo "29.0.0"; exit 0; fi
project=""; prev=""; options=""; sql=""
for word in "$@"; do
  [ "$prev" = "-p" ] && project="$word"
  case "$word" in PGOPTIONS=*) options="$word" ;; esac
  prev="$word"; sql="$word"
done
case "$*" in
  *" config --format json") sed "s/__PROJECT__/$project/g" "$here/config.json" ;;
  *" ps --all --format json") [ -f "$here/running" ] && echo '{"Service":"db","State":"running"}'; exit 0 ;;
  # A start is written down with what it names, in the same log as what is asked inside the container.
  *" up -d"*) all="$*"; printf 'UP |%s\n' "${all##*--remove-orphans}" >> "$here/asked.log"; touch "$here/running" ;;
  *" down"*|*" stop "*) rm -f "$here/running" ;;
  *" exec -T "*)
    printf '%s | %s\n' "$options" "$sql" >> "$here/asked.log"
    case "$options $sql" in
      # How many tables of its own the database has: none, unless the test says otherwise.
      *pg_class*relkind*) printf 'count\n%s\n' "$(cat "$here/tables" 2>/dev/null || echo 0)" ;;
      *read_only=on*update*) echo 'ERROR:  cannot execute UPDATE in a read-only transaction' >&2; exit 1 ;;
      *information_schema.columns*) printf 'orders,id,integer,NO,"nextval(%s)"\norders,note,character varying(80),YES,\n' "'orders_id_seq'::regclass" | sed '1s/^/table_name,column_name,case,is_nullable,coalesce\n/' ;;
      *pg_indexes*) printf 'tablename,indexname,indexdef,?column?\norders,orders_pkey,CREATE UNIQUE INDEX orders_pkey ON public.orders USING btree (id),\n' ;;
      *update*) ;;
      *) printf 'id,note\n1,"a, b"\n2,∅\n' ;;
    esac ;;
  *) echo "unexpected call: $*" >&2; exit 2 ;;
esac
"#,
    )
}

async fn state_with_docker(sandbox: &Sandbox, docker: PathBuf) -> (AppState, String) {
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    let hosts = Hosts::with(missing.clone(), missing, docker, "http://127.0.0.1:9/graphql".into());
    let project = sandbox.project();
    std::fs::write(project.join("compose.yaml"), "services:\n  db:\n    image: postgres:16\n").unwrap();
    std::fs::write(project.join(".env"), "DATABASE_URL=postgresql+asyncpg://shop:pw@db:5432/shop\n").unwrap();
    let state = AppState::new(sandbox.manager_with(hosts));
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    (state, task_id)
}

#[tokio::test]
async fn a_database_of_the_compose_project_is_asked_through_the_client_in_its_container() {
    let sandbox = Sandbox::new("database-docker");
    let tools = sandbox.0.join("tools");
    let (state, task_id) = state_with_docker(&sandbox, fake_docker(&tools, None)).await;
    let ask =
        |sql: &str, write: bool| json!({ "taskId": task_id, "database": "docker:db", "sql": sql, "write": write });

    // Stopped, it is listed and cannot be asked. The address in the environment points at the same
    // service, so it is not listed a second time; a cache is not a database to read.
    let stopped = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        stopped["databases"],
        json!([{ "id": "docker:db", "name": "db (postgres)", "engine": "postgres", "via": "docker", "ready": false,
                 "note": "It is not running. Start it in Run.", "shared": false }])
    );
    let not_yet = asked(&state, "db.query", ask("select 1", false)).await.unwrap_err().to_string();
    assert_eq!(not_yet, "It is not running. Start it in Run.");

    std::fs::write(tools.join("running"), "").unwrap();
    let rows = asked(&state, "db.query", ask("select id, note from orders", false)).await.unwrap();
    assert_eq!(rows["columns"], json!(["id", "note"]));
    assert_eq!(rows["rows"], json!([["1", "a, b"], ["2", "∅"]]));
    let log = std::fs::read_to_string(tools.join("asked.log")).unwrap();
    assert!(log.contains("default_transaction_read_only=on | select id, note from orders"), "{log}");

    // Reading only until changes are allowed; then the same statement goes through.
    let refused = asked(&state, "db.query", ask("update orders set note = 'x'", false)).await.unwrap_err().to_string();
    assert_eq!(
        refused,
        "cannot execute UPDATE in a read-only transaction. The query was run for reading only. Allow changes to run one that writes."
    );
    let done = asked(&state, "db.query", ask("update orders set note = 'x'", true)).await.unwrap();
    assert_eq!(done["said"], "Done. It gave no rows.");
    let log = std::fs::read_to_string(tools.join("asked.log")).unwrap();
    assert!(log.lines().last().unwrap().starts_with("PGOPTIONS=-c statement_timeout=30000 | update"), "{log}");

    let tables = asked(&state, "db.schema", json!({ "taskId": task_id, "database": "docker:db" })).await.unwrap();
    assert_eq!(
        tables["tables"],
        json!([{ "name": "orders",
            "columns": [
                { "name": "id", "kind": "integer", "nullable": false, "default": "nextval('orders_id_seq'::regclass)" },
                { "name": "note", "kind": "character varying(80)", "nullable": true, "default": "" }
            ],
            "indexes": [{ "name": "orders_pkey", "on": "btree (id)", "unique": true }] }])
    );
}

#[tokio::test]
async fn migrations_are_not_tried_on_a_database_other_tasks_may_use() {
    let sandbox = Sandbox::new("database-shared");
    let tools = sandbox.0.join("tools");
    // The compose file names the volume itself, so every task of the project keeps its rows there.
    let (state, task_id) = state_with_docker(&sandbox, fake_docker(&tools, Some("shop_pgdata"))).await;
    std::fs::write(tools.join("running"), "").unwrap();
    let found = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(found["databases"][0]["shared"], true);
    asked(&state, "db.set", json!({ "taskId": task_id, "up": "true", "down": "true" })).await.unwrap();
    let refused = asked(&state, "db.try", json!({ "taskId": task_id })).await.unwrap_err().to_string();
    assert!(refused.starts_with("db (postgres) may hold the rows of other tasks too"), "{refused}");
    // Looking at it is still fine.
    assert!(
        asked(&state, "db.query", json!({ "taskId": task_id, "database": "docker:db", "sql": "select 1" }))
            .await
            .is_ok()
    );
}

#[tokio::test]
async fn a_trial_takes_back_only_what_the_task_added_and_never_runs_against_another_computer() {
    let sandbox = Sandbox::new("database-guards");
    let project = git_project(&sandbox);
    std::fs::create_dir_all(project.join("migrations")).unwrap();
    std::fs::write(project.join("migrations/0001_start.sql"), "create table orders (id integer primary key);\n")
        .unwrap();
    std::fs::write(project.join(".gitignore"), "app.db\nran.log\n.env\n").unwrap();
    git(&project, &["add", "."]);
    git(&project, &["commit", "-q", "-m", "Keep migrations"]);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let task_id = idle_task(&state, &added.id).await;
    let folder = state.manager.cwd(&task_id).unwrap();
    shop_db(&folder.join("app.db"), false);
    asked(&state, "db.set", json!({ "taskId": task_id, "up": "echo up >> ran.log", "down": "echo down >> ran.log" }))
        .await
        .unwrap();

    // The task added no migration: "the last one" would be somebody else's, so nothing is taken back.
    let plain = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(
        (plain["down"].as_str(), plain["note"].as_str()),
        (Some(""), Some("This task added no migrations of its own, so a trial takes nothing back."))
    );
    let tried = asked(&state, "db.try", json!({ "taskId": task_id })).await.unwrap();
    assert_eq!(tried["steps"].as_array().unwrap().len(), 1);
    assert_eq!(std::fs::read_to_string(folder.join("ran.log")).unwrap(), "up\n");

    // With one of its own, the way back is the project's.
    std::fs::write(folder.join("migrations/0002_gifts.sql"), "create table gifts (id integer primary key);\n").unwrap();
    assert_eq!(asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap()["down"], "echo down >> ran.log");

    // The commands go where the task's environment points. An address there that is on another
    // computer is refused, whichever database is on show.
    std::fs::write(folder.join(".env"), "DATABASE_URL=postgresql://shop:pw@db.example.com:5432/shop\n").unwrap();
    let listed = asked(&state, "db.get", json!({ "taskId": task_id })).await.unwrap();
    let remote = listed["databases"].as_array().unwrap().iter().find(|db| db["id"] == "env:DATABASE_URL").unwrap();
    assert_eq!(remote["shared"], true);
    let refused = asked(&state, "db.try", json!({ "taskId": task_id, "database": "file:app.db" })).await.unwrap_err();
    assert!(
        refused.to_string().starts_with("shop at db.example.com (DATABASE_URL) may hold the rows of other tasks too"),
        "{refused}"
    );
    assert_eq!(std::fs::read_to_string(folder.join("ran.log")).unwrap(), "up\n", "nothing was run");
}

/// A PostgreSQL of the test's own, started in the sandbox and stopped when the test ends.
struct Postgres {
    dir: PathBuf,
    port: u16,
    bin: PathBuf,
}

impl Postgres {
    /// Starts one, when this computer has the programs for it. Without them there is nothing to
    /// test against: the questions are PostgreSQL's own to answer.
    fn start(sandbox: &Sandbox) -> Option<Postgres> {
        let path = std::env::var("PATH").unwrap_or_default();
        let bin = std::env::split_paths(&path)
            .chain(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from))
            .find(|dir| ["initdb", "pg_ctl", "psql"].iter().all(|program| dir.join(program).is_file()))?;
        let dir = sandbox.data().join("postgres");
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
        let run = |program: &str, args: &[&str]| {
            let done = std::process::Command::new(bin.join(program)).args(args).output().unwrap();
            assert!(done.status.success(), "{program}: {}", String::from_utf8_lossy(&done.stderr));
        };
        run("initdb", &["-D", &dir.to_string_lossy(), "-U", "shop", "--auth=trust"]);
        let options = format!("-p {port} -c listen_addresses=127.0.0.1 -c unix_socket_directories='' -c fsync=off");
        let log = dir.join("log");
        run("pg_ctl", &["-D", &dir.to_string_lossy(), "-l", &log.to_string_lossy(), "-o", &options, "-w", "start"]);
        let started = Postgres { dir, port, bin };
        started.sql("postgres", "create database shop");
        Some(started)
    }

    fn sql(&self, database: &str, text: &str) {
        let done = std::process::Command::new(self.bin.join("psql"))
            .args(["-h", "127.0.0.1", "-p", &self.port.to_string(), "-U", "shop", "-d", database, "-X", "-q"])
            .args(["-v", "ON_ERROR_STOP=1", "-c", text])
            .output()
            .unwrap();
        assert!(done.status.success(), "{}", String::from_utf8_lossy(&done.stderr));
    }
}

impl Drop for Postgres {
    fn drop(&mut self) {
        let _ = std::process::Command::new(self.bin.join("pg_ctl"))
            .args(["-D", &self.dir.to_string_lossy(), "-m", "immediate", "stop"])
            .output();
    }
}

#[tokio::test]
async fn the_catalogue_of_a_real_postgresql_is_read_and_the_plan_of_a_query_is_said_in_words() {
    let sandbox = Sandbox::new("database-postgres");
    let Some(postgres) = Postgres::start(&sandbox) else {
        eprintln!("skipped: this computer has no initdb, pg_ctl and psql to start a PostgreSQL with");
        return;
    };
    // A shop: orders of buyers, lines of orders. The lines point at their order with no index,
    // one index of the orders is there twice, and neither of the two was ever used.
    postgres.sql(
        "shop",
        "create table buyers (id serial primary key, email text not null);
         create table orders (id serial primary key, buyer_id integer not null references buyers(id),
            sku text not null, status text not null, total numeric, made_at timestamptz default now());
         create table lines (id serial primary key, order_id integer not null references orders(id), n integer);
         create index ix_orders_buyer on orders (buyer_id);
         create index ix_orders_sku on orders (sku);
         create index ix_orders_sku_again on orders (sku);
         insert into buyers (email) select 'b' || g || '@example.com' from generate_series(1, 500) g;
         insert into orders (buyer_id, sku, status, total)
            select 1 + (g % 500), 'sku-' || (g % 100), case when g % 2 = 0 then 'open' else 'done' end, g % 97
            from generate_series(1, 40000) g;
         insert into lines (order_id, n) select 1 + (g % 40000), g % 5 from generate_series(1, 60000) g;
         analyze;",
    );
    let project = sandbox.project();
    std::fs::write(project.join(".env"), format!("DATABASE_URL=postgresql://shop@127.0.0.1:{}/shop\n", postgres.port))
        .unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let id = idle_task(&state, &added.id).await;
    let found = asked(&state, "db.get", json!({ "taskId": id })).await.unwrap();
    let database = found["databases"][0]["id"].as_str().unwrap().to_string();
    assert_eq!(
        (found["databases"][0]["engine"].as_str(), found["databases"][0]["ready"].as_bool()),
        (Some("postgres"), Some(true))
    );

    // The tables, the largest first, and what the catalogue shows about them.
    let catalogue = asked(&state, "db.catalogue", json!({ "taskId": id, "database": database })).await.unwrap();
    let names: Vec<&str> =
        catalogue["tables"].as_array().unwrap().iter().map(|one| one["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["orders", "lines", "buyers"]);
    assert_eq!(catalogue["tables"][0]["rows"], 40_000);
    assert!(catalogue["tables"][0]["bytes"].as_u64().unwrap() > catalogue["tables"][0]["tableBytes"].as_u64().unwrap());
    let findings: Vec<(&str, &str)> = catalogue["findings"]
        .as_array()
        .unwrap()
        .iter()
        .map(|one| (one["kind"].as_str().unwrap(), one["text"].as_str().unwrap()))
        .collect();
    assert_eq!(findings[0].0, "key-without-index");
    assert!(findings[0].1.starts_with("`lines.order_id` points at `orders` and has no index"), "{}", findings[0].1);
    assert!(findings[0].1.ends_with("reads all of `lines` (about 60,000 rows)"), "{}", findings[0].1);
    assert_eq!(catalogue["findings"][0]["fix"], "create index on lines (order_id);");
    // The key of the orders has an index, and is not said.
    assert!(!findings.iter().any(|(kind, text)| *kind == "key-without-index" && text.contains("orders.buyer_id")));
    let twice = findings.iter().find(|(kind, _)| *kind == "duplicate-indexes").expect("the same index twice");
    assert!(twice.1.starts_with("`ix_orders_sku` and `ix_orders_sku_again` on `orders` index the same thing"));
    let unused: Vec<&str> =
        findings.iter().filter(|(kind, _)| *kind == "unused-index").map(|(_, text)| *text).collect();
    assert!(unused.iter().any(|text| text.starts_with("`ix_orders_sku` on `orders` was not used here")), "{unused:?}");
    assert!(!unused.iter().any(|text| text.contains("_pkey")), "a rule is not an index to drop: {unused:?}");

    // The tables come with how large each is, as the same catalogue has it.
    let schema = asked(&state, "db.schema", json!({ "taskId": id, "database": database })).await.unwrap();
    let sized = |tables: &serde_json::Value| -> Vec<(String, u64, u64)> {
        tables
            .as_array()
            .unwrap()
            .iter()
            .map(|one| {
                (
                    one["name"].as_str().unwrap().to_string(),
                    one["rows"].as_u64().unwrap(),
                    one["bytes"].as_u64().unwrap(),
                )
            })
            .collect()
    };
    assert_eq!(sized(&schema["sizes"]), sized(&catalogue["tables"]));
    assert_eq!(schema["tables"].as_array().map(Vec::len), Some(3));

    // A query as a trace gives it, without its values: planned for any values, never run.
    let plan = json!({ "taskId": id, "sql": "select * from orders where status = ? order by made_at" });
    let read = asked(&state, "db.explain", plan).await.unwrap();
    assert_eq!(
        (read["generic"].as_bool(), read["analyzed"].as_bool(), read["database"].as_str()),
        (Some(true), Some(false), Some(database.as_str()))
    );
    assert!(read["lines"][0]["text"].as_str().unwrap().starts_with("Sort, by made_at"), "{}", read["lines"]);
    let said: Vec<&str> = read["findings"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    assert!(
        said.contains(
            &"All of `orders` is read (about 40,000 rows) to find the rows where `(status = $1)`: no index serves that"
        ),
        "{said:?}"
    );

    // With its values and the user's word, it is run for real: what came stands beside what was expected.
    let real = json!({ "taskId": id, "database": database, "sql": "select * from orders where buyer_id = 7", "analyze": true });
    let ran = asked(&state, "db.explain", real).await.unwrap();
    assert_eq!((ran["analyzed"].as_bool(), ran["generic"].as_bool()), (Some(true), Some(false)));
    assert!(ran["took"].as_f64().is_some());
    let steps = ran["lines"].to_string();
    assert!(steps.contains("ix_orders_buyer") && steps.contains("got 80"), "{steps}");
    assert_eq!(ran["findings"], json!([]), "a reading by an index is as it should be");

    // What cannot be explained is said, and nothing is ever written.
    for (params, words) in [
        (json!({ "taskId": id, "sql": "select * from orders where id = ?", "analyze": true }), "no values"),
        (json!({ "taskId": id, "sql": "select 1; select 2" }), "one query"),
        (json!({ "taskId": id, "sql": "delete from lines", "analyze": true }), "read-only"),
        (json!({ "taskId": id, "sql": "select * from nowhere" }), "nowhere"),
    ] {
        let error = asked(&state, "db.explain", params).await.unwrap_err().to_string();
        assert!(error.contains(words), "{error}");
    }
    let still =
        asked(&state, "db.query", json!({ "taskId": id, "database": database, "sql": "select count(*) from lines" }))
            .await
            .unwrap();
    assert_eq!(still["rows"][0][0], "60000");

    // A snapshot: what the database holds is written to a file outside the project, the database is
    // changed, and the snapshot put back leaves it as it was when the snapshot was taken.
    let at = sandbox.data().join("snapshots/shop.dump");
    asked(&state, "db.set", json!({ "taskId": id, "snapshot": at.to_string_lossy() })).await.unwrap();
    let change = |sql: &str| json!({ "taskId": id, "database": database, "sql": sql, "write": true });
    // A project may keep tables in a schema of its own beside `public`.
    asked(&state, "db.query", change("create schema stats")).await.unwrap();
    asked(&state, "db.query", change("create table stats.daily as select 7 as sold")).await.unwrap();
    let taken = asked(&state, "db.keepSnapshot", json!({ "taskId": id, "database": database })).await.unwrap();
    assert!(taken["there"] == true && taken["bytes"].as_u64().unwrap() > 10_000, "{taken}");
    assert!(std::fs::read(&at).unwrap().starts_with(b"PGDMP"));
    asked(&state, "db.query", change("delete from lines")).await.unwrap();
    asked(&state, "db.query", change("create table made_later (id integer)")).await.unwrap();
    asked(&state, "db.query", change("update stats.daily set sold = 8")).await.unwrap();
    let unsure =
        asked(&state, "db.restore", json!({ "taskId": id, "database": database })).await.unwrap_err().to_string();
    assert!(unsure.contains("replaces everything"), "{unsure}");
    let back = asked(&state, "db.restore", json!({ "taskId": id, "database": database, "sure": true })).await.unwrap();
    assert_eq!(
        (back["ok"].as_bool(), back["steps"].as_array().map(Vec::len)),
        (Some(true), Some(0)),
        "no migrations to run here"
    );
    let count = |sql: &str| json!({ "taskId": id, "database": database, "sql": sql });
    let lines = asked(&state, "db.query", count("select count(*) from lines")).await.unwrap();
    assert_eq!(lines["rows"][0][0], "60000");
    let later = asked(&state, "db.query", count("select count(*) from made_later")).await.unwrap_err().to_string();
    assert!(later.contains("made_later"), "what was made after the snapshot is gone: {later}");
    // The other schema went and came back with the rest: it did not stand in the snapshot's way.
    let sold = asked(&state, "db.query", count("select sold from stats.daily")).await.unwrap();
    assert_eq!(sold["rows"][0][0], "7");
    // PostgreSQL was told to look at what the tables hold: a dump brings the rows and not what the
    // planner knows of them, and without that every query on the database is planned by guessing.
    let known =
        "select count(*) from pg_stats where (schemaname, tablename) in (('public', 'lines'), ('stats', 'daily'))";
    let known = asked(&state, "db.query", count(known)).await.unwrap();
    assert!(known["rows"][0][0].as_str().unwrap().parse::<u32>().unwrap() >= 2, "{known}");
    // The indexes came back with the tables.
    let again = asked(&state, "db.catalogue", json!({ "taskId": id, "database": database })).await.unwrap();
    assert!(again["findings"].to_string().contains("ix_orders_sku_again"));
}

#[tokio::test]
async fn a_snapshot_of_a_file_of_sqlite_is_taken_put_back_and_brought_up_by_the_migrations() {
    let sandbox = Sandbox::new("database-snapshot");
    let project = sandbox.project();
    shop_db(&project.join("app.db"), false);
    std::fs::write(project.join(".env"), "DATABASE_URL=sqlite:///app.db\n").unwrap();
    // The setup of the project's tests erases what a database holds.
    std::fs::create_dir_all(project.join("tests")).unwrap();
    std::fs::write(project.join("tests/conftest.py"), "def db():\n    Base.metadata.drop_all(engine)\n").unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let id = idle_task(&state, &added.id).await;
    let folder = state.manager.cwd(&id).unwrap();
    let database = "file:app.db";

    // Nothing is kept until a place is given, and the place is never inside the project.
    let found = asked(&state, "db.get", json!({ "taskId": id })).await.unwrap();
    assert_eq!(
        (found["snapshot"].clone(), found["erasers"].clone()),
        (Value::Null, json!(["tests/conftest.py: drop_all("]))
    );
    let nowhere = asked(&state, "db.keepSnapshot", json!({ "taskId": id, "database": database })).await.unwrap_err();
    assert!(nowhere.to_string().contains("Say where the snapshot of this project is kept"), "{nowhere}");
    let inside = folder.join("data/shop.snapshot");
    let refused =
        asked(&state, "db.set", json!({ "taskId": id, "snapshot": inside.to_string_lossy() })).await.unwrap_err();
    assert!(refused.to_string().contains("keep it outside the project"), "{refused}");

    let at = sandbox.data().join("snapshots/shop.sqlite");
    asked(&state, "db.set", json!({ "taskId": id, "snapshot": at.to_string_lossy(), "up": "echo up >> ran.log" }))
        .await
        .unwrap();
    let before = asked(&state, "db.get", json!({ "taskId": id })).await.unwrap();
    assert_eq!(
        (before["snapshot"]["there"].as_bool(), before["settings"]["snapshot"].as_str()),
        (Some(false), at.to_str())
    );
    let taken = asked(&state, "db.keepSnapshot", json!({ "taskId": id, "database": database })).await.unwrap();
    assert!(taken["there"] == true && taken["bytes"].as_u64().unwrap() > 0 && taken["at"].as_u64().unwrap() > 0);

    // The database moves on; the snapshot put back leaves what it held when it was taken.
    let change = json!({ "taskId": id, "database": database, "sql": "delete from orders", "write": true });
    asked(&state, "db.query", change).await.unwrap();
    let rows = || {
        asked(&state, "db.query", json!({ "taskId": id, "database": database, "sql": "select count(*) from orders" }))
    };
    assert_eq!(rows().await.unwrap()["rows"][0][0], "0");
    assert!(
        asked(&state, "db.restore", json!({ "taskId": id, "database": database })).await.is_err(),
        "not without being sure"
    );
    assert_eq!(rows().await.unwrap()["rows"][0][0], "0");
    let back = asked(&state, "db.restore", json!({ "taskId": id, "database": database, "sure": true })).await.unwrap();
    assert_eq!(rows().await.unwrap()["rows"][0][0], "2");
    // The migrations ran over it, to bring the tables to the shape of this branch.
    assert_eq!(
        (back["ok"].as_bool(), back["steps"][0]["name"].as_str(), back["steps"][0]["ok"].as_bool()),
        (Some(true), Some("up"), Some(true))
    );
    assert_eq!(std::fs::read_to_string(folder.join("ran.log")).unwrap(), "up\n");

    // A snapshot of another kind of database is refused in words, and so is a place that holds nothing.
    std::fs::write(&at, b"PGDMP\x01").unwrap();
    let other =
        asked(&state, "db.restore", json!({ "taskId": id, "database": database, "sure": true })).await.unwrap_err();
    assert!(other.to_string().contains("not a file of SQLite"), "{other}");
    std::fs::remove_file(&at).unwrap();
    let gone =
        asked(&state, "db.restore", json!({ "taskId": id, "database": database, "sure": true })).await.unwrap_err();
    assert!(gone.to_string().contains("There is no snapshot at"), "{gone}");
    assert_eq!(rows().await.unwrap()["rows"][0][0], "2", "what could not be put back changed nothing");
}

/// Asks for the state of the Database view until what was done about the snapshot is known.
async fn filled(state: &AppState, task_id: &str) -> Value {
    for _ in 0..400 {
        let found = asked(state, "db.get", json!({ "taskId": task_id })).await.unwrap();
        let running = asked(state, "run.state", json!({ "taskId": task_id })).await.unwrap();
        if found["filled"].is_object() && running["filling"].is_null() {
            return found["filled"].clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("nothing was ever said about the snapshot");
}

#[tokio::test]
async fn the_snapshot_goes_into_the_empty_database_of_a_task_at_its_first_start_and_never_again() {
    let sandbox = Sandbox::new("database-fill");
    let project = sandbox.project();
    std::fs::write(project.join(".env"), "DATABASE_URL=sqlite:///app.db\n").unwrap();
    std::fs::write(project.join("Procfile"), "web: sleep 30\n").unwrap();
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let id = idle_task(&state, &added.id).await;
    let folder = state.manager.cwd(&id).unwrap();
    let at = sandbox.data().join("snapshots/shop.sqlite");
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    shop_db(&at, false);
    let set = json!({ "taskId": id, "snapshot": at.to_string_lossy(), "up": "echo up >> ran.log" });
    asked(&state, "db.set", set).await.unwrap();
    let web =
        |run: &Value| run["services"].as_array().unwrap().iter().find(|one| one["name"] == "web").cloned().unwrap();

    // Off until it is switched on: a start is a start, and nothing is said of the snapshot.
    let before = asked(&state, "db.get", json!({ "taskId": id })).await.unwrap();
    assert_eq!((before["settings"]["snapshotOnStart"].clone(), before["filled"].clone()), (json!(false), Value::Null));
    let plain = asked(&state, "run.start", json!({ "taskId": id })).await.unwrap();
    assert_eq!((web(&plain)["state"].as_str(), plain["filling"].clone()), (Some("running"), Value::Null));
    asked(&state, "run.stop", json!({ "taskId": id })).await.unwrap();
    assert!(!folder.join("app.db").exists());

    // Switched on: the next start puts the snapshot in first, runs the migrations over it, and
    // only then starts what was asked for.
    asked(&state, "db.set", json!({ "taskId": id, "snapshotOnStart": true })).await.unwrap();
    asked(&state, "run.start", json!({ "taskId": id })).await.unwrap();
    let done = filled(&state, &id).await;
    assert_eq!(
        (done["put"].as_bool(), done["ok"].as_bool(), done["database"].as_str(), done["note"].clone()),
        (Some(true), Some(true), Some("app.db"), Value::Null)
    );
    assert!(done["at"].as_u64().unwrap() > 1_700_000_000_000);
    let rows = || {
        asked(
            &state,
            "db.query",
            json!({ "taskId": id, "database": "file:app.db", "sql": "select count(*) from orders" }),
        )
    };
    assert_eq!(rows().await.unwrap()["rows"][0][0], "2");
    assert_eq!(std::fs::read_to_string(folder.join("ran.log")).unwrap(), "up\n");
    let after = asked(&state, "run.state", json!({ "taskId": id })).await.unwrap();
    assert_eq!(web(&after)["state"], "running", "what was asked for started once the snapshot was in");

    // Once for a task: what the task did to its rows since is not undone by another start.
    let change = json!({ "taskId": id, "database": "file:app.db", "sql": "delete from orders", "write": true });
    asked(&state, "db.query", change).await.unwrap();
    asked(&state, "run.stop", json!({ "taskId": id })).await.unwrap();
    asked(&state, "run.start", json!({ "taskId": id })).await.unwrap();
    assert_eq!(rows().await.unwrap()["rows"][0][0], "0");
    assert_eq!(std::fs::read_to_string(folder.join("ran.log")).unwrap(), "up\n");
    asked(&state, "run.stop", json!({ "taskId": id })).await.unwrap();
}

#[tokio::test]
async fn a_database_that_has_tables_is_left_exactly_as_it_is() {
    let sandbox = Sandbox::new("database-fill-not-empty");
    let project = sandbox.project();
    std::fs::write(project.join(".env"), "DATABASE_URL=sqlite:///app.db\n").unwrap();
    std::fs::write(project.join("Procfile"), "web: sleep 30\n").unwrap();
    // The task's database has the shop's tables already, with rows of its own.
    shop_db(&project.join("app.db"), true);
    let state = AppState::new(sandbox.manager());
    let added = state.manager.add_project(&project.to_string_lossy(), None).unwrap();
    let id = idle_task(&state, &added.id).await;
    let at = sandbox.data().join("snapshots/shop.sqlite");
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    shop_db(&at, false);
    let set = json!({ "taskId": id, "snapshot": at.to_string_lossy(), "snapshotOnStart": true });
    asked(&state, "db.set", set).await.unwrap();

    asked(&state, "run.start", json!({ "taskId": id })).await.unwrap();
    let done = filled(&state, &id).await;
    assert_eq!((done["put"].as_bool(), done["ok"].as_bool()), (Some(false), Some(true)));
    assert_eq!(
        done["note"],
        "app.db has tables already, so the snapshot was not put into it. It can be put back by hand."
    );
    // The table only the task's branch has is still there: nothing was replaced.
    let gifts = json!({ "taskId": id, "database": "file:app.db", "sql": "select count(*) from gifts" });
    assert_eq!(asked(&state, "db.query", gifts).await.unwrap()["rows"][0][0], "0");
    // And what was asked for was started all the same.
    let run = asked(&state, "run.state", json!({ "taskId": id })).await.unwrap();
    assert_eq!(run["services"][0]["state"], "running");
    asked(&state, "run.stop", json!({ "taskId": id })).await.unwrap();
}

#[tokio::test]
async fn a_database_in_a_container_is_started_alone_and_filled_before_the_rest_is_started() {
    let sandbox = Sandbox::new("database-fill-docker");
    let tools = sandbox.0.join("tools");
    let (state, id) = state_with_docker(&sandbox, fake_docker(&tools, None)).await;
    let at = sandbox.data().join("snapshots/shop.dump");
    std::fs::create_dir_all(at.parent().unwrap()).unwrap();
    std::fs::write(&at, b"PGDMP\x01 a dump").unwrap();
    let set = json!({ "taskId": id, "snapshot": at.to_string_lossy(), "snapshotOnStart": true });
    asked(&state, "db.set", set).await.unwrap();
    let log = || std::fs::read_to_string(tools.join("asked.log")).unwrap_or_default();

    // A start of another service alone is not a start of the database: nothing is put in by it.
    asked(&state, "run.start", json!({ "taskId": id, "service": "cache" })).await.unwrap();
    for _ in 0..100 {
        if log().contains("UP |") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(log().lines().filter(|line| line.starts_with("UP |")).collect::<Vec<_>>(), ["UP | cache"]);
    assert_eq!(asked(&state, "db.get", json!({ "taskId": id })).await.unwrap()["filled"], Value::Null);
    asked(&state, "run.stop", json!({ "taskId": id })).await.unwrap();
    std::fs::remove_file(tools.join("asked.log")).unwrap();

    // A start of everything: the database alone first, then the snapshot, then the rest.
    let started = asked(&state, "run.start", json!({ "taskId": id })).await.unwrap();
    assert!(
        started["filling"].as_str().is_some_and(|why| why.starts_with("The snapshot is put into db (postgres) first")),
        "{started}"
    );
    let done = filled(&state, &id).await;
    assert_eq!(
        (done["put"].as_bool(), done["ok"].as_bool(), done["note"].clone()),
        (Some(true), Some(true), Value::Null)
    );
    for _ in 0..100 {
        if log().lines().filter(|line| line.starts_with("UP |")).count() >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let said = log();
    let lines: Vec<&str> = said.lines().collect();
    let at_line =
        |what: &str| lines.iter().position(|line| line.contains(what)).unwrap_or_else(|| panic!("no {what} in {said}"));
    assert_eq!(lines[0], "UP | db", "{said}");
    // It was asked how many tables it has, emptied, given the dump and told to look at what it
    // holds now, and only then was the rest started.
    let (counted, emptied, restored) = (at_line("pg_class"), at_line("drop schema"), at_line("pg_restore"));
    let looked = at_line("| ANALYZE");
    let rest = lines.iter().rposition(|line| line.starts_with("UP |")).unwrap();
    assert!(counted < emptied && emptied < restored && restored < looked && looked < rest, "{said}");
    assert_eq!(lines[rest], "UP |", "everything, as it was asked for: {said}");
    asked(&state, "run.stop", json!({ "taskId": id })).await.unwrap();
}
