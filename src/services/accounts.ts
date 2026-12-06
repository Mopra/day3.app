import { and, eq } from "drizzle-orm";
import type { ClerkClient } from "@clerk/backend";
import type { Db } from "../db/client";
import { accountUsers, accounts, type Account } from "../db/schema";
import type { JobQueue } from "../queue/messages";
import { newId, nowIso } from "../lib/ids";
import { restampAutomationSandbox } from "./automation-sandbox";
import { withDeadline } from "../lib/deadline";
import { CLERK_BILLING_DEADLINE_MS, readClerkBillingState, sayOnce } from "./clerk-billing";
import { checkNewWorkspace } from "./repeat-fraud";
import { ensureSharedDomain } from "./shared-domain";
import { attributionFromMetadata, reportSignup, signupMethod } from "./signup-analytics";
import { addMemberToTeamAudience, ensureTeamAudience } from "./team-audience";
import {
  FREE_PLAN,
  PLAN_ORDER,
  entitlementsFor,
  isPlanKey,
  isUnknownPlanSlug,
  planFromEntitlements,
  planFromSlug,
  planOverrideFromMetadata,
  type PlanKey,
  type SubscriptionLifecycle,
} from "./plans";

// Local membership roles. Clerk org roles arrive prefixed (e.g. "org:admin");
// anything that is not an admin is recorded as a plain member.
export type AccountRole = "admin" | "member";

export function roleFromClerk(clerkRole: string | null | undefined): AccountRole {
  return clerkRole === "org:admin" || clerkRole === "admin" ? "admin" : "member";
}

// Upserts the local membership row for (account, user). Race-safe and
// idempotent: a redelivered webhook or a concurrent first load converges on the
// same row, and the role/email are reconciled to the latest Clerk state.
export async function reconcileMembership(
  db: Db,
  input: { accountId: string; clerkUserId: string; email: string; role: AccountRole },
): Promise<void> {
  const now = nowIso();
  await db
    .insert(accountUsers)
    .values({
      id: newId("usr"),
      accountId: input.accountId,
      clerkUserId: input.clerkUserId,
      email: input.email.toLowerCase(),
      role: input.role,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [accountUsers.accountId, accountUsers.clerkUserId],
      set: { email: input.email.toLowerCase(), role: input.role, updatedAt: now },
    });

  // A teammate invited after signup joins the seeded team audience too, so the
  // sandbox sends everyone else gets reach them as well. Only that audience is
  // touched (services/team-audience.ts). Best-effort: a membership must still
  // reconcile if this cannot.
  try {
    const account = await db.query.accounts.findFirst({
      columns: { id: true, plan: true },
      where: eq(accounts.id, input.accountId),
    });
    if (account) await addMemberToTeamAudience(db, account, input.email);
  } catch (err) {
    console.error(`[provisioning] could not add ${input.email} to the team audience`, err);
  }
}

// Removes a single membership (organizationMembership.deleted webhook).
export async function removeMembership(
  db: Db,
  clerkOrgId: string,
  clerkUserId: string,
): Promise<void> {
  const account = await getAccountByClerkOrgId(db, clerkOrgId);
  if (!account) return;
  await db
    .delete(accountUsers)
    .where(
      and(eq(accountUsers.accountId, account.id), eq(accountUsers.clerkUserId, clerkUserId)),
    );
}

// Removes every membership for an org (organization.deleted webhook) so we never
// leave dangling members pointing at a deactivated account.
export async function removeAllMemberships(db: Db, clerkOrgId: string): Promise<void> {
  const account = await getAccountByClerkOrgId(db, clerkOrgId);
  if (!account) return;
  await db.delete(accountUsers).where(eq(accountUsers.accountId, account.id));
}

// Locally-recorded member count for an account. Used to detect a memberless org.
export async function countAccountMembers(db: Db, accountId: string): Promise<number> {
  const rows = await db
    .select({ id: accountUsers.id })
    .from(accountUsers)
    .where(eq(accountUsers.accountId, accountId));
  return rows.length;
}

