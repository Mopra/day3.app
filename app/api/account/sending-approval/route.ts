import { route, json, HttpError } from "@/api/http";
import { requireAccount } from "@/api/context";
import { enforceRateLimit } from "@/lib/rate-limit";
import { validateApprovalRequest } from "@/lib/sending-approval";
import { requestSendingApproval } from "@/services/sending-approval";

// POST /api/account/sending-approval: file the request to send to people outside
// the org ("tell us what you'll use Day3 for"). The answers are stored on the
// account and the operator is told; a person then approves or declines from the
// admin queue. Validation is the same pure function the form runs, so the page
// and the server cannot disagree. See lib/sending-approval.ts.
export const POST = route(async (req) => {
  const { db, account } = await requireAccount();
  // Each submit emails the operator, so it shares the Help widget's limit.
  await enforceRateLimit("support", account.id);

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
  const parsed = validateApprovalRequest((raw ?? {}) as Record<string, unknown>);
  if (!parsed.ok) {
    throw new HttpError(400, Object.values(parsed.errors)[0] ?? "Please check the form.");
  }

  await requestSendingApproval(db, account, parsed.value);
  return json({ ok: true });
});
