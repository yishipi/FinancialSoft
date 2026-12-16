# FinancialSoft（A股脉搏）项目记忆文档与后续接入计划

> **最后更新**：2026-12-16（本地 Git 基线 `0a59d60`）  
> **配套文档**：[phase5-rust-migration-log.md](phase5-rust-migration-log.md)、[full-codebase-ocr-review-20261215.md](full-codebase-ocr-review-20261215.md)、[api-contract.md](api-contract.md)、[phase5-market-shadow.md](phase5-market-shadow.md)

---

## 一、项目当前架构与技术形态

1. **最终架构路线（已收口，无独立桌面窗口/托盘壳）**
   - 已移除 `apps/tauri-app`（独立桌面窗口与系统托盘逻辑）及 `TauriIpcTransport`，统一收口为：**单文件轻量服务端 `finsoft-server` + 浏览器完整控制台 UI（[public/](../public/)）**。
   - 前端支持本机访问（`LocalHttpTransport`）与局域网/手机远程访问（`RemoteHttpTransport`）。
2. **Rust Workspace 模块分层（[Cargo.toml](../Cargo.toml)）**
   - `crates/finsoft-core`：纯数学与交易内核（零 IO：上海时区交易日历、涨跌停与费率、除权复原、3 套日线策略、单标回测、18-ETF 轮动回测、三阶段吊灯止盈止损、短线 8 模型、大盘/个股因子），通过 `scripts/export-golden-fixtures.js --check` 全部 6 组黄金夹具逐日逐笔对拍。
   - `crates/finsoft-market`：**独立数据源源码包**（编译合入 `finsoft-server`，无额外进程间通信开销），负责采集腾讯/新浪/东财/搜狐/巨潮公告，完成双源交叉核验、历史改价争议标记与验证入口恢复。
   - `crates/finsoft-storage`：SQLite 兼容层（持仓/自选/信号/送达回执/Cron 计划/评分卡/影子与切换迁移；含 `migrate_retired_watchlist_strategies` 自动补齐旧库 `legacyStrategyMigrated` 列并将 6 套已归档旧策略切换为 `auto`）。
   - `crates/finsoft-ai`：统一 OpenAI 兼容客户端、正向白名单脱敏（`NewsContextProvider` 扩展槽已预留）、每日盘后复盘原子归档与错误日志凭据脱敏。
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
   - `cargo test --workspace --locked` 全通（仅 2 项外部联网长测为 `ignored`）、`cargo clippy --workspace --all-targets --locked` 0 errors、黄金夹具 6/6 一致、`pytest` 90 passed、`npm test` 417 passed（8 项按需浏览器测试 skipped）、`rust-chrome-e2e.mjs` 通过。
2. **尚未完成的 M11 人工/交易日门禁**
   - **连续 5 个交易日「盘中 + 收盘」并行影子验收**：目前仅完成 `2026-12-15` 收盘窗（**`0/5` 完整日**）；
   - **真实生产凭据实网送达核验**：SMTP / Bark / WxPusher / PushPlus / Server酱 与真实 AI 接口待用生产凭据实网端到端验证；
   - **正式切库**：满足前两项后再停旧 Node，依次执行 `backup-cutover` → `verify-dir` → `serve-production ... --i-completed-5-day-shadow-soak`（严格遵守“生产库零污染”与 `rollback-prepare` 无损回退）。

---

## 四、外部数据源调研结论（同花顺 `Hithink-Tech-Org/Financial-API` & InstaBox）

1. **InstaBox 实测结论（历史测速记录）**
   - 腾讯全线（批量报价、日 K、板块榜）极快（1.4–1.9s），新浪、搜狐、巨潮可用；东财 `push2/push2his` 仅主力资金与公告可用，广度与日 K 常超时/断连。
2. **同花顺官方 `Hithink-Tech-Org/Financial-API` 评估结论**
   - **优势**：官方 REST API（`X-api-key` 或 OAuth 鉴权）、CLI/Python SDK/MCP；支持 `adjust=forward`（前复权）与 `adjust=none`（不复权）、A 股与场内 ETF 快照/日线、指数/涨跌盘面/板块、公司公告、财经快讯、资金与龙虎榜；官方当前对个人研究无永久总次数上限。
   - **风险约束**：① 存在按负载动态限流并直接拒绝请求的行为，且未来免费/限流政策存在变更可能；② **禁止单源运行**——仅靠一家会丧失“双源交叉核验”，单源漏除权或盘中错价将直接穿透至持仓风控与止损判断；③ 盘中时间戳粒度、涨跌停价、量比、沪深广度家数、主力净流入需真实 Key 实测确认。
   - **架构落位**：推荐在 `crates/finsoft-market` 中采用**「同花顺 + 腾讯」双源极简组合**（或保留腾讯+新浪主干 + 接入同花顺作为补充核验源 + `finsoft-ai` 公告/快讯新闻源），在显著减少非官方网页反爬维护成本的同时，守住双源核验与防单点断流底线。

---

## 五、同花顺 `Financial-API` 接入计划

