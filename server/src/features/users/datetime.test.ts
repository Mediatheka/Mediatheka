import { describe, expect, it } from "vitest";
import { drfDateTime } from "./datetime.ts";

// Python: datetime.isoformat() after timezone.localtime(), as DRF's DateTimeField answers.
describe("drfDateTime", () => {
	it("writes UTC as Z with microseconds", () => {
		expect(drfDateTime("2026-12-06 21:02:26.481680", "UTC")).toBe("2026-12-06T21:02:26.481680Z");
	});

	it("leaves out a zero fraction like isoformat()", () => {
		expect(drfDateTime("2026-01-02 00:00:00.000000", "UTC")).toBe("2026-01-02T00:00:00Z");
	});

	it("converts into the configured time zone with its offset", () => {
		expect(drfDateTime("2026-12-06 23:30:00.000001", "Europe/Berlin")).toBe("2026-12-07T00:30:00.000001+01:00");
		expect(drfDateTime("2026-07-01 12:00:00.500000", "Europe/Berlin")).toBe("2026-07-01T14:00:00.500000+02:00");
		expect(drfDateTime("2026-07-01 12:00:00.000000", "America/St_Johns")).toBe("2026-07-01T09:30:00-02:30");
	});
});
