import { and, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "../db/client";
import { campaigns, type Campaign, type CampaignStatus } from "../db/schema";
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
