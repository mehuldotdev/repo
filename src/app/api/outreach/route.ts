import type { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { classifyViableOutreachEmail } from "@/lib/email-filter";
import {
  discoverDeepOutreachTargets,
  scoreAndTailorJob,
} from "@/lib/outreach-engine";
import {
  isStrictSoftwareInternRole,
  OUTREACH_ELIGIBLE_ROLE_TYPES,
} from "@/lib/role-filter";
import {
  isRecentlyScannedWithoutEmail,
  markStartupScanMiss,
  resolveAndSaveStartupWebsite,
} from "@/lib/website-resolver";

const DAILY_SAFE_CAP = 25;

async function getSentTodayCount(): Promise<number> {
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  return prisma.outreachApplication.count({
    where: {
      status: { in: ["sent", "replied"] },
      sentAt: { gte: startOfDay },
    },
  });
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const status = (sp.get("status") ?? "").trim();

  const where: Prisma.OutreachApplicationWhereInput = {};
  if (status && status !== "all") {
    if (status === "follow_up_due") {
      where.status = "sent";
      where.followUpAt = { lte: new Date() };
    } else {
      where.status = status;
    }
  }

  const [applications, sentToday, profile] = await Promise.all([
    prisma.outreachApplication.findMany({
      where,
      include: {
        startup: {
          select: {
            id: true,
            name: true,
            location: true,
            industry: true,
            website: true,
            fundingStage: true,
            fundingAmount: true,
          },
        },
      },
      orderBy: [{ matchScore: "desc" }, { createdAt: "desc" }],
      take: 200,
    }),
    getSentTodayCount(),
    prisma.masterProfile.findUnique({ where: { id: "default" } }),
  ]);

  return Response.json({
    applications,
    sentToday,
    dailyCap: DAILY_SAFE_CAP,
    hasProfile: Boolean(profile),
    llmConfigured: Boolean(
      process.env.GEMINI_API_KEY?.trim() || process.env.OPENAI_API_KEY?.trim()
    ),
  });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      limit?: number;
      city?: string;
      roleFilter?: string;
    };

    const profile = await prisma.masterProfile.findUnique({
      where: { id: "default" },
    });
    if (!profile) {
      return Response.json(
        { error: "Save your Master Resume Profile first so the LLM can tailor resumes and score jobs." },
        { status: 400 }
      );
    }

    const limit = Math.min(Math.max(Number(body.limit ?? 15) || 15, 1), 30);
    const cityFilter = (body.city ?? "").trim();

    // Find active software/AI/ML/data/full-stack intern openings at NCR startups
    const openings = await prisma.jobOpening.findMany({
      where: {
        classification: "verified_active",
        roleType: {
          in: [...OUTREACH_ELIGIBLE_ROLE_TYPES],
        },
        ...(cityFilter ? { startup: { location: cityFilter } } : {}),
      },
      include: {
        startup: {
          select: {
            id: true,
            name: true,
            location: true,
            website: true,
            industry: true,
            description: true,
            lastEnrichStatus: true,
            lastEnrichedAt: true,
          },
        },
      },
      orderBy: [{ postedDate: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }],
      take: 600,
    });

    // Skip startup+type pairs already queued or sent
    const existing = await prisma.outreachApplication.findMany({
      select: { startupId: true, roleTitle: true, outreachType: true, targetEmail: true },
    });
    const seenStartupType = new Set(
      existing.map((e) => `${e.startupId}::${e.outreachType}`)
    );
    const seenEmails = new Set(existing.map((e) => e.targetEmail.toLowerCase()));

    // One top software/AI/data intern opening per startup to inspect deeply for firm + employee referral emails
    const candidateJobs: typeof openings = [];
    const pickedStartups = new Set<string>();
    let resolveAttempts = 0;
    for (const op of openings) {
      if (!isStrictSoftwareInternRole(op.title, op.startup.name)) continue;
      if (pickedStartups.has(op.startupId)) continue;
      if (seenStartupType.has(`${op.startupId}::firm_application`) && seenStartupType.has(`${op.startupId}::employee_referral`)) {
        continue;
      }
      if (
        isRecentlyScannedWithoutEmail(
          op.startup.lastEnrichStatus,
          op.startup.lastEnrichedAt
        )
      ) {
        continue;
      }
      if (body.roleFilter && !op.title.toLowerCase().includes(body.roleFilter.toLowerCase())) {
        continue;
      }
      pickedStartups.add(op.startupId);
      if (!op.startup.website) {
        if (resolveAttempts >= 12) continue;
        resolveAttempts += 1;
        op.startup.website = await resolveAndSaveStartupWebsite(
          op.startup.id,
          op.startup.name,
          op.startup.location
        );
        if (!op.startup.website) {
          await markStartupScanMiss(op.startup.id, "outreach_no_website");
          continue;
        }
      }
      candidateJobs.push(op);
      if (candidateJobs.length >= limit * 2) break;
    }

    let created = 0;
    let firmQueued = 0;
    let referralQueued = 0;
    let noEmailFound = 0;

    for (let i = 0; i < candidateJobs.length && created < limit * 2; i += 4) {
      const batch = candidateJobs.slice(i, i + 4);
      const discovered = await Promise.all(
        batch.map(async (op) => ({
          op,
          targets: await discoverDeepOutreachTargets(op.startup.website),
        }))
      );

      for (const { op, targets } of discovered) {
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
          noEmailFound += 1;
          await markStartupScanMiss(op.startup.id, "outreach_no_email");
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
              status: "queued",
            },
            update: {},
          });
          created += 1;
          if (isReferral) referralQueued += 1;
          else firmQueued += 1;
        }
      }
    }

    return Response.json({
      created,
      firmQueued,
      referralQueued,
      scanned: candidateJobs.length,
      noEmailFound,
      rejectedNonViable: 0,
    });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Outreach queue generation failed" },
      { status: 500 }
    );
  }
}

