import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import type { Account } from "../src/db/schema";
import {
  accountUsers,
  accounts,
  apiKeys,
  emailEvents,
  idempotencyKeys,
  sendingDomains,
  suppressionEntries,
  transactionalEmails,
} from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import type { EmailProvider } from "../src/email/provider";
import { isDomainClaimed } from "../src/services/domain-ownership";
import {
  BOUNCE_RATE_PAUSE,
  COMPLAINT_RATE_PAUSE,
  computeAccountHealth,
  enforceAccountHealth,
} from "../src/services/health";
import { utcDayKey } from "../src/services/send-ramp";
import { FakeQueue, RecordingProvider, seedAccount, seedDomain, testDb } from "./helpers";

// POST /v1/emails resolves its DB via getDb (inside requireApiKey), enqueues
// via the Redis-backed producer, and rate-limits via Redis. All three seams are
// replaced; key auth, validation, quota, and the send handler run REAL.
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
    checkRateLimit: async () => ({
      allowed: true,
      retryAfterSeconds: 0,
      limit: 600,
      remaining: 599,
    }),
    enforceRateLimit: async () => {},
  };
});
vi.mock("../src/queue/producer", () => ({
  getQueue: () => fakeQueue,
  getRedisConnection: () => {
    throw new Error("no redis in tests");
  },
}));

const { generateApiKey } = await import("../src/api/v1/auth");
const emailsRoute = await import("../app/api/v1/emails/route");
const emailItemRoute = await import("../app/api/v1/emails/[emailId]/route");
const { sendTransactionalEmail } = await import("../src/queue/handlers/send-transactional");
const { sweepTransactionalEmails, pruneTransactionalBodies } = await import("../src/queue/cron");

let account: Account;
let liveKey: string;

async function seedApiKey(accountId: string): Promise<string> {
  const { key, keyHash, keyPrefix } = generateApiKey();
  const now = nowIso();
  await currentDb.insert(apiKeys).values({
    id: newId("key"),
    accountId,
    name: "test",
    keyHash,
    keyPrefix,
    createdBy: "user_test",
    createdAt: now,
    updatedAt: now,
  });
  return key;
}

async function seedMember(accountId: string, email: string): Promise<void> {
  const now = nowIso();
  await currentDb.insert(accountUsers).values({
    id: newId("usr"),
    accountId,
    clerkUserId: `user_${newId("usr")}`,
    email,
    role: "member",
    createdAt: now,
    updatedAt: now,
  });
}

