use crate::decimal_round as round;
use crate::exchange::DailyBar;
use crate::strategy::{Bollinger, Kalman, Regime, Rsrs};

pub(crate) fn mean(values: &[f64]) -> f64 {
    values.iter().sum::<f64>() / values.len() as f64
}

fn deviation(values: &[f64], avg: f64) -> f64 {
    (values.iter().map(|v| (v - avg).powi(2)).sum::<f64>() / values.len() as f64).sqrt()
}

pub(crate) fn sma(values: &[f64], days: usize) -> Option<f64> {
    let start = values.len().checked_sub(days)?;
    Some(round(mean(&values[start..]), 4))
}

pub(crate) fn bollinger(values: &[f64]) -> Option<Bollinger> {
    let tail = &values[values.len().checked_sub(20)?..];
    let base = tail[0];
    let offset = tail.iter().map(|v| v - base).sum::<f64>() / 20.0;
    let width = 2.0
        * (tail
            .iter()
            .map(|v| ((v - base) - offset).powi(2))
            .sum::<f64>()
            / 20.0)
            .sqrt();
    let percent = if width <= f64::EPSILON * (base + offset).abs() {
        0.5
    } else {
        0.5 + ((tail[19] - base) - offset) / (2.0 * width)
    };
    Some(Bollinger {
        percent_b: round(percent, 3),
    })
}

pub(crate) fn rsi6(values: &[f64]) -> Option<f64> {
    rsi(values, 6)
}

pub(crate) fn rsi(values: &[f64], period: usize) -> Option<f64> {
    if values.len() <= period {
        return None;
    }
    let mut changes = values.windows(2).map(|w| w[1] - w[0]);
    let (gains, losses) = changes
        .by_ref()
        .take(period)
        .fold((0.0, 0.0), |(gain, loss), diff| {
            (gain + diff.max(0.0), loss + (-diff).max(0.0))
        });
    let p = period as f64;
    let (gain, loss) = changes.fold((gains / p, losses / p), |(gain, loss), diff| {
        (
            (gain * (p - 1.0) + diff.max(0.0)) / p,
            (loss * (p - 1.0) + (-diff).max(0.0)) / p,
        )
    });
    Some(if loss == 0.0 {
        if gain == 0.0 { 50.0 } else { 100.0 }
    } else {
        round(100.0 - 100.0 / (1.0 + gain / loss), 2)
    })
}

pub(crate) fn atr(
    bars: impl IntoIterator<Item = impl std::borrow::Borrow<DailyBar>>,
) -> Option<f64> {
    let mut bars = bars.into_iter();
    let mut close = bars.next()?.borrow().close;
    let mut ranges = bars.map(|bar| {
        let bar = bar.borrow();
        let range = (bar.high - bar.low)
            .max((bar.high - close).abs())
            .max((bar.low - close).abs());
        close = bar.close;
        range
    });
    let mut sum = 0.0;
    for _ in 0..14 {
        sum += ranges.next()?;
    }
    Some(round(
        ranges.fold(sum / 14.0, |avg, range| (avg * 13.0 + range) / 14.0),
        4,
    ))
}

/// 一元回归先减去首观测，避免恒定小数造成虚假方差。
pub(crate) fn regression(xs: &[f64], ys: &[f64]) -> Option<(f64, f64, f64)> {
    let n = xs.len().min(ys.len());
    if n < 3 {
        return None;
    }
    let (x0, y0) = (xs[0], ys[0]);
    let mx = xs[..n].iter().map(|x| x - x0).sum::<f64>() / n as f64;
    let my = ys[..n].iter().map(|y| y - y0).sum::<f64>() / n as f64;
    let (mut xx, mut yy, mut xy) = (0.0, 0.0, 0.0);
    for (&x, &y) in xs.iter().zip(ys) {
        let (dx, dy) = ((x - x0) - mx, (y - y0) - my);
        xx += dx * dx;
        yy += dy * dy;
        xy += dx * dy;
    }
    if xx <= n as f64 * (f64::EPSILON * x0.abs().max(1.0)).powi(2) {
        return None;
    }
    if yy <= n as f64 * (f64::EPSILON * y0.abs().max(1.0)).powi(2) {
        return Some((y0 + my, 0.0, 0.0));
    }
    let beta = xy / xx;
    Some((
        y0 + my - beta * (x0 + mx),
        beta,
        (xy * xy / (xx * yy)).clamp(0.0, 1.0),
    ))
}

pub(crate) fn rsrs(bars: &[DailyBar]) -> Option<Rsrs> {
    Some(Rsrs {
        right_skew_score: round(rsrs_components(bars)?.right_skew, 3),
    })
}

pub(crate) struct RsrsComponents {
    pub beta: f64,
    pub r2: f64,
    pub z: f64,
    pub modified: f64,
    pub right_skew: f64,
}

