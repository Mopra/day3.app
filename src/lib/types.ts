// Shapes returned by the API (subset the UI needs). Q3: the integer 0/1 flags
// are now native booleans (sendingEnabled, adminOverrideVerified).
import type { CampaignSection } from "./sections";
import type { CampaignThemeInput } from "./theme";
import type { FormField } from "./form-fields";
import type { FormDesign } from "./form-design";
import type { SegmentFilter } from "./segment-filter";
import type { ApprovalStage } from "./sending-approval";

export type { CampaignSection };
export type { FormField };
export type { FormDesign };
export type { SegmentFilter };

export type Account = {
  id: string;
  name: string;
  plan: string;
  subscriptionStatus: string;
  monthlyEmailLimit: number;
  monthlyEmailSentCount: number;
  currentPeriodEnd: string | null;
  sendingEnabled: boolean;
  riskStatus: string;
  pausedReason: string | null;
  // Manual sending approval: "pending" | "approved" | "declined"
  // (lib/sending-approval.ts). Optional because not every route returns it.
  sendingApprovalStatus?: string;
  companyAddress: string | null;
  // New-account send ramp (services/send-ramp.ts): how much of today's ceiling
  // is spent, and whether an operator has lifted the ceiling entirely.
  dailySentCount: number;
  rampLiftedAt: string | null;
  createdAt: string;
};

export type AccountHealth = {
  attempted: number;
  bounced: number;
  complained: number;
  // Addresses a mailbox provider refused as spam. Reported separately from
  // `bounced` because it is the receivers' judgement of the CONTENT, and it
  // moves first when a sender turns abusive (services/health.ts).
  spamRejected: number;
  bounceRate: number;
  complaintRate: number;
  spamRejectRate: number;
  status: "normal" | "warning" | "paused";
  reason?: string;
};

// Server-computed onboarding/send state (mirrors services/onboarding.ts). Drives
// the dashboard checklist and the actionable send-blocking messages.
export type OnboardingPath = "has_list" | "building_list";

export type OnboardingState = {
  billingActive: boolean;
  hasVerifiedDomain: boolean;
  hasSubscribers: boolean;
  // Subscribers outside the seeded team audience: an audience the user built.
  hasOwnSubscribers: boolean;
  hasCampaign: boolean;
  hasSentCampaign: boolean;
  // A campaign has reached people outside the team: setup is over.
  hasSentRealCampaign: boolean;
  // Day-one state. canSendFirstEmail is "there is a working path to a real email
  // right now, with nothing set up". See services/onboarding.ts.
  hasSharedDomain: boolean;
  teamAudienceId: string | null;
  teamAudienceSize: number;
  canSendFirstEmail: boolean;
  onboardingPath: OnboardingPath | null;
  hasMailingAddress: boolean;
  accountPaused: boolean;
  canSend: boolean;
  sandbox: boolean;
  sendBlockedReason: string | null;
  // Where the account is with the manual sending approval every new workspace
  // goes through before its first real send (lib/sending-approval.ts).
  approvalStage: ApprovalStage;
};

export type SendingDomain = {
  id: string;
  domain: string;
  fromName: string | null;
  fromEmail: string | null;
  verificationStatus: string;
  dkimStatus?: string;
  dnsRecordsJson?: string | null;
  mailFromDomain?: string | null;
  mailFromStatus?: string;
  // Auto-DNS (Cloudflare) bookkeeping the setup guide surfaces: whether we wrote
  // the records for the customer, and the error to show with a manual fallback
  // when that write failed.
  dnsZoneId?: string | null;
  dnsAutoConfigured?: boolean;
  dnsWriteError?: string | null;
  adminOverrideVerified: boolean;
  // Null on a failed domain means our email provider no longer has it on file
  // (the cron sweep clears it), so re-checking cannot help: remove and re-add.
  providerIdentityId?: string | null;
  // Ownership challenge (services/domain-ownership.ts): a token with no
  // verified stamp means the domain cannot verify until its challenge TXT, the
  // first entry in dnsRecordsJson, is published.
  ownershipToken?: string | null;
  ownershipVerifiedAt?: string | null;
  // The Day3-owned shared sandbox domain (services/shared-domain.ts). Only the
  // admin domain list ever sees one: listDomains excludes it from the customer's
  // own domains, and the app surfaces it as a test-address card instead.
  shared?: boolean;
  sharedDisabledAt?: string | null;
  createdAt: string;
  updatedAt?: string;
};

// A saved "From" identity the user picks in the composer. The list endpoint joins
// the sender to its sending domain so the UI can show the domain + verification.
export type Sender = {
  id: string;
  sendingDomainId: string;
  fromName: string;
  fromEmail: string;
  replyTo: string | null;
  isDefault: boolean;
  createdAt: string;
  // Joined from the sending domain (present on list/create responses).
  domain?: string;
  verificationStatus?: string;
  adminOverrideVerified?: boolean;
};

