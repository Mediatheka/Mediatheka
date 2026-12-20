import { z } from "zod";
import { PLAYLIST_ID, VIDEO_ID } from "./sources.ts";

// Request and response shapes of /api/audiobooks/. Keys are snake_case like the rest of the API.

const text = (max: number) => z.string().trim().max(max);
const optionalText = (max: number) =>
	z
		.string()
		.trim()
		.max(max)
		.nullable()
		.transform((value) => value || null);

export const detailsInput = z.object({
	title: text(300).min(1),
	author: optionalText(300),
	narrator: optionalText(300),
	series: optionalText(300),
	volume: optionalText(16),
	year: z.number().int().min(0).max(9999).nullable(),
	language: z
		.string()
		.trim()
		.regex(/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/)
		.nullable(),
	description: z.string().max(20_000),
});
export type DetailsInput = z.infer<typeof detailsInput>;

/** The most parts a book has, whichever way they came: created, appended, followed or given as a new order. */
export const MAX_PARTS = 5000;

export const partOrder = z.enum(["playlist", "reversed"]);

/** One part as the lookup proposed it; title and duration are shown until the download reads them. */
export const partInput = z.object({
	youtube_id: z.string().regex(VIDEO_ID),
	title: text(500).nullable().optional(),
	duration: z.number().int().min(0).nullable().optional(),
	available: z.boolean().optional(),
});
export type PartInput = z.infer<typeof partInput>;

export const lookupRequest = z.object({ links: z.string().max(100_000) });

export const createRequest = z
	.object({
		source_kind: z.enum(["video", "playlist", "list"]),
		playlist_id: z.string().regex(PLAYLIST_ID).nullable().optional(),
		youtube_title: text(1000).min(1),
		channel_name: optionalText(300).optional(),
		/** In the source's order: the playlist's, or reading order for videos. */
		parts: z.array(partInput).min(1).max(MAX_PARTS),
		details: detailsInput,
		part_order: partOrder.optional(),
		follow: z.boolean().optional(),
	})
	.superRefine((value, context) => {
		const issue = (message: string) => context.addIssue({ code: "custom", message });
		if (value.source_kind === "video" && value.parts.length !== 1) issue("A video book has exactly one part.");
		if (value.source_kind === "playlist" && !value.playlist_id) issue("A playlist book needs its playlist_id.");
		if (value.source_kind !== "playlist" && value.playlist_id) issue("Only a playlist book has a playlist_id.");
		if (value.source_kind !== "playlist" && (value.follow || value.part_order === "reversed")) {
			issue("Following and part order are for playlist books.");
		}
	});
export type CreateRequest = z.infer<typeof createRequest>;

export const updateRequest = detailsInput.partial().extend({ follow: z.boolean().optional() }).strict();
export type UpdateRequest = z.infer<typeof updateRequest>;

/**
 * A new reading order: every part's video ID exactly once. As in the playlist, reversed and any manual order are all
 * just lists. part_order (playlist books) says in which order newly followed videos are appended.
 */
export const orderRequest = z
	.object({
		youtube_ids: z.array(z.string().regex(VIDEO_ID)).min(1).max(MAX_PARTS),
		part_order: partOrder.optional(),
	})
	.strict();

/** New parts; the book with them must stay within MAX_PARTS. */
export const appendRequest = z.object({ parts: z.array(partInput).min(1).max(MAX_PARTS) });

export const progressRequest = z
	.object({
		/** The part by its video ID, so a reorder never moves the listener to another recording. */
		youtube_id: z.string().regex(VIDEO_ID).optional(),
		position: z.number().min(0).max(1_000_000).optional(),
		finished: z.boolean().optional(),
	})
	.strict();
export type ProgressRequest = z.infer<typeof progressRequest>;

export type Chapter = { start: number; end: number; title: string | null };

export type ProgressWire = {
	/** The video of the part being listened to; null only for a book without parts. */
	youtube_id: string | null;
	/** That part's current place in the book, 1-based. */
	part: number;
	position: number;
	finished: boolean;
	/** Seconds listened in the whole book: the parts before the current one and the position in it. */
	listened: number;
	updated_at: string;
};

export type BookStatus = "queued" | "downloading" | "ready" | "needs_details" | "error";

export type BookSummary = {
	id: number;
	title: string;
	author: string | null;
	narrator: string | null;
	series: string | null;
	volume: string | null;
	year: number | null;
	language: string | null;
	source_kind: "video" | "playlist" | "list";
	playlist_id: string | null;
	youtube_title: string;
	channel_name: string | null;
	follow: boolean;
	part_order: "playlist" | "reversed";
	/**
	 * Not in the library yet: its files stay in the work area (which Audiobookshelf skips) until every part is
	 * downloaded or skipped and an author is set, then the whole folder moves in at once.
	 */
	unfinished: boolean;
	status: BookStatus;
	error: string | null;
	/** No author yet: Audiobookshelf would file the book under "Unknown author". */
	needs_details: boolean;
	part_count: number;
	ready_parts: number;
	skipped_parts: number;
	/** Seconds of the parts that are not skipped, as far as known. */
	duration: number;
	chapter_count: number;
	/** The video whose thumbnail stands in until cover.jpg exists. */
	cover_youtube_id: string | null;
	cover_url: string;
	created_at: string;
	updated_at: string;
	progress: ProgressWire | null;
};

export type PartWire = {
	position: number;
	/** The part's place in its source (playlist or pasted list); parts added later continue it in reading order. */
	source_position: number;
	/** The part's identity within the book; stream_url and progress use it, so reordering never mixes up parts. */
	youtube_id: string;
	title: string | null;
	duration: number | null;
	chapters: Chapter[];
	status: "pending" | "downloading" | "ready" | "skipped_unavailable" | "error";
	error: string | null;
	/** The part's file in the book folder, once downloaded. */
	file_name: string | null;
	stream_url: string | null;
};

export type BookDetail = BookSummary & {
	description: string;
	/** Where the book's files are now, as the container sees it: library_folder, or the work area while unfinished. */
	folder: string;
	/** The book's folder in the library, e.g. "/media/audiobooks/Peter Watts/2006 - Blindsight {Zachary Reed}". */
	library_folder: string;
	parts: PartWire[];
};

export type ProposedPart = {
	youtube_id: string;
	title: string | null;
	duration: number | null;
	/** Null for playlist entries: a flat listing has no chapters. */
	chapter_count: number | null;
	available: boolean;
};

export type Proposal = {
	source_kind: "video" | "playlist" | "list";
	playlist_id: string | null;
	youtube_title: string;
	channel_name: string | null;
	details: DetailsInput;
	needs_details: boolean;
	part_order: "playlist" | "reversed";
	/** In the source's order. */
	parts: ProposedPart[];
	folder: string;
	files: string[];
};

export type Preview = { folder: string; files: string[] };

export const previewRequest = z.object({
	source_kind: z.enum(["video", "playlist", "list"]),
	details: detailsInput,
	parts: z.array(z.object({ youtube_id: z.string().regex(VIDEO_ID), title: text(500).nullable() })).max(MAX_PARTS),
});
