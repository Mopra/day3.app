# Sending domains

How Day3 handles the domains mail is sent from: the shared sandbox domain every
account starts with, bans that follow a domain across accounts, and the patrol
that re-reads a domain after it verifies. Content review, which runs on every
send whatever the domain, is in [content-review.md](content-review.md).

## A shared-domain send must be a sandbox send

Every account is provisioned with one pre-verified sending domain on an SES
identity *we* own (`src/services/shared-domain.ts`, `SHARED_SANDBOX_DOMAIN`), so a
brand new org can mail itself before it has touched DNS. That identity's
reputation belongs to every tenant at once, so `sharedDomainSendError` refuses
anything that is not provably a sandbox send. It follows the same fail-closed
reasoning as `planSandboxMode`, and is called from `campaignSendGateError`, the
automation publish and send handler, `POST /v1/emails`, and the test-send path
(which names its own recipients, so it is restricted to org members there too).

The shared row is hidden from `listDomains` and never satisfies
`hasVerifiedDomain`: it is *our* domain, and ticking the user's own domain step
would retire the one piece of setup that lets them reach real subscribers.

Its footer carries Day3's postal address (`src/services/footer-address.ts`: one
resolver, because four render call sites would drift), which is why
`DAY3_POSTAL_ADDRESS` is required whenever the domain is configured.

An operator can cut one account off it without touching anyone else
(`sending_domains.shared_disabled_at`).

## A banned domain stays banned across accounts

Bans live in `src/services/blocked-domains.ts`. `isDomainClaimed`
(`src/services/domain-ownership.ts`) is an ownership rule, not a ban: in the
September 2026 phishing run the attacker deleted the domains from his paused
accounts (a paused account can still log in) and re-verified them on a fresh org
within the hour.

`blocked_domains` is keyed on the bare name and checked before any row is
created. `sending_domains.blocked_at` is stamped on existing rows and refused by
`sharedDomainSendError`, the one gate every send door already calls, so a ban
needs no per-door wiring. A paused account cannot delete its domains
(`DELETE /api/domains/[id]`).

Banning is a separate admin action from pausing on purpose: an honest account
paused for a stale list must keep its domain.

## Identity lifecycle

One domain is one SES identity for the whole platform, so who holds the name in
`sending_domains` and what SES holds for it have to move together. Four rules.

**Adds and releases of one name are serialized.** There is no global unique
index on `domain` (production holds one legitimate duplicate: one owner, several
accounts). `addSendingDomain` instead takes `lockSendingDomain`, a
transaction-scoped advisory lock on the name, runs `isDomainClaimed` and inserts
its row as `pending` before committing. Only then does it touch SES. A row is
never `verified` at creation; it gets there through `/check` or the cron sweep.

**An identity that already exists is reset on add.** The account that just
inserted the row is the only holder, so an identity SES already has is an orphan
from a previous holder. `createDomainIdentity(..., { resetIfExists: true })`
deletes and recreates it, which clears that holder's MAIL FROM and configuration
set. Only the add path passes the option; `scripts/setup-shared-domain.ts` and
re-checks read an existing identity as before. If any SES call in the add fails,
the row is removed again and the user is told to try again: the add fails closed.

**The reset is not proof of ownership. The challenge is.** SES reissues the same
Easy DKIM tokens whenever an identity for a domain is created, also after a
delete, so CNAMEs published for a previous holder verify the new identity too.
Every row is therefore inserted WITH an `ownership_token`, and the customer must
publish

    TXT  _day3-challenge.<domain>  =  day3-verify=<token>

The add path clears the token only when it can show the challenge is not
needed: right after the DKIM tokens are known it looks the three CNAMEs up in
public DNS (`dkimRecordsPredateClaim`, DoH with a short timeout), and if all
three are cleanly absent and SES does not already report the identity verified,
the customer is about to publish them personally, which is proof enough. If any
already resolves, a lookup fails for any reason other than a clean "no such
record", or the add crashes before it gets that far, the token stays. The TXT
value must match exactly (`txtMatchesExactly`), not merely contain the token.

That waiver expires. A token-less row that has not proven itself within 72 hours
of being added (`OWNERSHIP_GRACE_HOURS`) is given a token after all, by
`prepareOwnership`, on its next `/check` or pending sweep: the tokens are
deterministic, so the real owner republishing them later must not verify
somebody else's stale row.

`ownership_verified_at` means "this row has proven control of its domain". It is
stamped when the challenge TXT is found and the first time an unchallenged row
verifies, and migration 0044 stamped every row verified at the time. A stamped
row is never challenged again, which is how a domain that verified and later
dropped back to pending is told apart from one that never verified. For rows
that had already dropped back before the column existed, an old
`domain_verified` or `domain_verification_lost` notification for the domain
counts as the proof.

