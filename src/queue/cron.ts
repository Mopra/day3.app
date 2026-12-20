import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, lt, or, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  accounts,
  automationEnrollments,
  campaignRecipients,
  campaigns,
  imports,
  jobLogs,
  sendingDomains,
  subscribers,
  transactionalEmails,
  webhookDeliveries,
  type Account,
} from "../db/schema";
import { campaignContentError, campaignSendGateError } from "../api/campaigns";
import { nowIso } from "../lib/ids";
import { DOMAIN_RECHECK_WINDOW_DAYS } from "../lib/domain";
import { logJob } from "../lib/job-log";
import { logger } from "../lib/logger";
import { identityRowFields, prepareOwnership } from "../services/domain-ownership";
import { sharedSandboxDomain } from "../services/shared-domain";
import { CONFIRMATION_RESEND_COOLDOWN_MS } from "../services/form-signup";
import { enforceAccountHealth } from "../services/health";
import { notifyAccount, notifyCampaignSent } from "../services/notifications";
import { withLockedCampaign } from "../services/campaign-write";
import { checkSendEligibility } from "../services/plans";
import { releaseReservation } from "../services/quota";
import { rampRemaining } from "../services/send-ramp";
import {
  getDomainIdentity,
  isIdentityNotFound,
  type DomainIdentityState,
} from "../services/ses-identity";
import { TRANSACTIONAL_BODY_RETENTION_DAYS } from "../services/transactional";
import { giveUpOnQueuedEmails, recoverStuckEmail } from "../services/transactional-recipients";
import { WEBHOOK_STUCK_LOCK_MS } from "../services/webhooks";
import type { SendBudget } from "../email/send-budget";
import { E_ACCOUNT_SUSPENDED } from "../email/ses";
import { FORM_CONFIRMATION_HELD } from "./handlers/send-form-confirmation";
import { laneCountFor, SEND_BATCH_SIZE, type JobQueue } from "./messages";

const STUCK_LOCK_MINUTES = 15;
const DOMAIN_RECHECK_MAX = 50; // bound SES calls per sweep
// The verified pass is a slow patrol rather than a poll: a domain that has been
// working for months only needs re-reading often enough that a regression is
// caught before it costs the customer a campaign.
const VERIFIED_RECHECK_MAX = 25; // bound SES calls per sweep
const VERIFIED_RECHECK_EVERY_HOURS = 6;
const SWEEP_PAGE = 100; // campaigns examined per sweep per stage (ordered oldest-first, so nothing starves)
// DOMAIN_RECHECK_WINDOW_DAYS: stop re-checking domains stale this long. Shared
// with the setup-guide UI (lib/domain) so both agree on when a domain has gone
// stale and needs a manual re-check.

// Recipients stuck in "sending" belong to a crashed batch (worker killed,
// dead-lettered after a long outage). Live batches refresh lockedAt mid-batch
// (see send-batch.ts refreshLocks), so a row this stale really is abandoned.
// What happens to it depends on `attempted_at`, which the send handlers stamp
// in a guarded write immediately before each provider call:
//
//   - attempted_at SET: the email may or may not have left. Re-sending could
//     duplicate, so the row becomes "failed", never "pending" again. A batch
//     sends serially, so at most ONE row per crashed lane is in this state.
//   - attempted_at NULL: the row was claimed but its send never started. It
//     provably never reached the provider, so it goes back to "pending" and the
//     reconcile stage re-fans the campaign out. Before the stamp existed, every
//     one of these was failed too, and a single worker crash cost up to
//     SEND_LANES × SEND_BATCH_SIZE recipients their email.
//
// Both groups release their quota reservation: a crashed batch never ran its
// flush, so the reservation for every claimed row is still held. Restored rows
// will be reserved again by the batch that re-claims them; failed rows never
// send. (The ≤1 attempted row per lane may actually have gone out, so the
// counter can under-count by that much per crash — far smaller than the
// over-count of a whole batch.)
export async function failStuckRecipients(
  db: Db,
): Promise<{ failed: number; restored: number }> {
  const cutoff = new Date(Date.now() - STUCK_LOCK_MINUTES * 60 * 1000).toISOString();
  const stale = and(eq(campaignRecipients.status, "sending"), lt(campaignRecipients.lockedAt, cutoff));

  const failed = await db
    .update(campaignRecipients)
    .set({
      status: "failed",
      error: "send attempt did not complete (stuck lock)",
      lockedAt: null,
      updatedAt: nowIso(),
    })
    .where(and(stale, isNotNull(campaignRecipients.attemptedAt)))
    .returning({ accountId: campaignRecipients.accountId });

  const restored = await db
    .update(campaignRecipients)
    .set({ status: "pending", lockedAt: null, attemptedAt: null, updatedAt: nowIso() })
    .where(and(stale, isNull(campaignRecipients.attemptedAt)))
    .returning({ accountId: campaignRecipients.accountId });

  const byAccount = new Map<string, number>();
  for (const row of [...failed, ...restored]) {
    byAccount.set(row.accountId, (byAccount.get(row.accountId) ?? 0) + 1);
  }
  for (const [accountId, count] of byAccount) {
    await releaseReservation(db, accountId, count);
  }
  return { failed: failed.length, restored: restored.length };
}

// Transactional emails need the same crash-recovery treatment as campaign
// recipients, with the same duplicate-safety rule, applied per recipient (each
// one is its own provider message): a recipient stuck in "sending" (worker
// crashed mid-send) may or may not have left, so it becomes "failed", never
// "queued" again. Recipients still "queued" provably never sent (the claim is
// what flips them out of queued), so an email that has any goes back to the
// queue and its job is re-enqueued (crash between recipients, dead-lettered
// retries, Redis data loss) up to a give-up window, after which what is still
// waiting fails and releases its quota reservation. An email with no recipient
// rows is in the old single-message format and is failed or released whole.
const TRANSACTIONAL_REQUEUE_MS = 15 * 60 * 1000; // healthy retries keep updatedAt fresher than this
const TRANSACTIONAL_GIVE_UP_MS = 6 * 60 * 60 * 1000; // a 6h-late transactional email is better failed loudly
// The one exception to the 6 hour rule: a row held because the provider has
// suspended the whole sending account. An AWS pause is lifted by a person at
// AWS and can outlast 6 hours, and the mail is provably unsent the whole time,
// so these rows wait up to 24 hours. Never longer: this path carries uptime
// alerts and confirmation links, which do harm when they arrive days late.
export const TRANSACTIONAL_SUSPENSION_GIVE_UP_MS = 24 * 60 * 60 * 1000;
// How recent the proof of a suspension hold must be. A held row is re-enqueued
// every sweep and each job dead-letters about 10.5 minutes later, so a live
// hold leaves a fresh dead letter every 15 to 30 minutes. Two hours of silence
// means the row is no longer being refused for that reason.
export const SUSPENSION_EVIDENCE_MS = 2 * 60 * 60 * 1000;
export const TRANSACTIONAL_GAVE_UP_ERROR =
  "send could not be completed (gave up after repeated retries)";
export const TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR =
  "send could not be completed (the email provider was unavailable for 24 hours)";

