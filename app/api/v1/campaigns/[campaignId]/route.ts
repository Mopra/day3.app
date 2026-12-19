import { apiRoute, readJson } from "@/api/v1/route";
import { ApiError, apiJson } from "@/api/v1/errors";
import {
  CampaignInputSchema,
  findCampaignOr404,
  serializeCampaign,
  updateCampaign,
} from "@/api/v1/campaigns";
import type { CampaignStatus } from "@/db/schema";
import { API_DELETABLE_STATUSES, deleteCampaign } from "@/services/campaign-write";

type Params = { params: Promise<{ campaignId: string }> };

// GET /api/v1/campaigns/{id}: includes the body as markdown, sections and html.
export const GET = apiRoute<Params>(async (_req, { db, account }, { params }) => {
  const { campaignId } = await params;
  const campaign = await findCampaignOr404(db, account.id, campaignId);
  return apiJson(serializeCampaign(campaign, { body: true }));
});

// PATCH /api/v1/campaigns/{id}: partial update of an editable campaign.
export const PATCH = apiRoute<Params>(async (req, { db, account }, { params }) => {
  const { campaignId } = await params;
  const campaign = await findCampaignOr404(db, account.id, campaignId);
  const body = await readJson(req, CampaignInputSchema);
  const updated = await updateCampaign(db, account.id, campaign, body);
  return apiJson(serializeCampaign(updated, { body: true }));
});

function notDeletable(status: CampaignStatus): ApiError {
  return new ApiError(
    409,
    "invalid_request",
    `A campaign with status "${status}" cannot be deleted.`,
  );
}

// DELETE /api/v1/campaigns/{id}: only ever a draft or a parked schedule. A
// campaign that has reached the send pipeline is a record of email that went
// out (or is going out) and stays put.
export const DELETE = apiRoute<Params>(async (_req, { db, account }, { params }) => {
  const { campaignId } = await params;
  const campaign = await findCampaignOr404(db, account.id, campaignId);
  // A fast refusal. The real gate is inside deleteCampaign, which decides on
  // the row under its lock: this read can be stale by the time the delete runs.
  if (!(API_DELETABLE_STATUSES as readonly string[]).includes(campaign.status)) {
    throw notDeletable(campaign.status);
  }
  const result = await deleteCampaign(db, account.id, campaign.id, API_DELETABLE_STATUSES);
  if (!result.deleted) {
    // Null status: a concurrent delete got there first.
    if (!result.status) throw new ApiError(404, "not_found", "Campaign not found");
    throw notDeletable(result.status);
  }
  return apiJson({ id: campaign.id, object: "campaign", deleted: true });
});
