from __future__ import annotations

from datetime import datetime
from email.utils import parsedate_to_datetime
import json
import re
from typing import List, Optional, Tuple
from urllib.parse import urljoin, urlparse

from bs4 import BeautifulSoup

from models import (
    FundingEventRecord,
    JobRecord,
    StartupRecord,
    detect_ncr_city,
    extract_domain,
    is_likely_company_domain,
    normalize_company_name,
)

# Funding amount patterns like "$5M", "$12.5 million", "INR 25 Cr", "Rs 10 crore", "₹50 Cr"
AMOUNT_PATTERN = re.compile(
    r"(?:(?:\$|US\$|USD)\s?\d+(?:\.\d+)?\s?(?:million|mn|m|billion|bn|b|k)\b"
    r"|(?:₹|INR|Rs\.?)\s?\d+(?:\.\d+)?\s?(?:crore|cr|lakh|lakhs|million|mn|m)\b)",
    re.IGNORECASE,
)

STAGE_PATTERNS = [
    ("Series C+", re.compile(r"\bseries\s+[cdefg]\b", re.IGNORECASE)),
    ("Series B", re.compile(r"\bseries\s+b\b", re.IGNORECASE)),
    ("Pre-Series A", re.compile(r"\bpre[-\s]?series\s+a\b", re.IGNORECASE)),
    ("Series A", re.compile(r"\bseries\s+a\b", re.IGNORECASE)),
    ("Pre-Seed", re.compile(r"\bpre[-\s]?seed\b", re.IGNORECASE)),
    ("Seed", re.compile(r"\b(?:extended\s+)?seed(?:\s+round|\s+funding|\s+stage)?\b", re.IGNORECASE)),
    ("Bridge", re.compile(r"\bbridge\s+round\b", re.IGNORECASE)),
    ("Debt", re.compile(r"\b(?:venture\s+)?debt\b", re.IGNORECASE)),
    ("Angel", re.compile(r"\bangel\s+(?:round|funding|investment)\b", re.IGNORECASE)),
    ("Grant", re.compile(r"\bgrant\b", re.IGNORECASE)),
]

NON_NCR_CITY_BASED = re.compile(
    r"\b(?:bengaluru|bangalore|mumbai|hyderabad|chennai|pune|kolkata|ahmedabad|jaipur|kochi|surat|chandigarh|indore|lucknow)[-\s]based\b",
    re.IGNORECASE,
)

INDUSTRY_KEYWORDS = {
    "Fintech": ["fintech", "payments", "lending", "credit", "neobank", "insurtech", "wealth", "upi", "banking"],
    "AI & SaaS": ["saas", "artificial intelligence", "generative ai", "ai platform", "b2b software", "cloud", "enterprise software", "devtools", "llm"],
    "E-commerce & D2C": ["d2c", "direct-to-consumer", "ecommerce", "e-commerce", "quick commerce", "retail", "beauty", "apparel", "fashion", "marketplace"],
    "Healthtech": ["healthtech", "healthcare", "telemedicine", "diagnostics", "medtech", "pharma", "wellness", "hospital"],
    "Edtech": ["edtech", "learning", "upskilling", "skilling", "education", "test prep"],
    "Mobility & EV": ["electric vehicle", "ev ", "mobility", "battery", "charging", "fleet", "logistics", "supply chain"],
    "CleanTech & Climate": ["cleantech", "climate", "solar", "renewable", "carbon", "sustainability", "waste"],
    "Foodtech & Agritech": ["agritech", "foodtech", "cloud kitchen", "f&b", "beverage", "snack", "dairy"],
    "Deeptech & Hardware": ["deeptech", "robotics", "drone", "semiconductor", "iot", "space", "biotech", "hardware"],
    "Proptech": ["proptech", "real estate", "co-living", "housing"],
    "Gaming & Media": ["gaming", "esports", "creator", "media", "ott"],
}

