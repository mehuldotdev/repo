import dns from "node:dns";
import type { MasterProfile } from "@prisma/client";
import {
  pickBestViableEmails,
  type ClassifiedEmail,
} from "@/lib/email-filter";
import type {
  ResumeExperience,
  ResumeProject,
  TailoredResumeData,
} from "@/lib/resume-pdf";

const EMAIL_REGEX = /\b[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,12}\b/g;

export interface JobCandidateInput {
  startupId: string;
  companyName: string;
  website: string | null;
  industry: string | null;
  description: string | null;
  jobOpeningId: string | null;
  roleTitle: string;
  roleType: string;
  jobUrl: string | null;
}

export interface TailoredOutput {
  matchScore: number;
  matchReasons: string[];
  tailoredResume: TailoredResumeData;
  coverSubject: string;
  coverBody: string;
}

function asProjects(val: unknown): ResumeProject[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      name: String(item.name ?? ""),
      tech: item.tech ? String(item.tech) : undefined,
      link: item.link ? String(item.link) : undefined,
      bullets: Array.isArray(item.bullets)
        ? item.bullets.map((b) => String(b)).filter(Boolean)
        : [],
    }))
    .filter((p) => p.name);
}

function asExperience(val: unknown): ResumeExperience[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
    .map((item) => ({
      role: String(item.role ?? ""),
      company: String(item.company ?? ""),
      duration: String(item.duration ?? ""),
      bullets: Array.isArray(item.bullets)
        ? item.bullets.map((b) => String(b)).filter(Boolean)
        : [],
    }))
    .filter((e) => e.role || e.company);
}

async function hasValidMxRecord(email: string): Promise<boolean> {
  const domain = email.split("@", 2)[1];
  if (!domain) return false;
  try {
    const records = await dns.promises.resolveMx(domain);
    return Array.isArray(records) && records.length > 0;
  } catch {
    return false;
  }
}

function isCompanyDomainMatch(email: string, companyHost: string): boolean {
  const emailDom = email.split("@", 2)[1]?.toLowerCase() ?? "";
  const cleanHost = companyHost.toLowerCase().replace(/^www\./, "");
  if (!emailDom || !cleanHost) return false;
  // Exact match, subdomain match, or shared registrable brand root (e.g. bigsteptech.com vs bigstep.com)
  if (emailDom === cleanHost || emailDom.endsWith(`.${cleanHost}`) || cleanHost.endsWith(`.${emailDom}`)) {
    return true;
  }
  const emailRoot = emailDom.split(".").slice(-2).join(".");
  const hostRoot = cleanHost.split(".").slice(-2).join(".");
  return emailRoot === hostRoot;
}

/**
 * Crawls a startup's public website for viable, MX-verified, company-domain hiring/founder emails (never sales/support).
 */
