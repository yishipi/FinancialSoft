//! 同花顺金融数据开放平台新闻上下文提供器（实现 `NewsContextProvider` 扩展槽）。
//! 拉取持仓个股公告与 A 股快讯，任何异常均只降级为 `unavailable`，绝不阻断盘后复盘。

use crate::config::sanitize_error_message;
use crate::payload::{NewsContext, NewsContextItem, NewsContextProvider};
use chrono::{Days, NaiveDate};
use finsoft_core::calendar::shanghai_time;
use reqwest::{Client, Url, header, redirect};
use serde_json::Value;
use std::time::Duration;

const MAX_BODY_BYTES: usize = 1024 * 1024;
const MAX_HOLDING_NOTICES_SYMBOLS: usize = 6;
const MAX_FLASH_ITEMS: usize = 12;
const MAX_TOTAL_ITEMS: usize = 20;

#[derive(Debug, Clone)]
pub struct HithinkNewsProvider {
    base_url: String,
    api_key: String,
    timeout: Duration,
    holding_thscodes: Vec<String>,
}

impl HithinkNewsProvider {
    pub fn new(
        base_url: String,
        api_key: String,
        timeout: Duration,
        holding_thscodes: Vec<String>,
    ) -> Self {
        let mut unique = Vec::new();
        for raw in holding_thscodes {
            let code = raw.trim().to_ascii_uppercase();
            if is_valid_thscode(&code) && !unique.contains(&code) {
                unique.push(code);
                if unique.len() >= MAX_HOLDING_NOTICES_SYMBOLS {
                    break;
                }
            }
        }
        Self {
            base_url: base_url.trim().trim_end_matches('/').to_owned(),
            api_key: api_key.trim().to_owned(),
            timeout: timeout.clamp(Duration::from_secs(1), Duration::from_secs(30)),
            holding_thscodes: unique,
        }
    }

    fn build_client(&self) -> Result<Client, String> {
        if self.api_key.is_empty() || self.base_url.is_empty() {
            return Err("同花顺 API 未配置".into());
        }
        let parsed = Url::parse(&self.base_url).map_err(|_| "同花顺 API 地址无效".to_owned())?;
        if !parsed.username().is_empty()
            || parsed.password().is_some()
            || parsed.query().is_some()
            || parsed.fragment().is_some()
        {
            return Err("同花顺 API 地址无效".into());
        }
        let loopback = parsed.scheme() == "http"
            && matches!(
                parsed.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
            );
        if parsed.scheme() != "https" && !loopback {
            return Err("同花顺 API 地址须使用 HTTPS".into());
        }
        Client::builder()
            .https_only(!loopback)
            .redirect(redirect::Policy::none())
            .timeout(self.timeout)
            .connect_timeout(self.timeout.min(Duration::from_secs(4)))
            .user_agent("FinancialSoft/1.0")
            .build()
            .map_err(|e| sanitize_error_message(&e.to_string(), &self.api_key))
    }

    async fn get_data(
        &self,
        client: &Client,
        path: &str,
        query: &[(&str, String)],
    ) -> Result<Value, String> {
        let url = format!("{}{path}", self.base_url);
        let mut resp = client
            .get(&url)
            .header("X-api-key", &self.api_key)
            .header(header::ACCEPT, "application/json")
            .query(query)
            .send()
            .await
            .map_err(|e| sanitize_error_message(&e.to_string(), &self.api_key))?;
        let status = resp.status().as_u16();
        if status == 429 {
            return Err("同花顺新闻接口触发限流 (HTTP 429)".into());
        }
        if !(200..300).contains(&status) {
            return Err(format!("同花顺新闻接口返回异常状态 HTTP {status}"));
        }
        if resp
            .content_length()
            .is_some_and(|len| len > MAX_BODY_BYTES as u64)
        {
            return Err("同花顺新闻响应体积超限".into());
        }
        let mut body = Vec::new();
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| sanitize_error_message(&e.to_string(), &self.api_key))?
        {
            if body.len() + chunk.len() > MAX_BODY_BYTES {
                return Err("同花顺新闻响应体积超限".into());
            }
            body.extend_from_slice(&chunk);
        }
        let payload: Value =
            serde_json::from_slice(&body).map_err(|_| "同花顺新闻接口返回无效 JSON".to_owned())?;
        let code = payload
            .get("code")
            .and_then(Value::as_i64)
            .ok_or_else(|| "同花顺新闻响应缺少 code 字段".to_owned())?;
        if code != 0 {
            let msg = payload
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("upstream error");
            return Err(sanitize_error_message(
                &format!("同花顺新闻接口业务错误 code={code}: {msg}"),
                &self.api_key,
            ));
        }
        payload
            .get("data")
            .filter(|v| !v.is_null())
            .cloned()
            .ok_or_else(|| "同花顺新闻响应缺少 data 字段".to_owned())
    }
}

