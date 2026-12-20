// Manual sending approval: the rule and its vocabulary.
//
// On 2026-12-20 a four-day-old paid account spammed through the transactional
// API and got the whole SES account paused. Since then every new account is
// reviewed by a person before it may put mail in a stranger's inbox. Paying
// does not approve an account, and nothing automatic does either.
//
// This file is the pure half: plain functions and constants, no database, no
// framework, safe to import from client components. Reads and writes live in
// services/sending-approval.ts; the gates that call `approvalBlocksSend` are
// listed in docs/sending-approval.md.

export const SENDING_APPROVAL_STATUSES = ["pending", "approved", "declined"] as const;
export type SendingApprovalStatus = (typeof SENDING_APPROVAL_STATUSES)[number];

/** The machine code every refusal carries, on both front doors. */
export const SENDING_NOT_APPROVED_CODE = "sending_not_approved";

/** In-app page with the request form and its status. */
export const SENDING_APPROVAL_PATH = "/approval";

/** What the rule needs to know about an account. */
export type ApprovalAccount = {
  sendingApprovalStatus: string;
  approvalRequestedAt?: string | null;
};

// THE rule: may this account put mail in a stranger's inbox? Only an explicit
// `approved` says yes, so an unknown or missing value fails closed.
export function canSendToStrangers(account: Pick<ApprovalAccount, "sendingApprovalStatus">): boolean {
  return account.sendingApprovalStatus === "approved";
}

// Whether the approval gate refuses a send. A sandbox send (the org's own
// members only, on the shared allowance, see services/sandbox.ts) never needs
// approval: it cannot reach a stranger, and it is how people try the product
// while they wait. Callers that name their own recipients (test sends) pass
// `sandbox: true` only after checking every recipient is an org member.
export function approvalBlocksSend(
  account: Pick<ApprovalAccount, "sendingApprovalStatus">,
  opts: { sandbox: boolean },
): boolean {
  return !opts.sandbox && !canSendToStrangers(account);
}

// Where the customer is in the flow, for copy and for the admin queue.
export type ApprovalStage = "approved" | "not_requested" | "in_review" | "declined";

export function approvalStage(account: ApprovalAccount): ApprovalStage {
  if (canSendToStrangers(account)) return "approved";
  if (account.sendingApprovalStatus === "declined") return "declined";
  return account.approvalRequestedAt ? "in_review" : "not_requested";
}

const SUPPORT_EMAIL = "connect@day3.app";

// What the customer reads wherever a send is refused in the app. First person,
// from the founder, like the pause texts in lib/pause-message.ts. The composer
// picks a fix link by scanning a blocked reason for words ("plan", "domain",
// "address", ...), so these are recognised by `isSendingApprovalReason` first
// and deliberately avoid those words.
const BLOCK_MESSAGES: Record<Exclude<ApprovalStage, "approved">, string> = {
  not_requested:
    "Before you email people outside your team, tell me what you'll use Day3 for. I read every request myself.",
  in_review:
    "Your request to send is with me. I review each one personally, usually within a day.",
  declined: `I couldn't approve this workspace for sending. If you think I got it wrong, write to me at ${SUPPORT_EMAIL}.`,
};

/** The customer-facing reason a send is refused. Call only for a blocked account. */
export function sendingNotApprovedMessage(account: ApprovalAccount): string {
  const stage = approvalStage(account);
  return BLOCK_MESSAGES[stage === "approved" ? "not_requested" : stage];
}

export function isSendingApprovalReason(reason: string | null | undefined): boolean {
  return !!reason && Object.values(BLOCK_MESSAGES).includes(reason);
}

/** The link the app offers next to a refusal, by stage. */
export function sendingApprovalFixLink(reason: string): { href: string; label: string } {
  const label =
    reason === BLOCK_MESSAGES.not_requested
      ? "Tell me about your sending"
      : reason === BLOCK_MESSAGES.in_review
        ? "See your request"
        : "See the details";
  return { href: SENDING_APPROVAL_PATH, label };
}