export async function discoverViableEmailForWebsite(
  website: string | null
): Promise<{ best: ClassifiedEmail; sourceUrl: string } | null> {
  if (!website) return null;
  let root: string;
  let host: string;
  try {
    const normalized = website.startsWith("http") ? website : `https://${website}`;
    const parsed = new URL(normalized);
    root = `${parsed.protocol}//${parsed.host}`;
    host = parsed.hostname;
  } catch {
    return null;
  }

  const paths = ["/careers", "/contact", "/about", ""];
  const rawFound = new Map<string, string>();

  for (const path of paths) {
    const url = `${root}${path}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
        },
      });
      clearTimeout(timer);
      if (!res.ok) continue;
      const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
      if (!ctype.includes("text/html")) continue;
      const html = await res.text();
      const matches = html.match(EMAIL_REGEX) ?? [];
      for (const em of matches) {
        if (!rawFound.has(em.toLowerCase())) {
          rawFound.set(em.toLowerCase(), res.url || url);
        }
      }
      const viableNow = pickBestViableEmails(Array.from(rawFound.keys())).filter((v) =>
        isCompanyDomainMatch(v.email, host)
      );
      if (viableNow.some((v) => v.category === "hiring_hr") && (await hasValidMxRecord(viableNow[0].email))) {
        return {
          best: viableNow[0],
          sourceUrl: rawFound.get(viableNow[0].email) ?? url,
        };
      }
    } catch {
      continue;
    }
  }

  const viable = pickBestViableEmails(Array.from(rawFound.keys())).filter((v) =>
    isCompanyDomainMatch(v.email, host)
  );
  for (const candidate of viable) {
    if (await hasValidMxRecord(candidate.email)) {
      return {
        best: candidate,
        sourceUrl: rawFound.get(candidate.email) ?? root,
      };
    }
  }
  return null;
}

async function fetchJobSnippet(jobUrl: string | null): Promise<string> {
  if (!jobUrl) return "";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(jobUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      },
    });
    clearTimeout(timer);
    if (!res.ok) return "";
    const html = await res.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    return text.slice(0, 2200);
  } catch {
    return "";
  }
}

function deterministicTailor(
  profile: MasterProfile,
  job: JobCandidateInput,
  jdText: string
): TailoredOutput {
  const projects = asProjects(profile.projectsJson);
  const experience = asExperience(profile.experienceJson);
  const jdBlob = `${job.roleTitle} ${job.roleType} ${job.industry ?? ""} ${job.description ?? ""} ${jdText}`.toLowerCase();

  const skillScores = profile.skills.map((skill) => {
    const low = skill.toLowerCase();
    const hit = jdBlob.includes(low);
    return { skill, hit };
  });
  const matchedSkills = skillScores.filter((s) => s.hit).map((s) => s.skill);
  const orderedSkills = [
    ...matchedSkills,
    ...skillScores.filter((s) => !s.hit).map((s) => s.skill),
  ];

  const scoredProjects = projects
    .map((proj) => {
      const pBlob = `${proj.name} ${proj.tech ?? ""} ${proj.bullets.join(" ")}`.toLowerCase();
      let hits = 0;
      for (const s of matchedSkills) {
        if (pBlob.includes(s.toLowerCase())) hits += 2;
      }
      if (job.roleType === "backend" && /api|backend|node|python|postgres|redis|go|sql|kafka/.test(pBlob)) hits += 2;
      if ((job.roleType === "ai_ml" || /\b(ai|ml|data|analytics|llm|genai)\b/i.test(jdBlob)) && /ai|llm|ml|rag|agent|python|vector|gemini|analytics|data|automation/.test(pBlob)) hits += 3;
      if (job.roleType === "fullstack" && /react|next|full|typescript|node|postgres/.test(pBlob)) hits += 2;
      return { proj, hits };
    })
    .sort((a, b) => b.hits - a.hits);

  const selectedProjects = scoredProjects.slice(0, 3).map((x) => x.proj);
  const topProj = selectedProjects[0];

  let score = 55;
  score += Math.min(matchedSkills.length * 8, 30);
  if (scoredProjects[0] && scoredProjects[0].hits > 0) {
    score += 8;
  }
  if (/intern|fresher|junior|0-1|0-2|entry/i.test(job.roleTitle) || job.roleType === "internship" || job.roleType === "fresher") {
    score += 10;
  }
  score = Math.min(score, 96);

  const reasons: string[] = [];
  if (matchedSkills.length > 0) {
    reasons.push(`Skill overlap: ${matchedSkills.slice(0, 5).join(", ")}`);
  }
  if (topProj) {
    reasons.push(`Relevant project: ${topProj.name}`);
  }
  if (/intern|fresher/i.test(job.roleTitle) || job.roleType === "internship") {
    reasons.push("Matches intern/fresher target level");
  }

  const topStackStr = (matchedSkills.length > 0 ? matchedSkills : orderedSkills).slice(0, 4).join(", ");
  const tailoredSummary =
    profile.summary?.trim() ||
    `Final-year / early-career developer skilled in ${topStackStr || "full-stack & backend engineering"}, applying for ${job.roleTitle} at ${job.companyName}.`;

  const projMention = topProj
    ? `Recently I built ${topProj.name}${topProj.tech ? ` (${topProj.tech})` : ""}, where ${topProj.bullets[0] ?? "I shipped production features end-to-end"}.`
    : `I have hands-on experience shipping projects with ${topStackStr || "modern web & backend tools"}.`;

  const linkLine = [profile.github, profile.portfolio].filter(Boolean).join(" | ");
  const coverSubject = `Application: ${job.roleTitle} — ${profile.fullName}`;
  const coverBody = [
    `Hi ${job.companyName} team,`,
    ``,
    `I noticed you're hiring for ${job.roleTitle} and wanted to reach out directly. ${projMention}`,
    ``,
    `I'm available to start immediately${topStackStr ? ` and work hands-on with ${topStackStr}` : ""}. Attached my tailored 1-page resume${linkLine ? ` (${linkLine})` : ""}.`,
    ``,
    `Best,`,
    `${profile.fullName}`,
    profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
  ].join("\n");

  return {
    matchScore: score,
    matchReasons: reasons,
    tailoredResume: {
      targetTitle: job.roleTitle,
      summary: tailoredSummary,
      skills: orderedSkills,
      projects: selectedProjects,
      experience,
    },
    coverSubject,
    coverBody,
  };
}

