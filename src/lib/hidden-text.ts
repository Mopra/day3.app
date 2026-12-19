// Hidden-text detection for the content review (services/risk.ts).
//
// "What the recipient sees is what the email is." This module answers one
// question about an HTML body: which of its text can the recipient actually
// read, and which is there but invisible? It exists because of a December 2026
// abuse case: the recipient saw one clickable banner image, and the body also
// carried several hundred words of an innocent newsletter in black text on a
// black background. Every reviewer (the keyword floor, the AI pass) read the
// filler as if it were the email.
//
// Plain functions only: no database, no framework, no I/O. The repo has no HTML
// parser dependency (the sanitizer in services/render.ts is a hand-written
// linear scanner), so this is a scanner in the same style: it walks the markup
// once, keeps a stack of open elements, and resolves the handful of CSS
// properties that decide visibility. It is NOT a browser.
//
// TWO RULES THE REST OF THE FILE SERVES.
//
// 1. When it cannot know, it says visible. A background image, a colour it
//    cannot parse, a `<style>` selector it does not model, a stylesheet too big
//    to read: each makes the affected judgement uncertain, and uncertain means
//    visible. A missed trick costs one review; a false accusation costs a
//    customer.
//
// 2. It runs inline on the public API request path, on bodies an attacker
//    writes. So every loop is linear, every regex runs on a length-capped
//    string and cannot backtrack quadratically, and the whole analysis draws
//    on one work budget (plus a wall-clock backstop). When the budget runs
//    out, or anything throws, the answer is "all visible, no signal": the
//    detector fails open and the rest of the review carries on.
//
// What counts as hidden:
//   - text whose colour is (nearly) the colour behind it, measured as a WCAG
//     contrast ratio against the EFFECTIVE background: the nearest ancestor
//     that paints one, else the mail client's white;
//   - display:none, the `hidden` attribute, visibility:hidden;
//   - opacity 0 and transparent text;
//   - font-size 0 or about 1px;
//   - a box collapsed to nothing with overflow:hidden (max-height:0 and friends);
//   - text parked off screen (absolute position or text-indent far negative).
//
// What does not: a short preheader (the AMOUNT is what matters, see the
// thresholds below), and `mso-hide:all` on its own, which hides in Outlook only.
//
// Text that is in the HTML but is neither shown nor hidden by styling (the
// <title>, a <textarea>, an Outlook conditional comment, whatever follows a tag
// that never closes) is returned as `otherText`, so no reviewer loses sight of
// it.

/** Text is hidden when its contrast against what is behind it is below this.
 *  1.0 is identical colours. Black on black is 1.0, #fafafa on white is 1.04,
 *  #dddddd on white is 1.36: all unreadable. The faintest text people really
 *  ship, #cccccc on white, is 1.6, and a muted #8a8a8a footer is 3.5, so both
 *  stay visible. */
export const HIDDEN_CONTRAST_RATIO = 1.4;

/** A font smaller than this many pixels cannot be read: catches 0 and 1px. */
export const HIDDEN_FONT_SIZE_PX = 2;

/** Text or opacity at or below this alpha is invisible. */
export const HIDDEN_ALPHA = 0.1;

/** A box this small (px) with overflow:hidden shows none of its text. Covers
 *  max-height:0 and the 1px screen-reader-only pattern. */
export const HIDDEN_CLIP_PX = 1;

/** Text moved at least this far (px) off the top or left edge is off screen.
 *  The classic values are -9999px and -5000px; nobody nudges a layout by 500. */
export const HIDDEN_OFFSCREEN_PX = 500;

/** Hidden text is "substantial" from this many characters (letters and digits
 *  only: whitespace, punctuation and zero-width padding do not count). A
 *  preheader is one or two sentences: mail clients show roughly 100 to 140
 *  characters of it, and a generous one runs to about 250 with punctuation. 400
 *  countable characters is about 70 English words: more than any preview line,
 *  and the smallest filler that could change how an email reads. */
export const HIDDEN_TEXT_MIN_CHARS = 400;

/** ...and only when it is also at least this share of all the text. Hidden text
 *  works by outweighing the visible message. A long newsletter with a duplicated
 *  mobile menu hidden in it is not that, so a small share never counts. */
export const HIDDEN_TEXT_MIN_SHARE = 0.2;

/** A visible body with fewer countable characters than this is "nearly empty":
 *  an image, a button label, a line of caption. About a dozen words. */
export const NEARLY_EMPTY_VISIBLE_CHARS = 80;

/** The work budget for one analysis, in the units charged by `spend`. Sized so
 *  the largest real email (tens of thousands of elements) uses a few percent of
 *  it, and so a hostile 1 MB body stops within tens of milliseconds. */
export const WORK_BUDGET = 600_000;

/** Wall-clock backstop for one analysis. The work budget is what normally
 *  stops a hostile body; this catches whatever the budget failed to price. */
export const TIME_BUDGET_MS = 50;

export type HiddenReason =
  | "same_color"
  | "transparent"
  | "display_none"
  | "visibility_hidden"
  | "tiny_font"
  | "collapsed"
  | "off_screen";

/**
 * - `none`: nothing hidden, or only a little (a preheader). No signal.
 * - `substantial`: a block of hidden text next to a real visible body.
 * - `cloak`: a block of hidden text and almost nothing visible. The hidden text
 *   is standing in for the email.
 */
export type HiddenTextLevel = "none" | "substantial" | "cloak";

export type TextVisibility = {
  /** What the recipient can read, whitespace collapsed. */
  visibleText: string;
  /** What is in the markup but styled out of sight, whitespace collapsed. */
  hiddenText: string;
  /** Text most mail clients do not display at all: <title> and <head>, form
   *  fields, <template>, Outlook conditional comments, and whatever follows a
   *  tag or comment that never closes. Never counted, never dropped. */
  otherText: string;
  /** Countable characters (letters and digits) in each. */
  visibleChars: number;
  hiddenChars: number;
  /** hiddenChars / (hiddenChars + visibleChars); 0 for an empty body. */
  hiddenShare: number;
  /** How the text was hidden, most characters first. */
  reasons: HiddenReason[];
  /** Images the recipient sees (tracking pixels and hidden images excluded). */
  visibleImages: number;
  level: HiddenTextLevel;
  /** True when the analysis gave up (budget, or an error) and failed open:
   *  everything is then reported as visible and `level` is `none`. */
  incomplete: boolean;
};

type Rgba = { r: number; g: number; b: number; a: number };

// ---------- the budget ----------

class BudgetExceeded extends Error {}

type Budget = { left: number; deadline: number; ticks: number };

function spend(budget: Budget, units: number): void {
  budget.left -= units;
  if (budget.left < 0) throw new BudgetExceeded();
  if ((++budget.ticks & 255) === 0 && performance.now() > budget.deadline) throw new BudgetExceeded();
}

const COST_TAG = 6;
const COST_ELEMENT = 6;
// An element that carries style costs several times one that does not.
const COST_STYLED = 20;
const COST_DECLARATION = 4;
const COST_SELECTOR = 12;

