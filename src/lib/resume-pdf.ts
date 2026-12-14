export interface ResumeProject {
  name: string;
  tech?: string;
  link?: string;
  bullets: string[];
}

export interface ResumeExperience {
  role: string;
  company: string;
  duration: string;
  bullets: string[];
}

export interface TailoredResumeData {
  targetTitle: string;
  summary: string;
  skills: string[];
  projects: ResumeProject[];
  experience: ResumeExperience[];
}

export interface ProfileHeader {
  fullName: string;
  email: string;
  phone?: string | null;
  location: string;
  linkedin?: string | null;
  github?: string | null;
  portfolio?: string | null;
  education?: string | null;
  rawResumeText?: string | null;
  experienceJson?: unknown;
  projectsJson?: unknown;
}

function esc(str: string | null | undefined): string {
  return (str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripProtocolForDisplay(url: string): string {
  return url
    .trim()
    .replace(/^https?:\/\/(?:www\.)?/i, "")
    .replace(/\/+$/, "");
}

function normalizeHref(url: string): string {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

const KEY_HIGHLIGHT_RE =
  /\b(Node\.js|PostgreSQL|Postgres|pgvector|FastAPI|LangGraph|Next\.js(?:\s*\d+)?|React(?:\s*\d+)?|NestJS|Apache\s+Kafka|Kafka|Docker|Drizzle\s+ORM|Prisma\s+ORM|Prisma|TypeScript|JavaScript|Python|Gemini\s+Flash|Gemini\s+API|Inngest|Puppeteer|Chromium|Zod|JWT|RBAC|API\s+Gateway|REST\s+APIs?|Hybrid\s+Code\s+Search|Reciprocal\s+Rank\s+Fusion|Human-in-the-Loop|AI\s+agent\w*|LLM\s+evaluation\s+harness|LLM\s+outputs?|AST\s+syntax\s+validation|relational\s+schemas|structured\s+JSON\s+API\s+contracts|type\s+safety|AI-driven\s+workflows|full-stack\s+generative\s+AI|prompt\s+engineering|responsive\s+UIs?|microservices\s+backend|microservices|end-to-end\s+TypeScript\s+type\s+safety|cognitive\s+assessment\s+platform|semi-finals|1st\s+place(?:\s*\(out\s+of\s+48\s+teams\))?|\d+(?:\.\d+)?%|\d+\/\d+)\b/g;

/** Escapes HTML safely and bolds markdown **tokens** plus key engineering metrics/stack keywords (LaTeX \textbf look). */
function formatRichBullet(text: string): string {
  // Handle explicit **bold** spans first if present
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts
    .map((part) => {
      if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
        return `<strong>${esc(part.slice(2, -2))}</strong>`;
      }
      const escaped = esc(part);
      return escaped.replace(KEY_HIGHLIGHT_RE, (m) => `<strong>${m}</strong>`);
    })
    .join("");
}

function splitExperienceDurationAndMode(duration: string): {
  mode: string;
  dates: string;
} {
  const m = duration.match(/^(.*?)\s*\((Remote|Hybrid|On-?site)\)\s*$/i);
  if (m) {
    return { dates: m[1].trim(), mode: m[2].trim() };
  }
  return { dates: duration.trim(), mode: "" };
}

function parseCategorizedSkillsFromRaw(
  rawResumeText: string | null | undefined,
  orderedSkills: string[]
): Array<{ category: string; items: string[] }> {
  const raw = rawResumeText ?? "";
  const match = raw.match(/TECHNICAL SKILLS\s*([\s\S]*?)(?:\n\s*(?:ACHIEVEMENTS|EDUCATION|EXPERIENCE|PROJECTS)\b|$)/i);
  const categories: Array<{ category: string; items: string[] }> = [];

  if (match?.[1]) {
    const rankMap = new Map(orderedSkills.map((s, idx) => [s.toLowerCase(), idx]));
    for (const line of match[1].split(/\r?\n/)) {
      const trimmed = line.trim();
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) continue;
      const category = trimmed.slice(0, colonIdx).trim();
      const rawItems = trimmed
        .slice(colonIdx + 1)
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      if (rawItems.length === 0) continue;

      // Preserve category grouping while floating JD-prioritized multi-char skills first within each category
      const sortedItems = [...rawItems].sort((a, b) => {
        const ra = a.length >= 2 ? (rankMap.get(a.toLowerCase()) ?? 999) : 999;
        const rb = b.length >= 2 ? (rankMap.get(b.toLowerCase()) ?? 999) : 999;
        return ra - rb;
      });
      categories.push({ category, items: sortedItems });
    }
  }

  return categories;
}

function parseAchievementsFromRaw(
  rawResumeText: string | null | undefined
): Array<{ title: string; detail: string }> {
  const raw = rawResumeText ?? "";
  const match = raw.match(/ACHIEVEMENTS\s*([\s\S]*?)(?:\n\s*(?:EDUCATION|TECHNICAL SKILLS|EXPERIENCE|PROJECTS)\b|$)/i);
  if (!match?.[1]) return [];
  const items: Array<{ title: string; detail: string }> = [];
  for (const line of match[1].split(/\r?\n/)) {
    const cleaned = line.replace(/^[-•*]\s*/, "").trim();
    if (!cleaned) continue;
    const colonIdx = cleaned.indexOf(":");
    if (colonIdx > 0) {
      items.push({
        title: cleaned.slice(0, colonIdx).trim(),
        detail: cleaned.slice(colonIdx + 1).trim(),
      });
    } else {
      items.push({ title: "", detail: cleaned });
    }
  }
  return items;
}

function parseEducation(
  education: string | null | undefined,
  locationFallback: string
): { school: string; schoolLocation: string; degree: string; dates: string } | null {
  if (!education?.trim()) return null;
  const raw = education.trim();
  const dateMatch = raw.match(/\(([^)]*\d{4}[^)]*)\)\s*$/);
  const dates = dateMatch?.[1]?.trim() ?? "";
  const withoutDates = dateMatch ? raw.slice(0, dateMatch.index).trim() : raw;

  // Format: "B.Tech in Computer Science & Engineering, Maharshi Dayanand University, Rohtak"
  const parts = withoutDates.split(/,|—|–/).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) {
    const degreeIdx = parts.findIndex((p) => /\b(b\.?tech|m\.?tech|b\.?e|bachelor|master|b\.?sc|bca|mca)\b/i.test(p));
    if (degreeIdx === 0) {
      const degree = parts[0];
      const school = parts[1];
      const schoolLocation = parts.slice(2).join(", ") || locationFallback;
      return { school, schoolLocation, degree, dates };
    }
    const school = parts[0];
    const degree = parts.find((p, i) => i > 0 && /\b(b\.?tech|b\.?e|computer|engineering|science)\b/i.test(p)) ?? parts[1];
    const locParts = parts.filter((p) => p !== school && p !== degree);
    return {
      school,
      schoolLocation: locParts.join(", ") || locationFallback,
      degree,
      dates,
    };
  }

  return { school: withoutDates, schoolLocation: locationFallback, degree: "", dates };
}

