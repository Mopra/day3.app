"use client";

import { createContext, useContext, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { ComponentType, Ref, RefAttributes } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LazyMotion } from "motion/react";
import { ClerkLoading, OrganizationSwitcher, UserButton, useAuth } from "@clerk/nextjs";
import { Menu, Sparkles, Workflow } from "lucide-react";
import { Day3Mark } from "@/components/day3-mark";
import { cn } from "@/lib/utils";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { useApi } from "@/lib/api";
import { formatDuration } from "@/lib/format";
import { planCanSend, planLabel } from "@/lib/plans-catalog";
import { AiBudgetProvider, useAiBudget } from "@/components/ai-budget-context";
import { HelpButton } from "@/components/help-button";
import { NotificationBell } from "@/components/notification-bell";
import { CommandPalette } from "@/components/command-palette";
import { NextSteps } from "@/components/next-steps";
import type { OnboardingState } from "@/lib/types";
import { LayoutGridIcon } from "@/components/ui/animated-icons/layout-grid";
import { MailCheckIcon } from "@/components/ui/animated-icons/mail-check";
import { ChartColumnIcon } from "@/components/ui/animated-icons/chart-column";
import { ActivityIcon } from "@/components/ui/animated-icons/activity";
import { UsersIcon } from "@/components/ui/animated-icons/users";
import { FormInputIcon } from "@/components/ui/animated-icons/form-input";
import { EarthIcon } from "@/components/ui/animated-icons/earth";
import { CreditCardIcon } from "@/components/ui/animated-icons/credit-card";
import { KeyRoundIcon } from "@/components/ui/animated-icons/key-round";
import { SettingsIcon } from "@/components/ui/animated-icons/settings";
import { ShieldCheckIcon } from "@/components/ui/animated-icons/shield-check";

type AnimatedIconHandle = {
  startAnimation: () => void;
  stopAnimation: () => void;
};
type AnimatedIcon = ComponentType<
  { size?: number; className?: string } & RefAttributes<AnimatedIconHandle>
>;
// `also` lists other path prefixes that should light this item: the domain
// detail pages still live under /domains, but belong to Sending in the rail.
type NavEntry = { to: string; label: string; icon: AnimatedIcon; also?: string[] };
type NavGroup = { label?: string; items: NavEntry[] };

// Automations has no animated glyph yet. A static lucide icon behind the same
// handle lets NavItem treat every entry alike; hover simply does nothing here.
function WorkflowNavIcon({
  size = 16,
  className,
  ref,
}: {
  size?: number;
  className?: string;
  ref?: Ref<AnimatedIconHandle>;
}) {
  useImperativeHandle(ref, () => ({ startAnimation() {}, stopAnimation() {} }), []);
  return (
    <span className={className}>
      <Workflow size={size} />
    </span>
  );
}

// Two groups: the work (in the order a send actually happens: make it, who
// gets it, grow that list, then watch what happened) and the account. Fewer,
// broader items on purpose; Domains + Senders share one page (Sending), the
// suppression list lives in Audiences, and every send, campaign or API, is on
// Activity. The divider between the groups is what makes a thirteen-item list
// feel like two short ones.
const NAV_GROUPS: NavGroup[] = [
  {
    items: [
      { to: "/dashboard", label: "Dashboard", icon: LayoutGridIcon },
      { to: "/campaigns", label: "Campaigns", icon: MailCheckIcon },
      { to: "/automations", label: "Automations", icon: WorkflowNavIcon },
      { to: "/audiences", label: "Audiences", icon: UsersIcon },
      { to: "/forms", label: "Forms", icon: FormInputIcon },
      { to: "/activity", label: "Activity", icon: ActivityIcon },
      { to: "/metrics", label: "Metrics", icon: ChartColumnIcon },
      { to: "/sending", label: "Sending", icon: EarthIcon, also: ["/domains", "/senders"] },
    ],
  },
  {
    label: "Account",
    items: [
      { to: "/billing", label: "Billing", icon: CreditCardIcon },
      { to: "/api-keys", label: "API keys", icon: KeyRoundIcon },
      { to: "/settings", label: "Settings", icon: SettingsIcon },
    ],
  },
];

