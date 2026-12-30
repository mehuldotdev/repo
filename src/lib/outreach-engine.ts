import type { MasterProfile } from "@prisma/client";
import {
  hasDeliverableMx,
  pickBestViableEmails,
  type ClassifiedEmail,
} from "@/lib/email-filter";
import type {
  ResumeExperience,
  ResumeProject,
  TailoredResumeData,
} from "@/lib/resume-pdf";
import { hasSearchApiConfigured, searchWebSnippets } from "@/lib/search-api";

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
  fundedColdOutreach?: {
    fundingStage?: string | null;
    fundingAmount?: string | null;
    fundingDate?: string | null;
  };
}

export interface TailoredOutput {
  matchScore: number;
  matchReasons: string[];
  tailoredResume: TailoredResumeData;
  coverSubject: string;
  coverBody: string;
  referralSubject: string;
  referralBody: string;
}

export interface DeepOutreachTargets {
  firmTarget: { classified: ClassifiedEmail; sourceUrl: string } | null;
  employeeTarget: { classified: ClassifiedEmail; sourceUrl: string } | null;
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
  return hasDeliverableMx(email);
}

function isCompanyDomainMatch(email: string, companyHost: string): boolean {
  const emailDom = email.split("@", 2)[1]?.toLowerCase() ?? "";
  const cleanHost = companyHost.toLowerCase().replace(/^www\./, "");
  if (!emailDom || !cleanHost) return false;
  if (emailDom === cleanHost || emailDom.endsWith(`.${cleanHost}`) || cleanHost.endsWith(`.${emailDom}`)) {
    return true;
  }
  const emailRoot = emailDom.split(".").slice(-2).join(".");
  const hostRoot = cleanHost.split(".").slice(-2).join(".");
  return emailRoot === hostRoot;
}

function decodeCfEmails(html: string): string[] {
  const decoded: string[] = [];
  const re = /data-cfemail=["']([0-9a-fA-F]{6,})["']/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const hex = m[1];
    if (hex.length % 2 !== 0) continue;
    const key = parseInt(hex.slice(0, 2), 16);
    if (Number.isNaN(key)) continue;
    let out = "";
    for (let i = 2; i < hex.length; i += 2) {
      const b = parseInt(hex.slice(i, i + 2), 16);
      if (Number.isNaN(b)) {
        out = "";
        break;
      }
      out += String.fromCharCode(b ^ key);
    }
    if (out.includes("@")) decoded.push(out.toLowerCase());
  }
  return decoded;
}

function normalizeObfuscatedEmails(html: string): string {
  return html
    .replace(/\\u0040|\\x40|%40|&#64;|&#x40;/gi, "@")
    .replace(/&#46;|&#x2e;|%2e/gi, ".")
    .replace(/\s*(?:\[at\]|\(at\))\s*/gi, "@")
    .replace(/\s*(?:\[dot\]|\(dot\))\s*/gi, ".");
}

function extractEmailsFromPage(page: { finalUrl: string; html: string }, rawFound: Map<string, string>) {
  const matches = page.html.match(EMAIL_REGEX) ?? [];
  for (const em of matches) {
    const low = em.toLowerCase();
    if (!rawFound.has(low)) rawFound.set(low, page.finalUrl);
  }
  for (const em of decodeCfEmails(page.html)) {
    if (!rawFound.has(em)) rawFound.set(em, page.finalUrl);
  }
}

async function fetchHtmlPage(url: string): Promise<{ finalUrl: string; html: string } | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6500);
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36",
      },
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const ctype = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!ctype.includes("text/html")) return null;
    const rawHtml = await res.text();
    return {
      finalUrl: res.url || url,
      html: normalizeObfuscatedEmails(rawHtml),
    };
  } catch {
    return null;
  }
}