impl NewsContextProvider for HithinkNewsProvider {
    fn id(&self) -> &str {
        "hithink"
    }

    async fn fetch_news_context(&self, review_date: NaiveDate) -> Result<NewsContext, String> {
        let client = self.build_client()?;
        let mut items = Vec::new();
        let mut any_ok = false;
        let mut last_err = String::new();

        // 1. 优先拉取持仓 A 股近 3 日公告（排在最前，避免被全市场快讯挤出 20 条/2998 字预算）
        let notice_floor = review_date
            .checked_sub_days(Days::new(3))
            .unwrap_or(review_date);
        for thscode in &self.holding_thscodes {
            match self
                .get_data(
                    &client,
                    "/api/news/notice/list",
                    &[
                        ("thscode", thscode.clone()),
                        ("ctime", "0".into()),
                        ("limit", "5".into()),
                        ("classify", "all".into()),
                    ],
                )
                .await
            {
                Ok(data) => {
                    any_ok = true;
                    let symbol_tag = thscode_to_symbol_tag(thscode);
                    if let Some(rows) = data.get("items").and_then(Value::as_array) {
                        for row in rows {
                            let Some(raw_date) = row
                                .get("date")
                                .and_then(Value::as_str)
                                .and_then(|s| s.get(..10))
                            else {
                                continue;
                            };
                            let Ok(d) = raw_date.parse::<NaiveDate>() else {
                                continue;
                            };
                            if d < notice_floor || d > review_date {
                                continue;
                            }
                            let title = row
                                .get("title")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .unwrap_or("");
                            if title.is_empty() {
                                continue;
                            }
                            items.push(NewsContextItem {
                                date: d.to_string(),
                                source: "同花顺公告".into(),
                                title: title.to_owned(),
                                summary: None,
                                symbols: symbol_tag.clone().into_iter().collect(),
                            });
                            if items.len() >= MAX_TOTAL_ITEMS {
                                break;
                            }
                        }
                    }
                }
                Err(err) => {
                    last_err = err;
                }
            }
            if items.len() >= MAX_TOTAL_ITEMS {
                break;
            }
        }

        // 2. 拉取 A 股快讯（tag_id=21103），仅保留复盘日及前一日条目
        let flash_floor = review_date
            .checked_sub_days(Days::new(1))
            .unwrap_or(review_date);
        match self
            .get_data(
                &client,
                "/api/news/flash/list",
                &[("tag_id", "21103".into()), ("seq", "0".into())],
            )
            .await
        {
            Ok(data) => {
                any_ok = true;
                if let Some(rows) = data.get("items").and_then(Value::as_array) {
                    let mut flash_count = 0usize;
                    for row in rows {
                        if items.len() >= MAX_TOTAL_ITEMS || flash_count >= MAX_FLASH_ITEMS {
                            break;
                        }
                        let Some(ts) = row.get("create_time_ms").and_then(Value::as_i64) else {
                            continue;
                        };
                        let Some(d) = shanghai_time(ts).map(|dt| dt.date_naive()) else {
                            continue;
                        };
                        if d < flash_floor || d > review_date {
                            continue;
                        }
                        let title = row
                            .get("title")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .unwrap_or("");
                        if title.is_empty() {
                            continue;
                        }
                        let summary = row
                            .get("summary")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_owned);
                        items.push(NewsContextItem {
                            date: d.to_string(),
                            source: "同花顺快讯".into(),
                            title: title.to_owned(),
                            summary,
                            symbols: Vec::new(),
                        });
                        flash_count += 1;
                    }
                }
            }
            Err(err) => {
                last_err = err;
            }
        }

        if !any_ok {
            return Err(if last_err.is_empty() {
                "同花顺新闻接口不可用".into()
            } else {
                last_err
            });
        }
        Ok(NewsContext {
            status: "ok".into(),
            provider: self.id().into(),
            items,
        })
    }
}

fn is_valid_thscode(code: &str) -> bool {
    let Some((digits, market)) = code.split_once('.') else {
        return false;
    };
    digits.len() == 6
        && digits.bytes().all(|b| b.is_ascii_digit())
        && matches!(market, "SH" | "SZ" | "BJ")
}

