use crate::position::{
    PositionSettings, PrefillReceipt, bar_date, integer, parse_ledger_time, truthy,
};
use chrono::NaiveDate;
use finsoft_core::{calendar::TradingCalendar, exchange::Kind};
use finsoft_market::{Instrument, quote_observation_current};
use finsoft_storage::{LedgerWriteError, PositionEvidence, PositionHistory};
use serde_json::{Value, json};

/// 逐项复验实际参与价格建议的证据。请求只能引用这一笔快照，不能提交替代行情。
pub(crate) fn check(
    evidence: &PositionEvidence<'_, '_>,
    receipt: &PrefillReceipt,
    price: f64,
    settings: &PositionSettings<'_>,
    now: i64,
) -> Result<(), LedgerWriteError> {
    let watch = evidence.watch;
    let target = watch["secid"]
        .as_str()
        .ok_or(LedgerWriteError::PrefillExpired)?;
    let Some(snapshot) = evidence.latest_snapshot(target)? else {
        return Err(LedgerWriteError::PrefillExpired);
    };
    let levels: Value = serde_json::from_str(snapshot["levels"].as_str().unwrap_or(""))
        .map_err(|_| LedgerWriteError::PrefillExpired)?;
    if snapshot["signalId"] != receipt.signal_id.as_str()
        || levels["watchId"] != watch["id"]
        || levels["quoteObservedAt"].as_f64() != Some(receipt.observed_at as f64)
        || snapshot["price"].as_f64() != Some(price)
        || watch["enabled"].as_i64() != Some(1)
        || levels["decisionRevision"] != watch["decisionRevision"]
        || settings.decision_key.is_empty()
        || levels["decisionSettingsKey"] != settings.decision_key
        || !signal_quote_current(&levels, Some(price), now, settings.calendar)
        || evidence.scan_paused(
            target,
            watch["id"]
                .as_str()
                .ok_or(LedgerWriteError::PrefillExpired)?,
        )?
    {
        return Err(LedgerWriteError::PrefillExpired);
    }

    let instrument = watch["tencentCode"]
        .as_str()
        .ok_or(LedgerWriteError::PrefillExpired)?;
    let kind = match watch["kind"].as_str() {
        Some("stock") => Kind::Stock,
        Some("etf") => Kind::Etf,
        _ => return Err(LedgerWriteError::PrefillExpired),
    };
    let symbol: Instrument = instrument
        .parse()
        .map_err(|_| LedgerWriteError::PrefillExpired)?;
    if watch["code"] != symbol.code()
        || watch["market"] != symbol.market().name()
        || !symbol.tradable_as(kind, watch["name"].as_str().unwrap_or(""))
    {
        return Err(LedgerWriteError::PrefillExpired);
    }
    let through = settings
        .calendar
        .latest_completed_date(now)
        .ok_or(LedgerWriteError::PrefillExpired)?;
    let dependencies = HistoryDependencies {
        evidence,
        settings,
        through,
    };
    dependencies.accept_signal(instrument, &levels)?;
    let bound_chandelier = watch["preferredStrategy"] == "atr_vol_trend";
    let chandelier_exit = levels["decisionBasis"] == "chandelier_exit"
        && matches!(snapshot["action"].as_str(), Some("sell" | "strong_sell"));
    if !chandelier_exit
        && bound_chandelier
        && levels["styleBenchmarkConfig"].as_str().unwrap_or("auto")
            != watch["benchmarkCode"].as_str().unwrap_or("auto")
    {
        return Err(LedgerWriteError::PrefillExpired);
    }
    if levels["activeStrategy"] == "atr_vol_trend" {
        if bound_chandelier && watch["positionStatus"] == "holding" {
            dependencies.accept_chandelier_window(instrument)?;
        }
        if !chandelier_exit {
            dependencies.accept_style(&symbol, &levels)?;
        }
    }
    if let Some(market) = evidence.latest_market_payload()? {
        let signal = &market["signal"];
        if !signal.is_null() {
            let levels = &signal["levels"];
            if !signal_quote_current(levels, signal["price"].as_f64(), now, settings.calendar)
                || (levels["quoteDependencies"].is_null()
                    && !legacy_market_dependencies_current(&market, now, settings.calendar))
            {
                return Err(LedgerWriteError::PrefillExpired);
            }
            dependencies.accept_signal("sh000001", levels)?;
        }
    }
    Ok(())
}

pub(crate) fn signal_quote_current(
    levels: &Value,
    price: Option<f64>,
    now: i64,
    calendar: &TradingCalendar,
) -> bool {
    if [
        "quoteTradePending",
        "positionQuotePending",
        "dataPausedReason",
    ]
    .iter()
    .any(|key| truthy(&levels[*key]))
    {
        return false;
    }
    let mut dependencies = &levels["quoteDependencies"];
    if dependencies.is_null() {
        dependencies = &levels["marketQuoteDependencies"];
    }
    stored_quote_current(levels, price, now, calendar)
        && (dependencies.is_null()
            || dependencies.as_array().is_some_and(|items| {
                items
                    .iter()
                    .all(|item| stored_quote_current(item, item["price"].as_f64(), now, calendar))
            }))
}

