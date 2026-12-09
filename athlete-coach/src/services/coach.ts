// Application service: the full loop from "the watch says a workout ended"
// to "here is your adjusted plan and what to do next".

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { adjustPlan, computeFlags, regroupWeeks } from '../engine/adjust.ts';
import { localDay } from '../engine/dates.ts';
import { snapshot } from '../engine/load.ts';
import { allSessions, generatePlan } from '../engine/plan.ts';
import { buildQuestions, validateAnswers } from '../engine/questions.ts';
import { recommend, summarize } from '../engine/recommend.ts';
import type { AppEvent, EventBus } from '../events.ts';
import type { IncomingWorkout } from '../providers/incoming.ts';
import type { Repo } from '../repo/repo.ts';
import type { Athlete, CheckIn, CheckInResult, Goal, PlannedSession, TrainingPlan, Workout } from '../types.ts';

const DAY_MS = 86_400_000;
const CHECKIN_TTL_MS = 3 * DAY_MS;

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

export interface IngestResult {
  workout: Workout;
  checkIn?: CheckIn;
  duplicate: boolean;
}

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/**
 * Workouts used for load history that are fetched on demand and never stored
 * (Strava data may only be cached for 7 days).
 */
export type HistorySource = (athleteId: string, since: Date) => Promise<Workout[]>;

/** Strava data may be cached for at most 7 days (Strava API Agreement §6.2). */
export const STRAVA_RETENTION_MS = 7 * DAY_MS;

export class Coach {
  readonly repo: Repo;
  readonly bus: EventBus;
  readonly now: () => Date;
  /** Set by Integrations so load history can include Strava activities older than the cache. */
  historySource?: HistorySource;

  constructor(repo: Repo, bus: EventBus, now: () => Date = () => new Date()) {
    this.repo = repo;
    this.bus = bus;
    this.now = now;
  }

  // ---- Athletes ----------------------------------------------------------

  async createAthlete(input: { userId: string; name: string; timezone: string; maxHr?: number; restingHr?: number }): Promise<Athlete> {
    const athlete: Athlete = {
      id: randomUUID(),
      userId: input.userId,
      name: input.name,
      timezone: input.timezone,
      maxHr: input.maxHr,
      restingHr: input.restingHr,
      links: {},
    };
    await this.repo.saveAthlete(athlete);
    return athlete;
  }

  async requireAthlete(id: string): Promise<Athlete> {
    const a = await this.repo.athlete(id);
    if (!a) throw new NotFoundError(`No athlete ${id}`);
    return a;
  }

  /**
   * Issue a new token for the iPhone app. Only its hash is stored, so the
   * token is shown once; issuing a new one revokes the old.
   */
  async pairDevice(athleteId: string): Promise<string> {
    const token = randomBytes(24).toString('base64url');
    await this.repo.withAthleteLock(athleteId, async (repo) => {
      const a = (await repo.athlete(athleteId))!;
      a.deviceTokenHash = hashToken(token);
      await repo.saveAthlete(a);
    });
    return token;
  }

  async athleteByDeviceToken(token: string): Promise<Athlete | undefined> {
    return token ? this.repo.athleteByDeviceTokenHash(hashToken(token)) : undefined;
  }

  // ---- Plans -------------------------------------------------------------

  async createPlan(athleteId: string, goal: Goal): Promise<TrainingPlan> {
    const athlete = await this.requireAthlete(athleteId);
    const plan = generatePlan(athleteId, goal, localDay(this.now(), athlete.timezone));
    await this.repo.savePlan(plan);
    this.bus.publish({ type: 'plan.updated', athleteId, version: plan.version });
    return plan;
  }

  // ---- Workout detection ---------------------------------------------------

  /** Store finished workouts from a device and open a check-in for each new one. */
  async ingest(incoming: IncomingWorkout[]): Promise<IngestResult[]> {
    const results: IngestResult[] = [];
    for (const inc of incoming) {
      const athleteId = await this.resolveAthleteId(inc);
      if (!athleteId) continue; // unknown user: acknowledge, nothing to do
      const events: AppEvent[] = [];
      const result = await this.repo.withAthleteLock(athleteId, (repo) => this.ingestOne(repo, athleteId, inc, events));
      if (result) results.push(result);
      for (const e of events) this.bus.publish(e);
    }
    return results;
  }

