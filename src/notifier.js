import { isAbsolute } from 'node:path';
import { AppError } from './input.js';
import { esc as escapeHtml } from './mailer.js';
import { enabledNotificationChannels, httpEndpoint, notificationConfig, notificationErrorMessage } from './notificationChannels.js';
import { isChandelierExitSignal } from './signalActions.js';

/** Bark 正文按 UTF-8 字节计数，路径可完整放下时才附加。 */
function barkReviewBody(brief, pathLabel) {
  const encodedBytes = value => Buffer.byteLength(JSON.stringify(value)) - 2;
  const budget = 2800;
  const full = brief + pathLabel;
  if (encodedBytes(full) <= budget) return full;
  if (encodedBytes(brief) <= budget) return brief;
  const suffix = '…（完整正文见软件看板）';
  let bytes = encodedBytes(suffix);
  let clipped = '';
  for (const char of brief) {
    bytes += encodedBytes(char);
    if (bytes > budget) break;
    clipped += char;
  }
  return clipped + suffix;
}

/**
 * 多通道实时通知分发器：
 * 同时支持 Bark (iOS 系统级秒推) + 微信个人推送 (WxPusher / PushPlus / Server酱) + SMTP 邮件。
 * 各通道独立并行发送与记录审计日志，单一通道异常不影响其他通道送达。
 */
export class NotificationService {
  constructor(store, mailService, { fetchImpl = globalThis.fetch } = {}) {
    this.store = store;
    this.mailService = mailService;
    this.fetchImpl = fetchImpl;
  }

  enabledChannels(settings = this.store.settings()) {
    return enabledNotificationChannels(settings);
  }

  /** 正常通知发送到全部已启用通道，简报补发可指定尚未覆盖的通道。 */
  async sendSignal(signal, marketSignal, reasonNote = '', { channels: requestedChannels, intraday } = {}) {
    const settings = this.store.settings();
    const channels = this.enabledChannels(settings).filter(channel => !requestedChannels || requestedChannels.includes(channel));
    if (!channels.length) return { sent: false, error: '未启用任何推送通道', channels: [] };

    const pctText = signal.pctChange != null ? `${signal.pctChange >= 0 ? '+' : ''}${signal.pctChange.toFixed(2)}%` : '--';
    const title = `【${signal.actionLabel}】${signal.targetName} ${signal.price ?? '--'} (${pctText}) · ${signal.score}分`;
    const bodyLines = [
      reasonNote ? `触发：${reasonNote}` : '',
      `理由：${(signal.reasons || []).slice(0, 2).join('；')}`,
      signal.levels?.trailingStopPrice
        ? `移动止盈线：${signal.levels.trailingStopPrice}`
        : (signal.levels?.suggestedStopLoss ? `参考止损：${signal.levels.suggestedStopLoss} | 目标：${signal.levels.suggestedTakeProfit ?? '--'}` : ''),
      signal.risks?.length ? `风险：${signal.risks[0]}` : '',
      signal.llmReview ? `AI复核(${signal.llmReview.verdict})：${signal.llmReview.summary}` : ''
    ].filter(Boolean);
    const shortBody = bodyLines.join('\n');

    // 做 T 仅接受独立发送入口传入的评估结果，波段快照中的同名字段不参与文案。
    const message = intraday ? intradayMessage(signal, intraday)
      : { title, shortBody: shortBody.replaceAll('（冲高回落做T卖点）', '') };
    const tasks = channels.map(ch => this.dispatchOne(ch, {
      kind: intraday ? 'intraday' : 'signal',
      targetKey: signal.targetKey,
      ...message,
      signal,
      marketSignal,
      reasonNote,
      settings
    }));
    const settled = await Promise.all(tasks);
    const okList = settled.filter(r => r.ok).map(r => r.channel);
    const failList = settled.filter(r => !r.ok).map(r => `${r.channel}:${r.error}`);

    return {
      sent: okList.length > 0,
      channels: okList,
      failed: failList,
      error: failList.join('；'),
      summary: okList.length ? `已推送(${okList.join('/')})` : `推送失败: ${failList.join('；')}`
    };
  }