function NavItem({
  to,
  label,
  icon: Icon,
  active,
  onNavigate,
}: Omit<NavEntry, "also"> & { active: boolean; onNavigate?: () => void }) {
  const iconRef = useRef<AnimatedIconHandle>(null);
  return (
    <Link
      href={to}
      onClick={onNavigate}
      onMouseEnter={() => iconRef.current?.startAnimation()}
      onMouseLeave={() => iconRef.current?.stopAnimation()}
      className={cn(
        // py-2.5 below md keeps the row at a 44px touch target on a phone; the
        // desktop rhythm (py-2) is restored from md up.
        "flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-muted-foreground transition-colors hover:bg-muted hover:text-foreground md:py-2",
        active && "bg-muted text-foreground",
      )}
    >
      <Icon ref={iconRef} size={16} className="inline-flex shrink-0" />
      {label}
    </Link>
  );
}

// The org's shared AI assist allowance, shown only here — a deliberately quiet
// meter that fills as the budget is used. When spent, it shows when it resets.
// Renders nothing when AI isn't configured.
function SidebarAiBudget() {
  const { enabled, budget } = useAiBudget();
  if (!enabled || !budget) return null;
  const fill = budget.exhausted ? 100 : budget.percentUsed;
  return (
    // px-5 (20px) so the sparkle lines up with the nav/Help icons (nav px-2 +
    // item px-3 = 20px), not the shallower px-3 it used before. pt-3 gives the
    // meter breathing room below the Help item (only applied when it renders).
    <div className="px-5 pt-3 pb-1">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="flex items-center gap-1.5">
          <Sparkles className="size-3" />
          AI assist
        </span>
        <span className="tabular-nums">{fill}%</span>
      </div>
      <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
        <div
          className={cn(
            "h-full rounded-full transition-all",
            budget.exhausted ? "bg-muted-foreground/50" : "bg-foreground/30",
          )}
          style={{ width: `${fill}%` }}
        />
      </div>
      {budget.exhausted && (
        <p className="mt-1 text-[11px] leading-tight text-muted-foreground/70">
          {budget.reason === "month"
            ? "Resets next month"
            : `Resets in ${formatDuration(budget.resetsInSeconds)}`}
        </p>
      )}
    </div>
  );
}

// Switching the active org (via OrganizationSwitcher) only updates Clerk's
// client session — it doesn't navigate, so the server layout's org gate and the
// pages' client-side fetches (keyed off the cookie, not React state) keep their
// stale data until a manual refresh. Watch the active orgId and hard-reload on a
// real change so every page re-resolves against the new org, exactly like the
// manual refresh that already works.
function useReloadOnOrgChange() {
  const { isLoaded, orgId } = useAuth();
  const prevOrgId = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!isLoaded) return;
    const current = orgId ?? null;
    // First loaded render establishes the baseline without reloading.
    if (prevOrgId.current === undefined) {
      prevOrgId.current = current;
      return;
    }
    if (prevOrgId.current !== current) {
      prevOrgId.current = current;
      window.location.reload();
    }
  }, [isLoaded, orgId]);
}

// Session-scoped caches, module-level so they survive component remounts and
// client-side navigations within the same page-session. Keyed by orgId; a real
// org switch does a full window reload (useReloadOnOrgChange), which resets them.
//   - meCache: /api/account/me runs a Clerk getUser server-side; caching it means
//     that round-trip happens once per session instead of on every navigation.
//   - sessionSynced: gates the once-per-session /api/account/sync fallback (and
//     defuses React StrictMode's double-effect in dev).
let meCache: { orgId: string; promise: Promise<{ isAdmin: boolean }> } | null = null;
const sessionSynced = new Set<string>();

// `plan` is resolved by the server layout and passed in — it rides along on the
// account lookup the page already does, so the pill costs no request of its own.
// The account's plan key, already resolved by the server layout, for client
// pages that need to say plan-specific things up front (the Free subscriber cap
// next to Import CSV) without a fetch of their own. Null outside the app shell.
const PlanContext = createContext<string | null>(null);
export function usePlan(): string | null {
  return useContext(PlanContext);
}

const loadMotionFeatures = () =>
  import("@/components/ui/animated-icons/motion-features").then((mod) => mod.default);

