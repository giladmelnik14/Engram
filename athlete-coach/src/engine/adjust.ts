// Plan adaptation. Turns a completed check-in into flags, then flags into
// concrete changes to the upcoming sessions. Rules run from most to least
// protective, and each session is changed at most once per check-in, so a
// pain flag is never undone by a later "ready to progress" rule.

import type {
  Adjustment,
  AdjustmentKind,
  Answers,
  CheckIn,
  Flag,
  LoadSnapshot,
  PlannedSession,
  SessionType,
  TrainingPlan,
} from '../types.ts';
import { addDays, daysBetween } from './dates.ts';
import { allSessions, describe, round5, TARGET_RPE } from './plan.ts';

const HARD: ReadonlySet<SessionType> = new Set(['tempo', 'intervals', 'long']);
const QUALITY: ReadonlySet<SessionType> = new Set(['tempo', 'intervals']);

export interface FlagInputs {
  planned?: PlannedSession;
  answers: Answers;
  load: LoadSnapshot;
  /** Earlier completed check-ins, newest first. */
  history: CheckIn[];
  /** Planned target RPE for earlier check-ins' sessions, by workout id. */
  historyTargets: Map<string, number>;
}

export function computeFlags({ planned, answers, load, history, historyTargets }: FlagInputs): Flag[] {
  const flags = new Set<Flag>();
  const rpe = answers.rpe as number;

  if (answers.pain === true) {
    const severity = typeof answers.pain_severity === 'number' ? answers.pain_severity : 5;
    flags.add(severity >= 5 || answers.pain_gait === true ? 'pain_significant' : 'pain_minor');
  }

  if (answers.conditions && answers.conditions !== 'normal') flags.add('heat_or_terrain');

  if (planned && planned.type !== 'race') {
    if (rpe >= planned.targetRpe + 2) flags.add('harder_than_planned');
    if (rpe <= planned.targetRpe - 1) flags.add('easier_than_planned');
  }
  if (answers.completion === 'cut_short') flags.add('cut_short');

  if (load.acwr !== undefined && load.acwr > 1.5) flags.add('load_spike');
  if (load.readiness < 45) flags.add('low_readiness');

  // Overreaching: effort keeps coming in above plan across recent sessions.
  const recentHard = history.slice(0, 3).filter((c) => {
    const target = historyTargets.get(c.workoutId);
    return target !== undefined && typeof c.answers?.rpe === 'number' && c.answers.rpe >= target + 2;
  }).length;
  if (flags.has('harder_than_planned') && recentHard >= 1 && (answers.energy as number) <= 2) flags.add('overreaching');
  if (recentHard >= 2 && flags.has('harder_than_planned')) flags.add('overreaching');

  // Progression: consistently easier than planned, fresh, and load is not spiking.
  const recentEasy = history.slice(0, 2).filter((c) => {
    const target = historyTargets.get(c.workoutId);
    return target !== undefined && typeof c.answers?.rpe === 'number' && c.answers.rpe <= target - 1;
  }).length;
  if (
    flags.has('easier_than_planned') &&
    recentEasy >= 2 &&
    load.readiness >= 70 &&
    (load.acwr === undefined || load.acwr < 1.3) &&
    !flags.has('pain_minor') &&
    !flags.has('pain_significant')
  ) {
    flags.add('ready_to_progress');
  }

  // A tough day in the heat or on hills is not a fitness signal.
  if (flags.has('heat_or_terrain')) flags.delete('harder_than_planned');

  return [...flags];
}

export interface AdjustInputs {
  plan: TrainingPlan;
  flags: Flag[];
  answers: Answers;
  /** Day of the workout; changes apply to sessions after it. */
  today: string;
}

/**
 * Apply rule-based changes to `plan` in place and return what changed.
 * The caller passes a copy if it needs the original.
 */
