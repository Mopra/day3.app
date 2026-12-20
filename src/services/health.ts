import { and, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  accounts,
  campaignRecipients,
  campaigns,
  emailEvents,
  transactionalEmails,
  type Campaign,
} from "../db/schema";
import { nowIso } from "../lib/ids";
import { logger } from "../lib/logger";

// ---------------------------------------------------------------------------
// Thresholds
// ---------------------------------------------------------------------------
//
// The bars mirror what Amazon SES applies to the platform's one shared sending
// account. SES opens a review at 5% bounces / 0.1% complaints and stops a
// sender at 10% / 0.5%. Day3 warns where SES reviews and pauses an account
// short of where SES would stop us, because one tenant's rate becomes every
// tenant's problem once it moves the account-wide number.
//
// These used to be stricter than SES's own review line (4% / 0.08%), which
// meant we were locking out paying customers before AWS would have so much as
// emailed us. A first send from an honestly-collected but ageing list bounces at
// 5-6%: dead mailboxes are how lists age. That is a list to clean, not a
// spammer to stop, and 4 of the first 13 paying accounts hit the old bar.
export const BOUNCE_RATE_WARNING = 0.05;
export const BOUNCE_RATE_PAUSE = 0.08;
export const COMPLAINT_RATE_WARNING = 0.001;
export const COMPLAINT_RATE_PAUSE = 0.003;

// SPAM REJECTIONS: the receiver's own verdict, which we used to throw away.
//
// SES reports a mailbox provider refusing a message for its CONTENT as a
// *Transient* bounce ("ContentRejected", or a General bounce whose diagnostic
// says spam or DMARC). Every rate above counts only Permanent/Undetermined
// bounces, because a transient failure usually means a full mailbox or
// greylisting and says nothing about the sender.
//
// A content rejection is the opposite: it is not the mailbox saying "not now",
// it is Gmail, Outlook or Bigpond saying "we think this is spam". It is the
// earliest and most direct evidence there is that a send is abusive, and it
// arrives long before the complaints do — a phishing run reached 56% content
// rejections while its hard-bounce rate sat at a blameless 1.4%, under every
// bar on this page. So it gets a rate of its own.
//
// The bars are wide because an honest sender essentially never sees these in
// volume: a healthy newsletter runs well under 1%. The absolute floors are high
// for the same reason one bad receiver (a single corporate filter having a bad
// day) must not be able to pause an account on its own.
export const SPAM_REJECT_RATE_WARNING = 0.05;
export const SPAM_REJECT_RATE_PAUSE = 0.15;
export const MIN_SPAM_REJECTED_FOR_WARNING = 25;
export const MIN_SPAM_REJECTED_FOR_PAUSE = 100;

// Below this many attempted sends, rates are too noisy to say anything at all.
export const MIN_ATTEMPTED_FOR_ENFORCEMENT = 50;

// A rate on its own is not evidence. At the 50-attempted floor, 5% is three
// bounces and 0.1% rounds to one "report spam" click, so every tier needs an
// absolute count of bad addresses behind its rate before it means anything.
//
// The warning tier emails the account's admins, so it needs a floor too: the
// old warning fired on two bounces, which was fine for an amber light and is
// not fine for an inbox.
export const MIN_BOUNCED_FOR_WARNING = 20;
export const MIN_COMPLAINED_FOR_WARNING = 2;

// The account pause is one-way (`risk_status` flips and only an operator
// resumes), so its floor sits well above the noise: the smallest possible
// pause is 50 hard bounces (>= 625 attempted) or 5 complaints (>= 1667
// attempted). An account genuinely mailing a purchased list blows through both
// on its first real send; an account with a stale-but-honest list gets the
// campaign-level pause below and a warning, and never touches these.
export const MIN_BOUNCED_FOR_PAUSE = 50;
export const MIN_COMPLAINED_FOR_PAUSE = 5;

// Complaints are weighed the way SES weighs them, per recipient NAMED in a
// spam report (see TX_BAD_RECIPIENT_COUNT_SQL below), so one report on a
// multi-recipient API message can carry the whole count floor on its own. One
// person pressing "report spam" must still never warn or pause a workspace,
// so each complaint tier also needs this many SEPARATE reports behind it. A
// campaign or single-recipient complaint is one report naming one recipient,
// so for those senders these floors never bite before the counts above do.
export const MIN_COMPLAINT_REPORTS_FOR_WARNING = 2;
export const MIN_COMPLAINT_REPORTS_FOR_PAUSE = 3;

// Escalation. One campaign paused for its own bounce rate is a heads-up; a
// second one inside the window, while the account is still over the warning
// line, is a pattern (the tenant keeps importing lists that bounce), and the
// account pauses at the warning rate instead of waiting for the pause rate.
export const MIN_FLAGGED_CAMPAIGNS_FOR_PAUSE = 2;