// Removes one member and, if it was the org's last, enqueues a full account purge.
// A memberless org is unreachable — no one can ever sign in to it again — so we
// treat "last member gone" as a deletion and erase all its data. Shared by the
// organizationMembership.deleted and user.deleted webhook paths; enqueuing is
// idempotent (the purge handler no-ops on an already-gone account), so a duplicate
// or racing event is harmless.
export async function removeMembershipAndMaybePurge(
  db: Db,
  queue: JobQueue,
  clerkOrgId: string,
  clerkUserId: string,
): Promise<void> {
  const account = await getAccountByClerkOrgId(db, clerkOrgId);
  if (!account) return;
  await db
    .delete(accountUsers)
    .where(
      and(eq(accountUsers.accountId, account.id), eq(accountUsers.clerkUserId, clerkUserId)),
    );
  if ((await countAccountMembers(db, account.id)) === 0) {
    await queue.send({ type: "purge_account", accountId: account.id });
  }
}

// A Clerk user deleted their own account (user.deleted webhook). Strips their PII
// (their account_users rows) from every org they belonged to; any org left with no
// members is purged entirely. We reconcile from our own roster rather than trusting
// event ordering — Clerk also fires organizationMembership.deleted per org, but this
// converges regardless of which arrives first (both call the same purge, and the
// purge is idempotent).
export async function handleUserDeleted(
  db: Db,
  queue: JobQueue,
  clerkUserId: string,
): Promise<void> {
  const memberships = await db
    .select({ accountId: accountUsers.accountId })
    .from(accountUsers)
    .where(eq(accountUsers.clerkUserId, clerkUserId));
  const accountIds = [...new Set(memberships.map((m) => m.accountId))];
  for (const accountId of accountIds) {
    await db
      .delete(accountUsers)
      .where(
        and(eq(accountUsers.accountId, accountId), eq(accountUsers.clerkUserId, clerkUserId)),
      );
    if ((await countAccountMembers(db, accountId)) === 0) {
      await queue.send({ type: "purge_account", accountId });
    }
  }
}

// Reconciles a membership from a webhook payload, resolving the account by org.
// A missing account is fine: it is created lazily on first dashboard load and
// will reconcile the member then.
export async function reconcileMembershipByOrg(
  db: Db,
  input: { clerkOrgId: string; clerkUserId: string; email: string; role: AccountRole },
): Promise<void> {
  const account = await getAccountByClerkOrgId(db, input.clerkOrgId);
  if (!account) return;
  await reconcileMembership(db, {
    accountId: account.id,
    clerkUserId: input.clerkUserId,
    email: input.email,
    role: input.role,
  });
}

type AuthLike = {
  userId: string | null;
  orgId?: string | null;
  // The active session's role for the active org (Clerk's `auth().orgRole`, e.g.
  // "org:admin"). Read from the session JWT — no Clerk API round-trip — so the
  // per-member role reconcile below doesn't need getOrganizationMembershipList.
  orgRole?: string | null;
  has?: (params: { plan: string }) => boolean;
};

export async function getAccountByClerkOrgId(db: Db, clerkOrgId: string): Promise<Account | undefined> {
  return db.query.accounts.findFirst({ where: eq(accounts.clerkOrgId, clerkOrgId) });
}

// Applies plan entitlements to an account row. Delegates the (plan, lifecycle)
// -> status/limit/sendingEnabled decision to the centralized entitlementsFor so
// the session sync and the webhook stay in lockstep. Never re-enables sending on
// a risk-paused account.
function entitlementFields(
  account: Pick<Account, "riskStatus">,
  plan: PlanKey,
  lifecycle: SubscriptionLifecycle,
) {
  return entitlementsFor(plan, lifecycle, { riskPaused: account.riskStatus === "paused" });
}