// A DNS record the user must publish to verify a sending domain. Mirrors the
// server shape in services/ses-identity.ts — keep the two in lockstep.
export type DnsRecord = {
  type: "CNAME" | "TXT" | "MX";
  name: string;
  value: string;
  description?: string;
  required: boolean;
  // MX records carry a priority (e.g. 10); omitted for CNAME/TXT.
  priority?: number;
  // Which checklist section the record belongs to. "verify" (DKIM) gates the
  // domain's verified state; "deliverability" (Return-Path MX/SPF + DMARC) is
  // optional polish. Optional + defaulted to "verify" for legacy rows.
  group?: "verify" | "deliverability";
  // One plain-language sentence shown with the record when it needs explaining
  // (the ownership challenge TXT).
  note?: string;
};

// Convenience view of a domain's verification state, derived in lib/domain.ts.
export type DomainState = "verified" | "pending" | "failed";

export type Audience = {
  id: string;
  name: string;
  createdAt: string;
  subscriberCount?: number;
  // The "Your team" audience seeded with the org's members at signup.
  seededTeam?: boolean;
};

// A saved dynamic segment (the Segments tab): a named filter over an audience's
// contacts, evaluated live. `count` is the current number of subscribed contacts
// matching (null when the stored filter failed to parse).
export type SegmentRow = {
  id: string;
  name: string;
  filter: SegmentFilter | null;
  count: number | null;
  createdAt: string;
};

// A subscription topic (the Topics tab). defaultSubscribed picks the model:
// true = opt-out (everyone in unless they leave), false = opt-in. optedOut /
// optedIn count explicit deviations from that default.
export type TopicRow = {
  id: string;
  name: string;
  description: string | null;
  defaultSubscribed: boolean;
  optedOut: number;
  optedIn: number;
  createdAt: string;
};

// A subscriber's effective topic subscription (edit dialog): their explicit
// choice, or the topic's default when they never chose.
export type SubscriberTopic = {
  id: string;
  name: string;
  description: string | null;
  subscribed: boolean;
};

// A custom field in an audience's field registry (the Fields tab). Values live
// on subscribers (attributes bag); this is the catalogue entry: the {{key}}
// merge tag, its human label, an advisory type, and an optional default merge
// value used when a subscriber has no value.
export type AudienceField = {
  id: string;
  key: string;
  label: string;
  type: "text" | "number" | "date";
  fallback: string | null;
  createdAt: string;
};

export type Subscriber = {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  // Custom field values keyed by FormField.key (phone, company, …). Null/absent
  // when the subscriber carries no custom attributes.
  attributes: Record<string, string> | null;
  status: string;
  source: string | null;
  createdAt: string;
};

export type SignupForm = {
  id: string;
  audienceId: string;
  slug: string;
  name: string;
  status: "active" | "disabled";
  doubleOptIn: boolean;
  collectName: boolean;
  // Ordered custom fields collected in addition to email. See lib/form-fields.ts.
  fields: FormField[];
  headline: string | null;
  description: string | null;
  // Optional text block shown below the form.
  footerText: string | null;
  buttonLabel: string;
  successMessage: string | null;
  redirectUrl: string | null;
  accentColor: string | null;
  // Resolved form design (backgrounds, text colors, roundness, banner image). The
  // detail/list endpoints return this already resolved from the stored JSON.
  design: FormDesign;
  submitCount: number;
  confirmedCount: number;
  createdAt: string;
  updatedAt: string;
  // Only present on the list endpoint.
  audienceName?: string | null;
};

export type FormInstall = {
  hostedUrl: string;
  prettyUrl: string | null;
  iframeSnippet: string;
  htmlSnippet: string;
  inlineSnippet: string;
  popupSnippet: string;
  aiPrompt: string;
};

export type ImportRow = {
  id: string;
  filename: string;
  status: string;
  totalRows: number;
  importedRows: number;
  skippedRows: number;
  // Skip breakdown (sum to skippedRows) — lets the UI explain *why* rows didn't
  // import rather than showing a bare "N skipped".
  invalidRows: number;
  suppressedRows: number;
  duplicateRows: number;
  overCapRows: number;
  // Rows whose `status` column marked them bounced/complained/unconfirmed at the
  // old provider — valid addresses we declined to import as contacts.
  statusSkippedRows: number;
  // Of importedRows, how many came in as `unsubscribed` (opt-outs carried over).
  unsubscribedRows: number;
  // "csv", or the provider id of an "Import from another provider" job.
  source: string;
  error: string | null;
  createdAt: string;
};

export type SuppressionRow = {
  id: string;
  email: string;
  scope: "account" | "global";
  reason: string;
  source: string | null;
  createdAt: string;
};

