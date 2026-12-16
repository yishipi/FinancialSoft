# FinancialSoft 控制台 API 契约

此文档冻结 Phase 5 Step 2 的前端调用契约。当前实现通过本机与远程 HTTP 服务（Node 参考链路与 Rust `finsoft-server`）提供接口。页面经 [public/api.js](../public/api.js) 调用具名方法。传输实现接收 `request({ method, path, body, signal })`，返回已解析的业务响应，并以带 `status`、`code` 和 `message` 的错误拒绝失败请求。远程 HTTP 模式管理远端 URL 与持久化认证凭据，可由反向代理或 Tailscale 提供 TLS。

## 会话与状态

- `POST /api/session` 接收 `{ token }`，返回 `{ session }`。页面从启动地址的 `#session=` 提取一次性令牌，并立即移除该片段。后续使用 `Authorization: Bearer <session>`。所有 POST 发送同源 JSON 对象，包括无参操作的 `{}`。
- HTTP 错误体为 `{ error, code }`。前端用状态码和错误码分流。遇到 `401 session_required` 清理授权并要求重新打开控制台。
- 日期采用上海交易日 `YYYY-MM-DD`。`capturedAt` 等时间采用 ISO 时间字符串，`quoteObservedAt` 是 Unix 毫秒。金额为人民币元，比例字段 `commissionRate`、`slippageRate` 用小数，`pctChange`、`*Pct` 用百分点。缺失证据使用 `null` 或省略字段，零值具有业务含义。

| 方法 | HTTP | 输入 | 主要输出 |
| --- | --- | --- | --- |
| `getState` | GET `/api/state` | 可选 `reviewDate`，轻量读取用 `health=1` | 完整状态含 `scanner`、`marketSnapshot`、`currentMarketSignal`、`watchlist`、`latestSignals`、`recentSignals`、`marketGateway`、`radar`、`scorecard`、`sandboxes`、`sandboxStates`、`plans`、`emailLogs`、`settings`、`enabledChannels`、`dailyReview`、`strategies`、`styleBenchmarks`。轻量读取返回 `scanner`、`watchlist`、`latestSignals`、`marketGateway` |
| `getBacktestVersions` | GET `/api/backtest/version` | 重复 `code` 参数，可选 `benchmarkCode`，周期固定日线 | 单标为 `{ historyVersion, styleHistoryVersion }`，批量为 `{ versions, styleVersions }`，以请求的代码为键。值不可用时为 `null` |
| `getDailyReview` | GET `/api/review/daily` | 可选 `date`，默认最新归档 | 运行状态、日期列表和 `review`。报告含 `reportVersion`、`meta`、`markdown` 和本地归档路径。可能只有 `lastAttempt`，报告尚未发布 |

前端按 `secid` 索引个股信号，`MARKET` 是大盘键。`latestSignals` 含实时结果或暂停诊断。`scanner.marketDataError`、`scanner.marketDecisionError`、`scanner.targetDataErrors[secid]`、`signal.levels.dataPausedReason` 和持仓估值状态会影响当前建议。独立吊灯退出仍受个股证据和持仓状态约束。完整状态在 `latestSignals[secid]` 中附带 `quoteCurrent` 与 `referenceQuoteCurrent`，分别表示实时核验和参考展示资格。参考报价不得直接作为成交凭证。

`watchlist[].chandelierProtection.status` 可为 `active`、`pending_init` 或 `unavailable`。仅 `active` 携带有资格展示的保护价与阶段。`recentSignals[].reviewAvailable` 控制历史复核入口，提交时由服务端重验。盘口待成交、采集退化和部分失败可能以 HTTP 200 携带暂停原因或 `errors[]` 返回。

## 扫盘、行情通道与持仓

下表命令均为 POST。空对象表示无必填字段。

| 方法 | 路径 | 请求与响应要点 |
| --- | --- | --- |
| `scanNow` | `/api/scan/now` | `{}` → `{ market, targets, errors, … }` |
| `scanTarget` | `/api/scan/target` | `{ id }` → 单标信号或暂停诊断 |
| `setScanEnabled` | `/api/scan/toggle` | `{ enabled }` → 当前调度状态 |
| `probeGateway`、`setMarketMode` | `/api/gateway/probe`、`/api/gateway/mode` | 分别接收 `{}` 和 `{ mode }`。模式为 `sandbox`、`hybrid`、`gateway`。返回就绪、运行、熔断和环境覆盖等状态。在途任务可导致 `409 busy` |
| `openSandbox`、`closeSandbox`、`probeSandbox`、`sleepSandbox`、`resetSandbox` | `/api/sandboxes/open`、`/api/sandboxes/close`、`/api/sandboxes/probe`、`/api/sandboxes/sleep`、`/api/sandboxes/reset` | `{ id }` → 对应沙盒操作结果 |
| `openMarketVerification` | `/api/sandboxes/verify` | `{}` → 打开本机浏览器验证窗口 |
| `lookupSymbol` | `/api/watchlist/lookup` | `{ code, kind? }` → 标准证券身份、核验名称和报价 |
| `saveWatchItem` | `/api/watchlist/save` | `{ code, kind?, id?, decisionRevision?, enabled?, preferredStrategy?, benchmarkCode?, positionStatus?, costPrice?, holdingShares?, peakPrice?, targetBuyPrice?, targetSellPrice?, stopLossPrice?, lastSellPrice?, lastSellAt?, trimmedOnce?, note? }` → 保存后的自选项。编辑时提交 `id` 和原版本 |
| `openPosition` | `/api/watchlist/open-position` | `{ id, decisionRevision, costPrice, holdingShares }` → 首次建仓后的自选项。股数为正整数 |
| `updatePosition` | `/api/watchlist/position` | `{ id, decisionRevision, positionStatus, … }` → 更新后的持仓项。支持成交价、股数、减仓标记、`stopLossSale` 和基准重置字段 `confirmCurrentBasis`、`valuationRebaseDate`、`valuationBreakKey` |
| `bindWatchStrategy` | `/api/watchlist/strategy` | `{ id, decisionRevision, strategy }` 可直接选择已有自选项的现行策略。回测绑定另提交策略的版本与凭证，见下节 |
| `acknowledgeStrategyMigration`、`deleteWatchItem` | `/api/watchlist/ack-migration`、`/api/watchlist/delete` | `{ id, decisionRevision }` → 对应账本操作结果 |
| `rebuildKlines` | `/api/kline/rebuild` | `{ code, kind?, period? }` → `symbol`、原价及前复权柱数、`priceRevision`、近窗降级和持仓争议信息。默认 `day`，兼容旧客户端的 `all` |

