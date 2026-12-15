use crate::{LedgerRow, PositionEvidence, holding, open_connection, read_rows};
use finsoft_core::calendar::shanghai_time;
use finsoft_core::costs::TradingCosts;
use finsoft_core::holding_protection::{ChandelierCheckpoint, HoldingPeak};
use rusqlite::{
    Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior, named_params,
    params,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{error::Error, fmt, path::Path};

#[derive(Debug)]
pub enum LedgerWriteError {
    Database(rusqlite::Error),
    WatchChanged,
    WatchMissing,
    InitialPositionUnavailable,
    HistoryChanged,
    SnapshotChanged,
    PrefillExpired,
    SignalMissing,
    Invalid(&'static str),
}

impl fmt::Display for LedgerWriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Database(error) => write!(f, "SQLite 账本写入失败：{error}"),
            Self::WatchChanged => f.write_str("自选或持仓版本已更新"),
            Self::WatchMissing => f.write_str("自选标的不存在"),
            Self::InitialPositionUnavailable => f.write_str("只有从未建仓的空仓股票可以首次建仓"),
            Self::HistoryChanged => f.write_str("持仓基准所用日线已更新"),
            Self::SnapshotChanged => f.write_str("实时信号已更新"),
            Self::PrefillExpired => f.write_str("参考行情已更新、过期或暂停，请填写实际成交价。"),
            Self::SignalMissing => f.write_str("找不到要登记送达的信号"),
            Self::Invalid(message) => f.write_str(message),
        }
    }
}

impl Error for LedgerWriteError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        match self {
            Self::Database(error) => Some(error),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for LedgerWriteError {
    fn from(value: rusqlite::Error) -> Self {
        Self::Database(value)
    }
}

type WriteResult<T> = Result<T, LedgerWriteError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WatchVersion {
    pub id: String,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SnapshotVersion {
    pub id: String,
    pub captured_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BasisHistoryVersion {
    pub source_domain: String,
    pub valid: bool,
    pub price_revision: Option<i64>,
    pub last_date: Option<String>,
    pub last_stock_rebase_date: Option<String>,
}

/// 修改持仓基准时携带已经核验的行情版本或确认的无历史状态。
pub enum BasisExpectation<'a> {
    Preserve,
    Verify(Option<&'a BasisHistoryVersion>),
}

/// 同时校验自选版本和扫描器可独立更新的持仓字段。
pub struct PositionExpectation<'a> {
    pub watch: &'a WatchVersion,
    pub previous: &'a PositionWrite,
    pub basis: BasisExpectation<'a>,
}

/// 已通过证券身份校验的新自选，初始持仓状态由现有表默认值生成。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchInsert {
    pub id: String,
    pub code: String,
    pub market: String,
    pub secid: String,
    pub tencent_code: String,
    pub name: String,
    pub kind: String,
    pub enabled: i64,
    pub target_buy_price: Option<f64>,
    pub target_sell_price: Option<f64>,
    pub stop_loss_price: Option<f64>,
    pub preferred_strategy: String,
    pub benchmark_code: String,
    pub note: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PositionStatus {
    Flat,
    Holding,
    SoldWatch,
}

impl PositionStatus {
    fn as_str(self) -> &'static str {
        match self {
            Self::Flat => "flat",
            Self::Holding => "holding",
            Self::SoldWatch => "sold_watch",
        }
    }
}

/// 业务层核验后生成的完整持仓状态，首次建仓、加减仓、卖出和基准确认使用同一个写入边界。
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionWrite {
    pub position_status: PositionStatus,
    pub cost_price: Option<f64>,
    pub holding_shares: Option<f64>,
    pub locked_shares: Option<f64>,
    pub locked_shares_date: Option<String>,
    pub peak_price: Option<f64>,
    pub manual_peak_price: Option<f64>,
    pub position_opened_at: Option<String>,
    pub position_basis_at: Option<String>,
    pub position_basis_break_key: Option<String>,
    pub pending_valuation_rebase_date: Option<String>,
    pub trimmed_once: i64,
    pub last_sell_price: Option<f64>,
    pub last_sell_at: Option<String>,
    pub last_stop_loss_at: Option<String>,
    pub entry_day_peak: Option<f64>,
    pub peak_needs_review: i64,
    pub target_buy_price: Option<f64>,
    pub target_sell_price: Option<f64>,
    pub stop_loss_price: Option<f64>,
    pub stop_init_price: Option<f64>,
    pub stop_effective_price: Option<f64>,
    pub stop_stage: Option<String>,
    pub stop_anchor_basis_at: Option<String>,
    pub stop_last_finalized_date: Option<String>,
    pub stop_history_revision: Option<String>,
    pub stop_input_snapshot: Option<String>,
}

impl PositionWrite {
    fn valid(&self) -> bool {
        let prices = [
            self.cost_price,
            self.peak_price,
            self.manual_peak_price,
            self.entry_day_peak,
            self.target_buy_price,
            self.target_sell_price,
            self.stop_loss_price,
            self.last_sell_price,
            self.stop_init_price,
            self.stop_effective_price,
        ];
        let holding = self.position_status == PositionStatus::Holding;
        prices
            .into_iter()
            .flatten()
            .all(|value| value.is_finite() && value > 0.0)
            && self
                .holding_shares
                .is_none_or(|shares| holding && shares.is_finite() && shares >= 0.0)
            && self.locked_shares.is_none_or(|locked| {
                locked.is_finite()
                    && locked >= 0.0
                    && self.holding_shares.is_some_and(|shares| locked <= shares)
            })
            && self.position_opened_at.is_some() == holding
            && (holding
                || self.cost_price.is_none()
                    && self.peak_price.is_none()
                    && self.stop_stage.is_none())
            && matches!(self.trimmed_once, 0 | 1)
            && matches!(self.peak_needs_review, 0 | 1)
    }
}

/// 已通过行情时效和信号业务校验的待持久化结果。
#[derive(Debug, Clone)]
pub struct SignalWrite {
    pub id: String,
    pub target_key: String,
    pub target_name: String,
    pub target_kind: String,
    pub captured_at: String,
    pub price: Option<f64>,
    pub pct_change: Option<f64>,
    pub score: u8,
    pub action: String,
    pub action_label: String,
    pub confidence: u8,
    pub dimensions: Value,
    pub reasons: Vec<String>,
    pub risks: Vec<String>,
    pub levels: Map<String, Value>,
    pub short_term: Option<Value>,
}

/// 手动单标扫描一次提交行情诊断和信号，避免暂停与快照分离。
#[derive(Default)]
pub struct TargetScanWrite {
    pub signal: Option<SignalWrite>,
    pub pause: Option<TargetScanPause>,
    pub protection: HoldingScanWrite,
    pub archive: bool,
}

/// 只写扫描负责的峰值和检查点，用户编辑的持仓版本由外层事务核验。
#[derive(Default)]
pub struct HoldingScanWrite {
    pub peak: Option<HoldingPeak>,
    pub checkpoint: Option<ChandelierCheckpoint>,
}

pub struct TargetScanPause {
    pub reason: String,
    pub verification_required: bool,
    pub started_at: f64,
}

/// 扫描开始时读取的自选与实时信号版本，保存前在事务内复验。
pub struct SignalExpectation<'a> {
    pub watch: Option<&'a WatchVersion>,
    pub snapshot: Option<&'a SnapshotVersion>,
}

