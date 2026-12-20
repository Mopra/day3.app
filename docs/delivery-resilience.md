# Delivery resilience: what happens when something dies

Last verified: 2026-12-20.

Day3 sends mail from one long-running worker (`worker/index.ts`) that drains a
BullMQ queue in Redis and runs a 15-minute cron sweep. Postgres is the only
source of truth; Redis carries IDs and timing, never content. This document is
the failure matrix: for each thing that can go wrong, what the system does on
its own, what a customer sees, and what (if anything) an operator must do.

Two rules shape every answer below:

1. **Never send the same email twice.** Every send path claims a Postgres row
   atomically (`pending → sending`) before the provider call and writes the
   outcome after. A row whose provider call *may* have happened is never retried
   automatically. A late email is recoverable; a duplicate password reset or a
   duplicate campaign email is not.
2. **Lose as little as possible inside rule 1.** Right before each provider
   call the handler stamps `attempted_at` on that one row, in a write guarded on
   `status = 'sending'`. After a crash, the sweep can therefore tell "claimed
   but never attempted" (safe to retry) from "attempted, outcome unknown"
   (must not be retried). A campaign batch sends serially, so a crash costs at
   most one recipient per lane.

## Recovery clocks

| Clock | Cadence | Owner |
| --- | --- | --- |
| BullMQ retry | 5 s, 10 s, 20 s, 40 s, 80 s … (5 attempts; 8 for transactional, form confirmations and automation sends) | Redis |
| BullMQ stalled-job check | ~30 s lock, redelivered up to 3 times | Redis |
| Automation tick | every 60 s | worker scheduler |
| Cron sweep | every 15 min | worker scheduler |
| Stuck-lock window | 15 min since `locked_at` (batches refresh it every 5 min) | sweep |
| Worker heartbeat | every 30 s, stale after 90 s | `/api/health` |
| Scheduler re-registration | on every Redis reconnect and every 5 min | worker |

## The matrix

### Worker process dies (SIGKILL, OOM, power loss, VPS reboot)

- **Campaign batches in flight.** Claimed rows sit in `sending`. After 15 min
  the sweep returns the unattempted ones to `pending` and fails the at-most-one
  per lane that was mid-call. The same sweep sees pending rows with nothing in
  flight and re-fans the campaign out at full lane width. Customer sees: the
  campaign pauses for up to 15 minutes, then finishes; the recipient list shows
  at most `SEND_LANES` failures with the reason "send attempt did not complete".
- **Transactional email in flight.** An email is one provider message per
  recipient (`transactional_email_recipients`), each claimed `queued` to
  `sending` just before its own SES call. After a crash the recipients already
  sent stay `sent`. The one that was in flight is failed by the sweep after
  15 min (it may have left, so it is never retried), and the caller sees it as
  `failed` in `recipients` on `GET /v1/emails/{id}` and can resend to that
  address deliberately. Recipients still `queued` provably never left: the
  sweep puts the email back in the queue and enqueues it, and only they are
  sent (`recoverStuckEmail` in `src/services/transactional-recipients.ts`).
  Emails still `queued` are unaffected: their job is redelivered by BullMQ when
  the worker returns, and the sweep re-enqueues any that have no live job. An
  email claimed by a worker from before per-recipient delivery has no recipient
  rows and is failed whole, as before.
- **Automation send in flight.** The ledger row follows the campaign rule
  (`attempted_at` set → failed, unset → back to pending). The enrollment does
  NOT: after 15 min the sweep puts it back to `active`, due now, and the
  re-dispatched send handler either sends (no row / pending row) or only moves
  the cursor (terminal row). Nobody's series is ended by a lost job; a person
  gets their next email up to 15 min late. Only an enrollment whose ledger row
  is still `sending` on a fresh lock waits for the next sweep.
- **Imports, recipient generation, review.** The BullMQ job is redelivered as
  stalled; each handler resumes idempotently (`onConflictDoNothing`).
- **The queue itself.** Jobs live in Redis with AOF persistence, so nothing
  enqueued is lost. Repeatable schedulers are re-asserted at boot.
- **Operator action:** none, provided the supervisor restarts the process
  (`pm2 startup` once per machine; see `health-monitoring.md`). Without a
  supervisor, `/api/health` reports `checks.worker.ok = false` within 90 s.

