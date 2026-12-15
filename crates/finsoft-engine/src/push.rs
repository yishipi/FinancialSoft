use crate::summary::{SummaryMessage, SummarySignal, SummaryTransport};
use lettre::{
    AsyncSmtpTransport, AsyncTransport, Message, Tokio1Executor,
    message::{Mailbox, header},
    transport::smtp::{
        authentication::Credentials,
        client::{Tls, TlsParameters},
    },
};
use reqwest::{Client, Url, redirect::Policy};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::Duration;

/// 直接读取 Node 配置中 push 段的字段，密钥不参与日志或诊断格式化。
#[derive(Clone, Default, serde::Serialize, Deserialize)]
#[serde(default)]
pub struct PushSettings {
    pub bark: Bark,
    pub wxpusher: WxPusher,
    pub pushplus: PushPlus,
    pub serverchan: ServerChan,
}

#[derive(Clone, Default, serde::Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Bark {
    pub enabled: bool,
    pub device_key: String,
    pub server_url: String,
    pub sound: String,
    pub level: String,
}
#[derive(Clone, Default, serde::Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct WxPusher {
    pub enabled: bool,
    pub app_token: String,
    pub uids: String,
}
#[derive(Clone, Default, serde::Serialize, Deserialize)]
#[serde(default)]
pub struct PushPlus {
    pub enabled: bool,
    pub token: String,
}
#[derive(Clone, Default, serde::Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ServerChan {
    pub enabled: bool,
    pub send_key: String,
}

#[derive(Clone, Default, serde::Serialize, Deserialize)]
#[serde(default)]
pub struct SmtpSettings {
    pub enabled: bool,
    pub host: String,
    pub port: Option<u16>,
    pub secure: bool,
    pub user: String,
    pub pass: String,
    pub from: String,
    pub to: String,
}

/// Rust 通道聚合。SMTP 保留完整摘要，四个 HTTP 通道报告截断后的覆盖范围。
pub struct NotificationTransport {
    http: HttpPushTransport,
    smtp: SmtpSettings,
}

impl NotificationTransport {
    pub fn new(http: PushSettings, smtp: SmtpSettings) -> Result<Self, String> {
        Ok(Self {
            http: HttpPushTransport::new(http)?,
            smtp,
        })
    }

