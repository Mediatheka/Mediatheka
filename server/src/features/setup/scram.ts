import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";

/**
 * PostgreSQL's stored form of a SCRAM-SHA-256 password (RFC 5803, as pg_authid keeps it). Setup sends this instead of
 * the password, so the generated password never appears in a statement PostgreSQL might log. The password must be
 * printable ASCII, spaces included: SASLprep leaves it unchanged then, as PostgreSQL's own client does.
 */
export const SCRAM_PASSWORD = /^[\x20-\x7e]+$/;

export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
	if (!SCRAM_PASSWORD.test(password)) throw new Error("the password must be printable ASCII");
	const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
	const clientKey = createHmac("sha256", salted).update("Client Key").digest();
	const storedKey = createHash("sha256").update(clientKey).digest();
	const serverKey = createHmac("sha256", salted).update("Server Key").digest();
	return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}
