import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle
} from '../vendor/lightweight-charts.standalone.production.mjs';

const activeDestroyers = new Set();

function chartThemeOptions() {
  const dark = globalThis.document?.documentElement?.dataset?.theme === 'dark';
  const bg = dark ? '#111827' : '#ffffff';
  const textColor = dark ? '#cbd5e1' : '#334155';
  const gridColor = dark ? '#1e293b' : '#f1f5f9';
  const borderColor = dark ? '#334155' : '#e2e8f0';
  return {
    layout: {
      attributionLogo: false,
      background: { type: ColorType.Solid, color: bg },
      textColor,
      fontSize: 12
    },
    grid: {
      vertLines: { color: gridColor },
      horzLines: { color: gridColor }
    },
    rightPriceScale: { borderColor },
    timeScale: { borderColor, timeVisible: false }
  };
}

/** 视图切换或重绘前销毁全部轻量图表实例与 ResizeObserver，避免残留 Canvas 内存泄漏。 */
export function destroyActiveCharts() {
  for (const destroy of [...activeDestroyers]) {
    try { destroy(); } catch {}
  }
  activeDestroyers.clear();
}

function markerStyle(m) {
  if (m.type === 'buy') return { position: 'belowBar', color: '#d93025', shape: 'arrowUp', text: '买' };
  if (m.type === 'sell_half') return { position: 'aboveBar', color: '#e37400', shape: 'arrowDown', text: '减半' };
  if (m.type === 'stop') return { position: 'aboveBar', color: '#7c3aed', shape: 'circle', text: '止损' };
  return { position: 'aboveBar', color: '#137333', shape: 'arrowDown', text: '卖' };
}

const STOP_COLORS = { init: '#be123c', breakeven: '#d97706', chandelier: '#7c3aed', trailing: '#7c3aed' };

/** 样本外分界随时间轴缩放、平移和容器尺寸同步。 */
function addSampleDivider(stage, chart, date) {
  if (!date) return () => {};
  const divider = document.createElement('div');
  divider.className = 'kline-sample-divider';
  divider.setAttribute('aria-label', '样本外分界 ' + date);
  stage.append(divider);
  const scale = chart.timeScale();
  const update = () => {
    const x = scale.timeToCoordinate(date);
    divider.hidden = x == null || x < 0 || x > scale.width();
    if (!divider.hidden) divider.style.left = x + 'px';
  };
  scale.subscribeVisibleLogicalRangeChange(update);
  scale.subscribeSizeChange(update);
  update();
  return () => {
    scale.unsubscribeVisibleLogicalRangeChange(update);
    scale.unsubscribeSizeChange(update);
    divider.remove();
  };
}

/** 初始化失败时释放图表，避免影响表单和交易明细。 */
function mountChart(stage, options, setup, drawer = false) {
  const cleanups = [];
  let chart;
  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    activeDestroyers.delete(destroy);
    try {
      for (const cleanup of cleanups.reverse()) cleanup();
    } finally {
      chart?.remove();
    }
  };
  try {
    const themeOpts = chartThemeOptions();
    chart = createChart(stage, { ...themeOpts, ...options, layout: { ...themeOpts.layout, ...options.layout },
      grid: { ...themeOpts.grid, ...options.grid }, rightPriceScale: { ...themeOpts.rightPriceScale, ...options.rightPriceScale },
      timeScale: { ...themeOpts.timeScale, ...options.timeScale } });
    const result = setup(chart, cleanups);
    const onThemeChange = () => {
      if (!destroyed) {
        const theme = chartThemeOptions();
        theme.timeScale.timeVisible = options.timeScale?.timeVisible ?? false;
        chart.applyOptions(theme);
      }
    };
    globalThis.addEventListener?.('finsoft:themechange', onThemeChange);
    cleanups.push(() => globalThis.removeEventListener?.('finsoft:themechange', onThemeChange));
    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(entries => {
        const width = entries[0]?.contentRect?.width;
        if (!destroyed && width > 120) {
          chart.applyOptions({ width: Math.floor(width) });
          if (drawer) result.resize?.();
        }
      });
      observer.observe(stage);
      cleanups.push(() => observer.disconnect());
    }
    if (!drawer) activeDestroyers.add(destroy);
    return { destroy, ...(drawer ? result : { focusDate: result }) };
  } catch {
    try { destroy(); } catch {}
    stage.replaceChildren();
    const note = document.createElement('div');
    note.className = 'hint';
    note.textContent = drawer ? '图表加载失败，请刷新重试。' : '图表加载失败，回测统计和交易明细仍可查看。';
    stage.append(note);
    return null;
  }
}

