ALTER TABLE "video" ADD COLUMN "variant" varchar(32);--> statement-breakpoint
ALTER TABLE "video" ADD COLUMN "season" integer;--> statement-breakpoint
ALTER TABLE "video" ADD COLUMN "episode" integer;--> statement-breakpoint
ALTER TABLE "video" ADD COLUMN "available_until" timestamp with time zone;