// Writes to the per-recipient ledger of transactional emails. Commands only;
// the reads live in transactional-recipient-queries.ts and the rules for what
// an email's state is live in transactional-status.ts.
//
// Every transition here is a guarded UPDATE that names the status it expects,
// and reports whether it won. That is what makes the send idempotent: a retried
// job, a second worker or the cron sweep can all reach for the same recipient,
// and exactly one of them moves it.
import { and, eq, inArray, lt } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  transactionalEmailRecipients,
  transactionalEmails,
  type TransactionalEmail,
  type TransactionalEmailRecipient,
} from "../db/schema";
import { newId, nowIso } from "../lib/ids";
import { listEmailRecipients } from "./transactional-recipient-queries";
import { deriveEmailState, inToOrder, type DerivedEmailState } from "./transactional-status";

export const STUCK_LOCK_ERROR = "send attempt did not complete (stuck lock)";

const recipientKey = (r: Pick<TransactionalEmailRecipient, "id" | "accountId">) =>
  and(
    eq(transactionalEmailRecipients.id, r.id),
    eq(transactionalEmailRecipients.accountId, r.accountId),
  );

/**
 * Claims a queued email for this worker and makes sure it has one recipient row
 * per address, in one transaction. Returns null when the email is not `queued`
 * (already claimed, already finished, or not this account's).
 *
 * Creating the rows here, not in the API route, is what lets an email accepted
 * before this table existed (or by a web deploy that predates it) send like any
 * other. The insert is a no-op for rows that already exist, which is the resume
 * case: an email returned to the queue with some recipients already sent.
 */
export async function claimEmailForSending(
  db: Db,
  message: { emailId: string; accountId: string },
): Promise<TransactionalEmail | null> {
  return db.transaction(async (tx) => {
    const now = nowIso();
    const [email] = await tx
      .update(transactionalEmails)
      .set({ status: "sending", lockedAt: now, updatedAt: now })
      .where(
        and(
          eq(transactionalEmails.id, message.emailId),
          eq(transactionalEmails.accountId, message.accountId),
          eq(transactionalEmails.status, "queued"),
        ),
      )
      .returning();
    if (!email) return null;
    if (email.to.length > 0) {
      await tx
        .insert(transactionalEmailRecipients)
        .values(
          [...new Set(email.to)].map((address) => ({
            id: newId("emr"),
            accountId: email.accountId,
            emailId: email.id,
            address,
            status: "queued" as const,
            createdAt: now,
            updatedAt: now,
          })),
        )
        .onConflictDoNothing();
    }
    return email;
  });
}

/**
 * Claims one recipient before the provider call: queued to sending. Null means
 * somebody else has it or it already has an outcome, and the caller must not
 * send. Also refreshes the email's lock, so a ten-recipient email that is
 * making progress is never mistaken for a crashed one.
 */
export async function claimRecipient(
  db: Db,
  recipient: TransactionalEmailRecipient,
): Promise<TransactionalEmailRecipient | null> {
  const now = nowIso();
  const [claimed] = await db
    .update(transactionalEmailRecipients)
    .set({ status: "sending", lockedAt: now, updatedAt: now })
    .where(and(recipientKey(recipient), eq(transactionalEmailRecipients.status, "queued")))
    .returning();
  if (!claimed) return null;
  await db
    .update(transactionalEmails)
    .set({ lockedAt: now })
    .where(
      and(
        eq(transactionalEmails.id, recipient.emailId),
        eq(transactionalEmails.accountId, recipient.accountId),
        eq(transactionalEmails.status, "sending"),
      ),
    );
  return claimed;
}

/** The provider accepted this recipient's message. False when the claim was lost. */
export async function markRecipientSent(
  db: Db,
  recipient: TransactionalEmailRecipient,
  result: { provider: string; messageId?: string },
  now: string,
): Promise<boolean> {
  const won = await db
    .update(transactionalEmailRecipients)
    .set({
      status: "sent",
      sentAt: now,
      provider: result.provider,
      providerMessageId: result.messageId ?? null,
      lockedAt: null,
      error: null,
      updatedAt: now,
    })
    .where(and(recipientKey(recipient), eq(transactionalEmailRecipients.status, "sending")))
    .returning({ id: transactionalEmailRecipients.id });
  return won.length > 0;
}

