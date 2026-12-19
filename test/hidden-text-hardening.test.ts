// Hardening of the hidden-text detector and of the request path it runs on.
//
// The detector runs inline on POST /v1/emails, on bodies an attacker writes
// (up to 1 MB). So this file holds the hostile inputs that once took tens of
// seconds, the fail-open guarantees, and the "when it cannot know, it says
// visible" cases that once flagged honest mail.
import { describe, expect, it } from "vitest";
import { analyzeTextVisibility, HIDDEN_TEXT_MIN_CHARS } from "../src/lib/hidden-text";
import {
  contentFingerprint,
  screenTransactionalContent,
  type TransactionalContent,
} from "../src/services/content-review";
import { runDeterministicRiskChecks, type RiskCheckInput } from "../src/services/risk";
import { buildPrompt } from "../src/services/risk-ai";

const SENTENCE = "The garden club met twice this month to plan the spring planting and repair the old greenhouse. ";
const FILLER = SENTENCE.repeat(12);
const VISIBLE_BODY =
  "<p>Hello and welcome to our June update. We shipped a new dashboard, fixed a long list of bugs and wrote up what we learned along the way. Read on for the details and reply if you have questions.</p>";

const base: Omit<RiskCheckInput, "htmlBody"> = {
  subject: "June product update",
  textBody: null,
  fromEmail: "news@updates.example.org",
  sendingDomain: "updates.example.org",
};

const rep = (s: string, n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n);

// Generous: the point is "milliseconds, not minutes". Each of these took
// between 4 and 108 seconds at 250 KB before the fix.
const BOUND_MS = 500;

const HOSTILE: Record<string, (n: number) => string> = {
  "a long digit run in font-size": (n) => `<div style="font-size:${rep("1", n)}_">x</div>`,
  "nested attribute selectors": (n) => `<style>${rep("[a=", n)}{color:red}</style><p>x</p>`,
  "many 190-char attribute selectors": (n) => `<style>${rep(rep("[a=", 190) + "{color:red}", n)}</style><p>x</p>`,
  "a long digit run in a font shorthand": (n) => `<div style="font:${rep("1", n)}x">x</div>`,
  "a colour value padded with spaces": (n) => `<div style="color:a${rep(" ", n)}b">x</div>`,
  "a run of bangs before important": (n) => `<div style="color:${rep("! ", n)}b">x</div>`,
  "a whitespace run in a selector": (n) => `<style>a${rep(" ", n)}b{color:red}</style><p>x</p>`,
  "unclosed CSS comments": (n) => `<style>${rep("/*a", n)}</style><p>x</p>`,
  "400 descendant rules times many elements": (n) =>
    `<style>${Array.from({ length: 400 }, (_, i) => `div div div.c${i % 7} p{color:red}`).join("")}</style>${rep('<div class="c1"><p>', n)}`,
  "400 matching rules times many elements": (n) =>
    `<style>${rep("p{color:red;display:block;font-size:12px}", 400 * 41)}</style>${rep("<p>x</p>", n)}`,
  "nothing but open tags": (n) => rep("<a>", n),
  "deep nesting then stray closes": (n) => rep("<b>", 1200) + rep("</x>", n),
  "nothing but styled elements": (n) => rep('<p style="color:#fff;background:#000;font-size:12px">x</p>', n),
  "nothing but <": (n) => rep("<", n),
  "unclosed comments": (n) => rep("<!--a", n),
  "unclosed <style": (n) => rep("<style ", n),
  "repeated <style>": (n) => rep("<style>", n),
  "one rule with many selectors": (n) => `<style>${rep("a,", n)}b{color:red}</style>`,
  "unbalanced braces": (n) => `<style>${rep("{", n)}</style>`,
  "nested @media": (n) => `<style>${rep("@media (x){", n)}</style>`,
  "one tag with many attributes": (n) => `<a ${rep("x ", n)}>`,
  // The three below were quadratic in the fingerprint and the link checks,
  // which share the request path with the detector.
  "<img with no >": (n) => rep("<img ", n),
  "a run of letters with no @": (n) => rep("a", n),
  "relative links": (n) => rep('<a href="', n),
};