fn thscode_to_symbol_tag(code: &str) -> Option<String> {
    let (digits, market) = code.split_once('.')?;
    if !is_valid_thscode(code) {
        return None;
    }
    Some(format!("CN.{market}.{digits}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::payload::build_outbound_review_payload;
    use chrono::DateTime;
    use serde_json::json;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn spawn_mock(responses: Vec<(u16, String)>) -> (String, std::thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let mut reqs = Vec::new();
            for (status, body) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).unwrap_or(0);
                reqs.push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();
            }
            reqs
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn fetches_notices_and_flashes_and_sanitizes_outbound_payload() {
        let flash_ts = DateTime::parse_from_rfc3339("2026-12-15T14:30:00+08:00")
            .unwrap()
            .timestamp_millis();
        let old_ts = DateTime::parse_from_rfc3339("2026-12-10T10:00:00+08:00")
            .unwrap()
            .timestamp_millis();
        let (base_url, handle) = spawn_mock(vec![
            (
                200,
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "items": [
                            {
                                "seq": "1",
                                "title": "<b>贵州茅台</b>：年度分红方案 https://evil.example/x",
                                "date": "2026-12-15",
                                "pc_url": "https://news.10jqka.com.cn/1.shtml"
                            },
                            {
                                "seq": "2",
                                "title": "过旧公告不应入选",
                                "date": "2026-12-01"
                            }
                        ]
                    }
                })
                .to_string(),
            ),
            (
                200,
                json!({
                    "code": 0,
                    "message": "success",
                    "data": {
                        "items": [
                            {
                                "id": "10",
                                "seq": "100",
                                "title": "央行开展逆回购操作 [详情](https://example.com)",
                                "summary": "维持年末流动性充裕 <script>alert(1)</script>",
                                "create_time_ms": flash_ts
                            },
                            {
                                "id": "11",
                                "seq": "99",
                                "title": "过期快讯",
                                "summary": "不应入选",
                                "create_time_ms": old_ts
                            }
                        ]
                    }
                })
                .to_string(),
            ),
        ]);

        let provider = HithinkNewsProvider::new(
            base_url,
            "ht-news-secret-key".into(),
            Duration::from_secs(5),
            vec!["600519.SH".into()],
        );
        let review_date = NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
        let ctx = provider.fetch_news_context(review_date).await.unwrap();
        assert_eq!(ctx.status, "ok");
        assert_eq!(ctx.provider, "hithink");
        assert_eq!(ctx.items.len(), 2);
        assert_eq!(ctx.items[0].source, "同花顺公告");
        assert_eq!(ctx.items[0].symbols, vec!["CN.SH.600519"]);
        assert_eq!(ctx.items[1].source, "同花顺快讯");

        let outbound = build_outbound_review_payload(
            &json!({
                "reviewDate": "2026-12-15",
                "newsContext": ctx
            }),
            false,
        );
        let news_str = outbound["newsContext"].to_string();
        assert!(!news_str.contains("https://"));
        assert!(!news_str.contains("<script>"));
        assert!(!news_str.contains("<b>"));
        assert!(news_str.contains("CN.SH.600519"));
        assert!(news_str.contains("央行开展逆回购操作"));

        let reqs = handle.join().unwrap();
        assert_eq!(reqs.len(), 2);
        assert!(reqs[0].contains("/api/news/notice/list"));
        assert!(reqs[1].contains("/api/news/flash/list"));
        assert!(reqs.iter().all(|r| r.to_ascii_lowercase().contains("x-api-key: ht-news-secret-key")));
    }

    #[tokio::test]
    async fn rejects_plaintext_remote_and_redacts_key_on_upstream_error() {
        let remote = HithinkNewsProvider::new(
            "http://fuyao.aicubes.cn".into(),
            "secret-abc".into(),
            Duration::from_secs(5),
            vec![],
        );
        let date = NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
        assert!(remote.fetch_news_context(date).await.is_err());

        let (base_url, handle) = spawn_mock(vec![(
            200,
            json!({"code": 2003, "message": "invalid X-api-key: secret-abc"}).to_string(),
        )]);
        let provider = HithinkNewsProvider::new(
            base_url,
            "secret-abc".into(),
            Duration::from_secs(5),
            vec![],
        );
        let err = provider.fetch_news_context(date).await.unwrap_err();
        assert!(!err.contains("secret-abc"));
        assert!(err.contains("[REDACTED]"));
        let _ = handle.join().unwrap();
    }
}