### Worker restarted on purpose (deploy, `pm2 restart`)

SIGTERM starts a drain: batches stop between recipients and hand the rest back
to `pending`; the follow-up batch is enqueued as usual. Bounded at 45 s, and
the pm2 file gives it 60 s before SIGKILL. Cost to the customer: a pause of a
few seconds. Nothing is failed.

### Worker is up but cannot reach Redis

- ioredis reconnects with capped backoff; TCP keepalive (10 s) surfaces a
  half-open socket instead of trusting it for hours.
- BullMQ guards its blocking fetch: if the blocking call overstays it drops and
  reopens that connection itself.
- Jobs already running continue (they need Postgres, not Redis) except for the
  follow-up enqueue at the end of a batch, which waits for the reconnect. The
  send pacer fails open after 2 s (unpaced sends; SES throttling still backs
  it up) and logs once.
- The heartbeat is skipped while the worker connection does not answer, so
  `/api/health` degrades within 90 s.
- **Redis came back empty** (restarted without AOF, cold failover, `FLUSHALL`):
  in-flight jobs are gone but every row they were driving is in Postgres, so
  the sweep re-enqueues stranded transactional rows, re-fans stalled campaigns,
  rescues pipeline states, and the automation tick re-dispatches due
  enrollments. The schedulers that run those sweeps are re-registered by the
  worker on the reconnect event and again every 5 minutes, so an empty Redis
  cannot silently disable recovery.
- **Operator action:** none unless Redis stays down. Then nothing sends; the
  web tier's enqueue fails fast (5 s command timeout) and API callers get a
  200 with the row `queued` (transactional) or a 5xx (campaign submit), both
  reconciled by the sweep once Redis is back.

### Worker is up but cannot reach Postgres

- Every handler throws on its first query; BullMQ retries with backoff. A
  campaign batch that had claimed rows returns them to `pending` on the way out
  if it still can; if it cannot (the unlock is also a query), the sweep restores
  them after 15 min under the attempted/unattempted rule.
- Retries exhaust after ~75 s (campaign) or ~10.5 min (transactional and form
  confirmations). Exhausted jobs are dead-lettered into `job_logs` (once the DB
  is back) and paged through the error sink. The sweep then does the recovery:
  transactional rows `queued` with no live job are re-enqueued; campaigns with
  pending rows and nothing in flight are re-fanned out.
- A half-open Postgres socket is detected by TCP keepalive (15 s idle, then OS
  probes, roughly 12 minutes on Linux defaults). Until then that one job's
  connection is wedged; the pool has headroom (`DB_POOL_MAX` 20 against 12
  concurrent jobs), so other lanes continue.
- **Operator action:** none for a blip. For an outage longer than the retry
  budget, expect dead-letter rows in `job_logs`; the sweep replays the work,
  the rows are the audit trail.

### SES rejects or throttles

- **Rate throttle:** the pacer keeps the account under its ceiling; a stray
  throttle is absorbed with a braked retry (3 attempts). A persistent one
  pauses the campaign with `paused_code = rate_limit`; the sweep auto-resumes
  after 10 min.
- **Daily quota:** campaign paused with `daily_limit`; the sweep resumes it once
  the daily budget shows real bulk headroom (falling back to a retry every ~2 h
  when the ceiling is unknown). Transactional rows return to `queued` and retry.
  See "The daily ceiling is metered" below.
