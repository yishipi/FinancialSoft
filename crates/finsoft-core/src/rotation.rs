use crate::calendar::TradingCalendar;
use crate::costs::TradingCosts;
use crate::daily::{chronological, market_regime};
use crate::decimal_round as round;
use crate::ex_right::CorporateAction;
use crate::exchange::{DailyBar, Kind, Symbol, can_sell_on_purchase_day, opening_fill};
use crate::indicators::{mean, sma};
use crate::metrics::{ClosedTrade, Equity, Metrics, performance, return_pct};
use crate::replay::{Replay, adjusted_window, prepare};
use crate::risk::distribute_whole_shares;
use crate::strategy::{Action, GateState};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const WARMUP: usize = 60;
const REBALANCE_DAYS: usize = 5;
const STOP_LOSS: f64 = 0.07;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Etf {
    pub code: String,
    pub label: String,
    pub listed_date: Option<NaiveDate>,
}

#[derive(Deserialize)]
pub struct Segment {
    pub raw: Vec<DailyBar>,
    pub adjusted: Option<Vec<DailyBar>>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EtfHistory {
    pub ok: Option<bool>,
    pub listed_date: Option<NaiveDate>,
    pub verified_segments: Vec<Segment>,
    pub raw_bars: Vec<DailyBar>,
    pub adjusted_bars: Option<Vec<DailyBar>>,
    pub verified_suspended_dates: BTreeSet<NaiveDate>,
    pub unverified_boundary_dates: BTreeSet<NaiveDate>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationInput {
    pub pool: Vec<Etf>,
    #[serde(default)]
    pub etf_history_map: BTreeMap<String, EtfHistory>,
    pub market_daily_bars: Vec<DailyBar>,
    #[serde(default)]
    pub holidays: Vec<NaiveDate>,
    pub initial_capital: f64,
    pub days: usize,
    pub rebalance_period: Option<usize>,
    pub start_date_override: Option<NaiveDate>,
    #[serde(flatten)]
    pub costs: TradingCosts,
}

struct EtfState {
    meta: Etf,
    symbol: Symbol,
    listed: Option<NaiveDate>,
    bars: Vec<DailyBar>,
    suspended: BTreeSet<NaiveDate>,
    boundaries: BTreeSet<NaiveDate>,
    replay: Replay,
}

impl EtfState {
    /// Assemble confirmed segments before looking up individual signal dates.
    fn from_history(
        meta: Etf,
        entry: Option<EtfHistory>,
        dates: &[NaiveDate],
        holidays: &[NaiveDate],
    ) -> Self {
        let history = entry.unwrap_or_default();
        let mut suspended = history.verified_suspended_dates;
        let boundaries = history.unverified_boundary_dates;
        suspended.retain(|date| !boundaries.contains(date));
        let listed = history.listed_date.or(meta.listed_date);
        let mut pairs = BTreeMap::new();
        if history.ok != Some(false) {
            let segments = if history.verified_segments.is_empty() {
                vec![Segment {
                    raw: history.raw_bars,
                    adjusted: history.adjusted_bars,
                }]
            } else {
                history.verified_segments
            };
            for segment in segments {
                for (i, bar) in segment.raw.into_iter().enumerate() {
                    if boundaries.contains(&bar.date) {
                        continue;
                    }
                    if bar.volume == Some(0.0) {
                        suspended.insert(bar.date);
                        continue;
                    }
                    let adjusted = segment
                        .adjusted
                        .as_ref()
                        .and_then(|bars| bars.get(i))
                        .cloned()
                        .unwrap_or_else(|| bar.clone());
                    pairs.insert(bar.date, (bar, adjusted));
                }
            }
        }
        let (bars, adjusted): (Vec<_>, Vec<_>) = pairs.into_values().unzip();
        let replay = prepare(
            &bars,
            &adjusted,
            dates.iter().copied(),
            holidays,
            &suspended,
            &boundaries,
            Kind::Etf,
        );
        let market = if meta.code.starts_with("15") {
            "SZ"
        } else {
            "SH"
        };
        let symbol = Symbol {
            code: meta.code.clone(),
            market: market.into(),
            kind: Kind::Etf,
        };
        Self {
            meta,
            symbol,
            listed,
            bars,
            suspended,
            boundaries,
            replay,
        }
    }

    fn index(&self, date: NaiveDate) -> Option<usize> {
        self.bars.binary_search_by_key(&date, |bar| bar.date).ok()
    }

    fn bar(&self, date: NaiveDate) -> Option<&DailyBar> {
        self.index(date).map(|index| &self.bars[index])
    }

    fn broken(&self, date: NaiveDate) -> bool {
        self.boundaries.contains(&date) || self.replay.unexplained.contains(&date)
    }

    fn ready(&self, index: usize) -> bool {
        self.bars[index]
            .volume
            .is_some_and(|volume| volume.is_finite() && volume > 0.0)
            && index + 1 - self.replay.starts[index] >= WARMUP
    }

    fn event(&self, date: NaiveDate) -> Option<&CorporateAction> {
        self.replay.actions.get(&date)
    }

    fn fill(
        &self,
        date: NaiveDate,
        buy: bool,
        costs: TradingCosts,
        fallback: Option<f64>,
    ) -> Option<(f64, f64)> {
        let index = self.index(date)?;
        let bar = &self.bars[index];
        let reference = bar
            .reference_prev_close
            .or(self.event(date).map(|event| event.ex_right_prev_close))
            .or_else(|| index.checked_sub(1).map(|i| self.bars[i].close))
            .or(fallback)
            .unwrap_or(bar.open);
        opening_fill(bar, reference, buy, costs.slippage_rate, &self.symbol)
            .map(|fill| (fill, bar.close))
    }

    /// A listing still warming up may be excluded only with uninterrupted evidence through the signal day.
    fn listing_warmup(&self, date: NaiveDate, calendar: &[NaiveDate]) -> bool {
        let Some(listed) = self
            .listed
            .filter(|&listed| listed >= calendar[0] && listed <= date)
        else {
            return false;
        };
        let mut traded = 0;
        for &day in calendar
            .iter()
            .skip_while(|&&day| day < listed)
            .take_while(|&&day| day <= date)
        {
            if self.broken(day) {
                return false;
            }
            if self
                .bar(day)
                .and_then(|bar| bar.volume)
                .is_some_and(|v| v > 0.0)
            {
                traded += 1;
                if traded >= WARMUP {
                    return false;
                }
            } else if !self.suspended.contains(&day) {
                return false;
            }
        }
        traded > 0
    }
}

fn momentum(closes: &[f64]) -> Option<f64> {
    if closes.len() < 20
        || closes[closes.len() - 20..]
            .iter()
            .any(|&price| !(price > 0.0))
    {
        return None;
    }
    let tail: Vec<_> = closes[closes.len() - 20..]
        .iter()
        .map(|value| value.ln())
        .collect();
    let avg = mean(&tail);
    let (mut cov, mut xx, mut yy) = (0.0, 0.0, 0.0);
    for (i, value) in tail.iter().enumerate() {
        let (x, y) = (i as f64 - 9.5, value - avg);
        cov += x * y;
        xx += x * x;
        yy += y * y;
    }
    let r2 = if yy > 1e-12 {
        (cov * cov / (xx * yy)).clamp(0.0, 1.0)
    } else {
        0.0
    };
    Some(round(((242.0 * (cov / xx)).exp() - 1.0) * r2, 6))
}

enum Selection {
    Unavailable(Vec<String>),
    Cash,
    Top(usize, f64),
}

/// Establish coverage before ranking valid instruments on strictly as-of-date windows.
fn select(states: &[EtfState], date: NaiveDate, calendar: &[NaiveDate]) -> Selection {
    let mut unavailable = Vec::new();
    let mut best: Option<(usize, f64)> = None;
    let mut evaluated = 0;
    for (i, state) in states.iter().enumerate() {
        if state.boundaries.contains(&date) {
            unavailable.push(state.meta.code.clone());
            continue;
        }
        let index = state.index(date);
        if (index.is_none() && state.suspended.contains(&date))
            || state.listed.is_some_and(|day| date < day)
        {
            continue;
        }
        let Some(index) = index.filter(|&index| {
            !state.broken(date)
                && state.bars[index]
                    .volume
                    .is_some_and(|v| v.is_finite() && v > 0.0)
        }) else {
            unavailable.push(state.meta.code.clone());
            continue;
        };
        if !state.ready(index) {
            if !state.listing_warmup(date, calendar) {
                unavailable.push(state.meta.code.clone());
            }
            continue;
        }
        evaluated += 1;
        let start = state.replay.starts[index].max(index.saturating_sub(119));
        let window = adjusted_window(&state.bars[start..=index], &state.replay.actions);
        let closes: Vec<_> = window.iter().map(|bar| bar.close).collect();
        let max_drop = closes[closes.len() - 6..]
            .windows(2)
            .map(|pair| {
                if pair[0] > 0.0 {
                    pair[1] / pair[0] - 1.0
                } else {
                    0.0
                }
            })
            .fold(0.0_f64, f64::min);
        if let Some(score) = momentum(&closes).filter(|&score| {
            score > 0.0
                && max_drop > -0.05
                && sma(&closes, 20).is_some_and(|ma| closes[closes.len() - 1] > ma)
        }) {
            if best.is_none_or(|(prior, value)| {
                score > value || (score == value && state.meta.code < states[prior].meta.code)
            }) {
                best = Some((i, score));
            }
        }
    }
    if !unavailable.is_empty() || evaluated == 0 {
        Selection::Unavailable(unavailable)
    } else if let Some((i, score)) = best {
        Selection::Top(i, score)
    } else {
        Selection::Cash
    }
}

struct Holding {
    index: usize,
    shares: f64,
    entry_date: NaiveDate,
    price_basis: f64,
    cost: f64,
    close: f64,
}

impl Holding {
    /// Apply cash dividends and integer share entitlements before open orders are priced.
    fn apply(&mut self, event: &CorporateAction, cash: &mut f64) {
        if event.dividend > 0.0 {
            let payout = self.shares * event.dividend;
            *cash += payout;
            self.cost = (self.cost - payout).max(1e-6);
            self.price_basis = (self.price_basis - event.dividend).max(0.001);
        }
        if event.split_ratio > 1.0 {
            let (shares, leftover) =
                distribute_whole_shares(self.shares as u64, event.extra_share_units);
            let shares = shares as f64;
            if leftover > 0.0 {
                *cash += leftover * event.ex_right_prev_close;
                self.cost = (self.cost * (shares / (shares + leftover))).max(1e-6);
            }
            self.shares = shares;
            self.price_basis = (self.price_basis / event.split_ratio).max(0.001);
        }
    }
}

struct BuyOrder {
    index: usize,
    reason: String,
}
struct SellOrder {
    risk: bool,
    reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationDay {
    date: NaiveDate,
    equity: f64,
    benchmark: Option<f64>,
    equal_weight: Option<f64>,
    holding_code: Option<String>,
    valuation_estimated: bool,
    equal_weight_estimated: bool,
    cash: f64,
    shares: f64,
    chandelier_stop: Option<f64>,
    stage: Option<String>,
}

#[derive(Serialize)]
pub struct RotationExecution {
    date: NaiveDate,
    code: String,
    side: Action,
    price: f64,
    shares: f64,
    fee: f64,
    reason: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rebalance {
    date: NaiveDate,
    action: &'static str,
    from: Option<String>,
    to: Option<String>,
    reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    score: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_unavailable_codes: Option<Vec<String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationPeriod {
    start_date: NaiveDate,
    end_date: NaiveDate,
    trading_days: usize,
    in_sample_end: NaiveDate,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationMetrics {
    #[serde(flatten)]
    base: Metrics,
    total_fees: f64,
    cash_days_pct: f64,
    switch_count: usize,
    pending_sell_carry_days: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Benchmarks {
    hs300_available: bool,
    hs300_broken_from: Option<NaiveDate>,
    hs300_return_pct: Option<f64>,
    hs300_excess_return_pct: Option<f64>,
    equal_weight_available: bool,
    equal_weight_broken_from: Option<NaiveDate>,
    equal_weight_broken_code: Option<String>,
    equal_weight_included_codes: Vec<String>,
    equal_weight_included_count: usize,
    equal_weight_return_pct: Option<f64>,
    equal_weight_excess_return_pct: Option<f64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationTrace {
    pub period: RotationPeriod,
    pub metrics: RotationMetrics,
    pub benchmarks: Benchmarks,
    pub rebalances: Vec<Rebalance>,
    pub days: Vec<RotationDay>,
    pub executions: Vec<RotationExecution>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationCoverage {
    pub usable_etf_count: usize,
    pub pool_size: usize,
    pub excluded_etfs: Vec<String>,
    pub stale_valuation_days: usize,
    pub equal_weight_stale_days: usize,
    pub selection_paused_days: usize,
    pub market_gate_unavailable_days: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RotationResult {
    pub trace: RotationTrace,
    pub coverage: RotationCoverage,
    pub holding_basis_break: Option<(NaiveDate, String)>,
}

struct Rotation {
    cash: f64,
    holding: Option<Holding>,
    sell: Option<SellOrder>,
    buy: Option<BuyOrder>,
    fees: f64,
    buys: usize,
    cash_days: usize,
    carry_days: usize,
    stale_days: usize,
    paused_days: usize,
    gate_unavailable: usize,
    trades: Vec<ClosedTrade>,
    fills: Vec<RotationExecution>,
    logs: Vec<Rebalance>,
}

impl Rotation {
    fn new(cash: f64) -> Self {
        Self {
            cash,
            holding: None,
            sell: None,
            buy: None,
            fees: 0.0,
            buys: 0,
            cash_days: 0,
            carry_days: 0,
            stale_days: 0,
            paused_days: 0,
            gate_unavailable: 0,
            trades: Vec::new(),
            fills: Vec::new(),
            logs: Vec::new(),
        }
    }

    fn holding_code(&self, states: &[EtfState]) -> Option<String> {
        self.holding
            .as_ref()
            .map(|holding| states[holding.index].meta.code.clone())
    }

    /// Match the existing exit first. Carry an unfilled sale without borrowing to fund its replacement.
    fn open(&mut self, date: NaiveDate, states: &[EtfState], costs: TradingCosts) {
        if let Some((holding, order)) = self.holding.as_ref().zip(self.sell.as_ref()) {
            let state = &states[holding.index];
            let can_sell =
                date > holding.entry_date || can_sell_on_purchase_day(&state.symbol, date);
            if let Some((fill, _)) = can_sell
                .then(|| state.fill(date, false, costs, Some(holding.close)))
                .flatten()
            {
                let gross = holding.shares * fill;
                let fee = costs.sale_fee(self.cash, gross, Kind::Etf);
                let pnl = gross - fee - holding.cost;
                self.cash = self.cash + gross - fee;
                self.fees += fee;
                self.trades.push(ClosedTrade {
                    net_pnl: round(pnl, 2),
                    return_pct: round(
                        if holding.cost > 0.0 {
                            pnl / holding.cost * 100.0
                        } else {
                            0.0
                        },
                        2,
                    ),
                });
                self.fills.push(RotationExecution {
                    date,
                    code: state.meta.code.clone(),
                    side: Action::Sell,
                    price: fill,
                    shares: holding.shares,
                    fee,
                    reason: order.reason.clone(),
                });
                self.holding = None;
                self.sell = None;
            } else {
                self.carry_days += 1;
            }
        }
        if self.holding.is_some() {
            return;
        }
        if let Some(order) = self.buy.take() {
            let state = &states[order.index];
            if state.broken(date) {
                return;
            }
            let Some((fill, close)) = state.fill(date, true, costs, None) else {
                return;
            };
            let shares = costs.affordable_shares(self.cash, fill, &state.symbol);
            if shares <= 0.0 {
                return;
            }
            let gross = shares * fill;
            let fee = costs.fee(gross, 0.0);
            self.cash = (self.cash - gross - fee).max(0.0);
            self.fees += fee;
            self.buys += 1;
            self.fills.push(RotationExecution {
                date,
                code: state.meta.code.clone(),
                side: Action::Buy,
                price: fill,
                shares,
                fee,
                reason: order.reason,
            });
            self.holding = Some(Holding {
                index: order.index,
                shares,
                entry_date: date,
                price_basis: fill,
                cost: gross + fee,
                close,
            });
        }
    }

    fn value(&mut self, date: NaiveDate, states: &[EtfState]) -> (f64, bool) {
        let Some(holding) = &mut self.holding else {
            self.cash_days += 1;
            return (0.0, false);
        };
        if let Some(bar) = states[holding.index]
            .bar(date)
            .filter(|bar| bar.close > 0.0)
        {
            holding.close = bar.close;
            (holding.shares * bar.close, false)
        } else {
            self.stale_days += 1;
            (holding.shares * holding.close, true)
        }
    }

    fn log(
        &mut self,
        date: NaiveDate,
        action: &'static str,
        from: Option<String>,
        reason: impl Into<String>,
    ) {
        self.logs.push(Rebalance {
            date,
            action,
            from,
            to: None,
            reason: reason.into(),
            score: None,
            data_unavailable_codes: None,
        });
    }

    /// Decide at the close. An existing risk exit takes precedence over new target selection.
    fn close(
        &mut self,
        date: NaiveDate,
        states: &[EtfState],
        calendar: &[NaiveDate],
        rebalance: bool,
        gate: GateState,
    ) {
        let available = gate != GateState::Unavailable;
        let bear = gate == GateState::BearWeak;
        if !available {
            self.gate_unavailable += 1;
            self.cancel_switch();
        }
        let from = self.holding_code(states);
        let loss = self.holding.as_ref().and_then(|holding| {
            states[holding.index]
                .bar(date)
                .filter(|bar| bar.close > 0.0)
                .map(|bar| bar.close / holding.price_basis - 1.0)
        });
        let stop = loss.is_some_and(|value| value <= -STOP_LOSS + 1e-12);
        if from.is_some() && (bear || stop) && !self.sell.as_ref().is_some_and(|order| order.risk) {
            let reason = if stop {
                format!(
                    "触发 -7% 成本止损（相对建仓价 {:.2}%）",
                    round(loss.unwrap_or_default() * 100.0, 2)
                )
            } else {
                "上证大盘总闸门转空（bear_weak），清仓转现金".into()
            };
            self.sell = Some(SellOrder {
                risk: true,
                reason: reason.clone(),
            });
            self.log(
                date,
                if stop {
                    "risk_stop"
                } else {
                    "market_bear_exit"
                },
                from,
                reason,
            );
            self.buy = None;
            return;
        }
        if self.sell.as_ref().is_some_and(|order| order.risk) {
            self.buy = None;
            return;
        }
        if bear {
            self.buy = None;
            if rebalance {
                self.log(date, "cash_bear", None, "上证大盘转空，空仓防守");
            }
            return;
        }
        if !rebalance {
            return;
        }
        self.cancel_switch();
        if !available {
            self.paused_days += 1;
            self.logs.push(Rebalance {
                date,
                action: "paused_gate",
                from: from.clone(),
                to: from,
                score: None,
                data_unavailable_codes: None,
                reason: "上证大盘闸门数据不可用，暂停选优并撤销待买单".into(),
            });
            return;
        }
        match select(states, date, calendar) {
            Selection::Unavailable(codes) => {
                self.paused_days += 1;
                self.logs.push(Rebalance {
                    date,
                    action: "paused_coverage",
                    from: from.clone(),
                    to: from,
                    score: None,
                    reason: format!(
                        "候选池覆盖不足（{} 只不可核验），暂停选优且不误清仓已有持仓",
                        codes.len()
                    ),
                    data_unavailable_codes: Some(codes),
                });
            }
            Selection::Cash => {
                if from.is_some() {
                    self.sell = Some(SellOrder {
                        risk: true,
                        reason: "全池已核验标的均未通过趋势过滤，清仓转现金".into(),
                    });
                }
                self.log(date, "cash_weak_pool", from, "全池走势不达标，转现金防守");
            }
            Selection::Top(index, score) => {
                let target = &states[index].meta;
                let label = format!("{}({})", target.label, target.code);
                let (action, reason) = if from.as_ref() == Some(&target.code) {
                    ("hold_top", format!("继续持有 Top 1 {label}"))
                } else {
                    if from.is_some() {
                        self.sell = Some(SellOrder {
                            risk: false,
                            reason: format!("5日调仓换入新 Top 1 {label}"),
                        });
                    }
                    let reason = format!("5日调仓买入 Top 1 {label}");
                    self.buy = Some(BuyOrder {
                        index,
                        reason: reason.clone(),
                    });
                    (if from.is_some() { "switch" } else { "buy" }, reason)
                };
                self.logs.push(Rebalance {
                    date,
                    action,
                    from,
                    to: Some(target.code.clone()),
                    reason,
                    score: Some(score),
                    data_unavailable_codes: None,
                });
            }
        }
    }

    fn cancel_switch(&mut self) {
        self.buy = None;
        if self.sell.as_ref().is_some_and(|order| !order.risk) {
            self.sell = None;
        }
    }
}

struct BenchmarkLeg {
    index: usize,
    quantity: f64,
    cash: f64,
    close: f64,
}

impl BenchmarkLeg {
    fn new(index: usize, capital: f64, close: f64) -> Self {
        Self {
            index,
            quantity: capital / close,
            cash: 0.0,
            close,
        }
    }

    /// Keep benchmark constituents fixed at inception and book their actual corporate actions.
    fn mark(&mut self, states: &[EtfState], date: NaiveDate, initial: bool) -> (f64, bool) {
        let state = &states[self.index];
        if !initial {
            if let Some(event) = state.event(date) {
                self.cash += self.quantity * event.dividend;
                self.quantity *= event.split_ratio;
            }
        }
        let next = state.bar(date).filter(|bar| bar.close > 0.0);
        if let Some(bar) = next {
            self.close = bar.close;
        }
        (self.quantity * self.close + self.cash, next.is_none())
    }
}

struct BenchmarkAccount {
    hs300: Option<BenchmarkLeg>,
    hs300_break: Option<NaiveDate>,
    equal_weight: Vec<BenchmarkLeg>,
    equal_weight_break: Option<NaiveDate>,
    broken_code: Option<String>,
    stale_days: usize,
}

impl BenchmarkAccount {
    fn new(states: &[EtfState], first: NaiveDate, capital: f64) -> Self {
        let hs300 = states
            .iter()
            .position(|state| state.meta.code == "510300")
            .and_then(|i| {
                let state = &states[i];
                state
                    .bar(first)
                    .filter(|bar| bar.close > 0.0 && !state.broken(first))
                    .map(|bar| BenchmarkLeg::new(i, capital, bar.close))
            });
        let eligible: Vec<_> = states
            .iter()
            .enumerate()
            .filter_map(|(i, state)| {
                let index = state.index(first)?;
                let bar = &state.bars[index];
                (bar.close > 0.0 && !state.broken(first) && state.ready(index))
                    .then_some((i, bar.close))
            })
            .collect();
        let equal_weight = eligible
            .iter()
            .map(|&(i, close)| BenchmarkLeg::new(i, capital / eligible.len() as f64, close))
            .collect();
        Self {
            hs300_break: hs300.is_none().then_some(first),
            hs300,
            equal_weight,
            equal_weight_break: eligible.is_empty().then_some(first),
            broken_code: None,
            stale_days: 0,
        }
    }

    /// A benchmark's own basis break ends its curve without stopping the strategy.
    fn mark(
        &mut self,
        states: &[EtfState],
        date: NaiveDate,
        initial: bool,
    ) -> (Option<f64>, Option<f64>, bool) {
        let hs300 = self.hs300.as_mut().and_then(|leg| {
            if self.hs300_break.is_some() {
                return None;
            }
            if states[leg.index].broken(date) {
                self.hs300_break = Some(date);
                return None;
            }
            Some(leg.mark(states, date, initial).0)
        });
        if self.equal_weight_break.is_some() {
            return (hs300, None, false);
        }
        if let Some(leg) = self
            .equal_weight
            .iter()
            .find(|leg| states[leg.index].broken(date))
        {
            self.equal_weight_break = Some(date);
            self.broken_code = Some(states[leg.index].meta.code.clone());
            return (hs300, None, false);
        }
        let (sum, estimated) =
            self.equal_weight
                .iter_mut()
                .fold((0.0, false), |(sum, estimated), leg| {
                    let (value, stale) = leg.mark(states, date, initial);
                    (sum + value, estimated || stale)
                });
        self.stale_days += usize::from(estimated);
        (hs300, Some(sum), estimated)
    }

    fn summary(
        &self,
        states: &[EtfState],
        last: &RotationDay,
        metrics: &Metrics,
        capital: f64,
    ) -> Benchmarks {
        let equal = last
            .equal_weight
            .filter(|&value| self.equal_weight_break.is_none() && value > 0.0)
            .map(|value| round(return_pct(value, capital), 2));
        Benchmarks {
            hs300_available: self.hs300_break.is_none(),
            hs300_broken_from: self.hs300_break,
            hs300_return_pct: metrics.benchmark_return_pct,
            hs300_excess_return_pct: metrics.excess_return_pct,
            equal_weight_available: self.equal_weight_break.is_none(),
            equal_weight_broken_from: self.equal_weight_break,
            equal_weight_broken_code: self.broken_code.clone(),
            equal_weight_included_codes: self
                .equal_weight
                .iter()
                .map(|leg| states[leg.index].meta.code.clone())
                .collect(),
            equal_weight_included_count: self.equal_weight.len(),
            equal_weight_return_pct: equal,
            equal_weight_excess_return_pct: equal.map(|v| round(metrics.total_return_pct - v, 2)),
        }
    }
}

fn shanghai_gate(
    bars: &[DailyBar],
    index: &BTreeMap<NaiveDate, usize>,
    dates: &[NaiveDate],
    i: usize,
) -> GateState {
    let mut window: Vec<_> = dates[i.saturating_sub(119)..=i]
        .iter()
        .rev()
        .map_while(|date| index.get(date).map(|&at| bars[at].clone()))
        .collect();
    window.reverse();
    market_regime(&window, &window, true).state
}

/// Replay an ETF pool on the exchange calendar with an explicit start, coverage and settlement rules.
pub fn run(mut input: RotationInput) -> Result<RotationResult, &'static str> {
    let rebalance_period = input.rebalance_period.unwrap_or(REBALANCE_DAYS);
    if rebalance_period == 0
        || !input.initial_capital.is_finite()
        || input.initial_capital <= 0.0
        || input.market_daily_bars.len() < WARMUP + 5
    {
        return Err("invalid rotation input");
    }
    input.market_daily_bars.sort_by_key(|bar| bar.date);
    let market = &input.market_daily_bars;
    if !chronological(market) {
        return Err("duplicate market trading day");
    }
    let index: BTreeMap<_, _> = market
        .iter()
        .enumerate()
        .map(|(i, bar)| (bar.date, i))
        .collect();
    let dates = TradingCalendar::new(input.holidays.iter().copied())
        .expected_dates(market[0].date, market[market.len() - 1].date);
    let states: Vec<_> = input
        .pool
        .into_iter()
        .map(|meta| {
            let history = input.etf_history_map.remove(&meta.code);
            EtfState::from_history(meta, history, &dates, &input.holidays)
        })
        .collect();
    let start = input
        .start_date_override
        .and_then(|date| dates.binary_search(&date).ok())
        .filter(|&index| index >= WARMUP)
        .or_else(|| {
            (WARMUP.max(dates.len().saturating_sub(input.days))..dates.len()).find(|&i| {
                states.iter().any(|state| {
                    !state.boundaries.contains(&dates[i])
                        && state
                            .index(dates[i])
                            .is_some_and(|index| state.ready(index))
                })
            })
        })
        .filter(|&i| dates.len() - i >= 2)
        .ok_or("insufficient verified ETF history")?;
    let mut rotation = Rotation::new(input.initial_capital);
    let mut benchmarks = BenchmarkAccount::new(&states, dates[start], input.initial_capital);
    let mut days = Vec::with_capacity(dates.len() - start);
    let mut holding_basis_break = None;
    for (offset, &date) in dates[start..].iter().enumerate() {
        let gate = shanghai_gate(market, &index, &dates, start + offset);
        if let Some(holding) = &mut rotation.holding {
            let state = &states[holding.index];
            if state.broken(date) {
                holding_basis_break = Some((date, state.meta.code.clone()));
                break;
            }
            if let Some(event) = state.event(date) {
                holding.apply(event, &mut rotation.cash);
            }
        }
        rotation.open(date, &states, input.costs);
        let (value, valuation_estimated) = rotation.value(date, &states);
        let (benchmark, equal_weight, equal_weight_estimated) =
            benchmarks.mark(&states, date, offset == 0);
        days.push(RotationDay {
            date,
            equity: rotation.cash + value,
            benchmark,
            equal_weight,
            holding_code: rotation.holding_code(&states),
            cash: rotation.cash,
            shares: rotation
                .holding
                .as_ref()
                .map_or(0.0, |holding| holding.shares),
            valuation_estimated,
            equal_weight_estimated,
            chandelier_stop: None,
            stage: None,
        });
        rotation.close(date, &states, &dates, offset % rebalance_period == 0, gate);
    }
    let last = days.last().ok_or("no verified rotation evaluation days")?;
    let curve: Vec<_> = days
        .iter()
        .map(|day| Equity {
            date: day.date,
            equity: day.equity,
            benchmark: day.benchmark,
        })
        .collect();
    let metrics = performance(&curve, &rotation.trades, input.initial_capital);
    let benchmark_summary = benchmarks.summary(&states, last, &metrics, input.initial_capital);
    let period = RotationPeriod {
        start_date: days[0].date,
        end_date: last.date,
        trading_days: days.len(),
        in_sample_end: metrics.in_sample_end,
    };
    let metrics = RotationMetrics {
        base: metrics,
        total_fees: round(rotation.fees, 2),
        cash_days_pct: round(rotation.cash_days as f64 / days.len() as f64 * 100.0, 1),
        switch_count: rotation.buys,
        pending_sell_carry_days: rotation.carry_days,
    };
    let excluded: Vec<_> = states
        .iter()
        .filter(|state| state.bars.is_empty())
        .map(|state| state.meta.code.clone())
        .collect();
    let coverage = RotationCoverage {
        pool_size: states.len(),
        usable_etf_count: states.len() - excluded.len(),
        excluded_etfs: excluded,
        stale_valuation_days: rotation.stale_days,
        equal_weight_stale_days: benchmarks.stale_days,
        selection_paused_days: rotation.paused_days,
        market_gate_unavailable_days: rotation.gate_unavailable,
    };
    Ok(RotationResult {
        trace: RotationTrace {
            period,
            metrics,
            benchmarks: benchmark_summary,
            days,
            rebalances: rotation.logs,
            executions: rotation.fills,
        },
        coverage,
        holding_basis_break,
    })
}
