import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { EventBus, PgEventBus, type AppEvent } from '../src/events.ts';
import { PermanentJobError, Worker } from '../src/jobs.ts';
import { MemoryRepo } from '../src/repo/memory.ts';
import { migrate, PgRepo } from '../src/repo/postgres.ts';

test('worker retries failed jobs with backoff, then gives up', async () => {
  let now = new Date('2026-12-09T12:00:00Z');
  const repo = new MemoryRepo();
  const worker = new Worker(repo, { now: () => now, maxAttempts: 3 });
  let tries = 0;
  worker.register('flaky', async () => {
    tries++;
    throw new Error('provider down');
  });
  const errors = console.error;
  console.error = () => {};
  try {
    await worker.enqueue('flaky', {});
    assert.equal(await worker.drain(), 1);
    assert.equal(await worker.drain(), 0, 'waiting 30 s before retrying');
    now = new Date(now.getTime() + 31_000);
    await worker.drain();
    now = new Date(now.getTime() + 121_000);
    await worker.drain();
    assert.equal(tries, 3);
    now = new Date(now.getTime() + 24 * 3_600_000);
    assert.equal(await worker.drain(), 0, 'given up after 3 attempts');
  } finally {
    console.error = errors;
  }
});

test('permanent errors are not retried; successful jobs are removed', async () => {
  const repo = new MemoryRepo();
  const worker = new Worker(repo, { now: () => new Date('2026-12-09T12:00:00Z') });
  const seen: unknown[] = [];
  worker.register('bad', async () => {
    throw new PermanentJobError('never works');
  });
  worker.register('good', async (p) => void seen.push(p));
  const errors = console.error;
  console.error = () => {};
  try {
    await worker.enqueue('bad', {});
    await worker.enqueue('good', { n: 1 });
    assert.equal(await worker.drain(), 2);
    assert.deepEqual(seen, [{ n: 1 }]);
    assert.equal(await worker.drain(), 0);
  } finally {
    console.error = errors;
  }
  await assert.rejects(worker.enqueue('unknown', {}), /No handler/);
});

test('a started worker picks up new jobs straight away', async () => {
  const repo = new MemoryRepo();
  const worker = new Worker(repo, { pollMs: 60_000 });
  const done = new Promise<unknown>((resolve) => worker.register('k', async (p) => resolve(p)));
  worker.start();
  await worker.enqueue('k', { hello: 1 });
  assert.deepEqual(await done, { hello: 1 });
  await worker.stop();
});

test('in-process bus: subscribers see every event, publish hooks run once on the origin', () => {
  const bus = new EventBus();
  const all: AppEvent[] = [];
  const origin: AppEvent[] = [];
  bus.subscribe((e) => all.push(e));
  bus.onPublish((e) => origin.push(e));
  bus.publish({ type: 'plan.updated', athleteId: 'a', version: 2 });
  assert.equal(all.length, 1);
  assert.equal(origin.length, 1);
});

const pgUrl = process.env.TEST_DATABASE_URL;

test('Postgres bus: an event on one instance reaches the others; side effects run only where it happened', { skip: !pgUrl && 'set TEST_DATABASE_URL' }, async () => {
  const admin = new pg.Pool({ connectionString: pgUrl });
  const schema = `t_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  await admin.query(`CREATE SCHEMA ${schema}`);
  await admin.end();
  const instance = async () => {
    const pool = new pg.Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` });
    await migrate(pool);
    const repo = new PgRepo(pool);
    return { repo, bus: await PgEventBus.start(repo) };
  };
  const a = await instance();
  const b = await instance();
  try {
    const seenByB = new Promise<AppEvent>((resolve) => b.bus.subscribe(resolve));
    const seenByA = new Promise<AppEvent>((resolve) => a.bus.subscribe(resolve));
    const originB: AppEvent[] = [];
    b.bus.onPublish((e) => originB.push(e));
    const event: AppEvent = { type: 'workout.finished', athleteId: 'ath', workoutId: 'w', checkInId: 'c', title: 'Run · 40 min' };
    a.bus.publish(event);
    assert.deepEqual(await seenByB, event);
    assert.deepEqual(await seenByA, event, 'the origin streams it to its own browsers too');
    assert.equal(originB.length, 0);
  } finally {
    for (const x of [a, b]) {
      await x.bus.close();
      await x.repo.close();
    }
  }
});
