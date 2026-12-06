import { pbkdf2Sync, scryptSync, timingSafeEqual } from "node:crypto";

// Django's hash formats that can exist in the database: PASSWORD_HASHERS defaults minus argon2 and bcrypt,
// whose libraries the Django image never installed.
// pbkdf2_<digest>$<iterations>$<salt>$<base64 key>, scrypt$<n>$<salt>$<r>$<p>$<base64 key>.
const PBKDF2 = /^pbkdf2_(sha256|sha1)\$(\d+)\$([^$]*)\$([A-Za-z0-9+/=]+)$/;
const SCRYPT = /^scrypt\$(\d+)\$([^$]*)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)$/;

/** Whether the stored string is in a Django format, including Django's unusable marker. */
export function isDjangoHash(hash: string): boolean {
	return hash.startsWith("!") || PBKDF2.test(hash) || SCRYPT.test(hash);
}

function same(expected: string, actual: Buffer): boolean {
	const wanted = Buffer.from(expected, "base64");
	return wanted.length === actual.length && timingSafeEqual(wanted, actual);
}

/**
 * Verifies a password against a Django hash like django.contrib.auth.hashers.check_password.
 * Unusable passwords ("!" prefix) and unknown formats never match.
 */
export function verifyDjangoPassword(hash: string, password: string): boolean {
	const pbkdf2 = PBKDF2.exec(hash);
	if (pbkdf2) {
		const [, digest = "", iterations = "", salt = "", key = ""] = pbkdf2;
		const length = Buffer.from(key, "base64").length;
		return same(key, pbkdf2Sync(password, salt, Number(iterations), length, digest));
	}
	const scrypt = SCRYPT.exec(hash);
	if (scrypt) {
		const [, n = "", salt = "", r = "", p = "", key = ""] = scrypt;
		const [cost, blockSize, parallelism] = [Number(n), Number(r), Number(p)];
		const length = Buffer.from(key, "base64").length;
		// Node's 32 MiB default is below what Django's parameters may need; 128 * N * r per lane plus headroom.
		const maxmem = 256 * cost * blockSize * parallelism + 1024 * 1024;
		return same(key, scryptSync(password, salt, length, { N: cost, r: blockSize, p: parallelism, maxmem }));
	}
	return false;
}
