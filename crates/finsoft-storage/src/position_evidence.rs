use crate::{LedgerRow, LedgerWriteError, read_rows};
use rusqlite::{OptionalExtension, Transaction};
use serde_json::Value;

/// 账本写事务内读取自动成交价的依赖。等待 SQLite 锁期间发生的更新也会被看到。
pub struct PositionEvidence<'a, 'db> {
    pub(crate) transaction: &'a Transaction<'db>,
    pub watch: &'a LedgerRow,
}

/// 账本核验只需要日线版本元数据。
pub struct PositionHistory {
    pub valid: bool,
    pub domain: String,
    pub revision: Option<i64>,
    pub first_date: Option<String>,
    pub last_date: Option<String>,
    pub finalized_date: Option<String>,
    pub finalized_sources: i64,
    pub archive_unavailable_through: Option<String>,
    pub last_volume_conflict: bool,
    pub price_dispute: bool,
}

impl PositionEvidence<'_, '_> {
    /// 行情更正可能在同一事务内撤下保护线，评分前重新读取账本状态。
    pub fn with_refreshed_watch<T>(
        &self,
        read: impl FnOnce(&PositionEvidence<'_, '_>) -> Result<T, LedgerWriteError>,
    ) -> Result<T, LedgerWriteError> {
        let watch = read_rows(
            self.transaction,
            "SELECT * FROM watchlist WHERE id=?",
            [self.watch["id"].as_str()],
        )?
        .pop()
        .ok_or(LedgerWriteError::WatchMissing)?;
        read(&PositionEvidence {
            transaction: self.transaction,
            watch: &watch,
        })
    }
    /// 风控读取与当前自选和报价发布同一个事务快照的已核验原始数据。
    pub fn history_snapshot(
        &self,
        symbol: &str,
        domain: &str,
    ) -> Result<Option<String>, LedgerWriteError> {
        Ok(self.transaction.query_row(
            "SELECT snapshot FROM market_daily_history WHERE symbol=? AND sourceDomain=? AND valid=1",
            [symbol, domain], |row| row.get(0)).optional()?)
    }

    pub fn latest_snapshot(&self, target: &str) -> Result<Option<LedgerRow>, LedgerWriteError> {
        Ok(read_rows(
            self.transaction,
            "SELECT signalId, price, action, levels FROM latest_target_snapshots WHERE targetKey=?",
            [target],
        )?
        .pop())
    }

    pub fn scan_snapshot(&self, target: &str) -> Result<Option<LedgerRow>, LedgerWriteError> {
        Ok(read_rows(
            self.transaction,
            "SELECT * FROM latest_target_snapshots WHERE targetKey=?",
            [target],
        )?
        .pop())
    }

    /// 提供定时归档节流需要的最新历史时间与实时槽位身份。
    pub fn archive_evidence(
        &self,
        target: &str,
        slot: &str,
    ) -> Result<(Option<String>, bool), LedgerWriteError> {
        Ok(self.transaction.query_row(
            "SELECT (SELECT capturedAt FROM signals WHERE targetKey=?1 ORDER BY capturedAt DESC, rowid DESC LIMIT 1),
                EXISTS(SELECT 1 FROM signals WHERE id=?2)", [target, slot], |row| Ok((row.get(0)?, row.get(1)?)))?)
    }

    pub fn scan_pause(&self, target: &str) -> Result<Option<String>, LedgerWriteError> {
        Ok(self
            .transaction
            .query_row(
                "SELECT reason FROM market_scan_pauses WHERE targetKey=?",
                [target],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn latest_market_payload(&self) -> Result<Option<Value>, LedgerWriteError> {
        let raw: Option<String> = self
            .transaction
            .query_row(
                "SELECT payload FROM market_snapshots ORDER BY rowid DESC LIMIT 1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        raw.map(|raw| serde_json::from_str(&raw).map_err(|_| LedgerWriteError::PrefillExpired))
            .transpose()
    }

    pub fn scan_paused(&self, target: &str, id: &str) -> Result<bool, LedgerWriteError> {
        Ok(self.transaction.query_row(
            "SELECT EXISTS (SELECT 1 FROM market_scan_pauses WHERE reason<>'' AND
                (targetKey='MARKET' OR (targetKey=? AND watchId=?)))",
            [target, id],
            |row| row.get(0),
        )?)
    }

    pub fn history(&self, symbol: &str) -> Result<Option<PositionHistory>, LedgerWriteError> {
        Ok(self.transaction.query_row(
            "SELECT valid, sourceDomain, json_extract(snapshot, '$.priceRevision'),
                json_extract(snapshot, '$.raw[#-1].date'), json_extract(snapshot, '$.finalizedDate'),
                (SELECT COUNT(DISTINCT value) FROM json_each(snapshot, '$.finalizedVendors') WHERE type='text'),
                json_extract(snapshot, '$.archiveUnavailableThrough'),
                coalesce(json_extract(snapshot, '$.raw[#-1].volumeConflict'), 0),
                json_extract(snapshot, '$.raw[0].date'),
                EXISTS(SELECT 1 FROM market_daily_price_conflicts c WHERE c.symbol=h.symbol AND c.sourceDomain=h.sourceDomain
                    AND c.date BETWEEN json_extract(h.snapshot, '$.raw[0].date') AND json_extract(h.snapshot, '$.raw[#-1].date'))
            FROM market_daily_history h WHERE symbol=?",
            [symbol], |row| Ok(PositionHistory {
                valid: row.get(0)?, domain: row.get(1)?, revision: row.get(2)?, last_date: row.get(3)?,
                finalized_date: row.get(4)?, finalized_sources: row.get(5)?,
                archive_unavailable_through: row.get(6)?,
                last_volume_conflict: row.get(7)?, first_date:row.get(8)?, price_dispute:row.get(9)?,
            })).optional()?)
    }

    pub fn price_conflicts(
        &self,
        symbol: &str,
        domain: &str,
        from: &str,
        through: &str,
    ) -> Result<Vec<String>, LedgerWriteError> {
        let mut query = self.transaction.prepare(
            "SELECT DISTINCT date FROM market_daily_price_conflicts
             WHERE symbol=? AND sourceDomain=? AND date BETWEEN ? AND ?",
        )?;
        let dates = query.query_map([symbol, domain, from, through], |row| row.get(0))?;
        Ok(dates.collect::<rusqlite::Result<_>>()?)
    }
}
