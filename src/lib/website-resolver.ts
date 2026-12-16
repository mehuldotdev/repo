import { prisma } from "@/lib/prisma";

const NOISE_HOST_SUFFIXES = [
  "linkedin.com",
  "internshala.com",
  "unstop.com",
  "devsunite.com",
  "gullyhire.in",
  "carrerlift.in",
  "careerlift.in",
  "wellfound.com",
  "angel.co",
  "useastra.in",
  "glassdoor.com",
  "glassdoor.co.in",
  "ambitionbox.com",
  "naukri.com",
  "indeed.com",
  "foundit.in",
  "monsterindia.com",
  "shine.com",
  "timesjobs.com",
  "cutshort.io",
  "instahyre.com",
  "hirist.tech",
  "zaubacorp.com",
  "tofler.in",
  "tracxn.com",
  "crunchbase.com",
  "pitchbook.com",
  "justdial.com",
  "indiamart.com",
  "sulekha.com",
  "instagram.com",
  "facebook.com",
  "twitter.com",
  "x.com",
  "youtube.com",
  "youtu.be",
  "github.com",
  "medium.com",
  "substack.com",
  "wikipedia.org",
  "wikidata.org",
  "whatsapp.com",
  "t.me",
  "apple.com",
  "play.google.com",
  "google.com",
  "duckduckgo.com",
  "bing.com",
  "reddit.com",
  "quora.com",
  "ycombinator.com",
  "startupindia.gov.in",
  "gov.in",
  "nic.in",
  "yourstory.com",
  "inc42.com",
  "entrackr.com",
  "fundingwatcher.com",
  "thecompanycheck.com",
  "falconebiz.com",
  "allindiaitr.com",
  "easyleadz.com",
  "apollo.io",
  "rocketreach.co",
  "signalhire.com",
  "zoominfo.com",
  "clutch.co",
  "goodfirms.co",
];

const LEGAL_OR_GENERIC_WORDS = new Set([
  "private",
  "limited",
  "pvt",
  "ltd",
  "opc",
  "inc",
  "llp",
  "llc",
  "corp",
  "corporation",
  "india",
  "technologies",
  "technology",
  "tech",
  "solutions",
  "solution",
  "consulting",
  "services",
  "ventures",
  "systems",
  "system",
  "digital",
  "group",
  "studios",
  "studio",
  "labs",
  "lab",
  "innovations",
  "innovation",
  "innovative",
  "software",
  "global",
  "enterprises",
  "academy",
  "offshore",
  "development",
  "ai",
  "the",
  "and",
  "for",
  "in",
  "of",
]);

function isNoiseHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^www\./, "");
  if (!h || !h.includes(".")) return true;
  return NOISE_HOST_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}

function cleanCompanyBase(rawName: string): {
  displayName: string;
  explicitDomain: string | null;
  fullSlug: string;
  coreSlug: string;
  brandTokens: string[];
} {
  const noTagline = rawName.split(/\s+[-–|]\s+/)[0] ?? rawName;
  const displayName = noTagline
    .replace(/[®™©]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\bin\s+india\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();

  const domMatch = displayName.match(
    /\b([a-z0-9-]+\.(?:com|in|ai|io|co|co\.in|tech|dev|org|net))\b/i
  );
  const explicitDomain = domMatch ? domMatch[1].toLowerCase() : null;

  const words = displayName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);

  const nonLegalWords = words.filter(
    (w) => !["private", "limited", "pvt", "ltd", "opc", "inc", "llp", "llc", "corp"].includes(w)
  );
  const coreWords = words.filter((w) => !LEGAL_OR_GENERIC_WORDS.has(w));
  const brandTokens = (coreWords.length > 0 ? coreWords : nonLegalWords).filter(
    (w) => w.length >= 2
  );

  return {
    displayName,
    explicitDomain,
    fullSlug: nonLegalWords.join(""),
    coreSlug: brandTokens.join(""),
    brandTokens,
  };
}

