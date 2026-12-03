//! The HTTP adapter to the user's zele-domain-mail Worker (docs/imap-gateway.md). One `Worker` per logged-in
//! session: its client only ever connects to the addresses vetted at login, never follows redirects and sends the
//! session's credential on every call.

use crate::net;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, FixedOffset};
use reqwest::{
    RequestBuilder, Response, StatusCode,
    header::{AUTHORIZATION, CONTENT_LENGTH, HeaderValue, RETRY_AFTER},
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use std::{fmt, sync::Arc, time::Duration};
use zeroize::Zeroizing;

pub const MAX_MESSAGE_BYTES: u64 = 25 << 20;
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// Message bytes up and down, at 25 MiB.
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How often an idempotent call is retried after 429, and the longest retry-after we wait for.
const RATE_LIMIT_RETRIES: u32 = 2;
const MAX_RETRY_WAIT: Duration = Duration::from_secs(10);
const ERROR_BODY_LIMIT: usize = 16 << 10;
/// A selected folder larger than this is refused rather than held in memory.
pub const MAX_FOLDER_MESSAGES: usize = 100_000;
/// Most uids the Worker takes in one call of each op.
const FLAGS_BATCH: usize = 5000;
const MOVE_BATCH: usize = 100;
const EXPUNGE_BATCH: usize = 1000;
const APP_PASSWORD_CHARS: usize = 32;
const MAX_ADDRESS_LEN: usize = 254;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Serialize, Deserialize, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum FolderName {
    Inbox,
    Sent,
    Drafts,
    Archive,
    Trash,
}

impl FolderName {
    pub const ALL: [FolderName; 5] = [Self::Inbox, Self::Sent, Self::Drafts, Self::Archive, Self::Trash];

    pub fn api(self) -> &'static str {
        match self {
            Self::Inbox => "inbox",
            Self::Sent => "sent",
            Self::Drafts => "drafts",
            Self::Archive => "archive",
            Self::Trash => "trash",
        }
    }
    pub fn imap(self) -> &'static str {
        match self {
            Self::Inbox => "INBOX",
            Self::Sent => "Sent",
            Self::Drafts => "Drafts",
            Self::Archive => "Archive",
            Self::Trash => "Trash",
        }
    }
    pub fn special_use(self) -> Option<&'static str> {
        match self {
            Self::Inbox => None,
            Self::Sent => Some("\\Sent"),
            Self::Drafts => Some("\\Drafts"),
            Self::Archive => Some("\\Archive"),
            Self::Trash => Some("\\Trash"),
        }
    }
    /// IMAP names compare without case: INBOX must (RFC 3501 5.1), and the others have no siblings to clash with.
    pub fn from_imap(name: &[u8]) -> Option<Self> {
        Self::ALL
            .into_iter()
            .find(|f| f.imap().as_bytes().eq_ignore_ascii_case(name))
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub name: FolderName,
    pub uid_validity: u32,
    pub uid_next: u32,
    pub highest_modseq: u64,
    pub total: u32,
    pub unseen: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Entry {
    pub uid: u32,
    pub key: String,
    pub size: u64,
    pub date: DateTime<FixedOffset>,
    pub flags: Vec<String>,
    pub modseq: u64,
}

impl Entry {
    pub fn has(&self, flag: &str) -> bool {
        self.flags.iter().any(|f| f.eq_ignore_ascii_case(flag))
    }
}

#[derive(Deserialize)]
pub struct Folders {
    pub address: String,
    pub folders: Vec<Folder>,
}

#[derive(Deserialize)]
struct SnapshotPage {
    folder: Folder,
    changed: Vec<Entry>,
    gone: Vec<u32>,
    more: bool,
}

/// Every page of one snapshot call. `folder` is from the first page: its highestModseq is the next `since`, so a
/// change landing between pages is fetched again next time instead of skipped.
pub struct Snapshot {
    pub folder: Folder,
    pub changed: Vec<Entry>,
    pub gone: Vec<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Transferred {
    pub uid_validity: u32,
    pub pairs: Vec<(u32, u32)>,
}

#[derive(Deserialize)]
struct Expunged {
    gone: Vec<u32>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Appended {
    pub uid: u32,
    pub uid_validity: u32,
}

#[derive(Deserialize)]
pub struct Submitted {
    pub accepted: Vec<String>,
    pub rejected: Vec<String>,
    pub message: Option<String>,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FlagMode {
    Add,
    Remove,
    Replace,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkerError {
    /// The Worker (or Cloudflare in front of it) answered with an error status. `code` is empty when the body was not
    /// the contract's ApiError, for example a Cloudflare edge error page.
    Refused { status: u16, code: String, message: String },
    /// No answer. `connect`: the connection was never made, so the request can't have reached the Worker.
    Transport { connect: bool, detail: String },
    /// A success status with a body that doesn't match the contract.
    BadResponse(String),
    /// The login's domain is not usable, doesn't resolve, or resolves to an address the gateway must not call.
    Unreachable(net::Unreachable),
}

impl fmt::Display for WorkerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused { status, code, .. } => write!(f, "worker refused: {status} {code}"),
            Self::Transport { connect, detail } => write!(f, "transport (connect={connect}): {detail}"),
            Self::BadResponse(d) => write!(f, "bad response: {d}"),
            Self::Unreachable(why) => write!(f, "worker host not called: {why:?}"),
        }
    }
}

impl WorkerError {
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Refused { status, .. } => Some(*status),
            _ => None,
        }
    }
    pub fn is_unauthorized(&self) -> bool {
        self.status() == Some(401)
    }
    /// The log reason when this error means the login itself is refused; None when the Worker is only unavailable.
    pub fn login_refusal(&self) -> Option<&'static str> {
        match self {
            Self::Unreachable(net::Unreachable::BadAddress) => Some("bad_address"),
            Self::Unreachable(net::Unreachable::DnsFailed) => Some("dns_failed"),
            Self::Unreachable(net::Unreachable::AddressRefused) => Some("address_refused"),
            _ if self.is_unauthorized() => Some("unauthorized"),
            _ => None,
        }
    }
    pub fn transport(e: reqwest::Error) -> Self {
        // Only the message: reqwest errors carry the URL, and that is fine, but never a header.
        Self::Transport {
            connect: e.is_connect(),
            detail: e.without_url().to_string(),
        }
    }
}

