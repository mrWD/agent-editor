//! Starting git in a folder that had none, and connecting a repository to a remote.
//!
//! Both are things a person does once for a project, usually in a terminal and
//! usually after looking something up. Here each is one press, with what will
//! happen said first:
//!
//! - `git init` in the task's folder, and a `.gitignore` made from what is in the
//!   folder and does not belong in a commit. No commit is made: the Changes view
//!   shows everything as not committed, and the first commit is the user's.
//! - an address checked and added as `origin`. Nothing is pushed by that.
//!
//! An address is checked before it is used: its shape first, then whether it
//! answers. One with a password or a token in it is refused, so that no secret
//! lands in `.git/config`, in a log or in an event. Git is never allowed to
//! stop and ask, and a remote that does not answer is given up on after a while.
//!
//! Everything here blocks and may use the network. Call it from `spawn_blocking`.

use crate::gitops;
use crate::hosts::HostKind;
use crate::tasks::Manager;
use anyhow::{Context, Result, anyhow, bail};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Output, Stdio};
use std::time::{Duration, Instant};

/// How long a remote may take to answer when its address is checked.
const ANSWER_PATIENCE: Duration = Duration::from_secs(20);
/// How deep the folder is looked into for what a `.gitignore` should name.
const LOOK_DEPTH: usize = 4;
/// How many entries are looked at for that, at most: the look must stay quick in a huge folder.
const LOOK_ENTRIES: usize = 20_000;

// ---------- what should stay out of git ----------

/// One line offered for a new `.gitignore`, with why.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IgnoreOffer {
    pub line: String,
    pub why: String,
}

/// A folder programs fill and nobody commits, by the same signs the tree goes by (`watch.rs`).
fn heavy_kind(dir: &Path) -> Option<&'static str> {
    if dir.file_name().is_some_and(|name| name == "node_modules") {
        Some("the packages npm installed")
    } else if dir.join("pyvenv.cfg").is_file() {
        Some("a Python environment")
    } else if dir.join("CACHEDIR.TAG").is_file() {
        Some("a cache a tool fills")
    } else {
        None
    }
}

/// Files named like `.env` that hold the real values, not the examples that are meant to be shared.
fn is_secret_env(name: &str) -> bool {
    let shared = ["example", "sample", "template", "dist", "defaults"];
    name == ".env" || name.strip_prefix(".env.").is_some_and(|rest| !shared.iter().any(|word| rest.contains(word)))
}

/// What is in the folder now and should not be committed, as lines for a `.gitignore`.
/// Only what is really there is offered: nothing is guessed from the kind of project.
pub fn ignore_offers(root: &Path) -> Vec<IgnoreOffer> {
    // Keyed by line, so that ten `__pycache__` folders are one offer; a BTreeMap keeps the order steady.
    let mut found: BTreeMap<String, &'static str> = BTreeMap::new();
    let mut waiting: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];
    let mut looked = 0usize;
    while let Some((dir, depth)) = waiting.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            looked += 1;
            if looked > LOOK_ENTRIES {
                break;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let path = entry.path();
            let Ok(kind) = entry.file_type() else { continue };
            let inside = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
            if kind.is_dir() {
                if name == ".git" {
                    continue;
                }
                if name == "__pycache__" {
                    found.insert("__pycache__/".into(), "what Python compiled, made again on every run");
                } else if name == "node_modules" {
                    found.insert("node_modules/".into(), "the packages npm installed");
                } else if let Some(why) = heavy_kind(&path) {
                    // A name alone matches at any depth; a path with a folder in it only there.
                    found.insert(format!("{inside}/"), why);
                } else if depth + 1 < LOOK_DEPTH {
                    waiting.push((path, depth + 1));
                }
            } else if is_secret_env(&name) {
                found.insert(name, "may hold passwords and keys");
            } else if name == ".DS_Store" {
                found.insert(".DS_Store".into(), "the Finder's notes about a folder");
            }
        }
    }
    found.into_iter().map(|(line, why)| IgnoreOffer { line, why: why.to_string() }).collect()
}

// ---------- starting git ----------

/// What starting git in a folder would do, said before it is done.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Before {
    pub folder: String,
    /// The branch the first commit will be on.
    pub branch: String,
    /// Why git cannot be started here and what to do about it. `None` when it can.
    pub refusal: Option<String>,
    /// The folder of the repository this folder is inside already.
    pub holder: Option<String>,
    /// The folder has a `.gitignore` of its own. It is left exactly as it is.
    pub has_ignore: bool,
    /// What a new `.gitignore` could hold. Empty when the folder has one, or nothing of the kind.
    pub ignore: Vec<IgnoreOffer>,
}

/// The top folder of the repository `dir` is in, when it is in one.
pub fn holder_of(dir: &Path) -> Option<PathBuf> {
    let top = gitops::git(dir, &["rev-parse", "--show-toplevel"]).ok()?;
    let top = top.trim();
    if top.is_empty() {
        return None;
    }
    Some(crate::paths::real_path(Path::new(top)).unwrap_or_else(|_| PathBuf::from(top)))
}

fn same_folder(one: &Path, other: &Path) -> bool {
    match (crate::paths::real_path(one), crate::paths::real_path(other)) {
        (Ok(one), Ok(other)) => one == other,
        _ => one == other,
    }
}

/// The branch `dir` is on when it is the top folder of a repository: one that was started
/// here, in the editor or in a terminal. `None` for a folder that is only somewhere inside one.
pub fn repository_here(dir: &Path) -> Option<String> {
    // Looked at on every reading of a task without git, so the cheap sign comes first.
    if !dir.join(".git").exists() {
        return None;
    }
    let top = holder_of(dir)?;
    if !same_folder(&top, dir) {
        return None;
    }
    gitops::current_branch(dir)
}

