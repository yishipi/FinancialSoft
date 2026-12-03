/**
 * 可选大模型（OpenAI 兼容接口）二次复核器。
 * 盘中量化规则实时出信号不消耗 Token；当触发可操作买卖点或用户手动点击「AI复核」时调用。
 */
export async function reviewSignalWithLLM(signal, marketSignal, llmConfig) {
  if (!llmConfig?.enabled || !llmConfig.apiKey || !llmConfig.baseUrl || !llmConfig.model) {
    return null;
  }

  const endpoint = `${llmConfig.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const prompt = [
    '你是一名严谨的 A 股投研风控助手。请基于以下实时量化多维数据，对系统给出的买卖建议进行二次交叉复核。',
    '要求：客观克制，不做保本承诺，严禁编造未提供的数据。严格按 JSON 返回，字段为：',
    '{"verdict":"赞同买入|谨慎观望|赞同卖出|建议减仓","summary":"不超过80字的核心判断","keyPoints":["要点1","要点2"],"caution":"不超过60字的关键风控提示"}',
    '',
    `【大盘环境】${marketSignal ? `${marketSignal.summary}；风险：${(marketSignal.risks || []).join('；') || '无'}` : '暂无'}`,
    `【标的】${signal.targetName} (${signal.targetKind})`,
    `【现价/涨跌幅】${signal.price ?? '--'} / ${signal.pctChange ?? '--'}%`,
    signal.dimensions.length
      ? `【量化评分与建议】${signal.score}/100 -> ${signal.actionLabel}（置信度 ${signal.confidence}%）\n【各维度得分】${signal.dimensions.map(d => `${d.label}:${d.score}`).join('，')}`
      : `【规则信号】${signal.actionLabel}`,
    `【主要触发理由】${signal.reasons.join('；')}`,
    `【风险提示】${(signal.risks || []).join('；') || '无明显触发项'}`,
    `【参考价位】支撑=${signal.levels?.support ?? '--'}，压力=${signal.levels?.resistance ?? '--'}，建议止损=${signal.levels?.suggestedStopLoss ?? '--'}，目标=${signal.levels?.suggestedTakeProfit ?? '--'}`
  ].join('\n');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), (llmConfig.timeoutSeconds || 25) * 1000);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${llmConfig.apiKey}`
      },
      body: JSON.stringify({
        model: llmConfig.model,
        temperature: 0.2,
        messages: [
          { role: 'system', content: '你是专业的 A 股多维量化风控复核助手，只输出合法 JSON 对象。' },
          { role: 'user', content: prompt }
        ]
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      throw new Error(`LLM HTTP ${res.status}`);
    }
    const json = await res.json();
    const content = json?.choices?.[0]?.message?.content?.trim() || '';
    const parsed = extractJsonObject(content);
    if (typeof parsed?.verdict !== 'string' || !parsed.verdict.trim() ||
        typeof parsed.summary !== 'string' || !parsed.summary.trim()) throw new Error('行情复核接口未返回有效结论');
    return {
      model: llmConfig.model,
      reviewedAt: new Date().toISOString(),
      verdict: parsed.verdict.trim(),
      summary: parsed.summary.trim(),
      keyPoints: Array.isArray(parsed?.keyPoints) ? parsed.keyPoints.map(String).slice(0, 4) : [],
      caution: String(parsed?.caution || '投资有风险，请结合自身仓位与止损纪律决策。')
    };
  } catch (error) {
    return {
      model: llmConfig.model,
      reviewedAt: new Date().toISOString(),
      verdict: 'AI复核跳过',
      summary: `大模型调用未完成（${error.name === 'AbortError' ? '超时' : error.message}），已沿用本地多维量化结论。`,
      keyPoints: [],
      caution: '请以多维量化指标和预设风控线为准。',
      failed: true
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractJsonObject(raw) {
  if (!raw) return null;
  const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start !== -1 && end > start) {
      try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
    }
    return null;
  }
}
