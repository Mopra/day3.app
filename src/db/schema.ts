import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import type { FormField } from "../lib/form-fields";
import type { SendingApprovalStatus } from "../lib/sending-approval";

// IDs are app-generated prefixed strings (acc_, aud_, sub_, cmp_, ...) — see
// lib/ids.ts. Timestamps are native `timestamptz` columns; Drizzle surfaces them
// as ISO-8601 strings (mode: "string") so the domain code keeps using nowIso().
// (Q3 of the migration: native Postgres types — boolean for the old 0/1 flags,
// timestamptz for the old text ISO timestamps.)
const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });

// Which starting path a new account said it was on. See accounts.onboardingPath.
export const ONBOARDING_PATHS = ["has_list", "building_list"] as const;
export type OnboardingPath = (typeof ONBOARDING_PATHS)[number];

export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    clerkOrgId: text("clerk_org_id").notNull().unique(),
    name: text("name").notNull(),

    // Bandwidth pricing: every org starts on the always-active free tier (set-up,
    // drafts, and sandbox sends to its own team) and buys a monthly send
    // allowance by subscribing to a paid plan. See lib/plans-catalog.ts.
    plan: text("plan").notNull().default("free_org"),
    subscriptionStatus: text("subscription_status").notNull().default("active"),
    monthlyEmailLimit: integer("monthly_email_limit").notNull().default(0),
    monthlyEmailSentCount: integer("monthly_email_sent_count").notNull().default(0),
    currentPeriodStart: tstz("current_period_start"),
    currentPeriodEnd: tstz("current_period_end"),

    sendingEnabled: boolean("sending_enabled").notNull().default(false),
    riskStatus: text("risk_status").notNull().default("normal"),
    pausedReason: text("paused_reason"),

    // --- manual sending approval (lib/sending-approval.ts) -----------------
    // Every new account is reviewed by a person before it may put mail in a
    // stranger's inbox: `pending` (the default), `approved` or `declined`.
    // Independent of the plan (paying does not approve an account) and of
    // riskStatus (a pause is the stronger block and is checked first). Sandbox
    // sends to the org's own members never need it. Migration 0046 set every
    // account that existed at the time to `approved`.
    sendingApprovalStatus: text("sending_approval_status")
      .$type<SendingApprovalStatus>()
      .notNull()
      .default("pending"),
    // The customer's answers from the request form, kept as written.
    approvalUseCase: text("approval_use_case"),
    approvalWebsite: text("approval_website"),
    approvalContactSource: text("approval_contact_source"),
    // When the request was (last) submitted, and when an operator decided.
    approvalRequestedAt: tstz("approval_requested_at"),
    approvalDecidedAt: tstz("approval_decided_at"),

    // --- new-account send ramp (services/send-ramp.ts) --------------------
    // A rolling daily counter, reset lazily when `dailySentDate` is no longer
    // today. It is a SEPARATE counter from monthlyEmailSentCount because the
    // two answer different questions: the monthly one is what the customer
    // bought, the daily one is how fast a brand new account is allowed to
    // spend it. A day-old account that pays for 100k emails is still not
    // allowed to put 100k emails on the shared SES identity in one night.
    dailySentCount: integer("daily_sent_count").notNull().default(0),
    dailySentDate: text("daily_sent_date"),
    // Operator override: lifts the ramp for an account we have actually
    // looked at. Nullable timestamp rather than a boolean so the admin audit
    // trail can say when the ramp was lifted, not just that it was.
    rampLiftedAt: tstz("ramp_lifted_at"),

    companyAddress: text("company_address"),

    // Which first-run path the user chose: "has_list" (they arrive with
    // subscribers to import) or "building_list" (they are starting from zero and
    // need a signup form first). Null until asked. The onboarding checklist's
    // audience step follows this answer, because "Import an audience" is a dead
    // end for a team that has nobody to import yet.
    onboardingPath: text("onboarding_path").$type<OnboardingPath>(),

    // Public, human-readable handle used in hosted signup-form URLs
    // (go.day3.app/<slug>/<form-slug>). Nullable: generated lazily the first time
    // an account needs a public surface (see lib/slug.ts). Unique so a slug
    // resolves to exactly one account; NULLs are allowed to coexist (Postgres
    // treats them as distinct in a unique index).
    slug: text("slug").unique(),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [index("idx_accounts_clerk_org_id").on(t.clerkOrgId)],
).enableRLS();

export const accountUsers = pgTable(
  "account_users",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    clerkUserId: text("clerk_user_id").notNull(),
    email: text("email").notNull(),
    role: text("role").notNull().default("member"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [uniqueIndex("uq_account_users_account_user").on(t.accountId, t.clerkUserId)],
).enableRLS();

export const sendingDomains = pgTable(
  "sending_domains",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    domain: text("domain").notNull(),
    fromName: text("from_name"),
    fromEmail: text("from_email"),

    provider: text("provider").notNull().default("ses"),
    providerIdentityId: text("provider_identity_id"),

    // True for the Day3-owned shared sandbox domain provisioned with every
    // account (services/shared-domain.ts): the thing that lets a brand new org
    // send itself a real email before touching DNS. It is NOT a customer domain:
    // the identity, and therefore the SES reputation behind it, belongs to every
    // tenant at once. So a shared-domain send must be a sandbox send, checked in
    // campaignSendGateError and fail-closed, and the row is hidden from the
    // customer domain list. See docs/dashboard-day-zero-plan.md §A1.
    shared: boolean("shared").notNull().default(false),
    // Set by an operator to cut one tenant off the shared identity without
    // touching anyone else (admin account page). Only meaningful when `shared`.
    sharedDisabledAt: tstz("shared_disabled_at"),

    verificationStatus: text("verification_status").notNull().default("pending"),
    dkimStatus: text("dkim_status").notNull().default("pending"),
    dnsRecordsJson: text("dns_records_json"),

    // Custom Return-Path (SES custom MAIL FROM). The subdomain we point SES at
    // (send.<domain>) and SES's reported status for it. Deliverability-only:
    // never gates verificationStatus (BehaviorOnMxFailure=USE_DEFAULT_VALUE).
    mailFromDomain: text("mail_from_domain"),
    mailFromStatus: text("mail_from_status").notNull().default("pending"),

    // When we last ASKED SES about this identity, as opposed to updatedAt, which
    // only moves when something about the row actually changed. The re-check
    // sweeps order by it (nulls first) and skip rows checked recently, which is
    // what turns a bounded per-sweep batch into a round-robin over every domain
    // instead of the same rows every run.
    lastCheckedAt: tstz("last_checked_at"),

    // Auto-DNS: when a customer connects Cloudflare and we write the records for
    // them, we record the resolved zone and a write-error for the UI to surface.
    dnsZoneId: text("dns_zone_id"),
    dnsAutoConfigured: boolean("dns_auto_configured").notNull().default(false),
    dnsWriteError: text("dns_write_error"),

    // Ownership challenge (services/domain-ownership.ts). Set when the domain
    // was added while its DKIM records were already live in DNS, which means
    // they were published for an earlier holder and prove nothing about this
    // one. While a token is set and ownership_verified_at is null the row can
    // never become verified, whatever SES reports: the customer must first
    // publish TXT _day3-challenge.<domain> = day3-verify=<token>. Both null on
    // every row that never needed a challenge.
    ownershipToken: text("ownership_token"),
    ownershipVerifiedAt: tstz("ownership_verified_at"),

    adminOverrideVerified: boolean("admin_override_verified").notNull().default(false),

    // Stamped when the domain is banned platform-wide for abuse
    // (services/blocked-domains.ts). Every send door already holds this row when
    // it asks "may this domain send?", so a stamp here is refused everywhere with
    // no extra read; the `blocked_domains` table is what stops the domain being
    // added AGAIN on a fresh account after this row is deleted.
    blockedAt: tstz("blocked_at"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_sending_domains_account_domain").on(t.accountId, t.domain),
    index("idx_sending_domains_account_id").on(t.accountId),
    index("idx_sending_domains_account_status").on(t.accountId, t.verificationStatus),
  ],
).enableRLS();

// Domains banned from Day3 platform-wide, for abuse.
//
// WHY A SEPARATE TABLE AND NOT JUST A FLAG ON sending_domains. Domain ownership
// is enforced by `isDomainClaimed`, which asks whether ANY sending_domains row
// holds the name. In September 2026 an attacker whose accounts had been paused
// simply deleted the domains from those accounts (a paused account can still log
// in), which made the names unclaimed, then re-verified them on a brand new org
// an hour later and resumed. A flag on a row the tenant can delete is not a ban.
// This table is keyed on the bare domain name, is written only by operators, and
// is consulted before any row is created, so a name that burned one account stays
// burned no matter how many orgs are created after it.
//
// Not account-scoped, by design: the whole point is to answer "has this name
// ever been used to abuse the platform" across tenants.
export const blockedDomains = pgTable("blocked_domains", {
  domain: text("domain").primaryKey(),
  reason: text("reason").notNull(),
  // The account whose abuse earned the ban, for the audit trail. Nullable so the
  // ban survives that account being purged.
  sourceAccountId: text("source_account_id"),
  createdBy: text("created_by").notNull(),
  createdAt: tstz("created_at").notNull(),
}).enableRLS();

// The cards each org has paid with, as Clerk's paymentAttempt webhook reports
// them (brand + last 4; Clerk exposes no expiry or Stripe fingerprint). Used by
// services/repeat-fraud.ts: on 2026-10-19 the same Visa 2709 paid for two
// phishing orgs a few hours apart, and the second one was only caught by hand.
// Keyed on the Clerk org, not the account, because the webhook can arrive before
// the account row exists, and so a purged account's card still counts.
export const paymentCards = pgTable(
  "payment_cards",
  {
    clerkOrgId: text("clerk_org_id").notNull(),
    brand: text("brand").notNull(),
    last4: text("last4").notNull(),
    payerEmail: text("payer_email"),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.clerkOrgId, t.brand, t.last4] }),
    index("idx_payment_cards_card").on(t.brand, t.last4),
  ],
).enableRLS();

