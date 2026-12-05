import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { HttpError } from "../api/http";
import { findDomain } from "../api/finders";
import type { Db } from "../db/client";
import { sendingDomains, senders } from "../db/schema";
import { newId, nowIso } from "../lib/ids";
import { dkimWindowClosed, parseDnsRecords, registrableRoot } from "../lib/domain";
import { enforceRateLimit } from "../lib/rate-limit";
import { isDomainBlocked } from "./blocked-domains";
import { detectRegistrar } from "./dns-registrar";
import { publishToCloudflare } from "./dns-publish";
import { resolveRecords } from "./dns-resolve";
import {
  dkimRecordsPredateClaim,
  newOwnershipToken,
  prepareOwnership,
  identityRowFields,
  isDomainClaimed,
  isReservedSendingDomain,
  lockSendingDomain,
  RESERVED_DOMAIN_MESSAGE,
} from "./domain-ownership";
import { logger } from "../lib/logger";
import {
  createDomainIdentity,
  ensureMailFrom,
  getDomainIdentity,
  releaseDomainIdentity,
  restartDkim,
} from "./ses-identity";
import { BLOCKED_DOMAIN_MESSAGE } from "./shared-domain";

// Adding and re-checking a sending domain. One implementation, two front doors:
// the app's /api/domains routes and the MCP setup tools both call these, so the
// ban, ownership and SES steps cannot drift between them.

const DOMAIN_RE = /^(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

export const CreateDomainSchema = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .regex(DOMAIN_RE, "Enter a valid domain like updates.example.com"),
  fromName: z.string().trim().min(1).max(100),
  fromEmail: z.email().toLowerCase(),
});
export type CreateDomainInput = z.infer<typeof CreateDomainSchema>;