/**
 * 挂载单标的日 K 线 + 均线/VWAP + 止损轨 + 全量撮合买卖点交互图（离线 lightweight-charts@5.2.1）。
 * 严格关闭内置会动态注入 <style> 的 attributionLogo，改由页面静态署名呈现，满足严格 style-src 'self' CSP。
 */
export function mountBacktestKlineChart(container, { chartData, strategyResult }) {
  if (!container || !chartData?.bars?.length) return null;

  const stageEl = container.querySelector('.kline-canvas');
  const readoutEl = container.querySelector('.kline-readout');
  if (!stageEl) return null;
  const minMove = chartData.priceTick ?? 0.01;
  const precision = minMove < 0.01 ? 3 : 2;
  const priceFormat = { type: 'price', precision, minMove };
  const fmtNum = v => Number.isFinite(v) ? v.toFixed(precision) : '--';

  return mountChart(stageEl, {
    width: stageEl.clientWidth || 320,
    height: 360,
    crosshair: { mode: CrosshairMode.Normal }
  }, (chart, cleanups) => {
    const bars = chartData.bars;
    const barsByTime = new Map(bars.map(b => [b.time, b]));
    const markers = Array.isArray(strategyResult?.markers) ? strategyResult.markers : [];
    const markersByTime = new Map();
    for (const m of markers) {
      if (!markersByTime.has(m.time)) markersByTime.set(m.time, []);
      markersByTime.get(m.time).push(m);
    }
    const stopTrack = Array.isArray(strategyResult?.stopTrack) ? strategyResult.stopTrack : [];
    const stopByTime = new Map(stopTrack.map(s => [s.time, s]));

    // A 股红涨绿跌蜡烛图
    const candleSeries = chart.addSeries(CandlestickSeries, {
      priceFormat,
      upColor: '#d93025',
      downColor: '#137333',
      borderVisible: false,
      wickUpColor: '#d93025',
      wickDownColor: '#137333'
    });
    candleSeries.setData(bars.map(b => ({
      time: b.time, open: b.open, high: b.high, low: b.low, close: b.close
    })));

    // 底部 18% 成交量柱
    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: ''
    });
    volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    volumeSeries.setData(bars.map(b => ({
      time: b.time,
      value: b.volume || 0,
      color: b.close >= b.open ? 'rgba(217, 48, 37, 0.32)' : 'rgba(19, 115, 51, 0.32)'
    })));

    const overlayGroups = {
      ma20: [{ key: 'ma20', color: '#2563eb' }],
      ma60: [{ key: 'ma60', color: '#d97706' }],
      vwap: [{ key: 'vwap20', color: '#7c3aed' }],
      boll: [{ key: 'bollUpper', color: '#0f766e' }, { key: 'bollLower', color: '#0f766e' }]
    };
    const overlays = new Map(Object.entries(overlayGroups).map(([group, fields]) => [group, fields.map(({ key, color }) => {
      const series = chart.addSeries(LineSeries, {
        color, lineWidth: 1, visible: group !== 'boll', priceFormat, priceLineVisible: false, lastValueVisible: false
      });
      series.setData(bars.map(bar => bar[key] == null ? { time: bar.time } : { time: bar.time, value: bar[key] }));
      return series;
    })]));

    // 每段保护线只覆盖真实持仓日期，同一段内按阶段着色。
    const stopLines = [];
    let run = [];
    let previousStage = null;
    const addStopLine = () => {
      if (!run.length) return;
      const series = chart.addSeries(LineSeries, {
        color: STOP_COLORS[previousStage] ?? '#be123c', lineWidth: 1, lineStyle: LineStyle.Dashed,
        priceFormat, priceLineVisible: false, lastValueVisible: false
      });
      series.setData(run);
      stopLines.push(series);
      run = [];
    };
    for (const bar of bars) {
      const stop = stopByTime.get(bar.time);
      if (!stop || stop.stage !== previousStage) {
        addStopLine();
        previousStage = stop?.stage ?? null;
      }
      if (stop) run.push({ time: bar.time, value: stop.value });
    }
    addStopLine();
    overlays.set('stop', stopLines);
    for (const control of container.querySelectorAll('[data-chart-layer]')) {
      const lines = overlays.get(control.dataset.chartLayer) ?? [];
      const apply = () => lines.forEach(series => series.applyOptions({ visible: control.checked }));
      control.addEventListener('change', apply);
      cleanups.push(() => control.removeEventListener('change', apply));
      apply();
    }

    // 全量撮合买卖点标记（含样本内外切分提示）
    const chartMarkers = markers
      .filter(m => barsByTime.has(m.time))
      .map(m => ({ time: m.time, ...markerStyle(m) }))
      .sort((a, b) => a.time.localeCompare(b.time));
    if (chartMarkers.length) {
      createSeriesMarkers(candleSeries, chartMarkers);
    }

    // 悬停同步读数栏：同时显示复盘展示口径与策略当时计算值/原始成交价
    const renderReadout = time => {
      if (!readoutEl) return;
      const bar = barsByTime.get(time) ?? bars.at(-1);
      if (!bar) return;
      const stop = stopByTime.get(bar.time);
      const dayMarkers = markersByTime.get(bar.time) || [];
      const corpSuffix = chartData.hasCorporateActions
        ? `（当时原价 收 ${fmtNum(bar.rawClose)}${bar.rawMa20 != null ? ` / MA20 ${fmtNum(bar.rawMa20)}` : ''}）`
        : '';
      const stopText = stop
        ? ` · 保护轨 ${fmtNum(stop.value)}${chartData.hasCorporateActions && stop.rawValue != null ? `(原 ${fmtNum(stop.rawValue)})` : ''}`
        : '';
      const markerText = dayMarkers.length
        ? ' · ' + dayMarkers.map(m => `${m.type === 'buy' ? '买入' : m.type === 'stop' ? '止损' : m.type === 'sell_half' ? '减半' : '卖出'} @ ${fmtNum(m.price)}${chartData.hasCorporateActions ? `(实成 ${fmtNum(m.rawPrice)})` : ''}${m.reason ? `「${m.reason}」` : ''}`).join('；')
        : '';
      readoutEl.textContent = `${bar.time}  开 ${fmtNum(bar.open)} 高 ${fmtNum(bar.high)} 低 ${fmtNum(bar.low)} 收 ${fmtNum(bar.close)}${corpSuffix}  MA20 ${fmtNum(bar.ma20)}  MA60 ${fmtNum(bar.ma60)}${stopText}${markerText}`;
    };
    renderReadout(bars.at(-1)?.time);

    chart.subscribeCrosshairMove(param => {
      const time = param?.time;
      const date = typeof time === 'string' ? time : time?.year
        ? [time.year, String(time.month).padStart(2, '0'), String(time.day).padStart(2, '0')].join('-')
        : null;
      renderReadout(date ?? bars.at(-1)?.time);
    });

    chart.timeScale().fitContent();

    cleanups.push(addSampleDivider(stageEl, chart, chartData.inSampleEnd));
    return date => {
      const index = bars.findIndex(bar => bar.time === date);
      if (index < 0) return;
      chart.timeScale().setVisibleLogicalRange({ from: index - 12, to: index + 12 });
      renderReadout(date);
      container.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };
  });
}

