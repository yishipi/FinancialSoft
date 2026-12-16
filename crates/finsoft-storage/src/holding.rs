use crate::{LedgerWriteError, PositionStatus, PositionWrite};
use chrono::{DateTime, FixedOffset, NaiveDate};
use finsoft_core::{calendar::shanghai_time, costs::TradingCosts};
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

/// 记录用户确认的当前价格及界面显示的除权、断点凭证。
pub struct BasisConfirmation<'a> {
    pub price: f64,
    pub holding_shares: Option<u32>,
    pub trimmed_once: Option<bool>,
    pub rebase_date: Option<&'a str>,
    pub break_key: Option<&'a str>,
}

/// 实际成交的卖出原因。吊灯止损清仓须登记冷却起点。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SaleReason {
    Ordinary,
    ChandelierStop,
}

/// 账本编辑区分省略（保留）与显式清空。调用方先完成请求格式校验。
#[derive(Debug, Default)]
pub enum PositionField<T> {
    #[default]
    Omitted,
    Clear,
    Set(T),
}

impl<'de, T: Deserialize<'de>> Deserialize<'de> for PositionField<T> {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        Ok(Option::<T>::deserialize(input)?.map_or(Self::Clear, Self::Set))
    }
}

impl<T: Clone> PositionField<T> {
    fn resolve(&self, prior: Option<T>) -> Option<T> {
        match self {
            Self::Omitted => prior,
            Self::Clear => None,
            Self::Set(value) => Some(value.clone()),
        }
    }
}

/// Node 持仓入口校验后的编辑参数，旧仓与行情凭证在写事务中读取。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionUpdate {
    pub position_status: PositionStatus,
    #[serde(default)]
    pub cost_price: PositionField<f64>,
    #[serde(default)]
    pub holding_shares: PositionField<u32>,
    #[serde(default)]
    pub peak_price: PositionField<f64>,
    #[serde(default)]
    pub last_sell_price: PositionField<f64>,
    #[serde(default)]
    pub last_sell_at: PositionField<String>,
    pub trimmed_once: Option<bool>,
    #[serde(default)]
    pub confirm_current_basis: bool,
    #[serde(default)]
    pub stop_loss_sale: bool,
    pub valuation_rebase_date: Option<String>,
    pub valuation_break_key: Option<String>,
}