/// 现有账本的事务写入边界。调用方须在打开前取得唯一写入者资格。
pub struct LedgerWriter {
    pub(crate) connection: Connection,
}

impl LedgerWriter {
    pub fn open_existing(path: impl AsRef<Path>) -> WriteResult<Self> {
        let connection = open_connection(path, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        connection.pragma_update(None, "foreign_keys", true)?;
        Ok(Self { connection })
    }

    /// 新增空仓自选，重复的证券身份由原有唯一约束拒绝。
    pub fn insert_watch(&mut self, item: &WatchInsert) -> WriteResult<()> {
        if !matches!(item.kind.as_str(), "stock" | "etf")
            || !matches!(item.enabled, 0 | 1)
            || [
                &item.id,
                &item.code,
                &item.market,
                &item.secid,
                &item.tencent_code,
                &item.name,
                &item.created_at,
            ]
            .into_iter()
            .any(|value| value.trim().is_empty())
            || [
                item.target_buy_price,
                item.target_sell_price,
                item.stop_loss_price,
            ]
            .into_iter()
            .flatten()
            .any(|price| !price.is_finite() || price <= 0.0)
        {
            return Err(LedgerWriteError::Invalid("自选字段不完整或无效"));
        }
        self.connection.execute("INSERT INTO watchlist
            (id,code,market,secid,tencentCode,name,kind,enabled,targetBuyPrice,targetSellPrice,stopLossPrice,preferredStrategy,benchmarkCode,note,createdAt)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", params![
                item.id, item.code, item.market, item.secid, item.tencent_code, item.name, item.kind,
                item.enabled, item.target_buy_price, item.target_sell_price, item.stop_loss_price,
                item.preferred_strategy, item.benchmark_code, item.note, item.created_at,
            ])?;
        Ok(())
    }

