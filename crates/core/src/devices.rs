//! The iOS simulator and the Android emulator in the Preview.
//!
//! Neither can be put into a page, so the interface shows a picture of the
//! device's screen and asks for a new one about once a second. The core does
//! four things for a device tab: it lists the devices, starts one that is
//! off, opens the app's address on it, and takes pictures of its screen. A
//! tap, a swipe, typed text and the device's buttons are passed on to it, and
//! so is light or dark. All of it goes through the tools the systems come
//! with: `xcrun simctl` for the simulators of Xcode, `adb` and `emulator` for
//! the emulators of Android. A simulator takes no touch through `simctl`:
//! that goes through `idb` when this Mac has it, and otherwise stays in the
//! Simulator's own window.
//!
//! An app of its own has no address. For one, the tab is given what the task
//! built instead, an `.app` for a simulator or an `.apk` for an emulator (see
//! [`builds`]): the core installs it on the device and starts it, and the rest
//! is the same picture of the same screen.
//!
//! The Preview shows several devices at once. The interface names a slot for
//! each device it shows, and what the core did to a device is kept per task and
//! slot: two simulators and an emulator of one task are three sessions, each
//! opened, pictured, touched and let go by itself.
//!
//! The app's address is opened on a device through a relay of its own (see
//! [`DeviceRelay`]), so the page there carries the script the frames' pages
//! carry and the Mirror reaches it: what is done on the device, also right in
//! the Simulator's window, is told to the interface, and what is done in a frame
//! is done there. An app of its own is mirrored element by element through the
//! device's tools instead (see [`native`]).
//!
//! Nothing here runs between two questions of the interface: no loop of the
//! core takes pictures. What a device tab did to a device is undone when the
//! tab is left, the window goes away, the task is archived or the core stops:
//! a simulator or an emulator the core started is shut down, a port it opened
//! on an emulator is closed. A device that was running already is never shut
//! down. An app that was installed stays installed: taking it off again would
//! take what it kept on the device with it, and that may not be the core's.

mod arrange;
mod builds;
mod native;

use crate::preview::{DeviceRelay, Previews, Target, split_address};
use crate::tasks::{Manager, now_ms};
use crate::tools::{self, Ran, Tools, words};
use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

/// How long listing devices, and any other quick question, may take.
const QUICK: Duration = Duration::from_secs(20);
/// A simulator that was never started before takes its time.
const BOOT_LIMIT: Duration = Duration::from_secs(300);
/// So does the first address after a start: the device's browser starts for the first time. (Measured on a
/// busy Mac: a simulator that had just been started for the first time took more than 20 seconds over it.)
const OPEN_LIMIT: Duration = Duration::from_secs(120);
/// Copying an app to a device and unpacking it there. A large one on a busy computer takes minutes.
const INSTALL_LIMIT: Duration = Duration::from_secs(600);
/// One picture of a screen. A simulator on a busy Mac took 9 to 12 seconds for one (measured by hand).
const SCREEN_LIMIT: Duration = Duration::from_secs(30);

#[cfg(not(target_os = "macos"))]
const ONLY_ON_A_MAC: &str = "The iOS simulator runs only on a Mac with Xcode.";
const NEEDS_XCODE: &str = "The iOS simulator needs Xcode on this Mac: install it from the App Store and open it once.";
const NO_SIMULATOR: &str = "Xcode has no iOS simulator yet: add one in Xcode under Window, Devices and Simulators.";
const NEEDS_ADB: &str =
    "The Android emulator needs adb, which comes with Android Studio (SDK Platform-Tools in its SDK Manager).";
const NO_EMULATOR: &str = "No Android emulator is running: start one from the Device Manager of Android Studio.";
const NO_AVD: &str = "Android has no emulator yet: make one in the Device Manager of Android Studio.";
const NEEDS_IDB: &str = "Tapping a simulator from here needs idb on this Mac (brew install facebook/fb/idb-companion, then pipx install fb-idb). Until then, tap and type in the Simulator's own window.";
const ROTATE_NEEDS_IDB: &str = "Turning a simulator from here needs idb on this Mac (brew install facebook/fb/idb-companion, then pipx install fb-idb). Until then, use Device, Rotate in the Simulator's own window.";
const FOLD_NEEDS_IDB: &str = "Folding a simulator from here needs idb on this Mac (brew install facebook/fb/idb-companion, then pipx install fb-idb). Until then, fold it in Device Hub.";
const NO_BROWSER: &str = "has no browser: it shows its own screen, or an app built for it.";
/// The longest name of a slot the interface may give: it is the key of one device it shows.
const MAX_SLOT: usize = 200;
const NO_PICTURE_YET: &str = "Wait for the first picture of its screen.";
/// An emulator that is off has no serial yet. It is listed under the name the Device Manager gave it, behind this word.
const AVD: &str = "avd:";
/// How often an emulator that is starting is asked whether Android in it is ready.
const BOOT_LOOK: Duration = Duration::from_millis(1500);
/// How long a swipe takes on the device, in milliseconds: slow enough to scroll, too quick to be a long press.
const SWIPE_MS: &str = "250";
/// The longest text that is typed in one go.
const MAX_TYPED: usize = 500;

/// Which kind of device a tab shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Ios,
    Android,
}

impl Kind {
    fn read(params: &Value) -> Result<Kind> {
        match params.get("kind").and_then(Value::as_str) {
            Some("ios") => Ok(Kind::Ios),
            Some("android") => Ok(Kind::Android),
            _ => bail!("Missing parameter: kind (ios or android)"),
        }
    }
}

/// What a device tab puts on its device.
#[derive(Debug, Clone)]
enum Show {
    /// The address of an app that runs on this computer, and the page of it.
    Address(Target, String),
    /// An app that was built for the device: where its `.app` or `.apk` is.
    Build(PathBuf),
    /// Nothing: the device is started when it is off, and its own screen is shown as it is. A watch
    /// has no browser to open an address in.
    Screen,
}

impl Show {
    /// The port of this computer the device is given a way to. 0 for an app that runs on the device itself.
    fn port(&self) -> u16 {
        match self {
            Show::Address(target, _) => target.port,
            Show::Build(_) | Show::Screen => 0,
        }
    }

    /// What the tab says is on the device: the address as it was typed, or the name of the build.
    fn shown(&self) -> String {
        match self {
            Show::Address(target, path) => format!("{}{}", target.authority(), if path == "/" { "" } else { path }),
            Show::Build(build) => build.file_name().unwrap_or(build.as_os_str()).to_string_lossy().into_owned(),
            Show::Screen => "its own screen".into(),
        }
    }
}

/// A device as the interface lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Device {
    /// What the system's tool calls it: the simulator's UDID, the emulator's serial.
    pub id: String,
    /// What the device is known by from one start to the next, and what `devices.open` takes: the
    /// simulator's UDID, `avd:<name>` for an emulator (its serial changes with each start), the
    /// serial of a phone on a cable.
    pub key: String,
    pub name: String,
    /// "iOS 27.0", "watchOS 12.0", "Android 15".
    pub system: String,
    /// "running", "off", or "starting" for one that is neither yet.
    pub state: &'static str,
    /// "iPhone", "iPad", "Apple Watch", "Apple TV", "Apple Vision", or "Android".
    pub family: &'static str,
    /// Whether it has a browser an address can be opened in. A watch and a TV have none.
    pub browser: bool,
    /// A phone or a tablet on a cable, not an emulator. It is never started or shut down from here.
    pub usb: bool,
    /// What stands in the way, when something does: "Allow USB debugging on the phone".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    /// What Xcode calls the kind of simulator: `com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro`.
    #[serde(skip)]
    pub device_type: Option<String>,
}

/// One device a task shows, in one slot of its Preview.
#[derive(Debug, Clone)]
struct Session {
    kind: Kind,
    id: String,
    name: String,
    /// What Xcode calls the kind of simulator, for how many pixels make a point of its screen.
    device_type: Option<String>,
    /// The port of the app on this computer. 0 when the app is one that was installed on the device.
    port: u16,
    /// The window of the interface that asked. 0 when nobody said.
    window: u64,
    /// The core made the emulator pass this port on to this computer, so the core takes that back.
    reversed: bool,
    /// How many pixels the last picture of its screen had. A touch is told as a part of the screen and lands by this.
    size: Option<(u32, u32)>,
    /// How many pixels of that picture make one point of a simulator's screen, once asked.
    scale: Option<f64>,
    /// How many pixels make one of Android's points (dp): asked once, `Some(None)` when it would not say.
    density: Option<Option<f64>>,
    /// The relay the app's page is opened through on the device, while it shows an address.
    page: Option<Arc<DeviceRelay>>,
    /// The core made the emulator pass the port of that relay on to this computer.
    page_reversed: bool,
}

/// Where a session is kept: the task, and the slot the interface named for the device.
type SlotKey = (String, String);

fn slot_key(task_id: &str, slot: &str) -> SlotKey {
    (task_id.to_string(), slot.to_string())
}

/// Every device the Previews show, and what the core did to them.
pub struct Devices {
    tools: Tools,
    sessions: Mutex<HashMap<SlotKey, Session>>,
    /// How many pixels make a point on each kind of simulator, once read from Xcode. `None` when it does not say.
    type_scales: Mutex<HashMap<String, Option<f64>>>,
    /// The simulators and emulators the core started itself. Only these are ever shut down by it.
    started: Mutex<HashSet<String>>,
    /// The windows of the interface that are connected right now.
    windows: Mutex<HashSet<u64>>,
    next_window: AtomicU64,
    /// Where `xcrun` is, once Xcode was found behind it: asked once, not for every picture.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    xcrun_found: Mutex<Option<PathBuf>>,
    /// Where what the page on a device says is told: the events of the core, once it lent them.
    events: Mutex<broadcast::Sender<Value>>,
    /// The port each slot's relay had last: a page keeps what it stores under its address, port and all.
    page_ports: Mutex<HashMap<SlotKey, u16>>,
}

/// One window of the interface, for as long as it is connected. When it goes away,
/// the devices its Preview showed are let go, as if their tab had been left.
pub struct Window {
    id: u64,
    devices: Arc<Devices>,
}

impl Window {
    pub fn id(&self) -> u64 {
        self.id
    }
}

impl Drop for Window {
    fn drop(&mut self) {
        self.devices.windows.lock().unwrap().remove(&self.id);
        let (devices, id) = (self.devices.clone(), self.id);
        // Letting go asks the system's tools, which takes a moment: not something to do while being dropped.
        if let Ok(runtime) = tokio::runtime::Handle::try_current() {
            runtime.spawn(async move { devices.close_window(id).await });
        }
    }
}

/// The systems of Apple's simulators: how the runtime's name begins, what the system is called, and
/// which family of device runs it. Only iOS has a browser an address can be opened in.
const APPLE_SYSTEMS: [(&str, &str, &str); 4] = [
    ("iOS-", "iOS", "iPhone"),
    ("watchOS-", "watchOS", "Apple Watch"),
    ("tvOS-", "tvOS", "Apple TV"),
    ("xrOS-", "visionOS", "Apple Vision"),
];

