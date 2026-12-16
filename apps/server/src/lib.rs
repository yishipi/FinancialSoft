//! FinancialSoft 原生 Rust 服务端控制台与后台调度运行时。
//! 默认仅绑回环 `127.0.0.1` 且只写入显式创建的隔离影子账本，直至正式切换验收完成。

mod assets;
mod backtest_api;
pub mod cutover;
mod directory;
mod review_api;
mod session;
mod settings_api;
mod state_view;

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use backtest_api::{
    ensure_history, execute_daily_backtest, execute_rotation_backtest, history_version_token,
    style_history_version_token, verify_binding_token,
};
use chrono::{DateTime, SecondsFormat};
pub use cutover::{
    CutoverManifest, DirectoryVerification, HoldingDiff, PostCutoverDiff, RollbackPolicy,
    RollbackReport, create_cutover_backup, prepare_rollback, verify_data_directory,
};
pub use directory::prepare_shadow;
use directory::{CONFIG, DirectoryLease, LEDGER, open_ledger};
use finsoft_ai::AiClient;
use finsoft_core::{calendar::shanghai_time, exchange::Kind};
use finsoft_engine::{
    config::{Config, InvalidConfig},
    cron::next_cron_time,
    native_jobs::NativeMarketJobs,
    position::{PositionError, update_position},
    push::NotificationTransport,
    runtime::{RuntimeJobs, ScanPurpose, ScanRuntime, run_summary_jobs},
    scheduler::{ScanScheduler, SchedulerState},
    summary::{SummaryExecution, run_summary_plan, send_current_summary},
};
use finsoft_market::{Collector, HttpSources, Instrument};
use finsoft_storage::{
    LedgerReader, LedgerWriteError, LedgerWriter, SHADOW_HISTORY_DOMAIN, SummaryPlan, WatchInsert,
    WatchUpdate,
};
use review_api::{
    get_daily_review, maybe_run_scheduled_daily_review, push_saved_review, run_daily_review,
    test_review_ai,
};
use serde_json::{Value, json};
use session::{ConsoleSessions, ExchangeResult, random_token_bytes, token};
use settings_api::{SettingsError, save_settings_file, test_push_channel};
use state_view::build_console_state;
use std::{
    error::Error,
    io,
    net::{IpAddr, Ipv4Addr},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, oneshot, watch},
    task::JoinHandle,
};

const BODY_LIMIT: usize = 128 * 1024;
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const ALLOWED_TARGET_STRATEGIES: &[&str] = &[
    "auto",
    "balanced",
    "short_term",
    "swing",
    "atr_vol_trend",
    "vp_mean_reversion",
    "asymmetric_reentry",
];
const ALLOWED_BENCHMARKS: &[&str] = &[
    "auto", "sh000001", "sh000300", "sz399006", "sh000688", "sh000852",
];
type StartupError = Box<dyn Error + Send + Sync>;

/// 服务端启动选项：默认仅绑本机 `127.0.0.1` 且只允许写入影子账本。
/// 非回环绑定须显式提供高熵远程令牌；正式账本须在 5 日影子验收与一致性备份后显式开启 `allow_production_ledger`。
#[derive(Debug, Clone)]
pub struct ServerOptions {
    pub bind_ip: IpAddr,
    pub remote_token: Option<String>,
    pub auto_schedule: bool,
    pub public_dir: Option<PathBuf>,
    pub allow_production_ledger: bool,
}

impl Default for ServerOptions {
    fn default() -> Self {
        Self {
            bind_ip: IpAddr::V4(Ipv4Addr::LOCALHOST),
            remote_token: None,
            auto_schedule: false,
            public_dir: None,
            allow_production_ledger: false,
        }
    }
}

struct AppState {
    origin: String,
    host: String,
    allow_any_host: bool,
    allow_production_ledger: bool,
    root: PathBuf,
    public_dir: Option<PathBuf>,
    env_mode: Option<String>,
    sessions: ConsoleSessions,
    binding_key: [u8; 32],
    ledger: Arc<Mutex<LedgerWriter>>,
    scheduling: Arc<AtomicBool>,
    scheduler_reset: Arc<AtomicBool>,
    scanning: Arc<AtomicBool>,
    review_running: Arc<AtomicBool>,
    review_running_date: Arc<StdMutex<Option<String>>>,
    settings_lock: Mutex<()>,
    _lease: DirectoryLease,
}

struct FlagGuard<'a>(&'a AtomicBool);

impl<'a> FlagGuard<'a> {
    fn try_acquire(flag: &'a AtomicBool) -> Option<Self> {
        (!flag.swap(true, Ordering::AcqRel)).then_some(Self(flag))
    }
}

impl Drop for FlagGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct OwnedFlagGuard(Arc<AtomicBool>);

impl OwnedFlagGuard {
    fn try_acquire(flag: Arc<AtomicBool>) -> Option<Self> {
        (!flag.swap(true, Ordering::AcqRel)).then_some(Self(flag))
    }
}

impl Drop for OwnedFlagGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

struct ReviewRunGuard {
    flag: Arc<AtomicBool>,
    date: Arc<StdMutex<Option<String>>>,
}

impl ReviewRunGuard {
    fn try_acquire(
        flag: &Arc<AtomicBool>,
        date_slot: &Arc<StdMutex<Option<String>>>,
        running_date: Option<String>,
    ) -> Option<Self> {
        if flag.swap(true, Ordering::AcqRel) {
            return None;
        }
        if let Ok(mut guard) = date_slot.lock() {
            *guard = running_date;
        }
        Some(Self {
            flag: flag.clone(),
            date: date_slot.clone(),
        })
    }
}

impl Drop for ReviewRunGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.date.lock() {
            *guard = None;
        }
        self.flag.store(false, Ordering::Release);
    }
}

fn enabled_channel_names(cfg: &Config) -> Vec<&'static str> {
    serde_json::to_value(cfg.public_view())
        .ok()
        .and_then(|v| v["enabledChannels"].as_array().cloned())
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter_map(|s| match s {
                    "smtp" => Some("smtp"),
                    "bark" => Some("bark"),
                    "wxpusher" => Some("wxpusher"),
                    "pushplus" => Some("pushplus"),
                    "serverchan" => Some("serverchan"),
                    _ => None,
                })
                .collect()
        })
        .unwrap_or_default()
}

/// 控制台服务与后台调度句柄。关闭时先排空写事务与定时任务，再释放目录锁。
pub struct ShadowConsole {
    state: Arc<AppState>,
    stop: oneshot::Sender<()>,
    scheduler_stop: watch::Sender<bool>,
    task: JoinHandle<io::Result<()>>,
    scheduler_task: Option<JoinHandle<()>>,
}

impl ShadowConsole {
    pub async fn start(root: &Path, port: u16) -> Result<Self, StartupError> {
        Self::start_with_options(root, port, ServerOptions::default()).await
    }