    /// 从未建仓的股票按股数建立持仓，并在同笔事务写入上海交易日锁仓记录。
    pub fn open_initial_stock_position(
        &mut self,
        watch: &WatchVersion,
        cost: f64,
        shares: u32,
        now: i64,
    ) -> WriteResult<()> {
        if !(0.001..=100_000.0).contains(&cost) || !(1..=1_000_000_000).contains(&shares) {
            return Err(LedgerWriteError::Invalid("建仓价格或股数无效"));
        }
        let opened = shanghai_time(now).ok_or(LedgerWriteError::Invalid("建仓时间无效"))?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = load_watch(&tx, watch)?;
        if row.get("kind").and_then(Value::as_str) != Some("stock")
            || row.get("positionStatus").and_then(Value::as_str) != Some("flat")
            || row.get("hasOpenedPosition").and_then(Value::as_i64) != Some(0)
        {
            return Err(LedgerWriteError::InitialPositionUnavailable);
        }
        let old = decode_position(row)?;
        let shares = f64::from(shares);
        let next = PositionWrite {
            position_status: PositionStatus::Holding,
            cost_price: Some(cost),
            holding_shares: Some(shares),
            locked_shares: Some(shares),
            locked_shares_date: Some(opened.date_naive().to_string()),
            peak_price: Some(cost),
            manual_peak_price: None,
            position_opened_at: Some(opened.to_utc().format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()),
            position_basis_at: None,
            position_basis_break_key: None,
            trimmed_once: 0,
            entry_day_peak: None,
            peak_needs_review: 0,
            stop_init_price: None,
            stop_effective_price: None,
            stop_stage: None,
            stop_anchor_basis_at: None,
            stop_last_finalized_date: None,
            stop_history_revision: None,
            stop_input_snapshot: None,
            ..old
        };
        update_position_row(&tx, watch, &next)?;
        tx.commit()?;
        Ok(())
    }

    /// 根据本事务读取的仓位登记减仓，保留吊灯检查点并更新输入快照。
    pub fn reduce_position(
        &mut self,
        watch: &WatchVersion,
        remaining: u32,
        trimmed_once: Option<bool>,
        costs: TradingCosts,
        now: i64,
    ) -> WriteResult<()> {
        let now = shanghai_time(now).ok_or(LedgerWriteError::Invalid("减仓时间无效"))?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let position = holding::reduce(
            decode_position(load_watch(&tx, watch)?)?,
            remaining,
            trimmed_once,
            costs,
            now,
        )?;
        update_position_row(&tx, watch, &position)?;
        tx.commit()?;
        Ok(())
    }

    /// 基准凭证与日线在同一事务比对，完成后重置估值和保护线。
    pub fn confirm_position_basis(
        &mut self,
        watch: &WatchVersion,
        request: holding::BasisConfirmation<'_>,
        now: i64,
    ) -> WriteResult<()> {
        let now = shanghai_time(now).ok_or(LedgerWriteError::Invalid("基准确认时间无效"))?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = load_watch(&tx, watch)?;
        let evidence = holding_basis_evidence(&tx, &row)?;
        let position = holding::confirm(decode_position(row)?, evidence.as_deref(), request, now)?;
        update_position_row(&tx, watch, &position)?;
        tx.commit()?;
        Ok(())
    }

    /// 原子登记外部已成交的清仓。用成交时间同时更新卖出记录和实际止损冷却起点。
    pub fn record_position_sale(
        &mut self,
        watch: &WatchVersion,
        price: f64,
        reason: holding::SaleReason,
        executed_at: i64,
    ) -> WriteResult<()> {
        let executed_at =
            shanghai_time(executed_at).ok_or(LedgerWriteError::Invalid("卖出成交时间无效"))?;
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = load_watch(&tx, watch)?;
        let strategy = row
            .get("preferredStrategy")
            .and_then(Value::as_str)
            .ok_or(LedgerWriteError::Invalid("SQLite 持仓记录缺少策略"))?
            .to_owned();
        let position =
            holding::record_sale(decode_position(row)?, &strategy, price, reason, executed_at)?;
        update_position_row(&tx, watch, &position)?;
        tx.commit()?;
        Ok(())
    }

