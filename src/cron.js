import { AppError } from './input.js';

const monthNames = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12
};
const SHANGHAI_OFFSET_MS = 8 * 60 * 60_000;
const weekdayNames = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6
};

/** 解析标准 5 位 Cron 表达式（分 时 日 月 周，按北京时间触发）。 */
export function parseCron(source) {
  if (typeof source !== 'string') throw new AppError('Cron 表达式须为 5 位字符串，例如 10 15 * * 1-5');
  const parts = source.trim().split(/\s+/);
  if (parts.length !== 5) throw new AppError('Cron 表达式须包含 5 个字段：分 时 日 月 周');
  return {
    expression: parts.join(' '),
    minute: parseField(parts[0], 0, 59, null, '分钟'),
    hour: parseField(parts[1], 0, 23, null, '小时'),
    dayOfMonth: parseField(parts[2], 1, 31, null, '日期'),
    month: parseField(parts[3], 1, 12, monthNames, '月份'),
    dayOfWeek: parseField(parts[4], 0, 7, weekdayNames, '星期', value => (value === 7 ? 0 : value))
  };
}

/** 计算给定时间之后下一次触发的毫秒时间戳。 */
export function nextCronTime(source, fromMs = Date.now()) {
  const schedule = typeof source === 'string' ? parseCron(source) : source;
  // 用 UTC 日期方法处理固定 UTC+8 的交易所墙钟，避免受宿主时区影响。
  const cursor = new Date(Math.floor(fromMs / 60_000) * 60_000 + 60_000 + SHANGHAI_OFFSET_MS);
  const maxYear = cursor.getUTCFullYear() + 5;

  while (cursor.getUTCFullYear() <= maxYear) {
    if (!schedule.month.values.has(cursor.getUTCMonth() + 1)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    const domMatch = schedule.dayOfMonth.values.has(cursor.getUTCDate());
    const dowMatch = schedule.dayOfWeek.values.has(cursor.getUTCDay());
    const dayMatches = (!schedule.dayOfMonth.wildcard && !schedule.dayOfWeek.wildcard)
      ? (domMatch || dowMatch)
      : (domMatch && dowMatch);
    if (!dayMatches) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!schedule.hour.values.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!schedule.minute.values.has(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return cursor.getTime() - SHANGHAI_OFFSET_MS;
  }
  throw new AppError('Cron 表达式在未来 5 年内没有可触发的时间');
}

export function previewCron(source, count = 5, fromMs = Date.now()) {
  const schedule = parseCron(source);
  const times = [];
  let cursor = fromMs;
  for (let i = 0; i < count; i++) {
    cursor = nextCronTime(schedule, cursor);
    times.push(cursor);
  }
  return { expression: schedule.expression, times };
}

function parseField(field, min, max, names, label, normalize = value => value) {
  const wildcard = field.startsWith('*');
  const values = new Set();
  for (const segment of field.split(',')) {
    if (!segment) throw new AppError(`Cron 表达式的${label}字段无效`);
    const slashParts = segment.split('/');
    if (slashParts.length > 2) throw new AppError(`Cron 表达式的${label}字段无效`);
    const [rangePart, stepPart] = slashParts;
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) throw new AppError(`Cron 表达式的${label}字段无效`);
      step = Number(stepPart);
      if (step < 1 || step > max - min + 1) throw new AppError(`Cron 表达式的${label}字段无效`);
    }
    let start;
    let end;
    if (rangePart === '*') {
      start = min;
      end = max;
    } else if (rangePart.includes('-')) {
      const bounds = rangePart.split('-');
      if (bounds.length !== 2) throw new AppError(`Cron 表达式的${label}字段无效`);
      start = parseToken(bounds[0], min, max, names, label);
      end = parseToken(bounds[1], min, max, names, label);
      if (start > end) throw new AppError(`Cron 表达式的${label}字段无效`);
    } else {
      start = parseToken(rangePart, min, max, names, label);
      end = stepPart === undefined ? start : max;
    }
    for (let value = start; value <= end; value += step) values.add(normalize(value));
  }
  if (!values.size) throw new AppError(`Cron 表达式的${label}字段无效`);
  return { wildcard, values };
}

function parseToken(token, min, max, names, label) {
  if (!token) throw new AppError(`Cron 表达式的${label}字段无效`);
  const lower = token.toLowerCase();
  if (names && Object.hasOwn(names, lower)) return names[lower];
  if (!/^\d+$/.test(token)) throw new AppError(`Cron 表达式的${label}字段无效`);
  const value = Number(token);
  if (value < min || value > max) throw new AppError(`Cron 表达式的${label}字段无效`);
  return value;
}
