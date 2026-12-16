# FinancialSoft 全量代码 Open Code Review (OCR) 审查与修复报告

- **审查日期**：2026-12-16
- **审查范围**：全量仓库（基于 `ocr delegate preview` 解析 `HEAD` 可审查文件清单，经跨语言正则安全/缺陷扫描 + 分模块人工深审，**覆盖率 `178/178`（100%）**）
- **规则基线**：`ocr delegate rule`（`.js/.mjs`、`.rs`、`.py`）+ Phase 5 工程红线（单主账本锁、上海时区硬锁定、AI 出站白名单脱敏、生产账本防污染、零前视行情口径）
- **最终状态**：**已全部修复 7 项确认缺陷（High ×3 / Medium ×3 / Low ×1）并补齐自动化回归测试，全栈验证全绿**

---

## 一、审查覆盖统计（178 / 178）

| 目录 / 模块 | 可审查文件数 | 审查方式与覆盖说明 | 结果 |
| --- | --- | --- | --- |
| `apps/` (`server` + `tauri-app` + `tests`) | 23 | 逐行深审鉴权会话、静态 CSP 资源托管、路由分发、定时调度、配置保存、每日复盘、回测 API、状态装配、切换演练及 Tauri v2 托盘/IPC 壳 | 发现 6 项缺陷，已全部修复 |
| `crates/` (`core` / `market` / `storage` / `ai` / `engine`) | 73 | 静态全量扫描（`unwrap`/`TODO`/`eval`/危险 API）+ `cargo clippy --all-targets` + 深审撮合/风控/短线/数据源/SQLite 写事务/AI 脱敏归档/推送/汇总编排 | 发现 1 项非测试 `.unwrap()`，已修复；重构共享 `deliver_channels` 与 `update_review_meta_atomic` |
| `src/` (Node 参考实现与策略/行情模块) | 42 | 静态安全/并发/XSS 扫描 + 对照审阅核心路由（`main.js`）、扫描与简报（`scanner.js`）、每日复盘/脱敏（`dailyReview.js` / `llm.js`）、推送（`notifier.js` / `mailer.js`）、行情与沙盒（`marketData.js` / `sandbox.js` / `market/sources.js`）及回测/评分卡引擎 | 未发现回归阻塞缺陷；作为 Rust 修复行为基准 |
| `public/` (零构建控制台前端与视图) | 14 | 静态 DOM/CSP 扫描 + 深审 `index.html`、`api.js`、`app.js`、`dialogs.js` 与 `views/{dashboard,watchlist,signals,settings,shared,sandboxes,backtest}.js`（确认统一 `esc()` 转义及 `renderSafeMarkdown` 先转义 HTML） | 前端未发现安全漏洞；暴露出后端 `/api/plans/run`、`dailyReview.today` 与 `/api/mail/summary` 契约缺口（已在 Rust 侧补齐） |
| `services/` (Python 行情网关) | 12 | 静态危险模式扫描（`bare except`/`shell=True`/`pickle`/`yaml.load`）+ 深审 `main.py`/`server.py`/`providers.py`/`cache.py`/`symbols.py`/`shadow_replay.py` | 未发现有效 High/Medium 缺陷 |
| `desktop/`、`scripts/`、`test-support/`、根目录清单 | 14 | 审阅 C# 托盘进程树管理（`WorkerJob.cs` 等）、Windows 原子发布与网关启动脚本、`check-market-shadow.js`、清单文件及夹具辅助 | 未发现有效 High/Medium 缺陷 |
| **合计** | **178** | **`178/178` 全部 `reviewed`；规则默认排除锁文件、二进制资源、前端压缩包及测试数据夹具** | **7 项缺陷已修复并验证** |

---

## 二、已确认缺陷清单与修复详情

### [High-1] 远程口令可直接充当 Bearer Token 绕过 `/api/session` 限流保护
- **位置**：`apps/server/src/session.rs:109-120`（`ConsoleSessions::authorized`）
- **问题描述**：`ConsoleSessions::authorized` 在校验 `Authorization: Bearer <token>` 时，除校验交换后的随机会话令牌 `self.bearer` 外，还额外接受了原始配置静态口令 `self.remote_token`。而 `AuthThrottle`（连续 3 次失败触发指数退避 `429`）仅挂载在 `POST /api/session` 上，导致非回环模式下攻击者可直接在任意 `GET/POST` 业务接口上无限制暴力尝试 `remote_token`。
- **修复方案**：移除 `authorized()` 中对 `self.remote_token` 的直通匹配，强制仅认可经 `/api/session` 交换后的 `self.bearer` 会话令牌；本地浏览器、远程客户端与自动化测试均已通过 `POST /api/session` 完成换票。

