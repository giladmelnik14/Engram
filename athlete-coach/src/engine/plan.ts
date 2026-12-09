// Training plan generator: periodized weeks from today to race day.
//
// Phases run base → build → peak → taper. Volume grows about 7% a week and
// every fourth week is a lighter recovery week. The long run sits on Sunday,
// quality sessions on Tuesday and Thursday, and easy running fills the rest.

import { randomUUID } from 'node:crypto';
import type { Goal, PlannedSession, Phase, PlanWeek, RaceDistance, SessionType, TrainingPlan } from '../types.ts';
import { addDays, daysBetween, mondayOf } from './dates.ts';

const PEAK_WEEKLY_MIN: Record<RaceDistance, number> = { '5k': 240, '10k': 300, half: 360, marathon: 480 };
const LONG_RUN_CAP_MIN: Record<RaceDistance, number> = { '5k': 75, '10k': 90, half: 120, marathon: 165 };
const TAPER_WEEKS: Record<RaceDistance, number> = { '5k': 1, '10k': 1, half: 2, marathon: 3 };

export const TARGET_RPE: Record<SessionType, number> = {
  rest: 0,
  recovery: 2,
  easy: 3,
  cross: 3,
  long: 4,
  tempo: 6,
  intervals: 8,
  race: 9,
};

/** Training days (0 = Monday) for each days-per-week choice. */
const DAY_LAYOUT: Record<number, number[]> = {
  3: [1, 3, 6],
  4: [1, 3, 5, 6],
  5: [1, 2, 3, 5, 6],
  6: [1, 2, 3, 4, 5, 6],
  7: [0, 1, 2, 3, 4, 5, 6],
};

export function generatePlan(athleteId: string, goal: Goal, today: string): TrainingPlan {
  const days = Math.min(7, Math.max(3, Math.round(goal.daysPerWeek)));
  const firstMonday = mondayOf(today);
  const raceMonday = mondayOf(goal.raceDate);
  const totalWeeks = daysBetween(firstMonday, raceMonday) / 7 + 1;
  if (totalWeeks < 1) throw new Error('Race date must be in the future');
  if (totalWeeks > 52) throw new Error('Race date must be within a year');

  const taper = Math.min(TAPER_WEEKS[goal.race], Math.max(1, totalWeeks - 1));
  const remaining = totalWeeks - taper;
  const peak = remaining >= 6 ? 2 : remaining >= 3 ? 1 : 0;
  const build = Math.round((remaining - peak) * 0.45);
  const base = remaining - peak - build;

  const peakVolume = Math.max(PEAK_WEEKLY_MIN[goal.race], goal.currentWeeklyMin);
  let volume = Math.max(60, goal.currentWeeklyMin);
  let lastFullVolume = volume;

  const weeks: PlanWeek[] = [];
  for (let i = 0; i < totalWeeks; i++) {
    const phase: Phase = i < base ? 'base' : i < base + build ? 'build' : i < base + build + peak ? 'peak' : 'taper';
    const recovery = phase !== 'taper' && i > 0 && (i + 1) % 4 === 0;
    let weekVolume: number;
    if (phase === 'taper') {
      const taperIndex = i - (totalWeeks - taper); // 0-based within taper
      const factors = taper === 1 ? [0.5] : taper === 2 ? [0.7, 0.45] : [0.8, 0.6, 0.4];
      weekVolume = lastFullVolume * factors[taperIndex];
    } else if (recovery) {
      weekVolume = lastFullVolume * 0.75;
    } else {
      if (i > 0) volume = Math.min(peakVolume, lastFullVolume * 1.07);
      weekVolume = volume;
      lastFullVolume = volume;
    }
    const startDate = addDays(firstMonday, i * 7);
    weeks.push({
      index: i,
      startDate,
      phase,
      recovery,
      sessions: buildWeek(startDate, phase, recovery, weekVolume, days, goal),
    });
  }

  // Sessions before today are history, not plan.
  for (const w of weeks) w.sessions = w.sessions.filter((s) => s.date >= today);

  return {
    id: randomUUID(),
    athleteId,
    goal,
    createdAt: new Date().toISOString(),
    version: 1,
    weeks,
  };
}

