import { esc } from '../format.js';

export const OFFLINE_QUOTE_REASON = '本机服务离线，实时行情已暂停';

/** 首次建仓入口只显示给从未建仓的空仓股票。 */
export function canOpenInitialPosition(item) {
  return item.kind === 'stock' && item.positionStatus === 'flat' && !item.hasOpenedPosition;
}

/** 实时视图只使用有核验时间且与当前账本版本一致的快照。 */
export function currentWatchSignal(item, signal) {
  const levels = signal?.levels;
  return item?.enabled && levels?.watchId === item.id && levels.decisionRevision === item.decisionRevision &&
    levels.quoteObservedAt > 0 && !levels.quoteUnverified && !levels.quoteTradePending &&
    !levels.positionQuotePending && !levels.dataPausedReason ? signal : null;
}

export function renderDimBars(dimensions = []) {
  return dimensions.map(d => `
    <div class="dim-row">
      <span>${esc(d.label)} <small class="muted">${d.weight}%</small></span>
      <div class="bar-track"><div class="bar-fill ${d.score >= 65 ? 'high' : d.score <= 35 ? 'low' : ''}" data-width="${d.score}"></div></div>
      <strong class="num">${d.score}</strong>
    </div>`).join('');
}

export function renderPositionBadge(item) {
  if (item.positionStatus === 'holding') {
    return `<span class="badge buy">持仓中</span>${item.trimmedOnce ? ' <span class="badge warn">已减半</span>' : ''}`;
  }
  if (item.positionStatus === 'sold_watch') return '<span class="badge warn">已卖待接回</span>';
  return '<span class="badge">空仓观察</span>';
}