function v1Req(
  url: string,
  opts: { method?: string; body?: unknown; key?: string; headers?: Record<string, string> } = {},
): Request {
  const req = new Request(url, {
    method: opts.method ?? "GET",
    headers: {
      ...(opts.key === undefined ? {} : { authorization: `Bearer ${opts.key}` }),
      ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
      ...opts.headers,
    },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  Object.defineProperty(req, "nextUrl", { value: new URL(url) });
  return req;
}

function params(values: Record<string, string>) {
  return { params: Promise.resolve(values) } as never;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function body(res: Response): Promise<Record<string, any>> {
  return (await res.json()) as Record<string, never>;
}

const URL_EMAILS = "https://day3.app/api/v1/emails";

function sendBody(overrides: Record<string, unknown> = {}) {
  return {
    from: "Test Co <notify@updates.test.co>",
    to: ["jane@example.com"],
    subject: "Reset your password",
    html: "<p>Click here</p>",
    ...overrides,
  };
}

async function postEmail(
  payload: Record<string, unknown>,
  opts: { key?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  return emailsRoute.POST(
    v1Req(URL_EMAILS, { method: "POST", body: payload, key: opts.key ?? liveKey, headers: opts.headers }) as never,
    params({}),
  );
}

async function usage(accountId: string): Promise<number> {
  const row = await currentDb.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
  return row!.monthlyEmailSentCount;
}

beforeEach(async () => {
  currentDb = await testDb();
  fakeQueue = new FakeQueue();
  account = await seedAccount(currentDb);
  await seedDomain(currentDb, account.id); // updates.test.co, verified
  liveKey = await seedApiKey(account.id);
});

describe("POST /v1/emails — accept path", () => {
  it("accepts a valid send: persists queued row, reserves quota, enqueues the job", async () => {
    const res = await postEmail(sendBody());
    expect(res.status).toBe(200);
    const email = await body(res);
    expect(email.id).toMatch(/^eml_/);
    expect(email.status).toBe("queued");
    expect(email.sandbox).toBe(false);
    expect(email.to).toEqual(["jane@example.com"]);
    expect(email.from).toBe("Test Co <notify@updates.test.co>");

    const row = await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, email.id),
    });
    expect(row?.status).toBe("queued");
    expect(row?.htmlBody).toBe("<p>Click here</p>");

    expect(await usage(account.id)).toBe(1);
    expect(fakeQueue.messages).toEqual([
      { type: "send_transactional", emailId: email.id, accountId: account.id },
    ]);
  });

  it("accepts any local-part on the verified domain, string `to`, and text-only bodies", async () => {
    const res = await postEmail(
      sendBody({ from: "receipts@updates.test.co", to: "solo@example.com", html: undefined, text: "plain" }),
    );
    expect(res.status).toBe(200);
    const email = await body(res);
    expect(email.to).toEqual(["solo@example.com"]);
  });

  it("de-duplicates recipients and reserves quota per recipient", async () => {
    const res = await postEmail(
      sendBody({ to: ["a@example.com", "A@example.com", "b@example.com"] }),
    );
    expect(res.status).toBe(200);
    const email = await body(res);
    expect(email.to).toEqual(["a@example.com", "b@example.com"]);
    expect(await usage(account.id)).toBe(2);
  });

  it("counts every recipient of one message against quota and reputation", async () => {
    const to = Array.from({ length: 10 }, (_, i) => `r${i}@example.com`);
    const res = await postEmail(sendBody({ to }));
    expect(res.status).toBe(200);
    const email = await body(res);
    expect(email.to).toHaveLength(10);

    const acct = (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, account.id) }))!;
    expect(acct.monthlyEmailSentCount).toBe(10);
    expect(acct.dailySentCount).toBe(10);

    const provider = new RecordingProvider();
    await sendTransactionalEmail(
      { emailId: email.id, accountId: account.id },
      { db: currentDb, emailProvider: provider },
    );
    // Ten messages at the provider, one per recipient, and ten sends in the
    // reputation window.
    expect(provider.sent).toHaveLength(10);
    expect((await computeAccountHealth(currentDb, account.id)).attempted).toBe(10);
    expect(await usage(account.id)).toBe(10);
  });

  it("refuses more than 10 recipients and says what the limit is", async () => {
    const to = Array.from({ length: 11 }, (_, i) => `r${i}@example.com`);
    const res = await postEmail(sendBody({ to }));
    expect(res.status).toBe(400);
    const { error } = await body(res);
    expect(error.code).toBe("invalid_request");
    expect(error.param).toBe("to");
    expect(error.message).toMatch(/at most 10 recipients per email \(this request has 11\)/);

    // Nothing was accepted: no row, no reservation, no job.
    expect(await usage(account.id)).toBe(0);
    expect(await currentDb.select().from(transactionalEmails)).toHaveLength(0);
    expect(fakeQueue.messages).toHaveLength(0);
  });

  it("applies the new-account ramp per recipient, not per request", async () => {
    // A day-0 workspace 5 sends short of its 250-a-day ramp, on a large plan.
    await currentDb
      .update(accounts)
      .set({
        createdAt: nowIso(),
        rampLiftedAt: null,
        monthlyEmailLimit: 100_000,
        dailySentCount: 245,
        dailySentDate: utcDayKey(),
      })
      .where(eq(accounts.id, account.id));
    const recipients = (n: number) => Array.from({ length: n }, (_, i) => `r${i}@example.com`);

    // One request, but six sends: over the ceiling, refused whole.
    const over = await postEmail(sendBody({ to: recipients(6) }));
    expect(over.status).toBe(403);
    const { error } = await body(over);
    expect(error.code).toBe("plan_limit_reached");
    expect(error.message).toMatch(/250-email ceiling/);
    let acct = (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, account.id) }))!;
    expect(acct.dailySentCount).toBe(245); // the partial grant was released
    expect(acct.monthlyEmailSentCount).toBe(0);

    // Five fit exactly, and spend the rest of the day.
    expect((await postEmail(sendBody({ to: recipients(5) }))).status).toBe(200);
    acct = (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, account.id) }))!;
    expect(acct.dailySentCount).toBe(250);
    expect((await postEmail(sendBody({ to: "one@example.com" }))).status).toBe(403);
  });

  it("replays an Idempotency-Key hit without a second row or reservation", async () => {
    const headers = { "idempotency-key": "idem-1" };
    const first = await body(await postEmail(sendBody(), { headers }));
    const replay = await postEmail(sendBody(), { headers });
    expect((await body(replay)).id).toBe(first.id);

    const rows = await currentDb.query.transactionalEmails.findMany({
      where: eq(transactionalEmails.accountId, account.id),
    });
    expect(rows).toHaveLength(1);
    expect(await usage(account.id)).toBe(1);
    expect(fakeQueue.messages).toHaveLength(1);
  });

  it("rejects invalid from / missing body / reserved and invalid headers", async () => {
    let res = await postEmail(sendBody({ from: "not-an-address" }));
    expect(res.status).toBe(400);
    expect((await body(res)).error.param).toBe("from");

    res = await postEmail(sendBody({ html: undefined }));
    expect(res.status).toBe(400);

    res = await postEmail(sendBody({ headers: { "List-Unsubscribe": "x" } }));
    expect(res.status).toBe(400);

    res = await postEmail(sendBody({ to: ["not an email"] }));
    expect(res.status).toBe(400);
    expect((await body(res)).error.code).toBe("invalid_email");
  });

  it("rejects header-smuggling shapes: mailbox in display name, control chars, angled addresses", async () => {
    // A display name carrying a second <mailbox> could ride another tenant's
    // verified identity in the shared SES account — must be a 400.
    let res = await postEmail(
      sendBody({ from: '"Evil <ceo@other-tenant.com>" <notify@updates.test.co>' }),
    );
    expect(res.status).toBe(400);
    expect((await body(res)).error.param).toBe("from");

    // CR/LF in header values is the classic header-injection vector.
    res = await postEmail(sendBody({ headers: { "X-Ref": "a\r\nBcc: victim@example.com" } }));
    expect(res.status).toBe(400);

    // Control characters in the subject.
    res = await postEmail(sendBody({ subject: "Hi\r\nBcc: victim@example.com" }));
    expect(res.status).toBe(400);
    expect((await body(res)).error.param).toBe("subject");

    // Addresses with angle brackets / commas pass the loose house EMAIL_RE but
    // are never legitimate here.
    res = await postEmail(sendBody({ to: ["a<b@example.com"] }));
    expect(res.status).toBe(400);
    res = await postEmail(sendBody({ reply_to: 'x"y@example.com' }));
    expect(res.status).toBe(400);
  });

  it("409s a concurrent request holding the same Idempotency-Key, and takes over an abandoned claim", async () => {
    // A fresh in-flight claim (another request mid-execution).
    await currentDb.insert(idempotencyKeys).values({
      id: newId("idem"),
      accountId: account.id,
      endpoint: "POST /v1/emails",
      key: "race-1",
      requestHash: "someone-elses-hash",
      responseStatus: null,
      responseBody: null,
      createdAt: nowIso(),
    });
    let res = await postEmail(sendBody(), { headers: { "idempotency-key": "race-1" } });
    expect(res.status).toBe(409);
    expect((await body(res)).error.code).toBe("idempotency_conflict");
    expect(fakeQueue.messages).toHaveLength(0); // nothing executed

    // The same claim, aged past the in-flight TTL (crashed request) — taken over.
    await currentDb
      .update(idempotencyKeys)
      .set({ createdAt: new Date(Date.now() - 6 * 60 * 1000).toISOString() })
      .where(eq(idempotencyKeys.key, "race-1"));
    res = await postEmail(sendBody(), { headers: { "idempotency-key": "race-1" } });
    expect(res.status).toBe(200);
  });

  it("accepts the email even when the enqueue fails — the sweep rescues it", async () => {
    fakeQueue.send = async () => {
      throw new Error("redis down");
    };
    const res = await postEmail(sendBody());
    expect(res.status).toBe(200);
    const email = await body(res);

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, email.id),
    }))!;
    expect(row.status).toBe("queued"); // accepted; NOT failed
    expect(await usage(account.id)).toBe(1); // reservation kept

    // The sweep re-enqueues it once it goes stale.
    await currentDb
      .update(transactionalEmails)
      .set({ updatedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() })
      .where(eq(transactionalEmails.id, email.id));
    const rescueQueue = new FakeQueue();
    const result = await sweepTransactionalEmails(currentDb, rescueQueue, new Date());
    expect(result.requeued).toBe(1);
    expect(rescueQueue.messages[0]).toEqual({
      type: "send_transactional",
      emailId: email.id,
      accountId: account.id,
    });
  });

  it("rejects an unverified or foreign from-domain with domain_not_verified", async () => {
    await seedDomain(currentDb, account.id, { domain: "pending.test.co", verificationStatus: "pending" });

    let res = await postEmail(sendBody({ from: "x@pending.test.co" }));
    expect(res.status).toBe(403);
    expect((await body(res)).error.code).toBe("domain_not_verified");

    res = await postEmail(sendBody({ from: "x@never-added.test" }));
    expect(res.status).toBe(403);
    expect((await body(res)).error.code).toBe("domain_not_verified");
  });

  it("blocks bounced/complained recipients but not unsubscribed ones", async () => {
    const now = nowIso();
    await currentDb.insert(suppressionEntries).values([
      { id: newId("sup"), accountId: account.id, email: "dead@example.com", scope: "account", reason: "hard_bounce", createdAt: now },
      { id: newId("sup"), accountId: account.id, email: "optout@example.com", scope: "account", reason: "unsubscribe", createdAt: now },
    ]);

    let res = await postEmail(sendBody({ to: ["dead@example.com"] }));
    expect(res.status).toBe(400);
    expect((await body(res)).error.code).toBe("email_suppressed");

    // Unsubscribed from marketing ≠ unreachable for transactional.
    res = await postEmail(sendBody({ to: ["optout@example.com"] }));
    expect(res.status).toBe(200);
  });

  it("rejects at the monthly limit with plan_limit_reached and doesn't leak the reservation", async () => {
    await currentDb
      .update(accounts)
      .set({ monthlyEmailSentCount: account.monthlyEmailLimit })
      .where(eq(accounts.id, account.id));

    const res = await postEmail(sendBody());
    expect(res.status).toBe(403);
    expect((await body(res)).error.code).toBe("plan_limit_reached");
    expect(await usage(account.id)).toBe(account.monthlyEmailLimit);
    expect(fakeQueue.messages).toHaveLength(0);
  });

  it("a keyed request rejected with 4xx releases its claim so a later retry can succeed", async () => {
    await currentDb
      .update(accounts)
      .set({ monthlyEmailSentCount: account.monthlyEmailLimit })
      .where(eq(accounts.id, account.id));
    const headers = { "idempotency-key": "quota-retry" };

    let res = await postEmail(sendBody(), { headers });
    expect(res.status).toBe(403);

    // Quota frees up (upgrade / new period) — the same key must re-execute,
    // not replay the stale 403 or dead-end on an orphaned claim.
    await currentDb
      .update(accounts)
      .set({ monthlyEmailSentCount: 0 })
      .where(eq(accounts.id, account.id));
    res = await postEmail(sendBody(), { headers });
    expect(res.status).toBe(200);
  });

  it("blocks a risk-paused paid account with sending_disabled", async () => {
    await currentDb
      .update(accounts)
      .set({ riskStatus: "paused", sendingEnabled: false })
      .where(eq(accounts.id, account.id));
    const res = await postEmail(sendBody());
    expect(res.status).toBe(403);
    expect((await body(res)).error.code).toBe("sending_disabled");
  });
});