// SQL condition: this transactional row is currently held by a provider
// suspension. The handler returns such a row to `queued` without writing the
// reason on it, so the signal is the job's dead letter in job_logs: its error
// is the handler's last error (which carries E_ACCOUNT_SUSPENDED) and its
// payload is the queue message (which carries the email id). No schema change,
// and it already covers rows that were held before this shipped. A missing
// dead letter (the log is best effort) leaves the row on the 6 hour rule.
function heldBySuspension(nowMs: number) {
  const evidenceCutoff = new Date(nowMs - SUSPENSION_EVIDENCE_MS).toISOString();
  const emailIdPattern = '"emailId":"([^"]+)"';
  return sql`coalesce(${transactionalEmails.id} in (
    select substring(jl.payload_json from ${emailIdPattern})
    from job_logs jl
    where jl.job_type = 'send_transactional'
      and jl.status = 'dead_letter'
      and jl.created_at > ${evidenceCutoff}
      and position(${E_ACCOUNT_SUSPENDED} in jl.error) > 0
  ), false)`;
}
export async function sweepTransactionalEmails(
  db: Db,
  jobsQueue: JobQueue,
  now: Date,
): Promise<{ failed: number; requeued: number }> {
  const nowMs = now.getTime();

  // 1) Crashed mid-send. The recipient that was in flight is failed (it may
  // have reached the provider; never retry), and the email either carries on
  // with the recipients that were still waiting or is settled from the ones it
  // has. Few rows by nature, so one at a time.
  const lockCutoff = new Date(nowMs - STUCK_LOCK_MINUTES * 60 * 1000).toISOString();
  const stuck = await db
    .select({
      id: transactionalEmails.id,
      accountId: transactionalEmails.accountId,
      to: transactionalEmails.to,
    })
    .from(transactionalEmails)
    .where(
      and(eq(transactionalEmails.status, "sending"), lt(transactionalEmails.lockedAt, lockCutoff)),
    );
  // A stuck recipient's message may have left (crash after handoff), so like
  // the campaign sweep we release its reservation anyway: erring by one per
  // crash beats permanently inflating the counter.
  const byAccount = new Map<string, number>();
  const release = (accountId: string, count: number) =>
    byAccount.set(accountId, (byAccount.get(accountId) ?? 0) + count);
  let stuckFailed = 0;
  const resumed: Array<{ id: string; accountId: string }> = [];
  for (const email of stuck) {
    const recovered = await recoverStuckEmail(db, email, lockCutoff);
    release(email.accountId, recovered.released);
    if (recovered.outcome === "failed") stuckFailed++;
    if (recovered.outcome === "requeued") resumed.push({ id: email.id, accountId: email.accountId });
  }

  // 2) Queued too long overall → failed + reservation released (provably unsent).
  // Rows held by a provider suspension get the longer window and their own
  // reason; they go first so the 6 hour pass below only has to skip the ones
  // still inside it.
  const held = heldBySuspension(nowMs);
  const suspensionCutoff = new Date(nowMs - TRANSACTIONAL_SUSPENSION_GIVE_UP_MS).toISOString();
  const providerGivenUp = await db
    .update(transactionalEmails)
    .set({
      status: "failed",
      error: TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR,
      updatedAt: nowIso(),
    })
    .where(
      and(
        eq(transactionalEmails.status, "queued"),
        lt(transactionalEmails.createdAt, suspensionCutoff),
        held,
      ),
    )
    .returning({
      id: transactionalEmails.id,
      accountId: transactionalEmails.accountId,
      to: transactionalEmails.to,
    });
  const giveUpCutoff = new Date(nowMs - TRANSACTIONAL_GIVE_UP_MS).toISOString();
  const otherGivenUp = await db
    .update(transactionalEmails)
    .set({
      status: "failed",
      error: TRANSACTIONAL_GAVE_UP_ERROR,
      updatedAt: nowIso(),
    })
    .where(
      and(
        eq(transactionalEmails.status, "queued"),
        lt(transactionalEmails.createdAt, giveUpCutoff),
        sql`not ${held}`,
      ),
    )
    .returning({
      id: transactionalEmails.id,
      accountId: transactionalEmails.accountId,
      to: transactionalEmails.to,
    });
  const givenUp = [...providerGivenUp, ...otherGivenUp];

  // Given-up recipients provably never sent. Their rows are failed to match,
  // and an email that was already partly sent gets its status back from the
  // recipients that did go out.
  for (const [error, emails] of [
    [TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR, providerGivenUp],
    [TRANSACTIONAL_GAVE_UP_ERROR, otherGivenUp],
  ] as const) {
    for (const [accountId, count] of await giveUpOnQueuedEmails(db, emails, error)) {
      release(accountId, count);
    }
  }
  for (const [accountId, count] of byAccount) {
    if (count > 0) await releaseReservation(db, accountId, count);
  }

  // 3) Queued with no live job → re-enqueue (idempotent: the handler's claim
  // makes a duplicate job a no-op). Stamp updatedAt first so the next sweep
  // doesn't re-enqueue the same row while its fresh job waits its turn.
  const requeueCutoff = new Date(nowMs - TRANSACTIONAL_REQUEUE_MS).toISOString();
  const stale = await db
    .update(transactionalEmails)
    .set({ updatedAt: nowIso() })
    .where(
      and(eq(transactionalEmails.status, "queued"), lt(transactionalEmails.updatedAt, requeueCutoff)),
    )
    .returning({ id: transactionalEmails.id, accountId: transactionalEmails.accountId });
  // `resumed` are the crash survivors from stage 1: back in the queue with
  // recipients still waiting, enqueued now rather than a sweep later. Their
  // updatedAt was just stamped, so they are not in `stale` as well.
  for (const row of [...resumed, ...stale]) {
    try {
      await jobsQueue.send({ type: "send_transactional", emailId: row.id, accountId: row.accountId });
    } catch (err) {
      // Next sweep retries once the row goes stale again.
      console.error(`[cron] transactional re-enqueue failed for ${row.id}:`, err);
    }
  }

  return { failed: stuckFailed + givenUp.length, requeued: resumed.length + stale.length };
}

// Double opt-in confirmations held by the provider. The handler throws on a
// refused send and BullMQ gives up after 8 attempts (about 10.5 minutes), far
// shorter than an AWS account pause. Nothing else re-enqueues the job, so the
// visitor who was told to check their inbox would stay `pending` for good.
//
// Driven by the dead letter rather than by scanning subscribers: job_logs is
// indexed on (job_type, created_at) and holds no such rows on a normal day, so
// the sweep costs one small indexed read. A subscriber is retried when
//   - they are still `pending` and signed up within the last 48 hours,
//   - a dead letter with the handler's "held" error (provably unsent) is newer
//     than their last claim, so the job behind that claim is finished, and
//   - nothing has claimed a send for them inside the resend cooldown.
// The retry is itself a claim: a guarded UPDATE moves `confirmation_sent_at`
// past the dead letter, so one dead letter buys exactly one re-enqueue and a
// visitor resubmitting the form cannot race it. It does not spend the
// lifetime send count, because the earlier claim never produced an email.
// If the new job is refused too it dead-letters again and the next sweep
// retries, until the provider recovers or the 48 hours run out.
export const FORM_CONFIRMATION_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const FORM_CONFIRMATION_SWEEP_PAGE = 100;

type HeldConfirmation = { id: string; accountId: string; claimedAt: string | null };

// Query: pending subscribers whose latest confirmation job died on a provider
// hold. Oldest dead letter first, so a long hold cannot starve anyone.
async function findHeldConfirmations(db: Db, now: Date): Promise<HeldConfirmation[]> {
  const ageCutoff = new Date(now.getTime() - FORM_CONFIRMATION_MAX_AGE_MS).toISOString();
  const cooldownCutoff = new Date(now.getTime() - CONFIRMATION_RESEND_COOLDOWN_MS).toISOString();
  const subscriberIdPattern = '"subscriberId":"([^"]+)"';
  const dead = db
    .select({
      subscriberId: sql<string>`substring(${jobLogs.payloadJson} from ${subscriberIdPattern})`.as(
        "subscriber_id",
      ),
      diedAt: sql<string>`max(${jobLogs.createdAt})`.as("died_at"),
    })
    .from(jobLogs)
    .where(
      and(
        eq(jobLogs.jobType, "send_form_confirmation"),
        eq(jobLogs.status, "dead_letter"),
        gt(jobLogs.createdAt, ageCutoff),
        sql`starts_with(${jobLogs.error}, ${FORM_CONFIRMATION_HELD})`,
      ),
    )
    .groupBy(sql`1`)
    .as("dead");
  return db
    .select({
      id: subscribers.id,
      accountId: subscribers.accountId,
      claimedAt: subscribers.confirmationSentAt,
    })
    .from(dead)
    .innerJoin(subscribers, eq(subscribers.id, dead.subscriberId))
    .where(
      and(
        eq(subscribers.status, "pending"),
        isNotNull(subscribers.formId),
        gt(subscribers.createdAt, ageCutoff),
        lt(subscribers.confirmationSentAt, cooldownCutoff),
        lt(subscribers.confirmationSentAt, dead.diedAt),
      ),
    )
    .orderBy(asc(dead.diedAt))
    .limit(FORM_CONFIRMATION_SWEEP_PAGE);
}

