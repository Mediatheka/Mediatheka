import { describe, expect, it } from "vitest";
import { EXPIRED_TITLE } from "./cookies.ts";
import { fails, ok, replayedYtDlp } from "./testing/harness.ts";

// Ports of backend/download/tests/test_src/test_cookie_lifecycle.py and
// backend/appsettings/tests/test_cookie_sync.py. Django patched YtWrap.extract;
// here the replayed driver answers the liked-videos probe, so the adapter's own
// request path runs. The HTTP layer of /api/appsettings/cookie/ is not wired yet
// (the job queue with password authentication/account sessions); put(), check(), status() and revoke() are what it calls.

const LL = "https://www.youtube.com/playlist?list=LL";
const PLAYLIST = ok({ _type: "playlist", id: "LL", title: "Liked videos", entries: [] });
const REJECTED = fails("ERROR: [youtube:tab] LL: YouTube said: The playlist does not exist.");
const SYNTHETIC = "# Netscape HTTP Cookie File\n.example.invalid\tTRUE\t/\tFALSE\t0\tsynthetic\tvalue\n";
const VIDEO = "https://www.youtube.com/watch?v=00000000000";
const CHANNEL = "https://www.youtube.com/channel/UCQHX6ViZmPsWiYSFAyS0a3Q";

function cookie(session: string | null = "session-a", rotation = "rotation-1"): string {
	const prefix = "#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t0\t";
	const lines = ["# Netscape HTTP Cookie File"];
	if (session) lines.push(`${prefix}__Secure-3PSID\t${session}`);
	lines.push(`${prefix}__Secure-3PSIDTS\t${rotation}`);
	return `${lines.join("\n")}\n`;
}

function setup(settings = {}) {
	const context = replayedYtDlp(settings);
	const { ytdlp, driver, state } = context;
	const probes = () => driver.requests().filter((request) => request.url === LL);
	/** Import by hand, as the first transfer always is. */
	const imported = async () => {
		driver.answer([PLAYLIST]);
		expect(await ytdlp.cookies.put(cookie(), false)).toMatchObject({ ok: true });
		return state.getJson("cookie:imported_at");
	};
	return { ...context, probes, imported };
}

