import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { approvalBlocksSend } from "../../lib/sending-approval";
import {
  accounts,
  emailEvents,
  sendingDomains,
  transactionalEmails,
  type TransactionalEmail,
  type TransactionalEmailRecipient,
} from "../../db/schema";
import { newId, nowIso } from "../../lib/ids";
import { logJob } from "../../lib/job-log";
import { logger } from "../../lib/logger";
import type { EmailProvider } from "../../email/provider";
import {
  E_ACCOUNT_SUSPENDED,
  E_SENDER_NOT_VERIFIED,
  E_SENDING_MISCONFIGURED,
} from "../../email/ses";
import {
  blockedMessage,
  countRefusal,
  isBlocking,
  reviewAndStoreContent,
} from "../../services/content-review";
import { addSuppression } from "../../services/suppression";
import { releaseReservation } from "../../services/quota";
import {
  PLATFORM_HEADERS,
  emailDomain,
  listUnsubscribeHeaders,
  mergeSendHeaders,
} from "../../services/transactional";
import { listEmailRecipients } from "../../services/transactional-recipient-queries";
import {
  claimEmailForSending,
  claimRecipient,
  failQueuedRecipients,
  markRecipientSent,
  markRecipientUnsent,
  returnEmailToQueue,
  returnRecipientToQueue,
  settleEmail,
} from "../../services/transactional-recipients";
import { inToOrder } from "../../services/transactional-status";
import { emitWebhookEvent } from "../../services/webhook-events";

export type SendTransactionalDeps = {
  db: Db;
  emailProvider: EmailProvider;
};

