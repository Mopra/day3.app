import { beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import type { Account } from "../src/db/schema";
import { accounts, emailEvents, transactionalEmails } from "../src/db/schema";
import { E_ACCOUNT_SUSPENDED, mapSesError } from "../src/email/ses";
import { newId, nowIso } from "../src/lib/ids";
import { sendTransactionalEmail } from "../src/queue/handlers/send-transactional";
import { reserveQuota } from "../src/services/quota";
import {
  findPausedFailures,
  requeuePausedFailure,
  requeuePausedFailures,
} from "../scripts/requeue-paused-transactional";
import { FakeQueue, RecordingProvider, seedAccount, seedDomain, testDb } from "./helpers";

// What AWS sent for every SendEmail while the account was shut down on
// 2026-12-20: no dedicated exception, a 400 MessageRejected with this text.
const PAUSED_TEXT =
  "Sending paused for this account. For more information, please check the inbox of the email address associated with your AWS account.";
const pausedSdkError = () =>
  Object.assign(new Error(PAUSED_TEXT), {
    name: "MessageRejected",
    $metadata: { httpStatusCode: 400 },
  });
// The error the handler stored on a row before the pause was classified.
const STORED_PAUSE_ERROR = `MessageRejected: ${PAUSED_TEXT}`;
const SINCE = "2026-12-20T09:45:00.000Z";

let db: Db;
let account: Account;

// A transactional row as POST /v1/emails leaves it: queued, quota reserved.
async function queuedEmail(to: string[] = ["jane@example.com"]): Promise<string> {
  const id = newId("eml");
  const now = nowIso();
  await db.insert(transactionalEmails).values({
    id,
    accountId: account.id,
    fromEmail: "notify@updates.test.co",
    fromName: "Test Co",
    to,
    subject: "Reset your password",
    htmlBody: "<p>Click here</p>",
    status: "queued",
    createdAt: now,
    updatedAt: now,
  });
  expect(await reserveQuota(db, account.id, to.length)).toBe(to.length);
  return id;
}

// A row the old classification failed for good, reservation released.
async function pauseFailedEmail(
  overrides: Partial<typeof transactionalEmails.$inferInsert> = {},
): Promise<string> {
  const id = newId("eml");
  await db.insert(transactionalEmails).values({
    id,
    accountId: account.id,
    fromEmail: "notify@updates.test.co",
    to: ["jane@example.com"],
    subject: "Reset your password",
    htmlBody: "<p>Click here</p>",
    status: "failed",
    error: STORED_PAUSE_ERROR,
    createdAt: "2026-12-20T10:00:00.000Z",
    updatedAt: "2026-12-20T10:00:05.000Z",
    ...overrides,
  });
  return id;
}

const emailRow = async (id: string) =>
  (await db.query.transactionalEmails.findFirst({ where: eq(transactionalEmails.id, id) }))!;

async function usage(): Promise<number> {
  const row = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
  return row!.monthlyEmailSentCount;
}

beforeEach(async () => {
  db = await testDb();
  account = await seedAccount(db);
  await seedDomain(db, account.id); // updates.test.co, verified
});

describe("transactional send while SES has the account paused", () => {
  it("holds the email (queued, reservation kept, no failed event) and sends it once the pause lifts", async () => {
    const id = await queuedEmail();
    const provider = new RecordingProvider();
    // The provider result is the real mapping of the real error.
    const paused = mapSesError(pausedSdkError());
    expect(paused.error?.startsWith(E_ACCOUNT_SUSPENDED)).toBe(true);
    provider.results.set(0, paused);
    const deps = { db, emailProvider: provider };

    await expect(sendTransactionalEmail({ emailId: id, accountId: account.id }, deps)).rejects.toThrow(
      /will retry/,
    );

    expect((await emailRow(id)).status).toBe("queued");
    expect((await emailRow(id)).error).toBeNull();
    expect(await usage()).toBe(1);
    expect(await db.select().from(emailEvents).where(eq(emailEvents.transactionalEmailId, id))).toEqual(
      [],
    );

    // AWS lifts the pause: the retried job claims the same row and sends it once.
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, deps);
    expect((await emailRow(id)).status).toBe("sent");
    expect(await usage()).toBe(1);
  });
});

describe("requeue-paused-transactional script", () => {
  it("finds only rows failed by the pause error since the cutoff", async () => {
    const lost = await pauseFailedEmail();
    await pauseFailedEmail({ error: "MessageRejected: Email address is not verified." });
    await pauseFailedEmail({ error: "blocked by pre-send review: Sending paused for this account" });
    await pauseFailedEmail({ createdAt: "2026-12-20T09:00:00.000Z" });
    await pauseFailedEmail({ status: "sent", error: null });
    await pauseFailedEmail({ htmlBody: null, bodyPrunedAt: nowIso() });

    const found = await findPausedFailures(db, SINCE);
    expect(found.map((r) => r.id)).toEqual([lost]);
    expect(found[0]).toMatchObject({ accountId: account.id, accountName: "Test Co", recipients: 1 });
  });

  it("re-queues with the reservation restored, and a second run changes nothing", async () => {
    const id = await pauseFailedEmail({ to: ["a@example.com", "b@example.com"] });
    const queue = new FakeQueue();
    const rows = await findPausedFailures(db, SINCE);

    const first = await requeuePausedFailures(db, queue, rows, SINCE);
    expect(first).toMatchObject({ requeued: 1, alreadyTaken: 0, noQuota: 0 });
    expect(await emailRow(id)).toMatchObject({ status: "queued", error: null });
    expect(await usage()).toBe(2);
    expect(queue.messages).toEqual([
      { type: "send_transactional", emailId: id, accountId: account.id },
    ]);

    // Second run from the same stale list, and from a fresh read: no new claim,
    // no second reservation, no second job.
    const second = await requeuePausedFailures(db, queue, rows, SINCE);
    expect(second).toMatchObject({ requeued: 0, alreadyTaken: 1 });
    expect(await findPausedFailures(db, SINCE)).toEqual([]);
    expect(await usage()).toBe(2);
    expect(queue.messages).toHaveLength(1);
  });

  it("never produces a second send, even when the job is delivered twice", async () => {
    const id = await pauseFailedEmail();
    const queue = new FakeQueue();
    await requeuePausedFailures(db, queue, await findPausedFailures(db, SINCE), SINCE);

    const provider = new RecordingProvider();
    const deps = { db, emailProvider: provider };
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, deps);
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, deps);
    expect(provider.sent).toHaveLength(1);
    expect((await emailRow(id)).status).toBe("sent");

    // A sent row is out of reach of a later run.
    expect(await requeuePausedFailure(db, id, SINCE)).toBe("already_taken");
    expect((await emailRow(id)).status).toBe("sent");
    expect(await usage()).toBe(1);
  });

  it("leaves the row failed, with nothing reserved, when the account has no quota left", async () => {
    await db
      .update(accounts)
      .set({ monthlyEmailLimit: 1 })
      .where(eq(accounts.id, account.id));
    const id = await pauseFailedEmail({ to: ["a@example.com", "b@example.com"] });
    const queue = new FakeQueue();

    const summary = await requeuePausedFailures(db, queue, await findPausedFailures(db, SINCE), SINCE);
    expect(summary).toMatchObject({ requeued: 0, noQuota: 1 });
    expect(await emailRow(id)).toMatchObject({ status: "failed", error: STORED_PAUSE_ERROR });
    expect(await usage()).toBe(0);
    expect(queue.messages).toEqual([]);
  });
});
