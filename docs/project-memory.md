# FinancialSoft（A股脉搏）项目记忆文档与改动追溯台账

> **最后更新**：2026-12-30（阶段 B + 阶段 C 体验优化完成：市场研判 AI 升级含 ETF 三周期公开证据 R1..R8 与精细门禁 + 趋势选股分时段有效期与看图/加自选永不锁死）
> **跨 Agent 规范入口**：[AGENTS.md](../AGENTS.md)  
> **配套文档**：[phase5-rust-migration-log.md](phase5-rust-migration-log.md)、[full-codebase-ocr-review-20261215.md](full-codebase-ocr-review-20261215.md)、[api-contract.md](api-contract.md)、[phase5-market-shadow.md](phase5-market-shadow.md)

---

## 零、开发主轨约定（Node 24 单轨 · Rust 冻结归档 · 改动必记）

1. **当前基线（2026-12-29 阶段 A 收口）**：项目正式收口为 **Node 24 单轨运行（`src/` + `public/`）**，产品定位聚焦「中长周期持仓管理 + 行业与趋势筛选 + 公告排雷 + 盘后复盘」。
2. **Rust 版已正式冻结归档**：`crates/` 与 `apps/server/` 保留截至 `2026-12-16` 的历史对齐基线供查阅，**不再维护「Node → Rust 待同步台账」或 N4120 回迁计划**，也不再要求前端受 Rust `assets.rs` 白名单牵制。
3. **默认运行与回退约定**：常规 `npm start` 默认强制走进程内 `simple` 极简直连（零 Playwright Chrome 沙盒、零 Python 行情网关、零分钟归档库 `finsoft-intraday.sqlite`、零后台自动体检），仅保留只读当日简单分时与日 K，自动推送收敛为 3 类（持仓价位风控 / 持仓近 3 日高危公告 / 每日盘后复盘）。旧功能兼容仅通过 `FINSOFT_COMPAT_LEGACY=1` 或测试显式 `compatLegacy: true` 启用。
4. **改动入账与测试红线**：每次重要改动仍在本文 **「六、改动追溯台账」** 追加记录；Node 测试调用 `startApp` 必须显式传 `root: tempDir`（不是 `dataDir`），严禁触碰 `%LOCALAPPDATA%\FinancialSoft`。

---

## 一、项目架构与历史技术形态（含 Rust 归档参考）

1. **当前运行架构（Node 24 单轨）**
   - `src/`（Node.js 24 服务端）+ `public/`（4 页极简浏览器控制台：市场与复盘 / 行业与选股 / 持仓与自选 / 系统设置）+ `fixtures/golden/`（6 组黄金算法夹具）。
   - 前端支持本机访问（`LocalHttpTransport`）与局域网/手机远程访问（`RemoteHttpTransport`）。
2. **历史 Rust Workspace 模块分层（[Cargo.toml](../Cargo.toml)，2026-12-16 冻结归档）**
   - `crates/finsoft-core`：纯数学与交易内核（零 IO：上海时区交易日历、涨跌停与费率、除权复原、3 套日线策略、单标回测、18-ETF 轮动回测、三阶段吊灯止盈止损、短线 8 模型、大盘/个股因子），通过 `scripts/export-golden-fixtures.js --check` 全部 6 组黄金夹具逐日逐笔对拍。
   - `crates/finsoft-market`：**独立数据源源码包**（编译合入 `finsoft-server`，无额外进程间通信开销），负责采集腾讯/新浪/东财/搜狐/巨潮公告以及**可选的同花顺官方 `Vendor::Hithink` REST 适配器**，完成双源交叉核验、历史改价争议标记与验证入口恢复。
   - `crates/finsoft-storage`：SQLite 兼容层（持仓/自选/信号/送达回执/Cron 计划/评分卡/影子与切换迁移；含 `migrate_retired_watchlist_strategies` 自动补齐旧库 `legacyStrategyMigrated` 列并将 6 套已归档旧策略切换为 `auto`）。
   - `crates/finsoft-ai`：统一 OpenAI 兼容客户端、正向白名单脱敏（`NewsContextProvider` 已落地 `HithinkNewsProvider`，默认禁用、开启 `hithink` 后拉取持仓公告与 A 股快讯）、每日盘后复盘原子归档与错误日志凭据脱敏（含 `X-api-key` 遮罩）。
   - `crates/finsoft-engine`：扫描与简报编排、轮动雷达、评分卡、5 通道通知（SMTP/Bark/WxPusher/PushPlus/Server酱）及调度器。
   - `apps/server`：`axum` HTTP 服务、静态 `public/` 托管、`/api/session` + `AuthThrottle` 指数退避、目录锁（Windows 命名管道 `\\.\pipe\finsoft-<sha256>` / 非 Windows `fs2`）与 `backup-cutover`/`verify-dir`/`rollback-prepare` 运维 CLI。
3. **历史兼容性保留模块（默认禁用，仅 `FINSOFT_COMPAT_LEGACY=1` 启用）**
   - `services/market-gateway/`（Python 行情网关）、Playwright 浏览器沙盒、`finsoft-intraday.sqlite` 分钟归档与做 T 回放、`AutoBacktest` 后台自动体检。

---

## 二、运行环境、主机约束与实测数据

1. **当前开发/测试机（受管 Windows 环境）**
   - **真实生产数据目录**：`C:\Users\Administrator\AppData\Local\FinancialSoft`（**严格保持未修改**，内含自选 `4` 条 / 持仓 `4` 条：`sh601319` 中国人保、`sh512880` 证券ETF国泰、`sz300627` 华测导航、`sh512710` 军工龙头ETF富国；历史信号 `80` 条；盘后复盘 `2026-12-04`）。
   - **已迁移测试影子目录**：`artifacts/rust-server-windows-x64/data-shadow`（已通过 `prepare-shadow`、`verify-dir`、实网 `scan-once` 4 标的全绿、真实 Chrome 7 视图 0 报错及旧策略自动迁移验证）。
   - **终端安全策略（亚信安全 EDR）**：本机未签名新编译 `.exe` 会触发亚信安全查杀（常表现为启动等待 ~28s 后报 `拒绝访问 / os error 5 / EPERM`）。
     - 当前临时可立即启动：**原版 Node 控制台**（`node.exe` 带官方签名，实测秒开不被拦截，可通过 `npm start` 启动；勿尝试绕过终端安全策略）。
     - Rust 版直接运行方案：由亚信客户端/管理员把部署目录或 `finsoft-server.exe` 加入信任区，或直接部署至目标小主机。
2. **目标部署主机：N4120（4 核）+ 8GB 内存（历史 Rust 实测归档，2026-12-29 阶段 A 后已冻结）**
   - **资源占用实测（基于用户真实账本副本，2026-12-16 归档）**：
     - Rust 无头+Web UI 服务 `finsoft-server.exe`（Release）：待机内存约 **24.5 MB**（零 Node/Python/无头 Chrome 子进程）。
     - 旧版 Node `src/main.js`：仅 Node 单进程空载 **88.2 MB**（启用 Python 网关与驻留无头 Chrome 沙盒后开销显著更高）。
   - **历史 Rust 部署方案（已冻结归档）**：原计划在 N4120 常驻 `finsoft-server`，2026-12-29 阶段 A 起已改为 Node 24 单轨 `simple` 极简运行，不再推进 Rust 回迁。
3. **Rust 工具链与环境约定（历史归档）**
   - `RUSTUP_HOME = C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust\rustup`
   - `CARGO_HOME = C:\Users\Administrator\AppData\Local\Temp\finsoft-phase5-rust\cargo`
   - Git 操作需携带 `-c safe.directory='E:/100.个人/FinancialSoft'`。

---

## 三、质量保障与历史上线门禁（含 2026-12-16 M11 归档记录）

1. **历史阶段验证基线（2026-12-16 归档，当前最新基线见文末「六、改动追溯台账」阶段 A）**
   - 全仓 178 文件 Open Code Review 完成，7 项缺陷清零并补回归测试；
   - **Node 版（当前唯一主力）**：2026-12-16 基线为 `422 passed`；2026-12-29 阶段 A 收口后升级为 `npm test` **674+ passed / 0 failed** + 黄金夹具 **6/6** + 5 组 Chrome E2E 全通；
   - **同花顺实网验证（2026-12-16）**：Stage 0 探测 **9/9 全通（80~213ms，0 限流）**；用户 4 只真实持仓（`601319`/`300627`/`512880`/`512710`）与 `000001.SH` 660 根日线逐日对拍 100% 吻合；隔离副本 `direct` 模式实网整轮扫盘 **3.38s**（4/4 持仓全绿、0 Chrome、0 Python 网关、0 报错），18-ETF 批量预取 **18/18 仅 0.93s**；
   - **Rust 版（2026-12-16 冻结归档基线）**：`cargo test --workspace --locked` **80 passed / 0 failed / 2 ignored**，`rust-chrome-e2e.mjs` **7 视图 0 报错**，Release 产物 `artifacts/rust-server-windows-x64` 已封存。
2. **历史 Rust M11 切库门禁（已随 Rust 冻结归档，不再作为当前上线门禁）**
   - 原计划的连续 5 日 Rust/Node 并行影子验收与 `backup-cutover` → `serve-production` 切库流程仅保留为历史记录，当前 Node 24 单轨直接沿用原目录与 SQLite 账本运行。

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
     4. **成交量单位（2026-12-16 实网实测修正）**：A 股、ETF **以及指数** 的同花顺快照和日线 `volume` 均以**股/份**返回（与腾讯手数精确 100 倍关系），代码内**统一 `/ 100` 折算为手**（Node 版已修正，Rust 版已记入台账待回迁修正）；
     5. **高价高分红股 `qfq` 小数尾差（2026-12-16 实网发现）**：`600519.SH` 不复权 `raw` 660/660 误差 `0.0000`，但跨多年分红的 `qfq` 与腾讯存在 ~0.07 元（0.005%）浮点舍入差；Node 版已在 `history.js` 为跨同花顺的 `qfq` 比对加入 `0.05%` 尾差容差，`raw` 仍保持严格 `tick/2`；
     6. **快照 `timestamp` 语义**：实测为服务端数据就绪时间（如 17:13 返回 `17:13:22`），非交易所撮合时间，故实时盘口仍以腾讯（带真实成交时间 + 中文简称 + 涨跌停价 + 量比）为主。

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

### ✅ 阶段 2：`crates/finsoft-market` 与 Node `src/market/` 同花顺适配器（双边已完成并验证）
- **Rust 侧**：`symbol.rs`（`thscode()`）、`quote.rs`（`hithink_quote`）、`sources.rs`（`Vendor::Hithink`、`HithinkConfig`、`HttpSources::with_hithink`、独立 `redirect::Policy::none()` + HTTPS-only 客户端、4 并发 `Semaphore`、`code=4001`/HTTP 429 60s 退避冷却、5 年/10 年滚动窗口安全裁剪）、`collector.rs`（支持 `Tencent + Hithink` 双源确认与 ETF 仅 `Qfq` 路由、限流/失败自动回退免费源）、`extras.rs`（公告优先同花顺失败回退东财/巨潮）、`apps/server/src/lib.rs`。
- **Node 侧**：新增 [src/market/hithink.js](../src/market/hithink.js)（`HithinkClient`、4 并发、`redirect: 'manual'`、2 MiB 响应上限、HTTP 429/`code=4001` 60s 冷却、`createHithinkDailySource`、`fetchHithinkQuote`、`fetchHithinkAnnouncements`），接入 [src/marketData.js](../src/marketData.js)（腾讯+同花顺双源定稿、ETF 仅 `qfq`、指数报价回退、个股公告优先同花顺失败回退网关/东财），并由 [test/hithink-api.test.js](../test/hithink-api.test.js) 覆盖。

### ✅ 阶段 3：`crates/finsoft-ai` 与 Node `src/dailyReview.js` 盘后复盘新闻上下文（双边已完成并验证）
- **Rust 侧**：[crates/finsoft-ai/src/hithink_news.rs](../crates/finsoft-ai/src/hithink_news.rs) 实现 `HithinkNewsProvider` 并接入 `apps/server/src/review_api.rs`；`apps/server/tests/console.rs` 覆盖端到端设置保存脱敏与复盘出站清洗。
- **Node 侧**：[src/market/hithink.js](../src/market/hithink.js) 导出 `createHithinkNewsProvider` 并默认接入 [src/dailyReview.js](../src/dailyReview.js)（未启用自动返回 `disabled/none` 零网络请求；启用后优先拉取持仓 A 股近 3 日公告并补充 A 股快讯，经 `sanitizeNewsContext` 脱敏，异常仅降级 `unavailable`）；[src/llm.js](../src/llm.js) 同步补充 `X-api-key` 错误脱敏。

### ✅ 阶段 4：日常 Node 24 单轨使用（原 N4120 Rust 回迁计划已于 2026-12-29 冻结归档）
- **当前运行方式（Node 24 单轨）**：直接运行 `npm start`，在浏览器设置页按需启用同花顺 API、AI 盘后复盘与推送通道即可；原 N4120 Rust 回迁切库项已归档停止。

---

### v2 Step 2–3 前端对接契约（Node，2026-12-18）

沿用现有会话和 POST 同源校验。`GET /api/state` 和 `GET /api/state?health=1` 在 `capabilities` 下分别提供 `screenerTencentMembers`、`screenerChannelStats`、`intradayRetentionDays` 三个布尔值。对应能力缺失时隐藏新增入口，不向旧后端提交新键。分钟库不可用时最后一项为 false。

**选股中心**

