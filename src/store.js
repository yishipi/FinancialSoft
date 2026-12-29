import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { nextCronTime } from './cron.js';
import { AppError, isTradableSymbol, mustFind, record } from './input.js';
import { LEGACY_STRATEGY_LABELS, RETIRED_STRATEGY_IDS } from './legacyStrategies.js';
import { chandelierHistoryStart, createStopInputSnapshot, hasChandelierCheckpoint, holdingValuationStatus, parseStopInputSnapshot, positionBasisTimestamp, toShanghaiDateStr } from './positionRisk.js';
import { currentStyleBenchmark, normalizeBenchmarkCode } from './market/styleBenchmark.js';
import { intradaySettings } from './intradayT0.js';
import { DEFAULT_COMMISSION_RATE, DEFAULT_MIN_COMMISSION, DEFAULT_SLIPPAGE_RATE } from './tradingCosts.js';
import { NOTIFICATION_CHANNELS, publicNotificationConfig, SECRET_MASK } from './notificationChannels.js';
import { DEFAULT_REVIEW_TIME, getShanghaiTime, isMarketQuoteCurrent, latestCompletedTradingDate, parseHolidays, reviewScheduleMinutes, tradingDateEvidence, tradingDateState } from './tradingClock.js';
import { historyCalendarKey, historyWindowVersion } from './market/history.js';
import { marketSnapshotDependencies, quoteDependenciesCurrent } from './market/snapshot.js';
import { ACTION_RANK, decisionSettingsKey, isChandelierExitSignal } from './signalActions.js';
import { currentRadarSnapshot } from './sectorRadar.js';

const EVALUABLE_SIGNAL = `action IN ('strong_buy', 'buy', 'sell', 'strong_sell') AND price > 0
  AND COALESCE(json_extract(levels, '$.quoteUnverified'), 0) = 0`;
const HAS_EVALUATION = '(evalRet1d IS NOT NULL OR evalRet3d IS NOT NULL OR evalRet5d IS NOT NULL)';
// 第 1 版同时核对上游权益标记与价格口径断点。
const SIGNAL_EVALUATION_VERSION = 1;
const NEEDS_EVALUATION = `(evaluationVersion <> ${SIGNAL_EVALUATION_VERSION}
  OR evalRet1d IS NULL OR evalRet3d IS NULL OR evalRet5d IS NULL)`;
const SIGNAL_HISTORY_LIMIT = 1500;
const alertStateSchema = `CREATE TABLE IF NOT EXISTS alert_state (
  targetKey TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT '',
  positionKey TEXT NOT NULL DEFAULT '',
  lastAction TEXT NOT NULL,
  lastScore INTEGER NOT NULL,
  lastSeenScore INTEGER NOT NULL DEFAULT 50,
  lastAlertedAt INTEGER NOT NULL DEFAULT 0,
  lastAlertAction TEXT NOT NULL DEFAULT '',
  lastAlertSignalId TEXT NOT NULL DEFAULT '',
  failCount INTEGER NOT NULL DEFAULT 0,
  retryAfter INTEGER NOT NULL DEFAULT 0,
  seenHoldSinceAlert INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (targetKey, channel)
);`;

const schema = `
  CREATE TABLE IF NOT EXISTS sandboxes (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    provider TEXT NOT NULL,
    homeUrl TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    notes TEXT NOT NULL DEFAULT '',
    lastCheckedAt TEXT,
    lastStatus TEXT NOT NULL DEFAULT 'idle'
  );

  CREATE TABLE IF NOT EXISTS watchlist (
    id TEXT PRIMARY KEY,
    code TEXT NOT NULL,
    market TEXT NOT NULL,
    secid TEXT NOT NULL UNIQUE,
    tencentCode TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'stock',
    enabled INTEGER NOT NULL DEFAULT 1,
    targetBuyPrice REAL,
    targetSellPrice REAL,
    stopLossPrice REAL,
    costPrice REAL,
    preferredStrategy TEXT NOT NULL DEFAULT 'auto',
    legacyStrategyMigrated TEXT,
    positionStatus TEXT NOT NULL DEFAULT 'flat',
    hasOpenedPosition INTEGER NOT NULL DEFAULT 0,
    holdingShares REAL,
    lockedShares INTEGER,
    lockedSharesDate TEXT,
    peakPrice REAL,
    entryDayPeak REAL,
    manualPeakPrice REAL,
    peakNeedsReview INTEGER NOT NULL DEFAULT 0,
    positionOpenedAt TEXT,
    positionBasisAt TEXT,
    positionBasisBreakKey TEXT,
    pendingValuationRebaseDate TEXT,
    trimmedOnce INTEGER NOT NULL DEFAULT 0,
    lastSellPrice REAL,
    lastSellAt TEXT,
    lastStopLossAt TEXT,
    benchmarkCode TEXT NOT NULL DEFAULT 'auto',
    stopInitPrice REAL,
    stopEffectivePrice REAL,
    stopStage TEXT,
    stopAnchorBasisAt TEXT,
    stopLastFinalizedDate TEXT,
    stopHistoryRevision TEXT,
    stopInputSnapshot TEXT,
    decisionRevision INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '',
    createdAt TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_snapshots (
    id TEXT PRIMARY KEY,
    capturedAt TEXT NOT NULL,
    sessionPhase TEXT NOT NULL,
    score INTEGER NOT NULL,
    action TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_market_snapshots_time ON market_snapshots(capturedAt DESC);

  CREATE TABLE IF NOT EXISTS market_scan_pauses (
    targetKey TEXT PRIMARY KEY,
    watchId TEXT REFERENCES watchlist(id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    verificationRequired INTEGER NOT NULL,
    startedAt REAL NOT NULL
  );

  CREATE TABLE IF NOT EXISTS radar_snapshots (
    id TEXT PRIMARY KEY,
    capturedAt TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_radar_snapshots_time ON radar_snapshots(capturedAt DESC);

  CREATE TABLE IF NOT EXISTS market_daily_history (
    symbol TEXT PRIMARY KEY,
    valid INTEGER NOT NULL,
    snapshot TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_daily_price_conflicts (
    symbol TEXT NOT NULL,
    sourceDomain TEXT NOT NULL,
    date TEXT NOT NULL,
    mode TEXT NOT NULL,
    PRIMARY KEY (symbol, sourceDomain, date, mode)
  );

  CREATE TABLE IF NOT EXISTS market_rotation_history (
    symbol TEXT NOT NULL,
    sourceDomain TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    PRIMARY KEY (symbol, sourceDomain)
  );

  CREATE TABLE IF NOT EXISTS market_daily_references (
    symbol TEXT NOT NULL,
    date TEXT NOT NULL,
    referencePrevClose REAL NOT NULL,
    limitUp REAL,
    limitDown REAL,
    closePrice REAL,
    confirmed INTEGER NOT NULL DEFAULT 0,
    sourceDomain TEXT NOT NULL DEFAULT 'sandbox',
    PRIMARY KEY (symbol, date, sourceDomain)
  );

  CREATE TABLE IF NOT EXISTS latest_target_snapshots (
    targetKey TEXT PRIMARY KEY,
    signalId TEXT NOT NULL,
    targetName TEXT NOT NULL,
    targetKind TEXT NOT NULL,
    capturedAt TEXT NOT NULL,
    price REAL,
    pctChange REAL,
    score INTEGER NOT NULL,
    action TEXT NOT NULL,
    actionLabel TEXT NOT NULL,
    confidence INTEGER NOT NULL,
    dimensions TEXT NOT NULL,
    reasons TEXT NOT NULL,
    risks TEXT NOT NULL,
    levels TEXT NOT NULL,
    llmReview TEXT,
    emailed INTEGER NOT NULL DEFAULT 0,
    emailStatus TEXT NOT NULL DEFAULT '',
    shortTerm TEXT
  );

  CREATE TABLE IF NOT EXISTS signals (
    id TEXT PRIMARY KEY,
    targetKey TEXT NOT NULL,
    targetName TEXT NOT NULL,
    targetKind TEXT NOT NULL,
    capturedAt TEXT NOT NULL,
    price REAL,
    pctChange REAL,
    score INTEGER NOT NULL,
    action TEXT NOT NULL,
    actionLabel TEXT NOT NULL,
    confidence INTEGER NOT NULL,
    dimensions TEXT NOT NULL,
    reasons TEXT NOT NULL,
    risks TEXT NOT NULL,
    levels TEXT NOT NULL,
    llmReview TEXT,
    emailed INTEGER NOT NULL DEFAULT 0,
    emailStatus TEXT NOT NULL DEFAULT '',
    shortTerm TEXT,
    evalRet1d REAL,
    evalRet3d REAL,
    evalRet5d REAL,
    evaluationEvidence TEXT,
    evaluationVersion INTEGER NOT NULL DEFAULT 0,
    evaluatedAt TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_signals_target_time ON signals(targetKey, capturedAt DESC);
  CREATE INDEX IF NOT EXISTS idx_signals_time ON signals(capturedAt DESC);

  CREATE TABLE IF NOT EXISTS signal_deliveries (
    signalId TEXT NOT NULL REFERENCES signals(id) ON DELETE CASCADE,
    channel TEXT NOT NULL,
    deliveredAt INTEGER NOT NULL,
    PRIMARY KEY (signalId, channel)
  );

  ${alertStateSchema}

  CREATE TABLE IF NOT EXISTS email_logs (
    id TEXT PRIMARY KEY,
    sentAt TEXT NOT NULL,
    kind TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'smtp',
    targetKey TEXT,
    recipient TEXT NOT NULL,
    subject TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS idx_email_logs_time ON email_logs(sentAt DESC);

  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY,
    label TEXT NOT NULL,
    jobType TEXT NOT NULL,
    cronExpression TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    nextAt INTEGER,
    lastRunAt TEXT,
    lastStatus TEXT NOT NULL DEFAULT '',
    lastMessage TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`;

export const DATA_ENGINES = Object.freeze(['legacy', 'simple']);

export const DEFAULT_SETTINGS = {
  intradayMinuteRetentionDays: 365,
  intradayRetentionConfirmed: false,
  ...intradaySettings({}),
  dataEngine: 'legacy',
  marketMode: 'sandbox', // 'sandbox' | 'hybrid' | 'gateway'
  strategyMode: 'balanced', // 'balanced' | 'short_term' | 'asymmetric_reentry' | 'swing'
  scanIntervalSeconds: 30,
  scanOutsideTradingHours: false,
  autoSleepSandbox: true,
  hideAutomation: true,
  buyThreshold: 70,
  strongBuyThreshold: 82,
  sellThreshold: 32,
  strongSellThreshold: 20,
  alertCooldownMinutes: 30,
  alertOnMarketSignal: true,
  alertOnWatchlistSignal: true,
  alertOnIntradayT0: false,
  alertMinLevel: 'actionable', // 'strong' | 'actionable' | 'all'
  holidays: '',
  tradingCosts: {
    commissionRate: DEFAULT_COMMISSION_RATE,
    minCommission: DEFAULT_MIN_COMMISSION,
    slippageRate: DEFAULT_SLIPPAGE_RATE
  },
  smtp: {
    enabled: false,
    host: 'smtp.qq.com',
    port: 465,
    secure: true,
    user: '',
    pass: '',
    from: '',
    to: ''
  },
  push: {
    bark: {
      enabled: false,
      serverUrl: 'https://api.day.app',
      deviceKey: '',
      sound: 'bell',
      level: 'timeSensitive' // 'active' | 'timeSensitive' | 'passive'
    },
    wxpusher: {
      enabled: false,
      appToken: '',
      uids: ''
    },
    pushplus: {
      enabled: false,
      token: ''
    },
    serverchan: {
      enabled: false,
      sendKey: ''
    }
  },
  llm: {
    enabled: false,
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: 'deepseek-chat',
    triggerOnAlert: false,
    timeoutSeconds: 25
  },
  dailyReview: {
    enabled: false,
    scheduleTime: DEFAULT_REVIEW_TIME,
    model: '',
    includeExactAmounts: false,
    timeoutSeconds: 120,
    autoPush: true
  },
  hithink: {
    enabled: false,
    baseUrl: 'https://fuyao.aicubes.cn',
    apiKey: '',
    timeoutSeconds: 10
  }
};

const DEFAULT_SANDBOXES = [
  {
    id: 'eastmoney',
    label: '东方财富主沙盒',
    provider: 'eastmoney',
    homeUrl: 'https://quote.eastmoney.com/center/',
    enabled: 1,
    notes: '默认主数据源：大盘指数、个股实时行情、K线、分时均线、主力资金流与公告，免登录即可采集，也支持手动打开登录。'
  },
  {
    id: 'ths',
    label: '同花顺扩展沙盒',
    provider: 'ths',
    homeUrl: 'https://q.10jqka.com.cn/',
    enabled: 0,
    notes: '扩展数据源：可手动打开 Chrome 登录同花顺账号，会话保存在独立 Profile 中供后续扩展采集。'
  },
  {
    id: 'xueqiu',
    label: '雪球扩展沙盒',
    provider: 'xueqiu',
    homeUrl: 'https://xueqiu.com/',
    enabled: 0,
    notes: '扩展数据源：可手动打开 Chrome 登录雪球，用于社区讨论与情绪扩展。'
  }
];

const DEFAULT_WATCHLIST = [
  { code: '510300', market: 'SH', secid: '1.510300', tencentCode: 'sh510300', name: '沪深300ETF', kind: 'etf', preferredStrategy: 'auto', note: '大盘核心宽基代表' },
  { code: '600519', market: 'SH', secid: '1.600519', tencentCode: 'sh600519', name: '贵州茅台', kind: 'stock', preferredStrategy: 'auto', note: '核心权重风向标' },
  { code: '300750', market: 'SZ', secid: '0.300750', tencentCode: 'sz300750', name: '宁德时代', kind: 'stock', preferredStrategy: 'auto', note: '创业板权重风向标' }
];

const DEFAULT_PLANS = [
  { id: 'plan-midday', label: '午盘简报推送', jobType: 'summary_email', cronExpression: '35 11 * * 1-5', enabled: 0 },
  { id: 'plan-close', label: '收盘复盘推送', jobType: 'summary_email', cronExpression: '10 15 * * 1-5', enabled: 1 }
];

