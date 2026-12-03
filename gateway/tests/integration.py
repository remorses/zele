# /// script
# requires-python = ">=3.11"
# ///
"""Drives the gateway with real clients (imaplib, smtplib, curl, raw sockets) against the real local Worker.

Needs the Worker dev server from domain-worker/ on http://127.0.0.1:8799 (see domain-worker/README.md).
Run from gateway/: uv run tests/integration.py
It builds the gateway, starts it in own-TLS mode with a throwaway certificate, seeds a mailbox and logs every step.
Nothing leaves this machine: the Worker's local dev mode writes submitted mail to temp files instead of sending it.
"""

import base64
import email.policy
import email.utils
from email.message import EmailMessage
import imaplib
import os
import re
import smtplib
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request
from pathlib import Path

GATEWAY = Path(__file__).resolve().parent.parent
WORKER_DIR = GATEWAY.parent / "domain-worker"
WORKER_URL = os.environ.get("ZELE_WORKER_URL", "http://127.0.0.1:8799")
HOST = "127.0.0.1"

results: list[tuple[str, bool, str]] = []


def log(msg: str) -> None:
    print(msg, flush=True)


def step(name):
    def run(fn):
        log(f"--> {name}")
        try:
            detail = fn() or ""
            results.append((name, True, str(detail)))
            log(f"    ok {detail}")
        except Exception as e:  # noqa: BLE001
            results.append((name, False, f"{type(e).__name__}: {e}"))
            log(f"    FAILED {type(e).__name__}: {e}")
            traceback.print_exc(limit=3)
        return fn

    return run


def check(cond, msg):
    if not cond:
        raise AssertionError(msg)


def free_port() -> int:
    with socket.socket() as s:
        s.bind((HOST, 0))
        return s.getsockname()[1]


def seed(address: str | None = None) -> str:
    cmd = ["bun", "scripts/seed-local.ts"] + ([address] if address else [])
    out = subprocess.run(cmd, cwd=WORKER_DIR, capture_output=True, text=True, check=True).stdout
    password = re.search(r"password:\s+(\S+)", out)
    check(password, f"seed printed no password: {out}")
    return password.group(1)


tmp = Path(tempfile.mkdtemp(prefix="zele-gateway-test-"))
cert, key = tmp / "cert.pem", tmp / "key.pem"
log(f"temp dir {tmp}")
log("making a self-signed certificate")
subprocess.run(
    ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", str(key), "-out", str(cert),
     "-days", "1", "-subj", "/CN=localhost"],
    check=True, capture_output=True,
)
log("building the gateway")
subprocess.run(["cargo", "build", "--quiet"], cwd=GATEWAY, check=True)
binary = GATEWAY / "target" / "debug" / "zele-gateway"

log(f"checking the Worker at {WORKER_URL}")
try:
    urllib.request.urlopen(urllib.request.Request(f"{WORKER_URL}/rpc", data=b"{}", method="POST"), timeout=5)
except urllib.error.HTTPError as e:
    log(f"    Worker answers ({e.code})")
except Exception as e:  # noqa: BLE001
    sys.exit(f"Worker not reachable at {WORKER_URL}: {e}")

log("seeding hello@example.test")
ADDRESS = "hello@example.test"
PASSWORD = seed()
log(f"    app password {PASSWORD[:4]}-...")

imap_port, smtp_port, health_port = free_port(), free_port(), free_port()
env = dict(
    os.environ,
    ZELE_GATEWAY_CERT=str(cert),
    ZELE_GATEWAY_KEY=str(key),
    ZELE_GATEWAY_IMAP_ADDR=f"{HOST}:{imap_port}",
    ZELE_GATEWAY_SMTP_ADDR=f"{HOST}:{smtp_port}",
    ZELE_GATEWAY_HEALTH_ADDR=f"{HOST}:{health_port}",
    ZELE_GATEWAY_HOSTNAME="localhost",
    ZELE_WORKER_URL=WORKER_URL,
    ZELE_LOG_FORMAT="text",
    RUST_LOG="info",
)
gateway_log = open(tmp / "gateway.log", "w")
log(f"starting the gateway: IMAP {imap_port}, SMTP {smtp_port}, health {health_port}, log {tmp / 'gateway.log'}")
proc = subprocess.Popen([str(binary)], env=env, stdout=gateway_log, stderr=subprocess.STDOUT)
for _ in range(100):
    try:
        socket.create_connection((HOST, imap_port), timeout=0.2).close()
        break
    except OSError:
        time.sleep(0.05)

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode = ssl.CERT_NONE


