use finsoft_core::exchange::{Kind, Symbol};
use serde::Serialize;
use std::{error::Error, fmt, str::FromStr};
use unicode_normalization::UnicodeNormalization;

/// 区分沪深同号的指数和证券，市场身份参与每次请求与响应校验。
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
pub enum Market {
    SH,
    SZ,
    BJ,
}

impl Market {
    fn parse(value: &str) -> Option<Self> {
        match value {
            "SH" => Some(Self::SH),
            "SZ" => Some(Self::SZ),
            "BJ" => Some(Self::BJ),
            _ => None,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::SH => "SH",
            Self::SZ => "SZ",
            Self::BJ => "BJ",
        }
    }

    pub fn eastmoney_id(self) -> u8 {
        u8::from(self == Self::SH)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Instrument {
    market: Market,
    code: String,
    kind: &'static str,
}

#[derive(Debug, Clone, Copy)]
pub struct InvalidInstrument;

impl fmt::Display for InvalidInstrument {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("请提供含市场的沪深北股票、沪深 ETF 或指数代码，例如 SH600519")
    }
}
impl Error for InvalidInstrument {}

impl FromStr for Instrument {
    type Err = InvalidInstrument;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        let canonical = value.trim().to_ascii_uppercase();
        if !canonical.is_ascii() {
            return Err(InvalidInstrument);
        }
        let code_market = if let Some(rest) = canonical.strip_prefix("CN.") {
            rest.split_once('.')
                .and_then(|(market, code)| Some((Market::parse(market)?, code)))
        } else if let Some((prefix, code)) = canonical
            .split_once('.')
            .filter(|(prefix, _)| matches!(*prefix, "0" | "1"))
        {
            let market = if prefix == "1" {
                Market::SH
            } else if beijing(code) {
                Market::BJ
            } else {
                Market::SZ
            };
            Some((market, code))
        } else if let Some(market) = canonical.get(..2).and_then(Market::parse) {
            Some((
                market,
                canonical[2..].trim_start_matches(['.', '-', '_', ':']),
            ))
        } else {
            let offset = canonical.len().checked_sub(2).ok_or(InvalidInstrument)?;
            Market::parse(&canonical[offset..]).map(|market| {
                (
                    market,
                    canonical[..offset].trim_end_matches(['.', '-', '_', ':']),
                )
            })
        };
        let (market, code) = code_market.ok_or(InvalidInstrument)?;
        if code.len() != 6 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(InvalidInstrument);
        }
        let kind = classify(market, code).ok_or(InvalidInstrument)?;
        Ok(Self {
            market,
            code: code.into(),
            kind,
        })
    }
}

impl Instrument {
    pub fn market(&self) -> Market {
        self.market
    }
    pub fn code(&self) -> &str {
        &self.code
    }
    pub fn kind(&self) -> Kind {
        match self.kind {
            "index" => Kind::Index,
            "etf" => Kind::Etf,
            _ => Kind::Stock,
        }
    }
    pub fn provider_code(&self) -> String {
        format!("{}{}", self.market.name().to_ascii_lowercase(), self.code)
    }
    pub fn secid(&self) -> String {
        format!("{}.{}", self.market.eastmoney_id(), self.code)
    }
    pub fn thscode(&self) -> String {
        format!("{}.{}", self.code, self.market.name())
    }

    /// 自选交易资格允许沪深北股票与沪深 ETF，并以最新简称排除 ST 及退市股票。
    pub fn tradable_as(&self, kind: Kind, name: &str) -> bool {
        kind != Kind::Index
            && self.kind() == kind
            && self.trade_supported()
            && !self.restricted(name)
    }
    pub fn exchange_symbol(&self) -> Symbol {
        Symbol {
            market: self.market.name().into(),
            code: self.code.clone(),
            kind: self.kind(),
        }
    }

    /// 受限名称保留用于诊断，不能触发正常交易建议。
    pub(crate) fn restricted(&self, name: &str) -> bool {
        if self.kind() != Kind::Stock {
            return false;
        }
        let normalized: String = name
            .nfkc()
            .filter(|c| !c.is_whitespace())
            .collect::<String>()
            .to_ascii_uppercase();
        let mut prefix = normalized.as_str();
        while let Some(rest) = prefix
            .strip_prefix("XD")
            .or_else(|| prefix.strip_prefix("XR"))
            .or_else(|| prefix.strip_prefix("DR"))
        {
            prefix = rest;
        }
        ["ST", "*ST", "SST", "S*ST"]
            .iter()
            .any(|code| prefix.starts_with(code))
            || normalized.contains("退市")
            || normalized.ends_with('退')
    }

    pub(crate) fn trade_supported(&self) -> bool {
        match (self.market, self.kind()) {
            (_, Kind::Index | Kind::Etf) => true,
            (Market::BJ, Kind::Stock) => self.code.starts_with("920"),
            (Market::SH, Kind::Stock) => !self.code.starts_with("689"),
            _ => true,
        }
    }
}

fn beijing(code: &str) -> bool {
    code.starts_with('4') || code.starts_with('8') || code.starts_with("92")
}

fn classify(market: Market, code: &str) -> Option<&'static str> {
    let prefix = &code[..3];
    match market {
        Market::SH if prefix == "000" => Some("index"),
        Market::SZ if prefix == "399" => Some("index"),
        Market::SH
            if matches!(
                prefix,
                "510"
                    | "511"
                    | "512"
                    | "513"
                    | "515"
                    | "516"
                    | "517"
                    | "518"
                    | "526"
                    | "530"
                    | "551"
                    | "560"
                    | "561"
                    | "562"
                    | "563"
                    | "565"
                    | "566"
                    | "567"
                    | "581"
                    | "587"
                    | "588"
                    | "589"
            ) || code.starts_with("520") && code.as_bytes()[3] >= b'5' =>
        {
            Some("etf")
        }
        Market::SZ if matches!(prefix, "158" | "159") && code != "159900" => Some("etf"),
        Market::SH if matches!(prefix, "600" | "601" | "603" | "605" | "688" | "689") => {
            Some("stock")
        }
        Market::SZ if matches!(prefix, "000" | "001" | "002" | "003" | "300" | "301") => {
            Some("stock")
        }
        Market::BJ if beijing(code) => Some("stock"),
        _ => None,
    }
}
