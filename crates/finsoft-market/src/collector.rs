use crate::history_revision::{
    HistoryCheckpoint, HistoryDisputes, HistoryRevision, HistoryVersion, changed_dates,
    preserves_dates, price_changed,
};
use crate::quote::{Quote, QuoteStatus};
use crate::sources::{
    DailyRequest, Failure, HttpSources, Mode, SourceError, Sources, Vendor, Window,
};
use crate::symbol::Instrument;
use chrono::{NaiveDate, Timelike};
use finsoft_core::{
    calendar::{TradingCalendar, shanghai_time},
    ex_right::verify_distribution,
    exchange::{DailyBar, Kind, Symbol, exchange_limits, possible_daily_range, price_tick},
};
use serde::Serialize;
use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};

const HISTORY_SOURCES: [Vendor; 5] = [
    Vendor::Tencent,
    Vendor::Hithink,
    Vendor::Sina,
    Vendor::Eastmoney,
    Vendor::Sohu,
];

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    OutsideSession,
    Intraday,
    Finalizing,
    Finalized,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Pause {
    VerificationRequired,
    RateLimited,
    QuoteUnavailable,
    QuoteStale,
    AwaitingTrade,
    RestrictedInstrument,
    UnverifiedName,
    HistoryUnconfirmed,
    HistoryRevisionUnconfirmed,
    QuoteHistoryMismatch,
    FinalizationChanged,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceIssue {
    pub capability: &'static str,
    #[serde(flatten)]
    pub error: SourceError,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AlignedPrices {
    pub date: NaiveDate,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub finalized: bool,
}

/// 定稿窗口保留原始价格及独立来源证明。盘中补柱仅通过 Observation 返回。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct History {
    pub raw: Vec<DailyBar>,
    pub adjusted: Vec<DailyBar>,
    pub raw_vendor: Vendor,
    pub adjusted_vendor: Vendor,
    pub final_proof: Vec<Vendor>,
    pub adjusted_from_raw: bool,
    pub price_revision: u64,
    pub revision: HistoryRevision,
}

impl History {
    pub fn version(&self, symbol: &Instrument) -> HistoryVersion {
        HistoryVersion {
            instrument: symbol.provider_code(),
            first_date: self.raw[0].date,
            finalized_through: self.raw[self.raw.len() - 1].date,
            price_revision: self.price_revision,
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    pub instrument: Instrument,
    pub started_at: i64,
    pub captured_at: i64,
    pub market_date: NaiveDate,
    pub phase: Phase,
    pub required_through: NaiveDate,
    pub quote: Option<Quote>,
    pub quote_status: Option<QuoteStatus>,
    pub history: Option<History>,
    pub aligned_prices: Option<AlignedPrices>,
    pub pause: Option<Pause>,
    pub verification_url: Option<&'static str>,
    pub source_issues: Vec<SourceIssue>,
    pub history_version: Option<HistoryVersion>,
    /// 核验发生时所用的账本锚点，供发布时识别在途更正。
    #[serde(skip)]
    pub history_base: Option<HistoryVersion>,
    /// 只有完成本轮联合核验的窗口才能撤销上轮遗留的争议。
    #[serde(skip)]
    pub verified_disputes: HistoryDisputes,
    pub history_disputes: HistoryDisputes,
}

impl Observation {
    /// 保留联合选源的盘口配对，在发布时用同一套价格约束复验。
    pub fn prices_current(&self, now: i64, calendar: &TradingCalendar) -> Option<&AlignedPrices> {
        let aligned = self.aligned_prices.as_ref()?;
        let quote = self.quote.as_ref()?;
        let history = self.history.as_ref()?;
        let through = calendar.latest_completed_date(now)?;
        if self.pause.is_some()
            || self.required_through != through
            || history.raw.len() < 2
            || history.raw.last()?.date != through
            || quote.instrument != self.instrument
            || self.quote_status != Some(QuoteStatus::Current)
            || quote.status(now, calendar) != QuoteStatus::Current
        {
            return None;
        }
        (align(history, quote, calendar).as_ref() == Some(aligned)).then_some(aligned)
    }
}

/// 长窗采集中允许近窗降级保活时的封装结果，保持 `Observation` 影子契约不变。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackObservation {
    pub observation: Observation,
    pub archive_limited: bool,
    pub archive_requested_count: usize,
}

pub struct Collector {
    pub(crate) sources: HttpSources,
    pub(crate) calendar: TradingCalendar,
}

impl Collector {
    pub fn new(sources: HttpSources, calendar: TradingCalendar) -> Self {
        Self { sources, calendar }
    }

    /// 交付同时经过身份、时效、定稿和盘口核验的一次行情观测。
    pub async fn observe(
        &self,
        symbol: Instrument,
        limit: usize,
    ) -> Result<Observation, &'static str> {
        self.observe_since(symbol, limit, None).await
    }

    /// 用上一份双源定稿判断历史更正，并重新核验本轮实际成交与日线。
    pub async fn observe_since(
        &self,
        symbol: Instrument,
        limit: usize,
        prior: Option<&HistoryCheckpoint>,
    ) -> Result<Observation, &'static str> {
        observe_with(
            &self.sources,
            &self.calendar,
            symbol,
            limit,
            system_millis,
            prior,
        )
        .await
    }

    /// 长窗双源未达成时按 fresh 近窗重新独立核验（绝不复用旧票或长窗残留票）。
    pub async fn observe_with_fallback(
        &self,
        symbol: Instrument,
        limit: usize,
        fallback_limit: usize,
        prior: Option<&HistoryCheckpoint>,
    ) -> Result<FallbackObservation, &'static str> {
        observe_with_fallback_using(
            &self.sources,
            &self.calendar,
            symbol,
            limit,
            fallback_limit,
            system_millis,
            prior,
        )
        .await
    }
}

async fn observe_with_fallback_using(
    sources: &impl Sources,
    calendar: &TradingCalendar,
    symbol: Instrument,
    limit: usize,
    fallback_limit: usize,
    now: impl Fn() -> i64 + Copy,
    prior: Option<&HistoryCheckpoint>,
) -> Result<FallbackObservation, &'static str> {
    let primary = observe_with(sources, calendar, symbol.clone(), limit, now, prior).await?;
    let can_fallback = primary.history.is_none()
        && fallback_limit >= 2
        && fallback_limit < limit
        && !matches!(
            primary.pause,
            Some(Pause::VerificationRequired | Pause::FinalizationChanged)
        );
    if !can_fallback {
        return Ok(FallbackObservation {
            observation: primary,
            archive_limited: false,
            archive_requested_count: limit,
        });
    }
    let recent = observe_with(sources, calendar, symbol, fallback_limit, now, None).await?;
    if recent.history.is_some() {
        return Ok(FallbackObservation {
            observation: recent,
            archive_limited: true,
            archive_requested_count: limit,
        });
    }
    Ok(FallbackObservation {
        observation: primary,
        archive_limited: false,
        archive_requested_count: limit,
    })
}