// A saved "From" identity — a from-name + from-address pair bound to a sending
// domain. Replaces free-text From entry in the campaign composer: users pick a
// sender from a dropdown. The from address must live on the referenced (verified)
// sending domain. One default sender is auto-created when a domain is added.
// NOTE: campaigns still snapshot fromName/fromEmail at save time (see campaigns),
// so editing or deleting a sender never changes what an already-sent campaign used.
export const senders = pgTable(
  "senders",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    sendingDomainId: text("sending_domain_id").notNull(),
    fromName: text("from_name").notNull(),
    fromEmail: text("from_email").notNull(),
    // Optional default Reply-To suggested into the composer when this sender is
    // picked (null = none; the From address is used).
    replyTo: text("reply_to"),
    // The sender pre-selected in the composer when nothing else is chosen. The
    // first sender for an account (e.g. auto-created with the domain) is default.
    isDefault: boolean("is_default").notNull().default(false),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_senders_account_email").on(t.accountId, t.fromEmail),
    index("idx_senders_account_id").on(t.accountId),
    index("idx_senders_domain_id").on(t.sendingDomainId),
  ],
).enableRLS();

// A customer's connected DNS provider (currently Cloudflare only), authorized via
// OAuth. Tokens are AES-256-GCM encrypted at rest (see lib/crypto.ts) — they are
// credentials to the customer's DNS. One connection per account.
export const dnsIntegrations = pgTable(
  "dns_integrations",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    provider: text("provider").notNull().default("cloudflare"),

    accessTokenEnc: text("access_token_enc").notNull(),
    refreshTokenEnc: text("refresh_token_enc").notNull(),
    expiresAt: tstz("expires_at"),
    scope: text("scope"),

    // Display-only: who the connection is authorized as (e.g. CF account email).
    cfAccountLabel: text("cf_account_label"),
    status: text("status").notNull().default("connected"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_dns_integrations_account_provider").on(t.accountId, t.provider),
    index("idx_dns_integrations_account_id").on(t.accountId),
  ],
).enableRLS();

export const audiences = pgTable(
  "audiences",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    name: text("name").notNull(),
    // True for the one audience provisioned with the account and seeded with the
    // org's own members (services/team-audience.ts). It is what makes a sandbox
    // send work on day one without the user importing anything, and it is the
    // only audience a teammate invited later is auto-added to. A new hire
    // appearing in a customer list nobody put them on would be a bug.
    seededTeam: boolean("seeded_team").notNull().default(false),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [index("idx_audiences_account_id").on(t.accountId)],
).enableRLS();

export const SUBSCRIBER_STATUSES = [
  // Confirmed and mailable — the only status generate-recipients includes.
  "subscribed",
  // Awaiting double opt-in confirmation (public signup form). NEVER mailed a
  // campaign: generate-recipients filters strictly on status='subscribed', so a
  // pending row is structurally excluded until it confirms. Protects sender
  // reputation against bot/typo signups on public forms.
  "pending",
  "unsubscribed",
  "bounced",
  "complained",
  "suppressed",
] as const;
export type SubscriberStatus = (typeof SUBSCRIBER_STATUSES)[number];

export const subscribers = pgTable(
  "subscribers",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    email: text("email").notNull(),
    firstName: text("first_name"),
    lastName: text("last_name"),
    // Custom field values keyed by FormField.key (everything beyond email/first/
    // last name). A free-form {key: value} bag so a subscriber can carry whatever
    // a signup form or CSV import collected (phone, company, …); these keys are
    // usable as {{merge_tags}} in campaigns. Null when nothing custom was captured.
    attributes: jsonb("attributes").$type<Record<string, string>>(),
    status: text("status").$type<SubscriberStatus>().notNull().default("subscribed"),
    source: text("source"),
    // The signup form that captured this subscriber (null for import/manual adds).
    formId: text("form_id"),
    importedAt: tstz("imported_at"),
    // Double opt-in: when the subscriber clicked the confirmation link (pending →
    // subscribed). Null while pending or for non-form sources.
    confirmedAt: tstz("confirmed_at"),
    // When a confirmation email was last CLAIMED for this subscriber, and how
    // many have been claimed in total. Together these are the anti-bombing
    // guard on the public signup form: anyone can POST a stranger's address to
    // a public form repeatedly, and the `already_pending` path re-sends the
    // confirmation every time. The claim is an atomic guarded UPDATE (see
    // claimConfirmationSend), so concurrent submits produce one email, and the
    // lifetime count stops a slow drip that a cooldown alone would allow.
    // Stamped at claim time rather than at send time on purpose: a claim that
    // fails to send must still burn the cooldown, or a send that errors every
    // time becomes an unbounded retry loop aimed at someone's inbox.
    confirmationSentAt: tstz("confirmation_sent_at"),
    confirmationSendCount: integer("confirmation_send_count").notNull().default(0),
    // Consent proof captured at signup (GDPR): the submitter's IP. Stored only
    // for form signups.
    consentIp: text("consent_ip"),
    unsubscribedAt: tstz("unsubscribed_at"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_subscribers_audience_email").on(t.audienceId, t.email),
    index("idx_subscribers_account_audience").on(t.accountId, t.audienceId),
    index("idx_subscribers_audience_status").on(t.audienceId, t.status),
    index("idx_subscribers_email").on(t.email),
  ],
).enableRLS();

// The per-audience custom-field registry — the single source of truth for which
// custom fields exist on an audience's subscribers. Field VALUES stay in
// subscribers.attributes (schemaless jsonb); these rows catalogue the keys so the
// composer's merge-tag menu, the subscriber table's columns, and the Fields tab
// all agree. Rows are auto-registered when a new key arrives (form save, CSV
// import, manual subscriber edit) and managed on the audience's Fields tab.
export const AUDIENCE_FIELD_TYPES = ["text", "number", "date"] as const;
export type AudienceFieldType = (typeof AUDIENCE_FIELD_TYPES)[number];

export const audienceFields = pgTable(
  "audience_fields",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    // The stable, merge-tag-safe key ({{key}}) — also the subscribers.attributes
    // key. Immutable after creation: renaming it would orphan stored values.
    key: text("key").notNull(),
    // Human name shown in the UI and the composer's insert menu.
    label: text("label").notNull(),
    // Advisory type (drives display/validation hints, not storage — values are
    // always strings in the attributes bag).
    type: text("type").$type<AudienceFieldType>().notNull().default("text"),
    // Default merge value used at render time when a subscriber has no value and
    // the template supplies no inline {{key|fallback}}.
    fallback: text("fallback"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_audience_fields_audience_key").on(t.audienceId, t.key),
    index("idx_audience_fields_account_audience").on(t.accountId, t.audienceId),
  ],
).enableRLS();

// A saved, named filter over an audience's subscribers (Resend/Mailchimp-style
// dynamic segment). The filter (see lib/segment-filter.ts) is evaluated at query
// time — browsing the segment and generating a campaign's recipients both apply
// it live, so membership always reflects current subscriber data; nothing is
// materialized.
export const segments = pgTable(
  "segments",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    name: text("name").notNull(),
    // The validated SegmentFilter as JSON text (match all/any + condition rows).
    filterJson: text("filter_json").notNull(),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [index("idx_segments_account_audience").on(t.accountId, t.audienceId)],
).enableRLS();

// A subscription category contacts can opt in/out of independently of the full
// unsubscribe ("Product updates", "Promotions", …). Campaigns can be sent under
// a topic; recipients opted out of it are excluded, and the unsubscribe page
// offers "just this topic" alongside "everything". defaultSubscribed picks the
// model: true = opt-out (everyone in unless they leave), false = opt-in.
export const topics = pgTable(
  "topics",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    defaultSubscribed: boolean("default_subscribed").notNull().default(true),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [index("idx_topics_account_audience").on(t.accountId, t.audienceId)],
).enableRLS();

// A subscriber's explicit deviation from a topic's default: only rows that
// differ from (or confirm) the default exist — absence of a row means the
// topic's defaultSubscribed applies.
export const topicSubscriptions = pgTable(
  "topic_subscriptions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    topicId: text("topic_id").notNull(),
    subscriberId: text("subscriber_id").notNull(),
    subscribed: boolean("subscribed").notNull(),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_topic_subscriptions_topic_subscriber").on(t.topicId, t.subscriberId),
    index("idx_topic_subscriptions_subscriber").on(t.subscriberId),
  ],
).enableRLS();

export const FORM_STATUSES = ["active", "disabled"] as const;
export type FormStatus = (typeof FORM_STATUSES)[number];