    pub async fn start_with_options(
        root: &Path,
        port: u16,
        options: ServerOptions,
    ) -> Result<Self, StartupError> {
        if !options.bind_ip.is_loopback() && options.remote_token.is_none() {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "禁止无认证直接绑定非回环地址，请通过 FINSOFT_REMOTE_TOKEN 配置至少 24 位高熵令牌",
            )
            .into());
        }
        let root = root.canonicalize()?;
        let lease = DirectoryLease::acquire(&root)?;
        let env_mode = std::env::var("FINSOFT_MARKET_MODE").ok();
        Config::load(&root.join(CONFIG), None, env_mode.as_deref())?;
        let ledger = Arc::new(Mutex::new(open_ledger(&root, options.allow_production_ledger)?));
        let listener = TcpListener::bind((options.bind_ip, port)).await?;
        let host = listener.local_addr()?.to_string();
        let allow_any_host = !options.bind_ip.is_loopback();
        let scheduling = Arc::new(AtomicBool::new(options.auto_schedule));
        let scheduler_reset = Arc::new(AtomicBool::new(false));
        let scanning = Arc::new(AtomicBool::new(false));
        let review_running = Arc::new(AtomicBool::new(false));
        let review_running_date = Arc::new(StdMutex::new(None));
        let state = Arc::new(AppState {
            origin: format!("http://{host}"),
            host,
            allow_any_host,
            allow_production_ledger: options.allow_production_ledger,
            root,
            public_dir: assets::resolve_public_dir(options.public_dir),
            env_mode,
            sessions: ConsoleSessions::new(options.remote_token)?,
            binding_key: random_token_bytes()?,
            ledger,
            scheduling,
            scheduler_reset,
            scanning,
            review_running,
            review_running_date,
            settings_lock: Mutex::new(()),
            _lease: lease,
        });
        let (stop, shutdown) = oneshot::channel();
        let (scheduler_stop, scheduler_rx) = watch::channel(false);
        let scheduler_task = Some(spawn_scheduler(state.clone(), scheduler_rx));
        let shared = state.clone();
        let task = tokio::spawn(async move {
            let app = Router::new().fallback(dispatch).with_state(shared.clone());
            let outcome = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown.await;
                })
                .await;
            let _drained = shared.ledger.lock().await;
            outcome
        });
        Ok(Self {
            state,
            stop,
            scheduler_stop,
            task,
            scheduler_task,
        })
    }

    pub fn origin(&self) -> &str {
        &self.state.origin
    }

    pub fn issue_launch_url(&self) -> io::Result<String> {
        self.state.sessions.issue_url(self.origin())
    }

    /// 供桌面端 Tauri IPC 直接调用同一业务路由，无需重复实现 HTTP 编解码。
    pub async fn invoke_api(
        &self,
        method: &str,
        path_and_query: &str,
        body: Value,
    ) -> Result<Value, (u16, &'static str, String)> {
        let (path, query) = match path_and_query.split_once('?') {
            Some((p, q)) => (p, q),
            None => (path_and_query, ""),
        };
        let res = match method {
            "GET" => handle_get(&self.state, path, query).await,
            "POST" => handle_post(&self.state, path, body).await,
            _ => Err(ApiError::missing_route()),
        };
        res.map_err(|err| (err.status.as_u16(), err.code, err.message))
    }

    /// 供集成测试与运维按指定时间戳触发一次定时盘后复盘判定（默认北京时间 15:30~15:45）。
    pub async fn tick_scheduled_review_at(
        &self,
        now_ms: i64,
    ) -> Option<Result<Value, (u16, &'static str, String)>> {
        let cfg = config(&self.state).ok()?;
        maybe_run_scheduled_daily_review(
            &self.state.root.join(LEDGER),
            &self.state.root.join("reviews"),
            &cfg,
            now_ms,
        )
        .await
    }

    pub async fn close(mut self) -> Result<(), StartupError> {
        let _ = self.scheduler_stop.send(true);
        let _ = self.stop.send(());
        if let Some(sched) = self.scheduler_task.take() {
            let _ = sched.await;
        }
        self.task.await??;
        Ok(())
    }
}

/// 单次扫盘入口：供云沙盒（如 InstaBox）脉冲式唤醒即跑即退使用。
/// 默认仅允许影子副本，生产目录须显式设置 `FINSOFT_ALLOW_PRODUCTION_LEDGER=1`。
pub async fn run_scan_once(root: &Path) -> Result<Value, StartupError> {
    let root = root.canonicalize()?;
    let _lease = DirectoryLease::acquire(&root)?;
    let env_mode = std::env::var("FINSOFT_MARKET_MODE").ok();
    let allow_prod = std::env::var("FINSOFT_ALLOW_PRODUCTION_LEDGER").ok().as_deref() == Some("1");
    let cfg = Config::load(&root.join(CONFIG), None, env_mode.as_deref())?;
    let mut ledger = open_ledger(&root, allow_prod)?;
    let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
    let collector = Collector::new(
        HttpSources::new(Duration::from_secs(6))?,
        scan_settings.inputs.calendar.clone(),
    );
    let mut jobs = NativeMarketJobs::new(collector, format!("once-{}", millis()));
    let work = jobs
        .scan(&mut ledger, &scan_settings, ScanPurpose::Periodic)
        .await
        .map_err(io::Error::other)?;
    Ok(json!({
        "targets": work.targets,
        "issues": work.issues
    }))
}

fn random_jitter() -> f64 {
    random_token_bytes()
        .map(|b| f64::from(u16::from_le_bytes([b[0], b[1]])) / f64::from(u16::MAX))
        .unwrap_or(0.5)
}

fn spawn_scheduler(state: Arc<AppState>, mut stop: watch::Receiver<bool>) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_secs(5));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let session_id = format!("srv-{}", millis());
        let mut scheduler = ScanScheduler::default();
        loop {
            tokio::select! {
                _ = stop.changed() => {
                    if *stop.borrow() {
                        break;
                    }
                }
                _ = ticker.tick() => {
                    let cfg = match config(&state) {
                        Ok(c) => c,
                        Err(_) => continue,
                    };

                    // 1. 盘后自动 AI 复盘（默认 15:30~15:45）：独立原子互斥 + RAII 释放，不阻塞实时行情扫描。
                    let today_str = shanghai_time(millis()).map(|dt| dt.date_naive().to_string());
                    if let Some(review_guard) = ReviewRunGuard::try_acquire(
                        &state.review_running,
                        &state.review_running_date,
                        today_str,
                    ) {
                        let ledger_path = state.root.join(LEDGER);
                        let reviews_dir = state.root.join("reviews");
                        let review_cfg = cfg.clone();
                        tokio::spawn(async move {
                            let _guard = review_guard;
                            let _ = maybe_run_scheduled_daily_review(
                                &ledger_path,
                                &reviews_dir,
                                &review_cfg,
                                millis(),
                            )
                            .await;
                        });
                    }

                    if !state.scheduling.load(Ordering::Relaxed) {
                        continue;
                    }
                    if state.scheduler_reset.swap(false, Ordering::AcqRel) {
                        scheduler.reset();
                    }
                    let Some(_scan_guard) = OwnedFlagGuard::try_acquire(state.scanning.clone()) else {
                        continue;
                    };
                    let cadence = cfg.scan_cadence();
                    let exit_alerts = cfg.exit_alerts();
                    let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
                    let calendar = scan_settings.inputs.calendar.clone();
                    let enabled_channels = enabled_channel_names(&cfg);
                    if let (Ok(http), Ok(mut transport)) = (
                        HttpSources::new(Duration::from_secs(6)),
                        NotificationTransport::new(cfg.push_settings().clone(), cfg.smtp_settings().clone()),
                    ) {
                        let collector = Collector::new(http, calendar);
                        let mut jobs = NativeMarketJobs::new(collector, session_id.clone());
                        let mut ledger = state.ledger.lock().await;
                        let saved = scheduler.clone();
                        if let Ok(mut runtime) = ScanRuntime::with_scheduler(
                            &mut ledger,
                            &scan_settings,
                            &mut jobs,
                            &mut transport,
                            &enabled_channels,
                            exit_alerts,
                            saved,
                            state.allow_production_ledger,
                        ) {
                            let sched_state = SchedulerState {
                                cadence,
                                ledger_writer_active: true,
                                busy: false,
                                switching_mode: false,
                                cron_due: false,
                            };
                            let _ = runtime.tick(sched_state, millis, random_jitter).await;
                            scheduler = runtime.into_scheduler();
                        }
                    }
                }
            }
        }
    })
}

