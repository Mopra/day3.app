// An in-memory stand-in for the five SES v2 identity calls
// services/ses-identity.ts makes, so the identity lifecycle can be tested through
// the real routes and helpers instead of a stubbed service.
//
// Use it from a test file with:
//
//   vi.mock("@aws-sdk/client-sesv2", async (importOriginal) => {
//     const { sesModuleMock } = await import("./fake-ses");
//     return sesModuleMock(await importOriginal());
//   });
//
// It reproduces the one SES behaviour the ownership challenge exists for: the
// DKIM tokens for a domain are the SAME every time its identity is created, so
// deleting and recreating an identity does not invalidate CNAMEs published for
// the previous one.

type Identity = { verified: boolean; mailFrom: string | null; configurationSet: string | null };

function named(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

export const fakeSes = {
  identities: new Map<string, Identity>(),
  /** Every call in order, as "create example.com", "delete example.com", ... */
  calls: [] as string[],
  /** Make the next calls of one kind fail with a generic SES error. */
  failing: new Set<"create" | "delete" | "get">(),

  reset() {
    this.identities.clear();
    this.calls.length = 0;
    this.failing.clear();
  },
  tokensFor(domain: string): string[] {
    const slug = domain.replace(/[^a-z0-9]/g, "");
    return [`${slug}a`, `${slug}b`, `${slug}c`];
  },
  /** The DKIM CNAME names and targets for a domain, as DoH answers. */
  dkimAnswers(domain: string): Record<string, string[]> {
    return Object.fromEntries(
      this.tokensFor(domain).map((t) => [
        `CNAME ${t}._domainkey.${domain}`,
        [`${t}.dkim.amazonses.com.`],
      ]),
    );
  },
  /** Put an identity in SES directly, with no sending_domains row behind it. */
  seed(domain: string, verified = false) {
    this.identities.set(domain, { verified, mailFrom: null, configurationSet: null });
  },
  verify(domain: string) {
    const identity = this.identities.get(domain);
    if (!identity) throw new Error(`fake SES has no identity ${domain}`);
    identity.verified = true;
  },
  countOf(kind: string, domain: string): number {
    return this.calls.filter((c) => c === `${kind} ${domain}`).length;
  },
};

type Input = {
  EmailIdentity: string;
  ConfigurationSetName?: string;
  MailFromDomain?: string;
};

class Command {
  constructor(
    readonly kind: "create" | "delete" | "get" | "mailfrom" | "dkim",
    readonly input: Input,
  ) {}
}

function handle(cmd: Command) {
  const domain = cmd.input.EmailIdentity;
  fakeSes.calls.push(`${cmd.kind} ${domain}`);
  if ((fakeSes.failing as Set<string>).has(cmd.kind)) throw named("InternalFailure");
  const identity = fakeSes.identities.get(domain);

  switch (cmd.kind) {
    case "create":
      if (identity) throw named("AlreadyExistsException");
      fakeSes.identities.set(domain, {
        verified: false,
        mailFrom: null,
        configurationSet: cmd.input.ConfigurationSetName ?? null,
      });
      return {};
    case "delete":
      if (!identity) throw named("NotFoundException");
      fakeSes.identities.delete(domain);
      return {};
    case "get":
      if (!identity) throw named("NotFoundException");
      return {
        VerifiedForSendingStatus: identity.verified,
        DkimAttributes: {
          Status: identity.verified ? "SUCCESS" : "PENDING",
          Tokens: fakeSes.tokensFor(domain),
        },
        MailFromAttributes: identity.mailFrom
          ? { MailFromDomain: identity.mailFrom, MailFromDomainStatus: "PENDING" }
          : undefined,
      };
    case "mailfrom":
      if (!identity) throw named("NotFoundException");
      identity.mailFrom = cmd.input.MailFromDomain ?? null;
      return {};
    case "dkim":
      if (!identity) throw named("NotFoundException");
      return {};
  }
}

export function sesModuleMock<T extends object>(actual: T): T {
  return {
    ...actual,
    SESv2Client: class {
      async send(cmd: Command) {
        return handle(cmd);
      }
    },
    CreateEmailIdentityCommand: class extends Command {
      constructor(input: Input) {
        super("create", input);
      }
    },
    DeleteEmailIdentityCommand: class extends Command {
      constructor(input: Input) {
        super("delete", input);
      }
    },
    GetEmailIdentityCommand: class extends Command {
      constructor(input: Input) {
        super("get", input);
      }
    },
    PutEmailIdentityMailFromAttributesCommand: class extends Command {
      constructor(input: Input) {
        super("mailfrom", input);
      }
    },
    PutEmailIdentityDkimSigningAttributesCommand: class extends Command {
      constructor(input: Input) {
        super("dkim", input);
      }
    },
  };
}

// DoH stub in the shape test/dns-resolve.test.ts uses: answers keyed by
// "<TYPE> <name>". A name listed in `failing` gets a SERVFAIL, everything else
// not listed is a clean NXDOMAIN.
export function dohFetch(answers: Record<string, string[]>, failing: string[] = []) {
  return async (url: string | URL) => {
    const u = new URL(String(url));
    const name = u.searchParams.get("name") ?? "";
    const type = u.searchParams.get("type") ?? "";
    const data = answers[`${type} ${name}`];
    const status = failing.includes(name) ? 2 : data ? 0 : 3;
    return {
      ok: true,
      status: 200,
      json: async () => ({
        Status: status,
        Answer: data && status === 0 ? data.map((d) => ({ name, type: 0, data: d })) : undefined,
      }),
    } as Response;
  };
}
