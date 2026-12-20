import { and, eq } from "drizzle-orm";
import { describe, it, expect } from "vitest";
import { accounts, forms, jobLogs, subscribers, transactionalEmails } from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import { recordDeadLetter } from "../src/lib/job-log";
import { E_ACCOUNT_SUSPENDED, E_DAILY_LIMIT_EXCEEDED } from "../src/email/ses";
import {
  sweepFormConfirmations,
  sweepTransactionalEmails,
  TRANSACTIONAL_GAVE_UP_ERROR,
  TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR,
} from "../src/queue/cron";
import {
  FORM_CONFIRMATION_HELD,
  sendFormConfirmation,
} from "../src/queue/handlers/send-form-confirmation";
import { submitFormSignup } from "../src/services/form-signup";
import { testDb, seedAccount, seedAudience, seedDomain, FakeQueue, RecordingProvider } from "./helpers";
import type { Db } from "../src/db/client";

// What happens to held mail while the provider has the whole sending account
// paused: transactional rows wait longer before the sweep gives up, and form
// confirmations are re-enqueued after their job dead-letters.

const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const SECRET = "test-secret-at-least-16-chars-long";
const PAUSED = `${E_ACCOUNT_SUSPENDED}: Sending paused for this account.`;

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

// ── Transactional give-up window ─────────────────────────────────────────────

async function queuedEmail(db: Db, accountId: string, ageMs: number): Promise<string> {
  const id = newId("eml");
  await db.insert(transactionalEmails).values({
    id,
    accountId,
    fromEmail: "alerts@test.co",
    to: ["someone@example.com"],
    subject: "Your site is down",
    textBody: "It is down.",
    status: "queued",
    createdAt: ago(ageMs),
    // Fresh, so the re-enqueue stage leaves the row alone.
    updatedAt: nowIso(),
  });
  return id;
}

// The dead letter the worker records when a send_transactional job exhausts
// its retries, optionally aged.
async function transactionalDeadLetter(
  db: Db,
  emailId: string,
  accountId: string,
  reason: string,
  ageMs = 0,
): Promise<void> {
  const jobId = newId("job");
  await recordDeadLetter(db, {
    jobType: "send_transactional",
    jobId,
    attemptsMade: 8,
    error: `transactional send will retry: ${reason}`,
    payload: { type: "send_transactional", emailId, accountId },
  });
  if (ageMs > 0) {
    await db
      .update(jobLogs)
      .set({ createdAt: ago(ageMs) })
      .where(
        and(eq(jobLogs.jobType, "send_transactional"), eq(jobLogs.error, `transactional send will retry: ${reason}`)),
      );
  }
}

async function emailRow(db: Db, id: string) {
  return (await db.query.transactionalEmails.findFirst({ where: eq(transactionalEmails.id, id) }))!;
}

describe("transactional give-up window during a provider suspension", () => {
  it("keeps a suspension-held row past 6 hours and fails every other row at 6", async () => {
    const db = await testDb();
    const account = await seedAccount(db, { monthlyEmailSentCount: 4 });
    const heldId = await queuedEmail(db, account.id, 7 * HOUR);
    const plainId = await queuedEmail(db, account.id, 7 * HOUR);
    const dailyLimitId = await queuedEmail(db, account.id, 7 * HOUR);
    const youngId = await queuedEmail(db, account.id, 1 * HOUR);
    await transactionalDeadLetter(db, heldId, account.id, PAUSED);
    await transactionalDeadLetter(db, dailyLimitId, account.id, E_DAILY_LIMIT_EXCEEDED);

    const result = await sweepTransactionalEmails(db, new FakeQueue(), new Date());

    expect(result.failed).toBe(2);
    expect((await emailRow(db, heldId)).status).toBe("queued");
    expect((await emailRow(db, youngId)).status).toBe("queued");
    for (const id of [plainId, dailyLimitId]) {
      const row = await emailRow(db, id);
      expect(row.status).toBe("failed");
      expect(row.error).toBe(TRANSACTIONAL_GAVE_UP_ERROR);
    }
    // Only the two failed rows gave their reservation back.
    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.monthlyEmailSentCount).toBe(2);
  });

  it("another row's suspension does not extend the window", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    const heldId = await queuedEmail(db, account.id, 7 * HOUR);
    const otherId = await queuedEmail(db, account.id, 7 * HOUR);
    await transactionalDeadLetter(db, heldId, account.id, PAUSED);

    await sweepTransactionalEmails(db, new FakeQueue(), new Date());

    expect((await emailRow(db, heldId)).status).toBe("queued");
    expect((await emailRow(db, otherId)).status).toBe("failed");
  });

  it("stale suspension evidence falls back to the 6 hour rule", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    const id = await queuedEmail(db, account.id, 7 * HOUR);
    await transactionalDeadLetter(db, id, account.id, PAUSED, 3 * HOUR);

    await sweepTransactionalEmails(db, new FakeQueue(), new Date());

    const row = await emailRow(db, id);
    expect(row.status).toBe("failed");
    expect(row.error).toBe(TRANSACTIONAL_GAVE_UP_ERROR);
  });

  it("fails a suspension-held row after 24 hours, naming the provider", async () => {
    const db = await testDb();
    const account = await seedAccount(db, { monthlyEmailSentCount: 2 });
    const expiredId = await queuedEmail(db, account.id, 25 * HOUR);
    const heldId = await queuedEmail(db, account.id, 23 * HOUR);
    await transactionalDeadLetter(db, expiredId, account.id, PAUSED);
    await transactionalDeadLetter(db, heldId, account.id, PAUSED);

    const result = await sweepTransactionalEmails(db, new FakeQueue(), new Date());

    expect(result.failed).toBe(1);
    const expired = await emailRow(db, expiredId);
    expect(expired.status).toBe("failed");
    expect(expired.error).toBe(TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR);
    expect(expired.error).toContain("email provider was unavailable");
    expect((await emailRow(db, heldId)).status).toBe("queued");
    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.monthlyEmailSentCount).toBe(1);
  });

  it("still re-enqueues a held row so it sends once the provider recovers", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    const id = await queuedEmail(db, account.id, 7 * HOUR);
    await transactionalDeadLetter(db, id, account.id, PAUSED);
    await db
      .update(transactionalEmails)
      .set({ updatedAt: ago(20 * MINUTE) })
      .where(eq(transactionalEmails.id, id));

    const queue = new FakeQueue();
    const result = await sweepTransactionalEmails(db, queue, new Date());

    expect(result).toEqual({ failed: 0, requeued: 1 });
    expect(queue.messages).toEqual([
      { type: "send_transactional", emailId: id, accountId: account.id },
    ]);
  });
});

