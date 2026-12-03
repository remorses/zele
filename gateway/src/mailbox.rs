//! The selected folder as one IMAP session sees it: the message list the client knows (sequence numbers), the
//! changes the Worker reported since, and when those changes may be told (RFC 3501 7.4.1: no EXPUNGE during FETCH,
//! STORE or SEARCH). Pure: the session feeds it snapshots and writes the lines it returns.
//!
//! A message takes a fixed number of bytes (`Msg`): flags are bits, keywords index the folder's `Keywords` table. So a
//! folder's memory is its message count times `size_of::<Msg>()`, whatever a Worker answers.

use crate::worker::{FolderName, Snapshot};
use imap_codec::imap_types::sequence::{SeqOrUid, Sequence, SequenceSet};
use std::fmt::Write as _;

pub const SYSTEM_FLAGS: &str = "\\Answered \\Flagged \\Deleted \\Seen \\Draft";
/// The system flags a message can have, in the order of their bits. \Recent is session state and never stored.
const SYSTEM: [&str; 5] = ["\\Answered", "\\Flagged", "\\Deleted", "\\Seen", "\\Draft"];
/// Keywords per folder: one bit each in `Flags`. Keywords past these are not shown.
pub const MAX_KEYWORDS: usize = 64;
/// Longest keyword, the same rule as the Worker's.
const MAX_KEYWORD_LEN: usize = 64;

/// The bit of a system flag, by name without case.
pub fn system_bit(name: &str) -> Option<u8> {
    SYSTEM.iter().position(|f| f.eq_ignore_ascii_case(name)).map(|i| 1 << i)
}

/// Whether a keyword may go into IMAP lines: the Worker's rule (`[A-Za-z0-9$_.+-]{1,64}`), a subset of an atom.
pub fn valid_keyword(k: &str) -> bool {
    (1..=MAX_KEYWORD_LEN).contains(&k.len()) && k.bytes().all(|b| b.is_ascii_alphanumeric() || b"$_.+-".contains(&b))
}

/// The keywords seen in a folder, each a bit of `Flags::keywords`.
#[derive(Default)]
pub struct Keywords(Vec<Box<str>>);

impl Keywords {
    /// The bit of a keyword, added when there is room. Keywords compare without case.
    fn bit(&mut self, k: &str) -> Option<u64> {
        if let Some(i) = self.0.iter().position(|x| x.eq_ignore_ascii_case(k)) {
            return Some(1 << i);
        }
        if self.0.len() >= MAX_KEYWORDS || !valid_keyword(k) {
            return None;
        }
        self.0.push(k.into());
        Some(1 << (self.0.len() - 1))
    }
    fn find(&self, k: &str) -> Option<u64> {
        self.0.iter().position(|x| x.eq_ignore_ascii_case(k)).map(|i| 1 << i)
    }
    pub fn len(&self) -> usize {
        self.0.len()
    }
    pub fn is_full(&self) -> bool {
        self.0.len() >= MAX_KEYWORDS
    }
}

/// A message's flags: system flags and keywords as bits.
#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
pub struct Flags {
    system: u8,
    keywords: u64,
}

impl Flags {
    /// From the system flag bits and the keyword names the Worker sent. Keywords with no room are left out.
    pub fn new(system: u8, keyword_names: &[String], keywords: &mut Keywords) -> Self {
        let keywords = keyword_names
            .iter()
            .filter_map(|k| keywords.bit(k))
            .fold(0, |a, b| a | b);
        Self { system, keywords }
    }

    pub fn has(&self, name: &str, keywords: &Keywords) -> bool {
        match system_bit(name) {
            Some(bit) => self.system & bit != 0,
            None => keywords.find(name).is_some_and(|bit| self.keywords & bit != 0),
        }
    }

    /// The flags as IMAP writes them in a list: `\Seen $Forwarded`.
    pub fn text(&self, keywords: &Keywords) -> String {
        let system = SYSTEM
            .iter()
            .enumerate()
            .filter(|(i, _)| self.system & (1 << i) != 0)
            .map(|(_, f)| &**f);
        let names = keywords
            .0
            .iter()
            .enumerate()
            .filter(|(i, _)| self.keywords & (1 << i) != 0)
            .map(|(_, k)| &**k);
        system.chain(names).collect::<Vec<_>>().join(" ")
    }
}

