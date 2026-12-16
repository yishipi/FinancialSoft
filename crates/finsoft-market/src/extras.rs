//! 辅助行情采集：腾讯行业板块榜、东方财富与巨潮上市公司公告。

use crate::collector::Collector;
use crate::quote::number;
use crate::sources::{Failure, SourceError, Vendor, json_for};
use crate::symbol::{Instrument, Market};
use chrono::NaiveDate;
use finsoft_core::{calendar::shanghai_time, exchange::Kind};
use serde::Serialize;
use serde_json::Value;
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

const TENCENT_SECTORS: &str = "https://proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank";
const TENCENT_REFERER: &str = "https://gu.qq.com/";
const EM_NOTICES: &str = "https://np-anotice-stock.eastmoney.com/api/security/ann";
const EM_REFERER: &str = "https://quote.eastmoney.com/";
const CNINFO_ANN: &str = "https://www.cninfo.com.cn/new/hisAnnouncement/query";
const CNINFO_COMPANIES: &str = "https://www.cninfo.com.cn/new/data/szse_stock.json";
const CNINFO_REFERER: &str = "https://www.cninfo.com.cn/";
const CNINFO_CATALOG_TTL: Duration = Duration::from_secs(3600);

/// 实时行业板块榜条目（无上游采样时间戳，仅按 Node 口径展示与辅助评分）。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SectorRank {
    pub code: String,
    pub name: String,
    pub pct_change: Option<f64>,
    pub main_net_inflow: f64,
    pub up_count: u64,
    pub down_count: u64,
    pub leader_name: String,
}

/// 核验过证券身份和公告日期的上市公司公告。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Announcement {
    pub date: NaiveDate,
    pub title: String,
    pub url: String,
}

impl Collector {
    /// 读取腾讯行业板块强弱榜（direct = "down" 为领涨，"up" 为领跌）。
    pub async fn sectors(&self, direct: &str, count: usize) -> Result<Vec<SectorRank>, SourceError> {
        let vendor = Vendor::Tencent;
        if !matches!(direct, "down" | "up") {
            return Err(SourceError::new(vendor, Failure::InvalidData));
        }
        let limit = count.clamp(1, 30).to_string();
        let request = self.sources.request(TENCENT_SECTORS, TENCENT_REFERER).query(&[
            ("board_type", "hy"),
            ("sort_type", "priceRatio"),
            ("direct", direct),
            ("offset", "0"),
            ("count", limit.as_str()),
        ]);
        let body = self.sources.get(vendor, request).await?;
        parse_tencent_sectors(&json_for(&body, vendor)?).map_err(|kind| SourceError::new(vendor, kind))
    }

    /// 采集个股近期公告：启用同花顺时优先官方公告接口，失败回退东方财富与巨潮官方公告。
    pub async fn announcements(
        &self,
        symbol: &Instrument,
        limit: usize,
    ) -> Result<Vec<Announcement>, SourceError> {
        if symbol.kind() != Kind::Stock {
            return Ok(Vec::new());
        }
        let limit = limit.clamp(1, 20);
        if self.sources.is_hithink_enabled()
            && let Ok(items) = self.hithink_announcements(symbol, limit).await
        {
            return Ok(items);
        }
        match self.eastmoney_announcements(symbol, limit).await {
            Ok(items) => Ok(items),
            Err(primary_err) if matches!(symbol.market(), Market::SH | Market::SZ) => {
                self.cninfo_announcements(symbol, limit)
                    .await
                    .or(Err(primary_err))
            }
            Err(primary_err) => Err(primary_err),
        }
    }

    async fn hithink_announcements(
        &self,
        symbol: &Instrument,
        limit: usize,
    ) -> Result<Vec<Announcement>, SourceError> {
        let data = self
            .sources
            .hithink_get(
                "/api/news/notice/list",
                &[
                    ("thscode", symbol.thscode()),
                    ("ctime", "0".into()),
                    ("limit", limit.to_string()),
                    ("classify", "all".into()),
                ],
            )
            .await?;
        parse_hithink_announcements(&data, limit)
            .map_err(|kind| SourceError::new(Vendor::Hithink, kind))
    }

    async fn eastmoney_announcements(
        &self,
        symbol: &Instrument,
        limit: usize,
    ) -> Result<Vec<Announcement>, SourceError> {
        let vendor = Vendor::Eastmoney;
        let page_size = limit.to_string();
        let request = self.sources.request(EM_NOTICES, EM_REFERER).query(&[
            ("sr", "-1"),
            ("page_size", page_size.as_str()),
            ("page_index", "1"),
            ("ann_type", "A"),
            ("client_source", "web"),
            ("stock_list", symbol.code()),
        ]);
        let body = self.sources.get(vendor, request).await?;
        parse_eastmoney_announcements(&json_for(&body, vendor)?, symbol, limit)
            .map_err(|kind| SourceError::new(vendor, kind))
    }

