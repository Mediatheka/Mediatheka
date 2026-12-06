import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type BuildIdentity, buildIdentitySchema } from "./schema.ts";

/** Source and local runs have no identity file and never claim a published build. */
export const LOCAL_BUILD: BuildIdentity = Object.freeze({ version: "local", revision: "unknown" });

/** Reads the identity once at startup; a present but malformed file stops the server. */
export function readBuildIdentity(appDir: string): BuildIdentity {
	const path = join(appDir, "build-identity.json");
	let content: string;
	try {
		content = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return LOCAL_BUILD;
		throw error;
	}
	let parsed: ReturnType<typeof buildIdentitySchema.safeParse>;
	try {
		parsed = buildIdentitySchema.safeParse(JSON.parse(content));
	} catch (error) {
		throw new Error(`${path}: ${(error as Error).message}`);
	}
	if (!parsed.success) throw new Error(`${path}: ${parsed.error.message}`);
	return Object.freeze(parsed.data);
}
