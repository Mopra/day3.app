import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  accounts,
  emailEvents,
  suppressionEntries,
  transactionalEmails,
} from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import { accountWarningNotification, computeAccountHealth } from "../src/services/health";
import { accountReputation } from "../src/services/metrics";
import { ambiguousComplaintEventId, attributeComplaint } from "../src/services/ses-complaint";
import { seedAccount, seedDomain, testDb } from "./helpers";

// Same seams as ses-webhook.test.ts: the process-wide getDb and the SNS
// signature validator. This suite covers the transactional (API-sent) branch —
// messages whose provider id resolves to transactional_emails, not
// campaign_recipients.
let currentDb: Db;
vi.mock("../src/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/client")>();
  return { ...actual, getDb: () => currentDb };
});
vi.mock("sns-payload-validator", () => ({
  default: class {
    async validate(raw: string) {
      return JSON.parse(raw);
    }
  },
}));

// Lets one test make the reputation judgment fail once, the way a dropped
// connection would, after the event row is already written.
const judgment = vi.hoisted(() => ({ failNext: false }));
vi.mock("../src/services/health", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/services/health")>();
  return {
    ...actual,
    enforceAccountHealth: async (...args: Parameters<typeof actual.enforceAccountHealth>) => {
      if (judgment.failNext) {
        judgment.failNext = false;
        throw new Error("connection dropped mid-judgment");
      }
      return actual.enforceAccountHealth(...args);
    },
  };
});

const { POST } = await import("../app/api/webhooks/ses/route");

const MESSAGE_ID = "0100000000000000-ffffffff-1111-2222-3333-444444444444-000000";

function post(message: Record<string, unknown>): Promise<Response> {
  const envelope = {
    Type: "Notification",
    MessageId: "sns-msg-tx",
    TopicArn: "arn:aws:sns:eu-west-1:123456789012:ses-events",
    Message: JSON.stringify(message),
  };
  const req = new Request("http://localhost/api/webhooks/ses", {
    method: "POST",
    body: JSON.stringify(envelope),
  });
  return POST(req as never);
}

