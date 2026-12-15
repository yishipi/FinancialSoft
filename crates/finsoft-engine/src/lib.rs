//! 原生业务入口。由本机桌面或服务端调用，SQLite 写入由存储层负责。

pub mod config;
pub mod cron;
pub mod live;
pub mod market_scan;
pub mod native_jobs;
pub mod position;
pub mod prefill;
pub mod push;
pub mod runtime;
pub mod scan;
pub mod scheduler;
pub mod scorecard;
pub mod scoring;
pub mod summary;
