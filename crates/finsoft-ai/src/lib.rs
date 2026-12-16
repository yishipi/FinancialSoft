//! FinancialSoft 统一 OpenAI 兼容 AI 客户端、出站白名单脱敏、新闻扩展槽与盘后复盘归档。

pub mod archive;
pub mod client;
pub mod config;
pub mod hithink_news;
pub mod payload;

pub use archive::{
    ReviewRecord, list_review_dates, publish_review_atomic, read_review_record,
    should_trigger_scheduled_review, truncate_bark_body, update_review_meta_atomic,
    write_attempt_atomic,
};
pub use client::{
    AiClient, AiError, DailyReviewOutput, SignalReview, extract_json_object,
    parse_review_json_response,
};
pub use config::{
    DEFAULT_REVIEW_TIME, DailyReviewSettings, LlmSettings, ResolvedAiEndpoint, SECRET_MASK,
    is_daily_review_ai_configured, resolve_ai_endpoint_config, review_schedule_minutes,
    sanitize_error_message,
};
pub use hithink_news::HithinkNewsProvider;
pub use payload::{
    DisabledNewsProvider, NewsContext, NewsContextItem, NewsContextProvider,
    build_outbound_review_payload, sanitize_news_context,
};
