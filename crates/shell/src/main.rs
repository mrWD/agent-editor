//! The desktop app of Agent Editor.
//!
//! One process holds everything. The core is started here as a library, on a
//! free port of this computer, and a window shows the interface the core
//! serves. It is the very interface a browser gets from `ae-core`: the window
//! adds what only an app can give, such as a folder dialog, a menu and
//! notifications that come with the window closed.
//!
//! Quitting the app stops the core, and with it every agent and terminal.
//! Before the window closes or the app quits, the window hands the core what
//! was typed and not saved, so it is there again at the next start.

// A release build on Windows is a window app: without this a console window would open next to it.
#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

mod environment;
mod links;
mod menu;
mod settings;
mod window;
mod zoom;

use ae_core::{Desktop, Options, Port};
use anyhow::{Context, Result, bail};
use settings::Settings;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, RunEvent, Url};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
use tauri_plugin_notification::NotificationExt;
use tauri_plugin_window_state::StateFlags;

/// What the app keeps for as long as it runs.
pub struct Shell {
    /// The running core. Taken out when the app quits, to stop it.
    core: Mutex<Option<ae_core::Core>>,
    /// Where the core serves the interface.
    pub address: Url,
    /// Handed to the app's window and to nobody else; see `ae_core::Desktop`.
    pub key: String,
    /// Where the app keeps what it remembers between starts.
    pub data_dir: PathBuf,
    /// How large the interface is drawn; 1.0 is the size as designed. See `zoom`.
    pub zoom: Mutex<f64>,
}

/// How long quitting waits for the core to stop its agents and terminals.
/// They are stopped by force, so this is plenty; the limit only keeps a quit from hanging.
const STOP_WITHIN: Duration = Duration::from_secs(10);

/// How long closing the window or quitting waits for the window to hand over what was typed and
/// not saved. The page answers in a moment; the limit only keeps a page that hangs from holding up the close.
const FLUSH_WITHIN: Duration = Duration::from_millis(1500);
/// The same, for a quit that did not come through the app's own menu (the Dock, the system logging
/// out). The window may be gone by then; a window that is gone is not waited for.
const LAST_FLUSH_WITHIN: Duration = Duration::from_millis(500);

fn main() {
    ae_core::log_to_stdout();
    // Before anything else starts a thread: this changes the environment of the process.
    environment::adopt_shell_path();
    let settings = Settings::from_process();

    let app = tauri::Builder::default()
        // Registered first on purpose. A second launch ends inside this plugin, before
        // it could start a second core on the same data, and the first one shows its window.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| window::show(app)))
        .plugin(tauri_plugin_dialog::init())
        // "Paste" in a menu of the interface reads the clipboard through the app (see `clipboard_reader`).
        .plugin(tauri_plugin_clipboard_manager::init())
        // How the user is told that an agent asks or has finished while the window is behind or closed.
        .plugin(tauri_plugin_notification::init())
        // Links are sent out by the window itself (see `window::open`), not by a script in the page.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        // Size, place and "maximized" are remembered. "Hidden" is not: the window must always come back visible.
        .plugin(
            tauri_plugin_window_state::Builder::new().with_state_flags(StateFlags::all() - StateFlags::VISIBLE).build(),
        )
        .menu(menu::build)
        .on_menu_event(menu::on_event)
        .setup(move |app| {
            let app = app.handle().clone();
            if let Err(error) = start(&app, &settings) {
                tracing::error!("The app could not start: {error:#}");
                // There is no window to say it in, so it is said in a dialog. Then the app quits.
                app.dialog()
                    .message(format!("{error:#}"))
                    .title("Agent Editor could not start")
                    .kind(MessageDialogKind::Error)
                    .show({
                        let app = app.clone();
                        move |_| app.exit(1)
                    });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the app could not be set up");

    app.run(|app, event| {
        // On a Mac, closing the window does not quit the app: the agents go on working,
        // and a click on the Dock icon brings the window back. `code` is `None` only when
        // the last window was closed; a real quit always gets through.
        #[cfg(target_os = "macos")]
        match &event {
            RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
            RunEvent::Reopen { has_visible_windows: false, .. } => window::show(app),
            _ => {}
        }
        if matches!(event, RunEvent::Exit) {
            stop(app);
        }
    });
}

/// Starts the core and opens the window on it.
fn start(app: &AppHandle, settings: &Settings) -> Result<()> {
    let data_dir = match &settings.data_dir {
        Some(dir) => dir.clone(),
        None => ae_core::default_data_dir()?,
    };
    let ui_dir = match &settings.ui_dir {
        Some(dir) => dir.clone(),
        // The interface travels inside the app, among its resources.
        None => app.path().resource_dir().context("The app cannot find its own files")?.join("ui"),
    };
    if !ui_dir.join("index.html").is_file() {
        bail!("The interface is missing: there is no index.html in {}.", ui_dir.display());
    }

    let key = uuid::Uuid::new_v4().simple().to_string();
    let options = Options {
        port: Port::Free { prefer: settings::remembered_port(&data_dir) },
        ui_dir: Some(ui_dir),
        data_dir: Some(data_dir),
        desktop: Some(Desktop {
            key: key.clone(),
            pick_folder: folder_dialog(app),
            notify: notifier(app),
            read_clipboard: clipboard_reader(app),
        }),
        ..Options::default()
    };
    let core = tauri::async_runtime::block_on(ae_core::start(options))?;
    settings::remember_port(core.data_dir(), core.addr().port());
    let address = Url::parse(&core.url())?;
    let data_dir = core.data_dir().to_path_buf();
    let zoom = Mutex::new(zoom::remembered(&data_dir));

    // Kept before the window is opened: if opening fails, quitting still finds the core and stops it.
    app.manage(Shell { core: Mutex::new(Some(core)), address, key, data_dir, zoom });
    quit_on_signal(app);
    window::open(app)?;
    Ok(())
}

/// The system's "choose a folder" dialog, in the shape the core asks for it.
fn folder_dialog(app: &AppHandle) -> Arc<dyn Fn() -> Option<PathBuf> + Send + Sync> {
    let app = app.clone();
    Arc::new(move || {
        let mut dialog = app.dialog().file().set_title("Choose the folder of the project");
        // Tied to the window, so it cannot get lost behind it.
        if let Some(window) = app.get_webview_window(window::MAIN) {
            dialog = dialog.set_parent(&window);
        }
        dialog.blocking_pick_folder().and_then(|picked| picked.into_path().ok())
    })
}

/// The system's notifications, in the shape the core asks for them.
///
/// The core decides when something is worth telling: it knows from the page
/// whether the window is in front. A page that is loading or finding the core
/// again says nothing for a moment, so the window is asked here once more.
fn notifier(app: &AppHandle) -> Arc<dyn Fn(&ae_core::Notice) + Send + Sync> {
    let app = app.clone();
    Arc::new(move |notice| {
        let (app, title, body) = (app.clone(), notice.title.clone(), notice.body.clone());
        // Off the core's thread: asking the window anything waits for the main thread, and
        // the core calls this in the middle of its own work.
        tauri::async_runtime::spawn_blocking(move || {
            let focused = app.get_webview_window(window::MAIN).map(|window| window.is_focused().unwrap_or(false));
            if !worth_showing(focused) {
                return;
            }
            if let Err(error) = app.notification().builder().title(title).body(body).show() {
                tracing::warn!("Could not show a notification: {error}");
            }
        });
    })
}

/// The text on the system's clipboard, in the shape the core asks for it.
///
/// A script in the window may not read the clipboard by itself: the system's web view asks the
/// user with a "Paste" bubble each time, or refuses. The app may, so "Paste" in a menu of the
/// interface asks here. The page gets the text only while the user is looking at the window:
/// what is copied in another program is not handed to a window that is behind or closed.
fn clipboard_reader(app: &AppHandle) -> Arc<dyn Fn() -> Option<String> + Send + Sync> {
    let app = app.clone();
    Arc::new(move || {
        let focused = app.get_webview_window(window::MAIN).map(|window| window.is_focused().unwrap_or(false));
        if !may_read_clipboard(focused) {
            return None;
        }
        // No text there (a picture, a file, nothing at all) reads as an error; to the page it is "nothing to paste".
        app.clipboard().read_text().ok().filter(|text| !text.is_empty())
    })
}

/// The clipboard is read for the window only while the user is looking at it.
/// `window_focused` is `None` when the window is closed.
fn may_read_clipboard(window_focused: Option<bool>) -> bool {
    window_focused == Some(true)
}

/// A notification is shown unless the user is looking at the app's window right now.
/// `window_focused` is `None` when the window is closed, as it can be on a Mac while the app runs.
fn worth_showing(window_focused: Option<bool>) -> bool {
    window_focused != Some(true)
}

/// Ctrl+C in the terminal the app was started from, or a polite "terminate" from
/// the system, quits the app the usual way, so the core is stopped first.
fn quit_on_signal(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            let Ok(mut terminate) = signal(SignalKind::terminate()) else { return };
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
        }
        #[cfg(not(unix))]
        let _ = tokio::signal::ctrl_c().await;
        flush_then(&app, |app| app.exit(0));
    });
}

