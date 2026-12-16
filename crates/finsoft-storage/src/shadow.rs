use crate::{LedgerReader, LedgerWriteError, LedgerWriter, open_connection};
use rusqlite::{OpenFlags, OptionalExtension};
use std::path::Path;

const MARKER: &str = "rustShadowLedger";
const NATIVE_PRODUCTION_MARKER: &str = "rustNativeLedger";
const VERIFICATION_URL_KEY: &str = "marketVerificationUrl";

impl LedgerReader {
    /// 执行 SQLite `PRAGMA quick_check` 验证账本页结构完整性（用于切换前备份与回退验收）。
    pub fn quick_check(&self) -> rusqlite::Result<bool> {
        let result: String = self
            .connection
            .query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        Ok(result.eq_ignore_ascii_case("ok"))
    }
}

impl LedgerWriter {
    /// 对任意现存 SQLite 账本做一致性 `VACUUM INTO` 备份（不删除表、不写入影子标记），
    /// 供正式切换前备份及回退恢复使用。目标路径必须是尚不存在的新文件。
    pub fn backup_consistent(
        source: impl AsRef<Path>,
        destination: impl AsRef<Path>,
    ) -> Result<(), LedgerWriteError> {
        let destination = destination.as_ref();
        let path = destination
            .to_str()
            .ok_or(LedgerWriteError::Invalid("备份账本路径无效"))?;
        if destination.exists() {
            return Err(LedgerWriteError::Invalid("备份账本目标已存在"));
        }
        let read = open_connection(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        read.execute("VACUUM INTO ?", [path])?;
        Ok(())
    }

    /// 清除影子/原生切库标记及 Rust 专属行情缓存域行，供回退给旧版 Node 干净挂载。
    /// 严格保留自选、持仓、历史信号、送达回执、计划与其它配置项。
    pub fn clear_shadow_marker(&mut self) -> Result<(), LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute(
            "DELETE FROM settings WHERE key IN (?,?)",
            [MARKER, NATIVE_PRODUCTION_MARKER],
        )?;
        tx.execute(
            "DELETE FROM market_daily_history WHERE sourceDomain=?",
            [crate::SHADOW_HISTORY_DOMAIN],
        )?;
        tx.execute(
            "DELETE FROM market_daily_references WHERE sourceDomain=?",
            [crate::SHADOW_HISTORY_DOMAIN],
        )?;
        tx.execute(
            "DELETE FROM market_daily_price_conflicts WHERE sourceDomain=?",
            [crate::SHADOW_HISTORY_DOMAIN],
        )?;
        tx.execute(
            "DELETE FROM market_rotation_history WHERE sourceDomain=?",
            [crate::SHADOW_HISTORY_DOMAIN],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// 正式生产切换时的一次性幂等迁移：清理旧 Node 写入的非 Rust 行情缓存表，
    /// 保留 100% 自选、持仓、历史信号、送达回执、Cron 计划与其余设置，并写入原生账本标记。
    pub fn migrate_legacy_market_cache(&mut self) -> Result<usize, LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let already: Option<String> = tx
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [NATIVE_PRODUCTION_MARKER],
                |row| row.get(0),
            )
            .optional()?;
        let legacy_rows: i64 = tx.query_row(
            "SELECT COUNT(1) FROM market_daily_history WHERE sourceDomain != ?",
            [crate::SHADOW_HISTORY_DOMAIN],
            |row| row.get(0),
        )?;
        if already.as_deref() == Some("1") && legacy_rows == 0 {
            tx.commit()?;
            return Ok(0);
        }
        tx.execute_batch(
            "DELETE FROM market_daily_history WHERE sourceDomain != 'rust-shadow';
             DELETE FROM market_daily_references WHERE sourceDomain != 'rust-shadow';
             DELETE FROM market_daily_price_conflicts WHERE sourceDomain != 'rust-shadow';
             DELETE FROM market_rotation_history WHERE sourceDomain != 'rust-shadow';
             DELETE FROM market_snapshots;
             DELETE FROM radar_snapshots;
             DELETE FROM latest_target_snapshots;
             DELETE FROM market_scan_pauses;",
        )?;
        tx.execute(
            "INSERT OR REPLACE INTO settings (key,value) VALUES (?,'1')",
            [NATIVE_PRODUCTION_MARKER],
        )?;
        tx.commit()?;
        Ok(legacy_rows.max(0) as usize)
    }

