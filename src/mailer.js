import nodemailer from 'nodemailer';
import { AppError } from './input.js';
import { enabledNotificationChannels, notificationErrorMessage } from './notificationChannels.js';
import { ACTION_RANK } from './signalActions.js';

export function hasAnyAlertChannel(settings) {
  return enabledNotificationChannels(settings ?? {}).length > 0;
}

/**
 * 判断某条最新信号是否应当触发通知（状态跃迁 + 冷却去重，防止盘中轰炸）。
 */
export function shouldSendSignalAlert(signal, prevState, settings, nowMs = Date.now()) {
  if (!hasAnyAlertChannel(settings)) return { send: false, reason: '未启用任何通知通道' };
  if (signal.targetKind === 'market' && !settings.alertOnMarketSignal) {
    return { send: false, reason: '未开启大盘信号邮件提醒' };
  }
  if (signal.targetKind !== 'market' && !settings.alertOnWatchlistSignal) {
    return { send: false, reason: '未开启自选标的邮件提醒' };
  }

  const rank = ACTION_RANK[signal.action] ?? 0;
  const minLevel = settings.alertMinLevel || 'actionable';
  if (minLevel === 'strong' && Math.abs(rank) < 2) {
    return { send: false, reason: '未达到强烈买卖阈值' };
  }
  if (minLevel === 'actionable' && Math.abs(rank) < 1) {
    return { send: false, reason: '当前为观望状态，不发邮件' };
  }

  if (nowMs < prevState?.retryAfter) {
    return { send: false, retryPending: true, reason: '发信失败退避冷却中' };
  }

  if (!prevState?.lastAlertAction) {
    return { send: true, reason: '首次触发可操作信号' };
  }

  const cooldownMs = Math.max(1, settings.alertCooldownMinutes ?? 30) * 60_000;
  const elapsed = nowMs - (prevState.lastAlertedAt || 0);
  const prevAlertRank = ACTION_RANK[prevState.lastAlertAction] ?? 0;

  // 信号方向反转（买<->卖）或强度升级（买->强买，卖->强卖）：不受冷却限制立即通知
  const directionChanged = Math.sign(rank) !== Math.sign(prevAlertRank) && rank !== 0;
  const escalated = Math.sign(rank) === Math.sign(prevAlertRank) && Math.abs(rank) > Math.abs(prevAlertRank);
  if (directionChanged) return { send: true, reason: '买卖方向发生切换' };
  if (escalated) return { send: true, reason: '信号强度升级' };

  // 曾回落至观望(hold)（包括在冷却期内回落过），再次进入买卖区间：冷却期满后无需分差 >= 5 即可重新提醒
  if ((prevState.lastAction === 'hold' || prevState.seenHoldSinceAlert) && elapsed >= cooldownMs) {
    return { send: true, reason: '由观望重新进入买卖区间' };
  }

  // 持续同等级信号：仅在超过冷却时间且评分继续变化 >= 5 分时再次提醒
  if (elapsed >= cooldownMs && Math.abs(signal.score - (prevState.lastScore ?? 50)) >= 5) {
    return { send: true, reason: '冷却期满且评分显著变化' };
  }

  return { send: false, reason: `冷却防重中（上次提醒为 ${prevState.lastAlertAction}）` };
}

export class MailService {
  constructor(store, { createTransport = nodemailer.createTransport } = {}) {
    this.store = store;
    this.createTransport = createTransport;
  }

  validateSmtp(smtp) {
    if (!smtp?.host || !smtp?.user || !smtp?.pass || !smtp?.to) {
      throw new AppError('请完整配置 SMTP 服务器、发件账号、授权码和收件邮箱');
    }
  }

  buildTransport(smtp) {
    this.validateSmtp(smtp);
    return this.createTransport({
      host: smtp.host,
      port: Number(smtp.port || 465),
      secure: Boolean(smtp.secure),
      auth: { user: smtp.user, pass: smtp.pass },
      connectionTimeout: 12_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000
    });
  }