/**
 * This recipient will not be sent: `failed` or `suppressed`, with the reason.
 * False when the claim was lost, in which case whoever took the row also
 * released its quota and the caller must not release it again.
 */
export async function markRecipientUnsent(
  db: Db,
  recipient: TransactionalEmailRecipient,
  status: "failed" | "suppressed",
  error: string,
): Promise<boolean> {
  const now = nowIso();
  const won = await db
    .update(transactionalEmailRecipients)
    .set({ status, error, lockedAt: null, updatedAt: now })
    .where(and(recipientKey(recipient), eq(transactionalEmailRecipients.status, "sending")))
    .returning({ id: transactionalEmailRecipients.id });
  return won.length > 0;
}

/**
 * Hands a claimed recipient back: sending to queued. Only for a result that
 * proves the message never left (a throttle, a provider pause, a refused
 * connection). False when the claim was lost.
 */
export async function returnRecipientToQueue(
  db: Db,
  recipient: TransactionalEmailRecipient,
): Promise<boolean> {
  const won = await db
    .update(transactionalEmailRecipients)
    .set({ status: "queued", lockedAt: null, updatedAt: nowIso() })
    .where(and(recipientKey(recipient), eq(transactionalEmailRecipients.status, "sending")))
    .returning({ id: transactionalEmailRecipients.id });
  return won.length > 0;
}

/**
 * Fails every recipient of one email that is still waiting, and returns them.
 * For a reason that stops the whole email (the account was paused, the content
 * was refused, the sender identity is gone). Recipients already sent are left
 * exactly as they are.
 */
export async function failQueuedRecipients(
  db: Db,
  accountId: string,
  emailId: string,
  error: string,
): Promise<Array<{ id: string; address: string }>> {
  return db
    .update(transactionalEmailRecipients)
    .set({ status: "failed", error, lockedAt: null, updatedAt: nowIso() })
    .where(
      and(
        eq(transactionalEmailRecipients.accountId, accountId),
        eq(transactionalEmailRecipients.emailId, emailId),
        eq(transactionalEmailRecipients.status, "queued"),
      ),
    )
    .returning({
      id: transactionalEmailRecipients.id,
      address: transactionalEmailRecipients.address,
    });
}

/**
 * Releases the email itself back to the queue (sending to queued) so a retried
 * job can claim it and carry on with the recipients still waiting. False when
 * it was no longer `sending`.
 */
export async function returnEmailToQueue(
  db: Db,
  email: Pick<TransactionalEmail, "id" | "accountId">,
): Promise<boolean> {
  const now = nowIso();
  const won = await db
    .update(transactionalEmails)
    .set({ status: "queued", lockedAt: null, updatedAt: now })
    .where(
      and(
        eq(transactionalEmails.id, email.id),
        eq(transactionalEmails.accountId, email.accountId),
        eq(transactionalEmails.status, "sending"),
      ),
    )
    .returning({ id: transactionalEmails.id });
  return won.length > 0;
}

/**
 * Rewrites the email row from its recipients (transactional-status.ts). The
 * dates and the message-id pointer are always brought up to date; the status
 * and error only once every recipient has an outcome, which also drops the
 * lock. Safe to call from anywhere at any time: it writes what the recipient
 * rows say and nothing else. Returns null for an email with no recipient rows
 * (the old format), which it does not touch.
 *
 * The read and the write are one transaction that holds the email's row lock.
 * Several callers settle the same email at once (the worker after its last
 * recipient, and one SES notification per recipient, each on its own web
 * instance). Without the lock, a caller that read the recipients a moment
 * earlier could write its older summary over a newer one: two deliveries
 * landing together would leave the email `sent` for good with every recipient
 * `delivered`. With it, whoever writes last also read last.
 */
