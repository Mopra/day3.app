// How one API email's state follows from its recipients. Plain rules, no
// database: the commands in transactional-recipients.ts apply them.
//
// Since each recipient is its own provider message, the recipient rows are the
// ledger and the parent `transactional_emails` row is a summary of them. This
// file is the one place that says what the summary is, so the worker, the SES
// webhook and the cron sweep cannot disagree about it.
import type { TransactionalEmailStatus, TransactionalRecipientStatus } from "../db/schema";

export type RecipientState = {
  address: string;
  status: TransactionalRecipientStatus;
  error: string | null;
  provider: string | null;
  providerMessageId: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
};

// The provider accepted the message for this recipient.
const ACCEPTED: ReadonlySet<TransactionalRecipientStatus> = new Set([
  "sent",
  "delivered",
  "bounced",
  "complained",
]);

// Still to be sent (or being sent right now).
const PENDING: ReadonlySet<TransactionalRecipientStatus> = new Set(["queued", "sending"]);

export function isAcceptedRecipientStatus(status: TransactionalRecipientStatus): boolean {
  return ACCEPTED.has(status);
}

export type SettledEmailStatus = Exclude<TransactionalEmailStatus, "queued" | "sending">;

/**
 * The email's status once every recipient has an outcome, or null while any
 * recipient is still waiting (the email stays queued) or when there are no
 * recipient rows at all (an email from before per-recipient delivery, whose own
 * status is the only record).
 *
 * The rule, in order:
 *   1. Any recipient the provider accepted decides it. One complaint makes the
 *      email `complained`, else one hard bounce makes it `bounced`, else it is
 *      `delivered` once every accepted recipient was delivered, else `sent`.
 *      Recipients that were not sent do not change this; they are reported in
 *      the email's `error` and in its per-recipient list.
 *   2. Nobody was accepted: `suppressed` when every recipient was on the
 *      provider's suppression list, otherwise `failed`.
 */
export function deriveEmailStatus(
  statuses: readonly TransactionalRecipientStatus[],
): SettledEmailStatus | null {
  if (statuses.length === 0) return null;
  if (statuses.some((s) => PENDING.has(s))) return null;

  const accepted = statuses.filter((s) => ACCEPTED.has(s));
  if (accepted.length > 0) {
    if (accepted.includes("complained")) return "complained";
    if (accepted.includes("bounced")) return "bounced";
    if (accepted.every((s) => s === "delivered")) return "delivered";
    return "sent";
  }
  return statuses.every((s) => s === "suppressed") ? "suppressed" : "failed";
}

/**
 * The email-level `error`: null when every recipient was accepted. When all the
 * unsent recipients share one reason and nobody was accepted, it is that reason
 * as the provider gave it (so a one-recipient email reads exactly as it always
 * did). Otherwise it says how many recipients were not sent and why each.
 */
export function summarizeEmailError(
  recipients: ReadonlyArray<Pick<RecipientState, "address" | "status" | "error">>,
): string | null {
  const unsent = recipients.filter((r) => r.status === "failed" || r.status === "suppressed");
  if (unsent.length === 0) return null;
  const reasons = new Set(unsent.map((r) => r.error ?? "unknown error"));
  if (unsent.length === recipients.length && reasons.size === 1) return [...reasons][0];
  const detail = unsent.map((r) => `${r.address} (${r.error ?? "unknown error"})`).join("; ");
  return `${unsent.length} of ${recipients.length} recipients were not sent: ${detail}`;
}

const earliest = (values: Array<string | null>): string | null => {
  const present = values.filter((v): v is string => !!v);
  if (present.length === 0) return null;
  return present.reduce((a, b) => (new Date(a).getTime() <= new Date(b).getTime() ? a : b));
};

export type DerivedEmailState = {
  // Null while a recipient is still waiting: the caller leaves the email's
  // status (and its error) alone.
  status: SettledEmailStatus | null;
  error: string | null;
  provider: string | null;
  // The first recipient's message id, kept on the email as a pointer only.
  providerMessageId: string | null;
  // Each is the first time it happened to any recipient.
  sentAt: string | null;
  deliveredAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
};

/** Everything the parent row carries that follows from its recipients. */
export function deriveEmailState(recipients: readonly RecipientState[]): DerivedEmailState {
  const firstAccepted = recipients.find((r) => r.providerMessageId);
  return {
    status: deriveEmailStatus(recipients.map((r) => r.status)),
    error: summarizeEmailError(recipients),
    provider: firstAccepted?.provider ?? null,
    providerMessageId: firstAccepted?.providerMessageId ?? null,
    sentAt: earliest(recipients.map((r) => r.sentAt)),
    deliveredAt: earliest(recipients.map((r) => r.deliveredAt)),
    bouncedAt: earliest(recipients.map((r) => r.bouncedAt)),
    complainedAt: earliest(recipients.map((r) => r.complainedAt)),
  };
}

/** Recipients in the order the caller listed them in `to`. */
export function inToOrder<T extends { address: string }>(to: readonly string[], rows: readonly T[]): T[] {
  const position = new Map(to.map((address, i) => [address, i]));
  return [...rows].sort(
    (a, b) => (position.get(a.address) ?? to.length) - (position.get(b.address) ?? to.length),
  );
}

export type PublicRecipient = {
  email: string;
  status: Exclude<TransactionalRecipientStatus, "sending">;
  error: string | null;
};

/**
 * The per-recipient list `GET /v1/emails/{id}` returns.
 *
 * With recipient rows it is exact. Without them the email either has not been
 * picked up by the worker yet, or never reached the provider (every address
 * shares the email's own state, so the list can be stated), or it was sent in
 * the old single-message format, where the state of one address cannot be
 * told from the email's: that returns null rather than a guess.
 */
export function publicRecipients(
  email: { to: readonly string[]; status: TransactionalEmailStatus; error: string | null },
  recipients: ReadonlyArray<Pick<RecipientState, "address" | "status" | "error">>,
): PublicRecipient[] | null {
  if (recipients.length > 0) {
    return inToOrder(email.to, recipients).map((r) => ({
      email: r.address,
      status: r.status === "sending" ? "queued" : r.status,
      error: r.error,
    }));
  }
  switch (email.status) {
    case "queued":
    case "sending":
      return email.to.map((address) => ({ email: address, status: "queued", error: null }));
    case "failed":
    case "suppressed":
      return email.to.map((address) => ({ email: address, status: email.status as "failed" | "suppressed", error: email.error }));
    default:
      return null;
  }
}
