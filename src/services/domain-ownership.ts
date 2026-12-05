import { randomBytes } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { notifications, sendingDomains } from "../db/schema";
import { nowIso } from "../lib/ids";
import type { DnsRecord } from "../lib/types";
import { normaliseDomain } from "./blocked-domains";
import { probeCname, txtMatchesExactly } from "./dns-resolve";
import type { DomainIdentityState } from "./ses-identity";
import { sharedSandboxDomain } from "./shared-domain";

// The pool or a transaction handle: both run the same queries.
type DbOrTx = Pick<Db, "query" | "execute">;

// Global (cross-account) sending-domain ownership.
//
// This is a DELIBERATE exception to "every query is scoped by account_id": the
// question it answers is precisely "does this domain belong to a DIFFERENT
// tenant?", which an account-scoped read cannot answer. It lives here in
// services/ rather than inline in the route so the exception is named and
// explained instead of looking like a forgotten scope (see the static guard in
// test/tenant-scoping-guard.test.ts).
//
// Why it has to exist: a sending domain is ONE AWS SES identity for the entire
// platform, so the identity's verified state is account-wide, not per tenant.
// If a second account could hold a name another account already holds, it would
// be reading (and sending through) an identity whose DNS proof somebody else
// supplied: mail that is DKIM-signed and DMARC-aligned for a domain it does not
// control, with every bounce landing on the real owner's reputation. Domain
// uniqueness IS the anti-spoofing boundary for both campaign and transactional
// sending.
//
// The table's unique index is only (account_id, domain), and production holds
// one legitimate duplicate (one owner, several accounts), so there is no global
// unique index to lean on. The add path serializes instead: it takes
// lockSendingDomain() inside a transaction, runs isDomainClaimed() and inserts
// its row before committing (services/domain-setup.ts). The release helper
// (releaseDomainIdentity in services/ses-identity.ts) takes the same lock, so
// "nobody holds this name" cannot change under either of them.
//
// Ownership has a second half that lives in SES and DNS: once the last row is
// gone the identity is deleted, and a name added while its DKIM records are
// already published must pass the ownership challenge at the bottom of this
// file before it can verify. See docs/sending-domains.md, "Identity lifecycle".
export async function isDomainClaimed(db: DbOrTx, domain: string): Promise<boolean> {
  const existing = await db.query.sendingDomains.findFirst({
    where: eq(sendingDomains.domain, domain),
  });
  return !!existing;
}

/**
 * Serialize every add and release of one domain name. Transaction-scoped: the
 * lock is held until the surrounding transaction ends, so it must be called on
 * a transaction handle, never on the pool.
 */
