import { Queue } from "bullmq";
import type { Job, JobsOptions } from "bullmq";
import type { Redis } from "ioredis";
import type { queueDTO } from "./schedular.types.js";

type QueueJobData = {
  jobId: string;
  userId: string;
  executionId: null;
  statusCode: null;
  response: {
    headers: null;
    body: null;
  };
};

type BuiltJob = {
  name: string;
  data: QueueJobData;
  opts: JobsOptions;
};

export class ScheduleQueue {
  private queue;
  private connection: Redis;

  constructor(connection: Redis) {
    this.connection = connection;
    this.queue = new Queue("schedular", {
      connection,
    });
  }

  private buildJob(data: queueDTO): BuiltJob {
    return {
      name: "execute-job",
      data: {
        //jobId prefix or starts with "cron" eg. "cron-5"
        jobId: data.jobId,
        userId: data.userId,
        executionId: null,
        statusCode: null,
        response: {
          headers: null,
          body: null,
        },
      },
      opts: {
        jobId: data.triggerId ?? data.jobId,
        priority: data.priority,
        delay: data.delay,
        attempts: process.env.NODE_ENV === "test" ? 2 : 5,
        backoff: {
          type: "exponential",
          delay: process.env.NODE_ENV === "test" ? 100 : 3000,
        },
        removeOnComplete: true,
        removeOnFail: true,
        
      },
    };
  }

  async add(data: queueDTO): Promise<Job> {
    const job = this.buildJob(data);
    return await this.queue.add(job.name, job.data, job.opts);
  }

  /**
   * Enqueue a whole scheduler batch with one Redis round trip. The scheduler
   * only calls this with a bounded batch, so this never receives an unbounded
   * list of jobs.
   */
  async addMany(items: queueDTO[]): Promise<void> {
    if (items.length === 0) {
      return;
    }

    await this.queue.addBulk(items.map((data) => this.buildJob(data)));
  }

  async remove(jobId: string) {
    //It uses 1:1 for job id to be same as bull id
    await this.queue.remove(jobId);
  }

  getQueue() {
    return this.queue;
  }

  async close() {
    await this.queue.close();
    //BullMQ does not quit connections passed to it by the caller
    if (this.connection.status !== "end") {
      await this.connection.quit();
    }
  }
}
