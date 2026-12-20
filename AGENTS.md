# Day3: agent notes

Marketing and transactional email for small SaaS teams, billed by sends. A Next.js
16 (App Router) web app on Vercel serves the UI and the API routes; a separate
long-running Node worker (`worker/index.ts`) drains the BullMQ queue and runs the
cron sweeps.

> **`PRODUCT.md` is the product source of truth** (what Day3 is, features, pricing,
> flows). **After any change that affects what the product is or does (features,
> pricing/limits, integrations, core flows, or the domain model), update `PRODUCT.md`
> in the same PR** and bump its "Last verified" date. Skip purely internal
> refactors/bug-fixes that don't change product behavior.

## Stack

- Next.js 16 (App Router) on Vercel, React 19, Tailwind 4, shadcn/ui (Base UI), react-hook-form
- Postgres (Supabase) + Drizzle ORM (postgres.js driver), Zod
- BullMQ + Redis worker (`npm run worker`, run under pm2 via `ecosystem.config.cjs`)
- AWS SES (`@aws-sdk/client-sesv2`) for delivery and domains; Supabase Storage for uploads
- Clerk: auth, Organizations (tenant boundary), Billing (plan key is the Clerk slug,
  `free_org` to `1m_plan`; see `src/lib/plans-catalog.ts`). Billing APIs are beta:
  upgrade the Clerk packages deliberately and test, never as part of a blanket bump.
- Vitest with pglite: a fresh in-memory database per test, migrations applied from `migrations/`

## Layout

- `app/(app)/`: signed-in pages; `app/api/`: session API routes; `app/api/v1/` + `src/api/v1/`: public API
- `src/services/`: domain logic (send gates, risk, health, quota); `src/api/`: shared readers for pages and routes
- `src/queue/` (`handlers/`, `cron.ts`) + `worker/index.ts`: jobs and sweeps
- `src/email/`: `EmailProvider`, pacing (`send-rate.ts`), daily budget (`send-budget.ts`)
- `app/api/webhooks/`: inbound Clerk and SES/SNS webhooks
- `app/f/` + `app/api/public/forms`: public signup forms (also `app/api/public/unsubscribe`)
- `app/api/track/`: open pixel and click redirect
- `app/api/ai/` + `src/lib/ai-budget.ts`: composer AI routes and the per-org credit budget
- `src/services/cloudflare-*.ts`, `dns-*.ts`: Cloudflare DNS integration (`docs/cloudflare-dns-oauth.md`)
- `src/components/automation-canvas/`: automation node canvas UI (`docs/automations-design.md`)
- `app/api/mcp` + `src/mcp/`: MCP server (`docs/api-v1-spec.md`)
- `proxy.ts`: Clerk middleware and the public route list (Next 16 name for middleware)
- `src/lib/env.ts`: env validation; `worker/load-env.ts`: worker loads `.env.worker` first
- `.github/workflows/ci.yml`: migration sync check, typecheck, lint, test, build

## Hard rules (from the product spec)

1. **Queue jobs must be idempotent**: a retried message must never duplicate an
   email send. `campaign_recipients.status` is the source of truth; sends are
   claimed via an atomic `UPDATE … WHERE id IN (SELECT … LIMIT n)`.
2. **Postgres is the source of truth.** Queue messages carry IDs only, never content.
3. **Every query is scoped by `account_id`** (resolved server-side from the
   Clerk org; never trust client-provided account ids). Admin routes are the
   only exception.
4. **Email goes through the `EmailProvider` interface** (`src/email/`).
   `EMAIL_PROVIDER=mock` logs instead of sending; `ses` uses AWS SES (sesv2).
5. **Pricing is bandwidth-based: you meter emails, never contacts.** The free
   tier (`free_org`) can configure everything, draft, and **send in sandbox mode**
   (100 emails/month to the org's own members only) and is capped at 500
   subscribers. Paid tiers (`1k_plan` to `1m_plan`) unlock sending to anyone and
   **all include the AI assistant** (1k/5k on a smaller credit allowance, 10k+ on
   the full one). Gating lives in `src/lib/plans-catalog.ts` (`planCanSend` /
   `planSandboxMode` / `planHasAI` / `aiAllowanceForPlan` / `maxSubscribersForPlan`),
   `src/services/sandbox.ts` (the roster restriction) and
   `src/services/subscriber-limit.ts`. See `PRODUCT.md §4`.
   When adding a feature, gate it on the plan's *send* allowance where it sends
   mail, and leave it unmetered where it doesn't; don't invent a second meter.
   **Every real send belongs on the one ledger**: sandbox surfaces reserve against
   `monthly_email_sent_count` via `reserveQuota`'s `limitOverride`, never a
   separate counter. Note `planSandboxMode` is deliberately NOT `!planCanSend`:
   an unrecognized plan string must fail closed rather than earn a sandbox.
   **A shared-domain send must be a sandbox send** (`sharedDomainSendError`);
   see `docs/sending-domains.md`, which also covers domain bans and re-checks.
6. **There are two front doors to every campaign action, and they must not
   diverge.** The app's session routes and the public v1 API (which the MCP
   server drives) both go through `src/services/campaign-send.ts` for
   test/submit/schedule and `src/api/v1/campaigns.ts` for create/update. Add a
   gate in the service, never in a route handler: "which checks ran before this
   email went out" may not have two answers.
