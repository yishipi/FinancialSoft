use crate::quote::{
    Quote, eastmoney_quote, hithink_quote, nonnegative, number, positive, sina_quote, tencent_quote,
};
use crate::symbol::{Instrument, Market};
use chrono::{Days, FixedOffset, NaiveDate, NaiveTime};
use encoding_rs::GB18030;
use finsoft_core::{
    calendar::{TradingCalendar, shanghai_time},
    exchange::{DailyBar, Kind},
};
use reqwest::{Client, RequestBuilder, header, redirect};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    error::Error,
    fmt,
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Semaphore};

const TENCENT_DAILY: [&str; 3] = [
    "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get",
    "https://ifzq.gtimg.cn/appstock/app/fqkline/get",
    "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
];
const TENCENT_REFERER: &str = "https://gu.qq.com/";
const SINA_DAILY: &str =
    "https://quotes.sina.cn/cn/api/json_v2.php/CN_MarketDataService.getKLineData";
const SINA_REFERER: &str = "https://finance.sina.com.cn/";
const EM_DAILY: &str = "https://push2his.eastmoney.com/api/qt/stock/kline/get";
const EM_QUOTE: &str = "https://push2.eastmoney.com/api/qt/stock/get";
const EM_REFERER: &str = "https://quote.eastmoney.com/";
const SOHU_DAILY: &str = "https://q.stock.sohu.com/hisHq";
pub const DEFAULT_HITHINK_BASE_URL: &str = "https://fuyao.aicubes.cn";
const BODY_LIMIT: usize = 2 * 1024 * 1024;

/// 同花顺金融数据开放平台运行时连接参数（仅内存持有，不在日志或错误消息中回显）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HithinkConfig {
    pub base_url: String,
    pub api_key: String,
    pub timeout: Duration,
}

/// 仅允许 `https://`，或用于离线回环测试的本机 `http://127.0.0.1|localhost|[::1]`。
pub fn is_loopback_http_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "http"
        && matches!(
            parsed.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
        )
}

/// 规范化并校验同花顺 API 基础地址：强制 HTTPS（或本机回环 HTTP），禁用凭据/查询串/片段与控制字符。
pub fn validate_hithink_base_url(raw: &str) -> Result<String, &'static str> {
    let normalized = raw.trim().trim_end_matches('/');
    if normalized.is_empty() {
        return Ok(DEFAULT_HITHINK_BASE_URL.to_owned());
    }
    if normalized.chars().count() > 300
        || normalized
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return Err("同花顺 API 地址格式无效或过长");
    }
    if normalized.contains('?') || normalized.contains('#') {
        return Err("同花顺 API 地址不能包含查询参数或片段");
    }
    let parsed = reqwest::Url::parse(normalized).map_err(|_| "同花顺 API 地址须为有效的 HTTPS 地址")?;
    if parsed.host_str().is_none() || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("同花顺 API 地址须为有效的 HTTPS 地址");
    }
    let allowed_scheme = parsed.scheme() == "https" || is_loopback_http_url(normalized);
    if !allowed_scheme {
        return Err("同花顺 API 地址须使用 HTTPS（仅允许本机回环 HTTP 用于测试）");
    }
    Ok(normalized.to_owned())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Vendor {
    Tencent,
    Sina,
    Eastmoney,
    Sohu,
    Cninfo,
    Hithink,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Raw,
    Qfq,
}

impl Vendor {
    pub(crate) fn supports(self, instrument: &Instrument, mode: Mode) -> bool {
        match self {
            Self::Tencent | Self::Eastmoney => {
                mode == Mode::Raw || instrument.kind() != Kind::Index
            }
            Self::Sina => mode == Mode::Raw && instrument.market() != Market::BJ,
            Self::Sohu => {
                mode == Mode::Raw
                    && instrument.market() != Market::BJ
                    && instrument.kind() == Kind::Stock
            }
            Self::Cninfo => false,
            Self::Hithink => match instrument.kind() {
                Kind::Stock => true,
                Kind::Index => mode == Mode::Raw,
                // 官方文档声明 ETF 历史接口固定返回前复权口径，不可混入 Raw 序列。
                Kind::Etf => mode == Mode::Qfq,
            },
        }
    }
}

/// 报价、日 K 和验证入口共用同一组腾讯行情主机白名单。
pub fn is_tencent_verification_url(url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    parsed.scheme() == "https"
        && parsed.username().is_empty()
        && parsed.password().is_none()
        && parsed.port().is_none()
        && matches!(
            parsed.host_str(),
            Some("qt.gtimg.cn" | "ifzq.gtimg.cn" | "web.ifzq.gtimg.cn" | "proxy.finance.qq.com")
        )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Failure {
    Missing,
    InvalidData,
    IdentityMismatch,
    VerificationRequired,
    RateLimited,
    Timeout,
    Unavailable,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceError {
    pub vendor: Vendor,
    pub kind: Failure,
    pub http_status: Option<u16>,
}

impl fmt::Display for SourceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}: {:?}", self.vendor, self.kind)
    }
}
impl Error for SourceError {}

impl SourceError {
    pub(crate) fn new(vendor: Vendor, kind: Failure) -> Self {
        Self {
            vendor,
            kind,
            http_status: None,
        }
    }
}

#[derive(Debug)]
pub(crate) struct Window {
    pub bars: Vec<DailyBar>,
    pub raw_fallback: bool,
}

pub(crate) struct DailyRequest {
    pub mode: Mode,
    pub limit: usize,
    pub today: NaiveDate,
    pub through: Option<NaiveDate>,
}