// A hosted/embeddable newsletter signup form. One Form is the single primitive
// behind every public surface (hosted page at go.day3.app/f/<id>, the pretty
// share URL go.day3.app/<account-slug>/<slug>, the iframe embed, and the raw
// HTML snippet) — they all funnel into POST /api/public/forms/<id>/submit. The
// presentation/behaviour fields below render the hosted page and gate the
// double opt-in flow.
export const forms = pgTable(
  "forms",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    // The audience captured signups land in.
    audienceId: text("audience_id").notNull(),
    // Per-account URL handle (go.day3.app/<account-slug>/<slug>). Stable id URL
    // (/f/<id>) is used for embeds so a rename never breaks a live embed.
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    status: text("status").$type<FormStatus>().notNull().default("active"),

    // Confirmed opt-in. ON by default for public forms — protects deliverability
    // (a pending signup is never mailed a campaign). Toggleable per form.
    doubleOptIn: boolean("double_opt_in").notNull().default(true),

    // Presentation (hosted page + iframe render).
    headline: text("headline"),
    description: text("description"),
    buttonLabel: text("button_label").notNull().default("Subscribe"),
    successMessage: text("success_message"),
    // Optional: where to send the browser after a successful submit instead of
    // the hosted thank-you/check-inbox screen.
    redirectUrl: text("redirect_url"),
    collectName: boolean("collect_name").notNull().default(false),
    // Ordered custom fields collected in addition to email. See lib/form-fields.ts.
    // `collectName` is retained for backward compatibility and kept in sync (true
    // iff `fields` contains a first_name field), but `fields` is the source of
    // truth for what the form renders.
    fields: jsonb("fields").$type<FormField[]>().notNull().default([]),
    accentColor: text("accent_color"),
    // Optional text block shown below the form (in addition to headline/description).
    footerText: text("footer_text"),
    // The form's tunable look (backgrounds, text colors, card roundness, top banner
    // image) as a JSON string. See lib/form-design.ts. Null → the default look.
    design: text("design"),

    // Denormalized counters for the dashboard (best-effort, incremented inline).
    submitCount: integer("submit_count").notNull().default(0),
    confirmedCount: integer("confirmed_count").notNull().default(0),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_forms_account_slug").on(t.accountId, t.slug),
    index("idx_forms_account_id").on(t.accountId),
  ],
).enableRLS();

export const IMPORT_STATUSES = ["pending", "processing", "completed", "failed"] as const;
export type ImportStatus = (typeof IMPORT_STATUSES)[number];
export const IMPORT_SOURCES = ["csv", "beehiiv", "kit", "mailchimp", "mailerlite"] as const;
export type ImportSource = (typeof IMPORT_SOURCES)[number];

