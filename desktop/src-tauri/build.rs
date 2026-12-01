fn main() {
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "saved_server",
            "connect_state",
            "connect_server",
            "forget_server",
            "discover_servers",
            "follow_server",
            "restart_app",
            "desktop_heartbeat",
            "overlay_action",
            "desktop_hello",
            "desktop_set_mode",
            "desktop_set_zoom",
            "desktop_reload",
            "desktop_shortcut",
            "desktop_open_link",
            "desktop_display_policy",
            "desktop_match_layout",
            "desktop_exit_app",
            "desktop_leave_fullscreen",
            "desktop_activity",
            "desktop_notifications",
        ]),
    ))
    .expect("Tauri build failed");
}