impl DailyRequest {
    fn end(&self) -> NaiveDate {
        self.through.unwrap_or(self.today)
    }
}

/// 可注入源的采集边界，用于在离线回放中验证选源与暂停决策。
pub(crate) trait Sources {
    fn is_enabled(&self, vendor: Vendor) -> bool {
        vendor != Vendor::Hithink
    }
    async fn quote(&self, vendor: Vendor, instrument: &Instrument) -> Result<Quote, SourceError>;
    async fn daily(
        &self,
        vendor: Vendor,
        instrument: &Instrument,
        request: DailyRequest,
        calendar: &TradingCalendar,
    ) -> Result<Window, SourceError>;
}

struct HithinkRuntime {
    base_url: String,
    api_key: String,
    http: Client,
}

/// 原生 HTTP 客户端限制请求时间、响应体及并发，风控页和限流保留明确错误。
pub struct HttpSources {
    http: Client,
    eastmoney: Semaphore,
    hithink_sem: Semaphore,
    hithink: Option<HithinkRuntime>,
    throttled: Mutex<BTreeMap<Vendor, Instant>>,
    pub(crate) cninfo_catalog: Mutex<Option<(Instant, BTreeMap<String, String>)>>,
}

impl HttpSources {
    pub fn new(timeout: Duration) -> Result<Self, reqwest::Error> {
        Self::with_hithink(timeout, None)
    }

    pub fn with_hithink(
        timeout: Duration,
        hithink: Option<HithinkConfig>,
    ) -> Result<Self, reqwest::Error> {
        let http=Client::builder().https_only(true).redirect(redirect::Policy::none()).timeout(timeout)
            .connect_timeout(timeout.min(Duration::from_secs(4)))
            .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36")
            .build()?;
        let hithink_runtime = match hithink {
            Some(cfg) if !cfg.api_key.trim().is_empty() => {
                if let Ok(base_url) = validate_hithink_base_url(&cfg.base_url) {
                    let ht_timeout = cfg.timeout.clamp(Duration::from_secs(1), Duration::from_secs(30));
                    let ht_http = Client::builder()
                        .https_only(!is_loopback_http_url(&base_url))
                        .redirect(redirect::Policy::none())
                        .timeout(ht_timeout)
                        .connect_timeout(ht_timeout.min(Duration::from_secs(4)))
                        .user_agent("FinancialSoft/1.0")
                        .build()?;
                    Some(HithinkRuntime {
                        base_url,
                        api_key: cfg.api_key.trim().to_owned(),
                        http: ht_http,
                    })
                } else {
                    None
                }
            }
            _ => None,
        };
        Ok(Self {
            http,
            eastmoney: Semaphore::new(3),
            hithink_sem: Semaphore::new(4),
            hithink: hithink_runtime,
            throttled: Mutex::new(BTreeMap::new()),
            cninfo_catalog: Mutex::new(None),
        })
    }

    pub(crate) fn is_hithink_enabled(&self) -> bool {
        self.hithink.is_some()
    }

    pub(crate) async fn get(
        &self,
        vendor: Vendor,
        builder: RequestBuilder,
    ) -> Result<Vec<u8>, SourceError> {
        let retry = (vendor == Vendor::Eastmoney)
            .then(|| builder.try_clone())
            .flatten();
        let result = self.get_once(vendor, builder).await;
        if let Some(retry) = retry.filter(|_| {
            result.as_ref().is_err_and(|error| {
                error.kind == Failure::Unavailable
                    && matches!(error.http_status, None | Some(502 | 503))
            })
        }) {
            return self
                .get_once(vendor, retry.header(header::CONNECTION, "close"))
                .await;
        }
        result
    }