export const imports = pgTable(
  "imports",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    r2Key: text("r2_key").notNull(),
    filename: text("filename").notNull(),

    status: text("status").$type<ImportStatus>().notNull().default("pending"),
    totalRows: integer("total_rows").notNull().default(0),
    importedRows: integer("imported_rows").notNull().default(0),
    skippedRows: integer("skipped_rows").notNull().default(0),
    // Why rows were skipped, so the UI can explain "N skipped" instead of a black
    // box: malformed emails, addresses on the suppression list, duplicates
    // (already in the audience), rows dropped because the free-tier cap was hit,
    // and rows whose `status` column marks them bounced/complained/unconfirmed at
    // the source (those belong on the suppression list, not in an audience).
    // These sum to skippedRows.
    invalidRows: integer("invalid_rows").notNull().default(0),
    suppressedRows: integer("suppressed_rows").notNull().default(0),
    duplicateRows: integer("duplicate_rows").notNull().default(0),
    overCapRows: integer("over_cap_rows").notNull().default(0),
    statusSkippedRows: integer("status_skipped_rows").notNull().default(0),
    // Of importedRows, how many landed as `unsubscribed` (opt-outs carried over
    // from the old platform), so "imported" never reads as "will be mailed".
    unsubscribedRows: integer("unsubscribed_rows").notNull().default(0),
    error: text("error"),

    // Where the rows come from. `csv` reads the uploaded file at r2Key; a provider
    // id (src/importers) pages that provider's API for the list/publication in
    // sourceRef, and r2Key is empty.
    source: text("source").$type<ImportSource>().notNull().default("csv"),
    sourceRef: text("source_ref"),
    // The provider API key, AES-GCM encrypted (src/lib/crypto.ts). Held only while
    // the import runs: every terminal write sets it back to NULL, and the cron
    // sweep clears any that outlive IMPORT_CREDENTIAL_TTL. Never sent to a client
    // (listAudienceImports leaves it out).
    sourceCredential: text("source_credential"),
    // The last fully imported page's cursor, so a resumed (crashed or redeployed)
    // import continues where it stopped instead of re-reading from page one.
    sourceCursor: text("source_cursor"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [index("idx_imports_account_status").on(t.accountId, t.status)],
).enableRLS();

export const CAMPAIGN_STATUSES = [
  "draft",
  "scheduled",
  "pending_review",
  "approved",
  "generating_recipients",
  "sending",
  "paused",
  "sent",
  "blocked",
  "failed",
] as const;
export type CampaignStatus = (typeof CAMPAIGN_STATUSES)[number];

// Machine-readable pause cause. pausedReason (below) stays the human-facing
// sentence; this code is what the cron sweep keys auto-resume on — string
// matching on the reason text would be fragile. Only rate_limit / daily_limit /
// quota are ever auto-resumed; user / reputation / account / config / suspended /
// error / review require a human (the user for user/reputation, an operator for the rest).
export const PAUSED_CODES = [
  "user", // paused from the UI
  "reputation", // this campaign's own bounce/complaint rate (services/health.ts); the user resumes it
  "quota", // monthly email limit reached (auto-resumes when headroom returns)
  "rate_limit", // provider throttled (auto-resumes next sweep)
  "daily_limit", // provider daily quota (auto-resumes after a cool-down)
  "account", // account ineligible (past-due, risk-paused, sending disabled)
  "config", // platform-side sending misconfiguration (ops alerted)
  "suspended", // provider suspended the platform account (ops alerted)
  "error", // repeated identical send failures tripped the circuit breaker
  "review", // pre-send review said `high` (or a new account's lure / consumer-list hold): held before any recipient was generated; an admin approves or blocks it
] as const;
export type PausedCode = (typeof PAUSED_CODES)[number];

export const campaigns = pgTable(
  "campaigns",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    // Optional narrowing of the audience: send only to subscribers matching this
    // saved segment (evaluated live at recipient generation). Null = everyone.
    segmentId: text("segment_id"),
    // Optional topic the campaign is sent under: recipients opted out of it are
    // excluded, and the unsubscribe page offers a per-topic opt-out. Null = no
    // topic (only the full unsubscribe applies).
    topicId: text("topic_id"),
    sendingDomainId: text("sending_domain_id").notNull(),
    // The sender picked in the composer. Nullable: provenance only (so a reopened
    // draft re-selects the right option). fromName/fromEmail below remain the
    // authoritative snapshot used at send time, independent of this reference.
    senderId: text("sender_id"),

    name: text("name").notNull(),
    subject: text("subject").notNull(),
    previewText: text("preview_text"),
    fromName: text("from_name").notNull(),
    fromEmail: text("from_email").notNull(),
    replyTo: text("reply_to"),

    htmlBody: text("html_body").notNull(),
    textBody: text("text_body"),

    // The section builder's structured edit-time model (JSON array of sections, see
    // lib/sections.ts), stored as text like riskCategoriesJson. htmlBody above stays
    // the canonical, send-authoritative body and is *derived* from this server-side
    // (so the two can never drift). Null = a legacy/AI-only draft with no sections;
    // the composer wraps htmlBody as a single section when opening it.
    sectionsJson: text("sections_json"),

    // The campaign's global theme — the email-wide styling set from the composer's
    // styling panel (page/content background, text/heading/link colors, border, and
    // corner roundness), stored as JSON (see lib/theme.ts). Unlike htmlBody this is
    // structured, validated data applied at *render time* in a server-built document
    // wrapper, not baked into the body. Null falls back to DEFAULT_THEME.
    themeJson: text("theme_json"),

    // Editable footer wording (the "you're receiving this because…" line). The
    // physical address + the per-recipient unsubscribe link are appended
    // canonically at send time (see services/render.ts) and are never editable.
    // Null falls back to the default sentence.
    footerText: text("footer_text"),

    status: text("status").$type<CampaignStatus>().notNull().default("draft"),

    // True when this campaign entered the send pipeline under the free tier's
    // sandbox carve-out: a real send through the real pipeline, but restricted
    // to the org's own members and metered against SANDBOX_MONTHLY_ALLOWANCE
    // instead of the (zero) plan limit. Stamped once, when the campaign leaves
    // draft — never re-evaluated mid-flight, so an upgrade or downgrade during a
    // send can't change how the in-flight campaign is metered or targeted.
    sandbox: boolean("sandbox").notNull().default(false),

    riskLevel: text("risk_level"),
    riskScore: integer("risk_score"),
    riskSummary: text("risk_summary"),
    riskCategoriesJson: text("risk_categories_json"),

    pausedReason: text("paused_reason"),
    pausedCode: text("paused_code").$type<PausedCode>(),
    // Stamped the one time this campaign's own bounce/complaint rate paused it
    // (enforceCampaignHealth). It survives the user's resume on purpose: the
    // campaign-level pause is a single heads-up per campaign, never a loop, and
    // the account-level rule counts flagged campaigns in its window to decide
    // when a pattern has become an account problem.
    reputationFlaggedAt: tstz("reputation_flagged_at"),
    // Soft delete. A campaign that reached inboxes is part of the account's
    // send history: its recipient rows are what the reputation window and the
    // Metrics page are computed from, and one-click unsubscribe links in the
    // delivered mail resolve through it. Deleting it hides it everywhere the
    // tenant looks (lists, detail, API) but keeps the rows; only a campaign
    // that never sent anything is removed for real.
    deletedAt: tstz("deleted_at"),

    scheduledAt: tstz("scheduled_at"),
    sentAt: tstz("sent_at"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    index("idx_campaigns_account_status").on(t.accountId, t.status),
    index("idx_campaigns_account_created").on(t.accountId, t.createdAt),
  ],
).enableRLS();

export const RECIPIENT_STATUSES = [
  "pending",
  "sending",
  "sent",
  "delivered",
  "bounced",
  "complained",
  "unsubscribed",
  "failed",
  "skipped",
] as const;
export type RecipientStatus = (typeof RECIPIENT_STATUSES)[number];

// The send ledger: one row per email we intend to put in one person's inbox,
// whatever put it there. Its `status` is what makes every retry duplicate-free
// (AGENTS.md hard rule 1) — a send is claimed by flipping the row to `sending`
// in one atomic statement, and a retried job only re-claims rows still
// `pending`.
//
// Two producers write here, and they are distinguished by which id set is
// populated, never by a discriminator column:
//   • a campaign — `campaign_id` set, automation columns null;
//   • an automation send node — `automation_id` / `automation_enrollment_id` /
//     `automation_node_key` set, `campaign_id` null.
// Everything downstream of the send (the SES notification lookup by
// provider_message_id, open/click tracking, one-click unsubscribe, account
// health) therefore keeps working for automations without a second ledger to
// join, which is the entire reason automations do not get their own table. The
// name is now a misnomer; renaming it is a mechanical follow-up, not a
// prerequisite.
export const campaignRecipients = pgTable(
  "campaign_recipients",
  {
    id: text("id").primaryKey(),
    // Null for an automation send. Nullable rather than a sentinel because the
    // unique index below keys on it: Postgres treats NULLs as distinct, so
    // automation rows never collide with each other on (campaign_id, email).
    campaignId: text("campaign_id"),
    accountId: text("account_id").notNull(),
    subscriberId: text("subscriber_id"),
    email: text("email").notNull(),

    // --- automation sends -----------------------------------------------
    // The automation and the enrollment (one subscriber's run through it) this
    // send belongs to, plus the *stable* node key (automation_nodes.key, which
    // survives edits and version bumps) rather than the per-version row id — so
    // per-node stats stay joinable across published versions.
    automationId: text("automation_id"),
    automationEnrollmentId: text("automation_enrollment_id"),
    automationNodeKey: text("automation_node_key"),
    // Which pass through the node this send is, for send nodes inside a loop.
    // Always 0 unless the node opts into `allowResend`, which makes the unique
    // index below exactly "one send per node per enrollment" in the normal
    // case, and "one send per node per lap" for a deliberate recurring nudge.
    visitNo: integer("visit_no").notNull().default(0),

    status: text("status").$type<RecipientStatus>().notNull().default("pending"),

    lockedAt: tstz("locked_at"),
    // Stamped by the send handlers immediately BEFORE the provider call, in its
    // own guarded write. This is the crash-recovery hinge: a row found `sending`
    // with a stale lock and attempted_at NULL provably never reached the
    // provider (the batch claims rows in bulk, then sends them one at a time),
    // so the stuck-lock sweep can return it to `pending` instead of failing it.
    // A row WITH the stamp is ambiguous (the email may have left) and stays on
    // the never-duplicate side: failed. Without this, one worker crash cost a
    // whole claimed batch per lane (up to SEND_LANES × SEND_BATCH_SIZE
    // recipients) marked failed for an email that was never attempted.
    attemptedAt: tstz("attempted_at"),
    sentAt: tstz("sent_at"),
    deliveredAt: tstz("delivered_at"),
    openedAt: tstz("opened_at"),
    clickedAt: tstz("clicked_at"),
    bouncedAt: tstz("bounced_at"),
    complainedAt: tstz("complained_at"),
    unsubscribedAt: tstz("unsubscribed_at"),

    provider: text("provider").notNull().default("ses"),
    providerMessageId: text("provider_message_id"),
    error: text("error"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_campaign_recipients_campaign_email").on(t.campaignId, t.email),
    index("idx_campaign_recipients_campaign_status").on(t.campaignId, t.status),
    index("idx_campaign_recipients_account_status").on(t.accountId, t.status),
    index("idx_campaign_recipients_provider_message_id").on(t.providerMessageId),
    // The stuck-lock sweep's own index: `WHERE status = 'sending' AND locked_at <
    // cutoff` every 15 minutes. Rows in `sending` are a few hundred at most, while
    // the table grows by every email the platform ever sent, so without a partial
    // index the sweep is a full scan of the send ledger four times an hour.
    index("idx_campaign_recipients_sending_locked")
      .on(t.lockedAt)
      .where(sql`status = 'sending'`),
    // THE duplicate-safety anchor for automations, and the direct analogue of
    // uq_campaign_recipients_campaign_email: an enrollment can hold at most one
    // send row per node per lap, so a re-run tick, a retried job, or a crashed
    // batch can never mail the same node to the same person twice.
    uniqueIndex("uq_campaign_recipients_enrollment_node")
      .on(t.automationEnrollmentId, t.automationNodeKey, t.visitNo)
      .where(sql`automation_enrollment_id is not null`),
    // Per-node live stats on the canvas ("412 sent, 96 opened") and the
    // engagement predicates a branch evaluates against an earlier send node.
    index("idx_campaign_recipients_automation_node").on(t.automationId, t.automationNodeKey),
    // The automation send batch claims this automation's pending rows.
    index("idx_campaign_recipients_automation_status").on(t.automationId, t.status),
  ],
).enableRLS();

export const EMAIL_EVENT_TYPES = [
  "sent",
  "delivery",
  "bounce",
  "complaint",
  "open",
  "click",
  "unsubscribe",
  "failed",
  "provider_error",
] as const;
export type EmailEventType = (typeof EMAIL_EVENT_TYPES)[number];

export const emailEvents = pgTable(
  "email_events",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    campaignId: text("campaign_id"),
    campaignRecipientId: text("campaign_recipient_id"),

    // Set when the event belongs to a transactional (API) email instead of a
    // campaign send; campaignId/campaignRecipientId stay null on those rows.
    transactionalEmailId: text("transactional_email_id"),

    // Set when the event belongs to an automation send. campaignRecipientId is
    // still populated (the send ledger is shared), so the Activity page and the
    // provider-message-id correlation need no special case; these two columns
    // only add "which automation, which step" so Activity can filter by them
    // and the canvas can attribute an event to a node.
    automationId: text("automation_id"),
    automationNodeKey: text("automation_node_key"),

    eventType: text("event_type").$type<EmailEventType>().notNull(),
    email: text("email"),
    provider: text("provider").notNull().default("ses"),
    providerMessageId: text("provider_message_id"),
    payloadJson: text("payload_json"),

    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    index("idx_email_events_campaign_id").on(t.campaignId),
    // The transactional email detail view lists an email's events.
    index("idx_email_events_transactional_email_id").on(t.transactionalEmailId),
    index("idx_email_events_provider_message_id").on(t.providerMessageId),
    // The Activity page lists an account's events newest-first with offset
    // pagination — this composite index serves that scan directly.
    index("idx_email_events_account_created").on(t.accountId, t.createdAt),
    // Automation troubleshooting: "show me everything this flow sent".
    index("idx_email_events_automation_created").on(t.automationId, t.createdAt),
    // SNS delivers at-least-once: the same delivery/bounce/complaint notification
    // can arrive multiple times. De-dup on (providerMessageId, eventType, email)
    // so a redelivery is a no-op insert (see onConflictDoNothing in the SES
    // webhook). providerMessageId is nullable; Postgres treats NULLs as
    // distinct, so event types without a message id (e.g. open/click) are
    // unaffected — and every row we write WITH a message id also sets `email`.
    //
    // `email` is part of the key because one transactional message can have up
    // to 50 recipients and SES emits a separate notification per affected
    // address, all sharing one messageId: without the address, recipient #2's
    // bounce would be silently dropped as a duplicate of #1's. For campaign
    // sends (one recipient per messageId) this is identical to the old key.
    uniqueIndex("uq_email_events_provider_message_event").on(
      t.providerMessageId,
      t.eventType,
      t.email,
    ),
  ],
).enableRLS();

// Transactional emails sent through the public API (POST /v1/emails). One row
// per API send — Postgres is the source of truth (the queue message carries the
// id only), and `status` is the ledger that makes the send job idempotent:
//   queued  — accepted by the API, waiting for the worker
//   sending — claimed by a worker (lockedAt drives the stuck-lock sweep)
//   sent    — provider accepted; delivered/bounced/complained arrive via SNS
//   failed  — terminal (bad address, rejected content, ambiguous transport
//             error, or swept stuck lock — never retried, a retry could
//             duplicate)
//   suppressed — every recipient was on the provider's suppression list
// Bodies are pruned (nulled) after TRANSACTIONAL_BODY_RETENTION_DAYS by the
// daily cron; the metadata row is kept forever for the log/API.
export const TRANSACTIONAL_EMAIL_STATUSES = [
  "queued",
  "sending",
  "sent",
  "delivered",
  "bounced",
  "complained",
  "failed",
  "suppressed",
] as const;
export type TransactionalEmailStatus = (typeof TRANSACTIONAL_EMAIL_STATUSES)[number];

export const transactionalEmails = pgTable(
  "transactional_emails",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    // The API key that sent it (attribution/audit; null survives key deletion).
    apiKeyId: text("api_key_id"),

    fromEmail: text("from_email").notNull(),
    fromName: text("from_name"),
    replyTo: text("reply_to"),
    // Every recipient of the one API email, max MAX_TRANSACTIONAL_RECIPIENTS.
    // Each address is sent as its own provider message and tracked in
    // transactional_email_recipients; rows sent before that table existed went
    // out as a single message whose To header listed every address.
    to: jsonb("to").$type<string[]>().notNull(),
    subject: text("subject").notNull(),
    // Nullable two ways: at least one is required at send time, and both are
    // nulled by the retention prune once the email is older than the window.
    htmlBody: text("html_body"),
    textBody: text("text_body"),
    headers: jsonb("headers").$type<Record<string, string>>(),
    // RFC 8058 one-click unsubscribe target, when the caller supplied one. The
    // header pair itself is derived at send time (services/transactional.ts):
    // storing the URL rather than the headers keeps the correct bracket/POST
    // form in one place and lets an older row pick up a fix to it.
    listUnsubscribeUrl: text("list_unsubscribe_url"),
    tags: jsonb("tags").$type<Record<string, string>>(),
    // True when sent by a free org in sandbox mode: recipients restricted to the
    // org's own members, on the shared monthly sandbox allowance (see
    // services/sandbox.ts — campaigns carry the same flag).
    sandbox: boolean("sandbox").notNull().default(false),

    status: text("status").$type<TransactionalEmailStatus>().notNull().default("queued"),
    error: text("error"),
    provider: text("provider"),
    // Rows sent before per-recipient delivery: the id of the one shared
    // message. Rows sent since: the id of the first recipient's message, kept
    // only as a pointer for older readers; the SES webhook resolves new mail
    // through transactional_email_recipients.provider_message_id.
    providerMessageId: text("provider_message_id"),
    // Stamped when a worker claims the row; the cron sweep fails rows locked
    // longer than the stuck-lock window (crashed worker mid-send).
    lockedAt: tstz("locked_at"),

    sentAt: tstz("sent_at"),
    deliveredAt: tstz("delivered_at"),
    bouncedAt: tstz("bounced_at"),
    complainedAt: tstz("complained_at"),
    // Set when the retention prune nulls the bodies, so the API/UI can say
    // "content expired" instead of implying the email was sent empty.
    bodyPrunedAt: tstz("body_pruned_at"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    // The /emails page and GET /v1/emails list newest-first per account.
    index("idx_transactional_emails_account_created").on(t.accountId, t.createdAt),
    // SNS webhook correlates delivery/bounce/complaint by provider message id.
    index("idx_transactional_emails_provider_message_id").on(t.providerMessageId),
    // The stuck-lock cron sweep scans for status='sending' with an old lock.
    index("idx_transactional_emails_status").on(t.status),
    // Review trust (services/review-trust.ts) counts an account's delivered mail.
    index("idx_transactional_emails_account_status").on(t.accountId, t.status),
  ],
).enableRLS();

// One row per recipient of a transactional email. Each recipient is its own
// provider message (its own SES SendEmail call and message id), so a bounce,
// a delivery or a spam complaint names exactly one address of exactly one
// email. When all recipients shared one message, a single "report spam" click
// named every one of them and the provider counted a complaint for each.
//
// `status` is the per-recipient send ledger, the same shape as
// campaign_recipients: the worker claims a row with a guarded
// queued -> sending UPDATE before it calls the provider, so a retried job can
// never send the same address twice. The parent row's status is derived from
// these rows (services/transactional-status.ts).
//
// Rows are created by the worker when it first claims the parent, never by the
// API route, so an email accepted by an older web deploy (or queued before this
// table existed) is picked up the same way. A parent with no rows here was sent
// in the old single-message format.
export const TRANSACTIONAL_RECIPIENT_STATUSES = [
  "queued",
  "sending",
  "sent",
  "delivered",
  "bounced",
  "complained",
  "failed",
  "suppressed",
] as const;
export type TransactionalRecipientStatus = (typeof TRANSACTIONAL_RECIPIENT_STATUSES)[number];

export const transactionalEmailRecipients = pgTable(
  "transactional_email_recipients",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    emailId: text("email_id").notNull(),
    address: text("address").notNull(),

    status: text("status").$type<TransactionalRecipientStatus>().notNull().default("queued"),
    error: text("error"),
    provider: text("provider"),
    providerMessageId: text("provider_message_id"),
    // Stamped by the claim. A row left in `sending` under a parent whose lock
    // went stale may or may not have reached the provider, so the sweep fails
    // it and never retries it.
    lockedAt: tstz("locked_at"),

    sentAt: tstz("sent_at"),
    deliveredAt: tstz("delivered_at"),
    bouncedAt: tstz("bounced_at"),
    complainedAt: tstz("complained_at"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    // One row per address per email: what makes creating the rows idempotent,
    // and the index every read by email id uses.
    uniqueIndex("uq_transactional_email_recipients_email_address").on(t.emailId, t.address),
    // The SES webhook resolves a notification to its one recipient by this.
    index("idx_transactional_email_recipients_provider_message_id").on(t.providerMessageId),
    index("idx_transactional_email_recipients_account_status").on(t.accountId, t.status),
  ],
).enableRLS();

export const SUPPRESSION_REASONS = [
  "unsubscribe",
  "hard_bounce",
  "complaint",
  "manual",
  "provider_suppressed",
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const suppressionEntries = pgTable(
  "suppression_entries",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id"),
    email: text("email").notNull(),
    scope: text("scope").$type<"account" | "global">().notNull().default("account"),
    reason: text("reason").$type<SuppressionReason>().notNull(),
    source: text("source"),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_suppression_account_email_reason").on(t.accountId, t.email, t.reason),
    index("idx_suppression_entries_account_email").on(t.accountId, t.email),
  ],
).enableRLS();

// The pre-send safety verdict for ONE piece of transactional content, cached by
// a fingerprint of that content (services/content-review.ts).
//
// WHY THIS IS A CACHE AND NOT A LOG. Campaigns get one review per submission
// because a campaign is one send to many people. The transactional API is the
// opposite shape: one request per recipient, tens of thousands of requests, and
// in an abuse run every one of them carries the SAME body. Reviewing per
// request would be unaffordable and unbearably slow; reviewing per distinct
// content is both cheap and strictly better, because the verdict on the first
// message is what refuses every message after it. The unique index on
// (account_id, fingerprint) is the whole mechanism — it is what makes the
// second through sixteen-thousandth send a single indexed lookup with no model
// call and no latency.
//
// Scoped per account on purpose: one tenant's blocked content must not leak
// into another tenant's review (the fingerprint is derived from body text, and
// a shared verdict would let one account probe what another has sent).
export const contentReviews = pgTable(
  "content_reviews",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    // Stable hash of the normalised content — see contentFingerprint().
    fingerprint: text("fingerprint").notNull(),

    riskLevel: text("risk_level").notNull(),
    riskScore: integer("risk_score").notNull(),
    categoriesJson: text("categories_json").notNull(),
    summary: text("summary").notNull(),
    guidanceJson: text("guidance_json"),
    rawResponseJson: text("raw_response_json"),

    // A human-readable sample of what was judged, so the admin queue can show
    // the verdict without re-reading (and outliving) the email row itself —
    // transactional bodies are pruned after the retention window.
    subject: text("subject").notNull(),
    fromEmail: text("from_email").notNull(),
    fromName: text("from_name"),

    // True when the DETERMINISTIC floor blocked this content via one of the
    // phishing pair rules (risk.ts `phishing_pair`). It is what may refuse an
    // established sender's transactional mail; an AI verdict or a single
    // keyword never can (content-review.ts isBlocking). Defaults false, so
    // verdicts cached before this existed refuse nothing for established
    // senders, which is the point: several of them were model false positives.
    hardBlock: boolean("hard_block").notNull().default(false),

    // How many send attempts this verdict has refused. The counter is the
    // abuse signal an operator actually wants to sort by: a blocked verdict
    // with 16,000 refusals behind it is an attack in progress, one with 1 is a
    // customer who made a mistake once.
    blockedCount: integer("blocked_count").notNull().default(0),

    // Whether the AI pass looked at this content (services/review-trust.ts):
    //   reviewed    the model returned a verdict (merged escalate-only)
    //   failed      the model call failed; the deterministic verdict stands
    //   sampled_out the account is trusted and this shape was not sampled.
    //               Re-reviewed on its next send if the account loses trust.
    //   off         AI_REVIEW_MODE is not "ai" (deterministic only)
    aiReview: text("ai_review").notNull().default("off"),
    // The account's review-trust tier when this row was written
    // ("new" | "watch" | "trusted"); null on rows that predate trust tiers.
    trustTier: text("trust_tier"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_content_reviews_account_fingerprint").on(t.accountId, t.fingerprint),
    index("idx_content_reviews_account_created").on(t.accountId, t.createdAt),
    // Review trust's lookback window is keyed on updated_at (a re-review or a
    // refusal moves a row back into the window).
    index("idx_content_reviews_account_updated").on(t.accountId, t.updatedAt),
    // The admin queue's "what is being refused right now" read.
    index("idx_content_reviews_level_created").on(t.riskLevel, t.createdAt),
  ],
).enableRLS();

export const riskReviews = pgTable("risk_reviews", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  campaignId: text("campaign_id").notNull(),

  riskLevel: text("risk_level").notNull(),
  riskScore: integer("risk_score").notNull(),
  categoriesJson: text("categories_json").notNull(),
  summary: text("summary").notNull(),
  recommendedAction: text("recommended_action").notNull(),

  // User-facing fix-it steps (JSON array of strings) shown on the campaign page
  // when the review flags or blocks the send.
  guidanceJson: text("guidance_json"),
  rawResponseJson: text("raw_response_json"),

  createdAt: tstz("created_at").notNull(),
}).enableRLS();

