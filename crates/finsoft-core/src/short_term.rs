use crate::{
    calendar::TradingCalendar,
    decimal_round,
    exchange::DailyBar,
    indicators::{bollinger, kalman_state, regime_probabilities, rsi6, rsrs_components, sma},
    strategy::Regime,
};
use chrono::NaiveDate;
use serde_json::{Value, json};

mod statistics;

/// 已核验的实时或收盘盘口。缺失字段不构造伪成交。
pub struct ShortQuote {
    pub date: NaiveDate,
    pub price: Option<f64>,
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub previous: Option<f64>,
    pub pct_change: Option<f64>,
    pub volume_ratio: Option<f64>,
}

/// 八套模型使用同一行情时点，供个股综合评分和盘中做 T 提示使用。
pub struct ShortAnalysis {
    pub score: u8,
    pub regime: Regime,
    pub r_breaker: Value,
    pub overnight: Value,
    pub rsrs: Value,
    pub kalman: Value,
    pub t0_hint: Value,
    pub daily_rsi6: Option<f64>,
    pub daily_boll: Option<f64>,
    pub daily_ma60: Option<f64>,
    model: Value,
    scores: Value,
    highlights: Vec<String>,
}

impl ShortAnalysis {
    pub fn into_signal(self, action: &str, label: &str) -> Value {
        json!({
            "regime": self.model["hmm"], "score": self.score, "action": action, "actionLabel": label,
            "t0Hint": self.t0_hint, "subScores": self.scores, "highlights": self.highlights, "algorithms": self.model
        })
    }
}

/// 从原始输入计算短线分和解释，当前日不会进入依赖历史定稿的模型基准窗口。
pub fn analyze_target(
    bars: &[DailyBar],
    benchmark: &[DailyBar],
    quote: &ShortQuote,
    calendar: &TradingCalendar,
) -> ShortAnalysis {
    let history = &bars[bars.len().saturating_sub(120)..];
    let closes: Vec<_> = history.iter().map(|bar| bar.close).collect();
    let all_closes: Vec<_> = bars.iter().map(|bar| bar.close).collect();
    let completed = &bars[..bars.partition_point(|bar| bar.date < quote.date)];
    let ma20 = sma(&closes, 20);
    let ma60 = sma(&closes, 60);
    let (regime, hmm) = regime_model(&closes);
    let rsrs = rsrs_model(history);
    let rb = r_breaker(completed.last(), quote);
    let dt = dual_thrust(completed, quote, 5, 0.55);
    let overnight = overnight(completed, quote);
    let kalman = kalman_model(&closes);
    let dtw = statistics::analogues(bars);
    let pairs = statistics::pairs(bars, benchmark, calendar);
    let (scores, score) = composite(
        [&rsrs, &rb, &dt, &overnight, &kalman, &dtw, &pairs],
        regime,
        quote,
        ma20,
        ma60,
    );
    let t0_hint = t0_hint(&rb, &overnight, regime);
    let mut highlights = Vec::new();
    for (model, relevant) in [
        (&rsrs, rsrs["signal"] != "neutral"),
        (&kalman, kalman["direction"] != "flat"),
        (
            &rb,
            matches!(
                rb["state"].as_str(),
                Some("breakout_buy" | "reversal_sell" | "reversal_buy" | "breakout_sell")
            ),
        ),
        (&overnight, overnight["signal"] != "neutral"),
        (&dtw, dtw["signal"] != "neutral"),
        (&pairs, pairs["signal"] != "neutral"),
    ] {
        if relevant {
            if let Some(label) = model["label"].as_str() {
                highlights.push(label.into());
            }
        }
    }
    if highlights.is_empty() {
        highlights.push(format!(
            "当前处于「{}」，各项短线数学因子表现中性",
            hmm["label"].as_str().unwrap_or("震荡横盘态")
        ));
    }
    ShortAnalysis {
        score,
        regime,
        r_breaker: rb.clone(),
        overnight: overnight.clone(),
        rsrs: rsrs.clone(),
        kalman: kalman.clone(),
        daily_rsi6: rsi6(&all_closes),
        daily_boll: bollinger(&closes).map(|boll| boll.percent_b),
        daily_ma60: ma60,
        scores,
        t0_hint,
        highlights,
        model: json!({"hmm":hmm,"rsrs":rsrs,"rBreaker":rb,"dualThrust":dt,"overnight":overnight,"kalman":kalman,"dtw":dtw,"pairs":pairs}),
    }
}