async fn dispatch(State(state): State<Arc<AppState>>, request: Request) -> Response {
    let mut response = match handle(state, request).await {
        Ok(response) => response,
        Err(error) => error.into_response(),
    };
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(CSP),
    );
    response
}

async fn handle(state: Arc<AppState>, request: Request) -> Result<Response, ApiError> {
    let headers = request.headers();
    if !state.allow_any_host && one_header(headers, header::HOST) != Some(&state.host) {
        return Err(ApiError::forbidden("只允许通过本机地址访问"));
    }
    let path = request.uri().path().to_owned();
    let query = request.uri().query().unwrap_or("").to_owned();
    let method = request.method().clone();
    if method == Method::GET && assets::static_entry(&path).is_some() {
        if let Some(resp) = assets::serve_static(state.public_dir.as_deref(), &path).await {
            return Ok(resp);
        }
    }
    let exchange = method == Method::POST && path == "/api/session";
    if !exchange
        && !state
            .sessions
            .authorized(one_header(headers, header::AUTHORIZATION))
    {
        return Err(ApiError::session_required());
    }
    if method == Method::GET {
        let value = handle_get(&state, &path, &query).await?;
        return respond(value);
    }
    if method != Method::POST {
        return Err(ApiError::missing_route());
    }
    if !state.allow_any_host {
        require_origin(headers, &state.origin)?;
    } else {
        require_json_content_type(headers)?;
    }
    let body = json_object(request).await?;
    if path == "/api/session" {
        let presented = body["token"].as_str().unwrap_or("");
        return match state.sessions.exchange(presented) {
            ExchangeResult::Ok(tok) => respond(json!({"session": tok})),
            ExchangeResult::Invalid => Err(ApiError::session_required()),
            ExchangeResult::RateLimited { retry_after_secs } => Err(ApiError {
                status: StatusCode::TOO_MANY_REQUESTS,
                code: "rate_limited",
                message: format!("认证失败次数过多，请 {retry_after_secs} 秒后重试"),
            }),
        };
    }
    let value = handle_post(&state, &path, body).await?;
    respond(value)
}

async fn handle_get(state: &Arc<AppState>, path: &str, query: &str) -> Result<Value, ApiError> {
    match path {
        "/api/shadow/settings" => Ok(serde_json::to_value(config(state)?.public_view()).unwrap_or_default()),
        "/api/shadow/state" => {
            let root = state.root.clone();
            let values = tokio::task::spawn_blocking(move || {
                LedgerReader::open(root.join(LEDGER))?.position_snapshot()
            })
            .await
            .map_err(|_| ApiError::failed("无法读取隔离账本"))?
            .map_err(|_| ApiError::failed("无法读取隔离账本"))?;
            Ok(json!({
                "sourceDomain": SHADOW_HISTORY_DOMAIN,
                "configReady": config(state).is_ok(),
                "watchlist": values
            }))
        }
        "/api/state" => {
            let cfg = config(state)?;
            let params = parse_query(query);
            let health_only = params.iter().any(|(k, v)| k == "health" && v == "1");
            let review_date = params
                .iter()
                .find(|(k, _)| k == "reviewDate")
                .map(|(_, v)| v.as_str())
                .unwrap_or("")
                .to_owned();
            let root = state.root.clone();
            let data = tokio::task::spawn_blocking(move || {
                LedgerReader::open(root.join(LEDGER))?.console_state()
            })
            .await
            .map_err(|_| ApiError::failed("无法读取隔离账本"))?
            .map_err(|_| ApiError::failed("无法读取隔离账本"))?;
            let review_running = state.review_running.load(Ordering::Acquire);
            let running_date = state
                .review_running_date
                .lock()
                .ok()
                .and_then(|g| g.clone());
            Ok(build_console_state(
                data,
                &cfg,
                &state.root.join("reviews"),
                state.scheduling.load(Ordering::Relaxed),
                state.scanning.load(Ordering::Relaxed),
                review_running,
                running_date.as_deref(),
                health_only,
                &review_date,
                millis(),
            ))
        }
        "/api/backtest/version" => {
            let cfg = config(state)?;
            let params = parse_query(query);
            if let Some((_, tf)) = params.iter().find(|(k, _)| k == "timeframe")
                && !tf.is_empty()
                && tf != "day"
            {
                return Err(ApiError {
                    status: StatusCode::BAD_REQUEST,
                    code: "invalid_request",
                    message: "当前版本仅支持日 K 回测".into(),
                });
            }
            let codes: Vec<String> = params
                .iter()
                .filter(|(k, _)| k == "code")
                .map(|(_, v)| v.clone())
                .collect();
            let benchmark_param = params
                .iter()
                .find(|(k, _)| k == "benchmarkCode")
                .map(|(_, v)| v.as_str());
            let required = cfg
                .scan_settings(SHADOW_HISTORY_DOMAIN)
                .inputs
                .calendar
                .latest_completed_date(millis())
                .ok_or_else(|| ApiError::failed("无法确定定稿交易日"))?;
            let mut ledger = state.ledger.lock().await;
            let resolve_one = |ledger: &mut LedgerWriter, raw_code: &str| -> Result<(Option<String>, Option<String>), ApiError> {
                let inst: Instrument = raw_code
                    .parse()
                    .map_err(|_| ApiError::invalid("证券代码无效"))?;
                let bench_cfg = match benchmark_param {
                    Some(b) if ALLOWED_BENCHMARKS.contains(&b) => b.to_owned(),
                    Some(_) => return Err(ApiError::invalid("风格基准配置无效")),
                    None => ledger
                        .watch_by_secid(&inst.secid())
                        .ok()
                        .flatten()
                        .and_then(|r| r["benchmarkCode"].as_str().map(str::to_owned))
                        .unwrap_or_else(|| "auto".into()),
                };
                let hv = history_version_token(ledger, &inst.provider_code(), required);
                let sv = style_history_version_token(ledger, &inst, &bench_cfg, required);
                Ok((hv, sv))
            };
            if codes.len() > 1 {
                let mut versions = serde_json::Map::new();
                let mut style_versions = serde_json::Map::new();
                for code in &codes {
                    let (hv, sv) = resolve_one(&mut ledger, code)?;
                    versions.insert(code.clone(), json!(hv));
                    style_versions.insert(code.clone(), json!(sv));
                }
                Ok(json!({"versions": versions, "styleVersions": style_versions}))
            } else {
                let first = codes
                    .first()
                    .ok_or_else(|| ApiError::invalid("缺少证券代码"))?;
                let (hv, sv) = resolve_one(&mut ledger, first)?;
                Ok(json!({"historyVersion": hv, "styleHistoryVersion": sv}))
            }
        }
        "/api/review/daily" => {
            let cfg = config(state)?;
            let params = parse_query(query);
            let date = params
                .iter()
                .find(|(k, _)| k == "date")
                .map(|(_, v)| v.as_str())
                .unwrap_or("");
            let review_running = state.review_running.load(Ordering::Acquire);
            let running_date = state
                .review_running_date
                .lock()
                .ok()
                .and_then(|g| g.clone());
            Ok(get_daily_review(
                &state.root.join("reviews"),
                &cfg,
                date,
                review_running,
                running_date.as_deref(),
            ))
        }
        _ => Err(ApiError::missing_route()),
    }
}

