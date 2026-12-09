// Post-workout check-in. The question set adapts to what the device saw:
// a long session asks about fueling, an unusually high heart rate on an easy
// day asks about heat and terrain, and pain opens follow-up questions.

import type { Answers, Athlete, PlannedSession, Question, Workout } from '../types.ts';

const HARD_TYPES = new Set(['tempo', 'intervals', 'race']);

export function buildQuestions(workout: Workout, planned: PlannedSession | undefined, athlete: Athlete): Question[] {
  const minutes = Math.round(workout.durationSec / 60);
  const q: Question[] = [];

  q.push({
    id: 'rpe',
    kind: 'scale',
    prompt: 'How hard was that session overall?',
    help: planned
      ? `Planned: ${planned.description} (target effort ${planned.targetRpe}/10).`
      : 'Rate the whole session, not just the hardest part.',
    min: 1,
    max: 10,
    minLabel: 'Very easy',
    maxLabel: 'Maximal',
  });

  if (planned && planned.type !== 'rest') {
    q.push({
      id: 'completion',
      kind: 'choice',
      prompt: 'Did you do the session as planned?',
      options: [
        { value: 'as_planned', label: 'Yes, as planned' },
        { value: 'cut_short', label: 'I cut it short' },
        { value: 'extended', label: 'I did more' },
        { value: 'different', label: 'I did something different' },
      ],
    });
  }

  q.push({
    id: 'legs',
    kind: 'scale',
    prompt: 'How do your legs feel right now?',
    min: 1,
    max: 5,
    minLabel: 'Fresh',
    maxLabel: 'Very sore',
  });

  q.push({
    id: 'pain',
    kind: 'yesno',
    prompt: 'Any pain — something sharp, localized or getting worse, not just normal tiredness?',
  });
  q.push({
    id: 'pain_location',
    kind: 'choice',
    prompt: 'Where is it?',
    showIf: { questionId: 'pain', equals: true },
    options: [
      { value: 'foot', label: 'Foot / heel' },
      { value: 'ankle_achilles', label: 'Ankle / Achilles' },
      { value: 'shin', label: 'Shin' },
      { value: 'calf', label: 'Calf' },
      { value: 'knee', label: 'Knee' },
      { value: 'hamstring', label: 'Hamstring' },
      { value: 'hip', label: 'Hip / glute' },
      { value: 'back', label: 'Lower back' },
      { value: 'other', label: 'Somewhere else' },
    ],
  });
  q.push({
    id: 'pain_severity',
    kind: 'scale',
    prompt: 'How bad is it?',
    showIf: { questionId: 'pain', equals: true },
    min: 1,
    max: 10,
    minLabel: 'Barely noticeable',
    maxLabel: 'Severe',
  });
  q.push({
    id: 'pain_gait',
    kind: 'yesno',
    prompt: 'Did it change the way you moved, or make you stop?',
    showIf: { questionId: 'pain', equals: true },
  });

  q.push({
    id: 'sleep',
    kind: 'scale',
    prompt: 'How did you sleep last night?',
    min: 1,
    max: 5,
    minLabel: 'Badly',
    maxLabel: 'Great',
  });
  q.push({
    id: 'energy',
    kind: 'scale',
    prompt: 'How is your energy and mood today?',
    min: 1,
    max: 5,
    minLabel: 'Drained',
    maxLabel: 'Excellent',
  });

  if (heartRateLooksHigh(workout, planned, athlete)) {
    q.push({
      id: 'conditions',
      kind: 'choice',
      prompt: 'Your heart rate ran higher than expected for this session. Anything unusual?',
      options: [
        { value: 'normal', label: 'No, normal conditions' },
        { value: 'hot', label: 'Hot or humid' },
        { value: 'hilly', label: 'Hilly or rough terrain' },
        { value: 'unwell', label: 'Feeling unwell' },
        { value: 'stressed', label: 'Stressed or short on sleep' },
      ],
    });
  }

  if (minutes >= 75 && workout.sport !== 'strength') {
    q.push({
      id: 'fueled',
      kind: 'yesno',
      prompt: `That was ${minutes} minutes. Did you take in any carbs during it?`,
    });
  }

  q.push({
    id: 'notes',
    kind: 'text',
    prompt: 'Anything else your coach should know?',
    optional: true,
  });

  return q;
}

/** Easy sessions are meant to stay under ~80% of max HR. */
export function heartRateLooksHigh(workout: Workout, planned: PlannedSession | undefined, athlete: Athlete): boolean {
  const maxHr = athlete.maxHr;
  if (!maxHr || !workout.avgHr) return false;
  const easy = !planned || !HARD_TYPES.has(planned.type);
  return easy && workout.avgHr / maxHr > 0.82;
}

/** The questions that apply given the answers so far. */
export function visibleQuestions(questions: Question[], answers: Answers): Question[] {
  return questions.filter((q) => !q.showIf || answers[q.showIf.questionId] === q.showIf.equals);
}

/** Validate answers against the question set; returns the cleaned answers. */
export function validateAnswers(questions: Question[], raw: Record<string, unknown>): Answers {
  const answers: Answers = {};
  const errors: string[] = [];
  // Resolve conditionals in order: a follow-up depends on an earlier answer.
  for (const q of questions) {
    if (q.showIf && answers[q.showIf.questionId] !== q.showIf.equals) continue;
    const v = raw[q.id];
    if (v === undefined || v === null || v === '') {
      if (!q.optional) errors.push(`${q.id} is required`);
      continue;
    }
    switch (q.kind) {
      case 'scale': {
        const n = typeof v === 'string' ? Number(v) : v;
        if (typeof n !== 'number' || !Number.isInteger(n) || n < (q.min ?? 0) || n > (q.max ?? 10)) {
          errors.push(`${q.id} must be a whole number from ${q.min} to ${q.max}`);
        } else answers[q.id] = n;
        break;
      }
      case 'yesno': {
        if (v === true || v === 'true' || v === 'yes') answers[q.id] = true;
        else if (v === false || v === 'false' || v === 'no') answers[q.id] = false;
        else errors.push(`${q.id} must be yes or no`);
        break;
      }
      case 'choice': {
        if (typeof v === 'string' && q.options?.some((o) => o.value === v)) answers[q.id] = v;
        else errors.push(`${q.id} must be one of ${q.options?.map((o) => o.value).join(', ')}`);
        break;
      }
      case 'text': {
        if (typeof v === 'string') answers[q.id] = v.slice(0, 2000);
        else errors.push(`${q.id} must be text`);
        break;
      }
    }
  }
  if (errors.length) throw new ValidationError(errors);
  return answers;
}

export class ValidationError extends Error {
  readonly errors: string[];
  constructor(errors: string[]) {
    super(errors.join('; '));
    this.errors = errors;
  }
}
