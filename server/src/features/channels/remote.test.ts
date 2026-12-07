import { expect, it } from "vitest";
import { recordedYtDlp } from "../downloads/testing.ts";
import { channelTabs } from "./remote.ts";

const SIZES = { channel_size: 50, live_channel_size: 50, shorts_channel_size: 50 };

it("finds the tabs that list a video, in django's order, and asks for one video each", async () => {
	const ytdlp = recordedYtDlp();
	// Only the videos tab has a recorded listing; the others fail and contribute nothing.
	expect(await channelTabs(ytdlp, "UC4QobU6STFB0P71PMvOGN5A", SIZES)).toEqual(["videos"]);
	expect(ytdlp.calls).toEqual([
		"https://www.youtube.com/channel/UC4QobU6STFB0P71PMvOGN5A/videos",
		"https://www.youtube.com/channel/UC4QobU6STFB0P71PMvOGN5A/streams",
		"https://www.youtube.com/channel/UC4QobU6STFB0P71PMvOGN5A/shorts",
	]);
});
