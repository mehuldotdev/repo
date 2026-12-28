import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { NCR_CITIES, SOURCES_CATALOG } from "@/lib/types";

interface CollectorFundingEvent {
  stage?: string | null;
  amount?: string | null;
  announcedAt?: string | null;
  investors?: string[];
  sourceUrl: string;
  sourceName?: string | null;
}

interface CollectorJob {
  title: string;
  roleType: string;
  classification?: string;
  location?: string | null;
  url?: string | null;
  sourceUrl: string;
  postedDate?: string | null;
}

interface CollectorStartup {
  name: string;
  normalizedName: string;
  domain?: string | null;
  cin?: string | null;
  website?: string | null;
  location: string;
  industry?: string | null;
  description?: string | null;
  founders?: string[];
  fundingStage?: string | null;
  fundingAmount?: string | null;
  fundingDate?: string | null;
  investors?: string[];
  careersUrl?: string | null;
  operatingStatus?: string;
  openings?: CollectorJob[];
  fundingEvents?: CollectorFundingEvent[];
  sourceUrls?: string[];
  fieldSources?: Record<
    string,
    { sourceUrl: string; sourceType: string; collectedAt: string }
  >;
  lastEnrichStatus?: string | null;
}

interface CollectorOutput {
  runStats: {
    cities: string[];
    sources: string[];
    query: string;
    batchSize: number;
    discovered: number;
  };
  metrics: Record<string, unknown>;
  logs: string[];
  startups: CollectorStartup[];
}

export interface ScoutParams {
  cities: string[];
  sources: string[];
  query: string;
  sinceDate?: string;
  maxTotal: number;
  batchSize: number;
  enrich: boolean;
  forceRefresh: boolean;
}

function getPythonExecutable(): string {
  if (process.env.COLLECTOR_PYTHON) {
    return process.env.COLLECTOR_PYTHON;
  }
  const segments = ["collector", ".venv", "bin", "python"];
  const venvPython = path.resolve(...segments);
  if (fs.existsSync(venvPython)) {
    return venvPython;
  }
  return "python3";
}

function runCollectorProcess(
  params: ScoutParams,
  skipWebsitesFile: string,
  outputFile: string
): Promise<CollectorOutput> {
  return new Promise((resolve, reject) => {
    const pythonExe = getPythonExecutable();
    const collectorDir = path.resolve("collector");
    const scriptPath = path.resolve("collector", "run.py");
    const args = [
      scriptPath,
      "--cities",
      params.cities.join(","),
      "--sources",
      params.sources.join(","),
      "--query",
      params.query,
      "--max-total",
      String(params.maxTotal),
      "--batch-size",
      String(params.batchSize),
      "--skip-websites-file",
      skipWebsitesFile,
      "--output-file",
      outputFile,
    ];
    if (params.sinceDate) {
      args.push("--since-date", params.sinceDate);
    }
    if (!params.enrich) {
      args.push("--no-enrich");
    }
    if (params.forceRefresh) {
      args.push("--force-refresh");
    }

    const child = spawn(/*turbopackIgnore: true*/ pythonExe, args, {
      cwd: collectorDir,
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });

    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Collector timed out after 480 seconds"));
    }, 480_000);

    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Collector exited with code ${code}: ${stderr.slice(0, 500)}`));
        return;
      }
      try {
        const raw = fs.readFileSync(outputFile, "utf-8");
        const parsed = JSON.parse(raw) as CollectorOutput;
        resolve(parsed);
      } catch (err) {
        reject(
          new Error(
            `Failed to read collector output: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  });
}

function uniqueStrings(items: (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const clean = item?.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      result.push(clean);
    }
  }
  return result;
}

function parseDate(raw?: string | null): Date | null {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

async function withNeonRetry<T>(fn: () => Promise<T>, retries = 3): Promise<T> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes("Can't reach database server") ||
        msg.includes("P1001") ||
        msg.includes("P1017") ||
        msg.includes("Connection") ||
        msg.includes("timeout");
      if (!isTransient || attempt === retries) {
        throw err;
      }
      try {
        await prisma.$disconnect();
      } catch {
        // ignore
      }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      try {
        await prisma.$connect();
      } catch {
        // ignore
      }
    }
  }
  throw new Error("Exhausted retries");
}

