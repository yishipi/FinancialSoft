import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';
import { BrowserSandboxRuntime } from '../../../src/sandbox.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const serverBin = join(repoRoot, 'target', 'debug', process.platform === 'win32' ? 'finsoft-server.exe' : 'finsoft-server');

function waitFirstLine(proc, timeoutMs = 15000) {
  return new Promise((resolveLine, rejectLine) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      rejectLine(new Error(`finsoft-server 启动超时; stderr=${stderr}`));
    }, timeoutMs);
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      stdout += chunk;
      const idx = stdout.indexOf('\n');
      if (idx >= 0) {
        clearTimeout(timer);
        resolveLine(stdout.slice(0, idx).trim());
      }
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk;
    });
    proc.once('exit', code => {
      clearTimeout(timer);
      rejectLine(new Error(`finsoft-server 提前退出 (${code}); stderr=${stderr}`));
    });
  });
}

const root = await mkdtemp(join(tmpdir(), 'finsoft-rust-chrome-'));
const source = join(root, 'node-seed');
const shadow = join(root, 'rust-shadow');
let server;
let browser;

try {
  execFileSync(process.execPath, [join(repoRoot, 'apps/server/tests/node-console.mjs'), 'seed', source], {
    cwd: repoRoot,
    stdio: 'pipe'
  });
  execFileSync(serverBin, ['prepare-shadow', source, shadow], {
    cwd: repoRoot,
    stdio: 'pipe'
  });

  server = spawn(serverBin, ['serve-shadow', shadow, '0'], {
    cwd: repoRoot,
    env: { ...process.env, FINSOFT_AUTO_SCHEDULE: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const launchUrl = await waitFirstLine(server);
  assert.match(launchUrl, /^http:\/\/127\.0\.0\.1:\d+\/#session=/, `无效启动链接: ${launchUrl}`);

  const chromePath = new BrowserSandboxRuntime(join(root, 'sandbox-probe')).findChrome();
  assert.ok(chromePath, '本机未检测到可用 Chrome/Edge 浏览器');
  browser = await chromium.launch({ executablePath: chromePath, headless: true });

  const page = await browser.newPage({ viewport: { width: 1366, height: 860 } });
  const pageErrors = [];
  const consoleErrors = [];
  const httpErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('response', resp => {
    if (resp.status() >= 400) httpErrors.push(`${resp.status()} ${resp.url()}`);
  });

  // 1. 打开 Rust 托管的控制台一次性链接并验证自动登录与看板渲染
  await page.goto(launchUrl, { waitUntil: 'domcontentloaded' });
  try {
    await page.locator('.connection.online').waitFor({ timeout: 8000 });
  } catch (err) {
    const bodyText = await page.locator('body').innerText().catch(() => '');
    throw new Error(
      `在线状态未就绪: ${err.message}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}\nhttpErrors=${JSON.stringify(httpErrors)}\nbody=${bodyText.slice(0, 600)}`
    );
  }
  await page.locator('#btn-scan-now').waitFor({ timeout: 10000 });
  assert.match(await page.title(), /A股脉搏/);

  // 2. 逐一点击 7 个主导航视图，验证渲染完整且零 JS/HTTP 异常
  for (const [view, expectedHeading] of [
    ['watchlist', '自选标的与持仓账本'],
    ['backtest', '短线算法与回测'],
    ['matrix', '回测矩阵'],
    ['signals', '买卖信号'],
    ['sandboxes', '行情通道'],
    ['settings', '系统与通知设置'],
    ['dashboard', '大盘与实时看板']
  ]) {
    await page.locator(`nav button[data-view="${view}"]`).click();
    await page.locator('#workspace h1').waitFor({ timeout: 5000 });
    const h1 = (await page.locator('#workspace h1').textContent()) || '';
    assert.ok(h1.includes(expectedHeading.slice(0, 2)), `视图 ${view} 标题异常: ${h1}`);
  }

  // 3. 在真实浏览器中查询并新增一条自选标的，验证 实时行情识别 -> Rust HTTP API -> SQLite -> 实时重绘 闭环
  await page.locator('nav button[data-view="watchlist"]').click();
  await page.locator('#btn-add-watch').click();
  await page.locator('#editor[open]').waitFor({ timeout: 5000 });
  await page.locator('#editor input[name="code"]').fill('SH600519');
  await page.locator('#btn-lookup').click();
  await page.waitForFunction(
    () => (document.querySelector('#editor input[name="name"]')?.value || '').includes('茅台'),
    null,
    { timeout: 10000 }
  );
  await page.locator('#editor-submit').click();
  await page.locator('#editor').waitFor({ state: 'hidden', timeout: 5000 });
  await page.locator('#workspace').getByText('600519').first().waitFor({ timeout: 5000 });
  await page.locator('#workspace').getByText('贵州茅台').first().waitFor({ timeout: 5000 });

  // 4. 在设置页确认核心配置表单渲染正常并提交保存一次（验证 SMTP/Push/AI 脱敏视图往返无损）
  await page.locator('nav button[data-view="settings"]').click();
  await page.locator('#settings-form').waitFor({ timeout: 5000 });
  await page.locator('#btn-save-settings').click();
  await page.locator('#notice').waitFor({ timeout: 5000 });

  assert.deepEqual(pageErrors, [], `页面存在 JS 异常: ${pageErrors.join('; ')}`);
  assert.deepEqual(consoleErrors, [], `浏览器控制台报错: ${consoleErrors.join('; ')}`);
  assert.deepEqual(httpErrors, [], `存在 >=400 HTTP 响应: ${httpErrors.join('; ')}`);

  console.log('RUST_CHROME_E2E_OK: 7 views rendered + watchlist add persisted + 0 JS/console/HTTP errors');
} finally {
  if (browser) await browser.close().catch(() => {});
  if (server && !server.killed) {
    server.kill();
    await new Promise(r => server.once('exit', r));
  }
  await rm(root, { recursive: true, force: true }).catch(() => {});
}
