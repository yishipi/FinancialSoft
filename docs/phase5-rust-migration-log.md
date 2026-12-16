# Phase 5 Rust 迁移进度与交接日志

> **用途**：供不同 Agent（Codex / Antigravity / 其他模型）与人工开发者无缝接力，固定已验证基线、工具链路径、红线约束、影子验收状态与剩余批次清单。  
> **项目记忆与接入计划**：[project-memory.md](project-memory.md)（架构收口、N4120 目标环境、实测数据、同花顺 `Financial-API` 接入计划）  
> **配套规范**：[phase5-simplification-and-rust-migration-plan.md](phase5-simplification-and-rust-migration-plan.md)、[api-contract.md](api-contract.md)、[phase5-market-shadow.md](phase5-market-shadow.md)  
> **目标路线**：路线 2（全量推进 Phase 5：`finsoft-market` 补全 → `finsoft-ai` 与盘后复盘 → 完整 `apps/server` 控制台、静态 Web UI 托管与定时调度 → 切换演练与回退工具 → 正式切换，**生产账本切换放在最后**；已按用户选择移除独立 Tauri 桌面窗口与托盘壳，统一以 `finsoft-server` 配合本机或远程浏览器看完整 UI）。

---

## 一、运行环境与验证命令（交接必看）

- **操作系统**：Windows x64（PowerShell 5.1）
- **Node.js**：`v24.19.0`
- **Rust 工具链**（Codex 安装于独立目录，未写入全局 PATH，调用前需注入环境变量）：
  - `RUSTUP_HOME = C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust\rustup`
  - `CARGO_HOME  = C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust\cargo`
  - 版本：`rustc 1.100.1 (20ddd0171 2026-11-25)` / `cargo 1.100.1`
  - ⚠️ 注意：位于 `%TEMP%`，勿触发系统临时目录清理；若迁移目录需同步更新此处记录。
- **Git 仓库注意**：本机目录所有者为 `BUILTIN/Administrators`，执行 git 需带 `-c safe.directory='E:/100.个人/FinancialSoft'`（或全局添加 `safe.directory`）。

### 标准验收命令
```powershell
# 1. Rust 全工作区测试（含全部 Node 对照 parity 测试）
$base = 'C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust'
$env:RUSTUP_HOME = "$base\rustup"
$env:CARGO_HOME  = "$base\cargo"
$env:PATH        = "$base\cargo\bin;$env:PATH"
cargo test --workspace --locked

# 2. 黄金夹具 & 交易所规则同步检查
node scripts/export-golden-fixtures.js --check
node scripts/sync-gateway-market-rules.js --check

# 3. Node 全量测试
npm test

# 4. Python 行情网关测试
services\market-gateway\.venv\Scripts\pytest.exe services/market-gateway
```

---

## 二、不可妥协的工程红线（所有 Agent 必须遵守）

1. **生产账本零污染**：正式切换前，Rust 服务端与运行时**只允许写入显式创建的隔离影子副本**（`is_shadow_copy()`、`sourceDomain = "rust-shadow"`），严禁直接写入生产 `finsoft.sqlite`。
2. **以真实 Node 为对照基准**：每个新迁入的 Rust 业务模块/接口必须提供确定性测试，并与真实 Node 逻辑或黄金夹具逐字段核对，严禁删减既有回归测试以换取变绿。
3. **上海时区硬锁定**：交易日历与盘中/收盘分界固定 `FixedOffset::east_opt(8 * 3600)`，严禁依赖宿主系统时区。
4. **AI 出站安全底线**：盘后复盘默认走正向字段白名单脱敏（隐藏精确金额、股数、市值及历史未脱敏复盘）；错误日志与归档强制经凭据脱敏（`[REDACTED]`）；`baseUrl` 变更严禁复用旧 `apiKey`。
5. **配置与单主账本锁**：写事务前重读校验 `config.json`（损坏则暂停写入）；Windows 目录锁与 Node 共用同名管道 `\\.\pipe\finsoft-<sha256>`，非 Windows 使用 `fs2` 互斥文件锁。

---

## 三、连续 5 交易日行情影子验收台账

> 规则见 [phase5-market-shadow.md](phase5-market-shadow.md)：需连续 5 个交易日均完成**盘中 + 收盘**双窗口核对，且旧链路与 Rust 均具双源定稿证据。

| 日期 | 盘中窗口 | 收盘窗口 | 状态 | 报告位置 |
| --- | --- | --- | --- | --- |
| 2026-12-15 | 待补采 | ✅ 通过 | 未满双窗（`0/5` 完整日） | `C:/Users/Administrator/AppData/Local/Temp/finsoft-market-shadow-close-20261215/2026-12-15-1797342124045-38872.json` |

