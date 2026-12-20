import { and, eq, gte } from "drizzle-orm";
import type { Db } from "../../db/client";
import {
  accounts,
  forms,
  jobLogs,
  sendingDomains,
  subscribers,
  type Account,
  type Subscriber,
} from "../../db/schema";
import { logJob } from "../../lib/job-log";
import { formsBaseUrl } from "../../lib/public-url";
import type { EmailProvider } from "../../email/provider";
import { signFormConfirmToken } from "../../services/form-token";
import { renderFormConfirmationEmail } from "../../services/render-form";
import { notifyAccountThrottled } from "../../services/notifications";
import { releaseReservation, reserveQuota } from "../../services/quota";
import {
  accountSandboxMode,
  orgMemberEmails,
  SANDBOX_MONTHLY_ALLOWANCE,
} from "../../services/sandbox";
import { canonicalizeEmail } from "../../lib/csv";
import {
  SENDING_APPROVAL_PATH,
  approvalStage,
  canSendToStrangers,
} from "../../lib/sending-approval";

// Prefix of the error thrown when the provider refused the send before
// sending anything (rate_limited or transient: throttle, daily quota, account
// suspension, connection never made). The job's last error is what lands on
// its dead-letter row in job_logs, and sweepFormConfirmations (queue/cron.ts)
// re-enqueues only dead letters that start with this text. A terminal
// `failed` result is ambiguous (the mail may have left), so it keeps the
// other wording and is never picked up by the sweep.
export const FORM_CONFIRMATION_HELD = "form confirmation held (provider refused before sending)";

export type SendFormConfirmationDeps = {
  db: Db;
  emailProvider: EmailProvider;
  // Same HMAC secret used for unsubscribe links (UNSUBSCRIBE_SECRET).
  confirmSecret: string;
};