/// One message as the session keeps it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Meta {
    pub uid: u32,
    /// Bytes of the raw message, as the Worker reported it.
    pub size: u32,
    /// Internal date, Unix seconds.
    pub date: i64,
    pub modseq: u64,
    pub flags: Flags,
}

impl Meta {
    pub fn date(&self) -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::from_timestamp(self.date, 0).unwrap_or_default()
    }
}

pub struct Msg {
    pub meta: Meta,
    /// Expunged on the Worker, not yet told to the client: its sequence number still counts.
    pub gone: bool,
    /// The MODSEQ whose flags the client last saw.
    shown: u64,
}

/// Bytes one message takes in a session: what the folder budget counts.
pub const MSG_BYTES: usize = std::mem::size_of::<Msg>();
const _: () = assert!(
    MSG_BYTES <= 56,
    "a message must stay small: MAX_FOLDER_MESSAGES of them fit the budget"
);

/// The selected folder's UIDVALIDITY changed: the session must end (RFC 3501 2.3.1.1).
#[derive(Debug, PartialEq, Eq)]
pub struct Reset;

pub struct Selected {
    pub folder: FolderName,
    pub read_only: bool,
    pub validity: u32,
    uid_next: u32,
    /// The next snapshot's `since`.
    pub since: u64,
    pub msgs: Vec<Msg>,
    /// New messages, not yet announced with EXISTS.
    pending: Vec<Meta>,
    /// Filled by snapshots of this folder.
    pub keywords: Keywords,
    keywords_shown: usize,
}

impl Selected {
    /// `keywords` is the table `snap` was read with.
    pub fn open(folder: FolderName, read_only: bool, snap: Snapshot, keywords: Keywords) -> Self {
        let mut entries = snap.changed;
        entries.sort_by_key(|e| e.uid);
        entries.dedup_by_key(|e| e.uid);
        let msgs = entries
            .into_iter()
            .map(|meta| Msg {
                shown: meta.modseq,
                meta,
                gone: false,
            })
            .collect();
        Self {
            folder,
            read_only,
            validity: snap.folder.uid_validity,
            uid_next: snap.folder.uid_next,
            since: snap.folder.highest_modseq,
            msgs,
            pending: vec![],
            keywords_shown: keywords.len(),
            keywords,
        }
    }

    /// Messages held, told or not.
    pub fn count(&self) -> usize {
        self.msgs.len() + self.pending.len()
    }

    pub fn flags(&self, i: usize) -> String {
        self.msgs[i].meta.flags.text(&self.keywords)
    }

    pub fn has(&self, i: usize, flag: &str) -> bool {
        self.msgs[i].meta.flags.has(flag, &self.keywords)
    }

    fn flag_lines(&self, out: &mut String) {
        let keywords: String = self.keywords.0.iter().map(|k| format!(" {k}")).collect();
        let _ = write!(out, "* FLAGS ({SYSTEM_FLAGS}{keywords})\r\n");
        if self.read_only {
            out.push_str("* OK [PERMANENTFLAGS ()] Read-only\r\n");
        } else {
            // A full keyword table can't show new keywords, so the client may not create them.
            let new = if self.keywords.is_full() { "" } else { " \\*" };
            let _ = write!(
                out,
                "* OK [PERMANENTFLAGS ({SYSTEM_FLAGS}{keywords}{new})] Flags permitted\r\n"
            );
        }
    }

    pub fn uid_max(&self) -> u32 {
        self.msgs.last().map_or(0, |m| m.meta.uid)
    }

    /// The untagged lines of SELECT and EXAMINE.
    pub fn select_lines(&self) -> String {
        let mut out = String::new();
        self.flag_lines(&mut out);
        let _ = write!(out, "* {} EXISTS\r\n* 0 RECENT\r\n", self.msgs.len());
        if let Some(i) = (0..self.msgs.len()).find(|&i| !self.has(i, "\\Seen")) {
            let _ = write!(out, "* OK [UNSEEN {}] First unseen\r\n", i + 1);
        }
        let _ = write!(out, "* OK [UIDVALIDITY {}] UIDs valid\r\n", self.validity);
        let uid_next = self.uid_next.max(self.uid_max().saturating_add(1));
        let _ = write!(out, "* OK [UIDNEXT {uid_next}] Predicted next UID\r\n");
        out
    }

