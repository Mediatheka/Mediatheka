type ScheduleType = {
  name: string;
  schedule: string;
  schedule_human: string;
  /** The dispatcher's anchor, which saving a schedule moves: not when the task ran. */
  last_run_at: string | null;
  /** When a run of the task last finished, or null when the history has none. */
  last_done_at: string | null;
  config: {
    days?: number;
    rotate?: number;
  };
};

export type ScheduleResponseType = ScheduleType[];
