use crate::{
    live::{Action, COOLDOWN_RISK, LiveTargetInput},
    position::{PositionSettings, parse_ledger_time, truthy},
    prefill::{HistoryDependencies, stored_quote_current},
    scoring::{ProfitAdvice, Reentry, ScoringContext, Thresholds, score_target},
};
use chrono::{DateTime, NaiveDate, SecondsFormat, Timelike};
use finsoft_core::{
    calendar::shanghai_time,
    daily::prepare_factors,
    exchange::{DailyBar, Kind, Symbol},
    holding_protection::{LiveChandelier, dynamic_stop, percent},
    live_factors::{FactorInput, target_factors},
    risk::{Position, holding_sale_availability},
    short_term::{ShortQuote, analyze_target},
    strategy::{PositionContext, Strategy},
};
use finsoft_market::{Instrument, quote_observation_current};
use finsoft_storage::{
    LedgerRow, LedgerWriteError, LedgerWriter, PositionEvidence, SignalWrite, TargetScanPause,
    TargetScanWrite, WatchVersion,
};
use serde_json::{Map, Value, json};

pub(crate) mod evidence;
pub(crate) mod observed;
mod protection;
mod short_risk;
use evidence::{accept_observation, dependencies_current, market_input};
pub use observed::{
    ObservedTarget, collect_shadow_observation, load_shadow_checkpoint, record_observed_target,
};

/// 核验过身份的行情输入，价格与各依赖保留实际观测时间。
pub struct ScanQuote<'a> {
    pub name: Option<&'a str>,
    pub date: NaiveDate,
    pub observed_at: Option<i64>,
    pub price: Option<f64>,
    pub previous_close: Option<f64>,
    pub open: Option<f64>,
    pub high: Option<f64>,
    pub low: Option<f64>,
    pub limit_down: Option<f64>,
    pub limit_up: Option<f64>,
    pub change: Option<f64>,
    pub volume: Option<f64>,
    pub volume_ratio: Option<f64>,
    pub main_inflow: Option<f64>,
    pub main_ratio: Option<f64>,
    pub dynamic_pe: Option<f64>,
    pub turnover_rate: Option<f64>,
    pub unverified: bool,
}

/// 保存决定本次评分窗口的日线凭证和采集层暂停原因。
pub struct ScanHistory<'a> {
    pub revision: Option<i64>,
    pub last: Option<NaiveDate>,
    pub domain: &'a str,
    pub aligned: bool,
    pub daily_error: Option<&'a str>,
    pub valuation_pause: Option<&'a str>,
    pub position_basis_unverified: bool,
}

/// 上游指标准备结果。扫盘入口计算综合分、动作、依赖及归档凭证。
pub struct PreparedTarget<'a> {
    pub daily_bars: &'a [DailyBar],
    pub announcements: &'a [&'a str],
    pub strategy_bars: &'a [DailyBar],
    pub benchmark_bars: &'a [DailyBar],
    pub style_bars: Option<&'a [DailyBar]>,
    pub position_calendar: &'a [NaiveDate],
    pub style_benchmark: Option<&'a str>,
    pub style_revision: Option<i64>,
    pub style_last: Option<NaiveDate>,
    pub reasons: Vec<String>,
    pub risks: Vec<String>,
}

/// 单次手动扫描由应用传入独立信号 ID，时钟和会话顺序由扫描器负责。
pub struct TargetScan<'a> {
    pub watch: &'a WatchVersion,
    pub id: &'a str,
    pub session: &'a str,
    pub started_at: f64,
    pub captured_at: i64,
    pub decision_key: &'a str,
    pub trigger: ScanTrigger,
    pub quote: ScanQuote<'a>,
    pub history: ScanHistory<'a>,
    pub quote_dependencies: Vec<Value>,
    pub verification_required: bool,
    pub analysis: PreparedTarget<'a>,
}

/// 手动扫描每次归档，自动扫描优先刷新实时槽位。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ScanTrigger {
    Manual,
    Periodic,
}

pub struct ScanSettings<'a> {
    pub inputs: PositionSettings<'a>,
    pub global_strategy: &'a str,
    pub thresholds: Thresholds,
}

