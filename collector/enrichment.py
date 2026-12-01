from __future__ import annotations

from datetime import datetime, timezone
import json
import re
from typing import List, Optional
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup
import httpx

from models import (
    JobRecord,
    StartupRecord,
    detect_ncr_city,
    extract_domain,
    is_likely_company_domain,
    normalize_company_name,
)
from parsers import clean_text, detect_industry, extract_founders, parse_date_to_iso
from sources import BrowserHelper, fetch_html_with_fallback

PUBLIC_ATS_DOMAINS = (
    "jobs.lever.co",
    "boards.greenhouse.io",
    "job-boards.greenhouse.io",
    "jobs.ashbyhq.com",
    "recruitee.com",
    "keka.com",
    "zohorecruit",
    "freshteam.com",
    "smartrecruiters.com",
    "apply.workable.com",
    "bamboohr.com",
)

SWE_TITLE_REGEX = re.compile(
    r"\b(?:software\s+engineer|software\s+developer|sde(?:\s*[-–]?\s*(?:1|i|intern))?|backend|back-end|frontend|front-end|"
    r"full[\s-]*stack|fullstack|web\s+developer|mobile\s+developer|ios\s+(?:engineer|developer)|android\s+(?:engineer|developer)|"
    r"python\s+(?:engineer|developer)|node\.?js\s+(?:engineer|developer)|react\s+(?:engineer|developer)|java\s+(?:engineer|developer)|"
    r"golang\s+(?:engineer|developer)|devops|ml\s+engineer|machine\s+learning\s+engineer|ai\s+engineer|data\s+engineer|"
    r"qa\s+engineer|test\s+engineer|platform\s+engineer|cloud\s+engineer|engineering\s+intern|engineering\s+trainee)\b",
    re.IGNORECASE,
)

NON_JOB_SENTENCE_PREFIXES = (
    "you ",
    "we ",
    "our ",
    "learn how",
    "measuring ",
    "for ",
    "heavy engineering",
)

INTERN_KEYWORDS = ("intern", "internship", "summer intern", "winter intern", "apprentice")
FRESHER_KEYWORDS = (
    "fresher",
    "new grad",
    "graduate",
    "entry level",
    "entry-level",
    "0-1",
    "0 - 1",
    "0-2",
    "associate software",
    "junior software",
    "jr. software",
    "sde-1",
    "sde 1",
    "sde i",
    "trainee",
)
SENIOR_EXCLUSIONS = (
    "senior",
    "sr.",
    "sr ",
    "staff ",
    "principal",
    "lead ",
    "tech lead",
    "engineering manager",
    "manager",
    "director",
    "vp ",
    "head of",
    "architect",
    "iii",
    "sde-2",
    "sde 2",
    "sde ii",
    "sde-3",
    "sde 3",
    "5+ years",
    "4+ years",
)

HISTORICAL_MARKERS = ("closed", "expired", "archived", "filled", "no longer accepting")


def classify_engineering_role(title: str, context_text: str = "") -> Optional[str]:
    """Classify an engineering vacancy into internship, fresher, backend, frontend, fullstack, ai_ml, or swe."""
    t = clean_text(title).lower()
    if not (6 <= len(t) <= 110):
        return None
    if len(t.split()) > 12:
        return None
    if t.startswith(NON_JOB_SENTENCE_PREFIXES) or "enable javascript" in t:
        return None
    if not SWE_TITLE_REGEX.search(t):
        return None

    combined = f"{t} {clean_text(context_text).lower()}"
    if any(k in t for k in INTERN_KEYWORDS):
        return "internship"
    if any(k in t for k in FRESHER_KEYWORDS) or any(
        k in combined for k in ("0-1 year", "0-2 year", "fresher", "new grad", "entry level")
    ):
        return "fresher"
    if any(bad in t for bad in SENIOR_EXCLUSIONS):
        return None
    if any(k in t for k in ("ai ", "ai/", "ml ", "machine learning", "nlp", "llm", "computer vision", "data scientist")):
        return "ai_ml"
    if any(k in t for k in ("full stack", "fullstack", "full-stack")):
        return "fullstack"
    if any(k in t for k in ("backend", "back-end")):
        return "backend"
    if any(k in t for k in ("frontend", "front-end", "react", "ui engineer")):
        return "frontend"
    return "swe"


