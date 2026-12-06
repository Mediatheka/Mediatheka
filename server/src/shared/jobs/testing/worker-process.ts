import { setTimeout as sleep } from "node:timers/promises";
import { connectPostgres } from "../../db/client.ts";
import { postgresSettingsFromUrl } from "../../db/testing.ts";
import { createBoss } from "../boss.ts";
import { DOWNLOAD_TASK } from "../catalog.ts";
import { registry } from "../queue.ts";
import { testJob } from "../testing.ts";
import { startWorker } from "../worker.ts";

// A real worker process for recovery.test.ts, which kills or pauses it. Its download runs until it is stopped
// through the API's command; its backup never ends by itself.

const url = process.env.SERVER_TEST_POSTGRES_URL;
if (!url) throw new Error("SERVER_TEST_POSTGRES_URL must be set");
const settings = postgresSettingsFromUrl(url);
const database = connectPostgres(settings);
const boss = createBoss({ settings }, { role: "worker" });
await boss.start();
await startWorker({
	database,
	boss,
	pollingIntervalSeconds: 0.5,
	jobs: registry([
		testJob(DOWNLOAD_TASK, async (_data, context) => {
			while (!(await context.checkpoint())) await sleep(100);
			return "downloaded 0 video(s).";
		}),
		testJob("run_backup", () => new Promise(() => {})),
	]),
});
console.log("worker ready");
