//! FinancialSoft 原生行情采集。交付带来源和核验状态的数据，由消费方决定后续业务动作。

mod collector;
mod history_revision;
mod overview;
mod quote;
mod sources;
mod symbol;

pub use collector::{AlignedPrices, Collector, History, Observation, Pause, Phase, SourceIssue};
pub use history_revision::{HistoryCheckpoint, HistoryDisputes, HistoryRevision, HistoryVersion};
pub use overview::{
    Breadth, FundFlow, IndexObservation, MarketBreadth, MarketOverview, replay_market_breadth,
};
pub use quote::{Quote, QuoteStatus, quote_observation_current};
pub use sources::{Failure, HttpSources, Mode, SourceError, Vendor};
pub use symbol::{Instrument, InvalidInstrument, Market};
