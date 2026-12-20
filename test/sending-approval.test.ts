import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import {
  accounts,
  apiKeys,
  automationEnrollments,
  campaignRecipients,
  campaigns,
  forms,
  jobLogs,
  notifications,
  subscribers,
  transactionalEmails,
  type Account,
} from "../src/db/schema";
import type { AutomationGraph } from "../src/lib/automation-graph";
import type { SendEmailInput, SendEmailResult } from "../src/email/provider";
import { newId, nowIso } from "../src/lib/ids";
import {
  APPROVAL_USE_CASE_MIN,
  SENDING_NOT_APPROVED_CODE,
  approvalBlocksSend,
  approvalStage,
  canSendToStrangers,
  isSendingApprovalReason,
  normalizeWebsite,
  sendingNotApprovedMessage,
  validateApprovalRequest,
} from "../src/lib/sending-approval";
import { serializeScopes } from "../src/api/v1/scopes";
import { accountHoldReason, advanceEnrollment } from "../src/services/automation-engine";
import { enrollSubscriber } from "../src/services/automation-enroll";
import { checkSendEligibility } from "../src/services/plans";
import { submitFormSignup } from "../src/services/form-signup";
import {
  FakeQueue,
  RecordingProvider,
  asQueue,
  seedAccount,
  seedAudience,
  seedAutomation,
  seedCampaign,
  seedDomain,
  seedMember,
  seedSubscribers,
  testDb,
} from "./helpers";

// Manual sending approval (lib/sending-approval.ts): a new account may not put
// mail in a stranger's inbox until a person has approved it, whatever it pays
// for. These tests walk every send path through BOTH front doors (the session
// routes and the public v1 API), the worker re-checks behind them, the customer
// request, the operator's decision, and the migration that grandfathers the
// accounts that already existed.
//
// The seams replaced: the DB handle, the session's account, the rate limiter,
// the unsubscribe secret, the email provider and the queue. Key auth, the
// gates, the services and the handlers run for real.

let currentDb: Db;
let currentAccount: Account;
let fakeQueue: FakeQueue;
let sends: SendEmailInput[] = [];

vi.mock("../src/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/client")>();
  return { ...actual, getDb: () => currentDb };
});
vi.mock("../src/api/context", () => ({
  requireAccount: async () => ({
    db: currentDb,
    account: currentAccount,
    auth: { userId: "user_test", orgId: "org_test", has: () => true },
  }),
}));
vi.mock("../src/lib/rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/rate-limit")>();
  return {
    ...actual,
    checkRateLimit: async () => ({ allowed: true, retryAfterSeconds: 0, limit: 600, remaining: 599 }),
    enforceRateLimit: async () => {},
  };
});
vi.mock("../src/lib/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/lib/env")>()),
  requireUnsubscribeSecret: () => "x".repeat(32),
}));
vi.mock("../src/email/factory", () => ({
  emailProviderFromEnv: () => ({
    send: async (input: SendEmailInput): Promise<SendEmailResult> => {
      sends.push(input);
      return { provider: "mock", messageId: `m_${sends.length}`, status: "sent" };
    },
  }),
}));
vi.mock("../src/queue/producer", () => ({
  getQueue: () => fakeQueue,
  getRedisConnection: () => {
    throw new Error("no redis in tests");
  },
}));

const { generateApiKey } = await import("../src/api/v1/auth");
const submitRoute = await import("../app/api/campaigns/[id]/submit/route");
const scheduleRoute = await import("../app/api/campaigns/[id]/schedule/route");
const testEmailRoute = await import("../app/api/campaigns/[id]/test-email/route");
const enrollRoute = await import("../app/api/automations/[id]/enrollments/route");
const requestRoute = await import("../app/api/account/sending-approval/route");
const v1SendRoute = await import("../app/api/v1/campaigns/[campaignId]/send/route");
const v1ScheduleRoute = await import("../app/api/v1/campaigns/[campaignId]/schedule/route");
const v1EnrollRoute = await import("../app/api/v1/automations/[automationId]/enroll/route");
const v1EmailsRoute = await import("../app/api/v1/emails/route");
const { sendCampaignBatch } = await import("../src/queue/handlers/send-batch");
const { sendTransactionalEmail } = await import("../src/queue/handlers/send-transactional");
const { sendAutomationNode } = await import("../src/queue/handlers/automation-send");
const { sendFormConfirmation } = await import("../src/queue/handlers/send-form-confirmation");
const { decideSendingApproval, listApprovalQueue, requestSendingApproval } = await import(
  "../src/services/sending-approval"
);

const TEAM = "founder@test.co";
const STRANGER = "stranger@example.com";
const ACTOR = { email: "admin@day3.app", userId: "user_admin" };

const ONE_SEND: AutomationGraph = {
  nodes: [
    { key: "nd_trigger", kind: "trigger", config: {} },
    { key: "nd_send1", kind: "send", config: { subject: "Welcome", htmlBody: "<p>Hello</p>" } },
  ],
  edges: [{ fromKey: "nd_trigger", port: "next", toKey: "nd_send1" }],
};

