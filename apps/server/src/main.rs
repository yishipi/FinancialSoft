use finsoft_server::{
    RollbackPolicy, ServerOptions, ShadowConsole, create_cutover_backup, prepare_rollback,
    prepare_shadow, run_scan_once, verify_data_directory,
};
use std::{io, net::IpAddr, path::Path};

const PRODUCTION_CONFIRM_FLAG: &str = "--i-completed-5-day-shadow-soak";

/// 启动控制台、创建影子副本、执行脉冲扫盘，或执行正式切换备份与回退演练。
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [command, source, target] if command == "prepare-shadow" => {
            let root = prepare_shadow(Path::new(source), Path::new(target))?;
            println!("{}", root.display());
        }
        [command, source, backup] if command == "backup-cutover" => {
            let manifest = create_cutover_backup(Path::new(source), Path::new(backup))?;
            println!("{}", serde_json::to_string_pretty(&manifest)?);
        }
        [command, dir] if command == "verify-dir" => {
            let verification = verify_data_directory(Path::new(dir))?;
            println!("{}", serde_json::to_string_pretty(&verification)?);
        }
        [command, pre, post, restore] if command == "rollback-prepare" => {
            let report = prepare_rollback(
                Path::new(pre),
                Path::new(post),
                Path::new(restore),
                RollbackPolicy::PreservePostCutover,
            )?;
            println!("{}", serde_json::to_string_pretty(&report)?);
        }
        [command, pre, post, restore, flag] if command == "rollback-prepare" && flag == "--strict" => {
            let report = prepare_rollback(
                Path::new(pre),
                Path::new(post),
                Path::new(restore),
                RollbackPolicy::StrictRestoreRejectIfDirty,
            )?;
            println!("{}", serde_json::to_string_pretty(&report)?);
        }
        [command, root] if command == "scan-once" => {
            let result = run_scan_once(Path::new(root))
                .await
                .map_err(io::Error::other)?;
            println!("{result}");
        }
        [command, root] if command == "serve-shadow" => serve(Path::new(root), 0, false).await?,
        [command, root, port] if command == "serve-shadow" => {
            let port = parse_port(port)?;
            serve(Path::new(root), port, false).await?;
        }
        [command, root, flag] if command == "serve-production" && flag == PRODUCTION_CONFIRM_FLAG => {
            let _ = verify_data_directory(Path::new(root))?;
            serve(Path::new(root), 0, true).await?;
        }
        [command, root, port, flag]
            if command == "serve-production" && flag == PRODUCTION_CONFIRM_FLAG =>
        {
            let port = parse_port(port)?;
            let _ = verify_data_directory(Path::new(root))?;
            serve(Path::new(root), port, true).await?;
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "用法：\n\
                 finsoft-server prepare-shadow <原数据目录> <新隔离目录>\n\
                 finsoft-server serve-shadow <隔离目录> [端口]\n\
                 finsoft-server scan-once <隔离目录>\n\
                 finsoft-server backup-cutover <原数据目录> <新备份目录>\n\
                 finsoft-server verify-dir <数据目录>\n\
                 finsoft-server rollback-prepare <切换前备份> <切换后目录> <新恢复目录> [--strict]\n\
                 finsoft-server serve-production <正式目录> [端口] --i-completed-5-day-shadow-soak",
            )
            .into());
        }
    }
    Ok(())
}

fn parse_port(raw: &std::ffi::OsStr) -> io::Result<u16> {
    raw.to_str()
        .and_then(|port| port.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "本机端口无效"))
}

async fn serve(
    root: &Path,
    port: u16,
    allow_production_ledger: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let mut options = ServerOptions {
        auto_schedule: std::env::var("FINSOFT_AUTO_SCHEDULE").ok().as_deref() != Some("0"),
        allow_production_ledger,
        ..Default::default()
    };
    if let Ok(bind) = std::env::var("FINSOFT_BIND")
        && !bind.trim().is_empty()
    {
        options.bind_ip = bind
            .trim()
            .parse::<IpAddr>()
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "监听地址 FINSOFT_BIND 无效"))?;
    }
    if let Ok(remote) = std::env::var("FINSOFT_REMOTE_TOKEN")
        && !remote.trim().is_empty()
    {
        options.remote_token = Some(remote.trim().to_owned());
    }
    let app = ShadowConsole::start_with_options(root, port, options)
        .await
        .map_err(io::Error::other)?;
    println!("{}", app.issue_launch_url()?);
    tokio::signal::ctrl_c().await?;
    app.close().await.map_err(io::Error::other)?;
    Ok(())
}