// Command: claim the retry for each held confirmation and enqueue its job.
export async function sweepFormConfirmations(
  db: Db,
  jobsQueue: JobQueue,
  now: Date,
): Promise<number> {
  const held = await findHeldConfirmations(db, now);
  if (held.length === 0) return 0;

  const cooldownCutoff = new Date(now.getTime() - CONFIRMATION_RESEND_COOLDOWN_MS).toISOString();
  let requeued = 0;
  for (const row of held) {
    // The stamp must land after the dead letter, which was written on the
    // real clock, so it uses the real clock too (not the injected `now`).
    const stamp = nowIso();
    const claimed = await db
      .update(subscribers)
      .set({ confirmationSentAt: stamp, updatedAt: stamp })
      .where(
        and(
          eq(subscribers.id, row.id),
          eq(subscribers.accountId, row.accountId),
          eq(subscribers.status, "pending"),
          lt(subscribers.confirmationSentAt, cooldownCutoff),
        ),
      )
      .returning({ id: subscribers.id });
    if (claimed.length === 0) continue; // confirmed, or claimed by a resubmit, meanwhile
    try {
      await jobsQueue.send({
        type: "send_form_confirmation",
        subscriberId: row.id,
        accountId: row.accountId,
      });
      requeued += 1;
    } catch (err) {
      // No job exists, so hand the claim back: the dead letter is then newer
      // than the claim again and the next sweep retries.
      console.error(`[cron] form confirmation re-enqueue failed for ${row.id}:`, err);
      await db
        .update(subscribers)
        .set({ confirmationSentAt: row.claimedAt })
        .where(and(eq(subscribers.id, row.id), eq(subscribers.confirmationSentAt, stamp)));
    }
  }
  return requeued;
}

// Automation enrollments need two recoveries.
//
//   1. `sending` with a stale lock: the send job died (or dead-lettered, or was
//      lost with Redis) between claiming the enrollment and moving its cursor.
//      This is NOT the campaign rule. For a campaign recipient "failed" costs one
//      email; for an enrollment it would cost every remaining step of the
//      person's series, with no retry path and (under `once` re-entry) no way to
//      ever enroll them again. And unlike a campaign row, the enrollment does
//      not have to guess whether the email left: its own ledger row for the
//      current node says so. So the enrollment goes BACK TO `active`, due now,
//      and the send handler, which is idempotent on that ledger row, does the
//      right thing when it is re-dispatched: an absent or `pending` row is sent
//      (nothing ever went out), a terminal row (sent / failed / skipped) just
//      moves the cursor on (only the bookkeeping was lost). The one case left
//      alone is a ledger row still `sending` with a lock fresher than the cutoff:
//      failStuckRecipients ran earlier in this same sweep with the same cutoff
//      and did not touch it, so a job may genuinely be mid-send; the next sweep
//      sees it resolved. This is what makes PRODUCT.md's "a queue outage delays
//      a flow rather than losing anyone in it" true.
//   2. `active` and due for longer than a tick could plausibly miss: the
//      backstop for a lost advance job or a tick that ran out of budget. The
//      advance handler is a no-op unless the row is still due, so re-enqueueing
//      every sweep is harmless.
const AUTOMATION_BACKSTOP_MS = 5 * 60 * 1000;
const AUTOMATION_BACKSTOP_PAGE = 500;
export async function sweepAutomationEnrollments(
  db: Db,
  jobsQueue: JobQueue,
  now: Date,
): Promise<{ restored: number; deferred: number; requeued: number }> {
  const lockCutoff = new Date(now.getTime() - STUCK_LOCK_MINUTES * 60 * 1000).toISOString();
  const stuck = await db
    .select({
      id: automationEnrollments.id,
      accountId: automationEnrollments.accountId,
      currentNodeKey: automationEnrollments.currentNodeKey,
      visitCount: automationEnrollments.visitCount,
    })
    .from(automationEnrollments)
    .where(
      and(eq(automationEnrollments.status, "sending"), lt(automationEnrollments.lockedAt, lockCutoff)),
    );

  let restored = 0;
  let deferred = 0;
  if (stuck.length > 0) {
    // Ledger rows still mid-send for these enrollments' current nodes. The row
    // for the current node is keyed (enrollment, node, visit_no) with visit_no
    // either 0 or the current lap (see visitNoFor), so both are checked.
    const inFlight = await db
      .select({
        enrollmentId: campaignRecipients.automationEnrollmentId,
        nodeKey: campaignRecipients.automationNodeKey,
        visitNo: campaignRecipients.visitNo,
      })
      .from(campaignRecipients)
      .where(
        and(
          inArray(
            campaignRecipients.automationEnrollmentId,
            stuck.map((s) => s.id),
          ),
          eq(campaignRecipients.status, "sending"),
        ),
      );
    const busy = new Set<string>();
    for (const row of inFlight) {
      const enrollment = stuck.find((s) => s.id === row.enrollmentId);
      if (!enrollment || row.nodeKey !== enrollment.currentNodeKey) continue;
      if (row.visitNo === 0 || row.visitNo === enrollment.visitCount) busy.add(enrollment.id);
    }
    const toRestore = stuck.filter((s) => !busy.has(s.id));
    deferred = stuck.length - toRestore.length;

    if (toRestore.length > 0) {
      // Guarded on `sending`: a job that finished in the meantime already moved
      // the cursor and this must not undo it.
      const released = await db
        .update(automationEnrollments)
        .set({
          status: "active",
          nextRunAt: nowIso(),
          lockedAt: null,
          lastError: "send job did not complete (stuck lock); re-dispatched",
          updatedAt: nowIso(),
        })
        .where(
          and(
            inArray(
              automationEnrollments.id,
              toRestore.map((s) => s.id),
            ),
            eq(automationEnrollments.status, "sending"),
          ),
        )
        .returning({ id: automationEnrollments.id, accountId: automationEnrollments.accountId });
      restored = released.length;
      for (const row of released) {
        try {
          await jobsQueue.send({
            type: "advance_automation_enrollment",
            enrollmentId: row.id,
            accountId: row.accountId,
          });
        } catch (err) {
          // The row is active and due; the tick picks it up within a minute.
          console.error(`[cron] automation re-dispatch enqueue failed for ${row.id}:`, err);
        }
      }
    }
  }

  const dueCutoff = new Date(now.getTime() - AUTOMATION_BACKSTOP_MS).toISOString();
  const overdue = await db
    .select({ id: automationEnrollments.id, accountId: automationEnrollments.accountId })
    .from(automationEnrollments)
    .where(
      and(eq(automationEnrollments.status, "active"), lt(automationEnrollments.nextRunAt, dueCutoff)),
    )
    .orderBy(asc(automationEnrollments.nextRunAt))
    .limit(AUTOMATION_BACKSTOP_PAGE);
  let requeued = 0;
  for (const row of overdue) {
    try {
      await jobsQueue.send({
        type: "advance_automation_enrollment",
        enrollmentId: row.id,
        accountId: row.accountId,
      });
      requeued += 1;
    } catch (err) {
      // Next sweep (or the next tick) picks it up.
      console.error(`[cron] automation advance re-enqueue failed for ${row.id}:`, err);
    }
  }
  return { restored, deferred, requeued };
}

