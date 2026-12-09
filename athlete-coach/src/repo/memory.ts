// In-memory repository, optionally snapshotted to a JSON file. For tests and
// local development without Postgres. Single process only.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
import { DuplicateError, type Repo } from './repo.ts';

interface Data {
  users: User[];
  sessions: { tokenHash: string; userId: string; expiresAt: string }[];
  athletes: Athlete[];
  links: ProviderLink[];
  workouts: Workout[];
  plans: TrainingPlan[];
  checkins: CheckIn[];
  push: PushSubscriptionRecord[];
  oauth: OAuthState[];
}

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

export class MemoryRepo implements Repo {
  private data: Data = { users: [], sessions: [], athletes: [], links: [], workouts: [], plans: [], checkins: [], push: [], oauth: [] };
  private readonly path: string | null;
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(path: string | null = null) {
    this.path = path;
    if (path) {
      try {
        this.data = { ...this.data, ...JSON.parse(readFileSync(path, 'utf8')) };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    }
  }

  private persist(): void {
    if (!this.path) return;
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(`${this.path}.tmp`, JSON.stringify(this.data));
    renameSync(`${this.path}.tmp`, this.path);
  }

  private upsert<T>(list: T[], item: T, same: (x: T) => boolean): void {
    const i = list.findIndex(same);
    if (i >= 0) list[i] = clone(item);
    else list.push(clone(item));
    this.persist();
  }

  async createUser(user: User) {
    if (this.data.users.some((u) => u.email === user.email)) throw new DuplicateError('email taken');
    this.data.users.push(clone(user));
    this.persist();
  }
  async userByEmail(email: string) {
    return clone(this.data.users.find((u) => u.email === email));
  }
  async user(id: string) {
    return clone(this.data.users.find((u) => u.id === id));
  }
  async createSession(tokenHash: string, userId: string, expiresAt: Date) {
    this.data.sessions.push({ tokenHash, userId, expiresAt: expiresAt.toISOString() });
    this.persist();
  }
  async sessionUserId(tokenHash: string, now: Date) {
    const s = this.data.sessions.find((x) => x.tokenHash === tokenHash);
    return s && Date.parse(s.expiresAt) > now.getTime() ? s.userId : undefined;
  }
  async deleteSession(tokenHash: string) {
    this.data.sessions = this.data.sessions.filter((s) => s.tokenHash !== tokenHash);
    this.persist();
  }

  async saveAthlete(a: Athlete) {
    this.upsert(this.data.athletes, a, (x) => x.id === a.id);
  }
  async athlete(id: string) {
    return clone(this.data.athletes.find((a) => a.id === id));
  }
  async athleteByUser(userId: string) {
    return clone(this.data.athletes.find((a) => a.userId === userId));
  }
  async athleteByDeviceTokenHash(hash: string) {
    return clone(this.data.athletes.find((a) => a.deviceTokenHash === hash));
  }

  async saveLink(link: ProviderLink) {
    this.data.links = this.data.links.filter(
      (l) =>
        !(l.provider === link.provider && l.providerUserId === link.providerUserId) &&
        !(l.provider === link.provider && l.athleteId === link.athleteId),
    );
    this.data.links.push(clone(link));
    this.persist();
  }
  async link(provider: LinkedProvider, providerUserId: string) {
    return clone(this.data.links.find((l) => l.provider === provider && l.providerUserId === providerUserId));
  }
  async linkForAthlete(athleteId: string, provider: LinkedProvider) {
    return clone(this.data.links.find((l) => l.provider === provider && l.athleteId === athleteId));
  }
  async deleteLink(provider: LinkedProvider, providerUserId: string) {
    this.data.links = this.data.links.filter((l) => !(l.provider === provider && l.providerUserId === providerUserId));
    this.persist();
  }

  async insertWorkout(w: Workout) {
    if (this.data.workouts.some((x) => x.provider === w.provider && x.externalId === w.externalId)) return false;
    this.data.workouts.push(clone(w));
    this.persist();
    return true;
  }
  async saveWorkout(w: Workout) {
    this.upsert(this.data.workouts, w, (x) => x.id === w.id);
  }
  async workout(id: string) {
    return clone(this.data.workouts.find((w) => w.id === id));
  }
  async workoutByExternal(provider: Workout['provider'], externalId: string) {
    return clone(this.data.workouts.find((w) => w.provider === provider && w.externalId === externalId));
  }
  async workouts(athleteId: string, opts: { since?: string; limit?: number } = {}) {
    const since = opts.since ? Date.parse(opts.since) : -Infinity;
    return clone(
      this.data.workouts
        .filter((w) => w.athleteId === athleteId && Date.parse(w.startTime) >= since)
        .sort((a, b) => b.startTime.localeCompare(a.startTime))
        .slice(0, opts.limit ?? Infinity),
    );
  }

  async plan(athleteId: string) {
    return clone(this.data.plans.find((p) => p.athleteId === athleteId));
  }
  async savePlan(plan: TrainingPlan) {
    this.upsert(this.data.plans, plan, (p) => p.athleteId === plan.athleteId);
  }

  async saveCheckIn(c: CheckIn) {
    this.upsert(this.data.checkins, c, (x) => x.id === c.id);
  }
  async checkIn(id: string) {
    return clone(this.data.checkins.find((c) => c.id === id));
  }
  async checkins(athleteId: string, opts: { status?: CheckInStatus; limit?: number } = {}) {
    return clone(
      this.data.checkins
        .filter((c) => c.athleteId === athleteId && (!opts.status || c.status === opts.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, opts.limit ?? Infinity),
    );
  }

  async savePushSubscription(sub: PushSubscriptionRecord) {
    this.upsert(this.data.push, sub, (s) => s.endpoint === sub.endpoint);
  }
  async pushSubscriptions(athleteId: string) {
    return clone(this.data.push.filter((s) => s.athleteId === athleteId));
  }
  async deletePushSubscription(endpoint: string) {
    this.data.push = this.data.push.filter((s) => s.endpoint !== endpoint);
    this.persist();
  }

  async putOAuthState(state: OAuthState) {
    this.data.oauth.push(clone(state));
    this.persist();
  }
  async takeOAuthState(state: string, now: Date) {
    const found = this.data.oauth.find((s) => s.state === state);
    this.data.oauth = this.data.oauth.filter((s) => s.state !== state && Date.parse(s.expiresAt) > now.getTime());
    this.persist();
    return found && Date.parse(found.expiresAt) > now.getTime() ? found : undefined;
  }

  async withAthleteLock<T>(athleteId: string, fn: (repo: Repo) => Promise<T>): Promise<T> {
    const prev = this.locks.get(athleteId) ?? Promise.resolve();
    // Inside the lock, nested calls run directly instead of deadlocking.
    const inner: Repo = Object.create(this);
    inner.withAthleteLock = (_id, f) => f(inner);
    const run = prev.then(() => fn(inner));
    const tail = run.catch(() => undefined);
    this.locks.set(athleteId, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(athleteId) === tail) this.locks.delete(athleteId);
    }
  }

  async close() {}
}
