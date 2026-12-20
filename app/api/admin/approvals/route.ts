import { route, json } from "@/api/http";
import { requireAdmin } from "@/api/context";
import { listApprovalQueue } from "@/services/sending-approval";

// GET /api/admin/approvals: accounts waiting for (or already given) a manual
// sending decision, with the answers they filed. See services/sending-approval.ts.
export const GET = route(async () => {
  const { db } = await requireAdmin();
  return json({ approvals: await listApprovalQueue(db) });
});
