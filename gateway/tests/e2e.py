# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml"]
# ///
"""Black-box end-to-end test of a running zele mail gateway against a real mailbox and its live Worker.

Works against any gateway endpoint: a local own-TLS gateway with a self-signed certificate (--insecure) or the
deployed one (mail.zele.sh:993/465, full certificate checks).

    uv run gateway/tests/e2e.py --host mail.zele.sh --imap-port 993 --smtp-port 465 \
        --address hello@agentsreviews.org --password-file /tmp/zele-imap-enable.yaml

It only creates messages whose subject starts with "zele gateway e2e <run id>", and deletes them at the end.
Real sends go only to --send-to and to --address. The CLI checks run the zele CLI from this repo
(`bun src/cli.ts` in zele/); --skip-cli turns them off. --skip-send turns off every real send.
The password is read from the file and never printed.
"""

import argparse
import base64
import email
import email.policy
import email.utils
import imaplib
import re
import smtplib
import socket
import ssl
import statistics
import subprocess
import sys
import time
import traceback
from datetime import datetime
from email.header import decode_header, make_header
from email.message import EmailMessage
from pathlib import Path

import yaml

REPO = Path(__file__).resolve().parents[2]
ZELE = REPO / "zele"
FOLDERS = {"INBOX": None, "Sent": "\\Sent", "Drafts": "\\Drafts", "Archive": "\\Archive", "Trash": "\\Trash"}
WAIT_NEW_MAIL = 180
POLL_EVERY = 5

p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
p.add_argument("--host", required=True)
p.add_argument("--imap-port", type=int, default=993)
p.add_argument("--smtp-port", type=int, default=465)
p.add_argument("--address", required=True)
p.add_argument("--password-file", required=True, help="YAML file with a `password:` line")
p.add_argument("--send-to", default="daer.tommy@gmail.com", help="owned address for the real SMTP submit")
p.add_argument("--insecure", action="store_true", help="accept a self-signed certificate")
p.add_argument("--skip-send", action="store_true", help="no real sends (SMTP submit and inbound mail)")
p.add_argument("--skip-cli", action="store_true", help="no zele CLI checks")
p.add_argument("--gateway-log", help="gateway log file to check for leaked secrets and content")
args = p.parse_args()

ADDRESS = args.address
DOMAIN = ADDRESS.split("@")[1]
PASSWORD = re.search(r"^password:\s*['\"]?([^'\"\s]+)", Path(args.password_file).read_text(), re.M).group(1)
RUN = f"r{int(time.time())}"
TAG = f"zele gateway e2e {RUN}"

results: list[tuple[str, bool, float, str]] = []
latency: dict[str, list[float]] = {}
state: dict = {}


def log(msg: str) -> None:
    print(msg.replace(PASSWORD, "<password>"), flush=True)


def measure(name: str, seconds: float) -> None:
    latency.setdefault(name, []).append(seconds)


def check(cond, msg) -> None:
    if not cond:
        raise AssertionError(msg)


def scenario(name: str, needs_send=False, needs_cli=False, needs_log=False):
    def run(fn):
        if (needs_send and args.skip_send) or (needs_cli and args.skip_cli) or (needs_log and not args.gateway_log):
            log(f"--> {name}: SKIPPED")
            return fn
        log(f"--> {name}")
        started = time.perf_counter()
        try:
            detail = fn() or ""
            took = time.perf_counter() - started
            results.append((name, True, took, str(detail)))
            log(f"PASS {name} ({took:.2f}s) {detail}")
        except Exception as e:  # noqa: BLE001
            took = time.perf_counter() - started
            results.append((name, False, took, f"{type(e).__name__}: {e}"))
            log(f"FAIL {name} ({took:.2f}s) {type(e).__name__}: {e}")
            log("".join(traceback.format_exception(e, limit=4)))
        return fn

    return run


# ---------------------------------------------------------------- clients


def tls_context() -> ssl.SSLContext:
    ctx = ssl.create_default_context()
    if args.insecure:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    return ctx


CTX = tls_context()


def imap(login=True) -> imaplib.IMAP4_SSL:
    started = time.perf_counter()
    c = imaplib.IMAP4_SSL(args.host, args.imap_port, ssl_context=CTX, timeout=120)
    measure("connect + TLS + greeting", time.perf_counter() - started)
    if login:
        started = time.perf_counter()
        typ, _ = c.login(ADDRESS, PASSWORD)
        measure("LOGIN", time.perf_counter() - started)
        check(typ == "OK", "login failed")
    return c


def cmd(c: imaplib.IMAP4, *words, timed: str | None = None):
    """Runs one command; returns (status, tagged text, untagged responses of this command)."""
    c.untagged_responses.clear()
    started = time.perf_counter()
    typ, dat = c._simple_command(*words)
    if timed:
        measure(timed, time.perf_counter() - started)
    untagged = {k: list(v) for k, v in c.untagged_responses.items()}
    text = b" ".join(d for d in dat if isinstance(d, bytes)).decode(errors="replace")
    log(f"    C: {' '.join(words)[:120]}\n    S: {typ} {text[:200]}")
    return typ, text, untagged