    /// 以编辑页面读取的版本写入持仓。状态转换与基准复验共用一个事务。
    pub fn update_watch_position(
        &mut self,
        watch: &WatchVersion,
        request: &holding::PositionUpdate,
        costs: TradingCosts,
        now: i64,
    ) -> WriteResult<()> {
        self.update_checked_position(watch, request, costs, || now, |_, _| Ok(()))?;
        Ok(())
    }

    /// 取得写锁再取时钟、复验成交价，返回该事务实际提交的持仓行。
    pub fn update_checked_position(
        &mut self,
        watch: &WatchVersion,
        request: &holding::PositionUpdate,
        costs: TradingCosts,
        clock: impl FnOnce() -> i64,
        check: impl FnOnce(&PositionEvidence<'_, '_>, i64) -> WriteResult<()>,
    ) -> WriteResult<LedgerRow> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = watch_record(&tx, &watch.id)?;
        let now_ms = clock();
        let now = shanghai_time(now_ms).ok_or(LedgerWriteError::Invalid("持仓登记时间无效"))?;
        check(
            &PositionEvidence {
                transaction: &tx,
                watch: &row,
            },
            now_ms,
        )?;
        check_watch_revision(&row, watch)?;
        let evidence = if request.confirm_current_basis
            && request.position_status == PositionStatus::Holding
        {
            holding_basis_evidence(&tx, &row)?
        } else {
            None
        };
        let strategy = row
            .get("preferredStrategy")
            .and_then(Value::as_str)
            .ok_or(LedgerWriteError::Invalid("SQLite 持仓记录缺少策略"))?
            .to_owned();
        let position = holding::apply_update(
            decode_position(row)?,
            &strategy,
            evidence.as_deref(),
            request,
            costs,
            now,
        )?;
        update_position_row(&tx, watch, &position)?;
        let saved = watch_record(&tx, &watch.id)?;
        tx.commit()?;
        Ok(saved)
    }

    /// 原子更新持仓和保护线字段。版本不符时整笔更新被拒绝。
    pub fn save_position(
        &mut self,
        position: &PositionWrite,
        expected: PositionExpectation<'_>,
    ) -> WriteResult<()> {
        if !position.valid() {
            return Err(LedgerWriteError::Invalid("持仓字段不完整或无效"));
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_position_expectation(&tx, position, &expected)?;
        update_position_row(&tx, expected.watch, position)?;
        tx.commit()?;
        Ok(())
    }

    /// 同事务发布历史归档和最新快照。发布失败时不会遗留半条记录。
    pub fn save_signal(
        &mut self,
        signal: &SignalWrite,
        expected: SignalExpectation<'_>,
        archive: bool,
    ) -> WriteResult<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        require_signal_expectation(&tx, signal, expected)?;
        write_signal_rows(&tx, signal, archive)?;
        tx.commit()?;
        Ok(())
    }

    /// 手动扫描从事务内读取当前持仓、行情和最新信号，并原子写入新归档及暂停状态。
    pub fn record_target_scan<T>(
        &mut self,
        watch: &WatchVersion,
        evaluate: impl FnOnce(&PositionEvidence<'_, '_>) -> WriteResult<(T, TargetScanWrite)>,
    ) -> WriteResult<T> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let row = load_existing_watch(&tx, watch)?;
        if row["enabled"].as_i64() != Some(1) {
            return Err(LedgerWriteError::WatchChanged);
        }
        let target = row["secid"]
            .as_str()
            .ok_or(LedgerWriteError::Invalid("自选缺少证券标识"))?;
        let (outcome, updates) = evaluate(&PositionEvidence {
            transaction: &tx,
            watch: &row,
        })?;
        write_holding_protection(&tx, watch, updates.protection)?;
        if let Some(signal) = updates.signal {
            if signal.target_key != target
                || signal.levels.get("watchId").and_then(Value::as_str) != Some(&watch.id)
                || signal
                    .levels
                    .get("decisionRevision")
                    .and_then(Value::as_i64)
                    != Some(watch.revision)
            {
                return Err(LedgerWriteError::WatchChanged);
            }
            write_signal_rows(&tx, &signal, updates.archive)?;
        }
        if let Some(pause) = updates.pause {
            if pause.reason.is_empty() {
                tx.execute("DELETE FROM market_scan_pauses WHERE targetKey=?", [target])?;
            } else {
                tx.execute("INSERT INTO market_scan_pauses (targetKey,watchId,reason,verificationRequired,startedAt)
                    VALUES (?1,?2,?3,?4,?5) ON CONFLICT(targetKey) DO UPDATE SET watchId=excluded.watchId,
                    reason=excluded.reason,verificationRequired=excluded.verificationRequired,startedAt=excluded.startedAt",
                    params![target, watch.id, pause.reason, pause.verification_required, pause.started_at])?;
            }
        }
        tx.commit()?;
        Ok(outcome)
    }

    /// 原子登记逐通道送达，同一信号与通道重试时保留首次送达时间。
    pub fn record_delivery(
        &mut self,
        signal: &SnapshotVersion,
        email_status: &str,
        channels: &[&str],
        delivered_at: i64,
    ) -> WriteResult<()> {
        if channels.is_empty()
            || channels.iter().any(|channel| channel.trim().is_empty())
            || delivered_at < 0
        {
            return Err(LedgerWriteError::Invalid("送达通道或时间无效"));
        }
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(PIN_SNAPSHOT, params![signal.id, signal.captured_at])?;
        if tx.execute(
            "UPDATE signals SET emailed=1,emailStatus=? WHERE id=? AND capturedAt=?",
            params![email_status, signal.id, signal.captured_at],
        )? != 1
        {
            return Err(LedgerWriteError::SignalMissing);
        }
        tx.execute(
            "UPDATE latest_target_snapshots SET emailed=1,emailStatus=? WHERE signalId=? AND capturedAt=?",
            params![email_status, signal.id, signal.captured_at],
        )?;
        for channel in channels {
            tx.execute(
                "INSERT INTO signal_deliveries (signalId,channel,deliveredAt) VALUES (?,?,?)\n\
                        ON CONFLICT(signalId,channel) DO NOTHING",
                params![signal.id, channel, delivered_at],
            )?;
            // 回执迟到时仍保留历史，只有当前持仓的退出可以推进通道状态。
            tx.execute("INSERT INTO alert_state (targetKey,channel,positionKey,lastAction,lastScore,lastSeenScore,
                lastAlertedAt,lastAlertAction,lastAlertSignalId)
                SELECT s.targetKey,?,w.id||':holding:'||coalesce(w.positionOpenedAt,''),s.action,s.score,s.score,?,s.action,s.signalId
                FROM latest_target_snapshots s JOIN watchlist w ON w.secid=s.targetKey
                WHERE s.signalId=? AND s.capturedAt=? AND w.enabled=1 AND w.positionStatus='holding'
                AND w.id=json_extract(s.levels,'$.watchId') AND w.decisionRevision=json_extract(s.levels,'$.decisionRevision')
                AND json_extract(s.levels,'$.decisionBasis')='chandelier_exit'
                ON CONFLICT(targetKey,channel) DO UPDATE SET positionKey=excluded.positionKey,lastAction=excluded.lastAction,
                    lastScore=excluded.lastScore,lastSeenScore=excluded.lastSeenScore,lastAlertedAt=excluded.lastAlertedAt,
                    lastAlertAction=excluded.lastAlertAction,lastAlertSignalId=excluded.lastAlertSignalId,failCount=0,retryAfter=0,seenHoldSinceAlert=0
                WHERE alert_state.positionKey<>excluded.positionKey OR alert_state.lastAlertedAt<=excluded.lastAlertedAt",
                params![channel,delivered_at,signal.id,signal.captured_at])?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn load_watch(tx: &Transaction<'_>, watch: &WatchVersion) -> WriteResult<crate::LedgerRow> {
    load_existing_watch(tx, watch).map_err(|error| match error {
        LedgerWriteError::WatchMissing => LedgerWriteError::WatchChanged,
        other => other,
    })
}

fn load_existing_watch(
    tx: &Transaction<'_>,
    watch: &WatchVersion,
) -> WriteResult<crate::LedgerRow> {
    let row = watch_record(tx, &watch.id)?;
    check_watch_revision(&row, watch)?;
    Ok(row)
}

fn watch_record(tx: &Transaction<'_>, id: &str) -> WriteResult<LedgerRow> {
    read_rows(tx, "SELECT * FROM watchlist WHERE id=?", [id])?
        .pop()
        .ok_or(LedgerWriteError::WatchMissing)
}

fn check_watch_revision(row: &LedgerRow, watch: &WatchVersion) -> WriteResult<()> {
    if row.get("decisionRevision").and_then(Value::as_i64) != Some(watch.revision) {
        return Err(LedgerWriteError::WatchChanged);
    }
    Ok(())
}

fn holding_basis_evidence(
    tx: &Transaction<'_>,
    row: &crate::LedgerRow,
) -> WriteResult<Option<String>> {
    if row.get("positionStatus").and_then(Value::as_str) != Some("holding") {
        return Ok(None);
    }
    let symbol = row
        .get("tencentCode")
        .and_then(Value::as_str)
        .ok_or(LedgerWriteError::Invalid("SQLite 持仓记录缺少行情代码"))?;
    Ok(tx
        .query_row(
            "SELECT snapshot FROM market_daily_history WHERE symbol=?",
            [symbol],
            |row| row.get(0),
        )
        .optional()?)
}

fn decode_position(row: crate::LedgerRow) -> WriteResult<PositionWrite> {
    serde_json::from_value(Value::Object(row))
        .map_err(|_| LedgerWriteError::Invalid("SQLite 持仓记录无法解析"))
}

fn update_position_row(
    tx: &Transaction<'_>,
    watch: &WatchVersion,
    position: &PositionWrite,
) -> WriteResult<()> {
    let changed = tx.execute(POSITION_UPDATE, named_params! {
        ":id": watch.id, ":revision": watch.revision, ":status": position.position_status.as_str(),
        ":cost": position.cost_price, ":shares": position.holding_shares, ":locked": position.locked_shares,
        ":locked_date": position.locked_shares_date, ":peak": position.peak_price, ":manual_peak": position.manual_peak_price,
        ":opened": position.position_opened_at, ":basis": position.position_basis_at, ":break_key": position.position_basis_break_key,
        ":pending_rebase": position.pending_valuation_rebase_date, ":trimmed": position.trimmed_once, ":last_sell": position.last_sell_price,
        ":sold_at": position.last_sell_at, ":last_stop": position.last_stop_loss_at, ":entry_peak": position.entry_day_peak,
        ":peak_review": position.peak_needs_review, ":buy_target": position.target_buy_price, ":sell_target": position.target_sell_price,
        ":stop_loss": position.stop_loss_price, ":init_stop": position.stop_init_price, ":effective_stop": position.stop_effective_price,
        ":stop_stage": position.stop_stage, ":stop_basis": position.stop_anchor_basis_at, ":stop_finalized": position.stop_last_finalized_date,
        ":stop_history": position.stop_history_revision, ":stop_input": position.stop_input_snapshot,
    })?;
    if changed != 1 {
        return Err(LedgerWriteError::WatchChanged);
    }
    Ok(())
}

fn require_position_expectation(
    tx: &Transaction<'_>,
    proposed: &PositionWrite,
    expected: &PositionExpectation<'_>,
) -> WriteResult<()> {
    let row = load_watch(tx, expected.watch)?;
    let symbol = row
        .get("tencentCode")
        .and_then(Value::as_str)
        .ok_or(LedgerWriteError::Invalid("SQLite 持仓记录缺少行情代码"))?
        .to_owned();
    let current = decode_position(row)?;
    if &current != expected.previous {
        return Err(LedgerWriteError::WatchChanged);
    }

    match expected.basis {
        BasisExpectation::Preserve
            if proposed.position_status == PositionStatus::Holding
                && (proposed.position_basis_at != current.position_basis_at
                    || proposed.position_basis_break_key != current.position_basis_break_key) =>
        {
            return Err(LedgerWriteError::Invalid(
                "确认持仓基准时必须携带当次行情凭证",
            ));
        }
        BasisExpectation::Verify(version) => {
            let actual = tx.query_row("SELECT sourceDomain,valid,json_extract(snapshot,'$.priceRevision'),
                json_extract(snapshot,'$.raw[#-1].date'),json_extract(snapshot,'$.lastStockRebaseDate')
                FROM market_daily_history WHERE symbol=?", [&symbol], |row| Ok(BasisHistoryVersion {
                    source_domain: row.get(0)?, valid: row.get(1)?, price_revision: row.get(2)?, last_date: row.get(3)?,
                    last_stock_rebase_date:row.get(4)?,
                })).optional()?;
            if actual.as_ref() != version {
                return Err(LedgerWriteError::HistoryChanged);
            }
        }
        BasisExpectation::Preserve => {}
    }
    Ok(())
}