/// The name a first branch gets: what the user's git is set to, `main` when nothing is set.
fn first_branch(dir: &Path) -> (String, bool) {
    let set = gitops::git(dir, &["config", "--get", "init.defaultBranch"]).unwrap_or_default();
    let set = set.trim();
    if set.is_empty() { ("main".to_string(), false) } else { (set.to_string(), true) }
}

#[cfg(unix)]
fn writable(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else { return false };
    // Asked of the system, which knows about owners, groups and read-only disks alike.
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

#[cfg(not(unix))]
fn writable(dir: &Path) -> bool {
    !std::fs::metadata(dir).is_ok_and(|meta| meta.permissions().readonly())
}

fn not_installed() -> String {
    "Git is not installed on this computer, so it cannot be started here. Install it (on a Mac: run \
     `xcode-select --install` in a terminal), then come back."
        .to_string()
}

fn inside_another(holder: &Path) -> String {
    format!(
        "This folder is already inside a git repository: {} holds it. A second repository is not started inside \
         that one from here. Add {} as a project to commit what is here; or, if you do want a repository of its \
         own in this folder, run `git init` here in a terminal, and the editor follows.",
        holder.display(),
        holder.display()
    )
}

fn not_writable(dir: &Path) -> String {
    format!(
        "The editor may not write into {}, so git cannot be started here. Check who may write into the folder, \
         then try again.",
        dir.display()
    )
}

/// Looks at a folder and says what starting git in it would do. Nothing is changed.
pub fn before(dir: &Path) -> Before {
    let mut said = Before {
        folder: dir.to_string_lossy().into_owned(),
        branch: "main".into(),
        refusal: None,
        holder: None,
        has_ignore: dir.join(".gitignore").exists(),
        ignore: Vec::new(),
    };
    if which::which("git").is_err() {
        said.refusal = Some(not_installed());
        return said;
    }
    said.branch = first_branch(dir).0;
    if let Some(holder) = holder_of(dir) {
        said.holder = Some(holder.to_string_lossy().into_owned());
        if !same_folder(&holder, dir) {
            said.refusal = Some(inside_another(&holder));
            return said;
        }
        // The folder is a repository already: starting it again changes nothing, and the task is told so.
        said.branch = gitops::current_branch(dir).unwrap_or(said.branch);
        return said;
    }
    if !writable(dir) {
        said.refusal = Some(not_writable(dir));
        return said;
    }
    if !said.has_ignore {
        said.ignore = ignore_offers(dir);
    }
    said
}

/// What starting git did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Started {
    pub branch: String,
    /// The lines of the `.gitignore` that was written. Empty when none was.
    pub ignored: Vec<String>,
}

/// Runs `git init` in `dir` and writes a `.gitignore` with `lines`, when the folder has none.
/// Of `lines` only those are written that the folder really gives a reason for. No commit is made.
pub fn start(dir: &Path, lines: &[String]) -> Result<Started> {
    let looked = before(dir);
    if let Some(refusal) = looked.refusal {
        bail!("{refusal}");
    }
    if looked.holder.is_some() {
        bail!("Git is started in this folder already.");
    }
    let (branch, set) = first_branch(dir);
    // What the user's git is set to is left to git; only when nothing is set is the name given here,
    // because git's own choice for that case is not `main` everywhere.
    let mut args = vec!["init", "-q"];
    let named = format!("--initial-branch={branch}");
    if !set {
        args.push(&named);
    }
    if let Err(error) = gitops::git(dir, &args) {
        let said = error.to_string();
        if said.contains("Is it installed?") {
            bail!("{}", not_installed());
        }
        if said.contains("Permission denied") || said.contains("Read-only file system") {
            bail!("{}", not_writable(dir));
        }
        bail!("Git could not be started in {}: {said}", dir.display());
    }
    let branch = gitops::current_branch(dir).unwrap_or(branch);

    // Only what was offered is written, and only into a file that is not there: an existing
    // `.gitignore` is the user's and is never touched.
    let wanted: Vec<String> =
        looked.ignore.iter().map(|offer| offer.line.clone()).filter(|line| lines.contains(line)).collect();
    let mut ignored = Vec::new();
    if !wanted.is_empty() {
        let text = wanted.iter().map(|line| format!("{line}\n")).collect::<String>();
        let file = std::fs::File::options().write(true).create_new(true).open(dir.join(".gitignore"));
        match file.and_then(|mut file| std::io::Write::write_all(&mut file, text.as_bytes())) {
            Ok(()) => ignored = wanted,
            Err(error) => bail!(
                "Git was started in {}, but its .gitignore could not be written: {error}. Write it by hand before \
                 the first commit.",
                dir.display()
            ),
        }
    }
    Ok(Started { branch, ignored })
}

// ---------- the address of a remote ----------

const SHAPES: &str = "An address looks like `https://host/owner/name.git`, `ssh://git@host/owner/name.git` or \
                      `git@host:owner/name.git`.";

const NO_SECRETS: &str = "This address has a password or a token in it. It would be written into .git/config as it \
                          is, for anyone who reads the folder. Leave it out of the address and let git sign in by \
                          itself: with a credential helper for https, or with an SSH key.";