function mergeFieldSources(
  existingRaw: Prisma.JsonValue | null | undefined,
  incoming: Record<string, { sourceUrl: string; sourceType: string; collectedAt: string }> | undefined
): Record<string, { sourceUrl: string; sourceType: string; collectedAt: string }> {
  const merged: Record<string, { sourceUrl: string; sourceType: string; collectedAt: string }> =
    existingRaw && typeof existingRaw === "object" && !Array.isArray(existingRaw)
      ? { ...(existingRaw as Record<string, { sourceUrl: string; sourceType: string; collectedAt: string }>) }
      : {};

  for (const [k, v] of Object.entries(incoming ?? {})) {
    if (!v?.sourceUrl) continue;
    const prev = merged[k];
    if (prev && prev.sourceType === "official" && v.sourceType !== "official") {
      continue;
    }
    merged[k] = v;
  }
  return merged;
}

export async function executeScoutRun(rawParams: Partial<ScoutParams>) {
  const cities = (rawParams.cities ?? [...NCR_CITIES]).filter((c) =>
    (NCR_CITIES as readonly string[]).includes(c)
  );
  const effectiveCities = cities.length > 0 ? cities : [...NCR_CITIES];
  const defaultSources = SOURCES_CATALOG.map((s) => s.id);
  const sources =
    rawParams.sources && rawParams.sources.length > 0 ? rawParams.sources : defaultSources;
  const query = (rawParams.query ?? "").trim();
  const sinceDate = (rawParams.sinceDate ?? "2026-06-01").trim();
  const maxTotal = Math.max(rawParams.maxTotal ?? 0, 0); // 0 = no arbitrary total limit
  const batchSize = Math.min(Math.max(rawParams.batchSize ?? 60, 1), 80);
  const enrich = rawParams.enrich ?? true;
  const forceRefresh = rawParams.forceRefresh ?? false;

  const run = await prisma.scoutRun.create({
    data: {
      cities: effectiveCities,
      sources,
      query: query || null,
      status: "running",
    },
  });

  const tmpDir = os.tmpdir();
  const skipFile = path.join(tmpDir, `ncr_scout_skip_${run.id}.json`);
  const outFile = path.join(tmpDir, `ncr_scout_out_${run.id}.json`);

  try {
    // Cache websites enriched in the last 7 days so successive runs don't re-scrape unnecessarily
    const cacheCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    const cachedRows = forceRefresh
      ? []
      : await prisma.startup.findMany({
          where: { lastEnrichedAt: { gte: cacheCutoff } },
          select: { domain: true, normalizedName: true },
        });
    const skipList = uniqueStrings(
      cachedRows.flatMap((r) => [r.domain, r.normalizedName])
    );
    fs.writeFileSync(skipFile, JSON.stringify(skipList), "utf-8");

    const output = await runCollectorProcess(
      {
        cities: effectiveCities,
        sources,
        query,
        sinceDate,
        maxTotal,
        batchSize,
        enrich,
        forceRefresh,
      },
      skipFile,
      outFile
    );

    // Wake Neon serverless connection after long Python run and preload only matching startups
    // (avoids transferring the full Startup table on every run).
    const candidateNorms = uniqueStrings(output.startups.map((s) => s.normalizedName));
    const candidateDomains = uniqueStrings(output.startups.map((s) => s.domain));
    const candidateCins = uniqueStrings(output.startups.map((s) => s.cin));
    const lookupOr: Prisma.StartupWhereInput[] = [];
    if (candidateNorms.length > 0) lookupOr.push({ normalizedName: { in: candidateNorms } });
    if (candidateDomains.length > 0) lookupOr.push({ domain: { in: candidateDomains } });
    if (candidateCins.length > 0) lookupOr.push({ cin: { in: candidateCins } });
    const existingAll =
      lookupOr.length > 0
        ? await withNeonRetry(() => prisma.startup.findMany({ where: { OR: lookupOr } }))
        : [];
    const byNorm = new Map(existingAll.map((s) => [s.normalizedName, s]));
    const byDomain = new Map(
      existingAll.filter((s) => s.domain).map((s) => [s.domain as string, s])
    );
    const byCin = new Map(
      existingAll.filter((s) => s.cin).map((s) => [s.cin as string, s])
    );

    // Split into updates for existing records vs fast batched createMany for new records
    const toUpdate: Array<{ existing: (typeof existingAll)[number]; item: CollectorStartup }> = [];
    const toCreate: CollectorStartup[] = [];

    for (const item of output.startups) {
      if (!item.name || !item.normalizedName || !item.location) continue;
      const existing =
        byNorm.get(item.normalizedName) ||
        (item.domain ? byDomain.get(item.domain) : undefined) ||
        (item.cin ? byCin.get(item.cin) : undefined);

      if (existing) {
        toUpdate.push({ existing, item });
      } else {
        // Reserve normalizedName/domain/cin so duplicates inside output don't split
        byNorm.set(item.normalizedName, {} as (typeof existingAll)[number]);
        toCreate.push(item);
      }
    }

    let upserted = 0;
    const dbMerged = toUpdate.length;
    let failedWrites = 0;

    // 1. Fast batched createMany in batches of batchSize (<= 80) for new companies
    for (let i = 0; i < toCreate.length; i += batchSize) {
      const batch = toCreate.slice(i, i + batchSize);
      try {
        const createRes = await withNeonRetry(() =>
          prisma.startup.createMany({
            data: batch.map((item) => {
              const isEnriched = Boolean(
                item.lastEnrichStatus && item.lastEnrichStatus !== "no_website"
              );
              return {
                name: item.name,
                normalizedName: item.normalizedName,
                domain: item.domain ?? null,
                cin: item.cin ?? null,
                website: item.website ?? null,
                location: item.location,
                industry: item.industry ?? null,
                description: item.description ?? null,
                founders: uniqueStrings(item.founders ?? []),
                fundingStage: item.fundingStage ?? null,
                fundingAmount: item.fundingAmount ?? null,
                fundingDate: parseDate(item.fundingDate),
                investors: uniqueStrings(item.investors ?? []),
                careersUrl: item.careersUrl ?? null,
                operatingStatus: item.operatingStatus ?? "unknown",
                sourceUrls: uniqueStrings(item.sourceUrls ?? []),
                fieldSources: (item.fieldSources ?? {}) as Prisma.InputJsonValue,
                lastEnrichedAt: isEnriched ? new Date() : null,
                lastEnrichStatus: item.lastEnrichStatus ?? null,
              };
            }),
            skipDuplicates: true,
          })
        );
        upserted += createRes.count;

        // Attach child FundingEvent and JobOpening records for newly created startups
        const hasChildren = batch.some(
          (item) => (item.fundingEvents?.length ?? 0) > 0 || (item.openings?.length ?? 0) > 0
        );
        if (hasChildren) {
          const createdRows = await withNeonRetry(() =>
            prisma.startup.findMany({
              where: { normalizedName: { in: batch.map((b) => b.normalizedName) } },
              select: { id: true, normalizedName: true },
            })
          );
          const idByNorm = new Map(createdRows.map((r) => [r.normalizedName, r.id]));

          const fundingRows: Prisma.FundingEventCreateManyInput[] = [];
          const jobRows: Prisma.JobOpeningCreateManyInput[] = [];
          for (const item of batch) {
            const sid = idByNorm.get(item.normalizedName);
            if (!sid) continue;
            for (const ev of item.fundingEvents ?? []) {
              if (!ev.sourceUrl) continue;
              fundingRows.push({
                startupId: sid,
                stage: ev.stage ?? null,
                amount: ev.amount ?? null,
                announcedAt: parseDate(ev.announcedAt),
                investors: uniqueStrings(ev.investors ?? []),
                sourceUrl: ev.sourceUrl,
                sourceName: ev.sourceName ?? null,
              });
            }
            for (const job of item.openings ?? []) {
              if (!job.title || !job.roleType || !job.sourceUrl) continue;
              jobRows.push({
                startupId: sid,
                title: job.title.slice(0, 180),
                roleType: job.roleType,
                classification: job.classification ?? "verified_active",
                location: job.location ?? null,
                url: job.url ?? null,
                sourceUrl: job.sourceUrl,
                postedDate: parseDate(job.postedDate),
              });
            }
          }

          if (fundingRows.length > 0) {
            await withNeonRetry(() =>
              prisma.fundingEvent.createMany({ data: fundingRows, skipDuplicates: true })
            );
          }
          if (jobRows.length > 0) {
            await withNeonRetry(() =>
              prisma.jobOpening.createMany({ data: jobRows, skipDuplicates: true })
            );
          }
        }
      } catch {
        failedWrites += batch.length;
      }
    }

    // 2. Update & merge existing records in batches of batchSize (sub-chunks of 4)
    for (let i = 0; i < toUpdate.length; i += batchSize) {
      const batch = toUpdate.slice(i, i + batchSize);
      for (let j = 0; j < batch.length; j += 4) {
        const chunk = batch.slice(j, j + 4);
        await Promise.all(
          chunk.map(async ({ existing, item }) => {
            try {
              const parsedDate = parseDate(item.fundingDate);
              const isEnriched = Boolean(
                item.lastEnrichStatus && item.lastEnrichStatus !== "no_website"
              );
              const nextStatus =
                item.operatingStatus && item.operatingStatus !== "unknown"
                  ? item.operatingStatus
                  : (existing.operatingStatus ?? "unknown");

              const startupId = await withNeonRetry(async () => {
                const mergedSources = mergeFieldSources(existing.fieldSources, item.fieldSources);
                const preferIncomingDesc =
                  item.fieldSources?.description?.sourceType === "official" ||
                  !existing.description ||
                  (item.description && item.description.length > existing.description.length);

                const updated = await prisma.startup.update({
                  where: { id: existing.id },
                  data: {
                    domain: existing.domain ?? item.domain ?? null,
                    cin: existing.cin ?? item.cin ?? null,
                    website: existing.website ?? item.website ?? null,
                    location: existing.location || item.location,
                    industry: existing.industry ?? item.industry ?? null,
                    description: preferIncomingDesc
                      ? (item.description ?? existing.description ?? null)
                      : existing.description,
                    founders: uniqueStrings([...existing.founders, ...(item.founders ?? [])]),
                    fundingStage: item.fundingStage ?? existing.fundingStage ?? null,
                    fundingAmount: item.fundingAmount ?? existing.fundingAmount ?? null,
                    fundingDate: parsedDate ?? existing.fundingDate ?? null,
                    investors: uniqueStrings([...existing.investors, ...(item.investors ?? [])]),
                    careersUrl: item.careersUrl ?? existing.careersUrl ?? null,
                    operatingStatus: nextStatus,
                    sourceUrls: uniqueStrings([...existing.sourceUrls, ...(item.sourceUrls ?? [])]),
                    fieldSources: mergedSources as Prisma.InputJsonValue,
                    ...(isEnriched ? { lastEnrichedAt: new Date() } : {}),
                    lastEnrichStatus: item.lastEnrichStatus ?? existing.lastEnrichStatus ?? null,
                    lastVerifiedAt: new Date(),
                  },
                });
                return updated.id;
              });

              for (const ev of item.fundingEvents ?? []) {
                if (!ev.sourceUrl) continue;
                await prisma.fundingEvent.upsert({
                  where: {
                    startupId_sourceUrl: {
                      startupId,
                      sourceUrl: ev.sourceUrl,
                    },
                  },
                  update: {
                    stage: ev.stage ?? null,
                    amount: ev.amount ?? null,
                    announcedAt: parseDate(ev.announcedAt),
                    investors: uniqueStrings(ev.investors ?? []),
                    sourceName: ev.sourceName ?? null,
                  },
                  create: {
                    startupId,
                    stage: ev.stage ?? null,
                    amount: ev.amount ?? null,
                    announcedAt: parseDate(ev.announcedAt),
                    investors: uniqueStrings(ev.investors ?? []),
                    sourceUrl: ev.sourceUrl,
                    sourceName: ev.sourceName ?? null,
                  },
                });
              }

              for (const job of item.openings ?? []) {
                if (!job.title || !job.roleType || !job.sourceUrl) continue;
                await prisma.jobOpening.upsert({
                  where: {
                    startupId_title_roleType: {
                      startupId,
                      title: job.title.slice(0, 180),
                      roleType: job.roleType,
                    },
                  },
                  update: {
                    classification: job.classification ?? "verified_active",
                    location: job.location ?? null,
                    url: job.url ?? null,
                    sourceUrl: job.sourceUrl,
                    postedDate: parseDate(job.postedDate),
                  },
                  create: {
                    startupId,
                    title: job.title.slice(0, 180),
                    roleType: job.roleType,
                    classification: job.classification ?? "verified_active",
                    location: job.location ?? null,
                    url: job.url ?? null,
                    sourceUrl: job.sourceUrl,
                    postedDate: parseDate(job.postedDate),
                  },
                });
              }

              upserted += 1;
            } catch {
              failedWrites += 1;
            }
          })
        );
      }
    }

    const finalMetrics = {
      ...output.metrics,
      dbUpserted: upserted,
      dbExistingMerged: dbMerged,
      dbFailedWrites: failedWrites,
    };

    const finished = await withNeonRetry(() =>
      prisma.scoutRun.update({
        where: { id: run.id },
        data: {
          status: "completed",
          itemsDiscovered: output.startups.length,
          itemsUpserted: upserted,
          metrics: finalMetrics as Prisma.InputJsonValue,
          logs: output.logs.slice(-100).join("\n"),
          finishedAt: new Date(),
        },
      })
    );

    return {
      run: finished,
      discovered: output.startups.length,
      upserted,
      metrics: finalMetrics,
      logs: output.logs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const failed = await withNeonRetry(() =>
      prisma.scoutRun.update({
        where: { id: run.id },
        data: {
          status: "failed",
          errorSummary: msg.slice(0, 500),
          finishedAt: new Date(),
        },
      })
    ).catch(() => null);
    throw Object.assign(new Error(msg), { run: failed });
  } finally {
    for (const p of [skipFile, outFile]) {
      try {
        if (fs.existsSync(p)) fs.unlinkSync(p);
      } catch {
        // ignore cleanup errors
      }
    }
  }
}
