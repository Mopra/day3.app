// Reads of the per-recipient ledger of transactional emails. Queries only; the
// writes live in transactional-recipients.ts.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client";
import { transactionalEmailRecipients, type TransactionalEmailRecipient } from "../db/schema";

/** Every recipient row of one email. Empty for an email in the old format. */
export async function listEmailRecipients(
  db: Db,
  accountId: string,
  emailId: string,
): Promise<TransactionalEmailRecipient[]> {
  return db
    .select()
    .from(transactionalEmailRecipients)
    .where(
      and(
        eq(transactionalEmailRecipients.accountId, accountId),
        eq(transactionalEmailRecipients.emailId, emailId),
      ),
    );
}

/**
 * The one recipient a provider notification is about. The only read here that
 * is not scoped by account: an SES notification carries a message id and
 * nothing else, so the row found is what names the tenant, and every query
 * after it is scoped by the account on that row.
 */
export async function findRecipientByProviderMessageId(
  db: Db,
  providerMessageId: string,
): Promise<TransactionalEmailRecipient | null> {
  const [row] = await db
    .select()
    .from(transactionalEmailRecipients)
    .where(eq(transactionalEmailRecipients.providerMessageId, providerMessageId))
    .limit(1);
  return row ?? null;
}
