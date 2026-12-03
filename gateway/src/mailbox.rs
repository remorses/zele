//! The selected folder as one IMAP session sees it: the message list the client knows (sequence numbers), the
//! changes the Worker reported since, and when those changes may be told (RFC 3501 7.4.1: no EXPUNGE during FETCH,
//! STORE or SEARCH). Pure: the session feeds it snapshots and writes the lines it returns.

use crate::worker::{Entry, FolderName, Snapshot};
use imap_codec::imap_types::sequence::{SeqOrUid, Sequence, SequenceSet};
use std::{collections::BTreeSet, fmt::Write as _};

pub const SYSTEM_FLAGS: &str = "\\Answered \\Flagged \\Deleted \\Seen \\Draft";

pub struct Msg {
    pub entry: Entry,
    /// Expunged on the Worker, not yet told to the client: its sequence number still counts.
    pub gone: bool,
    /// The MODSEQ whose flags the client last saw.
    shown: u64,
}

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
    pending: Vec<Entry>,
    keywords: BTreeSet<String>,
    keywords_shown: usize,
}

impl Selected {
    pub fn open(folder: FolderName, read_only: bool, snap: Snapshot) -> Self {
        let mut entries = snap.changed;
        entries.sort_by_key(|e| e.uid);
        entries.dedup_by_key(|e| e.uid);
        let mut s = Self {
            folder,
            read_only,
            validity: snap.folder.uid_validity,
            uid_next: snap.folder.uid_next,
            since: snap.folder.highest_modseq,
            msgs: Vec::with_capacity(entries.len()),
            pending: vec![],
            keywords: BTreeSet::new(),
            keywords_shown: 0,
        };
        for e in entries {
            s.note_keywords(&e);
            s.msgs.push(Msg {
                shown: e.modseq,
                entry: e,
                gone: false,
            });
        }
        s.keywords_shown = s.keywords.len();
        s
    }

    fn note_keywords(&mut self, e: &Entry) {
        for f in e.flags.iter().filter(|f| !f.starts_with('\\')) {
            if !self.keywords.contains(f) {
                self.keywords.insert(f.clone());
            }
        }
    }

    fn flag_lines(&self, out: &mut String) {
        let keywords: String = self.keywords.iter().map(|k| format!(" {k}")).collect();
        let _ = write!(out, "* FLAGS ({SYSTEM_FLAGS}{keywords})\r\n");
        if self.read_only {
            out.push_str("* OK [PERMANENTFLAGS ()] Read-only\r\n");
        } else {
            let _ = write!(
                out,
                "* OK [PERMANENTFLAGS ({SYSTEM_FLAGS}{keywords} \\*)] Flags permitted\r\n"
            );
        }
    }

    pub fn uid_max(&self) -> u32 {
        self.msgs.last().map_or(0, |m| m.entry.uid)
    }

    /// The untagged lines of SELECT and EXAMINE.
    pub fn select_lines(&self) -> String {
        let mut out = String::new();
        self.flag_lines(&mut out);
        let _ = write!(out, "* {} EXISTS\r\n* 0 RECENT\r\n", self.msgs.len());
        if let Some(i) = self.msgs.iter().position(|m| !m.entry.has("\\Seen")) {
            let _ = write!(out, "* OK [UNSEEN {}] First unseen\r\n", i + 1);
        }
        let _ = write!(out, "* OK [UIDVALIDITY {}] UIDs valid\r\n", self.validity);
        let uid_next = self.uid_next.max(self.uid_max().saturating_add(1));
        let _ = write!(out, "* OK [UIDNEXT {uid_next}] Predicted next UID\r\n");
        out
    }

