// Device simulator: fabricates the payload a Garmin watch would push when a
// workout ends, so the whole pipeline can be exercised without hardware.
// It goes through the real Garmin parser, not a shortcut.

import { randomUUID } from 'node:crypto';
import { localDay } from './engine/dates.ts';
import { allSessions } from './engine/plan.ts';
import type { GarminActivitySummary } from './providers/garmin.ts';
import type { Athlete, SessionType, TrainingPlan } from './types.ts';

export type SimScenario = 'as_planned' | 'hot_day' | 'long_run' | 'random';

const HR_FRACTION: Record<SessionType, number> = {
  rest: 0.6,
  recovery: 0.66,
  easy: 0.72,
  cross: 0.7,
  long: 0.75,
  tempo: 0.86,
  intervals: 0.89,
  race: 0.92,
};

const PACE_S_PER_KM: Record<SessionType, number> = {
  rest: 400,
  recovery: 400,
  easy: 345,
  cross: 0,
  long: 350,
  tempo: 290,
  intervals: 300,
  race: 270,
};

export function simulateGarminPush(athlete: Athlete, plan: TrainingPlan | undefined, scenario: SimScenario, now: Date) {
  const today = localDay(now, athlete.timezone);
  const planned = plan
    ? allSessions(plan).find((s) => s.date === today && s.type !== 'rest' && (s.status === 'planned' || s.status === 'modified'))
    : undefined;

  let type: SessionType = planned?.type ?? 'easy';
  let minutes = planned?.durationMin || 40;
  if (scenario === 'long_run') {
    type = 'long';
    minutes = Math.max(minutes, 95);
  }
  if (scenario === 'random') minutes = Math.round(minutes * (0.8 + Math.random() * 0.4));
  if (type === 'race') minutes = minutes || 50;

  const maxHr = athlete.maxHr ?? 190;
  const hrFraction = HR_FRACTION[type] + (scenario === 'hot_day' ? 0.13 : 0);
  const durationSec = minutes * 60;
  const pace = PACE_S_PER_KM[type] * (scenario === 'hot_day' ? 1.08 : 1);
  const start = new Date(now.getTime() - durationSec * 1000 - 5 * 60_000);

  const summary: GarminActivitySummary = {
    userId: athlete.links.garmin ?? 'unlinked',
    summaryId: `sim-${randomUUID()}`,
    activityType: type === 'cross' ? 'CYCLING' : 'RUNNING',
    activityName: 'Simulated workout',
    startTimeInSeconds: Math.floor(start.getTime() / 1000),
    durationInSeconds: durationSec,
    distanceInMeters: pace ? Math.round((durationSec / pace) * 1000) : 20_000,
    averageHeartRateInBeatsPerMinute: Math.round(maxHr * Math.min(0.97, hrFraction)),
    maxHeartRateInBeatsPerMinute: Math.round(maxHr * Math.min(1, hrFraction + 0.07)),
    activeKilocalories: Math.round(minutes * 11),
    totalElevationGainInMeters: Math.round(minutes * 1.5),
    deviceName: 'Simulator',
  };
  return { activities: [summary] };
}