/**
 * 挂载多线净值对比图（用于 M3 18 只 ETF 轮动三线对比：轮动策略 vs 沪深300 vs 等权基准）。
 */
export function mountEquityCompareChart(container, { seriesList = [], inSampleEnd = '' }) {
  if (!container || !seriesList.length) return null;
  const stageEl = container.querySelector('.kline-canvas');
  if (!stageEl) return null;
  return mountChart(stageEl, {
    width: stageEl.clientWidth || 320,
    height: 280
  }, (chart, cleanups) => {
    for (const item of seriesList) {
      if (!item?.data?.length) continue;
      const s = chart.addSeries(LineSeries, {
        color: item.color || '#2563eb',
        lineWidth: item.lineWidth || 2,
        lineStyle: item.dashed ? LineStyle.Dashed : LineStyle.Solid,
        priceLineVisible: false
      });
      s.setData(item.data);
    }
    chart.timeScale().fitContent();
    cleanups.push(addSampleDivider(stageEl, chart, inSampleEnd));
  });
}

const stamp = (date, minute) => Date.parse(date + 'T00:00:00+08:00') / 1000 + minute * 60;
const shanghaiLabel = time => new Date((time + 28800) * 1000).toISOString().slice(5, 16).replace('T', ' ');
const dateLabel = time => typeof time === 'string' ? time : time?.year
  ? [time.year, String(time.month).padStart(2, '0'), String(time.day).padStart(2, '0')].join('-') : '';
