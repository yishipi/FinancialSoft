use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::future::Future;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NewsContextItem {
    pub date: String,
    pub source: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub symbols: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NewsContext {
    pub status: String,
    pub provider: String,
    pub items: Vec<NewsContextItem>,
}

/// 预留外部新闻上下文提供器扩展槽（默认禁用，绝不阻断盘后复盘）。
pub trait NewsContextProvider {
    fn id(&self) -> &str;
    fn fetch_news_context(
        &self,
        review_date: NaiveDate,
    ) -> impl Future<Output = Result<NewsContext, String>> + Send;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct DisabledNewsProvider;

impl NewsContextProvider for DisabledNewsProvider {
    fn id(&self) -> &str {
        "none"
    }

    async fn fetch_news_context(&self, _review_date: NaiveDate) -> Result<NewsContext, String> {
        Ok(NewsContext {
            status: "disabled".into(),
            provider: "none".into(),
            items: Vec::new(),
        })
    }
}

const MARKET_FIELDS: &[&str] = &[
    "finalized",
    "score",
    "actionLabel",
    "hmmState",
    "totalAmountYi",
    "support",
    "resistance",
    "ma20",
];
const INDEX_FIELDS: &[&str] = &[
    "code",
    "name",
    "close",
    "prevClose",
    "open",
    "high",
    "low",
    "pctChange",
    "amountYi",
    "volumeRatio",
    "amplitude",
    "quoteDate",
];
const BREADTH_FIELDS: &[&str] = &["upCount", "downCount", "flatCount", "totalCount", "upRatio"];
const SECTOR_FIELDS: &[&str] = &[
    "code",
    "name",
    "pctChange",
    "mainNetInflow",
    "upCount",
    "downCount",
    "leaderName",
];
const ETF_FIELDS: &[&str] = &[
    "code",
    "name",
    "sector",
    "close",
    "pctChange",
    "ret5d",
    "ret20d",
    "vsMa20Pct",
    "rsrs",
    "radarScore",
    "regimeLabel",
];
const RADAR_COVERAGE_FIELDS: &[&str] = &["poolSize", "valuedCount", "rankedCount"];
const PORTFOLIO_FIELDS: &[&str] = &[
    "holdingCount",
    "valuedCount",
    "totalPnlPct",
    "hasMissingCost",
];
const PORTFOLIO_AMOUNT_FIELDS: &[&str] = &[
    "valuedMarketValue",
    "totalMarketValue",
    "totalCost",
    "totalPnlYuan",
    "todayPnlYuan",
];
const HOLDING_FIELDS: &[&str] = &[
    "code",
    "name",
    "kind",
    "strategy",
    "weightPct",
    "costPrice",
    "close",
    "pctChange",
    "pnlPct",
    "chandelierProtectionStatus",
    "valuationBasisPending",
];
const HOLDING_AMOUNT_FIELDS: &[&str] = &["shares", "marketValue", "pnlYuan", "todayPnlYuan"];
const WATCH_FIELDS: &[&str] = &[
    "code",
    "name",
    "kind",
    "enabled",
    "strategy",
    "positionStatus",
    "close",
    "pctChange",
    "quoteDate",
    "unverifiedClose",
    "signalAction",
];
const TECHNICAL_FIELDS: &[&str] = &[
    "lastBarDate",
    "ma5",
    "ma10",
    "ma20",
    "ma60",
    "low20",
    "high20",
    "low60",
    "high60",
    "atr14",
];
const SIGNAL_FIELDS: &[&str] = &[
    "capturedAt",
    "targetName",
    "price",
    "pctChange",
    "score",
    "actionLabel",
];

fn is_text_field(field: &str) -> bool {
    matches!(
        field,
        "code"
            | "name"
            | "quoteDate"
            | "hmmState"
            | "actionLabel"
            | "leaderName"
            | "sector"
            | "regimeLabel"
            | "kind"
            | "strategy"
            | "stopStage"
            | "chandelierProtectionStatus"
            | "positionStatus"
            | "signalAction"
            | "lastBarDate"
            | "capturedAt"
            | "targetName"
            | "reviewDate"
    )
}

fn is_bool_field(field: &str) -> bool {
    matches!(
        field,
        "sh" | "sz"
            | "finalized"
            | "hasMissingCost"
            | "valuationBasisPending"
            | "enabled"
            | "unverifiedClose"
            | "hasUnverifiedClose"
    )
}

fn pick_into(source: Option<&Value>, fields: &[&str], out: &mut Map<String, Value>) {
    let Some(obj) = source.and_then(Value::as_object) else {
        return;
    };
    for &field in fields {
        let Some(value) = obj.get(field) else {
            continue;
        };
        let valid = if value.is_null() {
            true
        } else if is_text_field(field) {
            value.is_string()
        } else if is_bool_field(field) {
            value.is_boolean()
        } else {
            value.as_f64().is_some_and(f64::is_finite)
        };
        if valid {
            out.insert(field.into(), value.clone());
        }
    }
}

fn pick(source: Option<&Value>, fields: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    pick_into(source, fields, &mut out);
    out
}

fn map_rows(source: Option<&Value>, project: impl Fn(&Value) -> Value) -> Vec<Value> {
    source
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|row| row.is_object())
                .map(project)
                .collect()
        })
        .unwrap_or_default()
}

