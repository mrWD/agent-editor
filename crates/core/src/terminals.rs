//! Terminals: real programs running in a task's folder, each inside a pseudo-terminal.
//!
//! A terminal is either the user's shell or one command, such as a project's
//! dev server. What the program prints is sent to the interface as raw bytes;
//! what the user types comes back the same way. The last screens of output are
//! kept, so an interface that connects later can show what is already there.
//!
//! A task can have several shells. Each has a number of its own ("Terminal 2"),
//! and the core knows which command runs in front of it at the moment: that is
//! the shell's name on screen, and the reason to ask before closing it.

use anyhow::{Context, Result, anyhow};
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

/// How much output of one terminal is kept for late joiners.
const SCROLLBACK_BYTES: usize = 256 * 1024;
/// How long a program that was told to end has to end by itself.
#[cfg(unix)]
const GRACE: Duration = Duration::from_secs(2);
/// How often a shell that was told to end, and is still there, is told again.
#[cfg(unix)]
const TELL_AGAIN: Duration = Duration::from_millis(100);
/// How much recent text of a command is looked through for the address it serves on.
const SNIFF_CHARS: usize = 4096;
/// How long a command must be seen in front of a shell before the shell is
/// named after it. Without this the name would flicker with every `ls`.
const SETTLED: Duration = Duration::from_millis(800);
/// The longest command line a shell is named after.
#[cfg(unix)]
const MAX_COMMAND_CHARS: usize = 120;
/// How long the terminal of a program that ended must give nothing more before all it printed is taken
/// to be read, where the terminal does not say so itself, and how long that is waited for at most.
const LAST_READ_QUIET: Duration = Duration::from_millis(100);
const LAST_READ_MOST: Duration = Duration::from_secs(1);

/// What the core writes into a shell's output where a line was typed and entered at the prompt.
/// It draws nothing: an interface that knows it marks that line, so the commands of a session
/// stand out from what they printed; any other reader skips it as a code it does not know.
pub const TYPED_MARK: &[u8] = b"\x1b]7733;typed\x07";

/// What a terminal is for. The interface shows each kind in its own place.
pub const SHELL: &str = "shell";
/// The terminal an agent runs in when it does not speak the protocol. A task has at most one.
pub const AGENT: &str = "agent";

