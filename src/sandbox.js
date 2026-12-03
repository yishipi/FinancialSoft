import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { AppError, busyError } from './input.js';

const execFileAsync = promisify(execFile);

/**
 * 独立 Chrome 浏览器沙盒运行时（复刻 GoogleAccountKeeper 隔离架构，并扩展盘中常驻采集会话）。
 * 每个数据源拥有独立 user-data-dir，手动登录窗口与后台自动采集互斥。
 */
export class BrowserSandboxRuntime {
  constructor(root, { chromePath = process.env.FINSOFT_CHROME, headless = process.env.FINSOFT_HEADED !== '1', getSettings = () => ({}) } = {}) {
    this.root = root;
    this.chromePath = chromePath;
    this.headless = headless;
    this.getSettings = getSettings;
    this.manual = new Map();     // sandboxId -> { child, done, opening }
    this.residents = new Map();  // sandboxId -> { context, page, warmedUrl, lastUsedAt, closing }
    this.busy = new Map();       // sandboxId -> { kind, done }
    this.queues = new Map();     // sandboxId -> Promise tail for serializing resident calls
    this.failures = new Map();   // sandboxId -> 最近采集失败，成功后清除
  }

  statusList(sandboxIds = []) {
    const ids = new Set([...sandboxIds, ...this.manual.keys(), ...this.residents.keys(), ...this.busy.keys()]);
    return [...ids].map(id => {
      const base = { id, lastError: this.failures.get(id) ?? '' };
      if (this.manual.has(id)) return { ...base, state: 'manual', label: '手动窗口运行中' };
      if (this.busy.has(id)) return { ...base, state: this.busy.get(id).kind, label: '正在采集中' };
      if (this.residents.has(id)) return { ...base, state: 'resident', label: '常驻沙盒就绪' };
      return { ...base, state: 'idle', label: '休眠待命' };
    });
  }

  isManualOpen(id) {
    return this.manual.has(id);
  }

  isBusy(id) {
    return this.busy.has(id);
  }

