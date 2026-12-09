import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppEvent } from '../src/events.ts';
import { parseGarminPush } from '../src/providers/garmin.ts';
import { ConflictError } from '../src/services/coach.ts';
import { garminRun, goodAnswers, halfGoal, setup } from './helpers.ts';

const push = (opts: Parameters<typeof garminRun>[0]) => parseGarminPush(garminRun(opts));

test('a finished workout is matched to the plan and opens a check-in', async () => {
  const t = await setup();
  const events: AppEvent[] = [];
  t.bus.subscribe((e) => events.push(e));
  await t.coach.createPlan(t.athlete.id, halfGoal);

  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  assert.ok(r.checkIn);
  const today = await t.session('2026-12-09');
  assert.equal(today.status, 'completed');
  assert.equal(r.workout.plannedSessionId, today.id);
  assert.ok(r.checkIn.questions.some((q) => q.id === 'completion'));
  assert.ok(events.some((e) => e.type === 'workout.finished' && e.checkInId === r.checkIn!.id));
  assert.equal((await t.coach.pendingCheckIns(t.athlete.id)).length, 1);
});

test('duplicate pushes and unknown users do not create check-ins', async () => {
  const t = await setup();
  const p = push({ id: 'dup', start: '2026-12-09T06:30:00Z', minutes: 30 });
  await t.coach.ingest(p);
  const [again] = await t.coach.ingest(p);
  assert.equal(again.duplicate, true);
  assert.equal((await t.repo.checkins(t.athlete.id)).length, 1);
  assert.deepEqual(await t.coach.ingest(push({ id: 'x', start: '2026-12-09T06:30:00Z', minutes: 30, userId: 'stranger' })), []);
});

test('the same run arriving from Garmin and Strava opens one check-in', async () => {
  const t = await setup();
  const [g] = await t.coach.ingest(push({ id: 'g1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  const [s] = await t.coach.ingest([
    { provider: 'strava', athleteId: t.athlete.id, externalId: '999', sport: 'run', startTime: '2026-12-09T06:30:40.000Z', durationSec: 40 * 60 - 30 },
  ]);
  assert.equal(s.duplicate, true);
  assert.equal(s.workout.id, g.workout.id);
  assert.equal((await t.repo.checkins(t.athlete.id)).length, 1);
  // A different session later that day is not a duplicate.
  const [other] = await t.coach.ingest([
    { provider: 'strava', athleteId: t.athlete.id, externalId: '1000', sport: 'run', startTime: '2026-12-09T17:00:00.000Z', durationSec: 20 * 60 },
  ]);
  assert.equal(other.duplicate, false);
});

test('workouts are matched to the plan in the athlete\'s time zone', async () => {
  // 23:30 in Los Angeles on Dec 9 is already Dec 10 in UTC.
  const t = await setup(new Date('2026-12-09T20:00:00Z'), 'America/Los_Angeles'); // noon Dec 9 in LA
  await t.coach.createPlan(t.athlete.id, halfGoal);
  t.setNow(new Date('2026-12-10T08:30:00Z'));
  const [r] = await t.coach.ingest(push({ id: 'late', start: '2026-12-10T07:30:00Z', minutes: 30 }));
  assert.equal(r.workout.plannedSessionId, (await t.session('2026-12-09')).id);
  assert.equal((await t.session('2026-12-10')).status, 'planned');
});

test('an easy session that felt easy keeps the plan unchanged', async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  const done = await t.coach.submitCheckIn(r.checkIn!.id, goodAnswers);
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.result!.adjustments, []);
  assert.equal((await t.plan()).version, 1);
  assert.ok(done.result!.recommendations.some((x) => x.category === 'hydration'));
  await assert.rejects(t.coach.submitCheckIn(r.checkIn!.id, goodAnswers), ConflictError);
});

test('concurrent submissions of one check-in apply once', async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  const painful = { ...goodAnswers, pain: true, pain_location: 'knee', pain_severity: 8, pain_gait: true };
  const results = await Promise.allSettled([t.coach.submitCheckIn(r.checkIn!.id, painful), t.coach.submitCheckIn(r.checkIn!.id, painful)]);
  assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1);
  assert.equal((await t.plan()).version, 2);
});

test('significant pain replaces the next days with rest and cross-training', async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  const res = (await t.coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 5, pain: true, pain_location: 'shin', pain_severity: 6, pain_gait: true })).result!;
  assert.ok(res.flags.includes('pain_significant'));
  assert.equal((await t.session('2026-12-10')).type, 'rest');
  assert.equal((await t.session('2026-12-12')).type, 'easy');
  assert.equal((await t.session('2026-12-13')).type, 'easy', 'Sunday long run downgraded');
  assert.equal(res.recommendations[0].category, 'injury');
  assert.match(res.recommendations[0].title, /shin/);
  assert.equal((await t.plan()).version, 2);
});