/// Whether the name before the `@` of an https address is a token and not a person's name.
fn looks_like_a_token(user: &str) -> bool {
    let prefixes =
        ["ghp_", "gho_", "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "gldt-", "glrt-", "x-access-token"];
    prefixes.iter().any(|prefix| user.to_lowercase().starts_with(prefix)) || user.len() >= 20
}

/// The name, the password and the host of `user:password@host:port`.
fn authority_parts(authority: &str) -> (Option<&str>, Option<&str>, &str) {
    match authority.rsplit_once('@') {
        Some((who, host)) => match who.split_once(':') {
            Some((user, password)) => (Some(user), Some(password), host),
            None => (Some(who), None, host),
        },
        None => (None, None, authority),
    }
}

/// Checks the shape of an address and returns it trimmed. Nothing is asked of anyone.
///
/// Taken: `https://`, `http://`, `ssh://`, `git://` and `file://` addresses, the short form
/// `user@host:path`, and a folder on this computer by its full path. Refused: anything git could
/// read as an option or as a command to run, and anything that carries a secret.
pub fn checked_address(text: &str) -> Result<String> {
    let address = text.trim();
    if address.is_empty() {
        bail!("Give the address of the repository. {SHAPES}");
    }
    if address.starts_with('-') {
        bail!("An address cannot start with a dash: git would read it as an option. {SHAPES}");
    }
    if address.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!("An address has no spaces in it. {SHAPES}");
    }
    // `ext::…` and the like tell git to run a program. No address a person means looks like that.
    if address.contains("::") {
        bail!("This does not read as the address of a repository. {SHAPES}");
    }
    if let Some((scheme, rest)) = address.split_once("://") {
        let scheme = scheme.to_lowercase();
        if scheme == "file" {
            if !rest.starts_with('/') {
                bail!("A folder on this computer is given by its full path, such as `file:///Users/me/repo.git`.");
            }
            return Ok(address.to_string());
        }
        if !["https", "http", "ssh", "git"].contains(&scheme.as_str()) {
            bail!("Git is not reached over `{scheme}://` from here. {SHAPES}");
        }
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let (user, password, host) = authority_parts(authority);
        if password.is_some_and(|password| !password.is_empty()) {
            bail!("{NO_SECRETS}");
        }
        if scheme.starts_with("http") && user.is_some_and(looks_like_a_token) {
            bail!("{NO_SECRETS}");
        }
        if host.is_empty() || host.starts_with('-') || user.is_some_and(|user| user.starts_with('-')) {
            bail!("This address names no server. {SHAPES}");
        }
        if path.trim_matches('/').is_empty() {
            bail!("This address names a server but no repository on it. {SHAPES}");
        }
        return Ok(address.to_string());
    }
    if Path::new(address).is_absolute() {
        return Ok(address.to_string());
    }
    // The short form of ssh: `user@host:path`. The colon comes before any slash.
    if let Some((left, path)) = address.split_once(':')
        && !left.contains('/')
        && !left.is_empty()
    {
        let (user, _, host) = authority_parts(left);
        if host.is_empty() || host.starts_with('-') || user.is_some_and(|user| user.starts_with('-')) {
            bail!("This address names no server. {SHAPES}");
        }
        if path.trim_matches('/').is_empty() {
            bail!("This address names a server but no repository on it. {SHAPES}");
        }
        return Ok(address.to_string());
    }
    bail!("This does not read as the address of a repository. {SHAPES}");
}

/// An address as it may be shown, logged and sent in events: a password is taken out, and so is
/// the name before the host of an https address, which is where tokens are put.
pub fn without_secrets(address: &str) -> String {
    let Some((scheme, rest)) = address.split_once("://") else { return address.to_string() };
    let (authority, path) = match rest.split_once('/') {
        Some((authority, path)) => (authority, format!("/{path}")),
        None => (rest, String::new()),
    };
    let (user, _, host) = authority_parts(authority);
    let keeps_name = !scheme.to_lowercase().starts_with("http");
    match user.filter(|user| keeps_name && !user.is_empty()) {
        Some(user) => format!("{scheme}://{user}@{host}{path}"),
        None => format!("{scheme}://{host}{path}"),
    }
}

// ---------- asking a remote whether it is there ----------

/// What was found at an address.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    /// "empty", "commits", "unreachable" or "signIn".
    pub found: &'static str,
    /// What that means, in a sentence or two for the user.
    pub says: String,
    /// The branches the repository has there.
    pub branches: Vec<String>,
}

/// Runs a command and gives up on it after `limit`. `None` when it did not end in time.
/// The output is read while it runs: a program that prints a lot must not wait for a reader.
fn run_within(mut command: std::process::Command, limit: Duration) -> Result<Option<Output>> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    {
        // A group of its own: git starts ssh or a helper for https, and giving up means all of them.
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    let mut child = command.spawn().context("Could not run git. Is it installed?")?;
    let read = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut bytes = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut bytes);
            }
            bytes
        })
    };
    let out = read(child.stdout.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let err = read(child.stderr.take().map(|pipe| Box::new(pipe) as Box<dyn Read + Send>));
    let started = Instant::now();
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break Some(status);
        }
        if started.elapsed() >= limit {
            #[cfg(unix)]
            unsafe {
                libc::killpg(child.id() as libc::pid_t, libc::SIGKILL);
            }
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let (stdout, stderr) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
    Ok(status.map(|status| Output { status, stdout, stderr }))
}

/// Git set up to ask a remote and never a person: no prompt in a terminal, no window of a
/// credential helper, no question from ssh, and no waiting on a server that says nothing.
fn asking(root: &Path) -> std::process::Command {
    let mut command = gitops::command(root);
    command
        .args(["-c", "credential.interactive=false", "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=15"])
        // Set and empty: git then has no program to ask with, whatever the user's setup names.
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes -o ConnectTimeout=10");
    command
}

