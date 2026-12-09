// Event bus.
//
// `publish` runs local handlers once, on the instance where the event
// happened (used for side effects such as push notifications), and fans the
// event out to every instance's `subscribe` handlers (used for the live
// updates each instance streams to its own browsers).
//
// In one process this is an EventEmitter. With Postgres, PgEventBus carries
// the fan-out over LISTEN/NOTIFY so any number of server instances can run.

import { EventEmitter } from 'node:events';
import type pg from 'pg';

export type AppEvent =
  | { type: 'workout.finished'; athleteId: string; workoutId: string; checkInId: string; title: string }
  | { type: 'workout.removed'; athleteId: string; workoutId: string }
  | { type: 'checkin.completed'; athleteId: string; checkInId: string }
  | { type: 'plan.updated'; athleteId: string; version: number };

export class EventBus {
  protected readonly emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }

  publish(event: AppEvent): void {
    this.emitter.emit('origin', event);
    this.fanOut(event);
  }

  protected fanOut(event: AppEvent): void {
    this.emitter.emit('event', event);
  }

  /** Every event, from any instance. */
  subscribe(fn: (e: AppEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }

  /** Events published by this instance only, once each. */
  onPublish(fn: (e: AppEvent) => void): () => void {
    this.emitter.on('origin', fn);
    return () => this.emitter.off('origin', fn);
  }

  async close(): Promise<void> {}
}

const CHANNEL = 'stride_events';

/** What PgEventBus needs from the database (PgRepo provides both). */
export interface NotifyTransport {
  notify(channel: string, payload: string): Promise<void>;
  listenClient(): Promise<pg.Client>;
}

export class PgEventBus extends EventBus {
  private readonly db: NotifyTransport;
  private listener?: pg.Client;
  private closed = false;

  private constructor(db: NotifyTransport) {
    super();
    this.db = db;
  }

  static async start(db: NotifyTransport): Promise<PgEventBus> {
    const bus = new PgEventBus(db);
    await bus.listen();
    return bus;
  }

  private async listen(): Promise<void> {
    const client = await this.db.listenClient();
    client.on('notification', (msg) => {
      if (msg.channel !== CHANNEL || !msg.payload) return;
      try {
        this.emitter.emit('event', JSON.parse(msg.payload) as AppEvent);
      } catch (e) {
        console.error('[events] bad payload', e);
      }
    });
    client.on('error', (e) => {
      console.error('[events] listener lost', e.message);
      this.reconnect(client);
    });
    client.on('end', () => this.reconnect(client));
    await client.query(`LISTEN ${CHANNEL}`);
    this.listener = client;
  }

  private reconnect(dead: pg.Client): void {
    if (this.closed || this.listener !== dead) return;
    this.listener = undefined;
    void dead.end().catch(() => {});
    const retry = (delay: number) =>
      setTimeout(() => {
        if (this.closed) return;
        this.listen().catch(() => retry(Math.min(delay * 2, 30_000)));
      }, delay).unref();
    retry(500);
  }

  protected override fanOut(event: AppEvent): void {
    this.db.notify(CHANNEL, JSON.stringify(event)).catch((e) => console.error('[events] notify failed', e));
  }

  override async close(): Promise<void> {
    this.closed = true;
    await this.listener?.end().catch(() => {});
  }
}