  /** 发送中长周期持仓风控或高危公告提醒，各通道独立记录对应 kind 与 eventKey。 */
  async sendHoldingAlert({ kind, targetKey, title, body, channels: requestedChannels } = {}) {
    const settings = this.store.settings();
    const channels = this.enabledChannels(settings).filter(channel => !requestedChannels || requestedChannels.includes(channel));
    if (!channels.length) return { sent: false, error: '未启用任何推送通道', channels: [], failed: [] };

    const settled = await Promise.all(channels.map(async ch => {
      if (ch === 'smtp') {
        try {
          const r = await this.mailService.sendPlainAlert({ kind, targetKey, subject: title, body });
          return { channel: 'smtp', ok: Boolean(r.sent), error: r.error || '' };
        } catch (err) {
          return { channel: 'smtp', ok: false, error: err?.message || String(err) };
        }
      }
      return await this.sendPushChannel(ch, settings.push[ch], title, body, kind, targetKey);
    }));
    const okList = settled.filter(r => r.ok).map(r => r.channel);
    const failList = settled.filter(r => !r.ok).map(r => `${r.channel}:${r.error}`);
    return {
      sent: okList.length > 0,
      channels: okList,
      failed: failList,
      error: failList.join('；'),
      summary: okList.length ? `已推送(${okList.join('/')})` : `推送失败: ${failList.join('；')}`
    };
  }

  /** 分发午盘/收盘简报，优先展示吊灯退出，并返回各通道成功发送的信号。 */
  async sendSummary(marketSnapshot, signals, label = 'A股盘面汇总简报', radar = null) {
    const settings = this.store.settings();
    const channels = this.enabledChannels(settings);
    if (!channels.length) throw new AppError('请先启用至少一个通知通道（SMTP / Bark / 微信推送）');

    const title = `【A股脉搏】${label} · 大盘 ${marketSnapshot?.score ?? '--'}分`;
    const lines = [marketSnapshot?.summary || '暂无大盘快照'];
    const rankedSignals = signals.toSorted((a, b) => Number(isChandelierExitSignal(b)) - Number(isChandelierExitSignal(a)));
    const shortSignals = rankedSignals.slice(0, 8);
    for (const s of shortSignals) {
      const pct = s.pctChange != null ? `${s.pctChange >= 0 ? '+' : ''}${s.pctChange.toFixed(2)}%` : '--';
      lines.push(`• ${s.targetName}: ${s.price ?? '--'} (${pct}) ${s.score}分 [${s.actionLabel}]`);
    }
    if (radar?.leaders?.length) {
      lines.push('--- 主线轮动 Top 3 ---');
      for (const item of radar.leaders.slice(0, 3)) {
        lines.push(`★ ${item.name}(${item.code}) ${item.pctChange >= 0 ? '+' : ''}${item.pctChange}% | ${item.regimeLabel} | RSRS ${item.rsrs ?? '--'}`);
      }
    }
    const shortBody = lines.join('\n');

    const settled = await Promise.all(channels.map(ch => this.dispatchSummaryOne(ch, {
      title,
      shortBody,
      marketSnapshot,
      signals: rankedSignals,
      label,
      radar,
      settings
    })));
    const okList = settled.filter(r => r.ok).map(r => r.channel);
    const failList = settled.filter(r => !r.ok).map(r => `${r.channel}:${r.error}`);
    if (!okList.length) {
      throw new AppError(`汇总推送失败：${failList.join('；')}`, { code: 'notify_failed', status: 502 });
    }
    const signalIdsByChannel = Object.fromEntries(settled.map(({ channel, ok }) => {
      const included = channel === 'smtp' ? rankedSignals : shortSignals;
      return [channel, ok ? included.map(signal => signal.id) : []];
    }));
    return { sent: true, channels: okList, failed: failList, signalIdsByChannel };
  }

