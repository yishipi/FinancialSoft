use crate::decimal_round;
use crate::exchange::DailyBar;
use serde::{Deserialize, Serialize};

/// 实盘绑定和单标研究共用的现行日线策略。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    AtrVolTrend,
    VpMeanReversion,
    AsymmetricReentry,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    #[default]
    Hold,
    Buy,
    Sell,
    SellHalf,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Regime {
    TrendUp,
    Downtrend,
    Range,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GateState {
    BullExpand,
    RangeShrink,
    BearWeak,
    Neutral,
    Unavailable,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayGate {
    pub available: bool,
    pub state: GateState,
    #[serde(default)]
    pub rs20: Option<f64>,
    #[serde(default)]
    pub rs5: Option<f64>,
    #[serde(default)]
    pub rs_rising: bool,
    #[serde(default)]
    pub position_scale: f64,
    #[serde(default)]
    pub sh_systemic_crash: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VolumePrice {
    pub vol_ready: bool,
    pub vol_ratio20: f64,
    pub clv: f64,
    pub vwap20: Option<f64>,
    #[serde(default)]
    pub obv_rising: bool,
    #[serde(default)]
    pub obv_breakout: bool,
    #[serde(default)]
    pub obv_bull_div: bool,
}

#[derive(Debug, Deserialize)]
pub struct Hmm {
    pub state: Regime,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rsrs {
    pub right_skew_score: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Kalman {
    pub velocity_pct: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bollinger {
    pub percent_b: f64,
}

/// 保存该收盘点可见的时点窗口、预热结果及已核验因子。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DayFactors {
    pub sub_bars: Vec<DailyBar>,
    pub ma20: Option<f64>,
    pub ma20_prev: Option<f64>,
    pub ma60: Option<f64>,
    pub atr: Option<f64>,
    pub hmm: Option<Hmm>,
    pub rsrs: Option<Rsrs>,
    pub kf: Option<Kalman>,
    pub boll: Option<Bollinger>,
    pub rsi6: Option<f64>,
    pub vp: Option<VolumePrice>,
    pub market_gate: Option<DayGate>,
    pub style_vp: Option<VolumePrice>,
    pub style_gate: Option<DayGate>,
    pub realized_vol20: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct PositionContext {
    pub holding: bool,
    pub hold_days: usize,
    pub unrealized: f64,
    pub trimmed_once: bool,
    pub last_sell_price: f64,
    pub bars_since_sell: usize,
}

#[derive(Debug, Default)]
pub struct Signal {
    pub action: Action,
    pub reason: String,
    pub position_scale: Option<f64>,
}

impl Signal {
    fn order(action: Action, reason: impl Into<String>) -> Self {
        Self {
            action,
            reason: reason.into(),
            position_scale: None,
        }
    }

    fn buy(reason: impl Into<String>, position_scale: f64) -> Self {
        Self {
            action: Action::Buy,
            reason: reason.into(),
            position_scale: Some(position_scale),
        }
    }
}

fn day_return(bars: &[DailyBar], last: &DailyBar) -> f64 {
    match bars.len().checked_sub(2).and_then(|i| bars.get(i)) {
        Some(previous) if previous.close > 0.0 => (last.close - previous.close) / previous.close,
        _ => 0.0,
    }
}

/// 日线策略只读取该次收盘已准备的因子，成交由下一交易日撮合。
pub fn evaluate(strategy: Strategy, factors: &DayFactors, position: PositionContext) -> Signal {
    let Some(last) = factors.sub_bars.last() else {
        return Signal::default();
    };
    let daily_return = day_return(&factors.sub_bars, last);
    match strategy {
        Strategy::AtrVolTrend => atr_trend(factors, position, last, daily_return),
        Strategy::VpMeanReversion => mean_reversion(factors, position, daily_return),
        Strategy::AsymmetricReentry => asymmetric(factors, position, last, daily_return),
    }
}

fn mean_reversion(factors: &DayFactors, position: PositionContext, daily_return: f64) -> Signal {
    let boll = factors.boll.as_ref().map(|boll| boll.percent_b);
    let rsi = factors.rsi6;
    let volume = factors.vp.as_ref().filter(|vp| vp.vol_ready);
    let gate = factors.market_gate.as_ref();
    if position.holding {
        if boll.is_some_and(|value| value >= 0.75) || rsi.is_some_and(|value| value >= 72.0) {
            let show =
                |value: Option<f64>| value.map_or_else(|| "--".to_owned(), |v| v.to_string());
            return Signal::order(
                Action::Sell,
                format!("量价均值回归兑现(%B={}, RSI6={})", show(boll), show(rsi)),
            );
        }
        if let Some(vp) = volume
            .filter(|vp| position.unrealized >= 0.035 && vp.vol_ratio20 >= 1.6 && vp.clv <= 0.38)
        {
            return Signal::order(
                Action::Sell,
                format!(
                    "反弹遇放量上影抛压(量比{}，CLV={})落袋",
                    vp.vol_ratio20, vp.clv
                ),
            );
        }
        if gate.is_some_and(|gate| gate.state == GateState::BearWeak)
            && (position.unrealized > 0.01 || daily_return <= -0.02)
        {
            return Signal::order(Action::Sell, "大盘量价转空，均值回归防守平仓");
        }
        if position.hold_days >= 7 && position.unrealized < 0.015 {
            return Signal::order(
                Action::Sell,
                format!("时间止损：持有满 {} 日未脱离成本区", position.hold_days),
            );
        }
        return Signal::default();
    }
    let (Some(gate), Some(vp), Some(boll), Some(rsi)) = (gate, volume, boll, rsi) else {
        return Signal::default();
    };
    if !gate.available || gate.state == GateState::BearWeak || boll > 0.16 || rsi > 30.0 {
        return Signal::default();
    }
    let tag = if vp.vol_ratio20 <= 0.75 && vp.clv >= 0.45 {
        format!("地量企稳(量比{})", vp.vol_ratio20)
    } else if vp.vol_ratio20 >= 1.35 && vp.clv >= 0.65 {
        format!("放量探底出清(量比{}，CLV={})", vp.vol_ratio20, vp.clv)
    } else if vp.obv_bull_div && vp.clv >= 0.5 {
        "OBV量价底背离".to_owned()
    } else {
        return Signal::default();
    };
    let scale = if gate.state == GateState::BullExpand {
        1.0
    } else {
        0.6
    };
    Signal::buy(
        format!(
            "超卖(%B={boll}, RSI6={rsi}) + {tag}（新仓资金上限 {}%）",
            scale * 100.0
        ),
        scale,
    )
}

fn asymmetric(
    factors: &DayFactors,
    position: PositionContext,
    last: &DailyBar,
    daily_return: f64,
) -> Signal {
    let Some(regime) = factors.hmm.as_ref().map(|hmm| hmm.state) else {
        return Signal::default();
    };
    let rsrs = factors.rsrs.as_ref().map(|rsrs| rsrs.right_skew_score);
    let velocity = factors.kf.as_ref().map(|kf| kf.velocity_pct);
    let boll = factors.boll.as_ref().map(|boll| boll.percent_b);
    let rsi = factors.rsi6;
    let above_ma60 = factors.ma60.is_none_or(|ma| last.close >= ma * 0.985);
    if position.holding {
        if regime == Regime::Downtrend
            && (rsrs.is_some_and(|v| v <= -0.45) || velocity.is_some_and(|v| v <= -0.25))
        {
            return Signal::order(Action::Sell, "宽卖防守：切入下跌态且动能破位");
        }
        let shadow = if last.high > last.low {
            (last.high - last.open.max(last.close)) / (last.high - last.low)
        } else {
            0.0
        };
        let overheated = rsi.is_some_and(|v| v >= 72.0)
            || boll.is_some_and(|v| v >= 0.84)
            || (position.unrealized >= 0.04 && shadow >= 0.48 && daily_return > 0.0);
        if position.hold_days >= 2 && position.unrealized >= 0.025 && overheated {
            let profit = decimal_round(position.unrealized * 100.0, 1);
            if regime == Regime::TrendUp && !position.trimmed_once {
                return Signal::order(
                    Action::SellHalf,
                    format!("趋势态冲高止盈（浮盈+{profit:.1}%）"),
                );
            }
            if regime != Regime::TrendUp {
                return Signal::order(
                    Action::Sell,
                    format!("震荡态宽卖止盈（浮盈+{profit:.1}%），等待低吸接回"),
                );
            }
        }
        if let Some(rsrs) = rsrs.filter(|&value| position.hold_days >= 2 && value <= -0.6) {
            return Signal::order(Action::Sell, format!("RSRS转弱({rsrs})果断离场"));
        }
        return Signal::default();
    }
    if regime == Regime::Downtrend {
        return Signal::default();
    }
    if position.last_sell_price > 0.0 && (1..=25).contains(&position.bars_since_sell) {
        let vs_sale = last.close / position.last_sell_price - 1.0;
        let stabilized = boll.is_some_and(|v| v <= 0.30)
            || rsi.is_some_and(|v| v <= 38.0)
            || rsrs.is_some_and(|v| v > -0.2);
        if vs_sale <= -0.032 + 1e-12 && above_ma60 && stabilized {
            let percent = decimal_round(vs_sale * 100.0, 1);
            return Signal::order(
                Action::Buy,
                format!("低位折价接回（较卖价{percent:.1}%企稳）"),
            );
        }
        if let Some(rsrs) = rsrs.filter(|&v| {
            v >= 0.8
                && vs_sale >= 0.03 - 1e-12
                && regime == Regime::TrendUp
                && velocity.is_some_and(|v| v >= 0.2)
                && daily_return < 0.06
        }) {
            return Signal::order(Action::Buy, format!("右侧趋势纠错接回（RSRS={rsrs}）"));
        }
    }
    if let (Some(rsrs), Some(velocity)) = (rsrs, velocity) {
        if regime == Regime::TrendUp
            && above_ma60
            && rsrs >= 0.65
            && velocity >= 0.18
            && daily_return < 0.06
        {
            return Signal::order(
                Action::Buy,
                format!("严买趋势共振：RSRS({rsrs}) + 卡尔曼(+{velocity}%)"),
            );
        }
    }
    if let (Some(boll), Some(rsi)) = (boll, rsi) {
        if regime == Regime::Range
            && above_ma60
            && rsrs.is_none_or(|v| v > -0.4)
            && boll <= 0.12
            && rsi <= 28.0
        {
            return Signal::order(
                Action::Buy,
                format!("严买震荡低吸：布林%B={boll}, RSI6={rsi}"),
            );
        }
    }
    Signal::default()
}

/// ATR 只使用最后一次未知成交之后的有效柱，停牌日跳过。
pub fn chandelier_atr(bars: &[DailyBar]) -> f64 {
    let start = bars
        .iter()
        .rposition(|bar| {
            bar.volume_conflict
                || !bar.volume.is_some_and(|v| {
                    v.is_finite() && (v > 0.0 || (v == 0.0 && bar.high == bar.low))
                })
        })
        .map_or(0, |index| index + 1);
    crate::indicators::atr(
        bars[start..]
            .iter()
            .filter(|bar| bar.volume.is_some_and(|v| v > 0.0)),
    )
    .unwrap_or(0.0)
}

fn atr_trend(
    factors: &DayFactors,
    position: PositionContext,
    last: &DailyBar,
    daily_return: f64,
) -> Signal {
    let ma20 = factors.ma20;
    let gate = factors.style_gate.as_ref();
    let volume = factors.style_vp.as_ref().filter(|vp| vp.vol_ready);
    if position.holding {
        if let Some(gate) = gate.filter(|gate| {
            gate.state == GateState::BearWeak && ma20.is_some_and(|ma| last.close < ma)
        }) {
            let reason = if gate.sh_systemic_crash {
                "沪指系统性放量暴跌兜底熔断且个股失守MA20，防守离场"
            } else {
                "风格基准大盘转空且个股失守MA20，防守离场"
            };
            return Signal::order(Action::Sell, reason);
        }
        if volume.is_some_and(|vp| {
            position.hold_days >= 2
                && position.unrealized >= 0.04
                && vp.vol_ratio20 >= 1.8
                && vp.clv <= 0.35
                && !position.trimmed_once
        }) {
            return Signal::order(Action::SellHalf, "高位放量滞涨减半锁盈");
        }
        return Signal::default();
    }
    let (Some(gate), Some(vp), Some(ma20)) = (gate, volume, ma20) else {
        return Signal::default();
    };
    if !gate.available
        || gate.state == GateState::BearWeak
        || daily_return >= 0.06
        || chandelier_atr(&factors.sub_bars) <= 0.0
    {
        return Signal::default();
    }
    if !(gate.rs20.is_some_and(|v| v > -0.02) || gate.rs5.is_some_and(|v| v > 0.01)) {
        return Signal::default();
    }
    if last.close <= ma20
        || !vp.vwap20.is_some_and(|vwap| last.close >= vwap)
        || factors.ma20_prev.is_some_and(|ma| ma20 < ma * 0.998)
    {
        return Signal::default();
    }
    let volatility = factors
        .realized_vol20
        .map_or(0.6, |vol| (0.18 / vol).clamp(0.25, 1.0));
    let scale = decimal_round(volatility.min(gate.position_scale), 4);
    let vol_pct = factors.realized_vol20.filter(|&v| v > 0.0).map_or_else(
        || "--".to_owned(),
        |v| format!("{:.1}%", decimal_round(v * 100.0, 1)),
    );
    let momentum = factors
        .rsrs
        .as_ref()
        .is_some_and(|rsrs| rsrs.right_skew_score >= 0.45)
        || factors
            .kf
            .as_ref()
            .is_some_and(|kf| kf.velocity_pct >= 0.18);
    let size_percent = (scale * 100.0).round();
    if gate.state == GateState::BullExpand
        && vp.vol_ratio20 >= 1.25
        && vp.clv >= 0.60
        && (vp.obv_rising || vp.obv_breakout)
        && momentum
    {
        return Signal::buy(
            format!(
                "风格大盘多头 + 放量突破(量比{}，CLV={}，20日波动{vol_pct}，定仓{size_percent}%)",
                vp.vol_ratio20, vp.clv
            ),
            scale,
        );
    }
    if matches!(gate.state, GateState::BullExpand | GateState::RangeShrink)
        && last.close >= ma20 * 0.995
        && last.close <= ma20 * 1.035
        && vp.vol_ratio20 <= 0.85
        && vp.clv >= 0.55
        && gate.rs_rising
    {
        return Signal::buy(
            format!(
                "风格大盘非空 + 缩量回踩企稳(量比{}，CLV={}，20日波动{vol_pct}，定仓{size_percent}%)",
                vp.vol_ratio20, vp.clv
            ),
            scale,
        );
    }
    Signal::default()
}
