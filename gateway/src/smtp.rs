//! SMTP submission (RFC 6409) over implicit TLS. The message is spooled to an anonymous file while it arrives and
//! posted once to the Worker's /submit. A submission is never retried, and an outcome the gateway can't know is
//! answered 554, never 4xx, so mail apps don't send it again (docs/send-safety.md).
//!
//! The DATA decoder and the From and Sender header check are adapted from third-party code
//! (MIT, Copyright (c) 2026 Anomaly Innovations, Inc., see NOTICE).

use crate::{
    conn::{
        self, BUDGET_WAIT, BareLineEnds, CHUNK_TIMEOUT, Conn, Io, Login, PREAUTH_TIMEOUT, ReadError, Shared, Transport,
    },
    worker::{MAX_MESSAGE_BYTES, Submitted, Worker, WorkerError},
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use mail_parser::MessageParser;
use smtp_proto::{AUTH_LOGIN, AUTH_PLAIN, MAIL_BODY_7BIT, MAIL_BODY_8BITMIME, Request};
use std::{io, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncSeekExt, AsyncWriteExt},
    time::Instant,
};
use tracing::{info, warn};
use zeroize::Zeroizing;

const MAX_RECIPIENTS: usize = 50;
const MAX_LINE: usize = 4 << 10;
const IDLE_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const MAX_BAD_COMMANDS: u32 = 20;
/// What the From and Sender check reads of a message, kept in memory beside the spool.
const HEAD: usize = 64 << 10;
/// Longest Worker message put in a reply.
const MAX_REPLY_TEXT: usize = 200;
/// A DATA spool grows its place in the spool budget by this much at a time.
const SPOOL_STEP_KIB: u32 = 1024;

/// Where the DATA decoder is between chunks (RFC 5321 4.5.2 dot-unstuffing). A message ends only at CRLF.CRLF, or
/// at .CRLF as its very first line; a bare CR or LF is an ordinary byte.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum Decoder {
    /// At the very start, or right after CRLF.
    #[default]
    LineStart,
    Text,
    /// Right after a CR, which has been kept.
    Cr,
    /// Right after a dot that begins a line: not kept.
    Dot,
    /// Right after a dot that begins a line, and a CR: neither has been kept.
    DotCr,
}

impl Decoder {
    /// Decodes `src` into `out` and returns how many bytes it used and whether the message ended there.
    fn decode(&mut self, src: &[u8], out: &mut Vec<u8>) -> (usize, bool) {
        let mut at = 0;
        while at < src.len() {
            let b = src[at];
            match (*self, b) {
                (Self::LineStart, b'.') => *self = Self::Dot,
                (Self::Dot, b'\r') => *self = Self::DotCr,
                // The dot is gone; this byte is read again as text.
                (Self::Dot, _) => {
                    *self = Self::Text;
                    continue;
                }
                (Self::DotCr, b'\n') => {
                    *self = Self::LineStart;
                    return (at + 1, true);
                }
                // The dot is gone and its CR is text; this byte is read again after that CR.
                (Self::DotCr, _) => {
                    out.push(b'\r');
                    *self = Self::Cr;
                    continue;
                }
                (Self::Cr, b'\n') => {
                    out.push(b'\n');
                    *self = Self::LineStart;
                }
                (_, b'\r') => {
                    out.push(b'\r');
                    *self = Self::Cr;
                }
                _ => {
                    let n = memchr::memchr(b'\r', &src[at..]).unwrap_or(src.len() - at);
                    out.extend_from_slice(&src[at..at + n]);
                    *self = Self::Text;
                    at += n;
                    continue;
                }
            }
            at += 1;
        }
        (at, false)
    }
}

