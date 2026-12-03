//! zele mail gateway: IMAP and SMTP for mail apps, translated into HTTPS calls to the user's own Worker.
//! See README.md and docs/imap-gateway.md.

mod conn;
mod fetch;
mod imap;
mod mailbox;
mod net;
mod search;
mod smtp;
mod worker;

use anyhow::{Context, Result, bail};
use conn::{Budgets, Conn, Shared, Totals, Transport};
use net::{Admission, Penalty, Proxied};
use std::{
    env,
    net::SocketAddr,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{OwnedSemaphorePermit, Semaphore},
};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        ServerConfig,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    },
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};
use tracing::{debug, info, warn};

const MAX_CONNECTIONS: usize = 2000;
/// Connections that have not logged in yet. Smaller than MAX_CONNECTIONS, so they can't take every place.
const MAX_PREAUTH_CONNECTIONS: usize = 500;
/// Apple Mail and Thunderbird open a few connections per account, and a household or office shares one address.
const MAX_CONNECTIONS_PER_CLIENT: usize = 30;
/// Per IPv6 /48, the block one site usually holds: one /48 has 65,536 /64 blocks.
const MAX_CONNECTIONS_PER_SITE: usize = 200;
const PROXY_HEADER_TIMEOUT: Duration = Duration::from_secs(5);
const TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Time sessions get to finish their command after SIGTERM. fly.toml's kill_timeout is longer.
const DRAIN: Duration = Duration::from_secs(20);
const HEALTH_REQUEST_LIMIT: usize = 4 << 10;
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Protocol {
    Imap,
    Smtp,
}

/// TLS comes from Fly's proxy (with a PROXY v2 header carrying the client address), or the gateway does it.
enum Front {
    Proxy,
    Tls(TlsAcceptor),
}

struct Config {
    imap: SocketAddr,
    smtp: SocketAddr,
    health: SocketAddr,
    hostname: String,
    worker_url: Option<String>,
    tls: Option<(String, String)>,
    json_logs: bool,
}

fn config() -> Result<Config> {
    let addr = |name: &str, default: &str| -> Result<SocketAddr> {
        let v = env::var(name).unwrap_or_else(|_| default.into());
        v.parse().with_context(|| format!("{name}={v} is not an address"))
    };
    let tls = match (env::var("ZELE_GATEWAY_CERT"), env::var("ZELE_GATEWAY_KEY")) {
        (Ok(cert), Ok(key)) => Some((cert, key)),
        (Err(_), Err(_)) => None,
        _ => bail!("set both ZELE_GATEWAY_CERT and ZELE_GATEWAY_KEY, or neither"),
    };
    let c = Config {
        imap: addr("ZELE_GATEWAY_IMAP_ADDR", "0.0.0.0:1993")?,
        smtp: addr("ZELE_GATEWAY_SMTP_ADDR", "0.0.0.0:1465")?,
        health: addr("ZELE_GATEWAY_HEALTH_ADDR", "0.0.0.0:8080")?,
        hostname: env::var("ZELE_GATEWAY_HOSTNAME").unwrap_or_else(|_| "mail.zele.sh".into()),
        worker_url: env::var("ZELE_WORKER_URL").ok().filter(|v| !v.is_empty()),
        tls,
        json_logs: env::var("ZELE_LOG_FORMAT").map_or(true, |v| v != "text"),
    };
    // The override sends every login to one Worker: only for tests on this machine.
    if c.worker_url.is_some() && !(c.imap.ip().is_loopback() && c.smtp.ip().is_loopback()) {
        bail!("ZELE_WORKER_URL is for local tests: bind IMAP and SMTP to a loopback address");
    }
    Ok(c)
}

fn tls_acceptor(cert: &str, key: &str) -> Result<TlsAcceptor> {
    let certs = CertificateDer::pem_file_iter(cert)
        .with_context(|| format!("read {cert}"))?
        .collect::<Result<Vec<_>, _>>()?;
    let key = PrivateKeyDer::from_pem_file(key).with_context(|| format!("read {key}"))?;
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()?
        .with_no_client_auth()
        .with_single_cert(certs, key)?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}

#[tokio::main]
async fn main() -> Result<()> {
    let c = config()?;
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    if c.json_logs {
        tracing_subscriber::fmt().json().with_env_filter(filter).init();
    } else {
        tracing_subscriber::fmt()
            .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout()))
            .with_env_filter(filter)
            .init();
    }
    let front = match &c.tls {
        Some((cert, key)) => Arc::new(Front::Tls(tls_acceptor(cert, key)?)),
        None => Arc::new(Front::Proxy),
    };
    let shutdown = CancellationToken::new();
    let shared = Arc::new(Shared {
        connector: worker::Connector::new(c.worker_url.clone())?,
        penalty: Penalty::default(),
        totals: Totals::new(),
        shutdown: shutdown.clone(),
        hostname: c.hostname.clone(),
    });
    let gate = Gate {
        shared,
        front,
        admission: Admission::new(MAX_CONNECTIONS_PER_CLIENT, MAX_CONNECTIONS_PER_SITE),
        slots: Arc::new(Semaphore::new(MAX_CONNECTIONS)),
        preauth: Arc::new(Semaphore::new(MAX_PREAUTH_CONNECTIONS)),
        tracker: TaskTracker::new(),
        ids: AtomicU64::new(0),
    };
    let gate = Arc::new(gate);
    let imap = TcpListener::bind(c.imap)
        .await
        .with_context(|| format!("bind {}", c.imap))?;
    let smtp = TcpListener::bind(c.smtp)
        .await
        .with_context(|| format!("bind {}", c.smtp))?;
    let health = TcpListener::bind(c.health)
        .await
        .with_context(|| format!("bind {}", c.health))?;
    info!(
        imap = %c.imap, smtp = %c.smtp, health = %c.health,
        tls = if c.tls.is_some() { "own" } else { "proxy-v2" },
        worker_override = c.worker_url.is_some(),
        "listening"
    );
    tokio::spawn(health_server(health, shutdown.clone()));
    let listeners = [
        tokio::spawn(gate.clone().accept(imap, Protocol::Imap)),
        tokio::spawn(gate.clone().accept(smtp, Protocol::Smtp)),
    ];
    wait_for_signal().await?;
    info!("shutting down");
    shutdown.cancel();
    for l in listeners {
        let _ = l.await;
    }
    gate.tracker.close();
    if tokio::time::timeout(DRAIN, gate.tracker.wait()).await.is_err() {
        warn!(open = gate.tracker.len(), "sessions still open after drain, exiting");
    }
    Ok(())
}