---

## 四、模块迁移进度矩阵

### 已完成模块（截至基线 `ff63304`）

| 里程碑 | 范围与关键文件 | 验收状态 |
| --- | --- | --- |
| **M0 · Step 1 减法瘦身** | 删除休眠分钟线；单标回测收拢为 3 套（`atr_vol_trend` / `vp_mean_reversion` / `asymmetric_reentry`）+ 持仓迁移提示；移除 `agy` CLI 统一 `src/llm.js` + `src/reviewPayload.js` 脱敏；除权容灾加固 | ✅ 已完成 |
| **M1 · Step 2 契约与黄金夹具** | 冻结 [docs/api-contract.md](api-contract.md)；`public/api.js` 传输抽象与移动端响应式样式；6 组 `fixtures/golden/*.json`（含逐日逐笔 trace） | ✅ 已完成（6/6 一致） |
| **M2 · `crates/finsoft-core`** | 交易日历、交易所限价与费用、除权复原、指标、3 套策略、单标回测、18-ETF 轮动回测、三阶段吊灯风控、8 大短线数学模型、大盘与个股实时因子 | ✅ 已完成（全过黄金夹具） |
| **M3 · `crates/finsoft-market`（主干）** | `reqwest` 原生采集腾讯/新浪/东财/搜狐实时报价、原价/前复权日 K、五大指数、沪深广度、主力资金流、历史修订争议核验、`finsoft-market-observe` | ✅ 主干完成（缺板块/公告/超长历史与验证恢复） |
| **M4 · `crates/finsoft-storage`** | 兼容 `finsoft.sqlite` 的只读快照与事务写入：自选/建仓/持仓/减仓/清仓/除权基准确认、日线窗口与争议发布、信号归档、逐通道送达回执、评分卡、Cron 简报计划、影子副本 | ✅ 主干完成（缺部分设置/沙盒/自选 CRUD 辅助接口） |
| **M5 · `crates/finsoft-engine`（核心引擎）** | `config.json` 兼容解析、大盘与个股实时扫盘、8 大短线模型、自动预填持仓、Cron 与交易时段调度器、18-ETF 轮动雷达、评分卡（缓存窗口）、5 通道推送（SMTP `lettre` / Bark / WxPusher / PushPlus / Server酱）与短简报编排 | ✅ 核心完成（与 Node 逐字段 parity 通过） |
| **M6 · `apps/server`（影子鉴权骨架）** | `axum` 本机回环服务、跨平台目录锁（Windows 管道 / Linux `fs2`）、`prepare-shadow` 安全拷贝、一次性令牌与 Bearer 会话、CSP/Origin 校验；首批路由：`/api/session`、`/api/shadow/settings`、`/api/shadow/state`、`/api/watchlist/position`、`/api/cron/preview` + Node 回退对照测试 | ✅ 已完成（53/53 Rust 测试全绿） |

### 剩余待办批次（按执行顺序）

