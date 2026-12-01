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
      maxTotal?: number;
      batchSize?: number;
      limit?: number;
      enrich?: boolean;
      forceRefresh?: boolean;
    };

    const result = await executeScoutRun({
      cities: body.cities,
      sources: body.sources,
      query: body.query,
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
