//! 影子控制台是本机 HTTP 适配层。它复用 Rust 业务入口与旧版目录锁。

mod directory;
mod session;

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
pub use directory::prepare_shadow;
use directory::{CONFIG, DirectoryLease, LEDGER, open_shadow};
use finsoft_engine::{
    config::{Config, InvalidConfig},
    cron::next_cron_time,
    position::{PositionError, update_position},
};
use finsoft_storage::{LedgerReader, LedgerWriter, SHADOW_HISTORY_DOMAIN};
use serde_json::{Value, json};
use session::ConsoleSessions;
use std::{
    error::Error,
    io,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::{
    net::TcpListener,
    sync::{Mutex, oneshot},
    task::JoinHandle,
};

const BODY_LIMIT: usize = 128 * 1024;
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
type StartupError = Box<dyn Error + Send + Sync>;

struct AppState {
    origin: String,
    host: String,
    root: PathBuf,
    env_mode: Option<String>,
    sessions: ConsoleSessions,
    ledger: Arc<Mutex<LedgerWriter>>,
    _lease: DirectoryLease,
}

/// 监听地址固定为回环。关闭时等待已进入写入边界的工作，再释放数据目录。
pub struct ShadowConsole {
    state: Arc<AppState>,
    stop: oneshot::Sender<()>,
    task: JoinHandle<io::Result<()>>,
}

impl ShadowConsole {
    pub async fn start(root: &Path, port: u16) -> Result<Self, StartupError> {
        let root = root.canonicalize()?;
        let lease = DirectoryLease::acquire(&root)?;
        let env_mode = std::env::var("FINSOFT_MARKET_MODE").ok();
        Config::load(&root.join(CONFIG), None, env_mode.as_deref())?;
        let ledger = Arc::new(Mutex::new(open_shadow(&root)?));
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
        let host = listener.local_addr()?.to_string();
        let state = Arc::new(AppState {
            origin: format!("http://{host}"),
            host,
            root,
            env_mode,
            sessions: ConsoleSessions::new()?,
            ledger,
            _lease: lease,
        });
        let (stop, shutdown) = oneshot::channel();
        let shared = state.clone();
        let task = tokio::spawn(async move {
            let app = Router::new().fallback(dispatch).with_state(shared.clone());
            let outcome = axum::serve(listener, app)
                .with_graceful_shutdown(async {
                    let _ = shutdown.await;
                })
                .await;
            // 客户端取消响应时，已提交给 SQLite 的同步任务仍须结束。
            let _drained = shared.ledger.lock().await;
            outcome
        });
        Ok(Self { state, stop, task })
    }

    pub fn origin(&self) -> &str {
        &self.state.origin
    }

    /// 只有本机启动器持有控制对象，可以签发新的单次访问链接。
    pub fn issue_launch_url(&self) -> io::Result<String> {
        self.state.sessions.issue_url(self.origin())
    }

    pub async fn close(self) -> Result<(), StartupError> {
        let _ = self.stop.send(());
        self.task.await??;
        Ok(())
    }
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
    if one_header(headers, header::HOST) != Some(&state.host) {
        return Err(ApiError::forbidden("只允许通过本机地址访问"));
    }
    let path = request.uri().path();
    let method = request.method();
    if method == Method::GET && path == "/" {
        return Ok("FinancialSoft Rust 影子接口".into_response());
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
        return match path {
            "/api/shadow/settings" => respond(config(&state)?.public_view()),
            "/api/shadow/state" => {
                let root = state.root.clone();
                let values = tokio::task::spawn_blocking(move || {
                    LedgerReader::open(root.join(LEDGER))?.position_snapshot()
                })
                .await
                .map_err(|_| ApiError::failed("无法读取隔离账本"))?
                .map_err(|_| ApiError::failed("无法读取隔离账本"))?;
                respond(
                    json!({"sourceDomain":SHADOW_HISTORY_DOMAIN,"configReady":config(&state).is_ok(),"watchlist":values}),
                )
            }
            _ => Err(ApiError::missing_route()),
        };
    }
    let endpoint = if method == Method::POST {
        path.to_owned()
    } else {
        return Err(ApiError::missing_route());
    };
    if !matches!(
        endpoint.as_str(),
        "/api/session" | "/api/watchlist/position" | "/api/cron/preview"
    ) {
        return Err(ApiError::missing_route());
    }
    require_origin(headers, &state.origin)?;
    let body = json_object(request).await?;
    match endpoint.as_str() {
        "/api/session" => {
            let token = body["token"]
                .as_str()
                .and_then(|token| state.sessions.exchange(token))
                .ok_or_else(ApiError::session_required)?;
            respond(json!({"session":token}))
        }
        "/api/watchlist/position" => {
            let mut ledger = state.ledger.clone().lock_owned().await;
            let row = tokio::task::spawn_blocking(move || {
                let config = config(&state)?;
                let settings = config.scan_settings(SHADOW_HISTORY_DOMAIN);
                update_position(&mut ledger, &body, &settings.inputs, millis)
                    .map_err(ApiError::from)
            })
            .await
            .map_err(|_| ApiError::failed("无法提交持仓"))??;
            respond(row)
        }
        "/api/cron/preview" => preview_cron(&body),
        _ => Err(ApiError::missing_route()),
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
    let json = one_header(headers, header::CONTENT_TYPE)
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| value.eq_ignore_ascii_case("application/json"));
    if !json || one_header(headers, header::ORIGIN) != Some(origin) {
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

fn preview_cron(body: &Value) -> Result<Response, ApiError> {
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
    respond(
        json!({"expression":text.split_whitespace().collect::<Vec<_>>().join(" "),"times":times}),
    )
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

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({"error":self.message,"code":self.code})),
        )
            .into_response()
    }
}
