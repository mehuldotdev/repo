"""Read-only Gmail IMAP scanner that outputs bounced recipient addresses as JSON.

Uses SELECT readonly=True and BODY.PEEK[] so mailbox read/unread state is never altered.
"""

from __future__ import annotations

import datetime
import email
import imaplib
import json
import os
import re
import sys


FINAL_RECIPIENT_RE = re.compile(
    r"(?:Final-Recipient|Original-Recipient|X-Failed-Recipients)[:\s]*(?:rfc822;\s*)?"
    r"([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})",
    re.IGNORECASE,
)
PHRASE_RE = re.compile(
    r"(?:wasn't delivered to|could not be delivered to|couldn't be delivered(?:\s+to)?|"
    r"Microsoft 365 group|Message blocked.{0,80}?to|"
    r"Address not found[^a-zA-Z0-9@]{0,30})"
    r"\s*([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})"
    r"|Your message to\s+([a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})\s+(?:couldn't|could not|wasn't)",
    re.IGNORECASE | re.DOTALL,
)
SYSTEM_SENDER_PREFIXES = ("postmaster@", "mailer-daemon@")


def fetch_bounced_emails(days: int = 14) -> list[str]:
    user = (os.environ.get("GMAIL_USER") or "").strip()
    pw = (os.environ.get("GMAIL_APP_PASSWORD") or "").replace(" ", "").strip()
    if not user or not pw:
        return []

    bounced: set[str] = set()
    since = (datetime.date.today() - datetime.timedelta(days=days)).strftime("%d-%b-%Y")
    mailbox = imaplib.IMAP4_SSL("imap.gmail.com", 993, timeout=15)
    try:
        mailbox.login(user, pw)
        for folder in ("INBOX", '"[Gmail]/Spam"'):
            st, _ = mailbox.select(folder, readonly=True)
            if st != "OK":
                continue
            msg_ids: set[bytes] = set()
            for criteria in (
                f'(SINCE {since} FROM "mailer-daemon")',
                f'(SINCE {since} FROM "postmaster")',
                f'(SINCE {since} SUBJECT "Undeliverable")',
            ):
                typ, data = mailbox.search(None, criteria)
                if typ == "OK" and data and data[0]:
                    msg_ids.update(data[0].split())
            if not msg_ids:
                continue
            for mid in sorted(msg_ids):
                ftyp, msg_data = mailbox.fetch(mid, "(BODY.PEEK[])")
                if ftyp != "OK" or not msg_data or not isinstance(msg_data[0], tuple):
                    continue
                msg = email.message_from_bytes(msg_data[0][1])
                body = ""
                if msg.is_multipart():
                    for part in msg.walk():
                        ct = part.get_content_type()
                        if ct in ("text/plain", "message/delivery-status", "text/rfc822-headers"):
                            payload = part.get_payload(decode=True)
                            if ct == "message/delivery-status" and isinstance(part.get_payload(), list):
                                for sub in part.get_payload():
                                    body += str(sub) + "\n"
                            elif payload:
                                body += payload.decode("utf-8", "ignore") + "\n"
                            elif ct == "message/delivery-status":
                                body += str(part.get_payload()) + "\n"
                else:
                    payload = msg.get_payload(decode=True)
                    if payload:
                        body = payload.decode("utf-8", "ignore")

                for pattern in (FINAL_RECIPIENT_RE, PHRASE_RE):
                    for match in pattern.finditer(body):
                        raw_addr = next((g for g in match.groups() if g), "")
                        addr = raw_addr.strip().lower()
                        if (
                            addr
                            and addr != user.lower()
                            and not addr.startswith(SYSTEM_SENDER_PREFIXES)
                        ):
                            bounced.add(addr)
    finally:
        try:
            mailbox.logout()
        except Exception:
            pass

    return sorted(bounced)


def main() -> None:
    days = int(os.environ.get("BOUNCE_LOOKBACK_DAYS") or "14")
    try:
        bounced = fetch_bounced_emails(days=days)
    except Exception as exc:
        print(json.dumps({"bounced": [], "error": str(exc)[:200]}))
        sys.exit(0)
    print(json.dumps({"bounced": bounced}))


if __name__ == "__main__":
    main()
