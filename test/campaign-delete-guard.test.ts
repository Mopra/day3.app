import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  apiKeys,
  campaignRecipients,
  campaigns,
  riskReviews,
  CAMPAIGN_STATUSES,
  type Account,
  type ApiKey,
  type Campaign,
  type CampaignStatus,
} from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import { serializeScopes } from "../src/api/v1/scopes";
import { seedAccount, seedAudience, seedCampaign, seedDomain, testDb } from "./helpers";

// Deleting a campaign is decided on the row as it is at the moment of the
// delete, on both front doors. These tests pin each door's deletable set, that
// a stale read cannot remove a campaign that has since entered the pipeline,
// and that the cleanup of child rows only happens when the guarded delete won.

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

// The seam for the race: runs right after a route has loaded the campaign and
// before it does anything with it, which is the window a concurrent submit, the
// cron release or the worker lands in.
let afterRouteRead: (() => Promise<void>) | null = null;

vi.mock("../src/api/finders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/finders")>();
  return {
    ...actual,
    findCampaign: async (...args: Parameters<typeof actual.findCampaign>) => {
      const result = await actual.findCampaign(...args);
      if (afterRouteRead) await afterRouteRead();
      return result;
    },
  };
});

vi.mock("../src/api/v1/campaigns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/v1/campaigns")>();
  return {
    ...actual,
    findCampaignOr404: async (...args: Parameters<typeof actual.findCampaignOr404>) => {
      const result = await actual.findCampaignOr404(...args);
      if (afterRouteRead) await afterRouteRead();
      return result;
    },
  };
});

const sessionItemRoute = await import("../app/api/campaigns/[id]/route");
const v1ItemRoute = await import("../app/api/v1/campaigns/[campaignId]/route");
const { deleteCampaign, SESSION_DELETABLE_STATUSES, API_DELETABLE_STATUSES } = await import(
  "../src/services/campaign-write"
);

let audienceId: string;
let domainId: string;

function request(url: string): never {
  const req = new Request(`http://localhost${url}`, {
    method: "DELETE",
    headers: { authorization: "Bearer day3_live_test" },
  });
  // The v1 wrapper reads req.nextUrl; a plain Request needs it grafted on.
  Object.defineProperty(req, "nextUrl", { value: new URL(req.url), configurable: true });
  return req as never;
}

function sessionDelete(id: string): Promise<Response> {
  return sessionItemRoute.DELETE(request(`/api/campaigns/${id}`), {
    params: Promise.resolve({ id }),
  } as never);
}

function v1Delete(id: string): Promise<Response> {
  return v1ItemRoute.DELETE(request(`/api/v1/campaigns/${id}`), {
    params: Promise.resolve({ campaignId: id }),
  } as never);
}

const DOORS = [
  { door: "session", del: sessionDelete },
  { door: "v1", del: v1Delete },
] as const;

async function seed(status: CampaignStatus = "draft", accountId = currentAccount.id) {
  return seedCampaign(currentDb, {
    accountId,
    audienceId,
    sendingDomainId: domainId,
    status,
  });
}

async function setStatus(id: string, status: CampaignStatus) {
  await currentDb.update(campaigns).set({ status }).where(eq(campaigns.id, id));
}

async function reload(id: string): Promise<Campaign | undefined> {
  return currentDb.query.campaigns.findFirst({ where: eq(campaigns.id, id) });
}

// One recipient row and one risk review, the child rows a hard delete removes.
async function seedChildren(campaign: Campaign, opts: { sent?: boolean } = {}) {
  const now = nowIso();
  await currentDb.insert(campaignRecipients).values({
    id: newId("rcp"),
    campaignId: campaign.id,
    accountId: campaign.accountId,
    email: "reader@example.com",
    status: opts.sent ? "sent" : "pending",
    sentAt: opts.sent ? now : null,
    createdAt: now,
    updatedAt: now,
  } as typeof campaignRecipients.$inferInsert);
  await currentDb.insert(riskReviews).values({
    id: newId("rev"),
    accountId: campaign.accountId,
    campaignId: campaign.id,
    riskLevel: "low",
    riskScore: 1,
    categoriesJson: "[]",
    summary: "ok",
    recommendedAction: "approve",
    createdAt: now,
  } as typeof riskReviews.$inferInsert);
}