async fn wait_for_signal() -> Result<()> {
    use tokio::signal::unix::{SignalKind, signal};
    let mut term = signal(SignalKind::terminate())?;
    let mut int = signal(SignalKind::interrupt())?;
    tokio::select! {
        _ = term.recv() => {}
        _ = int.recv() => {}
    }
    Ok(())
}

struct Gate {
    shared: Arc<Shared>,
    front: Arc<Front>,
    admission: Arc<Admission>,
    slots: Arc<Semaphore>,
    preauth: Arc<Semaphore>,
    tracker: TaskTracker,
    ids: AtomicU64,
}

impl Gate {
    async fn accept(self: Arc<Self>, listener: TcpListener, protocol: Protocol) {
        loop {
            let (tcp, peer) = tokio::select! {
                _ = self.shared.shutdown.cancelled() => return,
                r = listener.accept() => match r {
                    Ok(pair) => pair,
                    Err(e) => {
                        warn!(error = %e, "accept failed");
                        continue;
                    }
                },
            };
            // Over the global limits the socket closes at once, before any work.
            let Ok(slot) = self.slots.clone().try_acquire_owned() else {
                continue;
            };
            let Ok(preauth) = self.preauth.clone().try_acquire_owned() else {
                continue;
            };
            let gate = self.clone();
            self.tracker.spawn(async move {
                gate.connection(tcp, peer, protocol, preauth).await;
                drop(slot);
            });
        }
    }

    async fn connection(
        &self,
        mut tcp: TcpStream,
        peer: SocketAddr,
        protocol: Protocol,
        preauth: OwnedSemaphorePermit,
    ) {
        let _ = tcp.set_nodelay(true);
        let client = match &*self.front {
            Front::Proxy => match tokio::time::timeout(PROXY_HEADER_TIMEOUT, net::read_proxy_header(&mut tcp)).await {
                Ok(Ok(Proxied::Remote(addr))) => addr.ip(),
                Ok(Ok(Proxied::Local)) => peer.ip(),
                Ok(Err(e)) => return debug!(%peer, error = %e, "no valid PROXY header"),
                Err(_) => return debug!(%peer, "PROXY header timeout"),
            },
            Front::Tls(_) => peer.ip(),
        };
        let stream: Box<dyn Transport> = match &*self.front {
            Front::Proxy => Box::new(tcp),
            Front::Tls(acceptor) => match tokio::time::timeout(TLS_HANDSHAKE_TIMEOUT, acceptor.accept(tcp)).await {
                Ok(Ok(tls)) => Box::new(tls),
                _ => return debug!(%client, "TLS handshake failed"),
            },
        };
        let id = self.ids.fetch_add(1, Ordering::Relaxed);
        let Some(ticket) = self.admission.admit(client) else {
            info!(session = id, %client, "too many connections from client");
            return refuse(stream, protocol).await;
        };
        info!(session = id, %client, ?protocol, "connected");
        let started = tokio::time::Instant::now();
        let conn = Conn {
            client,
            id,
            budgets: Budgets::new(&self.shared.totals, &ticket.share),
            preauth: Some(preauth),
        };
        match protocol {
            Protocol::Imap => imap::serve(stream, self.shared.clone(), conn).await,
            Protocol::Smtp => smtp::serve(stream, self.shared.clone(), conn).await,
        }
        info!(session = id, seconds = started.elapsed().as_secs(), "closed");
    }
}

async fn refuse(mut stream: Box<dyn Transport>, protocol: Protocol) {
    let line: &[u8] = match protocol {
        Protocol::Imap => b"* BYE Too many connections from your address\r\n",
        Protocol::Smtp => b"421 4.7.0 Too many connections from your address\r\n",
    };
    let _ = tokio::time::timeout(HEALTH_TIMEOUT, async {
        let _ = stream.write_all(line).await;
        let _ = stream.shutdown().await;
    })
    .await;
}

/// `GET /health` answers 200 until shutdown starts, then 503 until the process exits.
async fn health_server(listener: TcpListener, shutdown: CancellationToken) {
    loop {
        let Ok((mut tcp, _)) = listener.accept().await else {
            continue;
        };
        let stopping = shutdown.is_cancelled();
        tokio::spawn(async move {
            let _ = tokio::time::timeout(HEALTH_TIMEOUT, async {
                let mut buf = Vec::new();
                let mut chunk = [0u8; 512];
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") && buf.len() < HEALTH_REQUEST_LIMIT {
                    match tcp.read(&mut chunk).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                let status = if !buf.starts_with(b"GET /health ") {
                    "404 Not Found"
                } else if stopping {
                    "503 Service Unavailable"
                } else {
                    "200 OK"
                };
                let body = format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                let _ = tcp.write_all(body.as_bytes()).await;
                let _ = tcp.shutdown().await;
            })
            .await;
        });
    }
}