pub(crate) fn stored_quote_current(
    quote: &Value,
    price: Option<f64>,
    now: i64,
    calendar: &TradingCalendar,
) -> bool {
    if truthy(&quote["quoteUnverified"]) {
        return false;
    }
    let date = quote["quoteDate"].as_str().and_then(bar_date);
    price
        .zip(date)
        .zip(integer(&quote["quoteObservedAt"], 1, 9_007_199_254_740_991))
        .is_some_and(|((price, date), observed)| {
            quote_observation_current(price, date, observed, now, calendar)
        })
}

/// 旧的大盘快照可从实际使用的指数与广度行重建行情依赖。
pub(crate) fn legacy_market_dependencies_current(
    market: &Value,
    now: i64,
    calendar: &TradingCalendar,
) -> bool {
    legacy_market_dependencies(market)
        .iter()
        .all(|quote| stored_quote_current(quote, quote["price"].as_f64(), now, calendar))
}

pub(crate) fn legacy_market_dependencies(market: &Value) -> Vec<Value> {
    let indices = market["indices"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let resonance: Vec<_> = indices
        .iter()
        .filter(|index| !truthy(&index["quoteUnverified"]) && !index["pctChange"].is_null())
        .collect();
    let sh = indices.iter().find(|index| index["code"] == "000001");
    let sz = indices.iter().find(|index| index["code"] == "399001");
    let mut quotes = if resonance.len() > 1 {
        resonance.into_iter().map(Some).collect()
    } else {
        Vec::new()
    };
    if let Some(benchmark) = sh.filter(|item| {
        !truthy(&item["quoteUnverified"])
            && item["price"].as_f64().is_some_and(|price| price > 0.0)
            && item["quoteObservedAt"].is_number()
    }) {
        quotes.push(Some(benchmark));
    }
    if market["totalAmount"]
        .as_f64()
        .is_some_and(|amount| amount > 0.0)
    {
        quotes.extend([sh, sz]);
    }
    let breadth = &market["breadth"];
    let breadth_used = truthy(&breadth["coverage"]["sh"])
        && truthy(&breadth["coverage"]["sz"])
        && !breadth["upRatio"].is_null();
    if breadth_used {
        quotes.extend(
            [sh, sz]
                .into_iter()
                .map(|value| value.and_then(|item| item.get("breadthQuote"))),
        );
    }
    let mut unique: Vec<Option<&Value>> = Vec::with_capacity(quotes.len());
    for quote in quotes {
        if !unique.iter().any(|prior| match (prior, quote) {
            (Some(prior), Some(current)) => std::ptr::eq(*prior, current),
            (None, None) => true,
            _ => false,
        }) {
            unique.push(quote);
        }
    }
    unique.into_iter().map(|quote| quote.map_or(Value::Null, |quote| json!({
        "price":quote["price"], "quoteObservedAt":quote["quoteObservedAt"], "quoteDate":quote["quoteDate"],
        "quoteUnverified":truthy(&quote["quoteUnverified"])
    }))).collect()
}

/// 保存本次请求一致的历史域、日历边界与 SQLite 事务。
pub(crate) struct HistoryDependencies<'a, 'db, 'scope> {
    pub evidence: &'a PositionEvidence<'a, 'db>,
    pub settings: &'a PositionSettings<'scope>,
    pub through: NaiveDate,
}

