# Phase 1 设计方案：Python 行情网关 + Node.js 适配层改造

> **目标读者**：核心研发 / 后续自动化实现阶段  
> **适用仓库**：`FinancialSoft`（A股脉搏，Node.js 24 ESM + SQLite + 零构建前端 + .NET WinForms 托盘）  
> **阶段定位**：演进路线 Phase 1 —— 将行情采集从 Playwright 浏览器沙盒解耦至独立 Python 行情网关，建立面向 Phase 2/3（7×24 后端化、DuckDB+Parquet、miniQMT/多市场扩展）的标准接口契约。

### 首轮迭代范围

[独立网关](../services/market-gateway/README.md)先实现健康检查、批量报价和日 K。可运行来源为腾讯报价与日 K、新浪沪深不复权日 K。新数据目录按新表结构初始化，旧库通过 `migrateSchema` 兼容补列。

2026-11-30 盘后，本机通过 HTTP 验证了包括沪深同号、北交所和沪深 ETF 在内的 7 个标的。腾讯返回全部报价及每只 260 根不复权日 K，另为 6 个股票和 ETF 返回前复权序列。新浪为 6 个沪深样本返回相同日期的不复权日 K，最新收盘与腾讯差异不超过 0.01。北交所不复权和股票、ETF 前复权仍需验证第二个独立来源。通达信四个候选节点均未取得可用行情，BaoStock 本次未登录成功。

### 二轮迭代进展（Node 适配层 + 托管生命周期 + 缓存域隔离已完成）

1. **Python 网关增强**：新增 [cache.py](../services/market-gateway/app/cache.py)（单飞 + 短 TTL 内存缓存，支持 `MARKET_GATEWAY_QUOTE_CACHE_SEC` / `MARKET_GATEWAY_DAILY_CACHE_SEC` 且不缓存空日 K 或全无效报价）、[server.py](../services/market-gateway/app/server.py)（Windows 友好入口，将 `POST /v1/shutdown` 绑定至 `uvicorn.Server.should_exit`）及 [start-gateway.ps1](../scripts/start-gateway.ps1)。
2. **Node.js 三模式适配与托管**：
   - [sources.js](../src/market/sources.js) 为 `readApiResponse` 增加 Node 24 原生 `fetch` 兜底，`gateway` 模式下零启动 Playwright 浏览器。
   - 新增 [gatewayClient.js](../src/market/gatewayClient.js)（鉴权、超时、3 次失败 30s 熔断、`MARKET_VERIFICATION_REQUIRED` 透传）、[gatewaySources.js](../src/market/gatewaySources.js)（严格使用真实 `upstreamVendor` 作为 `source.id`）与 [gatewayManager.js](../src/market/gatewayManager.js)（子进程拉起、探活、指数退避重启及 `/v1/shutdown` + Windows `taskkill` 兜底）。
   - [marketData.js](../src/marketData.js) 与 [main.js](../src/main.js) 接入 `FINSOFT_MARKET_MODE=sandbox|hybrid|gateway`（默认 `sandbox`），并在 `GET /api/state` 与 `?health=1` 中暴露 `marketGateway` 健康快照。
3. **SQLite 来源域隔离与无损回滚**：[store.js](../src/store.js) 与 [history.js](../src/market/history.js) 为 `market_daily_history` / `market_daily_references` 增加 `sourceDomain`（`'sandbox' | 'gateway'`）；模式切换时自动失效异域历史缓存并保持 `priceRevision` 单调递增，持仓与信号账本零丢失。
4. **桌面托盘进程树保护**：新增 [WorkerJob.cs](../desktop/WorkerJob.cs)（Windows Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）并接入 [AppTray.cs](../desktop/AppTray.cs)，确保托盘异常终止时不会遗留孤儿 Node / Python 子进程。
5. **前端观测、发布打包与全量端点补齐（A + B 已完成）**：
   - 前端 [sandboxes.js](../public/views/sandboxes.js) 与 [app.js](../public/app.js) 接入“Python 行情网关”状态面板、运行模式标签及 `POST /api/gateway/probe` 主动探活；[publish-windows.ps1](../scripts/publish-windows.ps1) 与 [gatewayManager.js](../src/market/gatewayManager.js) 完成发布目录路径对齐并纳入 `services/market-gateway`。
   - 协议层实测结论：通达信公开节点仅完成初握手、`GetSecurityBars` 超时，BaoStock 登录超时，均按契约原则暂不纳入生产链；已通过实样验收并接入的 5 个独立上游为 `tencent`、`sina`、`sohu`（沪深 `raw` 日 K）、`eastmoney`（沪深与北交所 `raw`/`qfq` 日 K、分钟 K、大盘广度、主力资金、公告，配 `Semaphore(3)` 限流）与 `cninfo`（沪深官方公告回退）。
   - 补齐全部 8 个 `/v1/*` 网关端点（新增 `/v1/kline/intraday` 含东财→新浪故障转移、`/v1/market/overview`、`/v1/fund-flow`、`/v1/announcements`）并在 [gatewayClient.js](../src/market/gatewayClient.js)、[gatewaySources.js](../src/market/gatewaySources.js) 与 [marketData.js](../src/marketData.js) 全量打通。
   - **最新全量回归与性能基准**：`npm test` **179/179 通过**，`pytest` **68/68 通过**，`sync-gateway-market-rules.js --check` 通过，`FinancialSoft.Desktop` Release 构建 0 警告 0 错误；隔离目录 `gateway` 纯网关实测冷启动 **1.92s**、零 Chrome 启动、常驻总内存 **127.2 MB**（Node 104.6 MB + Gateway 22.6 MB）、30 标批量报价 **233 ms**、全量扫盘 **1.55 s**、200 日回测 **286 ms**。

---

## 1. 背景与阶段目标

### 1.1 当前痛点
1. **网页反爬与验证页阻塞**：当前主采集链路依赖 `playwright-core` 托管常驻 Chrome 沙盒抓取东方财富接口，频繁触发验证页或冷却窗口，导致扫盘与轮动雷达中断。
2. **多源同质化与口径漂移**：现有日 K / 实时源主要集中在东财、腾讯、新浪等网页公开端点，易同时出现缺字段（如无涨跌停、无主力资金）、时间戳陈旧或前复权口径不一致。
3. **高资源占用与耦合**：业务后端与浏览器沙盒耦合在单进程中，常驻内存高（数百 MB~1 GB），且 [sources.js](../src/market/sources.js) 强绑定 Playwright `context.request`。
4. **分钟行情被迫暂停**：由于网页分钟源缺柱与越界价格问题，目前 [features.js](../src/market/features.js) 中 `MINUTE_PRICES_ENABLED = false`。