def imap(login=True) -> imaplib.IMAP4_SSL:
    c = imaplib.IMAP4_SSL(HOST, imap_port, ssl_context=ctx)
    if login:
        c.login(ADDRESS, PASSWORD)
    return c


def ok(resp, what=""):
    typ, data = resp
    check(typ == "OK", f"{what} answered {typ} {data}")
    return data


def uids_of(c) -> list[int]:
    data = ok(c.uid("SEARCH", None, "ALL"), "UID SEARCH ALL")
    return [int(x) for x in data[0].split()]


def raw_session():
    s = ctx.wrap_socket(socket.create_connection((HOST, imap_port)), server_hostname="localhost")
    f = s.makefile("rb")
    greeting = f.readline()
    return s, f, greeting


def until_tag(f, tag: bytes) -> list[bytes]:
    lines = []
    while True:
        line = f.readline()
        check(line, "connection closed")
        lines.append(line)
        if line.startswith(tag + b" "):
            return lines


# ---------------------------------------------------------------- health and greeting


@step("health endpoint answers 200")
def _():
    with urllib.request.urlopen(f"http://{HOST}:{health_port}/health", timeout=5) as r:
        check(r.status == 200, r.status)


@step("greeting and capabilities")
def _():
    c = imap(login=False)
    caps = sorted(c.capabilities)
    check("IDLE" not in caps, "IDLE must not be advertised")
    expect = ["AUTH=PLAIN", "ID", "IMAP4REV1", "LITERAL+", "MOVE", "NAMESPACE", "SASL-IR", "SPECIAL-USE", "UIDPLUS"]
    check(caps == expect, caps)
    c.logout()
    return " ".join(caps)


# ---------------------------------------------------------------- login


@step("LOGIN with a wrong password answers AUTHENTICATIONFAILED (after the failure delay)")
def _():
    c = imap(login=False)
    started = time.time()
    try:
        c.login(ADDRESS, "aaaa-bbbb-cccc-dddd-eeee-ffff-gggg-hhhh")
        raise AssertionError("login succeeded")
    except imaplib.IMAP4.error as e:
        check("AUTHENTICATIONFAILED" in str(e), e)
    return f"{time.time() - started:.1f}s"


@step("LOGIN with a malformed password fails without a Worker call, delay grows")
def _():
    c = imap(login=False)
    started = time.time()
    try:
        c.login(ADDRESS, "not-a-password")
        raise AssertionError("login succeeded")
    except imaplib.IMAP4.error as e:
        check("AUTHENTICATIONFAILED" in str(e), e)
    took = time.time() - started
    check(took >= 1.5, f"second failure waited only {took:.1f}s")
    return f"{took:.1f}s"


@step("LOGIN ok, CAPABILITY in the tagged OK")
def _():
    c = imap(login=False)
    typ, data = c.login(ADDRESS, PASSWORD)
    check(typ == "OK" and b"CAPABILITY" in data[0], data)
    c.logout()
    return data[0].decode()


@step("AUTHENTICATE PLAIN with SASL-IR, and LITERAL+ APPEND, on a raw socket")
def _():
    s, f, greeting = raw_session()
    check(greeting.startswith(b"* OK"), greeting)
    token = base64.b64encode(f"\0{ADDRESS}\0{PASSWORD}".encode()).decode()
    s.sendall(f"a1 AUTHENTICATE PLAIN {token}\r\n".encode())
    lines = until_tag(f, b"a1")
    check(lines[-1].startswith(b"a1 OK"), lines)
    msg = f"From: {ADDRESS}\r\nSubject: literal plus\r\n\r\nbody\r\n".encode()
    s.sendall(b"a2 APPEND Drafts (\\Draft) {%d+}\r\n" % len(msg) + msg + b"\r\na3 NOOP\r\n")
    lines = until_tag(f, b"a2")
    check(re.match(rb"a2 OK \[APPENDUID \d+ \d+\]", lines[-1]), lines)
    lines = until_tag(f, b"a3")
    check(lines[-1].startswith(b"a3 OK"), lines)
    s.sendall(b"a4 LOGOUT\r\n")
    lines = until_tag(f, b"a4")
    check(any(l.startswith(b"* BYE") for l in lines), lines)
    s.close()
    return lines[-1].decode().strip()