/// Something a terminal did.
#[derive(Debug, Clone)]
pub enum TermEvent {
    /// The program printed these bytes. `offset` counts every byte the terminal
    /// printed before them, so a listener can tell what it already has.
    Data { term_id: u32, offset: u64, bytes: Arc<[u8]> },
    /// The program ended. `closed` says the user ended it on purpose: then
    /// there is nothing left to show of it.
    Exit { term_id: u32, task_id: String, purpose: String, code: u32, closed: bool },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TermInfo {
    pub term_id: u32,
    pub task_id: String,
    pub title: String,
    /// "shell" for the user's terminal; "run:web", "logs:db" and the like for what the Run tab starts;
    /// "agent" for an agent that runs in a terminal.
    pub purpose: String,
    /// Which of the task's shells this is, from 1. `None` for what the Run tab starts.
    pub number: Option<u32>,
    /// The command that has been running in front of a shell for a moment, as
    /// `ps` prints it. `None` while the shell waits at its prompt.
    pub running: Option<String>,
}

/// A program seen in front of a shell.
#[cfg_attr(not(unix), allow(dead_code))]
struct Front {
    /// The leader of the process group that has the terminal.
    pid: i32,
    command: String,
    since: Instant,
    /// The command line was read again after the program had settled. The
    /// first look may fall between the shell's fork and the program's start,
    /// when the new process still carries the shell's own name.
    settled: bool,
}

struct Term {
    task_id: String,
    title: String,
    purpose: String,
    number: Option<u32>,
    /// The process started here: for a shell, the shell itself. Also what the
    /// system is asked about when the Run tab shows what a program uses.
    pid: Option<u32>,
    /// What was last seen running in front of a shell.
    #[cfg_attr(not(unix), allow(dead_code))]
    front: Mutex<Option<Front>>,
    writer: Mutex<Box<dyn Write + Send>>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    /// Shared with what is remembered of an ended program, so its last words can still be read.
    kept: Arc<Mutex<Kept>>,
    /// The address the program said it serves on, once it has said so.
    address: Mutex<Option<String>>,
    /// Something was typed into a shell since Enter was last pressed in it: the next Enter enters a line.
    typed: std::sync::atomic::AtomicBool,
    /// Set when the user stopped it on purpose: then how it ended is not worth remembering.
    stopped_on_purpose: std::sync::atomic::AtomicBool,
    /// Set once the program has ended, so nothing is sent to a process that is no longer it.
    gone: std::sync::atomic::AtomicBool,
    /// When the program was started: by the clock of the computer, in milliseconds, and by one
    /// that only goes forward, for how long it ran.
    started_at: u64,
    started: Instant,
    /// How much of its output is kept for late joiners: more for a terminal that was given what
    /// another program printed to begin with.
    keep: usize,
}

impl Term {
    /// Waits, once the program has ended, until what it printed last has been read from its terminal.
    ///
    /// The system hands a terminal's output over a moment after it was written; on Linux that moment
    /// may come after the program is known to have ended, and its last line would be missing from
    /// what is kept of it. A terminal says when there is nothing more to read, once no program holds
    /// it. Where one it started still does, or on Windows, where the terminal stays until it is
    /// closed, a short while with nothing new is taken for the end.
    fn read_to_the_end(&self) {
        let ended = Instant::now();
        loop {
            let (read_all, read_at) = {
                let kept = self.kept.lock().unwrap();
                (kept.read_all, kept.read_at)
            };
            let quiet_since = read_at.map_or(ended, |at| at.max(ended));
            if read_all || quiet_since.elapsed() >= LAST_READ_QUIET || ended.elapsed() >= LAST_READ_MOST {
                return;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    /// Tells the program to end, and with `force` ends it if it does not.
    ///
    /// The word is a hang-up, the one a terminal that is closed gives. A program may take its
    /// time over it, or not hear it at all: a shell that traps it, a server started with `nohup`.
    ///
    /// A shell may also miss it. bash that is told between a command and its next prompt only
    /// makes a note of the signal, prints the prompt and waits for a key before it looks at the
    /// note. A window that is closed wakes it all the same, because its terminal is gone and the
    /// wait ends with nothing to read; here the terminal stays until the shell has ended, so a
    /// shell is told again while it is still there. Ended without being asked, a shell does not
    /// write down its history, and what was typed into it is lost.
    ///
    /// A terminal the user closed must not stay, so with `force` a program that is still there
    /// after a short while is ended without being asked.
    #[cfg_attr(not(unix), allow(unused_variables))]
    fn end(self: &Arc<Self>, force: bool) {
        let _ = self.killer.lock().unwrap().kill();
        #[cfg(unix)]
        if let Some(pid) = self.pid.and_then(|pid| libc::pid_t::try_from(pid).ok()) {
            // Any other program is told once, as a closed terminal tells it: a second word may
            // cut short what it does to end well, as "press Ctrl+C again to quit" does.
            let again = self.purpose == SHELL;
            if !again && !force {
                return;
            }
            let term = self.clone();
            let waited = std::thread::Builder::new().name("term-end".into()).spawn(move || {
                let told = Instant::now();
                while told.elapsed() < GRACE {
                    std::thread::sleep(TELL_AGAIN.min(GRACE.saturating_sub(told.elapsed())));
                    // Only while it is still this program: a number may be given to another process later.
                    if term.gone.load(Ordering::SeqCst) {
                        return;
                    }
                    if again {
                        // SAFETY: `kill` takes two integers and touches no memory of this process.
                        unsafe { libc::kill(pid, libc::SIGHUP) };
                    }
                }
                if force && !term.gone.load(Ordering::SeqCst) {
                    // SAFETY: as above.
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            });
            // With no thread to wait in, the first hang-up is all there is: as it was before.
            drop(waited);
        }
    }
}

/// The tail of a terminal's output and how much it printed in all.
#[derive(Default)]
struct Kept {
    bytes: VecDeque<u8>,
    total: u64,
    /// When something was last read from the terminal.
    read_at: Option<Instant>,
    /// The terminal said there is nothing more to read: everything the program printed is here.
    read_all: bool,
    /// The newest text without colour codes, for finding an address in it.
    plain: String,
    /// Where the output stands: between two codes, or in the middle of one.
    flow: Flow,
}

/// Where a stream of terminal output stands after the bytes read so far. Something of the core's
/// own may be written into the stream only on `Ground`: anywhere else it would land in the
/// middle of a code or of a letter the program is still printing, and spoil it.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum Flow {
    #[default]
    Ground,
    /// After ESC.
    Escape,
    /// In "ESC [ … letter".
    Control,
    /// In a code that carries a text ("ESC ] … BEL" and its kind).
    Text,
    /// After an ESC inside such a text: a backslash ends the text.
    TextEscape,
    /// In a letter of several bytes, with this many still to come.
    Letter(u8),
}

impl Flow {
    fn after(self, byte: u8) -> Self {
        match self {
            Flow::Letter(left) if (0x80..=0xbf).contains(&byte) => {
                if left > 1 {
                    Flow::Letter(left - 1)
                } else {
                    Flow::Ground
                }
            }
            // A letter that was cut short: the byte starts whatever comes next.
            Flow::Ground | Flow::Letter(_) => match byte {
                0x1b => Flow::Escape,
                0xc0..=0xdf => Flow::Letter(1),
                0xe0..=0xef => Flow::Letter(2),
                0xf0..=0xf7 => Flow::Letter(3),
                _ => Flow::Ground,
            },
            Flow::Escape => match byte {
                b'[' => Flow::Control,
                b']' | b'P' | b'_' | b'^' | b'X' => Flow::Text,
                // "ESC ( B" and its kind: signs from ' ' to '/', then one sign that closes it.
                b' '..=b'/' => Flow::Escape,
                _ => Flow::Ground,
            },
            Flow::Control => match byte {
                b'@'..=b'~' => Flow::Ground,
                0x1b => Flow::Escape,
                _ => Flow::Control,
            },
            Flow::Text => match byte {
                0x07 => Flow::Ground,
                0x1b => Flow::TextEscape,
                _ => Flow::Text,
            },
            Flow::TextEscape => match byte {
                b'\\' => Flow::Ground,
                _ => Flow::Escape.after(byte),
            },
        }
    }

    fn after_all(self, bytes: &[u8]) -> Self {
        bytes.iter().fold(self, |flow, byte| flow.after(*byte))
    }
}

/// What keys sent to a shell say about the line being typed: whether a line was entered by
/// them, and whether one is being typed after them. `typing` is how it stood before the keys.
fn line_entered(typing: bool, keys: &[u8]) -> (bool, bool) {
    // Text pasted between these marks is not run line by line: its line ends are part of the text.
    if keys.windows(6).any(|window| window == b"\x1b[200~") {
        return (false, true);
    }
    let (mut typing, mut entered) = (typing, false);
    for key in keys {
        match key {
            b'\r' => {
                entered |= typing;
                typing = false;
            }
            // Ctrl+C gives the line up.
            0x03 => typing = false,
            b' ' | b'\n' => {}
            _ => typing = true,
        }
    }
    (entered, typing)
}

/// Whether the shell itself has its terminal: it waits at its prompt, and what is typed is a line
/// for it. With a program in front, the keys are that program's, and Enter means whatever it likes.
#[cfg(unix)]
fn at_prompt(term: &Term) -> bool {
    let Some(shell) = term.pid.and_then(|pid| libc::pid_t::try_from(pid).ok()) else { return false };
    term.master.lock().unwrap().process_group_leader() == Some(shell)
}

/// Windows cannot say which program has the terminal, so no line is taken for a command there.
#[cfg(not(unix))]
fn at_prompt(_term: &Term) -> bool {
    false
}

/// How a program ended and what it printed up to then.
struct Ended {
    code: u32,
    kept: Arc<Mutex<Kept>>,
    /// The command line it was started with, when it was started at, and how long it ran: from its
    /// start to its end, as the core saw them.
    title: String,
    started_at: u64,
    took: Duration,
}

/// How the last program of a task with some purpose ran, once it has ended by itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LastRun {
    pub code: u32,
    /// The command line it was started with.
    pub command: String,
    /// When it was started, in milliseconds.
    pub started_at: u64,
    /// How long it ran, from its start to its end, in milliseconds.
    pub took_ms: u64,
}

/// What a terminal starts with besides its program: what it shows before the program prints
/// anything, and the file all the program prints is written into as well.
#[derive(Default)]
struct Output {
    printed: Vec<u8>,
    record: Option<(std::fs::File, std::path::PathBuf)>,
}

/// Owns every open terminal.
pub struct Terminals {
    next_id: AtomicU32,
    terms: Mutex<HashMap<u32, Arc<Term>>>,
    /// The last program of each (task, purpose) that ended by itself.
    ended: Mutex<HashMap<(String, String), Ended>>,
    /// Variables of the core's own environment that programs started here must not inherit.
    scrub: Vec<String>,
    /// Variables every program started here is given on top of what it inherits. Empty for the
    /// user: only tests set them, to keep their shells away from the user's own (see `remembering_in`).
    given: Vec<(String, String)>,
    /// Held while a new shell gets its number, so two windows that open a
    /// shell at the same moment do not both get "Terminal 2".
    numbering: Mutex<()>,
    events: broadcast::Sender<TermEvent>,
}

/// The shell to start: the user's own on Unix, PowerShell on Windows.
fn default_shell() -> String {
    if cfg!(windows) {
        for name in ["pwsh.exe", "powershell.exe"] {
            if let Ok(found) = which::which(name) {
                return found.to_string_lossy().into_owned();
            }
        }
        std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into())
    } else {
        std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into())
    }
}

/// What every program started in a terminal is told about the terminal it is in. `set` says
/// whether the core's own environment has a variable: what the user chose there is left as it is.
///
/// A terminal app sets these for its shells; the core is started by a desktop app or a service
/// and has none of them, so without this `ls` on macOS prints in one colour, and a shell other
/// than zsh shows names in any script but Latin as question marks.
fn terminal_env(set: impl Fn(&str) -> bool, macos: bool) -> Vec<(&'static str, &'static str)> {
    let mut env = vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];
    // "Colour your output when it goes to a terminal": `ls` of macOS and the BSDs, and the many
    // tools that follow the same convention, colour nothing without it. Somebody who asked for
    // no colour at all (NO_COLOR) is not overruled.
    if !set("CLICOLOR") && !set("NO_COLOR") {
        env.push(("CLICOLOR", "1"));
    }
    // An app opened from the Dock has no language set, and text is then taken for ASCII. macOS
    // gives its own zsh this very value in /etc/zprofile; other shells and programs get it here.
    if macos && !["LANG", "LC_ALL", "LC_CTYPE"].iter().any(|name| set(name)) {
        env.push(("LANG", "C.UTF-8"));
    }
    env
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize { rows: rows.max(2), cols: cols.max(2), pixel_width: 0, pixel_height: 0 }
}