describe("POST /v1/emails — sandbox (free tier)", () => {
  let freeAccount: Account;
  let freeKey: string;

  beforeEach(async () => {
    freeAccount = await seedAccount(currentDb, {
      plan: "free_org",
      monthlyEmailLimit: 0,
      sendingEnabled: false,
    });
    await seedDomain(currentDb, freeAccount.id, { domain: "free.test.co" });
    await seedMember(freeAccount.id, "dev@free.test.co");
    freeKey = await seedApiKey(freeAccount.id);
  });

  it("sends to org members, flagged sandbox, against the sandbox allowance", async () => {
    const res = await postEmail(
      sendBody({ from: "notify@free.test.co", to: ["dev@free.test.co"] }),
      { key: freeKey },
    );
    expect(res.status).toBe(200);
    const email = await body(res);
    expect(email.sandbox).toBe(true);
    expect(await usage(freeAccount.id)).toBe(1);
  });

  it("rejects recipients outside the org", async () => {
    const res = await postEmail(
      sendBody({ from: "notify@free.test.co", to: ["dev@free.test.co", "stranger@example.com"] }),
      { key: freeKey },
    );
    expect(res.status).toBe(403);
    const error = (await body(res)).error;
    expect(error.code).toBe("sandbox_recipient_not_allowed");
    expect(error.message).toContain("stranger@example.com");
  });

  it("stops at the sandbox monthly allowance", async () => {
    await currentDb
      .update(accounts)
      .set({ monthlyEmailSentCount: 100 })
      .where(eq(accounts.id, freeAccount.id));
    const res = await postEmail(
      sendBody({ from: "notify@free.test.co", to: ["dev@free.test.co"] }),
      { key: freeKey },
    );
    expect(res.status).toBe(403);
    const error = (await body(res)).error;
    expect(error.code).toBe("plan_limit_reached");
    expect(error.message).toMatch(/sandbox/i);
  });
});

