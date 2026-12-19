import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  apiKeys,
  campaigns,
  CAMPAIGN_STATUSES,
  type Account,
  type ApiKey,
  type Campaign,
  type CampaignStatus,
} from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import { serializeScopes } from "../src/api/v1/scopes";
import {
  seedAccount,
  seedAudience,
  seedCampaign,
  seedDomain,
  seedSender,
  seedSubscribers,
  testDb,
  TEST_EMAILS,
  FakeQueue,
} from "./helpers";
import { applyMigrations } from "./apply-migrations";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as schema from "../src/db/schema";

// The send worker reads the live campaigns row, so the status guard on edits is
// what keeps reviewed content and sent content the same thing. These tests pin
// that the guard holds at the moment of the WRITE on both front doors, and that
// the status transitions around it (submit, schedule, unschedule) cannot fire
// from a stale read.

let currentDb: Db;
let currentAccount: Account;
let currentKey: ApiKey;

vi.mock("../src/api/context", () => ({
  requireAccount: async () => ({
    db: currentDb,
    account: currentAccount,
    auth: { userId: "user_test", orgId: "org_test", has: () => true },
  }),
}));

vi.mock("../src/api/v1/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/api/v1/auth")>()),
  requireApiKey: async () => ({ db: currentDb, account: currentAccount, apiKey: currentKey }),
}));

vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true, limit: 100, remaining: 99, retryAfterSeconds: 0 }),
  enforceRateLimit: async () => {},
}));

let enqueued: unknown[] = [];
vi.mock("../src/queue/producer", () => ({
  getQueue: () => ({
    send: async (message: unknown) => {
      enqueued.push(message);
    },
  }),
}));

// The seam for the session-door race. The PATCH handler reads the campaign,
// then validates ownership, then writes: running a hook inside the validation
// step is exactly the window a concurrent submit lands in.
let betweenReadAndWrite: (() => Promise<void>) | null = null;
// The seam for the gate race: runs right after the campaign send gates have
// passed, which is the window a content edit used to slip through before the
// transition into the pipeline. Shared by submit, schedule and the cron release,
// since all three call campaignSendGateError last.
let afterSendGates: (() => Promise<void>) | null = null;
vi.mock("../src/api/campaigns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/campaigns")>();
  return {
    ...actual,
    validateDraftOwnership: async (...args: Parameters<typeof actual.validateDraftOwnership>) => {
      const result = await actual.validateDraftOwnership(...args);
      if (betweenReadAndWrite) await betweenReadAndWrite();
      return result;
    },
    campaignSendGateError: async (...args: Parameters<typeof actual.campaignSendGateError>) => {
      const result = await actual.campaignSendGateError(...args);
      if (afterSendGates) await afterSendGates();
      return result;
    },
  };
});

const sessionItemRoute = await import("../app/api/campaigns/[id]/route");
const sessionUnscheduleRoute = await import("../app/api/campaigns/[id]/unschedule/route");
const v1ItemRoute = await import("../app/api/v1/campaigns/[campaignId]/route");
const v1ScheduleRoute = await import("../app/api/v1/campaigns/[campaignId]/schedule/route");
const { updateCampaign } = await import("../src/api/v1/campaigns");
const { submitCampaign, scheduleCampaign, unscheduleCampaign } = await import(
  "../src/services/campaign-send"
);
const { writeCampaignContent, SESSION_EDITABLE_STATUSES, API_EDITABLE_STATUSES } = await import(
  "../src/services/campaign-write"
);
const { releaseDueCampaigns } = await import("../src/queue/cron");

const ORIGINAL_SUBJECT = "Reviewed subject";
const ORIGINAL_BODY = "<p>Reviewed body.</p>";

let audienceId: string;
let domainId: string;

