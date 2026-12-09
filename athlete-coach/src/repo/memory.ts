// In-memory repository, optionally snapshotted to a JSON file. For tests and
// local development without Postgres. Single process only.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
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
  emailTokens: EmailToken[];
  rateLimits: Record<string, { count: number; resetAt: number }>;
  jobs: (Job & { lockedUntil?: number; failed?: boolean; lastError?: string })[];
  nextJobId: number;
}

const clone = <T>(v: T): T => (v === undefined ? v : structuredClone(v));

export class MemoryRepo implements Repo {
  private data: Data = { users: [], sessions: [], athletes: [], links: [], workouts: [], plans: [], checkins: [], push: [], oauth: [], emailTokens: [], rateLimits: {}, jobs: [], nextJobId: 1 };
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

  async deleteSessionsForUser(userId: string) {
    this.data.sessions = this.data.sessions.filter((s) => s.userId !== userId);
    this.persist();
  }
  async updateUser(user: User) {
    this.upsert(this.data.users, user, (u) => u.id === user.id);
  }
  async deleteUser(id: string) {
    const d = this.data;
    const athleteIds = new Set(d.athletes.filter((a) => a.userId === id).map((a) => a.id));
    const mine = <T extends { athleteId: string }>(x: T) => !athleteIds.has(x.athleteId);
    d.users = d.users.filter((u) => u.id !== id);
    d.sessions = d.sessions.filter((s) => s.userId !== id);
    d.emailTokens = d.emailTokens.filter((t) => t.userId !== id);
    d.athletes = d.athletes.filter((a) => !athleteIds.has(a.id));
    d.links = d.links.filter(mine);
    d.workouts = d.workouts.filter(mine);
    d.plans = d.plans.filter(mine);
    d.checkins = d.checkins.filter(mine);
    d.push = d.push.filter(mine);
    d.oauth = d.oauth.filter(mine);
    this.persist();
  }
  async putEmailToken(t: EmailToken) {
    this.data.emailTokens.push(clone(t));
    this.persist();
  }
  async takeEmailToken(hash: string, kind: EmailToken['kind'], now: Date) {
    const found = this.data.emailTokens.find((t) => t.hash === hash && t.kind === kind);
    this.data.emailTokens = this.data.emailTokens.filter((t) => t !== found && Date.parse(t.expiresAt) > now.getTime());
    this.persist();
    return found && Date.parse(found.expiresAt) > now.getTime() ? clone(found) : undefined;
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

  async workoutsFrom(provider: Workout['provider'], opts: { athleteId?: string; receivedBefore?: string; limit?: number } = {}) {
    const before = opts.receivedBefore ? Date.parse(opts.receivedBefore) : Infinity;
    return clone(
      this.data.workouts
        .filter((w) => w.provider === provider && (!opts.athleteId || w.athleteId === opts.athleteId) && Date.parse(w.receivedAt) < before)
        .slice(0, opts.limit ?? Infinity),
    );
  }
  async deleteWorkout(id: string) {
    this.data.workouts = this.data.workouts.filter((w) => w.id !== id);
    this.data.checkins = this.data.checkins.filter((c) => c.workoutId !== id);
    this.persist();
  }
  async checkInForWorkout(workoutId: string) {
    return clone(this.data.checkins.find((c) => c.workoutId === workoutId));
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

  async hitRateLimit(key: string, windowMs: number, now: Date) {
    const t = now.getTime();
    const h = this.data.rateLimits[key];
    if (!h || h.resetAt <= t) this.data.rateLimits[key] = { count: 1, resetAt: t + windowMs };
    else h.count += 1;
    return this.data.rateLimits[key].count;
  }
  async resetRateLimit(key: string) {
    delete this.data.rateLimits[key];
  }

  async enqueueJob(kind: string, payload: unknown, runAt?: Date) {
    const id = String(this.data.nextJobId++);
    this.data.jobs.push({ id, kind, payload: clone(payload), runAt: (runAt ?? new Date(0)).toISOString(), attempts: 0 });
    this.persist();
  }
  async claimJob(now: Date, leaseMs: number) {
    const t = now.getTime();
    const job = this.data.jobs
      .filter((j) => !j.failed && Date.parse(j.runAt) <= t && (j.lockedUntil ?? 0) <= t)
      .sort((a, b) => a.runAt.localeCompare(b.runAt) || Number(a.id) - Number(b.id))[0];
    if (!job) return undefined;
    job.lockedUntil = t + leaseMs;
    job.attempts += 1;
    const { lockedUntil: _l, failed: _f, lastError: _e, ...rest } = job;
    return clone(rest);
  }
  async completeJob(id: string) {
    this.data.jobs = this.data.jobs.filter((j) => j.id !== id);
    this.persist();
  }
  async failJob(id: string, error: string, retryAt: Date | null) {
    const job = this.data.jobs.find((j) => j.id === id);
    if (!job) return;
    job.lastError = error;
    job.lockedUntil = undefined;
    if (retryAt) job.runAt = retryAt.toISOString();
    else job.failed = true;
    this.persist();
  }
  async sweep(now: Date, before: Date) {
    const t = now.getTime();
    const d = this.data;
    d.sessions = d.sessions.filter((s) => Date.parse(s.expiresAt) > t);
    d.emailTokens = d.emailTokens.filter((x) => Date.parse(x.expiresAt) > t);
    d.oauth = d.oauth.filter((x) => Date.parse(x.expiresAt) > t);
    for (const [k, v] of Object.entries(d.rateLimits)) if (v.resetAt <= t) delete d.rateLimits[k];
    d.jobs = d.jobs.filter((j) => !(j.failed && Date.parse(j.runAt) < before.getTime()));
    this.persist();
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