function getHostnameBase(hostname: string): string {
  const h = hostname.toLowerCase().replace(/^www\./, "");
  const cleanCoIn = h.replace(/\.(co|org|com|net)\.in$/, "");
  const parts = cleanCoIn.split(".");
  return (parts.length > 1 ? parts.slice(0, -1).join("") : parts[0]).replace(/[^a-z0-9]/g, "");
}

function domainMatchesCompany(hostname: string, parsed: ReturnType<typeof cleanCompanyBase>): boolean {
  if (isNoiseHost(hostname)) return false;
  if (parsed.explicitDomain) {
    const cleanHost = hostname.toLowerCase().replace(/^www\./, "");
    if (cleanHost === parsed.explicitDomain) return true;
  }
  const sld = getHostnameBase(hostname);
  if (sld.length < 3) return false;
  if (parsed.fullSlug.length >= 4 && (sld === parsed.fullSlug || sld.includes(parsed.fullSlug))) {
    return true;
  }
  if (parsed.coreSlug.length >= 4 && (sld === parsed.coreSlug || sld.includes(parsed.coreSlug))) {
    return true;
  }
  const primary = parsed.brandTokens[0];
  if (primary && primary.length >= 5 && (sld === primary || sld.startsWith(primary))) {
    return true;
  }
  return false;
}