export async function addSendingDomain(db: Db, accountId: string, input: CreateDomainInput) {
  const { domain, fromName, fromEmail } = input;
  if (!fromEmail.endsWith(`@${domain}`)) {
    throw new HttpError(400, "From email must use the sending domain");
  }

  // Day3's own names (the shared sandbox domain, day3.app, the system From
  // domains) are never a tenant's to add. Their SES identities exist with no
  // row to say they are taken, so the ownership check below cannot see them.
  if (isReservedSendingDomain(domain)) {
    throw new HttpError(400, RESERVED_DOMAIN_MESSAGE);
  }

  // A platform-wide ban is checked BEFORE ownership. Ownership only says who
  // holds the name right now; a ban says the name is done on Day3 regardless
  // of who is asking or whether anyone currently holds it. Without this, an
  // attacker whose account was paused could release the domain and re-add it
  // on a fresh org (services/blocked-domains.ts).
  if (await isDomainBlocked(db, domain)) {
    throw new HttpError(403, BLOCKED_DOMAIN_MESSAGE);
  }

  // Domain ownership is GLOBAL, not per-tenant: one domain is one shared SES
  // identity, so a second account holding it would be sending DKIM-signed mail
  // as the real owner. See services/domain-ownership.ts for the full reasoning.
  // The same 409 whether the holder is this account or another one: which
  // tenants use which domains isn't ours to leak.
  //
  // Check and insert happen under one per-domain lock, so two accounts adding
  // the same new name at once cannot both pass the check. The row is committed
  // BEFORE SES is touched: from here on this account is the only holder, which
  // is what makes it safe to reset whatever identity SES already has.
  //
  // The row is born CHALLENGED: it carries an ownership token from its first
  // moment, and the token is only cleared further down once we know it is not
  // needed. Whatever goes wrong in between (an SES error, a crash, a cleanup
  // that itself fails) leaves a row that cannot verify without the challenge
  // TXT, never one that can.
  const id = newId("dom");
  const now = nowIso();
  const initialToken = newOwnershipToken();
  const claimed = await db.transaction(async (tx) => {
    await lockSendingDomain(tx, domain);
    if (await isDomainClaimed(tx, domain)) return false;
    await tx.insert(sendingDomains).values({
      id,
      accountId,
      domain,
      fromName,
      fromEmail,
      provider: "ses",
      verificationStatus: "pending",
      dkimStatus: "pending",
      ownershipToken: initialToken,
      createdAt: now,
      updatedAt: now,
    });
    return true;
  });
  if (!claimed) throw new HttpError(409, "That domain is already added");

  // Headline feature: register the domain with SES (Easy DKIM) and store the
  // CNAME records to show the customer. With no AWS_REGION (local development)
  // the row simply stays pending.
  //
  // An identity that already exists is an orphan from a previous holder, so it
  // is deleted and recreated (resetIfExists). That is hygiene only: SES hands
  // back the same DKIM tokens, so records the previous holder published would
  // verify this row too. Hence the second step: the row keeps its ownership
  // token, and cannot verify until the customer publishes the challenge TXT
  // (services/domain-ownership.ts), unless all of the DKIM records are cleanly
  // absent from DNS and SES does not already call the identity verified. Only
  // then is the token cleared.
  //
  // If any SES call errors, the row is removed again and the user is asked to
  // retry. Should that cleanup fail too, the row that survives still has its
  // token.
  //
  // The row is written as pending whatever SES reports. Verified is only ever
  // reached by a later check (/check or the cron sweep).
  const region = process.env.AWS_REGION;
  if (region) {
    try {
      const state = await createDomainIdentity(domain, region, process.env.SES_CONFIGURATION_SET, {
        resetIfExists: true,
      });
      const challenge = state.verified || (await dkimRecordsPredateClaim(state.records));
      const ownershipToken = challenge ? initialToken : null;
      await db
        .update(sendingDomains)
        .set({
          ...identityRowFields(
            {
              domain,
              shared: false,
              verificationStatus: "pending",
              ownershipToken,
              ownershipVerifiedAt: null,
            },
            state,
          ),
          providerIdentityId: domain,
          ownershipToken,
          ownershipVerifiedAt: null,
          verificationStatus: "pending",
          dkimStatus: "pending",
          updatedAt: nowIso(),
        })
        .where(and(eq(sendingDomains.id, id), eq(sendingDomains.accountId, accountId)));
    } catch (err) {
      logger.error("domain add: SES identity setup failed, removing the row", {
        accountId,
        domain,
        error: err instanceof Error ? err.message : String(err),
        cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
      });
      try {
        await db
          .delete(sendingDomains)
          .where(and(eq(sendingDomains.id, id), eq(sendingDomains.accountId, accountId)));
        // Do not leave a half-made identity behind. Best effort, and harmless
        // if it fails: the next add of this name resets it.
        await releaseDomainIdentity(db, domain);
      } catch (cleanupErr) {
        // The row stays, still holding the name and still challenged.
        logger.error("domain add: could not remove the row after a failed SES setup", {
          accountId,
          domain,
          error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
        });
      }
      throw new HttpError(
        503,
        "We could not set up this domain right now. Try again in a few minutes, and contact support if it keeps happening.",
      );
    }
  }

  // Auto-create the domain's first sender from the From identity entered here, so
  // the campaign composer always has a sender to pick. The account's first sender
  // becomes its default. Best-effort: a duplicate address is harmless. Done after
  // the SES step so a failed add leaves no sender pointing at a removed row.
  const existingSender = await db.query.senders.findFirst({
    where: eq(senders.accountId, accountId),
  });
  await db
    .insert(senders)
    .values({
      id: newId("snd"),
      accountId,
      sendingDomainId: id,
      fromName,
      fromEmail,
      isDefault: !existingSender,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing();

  return (await findDomain(db, accountId, id))!;
}

// Per-record live status via DoH (independent of SES) so the UI can show each
// record as "Found"/"Waiting". `requiredResolved` covers only the DKIM (verify)
// records; deliverability rows (Return-Path/DMARC) report their own status.
export function dnsFor(domain: { dnsRecordsJson: string | null }) {
  return resolveRecords(parseDnsRecords(domain.dnsRecordsJson));
}

// Re-check verification with SES (GetEmailIdentity). When VerifiedForSendingStatus
// is true the domain flips to "verified": SES's own status is authoritative. The
// admin override path remains the testing fallback.
export async function recheckSendingDomain(db: Db, accountId: string, domainId: string) {
  await enforceRateLimit(
    "domain_recheck",
    accountId,
    undefined,
    "Still checking. DNS can take a while to propagate. We're watching this automatically, so you don't have to keep refreshing.",
  );
  const row = await findDomain(db, accountId, domainId);
  // The shared sandbox row points at an identity Day3 owns and every tenant
  // sends from. A tenant's re-check must never read it into the row, and must
  // never reach ensureMailFrom or restartDkim on it.
  if (!row || row.shared) throw new HttpError(404, "Not found");

  const region = process.env.AWS_REGION;
  if (region && row.provider === "ses") {
    try {
      // Settle ownership first: a row past its grace period gets its challenge,
      // and a pending challenge has its TXT looked up, so a customer who has
      // published everything goes verified on this one check. A no-op for rows
      // that have already proven themselves.
      const owned = await prepareOwnership(db, row);
      let state = await getDomainIdentity(row.domain, region);
      // Retrofit identities created before custom MAIL FROM existed. Guard on the
      // "not_started" sentinel so we don't issue a write on every poll.
      if (state.mailFromStatus === "not_started") {
        try {
          await ensureMailFrom(row.domain, region);
          state = await getDomainIdentity(row.domain, region);
        } catch (err) {
          console.error("[domains] ensureMailFrom failed:", err);
        }
      }
      // Recover a domain SES has permanently given up on. SES stops polling for
      // the DKIM CNAMEs 72h after the identity is created and parks the status at
      // FAILED; if the records only went live afterwards, re-reading it (which is
      // all this otherwise does) returns FAILED forever. When the published
      // records provably resolve, DNS isn't the problem, so reopen SES's window.
      //
      // requiredResolved gates this to the genuinely recoverable case, so a domain
      // whose records were never added doesn't get poked on every poll. The
      // restart normally clears the condition on its own (SES re-polls the
      // already-live CNAMEs and flips to SUCCESS within about a minute); beyond
      // that, cron never sweeps failed domains, so this only runs on an explicit
      // re-check, which enforceRateLimit above already throttles.
      const live = await resolveRecords(state.records);
      if (dkimWindowClosed(state.dkimStatus, live.requiredResolved)) {
        try {
          state = await restartDkim(row.domain, region);
          // SES keeps the existing tokens when the signing config is unchanged, so
          // this is usually a no-op, but if it ever does rotate them, a domain we
          // manage the DNS for would stall again waiting on records nobody
          // published. Best-effort: never let this fail the re-check.
          if (row.dnsAutoConfigured && row.dnsZoneId) {
            try {
              await publishToCloudflare(db, accountId, row.dnsZoneId, state.records);
              // (The challenge TXT is not re-published here: it does not depend
              // on the DKIM tokens, and auto-configure already wrote it.)
            } catch (err) {
              console.error("[domains] DKIM restart: Cloudflare re-publish failed:", err);
            }
          }
        } catch (err) {
          console.error("[domains] restartDkim failed:", err);
        }
      }
      await db
        .update(sendingDomains)
        .set({ ...identityRowFields(owned, state), updatedAt: nowIso() })
        .where(
          and(
            eq(sendingDomains.id, row.id),
            eq(sendingDomains.accountId, accountId),
            eq(sendingDomains.shared, false),
          ),
        );
      const fresh = await findDomain(db, accountId, row.id);
      return {
        domain: fresh,
        dns: fresh ? await dnsFor(fresh) : { records: [], requiredResolved: false },
        registrar: await detectRegistrar(registrableRoot(row.domain)),
      };
    } catch (err) {
      console.error("[domains] SES GetEmailIdentity failed:", err);
    }
  }
  return {
    domain: row,
    dns: await dnsFor(row),
    registrar: await detectRegistrar(registrableRoot(row.domain)),
  };
}
