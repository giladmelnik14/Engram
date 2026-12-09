import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allSessions } from '../src/engine/plan.ts';
import { parseGarminPush } from '../src/providers/garmin.ts';
import { ConflictError } from '../src/services/coach.ts';
import type { AppEvent } from '../src/events.ts';
import type { TrainingPlan } from '../src/types.ts';
import { garminRun, goodAnswers, halfGoal, setup } from './helpers.ts';

const session = (plan: TrainingPlan, date: string) =>
  allSessions(plan).find((s) => s.date === date)!;

test('a finished workout is matched to the plan and opens a check-in', () => {
  const { coach, athlete, bus } = setup();
  const events: AppEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const plan = coach.createPlan(athlete.id, halfGoal);

  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 })));
  assert.ok(r.checkIn);
  assert.equal(r.duplicate, false);
  const today = session(plan, '2026-12-09');
  assert.equal(today.status, 'completed');
  assert.equal(r.workout.plannedSessionId, today.id);
  assert.ok(r.checkIn.questions.some((q) => q.id === 'completion'));
  assert.ok(events.some((e) => e.type === 'workout.finished' && e.checkInId === r.checkIn!.id));
  assert.equal(coach.pendingCheckIns(athlete.id).length, 1);
});

test('duplicate pushes and unknown users do not create check-ins', () => {
  const { coach } = setup();
  const push = parseGarminPush(garminRun({ id: 'dup', start: '2026-12-09T06:30:00Z', minutes: 30 }));
  coach.ingest(push);
  const [again] = coach.ingest(push);
  assert.equal(again.duplicate, true);
  assert.equal(coach.store.data.checkins.length, 1);
  assert.deepEqual(coach.ingest(parseGarminPush(garminRun({ id: 'x', start: '2026-12-09T06:30:00Z', minutes: 30, userId: 'stranger' }))), []);
});

test('an easy session that felt easy keeps the plan unchanged', () => {
  const { coach, athlete } = setup();
  const plan = coach.createPlan(athlete.id, halfGoal);
  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 })));
  const done = coach.submitCheckIn(r.checkIn!.id, goodAnswers);
  assert.equal(done.status, 'completed');
  assert.deepEqual(done.result!.adjustments, []);
  assert.equal(plan.version, 1);
  assert.ok(done.result!.recommendations.some((x) => x.category === 'hydration'));
  assert.throws(() => coach.submitCheckIn(r.checkIn!.id, goodAnswers), ConflictError);
});

test('significant pain replaces the next days with rest and cross-training', () => {
  const { coach, athlete } = setup();
  const plan = coach.createPlan(athlete.id, halfGoal);
  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 })));
  const done = coach.submitCheckIn(r.checkIn!.id, {
    ...goodAnswers,
    rpe: 5,
    pain: true,
    pain_location: 'shin',
    pain_severity: 6,
    pain_gait: true,
  });
  const res = done.result!;
  assert.ok(res.flags.includes('pain_significant'));
  assert.equal(session(plan, '2026-12-10').type, 'rest');
  assert.equal(session(plan, '2026-12-12').type, 'easy', 'Saturday is outside the 2-day window');
  assert.equal(session(plan, '2026-12-13').type, 'easy', 'Sunday long run downgraded');
  assert.equal(res.recommendations[0].category, 'injury');
  assert.match(res.recommendations[0].title, /shin/);
  assert.equal(plan.version, 2);
});

test('a session much harder than planned softens the next quality session', () => {
  const { coach, athlete } = setup();
  const plan = coach.createPlan(athlete.id, halfGoal);
  const tomorrow = session(plan, '2026-12-10');
  Object.assign(tomorrow, { type: 'intervals', targetRpe: 8, durationMin: 50 });
  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 })));
  const res = coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 7 }).result!;
  assert.ok(res.flags.includes('harder_than_planned'));
  assert.equal(tomorrow.type, 'tempo');
  assert.equal(res.adjustments[0].kind, 'downgrade');
});

test('heat explains a hard easy run instead of counting against fitness', () => {
  const { coach, athlete } = setup();
  coach.createPlan(athlete.id, halfGoal);
  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40, avgHr: 170 })));
  assert.ok(r.checkIn!.questions.some((q) => q.id === 'conditions'));
  const res = coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 6, conditions: 'hot' }).result!;
  assert.ok(res.flags.includes('heat_or_terrain'));
  assert.ok(!res.flags.includes('harder_than_planned'));
  assert.equal(res.recommendations.find((x) => x.category === 'hydration')!.priority, 'high');
});