async function childCounts(campaignId: string) {
  const recipients = await currentDb
    .select({ id: campaignRecipients.id })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaignId, campaignId));
  const reviews = await currentDb
    .select({ id: riskReviews.id })
    .from(riskReviews)
    .where(eq(riskReviews.campaignId, campaignId));
  return { recipients: recipients.length, reviews: reviews.length };
}

// Still there, not soft-deleted, in the given status, children intact.
async function expectIntact(id: string, status: CampaignStatus) {
  const row = await reload(id);
  expect(row).toBeDefined();
  expect(row!.status).toBe(status);
  expect(row!.deletedAt).toBeNull();
  expect(await childCounts(id)).toEqual({ recipients: 1, reviews: 1 });
}

const SESSION_REFUSED = ["generating_recipients", "sending"] as const;
const V1_ALLOWED = ["draft", "scheduled"] as const;
const V1_REFUSED = CAMPAIGN_STATUSES.filter((s) => s !== "draft" && s !== "scheduled");
const SESSION_ALLOWED = CAMPAIGN_STATUSES.filter(
  (s) => s !== "generating_recipients" && s !== "sending",
);

beforeEach(async () => {
  currentDb = await testDb();
  currentAccount = await seedAccount(currentDb);
  domainId = (await seedDomain(currentDb, currentAccount.id)).id;
  audienceId = (await seedAudience(currentDb, currentAccount.id)).id;

  const now = nowIso();
  const keyId = newId("key");
  await currentDb.insert(apiKeys).values({
    id: keyId,
    accountId: currentAccount.id,
    name: "k",
    keyHash: `hash_${keyId}`,
    keyPrefix: "day3_live_test",
    scopes: serializeScopes([] as never),
    createdBy: "user_test",
    createdAt: now,
    updatedAt: now,
  });
  currentKey = (await currentDb.query.apiKeys.findFirst({ where: eq(apiKeys.id, keyId) }))!;

  afterRouteRead = null;
});

describe("deletable statuses", () => {
  it("keeps the two doors' deletable sets as they were", () => {
    expect([...SESSION_DELETABLE_STATUSES].sort()).toEqual([...SESSION_ALLOWED].sort());
    expect([...API_DELETABLE_STATUSES].sort()).toEqual([...V1_ALLOWED].sort());
  });
});

describe("session DELETE /api/campaigns/[id]", () => {
  it.each(SESSION_ALLOWED)("deletes a %s campaign with its child rows", async (status) => {
    const campaign = await seed(status);
    await seedChildren(campaign);

    const res = await sessionDelete(campaign.id);

    expect(res.status).toBe(200);
    expect(await reload(campaign.id)).toBeUndefined();
    expect(await childCounts(campaign.id)).toEqual({ recipients: 0, reviews: 0 });
  });

  it.each(SESSION_REFUSED)("refuses a %s campaign with 409 and leaves it alone", async (status) => {
    const campaign = await seed(status);
    await seedChildren(campaign);

    const res = await sessionDelete(campaign.id);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(/pause the campaign/i);
    await expectIntact(campaign.id, status);
  });

  it("soft-deletes a campaign that reached inboxes and keeps its ledger", async () => {
    const campaign = await seed("sent");
    await seedChildren(campaign, { sent: true });

    const res = await sessionDelete(campaign.id);

    expect(res.status).toBe(200);
    const row = await reload(campaign.id);
    expect(row!.deletedAt).not.toBeNull();
    expect(row!.status).toBe("sent");
    expect(await childCounts(campaign.id)).toEqual({ recipients: 1, reviews: 1 });
    // Gone as far as the tenant is concerned.
    expect((await sessionDelete(campaign.id)).status).toBe(404);
  });

  it.each(SESSION_REFUSED)(
    "does not delete when the campaign turns %s after the route read it",
    async (actual) => {
      const campaign = await seed("approved");
      await seedChildren(campaign);
      afterRouteRead = () => setStatus(campaign.id, actual);

      const res = await sessionDelete(campaign.id);

      expect(res.status).toBe(409);
      await expectIntact(campaign.id, actual);
    },
  );

  it("does not soft-delete a paused campaign that resumed sending after the read", async () => {
    const campaign = await seed("paused");
    await seedChildren(campaign, { sent: true });
    afterRouteRead = () => setStatus(campaign.id, "sending");

    const res = await sessionDelete(campaign.id);

    expect(res.status).toBe(409);
    await expectIntact(campaign.id, "sending");
  });
});

