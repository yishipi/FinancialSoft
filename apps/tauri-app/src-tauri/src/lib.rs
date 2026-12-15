//! A股脉搏 Tauri v2 壳入口：
//! - 桌面端（Windows / macOS / Linux）：单实例独占账本、系统托盘控制、关闭缩回托盘、IPC 直调 `ShadowConsole::invoke_api`；
//! - 移动端（Android / iOS）：遵循「全终端单主账本」铁律，不持有本地写账本，前端通过 `RemoteHttpTransport` 接入桌面端或无头 `finsoft-server`。

use serde_json::{Value, json};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::path::PathBuf;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use std::sync::Arc;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tauri::{
    Manager, WindowEvent,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
};
#[cfg(not(any(target_os = "android", target_os = "ios")))]
use tokio::sync::Mutex;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct DesktopState {
    console: Arc<Mutex<Option<finsoft_server::ShadowConsole>>>,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[tauri::command]
async fn finsoft_request(
    state: tauri::State<'_, DesktopState>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let guard = state.console.lock().await;
    let Some(console) = guard.as_ref() else {
        return Err(
            json!({
                "status": 503,
                "code": "service_stopped",
                "error": "本地引擎已停止"
            })
            .to_string(),
        );
    };
    console
        .invoke_api(&method, &path, body.unwrap_or(Value::Null))
        .await
        .map_err(|(status, code, error)| {
            json!({
                "status": status,
                "code": code,
                "error": error
            })
            .to_string()
        })
}

#[cfg(any(target_os = "android", target_os = "ios"))]
#[tauri::command]
async fn finsoft_request(_method: String, _path: String, _body: Option<Value>) -> Result<Value, String> {
    Err(json!({
        "status": 400,
        "code": "mobile_remote_required",
        "error": "移动端不持有本地主账本，请在设置中配置远程 finsoft-server 地址并使用 RemoteHttpTransport 接入"
    })
    .to_string())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn resolve_desktop_data_dir() -> (PathBuf, bool) {
    let allow_prod = std::env::var("FINSOFT_ALLOW_PRODUCTION_LEDGER").ok().as_deref() == Some("1");
    if let Ok(explicit) = std::env::var("FINSOFT_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return (PathBuf::from(trimmed), allow_prod);
        }
    }
    let fallback = std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("data-shadow");
    (fallback, allow_prod)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default().invoke_handler(tauri::generate_handler![finsoft_request]);

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let builder = builder
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .setup(|app| {
            let (data_dir, allow_production_ledger) = resolve_desktop_data_dir();
            let auto_schedule = std::env::var("FINSOFT_AUTO_SCHEDULE").ok().as_deref() != Some("0");
            let opts = finsoft_server::ServerOptions {
                auto_schedule,
                allow_production_ledger,
                ..Default::default()
            };
            let console = tauri::async_runtime::block_on(
                finsoft_server::ShadowConsole::start_with_options(&data_dir, 0, opts),
            )
            .map_err(|err| err as Box<dyn std::error::Error>)?;
            let holder = Arc::new(Mutex::new(Some(console)));
            app.manage(DesktopState {
                console: holder.clone(),
            });

            let open_item = MenuItem::with_id(app, "open", "打开控制台", true, None::<&str>)?;
            let scan_item = MenuItem::with_id(app, "scan", "立即扫描一次", true, None::<&str>)?;
            let toggle_item =
                MenuItem::with_id(app, "toggle", "切换自动定时扫描", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出 A股脉搏", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &scan_item, &toggle_item, &quit_item])?;

            let holder_for_menu = holder.clone();
            let mut tray_builder = TrayIconBuilder::new()
                .menu(&menu)
                .tooltip("A股脉搏 — 实时监控与量化决策");
            if let Some(icon) = app.default_window_icon().cloned() {
                tray_builder = tray_builder.icon(icon);
            }
            tray_builder
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "scan" => {
                        let holder = holder_for_menu.clone();
                        tauri::async_runtime::spawn(async move {
                            let guard = holder.lock().await;
                            if let Some(c) = guard.as_ref() {
                                let _ = c.invoke_api("POST", "/api/scan/now", json!({})).await;
                            }
                        });
                    }
                    "toggle" => {
                        let holder = holder_for_menu.clone();
                        tauri::async_runtime::spawn(async move {
                            let guard = holder.lock().await;
                            if let Some(c) = guard.as_ref()
                                && let Ok(st) = c.invoke_api("GET", "/api/state?health=1", Value::Null).await
                            {
                                let current = st["scanner"]["enabled"].as_bool().unwrap_or(false);
                                let _ = c
                                    .invoke_api("POST", "/api/scan/toggle", json!({"enabled": !current}))
                                    .await;
                            }
                        });
                    }
                    "quit" => {
                        let holder = holder_for_menu.clone();
                        let handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            if let Some(console) = holder.lock().await.take() {
                                let _ = console.close().await;
                            }
                            handle.exit(0);
                        });
                    }
                    _ => {}
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        });

    builder
        .run(tauri::generate_context!())
        .expect("启动 A股脉搏 Tauri 桌面端失败");
}