// Storage hygiene: transactional bodies are full HTML documents; after the
// retention window only the metadata row (status, recipients, timestamps)
// stays queryable. bodyPrunedAt lets the UI/API say "content expired" instead
// of implying the email was sent empty.
export async function pruneTransactionalBodies(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(
    now.getTime() - TRANSACTIONAL_BODY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const pruned = await db
    .update(transactionalEmails)
    .set({ htmlBody: null, textBody: null, bodyPrunedAt: nowIso(), updatedAt: nowIso() })
    .where(
      and(
        lt(transactionalEmails.createdAt, cutoff),
        isNull(transactionalEmails.bodyPrunedAt),
        // Never prune an email that hasn't reached a terminal state (a queued
        // row this old is the sweep's problem, not the pruner's).
        inArray(transactionalEmails.status, [
          "sent",
          "delivered",
          "bounced",
          "complained",
          "failed",
          "suppressed",
        ]),
      ),
    )
    .returning({ id: transactionalEmails.id });
  return pruned.length;
}

// job_logs is append-only and had no retention: every sweep writes a `cron` row,
// so it grows by ~96 rows/day forever whether or not anything happened. It backs
// two liveness reads (the /api/health cron staleness check and the dailyChecksDue
// marker), which only ever want the newest row per job_type, plus the admin
// overview's recent-failures list. Keeping ~30 days satisfies all three and keeps
// the table small enough that a mistuned query can't become an outage.
// Webhook deliveries examined per sweep. Ordered oldest-due-first so a backlog
// drains in order and nothing starves.
const WEBHOOK_SWEEP_PAGE = 200;

/**
 * Recovers outbound webhook deliveries the queue lost track of. Two cases, and
 * both are why webhook_deliveries is a Postgres outbox rather than "whatever is
 * in Redis":
 *
 *   1. `pending` with nextAttemptAt in the past — the enqueue never landed
 *      (Redis blip at emission, or the retry enqueue failed), so no job exists
 *      to run it. Emission is deliberately best-effort for this reason: the row
 *      is the durable part.
 *   2. `delivering` with a stale lock — a worker claimed the row and died
 *      mid-POST. Unlike a campaign send, this is safe to return to `pending`:
 *      the receiver is contractually idempotent on the event id (we send that
 *      header precisely so a redelivery is a no-op), and the alternative —
 *      dropping the event — is the failure this system exists to prevent.
 */
export async function sweepWebhookDeliveries(
  db: Db,
  queue: JobQueue,
  now: Date = new Date(),
): Promise<number> {
  const nowStr = now.toISOString();
  const lockCutoff = new Date(now.getTime() - WEBHOOK_STUCK_LOCK_MS).toISOString();

  // Reclaim stuck locks first so they're eligible for the due-scan below.
  await db
    .update(webhookDeliveries)
    .set({ status: "pending", lockedAt: null, nextAttemptAt: nowStr, updatedAt: nowStr })
    .where(
      and(
        eq(webhookDeliveries.status, "delivering"),
        lt(webhookDeliveries.lockedAt, lockCutoff),
      ),
    );

  const due = await db
    .select({ id: webhookDeliveries.id, accountId: webhookDeliveries.accountId })
    .from(webhookDeliveries)
    .where(
      and(
        eq(webhookDeliveries.status, "pending"),
        lte(webhookDeliveries.nextAttemptAt, nowStr),
      ),
    )
    .orderBy(asc(webhookDeliveries.nextAttemptAt))
    .limit(WEBHOOK_SWEEP_PAGE);

  for (const row of due) {
    // A duplicate enqueue is harmless — the handler's guarded claim means only
    // one of the two jobs does any work.
    await queue.send({ type: "deliver_webhook", deliveryId: row.id, accountId: row.accountId });
  }
  return due.length;
}

// Delivery rows are a debugging log, not a ledger anything depends on, and they
// accumulate at roughly (events × endpoints). Pruned on the same daily cadence
// as job_logs.
export const WEBHOOK_DELIVERY_RETENTION_DAYS = 30;

export async function pruneWebhookDeliveries(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(
    now.getTime() - WEBHOOK_DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const deleted = await db
    .delete(webhookDeliveries)
    .where(
      and(
        lt(webhookDeliveries.createdAt, cutoff),
        inArray(webhookDeliveries.status, ["succeeded", "failed"]),
      ),
    )
    .returning({ id: webhookDeliveries.id });
  return deleted.length;
}

// A provider import's API key is stored (encrypted) only while the job runs, and
// every terminal write clears it. This is the backstop for a job that never
// reached one (lost queue message, worker gone for a day): an import that has
// not moved for this long is failed and its key erased. A running import touches
// updated_at on every page, so a slow but live one is never caught.
export const IMPORT_CREDENTIAL_TTL_MS = 24 * 60 * 60 * 1000;

export async function expireImportCredentials(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(now.getTime() - IMPORT_CREDENTIAL_TTL_MS).toISOString();
  const expired = await db
    .update(imports)
    .set({
      sourceCredential: null,
      status: sql`CASE WHEN ${imports.status} IN ('pending', 'processing') THEN 'failed' ELSE ${imports.status} END`,
      error: sql`CASE WHEN ${imports.status} IN ('pending', 'processing') THEN ${"The import stopped before it finished. Start it again with your API key; contacts already imported are kept."} ELSE ${imports.error} END`,
      updatedAt: now.toISOString(),
    })
    .where(and(isNotNull(imports.sourceCredential), lt(imports.updatedAt, cutoff)))
    .returning({ id: imports.id });
  return expired.length;
}

export const JOB_LOG_RETENTION_DAYS = 30;

export async function pruneJobLogs(db: Db, now: Date): Promise<number> {
  const cutoff = new Date(
    now.getTime() - JOB_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  // Successful routine rows only. Failures and dead letters are the operator's
  // audit trail for lost work — those age out on their own far more slowly, and
  // deleting them would erase the record of a send that never happened.
  const pruned = await db
    .delete(jobLogs)
    .where(and(lt(jobLogs.createdAt, cutoff), inArray(jobLogs.status, ["completed", "skipped"])))
    .returning({ id: jobLogs.id });
  return pruned.length;
}

// Campaigns sitting in "sending" with no pending/in-flight recipients (e.g.
// after a stuck-lock sweep) are finished; ones with pending rows but no live
// batch get re-fanned-out. One poison campaign must not abort the loop for the
// rest — each iteration is isolated.
async function reconcileSendingCampaigns(db: Db, jobsQueue: JobQueue): Promise<void> {
  const sending = await db
    .select()
    .from(campaigns)
    .where(eq(campaigns.status, "sending"))
    .orderBy(asc(campaigns.updatedAt))
    .limit(SWEEP_PAGE);

  for (const campaign of sending) {
    try {
      const [{ pending }] = await db
        .select({ pending: sql<number>`count(*)`.as("pending") })
        .from(campaignRecipients)
        .where(
          and(
            eq(campaignRecipients.campaignId, campaign.id),
            eq(campaignRecipients.status, "pending"),
          ),
        );
      const [{ inFlight }] = await db
        .select({ inFlight: sql<number>`count(*)`.as("inFlight") })
        .from(campaignRecipients)
        .where(
          and(
            eq(campaignRecipients.campaignId, campaign.id),
            eq(campaignRecipients.status, "sending"),
          ),
        );

      if (Number(pending) > 0) {
        // Nudge ONLY when nothing is in flight. inFlight > 0 means live lanes
        // are draining (or a crash under 15 minutes old that failStuckRecipients
        // clears next sweep) — nudging a healthy campaign would add one
        // self-chaining lane per sweep and push aggregate throughput past the
        // SES rate SEND_LANES was tuned for. A genuinely stalled campaign
        // (dead-lettered lanes, lost follow-up enqueue) has inFlight = 0 and
        // gets restored to full lane width, not a single limping lane.
        if (Number(inFlight) === 0) {
          const lanes = laneCountFor(Number(pending));
          for (let lane = 0; lane < lanes; lane++) {
            await jobsQueue.send({
              type: "send_campaign_batch",
              campaignId: campaign.id,
              accountId: campaign.accountId,
              batchSize: SEND_BATCH_SIZE,
            });
          }
        }
      } else if (Number(inFlight) === 0) {
        const completed = await db
          .update(campaigns)
          .set({ status: "sent", sentAt: nowIso(), updatedAt: nowIso() })
          .where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "sending")))
          .returning({ id: campaigns.id });
        await enforceAccountHealth(db, campaign.accountId);
        // If this reconcile is the one that completed the send (the worker's last
        // batch didn't), it owns the "campaign sent" notification.
        if (completed.length > 0) {
          await notifyCampaignSent(db, campaign);
        }
      }
    } catch (err) {
      console.error(`[cron] reconcile failed for campaign ${campaign.id}:`, err);
    }
  }
}

