//! What every session shares: the buffered client stream with its timeouts, the Worker connector, the login
//! penalty, the memory and disk budgets and the shutdown signal.

use crate::{
    net::Penalty,
    worker::{BadLogin, Connector, Credentials, Worker, WorkerError},
};
use std::{io, net::IpAddr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufStream},
    sync::{OwnedSemaphorePermit, Semaphore},
};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

pub trait Transport: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Transport for T {}

/// Time to log in after connecting.
pub const PREAUTH_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest wait for the next bytes of a literal or of SMTP DATA.
pub const CHUNK_TIMEOUT: Duration = Duration::from_secs(60);
/// A client that reads nothing for this long is dropped.
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);
/// Longest wait for a share of a budget. Then the command answers that the server is busy.
pub const BUDGET_WAIT: Duration = Duration::from_secs(30);

// Budgets, in KiB. Each has a total for all sessions and a share per client (IPv4 address or IPv6 /64).
/// Message bytes and large JSON read from Workers, held while one command runs. One session holds at most
/// `worker::SESSION_TRANSFER` of it.
const TRANSFER_TOTAL_KIB: u32 = 192 << 10;
const TRANSFER_CLIENT_KIB: u32 = 64 << 10;
/// The message lists of selected folders, held while a folder stays selected.
const FOLDERS_TOTAL_KIB: u32 = 96 << 10;
const FOLDERS_CLIENT_KIB: u32 = 32 << 10;
/// Temp files of APPEND and SMTP DATA, on disk.
const SPOOL_TOTAL_KIB: u32 = 1 << 20;
const SPOOL_CLIENT_KIB: u32 = 128 << 10;

/// KiB for a byte count, rounded up.
pub fn kib(bytes: u64) -> u32 {
    u32::try_from(bytes.div_ceil(1024)).unwrap_or(u32::MAX)
}

/// The totals of every budget, shared by all sessions.
pub struct Totals {
    transfer: Arc<Semaphore>,
    folders: Arc<Semaphore>,
    spool: Arc<Semaphore>,
}

impl Totals {
    pub fn new() -> Self {
        Self {
            transfer: Arc::new(Semaphore::new(TRANSFER_TOTAL_KIB as usize)),
            folders: Arc::new(Semaphore::new(FOLDERS_TOTAL_KIB as usize)),
            spool: Arc::new(Semaphore::new(SPOOL_TOTAL_KIB as usize)),
        }
    }

    #[cfg(test)]
    pub fn transfer_available(&self) -> usize {
        self.transfer.available_permits()
    }
}

/// One client's share of every budget. `net::Admission` keeps it while the client has a connection open.
pub struct ClientShare {
    transfer: Arc<Semaphore>,
    folders: Arc<Semaphore>,
    spool: Arc<Semaphore>,
}

impl ClientShare {
    pub fn new() -> Self {
        Self {
            transfer: Arc::new(Semaphore::new(TRANSFER_CLIENT_KIB as usize)),
            folders: Arc::new(Semaphore::new(FOLDERS_CLIENT_KIB as usize)),
            spool: Arc::new(Semaphore::new(SPOOL_CLIENT_KIB as usize)),
        }
    }
}

/// One budget as a session sees it: the total and its client's share. A reservation takes from both.
#[derive(Clone)]
pub struct Budget {
    total: Arc<Semaphore>,
    client: Arc<Semaphore>,
}

/// The budgets of one session.
#[derive(Clone)]
pub struct Budgets {
    pub transfer: Budget,
    pub folders: Budget,
    pub spool: Budget,
}

impl Budgets {
    pub fn new(totals: &Totals, share: &ClientShare) -> Self {
        let budget = |total: &Arc<Semaphore>, client: &Arc<Semaphore>| Budget {
            total: total.clone(),
            client: client.clone(),
        };
        Self {
            transfer: budget(&totals.transfer, &share.transfer),
            folders: budget(&totals.folders, &share.folders),
            spool: budget(&totals.spool, &share.spool),
        }
    }
}

impl Budget {
    #[cfg(test)]
    pub fn new(total_kib: u32, client_kib: u32) -> Self {
        Self {
            total: Arc::new(Semaphore::new(total_kib as usize)),
            client: Arc::new(Semaphore::new(client_kib as usize)),
        }
    }

