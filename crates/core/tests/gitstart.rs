//! Git started in a folder that had none, and a repository connected to a remote.
//!
//! Every repository here is in a sandbox, every remote is a bare repository next to it, and
//! GitHub is a script: nothing leaves this machine.

mod common;

use ae_core::byhand::Place;
use ae_core::gitops::Pick;
use common::*;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tokio::sync::broadcast::Receiver;

/// A folder without git that looks like a small Python project: code, an environment and what Python compiled.
fn plain_project(sandbox: &Sandbox) -> PathBuf {
    let project = sandbox.project();
    std::fs::create_dir_all(project.join("venv/lib")).unwrap();
    std::fs::write(project.join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    std::fs::write(project.join("venv/lib/site.py"), "x = 1\n").unwrap();
    std::fs::create_dir_all(project.join("__pycache__")).unwrap();
    std::fs::write(project.join("__pycache__/main.cpython-312.pyc"), [0u8, 1, 2]).unwrap();
    std::fs::write(project.join("main.py"), "print('one')\nprint('two')\n").unwrap();
    std::fs::write(project.join("notes.txt"), "to do\n").unwrap();
    project
}

/// Who commits in a sandbox, so that the tests pass on a machine where git knows nobody.
fn someone(repo: &Path) {
    git(repo, &["config", "user.name", "Test"]);
    git(repo, &["config", "user.email", "test@example.com"]);
}

/// Every event that is waiting, of all kinds: (name, data).
fn waiting(events: &mut Receiver<Value>) -> Vec<(String, Value)> {
    let mut seen = Vec::new();
    while let Ok(message) = events.try_recv() {
        seen.push((message["event"].as_str().unwrap_or_default().to_string(), message["data"].clone()));
    }
    seen
}

fn whole(paths: &[&str]) -> Vec<Pick> {
    paths.iter().map(|path| Pick { path: path.to_string(), changes: None }).collect()
}

fn paths_of(state: &ae_core::gitops::BranchState) -> Vec<String> {
    state.files.iter().map(|file| file.path.clone()).collect()
}

#[tokio::test]
async fn git_started_in_a_task_is_followed_by_everything_that_reads_git() {
    let sandbox = Sandbox::new("gitstart");
    let folder = plain_project(&sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&folder.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    // Somebody works by hand in the same folder: it is one folder, so both tasks get git.
    let by_hand = manager.open_by_hand(&project.id, "Tidy up", Place::Folder).await.unwrap();
    assert_eq!((task.row.branch.as_deref(), by_hand.row.branch.as_deref()), (None, None));

    // Before: nothing to commit, no checkpoints, and what starting git would do.
    let refused = manager.git_state(&id).unwrap_err().to_string();
    assert!(refused.contains("folder without git"), "{refused}");
    assert_eq!(manager.checkpoints(&id).unwrap()["git"], false);
    let before = manager.git_before_start(&id).unwrap();
    assert_eq!((before.refusal.as_deref(), before.has_ignore), (None, false));
    let offered: Vec<&str> = before.ignore.iter().map(|offer| offer.line.as_str()).collect();
    assert_eq!(offered, ["__pycache__/", "venv/"]);
    assert!(!folder.join(".git").exists(), "looking changes nothing");

    waiting(&mut events);
    let state = manager.git_start(&id, &["__pycache__/".into(), "venv/".into()]).unwrap();
    assert_eq!(state.branch.as_deref(), Some(before.branch.as_str()));
    assert!(state.no_commits && state.commits.is_empty(), "no commit is made for the user");
    assert_eq!((state.remote.as_deref(), state.remote_address.as_deref()), (None, None));
    assert_eq!(paths_of(&state), [".gitignore", "main.py", "notes.txt"], "the environment and the cache stay out");
    assert_eq!(std::fs::read_to_string(folder.join(".gitignore")).unwrap(), "__pycache__/\nvenv/\n");

    // Both tasks carry the branch from now on, and every interface is told.
    let told = waiting(&mut events);
    for task_id in [&id, &by_hand.row.id] {
        assert_eq!(manager.task(task_id).unwrap().row.branch.as_deref(), Some(before.branch.as_str()));
        assert!(
            told.iter().any(|(event, data)| event == "task.updated"
                && data["id"] == **task_id
                && data["branch"] == before.branch.as_str()),
            "the task is sent again with its branch: {told:?}"
        );
        assert!(
            told.iter().any(|(event, data)| event == "git.changed" && data["taskId"] == **task_id),
            "its git is read again: {told:?}"
        );
    }
    assert_eq!(manager.task(&id).unwrap().row.base_branch, None, "there is no branch it was started from");
    let history = manager.history(&id).unwrap();
    assert!(history.iter().any(|e| is(e, "git") && e["action"] == "started git in"), "the conversation says so");
    assert_eq!(paths_of(&manager.git_state(&by_hand.row.id).unwrap()), [".gitignore", "main.py", "notes.txt"]);

    // The files of the folder were not written in this task: none is somebody's change for being new to git.
    manager.sweep(&id, ae_core::marks::Author::You, &[]).unwrap();
    assert!(manager.changed_files(&id).unwrap().is_empty(), "nothing is marked before anything changed");
    // Nothing can be put back to a commit that is not there, so no file is removed by a revert.
    let no_revert = manager.git_revert(&id, "main.py", None).unwrap_err().to_string();
    assert!(no_revert.contains("no commit yet"), "{no_revert}");
    assert!(folder.join("main.py").is_file());

    // Checkpoints work from here on, and a rewind puts the files back.
    assert_eq!(manager.checkpoints(&id).unwrap()["git"], true);
    let point = manager.take_checkpoint(&id, "edit", "Before your edit by hand").unwrap().expect("a checkpoint");
    std::fs::write(folder.join("main.py"), "print('changed')\n").unwrap();
    manager.rewind(&id, point.n, false, false).unwrap();
    assert_eq!(std::fs::read_to_string(folder.join("main.py")).unwrap(), "print('one')\nprint('two')\n");

    // The first commit is the user's, made the way commits are always made.
    someone(&folder);
    let state = manager.git_commit(&id, "Start", &whole(&[".gitignore", "main.py"]), false, false).unwrap();
    assert!(!state.no_commits);
    assert_eq!(state.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["Start"]);
    assert_eq!(paths_of(&state), ["notes.txt"]);
    assert_eq!(git(&folder, &["ls-files"]), ".gitignore\nmain.py");
    // What those commits brought is shown, though the branch has no base: it is compared with nothing.
    let brought = manager.files_between(&id, "ahead").unwrap();
    let brought: Vec<&str> = brought["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
    assert_eq!(brought, [".gitignore", "main.py"]);
    // From now on a change is somebody's, by the last commit.
    std::fs::write(folder.join("main.py"), "print('one')\nprint('three')\n").unwrap();
    manager.sweep(&id, ae_core::marks::Author::You, &[]).unwrap();
    let changed = manager.changed_files(&id).unwrap();
    assert!(changed.iter().any(|file| file.path == "main.py" && file.your_lines == 1), "{changed:?}");
    // What the first commit left out was in the folder before git was: it is nobody's change either.
    assert_eq!(changed.len(), 1, "{changed:?}");
    manager.sweep(&by_hand.row.id, ae_core::marks::Author::You, &[]).unwrap();
    let theirs = manager.changed_files(&by_hand.row.id).unwrap();
    assert!(!theirs.iter().any(|file| file.path == "notes.txt"), "{theirs:?}");
    manager.git_revert(&id, "main.py", None).unwrap();
    assert_eq!(std::fs::read_to_string(folder.join("main.py")).unwrap(), "print('one')\nprint('two')\n");

    // A new task of the project now gets a working copy of its own on a branch, as in any git
    // project; the first task stays in the folder, on the branch the folder is on.
    let next = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    assert!(next.row.branch.as_deref().is_some_and(|branch| branch.starts_with("task/")), "{:?}", next.row.branch);
    assert_eq!(next.row.base_branch.as_deref(), Some(before.branch.as_str()));
    assert_ne!(next.row.cwd, folder.to_string_lossy());
    assert_eq!(manager.task(&id).unwrap().row.cwd, folder.to_string_lossy());
    until(&mut events, &next.row.id, |e| state_is(e, "idle")).await;
    manager.stop_all().await;
}

#[tokio::test]
async fn git_started_in_a_terminal_is_noticed_and_a_task_in_the_folder_follows_its_branch() {
    let sandbox = Sandbox::new("gitstart-terminal");
    let folder = plain_project(&sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&folder.to_string_lossy(), None).unwrap();
    let mut events = manager.subscribe();
    let task = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    let id = task.row.id.clone();
    until(&mut events, &id, |e| state_is(e, "idle")).await;
    assert!(manager.git_state(&id).is_err());

    git(&folder, &["init", "-q", "-b", "trunk"]);
    let state = manager.git_state(&id).unwrap();
    assert_eq!(state.branch.as_deref(), Some("trunk"));
    assert_eq!(manager.task(&id).unwrap().row.branch.as_deref(), Some("trunk"));
    // Asked to start it again, the editor only follows: nothing is made twice, nothing is written.
    let again = manager.git_start(&id, &["venv/".into()]).unwrap();
    assert_eq!(again.branch.as_deref(), Some("trunk"));
    assert!(!folder.join(".gitignore").exists());

    // The folder is the user's, and so is its branch: one changed in a terminal is the task's from then on.
    git(&folder, &["checkout", "-q", "-b", "feature"]);
    assert_eq!(manager.git_state(&id).unwrap().branch.as_deref(), Some("feature"));
    assert_eq!(manager.task(&id).unwrap().row.branch.as_deref(), Some("feature"));

    // A task made before the first commit works in the folder too, and has git from its first look.
    let second = manager.create(&project.id, "mock", "What does the limiter do?").await.unwrap();
    assert_eq!((second.row.branch.as_deref(), second.row.cwd.as_str()), (None, folder.to_string_lossy().as_ref()));
    assert_eq!(manager.git_state(&second.row.id).unwrap().branch.as_deref(), Some("feature"));
    until(&mut events, &second.row.id, |e| state_is(e, "idle")).await;
    manager.stop_all().await;
}

#[tokio::test]
async fn a_folder_inside_a_repository_gets_no_repository_of_its_own() {
    let sandbox = Sandbox::new("gitstart-nested");
    // The repository is the sandbox itself, without a commit: the project is a folder inside it.
    git(&sandbox.0, &["init", "-q"]);
    let folder = plain_project(&sandbox);
    let manager = sandbox.manager();
    let project = manager.add_project(&folder.to_string_lossy(), None).unwrap();
    let task = manager.open_by_hand(&project.id, "Look around", Place::Folder).await.unwrap();
    assert_eq!(task.row.branch, None);

    let before = manager.git_before_start(&task.row.id).unwrap();
    assert_eq!(before.holder.as_deref(), Some(sandbox.0.to_string_lossy().as_ref()));
    assert!(before.refusal.is_some_and(|why| why.contains("holds it")));
    let refused = manager.git_start(&task.row.id, &[]).unwrap_err().to_string();
    assert!(refused.contains(&format!("{} holds it", sandbox.0.display())), "{refused}");
    assert!(!folder.join(".git").exists());
    assert_eq!(manager.task(&task.row.id).unwrap().row.branch, None);
}

#[tokio::test]
async fn a_remote_is_connected_and_the_first_push_goes_the_usual_way() {
    let sandbox = Sandbox::new("gitstart-remote");
    let folder = plain_project(&sandbox);
    let bare = sandbox.0.join("remote.git");
    git(&sandbox.0, &["init", "-q", "--bare", &bare.to_string_lossy()]);
    let address = bare.to_string_lossy().into_owned();
    let manager = sandbox.manager();
    let project = manager.add_project(&folder.to_string_lossy(), None).unwrap();
    let task = manager.open_by_hand(&project.id, "Publish it", Place::Folder).await.unwrap();
    let id = task.row.id.clone();

    // Without git there is nothing to connect.
    assert!(manager.git_remote(&id).is_err());
    let started = manager.git_start(&id, &["__pycache__/".into(), "venv/".into()]).unwrap();
    let branch = started.branch.clone().unwrap();
    someone(&folder);
    manager.git_commit(&id, "Start", &whole(&[".gitignore", "main.py", "notes.txt"]), false, false).unwrap();

    // No remote yet: pushing says where to go, and no tool for GitHub means GitHub is not offered.
    let no_remote = manager.git_push(&id).unwrap_err().to_string();
    assert!(no_remote.contains("Connect a remote repository"), "{no_remote}");
    let remote = manager.git_remote(&id).unwrap();
    assert_eq!((&remote["address"], &remote["github"]), (&Value::Null, &Value::Bool(false)));
    assert_eq!(remote["suggestedName"], "project");

    // The address is checked: shape first, with secrets refused before anything is run…
    let secret = manager.git_check_remote(&id, "https://me:hunter2@example.com/a/b.git").unwrap_err().to_string();
    assert!(secret.contains("password or a token") && !secret.contains("hunter2"), "{secret}");
    assert!(manager.git_connect_remote(&id, "--upload-pack=evil", false).is_err());
    // …then whether it answers.
    let found = manager.git_check_remote(&id, &address).unwrap();
    assert_eq!(found.found, "empty");

    let mut events = manager.subscribe();
    let state = manager.git_connect_remote(&id, &address, false).unwrap();
    assert_eq!((state.remote.as_deref(), state.remote_address.as_deref()), (Some("origin"), Some(address.as_str())));
    assert_eq!(state.not_pushed, 1, "nothing is pushed by connecting");
    assert!(git(&bare, &["branch", "--list"]).is_empty());
    assert!(waiting(&mut events).iter().any(|(event, data)| event == "git.changed" && data["taskId"] == id.as_str()));
    assert_eq!(manager.git_remote(&id).unwrap()["address"], address.as_str());

    // The first push of the new branch, through the push that was always there.
    manager.git_push(&id).unwrap();
    assert_eq!(git(&bare, &["rev-parse", &branch]), git(&folder, &["rev-parse", "HEAD"]));
    assert_eq!(
        git(&folder, &["rev-parse", "--abbrev-ref", &format!("{branch}@{{upstream}}")]),
        format!("origin/{branch}")
    );
    let state = manager.git_state(&id).unwrap();
    assert_eq!(state.not_pushed, 0);
    assert!(state.commits.iter().all(|commit| commit.pushed));
    // What is pushed is shown as well, compared with the nothing before the first commit.
    assert_eq!(manager.files_between(&id, "pushed").unwrap()["files"].as_array().unwrap().len(), 3);

    // Another address is not taken without being asked for.
    let other = sandbox.0.join("other.git");
    git(&sandbox.0, &["init", "-q", "--bare", &other.to_string_lossy()]);
    let other = other.to_string_lossy().into_owned();
    let refused = manager.git_connect_remote(&id, &other, false).unwrap_err().to_string();
    assert!(refused.contains("connected already") && refused.contains(&address), "{refused}");
    let state = manager.git_connect_remote(&id, &other, true).unwrap();
    assert_eq!(state.remote_address.as_deref(), Some(other.as_str()));
    assert_eq!(state.not_pushed, 1, "the new remote was never pushed to");
}

#[cfg(unix)]
fn hosts_with_gh(sandbox: &Sandbox, script: &str) -> ae_core::hosts::Hosts {
    use ae_core::hosts::Hosts;
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    let gh = fake_tool(&sandbox.0.join("tools"), "gh", script);
    Hosts::with(gh, missing.clone(), missing, "http://127.0.0.1:9/graphql".into())
}

#[cfg(unix)]
#[tokio::test]
async fn a_repository_is_made_on_github_only_when_asked_and_connected_without_a_push() {
    let sandbox = Sandbox::new("gitstart-github");
    let folder = plain_project(&sandbox);
    // The stand-in for `gh`: signed in, makes a repository under "me", and keeps what it was called with.
    let script = r#"here="$(cd "$(dirname "$0")" && pwd)"
echo "$@" >> "$here/calls.log"
case "$1 $2" in
  "auth status") exit 0 ;;
  "repo create")
    if [ "$3" = "taken" ]; then echo "GraphQL: Name already exists on this account (createRepository)" >&2; exit 1; fi
    echo "https://github.com/me/$3" ;;
  "config get") echo "ssh" ;;
  *) exit 2 ;;
