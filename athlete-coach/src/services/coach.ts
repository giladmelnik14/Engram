// Application service: the full loop from "the watch says a workout ended"
// to "here is your adjusted plan and what to do next".

import { randomBytes, randomUUID } from 'node:crypto';
import { adjustPlan, computeFlags, regroupWeeks } from '../engine/adjust.ts';
import { toDay } from '../engine/dates.ts';
import { snapshot } from '../engine/load.ts';
import { allSessions, generatePlan } from '../engine/plan.ts';
import { buildQuestions, validateAnswers } from '../engine/questions.ts';
import { recommend, summarize } from '../engine/recommend.ts';
import type { EventBus } from '../events.ts';
import type { IncomingWorkout } from '../providers/incoming.ts';
import type { Store } from '../store.ts';
import type { Athlete, CheckIn, CheckInResult, Goal, PlannedSession, TrainingPlan, Workout } from '../types.ts';

const CHECKIN_TTL_MS = 3 * 86_400_000;

export class NotFoundError extends Error {}
export class ConflictError extends Error {}

export interface IngestResult {
  workout: Workout;
  checkIn?: CheckIn;
  duplicate: boolean;
}

export class Coach {
  readonly store: Store;
  readonly bus: EventBus;
  readonly now: () => Date;

  constructor(store: Store, bus: EventBus, now: () => Date = () => new Date()) {
    this.store = store;
    this.bus = bus;
    this.now = now;
  }

  // ---- Athletes ----------------------------------------------------------

  createAthlete(input: { name: string; maxHr?: number; restingHr?: number; links?: Athlete['links'] }): Athlete {
    const athlete: Athlete = {
      id: randomUUID(),
      name: input.name,
      maxHr: input.maxHr,
      restingHr: input.restingHr,
      links: input.links ?? {},
      deviceToken: randomBytes(24).toString('base64url'),
    };
    this.store.data.athletes.push(athlete);
    this.store.save();
    return athlete;
  }

  requireAthlete(id: string): Athlete {
    const a = this.store.athlete(id);
    if (!a) throw new NotFoundError(`No athlete ${id}`);
    return a;
  }

  // ---- Plans -------------------------------------------------------------

  createPlan(athleteId: string, goal: Goal): TrainingPlan {
    this.requireAthlete(athleteId);
    const plan = generatePlan(athleteId, goal, toDay(this.now()));
    this.store.setPlan(plan);
    this.store.save();
    this.bus.publish({ type: 'plan.updated', athleteId, version: plan.version });
    return plan;
  }

  // ---- Workout detection ---------------------------------------------------

  /** Store finished workouts from a device and open a check-in for each new one. */
  ingest(incoming: IncomingWorkout[]): IngestResult[] {
    const results: IngestResult[] = [];
    for (const inc of incoming) {
      const athlete = inc.athleteId
        ? this.store.athlete(inc.athleteId)
        : inc.providerUserId
          ? this.store.athleteByProvider(inc.provider, inc.providerUserId)
          : undefined;
      if (!athlete) continue; // unknown user: acknowledge, but nothing to do

      const existing = this.store.data.workouts.find((w) => w.provider === inc.provider && w.externalId === inc.externalId);
      if (existing) {
        results.push({ workout: existing, duplicate: true });
        continue;
      }

      const { providerUserId: _p, athleteId: _a, ...fields } = inc;
      const workout: Workout = { ...fields, id: randomUUID(), athleteId: athlete.id, receivedAt: this.now().toISOString() };

      const plan = this.store.plan(athlete.id);
      const planned = plan ? matchSession(plan, workout) : undefined;
      if (plan) {
        markMissed(plan, toDay(workout.startTime));
        if (planned) {
          planned.status = 'completed';
          planned.workoutId = workout.id;
          workout.plannedSessionId = planned.id;
        }
      }
      this.store.data.workouts.push(workout);

      const checkIn: CheckIn = {
        id: randomUUID(),
        athleteId: athlete.id,
        workoutId: workout.id,
        createdAt: this.now().toISOString(),
        status: 'pending',
        questions: buildQuestions(workout, planned, athlete),
      };
      this.store.data.checkins.push(checkIn);
      this.store.save();

      this.bus.publish({
        type: 'workout.finished',
        athleteId: athlete.id,
        workoutId: workout.id,
        checkInId: checkIn.id,
        title: workoutTitle(workout),
      });
      results.push({ workout, checkIn, duplicate: false });
    }
    return results;
  }

