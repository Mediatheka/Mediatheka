// Vitest reuses pool IDs only after the previous file finishes. Child processes inherit the same URL.
const pool = process.env.VITEST_POOL_ID;
const url = new URL(process.env.SERVER_TEST_POSTGRES_URL ?? "");
if (!pool || !/^[1-4]$/.test(pool) || url.pathname !== "/disposable_server_test") {
	throw new Error("Expected a CI worker and the disposable server database");
}
url.pathname += `_${pool}`;
process.env.SERVER_TEST_POSTGRES_URL = url.href;