esac"#;
    let manager = sandbox.manager_with(hosts_with_gh(&sandbox, script));
    let project = manager.add_project(&folder.to_string_lossy(), None).unwrap();
    let task = manager.open_by_hand(&project.id, "Publish it", Place::Folder).await.unwrap();
    let id = task.row.id.clone();
    manager.git_start(&id, &[]).unwrap();
    let calls = || std::fs::read_to_string(sandbox.0.join("tools/calls.log")).unwrap_or_default();

    // Signed in with the tool the editor already uses for GitHub: making a repository is offered.
    let remote = manager.git_remote(&id).unwrap();
    assert_eq!((&remote["github"], &remote["address"]), (&Value::Bool(true), &Value::Null));
    assert!(!calls().contains("repo create"), "looking makes nothing");

    // A name GitHub would not take is refused here; one that is taken there is said in GitHub's words.
    assert!(manager.git_create_on_github(&id, "my shop", true).is_err());
    let taken = manager.git_create_on_github(&id, "taken", true).unwrap_err().to_string();
    assert!(taken.contains("GitHub did not make the repository") && taken.contains("Name already exists"), "{taken}");
    assert_eq!(manager.git_remote(&id).unwrap()["address"], Value::Null);

    let state = manager.git_create_on_github(&id, "shop", true).unwrap();
    assert!(calls().contains("repo create shop --private"), "{}", calls());
    // The way git reaches GitHub is the one the tool is set to.
    assert_eq!(state.remote_address.as_deref(), Some("git@github.com:me/shop.git"));
    assert_eq!(git(&folder, &["config", "--get", "remote.origin.url"]), "git@github.com:me/shop.git");
    // Connected already: a second repository is not made on top of it.
    let again = manager.git_create_on_github(&id, "shop-two", false).unwrap_err().to_string();
    assert!(again.contains("connected already"), "{again}");
    assert!(!calls().contains("shop-two"));
    assert!(!calls().contains("push"), "nothing is pushed: {}", calls());
}
