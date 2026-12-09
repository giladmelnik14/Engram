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

    test('user updates, email tokens and session sign-out', async () => {
      const r = await repo();
      const a = await seed(r);
      const u = (await r.user(a.userId))!;
      await r.updateUser({ ...u, passwordHash: 'h2', emailVerifiedAt: '2026-12-09T10:00:00.000Z' });
      const back = (await r.user(u.id))!;
      assert.equal(back.passwordHash, 'h2');
      assert.equal(Date.parse(back.emailVerifiedAt!), Date.parse('2026-12-09T10:00:00Z'));

      const now = new Date('2026-12-09T12:00:00Z');
      await r.putEmailToken({ hash: 'tok', userId: u.id, kind: 'reset', expiresAt: '2026-12-09T13:00:00Z' });
      assert.equal(await r.takeEmailToken('tok', 'verify', now), undefined, 'wrong kind');
      await r.putEmailToken({ hash: 'tok2', userId: u.id, kind: 'reset', expiresAt: '2026-12-09T13:00:00Z' });
      assert.equal((await r.takeEmailToken('tok2', 'reset', now))!.userId, u.id);
      assert.equal(await r.takeEmailToken('tok2', 'reset', now), undefined, 'single use');
      await r.putEmailToken({ hash: 'old', userId: u.id, kind: 'verify', expiresAt: '2026-12-09T11:00:00Z' });
      assert.equal(await r.takeEmailToken('old', 'verify', now), undefined, 'expired');

      await r.createSession('s1', u.id, new Date(Date.now() + 60_000));
      await r.createSession('s2', u.id, new Date(Date.now() + 60_000));
      await r.deleteSessionsForUser(u.id);
      assert.equal(await r.sessionUserId('s1', new Date()), undefined);
      assert.equal(await r.sessionUserId('s2', new Date()), undefined);
    });

    test('deleting a user removes everything that belongs to them', async () => {
      const r = await repo();
      const a = await seed(r);
      const keep = await seed(r);
      for (const x of [a, keep]) {
        const w = workout(x.id, `del-${x.id}`, '2026-12-01T06:00:00Z');
        await r.insertWorkout(w);
        await r.saveCheckIn({ id: randomUUID(), athleteId: x.id, workoutId: w.id, createdAt: w.startTime, status: 'pending', questions: [] });
        await r.saveLink({ provider: 'garmin', providerUserId: `g-${x.id}`, athleteId: x.id, accessToken: 't', connectedAt: '' });
        await r.savePushSubscription({ endpoint: `https://fcm.googleapis.com/${x.id}`, athleteId: x.id, keys: { p256dh: 'p', auth: 'a' }, createdAt: '' });
        await r.createSession(`s-${x.id}`, x.userId, new Date(Date.now() + 60_000));
      }
      await r.deleteUser(a.userId);
      assert.equal(await r.user(a.userId), undefined);
      assert.equal(await r.athlete(a.id), undefined);
      assert.equal((await r.workouts(a.id)).length, 0);
      assert.equal((await r.checkins(a.id)).length, 0);
      assert.equal(await r.link('garmin', `g-${a.id}`), undefined);
      assert.equal((await r.pushSubscriptions(a.id)).length, 0);
      assert.equal(await r.sessionUserId(`s-${a.id}`, new Date()), undefined);
      // The other athlete is untouched.
      assert.equal((await r.workouts(keep.id)).length, 1);
      assert.equal((await r.checkins(keep.id)).length, 1);
      assert.ok(await r.link('garmin', `g-${keep.id}`));
    });

    test('workouts by provider and receive time; deleting one takes its check-in', async () => {
      const r = await repo();
      const a = await seed(r);
      const old = { ...workout(a.id, 'old', '2026-12-01T06:00:00Z'), provider: 'strava' as const, receivedAt: '2026-12-01T07:00:00Z' };
      const fresh = { ...workout(a.id, 'fresh', '2026-12-08T06:00:00Z'), provider: 'strava' as const, receivedAt: '2026-12-08T07:00:00Z' };
      const garmin = workout(a.id, 'g', '2026-12-01T06:00:00Z');
      for (const w of [old, fresh, garmin]) await r.insertWorkout(w);
      await r.saveCheckIn({ id: 'c-old', athleteId: a.id, workoutId: old.id, createdAt: old.startTime, status: 'pending', questions: [] });

      assert.deepEqual((await r.workoutsFrom('strava', { receivedBefore: '2026-12-02T00:00:00Z' })).map((w) => w.externalId), ['old']);
      assert.equal((await r.workoutsFrom('strava', { athleteId: a.id })).length, 2);
      assert.equal((await r.checkInForWorkout(old.id))!.id, 'c-old');

      // A check-in can move to another copy of the workout.
      await r.saveCheckIn({ ...(await r.checkIn('c-old'))!, workoutId: garmin.id });
      await r.deleteWorkout(old.id);
      assert.equal((await r.checkIn('c-old'))!.workoutId, garmin.id, 'moved check-in survives');
      await r.deleteWorkout(garmin.id);
      assert.equal(await r.checkIn('c-old'), undefined, 'check-in goes with its workout');
      assert.equal(await r.workout(garmin.id), undefined);
    });

    test('rate limits count within a window and reset', async () => {
      const r = await repo();
      const t0 = new Date('2026-12-09T12:00:00Z');
      assert.equal(await r.hitRateLimit('k', 60_000, t0), 1);
      assert.equal(await r.hitRateLimit('k', 60_000, new Date(t0.getTime() + 1000)), 2);
      assert.equal(await r.hitRateLimit('k', 60_000, new Date(t0.getTime() + 61_000)), 1, 'new window');
      await r.resetRateLimit('k');
      assert.equal(await r.hitRateLimit('k', 60_000, new Date(t0.getTime() + 62_000)), 1);
      assert.equal(await r.hitRateLimit('other', 60_000, t0), 1);
    });

    test('jobs: claimed once until the lease ends, retried, given up', async () => {
      const r = await repo();
      const t0 = new Date('2030-01-01T00:00:00Z'); // after any default run_at
      await r.enqueueJob('a', { n: 1 });
      await r.enqueueJob('b', { n: 2 }, new Date('2030-01-01T01:00:00Z'));
      const j = (await r.claimJob(t0, 60_000))!;
      assert.equal(j.kind, 'a');
      assert.deepEqual(j.payload, { n: 1 });
      assert.equal(j.attempts, 1);
      assert.equal(await r.claimJob(t0, 60_000), undefined, 'leased, and b is not due');
      const again = (await r.claimJob(new Date(t0.getTime() + 61_000), 60_000))!;
      assert.equal(again.id, j.id, 'lease expired: claimable again');
      assert.equal(again.attempts, 2);
      await r.failJob(j.id, 'boom', new Date(t0.getTime() + 120_000));
      assert.equal(await r.claimJob(new Date(t0.getTime() + 100_000), 60_000), undefined, 'waiting for retry');
      const third = (await r.claimJob(new Date(t0.getTime() + 121_000), 60_000))!;
      assert.equal(third.id, j.id);
      await r.failJob(j.id, 'boom', null);
      const later = new Date('2030-01-01T02:00:00Z');
      assert.equal((await r.claimJob(later, 60_000))!.kind, 'b', 'failed job is not claimed');
      await r.completeJob((await r.claimJob(new Date('2030-01-01T03:00:00Z'), 1))?.id ?? '');
    });

    test('jobs: concurrent claims never hand out the same job', async () => {
      const r = await repo();
      for (let i = 0; i < 10; i++) await r.enqueueJob('k', { i });
      const now = new Date('2030-01-01T00:00:00Z');
      const claimed = await Promise.all(Array.from({ length: 15 }, () => r.claimJob(now, 60_000)));
      const ids = claimed.filter(Boolean).map((j) => j!.id);
      assert.equal(ids.length, 10);
      assert.equal(new Set(ids).size, 10);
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