### 1.2 Phase 1 核心目标
- **上线独立 Python 行情网关（`services/market-gateway`）**：基于 FastAPI 封装通过实样验收的行情源，按真实上游供应商标识来源，对外提供标准 REST `/v1/*` 契约。通达信 TCP 和 BaoStock 通过连接及真实取数验证后再进入候选链。
- **Node.js 侧引入轻量网关适配器与子进程托管**：最小侵入改造 [sources.js](../src/market/sources.js)、[marketData.js](../src/marketData.js)、[store.js](../src/store.js)、[main.js](../src/main.js) 与 [AppTray.cs](../desktop/AppTray.cs)，保留现有 `MarketHistory`、策略引擎、回测、评分卡、告警与前端 UI 零破坏运行。
- **三模式平滑灰度与可干净回滚**：支持 `sandbox` / `hybrid` / `gateway` 三种运行模式，并做好 SQLite 缓存的来源域隔离，避免回滚后复用或受制于网关写入的历史缓存。
- **为 Phase 2/3 预留扩展接口**：标准标的 ID、带 `upstreamVendor` 与 `observedAt` 的响应信封、独立 Provider Adapter 接口（后续可一行切入券商 `miniQMT / xtquant` 或扩展港美股）。

### 1.3 Phase 1 非目标（Non-Goals）
- 不修改现有策略评分算法（`analyzer.js` / `shortTermEngine.js` / `backtester.js`）。
- 不重构用户持仓与信号核心表结构，不引入 PostgreSQL / Kafka / K8s。
- Phase 1 先保持 `MINUTE_PRICES_ENABLED = false`，待网关分钟接口稳定并完成盘中归档与信号版本绑定验证后再独立开启。

---

## 2. 总体架构与数据源分工

```mermaid
flowchart LR
  subgraph Upstream["真实独立上游供应商 (按 upstreamVendor 计数)"]
    TDX["通达信券商行情站 TCP (tdx)"]
    BS["证券宝 BaoStock 服务 (baostock)"]
    QQ["腾讯行情 HTTP (tencent)"]
    SINA["新浪行情 HTTP (sina)"]
    EM["东方财富 HTTP (eastmoney)"]
    THS["同花顺 HTTP (10jqka)"]
    CNINFO["巨潮资讯官方披露 (cninfo)"]
    QMT["预留: 券商 miniQMT (qmt)"]
  end

  subgraph Gateway["Python 行情网关 (127.0.0.1:43229, 由 Node 托管或外置)"]
    ADAPTER["Provider Adapters (mootdx / baostock / AKShare·adata 显式路由)"]
    NORM["数据标准化 & 供应商原生复权口径"]
    CHECK["入口质检 (OHLC · 市场代码匹配 · ST名称)"]
    CACHE["公共分层缓存 (单飞去重 + TTL 隔离)"]
    API["FastAPI /v1/* REST 接口"]
  end

  subgraph NodeApp["现有 FinancialSoft Node.js 24 + AppTray.cs"]
    MGR["src/market/gatewayManager.js (启动·探活·优雅关闭)"]
    CLIENT["src/market/gatewayClient.js"]
    SRC["src/market/gatewaySources.js + 腾讯/新浪原生 fetch"]
    HIST["MarketHistory (按 upstreamVendor 双源交叉核验)"]
    COLLECTOR["MarketCollector (sandbox / hybrid / gateway)"]
    BIZ["Scanner / Analyzer / Backtester / Store / GET /api/state"]
  end

  TDX --> ADAPTER
  BS --> ADAPTER
  EM --> ADAPTER
  THS --> ADAPTER
  CNINFO --> ADAPTER
  QMT -.未来切换.-> ADAPTER
  QQ --> SRC
  SINA --> SRC
  ADAPTER --> NORM --> CHECK --> CACHE --> API
  MGR -.托管生命周期.-> Gateway
  API --> CLIENT --> SRC
  SRC --> HIST --> COLLECTOR --> BIZ
  CLIENT --> COLLECTOR
```

### 2.1 数据源矩阵（按真实上游计算冗余）

> **强制规则（独立供应商计数原则）**：  
> `AKShare` 与 `adata` 均属于**多网站聚合包装库**，其大量 A 股接口底层仍指向**东方财富、腾讯或新浪**。系统计算“多源冗余”与“双源交叉核验”时，**一律按响应中的真实上游 `upstreamVendor`（`tdx` / `baostock` / `tencent` / `sina` / `eastmoney` / `10jqka` / `cninfo` / `qmt`）计数，严禁把同走东方财富的 `AKShare` 接口和 `adata` 接口算作两个独立来源。**

