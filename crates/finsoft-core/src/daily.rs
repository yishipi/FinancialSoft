use crate::backtest::{BacktestInput, BacktestTrace, PreparedMarket, run_prepared};
use crate::costs::TradingCosts;
use crate::decimal_round as round;
use crate::exchange::{DailyBar, Symbol};
use crate::indicators::{atr, bollinger, kalman, mean, regime, rsi6, rsrs, sma};
use crate::metrics::{Equity, in_sample_count, performance};
use crate::replay::{ReplayEvidence, adjusted_window, prepare};
use crate::strategy::{DayFactors, DayGate, GateState, Hmm, Strategy, VolumePrice};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const WARMUP: usize = 60;
const MIN_HISTORY: usize = 75;

fn volume_average(bars: &[DailyBar], required: usize, minimum: usize, strict: bool) -> Option<f64> {
    if strict && bars.len() != required {
        return None;
    }
    let mut sum = 0.0;
    let mut count = 0;
    for bar in bars {
        match bar.volume.filter(|v| v.is_finite()) {
            Some(v) if v > 0.0 || (strict && v == 0.0) => {
                sum += v;
                count += 1;
            }
            _ if strict => return None,
            _ => {}
        }
    }
    (count >= if strict { required } else { minimum }).then(|| sum / count as f64)
}

fn positive_volume(bar: &DailyBar) -> Option<f64> {
    bar.volume.filter(|v| v.is_finite() && *v > 0.0)
}

/// Compute only the volume-price fields used by the current strategies and benchmark gates.
fn volume_price(bars: &[DailyBar], strict: bool) -> (VolumePrice, Option<f64>) {
    let count = bars.len();
    let prior = &bars[count.saturating_sub(21)..count.saturating_sub(1)];
    let baseline = volume_average(prior, 20, 10, strict).filter(|&v| v > 0.0);
    let ratio5 = baseline
        .zip(volume_average(&bars[count.saturating_sub(5)..], 5, 3, strict).filter(|&v| v > 0.0))
        .map(|(base, v)| round(v / base, 3));
    let last = bars.last();
    let ratio20 = baseline
        .zip(last.and_then(positive_volume))
        .map(|(base, v)| round(v / base, 3));
    let clv = last.map_or(0.5, |bar| {
        let range = bar.high - bar.low;
        if range > 1e-8 {
            round(((bar.close - bar.low) / range).clamp(0.0, 1.0), 3)
        } else {
            0.5
        }
    });
    let mut obv = vec![0.0];
    let mut observations = 0;
    for pair in bars.windows(2) {
        let current = &pair[1];
        let delta = positive_volume(current).map_or(0.0, |v| {
            observations += 1;
            if current.close > pair[0].close {
                v
            } else if current.close < pair[0].close {
                -v
            } else {
                0.0
            }
        });
        obv.push(obv.last().copied().unwrap_or_default() + delta);
    }
    let ready = observations >= 10
        && if strict {
            ratio20.is_some()
        } else {
            last.and_then(positive_volume).is_some()
        };
    let now = obv.last().copied().unwrap_or_default();
    let rising = ready && now > mean(&obv[obv.len().saturating_sub(10)..]);
    let breakout = ready
        && obv[count.saturating_sub(21)..count - 1]
            .iter()
            .all(|&v| now >= v);
    let divergence = ready
        && count >= 15
        && (count - 15..count - 3)
            .min_by(|&a, &b| bars[a].close.total_cmp(&bars[b].close).then(a.cmp(&b)))
            .is_some_and(|i| {
                last.is_some_and(|bar| bar.close <= bars[i].close * 1.015) && now > obv[i]
            });
    let (value, vol) =
        bars[count.saturating_sub(20)..]
            .iter()
            .fold((0.0, 0.0), |(sum, vol), bar| {
                positive_volume(bar).map_or((sum, vol), |v| {
                    (sum + (bar.high + bar.low + bar.close) / 3.0 * v, vol + v)
                })
            });
    (
        VolumePrice {
            vol_ready: ratio20.is_some(),
            vol_ratio20: ratio20.unwrap_or(0.0),
            clv,
            vwap20: (vol > 0.0).then(|| value / vol),
            obv_rising: rising,
            obv_breakout: breakout,
            obv_bull_div: divergence,
        },
        ratio5,
    )
}

struct MarketGate {
    gate: DayGate,
    market_return: f64,
    rsrs: Option<f64>,
    distribution: bool,
}

