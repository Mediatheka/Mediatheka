import { type Context, Hono } from "hono";
import { z } from "zod";
import { type CsrfPolicy, requestOrigin, rotateCsrfCookie } from "../../shared/middleware/csrf.ts";
import { DatabaseSetupError } from "./database.ts";
import { SetupConflict, type SetupService } from "./service.ts";

const NO_STORE = "no-store";

// Host and port are left out when the environment names the database; the service then ignores them anyway.
const databaseBody = z.object({
	host: z
		.string()
		.trim()
		.min(1, "Enter the PostgreSQL host.")
		.max(253)
		.regex(/^[^\s/?#@]+$/, "Enter a host name or address, without a scheme or path.")
		.optional(),
	port: z.coerce
		.number()
		.int()
		.min(1, "Enter a port from 1 to 65535.")
		.max(65535, "Enter a port from 1 to 65535.")
		.optional(),
	username: z.string().trim().min(1, "Enter the administrator name.").max(63),
	password: z.string().min(1, "Enter the administrator password.").max(1024),
});

// The account rules of Better Auth's username plugin here (1 to 150 characters); setup asks for a real password.
const accountBody = z.object({
	username: z
		.string()
		.trim()
		.min(1, "Enter a username.")
		.refine((name) => [...name].length <= 150, "Use at most 150 characters."),
	password: z.string().min(8, "Use at least 8 characters.").max(1024, "Use at most 1024 characters."),
});

type Field = string | null;

function problem(c: Context, status: 400 | 403 | 409 | 415, error: string, field: Field = null, step?: string) {
	c.header("Cache-Control", NO_STORE);
	return c.json({ error, field, ...(step ? { step } : {}) }, status);
}

/**
 * Setup is open to whoever opens it first, but only from its own page: a JSON request whose Origin is the address
 * it was sent to. Another site cannot send that from a browser, a form post carries no JSON and a cross-site fetch
 * stops at the preflight this server never answers.
 */
function ownOrigin(c: Context, policy: Pick<CsrfPolicy, "trustsProxy">): string | Response {
	const mediaType = (c.req.header("Content-Type") ?? "").split(";")[0]?.trim().toLowerCase();
	if (mediaType !== "application/json") return problem(c, 415, "Send the setup form as JSON.");
	const site = c.req.header("Sec-Fetch-Site");
	if (site !== undefined && site !== "same-origin")
		return problem(c, 403, "Setup accepts requests from its own page only.");
	const origin = c.req.header("Origin")?.toLowerCase();
	const own = requestOrigin(c, policy);
	if (!origin || !own || origin !== own) return problem(c, 403, "Setup accepts requests from its own page only.");
	return own;
}

async function json(c: Context): Promise<unknown> {
	try {
		return await c.req.json();
	} catch {
		return null;
	}
}

function invalid(c: Context, error: z.ZodError) {
	const issue = error.issues[0];
	const field = typeof issue?.path[0] === "string" ? issue.path[0] : null;
	return problem(c, 400, issue?.message ?? "Check the form.", field);
}

function conflict(c: Context, error: SetupConflict) {
	return problem(c, 409, error.message, null, error.step);
}

/** /api/setup/: the state of the folders and the database, and the database and first-account steps. */
export function setupRouter(service: SetupService, policy: Pick<CsrfPolicy, "trustsProxy">) {
	return new Hono()
		.get("/api/setup/", async (c) => {
			c.header("Cache-Control", NO_STORE);
			const state = await service.state();
			if (state.complete) return problem(c, 409, "Setup is already finished.", null, "complete");
			return c.json(state);
		})
		.post("/api/setup/database/", async (c) => {
			const origin = ownOrigin(c, policy);
			if (origin instanceof Response) return origin;
			const parsed = databaseBody.safeParse(await json(c));
			if (!parsed.success) return invalid(c, parsed.error);
			try {
				const result = await service.configureDatabase(parsed.data, origin);
				c.header("Cache-Control", NO_STORE);
				return c.json(result);
			} catch (error) {
				if (error instanceof SetupConflict) return conflict(c, error);
				if (error instanceof DatabaseSetupError) return problem(c, 400, error.message, error.field);
				throw error;
			}
		})
		.post("/api/setup/account/", async (c) => {
			const origin = ownOrigin(c, policy);
			if (origin instanceof Response) return origin;
			const parsed = accountBody.safeParse(await json(c));
			if (!parsed.success) return invalid(c, parsed.error);
			try {
				const result = await service.createAdministrator(c, parsed.data, origin);
				if (result.cookies) {
					for (const cookie of result.cookies.getSetCookie()) c.header("Set-Cookie", cookie, { append: true });
					rotateCsrfCookie(c, result.csrf);
				}
				c.header("Cache-Control", NO_STORE);
				return c.json({ signedIn: result.cookies !== null, mediaHasVideos: result.mediaHasVideos });
			} catch (error) {
				if (error instanceof SetupConflict) return conflict(c, error);
				throw error;
			}
		});
}
