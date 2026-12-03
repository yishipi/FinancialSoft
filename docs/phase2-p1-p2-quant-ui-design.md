# P1 + P2 迭代完整设计方案：交互式 K 线图、ATR 自适应风控策略、风格分基准大盘闸门与 ETF 极简轮动回测

> **目标读者**：核心研发 / 后续分步实现与验收阶段  
> **适用仓库**：`FinancialSoft`（A股脉搏，Node.js 24 ESM + SQLite + 零构建前端 + Python 行情网关 + .NET WinForms 托盘）  
> **状态**：开工前设计口径已定稿（已校准费用优先级与免五精度、吊灯止损持久化、带基准代码的版本串、`lightweight-charts@5.2.1` CSP/署名与补拉守卫、ETF 轮动挂单状态机与等权基准口径）  
> **关联文档**：[Phase 1 行情网关设计方案](./phase1-market-gateway-design.md)

---

## 0. 已确认的核心产品与算法决策

以下关键决策已与需求方确认，作为本方案的硬约束，后续实现严格遵照执行：

| 模块 | 决策项 | 已确认方案 |
| :--- | :--- | :--- |
| **全局成本** | 佣金费率与最低佣金配置 | **单边佣金费率（万分之）与最低佣金（元，出厂默认 `5`，可设 `0` 表示免五）完全独立可配置**；优先级统一为 **显式请求值（保留显式 `0`）→ `config.json` 系统配置 → 出厂值**；批量矩阵开始时冻结整套费用参数。 |
| **P1-A** | 交互式 K 线买卖点叠加图 | **本地离线引入 `lightweight-charts@5.2.1` 单文件库到 `public/vendor/`**（关闭内置会注入 `<style>` 的署名徽标，改用页面静态署名并保留 `LICENSE` 与 `NOTICE`）。**首版仅做日 K**；区分复盘展示复权口径与策略时点原始口径；撮合期全量记录买卖点；矩阵请求保持 `includeChart: false`，点击补拉严格沿用该批参数并校验版本与选中态。 |
| **P1-B** | ATR 波动率定仓 + 成本保护线 + 吊灯止盈 | **原有 8 套日 K 策略完全不动**，仅新增第 9 套独立策略 `atr_vol_trend` 引入波动率目标定仓（Volatility Targeting）、按实际持仓股数与双边费用精确反推的**成本保护线**与吊灯移动止盈（Chandelier Exit），并将实盘止损状态完整持久化至 SQLite `watchlist`。 |
| **P2-A** | 大盘闸门按风格分基准 | **仅由新增第 9 套策略 `atr_vol_trend` 使用风格基准**（按标的板块自动匹配 + 支持单标的手动覆盖 + 保留上证 `sh000001` 系统性大跌兜底）；版本串必须携带实际生效的基准代码并全链路统一核验；**原 8 套策略保持原输入与原结果（相同费用参数下逐位不变）**。 |
| **P2-B** | 18 只行业 ETF 轮动策略回测引擎 | **极简轮动：固定 Top 1 + 5 日调仓，弱市禁开新仓、撤销待买单并清仓可成交持仓**（跌停/停牌旧仓继续记为实际持仓并顺延卖单，不引入国债/黄金避险切换）。 |

### 0.1 全局不变量（必须全链路保持）
1. **严格零前视偏差（Zero Lookahead）**：所有策略信号、轮动评分与因子计算只能使用信号日 $t$ 及之前的时点复权窗口；日线信号一律在下一交易日 $t+1$ 开盘价撮合，遵守 A 股 T+1、涨跌停封板、零成交不可撮合、整手买单与真实佣金/最低佣金/滑点/印花税。
2. **原有 8 套零回归与相对排序守恒**：在**相同费用参数（含默认 `commissionRate=0.00025`、`minCommission=5`、`slippageRate=0.001`）**下，原 8 套日 K 策略与 4 套分钟策略的历史回测数值及原 8 套之间的相对排序逐位保持不变；用户主动修改费率或最低佣金后，各策略净收益与排名允许按真实费用变化。第 9 套 `atr_vol_trend` 参与新的 9 策略总榜与对比矩阵。
3. **严格分策略版本一致性（Anti-Stale Binding）**：所有可用于实盘绑定的策略结果均按策略独立签发 `bindingToken`（保留 `bindingRunId`）：原 8 套策略继续校验顶层 `historyVersion`（覆盖标的 + 上证 `sh000001` + 休市日），第 9 套 `atr_vol_trend` 独立校验 `styleHistoryVersion`（在顶层版本基础上额外覆盖「风格基准配置 + 实际生效风格基准代码 + 风格基准版本」）；仅变更风格基准时只使第 9 套旧凭据失效，不影响原 8 套绑定；矩阵补图另行校验包含 `requestedDays` 与选中区间的非空 `snapshotVersion`。
4. **严格 CSP 与离线零构建**：保持 `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'`，禁止任何外网 CDN、禁止 `eval` / `new Function`、禁止运行期动态注入 `<style>` 与业务模板内联 `style="..."` 属性；Windows 打包脚本 `scripts/publish-windows.ps1` 自动包含 `public/vendor/` 全部资源与协议文件。
5. **清晰持久化边界**：系统默认费用配置落在明文 **`config.json`**（与 [src/store.js](../src/store.js) 现有设置持久化一致）；**SQLite** 仅通过 `migrateSchema` 迁移 `watchlist` 的 `benchmarkCode` 与 7 个持仓止损状态字段，无损兼容旧库。

---

## 1. 总体架构与模块全景

```mermaid
flowchart TB
  subgraph UI["前端零构建视图 (public/)"]
    VENDOR["public/vendor/lightweight-charts@5.2.1 (.mjs + LICENSE + NOTICE)"]
    KCHART["public/components/klineChart.js (日K + 指标线 + 止损轨 + 全量买卖点 + 静态署名)"]
    BT["public/views/backtest.js (单标工作台 + 费率/最低佣金 + K线图 + 9策略对比 + ETF极简轮动)"]
    MTX["public/views/backtest.js::renderBacktestMatrix (轻量请求 includeChart=false · 冻结批次费用)"]
    WL["public/views/watchlist.js & dialogs.js (风格基准覆盖) & settings.js (config.json 默认费用)"]
  end

  subgraph Core["Node.js 24 投研与回测引擎 (src/)"]
    COSTS["src/tradingCosts.js (独立 commissionRate + minCommission + 精确成本保护价反推)"]
    BENCH["src/market/styleBenchmark.js (板块→风格基准自动映射与双源核验回退 · 专供第9套)"]
    RISK["src/positionRisk.js (成本保护线 + 吊灯移动止盈 + 持久化状态流转)"]
    FACT["src/strategyFactors.js (双基准大盘闸门 + 20日年化波动率 realizedVol20)"]
    BTE["src/backtester.js (原8套零改动 + 第9套 atr_vol_trend + 撮合期全量标记与展示口径折算)"]
    ROT["src/rotationBacktester.js (18只ETF极简 Top1/5日 轮动回测 · 卖单顺延/买单撤销)"]
    ANA["src/analyzer.js (实盘同源执行第9套策略与风格基准闸门)"]
    COLL["src/marketData.js & src/scanner.js (按需采集风格基准日K与全链路版本写入)"]
    API["src/main.js (/vendor/* 白名单 + 费用优先级解析 + 带基准代码的版本校验 + /api/rotation/backtest)"]
    DB["src/store.js (config.json 费用配置 + SQLite watchlist 迁移 + 信号版本核验)"]
  end

  VENDOR --> KCHART --> BT
  WL --> API
  BT --> API
  MTX --> API
  API --> COLL --> DB
  API --> BTE
  API --> ROT
  COSTS --> BTE
  COSTS --> ROT
  COSTS --> RISK
  BENCH --> COLL
  BENCH --> BTE
  BENCH --> ANA
  FACT --> BTE
  FACT --> ANA
  RISK --> BTE
  RISK --> ANA
  COLL --> ROT
```

---

## 2. 全局基础改造：佣金费率与最低佣金独立可配置

### 2.1 费用参数优先级与批次冻结（唯一口径）
所有回测接口、轮动接口与实盘保护线统一遵循以下三级解析优先级（严格保留显式 `0`）：

$$
\text{显式请求值（如 } 0 \text{）} \;\longrightarrow\; \texttt{config.json}\text{ 中的 }\texttt{settings.tradingCosts} \;\longrightarrow\; \text{出厂默认值}
$$

- **出厂默认值**：`commissionRate = 0.00025`（万 2.5）、`minCommission = 5`（元）、`slippageRate = 0.001`（0.1%）。
- **单标 / 轮动 / 矩阵表单**：表单空白项在请求中传 `undefined`，交由服务端按上述优先级依次回落到 `config.json` 与出厂默认值；用户显式填写 `0`（例如 `最低佣金 = 0` 表示免五，或 `单边佣金 = 0`）时原样透传 `0`，绝不回落。
- **批量矩阵冻结机制**：`runBatchWatchlist` 启动瞬间一次性解析并冻结整套费用参数（`days`、`initialCapital`、`commissionRate`、`minCommission`、`slippageRate`）写入 `batch.params`；整批逐标请求期间即使用户在设置页改了 `config.json` 或改动表单输入框，本批内所有标的及后续「按本批参数重测」「点击单元格补拉 K 线」均严格沿用同一冻结快照，杜绝混入口径。

