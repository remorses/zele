//! SEARCH, answered in the gateway from the session's message list and, when a key needs them, the message's
//! headers or bytes read from the Worker.
//!
//! Adapted from third-party code (MIT, Copyright (c) 2026 Anomaly Innovations, Inc., see NOTICE),
//! without its store index and MODSEQ keys.

use crate::{
    fetch::Need,
    fetch::header_end,
    mailbox::{Keywords, Meta, ranges},
};
use imap_codec::imap_types::{search::SearchKey as K, sequence::SequenceSet};
use mail_parser::{Header, HeaderForm, Message, MessageParser};
use std::cell::OnceCell;

/// Longest SEARCH string; longer ones answer BAD.
const MAX_TERM: usize = 1024;

pub fn contains(set: &SequenceSet, n: u32, star: u32) -> bool {
    ranges(set, star).any(|(a, b)| (a..=b).contains(&n))
}

/// Whether `n` occurs in `h`, ignoring ASCII case (RFC 3501 6.4.4); an empty needle always does.
fn contains_ci(h: &[u8], n: &[u8]) -> bool {
    if n.is_empty() {
        return true;
    }
    if n.len() > h.len() {
        return false;
    }
    let needle = n.to_ascii_lowercase();
    let finder = memchr::memmem::Finder::new(&needle);
    // Lowered a window at a time; windows overlap by n.len() - 1 bytes so every match fits whole in one.
    const WINDOW: usize = 8192;
    let window = WINDOW.max(n.len() * 2);
    let step = window - (n.len() - 1);
    let mut buf = vec![0u8; window];
    let mut at = 0;
    loop {
        let w = &h[at..h.len().min(at + window)];
        let b = &mut buf[..w.len()];
        b.copy_from_slice(w);
        b.make_ascii_lowercase();
        if finder.find(b).is_some() {
            return true;
        }
        if at + window >= h.len() {
            return false;
        }
        at += step;
    }
}

/// Whether `needle` occurs in decoded text, ignoring case in any script. The needle is UTF-8 (CHARSET UTF-8, or
/// US-ASCII which is a subset).
fn contains_text(text: &str, needle: &[u8]) -> bool {
    let needle = String::from_utf8_lossy(needle).to_lowercase();
    needle.is_empty() || text.to_lowercase().contains(&needle)
}

/// A header value with its RFC 2047 encoded words decoded.
fn decoded(h: &Header<'_>) -> String {
    let parsed = h.parse_as(HeaderForm::Text);
    match parsed.value().as_text() {
        Some(text) => text.to_owned(),
        None => String::from_utf8_lossy(h.raw_value()).trim().to_owned(),
    }
}

/// One message under test; its header block and its MIME parts are parsed at most once.
struct Probe<'a> {
    e: &'a Meta,
    keywords: &'a Keywords,
    raw: &'a [u8],
    seq: u32,
    last: u32,
    uid_max: u32,
    headers: OnceCell<Option<Message<'a>>>,
    parts: OnceCell<Option<Message<'a>>>,
}

