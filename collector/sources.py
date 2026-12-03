from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import re
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote_plus, urljoin, urlparse

from bs4 import BeautifulSoup
import feedparser
import httpx

from models import (
    FundingEventRecord,
    JobRecord,
    StartupRecord,
    detect_ncr_city,
    extract_domain,
    is_likely_company_domain,
)
from parsers import (
    clean_text,
    detect_amount,
    detect_industry,
    detect_stage,
    extract_company_name_from_headline,
    parse_article_html,
    parse_date_to_iso,
)

DEFAULT_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9",
}


class BrowserHelper:
    """Lazy-initialized Playwright Chromium helper (must be used from main thread)."""

    def __init__(self, logs: List[str]) -> None:
        self._logs = logs
        self._pw = None
        self._browser = None
        self._context = None

    def _ensure_started(self) -> bool:
        if self._context is not None:
            return True
        try:
            from playwright.sync_api import sync_playwright

            self._pw = sync_playwright().start()
            self._browser = self._pw.chromium.launch(headless=True)
            self._context = self._browser.new_context(
                user_agent=DEFAULT_HEADERS["User-Agent"],
                locale="en-IN",
            )
            self._context.route(
                "**/*",
                lambda route: route.abort()
                if route.request.resource_type in ("image", "media", "font", "stylesheet")
                else route.continue_(),
            )
            return True
        except Exception as exc:
            self._logs.append(f"[playwright] unavailable: {exc}")
            return False

    def fetch_page(self, url: str, timeout_ms: int = 10000) -> Tuple[str, str]:
        if not self._ensure_started():
            return url, ""
        page = None
        try:
            page = self._context.new_page()
            page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
            page.wait_for_timeout(900)
            return page.url, page.content()
        except Exception as exc:
            self._logs.append(f"[playwright] failed {url}: {exc}")
            return (page.url if page and page.url else url), ""
        finally:
            if page is not None:
                try:
                    page.close()
                except Exception:
                    pass

    def close(self) -> None:
        for obj in (self._context, self._browser, self._pw):
            if obj is not None:
                try:
                    if hasattr(obj, "close"):
                        obj.close()
                    elif hasattr(obj, "stop"):
                        obj.stop()
                except Exception:
                    pass


def decode_google_news_url_offline(url: str) -> Optional[str]:
    try:
        parsed = urlparse(url)
        if "news.google.com" not in parsed.netloc:
            return url
        parts = parsed.path.split("/")
        if "articles" not in parts:
            return None
        b64 = parts[-1]
        padded = b64 + "=" * (-len(b64) % 4)
        raw = base64.urlsafe_b64decode(padded)
        prefix = b"\x08\x13\x22"
        if raw.startswith(prefix):
            raw = raw[len(prefix):]
        idx = raw.find(b"http")
        if idx != -1:
            end = raw.find(b"\xd2", idx)
            snippet = raw[idx:end] if end != -1 else raw[idx:]
            decoded = snippet.decode("utf-8", errors="ignore")
            m_end = next((i for i, ch in enumerate(decoded) if ord(ch) < 32), len(decoded))
            candidate = decoded[:m_end].strip()
            if candidate.startswith(("http://", "https://")) and "news.google.com" not in candidate:
                return candidate
    except Exception:
        pass
    return None


