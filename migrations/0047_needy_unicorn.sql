CREATE TABLE "transactional_email_recipients" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"email_id" text NOT NULL,
	"address" text NOT NULL,
	"status" text DEFAULT 'queued' NOT NULL,
	"error" text,
	"provider" text,
	"provider_message_id" text,
	"locked_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"delivered_at" timestamp with time zone,
	"bounced_at" timestamp with time zone,
	"complained_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transactional_email_recipients" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_transactional_email_recipients_email_address" ON "transactional_email_recipients" USING btree ("email_id","address");--> statement-breakpoint
CREATE INDEX "idx_transactional_email_recipients_provider_message_id" ON "transactional_email_recipients" USING btree ("provider_message_id");--> statement-breakpoint
CREATE INDEX "idx_transactional_email_recipients_account_status" ON "transactional_email_recipients" USING btree ("account_id","status");