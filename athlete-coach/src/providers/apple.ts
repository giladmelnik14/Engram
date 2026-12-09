// Apple Watch workouts reach us through the iOS companion app (see ../../ios).
// HealthKit has no server-side API: the phone app registers an
// HKObserverQuery with background delivery, and when the Watch saves a
// finished HKWorkout it POSTs this shape, authenticated with the athlete's
// device token:
//
//   { "workouts": [ { "uuid": "…", "activityType": "running",
//       "start": "2026-12-09T06:30:00Z", "end": "2026-12-09T07:15:10Z",
//       "distanceM": 9020, "avgHr": 151, "maxHr": 176, "energyKcal": 612 } ] }

import type { Sport } from '../types.ts';
import type { IncomingWorkout } from './incoming.ts';

export interface AppleWorkoutPayload {
  uuid: string;
  /** Lower-camel name of HKWorkoutActivityType, e.g. "running", "cycling". */
  activityType: string;
  start: string;
  end: string;
  /** Moving duration; defaults to end − start. */
  durationSec?: number;
  distanceM?: number;
  avgHr?: number;
  maxHr?: number;
  energyKcal?: number;
  elevationGainM?: number;
}

export function appleSport(activityType: string): Sport {
  const t = activityType.toLowerCase();
  if (t.includes('run')) return 'run';
  if (t.includes('cycl') || t.includes('bik')) return 'ride';
  if (t.includes('swim')) return 'swim';
  if (t.includes('strength') || t.includes('functional')) return 'strength';
  return 'other';
}

export function parseApplePush(body: unknown, athleteId: string): IncomingWorkout[] {
  if (!body || typeof body !== 'object') throw new Error('Apple payload must be an object');
  const workouts = (body as { workouts?: unknown }).workouts;
  if (!Array.isArray(workouts)) return [];
  const out: IncomingWorkout[] = [];
  for (const w of workouts as AppleWorkoutPayload[]) {
    if (!w || typeof w.uuid !== 'string') continue;
    const start = Date.parse(w.start);
    const end = Date.parse(w.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    out.push({
      provider: 'apple',
      athleteId,
      externalId: w.uuid,
      sport: appleSport(w.activityType ?? ''),
      startTime: new Date(start).toISOString(),
      durationSec: w.durationSec ?? Math.round((end - start) / 1000),
      distanceM: w.distanceM,
      avgHr: w.avgHr,
      maxHr: w.maxHr,
      calories: w.energyKcal,
      elevationGainM: w.elevationGainM,
    });
  }
  return out;
}