/// 暂停诊断可能随信号归档，也可能因旧观测被拒收，不能据返回值触发推送。
#[derive(Debug)]
pub enum ScanOutcome {
    Published(Box<SignalWrite>),
    Paused { reason: String, archived: bool },
    Retained(LedgerRow),
    Expired,
}

const QUOTE_EXPIRED: &str = "报价已过期或缺少观测时间，请重新扫描";
const STYLE_PAUSED: &str = "风格基准日 K 未通过双源核验，已暂停依赖风格的决策";
const AUXILIARY_PAUSED: &str = "个股评分依赖的行情已过期，请重新扫描";

/// 事务内对照扫描开始时的标的版本，再按当前行情和日线凭证发布。
pub fn record_single_target(
    ledger: &mut LedgerWriter,
    scan: TargetScan<'_>,
    settings: &ScanSettings<'_>,
    clock: impl Fn() -> i64,
) -> Result<ScanOutcome, LedgerWriteError> {
    if scan.decision_key.is_empty() || scan.decision_key != settings.inputs.decision_key {
        return Err(LedgerWriteError::WatchChanged);
    }
    if !settings.thresholds.valid() || !scan.started_at.is_finite() {
        return Err(LedgerWriteError::Invalid("评分或扫描时间无效"));
    }
    ledger.record_target_scan(scan.watch, |evidence| {
        evaluate(evidence, scan, settings, &clock)
    })
}

