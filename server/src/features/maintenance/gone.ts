// The answers of yt-dlp that prove an item is gone from YouTube. Anything else (rate limits, timeouts, a private
// playlist, no answer) is uncertain and must not change what the archive shows.

function reasonAfter(message: string | null | undefined, prefix: string): string | null {
	const error = (message ?? "").startsWith("ERROR: ") ? (message ?? "").slice("ERROR: ".length) : (message ?? "");
	if (!error.startsWith(prefix)) return null;
	// Python's " ".join(reason.lower().split()).
	return error.slice(prefix.length).toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

/** YouTubeItem.is_confirmed_gone (common/src/index_generic.py): YouTube says the channel or playlist is gone. */
export function isConfirmedGone(itemId: string, message: string | null | undefined): boolean {
	const reason = reasonAfter(message, `[youtube:tab] ${itemId}: `);
	if (reason === null) return false;
	return /^(?:youtube said: )?(?:(?:this|the) (?:channel|playlist) does not exist|this account has been terminated)(?:[.!]|$| (?:by|for|due) )/.test(
		reason,
	);
}

/** YoutubeVideo.is_confirmed_unavailable (video/src/index.py): an explicit playability reason for this video. */
export function isConfirmedUnavailable(videoId: string, message: string | null | undefined): boolean {
	let reason = reasonAfter(message, `[youtube] ${videoId}: `);
	if (reason === null) return false;
	if (reason.startsWith("video unavailable. ")) reason = reason.slice("video unavailable. ".length);
	return /^(?:private video|this video is private|this video has been (?:removed|deleted)|this video is no longer available due to a copyright claim|this video is no longer available because the youtube account associated with this video has been terminated)(?:[.!]|$| (?:by |for |due to ))/.test(
		reason,
	);
}
