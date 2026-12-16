//! 日线回测、18-ETF 轮动回测、日 K 重建与策略绑定 HMAC 凭证。

use crate::session::{matches as ct_matches, token};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::NaiveDate;
use finsoft_core::{
    calendar::TradingCalendar,
    costs::TradingCosts,
    daily::{DailyInput, compare},
    exchange::{DailyBar, Kind},
    replay::ReplayEvidence,
    rotation::{Etf, EtfHistory, RotationInput, Segment, run as run_rotation},
    strategy::Strategy,
};
use finsoft_engine::{config::Config, prefill::style_benchmark, scan::load_shadow_checkpoint};
use finsoft_market::{Collector, Instrument};
use finsoft_storage::{LedgerWriter, SHADOW_HISTORY_DOMAIN, ShadowHistoryBase, ShadowMarketWindow};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const BACKTEST_WARMUP: usize = 60;
const MIN_BACKTEST_BARS: usize = 75;

pub(crate) const ROTATION_POOL: [(&str, &str, &str); 18] = [
    ("510300", "沪深300ETF", "2012-05-28"),
    ("159915", "创业板ETF", "2011-12-09"),
    ("588000", "科创50ETF", "2020-11-16"),
    ("512100", "中证1000ETF", "2016-11-04"),
    ("515050", "通信ETF", "2019-10-16"),
    ("512480", "半导体ETF", "2019-06-12"),
    ("512720", "计算机ETF", "2019-08-16"),
    ("159869", "游戏ETF", "2021-03-05"),
    ("515030", "新能源车ETF", "2020-03-04"),
    ("515790", "光伏ETF", "2020-12-18"),
    ("512660", "军工ETF", "2016-08-08"),
    ("512010", "医药ETF", "2013-10-28"),
    ("159928", "消费ETF", "2013-09-16"),
    ("512880", "证券ETF", "2016-08-08"),
    ("512800", "银行ETF", "2017-08-03"),
    ("510880", "红利ETF", "2007-01-18"),
    ("518880", "黄金ETF(T+0)", "2013-07-29"),
    ("515220", "煤炭ETF", "2020-03-02"),
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoredHistory {
    #[serde(default)]
    pub raw: Vec<DailyBar>,
    #[serde(default)]
    pub adjusted: Vec<DailyBar>,
    #[serde(default)]
    pub price_revision: i64,
    #[serde(default)]
    pub finalized_vendors: Vec<String>,
}

/// 纯 SHA-256 RFC 2104 HMAC，签发与 Node 语义一致的策略绑定凭证。
pub(crate) fn sign_binding_token(
    key: &[u8; 32],
    secid: &str,
    kind: &str,
    version: &str,
    run_id: &str,
    strategy: &str,
) -> String {
    let payload = json!([secid, kind, version, run_id, strategy]).to_string();
    let digest = hmac_sha256(key, payload.as_bytes());
    URL_SAFE_NO_PAD.encode(digest)
}

pub(crate) fn verify_binding_token(
    key: &[u8; 32],
    presented: &str,
    secid: &str,
    kind: &str,
    version: &str,
    run_id: &str,
    strategy: &str,
) -> bool {
    let expected = sign_binding_token(key, secid, kind, version, run_id, strategy);
    ct_matches(presented, &expected)
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut block = [0u8; 64];
    if key.len() > 64 {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut ipad = [0x36u8; 64];
    let mut opad = [0x5cu8; 64];
    for i in 0..64 {
        ipad[i] ^= block[i];
        opad[i] ^= block[i];
    }
    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_hash = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    outer.finalize().into()
}

pub(crate) fn history_version_token(
    ledger: &LedgerWriter,
    symbol_code: &str,
    required_date: NaiveDate,
) -> Option<String> {
    let raw_json = ledger.read_shadow_history_json(symbol_code).ok()??;
    let parsed: StoredHistory = serde_json::from_str(&raw_json).ok()?;
    let last = parsed.raw.last()?.date;
    let first = parsed.raw.first()?.date;
    if last < required_date || parsed.raw.len() < MIN_BACKTEST_BARS || parsed.finalized_vendors.len() < 2
    {
        return None;
    }
    Some(format!(
        "{SHADOW_HISTORY_DOMAIN}:{symbol_code}:{}:{first}:{last}:{}",
        parsed.price_revision,
        parsed.raw.len()
    ))
}

pub(crate) fn style_history_version_token(
    ledger: &LedgerWriter,
    instrument: &Instrument,
    benchmark_cfg: &str,
    required_date: NaiveDate,
) -> Option<String> {
    let base = history_version_token(ledger, &instrument.provider_code(), required_date)?;
    let bench_code = style_benchmark(instrument, benchmark_cfg);
    let bench_ver = history_version_token(ledger, bench_code, required_date)
        .or_else(|| (bench_code == "sh000688").then(|| history_version_token(ledger, "sh000852", required_date)).flatten())?;
    Some(format!("{base}|{benchmark_cfg}|{bench_ver}"))
}

pub(crate) fn load_stored_history(ledger: &LedgerWriter, code: &str) -> Option<StoredHistory> {
    let raw_json = ledger.read_shadow_history_json(code).ok()??;
    serde_json::from_str(&raw_json).ok()
}

/// 优先读取账本中已核验且覆盖足够长度的影子历史，不足时再向原生采集器补抓并落库。
pub(crate) async fn ensure_history(
    ledger: &mut LedgerWriter,
    collector: &Collector,
    calendar: &TradingCalendar,
    instrument: &Instrument,
    limit: usize,
    required_date: NaiveDate,
    force_refresh: bool,
) -> Result<(StoredHistory, bool), String> {
    let code = instrument.provider_code();
    if !force_refresh
        && let Some(cached) = load_stored_history(ledger, &code)
        && cached.raw.len() >= limit.min(660)
        && cached.raw.last().is_some_and(|bar| bar.date >= required_date)
        && cached.finalized_vendors.len() >= 2
    {
        return Ok((cached, false));
    }
    let clamped = limit.clamp(2, 660);
    let fallback = clamped.min(260);
    let prior = load_shadow_checkpoint(ledger, instrument, clamped)
        .ok()
        .flatten();
    let fetched = collector
        .observe_with_fallback(instrument.clone(), clamped, fallback, prior.as_ref())
        .await
        .map_err(|e| e.to_string())?;
    let Some(hist) = fetched.observation.history.as_ref() else {
        if let Some(cached) = load_stored_history(ledger, &code)
            && cached.raw.last().is_some_and(|bar| bar.date >= required_date)
        {
            return Ok((cached, true));
        }
        return Err(format!("未能取得 {code} 覆盖至 {required_date} 的双源定稿日 K"));
    };
    let vendors: Vec<String> = hist
        .final_proof
        .iter()
        .map(|v| format!("{v:?}").to_ascii_lowercase())
        .collect();
    let calendar_dates = hist
        .raw
        .first()
        .zip(hist.raw.last())
        .map(|(a, b)| calendar.expected_dates(a.date, b.date))
        .unwrap_or_default();
    let target = instrument.secid();
    let base = fetched
        .observation
        .history_base
        .as_ref()
        .filter(|b| b.instrument == code)
        .and_then(|b| {
            i64::try_from(b.price_revision).ok().map(|revision| ShadowHistoryBase {
                revision,
                first: b.first_date,
                last: b.finalized_through,
            })
        });
    let revision_dates: Vec<NaiveDate> = hist
        .revision
        .raw_dates
        .iter()
        .chain(&hist.revision.adjusted_dates)
        .chain(&hist.revision.removed_closed_dates)
        .copied()
        .collect();
    let resolved_raw: Vec<NaiveDate> = fetched
        .observation
        .verified_disputes
        .raw_dates
        .iter()
        .copied()
        .collect();
    let resolved_adjusted: Vec<NaiveDate> = fetched
        .observation
        .verified_disputes
        .adjusted_dates
        .iter()
        .copied()
        .collect();
    let window = ShadowMarketWindow {
        symbol: &code,
        target: &target,
        revision: hist.price_revision as i64,
        raw: &hist.raw,
        adjusted: &hist.adjusted,
        vendors: vendors.clone(),
        base,
        revision_dates,
        calendar_dates: &calendar_dates,
        resolved_raw,
        resolved_adjusted,
    };
    let _ = ledger.publish_shadow_aux_history(&window);
    Ok((
        StoredHistory {
            raw: hist.raw.clone(),
            adjusted: hist.adjusted.clone(),
            price_revision: hist.price_revision as i64,
            finalized_vendors: vendors,
        },
        fetched.archive_limited,
    ))
}

pub(crate) async fn execute_daily_backtest(
    ledger: &mut LedgerWriter,
    collector: &Collector,
    cfg: &Config,
    binding_key: &[u8; 32],
    body: &Value,
    now_ms: i64,
) -> Result<Value, (u16, &'static str, String)> {
    if let Some(tf) = body.get("timeframe").and_then(Value::as_str)
        && tf != "day"
    {
        return Err((400, "invalid_request", "当前版本仅支持日 K 回测".into()));
    }
    let code_str = body
        .get("code")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or((400, "invalid_input", "请提供证券代码".into()))?;
    let instrument: Instrument = code_str
        .parse()
        .map_err(|_| (400, "invalid_input", "证券代码格式无效".into()))?;
    let days = body
        .get("days")
        .and_then(Value::as_u64)
        .unwrap_or(300) as usize;
    if !(90..=550).contains(&days) {
        return Err((400, "invalid_input", "回测周期须在 90 至 550 个交易日之间".into()));
    }
    let initial_capital = body
        .get("initialCapital")
        .and_then(Value::as_f64)
        .unwrap_or(100_000.0);
    if !initial_capital.is_finite() || !(10_000.0..=1e8).contains(&initial_capital) {
        return Err((400, "invalid_input", "初始资金须在 10,000 至 100,000,000 之间".into()));
    }
    let scan = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
    let defaults = scan.inputs.costs;
    let costs = TradingCosts {
        commission_rate: body
            .get("commissionRate")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=0.01).contains(v))
            .unwrap_or(defaults.commission_rate),
        min_commission: body
            .get("minCommission")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=50.0).contains(v))
            .unwrap_or(defaults.min_commission),
        slippage_rate: body
            .get("slippageRate")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=0.03).contains(v))
            .unwrap_or(defaults.slippage_rate),
    };
    let include_chart = body.get("includeChart").and_then(Value::as_bool) == Some(true);
    let benchmark_cfg = body
        .get("benchmarkCode")
        .and_then(Value::as_str)
        .unwrap_or("auto");
    let calendar = scan.inputs.calendar;
    let required_date = calendar
        .latest_completed_date(now_ms)
        .ok_or((500, "internal", "无法确定最新定稿交易日".into()))?;
    let target_len = (days + BACKTEST_WARMUP).min(660);

    let (sym_hist, archive_limited) =
        ensure_history(ledger, collector, calendar, &instrument, target_len, required_date, false)
            .await
            .map_err(|msg| (502, "data_unavailable", msg))?;
    let sh_inst: Instrument = "sh000001".parse().unwrap();
    let (sh_hist, bench_limited) =
        ensure_history(ledger, collector, calendar, &sh_inst, target_len, required_date, false)
            .await
            .map_err(|msg| (502, "data_unavailable", msg))?;

    let style_code = style_benchmark(&instrument, benchmark_cfg);
    let style_bars = if style_code == "sh000001" {
        Some(sh_hist.raw.clone())
    } else if let Ok(style_inst) = style_code.parse::<Instrument>() {
        ensure_history(ledger, collector, calendar, &style_inst, target_len, required_date, false)
            .await
            .ok()
            .map(|(h, _)| h.raw)
    } else {
        None
    };

    let bars_slice = tail_slice(&sym_hist.adjusted, target_len);
    let raw_slice = tail_slice(&sym_hist.raw, target_len);
    let holidays = parse_holiday_dates(cfg);
    let comparison = compare(DailyInput {
        symbol: instrument.exchange_symbol(),
        bars: bars_slice.clone(),
        raw_bars: Some(raw_slice.clone()),
        history_evidence: ReplayEvidence {
            market_daily_bars: sh_hist.raw.clone(),
            style_market_daily_bars: style_bars,
            holidays: holidays.clone(),
            ..Default::default()
        },
        initial_capital,
        costs,
    })
    .map_err(|msg| (400, "invalid_input", format!("回测执行失败：{msg}")))?;

    let hist_ver = history_version_token(ledger, &instrument.provider_code(), required_date);
    let style_ver = style_history_version_token(ledger, &instrument, benchmark_cfg, required_date);
    let can_bind = hist_ver.is_some()
        && !archive_limited
        && !bench_limited
        && comparison.period.trading_days == days
        && comparison.period.end_date == required_date
        && comparison.coverage.can_compare;
    let binding_run_id = can_bind.then(|| token().unwrap_or_else(|_| "run".into()));
    let kind_str = match instrument.kind() {
        Kind::Stock => "stock",
        Kind::Etf => "etf",
        Kind::Index => "index",
    };
    let snapshot_version = URL_SAFE_NO_PAD.encode(Sha256::digest(
        json!([
            days,
            comparison.period.start_date,
            comparison.period.end_date,
            instrument.secid(),
            hist_ver,
            benchmark_cfg,
            initial_capital,
            costs.commission_rate,
            costs.min_commission,
            costs.slippage_rate
        ])
        .to_string()
        .as_bytes(),
    ));
    let mut results = Vec::new();
    for trace in &comparison.strategies {
        let mut item = serde_json::to_value(trace).unwrap_or_default();
        let sid = strategy_id(trace.strategy_id);
        if let Some(obj) = item.as_object_mut() {
            obj.insert("strategyId".into(), json!(sid));
            if let (true, Some(run_id)) = (can_bind, binding_run_id.as_deref()) {
                let ver = if trace.strategy_id == Strategy::AtrVolTrend {
                    style_ver.as_deref()
                } else {
                    hist_ver.as_deref()
                };
                if let Some(v) = ver {
                    let tok = sign_binding_token(
                        binding_key,
                        &instrument.secid(),
                        kind_str,
                        v,
                        run_id,
                        sid,
                    );
                    obj.insert("bindingToken".into(), json!(tok));
                    if trace.strategy_id == Strategy::AtrVolTrend {
                        obj.insert("styleHistoryVersion".into(), json!(v));
                    }
                }
            }
        }
        results.push(item);
    }
    let chart = include_chart.then(|| {
        json!({
            "candles": bars_slice.iter().map(|b| json!({
                "time": b.date, "open": b.open, "high": b.high, "low": b.low, "close": b.close, "volume": b.volume
            })).collect::<Vec<_>>()
        })
    });
    let watch = ledger.watch_by_secid(&instrument.secid()).ok().flatten();
    let watch_id = watch
        .as_ref()
        .and_then(|row| row.get("id").and_then(Value::as_str))
        .map(str::to_owned);
    let display_name = watch
        .as_ref()
        .and_then(|row| row.get("name").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| instrument.code());
    Ok(json!({
        "timeframe": "day",
        "timeframeLabel": "日K（长期宏观）",
        "watchId": watch_id,
        "name": display_name,
        "symbol": {
            "code": instrument.code(),
            "market": instrument.market().name(),
            "secid": instrument.secid(),
            "tencentCode": instrument.provider_code(),
            "kind": kind_str
        },
        "tradingCosts": {
            "initialCapital": initial_capital,
            "commissionRate": costs.commission_rate,
            "minCommission": costs.min_commission,
            "slippageRate": costs.slippage_rate
        },
        "period": comparison.period,
        "bestStrategyId": comparison.best_strategy_id.map(strategy_id),
        "historyCoverage": comparison.coverage,
        "historyVersion": if can_bind { hist_ver } else { None },
        "styleHistoryVersion": if can_bind { style_ver } else { None },
        "snapshotVersion": snapshot_version,
        "canBind": can_bind,
        "bindingRunId": binding_run_id,
        "results": results,
        "chart": chart
    }))
}