export function adjustPlan({ plan, flags, today }: AdjustInputs): Adjustment[] {
  const has = (f: Flag) => flags.includes(f);
  const upcoming = allSessions(plan).filter((s) => s.date > today && (s.status === 'planned' || s.status === 'modified') && s.type !== 'race');
  const within = (days: number) => upcoming.filter((s) => daysBetween(today, s.date) <= days);
  const touched = new Set<string>();
  const out: Adjustment[] = [];

  const change = (s: PlannedSession, kind: AdjustmentKind, type: SessionType, durationMin: number, reason: string) => {
    if (touched.has(s.id)) return;
    touched.add(s.id);
    const before = { type: s.type, durationMin: s.durationMin, targetRpe: s.targetRpe };
    s.type = type;
    s.durationMin = type === 'rest' ? 0 : round5(durationMin);
    s.targetRpe = TARGET_RPE[type];
    s.sport = type === 'cross' ? 'ride' : type === 'rest' ? s.sport : 'run';
    s.description = describe(type, s.durationMin);
    s.status = 'modified';
    s.note = reason;
    out.push({ sessionId: s.id, date: s.date, kind, before, after: { type: s.type, durationMin: s.durationMin, targetRpe: s.targetRpe }, reason });
  };

  // 1. Significant pain: stop running on it.
  if (has('pain_significant')) {
    const reason = 'You reported significant pain. Running on it risks turning a niggle into an injury.';
    const next = within(2);
    next.forEach((s, i) => change(s, i === 0 ? 'replace_with_rest' : 'replace_with_cross', i === 0 ? 'rest' : 'cross', Math.min(40, s.durationMin), reason));
    for (const s of within(7)) {
      if (HARD.has(s.type)) change(s, 'downgrade', 'easy', Math.min(40, s.durationMin * 0.7), `${reason} No hard running until it settles.`);
    }
  }

  // 2. Minor pain: take the edge off the next hard session.
  if (has('pain_minor')) {
    const next = within(3).find((s) => HARD.has(s.type));
    if (next) change(next, 'downgrade', 'easy', next.durationMin * 0.8, 'You mentioned some pain. Keeping the next few days easy lets it settle before it becomes a problem.');
  }

  // 3. Load spike: trim the coming week.
  if (has('load_spike')) {
    const reason = 'Your last 7 days were well above your usual load (acute:chronic ratio over 1.5), the zone where injury risk climbs.';
    const firstQuality = within(7).find((s) => QUALITY.has(s.type));
    if (firstQuality) change(firstQuality, 'downgrade', 'easy', firstQuality.durationMin * 0.8, reason);
    for (const s of within(7)) {
      if (s.type !== 'rest') change(s, 'reduce_volume', s.type, s.durationMin * 0.8, `${reason} Volume reduced by 20%.`);
    }
  }

  // 4. Low readiness or overreaching: don't do the hard session tomorrow.
  if (has('low_readiness') || has('overreaching')) {
    const reason = has('overreaching')
      ? 'Your effort has been above plan for several sessions in a row, a sign of accumulating fatigue.'
      : 'Your sleep, energy and soreness say you are not recovered yet.';
    const tomorrow = within(1).find((s) => QUALITY.has(s.type));
    if (tomorrow && !touched.has(tomorrow.id)) {
      // Prefer moving it two or three days later over dropping it.
      const swap = upcoming.find(
        (s) => (s.type === 'easy' || s.type === 'recovery') && !touched.has(s.id) && daysBetween(tomorrow.date, s.date) >= 2 && daysBetween(tomorrow.date, s.date) <= 3,
      );
      if (swap && !has('overreaching')) {
        const [a, b] = [tomorrow.date, swap.date];
        reschedule(tomorrow, b, reason, out, touched);
        reschedule(swap, a, reason, out, touched);
      } else {
        change(tomorrow, 'downgrade', 'easy', tomorrow.durationMin * 0.8, reason);
      }
    }
    if (has('overreaching')) {
      const nextQuality = within(7).find((s) => QUALITY.has(s.type) && !touched.has(s.id));
      if (nextQuality) change(nextQuality, 'downgrade', 'easy', nextQuality.durationMin, `${reason} One quality session becomes easy running this week.`);
    }
  }

  // 5. Harder than planned once: soften the next quality session if it is soon.
  if (has('harder_than_planned') && !has('overreaching')) {
    const next = within(2).find((s) => QUALITY.has(s.type));
    if (next) change(next, 'downgrade', next.type === 'intervals' ? 'tempo' : 'easy', next.durationMin, 'Today felt much harder than planned. A slightly gentler next session gives you room to absorb it.');
  }

  // 6. Ready to progress: extend the next long run a little.
  if (has('ready_to_progress')) {
    const long = within(7).find((s) => s.type === 'long');
    if (long) {
      const longer = Math.min(long.durationMin * 1.1, long.durationMin + 15);
      change(long, 'progress', 'long', longer, 'Your recent sessions have felt easier than planned and you are well recovered, so the next long run grows by about 10%.');
    }
  }

  if (out.length) plan.version += 1;
  return out;
}

function reschedule(s: PlannedSession, newDate: string, reason: string, out: Adjustment[], touched: Set<string>) {
  touched.add(s.id);
  const snap = { type: s.type, durationMin: s.durationMin, targetRpe: s.targetRpe };
  out.push({ sessionId: s.id, date: s.date, newDate, kind: 'reschedule', before: snap, after: snap, reason: `${reason} Moved to ${weekday(newDate)}.` });
  s.date = newDate;
  s.status = 'modified';
  s.note = `${reason} Moved to ${weekday(newDate)}.`;
}

function weekday(day: string): string {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' });
}

/** Keep the weeks consistent after sessions have moved dates. */
export function regroupWeeks(plan: TrainingPlan): void {
  const sessions = allSessions(plan);
  for (const w of plan.weeks) {
    const end = addDays(w.startDate, 7);
    w.sessions = sessions.filter((s) => s.date >= w.startDate && s.date < end);
  }
}