// ---------- colours ----------

const NAMED_COLORS: Record<string, string> = {
  black: "000000", white: "ffffff", red: "ff0000", green: "008000", blue: "0000ff",
  yellow: "ffff00", orange: "ffa500", purple: "800080", pink: "ffc0cb", gray: "808080",
  grey: "808080", silver: "c0c0c0", gold: "ffd700", cyan: "00ffff", magenta: "ff00ff",
  navy: "000080", teal: "008080", maroon: "800000", olive: "808000", lime: "00ff00",
  aqua: "00ffff", fuchsia: "ff00ff", brown: "a52a2a", beige: "f5f5dc", ivory: "fffff0",
  snow: "fffafa", whitesmoke: "f5f5f5", ghostwhite: "f8f8ff", floralwhite: "fffaf0",
  aliceblue: "f0f8ff", azure: "f0ffff", mintcream: "f5fffa", honeydew: "f0fff0",
  seashell: "fff5ee", linen: "faf0e6", oldlace: "fdf5e6", lavender: "e6e6fa",
  gainsboro: "dcdcdc", lightgray: "d3d3d3", lightgrey: "d3d3d3", darkgray: "a9a9a9",
  darkgrey: "a9a9a9", dimgray: "696969", dimgrey: "696969", slategray: "708090",
  slategrey: "708090", darkslategray: "2f4f4f", darkslategrey: "2f4f4f",
  lightyellow: "ffffe0", lightblue: "add8e6", darkblue: "00008b", midnightblue: "191970",
  darkred: "8b0000", darkgreen: "006400", indigo: "4b0082", violet: "ee82ee",
  crimson: "dc143c", coral: "ff7f50", tomato: "ff6347", salmon: "fa8072", khaki: "f0e68c",
  tan: "d2b48c", turquoise: "40e0d0", skyblue: "87ceeb", royalblue: "4169e1",
  steelblue: "4682b4", orangered: "ff4500", chocolate: "d2691e",
};

/** `hex` is 3, 4, 6 or 8 hex digits, already validated by the caller. */
function hexToRgba(hex: string): Rgba | null {
  const n = Number.parseInt(hex, 16);
  switch (hex.length) {
    case 3: return { r: ((n >> 8) & 15) * 17, g: ((n >> 4) & 15) * 17, b: (n & 15) * 17, a: 1 };
    case 4: return { r: ((n >> 12) & 15) * 17, g: ((n >> 8) & 15) * 17, b: ((n >> 4) & 15) * 17, a: ((n & 15) * 17) / 255 };
    case 6: return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255, a: 1 };
    case 8: return { r: Math.floor(n / 0x1000000) & 255, g: (n >> 16) & 255, b: (n >> 8) & 255, a: (n & 255) / 255 };
    default: return null;
  }
}

function channel(part: string): number {
  const v = Number.parseFloat(part);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, part.endsWith("%") ? (v / 100) * 255 : v));
}

function alphaOf(part: string | undefined): number {
  if (part === undefined) return 1;
  const v = Number.parseFloat(part);
  if (!Number.isFinite(v)) return 1;
  return Math.max(0, Math.min(1, part.endsWith("%") ? v / 100 : v));
}

function hslToRgba(h: number, s: number, l: number, a: number): Rgba {
  const k = (n: number) => (n + h / 30) % 12;
  const f = (n: number) => l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255, a };
}

/**
 * A CSS colour value (already trimmed, lowercased and length-capped by the
 * declaration parser). Returns the colour, "inherit" when the value defers to
 * the parent, or null when this module cannot resolve it (a variable, a system
 * colour, a named colour outside the table): the caller then treats the colour
 * as unknown, and unknown is visible.
 */
function parseColor(v: string): Rgba | "inherit" | null {
  if (!v) return "inherit";
  if (v === "inherit" || v === "currentcolor" || v === "initial" || v === "unset") return "inherit";
  if (v === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
  if (v[0] === "#") return /^#[0-9a-f]{3,8}$/.test(v) ? hexToRgba(v.slice(1)) : null;
  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(v);
  if (fn) {
    const parts = fn[2].split(/[\s,/]+/).filter(Boolean);
    if (parts.length < 3) return null;
    if (fn[1].startsWith("rgb")) {
      return { r: channel(parts[0]), g: channel(parts[1]), b: channel(parts[2]), a: alphaOf(parts[3]) };
    }
    const hue = ((Number.parseFloat(parts[0]) % 360) + 360) % 360;
    const sat = Math.max(0, Math.min(1, Number.parseFloat(parts[1]) / 100));
    const lig = Math.max(0, Math.min(1, Number.parseFloat(parts[2]) / 100));
    if (![hue, sat, lig].every(Number.isFinite)) return null;
    return hslToRgba(hue, sat, lig, alphaOf(parts[3]));
  }
  const named = NAMED_COLORS[v];
  return named ? hexToRgba(named) : null;
}

/**
 * A `bgcolor` / `<font color>` attribute. Mail clients read these with the
 * legacy colour parser, which turns anything but a hex triplet or a name into
 * an arbitrary colour. So only those are trusted: "none" for an empty or
 * `transparent` value (nothing painted), null for a value whose rendered
 * colour is anyone's guess.
 */
function parseAttrColor(raw: string): Rgba | "none" | null {
  const v = raw.trim().toLowerCase();
  if (!v || v === "transparent") return "none";
  if (v.length > 20) return null;
  if (/^#?[0-9a-f]{6}$/.test(v)) return hexToRgba(v.replace("#", ""));
  if (/^#[0-9a-f]{3}$/.test(v)) return hexToRgba(v.slice(1));
  const named = NAMED_COLORS[v];
  return named ? hexToRgba(named) : null;
}

function luminance(c: Rgba): number {
  const lin = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
}

/** WCAG contrast ratio of two opaque colours: 1 (identical) to 21. */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function blend(fg: Rgba, alpha: number, bg: Rgba): Rgba {
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

// ---------- text ----------

// Code points, not string escapes, so no invisible character sits in this file.
const NAMED_ENTITIES: Record<string, number> = {
  amp: 0x26, lt: 0x3c, gt: 0x3e, quot: 0x22, apos: 0x27, nbsp: 0xa0, zwnj: 0x200c,
  zwj: 0x200d, shy: 0xad, ensp: 0x2002, emsp: 0x2003, thinsp: 0x2009, copy: 0xa9,
  reg: 0xae, trade: 0x2122, hellip: 0x2026, mdash: 0x2014, ndash: 0x2013,
  lsquo: 0x2018, rsquo: 0x2019, ldquo: 0x201c, rdquo: 0x201d, bull: 0x2022,
  middot: 0xb7, laquo: 0xab, raquo: 0xbb, euro: 0x20ac, pound: 0xa3, colon: 0x3a,
  semi: 0x3b, tab: 0x09, newline: 0x0a,
};

function decodeEntities(value: string): string {
  if (!value.includes("&")) return value;
  // Each alternative is bounded and none overlaps the next, so this is linear.
  return value.replace(/&(#x[0-9a-f]{1,8}|#[0-9]{1,8}|[a-z][a-z0-9]{0,31});?/gi, (_m, body: string) => {
    const lower = body.toLowerCase();
    let code: number | undefined;
    if (lower[0] === "#") {
      code = lower[1] === "x" ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    } else {
      code = NAMED_ENTITIES[lower];
    }
    // An entity this table does not know is one character of something. It is
    // not worth a full entity table to count it, so it reads as a space.
    if (code === undefined || !Number.isFinite(code) || code <= 0 || code > 0x10ffff) return " ";
    if (code >= 0xd800 && code <= 0xdfff) return " ";
    return String.fromCodePoint(code);
  });
}

// Letters and digits in any script. Everything a preheader is padded with
// (spaces, &nbsp;, zero-width joiners, U+034F, soft hyphens, punctuation) is
// neither, so padding never counts toward the hidden total.
const NOT_COUNTABLE = /[^\p{L}\p{N}]+/gu;

function countChars(text: string): number {
  return text.replace(NOT_COUNTABLE, "").length;
}

/** Zero-width and invisible formatting characters: preheader padding. */
function isInvisibleChar(code: number): boolean {
  return (
    code === 0xad || code === 0x34f || code === 0x61c || code === 0x115f || code === 0x1160 ||
    code === 0x17b4 || code === 0x17b5 || code === 0x180e || code === 0xfeff ||
    (code >= 0x200b && code <= 0x200f) || (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2064)
  );
}

function isSpaceChar(code: number): boolean {
  return (
    code <= 0x20 || code === 0x85 || code === 0xa0 || code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) || code === 0x2028 || code === 0x2029 ||
    code === 0x202f || code === 0x205f || code === 0x3000
  );
}

/** Joins text pieces, drops invisible padding and collapses whitespace. */
function tidy(parts: string[]): string {
  const text = parts.join("");
  const out: string[] = [];
  let runStart = -1;
  let pendingSpace = false;
  const flush = (end: number) => {
    if (runStart === -1) return;
    if (pendingSpace && out.length > 0) out.push(" ");
    pendingSpace = false;
    out.push(text.slice(runStart, end));
    runStart = -1;
  };
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x20 && code < 0x7f) {
      if (runStart === -1) runStart = i;
    } else if (isSpaceChar(code)) {
      flush(i);
      pendingSpace = true;
    } else if (isInvisibleChar(code)) {
      flush(i);
    } else if (runStart === -1) {
      runStart = i;
    }
  }
  flush(text.length);
  return out.join("");
}

/** Linear tag strip for text nobody styles: drops `<...>` runs, keeps the rest. */
function stripTags(html: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      out.push(html.slice(i));
      break;
    }
    out.push(html.slice(i, lt), " ");
    const gt = html.indexOf(">", lt + 1);
    if (gt === -1) break;
    i = gt + 1;
  }
  return out.join("");
}

