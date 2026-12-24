const commands = {
  setIntradayPolicy: '/api/intraday-t0/policy',
  saveIntradayLeg: '/api/intraday-t0/leg',
  clearIntradayLeg: '/api/intraday-t0/leg/clear',
  scanNow: '/api/scan/now',
  scanTarget: '/api/scan/target',
  setScanEnabled: '/api/scan/toggle',
  probeGateway: '/api/gateway/probe',
  setMarketMode: '/api/gateway/mode',
  lookupSymbol: '/api/watchlist/lookup',
  saveWatchItem: '/api/watchlist/save',
  acknowledgeStrategyMigration: '/api/watchlist/ack-migration',
  openPosition: '/api/watchlist/open-position',
  updatePosition: '/api/watchlist/position',
  bindWatchStrategy: '/api/watchlist/strategy',
  deleteWatchItem: '/api/watchlist/delete',
  runUptrendScreener: '/api/screener/uptrend',
  scanRadar: '/api/radar/scan',
  runRotationBacktest: '/api/rotation/backtest',
  evaluateScorecard: '/api/scorecard/evaluate',
  reviewSignal: '/api/signals/review',
  pushSignal: '/api/signals/email',
  openSandbox: '/api/sandboxes/open',
  closeSandbox: '/api/sandboxes/close',
  probeSandbox: '/api/sandboxes/probe',
  openMarketVerification: '/api/sandboxes/verify',
  sleepSandbox: '/api/sandboxes/sleep',
  resetSandbox: '/api/sandboxes/reset',
  savePlan: '/api/plans/save',
  deletePlan: '/api/plans/delete',
  runPlan: '/api/plans/run',
  previewCron: '/api/cron/preview',
  rebuildKlines: '/api/kline/rebuild',
  runBacktest: '/api/backtest/run',
  saveSettings: '/api/settings/save',
  testPush: '/api/push/test',
  testMail: '/api/mail/test',
  sendSummary: '/api/mail/summary',
  runDailyReview: '/api/review/daily/run',
  pushDailyReview: '/api/review/daily/push',
  testReviewAi: '/api/review/daily/test',
  refreshMarketNews: '/api/market/news/refresh',
  runAiMarketBrief: '/api/ai/market-brief',
  runAiNoticeAudit: '/api/ai/notice-audit',
  runAiScreenerComment: '/api/ai/screener-comment'
};

/** 保留旧服务请求的缺省字段，只有显式开关才编码为 1/0。 */
function replayQuery(params) {
  const query = new URLSearchParams(params);
  if (typeof params.vwapReversion === 'boolean') query.set('vwapReversion', params.vwapReversion ? '1' : '0');
  if (params.vwapReversion === undefined) query.delete('vwapReversion');
  return query;
}

function queryPath(path, query) {
  return query.size ? path + '?' + query : path;
}

function normalizeRemoteBaseUrl(baseUrl) {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('远程服务地址须为有效的 HTTP 或 HTTPS URL');
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password) {
    throw new Error('远程服务地址须为有效的 HTTP 或 HTTPS URL');
  }
  return raw;
}

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

/** LocalHttpTransport 实现本机 Node/Rust 服务的授权、JSON 请求和错误语义。 */
export function createLocalHttpTransport({ fetchImpl = globalThis.fetch, storage = globalThis.sessionStorage } = {}) {
  const key = 'finsoft_session';
  let token = storage.getItem(key) || '';

  async function request({ method, path, body, signal, authenticate = true }) {
    const headers = authenticate ? { Authorization: 'Bearer ' + token } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetchImpl(path, { method, headers, body: JSON.stringify(body), signal });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    if (response.ok && data !== undefined) return data;
    if (response.status === 401 && authenticate) {
      token = '';
      storage.removeItem(key);
    }
    const error = new Error(data?.error || (response.ok ? '服务返回无效 JSON' : '请求失败 (' + response.status + ')'));
    error.code = data?.code;
    if (data?.quoteDiagnostics && typeof data.quoteDiagnostics === 'object') error.quoteDiagnostics = data.quoteDiagnostics;
    if (response.status === 409 && error.code === 'watch_already_exists' &&
        ['holding', 'sold_watch', 'flat'].includes(data.existingStatus)) error.existingStatus = data.existingStatus;
    error.status = response.status;
    throw error;
  }

  return {
    mode: 'local-http',
    request,
    async bootstrapSession(launchToken) {
      if (launchToken) {
        const data = await request({ method: 'POST', path: '/api/session', body: { token: launchToken }, authenticate: false });
        if (typeof data?.session !== 'string' || !data.session) throw new Error('本机服务未返回有效会话。');
        token = data.session;
        storage.setItem(key, token);
      }
      if (!token) throw new Error('缺少本机访问凭据：在运行 FinancialSoft 的终端窗口输入 open 回车，打开新链接（托盘版点击「打开控制台」）。');
    }
  };
}

