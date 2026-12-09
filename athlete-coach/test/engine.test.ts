import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateRpeFromHr, readiness } from '../src/engine/load.ts';
import { buildQuestions, validateAnswers, visibleQuestions } from '../src/engine/questions.ts';
import type { Athlete, PlannedSession, Workout } from '../src/types.ts';

const athlete: Athlete = { id: 'a', userId: 'u', name: 'A', timezone: 'UTC', maxHr: 190, links: {} };
const workout = (minutes: number, avgHr: number): Workout => ({
  id: 'w',
  athleteId: 'a',
  provider: 'simulator',
  externalId: 'x',
  sport: 'run',
  startTime: '2026-12-09T06:00:00Z',
  durationSec: minutes * 60,
  avgHr,
  receivedAt: '2026-12-09T07:00:00Z',
});
const easy: PlannedSession = { id: 's', date: '2026-12-09', type: 'easy', sport: 'run', durationMin: 40, targetRpe: 3, description: '40 min easy', status: 'planned' };

test('questions adapt: heat follow-up on high HR, fueling on long sessions', () => {
  const ids = (w: Workout) => buildQuestions(w, easy, athlete).map((q) => q.id);
  assert.ok(!ids(workout(40, 135)).includes('conditions'));
  assert.ok(ids(workout(40, 168)).includes('conditions'));
  assert.ok(!ids(workout(40, 135)).includes('fueled'));
  assert.ok(ids(workout(95, 135)).includes('fueled'));
});

test('pain follow-ups only appear and are only required when pain is reported', () => {
  const qs = buildQuestions(workout(40, 135), easy, athlete);
  assert.ok(!visibleQuestions(qs, { pain: false }).some((q) => q.id === 'pain_severity'));
  assert.ok(visibleQuestions(qs, { pain: true }).some((q) => q.id === 'pain_severity'));

  const base = { rpe: 3, completion: 'as_planned', legs: 2, sleep: 4, energy: 4 };
  assert.doesNotThrow(() => validateAnswers(qs, { ...base, pain: false }));
  assert.throws(() => validateAnswers(qs, { ...base, pain: true }), /pain_severity is required/);
  const ok = validateAnswers(qs, { ...base, pain: 'yes', pain_location: 'knee', pain_severity: '6', pain_gait: 'no', extra: 1 });
  assert.equal(ok.pain_severity, 6);
  assert.equal(ok.pain, true);
  assert.ok(!('extra' in ok));
  assert.throws(() => validateAnswers(qs, { ...base, pain: false, rpe: 11 }), /rpe/);
});

test('HR-based RPE estimate and readiness are monotonic', () => {
  assert.ok(estimateRpeFromHr(120, 190) < estimateRpeFromHr(170, 190));
  assert.equal(estimateRpeFromHr(undefined, 190), 4);
  const fresh = readiness({ sleep: 5, energy: 5, legs: 1 }, 1.0);
  const tired = readiness({ sleep: 1, energy: 2, legs: 5 }, 1.0);
  assert.ok(fresh > 90 && tired < 30);
  assert.ok(readiness({ sleep: 5, energy: 5, legs: 1 }, 1.8) < fresh, 'load spike lowers readiness');
});

test('summary never claims a plan change that did not happen', async () => {
  const { summarize } = await import('../src/engine/recommend.ts');
  const load = { sessionLoad: 100, acute7d: 100, chronic28d: 100, readiness: 30 };
  assert.doesNotMatch(summarize(['low_readiness'], load, []), /moves or softens/);
  assert.doesNotMatch(summarize(['overreaching'], load, []), /extra easy day/);
});
