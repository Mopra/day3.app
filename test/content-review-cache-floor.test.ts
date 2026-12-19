// Two guarantees around the transactional content cache.
//
// 1. A cached verdict is a floor, not a ceiling: the deterministic checks run
//    on a cache hit too, so a row written before a rule existed is escalated
//    the next time that body is sent. Escalate only, no AI call.
// 2. The linear rewrites that feed the content fingerprint return exactly what
//    the regexes they replaced returned, so no cached row is orphaned.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { Db } from "../src/db/client";
import { accounts, contentReviews } from "../src/db/schema";
import { newId, nowIso } from "../src/lib/ids";
import {
  contentFingerprint,
  eraseEmailAddresses,
  escalateCachedReview,
  findContentReview,
  isBlocking,
  reviewAndStoreContent,
  type TransactionalContent,
} from "../src/services/content-review";
import { extractImageSources, urlHost } from "../src/services/risk";
import { htmlToText } from "../src/services/risk-ai";
import { seedAccount, testDb } from "./helpers";

const SENTENCE = "The garden club met twice this month to plan the spring planting and repair the old greenhouse. ";
const FILLER = SENTENCE.repeat(12);
const VISIBLE_BODY =
  "<p>Hello and welcome to our June update. We shipped a new dashboard, fixed a long list of bugs and wrote up what we learned along the way. Read on for the details and reply if you have questions.</p>";

describe("a cached verdict is a floor, not a ceiling", () => {
  let db: Db;
  beforeEach(async () => {
    db = await testDb();
  });

  const cloaked: TransactionalContent = {
    subject: "Your profile is ready",
    html: `<a href="https://go.sender.example/r/1"><img src="https://img.sender.example/b.jpg" width="600"></a><table bgcolor="#000000"><tr><td><p style="color:#000000">${FILLER}</p></td></tr></table>`,
    text: null,
    fromEmail: "hello@sender.example",
    fromName: "Volk",
    sendingDomain: "sender.example",
  };
  const clean: TransactionalContent = {
    subject: "Your receipt",
    html: VISIBLE_BODY,
    text: null,
    fromEmail: "hello@sender.example",
    fromName: "Sender",
    sendingDomain: "sender.example",
  };

  // A row as it was written before the rule existed: reviewed by the AI.
  async function seedCached(accountId: string, content: TransactionalContent, riskLevel: string) {
    const now = nowIso();
    await db.insert(contentReviews).values({
      id: newId("cvw"),
      accountId,
      fingerprint: contentFingerprint(content),
      riskLevel,
      riskScore: riskLevel === "medium" ? 40 : 0,
      categoriesJson: JSON.stringify(riskLevel === "medium" ? ["aggressive_sales"] : []),
      summary: riskLevel === "medium" ? "AI review: reads like a promotional newsletter." : "No risk signals detected.",
      subject: content.subject,
      fromEmail: content.fromEmail,
      fromName: content.fromName ?? null,
      hardBlock: false,
      aiReview: "reviewed",
      trustTier: "new",
      createdAt: now,
      updatedAt: now,
    });
  }

  it("a cached medium row for a cloaked body is escalated to blocked on the next send", async () => {
    const account = await seedAccount(db, { rampLiftedAt: null, createdAt: new Date().toISOString() });
    await seedCached(account.id, cloaked, "medium");
    const aiFn = vi.fn();

    const review = await reviewAndStoreContent(db, account, cloaked, "ai", { aiFn });
    expect(review.riskLevel).toBe("blocked");
    expect(review.riskScore).toBe(100);
    expect(JSON.parse(review.categoriesJson ?? "[]")).toEqual(
      expect.arrayContaining(["aggressive_sales", "hidden_text", "hidden_text_cloak"]),
    );
    expect(review.summary).toContain("AI review: reads like a promotional newsletter.");
    expect(isBlocking(review, account)).toBe(true);
    // The deterministic floor only: no model call, and the row still says what
    // the AI did, so the review-trust counts are not distorted.
    expect(aiFn).not.toHaveBeenCalled();
    expect(review.aiReview).toBe("reviewed");
    expect(review.trustTier).toBe("new");
    // Graduated, not a hard block: the workspace is not auto-paused.
    expect(review.hardBlock).toBe(false);

    const rows = await db.select().from(contentReviews).where(eq(contentReviews.accountId, account.id));
    expect(rows).toHaveLength(1);
    const [after] = await db.select().from(accounts).where(eq(accounts.id, account.id));
    expect(after.riskStatus).toBe(account.riskStatus);
  });

  it("the request path's helper escalates the same row", async () => {
    const account = await seedAccount(db, { rampLiftedAt: null, createdAt: new Date().toISOString() });
    await seedCached(account.id, cloaked, "medium");
    const cached = await findContentReview(db, account.id, contentFingerprint(cloaked));
    expect(isBlocking(cached!, account)).toBe(false);
    const escalated = await escalateCachedReview(db, account, cached!, cloaked);
    expect(escalated.id).toBe(cached!.id);
    expect(escalated.riskLevel).toBe("blocked");
    expect(isBlocking(escalated, account)).toBe(true);
  });

  it("a cached clean row for clean content is untouched and triggers no AI call", async () => {
    const account = await seedAccount(db);
    await seedCached(account.id, clean, "low");
    const before = await findContentReview(db, account.id, contentFingerprint(clean));
    const aiFn = vi.fn();

    const review = await reviewAndStoreContent(db, account, clean, "ai", { aiFn });
    expect(aiFn).not.toHaveBeenCalled();
    expect(review).toEqual(before);
  });

  it("never lowers a stored verdict", async () => {
    // The AI rated this clean body medium. Today's floor says low: the row stays.
    const account = await seedAccount(db);
    await seedCached(account.id, clean, "medium");
    const before = await findContentReview(db, account.id, contentFingerprint(clean));
    const review = await escalateCachedReview(db, account, before!, clean);
    expect(review).toEqual(before);
    expect(review.riskLevel).toBe("medium");
  });
});

