import { channelLabel, esc } from '../format.js';

/** 渲染系统配置和通知通道。 */
export function renderSettings({ workspace, state, runAction, strategyLabel }) {
  const s = state.data.settings;
  const p = s.push || { bark: {}, wxpusher: {}, pushplus: {}, serverchan: {} };
  const dr = s.dailyReview || {};
  const ht = s.hithink || {};
  const { dataEngine, configuredDataEngine, nextDataEngine, dataEngineEnvOverride, marketGateway } = state.data;
  const canSetEngine = Boolean(dataEngine && marketGateway?.mode !== 'native');
  const engineLabel = value => value === 'simple' ? '极简直连' : '传统多通道';
  state.settingsDirty = false;
  workspace.innerHTML = `
    <div class="page-heading sticky-heading">
      <div>
        <h1>系统与通知设置</h1>
        <p>配置全局决策算法（保留全部历史算法随时切换）、iPhone Bark 秒推、个人微信推送、SMTP 邮件、可选大模型与本地盘后复盘${s.configFile ? ` · 明文配置：<code>${esc(s.configFile)}</code>` : ''}</p>
      </div>
      <div class="actions">
        <span id="settings-dirty-tag" class="dirty-tag" hidden>有未保存更改</span>
        <button class="primary" id="btn-save-settings" type="submit" form="settings-form">保存全部设置</button>
      </div>
    </div>

    <div class="filter-bar" role="group" aria-label="设置分类">
      <button type="button" class="seg-btn" data-settings-tab="general">常规与交易</button>
      <button type="button" class="seg-btn" data-settings-tab="messages">消息与推送</button>
      <button type="button" class="seg-btn" data-settings-tab="sources">AI 与数据源</button>
    </div>
    <form id="settings-form" novalidate>
      <div data-settings-group="general" class="settings-grid">
      <section class="section">
        <div class="section-header"><h2>扫描与行情设置</h2></div>
        <div class="section-body field-grid">
          ${canSetEngine ? `
            <label>行情引擎（保存后重启生效）
              <select name="dataEngine">
                <option value="legacy" ${configuredDataEngine === 'legacy' ? 'selected' : ''}>传统多通道</option>
                <option value="simple" ${configuredDataEngine === 'simple' ? 'selected' : ''}>极简直连</option>
              </select>
            </label>
            <p class="hint">当前运行：${engineLabel(dataEngine)}。重启后：${engineLabel(nextDataEngine)}。${dataEngineEnvOverride
              ? ' 重启时由 <code>FINSOFT_DATA_ENGINE</code> 决定。' : ''}</p>` : ''}
          <label>盘中扫描间隔（秒，自动 ±15% 随机抖动）
            <input name="scanIntervalSeconds" type="number" min="10" max="3600" value="${s.scanIntervalSeconds}">
          </label>
          <label>同信号冷却时间（分钟）
            <input name="alertCooldownMinutes" type="number" min="1" max="1440" value="${s.alertCooldownMinutes}">
          </label>
          <label class="check full"><input name="scanOutsideTradingHours" type="checkbox" ${s.scanOutsideTradingHours ? 'checked' : ''}> 非交易时段也继续定时扫描（调试时可勾）</label>
          ${dataEngine !== 'simple' ? `<label class="check full"><input name="autoSleepSandbox" type="checkbox" ${s.autoSleepSandbox ? 'checked' : ''}> 非交易时段自动休眠后台沙盒，手动探测启动的主沙盒保持就绪</label>
          <label class="check full"><input name="hideAutomation" type="checkbox" ${s.hideAutomation ? 'checked' : ''}> 移除浏览器 --enable-automation 自动化标记</label>` : ''}
          <label class="full">额外法定节假日休市日期（逗号/换行分隔 YYYY-MM-DD）
            <textarea name="holidays" placeholder="例如：2026-10-01, 2026-10-02">${esc(s.holidays || '')}</textarea>
          </label>
        </div>
      </section>

      <section class="section">
        <div class="section-header"><h2>多维买卖阈值与全局算法切换</h2></div>
        <div class="section-body field-grid">
          <label class="full">全局默认决策模式（各标的仍可在自选/回测页单独绑定专属算法）
            <select name="strategyMode">
              ${state.data.strategies.global.map(id => `<option value="${esc(id)}" ${(s.strategyMode || 'balanced') === id ? 'selected' : ''}>${esc(strategyLabel(id))}</option>`).join('')}
            </select>
          </label>
          <label>建议买入阈值（分）<input name="buyThreshold" type="number" min="51" max="95" value="${s.buyThreshold}"></label>
          <label>强烈买入阈值（分）<input name="strongBuyThreshold" type="number" min="60" max="99" value="${s.strongBuyThreshold}"></label>
          <label>建议卖出阈值（分）<input name="sellThreshold" type="number" min="5" max="49" value="${s.sellThreshold}"></label>
          <label>强烈卖出阈值（分）<input name="strongSellThreshold" type="number" min="1" max="40" value="${s.strongSellThreshold}"></label>
          <label class="full">推送提醒触发级别
            <select name="alertMinLevel">
              <option value="actionable" ${s.alertMinLevel === 'actionable' ? 'selected' : ''}>买入 / 卖出 / 强买 / 强卖（推荐）</option>
              <option value="strong" ${s.alertMinLevel === 'strong' ? 'selected' : ''}>仅强烈买入 / 强烈卖出</option>
              <option value="all" ${s.alertMinLevel === 'all' ? 'selected' : ''}>全部信号</option>
            </select>
          </label>
          <label class="check full"><input name="alertOnMarketSignal" type="checkbox" ${s.alertOnMarketSignal ? 'checked' : ''}> 大盘触发买卖信号时自动推送</label>
          ${state.data.capabilities?.coreIntradayT0 ? `<label class="full">默认持仓做 T 模式
            <select name="intradayT0DefaultPolicy">${[['conservative','保守（随主策略）'],['off','关闭'],['core_t0','底仓做 T']]
              .map(([key,title]) => `<option value="${key}" ${s.intradayT0DefaultPolicy === key ? 'selected' : ''}>${title}</option>`).join('')}</select>
            <span class="hint">可在持仓详情单独设置，当前覆盖 ${state.data.intradayT0PolicySummary?.overridden ?? 0} 只持仓</span>
          </label>` : ''}
          ${Object.hasOwn(s, 'alertOnIntradayT0') ? `<label class="check full"><input name="alertOnIntradayT0" type="checkbox" ${s.alertOnIntradayT0 ? 'checked' : ''}> 日内做 T 独立提醒（须开启自选提醒，按渠道冷却至少 60 分钟，仅本次运行内记忆，失败后 5 分钟重试）</label>` : ''}
          <label class="check full"><input name="alertOnWatchlistSignal" type="checkbox" ${s.alertOnWatchlistSignal ? 'checked' : ''}> 自选标的触发买卖信号/移动止盈/卖后回接时自动推送</label>
        </div>
      </section>

      <section class="section col-span-all">
        <div class="section-header">
          <div>
            <h2>默认交易费用配置（写入 config.json，支持免五）</h2>
            <p>单标的回测、全算法矩阵、第 9 套成本保护线与 ETF 轮动默认继承此处配置；单次请求显式填写 0 或其他数值时优先生效</p>
          </div>
        </div>
        <div class="section-body field-grid">
          <label>默认单边佣金费率（万分之，出厂 2.5）
            <input name="tradingCosts.commissionWan" type="number" required min="0" max="100" step="any" value="${+((s.tradingCosts?.commissionRate ?? 0.00025) * 10000).toFixed(4)}">
          </label>
          <label>默认最低佣金（元，出厂 5；填 0 表示免五）
            <input name="tradingCosts.minCommission" type="number" required min="0" max="50" step="any" value="${s.tradingCosts?.minCommission ?? 5}">
          </label>
          <label>默认单边滑点（%，出厂 0.1）
            <input name="tradingCosts.slippagePct" type="number" required min="0" max="3" step="any" value="${+((s.tradingCosts?.slippageRate ?? 0.001) * 100).toFixed(4)}">
          </label>
        </div>
      </section>

      </div><div data-settings-group="messages" class="settings-grid" hidden>
      <section class="section col-span-all">
        <div class="section-header">
          <div>
            <h2>iPhone 秒推（Bark）与个人微信推送（支持多通道并行）</h2>
            <p>推荐组合：iPhone 开启 <strong>Bark</strong>（App Store 免费，1秒系统级锁屏弹窗+提示音）+ 微信开启 <strong>WxPusher</strong>（扫码关注即可接收微信服务号消息，免费不限次）</p>
          </div>
        </div>
        <div class="section-body push-grid">
          <div class="push-block">
            <div class="push-head">
              <h3>1. Bark（iPhone 原生 APNs 秒推 · 强推）</h3>
              <button type="button" class="small" data-test-push="bark">测试 Bark</button>
            </div>
            <div class="field-grid">
              <label class="check full"><input name="push.bark.enabled" type="checkbox" ${p.bark?.enabled ? 'checked' : ''}> 启用 Bark iPhone 秒推</label>
              <label class="full">Device Key（在 iPhone Bark App 首页复制）
                <input name="push.bark.deviceKey" type="password" value="${esc(p.bark?.deviceKey || '')}" placeholder="如：aBcDeFgHiJkLmN">
              </label>
              <label>服务地址<input name="push.bark.serverUrl" value="${esc(p.bark?.serverUrl || 'https://api.day.app')}"></label>
              <label>通知级别
                <select name="push.bark.level">
                  <option value="timeSensitive" ${(p.bark?.level || 'timeSensitive') === 'timeSensitive' ? 'selected' : ''}>时效性通知（专注模式穿透）</option>
                  <option value="active" ${p.bark?.level === 'active' ? 'selected' : ''}>标准弹窗响铃</option>
                  <option value="passive" ${p.bark?.level === 'passive' ? 'selected' : ''}>静默进入通知中心</option>
                </select>
              </label>
              <label class="full">提示音（如 bell / alarm / chime / glass）
                <input name="push.bark.sound" value="${esc(p.bark?.sound || 'bell')}">
              </label>
            </div>
          </div>

          <div class="push-block">
            <div class="push-head">
              <h3>2. WxPusher（个人微信秒推 · 免费）</h3>
              <button type="button" class="small" data-test-push="wxpusher">测试 WxPusher</button>
            </div>
            <div class="field-grid">
              <label class="check full"><input name="push.wxpusher.enabled" type="checkbox" ${p.wxpusher?.enabled ? 'checked' : ''}> 启用 WxPusher 微信推送</label>
              <label class="full">appToken（在 wxpusher.zjiecode.com 创建应用获取）
                <input name="push.wxpusher.appToken" type="password" value="${esc(p.wxpusher?.appToken || '')}" placeholder="AT_xxxxxxxx">
              </label>
              <label class="full">接收人 UID（微信扫码关注后获得，多个逗号分隔）
                <input name="push.wxpusher.uids" value="${esc(p.wxpusher?.uids || '')}" placeholder="UID_xxxxxxxx">
              </label>
            </div>
          </div>

          <div class="push-block">
            <div class="push-head">
              <h3>3. PushPlus（微信模板消息推送）</h3>
              <button type="button" class="small" data-test-push="pushplus">测试 PushPlus</button>
            </div>
            <div class="field-grid">
              <label class="check full"><input name="push.pushplus.enabled" type="checkbox" ${p.pushplus?.enabled ? 'checked' : ''}> 启用 PushPlus 微信推送</label>
              <label class="full">Token（在 pushplus.plus 微信扫码获取）
                <input name="push.pushplus.token" type="password" value="${esc(p.pushplus?.token || '')}" placeholder="填入 PushPlus Token">
              </label>
            </div>
          </div>

          <div class="push-block">
            <div class="push-head">
              <h3>4. Server酱（ServerChan 微信推送）</h3>
              <button type="button" class="small" data-test-push="serverchan">测试 Server酱</button>
            </div>
            <div class="field-grid">
              <label class="check full"><input name="push.serverchan.enabled" type="checkbox" ${p.serverchan?.enabled ? 'checked' : ''}> 启用 Server酱 微信推送</label>
              <label class="full">SendKey（在 sct.ftqq.com 获取）
                <input name="push.serverchan.sendKey" type="password" value="${esc(p.serverchan?.sendKey || '')}" placeholder="SCTxxxxxxxx">
              </label>
            </div>
          </div>
        </div>
      </section>

      <section class="section">
        <div class="section-header">
          <h2>SMTP 邮件通知配置（可选备份通道）</h2>
          <button type="button" class="small" id="btn-test-mail">发送测试邮件</button>
        </div>
        <div class="section-body">
          <div class="preset-row">
            <span class="hint">快捷填充：</span>
            <button type="button" class="small" data-smtp-preset="qq">QQ邮箱 (465/SSL)</button>
            <button type="button" class="small" data-smtp-preset="163">163邮箱 (465/SSL)</button>
            <button type="button" class="small" data-smtp-preset="gmail">Gmail (465/SSL)</button>
          </div>
          <div class="field-grid">
            <label class="check full"><input name="smtp.enabled" type="checkbox" ${s.smtp.enabled ? 'checked' : ''}> 启用邮件自动通知</label>
            <label>SMTP 服务器<input name="smtp.host" value="${esc(s.smtp.host)}"></label>
            <label>端口<input name="smtp.port" type="number" min="1" max="65535" value="${s.smtp.port}"></label>
            <label class="check full"><input name="smtp.secure" type="checkbox" ${s.smtp.secure ? 'checked' : ''}> 使用 SSL/TLS 加密连接（465 端口勾选）</label>
            <label>发件邮箱账号<input name="smtp.user" value="${esc(s.smtp.user)}" placeholder="you@qq.com"></label>
            <label>发件人名称或地址<input name="smtp.from" value="${esc(s.smtp.from)}"></label>
            <label>邮箱授权码 / 密码<input name="smtp.pass" type="password" value="${esc(s.smtp.pass)}" placeholder="填入邮箱 SMTP 授权码"></label>
            <label class="full">收件邮箱（多个用逗号分隔）<input name="smtp.to" value="${esc(s.smtp.to)}" placeholder="receiver@example.com"></label>
          </div>
        </div>
      </section>

      </div><div data-settings-group="sources" class="settings-grid" hidden>
      <section class="section">
        <div class="section-header"><h2>AI 接口与信号复核</h2></div>
        <div class="section-body field-grid">
          <label class="check full"><input name="llm.enabled" type="checkbox" ${s.llm.enabled ? 'checked' : ''}> 启用信号的 AI 二次复核</label>
          <label class="check full"><input name="llm.triggerOnAlert" type="checkbox" ${s.llm.triggerOnAlert ? 'checked' : ''}> 触发买卖提醒推送前自动调用 AI 附带研判意见</label>
          <label class="full">API Base URL
            <input name="llm.baseUrl" value="${esc(s.llm.baseUrl)}" placeholder="https://api.deepseek.com/v1">
          </label>
          <label>模型名称<input name="llm.model" value="${esc(s.llm.model)}" placeholder="deepseek-chat"></label>
          <label>超时（秒）<input name="llm.timeoutSeconds" type="number" min="5" max="120" value="${s.llm.timeoutSeconds}"></label>
          <label class="full">API Key<input name="llm.apiKey" type="password" value="${esc(s.llm.apiKey)}" placeholder="sk-..."></label>
        </div>
      </section>

      <section class="section col-span-all">
        <div class="section-header">
          <div>
            <h2>同花顺金融数据 API（可选增强数据源）</h2>
            <p>未启用或未填写 API Key 时自动沿用现有免费双源；启用后参与日线双源交叉核验、个股公告采集，并为每日 AI 盘后复盘提供脱敏快讯与持仓公告上下文</p>
          </div>
        </div>
        <div class="section-body field-grid">
          <label class="check full"><input name="hithink.enabled" type="checkbox" ${ht.enabled ? 'checked' : ''}> 启用同花顺官方 Financial-API（<code>fuyao.aicubes.cn</code>）</label>
          <label class="full">API Base URL（强制 HTTPS）
            <input name="hithink.baseUrl" value="${esc(ht.baseUrl || 'https://fuyao.aicubes.cn')}" placeholder="https://fuyao.aicubes.cn">
          </label>
          <label>API Key（通过 X-api-key 请求头发送，更换地址须重填）
            <input name="hithink.apiKey" type="password" value="${esc(ht.apiKey || '')}" placeholder="在同花顺开放平台申请的 API Key">
          </label>
          <label>超时（秒，5~30）
            <input name="hithink.timeoutSeconds" type="number" min="5" max="30" value="${ht.timeoutSeconds ?? 10}">
          </label>
        </div>
      </section>

      <section class="section col-span-all">
        <div class="section-header">
          <div>
            <h2>AI 盘后复盘（本地归档）</h2>
            <p>使用上方的 OpenAI 兼容接口生成复盘。报告保存在本机。</p>
          </div>
          <button type="button" class="small" id="btn-test-daily-ai">测试 AI 复盘连通性</button>
        </div>
        <div class="section-body field-grid">
          ${state.data.dailyReview?.aiConfigured === false ? '<p class="hint full" role="status">尚未配置 AI API，请先填写接口地址、模型与 API Key。</p>' : ''}
          <label class="check full"><input name="dailyReview.enabled" type="checkbox" ${dr.enabled ? 'checked' : ''}> 启用交易日定时自动复盘（错过定时窗口不自动补跑，可随时手动触发）</label>
          <label>每日触发时间（北京时间 HH:MM）
            <input name="dailyReview.scheduleTime" value="${esc(dr.scheduleTime || '15:30')}" pattern="^([01]\\d|2[0-3]):[0-5]\\d$" placeholder="15:30">
          </label>
          <label>超时秒数（30~300）
            <input name="dailyReview.timeoutSeconds" type="number" min="30" max="300" value="${dr.timeoutSeconds ?? 120}">
          </label>
          <label class="full">复盘专用模型（留空复用上方模型）
            <input name="dailyReview.model" value="${esc(dr.model || '')}">
          </label>
          <label class="check full"><input name="dailyReview.hideExactAmounts" type="checkbox" ${dr.includeExactAmounts !== true ? 'checked' : ''}> 向 AI 隐藏精确持仓金额和股数，并省略上一份复盘</label>
          <label class="check full"><input name="dailyReview.autoPush" type="checkbox" ${dr.autoPush !== false ? 'checked' : ''}> 复盘完毕后自动向已启用通道推送简报与归档路径</label>
        </div>
      </section>
    </div></form>
  `;

  const form = document.getElementById('settings-form');
  const presets = {
    qq: { host: 'smtp.qq.com', port: 465, secure: true },
    163: { host: 'smtp.163.com', port: 465, secure: true },
    gmail: { host: 'smtp.gmail.com', port: 465, secure: true }
  };
  workspace.querySelectorAll('[data-smtp-preset]').forEach(btn => {
    btn.onclick = () => {
      const p = presets[btn.dataset.smtpPreset];
      form.elements['smtp.host'].value = p.host;
      form.elements['smtp.port'].value = p.port;
      form.elements['smtp.secure'].checked = p.secure;
      markDirty();
    };
  });

  const collectSettings = () => ({
    ...(canSetEngine ? { dataEngine: form.elements.dataEngine.value } : {}),
    strategyMode: form.elements.strategyMode.value,
    scanIntervalSeconds: Number(form.elements.scanIntervalSeconds.value),
    alertCooldownMinutes: Number(form.elements.alertCooldownMinutes.value),
    scanOutsideTradingHours: form.elements.scanOutsideTradingHours.checked,
    ...(form.elements.autoSleepSandbox ? { autoSleepSandbox: form.elements.autoSleepSandbox.checked,
      hideAutomation: form.elements.hideAutomation.checked } : {}),
    holidays: form.elements.holidays.value,
    buyThreshold: Number(form.elements.buyThreshold.value),
    strongBuyThreshold: Number(form.elements.strongBuyThreshold.value),
    sellThreshold: Number(form.elements.sellThreshold.value),
    strongSellThreshold: Number(form.elements.strongSellThreshold.value),
    alertMinLevel: form.elements.alertMinLevel.value,
    alertOnMarketSignal: form.elements.alertOnMarketSignal.checked,
    ...(state.data.capabilities?.coreIntradayT0 && form.elements.intradayT0DefaultPolicy &&
      { intradayT0DefaultPolicy: form.elements.intradayT0DefaultPolicy.value }),
    ...(form.elements.alertOnIntradayT0 && { alertOnIntradayT0: form.elements.alertOnIntradayT0.checked }),
    alertOnWatchlistSignal: form.elements.alertOnWatchlistSignal.checked,
    tradingCosts: {
      commissionRate: Number(form.elements['tradingCosts.commissionWan'].value) / 10000,
      minCommission: Number(form.elements['tradingCosts.minCommission'].value),
      slippageRate: Number(form.elements['tradingCosts.slippagePct'].value) / 100
    },
    push: {
      bark: {
        enabled: form.elements['push.bark.enabled'].checked,
        serverUrl: form.elements['push.bark.serverUrl'].value.trim(),
        deviceKey: form.elements['push.bark.deviceKey'].value.trim(),
        sound: form.elements['push.bark.sound'].value.trim(),
        level: form.elements['push.bark.level'].value
      },
      wxpusher: {
        enabled: form.elements['push.wxpusher.enabled'].checked,
        appToken: form.elements['push.wxpusher.appToken'].value.trim(),
        uids: form.elements['push.wxpusher.uids'].value.trim()
      },
      pushplus: {
        enabled: form.elements['push.pushplus.enabled'].checked,
        token: form.elements['push.pushplus.token'].value.trim()
      },
      serverchan: {
        enabled: form.elements['push.serverchan.enabled'].checked,
        sendKey: form.elements['push.serverchan.sendKey'].value.trim()
      }
    },
    smtp: {
      enabled: form.elements['smtp.enabled'].checked,
      host: form.elements['smtp.host'].value.trim(),
      port: Number(form.elements['smtp.port'].value),
      secure: form.elements['smtp.secure'].checked,
      user: form.elements['smtp.user'].value.trim(),
      from: form.elements['smtp.from'].value.trim(),
      pass: form.elements['smtp.pass'].value,
      to: form.elements['smtp.to'].value.trim()
    },
    llm: {
      enabled: form.elements['llm.enabled'].checked,
      triggerOnAlert: form.elements['llm.triggerOnAlert'].checked,
      baseUrl: form.elements['llm.baseUrl'].value.trim(),
      model: form.elements['llm.model'].value.trim(),
      timeoutSeconds: Number(form.elements['llm.timeoutSeconds'].value),
      apiKey: form.elements['llm.apiKey'].value
    },
    dailyReview: {
      enabled: form.elements['dailyReview.enabled'].checked,
      scheduleTime: form.elements['dailyReview.scheduleTime'].value.trim() || '15:30',
      model: form.elements['dailyReview.model'].value.trim(),
      timeoutSeconds: Number(form.elements['dailyReview.timeoutSeconds'].value),
      includeExactAmounts: !form.elements['dailyReview.hideExactAmounts'].checked,
      autoPush: form.elements['dailyReview.autoPush'].checked
    },
    hithink: {
      enabled: form.elements['hithink.enabled'].checked,
      baseUrl: form.elements['hithink.baseUrl'].value.trim(),
      apiKey: form.elements['hithink.apiKey'].value.trim(),
      timeoutSeconds: Number(form.elements['hithink.timeoutSeconds'].value)
    }
  });

  const dirtyTag = document.getElementById('settings-dirty-tag');
  const markDirty = () => {
    state.settingsEditRevision++;
    state.settingsDirty = true;
    if (dirtyTag) dirtyTag.hidden = false;
  };
  form.addEventListener('input', markDirty);
  form.addEventListener('change', markDirty);

  const saveBtn = document.getElementById('btn-save-settings');
  const tabs = workspace.querySelectorAll('[data-settings-tab]');
  function selectGroup(key) {
    state.settingsGroup = key;
    tabs.forEach(tab => {
      tab.classList.toggle('active', tab.dataset.settingsTab === key);
      tab.setAttribute('aria-pressed', String(tab.dataset.settingsTab === key));
    });
    form.querySelectorAll('[data-settings-group]').forEach(group => { group.hidden = group.dataset.settingsGroup !== key; });
  }
  tabs.forEach(tab => { tab.onclick = () => selectGroup(tab.dataset.settingsTab); });
  selectGroup(state.settingsGroup || 'general');
  form.onsubmit = async event => {
    event.preventDefault();
    if (saveBtn.disabled) return;
    const invalid = form.querySelector('input:invalid,select:invalid,textarea:invalid');
    if (invalid) selectGroup(invalid.closest('[data-settings-group]').dataset.settingsGroup);
    if (!form.reportValidity()) { invalid?.focus(); return; }
    const submittedRevision = state.settingsEditRevision;
    const ok = await runAction('saveSettings', collectSettings(), '系统设置已保存', { button: saveBtn, busyText: '保存中…' });
    if (ok && form.isConnected && submittedRevision === state.settingsEditRevision) {
      state.settingsDirty = false;
      if (dirtyTag) dirtyTag.hidden = true;
    }
  };
  const testAiBtn = document.getElementById('btn-test-daily-ai');
  testAiBtn.onclick = () => {
    const { llm, dailyReview } = collectSettings();
    return runAction('testReviewAi', { llm, model: dailyReview.model }, res => `AI 接口已连通 · ${res.model}`,
      { refreshAfter: false, button: testAiBtn, busyText: '检测中…' });
  };
  const testMailBtn = document.getElementById('btn-test-mail');
  testMailBtn.onclick = () => runAction('testMail', { smtp: collectSettings().smtp }, '测试邮件已发送，请查收收件箱', { refreshAfter: false, button: testMailBtn, busyText: '发送中…' });
  workspace.querySelectorAll('[data-test-push]').forEach(btn => {
    btn.onclick = () => {
      const ch = btn.dataset.testPush;
      const cfg = collectSettings().push[ch];
      runAction('testPush', { channel: ch, config: cfg }, `${channelLabel(ch)} 测试推送已发送，请查看手机通知`, { refreshAfter: false, button: btn, busyText: '发送中…' });
    };
  });
}