| 数据层级 | 覆盖数据类型 | 包装库 / 协议客户端 | 真实上游供应商与具体接口 | 独立上游 ID (`upstreamVendor`) | 真实冗余关系与降级策略 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **L1 核心实时层** | 股票/ETF/五大指数实时价、盘口和成交量额 | 候选：`mootdx` | 通达信券商行情站 TCP（`quotes`） | `tdx` | 上线前核验真实行情、交易日期和独立的证券简称凭证。只通过 TCP 探测时不得标为可用。 |
| **L1 核心实时层** | 股票/ETF/五大指数实时报价、简称和采样时间 | 网关 HTTP | 腾讯行情 HTTP（`qt.gtimg.cn/q=...`） | `tencent` | 首轮可用报价源。 |
| **L1 核心实时层** | 同上（第二独立备份） | Node 原生 `fetch` | 新浪行情 HTTP（`hq.sinajs.cn/list=...`） | `sina` | **真正独立于 `tdx` 与 `tencent`**（不含北交所），用于异常复核回退。 |
| **L2 历史日 K 层** | 不复权 `raw` | 候选：通达信 TCP | 通达信 TCP（`bars` / `index_bars`） | `tdx` | 能力通过真实取数验收后才注册。 |
| **L2 历史日 K 层** | 盘后独立复权日 K 对账基准 | 候选：`baostock` SDK | 证券宝独立服务端（`query_history_k_data_plus`，`adjustflag=2/3`） | `baostock` | 连接、覆盖和盘后更新时效需实测。 |
| **L2 历史日 K 层** | 不复权 `raw` 与供应商原生前复权 `qfq` | 网关 HTTP | 腾讯历史 HTTP（`newfqkline/get` / `fqkline/get`） | `tencent` | 两个入口只计一家供应商。不复权请求保留末尾空参数，前复权读取 `qfqday`。 |
| **L2 历史日 K 层** | 沪深不复权 `raw` | 网关 HTTP | 新浪历史日 K（`CN_MarketDataService.getKLineData`） | `sina` | 已验证的沪深不复权独立来源。 |
| **L2 分钟 K 层** | `m15 / m30 / m60` 分钟 K（Phase 1 预留验证） | 主源：`mootdx`；备份：原生 `fetch` | 主：通达信 TCP（`bars`）；备：腾讯 `kline/mkline` / 新浪 `getKLineData` | `tdx` / `tencent` / `sina` | 3 家真实独立上游；Phase 1 仅通过契约与对账测试，暂不自动开启 `MINUTE_PRICES_ENABLED`。 |
| **L3 广度（涨跌家数）** | 沪深两市上涨/下跌/平盘家数 | 主：`mootdx` 全市场分组快照统计；备：`AKShare` | 主：通达信 TCP 全市场 A 股快照聚合；备：`AKShare stock_zh_a_spot`（底层**新浪**）或 `stock_zh_a_spot_em`（底层**东财**） | `tdx` / `sina` / `eastmoney` | 仅当主备走不同 `upstreamVendor` 时计独立冗余；须同时覆盖沪深两市才计算 `upRatio`，否则返回 `null` 并标 `degraded: true`。 |
| **L3 行业板块榜** | 领涨/领跌行业板块 | 主：`AKShare`；备：现有腾讯板块接口 | 主：`AKShare stock_board_industry_summary_ths`（底层**同花顺**）或 `stock_board_industry_name_em`（底层**东财**）；备：腾讯行业榜 | `10jqka` / `eastmoney` / `tencent` | 仅作看板展示（不参与核心价格阻断）；失败置 `null` 并标 `degraded: true`。 |
| **L3 个股主力资金流** | 主力净流入、净占比 | `AKShare` 或 `adata`（二选一作客户端实现，**不互相计作独立冗余**） | `AKShare stock_individual_fund_flow`（底层**东方财富** `push2his.eastmoney.com`）与 `adata get_capital_flow`（底层亦为**东方财富**） | `eastmoney`（单源） | **明确标注为单上游增强项**（同花顺 `stock_fund_flow_individual` 仅覆盖排行窗口，不能做全标的单票精确替代）；缺失或过期时仅降级资金面评分，不阻断 L1 交易判断。 |
| **L3 公司公告** | 近期公告标题与日期 | 主：巨潮资讯 HTTP（或 `AKShare` 巨潮封装）；备：`AKShare stock_notice_report` | 主：**巨潮资讯** `cninfo.com.cn` 法定披露接口；备：**东方财富**公告接口 | `cninfo` / `eastmoney` | 真正 2 家独立上游；按 `code` 缓存 10 分钟，失败降级为空列表。 |

---

## 3. 仓库目录规划（增量式拆分）

仅新增独立子目录 `services/market-gateway/` 与少量 Node 适配/托管文件，不打乱现有代码结构：

```text
FinancialSoft/
├── docs/
│   └── phase1-market-gateway-design.md   # 本文档
├── desktop/
│   └── AppTray.cs                        # [微调] 透传网关环境变量、Job Object 绑定进程树、更新退出提示
├── services/
│   └── market-gateway/                   # [新增] 独立 Python 行情网关
│       ├── pyproject.toml                # 依赖声明 (fastapi, uvicorn, mootdx, baostock, akshare, httpx, pydantic)
│       ├── .env.example                  # 端口、Token、节点超时、缓存 TTL 配置示例
│       ├── app/
│       │   ├── __init__.py
│       │   ├── main.py                   # FastAPI 入口、生命周期管理、受 Token 保护的 /v1/shutdown
│       │   ├── config.py                 # 环境变量配置
│       │   ├── schemas.py                # Pydantic 统一请求/响应契约模型（含 upstreamVendor）
│       │   ├── symbols.py                # 标的编码统一解析 (CN.SH.600519 <-> sh600519 <-> 1.600519 <-> TDX market/code)
│       │   ├── providers/
│       │   │   ├── base.py               # MarketProvider 抽象基类（强制声明 upstream_vendor）
│       │   │   ├── tdx_provider.py       # 通过实样验收后封装连接、批量报价和不复权日 K
│       │   │   ├── baostock_provider.py  # BaoStock 封装：单线程队列串行化、日K raw/qfq
│       │   │   ├── enhanced_provider.py  # 明确区分 upstreamVendor 的广度/板块/资金流/巨潮公告适配器
│       │   │   └── qmt_provider.py       # [预留空壳] miniQMT (xtquant) 适配接口说明
│       │   └── services/
│       │       ├── validator.py          # 网关侧基础清洗（OHLC、时间规范化、名称留存）
│       │       ├── cache.py              # TTL + Singleflight 内存缓存（防并发穿透上游）
│       │       └── market_service.py     # 编排层：聚合快照、降级标记、健康检查
│       └── tests/
│           ├── test_symbols.py
│           ├── test_validator.py
│           └── test_api_contract.py      # Mock Provider 的全接口契约测试
├── scripts/
│   └── start-gateway.ps1                 # [新增] Windows 独立拉起 Python 网关调试脚本
└── src/
    ├── market/
    │   ├── gatewayManager.js             # [新增] Windows/本机 Python 子进程启动、探活、退避重启、优雅关闭
    │   ├── gatewayClient.js              # [新增] Node 侧 HTTP 客户端（超时、熔断、鉴权、健康探测）
    │   ├── gatewaySources.js             # [新增] 实现 dailySources / minuteSources 接口规范的网关源
    │   ├── sources.js                    # [改造] 抽出纯 fetch HTTP 读取能力，解除对 Playwright context 的强依赖
    │   └── history.js                    # [微调] 注入网关源 + 按当前运行模式校验缓存来源域围栏
    ├── store.js                          # [微调] 记录 lastMarketMode、回滚时失效 gateway 日线缓存与来源域隔离
    ├── marketData.js                     # [改造] 支持 FINSOFT_MARKET_MODE=sandbox|hybrid|gateway
    └── main.js                           # [改造] 托管 gatewayManager，在现有 GET /api/state 暴露 marketGateway 状态
```

---

## 4. Python 行情网关 REST API 契约（`/v1`）