def ok(c, *words, timed=None):
    typ, text, untagged = cmd(c, *words, timed=timed)
    check(typ == "OK", f"{' '.join(words)[:80]} answered {typ} {text}")
    return text, untagged


def select(c, folder: str, readonly=False) -> int:
    started = time.perf_counter()
    typ, data = c.select(folder, readonly=readonly)
    measure("SELECT", time.perf_counter() - started)
    check(typ == "OK", f"SELECT {folder}: {typ} {data}")
    return int(data[0])


def fetch_items(untagged) -> list[dict]:
    """Parses imaplib FETCH data into [{seq, uid, head, sections: {name: bytes}}]."""
    items: list[dict] = []
    for raw in untagged.get("FETCH", []):
        head, lit = (raw if isinstance(raw, tuple) else (raw, None))
        if head is None:
            continue
        m = re.match(rb"(\d+) \(", head)
        if m:
            items.append({"seq": int(m.group(1)), "head": b"", "sections": {}})
        if not items:
            continue
        cur = items[-1]
        cur["head"] += head
        if lit is not None:
            name = re.search(rb"((?:BODY|BINARY|RFC822)[^\s\[{]*(?:\[[^\]]*\])?(?:<\d+>)?) \{\d+\}$", head)
            cur["sections"][name.group(1).decode() if name else "?"] = lit
    for it in items:
        uid = re.search(rb"UID (\d+)", it["head"])
        it["uid"] = int(uid.group(1)) if uid else None
        flags = re.search(rb"FLAGS \(([^)]*)\)", it["head"])
        it["flags"] = flags.group(1).decode().split() if flags else None
    return items


def uid_fetch(c, uids, what, timed=None) -> dict[int, dict]:
    _, untagged = ok(c, "UID", "FETCH", ",".join(map(str, uids)) if not isinstance(uids, str) else uids, what,
                     timed=timed)
    return {it["uid"]: it for it in fetch_items(untagged) if it["uid"]}


def uid_search(c, *criteria) -> list[int]:
    _, untagged = ok(c, "UID", "SEARCH", *criteria)
    data = b" ".join(x for x in untagged.get("SEARCH", []) if x)
    return [int(x) for x in data.split()]


def decoded(value: str) -> str:
    return str(make_header(decode_header(value)))


def subjects(c, folder: str) -> dict[int, str]:
    """uid -> decoded subject of every message in a folder."""
    n = select(c, folder, readonly=True)
    if n == 0:
        return {}
    got = uid_fetch(c, "1:*", "(UID BODY.PEEK[HEADER.FIELDS (SUBJECT)])")
    out = {}
    for uid, it in got.items():
        raw = next(iter(it["sections"].values()), b"")
        msg = email.message_from_bytes(raw)
        out[uid] = decoded(msg.get("Subject", ""))
    return out


def zele(*cli_args, timeout=120) -> str:
    cmdline = ["bun", "src/cli.ts", *cli_args]
    log(f"    $ {' '.join(cmdline)}")
    r = subprocess.run(cmdline, cwd=ZELE, capture_output=True, text=True, timeout=timeout)
    check(r.returncode == 0, f"zele exited {r.returncode}: {r.stdout[-500:]} {r.stderr[-500:]}")
    return r.stdout


def zele_list(account: str, *extra) -> list[dict]:
    out = zele("mail", "list", "--account", account, *extra)
    return (yaml.safe_load(out) or {}).get("items") or []


def message(subject: str, frm: str, body: str, *, attachment: bytes | None = None, to: str | None = None) -> bytes:
    m = EmailMessage(policy=email.policy.SMTP)
    m["From"] = frm
    m["To"] = to or ADDRESS
    m["Subject"] = subject
    m["Date"] = email.utils.formatdate(localtime=True)
    m["Message-ID"] = email.utils.make_msgid(idstring=RUN, domain=DOMAIN)
    m.set_content(body)
    if attachment is not None:
        m.add_attachment(attachment, maintype="text", subtype="plain", filename="e2e.txt")
    return m.as_bytes()


def append(c, folder: str, flags: str, msg: bytes, date: float | None = None) -> int:
    started = time.perf_counter()
    typ, data = c.append(folder, flags, imaplib.Time2Internaldate(date) if date else None, msg)
    measure("APPEND", time.perf_counter() - started)
    text = data[0].decode() if data and data[0] else ""
    check(typ == "OK", f"APPEND {folder}: {typ} {text}")
    m = re.search(r"APPENDUID (\d+) (\d+)", text)
    check(m, f"no APPENDUID: {text}")
    return int(m.group(2))


# ---------------------------------------------------------------- connection and login

log(f"run {RUN}: gateway {args.host} IMAP {args.imap_port} SMTP {args.smtp_port}, mailbox {ADDRESS}, "
    f"certificate check {'off' if args.insecure else 'on'}")


