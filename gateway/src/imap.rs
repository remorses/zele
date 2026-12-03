//! The IMAP4rev1 session. Commands are parsed with imap-codec; every folder and message operation is a call to the
//! user's Worker, and the selected folder's state lives in `mailbox::Selected`.
//!
//! Some parts follow third-party code (MIT, Copyright (c) 2026 Anomaly Innovations, Inc., see NOTICE):
//! APPEND literal detection, LIST wildcard matching and the order of untagged updates.

use crate::{
    conn::{
        self, BUDGET_WAIT, CHUNK_TIMEOUT, Conn, Io, Login, PREAUTH_TIMEOUT, ReadError, Reservation, Shared, Transport,
        kib,
    },
    fetch::{self, Need, quoted},
    mailbox::{Keywords, MSG_BYTES, Selected, compact},
    search::{self, Place},
    worker::{
        BODIES_BATCH, FlagMode, FolderName, MAX_FETCH_BYTES, MAX_FOLDER_MESSAGES, MAX_HEAD, MAX_MESSAGE_BYTES,
        SESSION_TRANSFER, Worker, WorkerError,
    },
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use imap_codec::{
    CommandCodec,
    decode::Decoder,
    imap_types::{
        IntoStatic,
        auth::AuthMechanism,
        command::{Command, CommandBody as C},
        extensions::binary::LiteralOrLiteral8,
        fetch::{MacroOrMessageDataItemNames, MessageDataItemName as Item},
        flag::{Flag, StoreResponse, StoreType},
        mailbox::{ListMailbox, Mailbox},
        search::SearchKey,
        sequence::SequenceSet,
        status::StatusDataItemName as Status,
    },
};
use std::{fmt::Write as _, future::Future, io, ops::Range, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncSeekExt, AsyncWriteExt},
    time::Instant,
};
use tracing::warn;
use zeroize::Zeroizing;

const CAPABILITIES: &str = "IMAP4rev1 LITERAL+ UIDPLUS MOVE SPECIAL-USE NAMESPACE ID";
const PREAUTH_CAPABILITIES: &str = "IMAP4rev1 AUTH=PLAIN SASL-IR LITERAL+ UIDPLUS MOVE SPECIAL-USE NAMESPACE ID";
/// A command with its non-APPEND literals. Long UID sets need room.
const MAX_COMMAND: usize = 64 << 10;
const PREAUTH_MAX_COMMAND: usize = 8 << 10;
const IDLE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const MAX_BAD_COMMANDS: u32 = 50;
/// What one SEARCH may read from the Worker in all.
const SEARCH_MAX_BYTES: usize = 256 << 20;
const BUSY: &str = "NO [UNAVAILABLE] Server busy, try again later";

pub async fn serve(stream: Box<dyn Transport>, shared: Arc<Shared>, conn: Conn) {
    let io = Io::new(stream, shared.shutdown.clone());
    let mut s = Session {
        io,
        folder_held: conn.budgets.folders.empty(),
        shared,
        conn,
        worker: None,
        selected: None,
        started: Instant::now(),
        bad: 0,
    };
    let greeting = format!(
        "* OK [CAPABILITY {PREAUTH_CAPABILITIES}] {} zele mail ready\r\n",
        s.shared.hostname
    );
    if s.io.send(greeting.as_bytes()).await.is_err() || s.io.flush().await.is_err() {
        return;
    }
    loop {
        let input = match s.read_input().await {
            Ok(input) => input,
            Err(ReadError::Shutdown) => return s.io.close_with("* BYE Server restarting, please reconnect\r\n").await,
            Err(ReadError::Timeout) => return s.io.close_with("* BYE Autologout, idle for too long\r\n").await,
            Err(ReadError::TooLong) => return s.io.close_with("* BYE Command too long\r\n").await,
            Err(ReadError::Closed | ReadError::Io(_)) => return,
        };
        let flow = match input {
            Input::Command(bytes) => s.command(&bytes).await,
            Input::Append {
                prefix,
                spool,
                len,
                held,
            } => s.append(&prefix, spool, len, held).await,
            Input::Answered => Ok(Flow::Continue),
        };
        match flow {
            Ok(Flow::Continue) if s.io.flush().await.is_ok() => {}
            _ => return,
        }
    }
}

enum Input {
    Command(Vec<u8>),
    /// An APPEND whose message literal went to a spool. `prefix` is the command with an empty literal in its place.
    Append {
        prefix: Vec<u8>,
        spool: tokio::fs::File,
        len: u64,
        /// The spool's place in the spool budget, until the upload ends.
        held: Reservation,
    },
    /// The command was already answered while reading it (a refused literal).
    Answered,
}

enum Flow {
    Continue,
    Close,
}

enum Fail {
    No(String),
    Bad(String),
    Worker(WorkerError),
    /// The selected folder's UIDVALIDITY changed.
    Reset,
    Io(io::Error),
}

