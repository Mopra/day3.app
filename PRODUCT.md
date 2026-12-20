# Day3 — Product Source of Truth

> **What this file is.** The single, canonical description of Day3: what it is, who
> it's for, why it exists, how it works, and what it costs. It is written to be
> consumed by both humans and AI agents (website, marketing, SEO, support, sales).
> If something here conflicts with your assumptions, trust this file.
>
> **Keep it current.** This document MUST be updated whenever a feature, flow,
> price, limit, or integration changes. See [Maintaining this document](#maintaining-this-document).
>
> Last verified against the codebase: **2026-12-20**.

---

## 1. One-liner

**Simple product update emails for small SaaS teams. No marketing suite. No contact
tax. Set up and draft for free — pay only when you're ready to send.**

Day3 is a deliberately minimal email tool for small software teams: send product
updates and changelogs to your users (newsletters/campaigns), and send your app's
**transactional email** — password resets, receipts, magic links — through one
Resend-style API call (§6.15). One domain setup, one allowance, one place to see
delivery — without learning, paying for, or fighting a full marketing automation
platform.

## 2. Positioning & philosophy

Day3 is opinionated: simple to use, honest about pricing, and built so the
default path is the deliverable one.

- **For small SaaS teams**, not agencies or large marketing departments.
- **Product updates, not campaigns-in-the-marketing-sense.** Changelogs, release
  notes, "what's new" emails.
- **No contact tax.** You are not billed per subscriber. Pricing is bandwidth:
  you pick a monthly email allowance.
- **Free to try for real, paid to reach your audience.** A free account can set up
  domains, audiences, senders and draft campaigns (up to **500 subscribers**), and
  can **send for real in sandbox mode** — up to 100 emails a month, to its own
  team's addresses only, through the same pipeline with the same tracking. What a
  paid plan unlocks is sending to *everyone else*. Paid tiers differ only by
  monthly email allowance and by the size of their **AI writing assistant**
  allowance — every paid tier includes the assistant.
- **Deliverability and compliance are built in, not add-ons:** verified sending
  domains, double opt-in, one-click unsubscribe, automatic bounce/complaint
  suppression, and account auto-pause on bad reputation.
- **Dev-first transactional email, same product.** The same verified domain that
  sends your newsletter sends your password resets — one `POST /v1/emails` call,
  Resend-compatible in shape, with per-email delivery status and a free-tier
  sandbox to integrate before paying (§6.15).
- **Your AI editor is a first-class composer.** Day3 speaks **MCP**, so Claude
  Code, Cursor or VS Code can write a campaign where you already work — and the
  draft lands in Day3 as *editable blocks*, not a wall of HTML, so you finish it
  in the visual composer if you want to. Writing, previewing and test-sending are
  open; mailing a real audience needs a key you explicitly allowed to send. This
  is the deliberate counter-position to marketing suites that bolt a chat box
  onto their own editor: the email is one artifact, editable from both ends
  (§6.17).
- **Simple by default, deep when you need it.** The common path — write an email,
  pick an audience, send — stays a few clicks. Open and click tracking and a
  deliverability/reputation/engagement dashboard are included (§6.10), and
  audiences support **segments** (saved filters) and **topics** (subscription
  categories) — see §6.3.
- **Switching to Day3 is a supported path, not an afterthought.** Moving a list off
  **beehiiv, Kit (ConvertKit), Mailchimp or MailerLite is one click: paste an API
  key**, pick the publication or audience, and the whole list comes over in the
  background, unsubscribes included (§10.0). From anywhere else (Substack, Resend,
  Brevo, ...) it is a CSV upload, a short batch script, or a prompt handed to an AI
  assistant — and Day3 deliberately asks for
  your **opt-outs and bounces**, not just your active contacts, because re-mailing
  people who left elsewhere is the fastest way to wreck a new domain's reputation.
  The same doors open outward: everything you put in comes back out as CSV or JSON,
  so there is no lock-in. See **§10 Migrating to Day3**.
- **Automations: onboarding and lifecycle email on a node canvas.** A welcome
  email, a welcome series, trial onboarding, a win-back flow: triggers, sends,
  waits and branches drawn as a graph, published as an immutable version, run for
  one person at a time. Automations and automation runs are **unlimited on every
  tier**; emails stay the only metered resource. See §6.19.

## 3. Who it's for

Small SaaS teams (often a single founder or a tiny team) who need a reliable,
no-nonsense way to email their existing users about product changes, and who want
signup forms to grow that list — without the complexity or cost of Mailchimp,
HubSpot, ConvertKit, etc.

---

## 4. Pricing & tiers

Billing runs through **Clerk Billing** (Stripe-backed) and is scoped to the
**organization** (the tenant), not individual users. **Day3 sells sending
bandwidth:** a paid plan is a monthly email allowance at a price. The free tier
buys no bandwidth but is not silent — it sends in **sandbox mode** (100/month, own
org members only; see below). **Every paid tier includes the AI assistant**; tiers
differ in how large an AI allowance they carry.

**Paying does not approve a workspace.** Every new workspace, on any plan, is
reviewed by a person before it can send to anyone outside its own team (§6.7,
"Manual approval"). Until then a paid workspace can send test emails to its own
members and nothing else, and a Free workspace keeps its sandbox.

The AI allowance is denominated in **credits — 1 credit = $0.01 of metered AI
spend** — and has two buckets: a visible 5-hour rolling window (the meter in the
sidebar) and a silent monthly backstop. The monthly figure is the worst case an
org can burn on that tier.

| Plan | Clerk slug | Emails / month | Subscribers | AI assistant (window / month) | Price | $ / 1k |
|------|-----------|----------------|-------------|-------------------------------|-------|--------|
| **Free** | `free_org` | **100 — sandbox only** (own team) | up to **500** | ❌ none | **$0** | — |
| **1k** | `1k_plan` | **1,000** | unlimited | ✅ 10 / **20** credits | **$1 / mo** | $1.00 |
| **5k** | `5k_plan` | **5,000** | unlimited | ✅ 15 / **50** credits | **$3 / mo** | $0.60 |
| **10k** | `10k_plan` | **10,000** | unlimited | ✅ 20 / **100** credits | **$5 / mo** | $0.50 |
| **25k** | `25k_plan` | **25,000** | unlimited | ✅ 30 / **200** credits | **$8 / mo** | $0.32 |
| **50k** | `50k_plan` | **50,000** | unlimited | ✅ 30 / **200** credits | **$14 / mo** | $0.28 |
| **100k** | `100k_plan` | **100,000** | unlimited | ✅ 30 / **200** credits | **$25 / mo** | $0.25 |
| **250k** | `250k_plan` | **250,000** | unlimited | ✅ 30 / **200** credits | **$60 / mo** | $0.24 |
| **500k** | `500k_plan` | **500,000** | unlimited | ✅ 30 / **200** credits | **$115 / mo** | $0.23 |
| **1M** | `1m_plan` | **1,000,000** | unlimited | ✅ 30 / **200** credits | **$220 / mo** | $0.22 |

**Why the ladder is shaped like this.** Delivery is AWS SES at **$0.10 / 1,000**
and is perfectly linear, so there are no volume economies to pass on — the per-1k
price flattens toward ~$0.22 rather than falling away. At the cheap end the
binding cost is not email at all but **payment processing** (Stripe's ~2.9% +
$0.30, plus Clerk's cut): a $1 charge surrenders roughly a third of its revenue to
fees, which is why the small tiers sit above the $/1k line and why nothing below
$1 is viable monthly. The ladder holds roughly **55–70% gross margin** throughout.

Key pricing facts:

- **Every org starts on the always-active Free tier.** It can do everything except
  send: verify domains, add senders, import/collect subscribers, draft
  campaigns, and build automations. **Sending requires a paid plan** (from $1/mo).
- **The free tier is capped at 500 subscribers** (spam/abuse protection — a
  set-up-only account can't hoard a giant list). Paid tiers are unlimited. The cap
  is enforced on every insert path: manual add, CSV import, and public signup forms.
- **The AI writing assistant (draft / subjects / preview / rewrite) is included on
  every paid tier**, sized by the plan's credit allowance above. Only free-tier
  accounts see the "unlock AI" prompt; the AI routes return 403 for the free tier
  only. When a tier's allowance is spent the assistant disables until the window
  (or the month) resets — and a tier below the full allowance is told that
  upgrading buys more. The assistant is the product's differentiator, so a paid
  account always gets to use it rather than only reading about it.
- **Each monthly allowance is a hard cap**, enforced atomically at send time so
  concurrent workers can never over-send. Sending hard-stops at the limit (no
  usage-based overages); the UI surfaces upgrade prompts as the cap approaches.
- **Usage resets** at the start of each billing period (driven by the Clerk
  `subscriptionItem.active` webhook; a monthly cron sweep is the fallback).
- **Above 1M/mo is by arrangement, not self-serve.** The billing page's plan
  picker ends with a "Need more?" card whose "Contact us" opens an in-app form
  (relayed to the support inbox via `POST /api/support`, topic `volume`, with a
  mailto fallback); there is no checkout for a custom tier (operators set one up
  manually, e.g. via the plan metadata override).
- **No per-contact / per-subscriber pricing.** Subscriber count does not affect price.
- **Transactional email draws from the same monthly allowance.** One meter,
  campaign or API send alike: an email is an email.
- **Automation emails draw from the same monthly allowance.** A send node
  reserves quota exactly as a campaign batch does, so an automation is never a
  way around the plan's cap, and when the allowance is spent a flow **holds** its
  next email and retries rather than skipping it (§6.19). Nothing else about an
  automation is metered on any paid tier: not the number of automations, steps,
  people enrolled, or steps executed. The free tier publishes automations in
  **sandbox mode** (below): only the org's own members are enrolled, and their
  emails count against the sandbox's 100/month.
- **Sandbox mode: how the free tier sends.** The free tier is not "no sending":
  it runs the *real* send path, restricted to what protects the shared SES
  reputation. **Up to 100 emails/month, to the org's own members' addresses
  only**, with real SES delivery, real recipient rows, real open/click tracking
  and real metrics. One allowance covers **every** surface: campaign sends,
  automation sends, `POST /v1/emails`, and test sends, all reserved against the
  same `monthly_email_sent_count` ledger as a paid send. So a team can run a whole
  campaign end to end (compose, review, send, watch the opens arrive) before
  paying, can watch a welcome automation deliver to a teammate, and a developer
  can integrate the API against it. Upgrading lifts both restrictions with no
  code change.
  - Sandbox campaigns are flagged `campaigns.sandbox` (stamped once, when the
    campaign leaves draft, so a mid-flight plan change can't re-target or
    re-meter a live send) and are badged **Sandbox** in the campaign list, on the
    campaign, and in Metrics. Their numbers count toward the metrics totals —
    they are real sends.
  - Recipients are narrowed to the org roster at recipient-generation time. Every
    new org is **provisioned with a team audience** already seeded with its
    members, so a first sandbox send reaches somebody without any setup; the
    audience page's **"Add your team"** action does the same thing on demand for
    any other audience.
  - **The first email needs no setup at all.** Every account also gets a
    pre-verified **Day3 test address** on a domain we own, so a brand new org can
    send itself a real email before publishing a DNS record, importing a contact,
    or entering a postal address (mail from it carries Day3's own address, since
    Day3 is the sender of record there). It is strictly a test address: it may
    only ever carry sandbox mail, to the org's own team, and it never counts as
    the user's verified domain. Reaching real subscribers still means verifying a
    domain of your own, which is now step two rather than the first thing a new
    user is asked to do.
  - A sandbox account whose allowance runs out is blocked with one shared
    message across all three surfaces; a risk pause still outranks the sandbox.
    An *unrecognized* plan value is not granted a sandbox — it fails closed.
- **Subscription lifecycle → behavior:**
  - `active` → can send up to the plan's allowance.
  - `past_due` → plan still visible, but **sending is blocked** until payment is fixed.
  - `ended` → **gracefully downgrades to the Free tier** (still active, set-up +
    drafts), rather than locking the account out.
- **Risk-paused accounts never send**, regardless of plan, until an admin clears them.

> Source of truth in code: `src/lib/plans-catalog.ts` (plan catalog + send/AI/
> subscriber gating + upgrade-path helpers), `src/services/plans.ts` (send
> eligibility), `src/services/subscriber-limit.ts` (subscriber cap), the AI routes
> under `app/api/ai/**`, Clerk webhook `app/api/webhooks/clerk/route.ts`, billing UI
> `app/(app)/billing/page.tsx`. The plan keys above ARE the Clerk Billing plan slugs
> — they must match the plans configured in the Clerk dashboard. If you change
> pricing, plan slugs, limits, or gating, update this table.

**Slug-mismatch validation.** Because the plan keys *are* the Clerk slugs, a typo
in the Clerk dashboard (`1M_plan` for `1m_plan`) is invisible to the type system
and fails silently — the tier stops resolving and the org reads as Free. Three
guards make that observable:

- **Billing page:** on load it compares Clerk's configured plan slugs against the
  catalog (`missingClerkPlanSlugs`) and logs an error naming every tier Clerk has
  no plan for. Those tiers' CTAs are disabled with a hover explanation. This is
  the proactive check — it fires for an operator before any customer is affected.
- **Subscription webhook:** an unrecognized-but-present slug is treated as *no
  usable slug* (`isUnknownPlanSlug`) — the account **keeps its recorded plan**
  rather than being downgraded to Free — and logs an error. A dashboard typo must
  never strip sending from a paying org.
- **Session sync:** the once-per-session sync reads the org's subscription from
  Clerk's server API and records that. The session billing claims are only the
  fallback for when that call gives no answer, and on their own they can raise a
  plan but **never downgrade an active paid plan to Free**: `has()` is a predicate
  on the session token, so it also reads as Free when a tier's slug is mis-spelled
  or the token predates a checkout that just completed. That case keeps the
  recorded plan and logs an error.

**A plan change shows immediately.** The webhook is the normal path, but it lands
when Clerk delivers it, so the app does not wait for it. When a checkout
completes, and whenever the billing page opens, the app reads the org's
subscription from Clerk's server API (`reconcilePlanFromClerk`, behind
`POST /api/account/billing/refresh`), records it and refreshes the page, so the
new plan and what it unlocks (sending, limits, AI) apply at once. The read is for
one org, time-bounded and fail-soft (a slow Clerk leaves the stored plan in
place), takes no client input, and is not upgrade-only: a downgrade, an ended
subscription and past-due land the same way.

The reconcile writes only when Clerk's answer is clear, and otherwise changes
nothing:

- A plan that was **cancelled but is still inside its paid period** stays as it
  is until the period ends, even when the free plan is already active beside it.
- An item that **has not started yet** (a scheduled change) changes nothing.
- A live item with a **plan slug the catalog does not know** changes nothing and
  logs an error, also when a free item is live beside it.
- An org on a **manual tier override** is skipped; the override wins.
- An **empty item list or an item status the app does not know** changes
  nothing. "Holds no plan" is only read from items that are all ended.
- Any Clerk error or timeout changes nothing.

**Subscription webhooks record Clerk's current state, not the event.** Clerk does
not order its events, so a `subscriptionItem.*` event is treated as a signal: the
handler runs the same reconcile for that org and writes what Clerk reports now.
The event's own payload is used when Clerk gave no answer or the read failed, and
when the event is an `active` for a higher plan than Clerk's API reports yet and
its period is still running (the API can lag its own webhook). Either way a
duplicate or out-of-order delivery converges on the same row, and an `ended`
event for a plan the org no longer holds is ignored. The billing period only
moves forward: an event for an older period never rewinds it, so usage is reset
once per period. The one correction allowed is Clerk's current state replacing
the fallback cron's nominal period with the exact one, without resetting usage.

---

## 5. Core concepts (domain model)

| Concept | What it is |
|---------|-----------|
| **Account** | The tenant. One per Clerk **organization**. Holds plan, usage, sending status, company mailing address, and a public `slug` for forms. |
| **Account user** | A team member (Clerk user) belonging to an account, with a role (`admin` / `member`). |
| **API key** | A bearer credential (`day3_live_…`) for the public API and the MCP server, minted by an org admin and shown once (only its hash is stored). Every key is scoped to one account. Its **base grant** covers reading and writing contacts, audiences and campaign *drafts*; the elevated **scopes** are chosen at creation and never added later: `campaigns:send` (send or schedule a campaign to a real audience), `automations:enroll` (enroll an address in an automation, which starts a flow of real emails) and `webhooks:manage` (outbound webhook endpoints). |
| **Audience** | A named list of subscribers. |
| **Subscriber** | A contact in an audience. Status: `subscribed`, `pending` (awaiting double opt-in), `unsubscribed`, `bounced`, `complained`, or `suppressed`. Only `subscribed` contacts receive campaigns. |
| **Sending domain** | A verified email-sending identity (e.g. `news.yourcompany.com`), set up via AWS SES with DKIM/SPF/DMARC DNS records. Campaigns and transactional sends both require a verified domain. Adding one auto-creates its first **sender**. **Globally exclusive:** one domain belongs to one account — the SES identity is shared across the whole platform, so a second account claiming it would inherit its verified status (and could send as it). |
| **Sender** | A saved **From** identity — a from-name + from-address pair (e.g. `Jane from Acme <jane@news.acme.com>`) on a verified sending domain. Campaigns pick a sender instead of typing the From each time; an account can keep several per domain, with one marked default. |
| **Campaign** | A single email send to one audience. Lifecycle: `draft` → (optionally `scheduled`) → `pending_review` → `approved` → `generating_recipients` → `sending` → `sent` (or `paused`, `blocked`, `failed`). |
| **Campaign recipient** | A per-email send record — the source of truth for idempotent, no-duplicate delivery. Tracks delivery status (`pending`, `sending`, `sent`, `delivered`, `bounced`, `complained`, `unsubscribed`, `failed`, `skipped`). |
| **Segment** | A saved, named filter over an audience's subscribers ("plan is pro"), evaluated live — never materialized. Campaigns can send to a segment instead of the whole audience. |
| **Topic** | A subscription category on an audience ("Product updates", "Promotions"). Opt-out model (everyone in by default) or opt-in. Campaigns sent under a topic skip contacts who opted out; the unsubscribe page offers a per-topic opt-out. |
| **Transactional email** | One email sent through the public API (`POST /v1/emails`): password resets, receipts, magic links. Up to 10 recipients per email, each sent their own copy addressed only to them, tracked per email and per recipient: `queued` → `sent` → `delivered` (or `bounced` / `complained` / `failed` / `suppressed`). Listed on the **Emails** page and addressable as `eml_…` over the API. |
| **Form** | A hosted/embeddable signup form that captures new subscribers into an audience. |
| **Suppression entry** | A blocklist record (per-account or global) that prevents sending to an address that unsubscribed, bounced, complained, or was manually suppressed. Account-scope entries are listed and removable on the **Suppressions** page (§6.7); global ones outlive the accounts that caused them and only support can lift them. |
| **Import** | A CSV upload job that adds subscribers to an audience. |
| **Risk review** | An automated spam/abuse assessment of a campaign before it sends: deterministic content checks, plus an optional AI pass that can only raise (never lower) the verdict. Produces a risk level and user-facing fix-it guidance. |
| **Automation** | A flow of steps drawn as a graph on a canvas, entered at one **trigger**, that runs for one contact at a time (welcome series, trial onboarding, win-back). Belongs to one audience. Status: `draft`, `active`, `paused`, `archived`. Carries the trigger, entry/exit conditions, re-entry rule, From sender, theme, footer, timezone and send window. |
| **Automation version** | An immutable snapshot of an automation's graph, made by **Publish**. The draft is edited freely; the live version keeps running untouched. Enrollments pin the version they entered on and finish on it. |
| **Node** | One step in a version's graph: `trigger`, `send` (a whole email, authored in the composer), `wait`, `branch` (a filter or engagement condition, exits `yes` / `no`) or `end`. Identified by a stable key that survives edits and republishing, which is what makes per-step stats and "did they open the welcome email?" conditions possible. |
| **Edge** | A connection from one node's named exit (`next`, `yes`, `no`) to the next node. Each exit has at most one edge; an exit with none ends the flow. |
| **Enrollment** | One contact's passage through one automation version: which node they are on, when they next move, how many steps and emails they have had, and how they left. Status: `active` (running or waiting), `sending`, `completed`, `exited` (with a reason), `failed`. The row that makes once-only re-entry a database guarantee. |
| **Automation send** | One email sent by a send node to one enrolled contact. Recorded on the same send ledger as campaign recipients (keyed by automation, enrollment and node instead of a campaign), so delivery status, opens, clicks, unsubscribes, suppression and webhooks all work identically. |

---

## 6. Features

### 6.1 Campaigns
- Create a campaign with name, subject, preview text, a **sender** (From), and an HTML
  body. The **name is an editable page title** at the top of the composer (falls back to
  the subject if left blank).
- **Email-style composer:** the settings (From, Reply-To, To, Subject, Preview)
  read as the header rows at the top of a real email, with the body flowing directly
  beneath — one continuous message surface.
- **To targets an audience, optionally narrowed:** when the audience has saved
  segments, the To row adds a second picker — "Everyone" or a segment (with its live
  contact count). When the audience has topics, a **Topic** row appears: sending under
  a topic skips contacts who opted out and lights up the per-topic choice on the
  unsubscribe page. Both reset when the audience changes; recipient counts, the
  pre-send personalization check, and the "no recipients" gate all respect them.
- **From is a sender picker:** the From row is a dropdown of the account's saved senders
  (the default / sole sender auto-selects), not free text. A new sender can be added
  inline without leaving the composer.
- **Reply-To (optional):** set a separate address for replies (e.g. `support@…`);
  defaults to the From address when left blank.
- **Autosave only (no Save button):** drafts save automatically a beat (~1s) after each
  edit, with a live "Saving… / Saved" indicator. The title bar carrying it and the
  send actions (Send test, Schedule, Send now) stays pinned while you scroll. Partial drafts are persisted from the
  first keystroke, so nothing is ever lost; everything a send needs is enforced at
  submit/schedule time instead. A brand-new draft is created on the first autosave and
  the URL switches to the campaign in place.
- **Section & column layout builder:** the body is a stack of **sections** that can be
  **added, removed, and drag-reordered**. A new section can go at the end or **directly
  below any section** (the "+" beside it). Removing one is **undoable** from the toast it
  raises, so a section full of writing is never one click from gone. Text, image, and button sections lay out as
  **1, 2, or 3 equal-width columns**, so you can mix a full-width intro with a two- or
  three-up row below it. Changing a section's column count never loses work (shrinking
  folds the extra columns into the last one). Sections serialize to email-safe layout
  tables, so multi-column layouts render in the inbox while staying within the allowlist.
  **Multi-column layouts are responsive:** on phones (and any client narrower than the
  ~600px body) two- and three-up columns, button rows, and side-by-side cards **collapse
  to a single stacked column**, with column images filling the new width — so the email
  reads cleanly on mobile without a separate layout. Desktop clients keep the side-by-side
  layout. A **brand-new campaign opens on a starter layout** (a text block plus a ready-made
  call-to-action button) rather than a blank canvas.
- **Select a section, edit it in one place:** clicking (or tabbing) into any section
  selects it: a blue outline and a tag naming the block. The canvas holds only content
  (writing, button labels, image uploads, dragging); everything else about the selected
  block lives in the **Section** tab of the settings panel on the right: its **type**,
  **columns**, **alignment**, **background**, its kind's own options (a button's link,
  fill, label color and width; an image's alt text and link; a callout's fill and
  corners; a divider's line/spacer style and height; a card's layout; the social links
  and lead-in) and **move up / move down / duplicate / remove**. A canvas hint such as
  "Add a link so this button appears" opens the panel on that exact field. Escape or a
  click outside the sections clears the selection. The panel opens on selection on a
  wide screen; on a phone (where it would cover the email) the block's tag opens it.