impl<'a> Probe<'a> {
    fn headers(&self) -> Option<&Message<'a>> {
        self.headers
            .get_or_init(|| MessageParser::new().parse_headers(self.raw))
            .as_ref()
    }
    /// Matches the value as written or decoded, so both an ASCII word inside an encoded subject and a non-ASCII
    /// term are found.
    fn header_has(m: &Message<'_>, name: &[u8], n: &[u8]) -> bool {
        m.headers().iter().any(|h| {
            h.raw_name().as_bytes().eq_ignore_ascii_case(name)
                && (contains_ci(h.raw_value().trim_ascii(), n) || contains_text(&decoded(&h), n))
        })
    }
    /// Text parts decoded (quoted-printable, base64, charset), for BODY and TEXT.
    fn text_parts_have(&self, n: &[u8]) -> bool {
        let parsed = self.parts.get_or_init(|| MessageParser::new().parse(self.raw));
        parsed
            .as_ref()
            .is_some_and(|m| m.parts().filter_map(|p| p.text()).any(|t| contains_text(&t, n)))
    }
    fn sent(&self) -> Option<chrono::NaiveDate> {
        let d = self.headers()?.date()?;
        chrono::NaiveDate::from_ymd_opt(i32::from(d.year), u32::from(d.month), u32::from(d.day))
    }
    fn has(&self, flag: &str) -> bool {
        self.e.flags.has(flag, self.keywords)
    }
    fn matches(&self, k: &K<'_>) -> bool {
        let e = self.e;
        let date = e.date().date_naive();
        match k {
            K::And(v) => v.as_ref().iter().all(|k| self.matches(k)),
            K::Or(a, b) => self.matches(a) || self.matches(b),
            K::Not(a) => !self.matches(a),
            K::SequenceSet(s) => contains(s, self.seq, self.last),
            K::Uid(s) => contains(s, e.uid, self.uid_max),
            K::All | K::Old => true,
            K::New | K::Recent => false,
            K::Seen => self.has("\\Seen"),
            K::Unseen => !self.has("\\Seen"),
            K::Deleted => self.has("\\Deleted"),
            K::Undeleted => !self.has("\\Deleted"),
            K::Flagged => self.has("\\Flagged"),
            K::Unflagged => !self.has("\\Flagged"),
            K::Answered => self.has("\\Answered"),
            K::Unanswered => !self.has("\\Answered"),
            K::Draft => self.has("\\Draft"),
            K::Undraft => !self.has("\\Draft"),
            K::Keyword(a) => self.has(a.inner()),
            K::Unkeyword(a) => !self.has(a.inner()),
            K::Before(d) => date < *d.as_ref(),
            K::On(d) => date == *d.as_ref(),
            K::Since(d) => date >= *d.as_ref(),
            K::SentBefore(d) => self.sent().is_some_and(|s| s < *d.as_ref()),
            K::SentOn(d) => self.sent() == Some(*d.as_ref()),
            K::SentSince(d) => self.sent().is_some_and(|s| s >= *d.as_ref()),
            K::Larger(s) => e.size > *s,
            K::Smaller(s) => e.size < *s,
            K::Body(n) => {
                contains_ci(&self.raw[header_end(self.raw)..], n.as_ref()) || self.text_parts_have(n.as_ref())
            }
            K::Text(n) => {
                contains_ci(self.raw, n.as_ref())
                    || self.text_parts_have(n.as_ref())
                    || self
                        .headers()
                        .is_some_and(|m| m.headers().iter().any(|h| contains_text(&decoded(&h), n.as_ref())))
            }
            K::Header(k, n) => self
                .headers()
                .is_some_and(|m| Self::header_has(m, k.as_ref(), n.as_ref())),
            K::Subject(n) => self
                .headers()
                .is_some_and(|m| Self::header_has(m, b"Subject", n.as_ref())),
            K::From(n) | K::To(n) | K::Cc(n) | K::Bcc(n) => {
                let Some(m) = self.headers() else {
                    return false;
                };
                let (name, list) = match k {
                    K::From(_) => ("From", m.from()),
                    K::To(_) => ("To", m.to()),
                    K::Cc(_) => ("Cc", m.cc()),
                    _ => ("Bcc", m.bcc()),
                };
                Self::header_has(m, name.as_bytes(), n.as_ref())
                    || list.is_some_and(|l| {
                        l.mailboxes()
                            .filter_map(|a| a.address())
                            .any(|s| contains_ci(s.as_bytes(), n.as_ref()))
                    })
            }
        }
    }
}

/// Where a message is in the folder: its sequence number, the last one, and the highest UID.
#[derive(Clone, Copy)]
pub struct Place {
    pub seq: u32,
    pub last: u32,
    pub uid_max: u32,
}

