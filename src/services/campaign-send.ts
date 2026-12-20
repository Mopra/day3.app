import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { campaigns, sendingDomains, type Account, type Campaign, type CampaignStatus } from "../db/schema";
import { HttpError } from "../api/http";
import { campaignContentError, campaignSendGateError } from "../api/campaigns";
import { nowIso } from "../lib/ids";
import { getQueue } from "../queue/producer";
import { checkSendEligibility } from "./plans";
import { releaseReservation, reserveQuota } from "./quota";
import {
  accountSandboxMode,
  orgMemberEmails,
  SANDBOX_EXHAUSTED_MESSAGE,
  SANDBOX_MONTHLY_ALLOWANCE,
} from "./sandbox";
import { sharedDomainSendError } from "./shared-domain";
import { withLockedCampaign } from "./campaign-write";
import { footerAddress } from "./footer-address";
import { canonicalizeEmail } from "../lib/csv";
import { getAudienceFieldFallbacks } from "./audience-fields";
import { renderCampaignEmail } from "./render";
import { safeParseTheme } from "../lib/theme";
import { signUnsubscribeToken, unsubscribeUrl } from "./unsubscribe";
import { emailProviderFromEnv } from "../email/factory";
import { requireUnsubscribeSecret } from "../lib/env";
import {
  SENDING_NOT_APPROVED_CODE,
  canSendToStrangers,
  sendingNotApprovedMessage,
} from "../lib/sending-approval";

// The three ways a campaign leaves the composer: a test send, a submit (which
// enters the review→send pipeline immediately), and a schedule.
//
// These live here rather than in the route handlers because there are now two
// front doors to each — the app's session routes and the public v1 API that the
// MCP server drives — and "which gates ran before this email went out" is not a
// question that may have two answers. Errors are thrown as HttpError; the v1
// wrapper maps them onto public error codes.

// Mirrored in <SendTestButton>.
export const MAX_TEST_RECIPIENTS = 5;

export type TestSendResult = { sent: string[]; failed: { email: string; error: string }[] };

// Test sends go to addresses the caller names — themselves, a colleague, a
// rendering-check inbox — and never touch the audience. That freedom is the
// point. What they are NOT is free unlimited sending: on the free tier a test
// costs one email from the sandbox allowance, the same ledger a sandbox campaign
// or an API call draws on. Paid plans keep tests off the meter.
export async function sendCampaignTest(
  db: Db,
  account: Account,
  campaign: Campaign,
  toEmails: string[],
): Promise<TestSendResult> {
  // A risk pause means "this account sends nothing" — including previews.
  if (account.riskStatus === "paused") {
    throw new HttpError(403, account.pausedReason ?? "Sending is paused for this account.");
  }
  if (toEmails.length === 0) throw new HttpError(400, "Provide at least one recipient");
  if (toEmails.length > MAX_TEST_RECIPIENTS) {
    throw new HttpError(400, `A test send may reach at most ${MAX_TEST_RECIPIENTS} addresses`);
  }

  // A test send is the one place a caller names its own recipients, so for an
  // account that has not been approved yet (lib/sending-approval.ts) it is the
  // obvious way around the approval gate. Until a person has approved the
  // account, a test may only reach the org's own members, on any plan and from
  // any domain. That keeps "send myself a test" working while they wait.
  if (!canSendToStrangers(account)) {
    const members = await orgMemberEmails(db, account.id);
    const outside = toEmails.filter((email) => !members.has(canonicalizeEmail(email)));
    if (outside.length > 0) {
      throw new HttpError(
        403,
        `Until this workspace is approved, test emails only go to people on your team. Not on your team: ${outside.join(", ")}. ${sendingNotApprovedMessage(account)}`,
        undefined,
        SENDING_NOT_APPROVED_CODE,
      );
    }
  }

  // Friendly pre-gates so a test fails with a clear message here, not as a raw
  // SES error per address. Lighter than the real send gate — a test needs no
  // audience or mailing address, just something to render and a verified sender.
  if (!campaign.subject.trim() || !campaign.htmlBody.trim() || !campaign.fromEmail.trim()) {
    throw new HttpError(
      400,
      "Add a subject, a From address, and some content before sending a test.",
    );
  }
  const domain = await db.query.sendingDomains.findFirst({
    where: and(
      eq(sendingDomains.id, campaign.sendingDomainId),
      eq(sendingDomains.accountId, account.id),
    ),
  });
  const domainVerified =
    domain && (domain.verificationStatus === "verified" || domain.adminOverrideVerified);
  if (!domainVerified) {
    throw new HttpError(
      400,
      "Verify your sending domain before sending a test — email can only go out from a verified domain.",
    );
  }

  // Reserve the whole test up front against the shared monthly counter, so
  // concurrent tests can't both squeeze past the last unit of allowance. What
  // doesn't actually send is given back below.
  const sandbox = accountSandboxMode(account);

  // A test send is the one place a caller names its own recipients, which is
  // exactly why the shared Day3 domain has to be checked here too: without this,
  // "send a test" would be the way to put mail from our shared identity into any
  // stranger's inbox. On the shared domain a test may only reach the org's own
  // members, the same people a sandbox campaign reaches.
  if (domain.shared) {
    const sharedError = sharedDomainSendError(domain, { sandbox });
    if (sharedError) throw new HttpError(403, sharedError);
    const members = await orgMemberEmails(db, account.id);
    const outside = toEmails.filter((email) => !members.has(canonicalizeEmail(email)));
    if (outside.length > 0) {
      throw new HttpError(
        403,
        `The Day3 test address only sends to your own team. Not on your team: ${outside.join(", ")}. Verify your own sending domain to send anywhere else.`,
      );
    }
  }
  if (sandbox) {
    const granted = await reserveQuota(db, account.id, toEmails.length, SANDBOX_MONTHLY_ALLOWANCE);
    if (granted < toEmails.length) {
      await releaseReservation(db, account.id, granted);
      throw new HttpError(403, SANDBOX_EXHAUSTED_MESSAGE);
    }
  }

  const provider = emailProviderFromEnv();
  const secret = requireUnsubscribeSecret();
  // Same audience-level merge defaults a real send applies, so the test renders
  // exactly what recipients will get.
  const fieldFallbacks = campaign.audienceId
    ? await getAudienceFieldFallbacks(db, campaign.audienceId)
    : null;
  const sent: string[] = [];
  const failed: { email: string; error: string }[] = [];

  for (const toEmail of toEmails) {
    const token = await signUnsubscribeToken(
      { accountId: account.id, subscriberId: "test", email: toEmail, campaignId: campaign.id },
      secret,
    );
    const rendered = renderCampaignEmail({
      campaign,
      theme: safeParseTheme(campaign.themeJson),
      subscriber: { email: toEmail, firstName: "Test", lastName: "Recipient" },
      companyName: account.name,
      companyAddress: footerAddress(account, domain),
      unsubscribeUrl: unsubscribeUrl(process.env.APP_URL ?? "", token),
      fieldFallbacks,
    });

    const result = await provider.send({
      accountId: account.id,
      campaignId: campaign.id,
      fromEmail: campaign.fromEmail,
      fromName: campaign.fromName,
      toEmail,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
    });

    if (result.status === "sent") sent.push(toEmail);
    else failed.push({ email: toEmail, error: result.error ?? "Send failed" });
  }

  // Give back the reservation for anything the provider didn't take, so a failed
  // test doesn't quietly cost a free user part of their allowance.
  if (sandbox && failed.length > 0) {
    await releaseReservation(db, account.id, failed.length);
  }

  if (sent.length === 0) throw new HttpError(502, failed[0]?.error ?? "Send failed");
  return { sent, failed };
}