7. **Content review is not a campaign feature.** Every path that puts mail in a
   stranger's inbox runs the one review engine (`src/services/risk.ts`). If you add
   a send path, it reviews content: no second engine, no path that skips it. Read
   `docs/content-review.md` before touching review, and `docs/review-trust.md` for
   AI sampling on the transactional path.
8. **Sending over the API needs the `campaigns:send` scope**
   (`src/api/v1/scopes.ts`). Everything else a key can do is the base grant.
   When you add a public endpoint, ask whether it puts mail in a stranger's
   inbox: if so it is scoped, if not it isn't. Test sends deliberately are not.
   `POST /v1/automations/{id}/enroll` is scoped (`automations:enroll`) by that
   test: it starts a flow of real mail to one address. `GET /v1/automations` is not.
   The one exception sends no mail: `webhooks:manage`, since a webhook is a feed of every address mailed.

9. **A new account sends to strangers only after a person approves it**
   (`accounts.sending_approval_status`; rule in `src/lib/sending-approval.ts`, never
   the plan). Any new send path calls `approvalBlocksSend`, at accept and again in
   its worker. Sandbox sends to own members are exempt. See `docs/sending-approval.md`.

## Page data loading

A page under `app/(app)/` is a server component that calls `requireAccount()`, runs
its reads with `Promise.all`, and passes them to a `*-view.tsx` client component as
props; never fetch on mount. List queries live in `src/api/lists.ts`, shared with the
`/api/*` route. Details: `docs/page-data-loading.md`.

## Gotchas

- **Function region is pinned to `fra1` (`vercel.json`)** next to the Supabase pooler in `aws-1-eu-central-1`; if the DB moves, move this with it.
- **`npm run db:generate` only writes the migration; also run `npm run db:migrate`** (direct connection, port 5432), or the live DB 500s on the missing column while tests pass.
- **`pending_review` is not a human review.** Submitting runs the automated risk review and then sends: treat "submit for review" as irreversible.
- Postgres allows max **65535 bound parameters per statement**: chunk large multi-row inserts.
- **Every public table has RLS enabled with no policies** (`.enableRLS()` on the `pgTable`), so Supabase's anon key reaches nothing; enforced by `test/rls.test.ts` ("is enabled on every table in schema public").

Area detail lives in docs. Read the one you are touching:

- Send pipeline, stuck `sending` rows, pacing, daily ceiling, SES retries: `docs/delivery-resilience.md`
- Reputation enforcement, spam rejections, new-account ramp: `docs/deliverability-hardening.md`
- Automations (shared `campaign_recipients` ledger, waits, holds, fair dispatch): `docs/automations-design.md`
- Imports, CSV status rules, suppressions: `docs/imports.md`
- DB pool, `withDeadline`, never `max_lifetime`, `/api/health`: `docs/health-monitoring.md`
- Outbound webhooks and the SSRF boundary: `docs/webhooks.md`
- Public API, MCP server, Day3 Markdown: `docs/api-v1-spec.md`
- Manual approval of new accounts (gates, request form, admin queue): `docs/sending-approval.md`

## Commands

- `npm run dev`: `next dev` (web + API); `npm run worker` / `worker:dev`: the BullMQ worker
- `npm test` (vitest), `npm run typecheck`, `npm run lint`, `npm run build`
- `npm run db:generate` then `npm run db:migrate`; also `db:push`, `db:studio`, `db:seed`
- `npm run keys:rotate-dns` (re-encrypt Cloudflare DNS tokens), `accounts:review-pauses` (re-adjudicate reputation pauses)
- `npm run sending:setup-shared-domain`: provision the shared sandbox SES identity
