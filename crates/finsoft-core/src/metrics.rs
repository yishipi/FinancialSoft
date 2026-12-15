use crate::decimal_round as round;
use crate::indicators::mean;
use chrono::NaiveDate;
use serde::Serialize;

pub(crate) struct Equity {
    pub date: NaiveDate,
    pub equity: f64,
    pub benchmark: Option<f64>,
}

pub(crate) struct ClosedTrade {
    pub net_pnl: f64,
    pub return_pct: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Metrics {
    pub in_sample_end: NaiveDate,
    pub final_equity: f64,
    pub total_return_pct: f64,
    pub annual_return_pct: Option<f64>,
    pub benchmark_return_pct: Option<f64>,
    pub excess_return_pct: Option<f64>,
    pub is_return_pct: f64,
    pub is_benchmark_pct: Option<f64>,
    pub is_excess_return_pct: Option<f64>,
    pub is_max_drawdown_pct: f64,
    pub is_sharpe: f64,
    pub oos_return_pct: f64,
    pub oos_benchmark_pct: Option<f64>,
    pub max_drawdown_pct: f64,
    pub sharpe: f64,
    pub trade_count: usize,
    pub win_rate_pct: f64,
    pub profit_loss_ratio: Option<f64>,
}

pub(crate) fn in_sample_count(days: usize) -> usize {
    ((days as f64 * 0.7).floor() as usize).max(1)
}

pub(crate) fn return_pct(end: f64, start: f64) -> f64 {
    if start > 0.0 {
        (end - start) / start * 100.0
    } else {
        0.0
    }
}

fn benchmark(point: &Equity) -> Option<f64> {
    point
        .benchmark
        .filter(|&value| value.is_finite() && value > 0.0)
}

fn sharpe(returns: &[f64]) -> f64 {
    if returns.len() < 2 {
        return 0.0;
    }
    let avg = mean(returns);
    let sigma = (returns.iter().map(|r| (r - avg).powi(2)).sum::<f64>()
        / (returns.len() - 1) as f64)
        .sqrt();
    if sigma > 1e-8 {
        round((avg - 0.02 / 242.0) / sigma * 242.0_f64.sqrt(), 2)
    } else {
        0.0
    }
}

/// Compute common close-to-close statistics on the full simulation timeline.
pub(crate) fn performance(curve: &[Equity], trades: &[ClosedTrade], capital: f64) -> Metrics {
    let n = curve.len();
    let split = in_sample_count(n);
    let sample = &curve[split - 1];
    let end = &curve[n - 1];
    let total = return_pct(end.equity, capital);
    let total_bench = benchmark(end).map(|value| return_pct(value, capital));
    let sample_return = return_pct(sample.equity, capital);
    let sample_bench = benchmark(sample).map(|value| return_pct(value, capital));
    let (mut peak, mut drawdown, mut is_drawdown, mut previous) = (capital, 0.0_f64, 0.0, capital);
    let mut daily = Vec::with_capacity(n);
    for (i, point) in curve.iter().enumerate() {
        peak = peak.max(point.equity);
        drawdown = drawdown.max((peak - point.equity) / peak);
        if i < split {
            is_drawdown = drawdown;
        }
        daily.push(if previous > 0.0 {
            point.equity / previous - 1.0
        } else {
            0.0
        });
        previous = point.equity;
    }
    let wins: Vec<_> = trades
        .iter()
        .filter(|trade| trade.net_pnl > 0.0)
        .map(|trade| trade.return_pct)
        .collect();
    let losses: Vec<_> = trades
        .iter()
        .filter(|trade| trade.net_pnl < 0.0)
        .map(|trade| trade.return_pct)
        .collect();
    let avg_win = if wins.is_empty() { 0.0 } else { mean(&wins) };
    let avg_loss = if losses.is_empty() {
        0.0
    } else {
        mean(&losses).abs()
    };
    let annual = ((end.equity / capital).powf(242.0 / n as f64) - 1.0) * 100.0;
    Metrics {
        in_sample_end: sample.date,
        final_equity: round(end.equity, 2),
        total_return_pct: round(total, 2),
        annual_return_pct: annual.is_finite().then(|| round(annual, 2)),
        benchmark_return_pct: total_bench.map(|v| round(v, 2)),
        excess_return_pct: total_bench.map(|v| round(total - v, 2)),
        is_return_pct: round(sample_return, 2),
        is_benchmark_pct: sample_bench.map(|v| round(v, 2)),
        is_excess_return_pct: sample_bench.map(|v| round(sample_return - v, 2)),
        is_max_drawdown_pct: round(is_drawdown * 100.0, 2),
        is_sharpe: sharpe(&daily[..split]),
        oos_return_pct: round(return_pct(end.equity, sample.equity), 2),
        oos_benchmark_pct: benchmark(end)
            .zip(benchmark(sample))
            .map(|(end, start)| round(return_pct(end, start), 2)),
        max_drawdown_pct: round(drawdown * 100.0, 2),
        sharpe: sharpe(&daily),
        trade_count: trades.len(),
        win_rate_pct: if trades.is_empty() {
            0.0
        } else {
            round(100.0 * wins.len() as f64 / trades.len() as f64, 1)
        },
        profit_loss_ratio: (avg_loss > 0.0).then(|| round(avg_win / avg_loss, 2)),
    }
}
