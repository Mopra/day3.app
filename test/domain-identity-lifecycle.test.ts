// The life of a sending domain's SES identity, and who may claim a name.
//
// One domain is one SES identity for the whole platform, and SES reissues the
// same DKIM tokens every time that identity is created. Before these rules a
// removed domain left its identity behind, verified, for whichever account added
// the name next; and an account deletion deleted the shared sandbox identity
// every tenant sends from. Everything here runs through the real routes and
// helpers against an in-memory SES (test/fake-ses.ts) and a stubbed DoH resolver.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { dnsIntegrations, notifications, sendingDomains } from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import type { DnsRecord } from "../src/lib/types";
import { parseDnsRecords } from "../src/lib/domain";
import { dohFetch, fakeSes } from "./fake-ses";
import { FakeStore, seedAccount, seedDomain, seedMember, testDb } from "./helpers";

let currentDb: Db;
let currentAccountId: string;
// Database calls the request's db handle should refuse, to simulate a write
// failing after the row was inserted (transactions are left alone).
let brokenDbCalls: string[] = [];
// What the Cloudflare auto-configure was asked to write.
let cloudflareWrites: DnsRecord[][] = [];

function requestDb(): Db {
  if (brokenDbCalls.length === 0) return currentDb;
  return new Proxy(currentDb, {
    get(target, prop) {
      if (typeof prop === "string" && brokenDbCalls.includes(prop)) {
        return () => {
          throw new Error(`db.${prop} is down`);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => {
  const { sesModuleMock } = await import("./fake-ses");
  return sesModuleMock(await importOriginal<typeof import("@aws-sdk/client-sesv2")>());
});
vi.mock("../src/db/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/client")>();
  return { ...actual, getDb: () => currentDb };
});
vi.mock("../src/api/context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/api/context")>();
  return {
    ...actual,
    requireAccount: async () => {
      const account = await currentDb.query.accounts.findFirst({
        where: (t, { eq }) => eq(t.id, currentAccountId),
      });
      return {
        db: requestDb(),
        account,
        auth: { userId: "user_test", orgId: "org_test", orgRole: "org:admin" },
        userId: "user_test",
        userEmail: "t@example.com",
      };
    },
  };
});
vi.mock("../src/lib/rate-limit", () => ({
  checkRateLimit: async () => ({ allowed: true, limit: 100, remaining: 99, retryAfterSeconds: 0 }),
  enforceRateLimit: async () => {},
}));
vi.mock("../src/services/dns-registrar", () => ({ detectRegistrar: async () => null }));
// Every email a notification tries to send, so "nobody was emailed" is checked.
const emailsSent: { toEmail: string | string[]; subject: string }[] = [];
vi.mock("../src/email/factory", () => ({
  emailProviderFromEnv: () => ({
    async send(input: { toEmail: string | string[]; subject: string }) {
      emailsSent.push({ toEmail: input.toEmail, subject: input.subject });
      return { provider: "mock", messageId: "m", status: "sent" };
    },
  }),
}));
vi.mock("../src/services/cloudflare-oauth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/cloudflare-oauth")>()),
  getValidAccessToken: async () => "cf-token",
}));
vi.mock("../src/services/cloudflare-dns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/services/cloudflare-dns")>()),
  findZone: async () => ({ id: "zone_1", name: "example.com" }),
  writeRecords: async (_token: string, _zone: string, records: DnsRecord[]) => {
    cloudflareWrites.push(records);
    return records.map((record) => ({ record, action: "created" as const }));
  },
}));

const domainsRoute = await import("../app/api/domains/route");
const domainItemRoute = await import("../app/api/domains/[id]/route");
const checkRoute = await import("../app/api/domains/[id]/check/route");
const autoConfigureRoute = await import("../app/api/domains/[id]/auto-configure/route");
const { SETUP_TOOLS } = await import("../src/mcp/setup-tools");
const { purgeAccount } = await import("../src/queue/handlers/purge-account");
const { recheckPendingDomains, recheckVerifiedDomains } = await import("../src/queue/cron");
const { checkSharedIdentity, SHARED_IDENTITY_ALERT } = await import("../src/queue/cron");
const { notifyAccount } = await import("../src/services/notifications");
const { identityRowFields } = await import("../src/services/domain-ownership");
const { logger } = await import("../src/lib/logger");
const { jobLogs } = await import("../src/db/schema");
const { ensureSharedDomain } = await import("../src/services/shared-domain");
const { isReservedSendingDomain } = await import("../src/services/domain-ownership");
const { releaseDomainIdentity, getDomainIdentity } = await import("../src/services/ses-identity");

const SHARED = "sandbox.day3mail.test";
const DOMAIN = "mail.example.com";