// ── Form confirmations ───────────────────────────────────────────────────────

async function pendingSignup(db: Db, accountId: string, email = "visitor@example.com") {
  const audience = await seedAudience(db, accountId);
  const now = nowIso();
  const formId = newId("frm");
  await db.insert(forms).values({
    id: formId,
    accountId,
    audienceId: audience.id,
    slug: `form-${formId.slice(-6)}`,
    name: "Website signup",
    status: "active",
    doubleOptIn: true,
    buttonLabel: "Subscribe",
    collectName: false,
    createdAt: now,
    updatedAt: now,
  });
  const form = (await db.query.forms.findFirst({ where: eq(forms.id, formId) }))!;
  const result = await submitFormSignup(db, new FakeQueue(), { form, email });
  return result.subscriberId!;
}

function pausedProvider(): RecordingProvider {
  const provider = new RecordingProvider();
  for (let call = 0; call < 8; call++) {
    provider.results.set(call, { provider: "ses", status: "rate_limited", error: PAUSED });
  }
  return provider;
}

// Runs the confirmation job the way the worker does while the provider refuses
// every attempt: the handler throws, and the final error is dead-lettered.
async function dieOnProviderHold(db: Db, subscriberId: string, accountId: string): Promise<void> {
  const message = { subscriberId, accountId };
  let lastError = "";
  try {
    await sendFormConfirmation(message, { db, emailProvider: pausedProvider(), confirmSecret: SECRET });
  } catch (err) {
    lastError = (err as Error).message;
  }
  expect(lastError.startsWith(FORM_CONFIRMATION_HELD)).toBe(true);
  await recordDeadLetter(db, {
    jobType: "send_form_confirmation",
    jobId: newId("job"),
    attemptsMade: 8,
    error: lastError,
    payload: { type: "send_form_confirmation", ...message },
  });
}

// Moves the subscriber's claim into the past, as if the signup happened then.
// Always older than the dead letter that follows it.
async function ageClaim(db: Db, subscriberId: string, ms: number): Promise<void> {
  await db
    .update(subscribers)
    .set({ confirmationSentAt: ago(ms) })
    .where(eq(subscribers.id, subscriberId));
}

const send = (db: Db, provider: RecordingProvider, subscriberId: string, accountId: string) =>
  sendFormConfirmation(
    { subscriberId, accountId },
    { db, emailProvider: provider, confirmSecret: SECRET },
  );

