//! SQLite 账本迁移。读写复用 Node 表结构，分开提供只读核对与事务写入入口。

mod console;
mod holding;
mod market_window;
mod position_evidence;
mod write;

pub use console::{ConsoleStateData, WatchUpdate};
pub use holding::{BasisConfirmation, PositionField, PositionUpdate, SaleReason};
pub use market_window::{SHADOW_HISTORY_DOMAIN, ShadowHistoryBase, ShadowMarketWindow};
mod market_publish;
mod scorecard;
mod shadow;
mod summary;
pub use market_publish::MarketSnapshotWrite;
pub use position_evidence::{PositionEvidence, PositionHistory};
pub use scorecard::ScorecardWrite;
pub use summary::{DueSummaryPlan, SummaryPlan};
pub use write::{
    BasisExpectation, BasisHistoryVersion, HoldingScanWrite, LedgerWriteError, LedgerWriter,
    PositionExpectation, PositionStatus, PositionWrite, SignalExpectation, SignalWrite,
    SnapshotVersion, TargetScanPause, TargetScanWrite, WatchInsert, WatchVersion,
};

use rusqlite::{Connection, Error, OpenFlags, Result, Transaction, types::ValueRef};
use serde::Serialize;
use serde_json::{Map, Number, Value};
use std::{path::Path, time::Duration};

pub type LedgerRow = Map<String, Value>;

/// 自选、实时快照、历史信号与送达回执来自同一读事务。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerSnapshot {
    pub watchlist: Vec<LedgerRow>,
    pub latest_signals: Vec<LedgerRow>,
    pub signal_history: Vec<LedgerRow>,
    pub signal_deliveries: Vec<LedgerRow>,
}

/// 核对现有账本，只接受调用方显式指定的 SQLite 文件。
pub struct LedgerReader {
    connection: Connection,
}

impl LedgerReader {
    /// 隔离控制面只展示持仓台账。实时行情由完整行情接口按证据另行交付。
    pub fn position_snapshot(&mut self) -> Result<Vec<LedgerRow>> {
        let tx = self.connection.transaction()?;
        let positions=read_rows(&tx,"SELECT id,code,market,secid,name,kind,enabled,decisionRevision,preferredStrategy,benchmarkCode,
            positionStatus,costPrice,holdingShares,positionOpenedAt,lastSellPrice,lastSellAt FROM watchlist ORDER BY enabled DESC,createdAt,rowid",[])?;
        tx.commit()?;
        Ok(positions)
    }

    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let connection = open_connection(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        Ok(Self { connection })
    }

    /// 用同一个 SQLite 快照读取账本关联表。旧分钟表与配置在此边界之外。
    pub fn snapshot(&mut self) -> Result<LedgerSnapshot> {
        let transaction = self.connection.transaction()?;
        let snapshot = LedgerSnapshot {
            watchlist: read_rows(
                &transaction,
                "SELECT * FROM watchlist ORDER BY enabled DESC, createdAt, rowid",
                [],
            )?,
            latest_signals: read_rows(
                &transaction,
                "SELECT * FROM latest_target_snapshots ORDER BY targetKey",
                [],
            )?,
            signal_history: read_rows(
                &transaction,
                "SELECT * FROM signals ORDER BY capturedAt DESC, rowid DESC",
                [],
            )?,
            signal_deliveries: read_rows(
                &transaction,
                "SELECT * FROM signal_deliveries ORDER BY signalId, channel",
                [],
            )?,
        };
        transaction.commit()?;
        Ok(snapshot)
    }
}

fn open_connection(path: impl AsRef<Path>, flags: OpenFlags) -> Result<Connection> {
    let connection = Connection::open_with_flags(path, flags)?;
    connection.busy_timeout(Duration::from_secs(4))?;
    Ok(connection)
}

/// 原样保留列名、NULL 和 JSON 文本，并报出不符合当前账本结构的列值。
fn read_rows(
    transaction: &Transaction<'_>,
    sql: &str,
    args: impl rusqlite::Params,
) -> Result<Vec<LedgerRow>> {
    let mut query = transaction.prepare(sql)?;
    let names = query
        .column_names()
        .into_iter()
        .map(str::to_owned)
        .collect::<Vec<_>>();
    query
        .query_map(args, |row| {
            names
                .iter()
                .enumerate()
                .map(|(index, name)| {
                    let raw = row.get_ref(index)?;
                    let invalid = || Error::InvalidColumnType(index, name.clone(), raw.data_type());
                    let value = match raw {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(value) => Value::from(value),
                        ValueRef::Real(value) => {
                            Value::Number(Number::from_f64(value).ok_or_else(invalid)?)
                        }
                        ValueRef::Text(value) => Value::String(
                            std::str::from_utf8(value)
                                .map_err(|_| invalid())?
                                .to_owned(),
                        ),
                        ValueRef::Blob(_) => return Err(invalid()),
                    };
                    Ok((name.clone(), value))
                })
                .collect()
        })?
        .collect()
}
