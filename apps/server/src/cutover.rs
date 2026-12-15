//! 正式切换前一致性打包备份、目录完整性核验与双向回退防静默覆盖演练工具。
//! 对应蓝图 §四.4：
//! 1. 停止旧写入者和调度器（通过目录独占锁核验）后，将 `finsoft.sqlite`、`config.json` 与 `reviews/` 一致性打包；
//! 2. 核验自选、持仓、历史信号和复盘归档完整；
//! 3. 回退时先比对切换后新写入的持仓、自选、设置与复盘，默认完整保留新增变更，严禁静默覆盖。

use crate::directory::{CONFIG, DirectoryLease, LEDGER, copy_archive, require_plain_file};
use chrono::{DateTime, SecondsFormat};
use finsoft_ai::list_review_dates;
use finsoft_engine::config::Config;
use finsoft_storage::{LedgerReader, LedgerRow, LedgerWriter};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs, io,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

const MANIFEST_FILE: &str = "cutover-manifest.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryVerification {
    pub sqlite_integrity_ok: bool,
    pub is_shadow_copy: bool,
    pub watchlist_count: usize,
    pub holding_count: usize,
    pub signal_history_count: usize,
    pub review_dates: Vec<String>,
    pub sqlite_sha256: String,
    pub config_sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CutoverManifest {
    pub version: u32,
    pub created_at: String,
    pub source_dir: String,
    pub verification: DirectoryVerification,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HoldingDiff {
    pub secid: String,
    pub code: String,
    pub change: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PostCutoverDiff {
    pub added_watch_secids: Vec<String>,
    pub removed_watch_secids: Vec<String>,
    pub modified_holdings: Vec<HoldingDiff>,
    pub config_changed: bool,
    pub new_review_dates: Vec<String>,
}

impl PostCutoverDiff {
    pub fn has_mutations(&self) -> bool {
        !self.added_watch_secids.is_empty()
            || !self.removed_watch_secids.is_empty()
            || !self.modified_holdings.is_empty()
            || self.config_changed
            || !self.new_review_dates.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RollbackPolicy {
    /// 推荐策略：以切换后最新一致快照恢复（清除影子标记并合并历史复盘），完整保留 Rust 期间新增持仓、设置与复盘。
    PreservePostCutover,
    /// 严格还原切换前快照：仅当切换后无任何持仓/自选/设置/复盘新增或改动时允许执行，否则拒绝以防静默覆盖。
    StrictRestoreRejectIfDirty,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RollbackReport {
    pub restore_dir: String,
    pub preserved_post_cutover: bool,
    pub diff: PostCutoverDiff,
    pub verification: DirectoryVerification,
}

/// 核验一个数据目录（`finsoft.sqlite` 完整性、`config.json` 合法性、自选/持仓/信号与历史复盘）。
pub fn verify_data_directory(dir: &Path) -> io::Result<DirectoryVerification> {
    let dir = dir.canonicalize()?;
    let ledger_path = dir.join(LEDGER);
    let config_path = dir.join(CONFIG);
    require_plain_file(&ledger_path)?;
    require_plain_file(&config_path)?;
    Config::load(&config_path, None, None)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;

    let mut reader = LedgerReader::open(&ledger_path).map_err(io::Error::other)?;
    let sqlite_integrity_ok = reader.quick_check().map_err(io::Error::other)?;
    if !sqlite_integrity_ok {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "SQLite PRAGMA quick_check 未通过",
        ));
    }
    let state = reader.console_state().map_err(io::Error::other)?;
    let watchlist_count = state.watchlist.len();
    let holding_count = state
        .watchlist
        .iter()
        .filter(|row| row["positionStatus"] == "holding")
        .count();
    let signal_history_count = state.recent_signals.len();
    let writer_probe = LedgerWriter::open_existing(&ledger_path).map_err(io::Error::other)?;
    let is_shadow_copy = writer_probe.is_shadow_copy().map_err(io::Error::other)?;
    drop(writer_probe);
    drop(reader);

    let review_dates = list_review_dates(&dir.join("reviews"));
    Ok(DirectoryVerification {
        sqlite_integrity_ok,
        is_shadow_copy,
        watchlist_count,
        holding_count,
        signal_history_count,
        review_dates,
        sqlite_sha256: sha256_file(&ledger_path)?,
        config_sha256: sha256_file(&config_path)?,
    })
}

/// 在旧服务停止（取得目录独占锁）后，一致性打包备份 `finsoft.sqlite` + `config.json` + `reviews/` + 校验清单。
pub fn create_cutover_backup(
    source_dir: &Path,
    backup_dir: &Path,
) -> io::Result<CutoverManifest> {
    let source = source_dir.canonicalize()?;
    let _source_lease = DirectoryLease::acquire(&source)?;
    require_plain_file(&source.join(CONFIG))?;
    require_plain_file(&source.join(LEDGER))?;
    Config::load(&source.join(CONFIG), None, None)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err.to_string()))?;

    let target = create_fresh_dir(&source, backup_dir)?;
    let _target_lease = DirectoryLease::acquire(&target)?;
    fs::copy(source.join(CONFIG), target.join(CONFIG))?;
    let reviews_src = source.join("reviews");
    match fs::symlink_metadata(&reviews_src) {
        Ok(_) => copy_archive(&reviews_src, &target.join("reviews"))?,
        Err(err) if err.kind() == io::ErrorKind::NotFound => (),
        Err(err) => return Err(err),
    }
    LedgerWriter::backup_consistent(source.join(LEDGER), target.join(LEDGER))
        .map_err(|err| io::Error::other(err.to_string()))?;

    let verification = verify_data_directory(&target)?;
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as i64);
    let created_at = DateTime::from_timestamp_millis(now_ms)
        .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
        .unwrap_or_default();
    let manifest = CutoverManifest {
        version: 1,
        created_at,
        source_dir: source.display().to_string(),
        verification,
    };
    let text = serde_json::to_string_pretty(&manifest)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    fs::write(target.join(MANIFEST_FILE), format!("{text}\n"))?;
    Ok(manifest)
}

