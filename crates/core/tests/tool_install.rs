//! A missing `gh` or `glab` is installed from the app with the press of a button, and a tool that is
//! there but cannot be started is not called missing.
//!
//! Homebrew is a stand-in script: it "installs" a tool by writing one where the core looks for it.
#![cfg(unix)]

mod common;

use ae_core::hosts::Hosts;
use ae_core::server::{AppState, dispatch};
use common::*;
use serde_json::json;
use std::path::PathBuf;

const NO_LINEAR: &str = "http://127.0.0.1:9/graphql";

/// A GitLab project, for the issues list to ask `glab` about.
fn gitlab_project(sandbox: &Sandbox) -> PathBuf {
    let repo = git_project(sandbox);
    git(&repo, &["remote", "add", "origin", "https://gitlab.com/group/shop.git"]);
    repo
}

#[tokio::test]
async fn a_missing_glab_is_installed_with_homebrew_and_then_found() {
    let sandbox = Sandbox::new("install-glab");
    let tools = sandbox.0.join("tools");
    let glab = tools.join("glab");
    // Installing writes a glab that is signed in and knows no issues.
    let brew = fake_tool(
        &tools,
        "brew",
        &format!(
            "echo \"$@ $HOMEBREW_NO_AUTO_UPDATE\" >> \"$(dirname \"$0\")/brew.log\"\n\
             printf '#!/bin/sh\\necho \"[]\"\\n' > '{glab}'\nchmod +x '{glab}'\n",
            glab = glab.display()
        ),
    );
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    let hosts = Hosts::with(missing.clone(), glab.clone(), missing, NO_LINEAR.into()).installing_with(brew);
    let state = AppState::new(sandbox.manager_with(hosts));
    state.manager.add_project(&gitlab_project(&sandbox).to_string_lossy(), None).unwrap();

    let listed = dispatch(&state, "issues.list", &json!({})).await.unwrap();
    assert_eq!(
        listed["projects"][0]["problem"],
        "The `glab` command was not found. Install it to work with GitLab from here."
    );

    let mut events = state.manager.subscribe();
    dispatch(&state, "tools.install", &json!({ "tool": "glab" })).await.unwrap();
    assert_eq!(std::fs::read_to_string(tools.join("brew.log")).unwrap(), "install glab 1\n");
    let told = events.try_recv().expect("the windows are told the tool is there now");
    assert_eq!((told["event"].as_str(), told["data"]["tool"].as_str()), (Some("tools.changed"), Some("glab")));

    let status = dispatch(&state, "integrations.status", &json!({})).await.unwrap();
    assert_eq!(status["gitlab"]["installed"], true);
    let listed = dispatch(&state, "issues.list", &json!({})).await.unwrap();
    assert_eq!(listed["projects"][0]["problem"], serde_json::Value::Null);
}

#[tokio::test]
async fn what_homebrew_says_when_it_cannot_install_is_shown_with_where_to_install_by_hand() {
    let sandbox = Sandbox::new("install-glab-fails");
    let tools = sandbox.0.join("tools");
    let brew =
        fake_tool(&tools, "brew", "echo '==> Fetching glab' ; echo 'Error: glab: no bottle available!' >&2 ; exit 1\n");
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    let hosts = Hosts::with(missing.clone(), tools.join("glab"), missing, NO_LINEAR.into()).installing_with(brew);
    let state = AppState::new(sandbox.manager_with(hosts));

    let error = dispatch(&state, "tools.install", &json!({ "tool": "glab" })).await.unwrap_err().to_string();
    assert_eq!(
        error,
        "Homebrew could not install `glab`: ==> Fetching glab Error: glab: no bottle available!. \
         Install `glab` as https://gitlab.com/gitlab-org/cli#installation says, then press Look again."
    );
}

#[tokio::test]
async fn without_homebrew_the_page_to_install_from_is_named() {
    let sandbox = Sandbox::new("install-no-brew");
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    // A test core has nothing to install with.
    let state =
        AppState::new(sandbox.manager_with(Hosts::with(missing.clone(), missing.clone(), missing, NO_LINEAR.into())));
    let error = dispatch(&state, "tools.install", &json!({ "tool": "gh" })).await.unwrap_err().to_string();
    assert_eq!(
        error,
        "Homebrew is not on this computer, so `gh` cannot be installed from here. \
         Install `gh` as https://cli.github.com says, then press Look again."
    );
    let error = dispatch(&state, "tools.install", &json!({ "tool": "rm" })).await.unwrap_err().to_string();
    assert_eq!(error, "`rm` is not a tool this app installs");
}

#[tokio::test]
async fn a_tool_that_is_there_but_cannot_be_started_is_not_called_missing() {
    let sandbox = Sandbox::new("glab-not-runnable");
    let tools = sandbox.0.join("tools");
    std::fs::create_dir_all(&tools).unwrap();
    // There, but not a program anyone may run.
    let glab = tools.join("glab");
    std::fs::write(&glab, "#!/bin/sh\necho '[]'\n").unwrap();
    let missing = PathBuf::from("/nonexistent/ae-test/tool");
    let hosts = Hosts::with(missing.clone(), glab.clone(), missing, NO_LINEAR.into());
    let state = AppState::new(sandbox.manager_with(hosts));
    state.manager.add_project(&gitlab_project(&sandbox).to_string_lossy(), None).unwrap();

    let listed = dispatch(&state, "issues.list", &json!({})).await.unwrap();
    let problem = listed["projects"][0]["problem"].as_str().unwrap();
    assert!(problem.starts_with(&format!("`glab` is at {} but could not be started: ", glab.display())), "{problem}");
}