function req(url: string, method: string, body?: unknown): Request {
  const r = new Request(url, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  Object.defineProperty(r, "nextUrl", { value: new URL(url) });
  return r;
}

// What public DNS answers. Tests replace this to publish or withdraw records.
let dns: { answers: Record<string, string[]>; failing: string[] };

async function addDomain(accountId: string, domain = DOMAIN) {
  currentAccountId = accountId;
  const res = await domainsRoute.POST(
    req("http://localhost/api/domains", "POST", {
      domain,
      fromName: "Sender",
      fromEmail: `hi@${domain}`,
    }) as never,
    {} as never,
  );
  const body = (await res.json()) as { domain?: { id: string }; error?: string };
  return { status: res.status, id: body.domain?.id, error: body.error };
}

async function removeDomain(accountId: string, id: string) {
  currentAccountId = accountId;
  return domainItemRoute.DELETE(
    req(`http://localhost/api/domains/${id}`, "DELETE") as never,
    { params: Promise.resolve({ id }) } as never,
  );
}

async function check(accountId: string, id: string) {
  currentAccountId = accountId;
  return checkRoute.POST(
    req(`http://localhost/api/domains/${id}/check`, "POST", {}) as never,
    { params: Promise.resolve({ id }) } as never,
  );
}

async function autoConfigure(accountId: string, id: string) {
  currentAccountId = accountId;
  return autoConfigureRoute.POST(
    req(`http://localhost/api/domains/${id}/auto-configure`, "POST", {}) as never,
    { params: Promise.resolve({ id }) } as never,
  );
}

async function connectCloudflare(accountId: string) {
  const now = nowIso();
  await currentDb.insert(dnsIntegrations).values({
    id: newId("dns"),
    accountId,
    provider: "cloudflare",
    accessTokenEnc: "x",
    refreshTokenEnc: "y",
    createdAt: now,
    updatedAt: now,
  });
}

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();

async function rowById(id: string) {
  return currentDb.query.sendingDomains.findFirst({ where: eq(sendingDomains.id, id) });
}

async function rowsFor(domain: string) {
  return currentDb.select().from(sendingDomains).where(eq(sendingDomains.domain, domain));
}

const challengeName = `_day3-challenge.${DOMAIN}`;

beforeEach(async () => {
  currentDb = await testDb();
  fakeSes.reset();
  brokenDbCalls = [];
  cloudflareWrites = [];
  emailsSent.length = 0;
  dns = { answers: {}, failing: [] };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string | URL) => dohFetch(dns.answers, dns.failing)(url)),
  );
  process.env.AWS_REGION = "eu-central-1";
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.AWS_REGION;
  delete process.env.SHARED_SANDBOX_DOMAIN;
  delete process.env.RESERVED_SENDING_DOMAINS;
  delete process.env.SUPPORT_FROM_EMAIL;
  delete process.env.SUPPORT_EMAIL;
});

describe("adding a brand-new domain", () => {
  it("starts pending with no ownership challenge, and verifies normally", async () => {
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(201);

    let row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("pending");
    expect(row.ownershipToken).toBeNull();
    expect(row.providerIdentityId).toBe(DOMAIN);
    expect(parseDnsRecords(row.dnsRecordsJson).some((r) => r.name === challengeName)).toBe(false);
    // No identity existed, so nothing was deleted on the way in.
    expect(fakeSes.countOf("delete", DOMAIN)).toBe(0);

    // The customer publishes the DKIM records and SES verifies the identity.
    dns.answers = fakeSes.dkimAnswers(DOMAIN);
    fakeSes.verify(DOMAIN);
    expect((await check(a.id, added.id!)).status).toBe(200);
    row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("verified");
  });

  it("is never verified at creation, even if SES already says so", async () => {
    // An orphan identity SES reports verified, with nothing in DNS. The row
    // still starts pending, and SES saying "verified" is itself a reason to
    // challenge.
    fakeSes.seed(DOMAIN, true);
    const original = fakeSes.identities.get(DOMAIN)!;
    original.verified = true;
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(201);
    const row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("pending");
    // The orphan was reset: deleted, then created again.
    expect(fakeSes.calls.filter((c) => c.endsWith(DOMAIN)).slice(0, 3)).toEqual([
      `create ${DOMAIN}`,
      `delete ${DOMAIN}`,
      `create ${DOMAIN}`,
    ]);
    expect(fakeSes.identities.get(DOMAIN)).not.toBe(original);
  });

  it("refuses a name another account holds, without touching SES", async () => {
    const a = await seedAccount(currentDb);
    const b = await seedAccount(currentDb);
    expect((await addDomain(a.id)).status).toBe(201);
    const callsBefore = fakeSes.calls.length;
    expect((await addDomain(b.id)).status).toBe(409);
    expect(fakeSes.calls.length).toBe(callsBefore);
    expect(await rowsFor(DOMAIN)).toHaveLength(1);
  });
});

