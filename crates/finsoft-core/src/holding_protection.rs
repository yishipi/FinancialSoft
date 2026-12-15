use crate::{
    calendar::{TradingCalendar, shanghai_time},
    costs::{TradingCosts, stamp_duty},
    decimal_round,
    exchange::{DailyBar, Kind, price_tick},
    indicators::atr,
    risk::{ChandelierInput, StopStage, chandelier_exit},
};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const ATR_LOOKBACK: usize = 60;
const REVIEW_REASON: &str =
    "待补算或修订区间跨越了减仓、成本或费率变更，请确认当前持仓基准后恢复吊灯保护线";

/// 以最后定稿日重建当前视点的复权窗口，未解释断点之前的柱不进入 ATR。
pub fn protection_bars(
    raw: &[DailyBar],
    adjusted: &[DailyBar],
    market_dates: &[NaiveDate],
    calendar: &TradingCalendar,
    suspended: &BTreeSet<NaiveDate>,
    boundaries: &BTreeSet<NaiveDate>,
    kind: Kind,
) -> Vec<DailyBar> {
    let holidays: Vec<_> = calendar.configured_holidays().collect();
    let replay = crate::replay::prepare(
        raw,
        adjusted,
        market_dates.iter().copied(),
        &holidays,
        suspended,
        boundaries,
        kind,
    );
    replay.starts.last().map_or_else(Vec::new, |&first| {
        crate::replay::adjusted_window(&raw[first..], &replay.actions)
    })
}

/// 账本原价峰值与用户手填高点分开记录。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct HoldingPeak {
    pub price: Option<f64>,
    pub entry_day: Option<f64>,
    pub manual: Option<f64>,
    pub needs_review: bool,
}

/// 已核验定稿原价的高点。只有覆盖整个持仓区间才允许修订原有峰值。
pub struct PeakEvidence {
    pub high_after_entry: f64,
    pub entry_day_high: Option<f64>,
    pub complete: bool,
}

pub struct HoldingRisk {
    pub peak: Option<f64>,
    pub unrealized: Option<f64>,
    pub max_gain: Option<f64>,
    pub trailing: Option<f64>,
}

/// 经典绑定策略的动态止损仍使用 Node 的 6.5% 下限和 11% 上限。
pub fn dynamic_stop(bars: &[DailyBar], cost: f64, unrealized: f64) -> bool {
    let limit = atr(bars.iter())
        .filter(|&atr| atr > 0.0 && cost > 0.0)
        .map_or(0.065, |atr| (atr * 2.2 / cost).clamp(0.065, 0.11));
    unrealized <= -limit
}

pub fn percent(ratio: f64) -> f64 {
    decimal_round(ratio * 100.0, 2)
}

impl HoldingPeak {
    /// 恢复停扫期间的高点或按原价重建。建仓日全天高点仅用于核验已有记录。
    pub fn restore(&mut self, cost: Option<f64>, evidence: &PeakEvidence) {
        let after_entry = evidence.high_after_entry;
        if !self.needs_review {
            if after_entry > self.price.unwrap_or_default() {
                self.observe(cost, after_entry, false);
            }
        } else if evidence.complete
            && self
                .entry_day
                .filter(|v| *v > 0.0)
                .is_none_or(|entry| evidence.entry_day_high.is_some_and(|high| entry <= high))
        {
            let rebuilt = after_entry
                .max(cost.unwrap_or_default())
                .max(self.entry_day.unwrap_or_default())
                .max(self.manual.unwrap_or_default());
            self.price = (rebuilt > 0.0).then_some(rebuilt);
            self.needs_review = false;
        }
    }

    /// 盘口高点在建仓次日起使用。建仓日只用登记后观测到的实际价格。
    pub fn observe(&mut self, cost: Option<f64>, candidate: f64, entry_day: bool) {
        if self.needs_review || !candidate.is_finite() || candidate <= 0.0 {
            return;
        }
        let rounded = decimal_round(candidate, 4);
        self.price = Some(self.price.or(cost).unwrap_or_default().max(rounded));
        if entry_day {
            self.entry_day = Some(self.entry_day.unwrap_or_default().max(rounded));
        }
    }

