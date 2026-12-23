from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import sys
from typing import Any, Dict, List, Set, Tuple

import httpx

from enrichment import _extract_jobs_from_html, enrich_startup
from models import (
    NCR_CITIES,
    StartupRecord,
    extract_domain,
    is_core_tech_industry,
    normalize_company_name,
)
from sources import (
    DEFAULT_HEADERS,
    BrowserHelper,
    collect_google_news_rss,
    collect_indianstartupnews,
    collect_publication_feeds,
    collect_startup_india,
    collect_startuptalky,
    collect_vc_portfolios,
)
from sources_directories import (
    collect_careerlift,
    collect_delhi_ncr_startup_map,
    collect_delhi_startup_map,
    collect_delhi_tech_map_vercel,
    collect_devsunite,
    collect_fundingwatcher,
    collect_growthlist,
    collect_gullyhire,
    collect_indian_startup_map,
    collect_instahyre,
    collect_internshala,
    collect_linkedin_jobs,
    collect_mantis,
    collect_unstop_jobs,
    collect_useastra,
    collect_wellfound,
    collect_yc_directory,
    probe_restricted_sources,
)

ALL_SOURCES = [
    "google_news",
    "yc_directory",
    "delhi_ncr_startup_map",
    "delhi_startup_map",
    "delhi_tech_map_vercel",
    "indian_startup_map",
    "mantis",
    "fundingwatcher",
    "entrackr",
    "inc42",
    "yourstory",
    "vc_portfolios",
    "startup_india",
    "devsunite",
    "indianstartupnews",
    "startuptalky",
    "growthlist",
    "useastra",
    "economictimes",
    "livemint",
    "linkedin_jobs",
    "unstop_jobs",
    "gullyhire",
    "wellfound",
    "careerlift",
    "internshala",
    "instahyre",
]


def _matches_since_date(rec: StartupRecord, since_date: str) -> bool:
    if not since_date:
        return True
    funding_dates = [
        d for d in ([rec.fundingDate] + [ev.announcedAt for ev in rec.fundingEvents]) if d
    ]
    if funding_dates:
        return max(funding_dates) >= since_date
    job_dates = [j.postedDate for j in rec.openings if j.postedDate]
    if job_dates:
        return max(job_dates) >= since_date
    return False


def merge_records(records: List[StartupRecord]) -> Tuple[List[StartupRecord], int]:
    merged: Dict[str, StartupRecord] = {}
    by_norm: Dict[str, str] = {}
    by_domain: Dict[str, str] = {}
    duplicates_merged = 0

    for rec in records:
        norm = normalize_company_name(rec.name)
        if not norm:
            continue
        domain = extract_domain(rec.website)
        key = domain or norm

        existing_key = by_norm.get(norm) or (by_domain.get(domain) if domain else None)

        if not existing_key:
            merged[key] = rec
            by_norm[norm] = key
            if domain:
                by_domain[domain] = key
            continue

        duplicates_merged += 1
        cur = merged[existing_key]
        if not cur.website and rec.website:
            cur.website = rec.website
            if domain:
                by_domain[domain] = existing_key
        if not cur.cin and rec.cin:
            cur.cin = rec.cin
        if not cur.industry and rec.industry:
            cur.industry = rec.industry
        if rec.description and (not cur.description or len(rec.description) > len(cur.description)):
            cur.description = rec.description
        if not cur.fundingStage and rec.fundingStage:
            cur.fundingStage = rec.fundingStage
        if not cur.fundingAmount and rec.fundingAmount:
            cur.fundingAmount = rec.fundingAmount
        if not cur.fundingDate and rec.fundingDate:
            cur.fundingDate = rec.fundingDate
        if not cur.careersUrl and rec.careersUrl:
            cur.careersUrl = rec.careersUrl
        if cur.operatingStatus == "unknown" and rec.operatingStatus != "unknown":
            cur.operatingStatus = rec.operatingStatus
        if rec.lastEnrichStatus and not cur.lastEnrichStatus:
            cur.lastEnrichStatus = rec.lastEnrichStatus

        for f in rec.founders:
            if f not in cur.founders:
                cur.founders.append(f)
        for inv in rec.investors:
            if inv not in cur.investors:
                cur.investors.append(inv)
        for src in rec.sourceUrls:
            if src and src not in cur.sourceUrls:
                cur.sourceUrls.append(src)

        existing_events = {e.sourceUrl for e in cur.fundingEvents}
        for ev in rec.fundingEvents:
            if ev.sourceUrl not in existing_events:
                cur.fundingEvents.append(ev)
                existing_events.add(ev.sourceUrl)

        existing_jobs = {(j.title.lower(), j.roleType) for j in cur.openings}
        for job in rec.openings:
            if (job.title.lower(), job.roleType) not in existing_jobs:
                cur.openings.append(job)
                existing_jobs.add((job.title.lower(), job.roleType))

        for k, v in rec.fieldSources.items():
            cur.set_field_source(k, v.get("sourceUrl", ""), v.get("sourceType", "third_party"))

    return list(merged.values()), duplicates_merged


