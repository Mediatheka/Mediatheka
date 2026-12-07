import { pbkdf2, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const pbkdf2Async = promisify(pbkdf2);
const scryptAsync = promisify(scrypt) as (
	password: string,
	salt: string,
	keylen: number,
	options: { N: number; r: number; p: number },
) => Promise<Buffer>;

// Django's hash formats that can exist in the database: PASSWORD_HASHERS defaults minus argon2 and bcrypt,
// whose libraries the Django image never installed.
// pbkdf2_<digest>$<iterations>$<salt>$<base64 key>, scrypt$<n>$<salt>$<r>$<p>$<base64 key>.
const PBKDF2 = /^pbkdf2_(sha256|sha1)\$(\d+)\$([^$]*)\$([A-Za-z0-9+/=]+)$/;
const SCRYPT = /^scrypt\$(\d+)\$([^$]*)\$(\d+)\$(\d+)\$([A-Za-z0-9+/=]+)$/;
// The derived-key length is the hasher's, never the stored key's: dklen=None (the digest size) and scrypt's 64.
const PBKDF2_LENGTH = { sha256: 32, sha1: 20 } as const;
const SCRYPT_LENGTH = 64;

// Both KDFs run on libuv's thread pool (4 threads by default), which file and DNS work share.
// Two at a time leaves it room; further sign-ins wait their turn instead of starving it.
const MAX_CONCURRENT = 2;
let active = 0;
const waiting: (() => void)[] = [];

async function bounded<T>(work: () => Promise<T>): Promise<T> {
	if (active < MAX_CONCURRENT) active += 1;
	else await new Promise<void>((resolve) => waiting.push(resolve));
	try {
		return await work();
	} finally {
		// The slot passes straight to the next waiter, so active only drops when nobody waits.
		const next = waiting.shift();
		if (next) next();
		else active -= 1;
	}
}

/** Whether the stored string is in a Django format, including Django's unusable marker. */
export function isDjangoHash(hash: string): boolean {
	return hash.startsWith("!") || PBKDF2.test(hash) || SCRYPT.test(hash);
}

function sameText(expected: string, actual: string): boolean {
	const [a, b] = [Buffer.from(expected), Buffer.from(actual)];
	return a.length === b.length && timingSafeEqual(a, b);
}

function base64(key: Buffer): string {
	return key.toString("base64");
}

// What Django's encode() would store for these parameters, or null where Django could not hash at all.
async function encodeAgain(hash: string, password: string): Promise<string | null> {
	const pbkdf2 = PBKDF2.exec(hash);
	if (pbkdf2) {
		const [, digest = "", iterations = "", salt = ""] = pbkdf2;
		const rounds = Number(iterations);
		// Django refuses an empty salt; Node accepts at most 2^31 - 1 iterations.
		if (!salt || !Number.isSafeInteger(rounds) || rounds < 1 || rounds > 2 ** 31 - 1) return null;
		const length = PBKDF2_LENGTH[digest as keyof typeof PBKDF2_LENGTH];
		const key = await bounded(() => pbkdf2Async(password, salt, rounds, length, digest));
		return `pbkdf2_${digest}$${rounds}$${salt}$${base64(key)}`;
	}
	const scrypt = SCRYPT.exec(hash);
	if (scrypt) {
		const [, n = "", salt = "", r = "", p = ""] = scrypt;
		const [cost, blockSize, parallelism] = [Number(n), Number(r), Number(p)];
		const valid =
			salt &&
			[cost, blockSize, parallelism].every((value) => Number.isSafeInteger(value) && value >= 1) &&
			cost > 1 &&
			(cost & (cost - 1)) === 0;
		if (!valid) return null;
		// Node's default maxmem is OpenSSL's 32 MiB, the limit Django's hashlib.scrypt (maxmem=0) has too:
		// parameters Django could not verify fail here, they do not allocate more.
		const key = await bounded(() =>
			scryptAsync(password, salt, SCRYPT_LENGTH, { N: cost, r: blockSize, p: parallelism }),
		);
		return `scrypt$${cost}$${salt}$${blockSize}$${parallelism}$${base64(key)}`;
	}
	return null;
}

// Django 6.0's default pbkdf2_sha256 parameters, which the newest migrated hashes carry.
const DECOY = "pbkdf2_sha256$1200000$FdcjKU07xXVnwm4vI0Amr5$vhiIxBCqMhqDBczNmExPGnAr2LAY5Gi18EHPR7wGA0g=";

/** The work of verifying a current Django hash, spent where no Django hash was checked. */
export async function spendDjangoKdf(password: string): Promise<void> {
	await verifyDjangoPassword(DECOY, password);
}

/**
 * Verifies a password against a Django hash like django.contrib.auth.hashers.check_password: the hash is
 * encoded again from its parameters and the whole string compared, so a truncated key, a non-canonical
 * number or a different key length never matches. Unusable passwords ("!"), unknown formats and
 * parameters the KDF refuses never match either.
 */
export async function verifyDjangoPassword(hash: string, password: string): Promise<boolean> {
	try {
		const encoded = await encodeAgain(hash, password);
		return encoded !== null && sameText(hash, encoded);
	} catch {
		return false;
	}
}
