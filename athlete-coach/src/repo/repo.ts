// Storage interface. Every read returns a copy and every change is an
// explicit save, so the services behave the same against Postgres and the
// in-memory store used in tests and local development.

import type {
  Athlete,
  CheckIn,
  CheckInStatus,
  LinkedProvider,
  OAuthState,
  ProviderLink,
  PushSubscriptionRecord,
  TrainingPlan,
  User,
  Workout,
} from '../types.ts';

export class DuplicateError extends Error {}

export interface Repo {
  // Accounts
  createUser(user: User): Promise<void>; // DuplicateError if the email is taken
  userByEmail(email: string): Promise<User | undefined>;
  user(id: string): Promise<User | undefined>;
  createSession(tokenHash: string, userId: string, expiresAt: Date): Promise<void>;
  sessionUserId(tokenHash: string, now: Date): Promise<string | undefined>;
  deleteSession(tokenHash: string): Promise<void>;

  // Athletes
  saveAthlete(athlete: Athlete): Promise<void>; // insert or update
  athlete(id: string): Promise<Athlete | undefined>;
  athleteByUser(userId: string): Promise<Athlete | undefined>;
  athleteByDeviceTokenHash(hash: string): Promise<Athlete | undefined>;

  // Provider connections
  saveLink(link: ProviderLink): Promise<void>; // replaces any link for the same account or the same athlete+provider
  link(provider: LinkedProvider, providerUserId: string): Promise<ProviderLink | undefined>;
  linkForAthlete(athleteId: string, provider: LinkedProvider): Promise<ProviderLink | undefined>;
  deleteLink(provider: LinkedProvider, providerUserId: string): Promise<void>;

  // Workouts
  insertWorkout(workout: Workout): Promise<boolean>; // false when (provider, externalId) exists
  saveWorkout(workout: Workout): Promise<void>;
  workout(id: string): Promise<Workout | undefined>;
  workoutByExternal(provider: Workout['provider'], externalId: string): Promise<Workout | undefined>;
  /** Newest first. */
  workouts(athleteId: string, opts?: { since?: string; limit?: number }): Promise<Workout[]>;

  // Plans
  plan(athleteId: string): Promise<TrainingPlan | undefined>;
  savePlan(plan: TrainingPlan): Promise<void>;

  // Check-ins
  saveCheckIn(checkIn: CheckIn): Promise<void>; // insert or update
  checkIn(id: string): Promise<CheckIn | undefined>;
  /** Newest first. */
  checkins(athleteId: string, opts?: { status?: CheckInStatus; limit?: number }): Promise<CheckIn[]>;

  // Web Push
  savePushSubscription(sub: PushSubscriptionRecord): Promise<void>;
  pushSubscriptions(athleteId: string): Promise<PushSubscriptionRecord[]>;
  deletePushSubscription(endpoint: string): Promise<void>;

  // OAuth round-trips
  putOAuthState(state: OAuthState): Promise<void>;
  /** Returns and deletes the state, if it exists and has not expired. */
  takeOAuthState(state: string, now: Date): Promise<OAuthState | undefined>;

  /**
   * Run `fn` holding an exclusive lock on one athlete, in a transaction where
   * the backend supports it. Use for read-modify-write of plans and check-ins.
   */
  withAthleteLock<T>(athleteId: string, fn: (repo: Repo) => Promise<T>): Promise<T>;

  close(): Promise<void>;
}
