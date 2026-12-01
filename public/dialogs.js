import { esc, fmtPrice, fmtTime } from './format.js';
import { canOpenInitialPosition, currentWatchSignal } from './views/shared.js';

/** 管理共用编辑弹窗和各类表单提交。 */
export function createDialogs({ editor, editorForm, editorTitle, editorFields, editorError, state, api, notify, strategyLabel }) {
  let positionPrefill = null;
  const showDialog = () => {
    editorForm.querySelector('[type="submit"]').disabled = false;
    editor.showModal();
  };

  /** 只追踪自动预填，用户主动输入的成交价可以独立于实时行情登记。 */
  function checkPositionPrefill(health) {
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
  function openWatchDialog(item = null) {
    editorTitle.textContent = item ? `编辑标的 · ${item.name}` : '添加自选监控标的';
    editorError.hidden = true;
    const curStrat = item?.preferredStrategy || 'auto';
    const curPos = item?.positionStatus || 'flat';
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
        <label>持仓状态
          <select name="positionStatus">
            <option value="flat" ${curPos === 'flat' ? 'selected' : ''}>空仓观察</option>
            <option value="holding" ${curPos === 'holding' ? 'selected' : ''}>持仓中（追踪移动止盈）</option>
            <option value="sold_watch" ${curPos === 'sold_watch' ? 'selected' : ''}>已卖待接回（回接雷达）</option>
          </select>
        </label>
        <label>持仓股数（选填）<input name="holdingShares" type="number" min="0" step="1" value="${item?.holdingShares ?? ''}"></label>
        <label>目标买入价（选填）<input name="targetBuyPrice" type="number" step="0.001" value="${item?.targetBuyPrice ?? ''}"></label>
        <label>目标卖出价（选填）<input name="targetSellPrice" type="number" step="0.001" value="${item?.targetSellPrice ?? ''}"></label>
        <label>硬止损价（选填）<input name="stopLossPrice" type="number" step="0.001" value="${item?.stopLossPrice ?? ''}"></label>
        <label>持仓成本价（选填）<input name="costPrice" type="number" step="0.001" value="${item?.costPrice ?? ''}"></label>
        <label class="full">上次卖出价（已卖待接回时作为回接参考锚）<input name="lastSellPrice" type="number" step="0.001" value="${item?.lastSellPrice ?? ''}"></label>
        <label class="check full"><input name="trimmedOnce" type="checkbox" ${item?.trimmedOnce ? 'checked' : ''}> 已执行过趋势态高抛减半（勾选后同仓位不再重复建议减半）</label>
      </div>
      <label>备注<input name="note" value="${esc(item?.note || '')}" placeholder="如：半导体主线观察 / 中线底仓"></label>
      <label class="check"><input name="enabled" type="checkbox" ${item ? (item.enabled ? 'checked' : '') : 'checked'}> 启用盘中实时扫描</label>
    `;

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
          const info = await api('/api/watchlist/lookup', { code });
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
      await api('/api/watchlist/save', {
        id: item?.id,
        decisionRevision: item?.decisionRevision,
        code: f.code.value.trim(),
        name: f.name.value.trim(),
        preferredStrategy: f.preferredStrategy.value,
        positionStatus: f.positionStatus.value,
        holdingShares: f.holdingShares.value === '' ? null : Number(f.holdingShares.value),
        targetBuyPrice: f.targetBuyPrice.value === '' ? null : Number(f.targetBuyPrice.value),
        targetSellPrice: f.targetSellPrice.value === '' ? null : Number(f.targetSellPrice.value),
        stopLossPrice: f.stopLossPrice.value === '' ? null : Number(f.stopLossPrice.value),
        costPrice: f.costPrice.value === '' ? null : Number(f.costPrice.value),
        lastSellPrice: f.lastSellPrice.value === '' ? null : Number(f.lastSellPrice.value),
        trimmedOnce: f.trimmedOnce.checked,
        note: f.note.value.trim(),
        enabled: f.enabled.checked
      });
      notify(item ? '标的已更新' : '标的已加入自选');
    };
    showDialog();
  }

  /** 首次建仓记录实际成交价和股数，其余状态沿用持仓账本操作。 */
  function openPositionDialog(item, targetStatus, quote) {
    const latestPrice = quote?.price;
    const isBuy = targetStatus === 'holding';
    const firstPosition = isBuy && canOpenInitialPosition(item);
    const alreadyHolding = isBuy && item.positionStatus === 'holding';
    const alreadySold = !isBuy && item.positionStatus === 'sold_watch';
    editorTitle.textContent = firstPosition ? `建仓 · ${item.name}` : alreadyHolding
      ? `更新持仓账本 · ${item.name}`
      : (isBuy ? `标记买入 · ${item.name}` : `标记卖出并开启回接雷达 · ${item.name}`);
    editorError.hidden = true;
    // 编辑持仓显示账本成本，登记新成交仅使用当前有效参考价。
    const defaultPrice = alreadyHolding ? (item.costPrice ?? '') : (latestPrice ?? '');
    editorFields.innerHTML = firstPosition ? `
      <p class="hint">登记已成交的首笔买入。${latestPrice > 0 ? ` <span data-position-reference>参考现价 ${fmtPrice(latestPrice)} 元。</span>` : ''}</p>
      <div class="field-grid">
        <label>建仓成交价（元）<input name="costPrice" type="number" min="0.001" max="100000" step="0.001" required></label>
        <label>建仓股数<input name="holdingShares" type="number" min="1" max="1000000000" step="1" required></label>
      </div>
    ` : isBuy ? `
      <p class="hint">记录实际建仓成本后，系统会在盘中自动追踪持仓最高价 <code>peakPrice</code>，浮盈达到 +8% 后自动启用真实移动止盈保护。</p>
      <div class="field-grid">
        <label>买入成交价（元）<input name="costPrice" type="number" step="0.001" ${alreadyHolding ? 'placeholder="留空保持未设置"' : 'required'} value="${defaultPrice}"></label>
        <label>持仓股数（选填）<input name="holdingShares" type="number" min="0" step="1" value="${item.holdingShares ?? ''}"></label>
        <label class="check full"><input name="trimmedOnce" type="checkbox" ${item.positionStatus === 'holding' && item.trimmedOnce ? 'checked' : ''}> 已执行过一次减半止盈（保留底仓）</label>
        ${alreadyHolding ? '<label class="check full"><input name="confirmCurrentBasis" type="checkbox"> 以当前成本重新追踪峰值，并清空原目标买入价、目标卖出价与止损价</label>' : ''}
      </div>
    ` : `
      <p class="hint">记录卖出价后，系统自动激活「卖后双路径回接雷达」：折价 ≥3.2% 且支撑企稳推送低吸接回；若强势拉升突破 ≥+3.0% 且 HMM 趋势 + RSRS 强势则推送右侧防踏空提醒。</p>
      <label>实际卖出价（元）<input name="lastSellPrice" type="number" step="0.001" required value="${defaultPrice}"></label>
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
        await api('/api/watchlist/open-position', {
          id: item.id,
          decisionRevision: item.decisionRevision,
          costPrice: Number(f.costPrice.value),
          holdingShares
        });
        notify(`已建仓 ${item.name} · ${holdingShares} 股`);
        return;
      }
      if (isBuy) {
        const rawCost = f.costPrice.value.trim();
        const costPrice = rawCost === '' ? null : Number(rawCost);
        const holdingShares = f.holdingShares.value === '' ? null : Number(f.holdingShares.value);
        const trimmedOnce = Boolean(f.trimmedOnce.checked);
        await api('/api/watchlist/position', {
          id: item.id,
          decisionRevision: item.decisionRevision,
          positionStatus: 'holding',
          costPrice,
          holdingShares,
          confirmCurrentBasis: Boolean(f.confirmCurrentBasis?.checked),
          ...automaticPositionQuote(),
          trimmedOnce
        });
        notify(`已更新持仓 ${item.name}（${costPrice != null ? `成本 ${costPrice}` : '未设成本'}${trimmedOnce ? '，已减半留底仓' : ''}）`);
      } else {
        const lastSellPrice = Number(f.lastSellPrice.value);
        await api('/api/watchlist/position', {
          id: item.id,
          decisionRevision: item.decisionRevision,
          positionStatus: 'sold_watch',
          lastSellPrice,
          ...automaticPositionQuote(),
          confirmCurrentBasis: Boolean(f.confirmCurrentBasis?.checked)
        });
        notify(`已标记卖出 ${item.name}（卖价 ${lastSellPrice}），回接雷达已激活`);
      }
    };
    showDialog();
  }

  function openPlanDialog(plan = null) {
    editorTitle.textContent = plan ? `编辑计划 · ${plan.label}` : '新增定时汇总邮件计划';
    editorError.hidden = true;
    editorFields.innerHTML = `
      <label>计划名称<input name="label" required value="${esc(plan?.label || '')}" placeholder="如：早盘前策略 / 收盘复盘"></label>
      <label>Cron 表达式（分 时 日 月 周）
        <input name="cronExpression" required value="${esc(plan?.cronExpression || '10 15 * * 1-5')}" placeholder="10 15 * * 1-5">
        <span class="hint">按北京时间执行。35 11 * * 1-5（工作日 11:35 午盘简报），10 15 * * 1-5（工作日 15:10 收盘复盘）</span>
      </label>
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
        const res = await api('/api/cron/preview', { expression, count: 3 });
        if (!isCurrent()) return;
        previewBox.textContent = `下次触发预览：${res.times.map(t => fmtTime(t)).join(' / ')}`;
      } catch (err) {
        if (err.status !== 401 && isCurrent()) previewBox.textContent = err.message;
      }
    };
    cronInput.oninput = updatePreview;

    state.dialogSubmit = async () => {
      const f = editorForm.elements;
      await api('/api/plans/save', {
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
