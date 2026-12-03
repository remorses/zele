//! Network edges: the PROXY protocol v2 header from Fly's proxy, the SSRF filter for Worker addresses, and per-IP
//! admission (connection counts and the growing delay after failed logins).

use crate::conn::ClientShare;
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::io::{AsyncRead, AsyncReadExt};

const PROXY_SIGNATURE: [u8; 12] = *b"\r\n\r\n\0\r\nQUIT\n";
/// Address block plus TLVs. Fly sends 12 or 36 address bytes and no TLVs.
const PROXY_MAX_REST: usize = 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum ProxyError {
    Signature,
    Version,
    Family,
    TooLong,
    Short,
}

/// Where a proxied connection comes from. LOCAL is a connection the proxy opened itself (a health probe).
#[derive(Debug, PartialEq, Eq)]
pub enum Proxied {
    Remote(SocketAddr),
    Local,
}

/// The length of the rest of the header, from its fixed 16 bytes.
pub fn proxy_rest_len(head: &[u8; 16]) -> Result<usize, ProxyError> {
    if head[..12] != PROXY_SIGNATURE {
        return Err(ProxyError::Signature);
    }
    if head[12] >> 4 != 2 || head[12] & 0x0f > 1 {
        return Err(ProxyError::Version);
    }
    let len = usize::from(u16::from_be_bytes([head[14], head[15]]));
    if len > PROXY_MAX_REST {
        return Err(ProxyError::TooLong);
    }
    Ok(len)
}

pub fn proxy_source(head: &[u8; 16], rest: &[u8]) -> Result<Proxied, ProxyError> {
    if head[12] & 0x0f == 0 {
        return Ok(Proxied::Local);
    }
    let port = |at: usize| u16::from_be_bytes([rest[at], rest[at + 1]]);
    match head[13] {
        // TCP over IPv4: source, destination, source port, destination port.
        0x11 => {
            if rest.len() < 12 {
                return Err(ProxyError::Short);
            }
            let ip = Ipv4Addr::new(rest[0], rest[1], rest[2], rest[3]);
            Ok(Proxied::Remote(SocketAddr::new(ip.into(), port(8))))
        }
        0x21 => {
            if rest.len() < 36 {
                return Err(ProxyError::Short);
            }
            let mut octets = [0u8; 16];
            octets.copy_from_slice(&rest[..16]);
            Ok(Proxied::Remote(SocketAddr::new(
                Ipv6Addr::from(octets).into(),
                port(32),
            )))
        }
        _ => Err(ProxyError::Family),
    }
}

pub async fn read_proxy_header(stream: &mut (impl AsyncRead + Unpin)) -> anyhow::Result<Proxied> {
    let mut head = [0u8; 16];
    stream.read_exact(&mut head).await?;
    let len = proxy_rest_len(&head).map_err(|e| anyhow::anyhow!("PROXY header: {e:?}"))?;
    let mut rest = vec![0u8; len];
    stream.read_exact(&mut rest).await?;
    proxy_source(&head, &rest).map_err(|e| anyhow::anyhow!("PROXY header: {e:?}"))
}

/// Whether the gateway may connect to this address: refuses loopback, private (RFC 1918), CGNAT, link-local,
/// unique-local IPv6 (fc00::/7, which holds Fly's fdaa::/16), unspecified, multicast, documentation and reserved
/// ranges. IPv6 forms that embed an IPv4 address are checked by that address.
pub fn is_public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => is_public_v6(v6),
    }
}

fn is_public_v4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..128).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..32).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 198 && (18..20).contains(&b))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113))
}