function sessionReq(url: string, body?: unknown): never {
  return new Request(`http://localhost${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as never;
}

function v1Req(url: string, key: string, body?: unknown): never {
  const req = new Request(`http://localhost${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", authorization: `Bearer ${key}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  Object.defineProperty(req, "nextUrl", { value: new URL(req.url), configurable: true });
  return req as never;
}

const params = (values: Record<string, string>) => ({ params: Promise.resolve(values) }) as never;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function read(res: Response): Promise<{ status: number; body: Record<string, any> }> {
  return { status: res.status, body: (await res.json()) as Record<string, never> };
}

async function seedKey(accountId: string, scopes: string[] = []): Promise<string> {
  const { key, keyHash, keyPrefix } = generateApiKey();
  const now = nowIso();
  await currentDb.insert(apiKeys).values({
    id: newId("key"),
    accountId,
    name: "test",
    keyHash,
    keyPrefix,
    scopes: serializeScopes(scopes as never),
    createdBy: "user_test",
    createdAt: now,
    updatedAt: now,
  });
  return key;
}

async function reload(id: string): Promise<Account> {
  return (await currentDb.query.accounts.findFirst({ where: eq(accounts.id, id) }))!;
}

// A paying account that has NOT been approved: the exact shape of the account
// behind the 2026-12-20 incident. A verified domain, a mailing address, an
// audience with one teammate and one stranger, and nothing else in the way.
async function setup(overrides: Partial<Account> = {}) {
  currentAccount = await seedAccount(currentDb, {
    sendingApprovalStatus: "pending",
    ...overrides,
  });
  await seedMember(currentDb, currentAccount.id, TEAM);
  const domain = await seedDomain(currentDb, currentAccount.id);
  const audience = await seedAudience(currentDb, currentAccount.id);
  const subs = await seedSubscribers(currentDb, currentAccount.id, audience.id, [TEAM, STRANGER]);
  const draft = () =>
    seedCampaign(currentDb, {
      accountId: currentAccount.id,
      audienceId: audience.id,
      sendingDomainId: domain.id,
    });
  return { account: currentAccount, domain, audience, subs, draft };
}

// The free tier's row shape (services/sandbox.ts): sandbox mode, members only.
const FREE = { plan: "free_org", monthlyEmailLimit: 0, sendingEnabled: false } as const;

function batchDeps(provider: RecordingProvider) {
  return {
    db: currentDb,
    jobsQueue: asQueue(fakeQueue),
    emailProvider: provider,
    appUrl: "http://localhost:5173",
    unsubscribeSecret: "test-secret",
  };
}

function automationDeps(provider: RecordingProvider) {
  return {
    db: currentDb,
    queue: asQueue(fakeQueue),
    emailProvider: provider,
    appUrl: "http://localhost:5173",
    unsubscribeSecret: "test-secret",
  };
}

beforeEach(async () => {
  currentDb = await testDb();
  fakeQueue = new FakeQueue();
  sends = [];
});

describe("the rule", () => {
  it("only an explicit approval lets an account mail strangers", () => {
    expect(canSendToStrangers({ sendingApprovalStatus: "approved" })).toBe(true);
    expect(canSendToStrangers({ sendingApprovalStatus: "pending" })).toBe(false);
    expect(canSendToStrangers({ sendingApprovalStatus: "declined" })).toBe(false);
    // An unknown value fails closed.
    expect(canSendToStrangers({ sendingApprovalStatus: "" })).toBe(false);
    expect(canSendToStrangers({ sendingApprovalStatus: "yes" })).toBe(false);
  });

  it("never blocks a sandbox send, always blocks a real one until approved", () => {
    const pending = { sendingApprovalStatus: "pending" };
    expect(approvalBlocksSend(pending, { sandbox: true })).toBe(false);
    expect(approvalBlocksSend(pending, { sandbox: false })).toBe(true);
    expect(approvalBlocksSend({ sendingApprovalStatus: "approved" }, { sandbox: false })).toBe(false);
  });

  it("names the stage the customer is in", () => {
    expect(approvalStage({ sendingApprovalStatus: "pending", approvalRequestedAt: null })).toBe("not_requested");
    expect(approvalStage({ sendingApprovalStatus: "pending", approvalRequestedAt: nowIso() })).toBe("in_review");
    expect(approvalStage({ sendingApprovalStatus: "declined", approvalRequestedAt: nowIso() })).toBe("declined");
    expect(approvalStage({ sendingApprovalStatus: "approved" })).toBe("approved");
  });

  it("words every refusal so the composer never mistakes it for another blocker", () => {
    // campaign-actions.tsx picks a fix link by scanning for these words.
    const trap = /subscription|limit|plan|payment|billing|address|settings|domain|subscriber|audience|recipient/i;
    for (const account of [
      { sendingApprovalStatus: "pending", approvalRequestedAt: null },
      { sendingApprovalStatus: "pending", approvalRequestedAt: nowIso() },
      { sendingApprovalStatus: "declined", approvalRequestedAt: nowIso() },
    ]) {
      const message = sendingNotApprovedMessage(account);
      expect(isSendingApprovalReason(message)).toBe(true);
      expect(message).not.toMatch(trap);
      // House style: no dashes as punctuation.
      expect(message).not.toMatch(/[\u2013\u2014]|--/);
    }
    expect(isSendingApprovalReason("Verify a sending domain before you can send.")).toBe(false);
  });

  it("validates the request form the same way on both sides", () => {
    const good = {
      useCase: "A monthly product newsletter for people who use our app.",
      contactSource: "They sign up on our website.",
      website: "acme.com",
    };
    const ok = validateApprovalRequest(good);
    expect(ok.ok && ok.value.website).toBe("https://acme.com");

    const short = validateApprovalRequest({ ...good, useCase: "x".repeat(APPROVAL_USE_CASE_MIN - 1) });
    expect(short.ok).toBe(false);
    expect(!short.ok && short.errors.useCase).toBeTruthy();

    expect(validateApprovalRequest({ ...good, contactSource: "" }).ok).toBe(false);
    // The website is optional, but a filled one has to be a website.
    expect(validateApprovalRequest({ ...good, website: "" }).ok).toBe(true);
    expect(validateApprovalRequest({ ...good, website: "not a site" }).ok).toBe(false);
    expect(normalizeWebsite("  https://www.acme.com/  ")).toBe("https://www.acme.com");
    expect(normalizeWebsite("https://user:pw@acme.com")).toBeUndefined();
  });
});

describe("checkSendEligibility", () => {
  it("refuses a paid account that has not been approved, with the machine code", async () => {
    const { account } = await setup();
    const result = checkSendEligibility(account);
    expect(result.allowed).toBe(false);
    expect(!result.allowed && result.code).toBe(SENDING_NOT_APPROVED_CODE);
  });

  it("refuses a declined account", async () => {
    const { account } = await setup({ sendingApprovalStatus: "declined" });
    const result = checkSendEligibility(account);
    expect(!result.allowed && result.code).toBe(SENDING_NOT_APPROVED_CODE);
  });

  it("lets an approved account through", async () => {
    const { account } = await setup({ sendingApprovalStatus: "approved" });
    expect(checkSendEligibility(account)).toEqual({ allowed: true, sandbox: false });
  });

  it("keeps the sandbox open for an unapproved free account", async () => {
    const { account } = await setup(FREE);
    expect(checkSendEligibility(account)).toEqual({ allowed: true, sandbox: true });
  });

  it("still reports a risk pause first: the pause is the stronger block", async () => {
    const { account } = await setup({ riskStatus: "paused", pausedReason: "spam" });
    const result = checkSendEligibility(account);
    expect(!result.allowed && result.code).toBeUndefined();
    expect(!result.allowed && result.reason).toContain("paused");
  });
});

describe("campaigns: submit and schedule", () => {
  it("the session door refuses a pending account and leaves the campaign a draft", async () => {
    const { draft } = await setup();
    const campaign = await draft();

    const submit = await read(
      await submitRoute.POST(sessionReq(`/api/campaigns/${campaign.id}/submit`), params({ id: campaign.id })),
    );
    expect(submit.status).toBe(403);
    expect(submit.body.code).toBe(SENDING_NOT_APPROVED_CODE);

    const schedule = await read(
      await scheduleRoute.POST(
        sessionReq(`/api/campaigns/${campaign.id}/schedule`, {
          scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        params({ id: campaign.id }),
      ),
    );
    expect(schedule.status).toBe(403);
    expect(schedule.body.code).toBe(SENDING_NOT_APPROVED_CODE);

    const row = await currentDb.query.campaigns.findFirst({ where: eq(campaigns.id, campaign.id) });
    expect(row?.status).toBe("draft");
    expect(fakeQueue.messages).toHaveLength(0);
  });

  it("the v1 door refuses the same account with sending_not_approved and points at the app", async () => {
    const { account, draft } = await setup();
    const key = await seedKey(account.id, ["campaigns:send"]);
    const campaign = await draft();

    const send = await read(
      await v1SendRoute.POST(
        v1Req(`/api/v1/campaigns/${campaign.id}/send`, key),
        params({ campaignId: campaign.id }),
      ),
    );
    expect(send.status).toBe(403);
    expect(send.body.error.code).toBe("sending_not_approved");
    expect(send.body.error.message).toContain("/approval");

    const schedule = await read(
      await v1ScheduleRoute.POST(
        v1Req(`/api/v1/campaigns/${campaign.id}/schedule`, key, {
          send_at: new Date(Date.now() + 3_600_000).toISOString(),
        }),
        params({ campaignId: campaign.id }),
      ),
    );
    expect(schedule.status).toBe(403);
    expect(schedule.body.error.code).toBe("sending_not_approved");
    expect(fakeQueue.messages).toHaveLength(0);
  });

  it("both doors accept the campaign once the account is approved", async () => {
    const { account, draft } = await setup();
    await decideSendingApproval(currentDb, account.id, "approved", ACTOR);
    currentAccount = await reload(account.id);
    const key = await seedKey(account.id, ["campaigns:send"]);

    const viaSession = await draft();
    const session = await submitRoute.POST(
      sessionReq(`/api/campaigns/${viaSession.id}/submit`),
      params({ id: viaSession.id }),
    );
    expect(session.status).toBe(200);

    const viaApi = await draft();
    const api = await v1SendRoute.POST(
      v1Req(`/api/v1/campaigns/${viaApi.id}/send`, key),
      params({ campaignId: viaApi.id }),
    );
    expect(api.status).toBe(200);
    expect(fakeQueue.messages.filter((m) => m.type === "review_campaign")).toHaveLength(2);
  });

  it("a pending free account still submits a sandbox campaign", async () => {
    const { draft } = await setup(FREE);
    const campaign = await draft();
    const res = await submitRoute.POST(
      sessionReq(`/api/campaigns/${campaign.id}/submit`),
      params({ id: campaign.id }),
    );
    expect(res.status).toBe(200);
    const row = await currentDb.query.campaigns.findFirst({ where: eq(campaigns.id, campaign.id) });
    expect(row?.status).toBe("pending_review");
    expect(row?.sandbox).toBe(true);
  });
});

describe("test sends", () => {
  it("reach the team but not a stranger while the account is unapproved", async () => {
    const { draft } = await setup();
    const campaign = await draft();
    const call = (to: string[]) =>
      testEmailRoute.POST(
        sessionReq(`/api/campaigns/${campaign.id}/test-email`, { toEmails: to }),
        params({ id: campaign.id }),
      );

    const refused = await read(await call([TEAM, STRANGER]));
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe(SENDING_NOT_APPROVED_CODE);
    expect(refused.body.error).toContain(STRANGER);
    expect(sends).toHaveLength(0);

    expect((await call([TEAM])).status).toBe(200);
    expect(sends.map((s) => s.toEmail)).toEqual([TEAM]);
  });

  it("reach anyone once approved", async () => {
    const { draft } = await setup({ sendingApprovalStatus: "approved" });
    const campaign = await draft();
    const res = await testEmailRoute.POST(
      sessionReq(`/api/campaigns/${campaign.id}/test-email`, { toEmails: [STRANGER] }),
      params({ id: campaign.id }),
    );
    expect(res.status).toBe(200);
    expect(sends.map((s) => s.toEmail)).toEqual([STRANGER]);
  });
});

describe("transactional: POST /v1/emails", () => {
  const body = (to: string) => ({
    from: "Test Co <notify@updates.test.co>",
    to: [to],
    subject: "Reset your password",
    html: "<p>Click here</p>",
  });

  it("refuses a pending paid account before anything is stored or reserved", async () => {
    const { account } = await setup();
    const key = await seedKey(account.id);
    const res = await read(await v1EmailsRoute.POST(v1Req("/api/v1/emails", key, body(STRANGER)), undefined as never));
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("sending_not_approved");
    expect(res.body.error.message).toContain("/approval");
    expect(await currentDb.select().from(transactionalEmails)).toHaveLength(0);
    expect((await reload(account.id)).monthlyEmailSentCount).toBe(0);
    expect(fakeQueue.messages).toHaveLength(0);
  });

  it("refuses a declined account the same way", async () => {
    const { account } = await setup({ sendingApprovalStatus: "declined" });
    const key = await seedKey(account.id);
    const res = await read(await v1EmailsRoute.POST(v1Req("/api/v1/emails", key, body(STRANGER)), undefined as never));
    expect(res.body.error.code).toBe("sending_not_approved");
  });

  it("accepts an approved account", async () => {
    const { account } = await setup({ sendingApprovalStatus: "approved" });
    const key = await seedKey(account.id);
    const res = await v1EmailsRoute.POST(v1Req("/api/v1/emails", key, body(STRANGER)), undefined as never);
    expect(res.status).toBe(200);
  });

  it("keeps the sandbox open: a pending free account still mails its own team", async () => {
    const { account } = await setup(FREE);
    const key = await seedKey(account.id);
    const res = await read(await v1EmailsRoute.POST(v1Req("/api/v1/emails", key, body(TEAM)), undefined as never));
    expect(res.status).toBe(200);
    expect(res.body.sandbox).toBe(true);
  });
});

describe("automations", () => {
  it("holds a real send for an unapproved account and names the reason", async () => {
    const { account } = await setup();
    expect(accountHoldReason(account, false)).toBe(SENDING_NOT_APPROVED_CODE);
    // A sandbox enrollment only reaches the org's own members.
    expect(accountHoldReason(account, true)).toBeNull();
    expect(accountHoldReason({ ...account, sendingApprovalStatus: "approved" }, false)).toBeNull();
  });

  it("both enroll doors refuse a pending account", async () => {
    const { account, audience } = await setup();
    const key = await seedKey(account.id, ["automations:enroll"]);
    const { automation } = await seedAutomation(currentDb, {
      accountId: account.id,
      audienceId: audience.id,
      graph: ONE_SEND,
    });

    const session = await read(
      await enrollRoute.POST(
        sessionReq(`/api/automations/${automation.id}/enrollments`, { email: STRANGER }),
        params({ id: automation.id }),
      ),
    );
    expect(session.status).toBe(403);
    expect(session.body.code).toBe(SENDING_NOT_APPROVED_CODE);

    const api = await read(
      await v1EnrollRoute.POST(
        v1Req(`/api/v1/automations/${automation.id}/enroll`, key, {
          email: "new-person@example.com",
          attributes: { first_name: "New" },
        }),
        params({ automationId: automation.id }),
      ),
    );
    expect(api.status).toBe(403);
    expect(api.body.error.code).toBe("sending_not_approved");
    // Refused before the contact write: enrolling must not grow the list.
    const created = await currentDb.query.subscribers.findFirst({
      where: eq(subscribers.email, "new-person@example.com"),
    });
    expect(created).toBeUndefined();
  });

  it("both enroll doors accept an approved account", async () => {
    const { account, audience } = await setup({ sendingApprovalStatus: "approved" });
    const key = await seedKey(account.id, ["automations:enroll"]);
    const { automation } = await seedAutomation(currentDb, {
      accountId: account.id,
      audienceId: audience.id,
      graph: ONE_SEND,
    });
    const session = await read(
      await enrollRoute.POST(
        sessionReq(`/api/automations/${automation.id}/enrollments`, { email: STRANGER }),
        params({ id: automation.id }),
      ),
    );
    expect(session.body.outcome).toBe("enrolled");
    const api = await v1EnrollRoute.POST(
      v1Req(`/api/v1/automations/${automation.id}/enroll`, key, { email: TEAM }),
      params({ automationId: automation.id }),
    );
    expect(api.status).toBe(200);
  });

  it("a sandbox automation still enrolls a teammate while the account is pending", async () => {
    const { audience } = await setup(FREE);
    const { automation } = await seedAutomation(currentDb, {
      accountId: currentAccount.id,
      audienceId: audience.id,
      graph: ONE_SEND,
      sandbox: true,
    });
    const res = await read(
      await enrollRoute.POST(
        sessionReq(`/api/automations/${automation.id}/enrollments`, { email: TEAM }),
        params({ id: automation.id }),
      ),
    );
    expect(res.body.outcome).toBe("enrolled");
  });

  it("the send handler re-checks: an enrollment queued before a decline is held, then sends once approved", async () => {
    const { account, audience, domain, subs } = await setup({ sendingApprovalStatus: "approved" });
    const { automation } = await seedAutomation(currentDb, {
      accountId: account.id,
      audienceId: audience.id,
      graph: ONE_SEND,
      sendingDomainId: domain.id,
      fromEmail: "news@updates.test.co",
      fromName: "Test Co",
    });
    const stranger = subs.find((s) => s.email === STRANGER)!;
    const provider = new RecordingProvider();
    const enrolled = await enrollSubscriber(currentDb, null, {
      automation,
      subscriberId: stranger.id,
      source: "manual",
    });
    await advanceEnrollment(currentDb, { queue: asQueue(fakeQueue) }, enrolled.enrollmentId!);

    // The operator declines while the send job is still in the queue.
    await decideSendingApproval(currentDb, account.id, "declined", ACTOR);
    await sendAutomationNode(
      { enrollmentId: enrolled.enrollmentId!, accountId: account.id },
      automationDeps(provider),
    );
    expect(provider.sent).toHaveLength(0);
    const held = await currentDb.query.automationEnrollments.findFirst({
      where: eq(automationEnrollments.id, enrolled.enrollmentId!),
    });
    expect(held?.holdReason).toBe(SENDING_NOT_APPROVED_CODE);

    // Approved again: the same enrollment goes out on its next pass.
    await decideSendingApproval(currentDb, account.id, "approved", ACTOR);
    await currentDb
      .update(automationEnrollments)
      .set({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })
      .where(eq(automationEnrollments.id, enrolled.enrollmentId!));
    await advanceEnrollment(currentDb, { queue: asQueue(fakeQueue) }, enrolled.enrollmentId!);
    await sendAutomationNode(
      { enrollmentId: enrolled.enrollmentId!, accountId: account.id },
      automationDeps(provider),
    );
    expect(provider.sent.map((s) => s.toEmail)).toEqual([STRANGER]);
  });
});

describe("signup form confirmations", () => {
  async function pendingSignup(account: Account, email: string) {
    const audience = await seedAudience(currentDb, account.id);
    const now = nowIso();
    const formId = newId("frm");
    await currentDb.insert(forms).values({
      id: formId,
      accountId: account.id,
      audienceId: audience.id,
      slug: `form-${formId.slice(-6)}`,
      name: "Website signup",
      status: "active",
      doubleOptIn: true,
      buttonLabel: "Subscribe",
      collectName: false,
      createdAt: now,
      updatedAt: now,
    });
    const form = (await currentDb.query.forms.findFirst({ where: eq(forms.id, formId) }))!;
    const result = await submitFormSignup(currentDb, new FakeQueue(), { form, email });
    return result.subscriberId!;
  }
  const confirm = (account: Account, subscriberId: string, provider: RecordingProvider) =>
    sendFormConfirmation(
      { subscriberId, accountId: account.id },
      { db: currentDb, emailProvider: provider, confirmSecret: "test-secret-at-least-16-chars-long" },
    );

  it("are not sent to a stranger for an unapproved account, on any plan, and the owner is told", async () => {
    for (const plan of [{}, FREE]) {
      currentDb = await testDb();
      const { account } = await setup(plan);
      const provider = new RecordingProvider();
      const subscriberId = await pendingSignup(account, "visitor@example.com");
      await confirm(account, subscriberId, provider);

      expect(provider.sent).toHaveLength(0);
      // Nothing was reserved, and the signup is kept for when the account is approved.
      expect((await reload(account.id)).monthlyEmailSentCount).toBe(0);
      const sub = await currentDb.query.subscribers.findFirst({ where: eq(subscribers.id, subscriberId) });
      expect(sub?.status).toBe("pending");
      const notes = await currentDb
        .select()
        .from(notifications)
        .where(eq(notifications.accountId, account.id));
      expect(notes.map((n) => n.kind)).toEqual(["form_confirmation_blocked"]);
      expect(notes[0].ctaHref).toBe("/approval");
    }
  });

  it("still reach the org's own members, so the form can be tried", async () => {
    const { account } = await setup();
    const provider = new RecordingProvider();
    await confirm(account, await pendingSignup(account, TEAM), provider);
    expect(provider.sent.map((s) => s.toEmail)).toEqual([TEAM]);
  });

  it("are sent to anyone once approved", async () => {
    const { account } = await setup({ sendingApprovalStatus: "approved" });
    const provider = new RecordingProvider();
    await confirm(account, await pendingSignup(account, "visitor@example.com"), provider);
    expect(provider.sent.map((s) => s.toEmail)).toEqual(["visitor@example.com"]);
  });
});

describe("worker re-checks", () => {
  it("send-batch pauses a queued campaign instead of sending when the account is not approved", async () => {
    const { account, draft, audience } = await setup();
    const campaign = await draft();
    await currentDb.update(campaigns).set({ status: "sending" }).where(eq(campaigns.id, campaign.id));
    const now = nowIso();
    await currentDb.insert(campaignRecipients).values({
      id: newId("rcp"),
      accountId: account.id,
      campaignId: campaign.id,
      subscriberId: (await currentDb.query.subscribers.findFirst({
        where: and(eq(subscribers.audienceId, audience.id), eq(subscribers.email, STRANGER)),
      }))!.id,
      email: STRANGER,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });

    const provider = new RecordingProvider();
    await sendCampaignBatch(
      { campaignId: campaign.id, accountId: account.id, batchSize: 50 },
      batchDeps(provider),
    );
    expect(provider.sent).toHaveLength(0);
    const row = await currentDb.query.campaigns.findFirst({ where: eq(campaigns.id, campaign.id) });
    expect(row?.status).toBe("paused");
    expect(isSendingApprovalReason(row?.pausedReason)).toBe(true);
    expect((await reload(account.id)).monthlyEmailSentCount).toBe(0);
  });

  it("send-batch still sends a sandbox campaign for a pending free account", async () => {
    const { account, draft, audience } = await setup(FREE);
    const campaign = await draft();
    await currentDb
      .update(campaigns)
      .set({ status: "sending", sandbox: true })
      .where(eq(campaigns.id, campaign.id));
    const now = nowIso();
    await currentDb.insert(campaignRecipients).values({
      id: newId("rcp"),
      accountId: account.id,
      campaignId: campaign.id,
      subscriberId: (await currentDb.query.subscribers.findFirst({
        where: and(eq(subscribers.audienceId, audience.id), eq(subscribers.email, TEAM)),
      }))!.id,
      email: TEAM,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    });
    const provider = new RecordingProvider();
    await sendCampaignBatch(
      { campaignId: campaign.id, accountId: account.id, batchSize: 50 },
      batchDeps(provider),
    );
    expect(provider.sent.map((s) => s.toEmail)).toEqual([TEAM]);
  });

  async function queuedEmail(account: Account, sandbox: boolean): Promise<string> {
    const id = newId("eml");
    const now = nowIso();
    await currentDb.insert(transactionalEmails).values({
      id,
      accountId: account.id,
      fromEmail: "notify@updates.test.co",
      to: [sandbox ? TEAM : STRANGER],
      subject: "Reset your password",
      htmlBody: "<p>Click here</p>",
      status: "queued",
      sandbox,
      createdAt: now,
      updatedAt: now,
    });
    return id;
  }

  it("send-transactional fails a queued email for an unapproved account without sending it", async () => {
    const { account } = await setup();
    const id = await queuedEmail(account, false);
    const provider = new RecordingProvider();
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });
    expect(provider.sent).toHaveLength(0);
    const row = await currentDb.query.transactionalEmails.findFirst({
      where: eq(transactionalEmails.id, id),
    });
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("not approved");
  });

  it("send-transactional sends the same email once the account is approved", async () => {
    const { account } = await setup({ sendingApprovalStatus: "approved" });
    const id = await queuedEmail(account, false);
    const provider = new RecordingProvider();
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });
    expect(provider.sent).toHaveLength(1);
  });

  it("send-transactional still sends a sandbox row for a pending account", async () => {
    const { account } = await setup(FREE);
    const id = await queuedEmail(account, true);
    const provider = new RecordingProvider();
    await sendTransactionalEmail({ emailId: id, accountId: account.id }, { db: currentDb, emailProvider: provider });
    expect(provider.sent).toHaveLength(1);
  });
});

