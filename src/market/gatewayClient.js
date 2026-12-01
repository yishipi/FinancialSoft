import { AppError, MARKET_VERIFICATION_REQUIRED } from '../input.js';

const DEFAULT_TIMEOUT_MS = 6_000;
const DEFAULT_COOLDOWN_MS = 30_000;
const CIRCUIT_FAILURE_THRESHOLD = 3;

/** 本机/内网 Python 行情网关 HTTP 客户端，内置超时、鉴权与短熔断。 */
export class MarketGatewayClient {
  constructor({
    baseUrl = 'http://127.0.0.1:43229',
    token = '',
    now = Date.now,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    circuitCooldownMs = DEFAULT_COOLDOWN_MS
  } = {}) {
    this.baseUrl = String(baseUrl || 'http://127.0.0.1:43229').replace(/\/+$/, '');
    this.token = String(token || '');
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.circuitCooldownMs = circuitCooldownMs;
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.lastError = '';
    this.lastHealth = null;
    this.lastSuccessAt = 0;
  }

  isCircuitOpen() {
    return this.now() < this.circuitOpenUntil;
  }

  #headers(includeJson = false) {
    const headers = { Accept: 'application/json' };
    if (includeJson) headers['Content-Type'] = 'application/json';
    if (this.token) headers['X-Gateway-Token'] = this.token;
    return headers;
  }

  #recordSuccess() {
    this.consecutiveFailures = 0;
    this.circuitOpenUntil = 0;
    this.lastError = '';
    this.lastSuccessAt = this.now();
  }

  #recordFailure(message, tripCircuit = true) {
    this.lastError = message;
    if (!tripCircuit) return;
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= CIRCUIT_FAILURE_THRESHOLD) {
      this.circuitOpenUntil = this.now() + this.circuitCooldownMs;
    }
  }

  async #request(path, { method = 'GET', body, timeoutMs = this.timeoutMs, bypassCircuit = false, trackCircuit = true } = {}) {
    if (!bypassCircuit && this.isCircuitOpen()) {
      throw new AppError('行情网关短熔断冷却中', { code: 'gateway_circuit_open', status: 503 });
    }
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: this.#headers(body !== undefined),
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch (error) {
      const msg = error?.name === 'TimeoutError' ? '行情网关请求超时' : `行情网关连接失败：${error?.message || error}`;
      this.#recordFailure(msg, trackCircuit);
      throw new AppError(msg, { code: 'data_unavailable', status: 504 });
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      this.#recordFailure(`行情网关响应非 JSON (${response.status})`, trackCircuit);
      throw new AppError(`行情网关响应异常 (${response.status})`, { code: 'data_unavailable', status: 502 });
    }

    if (!response.ok || payload?.ok !== true) {
      const code = payload?.error?.code || 'provider_unavailable';
      const message = payload?.error?.message || `行情网关错误 (${response.status})`;
      if (code === MARKET_VERIFICATION_REQUIRED) {
        this.#recordFailure(message, false);
        const error = new AppError(message, { code: MARKET_VERIFICATION_REQUIRED, status: 502 });
        error.verificationUrl = 'https://qt.gtimg.cn/';
        throw error;
      }
      // 已识别的供应商故障只影响对应业务能力，不能切断整条网关连接。
      const gatewayFailure = response.status === 401 || response.status === 403 || payload?.ok !== false;
      this.#recordFailure(message, trackCircuit && gatewayFailure);
      throw new AppError(message, { code, status: response.ok ? 502 : response.status });
    }

    if (trackCircuit) this.#recordSuccess();
    return payload;
  }

  async health({ timeoutMs = 2_000 } = {}) {
    const payload = await this.#request('/v1/health', { timeoutMs, bypassCircuit: true, trackCircuit: false });
    this.lastHealth = payload.data ?? null;
    return this.lastHealth;
  }

  async batchQuotes(symbols, { provider = 'auto' } = {}) {
    if (!Array.isArray(symbols) || !symbols.length) return { items: [], missing: [] };
    const payload = await this.#request('/v1/quotes/batch', {
      method: 'POST',
      body: { symbols, provider }
    });
    return {
      source: payload.source,
      upstreamVendor: payload.upstreamVendor,
      degraded: Boolean(payload.degraded),
      warnings: payload.warnings ?? [],
      items: Array.isArray(payload.data?.items) ? payload.data.items : [],
      missing: Array.isArray(payload.data?.missing) ? payload.data.missing : []
    };
  }

  async dailyKline(symbol, { mode = 'raw', limit = 300, provider = 'auto', through = '' } = {}) {
    const query = new URLSearchParams({
      symbol,
      mode,
      limit: String(Math.max(2, Math.min(800, Number(limit) || 300))),
      provider
    });
    if (through) query.set('through', through);
    const payload = await this.#request(`/v1/kline/daily?${query}`);
    return {
      source: payload.source,
      upstreamVendor: payload.upstreamVendor,
      tencentCode: payload.data?.tencentCode,
      mode: payload.data?.mode,
      lastBarDate: payload.data?.lastBarDate ?? '',
      bars: Array.isArray(payload.data?.bars) ? payload.data.bars : []
    };
  }

  async intradayKline(symbol, { period = '30m', limit = 240, provider = 'auto' } = {}) {
    const query = new URLSearchParams({
      symbol,
      period,
      limit: String(Math.max(10, Math.min(800, Number(limit) || 240))),
      provider
    });
    const payload = await this.#request(`/v1/kline/intraday?${query}`);
    return {
      source: payload.source,
      upstreamVendor: payload.upstreamVendor,
      tencentCode: payload.data?.tencentCode,
      period: payload.data?.period,
      lastTs: payload.data?.lastTs ?? '',
      bars: Array.isArray(payload.data?.bars) ? payload.data.bars : []
    };
  }

  async marketOverview() {
    const payload = await this.#request('/v1/market/overview');
    return {
      source: payload.source,
      upstreamVendor: payload.upstreamVendor,
      degraded: Boolean(payload.degraded),
      indices: Array.isArray(payload.data?.indices) ? payload.data.indices : [],
      breadth: payload.data?.breadth ?? null
    };
  }

  async fundFlow(symbol) {
    const query = new URLSearchParams({ symbol });
    const payload = await this.#request(`/v1/fund-flow?${query}`);
    return payload.data ?? null;
  }

  async announcements(symbol, { limit = 6 } = {}) {
    const query = new URLSearchParams({
      symbol,
      limit: String(Math.max(1, Math.min(20, Number(limit) || 6)))
    });
    const payload = await this.#request(`/v1/announcements?${query}`);
    return {
      source: payload.source,
      upstreamVendor: payload.upstreamVendor,
      tencentCode: payload.data?.tencentCode,
      items: payload.data?.items
    };
  }

  async shutdown({ timeoutMs = 2_000 } = {}) {
    if (!this.token) return false;
    try {
      await this.#request('/v1/shutdown', { method: 'POST', timeoutMs, bypassCircuit: true, trackCircuit: false });
      return true;
    } catch {
      return false;
    }
  }

  /** 托管网关使用与 Node 一致的额外休市日。 */
  async updateHolidays(holidays) {
    await this.#request('/v1/calendar', { method: 'PUT', body: { holidays }, bypassCircuit: true, trackCircuit: false });
  }

  status() {
    return {
      baseUrl: this.baseUrl,
      ready: Boolean(this.lastHealth?.status === 'ok' && !this.isCircuitOpen()),
      circuitOpen: this.isCircuitOpen(),
      consecutiveFailures: this.consecutiveFailures,
      lastError: this.lastError,
      lastSuccessAt: this.lastSuccessAt || null,
      providers: this.lastHealth?.providers ?? null
    };
  }
}
