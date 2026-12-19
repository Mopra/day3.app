# Content review

Content review is not a campaign feature. Every path that puts mail in a
stranger's inbox runs the same review engine (`src/services/risk.ts`). Campaigns
reach it through `src/queue/handlers/review-campaign.ts`; the transactional API
reaches it through `src/services/content-review.ts`.

This rule exists because it was once false: `POST /v1/emails` had no review at
all, and in September 2026 a phishing run sent 16,642 messages impersonating a
healthcare provider through it without ever creating a campaign. **If you add a
send path, it reviews content. Do not add a second engine, and do not add a path
that skips the one there is.**

Related: [review-trust.md](review-trust.md) (how often the AI pass runs on
transactional mail) and [sending-domains.md](sending-domains.md) (the shared
sandbox domain and cross-account domain bans).

## The transactional fingerprint

The transactional side reviews per **content fingerprint**, not per request (one
API call per recipient makes per-request review unaffordable). Two things about
that fingerprint are load-bearing:

- It **normalises per-recipient variation away** (tokens, addresses, digits,
  query strings) or a password-reset template would be a new shape on every send
  and the cache would never hit.
- It **includes every link and image host**, because `htmlToText` strips tags:
  without the hosts, an approved verdict would cover any email with the same
  words, and an attacker could repoint the button at a credential harvester and
  inherit the approval. Never widen the normaliser without asking what an
  attacker could hide in what it erases.

## No single phishing signal blocks: it takes a pair

In `runDeterministicRiskChecks`, two pairs block:

- `brand_impersonation` + (`credential_harvest`, `account_threat` or
  `foreign_tracking`)
- (`credential_harvest` or `account_threat`) + `disposable_cta`

`account_threat` ("your account will be suspended", "confirm your password") was
once a single-keyword hard block and refused ordinary dunning mail. Only
prohibited industries still block alone.

Each signal alone has an innocent reading that real mail depends on: every signup
confirmation says "verify your account", every newsletter links to the companies
it writes about, and a customer migrating off SendGrid pastes in a template with
the old pixel still in it. Blocking on any one of those breaks a customer's auth
flow on their first day.

The second pair was learned the hard way. Blocked on impersonation, the
attacker's third account dropped the brand link and the pixel, kept "confirm your
billing and payment information" behind a ClickFunnels button, scored `high`, and
sent 475 before the ramp stopped him.

## Hidden text: the review reads what the recipient sees

Our terms say "What the recipient sees is what the email is. No hidden text."
The engine enforces the hidden-text half (link cloaking is not covered yet).

It was learned from a December 2026 casino run on `/v1/emails`. The recipient saw
one clickable banner image. Under it sat several hundred words of an unrelated,
innocent newsletter in black text on a black background. The keyword floor and
the AI pass both read the filler as the email, scored it `medium` and sent it.

`src/lib/hidden-text.ts` (`analyzeTextVisibility`, a plain function) splits a
body into visible and hidden text. The repo has no HTML parser dependency, so it
is a linear scanner in the style of the sanitizer: a stack of open elements and
the few CSS properties that decide visibility. Hidden means:

- text colour (nearly) equal to its **effective** background: inline `style`,
  `bgcolor`, `<font color>`, `<body text>`, colours inherited from ancestors,
  simple `<style>` rules, and the default white canvas. Hex, `rgb()`, `rgba()`,
  `hsl()` and common named colours. Compared as a WCAG contrast ratio;
- `display:none`, the `hidden` attribute, `visibility:hidden`;
- `opacity:0` and transparent text;
- `font-size` of 0 or about 1px;
- `max-height`, `height`, `max-width` or `width` of 0 to 1px with `overflow:hidden`;
- absolute positioning or `text-indent` far off screen.

`mso-hide:all` is not on the list. It hides in Outlook only, and it is half of
the standard responsive pattern (`display:none; mso-hide:all`, shown again by
`@media`).

### Where it cannot know, it says visible

The scanner approximates a mail client. Every gap in the approximation resolves
to "visible", never to "hidden". The rule is enforced in these places, and a new
gap must get the same treatment:

- **Values it cannot read.** A declaration value over 200 characters, `var()`,
  a named colour outside its table (`rebeccapurple`), a `bgcolor` that is not
  hex or a known name: the colour is unknown, and unknown text or background
  colour means no contrast judgement for that text.
- **Background images and gradients.** No contrast judgement under them.
- **Selectors it cannot model.** It models tag, class, id and descendant
  chains, plus `[class=x]` and `[id=x]`. Anything else (`:first-child`,
  `:not()`, other attribute selectors, sibling
  combinators, a selector over 200 characters) could match anything, so every
  property such a rule sets becomes uncertain for the whole document. An
  unmodelled rule that sets `color` or any `background` switches off all colour
  judgements. One that sets `display` means no `display:none` is trusted. State
  pseudo-classes (`:hover`, `:focus`) are ignored: they do not change what the
  recipient first sees.
- **`@media` reveals.** A block hidden by default and shown by any `@media`
  rule, modelled or not, is visible (responsive show/hide).