fn require_signal_expectation(
    tx: &Transaction<'_>,
    signal: &SignalWrite,
    expected: SignalExpectation<'_>,
) -> WriteResult<()> {
    if let Some(watch) = expected.watch {
        let revision: Option<i64> = tx
            .query_row(
                "SELECT decisionRevision FROM watchlist WHERE id=? AND secid=? AND enabled=1",
                params![watch.id, signal.target_key],
                |row| row.get(0),
            )
            .optional()?;
        if revision != Some(watch.revision)
            || signal.levels.get("watchId").and_then(Value::as_str) != Some(watch.id.as_str())
            || signal
                .levels
                .get("decisionRevision")
                .and_then(Value::as_i64)
                != Some(watch.revision)
        {
            return Err(LedgerWriteError::WatchChanged);
        }
    } else if signal.target_key != "MARKET" {
        return Err(LedgerWriteError::Invalid("标的信号必须携带自选版本"));
    }
    let current = tx
        .query_row(
            "SELECT signalId,capturedAt FROM latest_target_snapshots WHERE targetKey=?",
            [&signal.target_key],
            |row| {
                Ok(SnapshotVersion {
                    id: row.get(0)?,
                    captured_at: row.get(1)?,
                })
            },
        )
        .optional()?;
    if current.as_ref() != expected.snapshot {
        return Err(LedgerWriteError::SnapshotChanged);
    }
    if current.as_ref().is_some_and(|previous| {
        previous.id == signal.id && previous.captured_at == signal.captured_at
    }) {
        return Err(LedgerWriteError::SnapshotChanged);
    }
    Ok(())
}

