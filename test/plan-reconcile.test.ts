import { afterEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { createClerkClient, type ClerkClient } from "@clerk/backend";
import { accounts } from "../src/db/schema";
import type { Db } from "../src/db/client";
import {
  applySubscriptionEvent,
  applySubscriptionWebhook,
  reconcilePlanFromClerk,
  syncCurrentOrganization,
} from "../src/services/accounts";
import {
  billingStateFromSubscription,
  readClerkBillingState,
  type SubscriptionLike,
} from "../src/services/clerk-billing";
import { checkSendEligibility } from "../src/services/plans";
import { testDb, seedAccount } from "./helpers";

// An upgrade must show immediately. These cover the on-demand reconcile that asks
// Clerk for one org's subscription instead of waiting for the webhook, the two
// ways a completed upgrade used to be undone (a late "ended" event, a stale
// session claim), and the rule that none of it can be driven by client input.

const JUNE = Date.parse("2026-06-01T00:00:00.000Z");
const JULY = Date.parse("2026-07-01T00:00:00.000Z");

const item = (slug: string | null, status = "active", extra: Record<string, unknown> = {}) => ({
  status,
  plan: slug === null ? null : { slug },
  periodStart: JUNE,
  periodEnd: JULY,
  ...extra,
});

type Billing = SubscriptionLike | (() => Promise<SubscriptionLike>) | Error;

// Clerk stub. `billing` is what getOrganizationBillingSubscription answers: a
// subscription, a function (to count calls or hang), or an error to throw.
function fakeClerk(opts: {
  billing?: Billing;
  publicMetadata?: Record<string, unknown>;
  orgFails?: boolean;
}): ClerkClient {
  const stub = {
    organizations: {
      getOrganization: async () => {
        if (opts.orgFails) throw new Error("clerk is down");
        return { name: "Acme Inc", publicMetadata: opts.publicMetadata ?? {} };
      },
    },
    users: {
      getUser: async () => ({
        primaryEmailAddressId: "eml_1",
        emailAddresses: [{ id: "eml_1", emailAddress: "a@acme.com" }],
      }),
    },
    ...(opts.billing === undefined
      ? {}
      : {
          billing: {
            getOrganizationBillingSubscription: async () => {
              if (opts.billing instanceof Error) throw opts.billing;
              return typeof opts.billing === "function" ? opts.billing() : opts.billing;
            },
          },
        }),
  };
  return stub as unknown as ClerkClient;
}

const read = async (db: Db, id: string) =>
  (await db.query.accounts.findFirst({ where: eq(accounts.id, id) }))!;

const freeAccount = (db: Db, clerkOrgId: string, extra: Record<string, unknown> = {}) =>
  seedAccount(db, {
    clerkOrgId,
    plan: "free_org",
    subscriptionStatus: "active",
    sendingEnabled: false,
    monthlyEmailLimit: 0,
    ...extra,
  });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("billingStateFromSubscription", () => {
  it("reads the live paid item with its period", () => {
    expect(billingStateFromSubscription({ subscriptionItems: [item("5k_plan")] })).toEqual({
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: "2026-06-01T00:00:00.000Z",
      periodEnd: "2026-07-01T00:00:00.000Z",
    });
  });

  it("prefers the most generous live tier over a lingering free item", () => {
    const state = billingStateFromSubscription({
      subscriptionItems: [item("free_org"), item("1k_plan"), item("25k_plan", "ended")],
    });
    expect(state?.planSlug).toBe("1k_plan");
    expect(state?.lifecycle).toBe("active");
  });

  it("carries past_due from the live item", () => {
    const state = billingStateFromSubscription({ subscriptionItems: [item("10k_plan", "past_due")] });
    expect(state).toMatchObject({ planSlug: "10k_plan", lifecycle: "past_due" });
  });

  it("reads 'holds no plan' only from items that are all positively terminal", () => {
    for (const status of ["ended", "abandoned", "expired", "incomplete"]) {
      expect(
        billingStateFromSubscription({ subscriptionItems: [item("5k_plan", status)] }),
      ).toEqual({ planSlug: undefined, lifecycle: "ended", periodStart: null, periodEnd: null });
    }
    expect(
      billingStateFromSubscription({
        subscriptionItems: [item("5k_plan", "ended"), item("1k_plan", "abandoned")],
      })?.lifecycle,
    ).toBe("ended");
  });

  it("never reads an empty item list as 'holds no plan'", () => {
    // The SDK turns a missing subscription_items into [], so empty cannot be
    // told apart from a response whose shape changed.
    expect(billingStateFromSubscription({ subscriptionItems: [] })).toBeNull();
  });

  it("never acts on a status it does not know", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Alone: a new status (a trial, say) must not read as "no plan".
    expect(billingStateFromSubscription({ subscriptionItems: [item("5k_plan", "trialing")] })).toBeNull();
    // Beside terminal items: still not "no plan".
    expect(
      billingStateFromSubscription({
        subscriptionItems: [item("free_org", "ended"), item("5k_plan", "trialing")],
      }),
    ).toBeNull();
    // Beside a live free item: the unknown one might be the paid plan.
    expect(
      billingStateFromSubscription({
        subscriptionItems: [item("free_org"), item("5k_plan", "trialing")],
      }),
    ).toBeNull();
    expect(
      billingStateFromSubscription({ subscriptionItems: [item("5k_plan", "active", { status: null })] }),
    ).toBeNull();
  });

  it("refuses to guess when a canceled item is still inside its period", () => {
    const sub = { subscriptionItems: [item("5k_plan", "canceled")] };
    expect(billingStateFromSubscription(sub, JUNE + 1000)).toBeNull();
    // Past its period it should have become "ended". Until Clerk says so, a
    // canceled item is not positive evidence that the plan is gone.
    expect(billingStateFromSubscription(sub, JULY + 1000)).toBeNull();
  });

  it("refuses to rank an unknown slug, even beside an active free item", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Ranking the unknown slug lowest would let the lingering free item win and
    // record Free for an org paying under a mis-spelled slug.
    expect(
      billingStateFromSubscription({ subscriptionItems: [item("free_org"), item("10K_plan")] }),
    ).toBeNull();
    expect(billingStateFromSubscription({ subscriptionItems: [item("10K_plan")] })).toBeNull();
    expect(billingStateFromSubscription({ subscriptionItems: [item("free_org"), item(null)] })).toBeNull();
  });

  it("does not take a canceled paid plan away early because a free item is active", () => {
    // The shape of a cancellation: the paid item is canceled but runs to the end
    // of its period, and the free item is already live beside it.
    const sub = { subscriptionItems: [item("5k_plan", "canceled"), item("free_org")] };
    expect(billingStateFromSubscription(sub, JUNE + 1000)).toBeNull();
    // After the paid period, the free item is simply the plan.
    expect(billingStateFromSubscription(sub, JULY + 1000)).toMatchObject({
      planSlug: "free_org",
      lifecycle: "active",
    });
  });

  it("is not held back by a canceled item worth less than the live one", () => {
    // The shape of an upgrade: the old tier is canceled, the new one is live.
    const state = billingStateFromSubscription(
      { subscriptionItems: [item("1k_plan", "canceled"), item("5k_plan")] },
      JUNE + 1000,
    );
    expect(state?.planSlug).toBe("5k_plan");
  });

  it("refuses to guess from an item that has not started, or a shape it does not know", () => {
    expect(billingStateFromSubscription({ subscriptionItems: [item("5k_plan", "upcoming")] })).toBeNull();
    expect(billingStateFromSubscription(null)).toBeNull();
    expect(billingStateFromSubscription({} as SubscriptionLike)).toBeNull();
  });
});