describe.each([250_000, 1_000_000])("hostile bodies of %i characters", (size) => {
  it.each(Object.keys(HOSTILE))("%s: the detector stays in milliseconds", (name) => {
    const html = HOSTILE[name](size);
    const started = performance.now();
    const v = analyzeTextVisibility(html);
    expect(performance.now() - started).toBeLessThan(BOUND_MS);
    // Hostile or not, it never accuses on a body it gave up on.
    if (v.incomplete) expect(v.level).toBe("none");
  });

  it.each(Object.keys(HOSTILE))("%s: the whole request-path screen stays in milliseconds", (name) => {
    const content: TransactionalContent = {
      subject: "s",
      html: HOSTILE[name](size),
      text: null,
      fromEmail: "a@example.org",
      sendingDomain: "example.org",
    };
    const started = performance.now();
    contentFingerprint(content);
    screenTransactionalContent(content);
    expect(performance.now() - started).toBeLessThan(BOUND_MS * 3);
  });
});

describe("the detector fails open", () => {
  const cloak = `<a href="https://example.org/x"><img src="https://example.org/b.png"></a><div style="color:#fff">${FILLER}</div>`;

  it("would catch this body with its normal budget", () => {
    expect(analyzeTextVisibility(cloak).level).toBe("cloak");
  });

  it("an exhausted work budget reports everything as visible, with no signal", () => {
    const v = analyzeTextVisibility(cloak, { work: 10 });
    expect(v.incomplete).toBe(true);
    expect(v.level).toBe("none");
    expect(v.hiddenChars).toBe(0);
    expect(v.hiddenText).toBe("");
    expect(v.visibleText).toContain("garden club");
  });

  it("an expired time budget does the same", () => {
    const v = analyzeTextVisibility(rep('<p style="color:#fff">x</p>', 200_000), { ms: -1 });
    expect(v.incomplete).toBe(true);
    expect(v.level).toBe("none");
  });

  it("a body past the budget gives no hidden-text signal, and the AI is told why", () => {
    const html = `${rep("<i></i>", 1_000_000)}<div style="color:#fff">${FILLER}</div>`;
    const input = { ...base, htmlBody: html };
    expect(analyzeTextVisibility(html).incomplete).toBe(true);
    expect(runDeterministicRiskChecks(input).categories).not.toContain("hidden_text");
    const prompt = buildPrompt(input);
    expect(prompt).toContain("could not be analysed for hidden text");
    expect(prompt).toContain("garden club");
  });

  it("garbage input never throws", () => {
    const nul = String.fromCharCode(0);
    for (const html of [undefined, null, 42, {}, `${nul}<${nul}`, "<a b='", "<style>{{{{", "<!--", "</", "<!"]) {
      const v = analyzeTextVisibility(html as unknown as string);
      expect(v.level).toBe("none");
    }
  });
});

