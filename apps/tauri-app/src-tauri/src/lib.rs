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
fn resolve_desktop_data_dir() -> (PathBuf, bool, bool) {
    let allow_prod = std::env::var("FINSOFT_ALLOW_PRODUCTION_LEDGER").ok().as_deref() == Some("1");
    if let Ok(explicit) = std::env::var("FINSOFT_DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return (PathBuf::from(trimmed), allow_prod, true);
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        let beside_exe = exe_dir.join("data-shadow");
        if beside_exe.join("finsoft.sqlite").is_file() {
            return (beside_exe, allow_prod, false);
        }
    }
    let cwd_shadow = std::env::current_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
        .join("data-shadow");
    if cwd_shadow.join("finsoft.sqlite").is_file() {
        return (cwd_shadow, allow_prod, false);
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        return (exe_dir.join("data-shadow"), allow_prod, false);
    }
    (cwd_shadow, allow_prod, false)
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn find_legacy_data_dir() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app_data.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed).join("FinancialSoft"));
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(exe_dir) = exe.parent()
    {
        candidates.push(exe_dir.join("data"));
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("data"));
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("finsoft.sqlite").is_file() && dir.join("config.json").is_file())
}

#[cfg(windows)]
fn win_dialog(title: &str, message: &str, flags: u32) -> i32 {
    use std::os::windows::ffi::OsStrExt;
    #[link(name = "user32")]
    unsafe extern "system" {
        fn MessageBoxW(hwnd: isize, text: *const u16, caption: *const u16, utype: u32) -> i32;
    }
    let wide = |s: &str| -> Vec<u16> {
        std::ffi::OsStr::new(s)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let text = wide(message);
    let caption = wide(title);
    unsafe { MessageBoxW(0, text.as_ptr(), caption.as_ptr(), flags) }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn show_error_dialog(message: &str) {
    #[cfg(windows)]
    {
        const MB_OK: u32 = 0x0;
        const MB_ICONERROR: u32 = 0x10;
        win_dialog("A股脉搏 — 启动失败", message, MB_OK | MB_ICONERROR);
    }
    #[cfg(not(windows))]
    eprintln!("A股脉搏启动失败：{message}");
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn ask_prepare_shadow_dialog(source: &std::path::Path, target: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        const MB_YESNO: u32 = 0x4;
        const MB_ICONQUESTION: u32 = 0x20;
        const IDYES: i32 = 6;
        let msg = format!(
            "未检测到影子数据目录：\n{}\n\n检测到本机存在现有数据目录：\n{}\n\n是否只读复制一份隔离影子副本并立即启动？（绝不会修改原生产数据目录）",
            target.display(),
            source.display()
        );
        win_dialog("A股脉搏 — 初始化影子目录", &msg, MB_YESNO | MB_ICONQUESTION) == IDYES
    }
    #[cfg(not(windows))]
    {
        let _ = (source, target);
        false
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn ensure_desktop_data_ready() -> Result<(PathBuf, bool), Option<String>> {
    let (data_dir, allow_prod, explicit_env) = resolve_desktop_data_dir();
    if data_dir.join("finsoft.sqlite").is_file() {
        return Ok((data_dir, allow_prod));
    }
    if !allow_prod
        && !explicit_env
        && let Some(source) = find_legacy_data_dir()
    {
        if !ask_prepare_shadow_dialog(&source, &data_dir) {
            return Err(None);
        }
        finsoft_server::prepare_shadow(&source, &data_dir).map_err(|err| {
            Some(format!(
                "无法创建隔离影子目录（请确认旧版 A股脉搏/Node 服务已完全退出）：\n{err}"
            ))
        })?;
        return Ok((data_dir, allow_prod));
    }
    Err(Some(format!(
        "未找到可用的数据目录：\n{}\n\n当前默认不会直接打开未核验的生产账本。请先停止旧版程序后执行：\nfinsoft-server.exe prepare-shadow \"%LOCALAPPDATA%\\FinancialSoft\" \"{}\"\n\n或通过环境变量 FINSOFT_DATA_DIR 指定隔离目录路径。",
        data_dir.display(),
        data_dir.display()
    )))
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
            let (data_dir, allow_production_ledger) = match ensure_desktop_data_ready() {
                Ok(cfg) => cfg,
                Err(Some(msg)) => {
                    show_error_dialog(&msg);
                    std::process::exit(1);
                }
                Err(None) => std::process::exit(0),
            };
            let auto_schedule = std::env::var("FINSOFT_AUTO_SCHEDULE").ok().as_deref() != Some("0");
            let opts = finsoft_server::ServerOptions {
                auto_schedule,
                allow_production_ledger,
                ..Default::default()
            };
            let console = match tauri::async_runtime::block_on(
                finsoft_server::ShadowConsole::start_with_options(&data_dir, 0, opts),
            ) {
                Ok(c) => c,
                Err(err) => {
                    show_error_dialog(&format!(
                        "无法加载数据目录：\n{}\n\n原因：{err}",
                        data_dir.display()
                    ));
                    std::process::exit(1);
                }
            };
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

    if let Err(err) = builder.run(tauri::generate_context!()) {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        show_error_dialog(&format!(
            "A股脉搏桌面端窗口初始化失败（请确认系统已安装 Microsoft Edge WebView2 运行时）：\n{err}"
        ));
        std::process::exit(1);
    }
}
