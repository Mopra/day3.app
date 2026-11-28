# Page data loading

**A page reads its data on the server, not in a mount effect.** Each page under
`app/(app)/` is a small server component that resolves the account, runs its reads
concurrently, and hands the result to a `*-view.tsx` client component as props:

```tsx
export default async function CampaignsPage() {
  const { db, account } = await requireAccount();
  const [campaigns, onboarding] = await Promise.all([
    listCampaigns(db, account.id),
    computeOnboardingState(db, account),
  ]);
  return <CampaignsView initialCampaigns={campaigns} onboarding={onboarding} />;
}
```

Why: a client component that fetches on mount cannot start until the RSC navigation
has already finished. That is two serial round trips before anything the user came
for appears, on a DB that is a network hop away. Reading on the server collapses that
to one, and `requireAccount` (`src/api/context.ts`) is memoized with React `cache()`,
so the layout and the page share a single account lookup instead of one per caller.

- The view keeps its rows in `useState` seeded from the prop, with a
  `useEffect(() => setRows(initial), [initial])` resync. Mutations update locally and
  then call `router.refresh()` to re-run the server component.
- **List queries live in `src/api/lists.ts`** and are called by BOTH the server page
  and the `/api/*` route handler the view re-reads after a mutation. Same rule as
  the campaign send path: one implementation, two front doors.
- Timestamps are `mode: "string"` (`tstz` in `src/db/schema.ts`), so rows are plain
  JSON-serializable values and cross the server/client boundary as-is. Do not
  introduce a `Date`-mode column without converting at the boundary.
- `app/(app)/loading.tsx` is what the router shows during the server read. Without
  it, a navigation leaves the *previous* page on screen and reads as a dead click.
- The `[id]` detail pages (campaign, audience, domain, form) read on the server
  too, each through a shared reader in `src/api/` (`readCampaignDetail`,
  `audience-detail.ts`, `readFormDetail`, `findDomain`) that its `/api` route
  also calls. Their paginated lists render page 1 from the server and page in
  the rest from the client.
- Still on client fetch, deliberately: the server-paginated views (the Suppressions
  tab, Activity), which own a `load(offset)` machine that server-rendering page 1
  would duplicate.
