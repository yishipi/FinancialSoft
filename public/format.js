export function channelLabel(ch) {
  const map = {
    bark: 'Bark(iOS)',
    wxpusher: 'WxPusher(微信)',
    pushplus: 'PushPlus(微信)',
    serverchan: 'Server酱(微信)',
    smtp: 'SMTP邮件'
  };
  return map[ch] || ch;
}

export function kindLabel(k) {
  return k === 'etf' ? 'ETF' : k === 'index' ? '指数' : '个股';
}

export function pctClass(v) {
  if (v == null) return '';
  return v > 0 ? 'up' : v < 0 ? 'down' : '';
}

export function scoreColor(score) {
  return score >= 68 ? 'up' : score <= 34 ? 'down' : '';
}

export function fmtPrice(v) {
  if (v == null) return '--';
  const n = Number(v);
  return Number.isFinite(n) ? n.toFixed(Math.abs(n) < 10 ? 3 : 2) : '--';
}

export function fmtPct(v) {
  if (v == null) return '--';
  const n = Number(v);
  return `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`;
}

export function fmtMoney(yuan) {
  if (yuan == null) return '--';
  const abs = Math.abs(yuan);
  const sign = yuan < 0 ? '-' : '+';
  if (abs >= 1e8) return `${sign}${(abs / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${sign}${(abs / 1e4).toFixed(0)}万`;
  return `${sign}${Math.round(abs)}`;
}

export function fmtSignedYuan(yuan) {
  if (yuan == null) return '--';
  return `${yuan < 0 ? '-' : '+'}¥${Math.abs(yuan).toLocaleString()}`;
}

export function fmtTime(input) {
  const d = new Date(input);
  if (Number.isNaN(d.getTime())) return '--';
  return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false, month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
