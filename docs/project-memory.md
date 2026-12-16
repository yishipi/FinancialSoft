# FinancialSoft（A股脉搏）项目记忆文档与后续接入计划

> **最后更新**：2026-12-16（同花顺 `Financial-API` 阶段 0~3 已落地并全量通过验证）  
> **配套文档**：[phase5-rust-migration-log.md](phase5-rust-migration-log.md)、[full-codebase-ocr-review-20261215.md](full-codebase-ocr-review-20261215.md)、[api-contract.md](api-contract.md)、[phase5-market-shadow.md](phase5-market-shadow.md)

---

## 一、项目当前架构与技术形态

1. **最终架构路线（已收口，无独立桌面窗口/托盘壳）**
   - 已移除 `apps/tauri-app`（独立桌面窗口与系统托盘逻辑）及 `TauriIpcTransport`，统一收口为：**单文件轻量服务端 `finsoft-server` + 浏览器完整控制台 UI（[public/](../public/)）**。
   - 前端支持本机访问（`LocalHttpTransport`）与局域网/手机远程访问（`RemoteHttpTransport`）。
2. **Rust Workspace 模块分层（[Cargo.toml](../Cargo.toml)）**
   - `crates/finsoft-core`：纯数学与交易内核（零 IO：上海时区交易日历、涨跌停与费率、除权复原、3 套日线策略、单标回测、18-ETF 轮动回测、三阶段吊灯止盈止损、短线 8 模型、大盘/个股因子），通过 `scripts/export-golden-fixtures.js --check` 全部 6 组黄金夹具逐日逐笔对拍。
   - `crates/finsoft-market`：**独立数据源源码包**（编译合入 `finsoft-server`，无额外进程间通信开销），负责采集腾讯/新浪/东财/搜狐/巨潮公告以及**可选的同花顺官方 `Vendor::Hithink` REST 适配器**，完成双源交叉核验、历史改价争议标记与验证入口恢复。
   - `crates/finsoft-storage`：SQLite 兼容层（持仓/自选/信号/送达回执/Cron 计划/评分卡/影子与切换迁移；含 `migrate_retired_watchlist_strategies` 自动补齐旧库 `legacyStrategyMigrated` 列并将 6 套已归档旧策略切换为 `auto`）。
   - `crates/finsoft-ai`：统一 OpenAI 兼容客户端、正向白名单脱敏（`NewsContextProvider` 已落地 `HithinkNewsProvider`，默认禁用、开启 `hithink` 后拉取持仓公告与 A 股快讯）、每日盘后复盘原子归档与错误日志凭据脱敏（含 `X-api-key` 遮罩）。
   - `crates/finsoft-engine`：扫描与简报编排、轮动雷达、评分卡、5 通道通知（SMTP/Bark/WxPusher/PushPlus/Server酱）及调度器。
   - `apps/server`：`axum` HTTP 服务、静态 `public/` 托管、`/api/session` + `AuthThrottle` 指数退避、目录锁（Windows 命名管道 `\\.\pipe\finsoft-<sha256>` / 非 Windows `fs2`）与 `backup-cutover`/`verify-dir`/`rollback-prepare` 运维 CLI。
3. **旧版链路保留状态**
   - `src/`（Node.js 24 参考实现）、`services/market-gateway/`（Python 行情网关）与 `desktop/`（旧 C# 托盘）**暂留未删**：用于 M11 5 日影子并跑对拍、回退兜底和自动化回归基线，切库稳定前禁止提前删除。

---

## 二、运行环境、主机约束与实测数据

1. **当前开发/测试机（受管 Windows 环境）**
   - **真实生产数据目录**：`C:\Users\Administrator\AppData\Local\FinancialSoft`（**严格保持未修改**，内含自选 `4` 条 / 持仓 `4` 条：`sh601319` 中国人保、`sh512880` 证券ETF国泰、`sz300627` 华测导航、`sh512710` 军工龙头ETF富国；历史信号 `80` 条；盘后复盘 `2026-12-04`）。
   - **已迁移测试影子目录**：`artifacts/rust-server-windows-x64/data-shadow`（已通过 `prepare-shadow`、`verify-dir`、实网 `scan-once` 4 标的全绿、真实 Chrome 7 视图 0 报错及旧策略自动迁移验证）。
   - **终端安全策略（亚信安全 EDR）**：本机未签名新编译 `.exe` 会触发亚信安全查杀（常表现为启动等待 ~28s 后报 `拒绝访问 / os error 5 / EPERM`）。
     - 当前临时可立即启动：**原版 Node 控制台**（`node.exe` 带官方签名，实测秒开不被拦截，可通过 `npm start` 启动；勿尝试绕过终端安全策略）。
     - Rust 版直接运行方案：由亚信客户端/管理员把部署目录或 `finsoft-server.exe` 加入信任区，或直接部署至目标小主机。