# Headline patterns:
# 1. "... startup/firm/platform <Company> raises/secures/... "
# 2. "<City>-based <Company> raises/secures/... " or "<Company> raises/secures/..."
FUNDING_VERBS = r"(?:raises|secures|bags|snags|closes|gets|nets|lands|announces|receives|acquires|picks\s+up|rakes\s+in|launches|opens|expands|is\s+hiring|hires|to\s+hire)"
COMPANY_NAME_TOKEN = r"[A-Za-z0-9][A-Za-z0-9&.\-']*"
HEADLINE_COMPANY_PATTERNS = [
    re.compile(
        rf"^.*?\b(?:startup|start-up|platform|firm|company|brand|maker|provider|venture|fintech|healthtech|edtech|agritech|proptech|wealthtech|insurtech|cleantech|deeptech)\s+"
        rf"({COMPANY_NAME_TOKEN}(?:\s+{COMPANY_NAME_TOKEN}){{0,3}}?)\s+"
        rf"{FUNDING_VERBS}\b",
        re.IGNORECASE,
    ),
    re.compile(
        rf"^(?:Exclusive|Breaking|Funding Alert)?\s*[:\-–]?\s*(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?[-\s]based\s+)?"
        rf"([A-Z][A-Za-z0-9&.\-']+(?:\s+{COMPANY_NAME_TOKEN}){{0,3}}?)\s+"
        rf"{FUNDING_VERBS}\b"
    ),
]

FOUNDED_BY_PATTERN = re.compile(
    r"(?:founded|co-founded)\s+(?:in\s+\d{4}\s+)?by\s+([A-Z][a-zA-Z.]+(?:\s+[A-Z][a-zA-Z.]+){1,2}(?:(?:\s*,\s*|\s+and\s+)[A-Z][a-zA-Z.]+(?:\s+[A-Z][a-zA-Z.]+){1,2}){0,3})",
    re.IGNORECASE,
)

INVESTORS_PATTERN = re.compile(
    r"(?:led\s+by|participation\s+from(?:\s+existing\s+investors)?(?:\s+including)?|backed\s+by|investors\s+including|from\s+(?:existing\s+investors\s+)?(?:including\s+)?)\s*([A-Z][A-Za-z0-9&.\-'\s,]+?)(?:\.|;|,?\s+which|\s+to\s+use|\s+for\s+|\s+in\s+its|$)"
)


def clean_text(text: Optional[str]) -> str:
    if not text:
        return ""
    return re.sub(r"\s+", " ", text).strip()


def parse_date_to_iso(date_str: Optional[str]) -> Optional[str]:
    if not date_str:
        return None
    date_str = date_str.strip()
    try:
        dt = parsedate_to_datetime(date_str)
        return dt.date().isoformat()
    except Exception:
        pass
    for fmt in (
        "%Y-%m-%d",
        "%Y-%m-%dT%H:%M:%S%z",
        "%Y-%m-%dT%H:%M:%SZ",
        "%B %d, %Y",
        "%b %d, %Y",
        "%d %B %Y",
        "%d %b %Y",
        "%b %Y",
        "%B %Y",
    ):
        try:
            dt = datetime.strptime(date_str[:25].strip(), fmt)
            return dt.date().isoformat()
        except Exception:
            continue
    iso_match = re.search(r"(\d{4}-\d{2}-\d{2})", date_str)
    if iso_match:
        return iso_match.group(1)
    return None


def detect_stage(text: str) -> Optional[str]:
    if not text:
        return None
    for label, pattern in STAGE_PATTERNS:
        if pattern.search(text):
            return label
    return None


def detect_amount(text: str) -> Optional[str]:
    if not text:
        return None
    m = AMOUNT_PATTERN.search(text)
    if not m:
        return None
    return clean_text(m.group(0))


def detect_industry(text: str) -> Optional[str]:
    if not text:
        return None
    lower = f" {text.lower()} "
    best_industry = None
    best_hits = 0
    for industry, keywords in INDUSTRY_KEYWORDS.items():
        hits = sum(1 for kw in keywords if kw in lower)
        if hits > best_hits:
            best_hits = hits
            best_industry = industry
    return best_industry


