use crate::position::parse_ledger_time;
use chrono::NaiveDate;
use finsoft_core::{
    risk::chandelier_stop_cooling,
    strategy::{self, DayFactors, PositionContext, Signal, Strategy},
};
use finsoft_storage::LedgerRow;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    StrongBuy,
    Buy,
    Hold,
    Sell,
    StrongSell,
}

impl Action {
    pub fn name(self) -> &'static str {
        match self {
            Self::StrongBuy => "strong_buy",
            Self::Buy => "buy",
            Self::Hold => "hold",
            Self::Sell => "sell",
            Self::StrongSell => "strong_sell",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::StrongBuy => "强烈建议买入",
            Self::Buy => "建议逢低买入",
            Self::Hold => "观望 / 持有",
            Self::Sell => "建议逢高减仓",
            Self::StrongSell => "强烈建议卖出",
        }
    }

    pub fn sells(self) -> bool {
        matches!(self, Self::Sell | Self::StrongSell)
    }
}

/// 仅接收通过行情与预热检查的策略因子，冷却时仍允许生成展示分数。
pub struct LiveTargetInput<'a> {
    pub watch: &'a LedgerRow,
    pub strategy: Option<Strategy>,
    pub factors: Option<&'a DayFactors>,
    pub position: PositionContext,
    pub strategy_dates: &'a [NaiveDate],
    pub aligned_daily_dates: Option<&'a [NaiveDate]>,
    pub position_calendar: &'a [NaiveDate],
    pub market_history_through: Option<NaiveDate>,
}

/// 已应用冷却约束的动作及可用于页面和归档的暂停理由。
pub struct LiveTargetDecision {
    pub action: Action,
    pub strategy_signal: Option<Signal>,
    pub risk: Option<&'static str>,
}

/// 实盘绑定策略与最终动作共用同一份冷却判断，背景评分无法绕过冷却。
pub fn decide_target(
    input: LiveTargetInput<'_>,
    propose_action: impl FnOnce(Option<&Signal>) -> Action,
) -> LiveTargetDecision {
    let (strategy_signal, cooling) = evaluate_target(input, true);
    let proposal = propose_action(strategy_signal.as_ref());
    LiveTargetDecision {
        action: if cooling { Action::Hold } else { proposal },
        strategy_signal,
        risk: cooling.then_some(COOLDOWN_RISK),
    }
}

pub(crate) const COOLDOWN_RISK: &str = "第 9 套止损卖出后处于 5 个交易日冷却期，暂停策略买入";

/// 关闭策略只影响本次评价。冷却日期仍由已核验交易日决定。
pub(crate) fn evaluate_target(
    input: LiveTargetInput<'_>,
    allow_strategy: bool,
) -> (Option<Signal>, bool) {
    let mut position = input.position;
    position.holding = input.watch["positionStatus"] == "holding";
    let chandelier = input.strategy == Some(Strategy::AtrVolTrend);
    let finalized = input
        .strategy_dates
        .last()
        .copied()
        .or(input.market_history_through);
    let cooling = chandelier
        && !position.holding
        && chandelier_stop_cooling(
            input.watch["lastStopLossAt"]
                .as_str()
                .and_then(parse_ledger_time),
            finalized,
            input
                .position_calendar
                .iter()
                .copied()
                .chain(
                    input
                        .aligned_daily_dates
                        .unwrap_or(input.strategy_dates)
                        .iter()
                        .copied(),
                )
                .chain(
                    input
                        .market_history_through
                        .filter(|&date| Some(date) == finalized),
                ),
        );
    let strategy_signal = if cooling || !allow_strategy {
        None
    } else {
        input
            .strategy
            .zip(input.factors)
            .map(|(strategy, factors)| strategy::evaluate(strategy, factors, position))
    };
    (strategy_signal, cooling)
}