# ---------------------------------------------------------------- folders


@step("LIST and LSUB show the five folders with SPECIAL-USE")
def _():
    c = imap()
    data = ok(c.list('""', "*"), "LIST")
    text = b"\n".join(data).decode()
    for want in ['"INBOX"', '\\Sent) "/" "Sent"', '\\Drafts) "/" "Drafts"', '\\Archive) "/" "Archive"',
                 '\\Trash) "/" "Trash"']:
        check(want in text, f"{want} missing in {text}")
    check(len(data) == 5, data)
    lsub = ok(c.lsub('""', "*"), "LSUB")
    check(len(lsub) == 5, lsub)
    check(ok(c.namespace())[0] == b'(("" "/")) NIL NIL', "NAMESPACE")
    typ, _ = c.create("Work")
    check(typ == "NO", "CREATE must answer NO")
    typ, data = c.select("Junk")
    check(typ == "NO" and b"NONEXISTENT" in data[0], data)
    c.logout()
    return text.replace("\n", " | ")


@step("STATUS INBOX")
def _():
    c = imap()
    data = ok(c.status("INBOX", "(MESSAGES UNSEEN UIDNEXT UIDVALIDITY RECENT)"), "STATUS")
    check(re.search(rb"MESSAGES \d+ UNSEEN \d+ UIDNEXT \d+ UIDVALIDITY \d+ RECENT 0", data[0]), data)
    c.logout()
    return data[0].decode()


# ---------------------------------------------------------------- reading


@step("SELECT INBOX reports EXISTS, UIDVALIDITY, UIDNEXT, PERMANENTFLAGS")
def _():
    c = imap()
    typ, data = c.select("INBOX")
    check(typ == "OK" and int(data[0]) >= 3, data)
    for key in ["UIDVALIDITY", "UIDNEXT", "PERMANENTFLAGS", "FLAGS"]:
        check(c.untagged_responses.get(key), f"{key} missing")
    c.logout()
    return f"EXISTS {int(data[0])}"


@step("FETCH envelope, bodystructure, size, internaldate, flags")
def _():
    c = imap()
    c.select("INBOX", readonly=True)
    data = ok(c.fetch("1:*", "(UID FLAGS RFC822.SIZE INTERNALDATE ENVELOPE BODYSTRUCTURE)"), "FETCH")
    joined = b" ".join(d if isinstance(d, bytes) else b"".join(d) for d in data)
    check(b"ENVELOPE (" in joined and b"BODYSTRUCTURE (" in joined, joined[:300])
    check(b'"First message"' in joined or b"First message" in joined, "subject missing")
    check(re.search(rb'INTERNALDATE "\d\d-\w\w\w-\d{4} \d\d:\d\d:\d\d [+-]\d{4}"', joined), "INTERNALDATE")
    check(b'("text" "plain" ("charset" "utf-8")' in joined.lower(), "text/plain bodystructure")
    c.logout()
    return f"{len([d for d in data if d])} items"