// Sends the double opt-in confirmation email for a public-form signup. ID-only
// message: we re-read the subscriber/form/account here (Postgres is the source
// of truth) and sign the confirm token. Idempotent and retry-safe:
//   - Only acts on a row still in `pending` — a redelivered/duplicate job after
//     the subscriber already confirmed is a no-op (logged skipped).
//   - A transient provider error THROWS so BullMQ retries; a missing verified
//     sending domain is logged skipped (retrying can't help until the operator
//     verifies a domain — the form UI gates against this case up front).
//
// This is a REAL SES send to an address the account does not control, so it
// carries the same gates as every other send path and reserves on the same
// ledger (hard rule 5). It used to carry none of them, which let a free org
// mail the whole internet, unmetered, on the shared SES reputation. Free orgs
// still confirm real signups — a form that silently stops working is a broken
// product — but they draw on SANDBOX_MONTHLY_ALLOWANCE via reserveQuota's
// limitOverride, exactly as their campaigns and transactional sends do. One
// meter, not two.
//
// Every refusal leaves the subscriber `pending` and notifies the account: the
// visitor was already told to check their inbox, so an unsent confirmation is a
// real person stranded, and the owner is the only one who can unstick it.
export async function sendFormConfirmation(
  message: { subscriberId: string; accountId: string },
  deps: SendFormConfirmationDeps,
): Promise<void> {
  const { db } = deps;

  const subscriber = await db.query.subscribers.findFirst({
    where: and(
      eq(subscribers.id, message.subscriberId),
      eq(subscribers.accountId, message.accountId),
    ),
  });
  if (!subscriber) {
    await logJob(db, {
      jobType: "send_form_confirmation",
      entityType: "subscriber",
      entityId: message.subscriberId,
      status: "skipped",
      error: "subscriber not found",
    });
    return;
  }
  if (subscriber.status !== "pending") {
    // Already confirmed (or opted out) since enqueue — nothing to send.
    await logJob(db, {
      jobType: "send_form_confirmation",
      entityType: "subscriber",
      entityId: subscriber.id,
      status: "skipped",
      error: `status is ${subscriber.status}`,
    });
    return;
  }
  if (await confirmationAlreadySent(db, subscriber)) {
    // A second job for the same claim (BullMQ redelivery, or a sweep
    // re-enqueue that overlapped a slow job). One claim is one email.
    await logJob(db, {
      jobType: "send_form_confirmation",
      entityType: "subscriber",
      entityId: subscriber.id,
      status: "skipped",
      error: "confirmation already sent for this claim",
    });
    return;
  }

  const [form, account] = await Promise.all([
    subscriber.formId
      ? db.query.forms.findFirst({ where: eq(forms.id, subscriber.formId) })
      : Promise.resolve(undefined),
    db.query.accounts.findFirst({ where: eq(accounts.id, message.accountId) }),
  ]);
  if (!form || !account) {
    await logJob(db, {
      jobType: "send_form_confirmation",
      entityType: "subscriber",
      entityId: subscriber.id,
      status: "skipped",
      error: !form ? "form not found" : "account not found",
    });
    return;
  }

  // Everything that makes the account unable to send at all. A sandbox (free)
  // org has sendingEnabled false by design, so that one check is skipped for
  // them — risk and subscription still apply, and a risk-paused account is
  // precisely the one that must not keep mailing strangers from a form.
  const sandbox = accountSandboxMode(account);
  const blocked = sendBlockedReason(account, sandbox);
  if (blocked) {
    await refuse(db, account, subscriber.id, blocked.code, blocked.notice);
    return;
  }

  // Manual approval (lib/sending-approval.ts). A confirmation goes to whoever
  // typed an address into a public form, which is a stranger by definition, so
  // an account no person has approved yet does not send it, on any plan
  // (the free tier included: its confirmations reach real visitors too). The
  // org's own members are exempt, so the form can still be tried end to end
  // while the request is in review. The signup itself is kept as `pending`.
  if (!canSendToStrangers(account)) {
    const members = await orgMemberEmails(db, account.id);
    if (!members.has(canonicalizeEmail(subscriber.email))) {
      await refuse(db, account, subscriber.id, "account not approved to send", {
        title: "Signup confirmations are waiting for your sending approval",
        body:
          approvalStage(account) === "not_requested"
            ? "Someone signed up through your form, but I haven't approved this workspace for sending yet, so their confirmation email wasn't sent. Tell me what you'll use Day3 for and I'll take a look, usually within a day. The signup is saved."
            : approvalStage(account) === "in_review"
              ? "Someone signed up through your form while your request to send is still with me, so their confirmation email wasn't sent. The signup is saved, and I usually answer within a day."
              : "Someone signed up through your form, but this workspace isn't approved for sending, so their confirmation email wasn't sent. The signup is saved.",
        ctaHref: SENDING_APPROVAL_PATH,
        ctaLabel: approvalStage(account) === "not_requested" ? "Tell me about your sending" : "See your request",
      });
      return;
    }
  }

  // Confirmation must come from a verified sending identity, or SES rejects it.
  const domains = await db
    .select()
    .from(sendingDomains)
    .where(eq(sendingDomains.accountId, account.id));
  const domain = domains.find(
    (d) => d.fromEmail && (d.verificationStatus === "verified" || d.adminOverrideVerified),
  );
  if (!domain?.fromEmail) {
    await refuse(db, account, subscriber.id, "no verified sending domain", {
      title: "Signup confirmations aren't being delivered",
      body: "Someone signed up through your form, but Day3 has no verified sending domain to send their confirmation email from — so they're stuck unconfirmed and won't receive your campaigns. Verify a sending domain to start confirming signups.",
      ctaHref: "/sending",
      ctaLabel: "Verify a domain",
    });
    return;
  }

  // Reserve one unit on the shared monthly counter before the send, against the
  // sandbox allowance for free orgs (same counter, different ceiling — exactly
  // what send-batch and POST /v1/emails do). Reserved before rather than after
  // so a crash over-counts by one instead of leaking a free send: the safe side
  // of an abuse boundary.
  const granted = await reserveQuota(
    db,
    account.id,
    1,
    sandbox ? SANDBOX_MONTHLY_ALLOWANCE : undefined,
  );
  if (granted <= 0) {
    await refuse(
      db,
      account,
      subscriber.id,
      "monthly email allowance exhausted",
      sandbox
        ? {
            title: "Your free sending allowance is used up",
            body: `Someone signed up through your form, but your free plan's ${SANDBOX_MONTHLY_ALLOWANCE} emails for this month are spent, so their confirmation email couldn't be sent and they're stuck unconfirmed. Upgrade to keep confirming signups.`,
            ctaHref: "/billing",
            ctaLabel: "Upgrade your plan",
          }
        : {
            title: "Signup confirmations have stopped — monthly limit reached",
            body: "Someone signed up through your form, but you've reached your plan's monthly email limit, so their confirmation email couldn't be sent and they're stuck unconfirmed. Upgrade to keep confirming signups.",
            ctaHref: "/billing",
            ctaLabel: "Upgrade your plan",
          },
    );
    return;
  }

  const token = await signFormConfirmToken(
    {
      accountId: account.id,
      subscriberId: subscriber.id,
      formId: form.id,
      email: subscriber.email,
    },
    deps.confirmSecret,
  );
  const confirmUrl = `${formsBaseUrl()}/api/public/forms/confirm?token=${encodeURIComponent(token)}`;

  const rendered = renderFormConfirmationEmail({
    companyName: account.name,
    formName: form.name,
    confirmUrl,
    accentColor: form.accentColor,
  });

  const result = await deps.emailProvider.send({
    accountId: account.id,
    fromEmail: domain.fromEmail,
    fromName: domain.fromName ?? account.name,
    toEmail: subscriber.email,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    headers: {
      "X-Account-ID": account.id,
      "X-Form-ID": form.id,
    },
  });

  if (result.status !== "sent") {
    // Nothing left the building, so give the reservation back before throwing —
    // the BullMQ retry reserves again, and without this a flapping provider
    // would burn a month's allowance on one signup.
    await releaseReservation(db, account.id, 1);
    // Transient (or sender-not-verified) failure → throw so BullMQ retries.
    // A provably unsent result carries the held prefix, so that once the
    // retries exhaust the sweep knows this confirmation is safe to send again.
    const reason = result.error ?? result.status;
    if (result.status === "rate_limited" || result.status === "transient") {
      throw new Error(`${FORM_CONFIRMATION_HELD}: ${reason}`);
    }
    throw new Error(`form confirmation send failed: ${reason}`);
  }

  await logJob(db, {
    jobType: "send_form_confirmation",
    entityType: "subscriber",
    entityId: subscriber.id,
    status: "completed",
    payload: { formId: form.id, messageId: result.messageId },
  });
}

