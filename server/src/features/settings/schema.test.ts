import { describe, expect, it } from "vitest";
import { type Json, pyInt, pyStr, ServerError } from "../../shared/lib/drf-fields.ts";
import recorded from "./fixtures/django-serializer.json" with { type: "json" };
import { mergeSettings, parseSettingsUpdate, SETTINGS_DEFAULTS, settingsFor } from "./schema.ts";

// Answers of Django's AppConfigSerializer, recorded at v2026.12.07.1. The enable_cast setting was removed afterwards
//: the inputs and stored settings that name it stay as recorded, their expected answers refuse it as an unknown
// field and leave it out.
type Outcome = { valid: Json } | { errors: Json } | { crash: string };
type Answer = { answer: Json } | { crash: string };
const fixture = recorded as {
	update: { input: Json; expect: Outcome }[];
	represent: { stored: Record<string, Json>; admin: Answer; viewer: Answer }[];
};

describe("settings updates validate like Django's AppConfigSerializer(partial=True)", () => {
	for (const { input, expect: outcome } of fixture.update) {
		it(`answers ${JSON.stringify(input)}`, () => {
			if ("crash" in outcome) {
				expect(() => parseSettingsUpdate(input)).toThrow(ServerError);
			} else if ("valid" in outcome) {
				expect(parseSettingsUpdate(input)).toEqual({ update: outcome.valid });
			} else {
				expect(parseSettingsUpdate(input)).toEqual({ errors: outcome.errors });
			}
		});
	}

	it("refuses every retired download setting, as test_removed_download_settings.py does", () => {
		for (const [key, value] of [
			["extractor_lang", "de, fr"],
			["integrate_ryd", true],
			["add_metadata", "simple"],
		] as const) {
			expect(parseSettingsUpdate({ downloads: { [key]: value } })).toEqual({
				errors: { downloads: { error: `Unknown fields: ${key}` } },
			});
		}
		expect(parseSettingsUpdate({ application: { enable_cast: true } })).toEqual({
			errors: { application: { error: "Unknown fields: enable_cast" } },
		});
		expect(parseSettingsUpdate({ subscriptions: { playlist_size: 5 } })).toEqual({
			errors: { subscriptions: { error: "Unknown fields: playlist_size" } },
		});
	});

	it("names several unknown fields in request order (Django's order varies per process)", () => {
		expect(parseSettingsUpdate({ a: 1, b: 2 })).toEqual({ errors: { error: "Unknown fields: a, b" } });
	});
});

describe("settings answers serialize like Django's AppConfigSerializer(config).data", () => {
	fixture.represent.forEach(({ stored, admin, viewer }, index) => {
		it(`answers stored settings #${index} for admins and other accounts`, () => {
			for (const [isAdmin, answer] of [
				[true, admin],
				[false, viewer],
			] as const) {
				if ("crash" in answer) expect(() => settingsFor(stored, isAdmin)).toThrow(ServerError);
				else expect(settingsFor(stored, isAdmin)).toEqual(answer.answer);
			}
		});
	});

	it("leaves out a stored application.enable_cast, which Cast no longer reads (#152)", () => {
		const stored = { ...SETTINGS_DEFAULTS, application: { enable_cast: false } };
		expect(settingsFor(stored, true).application).toEqual({});
		expect(settingsFor(stored, false).application).toEqual({});
	});

	it("answers the defaults unchanged", () => {
		expect(settingsFor(SETTINGS_DEFAULTS, true)).toEqual(SETTINGS_DEFAULTS);
	});
});

describe("settings merge like AppConfig.update_config", () => {
	it("merges sections key by key and keeps stored keys the update does not name", () => {
		const stored = { ...SETTINGS_DEFAULTS, downloads: { ...SETTINGS_DEFAULTS.downloads, extractor_lang: "de" } };
		const merged = mergeSettings(stored, { downloads: { limit_speed: 5 }, subscriptions: {} });
		expect(merged.downloads).toEqual({ ...SETTINGS_DEFAULTS.downloads, extractor_lang: "de", limit_speed: 5 });
		expect(merged.subscriptions).toEqual(SETTINGS_DEFAULTS.subscriptions);
		expect(stored.downloads.limit_speed).toBeNull();
	});

	it("stores a section the stored settings lack as given", () => {
		const { application: _, ...stored } = SETTINGS_DEFAULTS;
		expect(mergeSettings(stored, { application: { theme_url: null } }).application).toEqual({ theme_url: null });
	});
});

describe("Python conversions", () => {
	it("parses int() strings", () => {
		expect(pyInt(" -1_000 ")).toBe(-1000);
		expect(pyInt("٣")).toBe(3);
		expect(pyInt("1e3")).toBeNull();
		expect(pyInt("")).toBeNull();
	});

	it("formats str() of JSON values", () => {
		expect(pyStr(2 ** 53 - 1)).toBe("9007199254740991");
		expect(pyStr(1e300)).toBe("1e+300");
		expect(pyStr(0.5)).toBe("0.5");
		expect(pyStr(-1.5e-10)).toBe("-1.5e-10");
		expect(pyStr(123456.789)).toBe("123456.789");
		expect(pyStr(["a", { b: false }])).toBe("['a', {'b': False}]");
	});
});