/// What git said, without anything that could be a secret: an address in it is shown the safe way.
fn said_safely(words: &str, address: &str) -> String {
    let words = words.replace(address, &without_secrets(address));
    let words = words.lines().map(str::trim).filter(|line| !line.is_empty()).collect::<Vec<_>>().join(" ");
    words.chars().take(300).collect()
}

fn listed(names: &[String]) -> String {
    let shown: Vec<String> = names.iter().take(4).map(|name| format!("`{name}`")).collect();
    let more = names.len().saturating_sub(shown.len());
    if more > 0 { format!("{} and {more} more", shown.join(", ")) } else { shown.join(", ") }
}

/// Asks the repository at `address` which branches it has, and says in plain words what was
/// found and what a push from `root` would run into. The address must have passed
/// [`checked_address`]. Nothing is changed, here or there.
pub fn probe(root: &Path, address: &str) -> Result<Probe> {
    let mut command = asking(root);
    // After `--` nothing is an option, whatever it looks like.
    command.args(["ls-remote", "--heads", "--", address]);
    let Some(output) = run_within(command, ANSWER_PATIENCE)? else {
        return Ok(Probe {
            found: "unreachable",
            says: format!(
                "It did not answer within {} seconds. You may be offline, or the address may be wrong. It can be \
                 connected all the same: the first push will tell.",
                ANSWER_PATIENCE.as_secs()
            ),
            branches: Vec::new(),
        });
    };
    if !output.status.success() {
        let words = said_safely(&gitops::complaint(&output), address);
        let lower = words.to_lowercase();
        let wants_sign_in = [
            "authentication failed",
            "could not read username",
            "could not read password",
            "terminal prompts disabled",
            "permission denied",
            "publickey",
            "host key verification failed",
            "returned error: 401",
            "returned error: 403",
            "invalid credentials",
        ]
        .iter()
        .any(|sign| lower.contains(sign));
        return Ok(if wants_sign_in {
            Probe {
                found: "signIn",
                says: format!(
                    "It asks for a sign-in the editor cannot give. Git said: {words}. Sign in once outside the \
                     editor, with a credential helper for https or an SSH key the server knows, then check again. \
                     It can be connected all the same: nothing is sent until you push."
                ),
                branches: Vec::new(),
            }
        } else {
            Probe {
                found: "unreachable",
                says: format!(
                    "It cannot be reached from here. Git said: {words}. You may be offline, or the address may be \
                     wrong. It can be connected all the same: the first push will tell."
                ),
                branches: Vec::new(),
            }
        });
    }

    // Each line is a commit and the branch that ends in it.
    let text = String::from_utf8_lossy(&output.stdout);
    let heads: Vec<(String, String)> = text
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .filter_map(|(hash, name)| {
            Some((hash.trim().to_string(), name.trim().strip_prefix("refs/heads/")?.to_string()))
        })
        .collect();
    let branches: Vec<String> = heads.iter().map(|(_, name)| name.clone()).collect();
    if heads.is_empty() {
        return Ok(Probe {
            found: "empty",
            says: "It answers and is empty. The first push will fill it.".into(),
            branches,
        });
    }
    let here = gitops::current_branch(root);
    let theirs = heads.iter().find(|(_, name)| Some(name) == here.as_ref());
    // A commit of theirs that this folder holds too means the two are one history.
    let known = |hash: &str| gitops::commit_of(root, hash).is_some();
    let says = match (&here, theirs) {
        (Some(_), Some((hash, _))) if known(hash) => {
            "It answers and has this branch already, with commits this folder has too. A push adds what is new."
                .to_string()
        }
        (Some(branch), Some(_)) => format!(
            "It answers and already has commits on `{branch}` that this folder does not have. A push of `{branch}` \
             will be refused: the two histories do not meet. If this is the repository you mean, connect it and \
             bring its commits in first, in a terminal: `git pull origin {branch} --allow-unrelated-histories`."
        ),
        (Some(branch), None) if heads.iter().any(|(hash, _)| known(hash)) => format!(
            "It answers and has commits this folder has too ({}). A push adds `{branch}` there as a new branch.",
            listed(&branches)
        ),
        (Some(branch), None) => format!(
            "It answers and already has commits ({}) that this folder does not have. A push would put `{branch}` \
             there as a branch of its own, with nothing in common with theirs.",
            listed(&branches)
        ),
        (None, _) => format!("It answers and already has commits ({}).", listed(&branches)),
    };
    Ok(Probe { found: "commits", says, branches })
}

/// The address `origin` has now, as the configuration holds it. `None` when there is no `origin`.
fn origin_of(root: &Path) -> Option<String> {
    let address = gitops::git(root, &["config", "--get", "remote.origin.url"]).ok()?;
    let address = address.trim();
    (!address.is_empty()).then(|| address.to_string())
}

/// Makes `address` the `origin` of the repository. One that is there already is changed only
/// with `replace`. Nothing is fetched and nothing is pushed.
pub fn connect(root: &Path, address: &str, replace: bool) -> Result<()> {
    let address = checked_address(address)?;
    match origin_of(root) {
        Some(now) if !replace => bail!(
            "This repository is connected already, to {}. Changing that has to be asked for.",
            without_secrets(&now)
        ),
        Some(_) => {
            gitops::git(root, &["remote", "set-url", "--", "origin", &address])?;
            // What this folder remembered of the old place says nothing about the new one: with it
            // left in, commits would read as pushed that the new remote never saw.
            let known = gitops::git(root, &["for-each-ref", "--format=%(refname)", "refs/remotes/origin/"]);
            for name in known.unwrap_or_default().lines().filter(|name| !name.is_empty()) {
                let _ = gitops::git(root, &["update-ref", "-d", name]);
            }
        }
        None => {
            gitops::git(root, &["remote", "add", "--", "origin", &address])?;
        }
    }
    Ok(())
}

