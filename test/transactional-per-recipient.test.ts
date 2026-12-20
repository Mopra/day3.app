import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import type { Account } from "../src/db/schema";
import {
  accounts,
  apiKeys,
  emailEvents,
  sendingDomains,
  suppressionEntries,
  transactionalEmailRecipients,
  transactionalEmails,
} from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import { recordDeadLetter } from "../src/lib/job-log";
import { E_ACCOUNT_SUSPENDED } from "../src/email/ses";
import { computeAccountHealth } from "../src/services/health";
import {
  deriveEmailState,
  deriveEmailStatus,
  publicRecipients,
  summarizeEmailError,
  type RecipientState,
} from "../src/services/transactional-status";
import { FakeQueue, RecordingProvider, seedAccount, seedDomain, testDb } from "./helpers";

// One provider message per recipient of a transactional email. The seams are
// the same as transactional.test.ts and transactional-webhook.test.ts (getDb,
// the queue producer, the rate limiter, the SNS signature validator); the API
// routes, the send handler, the cron sweep and the SES webhook all run real.
let currentDb: Db;
let fakeQueue: FakeQueue;

vi.mock("../src/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/client")>();
  return { ...actual, getDb: () => currentDb };
});
vi.mock("../src/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/rate-limit")>();
  return {
    ...actual,
    checkRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0, limit: 600, remaining: 599 }),
    enforceRateLimit: async () => {},
  };
});
vi.mock("../src/queue/producer", () => ({
  getQueue: () => fakeQueue,
  getRedisConnection: () => {
    throw new Error("no redis in tests");
  },
}));
vi.mock("sns-payload-validator", () => ({
  default: class {
    async validate(raw: string) {
      return JSON.parse(raw);
    }
  },
}));

const { generateApiKey } = await import("../src/api/v1/auth");
const emailsRoute = await import("../app/api/v1/emails/route");
const emailItemRoute = await import("../app/api/v1/emails/[emailId]/route");
const { sendTransactionalEmail } = await import("../src/queue/handlers/send-transactional");
const {
  sweepTransactionalEmails,
  TRANSACTIONAL_GAVE_UP_ERROR,
  TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR,
} = await import("../src/queue/cron");
const sesWebhook = await import("../app/api/webhooks/ses/route");

const URL_EMAILS = "https://day3.app/api/v1/emails";
const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const PAUSED = `${E_ACCOUNT_SUSPENDED}: Sending paused for this account.`;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

let account: Account;
let liveKey: string;

