import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MarketGatewayClient } from './gatewayClient.js';

const ROOT_DIR = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DEFAULT_GATEWAY_DIR = [
  join(ROOT_DIR, 'services', 'market-gateway'),
  join(ROOT_DIR, '..', 'services', 'market-gateway')
].find(existsSync) || join(ROOT_DIR, 'services', 'market-gateway');
const MAX_RESTARTS = 5;
const MAX_PROBE_FAILURES = 3;

function sleep(ms) {
  return new Promise(done => setTimeout(done, ms));
}

function killProcessTreeWindows(pid) {
  return new Promise(done => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 800 }, () => done());
  });
}

function resolvePythonExecutable(gatewayDir) {
  if (process.env.FINSOFT_PYTHON) return process.env.FINSOFT_PYTHON;
  const candidates = [
    join(ROOT_DIR, '..', 'runtime', 'python', 'python.exe'),
    join(ROOT_DIR, 'runtime', 'python', 'python.exe'),
    join(gatewayDir, '.venv', 'Scripts', 'python.exe'),
    join(gatewayDir, '.venv', 'bin', 'python')
  ];
  return candidates.find(existsSync) || 'python';
}

/** 托管本机 Python 行情网关子进程：启动探活、运行期探活、指数退避重启与优雅关闭。 */
export class MarketGatewayManager {
  constructor({
    mode = 'sandbox',
    managed = mode !== 'sandbox',
    baseUrl = process.env.FINSOFT_GATEWAY_URL || 'http://127.0.0.1:43229',
    token = process.env.FINSOFT_GATEWAY_TOKEN || '',
    gatewayDir = DEFAULT_GATEWAY_DIR,
    pythonBin,
    holidaysProvider = () => '',
    startupTimeoutMs = 15_000,
    probeIntervalMs = 15_000,
    shutdownTimeoutMs = 3_000,
    spawnImpl = spawn,
    clientFactory
  } = {}) {
    this.mode = mode;
    this.managed = Boolean(managed && mode !== 'sandbox');
    this.gatewayDir = gatewayDir;
    this.pythonBin = pythonBin || resolvePythonExecutable(gatewayDir);
    this.holidaysProvider = holidaysProvider;
    this.startupTimeoutMs = startupTimeoutMs;
    this.probeIntervalMs = probeIntervalMs;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    this.spawnImpl = spawnImpl;

    const parsed = new URL(baseUrl);
    this.host = parsed.hostname || '127.0.0.1';
    this.port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
    this.baseUrl = `${parsed.protocol}//${parsed.host}`;
    this.token = token || (this.managed ? randomBytes(32).toString('base64url') : '');
    this.instanceId = '';
    this.client = clientFactory
      ? clientFactory({ baseUrl: this.baseUrl, token: this.token })
      : new MarketGatewayClient({ baseUrl: this.baseUrl, token: this.token });

    this.child = null;
    this.confirmedChild = null;
    this.probeFailures = 0;
    this.termination = null;
    this.stopping = false;
    this.lifecycle = 0;
    this.ready = false;
    this.restartAttempts = 0;
    this.restartTimer = null;
    this.probeTimer = null;
    this.lastError = '';
  }

  async start() {
    if (this.mode === 'sandbox') return false;
    this.stopping = false;
    const lifecycle = ++this.lifecycle;
    if (!this.managed) {
      await this.#probeOnce();
      if (this.lifecycle === lifecycle) this.#startProbeLoop();
      return this.lifecycle === lifecycle && this.ready;
    }
    this.#spawnChild();
    const ok = await this.#waitUntilReady(this.child, lifecycle);
    if (this.lifecycle === lifecycle) this.#startProbeLoop();
    return ok;
  }