// The gates every real send passes, whichever door it came through: account
// eligibility (billing / plan / risk), content completeness, then the campaign
// gates (mailing address, verified domain, someone to actually send to).
async function assertSendable(
  db: Db,
  account: Account,
  campaign: Campaign,
): Promise<{ sandbox: boolean }> {
  const eligibility = checkSendEligibility(account);
  if (!eligibility.allowed) {
    throw new HttpError(403, eligibility.reason, undefined, eligibility.code);
  }

  const contentError = campaignContentError(campaign);
  if (contentError) throw new HttpError(400, contentError);

  const gateError = await campaignSendGateError(db, account.id, campaign, {
    sandbox: eligibility.sandbox,
  });
  if (gateError) throw new HttpError(gateError.includes("verified") ? 403 : 400, gateError);

  return { sandbox: eligibility.sandbox };
}

// Submit a campaign for sending. This is NOT a request for human approval:
// `pending_review` is the automated risk review, and a campaign that clears it
// goes straight on to recipient generation and delivery. Treat a successful
// call as "the email is going out".
export async function submitCampaign(
  db: Db,
  account: Account,
  campaign: Campaign,
): Promise<void> {
  if (campaign.status !== "draft" && campaign.status !== "approved") {
    throw new HttpError(409, `Campaign cannot be submitted from status "${campaign.status}"`);
  }
  const conflict = () =>
    new HttpError(409, "Campaign cannot be submitted: its status changed. Reload and try again.");

  // The gates and the transition run on one locked read of the row, not on the
  // `campaign` the caller handed in. That object may be stale (the caller read
  // it a few round trips ago), and even a fresh one leaves a window: a content
  // edit that lands after the gates but before the transition is accepted
  // while the row is still a draft, and would then enter review with a subject,
  // audience or sending domain the gates never evaluated. Holding the lock
  // makes that edit wait and then fail its own status condition
  // (services/campaign-write.ts).
  //
  // The status must still be the one the caller saw: a second submit must not
  // re-enter review and enqueue a second job, and a campaign that is already
  // sending must not be pulled back to pending_review.
  const prior = await withLockedCampaign(db, account.id, campaign.id, async (tx, locked) => {
    if (!locked || locked.status !== campaign.status) throw conflict();
    const { sandbox } = await assertSendable(tx, account, locked);

    // Stamp the send mode as the campaign leaves draft. From here on the
    // pipeline reads the campaign's own flag rather than re-deriving it from
    // the plan, so a mid-flight upgrade/downgrade can't change how this send is
    // targeted or metered (and an upgrade takes effect on the *next* campaign,
    // as expected).
    await tx
      .update(campaigns)
      .set({
        status: "pending_review",
        sandbox,
        scheduledAt: null,
        pausedReason: null,
        updatedAt: nowIso(),
      })
      .where(and(eq(campaigns.id, locked.id), eq(campaigns.accountId, account.id)));
    return { status: locked.status, sandbox: locked.sandbox };
  });

  try {
    await getQueue().send({
      type: "review_campaign",
      campaignId: campaign.id,
      accountId: account.id,
    });
  } catch (err) {
    // The review job is what moves the campaign on, so a campaign left in
    // pending_review without one looks sent to the user and 409s their retry.
    // Hand it back (guarded, in case the job did land and already ran) so the
    // error they see is one they can act on. A job that landed despite the
    // error finds the campaign back in draft and skips; one that already ran
    // has moved the status on, nothing is reverted, and the submit succeeded.
    const reverted = await db
      .update(campaigns)
      .set({ status: prior.status, sandbox: prior.sandbox, updatedAt: nowIso() })
      .where(
        and(
          eq(campaigns.id, campaign.id),
          eq(campaigns.accountId, campaign.accountId),
          eq(campaigns.status, "pending_review"),
        ),
      )
      .returning({ id: campaigns.id });
    if (reverted.length === 0) return;
    console.error(`[submit] review enqueue failed for ${campaign.id}:`, err);
    throw new HttpError(503, "Couldn't start the send. Nothing went out. Please try again.");
  }
}

