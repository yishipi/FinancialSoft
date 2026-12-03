# Phase 3 设计文档：极简本地 AI 盘后复盘（`agy` CLI）与 UI 10 项易用性优化

> 状态：**已定稿**（Q1: A / Q2: 先全量扫 / Q3: A / Q4: A / Q5: 接受）  
> 目标范围：在不改动原有任何后端业务 API、扫盘风控与 `src/llm.js` 逻辑的前提下，新增「按日期目录落盘 + 本地 `agy` CLI 联网复盘 + 简报推送」能力，并系统落地 10 项前端 UI 易用性优化。

---

## 0. 设计原则与「反过度设计」约束

1. **原有 API 零破坏**：`src/llm.js`（盘中 OpenAI 兼容 HTTP 复核）、`/api/scan/*`、`/api/watchlist/*`、`/api/backtest/*`、`/api/rotation/*`、`src/store.js` 核心表结构与交易风控状态机**全部保持不变**。
2. **极简与隔离优先**：盘后复盘作为独立旁路模块运行；子进程超时、崩溃、`agy` 未登录或联网失败，**绝不阻塞**主 HTTP 服务、扫盘主循环或回测任务。
3. **数据口径诚实**：复盘结论允许 `agy` 联网检索当日板块催化与新闻，但**所有指数点位、成交额、ETF 涨跌幅与用户持仓盈亏必须以本地导出的 `snapshot.json` 为唯一事实源**，禁止模型用网页二手摘要覆盖本地真实收盘数据。
4. **严格遵守既有前端约束**：零构建原生 ESM、零第三方运行时 CDN、严格 CSP（`script-src 'self'; style-src 'self'`，零内联 `style="..."`、零 `onclick=`、零原始 HTML 透传）。

---

## 1. 先确认的 5 个待决问题（需要你拍板，未默认迎合）

在进入编码前，以下 5 个点存在真实取舍或潜在坑点，请逐条确认：

### Q1 · 15:30 定时遇到休市日或「15:30 时电脑关机/未开软件」怎么处理？
- **不建议无脑每天 15:30 跑**：周末与法定节假日没有新行情，强制跑 CLI 只会浪费额度并推送无意义内容。建议默认**仅在 A 股交易日执行**（复用现有 `tradingDateState(date, holidays) !== 'closed'`）。
- **需确认**：如果某个交易日 15:30 时电脑休眠或软件未启动，你在当天 **18:00 才打开软件**，是否希望：
  - **选项 A（推荐）**：不自动补跑，保持「15:30 定时窗口（如 15:30–15:45）触发一次，错过可手动点按钮」，避免晚上打开电脑突然触发推送和卡顿；
  - **选项 B**：只要当天是交易日且已过 15:30、当日尚无 `review.md`，开机后自动补跑一次并推送。

### Q2 · 15:30 触发复盘时，如果当时尚未做过 15:05 后的收盘扫盘，数据从哪来？
- **真实坑点**：你今天 15:14 时本地数据库里 `radar_snapshots` 停留在 `08:14`，部分个股 `signals` 停留在 `09:41`。如果 15:30 复盘直接只读 SQLite，**AI 会拿早盘价格写收盘复盘，结论完全失真**。
- **可选方案**：
  - **选项 A（推荐，真正与主程序隔离）**：导出 `snapshot.json` 时，复盘模块自行做一次**轻量只读收盘价拉取**（单次批量请求腾讯公开行情接口拿到 6 大指数 + 18 只 ETF + 自选持仓的 15:00 收盘价，再叠加 SQLite 里已有的近 60 日 K 线算 MA5/MA10/MA20/MA60/区间高低点）。**不抢主程序扫盘锁、不写 SQLite 持仓/信号表**，耗时 < 2 秒；
  - **选项 B**：15:30 时若发现本地最新快照早于当日 15:00，先调用主程序全量扫盘 + 雷达扫描再导出（缺点：与主程序强耦合、共享扫盘锁，且可能因单源/沙盒波动拖慢复盘）；
  - **选项 C**：严格只读 SQLite，若快照时间早于 15:00 则直接中止并推送「缺少收盘快照」提示。