fn write_holding_protection(
    tx: &Transaction<'_>,
    watch: &WatchVersion,
    write: HoldingScanWrite,
) -> WriteResult<()> {
    if let Some(peak) = write.peak {
        let changed = tx.execute(
            "UPDATE watchlist SET peakPrice=?,entryDayPeak=?,peakNeedsReview=?
            WHERE id=? AND decisionRevision=? AND positionStatus='holding'",
            params![
                peak.price,
                peak.entry_day,
                peak.needs_review,
                watch.id,
                watch.revision
            ],
        )?;
        if changed != 1 {
            return Err(LedgerWriteError::WatchChanged);
        }
    }
    if let Some(stop) = write.checkpoint {
        let changed = tx.execute(
            "UPDATE watchlist SET stopInitPrice=?,stopEffectivePrice=?,stopStage=?,
            stopAnchorBasisAt=?,stopLastFinalizedDate=?,stopHistoryRevision=?,stopInputSnapshot=?
            WHERE id=? AND decisionRevision=? AND positionStatus='holding'",
            params![
                stop.stop_init_price,
                stop.stop_effective_price,
                stop.stop_stage,
                stop.stop_anchor_basis_at,
                stop.stop_last_finalized_date.map(|date| date.to_string()),
                stop.stop_history_revision,
                stop.stop_input_snapshot,
                watch.id,
                watch.revision
            ],
        )?;
        if changed != 1 {
            return Err(LedgerWriteError::WatchChanged);
        }
    }
    Ok(())
}