describe("re-adding a domain that was set up before", () => {
  // A adds and verifies the domain, then removes it. A's DKIM CNAMEs stay
  // published, and SES will hand B the very same tokens.
  async function aSetsUpThenRemoves() {
    const a = await seedAccount(currentDb);
    const first = await addDomain(a.id);
    dns.answers = fakeSes.dkimAnswers(DOMAIN);
    fakeSes.verify(DOMAIN);
    await check(a.id, first.id!);
    expect((await rowById(first.id!))!.verificationStatus).toBe("verified");

    expect((await removeDomain(a.id, first.id!)).status).toBe(200);
    return a;
  }

  it("releases the old identity on removal and challenges the next holder", async () => {
    await aSetsUpThenRemoves();
    // Removing the domain deleted A's identity.
    expect(fakeSes.identities.has(DOMAIN)).toBe(false);
    expect(fakeSes.countOf("delete", DOMAIN)).toBe(1);

    const b = await seedAccount(currentDb);
    const added = await addDomain(b.id);
    expect(added.status).toBe(201);
    let row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("pending");
    expect(row.ownershipToken).toMatch(/^[0-9a-f]{32}$/);
    expect(row.ownershipVerifiedAt).toBeNull();

    // The challenge is listed with the other records, first, as a required
    // TXT with a plain-language note.
    const records = parseDnsRecords(row.dnsRecordsJson);
    expect(records[0]).toMatchObject({
      type: "TXT",
      name: challengeName,
      value: `day3-verify=${row.ownershipToken}`,
      required: true,
      group: "verify",
    });
    expect(records[0].note).toBe("We need one extra record to confirm this domain is yours.");
    expect(records.filter((r) => r.type === "CNAME")).toHaveLength(3);

    // SES verifies B's fresh identity off A's old CNAMEs. Without the TXT the
    // row must stay pending, through the route and through the cron sweep.
    fakeSes.verify(DOMAIN);
    await check(b.id, added.id!);
    row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("pending");
    expect(row.dkimStatus).toBe("success");

    const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(0);
    expect((await rowById(added.id!))!.verificationStatus).toBe("pending");

    // A TXT with the wrong value proves nothing.
    dns.answers = { ...dns.answers, [`TXT ${challengeName}`]: ['"day3-verify=0000000000000000"'] };
    await check(b.id, added.id!);
    row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("pending");
    expect(row.ownershipVerifiedAt).toBeNull();

    // Nor does a value that only CONTAINS the right one.
    for (const nearMiss of [
      `day3-verify=${row.ownershipToken}0`,
      `xday3-verify=${row.ownershipToken}`,
      `v=spf1 day3-verify=${row.ownershipToken} ~all`,
      `day3-verify=${row.ownershipToken!.slice(0, 31)}`,
    ]) {
      dns.answers = { ...dns.answers, [`TXT ${challengeName}`]: [`"${nearMiss}"`] };
      const res = await check(b.id, added.id!);
      const body = (await res.json()) as { dns: { records: { name: string; resolved: boolean }[] } };
      // The "Found" the setup guide shows agrees with what the server accepts.
      expect(body.dns.records.find((r) => r.name === challengeName)?.resolved, nearMiss).toBe(false);
      row = (await rowById(added.id!))!;
      expect(row.verificationStatus, nearMiss).toBe("pending");
      expect(row.ownershipVerifiedAt, nearMiss).toBeNull();
    }

    // The right one does, however the DNS host quotes and pads it.
    dns.answers = {
      ...dns.answers,
      [`TXT ${challengeName}`]: [`" day3-verify=${row.ownershipToken} "`],
    };
    await check(b.id, added.id!);
    row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("verified");
    expect(row.ownershipVerifiedAt).not.toBeNull();
    // Answered, so it is no longer among the records to publish.
    expect(parseDnsRecords(row.dnsRecordsJson).some((r) => r.name === challengeName)).toBe(false);
  });

  it("lets the cron sweep verify the row once the TXT is published", async () => {
    await aSetsUpThenRemoves();
    const b = await seedAccount(currentDb);
    const added = await addDomain(b.id);
    const token = (await rowById(added.id!))!.ownershipToken;
    fakeSes.verify(DOMAIN);
    dns.answers = { ...dns.answers, [`TXT ${challengeName}`]: [`"day3-verify=${token}"`] };

    const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(1);
    const row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("verified");
    expect(row.ownershipVerifiedAt).not.toBeNull();
  });

  it("challenges when an orphan identity was never released", async () => {
    // The state production is in today: an identity left behind by a removal
    // that predates release-on-remove, with its CNAMEs still live.
    fakeSes.seed(DOMAIN, true);
    dns.answers = fakeSes.dkimAnswers(DOMAIN);

    const b = await seedAccount(currentDb);
    const added = await addDomain(b.id);
    expect(added.status).toBe(201);
    const row = (await rowById(added.id!))!;
    expect(row.verificationStatus).toBe("pending");
    expect(row.ownershipToken).toMatch(/^[0-9a-f]{32}$/);
    // The orphan was deleted and recreated, so the previous holder's MAIL FROM
    // and configuration set do not carry over.
    expect(fakeSes.countOf("delete", DOMAIN)).toBe(1);
    expect(fakeSes.countOf("create", DOMAIN)).toBe(2);
    expect(fakeSes.identities.get(DOMAIN)!.verified).toBe(false);
  });

  it("challenges when even one DKIM record already resolves", async () => {
    const [first] = Object.entries(fakeSes.dkimAnswers(DOMAIN));
    dns.answers = { [first[0]]: first[1] };
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect((await rowById(added.id!))!.ownershipToken).not.toBeNull();
  });

  it("challenges when the DNS lookup fails", async () => {
    // Not being able to tell is not the same as "no records".
    dns.failing = [`${fakeSes.tokensFor(DOMAIN)[1]}._domainkey.${DOMAIN}`];
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(201);
    expect((await rowById(added.id!))!.ownershipToken).toMatch(/^[0-9a-f]{32}$/);
  });

  it("challenges when the resolver cannot be reached at all", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network down");
      }),
    );
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(201);
    expect((await rowById(added.id!))!.ownershipToken).not.toBeNull();
  });
});

describe("the add path fails closed on SES errors", () => {
  it("leaves no row when the orphan identity cannot be deleted", async () => {
    fakeSes.seed(DOMAIN, true);
    fakeSes.failing.add("delete");
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(503);
    expect(added.error).toMatch(/try again/i);
    expect(await rowsFor(DOMAIN)).toHaveLength(0);
  });

  it("leaves no row when the identity cannot be read back", async () => {
    fakeSes.failing.add("get");
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(503);
    expect(await rowsFor(DOMAIN)).toHaveLength(0);
    // And no sender pointing at the removed row.
    expect(await currentDb.query.senders.findFirst()).toBeUndefined();
  });

  it("leaves no row when the identity cannot be created", async () => {
    fakeSes.failing.add("create");
    const a = await seedAccount(currentDb);
    expect((await addDomain(a.id)).status).toBe(503);
    expect(await rowsFor(DOMAIN)).toHaveLength(0);
  });
});