### 4.1 公共约定
- **默认监听**：`127.0.0.1:43229`（通过 `MARKET_GATEWAY_HOST` / `MARKET_GATEWAY_PORT` 配置；由 Node 托管启动时默认使用配置端口或在冲突时报错明确提示）。
- **鉴权**：若配置了 `MARKET_GATEWAY_TOKEN`，所有非 `/v1/health` 请求（含内部 `/v1/shutdown`）须携带 `X-Gateway-Token` 请求头。
- **时区与时间格式**：
  - `quoteDate` / `date`：上海交易日期 `YYYY-MM-DD`；
  - `quoteObservedAt` / `serverTime`：Unix 毫秒时间戳（`int`，严格按 `Asia/Shanghai` `+08:00` 转换）。例如：北京时间 `2026-11-30 14:30:00`（周一）对应 `1796020200000`；上一交易日为 `2026-11-27`（周五）；
  - 分钟柱 `ts`：`YYYY-MM-DD HH:MM`（上海时间收盘点，如 `10:00`、`10:30`、`15:00`）。
  - 收盘分钟结束后才返回该分钟柱。例如 `10:30` 柱最早从上海时间 `10:31:00` 起可用，网关与桌面端采用同一界限。
- **标的编码兼容**：
  - 请求参数同时接受标准码 `CN.SH.600519`、腾讯码 `sh600519`、东财码 `1.600519`；
  - 响应中统一输出 `instrumentId`、`secid`、`tencentCode`、`code`、`market`（`SH|SZ|BJ`）。
- **统一响应信封**：
  ```json
  {
    "ok": true,
    "serverTime": 1796020200000,
    "source": "gateway-tdx",
    "upstreamVendor": "tdx",
    "degraded": false,
    "warnings": [],
    "data": {}
  }
  ```
- **统一错误响应**：
  ```json
  {
    "ok": false,
    "serverTime": 1796020200000,
    "error": {
      "code": "provider_unavailable",
      "message": "TDX 行情节点暂不可用",
      "retryable": true
    }
  }
  ```
  标准错误码：`invalid_symbol`、`invalid_request`、`unsupported_mode`（400），`unauthorized`（401），`symbol_not_found`（404），`rate_limited`（429），`data_missing`、`provider_unavailable`、`market_verification_required`（502），`gateway_timeout`（504）。`data_missing` 表示有效响应缺少所需数据。上游限流、验证与超时保留各自的错误码及恢复提示。

---

### 4.2 端点详细定义（可直接用作契约测试夹具）

> 以下示例统一锚定 **2026-11-30（周一）14:30:00 +08:00**（`1796020200000`），上一完整交易日为 **2026-11-27（周五）**。报价等示例中的通达信属于完整阶段的候选来源。

#### 1) 健康检查：`GET /v1/health`
用于 `gatewayManager` 启动就绪探测、运行期探活以及挂载到 `GET /api/state`。`status` 表示网关进程状态，数据源状态按能力记录。有效竞价参考价可恢复报价来源状态。单标缺失、无价和过期报价不刷新成功时间。整窗校验失败且无有效回退时记录来源异常。镜像正常缺柱时，其他镜像的传输错误保留为本次请求的错误细节，不据此判定供应商故障。
```json
{
  "ok": true,
  "serverTime": 1796020200000,
  "data": {
    "status": "ok",
    "uptimeSec": 3620,
    "providers": {
      "tencent": {
        "upstreamVendor": "tencent",
        "capabilities": {
          "quotes": { "ready": true, "lastAttemptAt": 1796020198000, "lastSuccessAt": 1796020198000 },
          "daily:raw": { "ready": false, "lastAttemptAt": 1796020199000, "lastSuccessAt": 1795775700000 }
        }
      },
      "sina": {
        "upstreamVendor": "sina",
        "capabilities": {}
      }
    }
  }
}
```
> 注：`1795775700000` = `2026-11-27T18:35:00+08:00`（上一交易日周五盘后定稿拉取完成时间）。

#### 2) 批量实时报价：`POST /v1/quotes/batch`
替代现有单标东财轮询与批量报价抓取，同时支持股票、ETF 和五大核心指数。请求列表中的标的须**全部**出现在 `items` 或 `missing` 之一中，不得静默丢弃。
- **请求体**：
  ```json
  {
    "symbols": ["sh000001", "sh600519", "sh510300"],
    "provider": "auto"
  }
  ```
- **响应 `data`**（请求 3 项、返回全部 3 项，`missing` 为空）：
  ```json
  {
    "items": [
      {
        "instrumentId": "CN.SH.000001",
        "secid": "1.000001",
        "tencentCode": "sh000001",
        "market": "SH",
        "code": "000001",
        "kind": "index",
        "name": "上证指数",
        "nameVerified": true,
        "source": "gateway-tdx",
        "upstreamVendor": "tdx",
        "quoteDate": "2026-11-30",
        "quoteObservedAt": 1796020195000,
        "price": 3326.5,
        "prevClose": 3300.0,
        "open": 3305.2,
        "high": 3334.8,
        "low": 3298.4,
        "volume": 382450000,
        "amount": 542100000000,
        "change": 26.5,
        "pctChange": 0.8,
        "turnoverRate": null,
        "peDynamic": null,
        "pb": null,
        "limitUp": null,
        "limitDown": null,
        "qualityFlags": []
      },
      {
        "instrumentId": "CN.SH.600519",
        "secid": "1.600519",
        "tencentCode": "sh600519",
        "market": "SH",
        "code": "600519",
        "kind": "stock",
        "name": "贵州茅台",
        "nameVerified": true,
        "source": "gateway-tdx",
        "upstreamVendor": "tdx",
        "quoteDate": "2026-11-30",
        "quoteObservedAt": 1796020195000,
        "price": 1520.5,
        "prevClose": 1508.0,
        "open": 1510.0,
        "high": 1525.0,
        "low": 1506.2,
        "volume": 28450,
        "amount": 4318200000,
        "change": 12.5,
        "pctChange": 0.83,
        "turnoverRate": null,
        "peDynamic": null,
        "pb": null,
        "limitUp": null,
        "limitDown": null,
        "qualityFlags": []
      },
      {
        "instrumentId": "CN.SH.510300",
        "secid": "1.510300",
        "tencentCode": "sh510300",
        "market": "SH",
        "code": "510300",
        "kind": "etf",
        "name": "沪深300ETF",
        "nameVerified": true,
        "source": "gateway-tdx",
        "upstreamVendor": "tdx",
        "quoteDate": "2026-11-30",
        "quoteObservedAt": 1796020195000,
        "price": 4.125,
        "prevClose": 4.08,
        "open": 4.09,
        "high": 4.138,
        "low": 4.075,
        "volume": 6120400,
        "amount": 2518400000,
        "change": 0.045,
        "pctChange": 1.1,
        "turnoverRate": null,
        "peDynamic": null,
        "pb": null,
        "limitUp": null,
        "limitDown": null,
        "qualityFlags": []
      }
    ],
    "missing": []
  }
  ```