function v1Req(url: string, opts: { method?: string; body?: unknown } = {}): Request {
  const req = new Request(url, {
    method: opts.method ?? "GET",
    headers: {
      authorization: `Bearer ${liveKey}`,
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  Object.defineProperty(req, "nextUrl", { value: new URL(url) });
  return req;
}

const params = (values: Record<string, string>) => ({ params: Promise.resolve(values) }) as never;

// Accepts an email through the real POST /v1/emails and returns its id.
async function accept(to: string[]): Promise<string> {
  const res = await emailsRoute.POST(
    v1Req(URL_EMAILS, {
      method: "POST",
      body: {
        from: "Test Co <notify@updates.test.co>",
        to,
        subject: "Your receipt",
        html: "<p>Thanks</p>",
      },
    }) as never,
    params({}),
  );
  expect(res.status).toBe(200);
  return ((await res.json()) as { id: string }).id;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function detail(id: string): Promise<Record<string, any>> {
  const res = await emailItemRoute.GET(v1Req(`${URL_EMAILS}/${id}`) as never, params({ emailId: id }));
  expect(res.status).toBe(200);
  return (await res.json()) as Record<string, never>;
}

const run = (id: string, provider: RecordingProvider) =>
  sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

async function emailRow(id: string) {
  return (await currentDb.query.transactionalEmails.findFirst({
    where: eq(transactionalEmails.id, id),
  }))!;
}

// Recipient rows as { address: status }, plus the rows themselves.
async function recipientsOf(id: string) {
  const rows = await currentDb
    .select()
    .from(transactionalEmailRecipients)
    .where(eq(transactionalEmailRecipients.emailId, id))
    .orderBy(asc(transactionalEmailRecipients.address));
  return { rows, status: Object.fromEntries(rows.map((r) => [r.address, r.status])) };
}

async function usage(): Promise<number> {
  const row = await currentDb.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
  return row!.monthlyEmailSentCount;
}

function sns(message: Record<string, unknown>): Promise<Response> {
  const req = new Request("http://localhost/api/webhooks/ses", {
    method: "POST",
    body: JSON.stringify({
      Type: "Notification",
      MessageId: "sns-msg",
      TopicArn: "arn:aws:sns:eu-west-1:123456789012:ses-events",
      Message: JSON.stringify(message),
    }),
  });
  return sesWebhook.POST(req as never);
}

async function eventsOf(id: string, type: string) {
  return currentDb
    .select()
    .from(emailEvents)
    .where(and(eq(emailEvents.transactionalEmailId, id), eq(emailEvents.eventType, type as never)));
}

async function suppressedAddresses(): Promise<string[]> {
  const rows = await currentDb
    .select()
    .from(suppressionEntries)
    .where(eq(suppressionEntries.accountId, account.id));
  return rows.map((r) => r.email).sort();
}

// The dead letter the worker records when a send_transactional job runs out of
// retries: the sweep's proof that an email is held by a provider suspension.
async function suspensionDeadLetter(emailId: string): Promise<void> {
  await recordDeadLetter(currentDb, {
    jobType: "send_transactional",
    jobId: newId("job"),
    attemptsMade: 8,
    error: `transactional send will retry: ${PAUSED}`,
    payload: { type: "send_transactional", emailId, accountId: account.id },
  });
}

beforeEach(async () => {
  currentDb = await testDb();
  fakeQueue = new FakeQueue();
  account = await seedAccount(currentDb);
  await seedDomain(currentDb, account.id); // updates.test.co, verified
  const { key, keyHash, keyPrefix } = generateApiKey();
  const now = nowIso();
  await currentDb.insert(apiKeys).values({
    id: newId("key"),
    accountId: account.id,
    name: "test",
    keyHash,
    keyPrefix,
    createdBy: "user_test",
    createdAt: now,
    updatedAt: now,
  });
  liveKey = key;
});

describe("one provider message per recipient", () => {
  it("makes one provider call per recipient, each with its own message id", async () => {
    const to = ["a@example.com", "b@example.com", "c@example.com"];
    const id = await accept(to);
    const provider = new RecordingProvider();

    await run(id, provider);

    // Three calls, each addressed to exactly one person, in `to` order.
    expect(provider.sent.map((m) => m.toEmail)).toEqual(to);

    const { rows, status } = await recipientsOf(id);
    expect(status).toEqual({ "a@example.com": "sent", "b@example.com": "sent", "c@example.com": "sent" });
    const messageIds = rows.map((r) => r.providerMessageId);
    expect(messageIds.every(Boolean)).toBe(true);
    expect(new Set(messageIds).size).toBe(3);
    expect(rows.every((r) => r.accountId === account.id)).toBe(true);

    // One email id for the caller, as before.
    const email = await emailRow(id);
    expect(email.status).toBe("sent");
    expect(email.sentAt).toBeTruthy();
    expect(email.error).toBeNull();

    // One `sent` event per recipient, each carrying that recipient's message id.
    const sent = await eventsOf(id, "sent");
    expect(sent.map((e) => e.email).sort()).toEqual(to);
    expect(new Set(sent.map((e) => e.providerMessageId))).toEqual(new Set(messageIds));
  });

  it("counts quota once per recipient: reserved at accept, not again at send", async () => {
    const id = await accept(["a@example.com", "b@example.com", "c@example.com"]);
    expect(await usage()).toBe(3);

    await run(id, new RecordingProvider());

    expect(await usage()).toBe(3);
    expect((await computeAccountHealth(currentDb, account.id)).attempted).toBe(3);
  });

  it("a redelivered job sends nobody a second time", async () => {
    const id = await accept(["a@example.com", "b@example.com"]);
    const provider = new RecordingProvider();

    await run(id, provider);
    await run(id, provider);
    await run(id, provider);

    expect(provider.sent).toHaveLength(2);
  });

  it("releases one unit for one recipient that fails, and says so on the email", async () => {
    const id = await accept(["a@example.com", "bad@example.com", "c@example.com"]);
    const provider = new RecordingProvider();
    provider.results.set(1, { provider: "ses", status: "failed", error: "MessageRejected: bad address" });

    await run(id, provider);

    // The failure did not stop the recipient after it.
    expect(provider.sent).toHaveLength(3);
    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "bad@example.com": "failed",
      "c@example.com": "sent",
    });
    expect(await usage()).toBe(2);

    // Two went out, so the email is `sent`; the one that did not is named.
    const email = await emailRow(id);
    expect(email.status).toBe("sent");
    expect(email.error).toBe(
      "1 of 3 recipients were not sent: bad@example.com (MessageRejected: bad address)",
    );

    const shown = await detail(id);
    expect(shown.status).toBe("sent");
    expect(shown.recipients).toEqual([
      { email: "a@example.com", status: "sent", error: null },
      { email: "bad@example.com", status: "failed", error: "MessageRejected: bad address" },
      { email: "c@example.com", status: "sent", error: null },
    ]);
  });

  it("suppresses exactly the address the provider refused", async () => {
    const id = await accept(["a@example.com", "listed@example.com"]);
    const provider = new RecordingProvider();
    provider.results.set(1, { provider: "ses", status: "suppressed", error: "on the suppression list" });

    await run(id, provider);

    expect(await suppressedAddresses()).toEqual(["listed@example.com"]);
    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "listed@example.com": "suppressed",
    });
    expect(await usage()).toBe(1);
  });

  it("stops asking the provider once it says the sender identity is gone", async () => {
    const id = await accept(["a@example.com", "b@example.com", "c@example.com"]);
    const provider = new RecordingProvider();
    provider.results.set(0, {
      provider: "ses",
      status: "failed",
      error: "E_SENDER_NOT_VERIFIED: Email address is not verified",
    });

    await run(id, provider);

    expect(provider.sent).toHaveLength(1);
    expect(Object.values((await recipientsOf(id)).status)).toEqual(["failed", "failed", "failed"]);
    expect((await emailRow(id)).status).toBe("failed");
    expect(await usage()).toBe(0);
    const domain = await currentDb.query.sendingDomains.findFirst({
      where: and(eq(sendingDomains.accountId, account.id), eq(sendingDomains.domain, "updates.test.co")),
    });
    expect(domain?.verificationStatus).toBe("failed");
  });

  it("runs the account gates once per email, before anyone is sent", async () => {
    const id = await accept(["a@example.com", "b@example.com"]);
    await currentDb.update(accounts).set({ riskStatus: "paused" }).where(eq(accounts.id, account.id));
    const provider = new RecordingProvider();

    await run(id, provider);

    expect(provider.sent).toHaveLength(0);
    expect((await emailRow(id)).status).toBe("failed");
    expect(Object.values((await recipientsOf(id)).status)).toEqual(["failed", "failed"]);
    expect(await usage()).toBe(0);
    expect(await eventsOf(id, "failed")).toHaveLength(2);
  });
});