/// 大盘短线诊断与个股共用模型。指数 Dual Thrust 保留 Node 的四日参数。
pub fn analyze_market(bars: &[DailyBar], quote: &ShortQuote) -> Value {
    let closes: Vec<_> = bars.iter().map(|bar| bar.close).collect();
    let completed = &bars[..bars.partition_point(|bar| bar.date < quote.date)];
    let (_, hmm) = regime_model(&closes);
    let rsrs = rsrs_model(bars);
    let kalman = kalman_model(&closes);
    let dtw = statistics::analogues(bars);
    let rb = r_breaker(completed.last(), quote);
    let dual = dual_thrust(completed, quote, 4, 0.50);
    let mut advice = vec![format!(
        "HMM 判定大盘处于「{}」（置信 {}%）：{}",
        hmm["label"].as_str().unwrap_or_default(),
        hmm["confidence"],
        hmm["strategyAdvice"].as_str().unwrap_or_default()
    )];
    if let Some(score) = rsrs["rightSkewScore"].as_f64() {
        advice.push(format!(
            "RSRS 右偏标准分 {score}（{}）",
            rsrs["label"].as_str().unwrap_or_default()
        ));
    }
    for model in [&kalman, &dtw] {
        if let Some(label) = model["label"].as_str() {
            advice.push(label.into());
        }
    }
    json!({"regime":hmm,"algorithms":{"rsrs":rsrs,"kalman":kalman,"dtw":dtw,"rBreaker":rb,"dualThrust":dual},"advice":advice.join("；")})
}

fn regime_model(closes: &[f64]) -> (Regime, Value) {
    let (regime, [up, range, down]) = regime_probabilities(closes);
    let (state, label, advice, max) = match regime {
        Regime::TrendUp => (
            "trend_up",
            "趋势拉升态",
            "宜顺势做多：提高 RSRS、卡尔曼速度与通道突破权重，回踩均线低吸而非逆势猜顶",
            up,
        ),
        Regime::Downtrend => (
            "downtrend",
            "恐慌下跌态",
            "宜防守控仓：暂停追涨与左侧接飞刀，严格执行止损线，仅关注极端超卖后的快进快出反抽",
            down,
        ),
        Regime::Range if closes.len() < 25 => (
            "range",
            "震荡横盘态",
            "数据周期较短，默认按震荡市处理（优先参考均值回归与支撑阻力）",
            range,
        ),
        Regime::Range => (
            "range",
            "震荡横盘态",
            "宜高抛低吸：提高 R-Breaker 反转与协整均值回归权重，切忌追高突破",
            range,
        ),
    };
    (
        regime,
        json!({"state":state,"label":label,"strategyAdvice":advice,"confidence":clamp(max * 100.0),
        "probabilities":{"trend_up":round(up,3),"range":round(range,3),"downtrend":round(down,3)}}),
    )
}

/// 轮动雷达沿用 Node 的 HMM、RSRS、卡尔曼和五日动量组合。
pub fn radar_strength(bars: &[DailyBar], price: f64, pct: f64) -> Option<Value> {
    if bars.len() < 30 || !price.is_finite() || price <= 0.0 {
        return None;
    }
    let closes: Vec<_> = bars.iter().map(|bar| bar.close).collect();
    let (state, regime) = regime_model(&closes);
    let rsrs = rsrs_model(bars)["rightSkewScore"].as_f64();
    let previous = rsrs_model(&bars[..bars.len() - 1])["rightSkewScore"].as_f64();
    let velocity = kalman_model(&closes)["velocityPct"].as_f64();
    let ret5d = round((price / closes[closes.len() - 6] - 1.0) * 100.0, 2);
    let base = match state {
        Regime::TrendUp => 68.0,
        Regime::Downtrend => 32.0,
        Regime::Range => 50.0,
    };
    let strength = base
        + (rsrs.unwrap_or_default() * 16.0).clamp(-22.0, 22.0)
        + (velocity.unwrap_or_default() * 15.0).clamp(-14.0, 14.0)
        + (ret5d * 1.2).clamp(-10.0, 10.0);
    Some(
        json!({"ret5d":ret5d,"regime":regime["state"],"regimeLabel":regime["label"],
        "regimeConf":regime["confidence"],"rsrs":rsrs,"kalmanVel":velocity,"radarScore":clamp(strength),
        "turningStrong":state!=Regime::TrendUp && rsrs.is_some_and(|value|value>=0.55)
            && previous.is_some_and(|value|value<0.55) && pct>0.0}),
    )
}

