import { ensureDbConnected } from "../src/lib/prisma";
import { executeScoutRun } from "../src/lib/scout-runner";
import { NCR_CITIES } from "../src/lib/types";

async function main() {
  const defaultSources = [
    "indianstartupnews",
    "startuptalky",
    "growthlist",
    "useastra",
    "linkedin_jobs",
    "unstop_jobs",
    "gullyhire",
    "wellfound",
    "careerlift",
    "internshala",
    "instahyre",
    "devsunite",
    "fundingwatcher",
    "mantis",
    "entrackr",
    "inc42",
    "yourstory",
    "economictimes",
    "livemint",
    "google_news",
  ];

  const cities = process.env.SCOUT_CITIES
    ? process.env.SCOUT_CITIES.split(",").map((s) => s.trim()).filter(Boolean)
    : [...NCR_CITIES];
  const sources = process.env.SCOUT_SOURCES
    ? process.env.SCOUT_SOURCES.split(",").map((s) => s.trim()).filter(Boolean)
    : defaultSources;
  const query = process.env.SCOUT_QUERY ?? "";
  const sinceDate = process.env.SCOUT_SINCE_DATE ?? "2026-06-01";
  const maxTotal = Number(process.env.SCOUT_MAX_TOTAL ?? "0") || 0;
  const batchSize = Number(process.env.SCOUT_BATCH_SIZE ?? "80") || 80;
  const enrich = process.env.SCOUT_ENRICH !== "false";
  const forceRefresh = process.env.SCOUT_FORCE_REFRESH === "true";

  console.log("Starting NCR Startup Scout ingestion...", {
    cities,
    sources,
    query,
    sinceDate,
    maxTotal,
    batchSize,
    enrich,
    forceRefresh,
  });

  await ensureDbConnected();

  const result = await executeScoutRun({
    cities,
    sources,
    query,
    sinceDate,
    maxTotal,
    batchSize,
    enrich,
    forceRefresh,
  });

  console.log("Ingestion completed:", {
    discovered: result.discovered,
    upserted: result.upserted,
    metrics: result.metrics,
  });
}

main().catch((err) => {
  console.error("Ingestion failed:", err);
  process.exit(1);
});