2. **目标部署主机：N4120（4 核）+ 8GB 内存**
   - **资源占用实测（基于用户真实账本副本）**：
     - Rust 无头+Web UI 服务 `finsoft-server.exe`（Release）：待机内存约 **24.5 MB**（零 Node/Python/无头 Chrome 子进程）。
     - 旧版 Node `src/main.js`：仅 Node 单进程空载 **88.2 MB**（启用 Python 网关与驻留无头 Chrome 沙盒后开销显著更高）。
   - **推荐部署方式**：在 N4120 上长期常驻 `finsoft-server`（优先考虑 Linux 环境或无亚信拦截的 Windows 信任目录），主力电脑/手机浏览器通过局域网或 Tailscale + `FINSOFT_REMOTE_TOKEN` 访问完整控制台 UI。
3. **Rust 工具链与环境约定**
   - `RUSTUP_HOME = C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust\rustup`
   - `CARGO_HOME = C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust\cargo`
   - Git 操作需携带 `-c safe.directory='E:/100.个人/FinancialSoft'`。

---

## 三、质量保障与上线门禁（M11 现状）

1. **已完成的验证基线**
   - 全仓 178 文件 Open Code Review 完成，7 项缺陷清零并补回归测试；
   - 同花顺 `Financial-API` 阶段 0~3 全部完成：`cargo test --workspace --locked` **80 passed / 0 failed / 2 ignored**（2 项为显式实网长测）、黄金夹具 **6/6** 一致、`pytest` **90 passed**、`npm test` **417 passed**（8 项按需浏览器测试 skipped）、`rust-chrome-e2e.mjs` **7 视图 0 报错**、`probe-hithink-api.mjs` 语法与空 Key 守卫校验通过，Release 版 `artifacts/rust-server-windows-x64` 已同步。
2. **尚未完成的 M11 人工/交易日门禁**
   - **连续 5 个交易日「盘中 + 收盘」并行影子验收**：目前仅完成 `2026-12-15` 收盘窗（**`0/5` 完整日**）；
   - **真实生产凭据实网送达核验**：SMTP / Bark / WxPusher / PushPlus / Server酱 与真实 AI 接口待用生产凭据实网端到端验证；
   - **正式切库**：满足前两项后再停旧 Node，依次执行 `backup-cutover` → `verify-dir` → `serve-production ... --i-completed-5-day-shadow-soak`（严格遵守“生产库零污染”与 `rollback-prepare` 无损回退）。

---

## 四、外部数据源调研结论（同花顺 `Hithink-Tech-Org/Financial-API` & InstaBox）

1. **InstaBox 实测结论（历史测速记录）**
   - 腾讯全线（批量报价、日 K、板块榜）极快（1.4–1.9s），新浪、搜狐、巨潮可用；东财 `push2/push2his` 仅主力资金与公告可用，广度与日 K 常超时/断连。
2. **同花顺官方 `Hithink-Tech-Org/Financial-API` 官方契约核验结论（已对照上游 `docs/api/` 核实）**
   - **Base URL 与鉴权**：`https://fuyao.aicubes.cn`，`GET` 请求携带 `X-api-key: <API_KEY>`；统一响应信封 `{ code, message, request_id, data }`，业务错误仍可能返回 HTTP 200，必须校验 `code == 0`（限流为 HTTP 429 或 `code=4001`，鉴权失败为 `2001/2003/2004`）。
   - **关键能力边界（已在代码层硬编码守护）**：
     1. **快照不返回中文名 `name`**：股票/ETF 实时报价仍以腾讯/东财/新浪为主以保留 ST/退市名称核验，同花顺报价仅作为无名称校验要求的指数回退源；
     2. **ETF 历史日线仅提供前复权口径**（`/api/fund/market/historical` 无 `adjust` 参数且固定前复权，上限 5 年）：代码中明确限制 `Vendor::Hithink` 对 ETF **仅支持 `Mode::Qfq`**，严禁混入 `Mode::Raw`；
     3. **资金流接口为端内专用**：`/api/a-share/capital-flow/*` 无法通过公开 API Key 调用，大盘主力净流入继续保留东财；
     4. **成交量单位**：A 股与 ETF 返回单位为**股/份**（代码内 `/ 100.0` 折算为**手**与腾讯/东财/搜狐对齐），指数按手原值保留；
     5. **严禁单源运行**：双源定稿核验门禁不变（启用同花顺时 A 股/指数可与腾讯构成独立双源；未配置 Key、限流或失效时自动无感回退腾讯+新浪/东财/搜狐/巨潮）。

---

## 五、同花顺 `Financial-API` 接入进度与剩余阶段