async fn handle_post(state: &Arc<AppState>, path: &str, body: Value) -> Result<Value, ApiError> {
    match path {
        "/api/watchlist/position" => {
            let mut ledger = state.ledger.clone().lock_owned().await;
            let state_ref = state.clone();
            tokio::task::spawn_blocking(move || {
                let cfg = config(&state_ref)?;
                let settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
                update_position(&mut ledger, &body, &settings.inputs, millis)
                    .map(Value::Object)
                    .map_err(ApiError::from)
            })
            .await
            .map_err(|_| ApiError::failed("无法提交持仓"))?
        }
        "/api/watchlist/open-position" => {
            let mut forwarded = body;
            if let Some(obj) = forwarded.as_object_mut() {
                obj.insert("positionStatus".into(), json!("holding"));
            }
            let mut ledger = state.ledger.clone().lock_owned().await;
            let state_ref = state.clone();
            tokio::task::spawn_blocking(move || {
                let cfg = config(&state_ref)?;
                let settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
                update_position(&mut ledger, &forwarded, &settings.inputs, millis)
                    .map(Value::Object)
                    .map_err(ApiError::from)
            })
            .await
            .map_err(|_| ApiError::failed("无法提交建仓"))?
        }
        "/api/watchlist/ack-migration" => {
            let id = req_text(&body, "id", "标的ID")?;
            let rev = req_revision(&body)?;
            let mut ledger = state.ledger.lock().await;
            let row = ledger
                .acknowledge_strategy_migration(&id, rev)
                .map_err(ApiError::from)?;
            Ok(Value::Object(row))
        }
        "/api/watchlist/delete" => {
            let id = req_text(&body, "id", "标的ID")?;
            let rev = req_revision(&body)?;
            let mut ledger = state.ledger.lock().await;
            let row = ledger.delete_watch_item(&id, rev).map_err(ApiError::from)?;
            Ok(Value::Object(row))
        }
        "/api/watchlist/lookup" => {
            let cfg = config(state)?;
            let inst = parse_instrument(&body)?;
            let collector = make_collector(&cfg)?;
            let obs = collector
                .observe(inst.clone(), 2)
                .await
                .map_err(|e| ApiError::upstream("data_unavailable", e))?;
            let quote = obs.quote.ok_or_else(|| {
                ApiError::upstream("data_unavailable", "暂未取得可核验证券报价")
            })?;
            let pct = if quote.prev_close > 0.0 {
                Some(((quote.price / quote.prev_close - 1.0) * 10_000.0).round() / 100.0)
            } else {
                None
            };
            Ok(json!({
                "code": inst.code(),
                "market": format!("{:?}", inst.market()),
                "secid": inst.secid(),
                "tencentCode": inst.provider_code(),
                "kind": kind_label(inst.kind()),
                "name": quote.name.unwrap_or_else(|| inst.code().to_owned()),
                "price": quote.price,
                "pctChange": pct
            }))
        }
        "/api/watchlist/save" => {
            let mut ledger = state.ledger.lock().await;
            let id = body
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let strategy = body
                .get("preferredStrategy")
                .and_then(Value::as_str)
                .unwrap_or("auto");
            if !ALLOWED_TARGET_STRATEGIES.contains(&strategy) {
                return Err(ApiError::invalid("专属策略无效"));
            }
            let benchmark = body
                .get("benchmarkCode")
                .and_then(Value::as_str)
                .unwrap_or("auto");
            if !ALLOWED_BENCHMARKS.contains(&benchmark) {
                return Err(ApiError::invalid("风格基准配置无效"));
            }
            let note = body.get("note").and_then(Value::as_str).unwrap_or("").trim();
            if note.chars().count() > 200 {
                return Err(ApiError::invalid("备注不能超过 200 字"));
            }
            let enabled = i64::from(body.get("enabled").and_then(Value::as_bool).unwrap_or(true));
            let opt_price = |key: &str| {
                body.get(key)
                    .and_then(Value::as_f64)
                    .filter(|v| v.is_finite() && *v > 0.0)
            };
            if let Some(existing_id) = id {
                let rev = req_revision(&body)?;
                let updated = ledger
                    .update_watch_item(
                        existing_id,
                        rev,
                        &WatchUpdate {
                            enabled,
                            target_buy_price: opt_price("targetBuyPrice"),
                            target_sell_price: opt_price("targetSellPrice"),
                            stop_loss_price: opt_price("stopLossPrice"),
                            preferred_strategy: strategy,
                            benchmark_code: benchmark,
                            note,
                        },
                    )
                    .map_err(ApiError::from)?;
                return Ok(Value::Object(updated));
            }
            let inst = parse_instrument(&body)?;
            let name = body
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| inst.code());
            let new_id = token().map_err(|_| ApiError::failed("无法生成自选标识"))?;
            let now_iso = DateTime::from_timestamp_millis(millis())
                .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
                .unwrap_or_default();
            ledger
                .insert_watch(&WatchInsert {
                    id: new_id.clone(),
                    code: inst.code().to_owned(),
                    market: format!("{:?}", inst.market()),
                    secid: inst.secid(),
                    tencent_code: inst.provider_code(),
                    name: name.to_owned(),
                    kind: kind_label(inst.kind()).to_owned(),
                    enabled,
                    target_buy_price: opt_price("targetBuyPrice"),
                    target_sell_price: opt_price("targetSellPrice"),
                    stop_loss_price: opt_price("stopLossPrice"),
                    preferred_strategy: strategy.to_owned(),
                    benchmark_code: benchmark.to_owned(),
                    note: note.to_owned(),
                    created_at: now_iso,
                })
                .map_err(ApiError::from)?;
            let inserted = ledger
                .watch_by_id(&new_id)
                .map_err(ApiError::from)?
                .ok_or_else(|| ApiError::failed("新增自选后无法读取记录"))?;
            Ok(Value::Object(inserted))
        }
        "/api/watchlist/strategy" => {
            let cfg = config(state)?;
            let strategy = req_text(&body, "strategy", "专属策略")?;
            if !ALLOWED_TARGET_STRATEGIES.contains(&strategy.as_str()) {
                return Err(ApiError::invalid("专属策略无效"));
            }
            let mut ledger = state.ledger.lock().await;
            let from_backtest = [
                "historyVersion",
                "styleHistoryVersion",
                "bindingRunId",
                "bindingToken",
            ]
            .iter()
            .any(|k| body.get(*k).is_some());
            let (existing, parsed_inst) = if let Some(id) = body.get("id").and_then(Value::as_str) {
                (ledger.watch_by_id(id).map_err(ApiError::from)?, None)
            } else {
                let inst = parse_instrument(&body)?;
                let found = ledger
                    .watch_by_secid(&inst.secid())
                    .map_err(ApiError::from)?;
                (found, Some(inst))
            };
            if existing.is_none() && !from_backtest {
                return Err(ApiError {
                    status: StatusCode::NOT_FOUND,
                    code: "not_found",
                    message: "自选标的不存在".into(),
                });
            }
            let inst: Instrument = if let Some(row) = existing.as_ref() {
                row["tencentCode"]
                    .as_str()
                    .unwrap_or_default()
                    .parse()
                    .map_err(|_| ApiError::invalid("自选证券代码无效"))?
            } else if let Some(inst) = parsed_inst {
                inst
            } else {
                return Err(ApiError::invalid("缺少证券代码"));
            };
            let secid = existing
                .as_ref()
                .and_then(|r| r["secid"].as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| inst.secid());
            let kind = existing
                .as_ref()
                .and_then(|r| r["kind"].as_str())
                .unwrap_or_else(|| kind_label(inst.kind()))
                .to_owned();
            if from_backtest {
                let required = cfg
                    .scan_settings(SHADOW_HISTORY_DOMAIN)
                    .inputs
                    .calendar
                    .latest_completed_date(millis())
                    .ok_or_else(|| ApiError::failed("无法确定定稿交易日"))?;
                let is_atr = strategy == "atr_vol_trend";
                let bench_cfg = existing
                    .as_ref()
                    .and_then(|r| r["benchmarkCode"].as_str())
                    .unwrap_or("auto");
                let expected_ver = if is_atr {
                    style_history_version_token(&ledger, &inst, bench_cfg, required)
                } else {
                    history_version_token(&ledger, &inst.provider_code(), required)
                };
                let submitted_ver = if is_atr {
                    body.get("styleHistoryVersion")
                        .or_else(|| body.get("historyVersion"))
                        .and_then(Value::as_str)
                } else {
                    body.get("historyVersion").and_then(Value::as_str)
                };
                let Some(ver) = expected_ver.filter(|v| Some(v.as_str()) == submitted_ver) else {
                    return Err(ApiError {
                        status: StatusCode::CONFLICT,
                        code: "backtest_history_changed",
                        message: "行情已更新或失效，请重新运行回测后绑定".into(),
                    });
                };
                let run_id = body
                    .get("bindingRunId")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                let tok = body
                    .get("bindingToken")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !verify_binding_token(
                    &state.binding_key,
                    tok,
                    &secid,
                    &kind,
                    &ver,
                    run_id,
                    &strategy,
                ) {
                    return Err(ApiError {
                        status: StatusCode::CONFLICT,
                        code: "backtest_strategy_unavailable",
                        message: "该策略未通过本次回测的绑定核验，请使用可绑定的回测结果".into(),
                    });
                }
            }
            if let Some(existing) = existing {
                let rev = body
                    .get("decisionRevision")
                    .and_then(Value::as_i64)
                    .or_else(|| existing["decisionRevision"].as_i64())
                    .ok_or_else(|| ApiError::invalid("缺少持仓与自选版本"))?;
                let updated = ledger
                    .set_watch_preferred_strategy(
                        existing["id"].as_str().unwrap_or_default(),
                        &strategy,
                        rev,
                    )
                    .map_err(ApiError::from)?;
                Ok(Value::Object(updated))
            } else {
                let name = body
                    .get("name")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| inst.code());
                let new_id = token().map_err(|_| ApiError::failed("无法生成自选标识"))?;
                let now_iso = DateTime::from_timestamp_millis(millis())
                    .map(|dt| dt.to_rfc3339_opts(SecondsFormat::Millis, true))
                    .unwrap_or_default();
                ledger
                    .insert_watch(&WatchInsert {
                        id: new_id.clone(),
                        code: inst.code().to_owned(),
                        market: inst.market().name().to_owned(),
                        secid: inst.secid(),
                        tencent_code: inst.provider_code(),
                        name: name.to_owned(),
                        kind,
                        enabled: 1,
                        target_buy_price: None,
                        target_sell_price: None,
                        stop_loss_price: None,
                        preferred_strategy: strategy,
                        benchmark_code: "auto".into(),
                        note: String::new(),
                        created_at: now_iso,
                    })
                    .map_err(ApiError::from)?;
                let inserted = ledger
                    .watch_by_id(&new_id)
                    .map_err(ApiError::from)?
                    .ok_or_else(|| ApiError::failed("新建绑定自选后无法读取记录"))?;
                Ok(Value::Object(inserted))
            }
        }
        "/api/scan/toggle" => {
            let enabled = body.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            let prev = state.scheduling.swap(enabled, Ordering::AcqRel);
            if enabled && !prev {
                state.scheduler_reset.store(true, Ordering::Release);
            }
            Ok(json!({
                "enabled": enabled,
                "scanning": state.scanning.load(Ordering::Relaxed)
            }))
        }
        "/api/scan/now" | "/api/scan/target" => {
            let cfg = config(state)?;
            let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
            let collector = make_collector(&cfg)?;
            let Some(_scan_guard) = FlagGuard::try_acquire(&state.scanning) else {
                return Err(ApiError::busy("scan_busy", "当前正在执行扫盘任务，请稍后再试"));
            };
            let mut jobs = NativeMarketJobs::new(collector, format!("manual-{}", millis()));
            let mut ledger = state.ledger.lock().await;
            let work = jobs
                .scan(&mut ledger, &scan_settings, ScanPurpose::Periodic)
                .await
                .map_err(|msg| ApiError::upstream("data_unavailable", &msg))?;
            Ok(json!({"targets": work.targets, "errors": work.issues}))
        }
        "/api/radar/scan" => {
            let cfg = config(state)?;
            let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
            let collector = make_collector(&cfg)?;
            let mut jobs = NativeMarketJobs::new(collector, format!("radar-{}", millis()));
            let mut ledger = state.ledger.lock().await;
            let res = jobs
                .radar(&mut ledger, &scan_settings)
                .await
                .map_err(|msg| ApiError::upstream("data_unavailable", &msg))?;
            Ok(json!({"poolSize": res.pool_size, "rankedCount": res.ranked.len(), "all": res.ranked}))
        }
        "/api/scorecard/evaluate" => {
            let cfg = config(state)?;
            let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
            let collector = make_collector(&cfg)?;
            let mut jobs = NativeMarketJobs::new(collector, format!("scorecard-{}", millis()));
            let mut ledger = state.ledger.lock().await;
            let issues = jobs
                .scorecard(&mut ledger, &scan_settings)
                .await
                .map_err(|msg| ApiError::upstream("data_unavailable", &msg))?;
            Ok(json!({"ok": true, "errors": issues}))
        }
        "/api/kline/rebuild" => {
            let cfg = config(state)?;
            if let Some(period) = body.get("period").and_then(Value::as_str)
                && !matches!(period, "day" | "all")
            {
                return Err(ApiError {
                    status: StatusCode::BAD_REQUEST,
                    code: "invalid_request",
                    message: "当前版本仅支持日 K 重建".into(),
                });
            }
            let inst = parse_instrument(&body)?;
            let scan_cfg = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
            let calendar = scan_cfg.inputs.calendar;
            let required = calendar
                .latest_completed_date(millis())
                .ok_or_else(|| ApiError::failed("无法确定定稿交易日"))?;
            let collector = make_collector(&cfg)?;
            let mut ledger = state.ledger.lock().await;
            let (hist, archive_limited) =
                ensure_history(&mut ledger, &collector, calendar, &inst, 360, required, true)
                    .await
                    .map_err(|msg| ApiError::upstream("data_unavailable", &msg))?;
            Ok(json!({
                "symbol": {
                    "code": inst.code(),
                    "secid": inst.secid(),
                    "tencentCode": inst.provider_code()
                },
                "dailyRawCount": hist.raw.len(),
                "dailyQfqCount": hist.adjusted.len(),
                "priceRevision": hist.price_revision,
                "archiveLimited": archive_limited
            }))
        }
        "/api/backtest/run" => {
            let cfg = config(state)?;
            let collector = make_collector(&cfg)?;
            let mut ledger = state.ledger.lock().await;
            execute_daily_backtest(
                &mut ledger,
                &collector,
                &cfg,
                &state.binding_key,
                &body,
                millis(),
            )
            .await
            .map_err(ApiError::from_tuple)
        }
        "/api/rotation/backtest" => {
            let cfg = config(state)?;
            let collector = make_collector(&cfg)?;
            let mut ledger = state.ledger.lock().await;
            execute_rotation_backtest(&mut ledger, &collector, &cfg, &body, millis())
                .await
                .map_err(ApiError::from_tuple)
        }
        "/api/signals/review" => {
            let cfg = config(state)?;
            let id = req_text(&body, "id", "信号ID")?;
            let root = state.root.clone();
            let sig_id = id.clone();
            let (signal, market) = tokio::task::spawn_blocking(move || {
                let mut reader = LedgerReader::open(root.join(LEDGER))
                    .map_err(|_| ApiError::failed("读取信号失败"))?;
                let sig = reader
                    .signal_by_id(&sig_id)
                    .map_err(|_| ApiError::failed("读取信号失败"))?;
                let mkt = reader
                    .console_state()
                    .map_err(|_| ApiError::failed("读取信号失败"))?
                    .latest_signals
                    .into_iter()
                    .find(|r| r["targetKey"] == "MARKET");
                Ok::<_, ApiError>((sig, mkt))
            })
            .await
            .map_err(|_| ApiError::failed("读取信号失败"))??;
            let signal = signal.ok_or_else(|| ApiError {
                status: StatusCode::NOT_FOUND,
                code: "not_found",
                message: "信号记录不存在".into(),
            })?;
            let client = AiClient::new().map_err(|e| ApiError::from_tuple((e.status, e.code, e.message)))?;
            let mut llm = cfg.llm_settings().clone();
            llm.enabled = true;
            let review = client
                .review_signal(
                    &Value::Object(signal.clone()),
                    market.map(Value::Object).as_ref(),
                    &llm,
                )
                .await
                .ok_or_else(|| ApiError {
                    status: StatusCode::CONFLICT,
                    code: "ai_not_configured",
                    message: "尚未配置 AI API，请先在系统设置填写接口地址、模型与 API Key".into(),
                })?;
            let review_val = serde_json::to_value(&review).unwrap_or_default();
            let mut ledger = state.ledger.lock().await;
            ledger
                .save_signal_llm_review(&id, &review_val.to_string())
                .map_err(ApiError::from)?;
            Ok(json!({"id": id, "llmReview": review_val}))
        }
        "/api/signals/email" => {
            let cfg = config(state)?;
            let id = req_text(&body, "id", "信号ID")?;
            let root = state.root.clone();
            let sig_id = id.clone();
            let signal = tokio::task::spawn_blocking(move || {
                LedgerReader::open(root.join(LEDGER))?.signal_by_id(&sig_id)
            })
            .await
            .map_err(|_| ApiError::failed("读取信号失败"))?
            .map_err(|_| ApiError::failed("读取信号失败"))?
            .ok_or_else(|| ApiError {
                status: StatusCode::NOT_FOUND,
                code: "not_found",
                message: "信号记录不存在".into(),
            })?;
            let transport = NotificationTransport::new(
                cfg.push_settings().clone(),
                cfg.smtp_settings().clone(),
            )
            .map_err(|m| ApiError::upstream("notify_failed", &m))?;
            let channels = transport.enabled_channels();
            if channels.is_empty() {
                return Err(ApiError::upstream("notify_failed", "未启用任何推送通道"));
            }
            let title = format!(
                "【A股脉搏】{} [{}]",
                signal["targetName"].as_str().unwrap_or("标的"),
                signal["actionLabel"].as_str().unwrap_or("")
            );
            let msg = format!(
                "现价: {} | 评分: {} | 建议: {}",
                signal["price"], signal["score"], signal["actionLabel"]
            );
            let mut sent = Vec::new();
            let mut failed = Vec::new();
            for ch in channels {
                match transport.send_raw(ch, &title, &msg).await {
                    Ok(()) => sent.push(ch),
                    Err(_) => failed.push(ch),
                }
            }
            if sent.is_empty() {
                return Err(ApiError::upstream("notify_failed", "手动信号推送失败"));
            }
            let status_text = format!("手动已推送({})", sent.join(","));
            let mut ledger = state.ledger.lock().await;
            ledger
                .mark_signal_emailed(&id, &status_text)
                .map_err(ApiError::from)?;
            Ok(json!({"sent": true, "channels": sent, "failed": failed}))
        }
        "/api/plans/save" => {
            let label = req_text(&body, "label", "任务名称")?;
            let expr = req_text(&body, "cronExpression", "Cron 表达式")?;
            let next = next_cron_time(&expr, millis()).map_err(ApiError::invalid)?;
            let enabled = body.get("enabled").and_then(Value::as_bool).unwrap_or(true);
            let id = body
                .get("id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| token().unwrap_or_else(|_| format!("plan-{}", millis())));
            let mut ledger = state.ledger.lock().await;
            let row = ledger
                .save_plan(&id, &label, &expr, enabled, Some(next))
                .map_err(ApiError::from)?;
            Ok(Value::Object(row))
        }
        "/api/plans/delete" => {
            let id = req_text(&body, "id", "任务ID")?;
            let mut ledger = state.ledger.lock().await;
            let row = ledger.delete_plan(&id).map_err(ApiError::from)?;
            Ok(Value::Object(row))
        }
        "/api/plans/run" => {
            let id = req_text(&body, "id", "任务ID")?;
            let cfg = config(state)?;
            let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
            let collector = make_collector(&cfg)?;
            let enabled_channels = enabled_channel_names(&cfg);
            let mut transport = NotificationTransport::new(
                cfg.push_settings().clone(),
                cfg.smtp_settings().clone(),
            )
            .map_err(|m| ApiError::upstream("notify_failed", &m))?;
            let Some(_scan_guard) = FlagGuard::try_acquire(&state.scanning) else {
                return Err(ApiError::busy(
                    "scan_busy",
                    "当前正在执行扫盘或简报任务，请稍后再试",
                ));
            };
            let mut ledger = state.ledger.lock().await;
            let plan = ledger
                .plan_by_id(&id)
                .map_err(ApiError::from)?
                .ok_or_else(|| ApiError {
                    status: StatusCode::NOT_FOUND,
                    code: "not_found",
                    message: "定时计划不存在".into(),
                })?;
            let plan_id = plan["id"].as_str().unwrap_or(&id).to_owned();
            let label = plan["label"].as_str().unwrap_or("汇总简报").to_owned();
            let expression = plan["cronExpression"].as_str().unwrap_or("").to_owned();
            let enabled = plan["enabled"].as_i64().unwrap_or(1) != 0;
            let plan_next_at = plan["nextAt"].as_i64();
            let next_at = if enabled {
                Some(next_cron_time(&expression, millis()).map_err(ApiError::invalid)?)
            } else {
                None
            };
            let summary_plan = SummaryPlan {
                id: &plan_id,
                label: &label,
                expression: &expression,
                enabled,
                next_at: plan_next_at,
            };
            let execution = SummaryExecution {
                plan: &summary_plan,
                next_at,
                channels: &enabled_channels,
                settings: &scan_settings.inputs,
                alerts: cfg.exit_alerts(),
            };
            let mut jobs = NativeMarketJobs::new(collector, format!("plan-{}", millis()));
            run_summary_plan(
                &mut ledger,
                execution,
                millis,
                async |ledger| run_summary_jobs(&mut jobs, ledger, &scan_settings).await,
                &mut transport,
            )
            .await
            .map_err(ApiError::from)?;
            let updated = ledger
                .plan_by_id(&id)
                .map_err(ApiError::from)?
                .ok_or_else(|| ApiError {
                    status: StatusCode::NOT_FOUND,
                    code: "not_found",
                    message: "定时计划不存在".into(),
                })?;
            Ok(Value::Object(updated))
        }
        "/api/cron/preview" => preview_cron(&body),
        "/api/settings/save" => {
            let _settings_guard = state.settings_lock.lock().await;
            let path = state.root.join(CONFIG);
            save_settings_file(&path, &body, state.env_mode.as_deref()).map_err(ApiError::from)
        }
        "/api/push/test" => {
            let cfg = config(state)?;
            let channel = req_text(&body, "channel", "推送通道")?;
            test_push_channel(&cfg, &channel, body.get("config"))
                .await
                .map_err(ApiError::from)
        }
        "/api/mail/test" => {
            let cfg = config(state)?;
            test_push_channel(&cfg, "smtp", body.get("smtp"))
                .await
                .map_err(ApiError::from)
        }
        "/api/mail/summary" => {
            let cfg = config(state)?;
            let enabled_channels = enabled_channel_names(&cfg);
            if enabled_channels.is_empty() {
                return Err(ApiError::upstream(
                    "notify_failed",
                    "请先至少启用一种通知通道",
                ));
            }
            let scan_settings = cfg.scan_settings(SHADOW_HISTORY_DOMAIN);
            let mut transport = NotificationTransport::new(
                cfg.push_settings().clone(),
                cfg.smtp_settings().clone(),
            )
            .map_err(|m| ApiError::upstream("notify_failed", &m))?;
            let mut ledger = state.ledger.lock().await;
            let outcome = send_current_summary(
                &mut ledger,
                "A股盘面即时汇总",
                &scan_settings.inputs,
                &enabled_channels,
                cfg.exit_alerts(),
                millis,
                &mut transport,
            )
            .await
            .map_err(ApiError::from)?;
            if outcome.channels.is_empty() && outcome.fallback_count == 0 {
                if outcome.market_unavailable {
                    return Err(ApiError::upstream(
                        "summary_market_unavailable",
                        "大盘尚未完成双源核验，已暂停发送即时简报",
                    ));
                }
                return Err(ApiError::upstream(
                    "notify_failed",
                    &outcome.failed.join("；"),
                ));
            }
            Ok(json!({
                "ok": outcome.failed.is_empty() && outcome.fallback_failed.is_empty(),
                "channels": outcome.channels,
                "failed": outcome.failed,
                "fallbackCount": outcome.fallback_count,
                "fallbackFailed": outcome.fallback_failed,
                "fallbackDeferred": outcome.fallback_deferred
            }))
        }
        "/api/review/daily/test" => {
            let cfg = config(state)?;
            test_review_ai(&cfg, &body)
                .await
                .map_err(ApiError::from_tuple)
        }
        "/api/review/daily/run" => {
            let cfg = config(state)?;
            let now_ms = millis();
            let today_str = shanghai_time(now_ms)
                .map(|dt| dt.date_naive().to_string())
                .unwrap_or_else(|| "1970-01-01".into());
            let target_date = body
                .get("date")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .unwrap_or(today_str);
            let Some(_review_guard) = ReviewRunGuard::try_acquire(
                &state.review_running,
                &state.review_running_date,
                Some(target_date),
            ) else {
                return Err(ApiError::busy(
                    "review_busy",
                    "当前已有 AI 复盘任务正在运行，请稍后再试",
                ));
            };
            run_daily_review(
                &state.root.join(LEDGER),
                &state.root.join("reviews"),
                &cfg,
                &body,
                now_ms,
            )
            .await
            .map_err(ApiError::from_tuple)
        }
        "/api/review/daily/push" => {
            let cfg = config(state)?;
            let date = body.get("date").and_then(Value::as_str).unwrap_or("");
            push_saved_review(&state.root.join("reviews"), &cfg, date, millis())
                .await
                .map_err(ApiError::from_tuple)
        }
        "/api/gateway/probe" | "/api/gateway/mode" => {
            let cfg = config(state)?;
            let view = serde_json::to_value(cfg.public_view()).unwrap_or_default();
            Ok(json!({
                "mode": "native",
                "configuredMode": view["configuredMarketMode"],
                "envOverride": view["envOverride"],
                "managed": false,
                "ready": true,
                "running": true,
                "baseUrl": "",
                "circuitOpen": false,
                "lastError": "",
                "providers": Value::Null
            }))
        }
        "/api/sandboxes/verify" => {
            let ledger = state.ledger.lock().await;
            let url = ledger
                .market_verification_url()
                .map_err(ApiError::from)?
                .ok_or_else(|| ApiError::invalid("当前没有待处理的行情验证"))?;
            Ok(json!({"opened": false, "nativeMode": true, "url": url}))
        }
        "/api/sandboxes/open"
        | "/api/sandboxes/close"
        | "/api/sandboxes/probe"
        | "/api/sandboxes/sleep"
        | "/api/sandboxes/reset" => Ok(json!({
            "ok": true,
            "nativeMode": true,
            "detail": "原生 Rust 模式直接走 HTTP 行情采集，无需启动独立 Chrome 沙盒"
        })),
        _ => Err(ApiError::missing_route()),
    }
}