// In-app notifications for account-level events the user needs to know about even
// when the tab is closed (a scheduled send that failed to release, a completed
// import, signups turned away at the plan cap, an auto-pause). Written by
// services/notifications.ts alongside the email it sends; read by the sidebar
// notification bell. Account-scoped; newest-first.
export const NOTIFICATION_KINDS = [
  "scheduled_send_failed",
  "campaign_sent",
  "campaign_paused",
  "campaign_blocked",
  // The pre-send review rated a campaign `high`: held (paused, code `review`)
  // for an admin to release or refuse. Nothing was sent.
  "campaign_held",
  "import_completed",
  "import_failed",
  "subscribers_cap_reached",
  "account_paused",
  // The account's trailing-window bounce or complaint rate crossed the
  // warning line (services/health.ts). Sending continues; throttled to once a
  // week so a slowly-decaying list does not email the admins on every bounce.
  "account_health_warning",
  // One campaign's own bounce/complaint rate paused that campaign mid-send. Its
  // own kind, not `campaign_paused`, because that kind is throttled against
  // rate-limit flapping and this one must never be swallowed by it.
  "campaign_reputation_paused",
  // A sending domain that WAS working stopped working: SES withdrew its
  // verification (DKIM records changed or removed at the DNS host), or the
  // custom Return-Path went away. Raised by the verified-domain sweep, which
  // is the only thing watching for it — nothing else re-reads a domain once
  // it verifies.
  "domain_verification_lost",
  "domain_return_path_lost",
  // A pending domain finished verifying. The whole point of the DNS step's
  // background re-check is that the user can paste the records and walk away, and
  // that promise is only kept if something tells them when it lands. Emitted from
  // inside the guarded transition to verified (queue/cron.ts) so a later re-check
  // that finds it still verified can never notify twice.
  "domain_verified",
  // An automation enrollment hit the per-recipient visit or send cap and was
  // exited (docs/automations-design.md §1.2). Throttled to once a day per
  // automation, because a misdrawn loop fires it for every enrollment.
  "automation_loop_guard",
  // A signup form captured a real person but the confirmation email could not
  // be sent, so they are stranded as `pending` and will never receive a
  // campaign. The account can always fix this (upgrade, pay, verify a domain),
  // and nothing else tells them: the visitor saw "check your inbox" and the
  // owner just sees signups that never confirm. Throttled to once a day.
  "form_confirmation_blocked",
  // An operator decided the account's sending request (services/sending-approval.ts).
  "sending_approved",
  "sending_declined",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export const notifications = pgTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    kind: text("kind").$type<NotificationKind>().notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    // Optional in-app link to the page that resolves the notification.
    ctaLabel: text("cta_label"),
    ctaHref: text("cta_href"),
    readAt: tstz("read_at"),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [index("idx_notifications_account_created").on(t.accountId, t.createdAt)],
).enableRLS();

