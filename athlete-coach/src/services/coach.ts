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

export class Coach {
  readonly repo: Repo;
  readonly bus: EventBus;
  readonly now: () => Date;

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
    return nearby.find(
      (o) =>
        !o.duplicateOf &&
        o.provider !== w.provider &&
        Math.abs(Date.parse(o.startTime) - start) <= 3 * 60_000 &&
        Math.abs(o.durationSec - w.durationSec) <= Math.max(180, w.durationSec * 0.1),
    );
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
      const recent = (await repo.workouts(athlete.id, { since: new Date(asOf.getTime() - 29 * DAY_MS).toISOString() })).filter((w) => !w.duplicateOf);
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