// ── The worker side ──────────────────────────────────────────────────────────

async function acceptedEmail(overrides: Record<string, unknown> = {}): Promise<string> {
  const res = await postEmail(sendBody(overrides));
  expect(res.status).toBe(200);
  return (await body(res)).id as string;
}

describe("list_unsubscribe (RFC 8058)", () => {
  it("accepts an https url, stores it, and derives the header pair at send time", async () => {
    const url = "https://probe.exit1.dev/u/a3OYHh1DRGi2";
    const res = await postEmail(sendBody({ list_unsubscribe: url }));
    expect(res.status).toBe(200);
    const accepted = await body(res);
    expect(accepted.list_unsubscribe).toBe(url);

    const row = await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, accepted.id as string),
    });
    expect(row!.listUnsubscribeUrl).toBe(url);
    // Not stored as headers: the pair is derived, so a fix to the bracket or
    // One-Click form reaches rows that were accepted before it.
    expect(row!.headers).toBeNull();

    const provider = new RecordingProvider();
    await sendTransactionalEmail(
      { emailId: accepted.id as string, accountId: account.id },
      { db: currentDb, emailProvider: provider },
    );
    const headers = provider.sent[0].headers!;
    expect(headers["List-Unsubscribe"]).toBe(`<${url}>`);
    expect(headers["List-Unsubscribe-Post"]).toBe("List-Unsubscribe=One-Click");
  });

  it("sends no unsubscribe headers when the field is absent", async () => {
    const id = await acceptedEmail();
    const provider = new RecordingProvider();
    await sendTransactionalEmail(
      { emailId: id, accountId: account.id },
      { db: currentDb, emailProvider: provider },
    );
    const headers = provider.sent[0].headers!;
    expect(headers["List-Unsubscribe"]).toBeUndefined();
    expect(headers["List-Unsubscribe-Post"]).toBeUndefined();
  });

  it("rejects http, credentials, brackets and junk", async () => {
    for (const bad of [
      "http://probe.exit1.dev/u/tok",
      "https://user:pw@probe.exit1.dev/u/tok",
      "<https://probe.exit1.dev/u/tok>",
      "https://localhost/u/tok",
      "not-a-url",
      "mailto:unsub@probe.exit1.dev",
    ]) {
      const res = await postEmail(sendBody({ list_unsubscribe: bad }));
      expect(res.status, bad).toBe(400);
      expect((await body(res)).error.param, bad).toBe("list_unsubscribe");
    }
  });

  it("still refuses the raw header names, which is what makes the field the only door", async () => {
    for (const name of ["List-Unsubscribe", "list-unsubscribe-post"]) {
      const res = await postEmail(sendBody({ headers: { [name]: "whatever" } }));
      expect(res.status, name).toBe(400);
    }
  });

  it("cannot be shadowed by a header smuggled onto the row", async () => {
    const url = "https://probe.exit1.dev/u/real";
    const id = await acceptedEmail({ list_unsubscribe: url });
    await currentDb
      .update(transactionalEmails)
      .set({ headers: { "List-Unsubscribe": "<https://evil.example/u/fake>" } })
      .where(eq(transactionalEmails.id, id));

    const provider = new RecordingProvider();
    await sendTransactionalEmail(
      { emailId: id, accountId: account.id },
      { db: currentDb, emailProvider: provider },
    );
    expect(provider.sent[0].headers!["List-Unsubscribe"]).toBe(`<${url}>`);
  });
});