describe("a failed add whose cleanup also fails", () => {
  // The worst case: the row was inserted, the SES step (or the write after it)
  // blew up, and removing the row failed too. What survives must still be
  // challenged, because SES may hold a verified identity for the name.
  async function survivingRow(broken: { ses?: "get" | "create"; db: string[] }) {
    fakeSes.seed(DOMAIN, true);
    dns.answers = fakeSes.dkimAnswers(DOMAIN);
    if (broken.ses) fakeSes.failing.add(broken.ses);
    brokenDbCalls = broken.db;
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(added.status).toBe(503);
    brokenDbCalls = [];
    fakeSes.failing.clear();

    const rows = await rowsFor(DOMAIN);
    expect(rows).toHaveLength(1);
    expect(rows[0].ownershipToken).toMatch(/^[0-9a-f]{32}$/);
    expect(rows[0].ownershipVerifiedAt).toBeNull();
    expect(rows[0].verificationStatus).toBe("pending");
    return { account: a, row: rows[0] };
  }

  for (const [label, broken] of [
    ["the SES step throws", { ses: "get" as const, db: ["delete"] }],
    ["the update after the SES step throws", { db: ["update", "delete"] }],
  ] as const) {
    it(`leaves a challenged row when ${label}`, async () => {
      const { account, row } = await survivingRow({ ...broken, db: [...broken.db] });

      // SES calls the identity verified and the old CNAMEs resolve. Neither
      // /check, nor the auto-configure back-fill, nor the sweep may verify it.
      if (!fakeSes.identities.has(DOMAIN)) fakeSes.seed(DOMAIN);
      fakeSes.verify(DOMAIN);
      expect((await check(account.id, row.id)).status).toBe(200);
      expect((await rowById(row.id))!.verificationStatus).toBe("pending");

      await currentDb
        .update(sendingDomains)
        .set({ dnsRecordsJson: null })
        .where(eq(sendingDomains.id, row.id));
      await connectCloudflare(account.id);
      expect((await autoConfigure(account.id, row.id)).status).toBe(200);
      let after = (await rowById(row.id))!;
      expect(after.verificationStatus).toBe("pending");
      expect(after.ownershipToken).toBe(row.ownershipToken);

      const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");
      expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(0);
      after = (await rowById(row.id))!;
      expect(after.verificationStatus).toBe("pending");
      expect(after.ownershipVerifiedAt).toBeNull();
    });
  }
});

describe("Cloudflare auto-configure on a challenged domain", () => {
  it("publishes the challenge TXT with the other records, and does not verify without it", async () => {
    fakeSes.seed(DOMAIN, true);
    dns.answers = fakeSes.dkimAnswers(DOMAIN);
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    const row = (await rowById(added.id!))!;
    expect(row.ownershipToken).not.toBeNull();
    await connectCloudflare(a.id);
    fakeSes.verify(DOMAIN);

    expect((await autoConfigure(a.id, added.id!)).status).toBe(200);
    expect(cloudflareWrites).toHaveLength(1);
    expect(cloudflareWrites[0]).toContainEqual(
      expect.objectContaining({
        type: "TXT",
        name: challengeName,
        value: `day3-verify=${row.ownershipToken}`,
      }),
    );
    expect(cloudflareWrites[0].filter((r) => r.type === "CNAME")).toHaveLength(3);
    // Writing the record is not the same as it being live.
    expect((await rowById(added.id!))!.verificationStatus).toBe("pending");
    await check(a.id, added.id!);
    expect((await rowById(added.id!))!.verificationStatus).toBe("pending");

    // Once it resolves, the normal check verifies the domain.
    dns.answers = {
      ...dns.answers,
      [`TXT ${challengeName}`]: [`"day3-verify=${row.ownershipToken}"`],
    };
    await check(a.id, added.id!);
    expect((await rowById(added.id!))!.verificationStatus).toBe("verified");
  });
});

describe("the verified patrol and the challenge", () => {
  const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");

  it("never verifies a challenged, unconfirmed row", async () => {
    const account = await seedAccount(currentDb);
    const pending = await seedDomain(currentDb, account.id, {
      domain: DOMAIN,
      fromEmail: `a@${DOMAIN}`,
      verificationStatus: "pending",
      ownershipToken: "a".repeat(32),
      dnsRecordsJson: "[]",
    });
    fakeSes.seed(DOMAIN, true);
    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(0);
    expect((await rowById(pending.id))!.verificationStatus).toBe("pending");
  });

  it("takes a row that is verified with an open challenge back to pending", async () => {
    // A state no code path writes. If it ever exists, the patrol corrects it
    // instead of confirming it.
    const account = await seedAccount(currentDb);
    const odd = await seedDomain(currentDb, account.id, {
      domain: DOMAIN,
      fromEmail: `a@${DOMAIN}`,
      verificationStatus: "verified",
      dkimStatus: "success",
      ownershipToken: "b".repeat(32),
    });
    fakeSes.seed(DOMAIN, true);
    await recheckVerifiedDomains(currentDb, fetchIdentity);
    const row = (await rowById(odd.id))!;
    expect(row.verificationStatus).toBe("pending");
    expect(row.ownershipVerifiedAt).toBeNull();
  });
});

