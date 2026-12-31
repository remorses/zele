//! The HTTP adapter to the user's zele-domain-mail Worker (docs/imap-gateway.md). One `Worker` per logged-in
//! session: its client only ever connects to the addresses vetted at login, never follows redirects and sends the
//! session's credential on every call.

//!
//! Every Worker is untrusted: anybody can log in with an address on a domain they own and answer as its Worker. So
//! every response is read with a byte cap, large ones within the session's transfer budget, and every value that goes
//! into an IMAP or SMTP line is checked first.

use crate::{
    conn::{BUDGET_WAIT, Budget, Reservation, kib},
    mailbox::{Flags, Keywords, Meta, system_bit, valid_keyword},
    net,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use chrono::{DateTime, FixedOffset};
use reqwest::{
    RequestBuilder, Response, StatusCode,
    header::{AUTHORIZATION, CONTENT_LENGTH, HeaderValue, RETRY_AFTER},
};
use serde::{Deserialize, Deserializer, Serialize, de::DeserializeOwned};
use serde_json::json;
use std::{collections::VecDeque, fmt, sync::Arc, time::Duration};
use zeroize::Zeroizing;

pub const MAX_MESSAGE_BYTES: u64 = 25 << 20;
/// Largest message a Worker may send in a FETCH: the upload limit plus room for headers added on the way in.
pub const MAX_FETCH_BYTES: u32 = (MAX_MESSAGE_BYTES + (1 << 20)) as u32;
/// Most transient Worker data one session holds at once: message bytes of one /bodies call, or one snapshot.
pub const SESSION_TRANSFER: u64 = 32 << 20;
/// Most uids in one POST /bodies call, and the largest `head` it takes.
pub const BODIES_BATCH: usize = 100;
pub const MAX_HEAD: u32 = 256 << 10;
/// Frame length of a uid that no longer exists.
const MISSING_FRAME: u32 = u32::MAX;
const RPC_TIMEOUT: Duration = Duration::from_secs(30);
/// Uploads (APPEND, submit), at 25 MiB.
const TRANSFER_TIMEOUT: Duration = Duration::from_secs(300);
/// One /bodies call of at most SESSION_TRANSFER bytes, and the longest pause inside its stream.
const BODIES_TIMEOUT: Duration = Duration::from_secs(120);
const STALL_TIMEOUT: Duration = Duration::from_secs(30);
/// Largest JSON response of every call but snapshot; read without touching the transfer budget. The largest honest
/// ones are an expunge of 1000 uids (11 KiB) and a submit naming 50 refused recipients with reasons.
const SMALL_JSON: usize = 64 << 10;
/// Reserved beside a large JSON body while it is parsed: entry lists, strings with escapes.
const PARSE_SLACK: u64 = 1 << 20;
/// Largest snapshot page: 5000 entries with their flags.
const PAGE_JSON: usize = 8 << 20;
/// Most entries in one snapshot page.
const PAGE_ENTRIES: usize = 5000;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How often an idempotent call is retried after 429, and the longest retry-after we wait for.
const RATE_LIMIT_RETRIES: u32 = 2;
const MAX_RETRY_WAIT: Duration = Duration::from_secs(10);
const ERROR_BODY_LIMIT: usize = 16 << 10;
/// A selected folder larger than this is refused rather than held in memory: `mailbox::MSG_BYTES` each.
pub const MAX_FOLDER_MESSAGES: usize = 100_000;
/// Most uids the Worker takes in one call of each op.
// Seen changes write one R2 object per UID. Keep each request within RPC_TIMEOUT.
const FLAGS_BATCH: usize = 250;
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

/// An Entry as the Worker sends it. Its flags are checked while they are read: see `WireFlags`.
#[derive(Deserialize)]
struct Entry {
    uid: u32,
    size: u64,
    date: DateTime<FixedOffset>,
    flags: WireFlags,
    modseq: u64,
}

/// A message's flags as read: known system flags as bits, and at most MAX_KEYWORDS keywords that are valid. Others
/// are dropped, so nothing but checked atoms reaches an IMAP line.
#[derive(Default)]
struct WireFlags {
    system: u8,
    keywords: Vec<String>,
}

impl<'de> Deserialize<'de> for WireFlags {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct Visitor;
        impl<'de> serde::de::Visitor<'de> for Visitor {
            type Value = WireFlags;
            fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
                f.write_str("a list of flags")
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<WireFlags, A::Error> {
                let mut out = WireFlags::default();
                while let Some(flag) = seq.next_element::<String>()? {
                    if let Some(bit) = system_bit(&flag) {
                        out.system |= bit;
                    } else if valid_keyword(&flag) && out.keywords.len() < crate::mailbox::MAX_KEYWORDS {
                        out.keywords.push(flag);
                    }
                }
                Ok(out)
            }
        }
        d.deserialize_seq(Visitor)
    }
}

