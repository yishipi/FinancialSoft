use crate::{
    market_scan::{MarketScan, MarketScanOutcome, publish_market_scan},
    prefill::style_benchmark,
    runtime::{RadarResult, RuntimeJobs, ScanPurpose},
    scan::{
        ObservedTarget, PreparedTarget, ScanOutcome, ScanSettings, ScanTrigger,
        collect_shadow_observation,
        observed::{change_pct, contiguous_start, verified_window},
        record_observed_target,
    },
    summary::SummaryWork,
};
use chrono::{DateTime, Datelike, SecondsFormat, Timelike, Weekday};
use finsoft_core::{
    calendar::{TradingCalendar, shanghai_time},
    exchange::{DailyBar, Kind},
    short_term::radar_strength,
};
use finsoft_market::{Collector, Instrument, Observation};
use finsoft_storage::{LedgerRow, LedgerWriter, WatchVersion};
use serde_json::json;
use std::{
    collections::HashMap,
    time::{SystemTime, UNIX_EPOCH},
};

const HISTORY_BARS: usize = 260;

/// Node 固定轮动池顺序同时作为同分时的排行顺序。
const RADAR_POOL: [(&str, &str); 18] = [
    ("sh510300", "大盘蓝筹"),
    ("sz159915", "成长宽基"),
    ("sh588000", "硬科技宽基"),
    ("sh512100", "中小盘成长"),
    ("sh515050", "通信/5G"),
    ("sh512480", "半导体芯片"),
    ("sh512720", "信创/软件"),
    ("sz159869", "传媒游戏"),
    ("sh515030", "新能源车"),
    ("sh515790", "光伏新能源"),
    ("sh512660", "国防军工"),
    ("sh512010", "医疗医药"),
    ("sz159928", "大消费"),
    ("sh512880", "非银券商"),
    ("sh512800", "国有/股份行"),
    ("sh510880", "高股息红利"),
    ("sh518880", "贵金属避险"),
    ("sh515220", "周期资源"),
];

/// 用原生采集器执行隔离运行时的扫盘、雷达和评分卡作业。
pub struct NativeMarketJobs {
    collector: Collector,
    session: String,
    sequence: u64,
}

impl NativeMarketJobs {
    pub fn new(collector: Collector, session: String) -> Self {
        Self {
            collector,
            session,
            sequence: 0,
        }
    }

    fn next_id(&mut self) -> String {
        self.sequence += 1;
        format!("shadow-{}-{}-{}", self.session, system_ms(), self.sequence)
    }

    async fn observe(&self, ledger: &LedgerWriter, code: &str) -> Result<Observation, String> {
        let instrument = code
            .parse::<Instrument>()
            .map_err(|_| format!("证券代码无效 {code}"))?;
        collect_shadow_observation(ledger, &self.collector, instrument, HISTORY_BARS)
            .await
            .map_err(|error| error.to_string())
    }

    async fn prepare_style(
        &self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
        code: &str,
        market: &Observation,
    ) -> Option<(String, i64, chrono::NaiveDate, Vec<DailyBar>)> {
        let fallback = (code == "sh000688").then_some("sh000852");
        for candidate in [Some(code), fallback].into_iter().flatten() {
            let instrument = if candidate == "sh000001" {
                None
            } else {
                self.observe(ledger, candidate).await.ok()
            };
            let source = if candidate == "sh000001" {
                market
            } else if let Some(observed) = instrument.as_ref() {
                observed
            } else {
                continue;
            };
            let secid = source.instrument.secid();
            let Some((window, _)) =
                verified_window(source, candidate, &secid, settings, system_ms())
            else {
                continue;
            };
            if candidate != "sh000001"
                && !matches!(ledger.publish_shadow_aux_history(&window), Ok(true))
            {
                continue;
            }
            return Some((
                candidate.into(),
                window.revision,
                window.raw.last()?.date,
                window.adjusted.to_vec(),
            ));
        }
        None
    }

