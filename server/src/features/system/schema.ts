import { z } from "zod";

/** /app/build-identity.json, written by the image build (Dockerfile.server). */
export const buildIdentitySchema = z.object({
	version: z.string().default("local"),
	revision: z.string().default("unknown"),
});

export type BuildIdentity = z.infer<typeof buildIdentitySchema>;

export type PingResponse = {
	response: "pong";
	user: number;
	version: string;
	revision: string;
};