- **Stylesheet limits.** Past 400 rules or 4 levels of `@media` nesting,
  everything is uncertain.

The price is stated plainly: a sender who knows this can switch colour detection
off with one `:not()` rule, in transactional mail only (campaigns ship without
`<style>`). That is the intended trade. The keyword floor and the AI pass still
read all the text, and a false accusation costs an honest customer more than a
miss costs us.

### Text that is neither visible nor hidden

`<head>` text, `<title>`, `<textarea>`, `<xmp>`, `<iframe>`, `<object>`,
`<select>`, `<template>`, Outlook conditional comments, and anything after a tag,
comment, `<style>` or `<script>` that never closes: mail clients disagree on
these. The scanner counts it as neither, keeps it as `otherText`, and the AI pass
gets it as a third labelled part. Nothing in the HTML is dropped before review.
CSS and script source are code, not text. Tracking pixels are not counted as
visible images.

### It runs on the request path, so it is bounded and fails open

`POST /v1/emails` runs the scanner inline on a body the caller wrote (up to
1 MB). So:

- One linear pass. No regex runs on unbounded input: values and selectors are
  capped before any pattern sees them, comments are stripped with `indexOf`, and
  stylesheet rules are indexed by their last tag, class or id.
- A work budget (`WORK_BUDGET`, counted in units of tags, declarations, selector
  checks) and a wall clock backstop (`TIME_BUDGET_MS`). Real mail uses a small
  fraction of it.
- **On an exhausted budget or any thrown error the result is "all text visible,
  no signal"** (`incomplete: true`), the error is reported, and every other
  check still runs. The AI prompt says the body could not be analysed.

This is a deliberate hole too: a body built to exhaust the budget is not checked
for hidden text. It is still read in full by the keyword floor and the AI pass.

The same request path had three older quadratic regexes (`extractImageSources`,
`htmlToText`, the address eraser in the fingerprint). They are linear rewrites
now and must stay output-identical, because the fingerprint hashes their output:
`test/content-review-cache-floor.test.ts` fuzzes each against the old regex.

### The preheader allowance

Hiding the inbox preview line is standard practice, so a little hidden text is
normal and produces **no signal at all**: no score, no category, no guidance.
Only the amount counts. Characters are letters and digits only, so `&nbsp;`,
zero-width joiners and the rest of a preheader's padding never add up.

| Constant (`src/lib/hidden-text.ts`) | Value | Meaning |
| --- | --- | --- |
| `HIDDEN_TEXT_MIN_CHARS` | 400 | Hidden letters and digits before it counts (about 70 English words; a generous preheader is about 250) |
| `HIDDEN_TEXT_MIN_SHARE` | 0.2 | ...and it must also be at least 20% of all the text, so a duplicated mobile menu in a long newsletter never counts |
| `NEARLY_EMPTY_VISIBLE_CHARS` | 80 | A visible body below this (about a dozen words) is an image or a link, not a message |
| `HIDDEN_CONTRAST_RATIO` | 1.4 | Contrast below this is invisible. `#dddddd` on white is 1.36; `#cccccc` on white is 1.6 and a `#8a8a8a` footer is 3.5, both visible |
| `HIDDEN_FONT_SIZE_PX` | 2 | Font sizes below this are unreadable |
| `HIDDEN_ALPHA` | 0.1 | Opacity or text alpha at or below this is invisible |
| `HIDDEN_CLIP_PX` | 1 | A box this small with `overflow:hidden` shows nothing |
| `HIDDEN_OFFSCREEN_PX` | 500 | Text moved this far off the top or left edge |
| `WORK_BUDGET` | 600,000 | Work units before the scanner gives up and fails open |
| `TIME_BUDGET_MS` | 50 | Wall clock backstop for the same |

Move the code and this table together.

### What it does to the verdict

- **Substantial hidden text beside a real visible body**: category `hidden_text`,
  score 70 (`HIDDEN_TEXT_SCORE` in `risk.ts`), so `high` on its own. A campaign
  is held for a manual check. An automation publishes flagged. Transactional
  mail sends flagged, because `high` refuses nobody.
- **Substantial hidden text and a nearly empty visible body** (the cloak):
  categories `hidden_text` and `hidden_text_cloak`, `blocked`, score 100. A
  campaign or automation is refused for everyone. Transactional mail is refused
  inside the new-account ramp.

`hidden_text_cloak` is deliberately **not** a hard block (`phishing_pair`). An
established sender's transactional mail still sends and lands in the admin
queue, and no workspace is auto-paused. Detection is measured, not guessed, but
the scanner is new and only approximates a mail client's CSS, so it has to meet
real mail before it may drop an established sender's. Promoting it is one line in
`isHardBlock` (`content-review.ts`). A flagged verdict still counts toward the
`watch` tier in [review-trust.md](review-trust.md).

### What the reviewers read

- The **keyword floor** still reads every word, hidden or not. Each signal can
  only add to the verdict, so hidden text can never lower it, and a prohibited
  promotion parked in a hidden block still counts.