- `GET /api/screener/sectors?type=industry&source=auto&sort=strength` 支持 `industry|concept`、`auto|hithink|eastmoney|tencent`、`strength|pctChange|mainNetInflow|upRatio`。仅自动模式按同花顺、东财、腾讯依次尝试。`source` 与 `actualSource` 表示实际渠道，`missingChannels: string[]` 含自动跳过的前序渠道（含未启用）。同花顺返回 `rankingMode="pct_only"`、`effectiveSort="pctChange"`、`items[].strengthScore=null`，其余为 `weighted` 并沿用 `requestedSort`。按 `items[].drilldownSupported` 展示下钻。
- `GET /api/screener/sector-stocks?source=tencent&code=PT01801210&limit=30` 只接受 PT 加 6–10 位数字，大小写均可。limit 为 5–60，默认 30。两条 GET 均支持 `force=1`。腾讯只返回涨幅榜前 60 名样本中通过验价的股票，展示 `sampleLabel`，`degraded=true`，`upRatio` 和 `estimatedUpRatio` 均为 null。个股 `mainNetInflow=null`，`ret60d` 可为空。
- `POST /api/screener/uptrend` 沿用现有请求体。顶层 `verifiedCount`、`referenceOnlyCount` 对应 `verifiedItems`、`referenceItems` 的长度，冲突计入 `conflictCount` 且两区均排除。仅参考区不得标注双源或布林共振，`onlyBollV2=true` 不返回参考票。两区的 `candidateSources: string[]` 是入池通道，`hotIndustryCodes: string[]` 是本批前八行业的精确成员命中，`factorBreakdown.sector` 为 100 或 null，多重命中只计一次。
- `actualSource` 按参与的候选通道以 + 拼接，例如 `hithink+tencent_rank`。使用 `candidateScope` 区分 `eastmoney_dual_rank`、`eastmoney_partial`、`hithink_eastmoney_union`、`hithink_hot_sectors_tencent`、`tencent_rank_fallback`、`sina_amount_top100_degraded`、`hithink_hot_sectors`。新浪样本可能同时有同花顺贡献。`channelStats` 的 `hithink|eastmoney|tencent_rank|sina|union` 各含整数 `received, unique, selected, truncated`（输入、去重、选入、截断），均属候选阶段。`missingChannels` 还可含 `tencent_quotes`，`missingIndustryLists` 为缺失的行业代码数组。`candidateBudgetExceeded` 对应候选 6.5 秒，`partialBudgetExceeded` 对应整轮 15 秒。
- `quoteDiagnostics` 是腾讯逐股验价统计。`requested, attempted, valid, skipped, invalid` 按只统计，`batches, verification, timeout, network` 按批统计。东财自带的合格报价不计入腾讯请求。报价不可用时处理 HTTP 502 的 `{code:"data_unavailable", error, quoteDiagnostics?}`。同花顺成分目录可单独返回，遇到 `coverage.validQuoteCount=0` 时仍可展示目录和诊断，不能宣称市场无机会。

**分钟归档**

- 完整状态 `settings.intradayMinuteRetentionDays` 默认 365，`settings.intradayRetentionConfirmed` 默认 false。两种状态均提供顶层 `intradayRetention`，不可用时为 null，否则含 `days:number, enabled:boolean, cutoff:string|null, running:boolean, error:string, earliestDate:string|null, latestDate:string|null, archivedDays:number`。空库两日期为 null，天数为 0。全库按日期去重，`GET /api/intraday/chart` 的 `archiveCoverage` 用相同后三字段按单个标的统计。归档天数不代表可回放天数，`/api/intraday/stats` 默认 60、最多 120 个交易日。
- `GET /api/intraday/retention-preview?days=365` 返回 `days, today, cutoff, earliestDate, symbolCount, tradingDays, estimatedRows, holdingSymbolCount, currentDays, enabled, confirmationRequired, previewToken`。日期为上海 YYYY-MM-DD。预览的 earliestDate 是将被清理的最早日期，空时为 null。四项计数分别是受影响标的、去重交易日、五表合计行数和持仓标的数。只清理早于 cutoff 的日期。
- `confirmationRequired=true`（首次开启或缩短）时展示影响并提示“调大天数无法找回已删归档”。确认后将 `{"intradayMinuteRetentionDays":365,"intradayRetentionPreviewToken":"<previewToken>"}` 并入 `POST /api/settings/save`。已启用且保持或延长仅传整数天数，其他设置单独保存时可省略这两个字段。确认标志由服务器管理，保存成功直接返回公开设置对象。非法天数（非整数或超出 30–1095）返回 400。409 `retention_confirmation_required` 或 `retention_preview_changed` 需重新预览确认，503 `retention_unavailable` 稍后重试。
- 过期分钟图返回 410 `intraday_expired`。可继续查询 `GET /api/intraday/replay?code=600789&date=YYYY-MM-DD`，读取 `skippedReason` 和独立保留的 `intraday_t0_events`。历史日 K 不受影响。

### v2 Step 4–5 前端对接契约（Node，2026-12-18）

后端基于 `f682d83`，Step 4 为 `dd66214`，Step 5 见下方台账。市场研究和模型缓存专用 `finsoft-intel.sqlite`。与主账本、分钟库分离，无须修改已有配置。行情域沿用当前运行域。日期均为上海 `YYYY-MM-DD`，下列新增时间戳均为 Unix 毫秒。收益与占比为百分数，超额为百分点，量能比为倍数，成交额为亿元，板块净流入为元。空值表示缺证，禁止转成零。以下用 TypeScript 表示 JSON，`?` 表示可缺省。

#### 调用入口与状态

所有接口沿用 `Authorization: Bearer <session>`。POST 还要求控制台同源 Origin 和 `Content-Type: application/json`，请求体为对象，上限 128 KiB。使用既有请求工具，密钥只在后端读取。旧后端缺能力位时隐藏相应功能。

| HTTP | 参数 | 成功返回 |
| --- | --- | --- |
| GET /api/state、GET /api/state?health=1 | 沿用现有参数 | 既有状态加下列 StateExtras，不触发研判采集或模型 |
| GET /api/market/intel?window=5 | 单个 window，1、3 或 5，默认 5 | Intel，仅本地读取 |
| POST /api/market/news/refresh | `{}` 刷快讯，`{"code":"600519"}` 同步指定股票近 30 自然日公告 | News（本次类别），不触发 AI |
| POST /api/ai/market-brief | `{"window":5,"force":false}` 两键均可省略 | Insight 或 NoMaterial |
| POST /api/ai/notice-audit | `{"code":"600519","force":false}`，force 可省略 | Insight 或 NoMaterial，读取本地公告 |
| POST /api/screener/uptrend | 沿用 Step 2 参数 | 原结果加可选 `resultId:string`，原 `validUntil` 为 ISO 时间字符串 |
| POST /api/ai/screener-comment | `{"resultId":"…","codes":["600519"]}`，codes 缺省取已核验前 10，显式传入须 1–10 个不重复的本次已核验股票 | Insight 或 NoMaterial。禁止 force、contextSummary 和其他自填上下文 |
| GET /api/review/daily?date=YYYY-MM-DD | 既有复盘查询与生成接口不变 | 既有报告结构不变，5D 增强只进入冻结快照及复盘模型输入 |

```ts
type DateStr = string
type WindowDays = 1 | 3 | 5
type StateExtras = {
  capabilities: {
    marketIntel: true, marketNewsRefresh: true, aiMarketBrief: true,
    aiNoticeAudit: true, aiScreenerComment: true, reviewResearchSummary: true
  } // 合并到已有 capabilities
  marketIntel: {
    ready: boolean, hithinkConfigured: boolean, capturing: boolean,
    lastError: null | 'intel_unavailable' | 'capture_failed' | 'pulse_write_failed'
  }
  aiInsights: {
    configured: boolean, ready: boolean, running: number,
    reason: null | 'ai_not_configured' | 'intel_unavailable'
  }
}
type Intel = {
  domain: string, asOf: DateStr, window: WindowDays,
  intradayPulse: Pulse | null, pulseSeries: Pulse[], volumeRatio5: number | null,
  sectorTrends: Trends, news: News, latestBrief: Insight | null
}
type Pulse = {
  tradeDate: DateStr, domain: string, totalAmountYi: number | null,
  upCount: number | null, downCount: number | null, flatCount: number | null,
  upRatio: number | null, breadthEstimated: boolean, coverageScope: 'sh_sz' | 'sh_only' | 'partial',
  marketScore: number, scoreConfigVersion: string, hmmState: string | null,
  shClose: number, shPctChange: number | null, finalized: boolean, sourceVerified: boolean,
  capturedAt: number, observedAt: number, historyRevision: number
}
type Trends = {
  tradeDate: DateStr, window: WindowDays, source: string | null, boardType: 'industry',
  coverageDays: number, expectedCount: number | null, validCount: number, comparableCount: number,
  missingReason: null | 'insufficient_history' | 'partial' | 'rank_sample',
  benchmarkPct: number | null, strong: Sector[], weak: Sector[]
}
type Sector = {
  source: string, boardType: 'industry', code: string, name: string,
  evidenceTier: 'vendor_close' | 'dual_verified', upRatio: number | null, returnPct: number,
  streak: number, coverageDays: number, excessPctPoints: number | null, mainNetInflow5: number | null
}
type News = {
  lastSuccessAt: number | null, status: 'ok' | 'partial' | 'unavailable',
  missingReason: null | 'not_synced' | 'not_configured' | 'page_cap' | 'cursor_stalled' |
    'invalid_rows' | 'timeout' | 'rate_limited' | 'sync_failed',
  items: NewsItem[]
}
type NewsItem = {
  id: string, source: 'hithink', category: 'flash' | 'notice', publishedAt: number,
  effectiveTradeDate: DateStr, title: string, summary: string, symbols: string[],
  contentHash: string, fetchedAt: number
}
```

- 能力位仅表示有此 API。ready 表示本地服务可用或模型配置齐全，不等于网络正常、今日已扫描或当前有证据。沿用 scanner 的暂停、离线及预警状态。手动研判复用 llm 地址、模型、密钥与超时，不依赖自动信号复核开关。
- asOf 是应已收盘日期。pulseSeries 按日期升序最多 10 个已接受的收盘记录，intradayPulse 另列当天未收盘观测。查看 observedAt，不把历史记录作实时建议。只有连续 6 个收盘日才计算量能比，盘中观测存在时为 null。估算、单市和缺证广度不能当作两市统计。
- 行业按单一来源排序。coverageDays 为最长连续有效日涨幅数（最多 5），validCount 为当日有效收盘数，comparableCount 为窗口达标数，expectedCount 未知时为 null。上涨、下跌各最多 8，streak 为带正负号的连续日数。来源为 hithink 或 eastmoney。原样携带 source、boardType、code 下钻到 Step 2 对应来源，不能换源匹配同名行业。vendor_close 是单源研究收盘，不能用作交易定稿。
- 新闻先读 Intel.news。主动刷新按类别/股票合并、30 秒冷却，整体 15 秒超时。公告排雷应先按 code 同步再调用 audit。公告按完整代码如 600519.SH 关联。无明确关联时 symbols 为空，不从标题猜股票。快讯最多取近 48 小时 8 页，公告最多取近 30 天 8 页，响应最多 160 条。空页可成功，截断看 partial，失败看 unavailable 和 lastSuccessAt 并保留本地缓存。盘后和休市新闻归下一开市日，不回填旧复盘。
- 本次用户探针确认 320 条行业目录、历史 10 只成功、11 只返回 1003。快讯 8 页 160 条仍未覆盖 48 小时，公告样本 2 页越过 30 天。指标接口有授权，估值普通路径 404，本次不使用估值。探针只代表采样当次。

#### AI 研判返回及证据

```ts
type Purpose = 'market' | 'notice' | 'screener'
type NoMaterial = {
  status: 'no_material', purpose: Purpose, asOf: DateStr,
  reason: 'no_public_facts' | 'no_notices' | 'no_verified_stocks'
}
type Insight = {
  status: 'ok', purpose: Purpose, domain: string, asOf: DateStr,
  window: 1 | 3 | 5 | 30, generatedAt: number, cached: boolean,
  observations: Observation[],
  code?: string, noticeCount?: number,
  financialStatus?: 'ok' | 'unauthorized' | 'unavailable' | 'not_configured',
  resultId?: string
}
type Observation = {
  kind: 'risk' | 'opportunity' | 'watch', condition: string, citations: Evidence[],
  code?: string
}
type Evidence = { id:string, date:DateStr } & (
  | { category:'flash'|'notice', source:string, title:string, summary:string, publishedAt:number } // N
  | { source:string, boardType:'industry', code:string, name:string, evidenceTier:string,
      returnPct:number, excessPctPoints:number|null, streak:number, mainNetInflow5:number|null } // S
  | { finalized:boolean, shClose:number, shPctChange:number|null, totalAmountYi:number|null,
      marketScore:number, hmmState:string|null, upCount?:number|null, downCount?:number|null,
      flatCount?:number|null, upRatio?:number|null } // M
  | { code:string, report:string, values:Record<string,number> } // F
  | { secid:string, code:string, name:string, price:number, pctChange:number, stageTag:string,
      bias20Pct:number, rs20Pct:number|null, volRatio20:number|null, uptrendScore:number } // Q
)
```

- 5A 最新摘要与窗口、行情域、数据版本和 AI 配置一一对应。资料不匹配时 latestBrief 为 null。M 为公开大盘观测，未收盘值有 finalized=false。N 为清洗后的快讯或公告（最多 20 条），S 为行业。condition 是模型条件观察，citations 才是服务器按编号回填的事实。按纯文本渲染，禁止作为交易动作。
- 5B 返回完整 code（如 600519.SH）、noticeCount（本次编号材料数）、financialStatus。F1 为财务指标，date 为研判日期，报告期以 report 为准（探针验证的上一年度 -1），values 只含有限数值的原始指标，不推测单位。未授权或获取失败时仅依据公告，不等于无风险。没有公告时不访问财务接口或模型。
- 5C 仅对具备服务端缓存的有效结果提供 resultId。无凭证、过期、无已核验成员或发生刷新时禁用点评。响应 resultId 必须仍与当前选股结果一致，观察和 Q 证据均带 6 位 code。禁止提交参考区标的。旧查询与新查询分开，过期在途结果拒绝交付。
- 同一用途及请求指纹合并。强制生成受槽位 30 秒冷却限制，最多 3 个不同的在途研判任务。缓存绑定资料、版本、模型及端点配置摘要。切域、切 Key、切模型或资料更正后需重新读取。8 秒轮询只查状态，不应触发生成，切窗口/切标的后不要渲染旧响应。无材料按 reason 提示，不能输出中性或无风险。

#### 5D 冻结快照与降级

本地 `snapshot.json` 新增 `sectorTrends: Trends|null`（窗口固定 5，强弱各取前 5）及下列可空字段。历史重建只读同日快照，旧文件缺失字段留空。既有复盘精确金额授权仍限当日快照，不再发送上一份报告全文。

```ts
type IntradayT0ReplaySummary = {
  label:'近 60 个交易日历史模拟（非实际成交胜率）', through:DateStr, policy:'core_t0',
  targetSpreadPct:0.8,
  fees:{ commissionRate:number, minCommission:number, slippageRate:number,
         stockStampDutyRate:number, etfStampDutyRate:number },
  requestedDays:number, replayedDays:number, skipReasons:Record<string,number>,
  coveragePct:number|null, pairCount:number, winCount:number, limitLockedCount:number,
  unresolvedCount:number, sampleSize:number, winRatePct:number|null, smallSample:boolean
}
```

按持仓标的日计算覆盖率。仅取默认参数且分钟、日线、来源、限价与费用等仍匹配的已有缓存。sampleSize 为闭环数加锁板失败数，主胜率为胜出数除以 sampleSize，未决不计，分母为零时为 null，少于 20 个样本提示小样本。复盘不会回填缓存或启动长区间模拟。

#### 接口错误与前端动作

错误体沿用 `{error:string,code:string}`。下表为新增接口及复用入口的主要可处理错误；HTTP 200 内的无资料、同步失败和财务降级按上述业务字段处理。