export function AppShell({
  children,
  plan,
  onboarding,
}: {
  children: React.ReactNode;
  plan: string;
  // Resolved by the server layout, same memoized account lookup as `plan`. Drives
  // the setup strip above the page content; null when unavailable.
  onboarding?: OnboardingState | null;
}) {
  const api = useApi();
  const pathname = usePathname();
  const { orgId } = useAuth();
  const [isAdmin, setIsAdmin] = useState(false);
  const [navOpen, setNavOpen] = useState(false);
  useReloadOnOrgChange();

  // Close the drawer when the viewport grows past the breakpoint where the
  // sidebar becomes permanent. Its content is `md:hidden`, so a drawer left
  // open across a rotate or a resize would otherwise leave the backdrop up with
  // nothing visible inside it — a locked page with no way out.
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 48rem)");
    const sync = () => {
      if (mq.matches) setNavOpen(false);
    };
    sync();
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (!orgId) return;
    // isAdmin (ADMIN_EMAILS membership) is stable within a session — cache the
    // Clerk getUser behind /api/account/me so it isn't repeated per navigation.
    // Deliberately left on the client, AFTER paint: resolving it in the server
    // layout instead would put a Clerk API round trip in front of every render of
    // every page, to decide whether one nav item appears.
    if (!meCache || meCache.orgId !== orgId) {
      meCache = {
        orgId,
        promise: api
          .get<{ isAdmin: boolean }>("/api/account/me")
          .catch(() => ({ isAdmin: false })),
      };
    }
    void meCache.promise.then((me) => setIsAdmin(!!me.isAdmin));

    // Once per session, off the critical path: refresh entitlements from Clerk's
    // billing API (the session billing claims are only its fallback), pick up a
    // tester publicMetadata override, and lazily seed the account where the Clerk
    // webhook isn't delivered. This is the only place the full (Clerk-API-heavy)
    // sync still runs. Everything else reads the stored row, which the webhook
    // and the billing page's own reconcile keep current.
    if (!sessionSynced.has(orgId)) {
      sessionSynced.add(orgId);
      void api.post("/api/account/sync").catch(() => {});
    }
  }, [api, orgId]);

  const matches = (to: string) => pathname === to || pathname.startsWith(`${to}/`);
  const isActive = (item: NavEntry) => matches(item.to) || (item.also ?? []).some(matches);

  // Admin joins the account group so the rail keeps two groups, not three.
  const groups: NavGroup[] = isAdmin
    ? NAV_GROUPS.map((g, i) =>
        i === NAV_GROUPS.length - 1
          ? { ...g, items: [...g.items, { to: "/admin", label: "Admin", icon: ShieldCheckIcon }] }
          : g,
      )
    : NAV_GROUPS;

  return (
    // The animated nav icons render with `m`, so their animation features load
    // here after first paint instead of with the shell.
    <LazyMotion features={loadMotionFeatures} strict>
    <PlanContext.Provider value={plan}>
    <AiBudgetProvider>
      {/* h-dvh, not h-screen: on iOS Safari `100vh` is the *largest* viewport
          height (URL bar retracted), so a full-height shell puts its bottom
          edge — and any content pinned to it — behind the browser chrome until
          the user scrolls. dvh tracks the visible height instead. */}
      <div className="relative flex h-dvh flex-col bg-background">
        {/*
          The desk. The sidebar carries no background of its own and the content
          panel floats inside a gutter, so everything outside the panel is one
          continuous surface — this gives that surface paper tooth and a single
          slow warm wash, which is what makes the lit panel read as a sheet
          resting on something rather than a div on a flat fill. It also puts the
          app shell in the same visual language as the campaign composer canvas,
          which is deliberately "a lit sheet on a dark desk" already.

          Decorative, non-interactive, and behind everything (`-z-10` paints
          above the parent's fill but below all in-flow content, and the panel's
          own `bg-card` is opaque). Motion stops under prefers-reduced-motion;
          the grain stays, since it isn't motion. See globals.css.

          This layer carries `bg-background` itself, which is load-bearing and
          not a duplicate of the parent's: `-z-10` makes it a stacking context,
          and a stacking context is an isolated group, so the grain's
          soft-light blend can only mix with pixels painted *inside* this div.
          Without a fill of its own the grain would blend against transparency
          and render as nothing at all. `isolate` is therefore redundant here —
          stated anyway so a later refactor that drops the z-index doesn't
          silently leak the blend onto the whole page.
        */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 isolate overflow-hidden bg-background"
        >
          {/*
            Positioned left and low, where the desk is actually visible — a wash
            centred under the content panel would be covered by it.

            Held very low on purpose, and olive leads rather than caramel: the
            surfaces around these are neutral grey, so a warm wash has nothing
            to blend into and any real strength reads as a brown stain on the
            page rather than as depth. Olive is green-grey and disappears into
            neutral far more gracefully than caramel does. If the desk ever
            wants more life, add contrast to the grain before raising these.
          */}
          <div className="absolute -left-32 -top-40 size-[36rem] rounded-full bg-[radial-gradient(circle,color-mix(in_srgb,var(--caramel)_8%,transparent),transparent_70%)] blur-3xl animate-desk-wash-1" />
          <div className="absolute -bottom-48 -left-24 size-[32rem] rounded-full bg-[radial-gradient(circle,color-mix(in_srgb,var(--olive)_11%,transparent),transparent_70%)] blur-3xl animate-desk-wash-2" />
          <div className="d3-desk-grain absolute inset-0" />
        </div>
        {/* Mobile top bar. Below md the sidebar is off-canvas, so the shell needs
            a persistent place to open it from — plus the mark (a way home) and
            the account menu, the two sidebar controls worth keeping one tap
            away. Everything else lives in the drawer. */}
        <header className="flex h-14 shrink-0 items-center gap-1 px-3 md:hidden">
          <button
            type="button"
            onClick={() => setNavOpen(true)}
            aria-label="Open navigation"
            className="-ml-1 flex size-10 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Menu className="size-5" />
          </button>
          <Link href="/dashboard" className="flex h-10 items-center px-1">
            <Day3Mark />
          </Link>
          <div className="ml-auto flex items-center gap-1">
            <UserButton appearance={{ elements: { userButtonTrigger: { padding: 0 } } }} />
          </div>
        </header>

        {/* The off-canvas nav. Same content as the desktop sidebar, so there is
            one nav to maintain; it closes on navigation (see onNavigate) because
            an App Router push doesn't unmount the shell. */}
        <Sheet open={navOpen} onOpenChange={setNavOpen}>
          <SheetContent
            side="left"
            showCloseButton={false}
            className="w-[17rem] max-w-[85vw] overflow-y-auto p-0 md:hidden"
          >
            <SheetTitle className="sr-only">Navigation</SheetTitle>
            <SidebarBody
              plan={plan}
              groups={groups}
              isActive={isActive}
              onNavigate={() => setNavOpen(false)}
            />
          </SheetContent>
        </Sheet>

        <div className="flex min-h-0 flex-1">
          <aside className="hidden w-56 shrink-0 md:flex md:flex-col">
            <SidebarBody plan={plan} groups={groups} isActive={isActive} />
          </aside>
          <div className="flex min-w-0 flex-1 flex-col">
            {/* No top chrome bar on desktop: each page renders its own heading,
                and the account controls live in the sidebar. The content panel
                floats — and now casts, so it reads as a lit sheet lying on the
                desk behind it rather than a differently-coloured rectangle. A
                wide, soft, almost entirely downward shadow: a sheet resting on a
                surface, not a card hovering above one.

                The gutter and inner padding shrink on a phone: at 375px the
                desktop m-5 + px-8 spends 26 % of the width on margin, which is
                what makes a table or a form field feel cramped there. */}
            <main className="mx-3 mb-3 min-h-0 flex-1 overflow-auto rounded-2xl border border-border bg-card px-4 py-5 shadow-[0_18px_50px_-24px_oklch(0_0_0/0.85)] sm:mx-4 sm:mb-4 sm:px-6 md:m-5 md:px-8 md:py-6">
              {/* Inside <main> rather than above it so the strip shares the page's
                  gutter and reads as part of the content, not as a second bar of
                  chrome. It renders nothing once onboarding is done. */}
              {onboarding && <NextSteps onboarding={onboarding} />}
              {children}
            </main>
          </div>
        </div>
      </div>
      <CommandPalette />
    </AiBudgetProvider>
    </PlanContext.Provider>
    </LazyMotion>
  );
}

