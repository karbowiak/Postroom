use serde_json::Value;
use tauri::{AppHandle, Manager, Url, WebviewWindow};
use tauri_plugin_notification::NotificationExt;

#[cfg(target_os = "macos")]
async fn macos_permission(request: bool) -> Result<&'static str, String> {
    use mac_usernotifications::{get_notification_settings, request_auth, AuthorizationStatus};
    if request {
        return request_auth()
            .await
            .map(|granted| if granted { "granted" } else { "denied" })
            .map_err(|error| error.to_string());
    }
    get_notification_settings()
        .await
        .map(|settings| match settings.authorization_status {
            AuthorizationStatus::Authorized
            | AuthorizationStatus::Provisional
            | AuthorizationStatus::Ephemeral => "granted",
            AuthorizationStatus::Denied => "denied",
            _ => "default",
        })
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn desktop_permission(
    window: WebviewWindow,
    request: bool,
) -> Result<&'static str, String> {
    super::server::workspace_origin(&window)?;
    #[cfg(target_os = "macos")]
    if mac_usernotifications::check_bundle().is_ok() {
        return macos_permission(request).await;
    }
    let plugin = window.app_handle().notification();
    let result = if request {
        plugin.request_permission()
    } else {
        plugin.permission_state()
    };
    result
        .map(|state| {
            if matches!(state, tauri::plugin::PermissionState::Granted) {
                "granted"
            } else {
                "denied"
            }
        })
        .map_err(|error| error.to_string())
}

fn destination(origin: &str, path: &str) -> Option<Url> {
    let base = Url::parse(origin).ok()?;
    let target = base.join(path).ok()?;
    if target.origin() != base.origin()
        || target.fragment().is_some()
        || !path.starts_with('/')
        || path.starts_with("//")
    {
        return None;
    }
    let route = target.path();
    let valid_mail = route == "/mail/inbox"
        || route
            .strip_prefix("/mail/")
            .is_some_and(|id| !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_digit()));
    let valid_calendar = route == "/calendar" || route.starts_with("/calendar/");
    (valid_mail || valid_calendar).then_some(target)
}

/// Opens the message or event a clicked notification links to, in the window that showed it.
fn open_path(app: &AppHandle, label: &str, path: &str) {
    let Some(window) = super::server::workspace_window(app) else {
        return;
    };
    if window.label() != label {
        return;
    }
    let Ok(origin) = super::server::workspace_origin(&window) else {
        return;
    };
    if let Some(target) = destination(&origin.ascii_serialization(), path) {
        let _ = window.navigate(target);
        let _ = super::show(&window);
    }
}

pub fn install(app: &AppHandle) -> tauri_plugin_notification::Result<()> {
    let handle = app.clone();
    app.notification().on_action(move |action| {
        if action.action_id() != "tap" {
            return;
        }
        let Some(notice) = action.notification() else {
            return;
        };
        let (Some(path), Some(label)) = (
            notice.extra().get("path").and_then(Value::as_str),
            notice.extra().get("window").and_then(Value::as_str),
        ) else {
            return;
        };
        open_path(&handle, label, path);
    })
}

/// On macOS a bundled app posts through UNUserNotificationCenter, whose delegate presents the
/// banner even while Postroom is the frontmost app; the notification plugin's older API leaves
/// such banners unseen. Returns false when the process has no bundle, as in `tauri dev`.
#[cfg(target_os = "macos")]
async fn show_macos(
    window: &WebviewWindow,
    title: String,
    body: String,
    path: Option<String>,
) -> Result<bool, String> {
    if mac_usernotifications::check_bundle().is_err() {
        return Ok(false);
    }
    let handle = tauri::async_runtime::spawn_blocking(move || {
        mac_usernotifications::Notification::new()
            .title(title)
            .message(body)
            .send_blocking()
    })
    .await
    .map_err(|error| error.to_string())?
    .map_err(|error| error.to_string())?;
    if let Some(path) = path {
        let app = window.app_handle().clone();
        let label = window.label().to_string();
        tauri::async_runtime::spawn(async move {
            if let Ok(response) = handle.response().await {
                if response.is_default_action() {
                    open_path(&app, &label, &path);
                }
            }
        });
    }
    Ok(true)
}

#[tauri::command]
pub async fn show_notification(
    window: WebviewWindow,
    title: String,
    body: String,
    path: Option<String>,
) -> Result<(), String> {
    let origin = super::server::workspace_origin(&window)?;
    if title.chars().count() > 160 || body.chars().count() > 512 {
        return Err("This notification is too long.".into());
    }
    if let Some(path) = &path {
        if destination(&origin.ascii_serialization(), path).is_none() {
            return Err("Invalid notification link.".into());
        }
    }
    #[cfg(target_os = "macos")]
    if show_macos(&window, title.clone(), body.clone(), path.clone()).await? {
        return Ok(());
    }
    let mut notification = window
        .app_handle()
        .notification()
        .builder()
        .title(title)
        .body(body);
    if let Some(path) = path {
        notification = notification
            .extra("path", path)
            .extra("window", window.label());
    }
    notification.show().map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_workspace_routes_on_the_configured_origin() {
        let origin = "https://mail.example.org:8443";
        assert_eq!(
            destination(origin, "/mail/12").unwrap().as_str(),
            format!("{origin}/mail/12")
        );
        assert!(destination(origin, "/calendar?event=2").is_some());
        for path in [
            "https://mail.example.org:8443/mail/12",
            "//elsewhere.test/mail/12",
            "/mail/../settings",
            "/api/mail/12",
            "/mail/1%2F2",
        ] {
            assert!(destination(origin, path).is_none(), "{path}");
        }
    }
}