fn insert_signal(tx: &Transaction<'_>, sql: &str, signal: &SignalWrite) -> WriteResult<()> {
    tx.execute(sql, named_params! {
        ":id": signal.id, ":key": signal.target_key, ":name": signal.target_name, ":kind": signal.target_kind,
        ":captured": signal.captured_at, ":price": signal.price, ":change": signal.pct_change, ":score": signal.score,
        ":action": signal.action, ":label": signal.action_label, ":confidence": signal.confidence,
        ":dimensions": serde_json::to_string(&signal.dimensions).map_err(|_| LedgerWriteError::Invalid("信号维度无法序列化"))?,
        ":reasons": serde_json::to_string(&signal.reasons).map_err(|_| LedgerWriteError::Invalid("信号原因无法序列化"))?,
        ":risks": serde_json::to_string(&signal.risks).map_err(|_| LedgerWriteError::Invalid("信号风险无法序列化"))?,
        ":levels": serde_json::to_string(&signal.levels).map_err(|_| LedgerWriteError::Invalid("信号凭证无法序列化"))?,
        ":short_term": signal.short_term.as_ref().map(Value::to_string),
    })?;
    Ok(())
}

pub(crate) fn write_signal_rows(
    tx: &Transaction<'_>,
    signal: &SignalWrite,
    archive: bool,
) -> WriteResult<()> {
    if signal.id.trim().is_empty()
        || signal.captured_at.is_empty()
        || !(signal.dimensions.is_array() || signal.dimensions.is_object())
        || signal.score > 100
        || signal.confidence > 100
        || signal
            .price
            .is_some_and(|price| !price.is_finite() || price <= 0.0)
        || signal.pct_change.is_some_and(|change| !change.is_finite())
    {
        return Err(LedgerWriteError::Invalid("信号字段不完整或无效"));
    }
    let id_in_use: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM signals WHERE id=?1) OR
            EXISTS(SELECT 1 FROM latest_target_snapshots WHERE signalId=?1 AND (?4 OR targetKey<>?2 OR action<>?3))",
        params![signal.id, signal.target_key, signal.action, archive], |row| row.get(0),
    )?;
    if id_in_use {
        return Err(LedgerWriteError::SnapshotChanged);
    }
    if archive {
        insert_signal(tx, INSERT_HISTORY, signal)?;
        tx.execute(
            "DELETE FROM signals WHERE id NOT IN (
            SELECT id FROM signals ORDER BY capturedAt DESC, rowid DESC LIMIT 1500)",
            [],
        )?;
    }
    insert_signal(tx, UPSERT_SNAPSHOT, signal)
}