impl HistoryDependencies<'_, '_, '_> {
    pub fn accept_signal(&self, symbol: &str, levels: &Value) -> Result<(), LedgerWriteError> {
        self.require_version(
            symbol,
            &levels["marketHistoryRevision"],
            &levels["marketHistoryLastDate"],
            false,
        )?;
        if !levels["benchmarkHistoryRevision"].is_null() {
            self.require_version(
                "sh000001",
                &levels["benchmarkHistoryRevision"],
                &levels["benchmarkHistoryLastDate"],
                false,
            )?;
        }
        Ok(())
    }

    fn require_version(
        &self,
        symbol: &str,
        revision: &Value,
        last: &Value,
        dual: bool,
    ) -> Result<(), LedgerWriteError> {
        let revision = integer(revision, 0, 9_007_199_254_740_991);
        let last = last.as_str().and_then(bar_date);
        let history = self.evidence.history(symbol)?;
        if revision.is_some()
            && last.is_some_and(|date| date >= self.through)
            && history.as_ref().is_some_and(|history| {
                history.revision == revision
                    && history.last_date.as_deref().and_then(bar_date) == last
                    && self.current(history, dual)
            })
        {
            Ok(())
        } else {
            Err(LedgerWriteError::PrefillExpired)
        }
    }

    fn current(&self, history: &PositionHistory, dual: bool) -> bool {
        history.valid
            && history.domain == self.settings.source_domain
            && (history.domain != finsoft_storage::SHADOW_HISTORY_DOMAIN || !history.price_dispute)
            && (!(dual || history.domain == "gateway")
                || (history.last_date.as_deref().and_then(bar_date) == Some(self.through)
                    && history
                        .finalized_date
                        .as_ref()
                        .is_none_or(|date| history.last_date.as_ref() == Some(date))
                    && history.finalized_sources >= 2))
    }

    pub fn accept_style(
        &self,
        symbol: &Instrument,
        levels: &Value,
    ) -> Result<(), LedgerWriteError> {
        let style = levels["effectiveStyleBenchmarkCode"]
            .as_str()
            .ok_or(LedgerWriteError::PrefillExpired)?;
        self.require_version(
            style,
            &levels["styleBenchmarkHistoryRevision"],
            &levels["styleBenchmarkLastDate"],
            true,
        )?;
        let preferred = style_benchmark(
            symbol,
            self.evidence.watch["benchmarkCode"]
                .as_str()
                .unwrap_or("auto"),
        );
        if style == preferred
            || (preferred == "sh000688"
                && style == "sh000852"
                && !self
                    .evidence
                    .history(preferred)?
                    .is_some_and(|history| self.current(&history, true)))
        {
            Ok(())
        } else {
            Err(LedgerWriteError::PrefillExpired)
        }
    }

    pub fn chandelier_dispute(&self, symbol: &str) -> Result<Option<String>, LedgerWriteError> {
        let Some(first) = chandelier_start(self.evidence.watch, self.settings.calendar) else {
            return Ok(None);
        };
        let through = self.through;
        let history = self.evidence.history(symbol)?;
        let archive_date = history
            .as_ref()
            .and_then(|history| history.archive_unavailable_through.as_deref());
        let in_window = |date: &str| {
            bar_date(date).is_some_and(|date| {
                (first..=through).contains(&date) && self.settings.calendar.is_open_day(date)
            })
        };
        let conflicts = self.evidence.price_conflicts(
            symbol,
            self.settings.source_domain,
            &first.to_string(),
            &through.to_string(),
        )?;
        Ok(conflicts
            .into_iter()
            .chain(archive_date.map(str::to_owned))
            .filter(|date| in_window(date))
            .min())
    }

    fn accept_chandelier_window(&self, symbol: &str) -> Result<(), LedgerWriteError> {
        if self.chandelier_dispute(symbol)?.is_some() {
            return Err(LedgerWriteError::PrefillExpired);
        }
        Ok(())
    }
}

fn chandelier_start(
    watch: &finsoft_storage::LedgerRow,
    calendar: &TradingCalendar,
) -> Option<NaiveDate> {
    let basis = watch["positionBasisAt"]
        .as_str()
        .or(watch["positionOpenedAt"].as_str())?;
    let timestamp = parse_ledger_time(basis)?.timestamp_millis();
    let mut first = calendar.latest_completed_date(timestamp)?;
    // Node 以建仓或基准重置之前的定稿柱为锚，再向前取 60 根交易日。
    for _ in 0..60 {
        let mut previous = first.pred_opt()?;
        while !calendar.is_open_day(previous) {
            previous = previous.pred_opt()?;
        }
        first = previous;
    }
    Some(first)
}

/// 复用当前科创主风格、备选映射。显式配置优先，自动模式按板块和 ETF 标的匹配。
pub(crate) fn style_benchmark(symbol: &Instrument, configured: &str) -> &'static str {
    match configured.to_ascii_lowercase().trim() {
        "sh000300" => return "sh000300",
        "sz399006" => return "sz399006",
        "sh000688" => return "sh000688",
        "sh000852" => return "sh000852",
        "sh000001" => return "sh000001",
        _ => {}
    }
    let code = symbol.code();
    if symbol.kind() == Kind::Etf {
        return match code {
            "510300" | "510880" | "512800" | "512880" | "159928" | "512010" | "515220" => {
                "sh000300"
            }
            "159915" | "515030" | "515790" => "sz399006",
            "588000" | "512480" => "sh000688",
            "512100" | "512720" | "515050" | "159869" | "512660" => "sh000852",
            _ => "sh000001",
        };
    }
    match (symbol.market(), &code[..3]) {
        (finsoft_market::Market::BJ, _) | (_, "002" | "003") => "sh000852",
        (_, "300" | "301") => "sz399006",
        (_, "688" | "689") => "sh000688",
        (_, "600" | "601" | "603" | "605" | "000" | "001") => "sh000300",
        _ => "sh000001",
    }
}