describe("when it cannot know, it says visible", () => {
  const whiteText = `<div style="color:#ffffff">${FILLER}</div>`;
  const hidden = (html: string) => analyzeTextVisibility(html).hiddenChars;

  it("baseline: white text on the default white is hidden", () => {
    expect(hidden(whiteText)).toBeGreaterThan(HIDDEN_TEXT_MIN_CHARS);
  });

  it.each([
    ["a var() background", `<div style="background:var(--brand)">${whiteText}</div>`],
    ["a named colour outside the table", `<div style="background:rebeccapurple">${whiteText}</div>`],
    ["another one, as background-color", `<div style="background-color:darkslateblue">${whiteText}</div>`],
    ["a background value too long to read", `<div style="background:${rep("a", 5000)}">${whiteText}</div>`],
    ["a legacy bgcolor the client parses its own way", `<table><tr><td bgcolor="rgb(0,0,0)">${whiteText}</td></tr></table>`],
    ["a text colour it cannot read", `<div style="color:rebeccapurple;background:#663399">${FILLER}</div>`],
  ])("%s", (_name, html) => {
    expect(hidden(html)).toBe(0);
  });

  it.each([
    ["a :first-child colour rule", `<style>div p:first-child{color:#000000}</style>`],
    ["a :not() background rule", `<style>div:not(.x){background:#000000}</style>`],
    ["an attribute selector colour rule", `<style>td[align=left] p{color:#000}</style>`],
    ["a sibling combinator", `<style>h1 + div{background-color:#111}</style>`],
    ["a selector too long to model", `<style>${rep(".a ", 300)}p{color:#000}</style>`],
  ])("an unmodelled <style> rule makes colour judgements uncertain: %s", (_name, style) => {
    const html = `${style}<div style="color:#ffffff"><p>${FILLER}</p></div>`;
    const v = analyzeTextVisibility(html);
    expect(v.hiddenChars).toBe(0);
    expect(v.visibleText).toContain("garden club");
    expect(runDeterministicRiskChecks({ ...base, htmlBody: html }).categories).toEqual([]);
  });

  it("a hover rule is not a reason for doubt", () => {
    expect(hidden(`<style>a:hover{color:#000}</style>${whiteText}`)).toBeGreaterThan(HIDDEN_TEXT_MIN_CHARS);
  });

  it("rules past the stylesheet limit make everything uncertain", () => {
    const many = Array.from({ length: 450 }, (_, i) => `.r${i}{color:#333}`).join("");
    expect(hidden(`<style>${many}</style>${whiteText}`)).toBe(0);
    expect(hidden(`<style>${many}</style><div style="display:none">${FILLER}</div>`)).toBe(0);
  });

  it("an @media reveal through a selector it cannot model counts as a reveal", () => {
    const html = `<style>@media (max-width:600px){div[class~="m"]:not(.x){display:block!important}}</style><div class="m" style="display:none">${FILLER}</div>`;
    expect(hidden(html)).toBe(0);
  });

  it("an unmodelled display rule outside @media may override the hide", () => {
    const html = `<style>div:nth-child(2){display:block!important}</style><p>x</p><div style="display:none">${FILLER}</div>`;
    expect(hidden(html)).toBe(0);
  });
});

describe("campaign themes are judged as the wrapped document", () => {
  const body = `<p>${FILLER}</p>`;
  const review = (theme: Record<string, string>, htmlBody = body) =>
    runDeterministicRiskChecks({ ...base, htmlBody, campaignRender: { theme } });

  it("a dark page, a transparent card and light text give no signal", () => {
    const r = review({ pageBg: "#0b0b0f", contentBg: "transparent", textColor: "#f5f5f5", headingColor: "#ffffff" });
    expect(r.categories).toEqual([]);
    expect(r.riskLevel).toBe("low");
  });

  it("a translucent card is composited over the page", () => {
    // 10% white over near-black is still near-black: light text is readable...
    expect(review({ pageBg: "#0b0b0f", contentBg: "rgba(255,255,255,0.1)", textColor: "#f5f5f5" }).categories).toEqual([]);
    // ...and dark text on it is not.
    expect(review({ pageBg: "#0b0b0f", contentBg: "rgba(255,255,255,0.1)", textColor: "#111111" }).categories).toContain("hidden_text");
  });

  it("dark text on a transparent card over a dark page is hidden", () => {
    const r = review({ pageBg: "#000000", contentBg: "transparent", textColor: "#050505" });
    expect(r.categories).toContain("hidden_text_cloak");
  });

  it("a transparent text colour ships invisible and is detected", () => {
    const r = review({ textColor: "transparent" }, `<h1>June update</h1>${body}`);
    expect(r.categories).toContain("hidden_text");
  });

  it("a transparent text colour over a real visible body is detected, not blocked", () => {
    // The headings keep their own colour, so there is a visible body.
    const r = review({ textColor: "rgba(0,0,0,0)" }, `<h2>${SENTENCE}${SENTENCE}</h2>${body}`);
    expect(r.categories).toEqual(["hidden_text"]);
    expect(r.riskLevel).toBe("high");
  });

  it("heading and link colours come from the theme", () => {
    const r = review({ contentBg: "#ffffff", headingColor: "#ffffff" }, `<p>${SENTENCE}${SENTENCE}</p><h2>${FILLER}</h2>`);
    expect(r.categories).toContain("hidden_text");
    const links = review(
      { contentBg: "#101010", textColor: "#eeeeee", linkColor: "#101010" },
      `<p>${SENTENCE}${SENTENCE}<a href="https://updates.example.org">${FILLER}</a></p>`,
    );
    expect(links.categories).toContain("hidden_text");
  });

  it("a coloured section band sets the background for its own text", () => {
    const band = `<table width="100%" bgcolor="#111827"><tbody><tr><td bgcolor="#111827"><p><font color="#ffffff">${FILLER}</font></p></td></tr></tbody></table>`;
    expect(review({}, band).categories).toEqual([]);
  });
});