// ---------- a new repository on GitHub ----------

/// Whether `name` can be the name of a repository on GitHub.
fn checked_name(name: &str) -> Result<&str> {
    let name = name.trim();
    let fits = !name.is_empty()
        && name.len() <= 100
        && !name.starts_with(['-', '.'])
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
    if !fits {
        bail!("A repository on GitHub is named with letters, digits, dashes, dots and underscores, 100 at most.");
    }
    Ok(name)
}

/// A name GitHub takes, made from the name of a folder.
pub fn name_for_github(folder: &str) -> String {
    let mut name: String = folder
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '-' })
        .collect();
    name.truncate(100);
    let name = name.trim_matches(['-', '.']).to_string();
    if name.is_empty() { "project".into() } else { name }
}

impl Manager {
    /// Tells every interface that a task's folder has git now: the task carries its branch
    /// from here on, and whatever shows git reads it again.
    fn follow_git(&self, task_id: &str, branch: &str) {
        if self.store().set_task_branch(task_id, branch, None).is_err() {
            return;
        }
        if let Ok(info) = self.task(task_id) {
            self.broadcast("task.updated", json!(info));
        }
        self.broadcast("git.changed", json!({ "taskId": task_id }));
    }

    /// Notices git that was started in a task's folder since the task was made: in a terminal,
    /// or from another task that works in the same folder. Returns the branch when there is one.
    pub(crate) fn notice_git(&self, task_id: &str) -> Option<String> {
        let task = self.store().task(task_id).ok()?;
        if task.branch.is_some() {
            return task.branch;
        }
        let branch = repository_here(Path::new(&task.cwd))?;
        self.follow_git(task_id, &branch);
        Some(branch)
    }

    /// What starting git in a task's folder would do. Nothing is changed.
    pub fn git_before_start(&self, task_id: &str) -> Result<Before> {
        let task = self.store().task(task_id)?;
        Ok(before(Path::new(&task.cwd)))
    }

    /// Starts git in a task's folder. Every task that works in that folder follows, not only
    /// this one: a folder without git is shared by all the tasks of its project.
    pub fn git_start(&self, task_id: &str, ignore: &[String]) -> Result<gitops::BranchState> {
        let task = self.store().task(task_id)?;
        let root = PathBuf::from(&task.cwd);
        // Started meanwhile, in a terminal or from another window: there is nothing left to do but follow.
        if repository_here(&root).is_none() {
            let started = start(&root, ignore)?;
            let folder = root.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
            self.emit(task_id, json!({ "type": "git", "action": "started git in", "subject": folder, "short": "" }));
            if !started.ignored.is_empty() {
                self.emit(
                    task_id,
                    json!({
                        "type": "git",
                        "action": "wrote a .gitignore with",
                        "subject": started.ignored.join(", "),
                        "short": ""
                    }),
                );
            }
        }
        let branch = repository_here(&root).context("Git was started, but the folder does not read as a repository")?;
        for other in self.store().tasks()?.into_iter().filter(|other| other.cwd == task.cwd && other.branch.is_none()) {
            self.follow_git(&other.id, &branch);
        }
        self.git_state(task_id)
    }

    /// Where a task's repository is connected to, and what can be offered for connecting it.
    pub fn git_remote(&self, task_id: &str) -> Result<Value> {
        let (root, _) = self.git_place(task_id)?;
        let address = origin_of(&root).map(|address| without_secrets(&address));
        // GitHub is offered only when the tool the editor reaches it with is there and signed in.
        let github = self.hosts.tool_state(HostKind::GitHub, &[]);
        // Named after the project's folder, not after the working copy a task happens to be in.
        let task = self.store().task(task_id)?;
        let project = self.store().project(&task.project_id).map(|project| PathBuf::from(project.path));
        let folder =
            project.unwrap_or(root).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        Ok(json!({
            "address": address,
            "github": github.installed && github.signed_in,
            "suggestedName": name_for_github(&folder),
        }))
    }

    /// Checks an address: its shape, then whether it answers. Nothing is changed.
    pub fn git_check_remote(&self, task_id: &str, address: &str) -> Result<Probe> {
        let (root, _) = self.git_place(task_id)?;
        let address = checked_address(address)?;
        probe(&root, &address)
    }

    /// Every task whose working copy belongs to the same repository reads git again.
    fn after_remote(&self, task_id: &str) {
        let Ok(task) = self.store().task(task_id) else { return };
        for other in self.store().tasks().unwrap_or_default() {
            if other.project_id == task.project_id && other.branch.is_some() {
                self.broadcast("git.changed", json!({ "taskId": other.id }));
            }
        }
    }

    /// Connects a task's repository to a remote as `origin`. Nothing is pushed.
    pub fn git_connect_remote(&self, task_id: &str, address: &str, replace: bool) -> Result<gitops::BranchState> {
        let (root, _) = self.git_place(task_id)?;
        connect(&root, address, replace)?;
        let shown = without_secrets(address.trim());
        let action = if replace { "changed the remote to" } else { "connected the remote" };
        self.emit(task_id, json!({ "type": "git", "action": action, "subject": shown, "short": "" }));
        self.after_remote(task_id);
        self.git_state(task_id)
    }

