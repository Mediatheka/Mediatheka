CREATE TABLE "audiobook_settings" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"abs_url" text,
	"abs_api_key" text,
	"abs_library_id" varchar(128),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audiobook_settings_singleton_check" CHECK ("audiobook_settings"."singleton")
);