  private async resolveAthleteId(inc: IncomingWorkout): Promise<string | undefined> {
    if (inc.athleteId) return inc.athleteId;
    if (inc.providerUserId && (inc.provider === 'garmin' || inc.provider === 'strava')) {
      return (await this.repo.link(inc.provider, inc.providerUserId))?.athleteId;
    }
    return undefined;
  }

  private async ingestOne(repo: Repo, athleteId: string, inc: IncomingWorkout, events: AppEvent[]): Promise<IngestResult | undefined> {
    const athlete = await repo.athlete(athleteId);
    if (!athlete) return undefined;

    const existing = await repo.workoutByExternal(inc.provider, inc.externalId);
    if (existing) return { workout: existing, duplicate: true };

    const { providerUserId: _p, athleteId: _a, ...fields } = inc;
    const workout: Workout = { ...fields, id: randomUUID(), athleteId, receivedAt: this.now().toISOString() };

    // The same session often arrives twice: from the watch maker and from Strava.
    const twin = await this.findTwin(repo, workout);
    if (twin && twin.provider === 'strava' && workout.provider !== 'strava') {
      // Prefer the device's own copy: Strava's copy expires after 7 days.
      if (!(await repo.insertWorkout(workout))) return undefined;
      await this.transferPrimary(repo, twin, workout);
      return { workout, duplicate: true };
    }
    if (twin) {
      workout.duplicateOf = twin.id;
      await repo.insertWorkout(workout); // remembered so retries stay idempotent
      return { workout: twin, duplicate: true };
    }

    const plan = await repo.plan(athleteId);
    const day = localDay(workout.startTime, athlete.timezone);
    const planned = plan ? matchSession(plan, workout, day) : undefined;
    if (plan) {
      markMissed(plan, day);
      if (planned) {
        planned.status = 'completed';
        planned.workoutId = workout.id;
        workout.plannedSessionId = planned.id;
      }
      await repo.savePlan(plan);
    }
    if (!(await repo.insertWorkout(workout))) return undefined; // lost a race with a retry

    const checkIn: CheckIn = {
      id: randomUUID(),
      athleteId,
      workoutId: workout.id,
      createdAt: this.now().toISOString(),
      status: 'pending',
      questions: buildQuestions(workout, planned, athlete),
    };
    await repo.saveCheckIn(checkIn);

    events.push({ type: 'workout.finished', athleteId, workoutId: workout.id, checkInId: checkIn.id, title: workoutTitle(workout) });
    return { workout, checkIn, duplicate: false };
  }

  private async findTwin(repo: Repo, w: Workout): Promise<Workout | undefined> {
    const start = Date.parse(w.startTime);
    const nearby = await repo.workouts(w.athleteId, { since: new Date(start - 6 * 3_600_000).toISOString(), limit: 50 });
    return nearby.find((o) => !o.duplicateOf && o.provider !== w.provider && sameWorkout(o, w));
  }

  /**
   * Make `to` the primary copy of a workout instead of `from`: it takes over
   * the planned session, the check-in and any other duplicates.
   */
  private async transferPrimary(repo: Repo, from: Workout, to: Workout): Promise<void> {
    to.duplicateOf = undefined;
    to.plannedSessionId = from.plannedSessionId;
    await repo.saveWorkout(to);
    const plan = await repo.plan(from.athleteId);
    const session = plan && from.plannedSessionId ? allSessions(plan).find((s) => s.id === from.plannedSessionId) : undefined;
    if (plan && session && session.workoutId === from.id) {
      session.workoutId = to.id;
      await repo.savePlan(plan);
    }
    const checkIn = await repo.checkInForWorkout(from.id);
    if (checkIn) await repo.saveCheckIn({ ...checkIn, workoutId: to.id });
    const around = await repo.workouts(from.athleteId, { since: new Date(Date.parse(from.startTime) - 6 * 3_600_000).toISOString(), limit: 100 });
    for (const w of around) {
      if (w.duplicateOf === from.id && w.id !== to.id) await repo.saveWorkout({ ...w, duplicateOf: to.id });
    }
    await repo.saveWorkout({ ...from, duplicateOf: to.id, plannedSessionId: undefined });
  }

