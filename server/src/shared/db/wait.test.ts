import { describe, expect, it } from "vitest";
import { PostgresWaitError, waitForPostgres } from "./wait.ts";

function clock() {
	let time = 0;
	return {
		now: () => time,
		sleep: async (ms: number) => {
			time += ms;
		},
	};
}

describe("waitForPostgres", () => {
	it("retries until PostgreSQL 18 answers", async () => {
		const lines: string[] = [];
		let attempts = 0;
		const database = {
			rows: async () => {
				attempts += 1;
				if (attempts < 3) throw new Error("connect ECONNREFUSED");
				return [{ server_version_num: "180001" }];
			},
		};
		await waitForPostgres(database, { ...clock(), log: (line) => lines.push(line) });
		expect(attempts).toBe(3);
		expect(lines).toEqual(["connect to PostgreSQL", "    ✓ PostgreSQL 18 connection established"]);
	});

	it("refuses another major version without retrying", async () => {
		let attempts = 0;
		const database = {
			rows: async () => {
				attempts += 1;
				return [{ server_version_num: "170005" }];
			},
		};
		await expect(waitForPostgres(database, { ...clock(), log: () => {} })).rejects.toThrow(
			new PostgresWaitError("PostgreSQL 18 required; server reports major 17"),
		);
		expect(attempts).toBe(1);
	});

	it("gives up after the timeout naming only the error type", async () => {
		const time = clock();
		class ConnectionError extends Error {
			override name = "ConnectionError";
		}
		const database = {
			rows: async () => {
				throw new ConnectionError("password authentication failed for user app at secret-host");
			},
		};
		const waiting = waitForPostgres(database, { ...time, timeoutMs: 120_000, log: () => {} });
		await expect(waiting).rejects.toThrow(
			"PostgreSQL connection failed after 120 seconds; check POSTGRES_HOST/PORT and database credentials (ConnectionError)",
		);
		await expect(waiting).rejects.not.toThrow(/secret-host/);
		expect(time.now()).toBe(120_000);
	});
});
