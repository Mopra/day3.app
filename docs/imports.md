# Imports and suppressions

The rules for getting contacts in (CSV and provider imports) and for the one
list that must never be emptied by accident (suppressions). `PRODUCT.md` is the
product description; this file keeps the invariants and why.

## Suppression is add-only everywhere except one route

`POST /v1/suppressions` (and `addSuppressions` in `src/services/suppression.ts`)
only ever adds. The single undo is `DELETE /api/suppressions/{email}` behind a
session (the Suppressions tab of Audiences), so a leaked API key can't unblock a
bounced address to mail it.

That route clears every reason held against the address, restores contacts
marked `bounced`/`complained`/`suppressed` to `subscribed`, and **deliberately
leaves `unsubscribed` rows alone**: only the recipient reverses their own
opt-out. Global (`scope='global'`) entries are never listed to a tenant (that
would leak other accounts' recipients) and a tenant can never delete one.

## A CSV import may only assert `subscribed` or `unsubscribed`

This is the same rule the public API enforces. `parseSubscriberCsv`
(`src/lib/csv.ts`) maps a `status` column's opt-out synonyms to `unsubscribed`
(with `unsubscribed_at` for the original date), *drops* rows marked
bounced/complained/`cleaned`/`pending` into `statusSkippedRows`, and also skips
an unrecognized value: guessing `subscribed` once re-subscribed Kit's
`cancelled` rows.

Because `status` is also a common header for unrelated data ("trial"/"paid"), a
`status` column only counts as one when at least one of its values is a known
status word; otherwise it is kept as a custom field.

## Failed-import recovery

A `status='failed'` import is never auto-retried. A user re-uploads a corrected
CSV via `POST /api/audiences/[id]/imports/[importId]/retry`, which overwrites the
stored object, resets the row to `pending`, and re-enqueues `process_import`
(dedup-safe via `onConflictDoNothing`).

Operators see recent failed/dead-lettered work on the admin overview, or query
directly:

```sql
SELECT * FROM job_logs WHERE status IN ('failed','dead_letter') ORDER BY created_at DESC;
```

## Provider imports (beehiiv, Kit, Mailchimp, MailerLite)

These are `process_import` jobs with `imports.source` set to the provider id
(`src/importers/`, `src/queue/handlers/process-provider-import.ts`).

The pasted API key sits on the row AES-GCM encrypted
(`imports.source_credential`) only while the job runs:

- every terminal write NULLs it,
- `expireImportCredentials` (cron, `src/queue/cron.ts`) erases any that stall for
  24 h,
- and `listAudienceImports` never selects it.

Keep all three when you touch imports.

A provider status Day3 does not recognise maps to skip, never to `subscribed`
(the opposite of the CSV `status` column, which is free-form). Tests run the real
job against a local mock of each API (`test/importers/`).
