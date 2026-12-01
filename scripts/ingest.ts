import { executeScoutRun } from "../src/lib/scout-runner";
import { NCR_CITIES, SOURCES_CATALOG } from "../src/lib/types";

async function main() {
  const sources = SOURCES_CATALOG.map((s) => s.id).filter(
    (id) => id !== "startup_india" && id !== "vc_portfolios"
  );

  console.log("Starting scheduled NCR Startup Scout ingestion...");
  const result = await executeScoutRun({
    cities: [...NCR_CITIES],
    sources,
    query: "",
    maxTotal: 0,
    batchSize: 80,
    enrich: true,
    forceRefresh: false,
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