// The sidebar's contents, shared by the fixed desktop rail and the mobile
// drawer. `onNavigate` is only passed by the drawer — a client-side navigation
// doesn't unmount the shell, so without it the drawer would stay open over the
// page the user just asked for.
function SidebarBody({
  plan,
  groups,
  isActive,
  onNavigate,
}: {
  plan: string;
  groups: NavGroup[];
  isActive: (item: NavEntry) => boolean;
  onNavigate?: () => void;
}) {
  return (
    <div className="flex min-h-full flex-col">
      {/* `d3-mark-link` is what arms the mark's hover count (globals.css): the
          trigger sits on the link, not the svg, so the whole hit area plays it
          rather than only the 46x13 the squares occupy. */}
      <Link
        href="/dashboard"
        onClick={onNavigate}
        className="d3-mark-link flex h-14 items-center px-4"
      >
        <Day3Mark />
      </Link>
      {/* Workspace switcher — top of the sidebar, directly under the mark
          and above the nav: the org scopes everything below it, so it
          reads as the context for the whole list. px-5 (20px) matches the
          nav/Help/AI gutter; the switcher's own left padding is zeroed so
          its avatar sits flush at that gutter rather than a few px right.
          min-w-0 lets a long org name truncate (ellipsis) instead of
          pushing the chevron out of the fixed-width sidebar. */}
      {/* Fixed at the trigger's loaded height (28px), with a placeholder while
          Clerk loads: it renders nothing until then, and the whole nav below
          used to jump down when it arrived. */}
      <div className="min-w-0 px-5 pb-3">
        <div className="relative flex h-7 min-w-0 items-center">
          <ClerkLoading>
            <div className="absolute inset-0 flex items-center gap-2" aria-hidden>
              <span className="size-5 rounded-md bg-muted" />
              <span className="h-3 w-24 rounded bg-muted" />
            </div>
          </ClerkLoading>
          <OrganizationSwitcher
            hidePersonal
            appearance={{
              elements: {
                organizationSwitcherTrigger: {
                  paddingLeft: 0,
                  maxWidth: "100%",
                  minWidth: 0,
                },
                organizationPreview: { minWidth: 0 },
                organizationPreviewTextContainer: { minWidth: 0 },
                organizationPreviewMainIdentifier: {
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                },
              },
            }}
          />
        </div>
      </div>
      <nav className="flex flex-1 flex-col gap-1 px-2">
        {groups.map((group, i) => (
          <div key={group.label ?? i} className="flex flex-col gap-1">
            {/* A hairline plus a quiet label separates the groups. The label sits
                at the nav gutter (px-3 = the item's own padding) so it reads as a
                heading for the items below rather than an item itself. */}
            {i > 0 && <div className="mx-3 mt-2 mb-1 border-t border-border" aria-hidden="true" />}
            {group.label && (
              <span className="px-3 pb-0.5 text-[11px] font-medium tracking-wide text-muted-foreground/70 uppercase">
                {group.label}
              </span>
            )}
            {group.items.map((item) => (
              <NavItem
                key={item.to}
                to={item.to}
                label={item.label}
                icon={item.icon}
                active={isActive(item)}
                onNavigate={onNavigate}
              />
            ))}
          </div>
        ))}
      </nav>
      {/* Notifications + Help — navigation-style items above the AI meter.
          The bell surfaces async account events (finished sends, failed
          schedules, capped signups); no docs site yet, so Help's popover is
          the whole help surface. */}
      <div className="px-2 pt-1 pb-1">
        <NotificationBell />
        <HelpButton />
      </div>
      {/* Plan pill — a persistent reminder of the tier. Free links to
          billing (its whole value is the upgrade path); paid plans just
          show the tier. */}
      <div className="px-4 pb-1">
        {planCanSend(plan) ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">
            {planLabel(plan)} plan
          </span>
        ) : (
          <Link
            href="/billing"
            onClick={onNavigate}
            className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-primary/10 hover:text-foreground"
          >
            {planLabel(plan)} plan · Upgrade
          </Link>
        )}
      </div>
      <SidebarAiBudget />
      {/* Account control, bottom-left of the sidebar — the conventional
          placement for the personal profile/sign-out menu. px-5 (20px)
          matches the nav/Help/AI gutter, and the trigger's own padding is
          zeroed so the avatar sits flush at that gutter. */}
      {/* min-h holds the loaded avatar's height so the sidebar above it does
          not shift when Clerk arrives. */}
      <div className="flex min-h-[52px] items-center px-5 py-3 mb-5">
        <UserButton appearance={{ elements: { userButtonTrigger: { padding: 0 } } }} />
      </div>
    </div>
  );
}