/// The DATA reply for a submit outcome (docs/imap-gateway.md, Errors), and whether the session must end.
fn submit_reply(result: &Result<Option<Submitted>, WorkerError>) -> (String, bool) {
    const UNCERTAIN: &str = "554 5.0.0 Delivery status unknown, not sent again";
    let reply = match result {
        // A success status is acceptance even when the details can't be read.
        Ok(None) => "250 2.0.0 Accepted".into(),
        Ok(Some(s)) if s.accepted.is_empty() => format!("550 5.1.1 {}", text_or(&s.message, "No recipient accepted")),
        Ok(Some(s)) => match &s.message {
            Some(m) => format!("250 2.0.0 Accepted; {}", clean(m)),
            None => "250 2.0.0 Accepted".into(),
        },
        Err(WorkerError::Refused { status, message, .. }) => match *status {
            // The gateway checked the sender and recipients, so a 400 is about the message itself.
            400 => format!("554 5.6.0 {}", text_or_str(message, "Message refused")),
            401 => return ("535 5.7.8 App password no longer valid".into(), true),
            403 => "550 5.7.1 Sender not allowed".into(),
            409 => "250 2.0.0 Already sent, not sent again".into(),
            413 => "552 5.3.4 Message is larger than 25 MiB".into(),
            422 => format!("550 5.7.0 {}", text_or_str(message, "Refused by the mail service")),
            429 => "451 4.7.0 Too many messages, try again later".into(),
            // Any other status, 5xx included: the Worker may fail after Cloudflare accepted the mail, so the
            // outcome is unknown and must not invite a retry.
            _ => UNCERTAIN.into(),
        },
        // The connection was never made, so nothing reached the Worker.
        Err(WorkerError::Transport { connect: true, .. } | WorkerError::Unreachable(_)) => {
            "451 4.4.1 Mail server unreachable, try again later".into()
        }
        Err(_) => UNCERTAIN.into(),
    };
    (reply, false)
}

/// Worker text made safe for one reply line.
fn clean(text: &str) -> String {
    let mut out: String = text
        .chars()
        .map(|c| if c.is_ascii_graphic() { c } else { ' ' })
        .collect();
    out.truncate(MAX_REPLY_TEXT);
    out.trim().to_owned()
}

fn text_or(text: &Option<String>, fallback: &str) -> String {
    text.as_deref()
        .map(clean)
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| fallback.into())
}

fn text_or_str(text: &str, fallback: &str) -> String {
    Some(clean(text))
        .filter(|t| !t.is_empty())
        .unwrap_or_else(|| fallback.into())
}

/// Exactly one From with exactly one address, the login's, and at most one Sender, also the login's.
fn headers_owned(head: &[u8], address: &str) -> bool {
    let Some(m) = MessageParser::new().parse_headers(head) else {
        return false;
    };
    let (mut from, mut sender) = (0, 0);
    for h in m.headers().iter() {
        let name = h.raw_name();
        if name.eq_ignore_ascii_case("From") {
            from += 1;
        } else if name.eq_ignore_ascii_case("Sender") {
            sender += 1;
        } else {
            continue;
        }
        let Some(list) = h.value().as_address() else {
            return false;
        };
        let mut mailboxes = list.mailboxes();
        let first = mailboxes.next().and_then(|m| m.address());
        if !first.is_some_and(|a| a.eq_ignore_ascii_case(address)) || mailboxes.next().is_some() {
            return false;
        }
    }
    from == 1 && sender <= 1
}

struct Received {
    spool: tokio::fs::File,
    /// The spool's place in the spool budget, until the submit ends.
    _held: conn::Reservation,
    head: Vec<u8>,
    size: u64,
    too_large: bool,
    /// A CR or LF that is not part of CRLF.
    bare_line_end: bool,
    /// The spool budget stayed full: the rest of the message was read and dropped.
    busy: bool,
}

struct Session {
    io: Io,
    shared: Arc<Shared>,
    conn: Conn,
    started: Instant,
    ehlo: bool,
    login: Option<(Worker, String)>,
    from: Option<String>,
    rcpt: Vec<String>,
    bad: u32,
}

