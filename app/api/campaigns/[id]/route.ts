import { route, json, parseJson, HttpError } from "@/api/http";
import { requireAccount } from "@/api/context";
import { findCampaign } from "@/api/finders";
import {
  CampaignDraftSchema,
  campaignBodyFields,
  campaignThemeJson,
  validateDraftOwnership,
} from "@/api/campaigns";
import { readCampaignDetail } from "@/api/campaign-detail";
import {
  SESSION_DELETABLE_STATUSES,
  SESSION_EDITABLE_STATUSES,
  deleteCampaign,
  writeCampaignContent,
} from "@/services/campaign-write";

const NOT_EDITABLE = "Only draft campaigns can be edited";
const NOT_DELETABLE = "Pause the campaign before deleting it";

export const GET = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const { id } = await params;
  const { db, account } = await requireAccount();
  const campaign = await findCampaign(db, account.id, id);
  if (!campaign) throw new HttpError(404, "Not found");
  return json(await readCampaignDetail(db, account, campaign));
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (req, { params }) => {
  const { id } = await params;
  const { db, account } = await requireAccount();
  const campaign = await findCampaign(db, account.id, id);
  if (!campaign) throw new HttpError(404, "Not found");
  // A fast, friendly refusal. The real gate is the status condition inside
  // writeCampaignContent: this read can be stale by the time the write lands.
  if (!(SESSION_EDITABLE_STATUSES as readonly string[]).includes(campaign.status)) {
    throw new HttpError(409, NOT_EDITABLE);
  }

  // Autosave sends a full snapshot of the draft on each change; partial content
  // is fine (empty strings stored). Send-readiness is enforced on submit/schedule.
  const data = await parseJson(req, CampaignDraftSchema);
  const error = await validateDraftOwnership(db, account.id, data);
  if (error) throw new HttpError(400, error);

  // htmlBody is derived from `sections` when present (see campaignBodyFields), so the
  // stored body always matches the builder and is email-safe by construction.
  const body = campaignBodyFields(data);

  // Zero rows means the campaign left draft between the read above and this
  // write (a concurrent submit or schedule). The content it was reviewed with
  // stays as it is.
  const updated = await writeCampaignContent(
    db,
    account.id,
    campaign.id,
    SESSION_EDITABLE_STATUSES,
    {
      name: data.name ?? "",
      subject: data.subject ?? "",
      previewText: data.previewText ?? null,
      audienceId: data.audienceId ?? "",
      segmentId: data.segmentId || null,
      topicId: data.topicId || null,
      sendingDomainId: data.sendingDomainId ?? "",
      senderId: data.senderId || null,
      fromName: data.fromName ?? "",
      fromEmail: data.fromEmail ?? "",
      replyTo: data.replyTo || null,
      htmlBody: body.htmlBody,
      sectionsJson: body.sectionsJson,
      themeJson: campaignThemeJson(data),
      textBody: data.textBody ?? null,
      footerText: data.footerText || null,
    },
  );
  if (!updated) throw new HttpError(409, NOT_EDITABLE);
  return json({ ok: true });
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const { id } = await params;
  const { db, account } = await requireAccount();
  const campaign = await findCampaign(db, account.id, id);
  if (!campaign) throw new HttpError(404, "Not found");

  // Deletion is refused only while the send pipeline is actively working the
  // campaign (see SESSION_DELETABLE_STATUSES). This is the fast, friendly
  // refusal; the real gate is inside deleteCampaign, which decides on the row
  // under its lock, since this read can be stale by the time the delete runs.
  if (!(SESSION_DELETABLE_STATUSES as readonly string[]).includes(campaign.status)) {
    throw new HttpError(409, NOT_DELETABLE);
  }

  // Soft delete when mail went out, hard delete with its recipient rows and
  // risk review when nothing did: deleteCampaign owns that choice.
  const result = await deleteCampaign(db, account.id, campaign.id, SESSION_DELETABLE_STATUSES);
  if (!result.deleted) {
    // Null status: a concurrent delete got there first.
    if (!result.status) throw new HttpError(404, "Not found");
    throw new HttpError(409, NOT_DELETABLE);
  }
  return json({ ok: true });
});
