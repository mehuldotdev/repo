#!/usr/bin/env tsx
/**
 * Google Form Pre-Filler for NCR Startup Scout.
 *
 * Usage:
 *   npm run form:prefill -- --setup-login   (one-time manual Google sign-in into gitignored profile)
 *   npm run form:prefill -- <google_form_url> [--open] [--login-profile] [--company "Acme"] [--role "AI Intern"]
 *   npm run form:prefill -- --scan-db [--open] [--login-profile]
 *   npm run form:prefill -- --mark-done <google_form_url> --company "Acme" --role "AI Intern"
 *
 * Design rules:
 * - Never submits forms automatically; generates a clickable pre-filled URL (?usp=pp_url)
 *   for Firefox review + a tailored 1-page PDF resume if the form asks for file upload.
 * - Never bypasses Google sign-in or CAPTCHA checks.
 * - Never fabricates missing personal details (unknown/sensitive fields are flagged [CONFIRM]).
 */

import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Prisma, type MasterProfile } from "@prisma/client";
import { renderTailoredResumePdf } from "../src/lib/gmail-sender";
import { ensureDbConnected, prisma } from "../src/lib/prisma";
import type { TailoredResumeData } from "../src/lib/resume-pdf";

// Lightweight local .env loader (never overwrites already-exported env vars)
function loadDotEnv() {
  const envPath = path.resolve(".env");
  if (!fs.existsSync(envPath)) return;
  for (const raw of fs.readFileSync(envPath, "utf-8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (key && !process.env[key]) process.env[key] = val;
  }
}

interface FormFacts {
  currentCity?: string;
  college?: string;
  degree?: string;
  graduationYear?: string;
  graduationMonth?: string;
  cgpa?: string;
  backlogs?: string;
  availableStartDate?: string;
  hoursPerWeek?: string;
  durationMonths?: string;
  expectedStipend?: string;
  workModePreference?: string;
  willingToRelocate?: string;
  noticePeriod?: string;
  whyHirePitch?: string;
  customAnswers?: Record<string, string>;
}

interface FormField {
  index: number;
  page: number;
  title: string;
  description: string;
  type: string;
  required: boolean;
  entryId: string | null;
  options: string[];
}

interface InspectResult {
  status: "ok" | "blocked_login" | "blocked_closed" | "blocked_captcha" | "error";
  reason?: string;
  url?: string;
  inputUrl?: string;
  finalUrl?: string;
  viewUrl?: string;
  title?: string;
  description?: string;
  requiresSignIn?: boolean;
  requiresFileUpload?: boolean;
  hasMultiPage?: boolean;
  fields?: FormField[];
}

interface AnswerDecision {
  field: FormField;
  value: string | string[] | null;
  source: "profile" | "facts" | "custom" | "gemini" | "confirm" | "upload" | "skip";
  note?: string;
}

const OUT_DIR = path.resolve(".prefilled-forms");
const FACTS_PATH = path.resolve("form-facts.local.json");
const LOGIN_PROFILE_DIR = path.resolve(".playwright-google-profile");

function loadFacts(): FormFacts {
  if (!fs.existsSync(FACTS_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(FACTS_PATH, "utf-8")) as FormFacts;
  } catch (err) {
    console.warn("Could not parse form-facts.local.json:", err instanceof Error ? err.message : err);
    return {};
  }
}

function slugify(input: string): string {
  return (
    input
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "google-form"
  );
}

function stripDashes(text: string): string {
  return text.replace(/\s*[–—-]+\s*/g, ", ").replace(/,\s*,/g, ",").trim();
}

function runSetupLogin() {
  const scriptPath = path.resolve("collector", "inspect_google_form.py");
  const venvPy = path.resolve("collector", ".venv", "bin", "python");
  const pyExe = fs.existsSync(venvPy) ? venvPy : "python3";
  const res = spawnSync(pyExe, [scriptPath, "--setup-login", "--profile-dir", LOGIN_PROFILE_DIR], {
    stdio: "inherit",
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

function inspectGoogleForm(url: string, useLoginProfile: boolean): InspectResult {
  const scriptPath = path.resolve("collector", "inspect_google_form.py");
  const venvPy = path.resolve("collector", ".venv", "bin", "python");
  const pyExe = fs.existsSync(venvPy) ? venvPy : "python3";
  const cmdArgs = [scriptPath, url];
  if (useLoginProfile) {
    cmdArgs.push("--login-profile", "--profile-dir", LOGIN_PROFILE_DIR);
  }
  try {
    const out = execFileSync(pyExe, cmdArgs, {
      encoding: "utf-8",
      timeout: 60_000,
    }).trim();
    const lines = out.split("\n").filter(Boolean);
    return JSON.parse(lines[lines.length - 1] ?? "{}") as InspectResult;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { status: "error", reason: msg.slice(0, 300), url };
  }
}

function pickBestOption(rawValue: string, options: string[]): string | null {
  if (!rawValue.trim() || options.length === 0) return null;
  const valLow = rawValue.trim().toLowerCase();
  const exact = options.find((o) => o.trim().toLowerCase() === valLow);
  if (exact) return exact;
  if (["yes", "no"].includes(valLow)) {
    const yn = options.find((o) => {
      const ol = o.trim().toLowerCase();
      return ol === valLow || ol.startsWith(`${valLow} `) || ol.startsWith(`${valLow},`);
    });
    if (yn) return yn;
  }
  const contained = options.filter((o) => {
    const ol = o.trim().toLowerCase();
    return ol.length >= 3 && (valLow.includes(ol) || ol.includes(valLow));
  });
  return contained.length === 1 ? contained[0] : null;
}

function buildResumeData(profile: MasterProfile, roleTitle: string): TailoredResumeData {
  const projects = Array.isArray(profile.projectsJson)
    ? (profile.projectsJson as unknown as TailoredResumeData["projects"])
    : [];
  const experience = Array.isArray(profile.experienceJson)
    ? (profile.experienceJson as unknown as TailoredResumeData["experience"])
    : [];
  return {
    targetTitle: roleTitle || "Software / AI Engineering Intern",
    summary:
      profile.summary ??
      "Final year B.Tech CSE student with production backend and AI systems experience in Python, TypeScript, FastAPI, Next.js, and PostgreSQL.",
    skills: profile.skills,
    projects,
    experience,
  };
}

function deterministicMatch(
  field: FormField,
  profile: MasterProfile,
  facts: FormFacts
): AnswerDecision | null {
  if (field.type === "file_upload") {
    return { field, value: null, source: "upload", note: "Attach the generated tailored PDF resume." };
  }

  const label = `${field.title} ${field.description}`.toLowerCase();
  const titleLow = field.title.trim().toLowerCase();

  // Check explicit user overrides in form-facts.local.json
  if (facts.customAnswers) {
    for (const [pattern, val] of Object.entries(facts.customAnswers)) {
      if (pattern.trim() && label.includes(pattern.trim().toLowerCase()) && val.trim()) {
        if (field.options.length > 0) {
          const picked = pickBestOption(val, field.options);
          if (picked) return { field, value: picked, source: "custom" };
        }
        return { field, value: val.trim(), source: "custom" };
      }
    }
  }

  const nameParts = profile.fullName.trim().split(/\s+/);
  const firstName = nameParts[0] ?? profile.fullName;
  const lastName = nameParts.slice(1).join(" ");

  const wrap = (val: string | undefined | null, source: "profile" | "facts", labelForMissing?: string): AnswerDecision => {
    const clean = (val ?? "").trim();
    if (!clean) {
      return {
        field,
        value: null,
        source: "confirm",
        note: labelForMissing ? `Set "${labelForMissing}" in form-facts.local.json` : "Confirm manually",
      };
    }
    if (field.options.length > 0) {
      const picked = pickBestOption(clean, field.options);
      if (picked) return { field, value: picked, source };
      return {
        field,
        value: null,
        source: "confirm",
        note: `Profile value "${clean}" did not match options: ${field.options.join(" | ")}`,
      };
    }
    return { field, value: clean, source };
  };

  if (/\b(first\s*name|given\s*name)\b/.test(titleLow)) return wrap(firstName, "profile");
  if (/\b(last\s*name|surname|family\s*name)\b/.test(titleLow)) return wrap(lastName, "profile");
  if (/\b(full\s*name|your\s*name|candidate\s*name|^name\*?$)\b/.test(titleLow)) return wrap(profile.fullName, "profile");
  if (/\b(e-?mail)\b/.test(titleLow)) return wrap(profile.email, "profile");
  if (/\b(phone|mobile|whatsapp|contact\s*number|contact\s*no)\b/.test(titleLow)) {
    return wrap(profile.phone, "profile", "phone");
  }
  if (/\blinkedin\b/.test(label)) return wrap(profile.linkedin, "profile", "linkedin");
  if (/\bgithub\b/.test(label)) return wrap(profile.github, "profile", "github");
  if (/\b(portfolio|personal\s*site|website)\b/.test(label) && !/\bcompany\b/.test(label)) {
    return wrap(profile.portfolio ?? profile.github, "profile", "portfolio");
  }
  if (/\b(current\s*city|current\s*location|city|location|where\s+are\s+you\s+based)\b/.test(titleLow)) {
    return wrap(facts.currentCity ?? profile.location, "facts", "currentCity");
  }
  if (/\b(college|university|institute|institution|school)\b/.test(titleLow)) {
    return wrap(facts.college, "facts", "college");
  }
  if (/\b(degree|course|branch|major|program|qualification)\b/.test(titleLow)) {
    return wrap(facts.degree, "facts", "degree");
  }
  if (/\b(graduat|passing\s*year|pass\s*out|batch|year\s*of\s*completion)\b/.test(titleLow)) {
    const grad = [facts.graduationMonth, facts.graduationYear].filter(Boolean).join(" ").trim();
    return wrap(grad, "facts", "graduationYear");
  }
  if (/\b(cgpa|gpa|percentage|grades?)\b/.test(titleLow)) {
    return wrap(facts.cgpa, "facts", "cgpa");
  }
  if (/\b(backlog|active\s*kt)\b/.test(titleLow)) {
    return wrap(facts.backlogs, "facts", "backlogs");
  }
  if (/\b(stipend|salary|compensation|expected\s*ctc|pay)\b/.test(titleLow)) {
    return wrap(facts.expectedStipend, "facts", "expectedStipend");
  }
  if (/\b(relocat|move\s+to)\b/.test(titleLow)) {
    return wrap(facts.willingToRelocate, "facts", "willingToRelocate");
  }
  if (/\b(remote|hybrid|on-?site|wfo|work\s*mode|in-?office)\b/.test(titleLow)) {
    return wrap(facts.workModePreference, "facts", "workModePreference");
  }
  if (/\b(notice\s*period)\b/.test(titleLow)) {
    return wrap(facts.noticePeriod, "facts", "noticePeriod");
  }
  if (/\b(start\s*date|when\s+can\s+you\s+(?:join|start)|earliest\s+joining|availability\s*date|joining\s*date)\b/.test(titleLow)) {
    return wrap(facts.availableStartDate, "facts", "availableStartDate");
  }
  if (/\b(hours?\s*(?:per|\/|a)\s*week|weekly\s*availability)\b/.test(titleLow)) {
    return wrap(facts.hoursPerWeek, "facts", "hoursPerWeek");
  }
  if (/\b(duration|how\s+many\s+months|commitment)\b/.test(titleLow)) {
    return wrap(facts.durationMonths, "facts", "durationMonths");
  }

  return null;
}

async function draftOpenEndedAnswers(
  fields: FormField[],
  profile: MasterProfile,
  facts: FormFacts,
  formTitle: string,
  formDesc: string
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (!geminiKey || fields.length === 0) return out;

  const profileSummary = {
    fullName: profile.fullName,
    location: facts.currentCity ?? profile.location,
    education: profile.education,
    skills: profile.skills.slice(0, 20),
    experience: profile.experienceJson,
    projects: profile.projectsJson,
    github: profile.github,
    linkedin: profile.linkedin,
    portfolio: profile.portfolio,
    confirmedFacts: {
      availableStartDate: facts.availableStartDate || null,
      hoursPerWeek: facts.hoursPerWeek || null,
      durationMonths: facts.durationMonths || null,
      workModePreference: facts.workModePreference || null,
    },
  };

  const prompt = [
    "You are helping a student fill out a real internship/job Google Form.",
    "Draft short, natural, humanised, strictly factual answers ONLY from the verified profile JSON below.",
    "Hard rules:",
    "1. NEVER invent numbers, years of experience, CGPA, stipend expectations, tools, relocation commitments, or projects not in the profile.",
    "2. If a question asks for personal data missing from the profile (stipend, CGPA, relocation, start date if null, personal preference), return null for that field.",
    "3. Avoid hyphens, en-dashes, and em-dashes in prose answers.",
    "4. Keep paragraph answers concise (2 to 4 crisp sentences).",
    "5. Respond strictly as JSON array: [{\"index\": <number>, \"answer\": <string|null>}].",
    "",
    `Form Title: ${formTitle}`,
    `Form Description: ${formDesc.slice(0, 600)}`,
    `Candidate Profile: ${JSON.stringify(profileSummary)}`,
    "",
    `Questions: ${JSON.stringify(fields.map((f) => ({ index: f.index, title: f.title, description: f.description, type: f.type })))}`,
  ].join("\n");

  try {
    const resp = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(geminiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
        }),
      }
    );
    if (!resp.ok) return out;
    const data = (await resp.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text ?? "[]";
    const parsed = JSON.parse(text) as Array<{ index?: number; answer?: string | null }>;
    for (const item of parsed) {
      if (typeof item.index === "number" && typeof item.answer === "string" && item.answer.trim()) {
        out.set(item.index, stripDashes(item.answer));
      }
    }
  } catch (err) {
    console.warn("Gemini drafting skipped:", err instanceof Error ? err.message : err);
  }
  return out;
}

function buildPrefillUrl(viewUrl: string, decisions: AnswerDecision[]): { url: string; truncated: boolean } {
  const params = new URLSearchParams();
  params.set("usp", "pp_url");
  let truncated = false;
  for (const d of decisions) {
    if (!d.field.entryId || d.value === null) continue;
    const values = Array.isArray(d.value) ? d.value : [d.value];
    for (const v of values) {
      const candidate = new URLSearchParams(params);
      candidate.append(`entry.${d.field.entryId}`, v);
      if (`${viewUrl}?${candidate.toString()}`.length > 6800) {
        truncated = true;
        break;
      }
      params.append(`entry.${d.field.entryId}`, v);
    }
    if (truncated) break;
  }
  return { url: `${viewUrl}?${params.toString()}`, truncated };
}

function openInFirefox(url: string): boolean {
  if (process.platform === "darwin") {
    const res = spawnSync("open", ["-a", "Firefox", url], { stdio: "ignore" });
    return res.status === 0;
  }
  const res = spawnSync("firefox", [url], { stdio: "ignore" });
  return res.status === 0;
}

async function processFormUrl(
  url: string,
  profile: MasterProfile,
  facts: FormFacts,
  opts: { open: boolean; useLoginProfile: boolean; company?: string; role?: string }
) {
  console.log(`\nInspecting Google Form: ${url}`);
  const inspected = inspectGoogleForm(url, opts.useLoginProfile);
  if (inspected.status !== "ok" || !inspected.viewUrl || !inspected.fields) {
    console.log(`Status: ${inspected.status} — ${inspected.reason ?? "Unknown error"}`);
    if (inspected.url) console.log(`URL: ${inspected.url}`);
    return;
  }

  const formTitle = inspected.title || opts.company || "Google Form";
  const decisions: AnswerDecision[] = [];
  const needDraft: FormField[] = [];

  for (const f of inspected.fields) {
    const det = deterministicMatch(f, profile, facts);
    if (det) {
      decisions.push(det);
    } else if (f.type === "paragraph" || f.type === "short_text") {
      needDraft.push(f);
      decisions.push({ field: f, value: null, source: "confirm", note: "Needs review or answer" });
    } else {
      decisions.push({
        field: f,
        value: null,
        source: "confirm",
        note: f.options.length > 0 ? `Choose from: ${f.options.join(" | ")}` : `Manual ${f.type} field`,
      });
    }
  }

  const drafted = await draftOpenEndedAnswers(
    needDraft,
    profile,
    facts,
    formTitle,
    inspected.description ?? ""
  );
  for (const d of decisions) {
    const ans = drafted.get(d.field.index);
    if (ans && d.source === "confirm") {
      d.value = ans;
      d.source = "gemini";
      d.note = "Review draft before submitting";
    }
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const slug = slugify(opts.company ? `${opts.company}-${opts.role ?? ""}` : formTitle);
  let resumePdfPath: string | null = null;
  if (inspected.requiresFileUpload) {
    const tailored = buildResumeData(profile, opts.role || formTitle);
    const { pdfBuffer } = await renderTailoredResumePdf(profile, tailored);
    if (pdfBuffer) {
      resumePdfPath = path.join(OUT_DIR, `${slug}_Resume.pdf`);
      fs.writeFileSync(resumePdfPath, pdfBuffer);
    }
  }

  const { url: prefillUrl, truncated } = buildPrefillUrl(inspected.viewUrl, decisions);
  const reportLines: string[] = [
    `# ${formTitle}`,
    ``,
    `- **Source URL:** ${inspected.inputUrl ?? url}`,
    `- **Pre-filled URL:** ${prefillUrl}`,
    `- **Multi-page:** ${inspected.hasMultiPage ? "YES (pre-fill populates page 1 reliably; check later pages)" : "No"}`,
    `- **Sign-in required:** ${inspected.requiresSignIn ? "Yes" : "No"}`,
    `- **File upload:** ${inspected.requiresFileUpload ? `Yes${resumePdfPath ? ` (attach \`${resumePdfPath}\`)` : ""}` : "No"}`,
    truncated ? `- **Note:** URL length cap hit; copy remaining answers from below.` : ``,
    ``,
    `## Field Mapping`,
  ];

  console.log(`\nForm: ${formTitle} (${inspected.fields.length} fields)`);
  if (inspected.hasMultiPage) console.log("Note: Multi-page form — Google pre-fill reliably populates page 1.");
  if (resumePdfPath) console.log(`Tailored PDF ready to attach: ${resumePdfPath}`);

  for (const d of decisions) {
    const req = d.field.required ? "*" : "";
    const statusLabel = d.source.toUpperCase();
    const valText = Array.isArray(d.value) ? d.value.join(", ") : d.value ?? "[MANUAL]";
    const noteText = d.note ? ` (${d.note})` : "";
    console.log(`  [${d.field.index}|${statusLabel}] ${d.field.title}${req} -> ${valText}${noteText}`);
    reportLines.push(`- **[${d.field.index} | ${statusLabel}] ${d.field.title}${req}:** ${valText}${noteText}`);
  }

  reportLines.push(
    ``,
    `## After Submitting in Firefox`,
    `\`\`\`bash`,
    `npm run form:prefill -- --mark-done "${inspected.inputUrl ?? url}" --company "${opts.company || formTitle}" --role "${opts.role || "Software / AI Intern"}"`,
    `\`\`\``
  );
  const reportPath = path.join(OUT_DIR, `${slug}.md`);
  fs.writeFileSync(reportPath, reportLines.filter((l) => l !== undefined).join("\n"), "utf-8");

  console.log(`\nSummary saved: ${reportPath}`);
  console.log(`Pre-filled link:\n${prefillUrl}`);
  if (opts.open) {
    const ok = openInFirefox(prefillUrl);
    console.log(ok ? "Opened pre-filled link in Firefox." : "Could not launch Firefox automatically; copy the link above.");
  }
}

async function markDone(rawUrl: string, company: string, role: string) {
  const cleanUrl = rawUrl.trim();
  const normalizedTarget = `portal:${cleanUrl.replace(/^https?:\/\//i, "").slice(0, 140)}`;
  const now = new Date();
  const followUpAt = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);

  let startup = await prisma.startup.findFirst({
    where: { name: { equals: company, mode: "insensitive" } },
    select: { id: true, name: true },
  });
  if (!startup) {
    const norm = company.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    startup = await prisma.startup.upsert({
      where: { normalizedName: norm },
      create: {
        name: company,
        normalizedName: norm,
        location: "India / Remote",
        sourceUrls: [cleanUrl],
        operatingStatus: "verified_active",
      },
      update: {},
      select: { id: true, name: true },
    });
  }

  const row = await prisma.outreachApplication.upsert({
    where: {
      startupId_roleTitle_outreachType: {
        startupId: startup.id,
        roleTitle: role,
        outreachType: "firm_application",
      },
    },
    create: {
      startupId: startup.id,
      companyName: startup.name,
      roleTitle: role,
      jobUrl: cleanUrl,
      targetEmail: normalizedTarget,
      outreachType: "firm_application",
      emailCategory: "general_startup",
      emailSourceUrl: cleanUrl,
      matchScore: 80,
      matchReasons: ["portal_applied_manual", "google_form_applied", "manual_followup_reminder_only"],
      tailoredResumeJson: {} as Prisma.InputJsonValue,
      coverSubject: `Google Form Application: ${role} @ ${startup.name}`,
      coverBody: `Submitted manually via Google Form (${cleanUrl}). Reminder only; never auto-email.`,
      status: "sent",
      sentAt: now,
      followUpAt,
    },
    update: {
      status: "sent",
      jobUrl: cleanUrl,
      targetEmail: normalizedTarget,
      followUpAt,
    },
  });
  console.log(`Logged ${startup.name} (${role}) as portal_applied_manual | id=${row.id} | check-in=${followUpAt.toISOString().slice(0, 10)}`);
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

async function main() {
  loadDotEnv();
  const args = process.argv.slice(2);
  const open = args.includes("--open");
  const setupLogin = args.includes("--setup-login");
  const useLoginProfile =
    args.includes("--login-profile") || fs.existsSync(LOGIN_PROFILE_DIR);
  const scanDb = args.includes("--scan-db");
  const markDoneUrl = getFlag(args, "--mark-done");
  const company = getFlag(args, "--company");
  const role = getFlag(args, "--role");

  if (setupLogin) {
    runSetupLogin();
    return;
  }

  await ensureDbConnected();
  if (markDoneUrl) {
    if (!company || !role) {
      console.error('Usage: npm run form:prefill -- --mark-done <url> --company "Name" --role "Title"');
      process.exit(1);
    }
    await markDone(markDoneUrl, company, role);
    return;
  }

  const profile = await prisma.masterProfile.findUnique({ where: { id: "default" } });
  if (!profile) {
    console.error("MasterProfile not found in DB.");
    process.exit(1);
  }
  const facts = loadFacts();

  if (scanDb) {
    const formJobs = await prisma.jobOpening.findMany({
      where: {
        OR: [
          { url: { contains: "forms.gle" } },
          { url: { contains: "docs.google.com/forms" } },
        ],
      },
      include: { startup: { select: { name: true } } },
      orderBy: { discoveredAt: "desc" },
      take: 25,
    });
    const applied = await prisma.outreachApplication.findMany({
      where: {
        OR: [
          { targetEmail: { startsWith: "portal:" } },
          { status: { in: ["sent", "replied"] } },
        ],
      },
      select: { jobUrl: true, targetEmail: true },
    });
    const seenUrls = new Set(
      applied.flatMap((a) => [a.jobUrl ?? "", a.targetEmail.replace(/^portal:/, "")]).filter(Boolean)
    );
    const dedup = new Set<string>();
    const todo = formJobs.filter((j) => {
      if (!j.url || dedup.has(j.url)) return false;
      const bare = j.url.replace(/^https?:\/\//i, "");
      if (seenUrls.has(j.url) || seenUrls.has(bare)) return false;
      dedup.add(j.url);
      return true;
    });
    if (todo.length === 0) {
      console.log("No unapplied Google Form jobs found in DB.");
      return;
    }
    for (const j of todo) {
      await processFormUrl(j.url!, profile, facts, {
        open,
        useLoginProfile,
        company: j.startup.name,
        role: j.title,
      });
    }
    return;
  }

  const directUrl = args.find((a) => a.startsWith("http") || a.includes("forms.gle") || a.includes("docs.google.com/forms"));
  if (!directUrl) {
    console.error(
      'Usage: npm run form:prefill -- --setup-login | <google_form_url> [--open] [--login-profile] | --scan-db [--open] | --mark-done <url> --company "Name" --role "Title"'
    );
    process.exit(1);
  }
  await processFormUrl(directUrl, profile, facts, { open, useLoginProfile, company, role });
}

main()
  .catch((err) => {
    console.error("form:prefill failed:", err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