async function fetchAndVerifyHomepage(
  candidateUrl: string,
  parsed: ReturnType<typeof cleanCompanyBase>,
  city: string
): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(candidateUrl, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      },
    });
    clearTimeout(timer);
    if (!res.ok) return null;

    const finalParsed = new URL(res.url);
    if (!domainMatchesCompany(finalParsed.hostname, parsed)) return null;

    const html = (await res.text()).slice(0, 60000);
    if (html.length < 400) return null;

    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
    const ogMatch =
      html.match(/property=["']og:site_name["'][^>]*content=["']([^"']+)["']/i)?.[1] ?? "";
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "";
    const headerBlob = `${titleMatch} ${ogMatch} ${h1Match}`
      .replace(/<[^>]+>/g, " ")
      .toLowerCase();
    const headerNorm = headerBlob.replace(/[^a-z0-9]/g, "");

    const primary = parsed.brandTokens[0] ?? "";
    const brandMatched =
      (parsed.coreSlug.length >= 4 && headerNorm.includes(parsed.coreSlug)) ||
      (primary.length >= 4 && headerBlob.includes(primary));

    if (!brandMatched) return null;

    // Require geo/tech relevance on generic .com domains when company name is short
    const isComOnly = finalParsed.hostname.endsWith(".com") && !parsed.explicitDomain;
    if (isComOnly && parsed.coreSlug.length <= 6) {
      const bodyText = html.replace(/<[^>]+>/g, " ").toLowerCase();
      const geoOrTechHit =
        bodyText.includes(city.toLowerCase()) ||
        /\b(india|delhi|ncr|gurugram|gurgaon|noida|software|ai|platform|saas|analytics|engineering)\b/.test(
          bodyText
        );
      if (!geoOrTechHit) return null;
    }

    return `${finalParsed.protocol}//${finalParsed.hostname}/`;
  } catch {
    return null;
  }
}

function buildProbeUrls(parsed: ReturnType<typeof cleanCompanyBase>): string[] {
  const urls: string[] = [];
  if (parsed.explicitDomain) {
    urls.push(`https://${parsed.explicitDomain}/`);
  }
  const primary = parsed.brandTokens[0] ?? "";
  const hasExplicitAi = /\bai\b/i.test(parsed.displayName);
  if (hasExplicitAi && primary.length >= 3) {
    urls.push(`https://${primary}.ai/`);
    if (parsed.coreSlug.length >= 3 && parsed.coreSlug.length <= 22) {
      urls.push(`https://${parsed.coreSlug}.ai/`);
    }
  }
  if (parsed.fullSlug && parsed.fullSlug.length >= 4 && parsed.fullSlug.length <= 24) {
    urls.push(`https://${parsed.fullSlug}.com/`, `https://${parsed.fullSlug}.in/`);
  }
  if (parsed.coreSlug.length >= 4 && parsed.coreSlug.length <= 22 && parsed.coreSlug !== parsed.fullSlug) {
    urls.push(
      `https://${parsed.coreSlug}.com/`,
      `https://${parsed.coreSlug}.in/`,
      `https://${parsed.coreSlug}.io/`
    );
  }
  return [...new Set(urls)].slice(0, 6);
}

async function searchDuckDuckGoLite(
  companyName: string,
  city: string
): Promise<string[]> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    const body = new URLSearchParams({
      q: `"${companyName}" ${city || "India"} official website`,
    });
    const res = await fetch("https://lite.duckduckgo.com/lite/", {
      method: "POST",
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    clearTimeout(timer);
    if (!res.ok) return [];
    const html = await res.text();
    const links: string[] = [];
    const re = /class=['"]result-link['"][^>]*href=['"](https?:\/\/[^'"]+)['"]|href=['"](https?:\/\/[^'"]+)['"][^>]*class=['"]result-link['"]/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null && links.length < 8) {
      const href = m[1] || m[2];
      if (href) links.push(href);
    }
    return links;
  } catch {
    return [];
  }
}

export async function resolveStartupWebsite(
  companyName: string,
  city: string
): Promise<string | null> {
  const parsed = cleanCompanyBase(companyName);
  if (parsed.coreSlug.length < 3 && parsed.fullSlug.length < 3) return null;

  // 1. Direct smart domain probes (zero search dependency)
  const probeUrls = buildProbeUrls(parsed);
  for (const url of probeUrls) {
    const verified = await fetchAndVerifyHomepage(url, parsed, city);
    if (verified) return verified;
  }

  // 2. Fallback to DuckDuckGo Lite search + strict homepage verification
  const searchLinks = await searchDuckDuckGoLite(parsed.displayName, city);
  const testedHosts = new Set<string>();
  for (const rawHref of searchLinks) {
    try {
      const u = new URL(rawHref);
      const host = u.hostname.toLowerCase();
      if (testedHosts.has(host) || !domainMatchesCompany(host, parsed)) continue;
      testedHosts.add(host);
      const verified = await fetchAndVerifyHomepage(
        `${u.protocol}//${u.hostname}/`,
        parsed,
        city
      );
      if (verified) return verified;
    } catch {
      continue;
    }
  }

  return null;
}

export async function resolveAndSaveStartupWebsite(
  startupId: string,
  companyName: string,
  city: string
): Promise<string | null> {
  const site = await resolveStartupWebsite(companyName, city);
  if (!site) return null;
  try {
    await prisma.startup.update({
      where: { id: startupId },
      data: { website: site },
    });
  } catch {
    // Non-fatal if another worker updated concurrently
  }
  return site;
}

const SCAN_MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function isRecentlyScannedWithoutEmail(
  lastEnrichStatus?: string | null,
  lastEnrichedAt?: Date | null
): boolean {
  if (
    lastEnrichStatus !== "outreach_no_email" &&
    lastEnrichStatus !== "outreach_no_website"
  ) {
    return false;
  }
  if (!lastEnrichedAt) return false;
  return Date.now() - lastEnrichedAt.getTime() < SCAN_MISS_TTL_MS;
}

export async function markStartupScanMiss(
  startupId: string,
  status: "outreach_no_email" | "outreach_no_website"
): Promise<void> {
  try {
    await prisma.startup.update({
      where: { id: startupId },
      data: { lastEnrichStatus: status, lastEnrichedAt: new Date() },
    });
  } catch {
    // Non-fatal
  }
}