// Auto-resume for pauses the system caused and can safely undo. Only the
// machine codes rate_limit / daily_limit / quota qualify — user pauses and the
// codes that need a human (account, config, suspended, error) are never
// touched. Resume claims the paused→sending transition atomically, then
// restores full lane width.
const RESUME_RATE_LIMIT_MS = 10 * 60 * 1000; // throttle: back off one sweep
const RESUME_DAILY_LIMIT_MS = 2 * 60 * 60 * 1000; // daily quota: try every ~2h until the window rolls
// Headroom a daily-limit pause must see before it is worth resuming. Resuming
// into a handful of free slots would send a few emails, hit the ceiling again,
// and re-notify the account. One batch's worth is the smallest resume that
// does real work.
const RESUME_MIN_BULK_HEADROOM = SEND_BATCH_SIZE;
export async function resumePausedCampaigns(
  db: Db,
  jobsQueue: JobQueue,
  now: Date,
  sendBudget?: SendBudget,
): Promise<number> {
  const candidates = await db
    .select()
    .from(campaigns)
    .where(
      and(
        eq(campaigns.status, "paused"),
        inArray(campaigns.pausedCode, ["rate_limit", "daily_limit", "quota"]),
        // A soft-deleted campaign never resumes, whatever paused it.
        isNull(campaigns.deletedAt),
      ),
    )
    .orderBy(asc(campaigns.updatedAt))
    .limit(SWEEP_PAGE);

  // Read once for the whole pass: the daily ceiling moves on the scale of hours,
  // and every candidate is asking the same question of the same shared budget.
  const budget = candidates.some((c) => c.pausedCode === "daily_limit")
    ? await sendBudget?.status()
    : undefined;

  let resumed = 0;
  for (const campaign of candidates) {
    try {
      const pausedAgoMs = now.getTime() - Date.parse(campaign.updatedAt);
      if (campaign.pausedCode === "rate_limit" && pausedAgoMs < RESUME_RATE_LIMIT_MS) continue;
      if (campaign.pausedCode === "daily_limit") {
        // When the budget can see the provider's ceiling it IS the resume
        // condition: capacity comes back gradually as old sends age out of the
        // rolling 24h window, so waiting a fixed two hours either strands the
        // campaign long after there was room or wakes it into a wall. Without a
        // budget (mock provider, unreadable quota) the blind cool-down stands.
        if (budget?.known) {
          if (budget.bulkHeadroom < RESUME_MIN_BULK_HEADROOM) continue;
        } else if (pausedAgoMs < RESUME_DAILY_LIMIT_MS) continue;
      }

      const account = await db.query.accounts.findFirst({
        where: eq(accounts.id, campaign.accountId),
      });
      if (!account) continue;
      // For quota pauses this is the actual resume condition (headroom is back
      // after a monthly reset or an upgrade); for the others it guards against
      // resuming into an account that got paused/past-due in the meantime.
      if (!checkSendEligibility(account).allowed) continue;
      // A quota pause can also be the new-account ramp, which the eligibility
      // check does not see. Resuming while today's ramp is spent re-pauses on
      // the first batch and re-notifies, every sweep until midnight UTC.
      if (campaign.pausedCode === "quota" && !campaign.sandbox && rampRemaining(account, now) === 0) continue;

      const claimed = await db
        .update(campaigns)
        .set({ status: "sending", pausedReason: null, pausedCode: null, updatedAt: nowIso() })
        .where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "paused")))
        .returning({ id: campaigns.id });
      if (claimed.length === 0) continue;

      const [{ pending }] = await db
        .select({ pending: sql<number>`count(*)`.as("pending") })
        .from(campaignRecipients)
        .where(
          and(
            eq(campaignRecipients.campaignId, campaign.id),
            eq(campaignRecipients.status, "pending"),
          ),
        );
      // pending = 0 → the reconcile stage completes it to "sent"; no lanes needed.
      const lanes = Number(pending) > 0 ? laneCountFor(Number(pending)) : 0;
      for (let lane = 0; lane < lanes; lane++) {
        await jobsQueue.send({
          type: "send_campaign_batch",
          campaignId: campaign.id,
          accountId: campaign.accountId,
          batchSize: SEND_BATCH_SIZE,
        });
      }
      resumed += 1;
    } catch (err) {
      console.error(`[cron] auto-resume failed for campaign ${campaign.id}:`, err);
    }
  }
  return resumed;
}

// The intermediate pipeline states (pending_review, approved,
// generating_recipients) are pure job-driven pass-throughs: if the driving job
// is lost — enqueue failed after the status flip, job dead-lettered after a
// minutes-long outage, Redis data loss — the campaign would sit there forever
// with the user believing it went out, and the submit route 409s a re-submit.
// Both downstream handlers are idempotent on status and dedupe-safe, so
// re-enqueueing after a staleness window is free.
//
// The window depends on the state. Review and the hand-off to recipient
// generation take seconds (the AI pass times out at 30 s), so a campaign still
// in pending_review / approved after 5 minutes has lost its job, and waiting
// half an hour left a customer's campaign visibly stuck long enough for someone
// to approve it by hand (2026-10-12). generating_recipients can legitimately run
// for minutes on a large audience, so it keeps the long window.
const PIPELINE_RESCUE_MS = 30 * 60 * 1000;
const PIPELINE_RESCUE_FAST_MS = 5 * 60 * 1000;
export async function rescueStuckPipelineCampaigns(
  db: Db,
  jobsQueue: JobQueue,
  now: Date,
): Promise<number> {
  const cutoff = new Date(now.getTime() - PIPELINE_RESCUE_MS).toISOString();
  const fastCutoff = new Date(now.getTime() - PIPELINE_RESCUE_FAST_MS).toISOString();
  const stuck = await db
    .select()
    .from(campaigns)
    .where(
      or(
        and(
          inArray(campaigns.status, ["pending_review", "approved"]),
          lt(campaigns.updatedAt, fastCutoff),
        ),
        and(eq(campaigns.status, "generating_recipients"), lt(campaigns.updatedAt, cutoff)),
      ),
    )
    .orderBy(asc(campaigns.updatedAt))
    .limit(SWEEP_PAGE);

  let rescued = 0;
  for (const campaign of stuck) {
    try {
      // Reset the staleness clock first so a queued-but-slow rescue job isn't
      // re-enqueued by every subsequent sweep while it waits.
      await db
        .update(campaigns)
        .set({ updatedAt: nowIso() })
        .where(eq(campaigns.id, campaign.id));
      await jobsQueue.send(
        campaign.status === "pending_review"
          ? { type: "review_campaign", campaignId: campaign.id, accountId: campaign.accountId }
          : {
              type: "generate_campaign_recipients",
              campaignId: campaign.id,
              accountId: campaign.accountId,
            },
      );
      await logJob(db, {
        jobType: "cron_rescue",
        entityType: "campaign",
        entityId: campaign.id,
        status: "completed",
        payload: { from: campaign.status },
      });
      rescued += 1;
    } catch (err) {
      console.error(`[cron] pipeline rescue failed for campaign ${campaign.id}:`, err);
    }
  }
  return rescued;
}

// What the locked step of a release decided, for the work that must wait until
// the transaction has committed (the notification, the enqueue).
type ReleaseOutcome =
  | { kind: "skipped" }
  | { kind: "released" }
  | { kind: "reverted"; gateError: string; account: Account | undefined; name: string };

// Scheduled campaigns whose time has come. Each is handed to the normal send
// pipeline exactly as the submit route would (status → pending_review, enqueue
// review_campaign), after re-checking the send gates — a domain may have lapsed
// or the audience emptied since scheduling. If a gate now fails, the campaign is
// returned to "draft" with a reason rather than silently dropped, so the user
// can see why it didn't go out. Granularity is the 15-minute sweep, so a send
// fires within ~15 minutes of its scheduled time. Ordered by scheduledAt so a
// burst of same-minute schedules releases oldest-first instead of arbitrarily.
export async function releaseDueCampaigns(
  db: Db,
  jobsQueue: JobQueue,
  now: Date,
): Promise<number> {
  const due = await db
    .select()
    .from(campaigns)
    .where(
      and(eq(campaigns.status, "scheduled"), lte(campaigns.scheduledAt, now.toISOString())),
    )
    .orderBy(asc(campaigns.scheduledAt))
    .limit(SWEEP_PAGE);

  let released = 0;
  for (const campaign of due) {
    try {
      // The `due` row above is only a pointer. The gates and the transition
      // run on one locked read of the campaign (withLockedCampaign), because
      // the public API may edit a scheduled campaign: an edit landing between
      // the gates and the claim would otherwise be released with a subject,
      // audience or sending domain no gate evaluated. With the lock held that
      // edit waits, then fails its own status condition. The lock also makes
      // the claim atomic, so a concurrent sweep can't double-enqueue.
      const outcome = await withLockedCampaign(
        db,
        campaign.accountId,
        campaign.id,
        async (tx, locked): Promise<ReleaseOutcome> => {
          // Someone else got here first (another sweep, an unschedule), or the
          // send was moved to a later time since the page was read.
          if (
            !locked ||
            locked.status !== "scheduled" ||
            !locked.scheduledAt ||
            new Date(locked.scheduledAt).getTime() > now.getTime()
          ) {
            return { kind: "skipped" };
          }

          // Account eligibility is re-checked here, not just the campaign-level
          // gates: this is the moment the send starts, and the plan/billing
          // state may have moved since scheduling. It also resolves the send
          // *mode*: an org that dropped to the free tier while its campaign sat
          // scheduled releases as a sandbox send rather than failing at the
          // first batch.
          const account = await tx.query.accounts.findFirst({
            where: eq(accounts.id, locked.accountId),
          });
          const eligibility = account ? checkSendEligibility(account) : null;
          const sandbox = eligibility?.allowed ? eligibility.sandbox : false;
          const gateError =
            !account
              ? "the account no longer exists"
              : !eligibility?.allowed
                ? eligibility?.reason ?? "sending is not available on this account"
                : (campaignContentError(locked) ??
                  (await campaignSendGateError(tx, locked.accountId, locked, { sandbox })));
          if (gateError) {
            await tx
              .update(campaigns)
              .set({
                status: "draft",
                scheduledAt: null,
                pausedReason: `Scheduled send didn't start: ${gateError}`,
                updatedAt: nowIso(),
              })
              .where(eq(campaigns.id, locked.id));
            return { kind: "reverted", gateError, account, name: locked.name };
          }

          await tx
            .update(campaigns)
            .set({ status: "pending_review", sandbox, scheduledAt: null, pausedReason: null, pausedCode: null, updatedAt: nowIso() })
            .where(eq(campaigns.id, locked.id));
          return { kind: "released" };
        },
      );

      if (outcome.kind === "skipped") continue;
      if (outcome.kind === "reverted") {
        // Tell the user: a scheduled send that silently reverts to draft is the
        // worst kind of surprise (they think it went out). Best-effort; the DB
        // change above is the source of truth. Sent after the transaction has
        // committed, and only by the sweep that made the transition.
        if (outcome.account) {
          await notifyAccount(db, outcome.account, {
            kind: "scheduled_send_failed",
            title: `Your scheduled send didn't go out: "${outcome.name}"`,
            body: `We couldn't start the scheduled send because: ${outcome.gateError} The campaign is back in your drafts. Fix that and send again when you're ready.`,
            ctaHref: `/campaigns/${campaign.id}`,
            ctaLabel: "Open the campaign",
          });
        }
        continue;
      }

      await jobsQueue.send({
        type: "review_campaign",
        campaignId: campaign.id,
        accountId: campaign.accountId,
      });
      released += 1;
    } catch (err) {
      // One broken campaign/account row must not block the other due releases;
      // a failure before the claim leaves it "scheduled" for the next sweep, and
      // one after it leaves it in pending_review for rescueStuckPipelineCampaigns.
      console.error(`[cron] release failed for campaign ${campaign.id}:`, err);
    }
  }
  return released;
}