describe("the AI pass loses sight of nothing", () => {
  const prompt = (htmlBody: string) => buildPrompt({ ...base, htmlBody });

  it.each([
    ["<title>", `<html><head><title>MARKER casino bonus</title></head><body>${VISIBLE_BODY}</body></html>`],
    ["<head> text", `<head>MARKER casino bonus</head>${VISIBLE_BODY}`],
    ["<textarea>", `${VISIBLE_BODY}<textarea>MARKER casino bonus</textarea>`],
    ["<xmp>", `${VISIBLE_BODY}<xmp>MARKER casino bonus</xmp>`],
    ["<object>", `${VISIBLE_BODY}<object>MARKER casino bonus</object>`],
    ["<select>", `${VISIBLE_BODY}<select><option>MARKER casino bonus</option></select>`],
    ["<template>", `${VISIBLE_BODY}<template><p>MARKER casino bonus</p></template>`],
    ["<iframe>", `${VISIBLE_BODY}<iframe>MARKER casino bonus</iframe>`],
    ["an unclosed <textarea>", `${VISIBLE_BODY}<textarea><p>MARKER casino bonus</p>`],
    ["an unclosed <style>", `${VISIBLE_BODY}<style><p>MARKER casino bonus</p>`],
    ["an unclosed <script>", `${VISIBLE_BODY}<script><p>MARKER casino bonus</p>`],
    ["an unclosed <title>", `${VISIBLE_BODY}<title><p>MARKER casino bonus</p>`],
    ["an unterminated tag", `${VISIBLE_BODY}<div class="x <p>MARKER casino bonus</p>`],
    ["an unclosed comment", `${VISIBLE_BODY}<!-- <p>MARKER casino bonus</p>`],
    ["an Outlook conditional comment", `${VISIBLE_BODY}<!--[if mso]><p>MARKER casino bonus</p><![endif]-->`],
  ])("text in %s reaches the model as other text", (_name, html) => {
    const v = analyzeTextVisibility(html);
    expect(v.otherText).toContain("MARKER casino bonus");
    const p = prompt(html);
    const [body, other] = p.split("Other text in the HTML");
    expect(body).toContain("We shipped a new dashboard");
    expect(other).toContain("MARKER casino bonus");
  });

  it("text far into a very large body is still analysed (no character cap)", () => {
    const html = `${rep("<p>word</p> ", 2_100_000)}<div style="display:none">MARKER ${FILLER}</div>`;
    const v = analyzeTextVisibility(html, { work: 1e12, ms: 1e9 });
    expect(v.hiddenText).toContain("MARKER");
  });

  it("no other-text section when there is none", () => {
    expect(prompt(VISIBLE_BODY)).not.toContain("Other text in the HTML");
  });

  it("a large hidden block under the share threshold is not called a preheader", () => {
    const html = `<p>${rep(FILLER, 6000)}</p><div style="display:none">${rep(FILLER, 1000)}</div>`;
    const v = analyzeTextVisibility(html);
    expect(v.level).toBe("none");
    expect(v.hiddenChars).toBeGreaterThan(HIDDEN_TEXT_MIN_CHARS);
    const p = prompt(html);
    expect(p).not.toContain("normal preheader");
    expect(p).toContain("Too long to be a preheader");
  });

  it("says plainly when only an excerpt of the hidden text is shown", () => {
    const p = prompt(`${VISIBLE_BODY}<div style="display:none">${rep(FILLER, 4000)} ENDMARKER</div>`);
    expect(p).toContain("Only the first 1500 characters of it are shown below");
    expect(p).not.toContain("ENDMARKER");
    const short = prompt(`${VISIBLE_BODY}<div style="display:none">Open for the June update</div>`);
    expect(short).not.toContain("Only the first");
  });
});