enum Flow {
    Continue,
    Close,
}

pub async fn serve(stream: Box<dyn Transport>, shared: Arc<Shared>, conn: Conn) {
    let io = Io::new(stream, shared.shutdown.clone());
    let mut s = Session {
        io,
        shared,
        conn,
        started: Instant::now(),
        ehlo: false,
        login: None,
        from: None,
        rcpt: vec![],
        bad: 0,
    };
    let banner = format!("220 {} ESMTP zele mail ready\r\n", s.shared.hostname);
    if s.io.send(banner.as_bytes()).await.is_err() || s.io.flush().await.is_err() {
        return;
    }
    loop {
        let line = match s.io.line(MAX_LINE, s.read_timeout()).await {
            Ok(line) => Zeroizing::new(line),
            Err(ReadError::Shutdown) => return s.io.close_with("421 4.3.2 Server restarting, try again\r\n").await,
            Err(ReadError::Timeout) => return s.io.close_with("421 4.4.2 Idle for too long\r\n").await,
            Err(ReadError::TooLong) => return s.io.close_with("500 5.5.2 Line too long\r\n").await,
            Err(ReadError::Closed | ReadError::Io(_)) => return,
        };
        match s.command(&line).await {
            Ok(Flow::Continue) if s.io.flush().await.is_ok() => {}
            _ => return,
        }
    }
}

impl Session {
    fn read_timeout(&self) -> Duration {
        if self.login.is_some() {
            IDLE_TIMEOUT
        } else {
            PREAUTH_TIMEOUT.saturating_sub(self.started.elapsed())
        }
    }

    async fn reply(&mut self, line: &str) -> io::Result<Flow> {
        self.io.send(format!("{line}\r\n").as_bytes()).await?;
        Ok(Flow::Continue)
    }

