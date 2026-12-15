use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::{
    io,
    sync::Mutex,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

/// 启动令牌可重新签发而且只允许兑换一次；内置登录失败指数退避限速（防爆破）。
pub(crate) struct ConsoleSessions {
    launch: Mutex<Option<String>>,
    bearer: String,
    remote_token: Option<String>,
    throttle: Mutex<AuthThrottle>,
}

#[derive(Default)]
struct AuthThrottle {
    failures: u32,
    blocked_until: Option<Instant>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum ExchangeResult<'a> {
    Ok(&'a str),
    Invalid,
    RateLimited { retry_after_secs: u64 },
}

impl ConsoleSessions {
    pub(crate) fn new(remote_token: Option<String>) -> io::Result<Self> {
        if let Some(ref secret) = remote_token
            && secret.len() < 24
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "远程访问令牌至少需要 24 位高熵字符",
            ));
        }
        Ok(Self {
            launch: Mutex::new(None),
            bearer: token()?,
            remote_token,
            throttle: Mutex::new(AuthThrottle::default()),
        })
    }

    pub(crate) fn issue_url(&self, origin: &str) -> io::Result<String> {
        let issued = token()?;
        let url = format!("{origin}/#session={issued}");
        self.launch
            .lock()
            .map_err(|_| io::Error::other("无法签发会话"))?
            .replace(issued);
        Ok(url)
    }

    pub(crate) fn exchange(&self, presented: &str) -> ExchangeResult<'_> {
        let now = Instant::now();
        {
            let guard = match self.throttle.lock() {
                Ok(g) => g,
                Err(_) => return ExchangeResult::Invalid,
            };
            if let Some(until) = guard.blocked_until
                && until > now
            {
                let retry_after_secs = (until - now).as_secs().max(1);
                return ExchangeResult::RateLimited { retry_after_secs };
            }
        }
        let accepted = {
            let mut launch = match self.launch.lock() {
                Ok(g) => g,
                Err(_) => return ExchangeResult::Invalid,
            };
            if launch
                .as_deref()
                .is_some_and(|expected| matches(presented, expected))
            {
                *launch = None;
                true
            } else {
                self.remote_token
                    .as_deref()
                    .is_some_and(|expected| matches(presented, expected))
            }
        };
        if let Ok(mut guard) = self.throttle.lock() {
            if accepted {
                guard.failures = 0;
                guard.blocked_until = None;
            } else {
                guard.failures = guard.failures.saturating_add(1);
                if guard.failures >= 3 {
                    let shift = (guard.failures - 3).min(6);
                    let secs = (1u64 << shift).min(60);
                    guard.blocked_until = Some(now + Duration::from_secs(secs));
                }
            }
        }
        if accepted {
            ExchangeResult::Ok(&self.bearer)
        } else {
            ExchangeResult::Invalid
        }
    }

    pub(crate) fn authorized(&self, authorization: Option<&str>) -> bool {
        authorization
            .and_then(|value| value.strip_prefix("Bearer "))
            .is_some_and(|value| {
                matches(value, &self.bearer)
                    || self
                        .remote_token
                        .as_deref()
                        .is_some_and(|remote| matches(value, remote))
            })
    }
}

pub(crate) fn matches(presented: &str, expected: &str) -> bool {
    presented.len() == expected.len() && bool::from(presented.as_bytes().ct_eq(expected.as_bytes()))
}

pub(crate) fn random_token_bytes() -> io::Result<[u8; 32]> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("无法生成随机密钥"))?;
    Ok(bytes)
}

pub(crate) fn token() -> io::Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(random_token_bytes()?))
}