function coerceExperienceList(val: unknown): ResumeExperience[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .map((x) => ({
      role: String(x.role ?? ""),
      company: String(x.company ?? ""),
      duration: String(x.duration ?? ""),
      bullets: Array.isArray(x.bullets) ? x.bullets.map(String).filter(Boolean) : [],
    }))
    .filter((e) => e.role || e.company);
}

function coerceProjectList(val: unknown): ResumeProject[] {
  if (!Array.isArray(val)) return [];
  return val
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object"))
    .map((x) => ({
      name: String(x.name ?? ""),
      tech: x.tech ? String(x.tech) : undefined,
      link: x.link ? String(x.link) : undefined,
      bullets: Array.isArray(x.bullets) ? x.bullets.map(String).filter(Boolean) : [],
    }))
    .filter((p) => p.name);
}

/**
 * Generates an authentic Jake's Overleaf LaTeX-style single-page HTML document
 * for Playwright Chromium PDF rendering.
 */
export function buildResumeHtml(
  profile: ProfileHeader,
  tailored: TailoredResumeData,
  localFontDirUrl?: string
): string {
  const contactSegments: string[] = [];
  if (profile.phone) {
    const telHref = profile.phone.replace(/[^\d+]/g, "");
    contactSegments.push(
      telHref
        ? `<a href="tel:${esc(telHref)}">${esc(profile.phone)}</a>`
        : `<span>${esc(profile.phone)}</span>`
    );
  }
  if (profile.email) {
    contactSegments.push(
      `<a href="mailto:${esc(profile.email)}">${esc(profile.email)}</a>`
    );
  }
  if (profile.linkedin) {
    contactSegments.push(
      `<a href="${esc(normalizeHref(profile.linkedin))}">${esc(stripProtocolForDisplay(profile.linkedin))}</a>`
    );
  }
  if (profile.github) {
    contactSegments.push(
      `<a href="${esc(normalizeHref(profile.github))}">${esc(stripProtocolForDisplay(profile.github))}</a>`
    );
  }
  if (profile.portfolio) {
    contactSegments.push(
      `<a href="${esc(normalizeHref(profile.portfolio))}">${esc(stripProtocolForDisplay(profile.portfolio))}</a>`
    );
  }

  const fallbackExp = coerceExperienceList(profile.experienceJson);
  const effectiveExp =
    tailored.experience && tailored.experience.length > 0
      ? tailored.experience
      : fallbackExp;

  const fallbackProjs = coerceProjectList(profile.projectsJson);
  const fallbackByName = new Map(fallbackProjs.map((p) => [p.name.toLowerCase(), p]));
  const effectiveProjs: ResumeProject[] = [];
  const seenProj = new Set<string>();
  for (const p of [...(tailored.projects ?? []), ...fallbackProjs]) {
    const key = p.name.toLowerCase();
    if (seenProj.has(key)) continue;
    seenProj.add(key);
    const orig = fallbackByName.get(key);
    effectiveProjs.push({
      ...p,
      link: p.link || orig?.link,
      tech: p.tech || orig?.tech,
      bullets: p.bullets?.length ? p.bullets : (orig?.bullets ?? []),
    });
    if (effectiveProjs.length >= 3) break;
  }

  const expHtml = effectiveExp
    .map((exp) => {
      const { dates, mode } = splitExperienceDurationAndMode(exp.duration ?? "");
      return `
      <div class="block">
        <div class="subheading-top">
          <span class="bold">${esc(exp.company)}</span>
          <span class="right-normal">${esc(mode || "Remote")}</span>
        </div>
        <div class="subheading-sub">
          <span class="italic">${esc(exp.role)}</span>
          <span class="right-italic">${esc(dates)}</span>
        </div>
        <ul>
          ${(exp.bullets ?? []).map((b) => `<li>${formatRichBullet(b)}</li>`).join("")}
        </ul>
      </div>`;
    })
    .join("");

  const projHtml = effectiveProjs
    .map((p) => {
      const linkLabel = p.link
        ? /github\.com/i.test(p.link)
          ? "GitHub"
          : "Live Site"
        : "";
      return `
      <div class="block">
        <div class="proj-heading">
          <span><strong>${esc(p.name)}</strong>${p.tech ? ` <span class="bar">|</span> <em>${esc(p.tech)}</em>` : ""}</span>
          ${p.link ? `<a class="proj-link" href="${esc(normalizeHref(p.link))}">${linkLabel}</a>` : ""}
        </div>
        <ul>
          ${(p.bullets ?? []).map((b) => `<li>${formatRichBullet(b)}</li>`).join("")}
        </ul>
      </div>`;
    })
    .join("");

  const categorizedSkills = parseCategorizedSkillsFromRaw(
    profile.rawResumeText,
    tailored.skills ?? []
  );
  const skillsHtml =
    categorizedSkills.length > 0
      ? `<div class="skills-list">${categorizedSkills
          .map(
            (c) =>
              `<div class="skill-line"><strong>${esc(c.category)}:</strong> ${esc(c.items.join(", "))}</div>`
          )
          .join("")}</div>`
      : tailored.skills?.length
        ? `<div class="skills-list"><div class="skill-line"><strong>Technical Skills:</strong> ${esc(tailored.skills.join(", "))}</div></div>`
        : "";

  const achievements = parseAchievementsFromRaw(profile.rawResumeText);
  const achievementsHtml = achievements.length
    ? `<div class="achievements-list">${achievements
        .map(
          (a) =>
            `<div class="ach-line">${a.title ? `<strong>${esc(a.title)}:</strong> ` : ""}${formatRichBullet(a.detail)}</div>`
        )
        .join("")}</div>`
    : "";

  const edu = parseEducation(profile.education, profile.location);
  const eduHtml = edu
    ? `
      <div class="block edu-block">
        <div class="subheading-top">
          <span class="bold">${esc(edu.school)}</span>
          <span class="right-normal">${esc(edu.schoolLocation)}</span>
        </div>
        ${
          edu.degree || edu.dates
            ? `<div class="subheading-sub">
          <span class="italic">${esc(edu.degree)}</span>
          <span class="right-italic">${esc(edu.dates)}</span>
        </div>`
            : ""
        }
      </div>`
    : "";

  const fontCss = localFontDirUrl
    ? `@font-face { font-family: "CMU Serif Local"; src: url("${localFontDirUrl}/cmunrm.ttf") format("truetype"); font-weight: 400; font-style: normal; font-display: block; }
  @font-face { font-family: "CMU Serif Local"; src: url("${localFontDirUrl}/cmunbx.ttf") format("truetype"); font-weight: 700; font-style: normal; font-display: block; }
  @font-face { font-family: "CMU Serif Local"; src: url("${localFontDirUrl}/cmunti.ttf") format("truetype"); font-weight: 400; font-style: italic; font-display: block; }
  @font-face { font-family: "CMU Serif Local"; src: url("${localFontDirUrl}/cmunbi.ttf") format("truetype"); font-weight: 700; font-style: italic; font-display: block; }`
    : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${esc(profile.fullName)} - ${esc(tailored.targetTitle)}</title>
${localFontDirUrl ? "" : '<link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/dreampulse/computer-modern-web-font@master/fonts.css" />'}
<style>
  ${fontCss}
  @page { size: A4; margin: 10mm 12mm 9.5mm 12mm; }
  * { box-sizing: border-box; }
  body {
    font-family: "CMU Serif Local", "Computer Modern Serif", "Latin Modern Roman", "CMU Serif", "Liberation Serif", "Times New Roman", Georgia, serif;
    color: #000000;
    font-size: 9.85pt;
    line-height: 1.26;
    margin: 0;
    padding: 0;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }
  a {
    color: #000000;
    display: inline-block;
    text-decoration: underline;
    text-underline-offset: 2px;
    text-decoration-thickness: 0.65pt;
  }
  header {
    text-align: center;
    margin-bottom: 6px;
  }
  h1.name {
    font-size: 24pt;
    font-weight: 700;
    margin: 0 0 3px 0;
    letter-spacing: 0.1px;
    line-height: 1.06;
  }
  .contact {
    font-size: 9.2pt;
    line-height: 1.24;
  }
  .contact .sep {
    margin: 0 3.5px;
  }
  section {
    break-inside: avoid;
  }
  h2.section-title {
    font-variant: small-caps;
    font-size: 11.4pt;
    font-weight: 400;
    letter-spacing: 0.4px;
    border-bottom: 0.8pt solid #000000;
    padding-bottom: 1.5px;
    margin: 8.5px 0 4.5px 0;
    line-height: 1.1;
  }
  .block {
    margin-bottom: 5.5px;
    padding-left: 8px;
  }
  .edu-block {
    margin-bottom: 0;
  }
  .subheading-top,
  .subheading-sub,
  .proj-heading {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    gap: 8px;
  }
  .bold { font-weight: 700; font-size: 10pt; }
  .italic, em { font-style: italic; }
  .subheading-sub {
    font-size: 9.5pt;
    margin-top: 1px;
  }
  .right-normal {
    margin-left: auto;
    white-space: nowrap;
    font-size: 9.8pt;
  }
  .right-italic {
    margin-left: auto;
    white-space: nowrap;
    font-style: italic;
    font-size: 9.4pt;
  }
  .proj-heading {
    font-size: 9.6pt;
    margin-top: 1.5px;
  }
  .proj-heading .bar {
    margin: 0 2px;
  }
  .proj-link {
    margin-left: auto;
    white-space: nowrap;
    font-size: 9.5pt;
  }
  ul {
    margin: 2px 0 0 15px;
    padding: 0;
  }
  li {
    margin-bottom: 2px;
    text-align: left;
  }
  .skills-list,
  .achievements-list {
    padding-left: 8px;
    font-size: 9.6pt;
    line-height: 1.3;
  }
  .skill-line,
  .ach-line {
    margin-bottom: 2.2px;
  }
</style>
</head>
<body>
  <header>
    <h1 class="name">${esc(profile.fullName)}</h1>
    <div class="contact">${contactSegments.join('<span class="sep">|</span>')}</div>
  </header>

  ${expHtml ? `<section><h2 class="section-title">Experience</h2>${expHtml}</section>` : ""}

  ${projHtml ? `<section><h2 class="section-title">Projects</h2>${projHtml}</section>` : ""}

  ${skillsHtml ? `<section><h2 class="section-title">Technical Skills</h2>${skillsHtml}</section>` : ""}

  ${achievementsHtml ? `<section><h2 class="section-title">Achievements</h2>${achievementsHtml}</section>` : ""}

  ${eduHtml ? `<section><h2 class="section-title">Education</h2>${eduHtml}</section>` : ""}
</body>
</html>`;
}
