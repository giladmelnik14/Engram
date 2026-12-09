// The same contract, run against the in-memory repo and (when
// TEST_DATABASE_URL is set) a real Postgres database.

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, describe, test } from 'node:test';
import pg from 'pg';
import { MemoryRepo } from '../src/repo/memory.ts';
import { migrate, PgRepo } from '../src/repo/postgres.ts';
import { DuplicateError, type Repo } from '../src/repo/repo.ts';
import type { Athlete, CheckIn, Workout } from '../src/types.ts';

const pgUrl = process.env.TEST_DATABASE_URL;

async function freshPg(): Promise<Repo> {
  const admin = new pg.Pool({ connectionString: pgUrl });
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const pool = new pg.Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` });
  await migrate(pool);
  return new PgRepo(pool);
}

const backends: Array<[string, () => Promise<Repo>]> = [['memory', async () => new MemoryRepo()]];
if (pgUrl) backends.push(['postgres', freshPg]);

for (const [name, make] of backends) {
  describe(`repo: ${name}`, () => {
    const opened: Repo[] = [];
    const repo = async () => {
      const r = await make();
      opened.push(r);
      return r;
    };
    after(async () => {
      for (const r of opened) await r.close();
    });

    async function seed(r: Repo) {
      const userId = randomUUID();
      await r.createUser({ id: userId, email: `${userId}@x.test`, passwordHash: 'h', createdAt: new Date().toISOString() });
      const athlete: Athlete = { id: randomUUID(), userId, name: 'A', timezone: 'UTC', links: {} };
      await r.saveAthlete(athlete);
      return athlete;
    }
    const workout = (athleteId: string, ext: string, start: string): Workout => ({
      id: randomUUID(), athleteId, provider: 'garmin', externalId: ext, sport: 'run', startTime: start, durationSec: 1800, receivedAt: start,
    });

    test('users, sessions and duplicate emails', async () => {
      const r = await repo();
      const a = await seed(r);
      const u = (await r.user(a.userId))!;
      assert.equal((await r.userByEmail(u.email))!.id, u.id);
      await assert.rejects(r.createUser({ ...u, id: randomUUID() }), DuplicateError);
      await r.createSession('h1', u.id, new Date(Date.now() + 60_000));
      assert.equal(await r.sessionUserId('h1', new Date()), u.id);
      assert.equal(await r.sessionUserId('h1', new Date(Date.now() + 120_000)), undefined, 'expired');
      await r.deleteSession('h1');
      assert.equal(await r.sessionUserId('h1', new Date()), undefined);
    });

    test('reads are copies; saves are explicit', async () => {
      const r = await repo();
      const a = await seed(r);
      const copy = (await r.athlete(a.id))!;
      copy.name = 'changed';
      assert.equal((await r.athlete(a.id))!.name, 'A');
      await r.saveAthlete({ ...copy, deviceTokenHash: 'dth' });
      assert.equal((await r.athleteByDeviceTokenHash('dth'))!.name, 'changed');
      assert.equal((await r.athleteByUser(a.userId))!.id, a.id);
    });

    test('workouts dedupe on provider + external id and sort newest first', async () => {
      const r = await repo();
      const a = await seed(r);
      assert.equal(await r.insertWorkout(workout(a.id, 'x1', '2026-12-01T06:00:00.000Z')), true);
      assert.equal(await r.insertWorkout(workout(a.id, 'x1', '2026-12-01T06:00:00.000Z')), false);
      await r.insertWorkout(workout(a.id, 'x2', '2026-12-05T06:00:00.000Z'));
      const list = await r.workouts(a.id);
      assert.deepEqual(list.map((w) => w.externalId), ['x2', 'x1']);
      assert.deepEqual((await r.workouts(a.id, { since: '2026-12-03T00:00:00Z' })).map((w) => w.externalId), ['x2']);
      assert.equal((await r.workoutByExternal('garmin', 'x1'))!.externalId, 'x1');
    });

    test('check-ins filter by status', async () => {
      const r = await repo();
      const a = await seed(r);
      const w = workout(a.id, 'c1', '2026-12-01T06:00:00.000Z');
      await r.insertWorkout(w);
      const c: CheckIn = { id: randomUUID(), athleteId: a.id, workoutId: w.id, createdAt: '2026-12-01T07:00:00.000Z', status: 'pending', questions: [] };
      await r.saveCheckIn(c);
      assert.equal((await r.checkins(a.id, { status: 'pending' })).length, 1);
      await r.saveCheckIn({ ...c, status: 'completed' });
      assert.equal((await r.checkins(a.id, { status: 'pending' })).length, 0);
      assert.equal((await r.checkIn(c.id))!.status, 'completed');
    });

    test('provider links: one per account and one per athlete+provider', async () => {
      const r = await repo();
      const a = await seed(r);
      const b = await seed(r);
      const base = { provider: 'garmin' as const, accessToken: 't', connectedAt: new Date().toISOString() };
      await r.saveLink({ ...base, providerUserId: 'g1', athleteId: a.id });
      await r.saveLink({ ...base, providerUserId: 'g1', athleteId: b.id }); // account moves to b
      assert.equal((await r.link('garmin', 'g1'))!.athleteId, b.id);
      assert.equal(await r.linkForAthlete(a.id, 'garmin'), undefined);
      await r.saveLink({ ...base, providerUserId: 'g2', athleteId: b.id }); // b relinks another account
      assert.equal(await r.link('garmin', 'g1'), undefined);
      await r.deleteLink('garmin', 'g2');
      assert.equal(await r.linkForAthlete(b.id, 'garmin'), undefined);
    });

    test('oauth state is single-use and expires', async () => {
      const r = await repo();
      const a = await seed(r);
      const now = new Date();
      await r.putOAuthState({ state: 's1', athleteId: a.id, provider: 'strava', expiresAt: new Date(now.getTime() + 60_000).toISOString() });
      await r.putOAuthState({ state: 's2', athleteId: a.id, provider: 'strava', expiresAt: new Date(now.getTime() - 1).toISOString() });
      assert.equal((await r.takeOAuthState('s1', now))!.athleteId, a.id);
      assert.equal(await r.takeOAuthState('s1', now), undefined);
      assert.equal(await r.takeOAuthState('s2', now), undefined);
    });

    test('athlete lock serializes read-modify-write', async () => {
      const r = await repo();
      const a = await seed(r);
      await r.savePlan({ id: 'p', athleteId: a.id, goal: { race: '5k', raceDate: '2027-01-01', daysPerWeek: 3, currentWeeklyMin: 60 }, createdAt: '', version: 0, weeks: [] });
      await Promise.all(
        Array.from({ length: 8 }, () =>
          r.withAthleteLock(a.id, async (tx) => {
            const p = (await tx.plan(a.id))!;
            await new Promise((res) => setTimeout(res, 2));
            p.version += 1;
            await tx.savePlan(p);
          }),
        ),
      );
      assert.equal((await r.plan(a.id))!.version, 8);
    });

    test('push subscriptions', async () => {
      const r = await repo();
      const a = await seed(r);
      const sub = { endpoint: 'https://fcm.googleapis.com/x', athleteId: a.id, keys: { p256dh: 'p', auth: 'a' }, createdAt: '' };
      await r.savePushSubscription(sub);
      await r.savePushSubscription(sub);
      assert.equal((await r.pushSubscriptions(a.id)).length, 1);
      await r.deletePushSubscription(sub.endpoint);
      assert.equal((await r.pushSubscriptions(a.id)).length, 0);
    });
  });
}