// Campaign-level pause (enforceCampaignHealth). This is the middle step that
// used to be missing: the first response to a bad list is to stop THAT send,
// tell the customer what bounced and let them resume, not to lock the account.
// It fires at the warning rate, once per campaign (the flag survives resume),
// and only after enough of the campaign is out to judge it: 200 attempted, or a
// quarter of the recipients for a campaign smaller than 800. Hard bounces from
// Gmail/Outlook/iCloud arrive within seconds, so without that floor the first
// few hundred emails would decide the whole send.
export const CAMPAIGN_MIN_ATTEMPTED_FOR_PAUSE = 200;
export const CAMPAIGN_MIN_ATTEMPTED_SHARE = 0.25;
export const CAMPAIGN_MIN_BOUNCED_FOR_PAUSE = 20;
export const CAMPAIGN_MIN_COMPLAINED_FOR_PAUSE = 3;

// Reputation is judged over a TRAILING WINDOW of recent sends, not the account's
// lifetime. SES suspends on *recent* bounce/complaint rates, so a long good
// history must not dilute a current spike — an account that sent cleanly for
// months can still cross SES's thresholds today, and a lifetime average would
// react far too slowly. Env-tunable; defaults to 14 days.
export const HEALTH_WINDOW_DAYS = Math.max(1, Number(process.env.HEALTH_WINDOW_DAYS ?? "14"));

// Which producer put the mail on the wire. Reputation is judged account-wide —
// AWS sees one sender — but an account whose numbers are sliding needs to know
// WHICH stream is doing it, because the fix differs completely: a bad campaign
// audience is cleaned, a bad API integration is fixed in the customer's code.
export const HEALTH_SOURCES = ["campaign", "automation", "api"] as const;
export type HealthSource = (typeof HEALTH_SOURCES)[number];

export type HealthSourceCounts = {
  source: HealthSource;
  attempted: number;
  bounced: number;
  complained: number;
};

export type AccountHealth = {
  attempted: number;
  bounced: number;
  // Recipients named in spam reports: the number SES charges the shared
  // sending account, and the numerator of complaintRate.
  complained: number;
  // Separate spam reports behind that number. Lower than `complained` only
  // when a report on a multi-recipient API message named several recipients.
  complaintReports: number;
  // Addresses whose mailbox provider refused the message as spam — counted
  // account-wide off email_events, because a content rejection never flips a
  // ledger row's status (it is a soft bounce) and reputation is account-wide
  // regardless of which producer sent the mail.
  spamRejected: number;
  bounceRate: number;
  complaintRate: number;
  spamRejectRate: number;
  // Campaigns in the window that enforceCampaignHealth paused for their own
  // rate. Feeds the escalation rule; shown on the Metrics page.
  flaggedCampaigns: number;
  status: "normal" | "warning" | "paused";
  // Which tier each rate reached ON ITS OWN, by the same checks that set
  // `status` (rate, count floor and, for complaints, the separate-report
  // floor). The Metrics page colours its two bars from these, so a bar can
  // never say "bad" while the status says normal. Anything that wants to know
  // "is the complaint rate over the line" reads this, never re-derives it.
  bounceTier: AccountHealth["status"];
  complaintTier: AccountHealth["status"];
  reason?: string;
  // The same window, split by producer. Sums exactly to the totals above — it is
  // built from the same three queries, not a second pass, so the Metrics page
  // can show the split without any risk of it disagreeing with the headline.
  bySource: HealthSourceCounts[];
};

const COUNTED_TX_STATUSES = ["sent", "delivered", "bounced", "complained"] as const;

// Statuses that mean "we handed this to the provider": the denominator of every
// rate here. `unsubscribed` reached a mailbox too — it counts in the
// denominator and nowhere else.
const ATTEMPTED_STATUSES = ["sent", "delivered", "bounced", "complained", "unsubscribed"] as const;

// The two ledgers share `campaign_recipients`, so which producer wrote a row is
// a predicate rather than a column (see AGENTS.md — the table name is a
// misnomer). `campaign_id` is the discriminator the Activity page uses too.
const RECIPIENT_SOURCE_SQL = sql<HealthSource>`case when ${campaignRecipients.campaignId} is not null then 'campaign' else 'automation' end`;

// One row per (message, address, event type) is what the email_events unique
// index guarantees, so this counts ADDRESSES that went wrong rather than
// messages. Exported because the Metrics page's transactional card has to count
// its bounces the same way this does, or the two cards on one screen disagree.
//
// The one row without an address is an ambiguous complaint: SES named several
// recipients of one message under one feedback report and cannot say which of
// them complained, so the webhook records it as a single row with a NULL email
// (services/ses-complaint.ts). Falling back to the row id counts each of those
// as exactly one REPORT. How many recipients a report stands for is the next
// constant's job.
export const TX_BAD_ADDRESS_COUNT_SQL = sql<number>`count(distinct (${emailEvents.transactionalEmailId} || ':' || coalesce(${emailEvents.email}, ${emailEvents.id})))`;