@step("UID FETCH full body, partial and header fields")
def _():
    c = imap()
    c.select("INBOX", readonly=True)
    uid = uids_of(c)[0]
    data = ok(c.uid("FETCH", str(uid), "(RFC822.SIZE BODY.PEEK[])"))
    head, body = data[0]
    size = int(re.search(rb"RFC822.SIZE (\d+)", head).group(1))
    check(len(body) == size, f"body {len(body)} bytes, RFC822.SIZE {size}")
    data = ok(c.uid("FETCH", str(uid), "(BODY.PEEK[]<0.10>)"))
    check(data[0][1] == body[:10] and b"BODY[]<0>" in data[0][0], data)
    data = ok(c.uid("FETCH", str(uid), "(BODY.PEEK[HEADER.FIELDS (SUBJECT)])"))
    check(data[0][1].lower().startswith(b"subject:") and data[0][1].endswith(b"\r\n\r\n"), data)
    data = ok(c.uid("FETCH", str(uid), "(BODY.PEEK[TEXT] BODY.PEEK[1])"))
    check(len(data[0]) >= 2, data)
    c.logout()
    return f"uid {uid}, {size} bytes"


@step("FETCH BODY[] (not PEEK) sets \\Seen and reports FLAGS")
def _():
    c = imap()
    c.select("INBOX")
    uid = uids_of(c)[-1]
    ok(c.uid("STORE", str(uid), "-FLAGS.SILENT", "(\\Seen)"))
    data = ok(c.uid("FETCH", str(uid), "(BODY[])"))
    head = b"".join(x[0] if isinstance(x, tuple) else x for x in data)
    check(b"\\Seen" in head, data)
    c.logout()


@step("curl imaps:// fetches a message by UID")
def _():
    c = imap()
    c.select("INBOX", readonly=True)
    uid = uids_of(c)[0]
    c.logout()
    out = subprocess.run(
        ["curl", "-s", "-k", "--user", f"{ADDRESS}:{PASSWORD}", f"imaps://{HOST}:{imap_port}/INBOX;UID={uid}"],
        capture_output=True, timeout=30,
    )
    check(out.returncode == 0 and b"\r\nsubject: " in out.stdout.lower(), (out.returncode, out.stdout[:200], out.stderr[:200]))
    return f"{len(out.stdout)} bytes"


# ---------------------------------------------------------------- changing


@step("STORE +FLAGS answers FETCH and a new session sees the flag")
def _():
    c = imap()
    c.select("INBOX")
    uid = uids_of(c)[0]
    data = ok(c.uid("STORE", str(uid), "+FLAGS", "(\\Flagged $Important)"))
    check(b"\\Flagged" in data[0] and b"$Important" in data[0], data)
    c.logout()
    c2 = imap()
    c2.select("INBOX", readonly=True)
    data = ok(c2.uid("FETCH", str(uid), "(FLAGS)"))
    check(b"\\Flagged" in data[0] and b"$Important" in data[0], data)
    typ, data = c2.uid("STORE", str(uid), "-FLAGS", "(\\Flagged)")
    check(typ == "NO", "STORE in EXAMINE must answer NO")
    c2.logout()
    return data[0].decode() if data and data[0] else ""


@step("SEARCH by flag, subject, from, body text and UID SEARCH")
def _():
    c = imap()
    c.select("INBOX", readonly=True)
    flagged = ok(c.search(None, "FLAGGED"))[0].split()
    check(flagged, "FLAGGED found nothing")
    subj = ok(c.uid("SEARCH", None, "SUBJECT", '"Second message"'))[0].split()
    check(subj, "SUBJECT found nothing")
    frm = ok(c.uid("SEARCH", None, "FROM", "grace@example.org"))[0].split()
    check(set(subj) <= set(frm) or set(frm) & set(subj), (subj, frm))
    body = ok(c.uid("SEARCH", None, "BODY", '"The newest one"'))[0].split()
    check(body, "BODY found nothing")
    none = ok(c.search(None, "SUBJECT", '"no such subject xyz"'))[0]
    check(none == b"", none)
    mixed = ok(c.uid("SEARCH", None, "OR", "FLAGGED", "TEXT", '"seed script"'))[0].split()
    check(mixed, "OR found nothing")
    c.logout()
    return f"flagged {len(flagged)}, subject {len(subj)}, from {len(frm)}, body {len(body)}"


