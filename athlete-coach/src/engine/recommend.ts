// Post-workout recommendations: what to do in the next hours and days.
// General sports-science guidance, not medical advice — pain always points
// the athlete to a professional if it does not settle.

import type { Adjustment, Answers, Flag, LoadSnapshot, PlannedSession, Recommendation, Workout } from '../types.ts';

const PAIN_LABEL: Record<string, string> = {
  foot: 'foot',
  ankle_achilles: 'ankle/Achilles',
  shin: 'shin',
  calf: 'calf',
  knee: 'knee',
  hamstring: 'hamstring',
  hip: 'hip',
  back: 'lower back',
  other: 'sore spot',
};

export interface RecommendInputs {
  workout: Workout;
  planned?: PlannedSession;
  answers: Answers;
  flags: Flag[];
  load: LoadSnapshot;
  adjustments: Adjustment[];
}

export function recommend({ workout, planned, answers, flags, load, adjustments }: RecommendInputs): Recommendation[] {
  const has = (f: Flag) => flags.includes(f);
  const minutes = Math.round(workout.durationSec / 60);
  const rpe = answers.rpe as number;
  const hardSession = rpe >= 7 || (planned !== undefined && ['tempo', 'intervals', 'race'].includes(planned.type));
  const recs: Recommendation[] = [];

  if (has('pain_significant')) {
    const where = PAIN_LABEL[String(answers.pain_location)] ?? 'sore spot';
    recs.push({
      category: 'injury',
      priority: 'high',
      title: `Rest the ${where} and get it looked at if it persists`,
      detail:
        `Pain that changes how you move is a signal to stop, not push through. Skip running for 48 hours. ` +
        `If it is still there, is swollen, or hurts when walking, see a physiotherapist or sports doctor before running again.`,
    });
  } else if (has('pain_minor')) {
    const where = PAIN_LABEL[String(answers.pain_location)] ?? 'sore spot';
    recs.push({
      category: 'injury',
      priority: 'medium',
      title: `Keep an eye on the ${where}`,
      detail: 'Note whether it is better or worse tomorrow morning. If it gets worse, or you start compensating while running, stop and rest it.',
    });
  }

  if (minutes >= 60 || hardSession) {
    recs.push({
      category: 'nutrition',
      priority: minutes >= 90 ? 'high' : 'medium',
      title: 'Refuel within the hour',
      detail: `Have a carb-rich meal or snack with 20–30 g of protein. After ${minutes} minutes${hardSession ? ' of hard work' : ''}, your glycogen stores need topping up before the next session.`,
    });
  } else {
    recs.push({
      category: 'nutrition',
      priority: 'low',
      title: 'Eat normally',
      detail: 'A short easy session does not need special recovery fuel. Your next regular meal is enough.',
    });
  }

  if (answers.fueled === false && minutes >= 75) {
    recs.push({
      category: 'nutrition',
      priority: 'medium',
      title: 'Practise fueling on long sessions',
      detail: 'Aim for 30–60 g of carbohydrate per hour on runs over 75 minutes — a gel or sports drink every 30–40 minutes. It also trains your gut for race day.',
    });
  }

  recs.push({
    category: 'hydration',
    priority: answers.conditions === 'hot' ? 'high' : 'low',
    title: answers.conditions === 'hot' ? 'Replace fluid and salt' : 'Rehydrate',
    detail:
      answers.conditions === 'hot'
        ? 'Hot sessions cost a lot of sweat. Drink steadily over the next few hours and include electrolytes or a salty snack.'
        : 'Drink to thirst over the next few hours; pale-yellow urine means you are back on track.',
  });

  if (typeof answers.sleep === 'number' && answers.sleep <= 2) {
    recs.push({
      category: 'sleep',
      priority: 'high',
      title: 'Prioritise sleep tonight',
      detail: 'Short sleep slows recovery and makes hard sessions feel harder. Aim for 8–9 hours and keep screens out of the last half hour.',
    });
  }

  if (typeof answers.legs === 'number' && answers.legs >= 4 && !has('pain_significant')) {
    recs.push({
      category: 'mobility',
      priority: 'medium',
      title: 'Loosen up gently',
      detail: 'An easy 10–15 minute walk this evening and some light mobility work will help more than static stretching on very sore legs.',
    });
  }

  if (answers.conditions === 'unwell') {
    recs.push({
      category: 'recovery',
      priority: 'high',
      title: 'Rest until you feel well',
      detail: 'If symptoms are below the neck (chest, fever, body aches), do not train until they clear.',
    });
  }

  if (has('load_spike') || has('overreaching')) {
    recs.push({
      category: 'recovery',
      priority: 'high',
      title: 'Back off this week',
      detail: has('load_spike')
        ? `Your 7-day load is ${load.acute7d} against a usual ${load.chronic28d} per week (ratio ${load.acwr}). The plan has been trimmed — resist adding extra miles.`
        : 'Effort has been running above plan. The plan now has an extra easy day; use it to recover rather than to catch up.',
    });
  }

  if (has('cut_short')) {
    recs.push({
      category: 'training',
      priority: 'low',
      title: "Don't make up the missed minutes",
      detail: 'Cutting a session short is fine. Adding the missing time to the next sessions just stacks fatigue — carry on with the plan as written.',
    });
  }

  if (has('ready_to_progress')) {
    recs.push({
      category: 'training',
      priority: 'low',
      title: 'You are absorbing the training well',
      detail: 'Several sessions in a row have felt easier than planned, so the next long run is a little longer. Keep easy days genuinely easy.',
    });
  }

  if (adjustments.length) {
    recs.push({
      category: 'training',
      priority: 'medium',
      title: `${adjustments.length} upcoming session${adjustments.length > 1 ? 's' : ''} adjusted`,
      detail: 'Check the plan for the updated sessions and the reason for each change.',
    });
  }

  const order = { high: 0, medium: 1, low: 2 };
  return recs.sort((a, b) => order[a.priority] - order[b.priority]);
}

export function summarize(flags: Flag[], load: LoadSnapshot, adjustments: Adjustment[]): string {
  const changed = adjustments.length > 0;
  if (flags.includes('pain_significant')) {
    return changed ? 'Pain comes first: the next few days are rest and cross-training.' : 'Pain comes first: rest it before your next run.';
  }
  if (flags.includes('load_spike')) return changed ? 'Big week. The plan is trimmed to keep injury risk down.' : 'Big week. Keep the next few days easy.';
  if (flags.includes('overreaching')) {
    return changed ? 'Fatigue is building up. This week gets an extra easy day.' : 'Fatigue is building up. Keep this week genuinely easy.';
  }
  if (flags.includes('low_readiness')) {
    return changed
      ? 'You are not fully recovered, so the next hard session moves or softens.'
      : 'You are not fully recovered. Your next days are already easy, so keep them that way.';
  }
  if (flags.includes('ready_to_progress') && changed) return 'You are handling the training well — time for a small step up.';
  if (changed) return 'Session logged. A few small tweaks to the coming days.';
  return load.readiness >= 70 ? 'Solid session. Plan stays as it is.' : 'Session logged. Plan stays as it is; recover well.';
}
