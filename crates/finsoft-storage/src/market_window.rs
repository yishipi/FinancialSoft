use crate::{LedgerWriteError, LedgerWriter, PositionEvidence};
use chrono::{DateTime, NaiveDate};
use finsoft_core::calendar::shanghai_time;
use finsoft_core::exchange::DailyBar;
use rusqlite::{OptionalExtension, Transaction, params};
use serde::Deserialize;

pub const SHADOW_HISTORY_DOMAIN: &str = "rust-shadow";

/// 联合核验过的行情窗口。历史更正携带采集开始时所用的已发布窗口身份。
pub struct ShadowMarketWindow<'a> {
    pub symbol: &'a str,
    pub target: &'a str,
    pub revision: i64,
    pub raw: &'a [DailyBar],
    pub adjusted: &'a [DailyBar],
    pub vendors: Vec<String>,
    pub base: Option<ShadowHistoryBase>,
    pub revision_dates: Vec<NaiveDate>,
    pub calendar_dates: &'a [NaiveDate],
    pub resolved_raw: Vec<NaiveDate>,
    pub resolved_adjusted: Vec<NaiveDate>,
}

pub struct ShadowHistoryBase {
    pub revision: i64,
    pub first: NaiveDate,
    pub last: NaiveDate,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PriorWindow {
    price_revision: i64,
    raw: Vec<DailyBar>,
    adjusted: Vec<DailyBar>,
    #[serde(default)]
    last_stock_rebase_date: Option<NaiveDate>,
}

impl LedgerWriter {
    /// 自选版本在网络采集前取样，落库时继续使用原版本做并发复验。
    pub fn shadow_scan_targets(&mut self) -> Result<Vec<crate::LedgerRow>, LedgerWriteError> {
        let tx = self.connection.transaction()?;
        let rows = crate::read_rows(
            &tx,
            "SELECT id,secid,tencentCode,decisionRevision,preferredStrategy,benchmarkCode
            FROM watchlist WHERE enabled=1 ORDER BY createdAt,rowid",
            [],
        )?;
        tx.commit()?;
        Ok(rows)
    }

    /// 风格基准和雷达共用定稿窗口及争议失效规则。
    pub fn publish_shadow_aux_history(
        &mut self,
        window: &ShadowMarketWindow<'_>,
    ) -> Result<bool, LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let ok = publish_window(&tx, window)?;
        tx.commit()?;
        Ok(ok)
    }

    pub fn save_shadow_radar(
        &mut self,
        id: &str,
        date: &str,
        radar: &serde_json::Value,
    ) -> Result<(), LedgerWriteError> {
        let tx = self.connection.transaction()?;
        tx.execute(
            "INSERT INTO radar_snapshots (id,capturedAt,payload) VALUES (?,?,?)",
            params![id, date, radar.to_string()],
        )?;
        tx.execute("DELETE FROM radar_snapshots WHERE id NOT IN (SELECT id FROM radar_snapshots ORDER BY rowid DESC LIMIT 200)",[])?;
        tx.commit()?;
        Ok(())
    }