    /// 东财并发队列中的请求发送前也必须服从供应商限流。
    async fn get_once(
        &self,
        vendor: Vendor,
        builder: RequestBuilder,
    ) -> Result<Vec<u8>, SourceError> {
        let _permit = match vendor {
            Vendor::Eastmoney => Some(
                self.eastmoney
                    .acquire()
                    .await
                    .expect("source owns semaphore"),
            ),
            Vendor::Hithink => Some(
                self.hithink_sem
                    .acquire()
                    .await
                    .expect("source owns semaphore"),
            ),
            _ => None,
        };
        if self
            .throttled
            .lock()
            .await
            .get(&vendor)
            .is_some_and(|&until| until > Instant::now())
        {
            return Err(SourceError {
                vendor,
                kind: Failure::RateLimited,
                http_status: Some(429),
            });
        }
        let connection = |err: reqwest::Error| {
            SourceError::new(
                vendor,
                if err.is_timeout() {
                    Failure::Timeout
                } else {
                    Failure::Unavailable
                },
            )
        };
        let mut response = builder.send().await.map_err(connection)?;
        let status = response.status().as_u16();
        if status == 429 {
            let seconds = response
                .headers()
                .get(header::RETRY_AFTER)
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(60)
                .clamp(1, 3600);
            self.throttled
                .lock()
                .await
                .insert(vendor, Instant::now() + Duration::from_secs(seconds));
        }
        if response
            .content_length()
            .is_some_and(|length| length > BODY_LIMIT as u64)
        {
            return Err(SourceError::new(vendor, Failure::InvalidData));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(connection)? {
            if body.len() + chunk.len() > BODY_LIMIT {
                return Err(SourceError::new(vendor, Failure::InvalidData));
            }
            body.extend_from_slice(&chunk);
        }
        check_response(vendor, status, &body)?;
        Ok(body)
    }

    pub(crate) fn request(&self, url: &str, referer: &'static str) -> RequestBuilder {
        self.http.get(url).header(header::REFERER, referer)
    }

    pub(crate) fn post_form(
        &self,
        url: &str,
        referer: &'static str,
        fields: &[(&str, String)],
    ) -> RequestBuilder {
        let body = fields
            .iter()
            .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
            .collect::<Vec<_>>()
            .join("&");
        self.http
            .post(url)
            .header(header::REFERER, referer)
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(body)
    }

    async fn tencent_daily(
        &self,
        symbol: &Instrument,
        request: &DailyRequest,
        calendar: &TradingCalendar,
    ) -> Result<Window, SourceError> {
        let through = request
            .through
            .map_or_else(String::new, |date| date.to_string());
        let suffix = if request.mode == Mode::Qfq { "qfq" } else { "" };
        let param = format!(
            "{},day,,{through},{},{suffix}",
            symbol.provider_code(),
            request.limit
        );
        let mut failure = SourceError::new(Vendor::Tencent, Failure::Missing);
        let mut fallback = None;
        for url in TENCENT_DAILY {
            let result = async {
                let body = self
                    .get(
                        Vendor::Tencent,
                        self.request(url, TENCENT_REFERER)
                            .query(&[("param", &param)]),
                    )
                    .await?;
                tencent_window(json(&body)?, symbol, request, calendar)
                    .map_err(|kind| SourceError::new(Vendor::Tencent, kind))
            }
            .await;
            match result {
                Ok(window) if window.raw_fallback => {
                    fallback.get_or_insert(window);
                }
                Ok(window) => return Ok(window),
                Err(error) if error.kind == Failure::RateLimited => return fallback.ok_or(error),
                Err(error) if priority(error.kind) > priority(failure.kind) => failure = error,
                Err(_) => {}
            }
        }
        fallback.ok_or(failure)
    }

    /// 统一发送同花顺 GET 请求，校验响应信封 `code == 0` 并在 `code=4001` 时触发限流退避。
    pub(crate) async fn hithink_get(
        &self,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Value, SourceError> {
        let Some(rt) = &self.hithink else {
            return Err(SourceError::new(Vendor::Hithink, Failure::Missing));
        };
        let url = format!("{}{path}", rt.base_url);
        let builder = rt
            .http
            .get(&url)
            .header("X-api-key", &rt.api_key)
            .header(header::ACCEPT, "application/json")
            .query(query);
        let body = self.get(Vendor::Hithink, builder).await?;
        let payload = json_for(&body, Vendor::Hithink)?;
        let code = payload
            .get("code")
            .and_then(Value::as_i64)
            .ok_or_else(|| SourceError::new(Vendor::Hithink, Failure::InvalidData))?;
        match code {
            0 => payload
                .get("data")
                .filter(|v| !v.is_null())
                .cloned()
                .ok_or_else(|| SourceError::new(Vendor::Hithink, Failure::Missing)),
            4001 => {
                self.throttled
                    .lock()
                    .await
                    .insert(Vendor::Hithink, Instant::now() + Duration::from_secs(60));
                Err(SourceError {
                    vendor: Vendor::Hithink,
                    kind: Failure::RateLimited,
                    http_status: Some(429),
                })
            }
            3001 | 3002 | 3004 => Err(SourceError::new(Vendor::Hithink, Failure::Missing)),
            1001..=1003 => Err(SourceError::new(Vendor::Hithink, Failure::InvalidData)),
            _ => Err(SourceError::new(Vendor::Hithink, Failure::Unavailable)),
        }
    }

    async fn hithink_daily(
        &self,
        symbol: &Instrument,
        request: &DailyRequest,
        calendar: &TradingCalendar,
    ) -> Result<Window, SourceError> {
        let end_date = request.end();
        let lookback_days = ((request.limit as u64).saturating_mul(2) + 60).max(120);
        // 官方历史窗口上限：个股 10 年，指数与 ETF 5 年（留 10 天安全余量避免跨闰年边界报 1003）。
        let max_span_days = if symbol.kind() == Kind::Stock {
            365 * 10 - 10
        } else {
            365 * 5 - 10
        };
        let floor_date = request
            .today
            .checked_sub_days(Days::new(max_span_days))
            .unwrap_or(end_date);
        let start_date = end_date
            .checked_sub_days(Days::new(lookback_days))
            .unwrap_or(floor_date)
            .max(floor_date)
            .min(end_date);
        let start_ms = shanghai_day_millis(start_date, false)
            .ok_or_else(|| SourceError::new(Vendor::Hithink, Failure::InvalidData))?;
        let end_ms = shanghai_day_millis(end_date, true)
            .ok_or_else(|| SourceError::new(Vendor::Hithink, Failure::InvalidData))?;
        let thscode = symbol.thscode();
        let data = match symbol.kind() {
            Kind::Stock => {
                let adjust = if request.mode == Mode::Qfq {
                    "forward"
                } else {
                    "none"
                };
                self.hithink_get(
                    "/api/a-share/prices/historical",
                    &[
                        ("thscode", thscode),
                        ("interval", "1d".into()),
                        ("start", start_ms.to_string()),
                        ("end", end_ms.to_string()),
                        ("adjust", adjust.into()),
                    ],
                )
                .await?
            }
            Kind::Index => {
                self.hithink_get(
                    "/api/a-share-index/prices/historical",
                    &[
                        ("thscode", thscode),
                        ("interval", "1d".into()),
                        ("start", start_ms.to_string()),
                        ("end", end_ms.to_string()),
                    ],
                )
                .await?
            }
            Kind::Etf => {
                self.hithink_get(
                    "/api/fund/market/historical",
                    &[
                        ("thscode", thscode),
                        ("interval", "1d".into()),
                        ("start", start_ms.to_string()),
                        ("end", end_ms.to_string()),
                    ],
                )
                .await?
            }
        };
        hithink_window(&data, symbol, request, calendar)
            .map_err(|kind| SourceError::new(Vendor::Hithink, kind))
    }
}

fn shanghai_day_millis(date: NaiveDate, end_of_day: bool) -> Option<i64> {
    let time = if end_of_day {
        NaiveTime::from_hms_milli_opt(23, 59, 59, 999)?
    } else {
        NaiveTime::from_hms_opt(0, 0, 0)?
    };
    date.and_time(time)
        .and_local_timezone(FixedOffset::east_opt(8 * 3600)?)
        .single()
        .map(|dt| dt.timestamp_millis())
}

fn priority(kind: Failure) -> u8 {
    match kind {
        Failure::VerificationRequired => 6,
        Failure::RateLimited => 5,
        Failure::IdentityMismatch | Failure::InvalidData => 4,
        Failure::Timeout => 3,
        Failure::Unavailable => 2,
        Failure::Missing => 0,
    }
}

pub(crate) fn check_response(vendor: Vendor, status: u16, body: &[u8]) -> Result<(), SourceError> {
    let starts = body
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(body)
        .trim_ascii_start();
    let verification = vendor == Vendor::Tencent
        && (body
            .windows(12)
            .any(|text| text.eq_ignore_ascii_case(b"waf.tencent."))
            || ((200..300).contains(&status) && starts.starts_with(b"<")));
    let kind = if verification {
        Failure::VerificationRequired
    } else if status == 429 {
        Failure::RateLimited
    } else if status == 408 || status == 504 {
        Failure::Timeout
    } else if !(200..300).contains(&status) {
        Failure::Unavailable
    } else {
        return Ok(());
    };
    Err(SourceError {
        vendor,
        kind,
        http_status: Some(status),
    })
}

impl Sources for HttpSources {
    fn is_enabled(&self, vendor: Vendor) -> bool {
        vendor != Vendor::Hithink || self.hithink.is_some()
    }

    async fn quote(&self, vendor: Vendor, instrument: &Instrument) -> Result<Quote, SourceError> {
        let malformed = |kind| SourceError::new(vendor, kind);
        match vendor {
            Vendor::Tencent => {
                let request = self.request(
                    &format!("https://qt.gtimg.cn/q={}", instrument.provider_code()),
                    TENCENT_REFERER,
                );
                let payload = self.get(vendor, request).await?;
                tencent_quote(&GB18030.decode(&payload).0, instrument).map_err(malformed)
            }
            Vendor::Eastmoney => {
                let fields = "f43,f44,f45,f46,f47,f48,f50,f51,f52,f57,f58,f59,f60,f86,f107,f124";
                let response = self
                    .get(
                        vendor,
                        self.request(EM_QUOTE, EM_REFERER)
                            .query(&[("secid", instrument.secid()), ("fields", fields.into())]),
                    )
                    .await?;
                eastmoney_quote(json_for(&response, vendor)?, instrument).map_err(malformed)
            }
            Vendor::Sina if instrument.market() != Market::BJ => {
                let request = self.request(
                    &format!("https://hq.sinajs.cn/list={}", instrument.provider_code()),
                    SINA_REFERER,
                );
                let payload = self.get(vendor, request).await?;
                sina_quote(&GB18030.decode(&payload).0, instrument).map_err(malformed)
            }
            Vendor::Hithink => {
                let thscode = instrument.thscode();
                let data = match instrument.kind() {
                    Kind::Stock => {
                        self.hithink_get("/api/a-share/prices/snapshot", &[("thscodes", thscode)])
                            .await?
                    }
                    Kind::Index => {
                        self.hithink_get(
                            "/api/a-share-index/prices/snapshot",
                            &[("thscodes", thscode)],
                        )
                        .await?
                    }
                    Kind::Etf => {
                        self.hithink_get("/api/fund/market/snapshot", &[("thscode", thscode)])
                            .await?
                    }
                };
                hithink_quote(&data, instrument).map_err(malformed)
            }
            _ => Err(malformed(Failure::Missing)),
        }
    }

    async fn daily(
        &self,
        vendor: Vendor,
        instrument: &Instrument,
        request: DailyRequest,
        calendar: &TradingCalendar,
    ) -> Result<Window, SourceError> {
        let error = |kind| SourceError::new(vendor, kind);
        if !vendor.supports(instrument, request.mode) {
            return Err(error(Failure::Missing));
        }
        let limit = request.limit;
        let end = request.end();
        let day = end.format("%Y%m%d").to_string();
        match vendor {
            Vendor::Tencent => self.tencent_daily(instrument, &request, calendar).await,
            Vendor::Eastmoney => {
                let queries = [
                    ("secid", instrument.secid()),
                    ("fields1", "f1,f2,f3,f4,f5,f6".into()),
                    ("fields2", "f51,f52,f53,f54,f55,f56".into()),
                    ("klt", "101".into()),
                    (
                        "fqt",
                        if request.mode == Mode::Qfq {
                            "1".into()
                        } else {
                            "0".into()
                        },
                    ),
                    ("lmt", limit.to_string()),
                    ("end", day),
                ];
                let response = self
                    .get(vendor, self.request(EM_DAILY, EM_REFERER).query(&queries))
                    .await?;
                eastmoney_window(json_for(&response, vendor)?, instrument, &request, calendar)
                    .map_err(error)
            }
            Vendor::Sina => {
                let extra = calendar
                    .expected_dates(end, request.today)
                    .into_iter()
                    .filter(|&date| date > end)
                    .count();
                let count = limit + extra;
                if count > 800 {
                    return Err(error(Failure::Missing));
                }
                let queries = [
                    ("symbol", instrument.provider_code()),
                    ("scale", "240".into()),
                    ("ma", "no".into()),
                    ("datalen", count.to_string()),
                ];
                let response = self
                    .get(
                        vendor,
                        self.request(SINA_DAILY, SINA_REFERER).query(&queries),
                    )
                    .await?;
                sina_window(json_for(&response, vendor)?, &request, calendar).map_err(error)
            }
            Vendor::Sohu => {
                let start = end
                    .checked_sub_days(Days::new((limit * 2 + 30).max(120) as u64))
                    .ok_or_else(|| error(Failure::InvalidData))?;
                let queries = [
                    ("code", format!("cn_{}", instrument.code())),
                    ("start", start.format("%Y%m%d").to_string()),
                    ("end", day),
                    ("stat", "0".into()),
                    ("order", "A".into()),
                    ("period", "d".into()),
                    ("rt", "json".into()),
                ];
                let response = self
                    .get(
                        vendor,
                        self.request(SOHU_DAILY, "https://q.stock.sohu.com/")
                            .query(&queries),
                    )
                    .await?;
                let payload = serde_json::from_str(&GB18030.decode(&response).0)
                    .map_err(|_| error(Failure::InvalidData))?;
                sohu_window(payload, instrument, &request, calendar).map_err(error)
            }
            Vendor::Cninfo => Err(error(Failure::Missing)),
            Vendor::Hithink => self.hithink_daily(instrument, &request, calendar).await,
        }
    }
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(HEX[(byte >> 4) as usize] as char);
            out.push(HEX[(byte & 0x0f) as usize] as char);
        }
    }
    out
}

