use tauri::plugin::{Builder, PluginHandle};
use tauri::{Manager, State, Url, WebviewWindow, WebviewWindowBuilder, Wry};

use crate::server_url::{is_launcher, local_gateway_address, parse_server_url};

fn ensure_launcher(window: &WebviewWindow) -> Result<(), String> {
    if window.url().is_ok_and(|url| is_launcher(&url)) {
        Ok(())
    } else {
        Err("Open the MusicDeck connection screen to manage your server.".into())
    }
}

#[tauri::command]
async fn connect_musicdeck_server(
    window: WebviewWindow,
    android: State<'_, PluginHandle<Wry>>,
    server_url: String,
    local_network: bool,
    open: bool,
    resume_saved: Option<bool>,
    request_id: Option<String>,
) -> Result<String, String> {
    ensure_launcher(&window)?;
    let server = parse_server_url(&server_url, cfg!(debug_assertions))?;
    android
        .run_mobile_plugin_async::<()>(
            "checkServer",
            serde_json::json!({
                "url": server.as_str(),
                "open": open,
                "resumeSaved": resume_saved.unwrap_or(false),
                "requestId": request_id,
                "requireLocalNetwork": local_network || local_gateway_address(&server),
            }),
        )
        .await
        .map_err(|err| err.to_string())?;
    Ok(server.into())
}

#[tauri::command]
async fn cancel_musicdeck_server_connection(
    window: WebviewWindow,
    android: State<'_, PluginHandle<Wry>>,
    request_id: String,
) -> Result<(), String> {
    ensure_launcher(&window)?;
    android
        .run_mobile_plugin_async(
            "cancelServerConnection",
            serde_json::json!({ "requestId": request_id }),
        )
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
async fn open_musicdeck_android_releases(
    window: WebviewWindow,
    android: State<'_, PluginHandle<Wry>>,
) -> Result<(), String> {
    ensure_launcher(&window)?;
    android
        .run_mobile_plugin_async("openReleases", ())
        .await
        .map_err(|err| err.to_string())
}

pub fn configure(builder: tauri::Builder<Wry>) -> tauri::Builder<Wry> {
    builder
        .plugin(
            Builder::<Wry, ()>::new("android-network")
                .setup(|app, api| {
                    app.manage(
                        api.register_android_plugin("app.musicdeck.android", "LocalNetworkPlugin")?,
                    );
                    Ok(())
                })
                .build(),
        )
        .setup(|app| {
            WebviewWindowBuilder::from_config(app, &app.config().app.windows[0])?
                .on_navigation(|url: &Url| is_launcher(url))
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            connect_musicdeck_server,
            cancel_musicdeck_server_connection,
            open_musicdeck_android_releases
        ])
}
