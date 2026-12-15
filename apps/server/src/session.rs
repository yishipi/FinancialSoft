use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use std::{io, sync::Mutex};
use subtle::ConstantTimeEq;

/// 启动令牌可重新签发而且只允许兑换一次。会话随原生服务生命周期结束。
pub(crate) struct ConsoleSessions {
    launch: Mutex<Option<String>>,
    bearer: String,
}

impl ConsoleSessions {
    pub(crate) fn new() -> io::Result<Self> {
        Ok(Self {
            launch: Mutex::new(None),
            bearer: token()?,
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

    pub(crate) fn exchange(&self, presented: &str) -> Option<&str> {
        let mut launch = self.launch.lock().ok()?;
        if !matches(presented, launch.as_deref()?) {
            return None;
        }
        *launch = None;
        Some(&self.bearer)
    }

    pub(crate) fn authorized(&self, authorization: Option<&str>) -> bool {
        authorization
            .and_then(|value| value.strip_prefix("Bearer "))
            .is_some_and(|value| matches(value, &self.bearer))
    }
}

fn matches(presented: &str, expected: &str) -> bool {
    presented.len() == expected.len() && bool::from(presented.as_bytes().ct_eq(expected.as_bytes()))
}

fn token() -> io::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| io::Error::other("无法生成会话凭据"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}
