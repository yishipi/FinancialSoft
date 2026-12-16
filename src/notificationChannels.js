import { AppError, record } from './input.js';

const CREDENTIAL_FIELDS = {
  smtp: ['pass', 'hasPass'],
  bark: ['deviceKey', 'hasKey'],
  wxpusher: ['appToken', 'hasToken'],
  pushplus: ['token', 'hasToken'],
  serverchan: ['sendKey', 'hasKey']
};

/** 各通知入口共用的通道清单与密钥字段。 */
export const NOTIFICATION_CHANNELS = Object.keys(CREDENTIAL_FIELDS);
export const SECRET_MASK = '********';

export function notificationConfig(settings, channel) {
  return channel === 'smtp' ? settings.smtp : settings.push?.[channel];
}

/** 上游错误可回显凭据。日志和调用方共用脱敏后的描述。 */
export function notificationErrorMessage(channel, config, error) {
  const field = CREDENTIAL_FIELDS[channel]?.[0];
  const secret = config?.[field];
  const message = String(error?.message || error);
  if (typeof secret !== 'string' || !secret) return message;
  const forms = new Set([secret, encodeURIComponent(secret.toWellFormed())]);
  if (channel === 'smtp') {
    forms.add(Buffer.from(secret).toString('base64'));
    if (config.user) forms.add(Buffer.from(`\0${config.user}\0${secret}`).toString('base64'));
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return message.replace(new RegExp(ordered.map(RegExp.escape).join('|'), 'g'), '[REDACTED]');
}

export function enabledNotificationChannels(settings = {}) {
  return NOTIFICATION_CHANNELS.filter(channel => notificationConfig(settings, channel)?.enabled);
}

export function publicNotificationConfig(channel, config) {
  const [secret, flag] = CREDENTIAL_FIELDS[channel];
  return { ...config, [secret]: config[secret] ? SECRET_MASK : '', [flag]: Boolean(config[secret]) };
}

/** 仅在原服务端点上复用占位密钥。端点变化必须明确提供密钥。 */
export function restoreNotificationSecret(channel, value, settings, override = {}) {
  const [secret] = CREDENTIAL_FIELDS[channel];
  const current = notificationConfig(settings, channel);
  return restoreBoundSecret(value, current, override, secret,
    channel === 'smtp' ? ['host', 'port', 'secure', 'user'] : channel === 'bark' ? ['serverUrl'] : []);
}

export function restoreNotificationConfig(channel, override, settings) {
  if (override == null) return null;
  record(override, '推送配置');
  const [secret] = CREDENTIAL_FIELDS[channel];
  const config = channel === 'bark' && Object.hasOwn(override, 'serverUrl')
    ? { ...override, serverUrl: httpEndpoint(override.serverUrl, 'Bark 服务地址') } : override;
  const current = notificationConfig(settings, channel);
  const value = Object.hasOwn(config, secret) ? config[secret] : current[secret] ? SECRET_MASK : '';
  return { ...config, [secret]: restoreNotificationSecret(channel, value, settings, config) };
}

export function restoreBoundSecret(value, current, override, field, endpointFields) {
  if (value !== SECRET_MASK) return value;
  if (current[field] && endpointFields.some(key => Object.hasOwn(override, key) && override[key] !== current[key])) {
    throw new AppError('服务地址或账户已更改，请重新输入密钥');
  }
  return current[field];
}

export function httpEndpoint(value, label) {
  const parsed = typeof value === 'string' ? URL.parse(value) : null;
  const loopback = parsed?.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname);
  if (!parsed || (parsed.protocol !== 'https:' && !loopback) || parsed.username || parsed.password || /[?#]/.test(value)) {
    throw new AppError(`${label}须为 HTTPS 或本机回环 HTTP 地址，且不得包含凭据、查询参数或片段`);
  }
  return value;
}
