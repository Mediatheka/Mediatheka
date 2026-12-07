import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { connectPostgres } from "../../db/client.ts";
import { postgresSettingsFromUrl } from "../../db/testing.ts";
import { createBoss } from "../boss.ts";
import { DOWNLOAD_TASK } from "../catalog.ts";
import { registry } from "../queue.ts";
import { testJob } from "../testing.ts";
import { startWorker } from "../worker.ts";

// A real worker process for recovery.test.ts, which kills or pauses it; it logs to stdout. Its download reports
// progress until it is stopped through the API's command, or ends by itself finishAfterMs after it began, or with
// hangWhenStopped never returns after the stop. Its backup never ends by itself.

const url = process.env.SERVER_TEST_POSTGRES_URL;
if (!url) throw new Error("SERVER_TEST_POSTGRES_URL must be set");
const settings = postgresSettingsFromUrl(url);
const database = connectPostgres(settings);
const boss = createBoss({ settings }, { role: "worker" });
await boss.start();
const options = z.object({ finishAfterMs: z.number().optional(), hangWhenStopped: z.boolean().optional() });
await startWorker({
	database,
	boss,
	pollingIntervalSeconds: 0.5,
	jobs: registry([
		testJob(DOWNLOAD_TASK, async (data, context) => {
			const { finishAfterMs, hangWhenStopped } = options.parse(data);
			const began = Date.now();
			for (;;) {
				await context.progress(["worker A"]);
				if (finishAfterMs !== undefined && Date.now() - began > finishAfterMs) return "downloaded by A";
				if (await context.checkpoint()) {
					if (hangWhenStopped) await new Promise(() => {});
					return "downloaded 0 video(s).";
				}
				await sleep(100);
			}
		}),
		testJob("run_backup", () => new Promise(() => {})),
	]),
});
console.log("worker ready");
