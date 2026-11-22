import { beforeEach, afterEach, describe, expect, it, jest } from "@jest/globals";
import cron from "node-cron";
import { SchedularService } from "../schedular.service.js";
import type { ScheduleQueue } from "../schedular.queue.js";
import type { JobRespository } from "../../Jobs/job.repository.js";
import { CronService } from "../../../shared/lib/cron.service.js";
import type { queueDTO } from "../schedular.types.js";
import type { Logger } from "pino";

describe("Scheduler Service", () => {
  const queueParams = {
    jobId: "cron-8",
    userId: "user-123",
    priority: 10,
    delay: 30000,
  };

  const queue = {
    add: jest.fn<(data: queueDTO) => Promise<unknown>>(),
    addMany: jest.fn<(items: queueDTO[]) => Promise<void>>(),
    remove: jest.fn<(jobId: string) => Promise<void>>(),
  };

  const jobRepo = {
    claimDueJobs:
      jest.fn<
        (
          limit: number,
          nowDate: Date,
          nextRunFor: (cron: string) => Date,
        ) => Promise<{ id: number; userId: string }[]>
      >(),
  };

  const cronManager = {
    findNextRun: jest.fn<(cron: string) => Date>(),
  };

  const mockLog = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  } as unknown as Logger;

  let schedulerService: SchedularService;

  function mockCronSchedule() {
    const scheduleSpy = jest.spyOn(cron, "schedule") as jest.MockedFunction<
      typeof cron.schedule
    >;

    scheduleSpy.mockImplementation(((
      ..._args: Parameters<typeof cron.schedule>
    ) => {
      return {} as ReturnType<typeof cron.schedule>;
    }) as typeof cron.schedule);

    return scheduleSpy;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    queue.add.mockResolvedValue({});
    queue.addMany.mockResolvedValue(undefined);
    queue.remove.mockResolvedValue(undefined);

    schedulerService = new SchedularService(
      queue as unknown as ScheduleQueue,
      cronManager as unknown as CronService,
      jobRepo as unknown as JobRespository,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("should schedule a job or add to queue with  default priority", async () => {
    await schedulerService.scheduleJob(8, "user-123", 30000, mockLog);
    expect(queue.add).toHaveBeenCalledWith(queueParams);
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 8, delayMs: 30000 }),
      "job scheduled",
    );
  });

  it("should  unschedule a job or remove from queue ", async () => {
    await schedulerService.unscheduleJob(8, mockLog);
    expect(queue.remove).toHaveBeenCalledWith("cron-8");
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 8 }),
      "job unscheduled",
    );
  });

  it("should run a job now and immediately with the highest priority", async () => {
    await schedulerService.runJobNow(8, "user-123", mockLog);

    expect(queue.add).toHaveBeenCalledWith({
      ...queueParams,
      delay: 0,
      priority: 1,
      //A unique bull job id per trigger — the scheduled delayed job already
      //occupies cron-<jobId> and bull dedupes same-id adds
      triggerId: expect.stringMatching(/^cron-8-runnow-\d+$/),
    });
  });

  it("should claim due jobs in a bounded batch and enqueue them", async () => {
    const dueJob = { id: 9, userId: "user-123" };
    const nextRunAt = new Date("2026-09-12T10:00:00.000Z");

    jobRepo.claimDueJobs.mockResolvedValue([dueJob]);
    cronManager.findNextRun.mockReturnValue(nextRunAt);

    const scheduleSpy = mockCronSchedule();

    await schedulerService.startWatchman();

    expect(scheduleSpy).toHaveBeenCalledWith(
      "* * * * *",
      expect.any(Function),
    );

    const scheduledCallback = scheduleSpy.mock
      .calls[0]![1] as () => Promise<void>;
    await scheduledCallback();

    expect(jobRepo.claimDueJobs).toHaveBeenCalledWith(
      500,
      expect.any(Date),
      expect.any(Function),
    );

    const nextRunFor = jobRepo.claimDueJobs.mock.calls[0]![2];
    expect(nextRunFor("*/5 * * * *")).toBe(nextRunAt);

    expect(queue.addMany).toHaveBeenCalledWith([
      {
        jobId: "cron-9",
        userId: "user-123",
        priority: 10,
        delay: 0,
      },
    ]);
  });

  it("should skip a tick while the previous tick is still running", async () => {
    let resolveClaim:
      | ((jobs: { id: number; userId: string }[]) => void)
      | undefined;

    jobRepo.claimDueJobs.mockReturnValue(
      new Promise((resolve) => {
        resolveClaim = resolve;
      }),
    );

    const scheduleSpy = mockCronSchedule();

    await schedulerService.startWatchman();
    const scheduledCallback = scheduleSpy.mock
      .calls[0]![1] as () => Promise<void>;

    const firstTick = scheduledCallback();
    const secondTick = scheduledCallback();

    expect(jobRepo.claimDueJobs).toHaveBeenCalledTimes(1);

    resolveClaim!([]);
    await firstTick;
    await secondTick;

    expect(jobRepo.claimDueJobs).toHaveBeenCalledTimes(1);
  });
});