export const MIN_SCHEDULE_LEAD_MS = 60_000;

// A draft can be scheduled, and a scheduled campaign can be moved to a new time.
const SCHEDULABLE_STATUSES = ["draft", "scheduled"] as const satisfies readonly CampaignStatus[];

// Park a campaign to send later. The 15-minute cron sweep releases it into the
// normal review→send pipeline once the time passes; the gates below are
// re-checked at that point, since the account may have changed in between.
export async function scheduleCampaign(
  db: Db,
  account: Account,
  campaign: Campaign,
  when: Date,
): Promise<string> {
  if (!(SCHEDULABLE_STATUSES as readonly string[]).includes(campaign.status)) {
    throw new HttpError(409, `Campaign cannot be scheduled from status "${campaign.status}"`);
  }
  if (Number.isNaN(when.getTime())) throw new HttpError(400, "Invalid schedule time");
  if (when.getTime() < Date.now() + MIN_SCHEDULE_LEAD_MS) {
    throw new HttpError(400, "Pick a time at least a minute from now");
  }

  // The send mode is stamped here for the UI's benefit (a scheduled campaign
  // shows its Sandbox badge while it waits), but it is authoritatively
  // re-derived when the cron releases it.
  //
  // Same locked read as submitCampaign: the gates run on the row that gets
  // parked, and a stale read cannot park a campaign that has meanwhile entered
  // the review and send pipeline.
  await withLockedCampaign(db, account.id, campaign.id, async (tx, locked) => {
    if (!locked || !(SCHEDULABLE_STATUSES as readonly string[]).includes(locked.status)) {
      throw new HttpError(
        409,
        "Campaign cannot be scheduled: its status changed. Reload and try again.",
      );
    }
    const { sandbox } = await assertSendable(tx, account, locked);
    await tx
      .update(campaigns)
      .set({
        status: "scheduled",
        sandbox,
        scheduledAt: when.toISOString(),
        pausedReason: null,
        updatedAt: nowIso(),
      })
      .where(and(eq(campaigns.id, locked.id), eq(campaigns.accountId, account.id)));
  });

  return when.toISOString();
}

// Cancel a pending schedule, returning the campaign to draft so it can be
// edited again. Only valid while the campaign is still parked: once the cron
// release has handed it to review, "unschedule" would knock an in-pipeline
// campaign back to an editable draft while its mail is going out. Both doors
// call this, and the write carries the condition, so a stale read cannot do it.
export async function unscheduleCampaign(
  db: Db,
  account: Account,
  campaign: Campaign,
): Promise<void> {
  const conflict = new HttpError(409, "Only scheduled campaigns can be unscheduled");
  if (campaign.status !== "scheduled") throw conflict;

  const reverted = await db
    .update(campaigns)
    .set({ status: "draft", scheduledAt: null, updatedAt: nowIso() })
    .where(
      and(
        eq(campaigns.id, campaign.id),
        eq(campaigns.accountId, account.id),
        eq(campaigns.status, "scheduled"),
      ),
    )
    .returning({ id: campaigns.id });
  if (reverted.length === 0) throw conflict;
}