    /// Takes in what changed on the Worker, read with `self.keywords`. Nothing is told to the client until `updates`.
    pub fn apply(&mut self, snap: Snapshot) -> Result<(), Reset> {
        if snap.folder.uid_validity != self.validity {
            return Err(Reset);
        }
        self.uid_next = self.uid_next.max(snap.folder.uid_next);
        self.since = self.since.max(snap.folder.highest_modseq);
        let mut changed = snap.changed;
        changed.sort_by_key(|e| e.uid);
        for e in changed {
            match self.msgs.binary_search_by_key(&e.uid, |m| m.meta.uid) {
                Ok(i) => {
                    if !self.msgs[i].gone {
                        self.msgs[i].meta = e
                    }
                }
                Err(_) => match self.pending.binary_search_by_key(&e.uid, |p| p.uid) {
                    Ok(j) => self.pending[j] = e,
                    // UIDs only grow, so a message the session never saw is new only above every known UID.
                    Err(j) if e.uid > self.uid_max() => self.pending.insert(j, e),
                    Err(_) => {}
                },
            }
        }
        for uid in snap.gone {
            self.mark_gone(uid);
        }
        Ok(())
    }

    pub fn mark_gone(&mut self, uid: u32) {
        match self.msgs.binary_search_by_key(&uid, |m| m.meta.uid) {
            Ok(i) => self.msgs[i].gone = true,
            Err(_) => self.pending.retain(|p| p.uid != uid),
        }
    }

    /// The untagged updates the client hasn't seen: new keywords, expunges (only when `expunge` is allowed),
    /// flag changes and new messages.
    pub fn updates(&mut self, expunge: bool) -> String {
        let mut out = String::new();
        if self.keywords.len() != self.keywords_shown {
            self.keywords_shown = self.keywords.len();
            self.flag_lines(&mut out);
        }
        if expunge && self.msgs.iter().any(|m| m.gone) {
            // Highest first, so each number is still the one the client knows.
            for i in (0..self.msgs.len()).rev() {
                if self.msgs[i].gone {
                    let _ = write!(out, "* {} EXPUNGE\r\n", i + 1);
                }
            }
            self.msgs.retain(|m| !m.gone);
        }
        for i in 0..self.msgs.len() {
            let m = &self.msgs[i];
            if !m.gone && m.meta.modseq != m.shown {
                let line = format!("* {} FETCH (UID {} FLAGS ({}))\r\n", i + 1, m.meta.uid, self.flags(i));
                out.push_str(&line);
                self.msgs[i].shown = self.msgs[i].meta.modseq;
            }
        }
        if !self.pending.is_empty() {
            // Exact growth: the folder budget counts messages, not spare capacity.
            let pending = std::mem::take(&mut self.pending);
            self.msgs.reserve_exact(pending.len());
            self.msgs.extend(pending.into_iter().map(|meta| Msg {
                shown: meta.modseq,
                meta,
                gone: false,
            }));
            let _ = write!(out, "* {} EXISTS\r\n", self.msgs.len());
        }
        out
    }

    /// Marks a message's current flags as told (after a FETCH FLAGS or a STORE answer).
    pub fn shown(&mut self, i: usize) {
        if let Some(m) = self.msgs.get_mut(i) {
            m.shown = m.meta.modseq;
        }
    }

    /// The indexes of the messages a sequence or UID set names, ascending, each once.
    pub fn targets(&self, set: &SequenceSet, uid: bool) -> Vec<usize> {
        let star = if uid { self.uid_max() } else { self.msgs.len() as u32 };
        let mut out = Vec::new();
        for (a, b) in merged_ranges(set, star) {
            let (lo, hi) = if uid {
                (
                    self.msgs.partition_point(|m| m.meta.uid < a),
                    self.msgs.partition_point(|m| m.meta.uid <= b),
                )
            } else {
                (a.saturating_sub(1) as usize, (b as usize).min(self.msgs.len()))
            };
            out.extend(lo..hi.max(lo));
        }
        out
    }
}

