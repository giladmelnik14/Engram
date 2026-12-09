import type { Provider, Workout } from '../types.ts';

/** A provider workout before it is matched to an athlete and stored. */
export type IncomingWorkout = Omit<Workout, 'id' | 'athleteId' | 'receivedAt' | 'plannedSessionId'> & {
  provider: Provider;
  /** Set when the transport already identifies the athlete (Apple, simulator). */
  athleteId?: string;
  /** Set when the provider identifies its own user (Garmin). */
  providerUserId?: string;
};
