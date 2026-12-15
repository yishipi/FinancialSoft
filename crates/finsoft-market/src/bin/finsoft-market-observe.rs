use chrono::NaiveDate;
use finsoft_core::calendar::TradingCalendar;
use finsoft_market::{
    Collector, HistoryCheckpoint, HttpSources, Instrument, replay_market_breadth,
};
use serde::Deserialize;
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet},
    io::{self, Read},
    time::Duration,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplayEvidence {
    received_at: i64,
    row: Value,
}

/// 输出原生只读行情观测，供影子对照读取。
#[tokio::main(flavor = "current_thread")]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut args = std::env::args().skip(1);
    let mut limit = 260;
    let mut auxiliary = false;
    let mut read_checkpoints = false;
    let mut replay_breadth = false;
    let mut holidays = Vec::new();
    let mut symbols = Vec::new();
    let mut codes = BTreeSet::new();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--aux" => auxiliary = true,
            "--checkpoints-stdin" => read_checkpoints = true,
            "--replay-breadth-stdin" => replay_breadth = true,
            "--limit" => {
                limit = args.next().ok_or("缺少 --limit 的数值")?.parse()?;
            }
            "--holidays" => {
                holidays = args
                    .next()
                    .ok_or("缺少 --holidays 的日期")?
                    .split(',')
                    .filter(|value| !value.is_empty())
                    .map(str::parse::<NaiveDate>)
                    .collect::<Result<_, _>>()?;
            }
            _ => {
                let symbol: Instrument = arg.parse()?;
                if codes.insert(symbol.provider_code()) {
                    symbols.push(symbol);
                }
            }
        }
    }
    let calendar = TradingCalendar::new(holidays);
    if replay_breadth {
        let samples: Vec<ReplayEvidence> = serde_json::from_reader(io::stdin().lock())?;
        let result: Vec<_> = samples
            .iter()
            .map(|sample| replay_market_breadth(&sample.row, sample.received_at, &calendar))
            .collect();
        serde_json::to_writer(io::stdout().lock(), &result)?;
        return Ok(());
    }
    if auxiliary && !codes.contains("sh000001") {
        return Err("--aux 需要同时提供 SH000001 供大盘日 K 核验".into());
    }
    if symbols.is_empty() {
        return Err(
            "用法：finsoft-market-observe [--limit 260] [--holidays YYYY-MM-DD] SH000001 SH600000"
                .into(),
        );
    }
    let collector = Collector::new(HttpSources::new(Duration::from_secs(6))?, calendar);
    let prior: BTreeMap<String, HistoryCheckpoint> = if read_checkpoints {
        let mut data = Vec::new();
        let max_payload = (symbols.len() as u64).saturating_mul(1024 * 1024);
        io::stdin()
            .lock()
            .take(max_payload + 1)
            .read_to_end(&mut data)?;
        if data.len() as u64 > max_payload {
            return Err("历史检查点输入过大".into());
        }
        serde_json::from_slice(&data)?
    } else {
        BTreeMap::new()
    };
    let mut snapshots = Vec::new();
    for symbol in symbols {
        let checkpoint = prior.get(&symbol.provider_code());
        snapshots.push(collector.observe_since(symbol, limit, checkpoint).await?);
    }
    if auxiliary {
        let benchmark = snapshots
            .iter()
            .find(|item| item.instrument.secid() == "1.000001")
            .expect("checked Shanghai index");
        let overview = collector.market_overview(benchmark).await;
        let mut flows = serde_json::Map::new();
        for item in &snapshots {
            if item.instrument.kind() == finsoft_core::exchange::Kind::Index {
                continue;
            }
            let observation = match collector.fund_flow(&item.instrument).await {
                Ok(flow) => serde_json::json!({ "flow": flow }),
                Err(error) => serde_json::json!({ "error": error }),
            };
            flows.insert(item.instrument.provider_code(), observation);
        }
        serde_json::to_writer(
            io::stdout().lock(),
            &serde_json::json!({
                "observations": snapshots, "overview": overview, "fundFlows": flows
            }),
        )?;
    } else {
        serde_json::to_writer(io::stdout().lock(), &snapshots)?;
    }
    Ok(())
}
