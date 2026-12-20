# Day3 Public API — v1 spec (draft)

Status: **implemented** (2026-07-06). Routes live under `app/api/v1/**`, the
shared layer under `src/api/v1/`, key management and the user-facing docs on the
**API keys** page (`app/(app)/api-keys/`, moved out of Settings 2026-07-29 —
see §4). Tests: `test/api-v1.test.ts`, `test/api-docs.test.ts`.
**Fixed 2026-07-29:** every timestamp was going out in Postgres' own text
rendering (`2026-07-29 11:37:42.401+01` — space separator, short offset, server
session timezone) rather than the ISO-8601 UTC promised in §1. `timestamptz`
columns are read in Drizzle's `mode: "string"`, so rows carry Postgres'
formatting straight through. Normalized in `src/api/v1/serialize.ts` (the
row → public-shape boundary); pagination cursors keep the raw column value.
Regression-pinned in `test/api-migration-flow.test.ts`.

**Added 2026-08-04: transactional email sending** (§2.0) — `POST /v1/emails`
plus its read endpoints, with a free-tier sandbox mode. Tests:
`test/transactional.test.ts`, `test/transactional-webhook.test.ts`.

**Changed 2026-12-20: one provider message per recipient** (§2.0). An email
with several `to` addresses used to be one message whose To header listed them
all. Each recipient now gets their own message, addressed only to them. Same
request, same single email id. Visible differences: recipients no longer see
each other, `GET /v1/emails/{id}` adds `recipients` and an `email` on each
event, and the `email.sent` / `email.failed` webhooks fire once per recipient.
Tests: `test/transactional-per-recipient.test.ts`.

Known deviations from the draft: contact `created_at`
backdating (open question 3) is not implemented; suppression GET lists only the
account's own entries (the single-email check also consults global entries).
Scope: transactional sending (§2.0), plus Audiences and everything inside them
(contacts, fields, segments, topics).
Goal: make migrating an audience from Resend / Mailchimp trivially easy, give
developers a Resend-grade DX with the migration gaps fixed (bulk upsert,
custom fields, suppression-state import), and let an app send its operational
email through the same verified domain as its newsletter.

Out of scope for v1: domains/senders, OAuth. These get their own spec later;
nothing below should paint us into a corner on them.

**Added 2026-08-15: customer-facing webhooks** — `/v1/webhooks` (+ `/{id}`,
`/{id}/deliveries`) manage the endpoints Day3 POSTs delivery, bounce, complaint
and suppression events to. Gated on a second scope, `webhooks:manage`, reads
included: an endpoint is a standing feed of every address the account mails, and
the delivery log names the recipient of every event. The signing secret is
returned once by `POST` and has no other API representation — reveal and rotate
stay in the app UI. Receiver contract and the signature algorithm:
`docs/webhooks.md`; product description: `PRODUCT.md §6.16`. Tests:
`test/webhooks.test.ts`, `test/v1-webhooks-route.test.ts`,
`test/webhook-signature.test.ts`, `test/webhook-url.test.ts`.

**Added 2026-09-08: automations** (§2.7): `GET /v1/automations` lists the
workspace's flows and `POST /v1/automations/{id}/enroll` puts one contact into a
live one from the caller's own backend ("trial started", "feature never used").
Enrolling is gated on a third scope, `automations:enroll`: it puts mail in a
stranger's inbox on the flow's own schedule. The graph, settings and enrollment
list stay app-only in Phase 1 (`docs/automations-design.md` §9). Tests:
`test/automations-api.test.ts`, `test/automations-service.test.ts`.

---

## 1. Fundamentals

### Base URL & versioning

```
https://go.day3.app/api/v1
```

(The app — and therefore the API — is served from `go.day3.app`; the apex
`day3.app` is the marketing site. The in-app docs derive this from the current
origin, so they are always right; this line is the one that can go stale.)

- Version in the path. `v1` is stable once shipped; breaking changes → `v2`.
- Additive changes (new fields, new endpoints, new enum values on *output*) are
  not breaking and can land in v1. Clients must ignore unknown response fields.
- Lives in `app/api/v1/**` — a separate namespace from the session-authenticated
  internal routes under `app/api/**`, which stay private and unversioned.

### Authentication — API keys

The internal API authenticates with Clerk session cookies; the public API uses
bearer keys:

```
Authorization: Bearer day3_live_x7Kj9mP2...
```

- **Format**: `day3_<env>_<40 chars base62>` where env is `live` or `test`.
  The prefix makes keys machine-identifiable in secret scanners (GitHub secret
  scanning partner format later).
- **Storage**: only a SHA-256 hash is stored; the full key is shown once at
  creation. First 8 chars after the prefix stored in plaintext for display
  ("`day3_live_x7Kj9mP2…`") in the settings UI.
- **Scoping**: a key belongs to one account (org). `requireApiKey()` resolves
  key → account and returns the same `AccountContext` shape as
  `requireAccount()` (src/api/context.ts), so services are reused unchanged and
  the account-scoping hard rule holds identically.
