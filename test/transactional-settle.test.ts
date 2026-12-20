import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import type { Account, TransactionalRecipientStatus } from "../src/db/schema";
import { accounts, transactionalEmailRecipients, transactionalEmails } from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import { FakeQueue, RecordingProvider, seedAccount, seedDomain, testDb } from "./helpers";

// Two things about how an email's own row follows its recipients:
//   - concurrent settles (the worker and one SES notification per recipient)
//     must not write an older summary over a newer one;
//   - the email row is brought up to date BEFORE the outbound webhook for that
//     outcome is emitted, so a receiver that reads GET /v1/emails/{id} on
//     `email.sent` sees `sent`, as it did when the email was one message.
//
// Seams: a hook that runs right after a settle has read the recipient rows
// (where a concurrent writer does its damage), and a hook that runs when a
// webhook event is emitted.
let currentDb: Db;
let afterRecipientsRead: (() => Promise<void>) | null = null;
let onEmit: ((type: string) => Promise<void>) | null = null;

vi.mock("../src/queue/producer", () => ({
  getQueue: () => new FakeQueue(),
  getRedisConnection: () => {
    throw new Error("no redis in tests");
  },
}));
vi.mock("../src/services/transactional-recipient-queries", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/services/transactional-recipient-queries")>();
  return {
    ...actual,
    listEmailRecipients: async (...args: Parameters<typeof actual.listEmailRecipients>) => {
      const rows = await actual.listEmailRecipients(...args);
      const hook = afterRecipientsRead;
      afterRecipientsRead = null; // once: the concurrent settle must not recurse
      if (hook) await hook();
      return rows;
    },
  };
});
vi.mock("../src/services/webhook-events", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/webhook-events")>();
  return {
    ...actual,
    emitWebhookEvent: async (...args: Parameters<typeof actual.emitWebhookEvent>) => {
      if (onEmit) await onEmit(args[1].type);
      return actual.emitWebhookEvent(...args);
    },
  };
});

const { applyRecipientEvent, settleEmail } = await import("../src/services/transactional-recipients");
const { sendTransactionalEmail } = await import("../src/queue/handlers/send-transactional");

let account: Account;

async function seedEmail(
  to: string[],
  status: "queued" | "sending" | "sent",
  recipients: Array<{ address: string; status: TransactionalRecipientStatus }> = [],
): Promise<string> {
  const id = newId("eml");
  const now = nowIso();
  await currentDb.insert(transactionalEmails).values({
    id,
    accountId: account.id,
    fromEmail: "notify@updates.test.co",
    to,
    subject: "Monitor down",
    htmlBody: "<p>down</p>",
    status,
    sentAt: status === "sent" ? now : null,
    createdAt: now,
    updatedAt: now,
  });
  for (const [i, r] of recipients.entries()) {
    await currentDb.insert(transactionalEmailRecipients).values({
      id: newId("emr"),
      accountId: account.id,
      emailId: id,
      address: r.address,
      status: r.status,
      provider: "ses",
      providerMessageId: `ses-${id}-${i}`,
      sentAt: now,
      deliveredAt: r.status === "delivered" ? now : null,
      createdAt: now,
      updatedAt: now,
    });
  }
  return id;
}

async function emailRow(id: string) {
  return (await currentDb.query.transactionalEmails.findFirst({
    where: eq(transactionalEmails.id, id),
  }))!;
}

beforeEach(async () => {
  currentDb = await testDb();
  account = await seedAccount(currentDb);
  await seedDomain(currentDb, account.id); // updates.test.co, verified
  afterRecipientsRead = null;
  onEmit = null;
});

describe("settling an email while another settle is in flight", () => {
  it("never writes an older summary over a newer one", async () => {
    // a@ is already delivered; b@'s delivery notification lands while the
    // first settle is between its read and its write.
    const id = await seedEmail(["a@example.com", "b@example.com"], "sent", [
      { address: "a@example.com", status: "delivered" },
      { address: "b@example.com", status: "sent" },
    ]);
    const [b] = await currentDb
      .select()
      .from(transactionalEmailRecipients)
      .where(eq(transactionalEmailRecipients.address, "b@example.com"));

    let concurrent: Promise<unknown> = Promise.resolve();
    afterRecipientsRead = async () => {
      // The other SES notification: b@ was delivered, then settle. Given a
      // moment to finish, which it can only do if the first settle holds no
      // lock on the email. If it does, this waits and runs after the commit.
      concurrent = (async () => {
        await applyRecipientEvent(currentDb, b, "delivered", nowIso());
        await settleEmail(currentDb, account.id, id);
      })();
      await Promise.race([concurrent, new Promise((resolve) => setTimeout(resolve, 300))]);
    };

    await settleEmail(currentDb, account.id, id);
    await concurrent;

    const email = await emailRow(id);
    expect(email.status).toBe("delivered");
    expect(email.deliveredAt).not.toBeNull();
  });
});

describe("the email row is up to date before its webhook goes out", () => {
  // What a receiver would read from GET /v1/emails/{id} at the moment each
  // event was emitted.
  function recordStatusAtEmit(id: string): Array<{ type: string; status: string }> {
    const seen: Array<{ type: string; status: string }> = [];
    onEmit = async (type) => {
      seen.push({ type, status: (await emailRow(id)).status });
    };
    return seen;
  }
  const run = (id: string, provider: RecordingProvider) =>
    sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });

  it("a one-recipient email reads `sent` when email.sent is emitted", async () => {
    const id = await seedEmail(["oncall@example.com"], "queued");
    const seen = recordStatusAtEmit(id);

    await run(id, new RecordingProvider());

    expect(seen).toEqual([{ type: "email.sent", status: "sent" }]);
  });

  it("a one-recipient email reads `failed` when email.failed is emitted", async () => {
    const id = await seedEmail(["oncall@example.com"], "queued");
    const seen = recordStatusAtEmit(id);
    const provider = new RecordingProvider();
    provider.results.set(0, { provider: "ses", status: "failed", error: "MessageRejected: no" });

    await run(id, provider);

    expect(seen).toEqual([{ type: "email.failed", status: "failed" }]);
  });

  it("a one-recipient email reads `suppressed` when its email.failed is emitted", async () => {
    const id = await seedEmail(["oncall@example.com"], "queued");
    const seen = recordStatusAtEmit(id);
    const provider = new RecordingProvider();
    provider.results.set(0, { provider: "ses", status: "suppressed", error: "on the suppression list" });

    await run(id, provider);

    expect(seen.filter((e) => e.type === "email.failed")).toEqual([
      { type: "email.failed", status: "suppressed" },
    ]);
  });

  it("an email refused at the gate reads `failed` when email.failed is emitted", async () => {
    const id = await seedEmail(["oncall@example.com"], "queued");
    await currentDb.update(accounts).set({ riskStatus: "paused" }).where(eq(accounts.id, account.id));
    const seen = recordStatusAtEmit(id);
    const provider = new RecordingProvider();

    await run(id, provider);

    expect(provider.sent).toHaveLength(0);
    expect(seen).toEqual([{ type: "email.failed", status: "failed" }]);
  });

  it("with several recipients the email stays in progress until the last one", async () => {
    const id = await seedEmail(["a@example.com", "b@example.com"], "queued");
    const seen = recordStatusAtEmit(id);

    await run(id, new RecordingProvider());

    expect(seen).toEqual([
      { type: "email.sent", status: "sending" },
      { type: "email.sent", status: "sent" },
    ]);
    expect((await emailRow(id)).status).toBe("sent");
  });
});
