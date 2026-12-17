import { normalizeTradableSymbol } from '../src/input.js';

const ti = /^\d{6}\.TI$/;
const codeOf = row => typeof row?.thscode === 'string' ? row.thscode.trim().toUpperCase() : '';
const limit = 8 * 1024 * 1024; // 只用于探测。正式接口的默认限制不变。

/** 固定官方端点、逐次读取。只输出结构与覆盖摘要，绝不打印上游消息、正文或异常。 */
export async function probeScreener({ apiKey, fetchImpl = fetch, log = console.log }) {
  if (!apiKey?.trim()) throw new Error('缺少 HITHINK_FINANCE_API_KEY');
  let failed = false;
  async function check(sample, path, params, requested = []) {
    const start = performance.now();
    const meta = { sample, status: null, code: null, bytes: 0 };
    const members = path.startsWith('constituents/');
    let rows = [];
    try {
      const url = new URL('/api/a-share-index/' + path, 'https://fuyao.aicubes.cn');
      url.search = new URLSearchParams(params);
      const response = await fetchImpl(url, {
        headers: { 'X-api-key': apiKey }, redirect: 'error', signal: AbortSignal.timeout(5000)
      });
      meta.status = response.status;
      const chunks = [];
      for await (const chunk of response.body) {
        meta.bytes += chunk.length;
        if (meta.bytes > limit) { meta.oversized = true; break; }
        chunks.push(chunk);
      }
      if (!meta.oversized) {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        meta.code = Number.isInteger(body?.code) ? body.code : null;
        if (response.ok && meta.code === 0 && Array.isArray(body.data?.item)) {
          rows = body.data.item;
          const keys = rows.flatMap(row => Object.keys(row ?? {}));
          meta.fields = [...new Set(keys.filter(k => /^[a-z][a-z0-9_]{0,48}$/i.test(k)))].slice(0, 80);
          const codes = rows.map(codeOf);
          const valid = codes.filter(code => members ? /^\d{6}\.[A-Z]{2}$/.test(code) : ti.test(code));
          const distinct = new Set(valid);
          meta.count = rows.length;
          meta.invalid = codes.length - valid.length;
          meta.duplicates = valid.length - distinct.size;
          if (members) {
            meta.shszStocks = valid.filter(code => {
              try { return /\.(SH|SZ)$/.test(code) && normalizeTradableSymbol(code, 'stock').market !== 'BJ'; }
              catch { return false; }
            }).length;
            meta.other = rows.length - meta.shszStocks;
          } else if (requested.length) {
            meta.timestamp = Number.isFinite(body.data.timestamp) ? body.data.timestamp : null;
            meta.requested = requested;
            meta.returned = valid;
            meta.missing = requested.filter(code => !distinct.has(code));
            meta.unexpected = [...distinct].filter(code => !requested.includes(code));
            const matches = valid.filter(code => requested.includes(code));
            meta.reordered = matches.some((code, i) => i && requested.indexOf(code) < requested.indexOf(matches[i - 1]));
          }
        }
      }
    } catch { meta.requestOrParseFailed = true; }
    meta.elapsedMs = Math.round(performance.now() - start);
    log(JSON.stringify(meta).replaceAll(apiKey, '[MASKED]'));
    if ([401, 403, 429].includes(meta.status) || [2001, 2003, 2004, 4001].includes(meta.code)) return null;
    if (!rows.length || meta.invalid || meta.duplicates || meta.missing?.length || meta.unexpected?.length ||
        (requested.length && !meta.timestamp)) failed = true;
    return rows;
  }

  const catalogs = [];
  for (const tag of ['industry', 'cn_concept']) {
    const rows = await check(tag, 'catalog/ths-index-list', { tag });
    if (!rows) return false;
    catalogs.push(rows.filter(row => ti.test(codeOf(row))));
  }
  const codes = [...new Set(catalogs.flat().map(codeOf))];
  for (const [i, batch] of [1, 20, 50, 100].map(n => codes.slice(0, n))
    .concat([codes.slice(0, 20).reverse(), codes.slice(20, 40).reverse()]).entries()) {
    if (!batch.length || batch.length !== [1, 20, 50, 100, 20, 20][i]) { failed = true; continue; }
    if (!await check('snapshot-' + (i + 1), 'prices/snapshot', { thscodes: batch.join(',') }, batch)) return false;
  }

  const seen = new Set();
  let large = false;
  for (const [i, list] of [...catalogs, catalogs.flat()].entries()) {
    const choices = list.filter(row => !seen.has(codeOf(row)));
    const target = (i === 2 && choices.find(row => /融资融券|沪股通|深股通|人工智能|半导体/.test(row.name))) || choices[0];
    if (!target) { failed = true; continue; }
    const thscode = codeOf(target);
    seen.add(thscode);
    const rows = await check('members-' + thscode, 'constituents/ths-stock-list', { thscode });
    if (!rows) return false;
    if (rows.length > 100) large = true;
  }
  log(JSON.stringify({ largeSampleOver100: large, checkAccountUsageManually: true }));
  return large && !failed;
}

if (import.meta.main) {
  const apiKey = process.env.HITHINK_FINANCE_API_KEY?.trim();
  if (!apiKey) {
    console.error('当前会话缺少 HITHINK_FINANCE_API_KEY，未发送请求。');
    process.exitCode = 2;
  } else if (!await probeScreener({ apiKey })) {
    console.error('探测未覆盖全部样本或发现异常，请检查脱敏摘要。');
    process.exitCode = 1;
  }
}
