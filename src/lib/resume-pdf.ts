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
}

function esc(str: string | null | undefined): string {
  return (str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Generates an ATS-clean, single-page HTML document suitable for PDF rendering via Playwright or browser print.
 */
export function buildResumeHtml(
  profile: ProfileHeader,
  tailored: TailoredResumeData
): string {
  const contactParts = [
    profile.location,
    profile.email,
    profile.phone,
    profile.github,
    profile.linkedin,
    profile.portfolio,
  ]
    .filter(Boolean)
    .map((x) => esc(x as string));

  const expHtml = (tailored.experience ?? [])
    .map(
      (exp) => `
      <div class="item">
        <div class="row">
          <strong>${esc(exp.role)}</strong> — <span>${esc(exp.company)}</span>
          <span class="right">${esc(exp.duration)}</span>
        </div>
        <ul>
          ${(exp.bullets ?? []).map((b) => `<li>${esc(b)}</li>`).join("")}
        </ul>
      </div>`
    )
    .join("");

  const projHtml = (tailored.projects ?? [])
    .map(
      (p) => `
      <div class="item">
        <div class="row">
          <strong>${esc(p.name)}</strong>${p.tech ? ` <span class="muted">(${esc(p.tech)})</span>` : ""}
          ${p.link ? `<span class="right muted">${esc(p.link)}</span>` : ""}
        </div>
        <ul>
          ${(p.bullets ?? []).map((b) => `<li>${esc(b)}</li>`).join("")}
        </ul>
      </div>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<title>${esc(profile.fullName)} - ${esc(tailored.targetTitle)}</title>
<style>
  @page { size: A4; margin: 12mm 14mm; }
  * { box-sizing: border-box; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    color: #111827;
    font-size: 10.5pt;
    line-height: 1.38;
    margin: 0;
    padding: 0;
  }
  header { text-align: center; border-bottom: 1.5px solid #1e293b; padding-bottom: 6px; margin-bottom: 8px; }
  h1 { font-size: 17pt; margin: 0 0 2px 0; letter-spacing: -0.2px; }
  .target { font-size: 10.5pt; font-weight: 600; color: #2563eb; margin-bottom: 3px; }
  .contact { font-size: 8.8pt; color: #475569; }
  h2 {
    font-size: 10pt;
    text-transform: uppercase;
    letter-spacing: 0.6px;
    border-bottom: 1px solid #cbd5e1;
    padding-bottom: 2px;
    margin: 9px 0 5px 0;
    color: #0f172a;
  }
  p { margin: 0 0 6px 0; }
  .item { margin-bottom: 6px; }
  .row { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
  .right { margin-left: auto; font-size: 9pt; color: #475569; white-space: nowrap; }
  .muted { color: #475569; font-size: 9.2pt; }
  ul { margin: 2px 0 0 16px; padding: 0; }
  li { margin-bottom: 2px; }
  .skills { font-size: 9.8pt; line-height: 1.45; }
</style>
</head>
<body>
  <header>
    <h1>${esc(profile.fullName)}</h1>
    <div class="target">${esc(tailored.targetTitle)}</div>
    <div class="contact">${contactParts.join("  •  ")}</div>
  </header>

  ${tailored.summary ? `<section><h2>Summary</h2><p>${esc(tailored.summary)}</p></section>` : ""}

  ${tailored.skills?.length ? `<section><h2>Technical Skills</h2><p class="skills">${esc(tailored.skills.join(", "))}</p></section>` : ""}

  ${expHtml ? `<section><h2>Experience</h2>${expHtml}</section>` : ""}

  ${projHtml ? `<section><h2>Projects</h2>${projHtml}</section>` : ""}

  ${profile.education ? `<section><h2>Education</h2><p>${esc(profile.education)}</p></section>` : ""}
</body>
</html>`;
}
