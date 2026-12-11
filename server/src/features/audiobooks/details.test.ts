import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Details, guessPartOrder, isPersonName, proposeDetails } from "./details.ts";

type Recorded = {
	videos: { id: string; title: string; channel: string; language: string | null; description: string }[];
	playlists: {
		id: string;
		title: string;
		channel: string;
		description: string;
		entries: { id: string; title: string | null }[];
	}[];
};

const recorded: Recorded = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "sources.json"), "utf8"));

type Expected = Partial<Omit<Details, "description">>;

const none = { narrator: null, series: null, volume: null, year: null };

// The issue's test sources with their real YouTube titles, channels and descriptions (fixtures/sources.json).
const VIDEOS: Record<string, Expected> = {
	_R55gdpgwQQ: {
		...none,
		title: "Blindsight",
		author: "Peter Watts",
		narrator: "Zachary Reed",
		year: 2006,
		language: "en",
	},
	"9rrJiPMSqxs": { ...none, title: "The Count of Monte Cristo", author: "Alexandre Dumas", narrator: "David Clarke" },
	"7We_HAYds5g": {
		...none,
		title: "The Hound of the Baskervilles",
		author: "Arthur Conan Doyle",
		narrator: "Greg Wagland",
		series: "Sherlock Holmes",
	},
	XTk0iROhSOc: { ...none, title: "At the Mountains of Madness", author: "H. P. Lovecraft", narrator: "Ian Gordon" },
	mp6bOxVdmPU: {
		...none,
		title: "Sinister Magic",
		author: "Lindsay Buroker",
		series: "Death Before Dragons",
		volume: "1",
		language: "en",
	},
	HWIoDZg1VAM: { ...none, title: "The War of the Worlds", author: "H. G. Wells", narrator: "Cori Samuel", year: 1898 },
	Qvef9ktBQec: { ...none, title: "Pride and Prejudice", author: "Jane Austen", narrator: "Karen Savage" },
	"aR9-HVlYfrk": { ...none, title: "Gav and Bob", author: null, language: "en" },
	hQC1XDpyrx4: {
		...none,
		title: "Lovecraft’s Complete Cthulhu Mythos",
		author: "H. P. Lovecraft",
		narrator: "Ian Gordon",
	},
	_M8WMFnSBqs: {
		...none,
		title: "Die Reise zum Mittelpunkt der Erde",
		author: "Jules Verne",
		narrator: "Alexander Wohnhaas",
		language: "de",
	},
	tkaFO3MUXvc: {
		...none,
		title: "In 80 Tagen um die Welt",
		author: "Jules Verne",
		narrator: "Alexander Wohnhaas",
		language: "de",
	},
	T_iOa4cKUOg: {
		...none,
		title: "Der Krieg der Welten",
		author: "H. G. Wells",
		narrator: "Christoph Hackenberg",
		language: "de",
	},
};

const PLAYLISTS: Record<string, Expected & { order: "playlist" | "reversed" }> = {
	PLR7yrLMHm11Xv2FOeHtuhern2tYm_Yd0H: {
		title: "Fall of Civilizations",
		author: "Fall of Civilizations",
		language: "en",
		order: "playlist",
	},
	PLQNcGmVgygljxhsB_ooCHqWVN2myXNCBh: { title: "Night Vale", author: "Ruadhán 1334", order: "playlist" },
	PL1tiwbzkOjQz7D0l_eLJGAISVtcL7oRu_: { title: "Vox Machina", author: "Critical Role", volume: "1", order: "playlist" },
	PL1tiwbzkOjQxD0jjAE7PsWoaCrs0EkBH2: {
		title: "The Mighty Nein",
		author: "Critical Role",
		volume: "2",
		order: "playlist",
	},
	PL82UVANZcT11sTvTQ3yzgKTVeYOcgTpg4: { title: "Maximal Fire", author: "Maximal Fire", order: "reversed" },
	PLLdgkmvSlesbrHzlXRTnPhOKRLpvsS1jZ: {
		title: "Neulich in Aventurien",
		author: "DerKoali",
		language: "de",
		order: "reversed",
	},
};

describe("proposeDetails", () => {
	it.each(recorded.videos.map((video) => [video.title, video] as const))("reads %s", (_title, video) => {
		const proposed = proposeDetails({ kind: "video", ...video });
		expect(proposed).toMatchObject(VIDEOS[video.id] ?? {});
		expect(proposed.description).toBe(video.description.replace(/\r\n?/g, "\n").trim());
	});

	it.each(recorded.playlists.map((playlist) => [playlist.title, playlist] as const))(
		"reads playlist %s",
		(_title, playlist) => {
			const { order, ...expected } = PLAYLISTS[playlist.id] ?? { order: "playlist" };
			const titles = playlist.entries.map((entry) => entry.title);
			expect(proposeDetails({ kind: "playlist", ...playlist, partTitles: titles })).toMatchObject(expected);
			expect(guessPartOrder(titles)).toBe(order);
		},
	);

	it.each([
		[
			"Ursula K. Le Guin - A Wizard of Earthsea (1968) [Book 1] | read by Kobna Holdbrook-Smith",
			{
				title: "A Wizard of Earthsea",
				author: "Ursula K. Le Guin",
				narrator: "Kobna Holdbrook-Smith",
				year: 1968,
			},
		],
		["The Martian {2011} - Andy Weir", { title: "The Martian", author: "Andy Weir", year: 2011 }],
		[
			"Mistborn (The Final Empire, Book 1) by Brandon Sanderson",
			{
				title: "Mistborn",
				author: "Brandon Sanderson",
				series: "The Final Empire",
				volume: "1",
			},
		],
		["Some Story Part 2/5 | Hörbuch", { title: "Some Story", author: null }],
	])("reads the pattern of %s", (title, expected) => {
		expect(
			proposeDetails({ kind: "video", title, channel: "Some Channel Audiobooks", description: null }),
		).toMatchObject(expected);
	});

	it("leaves the author empty when neither title, description nor channel names a person", () => {
		const proposed = proposeDetails({
			kind: "video",
			title: "A Night at the Library",
			channel: "Story Time",
			description: "",
		});
		expect(proposed.author).toBeNull();
	});
});

describe("isPersonName", () => {
	it.each([
		["Peter Watts", true],
		["H. G. Wells", true],
		["Arthur Conan Doyle", true],
		["Ludwig van Beethoven", true],
		["LibriVox Audiobooks", false],
		["A Vox in the Void", false],
		["HorrorBabble", false],
		["Ruadhán 1334", false],
		["Lovecraft's Cthulhu Mythos", false],
	])("%s → %s", (text, expected) => {
		expect(isPersonName(text)).toBe(expected);
	});
});
