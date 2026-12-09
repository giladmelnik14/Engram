// Postgres repository. Records are stored whole in a jsonb column, with the
// fields used for lookups and constraints promoted to real columns.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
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

type Queryable = Pick<pg.Pool, 'query'> | pg.PoolClient;

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Apply any migrations in migrations/ that have not run yet. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(7212041)'); // one migrator at a time
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await client.query<{ name: string }>('SELECT name FROM schema_migrations')).rows.map((r) => r.name));
    const applied: string[] = [];
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await client.query('BEGIN');
      try {
        await client.query(readFileSync(MIGRATIONS_DIR + file, 'utf8'));
        await client.query('INSERT INTO schema_migrations(name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        applied.push(file);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
    return applied;
  } finally {
    await client.query('SELECT pg_advisory_unlock(7212041)').catch(() => {});
    client.release();
  }
}

export class PgRepo implements Repo {
  private readonly pool: pg.Pool;
  private readonly db: Queryable;
  private readonly inTx: boolean;

  constructor(pool: pg.Pool, db: Queryable = pool, inTx = false) {
    this.pool = pool;
    this.db = db;
    this.inTx = inTx;
  }

  static async connect(connectionString: string): Promise<PgRepo> {
    const pool = new pg.Pool({ connectionString, max: 10 });
    await migrate(pool);
    return new PgRepo(pool);
  }

