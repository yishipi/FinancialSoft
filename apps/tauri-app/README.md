# A股脉搏 · Tauri v2 全终端壳 (`apps/tauri-app`)

本目录为 Phase 5 蓝图（[docs/phase5-simplification-and-rust-migration-plan.md](../../docs/phase5-simplification-and-rust-migration-plan.md) §四）定义的全终端应用壳，零构建直接复用根目录 `public/` 控制台。

## 架构要点
- **前端零重复**：`tauri.conf.json` 直接将 `frontendDist` 指向 `../../../public`。`public/api.js` 在检测到 `window.__TAURI_INTERNALS__.invoke` 时自动切换至 `TauriIpcTransport`，调用原生命令 `finsoft_request(method, path, body)`，直连 `finsoft-server` 的 `ShadowConsole::invoke_api`，与浏览器 HTTP 模式共享 100% 一致的业务路由与错误码。
- **桌面端特性（Windows / macOS / Linux）**：
  - `tauri-plugin-single-instance` 单实例互斥，二次启动自动唤醒主窗口；
  - 系统托盘菜单（打开控制台 / 立即扫描一次 / 切换自动定时扫描 / 优雅退出）；
  - 关闭主窗口默认最小化到托盘，退出时先优雅停机并释放 SQLite 目录锁。
- **移动端单主账本（Android / iOS）**：
  - 严格遵循防脑裂原则：移动端不持有本地写账本，通过 `public/api.js` 的 `RemoteHttpTransport` 经 Tailscale 或 HTTPS 反向代理连接桌面端或无头 `finsoft-server`。
- **生产账本安全门禁**：
  - 默认拒绝打开未标记 `rustShadowLedger` 的正式账本；仅在完成连续 5 个交易日影子验收、执行一致性备份后，通过 `FINSOFT_DATA_DIR=<dir>` 与 `FINSOFT_ALLOW_PRODUCTION_LEDGER=1` 显式启用。

## 本地开发与打包命令

> `apps/tauri-app/src-tauri` 在根 `Cargo.toml` 中通过 `exclude` 隔离，确保主工作区 `cargo test --workspace --locked` 无需联网拉取 Tauri / WebView2 依赖即可离线运行。首次构建桌面/移动安装包时需联网拉取 `tauri` v2 crate，并安装 Tauri CLI（`cargo install tauri-cli --version "^2"`）。

```powershell
# 1. 准备影子数据目录（只读复制原账本，不触碰正式生产库）
cargo run -p finsoft-server -- prepare-shadow .\data .\data-shadow

# 2. 桌面端开发预览（Windows / macOS / Linux）
$env:FINSOFT_DATA_DIR = (Resolve-Path .\data-shadow).Path
cd apps\tauri-app\src-tauri
cargo tauri dev

# 3. 桌面端发布打包
cargo tauri build

# 4. 移动端初始化与打包（仅远程瘦客户端模式）
cargo tauri android init
cargo tauri android build
# macOS 下支持 iOS：
# cargo tauri ios init && cargo tauri ios build
```
