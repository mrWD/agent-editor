//! The browser a measurement is made in, and the talk with it.
//!
//! The core starts the Chromium-family browser that screenshots are taken with (see `shots`),
//! without a window and with a profile of its own that is thrown away afterwards, and asks it to
//! listen on a port of this computer it picks itself. Over that port it is told what to do in
//! the protocol its own developer tools speak: open an empty page, slow the network and the
//! processor down as the profile says, put the measuring script into the page before the page's
//! own scripts, and go to the address. What comes back is what the page's requests weighed and
//! what the script noted.
//!
//! The browser belongs to one measurement. It is stopped when the measurement is over, however
//! it ended: done, stopped by the user, failed, or dropped half way because nobody waits for it
//! any more. Its helpers go with it, and so does its profile.

use super::{Kind, LOAD_LIMIT, Loaded, Profile, QUIET, Request};
use crate::shots::{Browser, Scratch};
use anyhow::{Context, Result, anyhow, bail};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::net::TcpStream;
use tokio::process::{Child, Command};
use tokio_tungstenite::WebSocketStream;
use tokio_tungstenite::tungstenite::Message;

/// The script that listens inside the measured page. A file of its own, to be read as JavaScript.
pub(crate) const PAGE_SCRIPT: &str = include_str!("page.js");

/// How long the browser may take to start and say where it listens. It takes a second on a
/// computer at rest, and has been seen to take thirteen on one that was busy building.
const START_LIMIT: Duration = Duration::from_secs(60);
/// How long the browser may take over one thing it is told. Long, for the same reason: a
/// browser that is slow is still measuring, and the loads then say that they disagree.
const ANSWER_LIMIT: Duration = Duration::from_secs(60);
/// How long the browser is given to end by itself once it was told to.
const CLOSE_LIMIT: Duration = Duration::from_secs(3);
/// How many things the browser said are kept waiting to be read. A page that makes more requests
/// than this while one answer is waited for loses the oldest: its weight is then a little short.
const MOST_WAITING: usize = 50_000;

/// Why a load gave nothing.
#[derive(Debug)]
pub enum Failed {
    /// The measurement was stopped while the page loaded.
    Stopped,
    /// The browser could not get the page at all: nothing listens there, or the name is unknown. In the browser's words.
    Unanswered(String),
    /// The browser itself failed: it ended, stopped answering, or said something that cannot be read.
    Broken(anyhow::Error),
}

impl From<anyhow::Error> for Failed {
    fn from(error: anyhow::Error) -> Self {
        Failed::Broken(error)
    }
}

/// The words the browser is started with.
fn browser_args(profile: &Path) -> Vec<OsString> {
    let mut folder = OsString::from("--user-data-dir=");
    folder.push(profile.as_os_str());
    let mut args: Vec<OsString> = vec!["--headless=new".into(), "--remote-debugging-port=0".into(), folder];
    for plain in [
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--mute-audio",
        // The browser's own errands (looking for updates, fetching lists) would load the network
        // while a page is measured, and tell its maker that it runs. Only the page is loaded.
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-default-apps",
        "about:blank",
    ] {
        args.push(plain.into());
    }
    args
}

/// Where the browser listens, read off the line it prints when it has started.
fn listening_at(line: &str) -> Option<&str> {
    let at = line.find("DevTools listening on ")?;
    let address = line[at + "DevTools listening on ".len()..].trim();
    address.starts_with("ws://").then_some(address)
}

/// The same, read off the file the browser writes into its profile: the port on the first line,
/// the path on the second. For a browser whose words could not be read.
fn listening_by_file(text: &str) -> Option<String> {
    let mut lines = text.lines();
    let port: u16 = lines.next()?.trim().parse().ok()?;
    let path = lines.next()?.trim();
    path.starts_with('/').then(|| format!("ws://127.0.0.1:{port}{path}"))
}

/// The host and port of a `ws://` address.
fn authority_of(address: &str) -> Option<&str> {
    address.strip_prefix("ws://")?.split('/').next().filter(|authority| !authority.is_empty())
}