/// Reads what `xcrun simctl list devices available -j` prints: the simulators of every system Xcode has.
fn parse_simulators(text: &str) -> Result<Vec<Device>> {
    let listed: Value = serde_json::from_str(text).map_err(|_| anyhow!("its list of simulators could not be read"))?;
    let by_system =
        listed.get("devices").and_then(Value::as_object).ok_or_else(|| anyhow!("its answer lists no devices"))?;
    let mut devices = Vec::new();
    for (runtime, list) in by_system {
        // "com.apple.CoreSimulator.SimRuntime.iOS-27-0" is iOS 27.0.
        let short = runtime.rsplit('.').next().unwrap_or(runtime);
        let Some((version, system, family)) = APPLE_SYSTEMS
            .iter()
            .find_map(|(start, system, family)| short.strip_prefix(start).map(|version| (version, *system, *family)))
        else {
            continue;
        };
        let system_name = format!("{system} {}", version.replace('-', "."));
        for device in list.as_array().into_iter().flatten() {
            let text = |key: &str| device.get(key).and_then(Value::as_str);
            let (Some(id), Some(name)) = (text("udid"), text("name")) else { continue };
            if device.get("isAvailable").and_then(Value::as_bool) == Some(false) {
                continue;
            }
            let state = match text("state") {
                Some("Booted") => "running",
                Some("Shutdown") => "off",
                _ => "starting",
            };
            let device_type = text("deviceTypeIdentifier").map(str::to_string);
            // An iPad runs iOS too: its kind says what it is.
            let family = match device_type.as_deref() {
                Some(kind) if system == "iOS" && kind.contains("iPad") => "iPad",
                _ if system == "iOS" && name.starts_with("iPad") => "iPad",
                _ => family,
            };
            devices.push(Device {
                id: id.into(),
                key: id.into(),
                name: name.into(),
                system: system_name.clone(),
                state,
                family,
                browser: system == "iOS",
                usb: false,
                note: None,
                device_type,
            });
        }
    }
    // What runs already comes first, then the newest system, then by name.
    let version =
        |device: &Device| device.system.split([' ', '.']).filter_map(|n| n.parse::<u32>().ok()).collect::<Vec<_>>();
    devices
        .sort_by(|a, b| (a.state != "running", version(b), &a.name).cmp(&(b.state != "running", version(a), &b.name)));
    Ok(devices)
}

/// One line of what `adb devices -l` prints: the serial, the state, the model the device says it is,
/// and whether it is on a cable rather than an emulator.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Attached {
    serial: String,
    state: String,
    model: Option<String>,
    usb: bool,
}

/// Reads what `adb devices -l` prints: each emulator and each phone on a cable.
fn parse_attached(text: &str) -> Vec<Attached> {
    text.lines()
        .filter_map(|line| {
            let mut parts = line.split_whitespace();
            let (serial, state) = (parts.next()?, parts.next()?);
            // "List of devices attached", "* daemon started successfully": not devices.
            if matches!(serial, "List" | "*") || !is_avd_name(&serial.replace(':', "_")) {
                return None;
            }
            let model = parts.find_map(|part| part.strip_prefix("model:")).map(|model| model.replace('_', " "));
            let usb = !serial.starts_with("emulator-");
            Some(Attached { serial: serial.to_string(), state: state.to_string(), model, usb })
        })
        .collect()
}

/// The emulators of what `adb devices -l` prints: the serial, the state and the model.
fn parse_emulators(text: &str) -> Vec<(String, String, Option<String>)> {
    parse_attached(text).into_iter().filter(|one| !one.usb).map(|one| (one.serial, one.state, one.model)).collect()
}

/// Reads what `adb shell wm density` prints: the density Android draws at, the one the user set over it first.
/// Pixels per point are that over 160.
fn parse_density(text: &str) -> Option<f64> {
    let read = |label: &str| {
        text.lines()
            .find_map(|line| line.trim().strip_prefix(label))
            .and_then(|rest| rest.trim().parse::<f64>().ok())
            .filter(|density| *density >= 60.0 && *density <= 1000.0)
    };
    read("Override density:").or_else(|| read("Physical density:")).map(|density| density / 160.0)
}

/// What a press of Rotate turns a simulator to, as `idb rotation` names it: a quarter turn on from where it stands.
fn next_rotation(now: &str) -> &'static str {
    match now {
        "PORTRAIT" => "LANDSCAPE_LEFT",
        "LANDSCAPE_LEFT" => "PORTRAIT_UPSIDE_DOWN",
        "PORTRAIT_UPSIDE_DOWN" => "LANDSCAPE_RIGHT",
        _ => "PORTRAIT",
    }
}

/// Whether text can be the name of an emulator in the Device Manager: letters, digits, dots, dashes and underscores.
fn is_avd_name(text: &str) -> bool {
    !text.is_empty() && text.chars().all(|letter| letter.is_ascii_alphanumeric() || "._-".contains(letter))
}

/// Reads what `emulator -list-avds` prints: a name on each line. Newer ones also print lines of their
/// own news ("INFO    | Storing crashdata in: …"), which no name looks like.
fn parse_avds(text: &str) -> Vec<String> {
    text.lines().map(str::trim).filter(|line| is_avd_name(line)).map(str::to_string).collect()
}

/// Where the Android tools usually are: where the user says they are, then where Android Studio puts them.
fn android_sdks() -> Vec<PathBuf> {
    let named = ["ANDROID_HOME", "ANDROID_SDK_ROOT"]
        .into_iter()
        .filter_map(|name| std::env::var_os(name).filter(|value| !value.is_empty()).map(PathBuf::from));
    let usual = [
        dirs::home_dir().map(|home| home.join("Library/Android/sdk")),
        dirs::home_dir().map(|home| home.join("Android/Sdk")),
        dirs::data_local_dir().map(|data| data.join("Android/Sdk")),
        // Where Homebrew keeps the command line tools, for a computer without Android Studio.
        Some(PathBuf::from("/opt/homebrew/share/android-commandlinetools")),
        Some(PathBuf::from("/usr/local/share/android-commandlinetools")),
    ];
    named.chain(usual.into_iter().flatten()).collect()
}

/// A place on the screen, told as two parts of it from 0 to 1, in the pixels of a picture of that size.
fn place((width, height): (u32, u32), x: f64, y: f64) -> (u32, u32) {
    let at = |part: f64, whole: u32| {
        let last = whole.saturating_sub(1);
        ((part.clamp(0.0, 1.0) * f64::from(whole)).floor() as u32).min(last)
    };
    (at(x, width), at(y, height))
}

/// What a touch is, as the interface tells it. Places are parts of the screen from 0 to 1.
#[derive(Debug, Clone, PartialEq)]
enum Touch {
    Tap { x: f64, y: f64 },
    Swipe { x: f64, y: f64, x2: f64, y2: f64 },
    Text(String),
    Key(Key),
}

/// The buttons of a device, and the two keys typing cannot do without.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Key {
    Home,
    Back,
    Recent,
    Enter,
    Delete,
}

impl Touch {
    fn read(params: &Value) -> Result<Touch> {
        let part = |name: &str| {
            let given = params.get(name).and_then(Value::as_f64).filter(|part| part.is_finite());
            given.ok_or_else(|| anyhow!("Missing parameter: {name} (a part of the screen from 0 to 1)"))
        };
        match params.get("what").and_then(Value::as_str) {
            Some("tap") => Ok(Touch::Tap { x: part("x")?, y: part("y")? }),
            Some("swipe") => Ok(Touch::Swipe { x: part("x")?, y: part("y")?, x2: part("x2")?, y2: part("y2")? }),
            Some("text") => {
                let text = params.get("text").and_then(Value::as_str).unwrap_or_default();
                if text.is_empty() {
                    bail!("There is nothing to type");
                }
                if text.chars().count() > MAX_TYPED {
                    bail!("That is more than {MAX_TYPED} letters at once. Type it in parts.");
                }
                Ok(Touch::Text(text.to_string()))
            }
            Some("key") => Ok(Touch::Key(match params.get("key").and_then(Value::as_str) {
                Some("home") => Key::Home,
                Some("back") => Key::Back,
                Some("recent") => Key::Recent,
                Some("enter") => Key::Enter,
                Some("delete") => Key::Delete,
                _ => bail!("Missing parameter: key (home, back, recent, enter or delete)"),
            })),
            _ => bail!("Missing parameter: what (tap, swipe, text or key)"),
        }
    }
}

/// Text for `input text` on an Android device: it reads `%s` as a space and takes plain Latin letters only.
fn android_text(text: &str) -> Result<String> {
    if !text.chars().all(|letter| letter == ' ' || letter.is_ascii_graphic()) {
        bail!(
            "An emulator takes only plain Latin letters, digits and signs typed from here. Type the rest in its own window."
        );
    }
    Ok(device_word(&text.replace(' ', "%s")))
}

/// Whether `adb reverse --list` says the device already passes this port on to this computer.
fn passes_on(listed: &str, port: u16) -> bool {
    let wanted = format!("tcp:{port}");
    // Each line: who made the rule, the port on the device, the port here.
    listed.lines().any(|line| line.split_whitespace().nth(1) == Some(wanted.as_str()))
}