// Resolves the local account for a Clerk organization, creating it on first
// sight, and refreshes entitlements. The plan comes from Clerk's server API
// (readClerkBillingState) whenever that answers. The session's billing claims
// are only the fallback: they ride on the session token, which can predate a
// checkout that just completed, so on their own they may only raise a plan,
// never take a paid one away.
export async function syncCurrentOrganization(
  db: Db,
  clerk: ClerkClient,
  auth: AuthLike,
): Promise<Account> {
  if (!auth.userId) throw new Error("not signed in");
  if (!auth.orgId) throw new Error("no active organization");

  // Fetch the org up front: we need its name (when creating the row) and its
  // publicMetadata, which may carry a manual tier override for testers.
  const [org, billing] = await Promise.all([
    clerk.organizations.getOrganization({ organizationId: auth.orgId }),
    readClerkBillingState(clerk, auth.orgId),
  ]);

  // A tester override in the org's publicMetadata (e.g. { "plan": "25k_plan" })
  // forces that tier regardless of real billing. Otherwise the session's billing
  // claim tells us which paid tier (if any) the org holds; with no paid grant the
  // org sits on the always-active free tier. A past_due subscription is carried by
  // the webhook (which has the lifecycle); we never downgrade an active row to
  // past_due from the session — only the webhook does (handled below). The
  // override, when present, also bypasses the past_due hold so a tester always
  // lands on the chosen tier.
  const overridePlan = planOverrideFromMetadata(org.publicMetadata);
  const plan: PlanKey =
    overridePlan ?? (auth.has ? planFromEntitlements(auth.has) : FREE_PLAN);
  const lifecycle: SubscriptionLifecycle = "active";
  if (overridePlan) {
    console.info(`[tier-override] org ${auth.orgId} forced to ${overridePlan} via publicMetadata`);
  }

  let account = await getAccountByClerkOrgId(db, auth.orgId);
  const now = nowIso();
  // True only for the one request whose insert won, so a concurrent first load
  // cannot report the same signup twice.
  let created = false;

  if (!account) {
    const id = newId("acc");
    const inserted = await db
      .insert(accounts)
      .values({
        id,
        clerkOrgId: auth.orgId,
        name: org.name,
        ...entitlementFields({ riskStatus: "normal" }, plan, lifecycle),
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: accounts.id });
    created = inserted.length > 0;
    // Re-read in case a concurrent request created it first.
    account = await getAccountByClerkOrgId(db, auth.orgId);
    if (!account) throw new Error("failed to create account");
    // The row was seeded from the session claims. If Clerk answered, its
    // subscription is the real state (a claim can lag a fresh checkout).
    if (!overridePlan && billing) {
      await applySubscriptionEvent(db, { clerkOrgId: auth.orgId, ...billing }, { fromClerkState: true });
      account = (await getAccountByClerkOrgId(db, auth.orgId))!;
    }
  } else if (!overridePlan && billing) {
    // Clerk told us the subscription directly: plan, lifecycle and period. That
    // goes through the same writer as the webhook, so this sync and a webhook
    // landing a second later converge on the same row. Unlike the claims path
    // below it carries the real lifecycle, so it may also lift or set past_due.
    await applySubscriptionEvent(db, { clerkOrgId: auth.orgId, ...billing }, { fromClerkState: true });
    account = (await getAccountByClerkOrgId(db, auth.orgId))!;
  } else {
    // Fallback: Clerk's billing API did not answer (or a tester override is in
    // force), so all we have is the session's billing claims.
    // Never re-activate a stored past_due row from the session. Clerk keeps the
    // plan entitlement assigned during the past_due dunning/grace window, so
    // auth.has({plan}) stays true until the subscription transitions to "ended".
    // If we let an active session claim flip a past_due row back to active here,
    // /api/account/sync (once per browser session, from <AppShell>) would silently
    // set sendingEnabled:true and let an unpaid org resume sending. Re-activation
    // needs the real lifecycle, which only Clerk's billing API (the branch above)
    // and the subscriptionItem.active webhook carry, never the claims. We keep the
    // recorded past_due plan/limit so the user
    // still sees the "fix payment" CTA for the plan they owe for.
    // A tester override forces its tier active, bypassing the past_due hold.
    const keepPastDue = !overridePlan && account.subscriptionStatus === "past_due";
    const recordedPlan: PlanKey = isPlanKey(account.plan) ? account.plan : FREE_PLAN;

    // The session claim resolving to Free for an org we have recorded on an
    // active paid tier is not evidence of a cancellation. `has()` is a predicate
    // read from the session token, so it also comes back empty when the token
    // predates a checkout that just completed, or when a tier's Clerk slug is
    // spelled differently from the catalog key. Acting on it took a plan away
    // from an org that had just paid for it. So the claims alone never downgrade:
    // the recorded plan stays, and a real cancellation arrives through the
    // `subscriptionItem.ended` webhook or the next sync where Clerk's billing API
    // answers. Loud, because a slug mismatch is invisible everywhere else.
    const claimsDowngrade =
      !overridePlan &&
      !keepPastDue &&
      plan === FREE_PLAN &&
      recordedPlan !== FREE_PLAN &&
      account.subscriptionStatus === "active";
    if (claimsDowngrade) {
      // Once per org per process: this is a standing condition, and it recurs on
      // every sync for as long as Clerk gives no answer for the org.
      const orgId = auth.orgId;
      const recorded = account.plan;
      sayOnce(`claims-downgrade:${orgId}`, () =>
        console.error(
          `[plans] org ${orgId} is recorded on "${recorded}" but its session billing ` +
            `claims resolve to "${FREE_PLAN}", and Clerk's billing API gave no answer. Keeping ` +
            `the recorded plan. If this repeats, the Clerk plan slug may not match the catalog ` +
            `key in src/lib/plans-catalog.ts.`,
        ),
      );
    }
    const effectivePlan: PlanKey = keepPastDue || claimsDowngrade ? recordedPlan : plan; // `plan` already prefers the override
    const effectiveLifecycle: SubscriptionLifecycle = keepPastDue ? "past_due" : lifecycle;
    await db
      .update(accounts)
      .set({ ...entitlementFields(account, effectivePlan, effectiveLifecycle), updatedAt: now })
      .where(eq(accounts.id, account.id));
    if (account.plan !== effectivePlan) {
      await restampAutomationSandbox(db, account.id, effectivePlan);
    }
    account = (await getAccountByClerkOrgId(db, auth.orgId))!;
  }

  // Record the member locally, reconciling email and the org role on every sync
  // (upsert) so a role change in Clerk is reflected and a concurrent first load
  // does not throw on the unique (account, user) index. The role comes from the
  // session claim (auth.orgRole) rather than a getOrganizationMembershipList API
  // call — the active session already carries the current user's role for the
  // active org. Role changes for *other* members are reconciled by the
  // organizationMembership.* webhook.
  const user = await clerk.users.getUser(auth.userId);
  const email =
    user.emailAddresses.find((e) => e.id === user.primaryEmailAddressId)?.emailAddress ?? "";
  await reconcileMembership(db, {
    accountId: account.id,
    clerkUserId: auth.userId,
    email,
    role: roleFromClerk(auth.orgRole),
  });

  // A new workspace is a signup: tell the marketing site's GA4 (see
  // signup-analytics.ts). Never throws.
  if (created) {
    // A comeback from a paused workspace (same person, same card) is paused
    // before it can do anything. Never throws.
    if (await checkNewWorkspace(db, account, { clerkUserId: auth.userId, email })) {
      account = (await getAccountByClerkOrgId(db, auth.orgId))!;
    }
    await reportSignup(attributionFromMetadata(user.unsafeMetadata), signupMethod(user));
  }

  // Day-one provisioning: a pre-verified Day3 sending domain and an audience
  // seeded with the org's own members, so a brand new org can send itself a real
  // email before it has published a DNS record or imported a contact (see
  // docs/dashboard-day-zero-plan.md). Both are idempotent, so this also back-fills
  // an account created before the feature existed, on its next sync.
  //
  // Deliberately best-effort and after the account row is returned-worthy: this
  // runs on a sign-in path, and a hiccup provisioning a convenience must never be
  // what stops someone getting into the app. The dashboard re-checks and the next
  // sync tries again.
  try {
    await ensureSharedDomain(db, account);
    await ensureTeamAudience(db, account);
  } catch (err) {
    console.error(`[provisioning] day-one setup failed for account ${account.id}`, err);
  }

  return account;
}

