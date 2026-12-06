import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { accounts } from "../src/db/schema";
import { seedAccount, testDb } from "./helpers";

// POST /api/account/billing/refresh through the REAL requireAccount gate. Only
// the seams are faked: getDb (hermetic pglite), Clerk (a controllable session
// and billing answer) and the rate limiter's verdict (it needs Redis).
let currentDb: Db;
let session: { userId: string | null; orgId: string | null };
let limited = false;
let billingCalls = 0;
let liveSlug = "5k_plan";

vi.mock("../src/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/client")>();
  return { ...actual, getDb: () => currentDb };
});

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => ({ ...session, orgRole: "org:admin", has: () => false }),
  clerkClient: async () => ({
    organizations: { getOrganization: async () => ({ name: "Acme Inc", publicMetadata: {} }) },
    billing: {
      getOrganizationBillingSubscription: async () => {
        billingCalls += 1;
        return {
          subscriptionItems: [
            { status: "active", plan: { slug: liveSlug }, periodStart: Date.now(), periodEnd: Date.now() + 86_400_000 },
          ],
        };
      },
    },
  }),
}));

vi.mock("../src/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/rate-limit")>();
  return {
    ...actual,
    checkRateLimit: async () =>
      limited
        ? { allowed: false, retryAfterSeconds: 30, limit: 30, remaining: 0 }
        : { allowed: true, retryAfterSeconds: 0, limit: 30, remaining: 29 },
  };
});

async function call(body?: unknown): Promise<Response> {
  const { POST } = await import("../app/api/account/billing/refresh/route");
  const req = new Request("http://localhost/api/account/billing/refresh", {
    method: "POST",
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return POST(req as never, {} as never);
}

const freeRow = (db: Db, clerkOrgId: string) =>
  seedAccount(db, {
    clerkOrgId,
    plan: "free_org",
    sendingEnabled: false,
    monthlyEmailLimit: 0,
  });

beforeEach(async () => {
  currentDb = await testDb();
  session = { userId: "user_1", orgId: "org_route" };
  limited = false;
  billingCalls = 0;
  liveSlug = "5k_plan";
});

describe("POST /api/account/billing/refresh", () => {
  it("is 401 when signed out, and asks Clerk nothing", async () => {
    session = { userId: null, orgId: null };
    const res = await call();
    expect(res.status).toBe(401);
    expect(billingCalls).toBe(0);
  });

  it("is 403 with no active organization", async () => {
    session = { userId: "user_1", orgId: null };
    const res = await call();
    expect(res.status).toBe(403);
    expect(billingCalls).toBe(0);
  });

  it("records the plan Clerk reports for the session's org and returns the row", async () => {
    const acc = await freeRow(currentDb, "org_route");

    const res = await call();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { refreshed: boolean; account: { id: string; plan: string } };
    expect(body.refreshed).toBe(true);
    expect(body.account).toMatchObject({ id: acc.id, plan: "5k_plan" });
    const row = await currentDb.query.accounts.findFirst({ where: eq(accounts.id, acc.id) });
    expect(row?.plan).toBe("5k_plan");
    expect(row?.sendingEnabled).toBe(true);
  });

  it("over the limit, serves the stored row without calling Clerk or writing", async () => {
    const acc = await freeRow(currentDb, "org_route");
    limited = true;

    const res = await call();

    expect(res.status).toBe(200);
    const body = (await res.json()) as { refreshed: boolean; account: { plan: string } };
    expect(body).toMatchObject({ refreshed: false, account: { plan: "free_org" } });
    expect(billingCalls).toBe(0);
    const row = await currentDb.query.accounts.findFirst({ where: eq(accounts.id, acc.id) });
    expect(row?.plan).toBe("free_org");
  });

  it("ignores anything the client sends: no plan, account or org can be chosen", async () => {
    const mine = await freeRow(currentDb, "org_route");
    const other = await freeRow(currentDb, "org_someone_else");
    liveSlug = "1k_plan";

    const res = await call({
      plan: "1m_plan",
      accountId: other.id,
      clerkOrgId: "org_someone_else",
      account: { plan: "1m_plan", sendingEnabled: true },
    });

    expect(res.status).toBe(200);
    const read = (id: string) => currentDb.query.accounts.findFirst({ where: eq(accounts.id, id) });
    // The caller's own org gets what Clerk says, not what the body asked for.
    expect((await read(mine.id))?.plan).toBe("1k_plan");
    expect((await read(other.id))?.plan).toBe("free_org");
  });
});
