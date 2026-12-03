//! FETCH responses: ENVELOPE, BODYSTRUCTURE, body sections and partials.
//!
//! Adapted from third-party code (MIT, Copyright (c) 2026 Anomaly Innovations, Inc., see NOTICE),
//! ported to mail-parser 1.0 and to entries that come from the Worker.

use crate::mailbox::Meta;
use imap_codec::imap_types::fetch::{MessageDataItemName as Item, Part, Section};
use mail_parser::{Address, AddressList, Headers, MessageParser, MessagePart, PartFlags};
use std::{borrow::Cow, fmt::Write as _};

/// How much of a message a FETCH or SEARCH needs from the Worker.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Need {
    Meta,
    Header,
    Full,
}

pub fn need(items: &[Item<'_>]) -> Need {
    items
        .iter()
        .map(|item| match item {
            Item::Flags | Item::Uid | Item::Rfc822Size | Item::InternalDate => Need::Meta,
            Item::Envelope | Item::Rfc822Header => Need::Header,
            Item::BodyExt {
                section:
                    Some(Section::Header(None) | Section::HeaderFields(None, _) | Section::HeaderFieldsNot(None, _)),
                ..
            } => Need::Header,
            _ => Need::Full,
        })
        .max()
        .unwrap_or(Need::Meta)
}

/// Whether reading these items marks the message \Seen (RFC 3501 6.4.5).
pub fn sets_seen(items: &[Item<'_>]) -> bool {
    items
        .iter()
        .any(|i| matches!(i, Item::Rfc822 | Item::Rfc822Text | Item::BodyExt { peek: false, .. }))
}

pub fn quoted(s: &str) -> String {
    if s.bytes().any(|b| !(32..127).contains(&b)) {
        format!("{{{}}}\r\n{}", s.len(), s.replace('\0', " "))
    } else {
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

fn nstring(s: Option<&str>) -> String {
    s.map(quoted).unwrap_or_else(|| "NIL".into())
}

/// The offset right after the header block's blank line, or the whole message when it has none.
pub fn header_end(raw: &[u8]) -> usize {
    if raw.starts_with(b"\r\n") {
        2
    } else {
        memchr::memmem::find(raw, b"\r\n\r\n").map_or(raw.len(), |p| p + 4)
    }
}

/// A raw header value as one line: trimmed, with folding removed.
fn unfolded(raw: &[u8]) -> String {
    let text = String::from_utf8_lossy(raw);
    text.replace("\r\n", "").replace('\n', "").trim().to_owned()
}

fn raw_header(h: &Headers<'_>, name: &str) -> Option<String> {
    h.get(name).map(|v| unfolded(v.raw_value()))
}

/// mail-parser hands out display names decoded. ENVELOPE carries header data as written, so a non-ASCII name goes
/// back out as one RFC 2047 encoded word, which every client decodes.
fn encoded_word(name: &str) -> std::borrow::Cow<'_, str> {
    if name.is_ascii() {
        return name.into();
    }
    use base64::{Engine as _, engine::general_purpose::STANDARD};
    format!("=?UTF-8?B?{}?=", STANDARD.encode(name)).into()
}

fn mailbox(name: Option<&str>, address: Option<&str>) -> Option<String> {
    let address = address?;
    let name = name.map(encoded_word);
    let (route, mailbox) = match address.strip_prefix('@').and_then(|_| address.split_once(':')) {
        Some((route, rest)) => (Some(route), rest),
        None => (None, address),
    };
    let (local, domain) = mailbox.rsplit_once('@').unwrap_or((mailbox, ""));
    Some(format!(
        "({} {} {} {})",
        nstring(name.as_deref()),
        nstring(route),
        quoted(local),
        quoted(domain)
    ))
}

fn addresses(list: Option<AddressList<'_>>) -> String {
    let mut out = String::new();
    for a in list.iter().flat_map(|l| l.iter()) {
        match a {
            Address::Mailbox(m) => out.extend(mailbox(m.name(), m.address())),
            Address::Group(g) => {
                if let Some(name) = g.name() {
                    let _ = write!(out, "(NIL NIL {} NIL)", quoted(&encoded_word(name)));
                }
                for m in g.mailboxes() {
                    out.extend(mailbox(m.name(), m.address()));
                }
                if g.name().is_some() {
                    out.push_str("(NIL NIL NIL NIL)");
                }
            }
        }
    }
    if out.is_empty() {
        "NIL".into()
    } else {
        format!("({out})")
    }
}

fn with_address(list: Option<AddressList<'_>>) -> Option<AddressList<'_>> {
    list.filter(|l| l.mailboxes().any(|m| m.address().is_some()))
}

fn envelope(h: Option<Headers<'_>>) -> String {
    let Some(h) = h else {
        return "(NIL NIL NIL NIL NIL NIL NIL NIL NIL NIL)".into();
    };
    let fields = [
        nstring(raw_header(&h, "Date").as_deref()),
        nstring(raw_header(&h, "Subject").as_deref()),
        addresses(h.from()),
        addresses(with_address(h.sender()).or(h.from())),
        addresses(with_address(h.reply_to()).or(h.from())),
        addresses(h.to()),
        addresses(h.cc()),
        addresses(h.bcc()),
        nstring(raw_header(&h, "In-Reply-To").as_deref()),
        nstring(raw_header(&h, "Message-ID").as_deref()),
    ];
    format!("({})", fields.join(" "))
}

/// Parse limits for BODYSTRUCTURE and part sections. A message past them is shown as one opaque part.
const MAX_DEPTH: usize = 16;
const MAX_PARTS: usize = 200;
const MAX_ENCODED_NESTING: usize = 2;

fn parse(raw: &[u8]) -> Option<mail_parser::Message<'_>> {
    let m = MessageParser::new()
        .max_depth(MAX_DEPTH)
        .max_parts(MAX_PARTS)
        .max_encoded_nesting(MAX_ENCODED_NESTING)
        .parse(raw)?;
    let limited = m.parts().any(|p| p.flags().contains(PartFlags::LIMIT_REACHED));
    (!limited).then_some(m)
}

/// RFC 5322 attribute characters that need no percent-encoding in an RFC 2231 value.
fn attr_char(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&b)
}

/// A body-fld-param list, or NIL. mail-parser decodes RFC 2231 and RFC 2047 values to UTF-8; a non-ASCII value goes
/// back out in RFC 2231 form (`name*` `utf-8''%C3%BC...`), as Dovecot answers for RFC 2231 input, so the
/// string stays 7-bit and every client can decode it.
fn params<'a>(attrs: impl Iterator<Item = (&'a str, &'a str)>) -> Option<String> {
    let list: Vec<String> = attrs
        .map(|(k, v)| {
            if v.is_ascii() {
                format!("{} {}", quoted(k), quoted(v))
            } else {
                let mut value = String::from("utf-8''");
                for b in v.bytes() {
                    if attr_char(b) {
                        value.push(char::from(b));
                    } else {
                        let _ = write!(value, "%{b:02X}");
                    }
                }
                format!("{} {}", quoted(&format!("{k}*")), quoted(&value))
            }
        })
        .collect();
    (!list.is_empty()).then(|| format!("({})", list.join(" ")))
}

/// body-fld-dsp, body-fld-lang and body-fld-loc: the extension fields both part kinds end with.
fn dsp_lang_loc(p: &MessagePart<'_>) -> String {
    let dsp = match p.content_disposition() {
        Some(d) => format!(
            "({} {})",
            quoted(d.ctype()),
            params(d.attributes()).unwrap_or_else(|| "NIL".into())
        ),
        None => "NIL".into(),
    };
    let lang = match p.content_language() {
        Some(l) if l.len() == 1 => nstring(l.first()),
        Some(l) if !l.is_empty() => format!("({})", l.iter().map(quoted).collect::<Vec<_>>().join(" ")),
        _ => "NIL".into(),
    };
    format!("{dsp} {lang} {}", nstring(p.content_location()))
}

/// BODY (`extended` false) or BODYSTRUCTURE (true, with the RFC 3501 7.4.2 extension data).
fn structure(p: MessagePart<'_>, extended: bool) -> String {
    let ct = p.content_type();
    let sub = ct.as_ref().and_then(|c| c.subtype()).unwrap_or("plain");
    if p.is_multipart() && p.children().len() > 0 {
        let children: String = p.children().map(|c| structure(c, extended)).collect();
        if !extended {
            return format!("({children} {})", quoted(sub));
        }
        let params = ct
            .as_ref()
            .and_then(|c| params(c.attributes()))
            .unwrap_or_else(|| "NIL".into());
        return format!("({children} {} {params} {})", quoted(sub), dsp_lang_loc(&p));
    }
    let ty = ct.as_ref().map_or("text", |c| c.ctype());
    let params = match ct.as_ref().and_then(|c| params(c.attributes())) {
        Some(p) => p,
        None if ty.eq_ignore_ascii_case("text") => r#"("charset" "us-ascii")"#.into(),
        None => "NIL".into(),
    };
    let body = p.raw_body();
    let lines = body.iter().filter(|&&b| b == b'\n').count();
    // As written: mail-parser drops the angle brackets of Content-ID and decodes Content-Description.
    let raw = |name: &str| p.headers().get(name).map(|h| unfolded(h.raw_value()));
    let mut out = format!(
        "({} {} {params} {} {} {} {}",
        quoted(ty),
        quoted(sub),
        nstring(raw("Content-ID").as_deref()),
        nstring(raw("Content-Description").as_deref()),
        quoted(p.content_transfer_encoding().unwrap_or("7bit")),
        body.len()
    );
    if let Some(n) = p.nested() {
        let _ = write!(
            out,
            " {} {} {lines}",
            envelope(Some(n.headers())),
            structure(n.root_part(), extended)
        );
    } else if ty.eq_ignore_ascii_case("text") {
        let _ = write!(out, " {lines}");
    }
    if extended {
        let _ = write!(out, " {} {}", nstring(raw("Content-MD5").as_deref()), dsp_lang_loc(&p));
    }
    out.push(')');
    out
}

fn resolve<'a>(m: &'a mail_parser::Message<'_>, part: &Part) -> Option<MessagePart<'a>> {
    let mut node = m.root_part();
    for (i, n) in part.0.as_ref().iter().enumerate() {
        let inner = if i == 0 { None } else { node.nested() };
        if let Some(inner) = inner {
            node = inner.root_part()
        }
        if node.is_multipart() {
            node = node.children().nth(n.get() as usize - 1)?
        } else if n.get() != 1 || (i != 0 && inner.is_none()) {
            return None;
        }
    }
    Some(node)
}

/// A section's name as the response echoes it, and its bytes (None: the part doesn't exist).
fn section<'a>(
    s: Option<&Section<'_>>,
    raw: &'a [u8],
    m: Option<&'a mail_parser::Message<'_>>,
) -> (String, Option<Cow<'a, [u8]>>) {
    let Some(s) = s else {
        return (String::new(), Some(raw.into()));
    };
    let (part, key) = match s {
        Section::Part(p) => (Some(p), ""),
        Section::Header(p) => (p.as_ref(), "HEADER"),
        Section::Mime(p) => (Some(p), "MIME"),
        Section::Text(p) => (p.as_ref(), "TEXT"),
        Section::HeaderFields(p, _) => (p.as_ref(), "HEADER.FIELDS"),
        Section::HeaderFieldsNot(p, _) => (p.as_ref(), "HEADER.FIELDS.NOT"),
    };
    let mut name = part
        .map(|p| {
            p.0.as_ref()
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
                .join(".")
        })
        .unwrap_or_default();
    if !name.is_empty() && !key.is_empty() {
        name.push('.')
    }
    name.push_str(key);
    let mut slice = raw;
    let mut end = header_end(raw);
    if let Some(p) = part {
        let Some(p) = m.and_then(|m| resolve(m, p)) else {
            return (name, None);
        };
        slice = p.raw();
        end = p.raw_headers().len();
        if !matches!(s, Section::Part(_) | Section::Mime(_))
            && let Some(n) = p.nested()
        {
            slice = p.raw_body();
            end = n.root_part().raw_headers().len().min(slice.len());
        }
    }
    match s {
        Section::HeaderFields(_, f) | Section::HeaderFieldsNot(_, f) => {
            let fields = f.as_ref();
            let names: Vec<String> = fields
                .iter()
                .map(|a| {
                    let b = a.as_ref();
                    if b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'-') {
                        String::from_utf8_lossy(b).into_owned()
                    } else {
                        quoted(&String::from_utf8_lossy(b))
                    }
                })
                .collect();
            let _ = write!(name, " ({})", names.join(" "));
            let not = matches!(s, Section::HeaderFieldsNot(..));
            let mut body = vec![];
            let mut keep = false;
            for line in slice[..end].split_inclusive(|&b| b == b'\n') {
                if line == b"\r\n" {
                    break;
                }
                if !line.starts_with(b" ") && !line.starts_with(b"\t") {
                    keep = line.iter().position(|&b| b == b':').is_some_and(|i| {
                        fields
                            .iter()
                            .any(|f| f.as_ref().eq_ignore_ascii_case(line[..i].trim_ascii_end()))
                    }) ^ not;
                }
                if keep {
                    body.extend(line)
                }
            }
            body.extend(b"\r\n");
            (name, Some(body.into()))
        }
        Section::Header(_) | Section::Mime(_) => (name, Some(slice[..end].into())),
        _ => (name, Some(slice[end..].into())),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum RenderError {
    Unsupported,
    /// The sections asked for add up to more than one message may answer.
    TooLarge,
}

/// One message's FETCH response at most: the whole message once, plus room for the other items. It bounds what
/// repeated or overlapping sections can make one response hold in memory.
const MAX_RESPONSE: usize = crate::worker::MAX_MESSAGE_BYTES as usize + (1 << 20);

/// Appends one message's FETCH response. `raw` holds as much of the message as `need(items)` asked for; `flags` is
/// the message's flag list as IMAP writes it.
pub fn render(
    out: &mut Vec<u8>,
    seq: usize,
    e: &Meta,
    flags: &str,
    raw: &[u8],
    items: &[Item<'_>],
) -> Result<(), RenderError> {
    let mut parsed = None;
    let start = out.len();
    let _ = write!(Buf(out), "* {seq} FETCH (");
    for (i, item) in items.iter().enumerate() {
        if i != 0 {
            out.push(b' ')
        }
        let text = match item {
            Item::Flags => format!("FLAGS ({flags})"),
            Item::Uid => format!("UID {}", e.uid),
            Item::Rfc822Size => format!("RFC822.SIZE {}", e.size),
            Item::InternalDate => format!("INTERNALDATE \"{}\"", e.date().format("%d-%b-%Y %H:%M:%S %z")),
            Item::Envelope => {
                let headers = MessageParser::new().parse_headers(raw);
                format!("ENVELOPE {}", envelope(headers.as_ref().map(|m| m.headers())))
            }
            Item::Body | Item::BodyStructure => {
                let m = parsed.get_or_insert_with(|| parse(raw)).as_ref();
                let extended = matches!(item, Item::BodyStructure);
                let shape = m.map(|m| structure(m.root_part(), extended)).unwrap_or_else(|| {
                    format!("(\"APPLICATION\" \"OCTET-STREAM\" NIL NIL NIL \"8BIT\" {})", raw.len())
                });
                let name = if matches!(item, Item::Body) {
                    "BODY"
                } else {
                    "BODYSTRUCTURE"
                };
                format!("{name} {shape}")
            }
            Item::BodyExt { .. } | Item::Rfc822 | Item::Rfc822Text | Item::Rfc822Header => {
                let (key, bytes, partial) = match item {
                    Item::BodyExt {
                        section: s, partial, ..
                    } => {
                        let whole_message_section = s.as_ref().is_none_or(|v| {
                            matches!(
                                v,
                                Section::Header(None)
                                    | Section::Text(None)
                                    | Section::HeaderFields(None, _)
                                    | Section::HeaderFieldsNot(None, _)
                            )
                        });
                        let m = if whole_message_section {
                            None
                        } else {
                            parsed.get_or_insert_with(|| parse(raw)).as_ref()
                        };
                        let (name, bytes) = section(s.as_ref(), raw, m);
                        (format!("BODY[{name}]"), bytes, *partial)
                    }
                    Item::Rfc822Header => (
                        "RFC822.HEADER".into(),
                        Some(Cow::Borrowed(&raw[..header_end(raw)])),
                        None,
                    ),
                    Item::Rfc822Text => ("RFC822.TEXT".into(), Some(Cow::Borrowed(&raw[header_end(raw)..])), None),
                    _ => ("RFC822".into(), Some(Cow::Borrowed(raw)), None),
                };
                out.extend(key.bytes());
                if let Some((start, _)) = partial {
                    let _ = write!(Buf(out), "<{start}>");
                }
                match bytes {
                    Some(data) => {
                        let slice = match partial {
                            Some((start, n)) => data
                                .get(start as usize..)
                                .map(|s| &s[..s.len().min(n.get() as usize)])
                                .unwrap_or_default(),
                            None => &data,
                        };
                        if out.len() - start + slice.len() > MAX_RESPONSE {
                            return Err(RenderError::TooLarge);
                        }
                        let _ = write!(Buf(out), " {{{}}}\r\n", slice.len());
                        out.extend(slice)
                    }
                    None => out.extend(b" NIL"),
                }
                continue;
            }
            _ => return Err(RenderError::Unsupported),
        };
        out.extend(text.bytes());
    }
    out.extend(b")\r\n");
    Ok(())
}

/// `write!` into a byte buffer.
struct Buf<'a>(&'a mut Vec<u8>);
impl std::fmt::Write for Buf<'_> {
    fn write_str(&mut self, s: &str) -> std::fmt::Result {
        self.0.extend_from_slice(s.as_bytes());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use imap_codec::{CommandCodec, decode::Decoder, imap_types::command::CommandBody};

    const MAIL: &[u8] = b"Date: Fri, 2 Jan 2026 03:04:05 +0000\r\nFrom: Ada <ada@example.com>\r\nTo: team: bob@b.test;, carol@c.test\r\nSubject: Report\r\n  continued\r\nMessage-ID: <1@x>\r\nContent-Type: multipart/mixed; boundary=XX\r\n\r\npre\r\n--XX\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello\r\nworld\r\n--XX\r\nContent-Type: message/rfc822\r\n\r\nSubject: inner\r\nFrom: z@z.test\r\n\r\ninner body\r\n--XX--\r\n";

    fn entry() -> Meta {
        Meta {
            uid: 42,
            size: MAIL.len() as u32,
            date: chrono::DateTime::parse_from_rfc3339("2026-01-02T03:04:05+01:00")
                .unwrap()
                .timestamp(),
            flags: Default::default(),
            modseq: 1,
        }
    }

    fn fetch(items: &str, raw: &[u8]) -> String {
        let line = format!("a FETCH 1 {items}\r\n");
        let (_, cmd) = CommandCodec::new().decode(line.as_bytes()).unwrap();
        let CommandBody::Fetch {
            macro_or_item_names, ..
        } = cmd.body
        else {
            panic!()
        };
        let items: Vec<Item<'_>> = match macro_or_item_names {
            imap_codec::imap_types::fetch::MacroOrMessageDataItemNames::Macro(m) => m
                .expand()
                .into_iter()
                .map(imap_codec::imap_types::IntoStatic::into_static)
                .collect(),
            imap_codec::imap_types::fetch::MacroOrMessageDataItemNames::MessageDataItemNames(v) => v,
        };
        let mut out = vec![];
        render(&mut out, 1, &entry(), "\\Seen", raw, &items).unwrap();
        String::from_utf8(out).unwrap()
    }

    fn items_need(items: &str) -> Need {
        let line = format!("a FETCH 1 {items}\r\n");
        let (_, cmd) = CommandCodec::new().decode(line.as_bytes()).unwrap();
        let CommandBody::Fetch {
            macro_or_item_names, ..
        } = cmd.body
        else {
            panic!()
        };
        match macro_or_item_names {
            imap_codec::imap_types::fetch::MacroOrMessageDataItemNames::Macro(m) => need(&m.expand()),
            imap_codec::imap_types::fetch::MacroOrMessageDataItemNames::MessageDataItemNames(v) => need(&v),
        }
    }

    #[test]
    fn need_reads_only_what_items_use() {
        assert_eq!(items_need("(UID FLAGS RFC822.SIZE INTERNALDATE)"), Need::Meta);
        assert_eq!(items_need("ALL"), Need::Header);
        assert_eq!(
            items_need("(UID BODY.PEEK[HEADER.FIELDS (From Subject)])"),
            Need::Header
        );
        assert_eq!(items_need("(BODY.PEEK[1.HEADER])"), Need::Full);
        assert_eq!(items_need("(BODYSTRUCTURE)"), Need::Full);
        assert_eq!(items_need("(BODY.PEEK[]<0.100>)"), Need::Full);
    }

    #[test]
    fn envelope_and_meta_items() {
        assert_eq!(
            fetch("(UID FLAGS RFC822.SIZE INTERNALDATE ENVELOPE)", MAIL),
            format!(
                "* 1 FETCH (UID 42 FLAGS (\\Seen) RFC822.SIZE {} INTERNALDATE \"02-Jan-2026 02:04:05 +0000\" ENVELOPE (\"Fri, 2 Jan 2026 03:04:05 +0000\" \"Report  continued\" ((\"Ada\" NIL \"ada\" \"example.com\")) ((\"Ada\" NIL \"ada\" \"example.com\")) ((\"Ada\" NIL \"ada\" \"example.com\")) ((NIL NIL \"team\" NIL)(NIL NIL \"bob\" \"b.test\")(NIL NIL NIL NIL)(NIL NIL \"carol\" \"c.test\")) NIL NIL NIL \"<1@x>\"))\r\n",
                MAIL.len()
            )
        );
    }

    /// Apple Mail: multipart/alternative inside multipart/mixed, a PDF with an RFC 2231 non-ASCII filename.
    const APPLE: &[u8] = b"From: Ada <ada@example.com>\r\nTo: hello@example.test\r\nSubject: =?utf-8?Q?Gr=C3=BC=C3=9Fe?=\r\nMime-Version: 1.0 (Mac OS X Mail 16.0)\r\nContent-Type: multipart/mixed;\r\n\tboundary=\"Apple-Mail=_A1\"\r\n\r\n--Apple-Mail=_A1\r\nContent-Type: multipart/alternative;\r\n\tboundary=\"Apple-Mail=_B2\"\r\n\r\n--Apple-Mail=_B2\r\nContent-Transfer-Encoding: quoted-printable\r\nContent-Type: text/plain;\r\n\tcharset=utf-8\r\n\r\nHallo Gr=C3=BC=C3=9Fe\r\n--Apple-Mail=_B2\r\nContent-Transfer-Encoding: 7bit\r\nContent-Type: text/html;\r\n\tcharset=us-ascii\r\n\r\n<html><body>Hallo</body></html>\r\n--Apple-Mail=_B2--\r\n\r\n--Apple-Mail=_A1\r\nContent-Disposition: attachment;\r\n\tfilename*=utf-8''%C3%BCbersicht.pdf\r\nContent-Type: application/pdf;\r\n\tx-unix-mode=0644;\r\n\tname*=utf-8''%C3%BCbersicht.pdf\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--Apple-Mail=_A1--\r\n";

    /// Thunderbird: text and related HTML with an inline image (Content-ID), an attachment whose name is an RFC 2047
    /// encoded word, and a forwarded message.
    const THUNDERBIRD: &[u8] = b"From: Grace <grace@example.org>\r\nTo: hello@example.test\r\nSubject: report\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=\"------------mix\"\r\nContent-Language: en-US\r\n\r\nThis is a multi-part message in MIME format.\r\n--------------mix\r\nContent-Type: multipart/alternative; boundary=\"------------alt\"\r\n\r\n--------------alt\r\nContent-Type: text/plain; charset=UTF-8; format=flowed\r\nContent-Transfer-Encoding: 7bit\r\n\r\nSee the chart.\r\n\r\n--------------alt\r\nContent-Type: multipart/related; boundary=\"------------rel\"\r\n\r\n--------------rel\r\nContent-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\n<img src=\"cid:part1.abc@example.org\">\r\n--------------rel\r\nContent-Type: image/png; name=\"chart.png\"\r\nContent-Disposition: inline; filename=\"chart.png\"\r\nContent-Id: <part1.abc@example.org>\r\nContent-Transfer-Encoding: base64\r\n\r\niVBORw0KGgo=\r\n--------------rel--\r\n\r\n--------------alt--\r\n--------------mix\r\nContent-Type: text/plain; charset=UTF-8; name=\"=?UTF-8?B?w7xiZXIudHh0?=\"\r\nContent-Disposition: attachment; filename=\"=?UTF-8?B?w7xiZXIudHh0?=\"\r\nContent-Language: de\r\nContent-Transfer-Encoding: base64\r\n\r\nw7xiZXI=\r\n--------------mix\r\nContent-Type: message/rfc822; name=\"fwd.eml\"\r\nContent-Disposition: attachment; filename=\"fwd.eml\"\r\n\r\nFrom: z@z.test\r\nSubject: inner\r\nMessage-ID: <in@z>\r\n\r\ninner body\r\n--------------mix--\r\n";

    /// The response line, after checking it against imap-codec's response grammar (an independent RFC 3501 parser).
    fn shape(items: &str, raw: &[u8]) -> String {
        use imap_codec::ResponseCodec;
        let out = fetch(items, raw);
        assert!(
            matches!(ResponseCodec::new().decode(out.as_bytes()), Ok(([], _))),
            "not valid RFC 3501: {out}"
        );
        out.trim_end().to_owned()
    }

    #[test]
    fn bodystructure_of_an_apple_mail_message() {
        assert_eq!(
            shape("(BODYSTRUCTURE)", APPLE),
            concat!(
                r#"* 1 FETCH (BODYSTRUCTURE ((("text" "plain" ("charset" "utf-8") NIL NIL "quoted-printable" 21 0 NIL NIL NIL NIL)"#,
                r#"("text" "html" ("charset" "us-ascii") NIL NIL "7bit" 31 0 NIL NIL NIL NIL) "alternative" ("boundary" "Apple-Mail=_B2") NIL NIL NIL)"#,
                r#"("application" "pdf" ("x-unix-mode" "0644" "name*" "utf-8''%C3%BCbersicht.pdf") NIL NIL "base64" 12 NIL ("attachment" ("filename*" "utf-8''%C3%BCbersicht.pdf")) NIL NIL)"#,
                r#" "mixed" ("boundary" "Apple-Mail=_A1") NIL NIL NIL))"#,
            )
        );
        // BODY stays without extension data.
        assert_eq!(
            shape("(BODY)", APPLE),
            concat!(
                r#"* 1 FETCH (BODY ((("text" "plain" ("charset" "utf-8") NIL NIL "quoted-printable" 21 0)"#,
                r#"("text" "html" ("charset" "us-ascii") NIL NIL "7bit" 31 0) "alternative")"#,
                r#"("application" "pdf" ("x-unix-mode" "0644" "name*" "utf-8''%C3%BCbersicht.pdf") NIL NIL "base64" 12) "mixed"))"#,
            )
        );
    }

    #[test]
    fn bodystructure_of_a_thunderbird_message() {
        assert_eq!(
            shape("(BODYSTRUCTURE)", THUNDERBIRD),
            concat!(
                r#"* 1 FETCH (BODYSTRUCTURE ((("text" "plain" ("charset" "UTF-8" "format" "flowed") NIL NIL "7bit" 16 1 NIL NIL NIL NIL)"#,
                r#"(("text" "html" ("charset" "UTF-8") NIL NIL "7bit" 37 0 NIL NIL NIL NIL)"#,
                r#"("image" "png" ("name" "chart.png") "<part1.abc@example.org>" NIL "base64" 12 NIL ("inline" ("filename" "chart.png")) NIL NIL)"#,
                r#" "related" ("boundary" "------------rel") NIL NIL NIL) "alternative" ("boundary" "------------alt") NIL NIL NIL)"#,
                r#"("text" "plain" ("charset" "UTF-8" "name*" "utf-8''%C3%BCber.txt") NIL NIL "base64" 8 0 NIL ("attachment" ("filename*" "utf-8''%C3%BCber.txt")) "de" NIL)"#,
                r#"("message" "rfc822" ("name" "fwd.eml") NIL NIL "7bit" 64"#,
                r#" (NIL "inner" ((NIL NIL "z" "z.test")) ((NIL NIL "z" "z.test")) ((NIL NIL "z" "z.test")) NIL NIL NIL NIL "<in@z>")"#,
                r#" ("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 10 0 NIL NIL NIL NIL) 4 NIL ("attachment" ("filename" "fwd.eml")) NIL NIL)"#,
                r#" "mixed" ("boundary" "------------mix") NIL "en-US" NIL))"#,
            )
        );
        assert!(
            shape("(BODY)", THUNDERBIRD)
                .ends_with(r#"("text" "plain" ("charset" "us-ascii") NIL NIL "7bit" 10 0) 4) "mixed"))"#)
        );
        let simple = shape("(BODYSTRUCTURE)", MAIL);
        assert!(
            simple.ends_with(r#"3 NIL NIL NIL NIL) "mixed" ("boundary" "XX") NIL NIL NIL))"#),
            "{simple}"
        );
    }

    #[test]
    fn envelope_keeps_header_data_as_written() {
        assert_eq!(
            shape(
                "(ENVELOPE)",
                b"From: =?UTF-8?Q?J=C3=BCrgen?= <j@x.test>\r\nSubject: =?UTF-8?B?w7xuw69jw7hkw6k=?=\r\n\r\n"
            ),
            concat!(
                r#"* 1 FETCH (ENVELOPE (NIL "=?UTF-8?B?w7xuw69jw7hkw6k=?=" (("=?UTF-8?B?SsO8cmdlbg==?=" NIL "j" "x.test"))"#,
                r#" (("=?UTF-8?B?SsO8cmdlbg==?=" NIL "j" "x.test")) (("=?UTF-8?B?SsO8cmdlbg==?=" NIL "j" "x.test")) NIL NIL NIL NIL NIL))"#,
            )
        );
    }

    #[test]
    fn sections_and_partials() {
        assert_eq!(
            fetch("(BODY.PEEK[1])", MAIL),
            "* 1 FETCH (BODY[1] {12}\r\nhello\r\nworld)\r\n"
        );
        assert_eq!(
            fetch("(BODY.PEEK[1]<2.5>)", MAIL),
            "* 1 FETCH (BODY[1]<2> {5}\r\nllo\r\n)\r\n"
        );
        assert_eq!(
            fetch("(BODY.PEEK[2.HEADER])", MAIL),
            "* 1 FETCH (BODY[2.HEADER] {34}\r\nSubject: inner\r\nFrom: z@z.test\r\n\r\n)\r\n"
        );
        assert_eq!(
            fetch("(BODY.PEEK[2.TEXT])", MAIL),
            "* 1 FETCH (BODY[2.TEXT] {10}\r\ninner body)\r\n"
        );
        assert_eq!(fetch("(BODY.PEEK[9])", MAIL), "* 1 FETCH (BODY[9] NIL)\r\n");
        assert_eq!(
            fetch("(BODY.PEEK[HEADER.FIELDS (SUBJECT message-id)])", MAIL),
            "* 1 FETCH (BODY[HEADER.FIELDS (SUBJECT message-id)] {51}\r\nSubject: Report\r\n  continued\r\nMessage-ID: <1@x>\r\n\r\n)\r\n"
        );
        let head = &MAIL[..header_end(MAIL)];
        assert_eq!(fetch("(RFC822.HEADER)", head), fetch("(RFC822.HEADER)", MAIL));
        let whole = fetch("(BODY[])", MAIL);
        assert!(whole.starts_with(&format!("* 1 FETCH (BODY[] {{{}}}\r\nDate:", MAIL.len())));
        assert_eq!(
            fetch("(BODY[]<99999.5>)", MAIL),
            "* 1 FETCH (BODY[]<99999> {0}\r\n)\r\n"
        );
    }

    #[test]
    fn repeated_sections_cannot_grow_a_response_past_one_message() {
        let big = [MAIL, &vec![b'x'; 6 << 20]].concat();
        let line = "a FETCH 1 (BODY.PEEK[] BODY.PEEK[] BODY.PEEK[] BODY.PEEK[] BODY.PEEK[])\r\n";
        let (_, cmd) = CommandCodec::new().decode(line.as_bytes()).unwrap();
        let CommandBody::Fetch {
            macro_or_item_names, ..
        } = cmd.body
        else {
            panic!()
        };
        let imap_codec::imap_types::fetch::MacroOrMessageDataItemNames::MessageDataItemNames(items) =
            macro_or_item_names
        else {
            panic!()
        };
        let mut out = vec![];
        assert_eq!(
            render(&mut out, 1, &entry(), "\\Seen", &big, &items),
            Err(RenderError::TooLarge)
        );
    }

    #[test]
    fn quoting_switches_to_a_literal_for_unprintable_text() {
        assert_eq!(quoted("a\"b\\"), "\"a\\\"b\\\\\"");
        assert_eq!(quoted("caf\u{e9}"), "{5}\r\ncaf\u{e9}");
    }
}