@scenario("TLS handshake, greeting, CAPABILITY without IDLE")
def _():
    started = time.perf_counter()
    raw = socket.create_connection((args.host, args.imap_port), timeout=30)
    s = CTX.wrap_socket(raw, server_hostname=args.host)
    handshake = time.perf_counter() - started
    greeting = s.makefile("rb").readline()
    version = s.version()
    s.close()
    check(greeting.startswith(b"* OK"), greeting)
    c = imap(login=False)
    caps = set(c.capabilities)
    _, untagged = ok(c, "CAPABILITY")
    listed = set(b" ".join(untagged.get("CAPABILITY", [])).decode().upper().split())
    c.logout()
    check("IDLE" not in caps | listed, f"IDLE advertised: {caps | listed}")
    for need in ["IMAP4REV1", "UIDPLUS", "MOVE", "SPECIAL-USE"]:
        check(need in caps | listed, f"{need} missing: {caps | listed}")
    return f"{version} handshake {handshake * 1000:.0f} ms; {' '.join(sorted(listed))}"


@scenario("LOGIN with a wrong password answers NO [AUTHENTICATIONFAILED]")
def _():
    c = imap(login=False)
    started = time.perf_counter()
    typ, text, _ = cmd(c, "LOGIN", ADDRESS, "aaaabbbbccccddddeeeeffffgggghhhh")
    took = time.perf_counter() - started
    check(typ == "NO" and "AUTHENTICATIONFAILED" in text, f"{typ} {text}")
    c.logout()
    return f"{took:.1f}s (includes the failed-login delay)"


@scenario("LOGIN with the app password")
def _():
    c = imap()
    c.logout()
    return f"{latency['LOGIN'][-1] * 1000:.0f} ms"


# ---------------------------------------------------------------- folders


@scenario("LIST shows the five folders with SPECIAL-USE; STATUS on each")
def _():
    c = imap()
    _, untagged = ok(c, "LIST", '""', "*")
    lines = [x.decode() for x in untagged.get("LIST", []) if x]
    for name, use in FOLDERS.items():
        line = next((l for l in lines if l.endswith(f'"{name}"') or l.endswith(f" {name}")), None)
        check(line, f"{name} missing in {lines}")
        if use:
            check(use in line, f"{name} lacks {use}: {line}")
    check(len(lines) == 5, lines)
    status = {}
    for name in FOLDERS:
        _, untagged = ok(c, "STATUS", name, "(MESSAGES UNSEEN UIDNEXT UIDVALIDITY)", timed="STATUS")
        text = b" ".join(x for x in untagged.get("STATUS", []) if x).decode()
        m = re.search(r"MESSAGES (\d+) UNSEEN (\d+) UIDNEXT (\d+) UIDVALIDITY (\d+)", text)
        check(m, text)
        status[name] = int(m.group(1))
    state["initial_counts"] = status
    c.logout()
    return " ".join(f"{k}={v}" for k, v in status.items())


# ---------------------------------------------------------------- fixtures

INTERNAL = time.time() - 3 * 86400
BODY_B = f"Fixture B body for {RUN}.\r\n.a line that starts with a dot\r\nnon-ASCII: Grüße, ünïcødé ✓\r\n"
ATTACH = f"attachment of {RUN}\n".encode()


@scenario("APPEND four fixtures to INBOX")
def _():
    c = imap()
    with_flags = [
        ("A", "()", message(f"{TAG} fixture A", f"E2E Fixture <{ADDRESS}>", f"Fixture A {RUN}.\r\n")),
        ("B", "()", message(f"{TAG} fixture B ünïcødé ✓", f"E2E Fixture <{ADDRESS}>", BODY_B, attachment=ATTACH)),
        ("C", "(\\Seen)", message(f"{TAG} fixture C", "Carol <carol-e2e@example.org>", f"Fixture C {RUN}.\r\n")),
        ("D", "()", message(f"{TAG} fixture D", "Carol <carol-e2e@example.org>", f"Fixture D {RUN}.\r\n")),
    ]
    select(c, "INBOX", readonly=True)
    state["pre_fixture_uids"] = uid_search(c, "ALL")
    state["fixtures"], state["bytes"] = {}, {}
    for name, flags, msg in with_flags:
        state["fixtures"][name] = append(c, "INBOX", flags, msg, INTERNAL)
        state["bytes"][name] = msg
    c.logout()
    return " ".join(f"{k}=uid {v}" for k, v in state["fixtures"].items())


# ---------------------------------------------------------------- reading


