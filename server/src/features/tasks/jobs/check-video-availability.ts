import { z } from "zod";
import { defineJob, notPortedYet } from "../../../shared/jobs/index.ts";

// Data as Django's task takes it (backend/task/tasks.py check_video_availability). The body is ported by a later issue.
export const checkVideoAvailabilityData = z.object({});

export const checkVideoAvailability = defineJob(
	"check_video_availability",
	checkVideoAvailabilityData,
	notPortedYet("check_video_availability"),
);
