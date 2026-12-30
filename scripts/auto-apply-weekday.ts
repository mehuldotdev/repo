import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import {
  deprecateBlockedEmails,
  DEPRECATED_EMAIL_TAG,
  loadDeprecatedEmails,
  sweepAndDeprecateInvalidQueued,
} from "../src/lib/email-deprecation";
import {
  classifyViableOutreachEmail,
  hasDeliverableMx,
} from "../src/lib/email-filter";
import {
  renderTailoredResumePdf,
  sendOutreachEmail,
  sendSelfDigestEmail,
} from "../src/lib/gmail-sender";
import {
  discoverDeepOutreachTargets,
  scoreAndTailorJob,
} from "../src/lib/outreach-engine";
import { ensureDbConnected, prisma } from "../src/lib/prisma";
import { getSearchApiUsage, hasSearchApiConfigured } from "../src/lib/search-api";
import type { TailoredResumeData } from "../src/lib/resume-pdf";
import {
  isAggregatorCompanyName,
  isBigMncCompany,
  isEntryLevelOrInternSoftwareRole,
  isStrictSoftwareInternRole,
  OUTREACH_ELIGIBLE_ROLE_TYPES,
} from "../src/lib/role-filter";
import {
  isRecentlyScannedWithoutEmail,
  markStartupScanMiss,
  resolveAndSaveStartupWebsite,
} from "../src/lib/website-resolver";

const DAILY_CAP = Math.min(Number(process.env.OUTREACH_DAILY_CAP ?? "20") || 20, 30);
const FOLLOWUP_DAILY_CAP = Math.min(Number(process.env.OUTREACH_FOLLOWUP_DAILY_CAP ?? "8") || 8, 15);
const FUNDED_COLD_RESERVE = Math.min(
  Math.max(Number(process.env.OUTREACH_FUNDED_COLD_RESERVE ?? "5") || 0, 0),
  10
);
const FUNDED_COLD_TAG = "funded_cold_outreach";
const EARLY_FUNDED_STAGES = [
  "Seed",
  "Pre-Seed",
  "Pre-seed",
  "Pre-Series A",
  "Maiden Round",
  "EarlyTraction",
  "Prototype",
  "Series A",
];
const GENERIC_MAIL_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "yahoo.co.in",
  "outlook.com",
  "hotmail.com",
  "icloud.com",
  "proton.me",
  "protonmail.com",
]);
const FOUNDER_LOCALS = new Set([
  "founders",
  "founder",
  "cofounder",
  "cto",
  "ceo",
  "coo",
]);
const TEAM_LOCALS = new Set(["team", "hey", "hi", "hello"]);

function getEmailPriorityRank(emailCategory: string, email: string): number {
  if (emailCategory === "hiring_hr") return 1;
  const local = (email.split("@", 1)[0] ?? "").trim().toLowerCase();
  if (FOUNDER_LOCALS.has(local)) return 2;
  if (TEAM_LOCALS.has(local)) return 3;
  return 4;
}

const MIN_MATCH_SCORE = Number(process.env.OUTREACH_MIN_SCORE ?? "70") || 70;
const SEND_START_HOUR = Number(process.env.OUTREACH_SEND_START_HOUR ?? "10") || 10;
const MAX_JOB_AGE_HOURS = Number(process.env.OUTREACH_MAX_AGE_HOURS ?? "72") || 72;
const BACKFILL_MAX_AGE_DAYS = Number(process.env.OUTREACH_BACKFILL_DAYS ?? "90") || 90;
const DRY_RUN = process.env.OUTREACH_DRY_RUN === "true";
const SCAN_TARGET = 120;
const FRESH_MISSING_SITE_CAP = 40;
const MISSING_SITE_RESOLVE_CAP = 80;
const QUEUE_BUFFER_CAP = 50;

function shouldMarkScanMiss(): boolean {
  if (!hasSearchApiConfigured()) return true;
  const usage = getSearchApiUsage();
  return usage.used < usage.limit;
}

const IST_OFFSET_MS = 330 * 60 * 1000;

function getIstClock(): { isWeekday: boolean; hour: number; startOfDayUtc: Date } {
  const istNow = new Date(Date.now() + IST_OFFSET_MS);
  const day = istNow.getUTCDay(); // 0 = Sun, 6 = Sat
  const hour = istNow.getUTCHours();
  const istMidnight = new Date(istNow);
  istMidnight.setUTCHours(0, 0, 0, 0);
  return {
    isWeekday: day >= 1 && day <= 5,
    hour,
    startOfDayUtc: new Date(istMidnight.getTime() - IST_OFFSET_MS),
  };
}

