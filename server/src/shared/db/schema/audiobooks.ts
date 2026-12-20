import { sql } from "drizzle-orm";
import {
	bigint,
	boolean,
	check,
	doublePrecision,
	index,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	unique,
	uniqueIndex,
	varchar,
} from "drizzle-orm/pg-core";
import { appUser } from "./auth.ts";
import { safeInteger } from "./safe-integer.ts";

// Audiobooks: their own records, unrelated to the video archive. A book's files live below
// APP_MEDIA_DIR/audiobooks in the Audiobookshelf layout. Every part is a YouTube video, and its video ID is its identity
// within the book: in the API, in progress and at the end of its file name, so no other part ID exists.

/**
 * The identity of the audiobooks folder: one row, written when the first book is created, whose ID is also in
 * .youtube-archivar/library-id inside the folder. Anything that moves or deletes book files requires the two to
 * match, so an empty folder left by a lost mount is never taken for a library whose books are all gone.
 */
export const audiobookLibrary = pgTable(
	"audiobook_library",
	{
		singleton: boolean("singleton").primaryKey().default(true),
		libraryId: varchar("library_id", { length: 64 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [check("audiobook_library_singleton_check", sql`${t.singleton}`)],
);

/**
 * The audiobooks settings, one row, administrators only: the feature switch (off until an administrator turns it
 * on) and the optional Audiobookshelf connection. The API key is stored encrypted with the auth secret
 * (Better Auth's symmetricEncrypt) and never answered.
 */
export const audiobookSettings = pgTable(
	"audiobook_settings",
	{
		singleton: boolean("singleton").primaryKey().default(true),
		enabled: boolean("enabled").notNull().default(false),
		absUrl: text("abs_url"),
		absApiKey: text("abs_api_key"),
		absLibraryId: varchar("abs_library_id", { length: 128 }),
		/** The library's name as Audiobookshelf last gave it, so settings show it without asking Audiobookshelf. */
		absLibraryName: varchar("abs_library_name", { length: 256 }),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [check("audiobook_settings_singleton_check", sql`${t.singleton}`)],
);

export const audiobook = pgTable(
	"audiobook",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		title: text("title").notNull(),
		author: text("author"),
		narrator: text("narrator"),
		series: text("series"),
		volume: varchar("volume", { length: 16 }),
		year: integer("year"),
		// ISO 639-1, as the edit form offers it.
		language: varchar("language", { length: 16 }),
		description: text("description").notNull().default(""),
		sourceKind: varchar("source_kind", { length: 16 }).notNull(),
		playlistId: varchar("playlist_id", { length: 64 }),
		// The YouTube title and channel the details were proposed from, shown beside the edit form.
		youtubeTitle: text("youtube_title").notNull(),
		channelName: text("channel_name"),
		follow: boolean("follow").notNull().default(false),
		partOrder: varchar("part_order", { length: 16 }).notNull().default("playlist"),
		status: varchar("status", { length: 16 }).notNull(),
		error: text("error"),
		// The book folder relative to APP_MEDIA_DIR/audiobooks, "<Author>/[<Series>/]<name>", reserved for the book while it
		// is still unfinished.
		folder: text("folder").notNull(),
		// In the library: complete and with its details confirmed. Until then its files are in the work area.
		published: boolean("published").notNull().default(false),
		// The last download task; a run that ended without settling the book (a lost worker) shows as an error.
		taskId: varchar("task_id", { length: 64 }),
		// The last change of the book's files whose transaction committed: a journalled change of another ID that is
		// still on disk did not commit and is undone (files.ts).
		diskOp: varchar("disk_op", { length: 64 }),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		safeInteger("audiobook", t.id),
		check("audiobook_source_kind_check", sql`${t.sourceKind} IN ('video', 'playlist', 'list')`),
		check("audiobook_part_order_check", sql`${t.partOrder} IN ('playlist', 'reversed')`),
		check("audiobook_status_check", sql`${t.status} IN ('queued', 'downloading', 'ready', 'needs_details', 'error')`),
		check("audiobook_year_check", sql`${t.year} BETWEEN 0 AND 9999`),
		unique("audiobook_folder_unique").on(t.folder),
		uniqueIndex("audiobook_playlist_id_unique").on(t.playlistId).where(sql`${t.playlistId} IS NOT NULL`),
	],
);

export const audiobookPart = pgTable(
	"audiobook_part",
	{
		bookId: bigint("book_id", { mode: "number" })
			.notNull()
			.references(() => audiobook.id, { onDelete: "cascade" }),
		youtubeId: varchar("youtube_id", { length: 16 }).notNull(),
		// 1-based reading order; it numbers the file and its track tag. Appending keeps it; a new order renumbers.
		position: integer("position").notNull(),
		// The part's place in its source: the playlist, or the pasted list of videos. Parts found or added later
		// continue it in reading order, so "as in the playlist" and "reversed" stay known after a manual order.
		sourcePosition: integer("source_position").notNull(),
		title: text("title"),
		duration: integer("duration"),
		// YouTube's chapters as embedded: [{ start, end, title }] in seconds.
		chapters: jsonb("chapters").notNull().default([]),
		status: varchar("status", { length: 24 }).notNull(),
		// For a ready part: the last failed attempt to download it again; its earlier file stays in place.
		error: text("error"),
		// "Download again" asked for a fresh copy of a ready part; the part stays playable until the copy replaces it.
		refetch: boolean("refetch").notNull().default(false),
	},
	(t) => [
		primaryKey({ columns: [t.bookId, t.youtubeId], name: "audiobook_part_pkey" }),
		check("audiobook_part_position_check", sql`${t.position} >= 1`),
		check(
			"audiobook_part_status_check",
			sql`${t.status} IN ('pending', 'downloading', 'ready', 'skipped_unavailable', 'error')`,
		),
		unique("audiobook_part_position").on(t.bookId, t.position),
	],
);

/**
 * Videos an administrator removed from a book: a followed playlist never adds them again. Adding one by hand to a
 * book made of a list of videos takes it back.
 */
export const audiobookRemovedVideo = pgTable(
	"audiobook_removed_video",
	{
		bookId: bigint("book_id", { mode: "number" })
			.notNull()
			.references(() => audiobook.id, { onDelete: "cascade" }),
		youtubeId: varchar("youtube_id", { length: 16 }).notNull(),
		removedAt: timestamp("removed_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [primaryKey({ columns: [t.bookId, t.youtubeId], name: "audiobook_removed_video_pkey" })],
);

export const audiobookProgress = pgTable(
	"audiobook_progress",
	{
		bookId: bigint("book_id", { mode: "number" })
			.notNull()
			.references(() => audiobook.id, { onDelete: "cascade" }),
		userId: bigint("user_id", { mode: "number" })
			.notNull()
			.references(() => appUser.id, { onDelete: "cascade" }),
		// The video of the part being listened to, so reordering a book never moves a listener to another recording;
		// any save stores it. Removing its part moves it to the next part (else the previous); a part gone otherwise
		// counts as the first part.
		youtubeId: varchar("youtube_id", { length: 16 }),
		// Seconds into that part.
		position: doublePrecision("position").notNull().default(0),
		finished: boolean("finished").notNull().default(false),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(t) => [
		primaryKey({ columns: [t.bookId, t.userId], name: "audiobook_progress_pkey" }),
		check("audiobook_progress_position_check", sql`${t.position} >= 0`),
		index("audiobook_progress_user_id_idx").on(t.userId, t.updatedAt),
	],
);