// How many RECIPIENTS the same rows stand for. Identical to the count above for
// every row that names an address. It differs for an ambiguous complaint (the
// NULL email row): that one report names several recipients of one message, and
// SES charges the shared sending account for every recipient it names. On
// 2026-12-20 a workspace packed up to 47 addresses into each API message; five
// reports named 188 recipients (four naming 46, 47, 47 and 47, plus one single
// complaint; AWS showed 182 at the time) and SES paused the whole platform,
// while Day3 counted 5 and never reached its own pause line.
// The reputation math has to use SES's number or it cannot pause ahead of SES.
//
// The names are counted textually out of the stored notification, for the same
// reason HARD_BOUNCE_ONLY_SQL matches text: payload_json is raw SNS text and a
// jsonb cast would throw on an unparseable row. `"emailAddress"` is a key of
// complainedRecipients only, and cannot occur inside a JSON string value, where
// the quotes would be escaped. Bounded by the message's own recipient count and
// floored at one, so a malformed payload still reads as one complaint.
//
// Needs transactional_emails joined, as every caller already does.
export const TX_BAD_RECIPIENT_COUNT_SQL = sql<number>`coalesce(sum(case when ${emailEvents.email} is not null then 1 else least(jsonb_array_length(${transactionalEmails.to}), greatest(1, (length(${emailEvents.payloadJson}) - length(replace(${emailEvents.payloadJson}, '"emailAddress"', ''))) / 14)) end), 0)`;

// Bounce events are recorded for soft bounces too (the SES webhook records
// first and gates only the status flip on Permanent/Undetermined), so the
// bounce type is filtered to match campaign semantics. `payload_json` is the raw
// SNS notification held as text; a `::jsonb` cast would throw on any row that is
// not parseable, so this matches the field textually instead — `bounceType`
// appears exactly once in a bounce notification. The POSIX character class
// avoids a backslash escape surviving the template literal.
export const HARD_BOUNCE_ONLY_SQL = sql`(${emailEvents.eventType} <> 'bounce' OR ${emailEvents.payloadJson} ~ '"bounceType"[[:space:]]*:[[:space:]]*"(Permanent|Undetermined)"')`;

// A bounce the RECEIVER attributed to the content rather than the address.
// Matched textually for the same reason as HARD_BOUNCE_ONLY_SQL: payload_json
// is raw SNS text and a `::jsonb` cast would throw on any unparseable row.
//
// Two shapes, because SES reports the same judgement two ways:
//   - bounceSubType "ContentRejected" — the explicit one;
//   - a General bounce whose diagnosticCode names spam or a DMARC policy
//     failure, which is how Bigpond ("suspected spam"), Free.fr ("spam
//     detected") and the Microsoft estate ("error evaluating DMARC policy")
//     report it.
// Deliberately NOT "every Transient bounce": a full mailbox or a greylist is a
// transient failure that says nothing about the sender, and counting those
// would put an honest list on the wrong side of the line.
export const SPAM_REJECTED_SQL = sql`(
  ${emailEvents.payloadJson} ~ '"bounceSubType"[[:space:]]*:[[:space:]]*"ContentRejected"'
  OR ${emailEvents.payloadJson} ~* 'diagnosticCode[^,]{0,200}(suspected spam|spam detected|message content rejected|DMARC policy|blocked using|listed in|spamhaus)'
)`;

export const pct = (rate: number, digits = 2): string => `${(rate * 100).toFixed(digits)}%`;

// How the complaint count reads in a pause reason. `complained` is recipients
// NAMED by spam reports, not people who complained: a report on a message with
// several recipients names all of them and cannot say which one pressed the
// button. When the two numbers differ, say both, so the text never claims more
// people complained than did. When every report named one recipient they are
// the same number and "N complaints" is simply true.
function complaintCountText(complained: number, reports: number): string {
  if (reports === complained) return `${complained} complaints`;
  return `${reports} spam ${reports === 1 ? "report" : "reports"} naming ${complained} recipients,`;
}

