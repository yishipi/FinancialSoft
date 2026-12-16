//! FinancialSoft 原生行情采集。交付带来源和核验状态的数据，由消费方决定后续业务动作。

mod collector;
mod extras;
mod history_revision;
mod overview;
mod quote;
mod sources;
mod symbol;

pub use extras::{
    Announcement, SectorRank, parse_cninfo_announcements, parse_cninfo_catalog,
    parse_eastmoney_announcements, parse_hithink_announcements, parse_tencent_sectors,
};
pub use collector::{
    AlignedPrices, Collector, FallbackObservation, History, Observation, Pause, Phase, SourceIssue,
};
pub use history_revision::{HistoryCheckpoint, HistoryDisputes, HistoryRevision, HistoryVersion};
pub use overview::{
    Breadth, FundFlow, IndexObservation, MarketBreadth, MarketOverview, replay_market_breadth,
};
pub use quote::{Quote, QuoteStatus, quote_observation_current};
pub use sources::{
    DEFAULT_HITHINK_BASE_URL, Failure, HithinkConfig, HttpSources, Mode, SourceError, Vendor,
    is_loopback_http_url, is_tencent_verification_url, validate_hithink_base_url,
};
pub use symbol::{Instrument, InvalidInstrument, Market};
