import { randomUUID } from 'node:crypto';

export type ProgressJobStatus = 'queued' | 'running' | 'done' | 'error';

/** The public view of a queued job with arbitrary result payload. */
export interface ProgressJobSnapshot<T = unknown> {
  id: string;
  status: ProgressJobStatus;
  total: number;
  processed: number;
  result?: T;
  error?: string;
}

/** Internal record: the job plus the browser session that owns it. */
export interface ProgressJobRecord<T = unknown> {
  id: string;
  sessionId: string;
  status: ProgressJobStatus;
  total: number;
  processed: number;
  result?: T;
  error?: string;
}

export interface EnqueueJob<T> {
  sessionId: string;
  total?: number;
  run: (onProgress: (processed: number, total: number) => void) => Promise<T>;
  /** Turns a thrown error into the safe message shown to the client. */
  describeError?: (error: unknown) => string;
}

/**
 * Serial in-memory queue for operations whose progress can be reported as
 * completed/total steps. One job runs at a time; the UI polls snapshots.
 */
export class ProgressQueue {
  private readonly jobs = new Map<string, ProgressJobRecord>();
  private readonly pending: Array<{ job: ProgressJobRecord; run: EnqueueJob<unknown>['run']; describeError?: EnqueueJob<unknown>['describeError'] }> = [];
  private running = false;

  enqueue<T>(request: EnqueueJob<T>): ProgressJobRecord<T> {
    const job: ProgressJobRecord<unknown> = {
      id: randomUUID(),
      sessionId: request.sessionId,
      status: 'queued',
      total: request.total ?? 0,
      processed: 0,
    };
    this.jobs.set(job.id, job);
    this.pending.push({
      job,
      run: request.run as EnqueueJob<unknown>['run'],
      describeError: request.describeError as EnqueueJob<unknown>['describeError'],
    });
    void this.drain();
    return job as ProgressJobRecord<T>;
  }

  get<T = unknown>(jobId: string): ProgressJobRecord<T> | undefined {
    return this.jobs.get(jobId) as ProgressJobRecord<T> | undefined;
  }

  snapshot<T = unknown>(job: ProgressJobRecord<T>): ProgressJobSnapshot<T> {
    return {
      id: job.id,
      status: job.status,
      total: job.total,
      processed: job.processed,
      ...(job.result === undefined ? {} : { result: job.result }),
      ...(job.error === undefined ? {} : { error: job.error }),
    };
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift()!;
        await this.runJob(next.job, next.run, next.describeError);
      }
    } finally {
      this.running = false;
    }
  }

  private async runJob(
    job: ProgressJobRecord<unknown>,
    run: EnqueueJob<unknown>['run'],
    describeError?: EnqueueJob<unknown>['describeError'],
  ): Promise<void> {
    job.status = 'running';
    try {
      const result = await run((processed, total) => {
        if (total > 0) job.total = total;
        const ceiling = job.total > 0 ? job.total : Number.MAX_SAFE_INTEGER;
        job.processed = Math.max(job.processed, Math.min(Math.max(processed, 0), ceiling));
      });
      if (job.total > 0) job.processed = job.total;
      job.result = result;
      job.status = 'done';
    } catch (error) {
      job.error = describeError ? describeError(error) : 'Operation failed';
      job.status = 'error';
    }
  }
}