  /** SMTP 失败对 UI 和日志使用同一份脱敏错误。 */
  #logFailure(smtp, event, error) {
    const message = notificationErrorMessage('smtp', smtp, error);
    this.store.logEmail({ ...event, channel: 'smtp', recipient: smtp?.to || '', status: 'failed', error: message });
    return message;
  }

  async sendTestEmail(overrideSmtp) {
    const cfg = this.store.settings();
    const smtp = overrideSmtp ? { ...cfg.smtp, ...overrideSmtp } : cfg.smtp;
    this.validateSmtp(smtp);
    const subject = '【A股脉搏】SMTP 邮件通知测试成功';
    const html = `
      <div style="font-family:'Segoe UI','Microsoft YaHei',sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:10px;">
        <h2 style="margin:0 0 12px;color:#111827;">邮件通知通道测试成功</h2>
        <p style="color:#4b5563;line-height:1.6;">当 A 股大盘或自选标的触发多维度买入/卖出建议时，系统将自动发送结构化分析报告到此邮箱。</p>
        <p style="font-size:12px;color:#9ca3af;margin-top:16px;">发送时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p>
      </div>`;
    try {
      const transporter = this.buildTransport(smtp);
      await transporter.sendMail({
        from: smtp.from || smtp.user,
        to: smtp.to,
        subject,
        html
      });
      this.store.logEmail({ kind: 'test', recipient: smtp.to, subject, status: 'sent' });
      return { ok: true, recipient: smtp.to };
    } catch (error) {
      const message = this.#logFailure(smtp, { kind: 'test', subject }, error);
      throw new AppError(`测试邮件发送失败：${message}`, { code: 'mail_failed', status: 502 });
    }
  }

  /** 独立提醒与推送共用同一正文，不套用波段建议模板。 */
  async sendIntradayAlert(targetKey, subject, body) {
    return this.sendPlainAlert({ kind: 'intraday', targetKey, subject, body });
  }

  /** 发送纯文本提醒并按明确 kind（如 holding_risk / holding_notice / intraday）记录审计日志。 */
  async sendPlainAlert({ kind, targetKey, subject, body }) {
    const { smtp } = this.store.settings();
    try {
      const transport = this.buildTransport(smtp);
      await transport.sendMail({ from: smtp.from || smtp.user, to: smtp.to, subject, text: body });
      this.store.logEmail({ kind, targetKey, recipient: smtp.to, subject, status: 'sent' });
      return { sent: true, subject };
    } catch (error) {
      return { sent: false, error: this.#logFailure(smtp, { kind, targetKey, subject }, error) };
    }
  }

  async sendSignalAlert(signal, marketSignal, reasonNote = '') {
    const cfg = this.store.settings();
    const smtp = cfg.smtp;
    const isBuy = signal.action === 'buy' || signal.action === 'strong_buy';
    const badgeColor = isBuy ? '#c81e1e' : '#0f766e'; // A股红买绿卖
    const pctText = signal.pctChange != null ? `${signal.pctChange >= 0 ? '+' : ''}${signal.pctChange.toFixed(2)}%` : '--';
    const subject = `【${signal.actionLabel}】${signal.targetName} 现价 ${signal.price ?? '--'} (${pctText}) · 评分 ${signal.score}`;
    let transporter;
    try {
      transporter = this.buildTransport(smtp);
    } catch (error) {
      return { sent: false, error: this.#logFailure(smtp, { kind: 'signal', targetKey: signal.targetKey, subject }, error) };
    }

    const dimRows = signal.dimensions.map(d => `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;">${esc(d.label)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;text-align:center;">${d.weight}%</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;text-align:right;font-weight:600;color:${d.score >= 65 ? '#c81e1e' : d.score <= 35 ? '#0f766e' : '#334155'};">${d.score} / 100</td>
      </tr>`).join('');

    const stBlock = signal.shortTerm?.regime ? `
      <div style="margin-top:14px;padding:12px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:12.5px;line-height:1.6;">
        <div style="font-weight:600;color:#0f172a;margin-bottom:4px;">短线自适应数学诊断 · ${esc(signal.shortTerm.regime.label)}（短线评分 ${signal.shortTerm.score ?? '--'}）</div>
        ${signal.shortTerm.algorithms?.rsrs ? `<div>RSRS右偏分：<strong>${signal.shortTerm.algorithms.rsrs.rightSkewScore}</strong> | 卡尔曼速度：<strong>${signal.shortTerm.algorithms.kalman?.velocityPct ?? '--'}%/日</strong></div>` : ''}
        ${signal.shortTerm.algorithms?.dtw ? `<div>${esc(signal.shortTerm.algorithms.dtw.label)}</div>` : ''}
      </div>` : '';

    const llmBlock = signal.llmReview ? `
      <div style="margin-top:16px;padding:12px 14px;background:#f8fafc;border-left:4px solid #294bd5;border-radius:6px;">
        <div style="font-weight:600;color:#1e293b;margin-bottom:6px;">AI 二次复核（${esc(signal.llmReview.model)}）：${esc(signal.llmReview.verdict)}</div>
        <div style="color:#334155;font-size:13px;line-height:1.6;">${esc(signal.llmReview.summary)}</div>
        ${signal.llmReview.keyPoints?.length ? `<ul style="margin:6px 0 0;padding-left:18px;font-size:13px;color:#475569;">${signal.llmReview.keyPoints.map(p => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}
        <div style="margin-top:6px;font-size:12px;color:#9a3412;">风控提醒：${esc(signal.llmReview.caution)}</div>
      </div>` : '';

    const html = `
      <div style="font-family:'Segoe UI','Microsoft YaHei',sans-serif;max-width:660px;margin:0 auto;color:#1f2937;background:#ffffff;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden;">
        <div style="background:${badgeColor};color:#ffffff;padding:18px 22px;">
          <div style="font-size:12px;opacity:.9;">A股脉搏 · 实时多维信号预警 ${reasonNote ? `(${esc(reasonNote)})` : ''}</div>
          <h2 style="margin:6px 0 4px;font-size:20px;">${esc(signal.actionLabel)} · ${esc(signal.targetName)}</h2>
          <div style="font-size:14px;">现价：<strong>${signal.price ?? '--'}</strong>（${pctText}）${signal.dimensions.length
            ? ` | 综合评分：<strong>${signal.score}/100</strong> | 置信度：${signal.confidence}%` : ''}</div>
        </div>
        <div style="padding:18px 22px;">
          ${marketSignal && signal.targetKey !== 'MARKET' ? `<p style="margin:0 0 14px;padding:10px 12px;background:#f8fafc;border-radius:6px;font-size:13px;color:#334155;"><strong>大盘背景：</strong>${esc(marketSignal.summary)}</p>` : ''}
          <h3 style="margin:0 0 8px;font-size:15px;">核心触发理由</h3>
          <ul style="margin:0 0 14px;padding-left:18px;font-size:13px;line-height:1.65;color:#1e293b;">
            ${signal.reasons.map(r => `<li>${esc(r.replaceAll('（冲高回落做T卖点）', ''))}</li>`).join('')}
          </ul>
          ${signal.risks?.length ? `
            <h3 style="margin:0 0 8px;font-size:15px;color:#991b1b;">风险与注意项</h3>
            <ul style="margin:0 0 14px;padding-left:18px;font-size:13px;line-height:1.65;color:#7f1d1d;">
              ${signal.risks.map(r => `<li>${esc(r)}</li>`).join('')}
            </ul>` : ''}
          <h3 style="margin:0 0 8px;font-size:15px;">多维度拆解</h3>
          <table style="width:100%;border-collapse:collapse;font-size:13px;margin-bottom:14px;">
            <thead><tr style="background:#f8fafc;color:#64748b;"><th style="text-align:left;padding:8px 10px;">维度</th><th style="padding:8px 10px;">权重</th><th style="text-align:right;padding:8px 10px;">得分</th></tr></thead>
            <tbody>${dimRows}</tbody>
          </table>
          ${signal.levels && (signal.levels.support || signal.levels.suggestedStopLoss) ? `
            <div style="display:flex;flex-wrap:wrap;gap:12px;font-size:12px;color:#475569;background:#f8fafc;padding:10px 12px;border-radius:6px;">
              <span>20日支撑：<strong>${signal.levels.support ?? '--'}</strong></span>
              <span>20日压力：<strong>${signal.levels.resistance ?? '--'}</strong></span>
              <span>参考止损：<strong>${signal.levels.suggestedStopLoss ?? '--'}</strong></span>
              <span>参考目标：<strong>${signal.levels.suggestedTakeProfit ?? '--'}</strong></span>
            </div>` : ''}
          ${stBlock}
          ${llmBlock}
          <p style="margin:18px 0 0;font-size:11px;color:#94a3b8;">采集时间：${new Date(signal.capturedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · 本邮件由本地量化分析工具自动生成，不构成投资承诺，请独立决策并严守风控。</p>
        </div>
      </div>`;

    try {
      await transporter.sendMail({
        from: smtp.from || smtp.user,
        to: smtp.to,
        subject,
        html
      });
      this.store.logEmail({ kind: 'signal', targetKey: signal.targetKey, recipient: smtp.to, subject, status: 'sent' });
      return { sent: true, subject };
    } catch (error) {
      return { sent: false, error: this.#logFailure(smtp, { kind: 'signal', targetKey: signal.targetKey, subject }, error) };
    }
  }

  async sendSummaryDigest(marketSnapshot, signals, label = 'A股盘面汇总简报', radar = null) {
    const cfg = this.store.settings();
    const smtp = cfg.smtp;
    const subject = `【A股脉搏】${label} · 大盘评分 ${marketSnapshot?.score ?? '--'}`;
    let transporter;
    try {
      transporter = this.buildTransport(smtp);
    } catch (error) {
      const message = this.#logFailure(smtp, { kind: 'summary', subject }, error);
      throw new AppError(`汇总简报发送失败：${message}`, { code: 'mail_failed', status: 502 });
    }
    const rows = signals.map(s => `
      <tr>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;font-weight:600;">${esc(s.targetName)}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;text-align:right;">${s.price ?? '--'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;text-align:right;color:${(s.pctChange ?? 0) >= 0 ? '#c81e1e' : '#0f766e'};">${s.pctChange != null ? `${s.pctChange >= 0 ? '+' : ''}${s.pctChange.toFixed(2)}%` : '--'}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;text-align:center;font-weight:600;">${s.score}</td>
        <td style="padding:8px 10px;border-bottom:1px solid #f1f5f9;">${esc(s.actionLabel)}</td>
      </tr>`).join('');
    const radarBlock = radar?.leaders?.length ? `
      <h3 style="margin:16px 0 8px;font-size:15px;">主流行业 ETF 轮动雷达 · 最强主线 Top 3</h3>
      <ul style="margin:0;padding-left:18px;font-size:13px;line-height:1.65;color:#1e293b;">
        ${radar.leaders.slice(0, 3).map(item => `<li><strong>${esc(item.name)} (${esc(item.code)})</strong>：当日 ${item.pctChange >= 0 ? '+' : ''}${item.pctChange}% | ${esc(item.regimeLabel)} | RSRS ${item.rsrs ?? '--'} | 轮动分 ${item.radarScore}</li>`).join('')}
      </ul>` : '';
    const html = `
      <div style="font-family:'Segoe UI','Microsoft YaHei',sans-serif;max-width:680px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;">
        <h2 style="margin:0 0 8px;">${esc(label)}</h2>
        <p style="margin:0 0 14px;color:#334155;">${esc(marketSnapshot?.summary || '暂无大盘快照')}</p>
        <table style="width:100%;border-collapse:collapse;font-size:13px;">
          <thead><tr style="background:#f8fafc;color:#64748b;"><th style="text-align:left;padding:8px 10px;">标的</th><th style="text-align:right;padding:8px 10px;">现价</th><th style="text-align:right;padding:8px 10px;">涨跌幅</th><th style="padding:8px 10px;">评分</th><th style="text-align:left;padding:8px 10px;">建议</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="5" style="padding:12px;color:#64748b;">暂无自选标的数据</td></tr>'}</tbody>
        </table>
        ${radarBlock}
        <p style="margin:14px 0 0;font-size:11px;color:#94a3b8;">生成时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}</p>
      </div>`;
    try {
      await transporter.sendMail({ from: smtp.from || smtp.user, to: smtp.to, subject, html });
      this.store.logEmail({ kind: 'summary', channel: 'smtp', recipient: smtp.to, subject, status: 'sent' });
      return { sent: true, subject };
    } catch (error) {
      const message = this.#logFailure(smtp, { kind: 'summary', subject }, error);
      throw new AppError(`汇总简报发送失败：${message}`, { code: 'mail_failed', status: 502 });
    }
  }

  async sendDailyReviewDigest({ reviewDate, title, brief, reviewPath = '' }) {
    const cfg = this.store.settings();
    const smtp = cfg.smtp;
    const subject = `【复盘完毕】${title || `${reviewDate} A股盘后复盘`}`;
    let transporter;
    try {
      transporter = this.buildTransport(smtp);
    } catch (error) {
      const message = this.#logFailure(smtp, { kind: 'daily_review', subject }, error);
      throw new AppError(`盘后复盘邮件发送失败：${message}`, { code: 'mail_failed', status: 502 });
    }
    const briefHtml = esc(brief || '').replace(/\n/g, '<br>');
    const html = `
      <div style="font-family:'Segoe UI','Microsoft YaHei',sans-serif;max-width:680px;margin:0 auto;padding:20px;border:1px solid #e5e7eb;border-radius:12px;color:#1f2937;">
        <div style="font-size:12px;color:#64748b;margin-bottom:4px;">A股脉搏 · 本地 AI 盘后复盘简报（${esc(reviewDate)}）</div>
        <h2 style="margin:0 0 12px;color:#0f172a;">${esc(title || `${reviewDate} A股盘后复盘`)}</h2>
        <div style="padding:14px 16px;background:#f8fafc;border-left:4px solid #294bd5;border-radius:6px;font-size:13.5px;line-height:1.75;color:#1e293b;">${briefHtml}</div>
        ${reviewPath ? `<p style="margin:14px 0 0;font-size:12px;color:#475569;">完整复盘已归档至本机：<code>${esc(reviewPath)}</code>（也可在软件「大盘与实时看板」直接展开阅读）。</p>` : ''}
        <p style="margin:10px 0 0;font-size:11px;color:#94a3b8;">生成时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })} · 仅供复盘参考，不构成投资建议。</p>
      </div>`;
    try {
      await transporter.sendMail({ from: smtp.from || smtp.user, to: smtp.to, subject, html });
      this.store.logEmail({ kind: 'daily_review', channel: 'smtp', recipient: smtp.to, subject, status: 'sent' });
      return { sent: true, subject };
    } catch (error) {
      const message = this.#logFailure(smtp, { kind: 'daily_review', subject }, error);
      throw new AppError(`盘后复盘邮件发送失败：${message}`, { code: 'mail_failed', status: 502 });
    }
  }
}

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