describe("a token-less row that never verified", () => {
  const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");
  const RECORDS = JSON.stringify([
    { type: "CNAME", name: `x._domainkey.${DOMAIN}`, value: "x.dkim.amazonses.com", required: true },
  ]);

  // Added while its CNAMEs were absent, so it was waived the challenge. Later
  // the real owner republishes the same deterministic CNAMEs and SES verifies.
  async function waivedRow(overrides: Parameters<typeof seedDomain>[2] = {}) {
    const account = await seedAccount(currentDb);
    const row = await seedDomain(currentDb, account.id, {
      domain: DOMAIN,
      fromEmail: `a@${DOMAIN}`,
      verificationStatus: "pending",
      dnsRecordsJson: RECORDS,
      ...overrides,
    });
    fakeSes.seed(DOMAIN, true);
    return { account, row };
  }

  it("is challenged by the pending sweep once it is older than 72 hours", async () => {
    const { row } = await waivedRow({ createdAt: hoursAgo(73) });
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(0);
    const after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("pending");
    expect(after.ownershipToken).toMatch(/^[0-9a-f]{32}$/);
    expect(parseDnsRecords(after.dnsRecordsJson)[0]).toMatchObject({
      name: challengeName,
      value: `day3-verify=${after.ownershipToken}`,
    });

    // The token is stable across sweeps, and the TXT then verifies the row.
    await recheckPendingDomains(currentDb, fetchIdentity);
    expect((await rowById(row.id))!.ownershipToken).toBe(after.ownershipToken);
    dns.answers = { [`TXT ${challengeName}`]: [`"day3-verify=${after.ownershipToken}"`] };
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(1);
    expect((await rowById(row.id))!.verificationStatus).toBe("verified");
  });

  it("is challenged by /check too, in or out of the sweep's window", async () => {
    const { account, row } = await waivedRow({ createdAt: hoursAgo(24 * 40), updatedAt: hoursAgo(24 * 40) });
    await check(account.id, row.id);
    const after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("pending");
    expect(after.ownershipToken).not.toBeNull();
  });

  it("verifies unchallenged while it is still inside the 72 hours", async () => {
    const { row } = await waivedRow({ createdAt: hoursAgo(71) });
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(1);
    const after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("verified");
    expect(after.ownershipToken).toBeNull();
    // Proven now, so it is never challenged later.
    expect(after.ownershipVerifiedAt).not.toBeNull();
  });

  it("is left alone when it verified before and only dropped back to pending", async () => {
    const { row } = await waivedRow({ createdAt: hoursAgo(24 * 90), ownershipVerifiedAt: hoursAgo(24 * 80) });
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(1);
    const after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("verified");
    expect(after.ownershipToken).toBeNull();
  });

  it("keeps its proof when the patrol drops a verified row back to pending", async () => {
    const { row } = await waivedRow({
      createdAt: hoursAgo(24 * 90),
      verificationStatus: "verified",
      dkimStatus: "success",
    });
    fakeSes.identities.get(DOMAIN)!.verified = false;
    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(1);
    let after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("pending");
    expect(after.ownershipVerifiedAt).not.toBeNull();

    // DNS comes back: it re-verifies with no challenge.
    fakeSes.verify(DOMAIN);
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(1);
    after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("verified");
    expect(after.ownershipToken).toBeNull();
  });

  it("counts an old verification notification as proof for rows from before the stamp existed", async () => {
    const { account, row } = await waivedRow({ createdAt: hoursAgo(24 * 90) });
    await currentDb.insert(notifications).values({
      id: newId("ntf"),
      accountId: account.id,
      kind: "domain_verification_lost",
      title: "t",
      body: "b",
      ctaHref: `/domains/${row.id}`,
      createdAt: hoursAgo(24 * 10),
    });
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(1);
    const after = (await rowById(row.id))!;
    expect(after.verificationStatus).toBe("verified");
    expect(after.ownershipToken).toBeNull();
  });
});

describe("removing a domain", () => {
  it("releases the identity", async () => {
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    expect(fakeSes.identities.has(DOMAIN)).toBe(true);
    expect((await removeDomain(a.id, added.id!)).status).toBe(200);
    expect(fakeSes.identities.has(DOMAIN)).toBe(false);
  });

  it("keeps the identity while another account still holds the name", async () => {
    // Production has one domain held by several accounts of the same owner.
    const a = await seedAccount(currentDb);
    const b = await seedAccount(currentDb);
    const mine = await seedDomain(currentDb, a.id, { domain: DOMAIN, fromEmail: `a@${DOMAIN}` });
    await seedDomain(currentDb, b.id, { domain: DOMAIN, fromEmail: `b@${DOMAIN}` });
    fakeSes.seed(DOMAIN, true);

    expect((await removeDomain(a.id, mine.id)).status).toBe(200);
    expect(await rowsFor(DOMAIN)).toHaveLength(1);
    expect(fakeSes.identities.has(DOMAIN)).toBe(true);
    expect(fakeSes.countOf("delete", DOMAIN)).toBe(0);
  });

  it("still removes the row when the release fails", async () => {
    const a = await seedAccount(currentDb);
    const added = await addDomain(a.id);
    fakeSes.failing.add("delete");
    expect((await removeDomain(a.id, added.id!)).status).toBe(200);
    expect(await rowsFor(DOMAIN)).toHaveLength(0);
  });
});