| HTTP | code | 处理 |
|---|---|---|
| 400 | invalid_input | 检查窗口、证券、重复代码、数量、布尔值与未知参数 |
| 401 | session_required | 走原有会话过期逻辑 |
| 403 / 413 | invalid_input | 检查同源、JSON 类型或请求大小 |
| 409 | ai_not_configured | 配置 AI 地址、模型和密钥 |
| 409 | ai_busy | 等待其他研判结束 |
| 409 | ai_context_changed / hithink_config_changed | 资料、配置或生成批次改变，撤销旧结果 |
| 409 | screener_result_expired / screener_not_verified | 重新筛选或只选已核验区 |
| 409 | screener_busy / screener_changed | 沿用 Step 2 选股冲突处理 |
| 429 | news_cooldown / ai_cooldown | 等待冷却，保留当前页面 |
| 502 | ai_invalid_output / ai_unavailable | 模型结构、证据校验失败或模型服务故障 |
| 500 | internal | 原服务内部故障，保留页面并提示稍后重试 |
| 503 | intel_unavailable | 研判库不可用，保留原有看板、持仓和扫描 |
| 504 | ai_timeout | 模型超时，允许用户稍后重试 |

### 做 T 适配度与均价回归 v3（2026-12-18，Node Batch 1 / 2A）

- `GET /api/state` 与 `GET /api/state?health=1` 共用 `capabilities.intradayT0Suitability` 和 `watchlist[].t0Suitability`。不可评估返回 `{grade:'unavailable', score:null, unavailableReason}`。其他评级为 `suitable / cautious / unsuitable`，整数 `score` 为 0–100。仅供筛选，不改变实盘动作、保护或推送。信号的 `levels.intradayEvidence` 继续使用 v1，可选增加 `avgAmp10dPct / avgAmpAsOfDate` 与 `quote.vwap / vwapPrecision / vwapReason`。
- 历史因子包括 `asOfTradeDate, sampleDays, avgAmp10dPct, avgAmount10dYuan, liquidityValidDays`。同一交易日的原始前收与当日原价高低配对，除权日用已核验的除权参考价。复用当前域的 `proof.version`，覆盖历史窗口两个端点。只缓存历史因子。实时返回 `liveQuoteValid, priceBasis, refPrice, turnoverRatePct`。失效时改用 `historical_close`，移除换手。试算字段为 `sampleShares, sampleBasis, sampleNotionalYuan, lotWarning, effectiveRoundTripCostPct, zeroCost, minCommissionImpact, ampToCostRatio, factors, missingFactors`。零费用时覆盖倍数为空。试算优先半仓，历史回放默认按整份合法底仓。
- 分钟模块就绪时返回 `capabilities.intradayReplayVwap`。仅在有此能力时向 `GET /api/intraday/replay?code=…&date=YYYY-MM-DD` 和 `GET /api/intraday/stats?code=…&days=60` 添加 `vwapReversion=1` 或 `0`。省略默认关闭，其他 HTTP 取值返回 400。旧服务隐藏控件并省略该键。只读历史模拟不启动额外实盘采集。
- 单日 `summary.byTriggerSource` 与多日 `byTriggerSource` 按 `r_breaker / overnight / vwap_reversion` 聚合实际出现的来源，沿用原结算、锁板和未决口径。开启后单日另有 `vwapInvalid, vwapInvalidReason`，多日为 `vwapValidDays, vwapInvalidDays, vwapInvalidReasons`。原因包括 `invalid_amount / zero_volume_nonzero_amount / bar_amount_out_of_range`。两者均有 `vwapValidMinutes, vwapSignals, vwapTargetPass, skippedVwapTargetUnreachable`。按信号时的数量、完整费用与保守档位核验净差。异常只阻止后续均价回归新入场，不撤销早盘记录或阻止退出。
- 关闭时复用原 v1 键与委托。开启时 v2 键包含振幅与口径版本。无论开关状态，按当日默认证据和当前持仓、费用另算规范 v1 保护键，保留一个默认结果及最多三个变体，5D 只读缺失时不补算。**Batch 2B 已正式冻结退场（2026-12-19）。** 探索周两档延迟的实测盈亏比均低于 1.2 准入门槛，7 胜 3 负仍净亏。旧记录的约 0.67 仅为特定止盈止损假设下的粗算，不能当作所有成交的理论上限。离线 48 股研究脚本与 4 个计划任务已清理。Batch 2A 抽屉默认关闭的「含均价回归对照」保留供手工偶尔对比（Rust 回迁可省略该可选分支，前端按能力位自动隐藏），主线重心转回日线波段与选股体系。

本轮验收（2026-12-18）：标准 `npm test` 621 通过、32 跳过。开启 `FINSOFT_BROWSER_TESTS=1` 并以 `node --test --test-concurrency=2` 运行，653 通过、零跳过。6 个黄金夹具与网关规则检查通过。临时库 32 根合成日线样本中，20 / 100 / 300 只自选的完整状态接口冷读为 138 / 690 / 1411 ms，暖读为 51 / 141 / 136 ms，健康态为 37 / 112 / 114 ms。适配度新增历史读取次数分别为 20 / 100 / 300，暖读与健康态均为零。该数据来自并发回归环境，含测试插桩，不作为生产性能承诺或收益证据。

### 路线 3 正式验收与后续边界（2026-12-19）

**用户已确认 Node 主轨 Step 1、Step 2 验收完成，路线 3 结项。** 布林入场过滤实验保留 `insufficient_evidence`，Step 3 不立项。停止为凑样本追加补采，保留按需运行的[离线脚本](../scripts/eval-wave-strategies.mjs)。生产布林公式、样本内评分权重、既有绑定和交易规则不变。

#### 12 月 19 日交付给用户的变化

| 使用场景 | 当前行为与价值 |
| --- | --- |
| 添加自选、从选股中心加入 | 新增时默认跟随全局，保留合法的选股偏好和现有绑定。主动选择布林 2.0 可看到弱市开仓和固定止损说明，减少无意绑定。 |
| 自选体检、单标回测、回测矩阵 | 前 70% 定排名，后 30% 独立展示收益、超额、回撤、持仓和卖出情况。区分空仓、持仓未平与资料不足。后段缺证不顺延冠军，也不放行该策略绑定。跨界卖出的整笔胜率与后段净值收益分开看。 |
| 信号与胜率 | 在最多 1500 条归档中按标的、交易日、方向和触发时策略取首条，分 T+1、T+3、T+5 验准。买入可对比毛收益与估算净收益，卖出观察避跌命中率。原 500 条统计保留。估算不含最低佣金的小单影响，也不代表实际成交收益。 |
| 分时图与做 T 历史回放 | 保留默认关闭的 VWAP 回归手工对照，未接入实盘推送。修复异常金额继续参与均价、午前受阻退出未在午后重试、过期图表及适配度残留。新浪多日分钟请求上限提高到 1440 根，超限可回退，实际覆盖取决于数据源。 |
| 行业与成交量 | 行业涨跌按相邻收盘核算，缺失按代码限次补采。科创板成交量换算跟随实际提供成交量的来源。Batch 2B 研究脚本及定时任务已退场，未撤掉生产修复。 |

#### 验收证据与决策

- Step 1 `d014c34` 回归 669/669，Step 2 `a959201` 回归 672/672，两轮均开启 Chrome 用例，6 组黄金夹具及网关规则均通过。结项提交只更新本文，未重跑产品测试，未重新打包发布。
- 上海截止日 2026-12-18，固定 24 只，60 日预热、350 日样本内、150 日样本外。四策略完整比较 10 只。布林独立实验有效配对 12/18 只，原版有卖出 11/10 只，弱势日去重 91/15 日（实际值 / 最低要求）。两种过滤方案的回撤改善中位数均为 0.98 个百分点，净收益变化中位数均为 −0.26 个百分点，卖出笔数保留率 60%。配对数量不足，以上绩效仅作描述。
- 隔离内存补证可将配对数提高到 18 只，未形成正式复验，不能替换原始结论。原始脱敏结果保留在本地 `artifacts/wave-20261219.json`，SHA-256 为 `E79334A1AB880FCE7BA9996C27B791F7F6A5A6A4AC5DD590ADDBB953FF4DD51B`，不随 Git 分发。
- **下一步建议**。先用现有自选观察体检、绑定提示和分策略去重统计。若常用标的反复被历史缺证阻断，按实际影响单列数据质量任务，优先查长窗坏行导致末日证明丢失、ETF 权益、复合派息和停牌基准覆盖。差异化分红须分开核对实派现金与价格调整额。上述任务均未启动。
- 将来如重启研究，先冻结补证规则，原名单、双源核验及窗口不变。达到数量要求后再检验回撤改善 ≥3 个百分点、净收益变化 ≥0、卖出保留率 ≥50% 三项条件，全部满足后仍需独立时间区间复核。

### 选股效果追踪与研究资产交接（2026-12-19）

**已批准范围仅为 Stage 0。** 本地 `docs/screener-outcome-tracking-plan-v2.md` 取代 v1，生产基线仍为 `2a4642c`。无新生产库、后台任务、配置或接口。[单次只读探针](../scripts/probe-screener-stage0.mjs) 不自动运行。2026-12-19 周末直连诊断，3 个对象近 5 日共 15 个证券日的腾讯和新浪四价一致。两轮 5/10 名查询均未超时，但只有 2 或 4 只合格，均通过核验，且出现东财部分榜。未使用同花顺。实测原表在本地 `docs/screener-stage0-observations.md`。正式现场日为 0，不能用周末重跑或历史窗口填满天数。收集 3–5 个真实收盘日后须先汇报，等用户决定。

**同日追加复测（见实测记录第 4 节）。** 前述未使用同花顺仅指初次诊断。经本次授权只读使用软件已有 Key，确认已启用且端点相符。周六行业快照 8 个批次均带当日时间戳，无法证明周五收盘，故未新增行业成分。腾讯双榜可比轮次 K=5 开关两边均 182/195 个有效报价，合格 0，双源通过率无分母。独立固定 4 只核验两侧均 4/4 通过，开启时用同花顺和腾讯原价。后续在交易日区分行业快照时效、候选验价超时与评分合格数，不放宽核验，不把固定样本混入正式准入。

**2026-12-19 晚追加授权，仅限五日 Stage 0 自动验收。** 已注册 Windows 任务 `FinancialSoft-Screener-Stage0-20261221-25`。12 月 21–25 日每日 4 个 EOD 观测和 15:22 同花顺开关 × K=5/10 对照，上海时间 25 日 15:30 截止，设置过期 1 小时后删除任务，保留结果。独立冻结运行副本，不修改软件设置，开启组仅读已有官方绑定 Key。脚本单独启动不等于收到授权重建任务。结束后先查漏采、限流与来源，汇报后再决定是否开发。

**复核后部署**。运行根目录为 `artifacts/FinancialSoft-Stage0-20261221-25/`，任务指向 `runtime-v4`，由 `runtime-v4-manifest.json` 核对 34 个文件，旧版本均未启用。结果在 `results/YYYY-MM-DD/`。脚本只认上海时间 12 月 21–25 日的 15:05、15:10、15:15、15:20 四个分钟及 15:22 至 15:27 前的对照。任务要求登录，不唤醒、不补跑。同花顺请求出队后再读配置，首次发现撤权或限流即中止当次对照，不消耗额外重试。已发出的请求无法撤回，供应商额度仍共享。

**对照口径**。`compare.json` 中 `complete` 仅表示执行完四组。另查各组 `withinBudget`、`full`、`originalTop` 和缺源记录。`overlaps.offVsOn5/offVsOn10` 左关右开，`offTop5/onTop5` 左 K=5 右 K=10 的前五。仅用时限内已核验的非空名单，输出 `comparable/leftCount/rightCount/intersection`，人数不足按实际数，缺组、超时、限流或空榜不可比，交集为 null。真实无交集为 0。定时文件不存候选代码，无法事后恢复逐股名单。

**新增授权仅限五日独立探索留样**。上段不存名单的约束适用于正式 `results`。另在 `exploration/YYYY-MM-DD/{on-5,on-10,off-5,off-10}.json` 分组首次写入，标记 `purpose=exploration_only`。时间和分组见 `day/capturedAt/selectedAt/enabled/limit`，组质量见 `withinBudget/full/verifiedCount/evidenceMissing`。每条 `items[]` 保存 `secid/code/rank/price/quoteObservedAt/quoteSource/candidateSources/rawSources`。排名从已核验区 1 开始，价格是当日入选报价。候选渠道和报价渠道不计定稿票。仅复用该组已取得的原价证据，至少两家同日成交且四价符合，缺证跳过并保留原名次。无新实网请求。各组独立，四组交叠不得当成四组独立收益。短榜或超时组保留标记，不得倒填正式分母、补历史日或事后挑组。探索写入失败不重跑，缺文件按缺测处理，空名单另记。此处没有跟踪未来收益或启动生产任务。

**探索样本时序与证据（runtime-v4）**。同花顺原价批次在普通缓存与临时证据分流前按组暂存。正式对照结束后，先落盘正式统计与 `finishedAt`，再离线复用正式批量解析和整窗核验。历史日缺量不抹去目标日有效成交票，目标日缺量不可计票。正常限流、撤权或过窗返回时，保留此前合法组。进程被强制终止时，尚未写出的探索样本可能缺失，不补跑。

#### 2026-12-19 · 五日验收前的交付结项

探针与探索留样的开发、复核到 `cdf4a97` 结束。任务就绪，25 个触发点，正式观测 0 天。12 月 21–25 日每天建议北京时间 15:04–15:30 保持电脑开机、登录且不休眠。生产软件无需启动，可正常使用，尽量避开 15:22 的共享额度密集查询。冻结运行副本和统计口径保持不变。

**等待期间的准备建议**

1. 先用模拟数据准备离线汇总表。按同花顺开关与 K 分组列出候选覆盖、有效报价、评分合格、双源核验通过、15 秒内满额及名单交集。无合格股时通过率标为无分母。单列超时、缺源、限流与未运行。
2. 每日 15:30 后只读检查正式目录的四次收盘取证与一次对照。探索目录独立检查留样与缺证数，不回填正式统计，不补跑或改选观测日。
3. 可提前约定后续探索收益表的两个起点（入选收盘、次日开盘）与第 5 个交易日收盘终点，保留同期上证和事前匹配的风格基准。五日验收只回答采集能否稳定完成，不能据此判断选股收益。

**到期判断**。跑完预定五天再汇报，少于 3 个完整配对日记证据不足。单边已发生的失败保留在该组分母。目标来源组按 15 秒内双源满额率 ≥80% 判断，分母为 3、4、5 时至少需通过 3、4、4 次。先判 K=10，未达标再判独立 K=5，若仅 K=5 达标则取消榜内两档对照。两档均不足则暂缓。生产开发另待确认。

#### 2026-12-19 · 离线验收与探索收益工具