@scenario("SELECT INBOX; FETCH ENVELOPE, BODYSTRUCTURE, INTERNALDATE, RFC822.SIZE, FLAGS, BODY[]")
def _():
    f = state["fixtures"]
    c = imap()
    n = select(c, "INBOX")
    for key in ["UIDVALIDITY", "UIDNEXT", "PERMANENTFLAGS", "FLAGS"]:
        check(c.untagged_responses.get(key), f"{key} missing after SELECT")
    got = uid_fetch(c, [f["B"]], "(UID FLAGS INTERNALDATE RFC822.SIZE ENVELOPE BODYSTRUCTURE)")
    head = got[f["B"]]["head"].decode(errors="replace")
    check("ENVELOPE (" in head and "BODYSTRUCTURE (" in head, head[:300])
    check('"mixed"' in head.lower() and head.lower().count('"text" "plain"') == 2, f"bodystructure: {head}")
    state["bodystructure_B"] = head[head.index("BODYSTRUCTURE"):]
    date = re.search(r'INTERNALDATE "([^"]+)"', head).group(1)
    when = datetime.strptime(date, "%d-%b-%Y %H:%M:%S %z").timestamp()
    check(abs(when - INTERNAL) < 2, f"INTERNALDATE {date} != appended date {INTERNAL}")
    size = int(re.search(r"RFC822.SIZE (\d+)", head).group(1))
    check(size == len(state["bytes"]["B"]), f"RFC822.SIZE {size} != {len(state['bytes']['B'])}")
    got = uid_fetch(c, [f["B"]], "(BODY.PEEK[])", timed="UID FETCH one BODY[]")
    body = got[f["B"]]["sections"].get("BODY[]")
    check(body == state["bytes"]["B"], "BODY[] bytes differ from the appended message")
    # The inbound message that was there before this run.
    inbound = state["pre_fixture_uids"]
    detail = f"EXISTS {n}, fixture B {size} bytes"
    if inbound:
        uid = inbound[-1]
        got = uid_fetch(c, [uid], "(RFC822.SIZE FLAGS BODY.PEEK[])", timed="UID FETCH one BODY[]")
        it = got[uid]
        size = int(re.search(rb"RFC822.SIZE (\d+)", it["head"]).group(1))
        body = it["sections"].get("BODY[]")
        check(body is not None and len(body) == size, f"inbound uid {uid}: {len(body or b'')} bytes, SIZE {size}")
        got = uid_fetch(c, [uid], "(BODY.PEEK[]<0.100>)")
        part = got[uid]["sections"]
        check(part.get("BODY[]<0>") == body[:100], f"partial fetch: {part}")
        got = uid_fetch(c, [uid], "(BODY.PEEK[HEADER])")
        hdr = got[uid]["sections"].get("BODY[HEADER]")
        check(hdr == body[: body.index(b"\r\n\r\n") + 4], "BODY[HEADER] is not the header block")
        detail += f"; inbound uid {uid}: {size} bytes, partial and header ok"
    c.logout()
    return detail


@scenario("BODYSTRUCTURE has extension data: attachment disposition and filename")
def _():
    shape = state.get("bodystructure_B", "")
    check(shape, "FETCH scenario did not run")
    # RFC 3501 7.4.2: BODYSTRUCTURE adds disposition; mail apps read attachment names from it.
    check('"attachment"' in shape.lower() and '"e2e.txt"' in shape, f"no disposition: {shape}")
    return shape


@scenario("FETCH BODY[] without PEEK sets \\Seen")
def _():
    uid = state["fixtures"]["A"]
    c = imap()
    select(c, "INBOX")
    got = uid_fetch(c, [uid], "(BODY[])")
    check(got[uid]["sections"].get("BODY[]") == state["bytes"]["A"], "bytes differ")
    flags = uid_fetch(c, [uid], "(FLAGS)")[uid]["flags"]
    check("\\Seen" in flags, flags)
    c.logout()
    return f"flags {flags}"


@scenario("SEARCH by SUBJECT, FROM, UNSEEN and a UID range")
def _():
    f = state["fixtures"]
    all_f = set(f.values())
    c = imap()
    select(c, "INBOX", readonly=True)
    subj = set(uid_search(c, "SUBJECT", f'"{TAG} fixture"'))
    check({f["A"], f["C"], f["D"]} <= subj, f"SUBJECT: {subj}")
    frm = set(uid_search(c, "FROM", '"carol-e2e@example.org"'))
    check(frm == {f["C"], f["D"]}, f"FROM: {frm}")
    unseen = set(uid_search(c, "UNSEEN"))
    check({f["B"], f["D"]} <= unseen and f["A"] not in unseen and f["C"] not in unseen, f"UNSEEN: {unseen}")
    lo, hi = min(all_f), max(all_f)
    rng = set(uid_search(c, "UID", f"{lo}:{hi}"))
    check(rng == all_f, f"UID {lo}:{hi}: {rng}")
    both = set(uid_search(c, "UNSEEN", "FROM", '"carol-e2e"', "UID", f"{lo}:{hi}"))
    check(both == {f["D"]}, f"UNSEEN FROM UID: {both}")
    c.logout()
    return f"subject {len(subj)}, from {len(frm)}, unseen {len(unseen)}, range {len(rng)}"


@scenario("SEARCH SUBJECT matches a MIME-encoded (non-ASCII) subject")
def _():
    uid = state["fixtures"]["B"]
    c = imap()
    select(c, "INBOX", readonly=True)
    ascii_hit = uid in uid_search(c, "SUBJECT", f'"{TAG} fixture B"')
    c.literal = "ünïcødé".encode()
    typ, text, untagged = cmd(c, "UID", "SEARCH", "CHARSET", "UTF-8", "SUBJECT")
    utf8 = [int(x) for x in b" ".join(x for x in untagged.get("SEARCH", []) if x).split()]
    c.logout()
    check(ascii_hit, f"ASCII term in an encoded-word subject not found (uid {uid})")
    check(typ == "OK" and uid in utf8, f"CHARSET UTF-8 SUBJECT: {typ} {text} {utf8}")
    return "decoded subject search works"