    async fn command(&mut self, line: &[u8]) -> io::Result<Flow> {
        let Ok(req) = Request::parse(&mut line.iter()) else {
            self.bad += 1;
            if self.bad > MAX_BAD_COMMANDS {
                self.io.close_with("421 4.7.0 Too many bad commands\r\n").await;
                return Ok(Flow::Close);
            }
            return self.reply("500 5.5.2 Syntax error").await;
        };
        match req {
            Request::Ehlo { .. } => {
                self.ehlo = true;
                self.reset();
                let auth = if self.login.is_some() {
                    ""
                } else {
                    "250-AUTH PLAIN LOGIN\r\n"
                };
                let text = format!(
                    "250-{}\r\n{auth}250-PIPELINING\r\n250-SIZE {MAX_MESSAGE_BYTES}\r\n250-8BITMIME\r\n250 ENHANCEDSTATUSCODES",
                    self.shared.hostname
                );
                self.reply(&text).await
            }
            Request::Helo { .. } => {
                self.ehlo = true;
                self.reset();
                let text = format!("250 {}", self.shared.hostname);
                self.reply(&text).await
            }
            Request::Quit => {
                self.io.close_with("221 2.0.0 Bye\r\n").await;
                Ok(Flow::Close)
            }
            Request::Noop { .. } => self.reply("250 2.0.0 OK").await,
            Request::Rset => {
                self.reset();
                self.reply("250 2.0.0 OK").await
            }
            Request::StartTls => self.reply("503 5.5.1 TLS is already on").await,
            Request::Vrfy { .. } => self.reply("252 2.5.0 Cannot verify, send and see").await,
            Request::Auth { .. } if !self.ehlo => self.reply("503 5.5.1 Send EHLO first").await,
            Request::Auth { .. } if self.login.is_some() => self.reply("503 5.5.1 Already logged in").await,
            Request::Auth {
                mechanism,
                initial_response,
            } => {
                let initial = Zeroizing::new(initial_response.into_owned());
                self.auth(mechanism, &initial).await
            }
            Request::Mail { .. } | Request::Rcpt { .. } | Request::Data if self.login.is_none() => {
                self.reply("530 5.7.0 Authentication required").await
            }
            Request::Mail { from } => {
                if self.from.is_some() {
                    return self.reply("503 5.5.1 Sender already given").await;
                }
                if from.size as u64 > MAX_MESSAGE_BYTES {
                    return self.reply("552 5.3.4 Message is larger than 25 MiB").await;
                }
                let unsupported = from.flags & !(MAIL_BODY_7BIT | MAIL_BODY_8BITMIME) != 0
                    || from.env_id.is_some()
                    || from.trans_id.is_some()
                    || from.solicit.is_some()
                    || from.mtrk.is_some()
                    || from.hold_for != 0
                    || from.hold_until != 0
                    || from.mt_priority != 0
                    || from.by != 0;
                if unsupported {
                    return self.reply("555 5.5.4 Unsupported MAIL parameter").await;
                }
                let own = self.login.as_ref().map(|(_, a)| a.as_str()).unwrap_or_default();
                if !from.address.eq_ignore_ascii_case(own) {
                    return self.reply(&format!("553 5.7.1 Send as {own} only")).await;
                }
                self.from = Some(own.to_owned());
                self.reply("250 2.1.0 Sender OK").await
            }
            Request::Rcpt { .. } if self.from.is_none() => self.reply("503 5.5.1 MAIL first").await,
            Request::Rcpt { to } => {
                if to.flags != 0 || to.orcpt.is_some() || to.rrvs != 0 {
                    return self.reply("555 5.5.4 Unsupported RCPT parameter").await;
                }
                if self.rcpt.len() >= MAX_RECIPIENTS {
                    return self.reply("452 4.5.3 Too many recipients").await;
                }
                let valid = to.address.is_ascii()
                    && to.address.contains('@')
                    && !to.address.bytes().any(|b| b <= b' ' || b == 0x7f);
                if !valid {
                    return self.reply("553 5.1.3 Invalid recipient address").await;
                }
                self.rcpt.push(to.address.into_owned());
                self.reply("250 2.1.5 Recipient OK").await
            }
            Request::Data if self.rcpt.is_empty() => self.reply("503 5.5.1 RCPT first").await,
            Request::Data => self.data().await,
            _ => self.reply("502 5.5.1 Command not implemented").await,
        }
    }

    fn reset(&mut self) {
        self.from = None;
        self.rcpt.clear();
    }

    async fn auth(&mut self, mechanism: u64, initial: &str) -> io::Result<Flow> {
        let decode = |s: &[u8]| Zeroizing::new(STANDARD.decode(s.trim_ascii()).unwrap_or_default());
        let (user, password) = match mechanism {
            AUTH_PLAIN => {
                let message = if initial.is_empty() {
                    match self.challenge("334 ").await? {
                        Some(r) => r,
                        None => return self.reply("501 5.7.0 Authentication cancelled").await,
                    }
                } else {
                    decode(initial.as_bytes())
                };
                let parts: Vec<&[u8]> = message.split(|&b| b == 0).collect();
                match parts[..] {
                    [authz, user, password] if authz.is_empty() || authz == user => {
                        (Zeroizing::new(user.to_vec()), Zeroizing::new(password.to_vec()))
                    }
                    _ => (Zeroizing::new(vec![]), Zeroizing::new(vec![])),
                }
            }
            AUTH_LOGIN => {
                let user = if initial.is_empty() {
                    match self.challenge("334 VXNlcm5hbWU6").await? {
                        Some(u) => u,
                        None => return self.reply("501 5.7.0 Authentication cancelled").await,
                    }
                } else {
                    decode(initial.as_bytes())
                };
                match self.challenge("334 UGFzc3dvcmQ6").await? {
                    Some(p) => (user, p),
                    None => return self.reply("501 5.7.0 Authentication cancelled").await,
                }
            }
            _ => return self.reply("504 5.5.4 Use AUTH PLAIN or LOGIN").await,
        };
        if user.is_empty() {
            self.shared.failed_login(&self.conn, "smtp", "", "bad_sasl").await;
            return self.reply("535 5.7.8 Authentication failed").await;
        }
        match self.shared.login(&self.conn, "smtp", &user, &password).await {
            Login::Ok { worker, address } => {
                self.login = Some((worker, address));
                // Logged in: the connection leaves the smaller pool of connections that have not.
                self.conn.preauth = None;
                self.reply("235 2.7.0 Authenticated").await
            }
            Login::Refused => self.reply("535 5.7.8 Authentication failed").await,
            Login::Unavailable => self.reply("454 4.7.0 Temporary authentication failure").await,
        }
    }