    async fn scan_native(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
    ) -> Result<SummaryWork, String> {
        let targets = ledger
            .shadow_scan_targets()
            .map_err(|error| error.to_string())?;
        let sh = self.observe(ledger, "sh000001").await?;
        let overview = self.collector.market_overview(&sh).await;
        let id = self.next_id();
        let phase = session_phase(overview.captured_at, settings.inputs.calendar);
        let market = publish_market_scan(
            ledger,
            MarketScan {
                id: &id,
                session: &self.session,
                phase,
                observation: &sh,
                overview: &overview,
                decision_key: settings.inputs.decision_key,
                trigger: ScanTrigger::Periodic,
            },
            settings,
            system_ms,
        )
        .map_err(|error| error.to_string())?;
        let market_ok = market != MarketScanOutcome::Paused;
        let mut result = SummaryWork::default();
        if !market_ok {
            result
                .issues
                .push("大盘行情未核验，暂停依赖大盘的决策".into());
        }
        let market_bars = verified_window(&sh, "sh000001", "MARKET", settings, system_ms())
            .map(|(_, bars)| bars)
            .unwrap_or_default();
        let market_calendar = sh
            .history
            .as_ref()
            .map(|history| history.raw.iter().map(|bar| bar.date).collect::<Vec<_>>())
            .unwrap_or_default();
        let mut styles = HashMap::new();
        for row in targets {
            let code = row["tencentCode"].as_str().unwrap_or_default();
            let observed = match self.observe(ledger, code).await {
                Ok(obs) => obs,
                Err(error) => {
                    result.issues.push(format!("{code}：{error}"));
                    continue;
                }
            };
            let id = self.next_id();
            let watch = watch_version(&row).ok_or("自选账本缺少决策版本")?;
            let secid = observed.instrument.secid();
            let preference = row["preferredStrategy"]
                .as_str()
                .filter(|&key| key != "auto")
                .unwrap_or(settings.global_strategy);
            let style = if preference == "atr_vol_trend" && market_ok {
                let code = style_benchmark(
                    &observed.instrument,
                    row["benchmarkCode"].as_str().unwrap_or("auto"),
                );
                if !styles.contains_key(code) {
                    styles.insert(code, self.prepare_style(ledger, settings, code, &sh).await);
                }
                styles.get(code).and_then(Option::as_ref)
            } else {
                None
            };
            let strategy = strategy_bars(&observed, code, &secid, settings, preference);
            let flow = self
                .collector
                .fund_flow(&observed.instrument)
                .await
                .ok()
                .flatten();
            let outcome = record_observed_target(
                ledger,
                ObservedTarget {
                    watch: &watch,
                    id: &id,
                    session: &self.session,
                    decision_key: settings.inputs.decision_key,
                    trigger: ScanTrigger::Periodic,
                    observation: &observed,
                    analysis: PreparedTarget {
                        daily_bars: &[],
                        announcements: &[],
                        strategy_bars: &strategy,
                        benchmark_bars: &market_bars,
                        style_bars: style.map(|style| style.3.as_slice()),
                        position_calendar: &market_calendar,
                        style_benchmark: style.map(|style| style.0.as_str()),
                        style_revision: style.map(|style| style.1),
                        style_last: style.map(|style| style.2),
                        reasons: Vec::new(),
                        risks: Vec::new(),
                    },
                    quote_dependencies: Vec::new(),
                    fund_flow: flow.as_ref(),
                },
                settings,
                system_ms,
            );
            match outcome {
                Ok(ScanOutcome::Published(_) | ScanOutcome::Retained(_)) => {
                    result.targets.push(secid)
                }
                Ok(ScanOutcome::Paused { reason, .. }) => {
                    result.issues.push(format!("{code}：{reason}"))
                }
                Ok(ScanOutcome::Expired) => result.issues.push(format!("{code}：报价已过期")),
                Err(error) => result.issues.push(format!("{code}：{error}")),
            }
        }
        if !market_ok && result.targets.is_empty() {
            return Err(result.issues.join("；"));
        }
        Ok(result)
    }