    /// 读取最近一次已核验轮动雷达排行，供即时汇总简报与状态展示复用。
    pub fn latest_radar_ranked(&self) -> Result<Vec<serde_json::Value>, LedgerWriteError> {
        let payload: Option<String> = self
            .connection
            .query_row(
                "SELECT payload FROM radar_snapshots ORDER BY capturedAt DESC, rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let Some(raw) = payload else {
            return Ok(Vec::new());
        };
        let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return Ok(Vec::new());
        };
        Ok(parsed
            .get("all")
            .or_else(|| parsed.get("ranked"))
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default())
    }
    /// 读取本账本之前发布的原生窗口，用于下一次采集的同源版本校验。
    pub fn shadow_market_snapshot(&self, symbol: &str) -> Result<Option<String>, LedgerWriteError> {
        Ok(self
            .connection
            .query_row(
                "SELECT snapshot FROM market_daily_history WHERE symbol=? AND sourceDomain=?",
                [symbol, SHADOW_HISTORY_DOMAIN],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn shadow_market_disputes(
        &self,
        symbol: &str,
    ) -> Result<Vec<(String, String)>, LedgerWriteError> {
        let mut query = self.connection.prepare(
            "SELECT date,mode FROM market_daily_price_conflicts WHERE symbol=? AND sourceDomain=?",
        )?;
        let rows = query.query_map([symbol, SHADOW_HISTORY_DOMAIN], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
}

impl PositionEvidence<'_, '_> {
    /// 缓存争议证据，即使重启，历史价格也需要两家来源重新确认。
    pub fn mark_shadow_disputes(
        &self,
        symbol: &str,
        revisions: impl IntoIterator<Item = (NaiveDate, &'static str)>,
    ) -> Result<(), LedgerWriteError> {
        let tx = self.transaction;
        let mut dates = Vec::new();
        for (date, mode) in revisions {
            tx.execute("INSERT OR IGNORE INTO market_daily_price_conflicts (symbol,sourceDomain,date,mode)
                SELECT symbol,sourceDomain,?,? FROM market_daily_history WHERE symbol=? AND sourceDomain=?",
                params![date.to_string(),mode,symbol,SHADOW_HISTORY_DOMAIN])?;
            dates.push(date);
        }
        if !dates.is_empty() {
            tx.execute(
                "DELETE FROM market_rotation_history WHERE symbol=? AND sourceDomain=?",
                [symbol, SHADOW_HISTORY_DOMAIN],
            )?;
            let target = self
                .watch
                .get("secid")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("MARKET");
            invalidate_scores(tx, Some(target), &dates)?;
            if target == "MARKET" {
                invalidate_scores(tx, Some("1.000001"), &dates)?;
            }
        }
        Ok(())
    }
    /// 在扫盘的写事务内发布定稿。持仓、复盘和实时信号随更正同步失效。
    pub fn publish_shadow_window(
        &self,
        window: &ShadowMarketWindow<'_>,
    ) -> Result<bool, LedgerWriteError> {
        if self.watch["tencentCode"] != window.symbol || self.watch["secid"] != window.target {
            return Err(LedgerWriteError::Invalid("行情与自选标的身份不一致"));
        }
        publish_window(self.transaction, window)
    }
}

pub(crate) fn publish_window(
    tx: &Transaction<'_>,
    window: &ShadowMarketWindow<'_>,
) -> Result<bool, LedgerWriteError> {
    let Some((first, last)) = window.raw.first().zip(window.raw.last()) else {
        return Err(LedgerWriteError::Invalid("待发布的定稿窗口为空"));
    };
    let previous: Option<(bool, String, String)> = tx
        .query_row(
            "SELECT valid, sourceDomain, snapshot FROM market_daily_history WHERE symbol=?",
            [window.symbol],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()?;
    let mut old = None;
    if let Some((valid, domain, snapshot)) = previous {
        if domain != SHADOW_HISTORY_DOMAIN {
            return Err(LedgerWriteError::Invalid("影子日线发布需要独立行情账本"));
        }
        let prior: PriorWindow = serde_json::from_str(&snapshot)
            .map_err(|_| LedgerWriteError::Invalid("已发布影子日线无法读取"))?;
        let anchored = window.base.as_ref().is_some_and(|base| {
            base.revision == prior.price_revision
                && prior.raw.first().map(|bar| bar.date) == Some(base.first)
                && prior.raw.last().map(|bar| bar.date) == Some(base.last)
        });
        let correction = window.revision == prior.price_revision.saturating_add(1)
            && anchored
            && !window.revision_dates.is_empty();
        let appending = window.revision == prior.price_revision && window.revision_dates.is_empty();
        if !valid
            || !(appending || correction)
            || !rolls_forward(&prior.raw, window.raw, &window.revision_dates)
            || !rolls_forward(&prior.adjusted, window.adjusted, &window.revision_dates)
        {
            return Ok(false);
        }
        if anchored {
            for (dates, mode) in [
                (&window.resolved_raw, "raw"),
                (&window.resolved_adjusted, "qfq"),
            ] {
                for date in dates
                    .iter()
                    .filter(|&&date| date >= first.date && date <= last.date)
                {
                    tx.execute("DELETE FROM market_daily_price_conflicts WHERE symbol=? AND sourceDomain=? AND date=? AND mode=?",
                        params![window.symbol,SHADOW_HISTORY_DOMAIN,date.to_string(),mode])?;
                }
            }
        }
        old = Some(prior);
    } else if window.revision != 0 || !window.revision_dates.is_empty() {
        return Ok(false);
    }
    let dispute: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM market_daily_price_conflicts
            WHERE symbol=? AND sourceDomain=? AND date BETWEEN ? AND ?)",
        params![
            window.symbol,
            SHADOW_HISTORY_DOMAIN,
            first.date.to_string(),
            last.date.to_string()
        ],
        |row| row.get(0),
    )?;
    if dispute {
        return Ok(false);
    }
    let stock_rebase = (window.target != "MARKET")
        .then(|| {
            window
                .adjusted
                .iter()
                .rev()
                .find(|bar| {
                    bar.ex_right_previous_date.is_some() && bar.ex_right_distribution.is_some()
                })
                .map(|bar| bar.date)
        })
        .flatten();
    let previous_rebase = old.as_ref().and_then(|prior| prior.last_stock_rebase_date);
    let stock = tx
        .query_row(
            "SELECT kind='stock' FROM watchlist WHERE secid=?",
            [window.target],
            |row| row.get::<_, bool>(0),
        )
        .optional()?
        .unwrap_or(false);
    let stock_rebase = stock_rebase.filter(|&date| stock && Some(date) > previous_rebase);
    let snapshot = serde_json::json!({
        "raw": window.raw, "adjusted": window.adjusted, "priceRevision": window.revision,
        "finalizedDate": last.date, "finalizedVendors": window.vendors,
        "sourceDomain": SHADOW_HISTORY_DOMAIN, "revisionDates": window.revision_dates,
        "calendarRevisionDates": window.calendar_dates, "lastStockRebaseDate": stock_rebase.or(previous_rebase),
    });
    tx.execute(
        "INSERT INTO market_daily_history (symbol, valid, snapshot, sourceDomain) VALUES (?,1,?,?)
            ON CONFLICT(symbol) DO UPDATE SET valid=1, snapshot=excluded.snapshot",
        params![window.symbol, snapshot.to_string(), SHADOW_HISTORY_DOMAIN],
    )?;
    if !window.revision_dates.is_empty() || stock_rebase.is_some() {
        invalidate_changed_history(tx, window, old.as_ref(), stock_rebase)?;
    }
    Ok(true)
}

fn rolls_forward(previous: &[DailyBar], next: &[DailyBar], corrected: &[NaiveDate]) -> bool {
    let Some(last) = previous.last() else {
        return false;
    };
    let Some(first) = next.first() else {
        return false;
    };
    if next.len() < previous.len()
        || first.date > last.date
        || next.last().is_none_or(|bar| bar.date < last.date)
    {
        return false;
    }
    let retained = previous.partition_point(|bar| bar.date < first.date);
    let retained_next = next.partition_point(|bar| bar.date <= last.date);
    let outside = |bar: &&DailyBar| !corrected.contains(&bar.date);
    previous[retained..]
        .iter()
        .filter(outside)
        .eq(next[..retained_next].iter().filter(outside))
}

fn invalidate_changed_history(
    tx: &Transaction<'_>,
    window: &ShadowMarketWindow<'_>,
    prior: Option<&PriorWindow>,
    stock_rebase: Option<NaiveDate>,
) -> Result<(), LedgerWriteError> {
    let secid = if window.target == "MARKET" {
        "1.000001"
    } else {
        window.target
    };
    tx.execute(
        "DELETE FROM market_rotation_history WHERE symbol=? AND sourceDomain=?",
        [window.symbol, SHADOW_HISTORY_DOMAIN],
    )?;
    let mut affected = window.revision_dates.clone();
    if let Some(date) = stock_rebase {
        affected.extend(window.raw.iter().map(|bar| bar.date));
        affected.push(date);
    }
    invalidate_scores(tx, Some(secid), &affected)?;
    if window.target == "MARKET" {
        invalidate_scores(tx, Some("MARKET"), &affected)?;
        invalidate_scores(tx, None, window.calendar_dates)?;
    }
    let watch = crate::read_rows(
        tx,
        "SELECT * FROM watchlist WHERE secid=? AND positionStatus='holding'",
        [secid],
    )?
    .pop();
    if let Some(watch) = watch {
        let opened = ledger_day(&watch["positionOpenedAt"]);
        let basis = ledger_day(&watch["positionBasisAt"]).or(opened);
        let rebase = stock_rebase.filter(|&day| opened.is_none_or(|opened| opened < day));
        let high_changed = |date| {
            let old = prior
                .and_then(|history| history.raw.iter().find(|bar| bar.date == date))
                .map(|bar| bar.high);
            let new = window
                .raw
                .iter()
                .find(|bar| bar.date == date)
                .map(|bar| bar.high);
            old != new
        };
        if rebase.is_some()
            || basis.is_some_and(|basis| {
                affected
                    .iter()
                    .any(|&day| day >= basis && high_changed(day))
            })
        {
            tx.execute(
                "UPDATE watchlist SET peakNeedsReview=1,
                pendingValuationRebaseDate=coalesce(?,pendingValuationRebaseDate) WHERE secid=?",
                params![rebase.map(|day| day.to_string()), secid],
            )?;
        }
        let stop_at = watch["stopLastFinalizedDate"]
            .as_str()
            .and_then(|value| value.parse::<NaiveDate>().ok());
        if rebase.is_some()
            || stop_at.is_some_and(|stop| affected.iter().any(|&date| date <= stop))
            || (stop_at.is_none() && !watch["stopInitPrice"].is_null() && !affected.is_empty())
        {
            tx.execute(
                "UPDATE watchlist SET stopInitPrice=NULL,stopEffectivePrice=NULL,
                stopStage=CASE WHEN stopStage='needs_review' THEN stopStage END,
                stopLastFinalizedDate=NULL,stopHistoryRevision=NULL WHERE secid=?",
                [secid],
            )?;
        } else if let Some(prior) = prior {
            tx.execute("UPDATE watchlist SET stopHistoryRevision=? WHERE secid=? AND stopHistoryRevision=?",
                params![format!("{}:{}", SHADOW_HISTORY_DOMAIN, window.revision), secid,
                    format!("{}:{}", SHADOW_HISTORY_DOMAIN, prior.price_revision)])?;
        }
    }
    if stock_rebase.is_some() {
        tx.execute(
            "DELETE FROM latest_target_snapshots WHERE targetKey=?",
            [window.target],
        )?;
    }
    Ok(())
}

fn ledger_day(value: &serde_json::Value) -> Option<NaiveDate> {
    let local = DateTime::parse_from_rfc3339(value.as_str()?).ok()?;
    shanghai_time(local.timestamp_millis()).map(|time| time.date_naive())
}

fn invalidate_scores(
    tx: &Transaction<'_>,
    target: Option<&str>,
    dates: &[NaiveDate],
) -> Result<(), LedgerWriteError> {
    if dates.is_empty() {
        return Ok(());
    }
    let rows = crate::read_rows(
        tx,
        "SELECT * FROM signals WHERE (?1 IS NULL OR targetKey=?1)
        AND (evalRet1d IS NOT NULL OR evalRet3d IS NOT NULL OR evalRet5d IS NOT NULL)",
        [target],
    )?;
    for row in rows {
        let parse = |key: &str| {
            row[key]
                .as_str()
                .and_then(|value| serde_json::from_str::<serde_json::Value>(value).ok())
        };
        let mut evidence = parse("evaluationEvidence")
            .and_then(|value| value.as_object().cloned())
            .unwrap_or_default();
        let quote_day = parse("levels")
            .and_then(|value| value["quoteDate"].as_str()?.parse::<NaiveDate>().ok())
            .or_else(|| ledger_day(&row["capturedAt"]));
        let parse_day = |value: &serde_json::Value| {
            value
                .as_str()
                .and_then(|text| text.parse::<NaiveDate>().ok())
        };
        let mut changed = false;
        let mut values = [None; 3];
        for (i, key) in ["evalRet1d", "evalRet3d", "evalRet5d"].iter().enumerate() {
            values[i] = row[*key].as_f64();
            if values[i].is_none() {
                continue;
            }
            let entry = evidence
                .entry(*key)
                .or_insert_with(|| serde_json::json!({}));
            let base = parse_day(&entry["baseDate"]).or(quote_day);
            let end = parse_day(&entry["endDate"]).or_else(|| ledger_day(&row["evaluatedAt"]));
            if base.is_some_and(|base| {
                dates
                    .iter()
                    .any(|&day| base <= day && end.is_none_or(|end| day <= end))
            }) {
                if !entry.is_object() {
                    *entry = serde_json::json!({});
                }
                entry["pending"] = true.into();
                values[i] = None;
                changed = true;
            }
        }
        if changed {
            tx.execute("UPDATE signals SET evalRet1d=?,evalRet3d=?,evalRet5d=?,evaluationEvidence=? WHERE id=?",
                params![values[0], values[1], values[2], serde_json::Value::Object(evidence).to_string(), row["id"].as_str()])?;
        }
    }
    Ok(())
}