- **关键约束**：
  - `volume` 统一换算为 **手（lots，100 股 = 1 手）**，与现有 [sources.js](../src/market/sources.js) 口径完全一致；
  - `price` 缺失或 `<= 0` 时不得用 `prevClose` 替代，必须明确返回 `price: null` 并写入 `qualityFlags: ["missing_price"]`；
  - `quoteObservedAt` 使用上游时间，按交易日历和交易时段判断报价时效。`receivedAt` 只记录网关接收时间。非交易时段可保留最近交易日的有效收盘报价。
  - 竞价缺失开、高、低价时保留 `null`，有效参考价照常返回。`quoteTradePending` 标明竞价或零成交状态。已提供的价格与供应商限价须通过交易所限价核验，开、高、低价含非有限数值或限价异常时，报价标为无效。腾讯指数限价的 `-1` 表示不适用。
  - `nameVerified` 表示在该报价时点拿到可核验的证券简称，包含 `*ST`、`ST` 和退市简称。消费方按当前交易日要求判断该名称能否用于资格校验。
  - `volumeRatio` 取腾讯量比字段。涨跌额按证券最小报价单位对应的小数位输出，涨跌幅保留两位小数。

#### 3) 大盘全景快照：`GET /v1/market/overview`
聚合核心指数 + 沪深广度 + 两市成交额 + 行业板块，网关侧对公共数据做 10~30s 单飞缓存。
- **响应 `data`**：
  ```json
  {
    "indices": [
      "...同 batch quote 结构，包含 sh000001 / sz399001 / sz399006 / sh000300 / sh000852..."
    ],
    "breadth": {
      "quoteDate": "2026-11-30",
      "quoteObservedAt": 1796020190000,
      "source": "gateway-tdx-breadth",
      "upstreamVendor": "tdx",
      "coverage": { "sh": true, "sz": true },
      "upCount": 3120,
      "downCount": 1950,
      "flatCount": 140,
      "totalCount": 5210,
      "upRatio": 61.54
    },
    "totalAmount": {
      "value": 1256000000000,
      "quoteDate": "2026-11-30",
      "quoteObservedAt": 1796020195000,
      "upstreamVendor": "tdx",
      "coverage": { "sh": true, "sz": true }
    },
    "sectors": {
      "quoteObservedAt": 1796020180000,
      "upstreamVendor": "10jqka",
      "verified": true,
      "top": [{ "name": "半导体", "pctChange": 3.42, "mainNetInflow": 2850000000 }],
      "bottom": [{ "name": "煤炭行业", "pctChange": -1.21, "mainNetInflow": -640000000 }]
    }
  }
  ```