// ---------- CSS ----------

type Decl = {
  prop: string;
  value: string;
  important: boolean;
  /** The value was too long to read. The property is then unknown, not unset. */
  unknown: boolean;
};

// The only properties that decide whether text can be seen. A rule declaring
// none of them is dropped at parse time.
const RELEVANT_PROPS = new Set([
  "display", "visibility", "opacity", "font-size", "font", "color", "background",
  "background-color", "background-image", "max-height", "height", "max-width", "width",
  "overflow", "overflow-x", "overflow-y", "position", "left", "top", "margin-left",
  "margin-top", "text-indent",
]);
const COLOR_PROPS = ["color", "background", "background-color", "background-image"];

// No value that decides visibility is longer than this. A longer one (a data:
// URL in `background`, or an attack on the regexes below) is never handed to a
// regex: the declaration is kept as "unknown".
const MAX_VALUE_CHARS = 200;
const MAX_PROP_CHARS = 40;
// A selector longer than this is not modelled.
const MAX_SELECTOR_CHARS = 200;

/** Splits on `sep` outside parentheses and quotes (a data: URL holds `;`). */
function splitOutside(input: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === sep && depth === 0) {
      out.push(input.slice(start, i));
      start = i + 1;
    }
  }
  out.push(input.slice(start));
  return out;
}

function parseDeclarations(css: string, budget: Budget): Decl[] {
  const out: Decl[] = [];
  for (const chunk of splitOutside(css, ";")) {
    const colon = chunk.indexOf(":");
    if (colon === -1 || colon > MAX_PROP_CHARS + 20) continue;
    const prop = chunk.slice(0, colon).trim().toLowerCase();
    if (!RELEVANT_PROPS.has(prop)) continue;
    spend(budget, COST_DECLARATION);
    let value = chunk.slice(colon + 1).trim();
    if (value.length > MAX_VALUE_CHARS) {
      out.push({ prop, value: "", important: false, unknown: true });
      continue;
    }
    // `!important`, without a regex anchored on the end of the value.
    let important = false;
    const bang = value.lastIndexOf("!");
    if (bang !== -1 && value.slice(bang + 1).trim().toLowerCase() === "important") {
      important = true;
      value = value.slice(0, bang).trim();
    }
    if (value) out.push({ prop, value: value.toLowerCase(), important, unknown: false });
  }
  return out;
}

type Compound = { tag: string | null; id: string | null; classes: string[] };
type Rule = { chain: Compound[]; decls: Decl[]; specificity: number; order: number };
type RuleSet = {
  count: number;
  // Rules keyed by the rarest thing their last compound needs (an id, else a
  // class, else a tag, else "*"), so an element only meets rules it could match.
  byKey: Map<string, Rule[]>;
};
type Sheet = {
  rules: RuleSet;
  // Rules inside a conditional @media block. They never hide anything here (a
  // block hidden on phones is visible on a desktop); they are only consulted to
  // recognise a responsive show/hide pair.
  media: RuleSet;
  // Properties set by a rule this module could not model (a selector it does
  // not read, or a rule past MAX_RULES). A judgement that rests on one of these
  // is uncertain, and uncertain means visible.
  uncertain: Set<string>;
  uncertainAll: boolean;
};

// Enough for any real email. Past this the rest of the stylesheet is not read
// and every property is treated as uncertain.
const MAX_RULES = 400;

