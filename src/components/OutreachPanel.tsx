"use client";

import { useCallback, useEffect, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  FileDown,
  Loader2,
  Mail,
  Plus,
  Send,
  Sparkles,
  Trash2,
  UserCheck,
  X,
} from "lucide-react";
import type { ResumeProject, TailoredResumeData } from "@/lib/resume-pdf";

interface OutreachAppItem {
  id: string;
  startupId: string;
  companyName: string;
  roleTitle: string;
  jobUrl: string | null;
  targetEmail: string;
  outreachType?: string;
  emailCategory: string;
  emailSourceUrl: string | null;
  matchScore: number;
  matchReasons: string[];
  tailoredResumeJson: TailoredResumeData;
  coverSubject: string;
  coverBody: string;
  status: string;
  followUpAt: string | null;
  sentAt: string | null;
  startup: {
    id: string;
    name: string;
    location: string;
    industry: string | null;
    website: string | null;
  };
}

interface MasterProfileDto {
  fullName: string;
  email: string;
  phone: string | null;
  location: string;
  linkedin: string | null;
  github: string | null;
  portfolio: string | null;
  education: string | null;
  summary: string | null;
  skills: string[];
  projectsJson: ResumeProject[];
  rawResumeText: string | null;
}

function categoryBadge(cat: string) {
  if (cat === "hiring_hr") {
    return (
      <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 border border-emerald-200">
        Hiring / HR
      </span>
    );
  }
  if (cat === "founder_named") {
    return (
      <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700 border border-blue-200">
        Founder / Team
      </span>
    );
  }
  return (
    <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
      Startup Inbox
    </span>
  );
}