// Pull the SES identity for a domain. Injected so the sweep is testable without
// AWS, and so a process without SES configured (no AWS_REGION) cleanly skips.
export type DomainIdentityFetcher = (domain: string) => Promise<DomainIdentityState>;

// The identity fields a re-check can move, and the row shape holding them. Both
// sweeps share these so "something changed" means the same thing in each, and so
// a field added to one write cannot be forgotten in the other.
//
// What gets written is always identityRowFields() (services/domain-ownership.ts),
// never the raw SES state: that function is what holds a row at pending while
// its ownership challenge is unanswered. "Moved" is judged on those fields for
// the same reason, or a challenged row SES calls verified would be rewritten on
// every sweep.
type IdentityRow = { verificationStatus: string; dkimStatus: string; mailFromStatus: string };

function identityMoved(row: IdentityRow, fields: IdentityRow): boolean {
  return (
    fields.verificationStatus !== row.verificationStatus ||
    fields.dkimStatus !== row.dkimStatus ||
    fields.mailFromStatus !== row.mailFromStatus
  );
}

// SES has no identity for this row's domain. That is not a transient error to
// log and retry: the identity was deleted (released, or removed by hand) and
// will never verify, so the row is downgraded to failed, the same terminal
// state a domain reaches when SES gives up on its DKIM records. The way back is
// to remove the domain and add it again, which issues fresh records.
//
// lastCheckedAt is stamped like on every other read, or the row would stay at
// the head of the least-recently-checked batch forever. Claimed on the status
// we read, so two sweeps cannot both announce it. Returns whether this call
// made the transition. provider_identity_id is cleared as the mark of "no
// identity behind this row", which the setup guide reads to stop offering a
// retry that cannot work.
//
// Never called straight from a sweep's loop: see identitiesGone() below.
async function markIdentityGone(
  db: Db,
  domain: { id: string; verificationStatus: string },
): Promise<boolean> {
  const now = nowIso();
  const claimed = await db
    .update(sendingDomains)
    .set({
      verificationStatus: "failed",
      dkimStatus: "failed",
      providerIdentityId: null,
      lastCheckedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(sendingDomains.id, domain.id),
        eq(sendingDomains.verificationStatus, domain.verificationStatus),
        // Belt and braces: both sweeps already exclude shared rows.
        eq(sendingDomains.shared, false),
      ),
    )
    .returning({ id: sendingDomains.id });
  return claimed.length > 0;
}

// One missing identity is a fact about that domain. Several in one run are far
// more likely a fact about US: a worker pointed at the wrong region or the wrong
// AWS account gets NotFound for every row, and would otherwise mark every
// verified domain failed and email each customer about it. So a sweep collects
// its NotFound rows and decides once, at the end. Above the limit it writes
// nothing for any of them (not even last_checked_at), notifies nobody, and logs
// one error for the operator.
export const IDENTITY_GONE_MAX_PER_SWEEP = 2;

function identitiesGone<T extends { domain: string }>(sweep: string, gone: T[]): T[] {
  if (gone.length <= IDENTITY_GONE_MAX_PER_SWEEP) return gone;
  logger.error(
    "domain sweep: SES has no identity for several rows in one run, so none were downgraded. " +
      "Suspect a wrong AWS region or account in this worker",
    { sweep, count: gone.length, sample: gone.slice(0, 5).map((d) => d.domain) },
  );
  return [];
}

// The shared sandbox identity is watched here, for the OPERATOR, and nowhere
// else. No tenant row is touched and no tenant is told: they cannot fix it. But
// it must not go unnoticed either, so when SES has no identity for the shared
// domain, or does not call it verified, the error sink is paged
// (logger.reportError, the same channel dead-lettered jobs and 500s use; see
// docs/health-monitoring.md). At most once per SHARED_IDENTITY_ALERT_EVERY_HOURS,
// kept in job_logs so a worker restart does not reset it. Returns whether an
// alert was raised.
export const SHARED_IDENTITY_ALERT = "shared sandbox SES identity is not verified";
const SHARED_IDENTITY_ALERT_EVERY_HOURS = 6;

export async function checkSharedIdentity(
  db: Db,
  fetchIdentity: DomainIdentityFetcher | null,
): Promise<boolean> {
  const domain = sharedSandboxDomain();
  if (!domain || !fetchIdentity) return false;

  let problem: string | null = null;
  try {
    const state = await fetchIdentity(domain);
    if (!state.verified) problem = `not verified (dkim ${state.dkimStatus})`;
  } catch (err) {
    // Only a definite answer pages. A throttle or a network blip is not news.
    if (!isIdentityNotFound(err)) throw err;
    problem = "identity not found";
  }
  if (!problem) return false;

  const since = new Date(Date.now() - SHARED_IDENTITY_ALERT_EVERY_HOURS * 3600_000).toISOString();
  const [recent] = await db
    .select({ id: jobLogs.id })
    .from(jobLogs)
    .where(and(eq(jobLogs.jobType, "shared_identity_alert"), gt(jobLogs.createdAt, since)))
    .limit(1);
  if (recent) return false;

  await logJob(db, {
    jobType: "shared_identity_alert",
    status: "failed",
    error: problem,
    payload: { domain },
  });
  await logger.reportError(SHARED_IDENTITY_ALERT, new Error(`${domain}: ${problem}`), {
    domain,
    problem,
  });
  return true;
}