fn is_public_v6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    let embedded = |hi: u16, lo: u16| Ipv4Addr::from((u32::from(hi) << 16) | u32::from(lo));
    match s {
        // ::ffff:a.b.c.d (mapped) and 64:ff9b::a.b.c.d (NAT64).
        [0, 0, 0, 0, 0, 0xffff, hi, lo] | [0x64, 0xff9b, 0, 0, 0, 0, hi, lo] => is_public_v4(embedded(hi, lo)),
        // 6to4 carries its IPv4 address in the second and third segments.
        [0x2002, hi, lo, ..] => is_public_v4(embedded(hi, lo)),
        // ::/96 holds ::, ::1 and the deprecated IPv4-compatible form.
        [0, 0, 0, 0, 0, 0, _, _] => false,
        _ => {
            let first = s[0];
            !(first & 0xfe00 == 0xfc00 // unique local fc00::/7
                || first & 0xffc0 == 0xfe80 // link-local fe80::/10
                || first & 0xffc0 == 0xfec0 // site-local fec0::/10
                || first & 0xff00 == 0xff00 // multicast
                || (first == 0x2001 && s[1] == 0x0db8) // documentation
                || (first == 0x2001 && s[1] == 0)) // Teredo
        }
    }
}

/// The Worker host for a login address: `zele-mail.<domain>`. Only lowercase LDH labels pass, so the host is never an IP
/// literal or anything a URL parser reads differently.
pub fn worker_host(address: &str) -> Option<String> {
    const MAX_DOMAIN: usize = 253;
    const MAX_LABEL: usize = 63;
    let (local, domain) = address.rsplit_once('@')?;
    if local.is_empty() || domain.len() > MAX_DOMAIN || !domain.contains('.') {
        return None;
    }
    let label_ok = |l: &str| {
        !l.is_empty()
            && l.len() <= MAX_LABEL
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    };
    if !domain.split('.').all(label_ok) {
        return None;
    }
    Some(format!("zele-mail.{domain}"))
}

/// Why the gateway will not call a login's Worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Unreachable {
    /// The login's domain is not a plain DNS name.
    BadAddress,
    /// The Worker host does not resolve.
    DnsFailed,
    /// It resolves to an address the gateway must not call (SSRF filter).
    AddressRefused,
}

/// Resolves a host and returns its addresses only when every one of them is public.
pub async fn resolve_public(host: &str, port: u16) -> Result<Vec<SocketAddr>, Unreachable> {
    let addrs: Vec<SocketAddr> = match tokio::net::lookup_host((host, port)).await {
        Ok(addrs) => addrs.collect(),
        Err(_) => return Err(Unreachable::DnsFailed),
    };
    if addrs.is_empty() {
        return Err(Unreachable::DnsFailed);
    }
    if !addrs.iter().all(|a| is_public(a.ip())) {
        return Err(Unreachable::AddressRefused);
    }
    Ok(addrs)
}

/// Clients are counted by IPv4 address or by IPv6 /64, the block one host usually holds.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct ClientKey(IpAddr);

impl ClientKey {
    pub fn of(ip: IpAddr) -> Self {
        match ip.to_canonical() {
            IpAddr::V6(v6) => {
                let s = v6.segments();
                Self(IpAddr::V6(Ipv6Addr::new(s[0], s[1], s[2], s[3], 0, 0, 0, 0)))
            }
            v4 => Self(v4),
        }
    }
}

/// The IPv6 /48 of an address, the block one site usually holds. None for IPv4.
fn site_of(ip: IpAddr) -> Option<Ipv6Addr> {
    match ip.to_canonical() {
        IpAddr::V6(v6) => {
            let s = v6.segments();
            Some(Ipv6Addr::new(s[0], s[1], s[2], 0, 0, 0, 0, 0))
        }
        IpAddr::V4(_) => None,
    }
}

/// Open connections per client and per IPv6 site, and each client's share of the shared budgets.
pub struct Admission {
    per_client: usize,
    per_site: usize,
    open: Mutex<Open>,
}

#[derive(Default)]
struct Open {
    clients: HashMap<ClientKey, (usize, Arc<ClientShare>)>,
    sites: HashMap<Ipv6Addr, usize>,
}

