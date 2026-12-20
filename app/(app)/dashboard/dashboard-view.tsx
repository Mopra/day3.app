"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useOrganization } from "@clerk/nextjs";
import { Activity, Gem, Send } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { RowOpen, rowLinkProps } from "@/components/ui/data-list";
import { Reveal } from "@/components/ui/reveal";
import { cn } from "@/lib/utils";
import { formatDate } from "@/lib/format";
import { CampaignStatusBadge } from "@/components/ui/campaign-status-badge";
import { planCanSend, planLabel } from "@/lib/plans-catalog";
import { OnboardingChecklist } from "@/components/onboarding-checklist";
import { FirstSendView } from "@/components/first-send-view";
import { UpgradeNudge, UsageBar, usageInfo } from "@/components/plan-usage";
import type { Account, AccountHealth, CampaignListItem, OnboardingState } from "@/lib/types";
import { customerPauseMessage } from "@/lib/pause-message";
import { SendingApprovalCard } from "@/components/sending-approval-card";
import type { ApprovalView } from "@/lib/sending-approval";

// A single KPI tile. Every stat card shares this skeleton — a muted label with a
// trailing icon, a prominent value, and a footer pinned to the bottom — so the
// three read as one aligned set regardless of how tall their values run.
function StatCard({
  label,
  icon: Icon,
  children,
  footer,
}: {
  label: string;
  icon: LucideIcon;
  children: React.ReactNode;
  footer: React.ReactNode;
}) {
  return (
    <Card>
      <CardContent className="flex flex-1 flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium text-muted-foreground">{label}</span>
          <Icon className="size-4 shrink-0 text-muted-foreground/60" aria-hidden />
        </div>
        <div className="flex flex-1 flex-col">
          <div>{children}</div>
          <div className="mt-auto pt-3 text-sm">{footer}</div>
        </div>
      </CardContent>
    </Card>
  );
}

