import {
  CreateEmailIdentityCommand,
  DeleteEmailIdentityCommand,
  GetEmailIdentityCommand,
  PutEmailIdentityDkimSigningAttributesCommand,
  PutEmailIdentityMailFromAttributesCommand,
  SESv2Client,
} from "@aws-sdk/client-sesv2";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { sendingDomains } from "../db/schema";
import { logger } from "../lib/logger";
import { isReservedSendingDomain, lockSendingDomain } from "./domain-ownership";

// The DNS records a customer adds at their own DNS host to verify a sending
// domain. For Easy DKIM these are 3 required CNAMEs; a custom Return-Path
// (MX + SPF TXT) and a DMARC TXT are recommended (they improve deliverability
// but aren't needed for verification). Mirrors the client shape in lib/types.ts
// — keep the two in lockstep.
export type DnsRecord = {
  type: "CNAME" | "TXT" | "MX";
  name: string;
  value: string;
  // Shown to the user as a short label, e.g. "DKIM" or "Return-Path (SPF)".
  description?: string;
  // false ⇒ recommended-but-optional (does not block verification).
  required: boolean;
  // MX records carry a priority (e.g. 10); omitted for CNAME/TXT.
  priority?: number;
  // "verify" (DKIM) gates the domain's verified state; "deliverability"
  // (Return-Path MX/SPF + DMARC) is optional polish. Defaults to "verify".
  group?: "verify" | "deliverability";
  // One plain-language sentence shown with the record when it needs explaining
  // (the ownership challenge TXT, added in services/domain-ownership.ts).
  note?: string;
};

export type DomainIdentityState = {
  verified: boolean;
  // verification_status / dkim_status values the DB stores.
  verificationStatus: "pending" | "verified" | "failed";
  dkimStatus: string;
  // The custom Return-Path subdomain (send.<domain>) and SES's status for it.
  // Deliverability-only: never affects verificationStatus.
  mailFromDomain: string;
  mailFromStatus: string;
  records: DnsRecord[];
};

// Structural subset of the SES GetEmailIdentity response we read — avoids
// coupling toState() to the exact SDK output type.
type IdentityResponse = {
  VerifiedForSendingStatus?: boolean;
  DkimAttributes?: { Status?: string; Tokens?: string[] };
  MailFromAttributes?: { MailFromDomain?: string; MailFromDomainStatus?: string };
};

// Bounded like the sending client in email/ses.ts. Without timeouts a
// black-holed connection hangs the request forever, and releaseDomainIdentity
// makes its delete while holding a per-domain lock inside a transaction, on a
// web tier whose pool has one connection. These calls are all idempotent, so
// one SDK retry is safe (unlike a send).
function client(region: string): SESv2Client {
  return new SESv2Client({
    region,
    maxAttempts: 2,
    requestHandler: { connectionTimeout: 3000, requestTimeout: 8000 },
  });
}

// The custom MAIL FROM (Return-Path) subdomain SES sends bounces from. Must be a
// subdomain of the verified identity (SES requirement); `send.` matches the
// convention customers see at other providers.
function mailFromDomainFor(domain: string): string {
  return `send.${domain}`;
}

// Easy DKIM CNAMEs: <token>._domainkey.<domain> → <token>.dkim.amazonses.com
function dkimRecords(domain: string, tokens: string[]): DnsRecord[] {
  return tokens.map((token) => ({
    type: "CNAME" as const,
    name: `${token}._domainkey.${domain}`,
    value: `${token}.dkim.amazonses.com`,
    description: "DKIM",
    required: true,
    group: "verify" as const,
  }));
}

// Custom Return-Path records: an MX pointing at the region's feedback endpoint
// and an SPF TXT authorizing SES. Together they give SPF/DMARC alignment. The MX
// target is region-specific. Optional — sending falls back to amazonses.com
// (BehaviorOnMxFailure=USE_DEFAULT_VALUE) until these propagate.
function mailFromRecords(domain: string, region: string): DnsRecord[] {
  const mailFrom = mailFromDomainFor(domain);
  return [
    {
      type: "MX",
      name: mailFrom,
      value: `feedback-smtp.${region}.amazonses.com`,
      priority: 10,
      description: "Return-Path (MX)",
      required: false,
      group: "deliverability",
    },
    {
      type: "TXT",
      name: mailFrom,
      value: "v=spf1 include:amazonses.com ~all",
      description: "Return-Path (SPF)",
      required: false,
      group: "deliverability",
    },
  ];
}