// Sends one transactional email accepted by POST /v1/emails. ID-only message;
// the rows are re-read here (Postgres is the source of truth).
//
// One provider message per recipient. An email with several `to` addresses is
// several SendEmail calls, each with its own message id stored on that
// recipient's row, so a bounce or a spam complaint names exactly one address.
// (When they shared one message, one "report spam" click named all of them and
// the provider counted a complaint for each.)
//
// Duplicate safety works at two levels, both the campaign pattern:
//   - the email is claimed queued -> sending, so a redelivered or concurrent
//     job drops out;
//   - each recipient is claimed queued -> sending immediately before its
//     provider call, and every write after the call is guarded on `sending`.
// A recipient therefore reaches the provider at most once, whatever is retried.
// A crash between two recipients leaves the sent ones `sent`, the one in flight
// `sending` (the sweep fails it: it may have left, so it is never retried) and
// the rest `queued` (the sweep hands the email back and they are sent).
//
// Only provably unsent outcomes (rate_limited / transient) are retried: that
// recipient and the ones after it stay `queued`, the email returns to `queued`,
// and this THROWS so BullMQ retries with backoff. Ambiguous transport errors
// are terminal for that recipient. The email may already be at the provider,
// and a duplicate password reset is worse than a missing one the caller can see
// (GET /v1/emails/{id}) and send again on purpose.
//
// The gates (pause, subscription, approval) and the content review run once
// per email, before any recipient is sent, and again whenever a held email is
// picked back up.
//
// Quota: the API route reserved `to.length` units at accept time. Each
// recipient that will not be sent (failed / suppressed) releases exactly one,
// on the guarded transition that decided it, so the counter converges on
// messages actually sent. A held recipient keeps its unit: it is still expected
// to go out.
export async function sendTransactionalEmail(
  message: { emailId: string; accountId: string },
  deps: SendTransactionalDeps,
): Promise<void> {
  const { db } = deps;

  // Atomic claim: only a `queued` email proceeds. A stale redelivery (already
  // sent/failed) or a concurrent worker claims nothing and drops out here.
  const email = await claimEmailForSending(db, message);
  if (!email) {
    const existing = await db.query.transactionalEmails.findFirst({
      where: and(
        eq(transactionalEmails.id, message.emailId),
        eq(transactionalEmails.accountId, message.accountId),
      ),
    });
    await logJob(db, {
      jobType: "send_transactional",
      entityType: "transactional_email",
      entityId: message.emailId,
      status: "skipped",
      error: existing ? `status is ${existing.status}` : "not found",
    });
    return;
  }

  const account = await db.query.accounts.findFirst({
    where: eq(accounts.id, message.accountId),
  });
  // Eligibility can change between accept and send (risk pause, subscription
  // lapse). Sandbox rows come from free orgs whose sendingEnabled is false by
  // design, so they check risk/subscription only.
  // The approval gate is re-checked for the same reason (the route refuses an
  // unapproved account, but a row accepted before a decline must not send).
  // Sandbox rows only reach the org's own members and never need approval.
  const unapproved = !!account && approvalBlocksSend(account, { sandbox: email.sandbox });
  const eligible =
    account &&
    account.riskStatus !== "paused" &&
    account.subscriptionStatus === "active" &&
    (email.sandbox || account.sendingEnabled) &&
    !unapproved;
  if (!eligible) {
    await failRemaining(
      db,
      email,
      unapproved ? "account is not approved to send" : "account is not eligible to send",
    );
    await logJob(db, {
      jobType: "send_transactional",
      entityType: "transactional_email",
      entityId: email.id,
      status: "skipped",
      error: "account not eligible to send",
    });
    return;
  }

  // ---- Pre-send safety review (the AI half) ----
  //
  // The API route already applied the deterministic floor and any cached
  // verdict. What is left is the model pass, and it belongs HERE rather than in
  // the request: it costs seconds and a network call, and a transactional
  // caller's request must not wait on either. Cached per content fingerprint,
  // so this runs once for a new email shape and never again for repeats of it:
  // an abuse run reviews its first message and is refused on every message
  // after, while a customer's password reset reviews once and is free forever.
  // Once per email, never per recipient: every recipient gets the same content.
  //
  // Fails OPEN on anything except a definite block: `reviewAndStoreContent`
  // already swallows model failures (the deterministic result stands), and a
  // failure to reach Postgres here throws into BullMQ's retry, which is the
  // correct outcome for an email that has not left yet.
  const domainRow = await db.query.sendingDomains.findFirst({
    where: and(
      eq(sendingDomains.accountId, account.id),
      eq(sendingDomains.domain, emailDomain(email.fromEmail)),
    ),
  });
  const review = await reviewAndStoreContent(
    db,
    account,
    {
      subject: email.subject,
      html: email.htmlBody,
      text: email.textBody,
      fromEmail: email.fromEmail,
      fromName: email.fromName,
      sendingDomain: domainRow?.domain ?? emailDomain(email.fromEmail),
    },
    process.env.AI_REVIEW_MODE,
  );
  if (isBlocking(review, account)) {
    await countRefusal(db, review.id);
    await failRemaining(db, email, blockedMessage(review));
    void logger.reportError(
      "transactional send blocked by pre-send review",
      new Error(review.summary),
      { accountId: account.id, transactionalEmailId: email.id, fingerprint: review.fingerprint },
    );
    await logJob(db, {
      jobType: "send_transactional",
      entityType: "transactional_email",
      entityId: email.id,
      status: "skipped",
      error: `blocked by pre-send review: ${review.summary}`,
    });
    return;
  }

  // The unsubscribe pair is derived here, not stored, and it goes in the
  // platform half of the merge: List-Unsubscribe* are reserved header names,
  // so a caller can only reach them through the validated
  // `list_unsubscribe` field and never overwrite what we build from it.
  const headers = mergeSendHeaders(email.headers, {
    ...listUnsubscribeHeaders(email.listUnsubscribeUrl),
    [PLATFORM_HEADERS.accountId]: account.id,
    [PLATFORM_HEADERS.transactionalEmailId]: email.id,
  });

  const recipients = inToOrder(email.to, await listEmailRecipients(db, account.id, email.id));
  const outcome = { sent: 0, failed: 0, suppressed: 0 };

  for (const waiting of recipients) {
    if (waiting.status !== "queued") continue; // already has an outcome: a resume
    // The per-recipient claim. Nothing reaches the provider without it.
    const recipient = await claimRecipient(db, waiting);
    if (!recipient) continue;

    const result = await deps.emailProvider.send({
      accountId: account.id,
      fromEmail: email.fromEmail,
      fromName: email.fromName ?? "",
      replyTo: email.replyTo ?? undefined,
      // One address, always. This is the whole point: see the note at the top.
      toEmail: recipient.address,
      subject: email.subject,
      html: email.htmlBody ?? undefined,
      text: email.textBody ?? undefined,
      headers,
    });

    // Every write below is guarded on the recipient still being `sending`. If
    // this worker stalled past the sweep's stuck-lock window, the sweep has
    // already failed the recipient and released its unit; an unguarded write
    // here would resurrect it (or release the billing counter twice). Losing
    // that race means the ledger says failed for a message that may have gone
    // out: the same accepted, safe-side tradeoff as the campaign sweep.

    if (result.status === "sent") {
      const now = nowIso();
      if (!(await markRecipientSent(db, recipient, result, now))) {
        await logJob(db, {
          jobType: "send_transactional",
          entityType: "transactional_email",
          entityId: email.id,
          status: "skipped",
          error: `swept to failed before the send to ${recipient.address} completed (stuck lock)`,
        });
        continue;
      }
      outcome.sent++;
      // The email row first, the webhook after: a receiver that reads
      // GET /v1/emails/{id} on `email.sent` must already find the email sent
      // (for one recipient this is the whole email, as it always was).
      await settleEmail(db, account.id, email.id);
      // Dedupe-safe like every event insert: unique (providerMessageId,
      // eventType, email), and each recipient has its own message id.
      const sentEventId = newId("evt");
      await db
        .insert(emailEvents)
        .values({
          id: sentEventId,
          accountId: account.id,
          transactionalEmailId: email.id,
          eventType: "sent",
          email: recipient.address,
          provider: result.provider,
          providerMessageId: result.messageId,
          createdAt: now,
        })
        .onConflictDoNothing();
      // Safe to emit unconditionally: the guarded UPDATE above already won, so
      // this job is the one that moved this recipient to `sent`.
      await emitWebhookEvent(db, {
        type: "email.sent",
        accountId: account.id,
        eventId: sentEventId,
        source: { kind: "transactional", emailId: email.id, to: email.to, email: recipient.address },
        subject: email.subject,
        providerMessageId: result.messageId ?? null,
      });
      continue;
    }

    if (result.status === "rate_limited" || result.status === "transient") {
      // Provably unsent, so safe to retry. This recipient and every one after
      // it stay queued; the ones before it keep their outcome. The email goes
      // back to queued and this throws so BullMQ applies its backoff; the
      // retried job claims it again and carries on from here. If retries
      // exhaust (dead letter), the cron sweep re-enqueues it, and fails what is
      // still waiting once it has been queued too long.
      const err = result.error ?? "";
      if (err.startsWith(E_ACCOUNT_SUSPENDED) || err.startsWith(E_SENDING_MISCONFIGURED)) {
        // Platform-level provider problems threaten every tenant: page ops.
        void logger.reportError(
          "SES platform-level error on transactional send",
          new Error(err),
          { transactionalEmailId: email.id, accountId: account.id },
        );
      }
      const handedBack = await returnRecipientToQueue(db, recipient);
      const requeued = await returnEmailToQueue(db, email);
      // Brings the email's dates up to date with what did go out. Its status
      // stays `queued` while anyone is waiting.
      await settleEmail(db, account.id, email.id);
      if (!handedBack && !requeued) return; // swept meanwhile, its release stands
      throw new Error(`transactional send will retry: ${result.error ?? result.status}`);
    }

    if (result.status === "suppressed") {
      // The provider's own suppression list rejected the address. Mirror it
      // into ours so the next API call gets a synchronous 4xx instead of a
      // silent drop. One message, one address: always attributable.
      const error = result.error ?? "provider suppressed";
      if (await markRecipientUnsent(db, recipient, "suppressed", error)) {
        outcome.suppressed++;
        await settleEmail(db, account.id, email.id); // before the webhook, as above
        await addSuppression(db, {
          accountId: account.id,
          email: recipient.address,
          reason: "provider_suppressed",
          source: "send_transactional",
        });
        await recordUnsent(db, email, [recipient], "suppressed", error);
      }
      continue;
    }

    // Terminal failure for this recipient.
    const error = result.error ?? "unknown error";
    if (await markRecipientUnsent(db, recipient, "failed", error)) {
      outcome.failed++;
      await settleEmail(db, account.id, email.id); // before the webhook, as above
      await recordUnsent(db, email, [recipient], "failed", error);
    }
    if (error.startsWith(E_SENDER_NOT_VERIFIED)) {
      // A sender-identity rejection also flips the domain's verification
      // status so the dashboard tells the user what broke. Never the shared
      // sandbox row: that identity is Day3's to fix, the tenant has no way to
      // re-verify it, and a failed row would lock them out of it for good.
      await db
        .update(sendingDomains)
        .set({ verificationStatus: "failed", updatedAt: nowIso() })
        .where(
          and(
            eq(sendingDomains.accountId, account.id),
            eq(sendingDomains.domain, emailDomain(email.fromEmail)),
            eq(sendingDomains.shared, false),
          ),
        );
      // The identity is the same for every recipient, so the rest would be
      // refused the same way. Fail them without asking the provider again.
      const rest = await failRemaining(db, email, error);
      outcome.failed += rest;
      break;
    }
  }

  const state = await settleEmail(db, account.id, email.id);
  await logJob(db, {
    jobType: "send_transactional",
    entityType: "transactional_email",
    entityId: email.id,
    status: "completed",
    payload: { outcome: state?.status ?? "unknown", recipients: email.to.length, ...outcome },
  });
}