describe("a crash between recipients", () => {
  it("sends only the remaining recipients on the retry, and never the one in flight", async () => {
    const to = ["a@example.com", "b@example.com", "c@example.com", "d@example.com"];
    const id = await accept(to);

    // The worker dies inside the third provider call.
    const first = new RecordingProvider();
    first.throwOnCall = 2;
    await expect(run(id, first)).rejects.toThrow("provider exploded");

    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "b@example.com": "sent",
      "c@example.com": "sending", // may or may not have left
      "d@example.com": "queued", // provably never left
    });
    expect((await emailRow(id)).status).toBe("sending");

    // BullMQ's own retry of the job finds the email claimed and does nothing.
    const retry = new RecordingProvider();
    await run(id, retry);
    expect(retry.sent).toHaveLength(0);

    // Not stuck yet: a sweep inside the lock window leaves it alone.
    await sweepTransactionalEmails(currentDb, new FakeQueue(), new Date());
    expect((await emailRow(id)).status).toBe("sending");

    // 15 minutes later the sweep takes it off the dead worker.
    await currentDb
      .update(transactionalEmails)
      .set({ lockedAt: ago(20 * MINUTE) })
      .where(eq(transactionalEmails.id, id));
    const queue = new FakeQueue();
    const swept = await sweepTransactionalEmails(currentDb, queue, new Date());

    expect(swept).toEqual({ failed: 0, requeued: 1 });
    expect(queue.messages).toEqual([{ type: "send_transactional", emailId: id, accountId: account.id }]);
    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "b@example.com": "sent",
      "c@example.com": "failed",
      "d@example.com": "queued",
    });
    expect((await emailRow(id)).status).toBe("queued");
    // The one in flight is handed back to the allowance; the rest stay reserved.
    expect(await usage()).toBe(3);

    // The re-enqueued job sends d, and only d.
    const resumed = new RecordingProvider();
    await run(id, resumed);
    expect(resumed.sent.map((m) => m.toEmail)).toEqual(["d@example.com"]);

    // Across every attempt, each address reached the provider at most once.
    const reached = [...first.sent, ...retry.sent, ...resumed.sent].map((m) => m.toEmail);
    expect(reached).toEqual(["a@example.com", "b@example.com", "d@example.com"]);

    const email = await emailRow(id);
    expect(email.status).toBe("sent");
    expect(email.lockedAt).toBeNull();
    expect(email.error).toContain("1 of 4 recipients were not sent: c@example.com");
    expect(await usage()).toBe(3);
  });

  it("settles a stuck email whose last recipient was the one in flight", async () => {
    const id = await accept(["a@example.com", "b@example.com"]);
    const provider = new RecordingProvider();
    provider.throwOnCall = 1;
    await expect(run(id, provider)).rejects.toThrow();
    await currentDb
      .update(transactionalEmails)
      .set({ lockedAt: ago(20 * MINUTE) })
      .where(eq(transactionalEmails.id, id));

    const queue = new FakeQueue();
    const swept = await sweepTransactionalEmails(currentDb, queue, new Date());

    // Nobody is waiting, so nothing is re-enqueued, and a went out, so the
    // email is not a failure.
    expect(swept).toEqual({ failed: 0, requeued: 0 });
    expect(queue.messages).toEqual([]);
    expect((await recipientsOf(id)).status).toEqual({ "a@example.com": "sent", "b@example.com": "failed" });
    expect((await emailRow(id)).status).toBe("sent");
    expect(await usage()).toBe(1);
  });
});

