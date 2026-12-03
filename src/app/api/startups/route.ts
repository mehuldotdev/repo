import { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { NCR_CITIES } from "@/lib/types";

function splitCsv(val: string | null): string[] {
  if (!val) return [];
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const q = (sp.get("q") ?? "").trim();
  const locations = splitCsv(sp.get("location"));
  const industries = splitCsv(sp.get("industry"));
  const stages = splitCsv(sp.get("fundingStage"));
  const dateFrom = sp.get("dateFrom");
  const dateTo = sp.get("dateTo");
  const hiring = sp.get("hiring") ?? "all";
  const limitParam = Number(sp.get("limit") ?? "250");
  const take = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 1000) : 250;

  const where: Prisma.StartupWhereInput = {};

  if (locations.length > 0) {
    where.location = { in: locations };
  }
  if (industries.length > 0) {
    where.industry = { in: industries };
  }
  if (stages.length > 0) {
    where.fundingStage = { in: stages };
  }
  if (dateFrom || dateTo) {
    const dateBounds = {
      ...(dateFrom ? { gte: new Date(dateFrom) } : {}),
      ...(dateTo ? { lte: new Date(`${dateTo}T23:59:59.999Z`) } : {}),
    };
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : []),
      {
        OR: [
          { fundingDate: dateBounds },
          {
            AND: [
              { fundingDate: null },
              { openings: { some: { postedDate: dateBounds } } },
            ],
          },
        ],
      },
    ];
  }

  if (hiring === "openings") {
    where.openings = { some: { classification: "verified_active" } };
  } else if (hiring === "internship") {
    where.openings = { some: { roleType: "internship", classification: "verified_active" } };
  } else if (hiring === "fresher") {
    where.openings = { some: { roleType: "fresher", classification: "verified_active" } };
  } else if (hiring === "signals") {
    where.openings = { some: {} };
  } else if (hiring === "careers") {
    where.careersUrl = { not: null };
  }

  if (q) {
    where.OR = [
      { name: { contains: q, mode: "insensitive" } },
      { description: { contains: q, mode: "insensitive" } },
      { industry: { contains: q, mode: "insensitive" } },
      { location: { contains: q, mode: "insensitive" } },
      { domain: { contains: q, mode: "insensitive" } },
      { cin: { contains: q, mode: "insensitive" } },
      { investors: { has: q } },
      { founders: { has: q } },
    ];
  }

  const [total, rows, locGroups, indGroups, stageGroups, recentRuns] = await Promise.all([
    prisma.startup.count({ where }),
    prisma.startup.findMany({
      where,
      take,
      include: {
        openings: {
          orderBy: { discoveredAt: "desc" },
        },
        fundingEvents: {
          orderBy: { announcedAt: { sort: "desc", nulls: "last" } },
        },
      },
      orderBy: [
        { fundingDate: { sort: "desc", nulls: "last" } },
        { lastVerifiedAt: "desc" },
      ],
    }),
    prisma.startup.groupBy({
      by: ["location"],
      _count: { _all: true },
    }),
    prisma.startup.groupBy({
      by: ["industry"],
      where: { industry: { not: null } },
      _count: { _all: true },
    }),
    prisma.startup.groupBy({
      by: ["fundingStage"],
      where: { fundingStage: { not: null } },
      _count: { _all: true },
    }),
    prisma.scoutRun.findMany({
      orderBy: { startedAt: "desc" },
      take: 6,
    }),
  ]);

  const locMap = new Map<string, number>(NCR_CITIES.map((c) => [c, 0]));
  for (const g of locGroups) {
    locMap.set(g.location, g._count._all);
  }

  return Response.json({
    startups: rows,
    total,
    facets: {
      locations: Array.from(locMap.entries()).map(([value, count]) => ({ value, count })),
      industries: indGroups
        .filter((g) => g.industry)
        .map((g) => ({ value: g.industry as string, count: g._count._all }))
        .sort((a, b) => b.count - a.count),
      stages: stageGroups
        .filter((g) => g.fundingStage)
        .map((g) => ({ value: g.fundingStage as string, count: g._count._all }))
        .sort((a, b) => b.count - a.count),
    },
    recentRuns,
  });
}