export function OutreachPanel({ selectedCity }: { selectedCity: string }) {
  const [apps, setApps] = useState<OutreachAppItem[]>([]);
  const [sentToday, setSentToday] = useState(0);
  const [dailyCap, setDailyCap] = useState(25);
  const [hasProfile, setHasProfile] = useState(false);
  const [llmConfigured, setLlmConfigured] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Master Profile Editor
  const [showProfileEditor, setShowProfileEditor] = useState(false);
  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [location, setLocation] = useState("Delhi NCR, India");
  const [github, setGithub] = useState("");
  const [linkedin, setLinkedin] = useState("");
  const [portfolio, setPortfolio] = useState("");
  const [education, setEducation] = useState("");
  const [summary, setSummary] = useState("");
  const [skillsText, setSkillsText] = useState("");
  const [projects, setProjects] = useState<ResumeProject[]>([
    { name: "", tech: "", link: "", bullets: [""] },
  ]);
  const [rawResumeText, setRawResumeText] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);

  // Selected application editor
  const [selected, setSelected] = useState<OutreachAppItem | null>(null);
  const [editEmail, setEditEmail] = useState("");
  const [editSubject, setEditSubject] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editTargetTitle, setEditTargetTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editSkillsText, setEditSkillsText] = useState("");
  const [editProjects, setEditProjects] = useState<ResumeProject[]>([]);
  const [savingApp, setSavingApp] = useState(false);

  const [reloadTick, setReloadTick] = useState(0);

  const loadQueue = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/outreach?status=${encodeURIComponent(statusFilter)}`, {
      cache: "no-store",
    })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || "Failed to load outreach queue");
        return json;
      })
      .then((json) => {
        if (cancelled) return;
        setApps(json.applications ?? []);
        setSentToday(json.sentToday ?? 0);
        setDailyCap(json.dailyCap ?? 25);
        setHasProfile(Boolean(json.hasProfile));
        setLlmConfigured(Boolean(json.llmConfigured));
        if (!json.hasProfile) {
          setShowProfileEditor(true);
        }
        setError(null);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Load failed");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [statusFilter, reloadTick]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/outreach/profile", { cache: "no-store" })
      .then((res) => res.json() as Promise<{ profile: MasterProfileDto | null }>)
      .then((json) => {
        if (cancelled || !json.profile) return;
        const p = json.profile;
        setFullName(p.fullName ?? "");
        setEmail(p.email ?? "");
        setPhone(p.phone ?? "");
        setLocation(p.location ?? "Delhi NCR, India");
        setGithub(p.github ?? "");
        setLinkedin(p.linkedin ?? "");
        setPortfolio(p.portfolio ?? "");
        setEducation(p.education ?? "");
        setSummary(p.summary ?? "");
        setSkillsText((p.skills ?? []).join(", "));
        setProjects(
          Array.isArray(p.projectsJson) && p.projectsJson.length > 0
            ? p.projectsJson
            : [{ name: "", tech: "", link: "", bullets: [""] }]
        );
        setRawResumeText(p.rawResumeText ?? "");
      })
      .catch(() => {
        // ignore
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleAutoParseResume = async () => {
    if (!rawResumeText.trim()) return;
    try {
      const res = await fetch("/api/outreach/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parseOnly: true, rawResumeText }),
      });
      const json = await res.json();
      if (json.parsed) {
        if (json.parsed.fullName && !fullName) setFullName(json.parsed.fullName);
        if (json.parsed.email && !email) setEmail(json.parsed.email);
        if (json.parsed.phone && !phone) setPhone(json.parsed.phone);
        if (json.parsed.github && !github) setGithub(json.parsed.github);
        if (json.parsed.linkedin && !linkedin) setLinkedin(json.parsed.linkedin);
        if (json.parsed.skills?.length) {
          setSkillsText(json.parsed.skills.join(", "));
        }
        setNotice("Extracted contact info & skills from resume text. Review & click Save Master Resume.");
      }
    } catch {
      // ignore
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingProfile(true);
    setError(null);
    setNotice(null);
    try {
      const skills = skillsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const cleanProjects = projects
        .filter((p) => p.name.trim())
        .map((p) => ({
          name: p.name.trim(),
          tech: p.tech?.trim() || undefined,
          link: p.link?.trim() || undefined,
          bullets: p.bullets.map((b) => b.trim()).filter(Boolean),
        }));
      const res = await fetch("/api/outreach/profile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          fullName,
          email,
          phone: phone || null,
          location,
          github: github || null,
          linkedin: linkedin || null,
          portfolio: portfolio || null,
          education: education || null,
          summary: summary || null,
          skills,
          projectsJson: cleanProjects,
          rawResumeText: rawResumeText || null,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to save profile");
      setHasProfile(true);
      setShowProfileEditor(false);
      setNotice("Master resume profile saved.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSavingProfile(false);
    }
  };

  const handleGenerateQueue = async () => {
    setGenerating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch("/api/outreach", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          limit: 12,
          city: selectedCity,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Generation failed");
      setNotice(
        `Scanned ${json.scanned} active openings -> queued ${json.created} viable matches (blocked ${json.rejectedNonViable} sales/support emails, ${json.noEmailFound} without public emails).`
      );
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to generate queue");
    } finally {
      setGenerating(false);
    }
  };

  const openEditor = (app: OutreachAppItem) => {
    setSelected(app);
    setEditEmail(app.targetEmail);
    setEditSubject(app.coverSubject);
    setEditBody(app.coverBody);
    setEditTargetTitle(app.tailoredResumeJson?.targetTitle ?? app.roleTitle);
    setEditSummary(app.tailoredResumeJson?.summary ?? "");
    setEditSkillsText((app.tailoredResumeJson?.skills ?? []).join(", "));
    setEditProjects(app.tailoredResumeJson?.projects ?? []);
  };

  const saveAppChanges = async (newStatus?: string) => {
    if (!selected) return;
    setSavingApp(true);
    setError(null);
    try {
      const updatedResume: TailoredResumeData = {
        targetTitle: editTargetTitle,
        summary: editSummary,
        skills: editSkillsText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        projects: editProjects,
        experience: selected.tailoredResumeJson?.experience ?? [],
      };
      const res = await fetch("/api/outreach", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: selected.id,
          targetEmail: editEmail,
          coverSubject: editSubject,
          coverBody: editBody,
          tailoredResumeJson: updatedResume,
          ...(newStatus ? { status: newStatus } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Update failed");
      setNotice(newStatus === "sent" ? "Marked sent & scheduled 4-day follow-up." : newStatus === "skipped" ? "Role skipped — will not auto-apply." : "Saved tailored resume & email.");
      setSelected(null);
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update");
    } finally {
      setSavingApp(false);
    }
  };

  const quickUpdateStatus = async (id: string, status: "skipped" | "queued") => {
    setError(null);
    try {
      const res = await fetch("/api/outreach", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, status }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Status update failed");
      setNotice(status === "skipped" ? "Skipped role — excluded from auto-apply." : "Restored role to queue.");
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update status");
    }
  };

  const sendViaGmailNow = async () => {
    if (!selected) return;
    setSavingApp(true);
    setError(null);
    try {
      const updatedResume: TailoredResumeData = {
        targetTitle: editTargetTitle,
        summary: editSummary,
        skills: editSkillsText
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
        projects: editProjects,
        experience: selected.tailoredResumeJson?.experience ?? [],
      };
      const patchRes = await fetch("/api/outreach", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: selected.id,
          targetEmail: editEmail,
          coverSubject: editSubject,
          coverBody: editBody,
          tailoredResumeJson: updatedResume,
        }),
      });
      const patchJson = await patchRes.json();
      if (!patchRes.ok) throw new Error(patchJson.error || "Validation failed");

      const sendRes = await fetch("/api/outreach/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: selected.id }),
      });
      const sendJson = await sendRes.json();
      if (!sendRes.ok) throw new Error(sendJson.error || "Gmail send failed");

      setNotice(`Sent from Gmail (${editEmail})${sendJson.attachedPdf ? " with tailored PDF attached" : ""} & scheduled 4-day follow-up.`);
      setSelected(null);
      await loadQueue();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Send failed");
    } finally {
      setSavingApp(false);
    }
  };

  const buildGmailComposeUrl = () => {
    const params = new URLSearchParams({
      view: "cm",
      to: editEmail,
      su: editSubject,
      body: editBody,
    });
    return `https://mail.google.com/mail/?${params.toString()}`;
  };

  return (
    <div className="space-y-4">
      {/* Top Controls Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white p-4 shadow-2xs">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-semibold text-emerald-700 border border-emerald-200">
              <Mail className="h-3 w-3" />
              {sentToday} / {dailyCap} sent today (safe cap)
            </span>
            <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-[11px] font-medium text-slate-600">
              {llmConfigured ? "LLM Tailor Active" : "Deterministic Tailor (add GEMINI_API_KEY in .env for LLM)"}
            </span>
            <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[11px] font-medium text-blue-700 border border-blue-200">
              Sales & Support emails blocked
            </span>
          </div>
          <p className="text-xs text-slate-500">
            Scores active NCR software, AI/ML, full-stack & data intern roles, verifies hiring/founder emails, and generates an editable 1-page resume PDF + 4-line pitch per JD.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setShowProfileEditor((v) => !v)}
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
          >
            <UserCheck className="h-3.5 w-3.5" />
            {showProfileEditor ? "Hide Master Resume" : hasProfile ? "Edit Master Resume" : "Setup Master Resume"}
          </button>
          <button
            type="button"
            onClick={handleGenerateQueue}
            disabled={generating || !hasProfile}
            className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-blue-700 disabled:opacity-60"
          >
            <Sparkles className={`h-3.5 w-3.5 ${generating ? "animate-spin" : ""}`} />
            {generating ? "Scanning & Tailoring..." : "Find Viable Emails & Tailor Queue"}
          </button>
        </div>
      </div>

      {notice && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-800">
          {notice}
        </div>
      )}
      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-4 py-2 text-xs text-red-700">
          {error}
        </div>
      )}

      {/* Master Profile Setup Card */}
      {showProfileEditor && (
        <form
          onSubmit={handleSaveProfile}
          className="space-y-4 rounded-lg border border-blue-200 bg-white p-5 shadow-2xs"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-slate-900">
              Master Resume Profile (Truthful Source for Per-JD Tweaking)
            </h2>
          </div>

          <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
            <div className="flex items-center justify-between gap-2">
              <label className="text-xs font-medium text-slate-700">
                Optional: Paste Resume Text to Auto-Extract Contact &amp; Skills
              </label>
              <button
                type="button"
                onClick={handleAutoParseResume}
                className="rounded border border-slate-300 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
              >
                Auto-Extract
              </button>
            </div>
            <textarea
              rows={3}
              value={rawResumeText}
              onChange={(e) => setRawResumeText(e.target.value)}
              placeholder="Paste your resume text here to auto-populate email, links, and skills..."
              className="mt-1.5 w-full rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-800 focus:border-blue-500 focus:outline-none"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 text-xs">
            <input
              required
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="Full Name *"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
            <input
              required
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="Your Email *"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
            <input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="Phone"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
            <input
              value={github}
              onChange={(e) => setGithub(e.target.value)}
              placeholder="GitHub URL"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
            <input
              value={linkedin}
              onChange={(e) => setLinkedin(e.target.value)}
              placeholder="LinkedIn URL"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
            <input
              value={portfolio}
              onChange={(e) => setPortfolio(e.target.value)}
              placeholder="Portfolio URL"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-xs">
            <input
              value={education}
              onChange={(e) => setEducation(e.target.value)}
              placeholder="Education (e.g. B.Tech CSE, XYZ University, 2026)"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
            <input
              value={skillsText}
              onChange={(e) => setSkillsText(e.target.value)}
              placeholder="Skills comma-separated (e.g. TypeScript, Node.js, PostgreSQL, Python, Next.js)"
              className="rounded border border-slate-300 px-2.5 py-1.5"
            />
          </div>

          <textarea
            rows={2}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            placeholder="Default 1-2 line summary..."
            className="w-full rounded border border-slate-300 px-2.5 py-1.5 text-xs"
          />

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700">Projects (for JD tailoring)</span>
              <button
                type="button"
                onClick={() =>
                  setProjects((prev) => [...prev, { name: "", tech: "", link: "", bullets: [""] }])
                }
                className="inline-flex items-center gap-1 rounded border border-slate-300 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
              >
                <Plus className="h-3 w-3" /> Add Project
              </button>
            </div>
            {projects.map((proj, idx) => (
              <div key={idx} className="space-y-2 rounded border border-slate-200 p-3 text-xs">
                <div className="flex gap-2">
                  <input
                    value={proj.name}
                    onChange={(e) => {
                      const next = [...projects];
                      next[idx] = { ...next[idx], name: e.target.value };
                      setProjects(next);
                    }}
                    placeholder="Project Name"
                    className="flex-1 rounded border border-slate-300 px-2 py-1"
                  />
                  <input
                    value={proj.tech ?? ""}
                    onChange={(e) => {
                      const next = [...projects];
                      next[idx] = { ...next[idx], tech: e.target.value };
                      setProjects(next);
                    }}
                    placeholder="Tech Stack (e.g. Node.js, PostgreSQL)"
                    className="flex-1 rounded border border-slate-300 px-2 py-1"
                  />
                  <button
                    type="button"
                    onClick={() => setProjects((prev) => prev.filter((_, i) => i !== idx))}
                    className="rounded p-1 text-slate-400 hover:text-red-600"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
                <textarea
                  rows={2}
                  value={proj.bullets.join("\n")}
                  onChange={(e) => {
                    const next = [...projects];
                    next[idx] = { ...next[idx], bullets: e.target.value.split("\n") };
                    setProjects(next);
                  }}
                  placeholder="Bullet points (one per line)..."
                  className="w-full rounded border border-slate-300 px-2 py-1"
                />
              </div>
            ))}
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={savingProfile}
              className="rounded-md bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {savingProfile ? "Saving..." : "Save Master Resume"}
            </button>
          </div>
        </form>
      )}

      {/* Status Filters */}
      <div className="flex flex-wrap items-center gap-1.5">
        {[
          { id: "all", label: "All Queued & Sent" },
          { id: "queued", label: "Queued" },
          { id: "sent", label: "Sent" },
          { id: "follow_up_due", label: "Follow-up Due (4d+)" },
          { id: "replied", label: "Replied" },
          { id: "skipped", label: "Skipped" },
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setStatusFilter(tab.id)}
            className={`rounded-full border px-3 py-1 text-xs font-medium transition ${
              statusFilter === tab.id
                ? "border-blue-600 bg-blue-50 text-blue-700"
                : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Applications Queue Table */}
      <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xs">
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-[13px]">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50/90 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <th className="px-4 py-2.5">Company &amp; Role</th>
                <th className="px-3 py-2.5">Viable Contact Email</th>
                <th className="px-3 py-2.5">Match</th>
                <th className="px-3 py-2.5">Status</th>
                <th className="px-3 py-2.5 text-right">Tailor &amp; Send</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={5} className="px-4 py-10 text-center text-xs text-slate-500">
                    <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-blue-600" />
                    Loading outreach queue...
                  </td>
                </tr>
              ) : apps.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-6 py-12 text-center text-xs text-slate-500">
                    No applications in this view yet. Save your Master Resume above, then click &quot;Find Viable Emails &amp; Tailor Queue&quot;.
                  </td>
                </tr>
              ) : (
                apps.map((app) => (
                  <tr
                    key={app.id}
                    onClick={() => openEditor(app)}
                    className="cursor-pointer transition hover:bg-blue-50/40"
                  >
                    <td className="px-4 py-2.5 align-top">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-slate-900">{app.companyName}</span>
                        {app.outreachType === "employee_referral" ? (
                          <span className="rounded bg-purple-50 px-1.5 py-0.5 text-[10px] font-semibold text-purple-700 border border-purple-200">
                            Referral Ask
                          </span>
                        ) : (
                          <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600">
                            Firm Apply
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-600">{app.roleTitle}</div>
                    </td>
                    <td className="px-3 py-2.5 align-top">
                      <div className="font-mono text-xs text-slate-800">{app.targetEmail}</div>
                      <div className="mt-0.5">{categoryBadge(app.emailCategory)}</div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top">
                      <span className="rounded bg-blue-50 px-2 py-0.5 text-xs font-semibold text-blue-700">
                        {app.matchScore}%
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 align-top text-xs capitalize text-slate-600">
                      {app.status}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right align-top">
                      <div className="inline-flex items-center gap-1.5">
                        {app.status === "skipped" ? (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              quickUpdateStatus(app.id, "queued");
                            }}
                            className="rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                          >
                            Restore
                          </button>
                        ) : (
                          app.status !== "sent" &&
                          app.status !== "replied" && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                quickUpdateStatus(app.id, "skipped");
                              }}
                              className="rounded border border-red-200 bg-red-50 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-100"
                            >
                              Skip
                            </button>
                          )
                        )}
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openEditor(app);
                          }}
                          className="rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white hover:bg-slate-800"
                        >
                          Edit &amp; Apply
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Editable Tailor & Gmail Compose Drawer */}
      {selected && (
        <div className="fixed inset-0 z-50 flex justify-end bg-slate-900/40 backdrop-blur-[1px]">
          <div className="flex h-full w-full max-w-2xl flex-col bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  {selected.companyName} — {selected.roleTitle}
                </h3>
                <p className="text-xs text-slate-500">
                  Match: {selected.matchScore}% {selected.matchReasons.length ? `• ${selected.matchReasons[0]}` : ""}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="font-semibold text-slate-700">
                    Viable Contact Email (non-sales/support enforced)
                  </label>
                  <input
                    value={editEmail}
                    onChange={(e) => setEditEmail(e.target.value)}
                    className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5 font-mono"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700">Tailored Target Role Title</label>
                  <input
                    value={editTargetTitle}
                    onChange={(e) => setEditTargetTitle(e.target.value)}
                    className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
              </div>

              <div>
                <label className="font-semibold text-slate-700">Tailored Resume Summary</label>
                <textarea
                  rows={2}
                  value={editSummary}
                  onChange={(e) => setEditSummary(e.target.value)}
                  className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5"
                />
              </div>

              <div>
                <label className="font-semibold text-slate-700">
                  JD-Ordered Skills (comma-separated)
                </label>
                <input
                  value={editSkillsText}
                  onChange={(e) => setEditSkillsText(e.target.value)}
                  className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5"
                />
              </div>

              <div className="space-y-2">
                <label className="font-semibold text-slate-700">Selected &amp; Tailored Projects</label>
                {editProjects.map((p, idx) => (
                  <div key={idx} className="rounded border border-slate-200 p-2.5 space-y-1.5">
                    <div className="font-semibold text-slate-800">
                      {p.name} {p.tech ? `(${p.tech})` : ""}
                    </div>
                    <textarea
                      rows={2}
                      value={p.bullets.join("\n")}
                      onChange={(e) => {
                        const next = [...editProjects];
                        next[idx] = { ...next[idx], bullets: e.target.value.split("\n") };
                        setEditProjects(next);
                      }}
                      className="w-full rounded border border-slate-300 px-2 py-1"
                    />
                  </div>
                ))}
              </div>

              <div className="border-t border-slate-200 pt-3 space-y-2">
                <div>
                  <label className="font-semibold text-slate-700">Email Subject</label>
                  <input
                    value={editSubject}
                    onChange={(e) => setEditSubject(e.target.value)}
                    className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
                <div>
                  <label className="font-semibold text-slate-700">Tailored 4-Line Pitch</label>
                  <textarea
                    rows={6}
                    value={editBody}
                    onChange={(e) => setEditBody(e.target.value)}
                    className="mt-1 w-full rounded border border-slate-300 px-2.5 py-1.5"
                  />
                </div>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50 px-5 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <a
                  href={`/api/outreach/pdf?id=${encodeURIComponent(selected.id)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  <FileDown className="h-3.5 w-3.5" />
                  Download Tailored PDF
                </a>
                <a
                  href={buildGmailComposeUrl()}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 rounded border border-blue-300 bg-blue-50 px-3 py-1.5 text-xs font-medium text-blue-700 hover:bg-blue-100"
                >
                  <Send className="h-3.5 w-3.5" />
                  Open in Gmail
                  <ExternalLink className="h-3 w-3" />
                </a>
              </div>

              <div className="flex items-center gap-2">
                {selected.status !== "skipped" && selected.status !== "sent" && (
                  <button
                    type="button"
                    disabled={savingApp}
                    onClick={() => saveAppChanges("skipped")}
                    className="rounded border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-100"
                  >
                    Skip
                  </button>
                )}
                <button
                  type="button"
                  disabled={savingApp}
                  onClick={() => saveAppChanges()}
                  className="rounded border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100"
                >
                  Save Edits
                </button>
                <button
                  type="button"
                  disabled={savingApp}
                  onClick={() => saveAppChanges("sent")}
                  className="inline-flex items-center gap-1 rounded border border-emerald-300 bg-emerald-50 px-3 py-1.5 text-xs font-medium text-emerald-700 hover:bg-emerald-100"
                >
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Mark Sent
                </button>
                <button
                  type="button"
                  disabled={savingApp}
                  onClick={sendViaGmailNow}
                  className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                >
                  <Send className="h-3.5 w-3.5" />
                  {savingApp ? "Sending..." : "Send via Gmail (PDF)"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