  private async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<{ data: T }>(sql, params)).rows.map((r) => r.data);
  }
  private async one<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return (await this.rows<T>(sql, params))[0];
  }

  // ---- Accounts ----

  async createUser(u: User) {
    try {
      await this.db.query('INSERT INTO users(id, email, password_hash, created_at) VALUES ($1,$2,$3,$4)', [u.id, u.email, u.passwordHash, u.createdAt]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') throw new DuplicateError('email taken');
      throw e;
    }
  }
  private userSql = `SELECT jsonb_build_object('id', id, 'email', email, 'passwordHash', password_hash, 'createdAt', created_at) AS data FROM users`;
  async userByEmail(email: string) {
    return this.one<User>(`${this.userSql} WHERE email = $1`, [email]);
  }
  async user(id: string) {
    return this.one<User>(`${this.userSql} WHERE id = $1`, [id]);
  }
  async createSession(tokenHash: string, userId: string, expiresAt: Date) {
    await this.db.query('INSERT INTO sessions(token_hash, user_id, expires_at) VALUES ($1,$2,$3)', [tokenHash, userId, expiresAt]);
  }
  async sessionUserId(tokenHash: string, now: Date) {
    const r = await this.db.query<{ user_id: string }>('SELECT user_id FROM sessions WHERE token_hash = $1 AND expires_at > $2', [tokenHash, now]);
    return r.rows[0]?.user_id;
  }
  async deleteSession(tokenHash: string) {
    await this.db.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  // ---- Athletes ----

  async saveAthlete(a: Athlete) {
    await this.db.query(
      `INSERT INTO athletes(id, user_id, device_token_hash, data) VALUES ($1,$2,$3,$4)
       ON CONFLICT (id) DO UPDATE SET device_token_hash = EXCLUDED.device_token_hash, data = EXCLUDED.data`,
      [a.id, a.userId, a.deviceTokenHash ?? null, a],
    );
  }
  async athlete(id: string) {
    return this.one<Athlete>('SELECT data FROM athletes WHERE id = $1', [id]);
  }
  async athleteByUser(userId: string) {
    return this.one<Athlete>('SELECT data FROM athletes WHERE user_id = $1', [userId]);
  }
  async athleteByDeviceTokenHash(hash: string) {
    return this.one<Athlete>('SELECT data FROM athletes WHERE device_token_hash = $1', [hash]);
  }

  // ---- Provider links ----

  async saveLink(l: ProviderLink) {
    await this.withTx(async (db) => {
      await db.query('DELETE FROM provider_links WHERE provider = $1 AND (provider_user_id = $2 OR athlete_id = $3)', [l.provider, l.providerUserId, l.athleteId]);
      await db.query('INSERT INTO provider_links(provider, provider_user_id, athlete_id, data) VALUES ($1,$2,$3,$4)', [l.provider, l.providerUserId, l.athleteId, l]);
    });
  }
  async link(provider: LinkedProvider, providerUserId: string) {
    return this.one<ProviderLink>('SELECT data FROM provider_links WHERE provider = $1 AND provider_user_id = $2', [provider, providerUserId]);
  }
  async linkForAthlete(athleteId: string, provider: LinkedProvider) {
    return this.one<ProviderLink>('SELECT data FROM provider_links WHERE athlete_id = $1 AND provider = $2', [athleteId, provider]);
  }
  async deleteLink(provider: LinkedProvider, providerUserId: string) {
    await this.db.query('DELETE FROM provider_links WHERE provider = $1 AND provider_user_id = $2', [provider, providerUserId]);
  }

  // ---- Workouts ----

  async insertWorkout(w: Workout) {
    const r = await this.db.query(
      `INSERT INTO workouts(id, athlete_id, provider, external_id, start_time, data) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (provider, external_id) DO NOTHING`,
      [w.id, w.athleteId, w.provider, w.externalId, w.startTime, w],
    );
    return r.rowCount === 1;
  }
  async saveWorkout(w: Workout) {
    await this.db.query('UPDATE workouts SET data = $2 WHERE id = $1', [w.id, w]);
  }
  async workout(id: string) {
    return this.one<Workout>('SELECT data FROM workouts WHERE id = $1', [id]);
  }
  async workoutByExternal(provider: Workout['provider'], externalId: string) {
    return this.one<Workout>('SELECT data FROM workouts WHERE provider = $1 AND external_id = $2', [provider, externalId]);
  }
  async workouts(athleteId: string, opts: { since?: string; limit?: number } = {}) {
    return this.rows<Workout>(
      `SELECT data FROM workouts WHERE athlete_id = $1 AND ($2::timestamptz IS NULL OR start_time >= $2)
       ORDER BY start_time DESC LIMIT $3`,
      [athleteId, opts.since ?? null, opts.limit ?? 10_000],
    );
  }

  // ---- Plans ----

  async plan(athleteId: string) {
    return this.one<TrainingPlan>('SELECT data FROM plans WHERE athlete_id = $1', [athleteId]);
  }
  async savePlan(plan: TrainingPlan) {
    await this.db.query('INSERT INTO plans(athlete_id, data) VALUES ($1,$2) ON CONFLICT (athlete_id) DO UPDATE SET data = EXCLUDED.data', [plan.athleteId, plan]);
  }

  // ---- Check-ins ----

  async saveCheckIn(c: CheckIn) {
    await this.db.query(
      `INSERT INTO checkins(id, athlete_id, workout_id, status, created_at, data) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, data = EXCLUDED.data`,
      [c.id, c.athleteId, c.workoutId, c.status, c.createdAt, c],
    );
  }
  async checkIn(id: string) {
    return this.one<CheckIn>('SELECT data FROM checkins WHERE id = $1', [id]);
  }
  async checkins(athleteId: string, opts: { status?: CheckInStatus; limit?: number } = {}) {
    return this.rows<CheckIn>(
      `SELECT data FROM checkins WHERE athlete_id = $1 AND ($2::text IS NULL OR status = $2)
       ORDER BY created_at DESC LIMIT $3`,
      [athleteId, opts.status ?? null, opts.limit ?? 10_000],
    );
  }

  // ---- Web Push ----

  async savePushSubscription(s: PushSubscriptionRecord) {
    await this.db.query(
      `INSERT INTO push_subscriptions(endpoint, athlete_id, data) VALUES ($1,$2,$3)
       ON CONFLICT (endpoint) DO UPDATE SET athlete_id = EXCLUDED.athlete_id, data = EXCLUDED.data`,
      [s.endpoint, s.athleteId, s],
    );
  }
  async pushSubscriptions(athleteId: string) {
    return this.rows<PushSubscriptionRecord>('SELECT data FROM push_subscriptions WHERE athlete_id = $1', [athleteId]);
  }
  async deletePushSubscription(endpoint: string) {
    await this.db.query('DELETE FROM push_subscriptions WHERE endpoint = $1', [endpoint]);
  }

  // ---- OAuth ----

  async putOAuthState(s: OAuthState) {
    await this.db.query('INSERT INTO oauth_states(state, athlete_id, provider, data, expires_at) VALUES ($1,$2,$3,$4,$5)', [
      s.state,
      s.athleteId,
      s.provider,
      s,
      s.expiresAt,
    ]);
  }
  async takeOAuthState(state: string, now: Date) {
    await this.db.query('DELETE FROM oauth_states WHERE expires_at <= $1', [now]);
    return this.one<OAuthState>('DELETE FROM oauth_states WHERE state = $1 AND expires_at > $2 RETURNING data', [state, now]);
  }

  // ---- Transactions ----

  async withAthleteLock<T>(athleteId: string, fn: (repo: Repo) => Promise<T>): Promise<T> {
    if (this.inTx) return fn(this);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [athleteId]);
      const result = await fn(new PgRepo(this.pool, client, true));
      await client.query('COMMIT');
      return result;
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  private async withTx(fn: (db: Queryable) => Promise<void>) {
    if (this.inTx) return fn(this.db);
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await fn(client);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
  }

  async close() {
    if (!this.inTx) await this.pool.end();
  }
}