describe("a provider suspension holds the unsent recipients", () => {
  // a goes out, then the provider refuses b: b and c are held.
  async function heldEmail(): Promise<string> {
    const id = await accept(["a@example.com", "b@example.com", "c@example.com"]);
    const provider = new RecordingProvider();
    provider.results.set(1, { provider: "ses", status: "rate_limited", error: PAUSED });
    await expect(run(id, provider)).rejects.toThrow(/will retry: E_ACCOUNT_SUSPENDED/);
    expect(provider.sent).toHaveLength(2); // a, then the refused attempt at b
    return id;
  }

  it("keeps them queued with their quota, and reports the email as queued", async () => {
    const id = await heldEmail();

    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "b@example.com": "queued",
      "c@example.com": "queued",
    });
    const email = await emailRow(id);
    expect(email.status).toBe("queued");
    expect(email.lockedAt).toBeNull();
    expect(email.sentAt).toBeTruthy(); // a did go out
    expect(await usage()).toBe(3);

    const shown = await detail(id);
    expect(shown.status).toBe("queued");
    expect(shown.recipients.map((r: { status: string }) => r.status)).toEqual(["sent", "queued", "queued"]);
  });

  it("resumes with only the held recipients once the provider recovers", async () => {
    const id = await heldEmail();

    // Still refused on the retry: nothing changes, nobody is sent twice.
    const stillPaused = new RecordingProvider();
    stillPaused.results.set(0, { provider: "ses", status: "rate_limited", error: PAUSED });
    await expect(run(id, stillPaused)).rejects.toThrow(/will retry/);
    expect(stillPaused.sent.map((m) => m.toEmail)).toEqual(["b@example.com"]);

    const recovered = new RecordingProvider();
    await run(id, recovered);

    expect(recovered.sent.map((m) => m.toEmail)).toEqual(["b@example.com", "c@example.com"]);
    expect(Object.values((await recipientsOf(id)).status)).toEqual(["sent", "sent", "sent"]);
    const email = await emailRow(id);
    expect(email.status).toBe("sent");
    expect(email.error).toBeNull();
    expect(await usage()).toBe(3);
    expect(await eventsOf(id, "sent")).toHaveLength(3);
  });

  it("the sweep keeps a held email past 6 hours and re-enqueues it", async () => {
    const id = await heldEmail();
    await suspensionDeadLetter(id);
    await currentDb
      .update(transactionalEmails)
      .set({ createdAt: ago(7 * HOUR), updatedAt: ago(20 * MINUTE) })
      .where(eq(transactionalEmails.id, id));

    const queue = new FakeQueue();
    const swept = await sweepTransactionalEmails(currentDb, queue, new Date());

    expect(swept).toEqual({ failed: 0, requeued: 1 });
    expect(queue.messages).toEqual([{ type: "send_transactional", emailId: id, accountId: account.id }]);
    expect((await emailRow(id)).status).toBe("queued");
    expect(await usage()).toBe(3);
  });

  it("after 24 hours fails only the recipients still held, and keeps what was sent", async () => {
    const id = await heldEmail();
    await suspensionDeadLetter(id);
    await currentDb
      .update(transactionalEmails)
      .set({ createdAt: ago(25 * HOUR) })
      .where(eq(transactionalEmails.id, id));

    await sweepTransactionalEmails(currentDb, new FakeQueue(), new Date());

    const { rows, status } = await recipientsOf(id);
    expect(status).toEqual({
      "a@example.com": "sent",
      "b@example.com": "failed",
      "c@example.com": "failed",
    });
    expect(rows[1].error).toBe(TRANSACTIONAL_PROVIDER_UNAVAILABLE_ERROR);
    // a was delivered to the provider, so the email is not rewritten as failed.
    const email = await emailRow(id);
    expect(email.status).toBe("sent");
    expect(email.error).toContain("2 of 3 recipients were not sent");
    // Two units back, one kept for the message that went out.
    expect(await usage()).toBe(1);

    // A job that arrives late finds nothing to send.
    const late = new RecordingProvider();
    await run(id, late);
    expect(late.sent).toHaveLength(0);
  });

  it("a held email that never sent anyone fails whole at 6 hours without suspension evidence", async () => {
    const id = await accept(["a@example.com", "b@example.com"]);
    const provider = new RecordingProvider();
    provider.results.set(0, { provider: "ses", status: "transient", error: "ECONNREFUSED" });
    await expect(run(id, provider)).rejects.toThrow(/will retry/);
    await currentDb
      .update(transactionalEmails)
      .set({ createdAt: ago(7 * HOUR) })
      .where(eq(transactionalEmails.id, id));

    const swept = await sweepTransactionalEmails(currentDb, new FakeQueue(), new Date());

    expect(swept.failed).toBe(1);
    const email = await emailRow(id);
    expect(email.status).toBe("failed");
    expect(email.error).toBe(TRANSACTIONAL_GAVE_UP_ERROR);
    expect(Object.values((await recipientsOf(id)).status)).toEqual(["failed", "failed"]);
    expect(await usage()).toBe(0);
  });

  it("an account paused during the hold fails the held recipients and keeps the sent one", async () => {
    const id = await heldEmail();
    await currentDb.update(accounts).set({ riskStatus: "paused" }).where(eq(accounts.id, account.id));

    const provider = new RecordingProvider();
    await run(id, provider);

    expect(provider.sent).toHaveLength(0);
    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "b@example.com": "failed",
      "c@example.com": "failed",
    });
    expect((await emailRow(id)).status).toBe("sent");
    expect(await usage()).toBe(1);
  });
});