/// Text as one word for the shell of an Android device. `adb shell` joins its words with spaces and hands
/// them to that shell, where `&` and `;` in an address would otherwise end the command.
fn device_word(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

impl Devices {
    pub fn new(tools: Tools) -> Self {
        Self {
            tools,
            sessions: Mutex::default(),
            type_scales: Mutex::default(),
            started: Mutex::default(),
            windows: Mutex::default(),
            // 0 is "nobody said which window".
            next_window: AtomicU64::new(1),
            xcrun_found: Mutex::default(),
            events: Mutex::new(broadcast::channel(16).0),
            page_ports: Mutex::default(),
        }
    }

    /// Where what the pages on devices say is told from now on: the events every window of the interface hears.
    pub fn tell_through(&self, events: broadcast::Sender<Value>) {
        *self.events.lock().unwrap() = events;
    }

    /// The relay the app's page is opened through on the device of a slot: the one it had, pointed at
    /// `target`, or a new one.
    fn page_relay(
        &self,
        (task_id, slot): (&str, &str),
        had: Option<Arc<DeviceRelay>>,
        target: &Target,
    ) -> Result<Arc<DeviceRelay>> {
        if let Some(page) = had {
            page.point_at(target.clone());
            return Ok(page);
        }
        let key = slot_key(task_id, slot);
        let prefer = self.page_ports.lock().unwrap().get(&key).copied();
        let events = self.events.lock().unwrap().clone();
        let page = DeviceRelay::start(target.clone(), prefer, (task_id, slot), events)?;
        self.page_ports.lock().unwrap().insert(key, page.port());
        Ok(Arc::new(page))
    }

    /// Notes a window of the interface that has just connected.
    pub fn window(self: &Arc<Self>) -> Window {
        let id = self.next_window.fetch_add(1, Ordering::SeqCst);
        self.windows.lock().unwrap().insert(id);
        Window { id, devices: self.clone() }
    }

    async fn xcrun(&self) -> Result<PathBuf> {
        match &self.tools.xcrun {
            // A program that was named is the only one used, there or not.
            Some(named) => named.is_file().then(|| named.clone()).ok_or_else(|| anyhow!(NEEDS_XCODE)),
            None => self.xcrun_of_xcode().await,
        }
    }

    /// The `xcrun` of this Mac, once it is known that Xcode with its simulators stands behind it.
    ///
    /// On a Mac without Apple's developer tools, `/usr/bin/xcrun` is a stub that puts a dialog on the
    /// screen offering to install them. Looking at a tab must not do that, so the question goes to
    /// `xcode-select` first, which only answers.
    #[cfg(target_os = "macos")]
    async fn xcrun_of_xcode(&self) -> Result<PathBuf> {
        if let Some(known) = self.xcrun_found.lock().unwrap().clone() {
            return Ok(known);
        }
        let xcrun = PathBuf::from("/usr/bin/xcrun");
        let asked = tools::run(Path::new("/usr/bin/xcode-select"), words(["-p"]), QUICK).await;
        let developer = asked.ok().filter(Ran::ok).map(|ran| PathBuf::from(ran.text().trim()));
        if !xcrun.is_file() || !developer.is_some_and(|folder| folder.join("usr/bin/simctl").is_file()) {
            bail!(NEEDS_XCODE);
        }
        *self.xcrun_found.lock().unwrap() = Some(xcrun.clone());
        Ok(xcrun)
    }

    #[cfg(not(target_os = "macos"))]
    async fn xcrun_of_xcode(&self) -> Result<PathBuf> {
        bail!(ONLY_ON_A_MAC)
    }

    fn adb(&self) -> Result<PathBuf> {
        if let Some(named) = &self.tools.adb {
            return named.is_file().then(|| named.clone()).ok_or_else(|| anyhow!(NEEDS_ADB));
        }
        let file = if cfg!(windows) { "adb.exe" } else { "adb" };
        let places = android_sdks().into_iter().map(|sdk| sdk.join("platform-tools").join(file));
        which::which("adb").ok().or_else(|| tools::first_file(places)).ok_or_else(|| anyhow!(NEEDS_ADB))
    }

    /// The program that lists the emulators that are off and starts one, when this computer has it.
    /// Without it the emulators that run are still shown; the ones that are off are just not listed.
    fn emulator(&self) -> Option<PathBuf> {
        if let Some(named) = &self.tools.emulator {
            return named.is_file().then(|| named.clone());
        }
        // An `adb` that was named is a stand-in: nothing real is looked for next to it.
        if self.tools.adb.is_some() {
            return None;
        }
        let file = if cfg!(windows) { "emulator.exe" } else { "emulator" };
        let places = android_sdks().into_iter().map(|sdk| sdk.join("emulator").join(file));
        which::which("emulator").ok().or_else(|| tools::first_file(places))
    }

    /// `idb`, which taps and types on a simulator, when this Mac has it.
    fn idb(&self) -> Option<PathBuf> {
        if let Some(named) = &self.tools.idb {
            return named.is_file().then(|| named.clone());
        }
        if self.tools.xcrun.is_some() {
            return None;
        }
        // Where Homebrew and pipx put it: a desktop app is not started with the PATH of a terminal.
        let usual = [
            Some(PathBuf::from("/opt/homebrew/bin/idb")),
            Some(PathBuf::from("/usr/local/bin/idb")),
            dirs::home_dir().map(|home| home.join(".local/bin/idb")),
        ];
        which::which("idb").ok().or_else(|| tools::first_file(usual.into_iter().flatten()))
    }

    /// Whether the picture of a device of this kind can be tapped from here, and what is needed when not.
    fn touch(&self, kind: Kind) -> (bool, Option<&'static str>) {
        match kind {
            Kind::Android => (true, None),
            Kind::Ios if self.idb().is_some() => (true, None),
            Kind::Ios => (false, Some(NEEDS_IDB)),
        }
    }

    /// The emulators the Device Manager knows, by name. None when the program that starts them is not here.
    async fn avds(&self) -> Vec<String> {
        let Some(emulator) = self.emulator() else { return Vec::new() };
        let ran = tools::run(&emulator, words(["-list-avds"]), self.tools.limit(QUICK)).await;
        ran.ok().filter(Ran::ok).map(|ran| parse_avds(&ran.text())).unwrap_or_default()
    }

    /// The first line a device answered a question with, when it answered.
    fn said(ran: Result<Ran>) -> Option<String> {
        let ran = ran.ok().filter(Ran::ok)?;
        let text = ran.text();
        text.lines().map(str::trim).find(|line| !line.is_empty()).map(str::to_string)
    }

    /// The running emulator of that name: what adb calls it, and whether Android in it is ready.
    async fn emulator_named(&self, name: &str) -> Result<Option<(String, bool)>> {
        let ran = tools::run(&self.adb()?, words(["devices", "-l"]), self.tools.limit(QUICK)).await?;
        for (serial, state, _) in parse_emulators(&ran.text()) {
            if state != "device" {
                continue;
            }
            if Self::said(self.ask_adb(&serial, ["emu", "avd", "name"], QUICK).await).as_deref() != Some(name) {
                continue;
            }
            let ready = Self::said(self.ask_adb(&serial, ["shell", "getprop", "sys.boot_completed"], QUICK).await);
            return Ok(Some((serial, ready.as_deref() == Some("1"))));
        }
        Ok(None)
    }

    /// Starts an emulator that is off and waits until Android in it is ready. Gives what adb calls it.
    ///
    /// With `start` off, one of that name is there already and still starting (somebody started it a
    /// moment ago): it is only waited for, and it is theirs, not the core's.
    async fn start_emulator(&self, name: &str, start: bool) -> Result<String> {
        let shown = name.replace('_', " ");
        let mut program = match start {
            true => {
                let emulator = self.emulator().ok_or_else(|| anyhow!(NO_EMULATOR))?;
                let started = tools::start_apart(&emulator, words(["-avd", name]));
                Some(started.with_context(|| format!("{shown} could not be started"))?)
            }
            false => None,
        };
        let limit = self.tools.limit(BOOT_LIMIT);
        let until = Instant::now() + limit;
        let started = loop {
            let there = match self.emulator_named(name).await {
                Ok(Some((serial, true))) => break Ok(serial),
                Ok(found) => found.is_some(),
                Err(error) => break Err(error),
            };
            // Its program ended and no emulator of that name is there: it will not come.
            if !there
                && let Some(Ok(Some(ended))) = program.as_mut().map(|program| program.try_wait())
                && !ended.success()
            {
                let code = ended.code().map_or("no code".into(), |code| format!("code {code}"));
                break Err(anyhow!(
                    "{shown} did not start: the emulator's program ended with {code}. Start it from the Device Manager of Android Studio to see why."
                ));
            }
            if Instant::now() >= until {
                break Err(anyhow!("{shown} did not start in time. Look for its window: it may still be starting."));
            }
            tokio::time::sleep(BOOT_LOOK.min(limit / 20)).await;
        };
        if let Some(mut program) = program {
            // One that did not come up in time is not left to come up later with no tab to show it.
            if started.is_err() {
                let _ = program.kill();
            }
            // The program goes on for as long as the emulator's window: it is collected when it ends, not waited for here.
            std::thread::spawn(move || program.wait());
        }
        started
    }

    async fn ask_xcrun(&self, args: Vec<OsString>, limit: Duration) -> Result<Ran> {
        tools::run(&self.xcrun().await?, args, self.tools.limit(limit)).await
    }

    /// Asks `adb` about one emulator.
    async fn ask_adb<const N: usize>(&self, serial: &str, rest: [&str; N], limit: Duration) -> Result<Ran> {
        let mut args = words(["-s", serial]);
        args.extend(words(rest));
        tools::run(&self.adb()?, args, self.tools.limit(limit)).await
    }

    /// The simulators or emulators there are. An error says, in one sentence, what is needed to have any.
    async fn list(&self, kind: Kind) -> Result<Vec<Device>> {
        let devices = match kind {
            Kind::Ios => {
                let ran = self.ask_xcrun(words(["simctl", "list", "devices", "available", "-j"]), QUICK).await?;
                // Xcode's command line tools alone have `xcrun` and no simulators.
                let listed = if ran.ok() { parse_simulators(&ran.text()) } else { Err(anyhow!(ran.last_words())) };
                listed.map_err(|said| anyhow!("{NEEDS_XCODE} (Asked for its simulators, xcrun said: {said}.)"))?
            }
            Kind::Android => {
                let ran = tools::run(&self.adb()?, words(["devices", "-l"]), self.tools.limit(QUICK)).await?;
                if !ran.ok() {
                    bail!("adb did not list the devices. It said: {}", ran.last_words());
                }
                let mut devices = Vec::new();
                // The names the Device Manager gave the ones that run, to tell them from the ones that are off.
                let mut running = Vec::new();
                let android = |id: String, key: String, name: String, system: String, state, usb, note| Device {
                    id,
                    key,
                    name,
                    system,
                    state,
                    family: "Android",
                    browser: true,
                    usb,
                    note,
                    device_type: None,
                };
                for Attached { serial, state, model, usb } in parse_attached(&ran.text()) {
                    if state != "device" {
                        let name = model.unwrap_or_else(|| serial.clone());
                        // A phone that was plugged in and not yet allowed to be asked anything.
                        let note = (usb && state == "unauthorized")
                            .then(|| "Allow USB debugging on the phone, then look again.".to_string());
                        let key = serial.clone();
                        devices.push(android(serial, key, name, "Android".into(), "starting", usb, note));
                        continue;
                    }
                    // The name the user gave it in the Device Manager, and the Android it runs.
                    let given = match usb {
                        true => None,
                        false => Self::said(self.ask_adb(&serial, ["emu", "avd", "name"], QUICK).await)
                            .filter(|name| name != "OK" && is_avd_name(name)),
                    };
                    running.extend(given.clone());
                    let key = given.as_ref().map_or_else(|| serial.clone(), |name| format!("{AVD}{name}"));
                    let name = given.map(|name| name.replace('_', " ")).or(model).unwrap_or_else(|| serial.clone());
                    let release = Self::said(
                        self.ask_adb(&serial, ["shell", "getprop", "ro.build.version.release"], QUICK).await,
                    );
                    let system = release.map_or("Android".into(), |release| format!("Android {release}"));
                    devices.push(android(serial, key, name, system, "running", usb, None));
                }
                // The ones that are off: they can be started from here.
                for name in self.avds().await {
                    if !running.contains(&name) {
                        let id = format!("{AVD}{name}");
                        let shown = name.replace('_', " ");
                        devices.push(android(id.clone(), id, shown, "Android".into(), "off", false, None));
                    }
                }
                devices
            }
        };
        if devices.is_empty() {
            bail!(match kind {
                Kind::Ios => NO_SIMULATOR,
                Kind::Android => self.no_emulator(),
            });
        }
        Ok(devices)
    }

    /// What is missing for an emulator: one in the Device Manager, or the program that starts one.
    fn no_emulator(&self) -> &'static str {
        if self.emulator().is_some() { NO_AVD } else { NO_EMULATOR }
    }

    /// Opens an address on a device, or installs a built app on it and starts that, and makes it the
    /// device this task shows in that slot.
    async fn open(&self, task_id: &str, slot: &str, window: u64, kind: Kind, id: &str, show: Show) -> Result<Value> {
        // An emulator that is off is asked for by its name in the Device Manager. One of that name that
        // runs by now is that emulator (the tab asks again on Reload); otherwise it is started below.
        let mut id = id.to_string();
        let mut to_start = None;
        if kind == Kind::Android
            && let Some(name) = id.strip_prefix(AVD).map(str::to_string)
        {
            if !is_avd_name(&name) {
                bail!("That device is not there any more. Look again for the ones that are.");
            }
            match self.emulator_named(&name).await? {
                Some((serial, true)) => id = serial,
                // One that is there and not ready yet is somebody else's start: it is waited for, not started twice.
                Some((_, false)) => to_start = Some((name, false)),
                None => to_start = Some((name, true)),
            }
        }
        let before = self.sessions.lock().unwrap().get(&slot_key(task_id, slot)).cloned();
        if let Some(before) = &before {
            if before.kind != kind || before.id != id {
                // Another device was on show in this slot: that is over first.
                self.close_slot(task_id, slot).await;
            } else if before.port != show.port() {
                // The same device for an app on another port, or for one that needs no port: the device
                // stays on, as it is; only the way to the old port is taken back.
                self.sessions.lock().unwrap().remove(&slot_key(task_id, slot));
                self.take_back_port(before).await;
                // A build or the device's own screen needs no page of the app: its relay and the way to it go too.
                if !matches!(show, Show::Address(..)) {
                    self.take_back_page(before).await;
                }
            }
        }
        // What this call starts is shut down again when the call fails: no tab shows it then.
        let mut mine = None;
        let opened = self.open_on((task_id, slot), window, kind, id, to_start, &show, before, &mut mine).await;
        if opened.is_err()
            && let Some(id) = mine
        {
            self.shut_down_ours(kind, &id, &id).await;
        }
        opened
    }

    /// The part of `open` after which a device may be running because of it. `mine` is set to the
    /// device this call started, so the caller can shut it down again when this fails.
    #[allow(clippy::too_many_arguments)]
    async fn open_on(
        &self,
        (task_id, slot): (&str, &str),
        window: u64,
        kind: Kind,
        mut id: String,
        to_start: Option<(String, bool)>,
        show: &Show,
        before: Option<Session>,
        mine: &mut Option<String>,
    ) -> Result<Value> {
        if let Some((name, start)) = to_start {
            id = self.start_emulator(&name, start).await?;
            // Only one the core started itself is the core's to shut down.
            if start {
                self.started.lock().unwrap().insert(id.clone());
                *mine = Some(id.clone());
            }
        }
        let id = id.as_str();
        let listed = self.list(kind).await?;
        // Only phones on a cable and no emulator: what is missing for one is said, as with none at all.
        let no_emulator = kind == Kind::Android && listed.iter().all(|device| device.usb);
        let device = listed.into_iter().find(|device| device.id == id).ok_or_else(|| match no_emulator {
            true => anyhow!(self.no_emulator()),
            false => anyhow!("That device is not there any more. Look again for the ones that are."),
        })?;
        let name = device.name.clone();
        if !device.browser && matches!(show, Show::Address(..)) {
            bail!("{name} {NO_BROWSER}");
        }
        let shown = show.shown();
        // What is known of the device from the last time this tab showed it. A way to the port is
        // the core's own only for the very port it was made for.
        let same = before.as_ref().filter(|before| before.kind == kind && before.id == id);
        let mut session = Session {
            kind,
            id: id.to_string(),
            name: name.clone(),
            device_type: device.device_type.clone(),
            port: show.port(),
            window,
            reversed: same.is_some_and(|before| before.reversed && before.port == show.port()),
            size: same.and_then(|before| before.size),
            scale: same.and_then(|before| before.scale),
            density: same.and_then(|before| before.density),
            page: None,
            page_reversed: same.is_some_and(|before| before.page_reversed) && matches!(show, Show::Address(..)),
        };
        // The app's page goes through a relay of the slot's own; a build or the device's own screen needs none.
        let had = same.and_then(|before| before.page.clone());
        match show {
            Show::Address(target, _) => session.page = Some(self.page_relay((task_id, slot), had, target)?),
            _ => {
                if let Some(page) = had {
                    page.stop().await;
                }
            }
        }

        match kind {
            Kind::Ios if device.state != "running" => {
                // One that is off is the core's from the moment it is asked to start, also when the
                // start fails or runs out of time. One that somebody else was starting is theirs.
                if device.state == "off" {
                    self.started.lock().unwrap().insert(id.to_string());
                    *mine = Some(id.to_string());
                }
                // `-b` starts a simulator that is off, and the command returns when it is ready for an address.
                let ran = self.ask_xcrun(words(["simctl", "bootstatus", id, "-b"]), BOOT_LIMIT).await;
                if let Some(said) = failure(&ran) {
                    bail!("{name} did not start. xcrun said: {said}");
                }
            }
            Kind::Android if device.state != "running" => {
                self.let_go(session).await;
                bail!("{name} is still starting. Wait for its home screen, then look again.");
            }
            _ => {}
        }
        let put = match (kind, show) {
            (Kind::Ios, Show::Address(target, path)) => {
                self.address_on_simulator(&session, target, path).await.map(|()| None)
            }
            (Kind::Android, Show::Address(target, path)) => {
                self.address_on_emulator(&mut session, target, path).await.map(|()| None)
            }
            (Kind::Ios, Show::Build(build)) => self.build_on_simulator(id, build).await.map(Some),
            (Kind::Android, Show::Build(build)) => self.build_on_emulator(id, build).await.map(Some),
            (_, Show::Screen) => Ok(None),
        };
        let app = match put {
            Ok(app) => app,
            Err(said) => {
                // Whatever the tab started is not left running behind a failure.
                self.let_go(session).await;
                bail!("{name} {said:#}");
            }
        };

        let started_here = self.started.lock().unwrap().contains(id);
        let (touch, touch_needs) = self.touch(kind);
        // The window that asked went away while the device was starting: nobody is looking at it.
        if window != 0 && !self.windows.lock().unwrap().contains(&window) {
            self.let_go(session).await;
            bail!("The window that asked for {name} is gone");
        }
        self.sessions.lock().unwrap().insert(slot_key(task_id, slot), session);
        let mut opened = json!({
            "kind": kind, "id": id, "name": name, "address": shown, "startedHere": started_here,
            "touch": touch, "touchNeeds": touch_needs, "system": device.system, "family": device.family,
            "usb": device.usb, "browser": device.browser, "rotate": self.rotates(kind, device.usb),
        });
        if let Some(app) = app {
            opened["app"] = app;
        }
        Ok(opened)
    }

    /// Opens the address of an app in a simulator, through the relay of its slot. An error is what
    /// follows the name of the device: "did not open …".
    async fn address_on_simulator(&self, session: &Session, target: &Target, path: &str) -> Result<()> {
        // The simulator shares this computer's network: the relay's address works in it as it is.
        let port = session.page.as_ref().map(|page| page.port()).ok_or_else(|| anyhow!("has no way to the app"))?;
        let url = format!("http://127.0.0.1:{port}{path}");
        let ran = self.ask_xcrun(words(["simctl", "openurl", &session.id, &url]), OPEN_LIMIT).await;
        if let Some(said) = failure(&ran) {
            bail!("did not open {}. xcrun said: {said}", Show::Address(target.clone(), path.to_string()).shown());
        }
        Ok(())
    }

    /// Gives an emulator a way to the port of an app on this computer, and to the relay of its slot,
    /// and opens the address there through the relay. A way the core made is noted in the session,
    /// also when the address then does not open.
    async fn address_on_emulator(&self, session: &mut Session, target: &Target, path: &str) -> Result<()> {
        let id = session.id.clone();
        let id = id.as_str();
        let relay = session.page.as_ref().map(|page| page.port()).ok_or_else(|| anyhow!("has no way to the app"))?;
        // "localhost" on the emulator is the emulator itself. The ports are passed on to this computer,
        // unless a rule for one is there already: one the core did not make is somebody else's and
        // stays. They are looked for every time: an emulator that was started again has lost its rules.
        // The app's own port too: a page may ask for its address as it knows it.
        let listed = match self.ask_adb(id, ["reverse", "--list"], QUICK).await {
            Ok(listed) => listed.text(),
            Err(error) => bail!("could not be asked about its ports: {error:#}"),
        };
        for (port, made) in [(target.port, &mut session.reversed), (relay, &mut session.page_reversed)] {
            if passes_on(&listed, port) {
                continue;
            }
            let rule = format!("tcp:{port}");
            let ran = self.ask_adb(id, ["reverse", &rule, &rule], QUICK).await;
            if let Some(said) = failure(&ran) {
                bail!("could not be given a way to port {port} of this computer. adb said: {said}");
            }
            *made = true;
        }
        let url = device_word(&format!("http://localhost:{relay}{path}"));
        let view = ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", &url];
        let ran = self.ask_adb(id, view, OPEN_LIMIT).await;
        // `am` reports some failures in words only, with a code that says all is well.
        let complaint =
            ran.as_ref().ok().filter(|ran| ran.text().contains("Error:")).map(|ran| ran.text().trim().to_string());
        if let Some(said) = failure(&ran).or(complaint) {
            bail!("did not open {}. adb said: {said}", Show::Address(target.clone(), path.to_string()).shown());
        }
        Ok(())
    }

    /// Installs an app that was built for the simulator and starts it. Gives what the tab says of it:
    /// its name, what it calls itself, and whether it was started.
    async fn build_on_simulator(&self, id: &str, build: &Path) -> Result<Value> {
        let app = Show::Build(build.to_path_buf()).shown();
        let mut install = words(["simctl", "install", id]);
        install.push(build.as_os_str().to_owned());
        if let Some(said) = failure(&self.ask_xcrun(install, INSTALL_LIMIT).await) {
            bail!("did not take {app}. xcrun said: {said}");
        }
        // The app is started by what it calls itself, which its Info.plist says. A built one is not
        // text: the system's own `plutil` reads it, and `xcrun` finds that like any other tool.
        let mut ask = words(["plutil", "-extract", "CFBundleIdentifier", "raw", "-o", "-"]);
        ask.push(build.join("Info.plist").into_os_string());
        let bundle = Self::said(self.ask_xcrun(ask, QUICK).await).filter(|bundle| builds::is_app_id(bundle));
        let Some(bundle) = bundle else {
            let note = format!(
                "{app} is installed. It was not started from here: its Info.plist does not say what the app calls itself. Open it on the simulator."
            );
            return Ok(json!({ "name": app, "id": null, "started": false, "note": note }));
        };
        // One that runs already is the one from before this install: it is ended, so what shows is what was built.
        let start = words(["simctl", "launch", "--terminate-running-process", id, &bundle]);
        if let Some(said) = failure(&self.ask_xcrun(start, OPEN_LIMIT).await) {
            bail!("took {app} and did not start it. xcrun said: {said}");
        }
        Ok(json!({ "name": app, "id": bundle, "started": true, "note": null }))
    }

    /// Installs an .apk on an emulator and starts the app in it.
    async fn build_on_emulator(&self, id: &str, build: &Path) -> Result<Value> {
        let app = Show::Build(build.to_path_buf()).shown();
        // `-r` puts it over the one that is there and keeps what that one stored; `-t` takes a build
        // Android Studio marked as one for trying out.
        let mut install = words(["-s", id, "install", "-r", "-t"]);
        install.push(build.as_os_str().to_owned());
        let ran = tools::run(&self.adb()?, install, self.tools.limit(INSTALL_LIMIT)).await;
        // The reason is quoted by itself: adb puts the whole path of the file before it, and an older
        // adb gives it with a code that says all is well.
        if let Some(said) = ran.as_ref().ok().and_then(install_refusal).or_else(|| failure(&ran)) {
            bail!("did not take {app}. adb said: {said}");
        }
        let Some(package) = builds::package_of(build) else {
            let note = format!(
                "{app} is installed. It was not started from here: nothing beside the file says what the app calls itself (Gradle leaves output-metadata.json there). Open it from the emulator's list of apps."
            );
            return Ok(json!({ "name": app, "id": null, "started": false, "note": note }));
        };
        // The app's first screen, without knowing what it is called: what a press on its icon starts.
        let start = ["shell", "monkey", "-p", &package, "-c", "android.intent.category.LAUNCHER", "1"];
        let ran = self.ask_adb(id, start, OPEN_LIMIT).await;
        // It says "No activities found to run, monkey aborted" with a code that says all is well.
        let aborted = |ran: &Ran| {
            let said = format!("{}\n{}", ran.text(), String::from_utf8_lossy(&ran.stderr));
            said.lines()
                .map(str::trim)
                .find(|line| line.contains("monkey aborted") || line.contains("No activities"))
                .map(str::to_string)
        };
        if let Some(said) = failure(&ran).or_else(|| ran.as_ref().ok().and_then(aborted)) {
            bail!("took {app} and did not start it. adb said: {said}");
        }
        Ok(json!({ "name": app, "id": package, "started": true, "note": null }))
    }

    /// Where Xcode keeps what it builds, when that is a place to look for the builds of a task.
    fn derived_data(&self) -> Option<PathBuf> {
        if let Some(named) = &self.tools.derived_data {
            return Some(named.clone());
        }
        // An `xcrun` that was named is a stand-in: the builds of this computer's own projects are not its.
        if self.tools.xcrun.is_some() || !cfg!(target_os = "macos") {
            return None;
        }
        dirs::home_dir().map(|home| home.join("Library/Developer/Xcode/DerivedData"))
    }

    /// The apps a task has built for a device of this kind, the newest first.
    async fn builds(&self, kind: Kind, folder: PathBuf) -> Result<Vec<builds::Build>> {
        let derived = self.derived_data();
        let found = tokio::task::spawn_blocking(move || builds::find(kind, &folder, derived.as_deref())).await;
        found.context("The folder of the task could not be read for builds")
    }

    /// A picture of the screen of the device this task shows. `have` is the mark of the picture the
    /// interface has: when the screen still looks the same, only that is said and no picture is sent again.
    /// `data_dir` is where the core keeps its own files: a simulator's picture passes through one.
    async fn screen(&self, (task_id, slot): (&str, &str), have: Option<&str>, data_dir: &Path) -> Result<Value> {
        let session = self.session(task_id, slot)?;
        let (ran, picture) = match session.kind {
            Kind::Ios => {
                // `simctl` says that "-" for the file means its output. The one of Xcode 27.2 writes a file
                // called "-" into the folder it runs in and prints nothing, so it is given a file and that is read.
                let scratch = crate::shots::Scratch::new(data_dir, "screens")?;
                let file = scratch.0.join("screen.png");
                let mut args = words(["simctl", "io", &session.id, "screenshot", "--type=png"]);
                args.push(file.as_os_str().to_owned());
                let ran = self.ask_xcrun(args, SCREEN_LIMIT).await?;
                (ran, tokio::fs::read(&file).await.unwrap_or_default())
            }
            Kind::Android => {
                let mut ran = self.ask_adb(&session.id, ["exec-out", "screencap", "-p"], SCREEN_LIMIT).await?;
                let picture = std::mem::take(&mut ran.stdout);
                (ran, picture)
            }
        };
        let size = crate::shots::png_size(&picture).filter(|_| ran.ok());
        let Some(size) = size else {
            let said = if ran.timed_out { "it did not answer in time".to_string() } else { ran.complaint() };
            bail!("{} gave no picture of its screen: {said}. Is it still running?", session.name);
        };
        // A touch is told as a part of the screen: it lands by the size of the picture that was seen.
        self.keep(task_id, slot, &session.id, |kept| kept.size = Some(size));
        // How large the screen is in its own points, so that it can be drawn beside a page at the same scale.
        let per_point = self.per_point(task_id, slot, &session).await;
        let points = per_point.map(|per| {
            let side = |pixels: u32| (f64::from(pixels) / per).round();
            [side(size.0), side(size.1)]
        });
        let mut hasher = std::hash::DefaultHasher::new();
        picture.hash(&mut hasher);
        let mark = format!("{:016x}", hasher.finish());
        if have == Some(mark.as_str()) {
            return Ok(json!({ "at": now_ms(), "mark": mark, "same": true, "points": points }));
        }
        let png = base64::engine::general_purpose::STANDARD.encode(&picture);
        Ok(json!({ "at": now_ms(), "mark": mark, "png": png, "points": points }))
    }

    /// The session of a slot, or the sentence that says there is none.
    fn session(&self, task_id: &str, slot: &str) -> Result<Session> {
        let session = self.sessions.lock().unwrap().get(&slot_key(task_id, slot)).cloned();
        session.ok_or_else(|| anyhow!("No device is on show for this task. Pick one again."))
    }

    /// Changes what is kept of a session, while it still shows the same device.
    fn keep(&self, task_id: &str, slot: &str, id: &str, change: impl FnOnce(&mut Session)) {
        if let Some(kept) = self.sessions.lock().unwrap().get_mut(&slot_key(task_id, slot))
            && kept.id == id
        {
            change(kept);
        }
    }

    /// How many pixels of a device's picture make one of its points, when that can be known: for a
    /// simulator what `idb` said or what Xcode says of its kind, for Android the density it draws at.
    async fn per_point(&self, task_id: &str, slot: &str, session: &Session) -> Option<f64> {
        match session.kind {
            Kind::Ios => match session.scale {
                Some(known) => Some(known),
                None => self.type_scale(session.device_type.as_deref()?).await,
            },
            Kind::Android => {
                if let Some(known) = session.density {
                    return known;
                }
                let said = self.ask_adb(&session.id, ["shell", "wm", "density"], QUICK).await;
                let density = said.ok().filter(Ran::ok).and_then(|ran| parse_density(&ran.text()));
                self.keep(task_id, slot, &session.id, |kept| kept.density = Some(density));
                density
            }
        }
    }

    /// How many pixels make a point on a kind of simulator: Xcode's profile of the kind says it. Read once.
    async fn type_scale(&self, device_type: &str) -> Option<f64> {
        if let Some(known) = self.type_scales.lock().unwrap().get(device_type) {
            return *known;
        }
        let listed = self.ask_xcrun(words(["simctl", "list", "devicetypes", "-j"]), QUICK).await.ok().filter(Ran::ok);
        let bundle = listed.and_then(|ran| bundle_of(&ran.text(), device_type));
        let scale = match bundle {
            Some(bundle) => {
                let mut ask = words([
                    "plutil",
                    "-extract",
                    "capabilities.ArtworkTraits.ArtworkDeviceScaleFactor",
                    "raw",
                    "-o",
                    "-",
                ]);
                ask.push(bundle.join("Contents/Resources/capabilities.plist").into_os_string());
                Self::said(self.ask_xcrun(ask, QUICK).await)
                    .and_then(|said| said.parse::<f64>().ok())
                    .filter(|scale| (1.0..=4.0).contains(scale))
            }
            None => None,
        };
        self.type_scales.lock().unwrap().insert(device_type.to_string(), scale);
        scale
    }

    /// Brings the window of the device forward, where one can tap and type.
    async fn front(&self, (task_id, slot): (&str, &str)) -> Result<()> {
        let session = self.session(task_id, slot)?;
        if session.kind != Kind::Ios {
            bail!("The emulator's window cannot be brought forward from here. Look for it among your windows.");
        }
        // `open` asks the system for the Simulator app; `xcrun` finds `open` like any other tool.
        let args = words(["open", "-a", "Simulator", "--args", "-CurrentDeviceUDID", &session.id]);
        if let Some(said) = failure(&self.ask_xcrun(args, QUICK).await) {
            bail!("The Simulator window could not be brought forward. It said: {said}");
        }
        Ok(())
    }

    /// Passes a touch on to the device a task shows: a tap or a swipe on its picture, typed text, a button.
    /// With `describe`, a tap is told first what is under it, for the Mirror of an app (see [`native`]):
    /// `{ element }` then, else `{}`.
    async fn input(&self, (task_id, slot): (&str, &str), touch: Touch, describe: bool) -> Result<Value> {
        let session = self.session(task_id, slot)?;
        let element = match &touch {
            Touch::Tap { x, y } if describe => self.element_at((task_id, slot), &session, *x, *y).await,
            _ => None,
        };
        self.pass_on((task_id, slot), &session, touch).await?;
        Ok(match element {
            Some(element) => json!({ "element": element }),
            None => json!({}),
        })
    }

    async fn pass_on(&self, at: (&str, &str), session: &Session, touch: Touch) -> Result<()> {
        // What the core itself will not pass on is said as it is; what the device refused, in its words.
        let ran = match session.kind {
            Kind::Android => self.touch_emulator(session, &touch).await?,
            Kind::Ios => self.touch_simulator(at, session, &touch).await?,
        };
        if let Some(said) = failure(&Ok(ran)) {
            bail!("{} did not take that. It said: {said}", session.name);
        }
        Ok(())
    }

    async fn touch_emulator(&self, session: &Session, touch: &Touch) -> Result<Ran> {
        let size = || session.size.ok_or_else(|| anyhow!(NO_PICTURE_YET));
        let id = session.id.as_str();
        match touch {
            Touch::Tap { x, y } => {
                let (x, y) = place(size()?, *x, *y);
                self.ask_adb(id, ["shell", "input", "tap", &x.to_string(), &y.to_string()], QUICK).await
            }
            Touch::Swipe { x, y, x2, y2 } => {
                let ((x, y), (x2, y2)) = (place(size()?, *x, *y), place(size()?, *x2, *y2));
                let [x, y, x2, y2] = [x, y, x2, y2].map(|at| at.to_string());
                self.ask_adb(id, ["shell", "input", "swipe", &x, &y, &x2, &y2, SWIPE_MS], QUICK).await
            }
            Touch::Text(text) => self.ask_adb(id, ["shell", "input", "text", &android_text(text)?], QUICK).await,
            Touch::Key(key) => {
                let code = match key {
                    Key::Home => "KEYCODE_HOME",
                    Key::Back => "KEYCODE_BACK",
                    Key::Recent => "KEYCODE_APP_SWITCH",
                    Key::Enter => "KEYCODE_ENTER",
                    Key::Delete => "KEYCODE_DEL",
                };
                self.ask_adb(id, ["shell", "input", "keyevent", code], QUICK).await
            }
        }
    }

    async fn ask_idb<const N: usize>(&self, udid: &str, what: [&str; N], rest: &[String]) -> Result<Ran> {
        let idb = self.idb().ok_or_else(|| anyhow!(NEEDS_IDB))?;
        let mut args = words(what);
        args.extend(words(["--udid", udid]));
        args.extend(rest.iter().map(OsString::from));
        tools::run(&idb, args, self.tools.limit(QUICK)).await
    }

    /// How many pixels of a simulator's picture make one point of its screen. `idb` counts in points.
    async fn points_of(&self, (task_id, slot): (&str, &str), session: &Session, size: (u32, u32)) -> f64 {
        if let Some(known) = session.scale {
            return known;
        }
        let described = self.ask_idb(&session.id, ["describe"], &["--json".to_string()]).await;
        let long_side = described
            .ok()
            .filter(Ran::ok)
            .and_then(|ran| serde_json::from_str::<Value>(&ran.text()).ok())
            .and_then(|said| {
                let screen = said.get("screen_dimensions")?;
                let side = |name: &str| screen.get(name).and_then(Value::as_f64);
                Some(side("width_points")?.max(side("height_points")?))
            })
            .filter(|points| *points >= 1.0);
        let Some(points) = long_side else {
            // It would not say: an iPad draws two pixels to a point, an iPhone of these years three.
            // A guess is not kept: the next touch asks again.
            return if session.name.contains("iPad") { 2.0 } else { 3.0 };
        };
        let scale = f64::from(size.0.max(size.1)) / points;
        self.keep(task_id, slot, &session.id, |kept| kept.scale = Some(scale));
        scale
    }

    async fn touch_simulator(&self, at: (&str, &str), session: &Session, touch: &Touch) -> Result<Ran> {
        if self.idb().is_none() {
            bail!(NEEDS_IDB);
        }
        let id = session.id.as_str();
        let size = || session.size.ok_or_else(|| anyhow!(NO_PICTURE_YET));
        match touch {
            Touch::Tap { x, y } => {
                let scale = self.points_of(at, session, size()?).await;
                let (x, y) = place(size()?, *x, *y);
                let at = [x, y].map(|pixel| (f64::from(pixel) / scale).round().to_string());
                self.ask_idb(id, ["ui", "tap"], &at).await
            }
            Touch::Swipe { x, y, x2, y2 } => {
                let scale = self.points_of(at, session, size()?).await;
                let ((x, y), (x2, y2)) = (place(size()?, *x, *y), place(size()?, *x2, *y2));
                let mut rest = [x, y, x2, y2].map(|pixel| (f64::from(pixel) / scale).round().to_string()).to_vec();
                rest.extend(["--duration".to_string(), "0.25".to_string()]);
                self.ask_idb(id, ["ui", "swipe"], &rest).await
            }
            // Behind "--", so that text which begins with a dash is typed, not read as an option of idb.
            Touch::Text(text) => self.ask_idb(id, ["ui", "text"], &["--".to_string(), text.clone()]).await,
            Touch::Key(Key::Home) => self.ask_idb(id, ["ui", "button"], &["HOME".to_string()]).await,
            // The codes of a keyboard: 40 is Return, 42 is the key that deletes backwards.
            Touch::Key(Key::Enter) => self.ask_idb(id, ["ui", "key"], &["40".to_string()]).await,
            Touch::Key(Key::Delete) => self.ask_idb(id, ["ui", "key"], &["42".to_string()]).await,
            Touch::Key(Key::Back | Key::Recent) => bail!("An iPhone has no such button. Swipe on its picture instead."),
        }
    }

    /// Makes the device a task shows light or dark, the way its own settings would.
    async fn scheme(&self, (task_id, slot): (&str, &str), dark: bool) -> Result<()> {
        let session = self.session(task_id, slot)?;
        let ran = match session.kind {
            Kind::Ios => {
                let look = if dark { "dark" } else { "light" };
                self.ask_xcrun(words(["simctl", "ui", &session.id, "appearance", look]), QUICK).await
            }
            Kind::Android => {
                let night = if dark { "yes" } else { "no" };
                self.ask_adb(&session.id, ["shell", "cmd", "uimode", "night", night], QUICK).await
            }
        };
        if let Some(said) = failure(&ran) {
            bail!("{} did not change how it looks. It said: {said}", session.name);
        }
        Ok(())
    }

    /// Whether a device of this kind can be turned from here: an emulator by its own console, a simulator by `idb`.
    fn rotates(&self, kind: Kind, usb: bool) -> bool {
        match kind {
            Kind::Android => !usb,
            Kind::Ios => self.idb().is_some(),
        }
    }

    /// Turns the device a quarter, as its own Rotate button would. Gives what `idb` says it stands at now, for a simulator.
    async fn rotate(&self, (task_id, slot): (&str, &str)) -> Result<Value> {
        let session = self.session(task_id, slot)?;
        let name = session.name.clone();
        match session.kind {
            Kind::Android => {
                if !session.id.starts_with("emulator-") {
                    bail!("{name} is a device on a cable: turn the device itself.");
                }
                let ran = self.ask_adb(&session.id, ["emu", "rotate"], QUICK).await;
                if let Some(said) = failure(&ran) {
                    bail!("{name} did not turn. adb said: {said}");
                }
                Ok(json!({}))
            }
            Kind::Ios => {
                if self.idb().is_none() {
                    bail!(ROTATE_NEEDS_IDB);
                }
                let asked = self.ask_idb(&session.id, ["rotation"], &["--json".to_string()]).await;
                let now = asked
                    .ok()
                    .filter(Ran::ok)
                    .and_then(|ran| serde_json::from_str::<Value>(&ran.text()).ok())
                    .and_then(|said| said.get("orientation").and_then(Value::as_str).map(str::to_string))
                    .unwrap_or_default();
                let next = next_rotation(&now);
                let ran = self.ask_idb(&session.id, ["rotation"], &[next.to_string()]).await;
                if let Some(said) = failure(&ran) {
                    bail!("{name} did not turn. idb said: {said}");
                }
                Ok(json!({ "orientation": next }))
            }
        }
    }

    /// How far a simulator that folds is open, in degrees from 0 (closed) to 180 (flat), and with `to` sets it.
    /// Only a simulator whose system can fold answers: idb says so for one that cannot.
    async fn fold(&self, (task_id, slot): (&str, &str), to: Option<u32>) -> Result<Value> {
        let session = self.session(task_id, slot)?;
        let name = session.name.clone();
        if session.kind != Kind::Ios {
            bail!("{name} cannot be folded from here.");
        }
        if self.idb().is_none() {
            bail!(FOLD_NEEDS_IDB);
        }
        if let Some(angle) = to {
            if angle > 180 {
                bail!("A fold goes from 0, closed, to 180, open flat.");
            }
            let ran = self.ask_idb(&session.id, ["hinge"], &[angle.to_string()]).await;
            if let Some(said) = failure(&ran) {
                bail!("{name} did not fold. idb said: {said}");
            }
        }
        let ran = self.ask_idb(&session.id, ["hinge"], &["--json".to_string()]).await;
        if let Some(said) = failure(&ran) {
            bail!("{name} does not fold: {said}");
        }
        let said = ran.ok().and_then(|ran| serde_json::from_str::<Value>(&ran.text()).ok());
        let angle = said.and_then(|said| said.get("angle").and_then(Value::as_f64)).filter(|angle| angle.is_finite());
        let angle = angle.ok_or_else(|| anyhow!("{name} did not say how far it is open."))?;
        Ok(json!({ "angle": angle.round() }))
    }

    /// Shuts down a device the core started itself, once no task shows it any more. Says whether it did.
    async fn shut_down_ours(&self, kind: Kind, id: &str, name: &str) -> bool {
        // Another task still shows it: it stays on until that one lets go too.
        if self.sessions.lock().unwrap().values().any(|other| other.kind == kind && other.id == id) {
            return false;
        }
        // Only a device the core started is the core's to shut down.
        if !self.started.lock().unwrap().remove(id) {
            return false;
        }
        let ran = match kind {
            Kind::Ios => self.ask_xcrun(words(["simctl", "shutdown", id]), QUICK).await,
            Kind::Android => self.ask_adb(id, ["emu", "kill"], QUICK).await,
        };
        if let Some(said) = failure(&ran) {
            tracing::debug!("Could not shut down {name}: {said}");
        }
        true
    }

    /// Takes back the way to a port the core made on an emulator for a tab that no longer needs it.
    async fn take_back_port(&self, session: &Session) {
        if session.kind != Kind::Android || !session.reversed {
            return;
        }
        // Another task shows the same app on the same emulator: the way to the port is now that one's to take back.
        let inherited = {
            let mut sessions = self.sessions.lock().unwrap();
            let same = |other: &&mut Session| {
                other.kind == Kind::Android && other.id == session.id && other.port == session.port
            };
            sessions.values_mut().find(same).map(|heir| heir.reversed = true).is_some()
        };
        if inherited {
            return;
        }
        let rule = format!("tcp:{}", session.port);
        let ran = self.ask_adb(&session.id, ["reverse", "--remove", &rule], QUICK).await;
        if let Some(said) = failure(&ran) {
            tracing::debug!("Could not close port {} on {}: {said}", session.port, session.name);
        }
    }

    /// Undoes what the tab of a device did to it. The session is already out of the list.
    async fn let_go(&self, session: Session) {
        if let Some(page) = &session.page {
            page.stop().await;
        }
        // An emulator that is shut down takes every way to a port with it.
        if !self.shut_down_ours(session.kind, &session.id, &session.name).await {
            self.take_back_port(&session).await;
            self.take_back_page(&session).await;
        }
    }

    /// Stops the relay of the app's page a slot showed, and takes back the way to it the core made on an emulator.
    async fn take_back_page(&self, session: &Session) {
        let Some(page) = &session.page else { return };
        page.stop().await;
        if session.kind == Kind::Android && session.page_reversed {
            let rule = format!("tcp:{}", page.port());
            if let Some(said) = failure(&self.ask_adb(&session.id, ["reverse", "--remove", &rule], QUICK).await) {
                tracing::debug!("Could not close port {} on {}: {said}", page.port(), session.name);
            }
        }
    }

    /// Hands a message of the interface's Mirror to the app's page on the device of a slot. Says
    /// whether a page was there to take it: one that is still loading, or a build, has none.
    fn to_page(&self, (task_id, slot): (&str, &str), message: &Value) -> Result<bool> {
        let session = self.session(task_id, slot)?;
        match &session.page {
            Some(page) => page.send(message),
            None => Ok(false),
        }
    }

    /// Lets go of the device a task shows in one slot. Called when it is taken off the screen.
    async fn close_slot(&self, task_id: &str, slot: &str) {
        let session = self.sessions.lock().unwrap().remove(&slot_key(task_id, slot));
        if let Some(session) = session {
            self.let_go(session).await;
        }
    }

    /// Lets go of every device a task shows. Called when its Preview is left and when the task is finished.
    pub async fn close(&self, task_id: &str) {
        let slots: Vec<String> = {
            let sessions = self.sessions.lock().unwrap();
            sessions.keys().filter(|(task, _)| task == task_id).map(|(_, slot)| slot.clone()).collect()
        };
        for slot in slots {
            self.close_slot(task_id, &slot).await;
        }
    }

    /// Lets go of every device a window showed. Called when the window is gone.
    async fn close_window(&self, window: u64) {
        let slots: Vec<SlotKey> = {
            let sessions = self.sessions.lock().unwrap();
            sessions.iter().filter(|(_, session)| session.window == window).map(|(key, _)| key.clone()).collect()
        };
        for (task_id, slot) in slots {
            self.close_slot(&task_id, &slot).await;
        }
    }

    /// Lets go of every device. Called when the core shuts down.
    pub async fn close_all(&self) {
        let slots: Vec<SlotKey> = self.sessions.lock().unwrap().keys().cloned().collect();
        for (task_id, slot) in slots {
            self.close_slot(&task_id, &slot).await;
        }
        // Whatever the core started and no tab came to show (an open that failed half way) goes too.
        let left: Vec<String> = self.started.lock().unwrap().iter().cloned().collect();
        for id in left {
            let kind = if id.starts_with("emulator-") { Kind::Android } else { Kind::Ios };
            self.shut_down_ours(kind, &id, &id).await;
        }
    }
}

