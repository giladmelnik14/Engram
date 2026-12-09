// Core domain model. Everything the engine reasons about is normalized into
// these shapes, whatever device or platform the data came from.

export type Provider = 'garmin' | 'apple' | 'strava' | 'simulator';

/** Providers the athlete connects with OAuth; webhooks are routed by their user id. */
export type LinkedProvider = 'garmin' | 'strava';

export type Sport = 'run' | 'ride' | 'swim' | 'strength' | 'other';

/** A finished workout, normalized from a device payload. */
export interface Workout {
  id: string;
  athleteId: string;
  provider: Provider;
  /** The provider's own id for this activity; (provider, externalId) is unique. */
  externalId: string;
  sport: Sport;
  startTime: string; // ISO 8601
  durationSec: number;
  distanceM?: number;
  avgHr?: number;
  maxHr?: number;
  elevationGainM?: number;
  calories?: number;
  /** Recording device as the provider reports it, e.g. "Garmin Forerunner 965" (needed for attribution). */
  deviceName?: string;
  /** The planned session this workout was matched to, if any. */
  plannedSessionId?: string;
  /** Set when another provider already delivered this same workout. */
  duplicateOf?: string;
  receivedAt: string;
}

export type SessionType =
  | 'easy'
  | 'long'
  | 'tempo'
  | 'intervals'
  | 'recovery'
  | 'cross'
  | 'race'
  | 'rest';

export type SessionStatus = 'planned' | 'completed' | 'missed' | 'modified' | 'skipped';

export interface PlannedSession {
  id: string;
  date: string; // YYYY-MM-DD
  type: SessionType;
  sport: Sport;
  durationMin: number;
  /** Target session RPE on the CR-10 scale. */
  targetRpe: number;
  description: string;
  status: SessionStatus;
  /** Why the engine changed this session, when it did. */
  note?: string;
  workoutId?: string;
}

export type Phase = 'base' | 'build' | 'peak' | 'taper';

export interface PlanWeek {
  index: number;
  startDate: string; // Monday, YYYY-MM-DD
  phase: Phase;
  recovery: boolean;
  sessions: PlannedSession[];
}

export interface TrainingPlan {
  id: string;
  athleteId: string;
  goal: Goal;
  createdAt: string;
  version: number;
  weeks: PlanWeek[];
}

export type RaceDistance = '5k' | '10k' | 'half' | 'marathon';

export interface Goal {
  race: RaceDistance;
  raceDate: string; // YYYY-MM-DD
  /** Training days per week the athlete can commit to (3–7). */
  daysPerWeek: number;
  /** Current weekly running volume, in minutes. */
  currentWeeklyMin: number;
}

export interface Athlete {
  id: string;
  userId: string;
  name: string;
  /** IANA time zone, e.g. "Europe/London". Plan days are in this zone. */
  timezone: string;
  maxHr?: number;
  restingHr?: number;
  /** Connected provider user ids, for display. Tokens live in ProviderLink. */
  links: Partial<Record<LinkedProvider, string>>;
  /** SHA-256 of the token the iPhone app sends; the token itself is shown once. */
  deviceTokenHash?: string;
}

export interface User {
  id: string;
  email: string;
  passwordHash: string;
  createdAt: string;
  /** Set once the athlete follows the link we emailed them. */
  emailVerifiedAt?: string;
}

/** Single-use token sent by email. Only its SHA-256 is stored. */
export interface EmailToken {
  hash: string;
  userId: string;
  kind: 'verify' | 'reset';
  expiresAt: string;
}

/** Background work, stored so any server instance can pick it up. */
export interface Job {
  id: string;
  kind: string;
  payload: unknown;
  runAt: string;
  attempts: number;
}

/** An OAuth connection between an athlete and a provider account. */
export interface ProviderLink {
  provider: LinkedProvider;
  providerUserId: string;
  athleteId: string;
  accessToken: string;
  refreshToken?: string;
  /** ISO time the access token expires. */
  expiresAt?: string;
  scope?: string;
  /** Garmin user permissions, e.g. ACTIVITY_EXPORT. */
  permissions?: string[];
  connectedAt: string;
}

export interface PushSubscriptionRecord {
  endpoint: string;
  athleteId: string;
  keys: { p256dh: string; auth: string };
  createdAt: string;
}

export interface OAuthState {
  state: string;
  athleteId: string;
  provider: LinkedProvider;
  /** PKCE code verifier (Garmin). */
  verifier?: string;
  expiresAt: string;
}

// ---- Check-ins -------------------------------------------------------------

export type QuestionKind = 'scale' | 'choice' | 'yesno' | 'text';

export interface Question {
  id: string;
  kind: QuestionKind;
  prompt: string;
  help?: string;
  min?: number;
  max?: number;
  minLabel?: string;
  maxLabel?: string;
  options?: { value: string; label: string }[];
  /** Only ask when another answer matches. */
  showIf?: { questionId: string; equals: string | number | boolean };
  optional?: boolean;
}

export type AnswerValue = string | number | boolean;
export type Answers = Record<string, AnswerValue>;

export type CheckInStatus = 'pending' | 'completed' | 'expired';

export interface CheckIn {
  id: string;
  athleteId: string;
  workoutId: string;
  createdAt: string;
  status: CheckInStatus;
  questions: Question[];
  answers?: Answers;
  completedAt?: string;
  result?: CheckInResult;
}

// ---- Engine output -----------------------------------------------------------

export interface LoadSnapshot {
  /** Session load of this workout (sRPE × minutes, or HR-based estimate). */
  sessionLoad: number;
  acute7d: number;
  chronic28d: number;
  /** Acute:chronic workload ratio; undefined until there is enough history. */
  acwr?: number;
  /** 0–100 composite of sleep, soreness, energy and load. */
  readiness: number;
}

export type AdjustmentKind =
  | 'downgrade'
  | 'replace_with_rest'
  | 'replace_with_cross'
  | 'reduce_volume'
  | 'progress'
  | 'reschedule';

export interface Adjustment {
  sessionId: string;
  date: string;
  /** Set when the session moved to another day. */
  newDate?: string;
  kind: AdjustmentKind;
  before: Pick<PlannedSession, 'type' | 'durationMin' | 'targetRpe'>;
  after: Pick<PlannedSession, 'type' | 'durationMin' | 'targetRpe'>;
  reason: string;
}

export type RecommendationCategory =
  | 'recovery'
  | 'nutrition'
  | 'hydration'
  | 'sleep'
  | 'injury'
  | 'training'
  | 'mobility';

export interface Recommendation {
  category: RecommendationCategory;
  priority: 'high' | 'medium' | 'low';
  title: string;
  detail: string;
}

export type Flag =
  | 'pain_significant'
  | 'pain_minor'
  | 'overreaching'
  | 'load_spike'
  | 'low_readiness'
  | 'harder_than_planned'
  | 'easier_than_planned'
  | 'cut_short'
  | 'ready_to_progress'
  | 'heat_or_terrain';

export interface CheckInResult {
  flags: Flag[];
  load: LoadSnapshot;
  adjustments: Adjustment[];
  recommendations: Recommendation[];
  summary: string;
}