在仓库根目录用 Node 24 运行。输出默认为 Markdown，可在命令末尾加 `--json` 读取完整字段。不写文件、不取 Key、不读生产库、不发请求、不启动或注册任务。只读指定目录的固定文件名，五日任务无需重新部署。两种报告互不读取对方的目录。

```powershell
$root = 'artifacts/FinancialSoft-Stage0-20261221-25'
node scripts/stage0-offline.mjs acceptance "$root/results"
node scripts/stage0-offline.mjs returns "$root/exploration"
node scripts/stage0-offline.mjs returns "$root/exploration" "D:\research\daily.json" --json
node --test test/stage0-offline.test.js
```

**正式汇总**。只认 2026-12-21 至 25 日的 `compare.json` 和四个 `eod-15xx.json`。同花顺开关和 K 分开，计划时点有对照记录即计入当天四组的计划分母，含基准失败、启动后中断、损坏记录。整次对照缺档单列。15 秒通过率分母只计可辨认的已发起组。开关各自需要至少 3 天同时有独立 K=5 和 K=10 调用记录。满额率和候选数对照使用不同分母，候选数差只看两边均在预算内且该项可测的日期。报价覆盖为有效报价数除以候选并集人数。原榜有完整证据才另报原榜前 K 通过率，不能把递补后满额当作原榜全过。四个时点只给出首次见到当日成交与双源一致的上界。12 月 25 日 15:30 前没有最终判定。

**探索收益**。按 `on-10/on-5/off-10/off-5` 独立读取 `exploration_only` 原榜。超时、空榜、缺档、坏文件各自列示。无日线文件时可查看所需证券、基准和日期，已到期而缺证时主值为空，压力值只表示假设。五批 D5 分别是 12 月 28、29、30、31 日和 2027 年 1 月 4 日，按上海交易日 15:05 到期。冻结任务本身没有采集后续日线。没有自动补采或导出生产数据。

日线文件由使用者显式提供，格式为 `{ "schema": 1, "series": { "sh600519": { "raw": { "tencent": [], "sina": [] }, "adjusted": [] }, "sh000001": { "raw": { "tencent": [], "sina": [] } } } }`。示意空数组须填真实逐日柱，另按报告所列风格代码提供指数。每根柱含 `date`（YYYY-MM-DD）、数值 `open/high/low/close`，原价还须有正数 `volume`，可带 `referencePrevClose`。股票另需逐日前复权四价，权益日带 `exRightPreviousDate`、`exRightDistribution`（例如 `10派10元`）。可识别原价渠道为 tencent、sina、hithink、eastmoney、sohu。来源标签和报价真实性须由离线文件提供方保证。逐日校验已知冲突，T、D1、D5 至少两家独立原价四价一致，T 还校验入选价和已留存原价投票。中间日连续有成交，不用停牌后首日顶替。未解释断点不结算。

两种起点分别为 T 收盘、D1 开盘，终点为 D5 收盘。复用 `prepareDailyReplay`、`buyAndHoldSeries` 和当前基线的 `autoStyleBenchmarkCode`，D1 开盘起算不享有当日派送。按上证和逐股风格分别计算超额。前五按原核验名次等权，短榜按实际核验人数。完整日再等权。缺证不递补，压力情景逐个填入当日已知最差超额与 −10 个百分点的较小值。仅十人全齐日比较前五与后五。各组股票可能重叠，不合并为独立交易，不扣交易成本，不推断实盘收益或据此调参。模拟数据、可执行的日线示例见 [专项测试](../test/stage0-offline.test.js)。

#### 以后接手时先分清三类问题

| 问题 | 有效证据与现有入口 | 不应重复做的事 |
| --- | --- | --- |
| 当时选出的股票后来表现如何 | `f537494`、`f682d83` 已有多源候选和已核验区。`src/screener.js` 结果短暂，`2697612` 的 AI 点评凭证也会失效。当前缺少逐日原榜、核验来源明细和未来表现的配对 | 不从现有自选、曾经买入的股票或今天重跑的榜单倒推全体历史入选股。盘中已核验可能只覆盖昨日收盘 |
| 信号发出后方向是否正确 | `d014c34` 的 `src/scorecard.js` 已按方向、策略和交易日去重，评估 1/3/5 日，买入有费用估算 | 不给入选股造买点，不把历史信号命中率当成选股胜率，不重复建一套实盘信号统计 |
| 换策略或加过滤能否改善组合 | `d014c34` 已区分样本内排名与样本外诊断，`a959201` 有固定池离线比较；`5ab7dbd` 有可选 VWAP 手工对照 | 不因某段胜率漂亮直接调默认策略，不把回测冠军或个别标的盈亏当成新增功能的上线依据 |

拟议标准收盘榜在上海时间 15:15–23:50 内首次有效即封存，上证滞后可隔离取证，前台选股随时抢占。前十满额率低于 80% 时改评前五并放弃排名对照，前五也不足则暂缓。关键日必须双源，已核验权益仅进收益。按入选日等权，T 收盘和次日开盘起算至第 5 日相对上证超额并列，另报预定风格基准、10 日表现和缺证压力情景。20–30 个到期日仅作初次观察。短时切域往返不自动裂批。首版取消复杂导出和多版本修订。

#### 已经付过的研究成本和重新启动条件

- **Batch 2B 已停止。** `4435ffa` 可追溯退场前的脚本和预登记规则，`21d792f` 清理脚本及任务。2026-12-14 至 12-18 为探索周。48 只 × 5 日得到 240 个证券日，其中 211 个分钟定稿、113 个可回放、19 个出现候选、10 个闭环，仅覆盖 8 只和 1 周。两档延迟仍是同一组。两档均为 7 胜 3 负，平均盈利与平均亏损绝对值之比分别 0.374、0.390，组合开启相对关闭净差 −71.57、−57.66 元。缺历史证券名损失 96 个证券日，补量也不能保证正增益。原定截至 2027-02-28 的正式留出期没有启动，无需等日期到达或重装定时任务。重启须有新的可检验机制、独立留出期与固定费用，先解释怎样改善盈亏结构和原策略被替代的损益。
- **路线 3 已结项。** 产品验收与布林研究结论分开，正式结果见上节。隔离诊断能补证的 6 只分四类。510300、510880、512100 需要 ETF 派息明细，300760 需要特别或复合派息合计，159915 需要以短窗独立补末日证明，688981 需要按日期覆盖 6 个停牌日并补到 566 个上证交易日。该模拟仅将布林配对数从 12 提至 18，四策略完整数从 10 提至 15。未修改正式结果。
- **保留未决边界。** 600519、000333、300750 涉及实派与除息价格调整不等或复合事件，002594、002371、512480 涉及送转、拆分或缺独立历史前收。只有日常使用中反复阻断且能量化影响时才单立修复任务。不得为了增加样本数补造权益、按等根数代替日期覆盖或把末日双源证明外推到整窗。

#### 过程资料索引与保存约定

下列报告在本次核对时仅存在于本地 `docs/`，没有随 Git 分发。即使附件缺失，以上关键数字、代码版本和停止条件也能独立阅读。历史草案中的未来安排以较新的结项决定为准。

| 根据需要回查 | 本地文件或可追溯入口 |
| --- | --- |
| 选股候选、研判独立库与 AI 安全边界 | `usability-market-research-ai-plan-v2.md`，本节前的 Step 2–5 接口契约，`f537494 / dd66214 / 2697612` |
| 分钟来源、适配度、VWAP 样本漏斗及组合替代 | `intraday-archive-channel-check-20261219.md`、`intraday-t0-suitability-vwap-plan-v3.md`、`intraday-vwap-2b-root-cause-20261219.md`。旧报告中已删除的脚本从 `4435ffa` 查阅，无需恢复到工作树 |
| 路线 3 预设门槛、正式结果、12 只诊断、结项 | `route3-wave-oos-boll-hardening-plan-v2.md`、`route3-wave-evidence-20261219.md`、`route3-wave-coverage-root-cause-20261219.md`、`route3-closeout-recommendation-20261219.md`。结项记录在 `2a4642c` |
| 交叉评审及决策 | v2 第一节记录采纳情况，Stage 0 仅验证可用性。未确认的草案不列为待迁功能 |

**保留顺序**。优先保留不可还原的当时名单、采集日期和输入，再保留决策、反例、运行条件、版本与复算脚本。只留哈希不能恢复原数据，重新拉最新行情也不能复现旧截止日。以后每项研究收尾在此登记正式与探索样本、分母、收益与成本、失败原因、终止及重开条件。获准归档时逐份核对并按路径纳入本地版本控制。原始数据及含个人信息的导出独立备份，不混入代码提交。不要将未跟踪文件索引视为已完成备份。

## 六、改动追溯台账（2026-12-29 起转为 Node 24 单轨；历史 Rust 待迁条目保留归档）

> **使用规范**：2026-12-29 阶段 A 经用户确认正式冻结 Rust 版（`crates/` + `apps/server/`），保留历史条目供查阅，后续不再追加 Rust 待迁项，仅记录 Node 生效模式、契约与回退说明。