impl Entry {
    fn meta(&self, keywords: &mut Keywords) -> Meta {
        Meta {
            uid: self.uid,
            size: u32::try_from(self.size).unwrap_or(u32::MAX),
            date: self.date.timestamp(),
            modseq: self.modseq,
            flags: Flags::new(self.flags.system, &self.flags.keywords, keywords),
        }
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
    #[serde(deserialize_with = "at_most::<_, _, PAGE_ENTRIES>")]
    changed: Vec<Entry>,
    #[serde(deserialize_with = "at_most::<_, _, MAX_FOLDER_MESSAGES>")]
    gone: Vec<u32>,
    more: bool,
}

/// A list of at most N items: parsing stops at the first one more, before it is allocated.
fn at_most<'de, D: Deserializer<'de>, T: Deserialize<'de>, const N: usize>(d: D) -> Result<Vec<T>, D::Error> {
    struct Visitor<T, const N: usize>(std::marker::PhantomData<T>);
    impl<'de, T: Deserialize<'de>, const N: usize> serde::de::Visitor<'de> for Visitor<T, N> {
        type Value = Vec<T>;
        fn expecting(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(f, "a list of at most {N} items")
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            let mut out = Vec::new();
            while let Some(item) = seq.next_element()? {
                if out.len() == N {
                    return Err(serde::de::Error::custom(format!("more than {N} items")));
                }
                out.push(item);
            }
            Ok(out)
        }
    }
    d.deserialize_seq(Visitor::<T, N>(std::marker::PhantomData))
}

/// Every page of one snapshot call. `folder` is from the first page: its highestModseq is the next `since`, so a
/// change landing between pages is fetched again next time instead of skipped.
pub struct Snapshot {
    pub folder: Folder,
    pub changed: Vec<Meta>,
    pub gone: Vec<u32>,
}

/// One frame of a /bodies answer: a uid and its bytes, None when the uid no longer exists.
pub type Frame = (u32, Option<Vec<u8>>);

/// The frames of one /bodies call, in request order: the bytes of each uid, None when it no longer exists. Holds its
/// memory in the transfer budget until dropped.
pub struct Bodies {
    pub frames: Vec<Frame>,
    _held: Reservation,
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
    /// The gateway's own budget for Worker data stayed full: the call was not made, or its answer not read.
    Busy,
}

impl fmt::Display for WorkerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused { status, code, .. } => write!(f, "worker refused: {status} {code}"),
            Self::Transport { connect, detail } => write!(f, "transport (connect={connect}): {detail}"),
            Self::BadResponse(d) => write!(f, "bad response: {d}"),
            Self::Unreachable(why) => write!(f, "worker host not called: {why:?}"),
            Self::Busy => write!(f, "gateway busy: transfer budget full"),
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

    /// `transfer` is the session's transfer budget: large responses are read within it.
    pub async fn connect(&self, credentials: &Credentials, transfer: Budget) -> Result<Worker, WorkerError> {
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
        Ok(Worker {
            http,
            base,
            auth,
            transfer,
        })
    }
}

pub struct Worker {
    http: reqwest::Client,
    base: String,
    auth: HeaderValue,
    transfer: Budget,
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