fn make_collector(cfg: &Config) -> Result<Collector, ApiError> {
    let calendar = cfg.scan_settings(SHADOW_HISTORY_DOMAIN).inputs.calendar.clone();
    let http = HttpSources::new(Duration::from_secs(6))
        .map_err(|_| ApiError::failed("无法初始化行情客户端"))?;
    Ok(Collector::new(http, calendar))
}

fn parse_instrument(body: &Value) -> Result<Instrument, ApiError> {
    let code = req_text(body, "code", "证券代码")?;
    code.parse::<Instrument>()
        .map_err(|_| ApiError::invalid("证券代码无效，建议带交易所前缀如 SH600519 或 SZ159915"))
}

fn kind_label(kind: Kind) -> &'static str {
    match kind {
        Kind::Stock => "stock",
        Kind::Etf => "etf",
        Kind::Index => "index",
    }
}

fn req_text(body: &Value, key: &str, label: &str) -> Result<String, ApiError> {
    body.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| ApiError::invalid(&format!("{label}不能为空")))
}

fn req_revision(body: &Value) -> Result<i64, ApiError> {
    body.get("decisionRevision")
        .and_then(Value::as_i64)
        .filter(|&v| v >= 0)
        .ok_or_else(|| ApiError::invalid("缺少有效的持仓与自选版本号"))
}

