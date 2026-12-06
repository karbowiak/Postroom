use semver::Version;
use serde::Serialize;
use std::{sync::Mutex, time::Duration};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder,
};
use tauri_plugin_updater::{Update, UpdaterExt};

const WINDOW: &str = "update";
const RELEASES_PAGE: &str = "https://github.com/karbowiak/Postroom/releases";
const CHECK_INTERVAL: Duration = Duration::from_secs(3 * 60 * 60);

#[derive(Default)]
pub struct Pending(Mutex<Option<Update>>);

#[derive(Serialize)]
pub struct Release {
    version: String,
    notes: String,
}

fn is_new_stable(current: &Version, candidate: &Version) -> bool {
    candidate.pre.is_empty() && candidate.cmp_precedence(current).is_gt()
}

fn show_update(app: &AppHandle, update: Update) -> tauri::Result<()> {
    if app.get_webview_window(WINDOW).is_some() {
        return Ok(());
    }
    app.state::<Pending>()
        .0
        .lock()
        .expect("lock pending desktop update")
        .replace(update);
    let handle = app.clone();
    let allow_bundled_page = super::bundled_navigation(app, "update.html");
    WebviewWindowBuilder::new(app, WINDOW, WebviewUrl::App("update.html".into()))
        .title("Postroom · Update")
        .inner_size(580.0, 490.0)
        .min_inner_size(390.0, 375.0)
        .center()
        .on_navigation(move |url| {
            if url.as_str() == RELEASES_PAGE {
                let _ = super::open_in_browser(&handle, &url);
            }
            allow_bundled_page(url)
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;
    Ok(())
}

async fn check(app: &AppHandle) -> tauri_plugin_updater::Result<()> {
    if app.get_webview_window(WINDOW).is_some() {
        return Ok(());
    }
    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(20))
        .version_comparator(|current, release| is_new_stable(&current, &release.version))
        .build()?;
    if let Some(update) = updater.check().await? {
        let handle = app.clone();
        app.run_on_main_thread(move || {
            if let Err(error) = show_update(&handle, update) {
                eprintln!("[updates] Could not open the confirmation window: {error}");
            }
        })?;
    }
    Ok(())
}

pub fn start(app: &AppHandle) {
    let configured = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|config| config["pubkey"].as_str());
    if cfg!(debug_assertions) || configured.is_none_or(|key| key.trim().is_empty()) {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut clock = tokio::time::interval(CHECK_INTERVAL);
        clock.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            clock.tick().await;
            if let Err(error) = check(&handle).await {
                eprintln!("[updates] Could not check for a new version: {error}");
            }
        }
    });
}

#[tauri::command]
pub fn pending_update(state: State<'_, Pending>) -> Option<Release> {
    let pending = state.0.lock().ok()?;
    let update = pending.as_ref()?;
    Some(Release {
        version: update.version.clone(),
        notes: update.body.as_deref().unwrap_or_default().into(),
    })
}

#[tauri::command]
pub async fn install_update(
    app: AppHandle,
    state: State<'_, Pending>,
    version: String,
) -> Result<(), String> {
    let mut update = {
        let mut pending = state
            .0
            .lock()
            .map_err(|_| "Could not read the pending update.")?;
        if pending
            .as_ref()
            .is_none_or(|update| update.version != version)
        {
            return Err("This update is no longer available.".into());
        }
        pending
            .take()
            .ok_or("This update is no longer available.")?
    };
    update.timeout = Some(Duration::from_secs(600));
    if let Err(error) = update.download_and_install(|_, _| {}, || {}).await {
        eprintln!("[updates] Could not install Postroom: {error}");
        state
            .0
            .lock()
            .map_err(|_| "Could not read the pending update.")?
            .replace(update);
        return Err("Could not verify or install the update. Try again, or install it from the release page.".into());
    }
    app.request_restart();
    Ok(())
}

#[tauri::command]
pub fn dismiss_update(window: WebviewWindow) -> Result<(), String> {
    window.destroy().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_only_newer_stable_versions() {
        let current = Version::parse("1.2.3").unwrap();
        assert!(is_new_stable(&current, &Version::parse("1.3.0").unwrap()));
        for candidate in ["1.2.3", "1.2.3+rebuild", "1.2.2", "1.3.0-alpha.1"] {
            assert!(
                !is_new_stable(&current, &Version::parse(candidate).unwrap()),
                "{candidate}"
            );
        }
    }
}
