// A small JSON-file store. Good enough for a single-node MVP; the interface
// is narrow so it can be swapped for Postgres later without touching services.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Athlete, CheckIn, TrainingPlan, Workout } from './types.ts';

export interface Data {
  athletes: Athlete[];
  workouts: Workout[];
  plans: TrainingPlan[];
  checkins: CheckIn[];
}

export class Store {
  data: Data;
  private readonly path: string | null;

  /** `path` null keeps everything in memory (tests). */
  constructor(path: string | null) {
    this.path = path;
    this.data = { athletes: [], workouts: [], plans: [], checkins: [] };
    if (path) {
      try {
        this.data = { ...this.data, ...JSON.parse(readFileSync(path, 'utf8')) };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
  }

  save(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2));
    renameSync(tmp, this.path); // atomic replace
  }

  athlete(id: string): Athlete | undefined {
    return this.data.athletes.find((a) => a.id === id);
  }

  athleteByProvider(provider: keyof Athlete['links'], providerUserId: string): Athlete | undefined {
    return this.data.athletes.find((a) => a.links[provider] === providerUserId);
  }

  athleteByDeviceToken(token: string): Athlete | undefined {
    return this.data.athletes.find((a) => a.deviceToken === token);
  }

  plan(athleteId: string): TrainingPlan | undefined {
    return this.data.plans.find((p) => p.athleteId === athleteId);
  }

  setPlan(plan: TrainingPlan): void {
    this.data.plans = this.data.plans.filter((p) => p.athleteId !== plan.athleteId);
    this.data.plans.push(plan);
  }

  workouts(athleteId: string): Workout[] {
    return this.data.workouts.filter((w) => w.athleteId === athleteId).sort((a, b) => b.startTime.localeCompare(a.startTime));
  }

  checkins(athleteId: string): CheckIn[] {
    return this.data.checkins.filter((c) => c.athleteId === athleteId).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }
}