    /// 报价的盘中高点只参与账本估值和经典追踪止盈。
    pub fn risk(&self, cost: Option<f64>, price: f64, candidate: f64) -> HoldingRisk {
        let unrealized = cost
            .filter(|&cost| cost > 0.0)
            .map(|cost| (price - cost) / cost);
        if self.needs_review {
            return HoldingRisk {
                peak: None,
                unrealized,
                max_gain: None,
                trailing: None,
            };
        }
        let peak = self
            .price
            .unwrap_or_default()
            .max(cost.unwrap_or_default())
            .max(candidate);
        let max_gain = cost
            .filter(|&cost| cost > 0.0)
            .map(|cost| (peak - cost) / cost);
        let trailing = max_gain
            .filter(|&gain| gain >= 0.08)
            .map(|gain| decimal_round(peak * (1.0 - if gain >= 0.20 { 0.06 } else { 0.075 }), 3));
        HoldingRisk {
            peak: Some(peak),
            unrealized,
            max_gain,
            trailing,
        }
    }
}

/// SQLite 与 Node 共享的吊灯检查点。状态可以保留待初始化或待确认。
#[derive(Debug, Clone, Deserialize, Serialize, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChandelierCheckpoint {
    pub stop_init_price: Option<f64>,
    pub stop_effective_price: Option<f64>,
    pub stop_stage: Option<String>,
    pub stop_anchor_basis_at: Option<String>,
    pub stop_last_finalized_date: Option<NaiveDate>,
    pub stop_history_revision: Option<String>,
    pub stop_input_snapshot: Option<String>,
}

impl ChandelierCheckpoint {
    pub fn is_current(&self, anchor: &str, revision: Option<&str>) -> bool {
        self.stop_anchor_basis_at.as_deref() == Some(anchor)
            && revision.is_some()
            && self.stop_history_revision.as_deref() == revision
            && self.stop_init_price.is_some_and(|price| price > 0.0)
            && self.stop_effective_price.is_some_and(|price| price > 0.0)
            && self.stop_last_finalized_date.is_some()
            && self.confirmed_stage().is_some()
    }