async function callLlmTailor(
  profile: MasterProfile,
  job: JobCandidateInput,
  jdText: string
): Promise<TailoredOutput | null> {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (!geminiKey && !openaiKey) return null;

  const projects = asProjects(profile.projectsJson);
  const experience = asExperience(profile.experienceJson);

  const systemPrompt = [
    "You are an expert technical career assistant.",
    "Given a candidate's MASTER PROFILE and a target JOB DESCRIPTION, output valid JSON only.",
    "STRICT TRUTHFULNESS RULES:",
    "1. NEVER invent employers, degrees, metrics, or skills not present in MASTER PROFILE.",
    "2. Only reorder skills from MASTER PROFILE so JD-matching ones come first.",
    "3. Select up to 3 most relevant projects from MASTER PROFILE; lightly polish bullet wording to mirror JD terminology without fabricating facts.",
    "4. Write a concise, high-conversion 4-line outreach email (coverSubject, coverBody) tailored to the role & company.",
    "JSON schema:",
    "{",
    '  "matchScore": number (0-100),',
    '  "matchReasons": string[],',
    '  "tailoredResume": {',
    '    "targetTitle": string,',
    '    "summary": string,',
    '    "skills": string[],',
    '    "projects": [{ "name": string, "tech": string, "link": string, "bullets": string[] }],',
    '    "experience": [{ "role": string, "company": string, "duration": string, "bullets": string[] }]',
    "  },",
    '  "coverSubject": string,',
    '  "coverBody": string',
    "}",
  ].join("\n");

  const userPrompt = JSON.stringify({
    masterProfile: {
      fullName: profile.fullName,
      email: profile.email,
      phone: profile.phone,
      location: profile.location,
      github: profile.github,
      linkedin: profile.linkedin,
      portfolio: profile.portfolio,
      education: profile.education,
      summary: profile.summary,
      skills: profile.skills,
      projects,
      experience,
    },
    targetJob: {
      companyName: job.companyName,
      roleTitle: job.roleTitle,
      roleType: job.roleType,
      industry: job.industry,
      companyDescription: job.description,
      jdSnippet: jdText,
    },
  });

  try {
    let rawJsonText = "";
    if (geminiKey) {
      const resp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\n${userPrompt}` }] }],
            generationConfig: { responseMimeType: "application/json", temperature: 0.25 },
          }),
        }
      );
      if (resp.ok) {
        const data = await resp.json();
        rawJsonText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
      }
    } else if (openaiKey) {
      const resp = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${openaiKey}`,
        },
        body: JSON.stringify({
          model: "gpt-4o-mini",
          response_format: { type: "json_object" },
          temperature: 0.25,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (resp.ok) {
        const data = await resp.json();
        rawJsonText = data?.choices?.[0]?.message?.content ?? "";
      }
    }

    if (!rawJsonText) return null;
    const parsed = JSON.parse(rawJsonText) as TailoredOutput;
    if (!parsed?.tailoredResume || !parsed.coverBody) return null;

    // Enforce skill truthfulness: keep only skills present in masterProfile (case-insensitive)
    const allowedSkills = new Map(profile.skills.map((s) => [s.toLowerCase(), s]));
    const verifiedSkills = (parsed.tailoredResume.skills ?? [])
      .map((s) => allowedSkills.get(String(s).toLowerCase()))
      .filter((s): s is string => Boolean(s));

    return {
      matchScore: Math.min(100, Math.max(0, Number(parsed.matchScore) || 70)),
      matchReasons: Array.isArray(parsed.matchReasons) ? parsed.matchReasons.slice(0, 4) : [],
      tailoredResume: {
        targetTitle: parsed.tailoredResume.targetTitle || job.roleTitle,
        summary: parsed.tailoredResume.summary || profile.summary || "",
        skills: verifiedSkills.length > 0 ? verifiedSkills : profile.skills,
        projects: asProjects(parsed.tailoredResume.projects).slice(0, 3),
        experience: asExperience(parsed.tailoredResume.experience),
      },
      coverSubject: parsed.coverSubject || `Application: ${job.roleTitle} — ${profile.fullName}`,
      coverBody: parsed.coverBody,
    };
  } catch {
    return null;
  }
}

export async function scoreAndTailorJob(
  profile: MasterProfile,
  job: JobCandidateInput
): Promise<TailoredOutput> {
  const jdText = await fetchJobSnippet(job.jobUrl);
  const llmRes = await callLlmTailor(profile, job, jdText);
  if (llmRes) return llmRes;
  return deterministicTailor(profile, job, jdText);
}
