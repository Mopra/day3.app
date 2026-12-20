"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, Users } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  ListClear,
  ListCount,
  ListEmpty,
  ListFilter,
  ListNoResults,
  ListSearch,
  ListSkeleton,
  ListToolbar,
  RowOpen,
  SortableHead,
  buildFilterOptions,
  rowLinkProps,
  useListController,
} from "@/components/ui/data-list";
import { useApi } from "@/lib/api";
import { formatDateTime, statusLabel, statusVariant } from "@/lib/format";
import { planLabel } from "@/lib/plans-catalog";
import type { Account } from "@/lib/types";
import { SesAccountCard } from "./ses-card";

type FailedJob = {
  id: string;
  jobType: string;
  entityType: string | null;
  entityId: string | null;
  status: string;
  error: string | null;
  createdAt: string;
};

type Overview = {
  accounts: number;
  pausedAccounts: number;
  campaignsByStatus: Record<string, number>;
  failedJobs: FailedJob[];
};

export default function AdminOverviewPage() {
  const api = useApi();
  const router = useRouter();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [accounts, setAccounts] = useState<Account[] | null>(null);

  useEffect(() => {
    api
      .get<Overview>("/api/admin/overview")
      .then(setOverview)
      .catch((err) => toast.error(err.message));
    api
      .get<{ accounts: Account[] }>("/api/admin/accounts")
      .then((res) => setAccounts(res.accounts))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const accountList = useListController(accounts, {
    searchText: (a) => a.name,
    filters: { risk: "all" },
    predicate: (a, f) => f.risk === "all" || a.riskStatus === f.risk,
    sortAccessors: {
      name: (a) => a.name,
      plan: (a) => a.plan,
      subscription: (a) => a.subscriptionStatus,
      sending: (a) => a.sendingEnabled,
      risk: (a) => a.riskStatus,
      used: (a) => a.monthlyEmailSentCount,
    },
    initialSort: { key: "name", dir: "asc" },
    persist: { key: "admin.accounts" },
  });

  const jobList = useListController(overview?.failedJobs ?? null, {
    searchText: (j) => `${j.jobType} ${j.entityType ?? ""} ${j.entityId ?? ""} ${j.error ?? ""}`,
    filters: { status: "all" },
    predicate: (j, f) => f.status === "all" || j.status === f.status,
    sortAccessors: {
      job: (j) => j.jobType,
      status: (j) => j.status,
      createdAt: (j) => j.createdAt,
    },
    initialSort: { key: "createdAt", dir: "desc" },
    // Two lists on one page, so this one's params carry a prefix.
    persist: { key: "admin.failed-jobs", param: "jobs" },
  });

  const riskOptions = useMemo(
    () =>
      buildFilterOptions({
        all: "All accounts",
        values: (accounts ?? []).map((a) => a.riskStatus),
        active: accountList.filters.risk,
      }),
    [accounts, accountList.filters.risk],
  );

  const jobStatusOptions = useMemo(
    () =>
      buildFilterOptions({
        all: "All states",
        values: (overview?.failedJobs ?? []).map((j) => j.status),
        active: jobList.filters.status,
        label: (s) => statusLabel(s),
      }),
    [overview, jobList.filters.status],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-2xl sm:text-3xl">Admin</h1>
        <div className="flex items-center gap-4">
          <Link href="/admin/approvals" className="text-sm text-primary underline-offset-4 hover:underline">
            Sending approvals →
          </Link>
          <Link href="/admin/reviews" className="text-sm text-primary underline-offset-4 hover:underline">
            Campaign reviews →
          </Link>
        </div>
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">Accounts</CardTitle>
          </CardHeader>
          <CardContent>
            {overview ? (
              <span className="text-2xl font-semibold">{overview.accounts}</span>
            ) : (
              <Skeleton className="h-8 w-12" />
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">Paused accounts</CardTitle>
          </CardHeader>
          <CardContent>
            {overview ? (
              <span className="text-2xl font-semibold">{overview.pausedAccounts}</span>
            ) : (
              <Skeleton className="h-8 w-12" />
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm text-muted-foreground">Campaigns</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {overview ? (
              Object.entries(overview.campaignsByStatus).map(([status, count]) => (
                <Badge key={status} variant={statusVariant(status)}>
                  {statusLabel(status)}: {count}
                </Badge>
              ))
            ) : (
              <Skeleton className="h-8 w-32" />
            )}
          </CardContent>
        </Card>
      </div>

      <SesAccountCard />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Accounts</CardTitle>
        </CardHeader>
        <CardContent>
          {accounts && accounts.length > 0 && (
            <ListToolbar className="mb-4">
              <ListSearch
                value={accountList.search}
                onChange={accountList.setSearch}
                placeholder="Search accounts…"
              />
              <ListFilter
                value={accountList.filters.risk}
                onChange={(v) => accountList.setFilter("risk", v)}
                options={riskOptions}
                ariaLabel="Filter by risk"
              />
              <ListClear show={accountList.isFiltered} onClear={accountList.clearFilters} />
              <ListCount
                shown={accountList.shown}
                total={accountList.total}
                noun="account"
                className="ml-auto"
              />
            </ListToolbar>
          )}
          {accountList.view === null ? (
            <ListSkeleton />
          ) : accountList.isEmpty ? (
            <ListEmpty icon={Users} title="No accounts yet" />
          ) : accountList.isFilteredEmpty ? (
            <ListNoResults onClear={accountList.clearFilters} />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <SortableHead label="Name" sortKey="name" sort={accountList.sort} onSort={accountList.toggleSort} />
                  <SortableHead label="Plan" sortKey="plan" sort={accountList.sort} onSort={accountList.toggleSort} />
                  <SortableHead label="Subscription" sortKey="subscription" sort={accountList.sort} onSort={accountList.toggleSort} />
                  <SortableHead label="Sending" sortKey="sending" sort={accountList.sort} onSort={accountList.toggleSort} />
                  <SortableHead label="Risk" sortKey="risk" sort={accountList.sort} onSort={accountList.toggleSort} />
                  <SortableHead label="Used" sortKey="used" sort={accountList.sort} onSort={accountList.toggleSort} align="right" />
                  <TableHead />
                </TableRow>
              </TableHeader>
              <TableBody>
                {accountList.view.map((a) => (
                  <TableRow key={a.id} {...rowLinkProps(() => router.push(`/admin/accounts/${a.id}`))}>
                    <TableCell>
                      <Link
                        href={`/admin/accounts/${a.id}`}
                        className="font-medium hover:underline"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {a.name}
                      </Link>
                    </TableCell>
                    <TableCell>{planLabel(a.plan)}</TableCell>
                    <TableCell>
                      <Badge variant={a.subscriptionStatus === "active" ? "default" : "outline"}>
                        {a.subscriptionStatus}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant={a.sendingEnabled ? "default" : "destructive"}>
                        {a.sendingEnabled ? "enabled" : "disabled"}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <Badge variant={a.riskStatus === "normal" ? "outline" : "destructive"}>
                        {a.riskStatus}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right tabular-nums">
                      {a.monthlyEmailSentCount.toLocaleString()}/{a.monthlyEmailLimit.toLocaleString()}
                    </TableCell>
                    <TableCell className="text-right">
                      <RowOpen href={`/admin/accounts/${a.id}`} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Recent failed jobs</CardTitle>
        </CardHeader>
        <CardContent>
          {!overview ? (
            <ListSkeleton />
          ) : overview.failedJobs.length === 0 ? (
            <ListEmpty
              icon={CheckCircle2}
              title="All clear"
              description="No failed or dead-lettered jobs."
            />
          ) : (
            <>
              <ListToolbar className="mb-4">
                <ListSearch
                  value={jobList.search}
                  onChange={jobList.setSearch}
                  placeholder="Search jobs…"
                />
                <ListFilter
                  value={jobList.filters.status}
                  onChange={(v) => jobList.setFilter("status", v)}
                  options={jobStatusOptions}
                  ariaLabel="Filter by state"
                />
                <ListClear show={jobList.isFiltered} onClear={jobList.clearFilters} />
                <ListCount
                  shown={jobList.shown}
                  total={jobList.total}
                  noun="job"
                  className="ml-auto"
                />
              </ListToolbar>
              {jobList.isFilteredEmpty ? (
                <ListNoResults onClear={jobList.clearFilters} />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <SortableHead label="Job" sortKey="job" sort={jobList.sort} onSort={jobList.toggleSort} />
                      <SortableHead label="Status" sortKey="status" sort={jobList.sort} onSort={jobList.toggleSort} />
                      <TableHead>Entity</TableHead>
                      <TableHead>Error</TableHead>
                      <SortableHead label="When" sortKey="createdAt" sort={jobList.sort} onSort={jobList.toggleSort} />
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {jobList.view!.map((j) => (
                      <TableRow key={j.id}>
                        <TableCell className="font-medium">{j.jobType}</TableCell>
                        <TableCell>
                          <Badge variant={statusVariant(j.status)}>{statusLabel(j.status)}</Badge>
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {j.entityType ? `${j.entityType}: ${j.entityId ?? "—"}` : "—"}
                        </TableCell>
                        <TableCell className="max-w-72 truncate text-muted-foreground">
                          {j.error ?? "—"}
                        </TableCell>
                        <TableCell className="text-muted-foreground">
                          {formatDateTime(j.createdAt)}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