fn evaluate(
    evidence: &PositionEvidence<'_, '_>,
    scan: TargetScan<'_>,
    settings: &ScanSettings<'_>,
    clock: &impl Fn() -> i64,
) -> Result<(ScanOutcome, TargetScanWrite), LedgerWriteError> {
    let watch = evidence.watch;
    let now = clock();
    let through = settings
        .inputs
        .calendar
        .latest_completed_date(now)
        .ok_or(LedgerWriteError::Invalid("扫描时间无效"))?;
    let dependencies = HistoryDependencies {
        evidence,
        settings: &settings.inputs,
        through,
    };
    let target = text(watch, "secid")?;
    let provider_code = text(watch, "tencentCode")?;
    let symbol: Instrument = provider_code
        .parse()
        .map_err(|_| LedgerWriteError::Invalid("标的代码无效"))?;
    if symbol.secid() != target {
        return Err(LedgerWriteError::Invalid("标的行情身份不一致"));
    }
    let holding = watch["positionStatus"] == "holding";
    let kind = match text(watch, "kind")? {
        "stock" => Kind::Stock,
        "etf" => Kind::Etf,
        _ => return Err(LedgerWriteError::Invalid("标的类型无效")),
    };
    let quote = &scan.quote;
    let held = ledger_position(watch, kind)?;
    let available = holding_sale_availability(&held, quote.date);
    let basis_time = position_basis(watch, held.position_opened_at);
    let position_quote_pending = basis_time.is_some_and(|basis| {
        quote
            .observed_at
            .is_some_and(|at| at < basis.timestamp_millis())
            || shanghai_time(basis.timestamp_millis())
                .is_some_and(|time| quote.date < time.date_naive())
    });
    let quote_trade_pending = trade_pending(quote);
    let name = if quote.unverified { None } else { quote.name }
        .filter(|name| !name.is_empty())
        .unwrap_or(text(watch, "name")?);
    if !symbol.tradable_as(kind, name) {
        let reason = "标的已变为 ST 或退市股票，已暂停扫描与推送".to_owned();
        return Ok(no_signal(
            &scan,
            ScanOutcome::Paused {
                reason: reason.clone(),
                archived: false,
            },
            reason,
        ));
    }
    let active = watch["preferredStrategy"]
        .as_str()
        .filter(|id| *id != "auto" && !id.is_empty())
        .unwrap_or(settings.global_strategy);
    let strategy = match active {
        "atr_vol_trend" => Some(Strategy::AtrVolTrend),
        "vp_mean_reversion" => Some(Strategy::VpMeanReversion),
        "asymmetric_reentry" => Some(Strategy::AsymmetricReentry),
        "balanced" | "short_term" | "swing" => None,
        _ => return Err(LedgerWriteError::Invalid("实盘策略无效")),
    };
    let atr = strategy == Some(Strategy::AtrVolTrend);
    let captured = DateTime::from_timestamp_millis(scan.captured_at)
        .ok_or(LedgerWriteError::Invalid("采集时间无效"))?
        .to_rfc3339_opts(SecondsFormat::Millis, true);
    let mut levels = json!({
        "watchId": scan.watch.id, "decisionRevision": scan.watch.revision, "scanSession": scan.session,
        "scanStartedAt": scan.started_at, "quoteDate": quote.date.to_string(), "quoteObservedAt": quote.observed_at,
        "quotePrevClose": quote.previous_close, "quoteUnverified": quote.unverified, "quoteTradePending": quote_trade_pending,
        "positionQuotePending": position_quote_pending, "marketHistoryRevision": scan.history.revision,
        "marketHistoryLastDate": scan.history.last.map(|date| date.to_string()), "decisionSettingsKey": scan.decision_key,
        "verificationRequired": scan.verification_required, "positionStatus": watch["positionStatus"],
        "activeStrategy": active, "sellableShares": available.shares,
        "styleBenchmarkConfig": atr.then(|| watch["benchmarkCode"].as_str().unwrap_or("auto")),
        "effectiveStyleBenchmarkCode": scan.analysis.style_benchmark, "styleBenchmarkHistoryRevision": scan.analysis.style_revision,
        "styleBenchmarkLastDate": scan.analysis.style_last.map(|date| date.to_string())
    });
    let volume_conflict = evidence.history(provider_code)?.is_some_and(|history| {
        scan.history.last.is_some()
            && history.last_volume_conflict
            && history.last_date.as_deref() == levels["marketHistoryLastDate"].as_str()
    });
    let price_pause = local_pause(
        &scan,
        &dependencies,
        provider_code,
        holding && atr,
        quote_trade_pending,
        position_quote_pending,
    )?;
    let mut local_pause = if price_pause.is_empty() && volume_conflict {
        format!("{} 日 K 成交证据冲突，待核验", scan.history.last.unwrap())
    } else {
        price_pause.clone()
    };
    let previous = evidence.scan_snapshot(target)?;
    if let Some(previous) = previous.as_ref() {
        if !accept_observation(&scan, &levels, previous, &dependencies, now, &local_pause)? {
            if !local_pause.is_empty() {
                return Ok(no_signal(
                    &scan,
                    ScanOutcome::Paused {
                        reason: local_pause.clone(),
                        archived: false,
                    },
                    local_pause,
                ));
            }
            return Ok((
                ScanOutcome::Retained(previous.clone()),
                TargetScanWrite::default(),
            ));
        }
    }
    if !quote.unverified && !quote_current(quote, now, settings) {
        return Ok(no_signal(&scan, ScanOutcome::Expired, QUOTE_EXPIRED.into()));
    }
    if local_pause.is_empty() {
        require_history(&scan, &dependencies, provider_code, &levels)?;
    }
    let auxiliary_pause = if dependencies_current(&scan.quote_dependencies, now, settings) {
        ""
    } else {
        AUXILIARY_PAUSED
    };
    let initial_market = if atr && holding {
        None
    } else {
        Some(market_input(&dependencies, &scan, now)?)
    };
    let market_ready =
        initial_market.as_ref().is_none_or(Result::is_ok) && auxiliary_pause.is_empty();
    let protected =
        if holding && price_pause.is_empty() && (atr || (market_ready && !volume_conflict)) {
            protection::evaluate(
                evidence,
                &scan,
                settings,
                &held.symbol,
                atr,
                volume_conflict,
                now,
            )?
        } else {
            protection::Protection::default()
        };
    if let Some(reason) = &protected.pause {
        local_pause.clone_from(reason);
    }
    let chandelier_gap = protection::gap_reason(&protected);
    let independent_exit = atr
        && holding
        && !available.blocked
        && local_pause.is_empty()
        && scan.history.last == Some(quote.date)
        && through == quote.date
        && protected
            .chandelier
            .as_ref()
            .is_some_and(|state| state.triggered);
    let exit_advice = protected
        .chandelier
        .as_ref()
        .filter(|_| independent_exit)
        .map(protection::exit_advice);
    let style_ready = atr && available_style(&dependencies, &symbol, &levels)?;
    if !style_ready {
        levels["effectiveStyleBenchmarkCode"] = Value::Null;
        levels["styleBenchmarkHistoryRevision"] = Value::Null;
        levels["styleBenchmarkLastDate"] = Value::Null;
    }
    let style_pause = if atr && !independent_exit && !style_ready {
        STYLE_PAUSED
    } else {
        ""
    };
    let market = match initial_market {
        Some(market) => market,
        None if independent_exit => Ok(None),
        None => market_input(&dependencies, &scan, now)?,
    };
    let market_pause = market
        .as_ref()
        .err()
        .map(String::as_str)
        .unwrap_or(auxiliary_pause);
    let data_pause = first_reason(&[
        &local_pause,
        chandelier_gap.as_deref().unwrap_or(""),
        if independent_exit {
            ""
        } else {
            first_reason(&[market_pause, style_pause])
        },
    ])
    .to_owned();
    let market = market
        .as_ref()
        .ok()
        .and_then(Option::as_ref)
        .filter(|_| market_pause.is_empty() && !independent_exit);
    let daily_bars = if scan.history.aligned {
        scan.analysis.daily_bars
    } else {
        &[]
    };
    let daily_dates: Vec<_> = daily_bars.iter().map(|bar| bar.date).collect();
    let benchmark = if market.is_some() {
        scan.analysis.benchmark_bars
    } else {
        &[]
    };
    let short_quote = ShortQuote {
        date: quote.date,
        price: quote.price,
        open: quote.open,
        high: quote.high,
        low: quote.low,
        previous: quote.previous_close,
        pct_change: quote.change,
        volume_ratio: quote.volume_ratio,
    };
    let short = analyze_target(
        daily_bars,
        benchmark,
        &short_quote,
        settings.inputs.calendar,
    );
    let factors = target_factors(FactorInput {
        bars: daily_bars,
        kind,
        price: quote.price,
        change_pct: quote.change,
        main_inflow: quote.main_inflow,
        main_ratio: quote.main_ratio,
        reported_volume_ratio: quote.volume_ratio,
        dynamic_pe: quote.dynamic_pe,
        announcement_titles: scan.analysis.announcements,
        captured_at: scan.captured_at,
        quote_date: quote.date,
        short_term: short.score,
    });
    let strategy_ready = local_pause.is_empty()
        && market_pause.is_empty()
        && style_pause.is_empty()
        && !independent_exit
        && scan.analysis.strategy_bars.len() > 60;
    let strategy_dates: Vec<_> = scan
        .analysis
        .strategy_bars
        .iter()
        .map(|bar| bar.date)
        .collect();
    let strategy_factors = (strategy_ready && strategy.is_some()).then(|| {
        let bars = scan.analysis.strategy_bars;
        prepare_factors(
            bars[bars.len().saturating_sub(120)..].to_vec(),
            scan.analysis.benchmark_bars,
            if atr { scan.analysis.style_bars } else { None },
        )
    });
    let context = strategy_position(
        watch,
        &held,
        daily_bars,
        strategy_factors
            .as_ref()
            .map_or(&[], |factors| &factors.sub_bars),
        protected
            .risk
            .as_ref()
            .and_then(|risk| risk.unrealized)
            .unwrap_or_default(),
        local_pause.is_empty(),
    );
    let scored = score_target(
        active,
        LiveTargetInput {
            watch,
            strategy,
            factors: strategy_factors.as_ref(),
            position: context,
            strategy_dates: &strategy_dates,
            aligned_daily_dates: scan.history.aligned.then_some(&daily_dates),
            position_calendar: scan.analysis.position_calendar,
            market_history_through: scan.history.last,
        },
        factors,
        &ScoringContext {
            market_score: market.as_ref().and_then(|market| market.score),
            market_change: market.as_ref().and_then(|market| market.change),
            price: quote.price,
            change: quote.change,
            aligned: scan.history.aligned,
            position_quote_pending,
            sell_locked: available.blocked,
            chandelier_exit: independent_exit,
            strategy_ready,
            paused: !data_pause.is_empty(),
            dynamic_stop: local_pause.is_empty()
                && protected
                    .risk
                    .as_ref()
                    .and_then(|risk| risk.unrealized)
                    .zip(watch["costPrice"].as_f64())
                    .is_some_and(|(unrealized, cost)| {
                        dynamic_stop(scan.analysis.strategy_bars, cost, unrealized)
                    }),
            trailing_stop: local_pause.is_empty()
                && protected
                    .risk
                    .as_ref()
                    .and_then(|risk| risk.trailing)
                    .zip(quote.price)
                    .is_some_and(|(stop, price)| price <= stop),
            profit_advice: protected.risk.as_ref().map_or(ProfitAdvice::None, |risk| {
                short_risk::profit_advice(risk, &short)
            }),
            reentry: if local_pause.is_empty() && watch["positionStatus"] == "sold_watch" {
                short_risk::reentry(watch, &short, daily_bars, quote.price)
            } else {
                Reentry::None
            },
        },
        settings.thresholds,
    );
    let recorded_at = clock();
    if !quote.unverified && !quote_current(quote, recorded_at, settings) {
        return Ok(no_signal(&scan, ScanOutcome::Expired, QUOTE_EXPIRED.into()));
    }
    let flow_expired = auxiliary_pause.is_empty()
        && !dependencies_current(&scan.quote_dependencies, recorded_at, settings);
    if !independent_exit
        && (flow_expired
            || market
                .is_some_and(|market| !dependencies_current(&market.quotes, recorded_at, settings)))
    {
        let reason = if flow_expired {
            AUXILIARY_PAUSED
        } else {
            "大盘评分依赖的行情已过期或未核验，请重新扫盘"
        };
        return Ok(no_signal(
            &scan,
            ScanOutcome::Paused {
                reason: reason.into(),
                archived: false,
            },
            reason.into(),
        ));
    }
    if settings.inputs.calendar.latest_completed_date(recorded_at) != Some(through) {
        let reason = "日 K 定稿日期在评分期间推进，请重新扫描".to_owned();
        return Ok(no_signal(
            &scan,
            ScanOutcome::Paused {
                reason: reason.clone(),
                archived: false,
            },
            reason,
        ));
    }
    levels["dataPausedReason"] = json!(data_pause);
    levels["positionAdvice"] = json!(if !data_pause.is_empty() {
        &data_pause
    } else {
        exit_advice.as_deref().unwrap_or("")
    });
    levels["costPrice"] = watch["costPrice"].clone();
    levels["lastSellPrice"] = watch["lastSellPrice"].clone();
    levels["peakPrice"] = json!(protected.risk.as_ref().and_then(|risk| risk.peak));
    levels["maxGainPct"] = json!(
        protected
            .risk
            .as_ref()
            .and_then(|risk| risk.max_gain)
            .map(percent)
    );
    levels["profitPct"] = json!(
        protected
            .risk
            .as_ref()
            .and_then(|risk| risk.unrealized)
            .map(percent)
    );
    levels["trailingStopPrice"] = json!(
        protected
            .risk
            .as_ref()
            .filter(|_| !atr)
            .and_then(|risk| risk.trailing)
    );
    levels["chandelierStop"] = protected
        .chandelier
        .as_ref()
        .map_or(Value::Null, chandelier_level);
    levels["symbol"] = json!({"code": symbol.code(), "market": symbol.market().name()});
    let mut decision_dependencies = Vec::new();
    if independent_exit {
        levels["decisionBasis"] = json!("chandelier_exit");
    } else {
        decision_dependencies.extend(scan.quote_dependencies.iter().cloned());
        if let Some(market) = market {
            levels["benchmarkHistoryRevision"] = market.levels["marketHistoryRevision"].clone();
            levels["benchmarkHistoryLastDate"] = market.levels["marketHistoryLastDate"].clone();
            decision_dependencies.extend(market.quotes.iter().cloned());
        }
    }
    if data_pause.is_empty()
        || protected.write.peak.is_some()
        || protected.write.checkpoint.is_some()
    {
        let through = settings
            .inputs
            .calendar
            .latest_completed_date(recorded_at)
            .ok_or(LedgerWriteError::HistoryChanged)?;
        let at_write = HistoryDependencies {
            through,
            ..dependencies
        };
        require_history(&scan, &at_write, provider_code, &levels)?;
        let market_current = market.is_none_or(|market| {
            stored_quote_current(
                &market.levels,
                market.price,
                recorded_at,
                settings.inputs.calendar,
            )
        });
        if data_pause.is_empty()
            && !independent_exit
            && (!market_current
                || !dependencies_current(&decision_dependencies, recorded_at, settings))
        {
            return Ok(no_signal(
                &scan,
                ScanOutcome::Expired,
                AUXILIARY_PAUSED.into(),
            ));
        }
    }
    levels["quoteDependencies"] = json!(decision_dependencies);
    let market_review = market.map(|market| {
        let mut review =
            json!({ "score": market.score, "quoteObservedAt": market.levels["quoteObservedAt"] });
        if let Some(action) = &market.action {
            review["action"] = json!(action);
        }
        review
    });
    let mut review = json!({ "market": market_review });
    if !independent_exit {
        review["volumeRatio"] = json!(factors.volume_ratio);
        if let Some(turnover) = quote.turnover_rate {
            review["turnoverRate"] = json!(turnover);
        }
    }
    levels["reviewEvidence"] = review;
    let target_pause = first_reason(&[
        &local_pause,
        chandelier_gap.as_deref().unwrap_or(""),
        if independent_exit {
            ""
        } else {
            first_reason(&[auxiliary_pause, style_pause])
        },
    ])
    .to_owned();
    let short_term = short_risk::into_signal(
        short,
        &held.symbol,
        &available,
        quote.date,
        settings.thresholds,
    );
    let mut signal = build_signal(&scan, scored, levels, captured, name, &symbol, short_term);
    let archive = evidence::select_archive(
        evidence,
        scan.trigger,
        previous.as_ref(),
        &mut signal,
        scan.captured_at,
    )?;
    let outcome = if data_pause.is_empty() {
        ScanOutcome::Published(Box::new(signal.clone()))
    } else {
        ScanOutcome::Paused {
            reason: data_pause,
            archived: archive,
        }
    };
    Ok((
        outcome,
        TargetScanWrite {
            signal: Some(signal),
            pause: Some(pause(&scan, target_pause)),
            protection: protected.write,
            archive,
        },
    ))
}

