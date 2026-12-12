import type { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";

const COMMON_SKILLS = [
  "TypeScript", "JavaScript", "Python", "Java", "C++", "Go", "Rust",
  "React", "Next.js", "Node.js", "Express", "FastAPI", "Django", "Flask",
  "PostgreSQL", "MySQL", "MongoDB", "Redis", "Prisma", "Docker", "Kubernetes",
  "AWS", "GCP", "Azure", "Linux", "Git", "GraphQL", "REST API", "Tailwind CSS",
  "PyTorch", "TensorFlow", "LangChain", "LLM", "RAG", "Playwright", "CI/CD",
];

function parseResumeText(raw: string) {
  const email = raw.match(/\b[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,12}\b/)?.[0] ?? "";
  const phone = raw.match(/(?:\+91[\s-]?)?[6-9]\d{9}\b/)?.[0] ?? "";
  const github = raw.match(/https?:\/\/(?:www\.)?github\.com\/[A-Za-z0-9_-]+/i)?.[0] ?? "";
  const linkedin = raw.match(/https?:\/\/(?:www\.)?linkedin\.com\/in\/[A-Za-z0-9_-]+/i)?.[0] ?? "";
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const fullName = lines[0] && lines[0].length < 48 ? lines[0] : "";
  const lower = raw.toLowerCase();
  const skills = COMMON_SKILLS.filter((s) => lower.includes(s.toLowerCase()));
  return { fullName, email, phone, github, linkedin, skills };
}

export async function GET() {
  const profile = await prisma.masterProfile.findUnique({
    where: { id: "default" },
  });
  return Response.json({ profile });
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      parseOnly?: boolean;
      rawResumeText?: string;
      fullName?: string;
      email?: string;
      phone?: string | null;
      location?: string;
      linkedin?: string | null;
      github?: string | null;
      portfolio?: string | null;
      education?: string | null;
      summary?: string | null;
      skills?: string[];
      projectsJson?: Prisma.InputJsonValue;
      experienceJson?: Prisma.InputJsonValue;
    };

    if (body.parseOnly && body.rawResumeText) {
      return Response.json({ parsed: parseResumeText(body.rawResumeText) });
    }

    const fullName = (body.fullName ?? "").trim();
    const email = (body.email ?? "").trim();
    if (!fullName || !email) {
      return Response.json(
        { error: "Full name and email are required for your master resume profile." },
        { status: 400 }
      );
    }

    const profile = await prisma.masterProfile.upsert({
      where: { id: "default" },
      create: {
        id: "default",
        fullName,
        email,
        phone: body.phone ?? null,
        location: (body.location ?? "Delhi NCR, India").trim(),
        linkedin: body.linkedin ?? null,
        github: body.github ?? null,
        portfolio: body.portfolio ?? null,
        education: body.education ?? null,
        summary: body.summary ?? null,
        skills: Array.isArray(body.skills) ? body.skills : [],
        projectsJson: body.projectsJson ?? [],
        experienceJson: body.experienceJson ?? [],
        rawResumeText: body.rawResumeText ?? null,
      },
      update: {
        fullName,
        email,
        phone: body.phone ?? null,
        location: (body.location ?? "Delhi NCR, India").trim(),
        linkedin: body.linkedin ?? null,
        github: body.github ?? null,
        portfolio: body.portfolio ?? null,
        education: body.education ?? null,
        summary: body.summary ?? null,
        skills: Array.isArray(body.skills) ? body.skills : [],
        projectsJson: body.projectsJson ?? [],
        experienceJson: body.experienceJson ?? [],
        rawResumeText: body.rawResumeText ?? null,
      },
    });

    return Response.json({ profile });
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : "Failed to save profile" },
      { status: 500 }
    );
  }
}
