// Storage interface. Every read returns a copy and every change is an
// explicit save, so the services behave the same against Postgres and the
// in-memory store used in tests and local development.

import type {
  Athlete,
  CheckIn,
  CheckInStatus,
  EmailToken,
  Job,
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
  deleteSessionsForUser(userId: string): Promise<void>;
  /** Saves email, password hash and verification time. */
  updateUser(user: User): Promise<void>;
  /** Removes the user and everything that belongs to them. */
  deleteUser(id: string): Promise<void>;
  putEmailToken(token: EmailToken): Promise<void>;
  /** Returns and deletes the token, if it exists, has this kind and has not expired. */
  takeEmailToken(hash: string, kind: EmailToken['kind'], now: Date): Promise<EmailToken | undefined>;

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
  /** Workouts from one provider, optionally for one athlete or received before a time. */
  workoutsFrom(provider: Workout['provider'], opts?: { athleteId?: string; receivedBefore?: string; limit?: number }): Promise<Workout[]>;
  /** Deletes the workout and any check-in for it. */
  deleteWorkout(id: string): Promise<void>;
  /** Check-in for a workout, if one was opened. */
  checkInForWorkout(workoutId: string): Promise<CheckIn | undefined>;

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

  // Shared rate limiting: returns the number of hits in the current window, including this one.
  hitRateLimit(key: string, windowMs: number, now: Date): Promise<number>;
  resetRateLimit(key: string): Promise<void>;

  // Job queue. Claiming leases a job so other instances skip it until the lease ends.
  enqueueJob(kind: string, payload: unknown, runAt?: Date): Promise<void>;
  claimJob(now: Date, leaseMs: number): Promise<Job | undefined>;
  completeJob(id: string): Promise<void>;
  /** Schedule a retry, or give up when `retryAt` is null. */
  failJob(id: string, error: string, retryAt: Date | null): Promise<void>;
  /** Housekeeping: expired sessions, tokens, rate limits, and dead jobs older than `before`. */
  sweep(now: Date, before: Date): Promise<void>;

  /**
   * Run `fn` holding an exclusive lock on one athlete, in a transaction where
   * the backend supports it. Use for read-modify-write of plans and check-ins.
   */
  withAthleteLock<T>(athleteId: string, fn: (repo: Repo) => Promise<T>): Promise<T>;

  close(): Promise<void>;
}