fn text<'a>(watch: &'a LedgerRow, field: &str) -> Result<&'a str, LedgerWriteError> {
    watch[field]
        .as_str()
        .ok_or(LedgerWriteError::Invalid("自选标的字段不完整"))
}

fn ledger_position(watch: &LedgerRow, kind: Kind) -> Result<Position, LedgerWriteError> {
    let shares = |field: &str| {
        let value = &watch[field];
        if value.is_null() {
            return Ok(None);
        }
        crate::position::integer(value, 0, 1_000_000_000)
            .map(|shares| Some(shares as u64))
            .ok_or(LedgerWriteError::Invalid("账本股数无效"))
    };
    Ok(Position {
        symbol: Symbol {
            code: text(watch, "code")?.into(),
            market: text(watch, "market")?.into(),
            kind,
        },
        position_status: text(watch, "positionStatus")?.into(),
        position_opened_at: watch["positionOpenedAt"]
            .as_str()
            .and_then(parse_ledger_time),
        holding_shares: shares("holdingShares")?,
        locked_shares: shares("lockedShares")?,
        locked_shares_date: watch["lockedSharesDate"]
            .as_str()
            .and_then(crate::position::bar_date),
    })
}

fn position_basis(
    watch: &LedgerRow,
    opened: Option<DateTime<chrono::FixedOffset>>,
) -> Option<DateTime<chrono::FixedOffset>> {
    match watch["positionStatus"].as_str()? {
        "holding" => watch["positionBasisAt"]
            .as_str()
            .and_then(parse_ledger_time)
            .or(opened),
        "sold_watch" => watch["lastSellAt"].as_str().and_then(parse_ledger_time),
        _ => None,
    }
}