describe("readClerkBillingState", () => {
  it("gives up at the deadline instead of hanging on a slow Clerk", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const clerk = fakeClerk({ billing: () => new Promise<SubscriptionLike>(() => {}) });
    const started = Date.now();
    expect(await readClerkBillingState(clerk, "org_slow", 30)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("answers null, never throws, when Clerk errors or has no billing API", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await readClerkBillingState(fakeClerk({ billing: new Error("boom") }), "org_x")).toBeNull();
    expect(await readClerkBillingState(fakeClerk({}), "org_x")).toBeNull();
  });
});

// The hand-built camelCase objects above only prove the logic. These go through
// the real SDK: a snake_case body as Clerk's Backend API sends it, fetched and
// deserialized by @clerk/backend itself, so a field this code reads under the
// wrong name (or a renamed one after an SDK bump) fails here.
describe("readClerkBillingState through the real Clerk SDK", () => {
  const wireItem = (slug: string, status: string, extra: Record<string, unknown> = {}) => ({
    object: "commerce_subscription_item",
    id: `csubi_${slug}`,
    status,
    plan_period: "month",
    period_start: JUNE,
    period_end: JULY,
    created_at: JUNE,
    updated_at: JUNE,
    canceled_at: null,
    past_due_at: null,
    ended_at: null,
    lifetime_paid: null,
    amount: { amount: 300, amount_formatted: "3.00", currency: "USD", currency_symbol: "$" },
    plan_id: `cplan_${slug}`,
    plan: {
      object: "commerce_plan",
      id: `cplan_${slug}`,
      name: slug,
      slug,
      description: null,
      is_default: slug === "free_org",
      is_recurring: true,
      has_base_fee: slug !== "free_org",
      publicly_visible: true,
      fee: { amount: 300, amount_formatted: "3.00", currency: "USD", currency_symbol: "$" },
      annual_fee: null,
      annual_monthly_fee: null,
      for_payer_type: "org",
      features: [],
      avatar_url: null,
      free_trial_days: null,
      free_trial_enabled: false,
    },
    ...extra,
  });
  const wireSubscription = (items: unknown[]) => ({
    object: "commerce_subscription",
    id: "csub_1",
    status: "active",
    payer_id: "cpayer_1",
    created_at: JUNE,
    updated_at: JUNE,
    active_at: JUNE,
    past_due_at: null,
    subscription_items: items,
    next_payment: null,
    eligible_for_free_trial: false,
  });

  // A real client whose HTTP layer is the only fake.
  function sdk(respond: () => Response) {
    const urls: string[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      urls.push(String(input instanceof Request ? input.url : input));
      return respond();
    });
    vi.stubGlobal("fetch", fetchMock);
    return { clerk: createClerkClient({ secretKey: "sk_test_not_a_real_key" }), urls };
  }
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads plan, lifecycle and period from a snake_case subscription", async () => {
    const { clerk, urls } = sdk(() =>
      jsonResponse(wireSubscription([wireItem("free_org", "ended"), wireItem("5k_plan", "active")])),
    );

    const state = await readClerkBillingState(clerk, "org_wire");

    expect(state).toEqual({
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: "2026-06-01T00:00:00.000Z",
      periodEnd: "2026-07-01T00:00:00.000Z",
    });
    // One org, one GET: the read is targeted.
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/organizations/org_wire/billing/subscription");
  });

  it("reads past_due off the wire", async () => {
    const { clerk } = sdk(() => jsonResponse(wireSubscription([wireItem("10k_plan", "past_due")])));
    expect(await readClerkBillingState(clerk, "org_wire")).toMatchObject({
      planSlug: "10k_plan",
      lifecycle: "past_due",
    });
  });

  it("treats every error status as no answer, a 404 included", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const status of [404, 429, 500, 503]) {
      const { clerk } = sdk(() =>
        jsonResponse({ errors: [{ code: "resource_not_found", message: "not found" }] }, status),
      );
      expect(await readClerkBillingState(clerk, `org_err_${status}`)).toBeNull();
    }
  });
});