@step("COPY answers COPYUID; the copy is in Archive")
def _():
    c = imap()
    c.select("INBOX")
    uid = uids_of(c)[0]
    typ, data = c.uid("COPY", str(uid), "Archive")
    check(typ == "OK", data)
    # imaplib files a tagged [COPYUID v src dst] code under untagged_responses["COPYUID"].
    copyuid = c.untagged_responses.get("COPYUID", [])
    m = re.search(rb"(\d+) (\S+) (\S+)", b" ".join(x for x in copyuid if x))
    check(m and m.group(2) == str(uid).encode(), (copyuid, data))
    dst = int(m.group(3))
    c.select("Archive", readonly=True)
    check(dst in uids_of(c), f"uid {dst} not in Archive")
    typ, data = c.uid("COPY", str(uid), "Nowhere")
    check(typ == "NO" and b"TRYCREATE" in data[0], data)
    c.logout()
    return m.group(0).decode()


@step("MOVE answers COPYUID and EXPUNGE")
def _():
    c = imap()
    c.select("INBOX")
    uid = uids_of(c)[-1]
    before = len(uids_of(c))
    typ, data = c.uid("MOVE", str(uid), "Trash")
    check(typ == "OK", data)
    copyuid = c.untagged_responses.pop("COPYUID", None) or c.untagged_responses.pop("OK", [])
    expunged = c.untagged_responses.pop("EXPUNGE", [])
    check(expunged, f"no EXPUNGE, untagged {c.untagged_responses}")
    check(any(b"COPYUID" in x for x in (copyuid or []) if x) or copyuid, f"no COPYUID: {copyuid}")
    after = len(uids_of(c))
    check(after == before - 1, (before, after))
    c.select("Trash", readonly=True)
    check(len(uids_of(c)) >= 1, "Trash empty")
    c.logout()
    return f"EXPUNGE {expunged}, COPYUID {copyuid}"


@step("STORE \\Deleted then EXPUNGE, and UID EXPUNGE")
def _():
    c = imap()
    c.select("Archive")
    uids = uids_of(c)
    check(uids, "Archive is empty")
    ok(c.uid("STORE", str(uids[0]), "+FLAGS.SILENT", "(\\Deleted)"))
    data = ok(c.expunge())
    check(data and data[0], f"EXPUNGE reported nothing: {data}")
    check(uids[0] not in uids_of(c), "message still there")
    c.select("Trash")
    t = uids_of(c)
    ok(c.uid("STORE", str(t[0]), "+FLAGS.SILENT", "(\\Deleted)"))
    typ, data = c._simple_command("UID", "EXPUNGE", str(t[0]))
    check(typ == "OK", data)
    check(t[0] not in uids_of(c), "UID EXPUNGE left the message")
    c.logout()
    return f"expunged {data}"


@step("APPEND to Drafts answers APPENDUID; the bytes come back the same")
def _():
    c = imap()
    msg = (
        f"From: {ADDRESS}\r\nTo: friend@example.org\r\nSubject: draft from the gateway test\r\n"
        f"Date: {email.utils.formatdate()}\r\nMessage-ID: <draft-{time.time()}@example.test>\r\n\r\nDraft body.\r\n"
    ).encode()
    typ, data = c.append("Drafts", "(\\Draft \\Seen)", imaplib.Time2Internaldate(time.time()), msg)
    check(typ == "OK", data)
    m = re.search(rb"APPENDUID (\d+) (\d+)", data[0])
    check(m, data)
    uid = m.group(2).decode()
    c.select("Drafts", readonly=True)
    data = ok(c.uid("FETCH", uid, "(FLAGS BODY.PEEK[])"))
    check(data[0][1] == msg, "bytes differ")
    check(b"\\Draft" in data[0][0], data[0][0])
    typ, data = c.append("Junk", None, None, msg)
    check(typ == "NO" and b"TRYCREATE" in data[0], data)
    c.logout()
    return m.group(0).decode()