fn rsrs_model(bars: &[DailyBar]) -> Value {
    let Some(model) = rsrs_components(bars) else {
        return Value::Null;
    };
    let (signal, label) = if model.right_skew >= 0.7 {
        ("bullish", "RSRS 强势看多（支撑强推）")
    } else if model.right_skew <= -0.7 {
        ("bearish", "RSRS 破位看空（阻力压制）")
    } else {
        ("neutral", "阻力支撑均衡")
    };
    json!({"beta":round(model.beta,4),"r2":round(model.r2,4),"zScore":round(model.z,3),
        "modifiedScore":round(model.modified,3),"rightSkewScore":round(model.right_skew,3),"signal":signal,"label":label})
}

fn kalman_model(closes: &[f64]) -> Value {
    let Some((filtered, velocity)) = kalman_state(closes) else {
        return Value::Null;
    };
    let price = round(filtered, 3);
    let speed = round(velocity * 100.0, 3);
    let difference = round((closes.last().unwrap() - price) / price * 100.0, 2);
    let (direction, label) = if speed >= 0.25 {
        (
            "up",
            format!(
                "卡尔曼滤波向上加速（+{speed}%/日，偏离 {}%）",
                signed(difference)
            ),
        )
    } else if speed <= -0.25 {
        (
            "down",
            format!(
                "卡尔曼滤波向下走弱（{speed}%/日，偏离 {}%）",
                signed(difference)
            ),
        )
    } else {
        (
            "flat",
            format!("卡尔曼趋势走平（速度 {}%/日）", signed(speed)),
        )
    };
    json!({"filteredPrice":price,"velocityPct":speed,"residualPct":difference,"direction":direction,"label":label})
}

fn r_breaker(previous: Option<&DailyBar>, quote: &ShortQuote) -> Value {
    let Some(bar) = previous.filter(|bar| bar.high > bar.low) else {
        return Value::Null;
    };
    let (h, l, c) = (bar.high, bar.low, bar.close);
    let pivot = (h + l + c) / 3.0;
    let b_break = round(h + 2.0 * (pivot - l), 6);
    let s_setup = round(pivot + (h - l), 6);
    let s_enter = round(2.0 * pivot - l, 6);
    let b_enter = round(2.0 * pivot - h, 6);
    let b_setup = round(pivot - (h - l), 6);
    let s_break = round(l - 2.0 * (h - pivot), 6);
    let mut response = ("range", "处于日内观察区间");
    if let Some(price) = quote.price {
        let high = quote.high.unwrap_or(price);
        let low = quote.low.unwrap_or(price);
        response = if price > b_break {
            ("breakout_buy", "上破 R-Breaker 突破买点（趋势强势）")
        } else if price < s_break {
            ("breakout_sell", "下破 R-Breaker 突破卖点（破位防守）")
        } else if high >= s_setup && price <= s_enter {
            (
                "reversal_sell",
                "触及观察卖点后回落跌破反转卖点（冲高回落做T卖点）",
            )
        } else if low <= b_setup && price >= b_enter {
            (
                "reversal_buy",
                "探及观察买点后反抽站上反转买点（日内企稳低吸）",
            )
        } else if price >= s_setup {
            ("near_sell_setup", "进入观察卖区，盯防冲高回落")
        } else if price <= b_setup {
            ("near_buy_setup", "进入观察买区，等待反抽确认")
        } else {
            response
        };
    }
    json!({"pivot":round(pivot,6),"bBreak":b_break,"sSetup":s_setup,"sEnter":s_enter,
        "bEnter":b_enter,"bSetup":b_setup,"sBreak":s_break,"state":response.0,"label":response.1})
}