fn market_gate(market: &[DailyBar], target: &[DailyBar], strict: bool) -> MarketGate {
    let mut result = MarketGate {
        gate: DayGate {
            available: false,
            state: GateState::Unavailable,
            rs20: None,
            rs5: None,
            rs_rising: false,
            position_scale: 0.0,
            sh_systemic_crash: false,
        },
        market_return: 0.0,
        rsrs: None,
        distribution: false,
    };
    let Some(day) = target.last() else {
        return result;
    };
    let end = market.partition_point(|b| b.date <= day.date);
    if end < 25 || market[end - 1].date != day.date {
        return result;
    }
    let market = &market[end.saturating_sub(120)..end];
    let closes: Vec<_> = market.iter().map(|bar| bar.close).collect();
    let (vp, ratio5) = volume_price(market, strict);
    let Some(ratio5) = ratio5.filter(|_| vp.vol_ready) else {
        return result;
    };
    let lookback = if strict { 25 } else { 35 };
    let aligned: Vec<_> = target[target.len().saturating_sub(lookback)..]
        .iter()
        .filter_map(|bar| {
            let index = market.binary_search_by_key(&bar.date, |v| v.date).ok()?;
            let benchmark = market[index].close;
            (bar.close > 0.0 && benchmark > 0.0).then_some((bar.close, benchmark))
        })
        .collect();
    if strict && aligned.len() < 25 {
        return result;
    }
    let relative = |days: usize| {
        let &(price, bench) = aligned.last()?;
        let (past, past_bench) = aligned[aligned.len().checked_sub(days + 1)?];
        Some(round((price / past - 1.0) - (bench / past_bench - 1.0), 4))
    };
    let last = closes[closes.len() - 1];
    let previous = closes[closes.len() - 2];
    let day_return = if previous > 0.0 {
        last / previous - 1.0
    } else {
        0.0
    };
    let fast = sma(&closes, 20);
    let fast_before = sma(&closes[..closes.len() - 5], 20);
    let slow = sma(&closes, 60);
    let rsrs = (market.len() >= 30)
        .then(|| rsrs(market))
        .flatten()
        .map(|value| value.right_skew_score);
    let distribution = day_return <= -0.015 && vp.vol_ratio20 >= 1.25 && vp.clv <= 0.35;
    let trend_down = fast.is_some_and(|ma| {
        last < ma
            && (fast_before.is_some_and(|prior| ma < prior) && rsrs.is_none_or(|v| v < 0.15)
                || slow.is_some_and(|ma| last < ma * 0.99))
    });
    let (state, scale) = if distribution || trend_down || rsrs.is_some_and(|v| v <= -0.55) {
        (GateState::BearWeak, 0.0)
    } else if fast
        .is_some_and(|ma| last >= ma && fast_before.is_none_or(|prior| ma >= prior * 0.998))
        && ratio5 >= 1.0
        && rsrs.is_none_or(|v| v >= -0.15)
    {
        (GateState::BullExpand, 1.0)
    } else {
        (GateState::RangeShrink, 0.6)
    };
    let (rs20, rs5) = (relative(20), relative(5));
    result.gate = DayGate {
        available: true,
        state,
        position_scale: scale,
        rs20,
        rs5,
        rs_rising: rs5.is_some_and(|v| v > 0.0) && rs20.is_none_or(|v| v > -0.02),
        sh_systemic_crash: false,
    };
    result.market_return = round(day_return, 4);
    result.rsrs = rsrs;
    result.distribution = distribution;
    result
}

pub(crate) fn market_regime(market: &[DailyBar], target: &[DailyBar], strict: bool) -> DayGate {
    market_gate(market, target, strict).gate
}

fn style_gate(style: &[DailyBar], shanghai: &[DailyBar], bars: &[DailyBar]) -> DayGate {
    let style = market_gate(style, bars, true);
    let sh = market_gate(shanghai, bars, true);
    let mut gate = style.gate;
    if !gate.available || !sh.gate.available {
        gate.available = false;
        gate.state = GateState::Unavailable;
        gate.position_scale = 0.0;
        return gate;
    }
    let date = bars[bars.len() - 1].date;
    let end = shanghai.partition_point(|bar| bar.date <= date);
    let (vp, _) = volume_price(&shanghai[end.saturating_sub(31)..end], true);
    let prior = shanghai[end - 2].close;
    let crash = vp.vol_ready
        && prior > 0.0
        && shanghai[end - 1].close / prior - 1.0 <= -0.02
        && vp.vol_ratio20 >= 1.3
        && vp.clv <= 0.35;
    if crash {
        gate.state = GateState::BearWeak;
        gate.position_scale = 0.0;
        gate.sh_systemic_crash = true;
    } else if (sh.distribution || sh.rsrs.is_some_and(|v| v <= -0.75))
        && gate.state != GateState::BearWeak
    {
        if gate.state == GateState::BullExpand {
            gate.state = GateState::RangeShrink;
            gate.position_scale = 0.6;
        } else if style.market_return < -0.01 {
            gate.state = GateState::BearWeak;
            gate.position_scale = 0.0;
        }
    }
    gate
}

