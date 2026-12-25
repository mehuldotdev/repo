import {
  classifyViableOutreachEmail,
  hasDeliverableMx,
  isEmailDeprecated,
  registerDeprecatedEmails,
} from "@/lib/email-filter";
import { prisma } from "@/lib/prisma";
import { isBigMncCompany, isEntryLevelOrInternSoftwareRole } from "@/lib/role-filter";

export const DEPRECATED_EMAIL_TAG = "deprecated_blocked_email";

/**
 * Loads all permanently deprecated emails from Neon DB (`matchReasons` contains
 * DEPRECATED_EMAIL_TAG) into the in-memory filter so they are blocked primarily
 * across discovery, queuing, sending, and follow-ups—even after IMAP lookback expires.
 */
export async function loadDeprecatedEmails(): Promise<Set<string>> {
  const rows = await prisma.outreachApplication.findMany({
    where: { matchReasons: { has: DEPRECATED_EMAIL_TAG } },
    select: { targetEmail: true },
  });
  const emails = rows
    .map((r) => r.targetEmail.trim().toLowerCase())
    .filter(Boolean);
  registerDeprecatedEmails(emails);
  return new Set(emails);
}

/**
 * Permanently deprecates emails that bounced or were blocked by mail servers:
 * 1) Registers them immediately in runtime filter (`classifyViableOutreachEmail` returns null).
 * 2) Tags matching DB rows with `DEPRECATED_EMAIL_TAG` (preserving sent history).
 * 3) Clears pending `followUpAt` and marks any `queued` match as `skipped`.
 */
export async function deprecateBlockedEmails(
  rawEmails: Iterable<string>
): Promise<{ deprecated: number; clearedFollowUps: number; skippedQueued: number }> {
  const normalized = [
    ...new Set(
      Array.from(rawEmails)
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.includes("@"))
    ),
  ];
  if (normalized.length === 0) {
    return { deprecated: 0, clearedFollowUps: 0, skippedQueued: 0 };
  }

  registerDeprecatedEmails(normalized);

  const cleared = await prisma.outreachApplication.updateMany({
    where: { targetEmail: { in: normalized }, followUpAt: { not: null } },
    data: { followUpAt: null },
  });
  const skipped = await prisma.outreachApplication.updateMany({
    where: { targetEmail: { in: normalized }, status: "queued" },
    data: { status: "skipped" },
  });

  // Tag untagged rows persistently so future runs remember them forever
  const toTag = await prisma.outreachApplication.findMany({
    where: {
      targetEmail: { in: normalized },
      NOT: { matchReasons: { has: DEPRECATED_EMAIL_TAG } },
    },
    select: { id: true, matchReasons: true },
  });
  for (const row of toTag) {
    await prisma.outreachApplication.update({
      where: { id: row.id },
      data: { matchReasons: [...row.matchReasons, DEPRECATED_EMAIL_TAG] },
    });
  }

  return {
    deprecated: toTag.length,
    clearedFollowUps: cleared.count,
    skippedQueued: skipped.count,
  };
}

/**
 * Proactively sweeps all `queued` applications BEFORE discovery/sending and
 * deprecates (marks `skipped`) any entry that is blocked, deprecated, belongs
 * to a big MNC, targets a non-eligible role, or fails live MX/null-MX checks.
 */
export async function sweepAndDeprecateInvalidQueued(): Promise<number> {
  const queued = await prisma.outreachApplication.findMany({
    where: { status: "queued" },
    select: { id: true, companyName: true, roleTitle: true, targetEmail: true, matchReasons: true },
  });
  let deprecatedCount = 0;
  for (const app of queued) {
    const emailBlocked =
      isEmailDeprecated(app.targetEmail) ||
      !classifyViableOutreachEmail(app.targetEmail) ||
      !(await hasDeliverableMx(app.targetEmail));
    const roleOrCompanyBlocked =
      isBigMncCompany(app.companyName) ||
      !isEntryLevelOrInternSoftwareRole(app.roleTitle, app.companyName);
    if (!emailBlocked && !roleOrCompanyBlocked) continue;

    const reasons =
      emailBlocked && !app.matchReasons.includes(DEPRECATED_EMAIL_TAG)
        ? [...app.matchReasons, DEPRECATED_EMAIL_TAG]
        : app.matchReasons;
    await prisma.outreachApplication.update({
      where: { id: app.id },
      data: { status: "skipped", followUpAt: null, matchReasons: reasons },
    });
    deprecatedCount += 1;
  }
  return deprecatedCount;
}
