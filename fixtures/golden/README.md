# Rust 迁移黄金测试夹具

使用 `node scripts/export-golden-fixtures.js` 从 Node 引擎重新导出，用 `node scripts/export-golden-fixtures.js --check` 验证仓库中的 JSON 与当前引擎输出一致。比较时统一 LF 和 CRLF 换行。导出使用固定合成行情，无需用户数据或上游行情。

在仓库根目录运行 `cargo test -p finsoft-core --locked --test golden`。Rust 直接读取下列六组夹具，以同一份输入重新计算结果，再比较逐日记录、逐笔成交和汇总字段。

| 文件 | 验收场景 |
| --- | --- |
| `corporate-actions.json` | 持仓跨现金派息和送转，核验现金、股数、逐日权益和吊灯三个阶段 |
| `strategies.json` | 三套保留策略在同一组 OHLCV 与基准上的指标、实际信号和成交 |
| `execution-min-5.json`、`execution-min-0.json` | 涨停拒买、跌停顺延及同笔订单的最低佣金差异 |
| `t-plus-one.json` | 买入日收盘卖出信号在次日开盘成交，另记录老仓与当日加仓份额的可卖数量 |
| `etf-rotation.json` | 正式 18 只 ETF 池、实际换仓、调仓记录及两个基准 |

每个 JSON 包含 `schemaVersion`、`engine`、`input`、`expected`。轮动输入中的 `etfBars[code]` 同时作为该 ETF 的原价及复权段，`pool` 保留上市日期。单标的 `rawBars` 和 `bars` 分别代表原价与复权价，省略 `rawBars` 时共用一份。`preparedMarket` 代表固定的中间因子，用于隔离撮合与风控行为。三个策略共享输入时，结果在 `expected.strategies[]` 中。

`days` 按时间升序保留每个交易日的净值、现金、股数及吊灯原始价和阶段。`executions` 按处理顺序记录每笔买入和卖出的日期、原始成交价、股数及实际扣费，包含未平仓买单，也保留 ETF 同日先卖后买的顺序。轮动有完整的 `rebalances`，单标有收盘策略动作与尚未完成的买卖方向。未适用的吊灯字段为 `null`。阶段、订单方向、日期、股数及所属证券逐项对应，浮点价格、费用和权益保留引擎值，跨语言比对时可对浮点舍入误差设小容差。
