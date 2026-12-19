ALTER TABLE "channel" ALTER COLUMN "id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "channel_follow" ALTER COLUMN "channel_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "channel_request" ALTER COLUMN "channel_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "download" ALTER COLUMN "id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "download" ALTER COLUMN "channel_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "playlist" ALTER COLUMN "channel_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "playlist_entry" ALTER COLUMN "video_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "task_run_video" ALTER COLUMN "video_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "subtitle_fragment" ALTER COLUMN "video_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "video" ALTER COLUMN "id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "video" ALTER COLUMN "channel_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "video_watch" ALTER COLUMN "video_id" SET DATA TYPE varchar(200);--> statement-breakpoint
ALTER TABLE "channel" ADD COLUMN "source" varchar(32) DEFAULT 'youtube' NOT NULL;--> statement-breakpoint
ALTER TABLE "download" ADD COLUMN "source" varchar(32) DEFAULT 'youtube' NOT NULL;--> statement-breakpoint
ALTER TABLE "video" ADD COLUMN "source" varchar(32) DEFAULT 'youtube' NOT NULL;