| 批次 | 目标与核心交付物 | 状态 |
| --- | --- | --- |
| **M7 · `finsoft-market` 能力补全** | ① 腾讯实时行业板块强弱榜（领涨/领跌）并接入大盘评分与快照；② 个股公告采集（东财主源 + 巨潮 `cninfo` 1h 名录缓存回退，带证券身份与日期校验）并接入 30 分钟缓存扫盘；③ `observe_with_fallback` 长窗失败按 fresh 双源近窗降级与评分卡超缓存（最高 660 根）补抓；④ `marketVerificationUrl` 白名单校验与账本持久化/恢复清理 | ✅ 已完成（59/59 全绿） |
| **M8 · `crates/finsoft-ai` 与每日盘后复盘** | ① 统一 OpenAI 兼容 AI 客户端（`resolve_ai_endpoint_config`、`response_format` 400/422 自动降级、512 KiB 响应上限、`<think>` 剥离、凭据脱敏）；② 单标信号 AI 二次复核（严格量化结构化入参）；③ 每日盘后复盘（`build_outbound_review_payload` 正向白名单脱敏、`NewsContextProvider` Trait 与清洗、原子发布 `reviews/YYYY-MM-DD/` 归档、定时触发窗口 `15:30~15:45`、Bark 2800B UTF-8 截断）；④ 接入 `finsoft-engine` 配置解析与复盘推送 | ✅ 已完成（67/67 全绿） |
| **M9 · `apps/server` 全量 API 契约 + 前端托管 + 调度** | ① 托管 `public/` 静态前端（严格 CSP + 零外部依赖）；② 补齐 [docs/api-contract.md](api-contract.md) 全部路由：`GET /api/state`（含 `health=1`）、`/api/backtest/version`、`/api/backtest/run`（含图表数据与 `bindingToken` 签发/校验）、`/api/rotation/backtest`、`/api/scan/now\|target\|toggle`、`/api/watchlist/lookup\|save\|open-position\|strategy\|ack-migration\|delete`、`/api/kline/rebuild`、`/api/radar/scan`、`/api/scorecard/evaluate`、`/api/signals/review\|email`、`/api/mail/summary\|test`、`/api/push/test`、`/api/plans/save\|delete\|run`、`/api/settings/save`、`/api/review/daily`（GET + run/push/test）；③ 挂接后台 `ScanRuntime` 定时循环（支持启停与优雅退出）；④ 远程模式安全基线（默认仅绑 `127.0.0.1`，可选远程鉴权+登录失败退避限速） | ✅ 已完成（69/69 全绿） |
| **M10 · `apps/tauri-app` 全终端壳与切换演练工具** | ① 搭建并实机编译链接 Tauri v2 工程（含 PNG/ICO 应用图标、`Cargo.lock`、`cargo build --locked` 通过，复用 `public/`，桌面系统托盘、单实例互斥、IPC 命令 `finsoft_request` 直连 `ShadowConsole::invoke_api`，移动端强制远程瘦客户端防脑裂）并扩展 `public/api.js`（`TauriIpcTransport` / `RemoteHttpTransport`）及单测；② 补齐生产切换一致性备份（`VACUUM INTO` + `config.json` + `reviews/` + `cutover-manifest.json`）、旧 Node 缓存域幂等迁移、持久化 `ScanScheduler` + `15:30~15:45` 自动盘后复盘、防静默覆盖双向回退演练，并通过实网 Rust 行情测试与真实 Chrome 全 7 视图 E2E | ✅ 已完成（71+2 Rust + Tauri build + Chrome E2E + 417 Node + 90 Python 全绿） |
| **M11 · 正式生产切换（纯交易日/人工门禁）** | **工程代码、实网采集与真实 Chrome E2E 已全部就绪**；当前仅剩依赖交易日历与用户实盘操作的 3 项人工门禁：① 补满连续 5 个交易日盘中+收盘影子验收（当前 `0/5` 完整日）；② 真实 SMTP/Bark/微信/AI 生产凭据实网送达核验；③ 停旧 Node 后执行 `backup-cutover` → `serve-production ... --i-completed-5-day-shadow-soak` 正式切换（由 `finsoft-server` 直接托管浏览器控制台 UI） | ⏳ 仅剩交易日影子满 5 天 + 实网凭据人工放行 |

---

## 五、正式切换与回退操作手册（M11 放行后按序执行）

```powershell
$base = 'C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust'
$env:RUSTUP_HOME = "$base\rustup"; $env:CARGO_HOME = "$base\cargo"; $env:PATH = "$base\cargo\bin;$env:PATH"

# 1. 停止旧版 Node 服务与定时器后，对生产目录做一致性打包备份（SQLite VACUUM INTO + config.json + reviews/ + SHA-256 清单）
cargo run -p finsoft-server -- backup-cutover .\data .\backups\pre-rust-cutover

# 2. 独立核验备份目录与原目录完整性
cargo run -p finsoft-server -- verify-dir .\backups\pre-rust-cutover

# 3. 确认已满 5/5 交易日盘中+收盘影子验收且真实推送送达后，显式解锁生产账本启动（通过本机或远程浏览器访问 UI）
cargo run -p finsoft-server -- serve-production .\data 3210 --i-completed-5-day-shadow-soak

# 4. 如需回退到旧版 Node：严禁直接覆盖！先经 rollback-prepare 比对并保留 Rust 期间新增持仓/设置/复盘：
#    - 默认保留模式（推荐，保留切换后新增持仓、配置与复盘，且自动移除影子标记）：
cargo run -p finsoft-server -- rollback-prepare .\backups\pre-rust-cutover .\data .\data-rollback
#    - 严格模式（若切换后存在任何新增/修改，直接报错拒绝覆盖）：
cargo run -p finsoft-server -- rollback-prepare .\backups\pre-rust-cutover .\data .\data-rollback --strict
```

---

## 六、分批执行流水记录（按时间倒序追加）

