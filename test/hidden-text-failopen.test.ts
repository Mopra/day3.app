// The review must never depend on the hidden-text detector. If it throws, the
// body is reviewed as all visible and every other check still runs.
import { describe, expect, it, vi } from "vitest";

vi.mock("../src/lib/hidden-text", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/hidden-text")>();
  return {
    ...actual,
    analyzeTextVisibility: () => {
      throw new Error("detector exploded");
    },
  };
});
vi.mock("../src/lib/logger", () => ({ logger: { reportError: vi.fn(async () => {}) } }));

import { logger } from "../src/lib/logger";
import { reviewCampaignRisk, runDeterministicRiskChecks, textVisibility } from "../src/services/risk";
import { buildPrompt } from "../src/services/risk-ai";

const input = {
  subject: "Win big",
  htmlBody: `<p>Best casino bonuses!</p><div style="display:none">${"hidden words here ".repeat(60)}</div>`,
  textBody: null,
  fromEmail: "news@updates.example.org",
  sendingDomain: "updates.example.org",
};

describe("a thrown error inside the detector fails open", () => {
  it("reports the body as all visible and says so", () => {
    const v = textVisibility(input);
    expect(v.incomplete).toBe(true);
    expect(v.level).toBe("none");
    expect(v.hiddenChars).toBe(0);
    expect(v.visibleText).toContain("Best casino bonuses!");
    expect(v.visibleText).toContain("hidden words here");
    expect(logger.reportError).toHaveBeenCalled();
  });

  it("the deterministic floor still runs, without a hidden-text signal", () => {
    const review = runDeterministicRiskChecks(input);
    expect(review.categories).toContain("prohibited_industry");
    expect(review.categories).not.toContain("hidden_text");
    expect(review.riskLevel).toBe("blocked");
  });

  it("the AI pass still gets the whole text", async () => {
    expect(buildPrompt(input)).toContain("hidden words here");
    const aiFn = vi.fn().mockResolvedValue({
      riskLevel: "low",
      categories: [],
      rationale: "",
      guidance: [],
      model: "t",
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    const review = await reviewCampaignRisk({ ...input, htmlBody: "<p>A plain update.</p>", subject: "Hi" }, "ai", aiFn);
    expect(aiFn).toHaveBeenCalledOnce();
    expect(review.riskLevel).toBe("low");
  });
});
