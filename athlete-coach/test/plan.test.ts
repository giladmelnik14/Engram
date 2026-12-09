import assert from 'node:assert/strict';
import { test } from 'node:test';
import { weekdayIndex } from '../src/engine/dates.ts';
import { allSessions, generatePlan } from '../src/engine/plan.ts';

test('plan runs from this week to race day with the race on the race date', () => {
  const plan = generatePlan('a1', { race: 'half', raceDate: '2027-03-21', daysPerWeek: 5, currentWeeklyMin: 180 }, '2026-12-09');
  const sessions = allSessions(plan);
  assert.equal(plan.weeks[0].startDate, '2026-12-07');
  assert.ok(sessions.every((s) => s.date >= '2026-12-09'), 'no sessions in the past');
  const last = sessions.at(-1)!;
  assert.equal(last.type, 'race');
  assert.equal(last.date, '2027-03-21');
  assert.deepEqual([...new Set(plan.weeks.map((w) => w.phase))], ['base', 'build', 'peak', 'taper']);
});

test('weekly volume grows gradually and recovery weeks are lighter', () => {
  const plan = generatePlan('a1', { race: 'marathon', raceDate: '2027-05-02', daysPerWeek: 5, currentWeeklyMin: 200 }, '2026-12-07');
  const volume = plan.weeks.map((w) => w.sessions.reduce((n, s) => n + s.durationMin, 0));
  for (let i = 1; i < plan.weeks.length; i++) {
    const w = plan.weeks[i];
    if (w.phase === 'taper' || w.recovery || plan.weeks[i - 1].recovery) continue;
    assert.ok(volume[i] <= volume[i - 1] * 1.15 + 10, `week ${i} jumps from ${volume[i - 1]} to ${volume[i]}`);
  }
  const rec = plan.weeks.findIndex((w) => w.recovery);
  assert.ok(rec > 0 && volume[rec] < volume[rec - 1], 'recovery week is lighter');
});

test('respects days per week and puts the long run on Sunday', () => {
  for (const days of [3, 4, 5, 6, 7]) {
    const plan = generatePlan('a1', { race: '10k', raceDate: '2027-04-18', daysPerWeek: days, currentWeeklyMin: 150 }, '2026-12-07');
    const week = plan.weeks[2];
    assert.equal(week.sessions.length, days);
    const long = week.sessions.find((s) => s.type === 'long')!;
    assert.equal(weekdayIndex(long.date), 6);
  }
});

test('rejects past or far-future race dates', () => {
  assert.throws(() => generatePlan('a1', { race: '5k', raceDate: '2026-11-01', daysPerWeek: 4, currentWeeklyMin: 100 }, '2026-12-09'));
  assert.throws(() => generatePlan('a1', { race: '5k', raceDate: '2028-06-01', daysPerWeek: 4, currentWeeklyMin: 100 }, '2026-12-09'));
});