export type CampaignListItem = {
  id: string;
  name: string;
  subject: string;
  status: string;
  sandbox: boolean;
  riskLevel: string | null;
  scheduledAt: string | null;
  sentAt: string | null;
  createdAt: string;
  audienceName: string | null;
  sentCount: number;
};

export type Campaign = {
  id: string;
  name: string;
  subject: string;
  previewText: string | null;
  audienceId: string;
  // Optional audience narrowing (saved segment) and topic — null = everyone /
  // no topic.
  segmentId: string | null;
  topicId: string | null;
  sendingDomainId: string;
  senderId: string | null;
  fromName: string;
  fromEmail: string;
  replyTo: string | null;
  htmlBody: string;
  // The section builder's structured body (see lib/sections.ts), parsed from the
  // stored JSON by GET /api/campaigns/[id]. Null = legacy/AI-only draft with no
  // sections; the composer then wraps htmlBody as a single section.
  sections: CampaignSection[] | null;
  // The campaign's global theme (see lib/theme.ts), parsed from the stored JSON by
  // GET /api/campaigns/[id]. Null = no saved theme; the composer/render fall back to
  // DEFAULT_THEME.
  theme: CampaignThemeInput | null;
  textBody: string | null;
  footerText: string | null;
  status: string;
  // True when this campaign went out (or will go out) in the free tier's sandbox
  // mode: real delivery, restricted to the org's own members.
  sandbox: boolean;
  riskLevel: string | null;
  riskScore: number | null;
  riskSummary: string | null;
  pausedReason: string | null;
  // Machine-readable pause cause (schema PAUSED_CODES); "reputation" is the
  // campaign's own bounce/complaint pause, which the user resumes.
  pausedCode: string | null;
  scheduledAt: string | null;
  sentAt: string | null;
  createdAt: string;
};

// Why a recipient did not receive the email. `skipped` = suppressed (never
// attempted); `failed` = hard failure on send (bad address / provider error).
export type UndeliverableReason = {
  status: "skipped" | "failed";
  reason: string;
  count: number;
};

export type CampaignStats = {
  total: number;
  pending?: number;
  sending?: number;
  sent?: number;
  delivered?: number;
  bounced?: number;
  complained?: number;
  unsubscribed?: number;
  failed?: number;
  skipped?: number;
  undeliverable?: UndeliverableReason[];
};

// Raw per-campaign send counts powering the Metrics page. Each field is an
// independent count (an email can be delivered AND complained), so they don't
// sum to `recipients`. Rates are derived from these client-side.
//   recipients  — rows generated for the campaign (the send list)
//   sent        — handed to the provider (sent_at set; includes later outcomes)
//   delivered   — confirmed delivered by the provider
//   opened      — recorded at least one open (pixel load or a click)
//   clicked     — clicked at least one tracked link
//   bounced     — hard-bounced
//   complained  — marked as spam
//   unsubscribed— unsubscribed via this campaign
//   failed      — send-time hard failure (bad address / provider error)
//   skipped     — suppressed before sending
export type CampaignMetricCounts = {
  recipients: number;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  unsubscribed: number;
  failed: number;
  skipped: number;
};

export type CampaignMetricsRow = {
  campaignId: string;
  name: string;
  status: string;
  // A sandbox (free-tier) send: real numbers, but from a send that only reached
  // the org's own team. Counted in the totals, labelled in the table.
  sandbox: boolean;
  sentAt: string | null;
  counts: CampaignMetricCounts;
};

// The same aggregate for one automation. Automation sends share the recipient
// ledger with campaigns, so they share the count shape too; what differs is that
// an automation has no single send date — it sends continuously, so `lastSentAt`
// is the most recent send it made.
export type AutomationMetricsRow = {
  automationId: string;
  name: string;
  status: string;
  sandbox: boolean;
  lastSentAt: string | null;
  counts: CampaignMetricCounts;
};

// Transactional (API) send counts. A different shape from CampaignMetricCounts
// on purpose: API mail carries no tracking pixel, no tracked links and no
// unsubscribe, so opens/clicks/unsubscribes do not exist here and must not be
// faked as zeroes in a shared type. What it has instead is `failed`/`suppressed`
// — mail that never left, which for an integration is the number that matters —
// and two units, because one API call can address several people.
//
// Every count is in ADDRESSES (the unit the bandwidth meter and SES both use)
// except `messages`, which is the API-call count.
export type TransactionalMetricCounts = {
  messages: number;
  emails: number;
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  failed: number;
  suppressed: number;
  queued: number;
};

export type TransactionalSenderRow = {
  fromEmail: string;
  lastSentAt: string | null;
  counts: TransactionalMetricCounts;
};

export type TransactionalMetrics = {
  totals: TransactionalMetricCounts;
  senders: TransactionalSenderRow[];
};