/** SQLite WAL 持久化存储 + 明文 config.json 配置文件。 */
export class FinancialStore {
  // 价格版本不覆盖所有成交量证据变化。仅用于进程内派生统计的缓存失效。
  #historyPublications = new Map();
  #priceChecks = new Set();
  constructor(file, { configFile } = {}) {
    this.dbFile = file;
    this.configFile = configFile || (file === ':memory:' ? null : join(dirname(file), 'config.json'));
    this.memoryConfig = null;
    this.db = new DatabaseSync(file);
    try {
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=4000;');
      this.db.exec(schema);
      this.migrateSchema();
      this.seedDefaults();
      this.ensureConfigFile();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  migrateSchema() {
    const addCol = (table, col, def, backfill) => {
      const cols = new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
      if (cols.has(col)) return;
      const alter = `ALTER TABLE ${table} ADD COLUMN ${col} ${def}`;
      if (!backfill) {
        this.db.exec(alter);
        return;
      }
      this.db.exec('BEGIN');
      try {
        this.db.exec(alter);
        this.db.exec(backfill);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    };
    addCol('alert_state', 'lastSeenScore', 'INTEGER NOT NULL DEFAULT 50');
    addCol('alert_state', 'failCount', 'INTEGER NOT NULL DEFAULT 0');
    addCol('alert_state', 'retryAfter', 'INTEGER NOT NULL DEFAULT 0');
    addCol('alert_state', 'seenHoldSinceAlert', 'INTEGER NOT NULL DEFAULT 0');
    this.#migrateAlertChannels();
    addCol('alert_state', 'positionKey', "TEXT NOT NULL DEFAULT ''");
    addCol('alert_state', 'lastAlertSignalId', "TEXT NOT NULL DEFAULT ''");
    addCol('signals', 'shortTerm', 'TEXT');
    addCol('signals', 'evalRet1d', 'REAL');
    addCol('signals', 'evalRet3d', 'REAL');
    addCol('signals', 'evalRet5d', 'REAL');
    addCol('signals', 'evaluationEvidence', 'TEXT');
    addCol('signals', 'evaluationVersion', 'INTEGER NOT NULL DEFAULT 0');
    addCol('signals', 'evaluatedAt', 'TEXT');
    addCol('latest_target_snapshots', 'shortTerm', 'TEXT');
    addCol('watchlist', 'preferredStrategy', "TEXT NOT NULL DEFAULT 'auto'");
    addCol('watchlist', 'positionStatus', "TEXT NOT NULL DEFAULT 'flat'");
    addCol('watchlist', 'holdingShares', 'REAL');
    addCol('watchlist', 'lockedShares', 'INTEGER');
    addCol('watchlist', 'lockedSharesDate', 'TEXT');
    addCol('watchlist', 'peakPrice', 'REAL');
    addCol('watchlist', 'entryDayPeak', 'REAL');
    // 旧账本未区分手填或自动峰值。迁移时保留没有建仓日证据的已登记峰值。
    addCol('watchlist', 'manualPeakPrice', 'REAL', `UPDATE watchlist SET manualPeakPrice=peakPrice
      WHERE positionStatus='holding' AND entryDayPeak IS NULL AND peakPrice>COALESCE(costPrice, 0)`);
    addCol('watchlist', 'peakNeedsReview', 'INTEGER NOT NULL DEFAULT 0');
    addCol('watchlist', 'positionOpenedAt', 'TEXT');
    addCol('watchlist', 'positionBasisAt', 'TEXT');
    addCol('watchlist', 'positionBasisBreakKey', 'TEXT');
    addCol('watchlist', 'pendingValuationRebaseDate', 'TEXT');
    addCol('watchlist', 'trimmedOnce', 'INTEGER NOT NULL DEFAULT 0');
    addCol('watchlist', 'lastSellPrice', 'REAL');
    addCol('watchlist', 'lastSellAt', 'TEXT');
    addCol('watchlist', 'lastStopLossAt', 'TEXT');
    addCol('watchlist', 'hasOpenedPosition', 'INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`UPDATE watchlist SET hasOpenedPosition=1 WHERE hasOpenedPosition=0
      AND (positionStatus IN ('holding', 'sold_watch') OR positionOpenedAt IS NOT NULL OR lastSellAt IS NOT NULL)`);
    addCol('watchlist', 'decisionRevision', 'INTEGER NOT NULL DEFAULT 0');
    addCol('watchlist', 'legacyStrategyMigrated', 'TEXT');
    this.#migrateRetiredWatchStrategies();
    addCol('watchlist', 'benchmarkCode', "TEXT NOT NULL DEFAULT 'auto'");
    addCol('watchlist', 'stopInitPrice', 'REAL');
    addCol('watchlist', 'stopEffectivePrice', 'REAL');
    addCol('watchlist', 'stopStage', 'TEXT');
    addCol('watchlist', 'stopAnchorBasisAt', 'TEXT');
    addCol('watchlist', 'stopLastFinalizedDate', 'TEXT');
    addCol('watchlist', 'stopHistoryRevision', 'TEXT');
    addCol('watchlist', 'stopInputSnapshot', 'TEXT');
    addCol('email_logs', 'channel', "TEXT NOT NULL DEFAULT 'smtp'");
    addCol('market_daily_references', 'confirmed', 'INTEGER NOT NULL DEFAULT 0');
    addCol('market_daily_history', 'sourceDomain', "TEXT NOT NULL DEFAULT 'sandbox'");
    this.#migrateMarketReferenceKey();
  }

  /** 启动时原子切换停用策略及旧冷却。决策版本递增后，旧信号仅供查阅。 */
  #migrateRetiredWatchStrategies() {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const placeholders = RETIRED_STRATEGY_IDS.map(() => '?').join(', ');
      const targets = this.db.prepare(`UPDATE watchlist SET
        legacyStrategyMigrated=CASE WHEN positionStatus='holding' THEN preferredStrategy END,
        preferredStrategy='auto', decisionRevision=decisionRevision+1
        WHERE preferredStrategy IN (${placeholders}) RETURNING secid`).all(...RETIRED_STRATEGY_IDS);
      const clearAlert = this.db.prepare('DELETE FROM alert_state WHERE targetKey=?');
      for (const { secid } of targets) clearAlert.run(secid);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 迁移历史锚点时保留原来源，切换模式后两域可以各自确认同一天。 */
  #migrateMarketReferenceKey() {
    const sourceColumn = this.db.prepare('PRAGMA table_info(market_daily_references)').all().find(column => column.name === 'sourceDomain');
    if (sourceColumn?.pk === 3) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec(`ALTER TABLE market_daily_references RENAME TO market_daily_references_previous;
        CREATE TABLE market_daily_references (
          symbol TEXT NOT NULL, date TEXT NOT NULL, referencePrevClose REAL NOT NULL,
          limitUp REAL, limitDown REAL, closePrice REAL, confirmed INTEGER NOT NULL DEFAULT 0,
          sourceDomain TEXT NOT NULL DEFAULT 'sandbox', PRIMARY KEY (symbol, date, sourceDomain)
        );
        INSERT INTO market_daily_references (symbol, date, referencePrevClose, limitUp, limitDown, closePrice, confirmed, sourceDomain)
          SELECT symbol, date, referencePrevClose, limitUp, limitDown, closePrice, confirmed,
            ${sourceColumn ? 'sourceDomain' : "'sandbox'"} FROM market_daily_references_previous;
        DROP TABLE market_daily_references_previous;`);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  seedDefaults() {
    const sbCount = this.db.prepare('SELECT COUNT(*) AS n FROM sandboxes').get().n;
    if (sbCount === 0) {
      const insert = this.db.prepare(
        'INSERT INTO sandboxes (id, label, provider, homeUrl, enabled, notes) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const s of DEFAULT_SANDBOXES) {
        insert.run(s.id, s.label, s.provider, s.homeUrl, s.enabled, s.notes);
      }
    }

    const initialized = this.db.prepare("SELECT value FROM settings WHERE key='initialized'").get();
    if (!initialized) {
      const insertWatch = this.db.prepare(`
        INSERT OR IGNORE INTO watchlist (id, code, market, secid, tencentCode, name, kind, enabled, preferredStrategy, note, createdAt)
        VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `);
      const now = new Date().toISOString();
      for (const w of DEFAULT_WATCHLIST) {
        insertWatch.run(randomUUID(), w.code, w.market, w.secid, w.tencentCode, w.name, w.kind, w.preferredStrategy || 'auto', w.note, now);
      }
      const insertPlan = this.db.prepare(`
        INSERT OR IGNORE INTO plans (id, label, jobType, cronExpression, enabled, nextAt)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const p of DEFAULT_PLANS) {
        const nextAt = p.enabled ? nextCronTime(p.cronExpression, Date.now()) : null;
        insertPlan.run(p.id, p.label, p.jobType, p.cronExpression, p.enabled, nextAt);
      }
      this.db.prepare("INSERT INTO settings (key, value) VALUES ('initialized', '1')").run();
    }
  }

  ensureConfigFile() {
    const legacyRow = this.db.prepare("SELECT value FROM settings WHERE key='config'").get();
    if (!this.configFile) {
      this.memoryConfig = mergeSettings(legacyRow ? safeJsonParse(legacyRow.value) : {});
      return;
    }
    if (!existsSync(this.configFile)) {
      const initial = mergeSettings(legacyRow ? safeJsonParse(legacyRow.value) : {});
      this.writeConfigFile(initial);
    }
    if (legacyRow) {
      this.db.prepare("DELETE FROM settings WHERE key='config'").run();
    }
  }

  writeConfigFile(cfg) {
    if (!this.configFile) {
      this.memoryConfig = mergeSettings(cfg);
      return;
    }
    mkdirSync(dirname(this.configFile), { recursive: true });
    const tmp = `${this.configFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`, 'utf8');
    renameSync(tmp, this.configFile);
  }

  /** 读取配置，覆盖写入前必须能解析现有文件。 */
  settings({ strict = true } = {}) {
    if (!this.configFile) return mergeSettings(this.memoryConfig || {});
    try {
      const raw = readFileSync(this.configFile, 'utf8');
      const config = mergeSettings(record(JSON.parse(raw), '配置文件'));
      if (!decisionSettingsKey(config)) throw new Error('决策配置无效');
      return config;
    } catch {
      if (strict) {
        throw new AppError('无法核验 config.json，交易判断已暂停，请修复配置后重试', { status: 409, code: 'invalid_config_file' });
      }
      return mergeSettings({});
    }
  }

  saveSettings(patch) {
    const current = this.settings({ strict: true });
    const nextTradingCosts = { ...current.tradingCosts, ...(patch.tradingCosts || {}) };
    const next = mergeSettings({
      ...current,
      ...patch,
      ...(patch.intradayT0AlertBudget && typeof patch.intradayT0AlertBudget === 'object' && !Array.isArray(patch.intradayT0AlertBudget)
        ? { intradayT0AlertBudget: { ...current.intradayT0AlertBudget, ...patch.intradayT0AlertBudget } }
        : {}),
      tradingCosts: nextTradingCosts,
      smtp: { ...current.smtp, ...(patch.smtp || {}) },
      push: {
        bark: { ...current.push.bark, ...(patch.push?.bark || {}) },
        wxpusher: { ...current.push.wxpusher, ...(patch.push?.wxpusher || {}) },
        pushplus: { ...current.push.pushplus, ...(patch.push?.pushplus || {}) },
        serverchan: { ...current.push.serverchan, ...(patch.push?.serverchan || {}) }
      },
      llm: { ...current.llm, ...(patch.llm || {}) },
      dailyReview: { ...current.dailyReview, ...(patch.dailyReview || {}) },
      hithink: { ...current.hithink, ...(patch.hithink || {}) }
    });
    if (!decisionSettingsKey(next)) throw new AppError('决策配置无效', { status: 400, code: 'invalid_request' });
    const feeChanged = Math.abs((current.tradingCosts?.commissionRate ?? DEFAULT_COMMISSION_RATE) - next.tradingCosts.commissionRate) > 1e-12 ||
      Math.abs((current.tradingCosts?.minCommission ?? DEFAULT_MIN_COMMISSION) - next.tradingCosts.minCommission) > 1e-12;
    if (feeChanged) {
      this.db.exec('BEGIN IMMEDIATE');
      let configWritten = false;
      try {
        this.#markHoldingStopInputsMutated(next.tradingCosts, new Date().toISOString());
        this.writeConfigFile(next);
        configWritten = true;
        this.db.exec('COMMIT');
      } catch (error) {
        try {
          if (this.db.isTransaction) this.db.exec('ROLLBACK');
        } finally {
          if (configWritten) this.writeConfigFile(current);
        }
        throw error;
      }
    } else {
      this.writeConfigFile(next);
    }
    if (patch.smtp || patch.push) {
      this.resetAlertFailures();
    }
    this.onStudyChange?.();
    return this.settings();
  }

  /** 全局默认费率或最低佣金变更时，立即为所有持仓（含未初始化持仓）记录变更生效时间。 */
  #markHoldingStopInputsMutated(tradingCosts, mutatedAt) {
    const holdings = this.db.prepare("SELECT * FROM watchlist WHERE positionStatus='holding'").all();
    const update = this.db.prepare('UPDATE watchlist SET stopInputSnapshot=? WHERE id=?');
    for (const row of holdings) {
      const snap = { ...parseStopInputSnapshot(row.stopInputSnapshot), ...createStopInputSnapshot(row, tradingCosts, mutatedAt) };
      update.run(JSON.stringify(snap), row.id);
    }
  }

  publicSettings() {
    const cfg = this.settings();
    return {
      ...cfg,
      configFile: this.configFile || '',
      smtp: publicNotificationConfig('smtp', cfg.smtp),
      push: Object.fromEntries(NOTIFICATION_CHANNELS.filter(channel => channel !== 'smtp')
        .map(channel => [channel, publicNotificationConfig(channel, cfg.push[channel])])),
      llm: { ...cfg.llm, apiKey: cfg.llm.apiKey ? SECRET_MASK : '', hasApiKey: Boolean(cfg.llm.apiKey) },
      hithink: { ...cfg.hithink, apiKey: cfg.hithink.apiKey ? SECRET_MASK : '', hasKey: Boolean(cfg.hithink.apiKey) }
    };
  }

  listSandboxes() {
    return this.db.prepare("SELECT * FROM sandboxes ORDER BY CASE id WHEN 'eastmoney' THEN 0 ELSE 1 END, id").all();
  }

  sandbox(id) {
    return mustFind(this.db.prepare('SELECT * FROM sandboxes WHERE id=?').get(id), '浏览器沙盒');
  }

  updateSandboxStatus(id, status) {
    this.db.prepare('UPDATE sandboxes SET lastCheckedAt=?, lastStatus=? WHERE id=?')
      .run(new Date().toISOString(), status, id);
  }

