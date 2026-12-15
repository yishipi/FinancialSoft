//! 托管现有 `public/` 零构建控制台静态资源，严格白名单路径与 MIME 类型。

use axum::{
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
};
use std::path::{Path, PathBuf};

const STATIC_FILES: &[(&str, &str, &str)] = &[
    ("/", "index.html", "text/html; charset=utf-8"),
    ("/styles.css", "styles.css", "text/css; charset=utf-8"),
    (
        "/vendor/lightweight-charts.standalone.production.mjs",
        "vendor/lightweight-charts.standalone.production.mjs",
        "text/javascript; charset=utf-8",
    ),
    ("/vendor/LICENSE", "vendor/LICENSE", "text/plain; charset=utf-8"),
    ("/vendor/NOTICE", "vendor/NOTICE", "text/plain; charset=utf-8"),
    ("/app.js", "app.js", "text/javascript; charset=utf-8"),
    ("/api.js", "api.js", "text/javascript; charset=utf-8"),
    ("/dialogs.js", "dialogs.js", "text/javascript; charset=utf-8"),
    ("/format.js", "format.js", "text/javascript; charset=utf-8"),
    (
        "/components/klineChart.js",
        "components/klineChart.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/shared.js",
        "views/shared.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/dashboard.js",
        "views/dashboard.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/watchlist.js",
        "views/watchlist.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/backtest.js",
        "views/backtest.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/signals.js",
        "views/signals.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/sandboxes.js",
        "views/sandboxes.js",
        "text/javascript; charset=utf-8",
    ),
    (
        "/views/settings.js",
        "views/settings.js",
        "text/javascript; charset=utf-8",
    ),
];

/// 按环境变量 -> 可执行文件邻近目录 -> 工作区根目录顺序定位 `public/`。
pub(crate) fn resolve_public_dir(explicit: Option<PathBuf>) -> Option<PathBuf> {
    if let Some(dir) = explicit
        && dir.join("index.html").is_file()
    {
        return Some(dir);
    }
    if let Ok(env_dir) = std::env::var("FINSOFT_PUBLIC_DIR") {
        let dir = PathBuf::from(env_dir.trim());
        if dir.join("index.html").is_file() {
            return Some(dir);
        }
    }
    if let Ok(exe) = std::env::current_exe()
        && let Some(parent) = exe.parent()
    {
        for candidate in [parent.join("public"), parent.join("../public")] {
            if candidate.join("index.html").is_file() {
                return Some(candidate);
            }
        }
    }
    let manifest_public = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../public");
    if manifest_public.join("index.html").is_file() {
        return Some(manifest_public);
    }
    let cwd_public = PathBuf::from("public");
    cwd_public.join("index.html").is_file().then_some(cwd_public)
}

pub(crate) fn static_entry(path: &str) -> Option<(&'static str, &'static str)> {
    STATIC_FILES
        .iter()
        .find(|(route, _, _)| *route == path)
        .map(|(_, file, mime)| (*file, *mime))
}

pub(crate) async fn serve_static(public_dir: Option<&Path>, path: &str) -> Option<Response> {
    let (rel_file, mime) = static_entry(path)?;
    let Some(dir) = public_dir else {
        if path == "/" {
            return Some("FinancialSoft Rust 影子接口".into_response());
        }
        return None;
    };
    let full = dir.join(rel_file);
    let Ok(Ok(bytes)) = tokio::task::spawn_blocking(move || std::fs::read(&full)).await else {
        if path == "/" {
            return Some("FinancialSoft Rust 影子接口".into_response());
        }
        return Some((StatusCode::NOT_FOUND, "静态资源不存在").into_response());
    };
    let mut response = (StatusCode::OK, bytes).into_response();
    if let Ok(value) = HeaderValue::from_str(mime) {
        response.headers_mut().insert(header::CONTENT_TYPE, value);
    }
    Some(response)
}