  /**
   * Remove a stored workout.
   *  - 'deleted': the athlete deleted it at the source, so it never happened:
   *    its planned session opens up again (or counts as missed if past).
   *  - 'expired': we may no longer keep it (Strava retention, disconnect,
   *    revoked access). The session still happened, so it stays completed.
   * Another provider's copy of the same workout, if there is one, takes over.
   */
  async removeWorkout(workoutId: string, mode: 'deleted' | 'expired'): Promise<void> {
    const first = await this.repo.workout(workoutId);
    if (!first) return;
    const events: AppEvent[] = [];
    await this.repo.withAthleteLock(first.athleteId, async (repo) => {
      const w = await repo.workout(workoutId);
      if (!w) return;
      if (!w.duplicateOf) {
        const around = await repo.workouts(w.athleteId, { since: new Date(Date.parse(w.startTime) - 6 * 3_600_000).toISOString(), limit: 100 });
        const heir = around.find((o) => o.duplicateOf === w.id);
        if (heir) {
          await this.transferPrimary(repo, w, heir);
        } else {
          const plan = await repo.plan(w.athleteId);
          const session = plan && w.plannedSessionId ? allSessions(plan).find((s) => s.id === w.plannedSessionId) : undefined;
          if (plan && session && session.workoutId === w.id) {
            session.workoutId = undefined;
            if (mode === 'deleted') {
              const athlete = await repo.athlete(w.athleteId);
              session.status = session.date >= localDay(this.now(), athlete?.timezone ?? 'UTC') ? 'planned' : 'missed';
            }
            await repo.savePlan(plan);
            events.push({ type: 'plan.updated', athleteId: w.athleteId, version: plan.version });
          }
        }
      }
      await repo.deleteWorkout(w.id); // its check-in, if still attached, goes with it
      events.unshift({ type: 'workout.removed', athleteId: w.athleteId, workoutId: w.id });
    });
    for (const e of events) this.bus.publish(e);
  }

  /** Delete Strava data older than the 7-day cache window. Returns how many workouts went. */
  async expireStravaData(): Promise<number> {
    const before = new Date(this.now().getTime() - STRAVA_RETENTION_MS).toISOString();
    let n = 0;
    for (;;) {
      const batch = await this.repo.workoutsFrom('strava', { receivedBefore: before, limit: 200 });
      if (!batch.length) return n;
      for (const w of batch) await this.removeWorkout(w.id, 'expired');
      n += batch.length;
    }
  }

  /** Delete everything we hold from Strava for one athlete (disconnect, revoked access). */
  async deleteStravaData(athleteId: string): Promise<number> {
    const all = await this.repo.workoutsFrom('strava', { athleteId });
    for (const w of all) await this.removeWorkout(w.id, 'expired');
    return all.length;
  }

  /** Load history from outside the store, if a source is set. Failures only cost accuracy. */
  private async extraHistory(athleteId: string): Promise<Workout[]> {
    if (!this.historySource) return [];
    try {
      return await this.historySource(athleteId, new Date(this.now().getTime() - 29 * DAY_MS));
    } catch (e) {
      console.warn('[coach] history source failed', e);
      return [];
    }
  }

  // ---- Check-ins -----------------------------------------------------------

  async pendingCheckIns(athleteId: string): Promise<CheckIn[]> {
    const now = this.now().getTime();
    const pending = await this.repo.checkins(athleteId, { status: 'pending' });
    const live: CheckIn[] = [];
    for (const c of pending) {
      if (now - Date.parse(c.createdAt) > CHECKIN_TTL_MS) await this.repo.saveCheckIn({ ...c, status: 'expired' });
      else live.push(c);
    }
    return live;
  }

  async checkIn(id: string): Promise<CheckIn> {
    const c = await this.repo.checkIn(id);
    if (!c) throw new NotFoundError(`No check-in ${id}`);
    return c;
  }

