import { ensureDbConnected } from "../src/lib/prisma";
import { executeScoutRun } from "../src/lib/scout-runner";
import { NCR_CITIES } from "../src/lib/types";

export const LIVE_JOB_SOURCES = [
  "linkedin_jobs",
  "devsunite",
  "useastra",
  "unstop_jobs",
  "gullyhire",
  "wellfound",
  "careerlift",
  "internshala",
  "instahyre",
];

export async function runLiveJobsSync() {
  const cities = process.env.SCOUT_CITIES
    ? process.env.SCOUT_CITIES.split(",").map((s) => s.trim()).filter(Boolean)
    : [...NCR_CITIES];
  const query = process.env.SCOUT_QUERY ?? "";
  const sinceDate = process.env.SCOUT_SINCE_DATE ?? "2026-06-01";

  console.log(`[${new Date().toISOString()}] Syncing live NCR jobs...`, {
    cities,
    sources: LIVE_JOB_SOURCES,
    query,
  });

  await ensureDbConnected();

  const result = await executeScoutRun({
    cities,
    sources: LIVE_JOB_SOURCES,
    query,
    sinceDate,
    maxTotal: 0,
    batchSize: 80,
    enrich: false,
    forceRefresh: false,
  });

  console.log(`[${new Date().toISOString()}] Live jobs sync completed:`, {
    discovered: result.discovered,
    upserted: result.upserted,
  });
  return result;
}

if (require.main === module) {
  runLiveJobsSync().catch((err) => {
    console.error("Live jobs sync failed:", err);
    process.exit(1);
  });
}
