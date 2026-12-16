# FinancialSoft（A股脉搏）本地项目记忆与开发协作规范

> **必读完整记忆与改动台账**：[docs/project-memory.md](docs/project-memory.md)  
> **Rust 迁移交接日志**：[docs/phase5-rust-migration-log.md](docs/phase5-rust-migration-log.md)

## 1. 当前开发主轨约定（Node 优先，双轨已对齐）

1. **当前基线（2026-12-16）**：Node 版（`src/`）与 Rust 版（`crates/` + `apps/server/`）已完成全量功能对齐（含同花顺官方 `Financial-API` 行情/日线/公告/AI 盘后复盘新闻上下文），共享同一套前端 UI（`public/`）、`config.json` 与 `finsoft.sqlite` 账本格式。
2. **代码修改优先级**：
   - 因本机 Windows 存在亚信安全 EDR 拦截未签名 `.exe`，**所有日常功能开发、Bug 修复与数据源调整一律优先在 Node 版（`src/` + `public/`）实现、验证并运行（`npm start`）**。
   - **暂不默认双写 Rust**：除非用户明确要求同步 Rust，或确认 N4120 小主机已就绪进入回迁阶段，否则不对 `crates/` / `apps/server/` 做同步改动，也不强行在本机打包未签名 Rust `.exe`。
3. **每次改动必须写进项目记忆文档**：
   - 凡是修改代码、配置结构、接口契约或策略参数，提交前**必须**在 [docs/project-memory.md](docs/project-memory.md) 的「六、改动追溯台账（Node → Rust 待同步清单）」追加一条记录，写明：日期、本地 commit、改动内容、涉及文件、是否影响共享契约（SQLite / `config.json` / `api-contract.md` / 黄金夹具），以及 Rust 同步状态（`⏳ 待迁至 Rust` 或 `✅ 已对齐`）。
   - 等 N4120 小主机就绪后，直接按该台账中所有 `⏳ 待迁至 Rust` 条目一次性迁移到 Rust。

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