fn strategy_position(
    watch: &LedgerRow,
    position: &Position,
    daily: &[DailyBar],
    strategy: &[DailyBar],
    unrealized: f64,
    basis_ready: bool,
) -> PositionContext {
    let holding = position.position_status == "holding";
    let session_date = |time: DateTime<chrono::FixedOffset>| {
        shanghai_time(time.timestamp_millis()).map(|time| time.date_naive())
    };
    let opened = position.position_opened_at.and_then(session_date);
    let sale = watch["lastSellAt"]
        .as_str()
        .and_then(parse_ledger_time)
        .and_then(session_date);
    PositionContext {
        holding,
        hold_days: if holding {
            opened.map_or(2, |date| {
                strategy.iter().filter(|bar| bar.date > date).count()
            })
        } else {
            0
        },
        unrealized,
        trimmed_once: truthy(&watch["trimmedOnce"]),
        last_sell_price: if basis_ready {
            watch["lastSellPrice"].as_f64().unwrap_or_default()
        } else {
            0.0
        },
        bars_since_sell: if position.position_status == "sold_watch" {
            sale.map_or(1, |date| daily.iter().filter(|bar| bar.date > date).count())
        } else {
            999
        },
    }
}

fn quote_current(quote: &ScanQuote<'_>, now: i64, settings: &ScanSettings<'_>) -> bool {
    !quote.unverified
        && quote
            .price
            .zip(quote.observed_at)
            .is_some_and(|(price, at)| {
                quote_observation_current(price, quote.date, at, now, settings.inputs.calendar)
            })
}

