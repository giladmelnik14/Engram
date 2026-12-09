// Strava activities (GET /api/v3/activities/{id}) → normalized workouts.
// Strava is also a common aggregator: Garmin, Apple Watch, COROS, Polar and
// Wahoo users can all sync to it, so one integration covers many devices.

import type { Sport } from '../types.ts';
import type { IncomingWorkout } from './incoming.ts';

export interface StravaActivity {
  id: number;
  sport_type?: string;
  type?: string; // deprecated, older field
  start_date: string; // UTC ISO
  elapsed_time: number;
  moving_time?: number;
  distance?: number;
  average_heartrate?: number;
  max_heartrate?: number;
  total_elevation_gain?: number;
  calories?: number;
  manual?: boolean;
  /** Detailed activities only. */
  device_name?: string;
}

export function stravaSport(sportType: string): Sport {
  const t = sportType.toLowerCase();
  if (t.includes('run')) return 'run';
  if (t.includes('ride') || t.includes('cycl') || t === 'velomobile' || t === 'handcycle') return 'ride';
  if (t.includes('swim')) return 'swim';
  if (t.includes('weight') || t === 'crossfit' || t.includes('strength')) return 'strength';
  return 'other';
}

export function parseStravaActivity(a: StravaActivity, athleteId: string): IncomingWorkout | undefined {
  if (!a || typeof a.id !== 'number' || !a.start_date || !Number.isFinite(Date.parse(a.start_date))) return undefined;
  const durationSec = a.moving_time || a.elapsed_time;
  if (!durationSec) return undefined;
  return {
    provider: 'strava',
    athleteId,
    externalId: String(a.id),
    sport: stravaSport(a.sport_type ?? a.type ?? ''),
    startTime: new Date(a.start_date).toISOString(),
    durationSec,
    distanceM: a.distance,
    avgHr: a.average_heartrate ? Math.round(a.average_heartrate) : undefined,
    maxHr: a.max_heartrate ? Math.round(a.max_heartrate) : undefined,
    elevationGainM: a.total_elevation_gain,
    calories: a.calories,
    deviceName: typeof a.device_name === 'string' && a.device_name ? a.device_name.slice(0, 80) : undefined,
  };
}
