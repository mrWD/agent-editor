//! The door between the core and the interface.
//!
//! One WebSocket per interface. Three kinds of JSON messages travel on it:
//!
//! - interface to core, a command: `{ "id": 1, "method": "tasks.create", "params": {...} }`
//! - core to interface, its answer: `{ "id": 1, "result": ... }` or `{ "id": 1, "error": { "message": ... } }`
//! - core to interface, an event nobody asked for: `{ "event": "task.event", "data": {...} }`
//!
//! Terminal output and keystrokes are raw bytes, so they travel as binary
//! messages: one byte that says what it is, the terminal's number as four
//! bytes, then the bytes themselves.

use crate::integrations::Tracker;
use crate::lsp::Lsp;
use crate::marks::Author;
use crate::runner::Runner;
use crate::search::Search;
use crate::startup::Desktop;
use crate::tasks::Manager;
use crate::terminals::{TermEvent, Terminals};
use anyhow::{Result, anyhow, bail};
use axum::extract::State;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::http::HeaderValue;
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::broadcast::error::RecvError;
use tower_http::services::{ServeDir, ServeFile};

/// How often the core looks at what may be due: requests that merge by
/// themselves, automations. `AE_WATCH_EVERY_MS` shortens it for tests.
fn watch_every() -> std::time::Duration {
    let ms = std::env::var("AE_WATCH_EVERY_MS").ok().and_then(|text| text.parse::<u64>().ok()).unwrap_or(45_000);
    std::time::Duration::from_millis(ms.max(200))
}

/// What every request handler can reach.
#[derive(Clone)]
pub struct AppState {
    pub manager: Arc<Manager>,
    pub terminals: Arc<Terminals>,
    pub search: Arc<Search>,
    pub runner: Arc<Runner>,
    /// The language servers of every task.
    pub lsp: Arc<Lsp>,
    /// The relays the Preview view shows running apps through.
    pub previews: Arc<crate::preview::Previews>,
    /// What the desktop app lends to the core. `None` when the core runs on its own.
    pub desktop: Option<Desktop>,
}

impl AppState {
    /// Starts looking, now and then, at the requests that were asked to merge
    /// by themselves. Does nothing outside a running core (in a plain unit test).
    pub fn watch_requests(&self) {
        let Ok(runtime) = tokio::runtime::Handle::try_current() else { return };
        // Tasks that waited for an agent's limit to reset when the core stopped wait on.
        self.manager.limit_waits_resume();
        let state = self.clone();
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(watch_every()).await;
                state.auto_merge_round().await;
                state.automations_round().await;
                // With no window open, nobody else would notice that a request's checks failed or went green.
                state.manager.requests_round().await;
            }
        });
        // The load of the computer is looked at far more often, and on its own: a slow answer of a
        // code host must not hold it up.
        let manager = self.manager.clone();
        runtime.spawn(async move {
            loop {
                tokio::time::sleep(manager.load_every()).await;
                manager.load_round().await;
            }
        });
    }

    /// Lets the automations do what is due: by the clock, by a new issue, by a
    /// request that was merged on its host.
    pub async fn automations_round(&self) {
        self.manager.automations_tick(crate::tasks::now_ms()).await;
        let manager = self.manager.clone();
        let Ok(clean) = tokio::task::spawn_blocking(move || manager.merged_elsewhere()).await else { return };
        self.clean_up_all(clean).await;
    }

    /// Finishes tasks an automation decided to clean up: stops what they run,
    /// removes the working copy and the branch, archives them.
    async fn clean_up_all(&self, tasks: Vec<String>) {
        for task_id in tasks {
            self.stop_everything(&task_id).await;
            if let Err(error) = self.manager.clean_up(&task_id, true, true).await {
                tracing::debug!("Could not clean up {task_id}: {error:#}");
            }
        }
    }

    /// Merges every request that was asked to merge by itself and can merge
    /// now, with the cleaning up the user chose when asking.
    pub async fn auto_merge_round(&self) {
        let manager = self.manager.clone();
        let Ok(due) = tokio::task::spawn_blocking(move || manager.auto_merge_due()).await else { return };
        for (task_id, mut options) in due {
            options["taskId"] = json!(task_id);
            // The same steps as "Merge now", so a merge is a merge however it was started.
            match dispatch(self, "mr.merge", &options).await {
                Ok(_) => self.manager.auto_merge_done(&task_id),
                Err(error) => self.manager.auto_merge_failed(&task_id, &format!("{error:#}")),
            }
        }
    }

    pub fn new(manager: Arc<Manager>) -> Self {
        Self::listening_on(manager, None)
    }

    /// The state of a core that listens on `port`. What the core was configured
    /// with is kept out of the programs it starts for the user.
    pub fn listening_on(manager: Arc<Manager>, port: Option<u16>) -> Self {
        let mut own: Vec<String> =
            std::env::vars().map(|(name, _)| name).filter(|name| name.starts_with("AE_")).collect();
        // `PORT` is the core's only when it names the core's own port; otherwise it is the user's.
        if port.is_some_and(|port| std::env::var("PORT").ok().as_deref() == Some(port.to_string().as_str())) {
            own.push("PORT".into());
        }
        manager.checks.set_scrub(own.clone());
        if let Some(port) = port {
            manager.set_mcp_base(format!("http://127.0.0.1:{port}"));
        }
        let terminals = Terminals::without(own);
        // Tests keep their shells out of the user's own settings and history.
        let terminals = Arc::new(match manager.shells_apart() {
            Some(dir) => terminals.remembering_in(&dir),
            None => terminals,
        });
        // An agent that does not speak the protocol runs in one of them.
        manager.lend_terminals(terminals.clone());
        let runner = Arc::new(Runner::new(terminals.clone(), manager.docker_path(), manager.data_dir().to_path_buf()));
        let lsp = Arc::new(Lsp::new(manager.clone()));
        let previews = Arc::new(crate::preview::Previews::new());
        // A check of a task's site that runs by itself finds the site and the browser through them.
        manager.lend_previews(previews.clone());
        Self { manager, terminals, search: Arc::new(Search::new()), runner, lsp, previews, desktop: None }
    }

    /// The desktop app, when the one who asks is the app's own window. `otherwise` is what anyone else is told.
    fn desktop_for(&self, params: &Value, otherwise: &str) -> Result<&Desktop> {
        let key = params.get("key").and_then(Value::as_str);
        self.desktop.as_ref().filter(|desktop| key == Some(desktop.key.as_str())).ok_or_else(|| anyhow!("{otherwise}"))
    }

    /// The task's project name and folder, which is what running it needs.
    fn run_place(&self, task_id: &str) -> Result<(String, PathBuf)> {
        let task = self.manager.task(task_id)?;
        Ok((self.manager.project_name(&task.row.project_id), PathBuf::from(task.row.cwd)))
    }

    /// Stops what a task runs and removes its containers and volumes. For a task that is finished for good.
    pub(crate) async fn stop_everything(&self, task_id: &str) {
        self.terminals.close_task(task_id);
        self.manager.stop_checks(Some(task_id));
        self.manager.tests.stop(Some(task_id));
        self.lsp.stop_task(task_id).await;
        self.previews.close(task_id).await;
        // The copy of the base that was kept to measure the task against goes with it.
        crate::perf::forget(self.manager.data_dir(), task_id);
        if let Ok((project, root)) = self.run_place(task_id) {
            let runner = self.runner.clone();
            let id = task_id.to_string();
            let _ = tokio::task::spawn_blocking(move || runner.remove(&id, &project, &root)).await;
        }
    }
}

/// Binary message, core to interface: bytes a terminal printed.
const FRAME_OUTPUT: u8 = 1;
/// Binary message, core to interface: clear the terminal, then show these bytes.
/// Sent when an interface joins a terminal that already has output.
const FRAME_REPLACE: u8 = 2;
/// Binary message, interface to core: bytes the user typed.
const FRAME_INPUT: u8 = 1;

fn frame(kind: u8, term_id: u32, bytes: &[u8]) -> Vec<u8> {
    let mut message = Vec::with_capacity(5 + bytes.len());
    message.push(kind);
    message.extend_from_slice(&term_id.to_be_bytes());
    message.extend_from_slice(bytes);
    message
}

/// The terminals one interface is showing: terminal number -> how many of its
/// bytes this interface already has.
type Attached = HashMap<u32, u64>;

/// What a service of a task sends to the editor: where it stood, and its traces. Both are taken
/// from whoever knows a task by its id, and neither gives anything back.
fn sent_by_services<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
    Arc<Manager>: axum::extract::FromRef<S>,
{
    Router::new()
        .route(
            "/profile/{task}",
            axum::routing::post(profile).layer(axum::extract::DefaultBodyLimit::max(crate::api::profile::MAX_BODY)),
        )
        .route(
            "/otlp/{task}/v1/traces",
            axum::routing::post(traces).layer(axum::extract::DefaultBodyLimit::max(crate::api::traces::MAX_BODY)),
        )
}

impl axum::extract::FromRef<AppState> for Arc<Manager> {
    fn from_ref(state: &AppState) -> Self {
        state.manager.clone()
    }
}

/// The routes of the door for containers: what a service sends, and nothing else. The
/// interface, the commands and the tools of agents are not behind it: a container is a program
/// like any other, and what it can reach of the editor is what it needs.
pub fn router_for_containers(manager: Arc<Manager>) -> Router {
    sent_by_services().with_state(manager)
}

/// How the door for containers is opened (see `Runner::door_for_containers`): listening starts at
/// the address asked for, on the port the editor itself has when that is free there, so that a
/// rule of a firewall written once keeps holding. Must be made inside the runtime that serves.
pub fn door_for_containers(manager: Arc<Manager>, prefer: u16) -> crate::runner::Door {
    let runtime = tokio::runtime::Handle::current();
    Box::new(move |at| {
        let listener = std::net::TcpListener::bind(std::net::SocketAddr::new(at, prefer))
            .or_else(|_| std::net::TcpListener::bind(std::net::SocketAddr::new(at, 0)))?;
        listener.set_nonblocking(true)?;
        let port = listener.local_addr()?.port();
        let router = router_for_containers(manager.clone());
        runtime.spawn(async move {
            match tokio::net::TcpListener::from_std(listener) {
                Ok(listener) => {
                    if let Err(error) = axum::serve(listener, router).await {
                        tracing::debug!("The door for containers closed: {error:#}");
                    }
                }
                Err(error) => tracing::debug!("The door for containers could not be served: {error:#}"),
            }
        });
        tracing::info!("Containers reach the editor at http://{at}:{port}");
        Ok(port)
    })
}

