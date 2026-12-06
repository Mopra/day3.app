import type { ClerkClient } from "@clerk/backend";
import { withDeadline } from "../lib/deadline";
import { PLAN_ORDER, isPlanKey, type SubscriptionLifecycle } from "../lib/plans-catalog";

// The authoritative read of one organization's subscription, straight from
// Clerk's server API. This is what makes an upgrade show immediately: the
// webhook is still the normal path, but it lands when Clerk delivers it, and the
// session token's plan claim refreshes on its own cycle. Neither is under our
// control, so at the moments that matter (checkout completing, the billing page
// opening, the once-per-session sync) we ask Clerk directly instead of waiting.
//
// Deliberately NOT called per request: it is one Clerk API round trip, bounded
// by a deadline, and every caller treats "no answer" as "change nothing".

// The same three inputs a subscriptionItem.* webhook carries, so the reconcile
// and the webhook go through one writer (applySubscriptionEvent) and cannot
// disagree about what a billing state means.
export type ClerkBillingState = {
  /** The live item's plan slug. Absent when the org holds no live item. */
  planSlug: string | undefined;
  lifecycle: SubscriptionLifecycle;
  periodStart: string | null;
  periodEnd: string | null;
};

// The slice of Clerk's BillingSubscription this module reads. Kept structural so
// a beta SDK reshuffle shows up as "no usable answer" instead of a type error
// somewhere far away, and so tests can hand in plain objects.
type SubscriptionItemLike = {
  status?: string | null;
  plan?: { slug?: string | null } | null;
  periodStart?: number | null;
  periodEnd?: number | null;
};
export type SubscriptionLike = {
  subscriptionItems?: SubscriptionItemLike[] | null;
};

const epochToIso = (v: unknown): string | null =>
  typeof v === "number" && Number.isFinite(v) ? new Date(v).toISOString() : null;

// Position on the ladder: higher is a more generous tier. Only ever asked about
// a slug the catalog knows.
const tierRank = (item: SubscriptionItemLike): number => {
  const slug = item.plan?.slug;
  return slug && isPlanKey(slug) ? PLAN_ORDER.indexOf(slug) : -1;
};

// A slug we cannot place on the ladder: missing, or one the catalog does not have.
const unreadable = (item: SubscriptionItemLike): boolean => {
  const slug = item.plan?.slug;
  return !slug || !isPlanKey(slug);
};

// Say a given thing once per process, not once per sync. These describe a
// standing condition (a mis-spelled slug in the Clerk dashboard, an org Clerk
// keeps giving no answer for), and repeating them on every page load buries the
// one line that matters.
const said = new Set<string>();
export function sayOnce(key: string, log: () => void): void {
  if (said.has(key)) return;
  said.add(key);
  log();
}

// Every item status the installed SDK declares (BillingSubscriptionItemStatus in
// @clerk/backend), sorted by what it tells us. A status that is not listed here
// is one this code has never seen, and is never read as "no plan".
const LIVE = new Set(["active", "past_due"]);
const TERMINAL = new Set(["ended", "abandoned", "expired", "incomplete"]);
const PENDING = new Set(["canceled", "upcoming"]);

