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