const HEX: &[u8; 16] = b"0123456789ABCDEF";

pub(crate) fn json_for(body: &[u8], vendor: Vendor) -> Result<Value, SourceError> {
    serde_json::from_slice(body).map_err(|_| SourceError::new(vendor, Failure::InvalidData))
}

fn json(body: &[u8]) -> Result<Value, SourceError> {
    json_for(body, Vendor::Tencent)
}

fn tencent_window(
    payload: Value,
    symbol: &Instrument,
    request: &DailyRequest,
    calendar: &TradingCalendar,
) -> Result<Window, Failure> {
    if payload["code"].as_i64() != Some(0) || !payload.is_object() {
        return Err(Failure::InvalidData);
    }
    let data = payload.get("data").ok_or(Failure::InvalidData)?;
    if data.is_null() || data.as_array().is_some_and(Vec::is_empty) {
        return Err(Failure::Missing);
    }
    let node = data
        .as_object()
        .ok_or(Failure::InvalidData)?
        .get(&symbol.provider_code())
        .ok_or(Failure::IdentityMismatch)?;
    if node.is_null() || node.as_array().is_some_and(Vec::is_empty) {
        return Err(Failure::Missing);
    }
    let node = node.as_object().ok_or(Failure::InvalidData)?;
    let key = if request.mode == Mode::Qfq {
        "qfqday"
    } else {
        "day"
    };
    let rows = node.get(key).filter(|value| !value.is_null());
    let fallback = rows.is_none() && request.mode == Mode::Qfq;
    let rows = rows
        .or_else(|| fallback.then(|| node.get("day")).flatten())
        .ok_or(Failure::Missing)?;
    let mut window = window_from_rows(
        rows.clone(),
        request,
        calendar,
        1.0,
        request.mode == Mode::Qfq && !fallback,
        request.end(),
    )?;
    window.raw_fallback = fallback;
    Ok(window)
}

