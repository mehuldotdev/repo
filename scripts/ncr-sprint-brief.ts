import fs from "node:fs";
import path from "node:path";
import { ensureDbConnected, prisma } from "@/lib/prisma";
import { sendSelfDigestEmail } from "@/lib/gmail-sender";

const NCR_RE =
  /\b(delhi|new delhi|gurgaon|gurugram|noida|greater noida|faridabad|ghaziabad|ncr|manesar)\b/i;

const EXCLUDE_TITLE_RE =
  /\b(qa|test|testing|tester|sdet|sales|marketing|seo|smm|social media|content|copywrit|writer|journalis|reel|video edit|graphic|ui\/ux|ux\/ui|ui ux|product design|figma|hr|human resource|recruit|talent|counsel|telecall|bdr|sdr|business develop|bde|operations|ops intern|finance|account|audit|legal|law|tutor|teach|faculty|trainer|campus ambassador|customer support|service desk|data entry|back office|project manag|product manag|business analyst|growth|pr intern|community|event|textile|founder.?s office|brand|data annotation|nps|pay after placement|tech track)\b/i;

const ENG_TITLE_RE =
  /\b(software|sde|swe|developer|development|engineer|full.?stack|fullstack|mern|mean|front.?end|back.?end|web dev|react|next\.?js|node|python|django|fastapi|flask|java\b|spring|flutter|react native|android|ios|ai\b|aiml|ai\/ml|ml\b|machine learning|genai|gen ai|llm|rag|agentic|nlp|computer vision|data eng|data scien|devops|cloud|aws|docker|forward deployed|founding engineer)\b/i;

const SENIOR_TITLE_RE =
  /\b(senior|sr\.?|lead|principal|staff|architect|head of|vp |director|manager|mgr|ii\b|iii\b|3\+|4\+|5\+)\b/i;

const INTERN_JUNIOR_RE =
  /\b(intern|internship|fresher|junior|jr\.?|trainee|founding|forward deployed|ai|llm|rag|full.?stack|python|backend|swe|sde)\b/i;

const NOISE_STARTUP_RE =
  /\b(peak xv|jsw|murugan idli|yu foods|country delight|seed funding|abu dhabi|diversity hiring|the skillians|clothsy|fincfriends)\b/i;

const TIER1_PRIORITY_NAMES = [
  "dataradix",
  "greylearn",
  "sowaka",
  "tarlton",
  "learntube",
  "genco",
  "visey",
  "jll",
  "myclassboard",
  "edukation",
  "onelogica",
  "spyne",
];

const TIER2_PRIORITY_NAMES = [
  "comify",
  "aktoria",
  "zfunds",
  "raphe",
  "baaz",
  "prozo",
  "anubal",
];

const GOOGLE_FORM_RE =
  /https?:\/\/(?:docs\.google\.com\/forms\/[^\s)]+|forms\.gle\/[^\s)]+)/i;

interface SprintLedger {
  surfacedJobUrls: string[];
  surfacedFundingStartupIds: string[];
  lastRunIstDate: string | null;
}

function loadLocalEnv(): void {
  const envPath = path.resolve(".env");
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const eq = line.indexOf("=");
    const key = line.slice(0, eq).trim();
    if (process.env[key]) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

function getIstDate(): string {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return fmt.format(new Date());
}

function readLedger(ledgerPath: string): SprintLedger {
  if (!fs.existsSync(ledgerPath)) {
    return {
      surfacedJobUrls: [],
      surfacedFundingStartupIds: [],
      lastRunIstDate: null,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(ledgerPath, "utf-8"));
    return {
      surfacedJobUrls: Array.isArray(parsed.surfacedJobUrls)
        ? parsed.surfacedJobUrls
        : [],
      surfacedFundingStartupIds: Array.isArray(parsed.surfacedFundingStartupIds)
        ? parsed.surfacedFundingStartupIds
        : [],
      lastRunIstDate:
        typeof parsed.lastRunIstDate === "string" ? parsed.lastRunIstDate : null,
    };
  } catch {
    return {
      surfacedJobUrls: [],
      surfacedFundingStartupIds: [],
      lastRunIstDate: null,
    };
  }
}

function writeLedger(ledgerPath: string, ledger: SprintLedger): void {
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + "\n", "utf-8");
}