// True when a confirmation has already gone out for the subscriber's current
// claim. Every job is enqueued behind a claim that stamps
// `confirmation_sent_at` (claimConfirmationSend for a signup or resubmit,
// sweepFormConfirmations for a retry after a provider hold), and a successful
// send writes a `completed` job log. A completed log at or after the stamp
// therefore means this claim has had its email. The log is best effort: when
// it is missing this returns false and the job sends, which is what happened
// before this check existed.
async function confirmationAlreadySent(db: Db, subscriber: Subscriber): Promise<boolean> {
  if (!subscriber.confirmationSentAt) return false;
  const sent = await db
    .select({ id: jobLogs.id })
    .from(jobLogs)
    .where(
      and(
        eq(jobLogs.jobType, "send_form_confirmation"),
        eq(jobLogs.entityId, subscriber.id),
        eq(jobLogs.status, "completed"),
        gte(jobLogs.createdAt, subscriber.confirmationSentAt),
      ),
    )
    .limit(1);
  return sent.length > 0;
}

// Why this account may not send right now, or null when it may. Mirrors
// automation-engine's accountHoldReason — the same rule, phrased for a
// stranger's signup rather than an enrollment, because the person waiting is
// not the customer and the customer is the only one who can fix it.
function sendBlockedReason(
  account: Account,
  sandbox: boolean,
): { code: string; notice: FormConfirmationNotice } | null {
  if (account.subscriptionStatus !== "active") {
    return {
      code: `subscription is ${account.subscriptionStatus}`,
      notice: {
        title: "Signup confirmations have stopped — billing needs attention",
        body: "Someone signed up through your form, but your subscription isn't active, so Day3 couldn't send their confirmation email and they're stuck unconfirmed. Update your billing details to start confirming signups again.",
        ctaHref: "/billing",
        ctaLabel: "Fix billing",
      },
    };
  }
  if (account.riskStatus === "paused") {
    return {
      code: "account paused for reputation",
      notice: {
        title: "Signup confirmations have stopped — sending is paused",
        body: "Your account's sending is paused while we review its bounce and complaint rates, so confirmation emails for new signups aren't going out. New signups are still being captured and will need confirming once sending resumes. Contact support to resolve the review.",
        ctaHref: "/settings",
        ctaLabel: "Contact support",
      },
    };
  }
  if (!sandbox && !account.sendingEnabled) {
    return {
      code: "sending disabled",
      notice: {
        title: "Signup confirmations have stopped — sending is disabled",
        body: "Someone signed up through your form, but sending is turned off for your account, so their confirmation email couldn't be sent and they're stuck unconfirmed.",
        ctaHref: "/settings",
        ctaLabel: "Open settings",
      },
    };
  }
  return null;
}

type FormConfirmationNotice = {
  title: string;
  body: string;
  ctaHref: string;
  ctaLabel: string;
};

// Record a confirmation that will not be sent, and tell the account once a day.
// Deliberately NOT a throw: retrying cannot help with any of these reasons, and
// a dead-lettered job would hide the problem from the one person who can fix
// it. The subscriber stays `pending`, so nothing is mailed to them by mistake.
async function refuse(
  db: Db,
  account: Account,
  subscriberId: string,
  code: string,
  notice: FormConfirmationNotice,
): Promise<void> {
  await logJob(db, {
    jobType: "send_form_confirmation",
    entityType: "subscriber",
    entityId: subscriberId,
    status: "skipped",
    error: code,
  });
  await notifyAccountThrottled(db, account, { kind: "form_confirmation_blocked", ...notice }, 24);
}