    async fn cninfo_announcements(
        &self,
        symbol: &Instrument,
        limit: usize,
    ) -> Result<Vec<Announcement>, SourceError> {
        let vendor = Vendor::Cninfo;
        if symbol.kind() != Kind::Stock || !matches!(symbol.market(), Market::SH | Market::SZ) {
            return Err(SourceError::new(vendor, Failure::Missing));
        }
        let org_id = self.cninfo_org_id(symbol.code()).await?;
        let Some(org_id) = org_id else {
            return Ok(Vec::new());
        };
        let (column, plate) = match symbol.market() {
            Market::SH => ("sse", "sh"),
            Market::SZ => ("szse", "sz"),
            Market::BJ => return Err(SourceError::new(vendor, Failure::Missing)),
        };
        let fields = [
            ("stock", format!("{},{org_id}", symbol.code())),
            ("tabName", "fulltext".into()),
            ("pageSize", limit.to_string()),
            ("pageNum", "1".into()),
            ("column", column.into()),
            ("plate", plate.into()),
            ("isHLtitle", "false".into()),
        ];
        let request = self.sources.post_form(CNINFO_ANN, CNINFO_REFERER, &fields);
        let body = self.sources.get(vendor, request).await?;
        parse_cninfo_announcements(&json_for(&body, vendor)?, symbol, limit)
            .map_err(|kind| SourceError::new(vendor, kind))
    }

    async fn cninfo_org_id(&self, code: &str) -> Result<Option<String>, SourceError> {
        let now = Instant::now();
        {
            let guard = self.sources.cninfo_catalog.lock().await;
            if let Some((expires, catalog)) = guard.as_ref()
                && *expires > now
            {
                return Ok(catalog.get(code).cloned());
            }
        }
        let vendor = Vendor::Cninfo;
        let request = self.sources.request(CNINFO_COMPANIES, CNINFO_REFERER);
        let body = self.sources.get(vendor, request).await?;
        let catalog = parse_cninfo_catalog(&json_for(&body, vendor)?)
            .map_err(|kind| SourceError::new(vendor, kind))?;
        let found = catalog.get(code).cloned();
        let mut guard = self.sources.cninfo_catalog.lock().await;
        *guard = Some((Instant::now() + CNINFO_CATALOG_TTL, catalog));
        Ok(found)
    }
}

/// 解析腾讯行业板块强弱榜，口径与 Node `fetchSectors` 一致。
pub fn parse_tencent_sectors(payload: &Value) -> Result<Vec<SectorRank>, Failure> {
    let list = payload
        .get("data")
        .and_then(|d| d.get("rank_list"))
        .and_then(Value::as_array)
        .ok_or(Failure::InvalidData)?;
    let mut items = Vec::with_capacity(list.len());
    for entry in list {
        let Some(obj) = entry.as_object() else {
            return Err(Failure::InvalidData);
        };
        let zgb = obj.get("zgb").and_then(Value::as_str).unwrap_or("0/0");
        let mut parts = zgb.split('/');
        let up_count = parts
            .next()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let total = parts
            .next()
            .and_then(|s| s.trim().parse::<u64>().ok())
            .unwrap_or(0);
        let code = value_to_string(obj.get("code"));
        let name = value_to_string(obj.get("name"));
        let pct_change = obj
            .get("zdf")
            .and_then(|v| number(v).ok().flatten());
        let main_net_inflow = obj
            .get("zljlr")
            .and_then(|v| number(v).ok().flatten())
            .unwrap_or(0.0)
            * 10_000.0;
        let leader_name = obj
            .get("lzg")
            .and_then(|l| l.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();
        items.push(SectorRank {
            code,
            name,
            pct_change,
            main_net_inflow,
            up_count,
            down_count: total.saturating_sub(up_count),
            leader_name,
        });
    }
    Ok(items)
}

/// 解析并核验东方财富个股公告：必须匹配证券代码与市场 ID，有效日期才放行。
pub fn parse_eastmoney_announcements(
    payload: &Value,
    symbol: &Instrument,
    limit: usize,
) -> Result<Vec<Announcement>, Failure> {
    let list = payload
        .get("data")
        .and_then(|d| d.get("list"))
        .and_then(Value::as_array)
        .ok_or(Failure::InvalidData)?;
    let market_id = if symbol.market() == Market::SH { "1" } else { "0" };
    let mut items = Vec::new();
    for entry in list.iter().take(limit) {
        let codes = entry
            .get("codes")
            .and_then(Value::as_array)
            .ok_or(Failure::IdentityMismatch)?;
        let matched = codes.iter().any(|member| {
            member.get("stock_code").and_then(Value::as_str) == Some(symbol.code())
                && value_to_string(member.get("market_code")) == market_id
        });
        if !matched {
            return Err(Failure::IdentityMismatch);
        }
        let title = entry
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let raw_date = entry
            .get("notice_date")
            .and_then(Value::as_str)
            .and_then(|s| s.get(..10))
            .ok_or(Failure::InvalidData)?;
        let date = raw_date
            .parse::<NaiveDate>()
            .map_err(|_| Failure::InvalidData)?;
        let art_code = entry
            .get("art_code")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        let url = if art_code.is_empty() {
            String::new()
        } else {
            format!(
                "https://data.eastmoney.com/notices/detail/{}/{art_code}.html",
                symbol.code()
            )
        };
        items.push(Announcement {
            date,
            title: title.to_owned(),
            url,
        });
    }
    Ok(items)
}

/// 解析同花顺个股公告列表响应（已解包的 `data` 对象）。
pub fn parse_hithink_announcements(
    data: &Value,
    limit: usize,
) -> Result<Vec<Announcement>, Failure> {
    let list = data
        .get("items")
        .and_then(Value::as_array)
        .ok_or(Failure::InvalidData)?;
    let mut items = Vec::new();
    for entry in list.iter().take(limit) {
        let Some(obj) = entry.as_object() else {
            return Err(Failure::InvalidData);
        };
        let title = obj
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let Some(raw_date) = obj
            .get("date")
            .and_then(Value::as_str)
            .and_then(|s| s.get(..10))
        else {
            continue;
        };
        let date = raw_date
            .parse::<NaiveDate>()
            .map_err(|_| Failure::InvalidData)?;
        let url = obj
            .get("pc_url")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|u| u.starts_with("https://") || u.starts_with("http://"))
            .unwrap_or("")
            .to_owned();
        items.push(Announcement {
            date,
            title: title.to_owned(),
            url,
        });
    }
    Ok(items)
}

