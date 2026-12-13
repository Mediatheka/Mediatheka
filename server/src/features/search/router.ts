import { Hono } from "hono";
import type { Database } from "../../shared/db/client.ts";
import { QueryDict } from "../../shared/lib/python.ts";
import { type AuthEnv, type Authenticate, requireAuth } from "../../shared/middleware/auth.ts";
import { methodNotAllowed } from "../../shared/middleware/method-not-allowed.ts";
import type { Storage } from "../../shared/storage/index.ts";
import { multiSearch } from "./service.ts";

export type SearchDeps = {
	database: Database;
	booksEnabled: () => Promise<boolean>;
	/** The cache, where a playlist's first downloaded video may have a thumbnail. */
	storage: Storage;
};

/** common/views.py SearchView */
export function searchRouter({
	database,
	storage,
	authenticate,
	booksEnabled,
}: SearchDeps & { authenticate: Authenticate }) {
	const auth = requireAuth(authenticate);
	return new Hono<AuthEnv>()
		.get("/api/search/", auth, async (c) => {
			const query = QueryDict.fromUrl(c.req.url).get("query");
			if (query === undefined) return c.json({ message: "no search query specified" }, 400);
			return c.json(
				await multiSearch(database, storage, c.get("userId"), query, c.req.query("syntax") === "web", booksEnabled),
			);
		})
		.all("/api/search/", auth, methodNotAllowed("GET, HEAD, OPTIONS"));
}