def _enrich_worker(rec: StartupRecord, allow_search_website: bool) -> Tuple[StartupRecord, List[str]]:
    local_logs: List[str] = []
    with httpx.Client(headers=DEFAULT_HEADERS, timeout=5.5) as client:
        enriched = enrich_startup(
            rec,
            client,
            None,
            local_logs,
            allow_search_website=allow_search_website,
        )
    return enriched, local_logs


def main() -> None:
    parser = argparse.ArgumentParser(description="NCR Startup Scout collector")
    parser.add_argument("--cities", default=",".join(NCR_CITIES))
    parser.add_argument("--sources", default=",".join(ALL_SOURCES))
    parser.add_argument("--query", default="")
    parser.add_argument("--since-date", default="", help="Keep only tech startups active/funded on or after YYYY-MM-DD")
    parser.add_argument("--max-total", type=int, default=0, help="0 = no arbitrary total limit")
    parser.add_argument("--batch-size", type=int, default=60, help="Enrichment batch size (up to 80)")
    parser.add_argument("--ism-detail-limit", type=int, default=200, help="Detail pages to fetch from indianstartupmap.com")
    parser.add_argument("--enrich-website-cap", type=int, default=240, help="Max websites to crawl per run (0 = all)")
    parser.add_argument("--no-enrich", action="store_true")
    parser.add_argument("--force-refresh", action="store_true")
    parser.add_argument("--skip-websites-file", default="")
    parser.add_argument("--output-file", default="")
    args = parser.parse_args()

    cities = [c.strip() for c in args.cities.split(",") if c.strip() in NCR_CITIES]
    if not cities:
        cities = list(NCR_CITIES)
    sources = [s.strip() for s in args.sources.split(",") if s.strip()]
    batch_size = min(max(args.batch_size, 1), 80)

    cached_domains: Set[str] = set()
    if args.skip_websites_file and not args.force_refresh:
        try:
            with open(args.skip_websites_file, "r", encoding="utf-8") as fh:
                cached_domains = {str(x).lower().strip() for x in json.load(fh)}
        except Exception:
            cached_domains = set()

    logs: List[str] = []
    source_metrics: Dict[str, Any] = {}
    browser = BrowserHelper(logs)
    raw_records: List[StartupRecord] = []

    try:
        with httpx.Client(headers=DEFAULT_HEADERS, timeout=12.0) as client:
            if "delhi_ncr_startup_map" in sources:
                raw_records.extend(
                    collect_delhi_ncr_startup_map(client, cities, args.query, logs, source_metrics)
                )

            if "delhi_startup_map" in sources:
                raw_records.extend(
                    collect_delhi_startup_map(client, cities, args.query, logs, source_metrics)
                )

            if "delhi_tech_map_vercel" in sources:
                raw_records.extend(
                    collect_delhi_tech_map_vercel(client, cities, args.query, logs, source_metrics)
                )

            if "indian_startup_map" in sources:
                raw_records.extend(
                    collect_indian_startup_map(
                        client,
                        cities,
                        args.query,
                        logs,
                        source_metrics,
                        detail_limit=args.ism_detail_limit,
                    )
                )

            if "yc_directory" in sources:
                raw_records.extend(
                    collect_yc_directory(client, cities, args.query, logs, source_metrics)
                )

            if "mantis" in sources:
                raw_records.extend(
                    collect_mantis(client, cities, args.query, logs, source_metrics)
                )

            if "fundingwatcher" in sources:
                raw_records.extend(
                    collect_fundingwatcher(client, cities, args.query, logs, source_metrics)
                )

            if "devsunite" in sources:
                raw_records.extend(
                    collect_devsunite(client, cities, args.query, logs, source_metrics)
                )

            if "google_news" in sources:
                raw_records.extend(
                    collect_google_news_rss(
                        client,
                        cities,
                        sources,
                        args.query,
                        per_city_limit=30,
                        logs=logs,
                        metrics=source_metrics,
                    )
                )

            pub_sources = [s for s in sources if s in ("entrackr", "inc42", "yourstory", "economictimes", "livemint")]
            if pub_sources:
                raw_records.extend(
                    collect_publication_feeds(
                        client,
                        cities,
                        pub_sources,
                        args.query,
                        logs=logs,
                        metrics=source_metrics,
                    )
                )

            if "vc_portfolios" in sources:
                raw_records.extend(
                    collect_vc_portfolios(
                        client,
                        cities,
                        args.query,
                        logs=logs,
                        metrics=source_metrics,
                    )
                )

            if "startup_india" in sources:
                raw_records.extend(
                    collect_startup_india(
                        browser,
                        cities,
                        args.query,
                        logs=logs,
                        metrics=source_metrics,
                    )
                )

            since_date = args.since_date.strip()
            if "indianstartupnews" in sources:
                raw_records.extend(
                    collect_indianstartupnews(
                        client,
                        cities,
                        args.query,
                        logs=logs,
                        metrics=source_metrics,
                        since_date=since_date or None,
                    )
                )

            if "startuptalky" in sources:
                raw_records.extend(
                    collect_startuptalky(
                        client,
                        cities,
                        args.query,
                        logs=logs,
                        metrics=source_metrics,
                        since_date=since_date or None,
                    )
                )

            if "growthlist" in sources:
                raw_records.extend(
                    collect_growthlist(client, cities, args.query, logs, source_metrics)
                )

            if "useastra" in sources:
                raw_records.extend(
                    collect_useastra(client, cities, args.query, logs, source_metrics)
                )

            if "linkedin_jobs" in sources:
                raw_records.extend(
                    collect_linkedin_jobs(client, cities, args.query, logs, source_metrics)
                )

            if "unstop_jobs" in sources:
                raw_records.extend(
                    collect_unstop_jobs(client, cities, args.query, logs, source_metrics)
                )

            if "gullyhire" in sources:
                raw_records.extend(
                    collect_gullyhire(client, cities, args.query, logs, source_metrics)
                )

            if "wellfound" in sources:
                raw_records.extend(
                    collect_wellfound(client, cities, args.query, logs, source_metrics)
                )

            if "careerlift" in sources:
                raw_records.extend(
                    collect_careerlift(client, cities, args.query, logs, source_metrics)
                )

            if "internshala" in sources:
                raw_records.extend(
                    collect_internshala(client, cities, args.query, logs, source_metrics)
                )

            if "instahyre" in sources:
                raw_records.extend(
                    collect_instahyre(client, cities, args.query, logs, source_metrics)
                )

            probe_restricted_sources(client, logs, source_metrics)

        deduped, dups_merged = merge_records(raw_records)
        deduped = [r for r in deduped if is_core_tech_industry(r.industry)]
        if args.since_date.strip():
            before_date = len(deduped)
            deduped = [r for r in deduped if _matches_since_date(r, args.since_date.strip())]
            logs.append(f"[filter] since {args.since_date.strip()}: {before_date} -> {len(deduped)} tech startups")
        if args.max_total > 0:
            deduped = deduped[: args.max_total]

        logs.append(
            f"[merge] {len(raw_records)} raw -> {len(deduped)} unique NCR startups ({dups_merged} duplicates merged)"
        )

        cached_skipped = 0
        if not args.no_enrich and deduped:
            to_enrich: List[StartupRecord] = []
            already_cached: List[StartupRecord] = []
            for rec in deduped:
                dom = extract_domain(rec.website)
                norm = normalize_company_name(rec.name)
                if not args.force_refresh and ((dom and dom in cached_domains) or norm in cached_domains):
                    cached_skipped += 1
                    already_cached.append(rec)
                elif rec.website:
                    to_enrich.append(rec)
                else:
                    already_cached.append(rec)

            # Cap per-run live HTTP website crawling if specified (remaining websites will be enriched in subsequent runs)
            if args.enrich_website_cap > 0 and len(to_enrich) > args.enrich_website_cap:
                already_cached.extend(to_enrich[args.enrich_website_cap:])
                to_enrich = to_enrich[: args.enrich_website_cap]

            # Process in successive batches up to batch_size (<= 80)
            enriched_all: List[StartupRecord] = list(already_cached)
            for start in range(0, len(to_enrich), batch_size):
                batch = to_enrich[start : start + batch_size]
                batch_no = (start // batch_size) + 1
                logs.append(f"[batch {batch_no}] enriching {len(batch)} startups...")
                with ThreadPoolExecutor(max_workers=16) as pool:
                    futures = [
                        pool.submit(_enrich_worker, rec, False)
                        for rec in batch
                    ]
                    for fut in as_completed(futures):
                        try:
                            rec_out, worker_logs = fut.result()
                            enriched_all.append(rec_out)
                            logs.extend(worker_logs)
                        except Exception:
                            continue

            deduped, extra_dups = merge_records(enriched_all)
            dups_merged += extra_dups

            # Playwright fallback for up to 12 startups with careersUrl but 0 HTTP-extracted openings
            js_candidates = [
                r for r in deduped if r.careersUrl and not any(j.classification == "verified_active" for j in r.openings)
            ][:12]
            for rec in js_candidates:
                _, c_html = browser.fetch_page(rec.careersUrl, timeout_ms=8000)
                if c_html:
                    extracted = _extract_jobs_from_html(c_html, rec.careersUrl)
                    if extracted:
                        existing_jobs = {(j.title.lower(), j.roleType) for j in rec.openings}
                        for j in extracted:
                            if (j.title.lower(), j.roleType) not in existing_jobs:
                                rec.openings.append(j)
                                existing_jobs.add((j.title.lower(), j.roleType))
    finally:
        browser.close()

    verified_active_jobs = sum(
        1 for r in deduped if any(j.classification == "verified_active" for j in r.openings)
    )
    historical_or_signal_jobs = sum(
        1
        for r in deduped
        if any(j.classification in ("historical", "recent_announcement", "potential_signal") for j in r.openings)
    )
    failed_enrich = sum(
        1 for r in deduped if r.lastEnrichStatus in ("timeout", "ssl_error", "http_error")
    )

    summary_metrics = {
        "rawDiscovered": len(raw_records),
        "uniqueCompanies": len(deduped),
        "duplicatesMerged": dups_merged,
        "cachedWebsitesSkipped": cached_skipped,
        "withWebsites": sum(1 for r in deduped if r.website),
        "withVerifiedWebsites": sum(1 for r in deduped if r.lastEnrichStatus == "ok"),
        "withCareersPages": sum(1 for r in deduped if r.careersUrl),
        "withVerifiedActiveVacancies": verified_active_jobs,
        "withHistoricalOrSignalHiring": historical_or_signal_jobs,
        "failedWebsiteChecks": failed_enrich,
        "perSource": source_metrics,
    }

    payload = {
        "runStats": {
            "cities": cities,
            "sources": sources,
            "query": args.query,
            "batchSize": batch_size,
            "discovered": len(deduped),
        },
        "metrics": summary_metrics,
        "logs": logs,
        "startups": [r.to_dict() for r in deduped],
    }

    encoded = json.dumps(payload, ensure_ascii=False)
    if args.output_file:
        with open(args.output_file, "w", encoding="utf-8") as fh:
            fh.write(encoded)
    else:
        sys.stdout.write(encoded)


if __name__ == "__main__":
    main()