### 2026-12-16 · Node 版落地 P0+P1+P2 实网优化（`direct` 纯直连 + 批量日线 + 指数成交量修正，Agent: Antigravity）
- **实网验证**：使用用户同花顺 API Key 完成 Stage 0 全量探测（9/9 全通，80~213ms，0 限流）及 660 根逐日对拍，实测发现指数成交量同样为股（100 倍）、高价高分红股 `qfq` 跨源存在万分之几浮点尾差、官方 `historical-batch` 整轮并行仅 `0.38s`。
- **Node 落地（已登记至 `docs/project-memory.md` 待迁至 Rust 清单）**：
  - 修正 `src/market/hithink.js` 股票/ETF/指数成交量统一 `/ 100`；新增 `prefetchHithinkDailyBatch`（10 只/批 + 60s 缓存）并接入 `src/sectorRadar.js`（18-ETF）与 `src/scanner.js`（自选）；
  - 新增 `direct` 纯 HTTP 直连模式（`src/main.js`、`src/store.js`、`src/marketData.js`、`src/scanner.js`、`public/views/sandboxes.js`），免 Chrome 沙盒与 Python 网关，并支持 `direct` 域正常日主源直出 + 异常惰性双源复核及 `qfq` 跨源 0.05% 精度容差（`src/market/history.js`）；
  - 东财广度不可用时由腾讯行业板块榜汇总估算软降级（`src/marketData.js`、`src/market/snapshot.js`）；
  - 回归结果：`npm test` **422 passed / 0 failed / 8 skipped**，黄金夹具 **6/6** 一致，隔离副本实网 `direct` 扫盘 `3.38s`（4/4 持仓全绿、0 Chrome、0 报错），18-ETF 批量预取 `18/18` 仅 `0.93s`。

### 2026-12-16 · Node 版同步补齐同花顺 `Financial-API` 并确立「Node 优先 + 改动台账」双轨规范（Agent: Antigravity）
- **决策原因**：当前开发机受亚信安全 EDR 拦截未签名 Rust `.exe`，用户决定先将 Node 版与 Rust 版功能完全对齐，后续日常改动优先维护 Node 版，所有变更记录到 [docs/project-memory.md](project-memory.md) 改动台账及根目录 [AGENTS.md](../AGENTS.md)，待 N4120 小主机确认可用后按台账一次性回迁至 Rust。
- **核心交付**：
  - 新增 [src/market/hithink.js](../src/market/hithink.js)（`HithinkClient`、HTTPS/回环校验、禁止重定向、4 并发、HTTP 429/`code=4001` 60s 冷却、`createHithinkDailySource`、`fetchHithinkQuote`、`fetchHithinkAnnouncements`、`createHithinkNewsProvider`）；
  - 接入 [src/marketData.js](../src/marketData.js)（支持腾讯 + 同花顺双源定稿、ETF 仅 `qfq`、指数报价回退、公告优先同花顺失败回退网关/东财）、[src/dailyReview.js](../src/dailyReview.js)（默认绑定动态新闻提供器）及 [src/llm.js](../src/llm.js)（`X-api-key` 脱敏）；
  - 新增 [test/hithink-api.test.js](../test/hithink-api.test.js) 4 组确定性测试，创建 [AGENTS.md](../AGENTS.md) 并在 [docs/project-memory.md](project-memory.md) 建立「改动追溯台账（Node → Rust 待同步清单）」。
- **全量回归结果**：Node `npm test` **421 passed / 0 failed / 8 skipped**；Rust `cargo test --workspace --locked` **80 passed / 0 failed / 2 ignored**；黄金夹具 **6/6** 一致；Python `pytest` **90 passed**。

### 2026-12-16 · 接入同花顺官方 `Financial-API`（阶段 0~3 全量落地，Agent: Antigravity）
- **核心交付**：
  - **阶段 0**：新增只读探测脚本 [scripts/probe-hithink-api.mjs](../scripts/probe-hithink-api.mjs)（通过 `$env:HITHINK_FINANCE_API_KEY` 探测快照/不复权与前复权日线/公告/A 股快讯并比对腾讯源价格与股/手倍数，零账本写入）。
  - **阶段 1**：在 `crates/finsoft-engine/src/config.rs`、`apps/server/src/settings_api.rs`、`public/views/settings.js` 及旧版 Node 回退路径（`src/store.js`、`src/main.js`）接入可选 `hithink` 配置，实施强制 HTTPS（仅允许本机回环 HTTP 测试）、端点绑定密钥还原与 `X-api-key` 错误脱敏（`crates/finsoft-ai/src/config.rs`），不改变 `decisionSettingsKey`。
  - **阶段 2**：在 `crates/finsoft-market` 新增 `Vendor::Hithink`、`HithinkConfig`、`HttpSources::with_hithink` 与 `parse_hithink_announcements`；遵守官方契约边界（股票 `Raw/Qfq`、指数 `Raw` 与报价回退、ETF 严格仅 `Qfq`、股/手折算、`code=4001`/HTTP 429 60s 限流冷却、0-Key/故障无感回退既有免费双源），并接入 `apps/server/src/lib.rs`。
  - **阶段 3**：在 `crates/finsoft-ai/src/hithink_news.rs` 实现 `HithinkNewsProvider`（优先持仓 A 股近 3 日公告 + A 股快讯，经 `sanitize_news_context` 白名单清洗，异常仅降级 `unavailable`）并接入 `apps/server/src/review_api.rs`。
