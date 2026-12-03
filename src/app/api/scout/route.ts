import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { executeScoutRun } from "@/lib/scout-runner";

export async function GET() {
  const runs = await prisma.scoutRun.findMany({
    orderBy: { startedAt: "desc" },
    take: 10,
  });
  return Response.json({ runs });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      cities?: string[];
      sources?: string[];
      query?: string;
      sinceDate?: string;
      maxTotal?: number;
      batchSize?: number;
      limit?: number;
      enrich?: boolean;
      forceRefresh?: boolean;
    };

    // On Vercel serverless (no python3/Playwright), dispatch the GitHub Actions workflow instead
    if (process.env.VERCEL === "1") {
      const token = process.env.GITHUB_TOKEN;
      if (!token) {
        return Response.json(
          {
            error:
              "Live scraping runs via GitHub Actions on Vercel. Add GITHUB_TOKEN in Vercel Environment Variables to trigger it from this button, or run locally with npm run dev.",
          },
          { status: 501 }
        );
      }

      const repo = process.env.GITHUB_REPO || "mehuldotdev/repo";
      const ghRes = await fetch(
        `https://api.github.com/repos/${repo}/actions/workflows/scout-refresh.yml/dispatches`,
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
              sources: (body.sources ?? []).join(","),
              query: body.query ?? "",
              since_date: body.sinceDate ?? "2026-06-01",
              max_total: String(body.maxTotal ?? body.limit ?? 0),
              batch_size: String(body.batchSize ?? 60),
              enrich: String(body.enrich ?? true),
              force_refresh: String(body.forceRefresh ?? false),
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
        logs: [
          `Dispatched GitHub Actions workflow (scout-refresh.yml) for ${repo}.`,
          "Results will appear in Neon PostgreSQL once the workflow completes (~2-5 minutes).",
        ],
      });
    }

    const result = await executeScoutRun({
      cities: body.cities,
      sources: body.sources,
      query: body.query,
      sinceDate: body.sinceDate,
      maxTotal: body.maxTotal ?? body.limit ?? 0,
      batchSize: body.batchSize ?? 60,
      enrich: body.enrich,
      forceRefresh: body.forceRefresh,
    });

    return Response.json(result);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Scout run failed";
    return Response.json({ error: message }, { status: 500 });
  }
}
