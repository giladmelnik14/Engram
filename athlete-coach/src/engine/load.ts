// Training load.
//
// Session load uses Foster's session-RPE method: RPE (CR-10) × minutes.
// Until the athlete answers the check-in, RPE is estimated from heart rate so
// that load history never has gaps. Acute load is the last 7 days; chronic
// load is the weekly average over 28 days; their ratio (ACWR) flags spikes.

import type { Answers, Athlete, CheckIn, LoadSnapshot, Workout } from '../types.ts';

const DAY_MS = 86_400_000;

/** Estimate CR-10 RPE from average heart rate as a fraction of max HR. */
export function estimateRpeFromHr(avgHr: number | undefined, maxHr: number | undefined): number {
  if (!avgHr || !maxHr) return 4; // unknown: assume a moderate session
  const pct = avgHr / maxHr;
  if (pct < 0.65) return 2;
  if (pct < 0.72) return 3;
  if (pct < 0.78) return 4;
  if (pct < 0.83) return 5;
  if (pct < 0.87) return 6;
  if (pct < 0.9) return 7;
  if (pct < 0.93) return 8;
  return 9;
}

export function sessionLoad(workout: Workout, rpe: number | undefined, athlete?: Athlete): number {
  const minutes = workout.durationSec / 60;
  const r = rpe ?? estimateRpeFromHr(workout.avgHr, athlete?.maxHr ?? workout.maxHr);
  return Math.round(r * minutes);
}

/** RPE the athlete reported for each workout, from completed check-ins. */
export function reportedRpe(checkins: CheckIn[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const c of checkins) {
    const rpe = c.answers?.rpe;
    if (c.status === 'completed' && typeof rpe === 'number') map.set(c.workoutId, rpe);
  }
  return map;
}

export interface LoadInputs {
  athlete: Athlete;
  workouts: Workout[];
  checkins: CheckIn[];
  /** The workout being checked in, with the RPE just reported. */
  current?: { workout: Workout; rpe: number };
  now: Date;
}

export function loadHistory({ athlete, workouts, checkins, current, now }: LoadInputs) {
  const rpe = reportedRpe(checkins);
  if (current) rpe.set(current.workout.id, current.rpe);
  const end = now.getTime();
  let acute = 0;
  let chronicSum = 0;
  let earliest = end;
  for (const w of workouts) {
    const t = Date.parse(w.startTime);
    const age = end - t;
    if (age < 0 || age > 28 * DAY_MS) continue;
    const load = sessionLoad(w, rpe.get(w.id), athlete);
    chronicSum += load;
    if (age <= 7 * DAY_MS) acute += load;
    earliest = Math.min(earliest, t);
  }
  const chronic = chronicSum / 4;
  // ACWR is noise until there are at least three weeks of history.
  const enoughHistory = end - earliest >= 21 * DAY_MS;
  const acwr = enoughHistory && chronic > 0 ? round2(acute / chronic) : undefined;
  return { acute7d: Math.round(acute), chronic28d: Math.round(chronic), acwr };
}

/**
 * 0–100 readiness from the athlete's subjective answers, discounted when the
 * acute:chronic ratio is high. Wellness scales are 1–5 with 5 = best for sleep
 * and energy, and 5 = most sore for legs.
 */
export function readiness(answers: Answers, acwr: number | undefined): number {
  const sleep = num(answers.sleep, 3);
  const energy = num(answers.energy, 3);
  const soreness = num(answers.legs, 2);
  const wellness = ((sleep - 1) / 4) * 0.35 + ((energy - 1) / 4) * 0.35 + ((5 - soreness) / 4) * 0.3;
  let score = wellness * 100;
  if (acwr !== undefined && acwr > 1.3) score -= Math.min(25, (acwr - 1.3) * 50);
  if (answers.pain === true) score -= Math.min(30, num(answers.pain_severity, 3) * 3);
  return Math.max(0, Math.min(100, Math.round(score)));
}

export function snapshot(inputs: LoadInputs & { answers: Answers }): LoadSnapshot {
  const history = loadHistory(inputs);
  const load = inputs.current ? sessionLoad(inputs.current.workout, inputs.current.rpe, inputs.athlete) : 0;
  return { sessionLoad: load, ...history, readiness: readiness(inputs.answers, history.acwr) };
}

function num(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
