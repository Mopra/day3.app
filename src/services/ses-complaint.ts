import { createHash } from "node:crypto";

// How one SES complaint notification against a transactional (API) message is
// attributed. Plain rules, no database: the SES webhook route applies them.
//
// A transactional message can carry several To addresses in ONE SES message.
// When one of those recipients presses "report spam", the mailbox provider's
// feedback report names the message, not the person, so SES lists EVERY
// recipient of the message in `complainedRecipients` under a single
// `feedbackId`. That is one complaint from an unknown recipient, not one
// complaint per listed address. Counting it per address turned a single
// complaint on a 46-recipient message into 46 and paused an honest account.
//
// So:
//   - exactly one address named: we know who complained. Attribute it to that
//     address and suppress it, as always.
//   - more than one address named: ambiguous. It is ONE report against the
//     message, attributed to nobody, and nobody is suppressed (suppressing all
//     of them would silently cut off people who did nothing).
//
// Attribution and weight are separate questions. SES charges the shared sending
// account for every recipient a report names, so the reputation math in
// services/health.ts does the same (TX_BAD_RECIPIENT_COUNT_SQL), and asks for
// more than one separate report before a complaint tier fires, which is what
// keeps a single "report spam" click from pausing anyone. Counting an ambiguous
// report as one complaint let a workspace hide its complaint rate by packing 47
// recipients into each message: five reports named 188 recipients (AWS showed
// 182 at the time), and Day3 counted 5.
export type ComplaintAttribution =
  | { kind: "single"; address: string }
  | { kind: "ambiguous"; addresses: string[] };

export function attributeComplaint(addresses: string[]): ComplaintAttribution {
  const unique = [...new Set(addresses.map((a) => a.toLowerCase()))];
  if (unique.length === 1) return { kind: "single", address: unique[0] };
  return { kind: "ambiguous", addresses: unique };
}

// The email_events row id for an ambiguous complaint. The row carries no
// address, and the table's dedupe index (provider_message_id, event_type,
// email) treats NULL emails as distinct, so it cannot make an SNS redelivery a
// no-op here. A deterministic primary key does instead: the same notification
// always maps to the same id, and the insert's ON CONFLICT DO NOTHING drops the
// replay. Keyed on the feedbackId (unique per complaint), so two different
// people complaining about one message still record two complaints. Without a
// feedbackId it falls back to the listed addresses.
export function ambiguousComplaintEventId(
  messageId: string,
  feedbackId: string | undefined,
  addresses: string[],
): string {
  const discriminator = feedbackId
    ? `feedback:${feedbackId}`
    : `addresses:${[...addresses].sort().join(",")}`;
  const digest = createHash("sha256").update(`${messageId}\n${discriminator}`).digest("hex");
  return `evt_cmp_${digest.slice(0, 32)}`;
}