// Sync domains still waiting on SES verification into our DB, so a domain
// verifies even if the user closed the setup page (the send gate reads
// verificationStatus). SES verifies in the background regardless; this is the
// safety net for the client-side poll. Bounded per run, skips long-stale
// pending domains, and only writes when something actually changed.
export async function recheckPendingDomains(
  db: Db,
  fetchIdentity: DomainIdentityFetcher | null,
): Promise<number> {
  if (!fetchIdentity) return 0; // SES not configured in this process

  const cutoff = new Date(
    Date.now() - DOMAIN_RECHECK_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  const pending = await db
    .select()
    .from(sendingDomains)
    .where(
      and(
        eq(sendingDomains.verificationStatus, "pending"),
        eq(sendingDomains.provider, "ses"),
        // The shared sandbox row is never ours to re-read per tenant.
        eq(sendingDomains.shared, false),
        isNotNull(sendingDomains.dnsRecordsJson),
        gt(sendingDomains.updatedAt, cutoff),
      ),
    )
    // Least-recently-checked first, never-checked rows leading. Once there are
    // more pending domains than one sweep can read, the batch rotates instead of
    // re-reading the same DOMAIN_RECHECK_MAX rows forever and starving the tail.
    .orderBy(sql`${sendingDomains.lastCheckedAt} asc nulls first`)
    .limit(DOMAIN_RECHECK_MAX);

  // One account can have several domains verify in the same sweep; read each
  // account once (same pattern as the verified sweep below).
  const accountCache = new Map<string, Account | undefined>();
  const accountFor = async (accountId: string): Promise<Account | undefined> => {
    if (!accountCache.has(accountId)) {
      accountCache.set(
        accountId,
        await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) }),
      );
    }
    return accountCache.get(accountId);
  };

  let verified = 0;
  const gone: typeof pending = [];
  for (const domain of pending) {
    try {
      const state = await fetchIdentity(domain.domain);
      // Ownership is settled BEFORE any status is mapped. A token-less row that
      // has sat unverified past its grace period gets its challenge here (the
      // DKIM tokens are deterministic, so the real owner republishing them
      // later must not verify somebody else's stale row), and a row with a
      // pending challenge gets its TXT looked up, so it verifies in the
      // background like any other domain once everything is published.
      const owned = await prepareOwnership(db, domain);
      const fields = identityRowFields(owned, state);
      const now = nowIso();
      // Persist on any meaningful change: verification/DKIM (the gate) or the
      // optional Return-Path (mailFromStatus), so the setup guide reflects the
      // latest SES state even when only deliverability moved. A challenge that
      // was just answered counts too: the record list no longer carries it.
      if (identityMoved(domain, fields) || owned !== domain) {
        // Claim the transition on the status we read, exactly as the verified
        // sweep does. The notification below is the user-visible half of this
        // write: a concurrent sweep that already applied the same move must not
        // announce it twice, and a later sweep that finds the domain still
        // verified must not announce it at all.
        const claimed = await db
          .update(sendingDomains)
          .set({ ...fields, lastCheckedAt: now, updatedAt: now })
          .where(
            and(
              eq(sendingDomains.id, domain.id),
              eq(sendingDomains.verificationStatus, domain.verificationStatus),
              eq(sendingDomains.shared, false),
            ),
          )
          .returning({ id: sendingDomains.id });
        if (claimed.length === 0) continue;

        if (fields.verificationStatus === "verified") {
          verified += 1;
          // The whole promise of the setup guide's background re-check is that
          // you can paste the records and walk away. Nothing kept that promise
          // before this: the user had to sit on the page, or guess and come back.
          const account = await accountFor(domain.accountId);
          if (account) {
            await notifyAccount(db, account, {
              kind: "domain_verified",
              domain,
              title: `${domain.domain} is verified`,
              body:
                "Your DNS records checked out, so email can now go out from this domain. " +
                "Pick it as your From address on a campaign and you are ready to send.",
              ctaHref: `/domains/${domain.id}`,
              ctaLabel: "See the domain",
            });
          }
        }
      } else {
        // Nothing moved, but the read still happened. Stamp it so the ordering
        // above advances to the rows queued behind this one.
        await db
          .update(sendingDomains)
          .set({ lastCheckedAt: now })
          .where(eq(sendingDomains.id, domain.id));
      }
    } catch (err) {
      if (isIdentityNotFound(err)) {
        gone.push(domain);
        continue;
      }
      // One bad domain must not abort the sweep.
      console.error(`[cron] domain re-check failed for ${domain.domain}:`, err);
    }
  }
  // Nothing to announce for these: the domain never worked, and the setup page
  // now shows it as failed.
  for (const domain of identitiesGone("pending", gone)) {
    await markIdentityGone(db, domain).catch((inner) =>
      console.error(`[cron] domain downgrade failed for ${domain.domain}:`, inner),
    );
  }
  return verified;
}

// Re-check domains SES has ALREADY verified.
//
// recheckPendingDomains only ever looks at rows still waiting to verify, so
// until this pass existed nothing read a domain again once it went green. SES
// withdraws verification when the DKIM CNAMEs stop resolving, and revokes the
// custom Return-Path when its MX disappears: a DNS host migration, a zone
// tidy-up, an expired registration. Both regressions are silent. Losing the
// Return-Path keeps mail flowing but drops SES back to a shared amazonses.com
// return address (BehaviorOnMxFailure=USE_DEFAULT_VALUE), costing SPF alignment
// and inbox placement; losing DKIM stops mail from that domain outright. The
// first thing a customer would otherwise notice is a campaign that failed.
//
// AWS does report both, as account-wide Health events, but those land with the
// operator of the AWS account and carry no tenant, so the identity's own SES
// state is the signal we act on.
//
// A patrol, not a poll: rows read within VERIFIED_RECHECK_EVERY_HOURS are
// skipped and the rest taken least-recently-checked first, so the pass costs
// nothing once every domain is current, and a regression surfaces within roughly
// the recheck interval.
export async function recheckVerifiedDomains(
  db: Db,
  fetchIdentity: DomainIdentityFetcher | null,
): Promise<number> {
  if (!fetchIdentity) return 0; // SES not configured in this process

  const due = new Date(Date.now() - VERIFIED_RECHECK_EVERY_HOURS * 3600_000).toISOString();
  const rows = await db
    .select()
    .from(sendingDomains)
    .where(
      and(
        eq(sendingDomains.verificationStatus, "verified"),
        eq(sendingDomains.provider, "ses"),
        // An admin override exists precisely because SES is not the truth for
        // that row (testing, a manual rescue), so polling it would only produce
        // noise and a notification nobody can act on.
        eq(sendingDomains.adminOverrideVerified, false),
        // The shared sandbox row is one Day3-owned identity behind a row on
        // every account. If it ever regressed, a per-tenant patrol would
        // downgrade thousands of rows and tell every tenant to fix DNS they do
        // not have. Its health is the operator's to watch.
        eq(sendingDomains.shared, false),
        // A banned row may have had its SES identity deleted on purpose. A
        // missing identity downgrades the row and notifies its account (see
        // markIdentityGone), which is not what we want to send someone we
        // banned.
        isNull(sendingDomains.blockedAt),
        or(isNull(sendingDomains.lastCheckedAt), lt(sendingDomains.lastCheckedAt, due)),
      ),
    )
    .orderBy(sql`${sendingDomains.lastCheckedAt} asc nulls first`)
    .limit(VERIFIED_RECHECK_MAX);

  // One lookup per account rather than per domain: an account with several
  // domains regressing at once (one DNS zone going away takes them all) would
  // otherwise re-read the same account row for each.
  const accountCache = new Map<string, Account | undefined>();
  const accountFor = async (accountId: string): Promise<Account | undefined> => {
    if (!accountCache.has(accountId)) {
      accountCache.set(
        accountId,
        await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) }),
      );
    }
    return accountCache.get(accountId);
  };

  let regressions = 0;
  const gone: typeof rows = [];
  for (const domain of rows) {
    try {
      const state = await fetchIdentity(domain.domain);
      const fields = identityRowFields(domain, state);
      const now = nowIso();

      if (!identityMoved(domain, fields)) {
        await db
          .update(sendingDomains)
          .set({ lastCheckedAt: now })
          .where(eq(sendingDomains.id, domain.id));
        continue;
      }

      // Claim the transition on the values we read. The notification below is
      // the user-visible half of this write, so a concurrent sweep that already
      // applied the same regression must not raise it a second time.
      const claimed = await db
        .update(sendingDomains)
        .set({ ...fields, lastCheckedAt: now, updatedAt: now })
        .where(
          and(
            eq(sendingDomains.id, domain.id),
            eq(sendingDomains.verificationStatus, domain.verificationStatus),
            eq(sendingDomains.mailFromStatus, domain.mailFromStatus),
            eq(sendingDomains.shared, false),
          ),
        )
        .returning({ id: sendingDomains.id });
      if (claimed.length === 0) continue;

      const lostVerification = fields.verificationStatus !== "verified";
      // Only a Return-Path that WAS live can be lost. A domain that never
      // published the MX is not regressing, it just never finished the optional
      // step, and the setup guide already says so in place.
      const lostReturnPath =
        !lostVerification &&
        domain.mailFromStatus === "success" &&
        state.mailFromStatus !== "success";
      // Neither: DKIM detail moved while the domain stayed verified, or the
      // Return-Path came up. Recorded above, nothing to tell anyone.
      if (!lostVerification && !lostReturnPath) continue;
      regressions += 1;

      const account = await accountFor(domain.accountId);
      if (!account) continue;
      // Deliberately not throttled per kind: the claimed transition above is
      // already the exactly-once guard, and a throttle would silently swallow a
      // second domain breaking in the same window, which is the case that most
      // needs saying.
      await notifyAccount(
        db,
        account,
        lostVerification
          ? {
              kind: "domain_verification_lost",
              domain,
              title: `Sending from ${domain.domain} has stopped working`,
              body:
                "Amazon no longer verifies this domain, which almost always means its DKIM records were changed or removed at your DNS host. " +
                "Email from this address will fail until they are back in place.",
              ctaHref: `/domains/${domain.id}`,
              ctaLabel: "Check the DNS records",
            }
          : {
              kind: "domain_return_path_lost",
              domain,
              title: `${domain.domain} lost its Return-Path record`,
              body:
                `Your email still goes out, but the MX record for ${domain.mailFromDomain ?? `send.${domain.domain}`} stopped answering, ` +
                "so bounces fall back to a shared Amazon address. That weakens SPF alignment and can push your mail to spam.",
              ctaHref: `/domains/${domain.id}`,
              ctaLabel: "Check the DNS records",
            },
      );
    } catch (err) {
      if (isIdentityNotFound(err)) {
        gone.push(domain);
        continue;
      }
      // One bad domain must not abort the sweep.
      console.error(`[cron] verified domain re-check failed for ${domain.domain}:`, err);
    }
  }
  for (const domain of identitiesGone("verified", gone)) {
    try {
      if (!(await markIdentityGone(db, domain))) continue;
      regressions += 1;
      const account = await accountFor(domain.accountId);
      if (!account) continue;
      await notifyAccount(db, account, {
        kind: "domain_verification_lost",
        domain,
        title: `Sending from ${domain.domain} has stopped working`,
        body:
          "This domain is no longer registered with our email provider, so email from this address will fail. " +
          "Remove the domain and add it again, then check that the DNS records it lists are in place at your DNS host.",
        ctaHref: `/domains/${domain.id}`,
        ctaLabel: "See the domain",
      });
    } catch (inner) {
      console.error(`[cron] verified domain downgrade failed for ${domain.domain}:`, inner);
    }
  }
  return regressions;
}