async function fetchGithubOrgEmployeeEmails(
  orgSlug: string,
  companyHost: string,
  rawFound: Map<string, string>
): Promise<void> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const reposRes = await fetch(
      `https://api.github.com/orgs/${encodeURIComponent(orgSlug)}/repos?sort=updated&per_page=3`,
      { signal: controller.signal, headers: { "User-Agent": "ncr-startup-scout" } }
    );
    clearTimeout(timer);
    if (!reposRes.ok) return;
    const repos = (await reposRes.json()) as Array<{ name?: string }>;
    for (const repo of repos.slice(0, 2)) {
      if (!repo?.name) continue;
      try {
        const cCtrl = new AbortController();
        const cTimer = setTimeout(() => cCtrl.abort(), 3000);
        const commitsRes = await fetch(
          `https://api.github.com/repos/${encodeURIComponent(orgSlug)}/${encodeURIComponent(repo.name)}/commits?per_page=10`,
          { signal: cCtrl.signal, headers: { "User-Agent": "ncr-startup-scout" } }
        );
        clearTimeout(cTimer);
        if (!commitsRes.ok) continue;
        const commits = (await commitsRes.json()) as Array<{
          commit?: { author?: { email?: string } };
          html_url?: string;
        }>;
        for (const cm of commits) {
          const em = (cm.commit?.author?.email ?? "").toLowerCase().trim();
          if (em && isCompanyDomainMatch(em, companyHost) && !rawFound.has(em)) {
            rawFound.set(em, cm.html_url ?? `https://github.com/${orgSlug}`);
          }
        }
      } catch {
        continue;
      }
    }
  } catch {
    // ignore GitHub API failures
  }
}

/**
 * Deeply crawls a startup's public pages (/careers, /team, /about, /engineering, /leadership, etc.),
 * internal links, and linked public GitHub org commits to find BOTH:
 * 1) A firm hiring/careers email (`firmTarget`)
 * 2) A specific company employee/engineer/founder email (`employeeTarget`) for a referral ask.
 */