impl PositionUpdate {
    pub fn new(position_status: PositionStatus) -> Self {
        Self {
            position_status,
            cost_price: PositionField::Omitted,
            holding_shares: PositionField::Omitted,
            peak_price: PositionField::Omitted,
            last_sell_price: PositionField::Omitted,
            last_sell_at: PositionField::Omitted,
            trimmed_once: None,
            confirm_current_basis: false,
            stop_loss_sale: false,
            valuation_rebase_date: None,
            valuation_break_key: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HistoryBasis {
    last_stock_rebase_date: Option<NaiveDate>,
    last_price_basis_break: Option<PriceBreak>,
}

#[derive(Deserialize)]
struct PriceBreak {
    date: NaiveDate,
    key: String,
}

fn shanghai_date(iso: Option<&str>) -> Option<NaiveDate> {
    let time = DateTime::parse_from_rfc3339(iso?).ok()?;
    shanghai_time(time.timestamp_millis()).map(|time| time.date_naive())
}

fn utc_string(time: DateTime<FixedOffset>) -> String {
    time.to_utc()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// 按上海日期更新锁定份额，减仓先扣可卖部分。
fn update_share_lock(
    position: &mut PositionWrite,
    shares: Option<f64>,
    today: NaiveDate,
    basis_reset: bool,
) {
    let original = position.holding_shares;
    if original == shares {
        return;
    }
    let date = today.to_string();
    let prior_locked = if position.locked_shares_date.as_deref() == Some(date.as_str()) {
        position.locked_shares
    } else if shanghai_date(position.position_opened_at.as_deref()) == Some(today) {
        original
    } else {
        Some(0.0)
    };
    position.locked_shares = if basis_reset {
        prior_locked.filter(|&locked| locked == 0.0)
    } else {
        prior_locked
            .zip(original)
            .zip(shares)
            .map(|((locked, before), after)| after.min(locked + (after - before).max(0.0)))
    };
    position.locked_shares_date = Some(date);
    position.holding_shares = shares;
}

pub(crate) fn reduce(
    position: PositionWrite,
    remaining: u32,
    trimmed_once: Option<bool>,
    costs: TradingCosts,
    now: DateTime<FixedOffset>,
) -> Result<PositionWrite, LedgerWriteError> {
    if position.position_status != PositionStatus::Holding
        || remaining == 0
        || position
            .holding_shares
            .is_none_or(|shares| f64::from(remaining) >= shares)
    {
        return Err(LedgerWriteError::Invalid(
            "减仓必须保留少于当前持仓的正股数",
        ));
    }
    let mut request = PositionUpdate::new(PositionStatus::Holding);
    request.holding_shares = PositionField::Set(remaining);
    request.trimmed_once = trimmed_once;
    apply_update(position, "", None, &request, costs, now)
}

/// 确认新口径后重新锚定风控，实际建仓时间继续用于回转规则。
pub(crate) fn confirm(
    position: PositionWrite,
    evidence: Option<&str>,
    confirmation: BasisConfirmation<'_>,
    now: DateTime<FixedOffset>,
) -> Result<PositionWrite, LedgerWriteError> {
    let mut request = PositionUpdate::new(position.position_status);
    request.confirm_current_basis = true;
    request.holding_shares = confirmation
        .holding_shares
        .map_or(PositionField::Omitted, PositionField::Set);
    request.trimmed_once = confirmation.trimmed_once;
    request.valuation_rebase_date = confirmation.rebase_date.map(str::to_owned);
    request.valuation_break_key = confirmation.break_key.map(str::to_owned);
    match position.position_status {
        PositionStatus::Flat => {}
        PositionStatus::SoldWatch => {
            request.last_sell_price = PositionField::Set(confirmation.price)
        }
        PositionStatus::Holding => request.cost_price = PositionField::Set(confirmation.price),
    }
    apply_update(
        position,
        "",
        evidence,
        &request,
        TradingCosts::default(),
        now,
    )
}

/// 实际清仓后进入卖后观察。旧持仓检查点失效，独立配置的目标价格保留。
pub(crate) fn record_sale(
    position: PositionWrite,
    strategy: &str,
    price: f64,
    reason: SaleReason,
    executed_at: DateTime<FixedOffset>,
) -> Result<PositionWrite, LedgerWriteError> {
    if position.position_status != PositionStatus::Holding {
        return Err(LedgerWriteError::Invalid("只有持仓可以登记实际卖出"));
    }
    let mut request = PositionUpdate::new(PositionStatus::SoldWatch);
    request.last_sell_price = PositionField::Set(price);
    request.stop_loss_sale = reason == SaleReason::ChandelierStop;
    apply_update(
        position,
        strategy,
        None,
        &request,
        TradingCosts::default(),
        executed_at,
    )
}

/// 持仓状态、结算份额和止损输入随同一份请求演进，与 Node 持仓入口一致。
pub(crate) fn apply_update(
    mut position: PositionWrite,
    strategy: &str,
    evidence: Option<&str>,
    request: &PositionUpdate,
    costs: TradingCosts,
    now: DateTime<FixedOffset>,
) -> Result<PositionWrite, LedgerWriteError> {
    let today = now.date_naive();
    let timestamp = utc_string(now);
    let reset = request.confirm_current_basis;
    let holding = request.position_status == PositionStatus::Holding;
    let sold = request.position_status == PositionStatus::SoldWatch;
    let was_holding = position.position_status == PositionStatus::Holding;
    let continuing = holding && was_holding;
    let keep_checkpoint = !reset && continuing && position.position_opened_at.is_some();

    let submitted_cost = request.cost_price.resolve(None);
    let submitted_peak = request.peak_price.resolve(None);
    let submitted_sale = request.last_sell_price.resolve(None);
    let submitted_shares = request.holding_shares.resolve(None);
    if [submitted_cost, submitted_peak, submitted_sale]
        .into_iter()
        .flatten()
        .any(|price| !(0.001..=100_000.0).contains(&price))
        || submitted_shares.is_some_and(|shares| shares > 1_000_000_000)
    {
        return Err(LedgerWriteError::Invalid("持仓价格或股数无效"));
    }
    if reset && !(holding && submitted_cost.is_some() || sold && submitted_sale.is_some()) {
        return Err(LedgerWriteError::Invalid("请填写当前价格口径的确认价格"));
    }

    let basis_key = if reset && holding {
        verify_basis(&position, evidence, request, today)?
    } else {
        None
    };
    let old_inputs = (
        position.cost_price,
        position.holding_shares,
        position.trimmed_once,
    );

    let new_sale =
        sold && (submitted_sale.is_some() || position.position_status != PositionStatus::SoldWatch);
    position.last_sell_at = if sold && reset {
        Some(timestamp.clone())
    } else if holding || sold {
        let fallback = if new_sale {
            Some(timestamp.clone())
        } else {
            position.last_sell_at
        };
        request.last_sell_at.resolve(fallback)
    } else {
        None
    };
    position.last_sell_price = if holding || sold {
        request.last_sell_price.resolve(position.last_sell_price)
    } else {
        None
    };
    if request.stop_loss_sale {
        if reset
            || !was_holding
            || !sold
            || strategy != "atr_vol_trend"
            || !position.last_sell_price.is_some_and(|price| price > 0.0)
        {
            return Err(LedgerWriteError::Invalid(
                "只有第 9 套持仓的实际止损清仓可登记冷却",
            ));
        }
        position
            .last_stop_loss_at
            .clone_from(&position.last_sell_at);
    }

    if holding {
        position.cost_price = request.cost_price.resolve(if continuing {
            position.cost_price
        } else {
            None
        });
        let shares = match request.holding_shares {
            PositionField::Omitted if continuing => position.holding_shares,
            _ => submitted_shares.map(f64::from),
        };
        position.trimmed_once = i64::from(
            request
                .trimmed_once
                .unwrap_or(continuing && position.trimmed_once != 0),
        );
        if !continuing || position.position_opened_at.is_none() {
            position.position_opened_at = Some(timestamp.clone());
        }
        if continuing {
            update_share_lock(&mut position, shares, today, reset);
        } else {
            position.holding_shares = shares;
            position.locked_shares = shares;
            position.locked_shares_date = Some(today.to_string());
        }
        let prior_peak = if reset {
            None
        } else {
            request.peak_price.resolve(if continuing {
                position.peak_price
            } else {
                None
            })
        };
        position.manual_peak_price = if reset {
            None
        } else if !matches!(request.peak_price, PositionField::Omitted)
            && (!continuing || submitted_peak != position.peak_price)
        {
            submitted_peak
        } else if continuing {
            position.manual_peak_price
        } else {
            None
        };
        position.peak_price = prior_peak
            .into_iter()
            .chain(position.cost_price)
            .reduce(f64::max);
    } else {
        position.cost_price = None;
        position.holding_shares = None;
        position.locked_shares = None;
        position.locked_shares_date = None;
        position.peak_price = None;
        position.manual_peak_price = None;
        position.position_opened_at = None;
        position.trimmed_once = 0;
    }

    if !keep_checkpoint {
        clear_risk_checkpoint(&mut position);
        position.position_basis_at = if reset && holding {
            Some(timestamp.clone())
        } else {
            None
        };
        position.position_basis_break_key = if reset && holding {
            basis_key.or(position.position_basis_break_key)
        } else {
            None
        };
    } else if old_inputs
        != (
            position.cost_price,
            position.holding_shares,
            position.trimmed_once,
        )
    {
        refresh_stop_input(&mut position, costs, &timestamp)?;
    }
    if reset || !holding {
        position.pending_valuation_rebase_date = None;
    }
    if reset {
        position.target_buy_price = None;
        position.target_sell_price = None;
        position.stop_loss_price = None;
    }
    position.position_status = request.position_status;
    Ok(position)
}

fn refresh_stop_input(
    position: &mut PositionWrite,
    costs: TradingCosts,
    timestamp: &str,
) -> Result<(), LedgerWriteError> {
    if !(0.0..=0.01).contains(&costs.commission_rate)
        || !(0.0..=50.0).contains(&costs.min_commission)
    {
        return Err(LedgerWriteError::Invalid("持仓计算费用无效"));
    }
    let mut snapshot = position
        .stop_input_snapshot
        .as_deref()
        .and_then(|raw| serde_json::from_str::<Value>(raw).ok())
        .and_then(|value| {
            if let Value::Object(map) = value {
                Some(map)
            } else {
                None
            }
        })
        .unwrap_or_default();
    let input = json!({
        "costPrice": position.cost_price, "holdingShares": position.holding_shares,
        "trimmedOnce": position.trimmed_once != 0, "commissionRate": costs.commission_rate,
        "minCommission": costs.min_commission, "mutatedAt": timestamp,
    });
    if let Value::Object(map) = input {
        snapshot.extend(map);
    }
    position.stop_input_snapshot = Some(Value::Object(snapshot).to_string());
    Ok(())
}

fn clear_risk_checkpoint(position: &mut PositionWrite) {
    position.entry_day_peak = None;
    position.peak_needs_review = 0;
    position.stop_init_price = None;
    position.stop_effective_price = None;
    position.stop_stage = None;
    position.stop_anchor_basis_at = None;
    position.stop_last_finalized_date = None;
    position.stop_history_revision = None;
    position.stop_input_snapshot = None;
}

fn verify_basis(
    position: &PositionWrite,
    evidence: Option<&str>,
    request: &PositionUpdate,
    today: NaiveDate,
) -> Result<Option<String>, LedgerWriteError> {
    if position.position_status != PositionStatus::Holding {
        return if request.valuation_rebase_date.is_some() || request.valuation_break_key.is_some() {
            Err(LedgerWriteError::HistoryChanged)
        } else {
            Ok(None)
        };
    }
    let history = evidence
        .map(|raw| {
            let value: Value =
                serde_json::from_str(raw).map_err(|_| LedgerWriteError::HistoryChanged)?;
            if value.get("lastPriceBasisBreak").is_none()
                && value.get("lastPriceBasisBreakDate") != Some(&Value::Null)
            {
                return Err(LedgerWriteError::Invalid(
                    "旧日线缺少价格口径凭证，请重新核验日线",
                ));
            }
            serde_json::from_value::<HistoryBasis>(value)
                .map_err(|_| LedgerWriteError::HistoryChanged)
        })
        .transpose()?;
    let opened = shanghai_date(position.position_opened_at.as_deref());
    let basis = shanghai_date(
        position
            .position_basis_at
            .as_deref()
            .or(position.position_opened_at.as_deref()),
    );
    let rebase = history
        .as_ref()
        .and_then(|history| history.last_stock_rebase_date)
        .filter(|&date| date <= today && basis.is_none_or(|basis| date > basis))
        .map(|date| date.to_string());
    let required_date = position
        .pending_valuation_rebase_date
        .as_deref()
        .or(rebase.as_deref());
    let key = history
        .and_then(|history| history.last_price_basis_break)
        .filter(|event| {
            event.date <= today
                && opened.is_none_or(|opened| opened < event.date)
                && position.position_basis_break_key.as_deref() != Some(event.key.as_str())
        })
        .map(|event| event.key);
    if required_date != request.valuation_rebase_date.as_deref()
        || key.as_deref() != request.valuation_break_key.as_deref()
    {
        return Err(LedgerWriteError::HistoryChanged);
    }
    if (required_date.is_some() || key.is_some())
        && request
            .holding_shares
            .resolve(None)
            .is_none_or(|shares| shares == 0)
    {
        return Err(LedgerWriteError::Invalid(
            "请填写实际持仓股数与成本，再确认当前基准",
        ));
    }
    Ok(key)
}