  /** 推送盘后简报，补推时跳过当前报告版本已送达的通道。 */
  async sendDailyReview({ reviewDate, title, brief, reviewPath = '', deliveredChannels = [] }) {
    const settings = this.store.settings();
    const enabled = this.enabledChannels(settings);
    if (!enabled.length) return { sent: false, channels: [], failed: [], error: '未启用任何推送通道' };
    const channels = enabled.filter(channel => !deliveredChannels.includes(channel));
    if (!channels.length) return { sent: false, alreadyDelivered: true, channels: [], failed: [], error: '' };

    const pushTitle = `【复盘完毕】${title || `${reviewDate} A股盘后复盘`}`;
    const text = String(brief || '');
    const localPath = reviewPath && isAbsolute(reviewPath) && !/^[/\\]{2}/.test(reviewPath) ? reviewPath : '';
    const pathLabel = localPath ? '\n\n完整复盘已保存：' + localPath : '';
    const body = text + pathLabel;
    const settled = await Promise.all(channels.map(async ch => {
      if (ch === 'smtp') {
        try {
          await this.mailService.sendDailyReviewDigest({ reviewDate, title, brief: text, reviewPath: localPath });
          return { channel: 'smtp', ok: true, error: '' };
        } catch (err) {
          return { channel: 'smtp', ok: false, error: err?.message || String(err) };
        }
      }
      return await this.sendPushChannel(ch, settings.push[ch], pushTitle, ch === 'bark' ? barkReviewBody(text, pathLabel) : body, 'daily_review', reviewDate);
    }));
    const okList = settled.filter(r => r.ok).map(r => r.channel);
    const failList = settled.filter(r => !r.ok).map(r => `${r.channel}:${r.error}`);
    return {
      sent: okList.length > 0,
      channels: okList,
      failed: failList,
      error: failList.join('；')
    };
  }

  /** 单通道一键测试推送（Bark / WxPusher / PushPlus / Server酱 / SMTP）。 */
  async testChannel(channel, overrideConfig = null) {
    const settings = this.store.settings();
    const nowText = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
    const title = '【A股脉搏】实时秒推通道测试成功';
    const body = `通道 ${channel} 已连通，后续触发买入/卖出、移动止盈或卖后接回信号时将秒级推送到此设备。\n时间：${nowText}`;

    if (channel === 'smtp') {
      return await this.mailService.sendTestEmail(overrideConfig);
    }
    const config = { ...notificationConfig(settings, channel), ...overrideConfig };
    const res = await this.sendPushChannel(channel, config, title, body, 'test', null);
    if (!res.ok) {
      throw new AppError(`${channel} 测试推送失败：${res.error}`, { code: 'notify_failed', status: 502 });
    }
    return { ok: true, channel };
  }

  async dispatchOne(channel, ctx) {
    if (channel === 'smtp') {
      try {
        const r = ctx.kind === 'intraday'
          ? await this.mailService.sendIntradayAlert(ctx.targetKey, ctx.title, ctx.shortBody)
          : await this.mailService.sendSignalAlert(ctx.signal, ctx.marketSignal, ctx.reasonNote);
        return { channel: 'smtp', ok: Boolean(r.sent), error: r.error || '' };
      } catch (err) {
        return { channel: 'smtp', ok: false, error: err?.message || String(err) };
      }
    }
    return await this.sendPushChannel(channel, ctx.settings.push[channel], ctx.title, ctx.shortBody, ctx.kind, ctx.targetKey);
  }

  async dispatchSummaryOne(channel, ctx) {
    if (channel === 'smtp') {
      try {
        await this.mailService.sendSummaryDigest(ctx.marketSnapshot, ctx.signals, ctx.label, ctx.radar);
        return { channel: 'smtp', ok: true, error: '' };
      } catch (err) {
        return { channel: 'smtp', ok: false, error: err?.message || String(err) };
      }
    }
    return await this.sendPushChannel(channel, ctx.settings.push[channel], ctx.title, ctx.shortBody, 'summary', null);
  }

