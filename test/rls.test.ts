import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { applyMigrations } from "./apply-migrations";

// Supabase exposes every table in schema public over its REST API to the anon
// key. The app talks to Postgres only as the table owner, so each table must
// have RLS enabled with no policies: that shuts the REST door and changes
// nothing for the app. This guards tables added later.
describe("row level security", () => {
  it("is enabled on every table in schema public", async () => {
    const pg = new PGlite();
    await applyMigrations(pg);
    const { rows } = await pg.query<{ name: string; rls: boolean }>(
      `select c.relname as name, c.relrowsecurity as rls
         from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public'
          and c.relkind = 'r'
          and c.relname <> '__drizzle_migrations'
        order by c.relname`,
    );
    expect(rows.length).toBeGreaterThan(0);
    const missing = rows.filter((r) => !r.rls).map((r) => r.name);
    expect(
      missing,
      `RLS is off on: ${missing.join(", ")}. Call .enableRLS() on the pgTable in src/db/schema.ts and run npm run db:generate (or enable RLS in the migration).`,
    ).toEqual([]);
  });
});
