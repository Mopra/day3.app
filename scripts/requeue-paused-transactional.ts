// npm run emails:requeue-paused [-- --apply] [-- --apply --force]
//
// One-off recovery for the AWS account pause of 2026-12-20. SES answered every
// SendEmail with a 400 `MessageRejected: Sending paused for this account. ...`,
// which mapSesError (src/email/ses.ts) did not yet read as a suspension, so the
// transactional handler marked those rows `failed` for good instead of holding
// them. Nothing left the building: SES refused each request before sending.
// This puts those rows back to `queued` and enqueues their job, so they go out
// once AWS lifts the pause.
//
// Dry run by default: it prints what it would re-queue and writes nothing. Pass
// --apply to do it.
//
// SAFE TO RUN TWICE
// -----------------
// `transactional_emails.status` is the source of truth. Each row is taken with
// one guarded UPDATE (`failed` with this exact error, back to `queued`), so a
// second run, or two runs at once, finds nothing left to take. The send itself
// still goes through the handler's own atomic `queued` to `sending` claim, so
// an extra job for the same row is a no-op and no email can be sent twice.
//
// Quota: failing the row released its reservation, so re-queueing reserves it
// again in the same transaction as the status flip. If the account has no room
// left (plan limit or new-account ramp) the row is left `failed` and reported.
//
// RUN IT AFTER THE PAUSE IS LIFTED
// --------------------------------
// --apply asks SES (GetAccount) and refuses while sending is still paused,
// because a re-queued row would only be held and the sweep gives up on a row
// 6 hours after it was created (TRANSACTIONAL_GIVE_UP_MS in src/queue/cron.ts).
// For the same reason a row older than 6 hours is in a race with the 15-minute
// sweep until the worker claims it, normally within seconds. --force skips the
// SES check.
//
// The job is enqueued on QUEUE_NAME over REDIS_URL, and both are printed before
// anything is written. .env.local points at the dev queue, so run --apply with
// the worker's environment (or QUEUE_NAME unset) or the production worker never
// sees the jobs. If an enqueue fails the row stays `queued` and the sweep picks
// it up on its next pass.
//
// Customers already received `email.failed` for these rows. After the re-send
// they receive `email.sent` for the same email id.
import { pathToFileURL } from "node:url";
import { GetAccountCommand, SESv2Client } from "@aws-sdk/client-sesv2";
import { and, asc, eq, gte, ilike, isNull, sql } from "drizzle-orm";
import { createDb, type Db } from "../src/db/client";
import { accounts, transactionalEmailRecipients, transactionalEmails } from "../src/db/schema";
import { ACCOUNT_PAUSED_MESSAGE } from "../src/email/ses";
import { nowIso } from "../src/lib/ids";
import { QUEUE_NAME, type JobQueue } from "../src/queue/messages";
import { reserveQuota } from "../src/services/quota";
import { SANDBOX_MONTHLY_ALLOWANCE } from "../src/services/sandbox";

// The first rejected send of the pause. Nothing before this can carry the error.
export const PAUSE_STARTED_AT = "2026-12-20T09:45:00.000Z";

// The stored error is `MessageRejected: <what SES said>` (finishTerminal in
// send-transactional.ts). Both halves are required so no other rejection, and
// no other failure that merely quotes the phrase, is ever re-sent.
function pausedFailure(since: string) {
  return and(
    eq(transactionalEmails.status, "failed"),
    gte(transactionalEmails.createdAt, since),
    ilike(transactionalEmails.error, "MessageRejected:%"),
    sql`${transactionalEmails.error} ~* ${ACCOUNT_PAUSED_MESSAGE.source}`,
    // A pruned row has no body left to send.
    isNull(transactionalEmails.bodyPrunedAt),
  );
}

export type PausedFailure = {
  id: string;
  accountId: string;
  accountName: string | null;
  recipients: number;
  subject: string;
  createdAt: string;
};

// Query: the rows the pause failed. Reads only.
export async function findPausedFailures(
  db: Db,
  since: string = PAUSE_STARTED_AT,
): Promise<PausedFailure[]> {
  const rows = await db
    .select({
      id: transactionalEmails.id,
      accountId: transactionalEmails.accountId,
      accountName: accounts.name,
      to: transactionalEmails.to,
      subject: transactionalEmails.subject,
      createdAt: transactionalEmails.createdAt,
    })
    .from(transactionalEmails)
    .leftJoin(accounts, eq(accounts.id, transactionalEmails.accountId))
    .where(pausedFailure(since))
    .orderBy(asc(transactionalEmails.createdAt));
  return rows.map(({ to, ...row }) => ({ ...row, recipients: to.length }));
}

export type RequeueOutcome = "requeued" | "already_taken" | "no_quota";

class NoQuota extends Error {}