export async function computeAccountHealth(db: Db, accountId: string): Promise<AccountHealth> {
  // Only count emails SENT within the trailing window. `sent_at` is set on the
  // send and preserved through later delivered/bounced/complained transitions,
  // so this captures "of what we sent recently, how much went wrong" — the rate
  // SES actually reacts to. (ISO timestamps compare correctly against a tstz col.)
  const cutoff = new Date(Date.now() - HEALTH_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const rows = await db
    .select({
      source: RECIPIENT_SOURCE_SQL,
      status: campaignRecipients.status,
      count: sql<number>`count(*)`.as("count"),
    })
    .from(campaignRecipients)
    .where(
      and(
        eq(campaignRecipients.accountId, accountId),
        gte(campaignRecipients.sentAt, cutoff),
        inArray(campaignRecipients.status, [...ATTEMPTED_STATUSES]),
      ),
    )
    // Grouping by the producer as well as the status costs nothing here (same
    // index scan, one more grouping key) and is what lets this stay ONE query
    // on the send path while still feeding the Metrics page its breakdown.
    .groupBy(RECIPIENT_SOURCE_SQL, campaignRecipients.status);

  // Transactional (API) sends count toward the SAME reputation. They must:
  // AWS judges one bounce rate for the whole SES account, and the API is the
  // path that skips campaign review entirely — an account mailing a harvested
  // list through POST /v1/emails would otherwise never trip the auto-pause.
  //
  // An email carries up to 10 recipients (each its own provider message), so
  // the denominator weighs jsonb_array_length(to) rather than one row per
  // email. An email where some recipients could not be sent is still weighed
  // whole here, which errs toward a slightly lower rate on a rare case.
  const [txAttemptedRow] = await db
    .select({
      count: sql<number>`coalesce(sum(jsonb_array_length(${transactionalEmails.to})), 0)`.as(
        "count",
      ),
    })
    .from(transactionalEmails)
    .where(
      and(
        eq(transactionalEmails.accountId, accountId),
        gte(transactionalEmails.sentAt, cutoff),
        inArray(transactionalEmails.status, [...COUNTED_TX_STATUSES]),
      ),
    );

  // The NUMERATOR has to be counted per ADDRESS, not per message. A bounce or
  // complaint for any one recipient flips the whole message's status, so
  // grouping the recipient count by message status charged all 50 addresses of a
  // 50-recipient message for one dead mailbox — one such message read as a 100%
  // bounce rate on its own and paused the account. `email_events` already holds
  // exactly one row per (message, address, event type) — that is what its unique
  // index is for — so it is the honest source for "how many addresses actually
  // went wrong", and it makes transactional weigh the same as the per-recipient
  // campaign ledger.
  const txEventRows = await db
    .select({
      eventType: emailEvents.eventType,
      count: TX_BAD_ADDRESS_COUNT_SQL.as("count"),
      recipients: TX_BAD_RECIPIENT_COUNT_SQL.as("recipients"),
    })
    .from(emailEvents)
    .innerJoin(transactionalEmails, eq(emailEvents.transactionalEmailId, transactionalEmails.id))
    .where(
      and(
        eq(emailEvents.accountId, accountId),
        gte(transactionalEmails.sentAt, cutoff),
        inArray(transactionalEmails.status, [...COUNTED_TX_STATUSES]),
        inArray(emailEvents.eventType, ["bounce", "complaint"]),
        HARD_BOUNCE_ONLY_SQL,
      ),
    )
    .groupBy(emailEvents.eventType);

  // Spam rejections, account-wide and producer-agnostic.
  //
  // This reads email_events directly rather than joining a ledger, because a
  // content rejection is a SOFT bounce: it never flips campaign_recipients.status
  // or transactional_emails.status, so there is no ledger row to join to. The
  // events table is already one row per (message, address, event type) — that is
  // what its unique index guarantees — so count(*) here is a count of addresses
  // that were refused, directly comparable to the per-address numerators above.
  const [spamRejectedRow] = await db
    .select({ count: sql<number>`count(*)`.as("count") })
    .from(emailEvents)
    .where(
      and(
        eq(emailEvents.accountId, accountId),
        eq(emailEvents.eventType, "bounce"),
        gte(emailEvents.createdAt, cutoff),
        SPAM_REJECTED_SQL,
      ),
    );
  const spamRejected = Number(spamRejectedRow?.count ?? 0);

  // Campaigns the campaign-level rule already paused inside the window. Soft-
  // deleted campaigns still count: deleting the campaign is not a way to
  // un-happen the send.
  const [flaggedRow] = await db
    .select({ count: sql<number>`count(*)`.as("count") })
    .from(campaigns)
    .where(
      and(
        eq(campaigns.accountId, accountId),
        isNotNull(campaigns.reputationFlaggedAt),
        gte(campaigns.reputationFlaggedAt, cutoff),
      ),
    );
  const flaggedCampaigns = Number(flaggedRow?.count ?? 0);

  // Fold the three reads into one row per producer FIRST, then sum. Deriving the
  // totals from the split (rather than computing them separately) is what makes
  // the Metrics page's breakdown provably add up to the number that pauses the
  // account.
  const perSource = new Map<HealthSource, HealthSourceCounts>(
    HEALTH_SOURCES.map((source) => [source, { source, attempted: 0, bounced: 0, complained: 0 }]),
  );
  for (const r of rows) {
    const entry = perSource.get(r.source as HealthSource);
    if (!entry) continue;
    const n = Number(r.count);
    entry.attempted += n;
    if (r.status === "bounced") entry.bounced += n;
    if (r.status === "complained") entry.complained += n;
  }
  const api = perSource.get("api")!;
  api.attempted = Number(txAttemptedRow?.count ?? 0);
  // A ledger complaint is one report naming one recipient. Only an API
  // complaint can name several, so the report count starts from the ledger
  // totals and adds the API's event rows (one row per report).
  let complaintReports = [...perSource.values()].reduce((n, s) => n + s.complained, 0);
  for (const r of txEventRows) {
    if (r.eventType === "bounce") api.bounced = Number(r.count);
    if (r.eventType === "complaint") {
      api.complained = Number(r.recipients);
      complaintReports += Number(r.count);
    }
  }

  const bySource = [...perSource.values()];
  const bounced = bySource.reduce((n, s) => n + s.bounced, 0);
  const complained = bySource.reduce((n, s) => n + s.complained, 0);
  const attempted = bySource.reduce((n, s) => n + s.attempted, 0);

  const bounceRate = attempted > 0 ? bounced / attempted : 0;
  const complaintRate = attempted > 0 ? complained / attempted : 0;
  const spamRejectRate = attempted > 0 ? spamRejected / attempted : 0;

  let status: AccountHealth["status"] = "normal";
  let reason: string | undefined;
  let bounceTier: AccountHealth["status"] = "normal";
  let complaintTier: AccountHealth["status"] = "normal";

  if (attempted >= MIN_ATTEMPTED_FOR_ENFORCEMENT) {
    // Both halves, always: the rate says the proportion is bad, the count says
    // there is enough of it to believe the rate.
    const bounceWarning = bounceRate >= BOUNCE_RATE_WARNING && bounced >= MIN_BOUNCED_FOR_WARNING;
    const complaintWarning =
      complaintRate >= COMPLAINT_RATE_WARNING &&
      complained >= MIN_COMPLAINED_FOR_WARNING &&
      complaintReports >= MIN_COMPLAINT_REPORTS_FOR_WARNING;
    const spamRejectWarning =
      spamRejectRate >= SPAM_REJECT_RATE_WARNING && spamRejected >= MIN_SPAM_REJECTED_FOR_WARNING;
    const bouncePause = bounceRate >= BOUNCE_RATE_PAUSE && bounced >= MIN_BOUNCED_FOR_PAUSE;
    const complaintPause =
      complaintRate >= COMPLAINT_RATE_PAUSE &&
      complained >= MIN_COMPLAINED_FOR_PAUSE &&
      complaintReports >= MIN_COMPLAINT_REPORTS_FOR_PAUSE;
    bounceTier = bouncePause ? "paused" : bounceWarning ? "warning" : "normal";
    complaintTier = complaintPause ? "paused" : complaintWarning ? "warning" : "normal";
    const days = `${HEALTH_WINDOW_DAYS} days`;

    // Checked FIRST, ahead of the bounce and complaint rules. When mailbox
    // providers are rejecting a sender's content outright, that is a stronger
    // and much earlier statement than either of the other rates, and the reason
    // string should say so rather than reporting whichever number happened to
    // cross a line at the same moment.
    if (spamRejectRate >= SPAM_REJECT_RATE_PAUSE && spamRejected >= MIN_SPAM_REJECTED_FOR_PAUSE) {
      status = "paused";
      reason = `Mailbox providers rejected ${pct(spamRejectRate)} of this workspace's mail as spam (${spamRejected} of ${attempted} sent in ${days})`;
    } else if (bouncePause) {
      status = "paused";
      reason = `Bounce rate ${pct(bounceRate)} exceeded ${pct(BOUNCE_RATE_PAUSE, 0)} (${bounced} bounced of ${attempted} sent in ${days})`;
    } else if (complaintPause) {
      status = "paused";
      reason = `Complaint rate ${pct(complaintRate, 3)} exceeded ${pct(COMPLAINT_RATE_PAUSE, 1)} (${complaintCountText(complained, complaintReports)} of ${attempted} sent in ${days})`;
    } else if (
      flaggedCampaigns >= MIN_FLAGGED_CAMPAIGNS_FOR_PAUSE &&
      (bounceWarning || complaintWarning)
    ) {
      status = "paused";
      reason = bounceWarning
        ? `${flaggedCampaigns} campaigns were paused for bouncing in ${days} and the bounce rate is still ${pct(bounceRate)} (${bounced} bounced of ${attempted} sent)`
        : `${flaggedCampaigns} campaigns were paused for spam complaints in ${days} and the complaint rate is still ${pct(complaintRate, 3)} (${complaintCountText(complained, complaintReports)} of ${attempted} sent)`;
    } else if (bounceWarning || complaintWarning || spamRejectWarning) {
      // Warn early, pause late.
      status = "warning";
    }
  }

  return {
    attempted,
    bounced,
    complained,
    complaintReports,
    spamRejected,
    bounceRate,
    complaintRate,
    spamRejectRate,
    flaggedCampaigns,
    status,
    bounceTier,
    complaintTier,
    reason,
    bySource,
  };
}

// Pauses the account if its health thresholds are exceeded, and tells the
// account's admins when it warns or pauses. Returns the health.
export async function enforceAccountHealth(db: Db, accountId: string): Promise<AccountHealth> {
  const health = await computeAccountHealth(db, accountId);

  if (health.status === "warning") {
    // Sending continues; the admins hear about it once a week at most, and not
    // at all in the day after a campaign-level pause already told them the
    // same thing with more detail. Best-effort, never on the caller's path.
    try {
      const { notifyAccountThrottled, hasRecentNotification } = await import("./notifications");
      const account = await db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
      if (
        account &&
        account.riskStatus === "normal" &&
        !(await hasRecentNotification(db, accountId, "campaign_reputation_paused", 24))
      ) {
        await notifyAccountThrottled(db, account, accountWarningNotification(health), 24 * 7);
      }
    } catch (err) {
      console.error("[health] account-warning notification failed", err);
    }
    return health;
  }

  if (health.status === "paused") {
    // The `riskStatus = 'normal'` guard means RETURNING is non-empty only on the
    // actual normal→paused transition, not on the many later bounce/complaint
    // webhooks for an already-paused account — so we alert exactly once.
    const flipped = await db
      .update(accounts)
      .set({
        sendingEnabled: false,
        riskStatus: "paused",
        pausedReason: health.reason,
        updatedAt: nowIso(),
      })
      .where(and(eq(accounts.id, accountId), eq(accounts.riskStatus, "normal")))
      .returning({ id: accounts.id });

    if (flipped.length > 0) {
      // A reputation auto-pause is one of the highest-severity operational
      // events (it can precede an SES account-level suspension that affects every
      // tenant), so ship it to the error sink to page on-call — not just a log
      // line nobody reads. Best-effort; never block the webhook/send path.
      void logger.reportError(
        "account auto-paused for reputation (bounce/complaint rate)",
        new Error(health.reason ?? "reputation threshold exceeded"),
        {
          accountId,
          attempted: health.attempted,
          bounced: health.bounced,
          complained: health.complained,
          bounceRate: Number(health.bounceRate.toFixed(4)),
          complaintRate: Number(health.complaintRate.toFixed(5)),
          flaggedCampaigns: health.flaggedCampaigns,
          windowDays: HEALTH_WINDOW_DAYS,
        },
      );
      // Tell the tenant too — they're the only one who can fix their list, and
      // without this their in-flight campaign just stops with no explanation.
      // Best-effort and guarded by the exactly-once transition above. Imported
      // lazily to keep this module free of a static notifications dependency
      // (notifications imports the email factory).
      try {
        const { notifyAccount } = await import("./notifications");
        const account = await db.query.accounts.findFirst({
          where: eq(accounts.id, accountId),
        });
        if (account) await notifyAccount(db, account, accountPausedNotification(health));
      } catch (err) {
        console.error("[health] account-paused notification failed", err);
      }
    }
  }
  return health;
}

// ---------------------------------------------------------------------------
// Campaign-level pause
// ---------------------------------------------------------------------------

export type CampaignHealth = {
  total: number;
  attempted: number;
  bounced: number;
  complained: number;
  bounceRate: number;
  complaintRate: number;
  // False while too little of the campaign is out to say anything.
  judged: boolean;
  paused: boolean;
  reason?: string;
};

export function campaignMinAttempted(total: number): number {
  return Math.min(
    CAMPAIGN_MIN_ATTEMPTED_FOR_PAUSE,
    Math.max(1, Math.ceil(total * CAMPAIGN_MIN_ATTEMPTED_SHARE)),
  );
}

// Judges ONE in-flight campaign on its own numbers and pauses it if its
// bounce or complaint rate is at the warning line, once. Called from the SES
// webhook on every hard bounce / complaint for a campaign recipient. Returns
// null when there is nothing to judge (campaign gone, not sending, or already
// flagged), so the caller's hot path stays one cheap read in the common case.
export async function enforceCampaignHealth(
  db: Db,
  campaignId: string,
): Promise<CampaignHealth | null> {
  const campaign = await db.query.campaigns.findFirst({ where: eq(campaigns.id, campaignId) });
  if (!campaign || campaign.status !== "sending" || campaign.reputationFlaggedAt) return null;

  const rows = await db
    .select({ status: campaignRecipients.status, count: sql<number>`count(*)`.as("count") })
    .from(campaignRecipients)
    .where(eq(campaignRecipients.campaignId, campaign.id))
    .groupBy(campaignRecipients.status);

  let total = 0;
  let attempted = 0;
  let bounced = 0;
  let complained = 0;
  for (const r of rows) {
    const n = Number(r.count);
    total += n;
    if ((ATTEMPTED_STATUSES as readonly string[]).includes(r.status)) attempted += n;
    if (r.status === "bounced") bounced += n;
    if (r.status === "complained") complained += n;
  }
  const bounceRate = attempted > 0 ? bounced / attempted : 0;
  const complaintRate = attempted > 0 ? complained / attempted : 0;
  const health: CampaignHealth = {
    total,
    attempted,
    bounced,
    complained,
    bounceRate,
    complaintRate,
    judged: attempted >= campaignMinAttempted(total),
    paused: false,
  };
  if (!health.judged) return health;

  let reason: string | undefined;
  if (bounceRate >= BOUNCE_RATE_WARNING && bounced >= CAMPAIGN_MIN_BOUNCED_FOR_PAUSE) {
    reason = `Bounce rate ${pct(bounceRate)} exceeded ${pct(BOUNCE_RATE_WARNING, 0)} (${bounced} bounced of ${attempted} sent so far)`;
  } else if (
    complaintRate >= COMPLAINT_RATE_WARNING &&
    complained >= CAMPAIGN_MIN_COMPLAINED_FOR_PAUSE
  ) {
    reason = `Complaint rate ${pct(complaintRate, 3)} exceeded ${pct(COMPLAINT_RATE_WARNING, 1)} (${complained} complaints of ${attempted} sent so far)`;
  }
  if (!reason) return health;

  // The status guard claims the sending→paused transition exactly once even
  // under concurrent webhooks; the flag is written in the same statement so a
  // resume can never re-arm this campaign.
  const now = nowIso();
  const claimed = await db
    .update(campaigns)
    .set({
      status: "paused",
      pausedCode: "reputation",
      pausedReason: reason,
      reputationFlaggedAt: now,
      updatedAt: now,
    })
    .where(and(eq(campaigns.id, campaign.id), eq(campaigns.status, "sending")))
    .returning({ id: campaigns.id });
  if (claimed.length === 0) return health;

  health.paused = true;
  health.reason = reason;
  logger.warn("campaign auto-paused for its own bounce/complaint rate", {
    campaignId: campaign.id,
    accountId: campaign.accountId,
    attempted,
    bounced,
    complained,
  });
  try {
    const { notifyAccount } = await import("./notifications");
    const account = await db.query.accounts.findFirst({
      where: eq(accounts.id, campaign.accountId),
    });
    if (account) await notifyAccount(db, account, campaignPausedNotification(campaign, health));
  } catch (err) {
    console.error("[health] campaign-paused notification failed", err);
  }
  return health;
}

// ---------------------------------------------------------------------------
// What the admins are told, and why
// ---------------------------------------------------------------------------
//
// Every one of these says three things: what happened (the numbers), why it
// matters (what inbox providers and SES do with that number), and what to do
// next. A bare "bounce rate exceeded 5%" reads as an accusation; the customer
// whose two-year-old list just bounced needs to hear that dead mailboxes are
// normal, that the bad addresses are already gone, and how to get back to
// sending. Kept next to the rule so the text and the thresholds move together.

//
// The voice is the owner's own (mrr/outreach/SUPPORT-VOICE.md): assume an
// honest mistake, explain with their numbers and what it does to THEIR
// domain, present the pause as protection, and offer a person. The earlier
// texts were accurate and read like a compliance desk; a customer called
// that out, rightly.

const WHY_BOUNCES =
  "A hard bounce means the mailbox no longer exists. Gmail, Outlook and the other inbox providers watch this number closely: above 5% they start sending everything from your domain to spam, not just this campaign.";
const WHY_COMPLAINTS =
  'A complaint is someone pressing "report spam". Inbox providers take it more seriously than anything else: above 0.1% they start sending everything from your domain to spam, even your important emails.';
const ALREADY_SUPPRESSED =
  "The good news: every address that bounced or complained has already been removed from your audience, so it will never be mailed again.";
const HOW_TO_FIX =
  "What helps most: remove contacts who have not opened anything in a year, only mail people who signed up to hear from you, and turn on double opt-in for your signup forms.";
// These texts speak as "I", so they are signed by a person, not "Day3".
const PERSONAL_FROM_NAME = "Morten from Day3";
const HELP =
  "This happens to honest senders too, often with an older list. If you are not sure what to do, just reply and I will help.";

export function campaignPausedNotification(
  campaign: Pick<Campaign, "id" | "name">,
  health: CampaignHealth,
) {
  const overBounces =
    health.bounceRate >= BOUNCE_RATE_WARNING && health.bounced >= CAMPAIGN_MIN_BOUNCED_FOR_PAUSE;
  const byComplaints = !overBounces;
  const what = byComplaints
    ? `${health.complained} of the first ${health.attempted} recipients marked "${campaign.name}" as spam (${pct(health.complaintRate, 2)}).`
    : `${health.bounced} of the first ${health.attempted} emails from "${campaign.name}" hard-bounced (${pct(health.bounceRate)}).`;
  const why = byComplaints ? WHY_COMPLAINTS : WHY_BOUNCES;
  const next = byComplaints
    ? "Before you resume, take a look at who this went to and whether they asked for it. A complaint rate this high usually means some of the list never signed up, or the email is not what people expected."
    : "You can resume the send safely. Before you do, take a look at where this list came from: a rate this high usually means it is old, and the rest of it will bounce at about the same rate.";
  return {
    kind: "campaign_reputation_paused" as const,
    title: byComplaints
      ? `"${campaign.name}" is paused: too many spam complaints`
      : `"${campaign.name}" is paused: too many addresses are bouncing`,
    body: `${what} ${why} I paused this one campaign to protect your domain, so the rest of the list does not make it worse. ${ALREADY_SUPPRESSED} ${next} ${HELP}`,
    ctaHref: `/campaigns/${campaign.id}`,
    ctaLabel: "Review and resume",
    fromName: PERSONAL_FROM_NAME,
  };
}

export function accountWarningNotification(health: AccountHealth) {
  const days = `${HEALTH_WINDOW_DAYS} days`;
  const parts: string[] = [];
  if (health.bounceRate >= BOUNCE_RATE_WARNING && health.bounced >= MIN_BOUNCED_FOR_WARNING) {
    parts.push(
      `${health.bounced} of the ${health.attempted} emails your workspace sent in the last ${days} hard-bounced (${pct(health.bounceRate)}).`,
    );
  }
  if (
    health.complaintRate >= COMPLAINT_RATE_WARNING &&
    health.complained >= MIN_COMPLAINED_FOR_WARNING &&
    health.complaintReports >= MIN_COMPLAINT_REPORTS_FOR_WARNING
  ) {
    // `complained` is recipients named by reports. A report on an email sent
    // to several people names all of them, so only claim "N people marked it
    // as spam" when every report named exactly one.
    parts.push(
      health.complaintReports === health.complained
        ? `${health.complained} of the ${health.attempted} recipients you mailed in the last ${days} marked it as spam (${pct(health.complaintRate, 2)}).`
        : `${health.complaintReports} spam reports came in for the ${health.attempted} emails your workspace sent in the last ${days}. Together they cover ${health.complained} recipients (${pct(health.complaintRate, 2)}), because a report on an email sent to several people counts against everyone it was sent to.`,
    );
  }
  if (
    health.spamRejectRate >= SPAM_REJECT_RATE_WARNING &&
    health.spamRejected >= MIN_SPAM_REJECTED_FOR_WARNING
  ) {
    parts.push(
      `Mailbox providers refused ${health.spamRejected} of the ${health.attempted} emails your workspace sent in the last ${days} as spam (${pct(health.spamRejectRate)}).`,
    );
  }
  const why = `Email services are strict about this. Above ${pct(BOUNCE_RATE_WARNING, 0)} bounces or ${pct(COMPLAINT_RATE_WARNING, 1)} complaints, inbox providers start treating your domain as a spammer, and at ${pct(BOUNCE_RATE_PAUSE, 0)} or ${pct(COMPLAINT_RATE_PAUSE, 1)} Day3 pauses sending before your domain gets marked for good.`;
  return {
    kind: "account_health_warning" as const,
    title: "A heads-up about your sending reputation",
    body: `${parts.join(" ")} Nothing is paused and you are still sending. I am telling you now so you can fix it while it is easy. ${why} ${HOW_TO_FIX} ${HELP}`,
    ctaHref: "/metrics",
    ctaLabel: "See your reputation",
    fromName: PERSONAL_FROM_NAME,
  };
}

export function accountPausedNotification(health: AccountHealth) {
  const what = health.reason ?? "Bounce or complaint rates exceeded the safe threshold";
  return {
    kind: "account_paused" as const,
    title: "Sending is paused for your workspace",
    body: `${what}. I paused sending for your workspace, and I want to be clear that this is to protect you, not to punish you. Numbers like these get a domain marked as spam by the inbox providers, and then all of your mail lands in spam, even the important emails. Nothing you sent is lost, and every address that bounced or complained has already been removed from your audience. ${HOW_TO_FIX} Then reply to this email and we will get you sending again together. Mistakes with lists happen, and I would much rather help you fix it than lose you.`,
    ctaHref: "/audiences",
    ctaLabel: "Review your audience",
    fromName: PERSONAL_FROM_NAME,
  };
}
