import { route, json } from "@/api/http";
import { requireAdmin } from "@/api/context";
import { decideSendingApproval } from "@/services/sending-approval";

// POST /api/admin/accounts/{id}/approve-sending: the operator's decision on an
// account's request to send to people outside its own org. The command audits
// it (logAdminAction) and tells the customer. See services/sending-approval.ts.
export const POST = route<{ params: Promise<{ id: string }> }>(async (_req, { params }) => {
  const { db, auth, userEmail } = await requireAdmin();
  const { id } = await params;
  await decideSendingApproval(db, id, "approved", { email: userEmail, userId: auth.userId });
  return json({ ok: true });
});