# ---------------------------------------------------------------- flags and appends


@scenario("STORE \\Seen \\Flagged; a new session sees the flags")
def _():
    uid = state["fixtures"]["B"]
    c = imap()
    select(c, "INBOX")
    _, untagged = ok(c, "UID", "STORE", str(uid), "+FLAGS", "(\\Seen \\Flagged)", timed="UID STORE")
    flags = fetch_items(untagged)[0]["flags"]
    check("\\Seen" in flags and "\\Flagged" in flags, f"STORE answer: {flags}")
    c.logout()
    c = imap()
    select(c, "INBOX", readonly=True)
    flags = uid_fetch(c, [uid], "(FLAGS)")[uid]["flags"]
    check("\\Seen" in flags and "\\Flagged" in flags, f"new session: {flags}")
    typ, text, _ = cmd(c, "UID", "STORE", str(uid), "-FLAGS", "(\\Flagged)")
    check(typ == "NO", f"STORE in EXAMINE answered {typ}")
    c.logout()
    return f"flags {flags}"


@scenario("APPEND to Drafts with \\Draft reads back byte for byte; APPEND to Sent")
def _():
    c = imap()
    draft = message(f"{TAG} draft", f"Hello E2E <{ADDRESS}>", f"Draft body {RUN}\r\n", to=args.send_to)
    uid = append(c, "Drafts", "(\\Draft)", draft)
    select(c, "Drafts", readonly=True)
    it = uid_fetch(c, [uid], "(FLAGS BODY.PEEK[])")[uid]
    check(it["sections"].get("BODY[]") == draft, "draft bytes differ")
    check("\\Draft" in it["flags"], it["flags"])
    sent = message(f"{TAG} sent copy", f"Hello E2E <{ADDRESS}>", f"Sent copy {RUN}\r\n", to=args.send_to)
    before = state["initial_counts"]["Sent"]
    suid = append(c, "Sent", "(\\Seen)", sent)
    _, untagged = ok(c, "STATUS", "Sent", "(MESSAGES)")
    count = int(re.search(rb"MESSAGES (\d+)", b" ".join(untagged["STATUS"])).group(1))
    check(count == before + 1, f"Sent MESSAGES {count}, was {before}")
    c.logout()
    return f"Drafts uid {uid}, Sent uid {suid}"


# ---------------------------------------------------------------- copy, move, expunge


@scenario("COPY to Archive (COPYUID), MOVE to Trash (COPYUID + EXPUNGE), EXPUNGE, UID EXPUNGE")
def _():
    f = state["fixtures"]
    c = imap()
    select(c, "INBOX")
    copies = []
    for _ in range(2):
        text, _u = ok(c, "UID", "COPY", str(f["C"]), "Archive")
        m = re.search(r"COPYUID (\d+) (\d+) (\d+)", text)
        check(m and int(m.group(2)) == f["C"], f"COPY tagged answer: {text}")
        copies.append(int(m.group(3)))
    before = len(uid_search(c, "ALL"))
    text, untagged = ok(c, "UID", "MOVE", str(f["D"]), "Trash", timed="UID MOVE")
    oks = b" ".join(x for x in untagged.get("OK", []) + untagged.get("COPYUID", []) if x).decode()
    m = re.search(r"(\d+) (\d+) (\d+)", oks)
    check(m and int(m.group(2)) == f["D"], f"MOVE: no COPYUID ({oks!r}, untagged {untagged})")
    trash_uid = int(m.group(3))
    check(untagged.get("EXPUNGE"), f"MOVE: no EXPUNGE ({untagged})")
    check(len(uid_search(c, "ALL")) == before - 1, "INBOX did not shrink")
    # STORE \Deleted + EXPUNGE in Trash.
    select(c, "Trash")
    check(trash_uid in uid_search(c, "ALL"), f"uid {trash_uid} not in Trash")
    ok(c, "UID", "STORE", str(trash_uid), "+FLAGS.SILENT", "(\\Deleted)")
    _, untagged = ok(c, "EXPUNGE")
    check(untagged.get("EXPUNGE"), f"EXPUNGE reported nothing: {untagged}")
    check(trash_uid not in uid_search(c, "ALL"), "still in Trash")
    # UID EXPUNGE removes only the listed uid.
    select(c, "Archive")
    ok(c, "UID", "STORE", ",".join(map(str, copies)), "+FLAGS.SILENT", "(\\Deleted)")
    _, untagged = ok(c, "UID", "EXPUNGE", str(copies[0]))
    check(len(untagged.get("EXPUNGE", [])) == 1, f"UID EXPUNGE: {untagged}")
    left = uid_search(c, "ALL")
    check(copies[0] not in left and copies[1] in left, f"Archive after UID EXPUNGE: {left}")
    ok(c, "UID", "STORE", str(copies[1]), "-FLAGS.SILENT", "(\\Deleted)")
    c.logout()
    return f"Archive copies {copies}, Trash uid {trash_uid}"