/// Why a login name or password was refused before any Worker call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BadLogin {
    Address,
    PasswordFormat,
}

impl BadLogin {
    pub fn reason(self) -> &'static str {
        match self {
            Self::Address => "bad_address",
            Self::PasswordFormat => "bad_password_format",
        }
    }
}

/// A login: the full address and an app password, normalized the way the Worker reads them.
pub struct Credentials {
    pub address: String,
    password: Zeroizing<String>,
}

impl Credentials {
    /// Refuses an address or app password that can't be valid, so no Worker call is made for them.
    pub fn parse(user: &[u8], password: &[u8]) -> Result<Self, BadLogin> {
        let address = std::str::from_utf8(user)
            .map_err(|_| BadLogin::Address)?
            .trim()
            .to_ascii_lowercase();
        let valid_address = address.len() <= MAX_ADDRESS_LEN
            && address.contains('@')
            && !address.bytes().any(|b| b == b':' || b <= b' ' || b == 0x7f);
        if !valid_address {
            return Err(BadLogin::Address);
        }
        let password: Zeroizing<String> = Zeroizing::new(
            std::str::from_utf8(password)
                .map_err(|_| BadLogin::PasswordFormat)?
                .chars()
                .filter(|c| *c != '-' && *c != ' ')
                .map(|c| c.to_ascii_lowercase())
                .collect(),
        );
        let base32 = |c: char| c.is_ascii_lowercase() || ('2'..='7').contains(&c);
        if password.len() != APP_PASSWORD_CHARS || !password.chars().all(base32) {
            return Err(BadLogin::PasswordFormat);
        }
        Ok(Self { address, password })
    }

    pub fn domain(&self) -> &str {
        self.address.rsplit_once('@').map_or("", |(_, d)| d)
    }

    fn basic(&self) -> Option<HeaderValue> {
        let raw = Zeroizing::new(format!("{}:{}", self.address, self.password.as_str()));
        let encoded = Zeroizing::new(format!("Basic {}", STANDARD.encode(raw.as_bytes())));
        let mut value = HeaderValue::from_str(&encoded).ok()?;
        value.set_sensitive(true);
        Some(value)
    }
}

/// Builds a session's Worker client. `fixed` is the local-test override (ZELE_WORKER_URL): one base URL for every login.
#[derive(Clone)]
pub struct Connector {
    fixed: Option<String>,
    tls: Arc<rustls::ClientConfig>,
}

impl Connector {
    pub fn new(fixed: Option<String>) -> anyhow::Result<Self> {
        let roots = rustls::RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let mut tls = rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
        tls.alpn_protocols = vec![b"h2".to_vec(), b"http/1.1".to_vec()];
        Ok(Self {
            fixed: fixed.map(|u| u.trim_end_matches('/').to_owned()),
            tls: Arc::new(tls),
        })
    }