// What the Metrics page shows in its Reputation card. This is deliberately the
// account-wide, windowed number that the auto-pause itself computes
// (services/health.ts) rather than anything the page derives: showing a
// lifetime, campaign-only rate next to SES's published thresholds told users
// they were healthy right up to the moment sending stopped. The thresholds ride
// along so the view renders the bars against the real bar, and `bySource` says
// which stream is responsible — the split sums to the totals by construction.
export type ReputationSourceCounts = {
  source: "campaign" | "automation" | "api";
  attempted: number;
  bounced: number;
  complained: number;
};

export type ReputationSummary = {
  windowDays: number;
  attempted: number;
  bounced: number;
  complained: number;
  bounceRate: number;
  complaintRate: number;
  // Separate spam reports behind `complained`. A report on an email sent to
  // several people names all of them, so this can be far lower than
  // `complained`, which counts the recipients named.
  complaintReports: number;
  status: "normal" | "warning" | "paused";
  // The tier each rate reached on its own, as computeAccountHealth judged it.
  // The bars are coloured from these; the view never compares a rate to a
  // threshold itself.
  bounceTier: "normal" | "warning" | "paused";
  complaintTier: "normal" | "warning" | "paused";
  reason: string | null;
  // Campaigns in the window that paused themselves for their own bounce or
  // complaint rate (services/health.ts, enforceCampaignHealth).
  flaggedCampaigns: number;
  bySource: ReputationSourceCounts[];
  thresholds: {
    minAttempted: number;
    bounceWarn: number;
    bouncePause: number;
    // Absolute counts behind each rate; every tier needs both halves.
    minBouncedWarn: number;
    minBounced: number;
    complaintWarn: number;
    complaintPause: number;
    minComplainedWarn: number;
    minComplained: number;
    // Separate spam reports each complaint tier also needs, so one person's
    // report on a multi-recipient email never warns or pauses on its own.
    minComplaintReportsWarn: number;
    minComplaintReports: number;
    flaggedCampaignsForPause: number;
  };
};

// Pre-send warning: recipients in the target audience missing a personalization
// field the campaign uses. `fallback` is what they'll see instead (null = blank).
export type PersonalizationGap = {
  field: "first_name" | "last_name";
  fallback: string | null;
  missing: number;
  total: number;
};

export type Recipient = {
  id: string;
  email: string;
  status: string;
  error: string | null;
  sentAt: string | null;
  updatedAt: string;
};

// Which ledger an Activity row came from: a campaign or automation send
// (campaign_recipients) or an API send (transactional_emails).
export type ActivitySource = "campaign" | "automation" | "api";

// One row on the Activity page: an email the account sent, whichever producer
// sent it, projected onto one shape. `status` is the shared vocabulary
// (services/activity.ts ACTIVITY_STATUSES); `email` is the first recipient and
// `recipientCount` says how many an API message addressed. Campaign rows carry
// the campaign, automation rows the automation, API rows the subject and From.
export type ActivitySend = {
  id: string;
  source: ActivitySource;
  email: string;
  recipientCount: number;
  subject: string | null;
  fromEmail: string | null;
  status: string;
  campaignId: string | null;
  campaignName: string | null;
  automationId: string | null;
  automationName: string | null;
  error: string | null;
  sandbox: boolean;
  providerMessageId: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
  unsubscribedAt: string | null;
};

// One event in a send's timeline (the Activity drawer). `payloadJson` is the
// raw provider payload (SES/SNS message, {error} for send failures, {url} for
// clicks) shown under "Technical details".
export type ActivitySendEvent = {
  id: string;
  eventType: string;
  email: string | null;
  payloadJson: string | null;
  createdAt: string;
};

// A transactional (API-sent) email without its bodies; the Activity drawer's
// detail read carries those (until the retention prune).
export type TransactionalEmailListItem = {
  id: string;
  fromEmail: string;
  fromName: string | null;
  to: string[];
  subject: string;
  status: string;
  error: string | null;
  sandbox: boolean;
  tags: Record<string, string> | null;
  providerMessageId: string | null;
  createdAt: string;
  sentAt: string | null;
  deliveredAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
};

export type TransactionalEmailDetail = TransactionalEmailListItem & {
  replyTo: string | null;
  htmlBody: string | null;
  textBody: string | null;
  headers: Record<string, string> | null;
  bodyPrunedAt: string | null;
};

export type RiskReview = {
  riskLevel: string;
  riskScore: number;
  summary: string;
  recommendedAction: string;
  categoriesJson: string;
  // JSON array of user-facing fix-it steps; null when the review found nothing.
  guidanceJson: string | null;
  createdAt: string;
};

export type AdminReviewRow = {
  campaign: Campaign & { accountId: string };
  accountName: string;
  audienceCount: number;
};