test('low readiness moves tomorrow\'s hard session later in the week', () => {
  const { coach, athlete } = setup();
  const plan = coach.createPlan(athlete.id, halfGoal);
  const tomorrow = session(plan, '2026-12-10');
  Object.assign(tomorrow, { type: 'tempo', targetRpe: 6 });
  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 's1', start: '2026-12-09T06:30:00Z', minutes: 40 })));
  const res = coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, sleep: 1, energy: 1, legs: 5 }).result!;
  assert.ok(res.flags.includes('low_readiness'));
  const moved = res.adjustments.find((a) => a.sessionId === tomorrow.id)!;
  assert.equal(moved.kind, 'reschedule');
  assert.equal(moved.newDate, '2026-12-12');
  assert.equal(tomorrow.date, '2026-12-12');
  const week = plan.weeks.find((w) => w.startDate === '2026-12-07')!;
  assert.deepEqual(week.sessions.map((s) => s.date), [...week.sessions.map((s) => s.date)].sort());
});

test('a load spike over steady history trims the coming week', () => {
  const t = setup(new Date('2026-12-09T18:00:00Z'));
  const { coach, athlete } = t;
  // Four weeks of light running, then a huge week.
  for (let d = 28; d >= 8; d -= 2) {
    const start = new Date(Date.parse('2026-12-09T06:00:00Z') - d * 86_400_000).toISOString();
    coach.ingest(parseGarminPush(garminRun({ id: `old-${d}`, start, minutes: 30, avgHr: 125 })));
  }
  for (const c of coach.store.data.checkins) c.status = 'expired';
  const plan = coach.createPlan(athlete.id, halfGoal);
  for (let d = 6; d >= 1; d--) {
    const start = new Date(Date.parse('2026-12-09T06:00:00Z') - d * 86_400_000).toISOString();
    coach.ingest(parseGarminPush(garminRun({ id: `big-${d}`, start, minutes: 90, avgHr: 165 })));
  }
  const [r] = coach.ingest(parseGarminPush(garminRun({ id: 'today', start: '2026-12-09T06:30:00Z', minutes: 60, avgHr: 160 })));
  const before = session(plan, '2026-12-13').durationMin;
  const res = coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 7, conditions: 'normal' }).result!;
  assert.ok(res.load.acwr! > 1.5, `acwr ${res.load.acwr}`);
  assert.ok(res.flags.includes('load_spike'));
  assert.ok(session(plan, '2026-12-13').durationMin < before);
  assert.ok(res.recommendations.some((x) => x.title === 'Back off this week'));
});

test('consistently easier than planned progresses the long run', () => {
  const t = setup(new Date('2026-12-09T18:00:00Z'));
  const { coach, athlete } = t;
  const plan = coach.createPlan(athlete.id, halfGoal);
  const long = session(plan, '2026-12-13');
  const before = long.durationMin;
  // Wednesday easy, Thursday easy, then Saturday easy — each felt like RPE 2 against a target of 3.
  const days = ['2026-12-09', '2026-12-10', '2026-12-12'];
  let last;
  for (const [i, day] of days.entries()) {
    t.setNow(new Date(`${day}T18:00:00Z`));
    const minutes = session(plan, day).durationMin;
    const [r] = coach.ingest(parseGarminPush(garminRun({ id: `e${i}`, start: `${day}T06:30:00Z`, minutes, avgHr: 128 })));
    last = coach.submitCheckIn(r.checkIn!.id, { ...goodAnswers, rpe: 2, sleep: 5, energy: 5, legs: 1 }).result!;
  }
  assert.ok(last!.flags.includes('ready_to_progress'), last!.flags.join());
  assert.ok(long.durationMin > before && long.durationMin <= before + 15);
});

test('earlier sessions without a workout are marked missed', () => {
  const t = setup(new Date('2026-12-09T08:00:00Z'));
  const plan = t.coach.createPlan(t.athlete.id, halfGoal);
  t.setNow(new Date('2026-12-12T18:00:00Z'));
  t.coach.ingest(parseGarminPush(garminRun({ id: 'sat', start: '2026-12-12T07:00:00Z', minutes: 40 })));
  assert.equal(session(plan, '2026-12-09').status, 'missed');
  assert.equal(session(plan, '2026-12-10').status, 'missed');
  assert.equal(session(plan, '2026-12-12').status, 'completed');
});
