const commands = {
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
  testReviewAi: '/api/review/daily/test'
};

function queryPath(path, query) {
  return query.size ? path + '?' + query : path;
}

/** LocalHttpTransport 实现本机 Node 服务的授权、JSON 请求和错误语义。 */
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
    error.status = response.status;
    throw error;
  }

  return {
    request,
    async bootstrapSession(launchToken) {
      if (launchToken) {
        const data = await request({ method: 'POST', path: '/api/session', body: { token: launchToken }, authenticate: false });
        if (typeof data?.session !== 'string' || !data.session) throw new Error('本机服务未返回有效会话。');
        token = data.session;
        storage.setItem(key, token);
      }
      if (!token) throw new Error('缺少本机访问凭据，请从 Windows 托盘点击「打开控制台」或使用终端一次性链接。');
    }
  };
}

/**
 * 传输边界只要求 request({ method, path, body, signal }) 返回解析后的业务响应。
 * Tauri IPC 和远程 HTTP 可各自实现该接口，并自行管理连接与认证态。
 */
export function createTransport({ adapter, fetchImpl, storage } = {}) {
  return adapter ?? createLocalHttpTransport({ fetchImpl, storage });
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
    getState({ health = false, reviewDate, signal } = {}) {
      const query = new URLSearchParams();
      if (health) query.set('health', '1');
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
    ...Object.fromEntries(Object.entries(commands).map(([name, path]) =>
      [name, (body = {}, { signal } = {}) => request('POST', path, body, signal)]))
  };
}