// The email will not go any further: fails every recipient still waiting with
// one reason, records each, and settles the email. Returns how many it failed.
// Recipients that already have an outcome (a held email that was half sent)
// keep it. The guarded queued -> failed UPDATE is what makes the quota release
// exactly-once: a recipient the sweep already failed is not in the result.
async function failRemaining(db: Db, email: TransactionalEmail, error: string): Promise<number> {
  const failed = await failQueuedRecipients(db, email.accountId, email.id, error);
  // Settled before the events go out, so the email already reads `failed` when
  // a receiver looks it up on `email.failed`.
  await settleEmail(db, email.accountId, email.id);
  await recordUnsent(db, email, failed, "failed", error);
  return failed.length;
}

// A recipient ended without being sent: release its quota unit (it never
// consumed bandwidth) and write its failed event row. Only ever called with
// recipients whose guarded transition this caller won.
async function recordUnsent(
  db: Db,
  email: TransactionalEmail,
  recipients: Array<Pick<TransactionalEmailRecipient, "address">>,
  status: "failed" | "suppressed",
  error: string,
): Promise<void> {
  if (recipients.length === 0) return;
  await releaseReservation(db, email.accountId, recipients.length);
  const now = nowIso();
  for (const recipient of recipients) {
    const failedEventId = newId("evt");
    await db
      .insert(emailEvents)
      .values({
        id: failedEventId,
        accountId: email.accountId,
        transactionalEmailId: email.id,
        eventType: "failed",
        email: recipient.address,
        provider: email.provider ?? "ses",
        payloadJson: JSON.stringify({ error, outcome: status }),
        createdAt: now,
      })
      .onConflictDoNothing();
    // Both outcomes are `email.failed` to the receiver: the message did not go
    // out, and `error` says why. A separate `email.suppressed` type would make
    // every receiver write a second branch for what is the same fact, so don't
    // expect one to arrive.
    await emitWebhookEvent(db, {
      type: "email.failed",
      accountId: email.accountId,
      eventId: failedEventId,
      source: { kind: "transactional", emailId: email.id, to: email.to, email: recipient.address },
      subject: email.subject,
      providerMessageId: null,
      error,
    });
  }
}
