"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useClerk } from "@clerk/nextjs";
import { useSubscription } from "@clerk/nextjs/experimental";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useApi } from "@/lib/api";
import { formatDate, statusLabel, statusVariant } from "@/lib/format";
import { PLAN_ORDER, isPlanKey, planCanSend, planLabel, type PlanKey } from "@/lib/plans-catalog";
import { useRouter } from "next/navigation";
import { toast } from "sonner";

// Only same-origin app paths: ?next= arrives in a URL anyone can craft, so an
// absolute or protocol-relative value ("//evil.example") must never become a
// redirect target. Prefix checks alone are not enough: the URL parser strips
// tabs and newlines, so "/<TAB>/evil.example" would still land on "//evil.example".
// Resolve it the way the browser will, then keep only the path.
function safeNextPath(value: string | null): string | null {
  // eslint-disable-next-line no-control-regex -- rejecting control characters is the point
  if (!value || !value.startsWith("/") || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
  try {
    const url = new URL(value, window.location.origin);
    if (url.origin !== window.location.origin) return null;
    const path = url.pathname + url.search + url.hash;
    return path.startsWith("//") ? null : path;
  } catch {
    return null;
  }
}
import { UpgradeNudge, UsageSummary } from "@/components/plan-usage";
import { PlanSlider } from "@/components/plan-slider";
import type { Account } from "@/lib/types";

// A past-due payment is the one billing state that needs the user to act outside
// the plan picker — it's fixed in the organization billing settings (Clerk's
// <OrganizationProfile>), so its CTA opens that modal on the billing tab. Everything else in the
// bandwidth model is a self-serve plan change handled by the grid, which drives
// Clerk Billing's checkout/subscription drawers directly.
function pastDueNotice(status: string) {
  if (status !== "past_due") return null;
  return {
    title: "Payment past due",
    body: "Your last payment failed, so sending is paused. Update your payment method to resume. Your plan and audience are untouched.",
  };
}

// The plan and status a row shows. Two rows with the same key look the same here.
const planKey = (a: Account) => `${a.plan}:${a.subscriptionStatus}`;

// The initial account row arrives from the server render (./page.tsx): the stored
// row, so the page paints at once with no Clerk call in front of it.
//
// That row is kept current by the billing webhook, which lands when Clerk
// delivers it. A customer who has just paid must not wait for that, so this page
// asks the server to reconcile with Clerk directly (POST
// /api/account/billing/refresh) at the two moments it matters: when the page
// opens, and when a plan change completes. The endpoint reads the subscription
// from Clerk's server API for this one org, writes the row, and returns it. It
// takes no input, so nothing here can choose a plan.
export function BillingView({ initialAccount }: { initialAccount: Account }) {
  const clerk = useClerk();
  const api = useApi();
  const router = useRouter();
  const [account, setAccount] = useState<Account>(initialAccount);
  useEffect(() => setAccount(initialAccount), [initialAccount]);
  // Latest account, read by the reconcile baseline from a callback (not render).
  const accountRef = useRef<Account>(initialAccount);
  useEffect(() => {
    accountRef.current = account;
  }, [account]);

  // The plan-change reconcile below. `reconcileRun` counts runs so a newer one
  // supersedes an older one; `runBaseline` is the row the in-flight run is
  // waiting to see change (null when none is in flight); `unmounted` stops a
  // request that resolves after the page is gone from scheduling anything.
  const reconcileTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconcileRun = useRef(0);
  const runBaseline = useRef<Account | null>(null);
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false; // StrictMode mounts, cleans up and mounts again in dev
    return () => {
      unmounted.current = true;
      if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
    };
  }, []);

  // Shows a freshly reconciled row. The sidebar's plan pill and the setup strip
  // are rendered by the server layout, which a client navigation does not
  // re-render, so a changed plan also refreshes the route: otherwise the page
  // says "1k" while the pill beside it still says "Free".
  const show = useCallback((fresh: Account, before: Account): boolean => {
    setAccount(fresh);
    accountRef.current = fresh; // readable at once, not only after the next render
    if (planKey(fresh) === planKey(before)) return false;
    router.refresh();
    return true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // On open: one reconcile, after paint. Covers every way the stored row can be
  // behind when someone lands here (a webhook still in flight or lost, a plan
  // changed in Clerk's own organization dialog). Fails soft: on any error the
  // server-rendered row simply stays.
  const openChecked = useRef(false);
  useEffect(() => {
    if (openChecked.current) return; // StrictMode runs effects twice in dev
    openChecked.current = true;
    const before = accountRef.current;
    api
      .post<{ account: Account }>("/api/account/billing/refresh")
      .then(({ account: fresh }) => {
        if (unmounted.current) return;
        // A plan change the user started meanwhile owns the row from here.
        if (reconcileRun.current === 0) show(fresh, before);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // After a plan change the first reconcile normally already carries the new
  // plan, because it asks Clerk rather than waiting for the webhook. Clerk's own
  // API can still be a beat behind its checkout, so if the plan has not moved we
  // ask again a few times before giving up. A cancellation never moves it (the
  // plan runs to the end of the paid period), which is the other reason this is
  // bounded.
  const reconcile = useCallback(() => {
    const runId = ++reconcileRun.current; // supersede any in-flight reconcile
    if (reconcileTimer.current) clearTimeout(reconcileTimer.current);
    // A run that takes over from one still in flight keeps that run's baseline.
    // Starting from the current row instead could mean starting from the plan
    // the first run had just written, and then waiting the full ~12s for a
    // change that already happened.
    const before = runBaseline.current ?? accountRef.current;
    runBaseline.current = before;
    const done = () => {
      if (runId === reconcileRun.current) runBaseline.current = null;
    };
    const MAX_ATTEMPTS = 8; // ~12s
    const INTERVAL_MS = 1500;
    let attempt = 0;

    const tick = async () => {
      // Gone, or a newer change took over.
      if (unmounted.current || runId !== reconcileRun.current) return;
      attempt += 1;
      try {
        const { account: fresh } = await api.post<{ account: Account }>(
          "/api/account/billing/refresh",
        );
        if (unmounted.current || runId !== reconcileRun.current) return;
        if (planKey(fresh) !== planKey(before)) {
          done();
          // Settled. If the user came here from something they were doing
          // (?next=, e.g. the campaign they wanted to send to their list), put
          // them back there now that the plan allows it, instead of leaving
          // them on Billing to find their own way back.
          const next = safeNextPath(new URLSearchParams(window.location.search).get("next"));
          if (next && planCanSend(fresh.plan)) {
            toast.success(`You're on the ${planLabel(fresh.plan)} plan. Taking you back.`);
            router.push(next);
          }
          // After the push, so the refresh applies to the page being shown.
          show(fresh, before);
          return;
        }
        setAccount(fresh);
      } catch {
        // Transient error: keep trying, the next attempt may succeed.
      }
      if (unmounted.current || runId !== reconcileRun.current) return;
      if (attempt < MAX_ATTEMPTS) {
        reconcileTimer.current = setTimeout(tick, INTERVAL_MS);
      } else {
        done();
      }
    };
    void tick();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A second trigger for the same reconcile. Clerk's checkout callback only
  // fires from our own plan buttons; a plan changed some other way while this
  // page is open (Clerk's organization dialog, another tab) would otherwise sit
  // unnoticed until a reload. Clerk's client-side subscription is used ONLY as a
  // signal that something changed. The plan itself is still read by the server.
  //
  // The signal is the plan the client-side subscription shows, in the same
  // `plan:status` form as planKey, so it can be compared with the row.
  const { data: subscription } = useSubscription({ for: "organization" });
  const signal = (() => {
    const live = (subscription?.subscriptionItems ?? [])
      .filter((i) => i.status === "active" || i.status === "past_due")
      .map((i) => ({ slug: i.plan.slug, status: i.status }))
      .filter((i): i is { slug: PlanKey; status: typeof i.status } => isPlanKey(i.slug));
    if (live.length === 0) return null; // still loading, no subscription, or unreadable
    const best = live.reduce((top, i) =>
      PLAN_ORDER.indexOf(i.slug) > PLAN_ORDER.indexOf(top.slug) ? i : top,
    );
    return `${best.slug}:${best.status}`;
  })();
  const lastSignal = useRef<string | null>(null);
  useEffect(() => {
    if (signal === null) return;
    const previous = lastSignal.current;
    lastSignal.current = signal;
    if (previous === null || previous === signal) return;
    // A checkout started here fires both this and onSubscriptionComplete. Do not
    // start a second run for the same change: not while one is in flight, and
    // not when the row already shows what the signal says.
    if (runBaseline.current !== null) return;
    if (planKey(accountRef.current) === signal) return;
    reconcile();
  }, [signal, reconcile]);

  const notice = pastDueNotice(account.subscriptionStatus);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="font-display text-2xl sm:text-3xl">Billing</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Every paid plan includes every feature, the AI assistant too. You only pick
          how many emails you send each month. Upgrade or downgrade anytime.
        </p>
      </div>

      {notice && (
        <Alert variant="destructive">
          <AlertTitle>{notice.title}</AlertTitle>
          <AlertDescription className="flex flex-col items-start gap-3">
            <span>{notice.body}</span>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                clerk.openOrganizationProfile({ __experimental_startPath: "/organization-billing" })
              }
            >
              Update payment method
            </Button>
          </AlertDescription>
        </Alert>
      )}

      <Card className="ring-0">
        <CardHeader>
          <CardTitle className="text-base">Current plan</CardTitle>
        </CardHeader>
        <CardContent>
          {account ? (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
                <div className="flex items-center gap-2">
                  <span className="text-xl font-semibold">{planLabel(account.plan)}</span>
                  <Badge variant={statusVariant(account.subscriptionStatus)}>
                    {statusLabel(account.subscriptionStatus)}
                  </Badge>
                </div>
                {account.subscriptionStatus === "active" && account.currentPeriodEnd && (
                  <div className="text-muted-foreground">
                    Renews {formatDate(account.currentPeriodEnd)}
                  </div>
                )}
              </div>

              <div className="max-w-md">
                <UsageSummary account={account} />
              </div>

              <UpgradeNudge account={account} />
            </div>
          ) : (
            <Skeleton className="h-20 w-full max-w-md" />
          )}
        </CardContent>
      </Card>

      <Card className="ring-0">
        <CardHeader>
          <CardTitle className="text-base">Pick your plan</CardTitle>
        </CardHeader>
        <CardContent>
          {account ? (
            // Slide along the bandwidth ladder to find the tier that covers your
            // volume; Clerk Billing handles checkout and proration behind the CTA,
            // and reconcile brings the account up to date the moment it completes.
            <PlanSlider account={account} onChanged={reconcile} />
          ) : (
            <Skeleton className="h-48 w-full" />
          )}
        </CardContent>
      </Card>
    </div>
  );
}