const POSITION_UPDATE: &str = "UPDATE watchlist SET
 positionStatus=:status,hasOpenedPosition=CASE WHEN hasOpenedPosition<>0 OR :status<>'flat' THEN 1 ELSE 0 END,
 costPrice=:cost,holdingShares=:shares,lockedShares=:locked,lockedSharesDate=:locked_date,
 peakPrice=:peak,manualPeakPrice=:manual_peak,positionOpenedAt=:opened,positionBasisAt=:basis,positionBasisBreakKey=:break_key,
 pendingValuationRebaseDate=:pending_rebase,trimmedOnce=:trimmed,lastSellPrice=:last_sell,lastSellAt=:sold_at,lastStopLossAt=:last_stop,
 entryDayPeak=:entry_peak,peakNeedsReview=:peak_review,targetBuyPrice=:buy_target,targetSellPrice=:sell_target,stopLossPrice=:stop_loss,
 stopInitPrice=:init_stop,stopEffectivePrice=:effective_stop,stopStage=:stop_stage,stopAnchorBasisAt=:stop_basis,
 stopLastFinalizedDate=:stop_finalized,stopHistoryRevision=:stop_history,stopInputSnapshot=:stop_input,
 legacyStrategyMigrated=CASE WHEN :status='holding' THEN legacyStrategyMigrated END,decisionRevision=decisionRevision+1
 WHERE id=:id AND decisionRevision=:revision";

const INSERT_HISTORY: &str = "INSERT INTO signals
 (id,targetKey,targetName,targetKind,capturedAt,price,pctChange,score,action,actionLabel,confidence,dimensions,reasons,risks,levels,shortTerm)
 VALUES (:id,:key,:name,:kind,:captured,:price,:change,:score,:action,:label,:confidence,:dimensions,:reasons,:risks,:levels,:short_term)";

const UPSERT_SNAPSHOT: &str = "INSERT INTO latest_target_snapshots
 (signalId,targetKey,targetName,targetKind,capturedAt,price,pctChange,score,action,actionLabel,confidence,dimensions,reasons,risks,levels,shortTerm)
 VALUES (:id,:key,:name,:kind,:captured,:price,:change,:score,:action,:label,:confidence,:dimensions,:reasons,:risks,:levels,:short_term)
 ON CONFLICT(targetKey) DO UPDATE SET signalId=excluded.signalId,targetName=excluded.targetName,targetKind=excluded.targetKind,
 capturedAt=excluded.capturedAt,price=excluded.price,pctChange=excluded.pctChange,score=excluded.score,action=excluded.action,
 actionLabel=excluded.actionLabel,confidence=excluded.confidence,dimensions=excluded.dimensions,reasons=excluded.reasons,
 risks=excluded.risks,levels=excluded.levels,shortTerm=excluded.shortTerm,
 llmReview=CASE WHEN latest_target_snapshots.signalId=excluded.signalId THEN latest_target_snapshots.llmReview END,
 emailed=CASE WHEN latest_target_snapshots.signalId=excluded.signalId THEN latest_target_snapshots.emailed ELSE 0 END,
 emailStatus=CASE WHEN latest_target_snapshots.signalId=excluded.signalId THEN latest_target_snapshots.emailStatus ELSE '' END";

pub(crate) const PIN_SNAPSHOT: &str = "INSERT INTO signals
 (id,targetKey,targetName,targetKind,capturedAt,price,pctChange,score,action,actionLabel,confidence,dimensions,reasons,risks,levels,
  llmReview,emailed,emailStatus,shortTerm)
 SELECT signalId,targetKey,targetName,targetKind,capturedAt,price,pctChange,score,action,actionLabel,confidence,dimensions,reasons,
  risks,levels,llmReview,emailed,emailStatus,shortTerm FROM latest_target_snapshots WHERE signalId=? AND capturedAt=?
 ON CONFLICT(id) DO NOTHING";