### 阶段 0：账号申请与上游契约实测（不改主业务代码）
- **目标**：验证真实 `API Key` 在本机与 N4120 网络下的可用性、字段完整性及限流阈值。
- **操作**：
  1. 注册并获取同花顺 `Financial-API` 的 `X-api-key`（或 OAuth 令牌）；
  2. 编写一次性只读探测脚本（放暂存目录，不进生产账本），在 **盘中交易时段（09:30–11:30 / 13:00–14:57）** 与 **收盘后（15:10 后）** 实测 4 类接口：
     - 个股 / ETF 实时快照（验证现价、昨收、开高低、涨跌停、成交量、量比、主力净流入、精确到秒/分的观测时间戳）；
     - 历史日 K（验证 `adjust=none` 与 `adjust=forward` 覆盖至少 260–660 根、含最新定稿日与前复权因子一致性，对比腾讯同日数据）；
     - 大盘指数 + 全市场涨跌家数（沪深广度）+ 板块榜；
     - 公司公告 & 财经快讯（验证标题、日期与证券代码准确性）；
  3. 连续抓取 18 只 ETF 雷达池 + 4 只自选 + 5 只核心指数一轮，记录总耗时与是否触发动态限流。
- **准出门槛**：全部核心 wind/quote 字段与 `finsoft-market::Quote` / `DailyBar` 契约零缺失，单轮 429 率可控制在退避容忍范围内。

### 阶段 1：配置管理与密钥安全接入（`crates/finsoft-engine` / `apps/server` / `crates/finsoft-ai`）
- **目标**：安全持久化同花顺 API Key，不改变现有配置兼容性与脱敏规则。
- **改动范围**：
  - `crates/finsoft-engine/src/config.rs` & `apps/server/src/settings_api.rs` & `state_view.rs`：新增可选 `hithink: { enabled, baseUrl, apiKey, timeoutSeconds }` 配置段，执行端点绑定占位符还原与 `SECRET_MASK` 前端脱敏（变更 `baseUrl` 绝不继承旧 `apiKey`）；
  - `crates/finsoft-ai/src/config.rs`：`sanitize_error_message` 同步识别并遮罩同花顺 `X-api-key` / Header 凭据，防止报错日志或复盘归档泄漏密钥；
  - `public/views/settings.js`：增加可选的同花顺数据源开关与密钥表单项（保持零配置默认不阻塞旧链路）。

### 阶段 2：在 `crates/finsoft-market` 接入同花顺适配器（仅限于独立数据源包）
- **目标**：新增 `Vendor::Hithink`（或对应命名），严守现有双源核验与并发/限流规范。
- **改动范围**（全部局限在 `crates/finsoft-market`）：
  1. `sources.rs`：扩展 `Vendor` 枚举与 `Vendor::supports`，实现 `HttpSources` 对同花顺 REST 接口的 `quote` 与 `daily(Raw/Qfq)` 请求（HTTPS-only、禁止自动重定向、响应体上限保护、429 冷却退避及 `Semaphore` 并发控制）；
  2. `collector.rs` / `overview.rs`：接入同花顺快照、指数与（若实测完整）市场广度/资金流；保持 **双源定稿核验规则不变**（`Tencent` + `Hithink` 等独立两家一致才入库），并在 `Hithink` 被限流或 Key 未配置时自动回退至既有免费源；
  3. `extras.rs`：接入同花顺公告到 `Collector::announcements`，优先或回退替代东财/巨潮。
- **离线确定性测试**：用 Mock `Sources` 与回放样本验证身份错配拒收、时间戳过期拒收、429 降级不阻塞腾讯主源、单源除权争议仍被双源门禁拦截。

### 阶段 3：打通 `finsoft-ai` 盘后复盘新闻上下文扩展（可选增值项）
- **目标**：激活 [crates/finsoft-ai/src/payload.rs](../crates/finsoft-ai/src/payload.rs) 中已预留的 `NewsContextProvider` 扩展槽。
- **改动范围**：
  - 在 `finsoft-ai` / `apps/server/src/review_api.rs` 新增同花顺公告与财经快讯实现 `NewsContextProvider`，拉取自选持仓与大盘当日重要快讯；
  - 所有文本严格经 `sanitize_news_context` 清洗（去 HTML、URL、控制字符与字节预算裁剪），并在 `includeExactAmounts=false` 时仍保持纯行情/新闻摘要边界不泄持仓敏感信息。

### 阶段 4：精简冗余源与 N4120 上线验收（可逆切换）
- **目标**：在影子副本验证稳定后决定是否裁剪东财/搜狐/巨潮，降低长期维护成本。
- **执行步骤**：
  1. 先保留全部源并跑 **至少 3–5 个交易日**「同花顺 + 腾讯」影子对比，确认无日 K 缺失、广度缺口或限流中断；
  2. 若表现稳定，通过配置开关停用或按需移除东财/搜狐/巨潮中已冗余的网页爬虫（保留腾讯免 Key 源作为双源核验另一半与断网保底）；
  3. 补满 M11 连续 5 个交易日盘中 + 收盘双窗口验收与真实通道送达核验后，部署至 N4120 小主机正式切库运行。
