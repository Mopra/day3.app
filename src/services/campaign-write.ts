import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  campaignRecipients,
  campaigns,
  riskReviews,
  type Campaign,
  type CampaignStatus,
} from "../db/schema";
import { nowIso } from "../lib/ids";

// The one place campaign content is written after creation.
//
// The send worker reads the live campaigns row for every batch: there is no
// snapshot and no second review. So "content cannot change once the campaign
// has been submitted" is the only thing standing between the automated review
// and the mail that actually goes out, and it has to hold at the moment of the
// write, not at the moment of an earlier read. A route that reads the status,
// then validates, then writes by id alone can pass the check as a draft and
// land its write after a concurrent submit has already had the old content
// reviewed. The status condition therefore lives in the UPDATE's WHERE clause,
// and both front doors (the session PATCH and the v1 / MCP update) write
// through here (hard rule 6).

// What each door may edit. They differ on purpose and neither is widened here:
// the composer only ever edits a draft (it unschedules first), while the public
// API may also correct a campaign that is parked in "scheduled", which is still
// ahead of the review the cron release runs.
export const SESSION_EDITABLE_STATUSES = ["draft"] as const satisfies readonly CampaignStatus[];
export const API_EDITABLE_STATUSES = [
  "draft",
  "scheduled",
] as const satisfies readonly CampaignStatus[];

// The columns a content write may touch. Status, send mode, schedule time and
// the review verdict are deliberately absent: those move through
// services/campaign-send.ts and the queue handlers, never through an edit.
export type CampaignContentPatch = Partial<
  Pick<
    typeof campaigns.$inferInsert,
    | "name"
    | "subject"
    | "previewText"
    | "audienceId"
    | "segmentId"
    | "topicId"
    | "sendingDomainId"
    | "senderId"
    | "fromName"
    | "fromEmail"
    | "replyTo"
    | "htmlBody"
    | "sectionsJson"
    | "themeJson"
    | "textBody"
    | "footerText"
  >
>;

// Apply a content edit only if the campaign is, right now, in one of the
// allowed statuses. Returns the updated row, or null when nothing matched: the
// campaign left the editable statuses (or was deleted) between the caller's
// read and this write. The caller turns null into its own 409.
export async function writeCampaignContent(
  db: Db,
  accountId: string,
  campaignId: string,
  allowedStatuses: readonly CampaignStatus[],
  patch: CampaignContentPatch,
): Promise<Campaign | null> {
  const [updated] = await db
    .update(campaigns)
    .set({ ...patch, updatedAt: nowIso() })
    .where(
      and(
        eq(campaigns.id, campaignId),
        eq(campaigns.accountId, accountId),
        isNull(campaigns.deletedAt),
        inArray(campaigns.status, [...allowedStatuses]),
      ),
    )
    .returning();
  return updated ?? null;
}

// Run `fn` while holding a row lock on the campaign, inside one transaction.
//
// The status condition on a content write (above) stops an edit landing after
// a campaign has entered the pipeline. It does not stop one landing between
// the send gates and the transition: the row is still a draft (or scheduled)
// at that moment, so the edit is accepted, and the transition then carries
// content the gates never saw (a blanked subject, a domain swapped for an
// unverified one or for the shared sandbox domain). Nothing downstream
// re-checks those.
//
// So the three ways into the pipeline (submit, schedule, the cron release) read
// the row here, run their gates on that exact row and transition it before the
// lock is released. A concurrent content write waits on the lock, then
// re-evaluates its status condition against the committed row and matches
// nothing. Gates therefore always describe the content that goes out.
//
// Rules for `fn`:
// - It receives the locked row, or null when the campaign is not this
//   account's (or is gone). Decide on that row, never on an earlier read.
// - Every query goes through the `tx` it is handed. The web pool has a single
//   connection, and a query on the outer `db` would wait forever for the one
//   this transaction is holding.
// - Database work only, and quick: no queue, email or HTTP calls while the lock
//   is held. Do those after this returns. Throwing rolls everything back.
export async function withLockedCampaign<T>(
  db: Db,
  accountId: string,
  campaignId: string,
  fn: (tx: Db, campaign: Campaign | null) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(campaigns)
      .where(and(eq(campaigns.id, campaignId), eq(campaigns.accountId, accountId)))
      .for("update");
    return fn(tx as unknown as Db, locked ?? null);
  });
}

