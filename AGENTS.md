# FinancialSoft（A股脉搏）本地项目记忆与开发协作规范

> **必读完整记忆与改动台账**：[docs/project-memory.md](docs/project-memory.md)  
> **Rust 迁移交接日志**：[docs/phase5-rust-migration-log.md](docs/phase5-rust-migration-log.md)

## 1. 当前开发主轨约定（Node 24 单轨，Rust 版已冻结归档）

1. **当前基线（2026-12-29，阶段 A 收口）**：正式收口为 **Node 24 单轨运行（`src/` + `public/`）**，产品定位聚焦「中长周期持仓管理 + 行业与趋势筛选 + 公告排雷 + 盘后复盘」。
2. **Rust 版已正式冻结归档**：`crates/` 与 `apps/server/` 保留历史代码基线供查阅，**不再维护「Node → Rust 待同步台账」**，也不再要求前端受 Rust `assets.rs` 白名单或双轨契约牵制。
3. **默认运行模式**：常规 `npm start` 默认强制走进程内 `simple` 直连（零 Playwright Chrome 沙盒、零 Python 行情网关、零分钟归档库 `finsoft-intraday.sqlite`、零后台自动体检），仅保留只读当日简单分时与日 K，自动推送收敛为 3 类高价值事件（持仓价位风控 / 持仓近 3 日高危公告 / 每日盘后复盘）。旧功能兼容仅通过 `FINSOFT_COMPAT_LEGACY=1` 或测试显式 `compatLegacy: true` 启用。
4. **每次重要改动仍记录在项目记忆文档**：在 [docs/project-memory.md](docs/project-memory.md) 追加 Node 生效模式、契约变化与回退说明。

## 2. 不可妥协的工程红线

1. **严禁污染真实生产数据目录**：`%LOCALAPPDATA%\FinancialSoft`（含用户真实持仓与历史信号）在自动化测试与开发过程中必须保持只读/不触碰。
   - ⚠️ **Node 测试注意**：调用 `startApp(...)` 时必须显式传 `root: tempDir`（参数名是 `root`，不是 `dataDir`！），否则会回落到 `%LOCALAPPDATA%\FinancialSoft`。
2. **交易与行情安全边界**：
   - 严禁单源定稿（必须保持双源独立交叉核验）；
   - 上海时区硬锁定（`Asia/Shanghai` / `+08:00`）；
   - 同花顺 ETF 历史接口固定前复权，严禁混入 `raw` 序列；快照不含中文名，个股/ETF 报价不以同花顺替代 ST/退市名称核验；
   - 密钥严格端点绑定与脱敏（`SECRET_MASK`、`X-api-key`、`Bearer`、禁止自动跟随重定向、禁止非回环明文 HTTP）。
3. **版本控制约定**：
   - 本机执行 Git 需带 `-c safe.directory='E:/100.个人/FinancialSoft'`；
   - 仅提交到本地 Git，除非用户明确要求，否则绝不执行 `git push`。

## 3. 常用验证命令

```powershell
# Node 日常启动（官方签名 node.exe，本机不被亚信拦截）
npm start

# Node 全量回归 + 黄金夹具 + 规则同步
npm test
node scripts/export-golden-fixtures.js --check
node scripts/sync-gateway-market-rules.js --check

# 同花顺官方 API 只读探测（需先在当前会话设置 Key，绝不落盘）
$env:HITHINK_FINANCE_API_KEY = "你的API_KEY"
node scripts/probe-hithink-api.mjs
```
