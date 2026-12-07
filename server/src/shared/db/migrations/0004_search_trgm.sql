CREATE INDEX "channel_name_trgm_gist" ON "channel" USING gist ("name" gist_trgm_ops);--> statement-breakpoint
CREATE INDEX "channel_description_trgm" ON "channel" USING gin ("description" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "playlist_name_trgm_gist" ON "playlist" USING gist ("name" gist_trgm_ops);--> statement-breakpoint
CREATE INDEX "playlist_description_trgm" ON "playlist" USING gin ("description" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "video_description_trgm" ON "video" USING gin ("description" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "video_title_trgm_gist" ON "video" USING gist ("title" gist_trgm_ops);