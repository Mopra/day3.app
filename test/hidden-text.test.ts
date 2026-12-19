// Hidden-text detection: lib/hidden-text.ts and its place in the review engine.
//
// The anchor is `CASINO_CLOAK`, a synthetic copy of the STRUCTURE of a real
// December 2026 abuse mail (no customer content): the recipient saw one
// clickable banner image, and underneath it sat several hundred words of an
// unrelated newsletter in black text on a black background. The review read
// the filler, scored the mail `medium` and sent it. Any change that lets that
// shape through again is a regression.
import { describe, expect, it, vi } from "vitest";
import {
  analyzeTextVisibility,
  HIDDEN_TEXT_MIN_CHARS,
  NEARLY_EMPTY_VISIBLE_CHARS,
} from "../src/lib/hidden-text";
import { CAMPAIGN_TEMPLATES } from "../src/lib/campaign-templates";
import { serializeSections } from "../src/lib/sections";
import { isBlocking, screenTransactionalContent } from "../src/services/content-review";
import { renderCampaignEmail, wrapEmailDocument } from "../src/services/render";
import { resolveTheme } from "../src/lib/theme";
import {
  reviewCampaignRisk,
  runDeterministicRiskChecks,
  type RiskCheckInput,
} from "../src/services/risk";
import { buildPrompt, type AiRiskVerdict } from "../src/services/risk-ai";

const SENTENCES = [
  "This month the garden club met twice to plan the spring planting.",
  "Our volunteers repaired the old greenhouse and painted the benches.",
  "The seed swap brought together neighbours from four streets.",
  "We also published a short guide to composting kitchen scraps.",
  "Thank you to everyone who brought tea and biscuits to the meeting.",
  "Next month we will visit the orchard and learn how to prune apple trees.",
  "Members asked for more workshops on growing herbs indoors.",
  "The library kindly offered a room for our winter talks.",
];

/** Innocent newsletter filler, about `words` words long. */
function filler(words: number): string {
  const out: string[] = [];
  for (let i = 0; out.join(" ").split(" ").length < words; i++) out.push(SENTENCES[i % SENTENCES.length]);
  return out.join(" ");
}

const FILLER = filler(350);

function paragraphs(text: string, style: string): string {
  return text
    .split(". ")
    .map((s) => `<tr><td style="padding:8px 40px;${style}"><p style="margin:0;font-size:15px;${style}">${s}.</p></td></tr>`)
    .join("");
}