- **Account suspended / configuration set missing:** campaign paused
  (`suspended` / `config`), ops paged, never auto-resumed.
  A suspension is `SendingPausedException`, `AccountSuspendedException`, or a
  `MessageRejected` whose text says "Sending paused for this account", which is
  what AWS actually returned when it shut the account down on 2026-12-20
  (`mapSesError`, `isAccountPausedMessage` in `src/email/ses.ts`). Every other
  `MessageRejected` stays terminal. Rows that pause failed before it was
  classified are recovered with `npm run emails:requeue-paused` (dry run by
  default).
  - **Transactional rows** return to `queued` and retry, per recipient: the
    recipient that was refused and every one after it stay `queued`, the ones
    already sent keep their outcome, and the retry sends only those still
    waiting. When the sweep finally gives up, it fails only the waiting
    recipients and releases only their quota; an email that was partly sent
    keeps the status its sent recipients give it. The sweep normally
    gives up on a row 6 hours after it was created; a row held by the
    suspension waits 24 hours (`TRANSACTIONAL_SUSPENSION_GIVE_UP_MS`), then
    fails with "the email provider was unavailable for 24 hours". The hold is
    capped on purpose: this path carries uptime alerts and confirmation links,
    which do harm when they arrive days late. The handler does not write the
    hold reason on the row, so the sweep reads it from `job_logs`: a
    `send_transactional` dead letter from the last 2 hours whose error carries
    `E_ACCOUNT_SUSPENDED` and whose payload names the email
    (`heldBySuspension` in `src/queue/cron.ts`). A held row leaves one every 15
    to 30 minutes. The dead letter is best effort, so a row whose dead letters
    were never written keeps the 6 hour rule.
  - **Form confirmations** throw on a refused send and are dead-lettered after
    8 attempts. `sweepFormConfirmations` then re-enqueues the job for a
    subscriber who is still `pending`, signed up in the last 48 hours, and
    whose newest dead letter is a provable hold (the handler's
    `FORM_CONFIRMATION_HELD` error: `rate_limited` or `transient`, so nothing
    left) and is newer than their last claim. The retry is a guarded claim on
    `confirmation_sent_at`, so one dead letter buys one job, and it does not
    spend `confirmation_send_count`. The handler skips a job whose claim
    already has a `completed` log, so an overlapping or redelivered job does
    not mail twice. Not recovered: a job that died on an ambiguous `failed`
    result or a stall (the mail may have left), a job lost without a dead
    letter, and a signup older than 48 hours. Those subscribers stay `pending`
    until they submit the form again.
- **Identity not verified:** sending domain flipped to `failed`, campaign
  paused (`config`), customer notified.
- **Ambiguous transport error** (timeout, 5xx after the request was written):
  terminal for that one recipient, never retried. Ten identical failures in a
  row trip the circuit breaker and pause the campaign with `error`.
- **Connection never established** (DNS failure, refused): provably unsent;
  the batch returns its remainder to `pending` and throws for a BullMQ retry.

### Web tier cannot reach Redis when a customer acts

- `POST /v1/emails`: the row is committed (with the idempotency claim) before
  the enqueue, so the caller gets a 200 and the sweep enqueues the job within
  15 min. Delayed, never lost, never duplicated.
- Campaign submit: the status flip to `pending_review` commits, then the
  enqueue is retried once on a fresh Redis connection (a serverless instance can
  thaw holding a dead socket). If that fails too, `submitCampaign` puts the
  campaign back to `draft` and returns 503, so the user can simply send again.
  A campaign that still ends up in `pending_review` or `approved` without its
  job is rescued by the sweep after 5 min (the next 15-min sweep past that);
  `generating_recipients` keeps a 30 min window because it can legitimately
  run that long.
- Webhook emission is best-effort by design; `webhook_deliveries` is the outbox
  and the sweep drains it.

## Rules for agents

These are the invariants the matrix above depends on. Break one and a recovery
path quietly stops being safe.

### The `attempted_at` stamp (recipients stuck in `sending`)

Recipients stuck in `sending` (crashed batch) are resolved by the cron sweep on
`campaign_recipients.attempted_at`, which the send handlers stamp in a guarded
write immediately before each provider call: a stale row WITH the stamp is swept
to `failed`, never back to `pending` (the email may have left; resending could
duplicate), while a stale row WITHOUT it provably never reached the provider and
goes back to `pending` for the reconcile stage to re-fan out. A batch sends
serially, so a crash costs at most one recipient per lane, not the whole claimed
batch.

- **Keep the stamp immediately before the provider call** and keep it guarded on
  `status = 'sending'`. RETURNING nothing means the sweep already took the row
  and it must not be sent.
- The same sweep also releases the swept rows' quota reservation, auto-resumes
  campaigns paused by machine codes (`rate_limit` / `daily_limit` / `quota`, see
  `campaigns.paused_code`; user pauses never auto-resume), and re-enqueues the
  driving job for campaigns stranded in `pending_review` / `approved` /
  `generating_recipients`.