async function seedSentEmail(db: Db, to: string[]) {
  const account = await seedAccount(db);
  await seedDomain(db, account.id);
  const now = nowIso();
  const id = newId("eml");
  await db.insert(transactionalEmails).values({
    id,
    accountId: account.id,
    fromEmail: "notify@updates.test.co",
    to,
    subject: "Reset your password",
    htmlBody: "<p>hi</p>",
    status: "sent",
    provider: "ses",
    providerMessageId: MESSAGE_ID,
    sentAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return { account, id };
}

beforeEach(async () => {
  currentDb = await testDb();
  judgment.failNext = false;
});

describe("SES webhook — transactional emails", () => {
  it("delivery advances sent → delivered and records one event under redelivery", async () => {
    const { id } = await seedSentEmail(currentDb, ["jane@example.com"]);
    const payload = {
      eventType: "Delivery",
      mail: { messageId: MESSAGE_ID, destination: ["jane@example.com"] },
      delivery: {},
    };

    expect((await post(payload)).status).toBe(200);
    expect((await post(payload)).status).toBe(200); // SNS redelivery

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("delivered");
    expect(row.deliveredAt).toBeTruthy();

    const events = await currentDb
      .select()
      .from(emailEvents)
      .where(eq(emailEvents.transactionalEmailId, id));
    expect(events.map((e) => e.eventType)).toEqual(["delivery"]);
  });

  it("a permanent bounce suppresses exactly the bounced address of a multi-recipient send", async () => {
    const { account, id } = await seedSentEmail(currentDb, ["ok@example.com", "dead@example.com"]);

    const res = await post({
      eventType: "Bounce",
      mail: { messageId: MESSAGE_ID, destination: ["dead@example.com"] },
      bounce: {
        bounceType: "Permanent",
        bouncedRecipients: [{ emailAddress: "dead@example.com" }],
      },
    });
    expect(res.status).toBe(200);

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("bounced");

    const suppressed = await currentDb
      .select()
      .from(suppressionEntries)
      .where(eq(suppressionEntries.accountId, account.id));
    expect(suppressed.map((s) => s.email)).toEqual(["dead@example.com"]);
    expect(suppressed[0].reason).toBe("hard_bounce");
  });

  it("suppresses EVERY bounced recipient of one message — SES sends one notification per address", async () => {
    // The regression this guards: SES emits a separate notification per bounced
    // recipient, all sharing one messageId. Keying dedupe on the message alone
    // (or returning early once the message is already 'bounced') suppressed the
    // first address of fifty and left the other 49 mailable.
    const recipients = ["a@example.com", "b@example.com", "c@example.com"];
    const { account, id } = await seedSentEmail(currentDb, recipients);

    for (const address of recipients) {
      const res = await post({
        eventType: "Bounce",
        mail: { messageId: MESSAGE_ID, destination: [address] },
        bounce: {
          bounceType: "Permanent",
          bouncedRecipients: [{ emailAddress: address }],
        },
      });
      expect(res.status).toBe(200);
    }
    // ...and a redelivery of the first is still a no-op.
    await post({
      eventType: "Bounce",
      mail: { messageId: MESSAGE_ID, destination: [recipients[0]] },
      bounce: {
        bounceType: "Permanent",
        bouncedRecipients: [{ emailAddress: recipients[0] }],
      },
    });

    const suppressed = await currentDb
      .select()
      .from(suppressionEntries)
      .where(eq(suppressionEntries.accountId, account.id));
    expect(suppressed.map((s) => s.email).sort()).toEqual(recipients);

    // One event row per address, none duplicated by the redelivery.
    const events = await currentDb
      .select()
      .from(emailEvents)
      .where(eq(emailEvents.transactionalEmailId, id));
    expect(events).toHaveLength(3);
    expect(events.map((e) => e.email).sort()).toEqual(recipients);
  });

  it("a transient bounce records the event but does not suppress or fail the email", async () => {
    const { account, id } = await seedSentEmail(currentDb, ["full@example.com"]);

    await post({
      eventType: "Bounce",
      mail: { messageId: MESSAGE_ID, destination: ["full@example.com"] },
      bounce: {
        bounceType: "Transient",
        bouncedRecipients: [{ emailAddress: "full@example.com" }],
      },
    });

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("sent");

    const suppressed = await currentDb
      .select()
      .from(suppressionEntries)
      .where(eq(suppressionEntries.accountId, account.id));
    expect(suppressed).toHaveLength(0);
  });

  it("a complaint marks the email complained and suppresses the complainant", async () => {
    const { account, id } = await seedSentEmail(currentDb, ["angry@example.com"]);

    await post({
      eventType: "Complaint",
      mail: { messageId: MESSAGE_ID, destination: ["angry@example.com"] },
      complaint: { complainedRecipients: [{ emailAddress: "angry@example.com" }] },
    });

    const row = (await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    }))!;
    expect(row.status).toBe("complained");

    const sup = await currentDb.query.suppressionEntries.findFirst({
      where: and(
        eq(suppressionEntries.accountId, account.id),
        eq(suppressionEntries.email, "angry@example.com"),
      ),
    });
    expect(sup?.reason).toBe("complaint");
  });

  it("a single-recipient complaint counts as one complaint and stays one under redelivery", async () => {
    const { account, id } = await seedSentEmail(currentDb, ["angry@example.com"]);
    const payload = {
      eventType: "Complaint",
      mail: { messageId: MESSAGE_ID, destination: ["angry@example.com"] },
      complaint: {
        feedbackId: "fb-single",
        complainedRecipients: [{ emailAddress: "angry@example.com" }],
      },
    };

    expect((await post(payload)).status).toBe(200);
    expect((await post(payload)).status).toBe(200); // SNS redelivery

    const events = await currentDb
      .select()
      .from(emailEvents)
      .where(eq(emailEvents.transactionalEmailId, id));
    expect(events).toHaveLength(1);
    expect(events[0].email).toBe("angry@example.com");

    const suppressed = await currentDb
      .select()
      .from(suppressionEntries)
      .where(eq(suppressionEntries.accountId, account.id));
    expect(suppressed.map((s) => s.email)).toEqual(["angry@example.com"]);

    const health = await computeAccountHealth(currentDb, account.id);
    expect(health.complained).toBe(1);
  });

  // The regression: one POST /v1/emails message to 46 addresses, one recipient
  // pressed "report spam". SES cannot say which, so its notification listed all
  // 46 under one feedbackId. That used to be 46 complaints of 1,924 sends
  // (2.39%) and an account pause at the 0.3% line. It is ONE report: it weighs
  // 46 in the rate, as SES charges it, but one report never warns or pauses.
  describe("a complaint SES cannot attribute to one recipient", () => {
    const recipients = Array.from({ length: 46 }, (_, i) => `r${i}@example.com`);
    const ambiguous = (feedbackId: string, listed: string[] = recipients) => ({
      eventType: "Complaint",
      mail: { messageId: MESSAGE_ID, destination: recipients },
      complaint: {
        feedbackId,
        complainedRecipients: listed.map((emailAddress) => ({ emailAddress })),
      },
    });

    // Brings the account's window to 1,924 attempted sends, the real figure:
    // 46 (the complained message) + 37 x 50 + 28.
    async function seedVolume(db: Db, accountId: string) {
      const now = nowIso();
      const sizes = [...Array.from({ length: 37 }, () => 50), 28];
      await db.insert(transactionalEmails).values(
        sizes.map((size, n) => ({
          id: newId("eml"),
          accountId,
          fromEmail: "notify@updates.test.co",
          to: Array.from({ length: size }, (_, i) => `v${n}-${i}@example.com`),
          subject: "Weekly digest",
          htmlBody: "<p>hi</p>",
          status: "delivered" as const,
          provider: "ses",
          providerMessageId: `filler-${n}`,
          sentAt: now,
          createdAt: now,
          updatedAt: now,
        })),
      );
    }

    it("counts ONE report, suppresses nobody and does not pause the account", async () => {
      const { account, id } = await seedSentEmail(currentDb, recipients);
      await seedVolume(currentDb, account.id);

      expect((await post(ambiguous("fb-1"))).status).toBe(200);

      // The message still shows as complained.
      const row = (await currentDb.query.transactionalEmails.findFirst({
        where: eq(transactionalEmails.id, id),
      }))!;
      expect(row.status).toBe("complained");
      expect(row.complainedAt).toBeTruthy();

      // One event row, attributed to nobody.
      const events = await currentDb
        .select()
        .from(emailEvents)
        .where(eq(emailEvents.transactionalEmailId, id));
      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe("complaint");
      expect(events[0].email).toBeNull();

      const suppressed = await currentDb
        .select()
        .from(suppressionEntries)
        .where(eq(suppressionEntries.accountId, account.id));
      expect(suppressed).toHaveLength(0);

      const health = await computeAccountHealth(currentDb, account.id);
      expect(health.attempted).toBe(1924);
      expect(health.complaintReports).toBe(1);
      // What SES charges the shared account for this report.
      expect(health.complained).toBe(46);
      expect(health.bySource.find((s) => s.source === "api")?.complained).toBe(46);
      expect(health.status).toBe("normal");

      const after = (await currentDb.query.accounts.findFirst({
        where: eq(accounts.id, account.id),
      }))!;
      expect(after.riskStatus).toBe("normal");
      expect(after.sendingEnabled).toBe(true);
    });

    it("a redelivered notification does not add a second complaint", async () => {
      const { account, id } = await seedSentEmail(currentDb, recipients);

      await post(ambiguous("fb-1"));
      await post(ambiguous("fb-1")); // SNS redelivery
      await post(ambiguous("fb-1"));

      const events = await currentDb
        .select()
        .from(emailEvents)
        .where(eq(emailEvents.transactionalEmailId, id));
      expect(events).toHaveLength(1);
      const health = await computeAccountHealth(currentDb, account.id);
      expect(health.complaintReports).toBe(1);
      expect(health.complained).toBe(46);
    });

    it("two different feedback reports on one message are two reports", async () => {
      const { account } = await seedSentEmail(currentDb, recipients);

      await post(ambiguous("fb-1"));
      await post(ambiguous("fb-2"));

      const health = await computeAccountHealth(currentDb, account.id);
      expect(health.complaintReports).toBe(2);
      expect(health.complained).toBe(92);
    });

    it("a report naming only some of the recipients weighs only those, and suppresses nobody", async () => {
      const { account } = await seedSentEmail(currentDb, recipients);

      await post(ambiguous("fb-1", recipients.slice(0, 2)));

      const health = await computeAccountHealth(currentDb, account.id);
      expect(health.complaintReports).toBe(1);
      expect(health.complained).toBe(2);
      const suppressed = await currentDb
        .select()
        .from(suppressionEntries)
        .where(eq(suppressionEntries.accountId, account.id));
      expect(suppressed).toHaveLength(0);
    });
  });
});

