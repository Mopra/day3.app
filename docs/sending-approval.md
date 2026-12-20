# Sending approval

Every new account is approved by a person before it can put mail in a stranger's
inbox. Paying does not approve an account, and nothing automatic does.

Why: on 2026-12-20 a four-day-old paid account spammed through the transactional
API and got the whole AWS SES account paused. The content review, the send ramp
and the reputation breaker all look at mail that is already on its way out. This
gate asks the question before the first real send: who are you, and what will you
send?

## The state

`accounts.sending_approval_status` is `pending` (the column default, so every new
account), `approved` or `declined`. Beside it sit the customer's answers
(`approval_use_case`, `approval_contact_source`, `approval_website`) and two
timestamps (`approval_requested_at`, `approval_decided_at`).

Migration `0046_sending_approval` adds the columns and, in the same migration,
sets every account that exists at that moment to `approved`. Accounts paused for
risk are approved too: the pause (`risk_status`) is a separate, stronger block and
is checked first everywhere, so approving them changes nothing until an operator
resumes them.

It is independent of the plan and of `sending_enabled`. Do not fold it into
either: `entitlementsFor` rewrites `sending_enabled` on every billing event, and
an approval must survive an upgrade, a downgrade and a lapse.

## The rule

`src/lib/sending-approval.ts` is pure (no database, no framework, safe in client
components):

- `canSendToStrangers(account)`: true only for `approved`. Anything else,
  including an unknown value, fails closed.
- `approvalBlocksSend(account, { sandbox })`: the gate. A sandbox send never
  needs approval, because it can only reach the org's own members
  (`src/services/sandbox.ts`).

Refusals carry the code `sending_not_approved` on both front doors. Shared
services throw `HttpError(403, message, undefined, "sending_not_approved")`; the
session wrapper returns the code beside the message and the v1 wrapper passes it
through as the public error code and appends the link to the form.

## Where the gate sits

| Send path | At accept | In the worker |
|---|---|---|
| Campaign submit, schedule, resume, scheduled release | `checkSendEligibility` (`src/services/plans.ts`), reached through `assertSendable` in `src/services/campaign-send.ts` | `send-batch.ts` pauses the campaign |
| Test send | `sendCampaignTest`: recipients must be org members | (sent inline) |
| Transactional `POST /v1/emails` | the route, next to the pause and plan checks | `send-transactional.ts` fails the row |
| Automation publish | `checkSendEligibility` in `publishAutomation` | |
| Automation enroll (app button, `POST /v1/automations/{id}/enroll`, MCP) | `assertEnrollApproved` in `src/services/automations.ts` | `accountHoldReason` in the engine and the send handler: a hold, released on approval |
| Signup form confirmation | (the signup is always stored) | `send-form-confirmation.ts`: only to org members |

Both front doors reach the same functions (hard rule 6). A new send path must
call `approvalBlocksSend` where it accepts the send and again where it sends.

What stays open for a pending or declined account: everything that sends no
mail, sandbox sends on the Free plan, and test sends to the org's own members on
any plan. A paid, unapproved account is not in sandbox mode, so its campaigns and
API sends are refused even to its own members; test sends are how it tries the
product.

The audience-join trigger is deliberately not refused: enrollments are created
and held at the send node, so signups collected while a request is in review are
not lost. A hold older than the engine's staleness cutoff is skipped, like any
other hold.

## The customer flow

`SendingApprovalCard` (`src/components/sending-approval-card.tsx`) is the one
surface: on the dashboard, on the day-zero page once the first test email is out,
and at `/approval`, where the send-blocked notices, the checklist step, the setup
strip, the notification emails and the API error message all link.

- Not requested: the form. What they will send (required, 30 characters or more),
  where their contacts come from (required), website (optional).
  `validateApprovalRequest` is the one validator for the form and the route.
- In review: a thank-you, their answers, and "Change my answers". A request can be
  rewritten while it is `pending`.
- Declined: a short note pointing to connect@day3.app. The form does not reopen;
  an operator reverses the decision from the queue.

`POST /api/account/sending-approval` calls `requestSendingApproval`, which stores
the answers and mails the support inbox (`SUPPORT_EMAIL`, the address the Help
widget writes to) with the owner as Reply-To. The mail is best effort: a failure
is reported to the error sink and the request is still saved and listed.

Copy is first person, from the founder, like `src/lib/pause-message.ts`. The
blocked texts avoid the words the composer scans for when it picks a fix link
("plan", "domain", "address" and so on); `isSendingApprovalReason` matches them
exactly instead. A test enforces both.

## The admin flow

`/admin/approvals` lists the accounts waiting, oldest request first, with the
answers, plan, signup date, owner email and website. The filter also reaches
accounts that have not asked yet and past decisions. Approve and Decline call
`decideSendingApproval`, which works from any state (a decision can be reversed,
and an account can be approved without a request), writes `logAdminAction`
(`account.approve_sending` / `account.decline_sending`) and notifies the account
(`sending_approved` / `sending_declined`, in-app row plus email) only when the
status actually changed.

## Code layout

- `src/lib/sending-approval.ts`: the rule, the stages, the copy, the form validator.
- `src/services/sending-approval.ts`: all database access for the feature.
  Commands: `requestSendingApproval`, `decideSendingApproval`. Query:
  `listApprovalQueue`.
- Tests: `test/sending-approval.test.ts`, plus the admin gate sweep in
  `test/admin-routes.test.ts`.