export async function settleEmail(
  db: Db,
  accountId: string,
  emailId: string,
): Promise<DerivedEmailState | null> {
  return db.transaction(async (tx) => {
    const [email] = await tx
      .select({ to: transactionalEmails.to })
      .from(transactionalEmails)
      .where(and(eq(transactionalEmails.id, emailId), eq(transactionalEmails.accountId, accountId)))
      .for("update");
    if (!email) return null;
    // Read after the lock is held, so this sees every recipient change that
    // committed before it (each statement takes a fresh snapshot).
    const recipients = await listEmailRecipients(tx as unknown as Db, accountId, emailId);
    if (recipients.length === 0) return null;
    const state = deriveEmailState(inToOrder(email.to, recipients));
    await tx
      .update(transactionalEmails)
      .set({
        provider: state.provider,
        providerMessageId: state.providerMessageId,
        sentAt: state.sentAt,
        deliveredAt: state.deliveredAt,
        bouncedAt: state.bouncedAt,
        complainedAt: state.complainedAt,
        ...(state.status ? { status: state.status, error: state.error, lockedAt: null } : {}),
        updatedAt: nowIso(),
      })
      .where(and(eq(transactionalEmails.id, emailId), eq(transactionalEmails.accountId, accountId)));
    return state;
  });
}

/**
 * Applies a provider notification to the one recipient it is about. Each only
 * moves forward: a delivery never overwrites a bounce, and a redelivered
 * notification finds the row already moved and changes nothing. Returns whether
 * the row moved.
 */
export async function applyRecipientEvent(
  db: Db,
  recipient: Pick<TransactionalEmailRecipient, "id" | "accountId">,
  kind: "delivered" | "bounced" | "complained",
  now: string,
): Promise<boolean> {
  const change =
    kind === "delivered"
      ? { set: { status: "delivered" as const, deliveredAt: now }, from: ["sent"] as const }
      : kind === "bounced"
        ? { set: { status: "bounced" as const, bouncedAt: now }, from: ["sent", "delivered"] as const }
        : {
            set: { status: "complained" as const, complainedAt: now },
            from: ["sent", "delivered", "bounced"] as const,
          };
  const moved = await db
    .update(transactionalEmailRecipients)
    .set({ ...change.set, updatedAt: now })
    .where(and(recipientKey(recipient), inArray(transactionalEmailRecipients.status, [...change.from])))
    .returning({ id: transactionalEmailRecipients.id });
  return moved.length > 0;
}

export type StuckEmailOutcome = {
  // What became of the email: `failed` (nothing can be said to have gone out),
  // `requeued` (recipients still waiting, safe to carry on) or `settled` (every
  // recipient now has an outcome and at least one was sent).
  outcome: "failed" | "requeued" | "settled" | "skipped";
  // Quota units to hand back: recipients that will not be sent.
  released: number;
};

/**
 * Recovers one email whose worker died mid-send (still `sending`, lock older
 * than `lockCutoff`).
 *
 * A recipient left in `sending` may or may not have reached the provider, so it
 * is failed and never retried: a second copy is the one mistake that cannot be
 * undone. Recipients still `queued` provably never left, so the email goes back
 * to the queue for them. An email with no recipient rows was claimed in the old
 * single-message format and fails whole, as it always did.
 */