// 2026-12-20: a workspace sent 3,901 recipients through POST /v1/emails as 97
// messages of up to 47 addresses. Five spam reports named 188 recipients
// (four naming 46, 47, 47 and 47, plus one single complaint; AWS showed 182 at
// the time). SES paused the whole platform; Day3 counted 5 (0.13%) and never
// reached its own pause line.
describe("SES webhook: reputation is judged per recipient, on every notification", () => {
  const riskStatus = async (accountId: string) =>
    (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, accountId) }))!.riskStatus;

  async function seedMessages(db: Db, accountId: string, sizes: number[], prefix: string) {
    const now = nowIso();
    const rows = sizes.map((size, n) => ({
      id: newId("eml"),
      accountId,
      fromEmail: "notify@updates.test.co",
      to: Array.from({ length: size }, (_, i) => `${prefix}${n}-${i}@example.com`),
      subject: "Hello",
      htmlBody: "<p>hi</p>",
      status: "delivered" as const,
      provider: "ses",
      providerMessageId: `${prefix}-msg-${n}`,
      sentAt: now,
      createdAt: now,
      updatedAt: now,
    }));
    await db.insert(transactionalEmails).values(rows);
    return rows;
  }

  it("pauses on packed messages: each report weighs the recipients it names", async () => {
    const account = await seedAccount(currentDb);
    await seedDomain(currentDb, account.id);
    // 20 messages of 47 recipients: 940 sends.
    const messages = await seedMessages(currentDb, account.id, Array(20).fill(47), "p");
    const report = (n: number) =>
      post({
        eventType: "Complaint",
        mail: { messageId: messages[n].providerMessageId, destination: messages[n].to },
        complaint: {
          feedbackId: `fb-${n}`,
          complainedRecipients: messages[n].to.map((emailAddress) => ({ emailAddress })),
        },
      });

    // One report: 47 of 940 is 5%, but one click is never a pattern.
    await report(0);
    let health = await computeAccountHealth(currentDb, account.id);
    expect(health.attempted).toBe(940);
    expect(health.complained).toBe(47);
    expect(health.status).toBe("normal");
    // The Metrics bar is the same verdict, not the rate on its own: 5% from
    // one report is over the pause rate and still not a red bar.
    expect(health.complaintTier).toBe("normal");
    let rep = await accountReputation(currentDb, account.id);
    expect(rep.complaintRate).toBeGreaterThan(rep.thresholds.complaintPause);
    expect(rep.complained).toBeGreaterThanOrEqual(rep.thresholds.minComplained);
    expect(rep.complaintReports).toBe(1);
    expect(rep.status).toBe("normal");
    expect(rep.complaintTier).toBe("normal");
    expect(rep.thresholds.minComplaintReportsWarn).toBe(2);
    expect(rep.thresholds.minComplaintReports).toBe(3);

    // Two reports warn, three pause. Counted one per report this would be
    // 3 of 940 (0.32%) under the five-complaint floor, and nothing would fire.
    await report(1);
    health = await computeAccountHealth(currentDb, account.id);
    expect(health.status).toBe("warning");
    expect(health.complaintTier).toBe("warning");
    expect(health.bounceTier).toBe("normal");
    expect(await riskStatus(account.id)).toBe("normal");

    // The warning email says what happened: two reports covering 94
    // recipients. It must not claim 94 people marked the mail as spam.
    const warning = accountWarningNotification(health).body;
    expect(warning).toContain("2 spam reports came in for the 940 emails");
    expect(warning).toContain("Together they cover 94 recipients (10.00%)");
    expect(warning).not.toMatch(/94 of the 940 recipients/);
    // When every report named one recipient, the plain sentence is true.
    expect(accountWarningNotification({ ...health, complaintReports: 94 }).body).toContain(
      "94 of the 940 recipients you mailed in the last",
    );

    await report(2);
    expect(await riskStatus(account.id)).toBe("paused");
    rep = await accountReputation(currentDb, account.id);
    expect(rep.complaintTier).toBe("paused");
    expect(rep.bounceTier).toBe("normal");
    const after = (await currentDb.query.accounts.findFirst({
      where: eq(accounts.id, account.id),
    }))!;
    expect(after.sendingEnabled).toBe(false);
    expect(after.pausedReason).toMatch(/3 spam reports naming 141 recipients, of 940 sent/);

    // Nobody was suppressed: no report could say who complained.
    const suppressed = await currentDb
      .select()
      .from(suppressionEntries)
      .where(eq(suppressionEntries.accountId, account.id));
    expect(suppressed).toHaveLength(0);
  });

  it("a judgment that fails is made on the redelivery, so the pause is not lost", async () => {
    const account = await seedAccount(currentDb);
    await seedDomain(currentDb, account.id);
    const messages = await seedMessages(currentDb, account.id, Array(20).fill(47), "r");
    const report = (n: number) =>
      post({
        eventType: "Complaint",
        mail: { messageId: messages[n].providerMessageId, destination: messages[n].to },
        complaint: {
          feedbackId: `fb-${n}`,
          complainedRecipients: messages[n].to.map((emailAddress) => ({ emailAddress })),
        },
      });
    await report(0);
    await report(1);

    // The third report is the one that pauses. Its event row is written, then
    // the judgment throws: the route fails, which is what makes SNS redeliver.
    judgment.failNext = true;
    await expect(report(2)).rejects.toThrow(/connection dropped/);
    expect((await computeAccountHealth(currentDb, account.id)).complaintReports).toBe(3);
    expect(await riskStatus(account.id)).toBe("normal");

    // The redelivery records nothing new. It must still judge.
    expect((await report(2)).status).toBe(200);
    expect(await riskStatus(account.id)).toBe("paused");
    expect((await computeAccountHealth(currentDb, account.id)).complaintReports).toBe(3);
  });

  it("a bounce judgment that fails is made on the redelivery too", async () => {
    const account = await seedAccount(currentDb);
    await seedDomain(currentDb, account.id);
    const [message] = await seedMessages(currentDb, account.id, [60], "f");
    await seedMessages(currentDb, account.id, Array(50).fill(10), "g");
    const bounce = (address: string) =>
      post({
        eventType: "Bounce",
        mail: { messageId: message.providerMessageId, destination: [address] },
        bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: address }] },
      });
    for (const address of message.to.slice(0, 49)) await bounce(address);

    judgment.failNext = true;
    await expect(bounce(message.to[49])).rejects.toThrow(/connection dropped/);
    expect(await riskStatus(account.id)).toBe("normal");

    expect((await bounce(message.to[49])).status).toBe(200);
    expect(await riskStatus(account.id)).toBe("paused");
  });

  it("a complaint from a later recipient of an already-complained message still pauses", async () => {
    // The health check used to run only when the MESSAGE's status flipped, so
    // only the first complaint on a message ever re-judged the account.
    const account = await seedAccount(currentDb);
    await seedDomain(currentDb, account.id);
    const [message] = await seedMessages(currentDb, account.id, [10], "m");
    await seedMessages(currentDb, account.id, Array(99).fill(10), "v"); // 1,000 sends in all
    const complain = (address: string) =>
      post({
        eventType: "Complaint",
        mail: { messageId: message.providerMessageId, destination: message.to },
        complaint: { feedbackId: `fb-${address}`, complainedRecipients: [{ emailAddress: address }] },
      });

    // Recipients 2 to 5 of the message. The first flips the message's status.
    for (const address of message.to.slice(1, 5)) await complain(address);
    expect(await riskStatus(account.id)).toBe("normal"); // 4 of 1,000, under the floor of 5

    // A redelivery records nothing new and changes nothing.
    await complain(message.to[4]);
    expect(await riskStatus(account.id)).toBe("normal");

    // The fifth complaint, from the message's sixth recipient: 0.5%.
    await complain(message.to[5]);
    expect(await riskStatus(account.id)).toBe("paused");

    const health = await computeAccountHealth(currentDb, account.id);
    expect(health.complained).toBe(5);
    expect(health.complaintReports).toBe(5);
    // Each complainant was attributed and suppressed.
    const suppressed = await currentDb
      .select()
      .from(suppressionEntries)
      .where(eq(suppressionEntries.accountId, account.id));
    expect(suppressed.map((s) => s.email).sort()).toEqual([...message.to.slice(1, 6)].sort());
  });

  it("a bounce from a later recipient of an already-bounced message still pauses", async () => {
    const account = await seedAccount(currentDb);
    await seedDomain(currentDb, account.id);
    // One old-style 60-recipient message plus 500 clean sends: 560 in all.
    const [message] = await seedMessages(currentDb, account.id, [60], "b");
    await seedMessages(currentDb, account.id, Array(50).fill(10), "c");
    const bounce = (address: string) =>
      post({
        eventType: "Bounce",
        mail: { messageId: message.providerMessageId, destination: [address] },
        bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: address }] },
      });

    for (const address of message.to.slice(0, 49)) await bounce(address);
    expect(await riskStatus(account.id)).toBe("normal"); // 49 bounces, under the floor of 50

    await bounce(message.to[49]); // 50 of 560 is 8.9%
    expect(await riskStatus(account.id)).toBe("paused");
  });
});