### ✅ 阶段 0：只读实网探测脚本（已完成代码，待用户带真实 Key 运行）
- **交付物**：[scripts/probe-hithink-api.mjs](../scripts/probe-hithink-api.mjs)（零依赖 Node ESM，严格只读，不触碰生产账本、不打印明文 Key）。
- **用户实测命令**（在 PowerShell 中先设置个人 API Key，推荐盘中与 15:10 收盘后各跑一次）：
  ```powershell
  $env:HITHINK_FINANCE_API_KEY = "你的API_KEY"
  node scripts/probe-hithink-api.mjs
  ```
- **覆盖探测**：个股/ETF/指数快照、个股不复权与前复权日线、ETF 前复权日线、指数日线、个股公告、A 股快讯（`tag_id=21103`），以及与腾讯源的价格偏差与成交量股/手倍数比对。

### ✅ 阶段 1：配置管理、密钥安全与设置页（已完成并验证）
- **Rust 配置与接口**：`crates/finsoft-engine/src/config.rs`（新增 `HithinkSettings`、`ConfigView.hithink` 脱敏视图、`active_hithink_config()`，不改变 `decisionSettingsKey`）；`apps/server/src/settings_api.rs`（HTTPS 强校验、仅允许本机回环 HTTP 测试、端点绑定 `restore_secret` 更换 `baseUrl` 拒复用旧 Key）；`crates/finsoft-ai/src/config.rs`（`sanitize_error_message` 同步遮罩 `X-api-key`）。
- **前端与 Node 回退兼容**：`public/views/settings.js` 新增“同花顺金融数据 API（可选增强数据源）”配置卡片；`src/store.js` 与 `src/main.js` 同步补齐 `hithink` 脱敏与端点绑定保存，确保回退旧版 Node 不泄密、不丢配置。

### ✅ 阶段 2：`crates/finsoft-market` 同花顺适配器（已完成并验证）
- **改动范围**：`symbol.rs`（`thscode()`）、`quote.rs`（`hithink_quote`）、`sources.rs`（`Vendor::Hithink`、`HithinkConfig`、`HttpSources::with_hithink`、独立 `redirect::Policy::none()` + HTTPS-only 客户端、4 并发 `Semaphore`、`code=4001`/HTTP 429 60s 退避冷却、5 年/10 年滚动窗口安全裁剪）、`collector.rs`（支持 `Tencent + Hithink` 双源确认与 ETF 仅 `Qfq` 路由、限流/失败自动回退免费源）、`extras.rs`（公告优先同花顺失败回退东财/巨潮）、`apps/server/src/lib.rs`（贯通 `make_collector` / `spawn_scheduler` / `run_scan_once`）。
- **离线确定性测试**：新增回环 HTTP 测试覆盖快照、日线、ETF `Qfq`-only 守卫、公告、`code=2003` 鉴权失败、`code=4001` 限流冷却，以及 `collector` 双源配对与限流回退测试。

### ✅ 阶段 3：`crates/finsoft-ai` 盘后复盘新闻上下文扩展（已完成并验证）
- **改动范围**：新增 [crates/finsoft-ai/src/hithink_news.rs](../crates/finsoft-ai/src/hithink_news.rs) 实现 `HithinkNewsProvider`（优先拉取持仓 A 股近 3 日公告并转为 `CN.<MKT>.<CODE>` 标签，再补充 A 股快讯，所有文本经 `sanitize_news_context` 剥离 HTML/URL/Markdown 并控制在 20 条/2998 字以内；任意异常仅降级 `unavailable` 绝不阻断复盘），并接入 `apps/server/src/review_api.rs`。
- **端到端验证**：`apps/server/tests/console.rs` 新增 `hithink_settings_secret_binding_and_daily_review_news_context` 覆盖设置保存脱敏、换端点拒复用旧 Key、禁止远程明文 HTTP 及复盘出站脱敏验证。

### ⏳ 阶段 4：实网 3–5 日影子对比、精简冗余源与 N4120 上线验收（待实网 Key 验证后执行）
- **目标**：在影子副本用真实 API Key 跑通 Stage 0 探测并稳定运行 **3–5 个交易日** 后，再决定是否精简东财/搜狐/巨潮冗余爬虫。
- **执行步骤**：
  1. 用真实 `HITHINK_FINANCE_API_KEY` 执行 `node scripts/probe-hithink-api.mjs` 核验盘中/盘后字段与成交量倍数；
  2. 在影子目录（`artifacts/rust-server-windows-x64/data-shadow`）的设置页启用同花顺 API，连续跑 **3–5 个交易日**「同花顺 + 腾讯」影子对比（同步推进 M11 的 5/5 交易日盘中+收盘双窗门禁）；
  3. 表现稳定后再按需精简冗余源，完成实网推送凭据送达核验后部署至 N4120 正式切库运行。
