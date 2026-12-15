//! 控制台读视图与自选/计划/信号复核事务写入入口。

use crate::{
    LedgerReader, LedgerRow, LedgerWriteError, LedgerWriter, SHADOW_HISTORY_DOMAIN, read_rows,
};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use serde::Serialize;

type WriteResult<T> = Result<T, LedgerWriteError>;

/// 同一读事务内组装 `/api/state` 所需的全部 SQLite 视图。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleStateData {
    pub watchlist: Vec<LedgerRow>,
    pub latest_signals: Vec<LedgerRow>,
    pub recent_signals: Vec<LedgerRow>,
    pub market_snapshot: Option<LedgerRow>,
    pub radar: Option<LedgerRow>,
    pub sandboxes: Vec<LedgerRow>,
    pub plans: Vec<LedgerRow>,
    pub email_logs: Vec<LedgerRow>,
    pub evaluated_signals: Vec<LedgerRow>,
    pub scan_pauses: Vec<LedgerRow>,
    pub market_verification_url: Option<String>,
}

/// 自选更新补丁（显式保留 `legacyStrategyMigrated` 规则）。
pub struct WatchUpdate<'a> {
    pub enabled: i64,
    pub target_buy_price: Option<f64>,
    pub target_sell_price: Option<f64>,
    pub stop_loss_price: Option<f64>,
    pub preferred_strategy: &'a str,
    pub benchmark_code: &'a str,
    pub note: &'a str,
}

impl LedgerReader {
    /// 一致性只读事务拉取控制台全量状态。
    pub fn console_state(&mut self) -> rusqlite::Result<ConsoleStateData> {
        let tx = self.connection.transaction()?;
        let watchlist = read_rows(
            &tx,
            "SELECT * FROM watchlist ORDER BY enabled DESC, createdAt, rowid",
            [],
        )?;
        let latest_signals = read_rows(
            &tx,
            "SELECT * FROM latest_target_snapshots ORDER BY targetKey",
            [],
        )?;
        let recent_signals = read_rows(
            &tx,
            "SELECT * FROM signals ORDER BY capturedAt DESC, rowid DESC LIMIT 80",
            [],
        )?;
        let market_snapshot = read_rows(
            &tx,
            "SELECT * FROM market_snapshots ORDER BY capturedAt DESC, rowid DESC LIMIT 1",
            [],
        )?
        .into_iter()
        .next();
        let radar = read_rows(
            &tx,
            "SELECT * FROM radar_snapshots ORDER BY capturedAt DESC, rowid DESC LIMIT 1",
            [],
        )?
        .into_iter()
        .next();
        let sandboxes = read_rows(&tx, "SELECT * FROM sandboxes ORDER BY id", [])?;
        let plans = read_rows(&tx, "SELECT * FROM plans ORDER BY id", [])?;
        let email_logs = read_rows(
            &tx,
            "SELECT * FROM email_logs ORDER BY sentAt DESC, rowid DESC LIMIT 50",
            [],
        )?;
        let evaluated_signals = read_rows(
            &tx,
            "SELECT * FROM signals WHERE action IN ('strong_buy','buy','sell','strong_sell') AND price>0 AND (evalRet1d IS NOT NULL OR evalRet3d IS NOT NULL OR evalRet5d IS NOT NULL) ORDER BY capturedAt DESC, rowid DESC LIMIT 500",
            [],
        )?;
        let scan_pauses = read_rows(&tx, "SELECT * FROM market_scan_pauses ORDER BY targetKey", [])?;
        let market_verification_url: Option<String> = tx
            .query_row(
                "SELECT value FROM settings WHERE key='marketVerificationUrl'",
                [],
                |row| row.get(0),
            )
            .optional()?
            .filter(|v: &String| !v.is_empty());
        tx.commit()?;
        Ok(ConsoleStateData {
            watchlist,
            latest_signals,
            recent_signals,
            market_snapshot,
            radar,
            sandboxes,
            plans,
            email_logs,
            evaluated_signals,
            scan_pauses,
            market_verification_url,
        })
    }

    pub fn signal_by_id(&mut self, id: &str) -> rusqlite::Result<Option<LedgerRow>> {
        let tx = self.connection.transaction()?;
        let row = read_rows(&tx, "SELECT * FROM signals WHERE id=?", [id])?
            .into_iter()
            .next();
        let row = if row.is_some() {
            row
        } else {
            read_rows(
                &tx,
                "SELECT signalId AS id, targetKey, targetName, targetKind, capturedAt, price, pctChange, score, action, actionLabel, confidence, dimensions, reasons, risks, levels, llmReview, emailed, emailStatus, shortTerm FROM latest_target_snapshots WHERE signalId=?",
                [id],
            )?
            .into_iter()
            .next()
        };
        tx.commit()?;
        Ok(row)
    }