### Q3 · `agy` CLI 无头模式启用「联网搜索」的权限与耗时边界
- **真实技术约束**：
  1. 允许 `agy` 联网搜索后，单次耗时通常从纯本地的 15–25 秒拉长到 **45–120 秒**，且外部新闻摘要可能出现点位误差（今天实测网页搜索就把上证 3667.76 错写过 3662.45）。因此 Prompt 必须强约束「**一切指数/持仓价格以本地 `snapshot.json` 为准，联网仅用于查板块驱动与新闻风险**」。
  2. `agy --print` 无头运行时，如果工具权限触发交互确认，子进程会静默挂死直到超时。具体在 Windows 上 `agy --print` 使用 `--sandbox` 还是 `--mode plan` / 特定权限参数才能「**允许 `read_file` + `search_web`，同时禁止 `write_file` / `run_command` 改写本机文件**」，**开工前必须在本机用真实 `agy.exe` 跑一条冒烟命令核实**，不能靠猜参数上线。
- **需确认**：如果实测发现当前版 `agy` 无法细粒度做到「只允许 `search_web`、禁止其它工具」而只能在「纯只读无工具」和「`--dangerously-skip-permissions` + 独立空数据目录」之间二选一，你接受哪种？
  - **选项 A**：若无法细粒度限制，仍以独立目录 `reviews/YYYY-MM-DD/` 隔离 + Prompt 严禁修改文件来跑联网复盘；
  - **选项 B**：若无法禁止 shell/写工具，则降级为「由 Node 程序先抓好收盘数据与可选公开财经快讯写进文件夹，再让 `agy` 无工具纯推理」。

### Q4 · 推送内容策略：所有通道都推「完成通知 + 简报」，还是按通道区分长短？
- 你提到「把复盘内容放到本地，推送复盘完毕以及简报」。
- **需确认**：
  - **选项 A（极简统一，推荐）**：所有已启用通道（Bark / 微信 / 邮件）都只推**「今日复盘已生成 + 300–450 字核心简报（大盘定调 / 机会 / 风险 / 持仓重点）+ 本地目录路径」**，完整 Markdown 回软件看板看或直接打开 `review.md`。优点：不超任何通道字数限制，实现最简单；
  - **选项 B**：Bark 推 300 字简报，微信（WxPusher/PushPlus/Server酱）与邮件推完整 `review.md` 全文。

### Q5 · UI 优化 #2「决策暂停时仍显示参考价」的安全底线
- 之前 Phase 1/2 刻意在行情暂停时隐藏价格为 `--`，是为了防止用户拿未核验/过期价格下单。
- 如果按优化 #2 改为「灰色展示参考价 + 标明待定稿」，我坚持加三条硬底线，否则宁可不改：
  1. 仅展示**当日**已观测到的价格（跨日或过期报价仍显示 `--`）；
  2. 明确灰字加标签 `参考价·未定稿`，与可决策的正式价视觉明显区分；
  3. **绝不自动预填**进「标记买入 / 标记卖出」弹窗（`positionQuote` 暂停时仍传 `null`），且顶部账户总览条若包含未定稿标的，必须显示「含待定稿参考价」。
- **请确认**：是否接受这三条底线？

---

## 2. Part A：极简本地 AI 盘后复盘设计（`agy` CLI）

### 2.1 目录与文件落盘规范

统一落在现有应用数据目录（`store.dbPath` 同级，即 `%LOCALAPPDATA%\FinancialSoft\reviews\`），按交易日建子目录：

```text
%LOCALAPPDATA%\FinancialSoft\reviews\
  ├── .lock                     # 跨进程单次执行锁（PID + startedAt，防定时与手动/独立触发撞车）
  └── 2026-12-02\
      ├── attempt.json          # 最近一次运行状态与失败原因
      ├── report.json           # 当前已发布的成功版本
      └── runs/<version>/
          ├── snapshot.json     # 当日已核验的收盘数据与持仓快照
          ├── schema.json
          ├── prev_review.md    # 可选，用于跟踪上次复盘
          ├── review.md         # 完整报告，可直接用文本编辑器打开
          └── meta.json         # 简报与推送结果
