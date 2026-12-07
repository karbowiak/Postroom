#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod alerts;
mod server;
mod update;

use serde_json::json;
use std::{
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;

const SETUP: &str = "setup";
#[cfg(target_os = "macos")]
const TITLE_BAR: &str = "macos";
#[cfg(target_os = "windows")]
const TITLE_BAR: &str = "windows";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
const TITLE_BAR: &str = "linux";
const TRAY: &str = "postroom";
static WORKSPACES: AtomicUsize = AtomicUsize::new(0);

/// The tray's "Start at login" item, kept so a change from Settings updates its check mark.
struct AutostartItem(CheckMenuItem<tauri::Wry>);

/// On macOS a Postroom with no visible window lives in the menu bar only, without a Dock icon.
#[cfg(target_os = "macos")]
fn set_dock_icon(app: &AppHandle, visible: bool) {
    let policy = if visible {
        tauri::ActivationPolicy::Regular
    } else {
        tauri::ActivationPolicy::Accessory
    };
    let _ = app.set_activation_policy(policy);
}
#[cfg(not(target_os = "macos"))]
fn set_dock_icon(_app: &AppHandle, _visible: bool) {}

fn show(window: &WebviewWindow) -> tauri::Result<()> {
    set_dock_icon(window.app_handle(), true);
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

fn show_current(app: &AppHandle) {
    if let Some(window) = app
        .get_webview_window(SETUP)
        .or_else(|| server::workspace_window(app))
    {
        let _ = show(&window);
    }
}

fn open_setup(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window(SETUP) {
        return show(&window);
    }
    WebviewWindowBuilder::new(app, SETUP, WebviewUrl::App("index.html".into()))
        .title("Postroom · Server")
        .inner_size(520.0, 455.0)
        .min_inner_size(370.0, 375.0)
        .center()
        .on_navigation(bundled_navigation(app, "index.html"))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;
    Ok(())
}

fn bundled_navigation(app: &AppHandle, filename: &str) -> impl Fn(&Url) -> bool + Send + 'static {
    let path = format!("/{filename}");
    let dev_origin = app.config().build.dev_url.as_ref().and_then(|url| {
        (url.scheme() == "http"
            && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")))
        .then(|| url.origin())
    });
    move |url| {
        let bundled = matches!(
            (url.scheme(), url.host_str()),
            ("tauri", Some("localhost")) | ("http", Some("tauri.localhost"))
        );
        (bundled
            || dev_origin
                .as_ref()
                .is_some_and(|origin| *origin == url.origin()))
            && (url.path() == path || (url.path() == "/" && path == "/index.html"))
    }
}

fn open_in_browser(app: &AppHandle, url: &Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https" | "mailto" | "tel")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("This link type cannot be opened in the browser.".into());
    }
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|error| error.to_string())
}

fn build_workspace(app: &AppHandle, url: Url) -> tauri::Result<WebviewWindow> {
    let origin = url.origin();
    let label = format!("workspace-{}", WORKSPACES.fetch_add(1, Ordering::Relaxed));
    app.add_capability(
        json!({
            "identifier": label,
            "local": false,
            "remote": { "urls": [format!("{}/*", origin.ascii_serialization())] },
            "windows": [label],
            "permissions": workspace_permissions()
        })
        .to_string(),
    )?;
    let handle = app.clone();
    let builder = WebviewWindowBuilder::new(app, label, WebviewUrl::External(url))
        .title("Postroom")
        .inner_size(1200.0, 800.0)
        .min_inner_size(420.0, 420.0)
        .visible(false)
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .initialization_script(
            include_str!("workspace.js").replace("__POSTROOM_TITLE_BAR__", TITLE_BAR),
        );
    // The workspace header becomes the title bar: macOS keeps its traffic lights inset into it,
    // and Windows and Linux draw their window buttons in the page. The y offset centres the
    // traffic lights in the 56 px bar.
    #[cfg(target_os = "macos")]
    let builder = builder
        .title_bar_style(tauri::TitleBarStyle::Overlay)
        .hidden_title(true)
        .traffic_light_position(tauri::LogicalPosition::new(18.0, 30.0));
    #[cfg(not(target_os = "macos"))]
    let builder = builder.decorations(false);
    // WebKit writes cookies to disk only for a bundled app with a bundle identifier. The unbundled
    // binary of `tauri dev` would keep the session cookie in memory and sign out at each restart,
    // so it uses a named profile, which WebKit stores on disk.
    #[cfg(all(target_os = "macos", debug_assertions))]
    let builder = builder.profile_identifier(*b"postroom-dev-ses");
    builder
        .on_navigation(move |url| url.origin() == origin)
        .on_new_window(move |url, _| {
            let _ = open_in_browser(&handle, &url);
            NewWindowResponse::Deny
        })
        .build()
}