def _is_historical_posting(text: str, posted_date_iso: Optional[str]) -> bool:
    lower = text.lower()
    if any(m in lower for m in HISTORICAL_MARKERS):
        return True
    if posted_date_iso:
        try:
            dt = datetime.fromisoformat(posted_date_iso).replace(tzinfo=timezone.utc)
            age_days = (datetime.now(timezone.utc) - dt).days
            if age_days > 90:
                return True
        except Exception:
            pass
    return False


def _verify_site_matches_company(
    html: str,
    company_name: str,
    norm_name: str,
    city: str,
    url: str,
) -> bool:
    soup = BeautifulSoup(html, "lxml")
    title = clean_text(soup.title.string) if soup.title and soup.title.string else ""
    og = soup.find("meta", property="og:site_name")
    og_name = clean_text(og["content"]) if og and og.get("content") else ""
    h1 = soup.find("h1")
    h1_txt = clean_text(h1.get_text(" ", strip=True)) if h1 else ""
    combined = f"{title} {og_name} {h1_txt}".lower()
    combined_norm = re.sub(r"[^a-z0-9]+", "", combined)
    name_match = company_name.lower() in combined or (
        len(norm_name) >= 4 and norm_name in combined_norm
    )
    if not name_match:
        return False
    if "." not in company_name and url.endswith(".com"):
        body_lower = clean_text(soup.get_text(" ", strip=True))[:6000].lower()
        return any(
            loc in body_lower
            for loc in (city.lower(), "india", "delhi", "ncr", "gurugram", "gurgaon", "noida", "faridabad")
        )
    return True


def discover_website_via_duckduckgo(
    client: httpx.Client,
    company_name: str,
    city: str,
    logs: List[str],
    use_search: bool = True,
) -> Optional[str]:
    norm_name = normalize_company_name(company_name)
    if len(norm_name) < 3:
        return None

    candidate_domains: List[str] = []
    if "." in company_name and " " not in company_name.strip():
        candidate_domains.append(f"https://{company_name.strip().lower()}")
    else:
        slug = re.sub(r"[^a-z0-9]+", "", company_name.lower())
        if 3 <= len(slug) <= 22:
            candidate_domains.extend([f"https://{slug}.com", f"https://{slug}.in", f"https://{slug}.ai"])

    for probe_url in candidate_domains[:3]:
        try:
            resp = client.get(probe_url, follow_redirects=True, timeout=4.5)
            if resp.status_code == 200 and len(resp.text) > 500:
                if _verify_site_matches_company(resp.text, company_name, norm_name, city, probe_url):
                    parsed = urlparse(str(resp.url))
                    return f"{parsed.scheme}://{parsed.netloc}/"
        except Exception:
            continue

    if not use_search:
        return None

    query = f"{company_name} {city} startup official website"
    try:
        resp = client.post(
            "https://lite.duckduckgo.com/lite/",
            data={"q": query},
            headers={"User-Agent": "Mozilla/5.0"},
            follow_redirects=True,
            timeout=7.0,
        )
        if resp.status_code == 200:
            soup = BeautifulSoup(resp.text, "lxml")
            for a in soup.select("a.result-link")[:6]:
                href = a.get("href", "").strip()
                if not href.startswith(("http://", "https://")) or not is_likely_company_domain(href):
                    continue
                domain = (extract_domain(href) or "").replace("-", "").replace(".", "")
                if norm_name in domain:
                    parsed = urlparse(href)
                    return f"{parsed.scheme}://{parsed.netloc}/"
    except Exception as exc:
        logs.append(f"[enrich] website lookup failed for {company_name}: {exc}")
    return None


def _find_careers_url(soup: BeautifulSoup, base_url: str) -> Optional[str]:
    for a in soup.find_all("a", href=True):
        href = a["href"].strip()
        if href.startswith(("mailto:", "tel:", "javascript:", "#")):
            continue
        full = urljoin(base_url, href)
        parsed = urlparse(full)
        lower_path = parsed.path.lower()
        lower_href = full.lower()
        if any(bad in lower_path for bad in ("/contact", "/privacy", "/terms", "/blog", "/news", "/press")):
            continue
        lower_txt = clean_text(a.get_text(" ", strip=True)).lower()
        if any(ats in lower_href for ats in PUBLIC_ATS_DOMAINS):
            return full
        if any(
            kw in lower_path
            for kw in ("/career", "/careers", "/jobs", "/hiring", "/openings", "/join-us", "/work-with-us")
        ):
            return full
        if lower_txt in (
            "careers",
            "jobs",
            "we're hiring",
            "we are hiring",
            "open positions",
            "job openings",
        ):
            return full
    return None