### 2.2 持久化落点区分（`config.json` vs SQLite）
- **`config.json`（系统默认费用配置）**：沿用 [src/store.js](../src/store.js) 现有 `writeConfigFile` / `settings()` 机制，在 `settings` 中新增 `tradingCosts: { commissionWan: 2.5, minCommission: 5, slippagePct: 0.1 }`，并纳入 `decisionSettingsKey`（修改费用后自动失效旧实盘信号，促使实盘成本保护线按新费率重算）。
- **SQLite**：**不新增设置表**，仅在 `watchlist` 表通过 `migrateSchema` 迁移 `benchmarkCode` 与 7 个持仓止损状态列（见第 4.3 与 4.4 节）。

### 2.3 `src/tradingCosts.js` 函数签名改造
将 [src/tradingCosts.js](../src/tradingCosts.js) 第 3 行硬编码的 `const MIN_COMMISSION = 5;` 改为可透传参数（底层不强行按分舍入，保持与现有撮合精确浮点核算一致）：

```js
export const DEFAULT_COMMISSION_RATE = 0.00025;
export const DEFAULT_MIN_COMMISSION = 5;
export const DEFAULT_SLIPPAGE_RATE = 0.001;

export function tradeFee(gross, commissionRate, stampDutyRate = 0, minCommission = DEFAULT_MIN_COMMISSION) {
  if (!(gross > 0)) return 0;
  const commission = Math.max(minCommission, gross * commissionRate);
  return commission + gross * stampDutyRate;
}

export function saleFee(cash, gross, commissionRate, stampDutyRate, minCommission = DEFAULT_MIN_COMMISSION) {
  return Math.min(cash + gross, tradeFee(gross, commissionRate, stampDutyRate, minCommission));
}

export function affordableBuyShares(cash, price, commissionRate, fractional, symbol, minCommission = DEFAULT_MIN_COMMISSION) {
  const shares = Math.max(0, Math.min((cash - minCommission) / price, cash / (price * (1 + commissionRate))));
  if (fractional) return shares;
  const { minimum, step } = orderQuantityRules(symbol);
  const quantity = Math.floor(shares / step + 1e-10) * step;
  return quantity >= minimum ? quantity : 0;
}
```

- API `POST /api/backtest/run`、`POST /api/rotation/backtest` 新增校验参数 `minCommission`（`0 ~ 100` 元），并在响应 `costs` 中返回 `{ initialCapital, commissionRate, minCommission, slippageRate, stampDutyRate }`；`runBacktest` / `compareAllStrategies` / `runIntradayBacktest` / `compareIntradayStrategies` 全链路透传。
- 前端 `#bt-form`、`#matrix-form`、ETF 轮动表单与设置页均新增独立输入项 `最低佣金（元）`，`matrixParameters` 将 `minCommission` 纳入等效参数对比。

---

## 3. P1-A：本地离线交互式日 K 线买卖点叠加图

### 3.1 固定版本引入、CSP 徽标约束与范围边界
- **首版范围**：**仅覆盖日 K 回测**（分钟级回测继续保留现有净值曲线与成交明细）。
- **固定版本与许可文件**：
  - 锁定引入 **`lightweight-charts@5.2.1`** 单文件 ESM 到 `public/vendor/lightweight-charts.standalone.production.mjs`；
  - 同步在 `public/vendor/` 保留上游 **`LICENSE`** 与 **`NOTICE`** 文件（Apache-2.0 许可及署名要求）。
- **CSP 合规硬约束（已实测）**：
  - `lightweight-charts@5.2.1` 默认开启的内置署名徽标（`attribution-logo-widget.ts`）会在运行期动态注入 `<style>` 元素，触发本项目 `style-src 'self'` CSP 拦截；
  - 因此 `public/components/klineChart.js` 创建图表时**必须显式设置 `layout: { attributionLogo: false }`**，并在图表容器下方使用项目既有静态 HTML + `public/styles.css` 渲染合规的 TradingView 静态署名（零动态 `<style>` 注入、零内联 `style="..."`）。
- **静态白名单与测试**：
  - [src/main.js](../src/main.js) `STATIC_FILES` 新增 `'/vendor/lightweight-charts.standalone.production.mjs'` 与 `'/components/klineChart.js'`；
  - [scripts/publish-windows.ps1](../scripts/publish-windows.ps1) 第 125 行递归复制 `public/`，自动打入单文件与 `LICENSE`/`NOTICE`；
  - 真 Chrome 端到端测试监听 `securitypolicyviolation` 与 `pageerror`，强制断言均为 `0`。

### 3.2 复盘展示口径 vs 策略当时看到的价格（杜绝送转/分红视觉错位）
1. **决策与撮合口径（绝不改变，零前视）**：
   - 信号日 $i$ 的所有指标继续严格使用截至 $i$ 日的时点复权窗口 `pointInTimeAdjustedWindow(series, i, corporateActions, 120)`，得到策略当时实际看到的值（`rawMa20`、`rawStop` 等）；
   - 次日开盘撮合与资金结算继续按当日真实原始价执行，记录真实成交价 `rawPrice`。
2. **复盘展示口径（仅用于图表对齐绘制，严禁回流决策）**：
   - 基于本次回测连续区间已核验的 `corporateActions`，从回测末日向前累乘除权因子，得到每个交易日 $i$ 的展示折算函数：
     $$
     F_i(p) = \frac{p - D_i}{S_i}, \qquad V_i^{\text{display}} = V_i \cdot S_i
     $$
     其中 $D_i, S_i$ 为日期严格大于 $i$（$j > i$）的已核验累计现金分红与送转倍数。
   - **所有曲线与标记统一按 $F_i(\cdot)$ 折算绘制**：K 线 OHLC、MA20/MA60/VWAP20/布林上下轨、止损/成本保护/吊灯轨（`stopTrack`）、以及成交标记（`markers`）全部落在同一视觉坐标系，送转前均线与复权 K 线严丝合缝贴合。
   - **悬停面板双口径展示**：十字光标悬停任意日或买卖点时，同时展示复盘展示价与**策略当时实际计算值 / 原始成交价**（无除权区间时自动合并单值显示）。

### 3.3 撮合期全量记录买卖点 & 矩阵轻量补拉守卫
- **撮合期全量记录**：在 [src/backtester.js](../src/backtester.js) `runBacktest` 实际成交（买入、减半、全卖、止损/保护线/吊灯离场）与期末未平仓建仓点处直接追加 `markers`（不受 `trades.slice(-40)` 截断限制），完整还原整段买卖与分批轨迹。
- **矩阵轻量模式与补拉同参同版守卫**：
  - `POST /api/backtest/run` 增加布尔参数 `includeChart`：
    - 单标工作台日 K 回测传 `includeChart: true`；
    - 矩阵批量回测（`runBatchWatchlist`）固定传 `includeChart: false`，保持批量请求与前端状态轻量。
  - **从矩阵点击单元格跳转单标工作台补拉 K 线时**，严格执行以下守卫：
    1. 补拉请求必须携带**该批矩阵冻结的完整参数**（`batch.params`：天数、初始资金、佣金费率、最低佣金、滑点），绝不误用 `#bt-form` 当前草稿；
    2. 请求携带调用序号并在响应返回时核验：① 当前视图仍在 `backtest` 且仍匹配同一矩阵行身份（`batchId` + `watchId` + `secid` 未切换）；② 返回的非空 `res.snapshotVersion === row.data.snapshotVersion`（覆盖只读 `historyVersion === null` 与同快照 180/300 日区分场景）；
    3. **版本不一致时拒绝混配，且按策略分流撤回绑定资格（与第 4.4C 节严格对齐）**：
       - 只要 `res.snapshotVersion !== row.data.snapshotVersion`，一律**拒绝把新曲线硬拼到旧统计数据上**，并提示「行情或基准配置已更新，请重新回测」；
       - 若**仅 `styleHistoryVersion` 变化**（顶层 `historyVersion` 与原行一致）：仅撤回该行及单标视图中第 9 套 `atr_vol_trend` 的绑定资格（标记 `atrStale = true`、移除第 9 套 `bindingToken`），**保留原 8 套策略仍有效的绑定资格**；
       - 仅当**顶层 `historyVersion` 变化**（标的自身、`sh000001` 或休市日变化）时，才整行标 `stale = true` 并撤回全部绑定资格。

```json
{
  "chart": {
    "timeframe": "day",
    "hasCorporateActions": true,
    "inSampleEnd": "2026-06-15",
    "bars": [
      {
        "time": "2025-11-03",
        "open": 6.05, "high": 6.23, "low": 5.99, "close": 6.19, "volume": 3646800,
        "rawClose": 12.38,
        "ma20": 5.96, "rawMa20": 11.92,
        "ma60": 5.70, "rawMa60": 11.40,
        "vwap20": 6.03, "rawVwap20": 12.05,
        "bollUpper": 6.34, "bollLower": 5.58
      }
    ]
  },
  "results": [
    {
      "strategyId": "atr_vol_trend",
      "markers": [
        {
          "time": "2025-11-04", "kind": "buy",
          "price": 6.20, "rawPrice": 12.40,
          "shares": 4800, "fee": 14.88, "positionScale": 0.60,
          "reason": "波动率定仓(60%) 放量突破趋势"
        }
      ],
      "stopTrack": [
        { "time": "2025-11-04", "price": 5.79, "rawPrice": 11.58, "stage": "init" },
        { "time": "2025-11-12", "price": 6.26, "rawPrice": 12.52, "stage": "breakeven" },
        { "time": "2025-11-17", "price": 6.45, "rawPrice": 12.90, "stage": "chandelier" }
      ]
    }
  ]
}
```

