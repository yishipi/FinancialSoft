use finsoft_engine::config::Config;
use finsoft_storage::{LedgerWriteError, LedgerWriter};
use sha2::{Digest, Sha256};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

pub(crate) const LEDGER: &str = "finsoft.sqlite";
pub(crate) const CONFIG: &str = "config.json";

/// Windows 使用与 Node 同一把目录管道锁，进程退出即归还写权限。
pub(crate) struct DirectoryLease {
    #[cfg(windows)]
    _lock: tokio::net::windows::named_pipe::NamedPipeServer,
    #[cfg(not(windows))]
    _lock: fs::File,
}

impl DirectoryLease {
    pub(crate) fn acquire(root: &Path) -> io::Result<Self> {
        #[cfg(windows)]
        {
            use tokio::net::windows::named_pipe::ServerOptions;
            let path = root.to_str().ok_or(io::Error::new(
                io::ErrorKind::InvalidInput,
                "数据目录路径无效",
            ))?;
            let plain = if let Some(path) = path.strip_prefix(r"\\?\UNC\") {
                format!(r"\\{path}")
            } else {
                path.strip_prefix(r"\\?\").unwrap_or(path).to_owned()
            };
            let digest = Sha256::digest(plain.to_lowercase().as_bytes());
            let pipe = format!(r"\\.\pipe\finsoft-{digest:x}");
            let lock = ServerOptions::new()
                .first_pipe_instance(true)
                .create(pipe)
                .map_err(|error| {
                    if matches!(error.raw_os_error(), Some(5 | 231)) {
                        io::Error::new(
                            io::ErrorKind::AddrInUse,
                            "此数据目录正在由另一个 FinancialSoft 实例使用",
                        )
                    } else {
                        error
                    }
                })?;
            Ok(Self { _lock: lock })
        }
        #[cfg(not(windows))]
        {
            let key = Sha256::digest(root.as_os_str().as_encoded_bytes());
            let file_name = std::env::temp_dir().join(format!("finsoft-shadow-{key:x}.lock"));
            let file = fs::OpenOptions::new()
                .create(true)
                .truncate(false)
                .read(true)
                .write(true)
                .open(file_name)?;
            fs2::FileExt::try_lock_exclusive(&file)?;
            Ok(Self { _lock: file })
        }
    }
}

/// 在旧服务停止后复制同一批配置、历史复盘与 SQLite。目标必须是新目录。
pub fn prepare_shadow(
    source: &Path,
    destination: &Path,
) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let source = source.canonicalize()?;
    let _source_lease = DirectoryLease::acquire(&source)?;
    require_plain_file(&source.join(CONFIG))?;
    require_plain_file(&source.join(LEDGER))?;
    Config::load(&source.join(CONFIG), None, None)?;
    let parent = destination
        .parent()
        .filter(|path| !path.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let parent = parent.canonicalize()?;
    let name = destination.file_name().ok_or(io::Error::new(
        io::ErrorKind::InvalidInput,
        "缺少隔离目录名称",
    ))?;
    let target = parent.join(name);
    if target.starts_with(&source) {
        return Err(
            io::Error::new(io::ErrorKind::InvalidInput, "隔离目录须独立于原数据目录").into(),
        );
    }
    fs::create_dir(&target)?;
    let init = (|| -> Result<(), Box<dyn std::error::Error>> {
        let _target_lease = DirectoryLease::acquire(&target.canonicalize()?)?;
        fs::copy(source.join(CONFIG), target.join(CONFIG))?;
        let archive = source.join("reviews");
        match fs::symlink_metadata(&archive) {
            Ok(_) => copy_archive(&archive, &target.join("reviews"))?,
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(error.into()),
        }
        LedgerWriter::create_shadow_copy(source.join(LEDGER), target.join(LEDGER))?;
        Ok(())
    })();
    if let Err(err) = init {
        let _ = fs::remove_dir_all(&target);
        return Err(err);
    }
    Ok(target)
}

pub(crate) fn open_ledger(
    root: &Path,
    allow_production: bool,
) -> Result<LedgerWriter, LedgerWriteError> {
    let path = root.join(LEDGER);
    require_plain_file(&path).map_err(|_| LedgerWriteError::Invalid("缺少账本文件"))?;
    let mut writer = LedgerWriter::open_existing(path)?;
    let is_shadow = writer.is_shadow_copy()?;
    if !allow_production && !is_shadow {
        return Err(LedgerWriteError::Invalid(
            "原生控制台默认只允许写入已创建的隔离账本（正式账本需在完成 5 日影子验收后显式开启）",
        ));
    }
    let _ = writer.migrate_retired_watchlist_strategies()?;
    if allow_production && !is_shadow {
        // 正式切换幂等清理旧 Node 非 Rust 行情缓存域（保留全部持仓、自选、信号与计划），写入原生账本标记。
        let _ = writer.migrate_legacy_market_cache()?;
    }
    Ok(writer)
}

pub(crate) fn copy_archive(source: &Path, target: &Path) -> io::Result<()> {
    let stat = fs::symlink_metadata(source)?;
    if stat.is_dir() && !is_link(&stat) {
        fs::create_dir(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_archive(&entry.path(), &target.join(entry.file_name()))?;
        }
    } else {
        require_plain_file(source)?;
        fs::copy(source, target)?;
    }
    Ok(())
}

pub(crate) fn require_plain_file(path: &Path) -> io::Result<()> {
    let stat = fs::symlink_metadata(path)?;
    if !stat.is_file() || is_link(&stat) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "需要普通本地文件",
        ));
    }
    Ok(())
}

fn is_link(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Windows 目录联接也属于重解析点，避免复制到备份范围之外。
        meta.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    {
        meta.file_type().is_symlink()
    }
}
