#!/usr/bin/env node
/**
 * Stage 0 只读探测脚本：验证同花顺金融数据开放平台 (Hithink Financial-API)
 * 在本机网络与当前 API Key 下的实时可用性、字段口径、成交量单位及与腾讯源的一致性。
 *
 * 用法（PowerShell）：
 *   $env:HITHINK_FINANCE_API_KEY = "你的API_KEY"
 *   node scripts/probe-hithink-api.mjs
 *   node scripts/probe-hithink-api.mjs --json
 *
 * 严格只读：绝不读写 %LOCALAPPDATA%\FinancialSoft 或任何本地账本/配置文件，绝不打印明文 Key。
 */

const DEFAULT_BASE_URL = 'https://fuyao.aicubes.cn';
const DEFAULT_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;

function parseArgs(argv) {
  const opts = { json: false, timeoutMs: DEFAULT_TIMEOUT_MS };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--timeout' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 1000 && n <= 60_000) opts.timeoutMs = Math.trunc(n);
    }
  }
  return opts;
}

function maskKey(key) {
  if (!key) return '(unset)';
  if (key.length <= 8) return '***';
  return `${key.slice(0, 3)}***${key.slice(-4)}`;
}

function toShanghaiDate(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const dt = new Date(ms + 8 * 3600_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function toShanghaiIso(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return null;
  const dt = new Date(ms + 8 * 3600_000);
  return dt.toISOString().replace('Z', '+08:00');
}

function sanitizeText(text, key) {
  let out = String(text ?? '');
  if (key) out = out.split(key).join('[REDACTED]');
  return out;
}

async function fetchHithink(baseUrl, apiKey, path, params, timeoutMs) {
  const url = new URL(path, `${baseUrl}/`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
  }
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'X-api-key': apiKey,
        Accept: 'application/json'
      },
      signal: controller.signal
    });
    const latencyMs = Date.now() - started;
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    const code = body && typeof body.code === 'number' ? body.code : null;
    const ok = res.ok && code === 0;
    const rateLimited = res.status === 429 || code === 4001;
    return {
      ok,
      httpStatus: res.status,
      code,
      message: sanitizeText(body?.message ?? (res.ok ? 'invalid_json' : res.statusText), apiKey),
      requestId: body?.request_id ?? null,
      rateLimited,
      latencyMs,
      data: ok ? body.data : null
    };
  } catch (err) {
    return {
      ok: false,
      httpStatus: null,
      code: null,
      message: sanitizeText(err?.name === 'AbortError' ? `timeout (${timeoutMs}ms)` : err?.message || String(err), apiKey),
      requestId: null,
      rateLimited: false,
      latencyMs: Date.now() - started,
      data: null
    };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTencentQuotes(codes, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://qt.gtimg.cn/q=${codes.join(',')}`, {
      redirect: 'manual',
      headers: { Referer: 'https://gu.qq.com/' },
      signal: controller.signal
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder('gb18030').decode(buf);
    const out = {};
    for (const line of text.split('\n')) {
      const m = line.trim().match(/^v_([a-z]{2}\d{6})="(.*)";$/);
      if (!m) continue;
      const fields = m[2].split('~');
      if (fields.length < 38) continue;
      out[m[1]] = {
        name: fields[1],
        code: fields[2],
        price: Number(fields[3]),
        prevClose: Number(fields[4]),
        volumeLots: Number(fields[6]),
        amountYuan: Number(fields[37]) * 10_000,
        stamp: fields[30]
      };
    }
    return { ok: res.ok, quotes: out };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), quotes: {} };
  } finally {
    clearTimeout(timer);
  }
}

function summarizeSnapshot(res, expectedCodes) {
  if (!res.ok) return { ...res, data: undefined };
  const items = Array.isArray(res.data?.item) ? res.data.item : [];
  const byCode = Object.fromEntries(items.map(it => [String(it.thscode || '').toUpperCase(), it]));
  return {
    ok: true,
    httpStatus: res.httpStatus,
    code: res.code,
    latencyMs: res.latencyMs,
    timestamp: res.data?.timestamp ?? null,
    timestampShanghai: toShanghaiIso(res.data?.timestamp),
    returnedCount: items.length,
    missingCodes: expectedCodes.filter(c => !byCode[c]),
    hasNameField: items.some(it => typeof it.name === 'string' && it.name.trim().length > 0),
    sample: items.map(it => ({
      thscode: it.thscode,
      lastPrice: it.last_price,
      prevPrice: it.prev_price,
      openPrice: it.open_price,
      highPrice: it.high_price,
      lowPrice: it.low_price,
      volume: it.volume,
      turnover: it.turnover
    }))
  };
}