fn workspace_permissions() -> Vec<&'static str> {
    let mut permissions = vec![
        "allow-desktop-permission",
        "allow-show-notification",
        "allow-open-external",
        "allow-set-unread-count",
        "allow-start-at-login",
        "allow-set-start-at-login",
        "core:window:allow-start-dragging",
        "core:window:allow-internal-toggle-maximize",
        "core:window:allow-minimize",
        "core:window:allow-toggle-maximize",
        "core:window:allow-close",
        "core:window:allow-is-maximized",
    ];
    // macOS hides the traffic lights in full screen, and the header drops their space.
    if TITLE_BAR == "macos" {
        permissions.push("core:window:allow-is-fullscreen");
    }
    // Linux window managers leave resizing of an undecorated window to the page.
    if TITLE_BAR == "linux" {
        permissions.push("core:window:allow-start-resize-dragging");
    }
    permissions
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "open", "Open Postroom", true, None::<&str>)?;
    let server = MenuItem::with_id(app, "server", "Change server…", true, None::<&str>)?;
    let autostart = CheckMenuItem::with_id(
        app,
        "autostart",
        "Start at login",
        true,
        app.autolaunch().is_enabled().unwrap_or(false),
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(app, "quit", "Quit Postroom", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &server, &autostart, &quit])?;
    app.manage(AutostartItem(autostart.clone()));
    let builder = TrayIconBuilder::with_id(TRAY)
        .tooltip("Postroom")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "open" => show_current(app),
            "server" => {
                let _ = open_setup(app);
            }
            "autostart" => {
                let manager = app.autolaunch();
                let result = if autostart.is_checked().unwrap_or(false) {
                    manager.enable()
                } else {
                    manager.disable()
                };
                if result.is_err() {
                    let _ = autostart.set_checked(manager.is_enabled().unwrap_or(false));
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                show_current(tray.app_handle());
            }
        });
    let icon = app
        .default_window_icon()
        .ok_or(tauri::Error::AssetNotFound("Postroom tray icon".into()))?;
    builder.icon(icon.clone()).build(app)?;
    Ok(())
}

#[tauri::command]
fn open_external(window: WebviewWindow, url: Url) -> Result<(), String> {
    server::workspace_origin(&window)?;
    open_in_browser(window.app_handle(), &url)
}

/// Whether Postroom starts in the background when the user signs in.
#[tauri::command]
fn start_at_login(window: WebviewWindow) -> Result<bool, String> {
    server::workspace_origin(&window)?;
    window
        .app_handle()
        .autolaunch()
        .is_enabled()
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn set_start_at_login(window: WebviewWindow, enabled: bool) -> Result<bool, String> {
    server::workspace_origin(&window)?;
    let app = window.app_handle();
    let manager = app.autolaunch();
    let result = if enabled {
        manager.enable()
    } else {
        manager.disable()
    };
    result.map_err(|error| error.to_string())?;
    let enabled = manager.is_enabled().map_err(|error| error.to_string())?;
    if let Some(item) = app.try_state::<AutostartItem>() {
        let _ = item.0.set_checked(enabled);
    }
    Ok(enabled)
}

#[tauri::command]
fn set_unread_count(window: WebviewWindow, count: u32) -> Result<(), String> {
    server::workspace_origin(&window)?;
    update_badge(&window, count);
    Ok(())
}

fn update_badge(window: &WebviewWindow, count: u32) {
    if let Some(tray) = window.app_handle().tray_by_id(TRAY) {
        let text = if count == 0 {
            "Postroom".into()
        } else {
            format!("Postroom · {count} unread")
        };
        let _ = tray.set_tooltip(Some(text));
        #[cfg(target_os = "macos")]
        let _ = tray.set_title((count > 0).then(|| count.to_string()));
    }
    let _ = window.set_badge_count(if count == 0 {
        None
    } else {
        Some(i64::from(count))
    });
}

fn start_notification_clock(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        // A hidden webview can throttle JavaScript timers, especially on Windows and Linux.
        // Keep time in the shell and let the webview use its own authenticated session.
        let mut clock = tokio::time::interval(Duration::from_secs(12));
        clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            clock.tick().await;
            if let Some(window) = server::workspace_window(&app) {
                let _ = window
                    .eval("window.dispatchEvent(new Event('postroom:desktop-notification-tick'))");
            }
        }
    });
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_current(app)
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_updater::Builder::new().build())
        // Each workspace window reopens at the size and position it had when Postroom quit.
        // Visibility stays Postroom's own choice (a login start is hidden), and so do decorations.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    StateFlags::SIZE
                        | StateFlags::POSITION
                        | StateFlags::MAXIMIZED
                        | StateFlags::FULLSCREEN,
                )
                .with_denylist(&[SETUP])
                .build(),
        )
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--background"]),
        ))
        .invoke_handler(tauri::generate_handler![
            server::saved_server,
            server::connect_server,
            update::pending_update,
            update::install_update,
            update::dismiss_update,
            alerts::desktop_permission,
            alerts::show_notification,
            open_external,
            set_unread_count,
            start_at_login,
            set_start_at_login
        ])
        .setup(|app| {
            app.manage(server::Workspace::default());
            app.manage(update::Pending::default());
            start_notification_clock(app.handle().clone());
            update::start(app.handle());
            alerts::install(app.handle())?;
            tray(app.handle())?;
            if let Some(url) = server::read_server(app.handle()) {
                let background = std::env::args().any(|arg| arg == "--background");
                // A login start runs in the background: tray only, no window and no Dock icon.
                set_dock_icon(app.handle(), !background);
                server::open_workspace(app.handle(), url, !background, false)?;
            } else {
                open_setup(app.handle())?;
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label().starts_with("workspace-")
                    || (window.label() == SETUP
                        && server::workspace_window(window.app_handle()).is_none())
                {
                    api.prevent_close();
                    let _ = window.hide();
                    let app = window.app_handle();
                    if !app
                        .webview_windows()
                        .values()
                        .any(|other| other.is_visible().unwrap_or(false))
                    {
                        set_dock_icon(app, false);
                    }
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("start Postroom desktop")
        .run(|app, event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                show_current(app);
            }
            let _ = (app, event);
        });
}