export async function discoverDeepOutreachTargets(
  website: string | null,
  careersUrl?: string | null,
  companyName?: string | null,
  jobUrl?: string | null
): Promise<DeepOutreachTargets> {
  if (!website) return { firmTarget: null, employeeTarget: null };
  let root: string;
  let host: string;
  try {
    const normalized = website.startsWith("http") ? website : `https://${website}`;
    const parsed = new URL(normalized);
    root = `${parsed.protocol}//${parsed.host}`;
    host = parsed.hostname;
  } catch {
    return { firmTarget: null, employeeTarget: null };
  }

  const seedPaths = [
    "",
    "/careers",
    "/career",
    "/jobs",
    "/join-us",
    "/join",
    "/work-with-us",
    "/hiring",
    "/open-positions",
    "/contact",
    "/contact-us",
    "/team",
    "/about",
    "/about-us",
    "/people",
    "/founders",
    "/founder",
    "/leadership",
    "/company",
    "/engineering",
    "/privacy",
    "/privacy-policy",
    "/terms",
    "/terms-of-use",
    "/terms-and-conditions",
    "/legal",
    "/legal/privacy",
    "/security",
  ];
  const rawFound = new Map<string, string>();
  const extraUrls = new Set<string>();
  const seenExtraPaths = new Set<string>();
  const addExtraUrl = (u: string) => {
    try {
      const resolved = new URL(u, root);
      if (resolved.hostname !== host && !resolved.hostname.endsWith(`.${host}`)) return;
      const key = `${resolved.origin}${resolved.pathname.replace(/\/+$/, "")}`;
      if (seenExtraPaths.has(key) || extraUrls.size >= 8) return;
      seenExtraPaths.add(key);
      extraUrls.add(resolved.href);
    } catch {
      // ignore invalid URL
    }
  };
  if (careersUrl) {
    addExtraUrl(careersUrl);
  }
  let githubOrg: string | null = null;

  // Fetch seed pages in batches of 5 for speed
  for (let i = 0; i < seedPaths.length; i += 5) {
    const batch = seedPaths.slice(i, i + 5);
    const pages = await Promise.all(batch.map((p) => fetchHtmlPage(`${root}${p}`)));
    for (const page of pages) {
      if (!page) continue;
      extractEmailsFromPage(page, rawFound);
      if (!githubOrg) {
        const ghMatch = page.html.match(/https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_-]+)/i);
        if (ghMatch?.[1] && !["orgs", "topics", "features", "marketplace"].includes(ghMatch[1].toLowerCase())) {
          githubOrg = ghMatch[1];
        }
      }
      // Collect internal team/people/leadership/founder/contact/policy links from crawled pages
      const hrefRegex = /href=["']([^"']+)["']/gi;
      let m: RegExpExecArray | null;
      while ((m = hrefRegex.exec(page.html)) !== null) {
        const href = m[1];
        if (!/(team|people|leadership|founder|about|career|job|join|hiring|contact|privacy|terms|legal|security|engineering)/i.test(href)) continue;
        addExtraUrl(href);
      }
    }
  }

  // Follow up to 8 internal links + public jobUrl (if non-LinkedIn) + linked GitHub org in parallel
  const extraTasks: Array<Promise<unknown>> = Array.from(extraUrls)
    .slice(0, 8)
    .map(async (u) => {
      const page = await fetchHtmlPage(u);
      if (!page) return;
      extractEmailsFromPage(page, rawFound);
    });

  if (jobUrl && !/linkedin\.com/i.test(jobUrl)) {
    extraTasks.push(
      (async () => {
        const page = await fetchHtmlPage(jobUrl);
        if (!page) return;
        extractEmailsFromPage(page, rawFound);
      })()
    );
  }

  if (githubOrg) {
    extraTasks.push(fetchGithubOrgEmployeeEmails(githubOrg, host, rawFound));
  }
  await Promise.all(extraTasks);

  const resolveTargetsFromFound = async () => {
    const viable = pickBestViableEmails(Array.from(rawFound.keys())).filter((v) =>
      isCompanyDomainMatch(v.email, host)
    );
    let fTarget: DeepOutreachTargets["firmTarget"] = null;
    let eTarget: DeepOutreachTargets["employeeTarget"] = null;
    for (const candidate of viable) {
      if (!(await hasValidMxRecord(candidate.email))) continue;
      const src = rawFound.get(candidate.email) ?? root;
      if (!fTarget) {
        fTarget = { classified: candidate, sourceUrl: src };
        continue;
      }
      if (!eTarget && candidate.category === "founder_named") {
        eTarget = { classified: candidate, sourceUrl: src };
        continue;
      }
      if (fTarget && eTarget) break;
    }
    return { firmTarget: fTarget, employeeTarget: eTarget };
  };

  let result = await resolveTargetsFromFound();
  if (result.firmTarget?.classified.category !== "hiring_hr") {
    // Check www. fallback + common HR/careers subdomains directly (no CAPTCHA-gated search engines)
    const rootDomain = host.toLowerCase().replace(/^www\./, "");
    const subdomainUrls = [
      ...(host.toLowerCase().startsWith("www.") ? [] : [`https://www.${rootDomain}/`, `https://www.${rootDomain}/careers`]),
      `https://careers.${rootDomain}/`,
      `https://jobs.${rootDomain}/`,
      `https://hr.${rootDomain}/`,
      `https://talent.${rootDomain}/`,
    ];
    const subPages = await Promise.all(subdomainUrls.map((u) => fetchHtmlPage(u)));
    let added = false;
    for (const page of subPages) {
      if (!page) continue;
      const before = rawFound.size;
      extractEmailsFromPage(page, rawFound);
      if (rawFound.size > before) added = true;
    }
    if (added) {
      result = await resolveTargetsFromFound();
    }
  }
  if (
    (!result.firmTarget || result.firmTarget.classified.category === "general_startup") &&
    hasSearchApiConfigured() &&
    companyName?.trim()
  ) {
    const rootDomain = host.toLowerCase().replace(/^www\./, "");
    const cleanName = companyName.replace(/\b(private|limited|pvt|ltd|llp|inc)\b\.?/gi, "").trim();
    const queries = [
      `"@${rootDomain}"`,
      `"${cleanName}" ("founders@" OR "founder@" OR "cto@" OR "ceo@" OR "careers@" OR "hr@" OR "hiring@" OR "talent@") email`,
    ];
    let added = false;
    for (const q of queries) {
      const snippets = await searchWebSnippets(q, 6);
      for (const item of snippets) {
        if (/scribd\.com|slideshare\.net|pdfcoffee\.|dokumen\.pub|coursehero\.com|studocu\.com/i.test(item.url || "")) {
          continue;
        }
        const blob = normalizeObfuscatedEmails(`${item.title} ${item.snippet}`);
        const matches = blob.match(EMAIL_REGEX) ?? [];
        for (const em of matches) {
          const low = em.toLowerCase();
          if (!rawFound.has(low) && isCompanyDomainMatch(low, host)) {
            rawFound.set(low, item.url || root);
            added = true;
          }
        }
      }
      if (added) break;
    }
    if (added) {
      result = await resolveTargetsFromFound();
    }
  }
  const { firmTarget, employeeTarget } = result;

  return { firmTarget, employeeTarget };
}