// Public-API bearer keys (Authorization: Bearer day3_live_…). Only the SHA-256
// hash of the full key is stored; `keyPrefix` keeps the first characters for
// display in the settings UI ("day3_live_x7Kj9m…"). Keys are created/revoked in
// the web app by org admins only — never via the public API itself, so a leaked
// key cannot mint quieter replacements. Revocation is a soft delete (revokedAt)
// so the settings page can show history and `last used` stays auditable.
export const apiKeys = pgTable(
  "api_keys",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    // Elevated scopes this key carries, as a JSON string array. NULL/[] is the
    // norm: every key can already read and write content (audiences, contacts,
    // campaign drafts) — that's the base grant, and it is what the column's
    // absence meant for every key minted before this existed. A scope is only
    // required for an action that *spends real sending reputation*, which today
    // is exactly one: `campaigns:send`. See api/v1/scopes.ts.
    scopes: text("scopes"),
    createdBy: text("created_by").notNull(),
    // Updated at most once per minute on use (write-amplification guard).
    lastUsedAt: tstz("last_used_at"),
    revokedAt: tstz("revoked_at"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_api_keys_key_hash").on(t.keyHash),
    index("idx_api_keys_account_id").on(t.accountId),
  ],
).enableRLS();

// Idempotency-Key replay store for the public API's POST endpoints. One row per
// (account, endpoint, key); the original response is replayed on retry within
// 24h, and a re-use with a different request body is rejected. Rows past the
// 24h window are treated as absent and lazily deleted on the next lookup — no
// cron dependency.
export const idempotencyKeys = pgTable(
  "idempotency_keys",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    endpoint: text("endpoint").notNull(),
    key: text("key").notNull(),
    requestHash: text("request_hash").notNull(),
    // Null while the claiming request is still executing: the row is inserted
    // BEFORE the handler runs (the claim is what makes concurrent duplicates
    // of the same key impossible — see withIdempotency) and completed with the
    // response afterwards.
    responseStatus: integer("response_status"),
    responseBody: text("response_body"),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_idempotency_account_endpoint_key").on(t.accountId, t.endpoint, t.key),
  ],
).enableRLS();