// The same refusal for an API caller, who has no page in front of them: it
// names the code's meaning and points at the app, where the form is.
export function sendingNotApprovedApiMessage(account: ApprovalAccount, appUrl: string): string {
  const url = `${appUrl.replace(/\/$/, "")}${SENDING_APPROVAL_PATH}`;
  switch (approvalStage(account)) {
    case "in_review":
      return `This workspace's request to send is still being reviewed (usually within a day). Until it is approved, mail can only go to members of your own organization. Status: ${url}`;
    case "declined":
      return `This workspace was not approved to send to people outside your own organization. Details: ${url}, or write to ${SUPPORT_EMAIL}.`;
    default:
      return `This workspace is not yet approved to send to people outside your own organization. Every new Day3 workspace is reviewed by a person first: tell us what you'll send at ${url}.`;
  }
}

/* ───────────────────────────── the request form ───────────────────────────── */

// Long enough that "newsletter" alone does not pass, short enough that two
// honest sentences do.
export const APPROVAL_USE_CASE_MIN = 30;
export const APPROVAL_USE_CASE_MAX = 2000;
export const APPROVAL_CONTACT_SOURCE_MIN = 10;
export const APPROVAL_CONTACT_SOURCE_MAX = 1000;
export const APPROVAL_WEBSITE_MAX = 200;

export type ApprovalRequestInput = {
  useCase: string;
  contactSource: string;
  website: string | null;
};

export type ApprovalRequestErrors = Partial<Record<keyof ApprovalRequestInput, string>>;

// A website is optional and people type it every way there is ("acme.com",
// "www.acme.com", "https://acme.com/"). Returns it as an https URL, null when
// empty, or undefined when it cannot be a public web page.
export function normalizeWebsite(raw: string | null | undefined): string | null | undefined {
  const value = (raw ?? "").trim();
  if (!value) return null;
  if (value.length > APPROVAL_WEBSITE_MAX) return undefined;
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return undefined;
  }
  if (url.username || url.password) return undefined;
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(url.hostname)) return undefined;
  return url.toString().replace(/\/$/, "");
}

// One validator for the form and the route, so the page and the server can
// never disagree about what is long enough.
export function validateApprovalRequest(raw: {
  useCase?: unknown;
  contactSource?: unknown;
  website?: unknown;
}):
  | { ok: true; value: ApprovalRequestInput }
  | { ok: false; errors: ApprovalRequestErrors } {
  const useCase = typeof raw.useCase === "string" ? raw.useCase.trim() : "";
  const contactSource = typeof raw.contactSource === "string" ? raw.contactSource.trim() : "";
  const website = normalizeWebsite(typeof raw.website === "string" ? raw.website : null);

  const errors: ApprovalRequestErrors = {};
  if (useCase.length < APPROVAL_USE_CASE_MIN) {
    errors.useCase = "A sentence or two is plenty, but I need a little more than that.";
  } else if (useCase.length > APPROVAL_USE_CASE_MAX) {
    errors.useCase = `Please keep it under ${APPROVAL_USE_CASE_MAX.toLocaleString("en-US")} characters.`;
  }
  if (contactSource.length < APPROVAL_CONTACT_SOURCE_MIN) {
    errors.contactSource = "Tell me in a few words how people end up on your list.";
  } else if (contactSource.length > APPROVAL_CONTACT_SOURCE_MAX) {
    errors.contactSource = `Please keep it under ${APPROVAL_CONTACT_SOURCE_MAX.toLocaleString("en-US")} characters.`;
  }
  if (website === undefined) {
    errors.website = "That doesn't look like a website. You can leave it empty.";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, value: { useCase, contactSource, website: website ?? null } };
}

/* ─────────────────────────────── the page's view ──────────────────────────── */

// What the request card needs, and nothing else from the account row, so a
// server page can hand it to a client component.
export type ApprovalView = {
  stage: ApprovalStage;
  useCase: string | null;
  contactSource: string | null;
  website: string | null;
  requestedAt: string | null;
};

export function approvalView(
  account: ApprovalAccount & {
    approvalUseCase?: string | null;
    approvalContactSource?: string | null;
    approvalWebsite?: string | null;
  },
): ApprovalView {
  return {
    stage: approvalStage(account),
    useCase: account.approvalUseCase ?? null,
    contactSource: account.approvalContactSource ?? null,
    website: account.approvalWebsite ?? null,
    requestedAt: account.approvalRequestedAt ?? null,
  };
}
