import { randomUUID } from 'node:crypto';
import { InsertRequestError, type InsertResult } from './directInsert';

export type InsertJobStatus = 'queued' | 'running' | 'done' | 'error';

/** The public view of one queued direct insert (no session id, no credentials). */
export interface InsertJobSnapshot {
  id: string;
  status: InsertJobStatus;
  totalRows: number;
  processedRows: number;
  inserted?: number;
  ids?: string[];
  error?: string;
}

/** The internal record: the job plus the browser session that owns it. */
export interface InsertJobRecord {
  id: string;
  sessionId: string;
  status: InsertJobStatus;
  totalRows: number;
  processedRows: number;
  inserted?: number;
  ids?: string[];
  error?: string;
}

export interface EnqueueInsertJob {
  sessionId: string;
  /** Known row count, or 0 when the job learns it while planning (bulk import). */
  totalRows?: number;
  run: (
    onProgress: (processedRows: number, totalRows: number) => void,
  ) => Promise<InsertResult>;
}

/**
 * A serial in-memory queue for direct inserts. Execute requests wait in order
 * and run one at a time - each in its own transaction, which already advances
 * the object sequence - so two large inserts never fight over the same rows
 * or sequence. Progress is reported per INSERT batch and polled by the UI.
 */
export class InsertQueue {
  private readonly jobs = new Map<string, InsertJobRecord>();
  private readonly pending: Array<{ job: InsertJobRecord; run: EnqueueInsertJob['run'] }> = [];
  private running = false;

  enqueue(request: EnqueueInsertJob): InsertJobRecord {
    const job: InsertJobRecord = {
      id: randomUUID(),
      sessionId: request.sessionId,
      status: 'queued',
      totalRows: request.totalRows ?? 0,
      processedRows: 0,
    };
    this.jobs.set(job.id, job);
    this.pending.push({ job, run: request.run });
    void this.drain();
    return job;
  }

  get(jobId: string): InsertJobRecord | undefined {
    return this.jobs.get(jobId);
  }

  /** The public snapshot of a job, with its ids serialized as strings. */
  snapshot(job: InsertJobRecord): InsertJobSnapshot {
    return {
      id: job.id,
      status: job.status,
      totalRows: job.totalRows,
      processedRows: job.processedRows,
      ...(job.inserted === undefined ? {} : { inserted: job.inserted }),
      ...(job.ids === undefined ? {} : { ids: job.ids }),
      ...(job.error === undefined ? {} : { error: job.error }),
    };
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.length > 0) {
        const next = this.pending.shift()!;
        await this.runJob(next.job, next.run);
      }
    } finally {
      this.running = false;
    }
  }

  private async runJob(job: InsertJobRecord, run: EnqueueInsertJob['run']): Promise<void> {
    job.status = 'running';
    try {
      const result = await run((processedRows, totalRows) => {
        if (totalRows > 0) job.totalRows = totalRows;
        const ceiling = job.totalRows > 0 ? job.totalRows : Number.MAX_SAFE_INTEGER;
        job.processedRows = Math.min(Math.max(processedRows, job.processedRows), ceiling);
      });
      if (job.totalRows > 0) job.processedRows = job.totalRows;
      job.inserted = result.inserted;
      job.ids = result.ids.map(String);
      job.status = 'done';
    } catch (error) {
      job.error =
        error instanceof InsertRequestError ? error.message : 'Could not write to the database';
      job.status = 'error';
    }
  }
}
