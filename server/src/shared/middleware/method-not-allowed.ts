import type { Context } from "hono";

/** DRF's answer to a method the view lacks, after authentication; only on paths whose every method is served. */
export function methodNotAllowed(allow: string) {
	return (c: Context) => c.json({ detail: `Method "${c.req.method}" not allowed.` }, 405, { Allow: allow });
}
