import { Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { executeScoutRun } from "@/lib/scout-runner";

export const LIVE_JOB_SOURCES = [
  "linkedin_jobs",
  "devsunite",
  "useastra",
  "unstop_jobs",
  "gullyhire",
  "wellfound",
  "careerlift",
  "internshala",
  "instahyre",
];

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
  const roleTypes = splitCsv(sp.get("roleType"));
  const sourceFilter = (sp.get("source") ?? "").trim().toLowerCase();
  const dateFrom = sp.get("dateFrom") ?? "2026-06-01";
  const limitParam = Number(sp.get("limit") ?? "250");
  const take =
    Number.isFinite(limitParam) && limitParam > 0
      ? Math.min(limitParam, 500)
      : 250;

  const where: Prisma.JobOpeningWhereInput = {
    classification: "verified_active",
  };

  if (locations.length > 0) {
    where.OR = [
      { location: { in: locations } },
      { startup: { location: { in: locations } } },
    ];
  }

  if (roleTypes.length > 0) {
    where.roleType = { in: roleTypes };
  }

  if (dateFrom) {
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : []),
      {
        OR: [
          { postedDate: { gte: new Date(dateFrom) } },
          {
            AND: [
              { postedDate: null },
              { discoveredAt: { gte: new Date(dateFrom) } },
            ],
          },
        ],
      },
    ];
  }

  if (sourceFilter) {
    const domainHint =
      sourceFilter === "linkedin"
        ? "linkedin.com"
        : sourceFilter === "devsunite"
          ? "devsunite.com"
          : sourceFilter === "unstop"
            ? "unstop.com"
            : sourceFilter === "astra"
              ? "useastra.in"
              : sourceFilter === "gullyhire"
                ? "gullyhire.in"
                : sourceFilter === "wellfound"
                  ? "wellfound.com"
                  : sourceFilter === "careerlift"
                    ? "carrerlift.in"
                    : sourceFilter === "internshala"
                      ? "internshala.com"
                      : sourceFilter === "instahyre"
                        ? "instahyre.com"
                        : sourceFilter;
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : []),
      {
        OR: [
          { sourceUrl: { contains: domainHint, mode: "insensitive" } },
          { url: { contains: domainHint, mode: "insensitive" } },
        ],
      },
    ];
  }

  if (q) {
    // Comma-separated phrases are ORed together; whitespace tokens inside a phrase are ANDed.
    const phrases = q
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);

    if (phrases.length > 0) {
      const phraseConditions: Prisma.JobOpeningWhereInput[] = phrases.map((phrase) => {
        const tokens = phrase.split(/\s+/).filter(Boolean);
        return {
          AND: tokens.map((token) => ({
            OR: [
              { title: { contains: token, mode: "insensitive" } },
              { roleType: { contains: token, mode: "insensitive" } },
              { location: { contains: token, mode: "insensitive" } },
              { startup: { name: { contains: token, mode: "insensitive" } } },
              { startup: { industry: { contains: token, mode: "insensitive" } } },
            ],
          })),
        };
      });

      where.AND = [
        ...(Array.isArray(where.AND) ? where.AND : []),
        { OR: phraseConditions },
      ];
    }
  }

  const [total, jobs, lastJobRun] = await Promise.all([
    prisma.jobOpening.count({ where }),
    prisma.jobOpening.findMany({
      where,
      take,
      include: {
        startup: {
          select: {
            id: true,
            name: true,
            website: true,
            domain: true,
            location: true,
            industry: true,
            fundingStage: true,
            fundingAmount: true,
          },
        },
      },
      orderBy: [
        { postedDate: { sort: "desc", nulls: "last" } },
        { discoveredAt: "desc" },
      ],
    }),
    prisma.scoutRun.findFirst({
      where: {
        status: "completed",
        sources: { hasSome: LIVE_JOB_SOURCES },
      },
      orderBy: { finishedAt: "desc" },
      select: { finishedAt: true, itemsUpserted: true, sources: true },
    }),
  ]);

  return Response.json({
    jobs,
    total,
    lastJobRun,
  });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      cities?: string[];
      query?: string;
    };

    if (process.env.VERCEL === "1") {
      const token = process.env.GITHUB_TOKEN;
      if (!token) {
        return Response.json(
          {
            error:
              "Live job syncing runs via GitHub Actions on Vercel. Add GITHUB_TOKEN in Vercel Environment Variables or run npm run jobs:watch locally.",
          },
          { status: 501 }
        );
      }

      const repo = process.env.GITHUB_REPO || "mehuldotdev/repo";
      const ghRes = await fetch(
        `https://api.github.com/repos/${repo}/actions/workflows/jobs-pulse.yml/dispatches`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            ref: "main",
            inputs: {
              cities: (body.cities ?? []).join(","),
              query: body.query ?? "",
            },
          }),
        }
      );

      if (!ghRes.ok) {
        const errTxt = await ghRes.text();
        return Response.json(
          { error: `GitHub Actions dispatch failed (${ghRes.status}): ${errTxt.slice(0, 200)}` },
          { status: 502 }
        );
      }

      return Response.json({
        dispatched: true,
        discovered: 0,
        upserted: 0,
      });
    }

    const result = await executeScoutRun({
      cities: body.cities,
      sources: LIVE_JOB_SOURCES,
      query: body.query ?? "",
      sinceDate: "2026-06-01",
      maxTotal: 0,
      batchSize: 80,
      enrich: false,
      forceRefresh: false,
    });

    return Response.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Live jobs sync failed";
    return Response.json({ error: message }, { status: 500 });
  }
}