// How far back Clerk's current state may move the stored period start (see
// adoptExactPeriod). The cron stamps its nominal period within one sweep of the
// real boundary, so a day is generous and still far short of a whole period.
const PERIOD_CORRECTION_MS = 24 * 60 * 60 * 1000;

// Webhook-driven entitlement update (subscriptionItem.* events). The lifecycle
// maps deterministically to subscriptionStatus + sendingEnabled via
// entitlementsFor; the plan slug maps to monthlyEmailLimit via planFromSlug. This
// is idempotent: applying the same event twice converges on the same row, and
// out-of-order delivery is tolerated (the only order-sensitive effect — zeroing
// usage on a new period — is guarded by the period-start boundary below).
export async function applySubscriptionEvent(
  db: Db,
  input: {
    clerkOrgId: string;
    planSlug: string | undefined;
    lifecycle: SubscriptionLifecycle;
    periodStart?: string | null;
    periodEnd?: string | null;
  },
  // `fromClerkState`: the input is Clerk's CURRENT subscription, read from its
  // API just now, not the payload of one event. Only that may correct the stored
  // period to Clerk's exact boundaries (see the period handling below).
  opts: { fromClerkState?: boolean } = {},
): Promise<void> {
  const account = await getAccountByClerkOrgId(db, input.clerkOrgId);
  if (!account) return; // Account is created lazily on first dashboard load.

  // An "ended" event is about ONE subscription item. On an upgrade Clerk ends
  // the old item (the free one, or the previous paid tier) and activates the new
  // one, and the two events are not ordered. If the "ended" for the old item
  // lands after the "active" for the new one, treating it as "the org lost its
  // plan" would drop an org that just paid back to Free. So an ended item whose
  // plan is not the one we have recorded changes nothing: it is not the plan the
  // org holds. (An absent or unrecognized slug cannot be compared and falls
  // through to the downgrade below, as before.)
  //
  // What this cannot tell apart is an "ended" for the SAME slug as the live plan
  // (monthly to annual, resubscribing to the tier just left), or a retried
  // "active" after a real end. A single event does not carry enough to decide
  // those, which is why the webhook asks Clerk for the current state first
  // (applySubscriptionWebhook) and only lands here when Clerk gave no answer.
  if (
    input.lifecycle === "ended" &&
    input.planSlug &&
    isPlanKey(input.planSlug) &&
    input.planSlug !== account.plan
  ) {
    return;
  }

  // An "ended" subscription gracefully downgrades to the always-active free tier
  // (the org keeps all features and a small send allowance instead of being
  // locked out). active/past_due keep the plan from the event's slug (falling
  // back to the recorded plan when the slug is absent on a pastDue/ended payload)
  // so a past_due account still shows the plan it owes for.
  const ended = input.lifecycle === "ended";
  const recordedPlan: PlanKey = isPlanKey(account.plan) ? account.plan : FREE_PLAN;
  // A slug we don't recognize means the Clerk dashboard and the catalog disagree
  // (a typo'd or renamed plan), NOT that the org stopped paying. Treat it exactly
  // like an absent slug — keep the recorded plan — because resolving it to Free
  // here would strip sending from an org that is paying us. Loud, because nothing
  // else in the system will notice.
  if (isUnknownPlanSlug(input.planSlug)) {
    console.error(
      `[plans] unknown Clerk plan slug "${input.planSlug}" for org ${input.clerkOrgId} — ` +
        `keeping recorded plan "${recordedPlan}". The slug must match a key in ` +
        `src/lib/plans-catalog.ts; fix the plan slug in the Clerk dashboard.`,
    );
  }
  const slugPlan: PlanKey | null =
    input.planSlug && !isUnknownPlanSlug(input.planSlug) ? planFromSlug(input.planSlug) : null;
  const plan: PlanKey = ended ? FREE_PLAN : (slugPlan ?? recordedPlan);
  // Reverting to the free tier means the account is active again (nothing to pay),
  // not "inactive". Only active/past_due lifecycles pass through unchanged.
  const lifecycle: SubscriptionLifecycle = ended ? "active" : input.lifecycle;

  // This webhook is the primary period source: when Clerk reports a period
  // start later than the one we have, a new billing period has begun, so we zero
  // usage here. The monthly cron is only a fallback for accounts that never get
  // this event. Guarding on the start boundary keeps a redelivered webhook (or a
  // webhook racing the cron on the 1st) from resetting the same period twice.
  // Compare as instants, not strings: Postgres surfaces the stored timestamptz
  // in its own textual format ("2026-06-01 00:00:00+00"), which does not order
  // lexically against an ISO-8601 input.
  // Only an active event starts a fresh billing period; a pastDue/ended event
  // carries the same period and must never zero usage.
  const periodAdvanced =
    input.lifecycle === "active" &&
    !!input.periodStart &&
    (!account.currentPeriodStart ||
      Date.parse(input.periodStart) > Date.parse(account.currentPeriodStart));

  // The period marker only ever moves forward. An event for an older period (a
  // late "active" for the item an upgrade replaced, a retried delivery) must not
  // pull it back: the next report of the current period would then look like a
  // new one and zero usage a second time, and an old period END already in the
  // past would have the fallback cron do the same. So an older start leaves both
  // ends of the stored period alone.
  const periodIsOlder =
    !!input.periodStart &&
    !!account.currentPeriodStart &&
    Date.parse(input.periodStart) < Date.parse(account.currentPeriodStart);

  // One exception, so the stored period does not stay wrong. When the fallback
  // cron resets an account it stamps a nominal period (start = now, end = now +
  // 31 days). Clerk's real period began a little earlier, so under the rule
  // above its exact boundaries would be refused, the "Renews" date would be off
  // and resets would drift. Clerk's current state may therefore replace the
  // stored period with a slightly older exact one, WITHOUT zeroing usage.
  //
  // It is fenced so it cannot bring the double reset back: only for Clerk's
  // current state (never a raw event payload, which can be about an old item),
  // only for the plan already recorded (a lagging read that still shows the item
  // an upgrade replaced has a different plan), only a short step back, and only
  // onto a period that is still running. After it, the stored start IS Clerk's
  // start, so the same period reported again is equal, not newer.
  const adoptExactPeriod =
    periodIsOlder &&
    opts.fromClerkState === true &&
    input.lifecycle === "active" &&
    plan === account.plan &&
    Date.parse(account.currentPeriodStart!) - Date.parse(input.periodStart!) <= PERIOD_CORRECTION_MS &&
    !!input.periodEnd &&
    Date.parse(input.periodEnd) > Date.now();
  const keepStoredPeriod = periodIsOlder && !adoptExactPeriod;

  await db
    .update(accounts)
    .set({
      ...entitlementFields(account, plan, lifecycle),
      currentPeriodStart: keepStoredPeriod
        ? account.currentPeriodStart
        : (input.periodStart ?? account.currentPeriodStart),
      currentPeriodEnd: keepStoredPeriod
        ? account.currentPeriodEnd
        : (input.periodEnd ?? account.currentPeriodEnd),
      ...(periodAdvanced ? { monthlyEmailSentCount: 0 } : {}),
      updatedAt: nowIso(),
    })
    .where(eq(accounts.id, account.id));
  if (account.plan !== plan) {
    await restampAutomationSandbox(db, account.id, plan);
  }
}