def extract_company_name_from_headline(headline: str) -> Optional[str]:
    if not headline:
        return None
    title = re.sub(r"\s+[-–|]\s+[^-–|]+$", "", headline).strip()
    for pat in HEADLINE_COMPANY_PATTERNS:
        m = pat.search(title)
        if m:
            candidate = clean_text(m.group(1))
            # Strip any residual "<Descriptor> startup/platform/firm " prefix
            candidate = re.sub(
                r"^(?:[A-Za-z\-]+\s+){0,3}?(?:startup|start-up|platform|firm|company|brand|maker|provider|venture)\s+",
                "",
                candidate,
                flags=re.IGNORECASE,
            ).strip()
            if not candidate or len(candidate) < 2:
                continue
            if not candidate[0].isupper() and not candidate[0].isdigit():
                continue
            lower_c = candidate.lower()
            bad_exact = {"india", "indian", "startup", "startups", "india startup", "delhi", "noida", "gurugram", "gurgaon", "faridabad", "greater noida"}
            bad_prefixes = ("indian ", "india ", "delhi ", "gurugram ", "gurgaon ", "noida ", "this ", "the ", "how ", "why ", "startup ", "for ")
            if lower_c in bad_exact or "startup" in lower_c or lower_c.startswith(bad_prefixes):
                continue
            return candidate
    return None


def extract_founders(text: str) -> List[str]:
    if not text:
        return []
    m = FOUNDED_BY_PATTERN.search(text)
    if not m:
        return []
    raw = m.group(1)
    parts = re.split(r"\s*,\s*|\s+and\s+", raw)
    founders = []
    for part in parts:
        p = clean_text(part).strip(".,;:")
        # Must look like 2-3 capitalized words (person name)
        words = p.split()
        if 2 <= len(words) <= 3 and all(w[0].isupper() for w in words if w):
            if p not in founders:
                founders.append(p)
    return founders[:5]


def extract_investors(text: str) -> List[str]:
    if not text:
        return []
    investors: List[str] = []
    for m in INVESTORS_PATTERN.finditer(text):
        raw = m.group(1)
        # Split on comma / 'and'
        parts = re.split(r"\s*,\s*|\s+and\s+", raw)
        for part in parts:
            inv = clean_text(part).strip(".,;:")
            # Keep short plausible entity names
            if 2 <= len(inv) <= 45 and not inv.lower().startswith(("the ", "a ", "an ", "its ", "other ")):
                if inv not in investors:
                    investors.append(inv)
        if len(investors) >= 6:
            break
    return investors[:6]


def extract_website_from_article(soup: BeautifulSoup, company_name: str, article_url: str) -> Optional[str]:
    """Find a plausible company website link inside an article body."""
    norm_company = normalize_company_name(company_name)
    article_domain = extract_domain(article_url)
    candidates: List[Tuple[int, str]] = []

    container = soup.find("article") or soup.find("main") or soup.body
    if not container:
        return None

    for a in container.find_all("a", href=True):
        href = a["href"].strip()
        if not href.startswith(("http://", "https://")):
            continue
        domain = extract_domain(href)
        if not domain or domain == article_domain or not is_likely_company_domain(href):
            continue
        domain_clean = domain.replace("-", "").replace(".", "")
        link_text = clean_text(a.get_text(" ", strip=True)).lower()
        score = 0
        if norm_company and len(norm_company) >= 4 and norm_company in domain_clean:
            score += 10
        if company_name.lower() in link_text and len(link_text) <= len(company_name) + 8:
            score += 6
        parsed = urlparse(href)
        if parsed.path in ("", "/"):
            score += 2
        if score >= 8:
            candidates.append((score, f"{parsed.scheme}://{parsed.netloc}/"))

    if not candidates:
        return None
    candidates.sort(key=lambda x: x[0], reverse=True)
    return candidates[0][1]