/// 比对切换前备份与切换后目录的持仓、自选、配置与复盘差异，按策略生成独立回退目录。
/// `StrictRestoreRejectIfDirty` 在存在任何新增/修改记录时拒绝覆盖，杜绝静默丢数据。
pub fn prepare_rollback(
    pre_backup_dir: &Path,
    post_cutover_dir: &Path,
    restore_dir: &Path,
    policy: RollbackPolicy,
) -> io::Result<RollbackReport> {
    let pre = pre_backup_dir.canonicalize()?;
    let post = post_cutover_dir.canonicalize()?;
    let _post_lease = DirectoryLease::acquire(&post)?;

    let pre_v = verify_data_directory(&pre)?;
    let post_v = verify_data_directory(&post)?;
    let diff = diff_directories(&pre, &post, &pre_v, &post_v)?;

    if policy == RollbackPolicy::StrictRestoreRejectIfDirty && diff.has_mutations() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            format!(
                "检测到切换后新增或修改的记录，拒绝静默覆盖回退（新增自选={}，移除自选={}，持仓/策略变更={}，配置变更={}，新增复盘={}）；请改用保留变更模式",
                diff.added_watch_secids.len(),
                diff.removed_watch_secids.len(),
                diff.modified_holdings.len(),
                diff.config_changed,
                diff.new_review_dates.len(),
            ),
        ));
    }

    let source_for_restore = match policy {
        RollbackPolicy::PreservePostCutover => &post,
        RollbackPolicy::StrictRestoreRejectIfDirty => &pre,
    };
    let target = create_fresh_dir(source_for_restore, restore_dir)?;
    let _target_lease = DirectoryLease::acquire(&target)?;

    fs::copy(source_for_restore.join(CONFIG), target.join(CONFIG))?;
    LedgerWriter::backup_consistent(source_for_restore.join(LEDGER), target.join(LEDGER))
        .map_err(|err| io::Error::other(err.to_string()))?;

    // 确保恢复出的目录不携带影子标记，便于旧版 Node 或正式生产直接挂载读取。
    let mut writer =
        LedgerWriter::open_existing(target.join(LEDGER)).map_err(|err| io::Error::other(err.to_string()))?;
    writer
        .clear_shadow_marker()
        .map_err(|err| io::Error::other(err.to_string()))?;
    drop(writer);

    // 合并历史复盘归档：保留模式保留 pre + post 全部日期（同日以 post 为准）。
    match policy {
        RollbackPolicy::PreservePostCutover => {
            merge_reviews_dir(&pre.join("reviews"), &target.join("reviews"))?;
            merge_reviews_dir(&post.join("reviews"), &target.join("reviews"))?;
        }
        RollbackPolicy::StrictRestoreRejectIfDirty => {
            if pre.join("reviews").is_dir() {
                copy_archive(&pre.join("reviews"), &target.join("reviews"))?;
            }
        }
    }

    let verification = verify_data_directory(&target)?;
    Ok(RollbackReport {
        restore_dir: target.display().to_string(),
        preserved_post_cutover: policy == RollbackPolicy::PreservePostCutover,
        diff,
        verification,
    })
}

