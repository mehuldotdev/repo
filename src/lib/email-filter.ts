import dns from "node:dns";

export type ViableEmailCategory =
  | "hiring_hr"
  | "founder_named"
  | "general_startup";

export interface ClassifiedEmail {
  email: string;
  category: ViableEmailCategory;
  priority: number;
}

const BLOCKED_EXACT_EMAILS = new Set([
  "careers@ritual.com",
  "dprequestpoland.pl@capgemini.com",
  "carelonprivacy@carelon.com",
  "wealthmanagement@bankofamerica.com",
  "obd@gomechanic.in",
  "career@accenture.com",
  "recruiting@jobs.microsoft.com",
  "hr_delhi@aihifusion.com",
  // Confirmed mailer-daemon bounces (Address not found / Message blocked)
  "hr@sol9x.com",
  "hello@codestore.in",
  "hello@zeroforg.com",
  "careers@isourse.com",
  "hello@growthgear.in",
  "careers@stairdata.com",
  "careers@artikate.com",
  "hr@sankar.com",
  "careers@eveo.in",
  "jobs@iion.io",
  "careers@appzime.com",
  "careers@openmind.in",
  "career@aitouch.in",
  "careers@trademo.com",
  "careers@heymarvin.com",
  "careers@icustomer.ai",
  "careers@ophtechnics.com",
  "contact@revnzo.com",
  "hello@merakilabs.com",
  "contactus@cognecto.com",
]);

const runtimeDeprecatedEmails = new Set<string>();

export function registerDeprecatedEmails(emails: Iterable<string>): void {
  for (const raw of emails) {
    const em = raw.trim().toLowerCase();
    if (em && em.includes("@")) {
      runtimeDeprecatedEmails.add(em);
    }
  }
}

export function isEmailDeprecated(raw: string): boolean {
  const em = raw.trim().toLowerCase();
  return BLOCKED_EXACT_EMAILS.has(em) || runtimeDeprecatedEmails.has(em);
}

const BAD_MX_RE =
  /(^|\.)(localhost|invalid|example|test)$|0\.0\.0\.0|127\.0\.0\.1|nullmx|parked|suspend|expired|sinkhole|blackhole|no-?mail|disabled/i;

export async function hasDeliverableMx(email: string): Promise<boolean> {
  const dom = email.split("@", 2)[1]?.trim().toLowerCase();
  if (!dom || !dom.includes(".")) return false;
  try {
    const records = await dns.promises.resolveMx(dom);
    if (!Array.isArray(records) || records.length === 0) return false;
    return records.some((r) => {
      const ex = (r.exchange ?? "").trim().replace(/\.$/, "");
      return ex.length > 0 && !BAD_MX_RE.test(ex);
    });
  } catch {
    return false;
  }
}

const REJECT_DOMAINS = new Set([
  "example.com",
  "sentry.io",
  "wixpress.com",
  "ycombinator.com",
  "w3.org",
  "schema.org",
  "googletagmanager.com",
  "cloudflare.com",
  "domain.com",
  "email.com",
  "test.com",
  "business.com",
  "company.com",
  "acme.co",
  "test957.com",
  "godaddy.com",
  "squarespace.com",
  "work.com",
]);

const REJECT_LOCAL_SUBSTRINGS = [
  // Support / Care / Helpdesk / Grievance / Accommodations
  "support",
  "helpdesk",
  "zendesk",
  "customercare",
  "grievance",
  "complaint",
  "accommodation",
  "disability",
  "accessibility",
  "assistance",
  "ethics",
  "privacy",
  "dpo",
  "dprequest",
  "billing",
  "refund",
  "noreply",
  "no-reply",
  "donotreply",
  "do-not-reply",
  "recruitingfraud",
  "webmaster",
  "unsubscribe",
  // Sales / Marketing / Services / Orders / PR
  "sales",
  "marketing",
  "mediarelations",
  "publicrelations",
  "investorrelations",
  "clientservice",
  "customerservice",
  "partnership",
  "sponsor",
  "advertising",
  "usa_orders",
];

const REJECT_LOCAL_PREFIXES = [
  // Sales / Marketing / BD / PR
  "mktg",
  "bd",
  "press",
  "media",
  "pr",
  "partner",
  "ads",
  "business",
  // Support / Customer Care / Regulatory Officers
  "help",
  "care",
  "cs",
  "service",
  "services",
  "feedback",
  "orders",
  "desk",
  "assist",
  "gro",
  // Generic / Legal / Admin
  "info",
  "enquiry",
  "enquiries",
  "inquiry",
  "inquiries",
  "admin",
  "postmaster",
  "legal",
  "privacy",
  "dpo",
  "compliance",
  "security",
  "abuse",
  "globalwebmaster",
  "elqadmin",
  "accessiblecareers",
];

const REJECT_EXACT_LOCALS = new Set([
  "john",
  "john.doe",
  "jane",
  "jane.doe",
  "name",
  "test",
  "user",
  "email",
  "you",
  "yourname",
  "demo",
  "sample",
]);

const BAD_EXTS = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".svg",
  ".webp",
  ".css",
  ".js",
  ".woff",
  ".woff2",
];

const VERIFIED_HR_SEGMENTS = new Set([
  "hr",
  "hrd",
  "hrteam",
  "humanresources",
  "career",
  "careers",
  "hiring",
  "job",
  "jobs",
  "talent",
  "talentacquisition",
  "ta",
  "recruit",
  "recruiter",
  "recruiting",
  "recruitment",
  "people",
  "peopleops",
  "intern",
  "interns",
  "internship",
  "internships",
  "campus",
  "earlycareers",
  "placements",
]);