/** RemoteHttpTransport 面向远程无头 finsoft-server（如主力电脑/手机经 Tailscale/局域网接入单主账本）。 */
export function createRemoteHttpTransport({
  baseUrl,
  fetchImpl = globalThis.fetch,
  storage = globalThis.localStorage
} = {}) {
  const origin = normalizeRemoteBaseUrl(baseUrl);
  const key = 'finsoft_remote_session:' + origin;
  let token = storage?.getItem?.(key) || '';

  async function request({ method, path, body, signal, authenticate = true }) {
    const headers = authenticate ? { Authorization: 'Bearer ' + token } : {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const url = origin + (path.startsWith('/') ? path : '/' + path);
    const response = await fetchImpl(url, { method, headers, body: JSON.stringify(body), signal });
    let data;
    try {
      data = await response.json();
    } catch (error) {
      if (signal?.aborted) throw error;
    }
    if (response.ok && data !== undefined) return data;
    if (response.status === 401 && authenticate) {
      token = '';
      storage?.removeItem?.(key);
    }
    const error = new Error(data?.error || (response.ok ? '远程服务返回无效 JSON' : '远程请求失败 (' + response.status + ')'));
    error.code = data?.code;
    if (data?.quoteDiagnostics && typeof data.quoteDiagnostics === 'object') error.quoteDiagnostics = data.quoteDiagnostics;
    if (response.status === 409 && error.code === 'watch_already_exists' &&
        ['holding', 'sold_watch', 'flat'].includes(data.existingStatus)) error.existingStatus = data.existingStatus;
    error.status = response.status;
    throw error;
  }

  return {
    mode: 'remote-http',
    baseUrl: origin,
    request,
    async bootstrapSession(remoteToken) {
      if (remoteToken) {
        const data = await request({ method: 'POST', path: '/api/session', body: { token: remoteToken }, authenticate: false });
        if (typeof data?.session !== 'string' || !data.session) throw new Error('远程服务未返回有效会话。');
        token = data.session;
        storage?.setItem?.(key, token);
      }
      if (!token) throw new Error('缺少远程访问凭据，请输入服务端远程令牌重新登录。');
    }
  };
}

/**
 * 传输边界只要求 request({ method, path, body, signal }) 返回解析后的业务响应。
 * 默认按环境自动选择：显式 adapter > Remote HTTP > 本机 Local HTTP。
 */
export function createTransport({ adapter, mode, baseUrl, fetchImpl, storage } = {}) {
  if (adapter) return adapter;
  if (mode === 'remote' || baseUrl) {
    return createRemoteHttpTransport({ baseUrl, fetchImpl, storage });
  }
  return createLocalHttpTransport({ fetchImpl, storage });
}

/** 页面使用业务方法。查询参数、请求路径和共同错误处理集中在这里。 */
export function createApi(transport, { onError, beforeCommand } = {}) {
  async function request(method, path, body, signal) {
    try {
      if (method === 'POST') beforeCommand?.();
      return await transport.request({ method, path, body, signal });
    } catch (error) {
      onError?.(error);
      throw error;
    }
  }
  return {
    getIntradayReplay(params, { signal } = {}) {
      return request('GET', queryPath('/api/intraday/replay', replayQuery(params)), undefined, signal);
    },
    getIntradayStats(params, { signal } = {}) {
      return request('GET', queryPath('/api/intraday/stats', replayQuery(params)), undefined, signal);
    },
    getIntradayChart(params, { signal } = {}) {
      return request('GET', queryPath('/api/intraday/chart', new URLSearchParams(params)), undefined, signal);
    },
    getIntradayRetentionPreview(days, { signal } = {}) {
      return request('GET', queryPath('/api/intraday/retention-preview', new URLSearchParams({ days: String(days) })), undefined, signal);
    },
    getSectors(params, { signal } = {}) {
      return request('GET', queryPath('/api/screener/sectors', new URLSearchParams(params)), undefined, signal);
    },
    getSectorStocks(params, { signal } = {}) {
      return request('GET', queryPath('/api/screener/sector-stocks', new URLSearchParams(params)), undefined, signal);
    },
    getState({ health = false, reviewDate, studyId, signal } = {}) {
      const query = new URLSearchParams();
      if (health) query.set('health', '1');
      if (health && studyId) query.set('studyId', studyId);
      if (reviewDate) query.set('reviewDate', reviewDate);
      return request('GET', queryPath('/api/state', query), undefined, signal);
    },
    getBacktestVersions(codes, { benchmarkCode, signal } = {}) {
      const query = new URLSearchParams(codes.map(code => ['code', code]));
      if (benchmarkCode) query.set('benchmarkCode', benchmarkCode);
      return request('GET', queryPath('/api/backtest/version', query), undefined, signal);
    },
    getDailyReview(date, { signal } = {}) {
      const query = new URLSearchParams(date ? { date } : {});
      return request('GET', queryPath('/api/review/daily', query), undefined, signal);
    },
    getMarketIntel(windowDays = 5, { signal } = {}) {
      const query = new URLSearchParams({ window: String(windowDays) });
      return request('GET', queryPath('/api/market/intel', query), undefined, signal);
    },
    ...Object.fromEntries(Object.entries(commands).map(([name, path]) =>
      [name, (body = {}, { signal } = {}) => request('POST', path, body, signal)]))
  };
}