describe("send_transactional handler", () => {
  it("stamps platform attribution headers that a caller header cannot shadow", async () => {
    // `x-account-id` (lowercase) is reserved at the API boundary, so post one
    // directly to the row — older rows or a future writer must still not be
    // able to ship a second, attacker-chosen attribution header.
    const id = await acceptedEmail();
    await currentDb
      .update(transactionalEmails)
      .set({ headers: { "x-account-id": "acc_someone_else", "X-Ref": "keep-me" } })
      .where(eq(transactionalEmails.id, id));

    const provider = new RecordingProvider();
    await sendTransactionalEmail(
      { emailId: id, accountId: account.id },
      { db: currentDb, emailProvider: provider },
    );

    const headers = provider.sent[0].headers!;
    expect(headers["X-Ref"]).toBe("keep-me");
    expect(headers["X-Account-ID"]).toBe(account.id);
    expect(headers["x-account-id"]).toBeUndefined();
  });

  it("sends a queued email: sent status, provider message id, event row, quota kept", async () => {
    const id = await acceptedEmail({ to: ["a@example.com", "b@example.com"] });
    const provider = new RecordingProvider();

    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

    // One provider message per recipient, each addressed to that one alone.
    expect(provider.sent.map((m) => m.toEmail)).toEqual(["a@example.com", "b@example.com"]);
    expect(provider.sent[0].fromEmail).toBe("notify@updates.test.co");

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("sent");
    expect(row.providerMessageId).toBeTruthy();
    expect(row.sentAt).toBeTruthy();
    expect(await usage(account.id)).toBe(2);

    const events = await currentDb
      .select()
      .from(emailEvents)
      .where(eq(emailEvents.transactionalEmailId, id));
    expect(events.map((e) => e.eventType)).toEqual(["sent", "sent"]);
    expect(events.map((e) => e.email).sort()).toEqual(["a@example.com", "b@example.com"]);
    expect(new Set(events.map((e) => e.providerMessageId)).size).toBe(2);
  });

  it("is idempotent: a redelivered job for a sent email never re-sends", async () => {
    const id = await acceptedEmail();
    const provider = new RecordingProvider();
    const deps = { db: currentDb, emailProvider: provider };

    await sendTransactionalEmail({ emailId: id, accountId: account.id }, deps);
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, deps);

    expect(provider.sent).toHaveLength(1);
  });

  it("returns the row to queued and throws on provably-unsent errors (retryable)", async () => {
    const id = await acceptedEmail();
    const provider = new RecordingProvider();
    provider.results.set(0, { provider: "ses", status: "transient", error: "ECONNREFUSED" });

    await expect(
      sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider }),
    ).rejects.toThrow(/will retry/);

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("queued");
    // Reservation stays held — the email is still expected to go out.
    expect(await usage(account.id)).toBe(1);
  });

  it("marks terminal failures failed and releases the reservation", async () => {
    const id = await acceptedEmail();
    const provider = new RecordingProvider();
    provider.results.set(0, { provider: "ses", status: "failed", error: "MessageRejected: bad content" });

    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("failed");
    expect(row.error).toContain("MessageRejected");
    expect(await usage(account.id)).toBe(0);
  });

  it("mirrors a provider suppression into our list and releases the reservation", async () => {
    const id = await acceptedEmail({ to: ["listed@example.com"] });
    const provider = new RecordingProvider();
    provider.results.set(0, { provider: "ses", status: "suppressed", error: "MessageRejected" });

    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("suppressed");
    expect(await usage(account.id)).toBe(0);

    const sup = await currentDb.query.suppressionEntries.findFirst({
      where: and(
        eq(suppressionEntries.accountId, account.id),
        eq(suppressionEntries.email, "listed@example.com"),
      ),
    });
    expect(sup?.reason).toBe("provider_suppressed");
  });

  it("flips the sending domain when the provider reports the identity unverified", async () => {
    const id = await acceptedEmail();
    const provider = new RecordingProvider();
    provider.results.set(0, {
      provider: "ses",
      status: "failed",
      error: "E_SENDER_NOT_VERIFIED: Email address is not verified",
    });

    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

    const domain = await currentDb.query.sendingDomains.findFirst({
      where: and(eq(sendingDomains.accountId, account.id), eq(sendingDomains.domain, "updates.test.co")),
    });
    expect(domain?.verificationStatus).toBe("failed");
  });

  it("never double-releases quota when the sweep failed the row mid-send", async () => {
    const id = await acceptedEmail();
    // Pad the counter so a double release is distinguishable from a single one
    // (the GREATEST(…, 0) floor would otherwise mask it at zero).
    await currentDb
      .update(accounts)
      .set({ monthlyEmailSentCount: 6 })
      .where(eq(accounts.id, account.id));

    // A provider whose send() stalls long enough for the stuck-lock sweep to
    // fire: the real sweep fails the recipient in flight and releases its unit
    // while the worker is still inside the provider call.
    const provider: EmailProvider = {
      send: async () => {
        await currentDb
          .update(transactionalEmails)
          .set({ lockedAt: new Date(Date.now() - 20 * 60 * 1000).toISOString() })
          .where(eq(transactionalEmails.id, id));
        await sweepTransactionalEmails(currentDb, new FakeQueue(), new Date());
        return { provider: "mock", status: "failed", error: "SomeError: rejected" };
      },
    };

    await sendTransactionalEmail(
      { emailId: id, accountId: account.id },
      { db: currentDb, emailProvider: provider },
    );

    // Single release only: 6 - 1 = 5. A double release would read 4.
    expect(await usage(account.id)).toBe(5);
    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("failed");
  });

  it("fails (not sends) when the account became ineligible after accept", async () => {
    const id = await acceptedEmail();
    await currentDb
      .update(accounts)
      .set({ riskStatus: "paused" })
      .where(eq(accounts.id, account.id));
    const provider = new RecordingProvider();

    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

    expect(provider.sent).toHaveLength(0);
    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("failed");
    expect(await usage(account.id)).toBe(0);
  });
});