    /// 兼容旧版 Node 账本表结构与已归档的六套旧策略（对齐 `src/store.js#migrateRetiredWatchStrategies`）：
    /// 若缺少 `legacyStrategyMigrated` 列则幂等补齐，并将仍绑定旧策略的自选切换为 `auto`
    /// （持仓标的原策略名留存到 `legacyStrategyMigrated` 供前端提示确认），同时递增版本并清理旧告警冷却。
    pub fn migrate_retired_watchlist_strategies(&mut self) -> Result<usize, LedgerWriteError> {
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut cols = tx.prepare("PRAGMA table_info(watchlist)")?;
        let has_col = cols
            .query_map([], |row| row.get::<_, String>(1))?
            .filter_map(Result::ok)
            .any(|name| name == "legacyStrategyMigrated");
        drop(cols);
        if !has_col {
            tx.execute("ALTER TABLE watchlist ADD COLUMN legacyStrategyMigrated TEXT", [])?;
        }
        let mut stmt = tx.prepare(
            "SELECT secid FROM watchlist WHERE preferredStrategy IN (
                'market_vp_trend', 'adaptive_short', 'rsrs', 'dual_thrust', 'kalman_dtw', 'mean_reversion'
            )",
        )?;
        let secids: Vec<String> = stmt
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        drop(stmt);
        if !secids.is_empty() {
            tx.execute(
                "UPDATE watchlist
                    SET legacyStrategyMigrated = CASE WHEN positionStatus='holding' THEN preferredStrategy END,
                        preferredStrategy = 'auto',
                        decisionRevision = decisionRevision + 1
                  WHERE preferredStrategy IN (
                      'market_vp_trend', 'adaptive_short', 'rsrs', 'dual_thrust', 'kalman_dtw', 'mean_reversion'
                  )",
                [],
            )?;
            let mut clear = tx.prepare("DELETE FROM alert_state WHERE targetKey=?")?;
            for secid in &secids {
                clear.execute([secid])?;
            }
        }
        tx.commit()?;
        Ok(secids.len())
    }

    /// 是否已完成正式切换并由 Rust 原生引擎接管（非影子副本）。
    pub fn is_native_production(&self) -> Result<bool, LedgerWriteError> {
        let marker: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [NATIVE_PRODUCTION_MARKER],
                |row| row.get(0),
            )
            .optional()?;
        Ok(marker.as_deref() == Some("1"))
    }

    /// 用 SQLite 的一致性备份创建独立账本。原文件只读，生成文件由调用方指定且必须是新文件。
    pub fn create_shadow_copy(
        source: impl AsRef<Path>,
        destination: impl AsRef<Path>,
    ) -> Result<Self, LedgerWriteError> {
        let destination = destination.as_ref();
        let path = destination
            .to_str()
            .ok_or(LedgerWriteError::Invalid("影子账本路径无效"))?;
        if destination.exists() {
            return Err(LedgerWriteError::Invalid("影子账本目标已存在"));
        }
        let read = open_connection(source, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        read.execute("VACUUM INTO ?", [path])?;
        let mut writer = Self::open_existing(destination)?;
        let tx = writer.connection.transaction()?;
        tx.execute_batch("DELETE FROM market_daily_history;
            DELETE FROM market_daily_references; DELETE FROM market_daily_price_conflicts;
            DELETE FROM market_rotation_history; DELETE FROM market_snapshots; DELETE FROM radar_snapshots;
            DELETE FROM latest_target_snapshots; DELETE FROM market_scan_pauses")?;
        tx.execute(
            "INSERT OR REPLACE INTO settings (key,value) VALUES (?,'1')",
            [MARKER],
        )?;
        tx.commit()?;
        Ok(writer)
    }

    /// 完整计时器只在独立副本上运行。其它交易和测试入口继续按各自事务边界校验。
    pub fn is_shadow_copy(&self) -> Result<bool, LedgerWriteError> {
        let marker: Option<String> = self
            .connection
            .query_row("SELECT value FROM settings WHERE key=?", [MARKER], |row| {
                row.get(0)
            })
            .optional()?;
        Ok(marker.as_deref() == Some("1"))
    }

    /// 读取待处理的腾讯行情验证入口（与 Node `settings.marketVerificationUrl` 共用键名）。
    pub fn market_verification_url(&self) -> Result<Option<String>, LedgerWriteError> {
        let url: Option<String> = self
            .connection
            .query_row(
                "SELECT value FROM settings WHERE key=?",
                [VERIFICATION_URL_KEY],
                |row| row.get(0),
            )
            .optional()?;
        Ok(url.filter(|v| !v.is_empty()))
    }

    pub fn save_market_verification_url(&mut self, url: &str) -> Result<(), LedgerWriteError> {
        self.connection.execute(
            "INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)",
            [VERIFICATION_URL_KEY, url],
        )?;
        Ok(())
    }

    pub fn clear_market_verification_url(&mut self) -> Result<(), LedgerWriteError> {
        self.connection.execute(
            "DELETE FROM settings WHERE key=?",
            [VERIFICATION_URL_KEY],
        )?;
        Ok(())
    }
}