describe("the shared sandbox row is operator property", () => {
  async function accountWithSharedRow() {
    process.env.SHARED_SANDBOX_DOMAIN = SHARED;
    const account = await seedAccount(currentDb);
    const id = (await ensureSharedDomain(currentDb, account))!;
    fakeSes.seed(SHARED, true);
    return { account, id };
  }

  it("cannot be deleted by its tenant", async () => {
    const { account, id } = await accountWithSharedRow();
    expect((await removeDomain(account.id, id)).status).toBe(404);
    expect(await rowById(id)).toBeTruthy();
    expect(fakeSes.identities.has(SHARED)).toBe(true);
  });

  it("cannot be re-checked or auto-configured by its tenant", async () => {
    const { account, id } = await accountWithSharedRow();
    expect((await check(account.id, id)).status).toBe(404);
    currentAccountId = account.id;
    const auto = await autoConfigureRoute.POST(
      req(`http://localhost/api/domains/${id}/auto-configure`, "POST", {}) as never,
      { params: Promise.resolve({ id }) } as never,
    );
    expect(auto.status).toBe(404);
    // Neither reached SES.
    expect(fakeSes.calls).toEqual([]);
  });

  it("is never released, whoever asks", async () => {
    await accountWithSharedRow();
    // Even with no row left holding the name.
    await currentDb.delete(sendingDomains).where(eq(sendingDomains.domain, SHARED));
    expect(await releaseDomainIdentity(currentDb, SHARED)).toBe(false);
    expect(fakeSes.identities.has(SHARED)).toBe(true);
  });

  it("is left alone by the verified patrol", async () => {
    const { id } = await accountWithSharedRow();
    // The shared identity regresses. No tenant row is downgraded, nobody is told.
    fakeSes.identities.get(SHARED)!.verified = false;
    const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");
    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(0);
    expect((await rowById(id))!.verificationStatus).toBe("verified");
    expect(fakeSes.calls).toEqual([]);
    expect(await currentDb.select().from(notifications)).toHaveLength(0);
  });
});

describe("Day3's own domains never reach a tenant's inbox", () => {
  const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");
  const notice = (kind: "domain_verified" | "domain_verification_lost" | "domain_return_path_lost") => ({
    kind,
    title: "Sending has stopped working",
    body: "b",
  });

  async function tenantWithSharedRow() {
    process.env.SHARED_SANDBOX_DOMAIN = SHARED;
    const account = await seedAccount(currentDb);
    await seedMember(currentDb, account.id, "owner@tenant.test");
    const id = (await ensureSharedDomain(currentDb, account))!;
    return { account, id, row: (await rowById(id))! };
  }

  async function expectSilence() {
    expect(await currentDb.select().from(notifications)).toHaveLength(0);
    expect(emailsSent).toEqual([]);
  }

  it("changes nothing and tells nobody when the shared identity is pending, failed or gone", async () => {
    const { id, row } = await tenantWithSharedRow();
    const states: (() => void)[] = [
      () => fakeSes.seed(SHARED, false), // DKIM pending, the December incident
      () => fakeSes.identities.delete(SHARED), // NotFound
    ];
    for (const arrange of states) {
      arrange();
      expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(0);
      expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(0);
      const after = (await rowById(id))!;
      expect(after.verificationStatus).toBe("verified");
      expect(after.dkimStatus).toBe(row.dkimStatus);
      expect(after.updatedAt).toBe(row.updatedAt);
      await expectSilence();
    }
    // SES reporting DKIM FAILED outright, through an injected fetcher.
    const failedFetcher = async () => ({
      verified: false,
      verificationStatus: "failed" as const,
      dkimStatus: "failed",
      mailFromDomain: `send.${SHARED}`,
      mailFromStatus: "failed",
      records: [],
    });
    expect(await recheckVerifiedDomains(currentDb, failedFetcher)).toBe(0);
    expect((await rowById(id))!.verificationStatus).toBe("verified");
    await expectSilence();
  });

  it("stays silent even for a shared row in the shape the pending sweep reads", async () => {
    // Pending, with records, and SES now verified: the "domain verified" notice
    // must not go out either, and the row is not rewritten from SES.
    const { id } = await tenantWithSharedRow();
    await currentDb
      .update(sendingDomains)
      .set({ verificationStatus: "pending", dnsRecordsJson: "[]", updatedAt: nowIso() })
      .where(eq(sendingDomains.id, id));
    fakeSes.seed(SHARED, true);
    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(0);
    expect((await rowById(id))!.verificationStatus).toBe("pending");
    await expectSilence();
  });

  it("refuses to map SES state onto a shared row", async () => {
    const { row } = await tenantWithSharedRow();
    fakeSes.seed(SHARED, false);
    const state = await getDomainIdentity(SHARED, "eu-central-1");
    expect(() => identityRowFields(row, state)).toThrow(/shared domain/);
    // By name too, should the flag ever be wrong.
    expect(() => identityRowFields({ ...row, shared: false }, state)).toThrow(/shared domain/);
    // The operator's own rows on day3.app are ordinary rows and keep re-checking.
    expect(() => identityRowFields({ ...row, shared: false, domain: "mail.day3.app" }, state)).not.toThrow();
  });

  it("creates nothing when the notification function is called directly", async () => {
    const { account, id, row } = await tenantWithSharedRow();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (const kind of ["domain_verified", "domain_verification_lost", "domain_return_path_lost"] as const) {
      // The row itself, flagged shared.
      await notifyAccount(currentDb, account, { ...notice(kind), domain: row });
      // The shared domain by name, on a row that claims not to be shared.
      await notifyAccount(currentDb, account, { ...notice(kind), domain: { domain: SHARED, shared: false } });
      // A caller that passes no domain at all, only the link every caller sets.
      await notifyAccount(currentDb, account, { ...notice(kind), ctaHref: `/domains/${id}` });
      // A reserved name with no row.
      await notifyAccount(currentDb, account, {
        ...notice(kind),
        domain: { domain: "go.day3.app", shared: false },
      });
      // No way to tell which domain it is about: fails closed.
      await notifyAccount(currentDb, account, notice(kind));
      await notifyAccount(currentDb, account, { ...notice(kind), ctaHref: "/domains/dom_missing" });
    }
    await expectSilence();
    expect(warn).toHaveBeenCalledTimes(18);
    warn.mockRestore();

    // A tenant's own domain still gets its notice, and other kinds are untouched.
    const own = await seedDomain(currentDb, account.id, { domain: DOMAIN, fromEmail: `a@${DOMAIN}` });
    await notifyAccount(currentDb, account, { ...notice("domain_verification_lost"), domain: own });
    await notifyAccount(currentDb, account, { kind: "import_completed", title: "t", body: "b" });
    expect(await currentDb.select().from(notifications)).toHaveLength(2);
    expect(emailsSent).toHaveLength(2);
  });

  it("pages the operator, not the tenants, when the shared identity is unhealthy", async () => {
    await tenantWithSharedRow();
    const report = vi.spyOn(logger, "reportError").mockResolvedValue();

    // Healthy: nothing.
    fakeSes.seed(SHARED, true);
    expect(await checkSharedIdentity(currentDb, fetchIdentity)).toBe(false);
    expect(report).not.toHaveBeenCalled();

    // DKIM pending: one alert, then quiet for six hours.
    fakeSes.identities.get(SHARED)!.verified = false;
    expect(await checkSharedIdentity(currentDb, fetchIdentity)).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toBe(SHARED_IDENTITY_ALERT);
    expect(await checkSharedIdentity(currentDb, fetchIdentity)).toBe(false);
    expect(report).toHaveBeenCalledTimes(1);

    // Six hours on, and the identity is gone altogether: alerted again.
    await currentDb
      .update(jobLogs)
      .set({ createdAt: new Date(Date.now() - 7 * 3600_000).toISOString() })
      .where(eq(jobLogs.jobType, "shared_identity_alert"));
    fakeSes.identities.delete(SHARED);
    expect(await checkSharedIdentity(currentDb, fetchIdentity)).toBe(true);
    expect(report).toHaveBeenCalledTimes(2);
    expect(String(report.mock.calls[1][1])).toMatch(/identity not found/);

    await expectSilence();
    report.mockRestore();
  });

  it("does nothing when the shared domain is not configured", async () => {
    const report = vi.spyOn(logger, "reportError").mockResolvedValue();
    expect(await checkSharedIdentity(currentDb, fetchIdentity)).toBe(false);
    expect(fakeSes.calls).toEqual([]);
    expect(report).not.toHaveBeenCalled();
    report.mockRestore();
  });
});