/// Whether a message matches every key (SEARCH's implicit AND). `raw` holds what `need` asked for.
pub fn matches_all(keys: &[K<'_>], e: &Meta, keywords: &Keywords, raw: &[u8], at: Place) -> bool {
    let Place { seq, last, uid_max } = at;
    let p = Probe {
        e,
        keywords,
        raw,
        seq,
        last,
        uid_max,
        headers: OnceCell::new(),
        parts: OnceCell::new(),
    };
    keys.iter().all(|k| p.matches(k))
}

pub fn need(k: &K<'_>) -> Need {
    match k {
        K::Body(_) | K::Text(_) => Need::Full,
        K::From(_)
        | K::To(_)
        | K::Cc(_)
        | K::Bcc(_)
        | K::Header(..)
        | K::Subject(_)
        | K::SentBefore(_)
        | K::SentOn(_)
        | K::SentSince(_) => Need::Header,
        K::Or(a, b) => need(a).max(need(b)),
        K::Not(k) => need(k),
        K::And(v) => v.as_ref().iter().map(need).max().unwrap_or(Need::Meta),
        _ => Need::Meta,
    }
}

pub fn bounded(k: &K<'_>) -> bool {
    match k {
        K::Body(q) | K::Text(q) | K::From(q) | K::To(q) | K::Cc(q) | K::Bcc(q) | K::Subject(q) => {
            q.as_ref().len() <= MAX_TERM
        }
        K::Header(key, q) => key.as_ref().len() <= MAX_TERM && q.as_ref().len() <= MAX_TERM,
        K::Not(q) => bounded(q),
        K::Or(a, b) => bounded(a) && bounded(b),
        K::And(v) => v.as_ref().iter().all(bounded),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use imap_codec::imap_types::core::AString;

    const MAIL: &[u8] = b"From: Ada Lovelace <Ada@Example.COM>\r\nTo: bob@b.test, \"Carol\" <carol@c.test>\r\nCc: dave@d.test\r\nSubject: Quarterly REPORT\r\nX-Tag:   Spaced Value  \r\nDate: Fri, 2 Jan 2026 03:04:05 +0000\r\n\r\nHello WORLD, caf\xc3\xa9 body\r\n";

    fn entry(keywords: &mut Keywords) -> Meta {
        let seen = crate::mailbox::system_bit("\\Seen").unwrap();
        Meta {
            uid: 1,
            size: MAIL.len() as u32,
            date: chrono::DateTime::parse_from_rfc3339("2026-01-02T03:04:05Z")
                .unwrap()
                .timestamp(),
            flags: crate::mailbox::Flags::new(seen, &["$label1".into()], keywords),
            modseq: 1,
        }
    }
    fn s(v: &str) -> AString<'static> {
        AString::try_from(v.to_owned()).unwrap()
    }
    fn hit(k: K<'_>, raw: &[u8]) -> bool {
        let mut keywords = Keywords::default();
        let e = entry(&mut keywords);
        let at = Place {
            seq: 1,
            last: 1,
            uid_max: 1,
        };
        matches_all(&[k], &e, &keywords, raw, at)
    }

    #[test]
    fn text_keys_ignore_case() {
        assert!(hit(K::Body(s("hello world")), MAIL));
        assert!(hit(K::Body(s("CAF\u{e9}")), MAIL));
        assert!(
            hit(K::Body(s("CAF\u{c9}")), MAIL),
            "decoded text folds case beyond ASCII"
        );
        assert!(!hit(K::Body(s("quarterly")), MAIL), "BODY skips the header block");
        assert!(hit(K::Text(s("quarterly report")), MAIL));
        assert!(hit(K::Subject(s("quarterly report")), MAIL));
        assert!(hit(K::Header(s("x-tag"), s("spaced value")), MAIL));
        assert!(hit(K::From(s("ada@example.com")), MAIL));
        assert!(hit(K::From(s("LOVELACE")), MAIL));
        assert!(hit(K::To(s("CAROL@c")), MAIL));
        assert!(hit(K::Cc(s("dave")), MAIL));
        assert!(!hit(K::Bcc(s("dave")), MAIL));
        assert!(!hit(K::From(s("bob")), MAIL));
    }

    #[test]
    fn encoded_words_and_encoded_bodies_are_searched_decoded() {
        let raw = "From: =?ISO-8859-1?Q?Andr=E9?= <andre@x.test>\r\nTo: =?UTF-8?B?SsO8cmdlbg==?= <j@x.test>\r\nSubject: zele e2e =?UTF-8?B?w7xuw69jw7hkw6kg4pyT?=\r\nX-Note: =?utf-8?q?caf=C3=A9_au_lait?=\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n--b\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nSch=C3=B6ne Gr=C3=BC=C3=9Fe\r\n--b\r\nContent-Type: text/plain; charset=iso-8859-1\r\nContent-Transfer-Encoding: base64\r\n\r\nY3LobWUgYnL7bOll\r\n--b--\r\n".as_bytes();
        let utf8 = |v: &str| AString::try_from(v.as_bytes().to_vec()).unwrap();
        assert!(hit(K::Subject(utf8("ünïcødé")), raw));
        assert!(hit(K::Subject(utf8("ÜNÏCØDÉ ✓")), raw), "case folds beyond ASCII");
        assert!(hit(K::Subject(s("zele e2e")), raw));
        assert!(hit(K::From(utf8("andré")), raw), "ISO-8859-1 Q encoding");
        assert!(hit(K::To(utf8("Jürgen")), raw));
        assert!(
            hit(K::Header(s("x-note"), utf8("café au")), raw),
            "Q encoding with underscores"
        );
        assert!(hit(K::Body(utf8("schöne grüße")), raw), "quoted-printable part");
        assert!(hit(K::Body(utf8("crème brûlée")), raw), "base64 ISO-8859-1 part");
        assert!(hit(K::Text(utf8("jürgen")), raw), "TEXT covers decoded headers");
        assert!(!hit(K::Subject(utf8("unicode")), raw));
    }

    #[test]
    fn flags_dates_and_sizes() {
        assert!(hit(K::Seen, b""));
        assert!(!hit(K::Unseen, b""));
        assert!(hit(
            K::Keyword(imap_codec::imap_types::core::Atom::try_from("$LABEL1").unwrap()),
            b""
        ));
        let day = |d: u32| chrono::NaiveDate::from_ymd_opt(2026, 1, d).unwrap().try_into().unwrap();
        assert!(hit(K::On(day(2)), b""));
        assert!(hit(K::Before(day(3)), b""));
        assert!(!hit(K::Since(day(3)), b""));
        assert!(hit(K::SentOn(day(2)), MAIL));
        assert!(hit(K::Larger(10), MAIL));
        assert!(hit(K::Not(Box::new(K::Deleted)), b""));
    }

    #[test]
    fn windows_overlap_so_matches_on_boundaries_are_found() {
        let mut h = vec![b'x'; 8192 * 3];
        for at in [0, 8191 - 3, 8192 - 1023, 8192, 8192 * 2 - 7, 8192 * 3 - 5] {
            let mut h = h.clone();
            h[at..at + 5].copy_from_slice(b"NeEdL");
            assert!(contains_ci(&h, b"needl"), "at {at}");
        }
        let long = vec![b'q'; 9000];
        h.extend(vec![b'Q'; 9000]);
        assert!(contains_ci(&h, &long));
        assert!(!contains_ci(b"abc", b"abcd"));
    }

    #[test]
    fn needs() {
        assert_eq!(need(&K::Seen), Need::Meta);
        assert_eq!(
            need(&K::Or(Box::new(K::Seen), Box::new(K::Subject(s("x"))))),
            Need::Header
        );
        assert_eq!(need(&K::Not(Box::new(K::Text(s("x"))))), Need::Full);
        assert!(!bounded(&K::Body(s(&"x".repeat(MAX_TERM + 1)))));
    }
}
