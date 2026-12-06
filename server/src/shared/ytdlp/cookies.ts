import { diagnosticReason, YtDlpAbortError } from "./errors.ts";
import type { DownloadSettings } from "./options.ts";
import { type CookieStore, type CookieTransaction, getJson, KEYS, type RuntimeValues, setJson } from "./state.ts";

// Port of CookieHandler (backend/download/src/yt_dlp_base.py) and the cookie view
// (backend/appsettings/views.py CookieView). Cookie text is never logged.

export const COOKIE_EMPTY = "# Netscape HTTP Cookie File\n";
const LOGIN_COOKIES = ["__Secure-3PSID", "__Secure-1PSID", "SID"] as const;
export const EXPIRED_TITLE = "YouTube session expired";
const STALE_MARKERS = [
	"login required",
	"not logged in",
	"sign in to view your",
	"sign in to access",
	"must be signed in",
	"cookies are no longer valid",
	"the playlist does not exist",
];

export type SessionFailure = "auth" | "bot";

/** The answer of the liked-videos probe a session check makes. */
export type ProbeResult = Readonly<{ signedIn: boolean; error: string | null; jar: string | null }>;

export type CookieDeps = Readonly<{
	store: CookieStore;
	settings: () => Promise<DownloadSettings>;
	/** Opens the liked-videos playlist with `jar`, or with the jar the settings select when null. */
	probe: (jar: string | null) => Promise<ProbeResult>;
	log: Pick<Console, "debug" | "info" | "warn">;
	now?: () => Date;
}>;

/** CookieValidationSerializer: the GET, POST and successful PUT answer of /api/appsettings/cookie/. */
export type CookieStatus = {
	cookie_enabled: boolean;
	status?: boolean;
	validated?: number;
	validated_str?: string;
};

export type CookieAnswer = { ok: true; body: CookieStatus } | { ok: false; status: 400 | 409; error: string };

export type Cookies = ReturnType<typeof createCookies>;

/** The login session a cookie file belongs to, if any. */
export function loginSession(cookie: string | null): string | null {
	const values = new Map<string, string>();
	for (const line of (cookie ?? "").split(/\r\n|\r|\n/)) {
		const fields = line.split("\t");
		const [name, value] = [fields[5], fields[6]];
		if (fields.length === 7 && value && name !== undefined) values.set(name, value);
	}
	for (const name of LOGIN_COOKIES) {
		const value = values.get(name);
		if (value !== undefined) return value;
	}
	return null;
}

function stripNul(text: string): string {
	return text.replace(/^\0+|\0+$/g, "");
}

function pad(value: number): string {
	return String(value).padStart(2, "0");
}

