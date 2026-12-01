import { esc, fmtTime } from '../format.js';
import { OFFLINE_QUOTE_REASON } from './shared.js';

const MODE_LABELS = {
  sandbox: '仅浏览器沙盒 (sandbox)',
  hybrid: '混合灰度 (hybrid)',
  gateway: '纯行情网关 · 免浏览器 (gateway)'
};

const CAPABILITY_LABELS = {
  quotes: '实时报价',
  'daily:raw': '不复权日 K',
  'daily:qfq': '前复权日 K',
  overview: '大盘全景',
  fundFlow: '主力资金',
  announcements: '官方公告',
  intraday: '分钟 K'
};

// 跨 8 秒轮询重绘保留进行中的操作锁，避免双击与并发重入。
const pendingActions = new Set();

function renderGatewaySection(gw, offline) {
  const mode = gw?.mode || 'sandbox';
  const modeLabel = MODE_LABELS[mode] || mode;
  const active = mode !== 'sandbox';
  const statusBadge = offline
    ? '<span class="badge warn">服务离线</span>'
    : !active
      ? '<span class="badge">未启用</span>'
      : gw.circuitOpen
        ? '<span class="badge error">熔断降级中</span>'
        : gw.ready
          ? '<span class="badge ok">运行就绪</span>'
          : '<span class="badge warn">未就绪</span>';

  const providers = gw?.providers && typeof gw.providers === 'object' ? Object.entries(gw.providers) : [];
  const providerRows = providers.length
    ? providers.map(([vendor, info]) => {
        const caps = info?.capabilities && typeof info.capabilities === 'object' ? Object.entries(info.capabilities) : [];
        const badges = caps.length
          ? caps.map(([cap, meta]) => {
              const label = CAPABILITY_LABELS[cap] || cap;
              const cls = meta?.ready ? 'ok' : 'error';
              const stamp = meta?.lastSuccessAt ? ` · ${fmtTime(meta.lastSuccessAt)}` : '';
              return `<span class="badge ${cls}">${esc(label)}${esc(stamp)}</span>`;
            }).join('')
          : '<span class="hint">尚无取数记录</span>';
        return `
          <tr>
            <td><strong>${esc(info?.upstreamVendor || vendor)}</strong></td>
            <td><div class="chip-row">${badges}</div></td>
          </tr>`;
      }).join('')
    : '';

  const addressDesc = !active
    ? '启用 hybrid / gateway 后自动拉起并定期探活'
    : gw.managed
      ? `进程状态：${gw.running ? '运行中' : '未运行'} · 重启次数：${gw.restartAttempts || 0}${gw.circuitOpen ? ' · 熔断器开启' : ''}`
      : `外置服务：${gw.ready ? '在线可达' : '暂不可达'}${gw.circuitOpen ? ' · 熔断器开启' : ''}`;

  const probingGateway = pendingActions.has('gateway:probe');

  return `
    <section class="section">
      <div class="section-header">
        <div>
          <h2>Python 行情网关</h2>
          <p>通过环境变量 FINSOFT_MARKET_MODE=sandbox|hybrid|gateway 切换采集通道；gateway 模式下全程不启动 Chrome 沙盒</p>
        </div>
        <div class="actions">
          ${statusBadge}
          ${active ? `<button class="small primary" data-probe-gateway ${offline || probingGateway ? 'disabled' : ''}>${probingGateway ? '探测中…' : '探测网关健康'}</button>` : ''}
        </div>
      </div>
      <div class="section-body">
        <div class="algo-grid">
          <div class="algo-card">
            <header><h3>当前运行模式</h3></header>
            <div class="algo-metric">${esc(modeLabel)}</div>
            <div class="algo-desc">${active ? (gw.managed ? `Node 托管子进程${gw.pid ? ` · PID ${gw.pid}` : ''}` : '外置独立网关服务') : '默认走浏览器沙盒采集；设置 hybrid 可平滑灰度'}</div>
          </div>
          <div class="algo-card">
            <header><h3>网关地址与自愈</h3></header>
            <div class="algo-metric">${esc(active ? (gw.baseUrl || 'http://127.0.0.1:43229') : '未连接')}</div>
            <div class="algo-desc">${esc(addressDesc)}</div>
          </div>
          <div class="algo-card">
            <header><h3>运行诊断</h3></header>
            <div class="algo-metric">${offline ? '本机服务离线' : gw?.lastError ? '存在异常' : (active ? (gw.ready ? '健康正常' : '等待探活') : '沙盒模式')}</div>
            <div class="algo-desc">${esc(offline ? OFFLINE_QUOTE_REASON : (gw?.lastError || (active ? '暂无告警；回滚到 sandbox 时自动隔离网关日线缓存' : '无网关报错')))}</div>
          </div>
        </div>
        ${providerRows ? `
          <div class="table-scroll mt-12">
            <table>
              <thead><tr><th>独立上游供应商</th><th>能力健康与最近成功时间</th></tr></thead>
              <tbody>${providerRows}</tbody>
            </table>
          </div>` : ''}
      </div>
    </section>
  `;
}

