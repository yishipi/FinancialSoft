use crate::{
    LedgerRow, LedgerWriteError, LedgerWriter, PositionEvidence, SnapshotVersion,
    write::PIN_SNAPSHOT,
};
use chrono::{DateTime, SecondsFormat};
use rusqlite::{TransactionBehavior, params};

/// 同一版计划只有一个领取者，先推进下次执行时间，再运行外部工作。
pub struct SummaryPlan<'a> {
    pub id: &'a str,
    pub label: &'a str,
    pub expression: &'a str,
    pub enabled: bool,
    pub next_at: Option<i64>,
}

/// 从 SQLite 取得的实际到期任务，领取时再对照同一版本。
pub struct DueSummaryPlan {
    pub id: String,
    pub label: String,
    pub expression: String,
    pub next_at: i64,
}

impl DueSummaryPlan {
    pub fn plan(&self) -> SummaryPlan<'_> {
        SummaryPlan {
            id: &self.id,
            label: &self.label,
            expression: &self.expression,
            enabled: true,
            next_at: Some(self.next_at),
        }
    }
}

impl LedgerWriter {
    pub fn next_due_summary(&self, now: i64) -> Result<Option<DueSummaryPlan>, LedgerWriteError> {
        use rusqlite::OptionalExtension;
        Ok(self.connection.query_row("SELECT id,label,cronExpression,nextAt FROM plans
            WHERE jobType='summary_email' AND enabled=1 AND nextAt<=? ORDER BY nextAt,rowid LIMIT 1",
            [now], |row| Ok(DueSummaryPlan {id:row.get(0)?,label:row.get(1)?,expression:row.get(2)?,next_at:row.get(3)?})).optional()?)
    }
    /// 按建仓批次与通道读取退避及去重状态。
    pub fn exit_alert_state(
        &self,
        target: &str,
        channel: &str,
        position: &str,
    ) -> Result<Option<(String, i64, i64, i64, bool)>, LedgerWriteError> {
        use rusqlite::OptionalExtension;
        Ok(self
            .connection
            .query_row(
                "SELECT lastAlertAction,lastScore,lastAlertedAt,retryAfter,seenHoldSinceAlert
            FROM alert_state WHERE targetKey=? AND channel=? AND positionKey=?",
                [target, channel, position],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                    ))
                },
            )
            .optional()?)
    }

    /// 迟到的失败回执不能推迟已成功的信号或新持仓的重试时间。
    pub fn defer_exit_alert(
        &mut self,
        signal: &SnapshotVersion,
        channel: &str,
        now: i64,
    ) -> Result<(), LedgerWriteError> {
        self.connection.execute("INSERT INTO alert_state (targetKey,channel,positionKey,lastAction,lastScore,lastSeenScore,failCount,retryAfter)
            SELECT s.targetKey,?1,w.id||':holding:'||coalesce(w.positionOpenedAt,''),s.action,50,s.score,1,?2+300000
            FROM latest_target_snapshots s JOIN watchlist w ON w.secid=s.targetKey
            WHERE s.signalId=?3 AND s.capturedAt=?4 AND w.enabled=1 AND w.positionStatus='holding'
                AND w.id=json_extract(s.levels,'$.watchId') AND w.decisionRevision=json_extract(s.levels,'$.decisionRevision')
                AND NOT EXISTS(SELECT 1 FROM signal_deliveries WHERE signalId=?3 AND channel=?1)
            ON CONFLICT(targetKey,channel) DO UPDATE SET positionKey=excluded.positionKey,lastAction=excluded.lastAction,
                lastSeenScore=excluded.lastSeenScore, retryAfter=CASE WHEN excluded.positionKey=alert_state.positionKey
                    THEN ?2+min(3600000,300000*(1<<min(alert_state.failCount,4))) ELSE excluded.retryAfter END,
                failCount=CASE WHEN excluded.positionKey=alert_state.positionKey THEN alert_state.failCount+1 ELSE 1 END,
                lastAlertedAt=CASE WHEN excluded.positionKey=alert_state.positionKey THEN alert_state.lastAlertedAt ELSE 0 END,
                lastScore=CASE WHEN excluded.positionKey=alert_state.positionKey THEN alert_state.lastScore ELSE 50 END,
                lastAlertAction=CASE WHEN excluded.positionKey=alert_state.positionKey THEN alert_state.lastAlertAction ELSE '' END,
                lastAlertSignalId=CASE WHEN excluded.positionKey=alert_state.positionKey THEN alert_state.lastAlertSignalId ELSE '' END,
                seenHoldSinceAlert=CASE WHEN excluded.positionKey=alert_state.positionKey THEN alert_state.seenHoldSinceAlert ELSE 0 END",
            params![channel,now,signal.id,signal.captured_at])?;
        Ok(())
    }

    pub fn claim_summary_plan(
        &mut self,
        plan: &SummaryPlan<'_>,
        now: i64,
        next_at: Option<i64>,
    ) -> Result<Option<String>, LedgerWriteError> {
        let run = DateTime::from_timestamp_millis(now)
            .ok_or(LedgerWriteError::Invalid("计划领取时间无效"))?
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let changed=self.connection.execute("UPDATE plans SET lastRunAt=?,lastStatus='running',nextAt=?,lastMessage='正在生成汇总简报'
            WHERE id=? AND cronExpression=? AND enabled=? AND nextAt IS ? AND lastRunAt IS NOT ?",
            params![run,next_at,plan.id,plan.expression,plan.enabled,plan.next_at,run])?;
        Ok((changed == 1).then_some(run))
    }

    pub fn summary_plan_active(&self, id: &str, run: &str) -> Result<bool, LedgerWriteError> {
        Ok(self.connection.query_row("SELECT EXISTS(SELECT 1 FROM plans WHERE id=? AND lastRunAt=? AND lastStatus='running')",
            [id,run],|row|row.get(0))?)
    }

    pub fn finish_summary_plan(
        &mut self,
        id: &str,
        run: &str,
        status: &str,
        message: &str,
    ) -> Result<(), LedgerWriteError> {
        self.connection.execute(
            "UPDATE plans SET lastStatus=?,lastMessage=? WHERE id=? AND lastRunAt=?",
            [status, message, id, run],
        )?;
        Ok(())
    }

    /// 发送前固化独立退出的实时槽位，后续回执更新指定观测。
    pub fn prepare_summary<T>(
        &mut self,
        read: impl FnOnce(
            &PositionEvidence<'_, '_>,
        ) -> Result<(T, Vec<SnapshotVersion>), LedgerWriteError>,
    ) -> Result<T, LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let watch = LedgerRow::new();
        let (value, pins) = read(&PositionEvidence {
            transaction: &tx,
            watch: &watch,
        })?;
        for exit in pins {
            tx.execute(PIN_SNAPSHOT, params![exit.id, exit.captured_at])?;
        }
        tx.commit()?;
        Ok(value)
    }

    /// 记录每个通道的实际送达，重复回执不覆盖首次送达时间。
    pub fn has_signal_delivery(&self, id: &str, channel: &str) -> Result<bool, LedgerWriteError> {
        Ok(self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM signal_deliveries WHERE signalId=? AND channel=?)",
            [id, channel],
            |row| row.get(0),
        )?)
    }
}
