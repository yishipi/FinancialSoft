import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createServer } from 'node:net';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { normalizeSymbol, isTradableSymbol } from '../src/input.js';
import { MarketGatewayManager } from '../src/market/gatewayManager.js';
import { CORE_INDEX_SECIDS, SandboxMarketCollector } from '../src/marketData.js';
import { priceTick } from '../src/priceBasis.js';
import { FinancialStore } from '../src/store.js';
import { expectedTradingDates, getShanghaiTime, isMarketQuoteCurrent, isQuoteTradePending, latestCompletedTradingDate, parseHolidays } from '../src/tradingClock.js';

const run = promisify(execFile);
const defaultOutput = join(tmpdir(), 'finsoft-market-shadow');
const defaultSymbols = ['SH000001', 'SZ000001', 'SH510300'];
const reportVersion = 2;
const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));

function timeWindow(ms, holidays) {
  const { dateStr, minutesOfDay: minute } = getShanghaiTime(ms);
  if (!expectedTradingDates(dateStr, dateStr, holidays).length) return null;
  if ((minute >= 570 && minute <= 690) || (minute >= 780 && minute < 897)) return 'intraday';
  if (minute >= 905) return 'finalized';
  return null;
}

function verifiedLegacyQuote(quote, symbol, now, holidays) {
  if (!quote) return null;
  const name = quote.name?.trim();
  const status = !isMarketQuoteCurrent(quote, now, holidays) ? 'stale'
    : symbol.kind !== 'index' && !isTradableSymbol({ ...symbol, name }) ? 'restricted'
    : symbol.kind !== 'index' && (!name || name === symbol.code || quote.nameVerified === false) ? 'unverified_name'
    : isQuoteTradePending(quote) ? 'awaiting_trade' : 'current';
  return {
    market: symbol.market, code: quote.code, name,
    vendor: quote.upstreamVendor || quote.source?.split('-')[0] || null,
    date: quote.quoteDate, observedAt: quote.quoteObservedAt, price: quote.price,
    volume: quote.volume, status
  };
}

function selectBar(bar) {
  if (!bar) return null;
  const { date, open, high, low, close, volume, volumeConflict } = bar;
  return { date, open, high, low, close, volume, volumeConflict };
}

function tradeState(bar) {
  if (bar.volumeConflict) return 'conflict';
  if (Number.isFinite(bar.volume) && bar.volume > 0) return 'traded';
  return bar.volume === 0 ? 'halted' : 'unknown';
}

/** 用隔离的内存数据库运行旧组合采集，保留它实际放行或暂停的结果。 */
async function legacyView(collector, store, symbol, limit, holidays) {
  let initial;
  let result;
  let error;
  try {
    initial = await collector.fetchQuoteWithFallback(null, symbol.secid, symbol.tencentCode, '');
    result = await collector.collectDailyView(symbol, limit, initial);
  } catch (cause) {
    error = cause.code || 'data_unavailable';
  }
  const now = Date.now();
  const quote = verifiedLegacyQuote(result?.quote || initial, symbol, now, holidays);
  const history = store.readMarketHistory(symbol.tencentCode);
  const tail = history?.raw?.at(-1);
  const aligned = Boolean(result?.aligned && quote?.status === 'current' && tail?.date === latestCompletedTradingDate(now, holidays));
  return {
    capturedAt: now, quote, aligned, pause: aligned ? null : error || (quote?.status !== 'current' ? quote?.status || 'quote_unavailable' : 'history_unconfirmed'),
    final: selectBar(tail), adjusted: selectBar(history?.adjusted?.at(-1)), historySource: history?.sources?.[0] || null,
    adjustedSource: history?.sources?.[1] || null,
    finalProof: history?.finalizedDate === tail?.date ? history?.finalizedVendors || [] : [],
    windows: history?.valid ? { raw: history.raw.slice(-limit).map(selectBar), adjusted: history.adjusted.slice(-limit).map(selectBar) } : null,
    lastViewBar: selectBar(result?.bars?.at(-1))
  };
}

