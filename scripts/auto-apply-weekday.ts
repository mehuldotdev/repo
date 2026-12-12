import { Prisma } from "@prisma/client";
import { classifyViableOutreachEmail } from "../src/lib/email-filter";
import {
  renderTailoredResumePdf,
  sendOutreachEmail,
} from "../src/lib/gmail-sender";
import {
  discoverViableEmailForWebsite,
  scoreAndTailorJob,
} from "../src/lib/outreach-engine";
import { prisma } from "../src/lib/prisma";
import type { TailoredResumeData } from "../src/lib/resume-pdf";

const DAILY_CAP = Math.min(Number(process.env.OUTREACH_DAILY_CAP ?? "15") || 15, 25);
const MIN_MATCH_SCORE = Number(process.env.OUTREACH_MIN_SCORE ?? "70") || 70;
const DRY_RUN = process.env.OUTREACH_DRY_RUN === "true";

function isIstWeekday(): boolean {
  const istDay = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Kolkata",
    weekday: "short",
  }).format(new Date());
  return !["Sat", "Sun"].includes(istDay);
}

async function main() {
  if (!isIstWeekday() && process.env.FORCE_WEEKEND !== "true") {
    console.log("Skipping automated outreach on weekend (Mon-Fri IST schedule).");
    return;
  }

  const profile = await prisma.masterProfile.findUnique({
    where: { id: "default" },
  });
  if (!profile) {
    console.error("MasterProfile not found. Save your resume profile first.");
    process.exit(1);
  }
  console.log(`Loaded MasterProfile for ${profile.fullName} (${profile.email}). Querying openings...`);

  // 1. Discover & tailor new viable intern/fresher opportunities into queue
  const openings = await prisma.jobOpening.findMany({
    where: {
      classification: "verified_active",
      roleType: {
        in: ["internship", "fresher", "backend", "fullstack", "frontend", "ai_ml", "swe"],
      },
      startup: { website: { not: null } },
    },
    include: {
      startup: {
        select: { id: true, name: true, website: true, industry: true, description: true },
      },
    },
    orderBy: [{ postedDate: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }],
    take: 100,
  });

  const existingApps = await prisma.outreachApplication.findMany({
    select: { startupId: true, targetEmail: true },
  });
  const seenStartups = new Set(existingApps.map((a) => a.startupId));
  const seenEmails = new Set(existingApps.map((a) => a.targetEmail.toLowerCase()));

  let queuedNow = 0;
  const toScan = openings
    .filter((op) => {
      if (seenStartups.has(op.startupId)) return false;
      seenStartups.add(op.startupId);
      return true;
    })
    .slice(0, 24);
  console.log(`Scanning ${toScan.length} candidate startups for viable non-sales/non-support emails...`);

  for (let i = 0; i < toScan.length && queuedNow < 15; i += 6) {
    const batch = toScan.slice(i, i + 6);
    const scannedBatch = await Promise.all(
      batch.map(async (op) => ({
        op,
        found: await discoverViableEmailForWebsite(op.startup.website),
      }))
    );
    for (const { op, found } of scannedBatch) {
      if (queuedNow >= 15 || !found) continue;
      const verified = classifyViableOutreachEmail(found.best.email);
      if (!verified || seenEmails.has(verified.email)) continue;
      seenEmails.add(verified.email);

      const tailored = await scoreAndTailorJob(profile, {
        startupId: op.startup.id,
        companyName: op.startup.name,
        website: op.startup.website,
        industry: op.startup.industry,
        description: op.startup.description,
        jobOpeningId: op.id,
        roleTitle: op.title,
        roleType: op.roleType,
        jobUrl: op.url,
      });

      await prisma.outreachApplication.upsert({
        where: {
          startupId_roleTitle: { startupId: op.startup.id, roleTitle: op.title },
        },
        create: {
          startupId: op.startup.id,
          jobOpeningId: op.id,
          companyName: op.startup.name,
          roleTitle: op.title,
          jobUrl: op.url,
          targetEmail: verified.email,
          emailCategory: verified.category,
          emailSourceUrl: found.sourceUrl,
          matchScore: tailored.matchScore,
          matchReasons: tailored.matchReasons,
          tailoredResumeJson: tailored.tailoredResume as unknown as Prisma.InputJsonValue,
          coverSubject: tailored.coverSubject,
          coverBody: tailored.coverBody,
          status: "queued",
        },
        update: {},
      });
      queuedNow += 1;
    }
  }
  console.log(`Discovered & queued ${queuedNow} new viable matches.`);

  // 2. Check remaining daily send quota
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const sentToday = await prisma.outreachApplication.count({
    where: { status: { in: ["sent", "replied"] }, sentAt: { gte: startOfDay } },
  });
  let remaining = Math.max(0, DAILY_CAP - sentToday);
  console.log(`Sent today: ${sentToday}/${DAILY_CAP}. Remaining quota: ${remaining}`);

  if (remaining === 0) {
    console.log("Daily safe cap reached.");
    return;
  }

  // 3. Send top queued matches (matchScore >= MIN_MATCH_SCORE)
  const readyToSend = await prisma.outreachApplication.findMany({
    where: {
      status: "queued",
      matchScore: { gte: MIN_MATCH_SCORE },
    },
    orderBy: [{ matchScore: "desc" }, { createdAt: "asc" }],
    take: remaining,
  });

  let sentCount = 0;
  for (const app of readyToSend) {
    if (remaining <= 0) break;
    if (!classifyViableOutreachEmail(app.targetEmail)) continue;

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

  console.log(`Weekday outreach completed. Sent ${sentCount} new applications.`);

  // 4. Send up to 4 polite 4-day follow-ups within remaining daily quota
  if (remaining > 0) {
    const dueFollowUps = await prisma.outreachApplication.findMany({
      where: {
        status: "sent",
        followUpAt: { lte: new Date() },
      },
      orderBy: { followUpAt: "asc" },
      take: Math.min(remaining, 4),
    });

    let followUpsSent = 0;
    for (const app of dueFollowUps) {
      if (!classifyViableOutreachEmail(app.targetEmail)) continue;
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
        remaining -= 1;
        console.log(`Follow-up [${followUpsSent}] -> ${app.targetEmail} (${app.companyName})`);
        if (remaining > 0) {
          await new Promise((r) => setTimeout(r, 15_000));
        }
      } catch (err) {
        console.error(`Follow-up failed for ${app.targetEmail}:`, err);
      }
    }
    console.log(`Sent ${followUpsSent} follow-ups.`);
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
