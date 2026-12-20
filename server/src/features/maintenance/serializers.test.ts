import { expect, it } from "vitest";
import { EmbedError } from "./embed-error.ts";
import { channelFromEmbed } from "./serializers.ts";

const channel = {
	channel_id: "zdf.heute-show-104",
	channel_name: "Show",
	channel_active: true,
	channel_last_refresh: 1,
	channel_tabs: [],
};

it("prefers the embedded kind, then the legacy kind, then the source default", () => {
	expect(channelFromEmbed({ ...channel, kind: "films", channel_kind: "show" }).kind).toBe("films");
	expect(channelFromEmbed({ ...channel, channel_kind: "broadcaster" }).kind).toBe("films");
	expect(channelFromEmbed({ ...channel, channel_kind: "show" }).kind).toBe("series");
	expect(channelFromEmbed(channel).kind).toBe("series");
	expect(channelFromEmbed({ ...channel, channel_id: "ard.Y3JpZDovL2Rhc2Vyc3RlLm5kci5kZS80ODY3" }).kind).toBe("series");
	expect(channelFromEmbed({ ...channel, channel_id: `UC${"a".repeat(22)}` }).kind).toBe("channel");
});

it("refuses an invalid embedded kind", () => {
	expect(() => channelFromEmbed({ ...channel, kind: "episode" })).toThrow(EmbedError);
});