const margins = { top: 0.08, bottom: 0.22 };
const signed = n => (n > 0.00001 ? '+' : '') + (Math.abs(n) < 0.00001 ? 0 : n).toFixed(2) + '%';

/** 鼠标拖动和触控缩放不触发历史钻取。 */
function drilldown(stage, chart, dates, onDay, cleanups) {
  let start, tap;
  const down = e => {
    tap = false;
    start = e.isPrimary && e.button === 0 ? [e.clientX, e.clientY] : null;
  };
  const up = e => {
    tap = start && Math.hypot(e.clientX - start[0], e.clientY - start[1]) < 5;
    start = null;
  };
  stage.addEventListener('pointerdown', down, true);
  stage.addEventListener('pointerup', up, true);
  chart.subscribeClick(param => {
    const d = dateLabel(param.time);
    if (tap && dates.has(d)) onDay(d);
    tap = false;
  });
  cleanups.push(() => {
    stage.removeEventListener('pointerdown', down, true);
    stage.removeEventListener('pointerup', up, true);
  });
}

/** 抽屉持有自己的生命周期。分时每次仅更新 240 个槽，日 K 与分钟 K 共享蜡烛图。 */
export function mountIntradayTimelineChart(panel, data, onDay) {
  const stage = panel.querySelector('.kline-canvas');
  const readout = panel.querySelector('.kline-readout');
  const daily = data.timeframe === '1d', timeline = data.timeframe === 'timeline';
  const precision = data.kind === 'etf' ? 3 : 2;
  const priceFormat = { type: 'price', precision, minMove: 10 ** -precision };
  const fmt = n => Number.isFinite(n) ? n.toFixed(precision) : '—';
  const base = data.prevClose;
  const symmetric = timeline && base > 0;
  const timeLabel = t => timeline ? shanghaiLabel(t).slice(-5) : shanghaiLabel(t);
  const dates = new Set(data.archivedMinuteDates);
  return mountChart(stage, {
    width: stage.clientWidth || 320, height: 332, crosshair: { mode: CrosshairMode.Normal },
    leftPriceScale: { visible: symmetric, scaleMargins: margins },
    rightPriceScale: { scaleMargins: margins },
    localization: daily ? {} : { timeFormatter: timeLabel },
    timeScale: daily ? {} : { timeVisible: true, secondsVisible: false, tickMarkFormatter: timeLabel,
      minBarSpacing: 0.25, rightOffset: 0 },
    handleScroll: !timeline, handleScale: !timeline
  }, (chart, cleanups) => {
    let extent = base * 0.005;
    const range = symmetric ? { autoscaleInfoProvider: () => ({ priceRange: {
      minValue: base - extent, maxValue: base + extent
    } }) } : {};
    const line = { priceLineVisible: false, lastValueVisible: false, priceFormat, ...range };
    const series = timeline ? chart.addSeries(LineSeries, { ...line, lineWidth: 2, color: '#4383ed' }) :
      chart.addSeries(CandlestickSeries, { ...line, upColor: '#d93025', downColor: '#159567',
        wickUpColor: '#d93025', wickDownColor: '#159567', borderVisible: false });
    const volume = chart.addSeries(HistogramSeries, { priceScaleId: '', priceFormat: { type: 'volume' },
      lastValueVisible: false, priceLineVisible: false });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    const average = timeline && data.kind !== 'index' && chart.addSeries(LineSeries, { ...line, color: '#df931d', lineWidth: 2 });
    let showAverage = Boolean(average);
    function measure(rows) {
      if (!symmetric) return;
      extent = Math.max(base * 0.005, ...rows.flatMap(b => showAverage ? [b.close, b.vwap] : [b.close])
        .filter(Number.isFinite).map(v => Math.abs(v - base)));
    }
    if (timeline) {
      // 独立隐藏价格轴上的透明首尾锚点锁定全天 240 槽，避免无昨收时上午分时右偏至右半屏。
      const anchor = chart.addSeries(LineSeries, {
        priceScaleId: 'timeline-anchor', color: 'transparent',
        priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false
      });
      anchor.priceScale().applyOptions({ visible: false });
      anchor.setData(Array.from({ length: 240 }, (_, i) => {
        const time = stamp(data.date, i + (i < 120 ? 571 : 661));
        return i === 0 || i === 239 ? { time, value: 0 } : { time };
      }));
    }
    if (symmetric) {
      const mirror = chart.addSeries(LineSeries, { ...line, priceScaleId: 'left', color: 'transparent',
        crosshairMarkerVisible: false, priceFormat: { type: 'custom', minMove: priceFormat.minMove,
          formatter: p => signed((p / base - 1) * 100) } });
      mirror.setData([571, 900].map(m => ({ time: stamp(data.date, m), value: base })));
      series.createPriceLine({ price: base, lineWidth: 1, lineStyle: LineStyle.Dashed, color: '#8492a6', title: '昨收' });
      mirror.createPriceLine({ price: base, lineVisible: false, color: '#64748b', axisLabelVisible: true });
    }
    if (daily) drilldown(stage, chart, dates, onDay, cleanups);
    const byTime = new Map();
    let last, previous = [], rules = [], overlayKey;
    function show(time) {
      const b = byTime.get(time) ?? last;
      if (!b) { readout.textContent = '等待首根收柱'; return; }
      const label = daily ? b.time : timeLabel(b.time);
      if (b.missing) { readout.textContent = label + ' · 数据缺失'; return; }
      const pct = symmetric && Number.isFinite(b.close) ? ` (${signed((b.close / base - 1) * 100)})` : '';
      const price = timeline ? `价 ${fmt(b.close)}${pct}` + (showAverage ? `  均 ${fmt(b.vwap)}` : '') :
        `开 ${fmt(b.open)}  高 ${fmt(b.high)}  低 ${fmt(b.low)}  收 ${fmt(b.close)}`;
      readout.textContent = `${label}  ${price}  量 ${b.volumeLots?.toLocaleString('zh-CN') ?? '—'} 手` +
        (b.forming ? ' · 形成中' : b.missingMinutes ? ' · 缺 ' + b.missingMinutes + ' 分钟' : '') +
        (daily && dates.has(b.time) ? ' · 已归档，点击查看分时' : '');
    }
    chart.subscribeCrosshairMove(p => show(daily ? dateLabel(p.time) : p.time));
    function layers({ vwap, lines }) {
      if (average && showAverage !== vwap) {
        showAverage = vwap;
        measure(previous);
        average.applyOptions({ visible: vwap });
        show();
      }
      const next = JSON.stringify(lines);
      if (overlayKey === next) return;
      overlayKey = next;
      for (const rule of rules) series.removePriceLine(rule);
      rules = lines.map(([title, price, color]) => series.createPriceLine({
        price, color, title, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true
      }));
    }
    function update(payload) {
      const rows = (timeline ? payload.timeline : payload.bars).map(b => ({
        ...b, time: daily ? b.date : stamp(b.tradeDate ?? payload.date, b.minute)
      }));
      measure(rows);
      byTime.clear();
      for (const b of rows) byTime.set(b.time, b);
      last = rows.findLast(b => !b.missing);
      const points = rows.map(b => timeline ? b.close == null ? { time: b.time } : { time: b.time, value: b.close } :
        { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close });
      const openByMinute = timeline ? new Map((payload.bars ?? []).map(b => [b.minute, b.open])) : null;
      let prevPrice = base > 0 ? base : null;
      let volColor = '#94a3b877';
      const vols = rows.map(b => {
        if (b.volumeLots == null) return { time: b.time };
        if (!timeline) {
          return { time: b.time, value: b.volumeLots, color: b.close >= b.open ? '#d9302577' : '#15956777' };
        }
        if (b.close == null) return { time: b.time, value: b.volumeLots, color: '#94a3b877' };
        const ref = prevPrice ?? openByMinute.get(b.minute) ?? null;
        if (ref != null) {
          if (b.close > ref) volColor = '#d9302577';
          else if (b.close < ref) volColor = '#15956777';
          else if (volColor === '#94a3b877' && base > 0) volColor = b.close >= base ? '#d9302577' : '#15956777';
        }
        prevPrice = b.close;
        return { time: b.time, value: b.volumeLots, color: volColor };
      });
      const incremental = !daily && !timeline && previous.length && rows.length >= previous.length &&
        rows[previous.length - 1].time === previous.at(-1).time && previous.slice(0, -1).every((p, i) =>
          ['time','open','high','low','close','volumeLots'].every(k => p[k] === rows[i][k]));
      if (incremental) {
        for (let i = previous.length - 1; i < rows.length; i++) {
          series.update(points[i]);
          volume.update(vols[i]);
        }
      } else {
        series.setData(points);
        volume.setData(vols);
      }
      if (average) average.setData(rows.map(b => b.vwap == null ? { time: b.time } : { time: b.time, value: b.vwap }));
      if (!previous.length || timeline) chart.timeScale().fitContent();
      previous = rows;
      show();
    }
    update(data);
    if (daily) createSeriesMarkers(series, data.bars.filter(b => dates.has(b.date)).map(b => ({
      time: b.date, position: 'belowBar', shape: 'circle', size: 0.5, color: '#4383ed'
    })));
    let overlay;
    function markers(rows) {
      if (!timeline) return;
      const points = rows.map(row => {
        const buy = row.action === 't_buy';
        // 实盘观察记发生时刻，图表用收柱时刻。只映射两个半场开盘，不移动模拟成交。
        const minute = row.live && (row.minute === 570 || row.minute === 780) ? row.minute + 1 : row.minute;
        return { time: stamp(data.date, minute), position: buy ? 'belowBar' : 'aboveBar',
          shape: row.live ? 'circle' : buy ? 'arrowUp' : 'arrowDown',
          color: row.live ? '#9775dc' : buy ? '#d93025' : '#159567',
          text: (row.live ? '实观' : '模拟') + (buy ? '买' : '卖') };
      }).filter(p => byTime.get(p.time)?.close > 0).sort((a,b) => a.time - b.time);
      if (points.length && !overlay) overlay = createSeriesMarkers(series, [], { autoScale: false });
      overlay?.setMarkers(points);
      stage.dataset.markerCount = String(points.length);
    }
    cleanups.push(() => { delete stage.dataset.markerCount; });
    return { update, layers, markers, resize: () => { if (timeline) chart.timeScale().fitContent(); } };
  }, true);
}