/// One admitted connection. The client's share lives while the client has a connection open.
pub struct Ticket {
    admission: Arc<Admission>,
    key: ClientKey,
    site: Option<Ipv6Addr>,
    pub share: Arc<ClientShare>,
}

impl Admission {
    pub fn new(per_client: usize, per_site: usize) -> Arc<Self> {
        Arc::new(Self {
            per_client,
            per_site,
            open: Mutex::new(Open::default()),
        })
    }

    pub fn admit(self: &Arc<Self>, ip: IpAddr) -> Option<Ticket> {
        let key = ClientKey::of(ip);
        let site = site_of(ip);
        let mut open = self.open.lock().unwrap_or_else(|e| e.into_inner());
        let client_full = open.clients.get(&key).is_some_and(|(n, _)| *n >= self.per_client);
        let site_full = site.is_some_and(|s| open.sites.get(&s).is_some_and(|n| *n >= self.per_site));
        if client_full || site_full {
            return None;
        }
        if let Some(s) = site {
            *open.sites.entry(s).or_insert(0) += 1;
        }
        let (n, share) = open
            .clients
            .entry(key)
            .or_insert_with(|| (0, Arc::new(ClientShare::new())));
        *n += 1;
        Some(Ticket {
            admission: self.clone(),
            key,
            site,
            share: share.clone(),
        })
    }
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let mut open = self.admission.open.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((n, _)) = open.clients.get_mut(&self.key) {
            *n -= 1;
            if *n == 0 {
                open.clients.remove(&self.key);
            }
        }
        if let Some(site) = self.site
            && let Some(n) = open.sites.get_mut(&site)
        {
            *n -= 1;
            if *n == 0 {
                open.sites.remove(&site);
            }
        }
    }
}

const FIRST_FAILURE_DELAY: Duration = Duration::from_secs(1);
const MAX_FAILURE_DELAY: Duration = Duration::from_secs(30);
/// Failures older than this are forgotten.
const FAILURE_MEMORY: Duration = Duration::from_secs(15 * 60);
/// Clients remembered at most, over both generations.
const MAX_TRACKED_CLIENTS: usize = 100_000;

/// The wait before answering the n-th failed login of a client: 1 s, 2 s, 4 s, ... up to 30 s.
pub fn failure_delay(failures: u32) -> Duration {
    let doubling = failures.saturating_sub(1).min(16);
    FIRST_FAILURE_DELAY.saturating_mul(1 << doubling).min(MAX_FAILURE_DELAY)
}

/// Failed logins per client, for a growing delay. Successful logins do not reset it, so one valid account
/// can't be used to clear the count while guessing others.
///
/// Two generations keep it bounded without scanning: new failures go to `current`; when it is full or older than
/// FAILURE_MEMORY it becomes `previous` and the old `previous` is dropped whole.
#[derive(Default)]
pub struct Penalty {
    failures: Mutex<Generations>,
}

#[derive(Default)]
struct Generations {
    current: HashMap<ClientKey, (u32, Instant)>,
    previous: HashMap<ClientKey, (u32, Instant)>,
    started: Option<Instant>,
}

impl Penalty {
    /// Records a failure and returns how long to wait before answering it.
    pub fn fail(&self, ip: IpAddr, now: Instant) -> Duration {
        let mut g = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        let expired = g.started.is_none_or(|t| now.duration_since(t) >= FAILURE_MEMORY);
        if expired || g.current.len() >= MAX_TRACKED_CLIENTS / 2 {
            g.previous = std::mem::take(&mut g.current);
            g.started = Some(now);
        }
        let key = ClientKey::of(ip);
        let (count, last) = g
            .current
            .get(&key)
            .or_else(|| g.previous.get(&key))
            .copied()
            .unwrap_or((0, now));
        let count = if now.duration_since(last) >= FAILURE_MEMORY {
            1
        } else {
            count.saturating_add(1)
        };
        g.current.insert(key, (count, now));
        failure_delay(count)
    }