/// 共用回归窗口。短线展示保留原始分量，绑定策略按显示精度读取右偏分。
pub(crate) fn rsrs_components(bars: &[DailyBar]) -> Option<RsrsComponents> {
    if bars.len() < 23 {
        return None;
    }
    let mut betas = Vec::new();
    let mut latest = None;
    for end in (18.max(bars.len().saturating_sub(59)))..=bars.len() {
        let tail = &bars[end - 18..end];
        let lows: Vec<_> = tail.iter().map(|bar| bar.low).collect();
        let highs: Vec<_> = tail.iter().map(|bar| bar.high).collect();
        latest = regression(&lows, &highs);
        if let Some((_, beta, _)) = latest {
            betas.push(beta);
        }
    }
    let (_, beta, r2) = latest?;
    if betas.len() < 5 {
        return None;
    }
    let avg = mean(&betas);
    let std = deviation(&betas, avg);
    let z = if std > 1e-8 { (beta - avg) / std } else { 0.0 };
    let modified = z * r2;
    Some(RsrsComponents {
        beta,
        r2,
        z,
        modified,
        right_skew: if beta > 0.0 {
            modified * beta
        } else {
            modified.min(0.0)
        },
    })
}

pub(crate) fn kalman(values: &[f64]) -> Option<Kalman> {
    let (_, velocity) = kalman_state(values)?;
    Some(Kalman {
        velocity_pct: round(velocity * 100.0, 3),
    })
}

/// 卡尔曼状态供日线策略与短线解释共用。
pub(crate) fn kalman_state(values: &[f64]) -> Option<(f64, f64)> {
    if values.len() < 10 {
        return None;
    }
    let (mut level, mut velocity) = (values[0].max(1e-6).ln(), 0.0);
    let (mut p00, mut p01, mut p10, mut p11) = (1.0, 0.0, 0.0, 1.0);
    for &price in &values[1..] {
        let predicted = level + velocity;
        let a = p00 + p01 + p10 + p11 + 1e-4;
        let b = p01 + p11;
        let c = p10 + p11;
        let d = p11 + 2.5e-5;
        let residual = price.max(1e-6).ln() - predicted;
        let k0 = a / (a + 8e-3);
        let k1 = c / (a + 8e-3);
        level = predicted + k0 * residual;
        velocity += k1 * residual;
        (p00, p01, p10, p11) = ((1.0 - k0) * a, (1.0 - k0) * b, c - k1 * a, d - k1 * b);
    }
    Some((level.exp(), velocity))
}

fn log_sum(values: [f64; 3]) -> f64 {
    let max = values.into_iter().fold(f64::NEG_INFINITY, f64::max);
    max + values
        .into_iter()
        .map(|v| (v - max).exp())
        .sum::<f64>()
        .max(1e-300)
        .ln()
}

fn log_gaussian(value: f64, avg: f64, std: f64) -> f64 {
    let std = std.max(1e-6);
    let z = (value - avg) / std;
    -0.5 * (2.0 * std::f64::consts::PI).ln() - std.ln() - 0.5 * z * z
}

/// 在对数空间对三个状态执行前向递推，避免极端行情下似然下溢。
pub(crate) fn regime(closes: &[f64]) -> Regime {
    regime_probabilities(closes).0
}

/// 保留 HMM 后验分布供短线页使用。
pub(crate) fn regime_probabilities(closes: &[f64]) -> (Regime, [f64; 3]) {
    if closes.len() < 25 {
        return (Regime::Range, [0.25, 0.5, 0.25]);
    }
    let returns: Vec<_> = closes
        .windows(2)
        .map(|w| (w[1].max(1e-6) / w[0].max(1e-6)).ln())
        .collect();
    let start = returns.len().saturating_sub(60);
    let tail = &returns[start..];
    let rms = (tail.iter().map(|v| v * v).sum::<f64>() / tail.len() as f64).sqrt();
    let vol = 0.005_f64.max(deviation(tail, mean(tail))).max(rms * 0.75);
    let scale = vol / 5.0_f64.sqrt();
    let emit = [
        (0.85 * scale, 0.85 * scale, vol, 0.50 * vol),
        (0.0, 0.52 * scale, 0.68 * vol, 0.34 * vol),
        (-0.95 * scale, 0.85 * scale, 1.35 * vol, 0.50 * vol),
    ];
    let transition = [
        [0.86_f64, 0.11, 0.03],
        [0.08, 0.84, 0.08],
        [0.03, 0.12, 0.85],
    ]
    .map(|row| row.map(f64::ln));
    let mut state = [0.33_f64.ln(), 0.34_f64.ln(), 0.33_f64.ln()];
    for i in start.max(5)..returns.len() {
        let window = &returns[i - 4..=i];
        let avg = mean(window);
        let observed_vol = deviation(window, avg);
        let next = std::array::from_fn(|j| {
            let (mean_ret, sd_ret, mean_vol, sd_vol) = emit[j];
            log_sum(std::array::from_fn(|k| state[k] + transition[k][j]))
                + (log_gaussian(avg, mean_ret, sd_ret)
                    + log_gaussian(observed_vol, mean_vol, sd_vol))
        });
        let norm = log_sum(next);
        state = next.map(|value| value - norm);
    }
    let regime = if state[2] > state[0].max(state[1]) {
        Regime::Downtrend
    } else if state[1] > state[0] {
        Regime::Range
    } else {
        Regime::TrendUp
    };
    (regime, state.map(f64::exp))
}