// The on-demand, authoritative reconcile for ONE organization: ask Clerk what the
// org holds right now and record it. Called at the moments an upgrade must show
// without waiting for a webhook (checkout completing, the billing page opening),
// never per request.
//
// Rules it keeps:
//   - The org id is the caller's server-resolved one, and the plan comes from
//     Clerk's server API. Nothing a client sent reaches the row.
//   - It fails soft. If Clerk is slow, errors, or gives an answer that is not
//     clear enough to act on, the stored row is returned untouched.
//   - It is not upgrade-only: it writes whatever Clerk reports through the same
//     writer as the webhook (applySubscriptionEvent), so a downgrade, a
//     cancellation that has taken effect, and past_due all land too, and a
//     webhook arriving afterwards converges on the same row.
//   - An org on a tester override (publicMetadata) is left alone: the session
//     sync owns that tier, and real billing would wrongly reset it to Free.
export async function reconcilePlanFromClerk(
  db: Db,
  clerk: ClerkClient,
  clerkOrgId: string,
): Promise<{ account: Account; refreshed: boolean } | null> {
  const account = await getAccountByClerkOrgId(db, clerkOrgId);
  if (!account) return null;

  const [metadata, billing] = await Promise.all([
    withDeadline(
      clerk.organizations.getOrganization({ organizationId: clerkOrgId }),
      CLERK_BILLING_DEADLINE_MS,
      "clerk organization",
    ).then(
      (org) => ({ ok: true as const, value: org.publicMetadata }),
      () => ({ ok: false as const }),
    ),
    readClerkBillingState(clerk, clerkOrgId),
  ]);
  // Not knowing whether an override is set is the same as not knowing the plan.
  if (!metadata.ok || !billing) return { account, refreshed: false };
  if (planOverrideFromMetadata(metadata.value)) return { account, refreshed: false };

  await applySubscriptionEvent(db, { clerkOrgId, ...billing }, { fromClerkState: true });
  const fresh = await getAccountByClerkOrgId(db, clerkOrgId);
  return { account: fresh ?? account, refreshed: true };
}