function rustView(observation) {
  if (!observation) return null;
  const quote = observation.quote;
  return {
    capturedAt: observation.capturedAt, quote: quote && {
      market: quote.instrument.market, code: quote.instrument.code, name: quote.name, date: quote.quoteDate,
      vendor: quote.vendor, observedAt: quote.observedAt, price: quote.price, volume: quote.volume, status: observation.quoteStatus
    },
    aligned: Boolean(observation.alignedPrices && !observation.pause), pause: observation.pause,
    final: selectBar(observation.history?.raw?.at(-1)), adjusted: selectBar(observation.history?.adjusted?.at(-1)),
    historySource: observation.history?.rawVendor ?? null, adjustedSource: observation.history?.adjustedVendor ?? null,
    lastViewBar: observation.alignedPrices, finalProof: observation.history?.finalProof || [],
    windows: observation.history ? { raw: observation.history.raw.map(selectBar), adjusted: observation.history.adjusted.map(selectBar) } : null,
    historyVersion: observation.historyVersion, historyRevision: observation.history?.revision,
    historyDisputes: observation.historyDisputes,
    sourceIssues: observation.sourceIssues, verificationUrl: observation.verificationUrl
  };
}

/** 争议时保留最后定稿窗口，下轮继续核验这些交易日。 */
export function carryCheckpoints(previous, observations) {
  const checkpoints = { ...previous };
  for (const observation of observations) {
    if (!observation) continue;
    const { history, historyVersion: version, historyDisputes: pending, instrument } = observation;
    const symbol = `${instrument.market.toLowerCase()}${instrument.code}`;
    if (history && version) {
      checkpoints[symbol] = { version, raw: history.raw, adjusted: history.adjusted, finalProof: history.finalProof, pending };
    } else if (checkpoints[symbol] && pending) {
      checkpoints[symbol] = { ...checkpoints[symbol], pending };
    }
  }
  return checkpoints;
}