  setSandboxEnabled(id, enabled) {
    this.sandbox(id);
    this.db.prepare('UPDATE sandboxes SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
    return this.sandbox(id);
  }

  listWatchlist() {
    return this.db.prepare('SELECT * FROM watchlist ORDER BY enabled DESC, createdAt ASC').all();
  }

  watchItem(id) {
    return mustFind(this.db.prepare('SELECT * FROM watchlist WHERE id=?').get(id), '自选标的');
  }

  findWatchBySecid(secid) {
    return this.db.prepare('SELECT * FROM watchlist WHERE secid=?').get(secid) || null;
  }

  /** 保存自选标的，并通过同一套规则更新持仓账本。 */
  saveWatchItem({
    id, code, market, secid, tencentCode, name, kind, enabled = true,
    targetBuyPrice = null, targetSellPrice = null, stopLossPrice = null,
    preferredStrategy = 'auto', benchmarkCode, note = '', expectedRevision, ...positionPatch
  }) {
    if (Object.hasOwn(LEGACY_STRATEGY_LABELS, preferredStrategy)) throw new AppError('此专属策略已下线');
    const existingBySecid = this.db.prepare('SELECT id FROM watchlist WHERE secid=?').get(secid);
    if (existingBySecid && existingBySecid.id !== id) {
      throw new AppError(`标的 ${code} 已在自选列表中`);
    }
    const prev = id ? this.db.prepare('SELECT * FROM watchlist WHERE id=?').get(id) : null;
    if (id && (!prev || prev.tencentCode !== tencentCode)) {
      throw new AppError('编辑自选时不能更换标的代码，请新增标的');
    }
    checkWatchRevision(prev, expectedRevision);
    const itemId = id || randomUUID();
    const now = new Date().toISOString();
    const nextBenchmark = benchmarkCode !== undefined ? normalizeBenchmarkCode(benchmarkCode) : (prev?.benchmarkCode ?? 'auto');
    const { positionStatus, hasOpenedPosition, costPrice, holdingShares, lockedShares, lockedSharesDate,
      peakPrice, manualPeakPrice, positionOpenedAt, trimmedOnce, lastSellPrice, lastSellAt } =
      resolveWatchPosition(prev, positionPatch, now);
    const samePosition = Boolean(prev && positionStatus === 'holding' && prev.positionStatus === 'holding' &&
      (!prev.positionOpenedAt || prev.positionOpenedAt === positionOpenedAt));
    const inputMutated = samePosition && (
      costPrice !== prev.costPrice || holdingShares !== prev.holdingShares || Boolean(trimmedOnce) !== Boolean(prev.trimmedOnce)
    );
    const tradingCosts = this.settings({ strict: false }).tradingCosts;
    const prevSnap = parseStopInputSnapshot(prev?.stopInputSnapshot);
    const nextStopInputSnapshot = !samePosition
      ? null
      : inputMutated
        ? JSON.stringify({ ...prevSnap, ...createStopInputSnapshot({ costPrice, holdingShares, trimmedOnce }, tradingCosts, now) })
        : (prev?.stopInputSnapshot ?? (prevSnap ? JSON.stringify(prevSnap) : null));
    const saved = this.db.prepare(`
      INSERT INTO watchlist (
        id, code, market, secid, tencentCode, name, kind, enabled,
        targetBuyPrice, targetSellPrice, stopLossPrice, costPrice,
        preferredStrategy, benchmarkCode, positionStatus, hasOpenedPosition, holdingShares, lockedShares, lockedSharesDate,
        peakPrice, manualPeakPrice, positionOpenedAt, trimmedOnce, lastSellPrice, lastSellAt,
        stopInitPrice, stopEffectivePrice, stopStage, stopAnchorBasisAt, stopLastFinalizedDate, stopHistoryRevision, stopInputSnapshot,
        note, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=excluded.name, kind=excluded.kind, enabled=excluded.enabled,
        targetBuyPrice=excluded.targetBuyPrice, targetSellPrice=excluded.targetSellPrice,
        stopLossPrice=excluded.stopLossPrice, costPrice=excluded.costPrice,
        preferredStrategy=excluded.preferredStrategy, benchmarkCode=excluded.benchmarkCode,
        legacyStrategyMigrated=CASE WHEN excluded.positionStatus='holding' AND
          (excluded.preferredStrategy='auto' OR excluded.preferredStrategy=watchlist.preferredStrategy)
          THEN watchlist.legacyStrategyMigrated END,
        positionStatus=excluded.positionStatus, hasOpenedPosition=excluded.hasOpenedPosition,
        holdingShares=excluded.holdingShares, lockedShares=excluded.lockedShares, lockedSharesDate=excluded.lockedSharesDate,
        peakPrice=excluded.peakPrice, manualPeakPrice=excluded.manualPeakPrice,
        positionOpenedAt=excluded.positionOpenedAt, trimmedOnce=excluded.trimmedOnce,
        positionBasisAt=CASE WHEN watchlist.positionOpenedAt IS excluded.positionOpenedAt THEN watchlist.positionBasisAt END,
        positionBasisBreakKey=CASE WHEN watchlist.positionOpenedAt IS excluded.positionOpenedAt THEN watchlist.positionBasisBreakKey END,
        pendingValuationRebaseDate=CASE WHEN excluded.positionStatus='holding' THEN watchlist.pendingValuationRebaseDate END,
        entryDayPeak=CASE WHEN watchlist.positionOpenedAt IS excluded.positionOpenedAt THEN watchlist.entryDayPeak END,
        peakNeedsReview=CASE WHEN watchlist.positionOpenedAt IS excluded.positionOpenedAt THEN watchlist.peakNeedsReview ELSE 0 END,
        stopInitPrice=CASE WHEN ? THEN watchlist.stopInitPrice ELSE NULL END,
        stopEffectivePrice=CASE WHEN ? THEN watchlist.stopEffectivePrice ELSE NULL END,
        stopStage=CASE WHEN ? THEN watchlist.stopStage ELSE NULL END,
        stopAnchorBasisAt=CASE WHEN ? THEN watchlist.stopAnchorBasisAt ELSE NULL END,
        stopLastFinalizedDate=CASE WHEN ? THEN watchlist.stopLastFinalizedDate ELSE NULL END,
        stopHistoryRevision=CASE WHEN ? THEN watchlist.stopHistoryRevision ELSE NULL END,
        stopInputSnapshot=excluded.stopInputSnapshot,
        lastSellPrice=excluded.lastSellPrice, lastSellAt=excluded.lastSellAt,
        decisionRevision=watchlist.decisionRevision+1, note=excluded.note
      WHERE watchlist.decisionRevision=?
    `).run(
      itemId, code, market, secid, tencentCode, name, kind, enabled ? 1 : 0,
      targetBuyPrice, targetSellPrice, stopLossPrice, costPrice,
      preferredStrategy, nextBenchmark, positionStatus, hasOpenedPosition, holdingShares, lockedShares, lockedSharesDate,
      peakPrice, manualPeakPrice, positionOpenedAt, trimmedOnce, lastSellPrice, lastSellAt,
      null, null, null, null, null, null, nextStopInputSnapshot,
      note, now,
      Number(samePosition), Number(samePosition), Number(samePosition),
      Number(samePosition), Number(samePosition), Number(samePosition),
      prev?.decisionRevision ?? 0
    );
    if (!saved.changes) throw watchRevisionChanged();
    this.onStudyChange?.();
    return this.watchItem(itemId);
  }

  /** 从未建仓的股票登记首笔买入，仓位与锁定股数沿用持仓账本规则。 */
  openInitialStockPosition(id, { expectedRevision, costPrice, holdingShares }) {
    const item = this.watchItem(id);
    checkWatchRevision(item, expectedRevision);
    if (item.kind !== 'stock' || item.positionStatus !== 'flat' || item.hasOpenedPosition) {
      throw new AppError('只有从未建仓的空仓股票可以首次建仓', { status: 409, code: 'initial_position_unavailable' });
    }
    return this.updateWatchPosition(id, { expectedRevision: item.decisionRevision, positionStatus: 'holding', costPrice, holdingShares });
  }

  /** 更新持仓/卖出账本状态，并保留既有建仓记录。 */
  updateWatchPosition(id, patch, nowMs = Date.now()) {
    const item = this.watchItem(id);
    checkWatchRevision(item, patch.expectedRevision);
    const now = new Date(nowMs).toISOString();
    const reset = patch.confirmCurrentBasis === true;
    let acknowledgedBreakKey = null;
    if (reset && patch.positionStatus === 'holding') {
      const { valuationRebaseDate, valuationBreakKey, valuationBasisPending } =
        holdingValuationStatus(item, this.readMarketHistory(item.tencentCode), toShanghaiDateStr(now));
      if ((patch.valuationRebaseDate ?? null) !== valuationRebaseDate ||
          (patch.valuationBreakKey ?? null) !== valuationBreakKey) throw watchRevisionChanged();
      if (valuationBasisPending && (!(patch.costPrice > 0) || !(patch.holdingShares > 0))) {
        throw new AppError('请填写实际持仓股数与成本，再确认当前基准');
      }
      acknowledgedBreakKey = valuationBreakKey ?? item.positionBasisBreakKey;
    }
    const details = !reset ? patch : patch.positionStatus === 'sold_watch'
      ? { ...patch, lastSellAt: now }
      : { ...patch, peakPrice: null };
    const { positionStatus, hasOpenedPosition, costPrice, holdingShares, lockedShares, lockedSharesDate,
      peakPrice, manualPeakPrice, positionOpenedAt, trimmedOnce, lastSellPrice, lastSellAt } =
      resolveWatchPosition(item, details, now, { recordSale: patch.lastSellPrice != null });
    if (patch.stopLossSale === true && (reset || item.positionStatus !== 'holding' || positionStatus !== 'sold_watch' ||
        item.preferredStrategy !== 'atr_vol_trend' || !(lastSellPrice > 0))) {
      throw new AppError('只有第 9 套持仓的实际止损清仓可登记冷却');
    }
    const lastStopLossAt = patch.stopLossSale === true ? lastSellAt : item.lastStopLossAt;
    const samePosition = !reset && positionStatus === 'holding' && positionOpenedAt === item.positionOpenedAt;
    const basisAt = reset && positionStatus === 'holding' ? now : samePosition ? item.positionBasisAt : null;
    const basisBreakKey = reset && positionStatus === 'holding' ? acknowledgedBreakKey : samePosition ? item.positionBasisBreakKey : null;
    const inputMutated = samePosition && (
      costPrice !== item.costPrice || holdingShares !== item.holdingShares || Boolean(trimmedOnce) !== Boolean(item.trimmedOnce)
    );
    const tradingCosts = this.settings({ strict: false }).tradingCosts;
    const nextStopInputSnapshot = !samePosition
      ? null
      : inputMutated
        ? JSON.stringify({ ...parseStopInputSnapshot(item.stopInputSnapshot),
          ...createStopInputSnapshot({ costPrice, holdingShares, trimmedOnce }, tradingCosts, now) })
        : (item.stopInputSnapshot ?? null);
    const updated = this.db.prepare(`
      UPDATE watchlist SET positionStatus=?, hasOpenedPosition=?, costPrice=?, holdingShares=?, lockedShares=?, lockedSharesDate=?,
        peakPrice=?, manualPeakPrice=?, positionOpenedAt=?, positionBasisAt=?, positionBasisBreakKey=?, pendingValuationRebaseDate=?, trimmedOnce=?, lastSellPrice=?, lastSellAt=?, lastStopLossAt=?,
        entryDayPeak=?, peakNeedsReview=?, targetBuyPrice=?, targetSellPrice=?, stopLossPrice=?,
        stopInitPrice=?, stopEffectivePrice=?, stopStage=?, stopAnchorBasisAt=?, stopLastFinalizedDate=?, stopHistoryRevision=?, stopInputSnapshot=?,
        legacyStrategyMigrated=CASE WHEN ?='holding' THEN legacyStrategyMigrated END,
        decisionRevision=decisionRevision+1
      WHERE id=? AND decisionRevision=?
    `).run(positionStatus, hasOpenedPosition, costPrice, holdingShares, lockedShares, lockedSharesDate,
      peakPrice, manualPeakPrice, positionOpenedAt, basisAt, basisBreakKey, !reset && positionStatus === 'holding' ? item.pendingValuationRebaseDate : null,
      trimmedOnce, lastSellPrice, lastSellAt, lastStopLossAt,
      samePosition ? item.entryDayPeak : null, samePosition ? item.peakNeedsReview : 0,
      reset ? null : item.targetBuyPrice, reset ? null : item.targetSellPrice, reset ? null : item.stopLossPrice,
      samePosition ? item.stopInitPrice : null, samePosition ? item.stopEffectivePrice : null,
      samePosition ? item.stopStage : null, samePosition ? item.stopAnchorBasisAt : null,
      samePosition ? item.stopLastFinalizedDate : null, samePosition ? item.stopHistoryRevision : null,
      nextStopInputSnapshot, positionStatus, id, item.decisionRevision);
    if (!updated.changes) throw watchRevisionChanged();
    return this.watchItem(id);
  }

  /** 持久化第 9 套策略的吊灯止损状态（不递增 decisionRevision）。 */
  updateWatchChandelierState(id, state) {
    if (!state) return;
    this.db.prepare(`
      UPDATE watchlist SET stopInitPrice=?, stopEffectivePrice=?, stopStage=?,
        stopAnchorBasisAt=?, stopLastFinalizedDate=?, stopHistoryRevision=?, stopInputSnapshot=?
      WHERE id=? AND positionStatus='holding'
    `).run(
      state.stopInitPrice ?? null,
      state.stopEffectivePrice ?? null,
      state.stopStage ?? null,
      state.stopAnchorBasisAt ?? null,
      state.stopLastFinalizedDate ?? null,
      state.stopHistoryRevision ?? null,
      state.stopInputSnapshot ?? null,
      id
    );
  }

  /** 仅用可信报价累积原始价格峰值。 */
  updateWatchPeakPrice(id, highPrice, entryDay = false) {
    if (!(highPrice > 0)) return;
    const rounded = +highPrice.toFixed(4);
    this.db.prepare(`UPDATE watchlist SET peakPrice=MAX(COALESCE(peakPrice, costPrice, 0), ?),
      entryDayPeak=CASE WHEN ? THEN MAX(COALESCE(entryDayPeak, 0), ?) ELSE entryDayPeak END
      WHERE id=? AND positionStatus='holding' AND peakNeedsReview=0`).run(rounded, Number(entryDay), rounded, id);
  }

  /** 已定稿日高用于补齐停扫期间的峰值，历史更正时按同一证据重建。 */
  restoreWatchPeakPrice(item, evidence) {
    if (!evidence) return item;
    if (!item.peakNeedsReview) {
      if (evidence.highAfterEntry <= (item.peakPrice ?? 0)) return item;
      this.updateWatchPeakPrice(item.id, evidence.highAfterEntry);
      return this.watchItem(item.id);
    }
    // 吊灯检查点之后的片段可用于续算，但无法据此重建完整建仓后的账本峰值。
    if (evidence.complete === false || (item.entryDayPeak > 0 && !(item.entryDayPeak <= evidence.entryDayHigh))) return item;
    const peak = Math.max(item.costPrice ?? 0, item.entryDayPeak ?? 0, item.manualPeakPrice ?? 0, evidence.highAfterEntry);
    this.db.prepare('UPDATE watchlist SET peakPrice=?, peakNeedsReview=0 WHERE id=?')
      .run(peak || null, item.id);
    return this.watchItem(item.id);
  }

  /** 引擎在启动时选定日线作用域，保留账本和归档。 */
  syncDataEngine(engine, mode) {
    return engine === 'simple' ? this.#syncMarketScope('simple', 'simple', false) : this.syncMarketMode(mode);
  }

  syncMarketMode(mode = 'sandbox', { persist = false } = {}) {
    const normalized = ['direct', 'sandbox', 'hybrid', 'gateway'].includes(mode) ? mode : 'sandbox';
    const domain = normalized === 'hybrid' || normalized === 'gateway' ? 'gateway' : normalized;
    return this.#syncMarketScope(normalized, domain, persist);
  }

  /** 日线失效和行情作用域一起提交，持久化失败时恢复原配置。 */
  #syncMarketScope(mode, domain, persist) {
    const config = persist ? this.settings() : null;
    let previousMode;
    let configWritten = false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      previousMode = this.db.prepare("SELECT value FROM settings WHERE key='lastMarketMode'").get()?.value ?? null;
      // 暂停诊断不一定有日线版本。切域时一并撤下实时槽位，历史信号留在 signals。
      const previousDomain = previousMode === 'hybrid' ? 'gateway' : (previousMode ?? 'sandbox');
      if (previousDomain !== domain) this.db.exec('DELETE FROM latest_target_snapshots');
      this.db.prepare('UPDATE market_daily_history SET valid=0 WHERE sourceDomain != ? AND valid=1').run(domain);
      this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('lastMarketMode', ?)").run(mode);
      if (config && config.marketMode !== mode) {
        this.writeConfigFile({ ...config, marketMode: mode });
        configWritten = true;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } finally {
        if (configWritten) this.writeConfigFile(config);
      }
      throw error;
    }
    this.activeSourceDomain = domain;
    this.onStudyChange?.();
    return { previousMode, mode, sourceDomain: domain };
  }

  readMarketHistory(symbol, { sourceDomain = this.activeSourceDomain } = {}) {
    const row = this.db.prepare('SELECT valid, snapshot, sourceDomain FROM market_daily_history WHERE symbol=?').get(symbol);
    if (!row) return null;
    const domain = row.sourceDomain || 'sandbox';
    const snapshot = JSON.parse(row.snapshot);
    const first = snapshot.verifiedSegments?.[0]?.raw[0]?.date ?? snapshot.raw[0]?.date;
    const valid = Boolean(row.valid) && (!sourceDomain || domain === sourceDomain) && !this.#priceCheckPending(symbol, domain, first);
    return { ...snapshot, sourceDomain: domain, valid };
  }

  readRotationHistory(symbol, sourceDomain = this.activeSourceDomain ?? 'sandbox') {
    const row = this.db.prepare('SELECT snapshot FROM market_rotation_history WHERE symbol=? AND sourceDomain=?')
      .get(symbol, sourceDomain);
    const snapshot = row ? JSON.parse(row.snapshot) : null;
    return snapshot && !this.#windowPriceConflict(symbol, sourceDomain, snapshot) ? snapshot : null;
  }

  /** 本轮已撤销旧轮动证明后，后续断供也不能恢复旧回放。 */
  invalidateRotationHistory(symbol, sourceDomain) {
    this.db.prepare('DELETE FROM market_rotation_history WHERE symbol=? AND sourceDomain=?').run(symbol, sourceDomain);
  }

  /** 轮动重新核验的争议与新回放快照一并提交。 */
  saveRotationHistory(symbol, sourceDomain, { resolvedPriceConflicts = [], ...snapshot }) {
    this.db.exec('BEGIN');
    try {
      this.#clearMarketPriceConflicts(symbol, sourceDomain, resolvedPriceConflicts);
      this.#assertHistoryPricesAdmissible(symbol, sourceDomain, snapshot);
      this.db.prepare(`INSERT INTO market_rotation_history (symbol, sourceDomain, snapshot) VALUES (?, ?, ?)
        ON CONFLICT(symbol, sourceDomain) DO UPDATE SET snapshot=excluded.snapshot`).run(symbol, sourceDomain, JSON.stringify(snapshot));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  invalidateMarketHistory(symbol) {
    this.db.prepare('UPDATE market_daily_history SET valid=0 WHERE symbol=?').run(symbol);
  }

  /** 在途争议立即阻断读取，不跨网络等待持有 SQLite 事务。只有当前配置的结果才撤销持久证据。 */
  async withMarketPriceCheck(symbol, sourceDomain, assertCurrent, select) {
    const check = { symbol, sourceDomain, conflicts: [], invalidate: false };
    this.#priceChecks.add(check);
    try {
      return await select(check);
    } finally {
      this.#priceChecks.delete(check);
      assertCurrent();
      this.recordMarketPriceConflicts(symbol, sourceDomain, check.conflicts);
      if (check.invalidate) this.invalidateMarketHistory(symbol.tencentCode);
      if (check.invalidateRotation) this.invalidateRotationHistory(symbol.tencentCode, sourceDomain);
      if (check.reference) this.saveMarketReference(symbol.tencentCode, check.reference.date, check.reference, false, sourceDomain);
    }
  }

  // 与持久化撤销条件一致，窗口起点以前的争议不应封锁独立核验的近窗。
  #priceCheckPending(symbol, sourceDomain, first = '') {
    for (const check of this.#priceChecks) {
      if (check.symbol.tencentCode === symbol && check.sourceDomain === sourceDomain &&
          (check.invalidate || check.conflicts.some(({ date }) => date >= first))) return true;
    }
    return false;
  }

  /** 登记实际成交前，按同一时钟核验最近双源定稿日和持仓后的价格口径。 */
  tradeBasisReady(item, now, holidays) {
    const history = this.readMarketHistory(item.tencentCode);
    if (!history?.valid || history.kind !== item.kind || !this.acceptsMarketHistoryRevision(
      item.tencentCode, history.priceRevision, history.raw.at(-1)?.date, now, holidays)) return false;
    const date = getShanghaiTime(now).dateStr;
    if (holdingValuationStatus(item, history, date).valuationBasisPending) return false;
    const since = toShanghaiDateStr(positionBasisTimestamp(item));
    return !this.marketPriceConflicts(item.tencentCode, history.sourceDomain)
      .some(conflict => conflict.date >= since && conflict.date <= date);
  }

  marketPriceConflicts(symbol, sourceDomain) {
    const conflicts = this.db.prepare(`SELECT date, mode FROM market_daily_price_conflicts
      WHERE symbol=? AND sourceDomain=? ORDER BY date, mode`).all(symbol, sourceDomain);
    for (const check of this.#priceChecks) {
      if (check.symbol.tencentCode === symbol && check.sourceDomain === sourceDomain) conflicts.push(...check.conflicts);
    }
    return conflicts;
  }

  #clearMarketPriceConflicts(symbol, sourceDomain, conflicts) {
    if (!conflicts.length) return;
    const clear = this.db.prepare(`DELETE FROM market_daily_price_conflicts
      WHERE symbol=? AND sourceDomain=? AND date=? AND mode=?`);
    for (const { date, mode } of conflicts) clear.run(symbol, sourceDomain, date, mode);
  }

  /** 吊灯从建仓 ATR 预热起核验长窗缺口和跨来源价格争议。 */
  chandelierUnverifiedDate(item, through, holidays, sourceDomain = this.activeSourceDomain ?? 'sandbox') {
    if (item?.positionStatus !== 'holding' || item.preferredStrategy !== 'atr_vol_trend' || !through) return undefined;
    const archiveDate = this.db.prepare(`SELECT json_extract(snapshot, '$.archiveUnavailableThrough') AS date
      FROM market_daily_history WHERE symbol=? AND sourceDomain=?`).get(item.tencentCode, sourceDomain)?.date;
    const conflicts = this.marketPriceConflicts(item.tencentCode, sourceDomain);
    if (!archiveDate && !conflicts.length) return undefined;
    const first = chandelierHistoryStart(positionBasisTimestamp(item), holidays);
    const calendar = tradingDateEvidence([], holidays);
    const inDependency = date => date >= first && date <= through && tradingDateState(date, calendar) !== 'closed';
    const conflictDate = conflicts.find(({ date }) => inDependency(date))?.date;
    return inDependency(archiveDate) && (!conflictDate || archiveDate < conflictDate) ? archiveDate : conflictDate;
  }

  /** 账本检查点经行情版本、持仓基准和定稿日核验后，才能供页面与盘后复盘使用。 */
  holdingRiskStatus(item, now, holidays, history = this.readMarketHistory(item.tencentCode)) {
    const valuation = holdingValuationStatus(item, history, getShanghaiTime(now).dateStr);
    if (item.positionStatus !== 'holding' || item.preferredStrategy !== 'atr_vol_trend') return valuation;
    const paused = reason => ({ ...valuation, chandelierProtection: { status: 'unavailable', reason } });
    if (!item.enabled) return paused('标的已停用');
    if (valuation.valuationPauseReason) return paused(valuation.valuationPauseReason);
    if (item.stopStage === 'needs_review') return paused('更新持仓时确认当前基准后恢复');
    const date = latestCompletedTradingDate(now, holidays);
    if (!history?.valid || !this.acceptsMarketHistoryRevision(item.tencentCode, history.priceRevision,
      history.raw.at(-1)?.date, now, holidays)) return paused('等待当前行情通道的已核验定稿日 K');
    const dispute = this.chandelierUnverifiedDate(item, date, holidays, history.sourceDomain);
    if (dispute) return paused(`${dispute} 日 K 仍待核验`);
    if (!(item.stopEffectivePrice > 0)) return { ...valuation, chandelierProtection: { status: 'pending_init' } };
    if (item.stopLastFinalizedDate !== date ||
        !hasChandelierCheckpoint(item, positionBasisTimestamp(item), `${history.sourceDomain}:${history.priceRevision}`)) {
      return paused('保护线待按最新定稿日 K 重新核算');
    }
    return { ...valuation, chandelierProtection: { status: 'active', stopStage: item.stopStage, stopEffectivePrice: item.stopEffectivePrice } };
  }

  #invalidateChandelierCheckpoint(id) {
    // 保留含费用和持仓变更时间的输入，以便重算时检查变更边界。
    this.db.prepare(`UPDATE watchlist SET stopInitPrice=NULL, stopEffectivePrice=NULL,
      stopStage=CASE WHEN stopStage='needs_review' THEN stopStage END, stopLastFinalizedDate=NULL, stopHistoryRevision=NULL
      WHERE id=?`).run(id);
  }

  /** 补回窗口只影响它实际覆盖到的持仓峰值或吊灯检查点。 */
  #restoredHoldingRisk(item, dates) {
    if (item?.positionStatus !== 'holding' || !dates.length) return {};
    const basisAt = positionBasisTimestamp(item);
    const basisDate = toShanghaiDateStr(basisAt);
    const peak = basisDate && dates.some(date => date >= basisDate);
    const stopStart = item.stopLastFinalizedDate && item.preferredStrategy === 'atr_vol_trend'
      ? chandelierHistoryStart(basisAt, parseHolidays(this.settings().holidays)) : null;
    const stop = stopStart && dates.some(date => date >= stopStart && date <= item.stopLastFinalizedDate);
    return { peak, stop };
  }

  /** 持仓最高价可能来自已滚出快照的历史，发现原价争议时直接撤下该证据。 */
  #invalidateHoldingRiskForPriceConflicts(item, sourceDomain, conflicts) {
    if (item?.positionStatus !== 'holding') return;
    const basisDate = toShanghaiDateStr(positionBasisTimestamp(item));
    const peakAffected = basisDate && conflicts.some(({ date, mode }) => mode === 'raw' && date >= basisDate);
    const checkpointAffected = item.stopLastFinalizedDate && this.chandelierUnverifiedDate(item, item.stopLastFinalizedDate,
      parseHolidays(this.settings().holidays), sourceDomain);
    if (peakAffected) {
      const entryPeakAffected = conflicts.some(({ date, mode }) => mode === 'raw' && date === basisDate);
      this.db.prepare(`UPDATE watchlist SET peakNeedsReview=1,
        entryDayPeak=CASE WHEN ? THEN NULL ELSE entryDayPeak END WHERE id=?`).run(Number(entryPeakAffected), item.id);
    }
    if (checkpointAffected) this.#invalidateChandelierCheckpoint(item.id);
    if (peakAffected || checkpointAffected) {
      this.db.prepare('DELETE FROM latest_target_snapshots WHERE targetKey=?').run(item.secid);
    }
  }

  #windowPriceConflict(symbol, sourceDomain, snapshot) {
    const first = snapshot.verifiedSegments?.[0]?.raw[0]?.date ?? snapshot.raw[0]?.date;
    const last = snapshot.raw.at(-1)?.date;
    return this.marketPriceConflicts(symbol, sourceDomain).find(({ date }) => date >= first && date <= last);
  }

  #assertHistoryPricesAdmissible(symbol, sourceDomain, snapshot) {
    const conflict = this.#windowPriceConflict(symbol, sourceDomain, snapshot);
    if (conflict) {
      throw new AppError(`${conflict.date} 日 K 行情源价格冲突，等待两家独立行情源确认`, { code: 'data_unavailable', status: 502 });
    }
  }

  /** 原子记录价格争议，撤下覆盖争议日的快照和收益证据。 */
  recordMarketPriceConflicts(symbol, sourceDomain, conflicts) {
    if (!conflicts.length) return;
    this.db.exec('BEGIN');
    try {
      const insert = this.db.prepare(`INSERT OR IGNORE INTO market_daily_price_conflicts
        (symbol, sourceDomain, date, mode) VALUES (?, ?, ?, ?)`);
      const instrument = symbol.tencentCode;
      for (const { date, mode } of conflicts) insert.run(instrument, sourceDomain, date, mode);
      const lastConflict = conflicts.reduce((latest, { date }) => date > latest ? date : latest, '');
      this.db.prepare(`UPDATE market_daily_history SET valid=0 WHERE symbol=? AND sourceDomain=?
        AND COALESCE(json_extract(snapshot, '$.verifiedSegments[0].raw[0].date'),
          json_extract(snapshot, '$.raw[0].date')) <= ?`).run(instrument, sourceDomain, lastConflict);
      if (!this.readRotationHistory(instrument, sourceDomain)) {
        this.db.prepare('DELETE FROM market_rotation_history WHERE symbol=? AND sourceDomain=?').run(instrument, sourceDomain);
      }
      const dates = conflicts.map(conflict => conflict.date);
      this.invalidateSignalEvaluation(symbol.secid, dates);
      if (instrument === 'sh000001') this.invalidateSignalEvaluation('MARKET', dates);
      const item = symbol.secid && this.findWatchBySecid(symbol.secid);
      this.#invalidateHoldingRiskForPriceConflicts(item, sourceDomain, conflicts);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 盘口前收和限价按交易日保存，收盘柱迟到或阶段采集失败时仍可核验。 */
  saveMarketReference(symbol, date, { referencePrevClose, limitUp, limitDown, closePrice }, confirmed = false, sourceDomain = 'sandbox') {
    this.db.prepare(`INSERT INTO market_daily_references (symbol, date, referencePrevClose, limitUp, limitDown, closePrice, confirmed, sourceDomain)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(symbol, date, sourceDomain) DO UPDATE SET referencePrevClose=excluded.referencePrevClose,
        limitUp=excluded.limitUp, limitDown=excluded.limitDown,
        closePrice=CASE WHEN confirmed=1 AND referencePrevClose IS excluded.referencePrevClose
          THEN COALESCE(excluded.closePrice, closePrice) ELSE excluded.closePrice END,
        confirmed=MAX(confirmed, excluded.confirmed)
      WHERE (confirmed=0 OR excluded.confirmed=1) AND (referencePrevClose IS NOT excluded.referencePrevClose
        OR limitUp IS NOT excluded.limitUp OR limitDown IS NOT excluded.limitDown OR confirmed<excluded.confirmed
        OR (excluded.closePrice IS NOT NULL AND closePrice IS NOT excluded.closePrice))`)
      .run(symbol, date, referencePrevClose, limitUp ?? null, limitDown ?? null, closePrice ?? null, Number(confirmed), sourceDomain);
  }

  marketReferences(symbol, firstDate = '', { sourceDomain = this.activeSourceDomain } = {}) {
    if (sourceDomain) {
      return this.db.prepare(`SELECT date, referencePrevClose, limitUp, limitDown, closePrice, confirmed, sourceDomain
        FROM market_daily_references WHERE symbol=? AND date>=? AND sourceDomain=? ORDER BY date`).all(symbol, firstDate, sourceDomain);
    }
    return this.db.prepare(`SELECT date, referencePrevClose, limitUp, limitDown, closePrice, confirmed, sourceDomain
      FROM market_daily_references WHERE symbol=? AND date>=? ORDER BY date`).all(symbol, firstDate);
  }

  /** 原子发布日线版本、复盘失效记录与旧库归档清理。 */
  publishMarketHistory(symbol, { stockRebaseDate, confirmedReference, correctedReferences = [], historicalReferences = [],
    restoredHistoryDates = [], resolvedPriceConflicts = [], ...snapshot }, { sourceDomain = 'sandbox' } = {}) {
    this.db.exec('BEGIN');
    try {
      const previous = this.readMarketHistory(symbol.tencentCode);
      const domainChanged = Boolean(previous && previous.sourceDomain !== sourceDomain);
      const restoredHolding = restoredHistoryDates.length ? this.findWatchBySecid(symbol.secid) : null;
      const restoredRisk = this.#restoredHoldingRisk(restoredHolding, restoredHistoryDates);
      const restoredRiskChanged = restoredRisk.peak || restoredRisk.stop;
      if (domainChanged || restoredRiskChanged) {
        snapshot.priceRevision = Math.max(snapshot.priceRevision ?? 0, (previous?.priceRevision ?? 0) + 1);
      }
      this.#clearMarketPriceConflicts(symbol.tencentCode, sourceDomain, resolvedPriceConflicts);
      this.#assertHistoryPricesAdmissible(symbol.tencentCode, sourceDomain, snapshot);
      this.db.prepare(`INSERT INTO market_daily_history (symbol, valid, snapshot, sourceDomain) VALUES (?, 1, ?, ?)
        ON CONFLICT(symbol) DO UPDATE SET valid=1, snapshot=excluded.snapshot, sourceDomain=excluded.sourceDomain`)
        .run(symbol.tencentCode, JSON.stringify({ ...snapshot, sourceDomain }), sourceDomain);
      if (confirmedReference) this.saveMarketReference(symbol.tencentCode, confirmedReference.date, confirmedReference, true, sourceDomain);
      for (const reference of historicalReferences) this.saveMarketReference(symbol.tencentCode, reference.date, reference, true, sourceDomain);
      for (const reference of correctedReferences) {
        if (reference.date !== confirmedReference?.date) this.saveMarketReference(symbol.tencentCode, reference.date, reference, true, sourceDomain);
      }
      if (stockRebaseDate || domainChanged) this.#invalidateLegacyMinuteArchive(symbol.secid);
      if (stockRebaseDate || domainChanged || restoredRiskChanged) {
        this.db.prepare('DELETE FROM latest_target_snapshots WHERE targetKey=?')
          .run(symbol.tencentCode === 'sh000001' ? 'MARKET' : symbol.secid);
      }
      const affectedDates = stockRebaseDate || domainChanged
        ? [...new Set([...(domainChanged ? previous.raw.map(bar => bar.date) : []), ...snapshot.raw.map(bar => bar.date), ...snapshot.revisionDates])]
        : snapshot.revisionDates;
      if (stockRebaseDate || (!domainChanged && previous && snapshot.priceRevision !== previous.priceRevision)) {
        this.db.prepare('DELETE FROM market_rotation_history WHERE symbol=? AND sourceDomain=?').run(symbol.tencentCode, sourceDomain);
      }
      if (affectedDates.length || restoredHistoryDates.length) {
        const evaluationDates = affectedDates.concat(restoredHistoryDates);
        this.invalidateSignalEvaluation(symbol.secid, evaluationDates);
        if (symbol.tencentCode === 'sh000001') this.invalidateSignalEvaluation('MARKET', evaluationDates);
      }
      if (symbol.tencentCode === 'sh000001') {
        const calendarChanges = new Set(snapshot.calendarRevisionDates);
        if (domainChanged) {
          const oldDates = new Set(previous.raw.map(bar => bar.date));
          const newDates = new Set(snapshot.raw.map(bar => bar.date));
          for (const date of oldDates.symmetricDifference(newDates)) calendarChanges.add(date);
        }
        if (calendarChanges.size) this.invalidateSignalEvaluation(null, [...calendarChanges]);
      }
      const revisionChanged = previous && previous.priceRevision !== snapshot.priceRevision;
      const newArchiveGap = snapshot.archiveUnavailableThrough && snapshot.archiveUnavailableThrough !== previous?.archiveUnavailableThrough;
      if (stockRebaseDate || domainChanged || revisionChanged || snapshot.highRevisionDates?.length || affectedDates.length || restoredRiskChanged || newArchiveGap) {
        const item = restoredHolding ?? this.findWatchBySecid(symbol.secid);
        if (item?.positionStatus === 'holding') {
          const since = toShanghaiDateStr(positionBasisTimestamp(item));
          // 发现除权时作废已有持仓的估值基准，包含在同一天较早时确认的旧口径。
          const opened = toShanghaiDateStr(item.positionOpenedAt);
          if (stockRebaseDate && stockRebaseDate > (previous?.lastStockRebaseDate ?? '') && (!opened || opened < stockRebaseDate)) {
            this.db.prepare('UPDATE watchlist SET pendingValuationRebaseDate=?, peakNeedsReview=1 WHERE id=?')
              .run(stockRebaseDate, item.id);
          }
          if (since && (domainChanged || restoredRisk.peak || (stockRebaseDate && since < stockRebaseDate) ||
              snapshot.highRevisionDates?.some(date => date >= since))) {
            this.db.prepare('UPDATE watchlist SET peakNeedsReview=1 WHERE id=?').run(item.id);
          }
          const stopRevisionDates = affectedDates.concat(snapshot.highRevisionDates ?? []);
          const archiveAffectsStop = newArchiveGap && this.chandelierUnverifiedDate(item, item.stopLastFinalizedDate,
            parseHolidays(this.settings().holidays), sourceDomain);
          const affectsChandelier = Boolean(
            stockRebaseDate || domainChanged || restoredRisk.stop || archiveAffectsStop ||
            (item.stopLastFinalizedDate && stopRevisionDates.some(date => date <= item.stopLastFinalizedDate)) ||
            (!item.stopLastFinalizedDate && item.stopInitPrice != null && affectedDates.length > 0)
          );
          if (affectsChandelier) {
            this.#invalidateChandelierCheckpoint(item.id);
          } else if (revisionChanged && item.stopHistoryRevision === sourceDomain + ':' + previous.priceRevision) {
            // 已推进的价格证据没有变化，成交量或游标之后的修订只更新对应的日线版本。
            this.db.prepare('UPDATE watchlist SET stopHistoryRevision=? WHERE id=?')
              .run(sourceDomain + ':' + snapshot.priceRevision, item.id);
          }
        }
      }
      this.db.exec('COMMIT');
      this.#historyPublications.set(symbol.tencentCode, (this.#historyPublications.get(symbol.tencentCode) ?? 0) + 1);
      this.onStudyChange?.();
      this.onHistoryPublished?.(symbol);
      return { domainChanged, priceRevision: snapshot.priceRevision };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 在受影响的期限上撤下旧收益，保留其它期限和未过期的历史证据。 */
  invalidateSignalEvaluation(secid, affected) {
    const dates = Array.isArray(affected) ? affected : [affected];
    const filter = secid ? 'targetKey=? AND ' : '';
    const rows = this.db.prepare(`SELECT * FROM signals WHERE ${filter}${HAS_EVALUATION}`).all(...(secid ? [secid] : []));
    const update = this.db.prepare('UPDATE signals SET evalRet1d=?, evalRet3d=?, evalRet5d=?, evaluationEvidence=? WHERE id=?');
    for (const row of rows) {
      const evidence = safeJsonParse(row.evaluationEvidence) ?? {};
      const signalDate = safeJsonParse(row.levels)?.quoteDate || toShanghaiDateStr(row.capturedAt);
      let changed = false;
      for (const key of ['evalRet1d', 'evalRet3d', 'evalRet5d']) {
        const prior = evidence[key];
        const base = prior?.baseDate || signalDate;
        const end = prior?.endDate || toShanghaiDateStr(row.evaluatedAt);
        if (row[key] == null || !dates.some(date => base <= date && (!end || date <= end))) continue;
        row[key] = null;
        evidence[key] = { ...prior, pending: true };
        changed = true;
      }
      if (changed) update.run(row.evalRet1d, row.evalRet3d, row.evalRet5d, JSON.stringify(evidence), row.id);
    }
  }

  /** 绑定单标的专属策略（如回测页一键设为实盘策略）。 */
  setWatchPreferredStrategy(id, strategy, expectedRevision) {
    if (Object.hasOwn(LEGACY_STRATEGY_LABELS, strategy)) throw new AppError('此专属策略已下线');
    const item = this.watchItem(id);
    checkWatchRevision(item, expectedRevision);
    const migration = strategy !== 'auto' && strategy !== item.preferredStrategy ? null : item.legacyStrategyMigrated;
    const updated = this.db.prepare(`UPDATE watchlist SET preferredStrategy=?, legacyStrategyMigrated=?, decisionRevision=decisionRevision+1
      WHERE id=? AND decisionRevision=?`).run(strategy, migration, id, item.decisionRevision);
    if (!updated.changes) throw watchRevisionChanged();
    return this.watchItem(id);
  }

  /** 确认本次旧策略迁移，不改变当前策略或决策版本。 */
  acknowledgeWatchStrategyMigration(id, expectedRevision) {
    const item = this.watchItem(id);
    checkWatchRevision(item, expectedRevision);
    const updated = this.db.prepare('UPDATE watchlist SET legacyStrategyMigrated=NULL WHERE id=? AND decisionRevision=?')
      .run(id, item.decisionRevision);
    if (!updated.changes) throw watchRevisionChanged();
    return this.watchItem(id);
  }

  updateWatchName(secid, name) {
    if (!name) return;
    const item = this.findWatchBySecid(secid);
    if (!item || item.name === name) return;
    const changed = isTradableSymbol(item) !== isTradableSymbol({ ...item, name });
    this.db.prepare('UPDATE watchlist SET name=?, decisionRevision=decisionRevision+? WHERE secid=?').run(name, Number(changed), secid);
  }

  deleteWatchItem(id, expectedRevision) {
    const item = this.watchItem(id);
    checkWatchRevision(item, expectedRevision);
    const { intradayT0Targets } = this.settings();
    if (Object.hasOwn(intradayT0Targets, item.secid)) {
      delete intradayT0Targets[item.secid];
      this.saveSettings({ intradayT0Targets });
    }
    const deleted = this.db.prepare('DELETE FROM watchlist WHERE id=? AND decisionRevision=?').run(id, item.decisionRevision);
    if (!deleted.changes) throw watchRevisionChanged();
    this.db.prepare('DELETE FROM latest_target_snapshots WHERE targetKey=?').run(item.secid);
    return item;
  }

  saveMarketSnapshot({ capturedAt, sessionPhase, score, action, summary, payload }) {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO market_snapshots (id, capturedAt, sessionPhase, score, action, summary, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(id, capturedAt, sessionPhase, score, action, summary, JSON.stringify(payload));
    this.db.prepare(`
      DELETE FROM market_snapshots WHERE id NOT IN (
        SELECT id FROM market_snapshots ORDER BY rowid DESC LIMIT 500
      )
    `).run();
    return id;
  }

  /** 大盘展示、归档和个股因子共用同一次行情排序与提交。 */
  recordMarketObservation(snapshot, { forceHistory, now = Date.now(), holidays } = {}) {
    const candidate = snapshot.payload.signal;
    const previous = this.latestMarketSnapshot();
    const latestSignal = this.getLatestSnapshot('MARKET');
    const observationClock = { now, holidays };
    if (!this.acceptsSignalObservation(candidate, previous?.payload.signal, observationClock) ||
        !this.acceptsSignalObservation(candidate, latestSignal, observationClock)) {
      return { accepted: false, signal: previous?.payload.signal ?? null };
    }
    this.db.exec('BEGIN');
    try {
      const signal = { ...this.recordSignal(candidate, { forceHistory, ...observationClock }), summary: snapshot.summary };
      this.saveMarketSnapshot({ ...snapshot, payload: { ...snapshot.payload, signal } });
      this.db.exec('COMMIT');
      return { accepted: true, signal };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 观测顺序在提交时决定，墙钟回拨不会覆盖最后一次有效发布。 */
  latestMarketSnapshot() {
    const row = this.db.prepare('SELECT * FROM market_snapshots ORDER BY rowid DESC LIMIT 1').get();
    if (!row) return null;
    return { ...row, payload: JSON.parse(row.payload) };
  }

  /** 将最新失败与最后成功快照分开保存，服务重启后仍能暂停消费旧行情。 */
  marketScanPauses() {
    return this.db.prepare('SELECT * FROM market_scan_pauses').all();
  }

  marketVerificationUrl() {
    return this.db.prepare("SELECT value FROM settings WHERE key='marketVerificationUrl'").get()?.value ?? '';
  }

  saveMarketVerificationUrl(url) {
    this.db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('marketVerificationUrl',?)").run(url);
  }

  saveMarketScanPause(targetKey, { watchId = null, reason, verificationRequired = false, startedAt }) {
    if (!reason) {
      this.db.prepare('DELETE FROM market_scan_pauses WHERE targetKey=?').run(targetKey);
      return;
    }
    this.db.prepare(`INSERT INTO market_scan_pauses (targetKey, watchId, reason, verificationRequired, startedAt)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(targetKey) DO UPDATE SET watchId=excluded.watchId,
      reason=excluded.reason, verificationRequired=excluded.verificationRequired, startedAt=excluded.startedAt`)
      .run(targetKey, watchId, reason, Number(verificationRequired), startedAt);
  }

  saveRadarSnapshot(payload) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO radar_snapshots (id, capturedAt, payload) VALUES (?, ?, ?)')
      .run(id, payload.capturedAt || new Date().toISOString(), JSON.stringify(payload));
    this.db.prepare("DELETE FROM settings WHERE key='radarFailure'").run();
    this.db.prepare(`
      DELETE FROM radar_snapshots WHERE id NOT IN (
        SELECT id FROM radar_snapshots ORDER BY capturedAt DESC, rowid DESC LIMIT 60
      )
    `).run();
    return id;
  }

  latestRadarSnapshot() {
    const row = this.db.prepare('SELECT * FROM radar_snapshots ORDER BY capturedAt DESC, rowid DESC LIMIT 1').get();
    return row ? JSON.parse(row.payload) : null;
  }

  /** 失败状态独立于成功榜单，重启后也不会把失败前的榜单当作当前结果发送。 */
  setRadarFailure({ code, message }) {
    this.db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('radarFailure',?)").run(JSON.stringify({ code, message }));
  }

  radarFailure() {
    const row = this.db.prepare("SELECT value FROM settings WHERE key='radarFailure'").get();
    return row ? JSON.parse(row.value) : null;
  }

  recordSignal(signal, { forceHistory = false, now, holidays } = {}) {
    const existingLatest = this.getLatestSnapshot(signal.targetKey);
    if (!this.acceptsSignalObservation(signal, existingLatest, { now, holidays })) return existingLatest;
    const prevHist = this.latestHistorySignal(signal.targetKey);
    const elapsedHistMs = prevHist ? (Date.parse(signal.capturedAt) - Date.parse(prevHist.capturedAt)) : Infinity;
    const actionChanged = !existingLatest || existingLatest.action !== signal.action;
    const decisionChanged = existingLatest?.levels?.decisionSettingsKey !== signal.levels?.decisionSettingsKey ||
      existingLatest?.levels?.decisionRevision !== signal.levels?.decisionRevision ||
      existingLatest?.levels?.watchId !== signal.levels?.watchId;
    const writeHistory = forceHistory || !prevHist || actionChanged || decisionChanged || elapsedHistMs >= 30 * 60_000;

    // 实时快照与历史归档彻底解耦，且在非归档刷新时保持快照槽位 ID 稳定：
    // - writeHistory=true：分配新 ID 写入不可变历史行 signals，并将快照指向该新 ID；
    // - writeHistory=false：若当前快照已是独立于 signals 的快照槽位 ID，则复用该槽位 ID（并保留刚写入的 llmReview），
    //   既绝不改写历史归档行，又防止后台扫盘刷新导致正在进行的 AI 复核丢失！
    let id = signal.id;
    let carryReview = signal.llmReview;
    let carryEmailed = signal.emailed;
    let carryEmailStatus = signal.emailStatus;
    if (!id) {
      if (writeHistory) {
        id = randomUUID();
      } else {
        const existingInHist = existingLatest
          ? Boolean(this.db.prepare('SELECT 1 FROM signals WHERE id=?').get(existingLatest.id))
          : true;
        if (existingLatest && !existingInHist) {
          id = existingLatest.id;
          if (carryReview === undefined) carryReview = existingLatest.llmReview;
          if (carryEmailed === undefined) carryEmailed = existingLatest.emailed;
          if (carryEmailStatus === undefined) carryEmailStatus = existingLatest.emailStatus;
        } else {
          id = randomUUID();
        }
      }
    }
    const recordObj = {
      ...signal,
      id,
      llmReview: carryReview ?? null,
      emailed: Boolean(carryEmailed),
      emailStatus: carryEmailStatus || ''
    };

    if (writeHistory) {
      this.saveSignalHistory(recordObj);
    }
    this.upsertLatestSnapshot(recordObj);
    return this.getLatestSnapshot(signal.targetKey);
  }

  /** 同日先比较已核验日 K 版本，再比较报价时间与采集发起顺序。 */
  acceptsSignalObservation(signal, latest = this.getLatestSnapshot(signal.targetKey), { now = Date.now(), holidays } = {}) {
    if (!latest) return true;
    const observed = signal.levels ?? {};
    const previous = latest.levels ?? {};
    if (previous.quoteDate && !observed.quoteDate) return false;
    if (observed.quoteDate && previous.quoteDate && observed.quoteDate !== previous.quoteDate) {
      return observed.quoteDate > previous.quoteDate;
    }
    if (previous.quoteObservedAt != null && observed.quoteObservedAt == null) return false;
    if (observed.quoteDate && observed.quoteDate === previous.quoteDate && observed.marketHistoryLastDate) {
      const finalized = observed.marketHistoryLastDate === observed.quoteDate;
      const wasFinalized = previous.marketHistoryLastDate === previous.quoteDate;
      if (wasFinalized && !finalized) return false;
      if (Number.isInteger(observed.marketHistoryRevision) && Number.isInteger(previous.marketHistoryRevision) &&
          observed.marketHistoryRevision !== previous.marketHistoryRevision) {
        const symbol = signal.targetKey === 'MARKET' ? 'sh000001' : this.findWatchBySecid(signal.targetKey)?.tencentCode;
        const calendar = holidays ?? parseHolidays(this.settings().holidays);
        return observed.marketHistoryRevision > previous.marketHistoryRevision &&
          !observed.dataPausedReason && isMarketQuoteCurrent({ ...observed, price: signal.price }, now, calendar) &&
          quoteDependenciesCurrent(observed.quoteDependencies ?? [], now, calendar) &&
          this.acceptsSignalHistory(signal, symbol, now, calendar);
      }
      if (finalized !== wasFinalized) return finalized;
    }
    if (observed.quoteObservedAt != null && previous.quoteObservedAt != null &&
        observed.quoteObservedAt !== previous.quoteObservedAt) return observed.quoteObservedAt > previous.quoteObservedAt;
    // 上游时间相同才比较本地发起顺序，重启后的墙钟与旧进程不能比较。
    if (observed.scanSession && observed.scanSession !== previous.scanSession) return true;
    const order = observed.scanStartedAt ?? Date.parse(signal.capturedAt);
    const priorOrder = previous.scanStartedAt ?? Date.parse(latest.capturedAt);
    return !(order < priorOrder);
  }

  /** 消费只能匹配当前已提交观察，实时槽位 ID 可能被多次更新。 */
  isCurrentSignal(signal) {
    const latest = this.getLatestSnapshot(signal.targetKey);
    const levels = signal.levels;
    const current = latest?.levels;
    return Boolean(latest && levels && current && signal.id === latest.id && signal.capturedAt === latest.capturedAt &&
      signal.action === latest.action && signal.price === latest.price && signal.score === latest.score &&
      levels.scanSession === current.scanSession && levels.scanStartedAt === current.scanStartedAt &&
      levels.quoteObservedAt === current.quoteObservedAt);
  }

  upsertLatestSnapshot(signal) {
    this.db.prepare(`
      INSERT INTO latest_target_snapshots (
        targetKey, signalId, targetName, targetKind, capturedAt, price, pctChange,
        score, action, actionLabel, confidence, dimensions, reasons, risks, levels,
        llmReview, emailed, emailStatus, shortTerm
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(targetKey) DO UPDATE SET
        signalId=excluded.signalId, targetName=excluded.targetName, targetKind=excluded.targetKind,
        capturedAt=excluded.capturedAt, price=excluded.price, pctChange=excluded.pctChange,
        score=excluded.score, action=excluded.action, actionLabel=excluded.actionLabel,
        confidence=excluded.confidence, dimensions=excluded.dimensions, reasons=excluded.reasons,
        risks=excluded.risks, levels=excluded.levels, llmReview=excluded.llmReview,
        emailed=excluded.emailed, emailStatus=excluded.emailStatus, shortTerm=excluded.shortTerm
    `).run(signal.targetKey, signal.id, ...serializeSignalFields(signal));
  }

  saveSignalHistory(signal) {
    const id = signal.id || randomUUID();
    this.db.prepare(`
      INSERT OR REPLACE INTO signals (
        id, targetKey, targetName, targetKind, capturedAt, price, pctChange,
        score, action, actionLabel, confidence, dimensions, reasons, risks, levels,
        llmReview, emailed, emailStatus, shortTerm
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, signal.targetKey, ...serializeSignalFields(signal));
    this.db.prepare(`
      DELETE FROM signals WHERE id NOT IN (
        SELECT id FROM signals ORDER BY capturedAt DESC, rowid DESC LIMIT ?
      )
    `).run(SIGNAL_HISTORY_LIMIT);
    return this.getSignal(id);
  }

  /** 若某信号尚仅存在于实时快照表中，将其当前版本固化写入不可变历史表 signals（用于发起异步 AI 复核前锁版）。 */
  pinSignalToHistory(signal) {
    if (!signal?.id) return null;
    const exists = this.db.prepare('SELECT 1 FROM signals WHERE id=?').get(signal.id);
    if (!exists) {
      this.saveSignalHistory(signal);
    }
    return this.db.prepare('SELECT * FROM signals WHERE id=?').get(signal.id);
  }

  /**
   * 仅将 AI 复核意见回写到发起复核时的精确信号 ID：
   * - 始终更新 signals 中该精确 ID 的 llmReview（绝不修改 emailed / emailStatus）；
   * - 仅当 latest_target_snapshots 当前仍指向同一 signalId 且动作一致时才同步快照的 llmReview，
   *   彻底杜绝把「买入复核」错误写到后续新出现的「卖出信号」上。
   */
  attachSignalReview(id, llmReview, expectedAction = '') {
    const reviewJson = llmReview ? JSON.stringify(llmReview) : null;
    const histRow = this.db.prepare('SELECT id, action FROM signals WHERE id=?').get(id);
    if (histRow) {
      this.db.prepare('UPDATE signals SET llmReview=? WHERE id=?').run(reviewJson, id);
    }
    const snapRow = this.db.prepare('SELECT targetKey, signalId, action FROM latest_target_snapshots WHERE signalId=?').get(id);
    if (snapRow && (!expectedAction || snapRow.action === expectedAction)) {
      this.db.prepare('UPDATE latest_target_snapshots SET llmReview=? WHERE signalId=?').run(reviewJson, id);
    }
    if (!histRow && !snapRow) return null;
    const updatedHist = this.db.prepare('SELECT * FROM signals WHERE id=?').get(id);
    if (updatedHist) return parseSignal(updatedHist);
    const updatedSnap = this.db.prepare('SELECT * FROM latest_target_snapshots WHERE signalId=?').get(id);
    return updatedSnap ? parseSnapshotRow(updatedSnap) : null;
  }

  /** 信号的逐通道送达回执有独立身份，实时快照刷新不影响查询。 */
  signalDeliveryChannels(id) {
    return this.db.prepare('SELECT channel FROM signal_deliveries WHERE signalId=? ORDER BY channel')
      .all(id).map(row => row.channel);
  }

  /** 原子写入精确信号版本的推送状态和已确认送达的通道。 */
  updateSignalEmail(id, { emailed, emailStatus, deliveredChannels = [], deliveredAt = Date.now() }) {
    const status = [emailed ? 1 : 0, emailStatus || '', id];
    this.db.exec('BEGIN');
    try {
      const history = this.db.prepare('UPDATE signals SET emailed=?, emailStatus=? WHERE id=? RETURNING *').get(...status);
      const snapshot = this.db.prepare('UPDATE latest_target_snapshots SET emailed=?, emailStatus=? WHERE signalId=? RETURNING *').get(...status);
      const signal = snapshot ? parseSnapshotRow(snapshot) : history ? parseSignal(history) : null;
      if (snapshot && !history && emailed) this.saveSignalHistory(signal);
      if (deliveredChannels.length) {
        const confirm = this.db.prepare(`INSERT OR IGNORE INTO signal_deliveries (signalId, channel, deliveredAt)
          SELECT id, ?, ? FROM signals WHERE id=?`);
        for (const channel of deliveredChannels) confirm.run(channel, deliveredAt, id);
      }
      this.db.exec('COMMIT');
      return signal;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 回填历史信号的 T+1 / T+3 / T+5 事后实际收益率（Signal Scorecard）。 */
  updateSignalEvaluation(id, { evalRet1d, evalRet3d, evalRet5d, evaluationEvidence }) {
    this.db.prepare('UPDATE signals SET evalRet1d=?, evalRet3d=?, evalRet5d=?, evaluationEvidence=?, evaluationVersion=?, evaluatedAt=? WHERE id=?')
      .run(evalRet1d ?? null, evalRet3d ?? null, evalRet5d ?? null, evaluationEvidence ? JSON.stringify(evaluationEvidence) : null,
        SIGNAL_EVALUATION_VERSION, new Date().toISOString(), id);
  }

  getSignalForEvaluation(id) {
    const row = this.db.prepare('SELECT * FROM signals WHERE id=?').get(id);
    return row ? parseSignal(row) : null;
  }

  listSignalsForEvaluation(limit = 500, { forceRecalc = false, dueBefore } = {}) {
    if (forceRecalc) {
      // 去重统计可能依赖归档窗口最早一行，强制重算须覆盖全部可操作记录。
      return this.db.prepare(`
        SELECT * FROM signals WHERE ${EVALUABLE_SIGNAL}
        ORDER BY capturedAt DESC LIMIT ?
      `).all(SIGNAL_HISTORY_LIMIT).map(parseSignal);
    }
    if (dueBefore) {
      // 历史表有硬上限。扫描成熟窗口内的待评期限，避免新信号或待核验旧信号占满队列。
      return this.db.prepare(`
        SELECT * FROM signals
        WHERE ${EVALUABLE_SIGNAL}
          AND ${NEEDS_EVALUATION}
          AND COALESCE(NULLIF(json_extract(levels, '$.quoteDate'), ''),
            CASE WHEN time(capturedAt, '+8 hours') < '09:30:00' THEN date(capturedAt, '+8 hours', '-1 day')
              ELSE date(capturedAt, '+8 hours') END) <= ?
        ORDER BY capturedAt
        LIMIT ?
      `).all(dueBefore, SIGNAL_HISTORY_LIMIT).map(parseSignal);
    }
    return this.db.prepare(`
      SELECT * FROM signals
      WHERE ${EVALUABLE_SIGNAL}
        AND ${NEEDS_EVALUATION}
      ORDER BY capturedAt DESC LIMIT ?
    `).all(limit).map(parseSignal);
  }

  #disputedSignalKeys() {
    const disputed = new Set();
    for (const check of this.#priceChecks) {
      if (check.conflicts.length) disputed.add(check.symbol.tencentCode === 'sh000001' ? 'MARKET' : check.symbol.secid);
    }
    return disputed;
  }

  /** 只投影归因所需列。保留未验准的首条，不让后续行情替换它。 */
  listSignalHistoryForAttribution() {
    const disputed = this.#disputedSignalKeys();
    return this.db.prepare(`
      SELECT id, targetKey, targetKind, capturedAt, action, evaluationVersion,
        evalRet1d, evalRet3d, evalRet5d, evaluationEvidence,
        json_extract(levels, '$.quoteDate') AS quoteDate,
        json_extract(levels, '$.activeStrategy') AS activeStrategy
      FROM signals WHERE ${EVALUABLE_SIGNAL}
      ORDER BY capturedAt ASC, id ASC
    `).all().filter(row => !disputed.has(row.targetKey)).map(row => ({
      ...row, ...signalEvaluation(row), levels: { quoteDate: row.quoteDate, activeStrategy: row.activeStrategy }
    }));
  }

  listEvaluatedSignals(limit = 500) {
    const disputed = this.#disputedSignalKeys();
    return this.db.prepare(`
      SELECT * FROM signals
      WHERE ${EVALUABLE_SIGNAL}
        AND evaluationVersion = ?
        AND ${HAS_EVALUATION}
      ORDER BY capturedAt DESC LIMIT ?
    `).all(SIGNAL_EVALUATION_VERSION, limit).filter(row => !disputed.has(row.targetKey)).map(parseSignal);
  }

  getSignal(id) {
    // 优先读取最新实时快照（若该 ID 即当前最新信号），避免与历史归档行产生旧价偏差
    const snap = this.db.prepare('SELECT * FROM latest_target_snapshots WHERE signalId=?').get(id);
    if (snap) return parseSnapshotRow(snap);
    const row = this.db.prepare('SELECT * FROM signals WHERE id=?').get(id);
    return row ? parseSignal(row) : null;
  }

  getLatestSnapshot(targetKey) {
    const row = this.db.prepare('SELECT * FROM latest_target_snapshots WHERE targetKey=?').get(targetKey);
    return row ? parseSnapshotRow(row) : null;
  }

  latestHistorySignal(targetKey) {
    const row = this.db.prepare('SELECT * FROM signals WHERE targetKey=? ORDER BY capturedAt DESC, rowid DESC LIMIT 1').get(targetKey);
    return row ? parseSignal(row) : null;
  }

  latestSignalsByTarget(now = Date.now(), holidays = parseHolidays(this.settings().holidays)) {
    const rows = this.db.prepare('SELECT * FROM latest_target_snapshots').all();
    const symbols = new Map(this.listWatchlist().filter(isTradableSymbol).map(item => [item.secid, item]));
    const snapshots = rows.map(parseSnapshotRow).filter(signal => signal.targetKey === 'MARKET'
      ? this.acceptsSignalHistory(signal, 'sh000001', now, holidays)
      : symbols.has(signal.targetKey) && this.#currentTargetSnapshot(signal, symbols.get(signal.targetKey), now, holidays));
    return Object.fromEntries(snapshots.map(signal => [signal.targetKey, signal]));
  }

  /** 允许同一账本版本的暂停诊断回到页面，实际行情仍须有有效历史版本。 */
  #currentTargetSnapshot(signal, item, now, holidays) {
    const levels = signal.levels;
    if (levels?.dataPausedReason && this.#priceCheckPending(item.tencentCode, this.activeSourceDomain ?? 'sandbox')) return false;
    return this.acceptsSignalHistory(signal, item.tencentCode, now, holidays) ||
      Boolean(levels?.dataPausedReason && levels.watchId === item.id && levels.decisionRevision === item.decisionRevision);
  }

  /** 手动和定时简报共用同一时点的行情与决策有效性筛选。 */
  summarySnapshots({ scanned = null, radar = this.latestRadarSnapshot(), now = Date.now(), requireMarket = false, pausedTargets } = {}) {
    const market = this.latestMarketSnapshot();
    const payload = market?.payload;
    const signal = payload?.signal;
    const marketDate = payload?.marketDate;
    const settings = this.settings();
    const holidays = parseHolidays(settings.holidays);
    const settingsKey = decisionSettingsKey(settings);
    if (!marketDate || payload.quoteUnverified || signal?.levels?.quoteDate !== marketDate ||
        signal.levels.quoteObservedAt == null || !this.acceptsMarketSnapshotQuote(payload, now, holidays) ||
        !this.acceptsDecisionSettings(signal, settingsKey) || !this.acceptsSignalHistory(signal, 'sh000001', now, holidays)) {
      if (requireMarket) throw new AppError('暂无已核验的大盘快照，请刷新行情后重试', {
        status: 409, code: 'summary_market_unavailable'
      });
      return { market: null, signals: [], radar: null };
    }
    const targets = new Map(this.listWatchlist().filter(item => item.enabled && isTradableSymbol(item)).map(item => [item.secid, item]));
    const keys = scanned == null ? targets.keys() : new Set(scanned.filter(Boolean).map(signal => signal.targetKey));
    const candidates = [...keys].map(key => this.getLatestSnapshot(key));
    const signals = candidates.filter(signal => {
      const item = targets.get(signal?.targetKey);
      const levels = signal?.levels;
      return item && !pausedTargets?.has(item.secid) && levels?.watchId === item.id && levels.decisionRevision === item.decisionRevision &&
        levels.quoteDate === marketDate && levels.quoteObservedAt != null &&
        this.acceptsSignalQuote(signal, now, holidays) &&
        this.acceptsDecisionSettings(signal, settingsKey) &&
        this.acceptsSignalHistory(signal, item.tencentCode, now, holidays);
    });
    const currentRadar = currentRadarSnapshot(radar, this, now, holidays);
    const leaders = currentRadar?.all.filter(item => item.quoteDate === marketDate).slice(0, 5);
    return { market, signals, radar: leaders?.length ? { ...currentRadar, leaders } : null };
  }

  acceptsDecisionSettings(signal, settingsKey) {
    const key = signal?.levels?.decisionSettingsKey;
    return Boolean(settingsKey) && key === settingsKey;
  }

  /** 实际发送时重新核对行情时效，复核和摘要等待期间的报价也可能过期。 */
  acceptsSignalQuote(signal, now = Date.now(), holidays = parseHolidays(this.settings().holidays), { allowLegacyObservation = false } = {}) {
    const levels = signal?.levels;
    if (levels?.quoteUnverified || levels?.quoteTradePending || levels?.positionQuotePending || levels?.dataPausedReason) return false;
    const dependencies = levels?.quoteDependencies ?? levels?.marketQuoteDependencies ?? [];
    if (!quoteDependenciesCurrent(dependencies, now, holidays)) return false;
    if (allowLegacyObservation && levels?.quoteObservedAt == null) return Number.isFinite(signal.price) && signal.price > 0;
    return isMarketQuoteCurrent({ ...levels, price: signal.price }, now, holidays);
  }

  /** 旧快照按原始指数和广度凭证重建依赖，新快照使用计算时保存的依赖。 */
  acceptsMarketSnapshotQuote(payload, now, holidays) {
    return this.acceptsSignalQuote(payload.signal, now, holidays) &&
      (payload.signal.levels?.quoteDependencies != null ||
        quoteDependenciesCurrent(marketSnapshotDependencies(payload), now, holidays));
  }

  /** 实时判断要求日 K 版本一致，并覆盖当前日历规定的最近收盘。 */
  acceptsSignalHistory(signal, symbol, now = Date.now(), holidays = parseHolidays(this.settings().holidays), options = {}) {
    const levels = signal?.levels;
    if (levels?.activeStrategy === 'atr_vol_trend' && signal.targetKey && this.chandelierUnverifiedDate(this.findWatchBySecid(signal.targetKey),
      latestCompletedTradingDate(now, holidays), holidays)) return false;
    if (levels?.activeStrategy === 'atr_vol_trend' && !isChandelierExitSignal(signal) &&
        !this.acceptsStyleSignalHistory(signal.targetKey, levels, now, holidays, options)) return false;
    if (levels?.benchmarkHistoryRevision != null && !this.acceptsMarketHistoryRevision('sh000001',
      levels.benchmarkHistoryRevision, levels.benchmarkHistoryLastDate, now, holidays, options)) return false;
    return this.acceptsMarketHistoryRevision(symbol, levels?.marketHistoryRevision, levels?.marketHistoryLastDate, now, holidays, options);
  }

  /** 需要风格数据的策略只接受当前有双源凭证的实际生效基准。 */
  acceptsStyleSignalHistory(targetKey, levels, now, holidays, { allowAdvancedLastDate = false } = {}) {
    const styleCode = levels.effectiveStyleBenchmarkCode;
    if (!this.acceptsMarketHistoryRevision(styleCode, levels.styleBenchmarkHistoryRevision,
      levels.styleBenchmarkLastDate, now, holidays, { requireDualSource: true, allowAdvancedLastDate })) return false;
    if (allowAdvancedLastDate) return true;
    const watch = targetKey && this.findWatchBySecid(targetKey);
    if (!watch) return true;
    const current = currentStyleBenchmark(watch, watch.benchmarkCode,
      latestCompletedTradingDate(now, holidays), code => this.readMarketHistory(code));
    return current?.effectiveStyleBenchmarkCode === styleCode;
  }

  acceptsMarketHistoryRevision(symbol, revision, lastDate, now, holidays, { allowAdvancedLastDate = false } = {}) {
    if (!symbol || !Number.isInteger(revision) || !lastDate) return false;
    const history = this.currentHistoryProof(symbol, now, holidays, allowAdvancedLastDate);
    if (!history || history.revision !== revision || lastDate < history.requiredDate) return false;
    return allowAdvancedLastDate ? history.lastDate >= lastDate : history.lastDate === lastDate;
  }

  /** 消费时重验定稿与价格争议，同时提供回测实际窗口版本，避免反复加载整段 K 线。 */
  currentHistoryProof(symbol, now, holidays, allowAdvancedLastDate = false, disputes) {
    const history = this.db.prepare(`SELECT valid, sourceDomain, json_extract(snapshot, '$.priceRevision') AS revision,
      json_extract(snapshot, '$.kind') AS kind, json_extract(snapshot, '$.raw[0].date') AS rawStart,
      COALESCE(json_extract(snapshot, '$.coverageRevision'),0) AS coverageRevision,
      COALESCE(json_extract(snapshot, '$.verifiedSegments[0].raw[0].date'), json_extract(snapshot, '$.raw[0].date')) AS firstDate,
      json_extract(snapshot, '$.finalizedDate') AS finalizedDate,
      json_extract(snapshot, '$.proofCalendar') AS proofCalendar,
      json_type(snapshot, '$.finalizedVendors') AS proofType,
      (SELECT COUNT(DISTINCT value) FROM json_each(snapshot, '$.finalizedVendors') WHERE type='text' AND value <> '') AS proofCount,
      json_extract(snapshot, '$.raw[#-1].date') AS lastDate
      FROM market_daily_history WHERE symbol=?`).get(symbol);
    const requiredDate = latestCompletedTradingDate(now, holidays);
    if (!history?.valid || (this.activeSourceDomain && history.sourceDomain !== this.activeSourceDomain)) return null;
    if (this.#priceCheckPending(symbol, history.sourceDomain, history.firstDate)) {
      disputes?.add(symbol);
      return null;
    }
    if (!Number.isInteger(history.revision) ||
        !(allowAdvancedLastDate ? history.lastDate >= requiredDate : history.lastDate === requiredDate) ||
        history.finalizedDate !== history.lastDate || history.proofType !== 'array' ||
        history.proofCalendar !== historyCalendarKey(holidays) || history.proofCount < 2) return null;
    return { ...history, requiredDate, publication: this.#historyPublications.get(symbol) ?? 0,
      version: historyWindowVersion(history.kind, history.revision, history.rawStart,
      history.lastDate, history.coverageRevision) };
  }

  recentSignals({ targetKey = '', action = '', limit = 80 } = {}) {
    const filters = [];
    const params = [];
    if (targetKey) { filters.push('targetKey=?'); params.push(targetKey); }
    if (action) { filters.push('action=?'); params.push(action); }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : '';
    return this.db.prepare(`SELECT * FROM signals ${where} ORDER BY capturedAt DESC, rowid DESC LIMIT ?`)
      .all(...params, limit)
      .map(parseSignal);
  }

  /** 旧版聚合记录无通道证明，保留原记录并让各通道各自建立送达状态。 */
  #migrateAlertChannels() {
    if (this.db.prepare('PRAGMA table_info(alert_state)').all().some(column => column.name === 'channel')) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec(`ALTER TABLE alert_state RENAME TO alert_state_previous;
        ${alertStateSchema}
        INSERT INTO alert_state (targetKey, lastAction, lastScore, lastSeenScore, lastAlertedAt, lastAlertAction,
          failCount, retryAfter, seenHoldSinceAlert)
        SELECT targetKey, lastAction, lastScore, lastSeenScore, lastAlertedAt, lastAlertAction,
          failCount, retryAfter, seenHoldSinceAlert FROM alert_state_previous;
        DROP TABLE alert_state_previous;`);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** 按通道读取状态，自动推送只继承属于当前持仓的记录。 */
  getAlertState(targetKey, channel = '', positionKey) {
    const state = this.db.prepare('SELECT * FROM alert_state WHERE targetKey=? AND channel=?').get(targetKey, channel);
    return state && (positionKey === undefined || state.positionKey === positionKey) ? state : null;
  }

  saveAlertState({
    targetKey, channel = '', positionKey = '', lastAction, lastScore, lastSeenScore = lastScore,
    lastAlertedAt = 0, lastAlertAction = '', lastAlertSignalId = '', failCount = 0, retryAfter = 0, seenHoldSinceAlert = 0
  }) {
    this.db.prepare(`
      INSERT INTO alert_state (targetKey, channel, positionKey, lastAction, lastScore, lastSeenScore, lastAlertedAt, lastAlertAction,
        lastAlertSignalId, failCount, retryAfter, seenHoldSinceAlert)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(targetKey, channel) DO UPDATE SET
        positionKey=excluded.positionKey,
        lastAction=excluded.lastAction,
        lastScore=excluded.lastScore,
        lastSeenScore=excluded.lastSeenScore,
        lastAlertedAt=excluded.lastAlertedAt,
        lastAlertAction=excluded.lastAlertAction,
        lastAlertSignalId=excluded.lastAlertSignalId,
        failCount=excluded.failCount,
        retryAfter=excluded.retryAfter,
        seenHoldSinceAlert=excluded.seenHoldSinceAlert
    `).run(targetKey, channel, positionKey, lastAction, lastScore, lastSeenScore, lastAlertedAt, lastAlertAction,
      lastAlertSignalId, failCount, retryAfter, seenHoldSinceAlert ? 1 : 0);
  }

  recordObservedAction(targetKey, action, score, channel = '', positionKey = '') {
    const prev = this.getAlertState(targetKey, channel, positionKey);
    // 冷却期间只要曾回落到 hold，就持久化置位 seenHoldSinceAlert=1，直到下次成功发出提醒才清零
    const seenHold = action === 'hold' ? 1 : (prev?.seenHoldSinceAlert ? 1 : 0);
    this.saveAlertState({
      targetKey,
      channel,
      positionKey,
      lastAction: action,
      lastScore: prev ? prev.lastScore : score,
      lastSeenScore: score,
      lastAlertedAt: prev ? prev.lastAlertedAt : 0,
      lastAlertAction: prev ? prev.lastAlertAction : '',
      lastAlertSignalId: prev?.lastAlertSignalId ?? '',
      failCount: prev ? prev.failCount : 0,
      retryAfter: prev ? prev.retryAfter : 0,
      seenHoldSinceAlert: seenHold
    });
  }

  resetAlertFailures() {
    this.alertFailureRevision = (this.alertFailureRevision ?? 0) + 1;
    this.db.prepare('UPDATE alert_state SET failCount=0, retryAfter=0').run();
  }

  logEmail({ kind, channel = 'smtp', targetKey = null, recipient, subject, status, error = '' }) {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO email_logs (id, sentAt, kind, channel, targetKey, recipient, subject, status, error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, new Date().toISOString(), kind, channel, targetKey, recipient, subject, status, error);
    return id;
  }

  recentEmailLogs(limit = 50) {
    return this.db.prepare('SELECT * FROM email_logs ORDER BY sentAt DESC, rowid DESC LIMIT ?').all(limit);
  }

  /** 按类型、事件键与通道查全表真实成功回执（不受 recentEmailLogs 50 条截断限制）。 */
  hasDeliveredEmailLog({ kind, targetKey, channel }) {
    if (!kind || !targetKey || !channel) return false;
    const row = this.db.prepare(
      "SELECT 1 FROM email_logs WHERE kind = ? AND targetKey = ? AND channel = ? AND status = 'sent' LIMIT 1"
    ).get(kind, targetKey, channel);
    return Boolean(row);
  }

  listPlans() {
    return this.db.prepare('SELECT * FROM plans ORDER BY id').all();
  }

  plan(id, { optional = false } = {}) {
    const plan = this.db.prepare('SELECT * FROM plans WHERE id=?').get(id);
    return optional ? plan ?? null : mustFind(plan, '定时任务');
  }

  savePlan({ id = randomUUID(), label, jobType = 'summary_email', cronExpression, enabled = true }) {
    const nextAt = enabled ? nextCronTime(cronExpression, Date.now()) : null;
    this.db.prepare(`
      INSERT INTO plans (id, label, jobType, cronExpression, enabled, nextAt)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label=excluded.label, jobType=excluded.jobType, cronExpression=excluded.cronExpression,
        enabled=excluded.enabled, nextAt=excluded.nextAt
    `).run(id, label, jobType, cronExpression, enabled ? 1 : 0, nextAt);
    return this.plan(id);
  }

  duePlans(nowMs = Date.now()) {
    return this.db.prepare('SELECT * FROM plans WHERE enabled=1 AND nextAt IS NOT NULL AND nextAt <= ? ORDER BY nextAt').all(nowMs);
  }

  /** 领取计划时推进下次执行时间，版本已变化则由新配置负责。 */
  startPlanRun(plan, nextAt) {
    return this.db.prepare(`
      UPDATE plans SET lastRunAt=?, lastStatus='running', lastMessage=?, nextAt=?
      WHERE id=? AND cronExpression=? AND enabled=? AND nextAt IS ?
    `).run(new Date().toISOString(), '正在生成汇总简报与主线雷达…', nextAt,
      plan.id, plan.cronExpression, plan.enabled, plan.nextAt).changes > 0;
  }

  markPlanRun(id, { status, message }) {
    this.db.prepare('UPDATE plans SET lastStatus=?, lastMessage=? WHERE id=?').run(status, message, id);
  }

  deletePlan(id) {
    this.plan(id);
    this.db.prepare('DELETE FROM plans WHERE id=?').run(id);
    return { id };
  }

  /** 换价格口径时清理旧版归档。新库没有这张表。 */
  #invalidateLegacyMinuteArchive(secid) {
    const table = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intraday_bars'").get();
    if (table) this.db.prepare('DELETE FROM intraday_bars WHERE secid=?').run(secid);
  }

  close() {
    this.db.close();
  }
}

/** 所有自选修改在 SQLite 同步读写前校验页面读取的版本。 */
function checkWatchRevision(item, expected) {
  if (expected !== undefined && item?.decisionRevision !== expected) throw watchRevisionChanged();
}

function watchRevisionChanged() {
  return new AppError('自选或持仓已被更新，请重新打开表单后再保存', { status: 409, code: 'watch_revision_changed' });
}
/** 附带持仓字段的编辑与快捷状态转换使用同一套默认值。 */
function resolveWatchPosition(previous, patch, now, { recordSale = false } = {}) {
  const positionStatus = patch.positionStatus ?? previous?.positionStatus ?? 'flat';
  const hasOpenedPosition = Number(Boolean(previous?.hasOpenedPosition) || positionStatus !== 'flat');
  const holding = positionStatus === 'holding';
  const continuing = holding && previous?.positionStatus === 'holding';
  const clearing = patch.positionStatus === 'flat';
  const selling = positionStatus === 'sold_watch' &&
    (recordSale || previous?.positionStatus !== 'sold_watch' || (patch.lastSellPrice != null && patch.lastSellPrice !== previous.lastSellPrice));
  const costPrice = !holding ? null : patch.costPrice !== undefined ? patch.costPrice : continuing ? previous.costPrice ?? null : null;
  const holdingShares = !holding ? null : patch.holdingShares !== undefined ? patch.holdingShares : continuing ? previous.holdingShares ?? null : null;
  const positionOpenedAt = holding ? (patch.positionOpenedAt ?? (continuing ? previous.positionOpenedAt : null) ?? now) : null;
  const samePosition = continuing && (!previous.positionOpenedAt || previous.positionOpenedAt === positionOpenedAt);
  const priorPeak = patch.peakPrice !== undefined ? patch.peakPrice : samePosition ? previous.peakPrice : null;
  const peakPrice = holding ? Math.max(priorPeak ?? 0, costPrice ?? 0) || null : null;
  const peakEdited = patch.peakPrice !== undefined && (!samePosition || patch.peakPrice !== previous.peakPrice);
  const manualPeakPrice = !holding || patch.confirmCurrentBasis ? null
    : peakEdited ? patch.peakPrice : samePosition ? previous.manualPeakPrice ?? null : null;
  const trimmedOnce = holding && (patch.trimmedOnce ?? (continuing && previous.trimmedOnce)) ? 1 : 0;
  const lastSellPrice = clearing ? null : patch.lastSellPrice !== undefined ? patch.lastSellPrice : previous?.lastSellPrice ?? null;
  const lastSellAt = clearing ? null : patch.lastSellAt !== undefined ? patch.lastSellAt : selling ? now : previous?.lastSellAt ?? null;
  const lock = positionShareLock(previous, { holding, samePosition, holdingShares, positionOpenedAt, basisReset: patch.confirmCurrentBasis }, now);
  return { positionStatus, hasOpenedPosition, costPrice, holdingShares, ...lock, peakPrice, manualPeakPrice, positionOpenedAt, trimmedOnce, lastSellPrice, lastSellAt };
}

/** 加仓增加当日锁定数，减仓先扣可卖数。未知股数的变更保留待核验状态。 */
function positionShareLock(previous, { holding, samePosition, holdingShares, positionOpenedAt, basisReset }, now) {
  if (!holding) return { lockedShares: null, lockedSharesDate: null };
  if (!samePosition) return { lockedShares: holdingShares, lockedSharesDate: toShanghaiDateStr(positionOpenedAt) };
  const oldShares = previous.holdingShares ?? null;
  if (holdingShares === oldShares) {
    return { lockedShares: previous.lockedShares ?? null, lockedSharesDate: previous.lockedSharesDate ?? null };
  }
  const today = toShanghaiDateStr(now);
  const priorLocked = previous.lockedSharesDate === today ? previous.lockedShares
    : toShanghaiDateStr(positionOpenedAt) === today ? oldShares : 0;
  if (basisReset) return { lockedShares: priorLocked === 0 ? 0 : null, lockedSharesDate: today };
  const lockedShares = oldShares == null || holdingShares == null || priorLocked == null ? null
    : Math.min(holdingShares, priorLocked + Math.max(0, holdingShares - oldShares));
  return { lockedShares, lockedSharesDate: today };
}

function mergeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validRetention = Number.isInteger(src.intradayMinuteRetentionDays) &&
    src.intradayMinuteRetentionDays >= 30 && src.intradayMinuteRetentionDays <= 1095;
  const srcPush = src.push && typeof src.push === 'object' ? src.push : {};
  const marketMode = ['direct', 'sandbox', 'hybrid', 'gateway'].includes(src.marketMode)
    ? src.marketMode
    : DEFAULT_SETTINGS.marketMode;
  const srcCosts = src.tradingCosts && typeof src.tradingCosts === 'object' ? src.tradingCosts : {};
  const validNum = (v, min, max, fallback) => {
    const n = typeof v === 'number' || (typeof v === 'string' && v.trim()) ? Number(v) : NaN;
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    ...DEFAULT_SETTINGS,
    ...src,
    ...intradaySettings(src),
    intradayMinuteRetentionDays: validRetention ? src.intradayMinuteRetentionDays : DEFAULT_SETTINGS.intradayMinuteRetentionDays,
    intradayRetentionConfirmed: validRetention && src.intradayRetentionConfirmed === true,
    marketMode,
    dataEngine: DATA_ENGINES.includes(src.dataEngine) ? src.dataEngine : DEFAULT_SETTINGS.dataEngine,
    tradingCosts: {
      commissionRate: validNum(srcCosts.commissionRate, 0, 0.01, DEFAULT_SETTINGS.tradingCosts.commissionRate),
      minCommission: validNum(srcCosts.minCommission, 0, 50, DEFAULT_SETTINGS.tradingCosts.minCommission),
      slippageRate: validNum(srcCosts.slippageRate, 0, 0.03, DEFAULT_SETTINGS.tradingCosts.slippageRate)
    },
    smtp: { ...DEFAULT_SETTINGS.smtp, ...(src.smtp || {}) },
    push: {
      bark: { ...DEFAULT_SETTINGS.push.bark, ...(srcPush.bark || {}) },
      wxpusher: { ...DEFAULT_SETTINGS.push.wxpusher, ...(srcPush.wxpusher || {}) },
      pushplus: { ...DEFAULT_SETTINGS.push.pushplus, ...(srcPush.pushplus || {}) },
      serverchan: { ...DEFAULT_SETTINGS.push.serverchan, ...(srcPush.serverchan || {}) }
    },
    llm: { ...DEFAULT_SETTINGS.llm, ...(src.llm || {}),
      triggerOnAlert: src.llm?.triggerOnAlert === true,
      timeoutSeconds: Math.trunc(validNum(src.llm?.timeoutSeconds, 5, 120, DEFAULT_SETTINGS.llm.timeoutSeconds)) },
    dailyReview: {
      enabled: Boolean(src.dailyReview?.enabled),
      scheduleTime: reviewScheduleMinutes(src.dailyReview?.scheduleTime) != null ? src.dailyReview.scheduleTime : DEFAULT_REVIEW_TIME,
      model: typeof src.dailyReview?.model === 'string' ? src.dailyReview.model.trim() : '',
      includeExactAmounts: src.dailyReview?.includeExactAmounts === true,
      timeoutSeconds: Math.trunc(validNum(src.dailyReview?.timeoutSeconds, 30, 300, DEFAULT_SETTINGS.dailyReview.timeoutSeconds)),
      autoPush: src.dailyReview?.autoPush !== false
    },
    hithink: {
      enabled: src.hithink?.enabled === true,
      baseUrl: typeof src.hithink?.baseUrl === 'string' && src.hithink.baseUrl.trim()
        ? src.hithink.baseUrl.trim().replace(/\/+$/, '') : DEFAULT_SETTINGS.hithink.baseUrl,
      apiKey: typeof src.hithink?.apiKey === 'string' ? src.hithink.apiKey.trim() : '',
      timeoutSeconds: Math.trunc(validNum(src.hithink?.timeoutSeconds, 5, 30, DEFAULT_SETTINGS.hithink.timeoutSeconds))
    }
  };
}

function safeJsonParse(raw) {
  try { return JSON.parse(raw); } catch { return {}; }
}

/** 历史与实时快照共用信号字段与 JSON 编码。 */
function serializeSignalFields(signal) {
  return [
    signal.targetName, signal.targetKind, signal.capturedAt,
    signal.price ?? null, signal.pctChange ?? null, signal.score,
    signal.action, signal.actionLabel, signal.confidence,
    JSON.stringify(signal.dimensions), JSON.stringify(signal.reasons), JSON.stringify(signal.risks),
    JSON.stringify(signal.levels || {}), signal.llmReview ? JSON.stringify(signal.llmReview) : null,
    signal.emailed ? 1 : 0, signal.emailStatus || '',
    signal.shortTerm ? JSON.stringify(signal.shortTerm) : null
  ];
}

function signalEvaluation(row) {
  const currentEvaluation = row.evaluationVersion === SIGNAL_EVALUATION_VERSION;
  return {
    evalRet1d: currentEvaluation ? row.evalRet1d : null,
    evalRet3d: currentEvaluation ? row.evalRet3d : null,
    evalRet5d: currentEvaluation ? row.evalRet5d : null,
    evaluationEvidence: currentEvaluation && row.evaluationEvidence ? JSON.parse(row.evaluationEvidence) : null,
    evaluatedAt: currentEvaluation ? row.evaluatedAt : null,
  };
}

function parseSignal(row) {
  return {
    ...row,
    ...signalEvaluation(row),
    emailed: Boolean(row.emailed),
    dimensions: JSON.parse(row.dimensions),
    reasons: JSON.parse(row.reasons),
    risks: JSON.parse(row.risks),
    levels: JSON.parse(row.levels || '{}'),
    llmReview: row.llmReview ? JSON.parse(row.llmReview) : null,
    shortTerm: row.shortTerm ? JSON.parse(row.shortTerm) : null
  };
}

function parseSnapshotRow(row) {
  return {
    ...parseSignal(row),
    id: row.signalId
  };
}