describe("SES notifications map to exactly one recipient", () => {
  const to = ["a@example.com", "b@example.com", "c@example.com"];

  async function sentEmail() {
    const id = await accept(to);
    await run(id, new RecordingProvider());
    const { rows } = await recipientsOf(id);
    const messageId = Object.fromEntries(rows.map((r) => [r.address, r.providerMessageId!]));
    return { id, messageId };
  }

  it("a complaint is one recipient, one event, one suppression and counts as one", async () => {
    const { id, messageId } = await sentEmail();
    // Even if a notification listed every address of the email, the message it
    // names has one recipient, and that is who it is about.
    const notification = {
      eventType: "Complaint",
      mail: { messageId: messageId["b@example.com"], destination: ["b@example.com"] },
      complaint: {
        feedbackId: "fb-1",
        complainedRecipients: to.map((emailAddress) => ({ emailAddress })),
      },
    };

    expect((await sns(notification)).status).toBe(200);
    expect((await sns(notification)).status).toBe(200); // SNS redelivery

    const complaints = await eventsOf(id, "complaint");
    expect(complaints).toHaveLength(1);
    expect(complaints[0].email).toBe("b@example.com");
    expect(complaints[0].providerMessageId).toBe(messageId["b@example.com"]);

    expect(await suppressedAddresses()).toEqual(["b@example.com"]);
    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "sent",
      "b@example.com": "complained",
      "c@example.com": "sent",
    });

    // One complaint against three sends: not three.
    const health = await computeAccountHealth(currentDb, account.id);
    expect(health.complained).toBe(1);
    expect(health.attempted).toBe(3);

    const email = await emailRow(id);
    expect(email.status).toBe("complained");
    expect(email.complainedAt).toBeTruthy();
  });

  it("a hard bounce suppresses that one address and leaves the others delivered", async () => {
    const { id, messageId } = await sentEmail();

    for (const address of ["a@example.com", "c@example.com"]) {
      await sns({
        eventType: "Delivery",
        mail: { messageId: messageId[address], destination: [address] },
        delivery: { recipients: [address] },
      });
    }
    // Delivered to two of three: not `delivered` until everyone accepted is.
    expect((await emailRow(id)).status).toBe("sent");

    await sns({
      eventType: "Bounce",
      mail: { messageId: messageId["b@example.com"], destination: ["b@example.com"] },
      bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "b@example.com" }] },
    });

    expect(await suppressedAddresses()).toEqual(["b@example.com"]);
    expect((await recipientsOf(id)).status).toEqual({
      "a@example.com": "delivered",
      "b@example.com": "bounced",
      "c@example.com": "delivered",
    });
    const email = await emailRow(id);
    expect(email.status).toBe("bounced");
    expect(email.deliveredAt).toBeTruthy();
    expect(email.bouncedAt).toBeTruthy();
    expect((await computeAccountHealth(currentDb, account.id)).bounced).toBe(1);

    const shown = await detail(id);
    expect(shown.recipients.map((r: { status: string }) => r.status)).toEqual([
      "delivered",
      "bounced",
      "delivered",
    ]);
    expect(
      shown.events.filter((e: { type: string }) => e.type === "bounce").map((e: { email: string }) => e.email),
    ).toEqual(["b@example.com"]);
  });

  it("becomes delivered once every recipient is, and a soft bounce changes nothing", async () => {
    const { id, messageId } = await sentEmail();
    await sns({
      eventType: "Bounce",
      mail: { messageId: messageId["a@example.com"] },
      bounce: { bounceType: "Transient", bouncedRecipients: [{ emailAddress: "a@example.com" }] },
    });
    expect(await suppressedAddresses()).toEqual([]);
    expect((await recipientsOf(id)).status["a@example.com"]).toBe("sent");

    for (const address of to) {
      await sns({ eventType: "Delivery", mail: { messageId: messageId[address] }, delivery: {} });
    }
    expect((await emailRow(id)).status).toBe("delivered");
    expect(await eventsOf(id, "delivery")).toHaveLength(3);
  });
});

