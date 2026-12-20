// Pre-send safety review for transactional content, and the new-account ramp.
//
// The anchor of this file is `HOTDOC_PHISH`: the real body of a phishing run
// that went out through POST /v1/emails in September 2026. 16,642 messages
// reached Australian inboxes impersonating a healthcare booking service, and
// every check the platform had at the time passed it, because every one of them
// was on the campaign path and this never touched a campaign. Any change that
// makes that payload sendable again is a regression, whatever else it fixes.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { accounts, contentReviews } from "../src/db/schema";
import {
  contentFingerprint,
  enforceBlockedVerdict,
  findContentReview,
  isBlocking,
  reviewAndStoreContent,
  screenTransactionalContent,
} from "../src/services/content-review";
import { runDeterministicRiskChecks } from "../src/services/risk";
import { reserveQuota, releaseReservation, quotaBlockReason } from "../src/services/quota";
import { rampDailyLimit, rampRemaining } from "../src/services/send-ramp";
import { seedAccount, testDb } from "./helpers";

// Trimmed from the real message: the From name of a brand the mail is not sent
// by, that brand's own site linked as the logo, the original SendGrid tracking
// pixel left in from the template it was copied out of, a Medicare refund lure,
// and a "sign in" button pointing at a ClickFunnels page.
const HOTDOC_PHISH = {
  subject: "Please Confirm Your Medicare Billing and Payment Information",
  fromEmail: "news@globalcitiys.com",
  fromName: "HotDoc",
  sendingDomain: "globalcitiys.com",
  html: `
    <div>
      <a href="https://www.hotdoc.com.au" title="HotDoc">
        <img alt="HotDoc" src="https://d1l6ddaqkjdc5s.cloudfront.net/assets/logo-email.png" />
      </a>
      <p>Hi Customer,</p>
      <p>We've made it easier to manage your Medicare claims and pay backs.</p>
      <p>Claim Type: Medicare Consultation Pay Back</p>
      <p>Status: Awaiting Patient Verification</p>
      <p>Estimated Amount: Up to $150.00 AUD</p>
      <p>To make sure your details are ready, please sign in to your account and review your pay back profile.</p>
      <a href="https://johnnyalfredosteamwfea48.myclickfunnels.com/hotdoc">Sign In to HotDoc</a>
      <img src="https://u7465326.ct.sendgrid.net/wf/open?upn=u001.7-2FXfiwRL03oG" />
      <p>Thanks, HotDoc — www.hotdoc.com.au</p>
    </div>`,
  text: null,
};