describe("reconcilePlanFromClerk", () => {
  it("makes a paid upgrade effective at once, with no webhook", async () => {
    const db = await testDb();
    const acc = await freeAccount(db, "org_up");
    expect(checkSendEligibility(acc)).toMatchObject({ allowed: true, sandbox: true });

    const result = await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("free_org", "ended"), item("1k_plan")] } }),
      "org_up",
    );

    expect(result?.refreshed).toBe(true);
    expect(result?.account.plan).toBe("1k_plan");
    const row = await read(db, acc.id);
    expect(row.plan).toBe("1k_plan");
    expect(row.subscriptionStatus).toBe("active");
    expect(row.sendingEnabled).toBe(true);
    expect(row.monthlyEmailLimit).toBe(1000);
    // What the plan unlocks, not only the label: a real send, out of the sandbox.
    expect(checkSendEligibility(row)).toEqual({ allowed: true, sandbox: false });
  });

  it("is idempotent, and converges with the webhook that lands afterwards", async () => {
    const db = await testDb();
    const acc = await freeAccount(db, "org_idem", { monthlyEmailSentCount: 0 });
    const clerk = fakeClerk({ billing: { subscriptionItems: [item("5k_plan")] } });

    await reconcilePlanFromClerk(db, clerk, "org_idem");
    await db.update(accounts).set({ monthlyEmailSentCount: 40 }).where(eq(accounts.id, acc.id));
    await reconcilePlanFromClerk(db, clerk, "org_idem");
    await applySubscriptionEvent(db, {
      clerkOrgId: "org_idem",
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: new Date(JUNE).toISOString(),
      periodEnd: new Date(JULY).toISOString(),
    });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("5k_plan");
    expect(row.monthlyEmailLimit).toBe(5000);
    // Same period reported three times: usage is not zeroed again.
    expect(row.monthlyEmailSentCount).toBe(40);
  });

  it("is not upgrade-only: a cancellation that has taken effect lands too", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_down", plan: "10k_plan" });

    await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("10k_plan", "ended"), item("free_org")] } }),
      "org_down",
    );

    const row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);
    expect(row.monthlyEmailLimit).toBe(0);
    expect(row.subscriptionStatus).toBe("active");
  });

  it("applies a switch to a smaller plan, and past_due", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_switch", plan: "10k_plan" });

    await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("1k_plan")] } }),
      "org_switch",
    );
    let row = await read(db, acc.id);
    expect(row.plan).toBe("1k_plan");
    expect(row.monthlyEmailLimit).toBe(1000);

    await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("1k_plan", "past_due")] } }),
      "org_switch",
    );
    row = await read(db, acc.id);
    expect(row.plan).toBe("1k_plan");
    expect(row.subscriptionStatus).toBe("past_due");
    expect(row.sendingEnabled).toBe(false);
  });

  it("keeps a plan that runs to the end of its paid period", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_cancel_pending", plan: "10k_plan" });

    const result = await reconcilePlanFromClerk(
      db,
      fakeClerk({
        billing: { subscriptionItems: [item("10k_plan", "canceled", { periodEnd: Date.now() + 86_400_000 })] },
      }),
      "org_cancel_pending",
    );

    expect(result?.refreshed).toBe(false);
    expect((await read(db, acc.id)).plan).toBe("10k_plan");
  });

  it("fails soft: a failing or slow Clerk leaves the stored plan in place", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_soft", plan: "10k_plan" });

    const failed = await reconcilePlanFromClerk(db, fakeClerk({ billing: new Error("503") }), "org_soft");
    expect(failed).toMatchObject({ refreshed: false, account: { plan: "10k_plan" } });

    // The subscription read is fine but we cannot tell whether a tester override
    // is set, which is the same as not knowing the plan.
    const blind = await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("free_org")] }, orgFails: true }),
      "org_soft",
    );
    expect(blind?.refreshed).toBe(false);

    const row = await read(db, acc.id);
    expect(row.plan).toBe("10k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("an unrecognized slug keeps the recorded plan and earns nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = await testDb();
    const paid = await seedAccount(db, { clerkOrgId: "org_typo_paid", plan: "10k_plan" });
    const free = await freeAccount(db, "org_typo_free");
    const clerk = fakeClerk({ billing: { subscriptionItems: [item("10K_plan")] } });

    await reconcilePlanFromClerk(db, clerk, "org_typo_paid");
    await reconcilePlanFromClerk(db, clerk, "org_typo_free");

    expect((await read(db, paid.id)).plan).toBe("10k_plan");
    const row = await read(db, free.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);
    expect(row.monthlyEmailLimit).toBe(0);
  });

  it("an unknown slug beside an active free item does not write Free over a paid plan", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_typo_free_item", plan: "10k_plan" });

    const result = await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("free_org"), item("10K_plan")] } }),
      "org_typo_free_item",
    );

    expect(result?.refreshed).toBe(false);
    const row = await read(db, acc.id);
    expect(row.plan).toBe("10k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("a canceled paid item beside an active free item keeps the paid plan", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_canceled_free", plan: "10k_plan" });

    const result = await reconcilePlanFromClerk(
      db,
      fakeClerk({
        billing: {
          subscriptionItems: [
            item("10k_plan", "canceled", { periodEnd: Date.now() + 86_400_000 }),
            item("free_org"),
          ],
        },
      }),
      "org_canceled_free",
    );

    expect(result?.refreshed).toBe(false);
    const row = await read(db, acc.id);
    expect(row.plan).toBe("10k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("never re-enables sending on a risk-paused account", async () => {
    const db = await testDb();
    const acc = await freeAccount(db, "org_paused", { riskStatus: "paused", pausedReason: "abuse" });

    await reconcilePlanFromClerk(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("25k_plan")] } }),
      "org_paused",
    );

    const row = await read(db, acc.id);
    expect(row.plan).toBe("25k_plan");
    expect(row.sendingEnabled).toBe(false);
    expect(checkSendEligibility(row).allowed).toBe(false);
  });

  it("leaves a tester override alone", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_tester", plan: "25k_plan", monthlyEmailLimit: 25_000 });

    const result = await reconcilePlanFromClerk(
      db,
      fakeClerk({
        billing: { subscriptionItems: [item("free_org")] },
        publicMetadata: { plan: "25k_plan" },
      }),
      "org_tester",
    );

    expect(result?.refreshed).toBe(false);
    expect((await read(db, acc.id)).plan).toBe("25k_plan");
  });

  it("touches only the org it was asked about, and no unknown org", async () => {
    const db = await testDb();
    const other = await freeAccount(db, "org_other");
    const clerk = fakeClerk({ billing: { subscriptionItems: [item("1m_plan")] } });

    expect(await reconcilePlanFromClerk(db, clerk, "org_missing")).toBeNull();
    await freeAccount(db, "org_mine");
    await reconcilePlanFromClerk(db, clerk, "org_mine");

    expect((await read(db, other.id)).plan).toBe("free_org");
  });
});