fn parse_query(query: &str) -> Vec<(String, String)> {
    query
        .split('&')
        .filter(|part| !part.is_empty())
        .map(|part| match part.split_once('=') {
            Some((k, v)) => (percent_decode(k), percent_decode(v)),
            None => (percent_decode(part), String::new()),
        })
        .collect()
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn config(state: &AppState) -> Result<Config, ApiError> {
    Ok(Config::load(
        &state.root.join(CONFIG),
        None,
        state.env_mode.as_deref(),
    )?)
}

fn require_origin(headers: &HeaderMap, origin: &str) -> Result<(), ApiError> {
    require_json_content_type(headers)?;
    if one_header(headers, header::ORIGIN) != Some(origin) {
        return Err(ApiError::forbidden("请从本机控制台提交请求"));
    }
    Ok(())
}

fn require_json_content_type(headers: &HeaderMap) -> Result<(), ApiError> {
    let json = one_header(headers, header::CONTENT_TYPE)
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.eq_ignore_ascii_case("application/json"));
    if !json {
        return Err(ApiError::forbidden("请从本机控制台提交请求"));
    }
    Ok(())
}

fn one_header(headers: &HeaderMap, name: header::HeaderName) -> Option<&str> {
    let all = headers.get_all(name);
    let mut values = all.iter();
    let one = values.next()?.to_str().ok()?;
    values.next().is_none().then_some(one)
}