- **Schema**: new `api_keys` table — `id`, `account_id`, `name`, `key_hash`,
  `key_prefix`, `created_by` (Clerk user id), `last_used_at` (updated at most
  once/minute to avoid write amplification), `revoked_at`, `created_at`.
- **Scopes**: the base grant covers reading and writing content (audiences,
  contacts, fields, segments, topics, campaign drafts). Three opt-in scopes
  exist, each for an action whose blast radius leaves the account and cannot be
  undone: `campaigns:send` (send or schedule a campaign), `webhooks:manage`
  (endpoints are a standing feed of every address mailed), and
  `automations:enroll` (enrolling someone commits to sending them a whole flow).
  Scopes are chosen when a key is minted and never edited; a key without one gets
  `403 insufficient_scope` naming the fix. See `src/api/v1/scopes.ts`.
- **Management**: keys are created/revoked in the web app on the **API keys**
  page, admin-role only. No key-management endpoints in the public API itself (a
  key must not be able to mint keys).
- `test` keys: reserved in the format from day one, not implemented in v1
  (no sandbox mode yet). Rejected with a clear error if used.

### Request/response conventions

- JSON in, JSON out (`Content-Type: application/json`), UTF-8.
- All ids are strings with type prefixes (existing `newId` convention):
  `aud_…`, `sub_…`, `seg_…`, `top_…`, `fld_…`.
- Timestamps: ISO-8601 UTC (`2026-07-06T12:00:00.000Z`).
- Field naming: `snake_case` in the public API (matches Resend/Stripe
  conventions and survives non-JS clients well). Internal camelCase is mapped
  at the route layer by explicit serializers — **never** raw Drizzle rows out.
- Deletes return `200` with `{ "id": "...", "deleted": true }` (not 204 — a
  body confirms what was deleted and is friendlier to naive HTTP clients).

### Errors

One envelope everywhere:

```json
{
  "error": {
    "code": "contact_already_exists",
    "message": "A contact with this email already exists in this audience.",
    "request_id": "req_8fk2..."
  }
}
```

- `code` is the stable machine contract; `message` is human-readable and may
  change. Optional `param` field when a specific input field is at fault.
- `request_id` is always present (extends the existing correlation-id plumbing
  in `src/api/http.ts` from 500s to all error responses).

