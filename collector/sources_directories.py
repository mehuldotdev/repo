from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import csv
from datetime import datetime, timedelta, timezone
import io
import json
import re
import time
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urljoin

from bs4 import BeautifulSoup
import httpx

from models import (
    FundingEventRecord,
    JobRecord,
    StartupRecord,
    detect_ncr_city,
    normalize_company_name,
    normalize_website_url,
)
from parsers import (
    clean_text,
    detect_amount,
    detect_industry,
    detect_stage,
    parse_date_to_iso,
)


def _map_industry(raw: Optional[str]) -> Optional[str]:
    if not raw:
        return None
    detected = detect_industry(raw)
    return detected or clean_text(raw) or None


def collect_delhi_ncr_startup_map(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Source A: https://delhincrstartupmap.com/startups (respecting robots.txt Disallow: /api/)."""
    url = "https://delhincrstartupmap.com/startups"
    stat: Dict[str, Any] = {
        "source": "delhi_ncr_startup_map",
        "url": url,
        "status": "partial",
        "limitation": "robots.txt disallows /api/ (which serves paginated directory & 3,525 jobs); extracted publicly exposed SSR cards only.",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()

    try:
        resp = client.get(url, follow_redirects=True, timeout=12.0)
        if resp.status_code != 200:
            stat["status"] = "failed"
            stat["limitation"] = f"HTTP {resp.status_code}"
            stat["failed"] = 1
            metrics["delhi_ncr_startup_map"] = stat
            return records

        soup = BeautifulSoup(resp.text, "lxml")
        anchors = soup.select('a[href^="/startups/"]')
        stat["discovered"] = len(anchors)

        seen_hrefs = set()
        for a in anchors:
            href = a.get("href", "").strip()
            if not href or href in seen_hrefs:
                continue
            seen_hrefs.add(href)
            # Card container is the immediate parent wrapping the overlay <a> and content divs
            card = a.parent
            if not card:
                continue
            parts = [clean_text(x) for x in card.get_text("\n", strip=True).split("\n") if clean_text(x)]
            if len(parts) < 3:
                continue

            # Typical parts: ['UC', 'Urban Company', 'verified', 'location_on', 'Gurugram', 'HIRING', '<desc>', '<sector>', 'Stage: Private', '42 Jobs →']
            name = None
            for idx_p, p in enumerate(parts):
                if p in ("verified", "location_on", "HIRING"):
                    continue
                # Skip 1-2 char uppercase avatar badge initials like 'Z', 'P', 'UC' when followed by full name
                if len(p) <= 2 and p.isupper() and idx_p + 1 < len(parts):
                    continue
                if len(p) > 1:
                    name = p
                    break
            if not name:
                continue

            blob = " ".join(parts)
            city = detect_ncr_city(blob)
            if not city or city not in cities:
                continue
            if q_lower and q_lower not in blob.lower():
                continue

            listing_url = urljoin("https://delhincrstartupmap.com", href)
            stage_match = re.search(r"Stage:\s*([A-Za-z0-9+\-\s]+)", blob)
            stage = clean_text(stage_match.group(1)) if stage_match else detect_stage(blob)

            # Description is usually the longest non-metadata segment
            desc_candidates = [
                p
                for p in parts
                if p != name
                and len(p) > 15
                and not p.startswith("Stage:")
                and "Jobs" not in p
                and p not in ("verified", "location_on", "HIRING")
            ]
            description = desc_candidates[0] if desc_candidates else None

            sector_candidates = [
                p
                for p in parts
                if p not in (name, city, description or "", "verified", "location_on", "HIRING")
                and len(p) > 2
                and not p.startswith("Stage:")
                and "Jobs" not in p
                and len(p) <= 35
            ]
            industry = _map_industry(" ".join(sector_candidates))

            openings: List[JobRecord] = []
            jobs_match = re.search(r"(\d+)\s+Jobs", blob)
            if "HIRING" in parts or jobs_match:
                openings.append(
                    JobRecord(
                        title=f"Hiring signal listed on Delhi NCR Startup Map ({jobs_match.group(1) if jobs_match else 'active'} roles)",
                        roleType="swe",
                        classification="potential_signal",
                        location=city,
                        url=listing_url,
                        sourceUrl=listing_url,
                    )
                )

            rec = StartupRecord(
                name=name,
                location=city,
                industry=industry,
                description=description,
                fundingStage=stage,
                operatingStatus="verified_active" if "verified" in parts else "unknown",
                openings=openings,
                sourceUrls=[listing_url],
            )
            rec.set_field_source("location", listing_url, "third_party")
            if description:
                rec.set_field_source("description", listing_url, "third_party")
            records.append(rec)

        stat["extracted"] = len(records)
        logs.append(
            f"[delhi_ncr_startup_map] extracted {len(records)}/{len(anchors)} SSR startups (robots.txt disallows /api/)"
        )
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[delhi_ncr_startup_map] error: {exc}")

    metrics["delhi_ncr_startup_map"] = stat
    return records


def collect_delhi_startup_map(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Source B: https://www.delhistartupmap.com/ embedded Next.js RSC companies dataset."""
    url = "https://www.delhistartupmap.com/"
    stat: Dict[str, Any] = {
        "source": "delhi_startup_map",
        "url": url,
        "status": "completed",
        "discovered": 0,
        "extracted": 0,
        "skippedNonStartupOrNonNcr": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()

    try:
        resp = client.get(url, follow_redirects=True, timeout=15.0)
        if resp.status_code != 200:
            stat["status"] = "failed"
            stat["failed"] = 1
            stat["limitation"] = f"HTTP {resp.status_code}"
            metrics["delhi_startup_map"] = stat
            return records

        soup = BeautifulSoup(resp.text, "lxml")
        arr: List[dict] = []
        for sc in soup.find_all("script"):
            txt = sc.string or ""
            if len(txt) > 50000 and "companies" in txt:
                idx = txt.find('[1,"')
                if idx != -1:
                    inner, _ = json.JSONDecoder().raw_decode(txt[idx + 3 :])
                    arr_pos = inner.find('[{"id"')
                    if arr_pos != -1:
                        arr, _ = json.JSONDecoder().raw_decode(inner[arr_pos:])
                        break

        stat["discovered"] = len(arr)
        for item in arr:
            if item.get("type") != "startup":
                stat["skippedNonStartupOrNonNcr"] += 1
                continue

            raw_city = clean_text(item.get("city"))
            raw_addr = clean_text(item.get("address"))
            city = detect_ncr_city(f"{raw_city} {raw_addr}")
            if not city or city not in cities:
                stat["skippedNonStartupOrNonNcr"] += 1
                continue

            name = clean_text(item.get("name"))
            if not name:
                continue

            desc = clean_text(item.get("description")) or None
            if q_lower and q_lower not in f"{name} {desc or ''} {raw_city} {item.get('sector') or ''}".lower():
                continue

            website = normalize_website_url(item.get("website"))
            sector = clean_text(item.get("sector"))
            industry = _map_industry(sector)
            stage_raw = clean_text(item.get("stage"))
            stage = None if stage_raw.lower() in ("", "unknown", "n/a") else stage_raw

            last_funding = clean_text(item.get("last_funding"))
            amount = detect_amount(last_funding) if last_funding else None
            if not stage and last_funding:
                stage = detect_stage(last_funding)
            funding_date = None
            if last_funding:
                m_date = re.search(r"([A-Za-z]{3,9}\s+\d{4}|\d{4}-\d{2}-\d{2})", last_funding)
                if m_date:
                    funding_date = parse_date_to_iso(m_date.group(1))

            founders_raw = clean_text(item.get("founders"))
            founders = [clean_text(f) for f in founders_raw.split(",") if clean_text(f)] if founders_raw else []

            slug = clean_text(item.get("slug"))
            listing_url = f"https://www.delhistartupmap.com/?company={slug}" if slug else url

            funding_events: List[FundingEventRecord] = []
            if last_funding or (stage and stage.lower() != "unknown"):
                funding_events.append(
                    FundingEventRecord(
                        stage=stage,
                        amount=amount,
                        announcedAt=funding_date,
                        investors=[],
                        sourceUrl=listing_url,
                        sourceName="delhistartupmap.com",
                    )
                )

            rec = StartupRecord(
                name=name,
                location=city,
                website=website,
                industry=industry,
                description=desc,
                founders=founders,
                fundingStage=stage,
                fundingAmount=amount,
                fundingDate=funding_date,
                operatingStatus="unknown",
                fundingEvents=funding_events,
                sourceUrls=[listing_url],
            )
            rec.set_field_source("location", listing_url, "third_party")
            if website:
                rec.set_field_source("website", listing_url, "third_party")
            if founders:
                rec.set_field_source("founders", listing_url, "third_party")
            if desc:
                rec.set_field_source("description", listing_url, "third_party")
            records.append(rec)

        stat["extracted"] = len(records)
        logs.append(
            f"[delhi_startup_map] examined {len(arr)} records -> extracted {len(records)} NCR startups"
        )
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[delhi_startup_map] error: {exc}")

    metrics["delhi_startup_map"] = stat
    return records


def collect_yc_directory(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Complete Y Combinator public directory (no arbitrary 35/80 record limit)."""
    url = "https://yc-oss.github.io/api/companies/all.json"
    stat: Dict[str, Any] = {
        "source": "yc_directory",
        "url": url,
        "status": "completed",
        "totalDatasetExamined": 0,
        "ncrCompaniesIdentified": 0,
        "activeCount": 0,
        "inactiveCount": 0,
        "unknownCount": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()

    try:
        resp = client.get(url, timeout=20.0)
        if resp.status_code != 200:
            stat["status"] = "failed"
            stat["failed"] = 1
            stat["limitation"] = f"HTTP {resp.status_code}"
            metrics["yc_directory"] = stat
            return records

        all_companies = resp.json()
        stat["totalDatasetExamined"] = len(all_companies)

        for item in all_companies:
            loc_str = item.get("all_locations") or ""
            city = detect_ncr_city(loc_str)
            if not city or city not in cities:
                continue

            name = clean_text(item.get("name"))
            if not name:
                continue

            one_liner = clean_text(item.get("one_liner"))
            long_desc = clean_text(item.get("long_description"))
            desc = one_liner or (long_desc[:320] if long_desc else None)
            if q_lower and q_lower not in f"{name} {desc or ''} {loc_str}".lower():
                continue

            raw_status = clean_text(item.get("status")).lower()
            if raw_status == "active":
                op_status = "verified_active"
                stat["activeCount"] += 1
            elif raw_status in ("inactive", "dead"):
                op_status = "inactive"
                stat["inactiveCount"] += 1
            else:
                op_status = "unknown"
                stat["unknownCount"] += 1

            website = normalize_website_url(item.get("website"))
            yc_url = item.get("url") or "https://www.ycombinator.com/companies"
            ind_raw = f"{item.get('industry') or ''} {item.get('subindustry') or ''} {' '.join(item.get('industries') or [])}"
            industry = _map_industry(ind_raw)
            stage = clean_text(item.get("stage")) or "Accelerator"

            openings: List[JobRecord] = []
            if item.get("isHiring") is True:
                openings.append(
                    JobRecord(
                        title="YC profile indicates active hiring (check profile/careers)",
                        roleType="swe",
                        classification="potential_signal",
                        location=city,
                        url=yc_url,
                        sourceUrl=yc_url,
                    )
                )

            rec = StartupRecord(
                name=name,
                location=city,
                website=website,
                industry=industry,
                description=desc,
                fundingStage=stage,
                investors=["Y Combinator"],
                operatingStatus=op_status,
                openings=openings,
                fundingEvents=[
                    FundingEventRecord(
                        stage=stage,
                        investors=["Y Combinator"],
                        sourceUrl=yc_url,
                        sourceName="ycombinator.com",
                    )
                ],
                sourceUrls=[yc_url],
            )
            rec.set_field_source("location", yc_url, "third_party")
            if website:
                rec.set_field_source("website", yc_url, "third_party")
            if desc:
                rec.set_field_source("description", yc_url, "third_party")
            records.append(rec)

        stat["ncrCompaniesIdentified"] = len(records)
        logs.append(
            f"[yc_directory] examined {stat['totalDatasetExamined']} YC companies -> {len(records)} NCR "
            f"({stat['activeCount']} active, {stat['inactiveCount']} inactive, {stat['unknownCount']} unknown)"
        )
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[yc_directory] error: {exc}")

    metrics["yc_directory"] = stat
    return records


def collect_mantis(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Mantis Delhi NCR funded startups: https://mantisai.in/funded-startups-india/delhi-ncr."""
    url = "https://mantisai.in/funded-startups-india/delhi-ncr"
    stat: Dict[str, Any] = {
        "source": "mantis",
        "url": url,
        "status": "partial",
        "limitation": "Founders are behind Mantis /login and are left empty unless discovered from official websites.",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()

    try:
        resp = client.get(url, follow_redirects=True, timeout=15.0)
        if resp.status_code != 200:
            stat["status"] = "failed"
            stat["failed"] = 1
            stat["limitation"] = f"HTTP {resp.status_code}"
            metrics["mantis"] = stat
            return records

        soup = BeautifulSoup(resp.text, "lxml")
        cards: List[Any] = []
        for el in soup.find_all(["div", "article", "li"]):
            t = el.get_text(" | ", strip=True)
            if "Unlock founders" in t and len(t) < 650 and not any(el in c.descendants for c in cards):
                cards.append(el)

        stat["discovered"] = len(cards)
        for c in cards:
            parts = [clean_text(x) for x in c.get_text("\n", strip=True).split("\n") if clean_text(x)]
            blob = " ".join(parts)
            city = detect_ncr_city(blob)
            if not city or city not in cities:
                continue
            if q_lower and q_lower not in blob.lower():
                continue

            # Stop scanning for company domain before the 'via <publisher_domain>' attribution segment
            via_idx = parts.index("via") if "via" in parts else len(parts)
            domain_idx = -1
            website = None
            for i, p in enumerate(parts[:via_idx]):
                if (
                    re.match(r"^[a-z0-9][a-z0-9\-]+\.[a-z]{2,}(?:\.[a-z]{2,})?$", p.lower())
                    and "mantis" not in p.lower()
                ):
                    website = normalize_website_url(p)
                    if website:
                        domain_idx = i
                        break

            # Company name sits directly before the domain token (or before the city token)
            name = None
            if domain_idx > 0:
                name = parts[domain_idx - 1]
            else:
                for i, p in enumerate(parts[:via_idx]):
                    if detect_ncr_city(p) and i > 0:
                        name = parts[i - 1]
                        break
            if not name or len(name) < 2 or name.lower() in ("via", "investors:", "raised"):
                continue

            # Funding stage, sector, date, amount, investors
            stage = None
            for p in parts[:4]:
                if p.lower() != "stage not stated" and detect_stage(p):
                    stage = detect_stage(p)
                    break

            date_val = None
            for p in parts:
                if re.search(r"\b20\d{2}\b", p):
                    parsed_d = parse_date_to_iso(p)
                    if parsed_d:
                        date_val = parsed_d
                        break

            amount = None
            for p in reversed(parts):
                amt = detect_amount(p)
                if amt:
                    amount = amt
                    break

            investors: List[str] = []
            if "Investors:" in parts:
                inv_idx = parts.index("Investors:")
                if inv_idx + 1 < len(parts):
                    inv_raw = parts[inv_idx + 1]
                    investors = [
                        clean_text(x)
                        for x in inv_raw.split(",")
                        if clean_text(x) and not clean_text(x).startswith("+")
                    ]

            # Article source link
            article_url = None
            for a in c.find_all("a", href=True):
                href = a["href"].strip()
                if href.startswith("http") and "mantisai.in" not in href:
                    article_url = href
                    break
            source_urls = [u for u in (article_url, url) if u]

            # Description: segment after date before Investors:
            desc = None
            for p in parts:
                if (
                    p != name
                    and len(p) > 20
                    and "Investors" not in p
                    and "Unlock founders" not in p
                    and not detect_amount(p)
                    and not parse_date_to_iso(p)
                    and not detect_ncr_city(p)
                ):
                    desc = p
                    break

            sector = None
            for p in parts[:5]:
                if p not in (name, "Raised this month", "Stage not stated") and not detect_stage(p) and len(p) > 2:
                    sector = _map_industry(p)
                    if sector:
                        break

            rec = StartupRecord(
                name=name,
                location=city,
                website=website,
                industry=sector,
                description=desc,
                fundingStage=stage,
                fundingAmount=amount,
                fundingDate=date_val,
                investors=investors,
                operatingStatus="unknown",
                fundingEvents=[
                    FundingEventRecord(
                        stage=stage,
                        amount=amount,
                        announcedAt=date_val,
                        investors=investors,
                        sourceUrl=article_url or url,
                        sourceName="mantisai.in",
                    )
                ],
                sourceUrls=source_urls,
            )
            rec.set_field_source("location", url, "third_party")
            if website:
                rec.set_field_source("website", url, "third_party")
            if stage or amount:
                rec.set_field_source("funding", article_url or url, "third_party")
            records.append(rec)

        stat["extracted"] = len(records)
        logs.append(f"[mantis] discovered {len(cards)} cards -> extracted {len(records)} NCR startups")
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[mantis] error: {exc}")

    metrics["mantis"] = stat
    return records


def collect_fundingwatcher(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """FundingWatcher public India table: https://fundingwatcher.com/startups/country/india/."""
    url = "https://fundingwatcher.com/startups/country/india/"
    stat: Dict[str, Any] = {
        "source": "fundingwatcher",
        "url": url,
        "status": "partial",
        "limitation": "Bulk CSV downloads on FundingWatcher are paid ($29+); extracted free public India table rows only.",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()

    try:
        resp = client.get(url, follow_redirects=True, timeout=12.0)
        if resp.status_code != 200:
            stat["status"] = "failed"
            stat["failed"] = 1
            stat["limitation"] = f"HTTP {resp.status_code}"
            metrics["fundingwatcher"] = stat
            return records

        soup = BeautifulSoup(resp.text, "lxml")
        rows = soup.find_all("tr")
        stat["discovered"] = max(0, len(rows) - 1)

        for tr in rows[1:]:
            cells = [clean_text(td.get_text(" ", strip=True)) for td in tr.find_all("td")]
            if len(cells) < 9:
                continue
            # ['Company', 'What they do', 'Sector', 'City', 'Last round', 'Amount', 'Date', 'Total raised', 'Investors', ...]
            name, desc, sector, raw_city, stage, amount, date_str, _total, investors_str = cells[:9]
            city = detect_ncr_city(raw_city)
            if not city or city not in cities:
                continue
            if not name:
                continue
            if q_lower and q_lower not in f"{name} {desc} {sector} {investors_str}".lower():
                continue

            investors = [clean_text(x) for x in investors_str.split(",") if clean_text(x)]
            parsed_date = parse_date_to_iso(date_str)
            rec = StartupRecord(
                name=name,
                location=city,
                industry=_map_industry(sector),
                description=desc or None,
                fundingStage=stage or None,
                fundingAmount=amount or None,
                fundingDate=parsed_date,
                investors=investors,
                operatingStatus="unknown",
                fundingEvents=[
                    FundingEventRecord(
                        stage=stage or None,
                        amount=amount or None,
                        announcedAt=parsed_date,
                        investors=investors,
                        sourceUrl=url,
                        sourceName="fundingwatcher.com",
                    )
                ],
                sourceUrls=[url],
            )
            rec.set_field_source("location", url, "third_party")
            if desc:
                rec.set_field_source("description", url, "third_party")
            if stage or amount:
                rec.set_field_source("funding", url, "third_party")
            records.append(rec)

        stat["extracted"] = len(records)
        logs.append(f"[fundingwatcher] scanned {stat['discovered']} India rows -> {len(records)} NCR startups")
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[fundingwatcher] error: {exc}")

    metrics["fundingwatcher"] = stat
    return records


def probe_restricted_sources(
    client: httpx.Client,
    logs: List[str],
    metrics: Dict[str, Any],
) -> None:
    """Verify & record exact access restrictions for non-bulk / login-gated sources without bypassing them."""
    restricted = [
        (
            "mca_data_gov_in",
            "https://www.data.gov.in/catalog/company-master-data",
            "Requires OGD login / API key subscription ('Please Login to Subscribe') for bulk dataset download.",
        ),
        (
            "iitm_crest",
            "https://doms.iitm.ac.in/crest/index.php/data/",
            "Provides aggregate summary previews only; full dataset requires academic email request or commercial ynos.in trial.",
        ),
        (
            "iitd_fitt",
            "https://fitt-iitd.in/web/currentstartups",
            "Public portal pages expose navigation only; startup directory sits behind Accubate login (accubate.fitt-iitd.in).",
        ),
    ]
    for key, url, reason in restricted:
        try:
            r = client.get(url, follow_redirects=True, timeout=8.0)
            metrics[key] = {
                "source": key,
                "url": url,
                "status": "inaccessible_for_bulk",
                "httpStatus": r.status_code,
                "limitation": reason,
            }
            logs.append(f"[{key}] verified restriction (HTTP {r.status_code}): {reason}")
        except Exception as exc:
            metrics[key] = {
                "source": key,
                "url": url,
                "status": "failed",
                "limitation": f"{reason} (probe error: {exc})",
            }


def collect_delhi_tech_map_vercel(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Source C: https://delhincr-map.vercel.app/ CC-BY-4.0 Open Data CSVs."""
    org_url = "https://delhincr-map.vercel.app/data/organizations.csv"
    src_url = "https://delhincr-map.vercel.app/data/sources.csv"
    stat: Dict[str, Any] = {
        "source": "delhi_tech_map_vercel",
        "url": "https://delhincr-map.vercel.app/",
        "status": "completed",
        "available": 0,
        "extracted": 0,
        "excludedNonCompany": 0,
        "excludedNonNcr": 0,
        "excludedByQuery": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = user_query.strip().lower()

    try:
        r_org = client.get(org_url, follow_redirects=True, timeout=15.0)
        if r_org.status_code != 200:
            stat["status"] = "failed"
            stat["failed"] = 1
            metrics["delhi_tech_map_vercel"] = stat
            return records

        sources_by_slug: Dict[str, List[str]] = {}
        try:
            r_src = client.get(src_url, follow_redirects=True, timeout=15.0)
            if r_src.status_code == 200:
                for row in csv.DictReader(io.StringIO(r_src.text)):
                    slug = clean_text(row.get("slug"))
                    u = clean_text(row.get("url"))
                    if slug and u.startswith("http"):
                        sources_by_slug.setdefault(slug, [])
                        if u not in sources_by_slug[slug]:
                            sources_by_slug[slug].append(u)
        except Exception:
            pass

        rows = list(csv.DictReader(io.StringIO(r_org.text)))
        stat["available"] = len(rows)

        for row in rows:
            if clean_text(row.get("kind")) != "company":
                stat["excludedNonCompany"] += 1
                continue

            raw_city = clean_text(row.get("municipality"))
            raw_addr = clean_text(row.get("address"))
            city = detect_ncr_city(f"{raw_city} {raw_addr}")
            if not city or city not in cities:
                stat["excludedNonNcr"] += 1
                continue

            name = clean_text(row.get("name"))
            if not name:
                continue

            sectors = clean_text(row.get("sectors")).replace("-", " ")
            funding_note = clean_text(row.get("funding_note"))
            if q_lower and q_lower not in f"{name} {sectors} {funding_note} {raw_city}".lower():
                stat["excludedByQuery"] += 1
                continue

            slug = clean_text(row.get("slug"))
            profile_url = clean_text(row.get("profile_url")) or f"https://delhincr-map.vercel.app/c/{slug}"
            website = normalize_website_url(row.get("website"))
            industry = _map_industry(sectors)
            raw_status = clean_text(row.get("status")).lower()
            op_status = (
                "verified_active"
                if raw_status == "active"
                else ("inactive" if raw_status in ("acquired", "closed", "inactive") else "unknown")
            )

            stage = detect_stage(funding_note) if funding_note else None
            amount = detect_amount(funding_note) if funding_note else None
            extra_sources = sources_by_slug.get(slug, [])
            all_sources = [profile_url] + [u for u in extra_sources if u != profile_url]

            funding_events: List[FundingEventRecord] = []
            if funding_note or stage or amount:
                funding_events.append(
                    FundingEventRecord(
                        stage=stage,
                        amount=amount,
                        sourceUrl=extra_sources[0] if extra_sources else profile_url,
                        sourceName="delhincr-map.vercel.app",
                    )
                )

            rec = StartupRecord(
                name=name,
                location=city,
                website=website,
                industry=industry,
                fundingStage=stage,
                fundingAmount=amount,
                operatingStatus=op_status,
                fundingEvents=funding_events,
                sourceUrls=all_sources,
            )
            rec.set_field_source("location", profile_url, "third_party")
            if website:
                rec.set_field_source("website", profile_url, "third_party")
            records.append(rec)

        stat["extracted"] = len(records)
        logs.append(
            f"[delhi_tech_map_vercel] {stat['available']} rows -> {len(records)} NCR companies "
            f"(excluded: {stat['excludedNonCompany']} non-company, {stat['excludedNonNcr']} non-NCR)"
        )
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[delhi_tech_map_vercel] error: {exc}")

    metrics["delhi_tech_map_vercel"] = stat
    return records


def collect_indian_startup_map(
    client: httpx.Client,
    cities: List[str],
    user_query: str,
    logs: List[str],
    metrics: Dict[str, Any],
    detail_limit: int = 200,
) -> List[StartupRecord]:
    """Source D: https://indianstartupmap.com/ public NCR pages (respects robots.txt Disallow: /api/ and /company/preview)."""
    stat: Dict[str, Any] = {
        "source": "indian_startup_map",
        "url": "https://indianstartupmap.com/",
        "status": "partial",
        "limitation": "robots.txt disallows /api/ (453,192 total India register); extracted all NCR companies publicly exposed across permitted city, funded, combo, and pincode HTML pages.",
        "indexPagesChecked": 0,
        "indexPagesFailed": 0,
        "availableOnIndexPages": 0,
        "extracted": 0,
        "excludedNonNcr": 0,
        "excludedByQuery": 0,
        "detailPagesEnriched": 0,
    }
    records_by_slug: Dict[str, StartupRecord] = {}
    q_lower = user_query.strip().lower()

    # Build list of permitted NCR index URLs from city/funded pages + sitemaps
    index_urls: List[str] = [
        "https://indianstartupmap.com/cities/delhi",
        "https://indianstartupmap.com/cities/gurugram",
        "https://indianstartupmap.com/cities/noida",
        "https://indianstartupmap.com/cities/faridabad",
        "https://indianstartupmap.com/funded/delhi",
        "https://indianstartupmap.com/funded/gurugram",
        "https://indianstartupmap.com/funded/noida",
        "https://indianstartupmap.com/funded/faridabad",
    ]
    try:
        r_combos = client.get("https://indianstartupmap.com/sitemap-combos.xml", timeout=12.0)
        for loc in re.findall(r"<loc>(.*?)</loc>", r_combos.text):
            if any(
                k in loc.lower()
                for k in ("/cities/delhi/", "/cities/gurugram/", "/cities/noida/", "/cities/faridabad/")
            ):
                index_urls.append(loc)
    except Exception:
        pass

    try:
        r_pins = client.get("https://indianstartupmap.com/sitemap-pincodes.xml", timeout=12.0)
        for loc in re.findall(r"<loc>(.*?)</loc>", r_pins.text):
            if re.search(r"/(110\d{3}|121\d{3}|122\d{3}|2013\d{2})$", loc):
                index_urls.append(loc)
    except Exception:
        pass

    index_urls = list(dict.fromkeys(index_urls))

    def _fetch_index_page(u: str) -> Tuple[str, Optional[str]]:
        try:
            with httpx.Client(headers={"User-Agent": "Mozilla/5.0"}, timeout=10.0) as c:
                r = c.get(u, follow_redirects=True)
                return (u, r.text) if r.status_code == 200 else (u, None)
        except Exception:
            return u, None

    page_results: List[Tuple[str, Optional[str]]] = []
    with ThreadPoolExecutor(max_workers=14) as pool:
        for res in pool.map(_fetch_index_page, index_urls):
            page_results.append(res)

    seen_raw_slugs = set()
    for page_url, html in page_results:
        if not html:
            stat["indexPagesFailed"] += 1
            continue
        stat["indexPagesChecked"] += 1
        soup = BeautifulSoup(html, "lxml")

        for a in soup.find_all("a", href=True):
            href = a["href"].strip()
            if not href.startswith("/company/") or "/company/preview" in href:
                continue
            slug = href.split("/company/")[-1].strip("/")
            if not slug or slug in seen_raw_slugs:
                continue
            seen_raw_slugs.add(slug)

            card = a.parent.parent if a.parent and a.parent.parent else a.parent
            if not card:
                continue
            parts = [clean_text(x) for x in card.get_text("\n", strip=True).split("\n") if clean_text(x)]
            if len(parts) < 2:
                continue

            # Typical card: ['DPIIT', 'SENSORISE DIGITAL SERVICES PRIVATE LIMITED', 'Delhi, Delhi · est 2015', 'IT Services', 'EarlyTraction', '6/6']
            name = None
            loc_line = ""
            sector_line = ""
            stage_line = ""
            for p in parts:
                if p in ("DPIIT", "Seed Fund") or re.match(r"^\d+/\d+$", p):
                    continue
                if not name:
                    name = p
                elif "·" in p or "," in p and not loc_line:
                    loc_line = p
                elif not sector_line:
                    sector_line = p
                elif not stage_line:
                    stage_line = p

            if not name or len(name) < 2:
                continue

            city = detect_ncr_city(loc_line)
            if not city or city not in cities:
                stat["excludedNonNcr"] += 1
                continue

            if q_lower and q_lower not in f"{name} {sector_line} {loc_line}".lower():
                stat["excludedByQuery"] += 1
                continue

            listing_url = f"https://indianstartupmap.com/company/{slug}"
            industry = _map_industry(sector_line) if sector_line else None
            stage = stage_line if stage_line and stage_line.lower() not in ("unknown", "unverified") else None

            rec = StartupRecord(
                name=name,
                location=city,
                industry=industry,
                fundingStage=stage,
                operatingStatus="unknown",
                sourceUrls=[listing_url],
            )
            rec.set_field_source("location", listing_url, "third_party")
            if industry:
                rec.set_field_source("industry", listing_url, "third_party")
            records_by_slug[slug] = rec

    stat["availableOnIndexPages"] = len(seen_raw_slugs)
    stat["extracted"] = len(records_by_slug)

    # Optionally fetch a batch of /company/<slug> detail pages to extract CIN and official website
    if detail_limit > 0 and records_by_slug:
        detail_slugs = list(records_by_slug.keys())[:detail_limit]

        def _fetch_detail(slug: str) -> Tuple[str, Optional[str], Optional[str], Optional[str]]:
            u = f"https://indianstartupmap.com/company/{slug}"
            try:
                with httpx.Client(headers={"User-Agent": "Mozilla/5.0"}, timeout=8.0) as c:
                    r = c.get(u, follow_redirects=True)
                    if r.status_code != 200:
                        return slug, None, None, None
                    cins = re.findall(r"\b([UL]\d{5}[A-Z]{2}\d{4}[A-Z]{3}\d{6})\b", r.text)
                    cin_val = cins[0] if cins else None
                    s = BeautifulSoup(r.text, "lxml")
                    web_val = None
                    for a in s.find_all("a", href=True):
                        txt = clean_text(a.get_text(" ", strip=True)).lower()
                        href = a["href"].strip()
                        if txt.startswith("visit ") and href.startswith("http"):
                            web_val = normalize_website_url(href)
                            break
                    # Check if address confirms Greater Noida specifically
                    addr_city = detect_ncr_city(s.get_text(" ", strip=True)[:2500])
                    return slug, cin_val, web_val, addr_city
            except Exception:
                return slug, None, None, None

        with ThreadPoolExecutor(max_workers=12) as pool:
            for slug, cin_val, web_val, addr_city in pool.map(_fetch_detail, detail_slugs):
                rec = records_by_slug.get(slug)
                if not rec:
                    continue
                u = f"https://indianstartupmap.com/company/{slug}"
                if cin_val:
                    rec.cin = cin_val
                    rec.set_field_source("cin", u, "third_party")
                if web_val:
                    rec.website = web_val
                    rec.set_field_source("website", u, "third_party")
                if addr_city and addr_city == "Greater Noida" and "Greater Noida" in cities:
                    rec.location = "Greater Noida"
                if cin_val or web_val:
                    stat["detailPagesEnriched"] += 1

    logs.append(
        f"[indian_startup_map] checked {stat['indexPagesChecked']} NCR pages -> "
        f"{stat['availableOnIndexPages']} unique slugs -> {stat['extracted']} NCR companies "
        f"(excluded {stat['excludedNonNcr']} non-NCR e.g. Ghaziabad; enriched {stat['detailPagesEnriched']} detail pages)"
    )
    metrics["indian_startup_map"] = stat
    return list(records_by_slug.values())


def _infer_devsunite_role_type(title: str, exp: str) -> str:
    lower = title.lower()
    if "intern" in lower or "internship" in lower:
        return "internship"
    if "full stack" in lower or "fullstack" in lower or "full-stack" in lower:
        return "fullstack"
    if "frontend" in lower or "front-end" in lower or "react" in lower or "ui/ux" in lower or "ux ui" in lower:
        return "frontend"
    if "backend" in lower or "back-end" in lower or "node.js" in lower:
        return "backend"
    if any(k in lower for k in ("ai", "ml", "machine learning", "data", "computer vision", "quant")):
        return "ai_ml"
    if "0-1" in exp or "0-2" in exp or "fresher" in lower:
        return "fresher"
    return "swe"


def collect_devsunite(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect Delhi NCR startups and their active tech job openings from DevsUnite."""
    source_url = "https://devsunite.com/jobs-in-delhi-ncr.md"
    stat: Dict[str, Any] = {
        "source": "devsunite",
        "status": "ok",
        "discovered": 0,
        "errors": 0,
        "url": source_url,
    }
    records_by_norm: Dict[str, StartupRecord] = {}
    q = query.strip().lower()
    line_re = re.compile(
        r"^- \[(.+) at ([^\]\n]+?)\]\((https://devsunite\.com/jobs/[^\)]+)\) - (.+?)(?:, posted (\d{4}-\d{2}-\d{2}))?$"
    )

    try:
        resp = client.get(source_url, timeout=15.0, follow_redirects=True)
        resp.raise_for_status()
        lines = resp.text.splitlines()
        parsed_jobs = 0

        for line in lines:
            m = line_re.match(line.strip())
            if not m:
                continue

            title = clean_text(m.group(1))
            company = clean_text(m.group(2))
            job_url = m.group(3).strip()
            meta = clean_text(m.group(4))
            posted_date = m.group(5)

            if not title or not company:
                continue

            meta_lower = meta.lower()
            if any(bad in meta_lower for bad in ("canada", "ontario", "united states", "united kingdom")):
                continue

            city = detect_ncr_city(meta)
            if not city or (cities and city not in cities):
                continue

            if q and q not in title.lower() and q not in company.lower() and q not in meta_lower:
                continue

            parsed_jobs += 1
            norm = normalize_company_name(company)
            if not norm:
                continue

            job = JobRecord(
                title=title,
                roleType=_infer_devsunite_role_type(title, meta),
                sourceUrl=source_url,
                classification="verified_active",
                location=city,
                url=job_url,
                postedDate=posted_date,
            )

            if norm in records_by_norm:
                rec = records_by_norm[norm]
                if not any(j.url == job.url for j in rec.openings):
                    rec.openings.append(job)
            else:
                records_by_norm[norm] = StartupRecord(
                    name=company,
                    location=city,
                    industry=(
                        "AI & SaaS"
                        if _infer_devsunite_role_type(title, meta) == "ai_ml"
                        else (detect_industry(title) or "Software & Tech")
                    ),
                    careersUrl="https://devsunite.com/jobs-in-delhi-ncr",
                    operatingStatus="verified_active",
                    openings=[job],
                    sourceUrls=[source_url, job_url],
                )

        stat["discovered"] = len(records_by_norm)
        logs.append(
            f"[devsunite] parsed {parsed_jobs} NCR jobs -> {len(records_by_norm)} startups"
        )
    except Exception as exc:
        stat["status"] = "error"
        stat["errors"] = 1
        stat["error"] = str(exc)
        logs.append(f"[devsunite] error: {exc}")

    metrics["devsunite"] = stat
    return list(records_by_norm.values())


def collect_growthlist(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect Delhi NCR recently funded startups from Growth List public table."""
    url = "https://growthlist.co/delhi-ncr-startups/"
    stat: Dict[str, Any] = {
        "source": "growthlist",
        "url": url,
        "status": "partial",
        "limitation": "Full CSV downloads on Growth List require a paid plan; extracted free public 100-row Delhi NCR table.",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    records: List[StartupRecord] = []
    q_lower = query.strip().lower()
    default_city = "Delhi" if (not cities or "Delhi" in cities) else cities[0]

    try:
        resp = client.get(url, follow_redirects=True, timeout=15.0)
        if resp.status_code != 200:
            stat["status"] = "failed"
            stat["failed"] = 1
            stat["limitation"] = f"HTTP {resp.status_code}"
            metrics["growthlist"] = stat
            return records

        soup = BeautifulSoup(resp.text, "lxml")
        table = soup.find("table")
        rows = table.find_all("tr") if table else []
        stat["discovered"] = max(0, len(rows) - 1)

        for tr in rows[1:]:
            cells = [clean_text(td.get_text(" ", strip=True)) for td in tr.find_all("td")]
            if len(cells) < 7:
                continue
            # ['Name', 'URL', 'Industry', 'Country', 'Funding Date', 'Funding Amount (in USD)', 'Funding Type']
            name, raw_url, raw_industry, _country, date_str, amount_str, stage = cells[:7]
            if not name:
                continue
            if q_lower and q_lower not in f"{name} {raw_industry} {stage}".lower():
                continue

            city = detect_ncr_city(f"{name} {raw_industry}") or default_city
            if cities and city not in cities:
                continue

            website = normalize_website_url(raw_url)
            industry = _map_industry(raw_industry)
            parsed_date = parse_date_to_iso(date_str)
            amount = f"${amount_str}" if amount_str and not amount_str.startswith("$") else (amount_str or None)

            rec = StartupRecord(
                name=name,
                location=city,
                website=website,
                industry=industry,
                description=raw_industry or None,
                fundingStage=stage or None,
                fundingAmount=amount,
                fundingDate=parsed_date,
                operatingStatus="unknown",
                fundingEvents=[
                    FundingEventRecord(
                        stage=stage or None,
                        amount=amount,
                        announcedAt=parsed_date,
                        investors=[],
                        sourceUrl=url,
                        sourceName="growthlist.co",
                    )
                ],
                sourceUrls=[url],
            )
            rec.set_field_source("location", url, "third_party")
            if website:
                rec.set_field_source("website", url, "third_party")
            if stage or amount or parsed_date:
                rec.set_field_source("funding", url, "third_party")
            records.append(rec)

        stat["extracted"] = len(records)
        logs.append(f"[growthlist] scanned {stat['discovered']} Delhi NCR rows -> {len(records)} startups")
    except Exception as exc:
        stat["status"] = "failed"
        stat["failed"] = 1
        stat["limitation"] = str(exc)
        logs.append(f"[growthlist] error: {exc}")

    metrics["growthlist"] = stat
    return records


def collect_useastra(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect live Delhi NCR hiring tech companies from useastra.in."""
    city_slugs = {
        "Delhi": "delhi",
        "Gurugram": "gurugram",
        "Noida": "noida",
    }
    target_cities = [c for c in cities if c in city_slugs] if cities else ["Delhi", "Gurugram", "Noida"]
    stat: Dict[str, Any] = {
        "source": "useastra",
        "url": "https://useastra.in/jobs/companies/gurugram",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    records_by_norm: Dict[str, StartupRecord] = {}
    q_lower = query.strip().lower()
    today_iso = datetime.now(timezone.utc).date().isoformat()
    tech_tag_re = re.compile(
        r"\b(engineering|ai/ml|ai|ml|data|database|software|tech|it|cloud|devops|cyber|product|qa|mobile|web)\b",
        re.IGNORECASE,
    )

    for city in target_cities:
        slug = city_slugs[city]
        page_url = f"https://useastra.in/jobs/companies/{slug}"
        try:
            resp = client.get(page_url, follow_redirects=True, timeout=12.0)
            if resp.status_code != 200:
                stat["failed"] += 1
                continue
            soup = BeautifulSoup(resp.text, "lxml")
            cards = soup.select("a[href*='/jobs/company/']")
            stat["discovered"] += len(cards)

            for a in cards:
                href = (a.get("href") or "").strip()
                job_page_url = urljoin("https://useastra.in", href)
                parts = [
                    clean_text(el.get_text(" ", strip=True))
                    for el in a.find_all(["div", "span", "p", "h2", "h3"])
                    if clean_text(el.get_text(" ", strip=True))
                ]
                # Last 3 leaf parts on card: [companyName, categories, counts]
                if len(parts) < 3 or "job" not in parts[-1].lower():
                    continue
                counts_text = parts[-1]
                categories_text = parts[-2]
                company_name = parts[-3]
                if not company_name or len(company_name) > 80:
                    continue
                if not tech_tag_re.search(categories_text):
                    continue
                if q_lower and q_lower not in f"{company_name} {categories_text} {counts_text}".lower():
                    continue

                norm = normalize_company_name(company_name)
                if not norm:
                    continue

                role_type = (
                    "fresher"
                    if "fresher" in counts_text.lower()
                    else ("internship" if "internship" in counts_text.lower() else "swe")
                )
                industry = (
                    "AI & SaaS"
                    if any(k in categories_text.lower() for k in ("ai", "ml", "data", "database"))
                    else "Software & Tech"
                )
                job = JobRecord(
                    title=f"Hiring ({counts_text}) — {categories_text}",
                    roleType=role_type,
                    sourceUrl=page_url,
                    classification="verified_active",
                    location=city,
                    url=job_page_url,
                    postedDate=today_iso,
                )

                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company_name,
                        location=city,
                        industry=industry,
                        description=f"Active NCR tech hiring on Astra: {categories_text} ({counts_text})",
                        careersUrl=job_page_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[page_url, job_page_url],
                    )
                    rec.set_field_source("location", page_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[useastra:{city}] error: {exc}")

    stat["extracted"] = len(records_by_norm)
    logs.append(f"[useastra] scanned {stat['discovered']} NCR company cards -> {len(records_by_norm)} tech companies")
    metrics["useastra"] = stat
    return list(records_by_norm.values())


def collect_linkedin_jobs(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect live Delhi NCR tech/intern job listings from LinkedIn's public guest jobs endpoint."""
    endpoint = "https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search"
    stat: Dict[str, Any] = {
        "source": "linkedin_jobs",
        "url": "https://www.linkedin.com/jobs/search/?location=Delhi%20NCR%2C%20India",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    if query.strip():
        search_terms = [clean_text(t) for t in query.split(",") if clean_text(t)][:5]
    else:
        search_terms = ["backend intern", "software intern", "ai intern", "software developer intern"]
    records_by_norm: Dict[str, StartupRecord] = {}
    seen_urls: set[str] = set()
    today_iso = datetime.now(timezone.utc).date().isoformat()

    for idx, term in enumerate(search_terms):
        if idx > 0:
            time.sleep(3.0)
        try:
            params = {
                "keywords": term,
                "location": "Delhi NCR, India",
                "f_TPR": "r604800",
                "sortBy": "DD",
                "start": "0",
            }
            resp = client.get(endpoint, params=params, timeout=12.0, follow_redirects=True)
            if resp.status_code == 429:
                time.sleep(5.0)
                resp = client.get(endpoint, params=params, timeout=12.0, follow_redirects=True)
            if resp.status_code != 200:
                stat["failed"] += 1
                logs.append(f"[linkedin_jobs] '{term}' returned HTTP {resp.status_code}")
                continue

            soup = BeautifulSoup(resp.text, "lxml")
            cards = soup.select("li")
            stat["discovered"] += len(cards)

            for li in cards:
                t_el = li.select_one(".base-search-card__title")
                c_el = li.select_one(".base-search-card__subtitle")
                l_el = li.select_one(".job-search-card__location")
                d_el = li.select_one("time")
                a_el = li.select_one("a.base-card__full-link, a[href*='/jobs/view/']")

                title = clean_text(t_el.get_text(" ", strip=True)) if t_el else ""
                company = clean_text(c_el.get_text(" ", strip=True)) if c_el else ""
                raw_loc = clean_text(l_el.get_text(" ", strip=True)) if l_el else ""
                posted_date = parse_date_to_iso(d_el.get("datetime")) if d_el and d_el.get("datetime") else today_iso
                raw_href = (a_el.get("href") or "").strip() if a_el else ""
                job_url = raw_href.split("?")[0] if raw_href else ""

                if not title or not company or not job_url:
                    continue
                if job_url in seen_urls:
                    continue

                city = detect_ncr_city(raw_loc)
                if not city and "ncr" in raw_loc.lower():
                    city = "Delhi" if (not cities or "Delhi" in cities) else cities[0]
                if not city or (cities and city not in cities):
                    continue

                seen_urls.add(job_url)
                norm = normalize_company_name(company)
                if not norm:
                    continue

                lower_t = title.lower()
                if any(k in lower_t for k in ("backend", "back-end", "node.js", "django", "golang", "fastapi")):
                    role_type = "backend"
                elif any(k in lower_t for k in ("full stack", "fullstack", "full-stack")):
                    role_type = "fullstack"
                elif any(k in lower_t for k in ("frontend", "front-end", "react", "next.js")):
                    role_type = "frontend"
                elif any(k in lower_t for k in ("ai", "ml", "machine learning", "vision", "data")):
                    role_type = "ai_ml"
                elif "intern" in lower_t:
                    role_type = "internship"
                else:
                    role_type = "fresher"

                industry = "AI & SaaS" if role_type == "ai_ml" else (detect_industry(title) or "Software & Tech")
                job = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=stat["url"],
                    classification="verified_active",
                    location=city,
                    url=job_url,
                    postedDate=posted_date,
                )

                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company,
                        location=city,
                        industry=industry,
                        description=f"Live LinkedIn NCR job posting: {title} ({raw_loc})",
                        careersUrl=job_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[stat["url"], job_url],
                    )
                    rec.set_field_source("location", job_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[linkedin_jobs:{term}] error: {exc}")

    stat["extracted"] = len(records_by_norm)
    logs.append(f"[linkedin_jobs] scanned {stat['discovered']} LinkedIn NCR cards -> {len(records_by_norm)} tech companies ({len(seen_urls)} jobs)")
    metrics["linkedin_jobs"] = stat
    return list(records_by_norm.values())


def collect_unstop_jobs(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect Delhi NCR tech internships from Unstop's public opportunity search API."""
    api_url = "https://unstop.com/api/public/opportunity/search-result"
    stat: Dict[str, Any] = {
        "source": "unstop_jobs",
        "url": "https://unstop.com/internships",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    if query.strip():
        search_terms = [clean_text(t) for t in query.split(",") if clean_text(t)][:5]
    else:
        search_terms = [
            "backend",
            "frontend",
            "fullstack",
            "software",
            "ai",
            "ml",
            "python",
            "data",
            "developer",
        ]
    records_by_norm: Dict[str, StartupRecord] = {}
    seen_urls: set[str] = set()
    today_iso = datetime.now(timezone.utc).date().isoformat()

    for term in search_terms:
        try:
            resp = client.get(
                api_url,
                params={"opportunity": "internships", "searchTerm": term, "per_page": 50},
                timeout=12.0,
                follow_redirects=True,
            )
            if resp.status_code != 200:
                stat["failed"] += 1
                continue
            items = resp.json().get("data", {}).get("data", []) or []
            stat["discovered"] += len(items)

            for it in items:
                title = clean_text(it.get("title"))
                org = it.get("organisation") or {}
                company = clean_text(org.get("name"))
                job_url = (it.get("seo_url") or "").strip()
                if job_url and not job_url.startswith("http"):
                    job_url = urljoin("https://unstop.com/", job_url)
                if not title or not company or not job_url or job_url in seen_urls:
                    continue

                locs = it.get("locations") or []
                loc_text = " ".join(
                    f"{l.get('city', '')} {l.get('state', '')}" for l in locs if isinstance(l, dict)
                )
                city = detect_ncr_city(f"{loc_text} {title}")
                if not city or (cities and city not in cities):
                    continue

                seen_urls.add(job_url)
                norm = normalize_company_name(company)
                if not norm:
                    continue

                posted_date = (
                    parse_date_to_iso(it.get("updated_at") or it.get("start_date"))
                    or today_iso
                )
                lower_t = title.lower()
                role_type = (
                    "backend"
                    if "backend" in lower_t
                    else ("frontend" if "frontend" in lower_t else ("fullstack" if "full" in lower_t else "internship"))
                )
                job = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=stat["url"],
                    classification="verified_active",
                    location=city,
                    url=job_url,
                    postedDate=posted_date,
                )
                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company,
                        location=city,
                        industry=detect_industry(title) or "Software & Tech",
                        description=f"Unstop NCR internship: {title}",
                        careersUrl=job_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[stat["url"], job_url],
                    )
                    rec.set_field_source("location", job_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[unstop_jobs:{term}] error: {exc}")

    stat["extracted"] = len(records_by_norm)
    logs.append(f"[unstop_jobs] scanned {stat['discovered']} Unstop listings -> {len(records_by_norm)} NCR tech companies")
    metrics["unstop_jobs"] = stat
    return list(records_by_norm.values())


def collect_gullyhire(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect Delhi NCR tech internships & 0-1y fresher roles from gullyhire.in."""
    pages = [
        ("https://gullyhire.in/internships/delhi-ncr", False),
        ("https://gullyhire.in/software-engineer-jobs/delhi-ncr", True),
    ]
    stat: Dict[str, Any] = {
        "source": "gullyhire",
        "url": "https://gullyhire.in/internships/delhi-ncr",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    tech_include_re = re.compile(
        r"\b(software|backend|back-end|frontend|front-end|full\s*stack|fullstack|sde|developer|engineer|engineering|ai|ml|machine\s*learning|data\s*science|data\s*analyst|data\s*engineer|analytics|devops|cloud|cyber|react|node|python|java|ios|android|flutter|qa|automation|web\s*dev|tech)\b",
        re.IGNORECASE,
    )
    non_software_re = re.compile(
        r"\b(civil|mechanical|electrical|chemical|video\s*edit\w*|content\s*creat\w*|content\s*writ\w*|customer\s*success|sales|marketing|hr|human\s*resources|legal|icsi|accounting|fashion|interior|graphic\s*design)\b",
        re.IGNORECASE,
    )
    posted_re = re.compile(r"(?:posted|first seen)\s+(\d{1,2}\s+[A-Za-z]{3,9}\s+\d{4})", re.IGNORECASE)

    q_phrases = [clean_text(p).lower() for p in query.split(",") if clean_text(p)] if query.strip() else []
    records_by_norm: Dict[str, StartupRecord] = {}
    seen_urls: set[str] = set()
    today_iso = datetime.now(timezone.utc).date().isoformat()
    default_city = "Delhi" if (not cities or "Delhi" in cities) else cities[0]

    for page_url, require_early_career in pages:
        try:
            resp = client.get(page_url, timeout=15.0, follow_redirects=True)
            if resp.status_code != 200:
                stat["failed"] += 1
                continue
            soup = BeautifulSoup(resp.text, "lxml")
            seen_cards: set[str] = set()

            for el in soup.find_all(["div", "li", "article"]):
                txt = clean_text(el.get_text(" | ", strip=True))
                if not txt or len(txt) > 240:
                    continue
                if "· Intern ·" not in txt and "· Fresher" not in txt:
                    continue
                if txt in seen_cards:
                    continue
                seen_cards.add(txt)

                if require_early_career and "· Intern ·" not in txt and "· Fresher" not in txt:
                    continue

                a = el.find("a", href=True)
                if not a:
                    continue
                raw_href = (a["href"] or "").strip()
                job_url = urljoin("https://gullyhire.in", raw_href)
                if not job_url or job_url in seen_urls:
                    continue

                parts = [clean_text(p) for p in txt.split("|") if clean_text(p)]
                if len(parts) < 2:
                    continue
                title = clean_text(a.get_text(" ", strip=True)) or parts[0]
                company = parts[1]
                if not title or not company or company.startswith("·"):
                    continue

                if non_software_re.search(title):
                    continue
                if not tech_include_re.search(title):
                    continue

                if q_phrases:
                    blob = f"{title} {company} {txt}".lower()
                    if not any(all(tok in blob for tok in ph.split()) for ph in q_phrases):
                        continue

                city = detect_ncr_city(f"{txt} {job_url}") or default_city
                if cities and city not in cities:
                    continue

                seen_urls.add(job_url)
                stat["discovered"] += 1
                norm = normalize_company_name(company)
                if not norm:
                    continue

                m_date = posted_re.search(txt)
                posted_date = parse_date_to_iso(m_date.group(1)) if m_date else today_iso
                posted_date = posted_date or today_iso

                lower_t = title.lower()
                if any(k in lower_t for k in ("backend", "back-end", "node", "django", "golang", "fastapi")):
                    role_type = "backend"
                elif any(k in lower_t for k in ("full stack", "fullstack", "full-stack")):
                    role_type = "fullstack"
                elif any(k in lower_t for k in ("frontend", "front-end", "react", "next.js", "flutter", "android", "ios")):
                    role_type = "frontend"
                elif any(k in lower_t for k in ("ai", "ml", "machine learning", "data", "analytics")):
                    role_type = "ai_ml"
                elif "intern" in lower_t or "· Intern ·" in txt:
                    role_type = "internship"
                else:
                    role_type = "fresher"

                industry = "AI & SaaS" if role_type == "ai_ml" else (detect_industry(title) or "Software & Tech")
                job = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=page_url,
                    classification="verified_active",
                    location=city,
                    url=job_url,
                    postedDate=posted_date,
                )

                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company,
                        location=city,
                        industry=industry,
                        description=f"GullyHire NCR listing: {txt[:180]}",
                        careersUrl=job_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[page_url, job_url],
                    )
                    rec.set_field_source("location", page_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[gullyhire:{page_url}] error: {exc}")

    stat["extracted"] = len(records_by_norm)
    logs.append(
        f"[gullyhire] extracted {len(seen_urls)} NCR tech intern/fresher roles -> {len(records_by_norm)} companies"
    )
    metrics["gullyhire"] = stat
    return list(records_by_norm.values())


def _infer_wellfound_role_type(title: str, job_type: str, years_min: Any) -> str:
    lower_t = title.lower()
    if any(k in lower_t for k in ("backend", "back-end", "node", "django", "golang", "fastapi", "java ", "spring")):
        return "backend"
    if any(k in lower_t for k in ("full stack", "fullstack", "full-stack", "mern", "mean")):
        return "fullstack"
    if any(k in lower_t for k in ("frontend", "front-end", "react", "next.js", "flutter", "android", "ios")):
        return "frontend"
    if any(k in lower_t for k in ("ai", "ml", "machine learning", "data scien", "data analy", "data engineer", "llm", "genai", "computer vision")):
        return "ai_ml"
    if "intern" in lower_t or "trainee" in lower_t or "apprentice" in lower_t or job_type.lower() == "internship":
        return "internship"
    if years_min == 0 or any(k in lower_t for k in ("fresher", "junior", "jr.", "entry", "graduate")):
        return "fresher"
    return "swe"


def _hydrate_wellfound_company(
    client: httpx.Client,
    slug: str,
) -> Dict[str, Any]:
    """Fetch public SSR company page on Wellfound to extract official website, funding & description."""
    out: Dict[str, Any] = {}
    if not slug:
        return out
    try:
        resp = client.get(
            f"https://wellfound.com/company/{slug}",
            timeout=10.0,
            follow_redirects=True,
        )
        if resp.status_code != 200 or "__NEXT_DATA__" not in resp.text:
            return out
        soup = BeautifulSoup(resp.text, "lxml")
        nd = soup.find("script", id="__NEXT_DATA__")
        if not nd or not nd.string:
            return out
        adata = (
            json.loads(nd.string)
            .get("props", {})
            .get("pageProps", {})
            .get("apolloState", {})
            .get("data", {})
        )
        if not isinstance(adata, dict):
            return out

        for k, v in adata.items():
            if not k.startswith("Startup:") or not isinstance(v, dict):
                continue
            website = normalize_website_url(v.get("companyUrl"))
            if website:
                out["website"] = website
            desc = clean_text(v.get("productDescription") or v.get("highConcept") or "")
            if desc:
                out["description"] = desc[:320]
            raised = v.get("totalRaisedAmount")
            if raised:
                amt = detect_amount(str(raised))
                if amt:
                    out["fundingAmount"] = amt
            # Extract current round stage if present
            rounds = v.get("startupRounds")
            if isinstance(rounds, list) and rounds:
                r0 = rounds[0]
                if isinstance(r0, dict) and "__ref" in r0:
                    r0 = adata.get(r0["__ref"], {})
                if isinstance(r0, dict) and r0.get("roundType"):
                    stage = detect_stage(str(r0.get("roundType")))
                    if stage:
                        out["fundingStage"] = stage
            break
    except Exception:
        pass
    return out


def collect_wellfound(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect Delhi NCR tech jobs, internships & startups from public Wellfound SSR pages."""
    pages = [
        "https://wellfound.com/role/l/software-engineer/new-delhi",
        "https://wellfound.com/role/l/software-engineer/new-delhi?page=2",
        "https://wellfound.com/role/l/software-engineer/gurgaon",
        "https://wellfound.com/role/l/software-engineer/noida",
        "https://wellfound.com/role/l/full-stack-engineer/new-delhi",
        "https://wellfound.com/role/l/full-stack-engineer/gurgaon",
        "https://wellfound.com/role/l/backend-engineer/new-delhi",
        "https://wellfound.com/role/l/backend-engineer/gurgaon",
        "https://wellfound.com/role/l/artificial-intelligence-engineer/new-delhi",
        "https://wellfound.com/role/l/artificial-intelligence-engineer/gurgaon",
        "https://wellfound.com/role/l/machine-learning-engineer/gurgaon",
        "https://wellfound.com/role/l/data-scientist/new-delhi",
        "https://wellfound.com/location/new-delhi",
        "https://wellfound.com/location/gurgaon",
        "https://wellfound.com/location/noida",
    ]
    stat: Dict[str, Any] = {
        "source": "wellfound",
        "url": "https://wellfound.com/location/new-delhi",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    tech_include_re = re.compile(
        r"\b(software|backend|back-end|frontend|front-end|full\s*stack|fullstack|sde|swe|developer|engineer|engineering|ai|aiml|ml|machine\s*learning|deep\s*learning|genai|llm|data\s*scien\w*|data\s*analy\w*|data\s*engineer\w*|analytics|devops|cloud|cyber\s*security|react|next\.?js|node\.?js|python|java|golang|ios|android|flutter|qa|quality\s*assurance|sdet|testing|automation|web\s*dev\w*|platform)\b",
        re.IGNORECASE,
    )
    non_software_re = re.compile(
        r"\b(sales|b2b\s+sales|business\s+development|marketing|social\s+media|seo|public\s+relations|partnerships|customer\s+success|customer\s+support|service\s+desk|content\s+creat\w*|content\s+writ\w*|video\s+edit\w*|video\s+strategy|filmmak\w*|graphic\s+design\w*|hr|human\s+resources|legal|accounting|finance|civil|mechanical|electrical|automobile|chemical|pharma\w*|operations|recruiter|gtm\s+engineer\w*)\b",
        re.IGNORECASE,
    )
    pure_design_re = re.compile(r"\b(ui/ux|ux/ui|product\s+design\w*|visual\s+design\w*)\b", re.IGNORECASE)
    code_token_re = re.compile(r"\b(frontend|front-end|react|next|developer|engineer|software|full\s*stack)\b", re.IGNORECASE)

    q_phrases = [clean_text(p).lower() for p in query.split(",") if clean_text(p)] if query.strip() else []
    records_by_norm: Dict[str, StartupRecord] = {}
    slug_by_norm: Dict[str, str] = {}
    seen_job_ids: set[str] = set()
    today_iso = datetime.now(timezone.utc).date().isoformat()
    default_city = "Delhi" if (not cities or "Delhi" in cities) else cities[0]

    for page_url in pages:
        try:
            resp = client.get(page_url, timeout=14.0, follow_redirects=True)
            if resp.status_code != 200 or "__NEXT_DATA__" not in resp.text:
                stat["failed"] += 1
                continue
            soup = BeautifulSoup(resp.text, "lxml")
            nd = soup.find("script", id="__NEXT_DATA__")
            if not nd or not nd.string:
                continue
            adata = (
                json.loads(nd.string)
                .get("props", {})
                .get("pageProps", {})
                .get("apolloState", {})
                .get("data", {})
            )
            if not isinstance(adata, dict):
                continue

            # Map JobListingSearchResult ref -> parent StartupResult
            job_to_startup: Dict[str, Dict[str, Any]] = {}
            for k, v in adata.items():
                if not k.startswith("StartupResult:") or not isinstance(v, dict):
                    continue
                for ref_obj in v.get("highlightedJobListings") or []:
                    if isinstance(ref_obj, dict) and ref_obj.get("__ref"):
                        job_to_startup[ref_obj["__ref"]] = v

            for j_key, job_obj in adata.items():
                if not j_key.startswith("JobListingSearchResult:") or not isinstance(job_obj, dict):
                    continue
                job_id = str(job_obj.get("id") or "")
                job_slug = str(job_obj.get("slug") or "")
                raw_title = clean_text(str(job_obj.get("title") or ""))
                if not job_id or not raw_title or job_id in seen_job_ids:
                    continue

                loc_names = job_obj.get("locationNames") or []
                loc_blob = " ".join(str(x) for x in loc_names if x)
                city = detect_ncr_city(loc_blob)
                if not city:
                    # Skip non-NCR listings that occasionally appear in broader feeds
                    continue
                if cities and city not in cities:
                    continue

                if non_software_re.search(raw_title):
                    continue
                if pure_design_re.search(raw_title) and not code_token_re.search(raw_title):
                    continue
                if not tech_include_re.search(raw_title):
                    continue

                startup_meta = job_to_startup.get(j_key) or {}
                company = clean_text(str(startup_meta.get("name") or ""))
                if not company:
                    continue

                job_type = str(job_obj.get("jobType") or "")
                title = raw_title
                if job_type.lower() == "internship" and not re.search(
                    r"\b(intern|internship|trainee|apprentice)\b", title, re.IGNORECASE
                ):
                    title = f"{title} (Intern)"

                if q_phrases:
                    blob = f"{title} {company} {startup_meta.get('highConcept') or ''} {loc_blob}".lower()
                    if not any(all(tok in blob for tok in ph.split()) for ph in q_phrases):
                        continue

                seen_job_ids.add(job_id)
                stat["discovered"] += 1
                norm = normalize_company_name(company)
                if not norm:
                    continue

                live_ts = job_obj.get("liveStartAt")
                posted_date = today_iso
                if isinstance(live_ts, (int, float)) and live_ts > 1_600_000_000:
                    try:
                        posted_date = datetime.fromtimestamp(live_ts, tz=timezone.utc).date().isoformat()
                    except Exception:
                        posted_date = today_iso

                role_type = _infer_wellfound_role_type(title, job_type, job_obj.get("yearsExperienceMin"))
                job_url = f"https://wellfound.com/jobs/{job_id}-{job_slug}" if job_slug else f"https://wellfound.com/jobs/{job_id}"
                comp_str = clean_text(str(job_obj.get("compensation") or ""))
                startup_slug = str(startup_meta.get("slug") or "")

                job_rec = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=page_url,
                    classification="verified_active",
                    location=city or default_city,
                    url=job_url,
                    postedDate=posted_date,
                )

                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job_rec.url for j in rec.openings):
                        rec.openings.append(job_rec)
                else:
                    concept = clean_text(str(startup_meta.get("highConcept") or ""))
                    desc_parts = [p for p in [concept, f"Comp: {comp_str}" if comp_str else ""] if p]
                    industry = "AI & SaaS" if role_type == "ai_ml" else (detect_industry(f"{concept} {title}") or "Software & Tech")
                    careers_url = (
                        f"https://wellfound.com/company/{startup_slug}/jobs"
                        if startup_slug
                        else job_url
                    )
                    rec = StartupRecord(
                        name=company,
                        location=city or default_city,
                        industry=industry,
                        description=" · ".join(desc_parts)[:300] or f"Wellfound {city} tech startup",
                        careersUrl=careers_url,
                        operatingStatus="verified_active",
                        openings=[job_rec],
                        sourceUrls=[page_url, job_url],
                    )
                    rec.set_field_source("location", page_url, "third_party")
                    records_by_norm[norm] = rec
                    if startup_slug:
                        slug_by_norm[norm] = startup_slug
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[wellfound:{page_url}] error: {exc}")

    # Prioritize startups offering intern/trainee roles when hydrating official websites & metadata
    slug_items = sorted(
        slug_by_norm.items(),
        key=lambda item: (
            0
            if any(
                j.roleType == "internship"
                or any(tok in j.title.lower() for tok in ("intern", "trainee", "apprentice"))
                for j in records_by_norm[item[0]].openings
            )
            else 1
        ),
    )[:100]
    if slug_items:
        with ThreadPoolExecutor(max_workers=6) as pool:
            hydrated = list(
                pool.map(lambda item: (item[0], _hydrate_wellfound_company(client, item[1])), slug_items)
            )
        for norm, info in hydrated:
            rec = records_by_norm.get(norm)
            if not rec or not info:
                continue
            if info.get("website") and not rec.website:
                rec.website = info["website"]
                rec.set_field_source("website", f"https://wellfound.com/company/{slug_by_norm[norm]}", "third_party")
            if info.get("description") and (not rec.description or len(info["description"]) > len(rec.description)):
                rec.description = info["description"]
            if info.get("fundingAmount") and not rec.fundingAmount:
                rec.fundingAmount = info["fundingAmount"]
            if info.get("fundingStage") and not rec.fundingStage:
                rec.fundingStage = info["fundingStage"]

    stat["extracted"] = len(records_by_norm)
    logs.append(
        f"[wellfound] extracted {len(seen_job_ids)} NCR tech roles -> {len(records_by_norm)} startups"
    )
    metrics["wellfound"] = stat
    return list(records_by_norm.values())


def collect_careerlift(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Collect recent Delhi NCR & Remote tech internships/roles from carrerlift.in."""
    base_url = "https://www.carrerlift.in"
    stat: Dict[str, Any] = {
        "source": "careerlift",
        "url": f"{base_url}/jobs",
        "status": "ok",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    tech_include_re = re.compile(
        r"\b(software|backend|back-end|frontend|front-end|full\s*stack|fullstack|sde|swe|developer|engineer|engineering|ai|ml|machine\s*learning|data\s*science|data\s*analyst|data\s*engineer|analytics|devops|sre|cloud|cyber|react|node|python|java|golang|rust|ios|android|flutter|qa|testing|automation|web\s*dev|tech|research)\b",
        re.IGNORECASE,
    )
    non_software_re = re.compile(
        r"\b(civil|mechanical|electrical|chemical|video\s*edit\w*|content\s*creat\w*|content\s*writ\w*|customer\s*success|sales|marketing|hr|human\s*resources|legal|accounting|fashion|interior|graphic\s*design|project\s*coordinator)\b",
        re.IGNORECASE,
    )
    days_ago_re = re.compile(r"\b(\d+)\s*d\s+ago\b", re.IGNORECASE)

    q_phrases = [clean_text(p).lower() for p in query.split(",") if clean_text(p)] if query.strip() else []
    records_by_norm: Dict[str, StartupRecord] = {}
    seen_urls: set[str] = set()
    now_date = datetime.now(timezone.utc).date()
    today_iso = now_date.isoformat()
    yesterday_iso = (now_date - timedelta(days=1)).isoformat()
    default_city = "Delhi" if (not cities or "Delhi" in cities) else cities[0]

    for page_num in range(1, 9):
        page_url = f"{base_url}/jobs" if page_num == 1 else f"{base_url}/jobs?page={page_num}"
        try:
            resp = client.get(page_url, timeout=15.0, follow_redirects=True)
            if resp.status_code != 200:
                stat["failed"] += 1
                continue
            soup = BeautifulSoup(resp.text, "lxml")

            for a in soup.find_all("a", href=True):
                raw_href = (a["href"] or "").strip()
                if not raw_href.startswith("/jobs/"):
                    continue
                job_url = urljoin(base_url, raw_href)
                if job_url in seen_urls:
                    continue

                card = a.find_parent("div")
                for _ in range(3):
                    if card and card.parent and len(card.parent.find_all("a", href=True)) <= 2:
                        card = card.parent
                card_text = clean_text(card.get_text(" | ", strip=True)) if card else ""
                title = clean_text(a.get_text(" ", strip=True))
                company_el = card.find("p") if card else None
                company = clean_text(company_el.get_text(" ", strip=True)) if company_el else ""
                if not title or not company:
                    continue

                if non_software_re.search(title):
                    continue
                if not tech_include_re.search(title):
                    continue

                if q_phrases:
                    blob = f"{title} {company} {card_text}".lower()
                    if not any(all(tok in blob for tok in ph.split()) for ph in q_phrases):
                        continue

                loc_blob = f"{card_text} {raw_href}".lower()
                detected_city = detect_ncr_city(loc_blob)
                is_remote = "remote" in loc_blob
                if not detected_city and not (is_remote and ("intern" in title.lower() or "trainee" in title.lower())):
                    continue
                city = detected_city or default_city
                if cities and city not in cities:
                    continue

                seen_urls.add(job_url)
                stat["discovered"] += 1
                norm = normalize_company_name(company)
                if not norm:
                    continue

                lower_card = card_text.lower()
                if "today" in lower_card:
                    posted_date = today_iso
                elif "yesterday" in lower_card:
                    posted_date = yesterday_iso
                else:
                    m_days = days_ago_re.search(lower_card)
                    if m_days:
                        posted_date = (now_date - timedelta(days=int(m_days.group(1)))).isoformat()
                    else:
                        posted_date = today_iso

                lower_t = title.lower()
                if any(k in lower_t for k in ("backend", "back-end", "node", "django", "golang", "fastapi")):
                    role_type = "backend"
                elif any(k in lower_t for k in ("full stack", "fullstack", "full-stack")):
                    role_type = "fullstack"
                elif any(k in lower_t for k in ("frontend", "front-end", "react", "next.js", "flutter", "android", "ios")):
                    role_type = "frontend"
                elif any(k in lower_t for k in ("ai", "ml", "machine learning", "data", "analytics")):
                    role_type = "ai_ml"
                elif "intern" in lower_t or "trainee" in lower_t:
                    role_type = "internship"
                else:
                    role_type = "fresher"

                industry = "AI & SaaS" if role_type == "ai_ml" else (detect_industry(title) or "Software & Tech")
                job = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=page_url,
                    classification="verified_active",
                    location=city,
                    url=job_url,
                    postedDate=posted_date,
                )

                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company,
                        location=city,
                        industry=industry,
                        description=f"CareerLift listing: {card_text[:180]}",
                        careersUrl=job_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[page_url, job_url],
                    )
                    rec.set_field_source("location", page_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[careerlift:{page_url}] error: {exc}")

    # Extract direct non-ATS company websites from CareerLift detail pages when exposed
    req_headers = dict(client.headers)
    ats_skip = (
        "carrerlift.in", "careerlift.in", "linkedin.", "unstop.", "wellfound.", "angel.co",
        "rippling.", "greenhouse.", "lever.", "workday", "myworkdayjobs", "ashbyhq.",
        "smartrecruiters.", "zohorecruit", "keka.", "darwinbox.", "bamboohr.", "freshteam.",
        "jobvite.", "icims.", "taleo.", "successfactors.", "indeed.", "naukri.", "foundit.",
        "internshala.", "instahyre.", "cutshort.", "hirist.", "docs.google.", "forms.gle",
        "forms.", "onesurvey.", "turbohire.", "pyjamahr.", "klimb.io", "skillate.",
        "recruitee.", "workable.", "breezy.hr", "teamtailor.", "personio.", "dover.com",
        "comeet.", "applytojob.", "jazzhr", "adp.com", "oraclecloud", "ultipro.", "brassring.",
        "airtable.", "tally.so", "typeform.", "notion.site", "whatsapp.", "t.me", "youtube.",
        "instagram.", "facebook.", "twitter.", "x.com",
    )

    def _fetch_careerlift_website(detail_url: str) -> Optional[str]:
        try:
            r = httpx.get(detail_url, headers=req_headers, timeout=8.0, follow_redirects=True)
            if r.status_code != 200:
                return None
            dsoup = BeautifulSoup(r.text, "lxml")
            for lnk in dsoup.select("a[href^='http']"):
                href = (lnk.get("href") or "").strip()
                low = href.lower()
                if any(b in low for b in ats_skip):
                    continue
                if "apply" in clean_text(lnk.get_text(" ", strip=True)).lower():
                    return normalize_website_url(href)
        except Exception:
            pass
        return None

    cl_targets = [
        (norm, rec.careersUrl)
        for norm, rec in records_by_norm.items()
        if not rec.website and rec.careersUrl
    ][:30]
    if cl_targets:
        with ThreadPoolExecutor(max_workers=8) as pool:
            found_sites = list(
                pool.map(lambda pair: (pair[0], _fetch_careerlift_website(pair[1])), cl_targets)
            )
        enriched_sites = 0
        for norm, site in found_sites:
            if site and norm in records_by_norm:
                records_by_norm[norm].website = site
                records_by_norm[norm].set_field_source(
                    "website", records_by_norm[norm].careersUrl or "", "third_party"
                )
                enriched_sites += 1
        stat["websitesExtracted"] = enriched_sites
        logs.append(f"[careerlift] extracted {enriched_sites}/{len(cl_targets)} direct company websites")

    stat["extracted"] = len(records_by_norm)
    logs.append(
        f"[careerlift] extracted {len(seen_urls)} NCR/Remote tech roles -> {len(records_by_norm)} companies"
    )
    metrics["careerlift"] = stat
    return list(records_by_norm.values())


def _infer_tech_role_type(title: str) -> str:
    lower_t = title.lower()
    if any(k in lower_t for k in ("backend", "back-end", "node", "django", "golang", "fastapi", "java", "spring")):
        return "backend"
    if any(k in lower_t for k in ("full stack", "fullstack", "full-stack", "mern", "mean")):
        return "fullstack"
    if any(k in lower_t for k in ("frontend", "front-end", "react", "next.js", "flutter", "android", "ios", "mobile")):
        return "frontend"
    if any(k in lower_t for k in ("ai", "ml", "machine learning", "data", "analytics", "llm", "nlp", "computer vision")):
        return "ai_ml"
    if "intern" in lower_t or "trainee" in lower_t:
        return "internship"
    return "fresher"


def collect_internshala(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Direct SSR scraper for Internshala Delhi/Gurgaon/Noida tech internships & fresher dev jobs."""
    urls = [
        ("https://internshala.com/internships/software-development-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/computer-science-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/web-development-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/artificial-intelligence-ai-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/machine-learning-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/python-django-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/node-js-development-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/full-stack-development-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/backend-development-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/internships/data-science-internship-in-delhi,gurgaon,noida/", True),
        ("https://internshala.com/fresher-jobs/software-development-jobs-in-delhi,gurgaon,noida/", False),
    ]
    stat: Dict[str, Any] = {
        "source": "internshala",
        "url": "https://internshala.com/internships/computer-science-internship-in-delhi,gurgaon,noida/",
        "status": "completed",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    non_software_re = re.compile(
        r"\b(video|film|editor|editing|graphic|ui\s*/?\s*ux|designer|marketing|sales|business\s+development|bde|bda|hr|human\s+resource|recruit|talent\s+acquisition|content|copywrit|seo|social\s+media|telecall|counsel|tutor|trainer|teaching|teacher|faculty|annotation|data\s+collection|voice|operations|logistics|supply\s+chain|account(?:s|ing|ant)|finance|legal|campus\s+ambassador|fundrais|event|growth\s+strategist|product\s+management|data\s+entry|wordpress\s+editor)\b",
        re.IGNORECASE,
    )
    senior_re = re.compile(
        r"\b(senior|sr\.?|lead|principal|staff|manager|director|vp|head\s+of|architect)\b",
        re.IGNORECASE,
    )
    days_re = re.compile(r"\b(\d+)\s*day", re.IGNORECASE)
    weeks_re = re.compile(r"\b(\d+)\s*week", re.IGNORECASE)
    months_re = re.compile(r"\b(\d+)\s*month", re.IGNORECASE)

    q_phrases = [clean_text(p).lower() for p in query.split(",") if clean_text(p)] if query.strip() else []
    now_date = datetime.now(timezone.utc).date()
    today_iso = now_date.isoformat()
    default_city = "Delhi" if (not cities or "Delhi" in cities) else cities[0]
    records_by_norm: Dict[str, StartupRecord] = {}
    seen_urls: set[str] = set()

    for page_url, is_internship in urls:
        try:
            resp = client.get(page_url, timeout=15.0, follow_redirects=True)
            if resp.status_code != 200:
                stat["failed"] += 1
                continue
            soup = BeautifulSoup(resp.text, "lxml")
            for card in soup.select(".individual_internship"):
                title_el = card.select_one("a.job-title-href, h3.job-internship-name a")
                comp_el = card.select_one(".company-name")
                loc_el = card.select_one(".locations, .location_link")
                raw_title = clean_text(title_el.get_text(" ", strip=True)) if title_el else ""
                company = clean_text(comp_el.get_text(" ", strip=True)) if comp_el else ""
                raw_href = (title_el.get("href") or "").strip() if title_el else ""
                if not raw_title or not company or not raw_href:
                    continue
                if non_software_re.search(raw_title) or senior_re.search(raw_title):
                    continue

                title = raw_title
                if is_internship and not re.search(r"\b(intern|internship|trainee)\b", title, re.IGNORECASE):
                    title = f"{title} Intern"

                job_url = urljoin("https://internshala.com", raw_href.split("?")[0])
                if job_url in seen_urls:
                    continue

                loc_text = clean_text(loc_el.get_text(" ", strip=True)) if loc_el else ""
                city = detect_ncr_city(f"{loc_text} {raw_href}")
                if not city:
                    if "work from home" in loc_text.lower() or "remote" in loc_text.lower():
                        city = default_city
                    else:
                        continue
                if cities and city not in cities:
                    continue

                if q_phrases:
                    blob = f"{title} {company} {loc_text}".lower()
                    if not any(all(tok in blob for tok in ph.split()) for ph in q_phrases):
                        continue

                posted_bits = " ".join(
                    clean_text(el.get_text(" ", strip=True))
                    for el in card.select(".status-success, .status-inactive, .status-info, .status-li")
                ).lower()
                if months_re.search(posted_bits):
                    continue
                m_w = weeks_re.search(posted_bits)
                if m_w and int(m_w.group(1)) >= 3:
                    continue
                if "just now" in posted_bits or "today" in posted_bits or "hour" in posted_bits:
                    posted_date = today_iso
                elif (m_d := days_re.search(posted_bits)):
                    posted_date = (now_date - timedelta(days=int(m_d.group(1)))).isoformat()
                elif m_w:
                    posted_date = (now_date - timedelta(days=int(m_w.group(1)) * 7)).isoformat()
                else:
                    posted_date = today_iso

                seen_urls.add(job_url)
                stat["discovered"] += 1
                norm = normalize_company_name(company)
                if not norm:
                    continue

                role_type = _infer_tech_role_type(title)
                industry = "AI & SaaS" if role_type == "ai_ml" else (detect_industry(title) or "Software & Tech")
                job = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=page_url,
                    classification="verified_active",
                    location=city,
                    url=job_url,
                    postedDate=posted_date,
                )
                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company,
                        location=city,
                        industry=industry,
                        description=f"Internshala listing: {title} ({loc_text or city})",
                        careersUrl=job_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[page_url, job_url],
                    )
                    rec.set_field_source("location", page_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[internshala:{page_url}] error: {exc}")

    # Enrich missing company websites directly from Internshala detail pages ("Website" link)
    req_headers = dict(client.headers)

    def _fetch_internshala_website(detail_url: str) -> Optional[str]:
        try:
            r = httpx.get(detail_url, headers=req_headers, timeout=8.0, follow_redirects=True)
            if r.status_code != 200:
                return None
            dsoup = BeautifulSoup(r.text, "lxml")
            for lnk in dsoup.select("div.website_link a[href], a[target='_blank'][href]"):
                label = clean_text(lnk.get_text(" ", strip=True)).lower()
                href = (lnk.get("href") or "").strip()
                if not href.startswith("http"):
                    continue
                if any(
                    bad in href.lower()
                    for bad in (
                        "internshala",
                        "whatsapp.com",
                        "instagram.com",
                        "facebook.com",
                        "twitter.com",
                        "x.com",
                        "linkedin.com",
                        "youtube.com",
                        "t.me",
                    )
                ):
                    continue
                parent_cls = " ".join(lnk.parent.get("class", []) if lnk.parent else [])
                if "website" in label or "website_link" in parent_cls:
                    return normalize_website_url(href)
        except Exception:
            pass
        return None

    detail_targets = [
        (norm, rec.careersUrl)
        for norm, rec in records_by_norm.items()
        if not rec.website and rec.careersUrl
    ][:45]
    if detail_targets:
        with ThreadPoolExecutor(max_workers=8) as pool:
            found_sites = list(
                pool.map(lambda pair: (pair[0], _fetch_internshala_website(pair[1])), detail_targets)
            )
        enriched_sites = 0
        for norm, site in found_sites:
            if site and norm in records_by_norm:
                records_by_norm[norm].website = site
                records_by_norm[norm].set_field_source(
                    "website", records_by_norm[norm].careersUrl or "", "third_party"
                )
                enriched_sites += 1
        stat["websitesExtracted"] = enriched_sites
        logs.append(f"[internshala] extracted {enriched_sites}/{len(detail_targets)} company websites from detail pages")

    stat["extracted"] = len(records_by_norm)
    logs.append(f"[internshala] extracted {len(seen_urls)} NCR tech roles -> {len(records_by_norm)} companies")
    metrics["internshala"] = stat
    return list(records_by_norm.values())


def collect_instahyre(
    client: httpx.Client,
    cities: List[str],
    query: str,
    logs: List[str],
    metrics: Dict[str, Any],
) -> List[StartupRecord]:
    """Direct SSR scraper for Instahyre Delhi NCR entry-level / tech engineering job pages."""
    urls = [
        "https://www.instahyre.com/python-jobs-in-delhi-ncr/",
        "https://www.instahyre.com/backend-development-jobs-in-delhi-ncr/",
        "https://www.instahyre.com/full-stack-development-jobs-in-delhi-ncr/",
        "https://www.instahyre.com/frontend-development-jobs-in-delhi-ncr/",
        "https://www.instahyre.com/machine-learning-jobs-in-delhi-ncr/",
        "https://www.instahyre.com/software-engineering-jobs-in-delhi-ncr/",
    ]
    stat: Dict[str, Any] = {
        "source": "instahyre",
        "url": "https://www.instahyre.com/software-engineering-jobs-in-delhi-ncr/",
        "status": "completed",
        "discovered": 0,
        "extracted": 0,
        "failed": 0,
    }
    reject_re = re.compile(
        r"\b(senior|sr\.?|staff|principal|lead|manager|director|vp|vice\s+president|head|architect|sde\s*(?:ii|iii|2|3)|sde-\s*(?:2|3)|eng(?:ineering)?\s+mgr|sales|marketing|hr|recruit|account|audit|assurance|operations|finance|legal|consultant|founding\s+engineer|avp|evp|svp|cto|ceo|coo|cpo)\b",
        re.IGNORECASE,
    )
    tech_re = re.compile(
        r"\b(software|developer|engineer|backend|front\s*end|frontend|full\s*stack|fullstack|python|node|react|next|java|go|golang|django|fastapi|ml|ai|machine\s+learning|data\s+(?:engineer|scientist|analyst)|devops|cloud|qa|test|sdet|sde|intern|trainee|associate|mobile|android|ios|flutter)\b",
        re.IGNORECASE,
    )
    q_phrases = [clean_text(p).lower() for p in query.split(",") if clean_text(p)] if query.strip() else []
    today_iso = datetime.now(timezone.utc).date().isoformat()
    records_by_norm: Dict[str, StartupRecord] = {}
    seen_urls: set[str] = set()

    for page_url in urls:
        try:
            resp = client.get(page_url, timeout=15.0, follow_redirects=True)
            if resp.status_code != 200:
                stat["failed"] += 1
                continue
            soup = BeautifulSoup(resp.text, "lxml")
            for a in soup.select('a[href*="/job-"]'):
                job_url = urljoin("https://www.instahyre.com", (a.get("href") or "").strip()).split("?")[0]
                if not job_url or job_url in seen_urls:
                    continue
                raw_text = clean_text(re.sub(r"\s+", " ", a.get_text(" ", strip=True)))
                if " - " not in raw_text:
                    continue
                company, title = [clean_text(x) for x in raw_text.split(" - ", 1)]
                if not company or not title:
                    continue
                if reject_re.search(title) or not tech_re.search(title):
                    continue

                city = detect_ncr_city(f"{job_url.replace('-', ' ')} {raw_text}")
                if not city or (cities and city not in cities):
                    continue

                if q_phrases:
                    blob = f"{title} {company} {city}".lower()
                    if not any(all(tok in blob for tok in ph.split()) for ph in q_phrases):
                        continue

                seen_urls.add(job_url)
                stat["discovered"] += 1
                norm = normalize_company_name(company)
                if not norm:
                    continue

                role_type = _infer_tech_role_type(title)
                industry = "AI & SaaS" if role_type == "ai_ml" else (detect_industry(title) or "Software & Tech")
                job = JobRecord(
                    title=title,
                    roleType=role_type,
                    sourceUrl=page_url,
                    classification="verified_active",
                    location=city,
                    url=job_url,
                    postedDate=today_iso,
                )
                if norm in records_by_norm:
                    rec = records_by_norm[norm]
                    if not any(j.url == job.url for j in rec.openings):
                        rec.openings.append(job)
                else:
                    rec = StartupRecord(
                        name=company,
                        location=city,
                        industry=industry,
                        description=f"Instahyre listing: {title} ({city})",
                        careersUrl=job_url,
                        operatingStatus="verified_active",
                        openings=[job],
                        sourceUrls=[page_url, job_url],
                    )
                    rec.set_field_source("location", page_url, "third_party")
                    records_by_norm[norm] = rec
        except Exception as exc:
            stat["failed"] += 1
            logs.append(f"[instahyre:{page_url}] error: {exc}")

    stat["extracted"] = len(records_by_norm)
    logs.append(f"[instahyre] extracted {len(seen_urls)} NCR tech roles -> {len(records_by_norm)} companies")
    metrics["instahyre"] = stat
    return list(records_by_norm.values())
