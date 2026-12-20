import { describe, expect, it } from "vitest";
import { type Json, ServerError } from "../../shared/lib/drf-fields.ts";
import recorded from "./fixtures/django-serializer.json" with { type: "json" };
import {
	mergeUserConfig,
	normalizeStored,
	parseUserConfigUpdate,
	representUserConfig,
	type Stored,
	USER_CONFIG_DEFAULTS,
} from "./schema.ts";

// Answers of Django's UserMeConfigSerializer, recorded at v2026.12.07.1.
type Outcome = { valid: Json } | { errors: Json } | { crash: string };
type Answer = { answer: Stored } | { crash: string };
const fixture = recorded as unknown as {
	defaults: Stored;
	update: { input: Json; expect: Outcome }[];
	form: { input: string; expect: Outcome }[];
	represent: { stored: Stored; expect: Answer }[];
};

function check(actual: () => unknown, outcome: Outcome) {
	if ("crash" in outcome) expect(actual).toThrow(ServerError);
	else if ("valid" in outcome) expect(actual()).toEqual({ update: outcome.valid });
	else expect(actual()).toEqual({ errors: outcome.errors });
}

const playback = { autoplay: true, theater_mode: false, playback_speed: 1 };

describe("per-user settings defaults", () => {
	it("extend UserConfig._DEFAULT_USER_SETTINGS with playback preferences", () => {
		expect(USER_CONFIG_DEFAULTS).toEqual({ ...fixture.defaults, ...playback });
	});
});

describe("updates validate like Django's UserMeConfigSerializer(partial=True)", () => {
	for (const { input, expect: outcome } of fixture.update) {
		it(`answers ${JSON.stringify(input).slice(0, 80)}`, () => check(() => parseUserConfigUpdate(input), outcome));
	}

	// The form parser keeps the last of repeated keys, as QueryDict does.
	for (const { input, expect: outcome } of fixture.form) {
		it(`answers the form "${input}"`, () =>
			check(() => parseUserConfigUpdate(Object.fromEntries(new URLSearchParams(input)), { html: true }), outcome));
	}

	it("drops keys it does not declare instead of storing them", () => {
		expect(parseUserConfigUpdate({ is_staff: true, page_size: 5 })).toEqual({ update: { page_size: 5 } });
	});
});

describe("answers represent stored values like UserMeConfigSerializer(config).data", () => {
	for (const { stored, expect: answer } of fixture.represent) {
		it(`answers ${JSON.stringify(stored)}`, () => {
			const values = { ...USER_CONFIG_DEFAULTS, ...stored };
			if ("crash" in answer) expect(() => representUserConfig(values)).toThrow(ServerError);
			else expect(representUserConfig(values)).toEqual({ ...answer.answer, ...playback });
		});
	}

	it("keeps the declared key order", () => {
		const reversed = Object.fromEntries(Object.entries(USER_CONFIG_DEFAULTS).reverse());
		expect(Object.keys(representUserConfig(reversed))).toEqual(Object.keys(USER_CONFIG_DEFAULTS));
	});
});

describe("stored values normalize like UserConfig.get_config", () => {
	it("replaces empty values with the defaults", () => {
		for (const empty of [{}, [], null, "", 0, false]) expect(normalizeStored(empty)).toEqual(USER_CONFIG_DEFAULTS);
	});

	it("leaves complete values alone", () => {
		expect(normalizeStored({ ...USER_CONFIG_DEFAULTS, page_size: 24 })).toBeNull();
	});

	it("fills in keys added since and keeps every stored key", () => {
		expect(normalizeStored({ page_size: 24, retired: "x" })).toEqual({
			...USER_CONFIG_DEFAULTS,
			page_size: 24,
			retired: "x",
		});
	});

	it("resets a retired views or likes sort to the default sort", () => {
		for (const sort of ["views", "likes"]) {
			expect(normalizeStored({ ...USER_CONFIG_DEFAULTS, sort_by: sort, sort_order: "asc" })).toEqual(
				USER_CONFIG_DEFAULTS,
			);
		}
	});

	it("fails where Django fails on values that are not an object", () => {
		for (const broken of [[1], "x", 5, true]) expect(() => normalizeStored(broken)).toThrow(ServerError);
	});
});

describe("updates merge like UserConfig.update_config", () => {
	it("replaces only the named keys", () => {
		expect(mergeUserConfig({ page_size: 24, retired: 1 }, { grid_items: 4 })).toEqual({
			page_size: 24,
			retired: 1,
			grid_items: 4,
		});
	});

	it("fails on stored values that are not an object", () => {
		expect(() => mergeUserConfig([], { grid_items: 4 })).toThrow(ServerError);
	});
});
