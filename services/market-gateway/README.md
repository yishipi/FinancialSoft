# FinancialSoft 行情网关

首轮迭代提供批量报价、不复权和前复权日 K，以及健康检查。服务独立启动，行情来自腾讯和新浪，使用 HTTP，免启动浏览器。

## Windows 启动

在本目录执行，使用 Python 3.11 或更新版本。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install '.[test]'
.\.venv\Scripts\python.exe -m pytest -q
.\.venv\Scripts\python.exe -m app.server
```

也可在仓库根目录运行 `powershell -ExecutionPolicy Bypass -File scripts/start-gateway.ps1` 一键启动调试；若需配合 Node 端切换行情模式，可在启动 Node 服务时设置 `FINSOFT_MARKET_MODE=hybrid` 或 `gateway`（默认 `sandbox`）。

绑定非回环地址须设置 `MARKET_GATEWAY_TOKEN`。配置令牌后，业务请求须携带 `X-Gateway-Token`。无令牌探活返回进程状态及各来源最近的取数结果，托管端带有效令牌可核验进程实例。缓存命中不更新供应商健康记录。单飞短 TTL 缓存可通过 `MARKET_GATEWAY_QUOTE_CACHE_SEC`（默认 `2`）与 `MARKET_GATEWAY_DAILY_CACHE_SEC`（默认 `15`）调节。

网关随包携带项目内置休市表和交易所限价数据。独立运行时可用 `MARKET_GATEWAY_HOLIDAYS` 补充休市日，使用 `YYYY-MM-DD`，可用空白、中英文逗号或分号分隔。无效日期会被忽略。修改 Node 侧内置交易规则后，在仓库根目录运行 `node scripts/sync-gateway-market-rules.js` 更新网关随包数据。

## 接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET /v1/health` | 查询进程状态及各独立上游（`tencent` / `sina` / `sohu` / `eastmoney` / `cninfo`）的 `capabilities`。有效竞价报价可恢复报价能力。单标无匹配、无价或旧报价不会刷新成功时间。 |
| `POST /v1/quotes/batch` | 请求体示例 `{"symbols":["sh000001","sz000001","bj920002"]}`。按标的返回 `items` 和 `missing`。 |
| `GET /v1/kline/daily` | 参数为 `symbol`、`mode=raw\|qfq`、`limit=2–800`、`provider=auto\|tencent\|sina\|eastmoney\|sohu`。可选 `through=YYYY-MM-DD` 要求窗口覆盖指定日期。`eastmoney` 支持沪深及北交所 `raw`/`qfq`，`sohu` 支持沪深个股 `raw`。 |
| `GET /v1/kline/intraday` | 参数为 `symbol`、`period=5m\|15m\|30m\|60m`、`limit=10–800`、`provider=auto\|eastmoney\|sina`。返回带 `time` 和 `ts` 的已收盘柱。当前在途柱可省略，尚未开柱的未来时间、休市和非周期收盘时间会触发整窗拒收。`auto` 下东财受限时沪深回退新浪。 |
| `GET /v1/market/overview` | 返回五大核心指数。沪深两市涨跌平计数完整且有效时才返回合并广度。 |
| `GET /v1/fund-flow` | 参数 `symbol`，返回带分钟观测时间戳的有效主力资金净流入。单标无数据或过期返回 `data_missing`，字段损坏或时间超前返回来源异常。 |
| `GET /v1/announcements` | 参数 `symbol`、`limit=1–20`，优先东财公告，失败时沪深股票回退巨潮官方公告（`cninfo`）。指数请求返回 `400 unsupported_mode`。 |
| `POST /v1/shutdown` | 仅接受本机回环（`127.0.0.1` / `::1`）且携带有效 `X-Gateway-Token` 的停机请求，返回 `202` 并触发 Windows 友好优雅退出。 |
| `PUT /v1/calendar` | 本机托管进程用有效令牌同步额外休市日，请求体为 `{"holidays":"YYYY-MM-DD"}`。同步后按新日历重新取数。 |

标的接受 `CN.SH.600519`、`sh600519`、`600519.SH`、`1.600519` 等带市场标识的编码，`0.830799` 等北交所旧码可用于行情查询。报价的 `quoteObservedAt` 来自上游，`receivedAt` 表示网关收到响应的时间。`nameVerified` 表示上游在 `quoteDate` 提供了可核验的简称，ST 和退市名称照常返回，供交易资格门禁处理。`quoteUnverified` 标识无效或过期行情，`quoteTradePending` 标识竞价参考价或零成交状态。竞价缺少的开、高、低价保留为 `null`。若这些字段出现非有限数字，或限价异常，报价将标为无效。腾讯指数限价中的 `-1` 表示不适用。

日 K 返回单一供应商的候选窗口。`auto` 优先腾讯，沪深不复权日 K 在腾讯不可用或缺少所需日期时查询新浪。`through` 必须是截至今天的交易日，腾讯和搜狐用它作为取数截止日，返回窗口必须实际包含该日。周末和已配置的休市日都按交易日历校验。股票与 ETF 的前复权采信供应商直接提供的序列，指数只支持不复权。Node 的 `hybrid` 和 `gateway` 模式要求两个独立上游确认最近交易日的定稿柱，网关候选源按腾讯、新浪、东财、搜狐顺序核验。交易日 15:05 起最近定稿日推进为当日，缺乏确认时持续暂停到证据补齐。

上游限流返回 `429 rate_limited`，超时返回 `504 gateway_timeout`，腾讯验证页返回 `502 market_verification_required`。上游有效响应缺少所需数据时返回 `502 data_missing`，网络或响应故障返回 `502 provider_unavailable`。非法日期或不支持的价格口径返回 `400`。
