import { Hono } from "hono";
import { z } from "zod";
import { EMPTY_SETUP, readStoredSetup, type StoredSetup, writeStoredSetup } from "../../shared/lib/setup-file.ts";
import { type AuthEnv, type Authenticate, requireAdmin, requireAuth } from "../../shared/middleware/auth.ts";

const MAX_ORIGINS = 20;

/**
 * A browser origin as the host and CSRF checks compare it: scheme, lower-case host and a port other than the
 * scheme's default. Null for anything else, a path or credentials included.
 */
export function normalizeOrigin(value: string): string | null {
	let url: URL;
	try {
		url = new URL(value.trim());
	} catch {
		return null;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null;
	if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== ""))
		return null;
	return url.origin;
}

/** The origins the server accepts besides APP_HOST: those setup recorded and administrators added in Settings. */
export type OriginStore = {
	/** APP_HOST's entries; they come from the environment and Settings cannot change them. */
	readonly environment: readonly string[];
	stored(): readonly string[];
	/** Administrators may change the stored origins; they live in the setup file, created if needed. */
	readonly editable: boolean;
	replace(origins: readonly string[]): Promise<void>;
};

export function createOriginStore(deps: { appHost: string; cacheDir: string; setup: StoredSetup | null }): OriginStore {
	let current = deps.setup;
	let queue: Promise<unknown> = Promise.resolve();
	return {
		environment: deps.appHost.split(/\s+/).filter(Boolean),
		stored: () => current?.origins ?? [],
		editable: true,
		replace(origins) {
			const run = queue.then(async () => {
				// The file on disk is the authority; this process only changes its origins.
				// An install the environment configures gets a setup file holding only its origins.
				const base = readStoredSetup(deps.cacheDir) ?? current ?? EMPTY_SETUP;
				const next = { ...base, origins: [...origins] };
				await writeStoredSetup(deps.cacheDir, next);
				current = next;
			});
			queue = run.catch(() => undefined);
			return run;
		},
	};
}

const body = z.object({ origins: z.array(z.string()).max(MAX_ORIGINS, `Add at most ${MAX_ORIGINS} addresses.`) });

/** /api/appsettings/origins/: the web addresses the server accepts, administrators only. */
export function originsRouter({ store, authenticate }: { store: OriginStore; authenticate: Authenticate }) {
	const auth = requireAuth(authenticate);
	const answer = () => ({ environment: store.environment, stored: store.stored(), editable: store.editable });
	return new Hono<AuthEnv>()
		.get("/api/appsettings/origins/", auth, requireAdmin, (c) => c.json(answer()))
		.put("/api/appsettings/origins/", auth, requireAdmin, async (c) => {
			if (!store.editable) {
				return c.json({ error: "APP_HOST in the environment sets the web addresses of this server." }, 409);
			}
			let raw: unknown;
			try {
				raw = await c.req.json();
			} catch {
				return c.json({ error: "Send the addresses as JSON." }, 400);
			}
			const parsed = body.safeParse(raw);
			if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "Check the addresses." }, 400);
			const origins: string[] = [];
			for (const value of parsed.data.origins) {
				const origin = normalizeOrigin(value);
				if (!origin) return c.json({ error: `${value} is not a web address like https://youtube.example.com.` }, 400);
				if (!origins.includes(origin)) origins.push(origin);
			}
			// The CSRF check let this request through for its Origin; removing that address would lock its sender out.
			const own = normalizeOrigin(c.req.header("Origin") ?? "");
			if (own && !origins.includes(own) && !store.environment.some((entry) => normalizeOrigin(entry) === own)) {
				return c.json({ error: `Keep ${own}: you are using it right now.` }, 400);
			}
			await store.replace(origins);
			return c.json(answer());
		});
}