describe("applySubscriptionEvent: an upgrade's events arriving out of order", () => {
  const period = {
    periodStart: new Date(JUNE).toISOString(),
    periodEnd: new Date(JULY).toISOString(),
  };

  it("a late 'ended' for the old free item does not undo the upgrade", async () => {
    const db = await testDb();
    const acc = await freeAccount(db, "org_late_free");

    await applySubscriptionEvent(db, { clerkOrgId: "org_late_free", planSlug: "1k_plan", lifecycle: "active", ...period });
    await applySubscriptionEvent(db, { clerkOrgId: "org_late_free", planSlug: "free_org", lifecycle: "ended", ...period });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("1k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("a late 'ended' for the previous paid tier does not undo a switch", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_late_paid", plan: "1k_plan", monthlyEmailLimit: 1000 });

    await applySubscriptionEvent(db, { clerkOrgId: "org_late_paid", planSlug: "5k_plan", lifecycle: "active", ...period });
    await applySubscriptionEvent(db, { clerkOrgId: "org_late_paid", planSlug: "1k_plan", lifecycle: "ended", ...period });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("5k_plan");
    expect(row.monthlyEmailLimit).toBe(5000);
  });

  it("'ended' for the plan the org holds still downgrades", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_really_ended", plan: "5k_plan" });

    await applySubscriptionEvent(db, { clerkOrgId: "org_really_ended", planSlug: "5k_plan", lifecycle: "ended", ...period });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);
  });
});