describe("emails from before per-recipient delivery", () => {
  // A row exactly as the old code wrote it: no recipient rows.
  async function legacyRow(values: Partial<typeof transactionalEmails.$inferInsert>): Promise<string> {
    const id = newId("eml");
    const now = nowIso();
    await currentDb.insert(transactionalEmails).values({
      id,
      accountId: account.id,
      fromEmail: "notify@updates.test.co",
      to: ["a@example.com", "b@example.com"],
      subject: "Old email",
      htmlBody: "<p>hi</p>",
      status: "queued",
      createdAt: now,
      updatedAt: now,
      ...values,
    });
    return id;
  }

  it("an email already sent as one message still reads, with no per-recipient guess", async () => {
    const id = await legacyRow({
      status: "delivered",
      provider: "ses",
      providerMessageId: "legacy-shared-message-id",
      sentAt: nowIso(),
      deliveredAt: nowIso(),
    });

    const shown = await detail(id);
    expect(shown.status).toBe("delivered");
    expect(shown.to).toEqual(["a@example.com", "b@example.com"]);
    expect(shown.recipients).toBeNull();

    // A late complaint on the shared message still takes the old weighted
    // path: one report that cannot be pinned on either address.
    await sns({
      eventType: "Complaint",
      mail: { messageId: "legacy-shared-message-id" },
      complaint: {
        feedbackId: "fb-legacy",
        complainedRecipients: [{ emailAddress: "a@example.com" }, { emailAddress: "b@example.com" }],
      },
    });
    const complaints = await eventsOf(id, "complaint");
    expect(complaints).toHaveLength(1);
    expect(complaints[0].email).toBeNull();
    expect(await suppressedAddresses()).toEqual([]);
    expect((await emailRow(id)).status).toBe("complained");
    expect((await computeAccountHealth(currentDb, account.id)).complained).toBe(2);
    // The old row was not given recipient rows by any of this.
    expect((await recipientsOf(id)).rows).toHaveLength(0);
  });

  it("an email queued before the deploy sends afterwards, one message per recipient", async () => {
    const id = await legacyRow({ status: "queued" });
    expect((await detail(id)).recipients).toEqual([
      { email: "a@example.com", status: "queued", error: null },
      { email: "b@example.com", status: "queued", error: null },
    ]);

    const provider = new RecordingProvider();
    await run(id, provider);

    expect(provider.sent.map((m) => m.toEmail)).toEqual(["a@example.com", "b@example.com"]);
    expect(Object.values((await recipientsOf(id)).status)).toEqual(["sent", "sent"]);
    expect((await emailRow(id)).status).toBe("sent");
  });

  it("an email an old worker left stuck in sending fails whole, as it always did", async () => {
    await currentDb.update(accounts).set({ monthlyEmailSentCount: 2 }).where(eq(accounts.id, account.id));
    const id = await legacyRow({ status: "sending", lockedAt: ago(20 * MINUTE) });

    const swept = await sweepTransactionalEmails(currentDb, new FakeQueue(), new Date());

    expect(swept).toEqual({ failed: 1, requeued: 0 });
    expect((await emailRow(id)).status).toBe("failed");
    expect(await usage()).toBe(0);
    expect((await detail(id)).recipients.map((r: { status: string }) => r.status)).toEqual(["failed", "failed"]);
  });
});