    async fn radar_native(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
    ) -> Result<RadarResult, String> {
        let mut ranked = Vec::new();
        for (code, sector) in RADAR_POOL {
            let Ok(observed) = self.observe(ledger, code).await else {
                continue;
            };
            let secid = observed.instrument.secid();
            let Some((window, bars)) =
                verified_window(&observed, code, &secid, settings, system_ms())
            else {
                continue;
            };
            let Some(quote) = observed.quote.as_ref() else {
                continue;
            };
            let Some(price) = observed.aligned_prices.as_ref().map(|prices| prices.close) else {
                continue;
            };
            let Some(pct) = change_pct(Some(price), Some(quote.prev_close)) else {
                continue;
            };
            let effective = &bars[bars.len().saturating_sub(
                160 + usize::from(!observed.aligned_prices.as_ref().unwrap().finalized),
            )..];
            let Some(mut row) = radar_strength(effective, price, pct) else {
                continue;
            };
            if !matches!(ledger.publish_shadow_aux_history(&window), Ok(true)) {
                continue;
            }
            let use_source = json!({"code":observed.instrument.code(),"secid":secid,"tencentCode":code,
                "name":quote.name.as_deref().unwrap_or_else(||observed.instrument.code()),"sector":sector,"price":price,
                "pctChange":pct,"quoteDate":quote.quote_date,"quoteObservedAt":quote.observed_at,"dailyKlineAligned":true,
                "marketHistoryRevision":window.revision,"marketHistoryLastDate":window.raw.last().map(|bar|bar.date)});
            row.as_object_mut()
                .unwrap()
                .extend(use_source.as_object().unwrap().clone());
            ranked.push(row);
        }
        let checked_at = system_ms();
        ranked.retain(|row| {
            crate::prefill::stored_quote_current(
                row,
                row["price"].as_f64(),
                checked_at,
                settings.inputs.calendar,
            ) && row["marketHistoryLastDate"]
                .as_str()
                .and_then(|day| day.parse().ok())
                == settings.inputs.calendar.latest_completed_date(checked_at)
        });
        if ranked.is_empty() {
            return Err("轮动雷达未取得可核验的 ETF 行情".into());
        }
        ranked
            .sort_by_key(|item| std::cmp::Reverse(item["radarScore"].as_u64().unwrap_or_default()));
        let at = system_ms();
        let id = self.next_id();
        let date = DateTime::from_timestamp_millis(at)
            .ok_or("轮动雷达时间无效")?
            .to_rfc3339_opts(SecondsFormat::Millis, true);
        let snapshot = json!({"capturedAt":date,"all":ranked,"poolSize":RADAR_POOL.len(),"scannedCount":ranked.len(),"rankedCount":ranked.len(),
            "leaders":ranked.iter().take(5).collect::<Vec<_>>(),"turnaround":ranked.iter().filter(|row|row["turningStrong"]==true).take(4).collect::<Vec<_>>(),
            "weakest":ranked.iter().rev().take(4).collect::<Vec<_>>()});
        ledger
            .save_shadow_radar(&id, &date, &snapshot)
            .map_err(|error| error.to_string())?;
        Ok(RadarResult {
            ranked,
            pool_size: RADAR_POOL.len(),
        })
    }
}

impl RuntimeJobs for NativeMarketJobs {
    async fn scan(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
        _purpose: ScanPurpose,
    ) -> Result<SummaryWork, String> {
        self.scan_native(ledger, settings).await
    }
    async fn radar(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
    ) -> Result<RadarResult, String> {
        self.radar_native(ledger, settings).await
    }
    async fn scorecard(
        &mut self,
        ledger: &mut LedgerWriter,
        settings: &ScanSettings<'_>,
    ) -> Result<Vec<String>, String> {
        crate::scorecard::evaluate_cached_scorecard(ledger, settings.inputs.calendar, system_ms())
            .map_err(|error| error.to_string())
    }
}

fn strategy_bars(
    observed: &Observation,
    code: &str,
    secid: &str,
    settings: &ScanSettings<'_>,
    strategy: &str,
) -> Vec<DailyBar> {
    let Some((window, mut bars)) = verified_window(observed, code, secid, settings, system_ms())
    else {
        return Vec::new();
    };
    let finalized = observed
        .aligned_prices
        .as_ref()
        .is_some_and(|prices| prices.finalized);
    if matches!(strategy, "atr_vol_trend" | "vp_mean_reversion") {
        if !finalized {
            return Vec::new();
        }
        return finsoft_core::live_factors::verified_strategy_series(
            window.raw,
            window.adjusted,
            settings.inputs.calendar,
            observed.instrument.kind(),
            true,
        );
    }
    if observed.instrument.kind() == Kind::Etf {
        let mut verified = finsoft_core::live_factors::verified_strategy_series(
            window.raw,
            window.adjusted,
            settings.inputs.calendar,
            Kind::Etf,
            false,
        );
        let Some(last) = verified.last() else {
            return Vec::new();
        };
        if !finalized {
            let current = bars.pop().unwrap();
            let quote = observed.quote.as_ref().unwrap();
            if (last.close - quote.prev_close).abs()
                > finsoft_core::exchange::price_tick(Kind::Etf) + 1e-8
            {
                return Vec::new();
            }
            verified.push(current);
        }
        return verified;
    }
    let start = contiguous_start(&bars, settings).max(bars.len().saturating_sub(120));
    bars.split_off(start)
}

fn watch_version(row: &LedgerRow) -> Option<WatchVersion> {
    Some(WatchVersion {
        id: row["id"].as_str()?.into(),
        revision: row["decisionRevision"].as_i64()?,
    })
}

fn session_phase(at: i64, calendar: &TradingCalendar) -> &'static str {
    let Some(now) = shanghai_time(at) else {
        return "closed";
    };
    if matches!(now.weekday(), Weekday::Sat | Weekday::Sun) {
        return "weekend";
    }
    if !calendar.is_open_day(now.date_naive()) {
        return "holiday";
    }
    match now.hour() * 60 + now.minute() {
        555..=569 => "pre_open",
        570..=690 => "morning",
        691..=779 => "midday_break",
        780..=900 => "afternoon",
        _ => "closed",
    }
}

fn system_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}
