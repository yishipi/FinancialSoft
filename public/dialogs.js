import { esc, fmtPrice, fmtTime } from './format.js';
import { canOpenInitialPosition, currentWatchSignal, renderChandelierRisk } from './views/shared.js';

/** 管理共用编辑弹窗和各类表单提交。 */
export function createDialogs({ editor, editorForm, editorTitle, editorFields, editorError, state, api, notify, strategyLabel }) {
  let positionPrefill = null;
  const showDialog = () => {
    editorForm.querySelector('[type="submit"]').disabled = false;
    editor.showModal();
  };

  /** 刷新保护线和自动预填行情，保留用户手动填写的成交价。 */
  function checkPositionPrefill(health) {
    const protection = editorFields.querySelector('[data-chandelier-watch-id]');
    if (protection) {
      const watchlist = health ? health.watchlist : state.data?.watchlist;
      const holding = watchlist?.find(item => item.id === protection.dataset.chandelierWatchId);
      const signal = health && holding ? currentWatchSignal(holding, health.latestSignals[holding.secid]) : null;
      protection.innerHTML = holding ? renderChandelierRisk(holding, signal, { offline: !health }) : '';
    }
    const prefill = positionPrefill;
    if (!prefill?.field.isConnected) return true;
    const { item, quote, field } = prefill;
    const currentItem = health?.watchlist.find(w => w.id === item.id);
    const current = currentWatchSignal(currentItem, health?.latestSignals[item.secid]);
    const available = !health?.scanner.marketDataError && !health?.scanner.targetDataErrors?.[item.secid] &&
      current?.id === quote.id && current?.levels.quoteObservedAt === quote.levels.quoteObservedAt && current.price === quote.price;
    if (available) return true;
    positionPrefill = null;
    if (prefill.referenceOnly) {
      field.hidden = true;
      return true;
    }
    if (!prefill.edited) field.value = '';
    editorError.textContent = prefill.edited ? '行情已失效，已保留手动填写的成交价。' : '参考行情已失效，请填写实际成交价。';
    editorError.hidden = false;
    return prefill.edited;
  }

  function hasAutomaticPositionPrice() {
    return Boolean(positionPrefill?.field.isConnected && !positionPrefill.edited && !positionPrefill.referenceOnly);
  }

  function automaticPositionQuote() {
    if (!hasAutomaticPositionPrice()) return {};
    return {
      prefilledSignalId: positionPrefill.quote.id,
      prefilledQuoteObservedAt: positionPrefill.quote.levels.quoteObservedAt
    };
  }
  function openWatchDialog(item = null, addHolding = false) {
    const native = state.data.marketGateway?.mode === 'native';
    const required = ['enabled', 'preferredStrategy', 'benchmarkCode', 'targetBuyPrice', 'targetSellPrice',
      'stopLossPrice', 'note', 'decisionRevision', 'positionStatus'];
    const incomplete = native && item && required.some(k => item[k] === undefined ||
      (item[k] === null && !k.endsWith('Price')));
    editorTitle.textContent = item ? `编辑标的 · ${item.name}` : '添加自选监控标的';
    editorError.hidden = true;
    const curStrat = item?.preferredStrategy || (!item && state.data.strategies.target.includes('boll_top_bottom_v2') ? 'boll_top_bottom_v2' : 'auto');
    const curBench = item?.benchmarkCode || 'auto';
    const benchCodes = state.data.styleBenchmarks?.codes || ['auto', 'sh000300', 'sz399006', 'sh000688', 'sh000852', 'sh000001'];
    const benchLabels = state.data.styleBenchmarks?.labels || { auto: '自动按板块匹配', sh000300: '沪深300', sz399006: '创业板指', sh000688: '科创50', sh000852: '中证1000', sh000001: '上证指数' };
    const curPos = item?.positionStatus || (addHolding ? 'holding' : 'flat');
    editorFields.innerHTML = `
      <label>A 股 / 场内 ETF 代码（自动识别）
        <div class="inline-input">
          <input name="code" value="${esc(item ? `${item.market}${item.code}` : '')}" placeholder="如 600519、300750、510300" ${item ? 'readonly' : 'required'}>
          ${item ? '' : '<button type="button" class="secondary" id="btn-lookup">查询名称</button>'}
        </div>
      </label>
      <div class="field-grid">
        <label>证券名称<input name="name" value="${esc(item?.name || '')}" placeholder="按代码从行情源识别" readonly></label>
        <label class="full">单标的专属实盘策略（可覆盖全局设置，随时切换）
          <select name="preferredStrategy">
            ${state.data.strategies.target.map(id => `<option value="${esc(id)}" ${curStrat === id ? 'selected' : ''}>${esc(strategyLabel(id))}</option>`).join('')}
          </select>
        </label>
        <label class="full" data-watch-field="benchmark">风格基准指数（用于 ATR 波动率定仓与吊灯止盈）
          <select name="benchmarkCode">
            ${benchCodes.map(code => `<option value="${esc(code)}" ${curBench === code ? 'selected' : ''}>${esc(benchLabels[code] || code)}</option>`).join('')}
          </select>
        </label>
        <label ${curPos === 'flat' ? 'hidden' : ''}>持仓状态
          <select name="positionStatus">
            <option value="flat" ${curPos === 'flat' ? 'selected' : ''}>空仓观察</option>
            <option value="holding" ${curPos === 'holding' ? 'selected' : ''}>持仓中</option>
            <option value="sold_watch" ${curPos === 'sold_watch' ? 'selected' : ''}>已卖待接回（回接雷达）</option>
          </select>
        </label>
        <label data-watch-field="holding">持仓股数（选填）<input name="holdingShares" type="number" min="0" step="1" value="${item?.holdingShares ?? ''}"></label>
        <label>目标买入价（选填）<input name="targetBuyPrice" type="number" step="0.001" value="${item?.targetBuyPrice ?? ''}"></label>
        <label data-watch-field="risk">目标卖出价（选填）<input name="targetSellPrice" type="number" step="0.001" value="${item?.targetSellPrice ?? ''}"></label>
        <label data-watch-field="risk">硬止损价（选填）<input name="stopLossPrice" type="number" step="0.001" value="${item?.stopLossPrice ?? ''}"></label>
        <label data-watch-field="holding">持仓成本价（选填）<input name="costPrice" type="number" step="0.001" value="${item?.costPrice ?? ''}"></label>
        <label class="full" data-watch-field="sold">上次卖出价（已卖待接回时作为回接参考锚）<input name="lastSellPrice" type="number" step="0.001" value="${item?.lastSellPrice ?? ''}"></label>
        <label class="check full" data-watch-field="holding"><input name="trimmedOnce" type="checkbox" ${item?.trimmedOnce ? 'checked' : ''}> 已执行过趋势态高抛减半（勾选后同仓位不再重复建议减半）</label>
      </div>
      <label>备注<input name="note" value="${esc(item?.note || '')}" placeholder="如：半导体主线观察 / 中线底仓"></label>
      <label class="check"><input name="enabled" type="checkbox" ${item ? (item.enabled ? 'checked' : '') : 'checked'}> 启用盘中实时扫描</label>
    `;

    const syncWatchFieldVisibility = () => {
      const pos = editorForm.elements.positionStatus.value;
      const strat = editorForm.elements.preferredStrategy.value;
      const visible = { risk: pos !== 'flat', holding: pos === 'holding', sold: pos === 'sold_watch', benchmark: strat === 'atr_vol_trend' };
      editorFields.querySelectorAll('[data-watch-field]').forEach(field => {
        field.hidden = !visible[field.dataset.watchField];
        for (const control of field.querySelectorAll('input, select')) control.disabled = field.hidden;
      });
    };
    editorForm.elements.positionStatus.onchange = syncWatchFieldVisibility;
    editorForm.elements.preferredStrategy.onchange = syncWatchFieldVisibility;
    syncWatchFieldVisibility();

    const lookupBtn = document.getElementById('btn-lookup');
    if (lookupBtn) {
      const codeField = editorForm.elements.code;
      const nameField = editorForm.elements.name;
      const lookupIsActive = code => editor.open && lookupBtn.isConnected && codeField.value.trim() === code;
      codeField.oninput = () => { nameField.value = ''; };
      lookupBtn.onclick = async () => {
        const code = codeField.value.trim();
        if (!code) return;
        try {
          lookupBtn.disabled = true;
          const info = await api.lookupSymbol({ code });
          if (!lookupIsActive(code)) return;
          nameField.value = info.name;
          notify(`已识别：${info.name}（现价 ${fmtPrice(info.price)}）`);
        } catch (err) {
          if (!lookupIsActive(code)) return;
          editorError.textContent = err.message;
          editorError.hidden = false;
        } finally {
          lookupBtn.disabled = false;
        }
      };
    }

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      const pos = f.positionStatus.value;
      const optionalNumber = field => field.value === '' ? null : Number(field.value);
      if (incomplete) throw new Error('原始标的信息不完整，请刷新后再编辑');
      const patch = {
        id: item?.id,
        decisionRevision: item?.decisionRevision,
        code: f.code.value.trim(),
        name: f.name.value.trim(),
        preferredStrategy: f.preferredStrategy.value,
        benchmarkCode: f.benchmarkCode.disabled ? undefined : f.benchmarkCode.value,
        positionStatus: pos,
        targetBuyPrice: f.targetBuyPrice.value === '' ? null : Number(f.targetBuyPrice.value),
        targetSellPrice: f.targetSellPrice.disabled ? undefined : f.targetSellPrice.value === '' ? null : Number(f.targetSellPrice.value),
        stopLossPrice: f.stopLossPrice.disabled ? undefined : f.stopLossPrice.value === '' ? null : Number(f.stopLossPrice.value),
        ...(pos === 'holding' ? { holdingShares: optionalNumber(f.holdingShares), costPrice: optionalNumber(f.costPrice),
          trimmedOnce: f.trimmedOnce.checked } : {}),
        ...(pos === 'sold_watch' ? { lastSellPrice: optionalNumber(f.lastSellPrice) } : {}),
        note: f.note.value.trim(),
        enabled: f.enabled.checked
      };
      if (item) {
        for (const key of required) {
          const original = key === 'enabled' ? Boolean(item.enabled) : item[key];
          if (native && patch[key] === undefined) patch[key] = original;
          if (!native && key !== 'decisionRevision' && patch[key] === original) delete patch[key];
        }
      }
      await api.saveWatchItem(patch);
      notify(item ? '标的已更新' : pos === 'holding' ? '已登记持仓' : '标的已加入自选');
      return pos === 'flat' ? 'watchlist' : 'positions';
    };
    showDialog();
    if (incomplete) {
      editorError.textContent = '原始标的信息不完整，请刷新后再编辑';
      editorError.hidden = false;
      editorForm.querySelector('[type="submit"]').disabled = true;
    }
  }

  /** 首次建仓记录实际成交价和股数，其余状态沿用持仓账本操作。 */
  function openPositionDialog(item, targetStatus, quote, { focusBasis = false } = {}) {
    const latestPrice = quote?.price;
    const isBuy = targetStatus === 'holding';
    const firstPosition = isBuy && canOpenInitialPosition(item);
    const alreadyHolding = isBuy && item.positionStatus === 'holding';
    const alreadySold = !isBuy && item.positionStatus === 'sold_watch';
    const usesChandelier = item.preferredStrategy === 'atr_vol_trend';
    const canRecordStopLoss = usesChandelier && !isBuy && item.positionStatus === 'holding';
    editorTitle.textContent = firstPosition ? `建仓 · ${item.name}` : alreadyHolding
      ? `更新持仓账本 · ${item.name}`
      : (isBuy ? `标记买入 · ${item.name}` : `标记卖出并开启回接雷达 · ${item.name}`);
    editorError.hidden = true;
    // 编辑持仓显示账本成本，登记新成交仅使用当前有效参考价。
    const needsBasisConfirmation = alreadyHolding && item.valuationBasisPending;
    const defaultPrice = alreadyHolding ? (item.costPrice ?? '') : (latestPrice ?? '');
    editorFields.innerHTML = firstPosition ? `
      <p class="hint">登记已成交的首笔买入。${latestPrice > 0 ? ` <span data-position-reference>参考现价 ${fmtPrice(latestPrice)} 元。</span>` : ''}</p>
      <div class="field-grid">
        <label>建仓成交价（元）<input name="costPrice" type="number" min="0.001" max="100000" step="0.001" required></label>
        <label>建仓股数<input name="holdingShares" type="number" min="1" max="1000000000" step="1" required></label>
      </div>
    ` : isBuy ? `
      <p class="hint">${usesChandelier
        ? '第 9 套按定稿日 K 推进吊灯保护线。暂停时可确认当前持仓基准恢复。'
        : item.preferredStrategy === 'boll_top_bottom_v2' ? '布林顶底 2.0 使用成本下方 6.5% 的固定止损线。'
        : '登记实际建仓成本后，系统会在盘中追踪持仓最高价，浮盈达到 +8% 后启用移动止盈。'}</p>
      <div class="field-grid">
        ${needsBasisConfirmation ? '<p class="hint full">请填写实际持仓股数和成本，再勾选确认当前持仓基准。</p>' : ''}
        <label>买入成交价（元）<input name="costPrice" type="number" step="0.001" ${needsBasisConfirmation ? 'required' : alreadyHolding ? 'placeholder="留空保持未设置"' : 'required'} value="${needsBasisConfirmation ? '' : defaultPrice}"></label>
        ${alreadyHolding && usesChandelier ? `<div class="full" data-chandelier-watch-id="${esc(item.id)}">${renderChandelierRisk(item, quote, { offline: state.offline })}</div>` : ''}
        <label>持仓股数${needsBasisConfirmation ? '' : '（选填）'}<input name="holdingShares" type="number" min="${needsBasisConfirmation ? 1 : 0}" step="1" ${needsBasisConfirmation ? 'required' : ''} value="${alreadyHolding && !needsBasisConfirmation ? item.holdingShares ?? '' : ''}"></label>
        <label class="check full"><input name="trimmedOnce" type="checkbox" ${item.positionStatus === 'holding' && item.trimmedOnce ? 'checked' : ''}> 已执行过一次减半止盈（保留底仓）</label>
        ${alreadyHolding ? '<label class="check full"><input name="confirmCurrentBasis" type="checkbox"> 确认当前持仓基准，重新计算保护线，并清空原目标买入价、目标卖出价与止损价</label>' : ''}
      </div>
    ` : `
      <p class="hint">${usesChandelier ? '登记实际卖出成交后，按第 9 套策略继续观察。'
        : '记录卖出价后，系统关注折价企稳和右侧突破两种回接机会。'}</p>
      <label>实际卖出价（元）<input name="lastSellPrice" type="number" step="0.001" required value="${defaultPrice}"></label>
      ${canRecordStopLoss ? '<label class="check full"><input name="stopLossSale" type="checkbox"> 本次实际成交是止损清仓，启动第 9 套 5 个交易日冷却</label>' : ''}
      ${alreadySold ? '<label class="check full"><input name="confirmCurrentBasis" type="checkbox"> 以当前价格重新确认卖出基准，并清空原目标买入价、目标卖出价与止损价</label>' : ''}
    `;

    positionPrefill = null;
    if (firstPosition && latestPrice > 0) {
      positionPrefill = { item, quote, field: editorFields.querySelector('[data-position-reference]'), referenceOnly: true };
    } else if (!alreadyHolding && latestPrice > 0) {
      const field = editorForm.elements[isBuy ? 'costPrice' : 'lastSellPrice'];
      const prefill = { item, quote, field, edited: false };
      positionPrefill = prefill;
      field.addEventListener('input', () => { prefill.edited = true; }, { once: true });
    }

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      if (firstPosition) {
        const holdingShares = Number(f.holdingShares.value);
        await api.openPosition({
          id: item.id,
          decisionRevision: item.decisionRevision,
          costPrice: Number(f.costPrice.value),
          holdingShares
        });
        notify(`已建仓 ${item.name} · ${holdingShares} 股`);
        return 'positions';
      }
      if (isBuy) {
        const rawCost = f.costPrice.value.trim();
        const costPrice = rawCost === '' ? null : Number(rawCost);
        const holdingShares = f.holdingShares.value === '' ? null : Number(f.holdingShares.value);
        const trimmedOnce = Boolean(f.trimmedOnce.checked);
        const confirmCurrentBasis = Boolean(f.confirmCurrentBasis?.checked);
        if (needsBasisConfirmation && !confirmCurrentBasis) throw new Error('请勾选确认当前持仓基准');
        await api.updatePosition({
          id: item.id,
          decisionRevision: item.decisionRevision,
          positionStatus: 'holding',
          costPrice,
          holdingShares,
          confirmCurrentBasis,
          valuationRebaseDate: item.valuationRebaseDate ?? undefined,
          valuationBreakKey: item.valuationBreakKey ?? undefined,
          ...automaticPositionQuote(),
          trimmedOnce
        });
        notify(`已更新持仓 ${item.name}（${costPrice != null ? `成本 ${costPrice}` : '未设成本'}${trimmedOnce ? '，已减半留底仓' : ''}）`);
        if (!alreadyHolding) return 'positions';
      } else {
        const lastSellPrice = Number(f.lastSellPrice.value);
        await api.updatePosition({
          id: item.id,
          decisionRevision: item.decisionRevision,
          positionStatus: 'sold_watch',
          lastSellPrice,
          stopLossSale: Boolean(f.stopLossSale?.checked),
          ...automaticPositionQuote(),
          confirmCurrentBasis: Boolean(f.confirmCurrentBasis?.checked)
        });
        notify('已标记卖出 ' + item.name + '（卖价 ' + lastSellPrice + '）' +
          (f.stopLossSale?.checked ? '，第 9 套止损冷却已开始' : ''));
      }
    };
    showDialog();
    if (focusBasis) {
      const confirm = editorForm.elements.confirmCurrentBasis;
      if (confirm) {
        confirm.closest('label').classList.add('basis-focus');
        confirm.focus();
      }
    }
  }

  function openPlanDialog(plan = null) {
    editorTitle.textContent = plan ? `编辑计划 · ${plan.label}` : '新增定时汇总邮件计划';
    editorError.hidden = true;
    editorFields.innerHTML = `
      <label>计划名称<input name="label" required value="${esc(plan?.label || '')}" placeholder="如：早盘前策略 / 收盘复盘"></label>
      <div>
        <label for="plan-cron-expression">Cron 表达式（分 时 日 月 周）</label>
        <div class="cron-presets">
          <button type="button" class="mini-btn" data-cron-preset="20 9 * * 1-5">盘前 09:20</button>
          <button type="button" class="mini-btn" data-cron-preset="35 11 * * 1-5">午盘 11:35</button>
          <button type="button" class="mini-btn" data-cron-preset="10 15 * * 1-5">收盘 15:10</button>
          <button type="button" class="mini-btn" data-cron-preset="35 15 * * 1-5">盘后 15:35</button>
        </div>
        <input id="plan-cron-expression" name="cronExpression" required value="${esc(plan?.cronExpression || '10 15 * * 1-5')}" placeholder="10 15 * * 1-5">
        <span class="hint">按北京时间执行。可直接点上方快捷时间，或手填 5 段 Cron 表达式</span>
      </div>
      <div id="cron-preview-box" class="hint"></div>
      <label class="check"><input name="enabled" type="checkbox" ${plan ? (plan.enabled ? 'checked' : '') : 'checked'}> 启用此定时计划</label>
    `;

    const cronInput = editorForm.elements.cronExpression;
    const previewBox = document.getElementById('cron-preview-box');
    let previewSequence = 0;
    const updatePreview = async () => {
      const sequence = ++previewSequence;
      const expression = cronInput.value.trim();
      const isCurrent = () => editor.open && previewBox.isConnected && sequence === previewSequence;
      try {
        const res = await api.previewCron({ expression, count: 3 });
        if (!isCurrent()) return;
        previewBox.textContent = `下次触发预览：${res.times.map(t => fmtTime(t)).join(' / ')}`;
      } catch (err) {
        if (err.status !== 401 && isCurrent()) previewBox.textContent = err.message;
      }
    };
    cronInput.oninput = updatePreview;
    editorFields.querySelectorAll('[data-cron-preset]').forEach(btn => {
      btn.onclick = () => {
        cronInput.value = btn.dataset.cronPreset;
        void updatePreview();
      };
    });

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      await api.savePlan({
        id: plan?.id,
        label: f.label.value.trim(),
        cronExpression: f.cronExpression.value.trim(),
        enabled: f.enabled.checked
      });
      notify('定时计划已保存');
    };
    showDialog();
    void updatePreview();
  }

  return { openWatchDialog, openPositionDialog, openPlanDialog, checkPositionPrefill, hasAutomaticPositionPrice };
}