/// Where Xcode keeps the profile of a kind of simulator, as `xcrun simctl list devicetypes -j` says.
fn bundle_of(listed: &str, device_type: &str) -> Option<PathBuf> {
    let listed: Value = serde_json::from_str(listed).ok()?;
    let types = listed.get("devicetypes")?.as_array()?;
    let found = types.iter().find(|one| one.get("identifier").and_then(Value::as_str) == Some(device_type))?;
    found.get("bundlePath").and_then(Value::as_str).filter(|path| !path.is_empty()).map(PathBuf::from)
}

/// Why adb did not install a file, when it said so: "Failure [INSTALL_FAILED_…: …]".
fn install_refusal(ran: &Ran) -> Option<String> {
    let said = format!("{}\n{}", ran.text(), String::from_utf8_lossy(&ran.stderr));
    let reason = said.lines().rev().find_map(|line| line.find("Failure [").map(|at| line[at..].trim().to_string()))?;
    Some(reason.chars().take(300).collect())
}

/// What went wrong with a run, in the tool's own words, or `None` when it went well.
fn failure(ran: &Result<Ran>) -> Option<String> {
    match ran {
        Ok(ran) if ran.ok() => None,
        Ok(ran) if ran.timed_out => Some("it did not answer in time".into()),
        Ok(ran) => Some(ran.last_words()),
        Err(error) => Some(format!("{error:#}")),
    }
}