/** 不同时刻的成交价只比较日期和成交状态。同一时间的价格或定稿四价必须一致。 */
export function compareObservation(symbol, legacy, native, { now, holidays } = {}) {
  const differences = [];
  const observe = (field, before, after, important = true) => {
    if (before !== after) differences.push({ field, legacy: before ?? null, rust: after ?? null, important });
  };
  if (!legacy || !native) return { differences: [{ field: 'missing_observation', important: true }], comparable: false };
  observe('aligned', Boolean(legacy.aligned), Boolean(native.aligned));
  const tick = priceTick(symbol.kind);
  const price = (field, before, after) => {
    if (!(Number.isFinite(before) && Number.isFinite(after) && Math.abs(before - after) <= tick / 2 + 1e-8)) {
      observe(field, before, after);
    }
  };
  const quote = legacy.quote;
  const current = native.quote;
  const usableAtDelivery = observation => observation?.status === 'current' && isMarketQuoteCurrent({
    price: observation.price, quoteDate: observation.date, quoteObservedAt: observation.observedAt
  }, now, holidays);
  const legacyCurrent = now === undefined || usableAtDelivery(quote);
  const nativeCurrent = now === undefined || usableAtDelivery(current);
  if (legacy.aligned && native.aligned && (!legacyCurrent || !nativeCurrent)) {
    differences.push({ field: 'quote.currentAtDelivery', legacy: legacyCurrent, rust: nativeCurrent,
      important: true, ...(!legacyCurrent && !nativeCurrent ? { kind: 'unavailable' } : {}) });
  }
  observe('quote.status', quote?.status, current?.status);
  if (quote && current) {
    observe('quote.market', quote.market, current.market);
    observe('quote.code', quote.code, current.code);
    observe('quote.date', quote.date, current.date);
    observe('quote.vendor', quote.vendor, current.vendor, false);
    observe('quote.observedAt', quote.observedAt, current.observedAt, false);
    if (quote.observedAt === current.observedAt) price('quote.price', quote.price, current.price);
    if (Number.isFinite(quote.volume) && Number.isFinite(current.volume)) {
      observe('quote.traded', quote.volume > 0, current.volume > 0);
    }
  }
  for (const key of ['final', 'adjusted']) {
    const before = legacy[key], after = native[key];
    observe(`${key}.date`, before?.date, after?.date);
    if (before && after && before.date === after.date) {
      for (const field of ['open', 'high', 'low', 'close']) price(`${key}.${field}`, before[field], after[field]);
      if (key === 'final') observe(`${key}.tradeState`, tradeState(before), tradeState(after));
    }
  }
  if (legacy.windows || native.windows) {
    for (const mode of ['raw', 'adjusted']) {
      const before = legacy.windows?.[mode] || [], after = native.windows?.[mode] || [];
      const dated = new Map(after.map(bar => [bar.date, bar]));
      const missing = before.filter(bar => !dated.has(bar.date)).map(bar => bar.date);
      const dates = new Set(before.map(bar => bar.date));
      const extra = after.filter(bar => !dates.has(bar.date)).map(bar => bar.date);
      const changed = before.filter(bar => {
        const next = dated.get(bar.date);
        return next && ['open', 'high', 'low', 'close'].some(field =>
          !Number.isFinite(bar[field]) || !Number.isFinite(next[field]) || Math.abs(bar[field] - next[field]) > tick / 2 + 1e-8);
      }).map(bar => bar.date);
      if (missing.length || extra.length || changed.length) {
        differences.push({ field: `history.${mode}Window`, missing, extra, changed, important: true });
      }
      if (mode === 'raw') {
        const changedStates = before.flatMap(bar => {
          const next = dated.get(bar.date);
          return next && tradeState(bar) !== tradeState(next)
            ? [{ date: bar.date, legacy: tradeState(bar), rust: tradeState(next) }] : [];
        });
        if (changedStates.length) differences.push({ field: 'history.rawTradeState', changed: changedStates, important: true });
      }
    }
  }
  observe('history.source', legacy.historySource, native.historySource, false);
  observe('history.adjustedSource', legacy.adjustedSource, native.adjustedSource, false);
  observe('history.proof', [...new Set(legacy.finalProof)].sort().join(','), [...new Set(native.finalProof)].sort().join(','), false);
  observe('pause', legacy.pause, native.pause, Boolean(legacy.aligned || native.aligned));
  return {
    differences,
    comparable: legacy.aligned && native.aligned && legacyCurrent && nativeCurrent && new Set(legacy.finalProof).size >= 2 &&
      new Set(native.finalProof).size >= 2 && !differences.some(row => row.important)
  };
}

/** 只统计两条采集路径都通过且同一交易日含盘中和盘后样本的连续区间。 */
export function summarizeReports(reports, holidays) {
  const sessions = new Map();
  const unqualified = [];
  const versioned = report => report.schemaVersion === reportVersion && report.rustBuild && report.legacyBuild && report.reviewBuild;
  const scopeOf = report => JSON.stringify([report.symbols?.slice().sort(), report.limit, report.holidays?.slice().sort(),
    report.rustBuild, report.legacyBuild, report.reviewBuild, Boolean(report.auxiliary)]);
  const reference = reports.findLast(report => versioned(report) && report.symbols?.length && report.window);
  const acceptedScope = reference && scopeOf(reference);
  const unresolved = [];
  for (const report of reports) {
    const sameScope = versioned(report) && acceptedScope && scopeOf(report) === acceptedScope;
    const divergences = sameScope && report.window && report.rows?.filter(row =>
      row.differences?.some(diff => diff.important && diff.kind !== 'unavailable'));
    const auxiliaryDifferences = sameScope && report.window && report.auxiliary?.differences?.filter(row => row.important && row.kind !== 'unavailable');
    if (divergences?.length || auxiliaryDifferences?.length) unresolved.push({
      date: report.date, window: report.window, symbols: divergences?.map(row => row.symbol) || [],
      auxiliary: auxiliaryDifferences?.map(row => row.field) || []
    });
    if (!sameScope || !report.window || report.holidays?.slice().sort().join() !== holidays.slice().sort().join() || !report.rows?.length ||
        report.rows.length !== report.symbols.length || !report.rows.every(row => row.comparable) ||
        (report.auxiliary && (!report.auxiliary.comparable || report.auxiliary.breadthEvidenceVerified !== true))) {
      unqualified.push({ date: report.date, window: report.window, capturedAt: report.capturedAt });
      continue;
    }
    if (!sessions.has(report.date)) sessions.set(report.date, new Set());
    sessions.get(report.date).add(report.window);
  }
  const days = [...sessions.keys()].sort();
  let run = [];
  let longest = [];
  if (days.length) {
    for (const day of expectedTradingDates(days[0], days.at(-1), holidays)) {
      const captured = sessions.get(day);
      run = captured?.has('intraday') && captured.has('finalized') ? [...run, day] : [];
      if (run.length >= longest.length) longest = run;
    }
  }
  return { required: 5, passed: longest.length >= 5 && unresolved.length === 0, longest,
    days: Object.fromEntries(days.map(day => [day,[...sessions.get(day)]])), unresolved, unqualified };
}

