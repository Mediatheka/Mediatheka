export const channelKinds = ["channel", "series", "films"] as const;
export type ChannelKind = (typeof channelKinds)[number];

export const videoKinds = { channel: "video", series: "episode", films: "film" } as const;
export type VideoKind = (typeof videoKinds)[ChannelKind];

/** Compatibility for clients that distinguish follow-only broadcasters. */
export function legacyKind(kind: ChannelKind) {
	return kind === "films" ? "broadcaster" : kind === "series" ? "show" : null;
}