fn trade_pending(quote: &ScanQuote<'_>) -> bool {
    quote.volume == Some(0.0)
        || quote
            .observed_at
            .and_then(shanghai_time)
            .is_some_and(|time| {
                let minute = time.hour() * 60 + time.minute();
                (555..565).contains(&minute) || (897..900).contains(&minute)
            })
}

fn local_pause(
    scan: &TargetScan<'_>,
    dependencies: &HistoryDependencies<'_, '_, '_>,
    symbol: &str,
    check_dispute: bool,
    trade_pending: bool,
    position_pending: bool,
) -> Result<String, LedgerWriteError> {
    let history = &scan.history;
    let reason = if scan.quote.unverified {
        "无法核验当日标的报价"
    } else if trade_pending {
        "当前报价等待成交确认"
    } else if position_pending {
        "等待持仓登记后的有效报价"
    } else if let Some(reason) = history.daily_error.filter(|reason| !reason.is_empty()) {
        reason
    } else if !history.aligned {
        "日 K 暂无可核验的数据"
    } else {
        history.valuation_pause.unwrap_or_default()
    };
    if !reason.is_empty() {
        return Ok(reason.into());
    }
    if check_dispute {
        if let Some(date) = dependencies.chandelier_dispute(symbol)? {
            return Ok(format!("{date} 日 K 价格待核验，已暂停吊灯保护线"));
        }
    }
    Ok(if history.position_basis_unverified {
        "持仓起点之后的历史价格口径不连续或缺少行情".into()
    } else {
        String::new()
    })
}