/** 渲染并管理 Python 行情网关与浏览器沙盒。 */
export function renderSandboxes({ workspace, state, api, notify, render, refresh, runAction }) {
  const { sandboxes, sandboxStates, marketGateway } = state.data;
  const offline = Boolean(state.offline);
  const stateMap = Object.fromEntries(sandboxStates.map(s => [s.id, s]));

  const withPendingLock = async (key, task) => {
    if (pendingActions.has(key)) return;
    pendingActions.add(key);
    if (state.view === 'sandboxes') render();
    try {
      await task();
    } finally {
      pendingActions.delete(key);
      if (state.view === 'sandboxes' && !state.sessionExpired) render();
    }
  };

  workspace.innerHTML = `
    <div class="page-heading">
      <div>
        <h1>行情通道与浏览器沙盒</h1>
        <p>统一观测 Python 行情网关健康态与独立 Chrome Profile 沙盒状态；hybrid/gateway 模式优先经由本地网关采集</p>
      </div>
    </div>

    ${offline ? `<div class="section alert-banner"><div class="section-body"><strong>${esc(OFFLINE_QUOTE_REASON)}</strong><p class="hint mt-4">当前仅展示最近一次缓存状态，恢复连接后自动刷新。</p></div></div>` : ''}

    ${renderGatewaySection(marketGateway, offline)}

    <section class="section">
      <div class="section-header">
        <div>
          <h2>浏览器沙盒管理</h2>
          <p>独立 Chrome Profile 隔离架构：需要登录或过验证时可一键打开可见 Chrome；gateway 模式下默认保持休眠</p>
        </div>
      </div>
      <div class="table-scroll">
        <table>
          <thead><tr><th>沙盒数据源</th><th>实时状态</th><th>最近探测</th><th>说明</th><th>操作</th></tr></thead>
          <tbody>
            ${sandboxes.map(sb => {
              const st = stateMap[sb.id] || { state: 'idle', label: '休眠待命' };
              const badgeCls = offline ? 'warn' : st.state === 'resident' ? 'ok' : st.state === 'manual' ? 'warn' : st.state === 'collecting' ? 'busy' : '';
              const badgeLabel = offline ? '服务离线' : st.label;
              const safeId = esc(sb.id);
              const busy = offline || pendingActions.has(`sb:${sb.id}`);
              return `
                <tr>
                  <td><strong>${esc(sb.label)}</strong><div class="hint">${esc(sb.homeUrl)}</div></td>
                  <td><span class="badge ${badgeCls}">${esc(badgeLabel)}</span></td>
                  <td>
                    <div>${esc(sb.lastStatus || 'idle')}</div>
                    <div class="hint">${sb.lastCheckedAt ? fmtTime(sb.lastCheckedAt) : '尚未探测'}</div>
                  </td>
                  <td class="notes-cell"><span class="hint">${esc(sb.notes)}</span></td>
                  <td>
                    <div class="actions">
                      <button class="small primary" data-probe="${safeId}" ${busy ? 'disabled' : ''}>连通探测</button>
                      ${st.state === 'manual'
                        ? `<button class="small" data-close-sb="${safeId}" ${busy ? 'disabled' : ''}>关闭手动窗口</button>`
                        : `<button class="small" data-open-sb="${safeId}" ${busy ? 'disabled' : ''}>打开浏览器登录</button>`}
                      ${st.state === 'resident' ? `<button class="small" data-sleep-sb="${safeId}" ${busy ? 'disabled' : ''}>休眠释放内存</button>` : ''}
                      <button class="small danger" data-reset-sb="${safeId}" ${busy ? 'disabled' : ''}>清理缓存</button>
                    </div>
                  </td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;

  const gwProbeBtn = workspace.querySelector('[data-probe-gateway]');
  if (gwProbeBtn) {
    gwProbeBtn.onclick = () => withPendingLock('gateway:probe', async () => {
      try {
        notify('正在探测 Python 行情网关健康状态…');
        const res = await api('/api/gateway/probe', {});
        notify(res.ready ? `行情网关健康就绪 (${res.baseUrl})` : `行情网关未就绪：${res.lastError || '请检查进程'}`, !res.ready);
        await refresh(true);
      } catch (err) {
        if (err.status === 401) return;
        notify(err.message, true);
      }
    });
  }

  workspace.querySelectorAll('[data-probe]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.probe;
      return withPendingLock(`sb:${id}`, async () => {
        try {
          notify('正在通过沙盒 Chrome 探测数据源连通性…');
          const res = await api('/api/sandboxes/probe', { id });
          notify(`探测成功 (${res.elapsedMs}ms)：${res.detail}`);
          await refresh(true);
        } catch (err) {
          if (err.status === 401) return;
          notify(err.message, true);
        }
      });
    };
  });
  workspace.querySelectorAll('[data-open-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.openSb;
      return withPendingLock(`sb:${id}`, () => runAction('/api/sandboxes/open', { id }, '已打开独立沙盒 Chrome，登录完成后关闭窗口即可复用会话'));
    };
  });
  workspace.querySelectorAll('[data-close-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.closeSb;
      return withPendingLock(`sb:${id}`, () => runAction('/api/sandboxes/close', { id }, '已请求关闭手动 Chrome 窗口'));
    };
  });
  workspace.querySelectorAll('[data-sleep-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.sleepSb;
      return withPendingLock(`sb:${id}`, () => runAction('/api/sandboxes/sleep', { id }, '沙盒已休眠并释放浏览器进程'));
    };
  });
  workspace.querySelectorAll('[data-reset-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.resetSb;
      if (confirm('确认清空该沙盒的 Chrome Profile 缓存与登录态？')) {
        return withPendingLock(`sb:${id}`, () => runAction('/api/sandboxes/reset', { id }, '沙盒缓存已清理'));
      }
    };
  });
}