/// The core's manager, while the core runs.
fn manager(app: &AppHandle) -> Option<Arc<ae_core::tasks::Manager>> {
    let shell = app.try_state::<Shell>()?;
    let core = shell.core.lock().unwrap();
    core.as_ref().map(|core| core.state().manager.clone())
}

/// Asks the window for what was typed in it and not saved yet, then does `then`. The core keeps
/// that text until it is saved, so the window can close and the app quit without losing a keystroke.
pub fn flush_then(app: &AppHandle, then: impl FnOnce(&AppHandle) + Send + 'static) {
    let manager = manager(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(manager) = manager
            && !manager.flush_unsaved(FLUSH_WITHIN).await
        {
            tracing::warn!("The window did not hand over in time all it had typed and not saved");
        }
        then(&app);
    });
}

/// Stops the core: every agent and every terminal it started ends with it.
fn stop(app: &AppHandle) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let Some(core) = shell.core.lock().unwrap().take() else { return };
    let stopped = tauri::async_runtime::block_on(async {
        // A quit through the app's menu has asked the window already; one from elsewhere has not.
        core.state().manager.flush_unsaved(LAST_FLUSH_WITHIN).await;
        tokio::time::timeout(STOP_WITHIN, core.stop()).await
    });
    match stopped {
        Ok(Ok(())) => tracing::info!("The core stopped, with its agents and terminals"),
        Ok(Err(error)) => tracing::error!("The core did not stop cleanly: {error:#}"),
        Err(_) => tracing::error!("The core did not stop within {} seconds", STOP_WITHIN.as_secs()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_notification_is_for_a_user_who_is_not_looking_at_the_window() {
        assert!(worth_showing(None), "the window is closed and the app runs on: this is what notifications are for");
        assert!(worth_showing(Some(false)), "the window is behind another program");
        assert!(!worth_showing(Some(true)), "the user is looking at it");
    }

    #[test]
    fn the_clipboard_is_read_only_for_a_window_the_user_is_looking_at() {
        assert!(may_read_clipboard(Some(true)), "the user chose Paste in the window in front");
        assert!(!may_read_clipboard(Some(false)), "the window is behind another program");
        assert!(!may_read_clipboard(None), "the window is closed");
    }
}