export async function recoverStuckEmail(
  db: Db,
  email: Pick<TransactionalEmail, "id" | "accountId" | "to">,
  lockCutoff: string,
): Promise<StuckEmailOutcome> {
  const stillStuck = and(
    eq(transactionalEmails.id, email.id),
    eq(transactionalEmails.accountId, email.accountId),
    eq(transactionalEmails.status, "sending"),
    lt(transactionalEmails.lockedAt, lockCutoff),
  );
  const recipients = await listEmailRecipients(db, email.accountId, email.id);

  if (recipients.length === 0) {
    const won = await db
      .update(transactionalEmails)
      .set({ status: "failed", error: STUCK_LOCK_ERROR, lockedAt: null, updatedAt: nowIso() })
      .where(stillStuck)
      .returning({ id: transactionalEmails.id });
    return won.length > 0
      ? { outcome: "failed", released: email.to.length }
      : { outcome: "skipped", released: 0 };
  }

  // Take the email off its dead worker first. Losing this guard means a live
  // worker refreshed the lock in the meantime, and the email is not stuck.
  const stillWaiting = recipients.some((r) => r.status === "queued");
  const taken = await db
    .update(transactionalEmails)
    .set(
      stillWaiting
        ? { status: "queued", lockedAt: null, updatedAt: nowIso() }
        : { lockedAt: nowIso(), updatedAt: nowIso() },
    )
    .where(stillStuck)
    .returning({ id: transactionalEmails.id });
  if (taken.length === 0) return { outcome: "skipped", released: 0 };

  const abandoned = await db
    .update(transactionalEmailRecipients)
    .set({ status: "failed", error: STUCK_LOCK_ERROR, lockedAt: null, updatedAt: nowIso() })
    .where(
      and(
        eq(transactionalEmailRecipients.accountId, email.accountId),
        eq(transactionalEmailRecipients.emailId, email.id),
        eq(transactionalEmailRecipients.status, "sending"),
      ),
    )
    .returning({ id: transactionalEmailRecipients.id });

  const state = await settleEmail(db, email.accountId, email.id);
  if (stillWaiting) return { outcome: "requeued", released: abandoned.length };
  return {
    outcome: state?.status === "failed" ? "failed" : "settled",
    released: abandoned.length,
  };
}

/**
 * After the sweep has given up on a batch of queued emails (and marked the
 * email rows failed): fails their waiting recipients to match and works out how
 * much quota each account gets back. An email with no recipient rows never
 * reached a worker, so all of it is handed back. One with rows hands back the
 * recipients that were still waiting, and if some of its recipients had already
 * been sent, its status is put right from them.
 */
export async function giveUpOnQueuedEmails(
  db: Db,
  emails: Array<Pick<TransactionalEmail, "id" | "accountId" | "to">>,
  error: string,
): Promise<Map<string, number>> {
  const releaseByAccount = new Map<string, number>();
  const add = (accountId: string, n: number) =>
    releaseByAccount.set(accountId, (releaseByAccount.get(accountId) ?? 0) + n);

  // Chunked well under Postgres' 65535 bound parameters per statement.
  const CHUNK = 1000;
  for (let i = 0; i < emails.length; i += CHUNK) {
    const chunk = emails.slice(i, i + CHUNK);
    const ids = chunk.map((e) => e.id);
    const failed = await db
      .update(transactionalEmailRecipients)
      .set({ status: "failed", error, lockedAt: null, updatedAt: nowIso() })
      .where(
        and(
          inArray(transactionalEmailRecipients.emailId, ids),
          eq(transactionalEmailRecipients.status, "queued"),
        ),
      )
      .returning({
        emailId: transactionalEmailRecipients.emailId,
        accountId: transactionalEmailRecipients.accountId,
      });
    for (const row of failed) add(row.accountId, 1);

    const rest = await db
      .select({
        emailId: transactionalEmailRecipients.emailId,
        status: transactionalEmailRecipients.status,
      })
      .from(transactionalEmailRecipients)
      .where(inArray(transactionalEmailRecipients.emailId, ids));
    const hasRows = new Set(rest.map((r) => r.emailId));
    // Any recipient that is not simply `failed` means the email-level "failed"
    // the sweep wrote may be wrong for this one (some of it went out).
    const needsSettling = new Set(rest.filter((r) => r.status !== "failed").map((r) => r.emailId));
    for (const email of chunk) {
      if (!hasRows.has(email.id)) add(email.accountId, email.to.length);
      else if (needsSettling.has(email.id)) await settleEmail(db, email.accountId, email.id);
    }
  }
  return releaseByAccount;
}
