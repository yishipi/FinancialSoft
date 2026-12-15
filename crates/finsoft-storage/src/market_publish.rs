use crate::{
    LedgerRow, LedgerWriteError, LedgerWriter, PositionEvidence, ShadowMarketWindow, SignalWrite,
    TargetScanPause, market_window::publish_window, read_rows, write::write_signal_rows,
};
use rusqlite::{TransactionBehavior, params};
use serde_json::Value;

/// 大盘信号、对外快照与暂停状态共用同一个事务。
pub enum MarketSnapshotWrite {
    Retain,
    Pause(TargetScanPause),
    Publish {
        id: String,
        signal: Box<SignalWrite>,
        archive: bool,
        phase: String,
        summary: String,
        payload: Value,
    },
}

impl LedgerWriter {
    /// 在写锁内读取并核对大盘证据，按裁决发布快照或记录本次暂停。
    pub fn record_market_scan<T>(
        &mut self,
        evaluate: impl FnOnce(
            &PositionEvidence<'_, '_>,
        ) -> Result<(T, MarketSnapshotWrite), LedgerWriteError>,
    ) -> Result<T, LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let watch = LedgerRow::new();
        let (outcome, update) = evaluate(&PositionEvidence {
            transaction: &tx,
            watch: &watch,
        })?;
        match update {
            MarketSnapshotWrite::Retain => (),
            MarketSnapshotWrite::Pause(pause) => {
                tx.execute(
                    "INSERT INTO market_scan_pauses (targetKey,watchId,reason,verificationRequired,startedAt)
                    SELECT 'MARKET',NULL,?1,?2,?3 WHERE NOT EXISTS (
                        SELECT 1 FROM latest_target_snapshots WHERE targetKey='MARKET'
                            AND json_extract(levels,'$.scanStartedAt')>?3)
                    ON CONFLICT(targetKey) DO UPDATE SET reason=excluded.reason,
                    verificationRequired=excluded.verificationRequired,startedAt=excluded.startedAt
                    WHERE excluded.startedAt>=market_scan_pauses.startedAt",
                    params![pause.reason, pause.verification_required, pause.started_at],
                )?;
            }
            MarketSnapshotWrite::Publish {
                id,
                signal,
                archive,
                phase,
                summary,
                payload,
            } => {
                if signal.target_key != "MARKET" || signal.target_kind != "market" {
                    return Err(LedgerWriteError::Invalid("大盘信号身份无效"));
                }
                write_signal_rows(&tx, &signal, archive)?;
                // 使用观测 ID 区分多次以相同信号槽位发布的大盘快照。
                tx.execute("INSERT INTO market_snapshots (id,capturedAt,sessionPhase,score,action,summary,payload)
                    VALUES (?,?,?,?,?,?,?)", params![id, signal.captured_at, phase, signal.score,
                    signal.action, summary, payload.to_string()])?;
                tx.execute(
                    "DELETE FROM market_snapshots WHERE id NOT IN
                    (SELECT id FROM market_snapshots ORDER BY rowid DESC LIMIT 500)",
                    [],
                )?;
                tx.execute(
                    "DELETE FROM market_scan_pauses WHERE targetKey='MARKET' AND startedAt<=?",
                    [signal.levels["scanStartedAt"].as_f64()],
                )?;
            }
        }
        tx.commit()?;
        Ok(outcome)
    }
}

impl PositionEvidence<'_, '_> {
    pub fn publish_shadow_benchmark(
        &self,
        window: &ShadowMarketWindow<'_>,
    ) -> Result<bool, LedgerWriteError> {
        if window.symbol != "sh000001" || window.target != "MARKET" {
            return Err(LedgerWriteError::Invalid("大盘基准必须是上证指数"));
        }
        publish_window(self.transaction, window)
    }

    pub fn enabled_summary_rows(&self) -> Result<Vec<LedgerRow>, LedgerWriteError> {
        Ok(read_rows(self.transaction, "SELECT s.*,w.id AS watchId,w.decisionRevision AS watchRevision,
            w.tencentCode,w.kind AS watchKind,w.name AS watchName,w.positionStatus,w.positionOpenedAt,w.positionBasisAt
            FROM watchlist w JOIN latest_target_snapshots s ON w.secid=s.targetKey
            LEFT JOIN market_scan_pauses p ON p.targetKey=w.secid AND p.watchId=w.id
            WHERE w.enabled=1 AND p.targetKey IS NULL ORDER BY w.createdAt,w.rowid", [])?)
    }
}
