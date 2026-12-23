"use client";

import { useState } from "react";
import { Loader2, Play, Terminal, X } from "lucide-react";
import { NCR_CITIES, SOURCES_CATALOG, type ScoutRunItem } from "@/lib/types";

interface ScoutModalProps {
  open: boolean;
  onClose: () => void;
  onCompleted: () => void;
  recentRuns: ScoutRunItem[];
}

export function ScoutModal({
  open,
  onClose,
  onCompleted,
  recentRuns,
}: ScoutModalProps) {
  const [cities, setCities] = useState<string[]>([...NCR_CITIES]);
  const [sources, setSources] = useState<string[]>([
    "google_news",
    "delhi_startup_map",
    "delhi_ncr_startup_map",
    "yc_directory",
    "mantis",
    "fundingwatcher",
    "entrackr",
    "inc42",
    "yourstory",
    "devsunite",
    "indianstartupnews",
    "startuptalky",
    "growthlist",
    "useastra",
    "economictimes",
    "livemint",
    "linkedin_jobs",
    "unstop_jobs",
    "gullyhire",
    "wellfound",
    "careerlift",
    "internshala",
    "instahyre",
  ]);
  const [query, setQuery] = useState("");
  const [sinceDate, setSinceDate] = useState("2026-06-01");
  const [maxTotal, setMaxTotal] = useState(0); // 0 = all available
  const [batchSize, setBatchSize] = useState(60);
  const [enrich, setEnrich] = useState(true);
  const [forceRefresh, setForceRefresh] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resultSummary, setResultSummary] = useState<{
    dispatched?: boolean;
    discovered: number;
    upserted: number;
    logs: string[];
  } | null>(null);

  if (!open) return null;

  const toggleItem = (
    list: string[],
    setList: (v: string[]) => void,
    item: string
  ) => {
    if (list.includes(item)) {
      if (list.length > 1) setList(list.filter((x) => x !== item));
    } else {
      setList([...list, item]);
    }
  };

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    setRunning(true);
    setError(null);
    setResultSummary(null);

    try {
      const res = await fetch("/api/scout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cities,
          sources,
          query,
          sinceDate,
          maxTotal,
          batchSize,
          enrich,
          forceRefresh,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || "Failed to execute scout run");
      }
      setResultSummary({
        dispatched: Boolean(data.dispatched),
        discovered: data.discovered ?? 0,
        upserted: data.upserted ?? 0,
        logs: data.logs ?? [],
      });
      onCompleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Scout run failed");
    } finally {
      setRunning(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/35 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-2xl rounded-xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Run Public Startup Research
            </h2>
            <p className="text-xs text-slate-500">
              Fetch Delhi NCR startups, funding announcements, websites, and public SWE intern/fresher openings.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={running}
            className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 disabled:opacity-50"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={handleRun} className="space-y-4 p-5 text-sm">
          {/* NCR Cities */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500">
              NCR Locations
            </label>
            <div className="mt-2 flex flex-wrap gap-2">
              {NCR_CITIES.map((city) => {
                const active = cities.includes(city);
                return (
                  <button
                    key={city}
                    type="button"
                    onClick={() => toggleItem(cities, setCities, city)}
                    className={`rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                      active
                        ? "border-blue-600 bg-blue-50 text-blue-700"
                        : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    {city}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Sources */}
          <div>
            <label className="block text-xs font-semibold uppercase tracking-wider text-slate-500">
              Public Sources
            </label>
            <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
              {SOURCES_CATALOG.map((src) => {
                const active = sources.includes(src.id);
                return (
                  <label
                    key={src.id}
                    className={`flex cursor-pointer items-center gap-2 rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
                      active
                        ? "border-blue-600 bg-blue-50/60 text-slate-900"
                        : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={active}
                      onChange={() => toggleItem(sources, setSources, src.id)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    {src.label}
                  </label>
                );
              })}
            </div>
          </div>

          {/* Query & Options */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-5">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-slate-600">
                Optional Topic / Sector / Company Keyword
              </label>
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="e.g. AI, fintech, EV, SaaS (leave empty for all)"
                className="mt-1 w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600">
                Since Date
              </label>
              <input
                type="date"
                value={sinceDate}
                onChange={(e) => setSinceDate(e.target.value)}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600">
                Discovery Scope
              </label>
              <select
                value={maxTotal}
                onChange={(e) => setMaxTotal(Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none"
              >
                <option value={0}>All available</option>
                <option value={40}>Quick sample (40)</option>
                <option value={100}>Sample (100)</option>
              </select>
            </div>

            <div>
              <label className="block text-xs font-medium text-slate-600">
                Batch Size
              </label>
              <select
                value={batchSize}
                onChange={(e) => setBatchSize(Number(e.target.value))}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none"
              >
                <option value={25}>25 / batch</option>
                <option value={60}>60 / batch</option>
                <option value={80}>80 / batch</option>
              </select>
            </div>
          </div>

          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={enrich}
                onChange={(e) => setEnrich(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              Crawl company websites & careers pages
            </label>
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={forceRefresh}
                onChange={(e) => setForceRefresh(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              Force re-check cached websites
            </label>
          </div>

          {error && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {error}
            </div>
          )}

          {resultSummary && (
            <div className="rounded-md border border-emerald-200 bg-emerald-50/70 p-3 text-xs text-emerald-900">
              <div className="font-semibold">
                {resultSummary.dispatched
                  ? "Cloud research workflow started on GitHub Actions!"
                  : `Completed: ${resultSummary.discovered} discovered, ${resultSummary.upserted} saved/updated in database.`}
              </div>
              {resultSummary.logs.length > 0 && (
                <pre className="mt-2 max-h-32 overflow-y-auto rounded bg-slate-900 p-2 font-mono text-[11px] text-slate-200">
                  {resultSummary.logs.join("\n")}
                </pre>
              )}
            </div>
          )}

          {!resultSummary && recentRuns.length > 0 && (
            <div className="rounded-md border border-slate-200 bg-slate-50 p-3">
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                <Terminal className="h-3.5 w-3.5" />
                Recent Collector Runs
              </div>
              <div className="mt-1.5 space-y-1 text-xs text-slate-600">
                {recentRuns.slice(0, 3).map((run) => (
                  <div key={run.id} className="flex items-center justify-between">
                    <span className="truncate">
                      {run.sources.join(", ")} {run.query ? `· "${run.query}"` : ""}
                    </span>
                    <span className="shrink-0 font-mono text-[11px] text-slate-500">
                      {run.status} ({run.itemsUpserted} saved)
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-3">
            <button
              type="button"
              onClick={onClose}
              disabled={running}
              className="rounded-md border border-slate-300 bg-white px-3.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
            >
              Close
            </button>
            <button
              type="submit"
              disabled={running}
              className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-60"
            >
              {running ? (
                <>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  Researching Public Sources...
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5" />
                  Fetch Live Data
                </>
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
