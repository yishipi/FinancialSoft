use crate::costs::{TradingCosts, half_sale, stamp_duty};
use crate::decimal_round;
use crate::ex_right::CorporateAction;
use crate::exchange::{DailyBar, Kind, Symbol, opening_fill, price_tick};
use crate::metrics::return_pct;
use crate::risk::{
    ChandelierInput, STOP_LOSS_COOLDOWN_DAYS, StopStage, chandelier_exit, distribute_whole_shares,
};
use crate::strategy::{
    Action, DayFactors, PositionContext, Signal, Strategy, chandelier_atr, evaluate,
};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// 撮合输入只包含已经过日线回放准备的行情与因子。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedMarket {
    pub series: Vec<DailyBar>,
    pub factors: Vec<Option<DayFactors>>,
    pub benchmark: Vec<f64>,
    pub warmup: usize,
    #[serde(default)]
    pub corporate_actions: BTreeMap<NaiveDate, CorporateAction>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BacktestInput {
    pub symbol: Symbol,
    pub strategy_id: Strategy,
    #[serde(flatten)]
    pub costs: TradingCosts,
    pub initial_capital: f64,
    #[serde(default = "default_stop_loss_pct")]
    pub stop_loss_pct: f64,
    #[serde(default = "default_trailing_activate_pct")]
    pub trailing_activate_pct: f64,
    #[serde(default = "default_trailing_drawdown_pct")]
    pub trailing_drawdown_pct: f64,
    pub prepared_market: PreparedMarket,
}