/// 解析巨潮证券名录（六位代码 -> orgId）。
pub fn parse_cninfo_catalog(payload: &Value) -> Result<BTreeMap<String, String>, Failure> {
    let rows = payload
        .get("stockList")
        .and_then(Value::as_array)
        .filter(|list| !list.is_empty())
        .ok_or(Failure::InvalidData)?;
    let mut catalog = BTreeMap::new();
    for row in rows {
        let Some(code) = row.get("code").and_then(Value::as_str) else {
            continue;
        };
        let Some(org_id) = row.get("orgId").and_then(Value::as_str) else {
            continue;
        };
        if code.len() == 6
            && code.bytes().all(|b| b.is_ascii_digit())
            && !org_id.is_empty()
            && org_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        {
            catalog.insert(code.to_owned(), org_id.to_owned());
        }
    }
    if catalog.is_empty() {
        return Err(Failure::InvalidData);
    }
    Ok(catalog)
}

/// 解析并核验巨潮个股公告（必须匹配 secCode 且具备有效毫秒时间戳）。
pub fn parse_cninfo_announcements(
    payload: &Value,
    symbol: &Instrument,
    limit: usize,
) -> Result<Vec<Announcement>, Failure> {
    let obj = payload.as_object().ok_or(Failure::InvalidData)?;
    let rows = match obj.get("announcements") {
        Some(Value::Array(list)) => list,
        None | Some(Value::Null) if obj.get("totalAnnouncement").and_then(Value::as_i64) == Some(0) => {
            return Ok(Vec::new());
        }
        _ => return Err(Failure::InvalidData),
    };
    for row in rows {
        let sec = row
            .get("secCode")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if sec != symbol.code() {
            return Err(Failure::IdentityMismatch);
        }
    }
    let mut items = Vec::new();
    for row in rows.iter().take(limit) {
        let title = row
            .get("announcementTitle")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if title.is_empty() {
            continue;
        }
        let stamp = row
            .get("announcementTime")
            .map(number)
            .transpose()?
            .flatten()
            .filter(|&v| v > 0.0)
            .ok_or(Failure::InvalidData)?;
        let date = shanghai_time(stamp as i64)
            .ok_or(Failure::InvalidData)?
            .date_naive();
        let adj = row
            .get("adjunctUrl")
            .and_then(Value::as_str)
            .map(|s| s.trim_start_matches('/'))
            .unwrap_or("");
        let url = if adj.is_empty() {
            String::new()
        } else {
            format!("https://static.cninfo.com.cn/{adj}")
        };
        items.push(Announcement {
            date,
            title: title.to_owned(),
            url,
        });
    }
    Ok(items)
}