### [High-2] 手动扫盘/复盘与设置保存缺乏并发互斥及异常/取消释放保护
- **位置**：`apps/server/src/lib.rs`（`spawn_scheduler`、`/api/scan/now`、`/api/scan/target`、`/api/review/daily/run`、`/api/settings/save`）
- **问题描述**：
  1. `/api/scan/now` 与 `/api/scan/target` 直接执行 `state.scanning.store(true)` 并在 `.await` 后 `store(false)`，既未排斥正在运行的定时/手动扫描，也未挂载 RAII `Drop` 守卫；若请求被取消（`Future` 被提前丢弃）或发生 panic，`scanning` 将永久卡在 `true`，导致后续自动/手动扫盘锁死。
  2. `POST /api/review/daily/run` 未检查或占用 `state.review_running`，可能与 15:30~15:45 后台定时复盘并发冲突；`spawn_scheduler` 对 `review_running` 亦未使用 RAII 清理且未追踪 `review_running_date`。
  3. `POST /api/settings/save` 缺少串行互斥锁，并发保存可能造成先读后写覆盖丢失。
- **修复方案**：新增 `FlagGuard` / `OwnedFlagGuard` 与 `ReviewRunGuard`（基于 `Drop` 保证取消/panic 自动释放），对并发 `/api/scan/now|/api/scan/target` 返回 `409 scan_busy`、对并发 `/api/review/daily/run` 返回 `409 review_busy`，并在 `AppState` 新增 `settings_lock: tokio::sync::Mutex<()>` 串行化设置保存与 `/api/settings/save` 的 `attach_ui_settings` 视图一致性输出。

### [High-3] 每日复盘状态缺少 `today` 字段且推送回执未持久化到 `meta.json`
- **位置**：`apps/server/src/review_api.rs`、`apps/server/src/state_view.rs`、`crates/finsoft-ai/src/archive.rs`
- **问题描述**：
  1. `review_status_summary` 与 `get_daily_review` 固定返回 `"running": false` 且缺少 `"today"`（上海 `YYYY-MM-DD`），致使前端 `public/views/dashboard.js` 无法准确识别今日复盘完成状态（按钮文案与禁用态失真）。
  2. `run_daily_review` 自动推送与 `push_saved_review` 手动补推后，均未把送达结果写回 `reviews/YYYY-MM-DD/runs/<uuid>/meta.json` 的 `pushed`/`pushChannels`/`pushError`/`pushedAt`，导致重启或再次点击「推送简报」时丢失已送达记录并重复推送。
- **修复方案**：在 `crates/finsoft-ai/src/archive.rs` 新增原子更新接口 `update_review_meta_atomic`；在 `review_api.rs` 注入实时 `running`/`runningDate` 与上海时区 `today`，并在自动/手动推送成功后合并去重 `pushChannels` 后原子落盘 `meta.json`。

### [Medium-1] `/api/plans/run` 为未执行任务的存根且返回结构与前端不匹配
- **位置**：`apps/server/src/lib.rs`（`POST /api/plans/run`）、`crates/finsoft-engine/src/runtime.rs`
- **问题描述**：原 `/api/plans/run` 仅从数据库查询 `plans` 行后返回 `{"ok": true, "plan": plan}` 存根，既未实际执行扫盘+雷达+评分卡+简报推送，也与 `public/views/signals.js` 期待的顶层计划对象（`plan.lastMessage` / `plan.lastStatus`）不符。
- **修复方案**：公开 `finsoft_engine::runtime::run_summary_jobs`，在 `/api/plans/run` 中挂载 `FlagGuard(&state.scanning)` 后构造 `SummaryExecution` 调用 `run_summary_plan`（复用与定时调度完全一致的扫描、雷达、评分卡、简报覆盖登记与独立吊灯退出逐条补发闭环），并返回刷新后的顶层计划行 JSON。