- **关键约束**：
  - `upRatio` 严格沿用 [snapshot.js](../src/market/snapshot.js#L55-L57) 现有公式：`+(100 * upCount / (upCount + downCount)).toFixed(2)`（剔除平盘家数：`100 * 3120 / (3120 + 1950) = 61.54`，`totalCount = 5210`）；
  - `breadth`、`totalAmount`、`sectors` 各自携带独立 `quoteObservedAt`、`upstreamVendor` 与 `coverage`，任意子模块抓取失败时置 `null` 并在顶层标 `degraded: true`，绝不伪造单边广度或拖垮五大指数。

#### 4) 日 K 线：`GET /v1/kline/daily`
- **查询参数**：
  - `symbol`（必填，如 `sh600519`）
  - `mode`：`raw`（不复权）| `qfq`（前复权），默认 `raw`
  - `limit`：`2`–`800`，默认 `300`。相邻两柱可用于历史除权核验。
  - `provider`：`tencent`、`sina`、`eastmoney`、`sohu` 和 `auto`，默认 `auto`。新浪仅支持沪深不复权日 K，搜狐仅支持沪深个股不复权日 K。
  - `through`：可选 `YYYY-MM-DD`，要求返回窗口实际包含该交易日。无效日期、未来日期、已知休市日和指数前复权均在发起上游请求前返回 `400`。上下游日线日期使用相同交易日历，额外休市日可配置在 `MARKET_GATEWAY_HOLIDAYS`。
- **响应 `data`**（上一完整交易日为周五 `2026-11-27`）：
  ```json
  {
    "instrumentId": "CN.SH.600519",
    "tencentCode": "sh600519",
    "source": "gateway-tencent",
    "upstreamVendor": "tencent",
    "mode": "qfq",
    "lastBarDate": "2026-11-27",
    "bars": [
      { "date": "2026-11-27", "open": 1500.0, "close": 1508.0, "high": 1515.0, "low": 1495.5, "volume": 24100 }
    ]
  }
  ```
- 腾讯前复权日 K 可附带 `exRightPreviousDate`（权益登记日）和 `exRightDistribution`（上游披露的每 10 股派息、送股或转增明细）。Node 核对明细与前后价格后，用于历史回放入账。明细缺失、格式不受支持或与价格证据冲突时，回放保留断点。
- **显式 `provider` 用于独立取证**。日 K 接口返回单一供应商候选窗口。Node 核对标的、价格口径和 `upstreamVendor` 后计入取证。`hybrid` 和 `gateway` 模式要求两个实际独立的上游确认最近交易日的定稿柱。15:05 推进为当日，缺源或价格不一致时，相关功能跨日继续暂停直到证据补齐。

#### 5) 分钟 K 线：`GET /v1/kline/intraday`
- **查询参数**：`symbol`、`period`（`m15 | m30 | m60`）、`limit`（`10`–`800`）、`provider`（`tdx | auto`）。
- **响应 `data`**：
  ```json
  {
    "instrumentId": "CN.SH.600519",
    "source": "gateway-tdx",
    "upstreamVendor": "tdx",
    "period": "m30",
    "bars": [
      { "date": "2026-11-30", "time": "10:00", "ts": "2026-11-30 10:00", "open": 1510.0, "close": 1516.0, "high": 1518.5, "low": 1506.2, "volume": 5120 }
    ]
  }
  ```
- **关键约束**：网关统一按 A 股分钟结束时间对齐（`10:00 / 10:30 / 11:00 / 11:30 / 13:30 / 14:00 / 14:30 / 15:00`），并过滤无效 OHLC；仍交由 Node 侧 `filterCompletedIntradayBars` 和日 K 对账核验后再归档。

#### 6) 个股主力资金流：`GET /v1/capital-flow`
- **查询参数**：`symbols`（逗号分隔，如 `sh600519,sz000001`）。
- **响应 `data`**：
  ```json
  {
    "items": [
      {
        "tencentCode": "sh600519",
        "source": "gateway-eastmoney-fflow",
        "upstreamVendor": "eastmoney",
        "quoteDate": "2026-11-30",
        "quoteObservedAt": 1796020185000,
        "mainNetInflow": 185000000,
        "mainNetRatio": 4.28
      }
    ],
    "missing": ["sz000001"]
  }
  ```
- **关键约束**：必须返回独立 `quoteDate`、`quoteObservedAt` 与 `upstreamVendor`，供 Node 侧将其写入 `signal.levels.quoteDependencies`，防止过期资金流穿透旧信号。

#### 7) 公司公告：`GET /v1/announcements`
- **查询参数**：`symbol`、`limit`（默认 `10`）。
- **响应 `data`**：
  ```json
  {
    "upstreamVendor": "cninfo",
    "items": [
      { "date": "2026-11-27", "title": "关于股份回购进展的公告", "url": "https://www.cninfo.com.cn/..." }
    ]
  }
  ```

#### 8) 受保护的本机优雅停机接口：`POST /v1/shutdown`
- 仅在 `MARKET_GATEWAY_TOKEN` 已设置且请求头 `X-Gateway-Token` 校验通过、来源地址为 `127.0.0.1` 时响应 `202 Accepted`，并在事件循环中触发 `uvicorn.Server.should_exit = True`。
- 用于解决 Windows 下子进程无法稳定响应 POSIX `SIGTERM` 优雅退出的问题（详见第 7 节）。

---

## 5. 关键技术难点与工程细节

### 5.1 通达信（`mootdx`）连接稳定性设计
- **节点池测速与自动切换**：候选节点必须成功返回实时报价和日 K，再按延迟排序。请求失败或超时时切换节点。首轮 Windows 验证中，四个样本节点均未取得可用报价与日 K。
- **连接池与线程安全**：TDX TCP Socket 不宜高并发裸共享，网关内部使用固定小池（2~4 条长连接 + 队列/锁调度）隔离并发请求，避免粘包。
- **指数与股票接口区分**：在 TDX 协议中，股票/ETF 使用 `bars` / `quotes`，指数（如 `sh000001`、`sz399001`）需走 `index_bars`（`market=1/0` + 对应指数代码），由 `tdx_provider.py` 按 `kind` 透明路由。

### 5.2 前复权及收盘定稿

- 股票前复权使用数据源直接提供的序列。上游有效响应缺少该标的前复权数据时返回 `502 data_missing`。
- Node 接入后发现除权或历史价格口径变化时，应先失效旧日 K 和依赖缓存，再整窗重拉并核验，确认新版本后重算。盘中临时柱仅用于盘中判断。
- 交易日 15:05 起必须取得当日收盘柱。缺失、只有一个独立来源或来源不一致时，暂停受影响的评分、推送及回测并提示原因。第二个独立来源到达且核验通过后恢复。

### 5.3 `BaoStock` 串行化封装
- `baostock` Python SDK 内部维护全局 Socket 连接，**非线程安全**。
- 在 `baostock_provider.py` 内使用单线程执行器（`ThreadPoolExecutor(max_workers=1)`）串行化 `login` / `query_history_k_data_plus` / 断线重连，并对同一 `(symbol, mode, date)` 做结果缓存（盘中只查一次，盘后 17:30 后刷新）。

### 5.4 ST 名称独立核验保障
- 腾讯批量接口提供证券简称和上游时间。通达信标准报价记录缺少可直接核验的交易日期和证券简称，需独立取得这两项凭证。`quoteObservedAt` 与网关 `receivedAt` 分开存储，缺少可核验的日期或名称时保留缺失状态。
- Node 侧在回测、绑定策略、扫盘入口一律校验真实名称；即使处于非交易时段或报价暂不可交易，只要拿到已核验的当前名称（如 `*ST测试`），立即触发 [input.js](../src/input.js) 的 ST 拦截，杜绝“报价过期时回退为 6 位代码绕过 ST 检查”。

---

## 6. Node.js 侧适配改造清单

Phase 1 保持对现有业务层**最小改动**，所有改动集中在采集边界、进程托管与状态接口：

| 文件 | 改造动作 | 具体内容 |
| :--- | :--- | :--- |
| **`src/market/gatewayManager.js`**（新增） | 本机 Python 网关托管 | 根据 `FINSOFT_MARKET_MODE` 和 `FINSOFT_GATEWAY_MANAGED` 决定是否拉起本机 Python 网关；负责注入一次性 Token、启动探活、运行期探活与退避重启、关闭时 `POST /v1/shutdown` + 超时 `taskkill /T /F`。 |
| **`src/market/gatewayClient.js`**（新增） | 轻量 HTTP 客户端 | 使用 Node 24 原生 `fetch` + `AbortSignal.timeout` 调用 `FINSOFT_GATEWAY_URL`（默认 `http://127.0.0.1:43229`）；实现 30s 短熔断（连续 3 次网络失败暂标不可用，避免拖慢扫盘）和 `health()` 探测。 |
| **`src/market/gatewaySources.js`**（新增） | 适配 `MarketHistory` 与实时接口 | 导出 `createGatewayDailySources(client)`（返回 `[gatewayTdx, gatewayBaostock]`，显式声明 `upstreamVendor`）和 `createGatewayMinuteSources(client)`；同时导出批量报价、大盘全景、资金流、公告读取方法。 |
| **`src/market/sources.js`**（小改） | 解除腾讯/新浪对 Playwright 的强依赖 | `readApiResponse` 在 `context == null` 时回退到 Node 24 原生 `fetch`，让腾讯批量报价与腾讯/新浪历史备份在**无 Chrome 沙盒**状态下直接工作。 |
| **`src/market/history.js` & `src/store.js`**（小改） | 模式缓存隔离与来源域围栏 | 在 `settings` 记录 `lastMarketMode`；为 `market_daily_references` 增加 `sourceDomain`（`sandbox \| gateway`）；模式切换时自动失效异域 `market_daily_history` 并隔离参考锚点（详见 7.3 节）。 |
| **`src/marketData.js`**（改造） | 支持三模式采集切换 | 构造函数接收 `{ mode, gatewayClient }`，按 `sandbox` / `hybrid` / `gateway` 路由实时、历史、资金流与公告请求，并在 `gateway` 模式下跳过 `#withPrimarySandbox`。 |
| **`src/main.js`**（改造） | 装配生命周期 + 接入现有 `GET /api/state` | 在 `startLocalServer()` 初始化并启动 `gatewayManager`，在 `app.close()` 中有序关闭网关；**复用现有 `GET /api/state`**（[main.js:148-178](../src/main.js#L148-L178)，含 `?health=1` 快速轮询分支），新增 `marketGateway` 字段暴露模式、就绪态、活跃 TDX 节点与降级信息（不另造 `/api/status`）。 |
| **`desktop/AppTray.cs`**（微调） | Windows 进程树保护与环境透传 | 维持由 Node 单一入口拉起网关，托盘新增 Job Object（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）绑定 `worker` 进程树，透传 `FINSOFT_MARKET_MODE` 等配置，并更新退出提示文案（涵盖释放行情网关与沙盒）。 |

---

## 7. Windows 启动、生命周期管理与回滚缓存隔离

### 7.1 进程托管归属（为什么由 Node 统一托管 Python）
现有托盘 [AppTray.cs:75-123](../desktop/AppTray.cs#L75-L123) 仅启动单个 `runtime\node.exe src\main.js --desktop` 并通过 stdin/stdout 控制启停；开发者命令行直接执行 `npm start` 时不经过托盘。因此采用**单一父进程托管模式**：
- **默认托管模式（`FINSOFT_GATEWAY_MANAGED=1`，非 `sandbox` 模式下默认开启）**：由 Node 进程内的 `gatewayManager.js` 拉起、探活和关闭 Python 网关，确保**托盘启动**与**命令行启动**行为完全一致。
- **外置独立模式（`FINSOFT_GATEWAY_MANAGED=0`）**：用于调试（手动运行 `scripts/start-gateway.ps1`）或未来 Phase 2 Docker/VPS 独立部署，Node 仅通过 `FINSOFT_GATEWAY_URL` + `FINSOFT_GATEWAY_TOKEN` 连接，不负责启停。
- **Windows 桌面发布目录约定**：
  ```text
  <发布目录>/
  ├── FinancialSoft.exe          # WinForms 托盘
  ├── app/                       # Node.js 源码与 public/
  ├── services/market-gateway/   # Python 行情网关源码
  └── runtime/
      ├── node.exe               # 内置 Node 24
      └── python/python.exe      # 内置嵌入式 Python 3.11+（或打包后的 runtime/market-gateway.exe）
  ```

### 7.2 启动、探活与优雅关闭时序
1. **启动与就绪探活**：
   - `startLocalServer()` 先校验数据目录锁（命名管道）并打开 `finsoft.sqlite`，再在 `mode !== 'sandbox' && managed` 时调用 `gatewayManager.start()`。
   - `gatewayManager` 生成 32 字节一次性随机 `MARKET_GATEWAY_TOKEN`，通过环境变量传给子进程，启动 `uvicorn app.main:app --host 127.0.0.1 --port <port>`（`windowsHide: true`）。
   - 以 250ms 间隔轮询 `GET /v1/health`（上限 15s）：
     - 成功：标记 `ready = true`，继续监听端口并向托盘发送 `{"type":"ready", ...}`；
     - 超时：`hybrid` 模式记录降级告警并放行 Node 启动（自动走回退源）；`gateway` 模式仍放行控制台启动以便用户排障，但将 `marketGateway.ready = false` 写入 `GET /api/state` 并在扫盘时暂停依赖网关的决策。
2. **运行期探活与自愈**：
   - 每 15s 调用一次 `GET /v1/health` 更新 `marketGateway` 缓存态；
   - 若 Python 子进程意外退出，采用与 `AppTray.cs` 一致的指数退避自动拉起（2s / 4s / 8s / 16s / 30s，最多 5 次）；若端口占用等不可重试错误则停止重启并在 `GET /api/state` 告警。
3. **优雅关闭与孤儿进程防线**：
   - **正常退出链路**：`AppTray.Quit()` → 给 Node 写入 `exit` → [main.js:223-233](../src/main.js#L223-L233) `app.close()` 按序执行：`server.close()` + `scanner.stop()` → **`gatewayManager.stop()`** → `sandbox.closeAll()` → `store.close()` → `releaseLock()`。
   - **Windows 优雅停机**：`gatewayManager.stop()` 优先向 `http://127.0.0.1:<port>/v1/shutdown` 发送带一次性 `X-Gateway-Token` 的 POST 请求（规避 Windows 下 `child.kill('SIGTERM')` 直接强杀导致 `BaoStock` 连接和文件句柄未清理的问题），等待子进程在 3s 内退出；若超时则执行 `taskkill /PID <pid> /T /F` 强制清理整棵子进程树。
   - **强杀兜底（Job Object）**：[AppTray.cs](../desktop/AppTray.cs) 为每次启动的 `worker`（Node）创建启用 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job。最后一个 Job 句柄关闭时，Windows 回收该进程树。托盘仍运行而 Node 单独退出时，`OnWorkerExit` 须先关闭该 worker 的 Job，再安排重启。

### 7.3 灰度切换、回滚与 SQLite 缓存隔离

> **核心风险**：`market_daily_history` 与 `market_daily_references`（[store.js:629-668](../src/store.js#L629-L668)）持久化在同一个 `finsoft.sqlite` 中。如果仅把 `FINSOFT_MARKET_MODE` 从 `gateway` / `hybrid` 切回 `sandbox`，`MarketHistory.#read()` 看到旧记录 `valid=1` 且日期最新，就会**直接复用网关写入的日 K 缓存**；即便强制重拉，网关写入的 `market_daily_references (confirmed=1)` 也可能因细微复权/收盘差异反过来否决旧沙盒源。

为此在 Phase 1 强制落实 **三层隔离机制**：

1. **读取期来源域围栏（Source-Set Fence）**：
   - `MarketHistory` 读取 `previous = store.readMarketHistory(symbol)` 时检查 `previous.sources`：
     - `sandbox` 模式下，只要 `previous.sources` 包含任一 `gateway-*` 来源，立即视为不可复用缓存并触发重拉；
     - 同样，校验通过写入 `market_daily_history` 时保留 `sources` 列表与 `sourceDomain`（`sandbox | gateway`）。
2. **模式切换自动失效（Mode Transition Invalidation）**：
   - 在 `settings`（内部 meta 键 `lastMarketMode`）记录上次运行模式。启动时若检测到 `lastMarketMode !== currentMode`（尤其从 `hybrid`/`gateway` 回滚至 `sandbox`）：
     - 对 `market_daily_history` 中 `sourceDomain = 'gateway'`（或 `sources` 含 `gateway-*`）的行执行 `SET valid = 0`（**不清空表、不重置 `priceRevision`**，确保依赖旧日线版本的信号、雷达与回测版本校验自动失效并要求重扫）；
      - 在新库中按 `(sourceDomain, symbol)` 存储日 K，按 `(sourceDomain, symbol, date)` 存储参考价，读写均限定来源域，避免模式切换时覆盖其他来源域的记录；
     - 未来开启分钟归档时，`intraday_bars` 按同样 `sourceDomain` 隔离或随日线版本重建；
     - **零影响范围**：用户自选与持仓账本（`watchlist`）、历史信号归档（`signals`）、推送日志（`email_logs`）、定时任务（`plans`）与阈值设置完整保留。
3. **灰度双跑期物理隔离（强烈推荐）**：
   - Step 1 联调与 Step 2 双跑期，直接使用独立数据目录启动验证实例（例如 `FINSOFT_DATA=%LOCALAPPDATA%\FinancialSoft-GatewayTrial`），与生产 `finsoft.sqlite` 物理隔离，待对账通过后再切正式目录。

### 7.4 灰度晋级与回滚步骤

| 阶段 | 环境变量配置 | 运行行为 | 退出 / 晋级条件 |
| :--- | :--- | :--- | :--- |
| **Step 1：隔离契约验证** | 独立 Python 服务，本机回环地址 | 跑通健康检查、批量报价和日 K，验证沪深同号、北交所和沪深 ETF | Python 契约测试通过并记录实际可用的供应商及每类标的覆盖结果 |
| **Step 2：双跑灰度** | `FINSOFT_MARKET_MODE=hybrid` | 实时与日 K 优先走 Python 网关，失败自动降级旧沙盒。相同 `upstreamVendor` 只验证采集链路解析一致性，另用不同 `upstreamVendor` 做行情对账 | 连续 3~5 个交易日盘中零崩溃、零验证页中断，独立来源对账达到下方运行指标。缺少独立来源的品类继续隔离验证 |
| **Step 3：去沙盒上线** | `FINSOFT_MARKET_MODE=gateway` | 停止拉起 Playwright 东财主沙盒，内存释放；仅保留手动沙盒作应急或移除 | 连续 5 个交易日稳定运行；之后可将 `playwright-core` 降为可选依赖或移除 |
| **紧急回滚** | 改回 `FINSOFT_MARKET_MODE=sandbox` 并重启 | 启动时自动触发 7.3 节缓存失效与 `sourceDomain` 隔离，立即恢复旧沙盒采集 | 无需手动删库，用户持仓/配置零丢失，首次扫盘后全部日线与信号恢复 `sandbox` 口径 |

---

## 8. 验收标准与测试清单

### 8.1 自动化测试覆盖
1. **Python 网关单元测试（`pytest`）**：
   - `symbols.py`：沪/深/北交所股票、ETF、指数互转及非法代码拦截；
   - 日 K：复权模式、标的身份、整窗 OHLC、重复日期和 `through` 窗口约束，缺少前复权时禁止使用不复权柱顶替；
   - `validator.py`：缺现价不回退昨收、非法 OHLC 拒收、ST 名称保留、广度 `upRatio = 100 * up / (up + down)`；
   - `api_contract`：全部 8 个 `/v1/*` 端点（含 `POST /v1/quotes/batch` 全量命中与部分进入 `missing`、`GET /v1/market/overview` 降级 `degraded: true`、`POST /v1/shutdown` Token 校验）。
2. **Node.js 集成与回归测试（`npm test`）**：
   - Mock HTTP server 模拟 Python 网关，覆盖：`gateway` 模式全链路扫盘（不启动 Chrome）、`hybrid` 模式网关故障自动降级、`GET /api/state`（含 `?health=1`）返回 `marketGateway` 状态、网关返回过期资金流被信号依赖拦截、网关返回 `*ST` 名称在回测与扫盘入口均正确拦停、`gateway-tdx` + `gateway-baostock` 双源日 K 核验入库；
   - 模式回滚测试：先在 `gateway` 模式写入 `market_daily_history` 与 `market_daily_references`，切回 `sandbox` 重启后验证不会复用 `gateway` 日线缓存、也不会被 `gateway` 参考价阻塞旧源恢复；
   - Windows 托管测试：验证 `gatewayManager` 启动探活、异常退出退避重启、以及 `app.close()` 优雅关闭后无残留子进程；
   - 仓库现有全部 `node --test` 用例 100% 通过。

### 8.2 运行指标验收
- **零验证页依赖**：`gateway` 模式下完成大盘扫盘、自选股扫盘、18-ETF 轮动雷达、日线回测全程不启动 Chrome。
- **性能与资源**：
  - 批量 30 只标的实时报价端到端耗时 `< 800ms`；
  - 常驻总内存（Node + Python 网关）控制在 `< 250 MB`（较常驻 Chrome 沙盒显著下降）。
- **数据一致性**：
  - 不同 `upstreamVendor` 的实时价偏差 `< 0.5%`（盘中同秒采样）。同源镜像及腾讯网关与腾讯沙盒的结果只计一次供应商；
  - 盘后定稿日 K 经两个可用且独立的上游确认，缺少合格数据时暂停受影响功能，无越界历史柱入库。

---

## 9. 面向 Phase 2 / Phase 3 的衔接预留

Phase 1 完成后，下列演进均可直接基于本文档的契约推进，无需推翻改造：
- **切换券商 `miniQMT (xtquant)`**：仅在 `services/market-gateway/app/providers/qmt_provider.py` 实现 `MarketProvider` 基类（声明 `upstreamVendor = "qmt"`），`/v1/*` 契约与 Node 侧零改动。
- **Phase 2（7×24 云端/NAS 常驻 + Parquet/DuckDB）**：将网关以 `FINSOFT_GATEWAY_MANAGED=0` 独立部署并增加盘后定稿定时任务写入 Parquet，`/v1/kline/daily` 优先读本地定稿 Parquet 库，Node 侧无需感知底层存储变化。
- **重新开启分钟行情**：网关 `/v1/kline/intraday` 稳定运行后，在 Node 侧补齐盘中缺柱检查与信号分钟版本绑定，即可安全打开 `MINUTE_PRICES_ENABLED = true`。