```

交易日 15:05 后可生成当天报告。启用的自选标的缺少已核验收盘价时，复盘先尝试补扫，停用标的不触发补扫。缺少已核验的大盘收盘行情时暂停复盘，缺少个别 ETF 或个股收盘价时保留缺口。历史日期只能使用该日已归档的定稿快照重跑。除权后的持仓在确认实际股数和成本前暂停估值。持仓估值覆盖不足时，只提供已估值金额，仓位占比和全仓盈亏留空。

#### `snapshot.json` 核心结构（精简、无冗余大数组）
```json
{
  "reviewDate": "2026-12-02",
  "generatedAt": "2026-12-02T15:30:05+08:00",
  "dataSource": {
    "closePriceMode": "live_readonly_quote",
    "hasUnverifiedClose": false
  },
  "market": {
    "score": 63,
    "actionLabel": "观望 / 持有",
    "hmmState": "趋势拉升态",
    "totalAmountYi": 18183,
    "breadth": { "upCount": null, "downCount": null, "upRatio": null },
    "indices": [
      { "code": "000001", "name": "上证指数", "close": 3667.76, "pctChange": 0.40, "high": 3682.58, "low": 3649.23, "amountYi": 8354.4, "volumeRatio": 0.87, "ma20": 3608.17, "support": 3455.04, "resistance": 3701.59 }
    ],
    "topSectors": [],
    "bottomSectors": []
  },
  "etfRadar": [
    { "code": "512720", "name": "计算机ETF国泰", "sector": "信创/软件", "close": 1.022, "pctChange": 3.44, "ret5d": 15.61, "ret20d": 1.49, "vsMa20Pct": 5.46, "volumeRatio": 1.06, "amountYi": 0.2 }
  ],
  "portfolio": {
    "totalMarketValue": 102500,
    "totalCost": 100000,
    "totalPnlYuan": 2500,
    "totalPnlPct": 2.50,
    "todayPnlYuan": -350,
    "holdings": [
      {
        "code": "600000",
        "name": "示例银行",
        "strategy": "dual_thrust",
        "weightPct": 100.0,
        "shares": 10000,
        "costPrice": 10.00,
        "close": 10.25,
        "pctChange": -0.34,
        "pnlPct": 2.50,
        "pnlYuan": 2500,
        "todayPnlYuan": -350,
        "ma5": 10.18,
        "ma10": 10.12,
        "ma20": 10.05,
        "ma60": 9.85,
        "low60": 9.40,
        "high20": 10.60,
        "atr14": 0.2150,
        "stopStatus": null,
        "stopEffectivePrice": null,
        "pausedReason": ""
      }
    ],
    "watchlistNonHolding": []
  },
  "todaySignals": [
    { "capturedAt": "2026-12-02T15:10:34+08:00", "targetName": "示例银行", "actionLabel": "观望 / 持有", "score": 50, "risks": [] }
  ]
}
```

#### `meta.json` 结构
```json
{
  "reviewDate": "2026-12-02",
  "status": "done",
  "trigger": "scheduled",
  "startedAt": "2026-12-02T15:30:01+08:00",
  "finishedAt": "2026-12-02T15:31:08+08:00",
  "durationMs": 67200,
  "cliPath": "agy",
  "model": "",
  "title": "2026-12-02 A股收盘复盘 · 科技领涨权重分化",
  "brief": "【大盘】上证3667.76(+0.40%)，两市1.82万亿缩量震荡...\n【机会】...\n【风险】...\n【持仓要点】...",
  "pushed": true,
  "pushedAt": "2026-12-02T15:31:10+08:00",
  "pushChannels": ["bark", "wxpusher"],
  "pushError": "",
  "error": ""
}
```

### 2.2 `agy` CLI 隔离执行机制

新增独立模块 `src/dailyReview.js`（同时支持被主服务调用，也可直接通过 `node src/dailyReview.js --date 2026-12-02` 独立运行，方便脱离主程序单次调试或交由 Windows 任务计划程序触发）：

1. **输入与结构化输出**：
   - 使用 `child_process.spawn(exe, args, { cwd: dayDir, shell: false, windowsHide: true })`；
   - Prompt 经过长度限制后作为单一 `--print=…` 参数传递。CLI 接受 `agy`、`agy.exe` 或显式指定的本地绝对路径，启动和探测均关闭 shell；
   - 通过 `--json-schema` 强约束 `agy` 返回固定 JSON：
     ```json
     {
       "type": "object",
       "required": ["title", "brief", "markdown"],
       "properties": {
         "title": { "type": "string" },
         "brief": { "type": "string" },
         "markdown": { "type": "string" }
       }
     }
     ```
   - `brief` 用于手机弹窗和简报推送，`markdown` 写入 `reviews/YYYY-MM-DD/runs/<version>/review.md`。接收时校验三项均为非空文本，并限制标题和简报长度。
2. **与主程序彻底隔离**：
   - 已有足够收盘数据时直接导出，缺少收盘证据时先调用现有扫盘与 ETF 雷达采集。CLI 以独立目录运行；
   - **单并发文件锁（`reviews/.lock`）**：先写入 `{ pid, startedAt, token }`，再以硬链接原子发布。释放时核对持有者，遗留锁可在下次运行时回收；
   - **超时强杀进程树**：默认超时 `180` 秒（可在配置中调，联网搜索需要比纯推理更宽裕的窗口），同时传入 `--print-timeout 180s`；超时后在 Windows 执行 `taskkill /PID <pid> /T /F` 彻底清理子进程树，避免孤儿进程常驻；
   - **异常隔离**：CLI 失败时写入 `attempt.json` 并回收本次未发布的目录，已发布的报告继续可查看。生成成功后才切换 `report.json` 指向的版本。
3. **每日 15:30 定时调度与幂等**：
   - 主服务内置一个轻量级 30 秒检查定时器（完全独立于 `scanner.enabled`，即使暂停盘中自动扫盘，只要开启「每日 15:30 自动复盘」仍会准时触发）；
   - 触发条件（全部满足才执行）：
     1. 设置项 `dailyReview.enabled === true`；
     2. 当日为 A 股交易日（`tradingDateState(today, holidays) !== 'closed'`）；
     3. 当前北京时间已到 `15:30`（且符合 Q1 确认的时间窗口策略）；
     4. 当日尚无已发布报告，未使用当日的自动执行机会，也没有仍持有执行锁的任务。自动尝试失败后可手动重试。
   - 手动点击「立即生成今日复盘」时允许传入 `force: true` 覆盖重跑。若已生成但推送失败，可单独点「重新推送简报」，同一版本的并发补推合并为一次。独立命令可传 `--no-push` 只归档。

### 2.3 推送设计（复用现有通知通道）

在 `src/notifier.js` 中仅**新增**一个方法 `sendDailyReview({ reviewDate, title, brief, markdown, reviewPath })`（不改动现有 `sendSignal` / `sendSummary`）：
- 按 Q4 确认结果分发到所有已启用通道（Bark / WxPusher / PushPlus / Server酱 / SMTP）；
- 推送正文包含：
  - 标题：`【复盘完毕】${title}`
  - 正文：`${brief}\n\n完整复盘已保存：${reviewPath}`
- 推送记录写入现有 `email_logs`（`kind: 'daily_review'`），在「买卖信号与邮件」页的推送审计日志中直接可见。

### 2.4 新增极简配置与只增不改接口

- **配置项**（写入 `config.json` 的 `dailyReview` 字段，向后兼容，缺省关闭）：
  ```json
  "dailyReview": {
    "enabled": false,
    "scheduleTime": "15:30",
    "cliPath": "agy",
    "model": "",
    "effort": "medium",
    "allowWebSearch": true,
    "timeoutSeconds": 180,
    "autoPush": true
  }
  ```
- **新增接口（原有 API 0 改动）**：
  - `GET /api/review/daily?date=YYYY-MM-DD`：返回可用复盘日期列表、当前执行状态（`running` / `runningDate`）、指定日期（默认最新）的 `meta` 与 `markdown` 原文；
  - `POST /api/review/daily/run`：手动触发复盘（`{ date?, force?, push? }`），确认受理后立即返回运行状态，页面轮询显示结果；
  - `POST /api/review/daily/push`：对指定日期已落盘复盘重新执行简报推送（不重跑 CLI）。

---

## 3. Part B：UI 10 项易用性优化细化设计

按 **P0 → P1 → P2** 分为三档，逐项明确改动位置、交互逻辑与边界约束。

### P0 · 高频痛点（优先实施）

#### 1. 账户持仓总览条 & 单票仓位占比
- **改动文件**：`public/views/watchlist.js`、`public/views/dashboard.js`、`public/views/shared.js`、`public/styles.css`
- **计算逻辑**（封装为 `summarizePortfolio(watchlist, priceResolver)` 纯函数，单测覆盖）：
  - 仅统计 `positionStatus === 'holding'` 且 `holdingShares > 0` 的标的；
  - **总市值**：`∑(有效价 × holdingShares)`；
  - **总成本**：`∑(costPrice × holdingShares)`（若某持仓未填 `costPrice`，总成本/总盈亏标注「部分持仓未填成本」，不把缺失当 0）；
  - **今日盈亏**：`∑((现价 - 昨收) × holdingShares)`（仅当当日有效价与昨收均存在时计入）；
  - **累计盈亏与收益率**：`(总市值 - 总成本)` 与 `(总市值 - 总成本) / 总成本`；
  - **单票占比与最大集中度**：`单票市值 / 总市值`，若单票占比 `>= 40%` 用温和警示色（`.warn`）提示「单票集中度偏高」。
- **展示位置**：
  - 自选页顶部新增 4 格汇总卡片（总市值 / 今日盈亏 / 累计盈亏 / 最大单票占比）；
  - 持仓每行「仓位账本」下新增一行：`市值 ¥96,957 · 占组合 47.4%`；
  - 看板第 4 张统计卡副标题补充 `总市值 ¥xx万 · 累计浮盈亏 xx%`。

#### 2. 「决策暂停」与「参考报价」视觉解耦
- **改动文件**：`public/views/watchlist.js`、`public/views/dashboard.js`、`public/views/shared.js`、`public/styles.css`
- **核心逻辑**：
  - 新增 `referenceQuoteForDisplay(item, latestSignal, { offline, scanner })`：
    - 当 `liveSignal` 正常可用时，照常展示正式价格；
    - 当 `liveSignal` 被暂停（如 15:10 等待双源收盘定稿），且 `!offline`、且 `latestSignal` 存在有效 `price > 0` 且 `quoteDate` 为当前交易日（非跨日陈旧价）时，返回 `{ price, pctChange, prevClose, unverified: true }`；
  - 价格列用 `.price-ref`（浅灰降噪样式）渲染价格与涨跌幅，下方附小字 `参考价·待定稿`；
  - **铁律**：`positionQuote(item)`（给买入/卖出弹窗自动预填用的）**保持原逻辑不变**，暂停态一律返回 `null`，禁止拿参考价自动预填成交价；账户汇总条若用到任意一条 `unverified` 价格，显示 `含待定稿参考价` 提示。

#### 3. 异常状态精准「一键处理」闭环
- **改动文件**：`public/views/watchlist.js`、`public/views/dashboard.js`、`public/views/shared.js`
- **反过度设计原则**：**绝不做“不管啥错都塞一个重建 K 线按钮”的假修复**，必须按真实根因精确映射动作：

| 异常类型（匹配条件） | 展示的快捷按钮 | 点击后的实际行为 |
| :--- | :--- | :--- |
| 第 9 套吊灯暂停（`item.stopStatus === 'needs_review'` 或 `item.peakNeedsReview`） | `确认持仓基准` | 直接打开 `openPositionDialog(item, 'holding', ...)` 并高亮基准确认勾选框 |
| 盘后等待双源定稿 / 报价过期暂停（文案含「未获得两家独立行情源」「报价已过期」「重新扫描」） | `重新核验` | 直接调用 `/api/scan/target` 重扫该标的 |
| 分钟归档脏数据 / 本地归档口径不符 | `重建本地K线` | 跳转到该标的回测页并聚焦重建按钮 |
| 需要手动过验证码（`scanner.verificationRequired`） | `打开行情验证` | 复用现有 `promptMarketVerification` |
| 上游历史断点 / 缺成交量（如 `2025-06-20 无法核验成交量或参考前收`） | `查看详情`（不给无效重建按钮） | 展开说明或跳回测页查看覆盖区间诊断，避免用户反复点重建却依然报错的挫败感 |

#### 4. 「清空仓位」防误触保护
- **改动文件**：`public/views/watchlist.js`
- **逻辑**：
  - 将「清空仓位」从主操作排移入「更多 ▾」菜单（位于「编辑」下方、「删除」上方）；
  - 点击时弹出明确确认：`confirm('确认将 ' + item.name + ' 重置为空仓观察？此操作会清空当前持仓股数、成本与保护线状态。')`。

---

### P1 · 核心工作流提效

#### 5. 「短线算法与回测」页内 3 子标签 + 折叠费用参数 + 独立轮动表单
- **改动文件**：`public/views/backtest.js`、`public/app.js`、`public/styles.css`
- **拆分方案**：
  - 页内顶部增加分段标签（`state.backtestTab`: `'single' | 'rotation' | 'factors'`，默认 `'single'`）：
    1. **单标的深度回测**：自选快捷芯片 + 板块预设 + 精简主参数栏（标的代码 / K 线周期 / 历史交易日数 / 初始资金）+ 可折叠 `<details>`「高级交易费用（默认继承系统设置：万 2.5 / 最低 ¥5 / 滑点 0.1%）」+ 回测结果表 + K 线图 + 逐笔交易；
    2. **18 ETF 轮动（雷达 + 回测）**：上半部分 18 只实时轮动雷达完整榜，下半部分 18 ETF 历史轮动回测（使用独立的精简表单：仅周期 + 资金 + 可折叠费用，**彻底脱离单标的 `code` 输入框**）；
    3. **实时短线因子**：标的切换器 + 7–8 张算法卡片（RSRS / R-Breaker / Dual Thrust / VWAP / 隔夜拆分 / Kalman / DTW / 协整 / HMM）。
  - **跨页跳转联动**：
    - 从看板点「查看 18 只完整榜」→ 自动切换到 `backtest` 页的 `rotation` 标签；
    - 从看板/自选点「回测」→ 自动切换到 `backtest` 页的 `single` 标签；
  - **测试兼容**：同步检查 `test/ui-matrix.test.js` 中的浏览器选择器，确保零破坏。

#### 6. 编辑弹窗动态显隐 + 定时计划 Cron 预设
- **改动文件**：`public/dialogs.js`
- **编辑标的弹窗（`openWatchDialog`）联动规则**：
  - 监听 `positionStatus` 变化动态切换区块 `hidden` 属性：
    - `flat`：隐藏持仓股数、持仓成本价、已减半勾选、上次卖出价；
    - `holding`：显示持仓股数、持仓成本价、已减半勾选；隐藏上次卖出价；
    - `sold_watch`：显示上次卖出价；隐藏持仓股数、持仓成本价、已减半勾选；
  - 监听 `preferredStrategy` 变化：仅当选中 `atr_vol_trend` 时展开「风格基准指数」下拉框（其余策略折叠为提示或隐藏）；
  - **提交语义明确**：隐藏的字段不清空历史账本值（保持传原值或由后端按 `positionStatus` 语义处理），避免用户只是临时切换下拉查看一下就把原值误删。
- **定时计划弹窗（`openPlanDialog`）**：
  - 在 Cron 输入框上方加 4 个快捷按钮：`盘前 09:20`（`20 9 * * 1-5`）、`午盘 11:35`（`35 11 * * 1-5`）、`收盘 15:10`（`10 15 * * 1-5`）、`盘后 15:35`（`35 15 * * 1-5`），点击自动填值并立刻触发 `/api/cron/preview` 刷新预览。

#### 7. 看板「AI 盘后复盘」入口与本地复盘阅读卡片（与 Part A 合一）
- **改动文件**：`public/views/dashboard.js`、`public/views/settings.js`、`public/views/shared.js`、`public/styles.css`
- **交互设计**：
  - 看板新增紧凑的「AI 盘后复盘」区块（位于大盘指数与自选总览之间，默认展示最新一次复盘标题、时间、推送状态与简报摘要，可点击展开完整正文，支持下拉切换历史日期）；
  - 操作按钮：
    - `立即复盘`（调用 `POST /api/review/daily/run`，运行中显示 `agy 复盘中…` 禁用防连点，不阻塞看板其余操作）；
    - `重新推送简报`（仅在已生成复盘时显示，调用 `POST /api/review/daily/push`）；
  - **安全 Markdown 渲染**：实现零依赖安全渲染函数 `renderSafeMarkdown(md)`（先 `esc()` 全量转义，再仅转换 `#/##/###` 标题、`- ` 无序列表、`|...|` 简易表格、`**粗体**`、`` `行内代码` ``、`> 引用`，严禁任何原始 HTML、内联 `style=` 或外部图片/脚本）；
  - 在设置页新增一个极简卡片「每日盘后复盘（本地 `agy` CLI）」：启用开关（每日交易日 15:30）、允许联网搜索开关、超时秒数、可选模型/推理档、`测试 agy 环境` 按钮。