pub(crate) fn system_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |time| time.as_millis() as i64)
}

fn phase(now: i64, calendar: &TradingCalendar) -> Option<(NaiveDate, Phase)> {
    let time = shanghai_time(now)?;
    let minutes = time.hour() * 60 + time.minute();
    let date = time.date_naive();
    let stage = if !calendar.is_open_day(date) || minutes < 555 {
        Phase::OutsideSession
    } else if minutes < 900 {
        Phase::Intraday
    } else if minutes < 905 {
        Phase::Finalizing
    } else {
        Phase::Finalized
    };
    Some((date, stage))
}

#[derive(Debug)]
struct Candidate {
    vendor: Vendor,
    window: Window,
}

fn note_issue(errors: &mut Vec<SourceIssue>, capability: &'static str, error: SourceError) {
    errors.push(SourceIssue { capability, error });
}

/// 不把镜像、前复权序列或陈旧报价计入独立收盘证明。
async fn observe_with(
    sources: &impl Sources,
    calendar: &TradingCalendar,
    symbol: Instrument,
    limit: usize,
    now: impl Fn() -> i64,
    prior: Option<&HistoryCheckpoint>,
) -> Result<Observation, &'static str> {
    if !(2..=660).contains(&limit) {
        return Err("日 K 窗口允许 2 至 660 根");
    }
    let started_at = now();
    let (today, _) = phase(started_at, calendar).ok_or("时钟无有效交易日期")?;
    let through = calendar
        .latest_completed_date(started_at)
        .ok_or("时钟无有效定稿日期")?;
    if let Some(prior) = prior {
        prior.validate(&symbol, limit, through)?;
    }
    let mut disputes = prior.map_or_else(HistoryDisputes::default, |checkpoint| {
        checkpoint.pending.clone()
    });
    let mut issues = Vec::new();
    let mut quotes = Vec::new();
    fetch_quote(sources, Vendor::Tencent, &symbol, &mut quotes, &mut issues).await;
    if !quotes
        .iter()
        .any(|quote| quote.status(now(), calendar) == QuoteStatus::Current)
    {
        fetch_quote(
            sources,
            Vendor::Eastmoney,
            &symbol,
            &mut quotes,
            &mut issues,
        )
        .await;
        if symbol.market() != crate::Market::BJ
            && !quotes
                .iter()
                .any(|quote| quote.status(now(), calendar) == QuoteStatus::Current)
        {
            fetch_quote(sources, Vendor::Sina, &symbol, &mut quotes, &mut issues).await;
        }
        // 同花顺快照不含中文简称，仅在无名称校验要求的指数标的作为报价回退源。
        if symbol.kind() == Kind::Index
            && sources.is_enabled(Vendor::Hithink)
            && !quotes
                .iter()
                .any(|quote| quote.status(now(), calendar) == QuoteStatus::Current)
        {
            fetch_quote(sources, Vendor::Hithink, &symbol, &mut quotes, &mut issues).await;
        }
    }
    let (mut raw, mut adjusted) = (Vec::new(), Vec::new());
    for vendor in HISTORY_SOURCES {
        if !sources.is_enabled(vendor) {
            continue;
        }
        let needed = symbol.kind() != Kind::Index;
        let supports_raw = vendor.supports(&symbol, Mode::Raw);
        let supports_qfq = needed && vendor.supports(&symbol, Mode::Qfq);
        match (supports_raw, supports_qfq) {
            (true, true) => {
                let (r, q) = tokio::join!(
                    fetch_window(
                        sources,
                        calendar,
                        vendor,
                        &symbol,
                        Mode::Raw,
                        today,
                        through,
                        limit,
                    ),
                    fetch_window(
                        sources,
                        calendar,
                        vendor,
                        &symbol,
                        Mode::Qfq,
                        today,
                        through,
                        limit,
                    )
                );
                record_window(r, vendor, &mut raw, &mut issues, "daily_raw");
                record_window(q, vendor, &mut adjusted, &mut issues, "daily_qfq");
            }
            (true, false) => {
                let r = fetch_window(
                    sources,
                    calendar,
                    vendor,
                    &symbol,
                    Mode::Raw,
                    today,
                    through,
                    limit,
                )
                .await;
                record_window(r, vendor, &mut raw, &mut issues, "daily_raw");
            }
            (false, true) => {
                let q = fetch_window(
                    sources,
                    calendar,
                    vendor,
                    &symbol,
                    Mode::Qfq,
                    today,
                    through,
                    limit,
                )
                .await;
                record_window(q, vendor, &mut adjusted, &mut issues, "daily_qfq");
            }
            (false, false) => {}
        }
        if pair_history(
            &raw,
            &adjusted,
            &symbol,
            calendar,
            through,
            limit,
            &quotes,
            now(),
            false,
            prior,
            &mut disputes,
        )
        .is_some()
        {
            break;
        }
    }
    let captured_at = now();
    let required = calendar
        .latest_completed_date(captured_at)
        .ok_or("时钟无有效定稿日期")?;
    let history = (required == through)
        .then(|| {
            pair_history(
                &raw,
                &adjusted,
                &symbol,
                calendar,
                through,
                limit,
                &quotes,
                captured_at,
                true,
                prior,
                &mut disputes,
            )
        })
        .flatten();
    let (quote, aligned) = select_quote(&quotes, history.as_ref(), calendar, captured_at);
    // 日线核验可能耗时跨越盘口缓存时效。此时改试独立报价，再用对应新前收重新配对。
    if required == through
        && aligned.is_none()
        && quote.as_ref().is_none_or(|q| {
            matches!(
                q.status(captured_at, calendar),
                QuoteStatus::Current | QuoteStatus::Stale | QuoteStatus::InvalidTime
            )
        })
    {
        for vendor in [Vendor::Eastmoney, Vendor::Sina, Vendor::Hithink] {
            if (vendor == Vendor::Sina && symbol.market() == crate::Market::BJ)
                || (vendor == Vendor::Hithink
                    && (symbol.kind() != Kind::Index || !sources.is_enabled(Vendor::Hithink)))
                || quotes.iter().any(|q| q.vendor == vendor)
                || issues
                    .iter()
                    .any(|issue| issue.capability == "quote" && issue.error.vendor == vendor)
            {
                continue;
            }
            fetch_quote(sources, vendor, &symbol, &mut quotes, &mut issues).await;
            let refreshed = now();
            if calendar.latest_completed_date(refreshed) != Some(through) {
                break;
            }
            let history = pair_history(
                &raw,
                &adjusted,
                &symbol,
                calendar,
                through,
                limit,
                &quotes,
                refreshed,
                true,
                prior,
                &mut disputes,
            );
            if select_quote(&quotes, history.as_ref(), calendar, refreshed)
                .1
                .is_some()
            {
                break;
            }
        }
    }
    let finished_at = now();
    let required_end = calendar
        .latest_completed_date(finished_at)
        .ok_or("时钟无有效定稿日期")?;
    let (market_date, stage) = phase(finished_at, calendar).ok_or("时钟无有效交易日期")?;
    let changed = required_end != through;
    let history = (!changed)
        .then(|| {
            pair_history(
                &raw,
                &adjusted,
                &symbol,
                calendar,
                through,
                limit,
                &quotes,
                finished_at,
                true,
                prior,
                &mut disputes,
            )
        })
        .flatten();
    let (quote, aligned_prices) = select_quote(&quotes, history.as_ref(), calendar, finished_at);
    let quote_status = quote
        .as_ref()
        .map(|quote| quote.status(finished_at, calendar));
    let pause = if changed {
        Some(Pause::FinalizationChanged)
    } else if history.is_none() && !disputes.is_empty() {
        Some(Pause::HistoryRevisionUnconfirmed)
    } else {
        pause_for(
            &quote_status,
            history.is_some(),
            aligned_prices.is_some(),
            &issues,
        )
    };
    let history_version = history.as_ref().map(|history| history.version(&symbol));
    let history_disputes = if history.is_some() {
        HistoryDisputes::default()
    } else {
        disputes
    };
    let verified_disputes = if history.is_some() {
        prior
            .map(|anchor| anchor.pending.clone())
            .unwrap_or_default()
    } else {
        HistoryDisputes::default()
    };
    Ok(Observation {
        history_base: prior.map(|anchor| anchor.version.clone()),
        verified_disputes,
        instrument: symbol,
        started_at,
        captured_at: finished_at,
        market_date,
        phase: stage,
        required_through: required_end,
        quote,
        quote_status,
        history,
        aligned_prices,
        pause,
        verification_url: (pause == Some(Pause::VerificationRequired))
            .then_some("https://qt.gtimg.cn/"),
        source_issues: issues,
        history_version,
        history_disputes,
    })
}

