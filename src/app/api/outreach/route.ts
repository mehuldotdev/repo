import type { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { classifyViableOutreachEmail } from "@/lib/email-filter";
import {
  discoverViableEmailForWebsite,
  scoreAndTailorJob,
} from "@/lib/outreach-engine";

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

    // Find active intern/fresher/engineering openings at startups with websites
    const openings = await prisma.jobOpening.findMany({
      where: {
        classification: "verified_active",
        roleType: {
          in: ["internship", "fresher", "backend", "fullstack", "frontend", "ai_ml", "swe"],
        },
        startup: {
          website: { not: null },
          ...(cityFilter ? { location: cityFilter } : {}),
        },
      },
      include: {
        startup: {
          select: {
            id: true,
            name: true,
            website: true,
            industry: true,
            description: true,
          },
        },
      },
      orderBy: [{ postedDate: { sort: "desc", nulls: "last" } }, { discoveredAt: "desc" }],
      take: 140,
    });

    // Skip startups/roles already queued or sent
    const existing = await prisma.outreachApplication.findMany({
      select: { startupId: true, roleTitle: true, targetEmail: true },
    });
    const seenStartupRole = new Set(
      existing.map((e) => `${e.startupId}::${e.roleTitle.toLowerCase()}`)
    );
    const seenStartup = new Set(existing.map((e) => e.startupId));

    // One top opening per startup to avoid spamming the same company
    const candidateJobs: typeof openings = [];
    const pickedStartups = new Set<string>();
    for (const op of openings) {
      if (pickedStartups.has(op.startupId) || seenStartup.has(op.startupId)) continue;
      if (seenStartupRole.has(`${op.startupId}::${op.title.toLowerCase()}`)) continue;
      if (body.roleFilter && !op.title.toLowerCase().includes(body.roleFilter.toLowerCase())) {
        continue;
      }
      pickedStartups.add(op.startupId);
      candidateJobs.push(op);
      if (candidateJobs.length >= limit * 2) break;
    }

    let created = 0;
    let rejectedNonViable = 0;
    let noEmailFound = 0;

    for (const op of candidateJobs) {
      if (created >= limit) break;
      const emailFound = await discoverViableEmailForWebsite(op.startup.website);
      if (!emailFound) {
        noEmailFound += 1;
        continue;
      }
      // Double-check strict viable filter (excludes sales/support/info/contact)
      const verified = classifyViableOutreachEmail(emailFound.best.email);
      if (!verified) {
        rejectedNonViable += 1;
        continue;
      }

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
          startupId_roleTitle: {
            startupId: op.startup.id,
            roleTitle: op.title,
          },
        },
        create: {
          startupId: op.startup.id,
          jobOpeningId: op.id,
          companyName: op.startup.name,
          roleTitle: op.title,
          jobUrl: op.url,
          targetEmail: verified.email,
          emailCategory: verified.category,
          emailSourceUrl: emailFound.sourceUrl,
          matchScore: tailored.matchScore,
          matchReasons: tailored.matchReasons,
          tailoredResumeJson: tailored.tailoredResume as unknown as Prisma.InputJsonValue,
          coverSubject: tailored.coverSubject,
          coverBody: tailored.coverBody,
          status: "queued",
        },
        update: {},
      });
      created += 1;
    }

    return Response.json({
      created,
      scanned: candidateJobs.length,
      noEmailFound,
      rejectedNonViable,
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