### Outbound mail is paced, and the pacer is the only thing that knows the rate

SES enforces a max send *rate* (emails/second) separately from the 24-hour
quota, and nothing else in the send path bounds it: the lanes send as fast as the
socket allows. So every send goes through `withSendPacing`
(`src/email/send-rate.ts`), a Redis-held GCRA limiter wrapped around the
`EmailProvider` in `worker/index.ts`.

- **Wrapped at the provider, not in the send loop**, so campaign batches,
  transactional sends and form confirmations are paced by construction and a new
  send path can't forget to opt in.
- **Redis-held** because the ceiling belongs to the AWS account, so every lane
  and replica draws down one budget.
- The rate is read live (`GetAccount` → `SendQuota.MaxSendRate`, hourly) because
  AWS raises it on its own as reputation builds; `SES_MAX_SEND_RATE` overrides.
- It fails open (unpaced, logged once) rather than blocking mail, and absorbs a
  stray throttle with a braked retry, but only a *plain* throttle.
  Daily-quota/suspension/misconfig still reach the handler and pause the
  campaign.

### The daily ceiling is metered, and bulk yields to transactional at it

SES caps the AWS account per rolling 24 hours as well as per second, and that
cliff stops every tenant at once, so `src/email/send-budget.ts` wraps the
provider *outside* the pacer: an hourly Redis ledger (one Lua round trip per
send, so every lane and replica draws down one number) plus SES's own
`SentLast24Hours` as the authority on the level.

- Campaign and automation sends pass `kind: "bulk"` and are refused once they
  would eat the reserve held back for transactional mail. Transactional is never
  refused here, because a signup confirmation nobody receives breaks the product
  for someone standing there waiting.
- A refusal is deliberately the same `rate_limited` + `E_DAILY_LIMIT_EXCEEDED`
  contract SES itself returns, so the handlers already do the right thing (batch
  back to `pending`, campaign paused `daily_limit`, automation held
  `provider_daily_limit`) and only the wording and the resume timing are new: the
  sweep resumes on real headroom instead of a blind 2h timer.
- **Match on that code with `startsWith`, never `===`**, because the budget
  appends its retry estimate.
- Everything fails OPEN (unknown ceiling, dead Redis, failed `GetAccount` all
  mean "send it"): this exists to stop mail being lost, and a budget that stops
  mail on its own would be worse than the problem.
- Crossing 70 / 90 / 98% pages via `logger.reportError`, deduped in Redis so
  replicas raise one page. The admin SES card mirrors those thresholds and
  restates them locally (it is a client component and this module reaches AWS),
  so move them together.

### The SES client runs with `maxAttempts: 1`

The SES client (`src/email/ses.ts`) deliberately runs with `maxAttempts: 1`.
SDK-internal retries can silently double-send when a response is lost after SES
accepted the message. Retry policy lives in the send-batch handler, where
`campaign_recipients.status` keeps it duplicate-safe: only provably-unsent errors
(connection-phase network failures, provider-rejected requests) ever return a
recipient to `pending`; ambiguous errors (timeouts, 5xx) stay terminal for that
recipient.

## What is still single

The VPS hosts both Redis and the worker. Losing the machine loses the queue's
availability (not its content, with AOF) and all processing until it is back.
Every recovery above still holds once it returns. For the next order of
magnitude: run Redis as a managed instance with persistence and a replica, and
run two worker replicas (everything is claim-based, so replicas need no
coordination). Both are configuration, not code.

## Operator quick reference

```sql
-- Work that exhausted its retries (replayed by the sweep; this is the trail)
select * from job_logs where status in ('failed','dead_letter') order by created_at desc limit 50;

-- Last sweep, with what it fixed
select created_at, status, payload_json from job_logs where job_type = 'cron' order by created_at desc limit 1;

-- Recipients a crash cost (the at-most-one-per-lane rows)
select campaign_id, count(*) from campaign_recipients
where status = 'failed' and error = 'send attempt did not complete (stuck lock)'
group by 1 order by 2 desc;
```

`GET /api/health` reports `checks.worker` (heartbeat) and `checks.cron`
(last sweep). Wire a monitor to the body, not just the status code
(`health-monitoring.md`).
