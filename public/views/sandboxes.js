import { esc, fmtTime } from '../format.js';
import { OFFLINE_QUOTE_REASON } from './shared.js';

const MODE_LABELS = {
  native: '原生 Rust HTTP 直连 (native)',
  direct: '纯 HTTP 直连 · 免浏览器免网关 (direct)',
  sandbox: '仅浏览器沙盒 (sandbox)',
  hybrid: '混合灰度 (hybrid)',
  gateway: '纯行情网关 · 免浏览器 (gateway)'
};

const MODE_OPTIONS = [
  ['direct', '纯 HTTP 直连（推荐）'],
  ['sandbox', '仅沙盒'],
  ['hybrid', '混合灰度'],
  ['gateway', '纯网关（免浏览器）']
];

const CAPABILITY_LABELS = {
  quotes: '实时报价',
  'daily:raw': '不复权日 K',
  'daily:qfq': '前复权日 K',
  overview: '大盘全景',
  fundFlow: '主力资金',
  announcements: '官方公告'
};

// 跨 8 秒轮询重绘保留进行中的操作锁，避免双击与并发重入。
const pendingActions = new Set();
let switchingTargetMode = '';

function renderGatewaySection(gw, offline) {
  const mode = gw?.mode || 'sandbox';
  const modeLabel = MODE_LABELS[mode] || mode;
  const configuredMode = gw?.configuredMode || mode;
  const configuredLabel = MODE_LABELS[configuredMode] || configuredMode;
  const isNative = mode === 'native';
  const isDirect = mode === 'direct';
  const active = mode === 'hybrid' || mode === 'gateway';
  const switchingMode = pendingActions.has('gateway:mode');
  const statusBadge = offline
    ? '<span class="badge warn">服务离线</span>'
    : switchingMode
      ? '<span class="badge busy">切换通道中</span>'
      : isNative
        ? '<span class="badge ok">原生直连就绪</span>'
        : isDirect
          ? '<span class="badge ok">纯直连就绪</span>'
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
        const caps = Object.entries(info?.capabilities ?? {}).filter(([cap]) => Object.hasOwn(CAPABILITY_LABELS, cap));
        const badges = caps.length
          ? caps.map(([cap, meta]) => {
              const label = CAPABILITY_LABELS[cap];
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

  const addressDesc = isNative
    ? '原生 Rust 服务端直接发起 HTTP 行情采集，无需浏览器沙盒与 Python 网关'
    : isDirect
      ? '原生 Node HTTP 直连同花顺 / 腾讯 / 新浪 / 东财，零 Chrome 与 Python 子进程开销'
      : !active
        ? '切至纯 HTTP 直连可彻底免浏览器与网关；或切至混合/纯网关拉起 Python 网关'
        : gw.managed
          ? `进程状态：${gw.running ? '运行中' : '未运行'} · 重启次数：${gw.restartAttempts || 0}${gw.circuitOpen ? ' · 熔断器开启' : ''}`
          : `外置服务：${gw.ready ? '在线可达' : '暂不可达'}${gw.circuitOpen ? ' · 熔断器开启' : ''}`;

  const probingGateway = pendingActions.has('gateway:probe');
  const modeButtons = MODE_OPTIONS.map(([id, label]) => {
    const selected = mode === id;
    const busyThis = switchingMode && switchingTargetMode === id;
    const disabled = offline || switchingMode || probingGateway;
    const savingOnly = selected && configuredMode !== mode;
    const buttonLabel = savingOnly ? label + '（保存）' : label;
    return `<button class="small ${selected ? 'primary' : ''}" data-market-mode="${id}" aria-pressed="${selected ? 'true' : 'false'}" ${disabled ? 'disabled' : ''}>${busyThis ? '处理中…' : buttonLabel}</button>`;
  }).join('');

  return `
    <section class="section">
      <div class="section-header">
        <div>
          <h2>行情采集通道（纯直连 / 沙盒 / Python 网关）</h2>
          <p>切换后自动保存。推荐使用「纯 HTTP 直连」，无需启动 Chrome 沙盒和 Python 行情网关</p>
        </div>
        <div class="actions">
          ${statusBadge}
          ${isNative ? '' : `<div class="filters" role="group" aria-label="行情采集通道切换">${modeButtons}</div>`}
          ${active ? `<button class="small" data-probe-gateway ${offline || probingGateway || switchingMode ? 'disabled' : ''}>${probingGateway ? '探测中…' : '探测网关健康'}</button>` : ''}
        </div>
      </div>
      <div class="section-body">
        ${gw?.envOverride ? '<div class="hint mb-8">启动时 <code>FINSOFT_MARKET_MODE</code> 优先于已保存模式。移除环境变量后，重启将使用已保存模式。</div>' : ''}
        <div class="algo-grid">
          <div class="algo-card">
            <header><h3>当前运行模式</h3></header>
            <div class="algo-metric">${esc(modeLabel)}</div>
            <div class="algo-desc">已保存模式 <strong>${esc(configuredLabel)}</strong></div>
            <div class="algo-desc">${isNative ? '原生 Rust 内置 HTTP 行情采集，不依赖浏览器沙盒或 Python 网关' : isDirect ? '纯原生 HTTP 直连（同花顺 + 腾讯 + 新浪），仅偶发验证页时按需弹出浏览器' : active ? (gw.managed ? `Node 托管子进程${gw.pid ? ` · PID ${gw.pid}` : ''}` : '外置独立网关服务') : '当前走浏览器沙盒采集；点击上方按钮可实时热切至纯 HTTP 直连或网关'}</div>
          </div>
          <div class="algo-card">
            <header><h3>通道地址与自愈</h3></header>
            <div class="algo-metric">${esc(isNative ? '原生 Rust HTTP 直连' : isDirect ? '原生 HTTP 直连' : active ? (gw.baseUrl || 'http://127.0.0.1:43229') : '未连接')}</div>
            <div class="algo-desc">${esc(addressDesc)}</div>
          </div>
          <div class="algo-card">
            <header><h3>运行诊断</h3></header>
            <div class="algo-metric">${offline ? '本机服务离线' : gw?.lastError ? '存在异常' : (isNative || isDirect) ? '直连正常' : (active ? (gw.ready ? '健康正常' : '等待探活') : '沙盒模式')}</div>
            <div class="algo-desc">${esc(offline ? OFFLINE_QUOTE_REASON : (gw?.lastError || (isNative ? '原生 Rust 直连运行中，零 Chrome/Python 进程开销' : isDirect ? '零浏览器/网关常驻内存，默认启用同花顺批量日线与异常惰性双源复核' : active ? '暂无告警；切回 sandbox/direct 时自动隔离异域日线缓存，持仓账本零丢失' : '无网关报错')))}</div>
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
  if (state.data.dataEngine === 'simple') {
    workspace.innerHTML = `
      <div class="page-heading"><div><h1>行情通道</h1><p>当前使用极简直连引擎</p></div></div>
      <section class="section"><div class="section-body">
        <p>行情通过 HTTP 直连数据源。日 K 收盘价由两个独立来源核验。</p>
        ${offline ? `<p class="hint">${esc(OFFLINE_QUOTE_REASON)}</p>` : ''}
      </div></section>`;
    return;
  }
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
                  <td><span class="badge ${badgeCls}">${esc(badgeLabel)}</span>${!offline && st.lastError ? `<div class="hint down">${esc(st.lastError)}</div>` : ''}</td>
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

  workspace.querySelectorAll('[data-market-mode]').forEach(btn => {
    btn.onclick = () => {
      const targetMode = btn.dataset.marketMode;
      const currentMode = marketGateway?.mode || 'sandbox';
      const savingOnly = targetMode === currentMode;
      if (!targetMode || pendingActions.has('gateway:mode') ||
          (savingOnly && targetMode === (marketGateway?.configuredMode || currentMode))) return;
      switchingTargetMode = targetMode;
      return withPendingLock('gateway:mode', async () => {
        try {
          const label = MODE_LABELS[targetMode] || targetMode;
          notify(savingOnly ? `正在保存 ${label}…` : `正在切换至 ${label}…`);
          const res = await api.setMarketMode({ mode: targetMode });
          notify(`${savingOnly ? '已保存' : '已切换并保存'} ${MODE_LABELS[res.mode] || res.mode}`);
          await refresh(true);
        } catch (err) {
          if (err.status === 401) return;
          notify(err.message, true);
        } finally {
          switchingTargetMode = '';
        }
      });
    };
  });

  const gwProbeBtn = workspace.querySelector('[data-probe-gateway]');
  if (gwProbeBtn) {
    gwProbeBtn.onclick = () => withPendingLock('gateway:probe', async () => {
      try {
        notify('正在探测 Python 行情网关健康状态…');
        const res = await api.probeGateway({});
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
          const res = await api.probeSandbox({ id });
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
      return withPendingLock(`sb:${id}`, () => runAction('openSandbox', { id }, '已打开独立沙盒 Chrome，登录完成后关闭窗口即可复用会话'));
    };
  });
  workspace.querySelectorAll('[data-close-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.closeSb;
      return withPendingLock(`sb:${id}`, () => runAction('closeSandbox', { id }, '已请求关闭手动 Chrome 窗口'));
    };
  });
  workspace.querySelectorAll('[data-sleep-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.sleepSb;
      return withPendingLock(`sb:${id}`, () => runAction('sleepSandbox', { id }, '沙盒已休眠并释放浏览器进程'));
    };
  });
  workspace.querySelectorAll('[data-reset-sb]').forEach(btn => {
    btn.onclick = () => {
      const id = btn.dataset.resetSb;
      if (confirm('确认清空该沙盒的 Chrome Profile 缓存与登录态？')) {
        return withPendingLock(`sb:${id}`, () => runAction('resetSandbox', { id }, '沙盒缓存已清理'));
      }
    };
  });
}