---

### P2 · 交互细节与观感打磨

#### 8. 设置页吸顶保存栏 + 未保存变更提醒
- **改动文件**：`public/views/settings.js`、`public/app.js`、`public/styles.css`
- **逻辑**：
  - 将设置页 `.page-heading` 设为 `position: sticky; top: 0`（带背景与底边分隔线），滚动到底部修改推送/LLM/复盘配置时「保存全部设置」始终触手可及；
  - 监听 `#settings-form` 的 `input`/`change` 事件置位 `state.settingsDirty = true`，保存按钮旁出现「有未保存更改」标记；
  - 切换侧边栏导航时若 `state.view === 'settings' && state.settingsDirty`，弹 `confirm('系统设置尚未保存，确认离开并放弃修改？')`，保存成功后清零 `settingsDirty`。

#### 9. 侧边栏状态角标 + 自选页快捷筛选与排序
- **改动文件**：`public/index.html`、`public/app.js`、`public/views/watchlist.js`、`public/styles.css`
- **侧边栏角标（纯复用现有 `/api/state`，零额外请求）**：
  - `自选标的监控`：存在暂停/待复核持仓时显示告警数字角标；
  - `买卖信号与邮件`：当日新产生可操作买卖信号时显示计数角标；
  - `行情通道与沙盒`：存在通道熔断或需人工验证时显示红/黄点。