async fn fetch_quote(
    sources: &impl Sources,
    vendor: Vendor,
    symbol: &Instrument,
    quotes: &mut Vec<Quote>,
    issues: &mut Vec<SourceIssue>,
) {
    match sources.quote(vendor, symbol).await {
        Ok(quote) if &quote.instrument == symbol && quote.vendor == vendor => quotes.push(quote),
        Ok(_) => note_issue(
            issues,
            "quote",
            SourceError::new(vendor, Failure::IdentityMismatch),
        ),
        Err(error) => note_issue(issues, "quote", error),
    }
}

async fn fetch_window(
    sources: &impl Sources,
    calendar: &TradingCalendar,
    vendor: Vendor,
    symbol: &Instrument,
    mode: Mode,
    today: NaiveDate,
    through: NaiveDate,
    limit: usize,
) -> Result<Window, SourceError> {
    // 额外留一格给盘中占位柱。前复权必须按本轮上游截止日采集，即使今天的收盘尚未定稿。
    let mut window = sources
        .daily(
            vendor,
            symbol,
            DailyRequest {
                mode,
                limit: limit + 2,
                today,
                through: None,
            },
            calendar,
        )
        .await?;
    window.bars.retain(|bar| bar.date <= through);
    if window.bars.last().is_none_or(|bar| bar.date != through) {
        return Err(SourceError::new(vendor, Failure::Missing));
    }
    let exchange = symbol.exchange_symbol();
    if mode == Mode::Raw
        && !window
            .bars
            .iter()
            .all(|bar| possible_daily_range(bar, &exchange))
    {
        return Err(SourceError::new(vendor, Failure::InvalidData));
    }
    Ok(window)
}

fn record_window(
    result: Result<Window, SourceError>,
    vendor: Vendor,
    candidates: &mut Vec<Candidate>,
    issues: &mut Vec<SourceIssue>,
    capability: &'static str,
) {
    match result {
        Ok(window) => candidates.push(Candidate { vendor, window }),
        Err(error) => note_issue(issues, capability, error),
    }
}

fn trial_windows<'a>(
    candidate: &'a Candidate,
    adjusted: &'a Candidate,
    limit: usize,
) -> Option<(&'a [DailyBar], &'a [DailyBar])> {
    let raw = candidate.window.bars.as_slice();
    let adj = adjusted.window.bars.as_slice();
    let (raw, adj) = match (raw.first()?.date, adj.first()?.date) {
        (r, a) if r == a => (raw, adj),
        (r, a) if r < a && raw.get(1)?.date == a => (&raw[1..], adj),
        (r, a) if a < r && adj.get(1)?.date == r => (raw, &adj[1..]),
        _ => return None,
    };
    if raw.len() < limit
        || raw.len() != adj.len()
        || raw.iter().zip(adj).any(|(r, a)| r.date != a.date)
    {
        return None;
    }
    Some((&raw[raw.len() - limit..], &adj[adj.len() - limit..]))
}

fn close_enough(a: f64, b: f64, tick: f64) -> bool {
    (a - b).abs() <= tick / 2.0 + 1e-8
}

fn same_prices(left: &DailyBar, right: &DailyBar, tick: f64) -> bool {
    left.date == right.date
        && [left.open, left.high, left.low, left.close]
            .into_iter()
            .zip([right.open, right.high, right.low, right.close])
            .all(|(a, b)| close_enough(a, b, tick))
}

fn volume_agrees(a: &DailyBar, b: &DailyBar) -> bool {
    matches!((a.volume,b.volume),(Some(a),Some(b)) if (a>0.0)==(b>0.0))
}

