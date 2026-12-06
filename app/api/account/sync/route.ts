import { auth, clerkClient } from "@clerk/nextjs/server";
import { route, json, HttpError } from "@/api/http";
import { getDb } from "@/db/client";
import { syncCurrentOrganization } from "@/services/accounts";

// Resolve/create the local account for the active org and refresh entitlements:
// the plan from Clerk's billing API, with the session billing claims as the
// fallback when that gives no answer. Called once per browser session from
// <AppShell>. The billing page uses POST /api/account/billing/refresh instead.
export const POST = route(async () => {
  const { userId, orgId, orgRole, has } = await auth();
  if (!userId) throw new HttpError(401, "Unauthorized");
  if (!orgId) throw new HttpError(403, "No active organization");
  const clerk = await clerkClient();
  const account = await syncCurrentOrganization(getDb(), clerk, {
    userId,
    orgId,
    orgRole,
    has: has as (params: { plan: string }) => boolean,
  });
  return json({ account });
});
