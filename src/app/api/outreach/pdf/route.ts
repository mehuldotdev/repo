import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { renderTailoredResumePdf } from "@/lib/gmail-sender";
import type { TailoredResumeData } from "@/lib/resume-pdf";

export async function GET(request: NextRequest) {
  const sp = request.nextUrl.searchParams;
  const id = sp.get("id");
  const format = sp.get("format") ?? "pdf";

  if (!id) {
    return Response.json({ error: "Missing application id" }, { status: 400 });
  }

  const [app, profile] = await Promise.all([
    prisma.outreachApplication.findUnique({ where: { id } }),
    prisma.masterProfile.findUnique({ where: { id: "default" } }),
  ]);

  if (!app || !profile) {
    return Response.json({ error: "Application or MasterProfile not found" }, { status: 404 });
  }

  const tailored = app.tailoredResumeJson as unknown as TailoredResumeData;
  const { html, pdfBuffer } = await renderTailoredResumePdf(profile, tailored);

  if (format === "html" || !pdfBuffer) {
    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const safeFile = `${profile.fullName}_${app.companyName}_Resume`
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 60);

  return new Response(new Uint8Array(pdfBuffer), {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${safeFile}.pdf"`,
    },
  });
}
