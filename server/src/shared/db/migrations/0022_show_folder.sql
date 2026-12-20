ALTER TABLE "channel" ADD COLUMN "show_folder" text;--> statement-breakpoint
ALTER TABLE "channel" ADD CONSTRAINT "channel_show_folder_unique" UNIQUE("show_folder");