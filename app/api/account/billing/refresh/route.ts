import { clerkClient } from "@clerk/nextjs/server";
import { route, json } from "@/api/http";
import { requireAccount } from "@/api/context";
import { checkRateLimit } from "@/lib/rate-limit";
import { reconcilePlanFromClerk } from "@/services/accounts";

// Brings the stored plan up to date with Clerk for the caller's own org, right
// now, instead of waiting for the billing webhook. The billing page calls it when
// a checkout completes and when it opens, so an upgrade shows (and unlocks
// sending) immediately.
//
// It takes no input on purpose. The org comes from the session and the plan from
// Clerk's server API, so there is nothing here a client could use to grant itself
// a plan: the worst a caller can do is ask us to re-read the truth.
//
// Fail soft throughout: rate limited, Clerk slow or Clerk down all answer 200
// with the stored row and `refreshed: false`.
export const POST = route(async () => {
  const { db, account } = await requireAccount();
  const limit = await checkRateLimit("plan_refresh", account.id);
  if (!limit.allowed) return json({ account, refreshed: false });

  const clerk = await clerkClient();
  const result = await reconcilePlanFromClerk(db, clerk, account.clerkOrgId);
  return json({ account: result?.account ?? account, refreshed: result?.refreshed ?? false });
});
