import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { buildResumeHtml, type TailoredResumeData } from "@/lib/resume-pdf";

function renderHtmlToPdfViaPython(html: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const tmpDir = os.tmpdir();
    const id = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const htmlPath = path.join(tmpDir, `resume_${id}.html`);
    const pdfPath = path.join(tmpDir, `resume_${id}.pdf`);
    fs.writeFileSync(htmlPath, html, "utf-8");

    const venvPy = path.resolve("collector", ".venv", "bin", "python");
    const pyExe = fs.existsSync(venvPy) ? venvPy : "python3";
    const script = [
      "from playwright.sync_api import sync_playwright",
      "import sys",
      "with sync_playwright() as p:",
      "  b = p.chromium.launch(headless=True)",
      "  pg = b.new_page()",
      "  pg.goto('file://' + sys.argv[1], wait_until='networkidle')",
      "  pg.pdf(path=sys.argv[2], format='A4', print_background=True)",
      "  b.close()",
    ].join("\n");

    const child = spawn(/*turbopackIgnore: true*/ pyExe, ["-c", script, htmlPath, pdfPath]);
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.on("close", (code) => {
      try {
        if (code !== 0 || !fs.existsSync(pdfPath)) {
          reject(new Error(`PDF render failed (${code}): ${stderr.slice(0, 200)}`));
          return;
        }
        const buf = fs.readFileSync(pdfPath);
        resolve(buf);
      } finally {
        try {
          if (fs.existsSync(htmlPath)) fs.unlinkSync(htmlPath);
          if (fs.existsSync(pdfPath)) fs.unlinkSync(pdfPath);
        } catch {
          // ignore cleanup
        }
      }
    });
  });
}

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
  const html = buildResumeHtml(profile, tailored);

  if (format === "html") {
    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const safeFile = `${profile.fullName}_${app.companyName}_Resume`
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .slice(0, 60);

  try {
    const pdfBuf = await renderHtmlToPdfViaPython(html);
    return new Response(new Uint8Array(pdfBuf), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${safeFile}.pdf"`,
      },
    });
  } catch {
    // Fallback on serverless environments without Chromium: return print-ready HTML
    return new Response(html, {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
}
