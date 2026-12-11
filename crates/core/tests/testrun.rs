//! The tests of a task, run from the code: found, run one by one or all, and read.
#![cfg(unix)]

mod common;

use common::*;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const FILE: &str = "tests/test_demo.py";

const TESTS: &str = "\
from app.calc import add


def test_demo():
    assert add(1, 2) == 3


def test_fails():
    total = add(1, 2)
    assert total == 4, \"sums are off\"  # fails


def test_more():
    assert add(2, 2) == 4
";

/// A stand-in for the Python of a project's environment, which knows one thing: `-m pytest`.
/// It reads the files of tests it is asked for, takes every `def test…` at the start of a line
/// for a test, fails the ones that hold an `assert` marked `# fails`, and writes the JUnit file
/// pytest would. A file marked `# slow` takes it a long time.
const PYTHON: &str = r##"
[ "$1" = "-m" ] && [ "$2" = "pytest" ] || { echo "stand-in python: only -m pytest is known" >&2; exit 2; }
shift 2
report=""; ids=""
for word in "$@"; do
  case "$word" in
    --junitxml=*) report="${word#--junitxml=}" ;;
    -*) ;;
    *) ids="$ids $word" ;;
  esac
done
[ -n "$ids" ] || ids=$(find . -name 'test_*.py' | sed 's|^\./||' | sort | tr '\n' ' ')
echo "============================= test session starts =============================="
echo "stand-in pytest in $(pwd) with ${VIRTUAL_ENV:-no environment}"
cases=""
for id in $ids; do
  file="${id%%::*}"; only=""
  case "$id" in *::*) only="${id#*::}" ;; esac
  [ -f "$file" ] || { echo "ERROR: file or directory not found: $file"; exit 4; }
  if grep -q '# slow' "$file"; then sleep 3141; fi
  module=$(printf '%s' "${file%.py}" | tr '/' '.')
  found=$(awk -v only="$only" -v module="$module" -v file="$file" '
    function done_with() {
      if (name != "" && (only == "" || only == name)) {
        if (bad) printf "<testcase classname=\"%s\" name=\"%s\" time=\"0.001\"><failure message=\"%s\">%s:%d: AssertionError</failure></testcase>\n", module, name, said, file, bad
        else printf "<testcase classname=\"%s\" name=\"%s\" time=\"0.001\" />\n", module, name
      }
      name = ""
    }
    /^def test/ { done_with(); name = $2; sub(/\(.*/, "", name); bad = 0; next }
    /^[^ \t]/ { done_with() }
    name != "" && /assert/ && /# fails/ { bad = NR; said = $0; sub(/^[ \t]*/, "", said); sub(/[ \t]*# fails.*/, "", said); gsub(/"/, "\\&quot;", said) }
    END { done_with() }' "$file")
  cases="$cases$found
"
done
failed=$(printf '%s' "$cases" | grep -c '<failure')
total=$(printf '%s' "$cases" | grep -c '<testcase')
if [ -n "$report" ]; then
  printf '<?xml version="1.0" encoding="utf-8"?><testsuites><testsuite name="pytest" tests="%s" failures="%s">%s</testsuite></testsuites>' "$total" "$failed" "$cases" > "$report"
fi
echo "=============== $failed failed, $((total - failed)) passed in 0.01s ==============="
[ "$failed" -eq 0 ] || exit 1
"##;

/// A task in a project of Python: one file of tests, the code it tests, and an environment that
/// is in the project's folder and not in git, so the task's own copy has none.
async fn started(sandbox: &Sandbox) -> (Arc<ae_core::tasks::Manager>, String, PathBuf) {
    let project_dir = git_project(sandbox);
    std::fs::create_dir_all(project_dir.join("tests")).unwrap();
    std::fs::create_dir_all(project_dir.join("app")).unwrap();
    std::fs::write(project_dir.join(FILE), TESTS).unwrap();
    std::fs::write(project_dir.join("app/calc.py"), "def add(a, b):\n    return a + b\n").unwrap();
    std::fs::write(project_dir.join("requirements.txt"), "fastapi\npytest\n").unwrap();
    std::fs::write(project_dir.join(".gitignore"), "venv/\n").unwrap();
    git(&project_dir, &["add", "."]);
    git(&project_dir, &["commit", "-qm", "Tests"]);
    std::fs::create_dir_all(project_dir.join("venv")).unwrap();
    std::fs::write(project_dir.join("venv/pyvenv.cfg"), "version = 3.12.1\n").unwrap();
    fake_tool(&project_dir.join("venv/bin"), "python", PYTHON);
    // The check "Unit tests pass" calls `pytest`, which only the environment has.
    fake_tool(&project_dir.join("venv/bin"), "pytest", "exec \"$(dirname \"$0\")/python\" -m pytest \"$@\"");

    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What do the tests say?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    (manager, task.row.id.clone(), PathBuf::from(&task.row.cwd))
}

/// Waits until the tests of the task are not running, and returns the state then.
async fn settled(manager: &ae_core::tasks::Manager, id: &str) -> Value {
    for _ in 0..800 {
        let state = manager.tests_state(id).unwrap();
        if state["run"]["state"] != "running" {
            return state;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the tests did not end");
}

/// Each test as "name state" with "(stale)" where the verdict is old, in the order they are listed.
fn brief(state: &Value) -> Vec<String> {
    state["tests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|test| {
            let stale = if test["stale"] == true { " (stale)" } else { "" };
            format!("{} {}{stale}", test["name"].as_str().unwrap(), test["state"].as_str().unwrap())
        })
        .collect()
}

/// Writes a file a little later than what was run before it, so the time it was written tells them apart.
fn write_later(file: &Path, text: &str) {
    std::thread::sleep(Duration::from_millis(30));
    std::fs::write(file, text).unwrap();
}

#[tokio::test]
async fn tests_are_found_run_one_by_one_and_their_verdicts_kept() {
    let sandbox = Sandbox::new("testrun");
    let (manager, id, root) = started(&sandbox).await;
    assert!(!root.join("venv").exists(), "the environment is the project's, not the task's");

    // The tests of the file, by the text alone; the text the editor holds goes before the file.
    let found = manager.tests_find(&id, FILE, None).unwrap();
    assert_eq!(found["runner"], "pytest");
    let lines: Vec<(&str, u64)> = found["tests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| (t["name"].as_str().unwrap(), t["line"].as_u64().unwrap()))
        .collect();
    assert_eq!(lines, [("test_demo", 4), ("test_fails", 8), ("test_more", 13)]);
    let typed = manager.tests_find(&id, FILE, Some("\n\ndef test_typed():\n    pass\n")).unwrap();
    assert_eq!(typed["tests"][0]["name"], "test_typed");
    assert_eq!(manager.tests_find(&id, "app/calc.py", None).unwrap()["runner"], Value::Null);
    assert_eq!(manager.tests_state(&id).unwrap()["runners"], json!(["pytest"]));

    // One test, by the runner's own way of naming it, with the Python of the project's environment.
    let mut windows = manager.subscribe();
    manager.tests_run(&id, Some(FILE), Some("test_fails"), false, false).unwrap();
    let state = settled(&manager, &id).await;
    let python = sandbox.project().join("venv/bin/python");
    let command = state["run"]["commands"][0].as_str().unwrap();
    assert!(
        command.starts_with(&format!("{} -m pytest tests/test_demo.py::test_fails --junitxml=", python.display())),
        "{command}"
    );
    assert_eq!((state["run"]["state"].as_str(), state["run"]["exitCode"].as_i64()), (Some("ended"), Some(1)));
    assert_eq!(state["run"]["wanted"], json!([{ "path": FILE, "name": "test_fails", "group": false }]));
    let tail = state["run"]["tail"].as_str().unwrap();
    assert!(tail.contains("1 failed, 0 passed"), "{tail}");
    assert!(
        tail.contains(&format!("with {}", sandbox.project().join("venv").display())),
        "the environment is on: {tail}"
    );
    assert_eq!(brief(&state), ["test_fails failed"]);
    let test = &state["tests"][0];
    assert_eq!(test["message"], "assert total == 4, \"sums are off\"");
    assert_eq!(
        (test["line"].as_u64(), test["failedAt"].as_u64(), test["testLine"].as_u64()),
        (Some(10), Some(10), Some(8))
    );
    assert_eq!(
        (test["path"].as_str(), test["runner"].as_str(), state["failed"].as_u64()),
        (Some(FILE), Some("pytest"), Some(1))
    );
    // The file pytest wrote for the core is not left behind, and the windows were told.
    assert_eq!(std::fs::read_dir(sandbox.data().join("tests")).unwrap().count(), 0);
    let told = std::iter::from_fn(|| windows.try_recv().ok()).filter(|m| m["event"] == "tests.changed").count();
    assert!(told >= 2, "told when it started and when it ended: {told}");

    // The file: every test of it, the failed one first.
    manager.tests_run(&id, Some(FILE), None, false, false).unwrap();
    let state = settled(&manager, &id).await;
    assert_eq!(brief(&state), ["test_fails failed", "test_demo passed", "test_more passed"]);

    // The code under test changes: every verdict is from before the change, and none is dropped.
    write_later(&root.join("app/calc.py"), "def add(a, b):\n    return b + a\n");
    manager.announce_review(&id, &["app/calc.py".to_string()]);
    let state = manager.tests_state(&id).unwrap();
    assert_eq!(brief(&state), ["test_fails failed (stale)", "test_demo passed (stale)", "test_more passed (stale)"]);
    assert_eq!(state["failed"], 1, "a failure that is old is still the last that is known");
    // A file that was only accepted in the review did not change: nothing gets old by that.
    manager.tests_run(&id, None, None, false, false).unwrap();
    let state = settled(&manager, &id).await;
    assert_eq!(state["run"]["all"], true);
    assert!(
        state["run"]["commands"][0].as_str().unwrap().contains("-m pytest --junitxml="),
        "{}",
        state["run"]["commands"]
    );
    assert_eq!(brief(&state), ["test_fails failed", "test_demo passed", "test_more passed"]);
    manager.announce_review(&id, &["app/calc.py".to_string()]);
    assert_eq!(
        brief(&manager.tests_state(&id).unwrap()),
        ["test_fails failed", "test_demo passed", "test_more passed"]
    );

    // The file of tests changes: its verdicts are old, a test that moved is where it is now, and
    // one that is no longer in the file is gone.
    write_later(&root.join(FILE), &format!("# A note.\n{}", TESTS.replace("def test_more", "def test_other")));
    let state = manager.tests_state(&id).unwrap();
    assert_eq!(brief(&state), ["test_fails failed (stale)", "test_demo passed (stale)"]);
    assert_eq!((state["tests"][0]["line"].as_u64(), state["tests"][0]["failedAt"].as_u64()), (Some(9), None));

    // Only the ones that failed: fixed, it passes, and nothing is failing.
    write_later(&root.join(FILE), &TESTS.replace("== 4, \"sums are off\"  # fails", "== 3"));
    manager.tests_run(&id, None, None, false, true).unwrap();
    let state = settled(&manager, &id).await;
    assert!(
        state["run"]["commands"][0].as_str().unwrap().contains("tests/test_demo.py::test_fails "),
        "{}",
        state["run"]
    );
    assert_eq!(brief(&state), ["test_demo passed (stale)", "test_fails passed"]);
    assert_eq!(state["failed"], 0);
    let refused = manager.tests_run(&id, None, None, false, true).unwrap_err();
    assert_eq!(format!("{refused:#}"), "No test is failing");

    // The file is gone, and so are its tests.
    std::fs::remove_file(root.join(FILE)).unwrap();
    assert_eq!(brief(&manager.tests_state(&id).unwrap()), Vec::<String>::new());
}

#[tokio::test]
async fn a_run_can_be_stopped_and_leaves_nothing_behind() {
    let sandbox = Sandbox::new("testrun-stop");
    let (manager, id, root) = started(&sandbox).await;
    std::fs::write(root.join(FILE), format!("# slow\n{TESTS}")).unwrap();
    manager.tests_run(&id, Some(FILE), None, false, false).unwrap();
    let sleeping = || {
        let found = std::process::Command::new("pgrep").args(["-f", "sleep 3141"]).output().unwrap();
        !String::from_utf8_lossy(&found.stdout).trim().is_empty()
    };
    for _ in 0..200 {
        if sleeping() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(sleeping(), "the stand-in is at work");
    assert_eq!(manager.tests_state(&id).unwrap()["run"]["state"], "running");
    let twice = manager.tests_run(&id, Some(FILE), None, false, false).unwrap_err();
    assert!(format!("{twice:#}").starts_with("Tests of this task are running already"), "{twice:#}");

    manager.tests_stop(&id).unwrap();
    for _ in 0..200 {
        if !sleeping() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(!sleeping(), "what the run started ended with it");
    let state = settled(&manager, &id).await;
    assert_eq!((state["run"]["state"].as_str(), state["run"]["exitCode"].as_i64()), (Some("stopped"), None));
    assert!(state["tests"].as_array().unwrap().is_empty(), "a stopped run gives no verdicts");
}

#[tokio::test]
async fn a_runner_that_cannot_tell_is_said_so_and_a_file_without_one_is_refused() {
    let sandbox = Sandbox::new("testrun-problem");
    let (manager, id, root) = started(&sandbox).await;
    // The Python of the environment has no pytest: it ends at once, and writes no file.
    fake_tool(&sandbox.project().join("venv/bin"), "python", "echo \"$0: No module named pytest\" >&2; exit 1");
    manager.tests_run(&id, Some(FILE), None, false, false).unwrap();
    let state = settled(&manager, &id).await;
    let problem = state["run"]["problem"].as_str().unwrap();
    assert!(problem.starts_with("pytest did not say how the tests went. The last it printed: "), "{problem}");
    assert!(problem.ends_with("No module named pytest"), "{problem}");
    assert!(state["tests"].as_array().unwrap().is_empty());

    std::fs::write(root.join("notes.test.js"), "it('is not run by anything', () => {});\n").unwrap();
    let refused = manager.tests_run(&id, Some("notes.test.js"), None, false, false).unwrap_err();
    assert_eq!(format!("{refused:#}"), "No runner of tests is known for notes.test.js");
    let missing = manager.tests_run(&id, Some("tests/test_none.py"), None, false, false).unwrap_err();
    assert_eq!(format!("{missing:#}"), "tests/test_none.py is not there to run. Save it first.");
    let outside = manager.tests_run(&id, Some("../elsewhere/test_x.py"), None, false, false).unwrap_err();
    assert_eq!(format!("{outside:#}"), "That path is outside the task's folder");
}

#[tokio::test]
async fn the_check_of_unit_tests_is_found_without_pyproject_and_runs_in_the_environment() {
    let sandbox = Sandbox::new("testrun-check");
    let (manager, id, _root) = started(&sandbox).await;
    let state = manager.checks_state(&id).unwrap();
    let test = state["checks"].as_array().unwrap().iter().find(|check| check["id"] == "test").expect("found");
    assert_eq!((test["command"].as_str(), test["from"].as_str()), (Some("pytest"), Some("requirements.txt")));

    manager.checks_run(&id, Some("test")).unwrap();
    let mut test = Value::Null;
    for _ in 0..800 {
        let state = manager.checks_state(&id).unwrap();
        test = state["checks"].as_array().unwrap().iter().find(|check| check["id"] == "test").unwrap().clone();
        if test["state"] != "running" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    // `pytest` is nowhere but in the environment, which is in the project's folder.
    let tail = test["tail"].as_str().unwrap();
    assert!(tail.contains("stand-in pytest in"), "{tail}");
    assert_eq!((test["state"].as_str(), test["exitCode"].as_i64()), (Some("failed"), Some(1)), "{tail}");
}

/// The real runners, where this machine has them: a test to run by hand, since a machine that
/// builds the editor need not have any of them. `cargo test -p ae-core --test testrun -- --ignored`.
/// The runners are started in a login shell, as for the user: what that shell finds is what is
/// tested. Vitest is the one of the interface's own packages, and needs a Node it starts under.
#[tokio::test]
#[ignore = "needs pytest for a Python on PATH, cargo and go, and for vitest a Node that the login shell finds and vitest starts under"]
async fn real_runners_tell_how_real_tests_went() {
    let sandbox = Sandbox::new("testrun-real");
    let project_dir = sandbox.project();
    let write = |path: &str, text: &str| {
        let file = project_dir.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    write("app/__init__.py", "");
    write("app/calc.py", "def add(a, b):\n    return a + b\n");
    write(
        FILE,
        &format!(
            "import pytest\n{TESTS}\n\nclass TestGroup:\n    @pytest.mark.parametrize(\"a\", [1, 2])\n    def test_each(self, a):\n        assert a == 1\n"
        ),
    );
    write("rs/Cargo.toml", "[package]\nname = \"demo\"\nversion = \"0.1.0\"\nedition = \"2021\"\n");
    write("rs/src/lib.rs", "pub mod calc;\n");
    write(
        "rs/src/calc.rs",
        "pub fn double(a: i32) -> i32 {\n    a * 2\n}\n\n#[cfg(test)]\nmod tests {\n    #[test]\n    fn doubles() {\n        assert_eq!(super::double(2), 4);\n    }\n\n    #[test]\n    fn doubles_wrong() {\n        assert_eq!(super::double(2), 5);\n    }\n}\n",
    );
    write("svc/go.mod", "module example.com/demo\n\ngo 1.21\n");
    write("svc/pkg/sum.go", "package pkg\n\nfunc Add(a, b int) int { return a + b }\n");
    write(
        "svc/pkg/sum_test.go",
        "package pkg\n\nimport \"testing\"\n\nfunc TestAdds(t *testing.T) {\n\tif Add(1, 2) != 3 {\n\t\tt.Fatal(\"off\")\n\t}\n}\n\nfunc TestAddsWrong(t *testing.T) {\n\tif Add(1, 2) != 4 {\n\t\tt.Errorf(\"sums are off: %d\", Add(1, 2))\n\t}\n}\n",
    );
    // An environment made by hand around a Python of this machine that has pytest: the first
    // `python3` a shell finds need not be one.
    let with_pytest = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .flat_map(|folder| [folder.join("python3"), folder.join("python")])
        .find(|python| {
            std::process::Command::new(python)
                .args(["-c", "import pytest"])
                .output()
                .is_ok_and(|done| done.status.success())
        })
        .expect("a Python with pytest is on PATH");
    let real = std::fs::canonicalize(&with_pytest).unwrap();
    write(
        "venv/pyvenv.cfg",
        &format!(
            "home = {}\ninclude-system-site-packages = true\nversion = 3.12.0\n",
            real.parent().unwrap().display()
        ),
    );
    std::fs::create_dir_all(project_dir.join("venv/bin")).unwrap();
    std::os::unix::fs::symlink(&real, project_dir.join("venv/bin/python")).unwrap();

    let manager = sandbox.manager();
    let project = manager.add_project(&project_dir.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What do the tests say?").await.unwrap();
    until(&mut events, &task.row.id, |e| state_is(e, "idle")).await;
    let id = task.row.id.clone();
    let long = |state: &Value| -> Vec<String> {
        state["tests"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                format!(
                    "{} {} {} at {} | {}",
                    t["path"].as_str().unwrap(),
                    t["name"].as_str().unwrap(),
                    t["state"].as_str().unwrap(),
                    t["line"],
                    t["message"].as_str().unwrap()
                )
            })
            .collect()
    };
    let settled_long = async |manager: &ae_core::tasks::Manager| {
        for _ in 0..2400 {
            let state = manager.tests_state(&id).unwrap();
            if state["run"]["state"] != "running" {
                return state;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the tests did not end");
    };

    // One test of each, the way its runner names it.
    manager.tests_run(&id, Some(FILE), Some("TestGroup::test_each"), false, false).unwrap();
    let state = settled_long(&manager).await;
    assert_eq!(
        long(&state),
        ["tests/test_demo.py TestGroup::test_each failed at 21 | [2]: assert 2 == 1"],
        "{}",
        state["run"]
    );
    manager.tests_run(&id, Some("rs/src/calc.rs"), Some("tests::doubles"), false, false).unwrap();
    let state = settled_long(&manager).await;
    assert_eq!(state["run"]["commands"], json!(["cargo test --lib -- calc::tests::doubles --exact"]));
    assert!(
        long(&state).contains(&"rs/src/calc.rs tests::doubles passed at 8 | ".to_string()),
        "{:?} {}",
        long(&state),
        state["run"]
    );
    manager.tests_run(&id, Some("svc/pkg/sum_test.go"), Some("TestAddsWrong"), false, false).unwrap();
    let state = settled_long(&manager).await;
    assert!(
        long(&state).contains(&"svc/pkg/sum_test.go TestAddsWrong failed at 13 | sums are off: 3".to_string()),
        "{:?} {}",
        long(&state),
        state["run"]
    );

    // Vitest, when this checkout has the interface's packages installed: they hold one.
    let packages = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../ui/node_modules");
    if packages.join(".bin/vitest").is_file() {
        write("web/package.json", r#"{ "name": "demo", "type": "module", "devDependencies": { "vitest": "*" } }"#);
        write("web/src/sum.test.ts", include_str!("fixtures/testrun/sum.test.ts"));
        write(
            "web/src/sum.ts",
            "export const sum = (a: number, b: number) => a + b;\nexport function boom(): never {\n  throw new Error('no good');\n}\n",
        );
        std::os::unix::fs::symlink(std::fs::canonicalize(&packages).unwrap(), project_dir.join("web/node_modules"))
            .unwrap();
        let file = "web/src/sum.test.ts";
        manager.tests_run(&id, Some(file), Some("sum > edge cases (odd)"), true, false).unwrap();
        let state = settled_long(&manager).await;
        let ran: Vec<String> = long(&state).into_iter().filter(|line| line.starts_with("web/")).collect();
        assert_eq!(
            ran,
            ["web/src/sum.test.ts sum > edge cases (odd) > throws deep failed at 19 | Error: no good"],
            "{}",
            state["run"]
        );
        manager.tests_run(&id, Some(file), Some("sum > adds %i and %i"), false, false).unwrap();
        let state = settled_long(&manager).await;
        let each = "web/src/sum.test.ts sum > adds %i and %i failed at 29 | adds 1 and 2: AssertionError: expected 3 to be 4 // Object.is equality";
        assert!(long(&state).contains(&each.to_string()), "{:?} {}", long(&state), state["run"]);
        manager.tests_run(&id, Some(file), None, false, false).unwrap();
        let state = settled_long(&manager).await;
        let ran: Vec<String> = long(&state).into_iter().filter(|line| line.starts_with("web/")).collect();
        assert_eq!(
            ran,
            [
                "web/src/sum.test.ts adds wrong failed at 9 | AssertionError: expected 3 to be 4 // Object.is equality",
                "web/src/sum.test.ts sum > edge cases (odd) > throws deep failed at 19 | Error: no good",
                each,
                "web/src/sum.test.ts adds passed at 4 | ",
                "web/src/sum.test.ts sum > is commutative passed at 13 | ",
                "web/src/sum.test.ts sum > edge cases (odd) > is skipped skipped at 21 | ",
                "web/src/sum.test.ts sum > edge cases (odd) > is to do skipped at 22 | ",
            ],
            "{}",
            state["run"]
        );
        // The rest of this test is about the other runners.
        std::fs::remove_dir_all(project_dir.join("web")).unwrap();
        assert!(!long(&manager.tests_state(&id).unwrap()).iter().any(|line| line.starts_with("web/")));
    }

    // Everything: each runner of the project in turn.
    manager.tests_run(&id, None, None, false, false).unwrap();
    let state = settled_long(&manager).await;
    assert_eq!(
        long(&state),
        [
            "rs/src/calc.rs tests::doubles_wrong failed at 14 | assertion `left == right` failed",
            "svc/pkg/sum_test.go TestAddsWrong failed at 13 | sums are off: 3",
            "tests/test_demo.py test_fails failed at 11 | AssertionError: sums are off",
            "tests/test_demo.py TestGroup::test_each failed at 21 | [2]: assert 2 == 1",
            "rs/src/calc.rs tests::doubles passed at 8 | ",
            "svc/pkg/sum_test.go TestAdds passed at 5 | ",
            "tests/test_demo.py test_demo passed at 5 | ",
            "tests/test_demo.py test_more passed at 14 | ",
        ],
        "{}",
        state["run"]
    );
}
