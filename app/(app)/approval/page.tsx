import { requireAccount } from "@/api/context";
import { SendingApprovalCard } from "@/components/sending-approval-card";
import { approvalView } from "@/lib/sending-approval";

// Where a workspace asks to send to people outside its own team, and sees how
// that request is doing. Linked from every place a send is refused for it (the
// campaign page, the automation canvas, the API error message, the decision
// email). Server-rendered from the account row requireAccount already resolved,
// so it costs no query of its own.
export default async function SendingApprovalPage() {
  const { account } = await requireAccount();
  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl">Sending approval</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every new workspace is reviewed by a person before its first real send.
        </p>
      </div>
      <div className="max-w-2xl">
        <SendingApprovalCard approval={approvalView(account)} showApproved />
      </div>
    </div>
  );
}