    /// Takes in what changed on the Worker. Nothing is told to the client until `updates`.
    pub fn apply(&mut self, snap: Snapshot) -> Result<(), Reset> {
        if snap.folder.uid_validity != self.validity {
            return Err(Reset);
        }
        self.uid_next = self.uid_next.max(snap.folder.uid_next);
        self.since = self.since.max(snap.folder.highest_modseq);
        let mut changed = snap.changed;
        changed.sort_by_key(|e| e.uid);
        for e in changed {
            self.note_keywords(&e);
            match self.msgs.binary_search_by_key(&e.uid, |m| m.entry.uid) {
                Ok(i) => {
                    if !self.msgs[i].gone {
                        self.msgs[i].entry = e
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
        match self.msgs.binary_search_by_key(&uid, |m| m.entry.uid) {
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
        for (i, m) in self.msgs.iter_mut().enumerate() {
            if !m.gone && m.entry.modseq != m.shown {
                m.shown = m.entry.modseq;
                let _ = write!(
                    out,
                    "* {} FETCH (UID {} FLAGS ({}))\r\n",
                    i + 1,
                    m.entry.uid,
                    m.entry.flags.join(" ")
                );
            }
        }
        if !self.pending.is_empty() {
            for e in self.pending.drain(..) {
                self.msgs.push(Msg {
                    shown: e.modseq,
                    entry: e,
                    gone: false,
                });
            }
            let _ = write!(out, "* {} EXISTS\r\n", self.msgs.len());
        }
        out
    }

    /// Marks a message's current flags as told (after a FETCH FLAGS or a STORE answer).
    pub fn shown(&mut self, i: usize) {
        if let Some(m) = self.msgs.get_mut(i) {
            m.shown = m.entry.modseq;
        }
    }

    /// The indexes of the messages a sequence or UID set names, ascending, each once.
    pub fn targets(&self, set: &SequenceSet, uid: bool) -> Vec<usize> {
        let star = if uid { self.uid_max() } else { self.msgs.len() as u32 };
        let mut out = Vec::new();
        for (a, b) in merged_ranges(set, star) {
            let (lo, hi) = if uid {
                (
                    self.msgs.partition_point(|m| m.entry.uid < a),
                    self.msgs.partition_point(|m| m.entry.uid <= b),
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

    fn entry(uid: u32, modseq: u64, flags: &[&str]) -> Entry {
        Entry {
            uid,
            key: format!("k{uid}"),
            size: 10,
            date: chrono::DateTime::parse_from_rfc3339("2026-01-02T03:04:05Z").unwrap(),
            flags: flags.iter().map(|f| f.to_string()).collect(),
            modseq,
        }
    }
    fn snap(validity: u32, highest: u64, changed: Vec<Entry>, gone: Vec<u32>) -> Snapshot {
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
    fn set(s: &str) -> SequenceSet {
        SequenceSet::try_from(s).unwrap()
    }

    #[test]
    fn select_lines_report_counts_and_first_unseen() {
        let s = Selected::open(
            FolderName::Inbox,
            false,
            snap(
                7,
                5,
                vec![
                    entry(3, 1, &["\\Seen"]),
                    entry(1, 1, &["\\Seen", "$Forwarded"]),
                    entry(4, 2, &[]),
                ],
                vec![],
            ),
        );
        assert_eq!(
            s.select_lines(),
            "* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft $Forwarded)\r\n\
             * OK [PERMANENTFLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft $Forwarded \\*)] Flags permitted\r\n\
             * 3 EXISTS\r\n* 0 RECENT\r\n* OK [UNSEEN 3] First unseen\r\n\
             * OK [UIDVALIDITY 7] UIDs valid\r\n* OK [UIDNEXT 100] Predicted next UID\r\n"
        );
    }

    #[test]
    fn expunges_wait_until_allowed_and_keep_sequence_numbers() {
        let mut s = Selected::open(
            FolderName::Inbox,
            false,
            snap(1, 3, vec![entry(1, 1, &[]), entry(2, 1, &[]), entry(3, 1, &[])], vec![]),
        );
        s.apply(snap(
            1,
            6,
            vec![entry(3, 5, &["\\Seen"]), entry(4, 6, &[]), entry(9, 6, &["urgent"])],
            vec![2],
        ))
        .unwrap();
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
        let mut s = Selected::open(
            FolderName::Inbox,
            false,
            snap(1, 1, (1..=5).map(|u| entry(u, 1, &[])).collect(), vec![]),
        );
        s.apply(snap(1, 2, vec![], vec![2, 4, 5, 77])).unwrap();
        assert_eq!(s.updates(true), "* 5 EXPUNGE\r\n* 4 EXPUNGE\r\n* 2 EXPUNGE\r\n");
        assert_eq!(s.msgs.iter().map(|m| m.entry.uid).collect::<Vec<_>>(), [1, 3]);
    }

    #[test]
    fn a_message_added_and_removed_between_polls_never_shows() {
        let mut s = Selected::open(FolderName::Inbox, false, snap(1, 1, vec![entry(1, 1, &[])], vec![]));
        s.apply(snap(1, 2, vec![entry(2, 2, &[])], vec![])).unwrap();
        s.apply(snap(1, 3, vec![], vec![2])).unwrap();
        assert_eq!(s.updates(true), "");
    }

    #[test]
    fn sets_resolve_star_reversed_ranges_and_duplicates_once() {
        let s = Selected::open(
            FolderName::Inbox,
            false,
            snap(
                1,
                1,
                [3, 5, 7, 9, 11].iter().map(|&u| entry(u, 1, &[])).collect(),
                vec![],
            ),
        );
        assert_eq!(s.targets(&set("4:2,3,*,2:3"), false), [1, 2, 3, 4]);
        assert_eq!(s.targets(&set("*:8,3,4:2"), true), [0, 3, 4]);
        assert_eq!(s.targets(&set("10:12"), false), [] as [usize; 0]);
        assert_eq!(s.targets(&set("12:*"), true), [4]);
        let empty = Selected::open(FolderName::Inbox, true, snap(1, 1, vec![], vec![]));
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