// Everything this page shows is read on the server (see ./page.tsx) and handed
// down, so the tiles and the recent-campaigns table paint with real values on the
// first frame instead of a screenful of skeletons.
//
// The `Account` here is the row the Clerk billing webhook maintains
// (applySubscriptionEvent) — the page deliberately does NOT trigger
// /api/account/sync, which costs 2–3 Clerk API round trips. A once-per-session
// sync (tester override + webhook-less fallback) runs off the critical path in
// <AppShell>.
export function DashboardView({
  account,
  health,
  onboarding,
  approval,
  campaigns,
}: {
  account: Account;
  health: AccountHealth;
  onboarding: OnboardingState;
  // The manual sending approval, as the request card shows it.
  approval: ApprovalView;
  campaigns: CampaignListItem[];
}) {
  const router = useRouter();
  const { organization } = useOrganization();

  // Day zero is a different page, not a thinner one: until the account has sent
  // to real subscribers, the tiles below describe an account nobody has a
  // question about yet, and the recent-campaigns table is an empty state where
  // the product's whole pitch should be. The first (sandbox) email does not end
  // it: that is when the user is most invested and most needs to hear "your
  // domain, your list, a plan". See <FirstSendView> and
  // docs/dashboard-day-zero-plan.md §A5.
  if (!onboarding.hasSentRealCampaign) {
    return <FirstSendView account={account} onboarding={onboarding} approval={approval} />;
  }

  // Derived, once, so the value and footer of each card stay in sync.
  const canSend = planCanSend(account.plan);
  // Free accounts have a real allowance now (the sandbox one), so they get a real
  // meter instead of a dash — usageInfo resolves the right ceiling per plan.
  const usage = usageInfo(account);
  const sendingDegraded = health.status !== "normal";
  // A free account is in *sandbox* mode, not "broken" — reserve the red/
  // "Disabled" treatment for a real fault (risk pause, or a paid account whose
  // sending is off). Sandbox reads as an informational blue, so day one never
  // looks like something failed.
  const sendingState: "paused" | "sandbox" | "disabled" | "degraded" | "normal" =
    account.riskStatus === "paused"
      ? "paused"
      : !canSend
        ? "sandbox"
        : !account.sendingEnabled
          ? "disabled"
          : sendingDegraded
            ? "degraded"
            : "normal";
  // Olive is "healthy" across the app (see CampaignStatusBadge and the metrics
  // tones); amber is a heads-up; clay/destructive is a stop. Sandbox is caramel
  // because it isn't a health state at all — sending works, it's the audience
  // that's restricted — so it should not read as a shade of "fine" or "wrong".
  const statusDot = {
    paused: "bg-destructive",
    sandbox: "bg-caramel",
    disabled: "bg-destructive",
    degraded: "bg-amber-500",
    normal: "bg-olive",
  }[sendingState];
  const sendingValue = {
    paused: "Paused",
    sandbox: "Test mode",
    disabled: "Disabled",
    degraded: "Enabled",
    normal: "Enabled",
  }[sendingState];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl">Dashboard</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {organization?.name
              ? `Sending overview for ${organization.name}.`
              : "Your sending overview."}
          </p>
        </div>
        <Button render={<Link href="/campaigns/new">New campaign</Link>} />
      </div>

      {account.riskStatus === "paused" && (
        <Alert variant="destructive">
          <AlertTitle>Sending is paused</AlertTitle>
          <AlertDescription>{customerPauseMessage(account.pausedReason)}</AlertDescription>
        </Alert>
      )}

      {/* Usage-driven upgrade path: only appears when the account is running low
          on (or has exhausted) its monthly allowance and a bigger tier exists.
          Hidden when risk-paused, where the alert above is the real next step. */}
      {account.riskStatus !== "paused" && <UpgradeNudge account={account} />}

      {/* The request to send to people outside the team (nothing once approved).
          Hidden under a risk pause: the pause is the stronger stop, and its alert
          above is the one thing to read. */}
      {account.riskStatus !== "paused" && <SendingApprovalCard approval={approval} />}

      <OnboardingChecklist onboarding={onboarding} />

      {/* Reveal *is* the grid, rather than a wrapper around it — an extra div
          here would become the grid item and cost the three cards their equal
          heights. The page title above is deliberately left out of the sequence
          so the thing that says where you are paints immediately. */}
      <Reveal delay={60} className="grid gap-4 md:grid-cols-3">
        <StatCard
          label="Plan"
          icon={Gem}
          footer={
            <Link
              href="/billing"
              className="text-primary underline-offset-4 hover:underline"
            >
              Manage plan
            </Link>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-display text-2xl sm:text-3xl">{planLabel(account.plan)}</span>
            {/* On free, "active" reads as contradictory next to "Sending: set-up
                mode" — say what free actually is. Reserve the status word for paid. */}
            {!canSend ? (
              <Badge variant="secondary">Test mode</Badge>
            ) : (
              <Badge
                variant={
                  account.subscriptionStatus === "active"
                    ? "default"
                    : account.subscriptionStatus === "past_due"
                      ? "destructive"
                      : "outline"
                }
              >
                {account.subscriptionStatus}
              </Badge>
            )}
          </div>
        </StatCard>

        <StatCard
          label="Emails this month"
          icon={Send}
          footer={
            usage.state === "over" && !canSend ? (
              <Link
                href="/billing"
                className="text-primary underline-offset-4 hover:underline"
              >
                Subscribe to keep sending
              </Link>
            ) : (
              <span className="text-muted-foreground tabular-nums">
                {usage.state === "over"
                  ? "Limit reached"
                  : `${Math.max(0, usage.limit - usage.used).toLocaleString()} ${canSend ? "left" : "test emails left"}`}
              </span>
            )
          }
        >
          <div className="space-y-2">
            <div className="font-display text-2xl sm:text-3xl tabular-nums">
              {usage.used.toLocaleString()}
              <span className="text-lg text-muted-foreground">
                {" "}
                / {usage.limit.toLocaleString()}
              </span>
            </div>
            <UsageBar info={usage} />
          </div>
        </StatCard>

        <StatCard
          label="Sending status"
          icon={Activity}
          footer={
            sendingState === "sandbox" ? (
              <span className="text-muted-foreground">Real sends, your team only</span>
            ) : sendingState === "paused" ? (
              <span className="text-muted-foreground">Paused. Contact support.</span>
            ) : sendingState === "disabled" ? (
              <span className="text-muted-foreground">Sending is turned off</span>
            ) : sendingState === "degraded" ? (
              <span className="text-muted-foreground tabular-nums">
                Bounce {(health.bounceRate * 100).toFixed(2)}% · Complaints{" "}
                {(health.complaintRate * 100).toFixed(3)}%
              </span>
            ) : (
              <span className="text-muted-foreground">Operating normally</span>
            )
          }
        >
          <span className="inline-flex items-center gap-2 font-display text-2xl sm:text-3xl">
            <span className={cn("size-2.5 rounded-full", statusDot)} aria-hidden />
            {sendingValue}
          </span>
        </StatCard>
      </Reveal>

      <Reveal delay={120}>
        <Card>
          <CardHeader className="flex flex-row items-center justify-between">
            <CardTitle>Recent campaigns</CardTitle>
            {campaigns.length > 0 && (
              <Link
                href="/campaigns"
                className="text-sm text-primary underline-offset-4 hover:underline"
              >
                View all
              </Link>
            )}
          </CardHeader>
          <CardContent className="px-0">
            {campaigns.length === 0 ? (
              <p className="px-4 py-6 text-center text-sm text-muted-foreground">
                No campaigns yet.{" "}
                <Link href="/campaigns/new" className="text-primary underline-offset-4 hover:underline">
                  Create the first one
                </Link>
                .
              </p>
            ) : (
              <Table className="[&_td:first-child]:pl-4 [&_td:last-child]:pr-4 [&_th:first-child]:pl-4 [&_th:last-child]:pr-4">
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="text-right">Sent</TableHead>
                    <TableHead>Created</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {campaigns.map((c) => (
                    <TableRow key={c.id} {...rowLinkProps(() => router.push(`/campaigns/${c.id}`))}>
                      <TableCell>
                        <Link
                          href={`/campaigns/${c.id}`}
                          className="font-medium hover:underline"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {c.name.trim() || c.subject.trim() || (
                            <span className="text-muted-foreground">Untitled draft</span>
                          )}
                        </Link>
                      </TableCell>
                      <TableCell>
                        <CampaignStatusBadge status={c.status} scheduledAt={c.scheduledAt} />
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {c.sentCount.toLocaleString()}
                      </TableCell>
                      <TableCell className="text-muted-foreground">{formatDate(c.createdAt)}</TableCell>
                      <TableCell className="text-right">
                        <RowOpen href={`/campaigns/${c.id}`} />
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </Reveal>
    </div>
  );
}