const STATE_PSEUDO = /:(?:hover|active|focus|focus-within|focus-visible)\b|::/i;
const LINK_PSEUDO = /:(?:link|visited|any-link)\b/gi;
const COMPOUND = /^([a-z][\w-]*|\*)?((?:[.#][\w-]+)*)$/i;
const ATTR_SELECTOR = /^([a-z-]+)(?:([~^$*|]?=)["']?([\w-]+)["']?)?$/i;

/**
 * A selector as a chain of compounds, left to right. Handles tags, classes,
 * ids, `[class=x]` / `[id=x]` and descendant or child combinators (both read
 * as descendant). Returns "ignore" for state selectors (`a:hover`), which
 * never describe the delivered email, and null for anything else it does not
 * model. The input is length-capped and every regex here is unambiguous.
 */
function parseSelector(raw: string): Compound[] | "ignore" | null {
  let s = raw.trim();
  if (!s) return "ignore";
  if (s.length > MAX_SELECTOR_CHARS) return null;
  s = s.replace(LINK_PSEUDO, "");
  if (STATE_PSEUDO.test(s)) return "ignore";

  // Attribute selectors, read by hand: `[class=x]` and `[id=x]` become `.x`
  // and `#x`; any other attribute test is not modelled.
  if (s.includes("[")) {
    let rebuilt = "";
    let i = 0;
    while (i < s.length) {
      const open = s.indexOf("[", i);
      if (open === -1) {
        rebuilt += s.slice(i);
        break;
      }
      const close = s.indexOf("]", open + 1);
      if (close === -1) return null;
      const m = ATTR_SELECTOR.exec(s.slice(open + 1, close).replace(/\s+/g, ""));
      const name = m?.[1].toLowerCase();
      if (m && m[3] && name === "class" && (m[2] === "=" || m[2] === "~=")) rebuilt += s.slice(i, open) + "." + m[3];
      else if (m && m[3] && name === "id" && m[2] === "=") rebuilt += s.slice(i, open) + "#" + m[3];
      else return null;
      i = close + 1;
    }
    s = rebuilt;
  }
  if (/[+~:[\]()\\]/.test(s)) return null;

  const chain: Compound[] = [];
  for (const part of s.replace(/>/g, " ").split(/\s+/)) {
    if (!part) continue;
    const m = COMPOUND.exec(part);
    if (!m || (!m[1] && !m[2])) return null;
    const compound: Compound = {
      tag: m[1] && m[1] !== "*" ? m[1].toLowerCase() : null,
      id: null,
      classes: [],
    };
    for (const piece of m[2].match(/[.#][\w-]+/g) ?? []) {
      if (piece[0] === "#") compound.id = piece.slice(1);
      else compound.classes.push(piece.slice(1));
    }
    chain.push(compound);
  }
  return chain.length > 0 ? chain : null;
}

function specificityOf(chain: Compound[]): number {
  let score = 0;
  for (const c of chain) score += (c.id ? 10_000 : 0) + c.classes.length * 100 + (c.tag ? 1 : 0);
  return score;
}

function addRule(set: RuleSet, chain: Compound[], decls: Decl[]): void {
  const last = chain[chain.length - 1];
  const key = last.id ? `#${last.id}` : last.classes.length > 0 ? `.${last.classes[0]}` : (last.tag ?? "*");
  const rule: Rule = { chain, decls, specificity: specificityOf(chain), order: set.count++ };
  const list = set.byKey.get(key);
  if (list) list.push(rule);
  else set.byKey.set(key, [rule]);
}

/** Keeps the last declaration per property and importance: what the cascade uses. */
function lastPerProperty(decls: Decl[]): Decl[] {
  const seen = new Map<string, Decl>();
  for (const d of decls) seen.set(d.important ? `${d.prop}!` : d.prop, d);
  return [...seen.values()];
}

/** CSS comments out, with an indexOf loop (a lazy regex is quadratic on `/*a/*a`). */
function stripCssComments(css: string): string {
  if (!css.includes("/*")) return css;
  const out: string[] = [];
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("/*", i);
    if (open === -1) {
      out.push(css.slice(i));
      break;
    }
    out.push(css.slice(i, open));
    const close = css.indexOf("*/", open + 2);
    if (close === -1) break;
    i = close + 2;
  }
  return out.join(" ");
}

function parseStylesheet(css: string, sheet: Sheet, inMedia: boolean, depth: number, budget: Budget): void {
  let i = 0;
  while (i < css.length) {
    if (sheet.uncertainAll) return;
    const open = css.indexOf("{", i);
    if (open === -1) break;
    let level = 1;
    let j = open + 1;
    for (; j < css.length && level > 0; j++) {
      const c = css.charCodeAt(j);
      if (c === 123) level++;
      else if (c === 125) level--;
    }
    const prelude = css.slice(i, open);
    const body = css.slice(open + 1, level === 0 ? j - 1 : j);
    i = j;
    spend(budget, COST_SELECTOR);
    // A statement at-rule (`@import ...;`) may sit in front of the selector.
    const selectorText = prelude.slice(prelude.lastIndexOf(";") + 1).trim();
    if (selectorText.startsWith("@")) {
      const at = selectorText.slice(0, 10).toLowerCase();
      if (depth >= 4) {
        // Nested deeper than this module follows: whatever is in there is unread.
        if (at.startsWith("@media") || at.startsWith("@supports")) sheet.uncertainAll = true;
        continue;
      }
      // `@media screen { ... }` with no condition applies everywhere.
      if (at.startsWith("@media")) parseStylesheet(body, sheet, inMedia || selectorText.includes("("), depth + 1, budget);
      else if (at.startsWith("@supports")) parseStylesheet(body, sheet, inMedia, depth + 1, budget);
      continue;
    }
    const decls = lastPerProperty(parseDeclarations(body, budget));
    if (decls.length === 0) continue;
    for (const selector of splitOutside(selectorText, ",")) {
      spend(budget, COST_SELECTOR);
      const chain = parseSelector(selector);
      if (chain === "ignore") continue;
      const set = inMedia ? sheet.media : sheet.rules;
      if (chain === null) {
        // Not modelled. Whatever it sets, somewhere, is now uncertain: a base
        // rule may repaint a colour, a media rule may reveal a hidden block.
        for (const d of decls) sheet.uncertain.add(d.prop);
        continue;
      }
      if (set.count >= MAX_RULES) {
        sheet.uncertainAll = true;
        return;
      }
      addRule(set, chain, decls);
    }
  }
}

// ---------- scanner ----------

type Handlers = {
  text(start: number, end: number): void;
  open(tag: string, attrStart: number, attrEnd: number): void;
  close(tag: string): void;
  style(css: string): void;
  /** Text most clients do not display: see TextVisibility.otherText. */
  other(text: string): void;
};

const VOID_TAGS = new Set([
  "area", "base", "basefont", "br", "col", "embed", "hr", "img", "input", "link",
  "meta", "param", "source", "track", "wbr",
]);
// Elements whose content is not markup. <style> is read as CSS and <script> is
// code; the content of the others is text a browser would not show as the body.
const RAW_TEXT_CLOSE: Record<string, RegExp> = {
  style: /<\/style/gi,
  script: /<\/script/gi,
  title: /<\/title/gi,
  textarea: /<\/textarea/gi,
  xmp: /<\/xmp/gi,
  noembed: /<\/noembed/gi,
  noframes: /<\/noframes/gi,
  iframe: /<\/iframe/gi,
};
// Elements whose text is never painted as body text: it goes to `otherText`.
const OTHER_TEXT_TAGS = new Set(["head", "template", "object", "select", "datalist"]);
const HEAD_TAGS = new Set(["meta", "link", "base", "noscript", "template"]);

function isNameStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

function isNameChar(code: number): boolean {
  return isNameStart(code) || (code >= 48 && code <= 57) || code === 58 || code === 45;
}

/**
 * One linear pass over the markup. Every character is visited a bounded number
 * of times: each branch either advances past what it consumed or ends the scan.
 */
function scan(html: string, h: Handlers, budget: Budget): void {
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) {
      h.text(i, len);
      return;
    }
    if (lt > i) h.text(i, lt);
    spend(budget, COST_TAG);

    const next = html.charCodeAt(lt + 1);
    if (next === 33 || next === 63) {
      // Comments, doctype, processing instructions.
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        const body = html.slice(lt + 4, end === -1 ? len : end);
        if (end === -1) {
          // A comment that never closes swallows the rest of the document.
          h.other(body);
          return;
        }
        // An Outlook conditional comment: Outlook shows its content, nobody
        // else does. Neither visible nor hidden, but not to be lost either.
        if (body.startsWith("[if")) {
          const gt = body.indexOf("]>");
          if (gt !== -1) h.other(body.slice(gt + 2));
        }
        i = end + 3;
        continue;
      }
      const end = html.indexOf(">", lt + 2);
      if (end === -1) {
        h.other(html.slice(lt + 2));
        return;
      }
      i = end + 1;
      continue;
    }

    let nameStart = lt + 1;
    const closing = next === 47;
    if (closing) nameStart++;
    if (!isNameStart(html.charCodeAt(nameStart))) {
      h.text(lt, lt + 1);
      i = lt + 1;
      continue;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < len && nameEnd - nameStart < 40 && isNameChar(html.charCodeAt(nameEnd))) nameEnd++;

    // The tag's real `>`: one inside a quoted attribute value does not end it.
    // A quote only opens a value straight after `=`, as in a browser.
    let quote = 0;
    let afterEquals = false;
    let end = -1;
    for (let j = nameEnd; j < len; j++) {
      const c = html.charCodeAt(j);
      if (quote) {
        if (c === quote) quote = 0;
        continue;
      }
      if (c === 62) {
        end = j;
        break;
      }
      if ((c === 34 || c === 39) && afterEquals) {
        quote = c;
        afterEquals = false;
        continue;
      }
      if (c === 61) afterEquals = true;
      else if (c !== 32 && c !== 9 && c !== 10 && c !== 13) afterEquals = false;
    }
    if (end === -1) {
      // An unterminated tag swallows the rest of the document in a mail client.
      h.other(html.slice(lt + 1));
      return;
    }

    const tag = html.slice(nameStart, nameEnd).toLowerCase();
    if (closing) {
      h.close(tag);
      i = end + 1;
      continue;
    }
    const closeRe = RAW_TEXT_CLOSE[tag];
    if (closeRe) {
      closeRe.lastIndex = end + 1;
      const m = closeRe.exec(html);
      const content = html.slice(end + 1, m ? m.index : len);
      if (tag === "style") h.style(content);
      // Past a raw-text tag that never closes, nothing else is parsed: keep it.
      if (tag !== "script" && (tag !== "style" || !m)) h.other(content);
      else if (!m) h.other(content);
      if (!m) return;
      const gt = html.indexOf(">", m.index);
      if (gt === -1) return;
      i = gt + 1;
      continue;
    }
    h.open(tag, nameEnd, end);
    i = end + 1;
  }
}

const EMPTY_ATTRS: Map<string, string> = new Map();
const ATTR = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;

function parseAttrs(raw: string): Map<string, string> {
  if (raw.length < 2) return EMPTY_ATTRS;
  const attrs = new Map<string, string>();
  ATTR.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR.exec(raw)) !== null) {
    const name = m[1].toLowerCase();
    if (!attrs.has(name)) attrs.set(name, decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""));
  }
  return attrs.size > 0 ? attrs : EMPTY_ATTRS;
}

