use crate::extras::SectorRank;
use crate::collector::{Collector, Observation, align, system_millis};
use crate::quote::{
    Quote, QuoteStatus, current_time, local_time, minute, name, nonnegative, number, positive,
};
use crate::sources::{Failure, SourceError, Sources, Vendor, json_for};
use crate::symbol::Instrument;
use chrono::NaiveDate;
use finsoft_core::{
    calendar::{TradingCalendar, shanghai_time},
    exchange::{Kind, core_index_secids},
};
use serde::Serialize;
use serde_json::Value;

const EASTMONEY_LIST: &str = "https://push2.eastmoney.com/api/qt/ulist.np/get";
const EASTMONEY_FLOW: &str = "https://push2.eastmoney.com/api/qt/stock/fflow/kline/get";
const REFERER: &str = "https://quote.eastmoney.com/";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FundFlow {
    pub instrument: Instrument,
    pub vendor: Vendor,
    pub quote_date: NaiveDate,
    pub observed_at: i64,
    pub main_net_inflow: f64,
    evidence: FundFlowEvidence,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FundFlowEvidence {
    secid: String,
    received_at: i64,
    row: String,
}

/// 广度保留两市的覆盖情况及实际参与计算的观测时间。
#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Breadth {
    pub sh: Option<MarketBreadth>,
    pub sz: Option<MarketBreadth>,
    pub up_count: Option<u64>,
    pub down_count: Option<u64>,
    pub flat_count: Option<u64>,
}