  async submitCheckIn(id: string, raw: Record<string, unknown>): Promise<CheckIn> {
    const first = await this.checkIn(id);
    // Fetched before taking the lock: it may call out to Strava.
    const extra = await this.extraHistory(first.athleteId);
    const events: AppEvent[] = [];
    const done = await this.repo.withAthleteLock(first.athleteId, async (repo) => {
      const checkIn = (await repo.checkIn(id))!;
      if (checkIn.status !== 'pending') throw new ConflictError(`Check-in is already ${checkIn.status}`);
      const answers = validateAnswers(checkIn.questions, raw);

      const athlete = (await repo.athlete(checkIn.athleteId))!;
      const workout = await repo.workout(checkIn.workoutId);
      if (!workout) throw new NotFoundError('Workout for this check-in is gone');
      const plan = await repo.plan(athlete.id);
      const planned = plan && workout.plannedSessionId ? allSessions(plan).find((s) => s.id === workout.plannedSessionId) : undefined;

      const history = await repo.checkins(athlete.id, { status: 'completed', limit: 20 });
      const historyTargets = new Map<string, number>();
      if (plan) {
        const byWorkout = new Map(allSessions(plan).filter((s) => s.workoutId).map((s) => [s.workoutId!, s.targetRpe]));
        for (const c of history) {
          const t = byWorkout.get(c.workoutId);
          if (t !== undefined) historyTargets.set(c.workoutId, t);
        }
      }

      const asOf = new Date(Math.max(this.now().getTime(), Date.parse(workout.startTime) + workout.durationSec * 1000));
      const stored = (await repo.workouts(athlete.id, { since: new Date(asOf.getTime() - 29 * DAY_MS).toISOString() })).filter((w) => !w.duplicateOf);
      const recent = [...stored, ...extra.filter((x) => !stored.some((w) => sameWorkout(w, x)))];
      const load = snapshot({ athlete, workouts: recent, checkins: history, current: { workout, rpe: answers.rpe as number }, answers, now: asOf });
      const flags = computeFlags({ planned, answers, load, history, historyTargets });

      const adjustments = plan ? adjustPlan({ plan, flags, answers, today: localDay(workout.startTime, athlete.timezone) }) : [];
      if (plan && adjustments.length) {
        regroupWeeks(plan);
        await repo.savePlan(plan);
        events.push({ type: 'plan.updated', athleteId: athlete.id, version: plan.version });
      }

      const result: CheckInResult = {
        flags,
        load,
        adjustments,
        recommendations: recommend({ workout, planned, answers, flags, load, adjustments }),
        summary: summarize(flags, load, adjustments),
      };
      const completed: CheckIn = { ...checkIn, answers, status: 'completed', completedAt: this.now().toISOString(), result };
      await repo.saveCheckIn(completed);
      events.unshift({ type: 'checkin.completed', athleteId: athlete.id, checkInId: id });
      return completed;
    });
    for (const e of events) this.bus.publish(e);
    return done;
  }
}

/** Same session recorded twice (by two providers, or a stored and a fetched copy). */
export function sameWorkout(a: Workout, b: Workout): boolean {
  if (a.provider === b.provider) return a.externalId === b.externalId;
  return (
    Math.abs(Date.parse(a.startTime) - Date.parse(b.startTime)) <= 3 * 60_000 &&
    Math.abs(a.durationSec - b.durationSec) <= Math.max(180, Math.max(a.durationSec, b.durationSec) * 0.1)
  );
}

/** The planned session a workout fulfils: same local day, compatible sport, closest duration. */
export function matchSession(plan: TrainingPlan, workout: Workout, day: string): PlannedSession | undefined {
  const minutes = workout.durationSec / 60;
  const candidates = allSessions(plan).filter(
    (s) =>
      s.date === day &&
      (s.status === 'planned' || s.status === 'modified') &&
      s.type !== 'rest' &&
      (s.sport === workout.sport || (s.type === 'cross' && workout.sport !== 'run')),
  );
  candidates.sort((a, b) => Math.abs(a.durationMin - minutes) - Math.abs(b.durationMin - minutes));
  return candidates[0];
}

/** Sessions from before `day` that never got a workout are missed. */
function markMissed(plan: TrainingPlan, day: string): void {
  for (const s of allSessions(plan)) {
    if (s.date < day && (s.status === 'planned' || s.status === 'modified') && s.type !== 'rest') s.status = 'missed';
  }
}

export function workoutTitle(w: Workout): string {
  const min = Math.round(w.durationSec / 60);
  const km = w.distanceM ? ` · ${(w.distanceM / 1000).toFixed(1)} km` : '';
  const sport = { run: 'Run', ride: 'Ride', swim: 'Swim', strength: 'Strength', other: 'Workout' }[w.sport];
  return `${sport} · ${min} min${km}`;
}
