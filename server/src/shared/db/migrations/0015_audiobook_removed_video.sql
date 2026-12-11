CREATE TABLE "audiobook_removed_video" (
	"book_id" bigint NOT NULL,
	"youtube_id" varchar(16) NOT NULL,
	"removed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audiobook_removed_video_pkey" PRIMARY KEY("book_id","youtube_id")
);
--> statement-breakpoint
ALTER TABLE "audiobook_removed_video" ADD CONSTRAINT "audiobook_removed_video_book_id_audiobook_id_fk" FOREIGN KEY ("book_id") REFERENCES "public"."audiobook"("id") ON DELETE cascade ON UPDATE no action;