fn realized_vol(bars: &[DailyBar]) -> Option<f64> {
    let closes = &bars[bars.len().checked_sub(21)?..];
    if closes.iter().any(|bar| bar.close <= 0.0) {
        return None;
    }
    let changes: Vec<_> = closes
        .windows(2)
        .map(|pair| (pair[1].close / pair[0].close).ln())
        .collect();
    let avg = mean(&changes);
    let variance = changes.iter().map(|v| (v - avg).powi(2)).sum::<f64>() / 19.0;
    Some(round((variance * 242.0).sqrt(), 6))
}

/// Compute signal-day factors from at most 120 observed bars and dated benchmark evidence.
pub fn prepare_factors(
    mut bars: Vec<DailyBar>,
    market: &[DailyBar],
    style: Option<&[DailyBar]>,
) -> DayFactors {
    if bars.len() > 120 {
        bars = bars.split_off(bars.len() - 120);
    }
    let closes: Vec<_> = bars.iter().map(|bar| bar.close).collect();
    DayFactors {
        ma20: sma(&closes, 20),
        ma20_prev: sma(&closes[..closes.len().saturating_sub(5)], 20),
        ma60: sma(&closes, 60),
        hmm: Some(Hmm {
            state: regime(&closes),
        }),
        kf: kalman(&closes),
        boll: bollinger(&closes),
        rsi6: rsi6(&closes),
        atr: atr(&bars),
        rsrs: rsrs(&bars),
        vp: Some(volume_price(&bars, false).0),
        style_vp: style.map(|_| volume_price(&bars, true).0),
        style_gate: style.map(|style| style_gate(style, market, &bars)),
        market_gate: Some(market_gate(market, &bars, false).gate),
        realized_vol20: realized_vol(&bars),
        sub_bars: bars,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyInput {
    pub symbol: Symbol,
    pub bars: Vec<DailyBar>,
    pub raw_bars: Option<Vec<DailyBar>>,
    #[serde(default)]
    pub history_evidence: ReplayEvidence,
    pub initial_capital: f64,
    #[serde(flatten)]
    pub costs: TradingCosts,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Period {
    pub start_date: NaiveDate,
    pub end_date: NaiveDate,
    pub trading_days: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub selected_bars: usize,
    pub available_bars: usize,
    pub usable_signal_days: usize,
    pub usable_signal_bars: usize,
    pub in_sample_signal_bars: usize,
    pub can_compare: bool,
    pub can_rank: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyComparison {
    pub period: Period,
    pub best_strategy_id: Option<Strategy>,
    pub coverage: Coverage,
    pub strategies: Vec<BacktestTrace>,
}

pub(crate) fn chronological(bars: &[DailyBar]) -> bool {
    bars.windows(2).all(|pair| pair[0].date < pair[1].date)
}

/// Prepare and compare the three retained strategies from raw OHLCV with no future data.
pub fn compare(input: DailyInput) -> Result<DailyComparison, &'static str> {
    let raw = input.raw_bars.as_ref().unwrap_or(&input.bars);
    let evidence = &input.history_evidence;
    if !chronological(raw)
        || !chronological(&input.bars)
        || !chronological(&evidence.market_daily_bars)
        || evidence
            .style_market_daily_bars
            .as_ref()
            .is_some_and(|bars| !chronological(bars))
    {
        return Err("invalid daily history order");
    }
    let replay = prepare(
        raw,
        &input.bars,
        evidence.market_daily_bars.iter().map(|bar| bar.date),
        &evidence.holidays,
        &evidence.verified_suspended_dates,
        &evidence.unverified_boundary_dates,
        input.symbol.kind,
    );
    let mut ends: Vec<_> = replay
        .starts
        .iter()
        .enumerate()
        .skip(1)
        .filter_map(|(i, &start)| (start == i).then_some(i))
        .collect();
    ends.push(raw.len());
    let mut segments = ends.iter().filter_map(|&end| {
        replay
            .starts
            .get(end.checked_sub(1)?)
            .map(|&start| &raw[start..end])
    });
    let series = segments
        .rfind(|seg| seg.len() >= MIN_HISTORY)
        .ok_or("insufficient verified daily history")?;
    let count = series.len() - WARMUP;
    let factors = series
        .iter()
        .enumerate()
        .map(|(i, _)| {
            (i >= WARMUP).then(|| {
                prepare_factors(
                    adjusted_window(&series[i.saturating_sub(119)..=i], &replay.actions),
                    &evidence.market_daily_bars,
                    evidence.style_market_daily_bars.as_deref(),
                )
            })
        })
        .collect();
    let benchmark = hold_benchmark(&series[WARMUP..], &replay.actions);
    let mut prepared = BacktestInput {
        symbol: input.symbol,
        costs: input.costs,
        initial_capital: input.initial_capital,
        strategy_id: Strategy::AtrVolTrend,
        stop_loss_pct: 0.065,
        trailing_activate_pct: 0.08,
        trailing_drawdown_pct: 0.075,
        prepared_market: PreparedMarket {
            series: series.to_vec(),
            factors,
            benchmark,
            warmup: WARMUP,
            corporate_actions: replay.actions,
        },
    };
    let mut results = Vec::new();
    let sample_count = in_sample_count(count);
    for strategy in [
        Strategy::AtrVolTrend,
        Strategy::VpMeanReversion,
        Strategy::AsymmetricReentry,
    ] {
        prepared.strategy_id = strategy;
        let trace = run_prepared(&prepared)?;
        let sample_missing = prepared.prepared_market.factors[WARMUP..WARMUP + sample_count - 1]
            .iter()
            .any(|factors| match (strategy, factors) {
                (Strategy::AsymmetricReentry, _) => false,
                (Strategy::AtrVolTrend, Some(f)) => {
                    !f.style_gate.as_ref().is_some_and(|g| g.available)
                        || !f.style_vp.as_ref().is_some_and(|v| v.vol_ready)
                }
                (Strategy::VpMeanReversion, Some(f)) => {
                    !f.market_gate.as_ref().is_some_and(|g| g.available)
                        || !f.vp.as_ref().is_some_and(|v| v.vol_ready)
                }
                _ => true,
            });
        let equity: Vec<_> = trace
            .days
            .iter()
            .map(|day| Equity {
                date: day.date,
                equity: day.equity,
                benchmark: Some(day.benchmark),
            })
            .collect();
        let metrics = performance(&equity, &[], prepared.initial_capital);
        let score = ((metrics.is_sharpe * 25.0 + metrics.is_excess_return_pct.unwrap_or(0.0) * 0.6
            - metrics.is_max_drawdown_pct * 0.4)
            * 1000.0
            + 0.5)
            .floor() as i64;
        results.push(((!sample_missing).then_some(score), trace));
    }
    results.sort_by(|(a, _), (b, _)| b.cmp(a));
    let best_strategy_id = match (results[0].0, results[1].0) {
        (Some(best), Some(next)) if best > next => Some(results[0].1.strategy_id),
        _ => None,
    };
    Ok(DailyComparison {
        period: Period {
            start_date: series[WARMUP].date,
            end_date: series[series.len() - 1].date,
            trading_days: count,
        },
        best_strategy_id,
        coverage: Coverage {
            selected_bars: series.len(),
            available_bars: raw.len(),
            usable_signal_days: count,
            usable_signal_bars: count,
            in_sample_signal_bars: sample_count,
            can_compare: true,
            can_rank: best_strategy_id.is_some(),
        },
        strategies: results.into_iter().map(|(_, trace)| trace).collect(),
    })
}

fn hold_benchmark(
    bars: &[DailyBar],
    events: &BTreeMap<NaiveDate, crate::ex_right::CorporateAction>,
) -> Vec<f64> {
    let mut quantity = 1.0;
    let mut cash = 0.0;
    bars.iter()
        .enumerate()
        .map(|(i, bar)| {
            if let Some(event) = events.get(&bar.date).filter(|_| i > 0) {
                cash += quantity * event.dividend;
                quantity *= event.split_ratio;
            }
            (bar.close * quantity + cash) / bars[0].close
        })
        .collect()
}