function projectFlow(flow, now, holidays) {
  if (!Number.isFinite(flow?.mainNetInflow)) return null;
  const observedAt = flow.quoteObservedAt ?? flow.observedAt;
  const date = flow.quoteDate;
  return isMarketQuoteCurrent({ price: 1, quoteObservedAt: observedAt, quoteDate: date, quoteUnverified: flow.quoteUnverified }, now, holidays)
    ? { date, observedAt, amount: flow.mainNetInflow, evidence: flow.evidence } : null;
}

/** 只在身份、分钟和金额全部对应时，用原始响应解释金额差异。 */
function checkedFlowRow(flow, secid, now) {
  const evidence = flow.evidence;
  if (!evidence || !secid || evidence.secid !== secid || !Number.isSafeInteger(evidence.receivedAt) || evidence.receivedAt > now ||
      typeof evidence.row !== 'string') return null;
  const [stamp, amount] = evidence.row.split(',');
  const match = /^(\d{4}-\d{2}-\d{2})[ T]((?:[01]\d|2[0-3]):[0-5]\d)(?::00)?$/.exec(stamp);
  if (!match || !amount?.trim() || Number(amount) !== flow.amount ||
      Date.parse(`${match[1]}T${match[2]}:00+08:00`) !== flow.observedAt) return null;
  return evidence;
}

const breadthFields = ['upCount', 'downCount', 'flatCount'];
const breadthMarkets = [['sh', '1.000001'], ['sz', '0.399001']];

function breadthObservations(old, current) {
  return breadthMarkets.map(([market, secid]) => ({ market, secid,
    legacy: old?.indices?.find(index => index.secid === secid)?.breadthQuote,
    rust: current?.breadth?.[market]
  }));
}

function normalizedBreadth(observation) {
  if (!observation) return null;
  const { price, quoteDate, quoteUnverified } = observation;
  const observedAt = observation.quoteObservedAt ?? observation.observedAt;
  return { price, quoteDate, observedAt, quoteUnverified, ...Object.fromEntries(breadthFields.map(key => [key, observation[key]])) };
}

function sameBreadth(a, b) {
  return a && b && ['price', 'quoteDate', 'observedAt', ...breadthFields].every(key => a[key] === b[key]);
}

/** 逐条核验原始选源和两种解析结果，原始差异不能掩盖算错。 */
function verifiedBreadth(observation, replay, secid, now, holidays) {
  const projection = normalizedBreadth(observation);
  const evidence = observation?.evidence;
  const row = evidence?.row;
  if (evidence?.provider !== 'eastmoney' || !Number.isSafeInteger(evidence.receivedAt) || evidence.receivedAt > now ||
      !row || `${row.f13}.${row.f12}` !== secid || !projection || !isMarketQuoteCurrent({
        ...projection, quoteObservedAt: projection.observedAt
      }, now, holidays)) return false;
  const rawTime = Number(row.f124);
  const counts = [row.f104, row.f105, row.f106].map(value =>
    (typeof value === 'number' || typeof value === 'string' && value.trim()) ? Number(value) : NaN);
  return Number(row.f2) === projection.price && (rawTime < 1e12 ? rawTime * 1000 : rawTime) === projection.observedAt &&
    counts.every((value, i) => Number.isSafeInteger(value) && value >= 0 && value === projection[breadthFields[i]]) &&
    counts.some(value => value > 0) && sameBreadth(projection, normalizedBreadth(replay?.python)) &&
    sameBreadth(projection, normalizedBreadth(replay?.rust));
}