@scenario("two sessions: B's flag change and expunge reach A on NOOP")
def _():
    uid = state["fixtures"]["C"]
    a = imap()
    select(a, "INBOX")
    b = imap()
    select(b, "INBOX")
    ok(b, "UID", "STORE", str(uid), "+FLAGS.SILENT", "(\\Answered)")
    _, untagged = ok(a, "NOOP", timed="NOOP")
    items = fetch_items(untagged)
    check(any(it["flags"] and "\\Answered" in it["flags"] for it in items), f"A saw no FETCH FLAGS: {untagged}")
    ok(b, "UID", "STORE", str(uid), "+FLAGS.SILENT", "(\\Deleted)")
    ok(b, "UID", "EXPUNGE", str(uid))
    _, untagged = ok(a, "NOOP", timed="NOOP")
    check(untagged.get("EXPUNGE"), f"A saw no EXPUNGE: {untagged}")
    a.logout()
    b.logout()
    return f"A got FETCH then EXPUNGE {untagged['EXPUNGE']}"


@scenario("CLI and IMAP see the same mailbox", needs_cli=True)
def _():
    uid = state["fixtures"]["A"]
    c = imap()
    select(c, "INBOX")
    ok(c, "UID", "MOVE", str(uid), "Archive")
    started = time.time()
    subject = f"{TAG} fixture A"
    while True:
        items = zele_list(ADDRESS, "--folder", "archive", "--limit", "50")
        if any(i.get("subject") == subject for i in items):
            break
        check(time.time() - started < 60, f"CLI archive list lacks {subject!r}: {[i.get('subject') for i in items]}")
        time.sleep(5)
    cli_delay = time.time() - started
    cli_inbox = {i.get("subject") for i in zele_list(ADDRESS, "--folder", "inbox", "--limit", "50")}
    imap_inbox = set(subjects(c, "INBOX").values())
    missing = cli_inbox - imap_inbox
    check(not missing, f"CLI inbox subjects not in IMAP INBOX: {missing}")
    c.logout()
    return f"archive listed after {cli_delay:.0f}s; {len(cli_inbox)} CLI inbox subjects all in IMAP"


# ---------------------------------------------------------------- new mail by polling


@scenario("new mail from another account shows up by NOOP polling, unread", needs_send=True, needs_cli=True)
def _():
    c = imap()
    before = select(c, "INBOX")
    subject = f"{TAG} inbound"
    zele("mail", "send", "--account", args.send_to, "--to", ADDRESS, "--subject", subject,
         "--body", f"Inbound test mail for {RUN}. Safe to delete.")
    sent_at = time.time()
    exists = before
    while exists <= before:
        check(time.time() - sent_at < WAIT_NEW_MAIL, f"no new mail after {WAIT_NEW_MAIL}s (EXISTS {exists})")
        time.sleep(POLL_EVERY)
        _, untagged = ok(c, "NOOP", timed="NOOP")
        if untagged.get("EXISTS"):
            exists = int(untagged["EXISTS"][-1])
    delay = time.time() - sent_at
    measure("new mail delay", delay)
    found = [u for u, s in subjects(c, "INBOX").items() if s == subject]
    check(found, f"new message with subject {subject!r} not found")
    select(c, "INBOX", readonly=True)
    flags = uid_fetch(c, found, "(FLAGS)")[found[0]]["flags"]
    check("\\Seen" not in flags, f"new mail is not unread: {flags}")
    c.logout()
    return f"seen after {delay:.0f}s (EXISTS {before} -> {exists}), flags {flags}"


# ---------------------------------------------------------------- SMTP


def smtp(login=True) -> smtplib.SMTP_SSL:
    s = smtplib.SMTP_SSL(args.host, args.smtp_port, context=CTX, timeout=120)
    s.ehlo("e2e.local")
    if login:
        s.login(ADDRESS, PASSWORD)
    return s


@scenario("SMTP EHLO; wrong AUTH 535; MAIL FROM another address and a foreign From header are refused")
def _():
    s = smtp(login=False)
    feats = s.esmtp_features
    check("PLAIN" in feats.get("auth", "") and "size" in feats, feats)
    # Only PLAIN: smtplib.login would also try LOGIN, a second failure that doubles the delay.
    wrong = "aaaabbbbccccddddeeeeffffgggghhhh"
    code, resp = s.docmd("AUTH", "PLAIN " + base64.b64encode(f"\0{ADDRESS}\0{wrong}".encode()).decode())
    check(code == 535, f"wrong AUTH: {code} {resp}")
    s.close()
    s = smtp()
    code, resp = s.docmd("MAIL FROM:<someone-else@example.org>")
    check(code >= 500, f"MAIL FROM another address: {code} {resp}")
    s.rset()
    foreign = message(f"{TAG} foreign from", "Boss <boss@example.org>", "must not be sent\r\n", to=args.send_to)
    try:
        s.sendmail(ADDRESS, [args.send_to], foreign)
        raise AssertionError("a foreign From header was sent")
    except smtplib.SMTPDataError as e:
        check(e.smtp_code == 550, e)
        foreign_reply = f"{e.smtp_code} {e.smtp_error.decode()}"
    s.quit()
    return f"EHLO {' '.join(sorted(feats))}; MAIL FROM other {code}; From header: {foreign_reply}"