def _extract_jobs_from_html(html: str, careers_url: str) -> List[JobRecord]:
    soup = BeautifulSoup(html, "lxml")
    jobs: List[JobRecord] = []
    seen = set()

    for el in soup.find_all(["a", "h2", "h3", "h4", "li", "tr"]):
        text = clean_text(el.get_text(" ", strip=True))
        if not (6 <= len(text) <= 140):
            continue

        if el.name in ("li", "tr") and el.find(["a", "h2", "h3", "h4"]):
            anchor = el.find("a", href=True)
            title_text = clean_text(anchor.get_text(" ", strip=True)) if anchor else text
            context_text = text
            job_url = urljoin(careers_url, anchor["href"]) if anchor and anchor.get("href") else careers_url
        elif el.name == "a":
            title_text = text
            parent_text = clean_text(el.parent.get_text(" ", strip=True)) if el.parent else ""
            context_text = parent_text[:220]
            href = el.get("href", "")
            job_url = urljoin(careers_url, href) if href and not href.startswith("#") else careers_url
        else:
            title_text = text
            context_text = ""
            job_url = careers_url

        role_type = classify_engineering_role(title_text, context_text)
        if not role_type:
            continue

        key = (title_text.lower(), role_type)
        if key in seen:
            continue
        seen.add(key)

        date_match = re.search(r"(\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\s+\d{1,2},?\s+\d{4})", context_text)
        posted_date = parse_date_to_iso(date_match.group(1)) if date_match else None
        classification = "historical" if _is_historical_posting(context_text, posted_date) else "verified_active"

        job_loc = detect_ncr_city(context_text)
        if not job_loc and "remote" in context_text.lower():
            job_loc = "Remote"

        jobs.append(
            JobRecord(
                title=title_text,
                roleType=role_type,
                classification=classification,
                location=job_loc,
                url=job_url,
                sourceUrl=careers_url,
                postedDate=posted_date,
            )
        )
        if len(jobs) >= 15:
            break

    return jobs


def _enrich_from_yc_page(
    record: StartupRecord,
    client: httpx.Client,
    yc_url: str,
) -> None:
    try:
        resp = client.get(yc_url, follow_redirects=True, timeout=6.0)
        if resp.status_code != 200:
            return
        soup = BeautifulSoup(resp.text, "lxml")
        el = soup.select_one("[data-page]")
        if not el or not el.get("data-page"):
            return
        dp = json.loads(el["data-page"])
        props = dp.get("props", {})
        comp = props.get("company", {})
        for f in comp.get("founders", []):
            name = clean_text(f.get("full_name"))
            if name and name not in record.founders:
                record.founders.append(name)
        if record.founders:
            record.set_field_source("founders", yc_url, "third_party")

        for job in props.get("jobPostings", []):
            title = clean_text(job.get("title"))
            if not title:
                continue
            min_exp = clean_text(str(job.get("minExperience") or ""))
            jtype = clean_text(str(job.get("type") or ""))
            ctx = f"{job.get('prettyRole') or ''} {min_exp} {jtype}"
            role_type = classify_engineering_role(title, ctx)
            if role_type:
                rel_url = job.get("url") or ""
                full_job_url = urljoin("https://www.ycombinator.com", rel_url) if rel_url else yc_url
                # YC active jobPostings are live vacancies when company is active
                classification = "verified_active" if record.operatingStatus != "inactive" else "historical"
                record.openings.append(
                    JobRecord(
                        title=title,
                        roleType=role_type,
                        classification=classification,
                        location=clean_text(job.get("location")) or record.location,
                        url=full_job_url,
                        sourceUrl=yc_url,
                    )
                )
    except Exception:
        pass