function buildWeek(
  monday: string,
  phase: Phase,
  recovery: boolean,
  volumeMin: number,
  days: number,
  goal: Goal,
): PlannedSession[] {
  const layout = DAY_LAYOUT[days];
  const raceThisWeek = mondayOf(goal.raceDate) === monday;

  // How many quality sessions this week.
  let quality: SessionType[] = [];
  if (phase === 'build') quality = days >= 5 ? ['tempo', 'intervals'] : ['tempo'];
  if (phase === 'peak') quality = days >= 4 ? ['intervals', 'tempo'] : ['intervals'];
  if (phase === 'taper') quality = ['tempo'];
  if (recovery) quality = quality.slice(0, 1);

  const longMin = round5(Math.min(LONG_RUN_CAP_MIN[goal.race], volumeMin * (days <= 3 ? 0.38 : 0.3)));
  const others = layout.length - 1;
  const otherMin = round5(Math.max(20, (volumeMin - longMin) / Math.max(1, others)));

  const sessions: PlannedSession[] = [];
  const qualityDays: number[] = layout.filter((d) => d === 1 || d === 3); // Tuesday, Thursday
  for (const dayIdx of layout) {
    const date = addDays(monday, dayIdx);
    let type: SessionType;
    let duration = otherMin;
    if (dayIdx === 6) {
      type = 'long';
      duration = longMin;
    } else {
      const qi = qualityDays.indexOf(dayIdx);
      type = qi >= 0 && qi < quality.length ? quality[qi] : 'easy';
    }
    sessions.push(session(date, type, duration, phase));
  }

  if (raceThisWeek) {
    // Race week: keep things short before the race, nothing after it.
    const kept = sessions
      .filter((s) => s.date < goal.raceDate && daysBetween(s.date, goal.raceDate) >= 2)
      .map((s) => (s.type === 'long' || s.type === 'intervals' ? session(s.date, 'easy', Math.min(30, s.durationMin), phase) : s));
    const shakeout = addDays(goal.raceDate, -1);
    kept.push(session(shakeout, 'easy', 20, phase, 'Shakeout: 20 min very easy with 4 × 20 s strides'));
    kept.push(session(goal.raceDate, 'race', 0, phase, `Race day — ${raceLabel(goal.race)}`));
    return kept.sort((a, b) => a.date.localeCompare(b.date));
  }
  return sessions;
}

function session(date: string, type: SessionType, durationMin: number, phase: Phase, description?: string): PlannedSession {
  return {
    id: randomUUID(),
    date,
    type,
    sport: type === 'cross' ? 'ride' : 'run',
    durationMin,
    targetRpe: type === 'long' && phase === 'peak' ? 5 : TARGET_RPE[type],
    description: description ?? describe(type, durationMin, phase),
    status: 'planned',
  };
}

export function describe(type: SessionType, min: number, phase?: Phase): string {
  switch (type) {
    case 'easy':
      return phase === 'base' && min >= 40
        ? `${min} min easy, conversational pace, finish with 4 × 20 s strides`
        : `${min} min easy, conversational pace`;
    case 'recovery':
      return `${min} min very easy recovery jog`;
    case 'long':
      return phase === 'peak' ? `${min} min long run, last 20 min at goal pace` : `${min} min long run, steady and relaxed`;
    case 'tempo': {
      const block = Math.max(10, round5(min * 0.45));
      return `${min} min with ${block} min at comfortably-hard tempo`;
    }
    case 'intervals': {
      const reps = Math.max(4, Math.min(8, Math.round(min / 8)));
      return `${min} min with ${reps} × 3 min hard, 2 min jog recoveries`;
    }
    case 'cross':
      return `${min} min easy cross-training (bike, elliptical or pool)`;
    case 'rest':
      return 'Rest day';
    case 'race':
      return 'Race day';
  }
}

function raceLabel(r: RaceDistance): string {
  return { '5k': '5K', '10k': '10K', half: 'half marathon', marathon: 'marathon' }[r];
}

export function round5(n: number): number {
  return Math.max(5, Math.round(n / 5) * 5);
}

/** All sessions in date order. */
export function allSessions(plan: TrainingPlan): PlannedSession[] {
  return plan.weeks.flatMap((w) => w.sessions).sort((a, b) => a.date.localeCompare(b.date));
}