    /// Sends a SASL challenge and returns the decoded answer; None when the client cancels with `*`.
    async fn challenge(&mut self, prompt: &str) -> io::Result<Option<Zeroizing<Vec<u8>>>> {
        self.io.send(format!("{prompt}\r\n").as_bytes()).await?;
        self.io.flush().await?;
        let line = match self.io.line(MAX_LINE, self.read_timeout()).await {
            Ok(line) => Zeroizing::new(line),
            Err(ReadError::Io(e)) => return Err(e),
            Err(_) => return Err(io::Error::new(io::ErrorKind::TimedOut, "no SASL answer")),
        };
        let text = line.trim_ascii();
        if text == b"*" {
            return Ok(None);
        }
        Ok(Some(Zeroizing::new(STANDARD.decode(text).unwrap_or_default())))
    }

    /// Reads DATA to its end into a spool. Past a limit (size, spool budget) it keeps reading to the end of the
    /// message and drops the rest, so the reply comes at the right place in the stream.
    async fn receive(&mut self) -> Result<Received, ReadError> {
        let mut spool = conn::spool()?;
        let mut held = self.conn.budgets.spool.empty();
        let mut head = Vec::new();
        let mut size = 0u64;
        let (mut too_large, mut busy) = (false, false);
        let mut bare = BareLineEnds::default();
        let mut decoder = Decoder::default();
        loop {
            let mut out = Vec::new();
            let ended = self
                .io
                .with_buffered(CHUNK_TIMEOUT, |buf| {
                    let (used, ended) = decoder.decode(buf, &mut out);
                    (used, ended)
                })
                .await?;
            size += out.len() as u64;
            bare.scan(&out);
            too_large |= size > MAX_MESSAGE_BYTES;
            if !too_large && !busy && conn::kib(size) > held.kib() {
                busy = !held.grow(SPOOL_STEP_KIB, BUDGET_WAIT).await;
            }
            if !too_large && !busy {
                let keep = HEAD.saturating_sub(head.len()).min(out.len());
                head.extend_from_slice(&out[..keep]);
                spool.write_all(&out).await?;
            }
            if ended {
                break;
            }
        }
        bare.end();
        spool.flush().await?;
        spool.rewind().await?;
        Ok(Received {
            spool,
            _held: held,
            head,
            size,
            too_large,
            bare_line_end: bare.found,
            busy,
        })
    }

