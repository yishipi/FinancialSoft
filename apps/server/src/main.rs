use finsoft_server::{ShadowConsole, prepare_shadow};
use std::{io, path::Path};

/// 启动隔离控制台，或从已停止的 Node 数据目录创建一个新的隔离副本。
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [command,source,target] if command=="prepare-shadow"=>{
            let root=prepare_shadow(Path::new(source),Path::new(target))?;
            println!("{}",root.display());
        }
        [command,root] if command=="serve-shadow"=>serve(Path::new(root),0).await?,
        [command,root,port] if command=="serve-shadow"=>{
            let port=port.to_str().and_then(|port|port.parse().ok()).ok_or(io::Error::new(io::ErrorKind::InvalidInput,"本机端口无效"))?;
            serve(Path::new(root),port).await?;
        }
        _=>return Err(io::Error::new(io::ErrorKind::InvalidInput,
            "用法：finsoft-server prepare-shadow <原数据目录> <新隔离目录> 或 finsoft-server serve-shadow <隔离目录> [端口]").into()),
    }
    Ok(())
}

async fn serve(root: &Path, port: u16) -> Result<(), Box<dyn std::error::Error>> {
    let app = ShadowConsole::start(root, port)
        .await
        .map_err(io::Error::other)?;
    println!("{}", app.issue_launch_url()?);
    tokio::signal::ctrl_c().await?;
    app.close().await.map_err(io::Error::other)?;
    Ok(())
}