    fn confirmed_stage(&self) -> Option<StopStage> {
        match self.stop_stage.as_deref() {
            Some("init") => Some(StopStage::Init),
            Some("breakeven") => Some(StopStage::Breakeven),
            Some("chandelier") => Some(StopStage::Chandelier),
            _ => None,
        }
    }
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct StopInputs {
    cost_price: Option<f64>,
    holding_shares: Option<f64>,
    trimmed_once: bool,
    commission_rate: Option<f64>,
    min_commission: Option<f64>,
    mutated_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    atr_at_entry: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    peak_high: Option<f64>,
}

/// 持仓口径、交易日历和已核验定稿窗口均来自同一轮扫描。
pub struct LiveProtectionInput<'a> {
    pub cost: f64,
    pub shares: Option<f64>,
    pub kind: Kind,
    pub entry_day_peak: Option<f64>,
    pub peak_needs_review: bool,
    pub trimmed_once: bool,
    pub basis: Option<(&'a str, i64)>,
    pub checkpoint: &'a ChandelierCheckpoint,
    pub input_mutated_at: Option<i64>,
    pub history_revision: Option<&'a str>,
    pub bars: &'a [DailyBar],
    pub market_dates: &'a [NaiveDate],
    pub calendar: &'a TradingCalendar,
    pub costs: TradingCosts,
    pub now: i64,
}

/// 仅届时已定稿的当前交易日可触发卖出。旧定稿重放只推进检查点。
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveChandelier {
    pub status: &'static str,
    pub reason: Option<String>,
    pub stop_stage: Option<String>,
    pub stop_init_price: Option<f64>,
    pub stop_effective_price: Option<f64>,
    pub stop_last_finalized_date: Option<NaiveDate>,
    pub breakeven_price: Option<f64>,
    pub chandelier_price: Option<f64>,
    pub triggered: bool,
    pub is_stop_loss: bool,
    pub gap_detected_at: Option<NaiveDate>,
    pub gap_reason: Option<&'static str>,
    pub estimated_note: &'static str,
    #[serde(skip)]
    pub persist: Option<ChandelierCheckpoint>,
}

/// 重放建仓锚点和连续定稿日，不读取账本中可能来自未来的累计峰值。
pub fn evaluate_live_chandelier(input: LiveProtectionInput<'_>) -> Option<LiveChandelier> {
    if !input.cost.is_finite() || input.cost <= 0.0 {
        return None;
    }
    let mut result = LiveChandelier {
        estimated_note: if input.shares.is_some_and(|shares| shares > 0.0) {
            "估算成本保护线（按当前默认费率）"
        } else {
            "估算成本保护线（未填股数，暂未计入最低佣金）"
        },
        ..Default::default()
    };
    let Some((basis, basis_at)) = input.basis else {
        result.pending("缺少持仓基准时间，吊灯止损待初始化".into());
        return Some(result);
    };
    let entry_date = shanghai_time(basis_at)?.date_naive();
    let anchor = input.calendar.latest_completed_date(basis_at)?;
    let finalized = input.calendar.latest_completed_date(input.now)?;
    let saved = input.checkpoint;
    let checkpoint = saved.is_current(basis, input.history_revision);
    let needs_review = saved.stop_stage.as_deref() == Some("needs_review");
    if input.peak_needs_review && !checkpoint && !needs_review {
        result.status = "paused_review";
        result.stop_stage = saved
            .stop_stage
            .clone()
            .or_else(|| Some("pending_init".into()));
        result.reason =
            Some("持仓处于除权/峰值待确认状态，吊灯止损已暂停，确认当前价格口径后恢复".into());
        return Some(result);
    }
    if needs_review {
        result.review();
        return Some(result);
    }

    let dates = ReplayDates::new(input.bars, input.market_dates, input.calendar);
    let anchor_bars = dates.index.get(&anchor).map_or(&[][..], |&index| {
        let mut first = index.saturating_sub(ATR_LOOKBACK);
        if let Some(break_at) = (first + 1..=index)
            .rev()
            .find(|&i| dates.gap(input.bars[i - 1].date, input.bars[i].date))
        {
            first = break_at;
        }
        &input.bars[first..=index]
    });
    let anchor_atr = verified_atr(anchor_bars);
    let anchor_gap = anchor_atr
        .is_none()
        .then(|| anchor_bars.iter().rfind(|bar| unknown_volume(bar)))
        .flatten();
    let resume = checkpoint && anchor_gap.is_none();
    let from = if resume {
        saved.stop_last_finalized_date?
    } else {
        anchor
    };
    let snapshot = saved
        .stop_input_snapshot
        .as_deref()
        .and_then(|raw| serde_json::from_str::<StopInputs>(raw).ok());
    let fee_changed = snapshot.as_ref().is_some_and(|saved| {
        saved
            .commission_rate
            .is_some_and(|old| (old - input.costs.commission_rate).abs() > 1e-12)
            || saved
                .min_commission
                .is_some_and(|old| (old - input.costs.min_commission).abs() > 1e-12)
    });
    let mutated_now = fee_changed && input.input_mutated_at.is_none_or(|time| time <= input.now);
    let mutation = if mutated_now {
        Some(input.now)
    } else {
        input.input_mutated_at
    };
    let snapshot_time = if mutated_now {
        chrono::DateTime::from_timestamp_millis(input.now)
            .map(|time| time.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    } else {
        snapshot.as_ref().and_then(|saved| saved.mutated_at.clone())
    };
    let mut next_input = StopInputs {
        cost_price: Some(input.cost),
        holding_shares: input.shares,
        trimmed_once: input.trimmed_once,
        commission_rate: Some(input.costs.commission_rate),
        min_commission: Some(input.costs.min_commission),
        mutated_at: snapshot_time,
        ..Default::default()
    };
    let entry_atr = if resume {
        snapshot
            .as_ref()
            .and_then(|saved| saved.atr_at_entry)
            .filter(|&value| value > 0.0)
            .or(anchor_atr)
    } else {
        anchor_atr
    };
    let mutated_before_init = !resume && mutation.is_some_and(|time| time > basis_at);
    if entry_atr.is_none_or(|atr| atr <= 0.0) && !mutated_before_init {
        if resume {
            result.status = "active";
            result.stop_stage.clone_from(&saved.stop_stage);
            result.stop_init_price = saved.stop_init_price;
            result.stop_effective_price = saved.stop_effective_price;
            result.stop_last_finalized_date = saved.stop_last_finalized_date;
            result.gap_detected_at = Some(anchor);
        } else {
            let detail = anchor_gap.map(|bar| (bar.date, volume_gap(bar)));
            result.pending(detail.map_or_else(
                || format!("缺少建仓基准定稿日({anchor})的连续 14 日 ATR 证据，吊灯止损待初始化"),
                |(date, gap)| format!("建仓 ATR 无法核验（{date} {gap}），吊灯止损待初始化"),
            ));
            result.gap_detected_at = detail.map(|(date, _)| date);
            result.gap_reason = detail.map(|(_, reason)| reason);
            result.persist = Some(checkpoint_for(&input, basis, &result, None, next_input));
        }
        return Some(result);
    }
    let mut pending = Vec::new();
    if finalized > from {
        let mut previous = from;
        for &date in dates.open.range((
            std::ops::Bound::Excluded(from),
            std::ops::Bound::Included(finalized),
        )) {
            let bar = dates.index.get(&date).map(|&index| &input.bars[index]);
            if bar.is_none_or(unknown_volume) || dates.gap(previous, date) {
                result.gap_detected_at = Some(date);
                result.gap_reason = bar.filter(|bar| unknown_volume(bar)).map(volume_gap);
                break;
            }
            pending.push(dates.index[&date]);
            previous = date;
        }
    }
    let crosses_mutation = mutation
        .and_then(|time| input.calendar.latest_completed_date(time))
        .is_some_and(|date| {
            pending
                .iter()
                .any(|&index| input.bars[index].date <= date && is_traded(&input.bars[index]))
        });
    if mutated_before_init || crosses_mutation {
        result.review();
        result.gap_detected_at = None;
        result.gap_reason = None;
        result.persist = Some(checkpoint_for(
            &input,
            basis,
            &result,
            saved.stop_last_finalized_date,
            next_input,
        ));
        return Some(result);
    }
    let entry_atr = entry_atr?;
    let step = |initial_stop, previous_stop, current_atr, peak, close| {
        chandelier_exit(ChandelierInput {
            entry_price: input.cost,
            initial_stop,
            total_cost: 0.0,
            shares: input.shares.unwrap_or_default(),
            entry_atr,
            current_atr,
            peak,
            previous_stop,
            close,
            costs: input.costs,
            tax: stamp_duty(input.kind),
            tick: price_tick(input.kind),
        })
    };
    let init = step(None, None, entry_atr, input.cost, None)?;
    let initial_stop = if resume {
        saved.stop_init_price?
    } else {
        init.initial_stop
    };
    let mut stop = if resume {
        saved.stop_effective_price?
    } else {
        init.effective_stop
    };
    let mut stage = if resume {
        saved.confirmed_stage()?
    } else {
        init.stage
    };
    let mut peak = if resume {
        snapshot
            .as_ref()
            .and_then(|saved| saved.peak_high)
            .unwrap_or_default()
    } else {
        input.cost
    }
    .max(input.entry_day_peak.unwrap_or_default());
    for bar in input
        .bars
        .iter()
        .filter(|bar| bar.date > entry_date && bar.date <= from && is_traded(bar))
    {
        peak = peak.max(bar.high);
    }
    let mut last_date = from;
    let mut latest = init;
    for &index in &pending {
        let bar = &input.bars[index];
        last_date = bar.date;
        if !is_traded(bar) {
            continue;
        }
        if bar.date >= entry_date {
            peak = peak.max(if bar.date == entry_date {
                bar.close
            } else {
                bar.high
            });
        }
        let atr = verified_atr(&input.bars[index.saturating_sub(ATR_LOOKBACK)..=index])
            .unwrap_or_default();
        latest = step(
            Some(initial_stop),
            Some((stop, stage)),
            atr,
            peak,
            (bar.date >= entry_date && bar.date > anchor).then_some(bar.close),
        )?;
        stop = latest.effective_stop;
        stage = latest.stage;
    }
    let current_trade = dates
        .index
        .get(&last_date)
        .map(|&i| &input.bars[i])
        .filter(|bar| is_traded(bar));
    if result.gap_detected_at.is_none()
        && last_date == finalized
        && last_date >= entry_date
        && last_date > anchor
    {
        if let Some(bar) = current_trade {
            result.triggered = if pending.is_empty() {
                bar.close <= stop + 1e-9
            } else {
                latest.triggered
            };
            result.is_stop_loss =
                result.triggered && (stage == StopStage::Init || bar.close <= initial_stop + 1e-9);
        }
    }
    result.status = "active";
    result.stop_stage = Some(stage.as_str().into());
    result.stop_init_price = Some(initial_stop);
    result.stop_effective_price = Some(stop);
    result.stop_last_finalized_date = Some(last_date);
    result.breakeven_price = latest.breakeven;
    result.chandelier_price = latest.trailing_stop;
    next_input.atr_at_entry = Some(entry_atr);
    next_input.peak_high = Some(peak);
    result.persist = Some(checkpoint_for(
        &input,
        basis,
        &result,
        Some(last_date),
        next_input,
    ));
    Some(result)
}

impl LiveChandelier {
    fn pending(&mut self, reason: String) {
        self.status = "pending_init";
        self.stop_stage = Some("pending_init".into());
        self.reason = Some(reason);
    }

    fn review(&mut self) {
        self.status = "needs_review";
        self.stop_stage = Some("needs_review".into());
        self.reason = Some(REVIEW_REASON.into());
    }
}

fn checkpoint_for(
    input: &LiveProtectionInput<'_>,
    basis: &str,
    result: &LiveChandelier,
    last: Option<NaiveDate>,
    snapshot: StopInputs,
) -> ChandelierCheckpoint {
    ChandelierCheckpoint {
        stop_init_price: result.stop_init_price,
        stop_effective_price: result.stop_effective_price,
        stop_stage: result.stop_stage.clone(),
        stop_anchor_basis_at: Some(basis.into()),
        stop_last_finalized_date: last,
        stop_history_revision: input.history_revision.map(str::to_owned),
        stop_input_snapshot: Some(serde_json::json!(snapshot).to_string()),
    }
}

struct ReplayDates<'a> {
    index: BTreeMap<NaiveDate, usize>,
    open: BTreeSet<NaiveDate>,
    calendar: &'a TradingCalendar,
}

impl<'a> ReplayDates<'a> {
    fn new(bars: &[DailyBar], market: &[NaiveDate], calendar: &'a TradingCalendar) -> Self {
        let first_market_date = market.iter().min();
        let index: BTreeMap<_, _> = bars
            .iter()
            .enumerate()
            .map(|(index, bar)| (bar.date, index))
            .collect();
        let open = index
            .keys()
            .copied()
            .filter(|date| first_market_date.is_none_or(|first| date < first))
            .chain(market.iter().copied())
            .collect();
        Self {
            index,
            open,
            calendar,
        }
    }

    fn gap(&self, before: NaiveDate, after: NaiveDate) -> bool {
        before
            .iter_days()
            .skip(1)
            .take_while(|&day| day < after)
            .any(|day| self.calendar.is_open_day(day) || self.open.contains(&day))
    }
}

fn verified_atr(bars: &[DailyBar]) -> Option<f64> {
    let start = bars
        .iter()
        .rposition(unknown_volume)
        .map_or(0, |index| index + 1);
    atr(bars[start..].iter().filter(|bar| is_traded(bar)))
}

fn is_traded(bar: &DailyBar) -> bool {
    bar.volume.is_some_and(|v| v.is_finite() && v > 0.0) && !bar.volume_conflict
}

fn unknown_volume(bar: &DailyBar) -> bool {
    bar.volume_conflict
        || bar
            .volume
            .is_none_or(|v| !v.is_finite() || v < 0.0 || (v == 0.0 && bar.high != bar.low))
}

fn volume_gap(bar: &DailyBar) -> &'static str {
    if bar.volume_conflict {
        "日 K 成交证据冲突，待核验"
    } else {
        "日 K 成交量未核验"
    }
}
