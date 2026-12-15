use crate::{
    decimal_round,
    exchange::DailyBar,
    indicators::{mean, rsi, sma},
    live_factors::{macd_histograms, progress, volume_ratio5},
};
use chrono::NaiveDate;

/// 对已核验的大盘输入应用 Node 同一组分数阈值和权重。
pub struct MarketFactors<'a> {
    pub bars: &'a [DailyBar],
    pub index_changes: &'a [f64],
    pub sh_change: f64,
    pub breadth_up_ratio: Option<f64>,
    pub total_amount: Option<f64>,
    pub sectors_top: &'a [(f64, f64)],
    pub sectors_bottom: &'a [f64],
    pub captured_at: i64,
    pub date: NaiveDate,
}

pub struct MarketScore {
    pub score: u8,
    pub confidence: u8,
    pub dimensions: [u8; 4],
    pub ma20: Option<f64>,
}

pub fn score_market(input: MarketFactors<'_>) -> MarketScore {
    let closes: Vec<_> = input.bars.iter().map(|bar| bar.close).collect();
    let ma20 = sma(&closes, 20);
    let dimensions = [
        trend(&closes, input.sh_change, ma20),
        breadth(input.index_changes, input.breadth_up_ratio),
        volume(&input),
        sectors(input.sectors_top, input.sectors_bottom),
    ]
    .map(|score| score.clamp(0, 100) as u8);
    let values = dimensions.map(f64::from);
    let avg = mean(&values);
    let spread = (values
        .iter()
        .map(|score| (score - avg).powi(2))
        .sum::<f64>()
        / 4.0)
        .sqrt();
    let confidence = if !closes.is_empty() && !input.sectors_top.is_empty() {
        88.0
    } else {
        72.0
    };
    let score = values[0] * 0.30 + values[1] * 0.30 + values[2] * 0.20 + values[3] * 0.20;
    MarketScore {
        score: score.round() as u8,
        confidence: (confidence - spread * 0.75).round().clamp(40.0, 96.0) as u8,
        dimensions,
        ma20,
    }
}

fn trend(closes: &[f64], change: f64, ma20: Option<f64>) -> i32 {
    let mut score = 50
        + if change >= 1.5 {
            18
        } else if change >= 0.4 {
            8
        } else if change <= -1.5 {
            -20
        } else if change <= -0.5 {
            -10
        } else {
            0
        };
    if let Some((&price, ((fast, medium), slow))) = closes
        .last()
        .zip(sma(closes, 5).zip(sma(closes, 10)).zip(ma20))
    {
        score += if price > fast && fast > medium && medium > slow {
            18
        } else if price < fast && fast < medium && medium < slow {
            -18
        } else if price > slow {
            6
        } else {
            -6
        };
    }
    if let Some((before, curr)) = macd_histograms(closes) {
        let display = decimal_round(curr, 4);
        score += if before <= 0.0 && curr > 0.0 {
            12
        } else if before >= 0.0 && curr < 0.0 {
            -12
        } else if display > 0.0 && curr > before {
            6
        } else if display < 0.0 && curr <= before {
            -6
        } else {
            0
        };
    }
    score
        + rsi(closes, 14).map_or(0, |value| {
            if value >= 78.0 {
                -8
            } else if value <= 26.0 {
                10
            } else {
                0
            }
        })
}

fn breadth(changes: &[f64], up: Option<f64>) -> i32 {
    let mut score = 50
        + up.map_or(0, |up| {
            if up >= 72.0 {
                28
            } else if up >= 58.0 {
                14
            } else if up <= 28.0 {
                -28
            } else if up <= 42.0 {
                -14
            } else {
                0
            }
        });
    if changes.len() > 1 {
        let up = changes.iter().filter(|&&change| change > 0.0).count();
        let down = changes.iter().filter(|&&change| change < 0.0).count();
        let all = changes.len();
        let majority = (all * 3).div_ceil(5);
        score += if up == all {
            14
        } else if down == all {
            -14
        } else if up >= majority {
            6
        } else if down >= majority {
            -6
        } else {
            0
        };
    }
    score
}

fn volume(input: &MarketFactors<'_>) -> i32 {
    let progress = progress(input.captured_at, input.date);
    let amount = input.total_amount.unwrap_or_default() / 100_000_000.0 / progress;
    let change = input.sh_change;
    let score = 50
        + if amount >= 15000.0 && change > 0.0 {
            24
        } else if amount >= 10000.0 && change >= 0.0 {
            14
        } else if amount >= 15000.0 && change < -0.8 {
            -20
        } else if amount > 0.0 && amount < 6500.0 {
            -10
        } else {
            0
        };
    score
        + volume_ratio5(input.bars).map_or(0, |ratio| {
            let adjusted = if progress < 0.99 {
                ratio / progress
            } else {
                ratio
            };
            if adjusted >= 1.25 && change > 0.0 {
                10
            } else if adjusted >= 1.25 && change < -0.5 {
                -12
            } else {
                0
            }
        })
}

fn sectors(top: &[(f64, f64)], bottom: &[f64]) -> i32 {
    let rising = top.iter().filter(|&&(pct, _)| pct >= 2.0).count();
    let inflow = top.iter().filter(|&&(_, flow)| flow > 0.0).count();
    let falling = bottom.iter().filter(|&&pct| pct <= -2.0).count();
    50 + (if rising >= 3 && inflow >= 4 {
        22
    } else if rising >= 1 && inflow >= 2 {
        10
    } else {
        0
    }) - (if falling >= 4 {
        22
    } else if falling >= 2 {
        10
    } else {
        0
    })
}
