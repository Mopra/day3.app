import { and, asc, desc, eq, inArray, isNotNull, ne, or } from "drizzle-orm";
import type { Db } from "../db/client";
import { accountUsers, accounts, type Account } from "../db/schema";
import { HttpError } from "../api/http";
import { emailProviderFromEnv } from "../email/factory";
import type { EmailProvider } from "../email/provider";
import { logAdminAction } from "../lib/admin-audit";
import { nowIso } from "../lib/ids";
import { logger } from "../lib/logger";
import { planLabel } from "../lib/plans-catalog";
import {
  SENDING_APPROVAL_PATH,
  approvalStage,
  type ApprovalRequestInput,
  type ApprovalStage,
  type SendingApprovalStatus,
} from "../lib/sending-approval";
import { notifyAccount } from "./notifications";

// Manual sending approval: the reads and writes.
//
// The rule itself ("may this account mail a stranger?") is the pure function in
// lib/sending-approval.ts, and the send gates call that directly. This module
// is everything that touches the database for the feature, split the usual way:
//
//   commands  requestSendingApproval, decideSendingApproval   (change data)
//   queries   listApprovalQueue                               (only read)
//
// with the row access both share kept in the small data section below. Session
// routes and admin routes are thin callers; nothing here trusts a client id.

const APP_URL = (process.env.APP_URL ?? "http://localhost:3000").replace(/\/$/, "");
// Where requests are announced: the same inbox the in-app Help widget writes
// to (app/api/support/route.ts), which is the one the operator reads.
const OPERATOR_INBOX = process.env.SUPPORT_EMAIL ?? "connect@day3.app";
const OPERATOR_FROM = process.env.SUPPORT_FROM_EMAIL ?? OPERATOR_INBOX;
// Signed the way the pause notices are, so the voice has a person behind it.
const FOUNDER_FROM_NAME = "Morten from Day3";

/* ─────────────────────────────── data access ─────────────────────────────── */

async function loadAccount(db: Db, accountId: string): Promise<Account | undefined> {
  return db.query.accounts.findFirst({ where: eq(accounts.id, accountId) });
}