// What the Clerk webhook runs for a subscriptionItem.* event.
//
// An event describes one item at one moment, and Clerk does not order events:
// the "ended" for the item an upgrade replaced can land after the "active" for
// its replacement, and a retried "active" can land after a real end. Replaying
// events in arrival order therefore cannot be made correct. So the event is
// treated as a signal that this org's billing changed, and Clerk's current state
// decides what the row says (reconcilePlanFromClerk). Whatever order events
// arrive in, and however often one is redelivered, each one writes the same
// current truth, which is what makes the handler idempotent.
//
// The event's own payload is still applied in three cases:
//
//   1. Clerk gave no usable answer inside the deadline, or the org is on a
//      tester override (which the reconcile leaves alone).
//   2. Building the Clerk client or the reconcile threw. This handler had no
//      Clerk dependency before, and it must not start failing deliveries because
//      of one: the payload alone is enough to land the change.
//   3. The event is an "active" for a plan worth MORE than what Clerk's API just
//      reported, and its period is still running. Clerk's API can lag its own
//      webhook, and then the read still shows the old free item while the event
//      already says "paid". Dropping the event there would be the very delay
//      this exists to remove.
//
// Case 3 is the one way a stale event can win, so it is fenced. An "active"
// retried after a real cancellation is rejected when its period has already
// ended, which covers a plan that ran to the end of its paid period. What it
// cannot reject is a retry for a plan ended early, inside its period; that
// would re-grant the plan until the next reconcile for the org (the next
// webhook, billing page open or session sync), which reads Clerk and corrects it.
//
// This path is not rate limited. The plan_refresh limit lives in the session
// route, so it can never drop a real event.
export async function applySubscriptionWebhook(
  db: Db,
  clerk: ClerkClient | (() => Promise<ClerkClient>),
  input: Parameters<typeof applySubscriptionEvent>[1],
  now: number = Date.now(),
): Promise<void> {
  let result: Awaited<ReturnType<typeof reconcilePlanFromClerk>>;
  try {
    const client = typeof clerk === "function" ? await clerk() : clerk;
    result = await reconcilePlanFromClerk(db, client, input.clerkOrgId);
  } catch (err) {
    console.error(
      `[plans] reconcile failed for org ${input.clerkOrgId} on a subscription webhook; ` +
        `applying the event payload instead`,
      err,
    );
    await applySubscriptionEvent(db, input);
    return;
  }
  if (!result) return; // No account yet: it is created lazily on first load.
  if (!result.refreshed) {
    await applySubscriptionEvent(db, input);
    return;
  }

  const recorded = result.account.plan;
  const eventOutranksClerk =
    input.lifecycle === "active" &&
    !!input.planSlug &&
    isPlanKey(input.planSlug) &&
    isPlanKey(recorded) &&
    PLAN_ORDER.indexOf(input.planSlug) > PLAN_ORDER.indexOf(recorded) &&
    !!input.periodEnd &&
    Date.parse(input.periodEnd) > now;
  if (eventOutranksClerk) await applySubscriptionEvent(db, input);
}
