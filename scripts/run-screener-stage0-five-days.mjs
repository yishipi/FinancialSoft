// 2026-12-21 至 25 限期运行。只读软件同花顺设置，绝不打开业务库或启动服务。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setPriority, constants } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { getShanghaiTime, latestCompletedTradingDate } from '../src/tradingClock.js';
import { activeHithinkConfig, DEFAULT_HITHINK_BASE_URL } from '../src/market/hithink.js';
import { STYLE_BENCHMARKS } from '../src/market/styleBenchmark.js';
import { listOverlap, observe, probe, runArm } from './probe-screener-stage0.mjs';
import { SampleEvidence, writeSample } from './screener-stage0-samples.mjs';

const rootName = 'FinancialSoft-Stage0-20261221-25';
const dates = ['2026-12-21','2026-12-22','2026-12-23','2026-12-24','2026-12-25'];

/** 即使任务被补触发、手动重跑或跨天唤醒，也不回填过去的时点。 */
export function plannedSlot(now) {
  const { dateStr, minutesOfDay: m } = getShanghaiTime(now);
  if (!dates.includes(dateStr) || latestCompletedTradingDate(now) !== dateStr) return null;
  if ([905,910,915,920].includes(m)) return 'eod-15' + String(m - 900).padStart(2, '0');
  return m >= 922 && m < 927 ? 'compare' : null;
}

/** 关组完全不读凭据。开组仅接受软件已启用且严格绑定官方 HTTPS 端点的配置。 */
export function readSettings(file) {
  try {
    const { hithink } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    const cfg = activeHithinkConfig({ hithink });
    if (cfg?.baseUrl !== DEFAULT_HITHINK_BASE_URL) return null;
    return { hithink: { enabled: true, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, timeoutSeconds: cfg.timeoutMs / 1000 } };
  } catch { return null; }
}

// 仅允许预定义的诊断字段。没有请求正文、股票名称、账户信息或异常原文。
function armSummary(arm, enabled) {
  const fields = [
    'at','limit','ms','withinBudget','full','source','candidateScope','degraded','partial','candidateTimeout',
    'shortlisted','qualified','verified','references','conflicts','missing','timeoutCount','originalTop','hotSectorDegraded',
    'missingIndustries','validCandidates','hardChecked','hardRejected','missingHardFields','benchmarkDegraded',
    'channelStats','quoteDiagnostics','hithinkCalls','missingRankLists','missingChannels','rankPages','throttled','error'
  ];
  return { enabled, ...Object.fromEntries(fields.map(key => [key, arm[key]])) };
}

// 先比较再脱敏。固定左右顺序，不随单双日的实际执行顺序改变。
function compareLists({ off5, off10, on5, on10 }) {
  return {
    offVsOn5: listOverlap(off5, on5, 5),
    offVsOn10: listOverlap(off10, on10, 10),
    offTop5: listOverlap(off5, off10, 5),
    onTop5: listOverlap(on5, on10, 5)
  };
}

/** 同一份临时上证基准，四次独立筛选。串行并错开两组，避免自造并发和限流重试。 */
export async function compare(day, read, save, deps = {}) {
  const { getBaseline = observe, run = runArm, now = Date.now, pause = wait } = deps;
  const arms = [];
  const lists = {};
  const { report, snapshot } = await getBaseline(STYLE_BENCHMARKS.sh000001);
  const result = { benchmark: report, arms, overlaps: compareLists(lists), complete: false };
  if (!snapshot || snapshot.finalizedDate !== day) return { ...result, reason: 'no_benchmark' };
  const odd = Number(day.slice(-2)) % 2;
  const limits = odd ? [10, 5] : [5, 10];
  const modes = odd ? [true, false] : [false, true];
  let initial;
  for (const enabled of modes) {
    for (const limit of limits) {
      if (arms.length) await pause(2000);
      const t = now();
      if (getShanghaiTime(t).dateStr !== day || plannedSlot(t) !== 'compare') return { ...result, reason: 'outside_window' };
      const settings = enabled ? read() : {};
      if (enabled) {
        if (!settings) return { ...result, reason: 'config_not_ready' };
        initial ??= settings.hithink.apiKey;
        if (settings.hithink.apiKey !== initial) return { ...result, reason: 'config_changed' };
      }
      const evidence = deps.pendingSamples ? new SampleEvidence() : null;
      const arm = await run(limit, snapshot, settings, { read: enabled ? read : undefined, fetchImpl: deps.fetchImpl, evidence });
      if (enabled && (arm.error === 'config_changed' || read()?.hithink.apiKey !== initial))
        return { ...result, reason: 'config_changed' };
      if (initial && JSON.stringify(arm).includes(initial)) return { ...result, reason: 'redaction_failed' };
      arms.push(armSummary(arm, enabled));
      lists[(enabled ? 'on' : 'off') + limit] = arm;
      result.overlaps = compareLists(lists);
      save({ ...result, reason: 'in_progress' });
      if (arm.throttled) return { ...result, reason: 'rate_limited' };
      // 只挂起已完成、未撤权的组。不得在下一组计时前等待解析或存储。
      if (evidence && !arm.error) deps.pendingSamples.push(async () => {
        const sample = await evidence.snapshot(day, enabled, arm);
        return initial && JSON.stringify(sample).includes(initial) ? null : sample;
      });
    }
  }
  return { ...result, complete: true };
}

/** 每个时点只占用一个独立文件。中断保留已测组，禁止重跑挑选好结果。 */
export async function runScheduled(local, now = Date.now, execute = compare, outputRoot = join(local, rootName),
  saveSample = sample => writeSample(outputRoot, sample)) {
  const started = now();
  const slot = plannedSlot(started);
  if (!slot) return 'outside_window';
  const { dateStr: day, label: at } = getShanghaiTime(started);
  const folder = join(outputRoot, 'results', day);
  const path = join(folder, slot + '.json');
  const encode = data => JSON.stringify({ schema: 1, day, slot, at, ...data }, null, 2) + '\n';
  mkdirSync(folder, { recursive: true });
  try {
    writeFileSync(path, encode({ reason: 'started' }), { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') return 'already_recorded';
    throw e;
  }
  function save(data) {
    const tmp = path + '.' + process.pid + '.tmp';
    writeFileSync(tmp, encode(data), { flag: 'wx' });
    renameSync(tmp, path);
  }
  const cfgFile = join(local, 'FinancialSoft', 'config.json');
  const pendingSamples = [];
  const data = slot === 'compare' ? await execute(day, () => readSettings(cfgFile), save, { pendingSamples }) : await probe('--eod');
  save({ ...data, finishedAt: getShanghaiTime(now()).label });
  // 正式结束时间和结果已经落盘。提前返回仍可保留此前合法组，各组失败互不影响。
  for (const prepare of pendingSamples) {
    try {
      const sample = await prepare();
      if (sample) await saveSample(sample);
    } catch {
      console.warn('Stage 0 探索样本未保存，正式验收结果已保留');
    }
  }
  return data.reason || 'done';
}

if (import.meta.main) {
  // 任务仅允许标准用户目录，绝不接收任意路径、Key 或模拟日期参数。
  const watchdog = setTimeout(() => process.exit(2), 120000);
  try {
    setPriority(0, constants.priority.PRIORITY_BELOW_NORMAL);
    const base = join(import.meta.dirname, '..', '..');
    if (basename(base) !== rootName) throw new Error('isolated runtime required');
    await runScheduled(process.env.LOCALAPPDATA, Date.now, compare, base);
  } catch {
    process.exitCode = 1;
  } finally {
    clearTimeout(watchdog);
  }
}