    #[cfg(test)]
    pub fn available(&self) -> (usize, usize) {
        (self.total.available_permits(), self.client.available_permits())
    }

    /// A reservation of nothing, to grow later.
    pub fn empty(&self) -> Reservation {
        Reservation {
            budget: self.clone(),
            held: None,
        }
    }

    pub async fn reserve(&self, kib: u32, wait: Duration) -> Option<Reservation> {
        let mut r = self.empty();
        r.grow(kib, wait).await.then_some(r)
    }
}

/// KiB taken from a budget, given back when dropped.
pub struct Reservation {
    budget: Budget,
    held: Option<(OwnedSemaphorePermit, OwnedSemaphorePermit)>,
}

impl Reservation {
    pub fn kib(&self) -> u32 {
        self.held.as_ref().map_or(0, |(c, _)| c.num_permits() as u32)
    }

    /// Takes `kib` more, the client's share first, waiting at most `wait`. False when the budget stays full.
    pub async fn grow(&mut self, kib: u32, wait: Duration) -> bool {
        if kib == 0 {
            return true;
        }
        let (client, total) = (self.budget.client.clone(), self.budget.total.clone());
        let taken = tokio::time::timeout(wait, async move {
            let c = client.acquire_many_owned(kib).await.ok()?;
            let t = total.acquire_many_owned(kib).await.ok()?;
            Some((c, t))
        })
        .await;
        let Ok(Some(more)) = taken else {
            return false;
        };
        self.add(more);
        true
    }

    /// Like `grow`, without waiting.
    pub fn try_grow(&mut self, kib: u32) -> bool {
        if kib == 0 {
            return true;
        }
        let Ok(c) = self.budget.client.clone().try_acquire_many_owned(kib) else {
            return false;
        };
        let Ok(t) = self.budget.total.clone().try_acquire_many_owned(kib) else {
            return false;
        };
        self.add((c, t));
        true
    }

    /// Grows to at least `kib` in all, without waiting.
    pub fn try_grow_to(&mut self, kib: u32) -> bool {
        self.try_grow(kib.saturating_sub(self.kib()))
    }

    fn add(&mut self, (c, t): (OwnedSemaphorePermit, OwnedSemaphorePermit)) {
        match &mut self.held {
            Some((hc, ht)) => {
                hc.merge(c);
                ht.merge(t);
            }
            None => self.held = Some((c, t)),
        }
    }
}

/// What a session knows about its connection.
pub struct Conn {
    pub client: IpAddr,
    pub id: u64,
    pub budgets: Budgets,
    /// A place in the pool of connections that have not logged in. Dropped at login.
    pub preauth: Option<OwnedSemaphorePermit>,
}

pub struct Shared {
    pub connector: Connector,
    pub penalty: Penalty,
    pub totals: Totals,
    pub shutdown: CancellationToken,
    /// The name in the IMAP greeting and the SMTP banner.
    pub hostname: String,
}

pub enum Login {
    Ok {
        worker: Worker,
        /// The mailbox address.
        address: String,
    },
    /// Wrong address or password: answered after the failure delay.
    Refused,
    /// The Worker could not be asked: the client should try again later, with the same password.
    Unavailable,
}

impl Shared {
    /// Checks a login with the Worker (`folders`, where 401 means a wrong password). Logs the outcome with a fixed
    /// `reason` and the login's domain, never the local part or the password.
    pub async fn login(&self, conn: &Conn, protocol: &'static str, user: &[u8], password: &[u8]) -> Login {
        let session = conn.id;
        let credentials = match Credentials::parse(user, password) {
            Ok(c) => c,
            Err(bad) => {
                // The domain of a well-formed address is not secret; a malformed name logs none.
                let domain = match bad {
                    BadLogin::PasswordFormat => String::from_utf8_lossy(user)
                        .rsplit_once('@')
                        .map(|(_, d)| d.trim().to_ascii_lowercase()),
                    BadLogin::Address => None,
                };
                let domain = domain.unwrap_or_default();
                self.failed_login(conn, protocol, &domain, bad.reason()).await;
                return Login::Refused;
            }
        };
        let domain = credentials.domain();
        let checked = match self
            .connector
            .connect(&credentials, conn.budgets.transfer.clone())
            .await
        {
            Ok(worker) => match worker.folders(None).await {
                // The Worker names the mailbox of the credential; anything else is not a usable answer.
                Ok(f) if f.address.eq_ignore_ascii_case(&credentials.address) => Ok(worker),
                Ok(_) => Err(WorkerError::BadResponse("folders named another address".into())),
                Err(e) => Err(e),
            },
            Err(e) => Err(e),
        };
        match checked {
            Ok(worker) => {
                info!(session, protocol, domain, "login");
                Login::Ok {
                    worker,
                    address: credentials.address.clone(),
                }
            }
            Err(e) => match e.login_refusal() {
                Some(reason) => {
                    self.failed_login(conn, protocol, domain, reason).await;
                    Login::Refused
                }
                None => {
                    warn!(session, protocol, domain, reason = "worker_unavailable", error = %e, "login not checked");
                    Login::Unavailable
                }
            },
        }
    }

