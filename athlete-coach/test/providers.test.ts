import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appleSport, parseApplePush } from '../src/providers/apple.ts';
import { garminSport, parseGarminPush } from '../src/providers/garmin.ts';

test('Garmin push summaries normalize to workouts', () => {
  const [w] = parseGarminPush({
    activities: [
      {
        userId: 'u1',
        summaryId: 's1',
        activityType: 'TRAIL_RUNNING',
        startTimeInSeconds: 1765260000,
        durationInSeconds: 3600,
        distanceInMeters: 10000,
        averageHeartRateInBeatsPerMinute: 150,
      },
    ],
  });
  assert.equal(w.provider, 'garmin');
  assert.equal(w.providerUserId, 'u1');
  assert.equal(w.sport, 'run');
  assert.equal(w.startTime, new Date(1765260000 * 1000).toISOString());
  assert.equal(w.avgHr, 150);
});

test('Garmin parser skips malformed entries and maps sports', () => {
  assert.deepEqual(parseGarminPush({ activities: [{ userId: 'u' }] }), []);
  assert.deepEqual(parseGarminPush({}), []);
  assert.equal(garminSport('ROAD_BIKING'), 'ride');
  assert.equal(garminSport('LAP_SWIMMING'), 'swim');
  assert.equal(garminSport('YOGA'), 'other');
});

test('Apple workouts derive duration and sport', () => {
  const [w] = parseApplePush(
    { workouts: [{ uuid: 'x', activityType: 'running', start: '2026-12-09T06:00:00Z', end: '2026-12-09T06:45:00Z', avgHr: 140 }] },
    'athlete-1',
  );
  assert.equal(w.athleteId, 'athlete-1');
  assert.equal(w.durationSec, 2700);
  assert.equal(w.sport, 'run');
  assert.equal(appleSport('traditionalStrengthTraining'), 'strength');
  assert.deepEqual(parseApplePush({ workouts: [{ uuid: 'y', activityType: 'running', start: 'x', end: 'y' }] }, 'a'), []);
});