    /// Makes a new repository on GitHub, under the account `gh` is signed in to, and connects
    /// it as `origin`. Nothing is pushed.
    pub fn git_create_on_github(&self, task_id: &str, name: &str, private: bool) -> Result<gitops::BranchState> {
        let (root, _) = self.git_place(task_id)?;
        let name = checked_name(name)?;
        if let Some(now) = origin_of(&root) {
            bail!("This repository is connected already, to {}.", without_secrets(&now));
        }
        let visibility = if private { "--private" } else { "--public" };
        let printed = self
            .hosts
            .run_at(HostKind::GitHub, None, &["repo", "create", name, visibility])
            .map_err(|error| anyhow!("GitHub did not make the repository. It said: {error}"))?;
        // The tool prints where the new repository is, such as https://github.com/owner/name.
        let made = printed
            .lines()
            .rev()
            .map(str::trim)
            .find_map(|line| crate::hosts::parse_remote(line).map(|remote| (line.to_string(), remote)));
        let Some((url, made)) = made else {
            bail!("The repository was made on GitHub, but where it is was not said. Connect it by its address.");
        };
        // The way git reaches GitHub is the one the user chose for the tool: ssh, or https by default.
        let over_ssh = self
            .hosts
            .run_at(HostKind::GitHub, None, &["config", "get", "git_protocol", "--host", &made.host])
            .is_ok_and(|protocol| protocol.trim() == "ssh");
        let address = if over_ssh {
            format!("git@{}:{}.git", made.host, made.slug)
        } else {
            format!("https://{}/{}.git", made.host, made.slug)
        };
        connect(&root, &address, false)
            .with_context(|| format!("The repository was made on GitHub ({url}) but could not be connected"))?;
        let kind = if private { "private" } else { "public" };
        self.emit(
            task_id,
            json!({ "type": "git", "action": format!("made a {kind} repository on GitHub and connected it:"), "subject": url, "short": "" }),
        );
        self.after_remote(task_id);
        self.git_state(task_id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sandbox(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("ae-gitstart-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        crate::paths::real_path(&dir).unwrap()
    }

    fn lines(offers: &[IgnoreOffer]) -> Vec<&str> {
        offers.iter().map(|offer| offer.line.as_str()).collect()
    }

    #[test]
    fn what_should_stay_out_of_git_is_read_from_what_is_in_the_folder() {
        let dir = sandbox("offers");
        for folder in ["venv/lib", "app/__pycache__", "tests/__pycache__", "web/node_modules/left-pad", "src"] {
            std::fs::create_dir_all(dir.join(folder)).unwrap();
        }
        std::fs::write(dir.join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        std::fs::create_dir_all(dir.join("tools/.mypy_cache")).unwrap();
        std::fs::write(dir.join("tools/.mypy_cache/CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n")
            .unwrap();
        std::fs::write(dir.join(".env"), "KEY=1\n").unwrap();
        std::fs::write(dir.join(".env.example"), "KEY=\n").unwrap();
        std::fs::write(dir.join("app/.env.local"), "KEY=2\n").unwrap();
        std::fs::write(dir.join("src/main.py"), "print('hi')\n").unwrap();
        // Inside a heavy folder nothing is looked for: the folder goes out whole.
        std::fs::create_dir_all(dir.join("venv/lib/__pycache__")).unwrap();

        let offers = ignore_offers(&dir);
        assert_eq!(
            lines(&offers),
            [".env", ".env.local", "__pycache__/", "node_modules/", "tools/.mypy_cache/", "venv/"]
        );
        assert_eq!(offers.iter().find(|offer| offer.line == "venv/").unwrap().why, "a Python environment");

        // A folder with nothing of the kind is offered nothing.
        let plain = sandbox("offers-plain");
        std::fs::write(plain.join("main.py"), "print('hi')\n").unwrap();
        assert!(ignore_offers(&plain).is_empty());
    }

    #[test]
    fn git_is_started_with_the_ticked_lines_and_no_commit() {
        let dir = sandbox("start");
        std::fs::create_dir_all(dir.join("venv")).unwrap();
        std::fs::write(dir.join("venv/pyvenv.cfg"), "home = /usr/bin\n").unwrap();
        std::fs::create_dir_all(dir.join("__pycache__")).unwrap();
        std::fs::write(dir.join("main.py"), "print('hi')\n").unwrap();

        let looked = before(&dir);
        assert_eq!((looked.refusal.as_deref(), looked.holder.as_deref(), looked.has_ignore), (None, None, false));
        assert_eq!(lines(&looked.ignore), ["__pycache__/", "venv/"]);
        assert_eq!(repository_here(&dir), None);

        // A line that was not offered is not written, whoever asks for it.
        let started = start(&dir, &["venv/".into(), "*.secret".into()]).unwrap();
        assert_eq!(started.ignored, ["venv/"]);
        assert_eq!(std::fs::read_to_string(dir.join(".gitignore")).unwrap(), "venv/\n");
        assert_eq!(repository_here(&dir), Some(started.branch.clone()));
        assert_eq!(started.branch, first_branch(&dir).0, "the branch is the one the user's git is set to");
        assert_eq!(gitops::head_commit(&dir), None, "no commit is made for the user");

        // Everything but what is ignored waits to be committed.
        let state = gitops::state(&dir, None).unwrap();
        assert!(state.no_commits);
        assert!(state.commits.is_empty());
        let paths: Vec<&str> = state.files.iter().map(|file| file.path.as_str()).collect();
        assert_eq!(paths, [".gitignore", "main.py"]);

        // Started twice it is refused, and nothing is touched.
        let again = start(&dir, &[]).unwrap_err().to_string();
        assert!(again.contains("started in this folder already"), "{again}");
        assert_eq!(std::fs::read_to_string(dir.join(".gitignore")).unwrap(), "venv/\n");
    }

    #[test]
    fn a_gitignore_that_is_there_is_never_touched() {
        let dir = sandbox("keeps-ignore");
        std::fs::create_dir_all(dir.join("node_modules")).unwrap();
        std::fs::write(dir.join(".gitignore"), "# mine\n").unwrap();
        let looked = before(&dir);
        assert!(looked.has_ignore);
        assert!(looked.ignore.is_empty(), "nothing is offered beside the user's own file");
        let started = start(&dir, &["node_modules/".into()]).unwrap();
        assert!(started.ignored.is_empty());
        assert_eq!(std::fs::read_to_string(dir.join(".gitignore")).unwrap(), "# mine\n");
    }

    #[test]
    fn a_folder_inside_a_repository_is_refused_and_told_which_folder_holds_it() {
        let top = sandbox("holder");
        gitops::git(&top, &["init", "-q"]).unwrap();
        let inner = top.join("services/api");
        std::fs::create_dir_all(&inner).unwrap();

        let looked = before(&inner);
        assert_eq!(looked.holder.as_deref(), Some(top.to_string_lossy().as_ref()));
        let refusal = looked.refusal.unwrap();
        assert!(refusal.contains(&format!("{} holds it", top.display())), "{refusal}");
        assert!(start(&inner, &[]).unwrap_err().to_string().contains("already inside a git repository"));
        assert!(!inner.join(".git").exists(), "no repository is made inside another");
        assert_eq!(repository_here(&inner), None, "a folder inside a repository is not its top");
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_that_cannot_be_written_into_is_refused() {
        use std::os::unix::fs::PermissionsExt;
        let dir = sandbox("read-only");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555)).unwrap();
        // Whoever may write anywhere (root, in some containers) cannot see this refusal.
        if writable(&dir) {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
            return;
        }
        let refusal = before(&dir).refusal.unwrap();
        assert!(refusal.contains("may not write into"), "{refusal}");
        assert!(start(&dir, &[]).is_err());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!dir.join(".git").exists());
    }

    #[test]
    fn the_shape_of_an_address_is_checked_before_anything_is_asked() {
        // A folder of this computer is given by its full path, and every system writes that its own way.
        let folder = if cfg!(windows) { r"C:\git\name.git" } else { "/srv/git/name.git" };
        for good in [
            "https://github.com/owner/name.git",
            "http://git.example.com/owner/name",
            "ssh://git@github.com/owner/name.git",
            "ssh://git@git.example.com:2222/owner/name.git",
            "git@github.com:owner/name.git",
            "gitlab.example.com:group/sub/name.git",
            "https://viktor@bitbucket.org/viktor/name.git",
            "file:///srv/git/name.git",
            folder,
            "  https://github.com/owner/name.git  ",
        ] {
            assert_eq!(checked_address(good).unwrap(), good.trim(), "{good}");
        }
        for (bad, why) in [
            ("", "Give the address"),
            ("--upload-pack=touch /tmp/x", "cannot start with a dash"),
            ("-oProxyCommand=evil", "cannot start with a dash"),
            ("https://github.com/owner/name.git --mirror", "no spaces"),
            ("ext::sh -c evil", "no spaces"),
            ("ext::evil", "does not read as the address"),
            ("ftp://example.com/name.git", "not reached over `ftp://`"),
            ("ssh://-oProxyCommand=evil/name", "names no server"),
            ("-evil@host:name", "cannot start with a dash"),
            ("https://github.com", "no repository on it"),
            ("git@github.com:", "no repository on it"),
            ("owner/name", "does not read as the address"),
            ("https://viktor:hunter2@github.com/owner/name.git", "password or a token"),
            ("https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/owner/name.git", "password or a token"),
            ("https://oauth2:glpat-abc@gitlab.com/group/name.git", "password or a token"),
            ("https://x-access-token@github.com/owner/name.git", "password or a token"),
            ("ssh://git:hunter2@example.com/name.git", "password or a token"),
        ] {
            let error = checked_address(bad).unwrap_err().to_string();
            assert!(error.contains(why), "{bad}: {error}");
            // What is refused is never repeated: a secret in it must not travel on in the refusal.
            assert!(!error.contains("hunter2") && !error.contains("ghp_abc"), "{error}");
        }
    }

    #[test]
    fn an_address_is_shown_without_its_secrets() {
        assert_eq!(without_secrets("https://viktor:hunter2@github.com/o/n.git"), "https://github.com/o/n.git");
        assert_eq!(without_secrets("https://ghp_token@github.com/o/n.git"), "https://github.com/o/n.git");
        assert_eq!(without_secrets("ssh://git:hunter2@example.com:22/o/n.git"), "ssh://git@example.com:22/o/n.git");
        assert_eq!(without_secrets("ssh://git@example.com/o/n.git"), "ssh://git@example.com/o/n.git");
        assert_eq!(without_secrets("git@github.com:o/n.git"), "git@github.com:o/n.git");
        assert_eq!(without_secrets("/srv/git/n.git"), "/srv/git/n.git");
        assert_eq!(without_secrets("https://github.com"), "https://github.com");
    }

    /// A repository with one commit, and a bare one beside it to stand for a remote.
    fn repo_and_bare(name: &str) -> (PathBuf, PathBuf) {
        let top = sandbox(name);
        let (repo, bare) = (top.join("repo"), top.join("remote.git"));
        std::fs::create_dir_all(&repo).unwrap();
        // Each has a text of its own: two repositories made in the same second must not end up
        // with the same first commit, or they would read as one history.
        std::fs::write(repo.join("a.txt"), format!("{name}\n")).unwrap();
        gitops::git(&repo, &["init", "-q", "-b", "main"]).unwrap();
        gitops::git(&repo, &["config", "user.name", "Test"]).unwrap();
        gitops::git(&repo, &["config", "user.email", "test@example.com"]).unwrap();
        gitops::git(&repo, &["add", "."]).unwrap();
        gitops::git(&repo, &["commit", "-q", "-m", "Start"]).unwrap();
        gitops::git(&top, &["init", "-q", "--bare", "-b", "main", &bare.to_string_lossy()]).unwrap();
        (repo, bare)
    }

    #[test]
    fn a_remote_is_asked_what_it_holds_and_the_answer_is_said_plainly() {
        let (repo, bare) = repo_and_bare("probe");
        let address = bare.to_string_lossy().into_owned();

        let empty = probe(&repo, &address).unwrap();
        assert_eq!((empty.found, empty.branches.len()), ("empty", 0));
        assert!(empty.says.contains("is empty"), "{}", empty.says);

        // A place that is not there cannot be reached; it is said, not thrown.
        let gone = probe(&repo, &format!("{address}-gone")).unwrap();
        assert_eq!(gone.found, "unreachable");
        assert!(gone.says.contains("can be connected all the same"), "{}", gone.says);

        // The remote gets this folder's commits: one history.
        gitops::git(&repo, &["push", "-q", &address, "main"]).unwrap();
        let ours = probe(&repo, &address).unwrap();
        assert_eq!((ours.found, ours.branches.as_slice()), ("commits", &["main".to_string()][..]));
        assert!(ours.says.contains("commits this folder has too"), "{}", ours.says);

        // Another folder, started on its own, shares nothing with it.
        let (other, _) = repo_and_bare("probe-other");
        let theirs = probe(&other, &address).unwrap();
        assert_eq!(theirs.found, "commits");
        assert!(theirs.says.contains("the two histories do not meet"), "{}", theirs.says);
        gitops::git(&other, &["checkout", "-q", "-b", "trunk"]).unwrap();
        let beside = probe(&other, &address).unwrap();
        assert!(beside.says.contains("a branch of its own"), "{}", beside.says);
    }

    #[cfg(unix)]
    #[test]
    fn a_remote_that_says_nothing_is_given_up_on() {
        // A program that never answers, in place of git: only the waiting is tried here.
        let mut sleeper = std::process::Command::new("sleep");
        sleeper.arg("30");
        let started = Instant::now();
        let output = run_within(sleeper, Duration::from_millis(200)).unwrap();
        assert!(output.is_none(), "it is given up on");
        assert!(started.elapsed() < Duration::from_secs(5));

        let mut quick = std::process::Command::new("sh");
        quick.args(["-c", "echo out; echo err >&2; exit 3"]);
        let output = run_within(quick, Duration::from_secs(10)).unwrap().unwrap();
        assert_eq!(output.status.code(), Some(3));
        assert_eq!((output.stdout.as_slice(), output.stderr.as_slice()), (&b"out\n"[..], &b"err\n"[..]));
    }

    #[test]
    fn a_remote_is_connected_as_origin_and_changed_only_when_asked() {
        let (repo, bare) = repo_and_bare("connect");
        let address = bare.to_string_lossy().into_owned();
        assert!(connect(&repo, "--upload-pack=evil", false).is_err());
        assert!(connect(&repo, "https://me:secret@example.com/a/b.git", false).is_err());
        assert_eq!(origin_of(&repo), None, "a refused address is not written anywhere");

        connect(&repo, &address, false).unwrap();
        assert_eq!(origin_of(&repo).as_deref(), Some(address.as_str()));
        let state = gitops::state(&repo, None).unwrap();
        assert_eq!(
            (state.remote.as_deref(), state.remote_address.as_deref()),
            (Some("origin"), Some(address.as_str()))
        );
        assert_eq!(state.not_pushed, 1, "nothing is pushed by connecting");

        // The first push of the branch goes through the way pushes always go, and sets where it follows.
        gitops::push(&repo).unwrap();
        assert_eq!(gitops::state(&repo, None).unwrap().not_pushed, 0);
        assert_eq!(
            gitops::git(&repo, &["rev-parse", "--abbrev-ref", "main@{upstream}"]).unwrap().trim(),
            "origin/main"
        );
        assert_eq!(
            gitops::git(&bare, &["rev-parse", "main"]).unwrap(),
            gitops::git(&repo, &["rev-parse", "main"]).unwrap()
        );

        // Another address is refused until it is asked for; then what was known of the old place is forgotten.
        let (_, second) = repo_and_bare("connect-second");
        let second = second.to_string_lossy().into_owned();
        let refused = connect(&repo, &second, false).unwrap_err().to_string();
        assert!(refused.contains("connected already"), "{refused}");
        assert_eq!(origin_of(&repo).as_deref(), Some(address.as_str()));
        connect(&repo, &second, true).unwrap();
        assert_eq!(origin_of(&repo).as_deref(), Some(second.as_str()));
        assert_eq!(gitops::state(&repo, None).unwrap().not_pushed, 1, "the new remote has none of the commits");
    }

    #[test]
    fn a_name_for_github_is_made_from_the_folder() {
        assert_eq!(name_for_github("shop"), "shop");
        assert_eq!(name_for_github("My Shop (old)"), "My-Shop--old");
        assert_eq!(name_for_github("курсы"), "project");
        assert!(checked_name("shop-api_2.0").is_ok());
        for bad in ["", "-shop", "a b", "owner/name", ".hidden"] {
            assert!(checked_name(bad).is_err(), "{bad}");
        }
    }
}
