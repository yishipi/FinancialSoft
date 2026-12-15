use crate::live::{Action, LiveTargetInput, evaluate_target};
use finsoft_core::{live_factors::FactorScores, strategy::Action as StrategyAction};
use serde_json::{Value, json};

/// 汇总评分、动作与持仓硬规则使用的同一组阈值。
#[derive(Debug, Clone, Copy)]
pub struct Thresholds {
    pub strong_sell: u8,
    pub sell: u8,
    pub buy: u8,
    pub strong_buy: u8,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            strong_sell: 20,
            sell: 32,
            buy: 70,
            strong_buy: 82,
        }
    }
}

impl Thresholds {
    pub fn valid(self) -> bool {
        let Self {
            strong_sell,
            sell,
            buy,
            strong_buy,
        } = self;
        0 < strong_sell && strong_sell < sell && sell < buy && buy < strong_buy && strong_buy < 100
    }

    fn hold(self, score: u8) -> u8 {
        score.max(self.sell + 1).min(self.buy - 1)
    }

    pub(crate) fn action(self, score: u8) -> Action {
        if score >= self.strong_buy {
            Action::StrongBuy
        } else if score >= self.buy {
            Action::Buy
        } else if score <= self.strong_sell {
            Action::StrongSell
        } else if score <= self.sell {
            Action::Sell
        } else {
            Action::Hold
        }
    }
}

#[derive(Clone, Copy)]
pub enum ProfitAdvice {
    None,
    Trim,
    Sell,
}

#[derive(Clone, Copy)]
pub enum Reentry {
    None,
    Dip,
    Breakout,
}

/// 上游风控和短线因子中会影响本次最终动作的输入。
pub struct ScoringContext {
    pub market_score: Option<u8>,
    pub market_change: Option<f64>,
    pub price: Option<f64>,
    pub change: Option<f64>,
    pub aligned: bool,
    pub position_quote_pending: bool,
    pub sell_locked: bool,
    pub chandelier_exit: bool,
    pub strategy_ready: bool,
    pub paused: bool,
    pub dynamic_stop: bool,
    pub trailing_stop: bool,
    pub profit_advice: ProfitAdvice,
    pub reentry: Reentry,
}

/// 完成综合评分后可以序列化到实时快照和历史记录的结果。
pub(crate) struct ScoredTarget {
    pub score: u8,
    pub action: Action,
    pub confidence: u8,
    pub dimensions: Value,
    pub strategy_reason: Option<String>,
    pub cooling: bool,
}