fn eastmoney_window(
    payload: Value,
    symbol: &Instrument,
    request: &DailyRequest,
    calendar: &TradingCalendar,
) -> Result<Window, Failure> {
    let data = payload.get("data").ok_or(Failure::InvalidData)?;
    if data.is_null() {
        return Err(Failure::Missing);
    }
    if data["code"].as_str() != Some(symbol.code())
        || data["market"].as_u64() != Some(u64::from(symbol.market().eastmoney_id()))
    {
        return Err(Failure::IdentityMismatch);
    }
    let rows = data
        .get("klines")
        .ok_or(Failure::Missing)?
        .as_array()
        .ok_or(Failure::InvalidData)?;
    let values = rows
        .iter()
        .map(|line| {
            line.as_str().map_or(Value::Null, |text| {
                Value::Array(
                    text.split(',')
                        .map(|col| Value::String(col.into()))
                        .collect(),
                )
            })
        })
        .collect();
    window_from_rows(
        Value::Array(values),
        request,
        calendar,
        1.0,
        false,
        request.end(),
    )
}

fn sina_window(
    payload: Value,
    request: &DailyRequest,
    calendar: &TradingCalendar,
) -> Result<Window, Failure> {
    if payload.is_null() {
        return Err(Failure::Missing);
    }
    let rows = payload.as_array().ok_or(Failure::InvalidData)?;
    let rows = rows
        .iter()
        .map(|row| {
            Value::Array(
                ["day", "open", "close", "high", "low", "volume"]
                    .iter()
                    .map(|&key| row[key].clone())
                    .collect(),
            )
        })
        .collect();
    window_from_rows(
        Value::Array(rows),
        request,
        calendar,
        100.0,
        false,
        request.today,
    )
}