@scenario("SMTP refuses an oversized message (SIZE at MAIL, and 26 MiB of DATA)")
def _():
    s = smtp()
    code, resp = s.docmd(f"MAIL FROM:<{ADDRESS}> SIZE={30 << 20}")
    check(code == 552, f"SIZE=30MiB: {code} {resp}")
    check(s.docmd(f"MAIL FROM:<{ADDRESS}>")[0] == 250, "MAIL")
    check(s.docmd(f"RCPT TO:<{args.send_to}>")[0] == 250, "RCPT")
    big = message(f"{TAG} oversized", ADDRESS, "x\r\n", to=args.send_to) + (b"x" * 998 + b"\r\n") * (26 << 10)
    started = time.perf_counter()
    code, resp = s.data(big)
    check(code == 552, f"26 MiB DATA: {code} {resp}")
    s.quit()
    return f"552 at MAIL; 552 after {time.perf_counter() - started:.1f}s of DATA"


SMTP_SUBJECT = f"{TAG} smtp ünïcødé ✓"
SMTP_BODY = f"Hello from the gateway e2e test {RUN}.\n.this line starts with a dot\nGrüße ✓\n"
PARENT_ID = f"<parent-{RUN}@{DOMAIN}>"


@scenario("SMTP real submit (250), resubmit answers 250 already sent", needs_send=True)
def _():
    msg = EmailMessage(policy=email.policy.SMTP)
    msg["From"] = f"Hello E2E <{ADDRESS}>"
    msg["To"] = args.send_to
    msg["Subject"] = SMTP_SUBJECT
    msg["Date"] = email.utils.formatdate(localtime=True)
    msg["Message-ID"] = email.utils.make_msgid(idstring=RUN, domain=DOMAIN)
    msg["In-Reply-To"] = PARENT_ID
    msg["References"] = PARENT_ID
    state["smtp_message_id"] = msg["Message-ID"]
    msg.set_content(SMTP_BODY)
    msg.add_attachment(ATTACH, maintype="text", subtype="plain", filename="e2e.txt")
    raw = msg.as_bytes()
    s = smtp()
    started = time.perf_counter()
    check(s.mail(ADDRESS)[0] == 250, "MAIL")
    check(s.rcpt(args.send_to)[0] == 250, "RCPT")
    code, resp = s.data(raw)
    measure("SMTP MAIL+RCPT+DATA", time.perf_counter() - started)
    check(code == 250, f"submit: {code} {resp}")
    first = resp.decode()
    s.mail(ADDRESS)
    s.rcpt(args.send_to)
    code, resp = s.data(raw)
    check(code == 250 and b"already" in resp.lower(), f"resubmit: {code} {resp}")
    s.quit()
    state["smtp_sent_at"] = time.time()
    return f"first: 250 {first}; again: 250 {resp.decode()}"


@scenario("the submitted mail arrives once at --send-to with From, subject, body and attachment intact",
          needs_send=True, needs_cli=True)
def _():
    check("smtp_sent_at" in state, "submit did not run")
    started = time.time()
    while True:
        items = [i for i in zele_list(args.send_to, "--filter", f'subject:"{RUN}"', "--limit", "10")
                 if i.get("subject") == SMTP_SUBJECT]
        if items:
            break
        check(time.time() - started < WAIT_NEW_MAIL, f"not arrived after {WAIT_NEW_MAIL}s")
        time.sleep(10)
    arrived = time.time() - state["smtp_sent_at"]
    raw = zele("mail", "read", str(items[0]["id"]), "--raw", "--account", args.send_to)
    m = email.message_from_bytes(raw.encode(), policy=email.policy.default)
    state["arrived"] = m
    frm = email.utils.parseaddr(str(m["From"]))[1]
    check(frm == ADDRESS, f"From is {m['From']}")
    check(str(m["Subject"]) == SMTP_SUBJECT, f"Subject is {m['Subject']!r}")
    text = m.get_body(("plain",)).get_content().replace("\r\n", "\n")
    check(text == SMTP_BODY, f"body differs: {text!r}")
    atts = [(a.get_filename(), a.get_content()) for a in m.iter_attachments()]
    check(any(n == "e2e.txt" and (c.encode() if isinstance(c, str) else c) == ATTACH for n, c in atts),
          f"attachments: {atts}")
    check(str(m["In-Reply-To"]) == PARENT_ID and PARENT_ID in str(m["References"]),
          f"threading headers lost: In-Reply-To {m['In-Reply-To']}, References {m['References']}")
    time.sleep(20)
    items = [i for i in zele_list(args.send_to, "--filter", f'subject:"{RUN}"', "--limit", "10")
             if i.get("subject") == SMTP_SUBJECT]
    check(len(items) == 1 and int(items[0].get("messages", 1)) == 1, f"arrived more than once: {items}")
    return f"arrived after {arrived:.0f}s, once"