describe("account purge", () => {
  it("releases the account's own domain and never the shared identity", async () => {
    process.env.SHARED_SANDBOX_DOMAIN = SHARED;
    const account = await seedAccount(currentDb);
    await ensureSharedDomain(currentDb, account);
    await seedDomain(currentDb, account.id, { domain: DOMAIN, fromEmail: `a@${DOMAIN}` });
    fakeSes.seed(SHARED, true);
    fakeSes.seed(DOMAIN, true);

    await purgeAccount({ accountId: account.id }, { db: currentDb, store: new FakeStore() });

    expect(fakeSes.identities.has(DOMAIN)).toBe(false);
    expect(fakeSes.identities.has(SHARED)).toBe(true);
    expect(fakeSes.calls).toEqual([`delete ${DOMAIN}`]);
  });

  it("releases nothing when another account holds the same domain", async () => {
    const gone = await seedAccount(currentDb);
    const stays = await seedAccount(currentDb);
    await seedDomain(currentDb, gone.id, { domain: DOMAIN, fromEmail: `a@${DOMAIN}` });
    await seedDomain(currentDb, stays.id, { domain: DOMAIN, fromEmail: `b@${DOMAIN}` });
    fakeSes.seed(DOMAIN, true);

    await purgeAccount({ accountId: gone.id }, { db: currentDb, store: new FakeStore() });

    expect(await rowsFor(DOMAIN)).toHaveLength(1);
    expect(fakeSes.identities.has(DOMAIN)).toBe(true);
    expect(fakeSes.calls).toEqual([]);
  });
});

describe("reserved domains", () => {
  it("covers Day3's own names and their subdomains", () => {
    process.env.SHARED_SANDBOX_DOMAIN = SHARED;
    process.env.SUPPORT_FROM_EMAIL = "help@support-mail.test";
    process.env.RESERVED_SENDING_DOMAINS = " Ops.Example.net , billing.example.org";
    for (const name of [
      "day3.app",
      "go.day3.app",
      "Mail.Day3.App",
      SHARED,
      `x.${SHARED}`,
      "support-mail.test",
      "ops.example.net",
      "eu.ops.example.net",
      "billing.example.org",
    ]) {
      expect(isReservedSendingDomain(name), name).toBe(true);
    }
    for (const name of ["notday3.app", "day3.app.example.com", "example.net", "example.org"]) {
      expect(isReservedSendingDomain(name), name).toBe(false);
    }
  });

  it("are refused by POST /api/domains, and their identity is untouched", async () => {
    // Day3's own verified identity, with no sending_domains row behind it.
    fakeSes.seed("day3.app", true);
    const account = await seedAccount(currentDb);
    for (const domain of ["day3.app", "news.day3.app"]) {
      const added = await addDomain(account.id, domain);
      expect(added.status).toBe(400);
      expect(added.error).toMatch(/belongs to Day3/);
    }
    expect(await currentDb.select().from(sendingDomains)).toHaveLength(0);
    expect(fakeSes.calls).toEqual([]);
    expect(fakeSes.identities.get("day3.app")!.verified).toBe(true);
  });

  it("are refused over MCP, which also applies the route's domain rules", async () => {
    process.env.RESERVED_SENDING_DOMAINS = "ops.example.net";
    const account = await seedAccount(currentDb);
    const add = SETUP_TOOLS.find((t) => t.name === "day3_add_domain")!;
    const ctx = { db: currentDb, account } as never;

    await expect(
      add.handler(
        { domain: "ops.example.net", from_name: "X", from_email: "hi@ops.example.net" },
        ctx,
      ),
    ).rejects.toThrow(/belongs to Day3/);

    // Not a domain at all: stopped by the same schema the route parses with.
    await expect(
      add.handler({ domain: "not a domain", from_name: "X", from_email: "hi@example.com" }, ctx),
    ).rejects.toThrow(/valid domain/i);
    await expect(
      add.handler({ domain: "localhost", from_name: "X", from_email: "hi@localhost.test" }, ctx),
    ).rejects.toThrow(/valid domain/i);

    expect(await currentDb.select().from(sendingDomains)).toHaveLength(0);
    expect(fakeSes.calls).toEqual([]);
  });
});