@step("BODYSTRUCTURE carries extension data; SEARCH finds a MIME-encoded subject with CHARSET UTF-8")
def _():
    m = EmailMessage(policy=email.policy.SMTP)
    m["From"] = ADDRESS
    m["To"] = "friend@example.org"
    m["Subject"] = "gateway test ünïcødé ✓"
    m["Message-ID"] = email.utils.make_msgid(domain="example.test")
    m.set_content("Schöne Grüße\n", cte="quoted-printable")
    m.add_attachment(b"attachment\n", maintype="text", subtype="plain", filename="x.txt")
    raw = m.as_bytes()
    check(b"=?utf-8?" in raw.lower(), "the subject should be MIME-encoded")
    c = imap()
    typ, data = c.append("Drafts", "(\\Draft)", None, raw)
    uid = int(re.search(rb"APPENDUID \d+ (\d+)", data[0]).group(1))
    c.select("Drafts", readonly=True)
    data = ok(c.uid("FETCH", str(uid), "(BODYSTRUCTURE ENVELOPE)"))
    line = data[0] if isinstance(data[0], bytes) else b"".join(data[0])
    check(b'("attachment" ("filename" "x.txt"))' in line, line)
    check(b'"mixed" ("boundary" ' in line, line)
    check(b"=?utf-8?" in line.lower(), f"ENVELOPE subject should stay encoded: {line}")
    c.literal = "ünïcødé".encode()
    typ, found = c.uid("SEARCH", "CHARSET", "UTF-8", "SUBJECT")
    check(typ == "OK" and str(uid).encode() in found[0].split(), (typ, found))
    c.literal = "schöne grüße".encode()
    typ, found = c.uid("SEARCH", "CHARSET", "UTF-8", "BODY")
    check(typ == "OK" and str(uid).encode() in found[0].split(), ("BODY in a quoted-printable part", typ, found))
    typ, found = c.uid("SEARCH", "CHARSET", "US-ASCII", "SUBJECT", '"gateway test"')
    check(typ == "OK" and str(uid).encode() in found[0].split(), (typ, found))
    typ, data = c.uid("SEARCH", "CHARSET", "KOI8-R", "SUBJECT", "x")
    check(typ == "NO" and b"BADCHARSET" in data[0], data)
    c.logout()
    return line[line.index(b"BODYSTRUCTURE"):].decode(errors="replace")


@step("new mail shows up after NOOP in an open session")
def _():
    c = imap()
    typ, data = c.select("INBOX")
    before = int(data[0])
    log("    seeding three more messages")
    seed()
    c.noop()
    exists = c.untagged_responses.get("EXISTS", [])
    check(exists and int(exists[-1]) >= before + 3, f"before {before}, EXISTS {exists}")
    unseen = ok(c.search(None, "UNSEEN"))[0].split()
    check(len(unseen) >= 3, f"new mail should be unseen: {unseen}")
    c.logout()
    return f"{before} -> {int(exists[-1])}"


@step("another session's flag change and expunge reach an open session on NOOP")
def _():
    a = imap()
    a.select("INBOX")
    b = imap()
    b.select("INBOX")
    uid = uids_of(b)[0]
    ok(b.uid("STORE", str(uid), "+FLAGS.SILENT", "(\\Answered)"))
    a.untagged_responses.clear()
    a.noop()
    fetches = a.untagged_responses.get("FETCH", [])
    check(any(b"\\Answered" in x for x in fetches if isinstance(x, bytes)), f"no FETCH FLAGS: {fetches}")
    ok(b.uid("STORE", str(uid), "+FLAGS.SILENT", "(\\Deleted)"))
    ok(b.expunge())
    a.untagged_responses.clear()
    a.noop()
    check(a.untagged_responses.get("EXPUNGE"), f"no EXPUNGE: {a.untagged_responses}")
    a.logout()
    b.logout()


# ---------------------------------------------------------------- SMTP


def smtp():
    s = smtplib.SMTP_SSL(HOST, smtp_port, context=ctx, timeout=30)
    s.ehlo("test.local")
    return s


def message(frm=ADDRESS, to="friend@example.org", subject="gateway test", message_id=None):
    message_id = message_id or f"<gw-{time.time()}-{os.getpid()}@example.test>"
    return (
        f"From: {frm}\r\nTo: {to}\r\nSubject: {subject}\r\nDate: {email.utils.formatdate()}\r\n"
        f"Message-ID: {message_id}\r\n\r\nHello.\r\n.leading dot line\r\n"
    )