/** 比较大盘和资金流的可用性，只有观测时间相同才比较盘中累计值。 */
export function compareAuxiliary(legacy, rust, symbols, now, holidays, breadthReplays = {}, window = timeWindow(now, holidays)) {
  const differences = [];
  const observe = (field, before, after, important = true, kind) => {
    if (before !== after) differences.push({ field, legacy: before ?? null, rust: after ?? null, important, ...(kind ? { kind } : {}) });
  };
  const old = legacy.overview;
  const current = rust.overview;
  const oldIndices = old?.indices || [];
  const newIndices = (current?.indices || []).map(index => index.quote);
  const getTime = quote => quote?.quoteObservedAt ?? quote?.observedAt;
  const currentQuote = quote => isMarketQuoteCurrent({
    price: quote?.price, quoteObservedAt: getTime(quote), quoteDate: quote?.quoteDate, quoteUnverified: quote?.quoteUnverified
  }, now, holidays);
  const oldReady = old?.quoteUnverified === false && !old.marketDataError &&
    currentQuote(oldIndices.find(quote => quote.secid === '1.000001'));
  const newReady = current?.benchmarkReady === true && currentQuote(newIndices.find(quote =>
    quote.instrument.market === 'SH' && quote.instrument.code === '000001'));
  observe('overview.benchmarkReady', oldReady, newReady);
  for (const secid of CORE_INDEX_SECIDS) {
    const stock = oldIndices.find(quote => quote.secid === secid);
    const rust = newIndices.find(quote => `${quote.instrument.market === 'SH' ? 1 : 0}.${quote.instrument.code}` === secid);
    const before = currentQuote(stock), after = currentQuote(rust);
    observe(`overview.${secid}.current`, before, after);
    if (!before && !after) differences.push({ field: `overview.${secid}.missing`, kind: 'unavailable', important: true });
    if (before && after && getTime(stock) === getTime(rust) && Math.abs(stock.price - rust.price) > 0.00500001) {
      observe(`overview.${secid}.price`, stock.price, rust.price);
    }
  }
  const markets = breadthObservations(old, current);
  let breadthEvidenceVerified = true;
  for (const { market, secid, legacy: a, rust: b } of markets) {
    const oldVerified = old?.breadth?.coverage?.[market] === true && verifiedBreadth(a, breadthReplays[market]?.legacy, secid, now, holidays);
    const newVerified = verifiedBreadth(b, breadthReplays[market]?.rust, secid, now, holidays);
    if (!oldVerified || !newVerified) {
      differences.push({ field: `breadth.${market}.evidence`, legacy: oldVerified, rust: newVerified,
        ...(!a && !b ? { kind: 'unavailable' } : {}), important: true });
      breadthEvidenceVerified = false;
      continue;
    }
    observe(`breadth.${market}.observedAt`, getTime(a), getTime(b), false);
    for (const field of breadthFields) {
      observe(`breadth.${market}.${field}`, a[field], b[field], window === 'finalized',
        window === 'finalized' ? 'finalized_disagreement' : 'sampling_difference');
    }
  }
  if (breadthEvidenceVerified) {
    for (const [chain, overview] of [['legacy', old], ['rust', current]]) {
      for (const field of breadthFields) {
        const sum = markets.reduce((value, observation) => value + observation[chain][field], 0);
        if (sum !== overview.breadth[field]) {
          differences.push({ field: `breadth.${chain}.${field}.total`, reported: overview.breadth[field], expected: sum, important: true });
          breadthEvidenceVerified = false;
        }
      }
    }
  }
  observe('overview.totalAmount.available', old?.totalAmount > 0, current?.totalAmount > 0);
  for (const symbol of symbols) {
    const code = symbol.tencentCode;
    if (symbol.kind === 'index') continue;
    const a = projectFlow(legacy.fundFlows?.[code], now, holidays);
    const b = projectFlow(rust.fundFlows?.[code]?.flow, now, holidays);
    observe(`fundFlow.${code}.available`, Boolean(a), Boolean(b));
    if (a && b) {
      observe(`fundFlow.${code}.date`, a.date, b.date);
      observe(`fundFlow.${code}.observedAt`, a.observedAt, b.observedAt, false);
      if (a.observedAt === b.observedAt && a.amount !== b.amount) {
        const legacyEvidence = checkedFlowRow(a, symbol.secid, now);
        const rustEvidence = checkedFlowRow(b, symbol.secid, now);
        differences.push({ field: `fundFlow.${code}.amount`, legacy: a.amount, rust: b.amount, important: true,
          ...(legacyEvidence && rustEvidence ? { kind: 'different_upstream_rows', legacyEvidence, rustEvidence } : {}) });
      }
    }
  }
  const comparable = oldReady && newReady && breadthEvidenceVerified && old?.totalAmount > 0 && current?.totalAmount > 0 &&
    !differences.some(row => row.important);
  return { legacy, rust, differences, comparable, breadthEvidenceVerified, breadthReplays };
}

