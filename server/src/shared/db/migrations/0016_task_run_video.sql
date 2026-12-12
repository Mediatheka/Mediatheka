CREATE TABLE "task_run_video" (
	"task_id" varchar(64) NOT NULL,
	"video_id" varchar(64) NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "task_run_video_pkey" PRIMARY KEY("task_id","video_id")
);
--> statement-breakpoint
ALTER TABLE "task_run" ADD COLUMN "data" jsonb;--> statement-breakpoint
ALTER TABLE "task_run_video" ADD CONSTRAINT "task_run_video_task_id_task_run_task_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."task_run"("task_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_run_video_video_id_idx" ON "task_run_video" USING btree ("video_id");