| HTTP | codes (non-exhaustive) |
|------|------------------------|
| 400 | `invalid_request`, `invalid_email`, `invalid_filter`, `batch_too_large` |
| 401 | `invalid_api_key`, `revoked_api_key` |
| 403 | `plan_limit_reached` (free-tier 500-subscriber cap), `test_keys_not_supported`, `sending_not_approved` (see "Sending approval" below) |
| 404 | `not_found` (also returned for cross-account ids — never 403, don't leak existence) |
| 409 | `contact_already_exists`, `email_suppressed`, `idempotency_conflict` |
| 422 | `immutable_field` (e.g. changing a field's `key`) |
| 429 | `rate_limit_exceeded` (with `Retry-After`) |
| 500 | `internal_error` |

### Pagination

Cursor-based on every list endpoint (internal offset pagination is not exposed
— offsets break under concurrent writes, which is exactly the migration case):

```
GET /v1/audiences/aud_123/contacts?limit=100&after=sub_01h...
```

```json
{ "data": [ ... ], "has_more": true, "next_cursor": "sub_01h..." }
```

- `limit`: 1–100, default 50. `after`: opaque cursor from `next_cursor`.
- Stable ordering: `created_at DESC, id DESC` (cursor encodes both).

### Idempotency

Mutating endpoints (`POST`) accept an optional header:

```
Idempotency-Key: <client-generated, ≤255 chars>
```

- Scope: per account + endpoint. Replay within 24h returns the stored original
  response (same status + body) with `Idempotency-Replayed: true`.
- Same key with a **different** request body → `409 idempotency_conflict`.
- Backed by a small `idempotency_keys` table (Postgres, not Redis — must
  survive worker/Redis restarts; swept by the existing cron).
- The key row is a **claim**, written before the handler runs, so two
  *concurrent* requests with one key resolve to exactly one execution: the
  loser gets `409 idempotency_conflict` ("already in progress") and should
  retry in a moment. A claim abandoned by a crashed request is taken over
  after 5 minutes. `POST /v1/emails` completes its claim in the same
  transaction that writes the email row, so a crash mid-request either leaves
  no email (the retry re-executes) or an email whose response the retry
  replays — never a duplicate send.
- `PATCH`/`DELETE` are naturally idempotent and don't need the header.

### Rate limits

- Default: **10 requests/second** per account (sliding window, Redis — the
  worker's Redis is already provisioned), burst 20.
- Batch endpoints count as 1 request — this is the point: migrating 50k
  contacts is 50 batch calls, not 50k singles.
- Headers on every response: `RateLimit-Limit`, `RateLimit-Remaining`,
  `RateLimit-Reset` (IETF draft names), plus `Retry-After` on 429.

### Plan gating

The public API enforces exactly the same rules as the app (hard rule #5):

- Free tier (`free_org`): full API access, but subscriber writes respect the
  500-subscriber cap via `subscriberHeadroom` → `403 plan_limit_reached`.
  Batch requests that would cross the cap are rejected **whole** (never
  partially applied against a cap) with the headroom in the error message.
- Sending (`POST /v1/emails`) is gated by `planCanSend`, with a deliberate
  carve-out: a free org sends in **sandbox mode** — real sends, but only to
  addresses of its own organization's members, on a small monthly allowance
  (`SANDBOX_MONTHLY_ALLOWANCE`). Responses carry `"sandbox": true`. Recipients
  outside the org are `403 sandbox_recipient_not_allowed`; exhausting the
  allowance is `403 plan_limit_reached`. Upgrading lifts both with no code
  change. Transactional sends draw from the same monthly email allowance as
  campaigns.

### Sending approval

Every new workspace is approved by a person before it may send to anyone outside
its own organization, on any plan (`docs/sending-approval.md`). Until then every
endpoint that puts mail in a stranger's inbox answers

```json
{ "error": { "code": "sending_not_approved",
             "message": "This workspace is not yet approved to send ... https://go.day3.app/approval",
             "request_id": "req_..." } }
```

with HTTP `403`:

- `POST /v1/emails`, unless the send is a sandbox send (a free org mailing its
  own members), which stays open.
- `POST /v1/campaigns/{id}/send` and `POST /v1/campaigns/{id}/schedule`. A free
  org's sandbox campaign stays open.
- `POST /v1/automations/{id}/enroll`, unless the automation runs in sandbox mode.
  Refused before the contact is created, so a refused enroll changes nothing.
- `POST /v1/campaigns/{id}/test` when a recipient is not a member of the
  organization.

The code is terminal until an operator decides: retrying does not help. The
message carries the URL of the request form in the app. Everything that sends no
mail (audiences, contacts, fields, segments, topics, suppressions, campaign
drafts, domains) is unaffected. The MCP server returns the same message, and
`day3_context` reports it as `send_blocked_reason`.

---

## 2. Resources

Naming: internally these rows are `subscribers`; the public API says
**`contacts`** (matches the UI's Contacts tab and Resend/Mailchimp vocabulary).

### 2.0 Emails (transactional sending)

`POST /v1/emails` · `GET /v1/emails` · `GET /v1/emails/{id}`

The app's operational email — password resets, receipts, magic links.
Resend-compatible request shape. Implementation: `app/api/v1/emails/**`,
worker job `src/queue/handlers/send-transactional.ts`; product docs in
`PRODUCT.md §6.15`.

**`POST /v1/emails`** — request:

```json
{
  "from": "Acme <notifications@updates.acme.com>",
  "to": ["jane@example.com"],
  "subject": "Reset your password",
  "html": "<p>…</p>",
  "text": "…",
  "reply_to": "support@acme.com",
  "list_unsubscribe": "https://acme.com/u/eyJ0…",
  "headers": { "X-Entity-Ref-ID": "abc" },
  "tags": { "type": "password-reset" }
}
```

- `from`, `to`, `subject`, and at least one of `html` / `text` are required.
- `from` accepts a bare address or `"Name <addr>"`, and must be on a **verified
  sending domain** of the account — any local-part works, no pre-created sender
  needed. Otherwise `403 domain_not_verified`.
- `to` is a string or an array of up to **10** addresses. The call creates ONE
  email (one `eml_…` id), and Day3 delivers it as one message per recipient,
  each addressed to that recipient alone. Recipients do not see each other in
  the To header, and a reply-all reaches only the sender. (Until 2026-12-20 it
  was a single message listing every address. It changed because a spam report
  on a shared message names every recipient of it, and the provider counts a
  complaint for each.) More than 10 is a
  `400 invalid_request` that states the limit: send one request per recipient,
  or use a campaign to reach a list. Addresses are canonicalized and
  de-duplicated; each one counts against the monthly allowance, the new-account
  daily ramp and the reputation math.
- `list_unsubscribe`: an absolute **https** URL, no embedded credentials. We
  build the RFC 8058 header pair from it (`List-Unsubscribe: <url>` plus
  `List-Unsubscribe-Post: List-Unsubscribe=One-Click`), which is why those two
  header names stay reserved: this field is the only door to them, and it means
  the bracket and One-Click forms are correct by construction rather than by
  each caller getting them right. Omit it for genuinely transactional mail — a
  password reset carries no unsubscribe. Set it for anything bulk-shaped
  (outreach with a real opt-out, an operational digest, a one-off
  announcement), where one-click is a deliverability requirement at Gmail and
  Yahoo and a legal one under CAN-SPAM. The URL must answer both `POST` (the
  mail client, no body) and `GET` (a human clicking the visible link).
- `headers`: up to 20. Reserved names are rejected with `400` —
  everything derived from the body (`from`/`to`/`subject`/`reply-to`/…), MIME
  plumbing, auth/trace headers (`DKIM-Signature`, `Authentication-Results`,
  `ARC-*`, `Received`, `Sender`, `Resent-*`), the unsubscribe headers, our
  `X-Account-ID` / `X-Transactional-Email-ID`, and any `X-SES-*`.
- Control characters are rejected in `subject`, header values, and addresses;
  a display name may not contain `< > " \` (header-injection defense).
- Aggregate size ceiling across html + text + headers + tags:
  `MAX_TOTAL_BYTES` (1.5 MB of UTF-8).
- Sending has its own rate bucket (`transactional_send`, default 120/min per
  account) inside the general API limit.

Response — the Email object, `202`-in-spirit but returned as `200`:

```json
{
  "id": "eml_…", "object": "email",
  "from": "Acme <notifications@updates.acme.com>",
  "to": ["jane@example.com"],
  "reply_to": null,
  "list_unsubscribe": null,
  "subject": "Reset your password",
  "status": "queued",
  "error": null,
  "tags": { "type": "password-reset" },
  "sandbox": false,
  "created_at": "2026-08-04T08:00:00.000Z",
  "sent_at": null, "delivered_at": null,
  "bounced_at": null, "complained_at": null
}
```

`status` walks `queued` → `sent` → `delivered`, or ends at `bounced`,
`complained`, `failed`, `suppressed`. Delivery is asynchronous (a
top-priority worker job: a transactional send never waits behind a campaign
drain) and normally completes within seconds. The internal `sending` state is
reported as `queued`.

With several recipients, the email's `status` is a summary of theirs
(`deriveEmailStatus` in `src/services/transactional-status.ts`):

- `queued` while any recipient is still waiting to be sent.
- Then the recipients the provider accepted decide it: `complained` if any of
  them complained, else `bounced` if any hard-bounced, else `delivered` once
  every one of them was delivered, else `sent`.
- `failed` or `suppressed` only when no recipient was sent at all
  (`suppressed` when every one was on the provider's suppression list).

A partial failure is therefore not hidden behind `sent`: `error` reads
`"1 of 3 recipients were not sent: bad@example.com (reason)"`, and the detail
endpoint lists every recipient. With one recipient nothing changed: the email's
status and error are that recipient's.

**`GET /v1/emails/{id}`** adds two fields:

- `recipients`: the outcome per address, in `to` order:
  `[{ "email": "jane@example.com", "status": "delivered", "error": null }]`,
  with the same status words as the email. `null` for an email sent before
  2026-12-20 as a single shared message, where one address cannot be told from
  the rest.
- `events`: the delivery timeline
  (`[{ "type": "sent", "email": "jane@example.com", "created_at": … }, { "type": "delivery", … }]`),
  fed by the SES/SNS webhook. Each recipient has its own `sent` event, and
  `email` says which recipient an event is about (`null` on a few old rows).

Webhooks follow the same shape: every `email.*` event for a transactional
email is about one recipient (`data.email`) and carries that recipient's own
`provider_message_id`. `email.sent` and `email.failed` fire once per recipient,
where they used to fire once per email. **`GET /v1/emails`** lists newest-first with cursor
pagination and `?status=queued|sent|delivered|bounced|complained|failed|suppressed`.

Suppression semantics differ from campaigns on purpose: a hard bounce,
complaint, or provider suppression blocks the send (`400 email_suppressed`),
but an **unsubscribe does not** — opting out of a newsletter must never block
a password reset. Bounces and complaints on transactional mail feed the
suppression list and count toward the account's reputation auto-pause exactly
like campaign sends.

Bodies (`html`/`text`) are pruned after
`TRANSACTIONAL_BODY_RETENTION_DAYS` (30); the metadata row is kept, and the
API/UI report the content as expired rather than empty.

### 2.1 Audiences

`GET /v1/audiences` · `POST /v1/audiences` · `GET /v1/audiences/{id}` ·
`PATCH /v1/audiences/{id}` · `DELETE /v1/audiences/{id}`

**Object**

```json
{
  "id": "aud_abc123",
  "object": "audience",
  "name": "Product newsletter",
  "contact_counts": { "subscribed": 4210, "unsubscribed": 130, "total": 4402 },
  "created_at": "2026-01-15T09:30:00.000Z",
  "updated_at": "2026-06-01T14:00:00.000Z"
}
```

- `POST` body: `{ "name": string (1–100) }`.
- `contact_counts` appears on `GET /{id}` only (list omits it — it's a count
  query per row).
- `DELETE` deletes the audience **and all contacts, fields, segments, topics in
  it** (matches internal behavior). Irreversible; documented loudly.

### 2.2 Contacts

```
GET    /v1/audiences/{audience_id}/contacts            list (+ filters)
POST   /v1/audiences/{audience_id}/contacts            create (or upsert)
POST   /v1/audiences/{audience_id}/contacts/batch      bulk create/upsert  ← the migration endpoint
GET    /v1/audiences/{audience_id}/contacts/{id_or_email}
PATCH  /v1/audiences/{audience_id}/contacts/{id_or_email}
DELETE /v1/audiences/{audience_id}/contacts/{id_or_email}
```

**Addressing**: `{id_or_email}` accepts a `sub_…` id **or** a URL-encoded email
(`…/contacts/jane%40acme.com`). Email is unique per audience (existing unique
index), so this is unambiguous — and it removes the "look up the id first"
round-trip that makes Resend/Mailchimp migrations painful.

**Object**

```json
{
  "id": "sub_xyz789",
  "object": "contact",
  "email": "jane@acme.com",
  "first_name": "Jane",
  "last_name": "Doe",
  "attributes": { "company": "Acme", "plan": "pro" },
  "status": "subscribed",
  "source": "api",
  "topics": null,
  "created_at": "2026-03-10T08:00:00.000Z",
  "updated_at": "2026-07-01T10:00:00.000Z"
}
```

- `attributes`: flat string→string bag, ≤50 keys, key matches the existing
  `FIELD_KEY_RE`, value ≤500 chars. **Unknown keys auto-register** in the
  audience's field registry (same behavior as CSV import / manual add) — no
  pre-declaring fields, unlike Mailchimp merge fields.
- `status` (writable subset): `subscribed` (default) and `unsubscribed` on
  create — **suppression-state import is first-class** so a migrating sender
  can carry over opt-outs and never re-mail them. `bounced` / `complained` /
  `suppressed` / `pending` are read-only (owned by the delivery pipeline and
  double opt-in flow). PATCH may flip `subscribed` ↔ `unsubscribed` only.
- `topics` on the contact object is `null` unless requested with
  `?expand=topics` (then: effective per-topic subscription map, defaults
  applied — see §2.5).
- `source` is set to `"api"` for API-created contacts.

**Create — `POST …/contacts`**

```json
{
  "email": "jane@acme.com",           // required
  "first_name": "Jane",
  "last_name": "Doe",
  "attributes": { "company": "Acme" },
  "status": "subscribed",             // or "unsubscribed" (migration)
  "unsubscribed_at": "2025-11-02T10:00:00.000Z"  // optional, only with status=unsubscribed
}
```

Query param `?upsert=true` switches conflict behavior:

| | email is new | email exists |
|---|---|---|
| default | `201` created | `409 contact_already_exists` |
| `upsert=true` | `201` created | `200` updated (merge semantics below) |

Upsert merge: provided fields overwrite; `attributes` is a **shallow merge**
(provided keys overwrite, absent keys survive, `null` value deletes a key).
Same semantics on PATCH.

Suppression check: an email on the account's suppression list → `409
email_suppressed` (identical to the internal route).

**Batch — `POST …/contacts/batch`**

The migration workhorse. Up to **1,000 contacts** per call, each item the same
shape as single create; top-level `"upsert": true|false` applies to all items.

```json
{
  "upsert": true,
  "contacts": [ { "email": "a@x.com", ... }, { "email": "b@y.com", ... } ]
}
```

Response `200` (even with item failures — per-row results, no all-or-nothing):

```json
{
  "object": "batch_result",
  "summary": { "created": 940, "updated": 55, "failed": 5 },
  "results": [
    { "index": 0, "status": "created", "id": "sub_..." },
    { "index": 1, "status": "updated", "id": "sub_..." },
    { "index": 2, "status": "failed",
      "error": { "code": "invalid_email", "message": "..." } }
  ]
}
```

- Whole-request rejections (nothing applied): >1,000 items
  (`400 batch_too_large`), duplicate emails **within** the payload
  (`400 invalid_request`, offending indexes listed), free-tier cap would be
  crossed (`403 plan_limit_reached`).
- Per-item failures: invalid email, suppressed email, non-upsert conflict.
- Executed synchronously in chunked multi-row inserts (existing 65535-bound-
  params rule) — 1,000 rows is comfortably one transaction. Field
  auto-registration runs once over the union of attribute keys.
- With `Idempotency-Key`, a network-failed batch can be retried safely — this
  plus per-row results is what makes a migration script dumb-simple:
  `while (page = fetch_from_old_provider()) day3.batch(page)`.
- Rationale for sync-over-async: 1,000-row inserts are fast; an async job
  handle would force every migration script to poll. The async path already
  exists for huge sets (CSV import); if we later expose it, it becomes
  `POST …/imports`, a separate resource, not a mode of this endpoint.

**List filters**: `?status=`, `?email=` (exact match), `?segment_id=`
(live segment evaluation, same as internal), plus cursor pagination.

**Delete** removes the row (GDPR erasure). Docs note: to stop mailing someone
*without* erasing them, PATCH `status=unsubscribed` instead.

### 2.3 Fields

```
GET/POST  /v1/audiences/{audience_id}/fields
GET/PATCH/DELETE /v1/audiences/{audience_id}/fields/{id_or_key}
```

**Object**

```json
{
  "id": "fld_123",
  "object": "field",
  "key": "company",
  "label": "Company",
  "type": "text",            // "text" | "number" | "date"
  "fallback": null,
  "created_at": "...", "updated_at": "..."
}
```

- `key` is immutable (renaming would orphan stored attribute values) —
  PATCH with `key` → `422 immutable_field`.
- Explicit `POST` is mostly for setting `label`/`type`/`fallback` up front;
  fields also appear automatically when contacts arrive with new attribute
  keys (auto-registration).
- `DELETE` removes the registry row only; stored values in contact
  `attributes` are untouched (matches internal semantics; documented).
- Addressable by `fld_…` id or by `key`.

### 2.4 Segments

```
GET/POST  /v1/audiences/{audience_id}/segments
GET/PATCH/DELETE /v1/audiences/{audience_id}/segments/{id}
GET       /v1/audiences/{audience_id}/segments/{id}/contacts   (live members, paginated)
```

**Object**

```json
{
  "id": "seg_456",
  "object": "segment",
  "name": "Pro-plan customers",
  "filter": {
    "match": "all",
    "conditions": [
      { "field": "plan", "op": "equals", "value": "pro" },
      { "field": "company", "op": "is_set" }
    ]
  },
  "created_at": "...", "updated_at": "..."
}
```

- `filter` is the existing `SegmentFilterSchema` (`src/lib/segment-filter.ts`)
  verbatim — it becomes **public contract**: `match: "all"|"any"`, 1–10
  conditions, ops `equals | not_equals | contains | not_contains | is_set |
  is_not_set | greater_than | less_than`, `field` = `email` / `first_name` /
  `last_name` or any custom key. Any future op additions are additive
  (accepting new ops in, never removing).
- Segments are live filters — membership is computed at read time, never
  materialized. `…/contacts` returns current matches with standard pagination.
- Invalid filter → `400 invalid_filter` with the offending condition index.

### 2.5 Topics

```
GET/POST  /v1/audiences/{audience_id}/topics
GET/PATCH/DELETE /v1/audiences/{audience_id}/topics/{id}

GET   /v1/audiences/{audience_id}/contacts/{id_or_email}/topics
PATCH /v1/audiences/{audience_id}/contacts/{id_or_email}/topics
```

**Topic object**

```json
{
  "id": "top_789",
  "object": "topic",
  "name": "Product updates",
  "description": "Release notes and changelogs",
  "default_subscribed": true,
  "created_at": "...", "updated_at": "..."
}
```

**Contact topic subscriptions** — `GET …/{id_or_email}/topics` returns the
*effective* state (explicit rows overlaid on defaults):

```json
{
  "data": [
    { "topic_id": "top_789", "name": "Product updates",
      "subscribed": false, "is_default": false },
    { "topic_id": "top_790", "name": "Promotions",
      "subscribed": true,  "is_default": true }
  ]
}
```

`PATCH` takes a partial map and records explicit deviations (absent topics
untouched — matches the internal sparse-row model):

```json
{ "topics": { "top_789": false, "top_790": true } }
```

This lets a Mailchimp migration carry over group/interest opt-ins in one call
per contact — or via the batch endpoint's optional per-contact
`"topics": { ... }` key (same shape, applied after upsert).

### 2.6 Suppressions (account-level)

```
GET  /v1/suppressions
GET  /v1/suppressions/{email}    → 200 (suppressed, with reason) | 404
POST /v1/suppressions            add entries (guardrailed — see below)
```

Not audience-scoped (suppression is account-wide). Reads let a migration
script check *why* a batch item failed with `email_suppressed` and let senders
audit their list.

**Writes are allowed** — importing the old provider's suppression list
(hard bounces, complaints, global unsubscribes) protects Day3's SES sender
reputation as much as the customer's: without it, their first send re-mails
addresses that already bounced or complained elsewhere. A suppression write is
account-wide and close to irreversible in practice, so it's the API's biggest
foot-gun (posting the wrong file — e.g. the full contact list instead of the
suppression export — silently makes the whole audience unmailable). Guardrails:

```json
{
  "reason": "bounced",              // required: "unsubscribed" | "bounced" | "complained"
  "emails": ["a@x.com", "b@y.com"]  // ≤1,000 per call
}
```

- **`reason` is required and explicit** — no default. It's stored per entry
  and shown in the app, so an accidental import is attributable and auditable.
- Response echoes the blast radius so scripts (and humans) can sanity-check:
  `{ "added": 950, "already_suppressed": 45, "invalid": 5,
     "total_suppressed_before": 200, "total_suppressed_after": 1150 }`.
- **API writes are add-only.** No `DELETE /v1/suppressions/{email}` in v1 —
  un-suppression is a deliberate act done in the app UI (the **Suppressions**
  page: per-address, with the entry's reason and source visible, via
  `DELETE /api/suppressions/{email}` behind a session), so a scripting mistake
  is recoverable but can't be script-reverted in bulk (and a compromised key
  can't unsuppress bounced addresses to force-mail them). That path also
  restores contacts marked `bounced`/`complained`/`suppressed` to `subscribed`,
  and deliberately leaves self-service unsubscribes alone.
- Entries created via API are tagged `source: "api:<key id>"` (app-created ones
  are `"app"`), and the Suppressions page shows which is which. A batch
  "undo this import" over exactly those rows is still open — today the undo is
  per-address.
- `Idempotency-Key` supported, same semantics as contact batch.
- Suppressing an email does **not** delete existing contact rows; those
  contacts simply become unmailable (and batch/create for that email returns
  `409 email_suppressed`), matching internal behavior.

### 2.7 Automations

```
GET  /v1/automations                    list, newest first; ?status=, ?limit=, ?after=
POST /v1/automations/{id}/enroll        enroll one contact (scope: automations:enroll)
```

An automation is a published flow (welcome series, trial onboarding) that a
contact runs through on the flow's own schedule. The canvas, settings, versions
and enrollment list are app-only in Phase 1; the API exposes exactly what an
integrator needs to fire a flow from their own backend.

Automation object:

```json
{
  "id": "aut_...", "object": "automation",
  "name": "Trial onboarding",
  "status": "active",              // draft | active | paused | archived
  "trigger": "api",                // audience_join | api
  "audience_id": "aud_...",
  "live_version": 2,               // null until first published
  "sandbox": false,                // true when published by a free org (members only)
  "created_at": "2026-09-01T08:00:00.000Z",
  "updated_at": "2026-09-08T10:00:00.000Z"
}
```

`trigger` says whether the flow also starts on its own: `audience_join` fires as
people become subscribed in the audience, `api` only when this endpoint (or the
app's manual enroll) is called. Both accept `/enroll`. The list needs no scope
(it names flows, not people) and hides `archived` unless `?status=archived`.

**`POST /v1/automations/{id}/enroll`** requires the `automations:enroll` scope.

```json
{ "email": "jane@acme.com",
  "attributes": { "trial_ends": "2026-09-15", "plan": "trial" } }   // optional
```

- The contact must be `subscribed` in the automation's audience. When
  `attributes` is present the contact is created (or, if it exists, its
  attributes shallow-merged) first, under exactly the rules of
  `POST /v1/audiences/{id}/contacts?upsert=true`: keys auto-register as fields,
  a `null` value deletes a key, a suppressed address is `409 email_suppressed`,
  and a new contact counts against the free-tier cap (`403 plan_limit_reached`).
  Without `attributes` a missing contact is reported, never created, so enrolling
  can never quietly grow a list.
- The automation must be `active`; anything else is `409 invalid_request` with a
  message saying to publish or resume it in Day3.
- Response `200`:

```json
{ "object": "enrollment_result", "outcome": "enrolled", "enrollment_id": "aen_..." }
```

`outcome` is one of `enrolled`, `already_enrolled` (re-entry mode refused a
second run), `not_subscribed` (missing, unsubscribed, bounced or pending in the
audience), `suppressed`, `entry_filter_no_match`, `sandbox_not_member` (a free
org may only enroll its own members), `automation_not_active`, `wrong_audience`.
Only `enrolled` made a row; every other outcome is a `200` because the request
was valid and the answer is data, not an error.

- `Idempotency-Key` supported. A retried enroll with the same key replays the
  stored outcome rather than evaluating re-entry a second time.
- Enrollment emails draw on the plan's monthly email allowance through the same
  `reserveQuota()` as campaigns; the free tier runs the flow in sandbox mode.

---

## 3. What we deliberately do better than Resend / Mailchimp

| Pain point | Resend | Mailchimp | Day3 v1 |
|---|---|---|---|
| Bulk import | none — 1 contact/request at 2 req/s | batch API exists but async + awkward | 1,000/call sync batch, per-row results, idempotent retry |
| Upsert | no — GET id first, then PATCH | `PUT` with MD5(email) as id | `?upsert=true` + address by plain email |
| Custom fields | not supported | pre-declared merge fields, nested ceremony | free-form `attributes`, auto-registered |
| Bring opt-out state | no | partial (`unsubscribed` on import is fiddly) | `status: "unsubscribed"` first-class on create/batch |
| Bring suppression list (bounces/complaints) | no | no | `POST /v1/suppressions`, guardrailed (§2.6) |
| Contact id | ULID | MD5 of lowercased email | prefixed id **or** email, both addressable |
| Segments over API | not supported | complex, half-documented | full CRUD + live members endpoint |

---

## 4. Implementation notes (non-normative)

- New: `api_keys` + `idempotency_keys` tables (one migration; remember
  `db:generate` **and** `db:migrate`), `requireApiKey()` in `src/api/context.ts`,
  `src/api/v1/serialize.ts` (row → public shape), error-envelope helper
  extending `HttpError` with a `code`, Redis sliding-window rate limiter,
  Settings → API keys UI.
- Routes reuse existing services (`subscriber-limit`, `suppression`,
  `audience-fields`, `segment-filter`) — the v1 layer is auth + validation +
  serialization, not new business logic. The batch endpoint is the only
  substantial new service code.
- Tests: vitest + pglite as usual; key auth gets its own suite (hashing,
  revocation, cross-account 404s).
- ~~Docs site~~ — **shipped as the API keys page instead** (2026-07-29). For a
  migration-focused API the docs *are* the product, but a static docs site is the
  wrong shape: the assets people need are account-specific. `app/(app)/api-keys/`
  puts them directly under the key list, built by `src/lib/api-docs.ts` and
  filled in with the caller's real audience id and base URL:
  - quickstart (base URL → `export DAY3_API_KEY=…`, prefilled with the key just
    minted, held in memory only → verification request),
  - **AI-assistant prompts** — *integrate*, *migrate from another provider*,
    *keep my users in sync* — each with the complete reference appended, plus the
    reference alone as Markdown for a repo's `AGENTS.md`/`CLAUDE.md`. This
    replaces the planned per-provider migration guides: one prompt covers every
    source, because the assistant reads the user's actual export.
    **Prompts never embed a live key** — they instruct the assistant to read
    `DAY3_API_KEY` from the environment, since prompts get pasted into
    third-party chat tools.
  - cURL/JS/Python snippets for the five common tasks, and an endpoint map.
  - a **subscriber-cap warning** on capped plans, from
    `GET /api/account/subscriber-limit` (its own endpoint, not a field on
    `/api/account` — the app shell fetches that on every navigation and this
    needs a `count(*)`). The cap rejects an oversized import *whole* on the
    first batch, so the page states the exact headroom before anything is
    copied, and the same figure goes into the prompts' ground rules so the
    assistant counts source rows up front instead of reacting to a 403.
  `test/api-docs.test.ts` guards the two invariants: no snippet may carry a live
  key, and every `route.ts` under `app/api/v1/**` must appear in the reference —
  so a new endpoint can't ship undocumented.
  `test/subscriber-limit-route.test.ts` pins the headroom figure to what the
  write path enforces (all rows, every status, whole account) — a warning that
  disagreed with enforcement would be worse than none.
- `PRODUCT.md` gets a Public API section in the same PR that ships this.

### 4.1 The MCP server and Day3 Markdown

- The MCP server (`app/api/mcp`, `src/mcp/`) speaks the protocol directly rather
  than via the reference SDK. It is tools-only, so every exchange is one JSON-RPC
  request in, one JSON response out, and the SDK's transport wants Node req/res
  plus a session store. It is stateless: no session id, and every request
  re-authenticates. It accepts the same bearer key the REST API uses, or a Clerk
  OAuth access token carrying the same scope names (`src/mcp/auth.ts`); both
  resolve to one account and one grant.
- Campaign bodies written over the API arrive as **Day3 Markdown**
  (`src/lib/campaign-markdown.ts`) and are converted to real builder sections, so
  an externally-authored email stays editable in the composer.
  `markdownToSections` output is email-safe *by construction* (text is
  `escapeHtml`'d, only allowlisted tags are emitted) and must NOT be passed
  through `sanitizeHtml`: that pass double-escapes `&` in URLs. The one exception
  is the `:::html` passthrough, which is author-supplied and is sanitized.

## 5. Open questions

1. ~~**Key management UI placement**~~ — **resolved: a dedicated page**
   (2026-07-29). `/api-keys`, its own sidebar item below Billing. Settings keeps
   a one-line pointer. It outgrew a settings section the moment the docs moved
   in with it, and it's where webhooks will land when they ship.
2. ~~**Suppression writes**~~ — **resolved: allowed with guardrails** (required
   explicit `reason`, add-only via API with un-suppression reserved to the app
   UI, before/after counts in the response, `source: "api"` tagging for batch
   undo). See §2.6.
3. **Historical timestamps** — accept `created_at` on contact create so a
   migrated list keeps original signup dates? Useful (age-based segments),
   slightly weird (API writes history). Leaning yes, capped to past dates.
   Still open. Note the current behaviour is the bad kind of "no": `created_at`
   in a payload is **silently stripped** by the Zod schema rather than
   rejected, so a migration script that tries looks like it worked. The docs
   now say so explicitly (`src/lib/api-docs.ts`); if this stays unimplemented,
   consider rejecting the field outright instead.
4. **Rate-limit tiering** — flat 10 rps for all plans, or scale with plan?
   Flat is simpler and fine until proven otherwise.

---

*Last updated: 2026-07-29 · Author: draft by Claude for Morten's review*
