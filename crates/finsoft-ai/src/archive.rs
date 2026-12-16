use crate::config::{DEFAULT_REVIEW_TIME, DailyReviewSettings, review_schedule_minutes};
use chrono::{NaiveDate, Timelike};
use finsoft_core::calendar::{TradingCalendar, shanghai_time};
use serde::Serialize;
use serde_json::{Value, json};
use std::{
    fs, io,
    path::{Path, PathBuf},
};

const SCHEDULE_WINDOW_MINUTES: u32 = 15;
const BARK_SUFFIX: &str = "…（完整正文见软件看板）";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewRecord {
    pub review_date: String,
    pub dir: PathBuf,
    pub review_path: PathBuf,
    pub report_version: String,
    pub meta: Option<Value>,
    pub last_attempt: Option<Value>,
    pub body_error: String,
    pub markdown: String,
}

/// 判断北京时间是否落入交易日定时复盘窗口（默认 15:30~15:45）且当日尚未完成/尝试。
pub fn should_trigger_scheduled_review(
    now_ms: i64,
    cfg: &DailyReviewSettings,
    ai_configured: bool,
    calendar: &TradingCalendar,
    existing_meta: Option<&Value>,
    last_attempt: Option<&Value>,
) -> bool {
    if !cfg.enabled || !ai_configured {
        return false;
    }
    let Some(now) = shanghai_time(now_ms) else {
        return false;
    };
    if !calendar.is_open_day(now.date_naive()) {
        return false;
    }
    let schedule = if cfg.schedule_time.trim().is_empty() {
        DEFAULT_REVIEW_TIME
    } else {
        &cfg.schedule_time
    };
    let Some(target_minutes) = review_schedule_minutes(schedule) else {
        return false;
    };
    let current_minutes = now.hour() * 60 + now.minute();
    if current_minutes < target_minutes || current_minutes > target_minutes + SCHEDULE_WINDOW_MINUTES
    {
        return false;
    }
    if matches!(
        existing_meta
            .and_then(|m| m.get("status"))
            .and_then(Value::as_str),
        Some("done" | "running")
    ) {
        return false;
    }
    if last_attempt.is_some_and(|a| {
        a.get("scheduledAt").is_some_and(|v| !v.is_null())
            || a.get("trigger").and_then(Value::as_str) == Some("scheduled")
    }) {
        return false;
    }
    true
}

/// 列出已归档的有效复盘日期（降序）。
pub fn list_review_dates(reviews_dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(reviews_dir) else {
        return Vec::new();
    };
    let mut dates: Vec<String> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_ok_and(|t| t.is_dir()))
        .filter_map(|entry| entry.file_name().into_string().ok())
        .filter(|name| name.len() == 10 && name.parse::<NaiveDate>().is_ok())
        .collect();
    dates.sort_by(|a, b| b.cmp(a));
    dates
        .into_iter()
        .filter(|date| read_review_record(reviews_dir, date, false).ok().flatten().is_some())
        .collect()
}

