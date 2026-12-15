use crate::{LedgerRow, LedgerWriteError, LedgerWriter, PositionEvidence, read_rows};
use rusqlite::{TransactionBehavior, params};
use serde_json::Value;

pub struct ScorecardWrite {
    pub signal_id: String,
    pub returns: [Option<f64>; 3],
    pub evidence: Option<Value>,
}

impl LedgerWriter {
    /// 在拉取外部行情补抓前，先在同一快照事务中排查待评信号及现有缓存覆盖范围。
    pub fn inspect_scorecard_pending<T>(
        &mut self,
        due: &str,
        inspect: impl FnOnce(&PositionEvidence<'_, '_>, Vec<LedgerRow>) -> Result<T, LedgerWriteError>,
    ) -> Result<T, LedgerWriteError> {
        let tx = self.connection.transaction()?;
        let watch = LedgerRow::new();
        let rows=read_rows(&tx,"SELECT id,targetKey,targetName,targetKind,capturedAt,price,levels,evalRet1d,evalRet3d,evalRet5d,evaluationEvidence FROM signals
            WHERE action IN ('strong_buy','buy','sell','strong_sell') AND price>0
              AND (evalRet1d IS NULL OR evalRet3d IS NULL OR evalRet5d IS NULL)
              AND coalesce(CASE WHEN json_valid(levels) THEN json_extract(levels,'$.quoteDate') END,date(capturedAt,'+8 hours'))<=?
            ORDER BY capturedAt DESC,rowid DESC LIMIT 500",[due])?;
        let outcome = inspect(
            &PositionEvidence {
                transaction: &tx,
                watch: &watch,
            },
            rows,
        )?;
        tx.commit()?;
        Ok(outcome)
    }

    /// 收益评估与行情和待评信号读取共用一个写事务，避免版本变化后回填旧收益。
    pub fn evaluate_scorecard<T>(
        &mut self,
        due: &str,
        at: &str,
        evaluate: impl FnOnce(
            &PositionEvidence<'_, '_>,
            Vec<LedgerRow>,
        ) -> Result<(T, Vec<ScorecardWrite>), LedgerWriteError>,
    ) -> Result<T, LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let watch = LedgerRow::new();
        let rows=read_rows(&tx,"SELECT id,targetKey,targetName,targetKind,capturedAt,price,levels,evalRet1d,evalRet3d,evalRet5d,evaluationEvidence FROM signals
            WHERE action IN ('strong_buy','buy','sell','strong_sell') AND price>0
              AND (evalRet1d IS NULL OR evalRet3d IS NULL OR evalRet5d IS NULL)
              AND coalesce(CASE WHEN json_valid(levels) THEN json_extract(levels,'$.quoteDate') END,date(capturedAt,'+8 hours'))<=?
            ORDER BY capturedAt DESC,rowid DESC LIMIT 500",[due])?;
        let (outcome, updates) = evaluate(
            &PositionEvidence {
                transaction: &tx,
                watch: &watch,
            },
            rows,
        )?;
        let mut stmt=tx.prepare("UPDATE signals SET evalRet1d=?,evalRet3d=?,evalRet5d=?,evaluationEvidence=?,evaluatedAt=? WHERE id=?")?;
        for row in updates {
            stmt.execute(params![
                row.returns[0],
                row.returns[1],
                row.returns[2],
                row.evidence.map(|value| value.to_string()),
                at,
                row.signal_id
            ])?;
        }
        drop(stmt);
        tx.commit()?;
        Ok(outcome)
    }
}