- The **AI pass** is shown the visible text as the body ("no visible text, 1
  visible image" for the casino mail), then the hidden text separately, then
  any other text. The hidden part is labelled by its **absolute size**, not its
  share: under `HIDDEN_TEXT_MIN_CHARS` it is called a normal preheader, anything
  longer is never called one, and a substantial one is labelled as invisible to
  the recipient and a deception signal. When only an excerpt fits (1,500
  characters), the prompt says so. The system prompt tells the model never to
  let hidden text make an email look more legitimate.

### Campaign bodies are judged as they ship

Campaign and automation bodies are sanitized at send (no `style`, no `<style>`)
and wrapped in the theme. So those call sites pass `campaignRender: { theme }`,
and the engine analyses the real shipped document:
`wrapEmailDocument(sanitizeHtml(htmlBody), resolveTheme(theme))`. There is no
second model of the theme to drift. A transparent or translucent card is
composited over the page colour, a transparent text colour is hidden text, and a
`display:none` the sanitizer strips ships visible and is reviewed as visible.
Transactional HTML ships as written and is analysed as written, `<style>` blocks
included.

### A cached transactional verdict is a floor

The transactional cache stores one verdict per content fingerprint, and the
fingerprint does not change when a rule is added. So the deterministic floor
runs on every cache hit too (`escalateCachedReview` in `content-review.ts`,
called by `reviewAndStoreContent` and by the request path in
`app/api/v1/emails/route.ts`). If today's floor is worse than the stored row, the
row is raised in place: level and score to the maximum, categories and guidance
merged. It never lowers a verdict, never calls the AI, and leaves `ai_review` and
`trust_tier` alone, so the review-trust counts are not distorted. A clean row for
clean content is not written at all.

Test sends are not content-reviewed (they never were), so they are not covered.
The transactional fingerprint is unchanged: it still hashes all the text.

The regressions live in `test/hidden-text.test.ts`,
`test/hidden-text-hardening.test.ts` (hostile inputs, uncertainty, themes, the AI
prompt), `test/hidden-text-failopen.test.ts` and
`test/content-review-cache-floor.test.ts`.

## Exemptions for honest first-week mail

The same checks were then found refusing (and auto-pausing) honest first-week
users, so three exemptions exist, and each is argued in `risk.ts`:

- No impersonation on the shared sandbox domain (its recipients are the org's own
  members).
- An app-hosting subdomain (`*.vercel.app`, `github.io` and similar) is only
  `disposable_cta` when its tenant label does not name the *sending domain*. Never
  the From name, or `HotDoc` on `hotdoc.vercel.app` would pass.
- A sending label that is the brand plus a closed list of SaaS affixes
  (`getacme`, `acmehq`) is the brand (`isBrandVariant`). A free-form lookalike
  like `hotdoc-billing` is not.

The regressions live in `test/content-review.test.ts` under "honest first-week
mail".

## What blocks and what holds

**Campaigns block on `blocked` and hold on `high`** (paused
`paused_code='review'`, released by admin approve). Automations block on
`blocked` only.

Besides the phishing pairs and prohibited industries, `blocked` is also reached
by the hidden-text cloak, and `high` by substantial hidden text alone (above).

A campaign from a **new account** (inside the ramp) is also held when the AI
names a lure or impersonation, or when a `medium` review mails a list that is
at least 80% consumer mailboxes (`src/services/new-account-hold.ts`).
Established senders' medium mail sends flagged.

## An established sender's transactional mail is never refused by a guess

Day3 is a transactional email service too. `isBlocking(review, account)` refuses:

- a **phishing pair** (`content_reviews.hard_block`, set only when the
  deterministic floor fired a pair; category `phishing_pair`) for everyone;
- any `blocked` verdict (keyword or AI) only while the account is inside the
  new-account ramp;
- `high` for nobody.

An established sender's AI or keyword `blocked` lands in the admin queue and
SENDS. This rule is what stopped Day3 dropping Exit1.dev's SSL-expiry alerts: the
model read an uptime service naming its customer's website as that service
impersonating itself, and a keyword list matched `bitcoin` inside a monitored
site called "Bitcoingo". Reputation (`src/services/health.ts`) is what polices
established senders, because it measures what recipients did.

`enforceBlockedVerdict` auto-pauses a ramped account only on a hard block: a
model guess may refuse a new account's message, never pause its workspace.

Prohibited-industry terms match whole words only (transactional mail quotes names
the sender does not choose), and the terms were picked to avoid `favicon.ico`,
"time slots" and "Order #XXX".

The AI prompt is told Day3 carries transactional mail, that notifications naming
third parties are not impersonation, and whether the From name matches the
sending domain (`fromNameMatchesSendingDomain`).

## The AI pass needs `AI_REVIEW_MODE=ai`

**The AI pass only runs when the worker has `AI_REVIEW_MODE=ai` and
`OPENROUTER_API_KEY`.** `mock` (the default in `.env.worker.example`) is
deterministic-only, and `content_reviews.raw_response_json` is NULL on every row
when that is what production is running. It was, for the whole of the September
2026 incident.

On the transactional path, how often the AI pass runs on a new shape is decided
by review trust: see [review-trust.md](review-trust.md).