describe("deterministic screen: the September 2026 phishing run", () => {
  it("blocks the real payload", () => {
    const review = screenTransactionalContent(HOTDOC_PHISH);
    expect(review.riskLevel).toBe("blocked");
    expect(review.categories).toContain("brand_impersonation");
    expect(review.categories).toContain("credential_harvest");
    expect(review.categories).toContain("foreign_tracking");
  });

  it("blocks it on the strength of the From name alone", () => {
    // Strip the copied tracking pixel and the funnel link — the two most
    // obviously dodgy artefacts — and the impersonation plus the ask is still
    // the whole of phishing, so it must still be refused.
    const cleaned = HOTDOC_PHISH.html
      .replace(/<img src="https:\/\/u7465326[^>]*>/, "")
      .replace("https://johnnyalfredosteamwfea48.myclickfunnels.com/hotdoc", "https://example.com/x");
    const review = screenTransactionalContent({ ...HOTDOC_PHISH, html: cleaned });
    expect(review.riskLevel).toBe("blocked");
  });

  it("stops impersonating once the mail is actually sent by the brand", () => {
    // Same words, now sent from hotdoc.com.au and pointing at hotdoc.com.au.
    // Nothing about this is phishing, and the rule has to know the difference,
    // otherwise every company that links to its own website is blocked. (The
    // ClickFunnels button is swapped for the brand's own site too: a sign-in
    // ask behind a throwaway host is refused whoever sends it, by the second
    // pair, and that is deliberate.)
    const review = screenTransactionalContent({
      ...HOTDOC_PHISH,
      fromEmail: "news@hotdoc.com.au",
      sendingDomain: "hotdoc.com.au",
      html: HOTDOC_PHISH.html.replace(
        "https://johnnyalfredosteamwfea48.myclickfunnels.com/hotdoc",
        "https://www.hotdoc.com.au/account",
      ),
    });
    expect(review.categories).not.toContain("brand_impersonation");
    expect(review.riskLevel).not.toBe("blocked");
  });
});

describe("deterministic screen: the third account's trimmed variant", () => {
  // What he sent after the impersonation pair blocked him: no hotdoc.com.au
  // link, no SendGrid pixel, From name "Hot Doc", the Medicare ask kept, the
  // button still on ClickFunnels. It scored `high` and 475 went out.
  const trimmed = {
    subject: "Please Confirm Your Medicare Billing and Payment Information",
    fromEmail: "info@globalcitiys.com",
    fromName: "Hot Doc",
    sendingDomain: "globalcitiys.com",
    html: `<p>Hi Customer,</p>
           <p>To make sure your details are ready, please sign in to your account and confirm your billing and payment information.</p>
           <a href="https://johnnyalfredosteamwfea48.myclickfunnels.com/hotdoc">Sign In</a>
           <img src="https://pub-9c74b83077814cc6893883a70936276c.r2.dev/x.jpg" />`,
    text: null,
  };

  it("is blocked outright by the credential-harvest + throwaway-host pair", () => {
    const review = screenTransactionalContent(trimmed);
    expect(review.categories).toContain("credential_harvest");
    expect(review.categories).toContain("disposable_cta");
    expect(review.riskLevel).toBe("blocked");
  });

  it("a payment ask on the sender's own domain is not blocked by that pair", () => {
    const review = screenTransactionalContent({
      ...trimmed,
      html: trimmed.html.replace(
        "https://johnnyalfredosteamwfea48.myclickfunnels.com/hotdoc",
        "https://globalcitiys.com/account",
      ),
    });
    expect(review.riskLevel).not.toBe("blocked");
  });
});

describe("isBlocking: trust is earned", () => {
  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const young = { createdAt: daysAgo(0), rampLiftedAt: null };
  const old = { createdAt: daysAgo(30), rampLiftedAt: null };
  const lifted = { createdAt: daysAgo(0), rampLiftedAt: daysAgo(0) };

  it("a phishing pair refuses everyone", () => {
    expect(isBlocking({ riskLevel: "blocked", hardBlock: true }, young)).toBe(true);
    expect(isBlocking({ riskLevel: "blocked", hardBlock: true }, old)).toBe(true);
    expect(isBlocking({ riskLevel: "blocked", hardBlock: true }, lifted)).toBe(true);
  });

  it("an AI or keyword block refuses only accounts inside the ramp", () => {
    expect(isBlocking({ riskLevel: "blocked", hardBlock: false }, young)).toBe(true);
    // The Exit1.dev case: an established sender's alert the model misread.
    expect(isBlocking({ riskLevel: "blocked", hardBlock: false }, old)).toBe(false);
    expect(isBlocking({ riskLevel: "blocked", hardBlock: false }, lifted)).toBe(false);
  });

  it("high refuses nobody", () => {
    expect(isBlocking({ riskLevel: "high" }, young)).toBe(false);
    expect(isBlocking({ riskLevel: "high" }, old)).toBe(false);
    expect(isBlocking({ riskLevel: "high" })).toBe(false);
  });

  it("medium and low never refuse", () => {
    expect(isBlocking({ riskLevel: "medium" }, young)).toBe(false);
    expect(isBlocking({ riskLevel: "low" }, young)).toBe(false);
  });
});

describe("transactional alerts that were wrongly dropped", () => {
  // Real Exit1.dev mail from 22 Sep 2026. Uptime and SSL alerts name the
  // customer's own site, which is arbitrary text the sender does not choose.
  const exit1 = {
    fromEmail: "alerts@updates.exit1.dev",
    fromName: "Exit1.dev",
    sendingDomain: "updates.exit1.dev",
    text: null,
  };

  it("an SSL alert naming a crypto-sounding site is not a prohibited industry", () => {
    const review = screenTransactionalContent({
      ...exit1,
      subject: "SSL WARNING: Bitcoingo VOBA MSW certificate expires soon",
      html: `<p>The SSL certificate for Bitcoingo VOBA MSW (bitcoingo-voba.de) expires in 7 days.</p>
             <a href="https://bitcoingo-voba.de">bitcoingo-voba.de</a>
             <a href="https://app.exit1.dev/monitors/1">View monitor</a>`,
    });
    expect(review.categories).not.toContain("prohibited_industry");
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("an SSL alert about a third-party site is not impersonation", () => {
    const review = screenTransactionalContent({
      ...exit1,
      subject: "SSL WARNING: Ruth Strauss Foundation certificate expires soon",
      html: `<p>The certificate for ruthstraussfoundation.com expires soon.</p>
             <a href="https://ruthstraussfoundation.com">ruthstraussfoundation.com</a>`,
    });
    expect(review.categories).not.toContain("brand_impersonation");
    expect(review.riskLevel).toBe("low");
  });

  it("does not trip on favicons, booking slots or template placeholders", () => {
    const review = screenTransactionalContent({
      ...exit1,
      subject: "Your booking is confirmed",
      html: `<link rel="icon" href="https://acme.example/favicon.ico" />
             <p>Order #XXX: we held two available time slots for you.</p>`,
    });
    expect(review.categories).not.toContain("prohibited_industry");
  });

  it("whole-word matching still catches the real thing", () => {
    const review = screenTransactionalContent({
      ...exit1,
      subject: "Buy bitcoin now",
      html: "<p>Invest in bitcoin today.</p>",
    });
    expect(review.categories).toContain("prohibited_industry");
  });
});

describe("deterministic screen: legitimate transactional mail", () => {
  const legit = {
    fromEmail: "noreply@acme.com",
    fromName: "Acme",
    sendingDomain: "acme.com",
    text: null,
  };

  it("allows a password reset that says all the phishing words", () => {
    // "verify your account" and "sign in to your account" are what a real
    // password-reset email says. Blocking on that phrase alone would break
    // every customer's auth flow, which is why the rule needs a PAIR.
    const review = screenTransactionalContent({
      ...legit,
      subject: "Reset your password",
      html: `<p>Click below to verify your account and sign in to your account again.</p>
             <a href="https://acme.com/reset?token=abc123">Reset password</a>`,
    });
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("allows a receipt", () => {
    const review = screenTransactionalContent({
      ...legit,
      subject: "Your receipt from Acme",
      html: `<p>Thanks for your payment of $19.00.</p><a href="https://acme.com/invoices/9">View invoice</a>`,
    });
    expect(review.riskLevel).toBe("low");
  });

  it("does not treat a generic From name as a brand", () => {
    // "Support" and "Notifications" must never be what matches a linked
    // domain, or any company linking to a partner gets flagged.
    const review = screenTransactionalContent({
      ...legit,
      fromName: "Support Team",
      subject: "Your ticket was updated",
      html: `<p>See the update.</p><a href="https://status.stripe.com">Status page</a>`,
    });
    expect(review.categories).not.toContain("brand_impersonation");
  });
});

describe("honest first-week mail (false-positive regressions)", () => {
  // Each case here was refused by an earlier version of the screen, found by
  // running it over the mail a real new customer sends in their first week.
  // Several of them also auto-paused the workspace. The incident payloads above
  // must keep blocking; these must keep sending.
  const acme = { fromEmail: "hi@acme.com", fromName: "Acme", sendingDomain: "acme.com", text: null };

  describe("on the shared sandbox domain", () => {
    const SHARED = "sandbox.day3mail.test";
    beforeEach(() => {
      process.env.SHARED_SANDBOX_DOMAIN = SHARED;
    });
    afterEach(() => {
      delete process.env.SHARED_SANDBOX_DOMAIN;
    });
    const onShared = { fromEmail: `acme@${SHARED}`, fromName: "Acme", sendingDomain: SHARED, text: null };

    it("a free-tier newsletter linking the user's own site is not impersonation", () => {
      const review = screenTransactionalContent({
        ...onShared,
        subject: "Our first newsletter",
        html: `<p>Here is what we shipped.</p><a href="https://acme.com/changelog">Changelog</a>`,
      });
      expect(review.categories).not.toContain("brand_impersonation");
      expect(review.riskLevel).toBe("low");
    });

    it("a free-tier welcome email saying 'log in to your account' is not a phishing pair", () => {
      const review = screenTransactionalContent({
        ...onShared,
        subject: "Welcome to Acme",
        html: `<p>Log in to your account to get started.</p>
               <a href="https://acme.com/login">Log in</a>
               <a href="https://acme-preview.vercel.app">Try the preview</a>`,
      });
      expect(review.categories).not.toContain("phishing_pair");
      expect(review.riskLevel).not.toBe("blocked");
    });

    it("still refuses a sign-in ask behind a funnel builder", () => {
      const review = screenTransactionalContent({
        ...onShared,
        subject: "Confirm your billing",
        html: `<p>Please confirm your billing and payment information.</p>
               <a href="https://x.myclickfunnels.com/pay">Confirm</a>`,
      });
      expect(review.categories).toContain("phishing_pair");
    });
  });

  it("a verify email pointing at the sender's own vercel.app app sends", () => {
    const review = screenTransactionalContent({
      ...acme,
      subject: "Verify your email",
      html: `<p>Please verify your account to finish signing up.</p>
             <a href="https://acme.vercel.app/verify?token=abc">Verify</a>`,
    });
    expect(review.categories).not.toContain("disposable_cta");
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("docs on the sender's own github.io are not a throwaway page", () => {
    const review = screenTransactionalContent({
      ...acme,
      fromEmail: "hi@getacme.com",
      sendingDomain: "getacme.com",
      subject: "Welcome",
      html: `<p>Sign in to your account, then read the docs.</p>
             <a href="https://acme.github.io/docs">Docs</a>`,
    });
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("a vercel.app page that is not the sender's still pairs with a credential ask", () => {
    // Someone else's app host is still a throwaway page to this sender, and the
    // From name is deliberately not what makes it "own".
    const review = screenTransactionalContent({
      fromEmail: "news@globalcitiys.com",
      fromName: "HotDoc",
      sendingDomain: "globalcitiys.com",
      text: null,
      subject: "Please confirm your billing",
      html: `<p>Please sign in to your account and confirm your billing.</p>
             <a href="https://hotdoc.vercel.app/login">Sign in</a>`,
    });
    expect(review.categories).toContain("phishing_pair");
  });

  it("a branded sending domain (getacme.com) linking acme.io is not impersonation", () => {
    const review = screenTransactionalContent({
      ...acme,
      fromEmail: "hi@getacme.com",
      sendingDomain: "getacme.com",
      subject: "Verify your account",
      html: `<p>Please verify your account.</p><a href="https://app.acme.io/verify">Verify</a>`,
    });
    expect(review.categories).not.toContain("brand_impersonation");
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("a free-form lookalike sending domain is still impersonation", () => {
    const review = screenTransactionalContent({
      ...HOTDOC_PHISH,
      fromEmail: "news@hotdoc-billing.com",
      sendingDomain: "hotdoc-billing.com",
    });
    expect(review.categories).toContain("brand_impersonation");
    expect(review.riskLevel).toBe("blocked");
  });

  it("a dunning email that warns of suspension sends", () => {
    const review = screenTransactionalContent({
      ...acme,
      subject: "Your payment failed",
      html: `<p>We couldn't charge your card. Please update your payment information or your account will be suspended.</p>
             <a href="https://billing.stripe.com/p/session/abc">Update card</a>`,
    });
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("'confirm your password change' is not blocked", () => {
    const review = screenTransactionalContent({
      ...acme,
      subject: "Your password was changed",
      html: `<p>To confirm your password change, no action is needed.</p><a href="https://acme.com/security">Security</a>`,
    });
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("an account threat behind a throwaway page is still a phishing pair", () => {
    const review = screenTransactionalContent({
      ...acme,
      subject: "Action required",
      html: `<p>Your account will be suspended.</p><a href="https://x.myclickfunnels.com/keep">Keep my account</a>`,
    });
    expect(review.categories).toContain("phishing_pair");
  });

  it("developer vocabulary is not a prohibited industry", () => {
    const review = screenTransactionalContent({
      ...acme,
      subject: "September product update",
      html: `<p>We moved token signing to the Web Crypto API (crypto.subtle) and we're betting on edge functions.
             Share files with AirDrop — we hit the jackpot with this release.</p>`,
    });
    expect(review.categories).not.toContain("prohibited_industry");
    expect(review.riskLevel).not.toBe("blocked");
  });

  it("the real promotions are still prohibited", () => {
    for (const html of [
      "<p>Start crypto trading today.</p>",
      "<p>Best sports betting odds.</p>",
      "<p>Play online poker now.</p>",
    ]) {
      const review = screenTransactionalContent({ ...acme, subject: "Offer", html });
      expect(review.riskLevel).toBe("blocked");
    }
  });
});

describe("content fingerprint", () => {
  it("is stable across per-recipient variation", () => {
    // A password reset differs on every send: different token, different
    // expiry, different name. If each of those were a new fingerprint the
    // cache would never hit and every reset email would pay for a model call.
    const a = contentFingerprint({
      subject: "Reset your password",
      fromEmail: "noreply@acme.com",
      fromName: "Acme",
      sendingDomain: "acme.com",
      html: `<p>Hi alice@example.com, your code is 448210.</p><a href="https://acme.com/r?token=aaaaaaaaaaaaaaaaaaaa">Reset</a>`,
      text: null,
    });
    const b = contentFingerprint({
      subject: "Reset your password",
      fromEmail: "noreply@acme.com",
      fromName: "Acme",
      sendingDomain: "acme.com",
      html: `<p>Hi bob@example.com, your code is 913772.</p><a href="https://acme.com/r?token=bbbbbbbbbbbbbbbbbbbb">Reset</a>`,
      text: null,
    });
    expect(a).toBe(b);
  });

  it("is stable across the name after a greeting", () => {
    const base = {
      subject: "Reset your password",
      fromEmail: "noreply@acme.com",
      fromName: "Acme",
      sendingDomain: "acme.com",
      text: null,
    };
    const a = contentFingerprint({ ...base, html: "<p>Hi Alice, reset your password below.</p>" });
    const b = contentFingerprint({ ...base, html: "<p>Hi Bob, reset your password below.</p>" });
    expect(a).toBe(b);
  });

  it("changes when the words change", () => {
    const base = {
      subject: "Reset your password",
      fromEmail: "noreply@acme.com",
      fromName: "Acme",
      sendingDomain: "acme.com",
      text: null,
    };
    const a = contentFingerprint({ ...base, html: "<p>Reset your password.</p>" });
    const b = contentFingerprint({ ...base, html: "<p>Confirm your billing details.</p>" });
    expect(a).not.toBe(b);
  });

  it("changes when the link host changes", () => {
    // The normaliser erases query strings; it must NOT erase where a link
    // points, or an attacker could swap the destination for free.
    const base = {
      subject: "Sign in",
      fromEmail: "noreply@acme.com",
      fromName: "Acme",
      sendingDomain: "acme.com",
      text: null,
    };
    const a = contentFingerprint({ ...base, html: `<a href="https://acme.com/go">Go</a>` });
    const b = contentFingerprint({ ...base, html: `<a href="https://evil.example/go">Go</a>` });
    expect(a).not.toBe(b);
  });
});

describe("review cache", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
  });

  it("stores a verdict once and reuses it", async () => {
    const account = await seedAccount(db);
    const first = await reviewAndStoreContent(db, account, HOTDOC_PHISH, undefined);
    expect(first.riskLevel).toBe("blocked");

    const second = await reviewAndStoreContent(db, account, HOTDOC_PHISH, undefined);
    expect(second.id).toBe(first.id);

    const all = await db.select().from(contentReviews).where(eq(contentReviews.accountId, account.id));
    expect(all).toHaveLength(1);
  });

  it("scopes verdicts per account", async () => {
    // One tenant's blocked content must not become another tenant's cached
    // verdict — the fingerprint is derived from body text, so a shared cache
    // would let an account probe what a different account has been sending.
    const a = await seedAccount(db);
    const b = await seedAccount(db);
    await reviewAndStoreContent(db, a, HOTDOC_PHISH, undefined);

    const fingerprint = contentFingerprint(HOTDOC_PHISH);
    expect(await findContentReview(db, a.id, fingerprint)).not.toBeNull();
    expect(await findContentReview(db, b.id, fingerprint)).toBeNull();
  });

  it("pauses a new account on its first blocked verdict", async () => {
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: new Date().toISOString(),
    });
    await reviewAndStoreContent(db, account, HOTDOC_PHISH, undefined);

    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.riskStatus).toBe("paused");
    expect(after!.sendingEnabled).toBe(false);
    expect(after!.pausedReason).toMatch(/pre-send review blocked/);
  });

  it("does not pause an established account on a blocked verdict", async () => {
    // A 422 and an admin-queue row, not a pause: an established customer whose
    // migrated template trips the reviewer must not lose their whole account.
    const account = await seedAccount(db); // rampLiftedAt set by the helper
    await reviewAndStoreContent(db, account, HOTDOC_PHISH, undefined);

    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.riskStatus).toBe("normal");
    expect(after!.sendingEnabled).toBe(true);
  });

  it("enforceBlockedVerdict flips an account exactly once", async () => {
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: new Date().toISOString(),
    });
    const soft = { id: "cvw_y", riskLevel: "blocked", summary: "s", subject: "t", hardBlock: false };
    // A model or keyword verdict never pauses, even a brand new account.
    expect(await enforceBlockedVerdict(db, account, soft)).toBe(false);
    const verdict = { id: "cvw_x", riskLevel: "blocked", summary: "s", subject: "t", hardBlock: true };
    expect(await enforceBlockedVerdict(db, account, verdict)).toBe(true);
    const paused = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(await enforceBlockedVerdict(db, paused!, verdict)).toBe(false);
  });

  it("survives a concurrent first review of the same content", async () => {
    const account = await seedAccount(db);
    const [x, y] = await Promise.all([
      reviewAndStoreContent(db, account, HOTDOC_PHISH, undefined),
      reviewAndStoreContent(db, account, HOTDOC_PHISH, undefined),
    ]);
    expect(x.id).toBe(y.id);
    const all = await db.select().from(contentReviews).where(eq(contentReviews.accountId, account.id));
    expect(all).toHaveLength(1);
  });
});

describe("new-account send ramp", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
  });

  const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

  it("caps a brand new account well below its plan limit", async () => {
    // The exact shape of the incident: a paid plan bought minutes after
    // signup. The plan says 100,000; day one says 250.
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: nowMinus(0),
      monthlyEmailLimit: 100_000,
    });
    expect(rampDailyLimit(account)).toBe(250);

    const granted = await reserveQuota(db, account.id, 10_000);
    expect(granted).toBe(250);

    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.dailySentCount).toBe(250);
    // The plan counter only moved by what was actually granted.
    expect(after!.monthlyEmailSentCount).toBe(250);
  });

  it("relaxes as the account ages and lifts entirely after two weeks", async () => {
    const day2 = await seedAccount(db, { rampLiftedAt: null, createdAt: daysAgo(2) });
    expect(rampDailyLimit(day2)).toBe(2_000);

    const day5 = await seedAccount(db, { rampLiftedAt: null, createdAt: daysAgo(5) });
    expect(rampDailyLimit(day5)).toBe(10_000);

    const old = await seedAccount(db, { rampLiftedAt: null, createdAt: daysAgo(30) });
    expect(rampDailyLimit(old)).toBeNull();
    expect(rampRemaining(old)).toBeNull();

    const granted = await reserveQuota(db, old.id, 9_000);
    expect(granted).toBe(9_000);
  });

  it("lets an operator lift the ramp", async () => {
    const account = await seedAccount(db, {
      rampLiftedAt: new Date().toISOString(),
      createdAt: nowMinus(0),
      monthlyEmailLimit: 100_000,
    });
    expect(rampDailyLimit(account)).toBeNull();
    expect(await reserveQuota(db, account.id, 10_000)).toBe(10_000);
  });

  it("still enforces the plan limit under the ramp", async () => {
    // The ramp only ever LOWERS the ceiling. It must never grant more than the
    // plan does, or it becomes a second meter (AGENTS.md: one ledger).
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: daysAgo(30),
      monthlyEmailLimit: 100,
    });
    expect(await reserveQuota(db, account.id, 5_000)).toBe(100);
  });

  it("resets the daily counter on a new UTC day", async () => {
    const account = await seedAccount(db, { rampLiftedAt: null, createdAt: daysAgo(1) });
    const today = new Date();
    const tomorrow = new Date(today.getTime() + 86_400_000);

    expect(await reserveQuota(db, account.id, 2_000, undefined, today)).toBe(2_000);
    expect(await reserveQuota(db, account.id, 100, undefined, today)).toBe(0);
    // A new day starts from zero without any scheduled reset having to run.
    expect(await reserveQuota(db, account.id, 100, undefined, tomorrow)).toBe(100);
  });

  it("credits the daily counter when a reservation is released", async () => {
    const account = await seedAccount(db, { rampLiftedAt: null, createdAt: nowMinus(0) });
    await reserveQuota(db, account.id, 250);
    await releaseReservation(db, account.id, 100);

    const after = await db.query.accounts.findFirst({ where: eq(accounts.id, account.id) });
    expect(after!.dailySentCount).toBe(150);
    // Abandoned reservations must not eat a young account's ramp.
    expect(await reserveQuota(db, account.id, 250)).toBe(100);
  });

  it("explains the ramp rather than telling a young account to upgrade", async () => {
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: nowMinus(0),
      monthlyEmailLimit: 100_000,
    });
    await reserveQuota(db, account.id, 500);

    const reason = await quotaBlockReason(db, account.id);
    expect(reason.limitedBy).toBe("ramp");
    // Upgrading would not help, so the message must not suggest it.
    expect(reason.message).not.toMatch(/upgrade/i);
  });

  it("reports a plan block as a plan block", async () => {
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: daysAgo(30),
      monthlyEmailLimit: 10,
    });
    await reserveQuota(db, account.id, 10);
    const reason = await quotaBlockReason(db, account.id);
    expect(reason.limitedBy).toBe("plan");
    expect(reason.message).toBeNull();
  });

  it("names the ramp only when the plan could have covered the request", async () => {
    // Day one, 245 sent: the ramp (250) has 5 left and the plan has 55.
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: nowMinus(0),
      monthlyEmailLimit: 300,
    });
    expect(await reserveQuota(db, account.id, 245)).toBe(245);

    const reason = await quotaBlockReason(db, account.id, new Date(), 10);
    expect(reason.limitedBy).toBe("ramp");
    expect(reason.message).toMatch(/250-email ceiling/);
  });

  it("says the plan ran out when it did, even if the ramp is short as well", async () => {
    // Day one, 245 sent: the ramp has 5 left, but the plan only has 3. Telling
    // this customer to wait for midnight UTC would be wrong: they would wait
    // and still be refused.
    const account = await seedAccount(db, {
      rampLiftedAt: null,
      createdAt: nowMinus(0),
      monthlyEmailLimit: 248,
    });
    expect(await reserveQuota(db, account.id, 245)).toBe(245);

    const reason = await quotaBlockReason(db, account.id, new Date(), 10);
    expect(reason.limitedBy).toBe("plan");
    expect(reason.message).toBeNull();
  });

  it("weighs a sandbox account against the sandbox allowance, not its zero plan limit", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const sandbox = {
      plan: "free_org",
      monthlyEmailLimit: 0,
      rampLiftedAt: null,
      createdAt: nowMinus(0),
      dailySentCount: 245,
      dailySentDate: today,
    };
    // Allowance left (10 of 100 used), ramp short: the ramp is what bit.
    const roomy = await seedAccount(db, { ...sandbox, monthlyEmailSentCount: 10 });
    expect((await quotaBlockReason(db, roomy.id, new Date(), 10)).limitedBy).toBe("ramp");

    // Allowance spent (95 of 100 used): that is the answer, whatever the ramp says.
    const spent = await seedAccount(db, { ...sandbox, monthlyEmailSentCount: 95 });
    const reason = await quotaBlockReason(db, spent.id, new Date(), 10);
    expect(reason.limitedBy).toBe("plan");
    expect(reason.message).toBeNull();
  });
});

// seedAccount sets createdAt itself, so ramp tests need an explicit timestamp.
function nowMinus(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

describe("risk engine still reads campaigns the same way", () => {
  it("keeps the existing deterministic categories working", () => {
    const review = runDeterministicRiskChecks({
      subject: "Re: your invoice",
      htmlBody: `<a href="https://bit.ly/x">click</a>`,
      textBody: null,
      fromEmail: "a@b.com",
      fromName: "Acme",
      sendingDomain: "b.com",
    });
    expect(review.categories).toContain("misleading_subject");
    expect(review.categories).toContain("link_mismatch");
  });
});