describe("cookie lifecycle", () => {
	it("validation fetches the liked playlist even when it is empty", async () => {
		const { ytdlp, driver, state, probes } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		for (const entries of [[], [{ _type: "url", url: VIDEO, id: "00000000000" }]]) {
			await state.store.transaction((tx) => tx.delete("cookie:valid"));
			driver.answer([ok({ _type: "playlist", id: "LL", title: "Liked videos", entries })]);
			expect(await ytdlp.cookies.validate()).toBe(true);
		}
		expect(probes()).toHaveLength(2);
		expect(probes()[0]).toMatchObject({ cookie: SYNTHETIC, params: { skip_download: true, extract_flat: true } });
	});

	it.each([
		[ok({ _type: "url", url: LL })],
		[ok({ _type: "url_transparent", url: LL })],
		[ok({ id: "LL" })],
		[REJECTED],
	])("validation rejects an unresolved or missing playlist", async (answer) => {
		const { ytdlp, driver, state } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		driver.answer([answer]);
		expect(await ytdlp.cookies.validate()).toBe(false);
		expect(state.getJson("cookie:valid").status).toBe(false);
	});

	it("replacing the cookie invalidates the cached validation", async () => {
		const { ytdlp, state } = setup();
		await state.store.transaction((tx) => tx.set("cookie:valid", JSON.stringify({ status: true }), 3600));
		await ytdlp.cookies.setCookie(SYNTHETIC);
		expect(state.get("cookie:valid")).toBeNull();
		expect((await state.settings()).cookie_import).toBe(true);
	});

	it.each([
		["auth", fails("Login required"), EXPIRED_TITLE],
		["bot", REJECTED, EXPIRED_TITLE],
		["bot", PLAYLIST, "YouTube blocked this request"],
		["auth", fails("Sign in to confirm you're not a bot"), "YouTube blocked this request"],
		["auth", fails("Connection timed out"), undefined],
	] as const)("a %s failure rechecks the account even with a cached success", async (reason, answer, expected) => {
		const { ytdlp, driver, state, probes } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		await state.store.transaction((tx) => tx.set("cookie:valid", JSON.stringify({ status: true }), 3600));
		driver.answer([answer]);
		await ytdlp.cookies.checkFailure(reason);
		expect(probes()).toHaveLength(1);
		const warning = state.getJson("message:youtube-access");
		expect(warning.title).toBe(expected);
		if (expected === EXPIRED_TITLE) {
			expect(warning.messages).toEqual(["Send fresh cookies from the extension, then retry."]);
		}
	});

	it("an expired warning survives a bot check until the cookie validates", async () => {
		const { ytdlp, driver, state } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		driver.answer([fails("Login required")]);
		await ytdlp.cookies.checkFailure("auth");
		driver.answer([PLAYLIST]);
		await ytdlp.cookies.checkFailure("bot");
		expect(state.getJson("message:youtube-access").title).toBe(EXPIRED_TITLE);
		expect(state.rows.get("message:youtube-access")?.expiresAt).toBeNull();
		await ytdlp.cookies.setCookie(SYNTHETIC.replace("value", "replacement"));
		expect(await ytdlp.cookies.validate()).toBe(true);
		expect(state.get("message:youtube-access")).toBeNull();
	});

	it("a cached invalid validation fails closed without a request", async () => {
		const { ytdlp, state, probes } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie:valid", JSON.stringify({ status: false }), 3600));
		expect(await ytdlp.cookies.validate()).toBe(false);
		expect(probes()).toHaveLength(0);
	});

	it.each([
		["bot", true],
		["stale", false],
	] as const)("a working video request clears only the bot warning (%s)", async (reason, cleared) => {
		const { ytdlp, driver, state } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		await ytdlp.cookies.warn(reason);
		driver.answer([ok({ id: "00000000000", title: "00000000000" }, SYNTHETIC)]);
		expect(await ytdlp.extractInfo(VIDEO)).toMatchObject({ ok: true });
		expect(state.get("message:youtube-access") === null).toBe(cleared);
	});

	it("a successful download clears the bot warning", async () => {
		const { ytdlp, driver, state } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		await ytdlp.cookies.warn("bot");
		driver.answer([ok({ id: "00000000000", format_id: "137+140" }, SYNTHETIC)]);
		expect(await ytdlp.download("00000000000")).toEqual({
			ok: true,
			value: { id: "00000000000", format_id: "137+140" },
		});
		expect(driver.requests()[0]).toMatchObject({ action: "download", url: "00000000000" });
		expect(state.get("message:youtube-access")).toBeNull();
	});

	it("a listing does not clear the bot warning", async () => {
		const { ytdlp, driver, state } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		await ytdlp.cookies.warn("bot");
		driver.answer([ok({ _type: "playlist", id: "UCQHX6ViZmPsWiYSFAyS0a3Q", entries: [] }, SYNTHETIC)]);
		expect(await ytdlp.listEntries(CHANNEL)).toMatchObject({ ok: true });
		expect(state.get("message:youtube-access")).not.toBeNull();
	});

	it("an auth failure of a job request triggers the account check", async () => {
		const { ytdlp, driver, state, probes } = setup({ cookie_import: true });
		await state.store.transaction((tx) => tx.set("cookie", SYNTHETIC, null));
		driver.answer([fails("ERROR: [youtube] 00000000000: Login required")]);
		expect(await ytdlp.extractInfo(VIDEO)).toMatchObject({ ok: false, failure: { reason: "auth" } });
		expect(probes()).toHaveLength(1);
		expect(probes()[0]?.cookie).toBe(SYNTHETIC);
		expect(state.getJson("message:youtube-access").title).toBe(EXPIRED_TITLE);
	});
});