    pub fn enabled_channels(&self) -> Vec<&'static str> {
        let mut channels = self.http.settings.enabled_channels();
        if self.smtp.enabled {
            channels.insert(0, "smtp");
        }
        channels
    }

    /// 推送单条通用通知（用于通道连通性测试或信号补推）。
    pub async fn send_raw(&self, channel: &str, title: &str, body: &str) -> Result<(), String> {
        let body = if channel == "bark" {
            finsoft_ai::truncate_bark_body(body, 2800)
        } else {
            body.to_owned()
        };
        let notification = Notification {
            title: title.to_owned(),
            body,
            covered: Vec::new(),
        };
        if channel == "smtp" {
            send_smtp(&self.smtp, &notification).await
        } else {
            self.http.send_content(channel, &notification).await
        }
    }

    /// 推送每日盘后复盘简报：Bark 实施 ≤2800 UTF-8 字节安全截断，已送达通道自动跳过。
    pub async fn send_daily_review(
        &self,
        review_date: &str,
        title: &str,
        brief: &str,
        review_path: Option<&str>,
        delivered_channels: &[String],
    ) -> DailyReviewPushOutcome {
        let enabled = self.enabled_channels();
        if enabled.is_empty() {
            return DailyReviewPushOutcome {
                sent: false,
                already_delivered: false,
                channels: Vec::new(),
                failed: Vec::new(),
                error: "未启用任何推送通道".into(),
            };
        }
        let pending: Vec<&'static str> = enabled
            .into_iter()
            .filter(|ch| !delivered_channels.iter().any(|done| done == ch))
            .collect();
        if pending.is_empty() {
            return DailyReviewPushOutcome {
                sent: false,
                already_delivered: true,
                channels: Vec::new(),
                failed: Vec::new(),
                error: String::new(),
            };
        }
        let subject = if title.trim().is_empty() {
            format!("【A股脉搏】{review_date} AI 盘后复盘")
        } else {
            format!("【A股脉搏】{review_date} {}", title.trim())
        };
        let mut full_body = brief.trim().to_owned();
        if let Some(path) = review_path
            && !path.is_empty()
            && path.len() <= 240
        {
            full_body.push_str("\n\n本地归档：");
            full_body.push_str(path);
        }
        let mut delivered = Vec::new();
        let mut failed = Vec::new();
        let mut errors = Vec::new();
        for ch in pending {
            let body = if ch == "bark" {
                finsoft_ai::truncate_bark_body(brief.trim(), 2800)
            } else {
                full_body.clone()
            };
            match self.send_raw(ch, &subject, &body).await {
                Ok(()) => delivered.push(ch.to_owned()),
                Err(err) => {
                    failed.push(ch.to_owned());
                    errors.push(format!("{ch}: {err}"));
                }
            }
        }
        DailyReviewPushOutcome {
            sent: !delivered.is_empty(),
            already_delivered: false,
            channels: delivered,
            failed,
            error: errors.join("；"),
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyReviewPushOutcome {
    pub sent: bool,
    pub already_delivered: bool,
    pub channels: Vec<String>,
    pub failed: Vec<String>,
    pub error: String,
}

impl SummaryTransport for NotificationTransport {
    async fn send(
        &mut self,
        channel: &str,
        message: SummaryMessage<'_>,
    ) -> Result<Vec<String>, String> {
        if channel != "smtp" {
            return self.http.send(channel, message).await;
        }
        let notification = render(message, usize::MAX)?;
        send_smtp(&self.smtp, &notification).await?;
        Ok(notification.covered)
    }
}

async fn send_smtp(config: &SmtpSettings, notification: &Notification) -> Result<(), String> {
    if !config.enabled
        || config.host.trim().is_empty()
        || config.user.is_empty()
        || config.pass.is_empty()
    {
        return Err("SMTP 通道未启用或未完整配置".into());
    }
    let from = if config.from.is_empty() {
        &config.user
    } else {
        &config.from
    };
    let from = from.parse::<Mailbox>().map_err(|_| "SMTP 发件地址无效")?;
    let mut builder = Message::builder()
        .from(from)
        .subject(&notification.title)
        .header(header::ContentType::TEXT_PLAIN);
    let recipients = split_mailboxes(&config.to)?;
    for recipient in recipients {
        builder = builder.to(recipient);
    }
    let email = builder
        .body(notification.body.clone())
        .map_err(|_| "SMTP 邮件格式无效")?;
    let tls = TlsParameters::new(config.host.clone()).map_err(|_| "无法初始化 SMTP TLS")?;
    let tls = if config.secure {
        Tls::Wrapper(tls)
    } else {
        Tls::Opportunistic(tls)
    };
    let relay = AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous(&config.host)
        .port(config.port.unwrap_or(465))
        .tls(tls)
        .timeout(Some(Duration::from_secs(15)))
        .credentials(Credentials::new(config.user.clone(), config.pass.clone()))
        .build();
    tokio::time::timeout(Duration::from_secs(25), relay.send(email))
        .await
        .map_err(|_| "SMTP 推送超时")?
        .map_err(|_| "SMTP 服务未确认送达".to_string())?;
    Ok(())
}

fn split_mailboxes(input: &str) -> Result<Vec<Mailbox>, String> {
    // Mailboxes 支持带显示名的逗号分隔地址，与现有邮件配置一致。
    let recipients = input
        .parse::<lettre::message::Mailboxes>()
        .map_err(|_| "SMTP 收件地址无效")?
        .into_iter()
        .collect::<Vec<_>>();
    if recipients.is_empty() {
        return Err("SMTP 收件地址无效".into());
    }
    Ok(recipients)
}

impl PushSettings {
    /// 顺序与现有通知配置相同。
    pub fn enabled_channels(&self) -> Vec<&'static str> {
        [
            ("bark", self.bark.enabled),
            ("wxpusher", self.wxpusher.enabled),
            ("pushplus", self.pushplus.enabled),
            ("serverchan", self.serverchan.enabled),
        ]
        .into_iter()
        .filter_map(|(channel, enabled)| enabled.then_some(channel))
        .collect()
    }
}

/// 原生 HTTP 通道按 Node 的请求字段和成功码投递。转发及远端错误正文不进入软件日志。
pub struct HttpPushTransport {
    settings: PushSettings,
    client: Client,
    endpoints: ProviderEndpoints,
}

struct ProviderEndpoints {
    wxpusher: Url,
    pushplus: Url,
    serverchan: Url,
}

impl ProviderEndpoints {
    fn standard() -> Self {
        Self {
            wxpusher: Url::parse("https://wxpusher.zjiecode.com/api/send/message").unwrap(),
            pushplus: Url::parse("https://www.pushplus.plus/send").unwrap(),
            serverchan: Url::parse("https://sctapi.ftqq.com/").unwrap(),
        }
    }
}

impl HttpPushTransport {
    pub fn new(settings: PushSettings) -> Result<Self, String> {
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(12))
            .build()
            .map_err(|_| "无法初始化 HTTP 推送客户端".to_string())?;
        Ok(Self {
            settings,
            client,
            endpoints: ProviderEndpoints::standard(),
        })
    }

    async fn send_content(&self, channel: &str, content: &Notification) -> Result<(), String> {
        let (endpoint, payload, success) = self.request(channel, content)?;
        let mut response = self
            .client
            .post(endpoint)
            .header("Content-Type", "application/json; charset=utf-8")
            .body(payload.to_string())
            .send()
            .await
            .map_err(|error| {
                if error.is_timeout() {
                    "推送请求超时"
                } else {
                    "无法连接推送服务"
                }
                .to_string()
            })?;
        let status = response.status();
        if !status.is_success() {
            return Err(format!("推送服务返回 HTTP {}", status.as_u16()));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "无法读取推送回执")? {
            if bytes.len() + chunk.len() > 64 * 1024 {
                return Err("推送回执超过大小限制".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        let reply: Value = serde_json::from_slice(&bytes).map_err(|_| "推送回执不是有效 JSON")?;
        if reply["code"].as_i64() != Some(success)
            || (channel == "wxpusher" && reply["success"] != true)
        {
            return Err("推送服务拒绝了该消息".into());
        }
        Ok(())
    }

    fn request(&self, channel: &str, content: &Notification) -> Result<(Url, Value, i64), String> {
        let title = &content.title;
        let body = &content.body;
        Ok(match channel {
            "bark" if self.settings.bark.enabled && !self.settings.bark.device_key.is_empty() => {
                let config = &self.settings.bark;
                let base = if config.server_url.is_empty() {
                    "https://api.day.app"
                } else {
                    &config.server_url
                };
                let mut url = Url::parse(base).map_err(|_| "Bark 服务地址无效")?;
                if !matches!(url.scheme(), "http" | "https")
                    || url.host_str().is_none()
                    || !url.username().is_empty()
                    || url.password().is_some()
                    || url.query().is_some()
                    || url.fragment().is_some()
                {
                    return Err("Bark 服务地址无效".into());
                }
                url.path_segments_mut()
                    .map_err(|_| "Bark 服务地址无效")?
                    .pop_if_empty()
                    .push("push");
                let sound = if config.sound.is_empty() {
                    "bell"
                } else {
                    &config.sound
                };
                let level = if config.level.is_empty() {
                    "timeSensitive"
                } else {
                    &config.level
                };
                (
                    url,
                    json!({"device_key":config.device_key,"title":title,"body":body,"group":"A股脉搏","sound":sound,"level":level}),
                    200,
                )
            }
            "wxpusher"
                if self.settings.wxpusher.enabled
                    && !self.settings.wxpusher.app_token.is_empty() =>
            {
                let config = &self.settings.wxpusher;
                let uids: Vec<_> = config
                    .uids
                    .split(|ch: char| ch.is_whitespace() || matches!(ch, ',' | ';' | '，' | '；'))
                    .filter(|value| !value.is_empty())
                    .collect();
                if uids.is_empty() {
                    return Err("未填写有效的 WxPusher UID".into());
                }
                let summary: String = title.chars().take(96).collect();
                (
                    self.endpoints.wxpusher.clone(),
                    json!({"appToken":config.app_token,"summary":summary,"content":format!("{title}\n\n{body}"),"contentType":1,"uids":uids}),
                    1000,
                )
            }
            "pushplus"
                if self.settings.pushplus.enabled && !self.settings.pushplus.token.is_empty() =>
            {
                (
                    self.endpoints.pushplus.clone(),
                    json!({"token":self.settings.pushplus.token,"title":title,"content":html_text(body),"template":"html","channel":"wechat"}),
                    200,
                )
            }
            "serverchan"
                if self.settings.serverchan.enabled
                    && !self.settings.serverchan.send_key.is_empty() =>
            {
                let mut url = self.endpoints.serverchan.clone();
                let path = format!("{}.send", self.settings.serverchan.send_key);
                url.path_segments_mut()
                    .map_err(|_| "Server酱地址无效")?
                    .pop_if_empty()
                    .push(&path);
                (url, json!({"title":title,"desp":body}), 0)
            }
            _ => return Err("推送通道未启用或未配置".into()),
        })
    }
}

impl SummaryTransport for HttpPushTransport {
    async fn send(
        &mut self,
        channel: &str,
        message: SummaryMessage<'_>,
    ) -> Result<Vec<String>, String> {
        let notification = render(message, 8)?;
        self.send_content(channel, &notification).await?;
        Ok(notification.covered)
    }
}

struct Notification {
    title: String,
    body: String,
    covered: Vec<String>,
}

fn render(message: SummaryMessage<'_>, limit: usize) -> Result<Notification, String> {
    match message {
        SummaryMessage::Exit(signal) => Ok(Notification {
            title: "【A股脉搏】吊灯保护退出".into(),
            body: signal_line(signal),
            covered: vec![signal.version.id.clone()],
        }),
        SummaryMessage::Digest { label, batch } => {
            let market = batch.market.as_ref().ok_or("暂无可核验的大盘快照")?;
            let main = &market["signal"];
            let score = main["score"].as_u64().ok_or("大盘评分无效")?;
            let title = format!("【A股脉搏】{label} · 大盘 {score}分");
            let mut lines = vec![main["summary"].as_str().unwrap_or("大盘已核验").to_owned()];
            let mut ranked = batch.signals.iter().collect::<Vec<_>>();
            ranked.sort_by_key(|signal| !signal.independent_exit());
            let mut covered = Vec::new();
            for signal in ranked.into_iter().take(limit) {
                lines.push(signal_line(signal));
                covered.push(signal.version.id.clone());
            }
            if !batch.radar.is_empty() {
                lines.push("--- 主线轮动 Top 3 ---".into());
                for item in batch.radar.iter().take(3) {
                    lines.push(format!(
                        "★ {}({}) {:+.2}% | {} | RSRS {}",
                        item["name"].as_str().unwrap_or_default(),
                        item["code"].as_str().unwrap_or_default(),
                        item["pctChange"].as_f64().unwrap_or_default(),
                        item["regimeLabel"].as_str().unwrap_or_default(),
                        item["rsrs"]
                            .as_f64()
                            .map_or("--".into(), |value| value.to_string())
                    ));
                }
            }
            Ok(Notification {
                title,
                body: lines.join("\n"),
                covered,
            })
        }
    }
}

fn signal_line(signal: &SummarySignal) -> String {
    let row = &signal.signal;
    let price = row["price"]
        .as_f64()
        .map_or("--".into(), |value| value.to_string());
    let change = row["pctChange"]
        .as_f64()
        .map_or("--".into(), |value| format!("{value:+.2}%"));
    format!(
        "• {}: {price} ({change}) {}分 [{}]",
        row["targetName"].as_str().unwrap_or_default(),
        row["score"].as_u64().unwrap_or_default(),
        row["actionLabel"].as_str().unwrap_or_default()
    )
}

fn html_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
        .replace('\n', "<br>")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::summary::{SummaryBatch, SummarySignal};
    use finsoft_storage::SnapshotVersion;
    use std::{
        io::{BufRead, BufReader, Read, Write},
        net::TcpListener,
        thread,
    };

    #[test]
    fn digest_reports_only_the_signals_actually_rendered_by_the_channel() {
        let signals=(0..10).map(|i| {
            let exit=i>=8;
            let id=format!("signal-{i}");
            SummarySignal{version:SnapshotVersion{id:id.clone(),captured_at:"2026-12-15T07:06:00Z".into()},
                signal:json!({"targetName":id,"price":10.0,"pctChange":1.0,"score":70,"actionLabel":"测试",
                    "action":if exit{"sell"}else{"hold"}}).as_object().unwrap().clone(),
                levels:if exit{json!({"decisionBasis":"chandelier_exit"})}else{json!({})}}
        }).collect();
        let batch = SummaryBatch {
            market: Some(json!({"signal":{"score":55,"summary":"大盘信息"}})),
            signals,
            radar: vec![],
        };
        let short = render(
            SummaryMessage::Digest {
                label: "摘要",
                batch: &batch,
            },
            8,
        )
        .unwrap();
        assert_eq!(&short.covered[..2], ["signal-8", "signal-9"]);
        assert_eq!(short.covered.len(), 8);
        assert!(!short.body.contains("signal-7"));
        let mail = render(
            SummaryMessage::Digest {
                label: "摘要",
                batch: &batch,
            },
            usize::MAX,
        )
        .unwrap();
        assert_eq!(mail.covered.len(), 10);
        assert!(mail.body.contains("signal-7"));
    }

    #[tokio::test]
    async fn smtp_submits_message_to_loopback_and_requires_server_acceptance() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let received = thread::spawn(move || {
            let (mut writer, _) = listener.accept().unwrap();
            writer
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(writer.try_clone().unwrap());
            writer.write_all(b"220 local.test ESMTP\r\n").unwrap();
            let mut contents = String::new();
            let mut commands = Vec::new();
            loop {
                let mut line = String::new();
                assert!(reader.read_line(&mut line).unwrap() > 0);
                let command = line.trim_end();
                commands.push(
                    command
                        .split_whitespace()
                        .next()
                        .unwrap_or_default()
                        .to_string(),
                );
                let response = if command.starts_with("EHLO ") {
                    "250-local.test\r\n250 AUTH PLAIN\r\n"
                } else if command.starts_with("AUTH PLAIN ") {
                    "235 Authentication successful\r\n"
                } else if command.starts_with("MAIL FROM:") || command.starts_with("RCPT TO:") {
                    "250 OK\r\n"
                } else if command == "DATA" {
                    writer
                        .write_all(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                        .unwrap();
                    loop {
                        line.clear();
                        assert!(reader.read_line(&mut line).unwrap() > 0);
                        if line == ".\r\n" {
                            break;
                        }
                        contents.push_str(&line);
                    }
                    "250 Message accepted\r\n"
                } else if command == "QUIT" {
                    writer.write_all(b"221 Bye\r\n").unwrap();
                    break;
                } else {
                    panic!("Unexpected SMTP command {command}");
                };
                writer.write_all(response.as_bytes()).unwrap();
            }
            (commands, contents)
        });
        let smtp = SmtpSettings {
            enabled: true,
            host: "127.0.0.1".into(),
            port: Some(port),
            user: "test@example.invalid".into(),
            pass: "test-only".into(),
            to: "alice@example.invalid,bob@example.invalid".into(),
            ..SmtpSettings::default()
        };
        let notification = Notification {
            title: "Test delivery".into(),
            body: "This message is only for the local test.".into(),
            covered: Vec::new(),
        };
        send_smtp(&smtp, &notification).await.unwrap();
        let (commands, contents) = received.join().unwrap();
        assert_eq!(
            commands,
            ["EHLO", "AUTH", "MAIL", "RCPT", "RCPT", "DATA", "QUIT"]
        );
        assert!(contents.contains("Test delivery"));
        assert!(contents.contains("only for the local test"));
    }

    #[tokio::test]
    async fn four_provider_wires_use_real_loopback_http_and_reject_unsuccessful_receipts() {
        let cases = [
            ("/bark/push", json!({"code":200})),
            ("/wx", json!({"success":true,"code":1000})),
            ("/plus", json!({"code":200})),
            ("/secret%2Fkey.send", json!({"code":0})),
            ("/plus", json!({"code":400,"message":"token-dummy"})),
        ];
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let captured = thread::spawn(move || {
            let mut bodies = Vec::new();
            for (path, response) in cases {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut reader = BufReader::new(&socket);
                let mut line = String::new();
                reader.read_line(&mut line).unwrap();
                assert!(line.starts_with(&format!("POST {path} ")), "{line}");
                let mut length = 0;
                loop {
                    line.clear();
                    assert!(reader.read_line(&mut line).unwrap() > 0);
                    if line == "\r\n" {
                        break;
                    }
                    if let Some((key, value)) = line.split_once(':') {
                        if key.eq_ignore_ascii_case("content-length") {
                            length = value.trim().parse::<usize>().unwrap();
                        }
                    }
                }
                let mut bytes = vec![0; length];
                reader.read_exact(&mut bytes).unwrap();
                bodies.push(serde_json::from_slice::<Value>(&bytes).unwrap());
                let body = response.to_string();
                write!(socket,"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len()).unwrap();
            }
            bodies
        });
        let settings:PushSettings=serde_json::from_value(json!({
            "bark":{"enabled":true,"deviceKey":"test","serverUrl":format!("{base}/bark/")},
            "wxpusher":{"enabled":true,"appToken":"test","uids":"one；two"},
            "pushplus":{"enabled":true,"token":"token-dummy"},"serverchan":{"enabled":true,"sendKey":"secret/key"}
        })).unwrap();
        let mut sender = HttpPushTransport::new(settings).unwrap();
        sender.endpoints = ProviderEndpoints {
            wxpusher: Url::parse(&format!("{base}/wx")).unwrap(),
            pushplus: Url::parse(&format!("{base}/plus")).unwrap(),
            serverchan: Url::parse(&base).unwrap(),
        };
        let message = Notification {
            title: "本地测试".into(),
            body: "<信号>\n测试".into(),
            covered: vec![],
        };
        for channel in sender.settings.enabled_channels() {
            sender.send_content(channel, &message).await.unwrap();
        }
        let refused = sender.send_content("pushplus", &message).await.unwrap_err();
        assert_eq!(refused, "推送服务拒绝了该消息");
        let bodies = captured.join().unwrap();
        assert_eq!(bodies[0]["device_key"], "test");
        assert_eq!(bodies[0]["level"], "timeSensitive");
        assert_eq!(bodies[1]["uids"], json!(["one", "two"]));
        assert_eq!(bodies[2]["content"], "&lt;信号&gt;<br>测试");
        assert_eq!(bodies[3]["desp"], message.body);
    }
}