function request(url: string, method: string, body?: unknown): never {
  const req = new Request(`http://localhost${url}`, {
    method,
    headers: { "Content-Type": "application/json", authorization: "Bearer day3_live_test" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  // The v1 wrapper reads req.nextUrl; a plain Request needs it grafted on.
  Object.defineProperty(req, "nextUrl", { value: new URL(req.url), configurable: true });
  return req as never;
}

function sessionPatch(id: string, body: Record<string, unknown>) {
  return sessionItemRoute.PATCH(request(`/api/campaigns/${id}`, "PATCH", body), {
    params: Promise.resolve({ id }),
  } as never);
}

function sessionUnschedule(id: string) {
  return sessionUnscheduleRoute.POST(request(`/api/campaigns/${id}/unschedule`, "POST"), {
    params: Promise.resolve({ id }),
  } as never);
}

const v1Params = (campaignId: string) => ({ params: Promise.resolve({ campaignId }) }) as never;

function v1Patch(id: string, body: Record<string, unknown>) {
  return v1ItemRoute.PATCH(request(`/api/v1/campaigns/${id}`, "PATCH", body), v1Params(id));
}

function v1Unschedule(id: string) {
  return v1ScheduleRoute.DELETE(request(`/api/v1/campaigns/${id}/schedule`, "DELETE"), v1Params(id));
}

async function seed(status: CampaignStatus = "draft"): Promise<Campaign> {
  return seedCampaign(currentDb, {
    accountId: currentAccount.id,
    audienceId,
    sendingDomainId: domainId,
    status,
    subject: ORIGINAL_SUBJECT,
    htmlBody: ORIGINAL_BODY,
  });
}

async function setStatus(id: string, status: CampaignStatus) {
  await currentDb
    .update(campaigns)
    .set({
      status,
      scheduledAt: status === "scheduled" ? new Date(Date.now() + 3_600_000).toISOString() : null,
    })
    .where(eq(campaigns.id, id));
}

async function reload(id: string): Promise<Campaign> {
  return (await currentDb.query.campaigns.findFirst({ where: eq(campaigns.id, id) }))!;
}

async function expectUntouched(id: string, status: CampaignStatus) {
  const row = await reload(id);
  expect(row.status).toBe(status);
  expect(row.subject).toBe(ORIGINAL_SUBJECT);
  expect(row.htmlBody).toBe(ORIGINAL_BODY);
}

// The draft snapshot the composer autosaves.
function draftSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    name: "Test campaign",
    subject: "Swapped subject",
    audienceId,
    sendingDomainId: domainId,
    fromName: "Test Co",
    fromEmail: "news@updates.test.co",
    htmlBody: "<p>Swapped body.</p>",
    ...overrides,
  };
}

const NON_DRAFT = CAMPAIGN_STATUSES.filter((s) => s !== "draft");

beforeEach(async () => {
  currentDb = await testDb();
  currentAccount = await seedAccount(currentDb);
  const domain = await seedDomain(currentDb, currentAccount.id);
  await seedSender(currentDb, currentAccount.id, domain.id, { isDefault: true });
  const audience = await seedAudience(currentDb, currentAccount.id);
  await seedSubscribers(currentDb, currentAccount.id, audience.id, TEST_EMAILS);
  audienceId = audience.id;
  domainId = domain.id;

  const now = nowIso();
  const keyId = newId("key");
  await currentDb.insert(apiKeys).values({
    id: keyId,
    accountId: currentAccount.id,
    name: "k",
    keyHash: `hash_${keyId}`,
    keyPrefix: "day3_live_test",
    scopes: serializeScopes(["campaigns:send"] as never),
    createdBy: "user_test",
    createdAt: now,
    updatedAt: now,
  });
  currentKey = (await currentDb.query.apiKeys.findFirst({ where: eq(apiKeys.id, keyId) }))!;

  enqueued = [];
  betweenReadAndWrite = null;
  afterSendGates = null;
});

describe("session PATCH /api/campaigns/[id]", () => {
  it("edits a draft", async () => {
    const campaign = await seed("draft");
    const res = await sessionPatch(campaign.id, draftSnapshot());
    expect(res.status).toBe(200);
    const row = await reload(campaign.id);
    expect(row.subject).toBe("Swapped subject");
    expect(row.htmlBody).toContain("Swapped body.");
    expect(row.status).toBe("draft");
  });

  it.each(NON_DRAFT)("refuses a %s campaign with 409 and leaves it alone", async (status) => {
    const campaign = await seed(status);
    const res = await sessionPatch(campaign.id, draftSnapshot());
    expect(res.status).toBe(409);
    await expectUntouched(campaign.id, status);
  });

  it("does not land an edit when a submit wins the race after the draft check", async () => {
    const campaign = await seed("draft");
    // The handler has read the row as a draft and passed its early check. Now a
    // concurrent submit flips it into review, before the write.
    betweenReadAndWrite = () => setStatus(campaign.id, "pending_review");

    const res = await sessionPatch(campaign.id, draftSnapshot());

    expect(res.status).toBe(409);
    await expectUntouched(campaign.id, "pending_review");
  });
});

describe("v1 updateCampaign", () => {
  it("still edits a scheduled campaign over the API", async () => {
    const campaign = await seed("scheduled");
    await setStatus(campaign.id, "scheduled");
    const res = await v1Patch(campaign.id, { subject: "Corrected subject" });
    expect(res.status).toBe(200);
    const row = await reload(campaign.id);
    expect(row.subject).toBe("Corrected subject");
    expect(row.status).toBe("scheduled");
    expect(row.scheduledAt).not.toBeNull();
  });

  it("refuses an in-pipeline campaign with 409", async () => {
    const campaign = await seed("sending");
    const res = await v1Patch(campaign.id, { subject: "Swapped subject" });
    expect(res.status).toBe(409);
    await expectUntouched(campaign.id, "sending");
  });

  it.each(["draft", "scheduled"] as const)(
    "does not land an edit when the %s read is stale and the campaign is in review",
    async (staleStatus) => {
      const stale = await seed(staleStatus);
      await setStatus(stale.id, "pending_review");

      // `stale` still says draft / scheduled, so the early check passes. Only the
      // conditional write can stop this.
      await expect(
        updateCampaign(currentDb, currentAccount.id, stale, {
          subject: "Swapped subject",
          html: "<p>Swapped body.</p>",
        }),
      ).rejects.toMatchObject({ status: 409 });
      await expectUntouched(stale.id, "pending_review");
    },
  );
});

describe("writeCampaignContent", () => {
  it("keeps the two doors' editable sets as they were", () => {
    expect([...SESSION_EDITABLE_STATUSES]).toEqual(["draft"]);
    expect([...API_EDITABLE_STATUSES]).toEqual(["draft", "scheduled"]);
  });

  it("returns null and writes nothing when the status is outside the allowed set", async () => {
    const campaign = await seed("scheduled");
    const result = await writeCampaignContent(
      currentDb,
      currentAccount.id,
      campaign.id,
      SESSION_EDITABLE_STATUSES,
      { subject: "Swapped subject" },
    );
    expect(result).toBeNull();
    await expectUntouched(campaign.id, "scheduled");
  });

  it("returns null for another account's campaign", async () => {
    const campaign = await seed("draft");
    const other = await seedAccount(currentDb);
    const result = await writeCampaignContent(
      currentDb,
      other.id,
      campaign.id,
      API_EDITABLE_STATUSES,
      { subject: "Swapped subject" },
    );
    expect(result).toBeNull();
    await expectUntouched(campaign.id, "draft");
  });
});

describe("unschedule", () => {
  it("returns a scheduled campaign to draft on the session door", async () => {
    const campaign = await seed("scheduled");
    await setStatus(campaign.id, "scheduled");
    const res = await sessionUnschedule(campaign.id);
    expect(res.status).toBe(200);
    const row = await reload(campaign.id);
    expect(row.status).toBe("draft");
    expect(row.scheduledAt).toBeNull();
  });

  it("returns a scheduled campaign to draft on the v1 door", async () => {
    const campaign = await seed("scheduled");
    await setStatus(campaign.id, "scheduled");
    const res = await v1Unschedule(campaign.id);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("draft");
    expect((await reload(campaign.id)).scheduledAt).toBeNull();
  });

  it("refuses a campaign that is not scheduled on both doors", async () => {
    const campaign = await seed("sending");
    expect((await sessionUnschedule(campaign.id)).status).toBe(409);
    expect((await v1Unschedule(campaign.id)).status).toBe(409);
    await expectUntouched(campaign.id, "sending");
  });

  it.each(["pending_review", "sending"] as const)(
    "does not revert a %s campaign from a stale scheduled read",
    async (actual) => {
      const stale = await seed("scheduled");
      await setStatus(stale.id, actual);

      await expect(unscheduleCampaign(currentDb, currentAccount, stale)).rejects.toMatchObject({
        status: 409,
      });
      await expectUntouched(stale.id, actual);
    },
  );
});

describe("submitCampaign", () => {
  it("moves a draft into review and enqueues one review job", async () => {
    const campaign = await seed("draft");
    await submitCampaign(currentDb, currentAccount, campaign);
    expect((await reload(campaign.id)).status).toBe("pending_review");
    expect(enqueued).toEqual([
      { type: "review_campaign", campaignId: campaign.id, accountId: currentAccount.id },
    ]);
  });

  it("does not fire twice from the same draft read", async () => {
    const campaign = await seed("draft");
    await submitCampaign(currentDb, currentAccount, campaign);
    await expect(submitCampaign(currentDb, currentAccount, campaign)).rejects.toMatchObject({
      status: 409,
    });
    expect(enqueued).toHaveLength(1);
    expect((await reload(campaign.id)).status).toBe("pending_review");
  });

  it.each(["sending", "scheduled", "sent"] as const)(
    "does not pull a %s campaign back into review from a stale draft read",
    async (actual) => {
      const stale = await seed("draft");
      await setStatus(stale.id, actual);

      await expect(submitCampaign(currentDb, currentAccount, stale)).rejects.toMatchObject({
        status: 409,
      });
      expect(enqueued).toHaveLength(0);
      await expectUntouched(stale.id, actual);
    },
  );
});

describe("scheduleCampaign", () => {
  const inAnHour = () => new Date(Date.now() + 3_600_000);

  it("parks a draft and lets a scheduled campaign move to a new time", async () => {
    const campaign = await seed("draft");
    await scheduleCampaign(currentDb, currentAccount, campaign, inAnHour());
    const parked = await reload(campaign.id);
    expect(parked.status).toBe("scheduled");

    const later = new Date(Date.now() + 7_200_000);
    await scheduleCampaign(currentDb, currentAccount, parked, later);
    const moved = await reload(campaign.id);
    expect(moved.status).toBe("scheduled");
    expect(new Date(moved.scheduledAt!).getTime()).toBe(later.getTime());
  });

  it.each(["draft", "scheduled"] as const)(
    "does not park an in-pipeline campaign from a stale %s read",
    async (staleStatus) => {
      const stale = await seed(staleStatus);
      await setStatus(stale.id, "pending_review");

      await expect(
        scheduleCampaign(currentDb, currentAccount, stale, inAnHour()),
      ).rejects.toMatchObject({ status: 409 });
      const row = await reload(stale.id);
      expect(row.status).toBe("pending_review");
      expect(row.scheduledAt).toBeNull();
    },
  );
});

// The gates must describe the content that enters the pipeline. A content edit
// is legal while the row is still a draft (or scheduled, over the API), so the
// status condition on the write cannot stop one that lands after the gates have
// passed and before the transition. These pin that it cannot get in that way,
// on submit, on schedule and on the cron release.
describe("send gates see the content that enters the pipeline", () => {
  const inAnHour = () => new Date(Date.now() + 3_600_000);

  // Edits that each break one gate, and what the gates would have said.
  const GATE_BREAKING_EDITS = [
    { name: "a blanked subject", patch: async () => ({ subject: "" }) },
    {
      name: "an unverified sending domain",
      patch: async () => ({
        sendingDomainId: (
          await seedDomain(currentDb, currentAccount.id, {
            domain: "unverified.test.co",
            verificationStatus: "pending",
          })
        ).id,
      }),
    },
  ] as const;

  // Start a content write in the gate window, the way a concurrent request
  // would. On Postgres the write blocks on the row lock until the submit
  // commits; pglite (one connection) queues it behind the open transaction,
  // which comes to the same thing. So it is given a moment to land and is NOT
  // awaited to completion here: awaiting it inside the transaction would
  // deadlock. Without the lock it lands well inside that moment, which is what
  // makes these fail against a gate-then-transition implementation.
  function editInGateWindow(
    id: string,
    allowed: readonly CampaignStatus[],
    patch: Record<string, string>,
  ) {
    let edit: Promise<Campaign | null> | null = null;
    afterSendGates = async () => {
      afterSendGates = null;
      edit = writeCampaignContent(currentDb, currentAccount.id, id, allowed, patch);
      await Promise.race([edit, new Promise((resolve) => setTimeout(resolve, 100))]);
    };
    return async () => {
      expect(edit).not.toBeNull();
      return edit!;
    };
  }

  // Whatever the interleaving, a campaign past the gates carries the content
  // the gates evaluated.
  async function expectGatedContent(id: string, status: CampaignStatus) {
    const row = await reload(id);
    expect(row.status).toBe(status);
    expect(row.subject).toBe(ORIGINAL_SUBJECT);
    expect(row.sendingDomainId).toBe(domainId);
  }

  it.each(GATE_BREAKING_EDITS)(
    "submit: $name landing after the gates does not enter review",
    async ({ patch }) => {
      const campaign = await seed("draft");
      const settled = editInGateWindow(campaign.id, SESSION_EDITABLE_STATUSES, await patch());

      await submitCampaign(currentDb, currentAccount, campaign);

      // The edit lost: it found the campaign already in review.
      expect(await settled()).toBeNull();
      await expectGatedContent(campaign.id, "pending_review");
      expect(enqueued).toHaveLength(1);
    },
  );

  it.each(GATE_BREAKING_EDITS)(
    "submit: gates run on the live row, not the caller's stale read ($name)",
    async ({ patch }) => {
      const stale = await seed("draft");
      // Committed before the submit starts, after the caller read the row.
      await writeCampaignContent(
        currentDb,
        currentAccount.id,
        stale.id,
        SESSION_EDITABLE_STATUSES,
        await patch(),
      );

      await expect(submitCampaign(currentDb, currentAccount, stale)).rejects.toMatchObject({
        status: expect.toBeOneOf([400, 403]),
      });
      expect((await reload(stale.id)).status).toBe("draft");
      expect(enqueued).toHaveLength(0);
    },
  );

  it.each(GATE_BREAKING_EDITS)(
    "schedule: $name landing after the gates is not parked",
    async ({ patch }) => {
      const campaign = await seed("draft");
      const settled = editInGateWindow(campaign.id, SESSION_EDITABLE_STATUSES, await patch());

      await scheduleCampaign(currentDb, currentAccount, campaign, inAnHour());

      // Session door: a scheduled campaign is not editable, so the edit lost.
      expect(await settled()).toBeNull();
      await expectGatedContent(campaign.id, "scheduled");
    },
  );

  it("schedule: gates run on the live row, not the caller's stale read", async () => {
    const stale = await seed("draft");
    await writeCampaignContent(currentDb, currentAccount.id, stale.id, SESSION_EDITABLE_STATUSES, {
      subject: "",
    });

    await expect(
      scheduleCampaign(currentDb, currentAccount, stale, inAnHour()),
    ).rejects.toMatchObject({ status: 400 });
    const row = await reload(stale.id);
    expect(row.status).toBe("draft");
    expect(row.scheduledAt).toBeNull();
  });

  it.each(GATE_BREAKING_EDITS)(
    "cron release: a v1 edit ($name) landing after the gates does not enter review",
    async ({ patch }) => {
      const campaign = await seed("draft");
      await currentDb
        .update(campaigns)
        .set({ status: "scheduled", scheduledAt: new Date(Date.now() - 60_000).toISOString() })
        .where(eq(campaigns.id, campaign.id));
      // The v1 door may edit a scheduled campaign, so this write is legal right
      // up to the moment the release claims the row.
      const settled = editInGateWindow(campaign.id, API_EDITABLE_STATUSES, await patch());

      const queue = new FakeQueue();
      const released = await releaseDueCampaigns(currentDb, queue, new Date());

      expect(released).toBe(1);
      expect(await settled()).toBeNull();
      await expectGatedContent(campaign.id, "pending_review");
      expect(queue.messages).toEqual([
        { type: "review_campaign", campaignId: campaign.id, accountId: currentAccount.id },
      ]);
    },
  );

  it("cron release: returns a campaign whose v1 edit broke a gate to draft", async () => {
    const campaign = await seed("draft");
    await currentDb
      .update(campaigns)
      .set({ status: "scheduled", scheduledAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(campaigns.id, campaign.id));
    await writeCampaignContent(currentDb, currentAccount.id, campaign.id, API_EDITABLE_STATUSES, {
      subject: "",
    });

    const queue = new FakeQueue();
    expect(await releaseDueCampaigns(currentDb, queue, new Date())).toBe(0);

    const row = await reload(campaign.id);
    expect(row.status).toBe("draft");
    expect(row.pausedReason).toMatch(/subject/i);
    expect(queue.messages).toHaveLength(0);
  });

  // pglite has one connection, so it cannot show two sessions contending for a
  // row. What it can show is that the row lock is asked for, before the gates
  // read anything and before the transition, inside one transaction.
  it("takes the campaign row lock before the gates and the transition", async () => {
    const statements: string[] = [];
    const pg = new PGlite();
    await applyMigrations(pg);
    const db = drizzle(pg, {
      schema,
      logger: { logQuery: (query) => statements.push(query.toLowerCase()) },
    }) as unknown as Db;

    const account = await seedAccount(db);
    const domain = await seedDomain(db, account.id);
    const audience = await seedAudience(db, account.id);
    await seedSubscribers(db, account.id, audience.id, TEST_EMAILS);
    const base = { accountId: account.id, audienceId: audience.id, sendingDomainId: domain.id };
    const queue = new FakeQueue();

    const lockAt = () => statements.findIndex((q) => /from "campaigns".* for update/.test(q));
    const firstAt = (pattern: RegExp) => statements.findIndex((q) => pattern.test(q));
    const expectLockedFirst = () => {
      const lock = lockAt();
      expect(lock).toBeGreaterThanOrEqual(0);
      // The gates read the sending domain; the transition updates the campaign.
      expect(firstAt(/from "sending_domains"/)).toBeGreaterThan(lock);
      expect(firstAt(/^update "campaigns"/)).toBeGreaterThan(lock);
    };

    const submitted = await seedCampaign(db, base);
    statements.length = 0;
    await submitCampaign(db, account, submitted);
    expectLockedFirst();

    const parked = await seedCampaign(db, base);
    statements.length = 0;
    await scheduleCampaign(db, account, parked, inAnHour());
    expectLockedFirst();

    await db
      .update(campaigns)
      .set({ scheduledAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(campaigns.id, parked.id));
    statements.length = 0;
    expect(await releaseDueCampaigns(db, queue, new Date())).toBe(1);
    expectLockedFirst();
  });
});