fn confirmed_reference(history: &mut History, kind: Kind, symbol: &Symbol) -> bool {
    let tick = price_tick(kind);
    for i in 1..history.raw.len() {
        let prev = &history.raw[i - 1];
        let current = &history.raw[i];
        let adj = &history.adjusted[i];
        let after_action = if let Some(date) = adj.ex_right_previous_date {
            let Some(event) = adj.ex_right_distribution.as_ref().and_then(|text| {
                verify_distribution(
                    prev,
                    &history.adjusted[i - 1],
                    current,
                    adj,
                    date,
                    text,
                    kind,
                )
            }) else {
                return false;
            };
            Some(event.ex_right_prev_close)
        } else {
            None
        };
        let shared_basis = kind == Kind::Index
            || (same_prices(prev, &history.adjusted[i - 1], tick)
                && same_prices(current, adj, tick));
        let reference = after_action.or_else(|| shared_basis.then_some(prev.close));
        if let Some(reference) = reference {
            let (lower, upper) = exchange_limits(reference, symbol, current.date);
            if current.low < lower - 1e-8 || current.high > upper + 1e-8 {
                return false;
            }
            history.raw[i].reference_prev_close = Some(reference);
        }
    }
    true
}

fn pair_history(
    raw: &[Candidate],
    adjusted: &[Candidate],
    symbol: &Instrument,
    calendar: &TradingCalendar,
    through: NaiveDate,
    limit: usize,
    quotes: &[Quote],
    now: i64,
    allow_fallback: bool,
    prior: Option<&HistoryCheckpoint>,
    disputes: &mut HistoryDisputes,
) -> Option<History> {
    let kind = symbol.kind();
    let tick = price_tick(kind);
    let exchange = symbol.exchange_symbol();
    if let Some(prior) = prior {
        for candidate in raw {
            observe_correction(
                &prior.raw,
                &candidate.window.bars,
                &mut disputes.raw_dates,
                tick,
                true,
            );
        }
        for candidate in adjusted.iter().filter(|source| !source.window.raw_fallback) {
            observe_correction(
                &prior.adjusted,
                &candidate.window.bars,
                &mut disputes.adjusted_dates,
                tick,
                false,
            );
        }
    }
    for primary in raw {
        let tail = primary.window.bars.last()?;
        let proof: Vec<_> =
            raw.iter()
                .filter(|other| {
                    other.vendor != primary.vendor
                        && other.window.bars.last().is_some_and(|bar| {
                            same_prices(tail, bar, tick) && volume_agrees(tail, bar)
                        })
                })
                .collect();
        if proof.is_empty() {
            continue;
        }
        // 有同日独立盘口时，优先接受确能与其重新对齐的定稿组合。
        let same_day: Vec<_> = quotes
            .iter()
            .filter(|quote| {
                quote.quote_date == Some(through)
                    && quote.status(now, calendar) == QuoteStatus::Current
            })
            .collect();
        if !same_day.is_empty()
            && !same_day
                .iter()
                .any(|quote| matches_final(tail, quote, tick))
        {
            continue;
        }
        let entries = if kind == Kind::Index {
            std::slice::from_ref(primary)
        } else {
            adjusted
        };
        for qfq in entries
            .iter()
            .filter(|q| !q.window.raw_fallback || allow_fallback)
        {
            let Some((series, adjusted_series)) = trial_windows(primary, qfq, limit) else {
                continue;
            };
            if calendar
                .expected_dates(series[0].date, through)
                .iter()
                .copied()
                .ne(series.iter().map(|bar| bar.date))
            {
                continue;
            }
            let final_adj = &adjusted_series[adjusted_series.len() - 1];
            let live: Vec<_> = quotes
                .iter()
                .filter(|quote| {
                    quote.quote_date.is_some_and(|date| date > through)
                        && quote.status(now, calendar) == QuoteStatus::Current
                })
                .collect();
            if !same_prices(tail, final_adj, tick)
                && !live
                    .iter()
                    .any(|quote| close_enough(quote.prev_close, final_adj.close, tick))
            {
                continue;
            }
            // 腾讯未返回 qfqday 时，仅当原价窗口可由独立原价来源重建，才使用同口径窗口。
            if qfq.window.raw_fallback
                && !proof.iter().any(|other| {
                    other.window.bars.len() >= limit
                        && series
                            .iter()
                            .zip(&other.window.bars[other.window.bars.len() - limit..])
                            .all(|(a, b)| same_prices(a, b, tick))
                        && series
                            .iter()
                            .zip(adjusted_series)
                            .all(|(a, b)| same_prices(a, b, tick))
                })
            {
                continue;
            }
            let mut history = History {
                raw: series.to_vec(),
                adjusted: adjusted_series.to_vec(),
                raw_vendor: primary.vendor,
                adjusted_vendor: qfq.vendor,
                final_proof: std::iter::once(primary.vendor)
                    .chain(proof.iter().map(|other| other.vendor))
                    .collect(),
                adjusted_from_raw: qfq.window.raw_fallback,
                price_revision: 0,
                revision: HistoryRevision::default(),
            };
            if let Some(prior) = prior {
                retain_ex_right_evidence(&mut history, prior, tick);
            }
            if confirmed_reference(&mut history, kind, &exchange)
                && prior.is_none_or(|prior| {
                    confirm_revision(
                        &mut history,
                        prior,
                        disputes,
                        raw,
                        if kind == Kind::Index || qfq.window.raw_fallback {
                            raw
                        } else {
                            adjusted
                        },
                        calendar,
                        tick,
                    )
                })
            {
                return Some(history);
            }
        }
    }
    None
}

fn retain_ex_right_evidence(history: &mut History, prior: &HistoryCheckpoint, tick: f64) {
    for (raw, adjusted) in history.raw.iter().zip(&mut history.adjusted) {
        if adjusted.ex_right_previous_date.is_none()
            && let Some(old) = find_bar(&prior.adjusted, adjusted.date)
            && old.ex_right_previous_date.is_some()
            && same_prices(old, adjusted, tick)
            && find_bar(&prior.raw, raw.date).is_some_and(|old_raw| same_prices(old_raw, raw, tick))
        {
            adjusted.ex_right_previous_date = old.ex_right_previous_date;
            adjusted.ex_right_distribution = old.ex_right_distribution.clone();
        }
    }
}

fn traded(bar: &DailyBar) -> Option<bool> {
    bar.volume.map(|volume| volume > 0.0)
}

