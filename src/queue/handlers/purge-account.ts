import { and, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import type { ObjectStore } from "../../lib/storage";
import { sendingDomains } from "../../db/schema";
import { logger } from "../../lib/logger";
import { purgeAccountData } from "../../services/account-purge";
import { releaseDomainIdentity } from "../../services/ses-identity";

type PurgeAccountMessage = { accountId: string };

type PurgeDeps = {
  db: Db;
  store: ObjectStore;
};

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// Irreversibly erases an account and everything it owns. Triggered by org deletion
// or by the last member of an org deleting their Clerk user (see the Clerk
// webhook). The DB erasure (purgeAccountData) is the authoritative, must-succeed
// step; external teardown (releasing the account's SES sending identities and
// deleting its uploaded files) is best-effort hygiene that must NEVER block or
// fail the purge (the org is gone regardless; a lingering SES identity or blob is
// tolerable, un-erased Postgres PII is not). The whole handler is idempotent, so a
// retry after a partial run re-purges cleanly.
export async function purgeAccount(message: PurgeAccountMessage, deps: PurgeDeps): Promise<void> {
  const { db, store } = deps;
  const { accountId } = message;
  const log = logger.child({ accountId });

  // Capture the account's own domains before the rows vanish, so their SES
  // identities can be released after the erasure. (Read here because the rows
  // are gone after the purge. If the job crashes before teardown, a retry
  // re-reads them only while the DB purge hasn't yet committed; a dangling
  // identity is acceptable slack, and the next add of the name resets it.)
  //
  // Never the shared sandbox row. Every account has one, and it points at the
  // single identity Day3 owns for all of them: releasing it on an account
  // deletion took the sandbox down for every tenant.
  const domains = await db
    .select({ domain: sendingDomains.domain })
    .from(sendingDomains)
    .where(and(eq(sendingDomains.accountId, accountId), eq(sendingDomains.shared, false)));

  // The authoritative erasure. Throws on failure → BullMQ retries.
  await purgeAccountData(db, accountId);

  // Best-effort external hygiene, post-erasure. Never throws. The helper is the
  // one guarded way to delete an identity: it refuses reserved names and skips
  // a domain that another account still holds a row for.
  let released = 0;
  for (const { domain } of domains) {
    if (await releaseDomainIdentity(db, domain)) released += 1;
  }
  try {
    await store.purgeAccount?.(accountId);
  } catch (err) {
    log.warn("purge: storage teardown failed", { error: errMsg(err) });
  }

  log.info("account purged", { sendingDomains: domains.length, identitiesReleased: released });
}