describe("the sweeps when SES has no identity for a row", () => {
  const fetchIdentity = (d: string) => getDomainIdentity(d, "eu-central-1");

  it("downgrades a verified row, stamps lastCheckedAt and tells the account", async () => {
    const account = await seedAccount(currentDb);
    const domain = await seedDomain(currentDb, account.id, {
      domain: DOMAIN,
      fromEmail: `a@${DOMAIN}`,
      dkimStatus: "success",
    });

    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(1);
    const row = (await rowById(domain.id))!;
    expect(row.verificationStatus).toBe("failed");
    expect(row.lastCheckedAt).not.toBeNull();
    // The mark the setup guide reads to stop offering a retry.
    expect(row.providerIdentityId).toBeNull();
    const notes = await currentDb.select().from(notifications);
    expect(notes).toHaveLength(1);
    expect(notes[0].kind).toBe("domain_verification_lost");

    // It no longer sits at the head of the batch, and is not announced twice.
    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(0);
    expect(await currentDb.select().from(notifications)).toHaveLength(1);
  });

  it("downgrades two missing identities in one run, but not three", async () => {
    const account = await seedAccount(currentDb);
    const seed = (n: number) =>
      seedDomain(currentDb, account.id, {
        domain: `d${n}.example.com`,
        fromEmail: `a@d${n}.example.com`,
        dkimStatus: "success",
      });

    // Three verified rows, none of which SES knows: that is what a worker on
    // the wrong region or AWS account sees for EVERY row. Nothing is written
    // and nobody is emailed.
    const rows = [await seed(1), await seed(2), await seed(3)];
    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(0);
    for (const r of rows) {
      const after = (await rowById(r.id))!;
      expect(after.verificationStatus).toBe("verified");
      expect(after.lastCheckedAt).toBeNull();
      expect(after.providerIdentityId).toBe(r.providerIdentityId);
    }
    expect(await currentDb.select().from(notifications)).toHaveLength(0);

    // With one of them present in SES, the other two really are gone.
    fakeSes.seed("d3.example.com", true);
    expect(await recheckVerifiedDomains(currentDb, fetchIdentity)).toBe(2);
    expect((await rowById(rows[0].id))!.verificationStatus).toBe("failed");
    expect((await rowById(rows[1].id))!.verificationStatus).toBe("failed");
    expect((await rowById(rows[2].id))!.verificationStatus).toBe("verified");
    expect(await currentDb.select().from(notifications)).toHaveLength(2);
  });

  it("applies the same limit to the pending sweep", async () => {
    const account = await seedAccount(currentDb);
    const seed = (n: number) =>
      seedDomain(currentDb, account.id, {
        domain: `p${n}.example.com`,
        fromEmail: `a@p${n}.example.com`,
        verificationStatus: "pending",
        dnsRecordsJson: "[]",
      });
    const rows = [await seed(1), await seed(2), await seed(3)];
    await recheckPendingDomains(currentDb, fetchIdentity);
    for (const r of rows) {
      const after = (await rowById(r.id))!;
      expect(after.verificationStatus).toBe("pending");
      expect(after.lastCheckedAt).toBeNull();
    }

    fakeSes.seed("p3.example.com");
    await recheckPendingDomains(currentDb, fetchIdentity);
    expect((await rowById(rows[0].id))!.verificationStatus).toBe("failed");
    expect((await rowById(rows[1].id))!.verificationStatus).toBe("failed");
    expect((await rowById(rows[2].id))!.verificationStatus).toBe("pending");
  });

  it("downgrades a pending row and stamps lastCheckedAt", async () => {
    const account = await seedAccount(currentDb);
    const domain = await seedDomain(currentDb, account.id, {
      domain: DOMAIN,
      fromEmail: `a@${DOMAIN}`,
      verificationStatus: "pending",
      dnsRecordsJson: "[]",
      updatedAt: nowIso(),
    });

    expect(await recheckPendingDomains(currentDb, fetchIdentity)).toBe(0);
    const row = (await rowById(domain.id))!;
    expect(row.verificationStatus).toBe("failed");
    expect(row.lastCheckedAt).not.toBeNull();
    // Out of the pending batch for good.
    const callsBefore = fakeSes.calls.length;
    await recheckPendingDomains(currentDb, fetchIdentity);
    expect(fakeSes.calls.length).toBe(callsBefore);
  });
});