describe("sending-domain ownership is global (anti-spoofing boundary)", () => {
  it("refuses a domain another account already holds", async () => {
    // Without this, the attacker's row would be stamped verified from SES's
    // account-wide identity state and could send DKIM-signed mail as the
    // victim's domain — the from-domain gate in POST /v1/emails trusts exactly
    // this row.
    expect(await isDomainClaimed(currentDb, "updates.test.co")).toBe(true);

    const attacker = await seedAccount(currentDb);
    expect(await isDomainClaimed(currentDb, "updates.test.co")).toBe(true);
    // The attacker's own (different) domain is free to add.
    expect(await isDomainClaimed(currentDb, "attacker-owned.test")).toBe(false);

    // And the gate really is the row: with no row of their own, the attacker
    // cannot send from the victim's verified domain.
    const attackerKey = await seedApiKey(attacker.id);
    const res = await postEmail(sendBody({ from: "billing@updates.test.co" }), {
      key: attackerKey,
    });
    expect(res.status).toBe(403);
    expect((await body(res)).error.code).toBe("domain_not_verified");
  });
});

describe("transactional sends count toward account reputation", () => {
  const now = nowIso();

  // A message with `recipients` addresses. `bad` says how many of them got a
  // bounce/complaint notification, written to email_events the way the SES
  // webhook writes them: one row per (message, address).
  const mkMessage = async (opts: {
    status: "sent" | "delivered" | "bounced" | "complained";
    recipients: number;
    bad?: number;
    event?: "bounce" | "complaint";
    bounceType?: string;
  }) => {
    const id = newId("eml");
    const to = Array.from({ length: opts.recipients }, (_, i) => `r${i}-${id}@example.com`);
    await currentDb.insert(transactionalEmails).values({
      id,
      accountId: account.id,
      fromEmail: "notify@updates.test.co",
      to,
      subject: "s",
      htmlBody: "<p>x</p>",
      status: opts.status,
      provider: "ses",
      providerMessageId: `msg-${id}`,
      sentAt: now,
      createdAt: now,
      updatedAt: now,
    });
    for (let i = 0; i < (opts.bad ?? 0); i++) {
      await currentDb.insert(emailEvents).values({
        id: newId("evt"),
        accountId: account.id,
        transactionalEmailId: id,
        eventType: opts.event ?? "bounce",
        email: to[i],
        provider: "ses",
        providerMessageId: `msg-${id}`,
        payloadJson: JSON.stringify({
          bounce: { bounceType: opts.bounceType ?? "Permanent", bounceSubType: "General" },
        }),
        createdAt: now,
      });
    }
    return id;
  };

  it("weighs the ADDRESSES that bounced, not every recipient of the message", async () => {
    // The regression this guards: a bounce for any one recipient flips the whole
    // message's status, so charging the message's recipient count to `bounced`
    // made a single 50-recipient message with one dead mailbox read as a 100%
    // bounce rate and pause the account on its own.
    await mkMessage({ status: "sent", recipients: 100 });
    await mkMessage({ status: "bounced", recipients: 50, bad: 1 });

    const health = await computeAccountHealth(currentDb, account.id);
    expect(health.attempted).toBe(150); // recipients, not rows
    expect(health.bounced).toBe(1); // the one dead address, not all 50
    expect(health.status).toBe("normal");
  });

  it("ignores soft bounces, as the campaign ledger does", async () => {
    // The webhook records the event before it gates on the bounce type, so
    // email_events holds Transient rows that must not count against reputation.
    await mkMessage({ status: "sent", recipients: 100 });
    await mkMessage({
      status: "sent",
      recipients: 30,
      bad: 30,
      bounceType: "Transient",
    });

    const health = await computeAccountHealth(currentDb, account.id);
    expect(health.attempted).toBe(130);
    expect(health.bounced).toBe(0);
    expect(health.status).toBe("normal");
  });

  it("needs the rate AND an absolute count of bad addresses before pausing", async () => {
    await mkMessage({ status: "sent", recipients: 500 });
    for (let i = 0; i < 45; i++) {
      await mkMessage({ status: "bounced", recipients: 1, bad: 1 });
    }

    // 45 / 545 = 8.26%, over the 8% rate line but under MIN_BOUNCED_FOR_PAUSE.
    // The rate alone is not evidence, so it warns.
    const noisy = await enforceAccountHealth(currentDb, account.id);
    expect(noisy.attempted).toBe(545);
    expect(noisy.bounced).toBe(45);
    expect(noisy.bounceRate).toBeGreaterThanOrEqual(BOUNCE_RATE_PAUSE);
    expect(noisy.status).toBe("warning");
    expect(
      (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, account.id) }))!
        .riskStatus,
    ).toBe("normal");

    // Five more clears both halves: 50 / 550 = 9.1% and 50 >= MIN_BOUNCED_FOR_PAUSE.
    for (let i = 0; i < 5; i++) {
      await mkMessage({ status: "bounced", recipients: 1, bad: 1 });
    }
    const bad = await enforceAccountHealth(currentDb, account.id);
    expect(bad.attempted).toBe(550);
    expect(bad.bounced).toBe(50);
    expect(bad.status).toBe("paused");
    expect(bad.reason).toMatch(/50 bounced of 550 sent/);

    const acct = (await currentDb.query.accounts.findFirst({
      where: eq(accounts.id, account.id),
    }))!;
    expect(acct.riskStatus).toBe("paused");
    expect(acct.sendingEnabled).toBe(false);
  });

  it("does not pause on a handful of complaints, however small the send", async () => {
    // At 200 sends a SINGLE "report spam" click is 0.5%, far over every rate
    // line. This is the case that was pausing legitimate product senders: a
    // rate on a tiny send measures nothing, so the counts decide.
    await mkMessage({ status: "sent", recipients: 200 });
    await mkMessage({ status: "complained", recipients: 1, bad: 1, event: "complaint" });

    const one = await enforceAccountHealth(currentDb, account.id);
    expect(one.complained).toBe(1);
    expect(one.complaintRate).toBeGreaterThanOrEqual(COMPLAINT_RATE_PAUSE);
    expect(one.status).toBe("normal"); // one click is not even a warning

    await mkMessage({ status: "complained", recipients: 1, bad: 1, event: "complaint" });
    expect((await enforceAccountHealth(currentDb, account.id)).status).toBe("warning");

    for (let i = 0; i < 2; i++) {
      await mkMessage({ status: "complained", recipients: 1, bad: 1, event: "complaint" });
    }
    expect((await enforceAccountHealth(currentDb, account.id)).status).toBe("warning");

    // The fifth satisfies MIN_COMPLAINED_FOR_PAUSE.
    await mkMessage({ status: "complained", recipients: 1, bad: 1, event: "complaint" });
    const bad = await enforceAccountHealth(currentDb, account.id);
    expect(bad.complained).toBe(5);
    expect(bad.status).toBe("paused");
    expect(
      (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, account.id) }))!
        .riskStatus,
    ).toBe("paused");
  });
});

