import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";

export async function GET(
  _req: NextRequest,
  ctx: RouteContext<"/api/startups/[id]">
) {
  const { id } = await ctx.params;
  const startup = await prisma.startup.findUnique({
    where: { id },
    include: {
      openings: {
        orderBy: { discoveredAt: "desc" },
      },
      fundingEvents: {
        orderBy: { announcedAt: { sort: "desc", nulls: "last" } },
      },
    },
  });

  if (!startup) {
    return Response.json({ error: "Startup not found" }, { status: 404 });
  }

  return Response.json({ startup });
}
