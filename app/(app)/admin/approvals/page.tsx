"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { CheckCircle2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  ListClear,
  ListCount,
  ListEmpty,
  ListFilter,
  ListNoResults,
  ListSearch,
  ListSkeleton,
  ListToolbar,
  useListController,
} from "@/components/ui/data-list";
import { useApi } from "@/lib/api";
import { formatDate, formatDateTime } from "@/lib/format";
import { planLabel } from "@/lib/plans-catalog";
import type { ApprovalStage } from "@/lib/sending-approval";
import type { ApprovalQueueRow } from "@/services/sending-approval";

// The manual sending approval queue: every new workspace waits here until a
// person has read what it wants to send (lib/sending-approval.ts). Opens on the
// requests that are waiting; the filter reaches the rest, so a decision can be
// looked up and reversed, and a workspace that never filed a request can still
// be approved by hand.

const STAGE_LABEL: Record<ApprovalStage, string> = {
  in_review: "Awaiting review",
  not_requested: "No request yet",
  declined: "Declined",
  approved: "Approved",
};

const STAGE_FILTERS = [
  { value: "in_review", label: STAGE_LABEL.in_review },
  { value: "not_requested", label: STAGE_LABEL.not_requested },
  { value: "declined", label: STAGE_LABEL.declined },
  { value: "approved", label: STAGE_LABEL.approved },
  { value: "all", label: "All workspaces" },
];

function stageVariant(stage: ApprovalStage): "default" | "secondary" | "destructive" | "outline" {
  if (stage === "approved") return "default";
  if (stage === "declined") return "destructive";
  return stage === "in_review" ? "secondary" : "outline";
}

export default function AdminApprovalsPage() {
  const api = useApi();
  const [rows, setRows] = useState<ApprovalQueueRow[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const load = useCallback(() => {
    api
      .get<{ approvals: ApprovalQueueRow[] }>("/api/admin/approvals")
      .then((res) => setRows(res.approvals))
      .catch((err) => toast.error(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(load, [load]);

  // Oldest request first: the workspace that has waited longest is the one to
  // answer next.
  const list = useListController(rows, {
    searchText: (r) =>
      `${r.name} ${r.ownerEmail ?? ""} ${r.website ?? ""} ${r.useCase ?? ""} ${r.contactSource ?? ""}`,
    filters: { stage: "in_review" },
    predicate: (r, f) => f.stage === "all" || r.stage === f.stage,
    sortAccessors: { waiting: (r) => r.requestedAt ?? r.signedUpAt },
    initialSort: { key: "waiting", dir: "asc" },
    persist: { key: "admin.approvals" },
  });

  const waiting = useMemo(
    () => (rows ?? []).filter((r) => r.stage === "in_review").length,
    [rows],
  );

  async function decide(row: ApprovalQueueRow, action: "approve" | "decline") {
    if (
      action === "decline" &&
      !window.confirm(`Decline ${row.name}? They are told by email and cannot send to anyone outside their team.`)
    ) {
      return;
    }
    setBusyId(row.accountId);
    try {
      await api.post(`/api/admin/accounts/${row.accountId}/${action}-sending`);
      toast.success(action === "approve" ? `${row.name} approved` : `${row.name} declined`);
      load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl">Sending approvals</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {rows === null
              ? "New workspaces wait here until you let them send."
              : waiting === 0
                ? "Nobody is waiting on you."
                : `${waiting.toLocaleString()} ${waiting === 1 ? "workspace is" : "workspaces are"} waiting on you.`}
          </p>
        </div>
        <Link href="/admin" className="text-sm text-primary underline-offset-4 hover:underline">
          ← Admin
        </Link>
      </div>

      {rows !== null && rows.length > 0 && (
        <ListToolbar>
          <ListSearch
            value={list.search}
            onChange={list.setSearch}
            placeholder="Search workspace, owner or answer…"
          />
          <ListFilter
            value={list.filters.stage}
            onChange={(v) => list.setFilter("stage", v)}
            options={STAGE_FILTERS}
            ariaLabel="Filter by approval state"
          />
          <ListClear show={list.isFiltered} onClear={list.clearFilters} />
          <ListCount shown={list.shown} total={list.total} noun="workspace" className="ml-auto" />
        </ListToolbar>
      )}

      {list.view === null ? (
        <ListSkeleton rows={3} />
      ) : list.isEmpty ? (
        <Card>
          <CardContent>
            <ListEmpty
              icon={CheckCircle2}
              title="Nothing to approve"
              description="No workspace is waiting for a sending decision."
            />
          </CardContent>
        </Card>
      ) : list.isFilteredEmpty ? (
        <Card>
          <CardContent>
            {list.filters.stage === "in_review" && !list.search ? (
              <ListEmpty
                icon={CheckCircle2}
                title="You're all caught up"
                description="No requests are waiting. Use the filter to see workspaces that have not asked yet, or past decisions."
              />
            ) : (
              <ListNoResults onClear={list.clearFilters} />
            )}
          </CardContent>
        </Card>
      ) : (
        list.view.map((row) => (
          <Card key={row.accountId}>
            <CardHeader>
              <CardTitle className="flex flex-wrap items-center gap-3 text-base">
                <Link href={`/admin/accounts/${row.accountId}`} className="hover:underline">
                  {row.name}
                </Link>
                <Badge variant={stageVariant(row.stage)}>{STAGE_LABEL[row.stage]}</Badge>
                <Badge variant="outline">{planLabel(row.plan)}</Badge>
                {row.riskStatus !== "normal" && (
                  <Badge variant="destructive">risk: {row.riskStatus}</Badge>
                )}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3 text-sm">
              <div className="grid gap-1 text-muted-foreground">
                <span>
                  Owner: <span className="text-foreground">{row.ownerEmail ?? "unknown"}</span>
                </span>
                <span>Signed up: {formatDate(row.signedUpAt)}</span>
                <span>
                  Requested: {row.requestedAt ? formatDateTime(row.requestedAt) : "not yet"}
                </span>
                {row.decidedAt && <span>Decided: {formatDateTime(row.decidedAt)}</span>}
                <span>
                  Website:{" "}
                  {row.website ? (
                    <a
                      href={row.website}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="break-all text-foreground hover:underline"
                    >
                      {row.website}
                    </a>
                  ) : (
                    "not given"
                  )}
                </span>
              </div>
              {row.requestedAt ? (
                <dl className="space-y-3 rounded-lg border border-border p-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">What they&apos;ll send</dt>
                    <dd className="mt-0.5 whitespace-pre-wrap">{row.useCase}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">Where their contacts come from</dt>
                    <dd className="mt-0.5 whitespace-pre-wrap">{row.contactSource}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-muted-foreground">
                  This workspace has not filled in the request form yet.
                </p>
              )}
              <div className="flex gap-2">
                <Button
                  size="sm"
                  disabled={busyId === row.accountId || row.stage === "approved"}
                  onClick={() => decide(row, "approve")}
                >
                  Approve
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busyId === row.accountId || row.stage === "declined"}
                  onClick={() => decide(row, "decline")}
                >
                  Decline
                </Button>
              </div>
            </CardContent>
          </Card>
        ))
      )}
    </div>
  );
}
