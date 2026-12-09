// Durable background work.
//
// Webhook handlers enqueue a job and answer at once; a Worker on any
// instance claims it (Postgres: FOR UPDATE SKIP LOCKED), runs it, and retries
// with backoff if it fails. A job whose lease runs out (the instance died)
// becomes claimable again, so handlers must be idempotent.

import type { Repo } from './repo/repo.ts';

export type JobHandler = (payload: unknown) => Promise<void>;

export interface WorkerOptions {
  pollMs?: number;
  leaseMs?: number;
  maxAttempts?: number;
  now?: () => Date;
}

/** Stop retrying: the job can never succeed. */
export class PermanentJobError extends Error {}

export class Worker {
  private readonly repo: Repo;
  private readonly handlers = new Map<string, JobHandler>();
  private readonly pollMs: number;
  private readonly leaseMs: number;
  private readonly maxAttempts: number;
  private readonly now: () => Date;
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = true;
  private again = false;

  constructor(repo: Repo, opts: WorkerOptions = {}) {
    this.repo = repo;
    this.pollMs = opts.pollMs ?? 2000;
    this.leaseMs = opts.leaseMs ?? 5 * 60_000;
    this.maxAttempts = opts.maxAttempts ?? 6;
    this.now = opts.now ?? (() => new Date());
  }

  register(kind: string, handler: JobHandler): this {
    this.handlers.set(kind, handler);
    return this;
  }

  async enqueue(kind: string, payload: unknown, runAt?: Date): Promise<void> {
    if (!this.handlers.has(kind)) throw new Error(`No handler for job ${kind}`);
    await this.repo.enqueueJob(kind, payload, runAt);
    this.kick();
  }

  start(): void {
    this.stopped = false;
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.running;
  }

  /** Run now instead of waiting for the next poll (no-op when stopped). */
  kick(): void {
    if (this.stopped) return;
    if (this.running) this.again = true;
    else this.schedule(0);
  }

  /** Process every job that is due, then return. Used by tests and scripts. */
  async drain(): Promise<number> {
    await this.running;
    let n = 0;
    while (await this.runOne()) n++;
    return n;
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.running = this.loop().finally(() => {
        this.running = undefined;
        if (!this.stopped) this.schedule(this.again ? 0 : this.pollMs);
        this.again = false;
      });
    }, ms); // keeps the process alive while started; stop() clears it
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped && (await this.runOne()));
    } catch (e) {
      console.error('[jobs] worker error', e);
    }
  }

  private async runOne(): Promise<boolean> {
    const job = await this.repo.claimJob(this.now(), this.leaseMs);
    if (!job) return false;
    const handler = this.handlers.get(job.kind);
    try {
      if (!handler) throw new PermanentJobError(`No handler for ${job.kind}`);
      await handler(job.payload);
      await this.repo.completeJob(job.id);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const giveUp = e instanceof PermanentJobError || job.attempts >= this.maxAttempts;
      // 30 s, 2 min, 8 min, 32 min, ~2 h
      const retryAt = giveUp ? null : new Date(this.now().getTime() + 30_000 * 4 ** (job.attempts - 1));
      console.error(`[jobs] ${job.kind} #${job.id} failed (attempt ${job.attempts})${giveUp ? ', giving up' : ''}: ${message}`);
      await this.repo.failJob(job.id, message, retryAt);
    }
    return true;
  }
}