async function syncGmailBounces(): Promise<number> {
  if (!process.env.GMAIL_USER?.trim() || !process.env.GMAIL_APP_PASSWORD?.trim()) {
    return 0;
  }
  const scriptPath = path.resolve("collector", "sync_bounces.py");
  if (!fs.existsSync(scriptPath)) return 0;
  const venvPy = path.resolve("collector", ".venv", "bin", "python");
  const pyExe = fs.existsSync(venvPy) ? venvPy : "python3";
  try {
    const raw = execFileSync(pyExe, [scriptPath], {
      encoding: "utf-8",
      timeout: 60_000,
      env: process.env,
    }).trim();
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { bounced?: string[]; error?: string };
    if (parsed.error) {
      console.warn(`Bounce sync warning: ${parsed.error}`);
      return 0;
    }
    const bounced = Array.isArray(parsed.bounced)
      ? parsed.bounced.map((e) => String(e).toLowerCase().trim()).filter(Boolean)
      : [];
    if (bounced.length === 0) return 0;

    const res = await deprecateBlockedEmails(bounced);
    if (res.deprecated > 0 || res.clearedFollowUps > 0 || res.skippedQueued > 0) {
      console.log(
        `Bounce sync: detected ${bounced.length} bounced address(es) -> deprecated ${res.deprecated}, cleared ${res.clearedFollowUps} follow-up(s), skipped ${res.skippedQueued} queued row(s).`
      );
    }
    return res.deprecated + res.clearedFollowUps + res.skippedQueued;
  } catch (err) {
    console.warn("Bounce sync skipped:", err instanceof Error ? err.message : err);
    return 0;
  }
}

async function syncGmailReplies(): Promise<number> {
  if (!process.env.GMAIL_USER?.trim() || !process.env.GMAIL_APP_PASSWORD?.trim()) {
    return 0;
  }
  const scriptPath = path.resolve("collector", "sync_replies.py");
  if (!fs.existsSync(scriptPath)) return 0;
  const venvPy = path.resolve("collector", ".venv", "bin", "python");
  const pyExe = fs.existsSync(venvPy) ? venvPy : "python3";
  try {
    const raw = execFileSync(pyExe, [scriptPath], {
      encoding: "utf-8",
      timeout: 60_000,
      env: process.env,
    }).trim();
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as {
      replies?: Array<{ from?: string; subject?: string; date?: string }>;
      error?: string;
    };
    if (parsed.error) {
      console.warn(`Reply sync warning: ${parsed.error}`);
      return 0;
    }
    const replies = Array.isArray(parsed.replies) ? parsed.replies : [];
    if (replies.length === 0) return 0;

    const sentApps = await prisma.outreachApplication.findMany({
      where: { status: "sent" },
      select: { id: true, companyName: true, targetEmail: true, coverSubject: true, sentAt: true },
    });
    const matchedIds = new Set<string>();

    for (const r of replies) {
      const fromEmail = String(r.from ?? "").trim().toLowerCase();
      const fromDom = fromEmail.split("@", 2)[1] ?? "";
      const subjLow = String(r.subject ?? "").toLowerCase();
      const replyMs = r.date ? Date.parse(r.date) : NaN;
      if (!fromEmail || !fromDom) continue;
      if (/^(?:application\s+(?:sent|received|submitted)|auto(?:matic)?\s*reply|out\s+of\s+office)\b/i.test(subjLow)) {
        continue;
      }

      for (const app of sentApps) {
        if (matchedIds.has(app.id)) continue;
        // Never treat an email received BEFORE our outreach send as a reply
        if (app.sentAt && Number.isFinite(replyMs) && replyMs < app.sentAt.getTime()) {
          continue;
        }
        const targetLow = app.targetEmail.trim().toLowerCase();
        const targetDom = targetLow.split("@", 2)[1] ?? "";
        const normCover = app.coverSubject.replace(/^re:\s*/i, "").trim().toLowerCase();
        const exactMatch = fromEmail === targetLow;
        const domainMatch =
          !GENERIC_MAIL_DOMAINS.has(fromDom) &&
          fromDom === targetDom &&
          ((app.companyName.length >= 4 && subjLow.includes(app.companyName.toLowerCase())) ||
            (normCover.length >= 12 && subjLow.includes(normCover.slice(0, 28))));
        if (exactMatch || domainMatch) {
          matchedIds.add(app.id);
        }
      }
    }

    if (matchedIds.size > 0) {
      await prisma.outreachApplication.updateMany({
        where: { id: { in: [...matchedIds] }, status: "sent" },
        data: { status: "replied", followUpAt: null },
      });
      console.log(`Reply sync: marked ${matchedIds.size} application(s) as replied (cleared pending follow-ups).`);
    }

    const stats = await prisma.outreachApplication.groupBy({
      by: ["emailCategory", "status"],
      where: { status: { in: ["sent", "replied"] } },
      _count: { _all: true },
    });
    const byCat: Record<string, { sent: number; replied: number }> = {};
    for (const row of stats) {
      byCat[row.emailCategory] ??= { sent: 0, replied: 0 };
      if (row.status === "replied") byCat[row.emailCategory].replied += row._count._all;
      byCat[row.emailCategory].sent += row._count._all;
    }
    console.log("Reply rate by emailCategory:", JSON.stringify(byCat));
    return matchedIds.size;
  } catch (err) {
    console.warn("Reply sync skipped:", err instanceof Error ? err.message : err);
    return 0;
  }
}