  async sendPushChannel(channel, cfg, title, body, kind, targetKey) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    let recipient = channel;
    const parseJsonStrictly = async (res) => {
      if (res.status >= 300 && res.status < 400) throw new Error('推送接口返回重定向，已拒绝发送到其它地址');
      try {
        const parsed = await res.json();
        if (!parsed || typeof parsed !== 'object') throw new Error('响应非 JSON 对象');
        return parsed;
      } catch {
        throw new Error(`推送接口返回非 JSON 响应 (HTTP ${res.status})`);
      }
    };
    try {
      if (channel === 'bark') {
        if (!cfg?.deviceKey) throw new Error('未填写 Bark Device Key');
        const base = httpEndpoint(cfg.serverUrl || 'https://api.day.app', 'Bark 服务地址').replace(/\/+$/, '');
        recipient = 'Bark';
        const res = await this.fetchImpl(`${base}/push`, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            device_key: cfg.deviceKey,
            title,
            body,
            group: 'A股脉搏',
            sound: cfg.sound || 'bell',
            level: cfg.level || 'timeSensitive'
          }),
          signal: controller.signal
        });
        const json = await parseJsonStrictly(res);
        if (!res.ok || json.code !== 200) {
          throw new Error(json.message || `Bark 返回异常 (code=${json.code ?? 'none'}, HTTP ${res.status})`);
        }
      } else if (channel === 'wxpusher') {
        if (!cfg?.appToken || !cfg?.uids) throw new Error('未完整填写 WxPusher appToken 与 UID');
        const uids = String(cfg.uids).split(/[\s,;，；]+/).map(s => s.trim()).filter(Boolean);
        if (!uids.length) throw new Error('未填写有效的 WxPusher UID');
        recipient = `WxPusher(${uids.length}人)`;
        const res = await this.fetchImpl('https://wxpusher.zjiecode.com/api/send/message', {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            appToken: cfg.appToken,
            summary: title.slice(0, 96),
            content: `${title}\n\n${body}`,
            contentType: 1,
            uids
          }),
          signal: controller.signal
        });
        const json = await parseJsonStrictly(res);
        if (!res.ok || json.success !== true || json.code !== 1000) {
          throw new Error(json.msg || `WxPusher 返回异常 (code=${json.code ?? 'none'}, HTTP ${res.status})`);
        }
      } else if (channel === 'pushplus') {
        if (!cfg?.token) throw new Error('未填写 PushPlus Token');
        recipient = 'PushPlus(微信)';
        const res = await this.fetchImpl('https://www.pushplus.plus/send', {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            token: cfg.token,
            title,
            content: escapeHtml(body).replace(/\n/g, '<br>'),
            template: 'html',
            channel: 'wechat'
          }),
          signal: controller.signal
        });
        const json = await parseJsonStrictly(res);
        if (!res.ok || json.code !== 200) {
          throw new Error(json.msg || `PushPlus 返回异常 (code=${json.code ?? 'none'}, HTTP ${res.status})`);
        }
      } else if (channel === 'serverchan') {
        if (!cfg?.sendKey) throw new Error('未填写 Server酱 SendKey');
        recipient = 'Server酱(微信)';
        const url = `https://sctapi.ftqq.com/${encodeURIComponent(cfg.sendKey)}.send`;
        const res = await this.fetchImpl(url, {
          method: 'POST',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ title, desp: body }),
          signal: controller.signal
        });
        const json = await parseJsonStrictly(res);
        if (!res.ok || json.code !== 0) {
          throw new Error(json.message || json.info || `Server酱 返回异常 (code=${json.code ?? 'none'}, HTTP ${res.status})`);
        }
      } else {
        throw new Error(`不支持的推送通道: ${channel}`);
      }

      this.store.logEmail({ kind, channel, targetKey, recipient, subject: title, status: 'sent' });
      return { channel, ok: true, error: '' };
    } catch (error) {
      const msg = error.name === 'AbortError' ? '推送请求超时' : notificationErrorMessage(channel, cfg, error);
      this.store.logEmail({ kind, channel, targetKey, recipient, subject: title, status: 'failed', error: msg });
      return { channel, ok: false, error: msg };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 渠道与 SMTP 共用独立日内提醒，不把波段理由混入做 T 消息。 */
function intradayMessage(signal, status) {
  const policy = status.effectivePolicy === 'core_t0' ? '底仓' : '保守';
  const direction = status.action === 't_buy' ? '低吸' : '高抛';
  const aligned = status.alignedWithWave ? ' · 与主策略同向' : '';
  return {
    title: `[${policy}做T·${direction}] ${signal.targetName} 现价 ${signal.price}${aligned}`,
    shortBody: [
      status.reason + aligned,
      `已核验可卖 ${status.sellableShares ?? '未知'} 股。${status.canSellSameDay ? '该品种当日买入可当日卖出' : '新买份额受 T+1 锁定'}`,
      `估算双边费率 ${status.roundTripCostPct.toFixed(3)}%（含滑点，未计最低佣金）`,
      '仅作盘中做T参考，不替代主策略风控，不自动改动持仓成本'
    ].join('\n')
  };
}