describe("v1 DELETE /api/v1/campaigns/{id}", () => {
  it.each(V1_ALLOWED)("deletes a %s campaign with its child rows", async (status) => {
    const campaign = await seed(status);
    await seedChildren(campaign);

    const res = await v1Delete(campaign.id);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: campaign.id, object: "campaign", deleted: true });
    expect(await reload(campaign.id)).toBeUndefined();
    expect(await childCounts(campaign.id)).toEqual({ recipients: 0, reviews: 0 });
  });

  it.each(V1_REFUSED)("refuses a %s campaign with 409 and leaves it alone", async (status) => {
    const campaign = await seed(status);
    await seedChildren(campaign);

    const res = await v1Delete(campaign.id);

    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain(`status \\"${status}\\" cannot be deleted`);
    await expectIntact(campaign.id, status);
  });

  it.each(V1_ALLOWED.flatMap((stale) => (["pending_review", "sending"] as const).map((actual) => ({ stale, actual }))))(
    "does not delete when a $stale campaign turns $actual after the route read it",
    async ({ stale, actual }) => {
      const campaign = await seed(stale);
      await seedChildren(campaign);
      afterRouteRead = () => setStatus(campaign.id, actual);

      const res = await v1Delete(campaign.id);

      expect(res.status).toBe(409);
      // The refusal names the status the campaign is in now, not the stale one.
      expect(JSON.stringify(await res.json())).toContain(`status \\"${actual}\\"`);
      await expectIntact(campaign.id, actual);
    },
  );
});

describe("both doors", () => {
  it.each(DOORS)("$door: another account's campaign is a 404 and stays", async ({ del }) => {
    const other = await seedAccount(currentDb);
    const campaign = await seed("draft", other.id);
    await seedChildren(campaign);

    const res = await del(campaign.id);

    expect(res.status).toBe(404);
    await expectIntact(campaign.id, "draft");
  });

  it.each(DOORS)("$door: a campaign deleted after the read is a 404", async ({ del }) => {
    const campaign = await seed("draft");
    afterRouteRead = async () => {
      await currentDb.delete(campaigns).where(eq(campaigns.id, campaign.id));
    };

    expect((await del(campaign.id)).status).toBe(404);
  });
});

describe("deleteCampaign", () => {
  it("refuses another account's campaign even when called directly", async () => {
    const campaign = await seed("draft");
    await seedChildren(campaign);
    const other = await seedAccount(currentDb);

    const result = await deleteCampaign(
      currentDb,
      other.id,
      campaign.id,
      SESSION_DELETABLE_STATUSES,
    );

    expect(result).toEqual({ deleted: false, status: null });
    await expectIntact(campaign.id, "draft");
  });

  it("reports the live status when it is outside the allowed set", async () => {
    const campaign = await seed("pending_review");
    await seedChildren(campaign);

    const result = await deleteCampaign(
      currentDb,
      currentAccount.id,
      campaign.id,
      API_DELETABLE_STATUSES,
    );

    expect(result).toEqual({ deleted: false, status: "pending_review" });
    await expectIntact(campaign.id, "pending_review");
  });

  it("does not delete an already soft-deleted campaign again", async () => {
    const campaign = await seed("sent");
    await seedChildren(campaign, { sent: true });
    await deleteCampaign(currentDb, currentAccount.id, campaign.id, SESSION_DELETABLE_STATUSES);
    const first = (await reload(campaign.id))!.deletedAt;

    const again = await deleteCampaign(
      currentDb,
      currentAccount.id,
      campaign.id,
      SESSION_DELETABLE_STATUSES,
    );

    expect(again).toEqual({ deleted: false, status: null });
    expect((await reload(campaign.id))!.deletedAt).toBe(first);
    expect(await childCounts(campaign.id)).toEqual({ recipients: 1, reviews: 1 });
  });

  it("leaves another campaign's rows alone", async () => {
    const doomed = await seed("draft");
    const kept = await seed("draft");
    await seedChildren(doomed);
    await seedChildren(kept);

    await deleteCampaign(currentDb, currentAccount.id, doomed.id, API_DELETABLE_STATUSES);

    expect(await reload(doomed.id)).toBeUndefined();
    await expectIntact(kept.id, "draft");
  });
});