describe("form confirmation sweep after a provider hold", () => {
  it("re-enqueues a dead-lettered confirmation once, and it is sent exactly once", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    await seedDomain(db, account.id);
    const subscriberId = await pendingSignup(db, account.id);
    await ageClaim(db, subscriberId, 20 * MINUTE);
    await dieOnProviderHold(db, subscriberId, account.id);

    const queue = new FakeQueue();
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(1);
    expect(queue.messages).toEqual([
      { type: "send_form_confirmation", subscriberId, accountId: account.id },
    ]);
    // The retry does not spend the visitor's lifetime resend allowance.
    const claimed = await db.query.subscribers.findFirst({ where: eq(subscribers.id, subscriberId) });
    expect(claimed!.confirmationSendCount).toBe(1);

    // The same dead letter never buys a second job, now or hours later.
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(0);
    expect(await sweepFormConfirmations(db, queue, new Date(Date.now() + 2 * HOUR))).toBe(0);
    expect(queue.messages).toHaveLength(1);

    // The provider is back: the job sends. A duplicate of the job does not.
    const provider = new RecordingProvider();
    await send(db, provider, subscriberId, account.id);
    await send(db, provider, subscriberId, account.id);
    expect(provider.sent).toHaveLength(1);

    // And once sent, later sweeps leave the still-pending subscriber alone.
    expect(await sweepFormConfirmations(db, queue, new Date(Date.now() + 2 * HOUR))).toBe(0);
    expect(queue.messages).toHaveLength(1);
    // Nothing was charged for the refused attempts: one send, one unit.
    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.monthlyEmailSentCount).toBe(1);
  });

  it("keeps retrying while the hold lasts: each new dead letter buys one more job", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    await seedDomain(db, account.id);
    const subscriberId = await pendingSignup(db, account.id);
    await ageClaim(db, subscriberId, 20 * MINUTE);
    await dieOnProviderHold(db, subscriberId, account.id);

    const queue = new FakeQueue();
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(1);

    // The retried job is refused as well and dead-letters again.
    await dieOnProviderHold(db, subscriberId, account.id);
    // Inside the cooldown of the sweep's own claim: not yet.
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(0);
    expect(await sweepFormConfirmations(db, queue, new Date(Date.now() + 20 * MINUTE))).toBe(1);
    expect(queue.messages).toHaveLength(2);
  });

  it("is bounded to 48 hours since signup", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    await seedDomain(db, account.id);
    const subscriberId = await pendingSignup(db, account.id);
    await ageClaim(db, subscriberId, 20 * MINUTE);
    await dieOnProviderHold(db, subscriberId, account.id);
    await db
      .update(subscribers)
      .set({ createdAt: ago(49 * HOUR) })
      .where(eq(subscribers.id, subscriberId));

    const queue = new FakeQueue();
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(0);
    expect(queue.messages).toHaveLength(0);
  });

  it("ignores subscribers who confirmed, and dead letters that are not a provable hold", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    await seedDomain(db, account.id);

    const confirmedId = await pendingSignup(db, account.id, "confirmed@example.com");
    await ageClaim(db, confirmedId, 20 * MINUTE);
    await dieOnProviderHold(db, confirmedId, account.id);
    await db
      .update(subscribers)
      .set({ status: "subscribed", confirmedAt: nowIso() })
      .where(eq(subscribers.id, confirmedId));

    // An ambiguous failure (the mail may have left) must never be re-sent.
    const ambiguousId = await pendingSignup(db, account.id, "ambiguous@example.com");
    await ageClaim(db, ambiguousId, 20 * MINUTE);
    const failing = new RecordingProvider();
    failing.results.set(0, { provider: "ses", status: "failed", error: "TimeoutError: socket hang up" });
    const thrown = await send(db, failing, ambiguousId, account.id).catch((err: Error) => err.message);
    expect(thrown).toBe("form confirmation send failed: TimeoutError: socket hang up");
    await recordDeadLetter(db, {
      jobType: "send_form_confirmation",
      attemptsMade: 8,
      error: thrown as string,
      payload: { type: "send_form_confirmation", subscriberId: ambiguousId, accountId: account.id },
    });

    const queue = new FakeQueue();
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(0);
    expect(queue.messages).toHaveLength(0);
  });

  it("leaves a subscriber alone when a resubmit claimed a send after the dead letter", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    await seedDomain(db, account.id);
    const subscriberId = await pendingSignup(db, account.id);
    await ageClaim(db, subscriberId, 20 * MINUTE);
    await dieOnProviderHold(db, subscriberId, account.id);
    // The visitor submitted the form again: a newer claim, with its own job.
    await db
      .update(subscribers)
      .set({ confirmationSentAt: new Date(Date.now() + 1000).toISOString() })
      .where(eq(subscribers.id, subscriberId));

    const queue = new FakeQueue();
    expect(await sweepFormConfirmations(db, queue, new Date(Date.now() + HOUR))).toBe(0);
  });

  it("hands the claim back when the enqueue fails, so the next sweep retries", async () => {
    const db = await testDb();
    const account = await seedAccount(db);
    await seedDomain(db, account.id);
    const subscriberId = await pendingSignup(db, account.id);
    await ageClaim(db, subscriberId, 20 * MINUTE);
    await dieOnProviderHold(db, subscriberId, account.id);

    const broken = new FakeQueue();
    broken.send = async () => {
      throw new Error("redis down");
    };
    expect(await sweepFormConfirmations(db, broken, new Date())).toBe(0);

    const queue = new FakeQueue();
    expect(await sweepFormConfirmations(db, queue, new Date())).toBe(1);
    expect(queue.messages).toHaveLength(1);
  });
});