/// Removes the codes programs print to colour and move text, leaving the words.
pub fn strip_codes(text: &str) -> String {
    let mut plain = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            plain.push(c);
            continue;
        }
        match chars.peek() {
            // "ESC [ … letter": the common kind. Everything up to the final letter belongs to it.
            Some('[') => {
                chars.next();
                for inner in chars.by_ref() {
                    if ('@'..='~').contains(&inner) {
                        break;
                    }
                }
            }
            // "ESC ] … BEL" sets a title or a link.
            Some(']') => {
                chars.next();
                while let Some(inner) = chars.next() {
                    if inner == '\u{7}' {
                        break;
                    }
                    if inner == '\u{1b}' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            // "ESC ( B" and its kind: any number of signs from ' ' to '/', then one sign that closes it.
            _ => {
                while chars.next_if(|inner| (' '..='/').contains(inner)).is_some() {}
                chars.next();
            }
        }
    }
    plain
}

/// The first local web address in `text`, as `localhost:PORT`.
pub fn find_address(text: &str) -> Option<String> {
    for prefix in ["http://localhost:", "http://127.0.0.1:", "http://0.0.0.0:", "http://[::1]:", "https://localhost:"] {
        let mut from = 0;
        while let Some(at) = text[from..].find(prefix) {
            let digits: String = text[from + at + prefix.len()..].chars().take_while(char::is_ascii_digit).collect();
            if (2..=5).contains(&digits.len()) {
                return Some(format!("localhost:{digits}"));
            }
            from += at + prefix.len();
        }
    }
    None
}

/// The command line of a process, as `ps` prints it.
#[cfg(unix)]
fn command_of(pid: libc::pid_t) -> Option<String> {
    let output = std::process::Command::new("ps")
        // Twice "w": the whole command line, however wide `ps` thinks the screen is.
        .args(["-ww", "-o", "args=", "-p", &pid.to_string()])
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&output.stdout);
    let line = text.lines().next()?.trim();
    (!line.is_empty()).then(|| line.chars().take(MAX_COMMAND_CHARS).collect())
}

/// The command in front of a shell and for how long it has been seen there.
/// `None` while the shell itself has the terminal, which is when it waits at
/// its prompt.
#[cfg(unix)]
fn front_of(term: &Term) -> Option<(String, Duration)> {
    if term.purpose != SHELL {
        return None;
    }
    let shell = term.pid? as libc::pid_t;
    // A shell leads a process group of its own and puts every command it runs into
    // another one. The group that has the terminal says which of them is in front.
    let leader = term.master.lock().unwrap().process_group_leader().filter(|leader| *leader > 0 && *leader != shell);
    let mut front = term.front.lock().unwrap();
    let Some(leader) = leader else {
        *front = None;
        return None;
    };
    match front.as_mut().filter(|seen| seen.pid == leader) {
        Some(seen) => {
            if !seen.settled && seen.since.elapsed() >= SETTLED {
                seen.settled = true;
                if let Some(command) = command_of(leader) {
                    seen.command = command;
                }
            }
            Some((seen.command.clone(), seen.since.elapsed()))
        }
        None => {
            // `ps` may be missing or the program gone already; that something runs is still true.
            let command = command_of(leader).unwrap_or_else(|| "a program".into());
            *front = Some(Front { pid: leader, command: command.clone(), since: Instant::now(), settled: false });
            Some((command, Duration::ZERO))
        }
    }
}

/// Windows has no group "in front" to ask about, so a shell there keeps its number as its name.
#[cfg(not(unix))]
fn front_of(_term: &Term) -> Option<(String, Duration)> {
    None
}

impl Default for Terminals {
    fn default() -> Self {
        Self::new()
    }
}

impl Terminals {
    pub fn new() -> Self {
        Self::without(vec![])
    }

    /// Terminals whose programs do not see the named variables. The core's own
    /// settings, such as the port it listens on, are meant for the core alone:
    /// a dev server that inherited `PORT` would try to listen on the core's port.
    pub fn without(scrub: Vec<String>) -> Self {
        let (events, _) = broadcast::channel(4096);
        Self {
            next_id: AtomicU32::new(1),
            terms: Mutex::new(HashMap::new()),
            ended: Mutex::new(HashMap::new()),
            scrub,
            given: Vec::new(),
            numbering: Mutex::new(()),
            events,
        }
    }

    /// Terminals whose shells read their settings from `dir` and keep the commands they remember
    /// there, in place of the user's own home.
    ///
    /// This is for tests. A shell writes the lines that were typed into it to its history when it
    /// ends, and a test that types into a shell of the user's would leave its lines in the
    /// history the user goes back through with the arrow up. zsh looks for its files in
    /// `ZDOTDIR`; bash and others are told the file by `HISTFILE`.
    pub fn remembering_in(mut self, dir: &Path) -> Self {
        let _ = std::fs::create_dir_all(dir);
        self.given = vec![
            ("ZDOTDIR".to_string(), dir.to_string_lossy().into_owned()),
            ("HISTFILE".to_string(), dir.join("history").to_string_lossy().into_owned()),
        ];
        self
    }

