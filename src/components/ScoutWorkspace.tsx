"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Briefcase,
  Building2,
  Compass,
  Database,
  ExternalLink,
  Filter,
  Loader2,
  MapPin,
  RefreshCw,
  Search,
  Sparkles,
  X,
} from "lucide-react";
import { CompanyDrawer } from "@/components/CompanyDrawer";
import { ScoutModal } from "@/components/ScoutModal";
import {
  NCR_CITIES,
  type ScoutRunItem,
  type StartupItem,
  type StartupsResponse,
} from "@/lib/types";

function formatShortDate(dateStr: string | null): string {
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

export function ScoutWorkspace() {
  const [data, setData] = useState<StartupsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Filters
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [selectedCity, setSelectedCity] = useState<string>("");
  const [selectedIndustry, setSelectedIndustry] = useState<string>("");
  const [selectedStage, setSelectedStage] = useState<string>("");
  const [dateFrom, setDateFrom] = useState<string>("2026-06-01");
  const [dateTo, setDateTo] = useState<string>("");
  const [hiringFilter, setHiringFilter] = useState<string>("all");

  // Modals / Drawers
  const [selectedStartup, setSelectedStartup] = useState<StartupItem | null>(null);
  const [scoutModalOpen, setScoutModalOpen] = useState(false);

  const [reloadTick, setReloadTick] = useState(0);

  // Debounce text search
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const buildQueryString = useCallback(() => {
    const sp = new URLSearchParams();
    if (debouncedQuery.trim()) sp.set("q", debouncedQuery.trim());
    if (selectedCity) sp.set("location", selectedCity);
    if (selectedIndustry) sp.set("industry", selectedIndustry);
    if (selectedStage) sp.set("fundingStage", selectedStage);
    if (dateFrom) sp.set("dateFrom", dateFrom);
    if (dateTo) sp.set("dateTo", dateTo);
    if (hiringFilter !== "all") sp.set("hiring", hiringFilter);
    return sp.toString();
  }, [
    debouncedQuery,
    selectedCity,
    selectedIndustry,
    selectedStage,
    dateFrom,
    dateTo,
    hiringFilter,
  ]);

  const fetchStartups = useCallback(() => {
    setLoading(true);
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const qs = buildQueryString();
    fetch(`/api/startups?${qs}`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as StartupsResponse;
      })
      .then((json) => {
        if (!cancelled) {
          setData(json);
          setError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load startups");
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [buildQueryString, reloadTick]);

  const hasActiveFilters = Boolean(
    query ||
      selectedCity ||
      selectedIndustry ||
      selectedStage ||
      dateFrom ||
      dateTo ||
      hiringFilter !== "all"
  );

  const clearFilters = () => {
    setQuery("");
    setSelectedCity("");
    setSelectedIndustry("");
    setSelectedStage("");
    setDateFrom("");
    setDateTo("");
    setHiringFilter("all");
  };

  const startups = data?.startups ?? [];
  const locationFacets = data?.facets.locations ?? [];
  const industryFacets = data?.facets.industries ?? [];
  const stageFacets = data?.facets.stages ?? [];
  const recentRuns: ScoutRunItem[] = data?.recentRuns ?? [];

  const totalDbCount = locationFacets.reduce((sum, item) => sum + item.count, 0);

  return (
    <div className="flex min-h-screen bg-slate-50 text-slate-900">
      {/* Minimal Apollo-inspired Left Sidebar */}
      <aside className="hidden w-56 shrink-0 flex-col border-r border-slate-800 bg-slate-900 text-slate-200 md:flex">
        <div className="flex items-center gap-2.5 border-b border-slate-800 px-4 py-3.5">
          <div className="flex h-7 w-7 items-center justify-center rounded-md bg-blue-600 text-white">
            <Compass className="h-4 w-4" />
          </div>
          <div>
            <div className="text-sm font-semibold tracking-tight text-white">
              NCR Scout
            </div>
            <div className="text-[11px] text-slate-400">Delhi NCR Discovery</div>
          </div>
        </div>

        <nav className="flex-1 space-y-5 px-3 py-4 text-xs">
          <div>
            <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              Workspace
            </div>
            <div className="mt-1.5 space-y-0.5">
              <button
                type="button"
                onClick={() => setScoutModalOpen(false)}
                className="flex w-full items-center gap-2.5 rounded-md bg-slate-800 px-2.5 py-2 font-medium text-white"
              >
                <Building2 className="h-4 w-4 text-blue-400" />
                Startup Search
              </button>
              <button
                type="button"
                onClick={() => setScoutModalOpen(true)}
                className="flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 font-medium text-slate-300 hover:bg-slate-800/70 hover:text-white"
              >
                <Database className="h-4 w-4 text-slate-400" />
                Public Sources
              </button>
            </div>
          </div>

          <div>
            <div className="px-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
              NCR Scope
            </div>
            <div className="mt-1.5 space-y-0.5">
              <button
                type="button"
                onClick={() => setSelectedCity("")}
                className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left transition ${
                  selectedCity === ""
                    ? "bg-slate-800/90 text-white font-medium"
                    : "text-slate-300 hover:bg-slate-800/50"
                }`}
              >
                <span>All Delhi NCR</span>
                <span className="font-mono text-[11px] text-slate-400">
                  {totalDbCount}
                </span>
              </button>
              {NCR_CITIES.map((city) => {
                const count =
                  locationFacets.find((f) => f.value === city)?.count ?? 0;
                const active = selectedCity === city;
                return (
                  <button
                    key={city}
                    type="button"
                    onClick={() => setSelectedCity(active ? "" : city)}
                    className={`flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left transition ${
                      active
                        ? "bg-blue-600/20 text-blue-300 font-medium"
                        : "text-slate-300 hover:bg-slate-800/50"
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <MapPin className="h-3 w-3 opacity-70" />
                      {city}
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </nav>

        <div className="border-t border-slate-800 px-4 py-3 text-[11px] text-slate-400">
          Free public sources only
        </div>
      </aside>

      {/* Main Discovery Workspace */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Top Workspace Header */}
        <header className="border-b border-slate-200 bg-white px-5 py-3.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <h1 className="text-base font-semibold text-slate-900">
                Startups
              </h1>
              <span className="rounded-full bg-slate-100 px-2.5 py-0.5 text-xs font-medium text-slate-600">
                {data ? `${data.total} results` : "Loading..."}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={fetchStartups}
                className="inline-flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <RefreshCw
                  className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`}
                />
                Refresh
              </button>
              <button
                type="button"
                onClick={() => setScoutModalOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-xs hover:bg-blue-700"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Run Research
              </button>
            </div>
          </div>

          {/* Search & Filter Controls */}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <div className="relative min-w-[240px] flex-1">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search company name, investor, founder, or description..."
                className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div className="flex items-center gap-1.5 text-xs text-slate-500">
              <Filter className="h-3.5 w-3.5" />
            </div>

            <select
              value={selectedCity}
              onChange={(e) => setSelectedCity(e.target.value)}
              aria-label="Filter by Delhi NCR location"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
            >
              <option value="">All Locations</option>
              {NCR_CITIES.map((city) => (
                <option key={city} value={city}>
                  {city}
                </option>
              ))}
            </select>

            <select
              value={selectedIndustry}
              onChange={(e) => setSelectedIndustry(e.target.value)}
              aria-label="Filter by industry"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
            >
              <option value="">All Industries</option>
              {industryFacets.map((ind) => (
                <option key={ind.value} value={ind.value}>
                  {ind.value} ({ind.count})
                </option>
              ))}
            </select>

            <select
              value={selectedStage}
              onChange={(e) => setSelectedStage(e.target.value)}
              aria-label="Filter by funding stage"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
            >
              <option value="">All Stages</option>
              {stageFacets.map((st) => (
                <option key={st.value} value={st.value}>
                  {st.value} ({st.count})
                </option>
              ))}
            </select>

            <select
              value={hiringFilter}
              onChange={(e) => setHiringFilter(e.target.value)}
              aria-label="Filter by hiring information"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
            >
              <option value="all">Hiring: Any</option>
              <option value="openings">Verified Active Engineering Roles</option>
              <option value="internship">Verified SWE Internships</option>
              <option value="fresher">Verified SWE Fresher Roles</option>
              <option value="signals">Any Hiring Signal / Announcement</option>
              <option value="careers">Has Careers Page</option>
            </select>

            <div className="flex items-center gap-1 text-xs text-slate-600">
              <span className="text-[11px] text-slate-400">Funded:</span>
              <input
                type="date"
                value={dateFrom}
                onChange={(e) => setDateFrom(e.target.value)}
                aria-label="Funding date from"
                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              />
              <span className="text-slate-400">–</span>
              <input
                type="date"
                value={dateTo}
                onChange={(e) => setDateTo(e.target.value)}
                aria-label="Funding date to"
                className="rounded-md border border-slate-300 bg-white px-2 py-1 text-xs text-slate-700 focus:border-blue-500 focus:outline-none"
              />
            </div>

            {hasActiveFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-slate-500 hover:bg-slate-100 hover:text-slate-800"
              >
                <X className="h-3.5 w-3.5" />
                Clear
              </button>
            )}
          </div>
        </header>

        {/* Results Table Container */}
        <div className="flex-1 overflow-auto p-4">
          {error && (
            <div className="mb-3 rounded-md border border-red-200 bg-red-50 px-4 py-2.5 text-xs text-red-700">
              Failed to load startups: {error}
            </div>
          )}

          <div className="overflow-hidden rounded-lg border border-slate-200 bg-white shadow-2xs">
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/90 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    <th className="px-4 py-2.5">Company</th>
                    <th className="px-3 py-2.5">Location</th>
                    <th className="px-3 py-2.5">Industry</th>
                    <th className="px-3 py-2.5">Funding</th>
                    <th className="px-3 py-2.5">Investors</th>
                    <th className="px-3 py-2.5">SWE Hiring</th>
                    <th className="px-3 py-2.5 text-right">Sources</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {loading && !data ? (
                    <tr>
                      <td
                        colSpan={7}
                        className="px-4 py-12 text-center text-xs text-slate-500"
                      >
                        <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin text-blue-600" />
                        Loading Delhi NCR startups...
                      </td>
                    </tr>
                  ) : startups.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="px-6 py-14 text-center">
                        <div className="mx-auto max-w-md space-y-2">
                          <div className="text-sm font-medium text-slate-800">
                            {hasActiveFilters
                              ? "No startups match your current filters"
                              : "No startups collected yet"}
                          </div>
                          <p className="text-xs text-slate-500">
                            {hasActiveFilters
                              ? "Try clearing or broadening your search filters."
                              : "Run live research from Google News RSS, Entrackr, Inc42, YourStory, VC portfolios, and company career pages."}
                          </p>
                          {!hasActiveFilters && (
                            <button
                              type="button"
                              onClick={() => setScoutModalOpen(true)}
                              className="mt-2 inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                            >
                              <Sparkles className="h-3.5 w-3.5" />
                              Run Research Now
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ) : (
                    startups.map((s) => {
                      const activeRoles = s.openings.filter(
                        (o) => o.classification === "verified_active"
                      );
                      const internCount = activeRoles.filter(
                        (o) => o.roleType === "internship"
                      ).length;
                      const fresherCount = activeRoles.filter(
                        (o) => o.roleType === "fresher"
                      ).length;
                      const otherEngCount = activeRoles.length - internCount - fresherCount;
                      const signalCount = s.openings.length - activeRoles.length;

                      return (
                        <tr
                          key={s.id}
                          onClick={() => setSelectedStartup(s)}
                          className="cursor-pointer transition hover:bg-blue-50/40"
                        >
                          <td className="max-w-[290px] px-4 py-2.5 align-top">
                            <div className="flex items-center gap-1.5">
                              <span className="font-semibold text-slate-900">
                                {s.name}
                              </span>
                              {s.website && (
                                <a
                                  href={s.website}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  title={s.website}
                                  className="inline-flex items-center gap-0.5 text-[11px] font-normal text-blue-600 hover:underline"
                                >
                                  {formatHost(s.website)}
                                  <ExternalLink className="h-2.5 w-2.5" />
                                </a>
                              )}
                            </div>
                            {s.description && (
                              <p className="mt-0.5 line-clamp-1 text-xs text-slate-500">
                                {s.description}
                              </p>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            <span className="inline-flex items-center rounded bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-700">
                              {s.location}
                            </span>
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 align-top text-xs text-slate-700">
                            {s.industry || (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            {s.fundingStage || s.fundingAmount || s.fundingDate ? (
                              <div className="space-y-0.5">
                                <div className="flex items-center gap-1.5">
                                  {s.fundingStage && (
                                    <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700">
                                      {s.fundingStage}
                                    </span>
                                  )}
                                  {s.fundingAmount && (
                                    <span className="font-medium text-slate-900">
                                      {s.fundingAmount}
                                    </span>
                                  )}
                                </div>
                                {s.fundingDate && (
                                  <div className="text-[11px] text-slate-400">
                                    {formatShortDate(s.fundingDate)}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          <td className="max-w-[200px] px-3 py-2.5 align-top">
                            {s.investors.length > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {s.investors.slice(0, 2).map((inv) => (
                                  <span
                                    key={inv}
                                    className="truncate max-w-[130px] rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 text-[11px] text-slate-700"
                                  >
                                    {inv}
                                  </span>
                                ))}
                                {s.investors.length > 2 && (
                                  <span className="text-[11px] text-slate-400">
                                    +{s.investors.length - 2}
                                  </span>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 align-top">
                            {internCount > 0 || fresherCount > 0 || otherEngCount > 0 ? (
                              <div className="flex flex-wrap gap-1">
                                {internCount > 0 && (
                                  <span className="rounded bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 border border-amber-200">
                                    {internCount} Intern
                                  </span>
                                )}
                                {fresherCount > 0 && (
                                  <span className="rounded bg-emerald-50 px-1.5 py-0.5 text-[11px] font-medium text-emerald-800 border border-emerald-200">
                                    {fresherCount} Fresher
                                  </span>
                                )}
                                {otherEngCount > 0 && (
                                  <span className="rounded bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-700 border border-blue-200">
                                    {otherEngCount} SWE
                                  </span>
                                )}
                              </div>
                            ) : s.careersUrl ? (
                              <a
                                href={s.careersUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 text-xs text-slate-600 hover:text-blue-600 hover:underline"
                              >
                                <Briefcase className="h-3 w-3" />
                                Careers
                              </a>
                            ) : signalCount > 0 ? (
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[11px] text-slate-600">
                                Signal
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>

                          <td className="whitespace-nowrap px-3 py-2.5 text-right align-top font-mono text-xs text-slate-500">
                            {s.sourceUrls.length}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </main>

      <CompanyDrawer
        startup={selectedStartup}
        onClose={() => setSelectedStartup(null)}
      />

      <ScoutModal
        open={scoutModalOpen}
        onClose={() => setScoutModalOpen(false)}
        onCompleted={fetchStartups}
        recentRuns={recentRuns}
      />
    </div>
  );
}