/**
 * Legacy helper returning the single best viable email (prefers firm hiring, else employee).
 */
export async function discoverViableEmailForWebsite(
  website: string | null
): Promise<{ best: ClassifiedEmail; sourceUrl: string } | null> {
  const { firmTarget, employeeTarget } = await discoverDeepOutreachTargets(website);
  const picked = firmTarget ?? employeeTarget;
  if (!picked) return null;
  return { best: picked.classified, sourceUrl: picked.sourceUrl };
}

export function extractEmployeeGreetingName(email: string): string {
  const local = email.split("@", 1)[0] ?? "";
  if (["founders", "founder", "ceo", "cto", "coo", "engineering", "eng", "tech", "dev"].includes(local)) {
    return "";
  }
  const firstPart = local.split(/[._-]/)[0] ?? "";
  if (firstPart.length >= 2 && /^[a-z]+$/i.test(firstPart)) {
    return firstPart.charAt(0).toUpperCase() + firstPart.slice(1).toLowerCase();
  }
  return "";
}

async function fetchJobSnippet(jobUrl: string | null): Promise<string> {
  if (!jobUrl) return "";
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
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
  jdText: string,
  employeeEmail?: string | null
): TailoredOutput {
  const projects = asProjects(profile.projectsJson);
  const experience = asExperience(profile.experienceJson);
  const jdBlob = `${job.roleTitle} ${job.roleType} ${job.industry ?? ""} ${job.description ?? ""} ${jdText}`.toLowerCase();

  const skillScores = profile.skills.map((skill) => {
    const low = skill.toLowerCase();
    const hit =
      low.length <= 2
        ? new RegExp(`\\b${low.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(jdBlob)
        : jdBlob.includes(low);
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
  if (scoredProjects[0] && scoredProjects[0].hits > 0) score += 8;
  if (/intern|fresher|junior|0-1|0-2|entry/i.test(job.roleTitle) || job.roleType === "internship" || job.roleType === "fresher") {
    score += 10;
  }
  if (job.fundedColdOutreach) {
    score = Math.max(score, 78);
  }
  // Ensure verified software/AI/DevOps/QA engineering roles don't fall below threshold when ATS blocks JD text
  if (
    matchedSkills.length === 0 &&
    /\b(software|sde|swe|developer|backend|frontend|full\s*stack|fullstack|ai|ml|data|devops|cloud|qa|test|sdet|python|node|react|java|golang|mobile)\b/i.test(
      job.roleTitle
    )
  ) {
    score += 8;
  }
  score = Math.min(score, 96);

  const reasons: string[] = [];
  if (matchedSkills.length > 0) reasons.push(`Skill overlap: ${matchedSkills.slice(0, 5).join(", ")}`);
  if (topProj) reasons.push(`Relevant project: ${topProj.name}`);
  if (job.fundedColdOutreach) {
    reasons.push("funded_cold_outreach");
  } else if (/intern|fresher/i.test(job.roleTitle) || job.roleType === "internship") {
    reasons.push("Matches intern/fresher target level");
  }

  const topStackStr = (matchedSkills.length > 0 ? matchedSkills : orderedSkills).slice(0, 4).join(", ");
  const tailoredSummary =
    profile.summary?.trim() ||
    `B.Tech CSE developer skilled in ${topStackStr || "backend, AI, and full-stack engineering"}, applying for ${job.roleTitle} at ${job.companyName}.`;

  const rawBullet = (topProj?.bullets[0] ?? "I shipped production features end-to-end")
    .trim()
    .replace(/\.+$/, "");
  const formattedBullet = /^[A-Z][a-z]+ed\b/.test(rawBullet)
    ? `I ${rawBullet.charAt(0).toLowerCase()}${rawBullet.slice(1)}`
    : rawBullet;
  const projMention = topProj
    ? `Recently I built ${topProj.name}${topProj.tech ? ` (${topProj.tech})` : ""}, where ${formattedBullet}.`
    : `I have hands-on experience shipping projects with ${topStackStr || "modern web & backend tools"}.`;

  const proofUrl = process.env.PROOF_OF_WORK_URL?.trim() || "";
  const powLine = proofUrl
    ? ` I also built this automated outreach & resume-tailoring pipeline: ${proofUrl}.`
    : "";
  const linkLine = [profile.portfolio, profile.github].filter(Boolean).join(" | ");

  const fundingBits = job.fundedColdOutreach
    ? [job.fundedColdOutreach.fundingStage, job.fundedColdOutreach.fundingAmount]
        .filter(Boolean)
        .join(" ")
    : "";
  const coverSubject = job.fundedColdOutreach
    ? `Software / AI Intern — ${job.companyName} (${profile.fullName})`
    : `Application: ${job.roleTitle} — ${profile.fullName}`;
  const coverBody = job.fundedColdOutreach
    ? [
        `Hi ${job.companyName} team,`,
        ``,
        `Congrats on${fundingBits ? ` your recent ${fundingBits} round` : " what you're building at " + job.companyName}! ${projMention}${powLine}`,
        ``,
        `I'm looking for a January software/AI engineering internship${topStackStr ? ` working with ${topStackStr}` : ""} and can start immediately. Attached my 1-page resume${linkLine ? ` (${linkLine})` : ""} — happy to take a quick build task if you're adding engineers.`,
        ``,
        `Best,`,
        `${profile.fullName}`,
        profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
      ].join("\n")
    : [
        `Hi ${job.companyName} team,`,
        ``,
        `I noticed you're hiring for ${job.roleTitle} and wanted to reach out directly. ${projMention}${powLine}`,
        ``,
        `I'm available to start immediately${topStackStr ? ` and work hands-on with ${topStackStr}` : ""}. Attached my tailored 1-page resume${linkLine ? ` (${linkLine})` : ""}.`,
        ``,
        `Best,`,
        `${profile.fullName}`,
        profile.phone ? `${profile.email} | ${profile.phone}` : profile.email,
      ].join("\n");

  const empName = employeeEmail ? extractEmployeeGreetingName(employeeEmail) : "";
  const referralSubject = `Quick referral request — ${job.roleTitle} at ${job.companyName}`;
  const referralBody = [
    empName ? `Hi ${empName},` : `Hi there,`,
    ``,
    `Hope you're doing well! I saw ${job.companyName} is hiring for ${job.roleTitle} and noticed your work on the team. ${projMention}`,
    ``,
    `If you feel my background (${topStackStr || "Node.js, TypeScript, PostgreSQL, Next.js"}) aligns, would you be open to referring me or pointing me to the right hiring manager? Attached my tailored 1-page resume${linkLine ? ` (${linkLine})` : ""}.`,
    ``,
    `Thanks a ton,`,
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
    referralSubject,
    referralBody,
  };
}

async function callLlmTailor(
  profile: MasterProfile,
  job: JobCandidateInput,
  jdText: string,
  employeeEmail?: string | null
): Promise<TailoredOutput | null> {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  const openaiKey = process.env.OPENAI_API_KEY?.trim();
  if (!geminiKey && !openaiKey) return null;

  const projects = asProjects(profile.projectsJson);
  const experience = asExperience(profile.experienceJson);
  const empName = employeeEmail ? extractEmployeeGreetingName(employeeEmail) : "";

  const systemPrompt = [
    "You are an expert technical career assistant.",
    "Given a candidate's MASTER PROFILE and a target JOB DESCRIPTION, output valid JSON only.",
    "STRICT TRUTHFULNESS RULES:",
    "1. NEVER invent employers, degrees, metrics, or skills not present in MASTER PROFILE.",
    "2. Only reorder skills from MASTER PROFILE so JD-matching ones come first.",
    "3. Keep ALL experience entries from MASTER PROFILE verbatim or lightly aligned (NEVER omit experience).",
    "4. Select ALL 3 projects from MASTER PROFILE ordered by JD relevance (preserve project links and keep all 3 bullets per project); lightly polish bullet wording to mirror JD terminology without fabricating facts.",
    "5. Write BOTH:",
    "   - coverSubject & coverBody: concise 4-5 line direct application email to the company hiring team (or, if targetJob.fundedColdOutreach is present, a crisp founder/CTO note referencing their recent funding round and offering to start immediately as a January software/AI intern / take a quick build task). Include the proof-of-work URL if targetJob.proofOfWorkUrl is non-null.",
    "   - referralSubject & referralBody: concise 4-line polite referral request email to an employee/engineer/founder at the company asking if they'd refer the candidate for the role.",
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
    '  "coverBody": string,',
    '  "referralSubject": string,',
    '  "referralBody": string',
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
      employeeGreetingName: empName || null,
      fundedColdOutreach: job.fundedColdOutreach ?? null,
      proofOfWorkUrl: process.env.PROOF_OF_WORK_URL?.trim() || null,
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

    const allowedSkills = new Map(profile.skills.map((s) => [s.toLowerCase(), s]));
    const verifiedSkills = (parsed.tailoredResume.skills ?? [])
      .map((s) => allowedSkills.get(String(s).toLowerCase()))
      .filter((s): s is string => Boolean(s));

    const fallback = deterministicTailor(profile, job, jdText, employeeEmail);
    const parsedProj = asProjects(parsed.tailoredResume.projects);
    const projectByName = new Map(projects.map((p) => [p.name.toLowerCase(), p]));
    const mergedProjects: ResumeProject[] = [];
    const seenProjNames = new Set<string>();
    for (const p of [...parsedProj, ...projects]) {
      const key = p.name.toLowerCase();
      if (seenProjNames.has(key)) continue;
      seenProjNames.add(key);
      const orig = projectByName.get(key);
      mergedProjects.push({
        ...p,
        link: p.link || orig?.link,
        tech: p.tech || orig?.tech,
        bullets: p.bullets.length > 0 ? p.bullets : (orig?.bullets ?? []),
      });
      if (mergedProjects.length >= 3) break;
    }
    const parsedExp = asExperience(parsed.tailoredResume.experience);

    return {
      matchScore: Math.min(100, Math.max(0, Number(parsed.matchScore) || 70)),
      matchReasons: Array.isArray(parsed.matchReasons) ? parsed.matchReasons.slice(0, 4) : [],
      tailoredResume: {
        targetTitle: parsed.tailoredResume.targetTitle || job.roleTitle,
        summary: parsed.tailoredResume.summary || profile.summary || "",
        skills: verifiedSkills.length > 0 ? verifiedSkills : profile.skills,
        projects: mergedProjects.length > 0 ? mergedProjects : projects.slice(0, 3),
        experience: parsedExp.length > 0 ? parsedExp : experience,
      },
      coverSubject: parsed.coverSubject || fallback.coverSubject,
      coverBody: parsed.coverBody,
      referralSubject: parsed.referralSubject || fallback.referralSubject,
      referralBody: parsed.referralBody || fallback.referralBody,
    };
  } catch {
    return null;
  }
}

export async function scoreAndTailorJob(
  profile: MasterProfile,
  job: JobCandidateInput,
  employeeEmail?: string | null
): Promise<TailoredOutput> {
  const jdText = await fetchJobSnippet(job.jobUrl);
  const llmRes = await callLlmTailor(profile, job, jdText, employeeEmail);
  if (llmRes) return llmRes;
  return deterministicTailor(profile, job, jdText, employeeEmail);
}