fn default_stop_loss_pct() -> f64 {
    0.065
}
fn default_trailing_activate_pct() -> f64 {
    0.08
}
fn default_trailing_drawdown_pct() -> f64 {
    0.075
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyTrace {
    pub date: NaiveDate,
    pub equity: f64,
    pub benchmark: f64,
    pub holding: bool,
    pub cash: f64,
    pub shares: f64,
    pub action: Action,
    pub pending_side: Option<Action>,
    pub chandelier_stop: Option<f64>,
    pub stage: Option<StopStage>,
    pub corporate_action: Option<CorporateAction>,
}

#[derive(Debug, Serialize)]
pub struct Execution {
    pub date: NaiveDate,
    pub side: Action,
    pub price: f64,
    pub shares: f64,
    pub fee: f64,
    pub reason: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacktestTrace {
    pub strategy_id: Strategy,
    pub return_pct: f64,
    pub total_fees: f64,
    pub trade_count: usize,
    pub days: Vec<DailyTrace>,
    pub executions: Vec<Execution>,
}

struct Order {
    signal: Signal,
    stop_loss: bool,
}

#[derive(Default)]
struct Chandelier {
    entry_price: f64,
    atr: f64,
    peak: f64,
    initial: Option<f64>,
    stop: Option<f64>,
    stage: Option<StopStage>,
}

struct Portfolio {
    cash: f64,
    shares: f64,
    entry_idx: usize,
    cost: f64,
    peak_value: f64,
    chandelier: Chandelier,
    trimmed: bool,
    cooldown_until: usize,
    last_sell: Option<(usize, f64)>,
    pending: Option<Order>,
    total_fees: f64,
    trade_count: usize,
}

impl Portfolio {
    fn new(cash: f64) -> Self {
        Self {
            cash,
            shares: 0.0,
            entry_idx: 0,
            cost: 0.0,
            peak_value: 0.0,
            chandelier: Chandelier::default(),
            trimmed: false,
            cooldown_until: 0,
            last_sell: None,
            pending: None,
            total_fees: 0.0,
            trade_count: 0,
        }
    }

    fn queue(&mut self, signal: Signal, stop_loss: bool) {
        if self.pending.as_ref().is_none_or(|order| {
            (stop_loss && !order.stop_loss)
                || (order.signal.action == Action::SellHalf && signal.action == Action::Sell)
        }) {
            self.pending = Some(Order { signal, stop_loss });
        }
    }

    /// 派息计入现金，送转使用每十股份额整除，保护锚同步换到新价格口径。
    fn apply_distribution(&mut self, event: &CorporateAction, symbol: &Symbol) {
        let split = event.split_ratio;
        if self.shares > 0.0 && event.dividend > 0.0 {
            let payout = self.shares * event.dividend;
            self.cash += payout;
            self.cost = (self.cost - payout).max(1e-6);
            self.peak_value = (self.peak_value - payout).max(0.0);
            let tick = price_tick(symbol.kind);
            let stop = &mut self.chandelier;
            stop.entry_price = (stop.entry_price - event.dividend).max(tick);
            stop.peak = (stop.peak - event.dividend).max(tick);
            stop.initial = stop.initial.map(|v| (v - event.dividend).max(0.001));
            stop.stop = stop.stop.map(|v| (v - event.dividend).max(0.001));
        }
        if self.shares > 0.0 && split > 1.0 {
            let (shares, leftover) = if symbol.kind == Kind::Index {
                (self.shares * split, 0.0)
            } else {
                let (shares, leftover) =
                    distribute_whole_shares(self.shares as u64, event.extra_share_units);
                (shares as f64, leftover)
            };
            if leftover > 0.0 {
                self.cash += leftover * event.ex_right_prev_close;
                let keep = shares / (shares + leftover);
                self.cost = (self.cost * keep).max(1e-6);
                self.peak_value *= keep;
            }
            self.shares = shares;
            let stop = &mut self.chandelier;
            stop.atr /= split;
            stop.entry_price /= split;
            stop.peak /= split;
            stop.initial = stop.initial.map(|v| v / split);
            stop.stop = stop.stop.map(|v| v / split);
        }
        if let Some((_, price)) = &mut self.last_sell {
            *price = ((*price - event.dividend) / split).max(0.001);
        }
    }

    /// 买单只在下一个开盘尝试一次，卖单无法成交时按约定顺延。
    fn execute(
        &mut self,
        input: &BacktestInput,
        index: usize,
        event: Option<&CorporateAction>,
    ) -> Option<Execution> {
        let mut pending = self.pending.take()?;
        let market = &input.prepared_market;
        let bar = &market.series[index];
        let reference = bar
            .reference_prev_close
            .or(event.map(|event| event.ex_right_prev_close))
            .unwrap_or(market.series[index - 1].close);
        let buy = pending.signal.action == Action::Buy;
        let fill = opening_fill(
            bar,
            reference,
            buy,
            input.costs.slippage_rate,
            &input.symbol,
        );
        if buy {
            return self.buy(input, index, pending, fill?, event);
        }
        let Some(fill) = fill else {
            let reason = match bar.volume {
                Some(0.0) => "零成交顺延",
                Some(volume) if volume > 0.0 => "跌停顺延",
                _ => "成交量未核验，顺延",
            };
            if !pending.signal.reason.contains(reason) {
                pending.signal.reason.push_str(&format!("（{reason}）"));
            }
            self.pending = Some(pending);
            return None;
        };
        Some(self.sell(input, index, pending, fill))
    }

    fn buy(
        &mut self,
        input: &BacktestInput,
        index: usize,
        order: Order,
        fill: f64,
        event: Option<&CorporateAction>,
    ) -> Option<Execution> {
        let budget = order
            .signal
            .position_scale
            .filter(|&scale| scale > 0.0 && scale < 1.0)
            .map_or(self.cash, |scale| self.cash * scale);
        let quantity = input.costs.affordable_shares(budget, fill, &input.symbol);
        if quantity <= 0.0 {
            return None;
        }
        let gross = quantity * fill;
        let fee = input.costs.fee(gross, 0.0);
        self.cost = gross + fee;
        self.cash = (self.cash - self.cost).max(0.0);
        self.shares = quantity;
        self.entry_idx = index;
        self.peak_value = self.cost;
        self.total_fees += fee;
        self.trimmed = false;
        if input.strategy_id == Strategy::AtrVolTrend {
            let previous_atr = input.prepared_market.factors[index - 1]
                .as_ref()
                .map_or(0.0, |factors| chandelier_atr(&factors.sub_bars));
            let atr = previous_atr / event.map_or(1.0, |event| event.split_ratio);
            self.chandelier = Chandelier {
                atr,
                entry_price: fill,
                peak: fill,
                stage: Some(StopStage::Init),
                ..Chandelier::default()
            };
            if let Some(result) = chandelier_exit(self.stop_input(input, atr, None)) {
                self.chandelier.initial = Some(result.initial_stop);
                self.chandelier.stop = Some(result.effective_stop);
                self.chandelier.stage = Some(result.stage);
            }
        }
        Some(Execution {
            date: input.prepared_market.series[index].date,
            side: Action::Buy,
            price: fill,
            shares: quantity,
            fee,
            reason: order.signal.reason,
        })
    }

    fn sell(&mut self, input: &BacktestInput, index: usize, order: Order, fill: f64) -> Execution {
        let half = half_sale(self.shares, &input.symbol);
        let reduce = order.signal.action == Action::SellHalf;
        let quantity = if reduce && half > 0.0 {
            half
        } else {
            self.shares
        };
        let remaining = self.shares - quantity;
        let mut reason = order.signal.reason;
        if reduce {
            reason += if remaining > 0.0 {
                "，部分卖出，保留底仓"
            } else {
                "，持仓无法拆分，按整笔清仓"
            };
        }
        let fraction = quantity / self.shares;
        let gross = quantity * fill;
        let fee = input.costs.sale_fee(self.cash, gross, input.symbol.kind);
        self.cash = self.cash + gross - fee;
        self.total_fees += fee;
        self.trade_count += 1;
        self.last_sell = Some((index, fill));
        self.shares = remaining;
        self.cost = (self.cost - self.cost * fraction).max(0.0);
        self.peak_value *= 1.0 - fraction;
        self.trimmed = remaining > 0.0;
        if remaining == 0.0 {
            self.chandelier = Chandelier::default();
            if order.stop_loss {
                self.cooldown_until = index + STOP_LOSS_COOLDOWN_DAYS;
            }
        }
        Execution {
            date: input.prepared_market.series[index].date,
            side: Action::Sell,
            price: fill,
            shares: quantity,
            fee,
            reason,
        }
    }

    fn stop_input(&self, input: &BacktestInput, atr: f64, close: Option<f64>) -> ChandelierInput {
        let stop = &self.chandelier;
        ChandelierInput {
            entry_price: stop.entry_price,
            initial_stop: stop.initial,
            total_cost: self.cost,
            shares: self.shares,
            entry_atr: stop.atr,
            current_atr: atr,
            peak: stop.peak,
            previous_stop: stop.stop.zip(stop.stage),
            close,
            costs: input.costs,
            tax: stamp_duty(input.symbol.kind),
            tick: price_tick(input.symbol.kind),
        }
    }

    fn check_stop(
        &mut self,
        input: &BacktestInput,
        index: usize,
        factors: Option<&DayFactors>,
        value: f64,
        unrealized: f64,
    ) {
        if input.strategy_id == Strategy::AtrVolTrend {
            let bar = &input.prepared_market.series[index];
            let peak = if index > self.entry_idx {
                bar.high
            } else {
                bar.close
            };
            self.chandelier.peak = self.chandelier.peak.max(peak);
            let atr = factors.map_or(0.0, |factors| chandelier_atr(&factors.sub_bars));
            if let Some(exit) = chandelier_exit(self.stop_input(input, atr, Some(bar.close))) {
                self.chandelier.stop = Some(exit.effective_stop);
                self.chandelier.stage = Some(exit.stage);
                if exit.triggered {
                    let stop = exit.effective_stop;
                    let reason = match exit.stage {
                        StopStage::Init => format!("触发 ATR 初始硬止损({stop:.2})"),
                        StopStage::Breakeven => format!("触发成本保护线({stop:.2})"),
                        StopStage::Chandelier => format!(
                            "触发吊灯移动止盈({stop:.2}，峰值{:.2})",
                            self.chandelier.peak
                        ),
                    };
                    self.queue(
                        Signal {
                            action: Action::Sell,
                            reason,
                            ..Signal::default()
                        },
                        exit.is_stop_loss,
                    );
                }
            }
            return;
        }
        let avg_cost = self.cost / self.shares;
        let dynamic = factors
            .and_then(|factors| factors.atr)
            .filter(|&atr| atr > 0.0 && avg_cost > 0.0)
            .map_or(input.stop_loss_pct, |atr| {
                (atr * 2.2 / avg_cost).min(0.11).max(input.stop_loss_pct)
            });
        if unrealized <= -dynamic {
            let percent = decimal_round(unrealized * 100.0, 1);
            self.queue(
                Signal {
                    action: Action::Sell,
                    reason: format!("触发动态止损({percent:.1}%)"),
                    ..Signal::default()
                },
                true,
            );
        } else {
            let gain = self.peak_value / self.cost - 1.0;
            let drawdown = (self.peak_value - value) / self.peak_value;
            let limit = if gain >= 0.20 {
                input.trailing_drawdown_pct.min(0.06)
            } else {
                input.trailing_drawdown_pct
            };
            if gain >= input.trailing_activate_pct && drawdown >= limit {
                let gain = decimal_round(gain * 100.0, 1);
                let drawdown = decimal_round(drawdown * 100.0, 1);
                self.queue(
                    Signal {
                        action: Action::Sell,
                        reason: format!("移动追踪止盈（最高+{gain:.1}%，回撤{drawdown:.1}%）"),
                        ..Signal::default()
                    },
                    false,
                );
            }
        }
    }

    fn day_trace(
        &mut self,
        input: &BacktestInput,
        index: usize,
        event: Option<&CorporateAction>,
    ) -> DailyTrace {
        let market = &input.prepared_market;
        let bar = &market.series[index];
        let holding = self.shares > 0.0;
        let value = self.shares * bar.close;
        if holding && bar.volume.is_some_and(|v| v > 0.0) {
            self.peak_value = self.peak_value.max(self.shares * bar.high);
        }
        let mut action = Action::Hold;
        let factors = market.factors[index].as_ref();
        if input.strategy_id != Strategy::AtrVolTrend || bar.volume.is_some_and(|v| v > 0.0) {
            let unrealized = if holding {
                value / self.cost - 1.0
            } else {
                0.0
            };
            if holding {
                self.check_stop(input, index, factors, value, unrealized);
            }
            let sell_pending = self
                .pending
                .as_ref()
                .is_some_and(|order| order.signal.action == Action::Sell);
            if let Some(factors) = factors.filter(|_| {
                !sell_pending
                    && (holding || index >= self.cooldown_until)
                    && index + 1 < market.series.len()
            }) {
                let (bars_since_sell, last_sell_price) = self
                    .last_sell
                    .map_or((999, 0.0), |(i, price)| (index - i, price));
                let signal = evaluate(
                    input.strategy_id,
                    factors,
                    PositionContext {
                        holding,
                        hold_days: if holding { index - self.entry_idx } else { 0 },
                        unrealized,
                        trimmed_once: self.trimmed,
                        last_sell_price,
                        bars_since_sell,
                    },
                );
                action = signal.action;
                if (holding && matches!(action, Action::Sell | Action::SellHalf))
                    || (!holding && action == Action::Buy)
                {
                    self.queue(signal, false);
                }
            }
        }
        DailyTrace {
            date: bar.date,
            equity: self.cash + value,
            benchmark: input.initial_capital * market.benchmark[index - market.warmup],
            holding,
            cash: self.cash,
            shares: self.shares,
            action,
            pending_side: self.pending.as_ref().map(|order| order.signal.action),
            chandelier_stop: self.chandelier.stop,
            stage: self.chandelier.stage,
            corporate_action: event.cloned(),
        }
    }
}

/// 在冻结的时点因子上重放次日开盘撮合、逐日估值和保护线，输出未格式化的履历。
pub fn run_prepared(input: &BacktestInput) -> Result<BacktestTrace, &'static str> {
    let market = &input.prepared_market;
    let count = market.series.len();
    if !input.initial_capital.is_finite()
        || input.initial_capital <= 0.0
        || market.warmup >= count
        || market.factors.len() != count
        || market.benchmark.len() != count - market.warmup
    {
        return Err("invalid prepared backtest input");
    }
    let mut portfolio = Portfolio::new(input.initial_capital);
    let mut days = Vec::with_capacity(count - market.warmup);
    let mut executions = Vec::new();
    for index in market.warmup..count {
        let event = market.corporate_actions.get(&market.series[index].date);
        if let Some(event) = event {
            portfolio.apply_distribution(event, &input.symbol);
        }
        if let Some(execution) = portfolio.execute(input, index, event) {
            executions.push(execution);
        }
        days.push(portfolio.day_trace(input, index, event));
    }
    let last = days.last().expect("at least one trading day");
    Ok(BacktestTrace {
        strategy_id: input.strategy_id,
        return_pct: decimal_round(return_pct(last.equity, input.initial_capital), 2),
        total_fees: decimal_round(portfolio.total_fees, 2),
        trade_count: portfolio.trade_count,
        days,
        executions,
    })
}
