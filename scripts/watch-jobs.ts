import { runLiveJobsSync } from "./ingest-jobs";

const intervalMinutes = Math.max(
  Number(process.env.JOB_WATCH_INTERVAL_MIN ?? "15") || 15,
  5
);
const intervalMs = intervalMinutes * 60 * 1000;

async function loop() {
  console.log(`Starting live jobs watcher (every ${intervalMinutes} minutes)...`);
  while (true) {
    try {
      await runLiveJobsSync();
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Sync error:`, err);
    }
    console.log(`Next live jobs sync in ${intervalMinutes} minutes...`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

loop();