    pub async fn connect(&self, credentials: &Credentials) -> Result<Worker, WorkerError> {
        let builder = reqwest::Client::builder()
            .use_preconfigured_tls((*self.tls).clone())
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .user_agent(concat!("zele-gateway/", env!("CARGO_PKG_VERSION")));
        let (builder, base) = match &self.fixed {
            Some(url) => (builder, url.clone()),
            None => {
                const HTTPS_PORT: u16 = 443;
                let host = net::worker_host(&credentials.address)
                    .ok_or(WorkerError::Unreachable(net::Unreachable::BadAddress))?;
                let addrs = net::resolve_public(&host, HTTPS_PORT)
                    .await
                    .map_err(WorkerError::Unreachable)?;
                (
                    builder.https_only(true).resolve_to_addrs(&host, &addrs),
                    format!("https://{host}"),
                )
            }
        };
        let http = builder.build().map_err(|e| WorkerError::Transport {
            connect: true,
            detail: e.to_string(),
        })?;
        let auth = credentials
            .basic()
            .ok_or(WorkerError::Unreachable(net::Unreachable::BadAddress))?;
        Ok(Worker { http, base, auth })
    }
}

pub struct Worker {
    http: reqwest::Client,
    base: String,
    auth: HeaderValue,
}

impl Worker {
    /// Sends a request; a 429 is retried after its retry-after when the call is idempotent.
    async fn send(&self, idempotent: bool, build: impl Fn() -> RequestBuilder) -> Result<Response, WorkerError> {
        let mut retries = 0;
        loop {
            let resp = build()
                .header(AUTHORIZATION, self.auth.clone())
                .send()
                .await
                .map_err(WorkerError::transport)?;
            if resp.status().is_success() {
                return Ok(resp);
            }
            if resp.status() == StatusCode::TOO_MANY_REQUESTS && idempotent && retries < RATE_LIMIT_RETRIES {
                let wait = retry_after(resp.headers().get(RETRY_AFTER));
                if wait <= MAX_RETRY_WAIT {
                    tokio::time::sleep(wait).await;
                    retries += 1;
                    continue;
                }
            }
            return Err(refusal(resp).await);
        }
    }

    async fn rpc<T: DeserializeOwned>(&self, body: serde_json::Value, idempotent: bool) -> Result<T, WorkerError> {
        let url = format!("{}/rpc", self.base);
        let resp = self
            .send(idempotent, || self.http.post(&url).timeout(RPC_TIMEOUT).json(&body))
            .await?;
        resp.json()
            .await
            .map_err(|e| WorkerError::BadResponse(e.without_url().to_string()))
    }

    /// Also the login check: 401 means a wrong address or password.
    pub async fn folders(&self) -> Result<Folders, WorkerError> {
        self.rpc(json!({ "op": "folders" }), true).await
    }

    pub async fn snapshot(&self, folder: FolderName, since: u64) -> Result<Snapshot, WorkerError> {
        let mut after: Option<u32> = None;
        let mut first: Option<Folder> = None;
        let mut changed = Vec::new();
        let mut gone = Vec::new();
        loop {
            let mut body = json!({ "op": "snapshot", "folder": folder, "since": since });
            if let Some(after) = after {
                body["after"] = json!(after);
            }
            let page: SnapshotPage = self.rpc(body, true).await?;
            let last = page.changed.last().map(|e| e.uid);
            first.get_or_insert(page.folder);
            changed.extend(page.changed);
            gone.extend(page.gone);
            if changed.len() > MAX_FOLDER_MESSAGES {
                return Err(WorkerError::BadResponse("folder too large".into()));
            }
            if !page.more {
                break;
            }
            // `more` with no entries would loop forever.
            let Some(last) = last else {
                return Err(WorkerError::BadResponse(
                    "snapshot page with more and no entries".into(),
                ));
            };
            after = Some(last);
        }
        let folder = first.ok_or_else(|| WorkerError::BadResponse("empty snapshot".into()))?;
        Ok(Snapshot { folder, changed, gone })
    }

    /// In batches; a failure leaves the earlier batches applied, which the next snapshot shows.
    pub async fn set_flags(
        &self,
        folder: FolderName,
        uids: &[u32],
        mode: FlagMode,
        flags: &[String],
    ) -> Result<(), WorkerError> {
        for batch in uids.chunks(FLAGS_BATCH) {
            let body = json!({ "op": "flags", "folder": folder, "uids": batch, "mode": mode, "flags": flags });
            self.rpc::<serde_json::Value>(body, true).await?;
        }
        Ok(())
    }