fn sohu_window(
    payload: Value,
    symbol: &Instrument,
    request: &DailyRequest,
    calendar: &TradingCalendar,
) -> Result<Window, Failure> {
    let rows = payload.as_array().ok_or(Failure::InvalidData)?;
    let row = rows.first().ok_or(Failure::Missing)?;
    if row["code"].as_str() != Some(format!("cn_{}", symbol.code()).as_str()) {
        return Err(Failure::IdentityMismatch);
    }
    if !(row["status"].as_i64() == Some(0) || row["status"].as_str() == Some("0")) {
        return Err(Failure::Missing);
    }
    let rows = row["hq"].as_array().ok_or(Failure::Missing)?;
    let rows = rows
        .iter()
        .map(|row| {
            Value::Array(
                [0, 1, 2, 6, 5, 7]
                    .iter()
                    .map(|&index| row[index].clone())
                    .collect(),
            )
        })
        .collect();
    window_from_rows(
        Value::Array(rows),
        request,
        calendar,
        1.0,
        false,
        request.end(),
    )
}

fn hithink_window(
    data: &Value,
    symbol: &Instrument,
    request: &DailyRequest,
    calendar: &TradingCalendar,
) -> Result<Window, Failure> {
    if let Some(code) = data.get("thscode").and_then(Value::as_str)
        && !code.trim().eq_ignore_ascii_case(&symbol.thscode())
    {
        return Err(Failure::IdentityMismatch);
    }
    if let Some(interval) = data.get("interval").and_then(Value::as_str)
        && interval != "1d"
    {
        return Err(Failure::InvalidData);
    }
    let items = data
        .get("item")
        .and_then(Value::as_array)
        .ok_or(Failure::InvalidData)?;
    if items.is_empty() {
        return Err(Failure::Missing);
    }
    let mut rows = Vec::with_capacity(items.len());
    for bar in items {
        let obj = bar.as_object().ok_or(Failure::InvalidData)?;
        let date_ms = obj
            .get("date_ms")
            .and_then(Value::as_i64)
            .ok_or(Failure::InvalidData)?;
        let date = shanghai_time(date_ms)
            .ok_or(Failure::InvalidData)?
            .date_naive()
            .to_string();
        rows.push(Value::Array(vec![
            Value::String(date),
            obj.get("open_price").cloned().unwrap_or(Value::Null),
            obj.get("close_price").cloned().unwrap_or(Value::Null),
            obj.get("high_price").cloned().unwrap_or(Value::Null),
            obj.get("low_price").cloned().unwrap_or(Value::Null),
            obj.get("volume").cloned().unwrap_or(Value::Null),
        ]));
    }
    let divisor = if symbol.kind() == Kind::Index {
        1.0
    } else {
        100.0
    };
    window_from_rows(
        Value::Array(rows),
        request,
        calendar,
        divisor,
        false,
        request.end(),
    )
}

/// 整窗校验后才裁剪到指定末日；坏行、重复日期和节假日都不能进入候选。
fn window_from_rows(
    rows: Value,
    request: &DailyRequest,
    calendar: &TradingCalendar,
    divisor: f64,
    rights: bool,
    not_after: NaiveDate,
) -> Result<Window, Failure> {
    let rows = rows.as_array().ok_or(Failure::InvalidData)?;
    let mut bars = BTreeMap::new();
    for row in rows {
        let row = row
            .as_array()
            .filter(|row| row.len() >= 6)
            .ok_or(Failure::InvalidData)?;
        let date = row[0]
            .as_str()
            .and_then(parse_date)
            .filter(|&date| date <= not_after && calendar.is_open_day(date))
            .ok_or(Failure::InvalidData)?;
        let price = |i: usize| positive(number(&row[i])?)?.ok_or(Failure::InvalidData);
        let (open, close, high, low) = (price(1)?, price(2)?, price(3)?, price(4)?);
        let volume = nonnegative(number(&row[5])?)?.ok_or(Failure::InvalidData)? / divisor;
        if high < open.max(close) || low > open.min(close) || (volume == 0.0 && high != low) {
            return Err(Failure::InvalidData);
        }
        let event = rights
            .then(|| row.get(6))
            .flatten()
            .filter(|&value| value["cqr"].as_str().and_then(parse_date) == Some(date));
        let prior = event
            .and_then(|value| value["djr"].as_str().and_then(parse_date))
            .filter(|&day| day < date);
        let distribution = event
            .filter(|_| prior.is_some())
            .and_then(|event| event["FHcontent"].as_str())
            .filter(|text| text.chars().count() <= 120)
            .map(|text| text.trim().to_owned());
        let bar = DailyBar {
            date,
            open,
            close,
            high,
            low,
            volume: Some(volume),
            volume_conflict: false,
            reference_prev_close: None,
            limit_up: None,
            limit_down: None,
            ex_right_previous_date: prior,
            ex_right_distribution: distribution,
        };
        if bars.insert(date, bar).is_some() {
            return Err(Failure::InvalidData);
        }
    }
    let mut bars: Vec<_> = bars
        .into_values()
        .take_while(|bar| bar.date <= request.end())
        .collect();
    if bars.is_empty()
        || request
            .through
            .is_some_and(|day| bars.last().is_none_or(|bar| bar.date != day))
    {
        return Err(Failure::Missing);
    }
    if bars.len() > request.limit {
        bars = bars.split_off(bars.len() - request.limit);
    }
    Ok(Window {
        bars,
        raw_fallback: false,
    })
}