- **Templates — ready-made starting points:** a gallery of five hand-built layouts
  (**Product update**, **Launch announcement**, **Founder note**, **Weekly digest**,
  **Event invite**), each shipping both a **section layout** and a matching **global
  theme**, plus a suggested subject line and preview text. It opens automatically on a
  brand-new campaign (dismissible) and is reachable any time from the **Templates**
  button in the composer toolbar. Each card's thumbnail is a live miniature of the real
  email — rendered through the same sanitizer and document wrapper the send pipeline
  uses — so it can never misrepresent the template. Applying one replaces the body and
  theme (confirmed first if you've already written something) but **keeps your subject
  line and preview text**; the suggested copy only fills fields you left empty.
  Applying one is **undoable** from the toast it raises. The gallery's last card,
  **Start blank**, swaps the body for one empty text section in the default look,
  through the same confirm and undo.
  Templates ship **placeholders, never borrowed content**: image slots start empty and
  buttons start unlinked, so an unfinished template can't send someone else's picture or
  a dead link, and every merge tag carries a fallback (`{{first_name|there}}`).
  Templates are available on **every plan** and are **not metered** — they send no mail
  and cost no AI credits, so they're the fastest path to a good-looking email on the
  free tier, which has no AI allowance.
- **Section types** — chosen per section from a type menu, switchable at any time
  without losing work:
  - **Text** — rich content per column (see the WYSIWYG editor below), with a
    **left / center / right alignment** for the section's prose.
  - **Image** — one uploaded image per column that fills the column, with **alt text**,
    an optional **click-through link**, and a **drag-to-set height** (the image covers
    the box and is cropped to it for delivery so it isn't stretched). Uploads are
    PNG/JPEG/GIF/WebP up to 5 MB to managed public storage; on upload, oversized
    images are automatically downscaled (longest edge ≤ 1600px) and re-encoded
    (photos to JPEG, transparent images stay PNG) so the delivered email stays light
    for deliverability and load time.
  - **Button** — one call-to-action button per column (a "button row" for 2/3 columns),
    each with a label (edited directly on the button), link, **fill color** (from a
    palette), light/dark label color, row alignment, and a **width** choice
    (fit-to-label or full-width bar). Renders as a filled, bulletproof table button;
    an unfinished button (no link) never ships.
  - **Image + text (card)** — one image paired with rich text, laid out **image-left /
    image-right / image-on-top**.
  - **Quote / callout** — rich text in a **shaded, accent-bordered box** (background
    tint from a palette) with an optional attribution line.
  - **Divider** — a horizontal **rule**, or a blank **spacer** whose height you drag.
  - **Social links** — a centered (or left/right) row of links to the org's social
    profiles, with an optional lead-in ("Follow us:"). Rendered as text links.
  - **Link fields accept what people actually type.** A button, image, or social link
    written as `example.com` ships as `https://example.com`, and a bare address as a
    `mailto:`. A relative link would be dead in an inbox (there is no page to resolve it
    against) and would also be skipped by click tracking, so the link is completed at
    send time rather than shipped broken. An unsafe scheme is dropped, not delivered.
  - **Per-section background** — any section can be given a **background color** (from a
    palette, or "no fill") that bleeds to the **full width** of the email, with the
    section's content padded inside the band; distinct from a quote's inset callout tint.
  - Buttons, callouts, and section backgrounds use a tightly-validated, **color-only**
    extension of the sanitizer allowlist (`bgcolor` on cells + `<font color>` for label
    text); no inline CSS, classes, or URLs can pass through, so the shared-reputation
    guarantees hold.
  - All section types are available on **every plan** — like all drafting, only
    *sending* is gated.
- **Global styling (the panel's Email style tab):** lets you style the
  whole email at once — **page background**, **content/section background**, **body,
  heading, and link colors**, a **border** (color + width), **image roundness**, and
  **section roundness**. The editing canvas re-themes live as you tune it (true
  WYSIWYG) and the inbox preview is byte-faithful to what ships, at **desktop or phone
  width** (the phone view runs the email's own mobile CSS: the card narrows and
  multi-column rows stack). The theme is stored
  as structured, validated data (plain colors only; bounded sizes) and applied at
  **send time** in an email-safe document wrapper — it never touches the body
  allowlist, so the shared-reputation guarantees and "what you build is what ships"
  invariant both hold. A new campaign starts from a clean default look; **Reset**
  returns to it.
- **Rich-text WYSIWYG editor** (TipTap) — each text column is the same editor, constrained
  to an email-safe HTML allowlist, so what you see is exactly what recipients get.
  Formatting floats in on selection and a "+" insert menu appears on empty lines (no
  fixed toolbar). Insert options: headings, lists, and quotes. Typing `{{` anywhere in
  the text opens the merge-tag list at the cursor. In the editor a tag shows as a
  readable chip ("First name · there") that deletes as one piece; the email itself
  still carries the plain `{{first_name|there}}` token.
- **Merge tags:** `{{first_name}}`, `{{last_name}}`, `{{email}}`, plus **any custom
  field** the audience collects (`{{company}}`, `{{phone}}`, …) — the insert menu lists
  the audience's own fields alongside the built-ins. Tags can carry a **fallback** for
  when the field is empty (`{{first_name|there}}` → "there", `{{plan|free}}`), so
  personalized copy never degrades to "Hi ,". Inserting "First name" from the toolbar
  drops in a fallback automatically. A custom field can also carry a **stored fallback**
  (set on the audience's Fields tab) used when the template has no inline one —
  resolution order: subscriber value → inline fallback → field fallback → empty.
- **Pre-send personalization check:** before sending, the campaign page warns when
  recipients in the chosen audience are missing a field the email uses (e.g. "312 of
  1,200 recipients have no first name — they'll see 'there'"), so a generic greeting
  to a large slice is a deliberate choice, not a surprise.
- **The page-top notices minimize, they never dismiss.** The campaign page's warnings
  — "this campaign can't be sent yet", the personalization check, a paused send, a
  failed safety review — each collapse to their title line with one click and expand
  again the same way, so a standing warning can be moved out of the email's way
  without being thrown away. The choice is remembered for next time. The one blocker
  that can be cleared in place — a missing business mailing address — carries an **Add
  business address** button that saves it without leaving the draft (the same dialog
  the composer's footer preview offers).
- **Footer:** shown in the message and editable — you control the wording (the
  "you're receiving this because…" line, which can use merge tags). The physical
  mailing address and the per-recipient one-click unsubscribe link are appended
  automatically at send time and can't be edited or removed (required by law; exactly
  one working link is guaranteed).
- **Send a test email** before sending for real — to your own address (pre-filled) or
  any addresses you type in, up to 5 per test. The subject is prefixed with `[Test]`.
- **Send now** kicks off a review → recipient-generation → batched-send pipeline.
- **Schedule for later:** pick a future date/time and the campaign parks in `scheduled`;
  a cron sweep releases it into the same review→send pipeline when due (granularity ~15
  min). Reschedule or cancel (back to `draft`) any time before it fires. If a send gate
  (verified domain, non-empty audience) has lapsed by release time, it returns to `draft`
  with a reason instead of sending.
- **Pause / resume** an in-flight send. System-caused pauses self-heal: a campaign paused
  by a provider rate limit, the provider's daily quota, or the plan's monthly email limit
  is auto-resumed by the cron sweep once the constraint clears (user pauses are never
  auto-resumed). A campaign that **paused itself for its own bounce or complaint rate**
  (§6.7) is the user's to resume: the campaign page says why it stopped and that the bad
  addresses are already suppressed, and it never pauses itself twice. Every mid-send
  pause also notifies the account admins (in-app + email), and the "campaign sent"
  notification discloses how many recipients could not be sent.
- **Duplicate a campaign** from the list's row actions menu — copies the content and
  settings (subject, body, audience, sender, from/reply-to, footer) into a fresh `draft`
  with a "Copy of …" name and a clean slate (no recipients, no risk review, never sent).
  Any campaign can be duplicated; the common case is re-running a campaign that sent well.
- **Delete a campaign** from the list's row actions menu or its detail page. A campaign
  that never sent anything is removed outright. One that reached inboxes disappears from
  every list, page and API read, but its send records are kept: they are what the
  reputation window (§6.7), the Metrics page and the unsubscribe links in the delivered
  mail are built on, and deleting a campaign must not be a way to erase a bad bounce rate.
  Blocked only while a send is actively in flight (`generating_recipients` / `sending`);
  pause it first.
- **Live delivery stats:** total recipients, sent, delivered, bounced, complained,
  unsubscribed, failed, skipped — plus a recipient-level table and an undeliverable list.
  (Account-wide and per-campaign rates, including opens, live on the Metrics page — §6.10.)
- **Risk review** runs before send: deterministic content checks (prohibited industries,
  phishing language, purchased-list/cold-outreach signals, link shorteners, misleading
  subjects, sender-identity mismatch, hidden text, …) plus an optional AI pass (`AI_REVIEW_MODE=ai`,
  via OpenRouter on Claude Haiku 5.5 at low effort by default) that judges intent/context
  and can only **escalate** the deterministic verdict, never lower it, so content-embedded
  prompt injection has nothing to gain. The AI pass fails open (a model outage falls back
  to the deterministic result) and is platform-funded: never plan-gated, never charged to
  the org's AI budget. Campaigns and automations always get the full AI pass. On
  transactional mail it is sampled by **review trust** (§6.7): accounts that are new
  (inside the 14-day ramp, under 1,000 delivered emails or under 25 AI-clean reviews) or
  on watch (any phishing-pair block in the last 30 days, a pattern of flagged reviews in
  that window (at least 3, and at least 5% of what the AI reviewed), a reputation
  warning, or a risk pause) get it on every new piece of content; trusted accounts get it
  on one in ten.
  A campaign rated `blocked` is refused. A campaign rated `high` (recommended action
  `block`) is **held**: paused with code `review` before any recipient is generated,
  so nothing sends until an admin approves it from the review queue or the sender
  duplicates and fixes it (a hold rather than a block, because `high` is reachable by
  ordinary product updates; since 2026-10-27, after an AI-rated `high` campaign sent
  475 emails before the ramp cap). `medium` sends and is flagged for admin review,
  except from a **new account** (inside the 14-day ramp), which is also held when the
  AI review names a lure or impersonation (by category or in its rationale), or when a
  `medium` campaign goes to a list that is at least 80% personal mailboxes (Gmail,
  iCloud and similar, 20+ recipients): the pattern of a scraped list (since
  2026-10-27, after a new account sent 496 phishing emails in 15 small campaigns the
  AI had called "a lure"). Every hold pages the team and shows in the admin review
  queue. For
  an automation publish only `blocked` stops it. A **blocked campaign** shows the sender
  exactly what was flagged, concrete fix-it steps, why it matters for sender reputation,
  and a one-click **Duplicate & fix** path (blocked campaigns themselves are immutable);
  medium-risk campaigns still send but surface the guidance as suggestions for the next
  send. The team also reviews flagged campaigns, so false alarms can be released manually.
  **Hidden text** (since 2026-12-19): the review reads what the recipient sees. Text
  the recipient cannot see (the same colour as its background, `display:none`, a zero
  font size, a collapsed box, pushed off screen) is measured, and the AI pass judges the
  visible text only, with any hidden text shown to it separately and labelled. A short
  hidden preview line (preheader) is normal and never flagged. A substantial hidden
  block (at least 400 letters and digits, and at least 20% of the email's text) rates
  the email `high` on its own, so a campaign is held. When the visible body is also
  nearly empty (under 80 characters: an image or a link), the email is `blocked`: a
  campaign or automation is refused, and transactional mail is refused for an account
  inside the 14-day ramp. An established sender's transactional mail is flagged for
  admin review and still sends. Details: `docs/content-review.md`.

### 6.2 AI assist (optional)
AI features are **optional and gated** — if no AI key is configured, the AI UI is
hidden and the app works normally. Powered by **OpenRouter**, defaulting to
**Claude Sonnet 4.6** (`anthropic/claude-sonnet-4.6`, configurable).

AI and **templates** (§6.1) solve different halves and compose: a template supplies the
structure and the look, AI supplies the words. Neither is a required step — the composer
always opens on a writable canvas.

- **Draft a full campaign** from a short brief → generates subject, preview text,
  and a complete **multi-section body** assembled from the builder's blocks — a
  heading, intro, dividers, the occasional callout/quote, a feature row of columns,
  and a single clear call-to-action button — not one flat text block. It drops
  straight into the section builder, ready to reorder, edit, or extend. (Image,
  card, and social blocks still need assets you add, so the draft leaves those to you.)
- **Subject line ideas** — generates 5 alternatives.
- **Preview text** — auto-writes an inbox preview from the subject + body.
- **Edit with AI** — highlight text in the editor and describe the change you want in
  a free-form prompt (e.g. "make this punchier and add a clear call to action"); the
  selection is rewritten to match.
- AI output is run through the same HTML sanitizer; merge tags are preserved.

**AI usage budget (per organization).** AI calls are metered against a shared,
per-org allowance so AI spend stays inside the plan's margin. A single quiet
usage meter (a percentage) lives in the sidebar, just above the organization
switcher — it's the only place the budget is shown. When the allowance is spent,
the meter shows a subtle "resets in Xh Ym", the composer's AI tools disable
themselves, and manual writing continues unaffected.

- The visible allowance is a **rolling 5-hour window** that resets automatically
  (anchored to first use), generous enough for a normal composing session.
- A **monthly ceiling** per org sits underneath as a silent backstop against
  runaway use; normal users never reach it.
- **Both buckets are sized by the plan** (see §4) and climb with the price: 1k,
  5k and 10k carry progressively larger starter allowances, and 25k and up carry
  the full one. The free tier has no allowance at all and is held out of the AI
  routes entirely.
- There is currently **no way to buy more** within a tier — the allowance
  replenishes on reset, and **upgrading is the way to get a bigger one** (the
  "budget spent" message says so, unless the org is already on the full
  allowance). Usage is measured from actual model tokens.

### 6.3 Audiences & subscribers
- Create, **rename**, and **delete** named audiences. Deleting an audience removes it and
  all its subscribers (sent campaigns are unaffected).
- **CSV import** (email, first_name, last_name, **plus any extra columns**, which become
  custom fields keyed by a slug of the header; up to **5,000 rows / 5 MB** per file) with
  dedup, suppression filtering, progress tracking, and re-upload/retry for failed imports.
  Column order is flexible and headers are alias-matched (`email` / `e-mail` /
  `email_address` / Mailchimp's `Email Address`, `first_name` / `firstname` / `first name`,
  Danish `fornavn` / `efternavn`, …). Only an `email` column is required, and a file
  without one is refused at upload with the fix, not after "Import started". Comma,
  semicolon (Excel on a European machine) and tab separators are detected from the header
  row. Upload errors stay on the page with a next step, the Free plan's subscriber cap is
  stated beside Import, and a new audience opens straight onto its import screen. A
  downloadable sample template shows the expected shape. Import
  behavior worth knowing before a migration (§10.2):
  - **Imported contacts land as `subscribed`** unless the file says otherwise — a CSV
    upload is you vouching for consent you already have, so it does **not** run double
    opt-in and sends nothing to anyone.
  - **A `status` column carries opt-outs over**, so a migration never re-subscribes
    someone who had left: `unsubscribed` (and its common synonyms) imports as
    unsubscribed, with an optional **`unsubscribed_at`** column preserving the original
    opt-out date. Rows marked **bounced, spam-complained, or unconfirmed** — including
    Mailchimp's `cleaned` and `pending` — are **skipped**, because a file may not assert
    a delivery failure Day3 never observed, and those addresses belong on the
    suppression list (§6.7). An *unrecognized* value is **never** read as
    `subscribed`: in a real status column it is skipped and counted with those rows,
    since an unknown provider word could mean the person left. A column headed
    `status` that holds no status words at all ("trial", "paid") is the user's own
    data and is kept as a custom field, so it can never silently swallow an import.
  - **Already-suppressed addresses are filtered out on the way in** and reported in the
    import's skip breakdown, so a suppression list loaded first is automatically honored.
  - The import history lists every upload with added/skipped counts (and how many of
    the added came in as unsubscribed) and the reason for each skip (invalid,
    duplicate, suppressed, marked bounced/spam/unconfirmed in the file, over the
    plan's subscriber cap).
  - **Provider exports import as they come.** The parser recognises the real export
    files of beehiiv (its `status` column, tiers as fields), Mailchimp (the
    separate subscribed / unsubscribed / cleaned files: `UNSUB_TIME` makes every row
    an opt-out, `CLEAN_TIME` skips it, and Mailchimp's bookkeeping columns such as
    `LEID`/`MEMBER_RATING` are dropped), Kit (`Confirmed` / `Unsubscribed` /
    `Cold` / ... status words) and MailerLite (`Subscriber` is its email column).
    A `created_at`-style column (`created_at`, `subscribed_at`, Mailchimp's
    `OPTIN_TIME`/`CONFIRM_TIME`) keeps the contact's original signup date.
- **Import from another provider** (beehiiv, Kit, Mailchimp, MailerLite): the
  **Import from beehiiv & more** button beside Import CSV (and in an empty
  audience) opens a dialog: pick the provider, paste an API key, pick the
  publication / audience, start. Details in §10.0. The same import history, progress
  bar and skip breakdown as a CSV import.
- **CSV export** of an audience's subscribers (all statuses, their opt-out dates, and
  their custom-field values) in the same column shape the importer reads, so an export
  round-trips: edit it and re-import it, or take it elsewhere (§10.7).
- **Custom fields:** beyond email/first/last name, a subscriber can carry any number of
  custom attributes (phone, company, …) collected by signup forms or CSV import. They
  show as columns in the subscriber list and are usable as `{{merge_tags}}` in campaigns.
- **Fields tab (field registry):** the audience page has four tabs — **Contacts**,
  **Fields**, **Segments**, and **Topics** (Resend-style, to make switching from
  Resend/Mailchimp feel familiar). Fields is the single catalogue of the audience's
  custom fields (up to 50):
  each has a human **name**, an immutable merge-tag **key**, an advisory **type**
  (text/number/date), and an optional **fallback value** used in campaigns when a contact
  has no value (a template's inline `{{key|fallback}}` still wins over the field's).
  Fields are **auto-registered** wherever a new key enters the system — signup-form save,
  CSV import, manual subscriber add/edit — and can be created, edited, and deleted by
  hand. Deleting removes the field from menus and columns but keeps stored values by
  default (it can reappear if new data arrives with that column); an explicit option also
  strips the values from all contacts. The registry powers the contacts table's custom
  columns and the composer's merge-tag menu, so all three always agree. Existing
  audiences are seeded automatically from their forms and subscriber data on first view.
- **Segments tab:** saved, named filters over the audience's contacts ("plan is pro",
  "company has any value"), built from up to 10 conditions matched **all**/**any**.
  Conditions cover built-in fields (email, first/last name) and every custom field,
  with operators: is / is not / contains / doesn't contain / has any value / is empty /
  greater than / less than (numeric). Segments are **dynamic** — evaluated live, never
  materialized — so membership always reflects current data. The editor shows a live
  "N contacts match" count; the contacts table can be filtered by segment; the campaign
  composer's To row targets "Everyone" or a segment (up to 25 per audience). Deleting a
  segment is blocked while a scheduled/in-flight campaign targets it; drafts fall back
  to the whole audience.
- **Topics tab:** subscription categories contacts can leave (or join) without
  unsubscribing from everything (up to 20 per audience). A topic is **opt-out**
  (everyone subscribed by default) or **opt-in** (empty until contacts join) — chosen at
  creation and immutable after. A campaign can be sent **under a topic**: contacts
  opted out are skipped at recipient generation, and the public unsubscribe page offers
  "Only stop <topic> emails" alongside the full unsubscribe (one-click header
  unsubscribe is always the full one, per RFC 8058). Per-contact preferences are
  editable in the subscriber edit dialog; the tab shows opt-out/opt-in counts.
- **Add subscribers manually**; **edit** a subscriber's email, name, custom fields, and
  topic preferences, or **delete** one outright (distinct from unsubscribe, which keeps
  the record but stops mailing).
- Search and filter subscribers by status or segment; unsubscribe individuals.
- Subscriber-status breakdown per audience.

### 6.4 Signup forms
One form primitive, multiple install surfaces, all hosted on **`go.day3.app`**:

- **Hosted page** — a shareable link (`go.day3.app/<account>/<form>` pretty URL, or
  `go.day3.app/f/<id>` stable URL) for bios, emails, social.
- **Embed (iframe)** — drop-in snippet for website builders (Webflow, WordPress,
  Squarespace, etc.); auto-resizes via `postMessage`.
- **Popup** — JS widget (`embed.js`) triggered by button click, delay, exit-intent,
  or scroll depth. Auto triggers fire **at most once per browser session** — a visitor
  who dismisses the popup isn't shown it again until their next visit (button clicks
  always open it). Dismissal is easy by design: close button, Escape, or a click on
  the blurred backdrop.
- **Raw HTML** — a plain `<form>` that POSTs directly to Day3 (no JavaScript).
- **AI prompt** — a one-click copyable prompt bundling the embed/HTML snippets and
  guardrails (don't rename fields, keep the action URL) that a user pastes into their
  own AI assistant (ChatGPT, Claude, Cursor…) to get the form onto their site.

Form configuration: headline, description, an optional **footer text** block, button
label, success message, optional post-signup redirect, active/off toggle, and a
**double opt-in** toggle. **Design** is tunable from the same panel — a clean,
Apple-inspired set of controls: page & card **background colors**, **heading** and
**body text** colors, **button (accent) color**, **corner roundness**, and an optional
**banner image** uploaded to the asset bucket and shown flush across the top of the
card. Colors are validated (hex/rgb/named only) and applied as inline styles at render
time, so the design carries across the hosted page, the iframe embed, and the popup
widget automatically (the raw-HTML snippet stays "restyle it yourself"). The default
look is a calm, Apple-inspired white card — ink heading, quiet grey body text, hairline
input borders with an accent-tinted focus ring, and a pill-shaped accent button —
applied to every form that hasn't customized its design.
**Fields** are fully customizable — email is always collected, and you can add
any number of extra fields (first/last name, phone, company, anything) with a label,
type, and required flag; each becomes a personalization tag (e.g. `{{phone}}`) usable
in campaigns. A **live preview** updates as you edit, and the
form **autosaves** (no Save button): edits persist a beat (~1s) after each change, with
the same "Saving… / Saved" indicator as the campaign composer.

- **Double opt-in is ON by default** for deliverability. A pending signup is **never
  emailed a campaign** until it confirms via a signed confirmation link (token valid
  30 days). Double opt-in requires a verified sending domain (to send the confirmation).
- **Confirmation emails are metered like every other send.** A confirmation is a real
  email to an address the account does not control, so it reserves against the same
  monthly allowance as campaigns and the transactional API — one meter, never a second.
  The **free tier's forms do work**: they confirm real signups from anyone, drawing on
  the free plan's sandbox allowance (100 emails/month, shared with test sends and
  sandbox campaigns) rather than the org-members-only restriction that applies to free
  campaigns. Past the allowance — or while the account is past due, has sending
  disabled, or is paused for reputation — the signup is still **captured as `pending`**
  and the owner is notified, so nothing is lost and they can rescue it by upgrading or
  fixing the block.
- **Confirmation resends are throttled per subscriber**: at most one every 15 minutes
  and 5 in total. The submit endpoint is public and the recipient is chosen by whoever
  posts to it, so an unthrottled resend is a mail bomb aimed at a stranger. Repeat
  submits always look identical to the visitor.
- **Required fields are enforced server-side**, not only by the browser.
- **GDPR:** consent IP is stored for form signups.
- Form submission is **idempotent** and **never resurrects** an opted-out/suppressed
  address.

### 6.5 Sending domains (deliverability)
Domains and Senders (§6.6) share one **Sending** page in the sidebar, as two tabs:
a sender is an address on a verified domain, and nobody finishes one without the
other. Each domain still opens to its own detail page.
- Add a domain and get the DKIM/SPF/DMARC DNS records to publish. A subdomain
  (`news.yourcompany.com`) is recommended, so newsletter sending stays separate from
  the company's day-to-day mail.
- **Migration guidance at the point of entry.** The add-domain dialog carries a callout
  for anyone arriving from another platform: *use the same subdomain you sent from there*
  — inbox providers track reputation per subdomain, so reusing it carries the history
  over, while a brand-new one starts from zero (§10.6).
- **A domain can only be claimed by one account.** Because a sending domain is a
  single SES identity for the entire platform, adding one that another account
  already has would return SES's account-wide "already verified" state and stamp
  the new row verified with no DNS proof — letting its owner send DKIM-signed,
  DMARC-aligned mail as the other tenant. Adding an already-claimed domain is a
  409, whoever holds it.
- **Removing a domain frees it completely.** The SES identity is deleted along
  with the row (unless another of the owner's accounts still holds the same
  domain), on a manual removal and when an account is deleted.
- **Re-adding a domain that was set up before needs one extra DNS record.** If a
  domain's DKIM records are already live when it is added (it was used on Day3
  before, by this account or another), those records do not prove the new
  account controls it. The setup guide then lists one more record, a TXT at
  `_day3-challenge.<domain>`, and the domain stays pending until it is
  published. Cloudflare one-click setup writes it with the others. A domain
  that has never been set up is unaffected, unless it is still unverified 72
  hours after it was added: then it is asked for the same record.
- **Day3's own domains cannot be added** (`day3.app` and its subdomains, the
  shared test-address domain, the support From domain).
- **Auto-check / manual recheck** of verification status.
- **Recovery from a timed-out verification.** SES stops watching for the DKIM
  records 72 hours after a domain is added and then reports a permanent failure.
  If the records are published later, a recheck detects that they resolve
  correctly and reopens verification against them — the published records stay
  valid, so there is nothing for the user to re-add.
- Optional **Return-Path (custom MAIL FROM)** setup for better deliverability.
- **A verified domain keeps being watched.** DNS changes at the customer's host can
  quietly undo a working setup, and both failure modes are silent: remove the DKIM
  records and Amazon withdraws verification, so mail from that domain fails; remove
  the Return-Path MX and Amazon revokes it, so mail still sends but from a shared
  return address, weakening SPF alignment and inbox placement. Day3 re-reads every
  verified domain a few times a day and notifies the account when either happens,
  so the first sign of trouble is not a failed campaign.
- **One-click DNS auto-configuration via Cloudflare OAuth** (connect a Cloudflare
  account; Day3 writes the records for you).
  - **Existing records are never overwritten.** The required DKIM records sit at
    names only Day3 uses, so they are always written. The optional deliverability
    records (Return-Path, DMARC) share their names with whatever the account may
    already publish — another provider's Return-Path during a migration, or a
    stricter DMARC policy — so when a different value is already there, Day3 leaves
    it alone and reports it, showing both values side by side for the user to
    decide. Verification is unaffected either way.

### 6.6 Senders (From identities)
- The **Senders** tab of the Sending page manages the From name + address pairs
  campaigns send as. Each
  sender lives on a verified sending domain (its address must be at that domain).
- The From details entered when adding a domain become that domain's **first (default)
  sender** automatically; an account can keep several senders per domain and mark one
  default (the one the composer preselects).
- Add / edit / remove senders, or add one inline from the campaign composer. Removing a
  sender never affects campaigns already sent — each campaign snapshots its From at send.

### 6.7 Compliance & reputation
- **Manual approval of every new workspace.** A person approves each new workspace
  before it can put mail in a stranger's inbox. It exists because of 2026-12-20, when
  a four-day-old paid account spammed through the transactional API and got the
  whole SES account paused.
  - **Three states:** `pending` (every new workspace), `approved`, `declined`. Every
    workspace that existed when the feature shipped was approved by the migration.
    The state is independent of the plan (paying does not approve) and of the
    reputation pause, which is checked first and is the stronger stop.
  - **What is held back:** campaign submit and schedule, transactional
    `POST /v1/emails`, enrolling a contact in an automation (and any automation send
    already under way, which is held and goes out once approved), and signup form
    confirmations to anyone outside the team. Over the API and MCP the refusal is
    `403 sending_not_approved` with a link to the form.
  - **What still works:** everything else. Drafting, importing, domains, forms,
    automations on the canvas, sandbox sends to the workspace's own members on the
    Free plan, and test emails to its own members on any plan.
  - **The request:** a short form, "Tell me what you'll use Day3 for", on the
    dashboard, in the setup checklist and at `/approval`, which every send-blocked
    notice links to. It asks what they will send (required, a sentence or two), where
    their contacts come from (required) and their website (optional). After sending
    it reads "Thanks, your request is with me. I review requests personally, usually
    within a day", shows their answers, and lets them change the answers while they
    wait. A declined workspace is pointed to connect@day3.app rather than back to the
    form.
  - **The decision** reaches the workspace's admins in the app and by email, written
    in the first person by the founder. Staff decide from the queue in §6.9.
- **One-click unsubscribe** (RFC 8058 / `List-Unsubscribe`) with HMAC-signed tokens,
  plus a public unsubscribe page. When the campaign was sent under a **topic**, the
  page offers "Only stop <topic> emails" alongside the full unsubscribe (the one-click
  header flow is always the full unsubscribe — mail clients present no choice UI).
- **Mailing address required to send:** a campaign cannot be submitted or scheduled
  until the account has a company mailing address (it's rendered into every footer
  for CAN-SPAM); the send gate blocks it with a message that fixes it on the spot —
  an **Add business address** button on the campaign page and in the composer's
  footer preview, no trip to Settings.
- **Automatic suppression** of bounced/complained/unsubscribed addresses (per-account
  and global scopes).
- **A Suppressions tab** on the Audiences page is the account's blocklist made
  visible: every address Day3 refuses to mail, with the reason (unsubscribed, bounced,
  marked as spam, added by hand, blocked by the provider), when it was blocked, and
  whether it arrived by hand or over the API. Searchable by address, filterable by
  reason. It applies account-wide — every audience, campaigns and transactional sends
  alike.
  - **Add addresses** by pasting a list (one per line, or a comma-separated column
    lifted straight out of another provider's export) with an explicit reason. This is
    the no-code way to bring a bounce/complaint list over during a migration — do it
    *before* importing contacts and those addresses are filtered out on the way in
    (§10.2). Very large lists go through `POST /v1/suppressions` instead.
  - **Un-suppress** an address, which is the product's only undo for a suppression and
    exists precisely because a mis-pasted list would otherwise make an audience
    permanently unmailable. It clears the block and returns contacts our own machinery
    had marked `bounced` / `complained` / `suppressed` to `subscribed` — but **never
    resurrects someone who unsubscribed themselves**; that reversal is theirs to make
    (by signing up again). The confirmation says so, and warns that re-mailing a
    hard-bounced address costs sender reputation.
  - **The public API is add-only on purpose** — there is no `DELETE /v1/suppressions`,
    so a leaked key cannot unblock addresses that bounced or complained in order to mail
    them, and a scripted mistake cannot be scripted away in bulk (§6.14).
  - **Platform-wide (global) suppressions are never listed** to an account — they are
    addresses that opted out or complained anywhere on Day3, so enumerating them would
    expose other accounts' recipients. Searching one exact address does report that it's
    blocked platform-wide and that only support can lift it.
- **Bounce/complaint handling** via SES → SNS webhooks updates recipient status and
  suppresses bad addresses. Reputation enforcement is **graduated** and mirrors what
  Amazon SES applies to the shared sending account (SES reviews at 5% bounces / 0.1%
  complaints and stops a sender at 10% / 0.5%). Every tier needs a bad **rate** *and*
  enough bad addresses behind it to believe the rate; a percentage on a small send is
  noise, and one "report spam" click is never a signal on its own.
  - **A campaign pauses itself** when its own hard-bounce rate reaches **5%** (with at
    least 20 bounces) or its complaint rate reaches **0.1%** (at least 3), judged only
    once 200 emails (or a quarter of a small campaign) are out. It happens **once per
    campaign**: the user resumes it from the campaign page (every bounced or
    complained address is already suppressed, so resuming is safe), and it will not
    pause itself again. The admins get an email and an in-app notification that says
    how many bounced, why inbox providers care, that the bad addresses are gone, and
    what to check before resuming.
  - **The workspace is warned** (email + in-app, at most once a week) when its
    trailing-window rate reaches 5% bounces (at least 20) or 0.1% complaints (at least
    2). Sending continues; the Metrics page's Reputation card goes amber.
  - **The workspace is paused** (one-way: only an operator lifts it, and pages on-call)
    at **8% bounces with at least 50** of them or **0.3% complaints with at least 5**
    (from at least 3 separate spam reports; a warning needs at least 2),
    or at the warning rate once **two campaigns** in the window have paused themselves.
    The notification explains that this is the line where SES would restrict the whole
    platform, that nothing sent is lost, and how to get re-enabled.
  - **Spam rejections count too, and they move first.** When a mailbox provider
    refuses a message for its *content* ("suspected spam", a DMARC policy failure, a
    blocklist hit) SES reports it as a soft bounce, so none of the rates above ever
    saw it. That is the receivers telling us directly what they think of a send, and
    it shows up long before the hard bounces or the complaints do. Day3 tracks it as
    its own rate: **warned at 5%** (at least 25 refusals), **paused at 15%** (at
    least 100). An honest newsletter sits well under 1%. The bars are wide because
    one corporate filter having a bad day must not be able to pause an account.
  - Deleting a campaign never resets these numbers: a campaign that reached inboxes is
    hidden, not erased (below, §6.3).
- **Every send is content-reviewed, whichever door it came through.** The automated
  pre-send safety review (§6.1) is not a campaign feature — it runs on transactional
  mail sent through `POST /v1/emails` as well, using the same engine, so there is no
  path into an inbox that skips it.
  - Reviewed **per distinct piece of content**, not per request. A transactional API
    sends one message per recipient, so reviewing every request would be unaffordable;
    instead the verdict is cached against a fingerprint of what the email says and
    where it points. Per-recipient variation (tokens, names, amounts, tracking query
    strings) is normalised away, so a password-reset template is reviewed once and
    then free forever — while changing the destination of a link is a *new* fingerprint
    and earns a fresh review.
  - The deterministic checks run inline on the request (a refused email costs the
    caller a `422 content_blocked` and costs Day3 nothing); the AI pass runs in the
    worker before the send, so a caller never waits on a model.
  - **The AI pass is sampled by review trust.** Each account is `new`, `watch` or
    `trusted` (thresholds in §6.1 and `docs/review-trust.md`). New and watch accounts
    get the AI pass on every new piece of content; trusted accounts on one in ten. The
    deterministic checks still run on every send, and for an established sender the AI
    verdict never refuses transactional mail anyway, so on a trusted account the model
    is monitoring rather than protection. Content that skipped the AI pass is reviewed
    by it on its next send if the account loses trust, and a change of tier reaches every
    worker within ten minutes. One stray AI flag does not cost an account its trust, since
    honest alerts draw an occasional false positive. This exists because one uptime-alert customer produced about 1,400
    distinct pieces of content a month (one per monitored site), nearly all of the AI
    review spend.
  - **Brand impersonation is the thing it is tuned to catch.** Mail that signs as one
    company in the From name while being authenticated by an unrelated domain, and
    that also asks the reader to sign in, verify, pay or claim a refund, is refused
    outright. So is mail carrying another email provider's tracking pixel while
    wearing a brand it does not own — the signature of a template lifted out of
    somebody else's genuine email.
  - Each of those signals is harmless on its own and none of them blocks alone: real
    password resets say "verify your account", real newsletters link to the companies
    they write about, and a customer migrating from another platform often pastes in a
    template with the old pixel still in it. It takes a **combination** to block. Two
    combinations do: impersonating a brand while asking for credentials (or while
    carrying that brand's lifted template), and asking for payment or sign-in details
    behind a link to a throwaway page-builder host (ClickFunnels, Google Forms, and
    app-hosting subdomains such as `*.vercel.app` that are *not* the sender's own:
    `acme.vercel.app` sent from acme.com is the sender's product, not a throwaway page).
    Account-threat wording ("your account will be suspended") counts as the ask in
    both combinations; on its own it is ordinary dunning mail and sends.
  - **What does not count as impersonation:** a free-tier send on Day3's shared test
    domain naming the user's own company (it only reaches their own team), and a
    sending domain that is the brand plus a common SaaS affix (`getacme.com`,
    `acmehq.com` linking to acme.io). Prohibited-industry terms name the promotion,
    not the word: "Web Crypto API" or "we're betting on edge" is a product update.
  - **Transactional mail from an established sender is never dropped on a guess.** Only
    the two precise phishing combinations above refuse mail from a workspace past its
    two-week ramp. An AI or keyword verdict on such a sender is recorded for Day3's
    team and the email still goes out: a password reset, receipt or monitoring alert
    that silently never arrives is worse than almost any false positive. Established
    senders are policed by their reputation (bounces, complaints, spam rejections)
    instead, which measures what recipients actually did.
  - **New workspaces are held to a higher bar.** Inside the ramp, any `blocked`
    verdict refuses the email, and one of the phishing combinations pauses the
    workspace automatically. A model verdict alone never pauses anyone.
  - Automated notifications that name third parties (an SSL or uptime alert about a
    customer's site, a domain-expiry warning) are reviewed as what they are: the named
    site is the subject of the message, not a claim about who sent it.
- **New workspaces ramp up their sending.** For the first two weeks an account's
  daily send ceiling rises with its age (250 on day one, then 2,000, 10,000 and
  50,000, lifting entirely after 14 days), capped always by the plan allowance and
  never exceeding it. This is standard practice for new senders and it is good for
  honest customers: a brand new domain that mails 50,000 strangers on its first night
  gets filtered on reputation grounds no matter how clean the list is. Support can
  lift the ramp for an account they have looked at. When the ramp is what stopped a
  send, the message says so and does **not** suggest upgrading — the plan was never
  the problem. That holds for campaigns too: a campaign paused by the ramp says it
  resumes at 00:00 UTC and waits for it, and the usage card shows the day's ceiling
  while the ramp applies.
- **A domain that was used for abuse is banned platform-wide.** Support can ban every
  sending domain on an account; the ban is on the domain *name*, so deleting the domain
  and re-adding it on a fresh workspace is refused, existing rows for it stop sending
  everywhere at once, and a paused workspace cannot delete its domains to free them.
  Banning is a separate action from pausing: a workspace paused for a stale list keeps
  its domain.
- **Public Privacy Policy and Terms** pages (`/privacy`, `/terms`), linked from the
  marketing footer.

### 6.8 Billing & account settings
- Billing page: current plan, subscription status, monthly usage, renewal date, and
  a plan picker built as a bandwidth slider over a focus carousel. The user slides
  along the email-volume ladder ("how many emails per month?", free → 1M); the
  matching tier card snaps into focus in a horizontally scrolling row of all tiers
  (scaled up, neighbors dimmed), and scrolling the row moves the slider in sync. Only
  the focused card exposes the billing CTA, which drives Clerk Billing directly —
  upgrades/switches open Clerk Checkout, "Downgrade to Free" opens Clerk's
  subscription drawer to cancel (Clerk handles proration). Past the top tier the
  carousel ends with a dashed "Need more?" card ("Custom" / 1,000,000+ emails/mo;
  the numbers derive from the catalog's top plan, not hardcoded copy)
  whose "Contact us" opens an in-app message form — like the Help widget, it
  relays to the support inbox with the user as Reply-To — custom volume is
  arranged manually, not self-serve. A Free account opens the carousel on the
  cheapest plan that sends (its own card's only button would be "Current plan"), and
  the Free card describes what Free does: test sends to your own team. Upgrade links
  from test-mode surfaces carry `?next=`, and once checkout settles on a plan that
  sends, Billing returns the user to that page.
- A paid account still on the Day3 test address sees "send from your own domain" as
  the send blocker up front: the test address only carries sandbox mail, so Send is not
  offered and then refused.
- Settings: company mailing address (legally required in email footers) and Clerk's
  organization management (team members, org name, logo).
- **Deleting an account is real erasure (GDPR right-to-erasure).** Deleting the
  organization (Clerk's "Delete organization") permanently erases everything it owns —
  subscribers, campaigns, imports, forms, domains, senders, email events, notifications,
  and the account itself — plus its uploaded files (import CSVs, images) and its verified
  SES sending identities. A member deleting their own user is stripped from every org
  they belonged to; an org left with **no members** is erased in full the same way (a
  memberless org is unreachable). The one thing that survives by design: **global
  unsubscribe/complaint suppression records**, so a deleted account can never cause us to
  re-email someone who opted out (a legal duty that outlives the account). Erasure runs
  as a background worker job and is irreversible — there is no grace-window undo.

### 6.9 Admin (staff only)
- Platform overview: account counts, campaigns by status, recent failed/dead-letter jobs.
- **Amazon SES card:** the whole SES account as AWS judges it, read live: enforcement status
  (healthy / probation / shut off), production access, the 24-hour quota and send rate, and
  bounce/complaint rates over the last 14 full days from Virtual Deliverability Manager,
  shown against Amazon's own review (5% / 0.1%) and pause (10% / 0.5%) bars. Staff-only and
  informational: it never feeds per-account enforcement (§6.7), which uses Day3's own ledger.
- Per-account drill-down: pause/resume sending, usage, bounce/complaint rates, domains, campaigns.
- **Campaign review queue:** approve & send, or block (with reason) flagged campaigns.
- **Sending approvals queue** (`/admin/approvals`): the workspaces waiting for a manual
  sending decision (§6.7), oldest request first, each with its answers, plan, signup
  date, owner email and website, and **Approve** / **Decline**. A filter reaches
  workspaces that have not asked yet (they can be approved by hand) and past
  decisions (which can be reversed). Each new request is also mailed to the support
  inbox, and each decision is written to the admin audit log.
- Force-verify a domain; suppress addresses globally.
- **Abuse response on the account page**: what the pre-send review has refused for
  this account (subject, From, verdict, and how many sends each verdict has stopped
  — the number that separates one customer mistake from an attack in progress), the
  account's API keys with a **Revoke** button, and a **Lift send ramp** toggle.
  Revoking matters during an incident: pausing an account refuses its sends, but the
  caller keeps hammering the API until its key stops authenticating. A **Ban domains**
  action bans every domain on the account platform-wide (§6.7).

### 6.10 Metrics (deliverability, reputation, engagement)
A dedicated **Metrics** page (in the main nav) aggregates sending performance across
**every** send the account made, with a **source scope** selector — All sends /
Campaigns / Automations / Transactional (API) — and, within the campaign and
automation scopes, a second selector for one campaign or one automation.

The page is split by what a number *means* rather than by who sent it, because the
three kinds of mail do not share one shape:

- **KPI tiles** (campaigns and automations): sent, delivered, opened, clicked,
  bounced, complained, unsubscribed.
- **Deliverability:** a sent → delivered → opened → clicked funnel with the delivery
  rate.
- **Reputation** *(never scope-filtered)*: bounce-rate and complaint-rate gauges over
  the **same trailing window, the same thresholds and the same address-level counting
  the auto-pause itself uses** (§6.7) — not a lifetime, campaign-only average scaled
  to the provider's published review bar. It shows the pause thresholds inline
  (bounces and the minimum count behind them, complaints likewise), says when volume
  is still too low for the rates to mean anything, and carries a **by-source
  breakdown** (Campaigns / Automations / Transactional) so an account whose numbers
  are sliding can see which stream is responsible — a bad campaign audience is
  cleaned, a bad API integration is fixed in the customer's own code. The split is
  computed from the same reads as the headline, so it always adds up to it.
- **Engagement:** open rate, click rate, and unsubscribe rate against delivered mail.
  Campaigns and automations only, and labelled as such — transactional mail carries
  no tracking.
- **Transactional (API):** its own section, because the funnel does not apply. There
  is no tracking pixel on a password reset, no tracked links in a receipt and no
  unsubscribe on either, so opens/clicks/unsubscribes are absent rather than zero.
  What it reports instead: volume **counted in addresses** (one API call can address
  up to 10 people, and addresses are the unit the bandwidth meter and the provider
  both use) alongside the API-call count, delivered / bounced / complained,
  **"never sent"** (failed + suppressed — mail that never left, which usually means
  the integration needs fixing rather than the address), queued, and a **by-sender**
  breakdown grouped by From address, which in practice is one per feature
  (billing@, security@, notifications@). Bounces and complaints are counted per
  address from `email_events`, exactly as the reputation guard counts them, so the
  two cards on the page cannot disagree. On the "All sends" scope this appears as a
  compact summary with a link into the full view.
- **By campaign** and **by automation:** sortable, searchable breakdown tables of
  per-entity rates.

Deep links: a sent campaign's "See opens & clicks" opens the page scoped to it
(`?campaign=`), `?automation=` does the same for an automation, and `?source=api`
opens the transactional view.

**Open tracking:** every sent campaign or automation email carries a per-recipient,
HMAC-signed 1×1 tracking pixel served from `/api/track/open`. The first load stamps the
recipient's `opened_at` and records one `open` event; repeat loads are no-ops, so opens
are counted once per recipient. Privacy proxies (e.g. Apple Mail Privacy Protection)
pre-load images, so open rates can be overstated — surfaced as a caveat in the UI.

**Click tracking:** content links in the body are rewritten per recipient to redirect
through `/api/track/click`, which records the click and 302s to the destination. The
destination URL is HMAC-signed into the token (never read from a query param), so the
redirect can only ever land on a URL we issued — it cannot be turned into an open
redirect. Only absolute http(s) links are tracked; the unsubscribe link is never
rewritten. The first click stamps `clicked_at` (and back-fills `opened_at`, since a click
proves an open) and records one `click` event; repeat clicks are no-ops. Per-link
click breakdowns are not surfaced yet (the click event stores the URL for future use).

Transactional mail is deliberately **not** open- or click-tracked: pixel-tracking a
password reset is a privacy decision, not a metrics convenience. If it is ever wanted
it belongs as an opt-in flag on `POST /v1/emails`, never as a default.

### 6.11 Activity (every email you sent)
A dedicated **Activity** page (in the main nav) lists every email the account sent,
newest-first, whichever producer sent it: campaign sends, automation sends and API
(transactional) sends in one list, one row per email, with its current status. It
answers "did jane@example.com get the newsletter, and if not, why?" for any kind of
send:
- **Rows are sends, not events.** Each row shows when, the status (queued, sent,
  delivered, bounced, marked as spam, unsubscribed, failed, suppressed, skipped) with
  an "Opened"/"Clicked" hint beside a delivered campaign email, the recipient (and
  "+n" for a multi-recipient API message), what it was (campaign name, automation
  name, or the API message's subject) and the source.
- **Filters:** source (campaigns / automations / API), status (including opened and
  clicked as engagement filters), campaign, and a search box matching the recipient
  email (substring; API sends also match on subject). Offset-paginated with "Load
  more". Deep links: a sent campaign's "Troubleshoot a recipient" lands here filtered
  to that campaign (`?campaignId=`); the retired `/emails` URL redirects to
  `?source=api`.
- **Detail drawer:** clicking a row opens a side panel with a plain-language
  explanation of the status (e.g. permanent vs. temporary bounce, what suppression
  means), the recipient(s), a link to the campaign (or the automation / the API
  message's subject, From, Reply-To, tags and `eml_` id), the error, and the
  **timeline**: accepted, handed to the provider, delivered, opened, clicked,
  bounced (with the SMTP diagnostic), and so on, with each raw provider payload
  behind a collapsed "Technical details" section. An API send also shows its
  rendered content until the retention prune.
- **Data:** a union of the two send ledgers, `campaign_recipients` (campaign and
  automation rows) and `transactional_emails`, projected onto one shape in
  `src/services/activity.ts`; the timeline reads the append-only `email_events`
  table by whichever id column the events carry. Read-only. The `</>` API panel on
  the page carries the transactional-send snippets and the free-tier sandbox banner
  shows when the API source is selected.

### 6.12 In-app help
A **Help & docs** button sits at the bottom of the sidebar on every page. It opens a
popover with two things: the written help for the page you are on, and a message box.

**Reading comes first**, because it usually answers the question without costing anyone
a reply. The links are chosen by route, not fixed: Sending offers the SPF/DKIM/DMARC
explainer, Audiences offers the Contacts reference and the list-migration guide, Billing
offers the pricing pages. Each shows a one-line summary of what it answers, so the list
is scannable by someone who has not read it before.

Help lives on two domains and they are not interchangeable:

- **`docs.day3.app`** is the **API reference** — written for someone with an editor
  open, and covering only what the v1 API covers.
- **`day3.app`** carries the long-form help — deliverability, SPF/DKIM/DMARC, double
  opt-in, the GDPR — which is what most users need when they get stuck.

There is deliberately **no flat "Documentation" item in the sidebar**: a single link to
the reference drops a non-technical user on `POST /v1/emails` when what they wanted was
the DNS explainer. The route→help map lives in `src/lib/docs-links.ts` and is the single
source for every docs link in the product; a test asserts every reference link resolves
to a page that exists and that no page ships a hardcoded docs URL.

Beyond the popover, the reference is linked wherever a developer is already working: the
`</>` API panel deep-links the page for the resource in view (and follows the open tab on
an audience), the API keys page links the quickstart, MCP tools and conventions, and the
webhooks section links the payload and signature reference. The DNS setup guide and the
Reputation card link the deliverability long-form.

Sending a message relays it to the support inbox (`connect@day3.app`) with the signed-in
user set as Reply-To, so the team can reply straight back by email. The popover also
links the same address directly for users who prefer their own mail client. Available on
every plan.

### 6.13 Notifications
Day3 tells you about things that happen while you're not looking, on two channels:
- **In-app bell** in the sidebar (with an unread count) lists recent account events
  newest-first; opening it marks them read. Backed by a `notifications` table.
- **Email** to the account's admins for the same events (so a closed tab isn't a
  blind spot), sent from the Day3 support identity.

Events raised: a **scheduled send that couldn't start** (a gate lapsed by its due
time — the campaign returns to drafts with the reason, and you're told rather than
left to discover it), a **campaign finishing sending** (with the reached count and a
link to its results), **signups turned away at the free-plan subscriber cap**
(throttled to once a day, with an upgrade link), a **sending domain that
regressed** after having worked (verification or Return-Path lost, §6.5), the
**decision on a sending request** (approved or declined, §6.7), and the
three reputation events of §6.7: a **campaign that paused itself** for its own bounce
or complaint rate, a **reputation warning** for the workspace (at most once a week),
and the **workspace being paused**. Each of those says what happened in numbers, why
inbox providers and SES care, and what to do next. The service fails open — a
notification never blocks the flow that triggered it.

### 6.14 Public API (v1) — audiences, campaigns and transactional email over HTTPS

A REST API at **`/api/v1`** does three jobs: it **sends transactional email**
(`POST /v1/emails` — see §6.15), it exposes everything inside Audiences —
audiences, contacts, custom fields, segments, topics, and the suppression list —
so teams can manage their lists from code and **migrate from another provider**
(Resend, Mailchimp, …) with a short script (§10), and it exposes **campaigns**, so a
newsletter can be written, previewed and sent from outside the app (see §6.17).
Full reference spec: `docs/api-v1-spec.md`.

- **Auth:** bearer API keys (`day3_live_…`), created and revoked on the **API keys**
  page (its own item in the sidebar), org admins only. The full key is shown once at
  creation; only its SHA-256 hash is stored. Keys cannot manage keys (no key
  endpoints in the public API). Every key belongs to one organization and every
  request is scoped to it.
- **Scopes:** the base grant is wide: read and write contacts, audiences and
  campaign *drafts*, and list automations. Three actions need an explicit
  opt-in, each chosen at key creation, off by default, and none can be added to
  an existing key (granting one means minting a new one, so a key's powers stay
  visible in the list rather than drifting). **`campaigns:send`** covers sending
  or scheduling a campaign to a real audience. **`automations:enroll`** covers
  `POST /v1/automations/{id}/enroll`, which starts a flow of real emails to one
  address (§6.19). **`webhooks:manage`** covers webhook endpoints (§6.16). The
  send scope exists because of MCP (§6.17): a script does what its author wrote,
  but an agent holding the same key decides for itself, and "email everyone" is
  not a decision to hand over by default.
- **Automations over the API** (§6.19): `GET /v1/automations` lists the
  account's automations (id, name, status, trigger, audience, live version) on
  the base grant. `POST /v1/automations/{id}/enroll` with `{ "email",
  "attributes"? }` enrolls one address, creating the contact as `subscribed` if
  it is new and `attributes` are given (same rules as adding a contact), and
  returns the `outcome` (`enrolled`, `already_enrolled`, `not_subscribed`,
  `suppressed`, `entry_filter_no_match`, `automation_not_active`, ...) plus the
  `enrollment_id`. Idempotent under `Idempotency-Key`. Building, publishing and
  pausing an automation are app-only for now.
- **The API keys page is documentation you can run.** The full reference lives at
  **`docs.day3.app`** (linked from the page, and deep-linked from every `</>` panel);
  what sits below the key list here is the part worth having prefilled with the
  account's own audience id and key:
  - a **quickstart** (base URL → `export DAY3_API_KEY=…`, prefilled with the key
    just minted → a verification request),
  - **copy-paste prompts for an AI coding assistant** — *integrate into my app*,
    *migrate from another provider*, *keep my users in sync* — each carrying the
    complete API reference inline, so an assistant writes working code without
    looking anything up. The reference is also copyable on its own, as Markdown to
    drop into a repo's `AGENTS.md` / `CLAUDE.md`. Prompts never contain a live key:
    they instruct the assistant to read `DAY3_API_KEY` from the environment.
  - **cURL / JavaScript / Python snippets** for the things people actually do
    (send a transactional email, add a contact, import a list, unsubscribe
    someone, list contacts, import a suppression list), and a map of every
    endpoint.
  - **A subscriber-cap warning shown up front** on a capped (free) plan, stating
    the exact remaining headroom. An import that would cross the cap is rejected
    whole, on the first batch, so the page says so before anything is copied —
    and the same figure is written into the AI prompts, instructing the assistant
    to count the source rows and stop for an upgrade rather than half-migrate.
- **The API panel (`</>`) brings the API to the resource pages.** Next to the page
  title on Audiences (list and detail), Sending (both tabs, and each domain's detail)
  and Activity sits a small `</>` button that slides out a panel with everything a
  developer needs *for the resource in view*: the base URL, API-key status (with a
  one-click path to create a key when the org has none), **every id on the page as
  a copyable row** (audience id, segment ids, topic ids, field keys, domain and
  sender ids), cURL/JS/Python snippets scoped to the open tab (contacts, fields,
  segments, or topics — prefilled with the real ids), and a copyable **AI context
  pack** — the ids in view plus the full API reference, ready to paste into an
  assistant ahead of any request. Domains and senders have no v1 endpoints; their
  panels say so plainly and show ids for support purposes instead of pretending.
- **Migration-first design** (the full playbook is §10):
  - **Batch endpoint** — up to 1,000 contacts per call with per-row results,
    counting as a single rate-limit request.
  - **Upsert + address-by-email** — contacts are addressable by id *or* email;
    `?upsert=true` merges instead of conflicting.
  - **Bring your opt-outs** — contacts can be created with
    `status: "unsubscribed"`, and the account's **suppression list can be
    imported** (`POST /v1/suppressions`, explicit reason required, add-only via
    API; un-suppression stays a deliberate act in the app).
  - **Custom fields** — free-form `attributes` on contacts auto-register in the
    audience's field registry, same as CSV import.
- **Conventions:** JSON + snake_case, cursor pagination, stable machine-readable
  error codes in one envelope, `Idempotency-Key` replay on POSTs, per-account rate
  limit (~10 req/s) with standard `RateLimit-*` headers.
- **Plan rules apply identically:** the free tier's 500-subscriber cap gates API
  writes too (batches that would cross it are rejected whole, never partially
  applied).

### 6.15 Transactional email — the dev-first sending API

Day3 sends an app's operational email — password resets, receipts, magic links,
alerts — through one Resend-style API call. It is a **headline product surface**:
its own **Emails** page in the sidebar, its own API endpoints, and its own docs
in the API panel. The design goal is "integrated in ten minutes": precise
synchronous errors, copy-paste snippets, and a sandbox that works before paying.

**The API** (auth, conventions, and error envelope shared with the rest of v1):

- `POST /v1/emails` — send. Body: `from` (any local-part on a **verified sending
  domain** — `"Acme <notify@acme.com>"` or a bare address; no pre-created sender
  needed), `to` (string or array, up to **10 recipients**; more is a
  `400` that states the limit; one email id comes back, and each recipient is
  sent their own message addressed only to them, so recipients do not see each
  other),
  `subject`, `html` and/or `text`, optional `reply_to`, optional
  `list_unsubscribe`, custom `headers` (platform-owned ones like
  `List-Unsubscribe` are reserved), and string `tags`. Returns the email object
  (`eml_…`, `status: "queued"`) immediately; delivery is asynchronous and
  typically takes a couple of seconds.
- **`list_unsubscribe` for the bulk-shaped sends.** Not every caller on this
  API is sending a password reset. Outreach with a real opt-out, an operational
  digest, a one-off announcement: for those, RFC 8058 one-click unsubscribe is
  a deliverability requirement at Gmail and Yahoo and a legal one under
  CAN-SPAM. Pass one https URL and Day3 emits the header pair
  (`List-Unsubscribe: <url>` and `List-Unsubscribe-Post:
  List-Unsubscribe=One-Click`). The header names themselves stay reserved on
  purpose: routing the capability through one validated field is what makes the
  bracket and One-Click forms right by construction instead of right only when
  the caller remembered both. Omit the field and the mail carries no
  unsubscribe at all, which is still the correct default for transactional.
- `GET /v1/emails/{id}` — the status poll: `queued` → `sent` → `delivered` (or
  `bounced` / `complained` / `failed` / `suppressed`) plus the raw `events`
  timeline. `GET /v1/emails` lists sends, filterable by `?status=`.
- **`Idempotency-Key` makes retries safe** — the single most important
  transactional DX feature; a network-failure retry can never double-send a
  password reset. The key is claimed *before* the send is processed, so even a
  client retry that races its own first attempt resolves to one email (the
  loser gets a "already in progress" 409).
- **Transactional ignores unsubscribes but honors deliverability suppressions**:
  someone who unsubscribed from the newsletter still gets their password reset;
  an address that hard-bounced or complained is rejected up front with
  `email_suppressed`.
- Its own rate bucket (default 120 sends/min per account, env-tunable) inside
  the general API limit, plus an aggregate content-size ceiling.
- **Header-injection hardened**: the `from` display name is emitted as a
  quoted string and may not contain bracket/quote/control characters, so it can
  never smuggle a second mailbox (which in a shared SES account would mean
  sending as another tenant's verified domain); control characters are rejected
  in the subject, header values and addresses; and callers cannot set
  auth/trace headers (`DKIM-Signature`, `Authentication-Results`, `ARC-*`,
  `Received`, `Sender`), the unsubscribe headers, our own attribution headers,
  or any `X-SES-*` (which could redirect event tracking).

**Reliability** (same non-negotiables as campaign sending, §7.2): the API
validates everything synchronously (domain, plan, quota, suppression), persists
the email to Postgres, reserves quota atomically, and enqueues an ID-only job.
Transactional jobs ride the same BullMQ queue at **top priority** — every job
type carries an explicit priority, so a password reset never waits behind a
100k-recipient campaign drain. The worker's send is duplicate-safe by the same
status-ledger claim pattern as campaigns: only provably-unsent errors retry;
ambiguous ones go terminal (observable via the API) rather than risk a double
send. The cron sweep fails crashed sends, re-enqueues lost jobs, gives up
loudly after 6 hours, and prunes bodies after **30 days** (metadata stays).

Bounces and complaints on transactional mail feed the suppression list **and
count toward the account's reputation auto-pause** (§6.7) on equal footing with
campaign sends — the API is the higher-volume path and the one that skips
campaign review, so excluding it would have left the 4%-bounce guard blind
exactly where it matters most. One API email can have up to 10 recipients, so
it counts as up to 10 sends against the monthly allowance, the new-account daily
ramp and the reputation window.

**One message per recipient (since 2026-12-20).** An email with several
recipients is delivered as a separate provider message to each, addressed only
to that person. The API call is unchanged and still returns one email id. What
a customer can see: recipients no longer see each other in the To header (and
reply-all reaches only the sender), `GET /v1/emails/{id}` lists the outcome per
address in `recipients`, and the `email.sent` / `email.failed` webhooks arrive
once per recipient. The email's own status summarizes its recipients: `queued`
while any is waiting, then `complained` / `bounced` if any recipient did,
`delivered` once all that were sent are delivered, otherwise `sent`; `failed`
or `suppressed` only when nobody was sent. If some recipients could not be
sent, `error` names them. The reason for the change: on a shared message one
"report spam" click names every recipient, and the provider counts a complaint
for each (five reports became about 182 complaints on 2026-12-20). Now a bounce
or a complaint is always exactly one address: that address is suppressed, and
it counts once. Mail sent before the change keeps its old accounting: a report
the provider cannot pin on one recipient is one report that suppresses nobody
and counts for every recipient it names. The recipient ceiling used to be 50;
it is 10 because a transactional email goes to the people it is about, not to
a list.

**The Activity page** (§6.11) is the log: every API send sits in the same list as
campaign sends, with status chips, recipient/subject search, a status filter, and
a detail drawer with the delivery timeline, error, tags, provider message id, and
a rendered content preview (until the 30-day prune). Filtering the source to API
(the retired `/emails` URL redirects there) shows the API-only view; its `</>` API
panel carries verified from-domains, send/status/list snippets, and an AI context
pack, and the empty state routes a first-time user to an API key. SES
delivery/bounce/complaint webhooks update each email live, per recipient: each
recipient is its own provider message, so each notification is about exactly one.

**Plans:** sends draw from the same monthly allowance as campaigns; the free
tier gets the member-only 100/month sandbox (§4). Delivery lifecycle statuses,
per-email, come free with the existing SES event pipeline.

> Source of truth in code: routes `app/api/v1/emails/**`, shared vocabulary
> `src/services/transactional.ts`, worker job
> `src/queue/handlers/send-transactional.ts`, sweeps in `src/queue/cron.ts`,
> UI `app/(app)/activity/page.tsx`, docs content `src/lib/api-docs.ts`.


**Content review.** Every message is checked before it sends (§6.7). Content the
review refuses comes back as `422 content_blocked` with the reason, and the verdict
is cached — retrying the same body returns the same error, so a client must change
the email rather than back off. Per-recipient variation does not count as a change:
the fingerprint normalises tokens, names and amounts away, so your password-reset
template is reviewed once and never again.

### 6.16 Webhooks — Day3 tells your app what happened

The inverse of the API: your code calls Day3, **webhooks let Day3 call you**.
An app that sends its operational mail through Day3 otherwise has no way to
learn that an address hard-bounced — it would keep a dead address on file, keep
showing "we emailed you", and have no suppression state of its own. Polling
`GET /v1/suppressions` on a timer is the workaround nobody should have to write.

Add an endpoint under **API keys → Webhooks**, choose the events, and Day3 POSTs
each one as JSON.

**Events.** All derived from facts Day3 already records, and all emitted at the
moment the underlying row changes — never on a poll:

| Event | When |
| --- | --- |
| `email.sent` | We handed the message to the provider |
| `email.delivered` | The receiving server accepted it |
| `email.bounced` | It came back — `bounce_type` says whether it's permanent |
| `email.complained` | The recipient marked it as spam |
| `email.failed` | It never left (bad address, blocked before sending) |
| `suppression.created` | An address was added to the suppression list — **the one that feeds your own suppression table** |

Email events cover **both** campaign sends and transactional (`POST /v1/emails`)
sends; the payload's `data.object` says which, and carries the ids to join on.
A transactional email with several recipients produces one event *per address*
for every event type, `email.sent` included, because each recipient is sent
their own message.

**Delivery guarantees.** At-least-once, and exactly-once in the normal case:
every event is emitted from inside the same guard that makes the underlying
write idempotent, so an SNS redelivery or a retried job does not replay it.
Receivers still get a stable `id` (and `Day3-Event-Id` header) to dedupe on.
Delivery is a Postgres-backed outbox, so a Redis outage delays events rather
than losing them. A failing endpoint is retried six times over ~7 hours, then
left in the log for a manual resend. Endpoints are never auto-disabled — a
silently disabled webhook looks healthy while your data drifts.

**Security.** Every request carries `Day3-Signature: t=…,v1=…` — HMAC-SHA256
over `${timestamp}.${body}` with the endpoint's signing secret, so receivers can
verify authenticity and bound replay. Endpoint URLs must be public https; we
refuse loopback, private, and cloud-metadata addresses, validate at the socket's
own DNS lookup (so a rebind can't slip past), and never follow redirects.

**Setting them up.** In the app under API keys → Webhooks (org-admin only), or
over the API at `/v1/webhooks` for deploy scripts and IaC. The API surface —
reads included — requires the `webhooks:manage` scope, off by default: creating
an endpoint is the one write in v1 that is an exfiltration primitive rather than
a content edit, and the delivery log names the recipient of every event. The
signing secret is returned once at creation and otherwise only readable in the
app behind a session, because a key that could read it could forge our events
into the customer's own receiver.

> Source of truth in code: schema `webhook_endpoints` / `webhook_deliveries`,
> emission `src/services/webhook-events.ts`, endpoint CRUD + retry policy
> `src/services/webhooks.ts`, delivery job
> `src/queue/handlers/deliver-webhook.ts`, signing
> `src/lib/webhook-signature.ts`, SSRF guard `src/lib/webhook-url.ts`, routes
> `app/api/webhook-endpoints/**` + `app/api/webhook-deliveries/**` (session) and
> `app/api/v1/webhooks/**` (public, `webhooks:manage`), UI
> `src/components/webhooks-section.tsx`, receiver guide `docs/webhooks.md`.

### 6.17 MCP — write campaigns in your AI editor

Day3 runs a **Model Context Protocol server at `/api/mcp`**, so an AI coding
editor (Claude Code, Cursor, VS Code) becomes an external composer for Day3
emails. You describe the email where you already work; the draft appears in the
Day3 workspace, ready to open, edit by hand, and send. It is the same product
from the other side: not a second editor, a second *front door* onto the one in
the app.

- **Setup is one line, two ways to authenticate.** A single HTTP endpoint, no
  package to install. **OAuth** (Clerk as the authorization server): the
  editor discovers it from the endpoint's 401, the user signs in and approves
  in a browser, and picks which workspace the connection belongs to on the
  consent screen. Nothing is pasted. **API key**: the same bearer key as the
  REST API, for scripts and editors without OAuth support. The API keys page
  carries the exact install snippet for each editor; Claude Code's leads with
  the keyless OAuth command, with the key version as a fallback.
- **An agent can sign itself up.** The OAuth sign-in is Day3's normal Clerk
  sign-in, so an agent with its own identity (AgentID, enabled as a Clerk SSO
  connection) can create a Day3 login from inside the connect flow. A login
  with no workspace gets one on its first MCP call, named after it and marked
  `createdVia` in the org's private metadata. There is no separate agent tier:
  it is the same free workspace a browser sign-up gets (sandbox sends to its
  own members, the new-account ramp, content review), and mailing real
  subscribers still needs a paid plan through Clerk Billing.
- **Day3 Markdown is what makes it work.** The composer's body is a structured
  list of blocks, which is not what a language model writes well. So the API
  takes a **small Markdown dialect** — ordinary Markdown plus block constructs
  for buttons, images, multi-column layouts, cards, callouts, social rows and
  section tints — and maps each construct onto a real builder block. The result
  is that an AI-written email **opens in the visual composer as editable
  blocks**, not as one frozen lump of HTML. It converts back too, so a campaign
  a human edited in Day3 can be read as Markdown, revised, and written again.
  Anything the dialect can't express round-trips through a raw-HTML escape
  hatch rather than being silently dropped.
- **Tools:** read the workspace (audiences, senders, plan and sending status),
  list/read/create/update campaigns, render a preview, send a test email, and,
  scope permitting, send or schedule to the audience.
- **Setup tools, so an agent can finish onboarding without the app:** setup
  status (what is left, in order, with the tool for each step), mailing
  address, add a sending domain (returns the DNS records for the human to
  publish) and re-check it, create an audience, add up to 500 contacts at a
  time (subscribed or unsubscribed only), and create a hosted signup form
  (returns its public URL). None sends mail, so none is scoped. Each calls the
  same service as the app's own route (`services/domain-setup.ts`,
  `services/form-setup.ts`, `api/v1/contacts.ts`). Picking a paid plan stays a
  human step in the billing page.
- **The safety line runs at "who receives it".** Writing, previewing and test
  sending are unrestricted: a test reaches only addresses the user names, and
  iterating on an email is the point. Sending to a real audience needs the
  `campaigns:send` scope: on a key it is chosen at minting (§6.14); on an OAuth
  connection it is never part of the initial grant, and the first send attempt
  answers with a step-up challenge that sends the human back to the consent
  screen to approve sending specifically. An assistant without it can draft all
  day and still cannot mail anyone. Both send tools are marked destructive so
  editors prompt before running them.
- **Same gates as the app.** MCP calls the same service layer as the composer's
  own buttons — plan eligibility, mailing address, verified domain, recipient
  checks, risk review, sandbox mode. There is no path through MCP that skips a
  check the UI applies.
- **Why it matters commercially:** the free tier is set-up-only but sandbox mode
  makes real sends to your own team possible, so *"draft my launch email and
  send me a test"* works end to end with no credit card. The paywall lands
  exactly where it should — at mailing real subscribers.

> Source of truth in code: transport `src/mcp/protocol.ts`, tools
> `src/mcp/tools.ts`, endpoint `app/api/mcp/route.ts`, credentials
> `src/mcp/auth.ts` + OAuth discovery `src/mcp/oauth-metadata.ts`, the dialect
> `src/lib/campaign-markdown.ts` (+ its reference text in
> `src/lib/campaign-markdown-docs.ts`), campaign endpoints
> `app/api/v1/campaigns/**`, shared send gates `src/services/campaign-send.ts`.

### 6.18 Dashboard & getting around

**The Dashboard** is the landing screen — a sending overview for the current
organization, built to answer "what state am I in, and what should I do next?"

**Until the account reaches real subscribers it is a different page.** An account
that has never sent gets a first-run screen built around one action: *Write my
first email*, which opens a ready draft (a real template, addressed to the
provisioned team audience, from the Day3 test address) so a new user watches a
real email arrive before being asked to set anything up. Under it, the steps in the
order that now matters (see it work, send from your own address, bring your
subscribers in, add the business address, and pick a plan while on Free) and a
labelled, number-free preview of what the page becomes once there is data to show
(never mock figures a user could mistake for their own).

The first (sandbox) send does not end it. The test email is when the user is most
invested, so the page stays and asks one question, once: *do you already have a
list?* The answer points the audience step at a CSV import or a signup form,
because "import an audience" is a dead end for a team with nobody to import yet.
Then the next unfinished step becomes the hero, and once nothing is left it offers
the first real campaign. The sent screen of a sandbox campaign says the email went
to the team and links to that next step rather than offering only opens and clicks.

A one-line **setup strip** carries the same next step onto the other pages, so
someone part-way through DNS still sees what is left, until a campaign has reached
real subscribers; it hides itself on the dashboard and on whichever page fixes the
step it names.

Once a campaign has reached real subscribers, the dashboard is the overview below:
- **Onboarding checklist**: what remains of the first-run path, with a completed
  count and a CTA on the first unfinished step. It disappears as it's satisfied.
- **Three KPI tiles:** **Plan** (tier + subscription status, or a *Sandbox* badge on
  free, linking to billing), **Emails this month** (used / allowance with a usage bar and
  the remaining headroom), and **Sending status** — a single traffic light over the real
  states: *Enabled*, *Sandbox* ("real sends, your team only"), *Degraded* (shows the live
  bounce/complaint rates), *Disabled*, or *Paused*. Free-tier sandbox reads as
  informational blue, not red: day one never looks like a failure.
- **Alerts and nudges:** a risk-pause banner with its reason when sending is stopped, and
  a usage-driven upgrade nudge that appears only when the allowance is running low and a
  bigger tier actually exists.
- **Recent campaigns** — the last five with status, sent count, and created date.

**Navigation:** the sidebar is two short groups, split by a hairline and a quiet
"Account" label. The work, in the order a send happens: Dashboard, Campaigns,
Automations, Audiences (with the Suppressions tab), Forms, Activity (every send, campaign or
API), Metrics, and Sending (Domains and Senders as two tabs). Then the account:
Billing, API keys, Settings. The retired URLs (`/emails`, `/domains`, `/senders`,
`/suppressions`) redirect to where their content now lives; `/domains/{id}` detail
pages are unchanged.

- A **command palette** (⌘K / Ctrl-K) jumps to any page or the common create actions
  from anywhere.
- A **plan pill** in the sidebar shows the current tier on every screen; on the free
  plan it links to billing.

**On a phone.** The whole app works down to a 320px-wide screen (iPhone SE). Below
768px the sidebar becomes an off-canvas drawer opened from a top bar that carries the
mark and the account menu, and it closes itself as soon as you navigate. Page headers,
action rows, form fields and rule builders stack instead of overflowing; wide tables
scroll sideways within their own panel rather than dragging the page with them; and the
campaign builder's per-section controls (type, columns, alignment, background,
duplicate, delete) are reachable by tapping into a section, since a touch screen has no
hover.

### 6.19 Automations: onboarding and lifecycle email on a canvas

An **automation** is a small flow of steps that runs on its own for one person at a
time: a welcome email the moment someone confirms their signup, a three-part
onboarding series that stops the day they upgrade, a win-back nudge for people who
stopped opening. It is drawn as a graph of **nodes** on a canvas, entered at one
**trigger**, and each person who enters walks the graph independently. Campaigns
are the one-to-many send; automations are the one-at-a-time send.

**Early preview.** Automations are labelled *Early preview* in the app: a badge on
the list page and on every automation's header, plus a line under the list title
saying that what you build runs for real and sends real email, that this is the
newest part of Day3, and to report anything that looks wrong through Help. The
feature is not gated or limited by the label, and it is not a beta programme you
opt into. It is an honesty notice, and it comes out (delete
`src/components/preview-notice.tsx` and its two call sites) once the canvas has
been through enough real accounts.

**The canvas.** Every automation lives at `/automations/{id}` as a pan-and-zoom
canvas (React Flow). Clicking a node opens an inspector panel beside the canvas
rather than a modal, so the flow stays in view while a step is edited; a send node
opens the full campaign composer (§6.1) as an overlay, because an automation email
is the same section-and-column email with the same theme, merge tags, footer and
test-send path. A **Summary** view renders the same graph as an indented outline in
plain prose, which is how you review a flow you did not build and how support reads
a customer's setup.

**Node types (Phase 1).** Five kinds, each with named exits ("ports"); an exit with
no connection simply ends the flow for that person.

| Node | Exits | What it does |
|---|---|---|
| **Trigger** | `next` | Where people enter. Exactly one per automation; what fires it, who qualifies and whether they can come back are edited on the node itself, like every other step. |
| **Send** | `next` | One email, authored in the composer. Each person receives each email at most once, unless the node is explicitly marked **allow re-send** so a loop may mail it again on a later lap (off by default, because mailing someone the same thing twice by accident is the commoner bug). |
| **Wait** | `next` | A pause of N minutes, hours or days (up to 365 days), optionally clamped into the automation's **send window** so a weekday, working-hours flow never fires at 3 a.m. Clamping only ever delays. |
| **Branch** | `yes` / `no` | A condition. Either a **filter** built with the same condition builder as Segments (§6.3), or an **engagement** test on this automation's own earlier emails: opened / did not open / clicked / did not click a named email, or any email in the flow. |
| **End** | none | An explicit stop. Optional, since an unconnected exit also ends the flow, but it reads better on a canvas. |

Planned, not shipped: **Wait for event** (wait up to N days for a click or a filter
match, then branch on whether it happened), **Split** (percentage A/B by a stable
hash of the contact) and **Set field** (write a custom-field value from inside the
flow).

**One person, one position.** Each enrolled contact sits on exactly one node at a
time and a branch sends them down exactly one exit, so there is never a "wait for
both paths" state to reason about; two nodes may point at the same next node
freely. **Loops are allowed** ("wait 30 days, check again, nudge again") with two
protections. Publishing fails unless every loop passes through a wait of at least
one hour, so a flow that spins without time passing cannot exist. And every
enrollment carries hard caps of **200 node visits and 50 emails**, beyond which the
person is exited with the reason `loop_guard`. The first protects the platform,
the second protects the recipient.

**Triggers.** Two in Phase 1:

- **Someone joins the audience**: a contact becomes `subscribed` in the
  automation's audience through any door Day3 has: a signup form (on confirmation
  when double opt-in is on), a manual add, a CSV import, or
  `POST /v1/audiences/{id}/contacts`. It can be narrowed to signups from **one
  form** ("only the pricing-page form"). Because an import counts as joining,
  publish a welcome automation *after* a migration import unless every imported
  contact should receive it; the default once-only re-entry (below) means a
  re-import can never send it a second time.
- **You enroll them from your own code**: `POST /v1/automations/{id}/enroll` with
  an `email` and optional `attributes` (§6.14). This is how a SaaS team's real
  lifecycle events ("trial started", "trial ends in 3 days", "never created a
  project") drive email without Day3 having to model them. It works on any active
  automation regardless of what its trigger says, creates the contact in the
  audience if the address is new and `attributes` are given, and is idempotent
  under `Idempotency-Key`. It needs a key minted with the `automations:enroll`
  scope, because it starts real mail to a real address.

Planned: a contact joining a **segment** or a **topic** as a trigger.

**Entry, exit and re-entry.** Three settings decide who is in the flow. The two
that concern getting *in* are edited on the trigger node; the exit condition
spans every step, so it lives on the Settings tab:

- An optional **entry condition** (a segment-style filter) checked at the moment
  of enrollment: "only people whose `plan` is `trial`".
- An optional **exit condition**, checked before *every* step for everyone in the
  flow: "stop when `plan` is `pro`". This is what stops a customer who just paid
  from getting three more upgrade nudges. Unsubscribing, or landing on the
  suppression list, exits a person instantly on the same check.
- **Re-entry:** **once** (default: a person goes through an automation one time
  ever, enforced by the database, so a re-import cannot re-trigger a welcome
  series), **once at a time** (may re-enter after finishing) or **always** (for
  API events that legitimately recur).

Every exit records a reason (`unsubscribed`, `suppressed`, `not_subscribed`,
`exit_filter`, `loop_guard`, `manual`, `automation_archived`, `version_retired`)
that shows on the Enrollments tab.

**Settings.** The **From** sender (a saved sender on a verified domain, §6.6),
optional Reply-To, the footer wording, the email theme (§6.1), an optional
**topic** the emails are sent under (honored the way a campaign's topic is), and
the **timezone** plus **send window** that wait nodes clamp to. Settings apply to
the automation, not to a version, so a changed From or footer reaches everyone
already in the flow.

**Versions and publishing.** Editing the canvas edits a **draft**; nobody is
affected until you press **Publish**. Publishing validates the draft and refuses to
go live on: no trigger or more than one, a loop with no one-hour wait, a send node
with no subject or empty body, a branch that asks about an email no longer in the
flow, more than 100 nodes, or a send node whose **risk review** (§6.1, run per send
node at publish, never per recipient) comes back high, with the same fix-it
guidance a blocked campaign gets. It warns, without blocking, on nodes not
connected to the flow, exits with no connection, and a branch whose yes and no lead
to the same place. Publishing also needs what a campaign send needs: a verified
sending domain, a company mailing address, and a plan that can send (the free tier
publishes in **sandbox mode**, §4, so only the org's own members are enrolled). A
successful publish snapshots the graph as an **immutable version**; people already
in the flow **finish on the version they entered**, and new entrants take the new
one, so editing a live automation can never strand someone mid-flight. Moving
in-flight people onto a new version is planned, not shipped. An automation can be
**paused** and **resumed**, or **archived**, which exits everyone still in it.
While paused nobody moves on, but people who join the audience are still
enrolled and wait at the start, so pausing for an hour to fix a typo never loses
that hour's signups; Resume lets everyone continue within a minute. A published
automation's From address can be changed but not cleared. **Discard changes**
resets the draft to the live version, and steps that exist only in the draft are
marked *Draft* on the canvas. The free tier's sandbox flag follows the plan: an
upgrade lifts it for new signups immediately, without a republish.

**Templates.** Four starters with draft copy already written and laid out, one
click when creating an automation: **Welcome email** (a single send, the common
case), **Welcome series**, **Trial onboarding** (with a "plan is pro" exit) and
**Win back** (branching on whether earlier emails were opened). Like campaign
templates they ship placeholders, never borrowed content, and cost nothing.

**Enrollments.** The **Enrollments** tab lists everyone who has entered: status
(`active`, `sending`, `completed`, `exited`, `failed`), the step they are on, when
they next move, why they are held (if they are), and why they left. Across the top,
count chips say where everyone is (**In progress / Held / Finished / Left /
Failed**) and double as the filter; **Held** is its own chip because "is anyone
stuck?" is the question the page answers. **Search by email** runs across the whole
flow, not the loaded page, so one contact can be found in a flow of any size, and
the list refreshes itself every 15 seconds while the automation is live. Opening a
row shows that one person: where they are in words, and **every email this flow has
produced for them**: the step, when it went, delivered / opened / clicked, or the
reason it was not sent. Per row (and in the drawer), **Run now** skips the current
wait (the developer's way to test a three-day series in three minutes) and
**Remove** takes them out. **Enroll a contact** puts one existing contact into the
flow by hand for a test run, and every send node has a test-email action that
renders it with the automation's real From, theme and footer to addresses you name.

**Stats.** The **Stats** tab, mirrored as badges on the canvas, shows per node how
many people are sitting on it right now and, for send nodes, sent / delivered /
opened / clicked / bounced / complained / unsubscribed / failed, plus **skipped
broken out by reason**, because "why didn't this send?" is the first question
anyone asks of an automation. Metrics (§6.10) reports automation mail too — as its
own source scope and a **By automation** table — but only ever per automation; the
per-node breakdown stays here, where the graph gives it meaning.

**Unlimited automations. Unlimited runs. You pay for emails, not orchestration.**
Every tier, including free, may build as many flows as it needs and run them for
as many people as it likes; an automation email draws on the plan's monthly
allowance exactly as a campaign email does (§4), and nothing else about an
automation is metered. The protections behind that promise are stated rather than
hidden:

- **Fair use:** the dispatcher that advances flows runs every 60 seconds and
  executes at most **2,000 node steps per account per tick**, claiming work
  round-robin across accounts so one org's 50,000-row import can never delay
  another org's welcome email. Work over the cap is **deferred to the next tick,
  never dropped**; a very large burst simply catches up over the following
  minutes. Real flows sit far below this.
- **Loop guards:** the one-hour-wait rule and the 200-visit / 50-email caps above.
- **Sanity ceilings**, the same on every tier: 100 nodes per automation, 50
  automations per account. Reaching either means something has gone wrong, not
  that a plan was outgrown.

**When an email can't go out.** If the monthly allowance is spent (or the
subscription is past due, or the account is paused for reputation) a person due
for a send is **held**, not skipped: the flow retries hourly and the Enrollments tab
shows the hold reason. A step held for more than **7 days** is skipped as
`too_stale` and the person moves on, so an account that upgrades three weeks later
does not blast a month of backed-up onboarding at once. Both halves are
deliberate: a late welcome email is recoverable, a silently dropped one is not,
and a month-old one is spam.

**Compliance and plumbing.** An automation email is a campaign email in every
respect that matters: canonical footer, mailing address, one-click unsubscribe
with `List-Unsubscribe` headers, topic preferences, and suppression re-checked at
send time. Each send is a row on the same ledger as campaign sends, so it appears
in Activity (§6.11, under the *automations* source filter), fires the same outbound webhooks (§6.16, `data.object:
"automation_send"`), and counts toward the account's bounce and complaint rates
and the reputation auto-pause (§6.7) like any other mail. Waits live in Postgres,
not in the job queue, so a queue outage delays a flow rather than losing anyone in
it; enrollment also queues an immediate advance, so a zero-wait welcome email goes
out within seconds rather than at the next tick.

> Source of truth in code: the graph model and publish validator
> `src/lib/automation-graph.ts`, wire types `src/lib/automation-types.ts`,
> enrollment `src/services/automation-enroll.ts`, the `automation_tick` /
> `advance_automation_enrollment` / `send_automation_node` jobs under
> `src/queue/`, session routes `app/api/automations/**`, public routes
> `app/api/v1/automations/**` (`automations:enroll`), UI
> `app/(app)/automations/**`. Design and rationale: `docs/automations-design.md`.

---

## 7. How it works (architecture)

Day3 is split into two cooperating tiers that share one Postgres database:

```
   Vercel (web)            Supabase Postgres            VPS Worker (BullMQ)
  ┌────────────┐          ┌────────────────┐          ┌──────────────────┐
  │ Next.js UI │  ──────► │  source of     │ ◄──────  │ queue consumer   │
  │ API routes │          │  truth (all    │          │ cron sweeps      │
  │ queue      │  ──┐     │  content + IDs)│          │ SES delivery     │
  │ producer   │    │     └────────────────┘          └──────────────────┘
  └────────────┘    │            ▲                            ▲
                    └──── Redis (BullMQ queue) ───────────────┘
```

- **Web tier (Vercel, Next.js 16 App Router):** serves the React 19 dashboard and the
  API route handlers. Enqueues jobs but runs no long-lived work or cron.
- **Worker tier (VPS, `worker/index.ts`):** the only consumer of the BullMQ queue.
  Drains the send queue, runs the cron sweeps (every 15 min) and the 60-second
  automation tick (§7.1). Run under pm2/systemd/Docker.
- **Postgres (Supabase) is the single source of truth.** Queue messages carry IDs only,
  never content — the worker re-reads everything from Postgres.

### 7.1 The send pipeline
1. **Submit** — user submits a campaign (now, or scheduled for later); it's validated
   (eligible account, verified domain, audience has subscribers) and moves to
   `pending_review`. A scheduled campaign waits in `scheduled` until a cron sweep
   re-checks the gates and releases it at its due time.
2. **Review** — the automated risk check (deterministic + optional escalate-only AI
   pass) approves it, or blocks it with user-facing guidance and routes it to admin
   review.
3. **Generate recipients** — eligible (`subscribed`, non-suppressed) subscribers are
   bulk-inserted as `campaign_recipients` (chunked, dedup-safe).
4. **Batched send** — the worker atomically reserves monthly quota, claims ~25 pending
   recipients at a time (`FOR UPDATE SKIP LOCKED`), renders + sends each via SES, and
   re-enqueues until done.
5. **Events** — SES delivery/bounce/complaint events flow back via SNS webhooks and
   update recipient status + suppression.
6. **Sweeps** — cron recovers stuck sends, re-checks pending domains, releases due
   scheduled campaigns, and reconciles campaign completion.

**The transactional path** (§6.15) is the same pipeline minus review and
recipient generation: the API route validates + persists + reserves quota
synchronously, then enqueues a single ID-only `send_transactional` job that
rides the same queue at top priority (explicit per-type priorities keep a
password reset from waiting behind a campaign drain). The same SNS webhook
updates transactional emails' delivery status, and the same cron sweep recovers
their crashed/lost sends.

**The daily ceiling, and what happens at it.** SES caps the whole Day3 AWS
account at a number of emails per rolling 24 hours, separately from the
per-second rate. That ceiling is shared by every tenant, so the send path meters
it (`src/email/send-budget.ts`): an hourly Redis ledger plus SES's own
`SentLast24Hours` says how much is left and, from the shape of the window, when
more comes back. Two consequences. Campaign and automation mail is held back
before the last ~2% of the ceiling, so signup confirmations, notifications and
API sends keep going out after bulk has stopped. And a held campaign is paused,
never dropped: its remaining recipients stay `pending`, the account is told what
happened and roughly how long it will take, and the cron sweep resumes it as
soon as there is real headroom rather than on a blind timer. Nobody's plan is
capped by this: a customer who buys 100k emails may still spend all 100k in one
day. Staff see the level on the admin SES card, and usage crossing 70 / 90 / 98%
of the ceiling pages the team, because raising the quota with AWS takes about a
day.

**The automation path** (§6.19) adds a scheduler beside the pipeline, not a
second pipeline. An enrollment's whole schedule is one indexed column,
`automation_enrollments.next_run_at`, held in Postgres (never a delayed queue
job, so a Redis flush cannot lose anyone mid-flow). A repeatable
`automation_tick` job runs every 60 seconds (`AUTOMATION_TICK_SECONDS`), claims
due enrollments `FOR UPDATE SKIP LOCKED` round-robin by account with a
per-account cap of 2,000 per tick (`AUTOMATION_TICK_PER_ACCOUNT`), and advances
the cheap node kinds inline (wait, branch, end). The tick never sends: a send
node flips the enrollment to `sending` and enqueues a `send_automation_node` job,
which writes the recipient row on the shared `campaign_recipients` ledger,
reserves monthly quota, renders through the same `renderCampaignEmail`, sends
through the same paced `EmailProvider`, and then moves the cursor on. Enrollment
also enqueues an `advance_automation_enrollment` job immediately, so the tick is
the durable backstop rather than the latency path. Quota exhaustion holds the
enrollment with hourly retries and a 7-day staleness cutoff; a sweep fails
enrollments stuck in `sending` (never back to `active`, the campaign rule); and
the SNS webhook, tracking pixels and one-click unsubscribe resolve an automation
send through the same ledger lookup as a campaign send.

### 7.2 Reliability rules (non-negotiable)
- **Idempotent jobs:** a retried message never duplicates a send. `campaign_recipients.status`
  is the source of truth; sends are claimed via atomic `UPDATE … LIMIT n`.
- **Every query is scoped by `account_id`**, resolved server-side from the Clerk org —
  client-provided account IDs are never trusted (admin routes excepted).
- **Stuck `sending` recipients are swept to `failed`, never back to `pending`** (resending
  could duplicate).
- **All email goes through the `EmailProvider` interface** — `mock` logs, `ses` sends.
- **Running out of provider capacity holds mail, it never loses it.** Bulk sending
  yields to transactional sending at the shared daily ceiling, held work resumes
  automatically when capacity returns, and the account is notified while it waits.

---

## 8. Tech stack

| Layer | Technology |
|-------|-----------|
| Web framework | Next.js 16 (App Router) on Vercel |
| UI | React 19, Tailwind CSS 4, shadcn/ui (Base UI), react-hook-form, Zod |
| Rich-text editor | TipTap |
| Database | Postgres (Supabase) via Drizzle ORM (postgres.js driver) |
| Queue / jobs | BullMQ + Redis (ioredis), drained by the VPS worker |
| Email | AWS SES v2 (`@aws-sdk/client-sesv2`) + SNS for events |
| Auth / tenancy / billing | Clerk (Organizations = tenant boundary; Clerk Billing, beta) |
| File storage | Supabase Storage (CSV imports) |
| AI (optional) | OpenRouter (default Claude Sonnet 4.6) via the Vercel AI SDK |
| MCP server | Hand-rolled JSON-RPC over Streamable HTTP at `/api/mcp` — tools only and stateless, so no SDK or session store is needed |
| DNS automation | Cloudflare OAuth (optional, for auto-configuring SES records) |
| Testing | Vitest with pglite (in-memory Postgres per test) |

### External integrations & where they're configured
- **Clerk** — auth, organizations, billing; webhook at `/api/webhooks/clerk`.
- **AWS SES (region `eu-north-1` / Stockholm)** — sending + domain identity; events via
  **AWS SNS** → `/api/webhooks/ses`.
- **Supabase** — Postgres (source of truth) + Storage (CSV imports).
- **Redis (VPS, TLS)** — BullMQ queue + rate-limit cache.
- **OpenRouter** — optional AI assist.
- **Cloudflare** — optional OAuth DNS auto-configuration.

> Env validation lives in `src/lib/env.ts`; deployment steps in `docs/go-live.md`;
> health/observability in `docs/health-monitoring.md` (`GET /api/health`).

---

## 9. Key user flows

1. **Onboarding:** sign up → create/join an organization → **send yourself a real
   email straight away** (a starter template, to your own team, from the Day3 test
   address, with nothing to configure) → tell us what you'll use Day3 for (a person
   approves every new workspace, usually within a day, §6.7) → verify a sending
   domain → bring in an audience → send to real subscribers. Paying and being
   approved both come before you reach anyone outside your own team.
2. **Grow the list:** create a signup form → embed/share it → subscribers confirm
   (double opt-in) → they land in an audience.
3. **Send a product update:** draft (optionally with AI) → test email → submit → Day3
   reviews, generates recipients, and sends in batches → watch live delivery stats.
4. **Stay compliant:** unsubscribes, bounces, and complaints auto-suppress; bad
   reputation can auto-pause the account.
5. **Move in from another platform:** reuse your old sending subdomain → verify it →
   import your bounce/complaint list → import contacts (CSV, batch API, or by handing
   the prompt on the API keys page to an AI assistant) → send to your most engaged
   segment first → watch Metrics and Activity. Detailed in §10.
6. **Send transactional email from your app:** verify a domain → mint an API key →
   `POST /v1/emails` → watch each send on the Activity page (§6.11).
7. **Draft an email from your editor:** point Claude Code / Cursor at `/api/mcp` with an
   API key → describe the email → open the draft in the composer and send (§6.17).
8. **Set up a welcome email:** Automations → New → *Welcome email* template → pick the
   audience → edit the email in the composer → send yourself the step → Publish → every
   new confirmed signup receives it within about a minute; watch the Enrollments and Stats
   tabs (§6.19).

---

## 10. Migrating to Day3 from another platform

Most Day3 accounts arrive with a list somewhere else — Mailchimp, ConvertKit,
Substack, Beehiiv, Klaviyo, Brevo, Resend, Loops, Buttondown. Migration is treated
as a first-class flow rather than a support ticket: everything needed is in the
product, and the parts that *can't* transfer are stated plainly instead of glossed
over.

There are four routes in, all landing on the same data:

| Route | Best for | Where |
|-------|----------|-------|
| **0 — Import from another provider** | beehiiv, Kit, Mailchimp, MailerLite: the whole list, one click | Audience page → **Import from beehiiv & more** (§10.0) |
| **A — CSV export/import** | Non-technical users, one-off moves, lists up to 5,000 per file | Audience page → **Import CSV**, plus the **Suppressions** tab for the bounce list (§10.2) |
| **B — the v1 API** | Anything scripted, big lists, repeatable runs, topic preferences | `POST /api/v1/...` (§10.3) |
| **C — hand it to an AI assistant** | "I have an export and a coding assistant, do it for me" | **API keys** page → *Migrate from another provider* prompt (§10.4) |

Neither route is a partial one: **a no-code migration can carry the whole picture**
— active contacts, custom fields, people who had unsubscribed, and the old
provider's bounce/complaint list.

### 10.1 What transfers, and what can't

Being straight about this up front is the point — a migration that silently drops
data is worse than one that says what it dropped.

| Data | Transfers? | How |
|------|-----------|-----|
| Email addresses | ✅ | CSV or API; canonicalized (trimmed + lowercased) |
| First / last name | ✅ | `first_name` / `last_name` columns or fields |
| Custom / merge fields | ✅ | Extra CSV columns, or `attributes` over the API — both **auto-register** in the audience's field registry (§6.3) and become `{{merge_tags}}` |
| **Unsubscribes** | ✅ | A `status` column on the CSV (`unsubscribed`, plus an optional `unsubscribed_at` for the original date), or `status: "unsubscribed"` over the API |
| **Hard bounces & spam complaints** | ✅ | Paste or upload them on the **Suppressions** tab of Audiences (§6.7), or `POST /v1/suppressions` with an explicit `reason` |
| Topic / group / interest preferences | ✅ **API only** | Create topics (§6.3), then `PATCH /v1/audiences/{id}/contacts/{ref}/topics` |
| Segments / saved filters | ⚠️ Re-created | Segments are live filters over your fields — recreate them once the fields are in (usually a minute per segment, and they then stay current) |
| **Original signup dates** | ✅ / ❌ | ✅ Provider imports (§10.0) and CSV files with a `created_at`-style column keep it. ❌ Over the API, `created_at` in a payload is ignored; keep it as a custom field (e.g. `signed_up_at`) if you need it |
| Per-contact engagement history (opens/clicks) | ❌ | Starts fresh. Metrics (§6.10) measures Day3 sends only |
| Past campaign archives & their stats | ❌ | Stay with the old provider; export anything you want to keep before closing that account |
| Email templates / HTML | ⚠️ Manual | Rebuild from Day3's five built-in templates (§6.1), or paste HTML into a `:::html` block over the API / MCP (§6.17) — Day3's builder is section-based, so a foreign HTML template imported wholesale would not stay editable |
| Automations / drip flows | ⚠️ Rebuilt | Day3 has automations (§6.19), but no provider exports a flow in an importable form. Rebuild from the four templates or on the canvas with the Phase 1 nodes (trigger, send, wait, branch, end); wait-for-event, A/B split and set-field steps are planned, not shipped |
| **Domain sending reputation** | ⚠️ Partly | Domain-level reputation and recipient engagement history follow the **subdomain** — reuse it and it comes with you. IP reputation does not: Day3 sends on AWS SES shared IPs (§10.6) |

### 10.0 Route 0 — Import from another provider (one click)

For beehiiv, Kit (ConvertKit), Mailchimp and MailerLite the user never touches a
file. On an audience: **Import from beehiiv & more** → pick the provider → paste
an API key (the dialog says where to make one) → **Connect** lists what the key
can see (beehiiv publications, Mailchimp audiences; Kit and MailerLite have one
account-wide list) with their sizes → pick one → **Start import**. `?import=beehiiv`
(or `kit`, `mailchimp`, `mailerlite`) on an audience URL opens the dialog preset.

- **Runs on the worker** as the same `process_import` job a CSV import uses, so it has
  the same rules: suppressed addresses are filtered, an address already in the
  audience is a duplicate (never updated, so nobody who unsubscribed in Day3 is
  re-subscribed by the old provider's "active"), and the Free plan's 500 cap applies
  (checked up front against the provider's own count, and again per page). There is
  no 5,000-row limit: it pages through the provider's API, 100 to 1,000 contacts a
  request, committing each page with its counts and cursor, so a redeployed or
  crashed worker resumes at the next page.
- **Status mapping, per provider.** Only the provider's own active state becomes
  `subscribed`. Opt-outs become `unsubscribed` (beehiiv `inactive` and `paused`,
  Kit `cancelled`, Mailchimp `unsubscribed`, MailerLite `unsubscribed`), with the
  opt-out date where the API gives one. Everything else is **skipped and counted**:
  bounced, complained, cleaned, unconfirmed/pending/validating, needs-approval,
  transactional-only, archived, and any status Day3 does not know (a structured API
  status is never guessed into `subscribed`). Names come from the provider's
  first/last name fields, other custom fields become audience fields, and the
  original signup date is kept.
- **The API key is never kept.** It is checked when the user clicks Connect, then
  stored **AES-GCM encrypted** (the DNS-token keyring) on the import row only while
  the job runs; every finish or failure erases it, and a cron sweep erases any key
  on an import that has not moved for 24 hours (and fails that import). The import
  list sent to the browser never includes it.
- **Errors say what to do.** A wrong key, a key without API access (not every beehiiv
  plan includes the API), or a missing list each get a plain message, and the dialog
  then shows the provider's **CSV export steps** with an **Import CSV** button, since
  the CSV importer reads those exports as they come (§6.3). Rate limits (HTTP 429)
  are waited out using the provider's Retry-After / RateLimit-Reset (up to about two
  minutes a wait, six tries a request) before the import fails with "wait a few
  minutes and start again". A failed provider import is retried with **Try again**
  (a new import with the key; dedup makes it safe).
- **Checkable after the fact.** The import row carries total, imported, imported as
  unsubscribed, and each skip reason; the `process_import` job log's payload carries
  the same counts plus the provider (`source`).
- Adding a provider is one file in `src/importers/` implementing `listSources`,
  `fetchPage` and `mapStatus`, plus fixtures and tests.

### 10.2 Route A — CSV export/import (no code)

1. **Export from the old provider.** Ask for all contacts *with their status*, and for
   the **unsubscribe / bounce / complaint lists** if they come as separate files.
2. **Load the bounce and complaint list first**, on the **Suppressions** page (§6.7) —
   paste the column straight out of the export and pick a reason. Doing this before the
   contact import means those addresses are filtered out on the way in automatically,
   and can never be mailed later by a re-import.
3. **Create an audience** in Day3 and open **Import CSV** on it. Only an `email` column
   is required; column order is free, headers are alias-matched, and any extra column
   becomes a custom field keyed by a slug of its header (`Phone number` → `phone_number`).
   A **sample template** is downloadable from the same panel.
4. **Leave the opt-outs in the file.** A `status` column is honored, so people who had
   unsubscribed arrive as `unsubscribed` rather than being re-subscribed — with an
   optional `unsubscribed_at` column preserving the original opt-out date. Rows the file
   marks **bounced, spam-complained, or unconfirmed** (including Mailchimp's `cleaned`
   and `pending`) are skipped rather than imported: Day3 will not assert a delivery
   failure it never saw, and those addresses belong on the suppression list. An
   unrecognized value in a status column is skipped and counted, never guessed into
   `subscribed`; a `status` column with no status words in it at all (`trial`/`paid`)
   is kept as a custom field instead, so reading it can never swallow an import.
5. **Split large lists.** The cap is **5,000 rows / 5 MB per file** — a 40,000-contact
   list is eight uploads, which is fine (they merge into the same audience and dedup
   against each other), or one API run instead.
6. **Watch the import.** Each upload appears in the import history with rows added and a
   skip breakdown — invalid addresses, duplicates, addresses on your suppression list,
   rows marked bounced/spam/unconfirmed in the file, and anything over the free plan's
   500-subscriber cap. A **failed import is never auto-retried** — nothing happens behind
   your back: fix the file and re-upload it against the same import row from the
   history's retry action (§6.3).
7. **Verify.** The audience's status breakdown should match your source count minus the
   skips. **CSV export** the audience and diff it against the original if you want proof —
   the export carries `status` and `unsubscribed_at`, so it round-trips.

CSV imports send nothing and do not run double opt-in (§6.4) — importing is silent by
design. What this route *can't* do is restore per-contact **topic preferences**; that
needs the API (§10.3).

### 10.3 Route B — the v1 API (a script)

The API (§6.14) was built with migration as its first use case, so the order of
operations matters more than the code:

1. **Mint an API key** on the API keys page. A migration needs no `campaigns:send`
   scope — importing contacts is part of the base grant, so keep the key unable to
   mail anyone.
2. **Import bounces and complaints *first*** —
   `POST /v1/suppressions { "reason": "bounced" | "complained" | "unsubscribed",
   "emails": [...] }`, up to 1,000 per call. `reason` is required and stored per entry,
   so an import is attributable. The response echoes its blast radius
   (`added`, `already_suppressed`, `invalid`, `total_suppressed_before/after`). Doing
   this first means contact rows for those addresses are **rejected on the way in**
   with `email_suppressed` — that's the guard working, not an error to retry.
   ⚠️ **Suppression is account-wide, and add-only over the API** — there is
   deliberately no `DELETE /v1/suppressions/{email}`, so a leaked key can never
   unblock addresses in order to mail them. Posting the wrong file (say, the full
   contact list) makes those addresses unmailable, which is undone **in the app** on
   the Suppressions tab of Audiences (§6.7), one address at a time; entries are tagged with the
   key that created them so an accidental import is identifiable. Dry-run first.
   **Plain unsubscribes generally belong in step 3, not here** — suppressing them stops
   them being imported as contacts at all, which loses the record that they opted out.
3. **Load contacts in batches** —
   `POST /v1/audiences/{id}/contacts/batch { "upsert": true, "contacts": [...] }`,
   **up to 1,000 per call**, counting as a single rate-limit request and returning
   **per-row results** (`created` / `updated` / `failed` with an `error.code`) so one
   bad address never sinks the batch. Send an `Idempotency-Key` per batch and an
   interrupted run is safe to re-run (a replay within 24h returns the original result).
4. **Bring the opt-outs as contacts** — same endpoint, `status: "unsubscribed"` plus the
   source's `unsubscribed_at`. Writable statuses are `subscribed` and `unsubscribed`
   only; `bounced`, `complained`, `suppressed` and `pending` belong to the delivery
   pipeline and an upsert leaves them alone.
5. **Restore topic preferences** (if the old provider had groups/interests): create the
   topics on the audience, then `PATCH .../contacts/{id_or_email}/topics` with
   `{ "topics": { "top_…": false } }` for people who had opted out of that group.
   Contacts are addressable **by id or by email**, so no id mapping table is needed.
6. **Verify**: list contacts (cursor pagination — `?limit=` up to 100 and
   `?after={next_cursor}` until `has_more` is false) and compare counts, then spot-check
   a few contacts' fields in the app.

Five things reject a *whole* batch rather than a row — four are caller bugs, the fifth is
the plan cap, and all five are worth handling before the first real run:

- more than 1,000 contacts in one call (`batch_too_large`);
- **the same address twice in one payload** — emails are canonicalized first, so
  `Ada@acme.com` and `ada@acme.com` collide; de-duplicate case-insensitively;
- a non-string `attributes` value (`{"orders": 5}`) — **stringify every value**;
- an unknown topic id;
- `403 plan_limit_reached` — the free tier's **500-subscriber cap** would be crossed.
  The batch is rejected whole, never partially applied, so the run can simply be
  re-executed after upgrading. Don't split batches to sneak under the cap.

Other API facts that bite during a migration: `email`, `first_name` and `last_name` are
real columns and are **silently ignored inside `attributes`** (send them top-level);
attribute keys are normalized to `snake_case`, so two source columns can collide into
one; unknown top-level fields are dropped rather than rejected, so a payload can look
accepted while quietly losing data; `attributes` upserts are a **shallow merge** (absent
keys survive, an explicit `null` deletes one); and the rate limit is **600 requests per
minute per account** with `Retry-After` on a `429` — sleep for what it says. `DELETE` on
a contact **erases** it (GDPR); to stop mailing someone while keeping the record,
`PATCH { "status": "unsubscribed" }`.

Full reference: `docs/api-v1-spec.md`, and the copyable Markdown reference on the API
keys page.

### 10.4 Route C — hand it to an AI assistant

For anyone with a coding assistant and no appetite for writing the script, the **API
keys** page carries a ready-made **"Migrate from another provider"** prompt (one of
three; the others are *integrate into my app* and *keep my users in sync*). It is
copy-paste, self-contained, and prefilled with the account's real audience id:

- It carries the **complete API reference inline**, so the assistant writes working
  code without looking anything up or inventing endpoints.
- It encodes the order of operations above — suppressions before contacts, batches of
  1,000 with `upsert` and a fresh `Idempotency-Key`, opt-outs as `status: "unsubscribed"`
  with their original dates, attributes stringified.
- It instructs a **dry run on the first 10 contacts** with the field mapping shown for
  approval before the full run, a re-runnable and chatty script, and **every failed row
  written to a CSV** with its `error.code`.
- It requires the assistant to report **what did not come across** (signup dates,
  engagement history) rather than implying a clean sweep.
- On a capped plan it states the **exact remaining headroom** and tells the assistant to
  count the source rows first and stop for an upgrade rather than half-migrate.
- It never contains a live key — the assistant is told to read `DAY3_API_KEY` from the
  environment.

The same content is reachable per-resource through the **`</>` API panel** (§6.14) as a
copyable **AI context pack**: the ids in view plus the full reference. And once a list is
in, **MCP** (§6.17) lets the same assistant write the first campaign against it.

### 10.5 The migration checklist, end to end

1. **Reuse your old sending subdomain** (`news.yourcompany.com`) when adding the domain
   — the add-domain dialog says so too (§6.5).
2. **Verify it** (DKIM/SPF/DMARC — or one-click via Cloudflare OAuth), and add a
   **sender** for the From address people already recognize (§6.6).
3. **Set your company mailing address** in Settings — sending is blocked without it
   (§6.7).
4. **Load the old provider's bounce/complaint list on Suppressions first**, then import
   contacts — in that order, so the bad addresses are filtered out automatically instead
   of being mailed once and bouncing again.
5. **Verify the counts** against the source, and spot-check merge fields.
6. **Recreate segments and topics** you relied on (§6.3).
7. **Swap your signup forms** to Day3 (§6.4) so new subscribers land in the right place
   from cutover onward — the raw-HTML surface drops into an existing site without JS.
8. **Point transactional email at `POST /v1/emails`** if the old provider was sending it
   (§6.15) — `Idempotency-Key` makes the retry path safe from day one.
9. **Send to your most engaged segment first**, then widen. Don't open with a blast to
   the whole list (§10.6).
10. **Watch Metrics and Activity** for the first sends — bounce and complaint spikes show
    up there per-email, and sustained bad rates auto-pause the account (§6.7).

**You can rehearse the whole thing free.** Steps 1–8 all work on the free tier (within
its 500-subscriber cap), and sandbox mode sends real mail **to your own team** —
100/month, same pipeline, same tracking — so the entire migration can be walked through,
first campaign included, before any card is entered. Only the real list needs a paid
plan: sending to anyone outside the org, and importing more than 500 contacts.

### 10.6 Deliverability during a migration (the part people get wrong)

- **Reuse the subdomain.** Inbox providers track reputation per sending domain. A
  migrator who reuses `news.yourcompany.com` carries their history and their recipients'
  engagement signals over; one who mints a fresh subdomain restarts from zero.
- **What doesn't come with you is the IP.** Day3 sends on AWS SES shared IPs, so the
  domain↔IP association is new regardless. Authentication is not the issue — the domain
  setup provisions Easy DKIM, a custom Return-Path for SPF/DMARC alignment, and a
  recommended DMARC record out of the box.
- **Expect 2–4 weeks of scrutiny on a brand-new subdomain**, most visibly at
  Microsoft/Outlook, even with perfect authentication. Gmail filing a newsletter under
  Promotions is *correct*, not a defect.
- **Ramp manually.** There is **no automatic domain warm-up throttle yet** (designed, not
  shipped — `docs/deliverability-migration.md`). Start with your most engaged segment,
  grow the volume over days, and keep sending consistently rather than in bursts.
- **Never blast a stale list on day one.** The worst possible migration is a fresh
  subdomain plus a two-year-old import: bounces and complaints arrive together, and
  sustained bad rates pause first the campaign and then the account (§6.7 — keep
  bounces under 5% and complaints under 0.1%; the Metrics page shows both against
  those exact bars).
- **Bring the bounces.** Addresses that already hard-bounced elsewhere will bounce here,
  against a domain with no history to absorb it.
- **Existing DNS is never overwritten.** If another provider's Return-Path or a stricter
  DMARC record is already published, Day3 leaves it alone and shows both values side by
  side for you to decide (§6.5) — so you can keep the old provider live through the
  cutover instead of going dark between them.
- **A sending domain belongs to exactly one Day3 account** (the SES identity is
  platform-wide), so a second org claiming the same domain gets a 409 — worth knowing if
  you're trialling Day3 in one org and migrating into another.

### 10.7 Migrating *away* from Day3

Stated because it's a reason to trust the migration in: nothing here is a one-way door.

- **CSV export** per audience — all statuses, all custom fields, in the same shape the
  importer reads.
- **The v1 API reads everything it writes** — contacts, fields, segments, topics, the
  suppression list, campaigns, and transactional email records, all cursor-paginated.
- **Campaign bodies convert to Day3 Markdown** (§6.17), so an email's content is
  portable text rather than trapped in a proprietary builder.
- **Deleting the organization is real erasure** (§6.8) — the account, its data, and its
  SES identities go, with only global suppression records surviving by design.

---

## 11. Maintaining this document

**Rule: PRODUCT.md is the single source of truth and must be kept in sync with the
product.**

Whenever you (human or agent) ship a change that affects **what the product is or does**,
update this file in the **same change/PR**. That includes:

- New features, removed features, or changed behavior of existing features.
- Pricing, plan slugs, limits, or quota changes.
- New or removed integrations / external services.
- Changes to core flows (onboarding, sending pipeline, signup forms, compliance).
- Changes to the domain model (new entities, status values, etc.).

Do **not** record purely internal refactors, bug fixes, or implementation details that
don't change the product's behavior or positioning.

When you update it, also bump the "Last verified against the codebase" date at the top.

> This doc is intentionally consumable by downstream AI agents (website, marketing,
> SEO, support). Keep it accurate, concrete, and free of speculative/unbuilt claims —
> if something is planned but not shipped, label it clearly as such.