- **自选页筛选与排序**（纯前端状态 `state.watchFilter` / `state.watchSort`，零后端改动）：
  - 筛选芯片：`全部` / `持仓中` / `待接回` / `仅看异常`；
  - 排序下拉：`默认顺序` / `按涨跌幅` / `按浮盈率` / `按持仓市值`。

#### 10. 报错类 Toast 停留与可读性优化
- **改动文件**：`public/app.js`、`public/styles.css`
- **逻辑**：
  - 普通成功提示仍保留 4 秒自动关闭；
  - 错误类通知（`isError === true`）延长至 10 秒自动关闭（或鼠标悬停时暂停倒计时），并在右侧增加显式 `×` 关闭按钮与合理的 `max-width` 自动换行，避免长风控/CLI 报错来不及读完就消失。

---

## 4. 建议实施顺序与验收标准

待你确认第 1 节的 5 个问题后，建议拆成两批交付，每批都能独立跑通全部回归测试：

1. **Phase 3A（高价值核心）**：
   - 极简本地 `agy` CLI 盘后复盘（`src/dailyReview.js` + `notifier.sendDailyReview` + 3 个新接口 + 15:30 独立调度 + 看板复盘卡片 + 设置页配置）
   - UI P0 四项（账户汇总条 & 仓位占比 + 参考价解耦 + 异常精准一键动作 + 清空仓位防误触）
2. **Phase 3B（工作流与细节打磨）**：
   - UI P1（回测页 3 子标签 + 折叠费用 + 独立轮动表单 + 编辑弹窗动态显隐 + Cron 预设）
   - UI P2（设置页吸顶与脏检查 + 侧边栏角标 + 自选筛选排序 + 错误 Toast 优化）

### 核心验收点
- 原有 `npm test`（245 项）+ `pytest`（90 项）+ 严格 CSP 测试全部通过，原有 API 响应字段零破坏；
- 新增 `dailyReview` 单测：验证日期目录落盘、上一交易日 `prev_review.md` 携带、跨进程 `.lock` 防重入、超时强杀不崩主进程、休市日自动跳过、同日已推送幂等跳过、简报推送与原地补推；
- 新增前端单测：验证 `summarizePortfolio`、`referenceQuoteForDisplay`（含严禁预填未核验价）、`renderSafeMarkdown`（XSS payload 如 `<script>`/`<img onerror>`/`javascript:` 100% 转义且零内联 `style=`）。