pub(crate) fn parse_date(date: &str) -> Option<NaiveDate> {
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .ok()
        .filter(|parsed| parsed.to_string() == date)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn http_boundary_distinguishes_verification_and_rate_limit() {
        assert_eq!(
            check_response(Vendor::Tencent, 200, b"\xef\xbb\xbf <html>verify</html>")
                .unwrap_err()
                .kind,
            Failure::VerificationRequired
        );
        assert_eq!(
            check_response(Vendor::Tencent, 403, b"waf.tencent.example")
                .unwrap_err()
                .kind,
            Failure::VerificationRequired
        );
        assert_eq!(
            check_response(Vendor::Tencent, 429, b"<html>rate limited</html>")
                .unwrap_err()
                .kind,
            Failure::RateLimited
        );
        assert_eq!(
            check_response(Vendor::Eastmoney, 504, b"service timed out")
                .unwrap_err()
                .kind,
            Failure::Timeout
        );
        assert!(check_response(Vendor::Tencent, 200, b"v_sh600000=\"data\";").is_ok());
    }

    #[test]
    fn whole_daily_window_rejects_market_mismatch_holidays_and_duplicates() {
        let symbol: Instrument = "SH000001".parse().unwrap();
        let date = |value: &str| parse_date(value).unwrap();
        let request = DailyRequest {
            mode: Mode::Raw,
            limit: 2,
            today: date("2026-12-15"),
            through: None,
        };
        let calendar = TradingCalendar::default();
        let mismatch =
            json!({"data":{"code":"000001","market":0,"klines":["2026-12-15,10,10,10,10,100"]}});
        assert_eq!(
            eastmoney_window(mismatch, &symbol, &request, &calendar).unwrap_err(),
            Failure::IdentityMismatch
        );
        for days in [
            ["2026-10-01", "2026-12-15"],
            ["2026-12-15", "2026-12-15"],
            ["2026-12-14", "2026-12-16"],
        ] {
            let body = json!([days.map(|date| json!([date, 10, 10, 10, 10, 1000]))]);
            assert_eq!(
                window_from_rows(
                    body[0].clone(),
                    &request,
                    &calendar,
                    1.0,
                    false,
                    request.today
                )
                .unwrap_err(),
                Failure::InvalidData
            );
        }
    }

    #[test]
    fn sina_historical_tail_excludes_newer_rows_before_truncating() {
        let request = DailyRequest {
            mode: Mode::Raw,
            limit: 2,
            today: parse_date("2026-12-15").unwrap(),
            through: parse_date("2026-12-14"),
        };
        let rows=["2026-12-11","2026-12-14","2026-12-15"].map(|date|
            json!({"day":date,"open":"10","close":"10","high":"10","low":"10","volume":"1200"}));
        let window = sina_window(json!(rows), &request, &TradingCalendar::default()).unwrap();
        assert_eq!(
            window
                .bars
                .iter()
                .map(|bar| bar.date.to_string())
                .collect::<Vec<_>>(),
            ["2026-12-11", "2026-12-14"]
        );
        assert_eq!(window.bars.last().unwrap().volume, Some(12.0));
    }

    #[test]
    fn hithink_url_validation_and_mode_support_enforce_boundaries() {
        assert_eq!(
            validate_hithink_base_url("").unwrap(),
            DEFAULT_HITHINK_BASE_URL
        );
        assert_eq!(
            validate_hithink_base_url("https://fuyao.aicubes.cn/").unwrap(),
            "https://fuyao.aicubes.cn"
        );
        assert!(validate_hithink_base_url("http://127.0.0.1:8787").is_ok());
        assert!(validate_hithink_base_url("http://fuyao.aicubes.cn").is_err());
        assert!(validate_hithink_base_url("https://fuyao.aicubes.cn?api_key=1").is_err());
        assert!(validate_hithink_base_url("https://user:pass@fuyao.aicubes.cn").is_err());

        let stock: Instrument = "SH600519".parse().unwrap();
        let etf: Instrument = "SH510300".parse().unwrap();
        let index: Instrument = "SH000001".parse().unwrap();
        assert!(Vendor::Hithink.supports(&stock, Mode::Raw));
        assert!(Vendor::Hithink.supports(&stock, Mode::Qfq));
        assert!(!Vendor::Hithink.supports(&etf, Mode::Raw));
        assert!(Vendor::Hithink.supports(&etf, Mode::Qfq));
        assert!(Vendor::Hithink.supports(&index, Mode::Raw));
        assert!(!Vendor::Hithink.supports(&index, Mode::Qfq));
    }

    fn spawn_mock_http_server(
        responses: Vec<(u16, String)>,
    ) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                seen.push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
            seen
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn hithink_loopback_handles_quotes_daily_announcements_rate_limit_and_auth() {
        let day1 = shanghai_day_millis(parse_date("2026-12-14").unwrap(), false).unwrap();
        let day2 = shanghai_day_millis(parse_date("2026-12-15").unwrap(), false).unwrap();
        let snap_ts = day2 + 15 * 3600 * 1000;
        let responses = vec![
            // 1. Stock snapshot (600519.SH)
            (
                200,
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "timestamp": snap_ts,
                        "total": 1,
                        "item": [{
                            "thscode": "600519.SH",
                            "ticker": "600519",
                            "last_price": 1500.0,
                            "prev_price": 1480.0,
                            "open_price": 1485.0,
                            "high_price": 1510.0,
                            "low_price": 1480.0,
                            "volume": 250000,
                            "turnover": 375000000.0
                        }]
                    }
                })
                .to_string(),
            ),
            // 2. Stock daily Raw (volume in shares -> /100 lots)
            (
                200,
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "timestamp": snap_ts,
                        "item": [
                            {"date_ms": day1, "open_price": 1470.0, "high_price": 1490.0, "low_price": 1465.0, "close_price": 1480.0, "volume": 200000, "turnover": 296000000.0},
                            {"date_ms": day2, "open_price": 1485.0, "high_price": 1510.0, "low_price": 1480.0, "close_price": 1500.0, "volume": 250000, "turnover": 375000000.0}
                        ]
                    }
                })
                .to_string(),
            ),
            // 3. ETF daily Qfq (with thscode identity check)
            (
                200,
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "timestamp": snap_ts,
                        "thscode": "510300.SH",
                        "interval": "1d",
                        "adjust": null,
                        "item": [
                            {"date_ms": day1, "open_price": 4.100, "high_price": 4.150, "low_price": 4.080, "close_price": 4.120, "volume": 5000000, "turnover": 20600000.0},
                            {"date_ms": day2, "open_price": 4.120, "high_price": 4.180, "low_price": 4.110, "close_price": 4.160, "volume": 6000000, "turnover": 24960000.0}
                        ]
                    }
                })
                .to_string(),
            ),
            // 4. Stock announcements
            (
                200,
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "items": [{
                            "seq": "60233885",
                            "title": "贵州茅台：年度分红公告",
                            "date": "2026-12-15",
                            "pc_url": "https://news.10jqka.com.cn/field/sn/20261215/60233885.shtml"
                        }]
                    }
                })
                .to_string(),
            ),
            // 5. Invalid key code=2003 -> Failure::Unavailable
            (
                200,
                json!({"code": 2003, "message": "invalid api key", "data": null}).to_string(),
            ),
            // 6. Rate limited code=4001 -> Failure::RateLimited + local cooldown
            (
                200,
                json!({"code": 4001, "message": "rate limit exceeded", "data": null}).to_string(),
            ),
        ];

        let (base_url, handle) = spawn_mock_http_server(responses);
        let sources = HttpSources::with_hithink(
            Duration::from_secs(5),
            Some(HithinkConfig {
                base_url,
                api_key: "ht-test-key-xyz".into(),
                timeout: Duration::from_secs(5),
            }),
        )
        .unwrap();
        let calendar = TradingCalendar::default();
        let stock: Instrument = "SH600519".parse().unwrap();
        let etf: Instrument = "SH510300".parse().unwrap();

        let q = sources.quote(Vendor::Hithink, &stock).await.unwrap();
        assert_eq!(q.vendor, Vendor::Hithink);
        assert_eq!(q.name, None);
        assert_eq!(q.price, 1500.0);
        assert_eq!(q.volume, Some(2500.0)); // 250000 股 -> 2500 手

        let req_raw = DailyRequest {
            mode: Mode::Raw,
            limit: 2,
            today: parse_date("2026-12-15").unwrap(),
            through: None,
        };
        let raw_win = sources
            .daily(Vendor::Hithink, &stock, req_raw, &calendar)
            .await
            .unwrap();
        assert_eq!(raw_win.bars.len(), 2);
        assert_eq!(raw_win.bars[1].close, 1500.0);
        assert_eq!(raw_win.bars[1].volume, Some(2500.0));

        // ETF Mode::Raw 必须被拒绝，Mode::Qfq 正常通过
        let etf_raw_err = sources
            .daily(
                Vendor::Hithink,
                &etf,
                DailyRequest {
                    mode: Mode::Raw,
                    limit: 2,
                    today: parse_date("2026-12-15").unwrap(),
                    through: None,
                },
                &calendar,
            )
            .await
            .unwrap_err();
        assert_eq!(etf_raw_err.kind, Failure::Missing);

        let etf_qfq = sources
            .daily(
                Vendor::Hithink,
                &etf,
                DailyRequest {
                    mode: Mode::Qfq,
                    limit: 2,
                    today: parse_date("2026-12-15").unwrap(),
                    through: None,
                },
                &calendar,
            )
            .await
            .unwrap();
        assert_eq!(etf_qfq.bars.len(), 2);
        assert_eq!(etf_qfq.bars[1].volume, Some(60_000.0));

        // Announcements via Collector
        let collector = crate::Collector::new(sources, calendar.clone());
        let anns = collector.announcements(&stock, 5).await.unwrap();
        assert_eq!(anns.len(), 1);
        assert_eq!(anns[0].title, "贵州茅台：年度分红公告");

        // code=2003 -> Unavailable
        let auth_err = collector
            .sources
            .quote(Vendor::Hithink, &stock)
            .await
            .unwrap_err();
        assert_eq!(auth_err.kind, Failure::Unavailable);

        // code=4001 -> RateLimited，随后立刻再请求命中本地冷却不再发包
        let rl_err = collector
            .sources
            .quote(Vendor::Hithink, &stock)
            .await
            .unwrap_err();
        assert_eq!(rl_err.kind, Failure::RateLimited);
        let cached_rl = collector
            .sources
            .quote(Vendor::Hithink, &stock)
            .await
            .unwrap_err();
        assert_eq!(cached_rl.kind, Failure::RateLimited);

        let seen = handle.join().unwrap();
        assert_eq!(seen.len(), 6);
        assert!(seen.iter().all(|req| req.to_ascii_lowercase().contains("x-api-key: ht-test-key-xyz")));
        assert!(seen[1].contains("adjust=none"));
        assert!(seen[2].contains("/api/fund/market/historical"));
        assert!(!seen[2].contains("adjust="));
    }
}