fn diff_directories(
    pre: &Path,
    post: &Path,
    pre_v: &DirectoryVerification,
    post_v: &DirectoryVerification,
) -> io::Result<PostCutoverDiff> {
    let mut pre_reader = LedgerReader::open(pre.join(LEDGER)).map_err(io::Error::other)?;
    let mut post_reader = LedgerReader::open(post.join(LEDGER)).map_err(io::Error::other)?;
    let pre_rows = pre_reader.console_state().map_err(io::Error::other)?.watchlist;
    let post_rows = post_reader.console_state().map_err(io::Error::other)?.watchlist;

    let pre_map = map_by_secid(&pre_rows);
    let post_map = map_by_secid(&post_rows);

    let mut added_watch_secids = Vec::new();
    let mut removed_watch_secids = Vec::new();
    let mut modified_holdings = Vec::new();

    for (secid, post_row) in &post_map {
        match pre_map.get(secid) {
            None => added_watch_secids.push(secid.clone()),
            Some(pre_row) => {
                let mut changes = Vec::new();
                for field in [
                    "positionStatus",
                    "costPrice",
                    "holdingShares",
                    "positionOpenedAt",
                    "lastSellPrice",
                    "lastSellAt",
                    "preferredStrategy",
                    "decisionRevision",
                ] {
                    if pre_row.get(field) != post_row.get(field) {
                        changes.push(field);
                    }
                }
                if !changes.is_empty() {
                    modified_holdings.push(HoldingDiff {
                        secid: secid.clone(),
                        code: post_row["code"].as_str().unwrap_or_default().to_owned(),
                        change: changes.join(","),
                    });
                }
            }
        }
    }
    for secid in pre_map.keys() {
        if !post_map.contains_key(secid) {
            removed_watch_secids.push(secid.clone());
        }
    }

    let pre_dates: BTreeSet<&str> = pre_v.review_dates.iter().map(String::as_str).collect();
    let new_review_dates: Vec<String> = post_v
        .review_dates
        .iter()
        .filter(|d| !pre_dates.contains(d.as_str()))
        .cloned()
        .collect();

    Ok(PostCutoverDiff {
        added_watch_secids,
        removed_watch_secids,
        modified_holdings,
        config_changed: pre_v.config_sha256 != post_v.config_sha256,
        new_review_dates,
    })
}

fn map_by_secid(rows: &[LedgerRow]) -> BTreeMap<String, &LedgerRow> {
    rows.iter()
        .filter_map(|r| Some((r["secid"].as_str()?.to_owned(), r)))
        .collect()
}

fn create_fresh_dir(source: &Path, destination: &Path) -> io::Result<PathBuf> {
    let parent = destination
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)?;
    let parent = parent.canonicalize()?;
    let name = destination
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "缺少目标目录名称"))?;
    let target = parent.join(name);
    if target.starts_with(source) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "目标目录须独立于源数据目录",
        ));
    }
    fs::create_dir(&target)?;
    target.canonicalize()
}

fn merge_reviews_dir(src: &Path, dst: &Path) -> io::Result<()> {
    if !src.is_dir() {
        return Ok(());
    }
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let s = entry.path();
        let d = dst.join(entry.file_name());
        let meta = fs::symlink_metadata(&s)?;
        if meta.file_type().is_symlink() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "复盘归档包含符号链接",
            ));
        }
        if meta.is_dir() {
            merge_reviews_dir(&s, &d)?;
        } else if meta.is_file() {
            fs::copy(&s, &d)?;
        }
    }
    Ok(())
}

fn sha256_file(path: &Path) -> io::Result<String> {
    let bytes = fs::read(path)?;
    let digest = Sha256::digest(&bytes);
    Ok(format!("{digest:x}"))
}
