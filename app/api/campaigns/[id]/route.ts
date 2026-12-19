import { and, eq, isNotNull, sql } from "drizzle-orm";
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
import { campaignRecipients, campaigns, riskReviews } from "@/db/schema";
import { nowIso } from "@/lib/ids";
import { SESSION_EDITABLE_STATUSES, writeCampaignContent } from "@/services/campaign-write";

const NOT_EDITABLE = "Only draft campaigns can be edited";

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

  // Block deletion only while the send pipeline is actively touching this
  // campaign: the worker is building the recipient list or draining sends and
  // re-reads rows by id (hard rule: idempotency / no duplicate sends). Pause it
  // first. Every other status — draft, scheduled, paused, sent, failed, blocked
  // — is safe to delete; cron and the queue look the campaign up by id, so a
  // missing row is simply a no-op.
  if (campaign.status === "generating_recipients" || campaign.status === "sending") {
    throw new HttpError(409, "Pause the campaign before deleting it");
  }

  // A campaign that reached inboxes is soft-deleted: hidden from every list,
  // detail page and API read, but its recipient rows stay. They are the send
  // ledger the reputation window (services/health.ts) and the Metrics page are
  // computed from, and unsubscribe/tracking links in the delivered mail resolve
  // through them. Hard-deleting them let a tenant reset a bad bounce rate by
  // deleting the campaign that produced it.
  const [{ sent }] = await db
    .select({ sent: sql<number>`count(*)`.as("sent") })
    .from(campaignRecipients)
    .where(
      and(eq(campaignRecipients.campaignId, campaign.id), isNotNull(campaignRecipients.sentAt)),
    );
  if (Number(sent) > 0) {
    await db
      .update(campaigns)
      .set({ deletedAt: nowIso(), updatedAt: nowIso() })
      .where(eq(campaigns.id, campaign.id));
    return json({ ok: true });
  }

  // Nothing was ever sent: remove the per-recipient rows and any risk review
  // first, then the campaign. email_events are kept as an immutable audit log
  // (campaign_id there is nullable provenance).
  await db.delete(campaignRecipients).where(eq(campaignRecipients.campaignId, campaign.id));
  await db.delete(riskReviews).where(eq(riskReviews.campaignId, campaign.id));
  await db.delete(campaigns).where(eq(campaigns.id, campaign.id));
  return json({ ok: true });
});