@step("EHLO advertises AUTH, SIZE, PIPELINING, 8BITMIME")
def _():
    s = smtp()
    feats = s.esmtp_features
    check("auth" in feats and "PLAIN" in feats["auth"] and "LOGIN" in feats["auth"], feats)
    check(feats.get("size") == str(25 << 20) and "pipelining" in feats and "8bitmime" in feats, feats)
    s.quit()
    return " ".join(f"{k}={v}" if v else k for k, v in feats.items())


@step("MAIL before AUTH answers 530; wrong AUTH LOGIN answers 535")
def _():
    s = smtp()
    code, _ = s.docmd("MAIL FROM:<%s>" % ADDRESS)
    check(code == 530, code)
    try:
        s.login(ADDRESS, "aaaa-bbbb-cccc-dddd-eeee-ffff-gggg-hhhh")
        raise AssertionError("login succeeded")
    except smtplib.SMTPAuthenticationError as e:
        check(e.smtp_code == 535, e)
    s.close()


@step("AUTH LOGIN ok; MAIL FROM another address 553; 51st RCPT 452; From header mismatch 550")
def _():
    s = smtp()
    s.login(ADDRESS, PASSWORD)  # smtplib prefers PLAIN when offered; LOGIN covered next
    code, _ = s.docmd("MAIL FROM:<boss@example.test>")
    check(code == 553, code)
    code, _ = s.docmd(f"MAIL FROM:<{ADDRESS}>")
    check(code == 250, code)
    codes = [s.docmd(f"RCPT TO:<r{i}@example.org>")[0] for i in range(51)]
    check(codes[:50] == [250] * 50 and codes[50] == 452, codes[-3:])
    s.rset()
    try:
        s.sendmail(ADDRESS, ["friend@example.org"], message(frm="boss@example.test"))
        raise AssertionError("sent with a foreign From")
    except smtplib.SMTPDataError as e:
        check(e.smtp_code == 550, e)
    s.quit()


@step("AUTH LOGIN explicitly, then a submission is accepted (250)")
def _():
    s = smtp()
    s.user, s.password = ADDRESS, PASSWORD
    code, resp = s.auth("LOGIN", s.auth_login)
    check(code == 235, (code, resp))
    msg = message(message_id=f"<happy-{time.time()}@example.test>")
    refused = s.sendmail(ADDRESS, ["friend@example.org", "other@example.org"], msg)
    check(refused == {}, refused)
    s.quit()
    return "250"


@step("a second submit with the same Message-ID answers 250 already sent (Worker 409)")
def _():
    mid = f"<dup-{time.time()}@example.test>"
    s = smtp()
    s.login(ADDRESS, PASSWORD)
    s.sendmail(ADDRESS, ["friend@example.org"], message(message_id=mid))
    code, resp = None, None
    s.mail(ADDRESS)
    s.rcpt("friend@example.org")
    code, resp = s.data(message(message_id=mid))
    check(code == 250 and b"Already sent" in resp, (code, resp))
    s.quit()
    return resp.decode()


@step("a list split by 452 goes out in a second transaction with the same Message-ID")
def _():
    mid = f"<split-{time.time()}@example.test>"
    s = smtp()
    s.login(ADDRESS, PASSWORD)
    check(s.docmd(f"MAIL FROM:<{ADDRESS}>")[0] == 250, "MAIL")
    codes = [s.docmd(f"RCPT TO:<split{i}@example.org>")[0] for i in range(51)]
    check(codes[:50] == [250] * 50 and codes[50] == 452, codes[-3:])
    code, resp = s.data(message(message_id=mid))
    check(code == 250 and b"Already" not in resp, (code, resp))
    # The mail app sends the rest in a new transaction: a normal send, not a duplicate.
    s.mail(ADDRESS)
    s.rcpt("split50@example.org")
    code, resp = s.data(message(message_id=mid))
    check(code == 250 and b"Already" not in resp, (code, resp))
    s.mail(ADDRESS)
    s.rcpt("split50@example.org")
    code, resp = s.data(message(message_id=mid))
    check(code == 250 and b"Already sent" in resp, (code, resp))
    s.quit()


