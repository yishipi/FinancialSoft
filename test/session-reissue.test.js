import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleTerminalCommand, startApp, TERMINAL_OPEN_HINT } from '../src/main.js';

const tokenOf = url => new URL(url).hash.slice('#session='.length);

test('npm start 终端 open 重签链接：新链接可登录、旧链接作废、已有会话不受影响', async () => {
  const root = await mkdtemp(join(tmpdir(), 'finsoft-session-reissue-'));
  const app = await startApp({ root, port: 0, autoSchedule: false, autoDailyReview: false });
  try {
    const exchange = token => fetch(`${app.origin}/api/session`, {
      method: 'POST',
      headers: { Origin: app.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ token })
    });
    const state = session => fetch(`${app.origin}/api/state?health=1`, { headers: { Authorization: `Bearer ${session}` } });

    const first = tokenOf(app.launchUrl);
    const login = await exchange(first);
    assert.equal(login.status, 200);
    const { session } = await login.json();
    assert.equal((await exchange(first)).status, 401, '启动链接只能兑换一次');

    const printed = [];
    assert.equal(handleTerminalCommand(app, '  OPEN \r', line => printed.push(line)), true);
    assert.equal(printed.length, 1);
    const url = printed[0].match(/(http:\/\/127\.0\.0\.1:\d+\/#session=\S+)/)?.[1];
    assert.ok(url, '应打印新的本机控制台链接');
    assert.ok(url.startsWith(`${app.origin}/#session=`));

    const unused = tokenOf(url);
    assert.equal(handleTerminalCommand(app, 'open', line => printed.push(line)), true);
    assert.equal((await exchange(unused)).status, 401, '再次重签后未使用的旧链接作废');

    const latest = printed.at(-1).match(/#session=(\S+)/)[1];
    const relogin = await exchange(latest);
    assert.equal(relogin.status, 200);
    assert.equal((await relogin.json()).session, session, '重签不轮换会话，不踢掉已打开的页面');
    assert.equal((await state(session)).status, 200);

    const unauth = await fetch(`${app.origin}/api/state?health=1`);
    assert.equal(unauth.status, 401);
    assert.match((await unauth.json()).error, /输入 open 回车/);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('终端命令：空行静默，未知命令给出提示，不签发链接', () => {
  let issued = 0;
  const app = { issueLaunchUrl: () => { issued++; return 'http://127.0.0.1:1/#session=x'; } };
  const printed = [];
  assert.equal(handleTerminalCommand(app, '', line => printed.push(line)), false);
  assert.equal(handleTerminalCommand(app, '   ', line => printed.push(line)), false);
  assert.deepEqual(printed, []);
  assert.equal(handleTerminalCommand(app, 'scan', line => printed.push(line)), false);
  assert.equal(printed.length, 1);
  assert.ok(printed[0].includes(TERMINAL_OPEN_HINT));
  assert.equal(issued, 0);
});
