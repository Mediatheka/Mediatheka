import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py refresh_podcasts). The body is ported by a later issue.
export const refreshPodcastsData = z.object({});

export const refreshPodcasts = defineJob("refresh_podcasts", refreshPodcastsData, notPortedYet("refresh_podcasts"));
