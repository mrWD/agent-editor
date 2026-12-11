//! The one window of the app.

use crate::{Shell, links, zoom};
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{AppHandle, Manager, Theme, WebviewUrl, WebviewWindowBuilder, WindowEvent};

/// The name Tauri knows the window by.
pub const MAIN: &str = "main";

/// Opens the window on the interface the core serves.
pub fn open(app: &AppHandle) -> tauri::Result<()> {
    let shell = app.state::<Shell>();
    let own = shell.address.clone();
    let (for_links, for_new_windows) = (app.clone(), app.clone());
    let previews = shell.core.lock().unwrap().as_ref().map(|core| core.state().previews.clone());

    let opened = WebviewWindowBuilder::new(app, MAIN, WebviewUrl::External(shell.address.clone()))
        .title("Agent Editor")
        // A first-time size; after that the window opens the way it was left.
        .inner_size(1280.0, 820.0)
        .min_inner_size(880.0, 560.0)
        .center()
        // The interface is dark. Without these the window would flash white before the page is drawn.
        .theme(Some(Theme::Dark))
        .background_color(Color(0x0f, 0x11, 0x15, 0xff))
        // How the interface knows it runs inside the app, and its key to the things only the app can do.
        .initialization_script(format!("window.__AE_SHELL__ = Object.freeze({{ key: \"{}\" }});", shell.key))
        // Files dragged in from outside go to the page, which takes them into a message. The app's own
        // handler would keep them for itself, and nothing here listens to what it would say.
        .disable_drag_drop_handler()
        // The window shows the interface and nothing else. A link that leaves it goes to the browser.
        .on_navigation(move |url| {
            if links::is_own(url, &own) || url.scheme() == "about" {
                return true;
            }
            // The Preview shows the running app in frames, and on some systems a frame asks here too.
            if previews.as_ref().is_some_and(|previews| links::is_preview(url, |port| previews.serves(port))) {
                return true;
            }
            links::open_outside(&for_links, url);
            false
        })
        // Links marked to open in a new window, as every link out of the interface is.
        .on_new_window(move |url, _features| {
            links::open_outside(&for_new_windows, &url);
            NewWindowResponse::Deny
        })
        .on_page_load(|_window, page| {
            if page.event() == PageLoadEvent::Finished {
                tracing::info!("The window shows {}", page.url());
            }
        })
        .build()?;
    // The page goes with the window: what was typed in it and not saved is handed to the core first.
    let for_close = app.clone();
    opened.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            crate::flush_then(&for_close, |app| {
                if let Some(window) = app.get_webview_window(MAIN) {
                    let _ = window.destroy();
                }
            });
        }
    });
    // The interface comes back as large as it was left. A window opened again while the app runs gets it too.
    let zoom = *shell.zoom.lock().unwrap();
    if zoom != zoom::ACTUAL
        && let Err(error) = opened.set_zoom(zoom)
    {
        tracing::warn!("Could not draw the interface at {zoom}: {error}");
    }
    Ok(())
}

/// Draws the interface one step larger or smaller, or at the size it was designed for, and notes it for next time.
pub fn zoom(app: &AppHandle, to: Option<zoom::Step>) {
    let Some(shell) = app.try_state::<Shell>() else { return };
    let mut current = shell.zoom.lock().unwrap();
    let next = to.map_or(zoom::ACTUAL, |step| zoom::step(*current, step));
    if next == *current {
        return;
    }
    if let Some(window) = app.get_webview_window(MAIN)
        && let Err(error) = window.set_zoom(next)
    {
        tracing::warn!("Could not draw the interface at {next}: {error}");
        return;
    }
    *current = next;
    zoom::remember(&shell.data_dir, next);
}

/// Brings the window to the front, opening it again when it was closed while the app kept running.
pub fn show(app: &AppHandle) {
    match app.get_webview_window(MAIN) {
        Some(window) => {
            let _ = window.unminimize();
            let _ = window.show();
            let _ = window.set_focus();
        }
        // No `Shell` means the core never started; there is nothing to show then.
        None if app.try_state::<Shell>().is_some() => {
            if let Err(error) = open(app) {
                tracing::error!("Could not open the window: {error}");
            }
        }
        None => {}
    }
}
