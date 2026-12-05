ALTER TABLE "sending_domains" ADD COLUMN "ownership_token" text;--> statement-breakpoint
ALTER TABLE "sending_domains" ADD COLUMN "ownership_verified_at" timestamp with time zone;--> statement-breakpoint
-- ownership_verified_at means "this row has proven control of its domain".
-- Every domain verified today proved it the only way there was, so stamp them:
-- a stamped row is never asked for the ownership challenge, also if it later
-- drops back to pending. Hand-written (drizzle-kit does not generate data
-- changes); see services/domain-ownership.ts.
UPDATE "sending_domains" SET "ownership_verified_at" = now() WHERE "verification_status" = 'verified' AND "ownership_verified_at" IS NULL;