impl From<WorkerError> for Fail {
    fn from(e: WorkerError) -> Self {
        Self::Worker(e)
    }
}
impl From<io::Error> for Fail {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

type Done = Result<String, Fail>;

/// The tagged answer to a Worker error (docs/imap-gateway.md, Errors), and whether the session must end.
fn worker_reply(e: &WorkerError) -> (String, bool) {
    if *e == WorkerError::Busy {
        return (BUSY.into(), false);
    }
    match e.status() {
        Some(400) => ("BAD Request refused by the mail server".into(), false),
        Some(401) => ("NO [AUTHENTICATIONFAILED] App password no longer valid".into(), true),
        Some(403) => ("NO [NOPERM] Not allowed".into(), false),
        Some(404) => ("NO [NONEXISTENT] No such folder or message".into(), false),
        Some(413) => ("NO [TOOBIG] Message is larger than 25 MiB".into(), false),
        _ => (
            "NO [UNAVAILABLE] Mail server unavailable, try again later".into(),
            false,
        ),
    }
}

/// Runs a Worker call unless the client hangs up first. Then the call is dropped at once, with everything it holds:
/// its budget, its connection, its wait.
async fn watched<T>(io: &mut Io, call: impl Future<Output = Result<T, WorkerError>>) -> Result<T, Fail> {
    tokio::select! {
        r = call => r.map_err(Fail::from),
        () = io.closed() => Err(Fail::Io(io::Error::new(io::ErrorKind::ConnectionAborted, "client closed"))),
    }
}

/// The most bytes a message's frame may have when a FETCH or SEARCH needs `need` of it.
fn frame_max(size: u32, need: Need) -> u32 {
    match need {
        Need::Header => size.min(MAX_HEAD),
        _ => size.min(MAX_FETCH_BYTES),
    }
}

/// Splits frame sizes, in order, into /bodies calls: at most BODIES_BATCH messages and SESSION_TRANSFER bytes each.
/// A message larger than that alone (it can't be: MAX_FETCH_BYTES is smaller) still gets a call of its own.
fn batches(maxes: &[u32]) -> Vec<Range<usize>> {
    let mut out = vec![];
    let mut start = 0;
    let mut bytes = 0u64;
    for (i, &max) in maxes.iter().enumerate() {
        let full = i - start == BODIES_BATCH || bytes + u64::from(max) > SESSION_TRANSFER;
        if i > start && full {
            out.push(start..i);
            start = i;
            bytes = 0;
        }
        bytes += u64::from(max);
    }
    if start < maxes.len() {
        out.push(start..maxes.len());
    }
    out
}

/// The header block of a message read with `head`: up to its blank line, or all of it.
fn header_block(raw: &[u8]) -> &[u8] {
    memchr::memmem::find(raw, b"\r\n\r\n").map_or(raw, |p| &raw[..p + 4])
}

/// A literal at the end of a command line: `{n}` (synchronizing) or `{n+}` (LITERAL+).
struct Literal {
    len: u64,
    sync: bool,
    /// Where `{` starts.
    start: usize,
}

fn literal(buf: &[u8]) -> Option<Literal> {
    let line = buf.strip_suffix(b"}\r\n")?;
    let open = line.iter().rposition(|&b| b == b'{')?;
    let marker = &line[open + 1..];
    let (digits, sync) = match marker.strip_suffix(b"+") {
        Some(d) => (d, false),
        None => (marker, true),
    };
    if digits.is_empty() || digits.len() > 12 || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let len = std::str::from_utf8(digits).ok()?.parse().ok()?;
    Some(Literal { len, sync, start: open })
}

/// The command with an empty literal in place of the one at its end, when that literal is an APPEND's message:
/// the command then parses as a complete APPEND (a mailbox name literal would leave it incomplete).
fn append_prefix(buf: &[u8], lit: &Literal) -> Option<Vec<u8>> {
    let verb = buf.split(|&b| b == b' ').nth(1)?;
    if !verb.eq_ignore_ascii_case(b"APPEND") {
        return None;
    }
    let prefix = [&buf[..lit.start], b"{0+}\r\n\r\n"].concat();
    match CommandCodec::new().decode(&prefix) {
        Ok((
            [],
            Command {
                body: C::Append { .. }, ..
            },
        )) => Some(prefix),
        _ => None,
    }
}

/// The tag of a command whose rest may not parse.
fn tag_of(buf: &[u8]) -> String {
    let first = buf
        .split(|&b| b == b' ' || b == b'\r' || b == b'\n')
        .next()
        .unwrap_or_default();
    let valid = !first.is_empty()
        && first
            .iter()
            .all(|&b| b.is_ascii_graphic() && !b"(){%*\"\\+".contains(&b));
    if valid {
        String::from_utf8_lossy(first).into_owned()
    } else {
        "*".into()
    }
}

fn mailbox_name<'a>(m: &'a Mailbox<'_>) -> &'a [u8] {
    match m {
        Mailbox::Inbox => b"INBOX",
        Mailbox::Other(o) => o.as_ref(),
    }
}

/// Flags a client may set; \Recent belongs to the server.
fn flag_strings(flags: &[Flag<'_>]) -> Vec<String> {
    flags
        .iter()
        .map(ToString::to_string)
        .filter(|f| !f.eq_ignore_ascii_case("\\Recent"))
        .collect()
}

/// LIST and LSUB over the five fixed folders. Every folder is subscribed. Names compare without case.
fn list_lines(kind: &str, reference: &[u8], pattern: &[u8]) -> String {
    if pattern.is_empty() {
        return format!("* {kind} (\\Noselect) \"/\" \"\"\r\n");
    }
    let pat = widest(&[reference, pattern].concat().to_ascii_lowercase());
    let mut out = String::new();
    for f in FolderName::ALL {
        if wildcard(&pat, f.imap().to_ascii_lowercase().as_bytes()) {
            let attrs = match f.special_use() {
                Some(u) => format!("\\HasNoChildren {u}"),
                None => "\\HasNoChildren".into(),
            };
            let _ = write!(out, "* {kind} ({attrs}) \"/\" {}\r\n", quoted(f.imap()));
        }
    }
    out
}

const WILD: &[u8] = b"*%";

/// Each run of wildcards written as its widest member, which matches the same names.
fn widest(pat: &[u8]) -> Vec<u8> {
    let mut out: Vec<u8> = Vec::new();
    for &c in pat {
        match out.last_mut() {
            Some(last) if WILD.contains(last) && WILD.contains(&c) => *last = (*last).max(c),
            _ => out.push(c),
        }
    }
    out
}

/// RFC 3501 6.3.8: `*` matches anything, `%` anything but the hierarchy delimiter.
fn wildcard(pat: &[u8], name: &[u8]) -> bool {
    let mut prev = vec![false; name.len() + 1];
    prev[0] = true;
    for &c in pat {
        let mut next = vec![false; name.len() + 1];
        next[0] = prev[0] && WILD.contains(&c);
        for (i, &b) in name.iter().enumerate() {
            next[i + 1] = match c {
                b'*' => prev[i + 1] || next[i],
                b'%' => prev[i + 1] || (b != b'/' && next[i]),
                _ => prev[i] && c == b,
            };
        }
        prev = next;
    }
    prev[name.len()]
}

struct Session {
    io: Io,
    shared: Arc<Shared>,
    conn: Conn,
    worker: Option<Worker>,
    selected: Option<Selected>,
    /// The selected folder's message list in the folders budget.
    folder_held: Reservation,
    started: Instant,
    bad: u32,
}

impl Session {
    fn read_timeout(&self) -> Duration {
        if self.worker.is_some() {
            IDLE_TIMEOUT
        } else {
            PREAUTH_TIMEOUT.saturating_sub(self.started.elapsed())
        }
    }

    /// The wait for the next bytes of a literal: short, and never past the login deadline.
    fn chunk_timeout(&self) -> Duration {
        self.read_timeout().min(CHUNK_TIMEOUT)
    }

    async fn read_input(&mut self) -> Result<Input, ReadError> {
        let max = if self.worker.is_some() {
            MAX_COMMAND
        } else {
            PREAUTH_MAX_COMMAND
        };
        let mut buf = Vec::new();
        loop {
            let line = self.io.line(max - buf.len(), self.read_timeout()).await?;
            buf.extend(line);
            let Some(lit) = literal(&buf) else {
                return Ok(Input::Command(buf));
            };
            let tag = tag_of(&buf);
            if self.worker.is_some()
                && let Some(prefix) = append_prefix(&buf, &lit)
            {
                if lit.len > MAX_MESSAGE_BYTES {
                    if !lit.sync {
                        return Err(ReadError::TooLong);
                    }
                    self.io
                        .send(format!("{tag} NO [TOOBIG] Message is larger than 25 MiB\r\n").as_bytes())
                        .await?;
                    return Ok(Input::Answered);
                }
                return self.read_append(prefix, &tag, lit).await;
            }
            let len = lit.len as usize;
            if lit.len > max as u64 || buf.len() + len > max {
                if !lit.sync {
                    return Err(ReadError::TooLong);
                }
                self.io
                    .send(format!("{tag} BAD Literal too large\r\n").as_bytes())
                    .await?;
                return Ok(Input::Answered);
            }
            if lit.sync {
                self.io.send(b"+ Ready for literal data\r\n").await?;
                self.io.flush().await?;
            }
            let mut left = len;
            while left > 0 {
                let chunk = self.io.chunk(left, self.chunk_timeout()).await?;
                left -= chunk.len();
                buf.extend(chunk);
            }
        }
    }

    async fn read_append(&mut self, prefix: Vec<u8>, tag: &str, lit: Literal) -> Result<Input, ReadError> {
        let Some(held) = self.conn.budgets.spool.reserve(kib(lit.len), BUDGET_WAIT).await else {
            // Busy: a synchronizing literal is never sent; a LITERAL+ one is read and dropped.
            if !lit.sync {
                let mut left = lit.len as usize;
                while left > 0 {
                    left -= self.io.chunk(left, CHUNK_TIMEOUT).await?.len();
                }
                self.io.line(MAX_COMMAND, CHUNK_TIMEOUT).await?;
            }
            self.io.send(format!("{tag} {BUSY}\r\n").as_bytes()).await?;
            return Ok(Input::Answered);
        };
        if lit.sync {
            self.io.send(b"+ Ready for literal data\r\n").await?;
            self.io.flush().await?;
        }
        let mut spool = conn::spool()?;
        let mut left = lit.len as usize;
        while left > 0 {
            let chunk = self.io.chunk(left, CHUNK_TIMEOUT).await?;
            left -= chunk.len();
            spool.write_all(&chunk).await?;
        }
        if self.io.line(MAX_COMMAND, CHUNK_TIMEOUT).await? != b"\r\n" {
            self.io
                .send(format!("{tag} BAD One message per APPEND\r\n").as_bytes())
                .await?;
            return Ok(Input::Answered);
        }
        spool.flush().await?;
        spool.rewind().await?;
        Ok(Input::Append {
            prefix,
            spool,
            len: lit.len,
            held,
        })
    }

    /// Writes pending updates and the tagged answer.
    async fn finish(&mut self, tag: &str, result: Done, expunge: bool) -> io::Result<Flow> {
        if !matches!(result, Err(Fail::Reset | Fail::Io(_)))
            && let Some(sel) = &mut self.selected
        {
            let updates = sel.updates(expunge);
            self.io.send(updates.as_bytes()).await?;
        }
        let line = match result {
            Ok(text) => format!("{tag} OK {text}\r\n"),
            Err(Fail::No(text)) => format!("{tag} NO {text}\r\n"),
            Err(Fail::Bad(text)) => {
                self.bad += 1;
                if self.bad > MAX_BAD_COMMANDS {
                    self.io.close_with("* BYE Too many bad commands\r\n").await;
                    return Ok(Flow::Close);
                }
                format!("{tag} BAD {text}\r\n")
            }
            Err(Fail::Worker(e)) => {
                warn!(session = self.conn.id, error = %e, "worker call failed");
                let (line, close) = worker_reply(&e);
                if close {
                    self.io.send(format!("{tag} {line}\r\n").as_bytes()).await?;
                    self.io.close_with("* BYE App password no longer valid\r\n").await;
                    return Ok(Flow::Close);
                }
                format!("{tag} {line}\r\n")
            }
            Err(Fail::Reset) => {
                self.io
                    .close_with("* BYE [ALERT] The folder was reset, reconnect to sync it again\r\n")
                    .await;
                return Ok(Flow::Close);
            }
            Err(Fail::Io(e)) => return Err(e),
        };
        self.io.send(line.as_bytes()).await?;
        Ok(Flow::Continue)
    }

    async fn command(&mut self, bytes: &[u8]) -> io::Result<Flow> {
        let cmd = match CommandCodec::new().decode(bytes) {
            Ok(([], cmd)) => cmd,
            _ => {
                return self
                    .finish(&tag_of(bytes), Err(Fail::Bad("Invalid command".into())), false)
                    .await;
            }
        };
        let tag = cmd.tag.inner().to_owned();
        // RFC 3501 7.4.1: no EXPUNGE while answering FETCH, STORE or SEARCH by sequence number.
        let expunge = !matches!(
            cmd.body,
            C::Fetch { uid: false, .. } | C::Store { uid: false, .. } | C::Search { uid: false, .. }
        );
        let is_list = matches!(cmd.body, C::List { .. });
        let result = match cmd.body {
            C::Capability => {
                let caps = if self.worker.is_some() {
                    CAPABILITIES
                } else {
                    PREAUTH_CAPABILITIES
                };
                self.io.send(format!("* CAPABILITY {caps}\r\n").as_bytes()).await?;
                Ok("Completed".into())
            }
            C::Logout => {
                self.io
                    .send(format!("* BYE Logging out\r\n{tag} OK Logged out\r\n").as_bytes())
                    .await?;
                self.io.close_with("").await;
                return Ok(Flow::Close);
            }
            C::Id { .. } => {
                self.io.send(b"* ID (\"name\" \"zele\")\r\n").await?;
                Ok("Completed".into())
            }
            C::Noop => self.poll().await.map(|()| "NOOP completed".into()),
            C::Login { username, password } if self.worker.is_none() => {
                let password = Zeroizing::new(password.declassify().as_ref().to_vec());
                self.login(username.as_ref(), &password).await
            }
            C::Authenticate {
                mechanism: AuthMechanism::Plain,
                initial_response,
            } if self.worker.is_none() => match initial_response {
                Some(r) => self.plain(r.declassify()).await,
                None => self.plain_continuation().await?,
            },
            C::Authenticate { .. } if self.worker.is_none() => Err(Fail::No("Only AUTH=PLAIN is supported".into())),
            _ if self.worker.is_none() => Err(Fail::Bad("Log in first".into())),
            C::Login { .. } | C::Authenticate { .. } => Err(Fail::Bad("Already logged in".into())),
            C::Namespace => {
                self.io.send(b"* NAMESPACE ((\"\" \"/\")) NIL NIL\r\n").await?;
                Ok("Completed".into())
            }
            C::List {
                reference,
                mailbox_wildcard,
            }
            | C::Lsub {
                reference,
                mailbox_wildcard,
            } => {
                let kind = if is_list { "LIST" } else { "LSUB" };
                let pattern: &[u8] = match &mailbox_wildcard {
                    ListMailbox::Token(t) => t.as_ref(),
                    ListMailbox::String(s) => s.as_ref(),
                };
                let lines = list_lines(kind, mailbox_name(&reference), pattern);
                self.io.send(lines.as_bytes()).await?;
                Ok(format!("{kind} completed"))
            }
            C::Status { mailbox, item_names } => self.status(mailbox_name(&mailbox), &item_names).await,
            C::Select { mailbox } => self.select(mailbox_name(&mailbox), false).await,
            C::Examine { mailbox } => self.select(mailbox_name(&mailbox), true).await,
            C::Create { .. } | C::Delete { .. } | C::Rename { .. } => Err(Fail::No(
                "[CANNOT] Folders are fixed: INBOX, Sent, Drafts, Archive, Trash".into(),
            )),
            C::Subscribe { mailbox } | C::Unsubscribe { mailbox } => {
                match FolderName::from_imap(mailbox_name(&mailbox)) {
                    Some(_) => Ok("Completed".into()),
                    None => Err(Fail::No("[NONEXISTENT] No such folder".into())),
                }
            }
            C::Append {
                message: LiteralOrLiteral8::Literal(_),
                ..
            } => Err(Fail::Bad("APPEND needs its message as a literal at the end".into())),
            C::Check => match self.selected {
                Some(_) => self.poll().await.map(|()| "CHECK completed".into()),
                None => Err(Fail::Bad("No folder selected".into())),
            },
            _ if self.selected.is_none() => Err(Fail::Bad("No folder selected or command not supported".into())),
            C::Fetch {
                sequence_set,
                macro_or_item_names,
                uid,
            } => self.fetch(&sequence_set, macro_or_item_names, uid).await,
            C::Store {
                sequence_set,
                kind,
                response,
                flags,
                uid,
            } => self.store(&sequence_set, kind, response, &flags, uid).await,
            C::Search { charset, criteria, uid } => {
                let charset_ok = charset
                    .as_ref()
                    .is_none_or(|c| ["utf-8", "us-ascii"].iter().any(|x| c.as_ref().eq_ignore_ascii_case(x)));
                if charset_ok {
                    self.search(criteria.as_ref(), uid).await
                } else {
                    Err(Fail::No("[BADCHARSET (UTF-8 US-ASCII)] Unsupported charset".into()))
                }
            }
            C::Copy {
                sequence_set,
                mailbox,
                uid,
            } => self.transfer(&sequence_set, mailbox_name(&mailbox), uid, true).await,
            C::Move {
                sequence_set,
                mailbox,
                uid,
            } => self.transfer(&sequence_set, mailbox_name(&mailbox), uid, false).await,
            C::Expunge => self.expunge(None).await,
            C::ExpungeUid { sequence_set } => self.expunge(Some(&sequence_set)).await,
            C::Close => self.close().await,
            _ => Err(Fail::Bad("Command not supported".into())),
        };
        self.finish(&tag, result, expunge).await
    }

    async fn login(&mut self, user: &[u8], password: &[u8]) -> Done {
        match self.shared.login(&self.conn, "imap", user, password).await {
            Login::Ok { worker, .. } => {
                self.worker = Some(worker);
                // Logged in: the connection leaves the smaller pool of connections that have not.
                self.conn.preauth = None;
                Ok(format!("[CAPABILITY {CAPABILITIES}] Logged in"))
            }
            Login::Refused => Err(Fail::No("[AUTHENTICATIONFAILED] Authentication failed".into())),
            Login::Unavailable => Err(Fail::No(
                "[UNAVAILABLE] Mail server unavailable, try again later".into(),
            )),
        }
    }

    /// SASL PLAIN: authzid NUL authcid NUL password, with an empty authzid or one equal to authcid.
    async fn plain(&mut self, message: &[u8]) -> Done {
        let parts: Vec<&[u8]> = message.split(|&b| b == 0).collect();
        match parts[..] {
            [authz, user, password] if authz.is_empty() || authz == user => self.login(user, password).await,
            _ => {
                self.shared.failed_login(&self.conn, "imap", "", "bad_sasl").await;
                Err(Fail::No("[AUTHENTICATIONFAILED] Authentication failed".into()))
            }
        }
    }

    async fn plain_continuation(&mut self) -> io::Result<Done> {
        self.io.send(b"+ \r\n").await?;
        self.io.flush().await?;
        let line = match self.io.line(PREAUTH_MAX_COMMAND, self.read_timeout()).await {
            Ok(line) => Zeroizing::new(line),
            Err(ReadError::Io(e)) => return Err(e),
            Err(_) => return Err(io::Error::new(io::ErrorKind::TimedOut, "no SASL response")),
        };
        let text = line.strip_suffix(b"\r\n").unwrap_or(&line);
        if text == b"*" {
            return Ok(Err(Fail::Bad("Authentication cancelled".into())));
        }
        let decoded = Zeroizing::new(STANDARD.decode(text).unwrap_or_default());
        Ok(self.plain(&decoded).await)
    }

    /// NOOP and CHECK: what changed in the selected folder since the last look.
    async fn poll(&mut self) -> Result<(), Fail> {
        let Session {
            io,
            worker,
            selected,
            folder_held,
            ..
        } = self;
        if let (Some(worker), Some(sel)) = (worker.as_ref(), selected.as_mut()) {
            refresh(io, worker, sel, folder_held).await?;
        }
        Ok(())
    }

    async fn status(&mut self, name: &[u8], items: &[Status]) -> Done {
        let worker = self.worker.as_ref().ok_or_else(|| Fail::Bad("Log in first".into()))?;
        let folder = FolderName::from_imap(name).ok_or_else(|| Fail::No("[NONEXISTENT] No such folder".into()))?;
        let folders = worker.folders(Some(folder)).await?;
        let f = folders
            .folders
            .iter()
            .find(|f| f.name == folder)
            .ok_or_else(|| Fail::No("[NONEXISTENT] No such folder".into()))?;
        let mut fields = vec![];
        for item in items {
            fields.push(match item {
                Status::Messages => format!("MESSAGES {}", f.total),
                Status::Unseen => format!("UNSEEN {}", f.unseen),
                Status::UidNext => format!("UIDNEXT {}", f.uid_next),
                Status::UidValidity => format!("UIDVALIDITY {}", f.uid_validity),
                Status::Recent => "RECENT 0".into(),
                _ => return Err(Fail::Bad("Unsupported STATUS item".into())),
            });
        }
        let line = format!("* STATUS {} ({})\r\n", quoted(folder.imap()), fields.join(" "));
        self.io.send(line.as_bytes()).await?;
        Ok("STATUS completed".into())
    }

    async fn select(&mut self, name: &[u8], read_only: bool) -> Done {
        self.selected = None;
        // The old folder's share goes back before the new one is read.
        self.folder_held = self.conn.budgets.folders.empty();
        let Session {
            io,
            worker,
            folder_held,
            ..
        } = self;
        let worker = worker.as_ref().ok_or_else(|| Fail::Bad("Log in first".into()))?;
        let folder = FolderName::from_imap(name).ok_or_else(|| Fail::No("[NONEXISTENT] No such folder".into()))?;
        let mut keywords = Keywords::default();
        let (snap, _transient) = watched(io, worker.snapshot(folder, 0, &mut keywords)).await?;
        if !folder_held.try_grow_to(kib((snap.changed.len() * MSG_BYTES) as u64)) {
            return Err(WorkerError::Busy.into());
        }
        let sel = Selected::open(folder, read_only, snap, keywords);
        self.io.send(sel.select_lines().as_bytes()).await?;
        self.selected = Some(sel);
        Ok(if read_only {
            "[READ-ONLY] EXAMINE completed"
        } else {
            "[READ-WRITE] SELECT completed"
        }
        .into())
    }

    async fn fetch(&mut self, set: &SequenceSet, names: MacroOrMessageDataItemNames<'_>, uid: bool) -> Done {
        let Session {
            io,
            worker,
            selected,
            folder_held,
            ..
        } = self;
        let (Some(worker), Some(sel)) = (worker.as_ref(), selected.as_mut()) else {
            return Err(Fail::Bad("No folder selected".into()));
        };
        let mut items = match names {
            MacroOrMessageDataItemNames::Macro(m) => m.expand().into_iter().map(|i| i.into_static()).collect(),
            MacroOrMessageDataItemNames::MessageDataItemNames(v) => v,
        };
        if items
            .iter()
            .any(|i| matches!(i, Item::Binary { .. } | Item::BinarySize { .. }))
        {
            return Err(Fail::Bad("BINARY is not supported".into()));
        }
        if uid && !items.contains(&Item::Uid) {
            items.insert(0, Item::Uid);
        }
        let targets = sel.targets(set, uid);
        if fetch::sets_seen(&items) && !sel.read_only {
            let unseen: Vec<u32> = targets
                .iter()
                .filter(|&&i| !sel.msgs[i].gone && !sel.has(i, "\\Seen"))
                .map(|&i| sel.msgs[i].meta.uid)
                .collect();
            if !unseen.is_empty() {
                worker
                    .set_flags(sel.folder, &unseen, FlagMode::Add, &["\\Seen".into()])
                    .await?;
                refresh_after_write(io, worker, sel, folder_held).await?;
                if !items.contains(&Item::Flags) {
                    items.push(Item::Flags);
                }
            }
        }
        let need = fetch::need(&items);
        let shows_flags = items.contains(&Item::Flags);
        let render = |sel: &mut Selected, i: usize, raw: &[u8]| {
            let mut out = Vec::new();
            fetch::render(&mut out, i + 1, &sel.msgs[i].meta, &sel.flags(i), raw, &items).map_err(|e| match e {
                fetch::RenderError::Unsupported => Fail::Bad("Unsupported FETCH item".into()),
                fetch::RenderError::TooLarge => Fail::No("[LIMIT] FETCH asks for too much of one message".into()),
            })?;
            if shows_flags {
                sel.shown(i);
            }
            Ok::<_, Fail>(out)
        };
        if need == Need::Meta {
            for i in targets {
                let out = render(sel, i, b"")?;
                io.send(&out).await?;
            }
            return Ok("FETCH completed".into());
        }
        let maxes: Vec<u32> = targets
            .iter()
            .map(|&i| frame_max(sel.msgs[i].meta.size, need))
            .collect();
        let head = (need == Need::Header).then_some(MAX_HEAD);
        for range in batches(&maxes) {
            let wanted: Vec<(u32, u32)> = range
                .clone()
                .map(|j| (sel.msgs[targets[j]].meta.uid, maxes[j]))
                .collect();
            let bodies = watched(io, worker.bodies(sel.folder, &wanted, head)).await?;
            for (j, (_, bytes)) in range.zip(&bodies.frames) {
                // None: expunged meanwhile, answered by the next update instead.
                let Some(bytes) = bytes else { continue };
                let raw = if need == Need::Header {
                    header_block(bytes)
                } else {
                    bytes
                };
                let out = render(sel, targets[j], raw)?;
                io.send(&out).await?;
            }
        }
        Ok("FETCH completed".into())
    }

    async fn store(
        &mut self,
        set: &SequenceSet,
        kind: StoreType,
        response: StoreResponse,
        flags: &[Flag<'_>],
        uid: bool,
    ) -> Done {
        let Session {
            io,
            worker,
            selected,
            folder_held,
            ..
        } = self;
        let (Some(worker), Some(sel)) = (worker.as_ref(), selected.as_mut()) else {
            return Err(Fail::Bad("No folder selected".into()));
        };
        if sel.read_only {
            return Err(Fail::No("[READ-ONLY] Folder is read-only".into()));
        }
        let targets: Vec<usize> = sel
            .targets(set, uid)
            .into_iter()
            .filter(|&i| !sel.msgs[i].gone)
            .collect();
        let uids: Vec<u32> = targets.iter().map(|&i| sel.msgs[i].meta.uid).collect();
        let mode = match kind {
            StoreType::Add => FlagMode::Add,
            StoreType::Remove => FlagMode::Remove,
            StoreType::Replace => FlagMode::Replace,
        };
        if !uids.is_empty() {
            worker.set_flags(sel.folder, &uids, mode, &flag_strings(flags)).await?;
            refresh_after_write(io, worker, sel, folder_held).await?;
        }
        let mut out = String::new();
        for i in targets {
            sel.shown(i);
            let m = &sel.msgs[i];
            if response == StoreResponse::Answer && !m.gone {
                let uid_item = if uid {
                    format!(" UID {}", m.meta.uid)
                } else {
                    String::new()
                };
                let _ = write!(out, "* {} FETCH (FLAGS ({}){uid_item})\r\n", i + 1, sel.flags(i));
            }
        }
        io.send(out.as_bytes()).await?;
        Ok("STORE completed".into())
    }

    async fn search(&mut self, criteria: &[SearchKey<'_>], uid: bool) -> Done {
        let Session {
            io, worker, selected, ..
        } = self;
        let (Some(worker), Some(sel)) = (worker.as_ref(), selected.as_ref()) else {
            return Err(Fail::Bad("No folder selected".into()));
        };
        if !criteria.iter().all(search::bounded) {
            return Err(Fail::Bad("Search term too long".into()));
        }
        let (last, uid_max) = (sel.msgs.len() as u32, sel.uid_max());
        let place = |i: usize| Place {
            seq: i as u32 + 1,
            last,
            uid_max,
        };
        let need = criteria.iter().map(search::need).max().unwrap_or(Need::Meta);
        let matches = |keys: &[SearchKey<'_>], i: usize, raw: &[u8]| {
            search::matches_all(keys, &sel.msgs[i].meta, &sel.keywords, raw, place(i))
        };
        // Keys answered from the message list alone narrow the messages to read.
        let cheap: Vec<&SearchKey<'_>> = criteria.iter().filter(|k| search::need(k) == Need::Meta).collect();
        let queue: Vec<usize> = (0..sel.msgs.len())
            .filter(|&i| !sel.msgs[i].gone && cheap.iter().all(|k| matches(std::slice::from_ref(*k), i, b"")))
            .collect();
        let mut found = vec![];
        let hit = |i: usize| if uid { sel.msgs[i].meta.uid } else { i as u32 + 1 };
        if need == Need::Meta {
            found.extend(queue.iter().map(|&i| hit(i)));
        } else {
            let maxes: Vec<u32> = queue.iter().map(|&i| frame_max(sel.msgs[i].meta.size, need)).collect();
            let head = (need == Need::Header).then_some(MAX_HEAD);
            let mut read = 0usize;
            for range in batches(&maxes) {
                let wanted: Vec<(u32, u32)> = range.clone().map(|j| (sel.msgs[queue[j]].meta.uid, maxes[j])).collect();
                let bodies = watched(io, worker.bodies(sel.folder, &wanted, head)).await?;
                for (j, (_, bytes)) in range.zip(&bodies.frames) {
                    let Some(bytes) = bytes else { continue };
                    read += bytes.len();
                    if read > SEARCH_MAX_BYTES {
                        return Err(Fail::No("[LIMIT] This search reads too much mail, narrow it".into()));
                    }
                    let raw = if need == Need::Header {
                        header_block(bytes)
                    } else {
                        bytes
                    };
                    if matches(criteria, queue[j], raw) {
                        found.push(hit(queue[j]));
                    }
                }
            }
        }
        let mut line = String::from("* SEARCH");
        for n in found {
            let _ = write!(line, " {n}");
        }
        line.push_str("\r\n");
        io.send(line.as_bytes()).await?;
        Ok("SEARCH completed".into())
    }

    /// COPY and MOVE (RFC 6851), with COPYUID (RFC 4315).
    async fn transfer(&mut self, set: &SequenceSet, to: &[u8], uid: bool, copy: bool) -> Done {
        let Session {
            io,
            worker,
            selected,
            folder_held,
            ..
        } = self;
        let (Some(worker), Some(sel)) = (worker.as_ref(), selected.as_mut()) else {
            return Err(Fail::Bad("No folder selected".into()));
        };
        let to = FolderName::from_imap(to).ok_or_else(|| Fail::No("[TRYCREATE] No such folder".into()))?;
        if !copy && sel.read_only {
            return Err(Fail::No("[READ-ONLY] Folder is read-only".into()));
        }
        if !copy && to == sel.folder {
            return Err(Fail::No("[CANNOT] The messages are already in this folder".into()));
        }
        let uids: Vec<u32> = sel
            .targets(set, uid)
            .into_iter()
            .filter(|&i| !sel.msgs[i].gone)
            .map(|i| sel.msgs[i].meta.uid)
            .collect();
        if uids.is_empty() {
            return Ok(if copy { "Nothing to copy" } else { "Nothing to move" }.into());
        }
        let (done, failure) = match worker.transfer(sel.folder, to, &uids, copy).await {
            Ok(done) => (done, None),
            Err((done, e)) => (done, Some(e)),
        };
        let code = if done.pairs.is_empty() || failure.is_some() {
            String::new()
        } else {
            let (src, dst): (Vec<u32>, Vec<u32>) = done.pairs.iter().copied().unzip();
            format!("[COPYUID {} {} {}] ", done.uid_validity, compact(&src), compact(&dst))
        };
        if !copy {
            if !code.is_empty() {
                io.send(format!("* OK {code}Moved\r\n").as_bytes()).await?;
            }
            for (src, _) in &done.pairs {
                sel.mark_gone(*src);
            }
        }
        if !copy || to == sel.folder {
            refresh_after_write(io, worker, sel, folder_held).await?;
        }
        if let Some(e) = failure {
            return Err(e.into());
        }
        Ok(if copy {
            format!("{code}COPY completed")
        } else {
            "MOVE completed".into()
        })
    }

    async fn expunge(&mut self, set: Option<&SequenceSet>) -> Done {
        let Session {
            io,
            worker,
            selected,
            folder_held,
            ..
        } = self;
        let (Some(worker), Some(sel)) = (worker.as_ref(), selected.as_mut()) else {
            return Err(Fail::Bad("No folder selected".into()));
        };
        if sel.read_only {
            return Err(Fail::No("[READ-ONLY] Folder is read-only".into()));
        }
        let gone = match set {
            None => worker.expunge(sel.folder, None).await?,
            Some(set) => {
                let uids: Vec<u32> = sel
                    .targets(set, true)
                    .into_iter()
                    .map(|i| sel.msgs[i].meta.uid)
                    .collect();
                if uids.is_empty() {
                    vec![]
                } else {
                    worker.expunge(sel.folder, Some(&uids)).await?
                }
            }
        };
        for uid in gone {
            sel.mark_gone(uid);
        }
        refresh_after_write(io, worker, sel, folder_held).await?;
        Ok("EXPUNGE completed".into())
    }

    /// CLOSE expunges without telling the client, then leaves the folder.
    async fn close(&mut self) -> Done {
        let Some(sel) = self.selected.take() else {
            return Err(Fail::Bad("No folder selected".into()));
        };
        self.folder_held = self.conn.budgets.folders.empty();
        if let (Some(worker), false) = (&self.worker, sel.read_only) {
            worker.expunge(sel.folder, None).await?;
        }
        Ok("CLOSE completed".into())
    }

    async fn append(&mut self, prefix: &[u8], spool: tokio::fs::File, len: u64, held: Reservation) -> io::Result<Flow> {
        let Ok(([], cmd)) = CommandCodec::new().decode(prefix) else {
            return self
                .finish(&tag_of(prefix), Err(Fail::Bad("Invalid APPEND".into())), true)
                .await;
        };
        let tag = cmd.tag.inner().to_owned();
        let C::Append {
            mailbox, flags, date, ..
        } = cmd.body
        else {
            return self.finish(&tag, Err(Fail::Bad("Invalid APPEND".into())), true).await;
        };
        let result = self
            .append_to(
                mailbox_name(&mailbox),
                &flag_strings(&flags),
                date.map(|d| *d.as_ref()),
                spool,
                len,
            )
            .await;
        drop(held);
        self.finish(&tag, result, true).await
    }

    async fn append_to(
        &mut self,
        name: &[u8],
        flags: &[String],
        date: Option<chrono::DateTime<chrono::FixedOffset>>,
        spool: tokio::fs::File,
        len: u64,
    ) -> Done {
        let Session {
            io,
            worker,
            selected,
            folder_held,
            ..
        } = self;
        let worker = worker.as_ref().ok_or_else(|| Fail::Bad("Log in first".into()))?;
        let folder = FolderName::from_imap(name).ok_or_else(|| Fail::No("[TRYCREATE] No such folder".into()))?;
        let appended = worker.append(folder, flags, date, spool, len).await?;
        if let Some(sel) = selected.as_mut().filter(|s| s.folder == folder) {
            refresh_after_write(io, worker, sel, folder_held).await?;
        }
        Ok(format!(
            "[APPENDUID {} {}] APPEND completed",
            appended.uid_validity, appended.uid
        ))
    }
}

/// After a change the Worker committed: a failed refresh must not turn the command into NO, or the client
/// may repeat a non-idempotent change (APPEND, COPY). The next NOOP catches up; only a reset still ends the session.
async fn refresh_after_write(
    io: &mut Io,
    worker: &Worker,
    sel: &mut Selected,
    held: &mut Reservation,
) -> Result<(), Fail> {
    match refresh(io, worker, sel, held).await {
        Err(Fail::Worker(e)) => {
            warn!(error = %e, "refresh after a committed change failed");
            Ok(())
        }
        other => other,
    }
}

/// Reads what changed in the selected folder and applies it, when the folders budget has room for the result.
/// Nothing is applied otherwise, so the next poll asks again from the same point.
async fn refresh(io: &mut Io, worker: &Worker, sel: &mut Selected, held: &mut Reservation) -> Result<(), Fail> {
    let (folder, since) = (sel.folder, sel.since);
    let (snap, _transient) = watched(io, worker.snapshot(folder, since, &mut sel.keywords)).await?;
    let most = sel.count() + snap.changed.len();
    if most > MAX_FOLDER_MESSAGES {
        return Err(WorkerError::BadResponse("folder too large".into()).into());
    }
    if !held.try_grow_to(kib((most * MSG_BYTES) as u64)) {
        return Err(WorkerError::Busy.into());
    }
    sel.apply(snap).map_err(|_| Fail::Reset)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        conn::{Budgets, ClientShare, Totals},
        net::Penalty,
        worker::{Connector, hostile},
    };
    use tokio::io::{AsyncBufReadExt, BufReader, DuplexStream};
    use tokio_util::sync::CancellationToken;

    const PASSWORD: &str = "abcdefghijklmnopqrstuvwxyz234567";

    fn shared(worker_url: String) -> Arc<Shared> {
        Arc::new(Shared {
            connector: Connector::new(Some(worker_url)).unwrap(),
            penalty: Penalty::default(),
            totals: Totals::new(),
            shutdown: CancellationToken::new(),
            hostname: "test".into(),
        })
    }

    /// An IMAP session on an in-memory stream, as one client (its own IP and budget share).
    fn open(shared: &Arc<Shared>, ip: &str) -> (Client, tokio::task::JoinHandle<()>) {
        let (client, server) = tokio::io::duplex(1 << 16);
        let conn = Conn {
            client: ip.parse().unwrap(),
            id: 0,
            budgets: Budgets::new(&shared.totals, &ClientShare::new()),
            preauth: None,
        };
        let task = tokio::spawn(serve(Box::new(server), shared.clone(), conn));
        (Client(BufReader::new(client)), task)
    }

    struct Client(BufReader<DuplexStream>);

    impl Client {
        async fn send(&mut self, line: &str) {
            self.0
                .get_mut()
                .write_all(format!("{line}\r\n").as_bytes())
                .await
                .unwrap();
        }
        /// Sends a command and returns everything up to its tagged answer, which must be OK.
        async fn ok(&mut self, line: &str) -> String {
            self.send(line).await;
            let tag = format!("{} ", line.split(' ').next().unwrap());
            let mut all = String::new();
            loop {
                let mut buf = vec![];
                assert!(self.0.read_until(b'\n', &mut buf).await.unwrap() > 0, "closed: {all}");
                let text = String::from_utf8_lossy(&buf).into_owned();
                all.push_str(&text);
                if text.starts_with(&tag) {
                    assert!(text.starts_with(&format!("{tag}OK")), "{all}");
                    return all;
                }
            }
        }
    }

    #[tokio::test]
    async fn a_stalled_worker_holds_no_one_else_up_and_a_hangup_frees_its_budget() {
        let shared = shared(hostile::serve().await);
        let full = shared.totals.transfer_available();
        let (mut hog, hog_task) = open(&shared, "198.51.100.1");
        hog.ok(&format!("a LOGIN hog@x.test {PASSWORD}")).await;
        hog.ok("b SELECT INBOX").await;
        // Eight messages of 25 MiB: one /bodies call at a time, and its Worker never answers.
        hog.send("c UID FETCH 1:8 BODY.PEEK[]").await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while shared.totals.transfer_available() == full {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(
            full - shared.totals.transfer_available(),
            25 << 10,
            "one message, not all eight"
        );

        let (mut victim, _victim_task) = open(&shared, "198.51.100.2");
        victim.ok(&format!("a LOGIN ada@x.test {PASSWORD}")).await;
        victim.ok("b SELECT INBOX").await;
        let answer = tokio::time::timeout(Duration::from_secs(5), victim.ok("c UID FETCH 1:2 BODY.PEEK[]"))
            .await
            .expect("another session is served while the hog's Worker stalls");
        assert!(answer.contains("hello"), "{answer}");

        drop(hog);
        tokio::time::timeout(Duration::from_secs(5), hog_task)
            .await
            .expect("a hangup ends the session during the Worker call")
            .unwrap();
        assert_eq!(shared.totals.transfer_available(), full);
    }

    #[tokio::test(start_paused = true)]
    async fn a_literal_before_login_cannot_outlive_the_login_deadline() {
        let shared = shared("http://127.0.0.1:9".into());
        let (mut client, task) = open(&shared, "198.51.100.3");
        let started = Instant::now();
        client.send("a LOGIN {100}").await;
        // The gateway asks for the literal, which never comes.
        tokio::time::timeout(PREAUTH_TIMEOUT + Duration::from_secs(1), task)
            .await
            .expect("closed by the login deadline, not the 30 minute idle timeout")
            .unwrap();
        assert!(started.elapsed() >= PREAUTH_TIMEOUT - Duration::from_secs(1));
    }

    #[test]
    fn literals_at_line_end() {
        let l = literal(b"a LOGIN {5}\r\n").unwrap();
        assert_eq!((l.len, l.sync, l.start), (5, true, 8));
        let l = literal(b"a APPEND INBOX (\\Seen) {310+}\r\n").unwrap();
        assert_eq!((l.len, l.sync), (310, false));
        assert!(literal(b"a SEARCH SUBJECT \"{5}\"\r\n").is_none());
        assert!(literal(b"a NOOP {}\r\n").is_none());
        assert!(literal(b"a NOOP {+}\r\n").is_none());
        assert!(literal(b"a NOOP {99999999999999}\r\n").is_none());
    }

    #[test]
    fn only_the_message_literal_of_an_append_is_spooled() {
        let buf = b"a APPEND Drafts (\\Seen \\Draft) \"03-Dec-2026 10:00:00 +0000\" {300}\r\n";
        let prefix = append_prefix(buf, &literal(buf).unwrap()).unwrap();
        let Ok(([], cmd)) = CommandCodec::new().decode(&prefix) else {
            panic!()
        };
        let C::Append {
            mailbox, flags, date, ..
        } = cmd.body
        else {
            panic!()
        };
        assert_eq!(mailbox_name(&mailbox), b"Drafts");
        assert_eq!(flag_strings(&flags), ["\\Seen", "\\Draft"]);
        assert_eq!(date.unwrap().as_ref().to_rfc3339(), "2026-12-03T10:00:00+00:00");
        // A mailbox name sent as a literal is not the message.
        let name = b"a APPEND {6}\r\n";
        assert!(append_prefix(name, &literal(name).unwrap()).is_none());
        let login = b"a LOGIN {5}\r\n";
        assert!(append_prefix(login, &literal(login).unwrap()).is_none());
    }

    #[test]
    fn list_matches_the_fixed_folders() {
        assert_eq!(
            list_lines("LIST", b"", b"*"),
            "* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasNoChildren \\Sent) \"/\" \"Sent\"\r\n\
             * LIST (\\HasNoChildren \\Drafts) \"/\" \"Drafts\"\r\n* LIST (\\HasNoChildren \\Archive) \"/\" \"Archive\"\r\n\
             * LIST (\\HasNoChildren \\Trash) \"/\" \"Trash\"\r\n"
        );
        assert_eq!(
            list_lines("LSUB", b"", b"inbox"),
            "* LSUB (\\HasNoChildren) \"/\" \"INBOX\"\r\n"
        );
        assert_eq!(
            list_lines("LIST", b"", b"%r%"),
            "* LIST (\\HasNoChildren \\Drafts) \"/\" \"Drafts\"\r\n* LIST (\\HasNoChildren \\Archive) \"/\" \"Archive\"\r\n* LIST (\\HasNoChildren \\Trash) \"/\" \"Trash\"\r\n"
        );
        assert_eq!(list_lines("LIST", b"Sent/", b"*"), "");
        assert_eq!(list_lines("LIST", b"", b""), "* LIST (\\Noselect) \"/\" \"\"\r\n");
        assert!(wildcard(b"a%", b"ab") && !wildcard(b"a%", b"a/b") && wildcard(b"a*", b"a/b"));
    }

    #[test]
    fn worker_errors_map_to_imap_answers() {
        let refused = |status: u16| WorkerError::Refused {
            status,
            code: String::new(),
            message: String::new(),
        };
        assert_eq!(worker_reply(&refused(400)).0, "BAD Request refused by the mail server");
        assert_eq!(
            worker_reply(&refused(401)),
            ("NO [AUTHENTICATIONFAILED] App password no longer valid".into(), true)
        );
        assert!(worker_reply(&refused(404)).0.starts_with("NO [NONEXISTENT]"));
        assert!(worker_reply(&refused(413)).0.starts_with("NO [TOOBIG]"));
        assert!(worker_reply(&refused(429)).0.starts_with("NO [UNAVAILABLE]"));
        assert!(worker_reply(&refused(503)).0.starts_with("NO [UNAVAILABLE]"));
        let transport = WorkerError::Transport {
            connect: true,
            detail: String::new(),
        };
        assert!(worker_reply(&transport).0.starts_with("NO [UNAVAILABLE]"));
    }

    #[test]
    fn batches_fit_the_session_share_and_the_uid_limit() {
        const MIB: u32 = 1 << 20;
        assert_eq!(batches(&[]), [] as [Range<usize>; 0]);
        assert_eq!(batches(&[1; 250]), [0..100, 100..200, 200..250]);
        assert_eq!(batches(&[10 * MIB, 10 * MIB, 10 * MIB, 10 * MIB]), [0..3, 3..4]);
        assert_eq!(batches(&[MAX_FETCH_BYTES, 6 * MIB, MAX_FETCH_BYTES]), [0..2, 2..3]);
        assert_eq!(batches(&[MAX_FETCH_BYTES, 7 * MIB]), [0..1, 1..2]);
        assert_eq!(batches(&[u32::MAX, 1]), [0..1, 1..2]);
        assert_eq!(frame_max(10 << 20, Need::Header), MAX_HEAD);
        assert_eq!(frame_max(u32::MAX, Need::Full), MAX_FETCH_BYTES);
        assert_eq!(header_block(b"A: b\r\n\r\nbody"), b"A: b\r\n\r\n");
        assert_eq!(header_block(b"A: b\r\n"), b"A: b\r\n");
    }

    #[test]
    fn tags_of_broken_commands() {
        assert_eq!(tag_of(b"a1 FOO\r\n"), "a1");
        assert_eq!(tag_of(b"\r\n"), "*");
        assert_eq!(tag_of(b"a{ X\r\n"), "*");
    }
}