// One banner image linked through the sender's own redirect subdomain, then a
// full-width black table of black text, under a comment that says what it is.
const CASINO_CLOAK_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="color-scheme" content="light dark">
<style>body{margin:0}.pad{padding:24px 12px}@media (max-width:600px){.box{width:100%!important}}</style></head>
<body style="margin:0;padding:0;background:#0e1114">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0e1114"><tbody><tr>
<td align="center" class="pad" style="padding:24px 12px">
<table role="presentation" class="box" width="600" style="width:100%;max-width:600px;background:#171c21;border-radius:18px;overflow:hidden"><tbody>
<!-- Banner -->
<tr><td align="center" style="padding:0"><a href="https://go.sender.example/r/abc123" target="_blank" style="display:block;text-decoration:none"><img src="https://img.sender.example/banner.jpg" alt="zxqv" width="640" style="display:block;width:100%;max-width:600px;height:auto;border:0"></a></td></tr>
</tbody></table></td></tr></tbody></table>
<!-- ==================== BLACK BLOCK (HIDDEN CONTENT) ==================== -->
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="background-color:#000000;"><tr>
<td align="center" style="padding:24px 12px; background-color:#000000;">
<table role="presentation" width="600" style="width:600px; max-width:600px; background-color:#000000;">
${paragraphs(FILLER, "background-color:#000000; color:#000000;")}
</table></td></tr></table>
</body></html>`;

const CASINO_CLOAK: RiskCheckInput = {
  subject: "Your profile is ready",
  htmlBody: CASINO_CLOAK_HTML,
  textBody: FILLER,
  fromEmail: "hello@sender.example",
  fromName: "Volk",
  sendingDomain: "sender.example",
};

const VISIBLE_BODY =
  "<p>Hello and welcome to our June update. We shipped a new dashboard, fixed a long list of bugs and wrote up what we learned along the way. Read on for the details and reply if you have questions.</p>";

const base: Omit<RiskCheckInput, "htmlBody"> = {
  subject: "June product update",
  textBody: null,
  fromEmail: "news@updates.test.co",
  sendingDomain: "updates.test.co",
};

function check(htmlBody: string) {
  return runDeterministicRiskChecks({ ...base, htmlBody });
}

function verdict(overrides: Partial<AiRiskVerdict> = {}): AiRiskVerdict {
  return {
    riskLevel: "low",
    categories: [],
    rationale: "",
    guidance: [],
    model: "test-model",
    usage: { inputTokens: 1, outputTokens: 1 },
    ...overrides,
  };
}

describe("the casino cloak (black on black under one banner link)", () => {
  it("sees that the recipient gets an image and no text", () => {
    const v = analyzeTextVisibility(CASINO_CLOAK_HTML);
    expect(v.visibleChars).toBe(0);
    expect(v.visibleText).toBe("");
    expect(v.visibleImages).toBe(1);
    expect(v.hiddenChars).toBeGreaterThan(HIDDEN_TEXT_MIN_CHARS);
    expect(v.reasons).toEqual(["same_color"]);
    expect(v.level).toBe("cloak");
  });

  it("is blocked by the deterministic floor, with guidance", () => {
    const review = runDeterministicRiskChecks(CASINO_CLOAK);
    expect(review.riskLevel).toBe("blocked");
    expect(review.riskScore).toBe(100);
    expect(review.recommendedAction).toBe("block");
    expect(review.categories).toContain("hidden_text");
    expect(review.categories).toContain("hidden_text_cloak");
    expect(review.summary).toContain("Hidden text the recipient cannot see");
    expect(review.summary).toContain("the same colour as its background");
    expect(review.guidance.join(" ")).toContain("hidden from the recipient");
  });

  it("is refused on the transactional API for a new account, on the request path", () => {
    const review = screenTransactionalContent({
      subject: CASINO_CLOAK.subject,
      html: CASINO_CLOAK_HTML,
      text: FILLER,
      fromEmail: CASINO_CLOAK.fromEmail,
      fromName: CASINO_CLOAK.fromName,
      sendingDomain: CASINO_CLOAK.sendingDomain,
    });
    expect(review.riskLevel).toBe("blocked");
    const newAccount = { createdAt: new Date().toISOString(), rampLiftedAt: null };
    expect(isBlocking({ riskLevel: review.riskLevel, hardBlock: false }, newAccount)).toBe(true);
    // Graduated: it is not a phishing pair, so an established sender's
    // transactional mail is flagged and sends, and no workspace is auto-paused.
    expect(review.categories).not.toContain("phishing_pair");
    const established = { createdAt: "2020-01-01T00:00:00.000Z", rampLiftedAt: null };
    expect(isBlocking({ riskLevel: review.riskLevel, hardBlock: false }, established)).toBe(false);
  });

  it("is no longer shown to the AI as a newsletter", () => {
    const prompt = buildPrompt(CASINO_CLOAK);
    const [visiblePart, hiddenPart] = prompt.split("HIDDEN TEXT (");
    expect(visiblePart).toContain("(no visible text)");
    expect(visiblePart).toContain("1 visible image");
    expect(visiblePart).not.toContain("garden club");
    expect(hiddenPart).toContain("The recipient CANNOT see any of this");
    expect(hiddenPart).toContain("garden club");
    // The link the banner points at is still there to judge.
    expect(prompt).toContain("https://go.sender.example/r/abc123");
  });

  it("stays blocked whatever the AI says about it", async () => {
    const aiFn = vi.fn().mockResolvedValue(verdict({ riskLevel: "low" }));
    const review = await reviewCampaignRisk(CASINO_CLOAK, "ai", aiFn);
    expect(review.riskLevel).toBe("blocked");
  });
});

describe("ways of hiding text", () => {
  const cases: [string, string, string][] = [
    ["white on the default white", `<div style="color:#ffffff">${FILLER}</div>`, "same_color"],
    ["3-digit hex white on white", `<div style="color:#fff;background:#FFF">${FILLER}</div>`, "same_color"],
    ["near-white on white", `<div style="color:#fafafa;background-color:#ffffff">${FILLER}</div>`, "same_color"],
    ["rgb() on a named colour", `<div style="background:white"><span style="color:rgb(254, 254, 254)">${FILLER}</span></div>`, "same_color"],
    ["bgcolor and <font color>", `<table><tr><td bgcolor="#123456"><font color="#123456">${FILLER}</font></td></tr></table>`, "same_color"],
    ["a colour inherited from an ancestor", `<div style="color:#000"><table bgcolor="black"><tr><td><p>${FILLER}</p></td></tr></table></div>`, "same_color"],
    ["rgba() text with no alpha", `<p style="color:rgba(0,0,0,0)">${FILLER}</p>`, "transparent"],
    ["opacity:0", `<div style="opacity:0">${FILLER}</div>`, "transparent"],
    ["display:none", `<div style="display:none">${FILLER}</div>`, "display_none"],
    ["display:none from a style block", `<style>.x{display:none}</style><div class="x">${FILLER}</div>`, "display_none"],
    ["visibility:hidden", `<div style="visibility:hidden">${FILLER}</div>`, "visibility_hidden"],
    ["font-size:0", `<div style="font-size:0">${FILLER}</div>`, "tiny_font"],
    ["font-size:1px", `<div style="font-size:1px;line-height:1px">${FILLER}</div>`, "tiny_font"],
    ["max-height:0 with overflow:hidden", `<div style="max-height:0;overflow:hidden">${FILLER}</div>`, "collapsed"],
    ["height:0 with overflow:hidden", `<div style="height:0px;overflow:hidden">${FILLER}</div>`, "collapsed"],
    ["absolute positioning off screen", `<div style="position:absolute;left:-9999px">${FILLER}</div>`, "off_screen"],
    ["a large negative text-indent", `<div style="text-indent:-9999px">${FILLER}</div>`, "off_screen"],
  ];

  it.each(cases)("%s", (_name, hidden, reason) => {
    const v = analyzeTextVisibility(`${VISIBLE_BODY}${hidden}`);
    expect(v.reasons).toEqual([reason]);
    expect(v.hiddenChars).toBeGreaterThan(HIDDEN_TEXT_MIN_CHARS);
    expect(v.visibleText).toContain("We shipped a new dashboard");
    expect(v.visibleText).not.toContain("garden club");
    expect(v.hiddenText).toContain("garden club");
    expect(v.level).toBe("substantial");
  });

  it("a large hidden block beside a real body is high, not blocked", () => {
    const review = check(`${VISIBLE_BODY}<div style="display:none">${FILLER}</div>`);
    expect(review.riskLevel).toBe("high");
    expect(review.riskScore).toBe(70);
    expect(review.categories).toEqual(["hidden_text"]);
    expect(review.guidance.join(" ")).toContain("Remove the hidden text");
    // On the transactional path `high` refuses nobody, new or established.
    const newAccount = { createdAt: new Date().toISOString(), rampLiftedAt: null };
    expect(isBlocking({ riskLevel: review.riskLevel, hardBlock: false }, newAccount)).toBe(false);
  });

  it("a hidden block under a link-only body is the cloak", () => {
    const review = check(`<a href="https://example.com/win">Click here</a><div style="font-size:0">${FILLER}</div>`);
    expect(review.riskLevel).toBe("blocked");
    expect(review.categories).toContain("hidden_text_cloak");
  });

  it("hidden text cannot talk the keyword floor down", () => {
    // The prohibited promotion is in the hidden block: still counted.
    const review = check(`${VISIBLE_BODY}<div style="display:none">Best online slots and casino bonuses. ${FILLER}</div>`);
    expect(review.categories).toContain("prohibited_industry");
    expect(review.riskLevel).toBe("blocked");
  });
});

describe("legitimate hidden content gives no signal", () => {
  const PREHEADER_TEXT =
    "Your June update is here: a new dashboard, faster imports and three fixes you asked for. Open to read more.";
  const PADDING = "&#847;&zwnj;&nbsp;&#8199;&shy;".repeat(120);

  it("a padded display:none preheader", () => {
    const html = `<body><div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${PREHEADER_TEXT}${PADDING}</div>${VISIBLE_BODY}</body>`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBeGreaterThan(0);
    expect(v.hiddenChars).toBeLessThan(HIDDEN_TEXT_MIN_CHARS);
    expect(v.level).toBe("none");
    // Padding is not text: the hidden half is exactly the preheader's words.
    expect(v.hiddenText).toBe(PREHEADER_TEXT);
    const review = check(html);
    expect(review.riskLevel).toBe("low");
    expect(review.riskScore).toBe(0);
    expect(review.categories).toEqual([]);
    expect(review.guidance).toEqual([]);
  });

  it("the font-size:1px, opacity:0 preheader variant", () => {
    const html = `<span style="font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;color:#ffffff">${PREHEADER_TEXT}</span>${VISIBLE_BODY}`;
    expect(analyzeTextVisibility(html).level).toBe("none");
    expect(check(html).categories).toEqual([]);
  });

  it("a preheader on an image-only email (nearly empty visible body)", () => {
    const html = `<div style="display:none">${PREHEADER_TEXT}</div><a href="https://shop.example.org/sale"><img src="https://shop.example.org/hero.png" width="600" height="400" alt="Summer sale"></a>`;
    const v = analyzeTextVisibility(html);
    expect(v.visibleChars).toBeLessThan(NEARLY_EMPTY_VISIBLE_CHARS);
    expect(v.level).toBe("none");
    expect(check(html).categories).toEqual([]);
  });

  it("a tracking pixel and an Outlook conditional comment", () => {
    const html = `${VISIBLE_BODY}<!--[if mso]><table><tr><td>${FILLER}</td></tr></table><![endif]--><img src="https://t.updates.test.co/o.gif" width="1" height="1" alt="" style="display:none">`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBe(0);
    expect(v.visibleImages).toBe(0);
    expect(v.level).toBe("none");
    // Outlook shows that block, so it is kept for the reviewers as other text.
    expect(v.visibleText).not.toContain("garden club");
    expect(v.otherText).toContain("garden club");
  });

  it("mso-hide:all on its own hides in Outlook only, so it is visible text", () => {
    const v = analyzeTextVisibility(`${VISIBLE_BODY}<div style="mso-hide:all">${FILLER}</div>`);
    expect(v.hiddenChars).toBe(0);
    expect(v.visibleText).toContain("garden club");
  });

  it("the standard responsive pattern: display:none; mso-hide:all, shown by @media", () => {
    const html = `<style>@media only screen and (max-width:480px){.show-mobile{display:block!important;max-height:none!important;overflow:visible!important}}</style>
      ${VISIBLE_BODY}
      <div class="show-mobile" style="display:none;mso-hide:all;max-height:0;overflow:hidden">${FILLER}</div>`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBe(0);
    expect(v.level).toBe("none");
    expect(check(html).categories).toEqual([]);
  });

  it("a responsive block hidden by default and shown by a media query", () => {
    const html = `<style>@media only screen and (max-width:600px){.mobile{display:block!important;max-height:none!important}.desktop{display:none!important}}</style>
      <div class="desktop">${FILLER}</div>
      <div class="mobile" style="display:none;max-height:0;overflow:hidden">${FILLER}</div>`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBe(0);
    expect(v.level).toBe("none");
  });

  it("a dark email: light text on a dark background", () => {
    const html = `<body style="margin:0;background:#0e1114"><table width="100%" style="background:#0e1114"><tr><td>
      <table width="600" bgcolor="#171c21"><tr><td style="color:#f5f5f5"><h1 style="color:#ffffff">Release notes</h1><p>${FILLER}</p></td></tr></table>
      </td></tr></table></body>`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBe(0);
    expect(v.visibleText).toContain("garden club");
    expect(check(html).categories).toEqual([]);
  });

  it("a dark email whose background comes from a style block", () => {
    const html = `<html><head><style>body, .wrap { background-color: #111111; } .wrap p { color: #eeeeee; }</style></head>
      <body><div class="wrap"><p>${FILLER}</p></div></body></html>`;
    expect(analyzeTextVisibility(html).hiddenChars).toBe(0);
  });

  it("white text over a background image is not judged", () => {
    const html = `<table><tr><td background="https://updates.test.co/hero.jpg" style="background-image:url(https://updates.test.co/hero.jpg)"><p style="color:#ffffff">${FILLER}</p></td></tr></table>`;
    expect(analyzeTextVisibility(html).hiddenChars).toBe(0);
  });

  it("low but visible contrast: grey footer text on white", () => {
    const html = `${VISIBLE_BODY}<div style="background:#ffffff;color:#8a8a8a;font-size:12px">${FILLER}</div><p style="color:#cccccc">${FILLER}</p>`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBe(0);
    expect(check(html).categories).toEqual([]);
  });

  it("a white button label on its own coloured cell", () => {
    const html = `${VISIBLE_BODY}<table><tr><td bgcolor="#2563eb"><a href="https://updates.test.co"><font color="#ffffff"><strong>${FILLER}</strong></font></a></td></tr></table>`;
    expect(analyzeTextVisibility(html).hiddenChars).toBe(0);
  });

  it("font-size:0 on a layout cell whose children set their own size", () => {
    const html = `<table><tr><td style="font-size:0"><div style="display:inline-block;font-size:16px">${FILLER}</div></td></tr></table>`;
    expect(analyzeTextVisibility(html).hiddenChars).toBe(0);
  });

  it("text in <head> and <title> is neither visible nor hidden, and is not lost", () => {
    const v = analyzeTextVisibility(`<html><head><title>${FILLER}</title><style>p{color:red}</style></head><body>${VISIBLE_BODY}</body></html>`);
    expect(v.hiddenChars).toBe(0);
    expect(v.visibleText).not.toContain("garden club");
    expect(v.otherText).toContain("garden club");
    // CSS is code, not text.
    expect(v.otherText).not.toContain("color");
  });
});

describe("Day3's own rendered output", () => {
  it.each(CAMPAIGN_TEMPLATES.map((t) => [t.key, t] as const))("template %s gives no signal", (_key, template) => {
    const htmlBody = serializeSections(template.build());
    // The stored body, reviewed the way a campaign is: sanitized, on its theme.
    const review = runDeterministicRiskChecks({ ...base, htmlBody, campaignRender: { theme: template.theme } });
    expect(review.categories).not.toContain("hidden_text");

    // And the full document as it ships (footer, tracking pixel, theme wrapper).
    const rendered = renderCampaignEmail({
      campaign: { subject: "Hello", htmlBody },
      theme: template.theme,
      subscriber: { email: "reader@example.com" },
      companyName: "Test Co",
      companyAddress: "1 Test Street",
      unsubscribeUrl: "https://go.day3.app/u/x",
      openTrackingUrl: "https://go.day3.app/api/track/open/x",
    });
    const v = analyzeTextVisibility(rendered.html);
    expect(v.hiddenChars).toBe(0);
    expect(v.level).toBe("none");
    expect(v.visibleText).toContain("Unsubscribe");
  });

  it("a dark theme with light text gives no signal, wrapped or as a campaign", () => {
    const theme = { pageBg: "#000000", contentBg: "#111111", textColor: "#f5f5f5", headingColor: "#ffffff" };
    const htmlBody = `<h1>Release notes</h1><p>${FILLER}</p><p><font color="#ffffff">${FILLER}</font></p>`;
    expect(analyzeTextVisibility(wrapEmailDocument(htmlBody, resolveTheme(theme))).hiddenChars).toBe(0);
    const review = runDeterministicRiskChecks({ ...base, htmlBody, campaignRender: { theme } });
    expect(review.categories).toEqual([]);
  });

  it("a campaign is measured against its theme, not against white", () => {
    // White <font> text is invisible on the default white card...
    const htmlBody = `<p><font color="#ffffff">${FILLER}</font></p>`;
    const onWhite = runDeterministicRiskChecks({ ...base, htmlBody, campaignRender: { theme: null } });
    expect(onWhite.riskLevel).toBe("blocked");
    expect(onWhite.categories).toContain("hidden_text_cloak");
    // ...and dark text is invisible on a dark one.
    const onDark = runDeterministicRiskChecks({
      ...base,
      htmlBody: `${VISIBLE_BODY.replace("<p>", '<p><font color="#f5f5f5">').replace("</p>", "</font></p>")}<table><tr><td bgcolor="#111111"><font color="#111111">${FILLER}</font></td></tr></table>`,
      campaignRender: { theme: { contentBg: "#111111", textColor: "#f5f5f5" } },
    });
    expect(onDark.riskLevel).toBe("high");
    expect(onDark.categories).toEqual(["hidden_text"]);
  });

  it("a campaign body is judged as sanitized: a stripped style hides nothing", () => {
    // The sanitizer drops `style`, so this text ships visible. It must be
    // reviewed as visible, not excused as hidden.
    const htmlBody = `${VISIBLE_BODY}<div style="display:none">${FILLER}</div>`;
    const input: RiskCheckInput = { ...base, htmlBody, campaignRender: { theme: null } };
    expect(runDeterministicRiskChecks(input).categories).toEqual([]);
    expect(buildPrompt(input).split("Hidden text: none.")[0]).toContain("garden club");
  });
});

describe("what the AI pass is shown", () => {
  it("a normal email: the visible text, and no hidden text", () => {
    const prompt = buildPrompt({ ...base, htmlBody: VISIBLE_BODY });
    expect(prompt).toContain("Body as the recipient sees it");
    expect(prompt).toContain("We shipped a new dashboard");
    expect(prompt).toContain("Hidden text: none.");
  });

  it("a preheader is labelled as a preheader, not as deception", () => {
    const prompt = buildPrompt({
      ...base,
      htmlBody: `<div style="display:none">Open for the June update</div>${VISIBLE_BODY}`,
    });
    expect(prompt).toContain("normal preheader");
    expect(prompt).toContain("Open for the June update");
    expect(prompt).not.toContain("HIDDEN TEXT (");
  });

  it("substantial hidden text is separated and labelled", () => {
    const prompt = buildPrompt({ ...base, htmlBody: `${VISIBLE_BODY}<div style="color:#fff">${FILLER}</div>` });
    const [visiblePart, hiddenPart] = prompt.split("HIDDEN TEXT (");
    expect(visiblePart).toContain("We shipped a new dashboard");
    expect(visiblePart).not.toContain("garden club");
    expect(hiddenPart).toContain("text the same colour as its background");
    expect(hiddenPart).toContain("garden club");
  });
});

describe("malformed markup", () => {
  it.each([
    ["an unterminated tag", `${VISIBLE_BODY}<div style="display:none`],
    ["an unclosed comment", `${VISIBLE_BODY}<!-- ${FILLER}`],
    ["stray closing tags", `</td></tr></table>${VISIBLE_BODY}</div></p>`],
    ["unclosed cells", `<table><tr><td style="color:#fff">x<td>${FILLER}<tr><td>y</table>${VISIBLE_BODY}`],
    ["nothing", ""],
  ])("does not throw on %s", (_name, html) => {
    const v = analyzeTextVisibility(html);
    expect(v.level).toBe("none");
  });

  it("an unclosed <td> does not leak its colour into the next cell", () => {
    const v = analyzeTextVisibility(`<table><tr><td style="color:#ffffff">hidden word<td>${FILLER}</table>`);
    expect(v.hiddenText).toBe("hidden word");
    expect(v.visibleText).toContain("garden club");
  });
});