function loopbackPort() {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(err => err ? fail(err) : done(port));
    });
  });
}

async function reportFiles(directory) {
  const files = await readdir(directory).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  return files.filter(file => /^\d{4}-\d{2}-\d{2}-\d+(?:-\d+)?\.json$/.test(file)).sort();
}

function readReport(directory, file) {
  return readFile(join(directory, file), 'utf8').then(JSON.parse);
}

/** 给同一验收批次绑定执行代码，防止换规则或旧链路后混算。 */
async function buildFingerprint(files) {
  const hash = createHash('sha256');
  for (const file of files.sort()) {
    hash.update(relative(repositoryRoot, file).replaceAll('\\', '/') + '\0');
    for await (const bytes of createReadStream(file)) hash.update(bytes);
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function legacyBuildFingerprint(gatewayDirectory) {
  const sourceFiles = async (directory, suffix) => (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && suffix.test(entry.name)).map(entry => join(entry.parentPath, entry.name));
  const [nodeFiles, pythonFiles] = await Promise.all([
    sourceFiles(join(repositoryRoot, 'src'), /\.js$/),
    sourceFiles(join(gatewayDirectory, 'app'), /\.(py|json)$/)
  ]);
  return buildFingerprint([...nodeFiles, ...pythonFiles, join(repositoryRoot, 'package.json'),
    join(repositoryRoot, 'package-lock.json'), join(gatewayDirectory, 'pyproject.toml')]);
}

function runJson(file, args, input, options) {
  const child = run(file, args, { windowsHide: true, maxBuffer: 8 * 1024 * 1024, ...options });
  child.child.stdin.on('error', () => child.child.kill());
  child.child.stdin.end(JSON.stringify(input));
  return child.then(({ stdout }) => JSON.parse(stdout));
}

/** 同一份现场原始行进入两个实际解析器，保留按市场和链路索引的结果。 */
async function replayBreadth(options, gateway, old, current) {
  const inputs = breadthObservations(old, current).flatMap(observation => ['legacy', 'rust'].flatMap(chain => {
    const evidence = observation[chain]?.evidence;
    return evidence?.row && Number.isSafeInteger(evidence.receivedAt) ? [{ market: observation.market, chain, evidence }] : [];
  }));
  if (!inputs.length) return {};
  const samples = inputs.map(({ evidence }) => evidence);
  const holidays = options.holidays.join(',');
  const [python, rust] = await Promise.allSettled([
    runJson(gateway.pythonBin, ['-m', 'app.shadow_replay'], { samples, holidays }, { cwd: gateway.gatewayDir, timeout: 15_000 }),
    runJson(options.binary, ['--replay-breadth-stdin', '--holidays', holidays], samples, { timeout: 15_000 })
  ]);
  const results = {};
  if (python.status === 'rejected' || rust.status === 'rejected') {
    results.errors = [python, rust].flatMap((result, index) => result.status === 'rejected'
      ? [{ parser: index ? 'rust' : 'python', message: result.reason.message }] : []);
  }
  for (const [i, { market, chain }] of inputs.entries()) {
    results[market] ??= {};
    results[market][chain] = { python: normalizedBreadth(python.value?.[i]), rust: normalizedBreadth(rust.value?.[i]) };
  }
  return results;
}

async function latestCheckpoints(options) {
  const sorted = values => values.slice().sort().join(',');
  const symbols = sorted(options.symbols.map(symbol => symbol.tencentCode));
  const holidays = sorted(options.holidays);
  const files = await reportFiles(options.output);
  for (const file of files.reverse()) {
    const report = await readReport(options.output, file);
    if ([1, reportVersion].includes(report.schemaVersion) && report.checkpoints && report.limit === options.limit &&
        sorted(report.holidays) === holidays && sorted(report.symbols) === symbols) {
      return report.checkpoints;
    }
  }
  return {};
}

/** 每次观测使用独立网关实例和内存账本，记录原始差异供人工复核。 */
async function collect(options) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(options.binary)) hash.update(bytes);
  const rustBuild = hash.digest('hex');
  const previous = await latestCheckpoints(options);
  const startedAt = Date.now();
  const store = new FinancialStore(':memory:');
  let gateway;
  try {
    store.saveSettings({ holidays: options.holidays.join(',') });
    store.syncMarketMode('gateway');
    const port = await loopbackPort();
    gateway = new MarketGatewayManager({
      baseUrl: `http://127.0.0.1:${port}`, mode: 'gateway', managed: true, token: '',
      holidaysProvider: () => options.holidays.join(','),
      spawnImpl: (file, args, settings) => spawn(file, args, {
        ...settings, env: { ...settings.env, MARKET_GATEWAY_SHADOW_EVIDENCE: options.aux ? '1' : '0' }
      })
    });
    const [legacyBuild, reviewBuild] = await Promise.all([
      legacyBuildFingerprint(gateway.gatewayDir), buildFingerprint([fileURLToPath(import.meta.url)])
    ]);
    if (!await gateway.start()) throw new Error('独立 Python 网关未就绪');
    const collector = new SandboxMarketCollector({
      withResident() { throw new Error('影子采集以纯网关模式运行'); }
    }, store, { marketMode: 'gateway', gatewayClient: gateway.client, gatewayAvailable: () => gateway.available,
      captureShadowEvidence: options.aux });
    const nativeArgs = ['--checkpoints-stdin', '--limit', String(options.limit), '--holidays', options.holidays.join(','), ...options.symbols.map(s => s.tencentCode)];
    if (options.aux) nativeArgs.push('--aux');
    const collectLegacy = async () => {
      const rows = await Promise.all(options.symbols.map(s => legacyView(collector, store, s, options.limit, options.holidays)));
      if (!options.aux) return { rows };
      const [overview, entries] = await Promise.all([
        collector.collectMarketOverview().catch(error => ({ error: error.code || 'data_unavailable' })),
        Promise.all(options.symbols.filter(s => s.kind !== 'index').map(async symbol =>
          [symbol.tencentCode, await collector.fetchMainFlow(null, symbol.secid).catch(() => null)]))
      ]);
      return { rows, auxiliary: { overview, fundFlows: Object.fromEntries(entries) } };
    };
    const nativeRun = runJson(options.binary, nativeArgs, previous, { timeout: 240_000 });
    const [oldResult, newResult] = await Promise.allSettled([collectLegacy(), nativeRun]);
    if (oldResult.status === 'rejected') throw oldResult.reason;
    if (newResult.status === 'rejected') throw newResult.reason;
    const legacy = oldResult.value, native = newResult.value;
    const rust = options.aux ? native.observations : native;
    const breadthReplays = options.aux ? await replayBreadth(options, gateway, legacy.auxiliary.overview, native.overview) : {};
    const capturedAt = Date.now();
    const date = getShanghaiTime(capturedAt).dateStr;
    const window = getShanghaiTime(startedAt).dateStr === date && timeWindow(startedAt,options.holidays) === timeWindow(capturedAt,options.holidays)
      ? timeWindow(capturedAt,options.holidays) : null;
    const rows = options.symbols.map((symbol, i) => {
      const observation = rust.find(o => o.instrument.market === symbol.market && o.instrument.code === symbol.code);
      const projected = rustView(observation);
      return { symbol: symbol.tencentCode, legacy: legacy.rows[i], rust: projected,
        ...compareObservation(symbol, legacy.rows[i], projected, { now: capturedAt, holidays: options.holidays }) };
    });
    const auxiliary = options.aux ? compareAuxiliary(legacy.auxiliary, { overview: native.overview, fundFlows: native.fundFlows },
      options.symbols, capturedAt, options.holidays, breadthReplays, window)
      : undefined;
    const checkpoints = carryCheckpoints(previous, rust);
    const checkpointInputs = Object.fromEntries(Object.entries(previous).map(([code, checkpoint]) => [code, checkpoint.version]));
    const report = { schemaVersion: reportVersion, date, window, startedAt, capturedAt, symbols: options.symbols.map(s => s.tencentCode),
      limit: options.limit, holidays: options.holidays, rustBuild, legacyBuild, reviewBuild, rows, auxiliary, checkpointInputs, checkpoints };
    await mkdir(options.output,{recursive:true});
    const file = join(options.output,`${date}-${capturedAt}-${process.pid}.json`);
    const temporary = `${file}.tmp`;
    await writeFile(temporary, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, file);
    console.log(JSON.stringify({ file, date, window, auxiliary: auxiliary && { comparable: auxiliary.comparable, differences: auxiliary.differences },
      rows: rows.map(({symbol,legacy,rust,comparable,differences}) =>
      ({symbol,legacyPause:legacy.pause,rustPause:rust?.pause,comparable,differences})) },null,2));
  } finally {
    try { await gateway?.stop(); } finally { store.close(); }
  }
}