async fn json_object(request: Request) -> Result<Value, ApiError> {
    let body = to_bytes(request.into_body(), BODY_LIMIT)
        .await
        .map_err(|error| {
            if error
                .source()
                .is_some_and(|source| source.is::<http_body_util::LengthLimitError>())
            {
                ApiError {
                    status: StatusCode::PAYLOAD_TOO_LARGE,
                    code: "invalid_input",
                    message: "请求内容过大".into(),
                }
            } else {
                ApiError::invalid("请求须提供有效的 JSON 对象")
            }
        })?;
    if body.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_slice::<Value>(&body)
        .ok()
        .filter(Value::is_object)
        .ok_or_else(|| ApiError::invalid("请求须提供有效的 JSON 对象"))
}

fn preview_cron(body: &Value) -> Result<Value, ApiError> {
    let text = body["expression"]
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty() && text.encode_utf16().count() <= 100)
        .ok_or_else(|| ApiError::invalid("Cron 表达式须填写且不超过 100 个字符"))?;
    let count = match body.get("count") {
        None | Some(Value::Null) => 5,
        Some(value) => value
            .as_f64()
            .filter(|n| n.fract() == 0.0 && (1.0..=10.0).contains(n))
            .map(|value| value as usize)
            .ok_or_else(|| ApiError::invalid("预览数量须为 1 至 10"))?,
    };
    let mut cursor = millis();
    let mut times = Vec::with_capacity(count);
    for _ in 0..count {
        cursor = next_cron_time(text, cursor).map_err(ApiError::invalid)?;
        times.push(cursor);
    }
    Ok(json!({
        "expression": text.split_whitespace().collect::<Vec<_>>().join(" "),
        "times": times
    }))
}