证券代码建议传交易所前缀，例如 `SH600000`、`SZ159915`。持仓状态为 `flat`、`holding`、`sold_watch`。申请确认当前持仓基准时，提交与界面一致的实际成本、股数及已返回的除权凭证。`decisionRevision` 是编辑时读取的整数版本。服务端遇到 `409 watch_revision_changed` 时，客户端需刷新账本后重试。若使用系统预填成交价，`updatePosition` 同时提交 `prefilledSignalId` 和 `prefilledQuoteObservedAt`，服务端复验当前报价和成交价，失效返回 `409 position_prefill_expired`。

## 回测、评分卡与通知

| 方法 | 路径 | 请求与响应要点 |
| --- | --- | --- |
| `runBacktest` | `/api/backtest/run` | `{ code, kind?, days?, initialCapital?, commissionRate?, minCommission?, slippageRate?, benchmarkCode?, timeframe?, includeChart? }` → 标的、区间、费用、`historyCoverage`、策略结果、版本和绑定凭证。请求 `includeChart: true` 时含 `chart` 及逐策略图表标记 |
| `runRotationBacktest` | `/api/rotation/backtest` | `{ days?, initialCapital?, commissionRate?, minCommission?, slippageRate? }` → 18 只 ETF 轮动的区间、覆盖、绩效、基准、曲线、交易、调仓记录和当前建议。证据中断可返回 `terminatedReason` |
| `scanRadar`、`evaluateScorecard` | `/api/radar/scan`、`/api/scorecard/evaluate` | `{}` → 已核验 ETF 榜单或评分卡结果。部分失败由覆盖字段或 `errors[]` 表达 |
| `reviewSignal`、`pushSignal` | `/api/signals/review`、`/api/signals/email` | `{ id }` → 带复核结果的信号或各通道送达结果 |
| `sendSummary` | `/api/mail/summary` | `{}` → 简报通道和补发结果 |
| `previewCron` | `/api/cron/preview` | `{ expression, count? }` → 计划触发时间预览，`count` 为 1 至 10 |
| `savePlan`、`deletePlan`、`runPlan` | `/api/plans/save`、`/api/plans/delete`、`/api/plans/run` | 保存使用 `{ id?, label, cronExpression, enabled? }`。删除和立即运行使用 `{ id }` |
| `saveSettings` | `/api/settings/save` | 对应设置字段与可选 `tradingCosts`、`smtp`、`push`、`llm`、`dailyReview` → 脱敏后的完整设置。关联的通知或 AI 端点改变后重新输入密钥 |
| `testMail`、`testPush`、`testReviewAi` | `/api/mail/test`、`/api/push/test`、`/api/review/daily/test` | 分别使用 `{ smtp? }`、`{ channel, config? }`、`{ llm?, model? }` 测试当前或草稿配置 |
| `runDailyReview`、`pushDailyReview` | `/api/review/daily/run`、`/api/review/daily/push` | 启动使用 `{ date?, force?, skipScan?, push? }`，返回启动、在途或已存在状态。补推使用 `{ date? }`，返回 `channels`、`failed` 和 `alreadyDelivered` |

单标与轮动的 `days` 为 90 至 550，`initialCapital` 为 10,000 至 100,000,000 元。单标回测只支持日 K，策略 ID 为 `atr_vol_trend`、`vp_mean_reversion`、`asymmetric_reentry`，`auto` 是监控默认选择。交易费用以显式值、系统配置、出厂默认依次解析，显式 `0` 有效。

`snapshotVersion` 是本次回测快照的比对值，补拉图表时须与原矩阵行一致。`historyVersion` 和 `styleHistoryVersion` 是绑定时提交的不透明凭证。绑定提交 `strategy`、`bindingRunId`、该策略的 `bindingToken`，ATR 吊灯另提交风格版本。没有策略凭证时结果只可查看。服务端在写入前核对自选、行情和风格版本。`409 backtest_history_changed` 或 `409 backtest_strategy_unavailable` 时应重跑回测。

当天复盘的行情被更正时，可收到 `409 review_market_changed`。生成与发布分开，启动成功只表示任务已受理。前端通过 `dailyReview.running` 与归档版本读取结果，失败尝试与已发布报告分别展示。行情需要人工验证时使用 `market_verification_required`，行情缺失或暂停时使用 `data_unavailable` 或相应业务诊断。

## 移动端与离线

前台每 8 秒读取状态，页面切到后台时停止同步，恢复可见时做一次节流刷新。弹窗使用轻量接口并保留用户输入。已打开的页面断线后保留上次成功同步的内存状态和时间，禁止提交服务操作，并撤下实时行情与绑定入口。账户和行情快照不会写入浏览器持久化存储。调度、持仓风控和通知继续由常驻账本服务执行。