// The address to show as the account's owner and to reply to: its earliest
// admin, falling back to its earliest member. From the local roster, no Clerk
// call.
async function ownerEmails(db: Db, accountIds: string[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  if (accountIds.length === 0) return owners;
  const fallback = new Map<string, string>();
  // Chunked: Postgres allows 65535 bound parameters per statement.
  for (let i = 0; i < accountIds.length; i += 5000) {
    const rows = await db
      .select({
        accountId: accountUsers.accountId,
        email: accountUsers.email,
        role: accountUsers.role,
      })
      .from(accountUsers)
      .where(inArray(accountUsers.accountId, accountIds.slice(i, i + 5000)))
      .orderBy(asc(accountUsers.createdAt));
    for (const row of rows) {
      if (!row.email) continue;
      if (row.role === "admin" && !owners.has(row.accountId)) owners.set(row.accountId, row.email);
      if (!fallback.has(row.accountId)) fallback.set(row.accountId, row.email);
    }
  }
  for (const [accountId, email] of fallback) {
    if (!owners.has(accountId)) owners.set(accountId, email);
  }
  return owners;
}

/* ───────────────────────────────── queries ───────────────────────────────── */

export type ApprovalQueueRow = {
  accountId: string;
  name: string;
  plan: string;
  stage: ApprovalStage;
  status: SendingApprovalStatus;
  ownerEmail: string | null;
  useCase: string | null;
  website: string | null;
  contactSource: string | null;
  signedUpAt: string;
  requestedAt: string | null;
  decidedAt: string | null;
  riskStatus: string;
};

// The admin queue: every account that is not approved, plus every account that
// ever filed a request (so a decision can be looked up and reversed). Accounts
// grandfathered by migration 0046 never filed one and are left out, which keeps
// this the list of accounts somebody actually has to look at. Deliberately
// cross-tenant: admin routes are the one exception to account scoping.
export async function listApprovalQueue(db: Db): Promise<ApprovalQueueRow[]> {
  const rows = await db
    .select()
    .from(accounts)
    .where(
      or(ne(accounts.sendingApprovalStatus, "approved"), isNotNull(accounts.approvalRequestedAt)),
    )
    .orderBy(desc(accounts.createdAt));
  const owners = await ownerEmails(
    db,
    rows.map((r) => r.id),
  );
  return rows.map((account) => ({
    accountId: account.id,
    name: account.name,
    plan: account.plan,
    stage: approvalStage(account),
    status: account.sendingApprovalStatus,
    ownerEmail: owners.get(account.id) ?? null,
    useCase: account.approvalUseCase,
    website: account.approvalWebsite,
    contactSource: account.approvalContactSource,
    signedUpAt: account.createdAt,
    requestedAt: account.approvalRequestedAt,
    decidedAt: account.approvalDecidedAt,
    riskStatus: account.riskStatus,
  }));
}

/* ───────────────────────────────── commands ──────────────────────────────── */

// The customer files (or, while still waiting, rewrites) their request. Stores
// the answers and the time on the account and tells the operator. Only a
// `pending` account can file: an approved one has nothing to ask for, and a
// declined one is a conversation with a person, not a form to resubmit.
export async function requestSendingApproval(
  db: Db,
  account: Account,
  input: ApprovalRequestInput,
  deps: { emailProvider?: EmailProvider } = {},
): Promise<void> {
  const now = nowIso();
  // The status condition is in the write, so a request racing a decision
  // cannot overwrite the answers the decision was made on.
  const updated = await db
    .update(accounts)
    .set({
      approvalUseCase: input.useCase,
      approvalContactSource: input.contactSource,
      approvalWebsite: input.website,
      approvalRequestedAt: now,
      updatedAt: now,
    })
    .where(and(eq(accounts.id, account.id), eq(accounts.sendingApprovalStatus, "pending")))
    .returning();
  const saved = updated[0];
  if (!saved) {
    const current = await loadAccount(db, account.id);
    throw new HttpError(
      409,
      current?.sendingApprovalStatus === "approved"
        ? "This workspace is already approved to send."
        : "This request has already been decided. Write to me at connect@day3.app and we will sort it out.",
    );
  }
  await notifyOperatorOfRequest(db, saved, {
    resubmitted: !!account.approvalRequestedAt,
    emailProvider: deps.emailProvider,
  });
}

export type ApprovalDecision = Extract<SendingApprovalStatus, "approved" | "declined">;

// An operator approves or declines an account. Works from any state, so a
// decision can be reversed and an account can be approved without a request
// (a customer the operator already knows). Audited with logAdminAction, and
// the customer is told (in-app row plus email) only when the status actually
// changed, so a double click never notifies twice.
export async function decideSendingApproval(
  db: Db,
  accountId: string,
  decision: ApprovalDecision,
  actor: { email: string; userId: string },
): Promise<void> {
  const before = await loadAccount(db, accountId);
  if (!before) throw new HttpError(404, "Not found");

  const now = nowIso();
  const changed = await db
    .update(accounts)
    .set({ sendingApprovalStatus: decision, approvalDecidedAt: now, updatedAt: now })
    .where(and(eq(accounts.id, accountId), ne(accounts.sendingApprovalStatus, decision)))
    .returning();
  const after = changed[0];
  if (!after) return;

  await logAdminAction(db, {
    action: decision === "approved" ? "account.approve_sending" : "account.decline_sending",
    actorEmail: actor.email,
    actorUserId: actor.userId,
    targetType: "account",
    targetId: accountId,
    details: { from: before.sendingApprovalStatus, to: decision },
  });

  await notifyAccount(db, after, decisionNotification(decision));
}

/* ─────────────────────────────── notifications ───────────────────────────── */

function decisionNotification(decision: ApprovalDecision): Parameters<typeof notifyAccount>[2] {
  if (decision === "approved") {
    return {
      kind: "sending_approved",
      title: "You're approved to send",
      body: "Thanks for telling me about your plans. I've approved your workspace, so you can now send to your subscribers. If anything is unclear along the way, just reply to this email.",
      ctaHref: "/dashboard",
      ctaLabel: "Open Day3",
      fromName: FOUNDER_FROM_NAME,
    };
  }
  return {
    kind: "sending_declined",
    title: "About your request to send with Day3",
    body: "Thanks for telling me about your plans. I read your request, and I'm not able to approve this workspace for sending. I'm careful here because every customer shares the same sending reputation. If I've misunderstood what you do, reply to this email and tell me more. I read every reply.",
    ctaHref: SENDING_APPROVAL_PATH,
    ctaLabel: "See your request",
    fromName: FOUNDER_FROM_NAME,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Tell the operator a request is waiting. Best effort and never throws: the
// answers are already saved and show in the admin queue either way, so a mail
// problem must not fail the customer's submit. A failure goes to the error
// sink, which is what pages on-call.
async function notifyOperatorOfRequest(
  db: Db,
  account: Account,
  opts: { resubmitted: boolean; emailProvider?: EmailProvider },
): Promise<void> {
  try {
    const owner = (await ownerEmails(db, [account.id])).get(account.id) ?? null;
    const queueUrl = `${APP_URL}/admin/approvals`;
    const fields: [string, string][] = [
      ["Workspace", `${account.name} (${account.id})`],
      ["Owner", owner ?? "unknown"],
      ["Plan", planLabel(account.plan)],
      ["Signed up", account.createdAt],
      ["Website", account.approvalWebsite ?? "not given"],
      ["What they'll send", account.approvalUseCase ?? ""],
      ["Where contacts come from", account.approvalContactSource ?? ""],
    ];
    const html =
      fields
        .map(
          ([label, value]) =>
            `<p style="white-space:pre-wrap"><strong>${escapeHtml(label)}:</strong> ${escapeHtml(value)}</p>`,
        )
        .join("") + `<p><a href="${escapeHtml(queueUrl)}">Open the approval queue</a></p>`;
    const text =
      fields.map(([label, value]) => `${label}: ${value}`).join("\n") +
      `\n\nApproval queue: ${queueUrl}\n`;

    const provider = opts.emailProvider ?? emailProviderFromEnv();
    const result = await provider.send({
      accountId: account.id,
      fromEmail: OPERATOR_FROM,
      fromName: "Day3 approvals",
      replyTo: owner ?? undefined,
      toEmail: OPERATOR_INBOX,
      subject: `${opts.resubmitted ? "Updated sending request" : "Sending request"}: ${account.name}`,
      html,
      text,
    });
    if (result.status !== "sent") {
      throw new Error(result.error ?? `provider returned ${result.status}`);
    }
  } catch (err) {
    void logger.reportError("sending approval request could not be announced to the operator", err, {
      accountId: account.id,
    });
  }
}
