fn main() {
    let manifest = tauri_build::AppManifest::new().commands(&[
        "saved_server",
        "connect_server",
        "pending_update",
        "install_update",
        "dismiss_update",
        "desktop_permission",
        "show_notification",
        "open_external",
        "set_unread_count",
        "start_at_login",
        "set_start_at_login",
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("configure Tauri build");
}