- **全量回归结果**：`cargo test --workspace --locked` **80 passed / 0 failed / 2 ignored**；黄金夹具 **6/6** 一致；Python `pytest` **90 passed**；Node `npm test` **417 passed / 0 failed / 8 skipped**；真实 Chrome 7 视图 E2E（`rust-chrome-e2e.mjs`）**0 报错**；Release 版 `artifacts/rust-server-windows-x64/{finsoft-server.exe, public/}` 已同步。

### 2026-12-16 · 移除独立桌面窗口与托盘壳，收口为 `finsoft-server` + 浏览器 UI（Agent: Antigravity）
- **决策原因**：用户明确决定不再维护 `finsoft-tauri-app.exe` 独立桌面窗口与系统托盘逻辑，统一以轻量 `finsoft-server`（24.5 MB 待机）+ 本机/远程浏览器查看完整 `public/` 控制台 UI（尤其适合 N4120 8G 小主机常驻）。
- **清理内容**：
  - 删除 `apps/tauri-app/` 整个目录及 `Cargo.toml` / `.gitignore` 中对应配置；
  - 清理 `public/api.js` 中 `createTauriIpcTransport` / `parseIpcError` / `mode === 'tauri'` 分支及 `test/ui-matrix.test.js` 对应测试（完整保留 `LocalHttpTransport` 与 `RemoteHttpTransport`）；
  - 移除 `apps/server/src/lib.rs` 中 `ShadowConsole::invoke_api` 直调桥，并将 `apps/server/tests/console.rs` 对应检查切换为真实 HTTP `GET /api/state?health=1`；
  - 更新发布打包目录为纯服务端 + 浏览器 UI 一键启动包 `artifacts/rust-server-windows-x64`。

### 2026-12-16 · 全量代码 Open Code Review (OCR) 审查与缺陷清零（Agent: Antigravity）
- **审查报告**：[docs/full-codebase-ocr-review-20261215.md](full-codebase-ocr-review-20261215.md)（`178/178` 可审查文件 100% 覆盖）
- **修复摘要**：
  1. `apps/server/src/session.rs`：`authorized()` 仅接受经 `/api/session` 换取的会话 `bearer`，移除直接凭 `remote_token` 绕过 `AuthThrottle` 指数退避限速的通道；
  2. `apps/server/src/lib.rs`：新增 RAII `FlagGuard` / `OwnedFlagGuard` / `ReviewRunGuard`（防异步取消或 panic 永久锁死 `scanning` / `review_running`），并发手动扫盘/复盘明确返回 `409`，新增 `settings_lock` 串行化 `/api/settings/save`；
  3. `crates/finsoft-ai/src/archive.rs`、`apps/server/src/review_api.rs`、`state_view.rs`：补充 `dailyReview.today` 与实时 `running`/`runningDate` 状态，并在自动/手动推送复盘后经 `update_review_meta_atomic` 原子持久化 `pushed`/`pushChannels`/`pushError`/`pushedAt` 至 `meta.json`（防重启重复推送）；
  4. `crates/finsoft-engine/src/runtime.rs`、`summary.rs`、`crates/finsoft-storage/src/market_window.rs`、`apps/server/src/lib.rs`：公开 `run_summary_jobs`、抽取共享 `deliver_channels` 并新增 `send_current_summary()` / `latest_radar_ranked()`，将 `/api/plans/run` 与 `/api/mail/summary` 从存根升级为真实扫盘/雷达/评分卡/简报+吊灯退出补发闭环并对齐前端响应结构；
  5. `apps/server/src/backtest_api.rs`、`crates/finsoft-engine/src/scan.rs`：`ensure_history` 传入 `load_shadow_checkpoint` 与 `ShadowHistoryBase`/修订/已解决争议日付，修复已有 `priceRevision > 0` 窗口增量发布被拒的问题；
  6. `crates/finsoft-storage/src/holding.rs`：消除生产路径 `refresh_stop_input` 中唯一剩余 `.unwrap()`。
