from __future__ import annotations

from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse
import re

NCR_CITIES = [
    "Delhi",
    "Gurugram",
    "Noida",
    "Faridabad",
    "Greater Noida",
]

CITY_PATTERNS = [
    ("Greater Noida", re.compile(r"\bgreater\s+noida\b", re.IGNORECASE)),
    ("Gurugram", re.compile(r"\b(gurugram|gurgaon)\b", re.IGNORECASE)),
    ("Noida", re.compile(r"\bnoida\b", re.IGNORECASE)),
    ("Faridabad", re.compile(r"\bfaridabad\b", re.IGNORECASE)),
    ("Delhi", re.compile(r"\b(new\s+delhi|delhi)\b", re.IGNORECASE)),
]

NOISE_DOMAINS = {
    "inc42.com",
    "yourstory.com",
    "entrackr.com",
    "news.google.com",
    "google.com",
    "linkedin.com",
    "twitter.com",
    "x.com",
    "facebook.com",
    "instagram.com",
    "youtube.com",
    "youtu.be",
    "crunchbase.com",
    "tracxn.com",
    "pitchbook.com",
    "wikipedia.org",
    "startupindia.gov.in",
    "economictimes.indiatimes.com",
    "livemint.com",
    "moneycontrol.com",
    "business-standard.com",
    "vccircle.com",
    "techcrunch.com",
    "blume.vc",
    "peakxv.com",
    "elevationcapital.com",
    "indiaquotient.in",
    "100x.vc",
    "ycombinator.com",
    "delhincrstartupmap.com",
    "delhistartupmap.com",
    "mantisai.in",
    "fundingwatcher.com",
    "indianstartupnews.com",
    "apple.com",
    "play.google.com",
    "github.com",
    "medium.com",
    "substack.com",
    "whatsapp.com",
    "t.me",
    "indiaai.gov.in",
    "ascendants.in",
    "businessinsider.in",
    "forbesindia.com",
    "financialexpress.com",
    "thehindu.com",
    "indianexpress.com",
    "timesofindia.indiatimes.com",
    "brandforce.com",
    "godaddy.com",
    "sedo.com",
    "dan.com",
    "hugedomains.com",
    "afternic.com",
    "thekredible.com",
    "quintype.com",
    "chatgpt.com",
    "openai.com",
    "businessworld.in",
    "bwdisrupt.com",
    "mmactiv.in",
    "aninews.in",
    "disqus.com",
    "wordpress.org",
    "cloudflare.com",
    "schema.org",
    "w3.org",
    "forms.gle",
    "docs.google.com",
}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


CORE_TECH_KEYWORDS = (
    "ai",
    "saas",
    "it services",
    "software",
    "fintech",
    "finance technology",
    "deeptech",
    "hardware",
    "internet of things",
    "iot",
    "analytics",
    "cyber",
    "security solutions",
    "telecommunication",
    "cloud",
    "edtech",
    "healthtech",
    "cleantech",
    "green technology",
    "mobility",
    "ev",
    "gaming",
    "proptech",
    "robotics",
    "blockchain",
    "ar ",
    "vr ",
    "biotech",
    "nanotech",
    "computer",
    "electronics",
    "technology",
    "tech",
    "digital",
    "data",
)


def is_core_tech_industry(industry: Optional[str]) -> bool:
    if not industry:
        return False
    ind = industry.lower().strip()
    if "e-commerce" in ind or "ecommerce" in ind or ind == "e-commerce & d2c":
        return False
    return any(kw in ind for kw in CORE_TECH_KEYWORDS)


def detect_ncr_city(text: str) -> Optional[str]:
    if not text:
        return None
    for canonical, pattern in CITY_PATTERNS:
        if pattern.search(text):
            return canonical
    return None


def normalize_company_name(name: str) -> str:
    # Strip legal entity suffixes only so distinct companies (e.g. "India IVF" vs "IVF",
    # or "Alpha Labs" vs "Alpha Solutions") do not falsely collide.
    cleaned = re.sub(
        r"\b(private|pvt|limited|ltd|inc|llp|corp|corporation|llc)\b",
        "",
        name.lower(),
    )
    cleaned = re.sub(r"[^a-z0-9]+", "", cleaned)
    return cleaned.strip()


def extract_domain(url: Optional[str]) -> Optional[str]:
    if not url:
        return None
    try:
        parsed = urlparse(url if "://" in url else f"https://{url}")
        host = parsed.netloc.lower().strip()
        if host.startswith("www."):
            host = host[4:]
        return host or None
    except Exception:
        return None


def normalize_website_url(url: Optional[str]) -> Optional[str]:
    if not url:
        return None
    u = url.strip()
    if not u:
        return None
    if not u.startswith(("http://", "https://")):
        u = f"https://{u}"
    if not is_likely_company_domain(u):
        return None
    parsed = urlparse(u)
    return f"{parsed.scheme}://{parsed.netloc}/"


def is_likely_company_domain(url: Optional[str]) -> bool:
    domain = extract_domain(url)
    if not domain:
        return False
    for noise in NOISE_DOMAINS:
        if domain == noise or domain.endswith(f".{noise}"):
            return False
    return "." in domain


@dataclass
class FundingEventRecord:
    sourceUrl: str
    stage: Optional[str] = None
    amount: Optional[str] = None
    announcedAt: Optional[str] = None
    investors: List[str] = field(default_factory=list)
    sourceName: Optional[str] = None

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class JobRecord:
    title: str
    roleType: str  # "internship" | "fresher" | "backend" | "frontend" | "fullstack" | "ai_ml" | "swe"
    sourceUrl: str
    classification: str = "verified_active"  # "verified_active" | "recent_announcement" | "historical" | "potential_signal"
    location: Optional[str] = None
    url: Optional[str] = None
    postedDate: Optional[str] = None

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class StartupRecord:
    name: str
    location: str
    website: Optional[str] = None
    cin: Optional[str] = None
    industry: Optional[str] = None
    description: Optional[str] = None
    founders: List[str] = field(default_factory=list)
    fundingStage: Optional[str] = None
    fundingAmount: Optional[str] = None
    fundingDate: Optional[str] = None  # ISO 8601 string or None
    investors: List[str] = field(default_factory=list)
    careersUrl: Optional[str] = None
    operatingStatus: str = "unknown"  # "verified_active" | "inactive" | "unknown"
    openings: List[JobRecord] = field(default_factory=list)
    fundingEvents: List[FundingEventRecord] = field(default_factory=list)
    sourceUrls: List[str] = field(default_factory=list)
    fieldSources: Dict[str, Dict[str, Any]] = field(default_factory=dict)
    lastEnrichStatus: Optional[str] = None

    def set_field_source(
        self,
        field_name: str,
        source_url: str,
        source_type: str = "third_party",
    ) -> None:
        if not source_url:
            return
        existing = self.fieldSources.get(field_name)
        if existing and existing.get("sourceType") == "official" and source_type != "official":
            return
        self.fieldSources[field_name] = {
            "sourceUrl": source_url,
            "sourceType": source_type,
            "collectedAt": now_iso(),
        }

    def to_dict(self) -> dict:
        data = asdict(self)
        data["normalizedName"] = normalize_company_name(self.name)
        data["domain"] = extract_domain(self.website)
        return data