/// How the browser names itself to a site, for a profile.
///
/// A browser without a window says so in its name ("HeadlessChrome"), and some sites answer that
/// with another page. The name is put right; for the phone, it is the name of Chrome on a phone,
/// since a site may send a phone another page than a desktop.
pub fn user_agent(own: &str, mobile: bool) -> String {
    let named = own.replace("HeadlessChrome/", "Chrome/");
    if !mobile {
        return named;
    }
    // "Mozilla/5.0 (<system>) AppleWebKit/… Chrome/… Safari/…" becomes Chrome on Android.
    let (Some(open), Some(close)) = (named.find('('), named.find(')')) else { return named };
    let phone = format!("{}(Linux; Android 10; K{}", &named[..open], &named[close..]);
    match phone.contains(" Mobile Safari/") {
        true => phone,
        false => phone.replace(" Safari/", " Mobile Safari/"),
    }
}

/// What the browser calls a request, as one of the kinds a page's weight is told by.
fn kind_of(said: &str) -> Kind {
    match said {
        "Document" => Kind::Document,
        "Stylesheet" => Kind::Style,
        "Script" => Kind::Script,
        "Image" => Kind::Picture,
        "Font" => Kind::Font,
        _ => Kind::Other,
    }
}

/// Requests that stay open for as long as the page lives: a page that keeps one is not still loading.
fn stays_open(said: &str) -> bool {
    matches!(said, "EventSource" | "WebSocket")
}

/// The requests of one load, gathered from what the browser says as they go.
#[derive(Default)]
struct Requests {
    known: HashMap<String, Request>,
    /// In the order they were first made.
    order: Vec<String>,
    /// Those not answered to the end yet.
    flying: HashSet<String>,
    /// The request for the page itself.
    document: Option<String>,
}

impl Requests {
    /// Takes in one thing the browser said. Gives `true` when it was the page saying it has loaded.
    fn take(&mut self, event: &Value) -> bool {
        let params = &event["params"];
        let id = params["requestId"].as_str().unwrap_or_default();
        match event["method"].as_str().unwrap_or_default() {
            "Page.loadEventFired" => return true,
            "Network.requestWillBeSent" => {
                let url = params["request"]["url"].as_str().unwrap_or_default();
                // What is written into the page itself (data:) and what the browser makes up (blob:) is no request.
                if !url.starts_with("http://") && !url.starts_with("https://") {
                    return false;
                }
                let said = params["type"].as_str().unwrap_or_default();
                if !self.known.contains_key(id) {
                    self.order.push(id.to_string());
                }
                // A redirect comes under the same number: the request is then the one it led to.
                let request = self.known.entry(id.to_string()).or_default();
                request.url = url.chars().take(2000).collect();
                request.kind = kind_of(said);
                if self.document.is_none() && said == "Document" {
                    self.document = Some(id.to_string());
                }
                if !stays_open(said) {
                    self.flying.insert(id.to_string());
                }
            }
            "Network.responseReceived" => {
                if let Some(request) = self.known.get_mut(id) {
                    request.status = params["response"]["status"].as_u64().unwrap_or_default() as u16;
                    request.mime =
                        params["response"]["mimeType"].as_str().unwrap_or_default().chars().take(120).collect();
                    if let Some(said) = params["type"].as_str() {
                        request.kind = kind_of(said);
                    }
                }
            }
            "Network.loadingFinished" => {
                self.flying.remove(id);
                if let Some(request) = self.known.get_mut(id) {
                    // What came over the wire: packed as the server packed it, with its headers.
                    request.bytes = params["encodedDataLength"].as_f64().unwrap_or_default().max(0.0) as u64;
                }
            }
            "Network.loadingFailed" => {
                self.flying.remove(id);
                if let Some(request) = self.known.get_mut(id) {
                    request.failed = true;
                }
            }
            _ => {}
        }
        false
    }

    fn status(&self) -> u16 {
        self.document.as_ref().and_then(|id| self.known.get(id)).map_or(0, |request| request.status)
    }