describe("the customer's request", () => {
  const answers = {
    useCase: "A monthly product newsletter for people who use our scheduling app.",
    contactSource: "They sign up on our website and tick the newsletter box.",
    website: "acme.com",
  };

  it("stores the answers and the time, and tells the operator", async () => {
    const { account } = await setup();
    const res = await requestRoute.POST(sessionReq("/api/account/sending-approval", answers), undefined as never);
    expect(res.status).toBe(200);

    const saved = await reload(account.id);
    expect(saved.sendingApprovalStatus).toBe("pending");
    expect(saved.approvalUseCase).toBe(answers.useCase);
    expect(saved.approvalContactSource).toBe(answers.contactSource);
    expect(saved.approvalWebsite).toBe("https://acme.com");
    expect(saved.approvalRequestedAt).toBeTruthy();
    expect(approvalStage(saved)).toBe("in_review");

    // One mail to the operator's inbox, replying to the workspace owner.
    expect(sends).toHaveLength(1);
    expect(sends[0].toEmail).toBe("connect@day3.app");
    expect(sends[0].replyTo).toBe(TEAM);
    expect(sends[0].subject).toContain(account.name);
    expect(sends[0].text).toContain(answers.useCase);
    expect(sends[0].text).toContain("/admin/approvals");

    // Filing a request approves nothing.
    expect(checkSendEligibility(saved).allowed).toBe(false);
  });

  it("rejects answers that are too thin", async () => {
    await setup();
    const res = await read(
      await requestRoute.POST(
        sessionReq("/api/account/sending-approval", { ...answers, useCase: "newsletter" }),
        undefined as never,
      ),
    );
    expect(res.status).toBe(400);
    expect(sends).toHaveLength(0);
  });

  it("can be rewritten while it waits, but not once it is decided", async () => {
    const { account } = await setup();
    await requestSendingApproval(currentDb, account, { ...answers, website: null });
    await requestSendingApproval(currentDb, await reload(account.id), {
      ...answers,
      useCase: `${answers.useCase} Also receipts.`,
      website: null,
    });
    expect((await reload(account.id)).approvalUseCase).toContain("Also receipts.");
    expect(sends[1].subject).toContain("Updated");

    await decideSendingApproval(currentDb, account.id, "declined", ACTOR);
    await expect(
      requestSendingApproval(currentDb, await reload(account.id), { ...answers, website: null }),
    ).rejects.toMatchObject({ status: 409 });
    // The decision stands: a new request cannot reopen a declined account.
    expect((await reload(account.id)).sendingApprovalStatus).toBe("declined");
  });

  it("does not fail the submit when the operator mail cannot be sent", async () => {
    const { account } = await setup();
    const broken = {
      send: async (): Promise<SendEmailResult> => {
        throw new Error("ses down");
      },
    };
    await expect(
      requestSendingApproval(currentDb, account, { ...answers, website: null }, { emailProvider: broken }),
    ).resolves.toBeUndefined();
    expect((await reload(account.id)).approvalRequestedAt).toBeTruthy();
  });
});