describe("the billing period only moves forward", () => {
  const iso = (ms: number) => new Date(ms).toISOString();
  const MAY = Date.parse("2026-05-01T00:00:00.000Z");

  it("a late event for an older period does not cause a second usage reset", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, {
      clerkOrgId: "org_period",
      plan: "1k_plan",
      monthlyEmailLimit: 1000,
      monthlyEmailSentCount: 300,
      currentPeriodStart: iso(MAY),
      currentPeriodEnd: iso(JUNE),
    });
    const current = { periodStart: iso(JUNE), periodEnd: iso(JULY) };

    // The upgrade starts a new period: usage is zeroed, once.
    await applySubscriptionEvent(db, { clerkOrgId: "org_period", planSlug: "5k_plan", lifecycle: "active", ...current });
    expect((await read(db, acc.id)).monthlyEmailSentCount).toBe(0);
    await db.update(accounts).set({ monthlyEmailSentCount: 120 }).where(eq(accounts.id, acc.id));

    // A late "active" for the item the upgrade replaced carries the OLD period.
    await applySubscriptionEvent(db, {
      clerkOrgId: "org_period",
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: iso(MAY),
      periodEnd: iso(JUNE),
    });
    let row = await read(db, acc.id);
    expect(Date.parse(row.currentPeriodStart!)).toBe(JUNE);
    expect(Date.parse(row.currentPeriodEnd!)).toBe(JULY);
    expect(row.monthlyEmailSentCount).toBe(120);

    // The current period reported again (a reconcile, a redelivery) is not "new".
    await reconcilePlanFromClerk(db, fakeClerk({ billing: { subscriptionItems: [item("5k_plan")] } }), "org_period");
    await applySubscriptionEvent(db, { clerkOrgId: "org_period", planSlug: "5k_plan", lifecycle: "active", ...current });
    row = await read(db, acc.id);
    expect(row.monthlyEmailSentCount).toBe(120);
    expect(Date.parse(row.currentPeriodStart!)).toBe(JUNE);
  });
});