fn value_to_string(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::is_tencent_verification_url;
    use serde_json::json;

    #[test]
    fn tencent_sectors_match_node_field_mapping() {
        let payload = json!({
            "data": {
                "rank_list": [
                    {
                        "code": "pt012035",
                        "name": "半导体",
                        "zdf": "3.42",
                        "zljlr": "18500",
                        "zgb": "42/55",
                        "lzg": { "name": "中芯国际" }
                    },
                    {
                        "code": "pt012040",
                        "name": "银行",
                        "zdf": -0.55,
                        "zljlr": -2300,
                        "zgb": "10/42"
                    }
                ]
            }
        });
        let sectors = parse_tencent_sectors(&payload).unwrap();
        assert_eq!(sectors.len(), 2);
        assert_eq!(sectors[0].name, "半导体");
        assert_eq!(sectors[0].pct_change, Some(3.42));
        assert_eq!(sectors[0].main_net_inflow, 185_000_000.0);
        assert_eq!(sectors[0].up_count, 42);
        assert_eq!(sectors[0].down_count, 13);
        assert_eq!(sectors[0].leader_name, "中芯国际");
        assert_eq!(sectors[1].pct_change, Some(-0.55));
        assert_eq!(sectors[1].main_net_inflow, -23_000_000.0);
        assert_eq!(sectors[1].down_count, 32);
        assert_eq!(sectors[1].leader_name, "");
        assert_eq!(
            parse_tencent_sectors(&json!({"data": {}})).unwrap_err(),
            Failure::InvalidData
        );
    }

    #[test]
    fn eastmoney_announcements_verify_identity_and_dates() {
        let stock: Instrument = "SH600519".parse().unwrap();
        let valid = json!({
            "data": {
                "list": [
                    {
                        "title": "关于回购股份进展公告",
                        "notice_date": "2026-12-10 00:00:00",
                        "art_code": "AN2026121001",
                        "codes": [{"stock_code": "600519", "market_code": "1"}]
                    }
                ]
            }
        });
        let items = parse_eastmoney_announcements(&valid, &stock, 6).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].date, "2026-12-10".parse::<NaiveDate>().unwrap());
        assert_eq!(
            items[0].url,
            "https://data.eastmoney.com/notices/detail/600519/AN2026121001.html"
        );
        // 市场不匹配直接拒收
        let wrong_market = json!({
            "data": {
                "list": [{
                    "title": "错标公告",
                    "notice_date": "2026-12-10",
                    "codes": [{"stock_code": "600519", "market_code": "0"}]
                }]
            }
        });
        assert_eq!(
            parse_eastmoney_announcements(&wrong_market, &stock, 6).unwrap_err(),
            Failure::IdentityMismatch
        );
        // 合法空列表
        assert!(parse_eastmoney_announcements(&json!({"data": {"list": []}}), &stock, 6)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn cninfo_catalog_and_announcements_enforce_identity() {
        let catalog = parse_cninfo_catalog(&json!({
            "stockList": [
                {"code": "600519", "orgId": "gssh0600519"},
                {"code": "bad", "orgId": "ignored"}
            ]
        }))
        .unwrap();
        assert_eq!(catalog.get("600519").map(String::as_str), Some("gssh0600519"));
        let stock: Instrument = "SH600519".parse().unwrap();
        let payload = json!({
            "announcements": [{
                "secCode": "600519",
                "announcementTitle": "2026年业绩预增公告",
                "announcementTime": 1_765_411_200_000_i64,
                "adjunctUrl": "finalpage/2025-12-11/123.PDF"
            }]
        });
        let items = parse_cninfo_announcements(&payload, &stock, 6).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].title, "2026年业绩预增公告");
        assert_eq!(items[0].url, "https://static.cninfo.com.cn/finalpage/2025-12-11/123.PDF");
        // secCode 不符拒绝
        let mismatched = json!({
            "announcements": [{
                "secCode": "000001",
                "announcementTitle": "错标",
                "announcementTime": 1_765_411_200_000_i64
            }]
        });
        assert_eq!(
            parse_cninfo_announcements(&mismatched, &stock, 6).unwrap_err(),
            Failure::IdentityMismatch
        );
    }

    #[test]
    fn tencent_verification_url_allowlist_blocks_unexpected_hosts() {
        assert!(is_tencent_verification_url("https://qt.gtimg.cn/q=sh000001"));
        assert!(is_tencent_verification_url(
            "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get"
        ));
        assert!(!is_tencent_verification_url("http://qt.gtimg.cn/q=sh000001"));
        assert!(!is_tencent_verification_url("https://user@qt.gtimg.cn/"));
        assert!(!is_tencent_verification_url("https://qt.gtimg.cn:8443/"));
        assert!(!is_tencent_verification_url("https://evil.example.com/"));
    }
}
