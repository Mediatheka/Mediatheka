import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py thumbnail_check). The body is ported by a later issue.
export const thumbnailCheckData = z.object({});

export const thumbnailCheck = defineJob("thumbnail_check", thumbnailCheckData, notPortedYet("thumbnail_check"));