/// The key the arrangement of a project's frames is kept under.
fn arrangement_key(project_id: &str) -> String {
    format!("project.{project_id}.devices.arrangement")
}

/// The commands of the devices of the Preview. `kind` is "ios" or "android".
///
/// Every command about one device takes `slot`, the name the interface gives the device it shows
/// there (its key); a task shows one device in each slot, and several at once. Without a slot the
/// commands work on the one slot "" (an interface that shows one device at a time).
///
/// - `devices.list { taskId, kind }` gives `{ kind, needs, devices: [{ id, key, name, system, state,
///   family, browser, usb, note? }] }`. `needs` is one sentence that says what is missing when there is
///   nothing to list (for Android: no emulator, whatever is on a cable); `state` is "running", "off" or
///   "starting". For iOS every system Xcode has is
///   listed: a watch or a TV has no browser (`browser: false`). For Android the emulators, those that
///   are off as `avd:<its name>`, and the devices on a cable (`usb: true`).
/// - `devices.open { taskId, slot, kind, id, address }` starts the device when it is off, opens the
///   address on it and gives `{ kind, id, name, address, startedHere, touch, touchNeeds, system,
///   family, usb, browser, rotate }`. Asked again, it opens the address again.
/// - `devices.start { taskId, slot, kind, id }` starts the device when it is off and shows its own
///   screen, without opening anything on it: for a watch, which has no browser. It gives what
///   `devices.open` gives.
/// - `devices.builds { taskId, kind }` gives `{ kind, builds: [{ path, name, where, builtAt }] }`: the apps
///   the task has built for a device of that kind, the newest first. Nothing is built for it.
/// - `devices.install { taskId, slot, kind, id, path }` starts the device when it is off, installs the
///   build at `path` (one that was listed, or a path a person typed) and starts the app. It gives what
///   `devices.open` gives, with `address` the name of the build and
///   `app: { name, id, started, note }`: `id` is what the app calls itself, and `note` says what is
///   left to do by hand when it could not be started from here. Asked again, it installs again.
/// - `devices.screen { taskId, slot, have? }` gives `{ at, mark, png, points }`, a PNG in base64, or
///   `{ at, mark, same: true, points }` when the screen is the picture marked `have`. `points` is the
///   size of the screen in the device's own points, `[width, height]`, or null when that is not known.
///   `touch` says whether its picture can be tapped from here, and `touchNeeds` what is missing when not.
/// - `devices.input { taskId, slot, what, … }` passes a touch on: `tap { x, y }`, `swipe { x, y, x2, y2 }`
///   (places are parts of the screen from 0 to 1), `text { text }`, `key { key }` with "home", "back",
///   "recent", "enter" or "delete". A tap with `describe: true` gives `{ element: { id, label, kind } }`,
///   what was under it, when the device says: for the Mirror in an app of its own.
/// - `devices.mirror { taskId, slot, message }` hands a message of the Mirror (`mirror`, `repeat` or
///   `hello`) to the app's page on the device and gives `{ sent }`, whether a page was there to take
///   it. What the page says comes back as the event `devices.page { taskId, slot, message }`; when it
///   goes away, `message` is `{ type: "gone" }`.
/// - `devices.repeat { taskId, slot, action }` repeats on an app of its own what was done on the
///   device that leads: `{ kind: "tap", target }` or `{ kind: "text", target?, text }`, `target` an
///   element as `devices.input` described it. It waits a while for the element and gives `{ ok }`,
///   or `{ ok: false, why }`: "no such button".
/// - `devices.scheme { taskId, slot, scheme }` makes the device "light" or "dark".
/// - `devices.rotate { taskId, slot }` turns the device a quarter: an emulator by its console, a
///   simulator by `idb`. `devices.fold { taskId, slot, angle? }` gives `{ angle }`, how far a simulator
///   that folds is open (0 closed, 180 flat), and sets it first when `angle` is given; through `idb`.
/// - `devices.front { taskId, slot }` brings the Simulator window forward. `devices.close { taskId, slot? }`
///   lets the device of that slot go, or every device of the task without a slot.
/// - `devices.layout { taskId }` gives how the frames of the task's project stand: `{ order, pinned,
///   hidden, byKind, sets: [{ name, items: [{ key, name }] }] }`. `devices.arrange { taskId, order?,
///   pinned?, hidden?, byKind? }` changes it, `devices.saveSet { taskId, name, items }` saves a set
///   (one of the same name is replaced) and `devices.dropSet { taskId, name }` removes one; each gives
///   the arrangement as it stands then.
pub async fn command(previews: &Previews, manager: &Manager, method: &str, params: &Value) -> Result<Value> {
    let text =
        |name: &str| params.get(name).and_then(Value::as_str).ok_or_else(|| anyhow!("Missing parameter: {name}"));
    let task_id = text("taskId")?;
    let task = manager.task(task_id)?;
    let devices = &previews.devices;
    let slot = params.get("slot").and_then(Value::as_str).unwrap_or_default();
    if slot.len() > MAX_SLOT {
        bail!("That slot name is too long");
    }
    let at = (task_id, slot);
    // The door tells which window asks, so the device can be let go when that window is gone.
    let window = params.get("window").and_then(Value::as_u64).unwrap_or(0);
    let arrangement = || {
        let stored = manager.store().setting(&arrangement_key(&task.row.project_id)).ok().flatten();
        arrange::Arrangement::read(stored.as_deref())
    };
    let keep = |arranged: arrange::Arrangement| -> Result<Value> {
        let text = serde_json::to_string(&arranged)?;
        manager.store().set_setting(&arrangement_key(&task.row.project_id), Some(&text))?;
        Ok(json!(arranged))
    };
    match method {
        "devices.list" => {
            let kind = Kind::read(params)?;
            Ok(match devices.list(kind).await {
                // Phones on a cable and no emulator: what is needed for one is still said.
                Ok(listed) if kind == Kind::Android && listed.iter().all(|device| device.usb) => {
                    json!({ "kind": kind, "needs": devices.no_emulator(), "devices": listed })
                }
                Ok(listed) => json!({ "kind": kind, "needs": null, "devices": listed }),
                // Nothing to list is not a failure of the command: the tab says what is needed.
                Err(needs) => json!({ "kind": kind, "needs": format!("{needs:#}"), "devices": [] }),
            })
        }
        "devices.open" => {
            let (target, path) = split_address(text("address")?)?;
            devices.open(task_id, slot, window, Kind::read(params)?, text("id")?, Show::Address(target, path)).await
        }
        "devices.start" => devices.open(task_id, slot, window, Kind::read(params)?, text("id")?, Show::Screen).await,
        "devices.builds" => {
            let kind = Kind::read(params)?;
            let found = devices.builds(kind, manager.cwd(task_id)?).await?;
            Ok(json!({ "kind": kind, "builds": found }))
        }
        "devices.install" => {
            let kind = Kind::read(params)?;
            let build = builds::named(kind, &manager.cwd(task_id)?, text("path")?)?;
            devices.open(task_id, slot, window, kind, text("id")?, Show::Build(build)).await
        }
        "devices.screen" => devices.screen(at, params.get("have").and_then(Value::as_str), manager.data_dir()).await,
        "devices.input" => {
            let describe = params.get("describe").and_then(Value::as_bool) == Some(true);
            devices.input(at, Touch::read(params)?, describe).await
        }
        "devices.mirror" => {
            let message = params.get("message").ok_or_else(|| anyhow!("Missing parameter: message"))?;
            Ok(json!({ "sent": devices.to_page(at, message)? }))
        }
        "devices.repeat" => devices.repeat(at, native::Action::read(params)?).await,
        "devices.scheme" => match text("scheme")? {
            "light" => devices.scheme(at, false).await.map(|()| json!({})),
            "dark" => devices.scheme(at, true).await.map(|()| json!({})),
            _ => bail!("Missing parameter: scheme (light or dark)"),
        },
        "devices.rotate" => devices.rotate(at).await,
        "devices.fold" => {
            let angle = match params.get("angle") {
                None | Some(Value::Null) => None,
                Some(given) => Some(
                    given
                        .as_u64()
                        .and_then(|angle| u32::try_from(angle).ok())
                        .ok_or_else(|| anyhow!("angle is a number of degrees from 0 to 180"))?,
                ),
            };
            devices.fold(at, angle).await
        }
        "devices.front" => devices.front(at).await.map(|()| json!({})),
        "devices.close" => {
            match params.get("slot").and_then(Value::as_str) {
                Some(slot) => devices.close_slot(task_id, slot).await,
                None => devices.close(task_id).await,
            }
            Ok(json!({}))
        }
        "devices.layout" => Ok(json!(arrangement())),
        "devices.arrange" => keep(arrangement().arranged(params)?),
        "devices.saveSet" => keep(arrangement().with_set(text("name")?, &arrange::read_items(params.get("items"))?)?),
        "devices.dropSet" => keep(arrangement().without_set(text("name")?)),
        other => bail!("Unknown method: {other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_simulators_of_xcode_are_read_and_the_running_ones_come_first() {
        let listed = r#"{ "devices": {
            "com.apple.CoreSimulator.SimRuntime.iOS-18-6": [
                { "udid": "AAAA", "name": "iPhone 16", "state": "Shutdown", "isAvailable": true }
            ],
            "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
                { "udid": "BBBB", "name": "iPhone 17 Pro", "state": "Shutdown", "isAvailable": true },
                { "udid": "CCCC", "name": "iPad Air", "state": "Booted", "isAvailable": true },
                { "udid": "DDDD", "name": "iPhone 17", "state": "Booting", "isAvailable": true },
                { "udid": "EEEE", "name": "Broken", "state": "Shutdown", "isAvailable": false }
            ],
            "com.apple.CoreSimulator.SimRuntime.watchOS-12-0": [
                { "udid": "FFFF", "name": "Apple Watch", "state": "Booted", "isAvailable": true }
            ]
        } }"#;
        let devices = parse_simulators(listed).unwrap();
        let told: Vec<_> = devices
            .iter()
            .map(|d| (d.id.as_str(), d.name.as_str(), d.system.as_str(), d.state, d.family, d.browser))
            .collect();
        assert_eq!(
            told,
            vec![
                ("CCCC", "iPad Air", "iOS 27.0", "running", "iPad", true),
                // A watch is listed too, as what it is: it has no browser to open an address in.
                ("FFFF", "Apple Watch", "watchOS 12.0", "running", "Apple Watch", false),
                ("DDDD", "iPhone 17", "iOS 27.0", "starting", "iPhone", true),
                ("BBBB", "iPhone 17 Pro", "iOS 27.0", "off", "iPhone", true),
                ("AAAA", "iPhone 16", "iOS 18.6", "off", "iPhone", true),
            ]
        );
        // A simulator is known by its UDID from one start to the next.
        assert!(devices.iter().all(|d| d.key == d.id && !d.usb));
        let typed = r#"{ "devices": { "com.apple.CoreSimulator.SimRuntime.iOS-27-0": [
            { "udid": "PPPP", "name": "Big screen", "state": "Shutdown",
              "deviceTypeIdentifier": "com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5" } ] } }"#;
        let pad = &parse_simulators(typed).unwrap()[0];
        assert_eq!(
            (pad.family, pad.device_type.as_deref()),
            ("iPad", Some("com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-inch-M5"))
        );
        // This is what Xcode prints when it has a system and no simulator for it.
        let none = r#"{ "devices" : { "com.apple.CoreSimulator.SimRuntime.iOS-27-0" : [ ] } }"#;
        assert!(parse_simulators(none).unwrap().is_empty());
        assert!(parse_simulators("xcrun: error: unable to find utility \"simctl\"").is_err());
        assert!(parse_simulators("{}").is_err());
    }

    #[test]
    fn only_emulators_are_read_from_the_list_of_adb() {
        let listed = "* daemon started successfully\nList of devices attached\n\
            emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 device:emu64a transport_id:1\n\
            1eaed69e               device usb:1-1 product:1920N_RU model:vivo_1920 device:1920 transport_id:2\n\
            emulator-5556          offline transport_id:3\n\n";
        assert_eq!(
            parse_emulators(listed),
            vec![
                ("emulator-5554".to_string(), "device".to_string(), Some("sdk gphone64 arm64".to_string())),
                ("emulator-5556".to_string(), "offline".to_string(), None),
            ],
            "a phone on a cable is not an emulator"
        );
        assert!(parse_emulators("List of devices attached\n\n").is_empty());
    }

    #[test]
    fn a_phone_on_a_cable_is_listed_as_one() {
        let listed = "List of devices attached\n\
            emulator-5554          device product:sdk_gphone64_arm64 model:sdk_gphone64_arm64 transport_id:1\n\
            1eaed69e               device usb:1-1 product:1920N_RU model:vivo_1920 device:1920 transport_id:2\n\
            R58M41XYZ              unauthorized usb:1-2 transport_id:3\n\
            192.168.1.5:5555       device product:x model:Pixel_8 transport_id:4\n\n";
        let told: Vec<_> =
            parse_attached(listed).into_iter().map(|one| (one.serial, one.state, one.model, one.usb)).collect();
        assert_eq!(
            told,
            vec![
                ("emulator-5554".into(), "device".into(), Some("sdk gphone64 arm64".into()), false),
                ("1eaed69e".into(), "device".into(), Some("vivo 1920".into()), true),
                ("R58M41XYZ".into(), "unauthorized".into(), None, true),
                ("192.168.1.5:5555".into(), "device".into(), Some("Pixel 8".into()), true),
            ]
        );
    }

    #[test]
    fn how_many_pixels_make_a_point_is_read_from_what_android_and_xcode_say() {
        assert_eq!(parse_density("Physical density: 420\n"), Some(420.0 / 160.0));
        assert_eq!(
            parse_density("Physical density: 420\nOverride density: 480\n"),
            Some(3.0),
            "what the user set wins"
        );
        assert_eq!(parse_density("Physical density: lots\n"), None);
        assert_eq!(parse_density(""), None);
        let types = r#"{ "devicetypes": [
            { "identifier": "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro",
              "bundlePath": "/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPhone 17 Pro.simdevicetype" } ] }"#;
        assert_eq!(
            bundle_of(types, "com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro"),
            Some(PathBuf::from("/Library/Developer/CoreSimulator/Profiles/DeviceTypes/iPhone 17 Pro.simdevicetype"))
        );
        assert_eq!(bundle_of(types, "com.apple.CoreSimulator.SimDeviceType.iPad"), None);
        assert_eq!(bundle_of("nonsense", "x"), None);
    }

    #[test]
    fn rotate_turns_a_quarter_each_time_and_comes_round() {
        let mut now = "PORTRAIT";
        let mut seen = Vec::new();
        for _ in 0..4 {
            now = next_rotation(now);
            seen.push(now);
        }
        assert_eq!(seen, ["LANDSCAPE_LEFT", "PORTRAIT_UPSIDE_DOWN", "LANDSCAPE_RIGHT", "PORTRAIT"]);
        assert_eq!(next_rotation("FACE_UP"), "PORTRAIT", "a way it lies is not a way it stands");
    }

    /// A session as `open` keeps one, for the tests of slots.
    fn session(kind: Kind, id: &str, window: u64) -> Session {
        Session {
            kind,
            id: id.into(),
            name: id.into(),
            device_type: None,
            port: 3000,
            window,
            reversed: false,
            size: None,
            scale: None,
            density: None,
            page: None,
            page_reversed: false,
        }
    }

    /// Devices whose tools are not there: shutting one down is asked and fails at once, as with a tool that is gone.
    fn without_tools() -> Devices {
        let missing = PathBuf::from("/nonexistent/ae-test/tool");
        Devices::new(Tools { xcrun: Some(missing.clone()), adb: Some(missing), ..Tools::default() })
    }

    #[tokio::test]
    async fn a_task_shows_several_devices_at_once_and_lets_each_go_by_itself() {
        let devices = without_tools();
        {
            let mut sessions = devices.sessions.lock().unwrap();
            sessions.insert(slot_key("t1", "ios:AAAA"), session(Kind::Ios, "AAAA", 1));
            sessions.insert(slot_key("t1", "ios:BBBB"), session(Kind::Ios, "BBBB", 1));
            sessions.insert(slot_key("t1", "android:avd:Pixel_9"), session(Kind::Android, "emulator-5554", 1));
        }
        devices.started.lock().unwrap().extend(["AAAA".to_string(), "BBBB".to_string()]);
        // Each slot is its own: its session is found by it, and another slot's is not taken for it.
        assert_eq!(devices.session("t1", "ios:BBBB").unwrap().id, "BBBB");
        assert!(devices.session("t1", "ios:CCCC").is_err());
        assert!(devices.session("t2", "ios:AAAA").is_err(), "and a task sees only its own");

        // Taking one off the screen lets that one go and shuts it down, as the core started it; the others stay.
        devices.close_slot("t1", "ios:AAAA").await;
        assert!(devices.session("t1", "ios:AAAA").is_err());
        assert!(devices.session("t1", "ios:BBBB").is_ok());
        assert!(!devices.started.lock().unwrap().contains("AAAA"));
        assert!(devices.started.lock().unwrap().contains("BBBB"));

        // Leaving the Preview lets every device of the task go.
        devices.close("t1").await;
        assert!(devices.sessions.lock().unwrap().is_empty());
        assert!(devices.started.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_device_two_slots_show_stays_on_until_both_let_it_go() {
        let devices = without_tools();
        {
            let mut sessions = devices.sessions.lock().unwrap();
            sessions.insert(slot_key("t1", "ios:AAAA"), session(Kind::Ios, "AAAA", 1));
            sessions.insert(slot_key("t2", "ios:AAAA"), session(Kind::Ios, "AAAA", 2));
            sessions.insert(slot_key("t2", "ios:RRRR"), session(Kind::Ios, "RRRR", 2));
        }
        devices.started.lock().unwrap().insert("AAAA".into());
        devices.close_slot("t1", "ios:AAAA").await;
        assert!(devices.started.lock().unwrap().contains("AAAA"), "another task still shows it");
        // The window of the other task goes away: what it showed is let go, and the device the core started goes off.
        devices.close_window(2).await;
        assert!(devices.sessions.lock().unwrap().is_empty());
        assert!(devices.started.lock().unwrap().is_empty());
        // One that was running already was never the core's: nothing marks it as started.
        assert!(!devices.started.lock().unwrap().contains("RRRR"));
    }

    #[tokio::test]
    async fn what_is_known_of_a_device_is_kept_only_while_its_slot_shows_it() {
        let devices = without_tools();
        devices.sessions.lock().unwrap().insert(slot_key("t1", "s"), session(Kind::Android, "emulator-5554", 1));
        devices.keep("t1", "s", "emulator-5554", |kept| kept.size = Some((1080, 2400)));
        assert_eq!(devices.session("t1", "s").unwrap().size, Some((1080, 2400)));
        // The slot shows another device by now: what was learnt of the first is not put on it.
        devices.keep("t1", "s", "emulator-5556", |kept| kept.size = Some((1, 1)));
        assert_eq!(devices.session("t1", "s").unwrap().size, Some((1080, 2400)));
    }

    #[tokio::test]
    async fn the_relay_of_a_slots_page_stays_while_the_slot_shows_the_app_and_goes_with_it() {
        let devices = without_tools();
        let at = ("t1", "ios:AAAA");
        let target = Target::parse("localhost:3000").unwrap();
        let page = devices.page_relay(at, None, &target).unwrap();
        let port = page.port();
        let mut shown = session(Kind::Ios, "AAAA", 1);
        shown.page = Some(page.clone());
        devices.sessions.lock().unwrap().insert(slot_key("t1", "ios:AAAA"), shown);
        // No page has connected: a message of the Mirror reaches nobody, and that is said. A slot with no device is no slot.
        assert!(!devices.to_page(at, &json!({ "type": "hello" })).unwrap());
        assert!(devices.to_page(("t1", "ios:BBBB"), &json!({ "type": "hello" })).is_err());
        // Shown again, for another address of the app: the same relay, on the same port.
        let again = devices.page_relay(at, Some(page.clone()), &Target::parse("localhost:4000").unwrap()).unwrap();
        assert_eq!(again.port(), port);
        // Let go, nothing listens there any more; the slot's next relay asks for the same port, so the
        // page keeps what it stored under its address.
        devices.close_slot("t1", "ios:AAAA").await;
        assert!(std::net::TcpStream::connect(("127.0.0.1", port)).is_err());
        let next = devices.page_relay(at, None, &target).unwrap();
        assert_eq!(next.port(), port);
        next.stop().await;
    }

    #[test]
    fn a_port_that_is_passed_on_already_is_seen() {
        let listed = "UsbFfs tcp:3000 tcp:3000\nUsbFfs tcp:8081 tcp:8081\n";
        assert!(passes_on(listed, 3000));
        assert!(passes_on(listed, 8081));
        assert!(!passes_on(listed, 300), "a port is compared whole");
        assert!(!passes_on("", 3000));
    }

    #[test]
    fn an_address_stays_one_word_in_the_shell_of_the_device() {
        assert_eq!(device_word("http://localhost:3000/a?b=1&c=2;d"), "'http://localhost:3000/a?b=1&c=2;d'");
        assert_eq!(device_word("http://localhost:3000/it's"), r"'http://localhost:3000/it'\''s'");
        assert_eq!(device_word("$(reboot)`x`"), "'$(reboot)`x`'");
    }

    #[test]
    fn the_names_of_emulators_are_read_without_the_programs_own_news() {
        let printed = "INFO    | Storing crashdata in: /tmp/android/emu-crash.db, detection is enabled\n\
            Pixel_9_API_35\r\nMedium.Tablet-API_34\n\nWARNING | something else\n";
        assert_eq!(parse_avds(printed), vec!["Pixel_9_API_35", "Medium.Tablet-API_34"]);
        assert!(parse_avds("").is_empty());
        assert!(is_avd_name("Pixel_9") && !is_avd_name("") && !is_avd_name("a b") && !is_avd_name("x;reboot"));
    }

    #[test]
    fn a_part_of_the_screen_is_a_pixel_of_its_picture() {
        assert_eq!(place((1080, 2400), 0.0, 0.0), (0, 0));
        assert_eq!(place((1080, 2400), 0.5, 0.25), (540, 600));
        assert_eq!(place((1080, 2400), 1.0, 1.0), (1079, 2399), "the far edge is the last pixel");
        assert_eq!(place((1080, 2400), -3.0, 9.0), (0, 2399), "a place beyond the screen is its edge");
        assert_eq!(place((0, 0), 0.5, 0.5), (0, 0));
    }

    #[test]
    fn a_touch_is_read_whole_or_not_at_all() {
        let read = |params: Value| Touch::read(&params);
        assert_eq!(read(json!({ "what": "tap", "x": 0.5, "y": 1 })).unwrap(), Touch::Tap { x: 0.5, y: 1.0 });
        assert_eq!(
            read(json!({ "what": "swipe", "x": 0.1, "y": 0.2, "x2": 0.3, "y2": 0.4 })).unwrap(),
            Touch::Swipe { x: 0.1, y: 0.2, x2: 0.3, y2: 0.4 }
        );
        assert_eq!(read(json!({ "what": "text", "text": "hi" })).unwrap(), Touch::Text("hi".into()));
        assert_eq!(read(json!({ "what": "key", "key": "recent" })).unwrap(), Touch::Key(Key::Recent));
        assert!(read(json!({ "what": "tap", "x": "0.5", "y": 1 })).is_err(), "a place is a number");
        assert!(read(json!({ "what": "swipe", "x": 0.1, "y": 0.2 })).is_err());
        assert!(read(json!({ "what": "text" })).is_err());
        assert!(read(json!({ "what": "key", "key": "volume" })).is_err());
        assert!(read(json!({})).is_err());
    }

    #[test]
    fn typed_text_for_an_emulator_keeps_its_spaces_and_stays_one_word() {
        assert_eq!(android_text("shop at 5").unwrap(), "'shop%sat%s5'");
        assert_eq!(android_text("a'b; $(x)").unwrap(), r"'a'\''b;%s$(x)'");
        assert!(android_text("привет").is_err());
        assert!(android_text("line\nbreak").is_err(), "Enter is a key of its own");
    }

    #[test]
    fn the_reason_adb_gives_for_not_installing_is_quoted_without_the_path_before_it() {
        let ran = |code: i32, stdout: &str, stderr: &str| Ran {
            code: Some(code),
            timed_out: false,
            stdout: stdout.as_bytes().to_vec(),
            stderr: stderr.as_bytes().to_vec(),
        };
        let long = format!("/a/{}/app-debug.apk", "very-long-folder/".repeat(30));
        let failed = ran(
            1,
            "Performing Streamed Install\n",
            &format!("adb: failed to install {long}: Failure [INSTALL_FAILED_OLDER_SDK: Requires newer sdk version]\n"),
        );
        assert_eq!(
            install_refusal(&failed).as_deref(),
            Some("Failure [INSTALL_FAILED_OLDER_SDK: Requires newer sdk version]")
        );
        // An older adb: the same words on the other stream, and a code that says all is well.
        assert_eq!(
            install_refusal(&ran(0, "Failure [INSTALL_FAILED_ALREADY_EXISTS]\n", "")).as_deref(),
            Some("Failure [INSTALL_FAILED_ALREADY_EXISTS]")
        );
        assert_eq!(install_refusal(&ran(0, "Performing Streamed Install\nSuccess\n", "")), None);
        assert_eq!(install_refusal(&ran(1, "", "adb: device offline\n")), None, "that is told as any failure is");
    }

    #[tokio::test]
    async fn nothing_real_is_looked_for_next_to_a_tool_that_was_named() {
        let named = PathBuf::from("/nonexistent/ae-test/tool");
        let devices = Devices::new(Tools { xcrun: Some(named.clone()), adb: Some(named.clone()), ..Tools::default() });
        assert_eq!(devices.emulator(), None);
        assert_eq!(devices.idb(), None);
        assert_eq!(devices.touch(Kind::Ios), (false, Some(NEEDS_IDB)));
        assert_eq!(devices.touch(Kind::Android), (true, None));
        // One that was named and is not there is not there.
        let devices = Devices::new(Tools { emulator: Some(named.clone()), idb: Some(named), ..Tools::default() });
        assert_eq!((devices.emulator(), devices.idb()), (None, None));
    }

    #[tokio::test]
    async fn a_tool_that_was_named_is_the_only_one_used() {
        let missing = PathBuf::from("/nonexistent/ae-test/tool");
        let devices = Devices::new(Tools { xcrun: Some(missing.clone()), adb: Some(missing), ..Tools::default() });
        assert_eq!(devices.xcrun().await.unwrap_err().to_string(), NEEDS_XCODE);
        assert_eq!(devices.adb().unwrap_err().to_string(), NEEDS_ADB);
    }

    #[cfg(not(target_os = "macos"))]
    #[tokio::test]
    async fn the_simulator_is_not_looked_for_where_it_cannot_be() {
        let devices = Devices::new(Tools::default());
        assert_eq!(devices.xcrun().await.unwrap_err().to_string(), ONLY_ON_A_MAC);
    }
}