describe("Clerk's exact period replaces the cron's nominal one", () => {
  const MIN = 60_000;
  const DAY = 24 * 60 * MIN;
  const iso = (ms: number) => new Date(ms).toISOString();

  // What the fallback cron leaves behind: start = when it ran, end = +31 days.
  const cronStamped = (db: Db, clerkOrgId: string, stampedAt: number) =>
    seedAccount(db, {
      clerkOrgId,
      plan: "5k_plan",
      monthlyEmailLimit: 5000,
      monthlyEmailSentCount: 50,
      currentPeriodStart: iso(stampedAt),
      currentPeriodEnd: iso(stampedAt + 31 * DAY),
    });

  it("adopts Clerk's boundaries without zeroing usage, and never resets twice", async () => {
    const db = await testDb();
    const now = Date.now();
    const realStart = now - 10 * MIN; // the period really began minutes before the cron ran
    const realEnd = realStart + 30 * DAY;
    const acc = await cronStamped(db, "org_nominal", now);
    const clerk = fakeClerk({
      billing: { subscriptionItems: [item("5k_plan", "active", { periodStart: realStart, periodEnd: realEnd })] },
    });

    await reconcilePlanFromClerk(db, clerk, "org_nominal");
    let row = await read(db, acc.id);
    expect(Date.parse(row.currentPeriodStart!)).toBe(realStart);
    expect(Date.parse(row.currentPeriodEnd!)).toBe(realEnd);
    expect(row.monthlyEmailSentCount).toBe(50);

    // The same period again, from every source: equal, not newer. No reset.
    await reconcilePlanFromClerk(db, clerk, "org_nominal");
    await applySubscriptionEvent(db, {
      clerkOrgId: "org_nominal",
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: iso(realStart),
      periodEnd: iso(realEnd),
    });
    await applySubscriptionWebhook(db, clerk, {
      clerkOrgId: "org_nominal",
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: iso(realStart),
      periodEnd: iso(realEnd),
    });
    row = await read(db, acc.id);
    expect(row.monthlyEmailSentCount).toBe(50);
    expect(Date.parse(row.currentPeriodStart!)).toBe(realStart);
  });

  it("a raw event payload still cannot move the period back", async () => {
    const db = await testDb();
    const now = Date.now();
    const acc = await cronStamped(db, "org_raw_older", now);

    await applySubscriptionEvent(db, {
      clerkOrgId: "org_raw_older",
      planSlug: "5k_plan",
      lifecycle: "active",
      periodStart: iso(now - 10 * MIN),
      periodEnd: iso(now + 30 * DAY),
    });

    expect(Date.parse((await read(db, acc.id)).currentPeriodStart!)).toBe(now);
  });

  it("does not step back for another plan, a long way, or onto a finished period", async () => {
    const db = await testDb();
    const now = Date.now();
    const cases: Array<[string, ReturnType<typeof item>]> = [
      // A lagging read that still shows the item an upgrade replaced.
      ["org_other_plan", item("free_org", "active", { periodStart: now - 10 * MIN, periodEnd: now + 30 * DAY })],
      // An old period of the same plan, not the cron's small offset.
      ["org_far_back", item("5k_plan", "active", { periodStart: now - 20 * DAY, periodEnd: now + 10 * DAY })],
      // A period that is already over.
      ["org_finished", item("5k_plan", "active", { periodStart: now - 10 * MIN, periodEnd: now - MIN })],
    ];

    for (const [orgId, live] of cases) {
      const acc = await cronStamped(db, orgId, now);
      await reconcilePlanFromClerk(db, fakeClerk({ billing: { subscriptionItems: [live] } }), orgId);
      const row = await read(db, acc.id);
      expect(Date.parse(row.currentPeriodStart!), orgId).toBe(now);
      expect(Date.parse(row.currentPeriodEnd!), orgId).toBe(now + 31 * DAY);
      expect(row.monthlyEmailSentCount, orgId).toBe(50);
    }
  });

  it("stepping back cannot set up a second reset when the current period is reported next", async () => {
    // The sequence the forward-only rule exists for, now through the reconcile:
    // the current period is recorded (usage zeroed once), a lagging read then
    // shows the replaced item's older period, then the current one comes back.
    const db = await testDb();
    const now = Date.now();
    const acc = await seedAccount(db, {
      clerkOrgId: "org_no_reopen",
      plan: "free_org",
      sendingEnabled: false,
      monthlyEmailLimit: 0,
      monthlyEmailSentCount: 30,
      currentPeriodStart: iso(now - 5 * DAY),
      currentPeriodEnd: iso(now + 25 * DAY),
    });
    const paid = item("5k_plan", "active", { periodStart: now - MIN, periodEnd: now + 30 * DAY });
    const replaced = item("free_org", "active", { periodStart: now - 5 * DAY, periodEnd: now + 25 * DAY });

    await reconcilePlanFromClerk(db, fakeClerk({ billing: { subscriptionItems: [paid] } }), "org_no_reopen");
    expect((await read(db, acc.id)).monthlyEmailSentCount).toBe(0);
    await db.update(accounts).set({ monthlyEmailSentCount: 70 }).where(eq(accounts.id, acc.id));

    await reconcilePlanFromClerk(db, fakeClerk({ billing: { subscriptionItems: [replaced] } }), "org_no_reopen");
    expect(Date.parse((await read(db, acc.id)).currentPeriodStart!)).toBe(now - MIN);

    await reconcilePlanFromClerk(db, fakeClerk({ billing: { subscriptionItems: [paid] } }), "org_no_reopen");
    const row = await read(db, acc.id);
    expect(row.plan).toBe("5k_plan");
    expect(row.monthlyEmailSentCount).toBe(70);
  });
});