def enrich_startup(
    record: StartupRecord,
    client: httpx.Client,
    browser: Optional[BrowserHelper],
    logs: List[str],
    allow_search_website: bool = True,
) -> StartupRecord:
    """Enrich startup from YC profile (if any), official website, /about, and /careers."""
    for src in record.sourceUrls:
        if "ycombinator.com/companies/" in src:
            _enrich_from_yc_page(record, client, src)
            break

    if not record.website:
        record.website = discover_website_via_duckduckgo(
            client, record.name, record.location, logs, use_search=allow_search_website
        )
        if record.website:
            record.set_field_source("website", record.website, "official")

    if not record.website:
        record.lastEnrichStatus = "no_website"
        return record

    try:
        resp = client.get(record.website, follow_redirects=True, timeout=6.5)
        if resp.status_code >= 400:
            record.lastEnrichStatus = "http_error"
            return record
        final_url = str(resp.url)
        html = resp.text or ""
        if len(html) < 400:
            record.lastEnrichStatus = "http_error"
            return record
    except httpx.TimeoutException:
        record.lastEnrichStatus = "timeout"
        return record
    except Exception as exc:
        msg = str(exc).lower()
        record.lastEnrichStatus = "ssl_error" if ("ssl" in msg or "certificate" in msg) else "http_error"
        return record

    record.lastEnrichStatus = "ok"
    if record.operatingStatus == "unknown":
        record.operatingStatus = "verified_active"

    if is_likely_company_domain(final_url):
        parsed = urlparse(final_url)
        record.website = f"{parsed.scheme}://{parsed.netloc}/"
        record.set_field_source("website", record.website, "official")

    soup = BeautifulSoup(html, "lxml")
    page_text = clean_text(soup.get_text(" ", strip=True))

    # Official site description preferred when rich
    for attr in ({"name": "description"}, {"property": "og:description"}):
        tag = soup.find("meta", attrs=attr)
        if tag and tag.get("content"):
            desc = clean_text(tag["content"])
            if len(desc) > 25:
                record.description = desc[:340]
                record.set_field_source("description", record.website, "official")
                break

    if not record.industry:
        ind = detect_industry(f"{record.description or ''} {page_text[:1500]}")
        if ind:
            record.industry = ind
            record.set_field_source("industry", record.website, "official")

    if not record.founders:
        f_home = extract_founders(page_text[:4000])
        if f_home:
            record.founders = f_home
            record.set_field_source("founders", record.website, "official")

    careers_url = _find_careers_url(soup, record.website)
    if not careers_url:
        for suffix in ("/careers", "/jobs"):
            probe_url = urljoin(record.website, suffix)
            try:
                c_resp = client.get(probe_url, follow_redirects=True, timeout=4.5)
                if c_resp.status_code == 200 and len(c_resp.text) > 800 and (
                    "job" in c_resp.text.lower() or "career" in c_resp.text.lower() or "opening" in c_resp.text.lower()
                ):
                    careers_url = str(c_resp.url)
                    break
            except Exception:
                continue

    if careers_url:
        record.careersUrl = careers_url
        record.set_field_source("careersUrl", careers_url, "official")
        use_browser = browser is not None and any(ats in careers_url.lower() for ats in PUBLIC_ATS_DOMAINS)
        c_final, c_html = fetch_html_with_fallback(
            client, browser, careers_url, logs, allow_browser=use_browser
        )
        if c_html:
            record.careersUrl = c_final
            extracted_jobs = _extract_jobs_from_html(c_html, c_final)
            if extracted_jobs:
                existing_keys = {(j.title.lower(), j.roleType) for j in record.openings}
                for j in extracted_jobs:
                    if (j.title.lower(), j.roleType) not in existing_keys:
                        record.openings.append(j)
                        existing_keys.add((j.title.lower(), j.roleType))

    if not record.founders:
        about_url = None
        for a in soup.find_all("a", href=True):
            if "about" in a["href"].lower() or "team" in a["href"].lower():
                about_url = urljoin(record.website, a["href"])
                break
        if about_url:
            _, a_html = fetch_html_with_fallback(client, None, about_url, logs, allow_browser=False)
            if a_html:
                a_text = clean_text(BeautifulSoup(a_html, "lxml").get_text(" ", strip=True))
                found = extract_founders(a_text[:5000])
                if found:
                    record.founders = found
                    record.set_field_source("founders", about_url, "official")

    if record.website not in record.sourceUrls:
        record.sourceUrls.append(record.website)

    return record