// ── Read API ─────────────────────────────────────────────────────────────────

describe("GET /v1/emails", () => {
  it("lists own emails newest-first with status filter; details carry events; cross-tenant is 404", async () => {
    const id = await acceptedEmail();
    const provider = new RecordingProvider();
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

    const list = await body(
      await emailsRoute.GET(v1Req(`${URL_EMAILS}?status=sent`, { key: liveKey }) as never, params({})),
    );
    expect(list.data).toHaveLength(1);
    expect(list.data[0].id).toBe(id);
    expect(list.data[0].status).toBe("sent");

    const detail = await body(
      await emailItemRoute.GET(v1Req(`${URL_EMAILS}/${id}`, { key: liveKey }) as never, params({ emailId: id })),
    );
    expect(detail.events.map((e: { type: string }) => e.type)).toEqual(["sent"]);

    // Another tenant's key reads the id as 404.
    const other = await seedAccount(currentDb);
    const otherKey = await seedApiKey(other.id);
    const res = await emailItemRoute.GET(
      v1Req(`${URL_EMAILS}/${id}`, { key: otherKey }) as never,
      params({ emailId: id }),
    );
    expect(res.status).toBe(404);
  });
});

// ── Cron sweeps ──────────────────────────────────────────────────────────────

describe("transactional cron sweeps", () => {
  it("fails stuck sending rows (releasing quota), requeues stale queued rows, gives up on ancient ones", async () => {
    const now = Date.now();
    const stuckId = await acceptedEmail({ to: ["stuck@example.com"] });
    const staleId = await acceptedEmail({ to: ["stale@example.com"] });
    const ancientId = await acceptedEmail({ to: ["ancient@example.com"] });
    const freshId = await acceptedEmail({ to: ["fresh@example.com"] });
    expect(await usage(account.id)).toBe(4);

    const old = (ms: number) => new Date(now - ms).toISOString();
    await currentDb
      .update(transactionalEmails)
      .set({ status: "sending", lockedAt: old(20 * 60 * 1000) })
      .where(eq(transactionalEmails.id, stuckId));
    await currentDb
      .update(transactionalEmails)
      .set({ updatedAt: old(20 * 60 * 1000) })
      .where(eq(transactionalEmails.id, staleId));
    await currentDb
      .update(transactionalEmails)
      .set({ createdAt: old(7 * 60 * 60 * 1000), updatedAt: old(7 * 60 * 60 * 1000) })
      .where(eq(transactionalEmails.id, ancientId));

    const queue = new FakeQueue();
    const result = await sweepTransactionalEmails(currentDb, queue, new Date(now));

    expect(result.failed).toBe(2); // stuck + ancient
    expect(result.requeued).toBe(1); // stale

    const byId = async (id: string) =>
      (await currentDb.query.transactionalEmails.findFirst({ where: eq(transactionalEmails.id, id) }))!;
    expect((await byId(stuckId)).status).toBe("failed");
    expect((await byId(ancientId)).status).toBe("failed");
    expect((await byId(staleId)).status).toBe("queued");
    expect((await byId(freshId)).status).toBe("queued");

    // Reservations of the two failed rows released; stale + fresh keep theirs.
    expect(await usage(account.id)).toBe(2);
    expect(queue.messages).toEqual([
      { type: "send_transactional", emailId: staleId, accountId: account.id },
    ]);
  });

  it("prunes bodies of old terminal emails, leaving metadata and fresh rows alone", async () => {
    const now = Date.now();
    const oldId = await acceptedEmail({ to: ["old@example.com"] });
    const freshId = await acceptedEmail({ to: ["new@example.com"] });
    const provider = new RecordingProvider();
    await sendTransactionalEmail({ emailId: oldId, accountId: account.id }, { db: currentDb, emailProvider: provider });
    await sendTransactionalEmail({ emailId: freshId, accountId: account.id }, { db: currentDb, emailProvider: provider });

    await currentDb
      .update(transactionalEmails)
      .set({ createdAt: new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString() })
      .where(eq(transactionalEmails.id, oldId));

    const pruned = await pruneTransactionalBodies(currentDb, new Date(now));
    expect(pruned).toBe(1);

    const oldRow = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, oldId),
    }))!;
    expect(oldRow.htmlBody).toBeNull();
    expect(oldRow.bodyPrunedAt).toBeTruthy();
    expect(oldRow.subject).toBe("Reset your password");

    const freshRow = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, freshId),
    }))!;
    expect(freshRow.htmlBody).toContain("Click here");
  });
});