/// 只有当前采集中的两家独立供应商确认同一组争议值，才可发布改价。
fn confirm_revision(
    history: &mut History,
    prior: &HistoryCheckpoint,
    disputes: &HistoryDisputes,
    raw_sources: &[Candidate],
    adjusted_sources: &[Candidate],
    calendar: &TradingCalendar,
    tick: f64,
) -> bool {
    if !preserves_dates(&prior.raw, &history.raw, calendar)
        || !preserves_dates(&prior.adjusted, &history.adjusted, calendar)
    {
        return false;
    }
    // 请求窗口的第一根没有可推导前收，保留已经证明的同日证据。
    if let Some(first) = history.raw.first_mut() {
        if let Some(old) =
            find_bar(&prior.raw, first.date).filter(|old| same_prices(first, old, tick))
        {
            first.reference_prev_close = first.reference_prev_close.or(old.reference_prev_close);
            first.limit_up = first.limit_up.or(old.limit_up);
            first.limit_down = first.limit_down.or(old.limit_down);
        }
    }
    let raw_changes = changed_dates(&prior.raw, &history.raw, |a, b| {
        price_changed(a, b) || traded(a) != traded(b)
    });
    let adjusted_changes = changed_dates(&prior.adjusted, &history.adjusted, price_changed);
    let raw_votes = requires_votes(&history.raw, &raw_changes, &disputes.raw_dates, calendar);
    let adjusted_votes = requires_votes(
        &history.adjusted,
        &adjusted_changes,
        &disputes.adjusted_dates,
        calendar,
    );
    let checked = |series: &[DailyBar],
                   required: &BTreeSet<NaiveDate>,
                   sources: &[Candidate],
                   include_volume| {
        required.is_empty()
            || sources
                .iter()
                .filter(|candidate| include_volume || !candidate.window.raw_fallback)
                .filter(|candidate| {
                    required.iter().all(|&day| {
                        find_bar(&candidate.window.bars, day)
                            .zip(find_bar(series, day))
                            .is_some_and(|(a, b)| {
                                same_prices(a, b, tick)
                                    && (!include_volume || traded(a) == traded(b))
                            })
                    })
                })
                .map(|candidate| candidate.vendor)
                .collect::<BTreeSet<_>>()
                .len()
                >= 2
    };
    if !checked(&history.raw, &raw_votes, raw_sources, true)
        || !checked(&history.adjusted, &adjusted_votes, adjusted_sources, false)
    {
        return false;
    }
    let raw_dates = changed_dates(&prior.raw, &history.raw, |a, b| {
        price_changed(a, b) || a.volume != b.volume || a.volume_conflict != b.volume_conflict
    });
    let adjusted_dates = changed_dates(&prior.adjusted, &history.adjusted, |a, b| {
        price_changed(a, b) || a.volume != b.volume
    });
    let removed_closed_dates = prior
        .raw
        .iter()
        .filter(|bar| !calendar.is_open_day(bar.date))
        .map(|bar| bar.date)
        .collect::<Vec<_>>();
    let revised =
        !(raw_dates.is_empty() && adjusted_dates.is_empty() && removed_closed_dates.is_empty());
    history.price_revision = prior
        .version
        .price_revision
        .saturating_add(u64::from(revised));
    history.revision = HistoryRevision {
        raw_dates,
        adjusted_dates,
        removed_closed_dates,
    };
    true
}

fn find_bar(bars: &[DailyBar], date: NaiveDate) -> Option<&DailyBar> {
    bars.binary_search_by_key(&date, |bar| bar.date)
        .ok()
        .map(|index| &bars[index])
}

fn observe_correction(
    old: &[DailyBar],
    observed: &[DailyBar],
    disputed: &mut BTreeSet<NaiveDate>,
    tick: f64,
    include_volume: bool,
) {
    disputed.extend(changed_dates(old, observed, |a, b| {
        !same_prices(a, b, tick)
            || (include_volume && traded(a) != traded(b))
            || (!include_volume
                && b.ex_right_previous_date.is_some()
                && (a.ex_right_previous_date != b.ex_right_previous_date
                    || a.ex_right_distribution != b.ex_right_distribution))
    }));
}

fn requires_votes(
    series: &[DailyBar],
    changes: &[NaiveDate],
    disputed: &BTreeSet<NaiveDate>,
    calendar: &TradingCalendar,
) -> BTreeSet<NaiveDate> {
    let oldest = series[0].date;
    let latest = series[series.len() - 1].date;
    changes
        .iter()
        .chain(disputed)
        .copied()
        .filter(|&date| date >= oldest && date <= latest && calendar.is_open_day(date))
        .collect()
}

pub(crate) fn matches_final(bar: &DailyBar, quote: &Quote, tick: f64) -> bool {
    bar.volume
        .zip(quote.volume)
        .is_none_or(|(daily, live)| (daily > 0.0) == (live > 0.0))
        && close_enough(bar.close, quote.price, tick)
        && [
            (bar.open, quote.open),
            (bar.high, quote.high),
            (bar.low, quote.low),
        ]
        .into_iter()
        .all(|(a, b)| b.is_none_or(|b| close_enough(a, b, tick)))
        && quote.permits_prices(&[bar.open, bar.high, bar.low, bar.close])
}

pub(crate) fn align(
    history: &History,
    quote: &Quote,
    calendar: &TradingCalendar,
) -> Option<AlignedPrices> {
    let date = quote.quote_date?;
    let raw = history.raw.last()?;
    let adj = history.adjusted.last()?;
    let tick = price_tick(quote.instrument.kind());
    let (open, high, low, close, finalized) = if date == raw.date {
        let previous = history.raw.get(history.raw.len() - 2)?;
        let prior = raw.reference_prev_close.unwrap_or(previous.close);
        if !matches_final(raw, quote, tick) || (quote.prev_close - prior).abs() > tick + 1e-8 {
            return None;
        }
        (raw.open, raw.high, raw.low, raw.close, true)
    } else {
        if date < raw.date
            || calendar.expected_dates(raw.date, date).len() != 2
            || (quote.prev_close - adj.close).abs() > tick + 1e-8
        {
            return None;
        }
        (quote.open?, quote.high?, quote.low?, quote.price, false)
    };
    Some(AlignedPrices {
        date,
        open,
        high,
        low,
        close,
        finalized,
    })
}