    /// Reads a whole response body of at most `limit` bytes. Past SMALL_JSON its memory is taken from the transfer
    /// budget before it is allocated: once with a content-length, else at each growth, counting the old buffer too
    /// because a reallocation holds both for a moment.
    async fn read_capped(&self, mut resp: Response, limit: usize) -> Result<(Vec<u8>, Reservation), WorkerError> {
        let too_large = || WorkerError::BadResponse(format!("response larger than {limit} bytes"));
        let mut held = self.transfer.empty();
        let mut out: Vec<u8> = Vec::new();
        if let Some(len) = resp.content_length() {
            let len = usize::try_from(len).map_err(|_| too_large())?;
            if len > limit {
                return Err(too_large());
            }
            if len > SMALL_JSON && !held.grow(kib(len as u64), BUDGET_WAIT).await {
                return Err(WorkerError::Busy);
            }
            out.reserve_exact(len);
        }
        while let Some(chunk) = resp.chunk().await.map_err(WorkerError::transport)? {
            let len = out.len() + chunk.len();
            if len > limit {
                return Err(too_large());
            }
            if len > out.capacity() && len > SMALL_JSON {
                let capacity = len.max(out.capacity() * 2).min(limit);
                let moment = kib((out.capacity() + capacity) as u64);
                if !held.grow(moment.saturating_sub(held.kib()), BUDGET_WAIT).await {
                    return Err(WorkerError::Busy);
                }
                out.reserve_exact(capacity - out.len());
            }
            out.extend_from_slice(&chunk);
        }
        Ok((out, held))
    }

    async fn read_json<T: DeserializeOwned>(&self, resp: Response, limit: usize) -> Result<T, WorkerError> {
        let (bytes, mut held) = self.read_capped(resp, limit).await?;
        // What parsing allocates is bounded by the input (lists are capped while parsed); reserve it too.
        if bytes.len() > SMALL_JSON && !held.grow(kib(bytes.len() as u64 + PARSE_SLACK), BUDGET_WAIT).await {
            return Err(WorkerError::Busy);
        }
        serde_json::from_slice(&bytes).map_err(|e| WorkerError::BadResponse(e.to_string()))
    }

    async fn rpc_with_limit<T: DeserializeOwned>(
        &self,
        body: serde_json::Value,
        idempotent: bool,
        limit: usize,
    ) -> Result<T, WorkerError> {
        let url = format!("{}/rpc", self.base);
        let resp = self
            .send(idempotent, || self.http.post(&url).timeout(RPC_TIMEOUT).json(&body))
            .await?;
        self.read_json(resp, limit).await
    }

    async fn rpc<T: DeserializeOwned>(&self, body: serde_json::Value, idempotent: bool) -> Result<T, WorkerError> {
        self.rpc_with_limit(body, idempotent, SMALL_JSON).await
    }

    /// Every folder, or only `only` (IMAP STATUS). Also the login check: 401 means a wrong address or password.
    pub async fn folders(&self, only: Option<FolderName>) -> Result<Folders, WorkerError> {
        let body = match only {
            Some(folder) => json!({ "op": "folders", "folder": folder }),
            None => json!({ "op": "folders" }),
        };
        self.rpc(body, true).await
    }