fn dual_thrust(bars: &[DailyBar], quote: &ShortQuote, lookback: usize, upper_factor: f64) -> Value {
    let Some(open) = quote.open.filter(|&open| open > 0.0) else {
        return Value::Null;
    };
    if bars.len() < lookback {
        return Value::Null;
    }
    let (mut hh, mut ll, mut hc, mut lc) = (
        f64::NEG_INFINITY,
        f64::INFINITY,
        f64::NEG_INFINITY,
        f64::INFINITY,
    );
    for bar in &bars[bars.len() - lookback..] {
        (hh, ll, hc, lc) = (
            hh.max(bar.high),
            ll.min(bar.low),
            hc.max(bar.close),
            lc.min(bar.close),
        );
    }
    let range = (hh - lc).max(hc - ll);
    if range <= 0.0 {
        return Value::Null;
    }
    let upper = round(open + upper_factor * range, 3);
    let lower = round(open - 0.55 * range, 3);
    let (state, label) = match quote.price {
        Some(price) if price > upper => ("break_up", format!("放量上破 Dual Thrust 上轨({upper})")),
        Some(price) if price < lower => ("break_down", format!("跌破 Dual Thrust 下轨({lower})")),
        _ => ("inside", "运行于 Dual Thrust 通道内部".into()),
    };
    json!({"upper":upper,"lower":lower,"range":round(range,3),"state":state,"label":label})
}

fn overnight(bars: &[DailyBar], quote: &ShortQuote) -> Value {
    let Some(((previous, open), price)) = quote
        .previous
        .zip(quote.open)
        .zip(quote.price)
        .filter(|&((p, o), c)| p > 0.0 && o > 0.0 && c > 0.0)
    else {
        return Value::Null;
    };
    let gap = round((open / previous - 1.0) * 100.0, 2);
    let day = round((price / open - 1.0) * 100.0, 2);
    let ret = bars
        .len()
        .checked_sub(5)
        .map(|index| bars[index].close)
        .filter(|&base| base > 0.0)
        .map(|base| round((price / base - 1.0) * 100.0, 2));
    let high = quote.high.unwrap_or(price);
    let low = quote.low.unwrap_or(price);
    let shadow = if high > low {
        round((high - open.max(price)) / (high - low), 2)
    } else {
        0.0
    };
    let (signal, label) = if gap >= 2.5
        && quote
            .volume_ratio
            .is_some_and(|ratio| (0.0..1.25).contains(&ratio))
        && day < 0.0
    {
        (
            "gap_fade_risk",
            format!("缩量高开回落（隔夜+{gap}%，日内{day}%），短期反转抛压重"),
        )
    } else if gap <= -1.2 && day >= 1.5 {
        (
            "weak_to_strong",
            format!("低开高走弱转强（隔夜{gap}%，日内+{day}%），短线资金承接强"),
        )
    } else if let Some(ret) = ret.filter(|&ret| ret >= 16.0 && shadow >= 0.45) {
        (
            "short_reversal_sell",
            format!(
                "5日急涨+{ret}%且出现长上影({}%)，防短期获利回吐",
                clamp(shadow * 100.0)
            ),
        )
    } else if let Some(ret) = ret.filter(|&ret| ret <= -10.0 && day >= 0.8) {
        (
            "oversold_rebound",
            format!("5日超跌({ret}%)后日内企稳翻红(+{day}%)，关注超跌反抽"),
        )
    } else {
        (
            "neutral",
            format!("隔夜 {}%，日内 {}%", signed(gap), signed(day)),
        )
    };
    json!({"rOvernight":gap,"rIntraday":day,"ret5d":ret,"upperShadowRatio":shadow,"signal":signal,"label":label})
}