    fn scrub_env(&self, command: &mut CommandBuilder) {
        for name in &self.scrub {
            command.env_remove(name);
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<TermEvent> {
        self.events.subscribe()
    }

    /// Starts a shell of the user's in `cwd`. A task can have several: each
    /// gets the number after the highest one that is still open.
    pub fn open(self: &Arc<Self>, task_id: &str, cwd: &Path, cols: u16, rows: u16) -> Result<TermInfo> {
        self.open_after(task_id, cwd, cols, rows, Vec::new())
    }

    /// Starts a shell of the user's whose terminal shows `printed` before anything of its own: what
    /// a program that has ended printed, to be read and scrolled through in a terminal again, with
    /// the shell right under it.
    pub fn open_after(
        self: &Arc<Self>,
        task_id: &str,
        cwd: &Path,
        cols: u16,
        rows: u16,
        printed: Vec<u8>,
    ) -> Result<TermInfo> {
        let shell = default_shell();
        let mut command = CommandBuilder::new(&shell);
        // On macOS every terminal starts a login shell; that is where PATH is set up.
        if cfg!(target_os = "macos") {
            command.arg("-l");
        }
        self.scrub_env(&mut command);
        let title =
            Path::new(&shell).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "shell".into());
        let _numbering = self.numbering.lock().unwrap();
        let highest = self
            .terms
            .lock()
            .unwrap()
            .values()
            // The number of a shell the user has closed is free again, even if its program is still on its way out.
            .filter(|term| term.task_id == task_id && !term.stopped_on_purpose.load(Ordering::SeqCst))
            .filter_map(|term| term.number)
            .max();
        let number = highest.unwrap_or(0) + 1;
        self.start(task_id, cwd, command, &title, SHELL, Some(number), cols, rows, Output { printed, record: None })
    }

    /// Runs one command line in `cwd`, the way a shell would. `env` is added to the environment.
    pub fn run(
        self: &Arc<Self>,
        task_id: &str,
        cwd: &Path,
        command_line: &str,
        purpose: &str,
        env: &[(String, String)],
    ) -> Result<TermInfo> {
        self.run_into(task_id, cwd, command_line, purpose, env, None)
    }

    /// Runs one command line as [`Terminals::run`] does, and writes all it prints into the file
    /// `record`, from its first byte to its last, as it prints it: the terminal keeps only the end
    /// of it. The file is made anew.
    pub fn run_recorded(
        self: &Arc<Self>,
        task_id: &str,
        cwd: &Path,
        command_line: &str,
        purpose: &str,
        env: &[(String, String)],
        record: &Path,
    ) -> Result<TermInfo> {
        if let Some(folder) = record.parent() {
            std::fs::create_dir_all(folder)?;
        }
        let file = std::fs::File::create(record)
            .with_context(|| format!("Could not keep what it prints in {}", record.display()))?;
        self.run_into(task_id, cwd, command_line, purpose, env, Some((file, record.to_path_buf())))
    }

    fn run_into(
        self: &Arc<Self>,
        task_id: &str,
        cwd: &Path,
        command_line: &str,
        purpose: &str,
        env: &[(String, String)],
        record: Option<(std::fs::File, std::path::PathBuf)>,
    ) -> Result<TermInfo> {
        let mut command = if cfg!(windows) {
            let mut command = CommandBuilder::new(std::env::var("COMSPEC").unwrap_or_else(|_| "cmd.exe".into()));
            command.args(["/C", command_line]);
            command
        } else {
            // A login shell, so tools installed by version managers are found as in the user's terminal.
            let mut command = CommandBuilder::new(default_shell());
            command.args(["-l", "-c", command_line]);
            command
        };
        self.scrub_env(&mut command);
        for (name, value) in env {
            command.env(name, value);
        }
        self.start(task_id, cwd, command, command_line, purpose, None, 120, 30, Output { printed: Vec::new(), record })
    }

    /// Starts one program in `cwd` with the arguments as they are, not through
    /// a shell. `env` is added to the environment.
    #[allow(clippy::too_many_arguments)]
    pub fn program(
        self: &Arc<Self>,
        task_id: &str,
        cwd: &Path,
        program: &str,
        args: &[String],
        env: &[(String, String)],
        title: &str,
        purpose: &str,
    ) -> Result<TermInfo> {
        let mut command = CommandBuilder::new(program);
        command.args(args);
        self.scrub_env(&mut command);
        for (name, value) in env {
            command.env(name, value);
        }
        self.start(task_id, cwd, command, title, purpose, None, 100, 30, Output::default())
    }

    #[allow(clippy::too_many_arguments)]
    fn start(
        self: &Arc<Self>,
        task_id: &str,
        cwd: &Path,
        mut command: CommandBuilder,
        title: &str,
        purpose: &str,
        number: Option<u32>,
        cols: u16,
        rows: u16,
        output: Output,
    ) -> Result<TermInfo> {
        if !cwd.is_dir() {
            return Err(anyhow!("The task's folder is gone: {}", cwd.display()));
        }
        let pair = native_pty_system().openpty(size(cols, rows)).context("Could not open a terminal")?;
        command.cwd(cwd);
        for (name, value) in terminal_env(|name| std::env::var_os(name).is_some(), cfg!(target_os = "macos")) {
            command.env(name, value);
        }
        for (name, value) in &self.given {
            command.env(name, value);
        }
        // What is started in a terminal of a task is the task's, also when it leaves the terminal
        // behind: a server sent to the background with `nohup`, for one (see `load::measure`).
        command.env(crate::load::measure::MARK, task_id);
        let mut child = pair.slave.spawn_command(command).with_context(|| format!("Could not start: {title}"))?;
        let (started, started_at) = (Instant::now(), crate::tasks::now_ms());
        // The program holds its own end; ours is no longer needed.
        drop(pair.slave);

        let mut reader = pair.master.try_clone_reader().context("Could not read from the terminal")?;
        let writer = pair.master.take_writer().context("Could not write to the terminal")?;
        let term_id = self.next_id.fetch_add(1, Ordering::SeqCst);

        let term = Arc::new(Term {
            task_id: task_id.to_string(),
            title: title.to_string(),
            purpose: purpose.to_string(),
            number,
            pid: child.process_id(),
            front: Mutex::new(None),
            writer: Mutex::new(writer),
            master: Mutex::new(pair.master),
            killer: Mutex::new(child.clone_killer()),
            kept: Arc::new(Mutex::new(Kept {
                flow: Flow::Ground.after_all(&output.printed),
                total: output.printed.len() as u64,
                bytes: VecDeque::from(output.printed.clone()),
                ..Kept::default()
            })),
            address: Mutex::new(None),
            typed: std::sync::atomic::AtomicBool::new(false),
            stopped_on_purpose: std::sync::atomic::AtomicBool::new(false),
            gone: std::sync::atomic::AtomicBool::new(false),
            started_at,
            started,
            keep: SCROLLBACK_BYTES + output.printed.len(),
        });
        self.terms.lock().unwrap().insert(term_id, term.clone());
        self.ended.lock().unwrap().remove(&(task_id.to_string(), purpose.to_string()));

        // Reading a pseudo-terminal blocks, so it gets a thread of its own.
        let events = self.events.clone();
        let reading = term.clone();
        let sniff = purpose != SHELL;
        let mut record = output.record;
        std::thread::Builder::new()
            .name(format!("term-{term_id}-read"))
            .spawn(move || {
                let mut buffer = [0u8; 8192];
                loop {
                    match reader.read(&mut buffer) {
                        Ok(0) | Err(_) => {
                            reading.kept.lock().unwrap().read_all = true;
                            break;
                        }
                        Ok(n) => {
                            let chunk = &buffer[..n];
                            // A file that cannot be written to whole is no record of all it printed: it goes.
                            if let Some((file, path)) = &mut record
                                && file.write_all(chunk).is_err()
                            {
                                let _ = std::fs::remove_file(path);
                                record = None;
                            }
                            // Sent while the lock is held, so the kept tail and the
                            // stream of events never disagree about the order.
                            let mut kept = reading.kept.lock().unwrap();
                            let offset = kept.total;
                            kept.bytes.extend(chunk.iter().copied());
                            kept.total += n as u64;
                            kept.read_at = Some(Instant::now());
                            kept.flow = kept.flow.after_all(chunk);
                            let extra = kept.bytes.len().saturating_sub(reading.keep);
                            kept.bytes.drain(..extra);
                            if sniff && reading.address.lock().unwrap().is_none() {
                                kept.plain.push_str(&strip_codes(&String::from_utf8_lossy(chunk)));
                                if let Some(address) = find_address(&kept.plain) {
                                    *reading.address.lock().unwrap() = Some(address);
                                }
                                let over = kept.plain.len().saturating_sub(SNIFF_CHARS);
                                if over > 0 {
                                    let cut = (over..=kept.plain.len())
                                        .find(|&i| kept.plain.is_char_boundary(i))
                                        .unwrap_or(0);
                                    kept.plain.drain(..cut);
                                }
                            }
                            let _ = events.send(TermEvent::Data { term_id, offset, bytes: Arc::from(chunk) });
                        }
                    }
                }
            })
            .context("Could not start the terminal reader")?;

        // Waiting for the program to end also blocks.
        let manager = self.clone();
        let watched = term.clone();
        let (task, why) = (task_id.to_string(), purpose.to_string());
        std::thread::Builder::new()
            .name(format!("term-{term_id}-wait"))
            .spawn(move || {
                let code = child.wait().map(|status| status.exit_code()).unwrap_or(1);
                let took = watched.started.elapsed();
                watched.gone.store(true, Ordering::SeqCst);
                // Whoever hears that it ended finds all it printed kept: its last words, for one.
                watched.read_to_the_end();
                // How it ended is known before the terminal is gone: whoever waits for
                // "gone" can then ask "how" without a gap in between.
                let closed = watched.stopped_on_purpose.load(Ordering::SeqCst);
                if !closed {
                    let ended = Ended {
                        code,
                        kept: watched.kept.clone(),
                        title: watched.title.clone(),
                        started_at: watched.started_at,
                        took,
                    };
                    manager.ended.lock().unwrap().insert((task.clone(), why.clone()), ended);
                }
                manager.terms.lock().unwrap().remove(&term_id);
                let _ = manager.events.send(TermEvent::Exit { term_id, task_id: task, purpose: why, code, closed });
            })
            .context("Could not watch the program")?;

        Ok(TermInfo {
            term_id,
            task_id: task_id.to_string(),
            title: title.to_string(),
            purpose: purpose.to_string(),
            number,
            running: None,
        })
    }

    fn get(&self, term_id: u32) -> Result<Arc<Term>> {
        self.terms.lock().unwrap().get(&term_id).cloned().ok_or_else(|| anyhow!("This terminal has ended"))
    }

    /// Sends what the user typed to the program.
    pub fn input(&self, term_id: u32, data: &[u8]) -> Result<()> {
        let term = self.get(term_id)?;
        if term.purpose == SHELL {
            let (entered, typing) = line_entered(term.typed.load(Ordering::SeqCst), data);
            term.typed.store(typing, Ordering::SeqCst);
            // Before the keys go to the shell: the cursor is still on the line that was typed.
            if entered && at_prompt(&term) {
                self.mark_typed(term_id, &term);
            }
        }
        let mut writer = term.writer.lock().unwrap();
        writer.write_all(data)?;
        writer.flush()?;
        Ok(())
    }

    /// Writes the mark of a typed line into a terminal's output, for everybody who reads it now
    /// and for those who join later. Left out when the output stands in the middle of a code.
    fn mark_typed(&self, term_id: u32, term: &Term) {
        let mut kept = term.kept.lock().unwrap();
        if kept.flow != Flow::Ground {
            return;
        }
        let offset = kept.total;
        kept.bytes.extend(TYPED_MARK.iter().copied());
        kept.total += TYPED_MARK.len() as u64;
        let _ = self.events.send(TermEvent::Data { term_id, offset, bytes: Arc::from(TYPED_MARK) });
    }

    pub fn resize(&self, term_id: u32, cols: u16, rows: u16) -> Result<()> {
        let term = self.get(term_id)?;
        term.master.lock().unwrap().resize(size(cols, rows))?;
        Ok(())
    }

    /// Ends the program. The terminal disappears once the program is gone.
    pub fn close(&self, term_id: u32) -> Result<()> {
        let term = self.get(term_id)?;
        term.end(true);
        Ok(())
    }

    /// Ends a program the user asked to stop. Unlike a crash, this leaves no "it failed" behind.
    pub fn stop(&self, term_id: u32) -> Result<()> {
        let term = self.get(term_id)?;
        term.stopped_on_purpose.store(true, Ordering::SeqCst);
        term.end(true);
        Ok(())
    }

    /// What runs in front of a shell right now, whether it has settled there or
    /// not: the answer to "is something still running in it?". `None` for a
    /// shell at its prompt, and for a terminal that is not a shell.
    pub fn running(&self, term_id: u32) -> Result<Option<String>> {
        let term = self.get(term_id)?;
        Ok(front_of(&term).map(|(command, _)| command))
    }

    /// The terminals of a task, oldest first. With `look`, the list is the one
    /// the user sees: each shell is asked what runs in front of it, and a shell
    /// the user has closed is left out even while its program is still on its
    /// way out. Without `look` every program that has not ended yet is there.
    fn infos(&self, task_id: &str, look: bool) -> Vec<TermInfo> {
        let mine: Vec<(u32, Arc<Term>)> = self
            .terms
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, term)| term.task_id == task_id)
            .filter(|(_, term)| !(look && term.purpose == SHELL && term.stopped_on_purpose.load(Ordering::SeqCst)))
            .map(|(id, term)| (*id, term.clone()))
            .collect();
        // Looking asks the system, and may start `ps`: not while every other terminal waits for the list.
        let mut list: Vec<_> = mine
            .into_iter()
            .map(|(id, term)| TermInfo {
                term_id: id,
                task_id: term.task_id.clone(),
                title: term.title.clone(),
                purpose: term.purpose.clone(),
                number: term.number,
                running: look
                    .then(|| front_of(&term))
                    .flatten()
                    .filter(|(_, seen_for)| *seen_for >= SETTLED)
                    .map(|(command, _)| command),
            })
            .collect();
        list.sort_by_key(|info| info.term_id);
        list
    }

    /// The terminals of a task as the user sees them, oldest first, each shell with the command that runs in it.
    pub fn list(&self, task_id: &str) -> Vec<TermInfo> {
        self.infos(task_id, true)
    }

    /// The running terminal of a task that serves a purpose, if there is one.
    pub fn find(&self, task_id: &str, purpose: &str) -> Option<TermInfo> {
        self.infos(task_id, false).into_iter().find(|info| info.purpose == purpose)
    }

    /// The purposes that start with `start` of what a task runs now or ran last and saw end by
    /// itself, each once, in order: what there is to ask about with [`Terminals::find`] and
    /// [`Terminals::last_run`].
    pub fn purposes(&self, task_id: &str, start: &str) -> Vec<String> {
        let mut found: std::collections::BTreeSet<String> = self
            .infos(task_id, false)
            .into_iter()
            .map(|info| info.purpose)
            .filter(|purpose| purpose.starts_with(start))
            .collect();
        let ended = self.ended.lock().unwrap();
        found.extend(
            ended
                .keys()
                .filter(|(task, purpose)| task == task_id && purpose.starts_with(start))
                .map(|(_, p)| p.clone()),
        );
        found.into_iter().collect()
    }

    /// The address a running command said it serves on.
    pub fn address(&self, term_id: u32) -> Option<String> {
        self.get(term_id).ok()?.address.lock().unwrap().clone()
    }

    /// How the last program of a task with this purpose ended, if it has ended.
    pub fn last_exit(&self, task_id: &str, purpose: &str) -> Option<u32> {
        self.ended.lock().unwrap().get(&(task_id.to_string(), purpose.to_string())).map(|ended| ended.code)
    }

    /// When the running program of a task with this purpose was started, in milliseconds.
    pub fn started_at(&self, term_id: u32) -> Option<u64> {
        Some(self.get(term_id).ok()?.started_at)
    }

    /// How the last program of a task with this purpose ran, once it has ended by itself.
    pub fn last_run(&self, task_id: &str, purpose: &str) -> Option<LastRun> {
        let ended = self.ended.lock().unwrap();
        let ended = ended.get(&(task_id.to_string(), purpose.to_string()))?;
        Some(LastRun {
            code: ended.code,
            command: ended.title.clone(),
            started_at: ended.started_at,
            took_ms: u64::try_from(ended.took.as_millis()).unwrap_or(u64::MAX),
        })
    }

    /// What the last program of a task with this purpose printed before it ended
    /// by itself, without colour codes: the tail that was kept.
    pub fn last_output(&self, task_id: &str, purpose: &str) -> Option<String> {
        let key = (task_id.to_string(), purpose.to_string());
        let kept = self.ended.lock().unwrap().get(&key).map(|ended| ended.kept.clone())?;
        let bytes: Vec<u8> = kept.lock().unwrap().bytes.iter().copied().collect();
        Some(strip_codes(&String::from_utf8_lossy(&bytes)))
    }

    /// The process a terminal's program runs as.
    pub fn pid(&self, term_id: u32) -> Option<u32> {
        self.get(term_id).ok()?.pid
    }

    /// The output kept so far, for an interface that connects later, and how
    /// many bytes the terminal has printed in all. Events with a smaller
    /// offset are already part of what is returned.
    pub fn scrollback(&self, term_id: u32) -> Result<(Vec<u8>, u64)> {
        let term = self.get(term_id)?;
        let kept = term.kept.lock().unwrap();
        Ok((kept.bytes.iter().copied().collect(), kept.total))
    }

    /// The task a terminal belongs to.
    pub fn task_of(&self, term_id: u32) -> Result<String> {
        Ok(self.get(term_id)?.task_id.clone())
    }

    /// Ends every terminal of a task.
    pub fn close_task(&self, task_id: &str) {
        for info in self.infos(task_id, false) {
            // Ended on purpose: how they end is not worth remembering.
            let _ = self.stop(info.term_id);
        }
        // What its earlier programs printed is of no use to anyone now.
        self.ended.lock().unwrap().retain(|(task, _), _| task != task_id);
    }

    /// Ends every terminal. Called when the core shuts down: what is still there when the core
    /// has gone sees its terminal closed, so nothing is ended here without being asked.
    pub fn close_all(&self) {
        let all: Vec<_> = self.terms.lock().unwrap().values().cloned().collect();
        for term in all {
            term.end(false);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colour_codes_are_removed_and_the_words_stay() {
        assert_eq!(
            strip_codes("\u{1b}[32m➜\u{1b}[0m  Local: http://localhost:\u{1b}[1m5173\u{1b}[22m/"),
            "➜  Local: http://localhost:5173/"
        );
        assert_eq!(strip_codes("\u{1b}]0;title\u{7}ready"), "ready");
        assert_eq!(strip_codes("plain"), "plain");
        // A choice of character set is three signs long, not two.
        assert_eq!(strip_codes("\u{1b}(Bready\u{1b}c"), "ready");
    }

    #[test]
    fn the_mark_of_a_typed_line_is_a_code_that_leaves_no_words() {
        let marked = format!("$ ls{}\r\nREADME.md", String::from_utf8_lossy(TYPED_MARK));
        assert_eq!(strip_codes(&marked), "$ ls\r\nREADME.md");
        assert_eq!(Flow::Ground.after_all(TYPED_MARK), Flow::Ground);
    }

    #[test]
    fn a_program_is_told_the_terminal_shows_colour_unless_the_user_said_otherwise() {
        let nothing_set = |_: &str| false;
        let on_linux = terminal_env(nothing_set, false);
        assert_eq!(on_linux, vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor"), ("CLICOLOR", "1")]);
        // An app opened from the Dock of macOS has no language: text would be taken for ASCII.
        assert!(terminal_env(nothing_set, true).contains(&("LANG", "C.UTF-8")));

        // What the user set is theirs: no colour, another choice for `ls`, a language.
        assert!(!terminal_env(|name| name == "NO_COLOR", false).iter().any(|(name, _)| *name == "CLICOLOR"));
        assert!(!terminal_env(|name| name == "CLICOLOR", false).iter().any(|(name, _)| *name == "CLICOLOR"));
        for theirs in ["LANG", "LC_ALL", "LC_CTYPE"] {
            assert!(!terminal_env(|name| name == theirs, true).iter().any(|(name, _)| *name == "LANG"), "{theirs}");
        }
    }

    #[test]
    fn output_is_on_the_ground_only_between_codes_and_letters() {
        let after = |text: &[u8]| Flow::Ground.after_all(text);
        assert_eq!(after(b"plain"), Flow::Ground);
        assert_eq!(after(b"\x1b[32mgreen\x1b[0m"), Flow::Ground);
        assert_eq!(after(b"\x1b"), Flow::Escape);
        assert_eq!(after(b"\x1b[38;5"), Flow::Control);
        assert_eq!(after(b"\x1b]0;a title"), Flow::Text);
        assert_eq!(after(b"\x1b]0;a title\x07"), Flow::Ground);
        assert_eq!(after(b"\x1b]8;;http://x\x1b"), Flow::TextEscape);
        assert_eq!(after(b"\x1b]8;;http://x\x1b\\"), Flow::Ground);
        assert_eq!(after(b"\x1b(B"), Flow::Ground);
        // A letter of several bytes, cut after its first.
        let letter = "я".as_bytes();
        assert_eq!(after(&letter[..1]), Flow::Letter(1));
        assert_eq!(after(letter), Flow::Ground);
        assert_eq!(after(&"€".as_bytes()[..1]), Flow::Letter(2));
    }

    #[test]
    fn a_line_is_entered_when_enter_follows_something_typed() {
        // (was a line being typed, the keys) -> (a line was entered, a line is being typed)
        assert_eq!(line_entered(false, b"l"), (false, true));
        assert_eq!(line_entered(true, b"\r"), (true, false));
        assert_eq!(line_entered(false, b"ls -la\r"), (true, false));
        // Enter on an empty prompt, or after nothing but spaces, enters nothing.
        assert_eq!(line_entered(false, b"\r"), (false, false));
        assert_eq!(line_entered(false, b"  \r"), (false, false));
        // A line that was given up with Ctrl+C is not entered by the Enter after it.
        assert_eq!(line_entered(true, b"\x03"), (false, false));
        assert_eq!(line_entered(true, b"\x03\r"), (false, false));
        // A line recalled with the arrow keys counts as typed.
        assert_eq!(line_entered(false, b"\x1b[A"), (false, true));
        // Two lines at once, and the start of a third.
        assert_eq!(line_entered(false, b"a\rb\rc"), (true, true));
        // What is pasted as one block is not entered by the line ends inside it.
        assert_eq!(line_entered(false, b"\x1b[200~one\rtwo\x1b[201~"), (false, true));
    }

    /// What a terminal printed so far, as text, once `done` says it is enough.
    #[cfg(unix)]
    fn printed_until(terminals: &Terminals, term_id: u32, done: impl Fn(&str) -> bool) -> String {
        let started = Instant::now();
        loop {
            let (bytes, _) = terminals.scrollback(term_id).unwrap();
            let text = String::from_utf8_lossy(&bytes).into_owned();
            if done(&text) {
                return text;
            }
            assert!(
                started.elapsed() < Duration::from_secs(20),
                "the terminal never printed what was waited for: {text:?}"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_shell_given_what_a_program_printed_shows_all_of_it_before_its_own_prompt() {
        let terminals = Arc::new(Terminals::new());
        let mut shell = CommandBuilder::new("/bin/sh");
        shell.env("PS1", "ready> ");
        shell.env("ENV", "");
        shell.env("HISTFILE", "/dev/null");
        // More than a terminal keeps of what it prints itself.
        let mut printed = b"first line\r\n".to_vec();
        printed.extend(std::iter::repeat_n(b'x', SCROLLBACK_BYTES + 10));
        printed.extend(b"\r\nlast line\r\n");
        let given = Output { printed: printed.clone(), record: None };
        let info = terminals.start("task", &std::env::temp_dir(), shell, "sh", SHELL, Some(1), 80, 24, given).unwrap();
        let text = printed_until(&terminals, info.term_id, |text| text.contains("ready> "));
        assert!(text.starts_with("first line\r\nxxx"), "it is all there, from its first line");
        assert!(text.find("last line").unwrap() < text.find("ready> ").unwrap());
        let (_, total) = terminals.scrollback(info.term_id).unwrap();
        assert!(total > printed.len() as u64);
        terminals.close(info.term_id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_command_is_timed_from_its_start_to_its_end_and_all_it_prints_is_written_into_its_record() {
        let terminals = Arc::new(Terminals::new());
        let record = std::env::temp_dir().join(format!("ae-term-record-{}.log", std::process::id()));
        let line = "i=0; while [ $i -lt 40000 ]; do echo \"line $i\"; i=$((i+1)); done; sleep 0.3; exit 3";
        let before = crate::tasks::now_ms();
        let info = terminals.run_recorded("task", &std::env::temp_dir(), line, "perf:task:x", &[], &record).unwrap();
        assert!(terminals.started_at(info.term_id).is_some_and(|at| at >= before));
        let started = Instant::now();
        while terminals.last_run("task", "perf:task:x").is_none() {
            assert!(started.elapsed() < Duration::from_secs(30), "it never ended");
            std::thread::sleep(Duration::from_millis(20));
        }
        let last = terminals.last_run("task", "perf:task:x").unwrap();
        assert_eq!((last.code, last.command.as_str()), (3, line));
        assert!(last.started_at >= before && last.took_ms >= 300, "{last:?}");
        // The terminal keeps the end of it; the record has every line.
        let kept = terminals.last_output("task", "perf:task:x").unwrap();
        assert!(!kept.contains("line 0\r\n") && kept.contains("line 39999"));
        // What it printed last may still be on its way from the terminal when its end is known.
        let all = loop {
            let all = std::fs::read_to_string(&record).unwrap();
            if all.ends_with("line 39999\r\n") || started.elapsed() > Duration::from_secs(30) {
                break all;
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        assert!(all.starts_with("line 0\r\nline 1\r\n") && all.ends_with("line 39999\r\n"));
        let _ = std::fs::remove_file(record);
    }

    #[cfg(unix)]
    #[test]
    fn the_purposes_of_what_a_task_runs_and_ran_are_listed_by_their_start() {
        let terminals = Arc::new(Terminals::new());
        let cwd = std::env::temp_dir();
        terminals.run("task", &cwd, "exit 2", "job:a", &[]).unwrap();
        let going = terminals.run("task", &cwd, "sleep 30", "job:b", &[]).unwrap();
        terminals.run("other", &cwd, "exit 0", "job:c", &[]).unwrap();
        terminals.run("task", &cwd, "exit 0", "infra:d", &[]).unwrap();
        let started = Instant::now();
        while terminals.last_exit("task", "job:a").is_none() || terminals.last_exit("task", "infra:d").is_none() {
            assert!(started.elapsed() < Duration::from_secs(20), "they never ended");
            std::thread::sleep(Duration::from_millis(20));
        }
        // One that runs and one that ended, of this task alone and with this start alone.
        assert_eq!(terminals.purposes("task", "job:"), ["job:a", "job:b"]);
        assert_eq!(terminals.purposes("task", "infra:"), ["infra:d"]);
        terminals.close(going.term_id).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_line_entered_at_the_prompt_is_marked_and_one_typed_into_a_program_is_not() {
        let mark = String::from_utf8_lossy(TYPED_MARK).into_owned();
        let terminals = Arc::new(Terminals::new());
        let cwd = std::env::temp_dir();
        let mut shell = CommandBuilder::new("/bin/sh");
        // A prompt of its own, so the test can tell when the shell waits; nothing read from the user's setup.
        shell.env("PS1", "ready> ");
        shell.env("ENV", "");
        shell.env("HISTFILE", "/dev/null");
        let info = terminals.start("task", &cwd, shell, "sh", SHELL, Some(1), 80, 24, Output::default()).unwrap();
        let id = info.term_id;
        printed_until(&terminals, id, |text| text.contains("ready> "));

        // Enter on an empty prompt enters nothing.
        terminals.input(id, b"\r").unwrap();
        printed_until(&terminals, id, |text| text.matches("ready> ").count() >= 2);
        // Typed key by key, as a person types; the program is told the terminal shows colour.
        for key in b"echo colour-$TERM" {
            terminals.input(id, &[*key]).unwrap();
        }
        terminals.input(id, b"\r").unwrap();
        let text = printed_until(&terminals, id, |text| text.contains("colour-xterm-256color"));
        assert_eq!(text.matches(&mark).count(), 1, "{text:?}");
        // The mark stands on the line that was typed: before the output of the command.
        assert!(text.find(&mark).unwrap() < text.find("colour-xterm-256color").unwrap(), "{text:?}");

        // With a program in front the keys are the program's: its lines are not commands.
        terminals.input(id, b"cat\r").unwrap();
        let started = Instant::now();
        while terminals.running(id).unwrap().is_none() {
            assert!(started.elapsed() < Duration::from_secs(20), "cat never came to the front");
            std::thread::sleep(Duration::from_millis(20));
        }
        terminals.input(id, b"said to cat\r").unwrap();
        // The line comes back twice: once as typed, once from cat.
        let text = printed_until(&terminals, id, |text| text.matches("said to cat").count() >= 2);
        assert_eq!(
            text.matches(&mark).count(),
            2,
            "one for `echo`, one for `cat`, none for what cat was told: {text:?}"
        );

        terminals.stop(id).unwrap();
    }

    /// A shell that is still there after it was told to end is told again before it is ended
    /// without being asked. Told once, bash may sit at its prompt until it is killed, and then
    /// what was typed into it is not in its history.
    #[cfg(unix)]
    #[test]
    fn a_shell_that_has_not_ended_when_told_is_told_again() {
        let terminals = Arc::new(Terminals::new());
        let mut events = terminals.subscribe();
        // The first word only makes a note, as with bash told between a command and its prompt;
        // the second ends the shell, with a code of its own.
        let mut shell = CommandBuilder::new("/bin/sh");
        shell.args(["-c", "trap 'trap \"exit 7\" HUP' HUP; echo ae-noted; while :; do sleep 0.05; done"]);
        let info = terminals
            .start("task", &std::env::temp_dir(), shell, "sh", SHELL, Some(1), 80, 24, Output::default())
            .unwrap();
        printed_until(&terminals, info.term_id, |text| text.contains("ae-noted"));

        terminals.close(info.term_id).unwrap();
        let code = loop {
            if let Ok(TermEvent::Exit { term_id, code, .. }) = events.blocking_recv()
                && term_id == info.term_id
            {
                break code;
            }
        };
        assert_eq!(code, 7, "the shell ended by itself, not killed");
    }

    /// The line a program prints as it falls is kept by the time its end is told, though the system may
    /// hand it over later than that: on Linux it often comes after the program is gone.
    #[cfg(unix)]
    #[test]
    fn what_a_program_printed_as_it_ended_is_kept_when_its_end_is_told() {
        let terminals = Arc::new(Terminals::new());
        let mut events = terminals.subscribe();
        let falls = ["-c".to_string(), "echo 'No such option.'; exit 3".to_string()];
        for round in 0..20 {
            let purpose = format!("job:falls-{round}");
            let info =
                terminals.program("task", &std::env::temp_dir(), "/bin/sh", &falls, &[], "sh", &purpose).unwrap();
            let code = loop {
                if let Ok(TermEvent::Exit { term_id, code, .. }) = events.blocking_recv()
                    && term_id == info.term_id
                {
                    break code;
                }
            };
            assert_eq!(code, 3);
            let kept = terminals.last_output("task", &purpose).unwrap();
            assert!(kept.contains("No such option."), "round {round}: {kept:?}");
        }
    }

    #[test]
    fn the_address_a_program_serves_on_is_found_in_what_it_prints() {
        assert_eq!(find_address("  ➜  Local:   http://localhost:5173/"), Some("localhost:5173".into()));
        assert_eq!(find_address("Listening on http://127.0.0.1:3000"), Some("localhost:3000".into()));
        assert_eq!(find_address("ready - started server on http://0.0.0.0:8080, url"), Some("localhost:8080".into()));
        // A bare host without a port, and a port that is not one, are not addresses to open.
        assert_eq!(find_address("see http://localhost:/docs and http://localhost:x"), None);
        assert_eq!(find_address("nothing here"), None);
    }
}