    /// MOVE, or COPY with `copy`, in batches. Never retried: a repeated copy would duplicate messages. On a failure
    /// the batches done so far come back with the error, so the session can report what moved.
    pub async fn transfer(
        &self,
        folder: FolderName,
        to: FolderName,
        uids: &[u32],
        copy: bool,
    ) -> Result<Transferred, (Transferred, WorkerError)> {
        let mut done = Transferred {
            uid_validity: 0,
            pairs: vec![],
        };
        for batch in uids.chunks(MOVE_BATCH) {
            let body = json!({ "op": "move", "folder": folder, "to": to, "uids": batch, "copy": copy });
            match self.rpc::<Transferred>(body, false).await {
                Ok(t) => {
                    done.uid_validity = t.uid_validity;
                    done.pairs.extend(t.pairs);
                }
                Err(e) => return Err((done, e)),
            }
        }
        Ok(done)
    }

    /// Without `uids`, every \Deleted message of the folder: the Worker removes at most a batch per call, so it is
    /// called again until a call removes less.
    pub async fn expunge(&self, folder: FolderName, uids: Option<&[u32]>) -> Result<Vec<u32>, WorkerError> {
        let Some(uids) = uids else {
            let mut gone = vec![];
            loop {
                let body = json!({ "op": "expunge", "folder": folder });
                let batch = self.rpc::<Expunged>(body, true).await?.gone;
                let last = batch.len() < EXPUNGE_BATCH;
                gone.extend(batch);
                if last {
                    return Ok(gone);
                }
            }
        };
        let mut gone = vec![];
        for batch in uids.chunks(EXPUNGE_BATCH) {
            let body = json!({ "op": "expunge", "folder": folder, "uids": batch });
            gone.extend(self.rpc::<Expunged>(body, true).await?.gone);
        }
        Ok(gone)
    }

    /// The raw message as a streamed response, for the caller to read as much of as it needs.
    pub async fn body(&self, key: &str) -> Result<Response, WorkerError> {
        let url = format!("{}/body", self.base);
        self.send(true, || {
            self.http.get(&url).timeout(TRANSFER_TIMEOUT).query(&[("key", key)])
        })
        .await
    }

    pub async fn append(
        &self,
        folder: FolderName,
        flags: &[String],
        date: Option<DateTime<FixedOffset>>,
        spool: tokio::fs::File,
        len: u64,
    ) -> Result<Appended, WorkerError> {
        let mut query = vec![("flags", flags.join(","))];
        if let Some(date) = date {
            query.push(("date", date.to_rfc3339()));
        }
        let url = format!("{}/append/{}", self.base, folder.api());
        let req = self.http.put(&url).timeout(TRANSFER_TIMEOUT).query(&query);
        let resp = self.send_once(req, spool, len).await?;
        resp.json()
            .await
            .map_err(|e| WorkerError::BadResponse(e.without_url().to_string()))
    }

    /// Sends once. A success status means the Worker took the message; None when its body can't be read.
    pub async fn submit(
        &self,
        from: &str,
        to: &[String],
        spool: tokio::fs::File,
        len: u64,
    ) -> Result<Option<Submitted>, WorkerError> {
        let mut query = vec![("from", from)];
        query.extend(to.iter().map(|t| ("to", t.as_str())));
        let url = format!("{}/submit", self.base);
        let req = self.http.post(&url).timeout(TRANSFER_TIMEOUT).query(&query);
        let resp = self.send_once(req, spool, len).await?;
        Ok(resp.json().await.ok())
    }

    /// Streams a spooled message as the body of one request, without retries.
    async fn send_once(&self, req: RequestBuilder, spool: tokio::fs::File, len: u64) -> Result<Response, WorkerError> {
        let body = reqwest::Body::wrap_stream(tokio_util::io::ReaderStream::new(spool));
        let resp = req
            .header(AUTHORIZATION, self.auth.clone())
            .header(CONTENT_LENGTH, len)
            .body(body)
            .send()
            .await
            .map_err(WorkerError::transport)?;
        if !resp.status().is_success() {
            return Err(refusal(resp).await);
        }
        Ok(resp)
    }
}

/// Seconds only; an HTTP date or a missing header waits one second.
fn retry_after(value: Option<&HeaderValue>) -> Duration {
    value
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map_or(Duration::from_secs(1), Duration::from_secs)
}