def decode_google_news_url_http(client: httpx.Client, url: str) -> Optional[str]:
    """Decode Google News RSS article redirect via public batchexecute RPC in pure HTTP."""
    offline = decode_google_news_url_offline(url)
    if offline:
        return offline
    try:
        r = client.get(url, follow_redirects=True, timeout=6.0)
        soup = BeautifulSoup(r.text, "lxml")
        el = soup.select_one("c-wiz[data-p]")
        if not el:
            return None
        obj = json.loads(el["data-p"].replace("%.@.", '["garturlreq",'))
        payload = {
            "f.req": json.dumps([[["Fbv4je", json.dumps(obj[:-6] + obj[-2:]), "null", "generic"]]])
        }
        r2 = client.post(
            "https://news.google.com/_/DotsSplashUi/data/batchexecute",
            data=payload,
            headers={
                "User-Agent": DEFAULT_HEADERS["User-Agent"],
                "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            },
            timeout=6.0,
        )
        arr = json.loads(r2.text.split("\n\n")[1])[:-2]
        decoded = json.loads(arr[0][2])[1]
        if isinstance(decoded, str) and decoded.startswith(("http://", "https://")):
            return decoded
    except Exception:
        pass
    return None


def fetch_html_with_fallback(
    client: httpx.Client,
    browser: Optional[BrowserHelper],
    url: str,
    logs: List[str],
    allow_browser: bool = True,
) -> Tuple[str, str]:
    try:
        resp = client.get(url, follow_redirects=True, timeout=8.0)
        final_url = str(resp.url)
        text = resp.text or ""
        if (
            resp.status_code == 200
            and len(text) > 1000
            and "news.google.com" not in final_url
            and "cf-browser-verification" not in text
            and "Just a moment..." not in text
        ):
            return final_url, text
    except Exception as exc:
        logs.append(f"[http] {url}: {exc}")

    if allow_browser and browser is not None:
        return browser.fetch_page(url)
    return url, ""


def _build_city_queries(city: str, user_query: str) -> List[Tuple[str, str]]:
    """Build multi-category Google News RSS queries for one specific NCR city."""
    city_expr = "(Gurugram OR Gurgaon)" if city == "Gurugram" else f'"{city}"'
    extra = f" {user_query.strip()}" if user_query.strip() else ""
    return [
        (
            "funding",
            f'{city_expr} startup (raises OR secures OR funding OR "pre-seed" OR "seed round" OR "Series A" OR "Series B"){extra}',
        ),
        (
            "launch_expansion",
            f'{city_expr} startup (launches OR expansion OR acquires OR "new office" OR opens){extra}',
        ),
        (
            "hiring_tech",
            f'{city_expr} startup (hiring OR internship OR fresher OR "software engineer" OR "backend" OR "full stack" OR "AI engineer"){extra}',
        ),
    ]


def _process_google_news_entry(
    entry: Tuple[str, str, Optional[str], str, str, str],
    target_city: str,
) -> Tuple[Optional[StartupRecord], bool]:
    title, link, pub_date, summary, _category, publisher_hint = entry
    fetch_failed = False

    with httpx.Client(headers=DEFAULT_HEADERS, timeout=8.0) as c:
        resolved = decode_google_news_url_http(c, link)
        target_url = resolved or link
        if "news.google.com" not in target_url:
            try:
                resp = c.get(target_url, follow_redirects=True, timeout=7.5)
                if resp.status_code == 200 and len(resp.text) > 1000:
                    rec = parse_article_html(
                        resp.text,
                        url=str(resp.url),
                        fallback_title=title,
                        fallback_date=pub_date,
                        target_cities=[target_city],
                    )
                    if rec:
                        return rec, False
            except Exception:
                fetch_failed = True
        else:
            fetch_failed = True

    company_guess = extract_company_name_from_headline(title)
    city_guess = detect_ncr_city(f"{title} {summary}")
    if company_guess and city_guess == target_city:
        stage = detect_stage(f"{title} {summary}")
        amount = detect_amount(f"{title} {summary}")
        src_url = target_url if "news.google.com" not in target_url else link
        openings: List[JobRecord] = []
        if any(k in title.lower() for k in ("hiring", "intern", "fresher", "engineer", "developer", "vacanc")):
            role_type = "internship" if "intern" in title.lower() else ("fresher" if "fresher" in title.lower() else "swe")
            openings.append(
                JobRecord(
                    title=f"Hiring announcement: {title[:110]}",
                    roleType=role_type,
                    classification="recent_announcement",
                    location=target_city,
                    url=src_url,
                    sourceUrl=src_url,
                    postedDate=pub_date,
                )
            )
        events = []
        if stage or amount:
            events.append(
                FundingEventRecord(
                    stage=stage,
                    amount=amount,
                    announcedAt=pub_date,
                    sourceUrl=src_url,
                    sourceName=publisher_hint or extract_domain(src_url),
                )
            )
        rec = StartupRecord(
            name=company_guess,
            location=city_guess,
            industry=detect_industry(f"{title} {summary}"),
            description=summary[:280] if summary and summary != title else None,
            fundingStage=stage,
            fundingAmount=amount,
            fundingDate=pub_date,
            openings=openings,
            fundingEvents=events,
            sourceUrls=[src_url],
        )
        rec.set_field_source("location", src_url, "third_party")
        return rec, fetch_failed
    return None, fetch_failed


def collect_google_news_rss(
    client: httpx.Client,
    cities: List[str],
    sources: List[str],
    user_query: str,
    per_city_limit: int,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Run separate multi-category Google News RSS searches for each requested NCR city."""
    all_records: List[StartupRecord] = []
    by_city: Dict[str, Any] = {}
    global_seen_links = set()

    for city in cities:
        city_entries: List[Tuple[str, str, Optional[str], str, str, str]] = []
        city_articles_discovered = 0
        city_failed = 0

        queries = _build_city_queries(city, user_query)
        # Add targeted publication search for this city when selected
        pub_sites = []
        if "inc42" in sources:
            pub_sites.append("site:inc42.com")
        if "yourstory" in sources:
            pub_sites.append("site:yourstory.com")
        if "entrackr" in sources:
            pub_sites.append("site:entrackr.com")
        if pub_sites:
            city_expr = "(Gurugram OR Gurgaon)" if city == "Gurugram" else f'"{city}"'
            queries.append(
                ("indian_tech_media", f"({' OR '.join(pub_sites)}) {city_expr} (startup OR raises OR funding)")
            )

        for category, q in queries:
            rss_url = f"https://news.google.com/rss/search?q={quote_plus(q)}&hl=en-IN&gl=IN&ceid=IN:en"
            try:
                resp = client.get(rss_url, follow_redirects=True, timeout=8.0)
                feed = feedparser.parse(resp.text)
                city_articles_discovered += len(feed.entries)
                for entry in feed.entries[:30]:
                    link = getattr(entry, "link", "")
                    title = clean_text(getattr(entry, "title", ""))
                    pub = parse_date_to_iso(getattr(entry, "published", None))
                    summary = clean_text(
                        BeautifulSoup(getattr(entry, "summary", ""), "lxml").get_text(" ", strip=True)
                    )
                    publisher = clean_text(getattr(getattr(entry, "source", None), "title", ""))
                    if not link or link in global_seen_links:
                        continue
                    if not extract_company_name_from_headline(title):
                        continue
                    global_seen_links.add(link)
                    city_entries.append((title, link, pub, summary, category, publisher))
            except Exception as exc:
                city_failed += 1
                logs.append(f"[google_news:{city}:{category}] RSS error: {exc}")

        candidates = city_entries[: max(per_city_limit, 25)]
        city_records: List[StartupRecord] = []
        with ThreadPoolExecutor(max_workers=8) as pool:
            futures = [pool.submit(_process_google_news_entry, item, city) for item in candidates]
            for fut in as_completed(futures):
                try:
                    rec, failed = fut.result()
                    if failed:
                        city_failed += 1
                    if rec:
                        city_records.append(rec)
                except Exception:
                    city_failed += 1

        by_city[city] = {
            "status": "completed",
            "articlesDiscovered": city_articles_discovered,
            "articlesPromising": len(candidates),
            "companiesExtracted": len(city_records),
            "failedRequests": city_failed,
        }
        logs.append(
            f"[google_news:{city}] {city_articles_discovered} feed items -> {len(candidates)} promising -> {len(city_records)} extracted"
        )
        all_records.extend(city_records)

    metrics["google_news_by_city"] = by_city
    return all_records


def collect_publication_feeds(
    client: httpx.Client,
    cities: List[str],
    sources: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    feed_urls: Dict[str, List[str]] = {
        "entrackr": ["https://entrackr.com/rss", "https://entrackr.com/news/feed/"],
        "inc42": ["https://inc42.com/feed/", "https://inc42.com/buzz/feed/"],
        "yourstory": ["https://yourstory.com/feed"],
        "economictimes": [
            "https://economictimes.indiatimes.com/small-biz/startups/rssfeeds/11993034.cms",
            "https://economictimes.indiatimes.com/tech/startups/rssfeeds/13357549.cms",
        ],
        "livemint": [
            "https://www.livemint.com/rss/companies",
            "https://www.livemint.com/rss/technology",
        ],
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()
    seen_links = set()

    for src in sources:
        src_stat = {"source": src, "status": "completed", "entriesDiscovered": 0, "extracted": 0, "failed": 0}
        for feed_url in feed_urls.get(src, []):
            try:
                resp = client.get(feed_url, follow_redirects=True, timeout=8.0)
                if resp.status_code != 200 or len(resp.text) < 200:
                    src_stat["failed"] += 1
                    continue
                feed = feedparser.parse(resp.text)
                src_stat["entriesDiscovered"] += len(feed.entries)
                for entry in feed.entries[:50]:
                    title = clean_text(getattr(entry, "title", ""))
                    link = getattr(entry, "link", "")
                    if not link or link in seen_links:
                        continue
                    seen_links.add(link)

                    pub_date = parse_date_to_iso(getattr(entry, "published", None))
                    content_list = getattr(entry, "content", None)
                    embedded_html = content_list[0].get("value", "") if content_list else ""
                    summary_html = getattr(entry, "summary", "")
                    raw_blob = clean_text(
                        BeautifulSoup(f"{title} {summary_html} {embedded_html}", "lxml").get_text(
                            " ", strip=True
                        )
                    )
                    if q_lower and q_lower not in raw_blob.lower():
                        continue
                    if not extract_company_name_from_headline(title):
                        continue

                    if len(embedded_html) > 600:
                        wrapped = f"<html><head><title>{title}</title></head><body><article>{embedded_html}</article></body></html>"
                        rec = parse_article_html(
                            wrapped,
                            url=link,
                            fallback_title=title,
                            fallback_date=pub_date,
                            target_cities=cities,
                        )
                    else:
                        final_url, html = fetch_html_with_fallback(
                            client, None, link, logs, allow_browser=False
                        )
                        if not html:
                            src_stat["failed"] += 1
                            continue
                        rec = parse_article_html(
                            html,
                            url=final_url,
                            fallback_title=title,
                            fallback_date=pub_date,
                            target_cities=cities,
                        )

                    if rec:
                        src_stat["extracted"] += 1
                        records.append(rec)
            except Exception as exc:
                src_stat["failed"] += 1
                logs.append(f"[{src}] feed error: {exc}")
        metrics[src] = src_stat
        logs.append(f"[{src}] {src_stat['entriesDiscovered']} RSS entries -> {src_stat['extracted']} NCR startups")

    return records


def collect_vc_portfolios(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Scan public VC portfolio index pages that list location text on cards."""
    vc_pages = [
        ("Blume Ventures", "https://blume.vc/portfolio"),
        ("India Quotient", "https://www.indiaquotient.in/portfolio"),
        ("Elevation Capital", "https://www.elevationcapital.com/portfolio"),
        ("100X.VC", "https://www.100x.vc/portfolio"),
    ]
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()
    vc_stat: Dict[str, Any] = {
        "source": "vc_portfolios",
        "status": "partial",
        "limitation": "Most Indian VC portfolio index cards do not expose city locations in public HTML.",
        "pagesChecked": len(vc_pages),
        "extracted": 0,
        "failed": 0,
    }

    for investor_name, page_url in vc_pages:
        final_url, html = fetch_html_with_fallback(client, None, page_url, logs, allow_browser=False)
        if not html:
            vc_stat["failed"] += 1
            continue
        soup = BeautifulSoup(html, "lxml")
        found_on_page = 0
        for card in soup.find_all(["article", "div", "li"], limit=300):
            text = clean_text(card.get_text(" ", strip=True))
            if not (25 <= len(text) <= 450):
                continue
            city = detect_ncr_city(text)
            if not city or city not in cities:
                continue
            if q_lower and q_lower not in text.lower():
                continue
            heading = card.find(["h2", "h3", "h4", "strong"])
            if not heading:
                continue
            name = clean_text(heading.get_text(" ", strip=True))
            if not (2 <= len(name) <= 50):
                continue
            website = None
            for a in card.find_all("a", href=True):
                href = a["href"].strip()
                if href.startswith(("http://", "https://")) and is_likely_company_domain(href):
                    website = href
                    break
            records.append(
                StartupRecord(
                    name=name,
                    location=city,
                    website=website,
                    industry=detect_industry(text),
                    description=text[:240],
                    investors=[investor_name],
                    sourceUrls=[final_url],
                )
            )
            found_on_page += 1
        vc_stat["extracted"] += found_on_page

    metrics["vc_portfolios"] = vc_stat
    return records


def collect_startup_india(
    browser: BrowserHelper,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    records: List[StartupRecord] = []
    search_url = "https://www.startupindia.gov.in/content/sih/en/search.html?roles=Startup&page=0"
    stat: Dict[str, Any] = {
        "source": "startup_india",
        "url": search_url,
        "status": "partial",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    final_url, html = browser.fetch_page(search_url, timeout_ms=10000)
    if not html:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = "Portal SPA timed out or did not render search results."
        metrics["startup_india"] = stat
        logs.append("[startup_india] portal unreachable or timed out; skipping")
        return records

    soup = BeautifulSoup(html, "lxml")
    q_lower = user_query.strip().lower()
    cards = soup.select(".search-result, .card, .events-card, li")
    stat["discovered"] = len(cards)
    for card in cards:
        text = clean_text(card.get_text(" ", strip=True))
        if len(text) < 25:
            continue
        city = detect_ncr_city(text)
        if not city or city not in cities:
            continue
        if q_lower and q_lower not in text.lower():
            continue
        heading = card.find(["h3", "h4", "h5", "a"])
        name = clean_text(heading.get_text(" ", strip=True)) if heading else ""
        if not (2 <= len(name) <= 60):
            continue
        records.append(
            StartupRecord(
                name=name,
                location=city,
                industry=detect_industry(text),
                description=text[:240],
                sourceUrls=[final_url],
            )
        )
    stat["extracted"] = len(records)
    if not records:
        stat["limitation"] = "Dynamic search endpoint returned 0 static NCR cards in unauthenticated browser session."
    metrics["startup_india"] = stat
    logs.append(f"[startup_india] extracted {len(records)} NCR listings")
    return records


def _fetch_and_parse_article(
    url: str,
    cities: List[str],
    fallback_title: str = "",
    fallback_date: Optional[str] = None,
) -> Optional[StartupRecord]:
    try:
        with httpx.Client(headers=DEFAULT_HEADERS, timeout=10.0, follow_redirects=True) as c:
            resp = c.get(url)
            if resp.status_code != 200 or len(resp.text) < 300:
                return None
            return parse_article_html(
                resp.text,
                url=str(resp.url),
                fallback_title=fallback_title,
                fallback_date=fallback_date,
                target_cities=cities,
            )
    except Exception:
        return None


def collect_indianstartupnews(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
    since_date: Optional[str] = None,
) -> List[StartupRecord]:
    """Collect live Indian startup funding articles from indianstartupnews.com/funding & daily sitemaps."""
    base_url = "https://indianstartupnews.com"
    funding_page = f"{base_url}/funding"
    sitemap_index = f"{base_url}/sitemap.xml"
    stat: Dict[str, Any] = {
        "source": "indianstartupnews",
        "url": funding_page,
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    candidate_urls: Dict[str, Optional[str]] = {}
    q_lower = user_query.strip().lower()

    try:
        # 1. Main /funding listing page
        resp = client.get(funding_page, follow_redirects=True, timeout=12.0)
        if resp.status_code == 200:
            soup = BeautifulSoup(resp.text, "lxml")
            for a in soup.select("a[href]"):
                href = (a.get("href") or "").strip()
                if "/funding/" not in href:
                    continue
                full = urljoin(base_url, href)
                candidate_urls.setdefault(full, None)

        # 2. Recent daily sitemaps (up to 35 most recent days >= since_date)
        sm_resp = client.get(sitemap_index, follow_redirects=True, timeout=12.0)
        if sm_resp.status_code == 200:
            daily_sitemaps = re.findall(r"<loc>(https://indianstartupnews\.com/sitemap_(\d{4}-\d{2}-\d{2})\.xml)</loc>", sm_resp.text)
            filtered_sitemaps = [
                (sm_url, sm_date)
                for sm_url, sm_date in daily_sitemaps
                if not since_date or sm_date >= since_date
            ][:35]

            def _read_sitemap(item: Tuple[str, str]) -> List[Tuple[str, str]]:
                sm_url, sm_date = item
                out: List[Tuple[str, str]] = []
                try:
                    with httpx.Client(headers=DEFAULT_HEADERS, timeout=8.0, follow_redirects=True) as sc:
                        sr = sc.get(sm_url)
                        if sr.status_code == 200:
                            for loc in re.findall(r"<loc>(.*?)</loc>", sr.text):
                                low = loc.lower()
                                if "/funding/" in low or (
                                    "/news/" in low
                                    and any(k in low for k in ("raises", "funding", "seed", "series", "secures", "bags"))
                                ):
                                    out.append((loc.strip(), sm_date))
                except Exception:
                    pass
                return out

            with ThreadPoolExecutor(max_workers=8) as pool:
                for res_list in pool.map(_read_sitemap, filtered_sitemaps):
                    for loc, sm_date in res_list:
                        candidate_urls.setdefault(loc, sm_date)

        urls_list = list(candidate_urls.items())[:120]
        stat["discovered"] = len(urls_list)

        records: List[StartupRecord] = []
        with ThreadPoolExecutor(max_workers=8) as pool:
            futures = {
                pool.submit(_fetch_and_parse_article, u, cities, "", d): u
                for u, d in urls_list
            }
            for fut in as_completed(futures):
                rec = fut.result()
                if not rec:
                    continue
                if q_lower and q_lower not in f"{rec.name} {rec.description or ''} {rec.industry or ''}".lower():
                    continue
                records.append(rec)

        stat["extracted"] = len(records)
        logs.append(f"[indianstartupnews] scanned {stat['discovered']} funding articles -> {len(records)} NCR startups")
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["error"] = str(exc)
        logs.append(f"[indianstartupnews] error: {exc}")
        records = []

    metrics["indianstartupnews"] = stat
    return records


def _parse_startuptalky_roundup(
    html: str,
    url: str,
    cities: List[str],
    fallback_date: Optional[str],
) -> List[StartupRecord]:
    soup = BeautifulSoup(html, "lxml")
    pub_date = fallback_date
    meta_pub = soup.find("meta", property="article:published_time")
    if meta_pub and meta_pub.get("content"):
        pub_date = parse_date_to_iso(meta_pub["content"]) or pub_date

    # Collect section text keyed by heading, plus individual paragraphs for per-startup matching
    sections: List[Tuple[str, str, Optional[str]]] = []
    paragraphs: List[Tuple[str, Optional[str]]] = []
    article_el = soup.find("article") or soup.find("main") or soup.body
    if article_el:
        for h in article_el.find_all(["h2", "h3"]):
            htext = clean_text(h.get_text(" ", strip=True))
            if "roundup" in htext.lower() or "key business news" in htext.lower() or "recommended" in htext.lower():
                continue
            paras: List[str] = []
            sec_url: Optional[str] = None
            sib = h.find_next_sibling()
            while sib and sib.name not in ("h2", "h3"):
                paras.append(clean_text(sib.get_text(" ", strip=True)))
                if not sec_url:
                    for a in sib.find_all("a", href=True):
                        href = a["href"]
                        if href.startswith("http") and is_likely_company_domain(href) and "startuptalky.com" not in href:
                            sec_url = href
                            break
                sib = sib.find_next_sibling()
            sections.append((htext, " ".join(paras), sec_url))
        for p in article_el.find_all(["p", "li"]):
            ptxt = clean_text(p.get_text(" ", strip=True))
            if len(ptxt) < 25:
                continue
            p_url: Optional[str] = None
            for a in p.find_all("a", href=True):
                href = a["href"]
                if href.startswith("http") and is_likely_company_domain(href) and "startuptalky.com" not in href:
                    p_url = href
                    break
            paragraphs.append((ptxt, p_url))

    out: List[StartupRecord] = []
    for table in soup.find_all("table"):
        rows = table.find_all("tr")
        if len(rows) < 2:
            continue
        headers = [clean_text(c.get_text(" ", strip=True)).lower() for c in rows[0].find_all(["th", "td"])]
        if not any("startup" in h for h in headers) or not any("funding" in h for h in headers):
            continue
        for tr in rows[1:]:
            cells = [clean_text(td.get_text(" ", strip=True)) for td in tr.find_all("td")]
            if len(cells) < 4:
                continue
            name = cells[0]
            sector = cells[1] if len(cells) > 1 else ""
            amount = cells[2] if len(cells) > 2 else ""
            stage = cells[3] if len(cells) > 3 else ""
            investors_str = cells[4] if len(cells) > 4 else ""
            if not name:
                continue

            sec_blob = ""
            sec_site = None
            name_low = name.lower()
            for htext, pblob, slink in sections:
                if name_low in htext.lower():
                    sec_blob = f"{htext} {pblob}"
                    sec_site = slink
                    break
            if not sec_blob:
                matched_ps = [(ptxt, purl) for ptxt, purl in paragraphs if name_low in ptxt.lower()]
                if matched_ps:
                    sec_blob = " ".join(ptxt for ptxt, _ in matched_ps[:2])
                    sec_site = next((purl for _, purl in matched_ps if purl), None)

            city = detect_ncr_city(sec_blob)
            if not city or (cities and city not in cities):
                continue

            investors = [clean_text(x) for x in investors_str.split(",") if clean_text(x)]
            industry = detect_industry(f"{sector} {sec_blob}") or (sector or None)
            rec = StartupRecord(
                name=name,
                location=city,
                website=sec_site,
                industry=industry,
                description=sec_blob[:260] if sec_blob else None,
                fundingStage=None if stage.lower() in ("undisclosed", "-", "") else stage,
                fundingAmount=None if amount.lower() in ("undisclosed", "-", "") else amount,
                fundingDate=pub_date,
                investors=investors,
                operatingStatus="unknown",
                fundingEvents=[
                    FundingEventRecord(
                        stage=None if stage.lower() in ("undisclosed", "-", "") else stage,
                        amount=None if amount.lower() in ("undisclosed", "-", "") else amount,
                        announcedAt=pub_date,
                        investors=investors,
                        sourceUrl=url,
                        sourceName="startuptalky.com",
                    )
                ],
                sourceUrls=[url],
            )
            rec.set_field_source("location", url, "third_party")
            rec.set_field_source("funding", url, "third_party")
            out.append(rec)
    return out


def collect_startuptalky(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
    since_date: Optional[str] = None,
) -> List[StartupRecord]:
    """Collect live Indian startup funding news & daily roundups from startuptalky.com."""
    rss_url = "https://startuptalky.com/rss/"
    funding_urls = [
        "https://startuptalky.com/news/startup-funding/",
        "https://startuptalky.com/news/funding-roundup/",
        "https://startuptalky.com/tag/indian-startup-funding/",
    ]
    stat: Dict[str, Any] = {
        "source": "startuptalky",
        "url": "https://startuptalky.com/news/startup-funding/",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    candidates: Dict[str, Tuple[str, Optional[str]]] = {}
    q_lower = user_query.strip().lower()

    try:
        # 1. RSS feed
        r_rss = client.get(rss_url, follow_redirects=True, timeout=12.0)
        if r_rss.status_code == 200:
            feed = feedparser.parse(r_rss.text)
            for entry in feed.entries[:60]:
                title = clean_text(getattr(entry, "title", ""))
                link = getattr(entry, "link", "")
                pub_date = parse_date_to_iso(getattr(entry, "published", None))
                if since_date and pub_date and pub_date < since_date:
                    continue
                if link and (
                    "roundup" in link.lower()
                    or "funding" in link.lower()
                    or extract_company_name_from_headline(title)
                ):
                    candidates.setdefault(link, (title, pub_date))

        # 2. Funding & roundup hub pages
        for page_url in funding_urls:
            try:
                rp = client.get(page_url, follow_redirects=True, timeout=12.0)
                if rp.status_code != 200:
                    continue
                sp = BeautifulSoup(rp.text, "lxml")
                for a in sp.select("article a[href], a[href*='/news/']"):
                    href = (a.get("href") or "").strip()
                    if not href or href.startswith("#"):
                        continue
                    full = urljoin("https://startuptalky.com", href)
                    if "/news/" not in full or full in funding_urls:
                        continue
                    title = clean_text(a.get_text(" ", strip=True))
                    if (
                        "roundup" in full.lower()
                        or "funding" in full.lower()
                        or "raises" in full.lower()
                        or extract_company_name_from_headline(title)
                    ):
                        candidates.setdefault(full, (title, None))
            except Exception:
                continue

        items = list(candidates.items())[:70]
        stat["discovered"] = len(items)
        records: List[StartupRecord] = []

        def _process_st(item: Tuple[str, Tuple[str, Optional[str]]]) -> List[StartupRecord]:
            url, (title, pub_date) = item
            try:
                with httpx.Client(headers=DEFAULT_HEADERS, timeout=10.0, follow_redirects=True) as sc:
                    r = sc.get(url)
                    if r.status_code != 200 or len(r.text) < 300:
                        return []
                    if "roundup" in url.lower() or "roundup" in title.lower():
                        parsed_rows = _parse_startuptalky_roundup(r.text, str(r.url), cities, pub_date)
                        if parsed_rows:
                            return parsed_rows
                    rec = parse_article_html(
                        r.text,
                        url=str(r.url),
                        fallback_title=title,
                        fallback_date=pub_date,
                        target_cities=cities,
                    )
                    return [rec] if rec else []
            except Exception:
                return []

        with ThreadPoolExecutor(max_workers=8) as pool:
            for recs in pool.map(_process_st, items):
                for rec in recs:
                    if since_date and rec.fundingDate and rec.fundingDate < since_date:
                        continue
                    if q_lower and q_lower not in f"{rec.name} {rec.description or ''} {rec.industry or ''}".lower():
                        continue
                    records.append(rec)

        stat["extracted"] = len(records)
        logs.append(f"[startuptalky] scanned {stat['discovered']} articles/roundups -> {len(records)} NCR startups")
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["error"] = str(exc)
        logs.append(f"[startuptalky] error: {exc}")
        records = []

    metrics["startuptalky"] = stat
    return records