fn select_quote(
    quotes: &[Quote],
    history: Option<&History>,
    calendar: &TradingCalendar,
    now: i64,
) -> (Option<Quote>, Option<AlignedPrices>) {
    let mut ordered: Vec<_> = quotes.iter().collect();
    ordered.sort_by_key(|quote| {
        let status = quote.status(now, calendar);
        (
            std::cmp::Reverse(!matches!(
                status,
                QuoteStatus::Stale | QuoteStatus::InvalidTime
            )),
            std::cmp::Reverse(quote.observed_at),
            std::cmp::Reverse(status == QuoteStatus::Restricted),
        )
    });
    let highest = ordered.first().copied();
    if highest.is_some_and(|quote| {
        matches!(
            quote.status(now, calendar),
            QuoteStatus::Restricted | QuoteStatus::AwaitingTrade
        )
    }) {
        return (highest.cloned(), None);
    }
    if let Some(history) = history {
        for quote in ordered
            .iter()
            .copied()
            .filter(|quote| quote.status(now, calendar) == QuoteStatus::Current)
        {
            if let Some(aligned) = align(history, quote, calendar) {
                return (Some(quote.clone()), Some(aligned));
            }
        }
    }
    (highest.cloned(), None)
}

fn pause_for(
    status: &Option<QuoteStatus>,
    history: bool,
    aligned: bool,
    issues: &[SourceIssue],
) -> Option<Pause> {
    let has = |kind| issues.iter().any(|issue| issue.error.kind == kind);
    match status {
        Some(QuoteStatus::AwaitingTrade) => Some(Pause::AwaitingTrade),
        Some(QuoteStatus::Restricted) => Some(Pause::RestrictedInstrument),
        Some(QuoteStatus::UnverifiedName) => Some(Pause::UnverifiedName),
        _ if !aligned && has(Failure::VerificationRequired) => Some(Pause::VerificationRequired),
        _ if !aligned && has(Failure::RateLimited) => Some(Pause::RateLimited),
        Some(QuoteStatus::Stale | QuoteStatus::InvalidTime) => Some(Pause::QuoteStale),
        None => Some(Pause::QuoteUnavailable),
        Some(QuoteStatus::Current) if !history => Some(Pause::HistoryUnconfirmed),
        Some(QuoteStatus::Current) if !aligned => Some(Pause::QuoteHistoryMismatch),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::DateTime;
    use std::{cell::Cell, collections::BTreeMap};

    #[derive(Default)]
    struct Replay<'a> {
        quotes: BTreeMap<Vendor, Result<Quote, Failure>>,
        bars: BTreeMap<(Vendor, bool), Vec<DailyBar>>,
        bar_errors: BTreeMap<(Vendor, bool), Failure>,
        advance: Option<(&'a Cell<i64>, i64)>,
    }

    impl Sources for Replay<'_> {
        fn is_enabled(&self, vendor: Vendor) -> bool {
            vendor != Vendor::Hithink
                || self.quotes.contains_key(&Vendor::Hithink)
                || self.bars.contains_key(&(Vendor::Hithink, false))
                || self.bars.contains_key(&(Vendor::Hithink, true))
                || self.bar_errors.contains_key(&(Vendor::Hithink, false))
                || self.bar_errors.contains_key(&(Vendor::Hithink, true))
        }
        async fn quote(&self, vendor: Vendor, _: &Instrument) -> Result<Quote, SourceError> {
            self.quotes
                .get(&vendor)
                .cloned()
                .unwrap_or(Err(Failure::Missing))
                .map_err(|kind| SourceError::new(vendor, kind))
        }
        async fn daily(
            &self,
            vendor: Vendor,
            _: &Instrument,
            request: DailyRequest,
            _: &TradingCalendar,
        ) -> Result<Window, SourceError> {
            if let Some((clock, later)) = self.advance {
                clock.set(later);
            }
            if let Some(&err) = self.bar_errors.get(&(vendor, request.mode == Mode::Qfq)) {
                return Err(SourceError::new(vendor, err));
            }
            let bars = self
                .bars
                .get(&(vendor, request.mode == Mode::Qfq))
                .cloned()
                .ok_or_else(|| SourceError::new(vendor, Failure::Missing))?;
            Ok(Window {
                bars,
                raw_fallback: false,
            })
        }
    }

    fn day(value: &str) -> NaiveDate {
        value.parse().unwrap()
    }
    fn at(date: &str, time: &str) -> i64 {
        DateTime::parse_from_rfc3339(&format!("{date}T{time}+08:00"))
            .unwrap()
            .timestamp_millis()
    }
    fn stock() -> Instrument {
        "SH600000".parse().unwrap()
    }

    fn daily(date: &str, price: f64) -> DailyBar {
        DailyBar {
            date: day(date),
            open: price,
            close: price,
            high: price + 0.2,
            low: price - 0.1,
            volume: Some(1000.0),
            volume_conflict: false,
            reference_prev_close: None,
            limit_up: None,
            limit_down: None,
            ex_right_previous_date: None,
            ex_right_distribution: None,
        }
    }

    fn quote(vendor: Vendor, time: &str, price: f64, previous: f64) -> Quote {
        let date = "2026-12-15";
        Quote {
            instrument: stock(),
            vendor,
            name: Some("浦发银行".into()),
            observed_at: Some(at(date, time)),
            quote_date: Some(day(date)),
            price,
            prev_close: previous,
            open: Some(price),
            high: Some(price + 0.2),
            low: Some(price - 0.1),
            limit_down: None,
            limit_up: None,
            volume: Some(1000.0),
            volume_ratio: None,
            amount: None,
        }
    }

    fn with_history(replay: &mut Replay<'_>, rows: Vec<DailyBar>, vendor: Vendor) {
        replay.bars.insert((vendor, false), rows.clone());
        replay.bars.insert((vendor, true), rows);
    }

    #[tokio::test]
    async fn live_ohlc_is_separate_and_requires_two_independent_final_sources() {
        let rows = vec![
            daily("2026-12-11", 10.0),
            daily("2026-12-14", 10.0),
            daily("2026-12-15", 10.2),
        ];
        let mut replay = Replay::default();
        with_history(&mut replay, rows.clone(), Vendor::Tencent);
        replay.quotes.insert(
            Vendor::Tencent,
            Ok(quote(Vendor::Tencent, "10:01:00", 10.2, 10.0)),
        );
        let now = || at("2026-12-15", "10:02:00");
        let calendar = TradingCalendar::default();
        let result = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(result.pause, Some(Pause::HistoryUnconfirmed));
        assert!(result.history.is_none());
        replay.bars.insert((Vendor::Sina, false), rows);
        let result = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(result.pause, None);
        let live = result.aligned_prices.unwrap();
        assert!(!live.finalized);
        assert_eq!(live.close, 10.2);
        let history = result.history.unwrap();
        assert_eq!(history.raw.last().unwrap().date, day("2026-12-14"));
        assert_eq!(history.final_proof, [Vendor::Tencent, Vendor::Sina]);
    }

    #[tokio::test]
    async fn a_disputed_history_needs_two_full_votes_and_retains_the_previous_version() {
        let rows = vec![
            daily("2026-12-10", 10.0),
            daily("2026-12-11", 10.0),
            daily("2026-12-14", 10.0),
        ];
        let mut replay = Replay::default();
        with_history(&mut replay, rows.clone(), Vendor::Tencent);
        replay.bars.insert((Vendor::Sina, false), rows.clone());
        let calendar = TradingCalendar::default();
        let now = || at("2026-12-15", "10:02:00");
        let observed = observe_with(&replay, &calendar, stock(), 3, now, None)
            .await
            .unwrap();
        let mut anchor = HistoryCheckpoint::for_history(&stock(), &observed.history.unwrap());
        let mut corrected = rows.clone();
        corrected[1].high = 10.25;
        with_history(&mut replay, corrected.clone(), Vendor::Tencent);

        let disputed = observe_with(&replay, &calendar, stock(), 3, now, Some(&anchor))
            .await
            .unwrap();
        assert_eq!(disputed.pause, Some(Pause::HistoryRevisionUnconfirmed));
        assert!(disputed.history_version.is_none());
        assert_eq!(
            disputed.history_disputes.raw_dates,
            BTreeSet::from([rows[1].date])
        );
        assert_eq!(
            disputed.history_disputes.adjusted_dates,
            BTreeSet::from([rows[1].date])
        );
        anchor.pending = disputed.history_disputes;

        replay
            .bars
            .insert((Vendor::Sina, false), rows[2..].to_vec());
        with_history(&mut replay, rows, Vendor::Tencent);
        let unconfirmed = observe_with(&replay, &calendar, stock(), 3, now, Some(&anchor))
            .await
            .unwrap();
        assert_eq!(unconfirmed.pause, Some(Pause::HistoryRevisionUnconfirmed));
        assert_eq!(unconfirmed.history_disputes, anchor.pending);

        with_history(&mut replay, corrected.clone(), Vendor::Tencent);
        with_history(&mut replay, corrected.clone(), Vendor::Eastmoney);
        let restored = observe_with(&replay, &calendar, stock(), 3, now, Some(&anchor))
            .await
            .unwrap();
        assert_eq!(restored.history_version.unwrap().price_revision, 1);
        assert!(restored.history_disputes.is_empty());
        let history = restored.history.unwrap();
        assert_eq!(history.raw[1].high, 10.25);
        assert_eq!(history.revision.raw_dates, [corrected[1].date]);
        assert_eq!(history.revision.adjusted_dates, [corrected[1].date]);
    }

    #[tokio::test]
    async fn finalized_append_rolls_the_window_without_bumping_the_price_revision() {
        let rows = vec![
            daily("2026-12-10", 10.0),
            daily("2026-12-11", 10.0),
            daily("2026-12-14", 10.0),
            daily("2026-12-15", 10.2),
        ];
        let mut replay = Replay::default();
        with_history(&mut replay, rows.clone(), Vendor::Tencent);
        replay.bars.insert((Vendor::Sina, false), rows);
        let calendar = TradingCalendar::default();
        let before = observe_with(
            &replay,
            &calendar,
            stock(),
            3,
            || at("2026-12-15", "15:04:59"),
            None,
        )
        .await
        .unwrap()
        .history
        .unwrap();
        let anchor = HistoryCheckpoint::for_history(&stock(), &before);
        let after = observe_with(
            &replay,
            &calendar,
            stock(),
            3,
            || at("2026-12-15", "15:05:00"),
            Some(&anchor),
        )
        .await
        .unwrap();
        let version = after.history_version.unwrap();
        assert_eq!(version.first_date, day("2026-12-11"));
        assert_eq!(version.finalized_through, day("2026-12-15"));
        assert_eq!(version.price_revision, anchor.version.price_revision);
        assert_eq!(after.history.unwrap().revision, HistoryRevision::default());
    }

    #[tokio::test]
    async fn verification_required_and_rate_limit_do_not_become_missing_symbols() {
        let calendar = TradingCalendar::default();
        let now = || at("2026-12-15", "10:02:00");
        for (fault, pause) in [
            (Failure::VerificationRequired, Pause::VerificationRequired),
            (Failure::RateLimited, Pause::RateLimited),
        ] {
            let mut replay = Replay::default();
            replay.quotes.insert(Vendor::Tencent, Err(fault));
            let result = observe_with(&replay, &calendar, stock(), 2, now, None)
                .await
                .unwrap();
            assert_eq!(result.pause, Some(pause));
            assert_eq!(
                result.verification_url.is_some(),
                fault == Failure::VerificationRequired
            );
        }
    }

    #[tokio::test]
    async fn mismatched_final_high_uses_an_independent_quote() {
        let rows = vec![daily("2026-12-14", 10.0), daily("2026-12-15", 10.3)];
        let mut replay = Replay::default();
        with_history(&mut replay, rows.clone(), Vendor::Tencent);
        replay.bars.insert((Vendor::Sina, false), rows);
        let mut bad = quote(Vendor::Tencent, "15:00:00", 10.3, 10.0);
        bad.high = Some(10.8);
        replay.quotes.insert(Vendor::Tencent, Ok(bad));
        let now = || at("2026-12-15", "15:10:00");
        let calendar = TradingCalendar::default();
        let checked = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(checked.pause, Some(Pause::HistoryUnconfirmed));
        replay.quotes.insert(
            Vendor::Eastmoney,
            Ok(quote(Vendor::Eastmoney, "15:00:00", 10.3, 10.0)),
        );
        let checked = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(checked.pause, None);
        assert_eq!(checked.quote.unwrap().vendor, Vendor::Eastmoney);
        assert!(checked.aligned_prices.unwrap().finalized);
    }

    #[tokio::test]
    async fn across_finalization_the_earlier_window_cannot_be_delivered() {
        let rows = vec![
            daily("2026-12-11", 10.0),
            daily("2026-12-14", 10.0),
            daily("2026-12-15", 10.3),
        ];
        let clock = Cell::new(at("2026-12-15", "15:04:59"));
        let mut replay = Replay {
            advance: Some((&clock, at("2026-12-15", "15:05:00"))),
            ..Replay::default()
        };
        with_history(&mut replay, rows.clone(), Vendor::Tencent);
        replay.bars.insert((Vendor::Sina, false), rows);
        replay.quotes.insert(
            Vendor::Tencent,
            Ok(quote(Vendor::Tencent, "15:00:00", 10.3, 10.0)),
        );
        let result = observe_with(
            &replay,
            &TradingCalendar::default(),
            stock(),
            2,
            || clock.get(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(result.phase, Phase::Finalized);
        assert_eq!(result.required_through, day("2026-12-15"));
        assert_eq!(result.pause, Some(Pause::FinalizationChanged));
        assert!(result.history.is_none());
    }

    #[tokio::test]
    async fn only_consistent_distribution_can_rebase_final_price() {
        let raw = vec![daily("2026-12-14", 10.0), daily("2026-12-15", 9.2)];
        let mut adjusted = vec![daily("2026-12-14", 9.0), daily("2026-12-15", 9.2)];
        adjusted[1].ex_right_previous_date = Some(day("2026-12-14"));
        adjusted[1].ex_right_distribution = Some("10派10元".into());
        let mut replay = Replay::default();
        replay.bars.insert((Vendor::Tencent, false), raw.clone());
        replay.bars.insert((Vendor::Sina, false), raw);
        replay
            .bars
            .insert((Vendor::Tencent, true), adjusted.clone());
        replay.quotes.insert(
            Vendor::Tencent,
            Ok(quote(Vendor::Tencent, "15:00:00", 9.2, 9.0)),
        );
        let now = || at("2026-12-15", "15:10:00");
        let calendar = TradingCalendar::default();
        let checked = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(checked.pause, None);
        assert_eq!(
            checked.history.unwrap().raw[1].reference_prev_close,
            Some(9.0)
        );
        adjusted[1].ex_right_distribution = Some("10派5元".into());
        replay.bars.insert((Vendor::Tencent, true), adjusted);
        let checked = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(checked.pause, Some(Pause::HistoryUnconfirmed));
    }

    #[tokio::test]
    async fn long_window_failure_falls_back_to_fresh_dual_source_recent_window() {
        let short_rows = vec![daily("2026-12-14", 10.0), daily("2026-12-15", 10.2)];
        let mut replay = Replay::default();
        with_history(&mut replay, short_rows.clone(), Vendor::Tencent);
        replay.bars.insert((Vendor::Sina, false), short_rows);
        replay.quotes.insert(
            Vendor::Tencent,
            Ok(quote(Vendor::Tencent, "15:00:00", 10.2, 10.0)),
        );
        let now = || at("2026-12-15", "15:10:00");
        let calendar = TradingCalendar::default();
        // 请求 4 根不足，自动按近窗 2 根双源独立核验并标记 archive_limited
        let res = observe_with_fallback_using(&replay, &calendar, stock(), 4, 2, now, None)
            .await
            .unwrap();
        assert!(res.archive_limited);
        assert_eq!(res.archive_requested_count, 4);
        assert_eq!(res.observation.pause, None);
        assert_eq!(res.observation.history.as_ref().unwrap().raw.len(), 2);

        // 近窗仅有单源时拒绝降级发布
        replay.bars.remove(&(Vendor::Sina, false));
        let rejected = observe_with_fallback_using(&replay, &calendar, stock(), 4, 2, now, None)
            .await
            .unwrap();
        assert!(!rejected.archive_limited);
        assert!(rejected.observation.history.is_none());
    }

    #[tokio::test]
    async fn hithink_pairs_with_tencent_and_degrades_gracefully_on_rate_limit() {
        let rows = vec![daily("2026-12-14", 10.0), daily("2026-12-15", 10.2)];
        let now = || at("2026-12-15", "15:10:00");
        let calendar = TradingCalendar::default();

        // 1. 腾讯 + 同花顺双源独立确认（无需新浪/东财）
        let mut replay = Replay::default();
        with_history(&mut replay, rows.clone(), Vendor::Tencent);
        with_history(&mut replay, rows.clone(), Vendor::Hithink);
        replay.quotes.insert(
            Vendor::Tencent,
            Ok(quote(Vendor::Tencent, "15:00:00", 10.2, 10.0)),
        );
        let ok = observe_with(&replay, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(ok.pause, None);
        assert_eq!(
            ok.history.as_ref().unwrap().final_proof,
            [Vendor::Tencent, Vendor::Hithink]
        );

        // 2. 同花顺限流时自动回退腾讯 + 新浪，不阻断扫盘
        let mut fallback = Replay::default();
        with_history(&mut fallback, rows.clone(), Vendor::Tencent);
        fallback
            .bar_errors
            .insert((Vendor::Hithink, false), Failure::RateLimited);
        fallback
            .bar_errors
            .insert((Vendor::Hithink, true), Failure::RateLimited);
        fallback.bars.insert((Vendor::Sina, false), rows);
        fallback.quotes.insert(
            Vendor::Tencent,
            Ok(quote(Vendor::Tencent, "15:00:00", 10.2, 10.0)),
        );
        let recovered = observe_with(&fallback, &calendar, stock(), 2, now, None)
            .await
            .unwrap();
        assert_eq!(recovered.pause, None);
        assert_eq!(
            recovered.history.as_ref().unwrap().final_proof,
            [Vendor::Tencent, Vendor::Sina]
        );

        // 3. ETF 仅使用同花顺 Qfq（不污染 Raw），仍需腾讯 + 新浪双源确认 Raw
        let etf: Instrument = "SH510300".parse().unwrap();
        let etf_rows = vec![daily("2026-12-14", 4.10), daily("2026-12-15", 4.12)];
        let mut etf_quote = quote(Vendor::Tencent, "15:00:00", 4.12, 4.10);
        etf_quote.instrument = etf.clone();
        etf_quote.name = Some("沪深300ETF".into());
        let mut etf_replay = Replay::default();
        etf_replay
            .bars
            .insert((Vendor::Tencent, false), etf_rows.clone());
        etf_replay
            .bars
            .insert((Vendor::Hithink, true), etf_rows.clone());
        etf_replay
            .bars
            .insert((Vendor::Sina, false), etf_rows);
        etf_replay.quotes.insert(Vendor::Tencent, Ok(etf_quote));
        let etf_obs = observe_with(&etf_replay, &calendar, etf, 2, now, None)
            .await
            .unwrap();
        assert_eq!(etf_obs.pause, None);
        let etf_hist = etf_obs.history.unwrap();
        assert_eq!(etf_hist.final_proof, [Vendor::Tencent, Vendor::Sina]);
        assert_eq!(etf_hist.adjusted_vendor, Vendor::Hithink);
    }
}