@step("DATA with a bare LF or a bare CR answers 554 5.6.0")
def _():
    s = smtp()
    s.login(ADDRESS, PASSWORD)
    for raw in [
        message().replace("Hello.\r\n", "Hello.\nbare\r\n").encode(),
        message().replace("Subject: gateway test\r\n", "Subject: hi\rFrom: boss@example.test\r\n").encode(),
    ]:
        s.mail(ADDRESS)
        s.rcpt("friend@example.org")
        code, resp = s.data(raw)
        check(code == 554 and b"5.6.0" in resp, (code, resp))
    s.quit()


@step("SIZE over 25 MiB answers 552 at MAIL; a 26 MiB body answers 552 at the end")
def _():
    s = smtp()
    s.login(ADDRESS, PASSWORD)
    code, _ = s.docmd(f"MAIL FROM:<{ADDRESS}> SIZE={30 << 20}")
    check(code == 552, code)
    big = message() + ("x" * 998 + "\r\n") * (27 << 10)
    # No SIZE parameter, so the limit is only found while the data arrives.
    check(s.docmd(f"MAIL FROM:<{ADDRESS}>")[0] == 250, "MAIL")
    check(s.docmd("RCPT TO:<friend@example.org>")[0] == 250, "RCPT")
    code, resp = s.data(big)
    check(code == 552, (code, resp))
    s.quit()


@step("pipelined MAIL, RCPT, DATA answer in order")
def _():
    s = ctx.wrap_socket(socket.create_connection((HOST, smtp_port)), server_hostname="localhost")
    f = s.makefile("rb")
    f.readline()
    token = base64.b64encode(f"\0{ADDRESS}\0{PASSWORD}".encode()).decode()
    s.sendall(f"EHLO x\r\nAUTH PLAIN {token}\r\n".encode())
    while not f.readline().startswith(b"250 "):
        pass
    check(f.readline().startswith(b"235"), "auth")
    s.sendall(f"MAIL FROM:<{ADDRESS}>\r\nRCPT TO:<a@example.org>\r\nRCPT TO:<b@example.org>\r\nDATA\r\n".encode())
    codes = [f.readline()[:3] for _ in range(4)]
    check(codes == [b"250", b"250", b"250", b"354"], codes)
    s.sendall(message(message_id=f"<pipe-{time.time()}@example.test>").encode() + b".\r\nQUIT\r\n")
    end = f.readline()
    bye = f.readline()
    check(end.startswith(b"250") and bye.startswith(b"221"), (end, bye))
    s.close()
    return end.decode().strip()


# ---------------------------------------------------------------- done

proc.terminate()
try:
    proc.wait(timeout=30)
except subprocess.TimeoutExpired:
    proc.kill()
gateway_log.close()
logtext = (tmp / "gateway.log").read_text()
log("checking the gateway log")
leaks = [s for s in [PASSWORD, PASSWORD.replace("-", ""), "Hello.", "gateway test", "friend@example.org"] if s in logtext]
results.append(("log holds no password, content or recipient", not leaks, f"found {leaks}" if leaks else ""))
log(f"    {'ok' if not leaks else 'FAILED found ' + str(leaks)}")
reasons = {r for r in ["unauthorized", "bad_password_format"] if f'reason="{r}"' in logtext}
duplicate = [line for line in logtext.splitlines() if "duplicate submit" in line]
good = len(reasons) == 2 and duplicate and all(" INFO " in line for line in duplicate)
good = good and not any("WARN" in line and "submit failed" in line for line in logtext.splitlines())
results.append(("log: login failure reasons, duplicate submit at INFO", bool(good), f"reasons {reasons}, {duplicate}"))
log(f"    login reasons {sorted(reasons)}, duplicate submit lines {len(duplicate)}")

passed = sum(1 for _, good, _ in results if good)
log(f"\n{passed}/{len(results)} passed")
for name, good, detail in results:
    log(f"  {'PASS' if good else 'FAIL'}  {name}{('  (' + detail + ')') if not good else ''}")
sys.exit(0 if passed == len(results) else 1)