describe("cookie sync", () => {
	it("stores a rotation without a YouTube request", async () => {
		const { ytdlp, state, probes, imported } = setup();
		const firstImport = await imported();
		const before = probes().length;
		const answer = await ytdlp.cookies.put(cookie("session-a", "rotation-2"), true);
		expect(answer).toMatchObject({ ok: true, body: { cookie_enabled: true, status: true } });
		expect(probes()).toHaveLength(before);
		expect(state.get("cookie")).toContain("rotation-2");
		// Same login session: members-only rechecks keep their cooldown.
		expect(state.getJson("cookie:imported_at")).toEqual(firstImport);
	});

	it("a failed check keeps the cookie and cookie use", async () => {
		const { ytdlp, driver, state, probes, imported } = setup();
		await imported();
		await state.store.transaction((tx) => tx.delete("cookie:valid"));
		const before = probes().length;
		driver.answer([REJECTED]);
		const answer = await ytdlp.cookies.put(cookie("session-a", "rotation-2"), true);
		expect(answer).toMatchObject({ ok: true, body: { status: false } });
		expect(probes()).toHaveLength(before + 1);
		expect(state.get("cookie")).toContain("rotation-2");
		expect((await state.settings()).cookie_import).toBe(true);
	});

	it("a cached failure does not hide a repaired session", async () => {
		const { ytdlp, driver, state, probes, imported } = setup();
		await imported();
		await state.store.transaction((tx) => tx.set("cookie:valid", JSON.stringify({ status: false }), 3600));
		const before = probes().length;
		driver.answer([PLAYLIST]);
		const answer = await ytdlp.cookies.put(cookie("session-a", "rotation-2"), true);
		expect(probes()).toHaveLength(before + 1);
		expect(answer).toMatchObject({ ok: true, body: { status: true } });
	});

	it("an expired warning forces a new check and clears", async () => {
		const { ytdlp, driver, state, probes, imported } = setup();
		await imported();
		await ytdlp.cookies.warn("stale");
		const before = probes().length;
		driver.answer([PLAYLIST]);
		await ytdlp.cookies.put(cookie("session-a", "rotation-2"), true);
		expect(probes()).toHaveLength(before + 1);
		expect(state.get("message:youtube-access")).toBeNull();
	});

	it("a new login session counts as an import", async () => {
		const { ytdlp, driver, state, probes, imported, tick } = setup();
		const firstImport = await imported();
		tick();
		const before = probes().length;
		driver.answer([PLAYLIST]);
		await ytdlp.cookies.put(cookie("session-b"), true);
		expect(probes()).toHaveLength(before + 1);
		expect(state.getJson("cookie:imported_at").timestamp).toBeGreaterThan(firstImport.timestamp as number);
	});

	it("a signed-out browser never replaces the cookie", async () => {
		const { ytdlp, state, probes, imported } = setup();
		await imported();
		const before = state.get("cookie");
		const requests = probes().length;
		const answer = await ytdlp.cookies.put(cookie(null), true);
		expect(answer).toEqual({ ok: false, status: 400, error: "[cookie]: sync without a login session" });
		expect(probes()).toHaveLength(requests);
		expect(state.get("cookie")).toBe(before);
	});

	it("another session that fails keeps the working one", async () => {
		const { ytdlp, driver, state, imported } = setup();
		const firstImport = await imported();
		const before = state.get("cookie");
		driver.answer([REJECTED]);
		const answer = await ytdlp.cookies.put(cookie("session-b"), true);
		expect(answer).toEqual({ ok: false, status: 400, error: "[cookie]: sync offered another, invalid session" });
		expect(state.get("cookie")).toBe(before);
		expect(state.getJson("cookie:imported_at")).toEqual(firstImport);
		expect((await state.settings()).cookie_import).toBe(true);
	});

	it("a failing stripped session is not an import on every sync", async () => {
		const { ytdlp, driver, state, imported } = setup();
		const firstImport = await imported();
		// A rejected session leaves a jar without login cookies behind.
		await state.store.transaction((tx) => tx.set("cookie", cookie(null), null));
		driver.answer([REJECTED]);
		expect(await ytdlp.cookies.put(cookie(), true)).toMatchObject({ ok: true });
		expect(state.get("cookie")).toContain("session-a");
		expect(state.getJson("cookie:imported_at")).toEqual(firstImport);
	});

	it("a running request does not overwrite a newer cookie", async () => {
		const { ytdlp, driver, state, imported } = setup();
		await imported();
		driver.answer([ok({ id: "00000000000" }, `${cookie()}\n`)]);
		driver.delay(1);
		const running = ytdlp.extractInfo(VIDEO);
		await expect.poll(() => driver.requests().some((request) => request.url === VIDEO)).toBe(true);
		await ytdlp.cookies.put(cookie("session-a", "rotation-2"), true);
		await running;
		expect(state.get("cookie")).toContain("rotation-2");
	});

	it("a request still stores its own cookie changes", async () => {
		const { ytdlp, driver, state, imported } = setup();
		await imported();
		driver.answer([ok({ id: "00000000000" }, cookie("session-a", "from-youtube"))]);
		await ytdlp.extractInfo(VIDEO);
		expect(state.get("cookie")).toContain("from-youtube");
	});

	it("a sync does not undo a revoke", async () => {
		const { ytdlp, state, probes, imported } = setup();
		await imported();
		await ytdlp.cookies.revoke();
		const before = probes().length;
		const answer = await ytdlp.cookies.put(cookie(), true);
		expect(answer).toEqual({ ok: false, status: 409, error: "[cookie]: sync needs an imported cookie" });
		expect(probes()).toHaveLength(before);
		expect(state.get("cookie")).toBeNull();
		expect((await state.settings()).cookie_import).toBe(false);
	});

	it("a manual import still revokes an invalid cookie", async () => {
		const { ytdlp, driver, state } = setup();
		driver.answer([REJECTED]);
		const answer = await ytdlp.cookies.put(cookie(), false);
		expect(answer).toEqual({ ok: false, status: 400, error: "[cookie]: import failed, not valid" });
		expect(state.get("cookie")).toBeNull();
	});

	it("reports the validation with the cookie switch", async () => {
		const { ytdlp, imported } = setup();
		await imported();
		expect(await ytdlp.cookies.status()).toEqual({
			cookie_enabled: true,
			status: true,
			validated: 1_000_000,
			validated_str: expect.stringMatching(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/),
		});
		await ytdlp.cookies.revoke();
		expect(await ytdlp.cookies.status()).toEqual({ cookie_enabled: false });
	});
});