// Turns Clerk's subscription into the state to record, or null when the answer
// is not clear enough to act on. Null always means "write nothing, keep the
// recorded plan", so every doubtful case below fails closed. In particular,
// "the org holds no plan" is only ever concluded from positive evidence, never
// from an absence: an empty list or an unfamiliar status is null, because a
// reshuffled beta response would otherwise set every paying org to Free.
//
//   - No items at all is null. The SDK also turns a missing item list into an
//     empty one, so "empty" cannot be told apart from "the shape changed".
//   - Any item with a status outside the three sets above is null.
//   - A live item (active or past_due) is the plan the org holds right now. With
//     several live at once (the free item can linger beside a fresh paid one),
//     the most generous tier wins.
//   - A live item whose slug the catalog does not know cannot be ranked against
//     the others. Ranking it lowest would let a lingering free item win and
//     record Free for an org that is paying under a mis-spelled slug, so one
//     unreadable live item makes the whole answer null.
//   - A canceled item still inside its paid period keeps its plan until the
//     period ends. If it is worth more than the best live item (the usual shape
//     of a cancellation: canceled paid item, active free item), recording the
//     live item would take the paid plan away early, so that is null too. A
//     canceled item worth less (the old tier after an upgrade) changes nothing.
//   - With nothing live, the answer is "ended" (the free tier) only when every
//     item is in a terminal status. A canceled or not-yet-started item is null.
export function billingStateFromSubscription(
  subscription: SubscriptionLike | null | undefined,
  now: number = Date.now(),
): ClerkBillingState | null {
  if (!subscription || !Array.isArray(subscription.subscriptionItems)) return null;
  const items = subscription.subscriptionItems;
  if (items.length === 0) return null;

  const unfamiliar = items.find(
    (i) => typeof i.status !== "string" || !(LIVE.has(i.status) || TERMINAL.has(i.status) || PENDING.has(i.status)),
  );
  if (unfamiliar) {
    const status = String(unfamiliar.status);
    sayOnce(`unknown-status:${status}`, () =>
      console.error(
        `[plans] Clerk reports a subscription item with status "${status}", which this code ` +
          `does not know. Keeping recorded plans. See src/services/clerk-billing.ts.`,
      ),
    );
    return null;
  }

  const live = items.filter((i) => LIVE.has(i.status as string));
  const canceledInPeriod = items.filter(
    (i) => i.status === "canceled" && (typeof i.periodEnd !== "number" || i.periodEnd > now),
  );

  if (live.length > 0) {
    const unknown = live.find(unreadable);
    if (unknown) {
      const slug = unknown.plan?.slug ?? "(none)";
      sayOnce(`unknown-slug:${slug}`, () =>
        console.error(
          `[plans] Clerk reports a live subscription item with plan slug "${slug}", which is ` +
            `not a key in src/lib/plans-catalog.ts. Keeping recorded plans. Fix the plan slug ` +
            `in the Clerk dashboard.`,
        ),
      );
      return null;
    }
    const item = live.reduce((best, i) => (tierRank(i) > tierRank(best) ? i : best));
    if (canceledInPeriod.some((c) => unreadable(c) || tierRank(c) > tierRank(item))) return null;
    return {
      planSlug: item.plan?.slug ?? undefined,
      lifecycle: item.status === "past_due" ? "past_due" : "active",
      periodStart: epochToIso(item.periodStart),
      periodEnd: epochToIso(item.periodEnd),
    };
  }

  if (!items.every((i) => TERMINAL.has(i.status as string))) return null;

  return { planSlug: undefined, lifecycle: "ended", periodStart: null, periodEnd: null };
}

// How long a reconcile waits for Clerk before giving up. Long enough for a
// healthy call (a few hundred ms), short enough that a slow Clerk costs the
// caller one beat rather than a hung request.
export const CLERK_BILLING_DEADLINE_MS = 2500;

// Reads the org's billing state from Clerk. Never throws: a slow, failing or
// unrecognizable answer is null, which every caller treats as "keep the stored
// plan". The plan only ever comes from this server-side call, never from
// anything a client sent.
export async function readClerkBillingState(
  clerk: ClerkClient,
  clerkOrgId: string,
  deadlineMs: number = CLERK_BILLING_DEADLINE_MS,
): Promise<ClerkBillingState | null> {
  const billing = (clerk as { billing?: ClerkClient["billing"] }).billing;
  if (typeof billing?.getOrganizationBillingSubscription !== "function") return null;
  try {
    const subscription = await withDeadline(
      billing.getOrganizationBillingSubscription(clerkOrgId),
      deadlineMs,
      "clerk billing subscription",
    );
    return billingStateFromSubscription(subscription);
  } catch (err) {
    // Every failure is "no answer": a timeout, a network error, a 5xx, a 429, and
    // also a 404. Whether Clerk answers 404 for an org that has never subscribed
    // has not been established, so it is NOT read as "holds no plan": guessing
    // wrong there would downgrade every paying org on its next sync.
    const status = (err as { status?: unknown } | null)?.status;
    sayOnce(`billing-read:${clerkOrgId}:${typeof status === "number" ? status : "error"}`, () =>
      console.warn(
        `[plans] could not read the Clerk subscription for org ${clerkOrgId}; keeping the stored plan`,
        err,
      ),
    );
    return null;
  }
}