// Recommended DMARC policy for the sending domain. p=none only monitors, so it's
// safe to publish and improves inbox placement without risking legitimate mail.
function dmarcRecord(domain: string): DnsRecord {
  return {
    type: "TXT",
    name: `_dmarc.${domain}`,
    value: "v=DMARC1; p=none;",
    description: "DMARC (recommended)",
    required: false,
    group: "deliverability",
  };
}

function toState(res: IdentityResponse, domain: string, region: string): DomainIdentityState {
  const verified = !!res.VerifiedForSendingStatus;
  const dkim = (res.DkimAttributes?.Status ?? "PENDING").toUpperCase();
  const dkimCnames = dkimRecords(domain, res.DkimAttributes?.Tokens ?? []);
  // SES omits MailFromAttributes entirely until a custom MAIL FROM is set; treat
  // that as our own "not_started" sentinel so /check knows to back-fill it.
  const mailFromStatus = res.MailFromAttributes?.MailFromDomain
    ? (res.MailFromAttributes.MailFromDomainStatus ?? "PENDING").toLowerCase()
    : "not_started";
  return {
    verified,
    verificationStatus: verified ? "verified" : dkim === "FAILED" ? "failed" : "pending",
    dkimStatus: dkim.toLowerCase(),
    mailFromDomain: mailFromDomainFor(domain),
    mailFromStatus,
    // Only surface records once SES has issued DKIM tokens; an empty array means
    // "not configured yet" to the UI.
    records: dkimCnames.length
      ? [...dkimCnames, ...mailFromRecords(domain, region), dmarcRecord(domain)]
      : [],
  };
}

// Point SES at our custom Return-Path subdomain. Idempotent (safe to re-send).
// USE_DEFAULT_VALUE ⇒ if the MX isn't live yet, SES falls back to amazonses.com
// instead of failing the send.
export async function ensureMailFrom(domain: string, region: string): Promise<void> {
  const c = client(region);
  await c.send(
    new PutEmailIdentityMailFromAttributesCommand({
      EmailIdentity: domain,
      MailFromDomain: mailFromDomainFor(domain),
      BehaviorOnMxFailure: "USE_DEFAULT_VALUE",
    }),
  );
}

function errorName(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("name" in err)) return undefined;
  return typeof err.name === "string" ? err.name : undefined;
}

/** SES has no identity by this name. */
export function isIdentityNotFound(err: unknown): boolean {
  return errorName(err) === "NotFoundException";
}

async function sendCreate(c: SESv2Client, domain: string, configurationSet?: string): Promise<void> {
  await c.send(
    new CreateEmailIdentityCommand({
      EmailIdentity: domain,
      DkimSigningAttributes: { NextSigningKeyLength: "RSA_2048_BIT" },
      ConfigurationSetName: configurationSet,
    }),
  );
}

// The one place an SES identity is deleted. Idempotent: NotFound means it is
// already gone. Refuses a reserved name outright, so no caller, present or
// future, can tear down an identity Day3's own mail depends on.
async function deleteIdentity(c: SESv2Client, domain: string): Promise<void> {
  if (isReservedSendingDomain(domain)) {
    throw new Error(`refusing to delete the reserved SES identity ${domain}`);
  }
  try {
    await c.send(new DeleteEmailIdentityCommand({ EmailIdentity: domain }));
  } catch (err) {
    if (isIdentityNotFound(err)) return;
    throw err;
  }
}