/// 读取指定日期的已发布复盘与最近尝试状态（与 Node `readReviewRecord` 一致）。
pub fn read_review_record(
    reviews_dir: &Path,
    review_date: &str,
    include_markdown: bool,
) -> io::Result<Option<ReviewRecord>> {
    if review_date.len() != 10 || review_date.parse::<NaiveDate>().is_err() {
        return Ok(None);
    }
    let day_dir = reviews_dir.join(review_date);
    let pointer = read_json_optional(&day_dir.join("report.json"))?;
    let version = pointer
        .as_ref()
        .and_then(|p| p.get("version"))
        .and_then(Value::as_str)
        .filter(|v| is_uuid_like(v))
        .unwrap_or("")
        .to_owned();
    let dir = if version.is_empty() {
        day_dir.clone()
    } else {
        day_dir.join("runs").join(&version)
    };
    let stored_meta = read_json_optional(&dir.join("meta.json"))?;
    let md_path = dir.join("review.md");
    let body = read_review_body(&md_path, include_markdown)?;
    let last_attempt = match read_json_optional(&day_dir.join("attempt.json"))? {
        Some(a) => Some(a),
        None => stored_meta
            .as_ref()
            .filter(|m| m.get("status").and_then(Value::as_str) != Some("done"))
            .cloned(),
    };
    let meta = body.as_ref().map(|_| {
        if stored_meta
            .as_ref()
            .and_then(|m| m.get("status"))
            .and_then(Value::as_str)
            == Some("done")
        {
            stored_meta.clone().unwrap()
        } else {
            json!({"reviewDate": review_date, "status": "done"})
        }
    });
    let body_error = if body.is_none()
        && (!version.is_empty()
            || stored_meta
                .as_ref()
                .and_then(|m| m.get("status"))
                .and_then(Value::as_str)
                == Some("done"))
    {
        "复盘正文缺失或为空".to_owned()
    } else {
        String::new()
    };
    if meta.is_none() && last_attempt.is_none() && body_error.is_empty() {
        return Ok(None);
    }
    Ok(Some(ReviewRecord {
        review_date: review_date.to_owned(),
        dir,
        review_path: md_path,
        report_version: version,
        meta,
        last_attempt,
        body_error,
        markdown: body.unwrap_or_default(),
    }))
}

/// 原子发布新版本复盘目录并切换 `report.json` 指针，绝不中途破坏已有已发布报告。
pub fn publish_review_atomic(
    reviews_dir: &Path,
    review_date: &str,
    run_id: &str,
    snapshot: &Value,
    meta: &Value,
    markdown: &str,
) -> io::Result<PathBuf> {
    if !is_uuid_like(run_id) || review_date.len() != 10 || review_date.parse::<NaiveDate>().is_err() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "复盘归档标识无效"));
    }
    if markdown.trim().is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "复盘正文不能为空"));
    }
    let day_dir = reviews_dir.join(review_date);
    let run_dir = day_dir.join("runs").join(run_id);
    fs::create_dir_all(&run_dir)?;
    let result = (|| -> io::Result<()> {
        write_json_atomic(&run_dir.join("snapshot.json"), snapshot)?;
        write_text_atomic(&run_dir.join("review.md"), markdown)?;
        write_json_atomic(&run_dir.join("meta.json"), meta)?;
        write_json_atomic(
            &day_dir.join("report.json"),
            &json!({"version": run_id, "reviewDate": review_date}),
        )?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&run_dir);
    }
    result.map(|()| run_dir.join("review.md"))
}

pub fn write_attempt_atomic(reviews_dir: &Path, review_date: &str, attempt: &Value) -> io::Result<()> {
    let day_dir = reviews_dir.join(review_date);
    fs::create_dir_all(&day_dir)?;
    write_json_atomic(&day_dir.join("attempt.json"), attempt)
}

/// 原子更新已归档复盘版本的 `meta.json`（如推送回执状态），避免并发/中断留下半截 JSON。
pub fn update_review_meta_atomic(
    reviews_dir: &Path,
    review_date: &str,
    run_id: &str,
    meta: &Value,
) -> io::Result<()> {
    if !is_uuid_like(run_id) || review_date.len() != 10 || review_date.parse::<NaiveDate>().is_err() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "复盘归档标识无效"));
    }
    let run_dir = reviews_dir.join(review_date).join("runs").join(run_id);
    write_json_atomic(&run_dir.join("meta.json"), meta)
}

/// Bark APNs 载荷安全字节截断（默认 ≤ 2800 UTF-8 字节，不破坏中文字符边界）。
pub fn truncate_bark_body(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let budget = max_bytes.saturating_sub(BARK_SUFFIX.len());
    let mut end = 0;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > budget {
            break;
        }
        end = next;
    }
    format!("{}{BARK_SUFFIX}", &text[..end])
}

fn is_uuid_like(s: &str) -> bool {
    s.len() == 36
        && s.bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase() || b == b'-')
}

