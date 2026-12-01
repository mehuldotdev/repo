"use client";

import {
  Briefcase,
  Building2,
  Calendar,
  ExternalLink,
  Globe,
  Link2,
  MapPin,
  Users,
  X,
} from "lucide-react";
import type { StartupItem } from "@/lib/types";

interface CompanyDrawerProps {
  startup: StartupItem | null;
  onClose: () => void;
}

function formatDate(dateStr: string | null): string {
  if (!dateStr) return "—";
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-IN", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function formatHost(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

export function CompanyDrawer({ startup, onClose }: CompanyDrawerProps) {
  if (!startup) return null;

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-slate-900/25 backdrop-blur-[1px]">
      <div
        className="fixed inset-0"
        onClick={onClose}
        aria-hidden="true"
      />
      <aside className="relative z-50 flex h-full w-full max-w-xl flex-col border-l border-slate-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between border-b border-slate-200 px-6 py-4">
          <div className="min-w-0 pr-4">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate text-lg font-semibold text-slate-900">
                {startup.name}
              </h2>
              <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-700">
                <MapPin className="h-3 w-3 text-slate-500" />
                {startup.location}
              </span>
              {startup.industry && (
                <span className="inline-flex items-center rounded-full bg-blue-50 px-2.5 py-0.5 text-xs font-medium text-blue-700">
                  {startup.industry}
                </span>
              )}
              <span
                className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  startup.operatingStatus === "verified_active"
                    ? "bg-emerald-50 text-emerald-700"
                    : startup.operatingStatus === "inactive"
                      ? "bg-rose-50 text-rose-700"
                      : "bg-slate-100 text-slate-600"
                }`}
              >
                {startup.operatingStatus === "verified_active"
                  ? "Verified Active"
                  : startup.operatingStatus === "inactive"
                    ? "Inactive"
                    : "Status Unknown"}
              </span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-3 text-xs">
              {startup.website ? (
                <a
                  href={startup.website}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-blue-600 hover:text-blue-700 hover:underline"
                >
                  <Globe className="h-3.5 w-3.5" />
                  {formatHost(startup.website)}
                  <ExternalLink className="h-3 w-3" />
                </a>
              ) : (
                <span className="text-slate-400">Website not documented</span>
              )}

              {startup.careersUrl && (
                <a
                  href={startup.careersUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 font-medium text-emerald-700 hover:text-emerald-800 hover:underline"
                >
                  <Briefcase className="h-3.5 w-3.5" />
                  Careers Page
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            aria-label="Close company details"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5 text-sm">
          {/* Description */}
          <section>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Overview
            </h3>
            <p className="mt-1.5 leading-relaxed text-slate-700">
              {startup.description || (
                <span className="italic text-slate-400">
                  No public description collected yet.
                </span>
              )}
            </p>
          </section>

          {/* Key Metadata */}
          <section className="grid grid-cols-2 gap-4 rounded-lg border border-slate-200 bg-slate-50/70 p-4">
            <div>
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
                <Building2 className="h-3.5 w-3.5" />
                Funding Stage
              </div>
              <div className="mt-1 font-medium text-slate-900">
                {startup.fundingStage || "—"}
              </div>
            </div>

            <div>
              <div className="text-xs font-medium text-slate-500">
                Funding Amount
              </div>
              <div className="mt-1 font-medium text-slate-900">
                {startup.fundingAmount || "—"}
              </div>
            </div>

            <div>
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
                <Calendar className="h-3.5 w-3.5" />
                Funding Date
              </div>
              <div className="mt-1 font-medium text-slate-900">
                {formatDate(startup.fundingDate)}
              </div>
            </div>

            <div>
              <div className="flex items-center gap-1.5 text-xs font-medium text-slate-500">
                <Users className="h-3.5 w-3.5" />
                Founders
              </div>
              <div className="mt-1 text-slate-900">
                {startup.founders.length > 0 ? startup.founders.join(", ") : "—"}
              </div>
            </div>

            <div className="col-span-2">
              <div className="text-xs font-medium text-slate-500">Investors</div>
              {startup.investors.length > 0 ? (
                <div className="mt-1.5 flex flex-wrap gap-1.5">
                  {startup.investors.map((inv) => (
                    <span
                      key={inv}
                      className="rounded border border-slate-200 bg-white px-2 py-0.5 text-xs font-medium text-slate-700"
                    >
                      {inv}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="mt-1 text-slate-500">—</div>
              )}
            </div>

            {startup.cin && (
              <div className="col-span-2">
                <div className="text-xs font-medium text-slate-500">CIN</div>
                <div className="mt-0.5 font-mono text-xs text-slate-800">{startup.cin}</div>
              </div>
            )}
          </section>

          {startup.fundingEvents && startup.fundingEvents.length > 0 && (
            <section>
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Funding History & Attribution ({startup.fundingEvents.length})
              </h3>
              <ul className="mt-2 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
                {startup.fundingEvents.map((ev) => (
                  <li key={ev.id} className="flex items-center justify-between gap-3 px-3.5 py-2 text-xs">
                    <div className="min-w-0">
                      <span className="font-medium text-slate-900">
                        {[ev.stage, ev.amount].filter(Boolean).join(" · ") || "Funding record"}
                      </span>
                      {ev.announcedAt && (
                        <span className="ml-2 text-slate-500">{formatDate(ev.announcedAt)}</span>
                      )}
                    </div>
                    <a
                      href={ev.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 text-blue-600 hover:underline"
                    >
                      {ev.sourceName || formatHost(ev.sourceUrl)}
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {/* Engineering & Hiring Information */}
          <section>
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Engineering Hiring & Signals ({startup.openings.length})
              </h3>
              {startup.careersUrl && (
                <a
                  href={startup.careersUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline"
                >
                  Open careers page
                  <ExternalLink className="h-3 w-3" />
                </a>
              )}
            </div>

            {startup.openings.length > 0 ? (
              <ul className="mt-2.5 divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
                {startup.openings.map((job) => (
                  <li
                    key={job.id}
                    className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[11px] font-medium capitalize ${
                            job.roleType === "internship"
                              ? "bg-amber-50 text-amber-700 border border-amber-200"
                              : "bg-emerald-50 text-emerald-700 border border-emerald-200"
                          }`}
                        >
                          {job.roleType.replace("_", "/")}
                        </span>
                        <span
                          className={`inline-flex shrink-0 items-center rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            job.classification === "verified_active"
                              ? "bg-blue-50 text-blue-700"
                              : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {job.classification.replace(/_/g, " ")}
                        </span>
                        <span className="truncate font-medium text-slate-900">
                          {job.title}
                        </span>
                      </div>
                      {job.location && (
                        <p className="mt-0.5 text-xs text-slate-500">
                          {job.location}
                        </p>
                      )}
                    </div>
                    <a
                      href={job.url || job.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex shrink-0 items-center gap-1 rounded border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50"
                    >
                      View
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="mt-2 rounded-lg border border-dashed border-slate-200 bg-slate-50/50 px-4 py-3 text-xs text-slate-500">
                No publicly listed software engineering internship or fresher openings were detected on accessible pages.
              </div>
            )}
          </section>

          {/* Original Source Links */}
          <section>
            <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Original Source URLs ({startup.sourceUrls.length})
            </h3>
            {startup.sourceUrls.length > 0 ? (
              <ul className="mt-2 space-y-1.5">
                {startup.sourceUrls.map((src) => (
                  <li key={src}>
                    <a
                      href={src}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-2 rounded-md border border-slate-200 px-3 py-2 text-xs text-slate-700 hover:border-blue-300 hover:bg-blue-50/40 hover:text-blue-700"
                    >
                      <Link2 className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span className="truncate">{src}</span>
                      <ExternalLink className="ml-auto h-3 w-3 shrink-0 text-slate-400" />
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-1.5 text-xs text-slate-400">—</p>
            )}
          </section>
        </div>
      </aside>
    </div>
  );
}