fn require_history(
    scan: &TargetScan<'_>,
    deps: &HistoryDependencies<'_, '_, '_>,
    symbol: &str,
    levels: &Value,
) -> Result<(), LedgerWriteError> {
    if scan.history.domain != deps.settings.source_domain {
        return Err(LedgerWriteError::HistoryChanged);
    }
    deps.accept_signal(symbol, levels).map_err(history_error)
}

fn history_error(error: LedgerWriteError) -> LedgerWriteError {
    match error {
        LedgerWriteError::PrefillExpired => LedgerWriteError::HistoryChanged,
        other => other,
    }
}

fn available_style(
    deps: &HistoryDependencies<'_, '_, '_>,
    symbol: &Instrument,
    levels: &Value,
) -> Result<bool, LedgerWriteError> {
    match deps.accept_style(symbol, levels) {
        Ok(()) => Ok(true),
        Err(LedgerWriteError::PrefillExpired) => Ok(false),
        Err(error) => Err(error),
    }
}

fn first_reason<'a>(reasons: &[&'a str]) -> &'a str {
    reasons
        .iter()
        .copied()
        .find(|reason| !reason.is_empty())
        .unwrap_or("")
}

fn chandelier_level(state: &LiveChandelier) -> Value {
    json!({
        "status": state.status, "isStopLoss": state.triggered && state.is_stop_loss,
        "stopInitPrice": state.stop_init_price, "stopEffectivePrice": state.stop_effective_price,
        "stopStage": state.stop_stage, "breakevenPrice": state.breakeven_price,
        "chandelierPrice": state.chandelier_price, "stopLastFinalizedDate": state.stop_last_finalized_date,
        "gapDetectedAt": state.gap_detected_at, "gapReason": state.gap_reason, "estimatedNote": state.estimated_note
    })
}