describe("attributeComplaint", () => {
  it("attributes a complaint to the one address named", () => {
    expect(attributeComplaint(["A@Example.com"])).toEqual({
      kind: "single",
      address: "a@example.com",
    });
    expect(attributeComplaint(["a@example.com", "A@example.com"]).kind).toBe("single");
  });

  it("treats more than one named address as ambiguous", () => {
    expect(attributeComplaint(["a@example.com", "b@example.com"])).toEqual({
      kind: "ambiguous",
      addresses: ["a@example.com", "b@example.com"],
    });
  });

  it("derives a stable event id per feedback report", () => {
    const a = ambiguousComplaintEventId("m1", "fb-1", ["a@x.co", "b@x.co"]);
    expect(a).toBe(ambiguousComplaintEventId("m1", "fb-1", ["b@x.co", "a@x.co"]));
    expect(a).not.toBe(ambiguousComplaintEventId("m1", "fb-2", ["a@x.co", "b@x.co"]));
    expect(a).not.toBe(ambiguousComplaintEventId("m2", "fb-1", ["a@x.co", "b@x.co"]));
    // No feedbackId: the listed addresses stand in, in any order.
    expect(ambiguousComplaintEventId("m1", undefined, ["a@x.co", "b@x.co"])).toBe(
      ambiguousComplaintEventId("m1", undefined, ["b@x.co", "a@x.co"]),
    );
  });
});