describe("the operator's decision", () => {
  it("lists waiting accounts with their answers, plan, signup date and owner", async () => {
    const { account } = await setup({ plan: "5k_plan" });
    await requestSendingApproval(currentDb, account, {
      useCase: "A monthly product newsletter for our customers.",
      contactSource: "Customers who opted in at checkout.",
      website: "https://acme.com",
    });
    // A grandfathered account that never asked is not somebody to look at.
    await seedAccount(currentDb);
    // An unapproved account that has not asked yet is listed, so it can be approved by hand.
    const quiet = await seedAccount(currentDb, { sendingApprovalStatus: "pending" });

    const queue = await listApprovalQueue(currentDb);
    expect(queue.map((r) => r.accountId).sort()).toEqual([account.id, quiet.id].sort());
    const row = queue.find((r) => r.accountId === account.id)!;
    expect(row).toMatchObject({
      stage: "in_review",
      plan: "5k_plan",
      ownerEmail: TEAM,
      useCase: "A monthly product newsletter for our customers.",
      contactSource: "Customers who opted in at checkout.",
      website: "https://acme.com",
      signedUpAt: account.createdAt,
    });
    expect(queue.find((r) => r.accountId === quiet.id)?.stage).toBe("not_requested");
  });

  it("approve opens sending, is audited, and tells the customer in the app and by email", async () => {
    const { account } = await setup();
    await decideSendingApproval(currentDb, account.id, "approved", ACTOR);

    const after = await reload(account.id);
    expect(after.sendingApprovalStatus).toBe("approved");
    expect(after.approvalDecidedAt).toBeTruthy();
    expect(checkSendEligibility(after)).toEqual({ allowed: true, sandbox: false });

    const audit = await currentDb.select().from(jobLogs).where(eq(jobLogs.jobType, "admin_action"));
    expect(audit).toHaveLength(1);
    expect(audit[0].entityId).toBe(account.id);
    expect(audit[0].payloadJson).toContain("account.approve_sending");

    const notes = await currentDb.select().from(notifications).where(eq(notifications.accountId, account.id));
    expect(notes.map((n) => n.kind)).toEqual(["sending_approved"]);
    expect(sends.map((s) => s.toEmail)).toEqual([TEAM]);

    // A second click changes nothing and notifies nobody.
    await decideSendingApproval(currentDb, account.id, "approved", ACTOR);
    expect(await currentDb.select().from(notifications).where(eq(notifications.accountId, account.id))).toHaveLength(1);
    expect(await currentDb.select().from(jobLogs).where(eq(jobLogs.jobType, "admin_action"))).toHaveLength(1);
  });

  it("decline keeps sending closed, is audited, and tells the customer", async () => {
    const { account } = await setup();
    await decideSendingApproval(currentDb, account.id, "declined", ACTOR);

    const after = await reload(account.id);
    expect(after.sendingApprovalStatus).toBe("declined");
    const eligibility = checkSendEligibility(after);
    expect(!eligibility.allowed && eligibility.code).toBe(SENDING_NOT_APPROVED_CODE);

    const audit = await currentDb.select().from(jobLogs).where(eq(jobLogs.jobType, "admin_action"));
    expect(audit[0].payloadJson).toContain("account.decline_sending");
    const notes = await currentDb.select().from(notifications).where(eq(notifications.accountId, account.id));
    expect(notes.map((n) => n.kind)).toEqual(["sending_declined"]);
  });

  it("a decision can be reversed, and an unknown account is a 404", async () => {
    const { account } = await setup();
    await decideSendingApproval(currentDb, account.id, "declined", ACTOR);
    await decideSendingApproval(currentDb, account.id, "approved", ACTOR);
    expect((await reload(account.id)).sendingApprovalStatus).toBe("approved");
    await expect(decideSendingApproval(currentDb, "acc_missing", "approved", ACTOR)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("migration 0046: grandfathering", () => {
  const MIGRATIONS_DIR = path.join(process.cwd(), "migrations");
  const TAG = "0046_sending_approval";

  async function apply(pg: PGlite, file: string): Promise<void> {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    for (const stmt of sql.split("--> statement-breakpoint")) {
      if (stmt.trim()) await pg.exec(stmt.trim());
    }
  }

  it("approves every account that already exists, and leaves new ones pending", async () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const at = files.indexOf(`${TAG}.sql`);
    expect(at).toBeGreaterThan(0);

    const pg = new PGlite();
    for (const file of files.slice(0, at)) await apply(pg, file);

    // The accounts that exist the moment the migration lands: a paying one, a
    // free one, and one paused for risk.
    const insert = (id: string, extra = "") =>
      pg.exec(
        `INSERT INTO accounts (id, clerk_org_id, name, created_at, updated_at${extra ? ", plan, risk_status, sending_enabled" : ""})
         VALUES ('${id}', 'org_${id}', 'Existing', now(), now()${extra})`,
      );
    await insert("acc_free");
    await insert("acc_paid", ", '10k_plan', 'normal', true");
    await insert("acc_paused", ", '10k_plan', 'paused', false");

    await apply(pg, files[at]);

    const before = await pg.query<{ id: string; status: string; decided: string | null; risk: string }>(
      "select id, sending_approval_status as status, approval_decided_at as decided, risk_status as risk from accounts order by id",
    );
    expect(before.rows.map((r) => [r.id, r.status])).toEqual([
      ["acc_free", "approved"],
      ["acc_paid", "approved"],
      ["acc_paused", "approved"],
    ]);
    expect(before.rows.every((r) => r.decided !== null)).toBe(true);
    // The pause is untouched: it is a separate block and still stops the account.
    expect(before.rows.find((r) => r.id === "acc_paused")?.risk).toBe("paused");

    // An account created after the migration starts out pending.
    await pg.exec(
      "INSERT INTO accounts (id, clerk_org_id, name, created_at, updated_at) VALUES ('acc_new', 'org_new', 'New', now(), now())",
    );
    const fresh = await pg.query<{ status: string; decided: string | null }>(
      "select sending_approval_status as status, approval_decided_at as decided from accounts where id = 'acc_new'",
    );
    expect(fresh.rows[0]).toEqual({ status: "pending", decided: null });
  });

  it("a brand new account created by the app is pending and cannot send to strangers", async () => {
    const id = newId("acc");
    const now = nowIso();
    await currentDb.insert(accounts).values({
      id,
      clerkOrgId: `org_${id}`,
      name: "Brand new",
      plan: "10k_plan",
      monthlyEmailLimit: 10_000,
      sendingEnabled: true,
      createdAt: now,
      updatedAt: now,
    });
    const account = await reload(id);
    expect(account.sendingApprovalStatus).toBe("pending");
    const eligibility = checkSendEligibility(account);
    expect(!eligibility.allowed && eligibility.code).toBe(SENDING_NOT_APPROVED_CODE);
  });
});