/// A set's ranges as `(low, high)`, with `*` as `star` and reversed ranges turned around.
pub fn ranges(set: &SequenceSet, star: u32) -> impl Iterator<Item = (u32, u32)> + '_ {
    let v = move |x: SeqOrUid| match x {
        SeqOrUid::Asterisk => star,
        SeqOrUid::Value(n) => n.get(),
    };
    set.0.as_ref().iter().map(move |s| match *s {
        Sequence::Single(a) => (v(a), v(a)),
        Sequence::Range(a, b) => (v(a).min(v(b)), v(a).max(v(b))),
    })
}

/// A set as sorted, disjoint ranges.
fn merged_ranges(set: &SequenceSet, star: u32) -> Vec<(u32, u32)> {
    let mut all: Vec<_> = ranges(set, star).collect();
    all.sort_unstable();
    let mut merged: Vec<(u32, u32)> = vec![];
    for (a, b) in all {
        match merged.last_mut() {
            Some(last) if a <= last.1.saturating_add(1) => last.1 = last.1.max(b),
            _ => merged.push((a, b)),
        }
    }
    merged
}

/// Numbers in the given order as an IMAP set, joining runs that go up by one: `1:3,7`. Two lists of the same
/// length keep their pairing (COPYUID), since runs are only formed from neighbours.
pub fn compact(numbers: &[u32]) -> String {
    let mut out = String::new();
    let mut i = 0;
    while i < numbers.len() {
        let mut j = i;
        while j + 1 < numbers.len() && numbers[j].checked_add(1) == Some(numbers[j + 1]) {
            j += 1;
        }
        if !out.is_empty() {
            out.push(',');
        }
        if i == j {
            let _ = write!(out, "{}", numbers[i]);
        } else {
            let _ = write!(out, "{}:{}", numbers[i], numbers[j]);
        }
        i = j + 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::Folder;

    /// A message whose keywords are bits of `k`, as `Worker::snapshot` reads them.
    fn entry(k: &mut Keywords, uid: u32, modseq: u64, flags: &[&str]) -> Meta {
        let system = flags.iter().filter_map(|f| system_bit(f)).fold(0, |a, b| a | b);
        let names: Vec<String> = flags
            .iter()
            .filter(|f| !f.starts_with('\\'))
            .map(|f| f.to_string())
            .collect();
        Meta {
            uid,
            size: 10,
            date: 1_767_323_045,
            modseq,
            flags: Flags::new(system, &names, k),
        }
    }
    fn plain(uids: impl IntoIterator<Item = u32>) -> (Vec<Meta>, Keywords) {
        let mut k = Keywords::default();
        (uids.into_iter().map(|u| entry(&mut k, u, 1, &[])).collect(), k)
    }
    fn snap(validity: u32, highest: u64, changed: Vec<Meta>, gone: Vec<u32>) -> Snapshot {
        Snapshot {
            folder: Folder {
                name: FolderName::Inbox,
                uid_validity: validity,
                uid_next: 100,
                highest_modseq: highest,
                total: 0,
                unseen: 0,
            },
            changed,
            gone,
        }
    }
    fn open(read_only: bool, (changed, k): (Vec<Meta>, Keywords), highest: u64) -> Selected {
        Selected::open(FolderName::Inbox, read_only, snap(1, highest, changed, vec![]), k)
    }
    fn set(s: &str) -> SequenceSet {
        SequenceSet::try_from(s).unwrap()
    }

    #[test]
    fn select_lines_report_counts_and_first_unseen() {
        let mut k = Keywords::default();
        let changed = vec![
            entry(&mut k, 3, 1, &["\\Seen"]),
            entry(&mut k, 1, 1, &["\\Seen", "$Forwarded"]),
            entry(&mut k, 4, 2, &[]),
        ];
        let s = Selected::open(FolderName::Inbox, false, snap(7, 5, changed, vec![]), k);
        assert_eq!(
            s.select_lines(),
            "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft $Forwarded)\r\n\
             * OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft $Forwarded \\*)] Flags permitted\r\n\
             * 3 EXISTS\r\n* 0 RECENT\r\n* OK [UNSEEN 3] First unseen\r\n\
             * OK [UIDVALIDITY 7] UIDs valid\r\n* OK [UIDNEXT 100] Predicted next UID\r\n"
        );
        assert_eq!(s.flags(0), "\\Seen $Forwarded");
    }

    #[test]
    fn flags_keep_only_known_system_flags_and_valid_keywords() {
        let mut k = Keywords::default();
        let names: Vec<String> = ["$Junk", "bad word", "a)b", "x\r\n* BYE", "", "\\Seen", "$junk"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let f = Flags::new(system_bit("\\seen").unwrap(), &names, &mut k);
        assert_eq!(f.text(&k), "\\Seen $Junk");
        assert!(f.has("\\SEEN", &k) && f.has("$JUNK", &k) && !f.has("\\Deleted", &k) && !f.has("other", &k));
        assert_eq!(system_bit("\\Recent"), None);
        for n in 0..MAX_KEYWORDS + 5 {
            Flags::new(0, &[format!("k{n}")], &mut k);
        }
        assert_eq!(k.len(), MAX_KEYWORDS);
        let s = Selected::open(FolderName::Inbox, false, snap(1, 1, vec![], vec![]), k);
        assert!(
            !s.select_lines().contains("\\*)"),
            "a full table offers no new keywords"
        );
    }

    #[test]
    fn expunges_wait_until_allowed_and_keep_sequence_numbers() {
        let mut s = open(false, plain(1..=3), 3);
        let changed = vec![
            entry(&mut s.keywords, 3, 5, &["\\Seen"]),
            entry(&mut s.keywords, 4, 6, &[]),
            entry(&mut s.keywords, 9, 6, &["urgent"]),
        ];
        s.apply(snap(1, 6, changed, vec![2])).unwrap();
        assert_eq!(s.since, 6);
        // During FETCH, STORE or SEARCH: message 2 stays, so UID 3 is still number 3.
        assert_eq!(
            s.updates(false),
            "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft urgent)\r\n\
             * OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft urgent \\*)] Flags permitted\r\n\
             * 3 FETCH (UID 3 FLAGS (\\Seen))\r\n* 5 EXISTS\r\n"
        );
        assert_eq!(s.targets(&set("2"), false), [1]);
        assert_eq!(s.updates(true), "* 2 EXPUNGE\r\n");
        assert_eq!(s.updates(true), "");
        assert_eq!(s.targets(&set("1:*"), true).len(), 4);
        assert_eq!(s.apply(snap(2, 7, vec![], vec![])), Err(Reset));
    }

    #[test]
    fn several_expunges_count_down_from_the_highest() {
        let mut s = open(false, plain(1..=5), 1);
        s.apply(snap(1, 2, vec![], vec![2, 4, 5, 77])).unwrap();
        assert_eq!(s.updates(true), "* 5 EXPUNGE\r\n* 4 EXPUNGE\r\n* 2 EXPUNGE\r\n");
        assert_eq!(s.msgs.iter().map(|m| m.meta.uid).collect::<Vec<_>>(), [1, 3]);
    }

    #[test]
    fn a_message_added_and_removed_between_polls_never_shows() {
        let mut s = open(false, plain([1]), 1);
        let two = entry(&mut s.keywords, 2, 2, &[]);
        s.apply(snap(1, 2, vec![two], vec![])).unwrap();
        assert_eq!(s.count(), 2);
        s.apply(snap(1, 3, vec![], vec![2])).unwrap();
        assert_eq!(s.updates(true), "");
    }

    #[test]
    fn sets_resolve_star_reversed_ranges_and_duplicates_once() {
        let s = open(false, plain([3, 5, 7, 9, 11]), 1);
        assert_eq!(s.targets(&set("4:2,3,*,2:3"), false), [1, 2, 3, 4]);
        assert_eq!(s.targets(&set("*:8,3,4:2"), true), [0, 3, 4]);
        assert_eq!(s.targets(&set("10:12"), false), [] as [usize; 0]);
        assert_eq!(s.targets(&set("12:*"), true), [4]);
        let empty = open(true, plain([]), 1);
        assert!(empty.targets(&set("1:*"), true).is_empty());
        assert!(empty.targets(&set("*"), false).is_empty());
        assert!(empty.select_lines().contains("PERMANENTFLAGS ()"));
    }

    #[test]
    fn compact_sets_keep_their_order() {
        assert_eq!(compact(&[1, 2, 3, 7, 9, 10]), "1:3,7,9:10");
        assert_eq!(compact(&[5, 4]), "5,4");
        assert_eq!(compact(&[]), "");
    }
}
