import { inArray } from "drizzle-orm";
import type { Database } from "../../shared/db/client.ts";
import { playlistStatus, progressStates, videoStatus } from "../../shared/db/collection.ts";
import { casefold, compareStr, round } from "../../shared/lib/python.ts";
import type { Storage } from "../../shared/storage/index.ts";
import { searchBooks } from "../audiobooks/index.ts";
import { searchChannels } from "../channels/index.ts";
import {
	channelDocument,
	findVideoRecords,
	searchSubtitles,
	searchVideos,
	startedVideos,
	videoDocuments,
} from "../videos/index.ts";
import { parseSearch, type SearchKind } from "./parser.ts";
import { playlistDocuments, searchPlaylists } from "./playlists.ts";

// SearchForm.multi_search (common/src/searching.py) with SearchProcess (search_processor.py): the selected kinds are
// searched, merged by score, name and ID, processed, and grouped. The documents are answered unserialized.

type Doc = Record<string, unknown>;

export type SearchAnswer = {
	results: {
		video_results: Doc[];
		channel_results: Doc[];
		playlist_results: Doc[];
		fulltext_results: Doc[];
		audiobook_results?: Awaited<ReturnType<typeof searchBooks>>;
	};
	queryType: SearchKind;
};

type Hit = { document: Doc; index: "video" | "channel" | "playlist" | "subtitle"; score: number };

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** _display_name: the first non-empty of title, channel_name and playlist_name. */
function displayName(document: Doc): string {
	return text(document.title) || text(document.channel_name) || text(document.playlist_name);
}

/** _identity */
function identity(document: Doc): string {
	return text(document.youtube_id) || text(document.channel_id) || text(document.playlist_id);
}

/** results.sort(key=(-score, display name casefolded, identity)); stable like Python's sort. */
function compareHits(a: Hit, b: Hit): number {
	if (a.score !== b.score) return a.score > b.score ? -1 : 1;
	return (
		compareStr(casefold(displayName(a.document)), casefold(displayName(b.document))) ||
		compareStr(identity(a.document), identity(b.document))
	);
}

export async function multiSearch(
	executor: Database,
	storage: Storage,
	userId: number,
	query: string,
	web: boolean,
	booksEnabled: () => Promise<boolean>,
): Promise<SearchAnswer> {
	const { db } = executor;
	const { kind, terms, filters } = parseSearch(query, web);
	const started = filters.status && kind !== "audiobook" ? await startedVideos(executor, userId) : [];
	const fuzzy = (filters.fuzzy ?? "auto") !== "no";
	const hits: Hit[] = [];
	if ((kind === "simple" || kind === "video") && filters.videoTypes?.length !== 0) {
		const ranked = await searchVideos(db, {
			terms,
			filters: { ...filters, state: filters.status ? videoStatus(db, userId, started, filters.status) : undefined },
			fuzzy,
		});
		const documents = await videoDocuments(
			executor,
			userId,
			await findVideoRecords(
				db,
				ranked.map((entry) => entry.id),
			),
			{ progress: web },
		);
		ranked.forEach((entry, position) => {
			const document = documents[position];
			if (document?.youtube_id !== entry.id) throw new Error(`video ${entry.id} vanished during search`);
			hits.push({ document, index: "video", score: entry.score });
		});
	}
	if (
		(kind === "simple" && !filters.status && (!filters.media || filters.media.includes("channel"))) ||
		kind === "channel"
	) {
		const ranked = await searchChannels(db, {
			terms,
			filters,
			fuzzy,
		});
		for (const entry of ranked)
			hits.push({ document: channelDocument(entry.row), index: "channel", score: entry.score });
	}
	if ((kind === "simple" && (!filters.media || filters.media.includes("playlist"))) || kind === "playlist") {
		const progress = playlistStatus(userId, started);
		const ranked = await searchPlaylists(db, {
			terms,
			filters: {
				...filters,
				state: filters.status ? inArray(progress, progressStates(filters.status)) : undefined,
			},
			fuzzy,
		});
		const documents = await playlistDocuments(
			db,
			storage,
			ranked.map((entry) => entry.row),
		);
		ranked.forEach((entry, position) => {
			const document = documents[position];
			if (!document) throw new Error("missing playlist document");
			hits.push({ document, index: "playlist", score: entry.score });
		});
	}
	if (kind === "full") {
		for (const { _index, _score, ...fragment } of await searchSubtitles(db, { terms, filters })) {
			hits.push({
				document: { ...fragment, vid_thumb_url: `/media/thumb/video/${fragment.youtube_id}.jpg` },
				index: _index,
				score: _score,
			});
		}
	}
	hits.sort(compareHits);
	const results: SearchAnswer["results"] = {
		video_results: [],
		channel_results: [],
		playlist_results: [],
		fulltext_results: [],
	};
	if (kind === "audiobook" || (kind === "simple" && web && (!filters.media || filters.media.includes("audiobook"))))
		results.audiobook_results = (await booksEnabled())
			? await searchBooks(executor, userId, terms, !!filters.web, filters.status)
			: [];
	const groups = { video: results.video_results, channel: results.channel_results, playlist: results.playlist_results };
	for (const { document, index, score } of hits) {
		const processed = { ...document, _index: index, _score: round(score, 2) };
		(index === "subtitle" ? results.fulltext_results : groups[index]).push(processed);
	}
	return { results, queryType: kind };
}