// The regexes are kept here as the reference.
describe("linear rewrites are output-identical to the regexes they replaced", () => {
  const oldImageSources = (html: string) => {
    const out: string[] = [];
    const re = /<img[^>]*\ssrc\s*=\s*["']([^"']+)["']/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) out.push(m[1]);
    return out;
  };
  const oldHtmlToText = (html: string) =>
    html
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/gi, " ")
      .replace(/&amp;/gi, "&")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
  const oldEraseEmails = (text: string) => text.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/g, "@");
  const oldUrlHost = (raw: string) => {
    try {
      const u = new URL(raw.trim());
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u.hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      return null;
    }
  };

  // A small deterministic generator: the same strings on every run.
  let seed = 20261219;
  const next = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed >>> 8;
  };
  const fuzz = (pieces: string[], maxLen: number) => {
    let out = "";
    const n = next() % maxLen;
    for (let i = 0; i < n; i++) out += pieces[next() % pieces.length];
    return out;
  };

  it("extractImageSources", () => {
    const pieces = ["<img", "<IMG", " src", "\tSRC ", "=", " = ", '"', "'", ">", "<", " ", "a.png", "x", "<p>", "alt=", "src=", "\n"];
    for (let i = 0; i < 6000; i++) {
      const html = fuzz(pieces, 24);
      expect(extractImageSources(html), JSON.stringify(html)).toEqual(oldImageSources(html));
    }
    const real = `<img alt="a>b" src="https://a.example/x.png"><IMG width=1 SRC = 'https://b.example/y.gif' src="z"><img src=""><img data-src="q" src="https://c.example/1">`;
    expect(extractImageSources(real)).toEqual(oldImageSources(real));
  });

  it("htmlToText", () => {
    const pieces = ["<style", "</style>", "<STYLE>", "<script", "</script>", "</SCRIPT>", "<", ">", "<>", "<p>", "</p>", "text ", "&amp;", "&nbsp;", "&#39;", " ", "\n", "a{b:c}", "</style"];
    for (let i = 0; i < 6000; i++) {
      const html = fuzz(pieces, 24);
      expect(htmlToText(html), JSON.stringify(html)).toBe(oldHtmlToText(html));
    }
  });

  it("eraseEmailAddresses", () => {
    const pieces = ["a", "bc", "9", ".", "-", "_", "%", "+", "@", "@@", ".com", ".c", ".co", " ", "x.y", String.fromCharCode(233), ",", "uk", "A"];
    for (let i = 0; i < 12000; i++) {
      const text = fuzz(pieces, 20).toLowerCase();
      expect(eraseEmailAddresses(text), JSON.stringify(text)).toBe(oldEraseEmails(text));
    }
    for (const text of ["mail jane.doe+tag@mail.example.co.uk, now", "a@b.c", "a@b.co1", "a@b.co.", "x@y.zz@q.rr", "@a.bb", "a@.bb", "a@b..cc", "a@b.cc.d.ee9"]) {
      expect(eraseEmailAddresses(text), text).toBe(oldEraseEmails(text));
    }
  });

  it("urlHost", () => {
    const pieces = ["http", "HTTPS", ":", "//", "a.example", "/x", " ", "\t", "\n", String.fromCharCode(160), "mailto:", "h", "ttp", "s", "?q=1", ".", "#f", "@", String.fromCharCode(1)];
    for (let i = 0; i < 6000; i++) {
      const raw = fuzz(pieces, 10);
      expect(urlHost(raw), JSON.stringify(raw)).toBe(oldUrlHost(raw));
    }
  });
});