export const jobLogs = pgTable(
  "job_logs",
  {
    id: text("id").primaryKey(),
    jobType: text("job_type").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    status: text("status").notNull(),
    error: text("error"),
    payloadJson: text("payload_json"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    // The table had no index but the PK, and every /api/health probe reads
    // "latest row of this job_type" — a seq scan + sort on a table that grows by
    // ~96 cron rows/day forever. Same shape backs cron's dailyChecksDue marker.
    // Ascending is fine for the ORDER BY … DESC LIMIT 1: Postgres walks a btree
    // backwards at the same cost.
    index("idx_job_logs_type_created").on(t.jobType, t.createdAt),
    // Admin overview: recent failed / dead-lettered work.
    index("idx_job_logs_status_created").on(t.status, t.createdAt),
  ],
).enableRLS();

// --- Outbound webhooks ------------------------------------------------------
//
// The mirror image of app/api/webhooks/ses (inbound, provider → us): these push
// what we learned about a message out to the customer's own app. The gap they
// close is concrete — an app that sends its operational mail through Day3 has
// no way to learn that an address hard-bounced, so it cannot maintain its own
// suppression state or stop mailing a dead address from its own side.
//
// Event types are deliberately few and all derived from facts we already store.
// Every one of them is emitted at the exact point the underlying row changes
// state, never on a poll — see services/webhook-events.ts.
export const WEBHOOK_EVENT_TYPES = [
  // Provider accepted the message (campaign recipient or transactional send).
  "email.sent",
  // SES delivery notification.
  "email.delivered",
  // SES bounce. `data.bounce_type` distinguishes Permanent (suppressing) from
  // Transient (recorded only) — both are emitted, because an app may want to
  // surface a soft bounce without acting on it.
  "email.bounced",
  "email.complained",
  // We never handed the message to the provider (bad address, rejected content,
  // swept stuck lock). Terminal.
  "email.failed",
  // An address was added to the account's suppression list, whatever put it
  // there — bounce, complaint, unsubscribe, manual, or API. This is the one
  // that feeds a downstream app's own suppression table.
  "suppression.created",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export const webhookEndpoints = pgTable(
  "webhook_endpoints",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    // https:// only, and re-validated against the SSRF guard at delivery time —
    // this is a URL a tenant supplies and our worker then fetches. See
    // lib/webhook-url.ts.
    url: text("url").notNull(),
    description: text("description"),
    // Subscribed event types. An empty array is legal and means "nothing" —
    // the endpoint exists but is not wired up yet.
    enabledEvents: jsonb("enabled_events").$type<WebhookEventType[]>().notNull(),
    // The HMAC signing secret, AES-256-GCM encrypted at rest with the app's
    // keyring (lib/crypto.ts). Encrypted rather than hashed because the user
    // has to be able to read it back — it goes in their app's config — and the
    // worker has to be able to sign with it.
    secretEnc: text("secret_enc").notNull(),
    status: text("status").$type<"enabled" | "disabled">().notNull().default("enabled"),
    // Health, surfaced in the UI. We deliberately do NOT auto-disable an endpoint
    // on repeated failure: for the suppression-sync use case a silently disabled
    // endpoint is worse than a noisy failing one — it would look healthy while
    // the downstream app quietly drifted out of sync. Retries are bounded
    // per-delivery instead (see WEBHOOK_RETRY_DELAYS_MS), which already caps the
    // work a dead endpoint can generate.
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    lastSuccessAt: tstz("last_success_at"),
    lastFailureAt: tstz("last_failure_at"),
    lastError: text("last_error"),
    createdBy: text("created_by").notNull(),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [index("idx_webhook_endpoints_account").on(t.accountId)],
).enableRLS();

// One row per (endpoint, event). Status is the ledger that makes delivery
// idempotent, exactly like campaign_recipients for sends: a retried job only
// picks up a row still in `pending`.
//   pending    — queued, waiting for the worker (nextAttemptAt gates retries)
//   delivering — claimed by a worker (lockedAt drives the stuck-lock sweep)
//   succeeded  — endpoint answered 2xx
//   failed     — terminal: retries exhausted, or the URL failed the SSRF guard
export const WEBHOOK_DELIVERY_STATUSES = ["pending", "delivering", "succeeded", "failed"] as const;
export type WebhookDeliveryStatus = (typeof WEBHOOK_DELIVERY_STATUSES)[number];

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    endpointId: text("endpoint_id").notNull(),
    // The logical event id, shared across every endpoint subscribed to it and
    // stable across retries — it is what the receiver dedupes on. Where the
    // event came from an email_events row, this IS that row's id, so an event in
    // the customer's logs can be found on the Activity page.
    eventId: text("event_id").notNull(),
    eventType: text("event_type").$type<WebhookEventType>().notNull(),
    // The exact bytes we sign and POST. Stored rather than re-rendered so a
    // retry (or a manual resend) reproduces a byte-identical, still-valid
    // signature even if the underlying row has moved on since.
    payloadJson: text("payload_json").notNull(),
    status: text("status").$type<WebhookDeliveryStatus>().notNull().default("pending"),
    attempt: integer("attempt").notNull().default(0),
    nextAttemptAt: tstz("next_attempt_at"),
    lockedAt: tstz("locked_at"),
    responseStatus: integer("response_status"),
    // Truncated to WEBHOOK_RESPONSE_SNIPPET_BYTES — enough to debug a 400 from
    // the receiver, bounded so a misbehaving endpoint can't grow the table.
    responseBody: text("response_body"),
    error: text("error"),
    durationMs: integer("duration_ms"),
    deliveredAt: tstz("delivered_at"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    index("idx_webhook_deliveries_account_created").on(t.accountId, t.createdAt),
    index("idx_webhook_deliveries_endpoint_created").on(t.endpointId, t.createdAt),
    // The cron rescue sweep scans for due retries and stuck locks.
    index("idx_webhook_deliveries_status_next").on(t.status, t.nextAttemptAt),
    // Emission idempotency. The upstream choke points already only fire on a
    // real state change (an email_events insert that actually inserted, a status
    // UPDATE that actually flipped), so this is belt-and-braces — but it is the
    // guarantee that makes "at least once, never twice for the same event" true
    // even if a future call site is less careful.
    uniqueIndex("uq_webhook_deliveries_endpoint_event").on(t.endpointId, t.eventId),
  ],
).enableRLS();

// --- Automations ------------------------------------------------------------
//
// An automation is a directed graph of nodes on a canvas, entered at one
// trigger. A subscriber's progress through it is an *enrollment*: a cursor
// sitting on exactly one node, advanced by the 60-second dispatcher tick. The
// pure graph model (node kinds, per-kind config schemas, publish validation)
// lives in lib/automation-graph.ts; these tables are its storage.
//
// Two rules shape everything below:
//   1. Published graphs are immutable and enrollments pin a version. Rewiring
//      edges under a live enrollment could orphan the node someone is sitting
//      on, so editing mutates the DRAFT version while the published one keeps
//      running untouched.
//   2. Waits live in Postgres, never as BullMQ delayed jobs. A wait is one
//      column (`next_run_at`) with a partial index behind it; Redis only ever
//      carries ID-only "go do work now" messages, exactly as everywhere else.

export const AUTOMATION_STATUSES = ["draft", "active", "paused", "archived"] as const;
export type AutomationStatus = (typeof AUTOMATION_STATUSES)[number];

// What puts someone into the automation. Design rule: no trigger without an
// existing code path that already writes the row. `api` is the one that has no
// hook because it IS the hook — POST /v1/automations/:id/enroll, fired from the
// customer's own backend for lifecycle events we will never model (trial
// ending, feature never used).
export const AUTOMATION_TRIGGER_KINDS = [
  "audience_join",
  "segment_join",
  "topic_join",
  "api",
] as const;
export type AutomationTriggerKind = (typeof AUTOMATION_TRIGGER_KINDS)[number];

// The classic automation disaster is someone getting the welcome series four
// times because a CSV re-import touched their row. `once` (the default) plus a
// partial unique index makes that structurally impossible rather than merely
// unlikely.
export const AUTOMATION_REENTRY_MODES = ["once", "once_at_a_time", "always"] as const;
export type AutomationReentryMode = (typeof AUTOMATION_REENTRY_MODES)[number];

export const automations = pgTable(
  "automations",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    audienceId: text("audience_id").notNull(),
    name: text("name").notNull(),
    status: text("status").$type<AutomationStatus>().notNull().default("draft"),

    triggerKind: text("trigger_kind").$type<AutomationTriggerKind>().notNull(),
    triggerSegmentId: text("trigger_segment_id"),
    triggerTopicId: text("trigger_topic_id"),
    // Optional narrowing of an audience-join trigger: "only signups from the
    // Pricing page form". subscribers.formId is already stored, so this costs
    // one comparison at enrollment time.
    triggerFormId: text("trigger_form_id"),

    // Both are a SegmentFilter as JSON text (lib/segment-filter.ts), the same
    // shape the Segments tab saves. Entry narrows who may enrol at all; exit is
    // checked before EVERY node execution, which is what stops a customer who
    // just upgraded from receiving four more upgrade nudges.
    entryFilterJson: text("entry_filter_json"),
    exitFilterJson: text("exit_filter_json"),

    reentry: text("reentry").$type<AutomationReentryMode>().notNull().default("once"),

    // From identity, snapshotted exactly as campaigns do it: senderId is
    // provenance (so reopening the editor re-selects the right option) while
    // fromName/fromEmail are what actually goes out. Nullable so a canvas can
    // be drafted before a domain is verified; publish is the gate that requires
    // them (same gate function campaigns use).
    senderId: text("sender_id"),
    sendingDomainId: text("sending_domain_id"),
    fromName: text("from_name"),
    fromEmail: text("from_email"),
    replyTo: text("reply_to"),

    // Applied to every send node, so one automation looks like one voice.
    themeJson: text("theme_json"),
    footerText: text("footer_text"),
    topicId: text("topic_id"),

    // Working-hours clamp for wait nodes that opt in, as JSON
    // ({days, from, to}), interpreted in `timezone`. Per automation rather than
    // per account because a EU onboarding series and a US one legitimately want
    // different windows.
    sendWindowJson: text("send_window_json"),
    timezone: text("timezone").notNull().default("UTC"),

    // True when this automation was published by a free org under the sandbox
    // carve-out: real delivery through the real pipeline, restricted to the
    // org's own members and metered against the same monthly counter (see
    // services/sandbox.ts). Stamped at publish and never re-evaluated, so an
    // upgrade mid-flight cannot change how running enrollments are targeted or
    // metered — the same rule campaigns.sandbox follows.
    sandbox: boolean("sandbox").notNull().default(false),

    // The version new enrollments enter on, and the version the editor mutates.
    // Nullable during creation only; a draft version is created immediately.
    liveVersionId: text("live_version_id"),
    draftVersionId: text("draft_version_id"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    index("idx_automations_account_status").on(t.accountId, t.status),
    index("idx_automations_account_audience").on(t.accountId, t.audienceId),
    // The audience-join hook asks "which live automations trigger on this
    // audience?" on every confirmed signup, so it gets its own index.
    index("idx_automations_audience_trigger").on(t.audienceId, t.triggerKind, t.status),
  ],
).enableRLS();

export const AUTOMATION_VERSION_STATUSES = ["draft", "published", "superseded"] as const;
export type AutomationVersionStatus = (typeof AUTOMATION_VERSION_STATUSES)[number];

// One immutable snapshot of the graph. Publish validates the draft, runs risk
// review on every send node, freezes it as version N+1, and points new
// enrollments at it. Someone three nodes into v3 finishes v3.
export const automationVersions = pgTable(
  "automation_versions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    automationId: text("automation_id").notNull(),
    version: integer("version").notNull(),
    status: text("status").$type<AutomationVersionStatus>().notNull().default("draft"),
    publishedAt: tstz("published_at"),
    publishedBy: text("published_by"),
    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_automation_versions_automation_version").on(t.automationId, t.version),
    index("idx_automation_versions_account").on(t.accountId),
  ],
).enableRLS();

export const AUTOMATION_NODE_KINDS = ["trigger", "send", "wait", "branch", "end"] as const;
export type AutomationNodeKind = (typeof AUTOMATION_NODE_KINDS)[number];