| 日期 | 本地 Commit | 改动摘要 | 涉及文件 | 契约影响（SQLite / config / API / 黄金夹具） | Rust 同步状态 |
| --- | --- | --- | --- | --- | --- |
| 2026-12-30 | 待提交（`feat(stage-c): upgrade market AI brief with ETF resonance evidence and decouple screener chart expiry`） | **阶段 C 体验优化（经 Codex 方案复核 + OCR 交叉审查并闭环 H1/H2/M1–M5）**：① **市场研判 AI（`market`）升级**：`AiInsights` 安全注入只读 `getRadar`/`readHistory`（`try/catch` 隔离不阻断冷启动，单次原子 `marketSnapshot` 同源产出 `latestBrief` 与完整公开字段 `briefRevision`），从固定 18 只公共 ETF 池按确定性 8 席配额（先保 `overextended`/`downtrend` 各 1 席再填共振/回踩）投影已核验 `R1..R8` 公开证据（封闭枚举、校验 `saved.valid` 并跳过 `<500` 根的 `archiveLimited` 降级项、`marketData.js` 在尚无达标长窗时保留调用方公共近窗回退、`asOf` 取全投影最新观察日并标 `finalized` 盘中/定稿、R-only 可独立生成），`PROMPT_VERSIONS.market` 升至 `2`（保 `notice` v1 字节等价），升级投研结构化 Prompt 并复用精细文本门禁（放行 `>`/`<`/换行，继续拦截 HTML 标签/链接/零宽符），前端 `formatEvidenceText` 支持 `R` 芯片，`intelSyncKey` 同步雷达公开版本并按 `briefRevision` 丢弃迟到旧 POST 防恢复失效研判；② **趋势选股有效期与看图解耦**：`src/screener.js` 新增休市日统一 `screenerPhase`（`stamp`/`until`/`verifiedResult` 同源），`uptrend` 分时段 TTL（盘中 5 分钟 + 逐分钟报价截断、午休跳过无效循环直达 13:00、盘前至 09:15、盘后/休市至 24:00，`sectors` 保持 30 秒不变）；前端 `screener.js` 幂等应用过期状态、按容器回收过期定时器并在健康轮询局部刷新加自选按钮状态，仅禁用 AI 点评、过期板块榜与兼容回测入口，保持 `uptrend` 与板块代表股看线 `[data-preview]` 与加自选 `[data-pick-watch]` 持续可用且过期行点看线直达图表页签；`dialogs.js` 拆分 `view.snapshotExpired` 与 `view.blocked`，修复旧 `view.timer` 传 `null` 误清屏问题，看图过程中跨过 TTL 画布不清屏不中断。回退说明：将 `PROMPT_VERSIONS.market` 恢复为 `1` 并还原 `src/screener.js` `uptrend` 60s 常量即可回退旧行为。 | `src/{aiInsights,main,llm,marketData,screener}.js`、`public/{app,dialogs,views/{shared,dashboard,screener}}.js`、`test/{stage-b-midlong,stage-c-ux-market-ai,screener}.test.js`、`docs/project-memory.md` | 不改 SQLite 表结构与 `config.json`；`GET /api/market/intel` 与 `POST /api/ai/market-brief` 增量返回公开 `briefRevision`、`market` 提示词版本升至 `2`（`notice` 仍为 `1`）；`/api/screener/uptrend` 延长分时段 `validUntil` 且维持 `verifiedResult` 严格校验；前端保持零内联样式 CSP；黄金夹具不变。 | 🧊 Rust 已冻结归档 |
| 2026-12-30 | 待提交（`feat(stage-b): add mid-long ETF radar, screener valuation/AI fixes, and review watchlist`） | **阶段 B（B1 + B2 + B2-AI + B3，经两轮 Codex 只读交叉评审收口）**：① 新增共享纯模块 `src/midLongTrend.js`（UTC 自然周/月 K 聚合、日/周/月白盒均线趋势、近2年/近1年区间高低位置尺、9 态互斥阶段与统一稳定排序比较器）；② **B1**：`collectDailyView` 支持安全 `fallbackLimit`（绝不缩小持仓吊灯 `required.limit`）与 `marketHistoryVersion`，`sectorRadar.js` 升级 500/260 窗口（旧短线模型保持 160 根不变）、绑定覆盖版本并动态派生 `resonanceWatch`，前端 `midLongMode` 展示白盒三周期雷达表与首页「行业 ETF 三周期观察」（兼容模式零破坏）；③ **B2**：东财 `STOCK_FIELDS` 增补 `f9,f23` 与腾讯 `peDynamic/pb` 零新增请求打通单源现期估值参考，新增默认关闭的可选估值筛选（`excludeLossMaking / maxPe / maxPb`，原始未舍入值比较与独立统计），复用 120 根日 K 输出 `weeklyTrend / matchedConditions` 与三态 `inHotIndustry`，并修复科创板 `688` 腾讯盘中 `volumeUnit='share'` 与历史日 K（手）混用导致量比放大 100 倍的既有缺陷（无批量勾选/同花顺导出/外链）；④ **B2-AI**：`aiInsights.js` 按用途隔离 `PROMPT_VERSIONS`（保 `market/notice` 存量指纹字节等价）、移除冗余 `secid`、不投喂 `bollV2Signal`、清洗并补齐公开字段与 B2 估值/周线，`llm.js` 拆分 `screener` 专属模板与无跨词误杀 HTML/零宽控制符门禁、严格单 `Qn` 校验并补分层脱敏失败诊断日志；⑤ **B3**：保持 `SNAPSHOT_VERSION = 5`，`dailyReview.js` 用严格前复权连续窗口 `adjustedContinuousBars` 构建 `opportunityWatch`（含升级首日有界一次雷达补查），`reviewPayload.js` 严禁外发 `targetBuyPrice / distToTargetBuyPct / note` 且对旧 v4/v5 归档省略 `opportunityWatch` 保字节等价，`llm.js` 盘后复盘增设「中长周期观察清单」小节（零新增盘中推送）。 | `src/{midLongTrend,marketData,sectorRadar,screener,screenerFactors,aiInsights,llm,dailyReview,reviewPayload,market/screenerSources}.js`、`public/{styles.css,views/{backtest,dashboard,screener,shared}.js}`、`test/{stage-b-midlong,step4-5-frontend}.test.js`、`docs/project-memory.md` | 不改 SQLite 表结构，保持 `SNAPSHOT_VERSION = 5` 与 `market/notice` 缓存指纹逐字节等价；`/api/screener/uptrend` 增量接受可选 `excludeLossMaking / maxPe / maxPb`；前端严格零内联样式 CSP；黄金夹具不变。 | 🧊 Rust 已冻结归档 |
| 2026-12-29 | `7e6ec15`（`refactor(stage-a): streamline to mid-long Node runtime`） | **阶段 A 软减法与中长周期收口（经 Codex 只读评审修改后放行）**：① 正式冻结 Rust 双轨，默认 `npm start` 强制进程内 `simple`（不实例化 Chrome 沙盒、Python 网关、`IntradayArchive` 与 `AutoBacktest`，零建 `finsoft-intraday.sqlite`；旧兼容需 `FINSOFT_COMPAT_LEGACY=1` 或 `compatLegacy: true`）；② 新增纯内存只读图表服务 `ReadOnlyChartService`（支持日 K 与当日只读简单分时，盘前/非交易日清晰空态、短内存缓存 3s/10s、不写库）；③ 新增 `HoldingAlertService`，运行时切断旧评分/做 T/Cron `plan-close` 自动汇总，自动推送收敛为 A 类持仓风控（手设止损/目标卖价/吊灯移动止盈，含大盘故障独立评估与同侧单次去重）、B 类持仓近 3 日高危公告（独立采集、`email_logs` 全表按通道跨重启去重、并发串行与失败退避）、C 类盘后复盘；④ 前端侧栏 6 页→4 页（市场与复盘 / 行业与选股 / 持仓与自选 / 系统设置）、局部安全保存设置（严禁整包回传 `intradayT0Targets`/保留期）、60s 轮询、去黑话、保留只读分时与 5A/5B/5C AI 能力。 | `src/{holdingAlerts,intradayChart,main,scanner,store,mailer,notifier,marketData,market/hithink}.js`、`public/{index.html,app.js,dialogs.js,views/{dashboard,screener,watchlist,settings}.js}`、`test/stage-a-midlong.test.js`、`AGENTS.md`、`docs/project-memory.md` | 不改 SQLite 表结构，不改写旧 `config.json`（保留回退能力）；`/api/state` 能力位新增 `midLongMode` 与 `intradayChartReadOnly`，关闭正常模式下 `intradayReplay`/`intradayT0`/`autoBacktest`；`email_logs` 复用 `kind=holding_risk`/`holding_notice` 全表检索；黄金夹具不变。 | 🧊 Rust 已冻结归档 |
| 2026-12-24 | `fix(console): reissue launch link from npm start terminal` | `npm start` 交互终端输入 `open` 回车重签一次性控制台链接（复用 `issueLaunchUrl`，旧链接作废，已有会话不轮换），启动时打印用法。401 与未授权页提示改为适用于终端与托盘两种启动方式。会话仍存 `sessionStorage`，不放宽鉴权。非 TTY（管道、计划任务）不读 stdin。 | `src/main.js`、`public/{api,app}.js`、`test/session-reissue.test.js` | 仅 401 `error` 文案变化（`code` 仍为 `session_required`）。SQLite、config、路由、静态白名单、黄金夹具不变。 | ⏳ 待迁至 Rust（`apps/server/src/main.rs` 仅启动时打印一次链接，需同样支持终端重签；`lib.rs:1627` 同步文案） |
| 2026-12-19 | 待提交 | 新增独立离线验收汇总与探索样本 D5 收益验证，临时模拟数据回归。 | `scripts/stage0-{offline,acceptance,returns}.mjs`、`test/stage0-offline.test.js`、`docs/project-memory.md` | 仅离线 JSON 输入和标准输出，生产 SQLite、配置、API、夹具和冻结任务不变。 | ✅ 无需迁 Rust（研究工具） |
| 2026-12-19 | `3d461d5` | 记录五日实盘验收前的交付范围、等待期准备和到期判据。 | `docs/project-memory.md` | 仅文档，生产契约与定时任务不变。 | ✅ 无需迁 Rust（文档） |
| 2026-12-19 | `cdf4a97` | 五日独立探索留样，修复临时证据漏票和探索处理挤占正式窗口，部署 runtime-v4。正式验收、生产逻辑、到期时间均不变。 | `scripts/probe-screener-stage0.mjs`、`scripts/run-screener-stage0-five-days.mjs`、`scripts/screener-stage0-samples.mjs`、`test/screener-stage0-samples.test.js`、`docs/project-memory.md` | 新增隔离研究 JSON，SQLite、配置、HTTP API、黄金夹具不变。 | ✅ 无需迁 Rust（探针） |
| 2026-12-19 | `39251c0` | 单次探测、五日独立验收和回归测试。发送前重验授权，首次限流即停，脱敏前计算四组交集。周末诊断不计正式收盘配对。 | `scripts/probe-screener-stage0.mjs`、`scripts/run-screener-stage0-five-days.mjs`、`test/screener-stage0.test.js`、`docs/project-memory.md` | 只读研究，限时系统任务，生产 SQLite、配置、API、调度、黄金夹具不变。 | ✅ 无需迁 Rust（探针） |
| 2026-12-19 | `2a4642c` | 用户确认路线 3 结项，Step 1 与 Step 2 交付通过，保留原实验的证据不足结论，暂停补采和 Step 3。 | `docs/project-memory.md` | 仅文档，既有产品迁移条目继续有效。 | ✅ 无需迁 Rust（结项记录） |
| 2026-12-19 | `a959201` | 路线 3 Step 2。按固定 24 只、60 日预热、350/150 日切分，比较四策略样本内冠军与等权分账户，并单独比较布林原版及两种入场过滤。按上一收盘状态计算分段风险，分母、证据门槛与三项通过条件固定。仅离线按需执行，默认临时目录，保留最新定稿双源信息及输入指纹。 | `src/backtester.js`（仅导出 `prepareDailyMarket`）、`scripts/eval-wave-strategies.mjs`、`test/route3-wave-oos.test.js` | SQLite 结构、配置、HTTP、生产信号、权重、黄金夹具均不变，无常驻任务。 | ✅ 无需迁 Rust（离线研究） |
| 2026-12-19 | `d014c34` | 路线 3 Step 1。自动体检与手动回测统一样本内选优，样本外诊断、绑定各自核验。新增自选与无偏好选股默认跟随全局，保留旧绑定。信号按归档窗口最早同日同向同策略事件计算分期限毛净表现。 | `src/{autoBacktest,backtestMetrics,backtester,rotationBacktester,main,store,scorecard}.js`、`public/{dialogs.js,styles.css,views/{backtest,screener,shared,signals,watchlist}.js}`、`test/{route3-wave-oos,screener}.test.js` | SQLite、配置、黄金夹具及轮动指标不变。`/api/state` 及健康态增加 `backtestOosBreakdown`、`scorecardAttribution` 能力位，体检与 `/api/backtest/run` 增加切分日期、天数、后段超额、回撤、卖出及跨界统计、持仓天数和诊断。`scorecard` 追加去重分组、费用假设与排除数，保留旧 500 条统计。 | ⏳ 待迁至 Rust |
| 2026-12-19 | 本提交（`chore(research): retire Batch 2B offline research scaffolding`） | **精准清理 Batch 2B 离线研究脚手架与计划任务，保留 Batch 1 适配度、Batch 2A 手工对比开关及 `4435ffa` 新浪 1440 根生产修复**：① 注销 4 个 Windows 定时任务（`FinancialSoft-VWAP-2B-{Open,Open-Retry,Archive,Archive-Retry}`）；② 删除 7 个纯 2B 脚本与测试（`scripts/{register-intraday-research.ps1,accept-intraday-vwap.mjs,intraday-research-{archive,etf,plan,store}.mjs}`、`test/intraday-research-pool.test.js`）、`artifacts/acceptance/` 缓存目录及 9 份过程草稿（保留 `docs/intraday-vwap-2b-root-cause-20261219.md` 作为冻结依据）；③ 从 `src/intradayReplayService.js` 移除仅 2B 使用的 `preparePairedSample`/`simulatePairedSample`/`pairedReplaySample`，从 `test/intraday-suitability-vwap.test.js` 移除 8 条 2B 用例。保留 `src/market/intradaySources.js` 新浪 `1440` 根容量修复与 `capabilities.intradayReplayVwap` 手工对照开关。 | `src/intradayReplayService.js`、`scripts/*`（删 6 项）、`test/intraday-research-pool.test.js`（删）、`test/intraday-suitability-vwap.test.js`、`docs/project-memory.md` | 仅移除内部离线验收脚本与未暴露至 HTTP 的配对辅助函数；生产 SQLite、config、HTTP API、前端能力位与黄金夹具均无变化。 | ✅ 无需迁 Rust（已清理） |
| 2026-12-19 | `4435ffa`（纯 2B 部分已清理） | **保留部分**：`src/market/intradaySources.js` 新浪 1m 多日请求提升至 `1440` 根（含超限回退 `1024`）及对应单测，`src/intradayStore.js` 导出 `minuteVersion` 常量。**已清理部分**：Batch 2B 离线 48 股研究库、4 个本机计划任务与多轮研究脚本（原 2B 第一至四轮条目合并归档，原因见 `docs/intraday-vwap-2b-root-cause-20261219.md`）。 | 保留：`src/market/intradaySources.js`、`src/intradayStore.js`、`test/intraday-minute.test.js`；已清理：2B 研究脚本与单测 | 生产 SQLite、config、HTTP API、实盘策略、黄金夹具不变。 | ⏳ 待迁至 Rust（仅迁新浪 `1440` 修复；2B 已清理不迁） |
| 2026-12-19 | `61b199a` | OCR 与独立红方复核 R1–R7。异常金额截断分时均价，受阻平仓午后重挂，跨窗口归档过期撤图，行业按相邻收盘重算并逐代码限次补缺，科创板补量跟随量值来源，适配度按发布失效。 | `src/{intradayResample,intradayReplay,intradayReplayService,intradayStore,intradaySuitability,store,sectorTrend,marketIntelService,marketIntelStore}.js`、`src/market/{history,intradaySources,research}.js`、`public/dialogs.js`、`test/{intraday-minute,intraday-replay,intraday-chart-ui,intraday-suitability-vwap,market-intel}.test.js` | 主库日线 JSON 增加可选 `volumeVendor`，派生库同花顺行业按收盘价计算收益。分时均价冲突返回 null，午前 690 槽出场受阻的模拟增加可选 `middayExitChecked`，仅淘汰受影响旧缓存。无表结构、配置、路由或黄金夹具变化。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `5ab7dbd` | Batch 2A。保护 5D 默认指纹（`protectedKey`），历史对照新增逐分钟金额核验、半场拐头、双向净差校验、局部极值止损、分项统计（`byTriggerSource`）及抽屉默认关闭的手工对比开关。 | `src/{intradayReplay,intradayReplayService,intradayStore,main}.js`、`public/{api.js,dialogs.js,styles.css}`、`test/intraday-suitability-vwap.test.js` | 单日与统计接口新增可选 `vwapReversion`，新增能力位 `intradayReplayVwap` 和读后诊断，派生缓存保留规则调整。无表结构、配置、黄金夹具变更。 | ⏳ 待迁至 Rust（仅迁 `protectedKey`/`byTriggerSource`；可选 VWAP 分支保留供手工对比，Rust 可不迁） |
| 2026-12-18 | `86a3117` | Batch 1。按未复权日线和已核验前收统计滚动振幅与同窗流动性，使用 proof.version 隔离历史缓存，动态核验报价、换手及实际费用。腾讯精确额仅作诊断，不覆盖原成交额。自选、持仓及抽屉展示只读试算。 | `src/{main,intradayT0,intradaySuitability,marketData}.js`、`public/{views/watchlist.js,dialogs.js,styles.css}`、`test/intraday-suitability-vwap.test.js` | 两种 `/api/state` 新增 `capabilities.intradayT0Suitability` 和 `watchlist[].t0Suitability`，信号 `intradayEvidence` v1 追加可选原价振幅与报价均价诊断。无表结构、配置和黄金夹具变更。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `17a5344` | **同花顺启用时股票除权权益明细补拉自愈 + 新浪 1m 尾盘集合竞价空槽自动补齐**：① `src/market/history.js` 新增 `unexplainedExRightBreakCount`，在 `MarketHistory.collect` `consider()` 中对存在未解释除权跳变的个股禁止在无权益明细的 `hithink` 早停，继续选用带 `exRightPreviousDate`/`exRightDistribution` 的腾讯前复权（同覆盖/达标长度下更少未解释断点胜出），同时 `#read` 对旧库无 `exRightCheckedAt` 且含未解释断点的非腾讯股票快照在常规读取时自动自愈升级并递增 `priceRevision`，解决启用同花顺后分红股（如中国人保 `31/150` 回测停在 `2026-07-30`、华测导航 `20/150`）被强行截断的问题；② `src/market/intradaySources.js` `parseMinuteDays` 在新浪 1m 同时真实返回 `14:57` 与 `15:00` 时，按交易所收盘集合竞价规则以零量平价自动补齐缺失的 `14:58`/`14:59` 槽位（盘中未到 15:00 或缺 `14:57` 严禁伪造），使东财断连退回新浪后仍可收齐 240/240 根完成日线对账定稿。补充回归用例（`test/hithink-api.test.js`、`test/intraday-minute.test.js`）。 | `src/market/{history,intradaySources}.js`、`test/{hithink-api,intraday-minute}.test.js`、`docs/project-memory.md` | 日线快照 JSON 新增可选内部字段 `exRightCheckedAt`（旧库兼容）；零 SQLite 表结构、config、HTTP 契约、静态白名单与黄金夹具变更 | ⏳ 待迁至 Rust |
| 2026-12-18 | `419ac5b` | **分时图 X 轴右偏、成交量柱全红及非持仓股/腾讯昨收缺失修复**：① `public/components/klineChart.js` 在 `timeline` 模式改用独立隐藏价格轴（`timeline-anchor`）的可见透明首尾锚点（`09:31`/`15:00`），彻底修复 `prevClose` 为空时 `lightweight-charts` 将上午 120 根分时右对齐至右半屏、左半屏全白的缺陷；② 修复分时量柱 `b.close >= (b.open ?? base)` 在 `base === null` 时恒为红柱的缺陷，改为按当前分钟收盘对比上一有效分钟收盘（首分钟回退昨收/开盘，平盘沿用上柱方向或中性灰）红绿着色，并在有昨收时于读数栏追加涨跌幅；③ `src/intradayStore.js` `minuteContext` 允许非持仓自选股在有效未暂停扫描快照下回退读取 `levels.quotePrevClose`；④ `src/market/intradaySources.js` 腾讯 `mkline` 在 `qt[2]` 代码与 `qt[30]` 交易日双重匹配时提取 `qt[4]` 昨收。补充后端与 Chrome 像素级回归用例（`test/intraday-chart-ui.test.js`）。 | `public/components/klineChart.js`、`src/{intradayStore,market/intradaySources}.js`、`test/intraday-chart-ui.test.js`、`docs/project-memory.md` | 前端分时图渲染修复 + 后端昨收证据补齐；零 SQLite 表结构、config、HTTP 契约、静态白名单与黄金夹具变更 | ⏳ 待迁至 Rust |
| 2026-12-18 | `4c80f7e` | **分钟 K 线午休收口补刷、跨槽缓存与断连防降级修复（经独立红方评审通过）**：① `src/intradayArchive.js` `#recentCharts` 记录采集时应有末槽 `slotMinute`（`expectedLastSlot`），跨过新分钟槽（如 `11:29:55 → 11:30:01`）立刻穿透复用，滞后（`behind`）态缩短冷却至 3s（正常态保持 10s），防盘中 `forming` 穿透引发三源风暴；② `src/intradayStore.js` `saveDayBars` 增加同跨度非定稿质量不降级保护，严禁腾讯抽样源覆盖非抽样 `forming` 柱，亦阻止新浪无 `preClose` 同跨度降级抹掉东财昨收/百分比轴/R-Breaker；③ `src/market/intradaySources.js` `#read` 对东财快速 `UND_ERR_SOCKET`/`ECONNRESET`/`EPIPE`（`<2s`、`!signal.aborted`）增加 1 次 150ms 短重试（不重试 HTTP 4xx/5xx 或超时）；④ `public/dialogs.js` 新增 `midday_close`（11:31 午休进入自动收口补刷）、`pendingPhaseRefresh` 防在途 `controller` 吞阶段切换、以及 `midday_close`/`closing` 滞后有界 2 次退避补刷（15s/30s 后停止，四处时机清零）。补充 4 组单测与 Chrome E2E（`test/intraday-chart-ui.test.js`）。 | `src/{intradayArchive,intradayStore,market/intradaySources}.js`、`public/dialogs.js`、`test/intraday-chart-ui.test.js`、`docs/project-memory.md` | 仅改进 Node 分钟采集/缓存与共享前端图表刷新状态机；零 SQLite 表结构、config、HTTP 契约、静态白名单与黄金夹具变更 | ⏳ 待迁至 Rust |
| 2026-12-18 | `0c79edc` | **界面减负（纯前端）**：① 移除侧边栏「代码快查」表单（`#quick-chart`），保留指数卡、快讯证券标签、选股预览与自选/持仓行进入分时图抽屉；② 移除「市场研判」首页「待处理预警」区块（`#dashboard-todos`），预警与持仓操作集中收口到「持仓管理」与「自选股」页。同步更新受影响浏览器 E2E 用例并通过 70/70 回归。 | `public/{index.html,app.js,styles.css,views/dashboard.js}`、`test/{intraday-chart-ui,intraday-replay,step1-ux-refactor,step2-3-frontend,step4-5-frontend,strategy-migration,ui-polish}.test.js`、`docs/project-memory.md` | 纯前端 `public/` 精简，零新增静态路径、零内联 `style=`；SQLite、config、后端 API 与黄金夹具无变更 | ✅ 已对齐（共享 `public/`） |
| 2026-12-18 | `d767ae4` | **v2 Step 4–5 纯前端对接（市场研判首页 + AI 研判/排雷/点评 + 复盘增强展示）**：① 首页全面升级为「市场研判」（侧栏导航同步更新）：顶部紧凑预警条（无告警收起为单行绿条，有待办直显 P1–P4 快捷动作）、首屏三栏 `pulse-grid`（大盘情绪/HMM/SVG 广度条/6 日完整收盘量能对比、可点击打开分时图的 2×2 核心宽基指数卡、纯 SVG 近 10 日量能与情绪折线图）、行业 1/3/5 日连续强弱双榜（区分 `vendor_close` 单源研究收盘与缺日提示，不凑满 8 个、缺失留 `—`，点击精准携带 `source+boardType+code` 下钻选股中心且原源不可用时不跨源替换同名行业）、财经快讯流（默认只读本地缓存、支持自选关联勾选与 IME 安全搜索、独立刷新按钮与 429 冷却保缓存）；8 秒健康轮询保态（焦点/筛选/窗口均不丢失，零自动 AI 请求）；② 接入三项 AI 辅助研判卡片（紫色 `--ai` 语义区分确定性量化动作，纯文本防 XSS）：5A 市场研判摘要（`POST /api/ai/market-brief`，回填 `M/S/N` 真实证据芯片）、5B 股票详情抽屉公告与基本面 AI 排雷（`POST /api/market/news/refresh` 先同步近 30 日公告 → 再 `POST /api/ai/notice-audit`，明示 `financialStatus` 覆盖与 `no_notices` 不调模型口径，ETF 自动隐藏）、5C 选股中心已双源核验前 10 AI 点评（严格传 `resultId + codes`，参考区禁标，409 过期自动锁死）；③ 盘后复盘卡片明示 5D 近 5 日行业强弱榜与近 60 个交易日历史模拟做 T 缓存摘要冻结口径。补充单测与三视口浅深主题浏览器 E2E（`test/step4-5-frontend.test.js`）。 | `public/{api,app,dialogs,index.html,styles.css}`、`public/views/{shared,dashboard,screener}.js`、`test/step4-5-frontend.test.js`、`docs/project-memory.md` | 纯前端 `public/` 既有文件对接 Step 4–5 契约，零新增静态路径（对齐 `apps/server/src/assets.rs`），零内联 `style=`；旧/Rust 后端按 `capabilities` 隐藏新入口且零 `/api/market/intel` 请求；SQLite、config、后端代码与黄金夹具无变更 | ✅ 已对齐（共享 `public/`，按能力位隐藏，零新增静态路径） |
| 2026-12-18 | `2697612` | **v2 Step 5 纯后端**。5A 公开资料摘要、5B 本地公告排雷和已授权指标、5C 限有效已双源核验区点评。引用回填、并发合并、超时取消、凭证与配置重验。5D 冻结行业强弱榜与已核验分钟缓存摘要，停止发送前次报告全文。 | `src/{aiInsights,llm,main,screener,market/research,marketIntelService,marketIntelStore,dailyReview,reviewPayload,intradayReplayService,intradayStore}.js`、`test/{ai-insights,screener,intraday-replay,p3-daily-review-ui}.test.js` | 独立研判库新增 `ai_insights_cache`，新增三条 AI POST、运行态与能力位、`resultId` 和可选复盘字段，详见上方对接契约。主库、配置和黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `dd66214` | **v2 Step 4 纯后端**。主库接受且未暂停的大盘观测派生、同花顺行业收盘补采（每批 10）与东财带日期样本降级，按交易日连续计算 1/3/5 日榜及六日量能。快讯与公告分页、归属日期、限频和失败留存，读取与采集分离。 | `src/{marketIntelStore,marketIntelService,sectorTrend,market/research,scanner,main}.js`、`test/{intel-fixture,market-intel.test}.js` | 新增独立 `finsoft-intel.sqlite` 五张表，新增 `/api/market/intel`、`/api/market/news/refresh` 及静态能力与运行状态。主库、配置与黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `f682d83` | **v2 Step 2–3 纯前端对接**：① 选股中心升级同花顺优先自动文案、展示 `actualSource`/`missingChannels` 及 `requestedSort → effectiveSort` 排序回退，同花顺 `pct_only` 严格不展示虚构综合强度列，腾讯 PT 板块按 `drilldownSupported && capabilities.screenerTencentMembers` 开放下钻并展示 `sampleLabel`（严禁展示行业上涨占比）；主升浪严格分区隔离 `verifiedItems` 与 `referenceItems`（参考区禁标双源/布林共振），展示 `conflictCount`、前 8 强势行业徽标、6.5s/15s 预算提示、`channelStats` 分通道统计表与 502 `quoteDiagnostics` 诊断；② 设置页按 `capabilities.intradayRetentionDays` 开放 365 天分钟归档保留期配置与归档状态摘要，未改动保留期保存其他设置时省略新字段避免误触 409，首次开启与缩短天数强制走 `GET /api/intraday/retention-preview` 影响确认弹窗（明示受影响持仓数与不可恢复警示，支持 `409 retention_preview_changed` 自动重拉预览重试及 `503 retention_unavailable` 友好提示），已开启延长天数直存；③ 侧栏底部新增 `#archive-pulse` 归档覆盖提示，个股图表抽屉新增 `[data-market-coverage]` 单标归档覆盖与默认 60/上限 120 交易日统计口径披露，遇 `410 intraday_expired` 保持历史日期选择、提供日 K 切换并自动拉取 `/api/intraday/replay` 展示超期日独立留存的做 T 观察记录。补充单测与 Chrome E2E（`test/step2-3-frontend.test.js`）。 | `public/{api,app,dialogs,index.html,styles.css}`、`public/views/{screener,settings}.js`、`test/step2-3-frontend.test.js`、`docs/project-memory.md` | 纯前端 `public/` 既有文件对接 Step 2–3 后端契约，零新增静态路径（对齐 `apps/server/src/assets.rs`），零内联 `style=`；旧端按 `capabilities` 隐藏新入口且不提交新设置字段；SQLite、config、后端代码与黄金夹具无变更 | ✅ 已对齐（共享 `public/`，按能力位隐藏，零新增静态路径） |
| 2026-12-18 | `f3f3544` | **v2 Step 3 纯后端**。分钟归档全标的按上海自然日保留，含今天。首次开启及缩短期限需确认影响范围。启动、跨日、改期限独立分批清理五表，含持仓及跨域孤立证据，锁冲突快退重试。独立观察事件不删。采集与回放统计窗口不变。 | `src/{store,main,intradayArchive,intradayStore,intradayChart,intradayReplayService}.js`、`test/intraday-{minute,replay,retention}.test.js` | 配置增加 `intradayMinuteRetentionDays`（30..1095，默认 365）和 `intradayRetentionConfirmed`（默认 false），不参与决策版本。新增预览接口、预览凭证、覆盖范围及 `capabilities.intradayRetentionDays`。旧端省略新键，SQLite 表结构、主库与黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `f537494` | **v2 Step 2 纯后端**。自动同花顺优先，腾讯 PT 下钻仅标涨幅样本。前八行业按证券身份轮询取 180 只，与东财有效报价或腾讯两榜合并，新浪名单末级兜底。共同 6.5 秒预算，逐股补价保留验证、超时和缺价诊断。已核验与参考仍以独立原价票判定。 | `src/main.js`、`src/screener.js`、`src/screenerFactors.js`、`src/market/screener{Boards,Sources}.js`、`test/screener.test.js` | 新增能力 `screenerTencentMembers`、`screenerChannelStats`，板块来源、PT 参数、候选通道、核验计数与报价诊断字段。SQLite、配置和黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `dc9bb07` | **v2 Step 1（纯前端交互减负与信息架构收拢）**：① 「自选股」全池视图展示 `holding`/`sold_watch`/`flat`（平铺展示待接回、新增 `仅观察`/`持仓中`/`待接回` 胶囊与状态徽标），新建重复添加按完整证券身份自动定位高亮（覆盖同窗及跨窗并发 `409 watch_already_exists`，不影响编辑与记一笔）；② 「策略回测」收口为单层扁平 4 标签（`单标回测`/`批量矩阵`/`ETF 轮动回测`/`信号与胜率`），移除嵌套子 Tab、移除重复 `#btn-st-scan` 扫盘按钮、Node 模式轮动页改提供直达选股中心雷达入口（保留原生模式雷达降级）、将「校验并重建本地日 K」收起至排障折叠区（存在日线争议/待核验时自动展开）；③ 将短线 8 项数学因子迁入统一右侧详情抽屉折叠面板（轮询保态，离线/暂停/停用/无信号/换标立即清空并说明原因）；④ 侧栏连接状态升级四态灯（正常/部分异常/尚未扫描/离线，非健康态不亮绿灯）。补充单测与三视口浅深主题浏览器 E2E（`test/step1-ux-refactor.test.js`）。 | `public/{index.html,styles.css,app.js,dialogs.js}`、`public/views/{shared,watchlist,backtest,dashboard}.js`、`test/{step1-ux-refactor,review-regressions,ui-matrix}.test.js`、`docs/project-memory.md` | 纯前端 `public/` 既有文件更新，零新增静态路径（已校验对齐 `apps/server/src/assets.rs`），零内联 `style=`；新建自选仅在非原生端补传既有 `createOnly: true`；SQLite、config、后端 API、黄金夹具无变更 | ✅ 已对齐（共享 `public/`，零新增静态路径） |
| 2026-12-18 | `74f1faa` | v2 Step 0.2。同花顺只读探针仅用会话 `HITHINK_FINANCE_API_KEY`，运行 `node scripts/probe-hithink-research.mjs`。抽查 `.TI` 单标与 3/10/11 只批次的身份、交易日覆盖、缺行和限流。快讯与公告按原始游标最多各 8 页，记录覆盖与更正样本。区分财务指标权限、方案估值路径与官方估值快照路径，未实测的能力不作可用承诺。 | `scripts/probe-hithink-research.mjs`、`test/probe-hithink-research.test.js` | 只输出脱敏摘要，不读取生产目录，不写库。SQLite、config、应用 API 和黄金夹具不变。退出码 0 表示探测项已确认（可含未授权），1 表示覆盖不足或异常，2 表示缺有效 Key。 | ⏳ 待迁至 Rust（独立探针，运行时无改动） |
| 2026-12-18 | `02ea16c` | 分钟 OCR 第二轮 R1–R5。名称证据随整日写入在同一事务合并，复用分钟时重算前收和限价，旧证明复验冲突单独记录。最新长周期缺首柱时退避刷新，最新图遇 `chart_changed` 自动重选一次。 | `src/intradayStore.js`、`src/intradayArchive.js`、`public/dialogs.js`、`test/intraday-{minute,replay,chart-ui}.test.js` | 分钟派生库复用名称表，`evidence` 增加可选 `sourcePrevClose`，旧档不把已合并前收当成源证据。主库、配置、API 结构与黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `02ea16c` | 分钟回放按日、按域验证股票名称，已知价格冲突阻断历史补证。指数分时禁用成交均价，开盘观察按收柱落点，R-Breaker 共用半档容差。按成功结果短时复用，图表按上海交易时段刷新。 | `src/intraday{Archive,Chart,ReplayService,Resample,Store}.js`、`src/market/intradaySources.js`、`src/scanner.js`、`public/components/klineChart.js`、`public/dialogs.js`、`test/intraday-*.test.js` | 仅分钟派生库增加 `intraday_observed_names`，旧证明指纹需重验。API 补充跳过原因，指数 VWAP 为空。主库、config、黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `13859f0` | **分钟 K 线三阶段 OCR 与独立复核**。修复北交所历史日线取证、日线修订后补档、分钟指纹与时效、前收及未收柱图层、ETF 昨仓数量与锁板判定、重启事件原价及同向通知覆盖。详见 [复核报告](intraday-ocr-review-20261218.md)。 | `src/{intradayArchive,intradayStore,intradayResample,intradayChart,intradayReplay,intradayReplayService,scanner,market/intradaySources}.js`、`public/{dialogs,components/klineChart}.js`、`test/intraday-{minute,chart-ui,replay}.test.js` | 仅派生库 `intraday_t0_events` 增加可空 `quoteObservedAt`，旧记录按上海分钟恢复。图表返回 `behind`、`referenceReady`，待核验前收和限价可为空。主库、配置、黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-18 | `5b5c4b4` | **分钟 K 线 Step 3**。逐分钟因果做 T 回放、历史分时标点与逐笔胜率联动。盘前除权证据、T−1 窗口与日线双源证明分开核验，已核验日才缓存。实盘连续命中跨重启去重，独立推送和波段覆盖分别记录。锁板计失败，缺成交证据单列未决。详见 [验收说明](intraday-replay-step3.md)。 | `src/{main,scanner,intradayReplay,intradayReplayService,intradayStore,intradayChart,intradayT0,intradayLegs}.js`、`public/{api.js,dialogs.js,styles.css,components/klineChart.js}`、`test/intraday-replay.test.js` | 新增 `GET /api/intraday/{replay,stats}`、`capabilities.intradayReplay`、图表 `minuteVersion`。派生库新增 `intraday_open_reference` 与事件索引，使用已有事件、缓存表。旧端无标志隐藏控件。主库、配置、静态路径、黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-17 | `f81699f` | **分钟 K 线 Step 2**。全局代码快查、抽屉图表、上海分时双轴、分钟/日 K、日线点击钻取与归档快翻。图表独立于健康轮询，隐藏/离线/关闭中止请求。非自选日线只读，15/30/60 分归档不足 30 日时整段展示单源原价并标识，禁止混拼和写入分钟库。盘中按可核验前收衔接历史。历史做 T 标点与统计留待 Step 3。 | `src/{main,intradayChart,intradayStore,intradayArchive,market/intradaySources}.js`、`public/{index.html,styles.css,app.js,api.js,dialogs.js,components/klineChart.js,views/shared.js,views/watchlist.js}`、`test/intraday-chart-ui.test.js` | 新增 `GET /api/intraday/chart` 与 `capabilities.intradayCharts`，派生库 evidence 增加显示名及前收来源标志。旧端无能力标志隐藏入口。无新增静态路径，主库结构、config、黄金夹具不变。 | ⏳ 待迁至 Rust |
| 2026-12-17 | `32dafaf` | **分钟 K 线 Step 1**。直连东财、新浪、腾讯，分交易日选源，15:12 后串行补最近五个已收盘日，归档任务跟随调度启停。主库只证明末日，往日按原价日柱逐日双源取证。缺槽或抽样日仅供展示。切域、日历变化、量价争议时撤销可用性。复用日线仿射系数合成多周期。实测东财五日窗口较早日期可能整日开盘为零，拒收并换源，不承诺冷启动五日均可回放。 | `src/{intradayArchive,intradayStore,intradayResample,main,store,backtester}.js`、`src/market/{intradaySources,replay}.js`、`test/intraday-minute.test.js` | 新增独立 `finsoft-intraday.sqlite`，分钟与逐日证明独立存储，预留连续事件和回放缓存表。主库结构、配置、HTTP、共享前端及黄金夹具不变。本阶段不启用分钟交易或实盘事件落库。 | ⏳ 待迁至 Rust |
| 2026-12-17 | *(本次提交)* | **纯前端 UI 优化 OCR 审查 5 项修复**：① 重构深色主题配色为语义 CSS 变量，消除 `:root[data-theme="dark"] .badge/.regime-box/.small:hover` 权重覆盖导致买卖/预警徽章及 HMM 状态框全灰的问题，修正 `.subtab-btn:hover` 白底白字并提升 `.badge.strong_buy/.strong_sell` 与 `.small.danger:hover` 深色对比度；② 持仓/自选搜索框改为局部刷新 `#ledger-tables-root` 并监听 `compositionstart/compositionend` 与延迟轮询重绘，彻底解决中文输入法（IME）组词被打断、空格被吞及 8 秒轮询失焦问题；③ 今日驾驶舱 P1（持仓卖点/吊灯退出）快捷入口默认预选 `reduce`/`close`（原生旧端改打开 `sold_watch` 标记卖出），消除反向误记加仓风险；④ 选股中心「刷新板块」强制刷新清空 `state.screenBoard`，防止左侧残留旧选中高亮；⑤ `renderPriceSafetyRuler` 仅在无 `effectiveDefense` 且 `chandelierProtection.status === 'active'` 时回退 `chandelierStop`，并支持回退有效次要即时防线 `def.immediate`。补充全部 5 项单测与 Chrome E2E 回归。 | `public/{styles.css,app.js,dialogs.js}`、`public/views/{watchlist,dashboard,screener,shared}.js`、`test/ui-polish.test.js`、`docs/project-memory.md` | 纯前端 `public/` 既有文件修复，零新增静态路径；SQLite、config、后端 API、黄金夹具均无变更 | ✅ 已对齐（共享 `public/`，零新增静态路径） |
| 2026-12-17 | `a487e9f` | **7 项纯前端 UI 易用性与深色终端体验升级（零后端改动、零新增静态文件、严格零内联样式 CSP）**：① 桌面端右侧滑出个股详情抽屉（`#editor.stock-drawer`，顶部现价/浮盈 Hero + 纯 SVG 持仓价位安全垫标尺 + 卡片分区，完整兼容 V3.1 做 T 面板）；② 持仓/自选账本减噪（左侧 3px 风险色条、Hero 现价/浮盈 + 紧凑两列元信息网格、防线临近分级高亮、前端即时搜索框、整行点击开抽屉）；③ 选股中心宽屏左右分栏（`>=1100px` 44%/56%、CSS `:empty::before` 占位、当前板块高亮、布林 2.0 绿徽章 + `<progress>` 评分条、`仅看布林 2.0 共振` 外提与实时阈值摘要）；④ 今日驾驶舱单行紧凑指数条、移除冗余选股入口、P1/P3 待办行增设「记一笔 / 我买了」快捷入口；⑤ 区分普通禁用光标（`not-allowed`）与进行中光标（`aria-busy="true"` -> `wait`）并补齐纯 CSS 骨架屏；⑥ 侧栏扫描脉冲状态灯（`#scan-pulse`）；⑦ 深色金融终端主题切换（浅色/深色/跟随系统，`localStorage` 持久化 + `lightweight-charts` K 线实时换肤）。新增单测与 Chrome E2E 回归（`test/ui-polish.test.js`）。 | `public/{index.html,styles.css,app.js,dialogs.js}`、`public/components/klineChart.js`、`public/views/{shared,watchlist,dashboard,screener}.js`、`test/ui-polish.test.js`、`docs/project-memory.md` | 纯前端 `public/` 既有文件更新，零新增静态路径（兼容 Rust `apps/server/src/assets.rs` 白名单）；SQLite、config、后端 API、黄金夹具均无变更 | ✅ 已对齐（共享 `public/`，零新增静态路径） |
| 2026-12-17 | `347829f` | **V3.1 v2 OCR 审查 4 项修复**：① 同向波段送达时同步标记当次做 T 连续命中已被覆盖（不扣做 T 日预算），防 30 秒下轮扫盘补发重复提醒；② 已卖后盯买回（`backAction = t_buy`）在剩余份额 T+1 锁仓时放开卖仓锁限制，同时保留跌破锁仓硬止损/吊灯保护线硬拦截；③ 午休/盘后或暂停态在存在当日已核验涨跌停边界时保留静态保本价与 +0.8% 目标试算（严格保持 `netSpreadPct` / `inTargetZone` 为 `null`，`off` 态不试算）；④ `FinancialStore.saveSettings` 对 `intradayT0AlertBudget` 做字段级合并并继续拒绝非法类型。 | `src/{scanner,intradayT0,intradayLegs,store}.js`、`public/dialogs.js`、`test/intraday-t0-core.test.js`、`docs/project-memory.md` | 仅细化 Node 内部通知覆盖、锁仓买回门禁及暂停态静态试算字段（`breakevenBackPrice` / `targetBackPrice` 可在暂停态返回，实时价差与到区仍为 `null`）；SQLite 结构、config、黄金夹具与 `api-contract.md` 无变更 | ⏳ 待迁至 Rust |
| 2026-12-17 | `73a9a4c` | **V3.1 v2 底仓做 T · A–C**。同口径证据、双 HMM 资格、双触/中轴/费用过滤、锁仓与防线优先。波段和日内分开发送，连续命中按事件预占预算、部分失败按渠道补发，切域保留当日成功次数。详情可覆盖策略和手工跟踪半边，按股数、方向和交易成本试算保本与净差 0.8% 目标，跟踪仅本进程当日有效，不记账，不自动提醒回接（D 延期）。 | `src/{intradayT0,intradayLegs,scanner,main,store,notifier,mailer}.js`、`public/{api,dialogs,views/{shared,settings,watchlist,dashboard}}.js`、`public/styles.css`、`test/{intraday-t0-core,auto-backtest-ux}.test.js`、`docs/project-memory.md` | SQLite 结构、黄金夹具、api-contract.md 不变。信号 JSON 扩展 intradayEvidence 和 marketRegimeBars，旧信号需重扫。config 新增可选 intradayT0DefaultPolicy、intradayT0Targets、intradayT0AlertBudget。state 与 health 新增 coreIntradayT0 能力及跟踪状态，Node 新增 POST /api/intraday-t0/{policy,leg,leg/clear}。旧端/Rust 不执行新策略，前端按能力隐藏，不能依赖旧端执行 off 或预算限制。 | ⏳ 待迁至 Rust |
| 2026-12-17 | `0075126` | **易用性 v3 · 八项复核修复（v7 包）**。登记成交复验最近定稿与日历。锁仓保留策略防线，收盘吊灯已触发时优先展示，复核态保留原因。日内事件对照及通知按实时资格和通道隔离。选股过期幂等、主升浪按需采集、共享请求在最后一个用户退出时取消。已停用监控支持只读回测与记账，成交表单固定最新详情日期。 | `src/{analyzer,main,scanner,screener,store}.js`、`public/{app,dialogs,views/{backtest,screener,shared}}.js`、`test/{auto-backtest-ux,p1-atr-chart,screener}.test.js`、`docs/project-memory.md` | Node 原有接口收紧成交、价差与绑定资格。effectiveDefense 可选 immediate 保留次要即时防线。SQLite 结构、config、api-contract.md、黄金夹具不变 | ⏳ 待迁至 Rust |
| 2026-12-17 | `c273e85` | **易用性 v3 · C+D**。自动体检只读本地双源定稿的最新连续段，按完整输入版本缓存，争议实时撤下。抽屉主动回测绑定原 ID 和决策版本。复用既有计划验准，独立做 T 通知默认关闭，逐渠道冷却与退避。 | `src/{autoBacktest,main,store,scanner,marketData,market/history,market/replay}.js`、`public/{api,app,dialogs,styles,views/{settings,signals,watchlist}}`、`test/{auto-backtest-ux,screener}.test.js`、`docs/project-memory.md` | Node 扩展 state/health（studyId、体检代次、验准状态）、回测与绑定的可选原身份字段，config 新增 alertOnIntradayT0。SQLite 结构、黄金夹具和 api-contract.md 不变 | ⏳ 待迁至 Rust |
| 2026-12-17 | `738f896` | **易用性 v3 · A+B**。四列持仓、按需选股与详情、设置分组、信号过滤。当日成交按原日期、版本、预填及可卖量复算，保留账本校正。输出生效防线，盘中同半场做 T 观察与独立事件，不修改波段动作。 | `src/{main,store,analyzer,scanner,screener,shortTermEngine,mailer,notifier}.js`、`public/{app,dialogs,format,styles,views/*}`、`test/{auto-backtest-ux,p1-atr-chart,p3-daily-review-ui,review-regressions,screener,ui-matrix}.test.js` | Node 扩展 state/health、选股上下文及 position 可选成交分支。旧端保留校正，未修改 SQLite 结构、配置、黄金夹具或契约文件 | ⏳ 待迁至 Rust |
| 2026-12-17 | *(本次提交)* | **选股中心高可用 v2 · 阶段 3**。用已配置的同花顺端点完成只读验证，行业 320、概念 390、快照批次实测 100 只、最大成分样本 1069，未核实管理台扣量。按来源选择东财综合榜、同花顺涨幅榜或腾讯分类。独立目录缓存与批次时效核验，成分用腾讯实时报价判定资格，缺报价保留目录，换 Key 终止旧请求。 | `src/market/{hithink,screenerBoards,screenerSources}.js`、`src/screener.js`、`public/views/screener.js`、`test/screener.test.js`、`docs/project-memory.md` | Node `GET /api/screener/sectors` 新增 `source`、排名方式及覆盖数据，`GET /api/screener/sector-stocks` 支持 `source=hithink` 配 `.TI` 代码并返回目录和估算广度。旧 BK 请求兼容。SQLite、配置、黄金夹具无变更 | ⏳ 待迁至 Rust |
| 2026-12-17 | `2ca9f3d` | **选股中心高可用 v2 · 阶段 1A 探针、1B 与 2**。只读探测脚本已就绪，同花顺板块正式接入待鉴权实测与用量核对。按独立有效原价票补证、保留缺量价格反证，换 Key 取消。东财逐页判定，主升浪无有效页且无冲突时改取新浪成交额样本与腾讯分批报价。按交易时钟撤下旧结果。 | `scripts/probe-hithink-screener.mjs`、`src/market/{hithink,screenerSources,sources}.js`、`src/{screener,screenerFactors}.js`、`public/views/screener.js`、`test/screener.test.js`、`docs/project-memory.md` | Node 选股接口扩展缺页与覆盖统计、候选范围及硬门槛缺证信息。SQLite、配置和黄金夹具无变更 | ⏳ 待迁至 Rust |
| 2026-12-17 | `03303c7` | **易用性重构与选股中心 v4 · Node Step 2**。今日驾驶舱按持仓卖点、持仓异常、观察买点、观察异常去重，保留独立吊灯退出。15:00 前移盘后复盘，15:05 日线定稿规则不变。六个主入口和研究、设置子页共用草稿与时效保护，折叠专业指标。ETF 雷达按有效观测及上海交易时段区分竞价与其他失败。 | `public/{app.js,index.html,styles.css}`、`public/views/{dashboard,shared,watchlist}.js`、`src/{marketData,sectorRadar,tradingClock}.js`、`test/{dashboard,data-simple,market-gateway,review-regressions,screener,strategy-migration,ui-matrix}.test.js`、`docs/project-memory.md` | 仅 Node 内部 `collectDailyView` 增加 `skipReason`，雷达失败提示更细。HTTP 契约、SQLite、配置、黄金夹具无变更 | ⏳ 待迁至 Rust |
| 2026-12-17 | `9090cab` | **易用性重构与选股中心 v4 · Node Step 1**。拆分持仓管理、自选观察与选股中心。板块代表股与沪深强势股只读筛选，基准、日历和配置版本绑定缓存，双源原价及前复权窗口核验后才公开布林共振。低优先级批量日线可取消，保护正式扫描并发与长窗。保留原生端 ETF 完整榜与旧编辑请求。 | `src/main.js`、`src/screener*.js`、`src/market/{screenerSources,sources,hithink}.js`、`src/{priceBasis,tradingClock}.js`、`public/{api,app,dialogs}.js`、`public/index.html`、`public/styles.css`、`public/views/{screener,watchlist,backtest,dashboard}.js`、`test/{screener,review-regressions,strategy-migration,ui-matrix}.test.js`、`docs/project-memory.md` | 新增 `GET /api/screener/sectors`、`GET /api/screener/sector-stocks`、`POST /api/screener/uptrend`。`/api/watchlist/save` 支持省略保留、价格显式清空与 `createOnly` 重复时返回 409 和 `existingStatus`。SQLite 表结构、配置与黄金夹具无变更 | ⏳ 待迁至 Rust |
| 2026-12-17 | `de8ac31` | **新增第 4 套日线策略「布林顶底 2.0」（`boll_top_bottom_v2`）**：① 按通达信口径实现 `STD(CLOSE,20)`（样本标准差分母 `N-1=19`）、`BOLLB`、`MACD(12,26,9)` 与 `OBV/MA(OBV,30)`；② 完整实现 `BUY1`（下轨上穿+MACD 走强）、`BUY2`（中轨上穿+OBV/MACD 共振）、`SELL1`（跌回上轨下方）、`SELL2`（跌破中轨）；③ 叠加 `-6.5%` 兜底硬止损（不挂通用移动止盈），支持盘中实时触发并标注盘中参考提示；④ 完整接入回测、策略矩阵、自选绑定与 UI 术语词典，同步更新黄金夹具 | `src/strategyFactors.js`、`src/backtester.js`、`src/analyzer.js`、`public/views/backtest.js`、`public/views/shared.js`、`scripts/export-golden-fixtures.js`、`fixtures/golden/corporate-actions.json`、`fixtures/golden/strategies.json`、`test/boll-top-bottom-v2.test.js`、`test/core.test.js`、`test/market-history.test.js`、`test/p1-atr-chart.test.js`、`test/review-regressions.test.js`、`test/strategy-migration.test.js`、`test/ui-matrix.test.js`、`docs/project-memory.md` | `BACKTEST_STRATEGIES` / `/api/state.strategies.target` 新增 `boll_top_bottom_v2`；黄金夹具 `corporate-actions.json` 与 `strategies.json` 扩展为 4 套策略（原 3 套数值不变）；SQLite 表结构与 `config.json` 无变更 | ⏳ 待迁至 Rust（N4120 同步时在 `crates/finsoft-backtest` / `finsoft-strategy` / `apps/server` 补齐 `boll_top_bottom_v2` 并核对更新后的 4 策略黄金夹具） |
| 2026-12-17 | `608d406` | **移除腾讯 501 老日 K 镜像并按供应商去重**：① 从 `dailySources` 移除常态触发 501 WAF 的 `web.ifzq.gtimg.cn` 与 `ifzq.gtimg.cn`，腾讯日 K 仅保留新版 `proxy.finance.qq.com`；② `MarketHistory.#stageWindow` 主循环按 `source.id` 记录已完整覆盖的模式，同厂主源已拿满干净窗口时直接跳过冗余镜像，覆盖不足时仍允许回退 | `src/market/sources.js`、`src/market/history.js`、`test/market-history.test.js`、`test/review-regressions.test.js`、`test/market-safety-v3.test.js`、`docs/project-memory.md` | 无 SQLite、配置、公开 API 或黄金夹具变更；`isTencentMarketUrl` 保持白名单兼容旧库记录 | ⏳ 待迁至 Rust（N4120 同步时核对 `crates/finsoft-market/src/sources.rs` 腾讯日 K 镜像列表并避免命中 501 老镜像） |
| 2026-12-16 | `de8a275` | **v3 复审修复与状态边界收口**：① 同花顺日线按请求发起时的定稿阶段复用，阻止盘中缓存跨 15:05 冒充收盘证据；② 日线与轮动争议在途即暂停，仅配置核对通过后才写库，换 Key 不误撤销旧证据；③ 公告、扫盘与当日复盘共用配置版本（复盘仅在采集同花顺新闻时绑定其配置版本）；④ 切换来源域时清除实时信号槽位，保留历史信号和持仓；⑤ `simple` 引擎在 `/api/state`（含 `health=1`）均报告 `ready=true`/`running=true`，断网不污染沙盒检查记录，`FINSOFT_DATA_ENGINE` 忽略大小写与首尾空格 | `src/market/hithink.js`、`src/market/history.js`、`src/marketData.js`、`src/main.js`、`src/scanner.js`、`src/dailyReview.js`、`src/store.js`、`test/market-safety-v3.test.js`、`test/data-simple.test.js`、`test/p3-daily-review-ui.test.js` | `/api/state`（含 `health=1`）的 `simple` 模式返回 `ready=true`、`running=true`、`managed=false`（不代表行情已核验）；SQLite 仅调整实时缓存失效及写入时机，表结构、配置结构与黄金夹具不变 | ⏳ 待迁至 Rust |
| 2026-12-16 | `01c5309` | **v3 阶段 B**：新增 `dataEngine: simple`。保存后仅在重启生效，启动时隔离日线域；采集走 HTTP，同享双源定稿、持仓风控、评分卡和 ETF 轮动证明。极简引擎不初始化 Chrome/Python，不用板块估算广度，旧通道与沙盒操作统一拒绝。UI 显示当前、已保存和重启后生效的引擎。 | `src/main.js`、`src/store.js`、`src/scanner.js`、`src/marketData.js`、`public/app.js`、`public/views/settings.js`、`public/views/sandboxes.js`、`test/data-simple.test.js` | `config.json.dataEngine` 默认 `legacy`；`/api/state` 新增引擎运行、保存和重启状态；SQLite 新增 `simple` 来源域值，无表结构变更，保留自选、持仓、历史信号和复盘归档；无黄金夹具变化 | ⏳ 待迁至 Rust。N4120 回迁清单补齐：① `state_view.rs`/`lib.rs` 过期行情展示与手动推送；② `runtime.rs` 普通定时扫盘逐条告警；③ `collector.rs`/`backtest_api.rs` ETF 轮动逐日双源证明；④ `cutover.rs` `--strict` 校验同日复盘变更、新信号与送达；⑤ `lib.rs`/`backtest_api.rs` 自选新增、单标回测的名称资格门禁；⑥ `sources.rs` 同花顺日 K 按端点强验身份及复权；⑦ `push.rs` Bark 禁止非回环明文。既有快照时间、指数成交量、前复权容差、新闻超时和 `direct` 任务仍按下列条目同步，`config.rs` 同步时一并核对 `dataEngine`。 |
| 2026-12-16 | `449b6df` | **v3 阶段 A**：四个 HTTP 推送通道拒绝重定向，Bark 明文仅允许本机回环；同花顺日 K 统一批量强验身份、周期和复权，换配置后旧请求在发出、返回和发布各阶段失效；公告过滤未来日期；所有通道共享独立双源收盘核验，并在看板、回测绑定、风格基准、评分卡和复盘读取时复验。 | `src/market/hithink.js`、`src/market/history.js`、`src/marketData.js`、`src/notifier.js`、`src/notificationChannels.js`、`src/analyzer.js`、`src/main.js`、`src/store.js`、`src/scorecard.js`、`src/dailyReview.js`、`test/` | 日线 SQLite 快照 JSON 新增 `proofCalendar`，旧日线通过重新采集补齐；数据库表结构、公开 API、配置结构和黄金夹具无变化 | ⏳ 待迁至 Rust（`sources.rs` 同花顺按端点核验日 K 身份和复权、配置代际；`push.rs` 限制 Bark 明文地址并核对重定向；收盘证据消费保持一致） |
| 2026-12-16 | `77236b8` | **OCR 审查 7 项缺陷修复（Node 主轨 + 共享 UI）**：① `parseHithinkQuote` 将服务端时钟 `data.timestamp` 移入诊断字段 `serverObservedAt`、`quoteObservedAt` 置 `null` 并标 `quoteUnverified: true`，防止绕过 5 分钟交易新鲜度核验或标出非交易日；② `history.js` 修复 `matchingSources` 跨源容差泄漏，并为 `stockHistoryRebaseDate` / `confirmsCachedBar` / `contradictsPrevious` 补齐跨同花顺 `qfq` `0.05%` 尾差保护，防止切源误报除权换口径；③ 东财广度缺失时改抓全量 120 行业板块估算，并在 `dailyReview.js` + `reviewPayload.js` 严格拦截估算广度进入 AI 复盘，同时在 `dashboard.js` 显式标注“板块估算（不参与评分）”；④ `main.js` 复用 `validateHithinkBaseUrl`、对齐换端点省略 Key 报错契约，且 `HithinkClient` 更换地址/Key 时自动重置日线缓存与限流冷却；⑤ `sandboxes.js` 兼容 Rust `mode === 'native'` 并隐藏 Node 专属切通道按钮 | `src/market/hithink.js`, `src/market/history.js`, `src/marketData.js`, `src/dailyReview.js`, `src/reviewPayload.js`, `src/main.js`, `public/views/dashboard.js`, `public/views/sandboxes.js`, `test/hithink-api.test.js`, `docs/project-memory.md` | 强化 AI 复盘 `market.breadth` 出站白名单边界；无 SQLite/黄金夹具/config 字段破坏性变更 | ⏳ 待迁至 Rust（N4120 同步清单新增：① `quote.rs` 同步修正 `hithink_quote` `observed_at` 服务端时钟语义与 `Kind::Index` 成交量 `/100.0`；② `sources.rs` 修正 `hithink_window` 指数成交量 `/100.0`；③ `collector.rs` `observe_correction`/`confirm_revision` 补齐跨同花顺 `qfq` `0.05%` 尾差容差；④ `hithink_news.rs` 改为并发拉取 + 总超时预算 + 429/4001 提前中止；⑤ `config.rs` `market_mode()` 识别 `"direct"`） |
| 2026-12-16 | `7c46214` | **P0+P1+P2 实网优化（Node 优先）**：① 修正同花顺指数成交量统一 `/100`（实测 100 倍）；② 新增 `direct` 纯 HTTP 直连模式（零 Chrome 沙盒与 Python 网关，设置/通道页一键切换）；③ 接入同花顺 `historical-batch` 批量预取（18-ETF 雷达 + 自选扫盘，0.93s 命中缓存）；④ `direct` 域启用正常日单源直出 + 异常惰性双源复核，并补齐高价股 `qfq` 跨源 `0.05%` 尾差容差；⑤ 东财广度失败时由腾讯板块榜涨跌家数软降级估算兜底（保持 `coverage=false`） | `src/market/hithink.js`, `src/market/history.js`, `src/market/snapshot.js`, `src/marketData.js`, `src/main.js`, `src/store.js`, `src/scanner.js`, `src/sectorRadar.js`, `public/views/sandboxes.js`, `test/hithink-api.test.js` | `config.json.marketMode` 新增 `'direct'`（SQLite `sourceDomain='direct'`）；`breadth` 可选 `estimated/source` 展示字段；无黄金夹具变更 | ⏳ 待迁至 Rust（重点同步：① `crates/finsoft-market` `quote.rs`/`sources.rs` 指数 `volume / 100.0`；② `historical-batch` 批量预取；③ `config.rs` 识别 `direct` 模式与 `qfq` 精度容差；④ 腾讯板块广度估算兜底） |
| 2026-12-16 | `c944185` | 将同花顺 `Financial-API` 行情/日线/公告/盘后复盘新闻上下文与 `X-api-key` 脱敏同步补齐至 Node 版，双轨功能全量对齐；建立 `AGENTS.md` 与改动追溯台账 | `src/market/hithink.js`, `src/marketData.js`, `src/dailyReview.js`, `src/llm.js`, `src/main.js`, `test/hithink-api.test.js`, `AGENTS.md`, `docs/project-memory.md`, `docs/phase5-rust-migration-log.md` | 复用既有 `config.json.hithink` 字段，无 SQLite/黄金夹具变更 | ✅ 已对齐 |
| 2026-12-16 | `7f437b7` | 同花顺 `Financial-API` 阶段 0~3 落地（探针脚本、配置与设置页、`crates/finsoft-market` 适配器、`crates/finsoft-ai` 新闻提供器） | `scripts/probe-hithink-api.mjs`, `crates/finsoft-market/*`, `crates/finsoft-ai/*`, `crates/finsoft-engine/src/config.rs`, `apps/server/*`, `public/views/settings.js`, `src/store.js`, `src/main.js` | `config.json` 新增可选 `hithink` 段（不影响 `decisionSettingsKey`） | ✅ 已对齐 |
| 2026-12-16 | `0a59d60` | 修复旧库缺 `legacyStrategyMigrated` 列与 6 套归档策略自动迁移；完成实盘账本影子副本迁移验证 | `crates/finsoft-storage/src/shadow.rs`, `apps/server/src/directory.rs`, `crates/finsoft-storage/tests/ledger.rs` | 对齐 Node `src/store.js` 旧策略迁移逻辑 | ✅ 已对齐 |
| 2026-12-16 | `efbbdc6` | 移除 `apps/tauri-app` 桌面窗口与托盘壳，统一收口为服务端 + 浏览器 `public/` 控制台 UI | `Cargo.toml`, `public/api.js`, `apps/server/*`, `test/ui-matrix.test.js` | 移除 `TauriIpcTransport`，保留 `LocalHttpTransport` / `RemoteHttpTransport` | ✅ 已对齐 |
| 2026-12-16 | `88ffb01` | 全仓 178 文件 Open Code Review 与 7 项缺陷修复 | `docs/full-codebase-ocr-review-20261215.md` 及对应 Rust/Node 模块 | 无破坏性变更 | ✅ 已对齐 |