pub(crate) async fn execute_rotation_backtest(
    ledger: &mut LedgerWriter,
    collector: &Collector,
    cfg: &Config,
    body: &Value,
    now_ms: i64,
) -> Result<Value, (u16, &'static str, String)> {
    let days = body.get("days").and_then(Value::as_u64).unwrap_or(300) as usize;
    if !(90..=550).contains(&days) {
        return Err((400, "invalid_input", "轮动回测周期须在 90 至 550 个交易日之间".into()));
    }
    let initial_capital = body
        .get("initialCapital")
        .and_then(Value::as_f64)
        .unwrap_or(100_000.0);
    if !initial_capital.is_finite() || !(10_000.0..=1e8).contains(&initial_capital) {
        return Err((400, "invalid_input", "初始资金须在 10,000 至 100,000,000 之间".into()));
    }
    let scan = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
    let defaults = scan.inputs.costs;
    let costs = TradingCosts {
        commission_rate: body
            .get("commissionRate")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=0.01).contains(v))
            .unwrap_or(defaults.commission_rate),
        min_commission: body
            .get("minCommission")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=50.0).contains(v))
            .unwrap_or(defaults.min_commission),
        slippage_rate: body
            .get("slippageRate")
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite() && (0.0..=0.03).contains(v))
            .unwrap_or(defaults.slippage_rate),
    };
    let calendar = scan.inputs.calendar;
    let required_date = calendar
        .latest_completed_date(now_ms)
        .ok_or((500, "internal", "无法确定最新定稿交易日".into()))?;
    let limit = (days + 80).min(660);
    let sh_inst: Instrument = "sh000001".parse().unwrap();
    let (sh_hist, _) =
        ensure_history(ledger, collector, calendar, &sh_inst, limit, required_date, false)
            .await
            .map_err(|msg| (502, "data_unavailable", msg))?;

    let mut pool = Vec::with_capacity(ROTATION_POOL.len());
    let mut etf_history_map = BTreeMap::new();
    for (code, label, listed) in ROTATION_POOL {
        let listed_date: Option<NaiveDate> = listed.parse().ok();
        pool.push(Etf {
            code: code.into(),
            label: label.into(),
            listed_date,
        });
        let prefix = if code.starts_with('5') { "sh" } else { "sz" };
        let Ok(inst) = format!("{prefix}{code}").parse::<Instrument>() else {
            continue;
        };
        if let Ok((hist, _)) =
            ensure_history(ledger, collector, calendar, &inst, limit, required_date, false).await
        {
            etf_history_map.insert(
                code.to_owned(),
                EtfHistory {
                    ok: Some(true),
                    listed_date,
                    verified_segments: vec![Segment {
                        raw: hist.raw,
                        adjusted: Some(hist.adjusted),
                    }],
                    ..Default::default()
                },
            );
        } else {
            etf_history_map.insert(
                code.to_owned(),
                EtfHistory {
                    ok: Some(false),
                    listed_date,
                    ..Default::default()
                },
            );
        }
    }
    let result = run_rotation(RotationInput {
        pool,
        etf_history_map,
        market_daily_bars: sh_hist.raw,
        holidays: parse_holiday_dates(cfg),
        initial_capital,
        days,
        rebalance_period: None,
        start_date_override: None,
        costs,
    })
    .map_err(|msg| (400, "invalid_input", format!("轮动回测失败：{msg}")))?;
    let mut out = serde_json::to_value(&result.trace).unwrap_or_default();
    if let Some(obj) = out.as_object_mut() {
        let equity_curve = obj.get("days").cloned().unwrap_or_else(|| json!([]));
        obj.insert("equityCurve".into(), equity_curve);
        obj.insert(
            "coverage".into(),
            serde_json::to_value(&result.coverage).unwrap_or_default(),
        );
        obj.insert(
            "holdingBasisBreak".into(),
            serde_json::to_value(&result.holding_basis_break).unwrap_or(Value::Null),
        );
    }
    Ok(out)
}

fn strategy_id(strategy: Strategy) -> &'static str {
    match strategy {
        Strategy::AtrVolTrend => "atr_vol_trend",
        Strategy::VpMeanReversion => "vp_mean_reversion",
        Strategy::AsymmetricReentry => "asymmetric_reentry",
    }
}

fn tail_slice(bars: &[DailyBar], limit: usize) -> Vec<DailyBar> {
    if bars.len() <= limit {
        bars.to_vec()
    } else {
        bars[bars.len() - limit..].to_vec()
    }
}

fn parse_holiday_dates(cfg: &Config) -> Vec<NaiveDate> {
    let view = serde_json::to_value(cfg.public_view()).unwrap_or_default();
    view["holidays"]
        .as_str()
        .unwrap_or("")
        .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ';' | '，' | '；'))
        .filter(|s| s.len() == 10)
        .filter_map(|s| s.parse::<NaiveDate>().ok())
        .collect()
}
