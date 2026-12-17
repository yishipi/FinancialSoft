# 分钟 K 线三阶段 OCR 审查与独立复核

2026-12-18 · Node 主轨 · 范围 `67101fa..5b5c4b4`

三个本地提交为 `32dafaf`、`f81699f`、`5b5c4b4`。按 OCR delegation 模式解析范围与规则。三个独立红方分别复核采集归档、图表交互、回放与事件。下列行号指向修复前版本。共确认 11 项，High 2 项，Medium 9 项，均已修复。

## High

| 编号 | 文件与行号 | 类别 | 复核证据与处理 |
| --- | --- | --- | --- |
| H1 | `src/market/intradaySources.js:223–238` | bug | 北交所分钟能力过滤误用于历史日线。构造 `bj920002` 的腾讯和东财有效日线，原实现仅记录东财。改由日线适配器判断支持范围，分钟侧继续跳过腾讯北交所。仍须两家独立来源。 |
| H2 | `src/intradayReplay.js:161–165` | bug | 回转 ETF 允许复用份额时绕过持有数量。518880 底仓 100 股、每笔 200 股可反复模拟先卖 200 股。现先卖须有足额底仓，先买后卖与足量回转仍可进行。 |

## Medium

| 编号 | 文件与行号 | 类别 | 复核证据与处理 |
| --- | --- | --- | --- |
| M1 | `src/intradayArchive.js:62–74,125–148` | bug | 两次补档均早于主库定稿，之后只有末日能晋级。旧日修订也可能永久等到下一窗口。重试状态现绑定五日对账指纹，证据变化可重新取证，未变化时保留重试上限。 |
| M2 | `src/intradayArchive.js:53–57`、`src/intradayChart.js:71–94` | bug | 10:30 首源只有两根仍抢占 60 根备源。存储拒收短窗也会把旧图标作新采集。改按上海已收槽选源，缺尾留空，显式标注缓存与滞后，隐藏不适用的持仓线。 |
| M3 | `src/intradayChart.js:85–117`、`public/dialogs.js:128–145` | bug | 除权前日价 10 元，盘中 5 元，无可核验前收仍显示旧中轴与涨跌幅。价格图层要求可靠前收，R-Breaker 还要求紧邻交易日与同一价格口径。 |
| M4 | `src/intradayChart.js:24–36,73`、`public/dialogs.js:204` | bug | 09:29 发请求、09:31 返回仍选昨日。显式选择今天时不请求新数据。交付前重验开盘边界，变化返回 409，钻取今天也继续刷新未定稿数据。 |
| M5 | `src/market/intradaySources.js:93–95`、`public/components/klineChart.js:382–417` | bug | 午休上游预发首个下午桶会抹去上午已收数据。未结束的多分钟桶也可能显示成定稿。现剔除午休提前桶，保留上午，标记形成中的末柱。 |
| M6 | `src/intradayStore.js:217–234` | bug | 内存库改写单根分钟后，回放拒收，图表仍显示已核验。统一读取时校验分钟摘要，失配后拒绝展示和复用，允许重采。该场景仅在人工改写派生库时复现。 |
| M7 | `src/intradayReplay.js:116–132` | bug | 已有实际成交封在反向限价，此后连续封死且尾盘零量，被当作普通未决排除。现记锁板失败，成交价和净收益保留空值。孤立零量、缺槽或已解锁仍无法证明锁板。 |
| M8 | `src/intradayStore.js:153–157`、`src/scanner.js:193–196` | bug | 重启接续只恢复序号和回执，看板触发价被当前价覆盖。现恢复首次触发价、时间和原因。新记录保存毫秒，旧记录用上海交易日和分钟恢复。 |
| M9 | `src/scanner.js:47–52,1025–1029` | bug | 反向波段成功被当作同向已覆盖，误压制冲突解除后的独立推送。现只允许同方向成功回执标记覆盖，反向成功仍阻止本轮重复通知。同步更正原测试以持有动作伪造波段成功的断言。 |

## 覆盖清单

OCR 范围内 `total_files=22`、`reviewed_files=22`、`skipped_files=0`、`coverage_rate=100%`。默认路径规则另排除 5 个测试及文档，均补充核查，三次提交共 27 个文件。以下各项均为 reviewed。

| 项目 | 路径 |
| --- | --- |
| 前端修改 8 | `public/api.js`、`public/app.js`、`public/components/klineChart.js`、`public/dialogs.js`、`public/index.html`、`public/styles.css`、`public/views/shared.js`、`public/views/watchlist.js` |
| 后端新增 7 | `src/intradayArchive.js`、`src/intradayChart.js`、`src/intradayReplay.js`、`src/intradayReplayService.js`、`src/intradayResample.js`、`src/intradayStore.js`、`src/market/intradaySources.js` |
| 后端修改 7 | `src/backtester.js`、`src/intradayLegs.js`、`src/intradayT0.js`、`src/main.js`、`src/market/replay.js`、`src/scanner.js`、`src/store.js` |
| 补查新增 4、修改 1 | `test/intraday-minute.test.js`、`test/intraday-chart-ui.test.js`、`test/intraday-replay.test.js`、`docs/intraday-replay-step3.md`、`docs/project-memory.md` |

## 验证及边界

使用临时目录、内存 SQLite、构造的供应商响应和模拟通知。没有向真实渠道发消息，未读取真实持仓目录，未在实盘或真实供应商环境验收。普通 15:00 先有完整分钟、15:05 后主库补齐双源的路径经独立复测正常。Rust 尚未同步。

| 检查 | 结果 |
| --- | --- |
| `npm test` | 共 579 项，558 通过，21 按默认条件跳过，0 失败 |
| `FINSOFT_BROWSER_TESTS=1` 下执行三阶段、做 T 核心、UI 易用性、自动回测、矩阵和选股共 8 个文件 | 105 通过，0 跳过，0 失败 |
| `node scripts/export-golden-fixtures.js --check` | 6 个黄金夹具一致 |
| `node scripts/sync-gateway-market-rules.js --check` | 通过 |