describe("applySubscriptionWebhook: Clerk's current state decides, not event order", () => {
  const period = {
    periodStart: new Date(JUNE).toISOString(),
    periodEnd: new Date(JULY).toISOString(),
  };

  it("a same-slug 'ended' after 'active' does not drop the org to Free", async () => {
    // Monthly to annual, or resubscribing to the tier just left: the old item and
    // the new one share a slug, so the slug cannot tell the events apart.
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_same_slug", plan: "5k_plan", monthlyEmailLimit: 5000 });
    const clerk = fakeClerk({
      billing: { subscriptionItems: [item("5k_plan", "ended"), item("5k_plan", "active")] },
    });

    await applySubscriptionWebhook(db, clerk, { clerkOrgId: "org_same_slug", planSlug: "5k_plan", lifecycle: "active", ...period });
    await applySubscriptionWebhook(db, clerk, { clerkOrgId: "org_same_slug", planSlug: "5k_plan", lifecycle: "ended", ...period });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("5k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("a retried 'active' after a real 'ended' does not grant the plan back", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_late_active", plan: "5k_plan", monthlyEmailLimit: 5000 });
    const clerk = fakeClerk({
      billing: { subscriptionItems: [item("5k_plan", "ended"), item("free_org", "active")] },
    });

    await applySubscriptionWebhook(db, clerk, { clerkOrgId: "org_late_active", planSlug: "5k_plan", lifecycle: "ended", ...period });
    await applySubscriptionWebhook(
      db,
      clerk,
      { clerkOrgId: "org_late_active", planSlug: "5k_plan", lifecycle: "active", ...period },
      JULY + 60_000, // the retry arrives after the paid period is over
    );

    const row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);
  });

  it("is idempotent: the same event delivered three times is one outcome", async () => {
    const db = await testDb();
    const acc = await freeAccount(db, "org_redeliver", { monthlyEmailSentCount: 0 });
    const clerk = fakeClerk({ billing: { subscriptionItems: [item("1k_plan")] } });
    const event = { clerkOrgId: "org_redeliver", planSlug: "1k_plan", lifecycle: "active" as const, ...period };

    await applySubscriptionWebhook(db, clerk, event);
    await db.update(accounts).set({ monthlyEmailSentCount: 9 }).where(eq(accounts.id, acc.id));
    await applySubscriptionWebhook(db, clerk, event);
    await applySubscriptionWebhook(db, clerk, event);

    const row = await read(db, acc.id);
    expect(row.plan).toBe("1k_plan");
    expect(row.monthlyEmailSentCount).toBe(9);
  });

  it("falls back to the event when Clerk gives no answer, so the change still lands", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await testDb();
    const acc = await freeAccount(db, "org_wh_fallback");

    await applySubscriptionWebhook(db, fakeClerk({ billing: new Error("503") }), {
      clerkOrgId: "org_wh_fallback",
      planSlug: "10k_plan",
      lifecycle: "active",
      ...period,
    });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("10k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("still applies the payload when the reconcile throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = await testDb();
    const acc = await freeAccount(db, "org_wh_throws");
    // A client whose every property access explodes: the reconcile itself throws,
    // rather than quietly answering "no answer".
    const broken = new Proxy({}, {
      get() {
        throw new Error("clerk client is broken");
      },
    }) as unknown as ClerkClient;

    await applySubscriptionWebhook(db, broken, {
      clerkOrgId: "org_wh_throws",
      planSlug: "10k_plan",
      lifecycle: "active",
      ...period,
    });

    const row = await read(db, acc.id);
    expect(row.plan).toBe("10k_plan");
    expect(row.sendingEnabled).toBe(true);
  });

  it("still applies the payload when the Clerk client cannot be built", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_wh_no_client", plan: "5k_plan" });

    await applySubscriptionWebhook(
      db,
      async () => {
        throw new Error("missing CLERK_SECRET_KEY");
      },
      { clerkOrgId: "org_wh_no_client", planSlug: "5k_plan", lifecycle: "past_due", ...period },
    );

    const row = await read(db, acc.id);
    expect(row.subscriptionStatus).toBe("past_due");
    expect(row.sendingEnabled).toBe(false);
  });

  it("a paid 'active' wins over a Clerk read that still shows the old free item", async () => {
    // Clerk's API lagging its own webhook: the event says paid, the read does not
    // yet. The upgrade must land now, not when the API catches up.
    const db = await testDb();
    const acc = await freeAccount(db, "org_api_lag");
    const lagging = fakeClerk({ billing: { subscriptionItems: [item("free_org")] } });

    await applySubscriptionWebhook(
      db,
      lagging,
      { clerkOrgId: "org_api_lag", planSlug: "5k_plan", lifecycle: "active", ...period },
      JUNE + 60_000, // inside the event's period
    );

    const row = await read(db, acc.id);
    expect(row.plan).toBe("5k_plan");
    expect(row.sendingEnabled).toBe(true);
    expect(row.monthlyEmailLimit).toBe(5000);
  });

  it("a stale 'active' whose period has ended does not re-grant a cancelled plan", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_stale_active", plan: "5k_plan", monthlyEmailLimit: 5000 });
    const cancelled = fakeClerk({
      billing: { subscriptionItems: [item("5k_plan", "ended"), item("free_org")] },
    });
    const stale = { clerkOrgId: "org_stale_active", planSlug: "5k_plan", lifecycle: "active" as const, ...period };

    // Retried after the paid period is over.
    await applySubscriptionWebhook(db, cancelled, stale, JULY + 60_000);
    let row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);

    // An event with no period end cannot be shown to be current, so it loses too.
    await applySubscriptionWebhook(db, cancelled, { ...stale, periodEnd: null }, JUNE + 60_000);
    row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
  });

  it("a re-grant from an in-period stale 'active' is undone by the next reconcile", async () => {
    // The one case the period check cannot reject: a plan ended early, and its
    // "active" retried while the old period would still have been running.
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_bounded", plan: "5k_plan", monthlyEmailLimit: 5000 });
    const cancelled = fakeClerk({
      billing: { subscriptionItems: [item("5k_plan", "ended"), item("free_org")] },
    });

    await applySubscriptionWebhook(
      db,
      cancelled,
      { clerkOrgId: "org_bounded", planSlug: "5k_plan", lifecycle: "active", ...period },
      JUNE + 60_000,
    );
    expect((await read(db, acc.id)).plan).toBe("5k_plan"); // re-granted, for now

    await reconcilePlanFromClerk(db, cancelled, "org_bounded");
    const row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);
  });

  it("a lower or equal 'active' never overrides what Clerk reports", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_lower", plan: "10k_plan" });
    const clerk = fakeClerk({ billing: { subscriptionItems: [item("10k_plan")] } });

    await applySubscriptionWebhook(
      db,
      clerk,
      { clerkOrgId: "org_lower", planSlug: "1k_plan", lifecycle: "active", ...period },
      JUNE + 60_000,
    );

    expect((await read(db, acc.id)).plan).toBe("10k_plan");
  });

  it("does nothing for an org with no account yet", async () => {
    const db = await testDb();
    await expect(
      applySubscriptionWebhook(db, fakeClerk({ billing: { subscriptionItems: [item("1k_plan")] } }), {
        clerkOrgId: "org_not_here",
        planSlug: "1k_plan",
        lifecycle: "active",
        ...period,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("syncCurrentOrganization: Clerk's subscription beats the session claim", () => {
  // The session token can predate a checkout that just completed, so has() says
  // "no paid plan" for an org that has one.
  const staleClaims = (orgId: string) => ({ userId: "user_1", orgId, has: () => false });

  it("does not downgrade a paid org on a stale claim when Clerk gives no answer", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_stale", plan: "1k_plan", monthlyEmailLimit: 1000 });

    const result = await syncCurrentOrganization(db, fakeClerk({}), staleClaims("org_stale"));

    expect(result.plan).toBe("1k_plan");
    const row = await read(db, acc.id);
    expect(row.plan).toBe("1k_plan");
    expect(row.sendingEnabled).toBe(true);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining("Keeping the recorded plan"));
  });

  it("records the plan Clerk reports even though the claim still says free", async () => {
    const db = await testDb();
    const acc = await freeAccount(db, "org_fresh_checkout");

    const result = await syncCurrentOrganization(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("10k_plan")] } }),
      staleClaims("org_fresh_checkout"),
    );

    expect(result.plan).toBe("10k_plan");
    expect((await read(db, acc.id)).sendingEnabled).toBe(true);
  });

  it("still lands a real cancellation whose webhook was missed", async () => {
    const db = await testDb();
    const acc = await seedAccount(db, { clerkOrgId: "org_missed_end", plan: "10k_plan" });

    await syncCurrentOrganization(
      db,
      fakeClerk({ billing: { subscriptionItems: [item("free_org")] } }),
      // Claims lag the other way too: still paid on the token.
      { userId: "user_1", orgId: "org_missed_end", has: () => true },
    );

    const row = await read(db, acc.id);
    expect(row.plan).toBe("free_org");
    expect(row.sendingEnabled).toBe(false);
  });

  it("a tester override still wins over real billing", async () => {
    const db = await testDb();
    const result = await syncCurrentOrganization(
      db,
      fakeClerk({
        billing: { subscriptionItems: [item("free_org")] },
        publicMetadata: { plan: "25k_plan" },
      }),
      staleClaims("org_override_billing"),
    );

    expect(result.plan).toBe("25k_plan");
    expect(result.sendingEnabled).toBe(true);
  });
});