function summarizeHistorical(res) {
  if (!res.ok) return { ...res, data: undefined };
  const items = Array.isArray(res.data?.item) ? res.data.item : [];
  const first = items[0] || null;
  const last = items[items.length - 1] || null;
  return {
    ok: true,
    httpStatus: res.httpStatus,
    code: res.code,
    latencyMs: res.latencyMs,
    adjust: res.data?.adjust ?? null,
    count: items.length,
    firstDate: first ? toShanghaiDate(first.date_ms) : null,
    lastDate: last ? toShanghaiDate(last.date_ms) : null,
    lastBar: last
      ? {
          date: toShanghaiDate(last.date_ms),
          open: last.open_price,
          high: last.high_price,
          low: last.low_price,
          close: last.close_price,
          volume: last.volume,
          turnover: last.turnover
        }
      : null
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const apiKey = (process.env.HITHINK_FINANCE_API_KEY || '').trim();
  const baseUrl = (process.env.HITHINK_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');

  if (!apiKey) {
    console.error('[probe-hithink] 未检测到环境变量 HITHINK_FINANCE_API_KEY。');
    console.error('请在当前 PowerShell 会话中设置后重试（不会写入任何文件或日志）：');
    console.error('  $env:HITHINK_FINANCE_API_KEY = "你的API_KEY"');
    console.error('  node scripts/probe-hithink-api.mjs');
    process.exit(2);
  }

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    console.error(`[probe-hithink] 无效的 HITHINK_BASE_URL: ${baseUrl}`);
    process.exit(2);
  }
  const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(parsedBase.hostname);
  if (parsedBase.protocol !== 'https:' && !(parsedBase.protocol === 'http:' && isLoopback)) {
    console.error('[probe-hithink] 仅允许 HTTPS 地址（或本机回环 http://127.0.0.1 用于测试）。');
    process.exit(2);
  }

  const nowMs = Date.now();
  const start90d = nowMs - 90 * DAY_MS;

  const probes = {};
  probes.stockSnapshot = summarizeSnapshot(
    await fetchHithink(baseUrl, apiKey, '/api/a-share/prices/snapshot', { thscodes: '600519.SH,300627.SZ' }, opts.timeoutMs),
    ['600519.SH', '300627.SZ']
  );
  probes.etfSnapshot = summarizeSnapshot(
    await fetchHithink(baseUrl, apiKey, '/api/fund/market/snapshot', { thscode: '510300.SH,512880.SH' }, opts.timeoutMs),
    ['510300.SH', '512880.SH']
  );
  probes.indexSnapshot = summarizeSnapshot(
    await fetchHithink(baseUrl, apiKey, '/api/a-share-index/prices/snapshot', { thscodes: '000001.SH,399001.SZ' }, opts.timeoutMs),
    ['000001.SH', '399001.SZ']
  );
  probes.stockDailyRaw = summarizeHistorical(
    await fetchHithink(baseUrl, apiKey, '/api/a-share/prices/historical', {
      thscode: '600519.SH',
      interval: '1d',
      start: start90d,
      end: nowMs,
      adjust: 'none'
    }, opts.timeoutMs)
  );
  probes.stockDailyQfq = summarizeHistorical(
    await fetchHithink(baseUrl, apiKey, '/api/a-share/prices/historical', {
      thscode: '600519.SH',
      interval: '1d',
      start: start90d,
      end: nowMs,
      adjust: 'forward'
    }, opts.timeoutMs)
  );
  probes.etfDailyQfq = summarizeHistorical(
    await fetchHithink(baseUrl, apiKey, '/api/fund/market/historical', {
      thscode: '510300.SH',
      interval: '1d',
      start: start90d,
      end: nowMs
    }, opts.timeoutMs)
  );
  probes.indexDailyRaw = summarizeHistorical(
    await fetchHithink(baseUrl, apiKey, '/api/a-share-index/prices/historical', {
      thscode: '000001.SH',
      interval: '1d',
      start: start90d,
      end: nowMs
    }, opts.timeoutMs)
  );

  const noticeRes = await fetchHithink(baseUrl, apiKey, '/api/news/notice/list', {
    thscode: '300627.SZ',
    ctime: '0',
    limit: 5,
    classify: 'all'
  }, opts.timeoutMs);
  probes.stockNotices = noticeRes.ok
    ? {
        ok: true,
        httpStatus: noticeRes.httpStatus,
        code: noticeRes.code,
        latencyMs: noticeRes.latencyMs,
        count: Array.isArray(noticeRes.data?.items) ? noticeRes.data.items.length : 0,
        latest: (noticeRes.data?.items || []).slice(0, 3).map(it => ({
          date: it.date,
          title: it.title
        }))
      }
    : { ...noticeRes, data: undefined };

  const flashRes = await fetchHithink(baseUrl, apiKey, '/api/news/flash/list', {
    tag_id: 21103,
    seq: '0'
  }, opts.timeoutMs);
  probes.aShareFlash = flashRes.ok
    ? {
        ok: true,
        httpStatus: flashRes.httpStatus,
        code: flashRes.code,
        latencyMs: flashRes.latencyMs,
        count: Array.isArray(flashRes.data?.items) ? flashRes.data.items.length : 0,
        latest: (flashRes.data?.items || []).slice(0, 3).map(it => ({
          time: toShanghaiIso(it.create_time_ms),
          title: it.title
        }))
      }
    : { ...flashRes, data: undefined };

  // 与腾讯实时快照交叉比对价格与成交量单位（确认股 vs 手倍数关系）
  const tencent = await fetchTencentQuotes(['sh600519', 'sh510300', 'sh000001'], opts.timeoutMs);
  const crossCheck = [];
  const comparePairs = [
    ['600519.SH', 'sh600519', probes.stockSnapshot],
    ['510300.SH', 'sh510300', probes.etfSnapshot],
    ['000001.SH', 'sh000001', probes.indexSnapshot]
  ];
  for (const [ths, tc, snap] of comparePairs) {
    const h = snap.ok ? snap.sample?.find(x => x.thscode === ths) : null;
    const t = tencent.quotes[tc];
    if (h && t) {
      const priceDiff = Number((h.lastPrice - t.price).toFixed(4));
      const volRatio = t.volumeLots > 0 ? Number((h.volume / t.volumeLots).toFixed(2)) : null;
      crossCheck.push({
        thscode: ths,
        tencentName: t.name,
        hithinkPrice: h.lastPrice,
        tencentPrice: t.price,
        priceDiff,
        hithinkVolume: h.volume,
        tencentVolumeLots: t.volumeLots,
        volumeRatioVsTencentLots: volRatio
      });
    }
  }

  const passed = Object.values(probes).filter(p => p.ok).length;
  const total = Object.keys(probes).length;
  const rateLimitedCount = Object.values(probes).filter(p => p.rateLimited).length;
  const summary = {
    baseUrl,
    apiKeyMasked: maskKey(apiKey),
    probedAt: toShanghaiIso(Date.now()),
    passed,
    total,
    rateLimitedCount,
    probes,
    tencentCrossCheck: crossCheck
  };

  if (opts.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`=== 同花顺 Financial-API Stage 0 只读探测 ===`);
    console.log(`Base URL : ${summary.baseUrl}`);
    console.log(`API Key  : ${summary.apiKeyMasked}`);
    console.log(`探测时间 : ${summary.probedAt}`);
    console.log(`通过项   : ${passed}/${total} (限流触发: ${rateLimitedCount})\n`);
    for (const [name, p] of Object.entries(probes)) {
      const status = p.ok ? 'PASS' : p.rateLimited ? 'RATE_LIMIT' : 'FAIL';
      const detail = p.ok
        ? (p.count !== undefined
            ? `count=${p.count}${p.lastDate ? ` last=${p.lastDate}` : ''}`
            : `items=${p.returnedCount} ts=${p.timestampShanghai ?? 'null'} hasName=${p.hasNameField}`)
        : `http=${p.httpStatus} code=${p.code} msg=${p.message}`;
      console.log(`  [${status.padEnd(10)}] ${name.padEnd(16)} ${String(p.latencyMs).padStart(5)}ms  ${detail}`);
    }
    if (crossCheck.length > 0) {
      console.log('\n=== 与腾讯源交叉比对（价格偏差 & 成交量单位倍数） ===');
      for (const row of crossCheck) {
        console.log(
          `  ${row.thscode} (${row.tencentName}): price Hithink=${row.hithinkPrice} vs Tencent=${row.tencentPrice} (diff=${row.priceDiff}), ` +
          `vol Hithink=${row.hithinkVolume} / Tencent(手)=${row.tencentVolumeLots} => 倍数=${row.volumeRatioVsTencentLots}`
        );
      }
    }
  }
  process.exit(passed === total ? 0 : 1);
}

main();