    /// All pages of a snapshot, as fixed-size `Meta` with keywords as bits of `keywords`. The returned reservation
    /// holds the snapshot's memory in the transfer budget until the session has applied it.
    pub async fn snapshot(
        &self,
        folder: FolderName,
        since: u64,
        keywords: &mut Keywords,
    ) -> Result<(Snapshot, Reservation), WorkerError> {
        let mut held = self.transfer.empty();
        let mut after: Option<u32> = None;
        let mut first: Option<Folder> = None;
        let mut changed: Vec<Meta> = Vec::new();
        let mut gone = Vec::new();
        loop {
            let mut body = json!({ "op": "snapshot", "folder": folder, "since": since });
            if let Some(after) = after {
                body["after"] = json!(after);
            }
            let page: SnapshotPage = self.rpc_with_limit(body, true, PAGE_JSON).await?;
            let bad = |what: &str| Err(WorkerError::BadResponse(format!("snapshot: {what}")));
            // Ascending uids above `after`: anything else could make a session sort or insert without end.
            let mut last = after.unwrap_or(0);
            for e in &page.changed {
                if e.uid <= last {
                    return bad("uids out of order");
                }
                last = e.uid;
            }
            if first.is_some() && !page.gone.is_empty() {
                return bad("gone after the first page");
            }
            if changed.len() + page.changed.len() > MAX_FOLDER_MESSAGES || page.gone.len() > MAX_FOLDER_MESSAGES {
                return Err(WorkerError::BadResponse("folder too large".into()));
            }
            let bytes = (changed.len() + page.changed.len()) * size_of::<Meta>() + page.gone.len() * size_of::<u32>();
            if !held
                .grow(kib(bytes as u64).saturating_sub(held.kib()), BUDGET_WAIT)
                .await
            {
                return Err(WorkerError::Busy);
            }
            changed.reserve_exact(page.changed.len());
            changed.extend(page.changed.iter().map(|e| e.meta(keywords)));
            if first.is_none() {
                gone = page.gone;
                first = Some(page.folder);
            }
            if !page.more {
                break;
            }
            // `more` with no entries would loop forever.
            if page.changed.is_empty() {
                return bad("page with more and no entries");
            }
            after = Some(last);
        }
        let folder = first.ok_or_else(|| WorkerError::BadResponse("empty snapshot".into()))?;
        Ok((Snapshot { folder, changed, gone }, held))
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
                if last || gone.len() > MAX_FOLDER_MESSAGES {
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

    /// Many messages in one call. `wanted` holds each uid with the most bytes its frame may have (its size, or the
    /// head): their sum is reserved in the transfer budget first, and a frame past its own limit is an error.
    pub async fn bodies(
        &self,
        folder: FolderName,
        wanted: &[(u32, u32)],
        head: Option<u32>,
    ) -> Result<Bodies, WorkerError> {
        let total: u64 = wanted.iter().map(|&(_, max)| u64::from(max)).sum();
        let held = self
            .transfer
            .reserve(kib(total), BUDGET_WAIT)
            .await
            .ok_or(WorkerError::Busy)?;
        let uids: Vec<u32> = wanted.iter().map(|&(uid, _)| uid).collect();
        let mut body = json!({ "folder": folder, "uids": uids });
        if let Some(head) = head {
            body["head"] = json!(head);
        }
        let url = format!("{}/bodies", self.base);
        let mut resp = self
            .send(true, || self.http.post(&url).timeout(BODIES_TIMEOUT).json(&body))
            .await?;
        let mut reader = FrameReader::new(wanted);
        loop {
            let chunk = tokio::time::timeout(STALL_TIMEOUT, resp.chunk())
                .await
                .map_err(|_| WorkerError::Transport {
                    connect: false,
                    detail: "bodies stream stalled".into(),
                })?
                .map_err(WorkerError::transport)?;
            let Some(chunk) = chunk else { break };
            reader
                .push(&chunk)
                .map_err(|e| WorkerError::BadResponse(format!("bodies: {e:?}")))?;
        }
        let frames = reader
            .finish()
            .map_err(|e| WorkerError::BadResponse(format!("bodies: {e:?}")))?;
        Ok(Bodies { frames, _held: held })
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
        self.read_json(resp, SMALL_JSON).await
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
        Ok(self.read_json(resp, SMALL_JSON).await.ok())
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

#[derive(Debug, PartialEq, Eq)]
pub enum FrameError {
    /// A frame for another uid than the next one asked for.
    OutOfOrder { expected: u32, got: u32 },
    /// A frame longer than its uid may be.
    TooLong { uid: u32, len: u32, max: u32 },
    /// Bytes after the last frame asked for.
    Extra,
    /// The stream ended inside a frame or before every uid had one.
    Truncated,
}

/// Reads the frame stream of POST /bodies as it arrives: `uid` u32 BE, `length` u32 BE, then the bytes. Checks
/// each frame against the request before it allocates anything for it.
pub struct FrameReader {
    wanted: VecDeque<(u32, u32)>,
    head: [u8; 8],
    head_len: usize,
    /// The frame being read: its uid, its bytes so far and its length.
    body: Option<(u32, Vec<u8>, usize)>,
    frames: Vec<Frame>,
}

impl FrameReader {
    pub fn new(wanted: &[(u32, u32)]) -> Self {
        Self {
            wanted: wanted.iter().copied().collect(),
            head: [0; 8],
            head_len: 0,
            body: None,
            frames: Vec::with_capacity(wanted.len()),
        }
    }

    pub fn push(&mut self, mut chunk: &[u8]) -> Result<(), FrameError> {
        while !chunk.is_empty() {
            if let Some((uid, bytes, len)) = &mut self.body {
                let take = (*len - bytes.len()).min(chunk.len());
                bytes.extend_from_slice(&chunk[..take]);
                chunk = &chunk[take..];
                if bytes.len() == *len {
                    let (uid, bytes) = (*uid, std::mem::take(bytes));
                    self.frames.push((uid, Some(bytes)));
                    self.body = None;
                }
                continue;
            }
            let take = (self.head.len() - self.head_len).min(chunk.len());
            self.head[self.head_len..self.head_len + take].copy_from_slice(&chunk[..take]);
            self.head_len += take;
            chunk = &chunk[take..];
            if self.head_len < self.head.len() {
                continue;
            }
            self.head_len = 0;
            let uid = u32::from_be_bytes([self.head[0], self.head[1], self.head[2], self.head[3]]);
            let len = u32::from_be_bytes([self.head[4], self.head[5], self.head[6], self.head[7]]);
            let (expected, max) = self.wanted.pop_front().ok_or(FrameError::Extra)?;
            if uid != expected {
                return Err(FrameError::OutOfOrder { expected, got: uid });
            }
            if len == MISSING_FRAME {
                self.frames.push((uid, None));
            } else if len > max.min(MAX_FETCH_BYTES) {
                return Err(FrameError::TooLong { uid, len, max });
            } else if len == 0 {
                self.frames.push((uid, Some(vec![])));
            } else {
                self.body = Some((uid, Vec::with_capacity(len as usize), len as usize));
            }
        }
        Ok(())
    }

    pub fn finish(self) -> Result<Vec<Frame>, FrameError> {
        if self.body.is_some() || self.head_len > 0 || !self.wanted.is_empty() {
            return Err(FrameError::Truncated);
        }
        Ok(self.frames)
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
    fn entries_parse_iso_dates_and_keep_only_valid_flags() {
        let e: Entry = serde_json::from_str(
            r#"{"uid":3,"size":10,"date":"2026-12-03T10:00:00.000Z","flags":["\\Seen","\\Recent","$Junk","a\r\n* BYE",")"],"modseq":7}"#,
        )
        .unwrap();
        let mut keywords = Keywords::default();
        let meta = e.meta(&mut keywords);
        assert_eq!(meta.flags.text(&keywords), "\\Seen $Junk");
        assert_eq!(meta.date().to_rfc3339(), "2026-12-03T10:00:00+00:00");
    }

    fn read(wanted: &[(u32, u32)], chunks: &[&[u8]]) -> Result<Vec<Frame>, FrameError> {
        let mut r = FrameReader::new(wanted);
        for c in chunks {
            r.push(c)?;
        }
        r.finish()
    }

    fn frame(uid: u32, bytes: Option<&[u8]>) -> Vec<u8> {
        let len = bytes.map_or(MISSING_FRAME, |b| b.len() as u32);
        [&uid.to_be_bytes()[..], &len.to_be_bytes(), bytes.unwrap_or_default()].concat()
    }

    #[test]
    fn frames_parse_split_at_every_byte() {
        let stream = [
            frame(3, Some(b"hello")),
            frame(9, None),
            frame(1, Some(b"")),
            frame(4, Some(b"xy")),
        ]
        .concat();
        let wanted = [(3, 5), (9, 100), (1, 0), (4, 2)];
        let expected = vec![
            (3, Some(b"hello".to_vec())),
            (9, None),
            (1, Some(vec![])),
            (4, Some(b"xy".to_vec())),
        ];
        assert_eq!(read(&wanted, &[&stream]).unwrap(), expected);
        for split in 0..=stream.len() {
            for second in split..=stream.len() {
                let chunks = [&stream[..split], &stream[split..second], &stream[second..]];
                assert_eq!(read(&wanted, &chunks).unwrap(), expected, "split at {split}, {second}");
            }
        }
    }

    #[test]
    fn frames_that_break_the_request_are_errors() {
        let one = frame(3, Some(b"hello"));
        assert_eq!(
            read(&[(3, 4)], &[&one]),
            Err(FrameError::TooLong { uid: 3, len: 5, max: 4 })
        );
        assert_eq!(
            read(&[(4, 5)], &[&one]),
            Err(FrameError::OutOfOrder { expected: 4, got: 3 })
        );
        assert_eq!(read(&[(3, 5)], &[&one, &frame(3, None)]), Err(FrameError::Extra));
        assert_eq!(read(&[(3, 5), (4, 5)], &[&one]), Err(FrameError::Truncated));
        assert_eq!(read(&[(3, 5)], &[&one[..10]]), Err(FrameError::Truncated));
        assert_eq!(read(&[(3, 5)], &[&one[..4]]), Err(FrameError::Truncated));
        assert_eq!(read(&[(3, 5)], &[]), Err(FrameError::Truncated));
        // A length past 25 MiB is refused even when the request allowed it.
        let huge = [&3u32.to_be_bytes()[..], &(MAX_FETCH_BYTES + 1).to_be_bytes()].concat();
        assert!(matches!(
            read(&[(3, u32::MAX - 1)], &[&huge]),
            Err(FrameError::TooLong { .. })
        ));
    }

    fn login(user: &str) -> Credentials {
        Credentials::parse(user.as_bytes(), b"abcdefghijklmnopqrstuvwxyz234567").unwrap()
    }

    #[tokio::test]
    async fn a_hostile_worker_gets_no_more_memory_than_was_reserved() {
        const FULL: u32 = 64 << 10;
        let connector = Connector::new(Some(hostile::serve().await)).unwrap();
        let budget = Budget::new(FULL, FULL);
        let full = (FULL as usize, FULL as usize);

        // Endless JSON: the login is cut at SMALL_JSON, a snapshot at PAGE_JSON.
        let bomb = connector.connect(&login("bomb@x.test"), budget.clone()).await.unwrap();
        assert!(matches!(bomb.folders(None).await, Err(WorkerError::BadResponse(e)) if e.contains("larger")));
        let snap = bomb.snapshot(FolderName::Inbox, 0, &mut Keywords::default()).await;
        assert!(matches!(snap, Err(WorkerError::BadResponse(e)) if e.contains("larger")));
        assert_eq!(budget.available(), full);

        // A frame larger than the size the Worker reported is refused before its bytes are kept.
        let liar = connector.connect(&login("liar@x.test"), budget.clone()).await.unwrap();
        let (snap, held) = liar
            .snapshot(FolderName::Inbox, 0, &mut Keywords::default())
            .await
            .unwrap();
        drop(held);
        let wanted: Vec<(u32, u32)> = snap.changed.iter().map(|m| (m.uid, m.size)).collect();
        let bodies = liar.bodies(FolderName::Inbox, &wanted, None).await;
        assert!(matches!(bodies, Err(WorkerError::BadResponse(e)) if e.contains("TooLong")));

        // A Worker that never answers holds only what the call reserved, and gives it back when the call is dropped.
        let hog = connector.connect(&login("hog@x.test"), budget.clone()).await.unwrap();
        let mut call = Box::pin(hog.bodies(FolderName::Inbox, &[(1, 1 << 20)], None));
        tokio::select! {
            _ = &mut call => panic!("a stalled Worker answered"),
            () = tokio::time::sleep(Duration::from_millis(300)) => {}
        }
        assert_eq!(budget.available(), (full.0 - 1024, full.1 - 1024));
        drop(call);
        assert_eq!(budget.available(), full);

        // An honest Worker still works on the same budget.
        let honest = connector.connect(&login("ada@x.test"), budget.clone()).await.unwrap();
        let bodies = honest
            .bodies(FolderName::Inbox, &[(1, 100), (2, 100)], None)
            .await
            .unwrap();
        assert_eq!(bodies.frames[1], (2, Some(hostile::MESSAGE.to_vec())));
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

/// A fake Worker on loopback that plays an attacker, chosen by the login's local part:
/// - `bomb`: every JSON answer is endless.
/// - `liar`: the snapshot says each message is 1 byte; /bodies sends 24 MiB frames.
/// - `hog`: eight messages of 25 MiB; /bodies never sends a byte.
/// - anything else is honest: two small messages.
#[cfg(test)]
pub(crate) mod hostile {
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    use serde_json::{Value, json};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    pub const MESSAGE: &[u8] = b"Subject: hi\r\n\r\nhello\r\n";

    enum Reply {
        Json(Value),
        Bytes(Vec<u8>),
        /// These bytes again and again, until the gateway hangs up.
        Endless(Vec<u8>),
        /// Headers and then nothing, until the gateway hangs up.
        Stall,
    }

    /// Starts the fake Worker and returns its base URL.
    pub async fn serve() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((tcp, _)) = listener.accept().await {
                tokio::spawn(handle(tcp));
            }
        });
        url
    }

    fn folder(name: &str) -> Value {
        json!({ "name": name, "uidValidity": 1, "uidNext": 100, "highestModseq": 1, "total": 8, "unseen": 0 })
    }

    fn reply(path: &str, user: &str, body: &Value) -> Reply {
        let kind = user.split('@').next().unwrap_or_default();
        let op = body["op"].as_str().unwrap_or_default();
        match (path, op, kind) {
            ("/rpc", _, "bomb") => Reply::Endless(br#"{"name":"inbox","uidValidity":1},"#.repeat(1000)),
            ("/rpc", "folders", _) => Reply::Json(json!({ "address": user, "folders": [folder("inbox")] })),
            ("/rpc", "snapshot", _) => {
                let (count, size) = match kind {
                    "liar" => (8, 1),
                    "hog" => (8, 25 << 20),
                    _ => (2, MESSAGE.len()),
                };
                let changed: Vec<Value> = (1..=count)
                    .map(|uid| json!({ "uid": uid, "size": size, "date": "2026-12-03T10:00:00Z", "flags": [], "modseq": 1 }))
                    .collect();
                Reply::Json(json!({ "folder": folder("inbox"), "changed": changed, "gone": [], "more": false }))
            }
            ("/bodies", _, "hog") => Reply::Stall,
            ("/bodies", _, _) => {
                let mut out = vec![];
                for uid in body["uids"].as_array().into_iter().flatten() {
                    let bytes = if kind == "liar" {
                        vec![b'x'; 24 << 20]
                    } else {
                        MESSAGE.to_vec()
                    };
                    out.extend((uid.as_u64().unwrap() as u32).to_be_bytes());
                    out.extend((bytes.len() as u32).to_be_bytes());
                    out.extend(bytes);
                }
                Reply::Bytes(out)
            }
            _ => Reply::Json(json!({})),
        }
    }

    async fn handle(mut tcp: TcpStream) {
        let mut buf = vec![];
        let mut chunk = [0u8; 4096];
        let head_end = loop {
            if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break p + 4;
            }
            match tcp.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        };
        let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
        let header = |name: &str| {
            head.lines()
                .find(|l| l.to_ascii_lowercase().starts_with(name))
                .map_or("", |l| l[name.len()..].trim())
        };
        let length: usize = header("content-length:").parse().unwrap_or(0);
        while buf.len() < head_end + length {
            match tcp.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
        }
        let path = head.split_whitespace().nth(1).unwrap_or_default().to_owned();
        let token = header("authorization: basic");
        let decoded = String::from_utf8(STANDARD.decode(token).unwrap_or_default()).unwrap_or_default();
        let user = decoded.split(':').next().unwrap_or_default().to_owned();
        let body: Value = serde_json::from_slice(&buf[head_end..head_end + length]).unwrap_or(Value::Null);
        let reply = reply(&path, &user, &body);
        let start = |len: Option<usize>| {
            let len = len.map(|n| format!("content-length: {n}\r\n")).unwrap_or_default();
            format!("HTTP/1.1 200 OK\r\nconnection: close\r\n{len}\r\n")
        };
        match reply {
            Reply::Json(v) => {
                let bytes = v.to_string();
                let _ = tcp
                    .write_all(format!("{}{bytes}", start(Some(bytes.len()))).as_bytes())
                    .await;
            }
            Reply::Bytes(bytes) => {
                let _ = tcp.write_all(start(Some(bytes.len())).as_bytes()).await;
                let _ = tcp.write_all(&bytes).await;
            }
            Reply::Endless(bytes) => {
                let _ = tcp.write_all(start(None).as_bytes()).await;
                while tcp.write_all(&bytes).await.is_ok() {}
            }
            Reply::Stall => {
                let _ = tcp.write_all(start(None).as_bytes()).await;
                // Returns when the gateway closes the connection.
                let _ = tcp.read(&mut chunk).await;
            }
        }
    }
}