/// Builds the HTTP routes. `ui_dir`, when given, is served as the interface.
pub fn router(state: AppState, ui_dir: Option<PathBuf>) -> Router {
    state.watch_requests();
    let api = Router::new()
        .route("/api/health", get(health))
        .route("/ws", get(upgrade))
        .route("/mcp/{key}", axum::routing::post(mcp))
        .merge(sent_by_services())
        .route("/api/picture/{task}/{id}", get(picture))
        .route("/api/attached/{task}/{id}", get(attached))
        .route("/api/tracker/picture", get(tracker_picture))
        .with_state(state);
    match ui_dir {
        Some(dir) => {
            // Unknown paths fall back to index.html so links inside the interface survive a reload.
            let index = ServeFile::new(dir.join("index.html"));
            api.fallback_service(ServeDir::new(dir).fallback(index))
                .layer(axum::middleware::map_response(never_keep_pages))
        }
        None => api,
    }
}

/// Tells the browser not to keep the page that starts the interface.
///
/// That page names the script files of one build. A kept copy of it, shown
/// after the interface was built anew or the app was updated, would ask for
/// files that are gone and leave an empty window. The script files themselves
/// may be kept: a new build gives them new names.
async fn never_keep_pages(mut response: Response) -> Response {
    let is_page = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|kind| kind.to_str().ok())
        .is_some_and(|kind| kind.starts_with("text/html"));
    if is_page {
        response.headers_mut().insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

/// Serves on `listener` until `stop` is done, then stops every terminal and every agent.
pub async fn serve_until(
    listener: tokio::net::TcpListener,
    state: AppState,
    ui_dir: Option<PathBuf>,
    stop: impl Future<Output = ()> + Send + 'static,
) -> Result<()> {
    let manager = state.manager.clone();
    let terminals = state.terminals.clone();
    let lsp = state.lsp.clone();
    let previews = state.previews.clone();
    axum::serve(listener, router(state, ui_dir)).with_graceful_shutdown(stop).await?;
    terminals.close_all();
    lsp.stop_all().await;
    previews.close_all().await;
    manager.stop_all().await;
    Ok(())
}

/// The editor's own tools, as agents call them. The key in the address says which task's agent is asking.
async fn mcp(
    State(state): State<AppState>,
    axum::extract::Path(key): axum::extract::Path<String>,
    Json(message): Json<Value>,
) -> axum::response::Response {
    let Some(task_id) = state.manager.mcp_task(&key) else {
        return (axum::http::StatusCode::NOT_FOUND, "No such key").into_response();
    };
    let manager = state.manager.clone();
    let answer = tokio::task::spawn_blocking(move || manager.mcp_answer(&task_id, &message)).await.ok().flatten();
    match answer {
        Some(answer) => Json(answer).into_response(),
        // A message that wants no answer is only taken note of.
        None => axum::http::StatusCode::ACCEPTED.into_response(),
    }
}

/// Where a task's service stood, every few milliseconds: what the sampler the editor loaded into
/// it saw (see `api::profile`).
async fn profile(
    State(manager): State<Arc<Manager>>,
    axum::extract::Path(task): axum::extract::Path<String>,
    body: axum::body::Bytes,
) -> axum::response::Response {
    if manager.cwd(&task).is_err() {
        return (axum::http::StatusCode::NOT_FOUND, "No such task").into_response();
    }
    match crate::api::profile::take_in(&task, &body) {
        Ok(_) => axum::http::StatusCode::NO_CONTENT.into_response(),
        Err(error) => (axum::http::StatusCode::BAD_REQUEST, format!("{error:#}")).into_response(),
    }
}

/// What a task's service did for the requests the editor sent it: OpenTelemetry's traces, posted
/// the way its exporters post them. Only the traces the editor asked for are kept.
async fn traces(
    State(manager): State<Arc<Manager>>,
    axum::extract::Path(task): axum::extract::Path<String>,
    headers: axum::http::HeaderMap,
    body: axum::body::Bytes,
) -> axum::response::Response {
    if manager.cwd(&task).is_err() {
        return (axum::http::StatusCode::NOT_FOUND, "No such task").into_response();
    }
    let said = |name: &str| headers.get(name).and_then(|value| value.to_str().ok()).unwrap_or_default().to_string();
    let (kind, encoding) = (said("content-type"), said("content-encoding"));
    let json = kind.to_ascii_lowercase().contains("json");
    let taken = tokio::task::spawn_blocking(move || crate::api::traces::take_in(&task, &body, &kind, &encoding)).await;
    match taken {
        // The answer is an empty message in the encoding that was sent: nothing was refused.
        Ok(Ok(_)) if json => ([(CONTENT_TYPE, "application/json")], "{}").into_response(),
        Ok(Ok(_)) => ([(CONTENT_TYPE, "application/x-protobuf")], Vec::<u8>::new()).into_response(),
        Ok(Err(error)) => (axum::http::StatusCode::BAD_REQUEST, format!("{error:#}")).into_response(),
        Err(_) => axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// A picture the user put into a message, for the conversation to show.
async fn picture(
    State(state): State<AppState>,
    axum::extract::Path((task, id)): axum::extract::Path<(String, String)>,
) -> axum::response::Response {
    let Some((path, kind)) = state.manager.picture(&task, &id) else {
        return (axum::http::StatusCode::NOT_FOUND, "No such picture").into_response();
    };
    match tokio::fs::read(path).await {
        Ok(bytes) => (
            [
                (axum::http::header::CONTENT_TYPE, kind),
                // A kept picture never changes; it is nobody's but this browser's.
                (axum::http::header::CACHE_CONTROL, "private, max-age=31536000, immutable"),
                (axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        Err(_) => (axum::http::StatusCode::NOT_FOUND, "No such picture").into_response(),
    }
}

/// A file or a text the user sent along with a message, for the conversation to open.
///
/// What is kept came from anywhere, so nothing of it may run in the page: text is given as plain
/// text whatever it holds (a page of HTML and an SVG are text here), and everything else is only
/// ever saved as a file, never shown.
async fn attached(
    State(state): State<AppState>,
    axum::extract::Path((task, id)): axum::extract::Path<(String, String)>,
) -> axum::response::Response {
    let manager = state.manager.clone();
    let found = tokio::task::spawn_blocking(move || manager.attached(&task, &id)).await.ok().flatten();
    let Some((path, name, text)) = found else {
        return (axum::http::StatusCode::NOT_FOUND, "No such file").into_response();
    };
    let Ok(bytes) = tokio::fs::read(path).await else {
        return (axum::http::StatusCode::NOT_FOUND, "No such file").into_response();
    };
    let (kind, how) = if text {
        ("text/plain; charset=utf-8", "inline".to_string())
    } else {
        ("application/octet-stream", format!("attachment; filename*=UTF-8''{}", name_for_header(&name)))
    };
    let Ok(how) = axum::http::HeaderValue::from_str(&how) else {
        return (axum::http::StatusCode::NOT_FOUND, "No such file").into_response();
    };
    (
        [
            (axum::http::header::CONTENT_TYPE, axum::http::HeaderValue::from_static(kind)),
            (axum::http::header::CONTENT_DISPOSITION, how),
            // A kept file never changes; it is nobody's but this browser's.
            (
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("private, max-age=31536000, immutable"),
            ),
            (axum::http::header::X_CONTENT_TYPE_OPTIONS, axum::http::HeaderValue::from_static("nosniff")),
            // Should a browser show it after all, nothing in it runs and it reaches nothing.
            (
                axum::http::header::CONTENT_SECURITY_POLICY,
                axum::http::HeaderValue::from_static("sandbox; default-src 'none'"),
            ),
        ],
        bytes,
    )
        .into_response()
}

/// The name of a file as a header carries it: every byte that is not a plain letter, digit, dot or dash written out.
fn name_for_header(name: &str) -> String {
    name.bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' => (byte as char).to_string(),
            other => format!("%{other:02X}"),
        })
        .collect()
}

/// What names a picture of a tracker: the project it belongs to and the address the text gave.
#[derive(serde::Deserialize)]
struct TrackerPicture {
    project: String,
    src: String,
}

/// A picture named in an issue or a request, fetched from the tracker with the user's own sign-in.
async fn tracker_picture(
    State(state): State<AppState>,
    axum::extract::Query(asked): axum::extract::Query<TrackerPicture>,
) -> axum::response::Response {
    let manager = state.manager.clone();
    let fetched = tokio::task::spawn_blocking(move || manager.tracker_picture(&asked.project, &asked.src)).await;
    match fetched {
        Ok(Ok((bytes, kind))) => (
            [
                (axum::http::header::CONTENT_TYPE, kind),
                // The tracker may take the picture back or change who may see it: it is not kept for long.
                (axum::http::header::CACHE_CONTROL, "private, max-age=600"),
                (axum::http::header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
            ],
            bytes,
        )
            .into_response(),
        Ok(Err(error)) => (axum::http::StatusCode::NOT_FOUND, format!("{error:#}")).into_response(),
        Err(_) => (axum::http::StatusCode::INTERNAL_SERVER_ERROR, "The picture could not be fetched").into_response(),
    }
}

async fn health() -> Json<Value> {
    Json(json!({ "ok": true, "version": env!("CARGO_PKG_VERSION") }))
}

/// The largest message an interface can send: room for everything one message to an agent may carry.
const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

async fn upgrade(ws: WebSocketUpgrade, State(state): State<AppState>) -> impl IntoResponse {
    // A message may carry files in it: five pictures and ten megabytes of other files, written as text,
    // are more than the sixteen megabytes one frame holds unless told otherwise.
    ws.max_frame_size(MAX_MESSAGE_BYTES)
        .max_message_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| connection(socket, state))
}

async fn connection(socket: WebSocket, state: AppState) {
    // Quiet unless asked for (`RUST_LOG=ae_core=debug`): it answers "did the window ever reach the core?".
    tracing::debug!("An interface connected");
    converse(socket, state).await;
    tracing::debug!("An interface disconnected");
}

/// Talks to one interface until it goes away.
async fn converse(socket: WebSocket, state: AppState) {
    let (mut sink, mut stream) = socket.split();
    let mut events = state.manager.subscribe();
    let mut term_events = state.terminals.subscribe();
    let mut attached = Attached::new();
    // The files this window has open in language servers are closed when it goes away.
    let window = state.lsp.window();
    // Whether this window is in front decides if the user is told things by a notification.
    let looking = state.manager.window_opened();
    // So is the simulator or emulator its Preview shows.
    let watching = state.previews.devices.window();
    // Of the searches of the whole project this window asks for, only the newest is still wanted.
    let _finds = state.search.finds.until_gone(looking.id());
    // Commands run in lanes: one lane per kind of command and task. Inside a
    // lane they run one after another, so their answers come in the order they
    // were asked (the interface counts on "the last answer is the newest").
    // Lanes run side by side: a slow command (git on a large project, a question
    // to GitHub) holds up neither the other lanes nor the events.
    let (answers, mut ready) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let mut lanes: HashMap<String, tokio::sync::mpsc::UnboundedSender<(Value, String, Value)>> = HashMap::new();

    loop {
        tokio::select! {
            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        let (id, method, mut params) = match parse(text.as_str()) {
                            Ok(request) => request,
                            Err(refusal) => {
                                if sink.send(Message::Text(refusal.to_string().into())).await.is_err() {
                                    break;
                                }
                                continue;
                            }
                        };
                        // A language server is shared by every window, so it is told which one is speaking.
                        if method.starts_with("lsp.") && let Some(given) = params.as_object_mut() {
                            given.insert("window".into(), json!(window.id()));
                        }
                        if (method == "notifications.attention"
                            || method == "files.watch"
                            || method == "files.unwatch"
                            || method == "unsaved.flushed")
                            && let Some(given) = params.as_object_mut()
                        {
                            given.insert("window".into(), json!(looking.id()));
                        }
                        if method.starts_with("devices.") && let Some(given) = params.as_object_mut() {
                            given.insert("window".into(), json!(watching.id()));
                        }
                        // Said here, as the request arrives: the search before it may still be
                        // reading files, and stops when it sees that a newer one is waiting.
                        if method == "search.find" && let Some(given) = params.as_object_mut() {
                            given.insert("window".into(), json!(looking.id()));
                            given.insert("ticket".into(), json!(state.search.finds.take(looking.id())));
                        }
                        if !method.starts_with("terminal.") {
                            let lane = lanes.entry(lane_of(&method, &params)).or_insert_with(|| {
                                let (queue, mut waiting) = tokio::sync::mpsc::unbounded_channel::<(Value, String, Value)>();
                                let (state, answers) = (state.clone(), answers.clone());
                                // The lane ends when this connection does: its queue is dropped with `lanes`.
                                tokio::spawn(async move {
                                    while let Some((id, method, params)) = waiting.recv().await {
                                        let outcome = dispatch(&state, &method, &params).await;
                                        if answers.send(reply(id, outcome)).is_err() {
                                            break;
                                        }
                                    }
                                });
                                queue
                            });
                            let _ = lane.send((id, method, params));
                            continue;
                        }
                        // Terminal commands change which terminals this window is shown,
                        // and are quick: they are answered here, in the order they came.
                        let mut frames = Vec::new();
                        let outcome = terminal_command(&state, &mut attached, &mut frames, &method, &params);
                        let frames = if outcome.is_ok() { frames } else { Vec::new() };
                        if sink.send(Message::Text(reply(id, outcome).to_string().into())).await.is_err() {
                            break;
                        }
                        for bytes in frames {
                            if sink.send(Message::Binary(bytes.into())).await.is_err() {
                                break;
                            }
                        }
                    }
                    Some(Ok(Message::Binary(bytes))) => {
                        // Keystrokes. A terminal that has ended simply ignores them.
                        if bytes.len() > 5 && bytes[0] == FRAME_INPUT {
                            let term_id = u32::from_be_bytes([bytes[1], bytes[2], bytes[3], bytes[4]]);
                            if attached.contains_key(&term_id) {
                                let _ = state.terminals.input(term_id, &bytes[5..]);
                                // In an agent's terminal a line the user ends is a message to the agent.
                                state.manager.typed_into(term_id, &bytes[5..]);
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Ok(_)) => continue,
                    Some(Err(_)) => break,
                }
            }
            Some(answer) = ready.recv() => {
                if sink.send(Message::Text(answer.to_string().into())).await.is_err() {
                    break;
                }
            }
            event = events.recv() => {
                let message = match event {
                    Ok(event) => event,
                    // The interface fell behind and events were dropped: tell it to reload.
                    Err(RecvError::Lagged(_)) => json!({ "event": "resync", "data": {} }),
                    Err(RecvError::Closed) => break,
                };
                if sink.send(Message::Text(message.to_string().into())).await.is_err() {
                    break;
                }
            }
            event = term_events.recv() => {
                let outgoing = match event {
                    Ok(TermEvent::Data { term_id, offset, bytes }) => {
                        let Some(have) = attached.get_mut(&term_id) else { continue };
                        let end = offset + bytes.len() as u64;
                        if end <= *have {
                            continue;
                        }
                        // Part of this piece may already be in what was sent on joining.
                        let skip = have.saturating_sub(offset) as usize;
                        *have = end;
                        vec![Message::Binary(frame(FRAME_OUTPUT, term_id, &bytes[skip..]).into())]
                    }
                    Ok(TermEvent::Exit { term_id, task_id, purpose, code, closed }) => {
                        attached.remove(&term_id);
                        let gone = json!({
                            "event": "terminal.exit",
                            "data": { "termId": term_id, "taskId": task_id, "purpose": purpose, "code": code, "closed": closed }
                        });
                        let mut messages = vec![Message::Text(gone.to_string().into())];
                        // A program of the Run tab ended: what the tab shows is no longer true.
                        if purpose != crate::terminals::SHELL {
                            let changed = json!({ "event": "run.changed", "data": { "taskId": task_id } });
                            messages.push(Message::Text(changed.to_string().into()));
                        }
                        messages
                    }
                    // Output was dropped: show each terminal afresh from what the core kept.
                    Err(RecvError::Lagged(_)) => {
                        let mut fresh = Vec::new();
                        for (term_id, have) in attached.iter_mut() {
                            if let Ok((kept, total)) = state.terminals.scrollback(*term_id) {
                                *have = total;
                                fresh.push(Message::Binary(frame(FRAME_REPLACE, *term_id, &kept).into()));
                            }
                        }
                        fresh
                    }
                    Err(RecvError::Closed) => break,
                };
                for message in outgoing {
                    if sink.send(message).await.is_err() {
                        return;
                    }
                }
            }
        }
    }
}

/// Reads one request: its id, the command and the command's parameters.
/// A message that is not a request gives the answer to send back instead.
fn parse(text: &str) -> Result<(Value, String, Value), Value> {
    let Ok(request) = serde_json::from_str::<Value>(text) else {
        return Err(json!({ "id": Value::Null, "error": { "message": "The message is not JSON" } }));
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    let method = request.get("method").and_then(Value::as_str).unwrap_or_default().to_string();
    let params = request.get("params").cloned().unwrap_or(json!({}));
    tracing::trace!("Command {method}");
    Ok((id, method, params))
}

/// Which lane a command runs in: its kind (the part before the dot) and its task.
fn lane_of(method: &str, params: &Value) -> String {
    let kind = method.split('.').next().unwrap_or_default();
    // What is asked about requests is one lane for all tasks: the overview of
    // every task's request and a fresh look at one of them must not overtake each other.
    if kind == "mr" {
        return "mr:".to_string();
    }
    // Trying an agent can take minutes (its first start downloads it). Each try has
    // a lane of its own, so the list of agents is never kept waiting behind one.
    if method == "agents.try" {
        return format!("agents.try:{}", params.get("id").and_then(Value::as_str).unwrap_or_default());
    }
    // Each chat beside a task's own conversation has a lane of its own: starting the agent of
    // one can take minutes, and must keep neither the other chats nor the list of them waiting.
    if kind == "chats"
        && let Some(chat) = params.get("chatId").and_then(Value::as_str)
    {
        return format!("chats:{chat}");
    }
    // Health reads its projects side by side: each in a lane of its own, so one that takes long keeps
    // neither the others nor the rest of Health waiting.
    if method == "health.project" {
        return format!("{method}:{}", params.get("projectId").and_then(Value::as_str).unwrap_or_default());
    }
    let task = params.get("taskId").and_then(Value::as_str).unwrap_or_default();
    // A look through the whole project may take a while on a large one. It has a lane of its
    // own, so the quick search of the same task is never kept waiting behind it.
    if method == "search.find" {
        return format!("{method}:{task}");
    }
    // Each device a task shows has a lane of its own: a simulator that takes minutes to start, or
    // seconds for a picture, keeps neither the pictures of the others nor the list of devices waiting.
    // What the Mirror has a device repeat goes beside that lane, so it never waits behind a picture.
    if kind == "devices"
        && let Some(slot) = params.get("slot").and_then(Value::as_str)
    {
        if method == "devices.mirror" || method == "devices.repeat" {
            return format!("devices.mirror:{task}:{slot}");
        }
        return format!("devices:{task}:{slot}");
    }
    format!("{kind}:{task}")
}

/// The answer to a request, as it travels to the interface.
fn reply(id: Value, outcome: Result<Value>) -> Value {
    match outcome {
        Ok(result) => json!({ "id": id, "result": result }),
        Err(error) => json!({ "id": id, "error": { "message": format!("{error:#}") } }),
    }
}

fn number_param(params: &Value, name: &str) -> Result<u64> {
    params.get(name).and_then(Value::as_u64).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

fn size_params(params: &Value) -> (u16, u16) {
    let side =
        |name: &str, fallback: u64| params.get(name).and_then(Value::as_u64).unwrap_or(fallback).min(1000) as u16;
    (side("cols", 80), side("rows", 24))
}

/// Terminal commands. They are apart from the rest because they change which
/// terminals this one interface is shown.
fn terminal_command(
    state: &AppState,
    attached: &mut Attached,
    frames: &mut Vec<Vec<u8>>,
    method: &str,
    params: &Value,
) -> Result<Value> {
    let terminals = &state.terminals;
    match method {
        "terminal.list" => Ok(json!({ "terminals": terminals.list(text_param(params, "taskId")?) })),
        "terminal.open" => {
            let task_id = text_param(params, "taskId")?;
            let cwd = state.manager.cwd(task_id)?;
            let (cols, rows) = size_params(params);
            let info = terminals.open(task_id, &cwd, cols, rows)?;
            attached.insert(info.term_id, 0);
            Ok(json!(info))
        }
        "terminal.attach" => {
            let term_id = number_param(params, "termId")? as u32;
            let (kept, total) = terminals.scrollback(term_id)?;
            attached.insert(term_id, total);
            frames.push(frame(FRAME_REPLACE, term_id, &kept));
            Ok(json!({}))
        }
        "terminal.detach" => {
            attached.remove(&(number_param(params, "termId")? as u32));
            Ok(json!({}))
        }
        "terminal.resize" => {
            let (cols, rows) = size_params(params);
            let term_id = number_param(params, "termId")? as u32;
            terminals.resize(term_id, cols, rows)?;
            state.manager.terminal_resized(term_id);
            Ok(json!({}))
        }
        "terminal.close" => {
            let term_id = number_param(params, "termId")? as u32;
            // A shell with a command still running in it is closed only on the user's second word.
            // Whether one runs is looked at here, at the moment of closing, not when the list was last read.
            let force = params.get("force").and_then(Value::as_bool).unwrap_or(false);
            if !force && let Some(running) = terminals.running(term_id)? {
                return Ok(json!({ "closed": false, "running": running }));
            }
            terminals.stop(term_id)?;
            Ok(json!({ "closed": true }))
        }
        other => bail!("Unknown method: {other}"),
    }
}

/// What was chosen for a task ahead of its agent, as `options: { "model": "…" }`: a setting's id
/// and its value. Whatever starts a task takes it: a new task, an issue, an error, a finding.
pub(crate) fn choices_of(params: &Value) -> Vec<(String, String)> {
    params
        .get("options")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter_map(|(id, value)| Some((id.clone(), value.as_str()?.to_string())))
        .collect()
}

fn text_param<'a>(params: &'a Value, name: &str) -> Result<&'a str> {
    params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"))
}

/// Every command the interface can send.
pub async fn dispatch(state: &AppState, method: &str, params: &Value) -> Result<Value> {
    let manager = &state.manager;
    match method {
        "app.info" => Ok(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "platform": std::env::consts::OS,
            "cwd": std::env::current_dir().ok().map(|p| p.to_string_lossy().into_owned()),
            "dataDir": manager.data_dir().to_string_lossy(),
            // False until the user has been through the first run, or has put it aside.
            "onboarded": manager.onboarded()
        })),
        "agents.list" => Ok(manager.agents_listed()),
        "agents.offers" => Ok(json!({ "options": manager.offers(text_param(params, "agentId")?) })),
        "settings.get"
        | "settings.set"
        | "agents.save"
        | "agents.reset"
        | "agents.remove"
        | "agents.try"
        | "notifications.attention" => crate::settings::command(manager, method, params).await,

        "load.get" | "load.release" | "load.important" => crate::load::command(manager, method, params),
        "ci.get" | "ci.log" | "ci.act" | "ci.startWaiting" => crate::ci::command(manager, method, params).await,
        "tools.install" => {
            let kind = match text_param(params, "tool")? {
                "gh" => crate::hosts::HostKind::GitHub,
                "glab" => crate::hosts::HostKind::GitLab,
                other => bail!("`{other}` is not a tool this app installs"),
            };
            let installing = manager.clone();
            tokio::task::spawn_blocking(move || installing.hosts.install(kind)).await??;
            // Every card that said the tool is missing may look again.
            manager.broadcast("tools.changed", json!({ "tool": kind.tool() }));
            Ok(json!({}))
        }
        "deploys.get" => crate::deploys::command(manager, method, params).await,
        "sonar.status" | "sonar.connect" | "sonar.key" => crate::sonar::command(manager, method, params).await,
        "sentry.status"
        | "sentry.connect"
        | "sentry.projects"
        | "sentry.join"
        | "sentry.issues"
        | "sentry.start"
        | "sentry.times"
        | "sentry.signin"
        | "sentry.signin.cancel" => crate::sentry::command(manager, method, params).await,
        "tools.list" | "tools.save" | "tools.remove" => crate::toolservers::command(manager, method, params).await,
        "import.list" | "import.show" | "import.take" => crate::imports::command(manager, method, params).await,
        "onboarding.get" | "onboarding.set" | "onboarding.project" => {
            crate::onboarding::command(manager, method, params).await
        }

        "projects.list" => Ok(json!(manager.projects()?)),
        "projects.add" => {
            let name = params.get("name").and_then(Value::as_str).map(str::to_string);
            Ok(json!(manager.add_project(text_param(params, "path")?, name)?))
        }
        "projects.setFolder" => {
            let folder = params.get("folder").and_then(Value::as_str);
            Ok(json!(manager.set_project_folder(text_param(params, "projectId")?, folder)?))
        }
        "projects.remove" => {
            manager.remove_project(text_param(params, "projectId")?)?;
            Ok(json!({}))
        }

        "tasks.list" => Ok(json!(manager.list()?)),
        // What was finished since a moment: Home's "Done today" and "Earlier this week".
        "tasks.finished" => {
            let since = params.get("since").and_then(Value::as_u64).unwrap_or(0);
            Ok(json!({ "tasks": manager.finished_since(since)? }))
        }
        "tasks.create" => {
            let choices = choices_of(params);
            let (project, agent, text) =
                (text_param(params, "projectId")?, text_param(params, "agentId")?, text_param(params, "text")?);
            // From an open request or a branch that is there, the task goes on with it, on its branch.
            let task = match crate::startfrom::StartFrom::of(params)? {
                Some(from) => manager.start_from(project, agent, text, &choices, &from).await?,
                None => manager.create_with(project, agent, text, None, &choices).await?,
            };
            // Started by the user, so it starts whatever the load; it says so when the load is over the limit.
            manager.load_warns_new(&task.row.id);
            Ok(json!(task))
        }
        "tasks.open" => {
            // A task nobody but the user works on: no agent is started.
            let place = match params.get("place").and_then(Value::as_str).unwrap_or("folder") {
                "folder" => crate::byhand::Place::Folder,
                "branch" => crate::byhand::Place::NewBranch(
                    params
                        .get("branch")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|name| !name.is_empty())
                        .map(str::to_string),
                ),
                "worktree" => crate::byhand::Place::Worktree(text_param(params, "path")?.to_string()),
                other => bail!("Unknown place to work in: {other}"),
            };
            let title = params.get("title").and_then(Value::as_str).unwrap_or_default();
            Ok(json!(manager.open_by_hand(text_param(params, "projectId")?, title, place).await?))
        }
        "projects.places" => Ok(json!(manager.places(text_param(params, "projectId")?).await?)),
        // What a new task can start from besides a branch of its own: open requests, branches.
        "projects.requests" | "projects.branches" => crate::startfrom::command(manager, method, params).await,
        "setup.start" => {
            // An agent sets the editor up: it is told to follow the guide, then what the user said about their team.
            let told = params.get("text").and_then(Value::as_str).unwrap_or_default().trim();
            let text = if told.is_empty() {
                crate::setup::SETUP_PROMPT.to_string()
            } else {
                format!("{}\n\nWhat my team uses: {told}", crate::setup::SETUP_PROMPT)
            };
            let task = manager.create(text_param(params, "projectId")?, text_param(params, "agentId")?, &text).await?;
            Ok(json!(task))
        }
        "tasks.history" => {
            let events = manager.history(text_param(params, "taskId")?)?;
            Ok(json!({ "events": events }))
        }
        "tasks.prompt" => {
            // A message of pictures alone has no words.
            let text = params.get("text").and_then(Value::as_str).unwrap_or_default().to_string();
            let pictures = crate::pictures::Picture::list_from(params)?;
            // Everything else that goes with it: files, text, a commit.
            let attached = crate::attached::Attached::list_from(params)?;
            // A task the user writes to is the one they work with: it is not held back for the load.
            manager.load_user_wrote(text_param(params, "taskId")?);
            manager.prompt_with(text_param(params, "taskId")?, text, pictures, attached).await?;
            Ok(json!({}))
        }
        "tasks.permission" => {
            let option = params.get("optionId").and_then(Value::as_str).map(str::to_string);
            manager.answer_permission(text_param(params, "taskId")?, text_param(params, "requestId")?, option)?;
            Ok(json!({}))
        }
        "tasks.setOption" => {
            let config = manager
                .set_option(
                    text_param(params, "taskId")?,
                    text_param(params, "optionId")?,
                    text_param(params, "value")?,
                )
                .await?;
            Ok(json!({ "config": config }))
        }
        "tasks.cancel" => {
            manager.cancel(text_param(params, "taskId")?)?;
            Ok(json!({}))
        }
        "tasks.stopAgent" => {
            manager.stop_agent(text_param(params, "taskId")?).await?;
            Ok(json!({}))
        }
        // A task that belongs in another project's folder: see `moving`.
        "tasks.move" => {
            let task_id = text_param(params, "taskId")?;
            let tell = params.get("tell").and_then(Value::as_bool).unwrap_or(false);
            let discard = params.get("discard").and_then(Value::as_bool).unwrap_or(false);
            // Its terminals, services, previews and checks belong to the old folder.
            state.stop_everything(task_id).await;
            Ok(json!(manager.move_task(task_id, text_param(params, "projectId")?, tell, discard).await?))
        }
        "tasks.archive" => {
            let task_id = text_param(params, "taskId")?;
            state.stop_everything(task_id).await;
            manager.archive(task_id).await?;
            Ok(json!({}))
        }
        // The chats beside a task's own conversation: see `tasks::chats`.
        "chats.list" => {
            let task_id = params.get("taskId").and_then(Value::as_str);
            Ok(json!({ "chats": manager.chats(task_id)? }))
        }
        "chats.add" => {
            let agent_id = params.get("agentId").and_then(Value::as_str);
            Ok(json!(manager.add_chat(text_param(params, "taskId")?, agent_id)?))
        }
        "chats.history" => Ok(json!({ "events": manager.chat_history(text_param(params, "chatId")?)? })),
        "chats.prompt" => {
            let text = params.get("text").and_then(Value::as_str).unwrap_or_default().to_string();
            let pictures = crate::pictures::Picture::list_from(params)?;
            let attached = crate::attached::Attached::list_from(params)?;
            manager.prompt_chat(text_param(params, "chatId")?, text, pictures, attached).await?;
            Ok(json!({}))
        }
        "chats.permission" => {
            let option = params.get("optionId").and_then(Value::as_str).map(str::to_string);
            manager.answer_chat_permission(text_param(params, "chatId")?, text_param(params, "requestId")?, option)?;
            Ok(json!({}))
        }
        "chats.setOption" => {
            let config = manager
                .set_chat_option(
                    text_param(params, "chatId")?,
                    text_param(params, "optionId")?,
                    text_param(params, "value")?,
                )
                .await?;
            Ok(json!({ "config": config }))
        }
        "chats.setAgent" => {
            Ok(json!(manager.set_chat_agent(text_param(params, "chatId")?, text_param(params, "agentId")?).await?))
        }
        "chats.setWrites" => {
            let writes =
                params.get("writes").and_then(Value::as_bool).ok_or_else(|| anyhow!("Missing parameter: writes"))?;
            Ok(json!(manager.set_chat_writes(text_param(params, "chatId")?, writes).await?))
        }
        "chats.cancel" => {
            manager.cancel_chat(text_param(params, "chatId")?)?;
            Ok(json!({}))
        }
        "chats.close" => {
            manager.close_chat(text_param(params, "chatId")?).await?;
            Ok(json!({}))
        }
        "tasks.seen" => {
            let seq = params.get("seq").and_then(Value::as_i64).ok_or_else(|| anyhow!("Missing parameter: seq"))?;
            manager.seen(text_param(params, "taskId")?, seq)?;
            Ok(json!({}))
        }

        "files.create" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            let folder = params.get("folder").and_then(Value::as_bool).unwrap_or(false);
            // Asked for with a folder that is made inside a package of Python.
            let with_init = params.get("withInit").and_then(Value::as_bool).unwrap_or(false);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.file_create(&task_id, &path, folder, with_init)).await?
        }
        "files.rename" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let from = text_param(params, "from")?.to_string();
            let to = text_param(params, "to")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.file_rename(&task_id, &from, &to)).await?
        }
        "files.delete" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.file_delete(&task_id, &path)).await?
        }
        "files.restore" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let kept = text_param(params, "keptAs")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.file_restore(&task_id, &kept)).await?
        }
        "files.watch" => {
            // The window shows the files of this task, with these folders open in its tree: from
            // now on it is told what happens in the task's folder from outside the editor.
            let window = number_param(params, "window")?;
            let task_id = text_param(params, "taskId")?.to_string();
            let open: Vec<String> = params
                .get("folders")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|folder| folder.as_str().map(str::to_string))
                .collect();
            let manager = manager.clone();
            // Starting a watch walks the folder on some systems.
            tokio::task::spawn_blocking(move || manager.files_watch(window, &task_id, open)).await??;
            Ok(json!({}))
        }
        "files.unwatch" => {
            manager.files_unwatch(number_param(params, "window")?, text_param(params, "taskId")?);
            Ok(json!({}))
        }
        "unsaved.read" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.unsaved_read(&task_id)).await?
        }
        "unsaved.put" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let put: crate::unsaved::Put = serde_json::from_value(params.clone())?;
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.unsaved_put(&task_id, put)).await?
        }
        "unsaved.flushed" => {
            manager.unsaved_flushed(number_param(params, "window")?, number_param(params, "ticket")?);
            Ok(json!({}))
        }
        "files.list" => {
            let root = manager.cwd(text_param(params, "taskId")?)?;
            let path = params.get("path").and_then(Value::as_str).unwrap_or("").to_string();
            // Disk access must not stall the event loop.
            let entries = tokio::task::spawn_blocking(move || crate::files::list(&root, &path)).await??;
            Ok(json!({ "entries": entries }))
        }
        "snippets.project" => {
            // The files of snippets the project of a task brings with it, for the interface to read.
            let root = manager.cwd(text_param(params, "taskId")?)?;
            let files = tokio::task::spawn_blocking(move || crate::snippets::of_project(&root)).await?;
            Ok(json!({ "files": files }))
        }
        "files.read" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            let root = manager.cwd(&task_id)?;
            let manager = manager.clone();
            let (file, review) = tokio::task::spawn_blocking(move || {
                let file = crate::files::read_text(&root, &path)?;
                // Whatever changed on disk since the last look is credited before the file is shown.
                let _ = manager.observe(&task_id, &file.path, manager.acting_now(&task_id), None);
                let review = manager.review_of(&task_id, &file.path)?;
                anyhow::Ok((file, review))
            })
            .await??;
            Ok(json!({ "file": file, "review": review }))
        }
        // A look at a file, for the preview beside the search over everything: its text and nothing
        // more. Unlike `files.read` it credits nobody with what changed on disk: looking is not opening.
        "files.peek" => {
            let root = manager.cwd(text_param(params, "taskId")?)?;
            let path = text_param(params, "path")?.to_string();
            let file = tokio::task::spawn_blocking(move || crate::files::read_text(&root, &path)).await??;
            Ok(json!({ "file": file }))
        }
        "files.write" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            let text = text_param(params, "text")?.to_string();
            let version = params.get("version").and_then(Value::as_str).map(str::to_string);
            let root = manager.cwd(&task_id)?;
            let manager = manager.clone();
            let (file, review) = tokio::task::spawn_blocking(move || {
                let path = crate::review::relative_to(&root, &path)
                    .ok_or_else(|| anyhow!("That path is outside the task's folder"))?;
                // The code before a run of edits by hand: a point to look back at.
                manager.checkpoint_before_edit(&task_id);
                // What is on disk right before the save, so the save's own lines can be told apart.
                let before = std::fs::read(root.join(&path)).ok().map(String::from_utf8);
                let _ = manager.observe(&task_id, &path, manager.acting_now(&task_id), None);
                let file = crate::files::write_text(&root, &path, &text, version.as_deref())?;
                // What is on disk now is what the user typed: the copy kept of it is not needed any more.
                manager.unsaved_saved(&task_id, &file.path);
                let before = match before {
                    Some(Ok(text)) => Some(Some(text)),
                    None => Some(None),
                    // The file was not text before; there is nothing to compare line by line.
                    Some(Err(_)) => None,
                };
                // The agent's lines of this file as they stood right before the save.
                let agents_before = manager.agent_lines(&task_id, &path);
                if let Ok(true) = manager.observe(&task_id, &file.path, Author::You, before) {
                    manager.announce_review(&task_id, std::slice::from_ref(&file.path));
                }
                // The user rewrote a line an agent wrote: the moment a correction is worth keeping as a rule.
                manager.offer_rule(&task_id, &file.path, &agents_before);
                manager.note_manual_edit(&task_id, &file.path);
                let review = manager.review_of(&task_id, &file.path)?;
                anyhow::Ok((file, review))
            })
            .await??;
            Ok(json!({ "file": file, "review": review }))
        }

        "review.list" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            let files = tokio::task::spawn_blocking(move || manager.changed_files(&task_id)).await??;
            Ok(json!({ "files": files }))
        }
        "review.keep" | "review.undo" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            let undo = method == "review.undo";
            let manager = manager.clone();
            let review = tokio::task::spawn_blocking(move || {
                if undo { manager.undo(&task_id, &path) } else { manager.keep(&task_id, &path) }
            })
            .await??;
            Ok(json!({ "review": review }))
        }

        "git.state" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            Ok(json!(tokio::task::spawn_blocking(move || manager.git_state(&task_id)).await??))
        }
        "git.diff" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            // Without `from` the file is compared with the last commit; with it, over a span of the task's life.
            let from = params.get("from").and_then(Value::as_str).map(str::to_string);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || match from {
                Some(from) => manager.diff_between(&task_id, &path, &from),
                None => manager.git_diff(&task_id, &path),
            })
            .await?
        }
        // Everything the task changed so far, as text that can go along with a message.
        "git.patch" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.changes_so_far(&task_id)).await?
        }
        // The newest commits a task stands on, to pick one that goes with a message.
        "git.recent" => {
            let task = manager.task(text_param(params, "taskId")?)?;
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(20).min(100) as usize;
            tokio::task::spawn_blocking(move || {
                if task.row.branch.is_none() {
                    bail!("This task works in a folder without git, so it has no commits");
                }
                let commits = crate::gitops::recent_commits(
                    &PathBuf::from(&task.row.cwd),
                    task.row.base_branch.as_deref(),
                    limit,
                );
                Ok(json!({ "commits": commits }))
            })
            .await?
        }
        "git.files" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let from = text_param(params, "from")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.files_between(&task_id, &from)).await?
        }
        "checkpoints.list" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.checkpoints(&task_id)).await?
        }
        "checkpoints.rewind" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let n = params.get("n").and_then(Value::as_i64).ok_or_else(|| anyhow!("Missing \"n\""))?;
            let keep_mine = params.get("keepMine").and_then(Value::as_bool).unwrap_or(true);
            let drop_messages = params.get("dropMessages").and_then(Value::as_bool).unwrap_or(false);
            if drop_messages {
                // The agent remembers what is being taken out; a new one will be told what is left.
                manager.stop_agent_and_wait(&task_id).await?;
            }
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.rewind(&task_id, n, keep_mine, drop_messages)).await?
        }
        "tasks.left" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.leave(&task_id)).await??;
            Ok(json!({}))
        }
        "tasks.since" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.since(&task_id)).await?
        }
        "git.commit" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let message = text_param(params, "message")?.to_string();
            let amend = params.get("amend").and_then(Value::as_bool).unwrap_or(false);
            let push = params.get("push").and_then(Value::as_bool).unwrap_or(false);
            let picks: Vec<crate::gitops::Pick> = params
                .get("picks")
                .and_then(Value::as_array)
                .ok_or_else(|| anyhow!("Missing parameter: picks"))?
                .iter()
                .filter_map(|pick| {
                    Some(crate::gitops::Pick {
                        path: pick.get("path")?.as_str()?.to_string(),
                        changes: pick
                            .get("changes")
                            .and_then(Value::as_array)
                            .map(|list| list.iter().filter_map(|n| n.as_u64().map(|n| n as usize)).collect()),
                    })
                })
                .collect();
            let manager = manager.clone();
            let state =
                tokio::task::spawn_blocking(move || manager.git_commit(&task_id, &message, &picks, amend, push))
                    .await??;
            Ok(json!(state))
        }
        // Git for a folder that has none yet: what starting it would do, and doing it.
        "git.beforeStart" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            Ok(json!(tokio::task::spawn_blocking(move || manager.git_before_start(&task_id)).await??))
        }
        "git.start" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let ignore: Vec<String> = params
                .get("ignore")
                .and_then(Value::as_array)
                .map(|lines| lines.iter().filter_map(|line| line.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let manager = manager.clone();
            Ok(json!(tokio::task::spawn_blocking(move || manager.git_start(&task_id, &ignore)).await??))
        }
        // The remote of a task's repository: where it is, whether an address answers, and connecting it.
        // Named apart from `git.`, so they run in a lane of their own: asking a remote can take a
        // while, and reading what changed must not wait behind it.
        "remote.get" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.git_remote(&task_id)).await?
        }
        "remote.check" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let address = text_param(params, "address")?.to_string();
            let manager = manager.clone();
            Ok(json!(tokio::task::spawn_blocking(move || manager.git_check_remote(&task_id, &address)).await??))
        }
        "remote.connect" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let address = text_param(params, "address")?.to_string();
            let replace = params.get("replace").and_then(Value::as_bool).unwrap_or(false);
            let manager = manager.clone();
            Ok(json!(
                tokio::task::spawn_blocking(move || manager.git_connect_remote(&task_id, &address, replace)).await??
            ))
        }
        "remote.createOnGithub" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let name = text_param(params, "name")?.to_string();
            // Private unless the user chose otherwise: a repository is made public only on purpose.
            let private = params.get("private").and_then(Value::as_bool).unwrap_or(true);
            let manager = manager.clone();
            Ok(json!(
                tokio::task::spawn_blocking(move || manager.git_create_on_github(&task_id, &name, private)).await??
            ))
        }
        "git.push" | "git.update" | "git.undoCommit" | "git.revertCommit" | "git.revert" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let hash = params.get("hash").and_then(Value::as_str).map(str::to_string);
            let path = params.get("path").and_then(Value::as_str).map(str::to_string);
            let change = params.get("change").and_then(Value::as_u64).map(|n| n as usize);
            let method = method.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || {
                let need =
                    |value: Option<String>, name: &str| value.ok_or_else(|| anyhow!("Missing parameter: {name}"));
                match method.as_str() {
                    "git.push" => manager.git_push(&task_id),
                    "git.update" => manager.git_update(&task_id),
                    "git.undoCommit" => manager.git_undo_commit(&task_id, &need(hash, "hash")?),
                    "git.revertCommit" => manager.git_revert_commit(&task_id, &need(hash, "hash")?),
                    _ => manager.git_revert(&task_id, &need(path, "path")?, change),
                }
            })
            .await??;
            Ok(json!({}))
        }

        "map.get" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let center = params.get("center").cloned();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.map_of(&task_id, center.as_ref())).await?
        }
        // What the map knows of the places the steps of a drawn flow name: `{ steps: [...], failing: [...] }`.
        "map.steps" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let steps: Vec<(String, u32)> = params
                .get("steps")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(100)
                .filter_map(|step| {
                    let path = step.get("path")?.as_str()?.to_string();
                    let line = step.get("line").and_then(Value::as_u64).unwrap_or(0).min(u64::from(u32::MAX)) as u32;
                    Some((path, line))
                })
                .collect();
            let since = params.get("since").and_then(Value::as_u64).unwrap_or(0);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.map_steps(&task_id, &steps, since)).await?
        }
        // The files a file of tests covers that the task changed: `{ files: [{ path, line, names, new, steps }] }`.
        "map.tested" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let path = text_param(params, "path")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.tested_of(&task_id, &path)).await?
        }

        "integrations.status" => {
            let manager = manager.clone();
            Ok(tokio::task::spawn_blocking(move || manager.integrations()).await?)
        }
        "integrations.setLinearKey" => {
            manager.set_linear_key(params.get("key").and_then(Value::as_str))?;
            Ok(json!({}))
        }
        "integrations.setLinearTeam" => {
            manager.set_linear_team(text_param(params, "projectId")?, params.get("team").and_then(Value::as_str))?;
            Ok(json!({}))
        }
        // The answer says whose token it is: `{ name, site }`. A token Jira does not take is not kept.
        "integrations.connectJira" => {
            let typed = |name: &str| params.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
            let (url, email, token) = (typed("url"), typed("email"), typed("token"));
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.connect_jira(&url, &email, &token)).await?
        }
        "integrations.forgetJira" => {
            manager.forget_jira()?;
            Ok(json!({}))
        }
        // The answer says where it is and whose token it is: `{ connected, url, name }`. A token
        // Bitbucket does not take is not kept.
        "integrations.connectBitbucket" => {
            let typed = |name: &str| params.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
            let (url, email, token) = (typed("url"), typed("email"), typed("token"));
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.connect_bitbucket(&url, &email, &token)).await?
        }
        "integrations.forgetBitbucket" => {
            manager.forget_bitbucket()?;
            Ok(json!({}))
        }
        "integrations.setJiraProject" => {
            manager.set_jira_project(text_param(params, "projectId")?, params.get("key").and_then(Value::as_str))?;
            Ok(json!({}))
        }
        "issues.list" => {
            let manager = manager.clone();
            let (projects, linear, jira) = tokio::task::spawn_blocking(move || {
                let projects = manager.all_issues();
                // One tracker that is slow to answer does not hold up the other.
                std::thread::scope(|scope| {
                    let linear = scope.spawn(|| manager.issues_of_mine(Tracker::Linear));
                    let jira = manager.issues_of_mine(Tracker::Jira);
                    (projects, linear.join().unwrap_or(Value::Null), jira)
                })
            })
            .await?;
            Ok(json!({ "projects": projects?, "linear": linear, "jira": jira }))
        }
        "issues.detail" | "mr.detail" | "mr.detailOf" => crate::details::command(manager, method, params).await,
        "mr.ofIssue" => {
            let task = text_param(params, "taskId")?.to_string();
            let blocking = manager.clone();
            let found = tokio::task::spawn_blocking(move || blocking.task_issue_requests(&task)).await??;
            Ok(json!({ "requests": found }))
        }
        "mr.join" => {
            let number =
                params.get("number").and_then(Value::as_u64).ok_or_else(|| anyhow!("Missing parameter: number"))?;
            Ok(json!(manager.join_request(text_param(params, "taskId")?, number).await?))
        }
        // A task let go of its issue: see `Manager::unlink_issue`.
        "issues.unlink" => Ok(json!(manager.unlink_issue(text_param(params, "taskId")?)?)),
        "issues.start" => {
            let (project, key, agent) =
                (text_param(params, "projectId")?, text_param(params, "key")?, text_param(params, "agentId")?);
            // The number of an open request the issue points at: the task goes on with its branch.
            let request = params.get("request").and_then(Value::as_u64);
            // An issue of the user's own in Linear or Jira may be started in any project, whatever tracker it uses.
            let choices = choices_of(params);
            let task = match Tracker::named(params.get("source").and_then(Value::as_str)) {
                Some(tracker) => manager.start_tracker_issue(tracker, project, key, agent, request, &choices).await?,
                None => manager.start_issue(project, key, agent, request, &choices).await?,
            };
            Ok(json!(task))
        }
        "issues.requests" => {
            let (project, key) = (text_param(params, "projectId")?.to_string(), text_param(params, "key")?.to_string());
            let source = params.get("source").and_then(Value::as_str).map(str::to_string);
            let blocking = manager.clone();
            let found = tokio::task::spawn_blocking(move || blocking.issue_requests(&project, &key, source.as_deref()))
                .await??;
            Ok(json!({ "requests": found }))
        }
        "integrations.linearAccount" => {
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.linear_account()).await?
        }
        "integrations.jiraAccount" => {
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.jira_account()).await?
        }

        "mr.get" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let fresh = params.get("fresh").and_then(Value::as_bool).unwrap_or(false);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.request_of(&task_id, fresh)).await?
        }
        "mr.overview" => {
            let manager = manager.clone();
            let requests = tokio::task::spawn_blocking(move || manager.requests_overview()).await??;
            Ok(json!({ "requests": requests }))
        }
        "mr.create" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let title = text_param(params, "title")?.to_string();
            let body = params.get("body").and_then(Value::as_str).unwrap_or_default().to_string();
            let blocking = manager.clone();
            let id = task_id.clone();
            let request = tokio::task::spawn_blocking(move || blocking.open_request(&id, &title, &body)).await??;
            // The automations that wait for a request to open get their turn.
            let waiting = manager.clone();
            let _ = tokio::task::spawn_blocking(move || waiting.on_request_event(&task_id, false)).await;
            Ok(json!({ "request": request }))
        }
        "mr.ready" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let ready = params.get("ready").and_then(Value::as_bool).unwrap_or(true);
            let manager = manager.clone();
            let request = tokio::task::spawn_blocking(move || manager.set_request_ready(&task_id, ready)).await??;
            Ok(json!({ "request": request }))
        }
        "mr.approval" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.request_approval(&task_id)).await?
        }
        "mr.approve" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let approve = params.get("approve").and_then(Value::as_bool).unwrap_or(true);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.approve_request(&task_id, approve)).await??;
            Ok(json!({}))
        }
        "mr.comments" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.request_comments(&task_id)).await?
        }
        "mr.reply" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let comment = text_param(params, "commentId")?.to_string();
            let body = text_param(params, "body")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.reply_to_comment(&task_id, &comment, &body)).await??;
            Ok(json!({}))
        }
        "mr.auto" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let flag = |name: &str, fallback: bool| params.get(name).and_then(Value::as_bool).unwrap_or(fallback);
            // What to do at the merge is fixed when the user asks, like the ticks next to "Merge now".
            let options = flag("on", true).then(|| {
                json!({ "squash": flag("squash", true), "deleteBranch": flag("deleteBranch", true), "archive": flag("archive", true) })
            });
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.set_auto_merge(&task_id, options)).await??;
            Ok(json!({}))
        }
        "team.get" => Ok(json!({ "team": manager.team(text_param(params, "taskId")?) })),
        "team.start" => {
            let role = |name: &str| params.get(name).and_then(Value::as_str).filter(|id| !id.is_empty());
            let (Some(plan), Some(build)) = (role("plan"), role("build")) else {
                bail!("Pick who plans and who builds");
            };
            let text = params.get("text").and_then(Value::as_str);
            let team = manager.team_start(text_param(params, "taskId")?, plan, build, role("review"), text).await?;
            Ok(json!({ "team": team }))
        }
        "team.pause" => {
            let on = params.get("on").and_then(Value::as_bool).unwrap_or(true);
            Ok(json!({ "team": manager.team_pause(text_param(params, "taskId")?, on)? }))
        }
        "team.continue" => Ok(json!({ "team": manager.team_continue(text_param(params, "taskId")?)? })),
        "team.answer" => {
            let back = params.get("back").and_then(Value::as_bool).unwrap_or(false);
            Ok(json!({ "team": manager.team_answer(text_param(params, "taskId")?, back)? }))
        }
        "team.stop" => Ok(json!({ "team": manager.team_stop(text_param(params, "taskId")?)? })),
        "rules.list" => manager.all_rules(),
        "rules.add" => {
            let agents: Vec<String> = params
                .get("agents")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(|id| id.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let from = params.get("from").and_then(Value::as_str).unwrap_or("you");
            let rule = manager.rule_add(text_param(params, "scope")?, text_param(params, "text")?, from, agents)?;
            Ok(json!({ "rule": rule }))
        }
        "rules.remove" => {
            manager.rule_remove(text_param(params, "scope")?, text_param(params, "id")?)?;
            Ok(json!({}))
        }
        "rules.offers" => {
            let project = text_param(params, "projectId")?;
            if let Some(on) = params.get("on").and_then(Value::as_bool) {
                manager.set_rule_offers(project, on)?;
            }
            Ok(json!({ "on": manager.rule_offers(project) }))
        }
        "health.get" => {
            // With `kept`, at once: what changed since it was read is said to be read, one project at a
            // time with `health.project`.
            let kept = params.get("kept").and_then(Value::as_bool).unwrap_or(false);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || if kept { manager.health_kept() } else { manager.health() }).await?
        }
        "health.project" => {
            let (manager, project_id) = (manager.clone(), text_param(params, "projectId")?.to_string());
            tokio::task::spawn_blocking(move || manager.health_project(&project_id)).await?
        }
        "health.audit" => {
            // Asks the package managers, which ask the network: only on the user's word.
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.health_audit().and_then(|()| manager.health())).await?
        }
        "health.ignore" => {
            manager.health_ignore(params.get("id").and_then(Value::as_str))?;
            Ok(json!({}))
        }
        "health.showAgain" => {
            manager.health_show_again(text_param(params, "id")?)?;
            Ok(json!({}))
        }
        "health.turnCheck" => {
            let on = params.get("on").and_then(Value::as_bool).unwrap_or(true);
            manager.project_check_turn(text_param(params, "projectId")?, text_param(params, "id")?, on)?;
            Ok(json!({}))
        }
        "health.siteSet" => {
            // The project's set of checks of its site. Without `set`, what is kept is given.
            let project_id = text_param(params, "projectId")?;
            let set = match params.get("set") {
                Some(given) => manager.set_site_set(project_id, given)?,
                None => manager.site_set(project_id),
            };
            let lines: Vec<String> = set.lines().iter().map(crate::sitelines::Line::written).collect();
            Ok(json!({ "set": set, "lines": lines }))
        }
        "automations.list" => Ok(json!({ "automations": manager.automations_listed(crate::tasks::now_ms()) })),
        "automations.turn" => {
            let on = params.get("on").and_then(Value::as_bool).unwrap_or(true);
            manager.automation_turn(text_param(params, "id")?, on)?;
            Ok(json!({}))
        }
        "automations.save" => {
            let when = serde_json::from_value(params.get("when").cloned().unwrap_or(Value::Null))
                .map_err(|_| anyhow!("Say what sets the automation off"))?;
            let then = serde_json::from_value(params.get("then").cloned().unwrap_or(Value::Null))
                .map_err(|_| anyhow!("Say what the automation does"))?;
            let projects: Vec<String> = params
                .get("projects")
                .and_then(Value::as_array)
                .map(|list| list.iter().filter_map(|id| id.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let id = manager.automation_save(
                params.get("id").and_then(Value::as_str),
                text_param(params, "name")?,
                when,
                then,
                projects,
            )?;
            Ok(json!({ "id": id }))
        }
        "automations.remove" => {
            manager.automation_remove(text_param(params, "id")?)?;
            Ok(json!({}))
        }
        "automations.runNow" => {
            manager.automation_run_now(text_param(params, "id")?).await?;
            Ok(json!({}))
        }
        "automations.clock" => {
            let offset = params
                .get("utcOffsetMinutes")
                .and_then(Value::as_i64)
                .ok_or_else(|| anyhow!("Missing parameter: utcOffsetMinutes"))?;
            manager.set_clock(offset)?;
            Ok(json!({}))
        }
        "usage.summary" => {
            let since = |name: &str| params.get(name).and_then(Value::as_u64).unwrap_or(0);
            let (day, week) = (since("dayStart"), since("weekStart"));
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.usage_summary(day, week)).await?
        }
        "usage.budget" => {
            // `daily: null` takes the budget away; a missing `daily` leaves it as it is.
            let daily = params.get("daily").map(Value::as_f64);
            manager.set_budget(daily, params.get("ask").and_then(Value::as_bool))?;
            Ok(manager.budget())
        }
        "usage.onLimit" => {
            // What is done by itself when the agent hits its limit: "ask", "switch" (to `to`) or "wait".
            let to = params.get("to").and_then(Value::as_str);
            manager.set_on_limit(text_param(params, "agentId")?, text_param(params, "then")?, to)?;
            Ok(json!(manager.on_limit(text_param(params, "agentId")?)))
        }
        "tasks.switchAgent" => {
            let task = manager.switch_agent(text_param(params, "taskId")?, text_param(params, "agentId")?).await?;
            Ok(json!(task))
        }
        "checks.state" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.checks_state(&task_id)).await?
        }
        "checks.run" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let only = params.get("id").and_then(Value::as_str).map(str::to_string);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.checks_run(&task_id, only.as_deref())).await??;
            Ok(json!({}))
        }
        "checks.stop" => {
            manager.check_stop(text_param(params, "taskId")?, text_param(params, "id")?)?;
            Ok(json!({}))
        }
        "checks.turn" => {
            let on = params.get("on").and_then(Value::as_bool).unwrap_or(true);
            manager.check_turn(text_param(params, "taskId")?, text_param(params, "id")?, on)?;
            Ok(json!({}))
        }
        "checks.add" => {
            let title = params.get("title").and_then(Value::as_str).unwrap_or_default();
            manager.check_add(text_param(params, "taskId")?, title, text_param(params, "command")?)?;
            Ok(json!({}))
        }
        "checks.addRequests" => {
            let flag = |name: &str| params.get(name).and_then(Value::as_bool).unwrap_or(false);
            let budget = crate::api::budget::Budget {
                set: text_param(params, "set")?.trim().to_string(),
                answers: flag("answers"),
                queries: flag("queries"),
                slower: params.get("slower").and_then(Value::as_u64).and_then(|percent| u32::try_from(percent).ok()),
            };
            manager.check_add_requests(text_param(params, "taskId")?, &budget)?;
            Ok(json!({}))
        }
        "checks.addSite" => {
            // A line about the site of the task: `sitelines::Line::asked` says what each kind takes.
            let line = crate::sitelines::Line::asked(params)?;
            let added = manager.check_add_site(text_param(params, "taskId")?, &line)?;
            Ok(json!({ "id": added.id, "line": added.command, "title": added.title }))
        }
        "checks.turnHere" => {
            let on = params.get("on").and_then(Value::as_bool);
            manager.check_turn_here(text_param(params, "taskId")?, text_param(params, "id")?, on)?;
            Ok(json!({}))
        }
        "checks.remove" => {
            manager.check_remove(text_param(params, "taskId")?, text_param(params, "id")?)?;
            Ok(json!({}))
        }
        "checks.addLine" => {
            manager.line_add(text_param(params, "taskId")?, text_param(params, "text")?)?;
            Ok(json!({}))
        }
        "checks.setLine" => {
            let done = params.get("done").and_then(Value::as_bool).unwrap_or(true);
            manager.line_set(text_param(params, "taskId")?, text_param(params, "id")?, done)?;
            Ok(json!({}))
        }
        "checks.removeLine" => {
            manager.line_remove(text_param(params, "taskId")?, text_param(params, "id")?)?;
            Ok(json!({}))
        }
        "tests.state" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.tests_state(&task_id)).await?
        }
        "tests.find" => {
            let (task_id, path) = (text_param(params, "taskId")?.to_string(), text_param(params, "path")?.to_string());
            let text = params.get("text").and_then(Value::as_str).map(str::to_string);
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.tests_find(&task_id, &path, text.as_deref())).await?
        }
        "tests.run" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let text = |name: &str| params.get(name).and_then(Value::as_str).map(str::to_string);
            let flag = |name: &str| params.get(name).and_then(Value::as_bool).unwrap_or(false);
            let (path, name, group, failed) = (text("path"), text("name"), flag("group"), flag("failed"));
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || {
                manager.tests_run(&task_id, path.as_deref(), name.as_deref(), group, failed)
            })
            .await??;
            Ok(json!({}))
        }
        "tests.stop" => {
            manager.tests_stop(text_param(params, "taskId")?)?;
            Ok(json!({}))
        }
        "plan.get" | "plan.add" | "plan.edit" | "plan.connect" | "plan.disconnect" | "plan.remove" | "plan.take"
        | "plan.accept" | "plan.decline" | "plan.only" | "plan.dismiss" | "plan.build" | "plan.draft" | "plan.done"
        | "plan.give" | "plan.sequence" | "plan.link" | "plan.unlink" | "plan.inside" | "plan.place"
        | "plan.members" | "plan.code" | "plan.match" | "plan.raceText" => manager.plan_command(method, params).await,
        "overlaps.list" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.overlaps(&task_id)).await?
        }
        "overlaps.dismiss" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let mark = text_param(params, "mark")?.to_string();
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.dismiss_overlap(&task_id, &mark)).await??;
            Ok(json!({}))
        }
        "mr.merge" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let flag = |name: &str, fallback: bool| params.get(name).and_then(Value::as_bool).unwrap_or(fallback);
            let (squash, delete_branch, archive) =
                (flag("squash", true), flag("deleteBranch", true), flag("archive", true));
            let blocking = manager.clone();
            let id = task_id.clone();
            let request =
                tokio::task::spawn_blocking(move || blocking.merge_request(&id, squash, delete_branch)).await??;
            // The merge stands whatever happens next; the cleaning up is a second, separate step.
            if delete_branch || archive {
                state.stop_everything(&task_id).await;
                manager.clean_up(&task_id, delete_branch, archive).await?;
            }
            if !archive {
                // The task is still there: the automations that wait for a merge get their turn.
                let _ = manager.store_setting(&format!("task.{task_id}.mergeHandled"), "1");
                state.clean_up_all(manager.on_request_event(&task_id, true)).await;
            }
            Ok(json!({ "request": request }))
        }
        "tasks.cleanUp" => {
            let task_id = text_param(params, "taskId")?;
            state.stop_everything(task_id).await;
            manager.clean_up(task_id, true, true).await?;
            Ok(json!({}))
        }
        "race.start" | "race.get" | "race.pick" | "race.take" | "race.discard" | "race.again" | "race.review"
        | "race.archive" | "race.bringBack" | "race.remove" | "race.judge" | "race.judgeDismiss" | "race.file"
        | "race.versus" => crate::race::command(state, method, params).await,

        "run.state" | "run.start" | "run.restart" | "run.stop" | "run.logs" | "run.shell" | "run.profile"
        | "run.startBase" | "run.stopBase" | "run.saveProfile" | "run.removeProfile" | "run.trace" | "run.sampler"
        | "env.get" | "env.set" | "deps.install" | "db.reset" | "resources.get" | "resources.cleanUp" => {
            crate::runner::command(state, method, params).await
        }

        "lsp.start" | "lsp.send" | "lsp.setFormatOnSave" | "lsp.pythonModules" | "lsp.pythonNames" => {
            state.lsp.command(method, params).await
        }
        "preview.state" | "preview.open" | "preview.close" | "preview.remember" => {
            crate::preview::command(&state.previews, manager, method, params).await
        }
        "metrics.has" | "metrics.get" | "metrics.set" | "metrics.run" | "metrics.state" | "metrics.stop" => {
            crate::metrics::command(state, method, params).await
        }
        "api.get" | "api.set" | "api.send" | "api.keepSet" | "api.dropSet" | "api.run" | "api.stop" | "api.trace"
        | "api.profile" | "api.describe" | "api.described" | "api.describeStop" | "api.differ" => {
            crate::api::command(state, method, params).await
        }
        "jobs.get" | "jobs.set" | "jobs.run" | "jobs.state" | "jobs.runs" | "jobs.stop" => {
            crate::jobs::command(state, method, params).await
        }
        "infra.has" | "infra.get" | "infra.all" | "infra.run" | "infra.state" | "infra.stop" => {
            crate::infra::command(state, method, params).await
        }
        "emails.has" | "emails.list" | "emails.get" | "emails.value" | "emails.forget" => {
            crate::emails::command(state, method, params).await
        }
        "seo.get" | "seo.set" | "seo.base" | "seo.check" | "seo.forget" => {
            crate::seo::command(state, method, params).await
        }
        "indexing.get" | "indexing.set" | "indexing.run" | "indexing.stop" => {
            crate::seo::indexing::command(state, method, params).await
        }
        "aisearch.get" | "aisearch.set" | "aisearch.frame" | "aisearch.check" | "aisearch.draft"
        | "aisearch.question" => crate::seo::aisearch::command(state, method, params).await,
        "db.get" | "db.set" | "db.schema" | "db.query" | "db.try" | "db.catalogue" | "db.explain"
        | "db.keepSnapshot" | "db.restore" | "db.migration" => crate::database::command(state, method, params).await,
        "package.has" | "package.get" | "package.run" | "package.state" | "package.stop" => {
            crate::package::command(state, method, params).await
        }
        "shots.state" | "shots.take" => crate::shots::command(&state.previews, manager, method, params).await,
        "vitals.get" | "vitals.set" | "vitals.run" | "vitals.stop" => {
            crate::vitals::command(state, method, params).await
        }
        "devices.list" | "devices.open" | "devices.start" | "devices.builds" | "devices.install" | "devices.screen"
        | "devices.input" | "devices.scheme" | "devices.rotate" | "devices.fold" | "devices.front"
        | "devices.close" | "devices.layout" | "devices.arrange" | "devices.saveSet" | "devices.dropSet"
        | "devices.mirror" | "devices.repeat" => {
            crate::devices::command(&state.previews, manager, method, params).await
        }
        "perf.has" | "perf.get" | "perf.set" | "perf.run" | "perf.state" | "perf.stop" | "perf.output" => {
            crate::perf::command(state, method, params).await
        }

        "search.files" | "search.text" => {
            let root = manager.cwd(text_param(params, "taskId")?)?;
            let query = text_param(params, "query")?.to_string();
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50).min(500) as usize;
            let search = state.search.clone();
            let by_name = method == "search.files";
            let hits = tokio::task::spawn_blocking(move || {
                if by_name {
                    json!(search.files(&root, &query, limit))
                } else {
                    json!(search.text(&root, &query, limit))
                }
            })
            .await?;
            Ok(json!({ "hits": hits }))
        }
        // Find in the whole project: every match of every line, for the panel beside the code.
        "search.find" => {
            let root = manager.cwd(text_param(params, "taskId")?)?;
            let query: crate::find::Query = serde_json::from_value(params.clone())?;
            let limit = params
                .get("limit")
                .and_then(Value::as_u64)
                .map_or(crate::find::DEFAULT_LIMIT, |asked| (asked as usize).clamp(1, crate::find::MAX_LIMIT));
            // Which search of its window this is. A request made by hand has no window: it is always wanted.
            let asked_by =
                params.get("window").and_then(Value::as_u64).zip(params.get("ticket").and_then(Value::as_u64));
            let search = state.search.clone();
            let found = tokio::task::spawn_blocking(move || {
                let live = || asked_by.is_none_or(|(window, ticket)| search.finds.is_newest(window, ticket));
                crate::find::find(&root, &query, limit, &live)
            })
            .await?;
            Ok(match found {
                Ok(Some(found)) => json!(found),
                // A newer search took its place: the interface is not waiting for this answer.
                Ok(None) => json!({ "superseded": true }),
                // A query that cannot be read is not a failure of the core: the panel says it next to the box.
                Err(unreadable) => json!({ "unreadable": unreadable }),
            })
        }
        "search.replace" => {
            let task_id = text_param(params, "taskId")?.to_string();
            let query: crate::find::Query = serde_json::from_value(params.clone())?;
            let replacement = text_param(params, "replacement")?.to_string();
            let files: Vec<crate::find::FileToChange> =
                serde_json::from_value(params.get("files").cloned().unwrap_or(json!([])))?;
            let manager = manager.clone();
            tokio::task::spawn_blocking(move || manager.replace_found(&task_id, &query, &replacement, &files)).await?
        }
        "dialogs.pickFolder" => {
            let pick = state
                .desktop_for(params, "Only the desktop app can show a folder dialog. Type the path instead.")?
                .pick_folder
                .clone();
            // The dialog stays open for as long as the user likes; that must not hold a worker of the event loop.
            let picked = tokio::task::spawn_blocking(move || pick()).await?;
            Ok(json!({ "path": picked.map(|path| path.to_string_lossy().into_owned()) }))
        }
        // "Paste" in a menu of the interface. Only the app's own window may ask: any page on this
        // computer can reach the core, and what the user copied is none of its business.
        "clipboard.read" => {
            let read = state
                .desktop_for(params, "Only the desktop app can read the clipboard. Paste with the keyboard instead.")?
                .read_clipboard
                .clone();
            let text = tokio::task::spawn_blocking(move || read()).await?;
            Ok(json!({ "text": text }))
        }

        "search.chats" => {
            let query = text_param(params, "query")?.to_string();
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(20).min(200) as usize;
            let search = state.search.clone();
            let manager = manager.clone();
            let hits = tokio::task::spawn_blocking(move || search.chats(&manager, &query, limit)).await??;
            Ok(json!({ "hits": hits }))
        }
        "search.commits" => {
            let task = manager.task(text_param(params, "taskId")?)?;
            let query = text_param(params, "query")?.to_string();
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(20).min(200) as usize;
            let hits = tokio::task::spawn_blocking(move || match task.row.branch {
                // A task in a folder without git has no commits. A search asks everywhere at once, so that is no error.
                None => Vec::new(),
                Some(_) => crate::gitops::find_commits(
                    &PathBuf::from(&task.row.cwd),
                    task.row.base_branch.as_deref(),
                    &query,
                    limit,
                ),
            })
            .await?;
            Ok(json!({ "hits": hits }))
        }
        // The search of every task but the one on screen. Its name starts with a
        // word of its own, so it runs in a lane of its own: a long look through
        // many projects never holds up the quick search of the task on screen.
        "everywhere.files" | "everywhere.text" => {
            let here = params.get("taskId").and_then(Value::as_str).map(str::to_string);
            let query = text_param(params, "query")?.to_string();
            let limit = params.get("limit").and_then(Value::as_u64).unwrap_or(50).min(500) as usize;
            let search = state.search.clone();
            let manager = manager.clone();
            let by_name = method == "everywhere.files";
            let hits = tokio::task::spawn_blocking(move || {
                anyhow::Ok(if by_name {
                    json!(search.files_everywhere(&manager, here.as_deref(), &query, limit)?)
                } else {
                    json!(search.text_everywhere(&manager, here.as_deref(), &query, limit)?)
                })
            })
            .await??;
            Ok(json!({ "hits": hits }))
        }
        // One commit: with `path`, what it changed in that file; without, the commit and its files.
        "git.show" => {
            let task = manager.task(text_param(params, "taskId")?)?;
            let hash = text_param(params, "hash")?.to_string();
            let path = params.get("path").and_then(Value::as_str).map(str::to_string);
            tokio::task::spawn_blocking(move || {
                if task.row.branch.is_none() {
                    bail!("This task works in a folder without git, so it has no commits");
                }
                let root = PathBuf::from(&task.row.cwd);
                Ok(match path {
                    Some(path) => json!(crate::gitops::commit_file_diff(&root, &hash, &path)?),
                    None => json!(crate::gitops::show_commit(&root, task.row.base_branch.as_deref(), &hash)?),
                })
            })
            .await?
        }

        "" => bail!("Missing method"),
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_chat_of_a_task_has_a_lane_of_its_own() {
        // What is asked of a task runs in the task's lane for that kind of command, as ever.
        assert_eq!(lane_of("tasks.prompt", &json!({ "taskId": "t1" })), "tasks:t1");
        // A message to one chat must not wait behind the start of another chat's agent…
        let one = lane_of("chats.prompt", &json!({ "chatId": "c1" }));
        let other = lane_of("chats.prompt", &json!({ "chatId": "c2" }));
        assert_ne!(one, other);
        // …while what is asked of one chat keeps its order.
        assert_eq!(lane_of("chats.cancel", &json!({ "chatId": "c1" })), one);
        // The list of a task's chats and adding one name no chat: they share the task's lane for chats.
        assert_eq!(lane_of("chats.list", &json!({ "taskId": "t1" })), "chats:t1");
        assert_eq!(lane_of("chats.add", &json!({ "taskId": "t1" })), "chats:t1");
    }

    #[test]
    fn each_device_a_task_shows_has_a_lane_of_its_own() {
        // A simulator that takes minutes to start keeps the pictures of another device from nobody.
        let phone = lane_of("devices.open", &json!({ "taskId": "t1", "slot": "ios:AAAA" }));
        let pad = lane_of("devices.screen", &json!({ "taskId": "t1", "slot": "ios:BBBB" }));
        assert_ne!(phone, pad);
        // What is asked of one device keeps its order.
        assert_eq!(lane_of("devices.screen", &json!({ "taskId": "t1", "slot": "ios:AAAA" })), phone);
        // The list of devices and how the frames stand name no device: they share the task's lane.
        assert_eq!(lane_of("devices.list", &json!({ "taskId": "t1" })), "devices:t1");
        // What the Mirror has a device repeat never waits behind a picture of the same device.
        assert_ne!(lane_of("devices.repeat", &json!({ "taskId": "t1", "slot": "ios:AAAA" })), phone);
        assert_ne!(lane_of("devices.mirror", &json!({ "taskId": "t1", "slot": "ios:AAAA" })), phone);
        assert_eq!(lane_of("devices.arrange", &json!({ "taskId": "t1" })), "devices:t1");
    }
}