    async fn data(&mut self) -> io::Result<Flow> {
        self.io.send(b"354 End data with <CR><LF>.<CR><LF>\r\n").await?;
        self.io.flush().await?;
        let message = match self.receive().await {
            Ok(m) => m,
            Err(ReadError::Io(e)) => return Err(e),
            Err(ReadError::Timeout) => {
                self.io.close_with("421 4.4.2 Timed out waiting for data\r\n").await;
                return Ok(Flow::Close);
            }
            Err(_) => return Ok(Flow::Close),
        };
        let from = self.from.take().unwrap_or_default();
        let to = std::mem::take(&mut self.rcpt);
        if message.too_large {
            return self.reply("552 5.3.4 Message is larger than 25 MiB").await;
        }
        if message.bare_line_end {
            return self
                .reply("554 5.6.0 Lines must end with CRLF; the message has a bare CR or LF")
                .await;
        }
        if message.busy {
            return self.reply("452 4.3.1 Server busy, try again later").await;
        }
        if !headers_owned(&message.head, &from) {
            return self.reply(&format!("550 5.7.1 The From header must be {from}")).await;
        }
        let Some((worker, _)) = &self.login else {
            return self.reply("530 5.7.0 Authentication required").await;
        };
        let result = worker.submit(&from, &to, message.spool, message.size).await;
        let (reply, close) = submit_reply(&result);
        match &result {
            Err(WorkerError::Refused { status: 409, .. }) => {
                info!(
                    session = self.conn.id,
                    "duplicate submit: the Worker already sent this Message-ID, answered 250"
                )
            }
            Ok(Some(s)) => info!(
                session = self.conn.id,
                accepted = s.accepted.len(),
                rejected = s.rejected.len(),
                "submitted"
            ),
            Ok(None) => info!(session = self.conn.id, "submitted, reply unreadable"),
            Err(e) => {
                warn!(session = self.conn.id, recipients = to.len(), error = %e, reply = &reply[..3], "submit failed")
            }
        }
        if close {
            self.io.close_with(&format!("{reply}\r\n")).await;
            return Ok(Flow::Close);
        }
        self.reply(&reply).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_all(chunks: &[&[u8]]) -> (Vec<u8>, Vec<u8>) {
        let mut d = Decoder::default();
        let mut out = vec![];
        for (n, chunk) in chunks.iter().enumerate() {
            let (used, ended) = d.decode(chunk, &mut out);
            if ended {
                let mut rest = chunk[used..].to_vec();
                for c in &chunks[n + 1..] {
                    rest.extend_from_slice(c);
                }
                return (out, rest);
            }
            assert_eq!(used, chunk.len());
        }
        panic!("no end of data")
    }

    #[test]
    fn dot_unstuffing_across_chunk_boundaries() {
        let wire: &[u8] = b"Subject: x\r\n\r\n..leading dot\r\n.\r\nnot end\r\nbare\n.\n.x\r\n\r\n.\r\nQUIT\r\n";
        let expected: &[u8] = b"Subject: x\r\n\r\n.leading dot\r\n\r\nnot end\r\nbare\n.\n.x\r\n\r\n";
        // A dot line after CRLF ends the message; dots after a bare LF are text.
        let (out, rest) = decode_all(&[wire]);
        assert_eq!(out, b"Subject: x\r\n\r\n.leading dot\r\n");
        assert_eq!(rest, b"not end\r\nbare\n.\n.x\r\n\r\n.\r\nQUIT\r\n");
        let wire2: &[u8] = b"Subject: x\r\n\r\n..leading dot\r\n\r\nnot end\r\nbare\n.\n.x\r\n\r\n.\r\nQUIT\r\n";
        for split in 0..wire2.len() {
            let (out, rest) = decode_all(&[&wire2[..split], &wire2[split..]]);
            assert_eq!(out, expected, "split at {split}");
            assert_eq!(rest, b"QUIT\r\n");
        }
        assert_eq!(decode_all(&[b".\r\n"]).0, b"");
        assert_eq!(decode_all(&[b"a\r\n.\r", b"\n"]).0, b"a\r\n");
        assert_eq!(decode_all(&[b"a\r\n.\rb\r\n.\r\n"]).0, b"a\r\n\rb\r\n");
    }

    #[test]
    fn from_and_sender_must_be_the_login() {
        let me = "hello@example.test";
        assert!(headers_owned(
            b"From: Hello <Hello@Example.test>\r\nTo: x@y.z\r\n\r\n",
            me
        ));
        assert!(headers_owned(
            b"From: hello@example.test\r\nSender: hello@example.test\r\n\r\n",
            me
        ));
        assert!(!headers_owned(b"From: other@example.test\r\n\r\n", me));
        assert!(!headers_owned(b"To: x@y.z\r\n\r\n", me));
        assert!(!headers_owned(
            b"From: hello@example.test, other@example.test\r\n\r\n",
            me
        ));
        assert!(!headers_owned(
            b"From: hello@example.test\r\nFrom: hello@example.test\r\n\r\n",
            me
        ));
        assert!(!headers_owned(
            b"From: hello@example.test\r\nSender: boss@example.test\r\n\r\n",
            me
        ));
    }

    #[test]
    fn submit_outcomes_map_to_replies() {
        let refused = |status: u16, code: &str, message: &str| -> Result<Option<Submitted>, WorkerError> {
            Err(WorkerError::Refused {
                status,
                code: code.into(),
                message: message.into(),
            })
        };
        let reply = |r: Result<Option<Submitted>, WorkerError>| submit_reply(&r).0;
        let ok = |accepted: &[&str], message: Option<&str>| -> Result<Option<Submitted>, WorkerError> {
            Ok(Some(Submitted {
                accepted: accepted.iter().map(|s| s.to_string()).collect(),
                rejected: vec![],
                message: message.map(Into::into),
            }))
        };
        assert_eq!(reply(Ok(None)), "250 2.0.0 Accepted");
        assert_eq!(reply(ok(&["a@b.c"], None)), "250 2.0.0 Accepted");
        assert_eq!(
            reply(ok(&["a@b.c"], Some("Not sent to: x@y.z"))),
            "250 2.0.0 Accepted; Not sent to: x@y.z"
        );
        assert_eq!(
            reply(ok(&[], Some("Not sent to: x@y.z"))),
            "550 5.1.1 Not sent to: x@y.z"
        );
        assert_eq!(
            reply(refused(400, "bad_request", "bad header line")),
            "554 5.6.0 bad header line"
        );
        assert_eq!(
            submit_reply(&refused(401, "unauthorized", "")),
            ("535 5.7.8 App password no longer valid".into(), true)
        );
        assert_eq!(reply(refused(403, "forbidden", "")), "550 5.7.1 Sender not allowed");
        assert_eq!(
            reply(refused(409, "duplicate", "")),
            "250 2.0.0 Already sent, not sent again"
        );
        assert_eq!(
            reply(refused(413, "too_large", "")),
            "552 5.3.4 Message is larger than 25 MiB"
        );
        assert_eq!(
            reply(refused(422, "send_rejected", "E_X: no\r\nsuch")),
            "550 5.7.0 E_X: no  such"
        );
        assert_eq!(
            reply(refused(429, "rate_limited", "")),
            "451 4.7.0 Too many messages, try again later"
        );
        assert_eq!(
            reply(refused(502, "send_uncertain", "")),
            "554 5.0.0 Delivery status unknown, not sent again"
        );
        assert_eq!(
            reply(refused(503, "unavailable", "")),
            "554 5.0.0 Delivery status unknown, not sent again"
        );
        assert_eq!(
            reply(refused(500, "internal", "settleSend failed")),
            "554 5.0.0 Delivery status unknown, not sent again"
        );
        assert_eq!(reply(Ok(None)), "250 2.0.0 Accepted");
        assert_eq!(
            reply(refused(500, "", "")),
            "554 5.0.0 Delivery status unknown, not sent again"
        );
        let lost = WorkerError::Transport {
            connect: false,
            detail: "timeout".into(),
        };
        assert_eq!(reply(Err(lost)), "554 5.0.0 Delivery status unknown, not sent again");
        let refused_connect = WorkerError::Transport {
            connect: true,
            detail: "refused".into(),
        };
        assert_eq!(
            reply(Err(refused_connect)),
            "451 4.4.1 Mail server unreachable, try again later"
        );
    }
}