### 3.4 前端组件交互与生命周期（`public/components/klineChart.js`）
- 主副图布局（72% A 股配色红涨绿跌日 K + 28% 成交量柱）；
- 可勾选叠加层：`MA20`（默认开）、`MA60`（默认开）、`VWAP20`（默认开）、`布林带`（默认关）、`止损/保护/吊灯轨`（默认开，按 `init` / `breakeven` / `chandelier` 阶段着色）；
- 全量买卖点图标（`B` / `½` / `S` / `止`）+ `inSampleEnd` 样本内外分界线 + 点击交易明细行平滑缩放定位；
- 返回 `{ destroy() }`，在每次 `render()` 重建 `workspace.innerHTML` 前统一释放 `ResizeObserver` 与 Canvas 上下文，防止内存泄漏。

---

## 4. P1-B + P2-A：第 9 套独立策略 `atr_vol_trend`（波动率定仓 + 实际成本保护线 + 吊灯止盈 + 风格基准大盘闸门）

### 4.1 边界澄清：彻底隔离原 8 套策略
- **原有 8 套日 K 策略**：继续各自沿用上证 `sh000001` 输入与原有止损/仓位规则；在相同费用参数下历史收益、交易明细与原 8 套内部相对排序 **100% 保持不变**（回归测试单独锁定校验）。
- **新增第 9 套独立策略 `atr_vol_trend`**（`ATR 波动率定仓 + 吊灯止盈（风格基准）`，简称 `ATR吊灯趋势`）：
  - `riskProfile: 'chandelier'`、`benchmarkMode: 'style'`，纳入 `VOLUME_PRICE_STRATEGIES`、`DAILY_STRATEGY_IDS`、`STRATEGY_SHORT_NAMES`、`GLOSSARY['strat:atr_vol_trend']`，与原 8 套共同参与 9 策略总榜与对比矩阵。

### 4.2 20 日波动率目标定仓（Volatility Targeting）
在 [src/strategyFactors.js](../src/strategyFactors.js) 新增 `realizedVol20`（仅用截至信号日 $t$ 的最近 20 个收盘对数收益）：

$$
r_k = \ln\left(\frac{C_k}{C_{k-1}}\right), \quad
\sigma_{20} = \sqrt{\frac{1}{19}\sum_{k=t-19}^{t}(r_k - \bar{r})^2} \times \sqrt{242}, \quad
w_{\text{vol}} = \operatorname{clamp}\left(\frac{0.18}{\sigma_{20}},\; 0.25,\; 1.00\right)
$$

叠加风格大盘闸门仓位上限 `styleGate.positionScale`（多头 `1.0` / 震荡 `0.6` / 空头 `0`）：
$$\text{positionScale} = \min(w_{\text{vol}},\; \text{styleGate.positionScale})$$

### 4.3 精确成本保护线 + 吊灯移动止盈 + 实盘状态持久化恢复

#### A. 实际成本保护线公式（`src/tradingCosts.js::breakevenExitPrice`）
设当前剩余持仓含买入佣金的总成本为 $E = \text{entryCost}$（分批减半后按剩余份额摊销），持有股数为 $Q = \text{shares} > 0$，卖出佣金率 $r_c$、最低佣金 $M = \text{minCommission}$、卖出印花税率 $r_s$（ETF/指数 `0`，股票 `0.0005`）：

$$
Q \cdot P - \max(M,\; Q \cdot P \cdot r_c) - Q \cdot P \cdot r_s \ge E
$$

严格解析解（向上取整到最小报价变动单位 `tick`）：

$$
P_1 = \frac{E}{Q \cdot (1 - r_c - r_s)}, \qquad
P_2 = \frac{E + M}{Q \cdot (1 - r_s)}, \qquad
P_{\text{be}} = \operatorname{ceilToTick}\Big(\max(P_1,\; P_2),\; \text{tick}\Big)
$$

- **精确算例核验**（股票 `tick = 0.01`，10.00 元买 100 股，佣金万 2.5，股票卖出印花税万 5）：
  - **最低佣金 5 元**：买入总成本 $E = 1000 + 5 = 1005$；$P_1 = 10.05754$、$P_2 = 10.10505 \implies P_{\text{be}} = \mathbf{10.11\text{ 元}}$（卖出毛额 `1011.00` − 卖佣 `5.00` − 印花税 `0.5055` = `1005.4945 ≥ 1005`）。
  - **最低佣金 0 元（免五）**：买入总成本 $E = 1000 + 0.25 = 1000.25$；$P_1 = 1000.25 / 99.925 \approx 10.0100075$、$P_2 = 1000.25 / 99.95 \approx 10.0075038 \implies P_{\text{be}} = \mathbf{10.02\text{ 元}}$（按 `10.01` 元成交实得 `1000.24925 < 1000.25` 仍差 `0.00075` 元，故严格向上取整为 `10.02` 元；按 `10.02` 元成交实得 `1001.2485 ≥ 1000.25`）。
- **执行风险声明**：该线为收盘判定的**成本保护参考线**，次日开盘实际撮合仍受隔夜跳空、滑点与跌停封板影响，不承诺绝对零亏损。

#### B. 吊灯止损状态机（`src/positionRisk.js::evaluateChandelierExit`）
维护结构化止损状态 `{ initStopPrice, effectiveStopPrice, stage, anchorBasisAt }`（`stage ∈ {'init', 'breakeven', 'chandelier'}`）：
1. **初始硬止损（`init`）**：建仓时以**建仓前最近已定稿日 K 的 $\text{ATR}_{14}$**（回测为入场信号日 $t$ 的 $\text{ATR}_{14}$；实盘为建仓基准日前最近已定稿日 K 的 $\text{ATR}_{14}$）一次性锚定：
   $$S_{\text{init}} = \text{entryPrice} - \operatorname{clamp}(2.0 \times \text{ATR}_{14},\; 0.04 \times \text{entryPrice},\; 0.10 \times \text{entryPrice})$$
   初始置 `initStopPrice = S_init`、`effectiveStopPrice = S_init`、`stage = 'init'`。
2. **成本保护上移（`breakeven`）**：当持仓峰值满足 $\text{peakPrice} - \text{entryPrice} \ge 1.5 \times \text{ATR}_{14}$ 且 $\text{peakPrice} > P_{\text{be}}$，且 $P_{\text{be}} > \text{effectiveStopPrice}$ 时，抬升 `effectiveStopPrice = P_be`、`stage = 'breakeven'`。
3. **吊灯移动止盈（`chandelier`）**：当 $\text{peakPrice} - \text{entryPrice} \ge 2.2 \times \text{ATR}_{14}$ 时激活追踪（常规段 $k = 2.2$；高浮盈 $\ge 4.5 \times \text{ATR}_{14}$ 收紧至 $k = 1.7$）：
   $$S_{\text{trail}} = \text{peakPrice} - k \times \text{ATR}_{14}$$
   若 $S_{\text{trail}} > \text{effectiveStopPrice}$，抬升 `effectiveStopPrice = S_trail`、`stage = 'chandelier'`。
4. **单调不回退与冷却判定**：
   - `effectiveStopPrice` 在同一持仓周期内**只升不降**；
   - 收盘价 $C_t \le \text{effectiveStopPrice}$ 且满足 T+1 时触发全卖退出；
   - **仅当退出时 `stage === 'init'`（或收盘价同时 $\le \text{initStopPrice}$）才标记 `isStopLoss: true` 进入 5 日止损冷却**；由 `breakeven` 或 `chandelier` 触发的保护/止盈离场不触发亏损冷却。

#### C. 实盘状态持久化与恢复规则（SQLite `watchlist`）
在 SQLite `watchlist` 表通过 `migrateSchema` 新增 7 列：
- `stopInitPrice REAL`（初始硬止损价）
- `stopEffectivePrice REAL`（当前单调有效保护价）
- `stopStage TEXT`（`'pending_init' | 'init' | 'breakeven' | 'chandelier' | 'needs_review'`）
- `stopAnchorBasisAt TEXT`（锚定于 `positionBasisTimestamp(item)` 的持仓基准时间戳）
- `stopLastFinalizedDate TEXT`（最后一次已推进保护线的定稿交易日 `YYYY-MM-DD`，用于重启/停机后逐日补算）
- `stopHistoryRevision TEXT`（推进该止损状态时对应的个股日线修订标识，例如 `${sourceDomain}:${priceRevision}`，确保单调上移规则仅在同一份已核验历史内成立）
- `stopInputSnapshot TEXT`（JSON，记录最近一次可核验输入与变更生效时间戳 `{ costPrice, holdingShares, trimmedOnce, commissionRate, minCommission, mutatedAt, atrAtEntry, peakHigh }`；**无论该持仓是否已完成首次吊灯初始化**，只要在持仓期内发生减仓/改股数/改成本或修改全局默认费率，均立即写入 `mutatedAt`）