export function createCookies(deps: CookieDeps) {
	const { store, log } = deps;
	const now = deps.now ?? (() => new Date());

	async function warn(values: RuntimeValues, reason: "stale" | "bot"): Promise<void> {
		const stale = reason === "stale";
		await setJson(
			values,
			KEYS.warning,
			{
				id: "youtube-access",
				group: "download",
				level: "error",
				api_start: false,
				api_stop: false,
				title: stale ? EXPIRED_TITLE : "YouTube blocked this request",
				messages: [
					stale ? "Send fresh cookies from the extension, then retry." : "YouTube requested a bot check. Retry later.",
				],
			},
			stale ? null : 3600,
		);
	}

	async function storeValidation(values: RuntimeValues, valid: boolean): Promise<void> {
		const at = now();
		const text = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
		await setJson(
			values,
			KEYS.validation,
			{ status: valid, validated: Math.trunc(at.getTime() / 1000), validated_str: text },
			3600,
		);
	}

	async function setCookie(tx: CookieTransaction, cookie: string, sync: boolean): Promise<void> {
		const clean = stripNul(cookie);
		// A browser rotation keeps the login session; only a new session can change what the account may access.
		const sameSession = sync && loginSession(await tx.get(KEYS.cookie)) === loginSession(clean);
		const expired = (await getJson(tx, KEYS.warning)).title === EXPIRED_TITLE;
		await tx.set(KEYS.cookie, clean, null);
		if (!sameSession || expired) await tx.delete(KEYS.validation);
		// Sync follows an import; it neither enables cookie use nor counts as an import before the session works.
		if (sync) return;
		await setJson(tx, KEYS.importedAt, { timestamp: now().getTime() / 1000 }, null);
		await tx.setCookieImport(true);
		log.info("Cookie import stored and activated");
	}

	/** Checks the session with the liked-videos playlist; a cached answer is reused for an hour. */
	async function validate(): Promise<boolean> {
		const cached = await store.transaction((tx) => getJson(tx, KEYS.validation));
		if (Object.keys(cached).length > 0) {
			log.debug(`Cookie validation cache hit: valid=${cached.status === true}`);
			return cached.status === true;
		}
		log.info("Cookie validation started: liked-playlist access only");
		const loaded = await store.transaction((tx) => tx.get(KEYS.cookie));
		const probe = await deps.probe(null);
		const valid = probe.signedIn;
		await store.transaction(async (tx) => {
			await storeValidation(tx, valid);
			// Refresh the cookie without extending the cached validation; a cookie stored during the check is newer.
			const modified = probe.jar === null ? "" : stripNul(probe.jar);
			if (modified && (await tx.getForUpdate(KEYS.cookie)) === loaded) await tx.set(KEYS.cookie, modified, null);
			if (valid && (await getJson(tx, KEYS.warning)).title === EXPIRED_TITLE) await tx.delete(KEYS.warning);
		});
		if (valid) {
			log.info("Cookie validation succeeded: liked-playlist access only; video extraction and downloads not verified");
		} else {
			log.warn("Cookie validation failed");
		}
		return valid;
	}

	/** Stores a cookie the browser rotated; a failed check never revokes. False when another, failing session was offered. */
	async function syncCookie(cookie: string): Promise<boolean> {
		const { previous, changed, known } = await store.transaction(async (tx) => {
			const previous = await tx.get(KEYS.cookie);
			const known = loginSession(previous);
			const changed = known !== loginSession(stripNul(cookie));
			await setCookie(tx, cookie, true);
			// A cached failure must not hide a repaired session for an hour.
			if ((await getJson(tx, KEYS.validation)).status !== true) await tx.delete(KEYS.validation);
			return { previous, changed, known };
		});
		const valid = await validate();
		if (valid && changed) {
			await store.transaction((tx) => setJson(tx, KEYS.importedAt, { timestamp: now().getTime() / 1000 }, null));
		} else if (changed && known !== null && previous !== null) {
			// Another account's broken session must not displace this one.
			await store.transaction(async (tx) => {
				await tx.set(KEYS.cookie, previous, null);
				await tx.delete(KEYS.validation);
			});
			return false;
		}
		return true;
	}

	async function revoke(): Promise<void> {
		await store.transaction(async (tx) => {
			await tx.delete(KEYS.cookie);
			await tx.delete(KEYS.validation);
			await tx.delete(KEYS.importedAt);
			await tx.setCookieImport(false);
			await tx.delete(KEYS.warning);
		});
		log.info("Cookie revoked");
	}

	async function status(): Promise<CookieStatus> {
		const settings = await deps.settings();
		const validation = await store.transaction((tx) => getJson(tx, KEYS.validation));
		const body: CookieStatus = { cookie_enabled: settings.cookie_import };
		if (typeof validation.status === "boolean") body.status = validation.status;
		if (typeof validation.validated === "number") body.validated = validation.validated;
		if (typeof validation.validated_str === "string") body.validated_str = validation.validated_str;
		return body;
	}

	return {
		loginSession,
		validate,
		revoke,
		status,
		syncCookie,

		/** Stores and activates an imported cookie without checking it (CookieHandler.set_cookie). */
		setCookie: (cookie: string) => store.transaction((tx) => setCookie(tx, cookie, false)),

		/** After an auth or bot failure, rechecks the account and raises the matching warning. */
		async checkFailure(reason: SessionFailure): Promise<void> {
			const snapshot = await store.transaction((tx) => tx.get(KEYS.cookie));
			if (!snapshot) return;
			let probe: ProbeResult;
			try {
				// A private copy, so yt-dlp cannot replace the stored cookie.
				probe = await deps.probe(snapshot);
			} catch (error) {
				if (!(error instanceof YtDlpAbortError)) throw error;
				probe = { signedIn: false, error: error.message, jar: null };
			}
			const error = probe.error ?? "";
			const failed = diagnosticReason(error);
			const stale =
				!probe.signedIn &&
				!["bot", "members", "private"].includes(failed) &&
				STALE_MARKERS.some((marker) => error.toLowerCase().includes(marker));
			if (!stale && reason !== "bot" && failed !== "bot") return;
			await store.transaction(async (tx) => {
				if ((await tx.getForUpdate(KEYS.cookie)) !== snapshot) return;
				if (stale || (await getJson(tx, KEYS.warning)).title !== EXPIRED_TITLE) await warn(tx, stale ? "stale" : "bot");
			});
		},

		/** PUT /api/appsettings/cookie/ after request validation: a manual import or a browser sync. */
		async put(cookie: string, sync: boolean): Promise<CookieAnswer> {
			if (!cookie) return { ok: false, status: 400, error: "missing cookie key in request data" };
			if (sync) {
				const settings = await deps.settings();
				// A revoked cookie stays revoked until someone imports by hand.
				if (!settings.cookie_import)
					return { ok: false, status: 409, error: "[cookie]: sync needs an imported cookie" };
				if (loginSession(cookie) === null)
					return { ok: false, status: 400, error: "[cookie]: sync without a login session" };
				if (!(await syncCookie(cookie))) {
					return { ok: false, status: 400, error: "[cookie]: sync offered another, invalid session" };
				}
				return { ok: true, body: await status() };
			}
			await store.transaction((tx) => setCookie(tx, cookie, false));
			if (!(await validate())) {
				await revoke();
				return { ok: false, status: 400, error: "[cookie]: import failed, not valid" };
			}
			return { ok: true, body: await status() };
		},

		/** POST /api/appsettings/cookie/: validate (or reuse the cached answer) and report. */
		async check(): Promise<CookieStatus> {
			await validate();
			return status();
		},

		/** Raises the account warning directly (CookieHandler.warn). */
		warn: (reason: "stale" | "bot") => store.transaction((tx) => warn(tx, reason)),
	};
}