fn pause(scan: &TargetScan<'_>, reason: String) -> TargetScanPause {
    TargetScanPause {
        reason,
        started_at: scan.started_at,
        verification_required: scan.verification_required,
    }
}

fn no_signal(
    scan: &TargetScan<'_>,
    outcome: ScanOutcome,
    reason: String,
) -> (ScanOutcome, TargetScanWrite) {
    (
        outcome,
        TargetScanWrite {
            signal: None,
            pause: Some(pause(scan, reason)),
            ..Default::default()
        },
    )
}

fn build_signal(
    scan: &TargetScan<'_>,
    scored: crate::scoring::ScoredTarget,
    levels: Value,
    captured_at: String,
    name: &str,
    instrument: &Instrument,
    short_term: Value,
) -> SignalWrite {
    let exit = levels["decisionBasis"] == "chandelier_exit";
    let data_pause = levels["dataPausedReason"].as_str().unwrap_or_default();
    let mut reasons = scan.analysis.reasons.clone();
    let mut risks = scan.analysis.risks.clone();
    if let Some(reason) = scored.strategy_reason {
        reasons.insert(0, reason);
    }
    if reasons.is_empty() {
        reasons.push("各维度指标表现中性，建议耐心等待明确突破或回踩信号".into());
    }
    if scored.cooling {
        risks.insert(0, COOLDOWN_RISK.into());
    }
    if exit {
        risks.clear();
        reasons = vec![
            levels["positionAdvice"]
                .as_str()
                .unwrap_or("定稿收盘触发吊灯保护线")
                .into(),
        ];
    }
    let mut short_term = Some(short_term);
    if exit {
        short_term = None;
    }
    if !data_pause.is_empty() {
        if !risks.iter().any(|risk| risk.contains(data_pause)) {
            risks.insert(0, format!("{data_pause}，已暂停实时决策"));
        }
        if let Some(Value::Object(short)) = short_term.as_mut() {
            short.insert("action".into(), json!(Action::Hold.name()));
            short.insert("actionLabel".into(), json!(Action::Hold.label()));
            short.insert(
                "t0Hint".into(),
                json!({"action":"wait","label":"已暂停做 T 判断","reason":data_pause}),
            );
        }
    }
    SignalWrite {
        id: scan.id.into(),
        target_key: instrument.secid(),
        target_name: format!("{name} ({})", instrument.code()),
        target_kind: if instrument.kind() == Kind::Etf {
            "etf".into()
        } else {
            "stock".into()
        },
        captured_at,
        price: scan.quote.price,
        pct_change: Some(scan.quote.change.unwrap_or(0.0)),
        action: scored.action.name().into(),
        action_label: if exit {
            "吊灯保护线触发卖出".into()
        } else {
            scored.action.label().into()
        },
        score: scored.score,
        confidence: scored.confidence,
        dimensions: scored.dimensions,
        reasons,
        risks,
        levels: levels.as_object().cloned().unwrap_or_else(Map::new),
        short_term,
    }
}