  /**
   * 在指定沙盒的常驻 Chrome 会话中执行数据采集回调。
   * 盘中复用同一持久化 Chrome Context（保留真实浏览器指纹与 Cookie），避免每 30 秒冷启动开销。
   */
  async withResident(sandbox, fn, { keepAwake = false } = {}) {
    const id = sandbox.id;
    if (this.manual.has(id)) {
      throw busyError(`沙盒「${sandbox.label}」正在手动窗口中使用，请先关闭该 Chrome 窗口`);
    }
    return await this.#runExclusive(id, async () => {
      if (this.manual.has(id)) {
        throw busyError(`沙盒「${sandbox.label}」正在手动窗口中使用，请先关闭该 Chrome 窗口`);
      }
      let finishBusy;
      const doneBusy = new Promise(resolve => { finishBusy = resolve; });
      this.busy.set(id, { kind: 'collecting', done: doneBusy });
      try {
        const session = await this.ensureResident(sandbox);
        session.lastUsedAt = Date.now();
        const result = await fn(session);
        this.failures.delete(id);
        if (keepAwake) session.keepAwake = true;
        return result;
      } catch (error) {
        this.failures.set(id, error?.message || '沙盒采集失败');
        if (/Target page, context or browser has been closed|Browser has been closed/i.test(error?.message || '')) {
          await this.#closeResident(id);
        }
        throw error;
      } finally {
        this.busy.delete(id);
        finishBusy();
      }
    });
  }

  /** 同一配置目录的采集、关闭、手动启动和重置按顺序完成。 */
  async #runExclusive(id, fn) {
    const previous = this.queues.get(id) ?? Promise.resolve();
    let release;
    const done = new Promise(resolve => { release = resolve; });
    const tail = previous.then(() => done);
    this.queues.set(id, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.queues.get(id) === tail) this.queues.delete(id);
    }
  }

  async ensureResident(sandbox) {
    const existing = this.residents.get(sandbox.id);
    if (existing && !existing.closing) {
      try {
        if (!existing.page.isClosed()) return existing;
      } catch {
        // recreate below
      }
      await this.#closeResident(sandbox.id);
    }

    const executablePath = this.findChrome();
    const directory = join(this.root, sandbox.id);
    await mkdir(directory, { recursive: true });
    const { chromium } = await import('playwright-core');
    const settings = this.getSettings?.() ?? {};
    const chromeMajor = detectChromeMajorVersion(executablePath);
    const options = {
      executablePath,
      headless: this.headless,
      timeout: 22_000,
      locale: 'zh-CN',
      timezoneId: 'Asia/Shanghai',
      userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromeMajor}.0.0.0 Safari/537.36`,
      args: [
        '--disable-background-mode',
        '--disable-blink-features=AutomationControlled',
        '--no-first-run',
        '--no-default-browser-check'
      ]
    };
    if (settings.hideAutomation !== false) {
      options.ignoreDefaultArgs = ['--enable-automation'];
    }

    let context;
    try {
      context = await chromium.launchPersistentContext(directory, options);
    } catch {
      throw new AppError(`无法启动沙盒「${sandbox.label}」，请确认 Chrome 已安装且该沙盒窗口已完全关闭`, {
        code: 'browser_unavailable',
        status: 409
      });
    }
    context.setDefaultTimeout(15_000);
    context.setDefaultNavigationTimeout(25_000);

    const page = context.pages()[0] ?? await context.newPage();
    // 预热访问站点首页拿到真实 Cookie 后即切回 about:blank，避免后台行情页持续推流空耗 CPU 与带宽
    let warmedUrl = '';
    if (sandbox.homeUrl) {
      try {
        await page.goto(sandbox.homeUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 });
        warmedUrl = page.url();
        await page.goto('about:blank', { waitUntil: 'load', timeout: 5_000 }).catch(() => {});
      } catch {
        // 即使首页加载超时，context.request 仍具备 Chrome 网络栈能力
      }
    }

    const session = { id: sandbox.id, context, page, warmedUrl, lastUsedAt: Date.now(), closing: false };
    context.once('close', () => {
      if (this.residents.get(sandbox.id) === session) this.residents.delete(sandbox.id);
    });
    this.residents.set(sandbox.id, session);
    return session;
  }

  /** 自动休眠保留用户探测启动的会话，手动休眠及退出仍可释放。 */
  async sleepResident(sandboxId, { force = false, automatic = false } = {}) {
    if (!force && this.busy.has(sandboxId)) return false;
    return await this.#runExclusive(sandboxId, () => {
      if (automatic && this.residents.get(sandboxId)?.keepAwake) return false;
      return this.#closeResident(sandboxId);
    });
  }

  async #closeResident(sandboxId) {
    const session = this.residents.get(sandboxId);
    if (!session || session.closing) return false;
    session.closing = true;
    this.residents.delete(sandboxId);
    try {
      await session.context.close();
    } catch {
      // already closed
    }
    return true;
  }

  async sleepAllResidents({ force = false } = {}) {
    const ids = [...this.residents.keys()];
    await Promise.all(ids.map(id => this.sleepResident(id, { force })));
  }

  /** 打开可见 Chrome 窗口供用户手动登录或核验站点（先占位防竞态，再休眠后台进程并拉起窗口）。 */
  async openManual(sandbox) {
    const id = sandbox.id;
    const safeUrl = validateSafeHttpUrl(sandbox.homeUrl || 'about:blank');
    if (this.manual.has(id)) {
      throw busyError(`沙盒「${sandbox.label}」已处于手动打开状态`);
    }

    let finish;
    const done = new Promise(resolve => { finish = resolve; });
    const entry = { child: null, done, opening: true };
    // 先登记手动占用，阻止排队中的后台采集任务在休眠/mkdir 空档里重新拉起 Chrome
    this.manual.set(id, entry);

    try {
      return await this.#runExclusive(id, async () => {
        await this.#closeResident(id);

        const directory = join(this.root, id);
        await mkdir(directory, { recursive: true });

        const child = spawn(this.findChrome(), [
          `--user-data-dir=${directory}`,
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-background-mode',
          safeUrl
        ], { stdio: 'ignore' });

        entry.child = child;
        child.once('close', () => {
          if (this.manual.get(id) === entry) this.manual.delete(id);
          finish();
        });
        await new Promise((resolve, reject) => {
          child.once('spawn', resolve);
          child.once('error', reject);
        });
        entry.opening = false;

        return { opened: true, id, url: safeUrl };
      });
    } catch (error) {
      if (this.manual.get(id) === entry) this.manual.delete(id);
      finish();
      if (error instanceof AppError) throw error;
      throw new AppError(`无法打开手动 Chrome：${error.message}`, { code: 'browser_unavailable', status: 500 });
    }
  }

  /** 向手动打开的沙盒 Chrome 窗口发送 WM_CLOSE 优雅关闭，归还占用。 */
  async closeManual(sandboxId) {
    const entry = this.manual.get(sandboxId);
    if (!entry) return { closed: true };
    if (entry.opening || !entry.child) {
      throw busyError('手动浏览器正在启动中，请稍候再试');
    }
    const { child, done } = entry;
    if (child.exitCode === null && child.signalCode === null) {
      await requestWindowClose(child.pid);
    }
    const closed = await Promise.race([done.then(() => true), delay(5000, false, { ref: false })]);
    if (!closed) {
      throw busyError('请在手动打开的 Chrome 窗口中确认关闭后重试');
    }
    return { closed: true };
  }

  /** 清理某个沙盒的独立 Profile 缓存（用于重置 Cookie/登录态）。 */
  async resetProfile(sandboxId) {
    if (this.manual.has(sandboxId) || this.busy.has(sandboxId)) {
      throw busyError('该沙盒正在使用，请先关闭窗口或等待采集结束');
    }
    const directory = join(this.root, sandboxId);
    const rel = relative(this.root, directory);
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || /[\\/]/.test(rel)) {
      throw new AppError('沙盒目录路径无效', { status: 400 });
    }
    return await this.#runExclusive(sandboxId, async () => {
      if (this.manual.has(sandboxId)) throw busyError('该沙盒正在使用，请先关闭窗口');
      await this.#closeResident(sandboxId);
      try {
        await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch {
        throw busyError('无法清理沙盒目录，请确认相关 Chrome 窗口已完全退出');
      }
      return { cleared: true };
    });
  }

  findChrome() {
    const paths = this.chromePath
      ? [this.chromePath]
      : [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
          .filter(Boolean)
          .map(base => join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    const executable = paths.find(existsSync);
    if (!executable) {
      throw new AppError('未找到本机 Google Chrome，请安装 Chrome 或设置环境变量 FINSOFT_CHROME', {
        code: 'browser_unavailable',
        status: 409
      });
    }
    return executable;
  }

  /** 退出时先等待采集，再关闭本软件启动的浏览器，避免手动窗口无限期占用数据目录。 */
  async closeAll() {
    await Promise.all([...this.busy.values()].map(b => b.done.catch(() => {})));
    await Promise.allSettled([
      this.sleepAllResidents(),
      ...[...this.manual.entries()].map(async ([id, entry]) => {
        try {
          await this.closeManual(id);
        } catch {
          const child = entry.child;
          if (child?.exitCode === null && child.signalCode === null) {
            child.kill();
            await Promise.race([entry.done, delay(1000, undefined, { ref: false })]);
          }
          child?.unref();
          if (this.manual.get(id) === entry) this.manual.delete(id);
        }
      })
    ]);
  }
}

/** 仅允许 https/http 或 about:blank，防止以 `--` 开头的 Chrome 命令行参数注入。 */
export function validateSafeHttpUrl(raw) {
  if (raw === 'about:blank') return raw;
  if (typeof raw !== 'string' || raw.startsWith('-')) {
    throw new AppError('沙盒目标地址无效', { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError('沙盒目标地址无效', { status: 400 });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new AppError('仅允许打开 http 或 https 网址', { status: 400 });
  }
  return parsed.href;
}

/** 从本机 Chrome 安装目录读取真实主版本号，使 UA 与 sec-ch-ua 保持一致。 */
function detectChromeMajorVersion(executablePath) {
  try {
    const entries = readdirSync(dirname(executablePath), { withFileTypes: true });
    const versions = entries
      .filter(e => e.isDirectory() && /^\d+\.\d+\.\d+\.\d+$/.test(e.name))
      .map(e => Number(e.name.split('.')[0]))
      .filter(Number.isFinite)
      .sort((a, b) => b - a);
    if (versions.length > 0) return versions[0];
  } catch {
    // fallback below
  }
  return 135;
}

/** Windows 优雅关闭指定 PID 的顶层可见窗口（发送 WM_CLOSE）。 */
async function requestWindowClose(pid) {
  const script = `
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class FinSoftWindowCloser {
    private delegate bool WindowCallback(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
    public static void Close(uint pid) {
        EnumWindows((window, state) => {
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            if (owner == pid && IsWindowVisible(window)) PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
            return true;
        }, IntPtr.Zero);
    }
}
'@
[FinSoftWindowCloser]::Close([uint32]$env:FINSOFT_BROWSER_PID)
`;
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      env: { ...process.env, FINSOFT_BROWSER_PID: String(pid) },
      windowsHide: true,
      timeout: 3_000
    });
  } catch {
    throw busyError('无法自动关闭手动 Chrome，请直接点击浏览器关闭按钮');
  }
}