fn millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

fn respond(value: impl serde::Serialize) -> Result<Response, ApiError> {
    Ok(Json(value).into_response())
}

struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl ApiError {
    fn from_tuple((status, code, message): (u16, &'static str, String)) -> Self {
        Self {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            code,
            message,
        }
    }
    fn session_required() -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code: "session_required",
            message: "请通过托盘「打开控制台」或启动终端一次性链接访问".into(),
        }
    }
    fn invalid(message: &str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "invalid_input",
            message: message.into(),
        }
    }
    fn busy(code: &'static str, message: &str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code,
            message: message.into(),
        }
    }
    fn forbidden(message: &str) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code: "invalid_input",
            message: message.into(),
        }
    }
    fn missing_route() -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "invalid_input",
            message: "请求入口不存在".into(),
        }
    }
    fn upstream(code: &'static str, message: &str) -> Self {
        Self {
            status: StatusCode::BAD_GATEWAY,
            code,
            message: message.into(),
        }
    }
    fn failed(message: &str) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code: "internal",
            message: message.into(),
        }
    }
}

impl From<PositionError> for ApiError {
    fn from(error: PositionError) -> Self {
        Self {
            status: StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            code: error.code,
            message: error.message,
        }
    }
}

impl From<InvalidConfig> for ApiError {
    fn from(error: InvalidConfig) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code: "invalid_config_file",
            message: error.to_string(),
        }
    }
}

impl From<SettingsError> for ApiError {
    fn from(error: SettingsError) -> Self {
        Self {
            status: StatusCode::from_u16(error.status).unwrap_or(StatusCode::BAD_REQUEST),
            code: error.code,
            message: error.message,
        }
    }
}

impl From<LedgerWriteError> for ApiError {
    fn from(error: LedgerWriteError) -> Self {
        let (status, code) = match error {
            LedgerWriteError::WatchChanged => (StatusCode::CONFLICT, "watch_revision_changed"),
            LedgerWriteError::WatchMissing => (StatusCode::NOT_FOUND, "not_found"),
            LedgerWriteError::HistoryChanged => (StatusCode::CONFLICT, "backtest_history_changed"),
            LedgerWriteError::PrefillExpired => (StatusCode::CONFLICT, "position_prefill_expired"),
            LedgerWriteError::Invalid(_) => (StatusCode::BAD_REQUEST, "invalid_input"),
            _ => (StatusCode::INTERNAL_SERVER_ERROR, "internal"),
        };
        Self {
            status,
            code,
            message: error.to_string(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({"error": self.message, "code": self.code})),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flag_and_review_guards_prevent_overlap_and_release_on_unwind() {
        let scan_flag = AtomicBool::new(false);
        {
            let _g1 = FlagGuard::try_acquire(&scan_flag).expect("first acquire");
            assert!(scan_flag.load(Ordering::Acquire));
            assert!(FlagGuard::try_acquire(&scan_flag).is_none());
        }
        assert!(!scan_flag.load(Ordering::Acquire));

        let panicked = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _g2 = FlagGuard::try_acquire(&scan_flag).expect("re-acquire");
            panic!("simulated cancellation/panic");
        }));
        assert!(panicked.is_err());
        assert!(!scan_flag.load(Ordering::Acquire));

        let rev_flag = Arc::new(AtomicBool::new(false));
        let rev_date = Arc::new(StdMutex::new(None));
        {
            let _rg = ReviewRunGuard::try_acquire(&rev_flag, &rev_date, Some("2026-12-16".into()))
                .expect("review acquire");
            assert!(rev_flag.load(Ordering::Acquire));
            assert_eq!(
                rev_date.lock().unwrap().as_deref(),
                Some("2026-12-16")
            );
            assert!(ReviewRunGuard::try_acquire(&rev_flag, &rev_date, None).is_none());
        }
        assert!(!rev_flag.load(Ordering::Acquire));
        assert!(rev_date.lock().unwrap().is_none());
    }
}
