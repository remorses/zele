//! What every session shares: the buffered client stream with its timeouts, the Worker connector, the login
//! penalty, the memory budget for message bodies and the shutdown signal.

use crate::{
    net::Penalty,
    worker::{BadLogin, Connector, Credentials, Worker},
};
use std::{io, net::IpAddr, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufStream},
    sync::Semaphore,
};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};

pub trait Transport: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Transport for T {}

/// Time to log in after connecting.
pub const PREAUTH_TIMEOUT: Duration = Duration::from_secs(60);
/// A client that reads nothing for this long is dropped.
const WRITE_TIMEOUT: Duration = Duration::from_secs(60);
/// Message bodies held in memory at once by all sessions together (FETCH and SEARCH), in KiB.
pub const BODY_BUDGET_KIB: u32 = 192 << 10;

pub struct Shared {
    pub connector: Connector,
    pub penalty: Penalty,
    pub bodies: Arc<Semaphore>,
    pub shutdown: CancellationToken,
    /// The name in the IMAP greeting and the SMTP banner.
    pub hostname: String,
}

pub enum Login {
    Ok {
        worker: Worker,
        /// The mailbox address, as the Worker names it.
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
    pub async fn login(
        &self,
        client: IpAddr,
        session: u64,
        protocol: &'static str,
        user: &[u8],
        password: &[u8],
    ) -> Login {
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
                self.failed_login(client, session, protocol, &domain, bad.reason())
                    .await;
                return Login::Refused;
            }
        };
        let domain = credentials.domain();
        let checked = match self.connector.connect(&credentials).await {
            Ok(worker) => worker.folders().await.map(|f| (worker, f.address)),
            Err(e) => Err(e),
        };
        match checked {
            Ok((worker, address)) => {
                info!(session, protocol, domain, "login");
                Login::Ok {
                    worker,
                    address: address.to_ascii_lowercase(),
                }
            }
            Err(e) => match e.login_refusal() {
                Some(reason) => {
                    self.failed_login(client, session, protocol, domain, reason).await;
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
    pub async fn failed_login(&self, client: IpAddr, session: u64, protocol: &str, domain: &str, reason: &str) {
        let delay = self.penalty.fail(client, tokio::time::Instant::now().into_std());
        info!(
            session,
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