// ---------- the walk ----------

// What an element passes down. Shared with the parent until the element
// changes something (most elements change nothing).
type Paint = {
  /** Inside an element whose text is never painted as body text. */
  other: boolean;
  /** Hidden in a way no descendant can undo. */
  hidden: HiddenReason | null;
  visibilityHidden: boolean;
  /** Product of every ancestor's opacity. */
  opacity: number;
  /** Text colour; null when it could not be resolved. */
  color: Rgba | null;
  /** The opaque colour behind the text; null when it is an image, a gradient,
   *  or a value this module could not read. */
  bg: Rgba | null;
  fontPx: number;
  indentHidden: boolean;
};

type Frame = { tag: string; id: string | null; classes: string[]; paint: Paint };
type Element = Pick<Frame, "tag" | "id" | "classes">;

const BLACK: Rgba = { r: 0, g: 0, b: 0, a: 1 };
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
// The mail client's default link colour.
const DEFAULT_LINK: Rgba = { r: 0, g: 0, b: 238, a: 1 };
const DEFAULT_FONT_PX = 16;
const MAX_DEPTH = 400;
const NO_CLASSES: string[] = [];
const NO_DECLS: Decl[] = [];

// Unambiguous: the integer and fraction alternatives cannot match the same
// text two ways, so a long run of digits is read once.
const LENGTH = /^(-?(?:\d+\.?\d*|\.\d+))([a-z%]*)$/;

/** A CSS length in px, or null when it is relative to something unknown. */
function lengthPx(value: string, fontPx: number): number | null {
  const m = LENGTH.exec(value);
  if (!m) return null;
  const n = Number.parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  if (n === 0) return 0;
  switch (m[2]) {
    case "px": return n;
    case "pt": return (n * 4) / 3;
    case "em": return n * fontPx;
    case "rem": return n * DEFAULT_FONT_PX;
    case "ex": case "ch": return n * fontPx * 0.5;
    case "in": return n * 96;
    case "cm": return n * 37.8;
    case "mm": return n * 3.78;
    case "pc": return n * 16;
    default: return null;
  }
}

function fontSizePx(value: string, parentPx: number): number | null {
  if (value.endsWith("%")) {
    const m = LENGTH.exec(value);
    return m && m[2] === "%" ? Math.max(0, (Number.parseFloat(m[1]) / 100) * parentPx) : null;
  }
  const px = lengthPx(value, parentPx);
  return px !== null && px >= 0 ? px : null;
}

const FONT_SIZE_TOKEN = /^(?:0|(?:\d+\.?\d*|\.\d+)(?:px|pt|em|rem|%))$/;

/** The size in a `font:` shorthand (`italic 0/0 a`, `12px/1.4 Arial`), if any. */
function sizeFromFontShorthand(value: string): string | undefined {
  for (const token of value.split(" ")) {
    const size = token.split("/", 1)[0];
    if (size && FONT_SIZE_TOKEN.test(size)) return size;
  }
  return undefined;
}

