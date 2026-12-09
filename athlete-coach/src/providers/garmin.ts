// Garmin Connect Developer Program — Activity API, push mode.
//
// When a user's watch syncs a finished activity, Garmin POSTs a batch of
// activity summaries to our registered endpoint:
//
//   { "activities": [ { "userId": "...", "summaryId": "...", "activityType": "RUNNING",
//       "startTimeInSeconds": 1733731200, "durationInSeconds": 2710, ... } ] }
//
// Garmin expects a fast 200 and retries on failure, so ingestion must be
// idempotent (we dedupe on summaryId). "Ping" mode, where Garmin sends a
// callbackURL to fetch instead, is not handled here.

import type { Sport } from '../types.ts';
import type { IncomingWorkout } from './incoming.ts';

export interface GarminActivitySummary {
  userId: string;
  summaryId: string;
  activityId?: number;
  activityType: string;
  activityName?: string;
  startTimeInSeconds: number;
  durationInSeconds: number;
  distanceInMeters?: number;
  averageHeartRateInBeatsPerMinute?: number;
  maxHeartRateInBeatsPerMinute?: number;
  activeKilocalories?: number;
  totalElevationGainInMeters?: number;
  deviceName?: string;
}

const SPORTS: Array<[RegExp, Sport]> = [
  [/RUNNING|^RUN/, 'run'],
  [/CYCLING|BIKING|RIDE/, 'ride'],
  [/SWIM/, 'swim'],
  [/STRENGTH|WEIGHT/, 'strength'],
];

export function garminSport(activityType: string): Sport {
  const t = activityType.toUpperCase();
  for (const [re, sport] of SPORTS) if (re.test(t)) return sport;
  return 'other';
}

export function parseGarminPush(body: unknown): IncomingWorkout[] {
  if (!body || typeof body !== 'object') throw new Error('Garmin payload must be an object');
  const activities = (body as { activities?: unknown }).activities;
  if (!Array.isArray(activities)) return [];
  const out: IncomingWorkout[] = [];
  for (const raw of activities as GarminActivitySummary[]) {
    if (!raw || typeof raw.summaryId !== 'string' || typeof raw.userId !== 'string') continue;
    if (!Number.isFinite(raw.startTimeInSeconds) || !Number.isFinite(raw.durationInSeconds)) continue;
    out.push({
      provider: 'garmin',
      providerUserId: raw.userId,
      externalId: raw.summaryId,
      sport: garminSport(raw.activityType ?? ''),
      startTime: new Date(raw.startTimeInSeconds * 1000).toISOString(),
      durationSec: raw.durationInSeconds,
      distanceM: raw.distanceInMeters,
      avgHr: raw.averageHeartRateInBeatsPerMinute,
      maxHr: raw.maxHeartRateInBeatsPerMinute,
      calories: raw.activeKilocalories,
      deviceName: typeof raw.deviceName === 'string' && raw.deviceName ? raw.deviceName.slice(0, 80) : undefined,
      elevationGainM: raw.totalElevationGainInMeters,
    });
  }
  return out;
}