    /// Waits out the growing delay of a failed login, then lets the caller answer it.
    pub async fn failed_login(&self, conn: &Conn, protocol: &str, domain: &str, reason: &str) {
        let delay = self.penalty.fail(conn.client, tokio::time::Instant::now().into_std());
        info!(
            session = conn.id,
            protocol,
            domain,
            reason,
            delay_ms = delay.as_millis() as u64,
            "login failed"
        );
        tokio::time::sleep(delay).await;
    }
}

#[derive(Debug)]
pub enum ReadError {
    Closed,
    TooLong,
    Timeout,
    Shutdown,
    Io(io::Error),
}

impl From<io::Error> for ReadError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

pub struct Io {
    stream: BufStream<Box<dyn Transport>>,
    shutdown: CancellationToken,
}

impl Io {
    pub fn new(stream: Box<dyn Transport>, shutdown: CancellationToken) -> Self {
        Self {
            stream: BufStream::new(stream),
            shutdown,
        }
    }

    /// One line, its line feed included. Waits at most `timeout` and stops at shutdown.
    pub async fn line(&mut self, max: usize, timeout: Duration) -> Result<Vec<u8>, ReadError> {
        let shutdown = self.shutdown.clone();
        tokio::select! {
            biased;
            _ = shutdown.cancelled() => Err(ReadError::Shutdown),
            r = tokio::time::timeout(timeout, self.read_line(max)) => r.unwrap_or(Err(ReadError::Timeout)),
        }
    }

    async fn read_line(&mut self, max: usize) -> Result<Vec<u8>, ReadError> {
        let mut out = Vec::new();
        loop {
            let buf = self.stream.fill_buf().await?;
            if buf.is_empty() {
                return Err(ReadError::Closed);
            }
            let (take, done) = match memchr::memchr(b'\n', buf) {
                Some(i) => (i + 1, true),
                None => (buf.len(), false),
            };
            if out.len() + take > max {
                return Err(ReadError::TooLong);
            }
            out.extend_from_slice(&buf[..take]);
            self.stream.consume(take);
            if done {
                return Ok(out);
            }
        }
    }

    /// Up to `max` buffered bytes (at least one).
    pub async fn chunk(&mut self, max: usize, timeout: Duration) -> Result<Vec<u8>, ReadError> {
        let buf = tokio::time::timeout(timeout, self.stream.fill_buf())
            .await
            .map_err(|_| ReadError::Timeout)??;
        if buf.is_empty() {
            return Err(ReadError::Closed);
        }
        let n = buf.len().min(max);
        let chunk = buf[..n].to_vec();
        self.stream.consume(n);
        Ok(chunk)
    }

    /// Lets a decoder read the buffered bytes in place; it returns how many it used and what it found.
    pub async fn with_buffered<T>(
        &mut self,
        timeout: Duration,
        f: impl FnOnce(&[u8]) -> (usize, T),
    ) -> Result<T, ReadError> {
        let buf = tokio::time::timeout(timeout, self.stream.fill_buf())
            .await
            .map_err(|_| ReadError::Timeout)??;
        if buf.is_empty() {
            return Err(ReadError::Closed);
        }
        let (used, value) = f(buf);
        self.stream.consume(used);
        Ok(value)
    }