const VERIFIED_HR_QUALIFIERS = new Set([
  "in",
  "ind",
  "india",
  "global",
  "apac",
  "emea",
  "us",
  "usa",
  "uk",
  "eu",
  "sg",
  "gcc",
  "ncr",
  "delhi",
  "gurgaon",
  "gurugram",
  "noida",
  "blr",
  "tech",
  "eng",
  "engineering",
  "dev",
  "software",
  "it",
  "ai",
  "ml",
  "data",
  "campus",
  "early",
  "grad",
  "grads",
  "graduate",
  "fresher",
  "freshers",
  "intern",
  "interns",
  "internship",
  "team",
  "dept",
  "ops",
  "group",
  "hub",
  "desk",
  "corp",
  "corporate",
  "my",
  "all",
  "go",
  "ask",
  "join",
  "work",
]);

const COMPOUND_HR_STEMS = [
  "careers",
  "career",
  "hiring",
  "recruitment",
  "recruiting",
  "recruiter",
  "recruit",
  "talentacquisition",
  "talent",
  "peopleops",
  "humanresources",
  "hrteam",
  "hr",
];

function isVerifiedHrSegment(seg: string): boolean {
  if (VERIFIED_HR_SEGMENTS.has(seg)) return true;
  for (const stem of COMPOUND_HR_STEMS) {
    if (seg.length <= stem.length) continue;
    if (seg.startsWith(stem)) {
      const rest = seg.slice(stem.length);
      if (VERIFIED_HR_QUALIFIERS.has(rest)) return true;
    }
    if (seg.endsWith(stem)) {
      const rest = seg.slice(0, seg.length - stem.length);
      if (VERIFIED_HR_QUALIFIERS.has(rest)) return true;
    }
  }
  return false;
}

const FOUNDER_LOCALS = new Set([
  "founders",
  "founder",
  "cofounder",
  "co-founder",
  "ceo",
  "cto",
  "coo",
  "founding",
]);

const TEAM_INBOX_LOCALS = new Set([
  "hello",
  "hey",
  "hi",
  "team",
]);

const GENERIC_FALLBACK_LOCALS = new Set([
  "connect",
  "contact",
  "contactus",
]);

function isVerifiedHrLocal(normalizedLocal: string): boolean {
  const segments = normalizedLocal.split(/[._+-]+/).filter(Boolean);
  return segments.some((seg) => isVerifiedHrSegment(seg));
}

export function cleanRawEmail(raw: string): string | null {
  const em = raw.trim().toLowerCase().replace(/[.,;:)>]+$/, "");
  if (!em || !em.includes("@") || em.length > 80) return null;
  const [local, dom] = em.split("@", 2);
  if (!local || !dom || !dom.includes(".")) return null;
  if (BAD_EXTS.some((ext) => em.endsWith(ext))) return null;
  if (Array.from(REJECT_DOMAINS).some((b) => dom === b || dom.endsWith(`.${b}`))) {
    return null;
  }
  return em;
}

/**
 * Strictly classifies whether an email is a verified HR-specific address
 * (hr, careers, talent, recruiting), rejecting personal, founder, sales,
 * customer support, generic info/contact, legal, and placeholder emails.
 */
export function classifyViableOutreachEmail(raw: string): ClassifiedEmail | null {
  const em = cleanRawEmail(raw);
  if (!em) return null;
  const [local] = em.split("@", 2);
  const normalizedLocal = local.replace(/[^a-z0-9._+-]/g, "");

  if (isEmailDeprecated(em)) return null;
  if (REJECT_EXACT_LOCALS.has(normalizedLocal)) return null;

  for (const sub of REJECT_LOCAL_SUBSTRINGS) {
    if (normalizedLocal.includes(sub)) return null;
  }

  for (const bad of REJECT_LOCAL_PREFIXES) {
    if (
      normalizedLocal === bad ||
      normalizedLocal.startsWith(`${bad}.`) ||
      normalizedLocal.startsWith(`${bad}_`) ||
      normalizedLocal.startsWith(`${bad}-`)
    ) {
      return null;
    }
  }

  if (isVerifiedHrLocal(normalizedLocal)) {
    return { email: em, category: "hiring_hr", priority: 1 };
  }

  // Priority-2: direct founder / C-suite inbox (must beat contact@ alphabetically)
  if (FOUNDER_LOCALS.has(normalizedLocal)) {
    return { email: em, category: "founder_named", priority: 2 };
  }

  // Priority-3: small-startup team/hello inbox
  if (TEAM_INBOX_LOCALS.has(normalizedLocal)) {
    return { email: em, category: "general_startup", priority: 3 };
  }

  // Priority-4: generic contact@ fallback strictly when no HR/founder/hello inbox exists
  if (GENERIC_FALLBACK_LOCALS.has(normalizedLocal)) {
    return { email: em, category: "general_startup", priority: 4 };
  }

  return null;
}

export function pickBestViableEmails(rawEmails: string[]): ClassifiedEmail[] {
  const byEmail = new Map<string, ClassifiedEmail>();
  for (const raw of rawEmails) {
    const classified = classifyViableOutreachEmail(raw);
    if (classified && !byEmail.has(classified.email)) {
      byEmail.set(classified.email, classified);
    }
  }
  return Array.from(byEmail.values()).sort(
    (a, b) => a.priority - b.priority || a.email.localeCompare(b.email)
  );
}
