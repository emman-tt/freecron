import type { ScheduleQueue } from "./schedular.queue.js";
import type { queueDTO } from "./schedular.types.js";
import cron, { type ScheduledTask } from "node-cron";
import type { CronService } from "../../shared/lib/cron.service.js";
import { JobRespository } from "../Jobs/job.repository.js";
import type { Logger } from "pino";
import { watchManLogger } from "../../shared/lib/logger.service.js";

function positiveInt(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

// A tick claims at most this many rows at a time. The limit is what keeps
// memory bounded when thousands of jobs are due at once.
const SCHEDULER_BATCH_SIZE = positiveInt(
  process.env.SCHEDULER_BATCH_SIZE,
  500,
);

// How long one tick may keep claiming batches before yielding to the next
// scheduled run. The tick is single-flight, so this is a work budget, not a
// concurrency limit.
const SCHEDULER_TICK_BUDGET_MS = positiveInt(
  process.env.SCHEDULER_TICK_BUDGET_MS,
  10_000,
);

export class SchedularService {
  private queue: ScheduleQueue;
  private cronManager: CronService;
  private jobRepo: JobRespository;
  private watchman?: ScheduledTask | undefined;
  private ticking = false;
  constructor(
    queue: ScheduleQueue,
    cronManager: CronService,
    jobRepo: JobRespository,
  ) {
    this.queue = queue;
    this.cronManager = cronManager;
    this.jobRepo = jobRepo;
  }

  async scheduleJob(
    jobId: number,
    userId: string,
    delay: number,
    log: Logger,
  ) {
    //Queue and schedule jobs with delays in the bull
    const id = `cron-${jobId}`;
    const queueEntity: queueDTO = {
      jobId: id,
      userId: userId,
      priority: 10,
      delay: delay,
    };
    await this.queue.add(queueEntity);

    //Log job scheduled
    log.info(
      {
        jobId: jobId,
        userId: userId,
        queueId: id,
        delayMs: delay,
        priority: 10,
        filename: "schedular.service.ts",
        functionname: "SchedularService.scheduleJob",
      },
      "job scheduled",
    );
  }

  async unscheduleJob(jobId: number, log: Logger) {
    const id = `cron-${jobId}`;
    await this.queue.remove(id);

    //Log job unscheduled
    log.info(
      {
        jobId: jobId,
        queueId: id,
        filename: "schedular.service.ts",
        functionname: "SchedularService.unscheduleJob",
      },
      "job unscheduled",
    );
  }

  async runJobNow(jobId: number, userId: string, log: Logger) {
    //Queue and run jobs immediately with higher priority of 1 instead of 10 and no delay
    const triggerId = `cron-${jobId}-runnow-${Date.now()}`;

    const queueEntity: queueDTO = {
      jobId: `cron-${jobId}`,
      userId: userId,
      priority: 1,
      delay: 0,
      triggerId,
    };
    await this.queue.add(queueEntity);
    //Log job scheduled now
    log.info(
      {
        jobId: jobId,
        userId: userId,
        queueId: triggerId,
        priority: 1,
        delay: 0,
        filename: "schedular.service.ts",
        functionname: "SchedularService.runJobNow",
      },
      "job scheduled and run now",
    );
  }

  async startWatchman() {
    if (this.watchman) {
      return;
    }

    this.watchman = cron.schedule("* * * * *", async () => {
      if (this.ticking) {
        watchManLogger.warn(
          {
            filename: "schedular.service.ts",
            functionname: "SchedularService.startWatchman",
          },
          "scheduler tick skipped: previous tick still running",
        );
        return;
      }

      this.ticking = true;
      const startedAt = Date.now();
      let scheduled = 0;
      let batches = 0;

      try {
        // Claim in bounded batches. The loop stops when there is nothing due,
        // the last batch was partial, or the tick's time budget is exhausted.
        while (Date.now() - startedAt < SCHEDULER_TICK_BUDGET_MS) {
          const batch = await this.jobRepo.claimDueJobs(
            SCHEDULER_BATCH_SIZE,
            new Date(),
            (cronExpression) => this.cronManager.findNextRun(cronExpression),
          );

          if (batch.length === 0) {
            break;
          }

          await this.queue.addMany(
            batch.map((job) => ({
              jobId: `cron-${job.id}`,
              userId: job.userId,
              priority: 10,
              delay: 0,
            })),
          );

          scheduled += batch.length;
          batches += 1;

          if (batch.length < SCHEDULER_BATCH_SIZE) {
            break;
          }
        }

        if (scheduled > 0) {
          watchManLogger.info(
            {
              scheduled: scheduled,
              batches: batches,
              durationMs: Date.now() - startedAt,
              filename: "schedular.service.ts",
              functionname: "SchedularService.startWatchman",
            },
            "scheduler tick complete",
          );
        }
      } catch (error) {
        // A rejected tick must never become an unhandledRejection: the process
        // treats those as fatal and shuts the server down.
        watchManLogger.error(
          {
            error: String(error),
            scheduled: scheduled,
            batches: batches,
            durationMs: Date.now() - startedAt,
            filename: "schedular.service.ts",
            functionname: "SchedularService.startWatchman",
          },
          "scheduler tick failed",
        );
      } finally {
        this.ticking = false;
      }
    });
  }

  closeWatchman() {
    this.watchman?.stop();
    this.watchman?.destroy();
    this.watchman = undefined;
  }
}