  #spawnChild() {
    if (this.stopping || this.child) return;
    this.instanceId = randomBytes(16).toString('hex');
    this.activeHolidays = this.#configuredHolidays();
    const env = {
      ...process.env,
      MARKET_GATEWAY_HOST: this.host,
      MARKET_GATEWAY_PORT: String(this.port),
      MARKET_GATEWAY_TOKEN: this.token,
      MARKET_GATEWAY_INSTANCE: this.instanceId,
      MARKET_GATEWAY_HOLIDAYS: this.activeHolidays
    };
    let child;
    try {
      child = this.spawnImpl(this.pythonBin, ['-m', 'app.server'], {
        cwd: this.gatewayDir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe']
      });
    } catch (error) {
      this.lastError = `无法启动行情网关进程：${error.message}`;
      this.ready = false;
      this.#scheduleRestart();
      return;
    }
    this.child = child;
    let stderrTail = '';
    child.stderr?.on('data', chunk => {
      stderrTail = (stderrTail + String(chunk)).slice(-500);
    });
    child.on('error', error => {
      if (this.child !== child) return;
      this.lastError = `行情网关启动失败：${error.message}`;
      this.ready = false;
      if (!child.pid) {
        this.child = null;
        this.#scheduleRestart();
      }
    });
    child.on('exit', (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.confirmedChild = null;
      this.probeFailures = 0;
      this.ready = false;
      if (this.stopping) return;
      if (this.termination?.child !== child) {
        const reason = stderrTail.trim() || `exit=${code ?? signal}`;
        this.lastError = `行情网关意外退出 (${reason.slice(0, 120)})`;
        if (/10048|address already in use|errno 98/i.test(stderrTail)) return;
      }
      this.#scheduleRestart();
    });
  }

  #scheduleRestart() {
    if (this.stopping || this.restartTimer || this.restartAttempts >= MAX_RESTARTS) return;
    this.restartAttempts++;
    const delayMs = Math.min(30_000, (1 << this.restartAttempts) * 1000);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.#spawnChild();
      void this.#waitUntilReady(this.child, this.lifecycle);
    }, delayMs);
    this.restartTimer.unref?.();
  }

  /** 每次启动都给当前子进程独立的探活宽限期，超时后只回收该子进程。 */
  async #waitUntilReady(child, lifecycle) {
    const current = () => Boolean(child && this.lifecycle === lifecycle && this.child === child && !this.stopping);
    const deadline = Date.now() + this.startupTimeoutMs;
    while (current() && Date.now() < deadline) {
      if (await this.#probeOnce()) {
        return current();
      }
      if (!current()) return false;
      await sleep(250);
    }
    if (current() && child.pid && this.confirmedChild !== child) {
      this.lastError = '行情网关启动超时' + (this.lastError ? `：${this.lastError}` : '');
      await this.#forceStopChild(child);
    }
    return current() && this.ready;
  }

  async probe() {
    if (this.mode === 'sandbox') return this.status();
    await this.#probeOnce();
    return this.status();
  }

  #configuredHolidays() {
    return String(this.holidaysProvider() || '');
  }

  /** 只有已确认归属、使用当前交易日历的托管网关才能提供业务行情。 */
  get available() {
    return this.ready && (!this.managed || this.activeHolidays === this.#configuredHolidays());
  }

  async syncCalendar() {
    if (!this.managed || this.available) return;
    await this.#probeOnce();
    if (this.ready && !this.available) await this.#probeOnce();
  }

  #probeOnce() {
    if (this.probing) return this.probing;
    const run = this.#checkHealth().finally(() => {
      if (this.probing === run) this.probing = null;
    });
    this.probing = run;
    return run;
  }

  /** 管理探活只看网关本身，供应商降级与日历同步失败独立处理。 */
  async #checkHealth() {
    const lifecycle = this.lifecycle;
    const child = this.child;
    if (this.stopping || (this.managed && (!child?.pid || this.termination?.child === child))) return false;
    const current = () => !this.stopping && this.lifecycle === lifecycle && this.child === child;
    let healthResponded = false;
    try {
      const health = await this.client.health({ timeoutMs: 2_000 });
      healthResponded = true;
      if (!current()) return false;
      this.ready = health?.status === 'ok' && (!this.managed || health.instanceId === this.instanceId);
      if (this.ready) {
        if (this.managed) {
          this.confirmedChild = child;
          this.probeFailures = 0;
          let holidays = this.#configuredHolidays();
          while (this.activeHolidays !== holidays) {
            await this.client.updateHolidays(holidays);
            if (!current()) return false;
            this.activeHolidays = holidays;
            holidays = this.#configuredHolidays();
          }
        }
        if (health.uptimeSec >= 60) this.restartAttempts = 0;
        this.lastError = '';
      } else if (this.managed && (health?.status === 'ok' || (health?.instanceId && health.instanceId !== this.instanceId))) {
        this.probeFailures = 0;
        this.lastError = '行情网关端口由其他实例占用';
      } else {
        this.lastError = '行情网关未通过健康检查';
        await this.#recoverUnhealthyChild(child);
      }
      return current() && this.ready;
    } catch (error) {
      if (current()) {
        this.ready = false;
        this.lastError = error?.message || '行情网关健康检查失败';
        if (!healthResponded) await this.#recoverUnhealthyChild(child);
      }
      return false;
    }
  }

  /** 连续失联时仅回收已确认归属的子进程，实际退出后沿用原有退避重启。 */
  async #recoverUnhealthyChild(child) {
    if (!child || this.confirmedChild !== child || this.restartAttempts >= MAX_RESTARTS) return;
    if (++this.probeFailures < MAX_PROBE_FAILURES) return;
    this.probeFailures = 0;
    await this.#forceStopChild(child);
  }

  #startProbeLoop() {
    if (this.stopping || this.probeTimer || this.probeIntervalMs <= 0) return;
    this.probeTimer = setInterval(() => {
      if (!this.stopping) void this.#probeOnce();
    }, this.probeIntervalMs);
    this.probeTimer.unref?.();
  }

  /** 停止探活与重启，先请求当前网关退出，再回收仍在运行的子进程。 */
  async stop() {
    this.stopping = true;
    this.lifecycle++;
    this.probing = null;
    const ownedEndpoint = this.ready;
    this.ready = false;
    if (this.probeTimer) { clearInterval(this.probeTimer); this.probeTimer = null; }
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = null; }
    const child = this.child;
    if (!child?.pid || child.exitCode != null || child.signalCode != null) {
      this.child = null;
      return;
    }
    const exited = new Promise(done => child.once('exit', done));
    if (ownedEndpoint) {
      await this.client.shutdown({ timeoutMs: 1_500 }).catch(() => false);
      await waitForExit(exited, this.shutdownTimeoutMs);
    }
    if (child.exitCode == null && child.signalCode == null && this.child === child) {
      await this.#forceStopChild(child);
    }
    this.confirmedChild = null;
    this.probeFailures = 0;
    this.child = null;
    this.ready = false;
  }

  /** 操作系统层回收按子进程合并，避免退出和故障恢复同时终止同一进程。 */
  #forceStopChild(child) {
    if (this.termination?.child === child) return this.termination.done;
    const done = Promise.resolve().then(async () => {
      if (this.child !== child || child.exitCode != null || child.signalCode != null) return;
      const { promise, resolve } = Promise.withResolvers();
      child.once('exit', resolve);
      try {
        if (process.platform === 'win32') await killProcessTreeWindows(child.pid);
        if (child.exitCode == null && child.signalCode == null) {
          try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
        }
        await waitForExit(promise, 1_000);
      } finally {
        child.off('exit', resolve);
      }
    }).finally(() => {
      if (this.termination?.done === done) this.termination = null;
    });
    this.termination = { child, done };
    return done;
  }

  status() {
    const clientStatus = this.client.status();
    return {
      mode: this.mode,
      managed: this.managed,
      baseUrl: this.baseUrl,
      ready: this.mode === 'sandbox' ? false : Boolean(this.available && !clientStatus.circuitOpen),
      running: Boolean(this.child?.pid && this.child.exitCode == null && this.child.signalCode == null),
      pid: this.child?.pid ?? null,
      restartAttempts: this.restartAttempts,
      circuitOpen: clientStatus.circuitOpen,
      lastError: this.lastError || clientStatus.lastError || '',
      providers: clientStatus.providers
    };
  }
}

async function waitForExit(exited, timeoutMs) {
  let timer;
  try {
    await Promise.race([exited, new Promise(done => { timer = setTimeout(done, timeoutMs); })]);
  } finally {
    clearTimeout(timer);
  }
}