/// 复用已迁移的绑定策略。综合分和最终动作遵循 Node 的暂停、止损和卖出顺序。
pub(crate) fn score_target(
    active: &str,
    live: LiveTargetInput<'_>,
    factors: FactorScores,
    context: &ScoringContext,
    thresholds: Thresholds,
) -> ScoredTarget {
    let holding = live.watch["positionStatus"] == "holding";
    let sell_prices = holding && live.watch["holdingShares"].as_f64() != Some(0.0);
    let hit = |field: &str, compare: fn(f64, f64) -> bool| {
        context
            .price
            .zip(live.watch[field].as_f64())
            .is_some_and(|(price, limit)| compare(price, limit))
    };
    let hit_target_buy = hit("targetBuyPrice", |price, limit| price <= limit);
    let mut risk = factors.risk_value;
    let mut sell_override = None;
    if !context.position_quote_pending {
        if sell_prices && hit("stopLossPrice", |price, limit| price <= limit) {
            risk = 5;
            sell_override = Some(Action::StrongSell);
        } else if sell_prices && hit("targetSellPrice", |price, limit| price >= limit) {
            risk = risk.min(18);
            sell_override = Some(Action::Sell);
        } else if hit_target_buy {
            risk = risk.max(85);
        }
    }
    let mut market = context.market_score.unwrap_or(50);
    if let Some((target, index)) = context.change.zip(context.market_change) {
        if target > index + 1.5 && target > 0.0 {
            market = (market + 12).min(100);
        } else if target < index - 2.0 && target < 0.0 {
            market = market.saturating_sub(12);
        }
    }
    let base = score(
        f64::from(factors.trend) * 0.30
            + f64::from(factors.momentum) * 0.15
            + f64::from(factors.capital) * 0.25
            + f64::from(market) * 0.15
            + f64::from(risk) * 0.15,
    );
    let short = f64::from(factors.short_term);
    let bound = live.strategy.is_some();
    let (strategy, cooling) = evaluate_target(live, context.strategy_ready);
    let mixed = |base_weight: f64, short_weight: f64| {
        score(f64::from(base) * base_weight + short * short_weight)
    };
    let mut total = if bound {
        match strategy.as_ref().map(|signal| signal.action) {
            Some(StrategyAction::Buy) => {
                mixed(0.4, 0.6).max(thresholds.buy.saturating_add(3).min(100))
            }
            Some(StrategyAction::Sell | StrategyAction::SellHalf) if !context.sell_locked => {
                mixed(0.4, 0.6).min(thresholds.sell.saturating_sub(2))
            }
            Some(_) => thresholds.hold(mixed(0.5, 0.5)),
            None => thresholds.hold(50),
        }
    } else {
        match active {
            "short_term" => mixed(0.45, 0.55),
            "balanced" => mixed(0.78, 0.22),
            _ => base,
        }
    };
    if holding && !context.sell_locked && context.price.is_some() && active != "atr_vol_trend" {
        if sell_override.is_none() && (context.trailing_stop || (bound && context.dynamic_stop)) {
            sell_override = Some(Action::Sell);
        } else if !bound {
            total = match context.profit_advice {
                ProfitAdvice::None => total,
                ProfitAdvice::Trim => total.min(thresholds.sell + 4),
                ProfitAdvice::Sell => total.min(thresholds.sell),
            };
        }
    }
    if !holding && !bound && !matches!(context.reentry, Reentry::None) {
        total = total.max(thresholds.buy);
    }
    let hard_sell = sell_override == Some(Action::StrongSell);
    if context.chandelier_exit {
        total = if hard_sell {
            thresholds.strong_sell
        } else {
            thresholds.sell
        };
    } else if let Some(action) = sell_override {
        total = total.min(if action == Action::StrongSell {
            thresholds.strong_sell
        } else {
            thresholds.sell
        });
    }
    if context.market_score.is_some_and(|score| score < 30)
        && !hit_target_buy
        && !matches!(context.reentry, Reentry::Dip)
        && total >= thresholds.strong_buy
    {
        total = thresholds.strong_buy - 1;
    }
    let hold = context.paused
        || cooling
        || (context.sell_locked
            && sell_override
                .unwrap_or_else(|| thresholds.action(total))
                .sells());
    if hold || (sell_override.is_none() && !context.aligned && !hit_target_buy) {
        total = thresholds.hold(total);
    }
    let dims = [
        factors.trend,
        factors.momentum,
        factors.capital,
        market,
        risk,
    ];
    let (confidence, dimensions) = if context.chandelier_exit {
        (0, json!([]))
    } else {
        let mean = f64::from(dims.iter().map(|&value| u32::from(value)).sum::<u32>()) / 5.0;
        let variance = dims
            .iter()
            .map(|&value| (f64::from(value) - mean).powi(2))
            .sum::<f64>()
            / 5.0;
        let base = if factors.full_data { 88.0 } else { 72.0 };
        (
            score(base - variance.sqrt() * 0.75).clamp(40, 96),
            json!([
                {"key":"trend", "label":"日线趋势技术", "weight":30, "score":dims[0]},
                {"key":"momentum", "label":"超买超卖与动量", "weight":15, "score":dims[1]},
                {"key":"capital", "label":"量价与主力资金", "weight":25, "score":dims[2]},
                {"key":"market", "label":"大盘强弱共振", "weight":15, "score":dims[3]},
                {"key":"riskValue", "label":"估值公告与价位", "weight":15, "score":dims[4]}
            ]),
        )
    };
    ScoredTarget {
        score: total,
        action: if hold {
            Action::Hold
        } else {
            thresholds.action(total)
        },
        confidence,
        dimensions,
        cooling,
        strategy_reason: strategy
            .filter(|signal| signal.action != StrategyAction::Hold)
            .map(|signal| signal.reason),
    }
}

fn score(value: f64) -> u8 {
    value.round().clamp(0.0, 100.0) as u8
}