export async function lockSendingDomain(tx: DbOrTx, domain: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${`sending-domain:${normaliseDomain(domain)}`}))`,
  );
}

// Names that belong to Day3 itself and can never be a tenant's sending domain.
//
// Two reasons, one list. A tenant must not be able to add them (the identity
// already exists in our SES account and may even be verified, with no
// sending_domains row to say it is taken). And no identity teardown may ever
// delete or recreate them: the add path resets an identity it finds already
// present, which for one of these names would destroy the identity our own
// mail goes out from.
//
// Covers a name and every subdomain of it:
//   - day3.app, always
//   - the shared sandbox domain (SHARED_SANDBOX_DOMAIN)
//   - the domain of every system From address (SUPPORT_FROM_EMAIL and
//     SUPPORT_EMAIL, read by services/notifications.ts and /api/support)
//   - anything listed in RESERVED_SENDING_DOMAINS (comma-separated), for
//     operator-owned identities this code has no other way to know about
function reservedRoots(): string[] {
  const roots = new Set<string>(["day3.app"]);
  const add = (value: string | null | undefined) => {
    const name = normaliseDomain(value ?? "");
    if (name) roots.add(name);
  };
  add(sharedSandboxDomain());
  for (const address of [process.env.SUPPORT_FROM_EMAIL, process.env.SUPPORT_EMAIL]) {
    const at = address?.lastIndexOf("@") ?? -1;
    if (address && at >= 0) add(address.slice(at + 1));
  }
  for (const entry of (process.env.RESERVED_SENDING_DOMAINS ?? "").split(",")) add(entry);
  return [...roots];
}

export function isReservedSendingDomain(domain: string): boolean {
  const name = normaliseDomain(domain);
  if (!name) return false;
  return reservedRoots().some((root) => name === root || name.endsWith(`.${root}`));
}

export const RESERVED_DOMAIN_MESSAGE =
  "That domain belongs to Day3 and cannot be added as a sending domain. Use a domain you own.";

// ---------------------------------------------------------------------------
// The ownership challenge.
//
// DKIM records normally prove ownership: only someone who controls the DNS can
// publish them. That stops being true the second time a name is set up. SES
// issues the SAME Easy DKIM tokens every time an identity for a domain is
// created in our account, even after a delete, so the CNAMEs the previous
// holder published still verify the identity for whoever adds the name next.
// A stranger could add a domain a customer removed last week and send signed
// mail from it without touching DNS.
//
// So a claim has to prove itself with a record only this claim knows about:
//
//   TXT  _day3-challenge.<domain>  =  day3-verify=<token>
//
// Every row is INSERTED with a token (services/domain-setup.ts). The add path
// clears it only once it has positively established that none of the DKIM
// records is in DNS yet and SES does not call the identity verified: then the
// customer is about to publish the DKIM records themselves, which is proof
// enough. If the add crashes halfway, or cannot tell, the token simply stays.
//
// That waiver does not last. The tokens are deterministic, so a row that was
// waived and then sat unverified could be verified later by the real owner
// republishing the same CNAMEs for somebody else's row. A token-less row that
// has not proven itself within OWNERSHIP_GRACE_HOURS of being added gets a
// token after all (challengeIfStale).
//
// `ownership_verified_at` is "this row has proven control of its domain": set
// when the challenge TXT is found, and also the first time an unchallenged row
// verifies. The migration that added the column stamped every row verified at
// the time. A row carrying the stamp is never challenged again, which is how a
// domain that verified and later dropped back to pending is told apart from
// one that never verified.
//
// The invariant, enforced by identityRowFields() below: a row with a token and
// no ownership_verified_at NEVER becomes verified, whatever SES reports. Every
// place that copies SES state onto a row goes through that one function.

export const OWNERSHIP_CHALLENGE_LABEL = "_day3-challenge";
export const OWNERSHIP_GRACE_HOURS = 72;
// Shown with the record. Deliberately does not say why: the same record is
// asked for when the domain was used before and when we merely could not tell.
const OWNERSHIP_CHALLENGE_NOTE = "We need one extra record to confirm this domain is yours.";

type OwnershipRow = {
  domain: string;
  // Required on purpose: identityRowFields() refuses shared rows, and a caller
  // must not be able to leave the question unanswered.
  shared: boolean;
  verificationStatus: string;
  ownershipToken: string | null;
  ownershipVerifiedAt: string | null;
};

export function newOwnershipToken(): string {
  return randomBytes(16).toString("hex");
}

export function ownershipChallengePending(
  row: Pick<OwnershipRow, "ownershipToken" | "ownershipVerifiedAt">,
): boolean {
  return !!row.ownershipToken && !row.ownershipVerifiedAt;
}

export function ownershipChallengeRecord(domain: string, token: string): DnsRecord {
  return {
    type: "TXT",
    name: `${OWNERSHIP_CHALLENGE_LABEL}.${domain}`,
    value: `day3-verify=${token}`,
    description: "Ownership check",
    note: OWNERSHIP_CHALLENGE_NOTE,
    required: true,
    group: "verify",
  };
}

/**
 * Were this domain's DKIM records published before the current claim? True when
 * any of them already resolves to its SES target, and true when a lookup fails
 * for any reason other than a clean "no such record": if we cannot tell, the
 * records prove nothing. Called once, when the domain is added.
 */
export async function dkimRecordsPredateClaim(records: DnsRecord[]): Promise<boolean> {
  const dkim = records.filter((r) => r.type === "CNAME" && (r.group ?? "verify") === "verify");
  // No tokens to look up means nothing can be ruled out.
  if (dkim.length === 0) return true;
  const probes = await Promise.all(dkim.map((r) => probeCname(r.name, r.value)));
  return probes.some((p) => p !== "absent");
}

/**
 * The ONE mapping from SES identity state onto a sending_domains row. Use it
 * everywhere a row is updated from SES (the add path, /check, auto-configure,
 * both cron sweeps), never state.verificationStatus directly, and hand it the
 * row as prepareOwnership() returned it.
 *
 * While the ownership challenge is pending it holds the row at pending and
 * lists the challenge TXT first among the records to publish, so the setup
 * guide, the MCP output and the Cloudflare auto-configure all pick it up from
 * dns_records_json like any other record.
 */
export function identityRowFields(row: OwnershipRow, state: DomainIdentityState) {
  // The shared sandbox row is not a mirror of SES state. It points at one
  // identity Day3 owns behind a row on every account: copying a blip in that
  // identity onto tenant rows would lock every tenant out and (once) told 22 of
  // them to fix our DNS. Its health is the operator's, see checkSharedIdentity
  // in queue/cron.ts. Every caller already filters shared rows out; this makes
  // a caller that forgets fail loudly instead of writing. The shared domain is
  // refused by name as well. Other reserved names are not: the operator's own
  // accounts hold ordinary rows on day3.app, and those must keep re-checking.
  if (row.shared || row.domain === sharedSandboxDomain()) {
    throw new Error(`refusing to map SES state onto the shared domain ${row.domain}`);
  }
  const pending = ownershipChallengePending(row);
  const records: DnsRecord[] = pending
    ? [ownershipChallengeRecord(row.domain, row.ownershipToken!), ...state.records]
    : state.records;
  const verificationStatus =
    pending && state.verificationStatus === "verified" ? "pending" : state.verificationStatus;
  return {
    verificationStatus,
    dkimStatus: state.dkimStatus,
    mailFromDomain: state.mailFromDomain,
    mailFromStatus: state.mailFromStatus,
    dnsRecordsJson: JSON.stringify(records),
    // Proven once, proven for good: a row that is or becomes verified keeps the
    // stamp when it later drops back to pending.
    // Never for a row whose challenge is still open.
    ownershipVerifiedAt:
      row.ownershipVerifiedAt ??
      (!pending && (verificationStatus === "verified" || row.verificationStatus === "verified")
        ? nowIso()
        : null),
  };
}

type PreparableRow = OwnershipRow & {
  id: string;
  accountId: string;
  createdAt: string;
  dnsRecordsJson: string | null;
};

// A row that was waived the challenge at add and has not proven itself since.
function staleUnchallenged(row: PreparableRow, now: number): boolean {
  if (row.shared || row.ownershipToken || row.ownershipVerifiedAt) return false;
  if (row.verificationStatus === "verified") return false;
  const created = Date.parse(row.createdAt);
  return Number.isFinite(created) && now - created > OWNERSHIP_GRACE_HOURS * 3600_000;
}

// Rows that verified before ownership_verified_at existed were stamped by the
// migration, but one that had ALREADY dropped back to pending by then carries
// no stamp. The notifications the sweeps raised for it are the only trace that
// it once verified, so they count as the proof. Best effort by nature: a row
// with no such trace is asked for the one extra record.
async function verifiedBefore(db: Db, row: PreparableRow): Promise<boolean> {
  const trace = await db.query.notifications.findFirst({
    where: and(
      eq(notifications.accountId, row.accountId),
      inArray(notifications.kind, [
        "domain_verified",
        "domain_verification_lost",
        "domain_return_path_lost",
      ]),
      eq(notifications.ctaHref, `/domains/${row.id}`),
    ),
  });
  return !!trace;
}

/**
 * Settle a row's ownership state before SES state is mapped onto it. Returns
 * the row as it now stands, ready to hand to identityRowFields(). In order:
 *
 *   1. A token-less row past its grace period gets a token (or, if it provably
 *      verified in the past, its proof stamp), and the challenge record joins
 *      its dns_records_json.
 *   2. A row with a pending challenge has its TXT looked up, and is stamped
 *      when the record is there.
 *
 * A row that needs neither is returned as the same object and costs nothing.
 */
export async function prepareOwnership<T extends PreparableRow>(db: Db, row: T): Promise<T> {
  let current = row;
  const now = nowIso();

  if (staleUnchallenged(current, Date.now())) {
    if (await verifiedBefore(db, current)) {
      await db
        .update(sendingDomains)
        .set({ ownershipVerifiedAt: now })
        .where(and(eq(sendingDomains.id, current.id), isNull(sendingDomains.ownershipVerifiedAt)));
      return { ...current, ownershipVerifiedAt: now };
    }
    const token = newOwnershipToken();
    const dnsRecordsJson = JSON.stringify([
      ownershipChallengeRecord(current.domain, token),
      ...parseStoredRecords(current.dnsRecordsJson),
    ]);
    // Claimed on the token still being null, so two checks racing each other
    // cannot hand the customer two different tokens.
    const claimed = await db
      .update(sendingDomains)
      .set({ ownershipToken: token, dnsRecordsJson })
      .where(and(eq(sendingDomains.id, current.id), isNull(sendingDomains.ownershipToken)))
      .returning({ id: sendingDomains.id });
    if (claimed.length === 0) {
      const fresh = await db.query.sendingDomains.findFirst({
        where: eq(sendingDomains.id, current.id),
      });
      if (!fresh) return current;
      current = {
        ...current,
        ownershipToken: fresh.ownershipToken,
        ownershipVerifiedAt: fresh.ownershipVerifiedAt,
        dnsRecordsJson: fresh.dnsRecordsJson,
      };
    } else {
      current = { ...current, ownershipToken: token, dnsRecordsJson };
    }
  }

  if (!ownershipChallengePending(current)) return current;
  const record = ownershipChallengeRecord(current.domain, current.ownershipToken!);
  if (!(await txtMatchesExactly(record.name, record.value))) return current;
  await db
    .update(sendingDomains)
    .set({ ownershipVerifiedAt: now, updatedAt: now })
    .where(and(eq(sendingDomains.id, current.id), isNull(sendingDomains.ownershipVerifiedAt)));
  return { ...current, ownershipVerifiedAt: now };
}

function parseStoredRecords(json: string | null): DnsRecord[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as DnsRecord[]) : [];
  } catch {
    return [];
  }
}