test('a session much harder than planned softens the next quality session', async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  await t.editSession('2026-12-10', { type: 'intervals', targetRpe: 8, durationMin: 50 });
  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  const res = (await t.coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 7 })).result!;
  assert.ok(res.flags.includes('harder_than_planned'));
  assert.equal((await t.session('2026-12-10')).type, 'tempo');
  assert.equal(res.adjustments[0].kind, 'downgrade');
});

test('heat explains a hard easy run instead of counting against fitness', async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40, avgHr: 170 }));
  assert.ok(r.checkIn!.questions.some((q) => q.id === 'conditions'));
  const res = (await t.coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 6, conditions: 'hot' })).result!;
  assert.ok(res.flags.includes('heat_or_terrain'));
  assert.ok(!res.flags.includes('harder_than_planned'));
  assert.equal(res.recommendations.find((x) => x.category === 'hydration')!.priority, 'high');
});

test("low readiness moves tomorrow's hard session later in the week", async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  await t.editSession('2026-12-10', { type: 'tempo', targetRpe: 6 });
  const tomorrowId = (await t.session('2026-12-10')).id;
  const [r] = await t.coach.ingest(push({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 }));
  const res = (await t.coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, sleep: 1, energy: 1, legs: 5 })).result!;
  assert.ok(res.flags.includes('low_readiness'));
  const moved = res.adjustments.find((a) => a.sessionId === tomorrowId)!;
  assert.equal(moved.kind, 'reschedule');
  assert.equal(moved.newDate, '2026-12-12');
  assert.equal((await t.session('2026-12-12')).id, tomorrowId);
  const week = (await t.plan()).weeks.find((w) => w.startDate === '2026-12-07')!;
  assert.deepEqual(week.sessions.map((s) => s.date), [...week.sessions.map((s) => s.date)].sort());
});

test('a load spike over steady history trims the coming week', async () => {
  const t = await setup();
  for (let d = 28; d >= 8; d -= 2) {
    const start = new Date(Date.parse('2026-12-09T06:00:00Z') - d * 86_400_000).toISOString();
    await t.coach.ingest(push({ id: `old-${d}`, start, minutes: 30, avgHr: 125 }));
  }
  await t.coach.createPlan(t.athlete.id, halfGoal);
  for (let d = 6; d >= 1; d--) {
    const start = new Date(Date.parse('2026-12-09T06:00:00Z') - d * 86_400_000).toISOString();
    await t.coach.ingest(push({ id: `big-${d}`, start, minutes: 90, avgHr: 165 }));
  }
  const [r] = await t.coach.ingest(push({ id: 'today', start: '2026-12-09T06:30:00Z', minutes: 60, avgHr: 160 }));
  const before = (await t.session('2026-12-13')).durationMin;
  const res = (await t.coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 7, conditions: 'normal' })).result!;
  assert.ok(res.load.acwr! > 1.5, `acwr ${res.load.acwr}`);
  assert.ok(res.flags.includes('load_spike'));
  assert.ok((await t.session('2026-12-13')).durationMin < before);
  assert.ok(res.recommendations.some((x) => x.title === 'Back off this week'));
});

test('consistently easier than planned progresses the long run', async () => {
  const t = await setup();
  await t.coach.createPlan(t.athlete.id, halfGoal);
  const before = (await t.session('2026-12-13')).durationMin;
  let last;
  for (const [i, day] of ['2026-12-09', '2026-12-10', '2026-12-12'].entries()) {
    t.setNow(new Date(`${day}T18:00:00Z`));
    const minutes = (await t.session(day)).durationMin;
    const [r] = await t.coach.ingest(push({ id: `e${i}`, start: `${day}T06:30:00Z`, minutes, avgHr: 128 }));
    last = (await t.coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 2, sleep: 5, energy: 5, legs: 1 })).result!;
  }
  assert.ok(last!.flags.includes('ready_to_progress'), last!.flags.join());
  const after = (await t.session('2026-12-13')).durationMin;
  assert.ok(after > before && after <= before + 15);
});

test('earlier sessions without a workout are marked missed', async () => {
  const t = await setup(new Date('2026-12-09T08:00:00Z'));
  await t.coach.createPlan(t.athlete.id, halfGoal);
  t.setNow(new Date('2026-12-12T18:00:00Z'));
  await t.coach.ingest(push({ id: 'sat', start: '2026-12-12T07:00:00Z', minutes: 40 }));
  assert.equal((await t.session('2026-12-09')).status, 'missed');
  assert.equal((await t.session('2026-12-10')).status, 'missed');
  assert.equal((await t.session('2026-12-12')).status, 'completed');
});

test('device pairing stores only a hash and rotates', async () => {
  const t = await setup();
  const first = await t.coach.pairDevice(t.athlete.id);
  assert.equal((await t.coach.athleteByDeviceToken(first))!.id, t.athlete.id);
  assert.ok(!JSON.stringify(await t.repo.athlete(t.athlete.id)).includes(first));
  const second = await t.coach.pairDevice(t.athlete.id);
  assert.equal(await t.coach.athleteByDeviceToken(first), undefined);
  assert.equal((await t.coach.athleteByDeviceToken(second))!.id, t.athlete.id);
});