// Command: take one row back to `queued` and reserve its quota again, both or
// neither. The guarded UPDATE is the claim: it re-checks status and error under
// the row lock, so a row another run already took (or that has since been sent)
// is left alone.
export async function requeuePausedFailure(
  db: Db,
  id: string,
  since: string = PAUSE_STARTED_AT,
): Promise<RequeueOutcome> {
  try {
    return await db.transaction(async (tx) => {
      const now = nowIso();
      const [row] = await tx
        .update(transactionalEmails)
        .set({ status: "queued", error: null, lockedAt: null, updatedAt: now })
        .where(and(eq(transactionalEmails.id, id), pausedFailure(since)))
        .returning({
          accountId: transactionalEmails.accountId,
          to: transactionalEmails.to,
          sandbox: transactionalEmails.sandbox,
        });
      if (!row) return "already_taken";
      // Rows the pause failed predate per-recipient delivery and have no
      // recipient rows; the worker creates them when it claims the email. If
      // one does have them, every recipient failed with the email's own error
      // (that is the only way the email-level error can be the provider's
      // text), so they go back to `queued` with it. Without this the worker
      // would find nobody waiting and settle the email as failed again.
      await tx
        .update(transactionalEmailRecipients)
        .set({ status: "queued", error: null, lockedAt: null, updatedAt: now })
        .where(
          and(
            eq(transactionalEmailRecipients.emailId, id),
            eq(transactionalEmailRecipients.accountId, row.accountId),
            eq(transactionalEmailRecipients.status, "failed"),
          ),
        );
      const granted = await reserveQuota(
        tx as unknown as Db,
        row.accountId,
        row.to.length,
        row.sandbox ? SANDBOX_MONTHLY_ALLOWANCE : undefined,
      );
      // Throwing rolls back the status flip and the partial reservation.
      if (granted < row.to.length) throw new NoQuota();
      return "requeued";
    });
  } catch (err) {
    if (err instanceof NoQuota) return "no_quota";
    throw err;
  }
}

export type RequeueSummary = { requeued: number; alreadyTaken: number; noQuota: number; enqueueFailed: number };

// Command: re-queue every listed row and enqueue its job after the commit.
export async function requeuePausedFailures(
  db: Db,
  queue: JobQueue,
  rows: Pick<PausedFailure, "id" | "accountId">[],
  since: string = PAUSE_STARTED_AT,
  log: (line: string) => void = () => {},
): Promise<RequeueSummary> {
  const summary: RequeueSummary = { requeued: 0, alreadyTaken: 0, noQuota: 0, enqueueFailed: 0 };
  for (const row of rows) {
    const outcome = await requeuePausedFailure(db, row.id, since);
    if (outcome === "already_taken") {
      summary.alreadyTaken++;
      log(`  skipped   ${row.id}: no longer a paused failure (taken by another run)`);
      continue;
    }
    if (outcome === "no_quota") {
      summary.noQuota++;
      log(`  LEFT      ${row.id}: account ${row.accountId} has no quota left for it, still failed`);
      continue;
    }
    summary.requeued++;
    try {
      await queue.send({ type: "send_transactional", emailId: row.id, accountId: row.accountId });
      log(`  requeued  ${row.id}`);
    } catch (err) {
      summary.enqueueFailed++;
      const reason = err instanceof Error ? err.message : String(err);
      log(`  requeued  ${row.id}, but the enqueue failed (${reason}); the sweep will enqueue it`);
    }
  }
  return summary;
}

// Query: is SES still refusing sends for the whole account?
async function sesStillPaused(): Promise<{ paused: boolean; detail: string }> {
  const client = new SESv2Client({ region: process.env.AWS_REGION, maxAttempts: 1 });
  const account = await client.send(new GetAccountCommand({}));
  const detail = `SendingEnabled=${account.SendingEnabled} EnforcementStatus=${account.EnforcementStatus}`;
  return {
    paused: account.SendingEnabled !== true || account.EnforcementStatus === "SHUTDOWN",
    detail,
  };
}

function redisHost(): string {
  try {
    return new URL(process.env.REDIS_URL ?? "").host;
  } catch {
    return "(REDIS_URL not set)";
  }
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const apply = process.argv.includes("--apply");
  const force = process.argv.includes("--force");
  const db = createDb();

  const rows = await findPausedFailures(db);
  console.log(
    `${rows.length} transactional email(s) failed by the SES account pause since ${PAUSE_STARTED_AT}:`,
  );
  const perAccount = new Map<string, number>();
  for (const row of rows) {
    const who = `${row.accountName ?? "(unknown account)"} [${row.accountId}]`;
    perAccount.set(who, (perAccount.get(who) ?? 0) + 1);
    console.log(
      `  ${row.id}  ${row.createdAt}  ${who}  ${row.recipients} recipient(s)  "${row.subject.slice(0, 60)}"`,
    );
  }
  for (const [who, count] of perAccount) console.log(`  ${count} for ${who}`);

  if (!apply) {
    console.log("\nDry run: nothing was written. Re-run with --apply once AWS has lifted the pause.");
    process.exit(0);
  }
  if (rows.length === 0) process.exit(0);

  if (!force) {
    let ses: { paused: boolean; detail: string };
    try {
      ses = await sesStillPaused();
    } catch (err) {
      console.error("Could not ask SES whether sending is back (pass --force to skip):", err);
      process.exit(1);
    }
    if (ses.paused) {
      console.error(`SES is still paused (${ses.detail}). Nothing was written.`);
      process.exit(1);
    }
    console.log(`\nSES is sending again (${ses.detail}).`);
  }

  console.log(`Enqueueing on queue "${QUEUE_NAME}" at Redis ${redisHost()}.`);
  // Imported here so a dry run never opens a Redis connection.
  const { getQueue } = await import("../src/queue/producer");
  const summary = await requeuePausedFailures(db, getQueue(), rows, PAUSE_STARTED_AT, console.log);
  console.log(
    `\nRe-queued ${summary.requeued}, skipped ${summary.alreadyTaken}, left failed for quota ${summary.noQuota}, enqueue failures ${summary.enqueueFailed}.`,
  );
  process.exit(summary.noQuota > 0 ? 2 : 0);
}

// Only when run as a script: the test imports the functions above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