/// 剥离 HTML 标签、Markdown 链接语法、URL 与不可见控制字符并截断长度。
fn clean_news_text(raw: Option<&Value>, limit: usize) -> String {
    let Some(s) = raw.and_then(Value::as_str) else {
        return String::new();
    };
    let no_html = strip_html_tags(s);
    let no_md = strip_markdown_links(&no_html);
    let no_urls = strip_urls(&no_md);
    let mut cleaned = String::with_capacity(no_urls.len());
    let mut prev_space = true;
    for ch in no_urls.chars() {
        let invisible = matches!(
            ch,
            '\u{0000}'..='\u{001f}'
                | '\u{007f}'..='\u{009f}'
                | '\u{200b}'..='\u{200f}'
                | '\u{202a}'..='\u{202e}'
                | '\u{2066}'..='\u{2069}'
        );
        if invisible || ch.is_whitespace() {
            if !prev_space {
                cleaned.push(' ');
                prev_space = true;
            }
        } else {
            cleaned.push(ch);
            prev_space = false;
        }
    }
    cleaned.trim().chars().take(limit).collect()
}

fn strip_html_tags(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '<' {
            let mut found_close = false;
            let mut buf = String::new();
            for next in chars.by_ref() {
                if next == '>' {
                    found_close = true;
                    break;
                }
                buf.push(next);
            }
            if !found_close {
                out.push('<');
                out.push_str(&buf);
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn strip_markdown_links(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let start = if bytes[i] == b'!' && i + 1 < bytes.len() && bytes[i + 1] == b'[' {
            Some(i + 1)
        } else if bytes[i] == b'[' {
            Some(i)
        } else {
            None
        };
        if let Some(lb) = start
            && let Some(rb_rel) = input[lb + 1..].find(']')
        {
            let rb = lb + 1 + rb_rel;
            if rb + 1 < bytes.len()
                && bytes[rb + 1] == b'('
                && let Some(rp_rel) = input[rb + 2..].find(')')
            {
                out.push_str(&input[lb + 1..rb]);
                i = rb + 2 + rp_rel + 1;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

fn strip_urls(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let is_url = (i + 7 <= bytes.len() && bytes[i..i + 7].eq_ignore_ascii_case(b"http://"))
            || (i + 8 <= bytes.len() && bytes[i..i + 8].eq_ignore_ascii_case(b"https://"))
            || (i + 4 <= bytes.len() && bytes[i..i + 4].eq_ignore_ascii_case(b"www."));
        if is_url {
            while i < bytes.len()
                && !bytes[i].is_ascii_whitespace()
                && !matches!(bytes[i], b'<' | b'>' | b'"' | b'\'')
            {
                i += 1;
            }
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn valid_symbol_tag(value: &str) -> bool {
    let rest = if let Some(s) = value
        .strip_prefix("CN.SH.")
        .or_else(|| value.strip_prefix("CN.SZ."))
        .or_else(|| value.strip_prefix("CN.BJ."))
    {
        s
    } else if value.len() == 8
        && matches!(
            &value[..2].to_ascii_lowercase()[..],
            "sh" | "sz" | "bj"
        )
    {
        &value[2..]
    } else {
        value
    };
    rest.len() == 6 && rest.bytes().all(|b| b.is_ascii_digit())
}

/// 严格清洗外部新闻上下文并控制在 20 条、总预算 ≤ 2998 字符内（与 Node `sanitizeNewsContext` 一致）。
pub fn sanitize_news_context(raw: Option<&Value>) -> Value {
    let status = match raw.and_then(|v| v.get("status")).and_then(Value::as_str) {
        Some(s @ ("disabled" | "ok" | "unavailable")) => s,
        _ => "unavailable",
    };
    let provider_clean = clean_news_text(raw.and_then(|v| v.get("provider")), 48);
    let provider = if provider_clean.is_empty() {
        "none".to_owned()
    } else {
        provider_clean
    };
    let mut items = Vec::new();
    let mut budget: usize = 2998;
    if status == "ok"
        && let Some(rows) = raw.and_then(|v| v.get("items")).and_then(Value::as_array)
    {
        for row in rows {
            if items.len() >= 20 {
                break;
            }
            let Some(date) = row.get("date").and_then(Value::as_str) else {
                continue;
            };
            if date.len() != 10 || date.parse::<NaiveDate>().is_err() {
                continue;
            }
            let source = clean_news_text(row.get("source"), 50);
            let title = clean_news_text(row.get("title"), 80);
            if source.is_empty() || title.is_empty() {
                continue;
            }
            let summary = clean_news_text(row.get("summary"), 100);
            let symbols: Vec<String> = row
                .get("symbols")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(Value::as_str)
                        .filter(|s| valid_symbol_tag(s))
                        .take(10)
                        .map(str::to_owned)
                        .collect()
                })
                .unwrap_or_default();
            let mut item = Map::new();
            item.insert("date".into(), Value::String(date.into()));
            item.insert("source".into(), Value::String(source));
            item.insert("title".into(), Value::String(title));
            if !summary.is_empty() {
                item.insert("summary".into(), Value::String(summary));
            }
            if !symbols.is_empty() {
                item.insert("symbols".into(), json!(symbols));
            }
            let item_val = Value::Object(item);
            let length = item_val.to_string().encode_utf16().count() + usize::from(!items.is_empty());
            if length > budget {
                break;
            }
            items.push(item_val);
            budget -= length;
        }
    }
    json!({
        "status": status,
        "provider": provider,
        "items": items
    })
}

/// 整包正向白名单出站脱敏投影（与 Node `buildOutboundReviewPayload` 字段完全一致）。
pub fn build_outbound_review_payload(snapshot: &Value, include_exact_amounts: bool) -> Value {
    let mut root = pick(Some(snapshot), &["reviewDate", "hasUnverifiedClose"]);

    let market_in = snapshot.get("market");
    let mut market = pick(market_in, MARKET_FIELDS);
    let finalized = market_in
        .and_then(|m| m.get("finalized"))
        .and_then(Value::as_bool)
        == Some(true);
    let summary = if finalized {
        match market_in
            .and_then(|m| m.get("score"))
            .and_then(Value::as_f64)
            .filter(|v| v.is_finite())
        {
            Some(score) => format!("大盘已定稿，量化评分 {}", format_js_num(score)),
            None => "大盘已定稿".into(),
        }
    } else {
        "缺少已核验的收盘行情".into()
    };
    market.insert("summary".into(), Value::String(summary));
    let breadth = market_in
        .and_then(|m| m.get("breadth"))
        .filter(|b| b.is_object())
        .map(|b| {
            let mut bm = pick(Some(b), BREADTH_FIELDS);
            bm.insert(
                "coverage".into(),
                Value::Object(pick(b.get("coverage"), &["sh", "sz"])),
            );
            Value::Object(bm)
        })
        .unwrap_or(Value::Null);
    market.insert("breadth".into(), breadth);
    market.insert(
        "indices".into(),
        Value::Array(map_rows(market_in.and_then(|m| m.get("indices")), |r| {
            Value::Object(pick(Some(r), INDEX_FIELDS))
        })),
    );
    market.insert(
        "topSectors".into(),
        Value::Array(map_rows(market_in.and_then(|m| m.get("topSectors")), |r| {
            Value::Object(pick(Some(r), SECTOR_FIELDS))
        })),
    );
    market.insert(
        "bottomSectors".into(),
        Value::Array(map_rows(
            market_in.and_then(|m| m.get("bottomSectors")),
            |r| Value::Object(pick(Some(r), SECTOR_FIELDS)),
        )),
    );
    root.insert("market".into(), Value::Object(market));

    root.insert(
        "etfRadar".into(),
        Value::Array(map_rows(snapshot.get("etfRadar"), |r| {
            Value::Object(pick(Some(r), ETF_FIELDS))
        })),
    );
    root.insert(
        "radarCoverage".into(),
        Value::Object(pick(snapshot.get("radarCoverage"), RADAR_COVERAGE_FIELDS)),
    );

    let portfolio_in = snapshot.get("portfolio");
    let mut portfolio = pick(portfolio_in, PORTFOLIO_FIELDS);
    if include_exact_amounts {
        pick_into(portfolio_in, PORTFOLIO_AMOUNT_FIELDS, &mut portfolio);
    }
    portfolio.insert(
        "holdings".into(),
        Value::Array(map_rows(
            portfolio_in.and_then(|p| p.get("holdings")),
            |row| {
                let mut hm = pick(Some(row), HOLDING_FIELDS);
                if row
                    .get("chandelierProtectionStatus")
                    .and_then(Value::as_str)
                    == Some("active")
                {
                    pick_into(Some(row), &["stopStage", "stopEffectivePrice"], &mut hm);
                }
                if include_exact_amounts {
                    pick_into(Some(row), HOLDING_AMOUNT_FIELDS, &mut hm);
                }
                let technical = row
                    .get("technical")
                    .filter(|t| t.is_object())
                    .map(|t| Value::Object(pick(Some(t), TECHNICAL_FIELDS)))
                    .unwrap_or(Value::Null);
                hm.insert("technical".into(), technical);
                let paused_reason = if row
                    .get("valuationBasisPending")
                    .and_then(Value::as_bool)
                    == Some(true)
                {
                    "持仓估值口径待确认"
                } else if row.get("unverifiedClose").and_then(Value::as_bool) == Some(true) {
                    "缺少已核验定稿日 K"
                } else {
                    ""
                };
                hm.insert("pausedReason".into(), Value::String(paused_reason.into()));
                Value::Object(hm)
            },
        )),
    );
    portfolio.insert(
        "watchlistNonHolding".into(),
        Value::Array(map_rows(
            portfolio_in.and_then(|p| p.get("watchlistNonHolding")),
            |row| {
                let mut wm = pick(Some(row), WATCH_FIELDS);
                let technical = row
                    .get("technical")
                    .filter(|t| t.is_object())
                    .map(|t| Value::Object(pick(Some(t), TECHNICAL_FIELDS)))
                    .unwrap_or(Value::Null);
                wm.insert("technical".into(), technical);
                Value::Object(wm)
            },
        )),
    );
    root.insert("portfolio".into(), Value::Object(portfolio));

    let today_signals = if snapshot
        .get("todaySignalsVerified")
        .and_then(Value::as_bool)
        == Some(true)
    {
        map_rows(snapshot.get("todaySignals"), |r| {
            Value::Object(pick(Some(r), SIGNAL_FIELDS))
        })
    } else {
        Vec::new()
    };
    root.insert("todaySignals".into(), Value::Array(today_signals));

    let news_default = json!({"status": "disabled", "provider": "none"});
    root.insert(
        "newsContext".into(),
        sanitize_news_context(Some(snapshot.get("newsContext").unwrap_or(&news_default))),
    );
    Value::Object(root)
}

fn format_js_num(v: f64) -> String {
    if v.fract() == 0.0 {
        format!("{}", v as i64)
    } else {
        format!("{v}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outbound_whitelist_redacts_exact_amounts_and_free_text_by_default() {
        let snapshot = json!({
            "reviewDate": "2026-12-15",
            "hasUnverifiedClose": false,
            "secretArchivePath": "C:/secret/path",
            "market": {
                "finalized": true,
                "score": 68,
                "actionLabel": "偏强观察",
                "hmmState": "trend_up",
                "totalAmountYi": 15200,
                "extraLeak": "SHOULD_NOT_ESCAPE"
            },
            "portfolio": {
                "holdingCount": 1,
                "valuedCount": 1,
                "totalPnlPct": 5.2,
                "hasMissingCost": false,
                "totalMarketValue": 999999,
                "totalCost": 888888,
                "totalPnlYuan": 111111,
                "holdings": [{
                    "code": "600519",
                    "name": "贵州茅台",
                    "kind": "stock",
                    "strategy": "atr_vol_trend",
                    "weightPct": 100.0,
                    "costPrice": 1400.0,
                    "close": 1472.8,
                    "pctChange": 1.2,
                    "pnlPct": 5.2,
                    "shares": 700,
                    "marketValue": 999999,
                    "pnlYuan": 111111,
                    "todayPnlYuan": 12000,
                    "chandelierProtectionStatus": "active",
                    "stopStage": "breakeven",
                    "stopEffectivePrice": 1405.0,
                    "valuationBasisPending": false,
                    "reasons": ["持仓市值 999999 元泄露测试"],
                    "risks": ["敏感备注"],
                    "technical": {"lastBarDate": "2026-12-15", "ma20": 1450.0, "secretTech": 42}
                }]
            },
            "todaySignalsVerified": true,
            "todaySignals": [{
                "capturedAt": "2026-12-15T06:00:00Z",
                "targetName": "贵州茅台",
                "price": 1472.8,
                "pctChange": 1.2,
                "score": 76,
                "actionLabel": "建议买入",
                "reasons": ["自由文本禁止外发"]
            }]
        });

        let redacted = build_outbound_review_payload(&snapshot, false);
        let serialized = redacted.to_string();
        assert!(!serialized.contains("999999"));
        assert!(!serialized.contains("888888"));
        assert!(!serialized.contains("111111"));
        assert!(!serialized.contains("SHOULD_NOT_ESCAPE"));
        assert!(!serialized.contains("secretArchivePath"));
        assert!(!serialized.contains("secretTech"));
        assert!(!serialized.contains("自由文本禁止外发"));
        assert!(!serialized.contains("敏感备注"));
        assert_eq!(redacted["portfolio"]["holdings"][0]["stopStage"], "breakeven");

        let exact = build_outbound_review_payload(&snapshot, true);
        assert_eq!(exact["portfolio"]["totalMarketValue"], 999999);
        assert_eq!(exact["portfolio"]["holdings"][0]["shares"], 700);
        // 即使开启精确金额，自由文本和未白名单字段依然禁止外发
        assert!(!exact.to_string().contains("secretArchivePath"));
        assert!(!exact.to_string().contains("自由文本禁止外发"));
    }

    #[test]
    fn news_sanitizer_strips_html_urls_markdown_and_enforces_budget() {
        let raw = json!({
            "status": "ok",
            "provider": "<b>rss</b> https://evil.test",
            "items": [
                {
                    "date": "2026-12-15",
                    "source": "财联社",
                    "title": "<script>alert(1)</script>[央行发布重要公告](https://bad.site/x) www.spam.cn\u{202e}原文",
                    "summary": "要点 https://example.com/a",
                    "symbols": ["SH600519", "INVALID", "000001"]
                },
                {
                    "date": "bad-date",
                    "source": "ignored",
                    "title": "should drop"
                }
            ]
        });
        let cleaned = sanitize_news_context(Some(&raw));
        assert_eq!(cleaned["status"], "ok");
        assert_eq!(cleaned["provider"], "rss");
        let items = cleaned["items"].as_array().unwrap();
        assert_eq!(items.len(), 1);
        let title = items[0]["title"].as_str().unwrap();
        assert!(!title.contains("<script>"));
        assert!(!title.contains("https://"));
        assert!(!title.contains("www."));
        assert!(title.contains("央行发布重要公告"));
        assert_eq!(items[0]["symbols"], json!(["SH600519", "000001"]));
    }
}