async function main() {
  const ist = getIstClock();
  if (!ist.isWeekday && process.env.FORCE_WEEKEND !== "true") {
    console.log("Skipping automated outreach on weekend (Mon-Fri IST schedule).");
    return;
  }
  if (
    (ist.hour < 8 || ist.hour >= 21) &&
    process.env.FORCE_SEND_NOW !== "true" &&
    process.env.FORCE_WEEKEND !== "true"
  ) {
    console.log(`Outside IST daytime window (current IST hour=${ist.hour}; allowed 08-20). Skipping.`);
    return;
  }

  await ensureDbConnected();
  const knownDeprecated = await loadDeprecatedEmails();
  console.log(`Loaded ${knownDeprecated.size} permanently deprecated email(s) into primary blocklist.`);
  await syncGmailBounces();
  await syncGmailReplies();
  const swept = await sweepAndDeprecateInvalidQueued();
  if (swept > 0) {
    console.log(`Proactively deprecated/skipped ${swept} invalid queued row(s) before discovery.`);
  }

  const profile = await prisma.masterProfile.findUnique({
    where: { id: "default" },
  });
  if (!profile) {
    console.error("MasterProfile not found. Save your resume profile first.");
    process.exit(1);
  }
  console.log(`Loaded MasterProfile for ${profile.fullName} (${profile.email}). Querying openings...`);

  // 1. Discover & tailor fresh (<= MAX_JOB_AGE_HOURS) first, then backfill from <= BACKFILL_MAX_AGE_DAYS
  const freshnessCutoff = new Date(Date.now() - MAX_JOB_AGE_HOURS * 60 * 60 * 1000);
  const backfillCutoff = new Date(Date.now() - BACKFILL_MAX_AGE_DAYS * 24 * 60 * 60 * 1000);
  const openings = await prisma.jobOpening.findMany({
    where: {
      classification: "verified_active",
      roleType: {
        in: [...OUTREACH_ELIGIBLE_ROLE_TYPES],
      },
      OR: [
        { postedDate: { gte: backfillCutoff } },
        { postedDate: null, discoveredAt: { gte: backfillCutoff } },
      ],
      startup: {
        operatingStatus: { notIn: ["closed", "inactive", "defunct"] },
      },
    },
    include: {
      startup: {
        select: {
          id: true,
          name: true,
          location: true,
          website: true,
          careersUrl: true,
          industry: true,
          description: true,
          lastEnrichStatus: true,
          lastEnrichedAt: true,
        },
      },
    },
    orderBy: [{ postedDate: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }],
    take: 2500,
  });

  const isFreshOpening = (op: (typeof openings)[number]) =>
    (op.postedDate ?? op.discoveredAt) >= freshnessCutoff;

  const existingApps = await prisma.outreachApplication.findMany({
    select: { startupId: true, outreachType: true, targetEmail: true },
  });
  const seenStartupType = new Set(existingApps.map((a) => `${a.startupId}::${a.outreachType}`));
  const seenEmails = new Set(existingApps.map((a) => a.targetEmail.toLowerCase()));

  let queuedNow = 0;
  const seenPicked = new Set<string>();
  const isCandidateEligible = (op: (typeof openings)[number]) => {
    if (seenPicked.has(op.startupId)) return false;
    if (isBigMncCompany(op.startup.name)) return false;
    if (isAggregatorCompanyName(op.startup.name)) return false;
    if (seenStartupType.has(`${op.startupId}::firm_application`)) {
      return false;
    }
    if (
      isRecentlyScannedWithoutEmail(
        op.startup.lastEnrichStatus,
        op.startup.lastEnrichedAt
      )
    ) {
      return false;
    }
    seenPicked.add(op.startupId);
    return true;
  };

  const isPrimarySource = (op: (typeof openings)[number]) =>
    /linkedin\.com|wellfound\.com/i.test(`${op.sourceUrl ?? ""} ${op.url ?? ""}`);

  const sortPriority = (list: typeof openings) =>
    [...list].sort(
      (a, b) =>
        Number(Boolean(b.startup.website)) - Number(Boolean(a.startup.website)) ||
        Number(isPrimarySource(b)) - Number(isPrimarySource(a))
    );

  const freshStrict = sortPriority(
    openings.filter(
      (op) => isFreshOpening(op) && isStrictSoftwareInternRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const freshEntry = sortPriority(
    openings.filter(
      (op) => isFreshOpening(op) && isEntryLevelOrInternSoftwareRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const backfillWithSite = sortPriority(
    openings.filter(
      (op) => !isFreshOpening(op) && Boolean(op.startup.website) && isEntryLevelOrInternSoftwareRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const backfillOther = sortPriority(
    openings.filter(
      (op) => !isFreshOpening(op) && !op.startup.website && isEntryLevelOrInternSoftwareRole(op.title, op.startup.name) && isCandidateEligible(op)
    )
  );
  const rawCandidates = [...freshStrict, ...freshEntry, ...backfillWithSite, ...backfillOther];

  const manualApplyList: Array<{
    companyName: string;
    roleTitle: string;
    applyUrl: string;
    careersUrl: string;
    reason: string;
  }> = [];

  // Fresh-first ordering: ALWAYS resolve fresh (<=72h) missing-website postings before filling remaining slots with backfill
  const freshWithSite = rawCandidates.filter((op) => isFreshOpening(op) && Boolean(op.startup.website));
  const freshMissingSite = rawCandidates
    .filter((op) => isFreshOpening(op) && !op.startup.website)
    .slice(0, FRESH_MISSING_SITE_CAP);
  const backfillWithSiteList = rawCandidates.filter((op) => !isFreshOpening(op) && Boolean(op.startup.website));
  const backfillMissingSite = rawCandidates.filter((op) => !isFreshOpening(op) && !op.startup.website);

  const toScan: typeof rawCandidates = freshWithSite.slice(0, SCAN_TARGET);
  let resolveAttempts = 0;

  const resolveMissingSiteList = async (list: typeof rawCandidates, attemptBudget: number) => {
    const capped = list.slice(0, Math.max(0, attemptBudget));
    for (let i = 0; i < capped.length && toScan.length < SCAN_TARGET; i += 6) {
      const batch = capped.slice(i, i + 6);
      resolveAttempts += batch.length;
      const resolved = await Promise.all(
        batch.map(async (op) => ({
          op,
          site: await resolveAndSaveStartupWebsite(op.startup.id, op.startup.name, op.startup.location),
        }))
      );
      for (const { op, site } of resolved) {
        if (site) {
          op.startup.website = site;
          if (toScan.length < SCAN_TARGET) toScan.push(op);
        } else {
          if (shouldMarkScanMiss()) {
            await markStartupScanMiss(op.startup.id, "outreach_no_website");
          }
          if (isFreshOpening(op)) {
            manualApplyList.push({
              companyName: op.startup.name,
              roleTitle: op.title,
              applyUrl: op.url ?? op.startup.careersUrl ?? "",
              careersUrl: op.startup.careersUrl ?? "",
              reason: "no_website",
            });
          }
        }
      }
    }
  };

  await resolveMissingSiteList(freshMissingSite, FRESH_MISSING_SITE_CAP);

  for (const op of backfillWithSiteList) {
    if (toScan.length >= SCAN_TARGET) break;
    toScan.push(op);
  }

  if (toScan.length < SCAN_TARGET && resolveAttempts < MISSING_SITE_RESOLVE_CAP) {
    await resolveMissingSiteList(backfillMissingSite, MISSING_SITE_RESOLVE_CAP - resolveAttempts);
  }

  console.log(
    `Deep-scanning ${toScan.length} candidate startups (fresh with site: ${Math.min(freshWithSite.length, SCAN_TARGET)}, missing-website lookups: ${resolveAttempts})...`
  );

  for (let i = 0; i < toScan.length && queuedNow < QUEUE_BUFFER_CAP; i += 4) {
    const batch = toScan.slice(i, i + 4);
    const scannedBatch = await Promise.all(
      batch.map(async (op) => ({
        op,
        targets: await discoverDeepOutreachTargets(
          op.startup.website,
          op.startup.careersUrl,
          op.startup.name,
          op.url
        ),
      }))
    );
    for (const { op, targets } of scannedBatch) {
      if (queuedNow >= QUEUE_BUFFER_CAP) continue;
      const pairList = [
        targets.firmTarget
          ? { type: "firm_application" as const, target: targets.firmTarget }
          : null,
        targets.employeeTarget
          ? { type: "employee_referral" as const, target: targets.employeeTarget }
          : null,
      ].filter(
        (x): x is { type: "firm_application" | "employee_referral"; target: NonNullable<typeof targets.firmTarget> } =>
          Boolean(x)
      );
      if (pairList.length === 0) {
        if (shouldMarkScanMiss()) {
          await markStartupScanMiss(op.startup.id, "outreach_no_email");
        }
        if (isFreshOpening(op)) {
          manualApplyList.push({
            companyName: op.startup.name,
            roleTitle: op.title,
            applyUrl: op.url ?? op.startup.careersUrl ?? op.startup.website ?? "",
            careersUrl: op.startup.careersUrl ?? op.startup.website ?? "",
            reason: "no_public_email",
          });
        }
        continue;
      }

      const tailored = await scoreAndTailorJob(
        profile,
        {
          startupId: op.startup.id,
          companyName: op.startup.name,
          website: op.startup.website,
          industry: op.startup.industry,
          description: op.startup.description,
          jobOpeningId: op.id,
          roleTitle: op.title,
          roleType: op.roleType,
          jobUrl: op.url,
        },
        targets.employeeTarget?.classified.email
      );

      for (const item of pairList) {
        if (seenStartupType.has(`${op.startup.id}::${item.type}`)) continue;
        const verified = classifyViableOutreachEmail(item.target.classified.email);
        if (!verified || seenEmails.has(verified.email)) continue;
        seenEmails.add(verified.email);
        seenStartupType.add(`${op.startup.id}::${item.type}`);

        const isReferral = item.type === "employee_referral";
        await prisma.outreachApplication.upsert({
          where: {
            startupId_roleTitle_outreachType: {
              startupId: op.startup.id,
              roleTitle: op.title,
              outreachType: item.type,
            },
          },
          create: {
            startupId: op.startup.id,
            jobOpeningId: op.id,
            companyName: op.startup.name,
            roleTitle: op.title,
            jobUrl: op.url,
            targetEmail: verified.email,
            outreachType: item.type,
            emailCategory: verified.category,
            emailSourceUrl: item.target.sourceUrl,
            matchScore: tailored.matchScore,
            matchReasons: tailored.matchReasons,
            tailoredResumeJson: tailored.tailoredResume as unknown as Prisma.InputJsonValue,
            coverSubject: isReferral ? tailored.referralSubject : tailored.coverSubject,
            coverBody: isReferral ? tailored.referralBody : tailored.coverBody,
            status: tailored.matchScore >= MIN_MATCH_SCORE ? "queued" : "skipped",
          },
          update: {},
        });
        if (tailored.matchScore >= MIN_MATCH_SCORE) {
          queuedNow += 1;
        }
      }
    }
  }
  console.log(`Discovered & queued ${queuedNow} new viable matches.`);

  // Tier 5: Freshly funded 2026 Seed-Series A cold-outreach buffer (fast January hiring)
  const queuedFundedCount = await prisma.outreachApplication.count({
    where: { status: "queued", matchReasons: { has: FUNDED_COLD_TAG } },
  });
  if (FUNDED_COLD_RESERVE > 0 && queuedFundedCount < FUNDED_COLD_RESERVE * 2) {
    const fundedStartups = await prisma.startup.findMany({
      where: {
        website: { not: null },
        fundingDate: { gte: new Date("2026-01-01") },
        fundingStage: { in: EARLY_FUNDED_STAGES },
        operatingStatus: { notIn: ["closed", "inactive", "defunct"] },
        outreachApps: { none: {} },
      },
      orderBy: { fundingDate: "desc" },
      take: 30,
      select: {
        id: true,
        name: true,
        website: true,
        careersUrl: true,
        industry: true,
        description: true,
        fundingStage: true,
        fundingAmount: true,
        fundingDate: true,
        lastEnrichStatus: true,
        lastEnrichedAt: true,
      },
    });
    const fundedCandidates = fundedStartups.filter(
      (s) =>
        !isBigMncCompany(s.name) &&
        !isAggregatorCompanyName(s.name) &&
        !seenStartupType.has(`${s.id}::firm_application`) &&
        !isRecentlyScannedWithoutEmail(s.lastEnrichStatus, s.lastEnrichedAt)
    );
    let fundedQueued = 0;
    const fundedGoal = FUNDED_COLD_RESERVE * 2 - queuedFundedCount;
    for (let i = 0; i < fundedCandidates.length && fundedQueued < fundedGoal; i += 4) {
      const batch = fundedCandidates.slice(i, i + 4);
      const scanned = await Promise.all(
        batch.map(async (s) => ({
          s,
          targets: await discoverDeepOutreachTargets(s.website, s.careersUrl, s.name),
        }))
      );
      for (const { s, targets } of scanned) {
        if (fundedQueued >= fundedGoal) break;
        const pickedTarget = targets.firmTarget;
        if (!pickedTarget) {
          if (shouldMarkScanMiss()) {
            await markStartupScanMiss(s.id, "outreach_no_email");
          }
          continue;
        }
        const verified = classifyViableOutreachEmail(pickedTarget.classified.email);
        if (!verified || seenEmails.has(verified.email)) continue;

        const tailored = await scoreAndTailorJob(
          profile,
          {
            startupId: s.id,
            companyName: s.name,
            website: s.website,
            industry: s.industry,
            description: s.description,
            jobOpeningId: null,
            roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
            roleType: "internship",
            jobUrl: s.careersUrl ?? s.website,
            fundedColdOutreach: {
              fundingStage: s.fundingStage,
              fundingAmount: s.fundingAmount,
              fundingDate: s.fundingDate?.toISOString().slice(0, 10) ?? null,
            },
          },
          null
        );
        const reasons = tailored.matchReasons.includes(FUNDED_COLD_TAG)
          ? tailored.matchReasons
          : [...tailored.matchReasons, FUNDED_COLD_TAG];
        seenEmails.add(verified.email);
        seenStartupType.add(`${s.id}::firm_application`);
        await prisma.outreachApplication.upsert({
          where: {
            startupId_roleTitle_outreachType: {
              startupId: s.id,
              roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
              outreachType: "firm_application",
            },
          },
          create: {
            startupId: s.id,
            jobOpeningId: null,
            companyName: s.name,
            roleTitle: "Software / AI Engineering Intern (Cold Outreach)",
            jobUrl: s.careersUrl ?? s.website,
            targetEmail: verified.email,
            outreachType: "firm_application",
            emailCategory: verified.category,
            emailSourceUrl: pickedTarget.sourceUrl,
            matchScore: Math.max(tailored.matchScore, MIN_MATCH_SCORE),
            matchReasons: reasons,
            tailoredResumeJson: tailored.tailoredResume as unknown as Prisma.InputJsonValue,
            coverSubject: tailored.coverSubject,
            coverBody: tailored.coverBody,
            status: "queued",
          },
          update: {},
        });
        fundedQueued += 1;
      }
    }
    if (fundedQueued > 0) {
      console.log(`Seed-Series A cold-outreach tier queued ${fundedQueued} funded startup(s).`);
    }
  }

  if (hasSearchApiConfigured()) {
    const usage = getSearchApiUsage();
    console.log(`Search API queries used this run: ${usage.used}/${usage.limit}`);
  }

  const isGoogleFormUrl = (u: string) => /forms\.gle\/|docs\.google\.com\/forms\//i.test(u);
  const recentFormCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const recentFormJobs = await prisma.jobOpening.findMany({
    where: {
      classification: "verified_active",
      discoveredAt: { gte: recentFormCutoff },
      OR: [
        { url: { contains: "forms.gle" } },
        { url: { contains: "docs.google.com/forms" } },
      ],
    },
    include: { startup: { select: { name: true, careersUrl: true } } },
    orderBy: { discoveredAt: "desc" },
    take: 20,
  });
  for (const fj of recentFormJobs) {
    if (!fj.url || isBigMncCompany(fj.startup.name) || isAggregatorCompanyName(fj.startup.name)) continue;
    manualApplyList.push({
      companyName: fj.startup.name,
      roleTitle: fj.title,
      applyUrl: fj.url,
      careersUrl: fj.startup.careersUrl ?? "",
      reason: "google_form",
    });
  }

  const canSendNow =
    process.env.FORCE_SEND_NOW === "true" ||
    process.env.FORCE_WEEKEND === "true" ||
    (ist.hour >= SEND_START_HOUR && ist.hour < 21);

  if (manualApplyList.length > 0 && canSendNow) {
    const prioritizedManual = [...manualApplyList]
      .filter((m, idx, arr) => arr.findIndex((x) => x.companyName === m.companyName && x.roleTitle === m.roleTitle) === idx)
      .sort(
        (a, b) =>
          Number(isGoogleFormUrl(b.applyUrl)) - Number(isGoogleFormUrl(a.applyUrl)) ||
          Number(isStrictSoftwareInternRole(b.roleTitle, b.companyName)) -
            Number(isStrictSoftwareInternRole(a.roleTitle, a.companyName)) ||
          Number(/linkedin\.com|wellfound\.com/i.test(b.applyUrl)) -
            Number(/linkedin\.com|wellfound\.com/i.test(a.applyUrl))
      )
      .slice(0, 15);
    console.log(`--- Manual Careers-Page Apply List (top ${prioritizedManual.length} of ${manualApplyList.length}) ---`);
    const lines = prioritizedManual.map((m, idx) => {
      const formTag = isGoogleFormUrl(m.applyUrl) ? "[GOOGLE FORM] " : "";
      const prefillHint = isGoogleFormUrl(m.applyUrl)
        ? `\n   Pre-fill: npm run form:prefill -- "${m.applyUrl}" --open`
        : "";
      return `${idx + 1}. ${formTag}${m.companyName} — ${m.roleTitle} (${m.reason})\n   Apply: ${m.applyUrl || "N/A"}${m.careersUrl && m.careersUrl !== m.applyUrl ? `\n   Careers/Site: ${m.careersUrl}` : ""}${prefillHint}`;
    });
    console.log(lines.join("\n"));
    if (!DRY_RUN) {
      try {
        await sendSelfDigestEmail({
          subject: `[NCR Scout] Top ${prioritizedManual.length} Portal/Careers-Page Jobs to Apply Manually`,
          text: [
            `Hi ${profile.fullName},`,
            ``,
            `Showing top ${prioritizedManual.length} of ${manualApplyList.length} fresh jobs without public HR emails — apply directly via their links:`,
            ``,
            ...lines,
          ].join("\n"),
        });
        console.log(`Sent manual-apply digest (${prioritizedManual.length} jobs) to ${profile.email}.`);
      } catch (err) {
        console.error("Failed sending manual-apply digest:", err);
      }
    }
  }

  if (!canSendNow) {
    console.log(
      `Queue refresh complete (IST hour=${ist.hour}). Holding email sends until ${String(SEND_START_HOUR).padStart(2, "0")}:00 IST window.`
    );
    return;
  }

  // 2. Check remaining daily quotas (anchored to IST midnight; follow-ups have their own cap)
  const sentToday = await prisma.outreachApplication.count({
    where: { status: { in: ["sent", "replied"] }, sentAt: { gte: ist.startOfDayUtc } },
  });
  let remaining = Math.max(0, DAILY_CAP - sentToday);
  // Include "replied" so same-day replies after a follow-up (e.g. Nected) don't decrement the daily count
  const followUpsSentToday = await prisma.outreachApplication.count({
    where: {
      status: { in: ["sent", "replied"] },
      sentAt: { lt: ist.startOfDayUtc },
      followUpAt: null,
      updatedAt: { gte: ist.startOfDayUtc },
      NOT: { matchReasons: { has: DEPRECATED_EMAIL_TAG } },
    },
  });
  let followUpRemaining = Math.max(0, FOLLOWUP_DAILY_CAP - followUpsSentToday);
  console.log(
    `Sent today: ${sentToday}/${DAILY_CAP} new (remaining: ${remaining}) | ${followUpsSentToday}/${FOLLOWUP_DAILY_CAP} follow-ups (remaining: ${followUpRemaining})`
  );

  // 3. Clean up any queued rows below MIN_MATCH_SCORE, then send top queued matches
  const lowScoreSkipped = await prisma.outreachApplication.updateMany({
    where: {
      status: "queued",
      matchScore: { lt: MIN_MATCH_SCORE },
    },
    data: { status: "skipped" },
  });
  if (lowScoreSkipped.count > 0) {
    console.log(`Marked ${lowScoreSkipped.count} low-score (<${MIN_MATCH_SCORE}) queued row(s) as skipped.`);
  }

  let sentCount = 0;
  if (remaining > 0) {
    const rawReady = await prisma.outreachApplication.findMany({
      where: {
        status: "queued",
        matchScore: { gte: MIN_MATCH_SCORE },
      },
      include: {
        startup: {
          select: { fundingDate: true },
        },
      },
      orderBy: [{ createdAt: "desc" }, { matchScore: "desc" }],
      take: Math.max(remaining * 6, 300),
    });

    const jobIds = [
      ...new Set(rawReady.map((a) => a.jobOpeningId).filter((id): id is string => Boolean(id))),
    ];
    const linkedJobs =
      jobIds.length > 0
        ? await prisma.jobOpening.findMany({
            where: { id: { in: jobIds } },
            select: { id: true, postedDate: true, discoveredAt: true },
          })
        : [];
    const jobDateMap = new Map(linkedJobs.map((j) => [j.id, j]));

    const getPostDate = (app: (typeof rawReady)[number]): Date => {
      if (app.jobOpeningId) {
        const job = jobDateMap.get(app.jobOpeningId);
        if (job) return job.postedDate ?? job.discoveredAt;
      }
      if (app.matchReasons.includes(FUNDED_COLD_TAG) && app.startup?.fundingDate) {
        return app.startup.fundingDate;
      }
      return app.createdAt;
    };

    const getDayKey = (d: Date): number =>
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

    // Strictly latest-posted descending (by UTC calendar day), then email priority, matchScore, exact timestamp
    const rankCompare = (a: (typeof rawReady)[number], b: (typeof rawReady)[number]) => {
      const da = getPostDate(a);
      const db = getPostDate(b);
      return (
        getDayKey(db) - getDayKey(da) ||
        getEmailPriorityRank(a.emailCategory, a.targetEmail) -
          getEmailPriorityRank(b.emailCategory, b.targetEmail) ||
        b.matchScore - a.matchScore ||
        db.getTime() - da.getTime() ||
        b.createdAt.getTime() - a.createdAt.getTime()
      );
    };

    const fundedSentToday = await prisma.outreachApplication.count({
      where: {
        status: { in: ["sent", "replied"] },
        sentAt: { gte: ist.startOfDayUtc },
        matchReasons: { has: FUNDED_COLD_TAG },
      },
    });
    const fundedReserveLeft = Math.max(0, Math.min(FUNDED_COLD_RESERVE - fundedSentToday, remaining));
    const fundedPool = rawReady
      .filter((a) => a.matchReasons.includes(FUNDED_COLD_TAG))
      .sort(rankCompare);
    const activePool = rawReady
      .filter((a) => !a.matchReasons.includes(FUNDED_COLD_TAG))
      .sort(rankCompare);
    const reservedFunded = fundedPool.slice(0, fundedReserveLeft);
    const overflowFunded = fundedPool.slice(fundedReserveLeft);
    const readyToSend = [...reservedFunded, ...activePool, ...overflowFunded];

    for (const app of readyToSend) {
      if (remaining <= 0) break;
      const isFundedCold = app.matchReasons.includes(FUNDED_COLD_TAG);
      if (
        isBigMncCompany(app.companyName) ||
        isAggregatorCompanyName(app.companyName) ||
        (!isFundedCold && !isEntryLevelOrInternSoftwareRole(app.roleTitle, app.companyName)) ||
        !classifyViableOutreachEmail(app.targetEmail) ||
        !(await hasDeliverableMx(app.targetEmail))
      ) {
        await prisma.outreachApplication.update({
          where: { id: app.id },
          data: { status: "skipped" },
        });
        continue;
      }

      if (DRY_RUN) {
        const postDay = getPostDate(app).toISOString().slice(0, 10);
        console.log(
          `[DRY RUN] Would send [${postDay},p${getEmailPriorityRank(app.emailCategory, app.targetEmail)}${isFundedCold ? ",funded" : ""}] to ${app.targetEmail} (${app.emailCategory}) | ${app.companyName} - ${app.roleTitle} (${app.matchScore}%)`
        );
        remaining -= 1;
        continue;
      }

      const tailored = app.tailoredResumeJson as unknown as TailoredResumeData;
      const { pdfBuffer } = await renderTailoredResumePdf(profile, tailored);
      const safeFile = `${profile.fullName}_${app.companyName}_Resume.pdf`.replace(
        /[^a-zA-Z0-9._-]+/g,
        "_"
      );

      try {
        await sendOutreachEmail({
          fromName: profile.fullName,
          to: app.targetEmail,
          subject: app.coverSubject,
          text: app.coverBody,
          pdfFilename: safeFile,
          pdfBuffer,
        });
        const now = new Date();
        await prisma.outreachApplication.update({
          where: { id: app.id },
          data: {
            status: "sent",
            sentAt: now,
            followUpAt: new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000),
          },
        });
        sentCount += 1;
        remaining -= 1;
        console.log(`Sent [${sentCount}] -> ${app.targetEmail} (${app.companyName})`);
        if (remaining > 0) {
          await new Promise((r) => setTimeout(r, 15_000));
        }
      } catch (err) {
        console.error(`Failed sending to ${app.targetEmail}:`, err);
      }
    }
  } else {
    console.log("Daily new-application cap reached.");
  }

  console.log(`Weekday outreach completed. Sent ${sentCount} new applications.`);

  // 4. Send polite 4-day follow-ups using separate FOLLOWUP_DAILY_CAP (default 8/day)
  // Prioritize manual/portal applications scheduled for a specific day ahead of cold backlog.
  if (followUpRemaining > 0) {
    const now = new Date();
    const manualDueFollowUps = await prisma.outreachApplication.findMany({
      where: {
        status: "sent",
        followUpAt: { lte: now },
        matchReasons: { has: "portal_applied_manual" },
      },
      orderBy: { followUpAt: "asc" },
    });
    const generalDueFollowUps = await prisma.outreachApplication.findMany({
      where: {
        status: "sent",
        followUpAt: { lte: now },
        NOT: { matchReasons: { has: "portal_applied_manual" } },
      },
      orderBy: { followUpAt: "asc" },
      take: Math.max(followUpRemaining * 4, 32),
    });
    const dueFollowUps = [...manualDueFollowUps, ...generalDueFollowUps];

    let followUpsSent = 0;
    let dryRunFollowUps = 0;
    for (const app of dueFollowUps) {
      if (followUpRemaining <= 0 || dryRunFollowUps >= followUpRemaining) break;
      if (isBigMncCompany(app.companyName)) continue;
      if (isAggregatorCompanyName(app.companyName)) continue;
      if (!isEntryLevelOrInternSoftwareRole(app.roleTitle, app.companyName)) continue;
      if (!classifyViableOutreachEmail(app.targetEmail)) continue;
      if (!(await hasDeliverableMx(app.targetEmail))) continue;
      const followSubject = `Re: ${app.coverSubject}`;
      const followBody = [
        `Hi ${app.companyName} team,`,
        ``,
        `Following up briefly on my application for ${app.roleTitle} sent a few days ago. I'd love to contribute right away if the role is still open.`,
        ``,
        `Best,`,
        `${profile.fullName}`,
        profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
      ].join("\n");

      if (DRY_RUN) {
        console.log(`[DRY RUN] Would follow up -> ${app.targetEmail} (${app.companyName})`);
        dryRunFollowUps += 1;
        continue;
      }

      try {
        await sendOutreachEmail({
          fromName: profile.fullName,
          to: app.targetEmail,
          subject: followSubject,
          text: followBody,
        });
        await prisma.outreachApplication.update({
          where: { id: app.id },
          data: { followUpAt: null },
        });
        followUpsSent += 1;
        followUpRemaining -= 1;
        console.log(`Follow-up [${followUpsSent}] -> ${app.targetEmail} (${app.companyName})`);
        if (followUpRemaining > 0) {
          await new Promise((r) => setTimeout(r, 15_000));
        }
      } catch (err) {
        console.error(`Follow-up failed for ${app.targetEmail}:`, err);
      }
    }
    console.log(`Sent ${followUpsSent} follow-ups.`);
  } else {
    console.log("Daily follow-up cap reached.");
  }
}

main()
  .catch((err) => {
    console.error("Weekday outreach failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
