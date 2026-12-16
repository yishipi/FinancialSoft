use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const SECRET_MASK: &str = "********";
pub const DEFAULT_REVIEW_TIME: &str = "15:30";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct LlmSettings {
    pub enabled: bool,
    pub trigger_on_alert: bool,
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub timeout_seconds: u32,
}

impl Default for LlmSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            trigger_on_alert: false,
            base_url: "https://api.deepseek.com/v1".into(),
            api_key: String::new(),
            model: "deepseek-chat".into(),
            timeout_seconds: 25,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct DailyReviewSettings {
    pub enabled: bool,
    pub schedule_time: String,
    pub model: String,
    pub timeout_seconds: u32,
    pub include_exact_amounts: bool,
    pub auto_push: bool,
}

impl Default for DailyReviewSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            schedule_time: DEFAULT_REVIEW_TIME.into(),
            model: String::new(),
            timeout_seconds: 120,
            include_exact_amounts: false,
            auto_push: true,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedAiEndpoint {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub effective_model: String,
}

impl ResolvedAiEndpoint {
    pub fn is_usable(&self) -> bool {
        !self.base_url.is_empty() && !self.api_key.is_empty() && !self.effective_model.is_empty()
    }
}

/// 统一校验和解析大模型接口、密钥绑定与复盘模型覆盖（与 Node `resolveAiEndpointConfig` 同规则）。
pub fn resolve_ai_endpoint_config(
    input: Option<&Value>,
    current: &LlmSettings,
    review_model_override: Option<&str>,
) -> Result<ResolvedAiEndpoint, String> {
    let old_base_url = current.base_url.trim().trim_end_matches('/').to_owned();
    let obj = input.and_then(Value::as_object);
    let raw_base = match obj.and_then(|m| m.get("baseUrl")) {
        Some(Value::Null) | None => old_base_url.as_str(),
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return Err("大模型接口地址格式无效".into()),
    };
    let base_url = raw_base.trim().trim_end_matches('/').to_owned();
    if base_url.chars().count() > 300 {
        return Err("大模型接口地址过长".into());
    }
    if !base_url.is_empty() {
        let parsed = Url::parse(&base_url).map_err(|_| "大模型接口地址须为 HTTP 或 HTTPS 地址")?;
        if !matches!(parsed.scheme(), "http" | "https")
            || parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("大模型接口地址须为 HTTP 或 HTTPS 地址".into());
        }
        if base_url.contains('?') || base_url.contains('#') {
            return Err("大模型接口地址不能包含查询参数或片段".into());
        }
    }

    let raw_key = match obj.and_then(|m| m.get("apiKey")) {
        Some(Value::String(s)) => s.trim().to_owned(),
        Some(Value::Null) => String::new(),
        Some(_) => return Err("大模型 API Key 格式无效".into()),
        None => {
            if base_url == old_base_url && !current.api_key.is_empty() {
                SECRET_MASK.into()
            } else {
                String::new()
            }
        }
    };
    if raw_key.chars().count() > 300 {
        return Err("大模型 API Key 过长".into());
    }
    let api_key = if raw_key == SECRET_MASK {
        if !current.api_key.is_empty() && base_url != old_base_url {
            return Err("服务地址或账户已更改，请重新输入密钥".into());
        }
        current.api_key.clone()
    } else {
        raw_key
    };
    if api_key.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("大模型 API Key 含无效字符".into());
    }

    let raw_model = match obj.and_then(|m| m.get("model")) {
        Some(Value::String(s)) => s.trim(),
        Some(Value::Null) | None => current.model.trim(),
        Some(_) => return Err("模型名称格式无效".into()),
    };
    if raw_model.chars().count() > 100 {
        return Err("模型名称过长".into());
    }
    let model = raw_model.to_owned();
    let override_model = review_model_override.map(str::trim).unwrap_or("");
    if override_model.chars().count() > 100 {
        return Err("复盘模型名称过长".into());
    }
    let effective_model = if override_model.is_empty() {
        model.clone()
    } else {
        override_model.to_owned()
    };
    Ok(ResolvedAiEndpoint {
        base_url,
        api_key,
        model,
        effective_model,
    })
}

pub fn is_daily_review_ai_configured(
    llm: &LlmSettings,
    daily_review: &DailyReviewSettings,
) -> bool {
    resolve_ai_endpoint_config(None, llm, Some(&daily_review.model))
        .map(|ep| ep.is_usable())
        .unwrap_or(false)
}

/// 解析 `HH:MM`（15:05 ~ 23:59）为当日分钟数，与 Node `reviewScheduleMinutes` 一致。
pub fn review_schedule_minutes(raw: &str) -> Option<u32> {
    let trimmed = raw.trim();
    let (h, m) = trimmed.split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let hour: u32 = h.parse().ok()?;
    let minute: u32 = m.parse().ok()?;
    if hour > 23 || minute > 59 {
        return None;
    }
    let total = hour * 60 + minute;
    (total >= 15 * 60 + 5).then_some(total)
}