    #[cfg(test)]
    fn tracked(&self) -> usize {
        let g = self.failures.lock().unwrap_or_else(|e| e.into_inner());
        g.current.len() + g.previous.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn only_public_addresses_pass() {
        for blocked in [
            "0.0.0.0",
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "172.31.255.255",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.127.255.255",
            "224.0.0.1",
            "255.255.255.255",
            "192.0.2.1",
            "198.18.0.1",
            "::",
            "::1",
            "fdaa::3",
            "fc00::1",
            "fe80::1",
            "fec0::1",
            "ff02::1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "64:ff9b::a9fe:a9fe",
            "2002:0a00:0001::",
            "2001:db8::1",
            "2001::1",
            "::127.0.0.1",
        ] {
            assert!(!is_public(ip(blocked)), "{blocked} must be refused");
        }
        for allowed in [
            "1.1.1.1",
            "104.16.0.1",
            "172.32.0.1",
            "100.128.0.1",
            "192.169.0.1",
            "2606:4700::6810:84e5",
            "::ffff:1.1.1.1",
            "2002:0101:0101::",
        ] {
            assert!(is_public(ip(allowed)), "{allowed} must pass");
        }
    }

    #[test]
    fn worker_host_accepts_only_plain_domains() {
        assert_eq!(
            worker_host("hello@example.com").as_deref(),
            Some("zele-mail.example.com")
        );
        assert_eq!(worker_host("a@b.co.uk").as_deref(), Some("zele-mail.b.co.uk"));
        for bad in [
            "hello@localhost",
            "hello@127.0.0.1.nip",
            "@example.com",
            "hello@",
            "hello@Example.com",
            "hello@exa_mple.com",
            "hello@-x.com",
            "hello@x..com",
            "hello@x.com.",
            "hello@[1.2.3.4]",
            "hello@x.com/path",
            "hello@x.com:80",
            "noat",
        ] {
            let expected = bad == "hello@127.0.0.1.nip";
            assert_eq!(worker_host(bad).is_some(), expected, "{bad}");
        }
    }

    #[test]
    fn proxy_v2_headers_parse() {
        let mut v4 = PROXY_SIGNATURE.to_vec();
        v4.extend([0x21, 0x11, 0, 12, 203, 0, 114, 5, 10, 0, 0, 1, 0x1f, 0x90, 0x03, 0xe1]);
        let head: [u8; 16] = v4[..16].try_into().unwrap();
        assert_eq!(proxy_rest_len(&head), Ok(12));
        assert_eq!(
            proxy_source(&head, &v4[16..]),
            Ok(Proxied::Remote("203.0.114.5:8080".parse().unwrap()))
        );

        let mut v6 = PROXY_SIGNATURE.to_vec();
        v6.extend([0x21, 0x21, 0, 36]);
        v6.extend(ip("2001:4860::8888").to_string().parse::<Ipv6Addr>().unwrap().octets());
        v6.extend([0u8; 16]);
        v6.extend([0x01, 0xbb, 0x03, 0xe1]);
        let head: [u8; 16] = v6[..16].try_into().unwrap();
        assert_eq!(proxy_rest_len(&head), Ok(36));
        assert_eq!(
            proxy_source(&head, &v6[16..]),
            Ok(Proxied::Remote("[2001:4860::8888]:443".parse().unwrap()))
        );

        let mut local = PROXY_SIGNATURE.to_vec();
        local.extend([0x20, 0x00, 0, 0]);
        let head: [u8; 16] = local[..16].try_into().unwrap();
        assert_eq!(proxy_source(&head, &[]), Ok(Proxied::Local));

        let mut v1: [u8; 16] = *b"PROXY TCP4 1.2.3";
        assert_eq!(proxy_rest_len(&v1), Err(ProxyError::Signature));
        v1[..12].copy_from_slice(&PROXY_SIGNATURE);
        v1[12] = 0x11;
        assert_eq!(proxy_rest_len(&v1), Err(ProxyError::Version));
        v1[12] = 0x21;
        v1[14] = 0xff;
        assert_eq!(proxy_rest_len(&v1), Err(ProxyError::TooLong));
        let unix: [u8; 16] = [&PROXY_SIGNATURE[..], &[0x21, 0x31, 0, 0]].concat().try_into().unwrap();
        assert_eq!(proxy_source(&unix, &[]), Err(ProxyError::Family));
        let short: [u8; 16] = [&PROXY_SIGNATURE[..], &[0x21, 0x11, 0, 4]].concat().try_into().unwrap();
        assert_eq!(proxy_source(&short, &[1, 2, 3, 4]), Err(ProxyError::Short));
    }

    #[tokio::test]
    async fn a_host_resolving_to_loopback_is_refused() {
        assert_eq!(resolve_public("localhost", 443).await, Err(Unreachable::AddressRefused));
    }

    #[test]
    fn admission_counts_per_client_ipv6_per_64_and_per_48() {
        let a = Admission::new(2, 3);
        let t1 = a.admit(ip("2001:db8:1:2::1")).unwrap();
        let t2 = a.admit(ip("2001:db8:1:2::ffff")).unwrap();
        assert!(Arc::ptr_eq(&t1.share, &t2.share), "one share per client");
        assert!(a.admit(ip("2001:db8:1:2:3::")).is_none());
        let t3 = a.admit(ip("2001:db8:1:3::1")).unwrap();
        assert!(!Arc::ptr_eq(&t1.share, &t3.share));
        // The /48 is full now, though this /64 has no connection yet.
        assert!(a.admit(ip("2001:db8:1:4::1")).is_none());
        assert!(a.admit(ip("2001:db8:2::1")).is_some());
        drop(t1);
        assert!(a.admit(ip("2001:db8:1:2::9")).is_some());
        let v4 = Admission::new(1, 1);
        let _a = v4.admit(ip("198.51.100.1")).unwrap();
        assert!(v4.admit(ip("198.51.100.2")).is_some(), "IPv4 has no site limit");
        assert_eq!(ClientKey::of(ip("::ffff:1.2.3.4")), ClientKey::of(ip("1.2.3.4")));
    }

    #[test]
    fn failed_logins_wait_longer_each_time_and_are_forgotten() {
        assert_eq!(failure_delay(1), Duration::from_secs(1));
        assert_eq!(failure_delay(3), Duration::from_secs(4));
        assert_eq!(failure_delay(100), MAX_FAILURE_DELAY);
        let p = Penalty::default();
        let t = Instant::now();
        let client = ip("198.51.100.7");
        assert_eq!(p.fail(client, t), Duration::from_secs(1));
        assert_eq!(p.fail(client, t), Duration::from_secs(2));
        assert_eq!(p.fail(ip("198.51.100.8"), t), Duration::from_secs(1));
        assert_eq!(p.fail(client, t + FAILURE_MEMORY), Duration::from_secs(1));
    }

    #[test]
    fn the_failure_map_stays_bounded_and_keeps_recent_clients() {
        let p = Penalty::default();
        let t = Instant::now();
        let client = ip("198.51.100.7");
        assert_eq!(p.fail(client, t), Duration::from_secs(1));
        for n in 0..MAX_TRACKED_CLIENTS as u32 * 2 {
            p.fail(IpAddr::V4(Ipv4Addr::from(0x0a00_0000 + n)), t);
            assert!(p.tracked() <= MAX_TRACKED_CLIENTS);
        }
        let p = Penalty::default();
        p.fail(client, t);
        // A rotation by time keeps the client in the previous generation.
        assert_eq!(p.fail(client, t + FAILURE_MEMORY / 2), Duration::from_secs(2));
        p.fail(ip("198.51.100.8"), t + FAILURE_MEMORY + Duration::from_secs(1));
        assert_eq!(
            p.fail(client, t + FAILURE_MEMORY + Duration::from_secs(2)),
            Duration::from_secs(4)
        );
    }
}