// What each door may delete. As with edits, the two differ on purpose and
// neither is widened or narrowed here.
//
// The app refuses only while the send pipeline is actively working the
// campaign: the worker is building the recipient list or draining sends and
// re-reads rows by id, so the user pauses it first. Every other status is
// deletable; cron and the queue look the campaign up by id, so a missing row is
// a no-op for them.
//
// The public API only ever deletes a draft or a parked schedule. A campaign
// that has reached the send pipeline is a record of email that went out (or is
// going out) and stays put.
export const SESSION_DELETABLE_STATUSES = [
  "draft",
  "scheduled",
  "pending_review",
  "approved",
  "paused",
  "sent",
  "blocked",
  "failed",
] as const satisfies readonly CampaignStatus[];
export const API_DELETABLE_STATUSES = API_EDITABLE_STATUSES;

// `status` on a refusal is the campaign's status right now (under the row
// lock), not the caller's earlier read. Null means there is no such campaign
// for this account any more: never existed, another account's, or already
// deleted.
export type DeleteCampaignResult =
  | { deleted: true }
  | { deleted: false; status: CampaignStatus | null };

// The one place a campaign is deleted, for both front doors (hard rule 6).
//
// A route that reads the status, decides the campaign is deletable and then
// deletes by id alone can pass the check on a draft and remove a campaign that
// a concurrent submit or the cron release has just moved into the pipeline.
// So the decision is made on the row as it is under the lock that submit,
// schedule and the cron release also take, and the final write still carries
// the status condition in its WHERE clause as a second guard. Any other
// update of the row, the worker's transitions included, waits on that lock.
//
// A campaign that reached inboxes is soft-deleted: hidden from every list,
// detail page and API read, but its recipient rows stay. They are the send
// ledger the reputation window (services/health.ts) and the Metrics page are
// computed from, and unsubscribe and tracking links in the delivered mail
// resolve through them. Hard-deleting them would let a tenant reset a bad
// bounce rate by deleting the campaign that produced it.
//
// When nothing was ever sent, the per-recipient rows and any risk review go
// with the campaign. email_events are kept as an immutable audit log
// (campaign_id there is nullable provenance). All of it is one transaction, so
// the cleanup happens only if the guarded delete won.
export async function deleteCampaign(
  db: Db,
  accountId: string,
  campaignId: string,
  allowedStatuses: readonly CampaignStatus[],
): Promise<DeleteCampaignResult> {
  return withLockedCampaign(db, accountId, campaignId, async (tx, campaign) => {
    if (!campaign || campaign.deletedAt) return { deleted: false, status: null };
    if (!allowedStatuses.includes(campaign.status)) {
      return { deleted: false, status: campaign.status };
    }

    const guard = and(
      eq(campaigns.id, campaignId),
      eq(campaigns.accountId, accountId),
      isNull(campaigns.deletedAt),
      inArray(campaigns.status, [...allowedStatuses]),
    );

    const [{ sent }] = await tx
      .select({ sent: sql<number>`count(*)`.as("sent") })
      .from(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.campaignId, campaignId),
          eq(campaignRecipients.accountId, accountId),
          isNotNull(campaignRecipients.sentAt),
        ),
      );

    if (Number(sent) > 0) {
      const now = nowIso();
      const marked = await tx
        .update(campaigns)
        .set({ deletedAt: now, updatedAt: now })
        .where(guard)
        .returning({ id: campaigns.id });
      return marked.length > 0 ? { deleted: true } : refusedAfterLock(tx, accountId, campaignId);
    }

    // The campaign row goes first, so a delete that matches nothing leaves the
    // recipient rows and the review exactly as they were.
    const removed = await tx.delete(campaigns).where(guard).returning({ id: campaigns.id });
    if (removed.length === 0) return refusedAfterLock(tx, accountId, campaignId);
    await tx
      .delete(campaignRecipients)
      .where(
        and(
          eq(campaignRecipients.campaignId, campaignId),
          eq(campaignRecipients.accountId, accountId),
        ),
      );
    await tx
      .delete(riskReviews)
      .where(and(eq(riskReviews.campaignId, campaignId), eq(riskReviews.accountId, accountId)));
    return { deleted: true };
  });
}

// The guarded write matched nothing although the locked row looked deletable:
// a writer that does not take the row lock moved the status in between. Report
// the status as it is now.
async function refusedAfterLock(
  tx: Db,
  accountId: string,
  campaignId: string,
): Promise<DeleteCampaignResult> {
  const [row] = await tx
    .select({ status: campaigns.status, deletedAt: campaigns.deletedAt })
    .from(campaigns)
    .where(and(eq(campaigns.id, campaignId), eq(campaigns.accountId, accountId)));
  return { deleted: false, status: row && !row.deletedAt ? row.status : null };
}