// Add a domain to SES (Easy DKIM) and configure its custom Return-Path. Returns
// the full record set (DKIM CNAMEs + Return-Path MX/SPF + DMARC) to display. The
// MAIL FROM step is best-effort: it must never block DKIM-based verification.
//
// When the identity already exists there are two answers, and the caller picks:
//   - default: read it as it is. Right for a caller that owns the identity
//     already (scripts/setup-shared-domain.ts re-running on our own domain).
//   - resetIfExists: delete it and create it again, for the add path only. The
//     caller holds the only row for the name, so the identity is an orphan left
//     by a previous holder, and the reset clears whatever that holder had
//     configured on it (MAIL FROM, configuration set, signing state). Any SES
//     error during the reset propagates, and the add path fails closed on it.
//
// The reset is hygiene, NOT proof of ownership. SES reissues the same Easy DKIM
// tokens when an identity is deleted and recreated (confirmed in production), so
// the previous holder's CNAMEs verify the new identity too. What stops a new
// holder inheriting them is the ownership challenge in
// services/domain-ownership.ts.
export async function createDomainIdentity(
  domain: string,
  region: string,
  configurationSet?: string,
  options: { resetIfExists?: boolean } = {},
): Promise<DomainIdentityState> {
  const c = client(region);
  try {
    await sendCreate(c, domain, configurationSet);
  } catch (err) {
    if (errorName(err) !== "AlreadyExistsException") throw err;
    if (options.resetIfExists) {
      await deleteIdentity(c, domain);
      await sendCreate(c, domain, configurationSet);
    }
    // Otherwise the identity already exists: fall through to (re)set MAIL FROM
    // and read its state.
  }
  try {
    await ensureMailFrom(domain, region);
  } catch (err) {
    console.error("[ses] PutEmailIdentityMailFromAttributes failed:", err);
  }
  return getDomainIdentity(domain, region);
}

/**
 * Delete a domain's SES identity once nothing holds the name any more. Call it
 * AFTER the sending_domains row is gone (domain removed, account purged).
 *
 * Guarded, because a wrong delete here takes somebody's mail down:
 *   - a reserved name (the shared sandbox domain, Day3's own domains) is never
 *     released, whoever asks;
 *   - under the same per-domain lock the add path takes, it re-checks that no
 *     row on ANY account still holds the name. Production has a domain held by
 *     several accounts of one owner; removing it from one must not break the
 *     others.
 * The delete runs while the lock is held, so a concurrent add either sees its
 * own row refuse this release, or waits and then creates a fresh identity.
 *
 * Best effort: it logs and never throws. A release that fails leaves an orphan
 * identity, which the next add of the name resets anyway.
 */
export async function releaseDomainIdentity(db: Db, domain: string): Promise<boolean> {
  const name = domain.trim().toLowerCase();
  try {
    if (isReservedSendingDomain(name)) return false;
    const region = process.env.AWS_REGION;
    if (!region) return false; // SES not configured in this process
    return await db.transaction(async (tx) => {
      await lockSendingDomain(tx, name);
      const holder = await tx.query.sendingDomains.findFirst({
        where: eq(sendingDomains.domain, name),
      });
      if (holder) return false;
      await deleteIdentity(client(region), name);
      return true;
    });
  } catch (err) {
    logger.error("SES identity release failed", {
      domain: name,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

// Reopen SES's DKIM verification window for a domain it has given up on.
//
// SES polls for the Easy DKIM CNAMEs for 72 hours after the identity is created.
// If they aren't live by then it parks DkimAttributes.Status at FAILED — a
// terminal state it never re-polls, so a customer who adds the records on day 4
// stays broken forever no matter how correct their DNS is. Asking SES to
// regenerate the signing key resets the status to PENDING and restarts the clock.
//
// Because the signing configuration we send matches what's already on the
// identity, SES reuses the existing key: the tokens (and therefore the customer's
// published CNAMEs) survive, and verification simply resumes against them —
// usually flipping to SUCCESS within a minute. Treat the returned records as
// authoritative anyway and re-publish if they differ, so a future key-length
// change (which would rotate the tokens) can't strand the domain silently.
//
// Callers should only reach for this when the published records provably resolve,
// i.e. DNS is not the problem. See the self-heal in /api/domains/[id]/check.
export async function restartDkim(
  domain: string,
  region: string,
): Promise<DomainIdentityState> {
  const c = client(region);
  await c.send(
    new PutEmailIdentityDkimSigningAttributesCommand({
      EmailIdentity: domain,
      SigningAttributesOrigin: "AWS_SES",
      // Required even for Easy DKIM: omitting it fails with "Signing key length
      // parameter is null or empty". Matches createDomainIdentity's key length.
      SigningAttributes: { NextSigningKeyLength: "RSA_2048_BIT" },
    }),
  );
  return getDomainIdentity(domain, region);
}

// Re-check verification with SES. `verified` ⇔ VerifiedForSendingStatus is true.
export async function getDomainIdentity(
  domain: string,
  region: string,
): Promise<DomainIdentityState> {
  const c = client(region);
  const res = await c.send(new GetEmailIdentityCommand({ EmailIdentity: domain }));
  return toState(res, domain, region);
}