// Normalized nodes and edges rather than one graphJson blob, because the send
// ledger needs a stable key to attribute a send to a step: a blob makes node
// identity mushy and per-node stats un-joinable.
export const automationNodes = pgTable(
  "automation_nodes",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    automationVersionId: text("automation_version_id").notNull(),

    // The node's STABLE logical identity (`nd_…`), minted once in the draft and
    // copied verbatim into every published version. The row `id` changes on
    // every publish (it is a new row); this does not. Stats, engagement
    // predicates, enrollment cursors, and "move in-flight people to the new
    // version" all key off this.
    key: text("key").notNull(),

    kind: text("kind").$type<AutomationNodeKind>().notNull(),
    // Per-kind config, validated by the discriminated schema set in
    // lib/automation-graph.ts. For a send node this holds the whole email
    // (subject, previewText, sectionsJson, htmlBody, textBody), authored by the
    // real composer, so lib/sections.ts and services/render.ts are reused
    // unchanged.
    configJson: text("config_json").notNull().default("{}"),
    label: text("label"),

    // Presentation only. These are on the node row precisely BECAUSE they are
    // the one part of the graph the engine never reads.
    canvasX: integer("canvas_x").notNull().default(0),
    canvasY: integer("canvas_y").notNull().default(0),

    // Per-send-node risk verdict, recorded at publish (content is fixed, sends
    // are open-ended, so reviewing per recipient would be meaningless). A
    // `high` verdict blocks publish with the same fix-it guidance the campaign
    // page shows; without this, automations become the obvious way to route
    // around review entirely.
    riskLevel: text("risk_level"),
    riskSummary: text("risk_summary"),
    riskGuidanceJson: text("risk_guidance_json"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_automation_nodes_version_key").on(t.automationVersionId, t.key),
    index("idx_automation_nodes_account").on(t.accountId),
  ],
).enableRLS();

// Edges reference node KEYS, not row ids, so publishing a version is a verbatim
// copy of both tables with only the version id changed.
export const automationEdges = pgTable(
  "automation_edges",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    automationVersionId: text("automation_version_id").notNull(),
    fromNodeKey: text("from_node_key").notNull(),
    port: text("port").notNull(),
    toNodeKey: text("to_node_key").notNull(),
    createdAt: tstz("created_at").notNull(),
  },
  (t) => [
    // A port has exactly one destination. This is the single-cursor invariant
    // expressed in the database: two edges out of one port would mean splitting
    // the token, and there is no join semantics to split it back.
    uniqueIndex("uq_automation_edges_version_from_port").on(
      t.automationVersionId,
      t.fromNodeKey,
      t.port,
    ),
    index("idx_automation_edges_version").on(t.automationVersionId),
  ],
).enableRLS();

// `active` covers both "running now" and "sleeping on a wait" — the two are the
// same row to the dispatcher, which claims on next_run_at alone. `sending` is
// the state that keeps the tick's hands off an enrollment whose send batch is
// in flight; without it the next tick 60 seconds later would re-dispatch the
// same node. lockedAt drives the stuck-lock sweep that recovers a crashed one.
export const AUTOMATION_ENROLLMENT_STATUSES = [
  "active",
  "sending",
  "completed",
  "exited",
  "failed",
] as const;
export type AutomationEnrollmentStatus = (typeof AUTOMATION_ENROLLMENT_STATUSES)[number];

// Why an enrollment stopped early. `loop_guard` is the backstop that protects
// the recipient (independent of any rate limit); `exit_filter` is the global
// "stop the whole automation when they match X".
export const AUTOMATION_EXIT_REASONS = [
  "unsubscribed",
  "suppressed",
  "not_subscribed",
  "exit_filter",
  "loop_guard",
  "automation_archived",
  "version_retired",
  "manual",
] as const;
export type AutomationExitReason = (typeof AUTOMATION_EXIT_REASONS)[number];

export const automationEnrollments = pgTable(
  "automation_enrollments",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    automationId: text("automation_id").notNull(),
    // Pinned at enrollment: this run executes the graph as it was when the
    // subscriber entered, even after three more publishes.
    automationVersionId: text("automation_version_id").notNull(),
    subscriberId: text("subscriber_id").notNull(),

    status: text("status")
      .$type<AutomationEnrollmentStatus>()
      .notNull()
      .default("active"),

    // Snapshotted from automations.reentry so the partial unique indexes below
    // can reference it: a partial index predicate may only use columns of the
    // table it indexes, so the mode has to live on this row.
    reentryMode: text("reentry_mode")
      .$type<AutomationReentryMode>()
      .notNull()
      .default("once"),

    // The cursor: the stable key of the node this enrollment is sitting on, and
    // when it is next due. Together they are the entire scheduler.
    currentNodeKey: text("current_node_key"),
    nextRunAt: tstz("next_run_at"),
    // Stamped when a send batch claims the enrollment (status `sending`).
    lockedAt: tstz("locked_at"),

    // Loop guards, per enrollment. Exceeding either exits with `loop_guard`.
    visitCount: integer("visit_count").notNull().default(0),
    sendCount: integer("send_count").notNull().default(0),

    // Snapshot of the automation's sandbox flag, for the same reason campaigns
    // stamp it: how this run is metered and targeted must not change mid-flight.
    sandbox: boolean("sandbox").notNull().default(false),

    // Why the enrollment is not advancing right now (monthly limit reached,
    // account past due). Surfaced in the UI as "held", never as a failure: a
    // late welcome email is recoverable, a silently dropped one is not.
    holdReason: text("hold_reason"),
    heldSince: tstz("held_since"),

    enteredAt: tstz("entered_at").notNull(),
    completedAt: tstz("completed_at"),
    exitedAt: tstz("exited_at"),
    exitReason: text("exit_reason").$type<AutomationExitReason>(),
    lastError: text("last_error"),

    createdAt: tstz("created_at").notNull(),
    updatedAt: tstz("updated_at").notNull(),
  },
  (t) => [
    // The hot path: "what is due?", claimed round-robin by account so one org
    // importing 50,000 contacts cannot starve every other tenant's welcome
    // emails behind it. Partial so the index only ever holds live enrollments,
    // not the completed ones that accumulate forever.
    index("idx_automation_enrollments_due")
      .on(t.accountId, t.nextRunAt)
      .where(sql`status = 'active'`),
    // Which accounts have work, for the dispatcher's round-robin pass.
    index("idx_automation_enrollments_next_run")
      .on(t.nextRunAt)
      .where(sql`status = 'active'`),
    // The stuck-lock sweep: enrollments whose send batch died mid-flight.
    index("idx_automation_enrollments_locked")
      .on(t.lockedAt)
      .where(sql`status = 'sending'`),
    // Canvas badges ("how many people are sitting on this node right now") and
    // the automation detail page's counts.
    index("idx_automation_enrollments_automation_status").on(t.automationId, t.status),
    index("idx_automation_enrollments_subscriber").on(t.subscriberId),
    // Re-entry, enforced by the database rather than by a check-then-insert
    // race. `once`: one enrollment per person, ever. `once_at_a_time`: one LIVE
    // enrollment per person, so they may go through again after finishing.
    // `always` gets no index (API-driven events like "trial ending" legitimately
    // recur, possibly concurrently).
    uniqueIndex("uq_automation_enrollments_once")
      .on(t.automationId, t.subscriberId)
      .where(sql`reentry_mode = 'once'`),
    uniqueIndex("uq_automation_enrollments_one_at_a_time")
      .on(t.automationId, t.subscriberId)
      .where(sql`reentry_mode = 'once_at_a_time' and status in ('active', 'sending')`),
  ],
).enableRLS();

export type Account = typeof accounts.$inferSelect;
export type AccountUser = typeof accountUsers.$inferSelect;
export type SendingDomain = typeof sendingDomains.$inferSelect;
export type Sender = typeof senders.$inferSelect;
export type DnsIntegration = typeof dnsIntegrations.$inferSelect;
export type Audience = typeof audiences.$inferSelect;
export type AudienceField = typeof audienceFields.$inferSelect;
export type Segment = typeof segments.$inferSelect;
export type Topic = typeof topics.$inferSelect;
export type TopicSubscription = typeof topicSubscriptions.$inferSelect;
export type Subscriber = typeof subscribers.$inferSelect;
export type Form = typeof forms.$inferSelect;
export type Import = typeof imports.$inferSelect;
export type Campaign = typeof campaigns.$inferSelect;
export type CampaignRecipient = typeof campaignRecipients.$inferSelect;
export type EmailEvent = typeof emailEvents.$inferSelect;
export type TransactionalEmail = typeof transactionalEmails.$inferSelect;
export type TransactionalEmailRecipient = typeof transactionalEmailRecipients.$inferSelect;
export type SuppressionEntry = typeof suppressionEntries.$inferSelect;
export type RiskReview = typeof riskReviews.$inferSelect;
export type ContentReview = typeof contentReviews.$inferSelect;
export type BlockedDomain = typeof blockedDomains.$inferSelect;
export type PaymentCard = typeof paymentCards.$inferSelect;
export type JobLog = typeof jobLogs.$inferSelect;
export type ApiKey = typeof apiKeys.$inferSelect;
export type IdempotencyKey = typeof idempotencyKeys.$inferSelect;
export type WebhookEndpoint = typeof webhookEndpoints.$inferSelect;
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type Automation = typeof automations.$inferSelect;
export type AutomationVersion = typeof automationVersions.$inferSelect;
export type AutomationNode = typeof automationNodes.$inferSelect;
export type AutomationEdge = typeof automationEdges.$inferSelect;
export type AutomationEnrollment = typeof automationEnrollments.$inferSelect;
