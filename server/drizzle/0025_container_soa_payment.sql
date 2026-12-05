-- A statement of account can cover only part of a shipment. Payment is
-- therefore recorded per container, together with the user and timestamp
-- that exported it. NULL means the container has not been marked paid.
ALTER TABLE "container" ADD COLUMN "soa_paid_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "container" ADD COLUMN "soa_paid_by" uuid;--> statement-breakpoint
ALTER TABLE "container" ADD CONSTRAINT "container_soa_paid_by_app_user_id_fk" FOREIGN KEY ("soa_paid_by") REFERENCES "public"."app_user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "container_soa_paid_at_idx" ON "container" USING btree ("soa_paid_at") WHERE "container"."soa_paid_at" is not null;