def known_message_id() -> None:
    """Cloudflare Email Sending replaces the Message-ID of a sent message (platform behavior, not a gateway or Worker
    bug), so the delivered copy does not thread with the app's Sent copy by Message-ID. Reported as KNOWN, never
    counted as PASS or FAIL."""
    name = "the delivered mail keeps the submitted Message-ID"
    if args.skip_send or args.skip_cli:
        log(f"--> {name}: SKIPPED")
        return
    m = state.get("arrived")
    if m is None:
        log(f"KNOWN {name}: not checked, the arrival scenario did not get the message")
        return
    kept = str(m["Message-ID"]) == state["smtp_message_id"]
    log(f"KNOWN {name}: Cloudflare Email Sending replaces the Message-ID header "
        f"({'kept this time' if kept else 'replaced'}: submitted {state['smtp_message_id']}, delivered {m['Message-ID']})")


known_message_id()


# ---------------------------------------------------------------- unhappy paths


@scenario("unhappy IMAP: SELECT unknown folder, CREATE, APPEND to unknown folder")
def _():
    c = imap()
    typ, data = c.select("Junk")
    check(typ == "NO" and b"NONEXISTENT" in data[0], f"SELECT Junk: {typ} {data}")
    typ, text, _ = cmd(c, "CREATE", "Work")
    check(typ == "NO", f"CREATE: {typ} {text}")
    typ, data = c.append("Junk", None, None, message(f"{TAG} junk", ADDRESS, "x\r\n"))
    check(typ == "NO" and b"TRYCREATE" in data[0], f"APPEND Junk: {typ} {data}")
    c.logout()
    return f"CREATE: {text}"


def failing_login(user: str) -> tuple[str, float]:
    c = imap(login=False)
    started = time.perf_counter()
    # Never the real password: it would go to another domain's server.
    typ, text, _ = cmd(c, "LOGIN", user, "aaaabbbbccccddddeeeeffffgggghhhh")
    took = time.perf_counter() - started
    check(typ == "NO", f"LOGIN {user}: {typ} {text}")
    c.logout()
    return f"{typ} {text}", took


@scenario("unhappy logins: no Worker domain, no '@', a domain that resolves to loopback")
def _():
    out = []
    for user in ["x@example.com", "hello", "x@localtest.me"]:
        text, took = failing_login(user)
        check("AUTHENTICATIONFAILED" in text or "UNAVAILABLE" in text, text)
        # The failed-login delay doubles per failure up to 30 s; more than that is a slow failure.
        check(took < 40, f"{user} took {took:.1f}s")
        out.append(f"{user}: {text} in {took:.1f}s")
    return "; ".join(out)


# ---------------------------------------------------------------- cleanup and log check


@scenario("cleanup: delete every message of this run in every folder")
def _():
    c = imap()
    removed = {}
    for folder in FOLDERS:
        mine = [u for u, s in subjects(c, folder).items() if RUN in s]
        if not mine:
            continue
        select(c, folder)
        ok(c, "UID", "STORE", ",".join(map(str, mine)), "+FLAGS.SILENT", "(\\Deleted)")
        ok(c, "UID", "EXPUNGE", ",".join(map(str, mine)))
        removed[folder] = len(mine)
    left = {f: [s for s in subjects(c, f).values() if RUN in s] for f in FOLDERS}
    check(not any(left.values()), f"left over: {left}")
    counts = {}
    for name in FOLDERS:
        _, untagged = ok(c, "STATUS", name, "(MESSAGES)")
        counts[name] = int(re.search(rb"MESSAGES (\d+)", b" ".join(untagged["STATUS"])).group(1))
    c.logout()
    initial = state.get("initial_counts", {})
    check(counts == initial, f"counts {counts} != at start {initial}")
    return f"removed {removed}; counts back to {counts}"


@scenario("gateway log holds no password, subjects, bodies or recipients", needs_log=True)
def _():
    check(args.gateway_log, "no --gateway-log given")
    text = Path(args.gateway_log).read_text(errors="replace")
    needles = [PASSWORD, PASSWORD.replace("-", ""), RUN, "fixture", "Fixture", "ünïcødé", "Grüße",
               args.send_to, "carol-e2e", "attachment of"]
    leaks = [n if n not in (PASSWORD, PASSWORD.replace("-", "")) else "<password>" for n in needles if n in text]
    check(not leaks, f"found {leaks}")
    note = " (own address appears)" if ADDRESS in text else ""
    return f"{len(text.splitlines())} lines checked{note}"



# ---------------------------------------------------------------- summary

log("\nlatency (seconds): name n min median max")
for name, xs in latency.items():
    log(f"  {name:28} {len(xs):3} {min(xs):6.3f} {statistics.median(xs):6.3f} {max(xs):6.3f}")
passed = sum(1 for _, good, _, _ in results if good)
log(f"\n{passed}/{len(results)} passed (run {RUN})")
for name, good, took, detail in results:
    log(f"  {'PASS' if good else 'FAIL'}  {took:7.2f}s  {name}" + ("" if good else f"\n      {detail}"))
sys.exit(0 if passed == len(results) else 1)
