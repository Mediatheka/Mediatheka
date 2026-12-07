CREATE TABLE "auth_secret" (
	"id" integer PRIMARY KEY NOT NULL,
	"value" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_secret_single_row" CHECK ("auth_secret"."id" = 1)
);
