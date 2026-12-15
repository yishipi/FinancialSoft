use finsoft_server::{ServerOptions, ShadowConsole, prepare_shadow, run_scan_once};
use std::{io, net::IpAddr, path::Path};

/// 启动隔离控制台、创建影子副本，或执行单次无头脉冲扫盘（适合云沙盒按需唤醒）。
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [command, source, target] if command == "prepare-shadow" => {
            let root = prepare_shadow(Path::new(source), Path::new(target))?;
            println!("{}", root.display());
        }
        [command, root] if command == "scan-once" => {
            let result = run_scan_once(Path::new(root))
                .await
                .map_err(io::Error::other)?;
            println!("{result}");
        }
        [command, root] if command == "serve-shadow" => serve(Path::new(root), 0).await?,
        [command, root, port] if command == "serve-shadow" => {
            let port = port
                .to_str()
                .and_then(|port| port.parse().ok())
                .ok_or(io::Error::new(io::ErrorKind::InvalidInput, "本机端口无效"))?;
            serve(Path::new(root), port).await?;
        }
        _ => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "用法：finsoft-server prepare-shadow <原数据目录> <新隔离目录> | serve-shadow <隔离目录> [端口] | scan-once <隔离目录>",
            )
            .into());
        }
    }
    Ok(())
}

async fn serve(root: &Path, port: u16) -> Result<(), Box<dyn std::error::Error>> {
    let mut options = ServerOptions {
        auto_schedule: std::env::var("FINSOFT_AUTO_SCHEDULE").ok().as_deref() != Some("0"),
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
