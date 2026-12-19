import { route, json, HttpError } from "@/api/http";
import { requireAccount } from "@/api/context";
import { findCampaign } from "@/api/finders";
import { unscheduleCampaign } from "@/services/campaign-send";

// Cancels a pending schedule, returning the campaign to "draft" so it can be
// edited again. Only valid while still parked in "scheduled" (before the cron
// release hands it to the send pipeline).
export const POST = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const { id } = await params;
  const { db, account } = await requireAccount();
  const campaign = await findCampaign(db, account.id, id);
  if (!campaign) throw new HttpError(404, "Not found");
  await unscheduleCampaign(db, account, campaign);
  return json({ ok: true });
});