describe("re-queueing emails the provider pause failed", () => {
  it("puts failed recipient rows back in the queue with their email", async () => {
    const { requeuePausedFailure } = await import("../scripts/requeue-paused-transactional");
    const id = await accept(["a@example.com", "b@example.com"]);
    // The pause as it looked before it was read as a suspension: a terminal
    // rejection for every recipient.
    const paused = new RecordingProvider();
    const rejection = {
      provider: "ses" as const,
      status: "failed" as const,
      error: "MessageRejected: Sending paused for this account. For more information, contact AWS.",
    };
    paused.results.set(0, rejection);
    paused.results.set(1, rejection);
    await run(id, paused);
    expect((await emailRow(id)).status).toBe("failed");
    expect(await usage()).toBe(0);

    expect(await requeuePausedFailure(currentDb, id, ago(HOUR))).toBe("requeued");
    expect(await usage()).toBe(2);
    expect(Object.values((await recipientsOf(id)).status)).toEqual(["queued", "queued"]);

    const recovered = new RecordingProvider();
    await run(id, recovered);
    expect(recovered.sent.map((m) => m.toEmail)).toEqual(["a@example.com", "b@example.com"]);
    expect((await emailRow(id)).status).toBe("sent");
    expect(await usage()).toBe(2);
  });
});