fn composite(
    models: [&Value; 7],
    regime: Regime,
    quote: &ShortQuote,
    ma20: Option<f64>,
    ma60: Option<f64>,
) -> (Value, u8) {
    let [rsrs, rb, dual, overnight, kalman, dtw, pairs] = models;
    let pct = quote.pct_change.unwrap_or_default();
    let mut breakout = match rb["state"].as_str() {
        Some("breakout_buy") if pct < 6.5 => 70.0,
        Some("reversal_buy") => 64.0,
        Some("reversal_sell") => 26.0,
        Some("breakout_sell") => 24.0,
        Some("near_sell_setup") => 42.0,
        Some("near_buy_setup") => 56.0,
        _ => 50.0,
    };
    let above_ma20 = ma20.is_none_or(|ma| quote.price.is_some_and(|price| price >= ma));
    breakout += match dual["state"].as_str() {
        Some("break_up") if above_ma20 && pct < 6.0 => 14.0,
        Some("break_down") => -16.0,
        _ => 0.0,
    };
    let mean_rev = match rb["state"].as_str() {
        Some("reversal_buy") => 64,
        Some("reversal_sell") => 34,
        _ => 50,
    };
    let overnight = match overnight["signal"].as_str() {
        Some("weak_to_strong") => 78,
        Some("oversold_rebound") => 72,
        Some("gap_fade_risk") => 26,
        Some("short_reversal_sell") => 24,
        _ => 50,
    };
    let rsrs = clamp(50.0 + number(rsrs, "rightSkewScore", 0.0) * 28.0);
    let kalman = clamp(50.0 + number(kalman, "velocityPct", 0.0) * 22.0);
    let dtw = clamp(
        50.0 + (number(&dtw["next3d"], "winRate", 50.0) - 50.0) * 1.1
            + number(&dtw["next3d"], "avgReturn", 0.0) * 4.5,
    );
    let pairs = if pairs["meanReverting"] == true {
        clamp(50.0 - number(pairs, "zScore", 0.0) * 14.0)
    } else {
        50
    };
    let breakout = clamp(breakout);
    let weighted = |ordered: [(u8, f64); 7]| {
        ordered
            .into_iter()
            .map(|(score, weight)| f64::from(score) * weight)
            .sum::<f64>()
    };
    let mut combined = match regime {
        Regime::TrendUp => weighted([
            (rsrs, 0.30),
            (kalman, 0.22),
            (dtw, 0.18),
            (breakout, 0.14),
            (overnight, 0.08),
            (mean_rev, 0.04),
            (pairs, 0.04),
        ]),
        Regime::Downtrend => weighted([
            (rsrs, 0.30),
            (kalman, 0.28),
            (overnight, 0.14),
            (breakout, 0.12),
            (dtw, 0.08),
            (mean_rev, 0.04),
            (pairs, 0.04),
        ]),
        Regime::Range => weighted([
            (mean_rev, 0.24),
            (rsrs, 0.20),
            (pairs, 0.16),
            (dtw, 0.16),
            (overnight, 0.10),
            (kalman, 0.08),
            (breakout, 0.06),
        ]),
    };
    let above_ma60 = ma60.is_none_or(|ma| quote.price.is_some_and(|price| price >= ma * 0.985));
    if !above_ma60 && combined > 64.0 {
        combined = 64.0 + (combined - 64.0) * 0.25;
    }
    if regime == Regime::Downtrend {
        combined = combined.min(48.0);
    }
    (
        json!({"rsrs":rsrs,"breakout":breakout,"meanRev":mean_rev,"overnight":overnight,"kalman":kalman,"dtw":dtw,"pairs":pairs}),
        clamp(combined),
    )
}

fn t0_hint(rb: &Value, overnight: &Value, regime: Regime) -> Value {
    let sell = rb["state"] == "reversal_sell";
    if sell || overnight["signal"] == "gap_fade_risk" {
        return json!({"action":"t_sell","label":"日内高抛做T机会","reason":if sell { &rb["label"] } else { &overnight["label"] }});
    }
    let buy = rb["state"] == "reversal_buy";
    if regime != Regime::Downtrend && (buy || overnight["signal"] == "weak_to_strong") {
        return json!({"action":"t_buy","label":"日内低吸做T机会","reason":if buy { &rb["label"] } else { &overnight["label"] }});
    }
    json!({"action":"wait","label":"暂不做T，等待偏离","reason":"当前盘口未出现 R-Breaker 反转或明显的高开回落、低开高走"})
}

fn number(value: &Value, key: &str, default: f64) -> f64 {
    value[key].as_f64().unwrap_or(default)
}

fn round(value: f64, digits: u32) -> f64 {
    let rounded = decimal_round(value, digits);
    if rounded == 0.0 { 0.0 } else { rounded }
}

fn signed(value: f64) -> String {
    if value >= 0.0 {
        format!("+{value}")
    } else {
        value.to_string()
    }
}

fn clamp(score: f64) -> u8 {
    score.round().clamp(0.0, 100.0) as u8
}
