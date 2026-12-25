import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Prisma } from "@prisma/client";
import {
  deprecateBlockedEmails,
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
const MIN_MATCH_SCORE = Number(process.env.OUTREACH_MIN_SCORE ?? "70") || 70;
const MAX_JOB_AGE_HOURS = Number(process.env.OUTREACH_MAX_AGE_HOURS ?? "72") || 72;
const BACKFILL_MAX_AGE_DAYS = Number(process.env.OUTREACH_BACKFILL_DAYS ?? "30") || 30;
const DRY_RUN = process.env.OUTREACH_DRY_RUN === "true";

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

  // Separate known-website startups (always scan first) and resolve missing websites in parallel batches of 6
  const withSite = rawCandidates.filter((op) => Boolean(op.startup.website));
  const missingSite = rawCandidates.filter((op) => !op.startup.website).slice(0, 60);
  const toScan: typeof rawCandidates = withSite.slice(0, 80);

  let resolveAttempts = 0;
  for (let i = 0; i < missingSite.length && toScan.length < 80; i += 6) {
    const batch = missingSite.slice(i, i + 6);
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
        if (toScan.length < 80) toScan.push(op);
      } else {
        await markStartupScanMiss(op.startup.id, "outreach_no_website");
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
  console.log(`Deep-scanning ${toScan.length} candidate startups (resolved ${resolveAttempts} missing-website lookups)...`);

  for (let i = 0; i < toScan.length && queuedNow < 40; i += 4) {
    const batch = toScan.slice(i, i + 4);
    const scannedBatch = await Promise.all(
      batch.map(async (op) => ({
        op,
        targets: await discoverDeepOutreachTargets(
          op.startup.website,
          op.startup.careersUrl,
          op.startup.name
        ),
      }))
    );
    for (const { op, targets } of scannedBatch) {
      if (queuedNow >= 40) continue;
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
        await markStartupScanMiss(op.startup.id, "outreach_no_email");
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
  if (hasSearchApiConfigured()) {
    const usage = getSearchApiUsage();
    console.log(`Search API queries used this run: ${usage.used}/${usage.limit}`);
  }

  if (manualApplyList.length > 0) {
    const prioritizedManual = [...manualApplyList]
      .filter((m, idx, arr) => arr.findIndex((x) => x.companyName === m.companyName && x.roleTitle === m.roleTitle) === idx)
      .sort(
        (a, b) =>
          Number(isStrictSoftwareInternRole(b.roleTitle, b.companyName)) -
            Number(isStrictSoftwareInternRole(a.roleTitle, a.companyName)) ||
          Number(/linkedin\.com|wellfound\.com/i.test(b.applyUrl)) -
            Number(/linkedin\.com|wellfound\.com/i.test(a.applyUrl))
      )
      .slice(0, 15);
    console.log(`--- Manual Careers-Page Apply List (top ${prioritizedManual.length} of ${manualApplyList.length}) ---`);
    const lines = prioritizedManual.map(
      (m, idx) =>
        `${idx + 1}. ${m.companyName} — ${m.roleTitle} (${m.reason})\n   Apply: ${m.applyUrl || "N/A"}${m.careersUrl && m.careersUrl !== m.applyUrl ? `\n   Careers/Site: ${m.careersUrl}` : ""}`
    );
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

  // 2. Check remaining daily quotas (anchored to IST midnight; follow-ups have their own cap)
  const sentToday = await prisma.outreachApplication.count({
    where: { status: { in: ["sent", "replied"] }, sentAt: { gte: ist.startOfDayUtc } },
  });
  let remaining = Math.max(0, DAILY_CAP - sentToday);
  const followUpsSentToday = await prisma.outreachApplication.count({
    where: {
      status: "sent",
      sentAt: { lt: ist.startOfDayUtc },
      followUpAt: null,
      updatedAt: { gte: ist.startOfDayUtc },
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
    const readyToSend = await prisma.outreachApplication.findMany({
      where: {
        status: "queued",
        matchScore: { gte: MIN_MATCH_SCORE },
      },
      orderBy: [{ matchScore: "desc" }, { createdAt: "asc" }],
      take: Math.max(remaining * 4, 60),
    });

    for (const app of readyToSend) {
      if (remaining <= 0) break;
      if (
        isBigMncCompany(app.companyName) ||
        !isEntryLevelOrInternSoftwareRole(app.roleTitle, app.companyName) ||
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
        console.log(`[DRY RUN] Would send to ${app.targetEmail} (${app.emailCategory}) | ${app.companyName} - ${app.roleTitle} (${app.matchScore}%)`);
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
  if (followUpRemaining > 0) {
    const dueFollowUps = await prisma.outreachApplication.findMany({
      where: {
        status: "sent",
        followUpAt: { lte: new Date() },
      },
      orderBy: { followUpAt: "asc" },
      take: Math.max(followUpRemaining * 4, 32),
    });

    let followUpsSent = 0;
    let dryRunFollowUps = 0;
    for (const app of dueFollowUps) {
      if (followUpRemaining <= 0 || dryRunFollowUps >= followUpRemaining) break;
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