- **全量回归结果**：`cargo test --workspace --locked`（**73 passed, 0 failed, 2 ignored**）、`cargo clippy --workspace --all-targets --locked`（0 errors）、`apps/tauri-app` `cargo check --locked`（0 errors）、`export-golden-fixtures --check`（6/6 一致）、`sync-gateway-market-rules --check`（通过）、`pytest`（**90 passed**）、`npm test`（**417 passed, 0 failed, 8 skipped**）、`rust-chrome-e2e.mjs`（**RUST_CHROME_E2E_OK**）。

### 2026-12-15 · 工程收口 4 项全面修复与实机验收（Agent: Antigravity）
- **修复内容**：
  1. **生产模式调度与旧缓存域过渡**：
     - `crates/finsoft-storage/src/shadow.rs`：新增 `LedgerWriter::migrate_legacy_market_cache()`（正式切库时幂等清理旧 Node `gateway`/`sandbox` 行情缓存表，保留 100% 自选、持仓、信号、回执、计划与设置，写入 `rustNativeLedger = '1'`）与 `is_native_production()`；回退清理 `clear_shadow_marker()` 同步清除 `rustNativeLedger` 及 Rust 专属缓存域行；
     - `crates/finsoft-engine/src/runtime.rs`：保留 `ScanRuntime::new()` 严格影子门禁不变，新增 `ScanRuntime::with_scheduler(..., allow_production)` 与 `into_scheduler()`，支持显式生产账本调度；
     - `apps/server/src/directory.rs`：`open_ledger(..., allow_production = true)` 自动执行幂等旧缓存迁移。
  2. **后台调度持久化节拍与盘后自动 AI 复盘**：
     - `crates/finsoft-engine/src/scheduler.rs`：`ScanScheduler` 派生 `Clone`；
     - `apps/server/src/lib.rs`、`review_api.rs`：`spawn_scheduler` 跨轮保留 `ScanScheduler`（真实遵守 `scanIntervalSeconds` + 随机抖动 + 失败退避），并在后台循环挂接 `maybe_run_scheduled_daily_review`（交易日北京时间 `15:30~15:45` 自动触发、写入 `trigger="scheduled"` 防止重入、原子防并发且不阻塞行情扫盘）。
  3. **`apps/tauri-app` 实机编译链接通过**：
     - 生成 PNG/ICO 应用图标（`apps/tauri-app/src-tauri/icons/`），补齐 `tauri.conf.json` 图标清单与托盘默认图标，修复 `lib.rs` 错误类型转换，锁定 `apps/tauri-app/src-tauri/Cargo.lock`，在 `.gitignore` 忽略 `apps/tauri-app/src-tauri/target/`；
     - 实测 `cargo check --locked` 与 `cargo build --locked` 全量编译链接通过（产出 Windows `finsoft-tauri-app.exe`，0 errors / 0 warnings）。
  4. **实网行情 + 真实 Chrome 浏览器 E2E 冒烟**：
     - 真实 Chromium 跑测直接暴露并修复了 `apps/server/src/state_view.rs` 中缺失的 `scanner.session`（`phase`/`label`/`time.label`）及脱敏后的 `settings.smtp` / `settings.push` 对象；
     - 新增可重复执行的真实浏览器 E2E 脚本 `apps/server/tests/rust-chrome-e2e.mjs`：启动真实 `finsoft-server.exe`，用 headless Chromium 打开一次性 `#session=` 链接，遍历全部 7 个控制台视图、实网点击 `#btn-lookup` 识别 `SH600519`→`贵州茅台` 并保存入 SQLite、提交设置页保存，全程 **0 JS 报错 / 0 控制台报错 / 0 HTTP ≥400**。
- **全套实测结果**：
  - `cargo test --workspace --locked`：**71 passed, 0 failed, 2 ignored**
  - `cargo test --workspace --locked -- --ignored`：**2 passed, 0 failed**（实网腾讯/新浪双源定稿与隔离账本全流程 `issues=[]`）
  - `cargo check --locked` & `cargo build --locked --manifest-path apps/tauri-app/src-tauri/Cargo.toml`：**通过（0 errors / 0 warnings）**
  - `node apps/server/tests/rust-chrome-e2e.mjs`：**通过（`RUST_CHROME_E2E_OK`）**
  - `node scripts/export-golden-fixtures.js --check`：**6/6 一致**；`sync-gateway-market-rules.js --check`：**通过**
  - `pytest services/market-gateway`：**90 passed, 0 failed**
  - `npm test`：**417 passed, 0 failed, 8 skipped**