async function main(argv) {
  const options = { output: defaultOutput, binary: resolve('target','debug',process.platform === 'win32' ? 'finsoft-market-observe.exe' : 'finsoft-market-observe'), holidays: [], limit: 260, symbols: [], aux: false };
  let summarize = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--summarize') { summarize = true; continue; }
    if (arg === '--aux') { options.aux = true; continue; }
    if (['--output','--binary','--limit','--holidays'].includes(arg)) {
      const value = argv[++i];
      if (value == null) throw new Error(`${arg} 缺少参数`);
      if (arg === '--output') options.output = resolve(value);
      if (arg === '--binary') options.binary = resolve(value);
      if (arg === '--limit') options.limit = Number(value);
      if (arg === '--holidays') options.holidays = parseHolidays(value);
      continue;
    }
    if (arg.startsWith('--')) throw new Error(`未知选项 ${arg}`);
    options.symbols.push(normalizeSymbol(arg));
  }
  if (!Number.isInteger(options.limit) || options.limit < 2 || options.limit > 660) throw new Error('日 K 窗口允许 2 至 660 根');
  if (summarize) {
    const files = await reportFiles(options.output);
    const reports = await Promise.all(files.map(file => readReport(options.output, file)));
    console.log(JSON.stringify(summarizeReports(reports.filter(report => report.limit === options.limit && Boolean(report.auxiliary) === options.aux),options.holidays),null,2));
    return;
  }
  if (!options.symbols.length) options.symbols = defaultSymbols.map(code => normalizeSymbol(code));
  options.symbols = [...new Map(options.symbols.map(symbol => [symbol.tencentCode,symbol])).values()];
  if (options.aux && !options.symbols.some(symbol => symbol.tencentCode === 'sh000001')) throw new Error('--aux 需要 SH000001');
  await collect(options);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv.slice(2));
}
