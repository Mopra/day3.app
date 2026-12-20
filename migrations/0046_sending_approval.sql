ALTER TABLE "accounts" ADD COLUMN "sending_approval_status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "approval_use_case" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "approval_website" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "approval_contact_source" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "approval_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "approval_decided_at" timestamp with time zone;--> statement-breakpoint
-- Grandfathering. Manual approval applies to accounts created from here on, so
-- every account that exists when this migration runs is approved in the same
-- migration and nobody loses sending when it lands. That includes accounts
-- paused for risk: the pause (risk_status) is a separate, stronger block and is
-- checked first, so approving them changes nothing until an operator resumes
-- them. Hand-written (drizzle-kit does not generate data changes); see
-- lib/sending-approval.ts.
UPDATE "accounts" SET "sending_approval_status" = 'approved', "approval_decided_at" = now() WHERE "sending_approval_status" = 'pending';