### 2026-12-15 · M10 完成 & 跨语言全量回归通过（Agent: Antigravity）
- **提交记录**：`6e102b5` — `feat(phase5-m10): add Tauri v2 shell, api.js IPC/remote transports, and cutover/rollback drill tooling`
- **变更文件**：
  - `public/api.js`、`test/ui-matrix.test.js`：实现 `createTauriIpcTransport`（自动探测 `__TAURI_INTERNALS__.invoke`，支持 `AbortSignal` 与结构化错误码解析）与 `createRemoteHttpTransport`（URL 归一化、按源持久化会话、401 清理）；
  - `apps/tauri-app/`（`src-tauri/Cargo.toml`、`tauri.conf.json`、`capabilities/default.json`、`build.rs`、`src/lib.rs`、`src/main.rs`、`README.md`）与根 `Cargo.toml`（`exclude` 隔离以保持主工作区离线可测）：零构建复用 `public/`，桌面端含单实例锁、系统托盘与关闭最小化，移动端严格遵循单主账本瘦客户端模式；
  - `crates/finsoft-storage/src/shadow.rs`：新增 `LedgerReader::quick_check`、`LedgerWriter::backup_consistent`（`VACUUM INTO`）、`LedgerWriter::clear_shadow_marker`；
  - `apps/server/src/cutover.rs`（新增）、`directory.rs`、`lib.rs`、`main.rs`、`tests/console.rs`：实现 `create_cutover_backup`、`verify_data_directory`、`prepare_rollback`（`StrictRestoreRejectIfDirty` 防静默覆盖 / `PreservePostCutover` 无损保留新增持仓、配置与复盘）、`ServerOptions.allow_production_ledger`（默认 `false` 保护生产账本）及 `serve-production --i-completed-5-day-shadow-soak` CLI。
- **跨语言全量回归结果**：
  - `cargo test --workspace --locked`：**70 passed, 0 failed, 2 ignored**（含全栈切换备份、严格模式拒覆盖与保留模式切回真实 Node 重启核验）
  - `node scripts/export-golden-fixtures.js --check`：**6/6 一致**
  - `node scripts/sync-gateway-market-rules.js --check`：**通过**
  - `pytest services/market-gateway`：**90 passed, 0 failed**
  - `npm test`：**417 passed, 0 failed, 8 skipped**（8 项为按需开启的 Chrome 浏览器测试，共 425 项）
- **剩余交接项（M11 人工/交易日门禁）**：
  1. 连续 5 个交易日盘中 + 收盘并行影子验收（目前 `0/5` 完整日，仅完成 2026-12-15 收盘窗）；
  2. 真实推送凭据（SMTP/Bark/微信通道）实网送达核验；
  3. 首次打包 `apps/tauri-app` 时联网安装 Tauri CLI v2 并运行 `cargo tauri build`；
  4. 满足上述 1–2 项后，按上文《正式切换与回退操作手册》切换 Windows 正式账本。

### 2026-12-15 · M9 完成（Agent: Antigravity）
- **提交记录**：`f3d4ea3` — `feat(phase5-m9): complete Rust HTTP API contract, static public hosting, scheduler, and security baseline`
- **变更文件**：
  - `crates/finsoft-core/src/lib.rs`、`calendar.rs`、`daily.rs`、`replay.rs`、`rotation.rs`：公开回测回放类型与 `TradingCalendar: Clone`、`RotationResult: Serialize`；
  - `crates/finsoft-market/src/symbol.rs`：公开 `Instrument::exchange_symbol()`；
  - `crates/finsoft-engine/src/lib.rs`、`prefill.rs`、`push.rs`、`native_jobs.rs`、`scan/observed.rs`：公开风格基准与报价时效函数、拆分异步观察的同步检查点读取以保证 `Send` 调度安全；
  - `crates/finsoft-storage/src/console.rs`（新增）、`lib.rs`：补齐控制台读视图（`console_state`、`signal_by_id`、`history_snapshot_raw`）及自选/计划/信号复核/邮件日志事务写入；
  - `apps/server/src/assets.rs`、`settings_api.rs`、`backtest_api.rs`、`review_api.rs`、`state_view.rs`（新增）及 `session.rs`、`lib.rs`、`main.rs`、`tests/console.rs`：
    - 完整托管 `public/` 16 个静态资源路由与严格 CSP 响应头；
    - 覆盖 `docs/api-contract.md` 全部 HTTP 路由 + `ShadowConsole::invoke_api` 内部直调桥（供 M10 Tauri IPC 复用）；
    - 新增 `AuthThrottle`（登录失败 3 次后触发指数退避 429）、禁止无远程令牌绑定 `0.0.0.0`、后台 `ScanRuntime` 定时循环（`FINSOFT_AUTO_SCHEDULE`）；
    - HMAC-SHA256 `bindingToken` 签发/核验与自动新建策略绑定，配置原子落盘与端点绑定防密钥劫持；