### [Medium-2] `/api/mail/summary` 为空存根，未发送当下盘面即时汇总
- **位置**：`apps/server/src/lib.rs`（`POST /api/mail/summary`）、`crates/finsoft-engine/src/summary.rs`、`crates/finsoft-storage/src/market_window.rs`
- **问题描述**：原 `/api/mail/summary` 仅读取配置并直接返回 `{"ok": true, "channels": ...}`，完全未发送汇总简报或处理未覆盖的吊灯退出信号。
- **修复方案**：在 `finsoft-storage` 新增 `latest_radar_ranked()`，在 `finsoft-engine::summary` 抽取共享通道投递循环 `deliver_channels` 并实现 `send_current_summary()`；在 `/api/mail/summary` 中校验启用通道后执行真实即时汇总发送（无通道报错 `notify_failed`、大盘未核验报错 `summary_market_unavailable`），返回与 `dashboard.js` 契约一致的 `channels` / `failed` / `fallbackCount` / `fallbackFailed` / `fallbackDeferred`。

### [Medium-3] `ensure_history` 写入辅助日线窗口未传入历史基线 `base` 与变更/争议列表
- **位置**：`apps/server/src/backtest_api.rs`（`ensure_history`）、`crates/finsoft-engine/src/scan.rs`
- **问题描述**：`ensure_history` 调用 `collector.observe_with_fallback(..., None)` 且向 `ShadowMarketWindow` 传入 `base: None`、`revision_dates: Vec::new()` 与空的 `resolved_raw`/`resolved_adjusted`。当账本已存在 `priceRevision > 0` 的窗口或待核验争议时，`publish_shadow_aux_history` 因锚定校验失败返回 `Ok(false)` 而静默丢弃更新。
- **修复方案**：通过 `load_shadow_checkpoint` 读取同窗口检查点传入 `observe_with_fallback`，并按与 `crates/finsoft-engine/src/scan/observed.rs` 一致的方式从 `observation.history_base`、`hist.revision` 与 `observation.verified_disputes` 构造 `ShadowMarketWindow`。

### [Low-1] 非测试生产路径存在 `.unwrap()` 调用
- **位置**：`crates/finsoft-storage/src/holding.rs:423`
- **问题描述**：`refresh_stop_input` 中使用 `input.as_object().unwrap().clone()`（虽由上层 `json!({...})` 保证类型，但不符合 Rust 生产代码零 `.unwrap()` 安全红线）。
- **修复方案**：改为 `if let Value::Object(map) = input { snapshot.extend(map); }` 安全分支模式。

---

## 三、全量验证结果（全部修复及新增回归测试落地后实测）

| 验证项 | 实测结果 | 备注 |
| --- | --- | --- |
| `cargo test --workspace --locked` | **73 passed, 0 failed, 2 ignored** | 新增 `ocr_fixes_enforce_session_exchange_persist_review_push_and_summary_contracts` 与 `flag_and_review_guards_prevent_overlap_and_release_on_unwind` 全过；2 项 `ignored` 为需外部联网行情源的 `live_*` 专项 |
| `cargo clippy --workspace --all-targets --locked` | **0 errors** | 修复路径零新增警告 |
| `cargo check --locked --manifest-path apps/tauri-app/src-tauri/Cargo.toml` | **0 errors, 0 warnings** | Tauri v2 桌面壳编译校验通过 |
| `node scripts/export-golden-fixtures.js --check` | **6 个黄金夹具一致** | 日线/轮动与 Node 数值逐笔零偏差 |
| `node scripts/sync-gateway-market-rules.js --check` | **通过** | 跨语言交易规则表同步一致 |
| `services/market-gateway` (`pytest`) | **90 passed, 0 failed** | Python 网关全套通过 |
| `npm test` | **417 passed, 0 failed, 8 skipped** | 8 项为按需开启的 Chrome 沙盒测试（`FINSOFT_BROWSER_TESTS=1`） |
| `node apps/server/tests/rust-chrome-e2e.mjs` | **通过 (`RUST_CHROME_E2E_OK`)** | 真实 Chromium 遍历全 7 视图 + 实网查股入库保存，0 JS/控制台/HTTP ≥400 错误 |