export async function PATCH(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      id: string;
      targetEmail?: string;
      coverSubject?: string;
      coverBody?: string;
      tailoredResumeJson?: Prisma.InputJsonValue;
      status?: string;
    };
    if (!body.id) {
      return Response.json({ error: "Missing application id" }, { status: 400 });
    }

    const updateData: Prisma.OutreachApplicationUpdateInput = {};

    if (body.targetEmail !== undefined) {
      const classified = classifyViableOutreachEmail(body.targetEmail);
      if (!classified) {
        return Response.json(
          {
            error:
              "Email rejected: sales, customer support, generic info/contact, or placeholder emails are blocked to protect reply rates.",
          },
          { status: 400 }
        );
      }
      updateData.targetEmail = classified.email;
      updateData.emailCategory = classified.category;
    }

    if (body.coverSubject !== undefined) updateData.coverSubject = body.coverSubject;
    if (body.coverBody !== undefined) updateData.coverBody = body.coverBody;
    if (body.tailoredResumeJson !== undefined) {
      updateData.tailoredResumeJson = body.tailoredResumeJson;
    }

    if (body.status !== undefined) {
      if (body.status === "sent") {
        const sentToday = await getSentTodayCount();
        if (sentToday >= DAILY_SAFE_CAP) {
          return Response.json(
            {
              error: `Daily safe cap (${DAILY_SAFE_CAP} outreach emails/day) reached to protect your Gmail deliverability.`,
            },
            { status: 429 }
          );
        }
        const now = new Date();
        const followUp = new Date(now.getTime() + 4 * 24 * 60 * 60 * 1000);
        updateData.sentAt = now;
        updateData.followUpAt = followUp;
      }
      updateData.status = body.status;
    }

    const updated = await prisma.outreachApplication.update({
      where: { id: body.id },
      data: updateData,
    });

    return Response.json({ application: updated });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Update failed" },
      { status: 500 }
    );
  }
}
