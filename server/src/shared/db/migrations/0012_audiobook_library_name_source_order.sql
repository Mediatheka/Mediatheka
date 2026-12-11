ALTER TABLE "audiobook_part" ADD COLUMN "source_position" integer;--> statement-breakpoint
ALTER TABLE "audiobook_settings" ADD COLUMN "abs_library_name" varchar(256);