    fn list(mut self) -> Vec<Request> {
        self.order.iter().filter_map(|id| self.known.remove(id)).collect()
    }
}

/// The line to the browser: things are told one at a time, and each is answered under its number.
struct Line {
    socket: WebSocketStream<TcpStream>,
    next: u64,
    /// What the browser said by itself while an answer was waited for, oldest first.
    said: VecDeque<Value>,
}

impl Line {
    async fn open(address: &str) -> Result<Line> {
        let authority =
            authority_of(address).ok_or_else(|| anyhow!("The browser named no address to talk to it at."))?;
        let stream = TcpStream::connect(authority).await.context("The browser did not take the connection")?;
        let (socket, _) = tokio_tungstenite::client_async(address, stream)
            .await
            .context("The browser did not take the connection")?;
        Ok(Line { socket, next: 0, said: VecDeque::new() })
    }

    /// The next thing the browser says, read or not. `None` when it says nothing for `patience`.
    async fn hear(&mut self, patience: Duration) -> Result<Option<Value>> {
        let until = Instant::now() + patience;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let message = match tokio::time::timeout(left, self.socket.next()).await {
                Err(_) => return Ok(None),
                Ok(None) => bail!("The browser ended in the middle of the measurement."),
                Ok(Some(message)) => message.context("The browser ended in the middle of the measurement")?,
            };
            match message {
                Message::Text(text) => {
                    return serde_json::from_str(text.as_str())
                        .map(Some)
                        .context("The browser said something that cannot be read");
                }
                Message::Close(_) => bail!("The browser ended in the middle of the measurement."),
                _ => {}
            }
        }
    }

    /// Tells the browser one thing and waits for its answer. What it says meanwhile is kept for `event`.
    async fn tell(&mut self, session: Option<&str>, method: &str, params: Value) -> Result<Value> {
        self.next += 1;
        let id = self.next;
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = json!(session);
        }
        self.socket.send(Message::Text(message.to_string().into())).await.context("The browser stopped listening")?;
        let until = Instant::now() + ANSWER_LIMIT;
        loop {
            let left = until.saturating_duration_since(Instant::now());
            let Some(answer) = self.hear(left).await? else {
                bail!("The browser did not answer within {} seconds ({method}).", ANSWER_LIMIT.as_secs());
            };
            if answer["id"].as_u64() != Some(id) {
                if answer.get("id").is_none() {
                    if self.said.len() >= MOST_WAITING {
                        self.said.pop_front();
                    }
                    self.said.push_back(answer);
                }
                continue;
            }
            if let Some(refused) = answer.get("error") {
                bail!("The browser refused {method}: {}", refused["message"].as_str().unwrap_or("it did not say why"));
            }
            return Ok(answer["result"].clone());
        }
    }

    /// The next thing the browser said by itself. `None` when it says nothing for `patience`.
    async fn event(&mut self, patience: Duration) -> Result<Option<Value>> {
        match self.said.pop_front() {
            Some(waiting) => Ok(Some(waiting)),
            None => self.hear(patience).await,
        }
    }
}

/// The last thing the browser printed that says anything, to quote when it fails.
type LastWords = Arc<Mutex<String>>;

/// A browser started for one measurement.
pub struct Chrome {
    line: Line,
    child: Child,
    /// What the browser calls itself to a site, before it is made to fit a profile.
    own_agent: String,
    /// The folder of its profile. Removed when this is dropped, after the browser was stopped.
    scratch: Scratch,
}

impl Chrome {
    /// Starts the browser and waits until it can be talked to.
    pub async fn start(browser: &Browser, data_dir: &Path) -> Result<Chrome> {
        let scratch = Scratch::new(data_dir, "vitals")?;
        let profile = scratch.0.join("profile");
        let mut command = Command::new(&browser.program);
        command
            .args(browser_args(&profile))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // What the core was configured with is the core's own business.
        for (name, _) in std::env::vars_os() {
            if name.to_string_lossy().starts_with("AE_") {
                command.env_remove(&name);
            }
        }
        #[cfg(unix)]
        {
            // The head of a group of its own: the group is how its helpers are stopped with it.
            command.process_group(0);
            // SAFETY: the function only calls `fcntl`, which is safe between `fork` and `exec`.
            unsafe { command.pre_exec(crate::acp::leave_others_streams) };
        }
        // A program without a window of its own would otherwise flash a console over the desktop app.
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);