/// 单市场实际采用的广度和上游证据，指数时间不代表广度版本。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketBreadth {
    pub price: f64,
    pub quote_date: NaiveDate,
    pub observed_at: i64,
    pub up_count: u64,
    pub down_count: u64,
    pub flat_count: u64,
    evidence: BreadthEvidence,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BreadthEvidence {
    provider: Vendor,
    received_at: i64,
    row: Value,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexObservation {
    pub quote: Quote,
    pub quote_status: QuoteStatus,
    pub aligned: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketOverview {
    pub captured_at: i64,
    pub indices: Vec<IndexObservation>,
    pub breadth: Breadth,
    pub total_amount: Option<f64>,
    pub benchmark_ready: bool,
    pub eastmoney_error: Option<SourceError>,
    pub top_sectors: Vec<SectorRank>,
    pub bottom_sectors: Vec<SectorRank>,
}

#[derive(Debug)]
struct IndexRow {
    quote: Quote,
    counts: Option<[u64; 3]>,
    evidence_row: Value,
}

impl Collector {
    /// 只有身份、盘口时间和交易时段都有效的资金流可参与决策。
    pub async fn fund_flow(&self, symbol: &Instrument) -> Result<Option<FundFlow>, SourceError> {
        let vendor = Vendor::Eastmoney;
        if symbol.kind() == Kind::Index {
            return Ok(None);
        }
        let request = self.sources.request(EASTMONEY_FLOW, REFERER).query(&[
            ("secid", symbol.secid()),
            ("lmt", "2".into()),
            ("klt", "1".into()),
            ("fields1", "f1,f2,f3".into()),
            ("fields2", "f51,f52,f53,f54,f55,f56".into()),
        ]);
        let body = self.sources.get(vendor, request).await?;
        parse_flow(
            &json_for(&body, vendor)?,
            symbol,
            system_millis(),
            &self.calendar,
        )
        .map_err(|kind| SourceError::new(vendor, kind))
    }

    /// 核对五个核心指数。上证必须与独立证明的日 K 对齐，广度和成交额分开核验。
    pub async fn market_overview(&self, shanghai: &Observation) -> MarketOverview {
        let vendor = Vendor::Eastmoney;
        let fields = "f2,f5,f6,f12,f13,f14,f15,f16,f17,f18,f104,f105,f106,f124";
        let request = self.sources.request(EASTMONEY_LIST, REFERER).query(&[
            ("fltt", "2".into()),
            ("invt", "2".into()),
            ("secids", core_index_secids().join(",")),
            ("fields", fields.into()),
        ]);
        let eastmoney = async {
            let bytes = self.sources.get(vendor, request).await?;
            let received_at = system_millis();
            overview_rows(&json_for(&bytes, vendor)?)
                .map(|rows| (rows, received_at))
                .map_err(|kind| SourceError::new(vendor, kind))
        };
        let mut symbols = core_index_secids()
            .iter()
            .map(|id| id.parse::<Instrument>().expect("configured core index"));
        let mut quotes = Vec::new();
        let index_quotes = async {
            for instrument in &mut symbols {
                if instrument.secid() == "1.000001" {
                    continue;
                }
                let quote = self.sources.quote(Vendor::Tencent, &instrument).await.ok();
                quotes.push((instrument, quote));
            }
        };
        let (eastmoney, (), top_sectors, bottom_sectors) = tokio::join!(
            eastmoney,
            index_quotes,
            self.sectors("down", 8),
            self.sectors("up", 8)
        );
        let (rows, received_at, eastmoney_error) = match eastmoney {
            Ok((rows, received_at)) => (rows, received_at, None),
            Err(error) => (Vec::new(), system_millis(), Some(error)),
        };
        for (symbol, quote) in &mut quotes {
            let now = system_millis();
            if current_index(quote.as_ref(), now, &self.calendar)
                || rows.iter().any(|row| {
                    &row.quote.instrument == symbol
                        && current_index(Some(&row.quote), now, &self.calendar)
                })
            {
                continue;
            }
            if let Ok(sina) = self.sources.quote(Vendor::Sina, symbol).await {
                *quote = Some(sina);
            }
        }
        let mut overview = build_overview(
            shanghai,
            &rows,
            quotes,
            system_millis(),
            &self.calendar,
            eastmoney_error,
            received_at,
        );
        overview.top_sectors = top_sectors.unwrap_or_default();
        overview.bottom_sectors = bottom_sectors.unwrap_or_default();
        overview
    }
}

fn current_index(quote: Option<&Quote>, now: i64, calendar: &TradingCalendar) -> bool {
    quote.is_some_and(|quote| quote.status(now, calendar) == QuoteStatus::Current)
}

fn build_overview(
    shanghai: &Observation,
    rows: &[IndexRow],
    quotes: Vec<(Instrument, Option<Quote>)>,
    now: i64,
    calendar: &TradingCalendar,
    error: Option<SourceError>,
    received_at: i64,
) -> MarketOverview {
    let benchmark = shanghai.quote.as_ref().filter(|quote| {
        quote.instrument.secid() == "1.000001"
            && current_index(Some(quote), now, calendar)
            && shanghai.pause.is_none()
            && shanghai.history.as_ref().is_some_and(|history| {
                calendar.latest_completed_date(now) == history.raw.last().map(|bar| bar.date)
                    && align(history, quote, calendar).is_some()
            })
    });
    let independent = |id: &str| {
        rows.iter()
            .filter(|row| {
                row.quote.instrument.secid() == id && current_index(Some(&row.quote), now, calendar)
            })
            .max_by_key(|row| row.quote.observed_at)
    };
    let breadth_sh = independent("1.000001").filter(|row| {
        benchmark.is_some()
            && row.counts.is_some()
            && shanghai
                .history
                .as_ref()
                .is_some_and(|history| align(history, &row.quote, calendar).is_some())
    });
    let breadth_sz = independent("0.399001").filter(|row| row.counts.is_some());
    let mut breadth = Breadth {
        sh: breadth_sh.and_then(|row| market_breadth(row, received_at)),
        sz: breadth_sz.and_then(|row| market_breadth(row, received_at)),
        ..Breadth::default()
    };
    if let Some((sh, sz)) = breadth_sh
        .and_then(|row| row.counts)
        .zip(breadth_sz.and_then(|row| row.counts))
    {
        breadth.up_count = sh[0].checked_add(sz[0]);
        breadth.down_count = sh[1].checked_add(sz[1]);
        breadth.flat_count = sh[2].checked_add(sz[2]);
    }
    let mut indices = Vec::new();
    if let Some(quote) = benchmark {
        indices.push(IndexObservation {
            quote: quote.clone(),
            quote_status: QuoteStatus::Current,
            aligned: true,
        });
    }
    for (symbol, tencent) in quotes {
        let candidate = independent(&symbol.secid()).map(|row| row.quote.clone());
        let quote = [candidate, tencent]
            .into_iter()
            .flatten()
            .filter(|quote| current_index(Some(quote), now, calendar))
            .max_by_key(|quote| quote.observed_at);
        if let Some(quote) = quote {
            indices.push(IndexObservation {
                quote,
                quote_status: QuoteStatus::Current,
                aligned: true,
            });
        }
    }
    let amount = |id: &str| {
        indices
            .iter()
            .find(|index| index.quote.instrument.secid() == id)
            .and_then(|index| index.quote.amount)
            .filter(|&amount| amount > 0.0)
    };
    let total_amount = amount("1.000001")
        .zip(amount("0.399001"))
        .map(|(sh, sz)| sh + sz)
        .filter(|value| value.is_finite());
    MarketOverview {
        captured_at: now,
        indices,
        breadth,
        total_amount,
        benchmark_ready: benchmark.is_some(),
        eastmoney_error: error,
        top_sectors: Vec::new(),
        bottom_sectors: Vec::new(),
    }
}

fn overview_rows(payload: &Value) -> Result<Vec<IndexRow>, Failure> {
    let diff = payload["data"]["diff"]
        .as_array()
        .ok_or(Failure::InvalidData)?;
    let rows: Vec<_> = diff
        .iter()
        .filter_map(|row| {
            let secid = format!("{}.{}", row["f13"].as_u64()?, row["f12"].as_str()?);
            if !core_index_secids().contains(&secid) {
                return None;
            }
            index_row(row, secid.parse().ok()?).ok()
        })
        .collect();
    if rows.is_empty() {
        Err(Failure::Missing)
    } else {
        Ok(rows)
    }
}

fn index_row(row: &Value, symbol: Instrument) -> Result<IndexRow, Failure> {
    let opt = |key: &str| positive(number(&row[key])?);
    let stamp = opt("f124")?
        .map(|value| (value * 1000.0) as i64)
        .and_then(|value| shanghai_time(value).map(|time| (value, time.date_naive())));
    let counts = ["f104", "f105", "f106"].map(|key| {
        number(&row[key])
            .ok()
            .flatten()
            .filter(|v| *v >= 0.0 && *v < (1_u64 << 53) as f64 && v.fract() == 0.0)
            .map(|v| v as u64)
    });
    let counts = match counts {
        [Some(up), Some(down), Some(flat)] if up + down + flat > 0 => Some([up, down, flat]),
        _ => None,
    };
    let label = row["f14"].as_str().and_then(|text| name(text, &symbol));
    let quote = Quote {
        instrument: symbol,
        vendor: Vendor::Eastmoney,
        name: label,
        observed_at: stamp.map(|(value, _)| value),
        quote_date: stamp.map(|(_, date)| date),
        price: opt("f2")?.ok_or(Failure::InvalidData)?,
        prev_close: opt("f18")?.ok_or(Failure::InvalidData)?,
        open: opt("f17")?,
        high: opt("f15")?,
        low: opt("f16")?,
        limit_up: None,
        limit_down: None,
        volume: nonnegative(number(&row["f5"])?)?,
        amount: nonnegative(number(&row["f6"])?)?,
        volume_ratio: None,
    }
    .checked()?;
    Ok(IndexRow {
        quote,
        counts,
        evidence_row: row.clone(),
    })
}

fn market_breadth(row: &IndexRow, received_at: i64) -> Option<MarketBreadth> {
    let [up_count, down_count, flat_count] = row.counts?;
    Some(MarketBreadth {
        price: row.quote.price,
        quote_date: row.quote.quote_date?,
        observed_at: row.quote.observed_at?,
        up_count,
        down_count,
        flat_count,
        evidence: BreadthEvidence {
            provider: Vendor::Eastmoney,
            received_at,
            row: row.evidence_row.clone(),
        },
    })
}

/// 离线重放一份已录制的东财行，沿用实时解析和时效校验。
pub fn replay_market_breadth(
    row: &Value,
    received_at: i64,
    calendar: &TradingCalendar,
) -> Option<MarketBreadth> {
    let rows = overview_rows(&serde_json::json!({"data": {"diff": [row]}})).ok()?;
    let row = rows.first()?;
    current_index(Some(&row.quote), received_at, calendar)
        .then(|| market_breadth(row, received_at))
        .flatten()
}

fn parse_flow(
    payload: &Value,
    symbol: &Instrument,
    now: i64,
    calendar: &TradingCalendar,
) -> Result<Option<FundFlow>, Failure> {
    let data = payload.get("data").ok_or(Failure::InvalidData)?;
    if data.is_null() {
        return Ok(None);
    }
    if data["code"].as_str() != Some(symbol.code())
        || data["market"].as_u64() != Some(u64::from(symbol.market().eastmoney_id()))
    {
        return Err(Failure::IdentityMismatch);
    }
    let lines = data.get("klines").ok_or(Failure::InvalidData)?;
    if lines.is_null() {
        return Ok(None);
    }
    let Some(line) = lines.as_array().ok_or(Failure::InvalidData)?.last() else {
        return Ok(None);
    };
    let line = line.as_str().ok_or(Failure::InvalidData)?;
    let mut cols = line.split(',');
    let stamp = cols.next().ok_or(Failure::InvalidData)?;
    let stamp = stamp.replace('T', " ");
    let stamp = stamp
        .strip_suffix(":00")
        .filter(|_| stamp.len() == 19)
        .unwrap_or(&stamp);
    let observed_at = (stamp.len() == 16)
        .then(|| local_time(stamp, "%Y-%m-%d %H:%M"))
        .flatten()
        .ok_or(Failure::InvalidData)?;
    let observed = shanghai_time(observed_at).ok_or(Failure::InvalidData)?;
    let inflow = crate::quote::numeric(cols.next().ok_or(Failure::InvalidData)?)?
        .ok_or(Failure::InvalidData)?;
    if observed_at > now.saturating_add(60_000) {
        return Err(Failure::InvalidData);
    }
    if !((570..=690).contains(&minute(observed)) || (780..=900).contains(&minute(observed)))
        || !current_time(observed_at, now, calendar)
    {
        return Ok(None);
    }
    Ok(Some(FundFlow {
        instrument: symbol.clone(),
        vendor: Vendor::Eastmoney,
        quote_date: observed.date_naive(),
        observed_at,
        main_net_inflow: inflow,
        evidence: FundFlowEvidence {
            secid: symbol.secid(),
            received_at: now,
            row: line.to_owned(),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{History, Phase};
    use finsoft_core::exchange::DailyBar;
    use serde_json::json;

    fn at(value: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(value)
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn fund_flow_checks_market_and_uses_its_own_observation_time() {
        let symbol: Instrument = "SZ000001".parse().unwrap();
        let now = at("2026-12-15T13:10:00+08:00");
        let calendar = TradingCalendar::default();
        let data =
            |market, line| json!({"data": {"market": market, "code":"000001", "klines":[line]}});
        let fresh = parse_flow(&data(0, "2026-12-15 13:08,-120"), &symbol, now, &calendar)
            .unwrap()
            .unwrap();
        assert_eq!(fresh.main_net_inflow, -120.0);
        assert_eq!(fresh.observed_at, at("2026-12-15T13:08:00+08:00"));
        assert_eq!(fresh.evidence.row, "2026-12-15 13:08,-120");
        assert_eq!(fresh.evidence.secid, "0.000001");
        assert_eq!(fresh.evidence.received_at, now);
        let stale = parse_flow(&data(0, "2026-12-15 10:47,120"), &symbol, now, &calendar).unwrap();
        assert!(stale.is_none());
        assert!(
            parse_flow(
                &data(0, "2026-12-15 12:59,120"),
                &symbol,
                at("2026-12-15T13:01:00+08:00"),
                &calendar
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(
            parse_flow(&data(0, "2026-12-15 13:12,120"), &symbol, now, &calendar).unwrap_err(),
            Failure::InvalidData
        );
        assert_eq!(
            parse_flow(&data(1, "2026-12-15 13:08,120"), &symbol, now, &calendar).unwrap_err(),
            Failure::IdentityMismatch
        );
    }

    #[test]
    fn independent_breadth_expiry_does_not_hide_a_fresh_index() {
        let sh: Instrument = "SH000001".parse().unwrap();
        let sz: Instrument = "SZ399001".parse().unwrap();
        let tick = |time: &str| at(&format!("2026-12-15T{time}+08:00"));
        let day = "2026-12-15".parse().unwrap();
        let row =
            |symbol: &Instrument, time, quantity| {
                index_row(&json!({
            "f2":3200,"f5":5000,"f6":1e9,"f14":"指数","f15":3202,"f16":3198,
            "f17":3200,"f18":3200,"f104":quantity,"f105":5,"f106":1,"f124":tick(time)/1000
        }),symbol.clone()).unwrap()
            };
        let live_sh = row(&sh, "10:10:00", 11);
        let em_sz = row(&sz, "10:01:00", 9);
        let live_sz = row(&sz, "10:10:00", 9);
        let prior:DailyBar=serde_json::from_value(json!({"date":"2026-12-14","open":3200,"high":3200,"low":3200,"close":3200,"volume":5000})).unwrap();
        let observation = Observation {
            verified_disputes: Default::default(),
            history_base: None,
            instrument: sh,
            started_at: tick("10:10:00"),
            captured_at: tick("10:10:00"),
            market_date: day,
            phase: Phase::Intraday,
            required_through: prior.date,
            quote: Some(live_sh.quote.clone()),
            quote_status: Some(QuoteStatus::Current),
            history: Some(History {
                raw: vec![prior.clone()],
                adjusted: vec![prior],
                raw_vendor: Vendor::Tencent,
                adjusted_vendor: Vendor::Tencent,
                final_proof: vec![Vendor::Sina, Vendor::Tencent],
                adjusted_from_raw: false,
                price_revision: 0,
                revision: crate::HistoryRevision::default(),
            }),
            aligned_prices: None,
            pause: None,
            verification_url: None,
            source_issues: Vec::new(),
            history_version: None,
            history_disputes: crate::HistoryDisputes::default(),
        };
        let calendar = TradingCalendar::default();
        let report = build_overview(
            &observation,
            &[live_sh, em_sz],
            vec![(sz.clone(), Some(live_sz.quote.clone()))],
            tick("10:11:00"),
            &calendar,
            None,
            tick("10:11:00"),
        );
        assert!(report.benchmark_ready);
        assert_eq!(report.indices.len(), 2);
        assert_eq!(report.total_amount, Some(2e9));
        assert_eq!(report.breadth.sh.unwrap().observed_at, tick("10:10:00"));
        assert!(report.breadth.sz.is_none());
        assert_eq!(report.breadth.up_count, None);
        assert!(
            build_overview(
                &observation,
                &[live_sz],
                vec![(sz, None)],
                tick("10:16:00"),
                &calendar,
                None,
                tick("10:16:00"),
            )
            .indices
            .is_empty()
        );
    }
}