- **验证结果**：`cargo test --workspace --locked` **69 passed, 0 failed, 2 ignored**（含静态托管/CSP、非回环拒绝、429 退避限速、全量 CRUD/设置保存/防劫持、Mock OpenAI+Bark 每日复盘端到端、以及日线回测与 HMAC `bindingToken` 防篡改测试）。
- **下一步**：推进 **M10（`apps/tauri-app` 全终端壳、`public/api.js` 传输适配，以及切换备份与双向回退演练工具）**。

### 2026-12-15 · M8 完成（Agent: Antigravity）
- **新增 Crate**：`crates/finsoft-ai`（`config.rs`、`payload.rs`、`client.rs`、`archive.rs`、`lib.rs`）——复用既有锁定依赖，零新增外部包。
- **引擎联动**：`crates/finsoft-engine/src/config.rs` 兼容解析 `llm` 与 `dailyReview`（静默忽略旧 `cliPath`/`effort`/`allowWebSearch` 并脱敏对外视图）；`crates/finsoft-engine/src/push.rs` 新增 `send_raw` 与 `send_daily_review`（含 Bark ≤ 2800 UTF-8 字节截断）。
- **验证结果**：`cargo test --workspace --locked` **67 passed, 0 failed, 2 ignored**（新增 8 项 AI 脱敏、回环 400 降级、凭据屏蔽、原子归档与 Bark 截断测试全绿）。
- **下一步**：推进 **M9（`apps/server` 全量控制台 API、前端静态托管、后台定时调度与远程鉴权退避）**。

### 2026-12-15 · M7 完成（Agent: Antigravity）
- **变更文件**：
  - `crates/finsoft-market/src/extras.rs`（新增）：腾讯行业板块强弱榜解析/采集、东财公告与巨潮公告（含 1 小时 `orgId` 名录缓存）身份及日期核验、腾讯验证 URL 白名单；
  - `crates/finsoft-market/src/sources.rs`、`overview.rs`、`collector.rs`、`lib.rs`：新增 `Vendor::Cninfo`、`post_form`、并发采集大盘 `top_sectors`/`bottom_sectors`、`FallbackObservation` 与 `observe_with_fallback` 近窗双源降级；
  - `crates/finsoft-storage/src/shadow.rs`、`scorecard.rs`：新增 `market_verification_url` 读写清理与 `inspect_scorecard_pending`；
  - `crates/finsoft-engine/src/market_scan.rs`、`scorecard.rs`、`native_jobs.rs`、`tests/market_round.rs`：大盘板块接入评分与快照、个股 30 分钟公告缓存接入、验证状态同步、评分卡超缓存长窗补抓（最高 660 根）。
- **验证结果**：`cargo test --workspace --locked` **59 passed, 0 failed, 2 ignored**。
- **下一步**：推进 **M8（`crates/finsoft-ai` 与每日盘后复盘）**。

### 2026-12-15 · 基线存档（Agent: Antigravity 接力 Codex）
- **基线提交**：`ff63304` — `feat(phase5): checkpoint Step 1-2 simplification and Rust core/market/storage/engine/shadow-server migration`
- **接手前 Codex 已完成内容**：
  - 完成了 M0–M5 主干及 M6（`apps/server` 生产配置加载 `Config::load`、本机回环 HTTP 鉴权、跨平台目录锁、`/api/watchlist/position`、`/api/cron/preview` 及 Rust → Node 回退对照测试）。
  - 2026-12-15 盘后影子采样通过（`0/5` 完整交易日，尚缺盘中窗口）。
- **接手实测基线**：
  - `cargo test --workspace --locked`：**53 passed, 0 failed, 2 ignored**
  - `node scripts/export-golden-fixtures.js --check`：**6/6 一致**
  - `node scripts/sync-gateway-market-rules.js --check`：**通过**
- **下一步**：提交本日志后立即启动 **M7（`finsoft-market` 行业板块、公告、长窗历史补抓与验证恢复）**。