describe("deriving the email from its recipients", () => {
  it("waits while anyone is queued or sending, and has nothing to say without rows", () => {
    expect(deriveEmailStatus([])).toBeNull();
    expect(deriveEmailStatus(["sent", "queued"])).toBeNull();
    expect(deriveEmailStatus(["sent", "sending"])).toBeNull();
  });

  it("is sent when all are sent, delivered only when all accepted are delivered", () => {
    expect(deriveEmailStatus(["sent", "sent"])).toBe("sent");
    expect(deriveEmailStatus(["delivered", "sent"])).toBe("sent");
    expect(deriveEmailStatus(["delivered", "delivered"])).toBe("delivered");
    expect(deriveEmailStatus(["delivered", "failed"])).toBe("delivered");
  });

  it("one bounce or complaint marks the email, complaint first", () => {
    expect(deriveEmailStatus(["delivered", "bounced", "sent"])).toBe("bounced");
    expect(deriveEmailStatus(["bounced", "complained", "delivered"])).toBe("complained");
  });

  it("is failed or suppressed only when nobody was accepted", () => {
    expect(deriveEmailStatus(["failed", "failed"])).toBe("failed");
    expect(deriveEmailStatus(["suppressed", "suppressed"])).toBe("suppressed");
    expect(deriveEmailStatus(["suppressed", "failed"])).toBe("failed");
    expect(deriveEmailStatus(["sent", "failed", "suppressed"])).toBe("sent");
  });

  const state = (address: string, over: Partial<RecipientState>): RecipientState => ({
    address,
    status: "sent",
    error: null,
    provider: null,
    providerMessageId: null,
    sentAt: null,
    deliveredAt: null,
    bouncedAt: null,
    complainedAt: null,
    ...over,
  });

  it("keeps a single shared reason as it is, and lists a partial failure", () => {
    expect(summarizeEmailError([state("a@x.co", {})])).toBeNull();
    expect(summarizeEmailError([state("a@x.co", { status: "failed", error: "MessageRejected" })])).toBe(
      "MessageRejected",
    );
    expect(
      summarizeEmailError([
        state("a@x.co", {}),
        state("b@x.co", { status: "suppressed", error: "on the list" }),
      ]),
    ).toBe("1 of 2 recipients were not sent: b@x.co (on the list)");
  });

  it("takes dates from the first time each thing happened, and the first message id", () => {
    const derived = deriveEmailState([
      state("a@x.co", { provider: "ses", providerMessageId: "m1", sentAt: "2026-12-20T10:00:05.000Z" }),
      state("b@x.co", {
        status: "delivered",
        provider: "ses",
        providerMessageId: "m2",
        sentAt: "2026-12-20T10:00:01.000Z",
        deliveredAt: "2026-12-20T10:00:09.000Z",
      }),
    ]);
    expect(derived).toMatchObject({
      status: "sent",
      error: null,
      providerMessageId: "m1",
      sentAt: "2026-12-20T10:00:01.000Z",
      deliveredAt: "2026-12-20T10:00:09.000Z",
      bouncedAt: null,
    });
  });

  it("states per-recipient status only when it can be known", () => {
    const to = ["a@x.co", "b@x.co"];
    expect(publicRecipients({ to, status: "delivered", error: null }, [])).toBeNull();
    expect(publicRecipients({ to, status: "sending", error: null }, [])).toEqual([
      { email: "a@x.co", status: "queued", error: null },
      { email: "b@x.co", status: "queued", error: null },
    ]);
    // Rows win, in `to` order, and a claimed recipient still reads as queued.
    expect(
      publicRecipients({ to, status: "sending", error: null }, [
        { address: "b@x.co", status: "sending", error: null },
        { address: "a@x.co", status: "sent", error: null },
      ]),
    ).toEqual([
      { email: "a@x.co", status: "sent", error: null },
      { email: "b@x.co", status: "queued", error: null },
    ]);
  });
});