        let mut child = command.spawn().with_context(|| format!("Could not start {}", browser.program.display()))?;
        let (told, mut address) = tokio::sync::oneshot::channel::<String>();
        let last_words: LastWords = Arc::default();
        if let Some(stderr) = child.stderr.take() {
            let last_words = last_words.clone();
            // Read to its end, long after the address was said: a browser nobody listens to would
            // stop when the pipe is full.
            tokio::spawn(async move {
                let mut told = Some(told);
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    match (listening_at(&line), told.take()) {
                        (Some(address), Some(told)) => drop(told.send(address.to_string())),
                        (_, unsaid) => {
                            told = unsaid;
                            if !line.trim().is_empty() {
                                *last_words.lock().unwrap() = line.trim().chars().take(300).collect();
                            }
                        }
                    }
                }
            });
        }
        // From here on the browser is stopped whenever this function gives up.
        let mut starting = Starting { child: Some(child), scratch: Some(scratch) };
        let address = starting.address(&mut address, &profile, &browser.name, &last_words).await?;
        let mut line = Line::open(&address).await?;
        let version = line.tell(None, "Browser.getVersion", json!({})).await?;
        let own_agent = version["userAgent"].as_str().unwrap_or_default().to_string();
        let (child, scratch) = starting.started();
        Ok(Chrome { line, child, own_agent, scratch })
    }

    /// Loads a page once, in a page of its own that has seen nothing before, and gives what was measured.
    pub async fn load(&mut self, url: &str, profile: &Profile, stop: &AtomicBool) -> Result<Loaded, Failed> {
        // A context of its own for each load: no cache, no cookies and no storage of the load before.
        let context = self.line.tell(None, "Target.createBrowserContext", json!({ "disposeOnDetach": true })).await?;
        let context = context["browserContextId"].as_str().unwrap_or_default().to_string();
        let opened = self.load_in(&context, url, profile, stop).await;
        // The page goes whatever came of it. A browser that is past answering is stopped by the caller.
        let _ = self.line.tell(None, "Target.disposeBrowserContext", json!({ "browserContextId": context })).await;
        opened
    }

    async fn load_in(
        &mut self,
        context: &str,
        url: &str,
        profile: &Profile,
        stop: &AtomicBool,
    ) -> Result<Loaded, Failed> {
        let line = &mut self.line;
        let made = json!({ "url": "about:blank", "browserContextId": context });
        let target = line.tell(None, "Target.createTarget", made).await?;
        let target = target["targetId"].as_str().unwrap_or_default().to_string();
        let attached = line.tell(None, "Target.attachToTarget", json!({ "targetId": target, "flatten": true })).await?;
        let session = attached["sessionId"].as_str().unwrap_or_default().to_string();
        let page = Some(session.as_str());

        line.tell(page, "Page.enable", json!({})).await?;
        line.tell(page, "Network.enable", json!({})).await?;
        line.tell(page, "Network.setCacheDisabled", json!({ "cacheDisabled": true })).await?;
        let screen = json!({
            "width": profile.width, "height": profile.height,
            "deviceScaleFactor": profile.scale, "mobile": profile.mobile,
        });
        line.tell(page, "Emulation.setDeviceMetricsOverride", screen).await?;
        let agent = json!({ "userAgent": user_agent(&self.own_agent, profile.mobile) });
        line.tell(page, "Emulation.setUserAgentOverride", agent).await?;
        if profile.mobile {
            line.tell(page, "Emulation.setTouchEmulationEnabled", json!({ "enabled": true })).await?;
        }
        if let Some(network) = &profile.network {
            let slowed = json!({
                "offline": false, "latency": network.delay_ms,
                // The browser counts in bytes a second.
                "downloadThroughput": network.down_kbit * 1000.0 / 8.0,
                "uploadThroughput": network.up_kbit * 1000.0 / 8.0,
            });
            line.tell(page, "Network.emulateNetworkConditions", slowed).await?;
        }
        if profile.cpu > 1.0 {
            line.tell(page, "Emulation.setCPUThrottlingRate", json!({ "rate": profile.cpu })).await?;
        }
        line.tell(page, "Page.addScriptToEvaluateOnNewDocument", json!({ "source": PAGE_SCRIPT })).await?;

        // What was said about the empty page is not about this load.
        line.said.clear();
        let started = Instant::now();
        let went = line.tell(page, "Page.navigate", json!({ "url": url })).await?;
        if let Some(why) = went["errorText"].as_str().filter(|why| !why.is_empty()) {
            return Err(Failed::Unanswered(why.to_string()));
        }
        let mut requests = Requests::default();
        let mut loaded = false;
        // The last moment the page was seen busy: not loaded yet, or with a request on its way.
        let mut busy_at = Instant::now();
        let quiet = loop {
            if stop.load(Ordering::Relaxed) {
                return Err(Failed::Stopped);
            }
            // Short waits, so a stop is heard and the quiet is noticed without anything being said.
            if let Some(event) = line.event(Duration::from_millis(100)).await? {
                // Only what this page says: a context that is going may still speak.
                if event["sessionId"].as_str() == page {
                    loaded |= requests.take(&event);
                }
            }
            if !loaded || !requests.flying.is_empty() {
                busy_at = Instant::now();
            }
            if busy_at.elapsed() >= QUIET {
                break true;
            }
            if started.elapsed() >= LOAD_LIMIT {
                break false;
            }
        };
        let asked = json!({ "expression": "window.__aeVitals ? window.__aeVitals.read() : ''", "returnByValue": true });
        let noted = line.tell(page, "Runtime.evaluate", asked).await?;
        let noted = noted["result"]["value"].as_str().unwrap_or_default();
        if noted.is_empty() {
            return Err(Failed::Broken(anyhow!(
                "The page was loaded, but what was noted in it could not be read: it may have replaced itself with something that is not a page."
            )));
        }
        let mut measured: Loaded = serde_json::from_str(noted).context("What was noted in the page cannot be read")?;
        measured.status = requests.status();
        measured.requests = requests.list();
        measured.time_requests();
        measured.quiet = quiet;
        let _ = line.tell(None, "Target.closeTarget", json!({ "targetId": target })).await;
        Ok(measured)
    }

    /// Ends the browser: asked first, so it can put its profile down, then stopped with all its helpers.
    pub async fn close(mut self) {
        let _ = tokio::time::timeout(CLOSE_LIMIT, self.line.tell(None, "Browser.close", json!({}))).await;
        let pid = self.child.id();
        // Waited for without being collected, as every program the core runs is: until it is collected
        // its number still names its own family, so what is left of the family can be stopped by it.
        let ended = tokio::time::timeout(CLOSE_LIMIT, crate::tools::ended(&mut self.child, pid)).await.is_ok();
        // On Windows a family is found through its living head, so it is stopped only when that still runs.
        if let Some(pid) = pid
            && (cfg!(unix) || !ended)
        {
            crate::acp::kill_family(pid);
        }
        if !ended {
            let _ = self.child.start_kill();
        }
        let _ = tokio::time::timeout(CLOSE_LIMIT, self.child.wait()).await;
        // A helper that was writing as it was stopped may leave a file behind the first sweep.
        for _ in 0..20 {
            if std::fs::remove_dir_all(&self.scratch.0).is_ok() || !self.scratch.0.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }
}