fn read_json_optional(path: &Path) -> io::Result<Option<Value>> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "盘后复盘归档 JSON 格式无效")),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn read_review_body(path: &Path, include_markdown: bool) -> io::Result<Option<String>> {
    match fs::read_to_string(path) {
        Ok(text) => {
            if text.trim().is_empty() {
                Ok(None)
            } else if include_markdown {
                Ok(Some(text))
            } else {
                Ok(Some(String::new()))
            }
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

fn write_json_atomic(path: &Path, value: &Value) -> io::Result<()> {
    let body = serde_json::to_string_pretty(value)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    write_text_atomic(path, &format!("{body}\n"))
}

fn write_text_atomic(path: &Path, content: &str) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "路径缺少父目录"))?;
    fs::create_dir_all(parent)?;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let temp = parent.join(format!(
        ".{}.{}.{nanos}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        std::process::id()
    ));
    fs::write(&temp, content)?;
    if let Err(err) = fs::rename(&temp, path) {
        // Windows rename 覆盖已存在目标时先替换再清临时文件
        let _ = fs::remove_file(path);
        if let Err(err2) = fs::rename(&temp, path) {
            let _ = fs::remove_file(&temp);
            return Err(err2).or(Err(err));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::DateTime;

    #[test]
    fn atomic_publish_and_failed_rerun_preserve_existing_report() {
        let dir = tempfile::tempdir().unwrap();
        let run1 = "11111111-1111-4111-8111-111111111111";
        let meta1 = json!({"reviewDate": "2026-12-15", "status": "done", "title": "首版复盘", "brief": "摘要1"});
        publish_review_atomic(
            dir.path(),
            "2026-12-15",
            run1,
            &json!({"schemaVersion": 5}),
            &meta1,
            "# 第一版正文",
        )
        .unwrap();

        // 模拟失败重跑：空正文拒绝发布且不覆盖既有 report.json
        let run2 = "22222222-2222-4222-8222-222222222222";
        assert!(
            publish_review_atomic(dir.path(), "2026-12-15", run2, &json!({}), &json!({}), "   ")
                .is_err()
        );
        write_attempt_atomic(
            dir.path(),
            "2026-12-15",
            &json!({"version": run2, "status": "failed", "error": "timeout"}),
        )
        .unwrap();

        let rec = read_review_record(dir.path(), "2026-12-15", true)
            .unwrap()
            .unwrap();
        assert_eq!(rec.report_version, run1);
        assert_eq!(rec.markdown, "# 第一版正文");
        assert_eq!(rec.last_attempt.unwrap()["status"], "failed");
        assert_eq!(list_review_dates(dir.path()), vec!["2026-12-15"]);
    }

    #[test]
    fn scheduled_trigger_and_bark_utf8_truncation() {
        let cfg = DailyReviewSettings {
            enabled: true,
            schedule_time: "15:30".into(),
            ..Default::default()
        };
        let cal = TradingCalendar::default();
        let at_1535 = DateTime::parse_from_rfc3339("2026-12-15T15:35:00+08:00")
            .unwrap()
            .timestamp_millis();
        let at_1520 = DateTime::parse_from_rfc3339("2026-12-15T15:20:00+08:00")
            .unwrap()
            .timestamp_millis();
        assert!(should_trigger_scheduled_review(at_1535, &cfg, true, &cal, None, None));
        assert!(!should_trigger_scheduled_review(at_1535, &cfg, false, &cal, None, None));
        assert!(!should_trigger_scheduled_review(at_1520, &cfg, true, &cal, None, None));
        assert!(!should_trigger_scheduled_review(
            at_1535,
            &cfg,
            true,
            &cal,
            Some(&json!({"status": "done"})),
            None
        ));

        let long_cjk = "量化复盘摘要测试".repeat(200);
        let truncated = truncate_bark_body(&long_cjk, 2800);
        assert!(truncated.len() <= 2800);
        assert!(truncated.ends_with(BARK_SUFFIX));
    }
}
