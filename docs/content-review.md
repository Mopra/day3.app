# Content review

Content review is not a campaign feature. Every path that puts mail in a
stranger's inbox runs the same review engine (`src/services/risk.ts`). Campaigns
reach it through `src/queue/handlers/review-campaign.ts`; the transactional API
reaches it through `src/services/content-review.ts`.

This rule exists because it was once false: `POST /v1/emails` had no review at
all, and in September 2026 a phishing run sent 16,642 messages impersonating a
healthcare provider through it without ever creating a campaign. **If you add a
send path, it reviews content. Do not add a second engine, and do not add a path
that skips the one there is.**

Related: [review-trust.md](review-trust.md) (how often the AI pass runs on
transactional mail) and [sending-domains.md](sending-domains.md) (the shared
sandbox domain and cross-account domain bans).

## The transactional fingerprint

The transactional side reviews per **content fingerprint**, not per request (one
API call per recipient makes per-request review unaffordable). Two things about
that fingerprint are load-bearing:

- It **normalises per-recipient variation away** (tokens, addresses, digits,
  query strings) or a password-reset template would be a new shape on every send
  and the cache would never hit.
- It **includes every link and image host**, because `htmlToText` strips tags:
  without the hosts, an approved verdict would cover any email with the same
  words, and an attacker could repoint the button at a credential harvester and
  inherit the approval. Never widen the normaliser without asking what an
  attacker could hide in what it erases.

## No single phishing signal blocks: it takes a pair

In `runDeterministicRiskChecks`, two pairs block:

- `brand_impersonation` + (`credential_harvest`, `account_threat` or
  `foreign_tracking`)
- (`credential_harvest` or `account_threat`) + `disposable_cta`

`account_threat` ("your account will be suspended", "confirm your password") was
once a single-keyword hard block and refused ordinary dunning mail. Only
prohibited industries still block alone.

Each signal alone has an innocent reading that real mail depends on: every signup
confirmation says "verify your account", every newsletter links to the companies
it writes about, and a customer migrating off SendGrid pastes in a template with
the old pixel still in it. Blocking on any one of those breaks a customer's auth
flow on their first day.

The second pair was learned the hard way. Blocked on impersonation, the
attacker's third account dropped the brand link and the pixel, kept "confirm your
billing and payment information" behind a ClickFunnels button, scored `high`, and
sent 475 before the ramp stopped him.

## Exemptions for honest first-week mail

The same checks were then found refusing (and auto-pausing) honest first-week
users, so three exemptions exist, and each is argued in `risk.ts`:

- No impersonation on the shared sandbox domain (its recipients are the org's own
  members).
- An app-hosting subdomain (`*.vercel.app`, `github.io` and similar) is only
  `disposable_cta` when its tenant label does not name the *sending domain*. Never
  the From name, or `HotDoc` on `hotdoc.vercel.app` would pass.
- A sending label that is the brand plus a closed list of SaaS affixes
  (`getacme`, `acmehq`) is the brand (`isBrandVariant`). A free-form lookalike
  like `hotdoc-billing` is not.

The regressions live in `test/content-review.test.ts` under "honest first-week
mail".

## What blocks and what holds

**Campaigns block on `blocked` and hold on `high`** (paused
`paused_code='review'`, released by admin approve). Automations block on
`blocked` only.

A campaign from a **new account** (inside the ramp) is also held when the AI
names a lure or impersonation, or when a `medium` review mails a list that is
at least 80% consumer mailboxes (`src/services/new-account-hold.ts`).
Established senders' medium mail sends flagged.

## An established sender's transactional mail is never refused by a guess

Day3 is a transactional email service too. `isBlocking(review, account)` refuses:

- a **phishing pair** (`content_reviews.hard_block`, set only when the
  deterministic floor fired a pair; category `phishing_pair`) for everyone;
- any `blocked` verdict (keyword or AI) only while the account is inside the
  new-account ramp;
- `high` for nobody.

An established sender's AI or keyword `blocked` lands in the admin queue and
SENDS. This rule is what stopped Day3 dropping Exit1.dev's SSL-expiry alerts: the
model read an uptime service naming its customer's website as that service
impersonating itself, and a keyword list matched `bitcoin` inside a monitored
site called "Bitcoingo". Reputation (`src/services/health.ts`) is what polices
established senders, because it measures what recipients did.

`enforceBlockedVerdict` auto-pauses a ramped account only on a hard block: a
model guess may refuse a new account's message, never pause its workspace.

Prohibited-industry terms match whole words only (transactional mail quotes names
the sender does not choose), and the terms were picked to avoid `favicon.ico`,
"time slots" and "Order #XXX".

The AI prompt is told Day3 carries transactional mail, that notifications naming
third parties are not impersonation, and whether the From name matches the
sending domain (`fromNameMatchesSendingDomain`).

## The AI pass needs `AI_REVIEW_MODE=ai`

**The AI pass only runs when the worker has `AI_REVIEW_MODE=ai` and
`OPENROUTER_API_KEY`.** `mock` (the default in `.env.worker.example`) is
deterministic-only, and `content_reviews.raw_response_json` is NULL on every row
when that is what production is running. It was, for the whole of the September
2026 incident.

On the transactional path, how often the AI pass runs on a new shape is decided
by review trust: see [review-trust.md](review-trust.md).