A row with a token and no `ownership_verified_at` never becomes `verified`,
whatever SES says. That is enforced in one function, `identityRowFields`
(`src/services/domain-ownership.ts`), and every writer that copies SES state
onto a row goes through it: the add path, `recheckSendingDomain`, the
auto-configure back-fill and both cron sweeps. Do not write
`state.verificationStatus` to a row directly. `prepareOwnership` runs first in
`/check`, the auto-configure back-fill and the pending sweep: it applies the
72 hour rule, looks for the TXT, and stamps `ownership_verified_at`.
The challenge record is stored first in `dns_records_json` while it is pending,
so the setup guide, the MCP domain output and Cloudflare auto-configure show and
publish it like any other required record.

**The identity is released when the last holder lets go.** `DELETE
/api/domains/[id]` and the account purge both call `releaseDomainIdentity`
(`src/services/ses-identity.ts`) after the row is gone. It takes the same lock,
re-checks that no row on any account still holds the name, and only then deletes
the identity. It is best effort and never throws: a failed release leaves an
orphan, which the next add resets and challenges. This is the only code that
deletes an identity, and it runs on the web tier too, so the web tier's AWS role
needs `ses:DeleteEmailIdentity`.

### Reserved names

`isReservedSendingDomain` is true for `day3.app`, the shared sandbox domain, the
domain of the support From address (`SUPPORT_FROM_EMAIL` / `SUPPORT_EMAIL`), and
anything in `RESERVED_SENDING_DOMAINS` (comma-separated), each with all its
subdomains. These are Day3's own identities, most of which have no
`sending_domains` row to say they are taken. A reserved name is refused when a
tenant tries to add it, and the identity delete refuses it too, so neither a
reset nor a release can take down an identity our own mail leaves from. List any
other operator-owned SES identity in `RESERVED_SENDING_DOMAINS` on both tiers.

### The shared identity is never torn down

The shared row is operator property. Its tenant cannot delete it, re-check it or
auto-configure it (all 404), the purge skips it, both sweeps exclude it, and a
"sender not verified" send failure does not flip it to `failed`. An account
deletion once deleted the shared SES identity for every tenant; the purge now
captures non-shared rows only, and the reserved check backs that up.

Nor is a tenant ever told about it. In December 2026 the verified patrol read
the shared rows while the shared identity's DKIM was briefly pending and emailed
22 workspaces that `sandbox.day3.app` had stopped working. Three layers now make
that impossible rather than unlikely, and each holds if the others are removed:

- both sweeps select `shared = false`, and their writes carry it in the WHERE;
- `identityRowFields` throws for a shared row or a reserved name, so SES state
  cannot be mapped onto one by any caller;
- `notifyAccount` (`src/services/notifications.ts`), the one function that
  writes and emails every notification, refuses the domain-status kinds
  (`domain_verified`, `domain_verification_lost`, `domain_return_path_lost`)
  for a shared row, the shared domain by name, a reserved name, or a
  notification that does not say which domain it is about. Pass `domain` when
  raising one of those kinds.

The shared identity is watched for the operator instead: every cron run calls
`checkSharedIdentity`, and when SES has no identity for the shared domain or
does not report it verified, it raises `logger.reportError` (the error sink,
`ERROR_REPORTING_DSN`) with the message "shared sandbox SES identity is not
verified", at most once every 6 hours (marker rows in `job_logs`, job type
`shared_identity_alert`).

## A domain is re-read after it verifies, not just before

SES withdraws an identity's verification when its DKIM CNAMEs stop resolving and
revokes the custom Return-Path when its MX disappears, both silently, and AWS
reports them only as account-wide Health events that carry no tenant.

`recheckPendingDomains` covers the road to verified. `recheckVerifiedDomains`
(both in `src/queue/cron.ts`) patrols what happens after, notifying the account on
a regression (`domain_verification_lost` / `domain_return_path_lost`).

Both order by `sending_domains.last_checked_at`, which is stamped on every SES
read even when nothing changed. That stamp is what rotates a bounded batch across
the whole table instead of re-reading the same rows every sweep, so do not make it
conditional on a change.

When SES answers NotFound for a row, the identity is gone and will not come
back, so the sweep marks the row `failed`, clears `provider_identity_id` (the
setup guide reads that to stop offering a retry), stamps `last_checked_at` like
any other read, and (for a row that was verified) notifies the account. The way
back is to remove the domain and add it again.

NotFound rows are collected and decided once per run. More than
`IDENTITY_GONE_MAX_PER_SWEEP` (2) in one run looks like a worker on the wrong
region or AWS account, not like that many domains vanishing: nothing is written
for any of them, nobody is notified, and one error is logged.
