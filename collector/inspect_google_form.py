#!/usr/bin/env python3
"""Read-only inspector for public Google Forms.

Extracts FB_PUBLIC_LOAD_DATA_ fields, entry IDs, required flags, options,
and detects sign-in walls, closed forms, file uploads, and CAPTCHAs.
Never bypasses authentication or anti-bot gates.
"""

from __future__ import annotations

import json
import re
import sys
from typing import Any
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

ITEM_TYPES = {
    0: "short_text",
    1: "paragraph",
    2: "radio",
    3: "dropdown",
    4: "checkbox",
    5: "linear_scale",
    6: "section_header",
    7: "grid",
    8: "page_break",
    9: "date",
    10: "time",
    11: "image",
    12: "video",
    13: "file_upload",
}


def emit(payload: dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False))


def normalize_view_url(raw_url: str) -> str:
    url = raw_url.strip()
    if not url.startswith(("http://", "https://")):
        url = "https://" + url
    return url


def extract_form_view_base(final_url: str) -> str:
    parsed = urlparse(final_url)
    path = parsed.path
    if path.endswith("/formResponse"):
        path = path[: -len("/formResponse")] + "/viewform"
    return f"{parsed.scheme}://{parsed.netloc}{path}"


def inspect_form(raw_url: str) -> dict[str, Any]:
    url = normalize_view_url(raw_url)
    parsed_in = urlparse(url)
    host = (parsed_in.netloc or "").lower()
    if not ("forms.gle" in host or ("docs.google.com" in host and "/forms/" in parsed_in.path)):
        return {"status": "error", "reason": "Not a Google Forms URL", "url": url}

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            page = browser.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=30000)
            try:
                page.wait_for_load_state("networkidle", timeout=8000)
            except Exception:
                pass

            final_url = page.url
            final_host = (urlparse(final_url).netloc or "").lower()
            body_text = (page.inner_text("body") or "").strip()
            body_low = body_text.lower()

            if "accounts.google.com" in final_host or "servicelogin" in final_url.lower():
                return {
                    "status": "blocked_login",
                    "reason": "Form requires Google sign-in before questions can be viewed.",
                    "url": final_url,
                }
            if "no longer accepting responses" in body_low:
                return {
                    "status": "blocked_closed",
                    "reason": "Form is no longer accepting responses.",
                    "url": final_url,
                }
            if any(
                marker in body_low
                for marker in ("verify you are human", "i'm not a robot", "unusual traffic")
            ):
                return {
                    "status": "blocked_captcha",
                    "reason": "Form presented an anti-bot or CAPTCHA check.",
                    "url": final_url,
                }

            load_data = page.evaluate("() => window.FB_PUBLIC_LOAD_DATA_ || null")
            if not load_data or not isinstance(load_data, list) or len(load_data) < 2:
                if "sign in to continue" in body_low or "you need to sign in" in body_low:
                    return {
                        "status": "blocked_login",
                        "reason": "Form requires Google sign-in to view or submit.",
                        "url": final_url,
                    }
                return {
                    "status": "error",
                    "reason": "Could not locate FB_PUBLIC_LOAD_DATA_ on the form page.",
                    "url": final_url,
                    "title": page.title(),
                }

            meta = load_data[1] if isinstance(load_data[1], list) else []
            description = meta[0] if len(meta) > 0 and isinstance(meta[0], str) else ""
            items = meta[1] if len(meta) > 1 and isinstance(meta[1], list) else []
            form_title = ""
            if len(meta) > 8 and isinstance(meta[8], str):
                form_title = meta[8]
            if not form_title and len(load_data) > 3 and isinstance(load_data[3], str):
                form_title = load_data[3]
            if not form_title:
                form_title = re.sub(r"\s*-\s*Google Forms$", "", page.title()).strip()

            fields: list[dict[str, Any]] = []
            page_index = 1
            requires_file_upload = False
            has_multi_page = False

            for item in items:
                if not isinstance(item, list) or len(item) < 4:
                    continue
                q_title = str(item[1] or "").strip()
                q_desc = str(item[2] or "").strip() if item[2] else ""
                type_id = item[3]
                q_type = ITEM_TYPES.get(type_id, f"unknown_{type_id}")

                if type_id == 8:
                    has_multi_page = True
                    page_index += 1
                    continue
                if type_id in (6, 11, 12):
                    continue
                if type_id == 13:
                    requires_file_upload = True

                slots = item[4] if len(item) > 4 and isinstance(item[4], list) else []
                if not slots:
                    fields.append(
                        {
                            "index": len(fields) + 1,
                            "page": page_index,
                            "title": q_title,
                            "description": q_desc,
                            "type": q_type,
                            "required": False,
                            "entryId": None,
                            "options": [],
                        }
                    )
                    continue

                for slot in slots:
                    if not isinstance(slot, list) or len(slot) < 1:
                        continue
                    entry_id = slot[0]
                    options: list[str] = []
                    if len(slot) > 1 and isinstance(slot[1], list):
                        for opt in slot[1]:
                            if isinstance(opt, list) and len(opt) > 0 and opt[0] is not None:
                                opt_label = str(opt[0]).strip()
                                if opt_label:
                                    options.append(opt_label)
                    required = bool(len(slot) > 2 and slot[2] == 1)
                    fields.append(
                        {
                            "index": len(fields) + 1,
                            "page": page_index,
                            "title": q_title,
                            "description": q_desc,
                            "type": q_type,
                            "required": required,
                            "entryId": str(entry_id) if entry_id is not None else None,
                            "options": options,
                        }
                    )

            return {
                "status": "ok",
                "inputUrl": url,
                "finalUrl": final_url,
                "viewUrl": extract_form_view_base(final_url),
                "title": form_title,
                "description": description,
                "requiresSignIn": "sign in to google to save your progress" in body_low
                or requires_file_upload,
                "requiresFileUpload": requires_file_upload,
                "hasMultiPage": has_multi_page,
                "fields": fields,
            }
        finally:
            browser.close()


def main() -> None:
    if len(sys.argv) < 2:
        emit({"status": "error", "reason": "Usage: inspect_google_form.py <url>"})
        sys.exit(1)
    try:
        emit(inspect_form(sys.argv[1]))
    except Exception as exc:
        emit({"status": "error", "reason": str(exc)[:400], "url": sys.argv[1]})
        sys.exit(1)


if __name__ == "__main__":
    main()