// Words in a `background` shorthand that are not a colour.
const BACKGROUND_KEYWORDS = new Set([
  "none", "repeat", "repeat-x", "repeat-y", "no-repeat", "space", "round", "scroll",
  "fixed", "local", "center", "top", "bottom", "left", "right", "cover", "contain",
  "auto", "border-box", "padding-box", "content-box", "/",
]);
const NUMERIC_TOKEN = /^-?[\d.]+[a-z%]*$/;
const HAS_IMAGE = /url\(|gradient\(|image\(|image-set\(/;

function matchesCompound(c: Compound, f: Element): boolean {
  if (c.tag && c.tag !== f.tag) return false;
  if (c.id && c.id !== f.id) return false;
  for (const cls of c.classes) if (!f.classes.includes(cls)) return false;
  return true;
}

function matchesRule(rule: Rule, el: Element, ancestors: Frame[], budget: Budget): boolean {
  const chain = rule.chain;
  spend(budget, 1);
  if (!matchesCompound(chain[chain.length - 1], el)) return false;
  let k = chain.length - 2;
  if (k < 0) return true;
  for (let s = ancestors.length - 1; s >= 0 && k >= 0; s--) {
    if (matchesCompound(chain[k], ancestors[s])) k--;
  }
  spend(budget, ancestors.length);
  return k < 0;
}

/** The declarations of every rule in `set` that matches, in cascade order. */
function matchingDecls(set: RuleSet, el: Element, ancestors: Frame[], budget: Budget): Decl[] {
  if (set.count === 0) return [];
  const matched: Rule[] = [];
  const consider = (key: string) => {
    const list = set.byKey.get(key);
    if (!list) return;
    for (const rule of list) if (matchesRule(rule, el, ancestors, budget)) matched.push(rule);
  };
  if (el.id) consider(`#${el.id}`);
  for (const cls of el.classes) consider(`.${cls}`);
  consider(el.tag);
  consider("*");
  if (matched.length === 0) return [];
  // The sort is the expensive part when hundreds of rules hit one element.
  spend(budget, matched.length * 8);
  matched.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
  const out: Decl[] = [];
  for (const rule of matched) {
    spend(budget, rule.decls.length);
    for (const d of rule.decls) out.push(d);
  }
  return out;
}

type Resolved = Map<string, { value: string; inline: boolean; important: boolean; unknown: boolean }>;

/** The cascade for one element: stylesheet, then inline, then `!important`. */
function resolveStyle(fromSheet: Decl[], inline: Decl[]): Resolved {
  const out: Resolved = new Map();
  for (const d of fromSheet) if (!d.important) out.set(d.prop, { value: d.value, inline: false, important: false, unknown: d.unknown });
  for (const d of inline) if (!d.important) out.set(d.prop, { value: d.value, inline: true, important: false, unknown: d.unknown });
  for (const d of fromSheet) if (d.important) out.set(d.prop, { value: d.value, inline: false, important: true, unknown: d.unknown });
  for (const d of inline) if (d.important) out.set(d.prop, { value: d.value, inline: true, important: true, unknown: d.unknown });
  return out;
}

const CELL = new Set(["td", "th"]);
const ROW = new Set(["tr"]);
const SECTION = new Set(["tbody", "thead", "tfoot"]);
const TABLE = new Set(["table"]);
const TABLE_PARTS = new Set(["table", "tbody", "thead", "tfoot", "tr", "td", "th", "html", "body"]);
const LI = new Set(["li"]);
const LIST = new Set(["ul", "ol"]);
const P = new Set(["p"]);
const P_STOPS = new Set(["td", "th", "table", "body", "div", "li", "blockquote"]);
const BLOCK_TAGS = new Set([
  "address", "article", "aside", "blockquote", "center", "div", "dl", "fieldset", "footer",
  "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "main", "nav", "ol", "p",
  "pre", "section", "table", "ul",
]);

function analyze(html: string, budget: Budget): TextVisibility {
  const sheet: Sheet = {
    rules: { count: 0, byKey: new Map() },
    media: { count: 0, byKey: new Map() },
    uncertain: new Set(),
    uncertainAll: false,
  };

  // Pass one: the stylesheets, which may come after the markup they style.
  const noop = () => {};
  if (/<style/i.test(html)) {
    scan(
      html,
      {
        text: noop,
        open: noop,
        close: noop,
        other: noop,
        style: (css) => parseStylesheet(stripCssComments(css), sheet, false, 0, budget),
      },
      budget,
    );
  }

  const unsure = (prop: string) => sheet.uncertainAll || sheet.uncertain.has(prop);
  // Any unmodelled rule that touches a colour makes every colour comparison
  // uncertain: it may have repainted the text or what is behind it.
  const colorUnsure = COLOR_PROPS.some(unsure);

  const rootPaint: Paint = {
    other: false,
    hidden: null,
    visibilityHidden: false,
    opacity: 1,
    color: BLACK,
    bg: WHITE,
    fontPx: DEFAULT_FONT_PX,
    indentHidden: false,
  };
  const stack: Frame[] = [{ tag: "#root", id: null, classes: NO_CLASSES, paint: rootPaint }];
  let headIndex = -1;

  const visibleParts: string[] = [];
  const hiddenParts: string[] = [];
  const otherParts: string[] = [];
  const byReason = new Map<HiddenReason, number>();
  let visibleChars = 0;
  let hiddenChars = 0;
  let visibleImages = 0;

  const boundary = () => {
    if (visibleParts[visibleParts.length - 1] !== " ") visibleParts.push(" ");
    if (hiddenParts[hiddenParts.length - 1] !== " ") hiddenParts.push(" ");
  };

  /** Is the element itself (not its text colour) taken out of view? */
  const reasonForBox = (p: Paint): HiddenReason | null => {
    if (p.hidden) return p.hidden;
    if (p.visibilityHidden) return "visibility_hidden";
    return p.opacity <= HIDDEN_ALPHA ? "transparent" : null;
  };

  const reasonFor = (p: Paint): HiddenReason | null => {
    const box = reasonForBox(p);
    if (box) return box;
    if (p.fontPx < HIDDEN_FONT_SIZE_PX) return "tiny_font";
    if (p.indentHidden) return "off_screen";
    if (colorUnsure || !p.color) return null;
    const alpha = p.color.a * p.opacity;
    if (alpha <= HIDDEN_ALPHA) return "transparent";
    if (!p.bg) return null;
    return contrastRatio(blend(p.color, alpha, p.bg), p.bg) < HIDDEN_CONTRAST_RATIO ? "same_color" : null;
  };

  // Email markup repeats the same `style` string on hundreds of cells, so each
  // distinct one is parsed once.
  const declCache = new Map<string, Decl[]>();
  const inlineDeclarations = (style: string): Decl[] => {
    let decls = declCache.get(style);
    if (!decls) {
      decls = parseDeclarations(style, budget);
      if (declCache.size < 2_000) declCache.set(style, decls);
    }
    return decls;
  };

  const truncate = (length: number) => {
    stack.length = length;
    if (headIndex >= length) headIndex = -1;
  };

  /** Pops back to (and including) the nearest open `tags` element, not crossing `stops`. */
  const closeNearest = (tags: Set<string>, stops: Set<string>) => {
    for (let s = stack.length - 1; s > 0; s--) {
      if (tags.has(stack[s].tag)) {
        spend(budget, stack.length - s);
        truncate(s);
        return;
      }
      if (stops.has(stack[s].tag)) {
        spend(budget, stack.length - s);
        return;
      }
    }
    spend(budget, stack.length);
  };

  const closeElement = (tag: string) => {
    const structural = TABLE_PARTS.has(tag);
    for (let s = stack.length - 1; s > 0; s--) {
      if (stack[s].tag === tag) {
        spend(budget, stack.length - s);
        truncate(s);
        return;
      }
      // A stray </div> inside a cell cannot close something outside the cell.
      if (!structural && CELL.has(stack[s].tag)) {
        spend(budget, stack.length - s);
        return;
      }
    }
    spend(budget, stack.length);
  };

  const applyStyle = (p: Paint, parent: Paint, style: Resolved, el: Element, ancestors: Frame[]) => {
    const get = (prop: string) => {
      const d = style.get(prop);
      return d && !d.unknown ? d.value : undefined;
    };
    const isUnknown = (prop: string) => style.get(prop)?.unknown === true;

    // A responsive show/hide pair: hidden by default, shown by an @media rule
    // (or the reverse). The block is visible on some screen, so it is content,
    // not hidden text. An inline declaration only yields to `!important`. A
    // rule this module could not model that sets the property counts as a
    // possible reveal.
    let mediaDecls: Decl[] | null = null;
    const revealed = (prop: string, hides: (value: string) => boolean): boolean => {
      if (unsure(prop)) return true;
      if (sheet.media.count === 0) return false;
      const own = style.get(prop);
      if (own?.inline && own.important) return false;
      mediaDecls ??= matchingDecls(sheet.media, el, ancestors, budget);
      return mediaDecls.some((d) => d.prop === prop && (d.unknown || !hides(d.value)) && (d.important || !own?.inline));
    };

    const isNone = (v: string) => v === "none" || v.startsWith("none ");
    const display = get("display");
    if (display && isNone(display) && !revealed("display", isNone)) p.hidden ??= "display_none";

    const visibility = get("visibility");
    if (visibility) {
      const isHidden = (v: string) => v === "hidden" || v === "collapse";
      if (isHidden(visibility)) p.visibilityHidden = !revealed("visibility", isHidden);
      else if (visibility === "visible") p.visibilityHidden = false;
    }

    const opacity = get("opacity");
    if (opacity && !unsure("opacity")) {
      const n = Number.parseFloat(opacity);
      if (Number.isFinite(n)) p.opacity = parent.opacity * Math.max(0, Math.min(1, opacity.endsWith("%") ? n / 100 : n));
    }

    // font-size first: em lengths below are relative to it.
    const fontShorthand = get("font");
    const fontSize = get("font-size") ?? (fontShorthand ? sizeFromFontShorthand(fontShorthand) : undefined);
    if (fontSize) {
      const px = fontSizePx(fontSize, parent.fontPx);
      if (px !== null) {
        const tooSmall = (v: string) => (fontSizePx(v, parent.fontPx) ?? DEFAULT_FONT_PX) < HIDDEN_FONT_SIZE_PX;
        const hides = px < HIDDEN_FONT_SIZE_PX;
        p.fontPx = hides && (unsure("font") || revealed("font-size", tooSmall)) ? parent.fontPx : px;
      }
    }

    const overflowProp = ["overflow", "overflow-x", "overflow-y"].find((o) => {
      const v = get(o);
      return v === "hidden" || v === "clip";
    });
    if (overflowProp) {
      const tiny = (v: string) => {
        const px = lengthPx(v, p.fontPx);
        return px !== null && px <= HIDDEN_CLIP_PX;
      };
      const collapsedBy = ["max-height", "height", "max-width", "width"].find((prop) => {
        const v = get(prop);
        return v !== undefined && tiny(v);
      });
      const clipKept = (v: string) => v === "hidden" || v === "clip";
      if (collapsedBy && !revealed(collapsedBy, tiny) && !revealed(overflowProp, clipKept)) p.hidden ??= "collapsed";
    }

    const farNegative = (v: string | undefined) => {
      if (!v) return false;
      const px = lengthPx(v, p.fontPx);
      return px !== null && px <= -HIDDEN_OFFSCREEN_PX;
    };
    const position = get("position");
    if ((position === "absolute" || position === "fixed") && !unsure("position")) {
      const offset = ["left", "top", "margin-left", "margin-top"].find((prop) => farNegative(get(prop)));
      if (offset && !unsure(offset)) p.hidden ??= "off_screen";
    }
    const indent = get("text-indent");
    if (indent) p.indentHidden = farNegative(indent) && !unsure("text-indent");

    if (isUnknown("color")) {
      p.color = null;
    } else {
      const color = get("color");
      if (color) {
        const c = parseColor(color);
        if (c !== "inherit") p.color = c;
      }
    }

    // Background: a solid colour becomes what is behind the text. An image, a
    // gradient or a value this module cannot read makes it unknowable, and
    // text over it is given the benefit.
    const paint = (value: string) => {
      const c = parseColor(value);
      if (c === "inherit") return;
      if (c === null) p.bg = null;
      else if (c.a >= 1) p.bg = c;
      else if (c.a > 0) p.bg = parent.bg ? blend(c, c.a, parent.bg) : null;
    };
    if (isUnknown("background")) p.bg = null;
    const shorthand = get("background");
    if (shorthand) {
      if (HAS_IMAGE.test(shorthand)) {
        p.bg = null;
      } else {
        for (const token of splitOutside(shorthand, " ")) {
          if (!token || BACKGROUND_KEYWORDS.has(token) || NUMERIC_TOKEN.test(token)) continue;
          // A colour, or something unreadable (`var(--x)`, `rebeccapurple`):
          // `paint` makes the background unknown for the second.
          paint(token);
        }
      }
    }
    if (isUnknown("background-color")) p.bg = null;
    const bgColor = get("background-color");
    if (bgColor) paint(bgColor);
    const bgImage = get("background-image");
    if (isUnknown("background-image") || (bgImage && bgImage !== "none")) p.bg = null;
  };

  const openElement = (tag: string, attrs: Map<string, string>) => {
    spend(budget, COST_ELEMENT);
    // Implied end tags, enough for real email markup: an unclosed <p>, <li>,
    // <td> or <tr> ends where the next one starts.
    if (tag === "body") {
      truncate(Math.min(stack.length, stack[1]?.tag === "html" ? 2 : 1));
    } else if (headIndex !== -1 && !HEAD_TAGS.has(tag)) {
      // Body content with no </head>: the head ends here, as in a browser.
      truncate(headIndex);
    }
    if (tag === "td" || tag === "th") closeNearest(CELL, TABLE);
    else if (tag === "tr") closeNearest(ROW, TABLE);
    else if (tag === "tbody" || tag === "thead" || tag === "tfoot") closeNearest(SECTION, TABLE);
    else if (tag === "li") closeNearest(LI, LIST);
    else if (BLOCK_TAGS.has(tag)) closeNearest(P, P_STOPS);

    const parent = stack[stack.length - 1].paint;
    const bare = attrs === EMPTY_ATTRS;
    const classAttr = bare ? undefined : attrs.get("class");
    const el: Element = {
      tag,
      id: bare ? null : attrs.get("id")?.trim() || null,
      classes: classAttr ? classAttr.split(/\s+/).filter(Boolean) : NO_CLASSES,
    };
    let paint = parent;
    const own = (): Paint => (paint === parent ? (paint = { ...parent }) : paint);

    if (OTHER_TEXT_TAGS.has(tag) && !paint.other) own().other = true;

    let inlineStyle: string | undefined;
    if (!bare) {
      // A link is link-coloured unless something says otherwise.
      if (tag === "a" && attrs.has("href")) own().color = DEFAULT_LINK;

      // Presentational attributes: the weakest layer of the cascade.
      const bgAttr = attrs.get("bgcolor");
      if (bgAttr !== undefined) {
        const c = parseAttrColor(bgAttr);
        if (c !== "none") own().bg = c;
      }
      if (attrs.get("background")?.trim()) own().bg = null;
      const colorAttr = tag === "font" ? attrs.get("color") : tag === "body" ? attrs.get("text") : undefined;
      if (colorAttr !== undefined) {
        const c = parseAttrColor(colorAttr);
        if (c !== "none") own().color = c;
      }
      if (attrs.has("hidden")) own().hidden ??= "display_none";
      inlineStyle = attrs.get("style");
    }

    const fromSheet = matchingDecls(sheet.rules, el, stack, budget);
    if (inlineStyle || fromSheet.length > 0) {
      spend(budget, COST_STYLED);
      const style = resolveStyle(fromSheet, inlineStyle ? inlineDeclarations(inlineStyle) : NO_DECLS);
      if (style.size > 0) applyStyle(own(), parent, style, el, stack);
    }

    if (tag === "img" && !paint.other && reasonForBox(paint) === null) {
      const w = Number.parseFloat(attrs.get("width") ?? "");
      const h = Number.parseFloat(attrs.get("height") ?? "");
      // 1x1 is a tracking pixel, not something the recipient looks at.
      if (!(w <= 1 || h <= 1)) visibleImages++;
    }
    if (!VOID_TAGS.has(tag) && stack.length < MAX_DEPTH) {
      if (tag === "head" && headIndex === -1) headIndex = stack.length;
      stack.push({ ...el, paint });
    }
  };

  const addOther = (text: string) => {
    const decoded = decodeEntities(stripTags(text));
    if (countChars(decoded) > 0) otherParts.push(decoded, " ");
  };

  scan(
    html,
    {
      style: noop,
      other: addOther,
      open: (tag, attrStart, attrEnd) => {
        boundary();
        openElement(tag, parseAttrs(html.slice(attrStart, attrEnd)));
      },
      close: (tag) => {
        boundary();
        closeElement(tag);
      },
      text: (start, end) => {
        const p = stack[stack.length - 1].paint;
        const text = decodeEntities(html.slice(start, end));
        const chars = countChars(text);
        if (p.other) {
          if (chars > 0) otherParts.push(text, " ");
          return;
        }
        const reason = chars > 0 ? reasonFor(p) : reasonForBox(p);
        if (reason) {
          if (chars === 0) return;
          hiddenParts.push(text);
          hiddenChars += chars;
          byReason.set(reason, (byReason.get(reason) ?? 0) + chars);
        } else {
          visibleParts.push(text);
          visibleChars += chars;
        }
      },
    },
    budget,
  );

  const total = visibleChars + hiddenChars;
  const hiddenShare = total === 0 ? 0 : hiddenChars / total;
  const substantial = hiddenChars >= HIDDEN_TEXT_MIN_CHARS && hiddenShare >= HIDDEN_TEXT_MIN_SHARE;
  const level: HiddenTextLevel = !substantial
    ? "none"
    : visibleChars < NEARLY_EMPTY_VISIBLE_CHARS
      ? "cloak"
      : "substantial";

  return {
    visibleText: tidy(visibleParts),
    hiddenText: tidy(hiddenParts),
    otherText: tidy(otherParts),
    visibleChars,
    hiddenChars,
    hiddenShare,
    reasons: [...byReason].sort((a, b) => b[1] - a[1]).map(([reason]) => reason),
    visibleImages,
    level,
    incomplete: false,
  };
}

/**
 * The fail-open answer: every word in the markup reported as visible, nothing
 * hidden, no signal. Linear, regex-free on the markup, and it cannot throw.
 */
export function allTextVisible(html: string): TextVisibility {
  const source = typeof html === "string" ? html : "";
  const visibleText = tidy([decodeEntities(stripTags(source))]);
  return {
    visibleText,
    hiddenText: "",
    otherText: "",
    visibleChars: countChars(visibleText),
    hiddenChars: 0,
    hiddenShare: 0,
    reasons: [],
    visibleImages: 0,
    level: "none",
    incomplete: true,
  };
}

/**
 * Splits an HTML body into what the recipient can read and what they cannot.
 *
 * Never throws, and never runs long: malformed markup is read the way a mail
 * client reads it, and a body that exhausts the work budget (or the wall-clock
 * backstop), or trips a bug, comes back from `allTextVisible` with
 * `incomplete: true`.
 */
export function analyzeTextVisibility(
  html: string,
  limits: { work?: number; ms?: number } = {},
): TextVisibility {
  const source = typeof html === "string" ? html : "";
  try {
    return analyze(source, {
      left: limits.work ?? WORK_BUDGET,
      deadline: performance.now() + (limits.ms ?? TIME_BUDGET_MS),
      ticks: 0,
    });
  } catch {
    return allTextVisible(source);
  }
}

const REASON_PHRASES: Record<HiddenReason, string> = {
  same_color: "text the same colour as its background",
  transparent: "transparent text",
  display_none: "text set to display:none",
  visibility_hidden: "text set to visibility:hidden",
  tiny_font: "text at a font size too small to read",
  collapsed: "text in a box collapsed to zero height or width",
  off_screen: "text positioned off screen",
};

/** "text the same colour as its background and text set to display:none". */
export function describeHiddenReasons(reasons: HiddenReason[]): string {
  const phrases = reasons.slice(0, 3).map((r) => REASON_PHRASES[r]);
  if (phrases.length === 0) return "hidden text";
  if (phrases.length === 1) return phrases[0];
  return `${phrases.slice(0, -1).join(", ")} and ${phrases[phrases.length - 1]}`;
}
