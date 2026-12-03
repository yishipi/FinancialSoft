import { isAbsolute, win32 } from 'node:path';
import { AppError } from './input.js';

export const DEFAULT_REVIEW_TIME = '15:30';

/** 只允许 PATH 中的 agy 或显式的本机 agy 可执行文件。 */
export function validateAgyCliPath(value = 'agy') {
  const path = typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : '';
  const plainName = /^agy(?:\.exe)?$/i;
  const localFile = !/^[\\/]{2}/.test(path) &&
    (/^[a-z]:[\\/]/i.test(path) || (process.platform !== 'win32' && isAbsolute(path))) &&
    plainName.test(win32.basename(path)) && !path.slice(2).includes(':');
  if (path.length > 260 || (!plainName.test(path) && !localFile)) {
    throw new AppError('CLI 必须是 agy、agy.exe 或它们的本机绝对路径', { status: 400, code: 'cli_invalid' });
  }
  return path;
}

/** 自动复盘只在交易日完成收盘定稿后运行。 */
export function reviewScheduleMinutes(value) {
  if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value) || value < '15:05') return null;
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
}
