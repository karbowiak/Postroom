use serde::Deserialize;
use std::{fs, net::IpAddr, path::PathBuf, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager, Url, WebviewWindow};

#[derive(Clone)]
struct ConfiguredWorkspace {
    label: String,
    origin: url::Origin,
}

#[derive(Default)]
pub struct Workspace(Mutex<Option<ConfiguredWorkspace>>);

fn active_workspace(app: &AppHandle) -> Option<ConfiguredWorkspace> {
    app.try_state::<Workspace>()?.0.lock().ok()?.clone()
}

pub fn workspace_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(&active_workspace(app)?.label)
}

fn local_host(url: &Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    if host == "localhost" {
        return true;
    }
    match host.trim_matches(['[', ']']).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        Ok(IpAddr::V6(ip)) => {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }
        Err(_) => false,
    }
}

fn server_address(address: &str, allow_http: bool) -> Result<Url, String> {
    let url = Url::parse(address.trim())
        .map_err(|_| "Enter a complete server address such as https://mail.example.com.")?;
    if !url.has_host()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Enter the server address without a path, query, or credentials.".into());
    }
    if url.scheme() != "https" && !(url.scheme() == "http" && allow_http && local_host(&url)) {
        return Err("Use HTTPS, or allow HTTP with a loopback or private IP address.".into());
    }
    Ok(url)
}

fn config_file(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(app.path().app_config_dir()?.join("server.txt"))
}

pub fn read_server(app: &AppHandle) -> Option<Url> {
    let address = fs::read_to_string(config_file(app).ok()?).ok()?;
    server_address(&address, true).ok()
}

pub fn workspace_origin(window: &WebviewWindow) -> Result<url::Origin, String> {
    let expected = active_workspace(window.app_handle()).ok_or("No server is configured.")?;
    let url = window
        .url()
        .map_err(|_| "Could not check the current page address.")?;
    if window.label() != expected.label || url.origin() != expected.origin {
        return Err("The current page cannot use the desktop bridge.".into());
    }
    Ok(expected.origin)
}

#[derive(Deserialize)]
struct Manifest {
    name: String,
    scope: String,
    start_url: String,
}

async fn verify_server(url: &Url) -> Result<(), String> {
    let unavailable = |_| "Could not connect. Check the address and the server’s TLS certificate.";
    let invalid = "This address did not return a Postroom manifest.";
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(8))
        .build()
        .map_err(unavailable)?;
    let mut response = client
        .get(url.join("manifest.webmanifest").map_err(|_| invalid)?)
        .header("Accept", "application/manifest+json, application/json")
        .send()
        .await
        .map_err(unavailable)?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(invalid.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(unavailable)? {
        if bytes.len() + chunk.len() > 32768 {
            return Err(invalid.into());
        }
        bytes.extend(chunk);
    }
    let manifest: Manifest = serde_json::from_slice(&bytes).map_err(|_| invalid)?;
    if manifest.name != "Postroom" || manifest.scope != "/" || manifest.start_url != "/mail/inbox" {
        return Err(invalid.into());
    }
    Ok(())
}

#[tauri::command]
pub fn saved_server(app: AppHandle) -> Option<String> {
    read_server(&app).map(|url| url.origin().ascii_serialization())
}

#[tauri::command]
pub async fn connect_server(
    app: AppHandle,
    address: String,
    allow_http: bool,
) -> Result<(), String> {
    let url = server_address(&address, allow_http)?;
    verify_server(&url).await?;
    let (result, mut receiver) = tauri::async_runtime::channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = result.try_send(open_workspace(&handle, url, true, true));
    })
    .map_err(|_| "Could not open the Postroom window.")?;
    receiver
        .recv()
        .await
        .ok_or("Could not open the Postroom window.")?
}

fn save_server(app: &AppHandle, url: &Url) -> Result<(), String> {
    let file = config_file(app).map_err(|_| "Could not locate desktop settings.")?;
    let directory = file.parent().ok_or("Could not locate desktop settings.")?;
    let temporary = file.with_extension("tmp");
    fs::create_dir_all(directory)
        .and_then(|_| fs::write(&temporary, url.as_str()))
        .and_then(|_| fs::rename(&temporary, file))
        .map_err(|_| "Could not save the server address.".into())
}

pub fn open_workspace(app: &AppHandle, url: Url, visible: bool, save: bool) -> Result<(), String> {
    let window = super::build_workspace(app, url.clone()).map_err(|error| error.to_string())?;
    if save {
        if let Err(error) = save_server(app, &url) {
            let _ = window.destroy();
            return Err(error);
        }
    }
    let previous = app
        .state::<Workspace>()
        .0
        .lock()
        .map_err(|_| "Could not set the active server.")?
        .replace(ConfiguredWorkspace {
            label: window.label().to_string(),
            origin: url.origin(),
        });
    if visible {
        super::show(&window).map_err(|error| error.to_string())?;
    }
    super::update_badge(&window, 0);
    if let Some(previous) = previous.and_then(|previous| app.get_webview_window(&previous.label)) {
        let _ = previous.destroy();
    }
    if let Some(setup) = app.get_webview_window(super::SETUP) {
        let _ = setup.destroy();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limits_cleartext_to_explicit_local_addresses() {
        for address in [
            "http://localhost:3010",
            "http://[::1]:3010",
            "http://192.168.10.2",
            "http://[fd00::4]",
        ] {
            assert!(server_address(address, true).is_ok(), "{address}");
            assert!(server_address(address, false).is_err(), "{address}");
        }
        for address in [
            "http://example.org",
            "https://example.org/mail",
            "https://a:b@example.org",
            "file:///tmp",
        ] {
            assert!(server_address(address, true).is_err(), "{address}");
        }
        assert!(server_address("https://mail.example.org:8443", false).is_ok());
    }
}