def parse_article_html(
    html: str,
    url: str,
    fallback_title: str = "",
    fallback_date: Optional[str] = None,
    target_cities: Optional[List[str]] = None,
) -> Optional[StartupRecord]:
    """Parse a public news article HTML into a StartupRecord if it clearly maps to an NCR startup."""
    soup = BeautifulSoup(html, "lxml")

    # Remove script/style/nav clutter for text inspection
    title = fallback_title
    og_title = soup.find("meta", property="og:title")
    if og_title and og_title.get("content"):
        title = clean_text(og_title["content"])
    elif soup.title and soup.title.string:
        title = clean_text(soup.title.string)

    meta_desc = ""
    for attr in ({"name": "description"}, {"property": "og:description"}):
        tag = soup.find("meta", attrs=attr)
        if tag and tag.get("content"):
            meta_desc = clean_text(tag["content"])
            break

    pub_date = fallback_date
    for attr in (
        {"property": "article:published_time"},
        {"name": "publish-date"},
        {"name": "date"},
    ):
        tag = soup.find("meta", attrs=attr)
        if tag and tag.get("content"):
            parsed = parse_date_to_iso(tag["content"])
            if parsed:
                pub_date = parsed
                break

    # Also check JSON-LD for datePublished / description
    for script in soup.find_all("script", type="application/ld+json"):
        try:
            data = json.loads(script.string or "")
            items = data if isinstance(data, list) else [data]
            for item in items:
                if isinstance(item, dict) and item.get("datePublished") and not pub_date:
                    pub_date = parse_date_to_iso(str(item["datePublished"]))
        except Exception:
            continue

    article_el = soup.find("article") or soup.find("main") or soup.body
    paragraphs = []
    if article_el:
        for p in article_el.find_all("p"):
            txt = clean_text(p.get_text(" ", strip=True))
            if len(txt) > 35:
                paragraphs.append(txt)
    body_text = " ".join(paragraphs[:10])
    lead_text = f"{title}. {meta_desc}. {' '.join(paragraphs[:2])}"
    combined_text = f"{title}. {meta_desc}. {body_text}"

    # Reject if the lead clearly states the startup is based in a non-NCR city
    if NON_NCR_CITY_BASED.search(lead_text) and not detect_ncr_city(title):
        return None

    location = detect_ncr_city(f"{title} {meta_desc} {' '.join(paragraphs[:4])}")
    if not location:
        return None
    if target_cities and location not in target_cities:
        return None

    company_name = extract_company_name_from_headline(title)
    if not company_name:
        return None

    website = extract_website_from_article(soup, company_name, url)
    description = meta_desc or (paragraphs[0][:300] if paragraphs else None)
    stage = detect_stage(lead_text) or detect_stage(combined_text)
    amount = detect_amount(lead_text) or detect_amount(combined_text)
    industry = detect_industry(combined_text)
    founders = extract_founders(body_text)
    investors = extract_investors(f"{title}. {body_text}")
    parsed_date = parse_date_to_iso(pub_date)

    funding_events: List[FundingEventRecord] = []
    if stage or amount or investors:
        funding_events.append(
            FundingEventRecord(
                stage=stage,
                amount=amount,
                announcedAt=parsed_date,
                investors=list(investors),
                sourceUrl=url,
                sourceName=extract_domain(url),
            )
        )

    openings: List[JobRecord] = []
    if re.search(r"\b(hiring|intern|internship|fresher|engineer|developer|vacanc|openings)\b", title, re.IGNORECASE):
        role_type = "internship" if "intern" in title.lower() else ("fresher" if "fresher" in title.lower() else "swe")
        openings.append(
            JobRecord(
                title=f"Hiring announcement: {title[:110]}",
                roleType=role_type,
                classification="recent_announcement",
                location=location,
                url=url,
                sourceUrl=url,
                postedDate=parsed_date,
            )
        )

    rec = StartupRecord(
        name=company_name,
        location=location,
        website=website,
        industry=industry,
        description=description,
        founders=founders,
        fundingStage=stage,
        fundingAmount=amount,
        fundingDate=parsed_date,
        investors=investors,
        openings=openings,
        fundingEvents=funding_events,
        sourceUrls=[url],
    )
    rec.set_field_source("location", url, "third_party")
    if description:
        rec.set_field_source("description", url, "third_party")
    if stage or amount:
        rec.set_field_source("funding", url, "third_party")
    return rec