完整生命周期流转：
1. **服务重启恢复、历史修订失效重算、普通漏扫补算与不可还原变更统一守卫**：
   - **统一变更生效边界（同时覆盖「历史日 K 修订」「漏扫后先减仓再补扫」「首次扫描前已减仓」与「修改默认费率」）**：
     - 凡同一持仓内（`samePosition === true`）通过 [src/store.js:645-669](../src/store.js#L645-L669) `updateWatchPosition` 修改了 `costPrice`、`holdingShares` 或 `trimmedOnce`（包括**尚未初始化的持仓**），或用户修改了 `config.json` 中全局默认 `commissionRate` / `minCommission`，立即在对应持仓记录的 `stopInputSnapshot.mutatedAt` 写入本次变更的生效时间戳 `now`（若检测到离线修改 `config.json` 导致当前费率与 `stopInputSnapshot` 不一致，也视同在当前扫描时点发生不可还原变更）；
     - 将 `mutatedAt` 经 [src/tradingClock.js](../src/tradingClock.js) 换算为变更前最后一个已定稿交易日：`lastPreMutationFinalizedDate = latestCompletedTradingDate(Date.parse(mutatedAt), holidays)`（例如周三 `10:00` 减仓，`lastPreMutationFinalizedDate = 周二`；周三 `16:00` 盘后减仓，`lastPreMutationFinalizedDate = 周三`）。**所有 $\le \text{lastPreMutationFinalizedDate}$ 的历史交易日当时使用的是变更前的旧股数/旧成本/旧费率，且旧输入未保留历史账本**；
     - **统一跨变更守卫**：无论是「首次初始化补算」「普通停机漏扫补算」还是「历史日 K 修订重算」，只要**本次待补算/待重算的定稿交易日集合 `pendingDates` 中存在任意日期 $d \le \text{lastPreMutationFinalizedDate}$**（或 `stopInitPrice` 尚未锚定但 `mutatedAt` 已晚于建仓时间导致建仓成本/股数已被改写）：
       - **严禁用今天的剩余股数、当前成本或新费率去补算/倒算变更前的历史交易日**；
       - 直接置 `stopStage = 'needs_review'`（暂停第 9 套吊灯自动卖出信号，保留常规持仓风控提示，并在 UI 提示「待补算/修订区间跨越了减仓、成本或费率变更，请确认当前持仓基准后恢复吊灯保护线」），待用户通过 `confirmCurrentBasis: true` 确认当前持仓口径后，清空旧状态并按新基准时点重新锚定；
     - 反向校验：若周一已推进、周二已推进至 `stopLastFinalizedDate = 周二`、周三 `10:00` 减仓（`lastPreMutationFinalizedDate = 周二`），周三收盘待推进日仅为 `[周三]`（均 $> \text{周二}$），不跨越变更 → **正常向前推进**，延续既有的 `stopInitPrice` 与 `stopEffectivePrice` 不回退。
   - **单调上移仅在同一份已核验历史内成立（复用 [src/store.js:761-803](../src/store.js#L761-L803) 修订机制）**：
     - 在 `publishMarketHistory` 写入新日线快照时，只要 `stockRebaseDate`、`domainChanged` 成立，或 `snapshot.revisionDates` / `snapshot.highRevisionDates` 中任一修订日期早于等于该持仓的 `stopLastFinalizedDate`（覆盖持仓期高/低/收更正及建仓前 14 日 ATR 预热窗更正），立即清空 `stopInitPrice` / `stopEffectivePrice` / `stopStage` / `stopLastFinalizedDate` / `stopHistoryRevision`（**保留 `stopInputSnapshot` 中的 `mutatedAt`**）；
     - 每次扫描恢复前也核验 `item.stopHistoryRevision === currentHistoryRevision`（`${sourceDomain}:${priceRevision}`）；一旦失效或版本不一致，下次扫描在 `peakNeedsReview === 0` 时从 `anchorCloseDate` 起构造完整重算区间并经由上述**统一跨变更守卫**判定：输入全程可还原（无跨越 `mutatedAt`）→ 自动逐日重算恢复保护线（不沿用旧虚高保护线）；跨越不可还原变更 → 自动进入 `needs_review` 暂停并提示确认（若本次修订同时触发 `peakNeedsReview === 1`，则先暂停待用户确认口径后再重算）。
   - **同修订版本内的重启恢复与连续日逐日补算**：
     - 扫描时若 `item.positionStatus === 'holding'`、`!item.peakNeedsReview`、`item.stopStage !== 'needs_review'`、`item.stopAnchorBasisAt === positionBasisTimestamp(item)` 且 `item.stopHistoryRevision === currentHistoryRevision`，先从数据库恢复 `(stopInitPrice, stopEffectivePrice, stopStage, stopLastFinalizedDate, stopHistoryRevision)`，构造待补算连续定稿日 `pendingDates` 并**先通过上述统一跨变更守卫**（拦截「周一已推进 → 周二漏扫 → 周三早上减仓 → 周三补扫」跨变更情形）；
     - **逐日重建持仓峰值（严禁复用账本未来累计 `peakPrice`）**：在连续补算或历史修订重算任意历史日 $d$ 时，**绝不直接传入账本中后来达到的累计 `item.peakPrice`**，而是按截至 $d$ 日的已核验日 K 高点逐日累计重建当日峰值 $H_d$，并严格排除建仓当日可能出现在买入前的日高（建仓当日仅计入 `Math.max(costPrice, entryDayPeak ?? 0)`，建仓日之后的每个定稿日 $d$ 再按 `Math.max(peak, bar_d.high)` 递增），确保连续每日运行与停机多日补算的逐日保护线 100% 逐日一致；
     - **只推进到最后一个连续已核验的定稿交易日（严禁跨缺柱日跳跃推进）**：按上证交易日历从 `stopLastFinalizedDate` 的下一个交易日开始逐日升序补算，**每推进一天都必须确认当日存在已核验定稿日 K 且无连续性缺口**（例如周一已处理、周二缺柱、周三有定稿时，绝不越过周二把 `stopLastFinalizedDate` 写成周三；保护线暂停推进，待周二数据补齐后再按「周二 → 周三」顺序重算，保证停机补算与每日连续运行轨迹 100% 一致）；
     - **历史补算/修订重算不补发旧提醒**：逐日补算或修订重算出的历史状态仅用于恢复最新保护线与阶段（如漏扫日 `ATR=0.50` 将吊灯线升至 `10.90` 元，恢复日 `ATR=1.00` 仍保留 `10.90` 元），绝不补发过去日期的旧卖出告警；仅当最新连续定稿日满足退出条件时才触发当下实盘信号；
     - **仅在定稿收盘日 K 推进算法保护线**：持久化保护价、阶段与 `stopHistoryRevision` 只在当日连续定稿日 K 确认后写回 SQLite（不递增 `decisionRevision`）；
   - **实盘退出路径显式隔离（[src/analyzer.js:529-545](../src/analyzer.js#L529-L545)）**：现有实盘逻辑会对所有 `hasBoundStrategy` 自动触发经典 `atrStopPct`（6.5%~11%）和经典 `trailingStopPrice`（+8%/7.5% 回撤）并覆写 `overrideAction = 'sell'`。实施第 9 套 `atr_vol_trend` 时，**必须显式跳过这两条经典自动卖出路径**，自动卖出完全由第 9 套的定稿收盘吊灯/成本保护线与主动离场信号驱动；盘中实时报价跌破有效保护线时仅作为**盘中常规风控提示单独展示**（不改写 `overrideAction`，也不提前推进持久化状态）。
2. **首次建仓 / 补建锚定（精确到持仓基准完整时间戳，且受统一跨变更守卫约束）**：
   - 若首次扫描时该持仓已存在 `stopInputSnapshot.mutatedAt`（例如**建仓后尚未执行首次扫描便已先减仓或改过费率**），且待补算区间跨越 `lastPreMutationFinalizedDate` 或 `mutatedAt` 晚于 `positionBasisTimestamp(item)`，直接按步骤 1 置 `stopStage = 'needs_review'` 暂停并提示确认（**绝不覆写为未变更状态**）；
   - 若无不可还原变更，则无论建仓后隔了数日才首次扫描，初始硬止损一律按持仓基准完整时间戳通过 [src/tradingClock.js](../src/tradingClock.js) `latestCompletedTradingDate(Date.parse(positionBasisTimestamp(item)), holidays)` 确定建仓当下最后可用的定稿交易日 `anchorCloseDate`（例如 `12月1日 10:00` 建仓，因未过 15:05 收盘定稿，即使几天后已有 `12月1日` 收盘柱，仍严格锚定 `11月30日` 的定稿 $\text{ATR}_{14}$）；
   - 回溯取得 `anchorCloseDate` 对应的已核验连续窗口计算 $\text{ATR}_{14}$ 并写入 `stopInitPrice` / `stopEffectivePrice` / `stopStage='init'` / `stopAnchorBasisAt` / `stopHistoryRevision` / `stopInputSnapshot`（`mutatedAt: null`），再逐日连续补算至最新定稿日；若历史连续窗口因缺行/断层/过旧无法取得 `anchorCloseDate` 处的有效 $\text{ATR}_{14}$，则置 `stopStage = 'pending_init'`（待初始化），**暂停策略吊灯判断并仅保留常规持仓风控提示，绝不拿几天后的当前扫描日 ATR 或建仓当日盘后才生成的收盘柱冒充建仓 ATR**。
3. **减仓 / 成本或费率变更（即时写入生效时间，向前延续、阻断跨变更回算）**：
   - 在同一持仓内（`samePosition === true`）发生减仓（`trimmedOnce` 变化或 `holdingShares` / `costPrice` 变更）或全局默认 `commissionRate` / `minCommission` 变更时：**无论是否已初始化**，均立即将 `stopInputSnapshot.mutatedAt` 更新为当前时间戳 `now`；
   - `positionBasisTimestamp(item)` 保持不变；若此前已连续推进至变更前最后一个定稿日，已推进的 `stopInitPrice` 与 `stopEffectivePrice` **向前保持延续不回退**，后续新交易日按新剩余股数/摊销成本/当前费率评估 `breakeven` 并单调取 $\max$；但只要存在跨越 `lastPreMutationFinalizedDate` 的漏扫补算、首次初始化或历史 K 线修订重算，一律触发 `needs_review` 暂停并提示确认基准。
4. **除权 / 换仓 / 清仓**：
   - 发生清仓（`flat` / `sold_watch`）、新建仓或重新确认持仓口径（`confirmCurrentBasis: true` 导致 `positionBasisAt` 变化）时，自动清空 7 个止损状态列；
   - 若持仓因除权进入 `peakNeedsReview === 1`，暂停沿用旧价格口径的保护线（避免旧价与除权价混比），待用户确认当前价格口径后按新基准时点的定稿 `ATR_14` 重新锚定。
5. **实盘买入费用未知的估算口径与标识**：
   - 实盘账本仅记录用户填写的 `costPrice` 与 `holdingShares`（无券商交割单真实买入费），因此实盘计算 $E$ 时以 `costPrice * shares + tradeFee(costPrice * shares, commissionRate, 0, minCommission)` 估算含买费成本，并在 UI 与信号理由中显式标注**「估算成本保护线（按当前默认费率）」**；若未填 `holdingShares`，降级为比例估算并额外提示「未填股数，暂未计入最低佣金」。
6. **5 日止损冷却统一判定**：回测与实盘统一规定——触发 `isStopLoss: true` 进入 5 日冷却的充要条件为 **`stage === 'init'` 或 触发当日收盘价 $C_t \le \text{initStopPrice}$**（即哪怕此前已推进到 `breakeven` / `chandelier`，若当日大跌直接击穿初始硬止损价，同样进入 5 日冷却；在 `initStopPrice` 上方由 `breakeven` / `chandelier` 触发的保护或止盈离场不进入冷却）。

#### D. `atr_vol_trend` 入场与主动离场规则
- **入场条件**（风格基准大盘闸门可用且非 `bear_weak`，个股定稿量价就绪，`dayRet < 0.06`）：
  1. 趋势结构：`close > ma20 && close >= vwap20 && ma20 >= ma20Prev * 0.998`；
  2. 相对风格基准强弱：`styleGate.rs20 > -0.02 || styleGate.rs5 > 0.01`；
  3. 量价确认（满足其一）：
     - **放量突破**（风格闸门 `bull_expand`）：`volRatio20 >= 1.25 && clv >= 0.60 && (obvRising || obvBreakout) && (rsrs >= 0.45 || kf.velocityPct >= 0.18)`；
     - **缩量回踩企稳**（风格闸门 `bull_expand` 或 `range_shrink`）：`close >= ma20 * 0.995 && close <= ma20 * 1.035 && volRatio20 <= 0.85 && clv >= 0.55 && styleGate.rsRising`。
- **退出条件**：优先执行上述 `evaluateChandelierExit` 保护轨，辅以风格大盘转空防守（`styleGate.state === 'bear_weak' && close < ma20`）与高位放量滞涨减半（`unrealized >= 0.04 && volRatio20 >= 1.8 && clv <= 0.35 && !trimmedOnce`）。

### 4.4 P2-A 风格分基准大盘闸门（专供 `atr_vol_trend`）

#### A. 基准注册表与双源核验回退（`src/market/styleBenchmark.js`）
| 基准代码 | `secid` | 名称 | 自动匹配规则（`benchmarkCode === 'auto'`） |
| :--- | :--- | :--- | :--- |
| `sh000001` | `1.000001` | 上证指数 | 全局交易日历锚 + 系统性大跌硬兜底 + 黄金/未分类 ETF 与指数自身默认 |
| `sh000300` | `1.000300` | 沪深300 | 沪深主板个股（`600/601/603/605/000/001`）及沪深300/红利/银行/证券/消费/医药/煤炭 ETF |
| `sz399006` | `0.399006` | 创业板指 | 创业板个股（`300/301`）及创业板/新能源车/光伏 ETF |
| `sh000688` | `1.000688` | 科创50 | 科创板个股（`688/689`）及科创50/半导体 ETF |
| `sh000852` | `1.000852` | 中证1000 | 北交所（`8/4/92`）、深市中小板（`002/003`）及中证1000/计算机/通信/游戏/军工 ETF |

- **科创 50（`sh000688`）双源核验回退口径**：是否可用完全以**当前独立上游能否凑足 2 家独立供应商完成 `sh000688` 双源交叉核验**为准——即便某一家供应商（如新浪）不支持 `sh000688`，只要另两家独立供应商（如 `tencent` + `eastmoney`）可完成双源核验，就正常使用 `sh000688`；仅当 `sh000688` 无法完成双源核验时，自动回退至已通过双源核验的 `sh000852`（中证 1000），并在回测诊断与实盘信号中显式标注实际生效的基准代码。

#### B. 双层闸门逻辑（`src/strategyFactors.js::calcStyleMarketVolumePriceRegime`）
保留原有 `calcMarketVolumePriceRegime(shBars, targetBars)` 签名与实现一字不改；新增 `calcStyleMarketVolumePriceRegime(styleBars, targetBars, shBars)`：
1. 主状态与 RS5 / RS20 全部按 `styleBars` 计算；
2. 若 `styleBars !== shBars`，同步用 `shBars` 计算上证兜底状态：当上证触发 `heavyDistribution` 或 `mktRsrs <= -0.75` 时，主闸 `bull_expand` 降级为 `range_shrink`（仓位上限 `0.6`），主闸 `range_shrink` 且风格指数当日跌超 `1%` 时升级为 `bear_weak`（关闸禁开新仓）；
3. 风格基准或上证任一不可用/日期未对齐时，返回 `available: false`（不开新仓，回测第 9 套标 `comparisonUnavailableReason`）。

#### C. 全链路双版本契约与逐策略绑定凭据（防碰撞 + 保留 `bindingRunId`/`bindingToken` + 风格缺数隔离第 9 套）
[src/market/history.js](../src/market/history.js) 第 589 行现有的 `marketHistoryVersion(snapshot)` 返回 `[kind, priceRevision, firstDate, lastDate]`，**不含标的代码**，因此 `sh000688` 与 `sh000852` 在修订号和起止日期相同时会生成完全相同的版本串；此外，`auto → 手动指定同一指数` 配置已变更，只读回测（`canBind === false`）返回 `historyVersion: null`，而同一份行情快照按 `180` 日与 `300` 日也会跑出两套完全不同的回放区间。
为此，在完整保留 [src/main.js](../src/main.js) 第 704–718 行既有 `bindingRunId` 与逐策略 `bindingToken` 签发机制的基础上，采用**双版本字段契约**：
1. **原 8 套顶层 `historyVersion` 与第 9 套独立 `styleHistoryVersion` 分离**：
   - 保留顶层 `historyVersion`（编码 `[symbol, sh000001, holidays]`）专供**原 8 套策略**校验与签发 `bindingToken`；
   - 新增独立 **`styleHistoryVersion`**（挂载于 `atr_vol_trend` 策略结果项，同时由 `GET /api/backtest/version` 额外返回 `styleHistoryVersion` / `styleVersions`），编码 `[symbol, sh000001, [benchmarkConfig, effectiveStyleBenchmarkCode, styleBenchmarkVersion], holidays]`，专供第 9 套 `atr_vol_trend` 签发与校验 `bindingToken`；
   - 由此严格实现**隔离语义**：① 若风格基准缺失，仅第 9 套标 `comparisonUnavailableReason` 且 `styleHistoryVersion: null`（不签发 `bindingToken`），原 8 套正常交付并签发有效 `bindingToken`；② 若用户仅修改风格基准配置（含 `auto` → 手动指定同指数）或仅风格基准日 K 更新，**仅 `atr_vol_trend` 的旧凭据失效（`409 backtest_history_changed`），原 8 套策略的旧 `bindingToken` 仍可正常绑定**。
2. **只读/补图输入指纹 `snapshotVersion`**（**无论 `canBind` 真假，只要回测返回可查看结果就始终为非空字符串**）：
   - 明确包含**请求天数 `requestedDays` 与实际回放选中区间 `[period.startDate, period.endDate]`**，完整编码为：
     `JSON.stringify([requestedDays, period.startDate, period.endDate, symbolSnapshotFingerprint, shSnapshotFingerprint, effectiveStyleBenchmarkTuple, benchmarkConfig, holidays, costsKey])`；
   - 专供矩阵点击补拉 `includeChart: true` 时校验同源性（彻底区分同快照下的 180 日 vs 300 日结果，并消除 `null === null` 漏洞）。
3. **四处统一核验**（字段为 `styleBenchmarkCode`、`styleBenchmarkConfig`、`styleBenchmarkHistoryRevision`、`styleBenchmarkHistoryLastDate`）：
   - **回测交付**（`POST /api/backtest/run`）：响应返回顶层 `historyVersion`（原 8 套）、`effectiveStyleBenchmark`、`bindingRunId`、逐策略 `bindingToken`（第 9 套额外附带 `styleHistoryVersion`）与非空 `snapshotVersion`；
   - **版本轮询**（`GET /api/backtest/version`）：单标返回 `{ historyVersion, styleHistoryVersion }`，批量返回 `{ versions, styleVersions }`，前端轮询按策略分别核验失效（风格基准变化仅使第 9 套不可绑，不误清原 8 套可绑结果）；
   - **实盘绑定**（`POST /api/watchlist/strategy`）：按目标策略选择对应版本串核验 `bindingRunId` 与 `bindingToken`（原 8 套核验 `historyVersion`，第 9 套核验 `styleHistoryVersion`），不匹配返回 `409 backtest_history_changed`；
   - **实盘快照展示与推送守卫**（[src/scanner.js](../src/scanner.js) & [src/store.js](../src/store.js) `acceptsSignalHistory`）：绑定 `atr_vol_trend` 的信号在 `levels` 中记录 `styleBenchmarkCode`、`styleBenchmarkHistoryRevision`、`styleBenchmarkHistoryLastDate`，读取看板、发通知和定时简报前统一通过 `acceptsMarketHistoryRevision(levels.styleBenchmarkCode, ...)` 核验。
4. **SQLite 与前端**：`watchlist` 新增 `benchmarkCode TEXT NOT NULL DEFAULT 'auto'`（修改递增 `decisionRevision`）；[public/dialogs.js](../public/dialogs.js) 增加「风格大盘基准（供 ATR 吊灯策略使用）」下拉框。

---

## 5. P2-B：18 只行业 ETF 极简轮动策略回测引擎（Top 1 + 5 日调仓）

### 5.1 固定策略规格与状态机（严格区分清仓意图、委托状态与实际持仓）
新增独立引擎 `src/rotationBacktester.js`，标的池直接复用 [src/sectorRadar.js](../src/sectorRadar.js) 的 `RADAR_ETF_POOL`（18 只高流动性 ETF，免征印花税 `0%`）：

| 维度 | 固定规则 |
| :--- | :--- |
| **标的池与持仓数** | `RADAR_ETF_POOL`（18 只 ETF），固定 **Top 1** |
| **调仓周期** | 固定每 **5 个交易日** 评估一次，信号日 $t$ 收盘决策 → 次日 $t+1$ 开盘撮合 |
| **弱市 vs 数据不可用（先判覆盖，再判走势）** | 严格按「先覆盖、后走势」区分三种状态：① **数据不可用**（上证 `available === false`，或采集/核验故障导致任意应参与选优的 ETF 无法核验，或全部标的均处于停牌/未预热无可评估）：**直接短路暂停选优、立即禁开新仓并撤销未成交待买单，绝不拿残缺池选出 Top 1，也绝不把部分/全池缺数误判为弱市强平已有持仓**，已有持仓继续独立执行已核验的风控检查；② **真弱市**（上证 `bear_weak`，或覆盖完整且已核验可评估的 ETF **全部未通过**绝对走势过滤）：立即禁开新仓、撤销所有待买单，并对可成交持仓下达清仓卖单（跌停/停牌无法成交时顺延卖单）；③ **正常选优**（上证开放、覆盖完整且至少 1 只通过走势过滤）：按 Top 1 持有或换仓。 |
| **挂单生命周期** | **卖单可顺延**（直至可成交清仓）；**买单不跨期顺延**（遇到大盘关闸、非调仓日风控触发或到达下一个 5 日调仓评估日时，未成交旧买单自动失效撤销）。 |
| **换仓资金纪律** | 从旧 ETF 切换至新 Top 1 时，先在开盘执行旧 ETF 卖单，**仅当卖单实际成交、资金到账后**才用可用现金整手（100 份）买入新 Top 1；旧仓跌停卖不出时绝不透支现金买入新仓。 |
| **费用与除权** | 沿用统一优先级解析出的 `commissionRate`、`minCommission`（支持免五）、`slippageRate`；ETF 印花税 `0%`；复原已核验分红与拆股现金流。 |

### 5.2 采集层分段保留、零前视动量评分与每日断层检查
- **采集层保留断点前已核验历史并提供合法排除证据（解决 [src/market/history.js:394-420](../src/market/history.js#L394-L420) 提前裁剪与 [src/marketData.js:540-547](../src/marketData.js#L540-L547) 缺少完整度/上市证据问题）**：
  - 现有 `MarketHistory` 在遇到无法还原的历史除权断点时会 `raw.splice(0, firstRetained)` 裁掉前段，且 `collectDailyHistory` 仅返回 `{ raw, adjusted, historyVersion }`，引擎无法区分「一段 40 根日 K 是刚上市 40 日的新 ETF」还是「成熟 ETF 被数据源截断少返了历史」。
  - 新增供轮动回放使用的分段已核验历史读取接口（`collectSegmentedBacktestHistory`），在保留既有单标接口语义不变的前提下，为每只 ETF 显式返回**严格逐日/无未来依赖**的核验字段（不返回锚定到数据末日的全局起点字段，避免未来缺柱倒灌早期判定）：
    - `verifiedSegments`（断点前/后各自独立通过双源验价的连续历史段，按日索引已核验日 K）；
    - `unverifiedBoundaryDates`（未核验除权/价格断层日期集合）；
    - `listedDate`（已核验的交易所上市日期 `YYYY-MM-DD`，未知时为 `null`）；
    - `verifiedSuspendedDates`（经已核验行情确认为停牌或零成交量的日期集合）。
- **引擎侧逐日时点窗口（把已核验停牌传入回放连续性判定）**：对每只 ETF 的分段已核验历史构建 `prepareDailyReplay({ ..., allowCorporateActions: true, verifiedSuspendedDates })`（**禁止调用 `selectReplaySegment` 按全局末日选段**）；在 [src/market/replay.js](../src/market/replay.js#L81) 连续性判定中将 `verifiedSuspendedDates` 视为**已解释空档**（复牌日沿用停牌前有效连续段，不被切成 1 根新窗口），同时严格保留对未知缺柱与未核验价格断层的分段拦截。在每个交易日 $t$：
1. **每日先执行持仓断层检查与既有持仓独立风控（调仓日与非调仓日统一优先执行）**：
   - **断层停算**：先检查当前实际持仓 ETF 在 $t$ 日是否命中**采集层显式返回的 `unverifiedBoundaryDates.has(t)`**（即便采集层已剔除断层当日的 K 线、导致 `replay.days.get(t)` 为空，也能第一时间识别为断层，绝不误当作普通停牌沿用昨收估值！），再检查 `replay.days.get(t)?.unexplained === true`；只要任一命中，**策略净值曲线与正式绩效统计立即截止到最后可核验交易日 $t-1$**（记录 `terminatedReason: 'holding_basis_break'`、`terminatedAt: t`、`lastVerifiedDate: t - 1` 与断层标的代码），绝不继续往后伪造净值；同理，等权基准与沪深 300 基准的断层判定也遵循「先查 `unverifiedBoundaryDates.has(t)`，再查当日 K 线」的统一顺序。
   - **每日既有持仓独立风控（优先于调仓日候选覆盖与选优）**：无论当天是否调仓日、也不受候选池是否部分缺数影响，只要存在已核验持仓收盘柱且满足 T+1，先检测以下两项条件（满足任一即立即撤销所有待买单并下达次日开盘可顺延清仓卖单，调仓日当日不再开新仓）：
     1. **相对建仓成本累计浮亏止损**：当前实际持仓 ETF 相对其**建仓成交价（除权复原至当日同口径后的 `entryPrice_adj`）**的累计浮亏达到 `-7%`：
        $$\frac{C_t}{\text{entryPrice}_{\text{adj}}} - 1 \le -0.07$$
        （明确为相对建仓成本，而非相对昨收或持仓峰值，并遵守 T+1 锁仓校验）；
     2. **大盘转空关闸**：上证进入 `shGate.available === true && shGate.state === 'bear_weak'`。
2. **调仓日候选准入（按截至当日 $t$ 的连续窗口判定）**：
   - 该 ETF 在 $t$ 日存在有效交易柱索引 `idx` 且成交量 $> 0$；
   - 取截至 $t$ 日的时点连续复权窗口 `const win = replay.windowAt(idx)`（起点为 `days.get(t).start`，只受 $\le t$ 的历史断点影响，**绝不受 $t$ 之后任何未来断点影响**），且满足 `win.length >= 60`；
   - 未来某日发生的未核验断点只影响断点日及之后的选优与风控，绝不回溯改写断点前的候选池。
3. **趋势平滑动量分（斜率 $\times R^2$）**：对 `win` 最近 20 个交易日收盘价的自然对数 $y_k = \ln(C_k)$ 做 OLS 回归 $y_k = a + b \cdot k$：
   $$g = e^{242 \cdot b} - 1, \qquad \text{score} = g \times R^2$$
4. **绝对过滤、正面大盘总闸门与「先判覆盖，再判走势」两步判定**：
   - **上证大盘闸门精确判据**：仅当上证 `sh000001` 截至 $t$ 日满足 **`shGate.available === true && (shGate.state === 'bull_expand' || shGate.state === 'range_shrink')`** 时，才允许进入候选覆盖校验与选优：
     - 当 `shGate.state === 'bear_weak'`：禁止开新仓、立即撤销所有未成交待买单，并对已有持仓下达次日开盘清仓卖单（跌停/停牌时顺延）；
     - 当 `shGate.available === false`（大盘数据缺失、日期未对齐或量价未核验）：同样**禁止开新仓并立即撤销所有未成交待买单**，但不因数据缺失盲目强平已有持仓，记入 `coverage.marketGateUnavailableDays`。
   - **步骤 4a（先判候选池覆盖是否完整，且合法排除必须有采集层硬证据，严禁部分缺数时直接进入走势判断或 Top 1 选优）**：
     - 对 18 只池内 ETF 在调仓日 $t$ 逐只归入以下三类（仅依赖 $\le t$ 的信息，保持零前视）：
       1. **`excluded_normal`（有采集层确凿证据的合法排除，非数据故障）**：仅允许以下三种具备明确证据的情形——
          - **已证实未上市**：采集层提供明确 `listedDate` 且 $t < \text{listedDate}$；
          - **已证实新上市未满 60 根成交柱预热**：采集层提供明确 `listedDate`。截至 $t$ 的每个交易日都须有已核验成交日 K 或已核验停牌记录，且无未核验价格断层。停牌日证明数据连续，只有成交柱计入 60 根预热。后续缺柱只影响缺柱当日及以后的分类和决策；
          - **已核验停牌或零成交量**：当日存在已核验停牌证据（`verifiedSuspendedDates.has(t)` 或已核验日 K 明确 `volume === 0`），且当日不在 `unverifiedBoundaryDates` 中。
       2. **`data_unavailable`（应参与但数据不可用 / 原因不明的短窗或缺柱）**：采集失败、双源验价未通过、当日命中 `unverifiedBoundaryDates.has(t)`，或**任何原因不明的短窗/缺柱**（例如成熟 ETF 上市早于 60 个交易日前却只返回 40 根日 K、`listedDate` 缺失导致无法证实 40 根系新上市、$[\text{listedDate}, t]$ 内存在既无已核验日 K 又无已核验停牌记录的缺柱日、或非已核验停牌却缺少当日日 K）。
       3. **`evaluated`（已核验可评估）**：当日存在已核验有效交易柱（成交量 $> 0$）且截至 $t$ 日时点连续窗口 $\ge 60$ 日。
     - **硬覆盖守卫**：只要 **`dataUnavailableCount > 0`**（例如 18 只中 17 只采集失败，或成熟 ETF 只返回 40 根日 K，无论其余标的是否通过走势过滤），或 **`evaluatedCount === 0`**（全部处于已证实未上市/新上市预热/已核验停牌），立即短路判定为 **`pool_data_unavailable`**，**不进入步骤 4b**：
       - **撤销所有未成交待买单、暂停新开仓、既不拿残缺池买入 Top 1，也不把残缺池不达标误判为弱市强平已有持仓**；
       - 已有持仓继续独立执行「每日断层检查」「相对建仓成本 `-7%` 止损」与「上证 `bear_weak` 关闸」等已核验风控，并计入 `coverage.selectionPausedDays`（记录当日 `dataUnavailableCodes`）。
   - **步骤 4b（仅在步骤 4a 覆盖完整即 `dataUnavailableCount === 0 && evaluatedCount > 0` 后，才执行走势过滤与选优）**：
     - 在全部 `evaluated` 标的中筛选同时满足 `score > 0`、`close > ma20`、近 5 日单日最大跌幅 `> -5%` 的合格候选集 `qualified`：
     - **`candidates_ready`（`qualified.length > 0`）**：正常按 Top 1 持有或换仓；
     - **`all_filtered_out`（`qualified.length === 0`）**：应参与的已核验标的覆盖完整且全部未通过走势过滤 → 确认为**走势弱市**，撤销待买单并对当前持仓下达清仓转现金卖单（跌停顺延）。
5. **非调仓日风控**：已统一并入上述「步骤 1 每日先执行既有持仓独立风控」，确保调仓日（含调仓日候选池覆盖不足时）与非调仓日均在当日收盘优先执行 `-7%` 成本止损与上证 `bear_weak` 清仓，绝不遗漏。

### 5.3 共同比较起点、空基准显式处理、零前视等权基准与覆盖率披露
1. **共同比较起点 `startDate`（策略、沪深300、等权三线同源对齐）**：
   - 以回测请求窗口内**上证指数 `sh000001` 的连续已核验交易日**为主日历轴，取完成 60 日预热且至少存在可交易候选 ETF 的首个交易日作为共同起算日 `startDate`；
   - 轮动策略、沪深300 ETF（`510300`）基准、以及 18 只 ETF 等权基准三者统一在 `startDate` 归一化为 `initialCapital` 起算，保证严格同起点对照。
2. **基准空值 / 断层显式处理（修复 [src/backtestMetrics.js:19-74](../src/backtestMetrics.js#L19-L74) `benchmark: null` 被算成 `-100%` 的隐患）**：
   - 扩展 `computePerformanceStats`：当 `end.benchmark == null` 或 `split.benchmark == null`（或非有限正数）时，**显式返回 `benchmarkReturnPct: null`、`excessReturnPct: null`、`isBenchmarkPct: null`、`isExcessReturnPct: null`、`oosBenchmarkPct: null`**（绝不把 `null` 隐式转 `0` 算出 `-100%`！），同时正常保留策略自身净值、收益、最大回撤与夏普比率；
   - **沪深 300 ETF（`510300`）在 `startDate` 缺柱或中途断层**：若 `510300` 在共同起点 `startDate` 缺柱/未就绪，或在回测途中发生未核验价格断层，保留轮动策略净值与等权基准，将 `benchmarks.hs300Available = false`、`hs300ReturnPct = null`、`hs300ExcessReturnPct = null` 并记录 `hs300BrokenFrom`（或缺失原因）。
3. **零前视 18 只 ETF 等权基准（仅按 `startDate` 当时可知资格固定成分）**：
   - 仅依据 **`startDate` 当日已可知的资格**（在 `startDate` 当日有有效交易柱且 `replay.windowAt(startIdx).length >= 60`）锁定等权篮子成分与初始等权份额，**绝不偷看 `startDate` 之后是否缺柱或断层**；响应显式披露 `benchmarks.equalWeightIncludedCodes` 与 `benchmarks.equalWeightIncludedCount`。
   - **后续成分缺柱 / 断层处理规则**：
     - 某成分 ETF 在 `startDate` 之后正常停牌或临时缺柱（无未核验价格口径断层）：当日沿用其上一有效收盘价（Mark-to-Last-Known）参与等权合成估值，当日标记 `equalWeightEstimated: true` 并累计进 `coverage.equalWeightStaleDays`；
     - 某成分 ETF 后续发生**未核验价格口径断层**：保留策略净值与策略绩效，从该断层日起标记 `benchmarks.equalWeightBrokenFrom`（记录具体断层标的与日期）、中断后续等权基准曲线，并将 `equalWeightReturnPct` 与 `equalWeightExcessReturnPct` 置为 `null`（不可用）。
4. **实际持仓缺柱 / 停牌估值与覆盖率**：
   - 若某交易日**当前实际持仓 ETF** 停牌或缺少当日 K 线（非价格断层）：当日不可卖出，组合净值按该 ETF **最近已知有效收盘价（Mark-to-Last-Known）** 估值，并在日度曲线点标记 `valuationEstimated: true`，汇总返回 `coverage.staleValuationDays`（持仓停牌/缺柱估值天数）与 `coverage.usableEtfCount / poolSize`。

### 5.4 接口契约与前端展示
- **新增接口**：`POST /api/rotation/backtest`
  - 请求体：`{ days: 180 | 300 | 500, initialCapital?, commissionRate?, minCommission?, slippageRate? }`
  - 响应体：包含 `poolSize`、`coverage`（`usableEtfCount`、`excludedEtfs`、`staleValuationDays`）、`period`（`startDate`、`endDate`、`tradingDays`、`inSampleEnd`）、`costs`、`metrics`（复用 `computePerformanceStats` 70%/30% 口径 + `cashDaysPct`、`switchCount`、`pendingSellCarryDays`）、`benchmarks`（`hs300ReturnPct`、`equalWeightReturnPct`、`equalWeightIncludedCount`）、`currentSuggestion`、`equityCurve`、`rebalanceLogs`。
- **前端展示**：在回测页 18 只 ETF 轮动雷达下方新增「18 只 ETF 极简轮动历史回测（Top 1 · 5 日调仓）」卡片，使用 `lightweight-charts@5.2.1`（静态署名、无内联样式）绘制三线净值对比与 70%/30% 分界线，展示调仓记录、覆盖率与停牌估值提示，并补齐 [public/views/shared.js](../public/views/shared.js) `GLOSSARY` 的 `ⓘ` 术语解释。

---

## 6. 顺带纳入的二次复审 2 项前端遗留修复

在 M1 中一并修复上一轮 Code Review 发现的 2 处前端 `Medium` 缺陷：
1. [public/app.js](../public/app.js)（第 234–237 行与第 393 行）：将 8 秒轮询 `healthOnly` 防重绘与 `lastRenderedBacktestHealth` 缓存扩展到 `state.view === 'matrix'`，避免独立矩阵页每 8 秒重建 DOM 导致横向滚动条重置与输入框失焦。
2. [public/views/backtest.js](../public/views/backtest.js)（第 717–723 行）：在 `#btn-bt-rebuild` 的 `finally` 中补充 `else if (state.view === 'matrix') await refresh(true);`，防止重建期间切到矩阵页后按钮停留在禁用态。

---

## 7. 文件变更清单

| 阶段 | 新增 / 修改文件 | 核心改动 |
| :--- | :--- | :--- |
| **M1（费用 + 第9套含风格基准 + 复审修）** | `src/tradingCosts.js`、`src/positionRisk.js`、`src/strategyFactors.js`、`src/market/styleBenchmark.js`（新增）、`src/store.js`、`src/market/history.js`、`src/marketData.js`、`src/scanner.js`、`src/backtester.js`、`src/analyzer.js`、`src/main.js`、`public/app.js`、`public/dialogs.js`、`public/views/settings.js`、`public/views/backtest.js`、`public/views/shared.js`、`public/views/watchlist.js` | 费用三级优先级与 `config.json` 持久化、批次冻结、独立 `minCommission`、`breakevenExitPrice`、`evaluateChandelierExit` 与 SQLite 7 列止损状态持久化/可还原区间修订重算与不可还原变更暂停确认/逐日连续补算、原 8 套 `historyVersion` 与第 9 套 `styleHistoryVersion` 分离、风格基准双源核验与上证兜底（专供第 9 套 `atr_vol_trend`）、复审 2 项修复 |
| **M2（P1-A 离线日 K 线图）** | `public/vendor/lightweight-charts.standalone.production.mjs`（新增）、`public/vendor/LICENSE`（新增）、`public/vendor/NOTICE`（新增）、`public/components/klineChart.js`（新增）、`src/backtester.js`、`src/main.js`、`public/views/backtest.js`、`public/styles.css` | 锁定 `lightweight-charts@5.2.1` + `attributionLogo: false` + 静态署名、撮合期全量 `markers` + `stopTrack` + 复盘展示口径折算（悬停保留原始计算值/成交价）、`includeChart` 开关与矩阵补拉同参同版守卫 |
| **M3（P2-B ETF 极简轮动）** | `src/rotationBacktester.js`（新增）、`src/market/history.js`、`src/marketData.js`、`src/backtestMetrics.js`、`src/main.js`、`public/views/backtest.js`、`public/views/shared.js` | 采集层分段已核验历史输出、`computePerformanceStats` 显式处理空/断层基准、Top 1 / 5 日调仓 / 每日持仓断层停算 / 卖单顺延与买单撤销状态机、共同起算零前视等权基准、`POST /api/rotation/backtest` 与前端轮动回测面板 |
| **全阶段测试** | `test/p1-atr-chart.test.js`（新增）、`test/p2-rotation-benchmark.test.js`（新增）、`test/core.test.js`、`test/ui-matrix.test.js` | 相同费用下原 8 套逐位与相对排序回归、费用优先级与 `10.11 / 10.02` 精确算例、吊灯状态跨重启/减仓/除权恢复、带基准代码版本防碰撞、除权图表口径对齐与补拉版本守卫、轮动零前视与跌停顺延、CSP 与真 Chrome 端到端验证 |

---

## 8. 分阶段实施顺序与验收标准

### 里程碑 M1：可配最低佣金/费率 + 复审 2 项小修 + 第 9 套独立策略 `atr_vol_trend`（含风格基准）
- **验收标准**：
  1. **原 8 套零变动（同费用口径）**：在相同费用参数下，原 8 套策略在既有样本上的收益、成交笔数、夏普比率与原 8 套内部相对排序 **100% 逐位一致**；调整费率/最低佣金后收益与排名按新费用正确联动。
  2. **费用优先级与精准保本算例**：验证「显式请求值（含 `0`）→ `config.json` → 出厂值」与矩阵批次费用冻结；验证 `10 元买 100 股、佣金万 2.5、股票印花税万 5` 在最低佣金 `5` 元时保护价为 **`10.11` 元**，免五（`0` 元）时保护价为 **`10.02` 元**。
  3. **吊灯状态持久化、逐日峰值重建、跨变更统一守卫（修订/漏扫/未初始化）、连续日补算与实盘路径隔离**：验证按持仓基准完整时间戳通过 `latestCompletedTradingDate` 选柱锚定 `stopInitPrice`（如 `12月1日 10:00` 建仓隔日补扫仍锚定 `11月30日` ATR；证据不足置 `pending_init`）；**专项验证逐日峰值重建（对比「每天连续运行」与「停机数日后补算，且账本 `peakPrice` 已记录后一日更高点」的逐日保护线 100% 一致，且排除建仓当日买入前的日高）**；验证输入可还原区间内的历史日 K 修订（旧日高虚高曾把保护线抬至 `10.90` 元，未发生减仓/改费率，后续 `publishMarketHistory` 推送更正后的日高/低/收使 `priceRevision` 递增且 `revisionDates` 命中 $\le$ `stopLastFinalizedDate`）时，旧吊灯状态自动失效并从持仓基准按新已核验历史重算，不沿用虚高保护线也不补发旧提醒；专项验证三类跨不可还原变更用例：①「先减仓，再更正减仓前日 K」；②「漏扫后先减仓再补扫」（周一已推进、周二漏扫、周三早上减仓、周三收盘补扫，即使日 K 无修订）；③「首次扫描前已减仓」（建仓尚未初始化即减仓后再首次扫描）——三者均严禁用减仓后股数/新费率补算或倒算变更前交易日，一律进入 `stopStage = 'needs_review'` 暂停吊灯并提示确认当前持仓基准；验证同修订版本、未跨变更下停机漏扫按 `stopLastFinalizedDate` 逐日连续补算恢复保护线（漏扫日 `ATR=0.50` 升至 `10.90`，恢复日 `ATR=1.00` 仍保留 `10.90` 且不补发旧告警），并专项验证「周一已处理、周二缺柱、周三有定稿」时绝不跨过周二推进，待周二补齐后再按「周二 → 周三」顺序重算；验证第 9 套在实盘中显式隔离经典 `atrStopPct` 与经典 `trailingStopPrice` 自动卖出路径（盘中常规提示独立显示）；验证算法保护线仅在定稿收盘推进、未跨变更减仓延续、除权 `peakNeedsReview` 暂停与重锚；验证当 `stage === 'init'` 或收盘价 $\le \text{initStopPrice}$ 时触发 5 日止损冷却；验证实盘估算标注。
  4. **分策略双版本接口、风格隔离与双源回退**：验证保留顶层 `historyVersion` 给原 8 套、独立 `styleHistoryVersion` 给第 9 套且保留 `bindingRunId` 与逐策略 `bindingToken`；验证**仅修改风格基准配置或更新风格基准日 K 后，ATR 旧凭据失效（409），原 8 套旧凭据仍可正常绑定**；验证风格数据缺失时仅第 9 套不可比较/不签发 `bindingToken`，原 8 套正常交付与绑定；验证 `sh000688` 与 `sh000852` 同修订号/同日期下绝不碰撞、`sh000688` 任意 2 家独立源可核验时正常使用（凑不足 2 家回退 `sh000852`）；验证上证放量暴跌兜底熔断生效。
  5. **复审回归**：独立 `matrix` 页 8 秒轮询无数据变化时不重绘；重建期间切至 `matrix` 页完成后自动恢复可操作状态。

### 里程碑 M2：P1-A 本地离线日 K 线买卖点叠加图（`lightweight-charts@5.2.1`）
- **验收标准**：
  1. **展示口径与原始值双校验**：对含 `10 送 10`（2 倍送转）和现金分红的合成日 K，校验送转前日的 `chart.bars[i].ma20` 与 `chart.bars[i].close` 处于同一复权尺度（无错位），且 `rawMa20` / `markers[].rawPrice` 严格等于策略当时计算值与真实成交价。
  2. **全量标记与矩阵补拉分策略守卫**：超过 40 笔交易时 `markers` 完整包含全部买/减半/卖/止损与未平仓建仓点；矩阵请求 `includeChart: false` 不含图表负载；点击单元格补拉严格沿用 `batch.params`，同时校验行身份与包含 `requestedDays` + 实际选中区间 `[startDate, endDate]` 的非空 `snapshotVersion`；**版本不一致时一律拒绝旧统计混配新曲线，但仅 `styleHistoryVersion` 变化时只撤回 ATR 绑定资格并保留原 8 套有效绑定，仅顶层 `historyVersion` 变化时才撤回依赖它的全部绑定**。
  3. **CSP、署名与内存清理**：`public/vendor/` 包含 `LICENSE` 与 `NOTICE`；真 Chrome 渲染图表期间 `securitypolicyviolation = 0`、`pageerror = 0`、静态署名可见、反复切页无残留 Canvas 实例。

### 里程碑 M3：P2-B 18 只 ETF 极简轮动回测引擎（Top 1 · 5 日调仓）
- **验收标准**：
  1. **采集到轮动全链路零前视测试**：构造含未核验除权断点的 170 根日 K（第 101 根断点），从采集层分段输出一路跑到轮动引擎，固定相同 `startDate` 与 5 日调仓相位对比完整窗口与截断最后 20 交易日结果，验证截断日前全部调仓候选池、委托、持仓、净值与等权基准成分逐日逐笔完全一致。
  2. **每日断层停算、空基准、先覆盖后走势、停牌复牌连续性与每日统一风控专项测试**：验证任意交易日持仓遭遇未核验断层时正式净值与绩效截止到最后可核验日，并覆盖「持仓断层当日无柱」（先查 `unverifiedBoundaryDates`）；验证 `benchmark: null`、`510300` 起算日缺柱或中途断层、等权成分断层时策略净值保留且对应基准返回 `null`（绝非 `-100%`）；**专项验证「已核验停牌复牌不截断连续窗口」（构造「交易、已核验停牌无柱、复牌」序列，复牌日沿用停牌前已预热连续段而不被切成 1 根新窗口，同时未知缺柱与价格断层仍被拦截）**；**专项验证「调仓日候选池缺数但持仓行情已核验且跌破建仓成本 7% 时仍生成次日清仓卖单」**；专项验证「先判覆盖、再判走势」与按 $t$ 日截断的合法排除硬证据：① 18 只中 17 只采集失败、剩余 1 只通过走势过滤时，短路判定 `pool_data_unavailable`（撤待买单、暂停新开仓，不买入残缺池 Top 1）；② 18 只中 17 只采集失败、剩余 1 只未通过走势过滤时，同样判定 `pool_data_unavailable`（不误清仓已有持仓，继续执行已核验风控）；③ 「实际上市 40 日」（采集层提供明确 `listedDate` 且 $[\text{listedDate}, t]$ 逐日完整）归类为合法 `excluded_normal`，其余 17 只正常进入走势过滤与选优；④ 「未来缺柱不倒灌预热分类」（某 ETF 上市前 40 日完整、第 50 日缺柱，同时用完整窗口与截断窗口回放，验证第 50 日缺柱绝不改变第 40 日的 `excluded_normal` 分类与当日委托）；⑤ 「成熟 ETF 只返回 40 根」（上市早于 60 日或 `listedDate` 未知/历史被截断）归类为 `data_unavailable`，触发 `pool_data_unavailable` 暂停选优；⑥ 仅含已证实未上市/新上市预热/已核验停牌且无采集故障时，其余应参与已核验标的正常进入走势过滤，全未通过才清仓转现金；验证 `shGate.available === false` 暂停开仓撤买单、`bear_weak` 禁开撤买并清仓可成交持仓、旧仓跌停顺延绝不透支、每日相对建仓成本浮亏 $\le -7\%$ 止损与停牌日 `valuationEstimated` / `staleValuationDays`。
  3. **共同起点等权基准与全量回归打包**：验证轮动、沪深 300 与等权基准共起于 `startDate`，等权成分仅按 `startDate` 当日资格固定；`FINSOFT_BROWSER_TESTS=1 npm test`、`pytest`、`sync-gateway-market-rules.js --check` 全绿，且 `scripts/publish-windows.ps1` 打出含 `public/vendor/` 的完整 Windows 发布包。
