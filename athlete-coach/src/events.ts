// In-process event bus, fanned out to browsers over Server-Sent Events.

import { EventEmitter } from 'node:events';

export type AppEvent =
  | { type: 'workout.finished'; athleteId: string; workoutId: string; checkInId: string; title: string }
  | { type: 'checkin.completed'; athleteId: string; checkInId: string }
  | { type: 'plan.updated'; athleteId: string; version: number };

export class EventBus {
  private readonly emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(0);
  }
  publish(event: AppEvent): void {
    this.emitter.emit('event', event);
  }
  subscribe(fn: (e: AppEvent) => void): () => void {
    this.emitter.on('event', fn);
    return () => this.emitter.off('event', fn);
  }
}