  // ---- Check-ins -----------------------------------------------------------

  pendingCheckIns(athleteId: string): CheckIn[] {
    const now = this.now().getTime();
    let changed = false;
    for (const c of this.store.checkins(athleteId)) {
      if (c.status === 'pending' && now - Date.parse(c.createdAt) > CHECKIN_TTL_MS) {
        c.status = 'expired';
        changed = true;
      }
    }
    if (changed) this.store.save();
    return this.store.checkins(athleteId).filter((c) => c.status === 'pending');
  }

  checkIn(id: string): CheckIn {
    const c = this.store.data.checkins.find((x) => x.id === id);
    if (!c) throw new NotFoundError(`No check-in ${id}`);
    return c;
  }

  submitCheckIn(id: string, raw: Record<string, unknown>): CheckIn {
    const checkIn = this.checkIn(id);
    if (checkIn.status !== 'pending') throw new ConflictError(`Check-in is already ${checkIn.status}`);
    const answers = validateAnswers(checkIn.questions, raw);

    const athlete = this.requireAthlete(checkIn.athleteId);
    const workout = this.store.data.workouts.find((w) => w.id === checkIn.workoutId);
    if (!workout) throw new NotFoundError('Workout for this check-in is gone');
    const plan = this.store.plan(athlete.id);
    const planned = plan && workout.plannedSessionId ? allSessions(plan).find((s) => s.id === workout.plannedSessionId) : undefined;

    const history = this.store.checkins(athlete.id).filter((c) => c.status === 'completed');
    const historyTargets = new Map<string, number>();
    if (plan) {
      const byWorkout = new Map(allSessions(plan).filter((s) => s.workoutId).map((s) => [s.workoutId!, s.targetRpe]));
      for (const c of history) {
        const t = byWorkout.get(c.workoutId);
        if (t !== undefined) historyTargets.set(c.workoutId, t);
      }
    }

    const load = snapshot({
      athlete,
      workouts: this.store.workouts(athlete.id),
      checkins: history,
      current: { workout, rpe: answers.rpe as number },
      answers,
      now: new Date(Math.max(this.now().getTime(), Date.parse(workout.startTime) + workout.durationSec * 1000)),
    });
    const flags = computeFlags({ planned, answers, load, history, historyTargets });

    const adjustments = plan ? adjustPlan({ plan, flags, answers, today: toDay(workout.startTime) }) : [];
    if (plan && adjustments.length) regroupWeeks(plan);

    const result: CheckInResult = {
      flags,
      load,
      adjustments,
      recommendations: recommend({ workout, planned, answers, flags, load, adjustments }),
      summary: summarize(flags, load, adjustments),
    };

    checkIn.answers = answers;
    checkIn.status = 'completed';
    checkIn.completedAt = this.now().toISOString();
    checkIn.result = result;
    this.store.save();

    this.bus.publish({ type: 'checkin.completed', athleteId: athlete.id, checkInId: checkIn.id });
    if (plan && adjustments.length) this.bus.publish({ type: 'plan.updated', athleteId: athlete.id, version: plan.version });
    return checkIn;
  }
}

/** The planned session a workout fulfils: same day, compatible sport, closest duration. */
export function matchSession(plan: TrainingPlan, workout: Workout): PlannedSession | undefined {
  const day = toDay(workout.startTime);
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