    pub fn history_snapshot_raw(
        &mut self,
        symbol: &str,
        domain: &str,
    ) -> rusqlite::Result<Option<String>> {
        self.connection
            .query_row(
                "SELECT snapshot FROM market_daily_history WHERE symbol=? AND valid=1 AND sourceDomain=?",
                params![symbol, domain],
                |row| row.get(0),
            )
            .optional()
    }
}

impl LedgerWriter {
    pub fn watch_by_id(&mut self, id: &str) -> WriteResult<Option<LedgerRow>> {
        let tx = self.connection.transaction()?;
        let row = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next();
        tx.commit()?;
        Ok(row)
    }

    pub fn watch_by_secid(&mut self, secid: &str) -> WriteResult<Option<LedgerRow>> {
        let tx = self.connection.transaction()?;
        let row = read_rows(&tx, "SELECT * FROM watchlist WHERE secid=?", [secid])?
            .into_iter()
            .next();
        tx.commit()?;
        Ok(row)
    }

    pub fn read_shadow_history_json(&self, symbol: &str) -> WriteResult<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT snapshot FROM market_daily_history WHERE symbol=? AND valid=1 AND sourceDomain=?",
                params![symbol, SHADOW_HISTORY_DOMAIN],
                |row| row.get(0),
            )
            .optional()?)
    }

    /// 显式确认旧策略迁移提示：不递增 `decisionRevision`，避免无谓失效实时快照。
    pub fn acknowledge_strategy_migration(
        &mut self,
        id: &str,
        expected_revision: i64,
    ) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        if existing["decisionRevision"].as_i64() != Some(expected_revision) {
            return Err(LedgerWriteError::WatchChanged);
        }
        tx.execute(
            "UPDATE watchlist SET legacyStrategyMigrated=NULL WHERE id=? AND decisionRevision=?",
            params![id, expected_revision],
        )?;
        let updated = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        tx.commit()?;
        Ok(updated)
    }

    /// 修改单标专属策略，同步递增版本并在改绑非 auto 时清除迁移告警与旧冷却。
    pub fn set_watch_preferred_strategy(
        &mut self,
        id: &str,
        strategy: &str,
        expected_revision: i64,
    ) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        if existing["decisionRevision"].as_i64() != Some(expected_revision) {
            return Err(LedgerWriteError::WatchChanged);
        }
        let secid = existing["secid"].as_str().unwrap_or_default().to_owned();
        let clear_migration = strategy != "auto";
        if clear_migration {
            tx.execute(
                "UPDATE watchlist SET preferredStrategy=?, legacyStrategyMigrated=NULL, decisionRevision=decisionRevision+1 WHERE id=? AND decisionRevision=?",
                params![strategy, id, expected_revision],
            )?;
        } else {
            tx.execute(
                "UPDATE watchlist SET preferredStrategy=?, decisionRevision=decisionRevision+1 WHERE id=? AND decisionRevision=?",
                params![strategy, id, expected_revision],
            )?;
        }
        tx.execute("DELETE FROM alert_state WHERE targetKey=?", [secid])?;
        let updated = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        tx.commit()?;
        Ok(updated)
    }

    /// 编辑既有自选参数：不误清 `legacyStrategyMigrated`（除非显式切为非 auto 策略）。
    pub fn update_watch_item(
        &mut self,
        id: &str,
        expected_revision: i64,
        patch: &WatchUpdate<'_>,
    ) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        if existing["decisionRevision"].as_i64() != Some(expected_revision) {
            return Err(LedgerWriteError::WatchChanged);
        }
        let strategy_changed = existing["preferredStrategy"].as_str() != Some(patch.preferred_strategy);
        let clear_migration = patch.preferred_strategy != "auto";
        let changed = if clear_migration {
            tx.execute(
                "UPDATE watchlist SET enabled=?, targetBuyPrice=?, targetSellPrice=?, stopLossPrice=?, preferredStrategy=?, benchmarkCode=?, note=?, legacyStrategyMigrated=NULL, decisionRevision=decisionRevision+1 WHERE id=? AND decisionRevision=?",
                params![
                    patch.enabled,
                    patch.target_buy_price,
                    patch.target_sell_price,
                    patch.stop_loss_price,
                    patch.preferred_strategy,
                    patch.benchmark_code,
                    patch.note,
                    id,
                    expected_revision
                ],
            )?
        } else {
            tx.execute(
                "UPDATE watchlist SET enabled=?, targetBuyPrice=?, targetSellPrice=?, stopLossPrice=?, preferredStrategy=?, benchmarkCode=?, note=?, decisionRevision=decisionRevision+1 WHERE id=? AND decisionRevision=?",
                params![
                    patch.enabled,
                    patch.target_buy_price,
                    patch.target_sell_price,
                    patch.stop_loss_price,
                    patch.preferred_strategy,
                    patch.benchmark_code,
                    patch.note,
                    id,
                    expected_revision
                ],
            )?
        };
        if changed != 1 {
            return Err(LedgerWriteError::WatchChanged);
        }
        if strategy_changed
            && let Some(secid) = existing["secid"].as_str()
        {
            tx.execute("DELETE FROM alert_state WHERE targetKey=?", [secid])?;
        }
        if patch.enabled == 0
            && let Some(secid) = existing["secid"].as_str()
        {
            tx.execute("DELETE FROM market_scan_pauses WHERE targetKey=?", [secid])?;
        }
        let updated = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        tx.commit()?;
        Ok(updated)
    }

    pub fn delete_watch_item(&mut self, id: &str, expected_revision: i64) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = read_rows(&tx, "SELECT * FROM watchlist WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::WatchMissing)?;
        if existing["decisionRevision"].as_i64() != Some(expected_revision) {
            return Err(LedgerWriteError::WatchChanged);
        }
        let secid = existing["secid"].as_str().unwrap_or_default().to_owned();
        tx.execute(
            "DELETE FROM watchlist WHERE id=? AND decisionRevision=?",
            params![id, expected_revision],
        )?;
        tx.execute("DELETE FROM latest_target_snapshots WHERE targetKey=?", [&secid])?;
        tx.execute("DELETE FROM market_scan_pauses WHERE targetKey=?", [&secid])?;
        tx.execute("DELETE FROM alert_state WHERE targetKey=?", [&secid])?;
        tx.commit()?;
        Ok(existing)
    }

    pub fn save_plan(
        &mut self,
        id: &str,
        label: &str,
        cron_expression: &str,
        enabled: bool,
        next_at: Option<i64>,
    ) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "INSERT INTO plans (id,label,jobType,cronExpression,enabled,nextAt) VALUES (?,?,'summary_email',?,?,?)
             ON CONFLICT(id) DO UPDATE SET label=excluded.label,cronExpression=excluded.cronExpression,enabled=excluded.enabled,nextAt=excluded.nextAt",
            params![id, label, cron_expression, i64::from(enabled), next_at],
        )?;
        let saved = read_rows(&tx, "SELECT * FROM plans WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::Invalid("无法读取保存的定时计划"))?;
        tx.commit()?;
        Ok(saved)
    }

    pub fn delete_plan(&mut self, id: &str) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = read_rows(&tx, "SELECT * FROM plans WHERE id=?", [id])?
            .into_iter()
            .next()
            .ok_or(LedgerWriteError::Invalid("定时计划不存在"))?;
        tx.execute("DELETE FROM plans WHERE id=?", [id])?;
        tx.commit()?;
        Ok(existing)
    }

    pub fn plan_by_id(&mut self, id: &str) -> WriteResult<Option<LedgerRow>> {
        let tx = self.connection.transaction()?;
        let row = read_rows(&tx, "SELECT * FROM plans WHERE id=?", [id])?
            .into_iter()
            .next();
        tx.commit()?;
        Ok(row)
    }

    pub fn save_signal_llm_review(&mut self, signal_id: &str, review_json: &str) -> WriteResult<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE signals SET llmReview=? WHERE id=?",
            params![review_json, signal_id],
        )?;
        tx.execute(
            "UPDATE latest_target_snapshots SET llmReview=? WHERE signalId=?",
            params![review_json, signal_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn mark_signal_emailed(&mut self, signal_id: &str, status: &str) -> WriteResult<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
            "UPDATE signals SET emailed=1, emailStatus=? WHERE id=?",
            params![status, signal_id],
        )?;
        tx.execute(
            "UPDATE latest_target_snapshots SET emailed=1, emailStatus=? WHERE signalId=?",
            params![status, signal_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn log_email(
        &mut self,
        id: &str,
        sent_at: &str,
        kind: &str,
        channel: &str,
        target_key: Option<&str>,
        recipient: &str,
        subject: &str,
        status: &str,
        error: &str,
    ) -> WriteResult<()> {
        self.connection.execute(
            "INSERT INTO email_logs (id,sentAt,kind,channel,targetKey,recipient,subject,status,error) VALUES (?,?,?,?,?,?,?,?,?)",
            params![id, sent_at, kind, channel, target_key, recipient, subject, status, error],
        )?;
        Ok(())
    }
}
