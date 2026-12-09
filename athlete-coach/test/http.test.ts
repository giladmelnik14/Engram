import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { EventBus } from '../src/events.ts';
import { Coach } from '../src/services/coach.ts';
import { Store } from '../src/store.ts';

let server: Server;
let base: string;
let coach: Coach;

before(async () => {
  coach = new Coach(new Store(null), new EventBus(), () => new Date('2026-12-09T18:00:00Z'));
  const handle = createApp({ coach, webRoot: fileURLToPath(new URL('../web', import.meta.url)), garminSecret: 's3cret', enableSimulator: true });
  server = createServer(handle);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text.startsWith('{') || text.startsWith('[') || text === 'null' ? JSON.parse(text) : text };
};

test('full loop over HTTP: plan → simulated watch push → check-in → adjusted plan', async () => {
  const boot = await call('GET', '/api/bootstrap');
  assert.equal(boot.status, 200);
  assert.ok(!('deviceToken' in boot.body.athlete), 'device token is not leaked by bootstrap');
  const id = boot.body.athlete.id;

  const bad = await call('POST', `/api/athletes/${id}/plan`, { race: 'ultra', raceDate: '2027-03-21', daysPerWeek: 5, currentWeeklyMin: 180 });
  assert.equal(bad.status, 400);

  const plan = await call('POST', `/api/athletes/${id}/plan`, { race: 'half', raceDate: '2027-03-21', daysPerWeek: 5, currentWeeklyMin: 180 });
  assert.equal(plan.status, 201);

  const sim = await call('POST', `/api/athletes/${id}/simulate`, { scenario: 'as_planned' });
  assert.equal(sim.status, 201);
  const pending = await call('GET', `/api/athletes/${id}/checkins?status=pending`);
  assert.equal(pending.body.length, 1);
  assert.equal(pending.body[0].workout.provider, 'garmin');

  const invalid = await call('POST', `/api/checkins/${sim.body.checkIn.id}/answers`, { rpe: 3 });
  assert.equal(invalid.status, 400);
  assert.ok(invalid.body.details.length > 0);

  const done = await call('POST', `/api/checkins/${sim.body.checkIn.id}/answers`, {
    rpe: 4, completion: 'as_planned', legs: 2, pain: true, pain_location: 'knee', pain_severity: 7, pain_gait: true, sleep: 3, energy: 3,
  });
  assert.equal(done.status, 200);
  assert.ok(done.body.result.flags.includes('pain_significant'));
  const after = await call('GET', `/api/athletes/${id}/plan`);
  assert.equal(after.body.version, 2);
});

test('Garmin webhook requires the shared secret', async () => {
  const payload = { activities: [] };
  assert.equal((await call('POST', '/webhooks/garmin', payload)).status, 401);
  assert.equal((await call('POST', '/webhooks/garmin?secret=s3cret', payload)).status, 200);
});

test('Apple webhook authenticates by device token', async () => {
  const athlete = coach.store.data.athletes[0];
  const workout = { workouts: [{ uuid: 'hk-1', activityType: 'running', start: '2026-12-10T06:00:00Z', end: '2026-12-10T06:40:00Z', avgHr: 140 }] };
  assert.equal((await call('POST', '/webhooks/apple', workout, { authorization: 'Bearer nope' })).status, 401);
  const ok = await call('POST', '/webhooks/apple', workout, { authorization: `Bearer ${athlete.deviceToken}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.checkIns.length, 1);
});

test('static files are served without path traversal', async () => {
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type') ?? '', /html/);
  const sneaky = await fetch(`${base}/%2e%2e/package.json`);
  assert.notEqual(await sneaky.text().then((t) => t.includes('"devDependencies"')), true);
  const bodyErr = await fetch(`${base}/api/checkins/x/answers`, { method: 'POST', body: '{not json' });
  assert.equal(bodyErr.status, 400);
});