impl Drop for Chrome {
    fn drop(&mut self) {
        // The measurement was dropped half way, or `close` has been here already: either way
        // nothing of the browser is left running. Its profile goes with `scratch`, right after.
        stop_family(&mut self.child);
    }
}

/// Stops the browser with the helpers it started. Safe on one that has ended.
fn stop_family(child: &mut Child) {
    // A browser that was collected has no number any more, and its number may be another program's by now.
    if let Some(pid) = child.id() {
        crate::acp::kill_family(pid);
        let _ = child.start_kill();
    }
}

/// A browser that is starting: stopped, with its profile removed, if the start is given up.
struct Starting {
    child: Option<Child>,
    scratch: Option<Scratch>,
}

impl Starting {
    /// Waits for the browser to say where it listens.
    async fn address(
        &mut self,
        said: &mut tokio::sync::oneshot::Receiver<String>,
        profile: &Path,
        name: &str,
        last_words: &LastWords,
    ) -> Result<String> {
        let child = self.child.as_mut().expect("the browser was started");
        let port_file: PathBuf = profile.join("DevToolsActivePort");
        let until = Instant::now() + START_LIMIT;
        let mut said_open = true;
        loop {
            if said_open {
                match said.try_recv() {
                    Ok(address) => return Ok(address),
                    Err(tokio::sync::oneshot::error::TryRecvError::Closed) => said_open = false,
                    Err(tokio::sync::oneshot::error::TryRecvError::Empty) => {}
                }
            }
            if let Some(address) = std::fs::read_to_string(&port_file).ok().as_deref().and_then(listening_by_file) {
                return Ok(address);
            }
            if let Ok(Some(status)) = child.try_wait() {
                // Its last line has to be read by the task that reads its output: a moment for that.
                tokio::time::sleep(Duration::from_millis(100)).await;
                let words = last_words.lock().unwrap().clone();
                let words = if words.is_empty() { format!("it ended with {status} and said nothing") } else { words };
                bail!("{name} ended as soon as it was started, so nothing was measured. It said: {words}");
            }
            if Instant::now() >= until {
                let words = last_words.lock().unwrap().clone();
                let words = if words.is_empty() {
                    "It said nothing.".to_string()
                } else {
                    format!("The last it said: {words}")
                };
                bail!(
                    "{name} did not start within {} seconds, so nothing was measured. {words}",
                    START_LIMIT.as_secs()
                );
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    fn started(mut self) -> (Child, Scratch) {
        (self.child.take().expect("the browser was started"), self.scratch.take().expect("the profile was made"))
    }
}

impl Drop for Starting {
    fn drop(&mut self) {
        if let Some(child) = &mut self.child {
            stop_family(child);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_browser_is_started_without_a_window_on_a_port_it_picks_with_a_profile_of_its_own() {
        let args = browser_args(Path::new("/data/tmp/vitals/1/profile"));
        let words: Vec<String> = args.iter().map(|word| word.to_string_lossy().into_owned()).collect();
        assert_eq!(words[0], "--headless=new");
        for expected in [
            "--remote-debugging-port=0",
            "--user-data-dir=/data/tmp/vitals/1/profile",
            "--disable-background-networking",
        ] {
            assert!(words.iter().any(|word| word == expected), "{expected} is missing from {words:?}");
        }
        assert_eq!(words.last().unwrap(), "about:blank", "it opens no page of anybody's until it is told to");
    }

    #[test]
    fn where_the_browser_listens_is_read_off_its_own_words_or_its_file() {
        let line = "\nDevTools listening on ws://127.0.0.1:59995/devtools/browser/5c5d5184-6987\r";
        assert_eq!(listening_at(line), Some("ws://127.0.0.1:59995/devtools/browser/5c5d5184-6987"));
        assert_eq!(listening_at("[1216/203011.512:ERROR:something.cc(12)] No usable sandbox!"), None);
        assert_eq!(listening_at("DevTools listening on nothing"), None);

        assert_eq!(
            listening_by_file("59995\n/devtools/browser/5c5d5184-6987\n").as_deref(),
            Some("ws://127.0.0.1:59995/devtools/browser/5c5d5184-6987")
        );
        // Half written: the port is there and the path is not yet.
        assert_eq!(listening_by_file("59995\n"), None);
        assert_eq!(listening_by_file(""), None);
        assert_eq!(authority_of("ws://127.0.0.1:59995/devtools/browser/x"), Some("127.0.0.1:59995"));
        assert_eq!(authority_of("http://127.0.0.1:59995/"), None);
    }

    #[test]
    fn the_browser_names_itself_as_one_with_a_window_and_as_a_phone_for_the_phone() {
        let own = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36";
        assert_eq!(
            user_agent(own, false),
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
        );
        assert_eq!(
            user_agent(own, true),
            "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36"
        );
        // A name of another shape is left as it is: better the browser's own than a made-up one.
        assert_eq!(user_agent("SomeBrowser/1.0", true), "SomeBrowser/1.0");
    }

    fn said(method: &str, params: Value) -> Value {
        json!({ "method": method, "params": params, "sessionId": "S" })
    }

    #[test]
    fn the_requests_of_a_load_are_gathered_with_their_kind_and_weight() {
        let mut requests = Requests::default();
        let sent = |id: &str, url: &str, kind: &str| {
            said("Network.requestWillBeSent", json!({ "requestId": id, "type": kind, "request": { "url": url } }))
        };
        let answered = |id: &str, status: u16, mime: &str, kind: &str| {
            said(
                "Network.responseReceived",
                json!({ "requestId": id, "type": kind, "response": { "status": status, "mimeType": mime } }),
            )
        };
        let done = |id: &str, bytes: u64| {
            said("Network.loadingFinished", json!({ "requestId": id, "encodedDataLength": bytes }))
        };

        assert!(!requests.take(&sent("1", "http://localhost:5173/tea", "Document")));
        assert!(!requests.take(&answered("1", 200, "text/html", "Document")));
        requests.take(&sent("2", "http://localhost:5173/hero.png", "Image"));
        // A picture written into the page itself is no request.
        requests.take(&sent("3", "data:image/png;base64,iVBOR", "Image"));
        // The channel a dev server keeps open to its page is asked for, and never ends.
        requests.take(&sent("4", "http://localhost:5173/events", "EventSource"));
        assert_eq!(requests.flying.len(), 2, "what stays open is not waited for");
        requests.take(&done("1", 1244));
        requests.take(&answered("2", 200, "image/png", "Image"));
        requests.take(&done("2", 18_965));
        assert!(requests.flying.is_empty());
        // A request that broke off is known to have failed, and is not waited for either.
        requests.take(&sent("5", "http://localhost:5173/gone.js", "Script"));
        requests.take(&said("Network.loadingFailed", json!({ "requestId": "5" })));
        assert!(requests.flying.is_empty());
        assert!(requests.take(&said("Page.loadEventFired", json!({}))), "the page says when it has loaded");

        assert_eq!(requests.status(), 200);
        let list = requests.list();
        let seen: Vec<(&str, Kind, u64, bool)> =
            list.iter().map(|one| (one.url.as_str(), one.kind, one.bytes, one.failed)).collect();
        assert_eq!(
            seen,
            [
                ("http://localhost:5173/tea", Kind::Document, 1244, false),
                ("http://localhost:5173/hero.png", Kind::Picture, 18_965, false),
                ("http://localhost:5173/events", Kind::Other, 0, false),
                ("http://localhost:5173/gone.js", Kind::Script, 0, true),
            ]
        );
        assert_eq!(list[1].mime, "image/png");
    }

    #[test]
    fn a_redirect_is_the_request_it_led_to_and_the_page_answers_with_its_last_status() {
        let mut requests = Requests::default();
        let sent = |url: &str| {
            said(
                "Network.requestWillBeSent",
                json!({ "requestId": "1", "type": "Document", "request": { "url": url } }),
            )
        };
        requests.take(&sent("http://localhost:5173/old"));
        requests.take(&sent("http://localhost:5173/tea"));
        requests.take(&said(
            "Network.responseReceived",
            json!({ "requestId": "1", "type": "Document", "response": { "status": 404, "mimeType": "text/html" } }),
        ));
        assert_eq!(requests.status(), 404);
        let list = requests.list();
        assert_eq!((list.len(), list[0].url.as_str()), (1, "http://localhost:5173/tea"));
    }
}