/// 错误消息与归档日志凭据脱敏：剥离精确密钥、Bearer Token、URL 查询密钥及主流 Key 前缀。
pub fn sanitize_error_message(message: &str, api_key: &str) -> String {
    let mut text = if !api_key.is_empty() {
        message.replace(api_key, "[REDACTED]")
    } else {
        message.to_owned()
    };
    text = redact_bearer(&text);
    text = redact_header_secrets(&text);
    text = redact_query_secrets(&text);
    text = redact_prefixed_keys(&text);
    text
}

fn redact_header_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || (!bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_');
        if boundary
            && i + 10 <= bytes.len()
            && bytes[i..i + 9].eq_ignore_ascii_case(b"x-api-key")
            && matches!(bytes[i + 9], b':' | b'=')
        {
            out.push_str(&input[i..i + 10]);
            i += 10;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                out.push(bytes[i] as char);
                i += 1;
            }
            if i < bytes.len() && matches!(bytes[i], b'"' | b'\'') {
                let quote = bytes[i];
                i += 1;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b',' | b';')
                {
                    i += 1;
                }
            }
            out.push_str("[REDACTED]");
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn redact_bearer(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let word_boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_';
        if word_boundary
            && i + 7 <= bytes.len()
            && bytes[i..i + 6].eq_ignore_ascii_case(b"bearer")
            && bytes[i + 6].is_ascii_whitespace()
        {
            out.push_str("Bearer ");
            i += 6;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && matches!(bytes[i], b'"' | b'\'') {
                let quote = bytes[i];
                i += 1;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'"' | b'\'' | b',' | b';')
                {
                    i += 1;
                }
            }
            out.push_str("[REDACTED]");
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn redact_query_secrets(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    let prefixes: [&[u8]; 3] = [b"api_key=", b"token=", b"key="];
    while i < bytes.len() {
        if matches!(bytes[i], b'?' | b'&') {
            out.push(bytes[i] as char);
            i += 1;
            if let Some(prefix) = prefixes.iter().find(|p| {
                i + p.len() <= bytes.len() && bytes[i..i + p.len()].eq_ignore_ascii_case(p)
            }) {
                out.push_str(&input[i..i + prefix.len()]);
                i += prefix.len();
                while i < bytes.len()
                    && !bytes[i].is_ascii_whitespace()
                    && !matches!(bytes[i], b'&' | b'"' | b'\'' | b'<' | b'>')
                {
                    i += 1;
                }
                out.push_str("[REDACTED]");
            }
        } else {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn redact_prefixed_keys(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let bytes = input.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric() && bytes[i - 1] != b'_';
        let matched = if boundary && input[i..].starts_with("sk-") {
            Some((3usize, 8usize))
        } else if boundary && input[i..].starts_with("AIza") {
            Some((4usize, 10usize))
        } else {
            None
        };
        if let Some((prefix_len, min_tail)) = matched {
            let mut end = i + prefix_len;
            while end < bytes.len()
                && (bytes[end].is_ascii_alphanumeric() || matches!(bytes[end], b'_' | b'-'))
            {
                end += 1;
            }
            if end - (i + prefix_len) >= min_tail {
                out.push_str("[REDACTED]");
                i = end;
                continue;
            }
        }
        let ch = input[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn resolve_endpoint_binds_secret_to_normalized_base_url() {
        let current = LlmSettings {
            enabled: true,
            base_url: "https://api.deepseek.com/v1/".into(),
            api_key: "sk-real-secret-123456".into(),
            model: "deepseek-chat".into(),
            ..Default::default()
        };
        // 同端点末尾斜杠差异允许带掩码还原
        let same = resolve_ai_endpoint_config(
            Some(&json!({"baseUrl": "https://api.deepseek.com/v1", "apiKey": SECRET_MASK})),
            &current,
            Some("deepseek-reasoner"),
        )
        .unwrap();
        assert_eq!(same.api_key, "sk-real-secret-123456");
        assert_eq!(same.effective_model, "deepseek-reasoner");

        // 更换端点严禁回填旧 Key
        let changed = resolve_ai_endpoint_config(
            Some(&json!({"baseUrl": "https://evil.example.com/v1", "apiKey": SECRET_MASK})),
            &current,
            None,
        );
        assert!(changed.is_err());

        // 带查询参数或控制字符拒绝
        assert!(
            resolve_ai_endpoint_config(
                Some(&json!({"baseUrl": "https://api.deepseek.com/v1?x=1"})),
                &current,
                None
            )
            .is_err()
        );
    }

    #[test]
    fn sanitize_error_redacts_bearer_query_and_known_key_formats() {
        let raw = "HTTP 401 Authorization: Bearer sk-abc123456789 X-api-key: ht-secret-token-99 failed at https://api.example.com?key=AIzaSyA1234567890&token=secret99 with raw=my-custom-key";
        let cleaned = sanitize_error_message(raw, "my-custom-key");
        assert!(!cleaned.contains("sk-abc123456789"));
        assert!(!cleaned.contains("ht-secret-token-99"));
        assert!(!cleaned.contains("AIzaSyA1234567890"));
        assert!(!cleaned.contains("secret99"));
        assert!(!cleaned.contains("my-custom-key"));
        assert!(cleaned.contains("[REDACTED]"));
    }
}