function sanitizeFounderPitch(companyName: string, stage?: string | null): string {
  const cleanCompany = companyName.replace(/[–—-]/g, " ").replace(/\s+/g, " ").trim();
  const stageClause =
    stage && stage !== "?"
      ? ` following your recent ${stage.replace(/[–—-]/g, " ")} announcement`
      : "";
  return [
    `Subject: Engineering Intern inquiry for ${cleanCompany}`,
    `Hi ${cleanCompany} team,`,
    `I am reaching out${stageClause} to share my interest in any software, backend, or applied AI internship openings for the January to June cycle. I am based in Delhi NCR and available to start right away.`,
    `Two things I built recently show how I work: PR Sentry (a Python and FastAPI code review system using AST chunking, hybrid BM25 and dense vector retrieval with RRF, and measured evaluation checks) and NCR Startup Scout (a Next.js, PostgreSQL, and Python automation pipeline tracking startups and live roles). Live repo: https://github.com/mehuldotdev/repo`,
    `If you have a problem worth handing to an intern who ships fast and debugs production issues end to end, I would be glad to share my resume or jump on a quick 15 minute chat.`,
    `Best,`,
    `Mehul Arora`,
  ].join("\n");
}

async function main() {
  loadLocalEnv();

  const dryRun =
    process.argv.includes("--dry-run") ||
    process.env.SPRINT_DRY_RUN === "true";
  const forceFull = process.argv.includes("--force-full");
  const maxTier1 = Number(process.env.SPRINT_TIER1_COUNT || "7");
  const maxTier2 = Number(process.env.SPRINT_TIER2_COUNT || "2");
  const istDate = getIstDate();
  const ledgerDir = path.resolve(".prefilled-forms");
  const ledgerPath = path.join(ledgerDir, "jan-sprint-ledger.json");
  const ledger = readLedger(ledgerPath);
  const surfacedUrls = new Set(ledger.surfacedJobUrls);
  const surfacedFunded = new Set(ledger.surfacedFundingStartupIds);

  const preSprintPhase = !forceFull && istDate <= "2027-01-05";

  await ensureDbConnected();

  // 1) Queue health
  const statusRows = await prisma.outreachApplication.groupBy({
    by: ["status"],
    _count: { _all: true },
  });
  const counts: Record<string, number> = {};
  for (const row of statusRows) {
    counts[row.status] = row._count._all;
  }
  const overdueFollowUps = await prisma.outreachApplication.count({
    where: {
      status: "sent",
      followUpAt: { lte: new Date() },
    },
  });

  // 2) Active applications index (exclude anything already touched)
  const existingApps = await prisma.outreachApplication.findMany({
    select: { startupId: true, status: true },
  });
  const touchedStartupIds = new Set(existingApps.map((a) => a.startupId));

  // Build reminders list
  const reminders: string[] = [];
  if (istDate <= "2027-01-04") {
    reminders.push("Mon 4 Jan: EXAM day — stay focused on the exam, glance at inbox/WhatsApp max once.");
  }
  if (istDate <= "2027-01-05") {
    reminders.push("Tue 5 Jan: Innefu Labs interview (Deep Tech & Physical AI Intern, Delhi 6 mo on site) — confirm timing/link & review PR Sentry Python/RRF/evals + maths.");
  }
  if (istDate === "2027-01-04") {
    reminders.push("ThekeYaar: do NOT send any email today (follow up already went 1 Jan).");
  } else if (istDate >= "2027-01-06") {
    reminders.push("ThekeYaar: if still silent today, send a polite WhatsApp nudge to Utkarsh.");
  } else {
    reminders.push("ThekeYaar: wait until Wed 6 Jan before any WhatsApp nudge to Utkarsh.");
  }
  reminders.push(
    "Advit Ventures: already warm via Internshala call — check inbox/portal for HR update (do not cold reapply).",
    "Evron Capital (info@evroncapital.com): manual follow up needed (bot skips info@).",
    "Acadia Academy: form only (check inbox/spam; never auto email).",
    "OpsAI (jatin@opsai.co.in): check candidate portal.",
    "Bharat Academix (careers@bharatacademix.com): NEVER pay any fee/deposit/certificate charge.",
    "Scrini Ai & ScaleDesk Technology: note ScaleDesk's prior reply was a duplicate bot auto ack, not a human shortlist."
  );

  const lines: string[] = [];
  lines.push(`NCR Jan Sprint Morning Brief — ${istDate} (Asia/Kolkata)`);
  lines.push("=".repeat(58));
  lines.push("");
  lines.push("PIPELINE HEALTH");
  lines.push(
    `- queued: ${counts.queued || 0} | sent: ${counts.sent || 0} | replied: ${counts.replied || 0} | skipped: ${counts.skipped || 0} | follow-ups due now: ${overdueFollowUps}`
  );
  if ((counts.queued || 0) === 0) {
    lines.push(
      "- WARNING: outreach queue is 0. Expanding scraper cities beyond Delhi NCR to Remote India hubs (Bengaluru, Mumbai, Pune, Hyderabad) is recommended."
    );
  }
  lines.push("");
  lines.push("ACTIVE INTERVIEW & WARM-LEAD REMINDERS");
  for (const r of reminders) {
    lines.push(`- ${r}`);
  }
  lines.push("");

  const pickedTier1Urls: string[] = [];
  const pickedTier2Ids: string[] = [];

  if (preSprintPhase) {
    lines.push("SPRINT TARGETS");
    lines.push(
      "- Holding Tier 1 & Tier 2 daily rotation until Wed 6 Jan (right after your Mon 4 Jan exam and Tue 5 Jan Innefu Labs interview) so nothing gets burned early."
    );
  } else {
    // 3) Tier 1: fresh unapplied Delhi NCR coding/AI/intern roles
    const sinceDate = new Date(Date.now() - 21 * 86400e3);
    const jobs = await prisma.jobOpening.findMany({
      where: {
        OR: [
          { postedDate: { gte: sinceDate } },
          { AND: [{ postedDate: null }, { discoveredAt: { gte: sinceDate } }] },
        ],
      },
      include: {
        startup: {
          select: {
            id: true,
            name: true,
            location: true,
            website: true,
            fundingStage: true,
            fundingAmount: true,
          },
        },
      },
      orderBy: [{ postedDate: "desc" }, { discoveredAt: "desc" }],
      take: 800,
    });

    const filteredTier1 = jobs.filter((j) => {
      const loc = `${j.location || ""} ${j.startup.location || ""}`;
      if (!NCR_RE.test(loc)) return false;
      if (NOISE_STARTUP_RE.test(j.startup.name)) return false;
      if (/advit\s*ventures/i.test(j.startup.name)) return false;
      if (touchedStartupIds.has(j.startupId)) return false;
      if (EXCLUDE_TITLE_RE.test(j.title) || SENIOR_TITLE_RE.test(j.title)) return false;
      if (!ENG_TITLE_RE.test(j.title)) return false;
      if (
        !(
          j.roleType === "internship" ||
          j.roleType === "fresher" ||
          INTERN_JUNIOR_RE.test(j.title)
        )
      ) {
        return false;
      }
      const applyUrl = j.url || j.sourceUrl;
      if (surfacedUrls.has(applyUrl)) return false;
      return true;
    });

    filteredTier1.sort((a, b) => {
      const aPrio = TIER1_PRIORITY_NAMES.some((k) =>
        a.startup.name.toLowerCase().includes(k)
      )
        ? 0
        : 1;
      const bPrio = TIER1_PRIORITY_NAMES.some((k) =>
        b.startup.name.toLowerCase().includes(k)
      )
        ? 0
        : 1;
      if (aPrio !== bPrio) return aPrio - bPrio;
      const aTime = (a.postedDate ?? a.discoveredAt).getTime();
      const bTime = (b.postedDate ?? b.discoveredAt).getTime();
      return bTime - aTime;
    });

    const seenStartup = new Set<string>();
    const tier1: typeof filteredTier1 = [];
    for (const j of filteredTier1) {
      if (seenStartup.has(j.startupId)) continue;
      seenStartup.add(j.startupId);
      tier1.push(j);
      if (tier1.length >= maxTier1) break;
    }

    lines.push(`TODAY'S TIER 1 — APPLY DIRECTLY (${tier1.length} fresh NCR roles)`);
    if (tier1.length === 0) {
      lines.push("- No new unsurfaced NCR Tier 1 roles left in the 21 day window.");
    } else {
      tier1.forEach((j, idx) => {
        const d = (j.postedDate ?? j.discoveredAt).toISOString().slice(0, 10);
        const applyUrl = j.url || j.sourceUrl;
        pickedTier1Urls.push(applyUrl);
        const flags: string[] = [];
        if (/night shift/i.test(j.title)) flags.push("NIGHT SHIFT");
        if (j.startup.fundingStage) {
          flags.push(
            `${j.startup.fundingStage}${j.startup.fundingAmount ? " " + j.startup.fundingAmount : ""}`
          );
        }
        const flagStr = flags.length ? ` [${flags.join(", ")}]` : "";
        lines.push(
          `${idx + 1}. ${j.startup.name} (${j.location || j.startup.location}, ${d})${flagStr} — ${j.title}`
        );
        lines.push(`   Apply: ${applyUrl}`);
        if (j.startup.website) {
          lines.push(`   Site:  ${j.startup.website}`);
        }
        if (GOOGLE_FORM_RE.test(applyUrl)) {
          lines.push(`   Prefill cmd: npm run form:prefill -- "${applyUrl}" --open`);
        }
      });
    }
    lines.push("");

    // 4) Tier 2: uncontacted recently funded NCR tech startups
    const fundings = await prisma.fundingEvent.findMany({
      where: { announcedAt: { gte: new Date("2026-10-01T00:00:00Z") } },
      include: {
        startup: {
          select: {
            id: true,
            name: true,
            location: true,
            website: true,
            industry: true,
            founders: true,
            openings: { select: { title: true }, take: 2 },
          },
        },
      },
      orderBy: { announcedAt: "desc" },
      take: 250,
    });

    const seenF = new Set<string>();
    const tier2Pool: typeof fundings = [];
    for (const fe of fundings) {
      if (!NCR_RE.test(fe.startup.location || "")) continue;
      if (NOISE_STARTUP_RE.test(fe.startup.name)) continue;
      if (touchedStartupIds.has(fe.startupId)) continue;
      if (surfacedFunded.has(fe.startupId)) continue;
      if (seenF.has(fe.startupId)) continue;
      seenF.add(fe.startupId);
      tier2Pool.push(fe);
    }

    tier2Pool.sort((a, b) => {
      const aPrio = TIER2_PRIORITY_NAMES.some((k) =>
        a.startup.name.toLowerCase().includes(k)
      )
        ? 0
        : 1;
      const bPrio = TIER2_PRIORITY_NAMES.some((k) =>
        b.startup.name.toLowerCase().includes(k)
      )
        ? 0
        : 1;
      if (aPrio !== bPrio) return aPrio - bPrio;
      return (b.announcedAt?.getTime() || 0) - (a.announcedAt?.getTime() || 0);
    });

    const tier2 = tier2Pool.slice(0, maxTier2);
    lines.push(`TODAY'S TIER 2 — FOUNDER OUTREACH (${tier2.length} freshly funded NCR startups)`);
    if (tier2.length === 0) {
      lines.push("- No new unsurfaced funded NCR startups remaining.");
    } else {
      tier2.forEach((fe, idx) => {
        pickedTier2Ids.push(fe.startupId);
        const d = fe.announcedAt ? fe.announcedAt.toISOString().slice(0, 10) : "recent";
        const founders = fe.startup.founders.length
          ? fe.startup.founders.slice(0, 3).join(", ")
          : "Check LinkedIn company page -> People";
        const jobsHint = fe.startup.openings.length
          ? ` | Open: ${fe.startup.openings.map((o) => o.title).join("; ")}`
          : "";
        lines.push(
          `${idx + 1}. ${fe.startup.name} (${fe.startup.location}, ${d}) | ${fe.stage || "Funded"} ${fe.amount || ""}${jobsHint}`
        );
        lines.push(`   Site: ${fe.startup.website || "search Google"} | Founders: ${founders}`);
        lines.push("   Ready to send DM / Email:");
        for (const pl of sanitizeFounderPitch(fe.startup.name, fe.stage).split("\n")) {
          lines.push(`     ${pl}`);
        }
        lines.push("");
      });
    }
  }

  lines.push("—");
  lines.push(
    "Automated read-only digest from NCR Startup Scout. No external emails or forms were submitted."
  );

  const report = lines.join("\n");
  console.log(report);

  if (dryRun) {
    console.log(
      `\n[DRY RUN] Skipping email send and ledger write (would pick tier1=${pickedTier1Urls.length}, tier2=${pickedTier2Ids.length}, preSprint=${preSprintPhase}).`
    );
    return;
  }

  if (!preSprintPhase && (pickedTier1Urls.length > 0 || pickedTier2Ids.length > 0)) {
    ledger.surfacedJobUrls = Array.from(
      new Set([...ledger.surfacedJobUrls, ...pickedTier1Urls])
    ).slice(-500);
    ledger.surfacedFundingStartupIds = Array.from(
      new Set([...ledger.surfacedFundingStartupIds, ...pickedTier2Ids])
    ).slice(-300);
    ledger.lastRunIstDate = istDate;
    writeLedger(ledgerPath, ledger);
  }

  const outPath = path.join(ledgerDir, `sprint-brief-${istDate}.md`);
  fs.mkdirSync(ledgerDir, { recursive: true });
  fs.writeFileSync(outPath, report + "\n", "utf-8");

  const subject = preSprintPhase
    ? `[NCR Sprint Brief] ${istDate} — Exam / Innefu Focus & Pipeline Check`
    : `[NCR Sprint Brief] ${istDate} — ${pickedTier1Urls.length} NCR Roles + ${pickedTier2Ids.length} Funded Founder Pitches`;

  await sendSelfDigestEmail({ subject, text: report });
  console.log(`\nSent self-digest email: ${subject}`);
}

main()
  .catch((err) => {
    console.error("ncr-sprint-brief failed:", err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