async fn refusal(resp: Response) -> WorkerError {
    #[derive(Deserialize)]
    struct ApiError {
        error: ApiErrorBody,
    }
    #[derive(Deserialize)]
    struct ApiErrorBody {
        code: String,
        message: String,
    }
    let status = resp.status().as_u16();
    let mut body = Vec::new();
    let mut resp = resp;
    while let Ok(Some(chunk)) = resp.chunk().await {
        body.extend_from_slice(&chunk);
        if body.len() > ERROR_BODY_LIMIT {
            break;
        }
    }
    let (code, message) = serde_json::from_slice::<ApiError>(&body)
        .map(|e| (e.error.code, e.error.message))
        .unwrap_or_default();
    WorkerError::Refused { status, code, message }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn credentials_normalize_and_reject_bad_formats() {
        let c = Credentials::parse(b" Hello@Example.com ", b"ABCD-efgh ijkl-mnop-qrst-uvwx-yz23-4567").unwrap();
        assert_eq!(c.address, "hello@example.com");
        assert_eq!(c.domain(), "example.com");
        let header = c.basic().unwrap();
        assert!(header.is_sensitive());
        assert_eq!(
            header.to_str().unwrap(),
            format!(
                "Basic {}",
                STANDARD.encode("hello@example.com:abcdefghijklmnopqrstuvwxyz234567")
            )
        );
        let good = b"abcdefghijklmnopqrstuvwxyz234567";
        let bad = |u: &[u8], p: &[u8]| Credentials::parse(u, p).err();
        assert_eq!(bad(b"no-at-sign", good), Some(BadLogin::Address));
        assert_eq!(bad(b"a:b@example.com", good), Some(BadLogin::Address));
        assert_eq!(bad(b"a b@example.com", good), Some(BadLogin::Address));
        assert_eq!(
            bad(b"a@example.com", b"abcdefghijklmnopqrstuvwxyz23456"),
            Some(BadLogin::PasswordFormat)
        );
        assert_eq!(
            bad(b"a@example.com", b"abcdefghijklmnopqrstuvwxyz234561"),
            Some(BadLogin::PasswordFormat)
        );
        assert_eq!(bad(b"a@example.com", &[0xff; 32]), Some(BadLogin::PasswordFormat));
        let refusal = |e: WorkerError| e.login_refusal();
        assert_eq!(
            refusal(WorkerError::Unreachable(net::Unreachable::DnsFailed)),
            Some("dns_failed")
        );
        assert_eq!(
            refusal(WorkerError::Unreachable(net::Unreachable::AddressRefused)),
            Some("address_refused")
        );
        assert_eq!(
            refusal(WorkerError::Unreachable(net::Unreachable::BadAddress)),
            Some("bad_address")
        );
        let status = |status| WorkerError::Refused {
            status,
            code: String::new(),
            message: String::new(),
        };
        assert_eq!(refusal(status(401)), Some("unauthorized"));
        assert_eq!(refusal(status(503)), None);
    }

    #[test]
    fn folder_names_map_both_ways() {
        assert_eq!(FolderName::from_imap(b"inbox"), Some(FolderName::Inbox));
        assert_eq!(FolderName::from_imap(b"Sent"), Some(FolderName::Sent));
        assert_eq!(FolderName::from_imap(b"TRASH"), Some(FolderName::Trash));
        assert_eq!(FolderName::from_imap(b"Junk"), None);
        assert_eq!(FolderName::from_imap(b"Sent/x"), None);
        assert_eq!(serde_json::to_string(&FolderName::Drafts).unwrap(), "\"drafts\"");
        assert_eq!(FolderName::Archive.special_use(), Some("\\Archive"));
        for f in FolderName::ALL {
            assert_eq!(FolderName::from_imap(f.imap().as_bytes()), Some(f));
        }
    }

    #[test]
    fn entries_parse_iso_dates_from_javascript() {
        let e: Entry = serde_json::from_str(
            r#"{"uid":3,"key":"example.com/hello/inbox/x.y","size":10,"date":"2026-12-03T10:00:00.000Z","flags":["\\Seen"],"modseq":7}"#,
        )
        .unwrap();
        assert!(e.has("\\seen"));
        assert_eq!(e.date.to_rfc3339(), "2026-12-03T10:00:00+00:00");
    }

    #[test]
    fn retry_after_reads_seconds() {
        assert_eq!(
            retry_after(Some(&HeaderValue::from_static("3"))),
            Duration::from_secs(3)
        );
        assert_eq!(
            retry_after(Some(&HeaderValue::from_static("soon"))),
            Duration::from_secs(1)
        );
        assert_eq!(retry_after(None), Duration::from_secs(1));
    }
}