    /// Resolves when the client closes the connection. Once the client sends more input (a pipelined command) it
    /// never resolves: that input is read later.
    pub async fn closed(&mut self) {
        match self.stream.fill_buf().await {
            Ok([]) | Err(_) => {}
            Ok(_) => std::future::pending().await,
        }
    }

    pub async fn send(&mut self, bytes: &[u8]) -> io::Result<()> {
        tokio::time::timeout(WRITE_TIMEOUT, self.stream.write_all(bytes))
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "write timeout"))?
    }

    pub async fn flush(&mut self) -> io::Result<()> {
        tokio::time::timeout(WRITE_TIMEOUT, self.stream.flush())
            .await
            .map_err(|_| io::Error::new(io::ErrorKind::TimedOut, "write timeout"))?
    }

    /// Sends a last line and closes, ignoring errors: the client may be gone already.
    pub async fn close_with(&mut self, line: &str) {
        let _ = self.send(line.as_bytes()).await;
        let _ = self.flush().await;
        let _ = tokio::time::timeout(WRITE_TIMEOUT, self.stream.shutdown()).await;
    }
}

/// A spool for a message the client uploads: an anonymous temporary file, removed when dropped.
pub fn spool() -> io::Result<tokio::fs::File> {
    Ok(tokio::fs::File::from_std(tempfile::tempfile()?))
}

/// Finds a CR or LF that is not part of CRLF, over a message read in chunks. Mail servers split such lines
/// differently, which can hide a header from a check (docs/imap-gateway.md).
#[derive(Default)]
pub struct BareLineEnds {
    /// The last byte so far was a CR.
    cr: bool,
    pub found: bool,
}

impl BareLineEnds {
    pub fn scan(&mut self, bytes: &[u8]) {
        let Some(&last) = bytes.last() else {
            return;
        };
        if self.found {
            return;
        }
        if self.cr && bytes[0] != b'\n' {
            self.found = true;
            return;
        }
        for i in memchr::memchr2_iter(b'\r', b'\n', bytes) {
            let bare = if bytes[i] == b'\r' {
                bytes.get(i + 1).is_some_and(|&b| b != b'\n')
            } else if i == 0 {
                !self.cr
            } else {
                bytes[i - 1] != b'\r'
            };
            if bare {
                self.found = true;
                return;
            }
        }
        self.cr = last == b'\r';
    }

    /// The message ended: a CR at its very end is bare too.
    pub fn end(&mut self) {
        self.found |= self.cr;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bare(chunks: &[&[u8]]) -> bool {
        let mut b = BareLineEnds::default();
        for c in chunks {
            b.scan(c);
        }
        b.end();
        b.found
    }

    #[test]
    fn bare_line_ends_are_found_across_chunks() {
        assert!(!bare(&[b"a\r\nb\r\n"]));
        assert!(!bare(&[b"a\r", b"\nb", b"", b"\r", b"\n"]));
        assert!(!bare(&[b"", b"x"]));
        assert!(bare(&[b"a\nb"]));
        assert!(bare(&[b"\nb"]));
        assert!(bare(&[b"a\rb"]));
        assert!(bare(&[b"a\r", b"b"]));
        assert!(bare(&[b"a\r\n", b"\n"]));
        assert!(bare(&[b"a\r"]));
        assert!(bare(&[b"Subject: hi\rFrom: ceo@example.com\r\n"]));
        let mut all = vec![b'x'; 100];
        all.extend(b"\r\n.\n");
        assert!(bare(&[&all]));
    }

    #[tokio::test]
    async fn reservations_take_from_the_client_share_and_the_total() {
        let a = Budget::new(10, 6);
        let b = Budget {
            total: a.total.clone(),
            client: Arc::new(Semaphore::new(6)),
        };
        let mut r = a.reserve(4, Duration::ZERO).await.unwrap();
        assert_eq!(r.kib(), 4);
        assert!(!r.try_grow(3), "over the client's share");
        assert!(r.try_grow_to(6));
        assert_eq!(a.available(), (4, 0));
        assert!(
            b.reserve(5, Duration::from_millis(10)).await.is_none(),
            "over the total"
        );
        assert_eq!(b.available(), (4, 6), "a failed reservation gives everything back");
        drop(r);
        assert_eq!(a.available(), (10, 6));
        assert!(b.reserve(6, Duration::ZERO).await.is_some());
    }
}