async function dailyHealthChecks(db: Db): Promise<void> {
  const rows = await db
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.riskStatus, "normal"));
  for (const row of rows) {
    await enforceAccountHealth(db, row.id);
  }
}

// The daily branch is gated by a last-run marker (a `cron_daily` job_logs row)
// instead of a wall-clock window: a fixed 03:00–03:15 window silently skips the
// whole day whenever the worker happens to be down or the sweep job is delayed
// past the window — a marker self-heals on the very next sweep.
const DAILY_EVERY_MS = 20 * 60 * 60 * 1000;
async function dailyChecksDue(db: Db, now: Date): Promise<boolean> {
  const [last] = await db
    .select({ createdAt: jobLogs.createdAt })
    .from(jobLogs)
    .where(eq(jobLogs.jobType, "cron_daily"))
    .orderBy(desc(jobLogs.createdAt))
    .limit(1);
  if (!last) return true;
  return now.getTime() - Date.parse(last.createdAt) > DAILY_EVERY_MS;
}

// Fallback usage reset. The Clerk `subscriptionItem.active` webhook is the
// primary period source (it zeroes usage and advances the marker when a new
// period starts — see applySubscriptionEvent); this cron only catches accounts
// whose period elapsed without a webhook arriving. It runs on EVERY sweep: the
// WHERE below already makes it a no-op for accounts whose period hasn't ended,
// and the marker push-forward prevents double resets — gating it to a calendar
// window (the old behavior: day 1, 03:00–03:15 UTC) meant one missed window
// blocked a webhook-less account's sending for up to a month.
//
// To stay billing-correct it resets ONLY accounts whose current period has
// already ended (currentPeriodEnd in the past, or null for accounts that never
// received a billing webhook), never the whole table. After resetting it pushes
// the marker forward by a nominal period so the same elapsed period can't be
// reset twice — the next webhook overwrites it with the exact boundary.
const FALLBACK_PERIOD_DAYS = 31;
export async function resetMonthlyUsage(db: Db, now: Date = new Date()): Promise<number> {
  const nowMs = now.getTime();
  const nextEnd = new Date(nowMs + FALLBACK_PERIOD_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const reset = await db
    .update(accounts)
    .set({
      monthlyEmailSentCount: 0,
      currentPeriodStart: now.toISOString(),
      currentPeriodEnd: nextEnd,
      updatedAt: nowIso(),
    })
    .where(
      or(
        isNull(accounts.currentPeriodEnd),
        lt(accounts.currentPeriodEnd, now.toISOString()),
      ),
    )
    .returning({ id: accounts.id });
  return reset.length;
}

// `sendBudget` is optional because only the worker has one (it owns the Redis
// connection and the provider): without it the sweep keeps its old time-based
// behaviour rather than losing a stage.
export type CronDeps = { db: Db; queue: JobQueue; sendBudget?: SendBudget };

// The 15-minute sweep, formerly the Worker `scheduled` handler. Driven by a
// BullMQ repeatable job (worker/index.ts); `now` is injected so the time-based
// branches stay testable.
//
// Stages run isolated: one failing stage (a poison campaign row, a flaky
// dependency) must not silently disable the rest of the maintenance surface.
// Errors are collected, logged to job_logs (queryable), and re-thrown at the
// end so BullMQ still surfaces the failed sweep.
export async function runScheduledSweeps(deps: CronDeps, now: Date = new Date()): Promise<void> {
  const { db, queue } = deps;
  const errors: string[] = [];
  const stage = async <T>(name: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (err) {
      console.error(`[cron] stage ${name} failed:`, err);
      errors.push(`${name}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  };

  const stuck = (await stage("fail_stuck", () => failStuckRecipients(db))) ?? {
    failed: 0,
    restored: 0,
  };
  const transactional = (await stage("transactional", () => sweepTransactionalEmails(db, queue, now))) ?? {
    failed: 0,
    requeued: 0,
  };
  const formConfirmations =
    (await stage("form_confirmations", () => sweepFormConfirmations(db, queue, now))) ?? 0;
  // Reset before resume so a period rollover this sweep un-pauses quota-paused
  // campaigns in the same run.
  const usageReset = (await stage("usage_reset", () => resetMonthlyUsage(db, now))) ?? 0;
  const released = (await stage("release_due", () => releaseDueCampaigns(db, queue, now))) ?? 0;
  const resumed =
    (await stage("resume_paused", () => resumePausedCampaigns(db, queue, now, deps.sendBudget))) ?? 0;
  await stage("reconcile", () => reconcileSendingCampaigns(db, queue));
  const rescued = (await stage("rescue_pipeline", () => rescueStuckPipelineCampaigns(db, queue, now))) ?? 0;
  const webhooks = (await stage("webhook_deliveries", () => sweepWebhookDeliveries(db, queue, now))) ?? 0;
  await stage("import_credentials", () => expireImportCredentials(db, now));
  const automation = (await stage("automations", () => sweepAutomationEnrollments(db, queue, now))) ?? {
    restored: 0,
    deferred: 0,
    requeued: 0,
  };

  // SES re-check only when this process has SES configured. Two passes: domains
  // still working towards verification, and (far more slowly) domains that got
  // there and could have quietly regressed since.
  const region = process.env.AWS_REGION;
  const fetchIdentity = region ? (domain: string) => getDomainIdentity(domain, region) : null;
  await stage("shared_identity", () => checkSharedIdentity(db, fetchIdentity));
  const domainsVerified = (await stage("domain_recheck", () => recheckPendingDomains(db, fetchIdentity))) ?? 0;
  const domainsRegressed =
    (await stage("domain_recheck_verified", () => recheckVerifiedDomains(db, fetchIdentity))) ?? 0;

  const isDaily =
    (await stage("daily", async () => {
      if (!(await dailyChecksDue(db, now))) return false;
      await dailyHealthChecks(db);
      await pruneTransactionalBodies(db, now);
      await pruneWebhookDeliveries(db, now);
      await pruneJobLogs(db, now);
      await logJob(db, { jobType: "cron_daily", status: "completed" });
      return true;
    })) ?? false;

  await logJob(db, {
    jobType: "cron",
    status: errors.length > 0 ? "failed" : "completed",
    error: errors.length > 0 ? errors.join("; ") : undefined,
    payload: {
      stuckFailed: stuck.failed,
      stuckRestored: stuck.restored,
      transactionalFailed: transactional.failed,
      transactionalRequeued: transactional.requeued,
      formConfirmationsRequeued: formConfirmations,
      released,
      resumed,
      rescued,
      usageReset,
      domainsVerified,
      domainsRegressed,
      webhooks,
      automationRestored: automation.restored,
      automationDeferred: automation.deferred,
      automationRequeued: automation.requeued,
      daily: isDaily,
    },
  });

  if (errors.length > 0) {
    throw new Error(`cron sweep stages failed: ${errors.join("; ")}`);
  }
}
