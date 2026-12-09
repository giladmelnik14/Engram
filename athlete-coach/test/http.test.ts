import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/app.ts';
import { Auth } from '../src/auth.ts';
import { EventBus } from '../src/events.ts';
import { Integrations, type FetchFn } from '../src/integrations/integrations.ts';
import { Worker } from '../src/jobs.ts';
import { ConsoleMailer } from '../src/mail.ts';
import { Notifier, type PushSender } from '../src/push.ts';
import { MemoryRepo } from '../src/repo/memory.ts';
import { Accounts } from '../src/services/account.ts';
import { Coach } from '../src/services/coach.ts';
import type { PushSubscriptionRecord } from '../src/types.ts';

// ---- A fake Garmin + Strava -------------------------------------------------------

const calls: Array<{ method: string; url: string; body?: string; auth?: string }> = [];
let garminPermissions = ['ACTIVITY_EXPORT', 'HEALTH_EXPORT'];
let stravaTokenExpiresAt = Math.floor(Date.parse('2027-01-01T00:00:00Z') / 1000);

const fakeFetch: FetchFn = async (input, init) => {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  const body = init?.body ? String(init.body) : undefined;
  const auth = (init?.headers as Record<string, string> | undefined)?.authorization;
  if (url.host === 'strava.test' && url.pathname === '/api/v3/athlete/activities') {
    calls.push({ method, url: url.toString(), body, auth });
    // Older activities, read for training load but never stored.
    return new Response(JSON.stringify(url.searchParams.get('page') === '1' ? stravaHistory : []), { status: 200 });
  }
  calls.push({ method, url: url.toString(), body, auth });
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
  const form = new URLSearchParams(body ?? '');

  if (url.host === 'garmin.test' && url.pathname === '/token') {
    if (form.get('grant_type') === 'authorization_code' && form.get('code') === 'good' && form.get('code_verifier')) {
      return json({ access_token: 'g-access', refresh_token: 'g-refresh', expires_in: 86400 });
    }
    if (form.get('grant_type') === 'refresh_token') return json({ access_token: 'g-access-2', refresh_token: 'g-refresh-2', expires_in: 86400 });
    return json({ error: 'invalid_grant' }, 400);
  }
  if (url.host === 'garmin.test' && url.pathname === '/wellness-api/rest/user/id') return json({ userId: 'garmin-user-42' });
  if (url.host === 'garmin.test' && url.pathname === '/wellness-api/rest/user/permissions') return json(garminPermissions);
  if (url.host === 'garmin.test' && url.pathname === '/wellness-api/rest/activities') {
    return json([{ summaryId: 'ping-1', activityType: 'RUNNING', startTimeInSeconds: Date.parse('2026-12-09T06:00:00Z') / 1000, durationInSeconds: 1800 }]);
  }
  if (url.host === 'garmin.test' && url.pathname === '/wellness-api/rest/user/registration') return new Response(null, { status: 204 });

  if (url.host === 'strava.test' && url.pathname === '/oauth/token') {
    if (form.get('grant_type') === 'authorization_code') {
      return json({ access_token: 's-access', refresh_token: 's-refresh', expires_at: stravaTokenExpiresAt, athlete: { id: 777 } });
    }
    if (form.get('grant_type') === 'refresh_token') return json({ access_token: 's-access-2', refresh_token: 's-refresh-2', expires_at: stravaTokenExpiresAt + 21600 });
  }
  const activity = /^\/api\/v3\/activities\/(\d+)$/.exec(url.pathname);
  if (url.host === 'strava.test' && activity && activity[1] !== '404') {
    const id = Number(activity[1]);
    return json({
      id, sport_type: 'TrailRun', start_date: '2026-12-09T15:00:00Z', elapsed_time: 3000, moving_time: 2900, distance: 8000, average_heartrate: 150.4,
      device_name: 'Garmin Forerunner 965',
    });
  }
  if (url.host === 'strava.test' && url.pathname === '/oauth/revoke') {
    const ok = auth === `Basic ${Buffer.from('sid:ssecret').toString('base64')}` && !!form.get('token');
    return json(ok ? {} : { error: 'unauthorized' }, ok ? 200 : 401);
  }
  return json({ error: 'not found' }, 404);
};

let stravaHistory: unknown[] = [];

const pushed: Array<{ sub: PushSubscriptionRecord; payload: string }> = [];
const fakePush: PushSender = {
  async send(sub, payload) {
    pushed.push({ sub, payload });
    return sub.endpoint.includes('gone') ? 'gone' : 'ok';
  },
};

// ---- Server --------------------------------------------------------------------------

let server: Server;
let base: string;
let repo: MemoryRepo;
let integrations: Integrations;
let worker: Worker;
const mailer = new ConsoleMailer(true);
const clock = { now: new Date('2026-12-09T18:00:00Z') };

before(async () => {
  repo = new MemoryRepo();
  const bus = new EventBus();
  const coach = new Coach(repo, bus, () => clock.now);
  worker = new Worker(repo, { now: () => clock.now });
  integrations = new Integrations(
    coach,
    {
      publicUrl: 'http://app.test',
      garmin: { clientId: 'gid', clientSecret: 'gsecret', authUrl: 'https://garmin.test/oauth2Confirm', tokenUrl: 'https://garmin.test/token', apiBase: 'https://garmin.test' },
      strava: {
        clientId: 'sid',
        clientSecret: 'ssecret',
        verifyToken: 'verify-me',
        subscriptionId: 9,
        authUrl: 'https://strava.test/oauth/authorize',
        tokenUrl: 'https://strava.test/oauth/token',
        revokeUrl: 'https://strava.test/oauth/revoke',
        apiBase: 'https://strava.test/api/v3',
      },
    },
    worker,
    fakeFetch,
  );
  const notifier = new Notifier(repo, fakePush);
  bus.onPublish((e) => void notifier.onEvent(e));
  const handle = createApp({
    coach,
    auth: new Auth(repo, { mailer, publicUrl: 'http://app.test', now: () => clock.now }),
    integrations,
    accounts: new Accounts(coach, integrations, mailer),
    supportEmail: 'help@stride.test',
    trustProxy: true,
    webRoot: fileURLToPath(new URL('../web', import.meta.url)),
    garminSecret: 's3cret',
    enableSimulator: true,
    vapidPublicKey: 'test-key',
    secureCookies: false,
  });
  server = createServer(handle);
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

/** A browser-ish client with its own cookie jar. */
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data: any = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { status: res.status, body: data, location: res.headers.get('location'), setCookie: set };
  };
  return { call, get cookie() { return cookie; } };
}

let n = 0;
async function signedUp(tz = 'UTC') {
  const c = client();
  const r = await c.call(
    'POST',
    '/api/auth/signup',
    { email: `runner${++n}@example.com`, password: 'correct horse battery', name: `Runner ${n}`, timezone: tz },
    { 'x-forwarded-for': `203.0.113.${n % 250}` },
  );
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { ...c, athleteId: r.body.athlete.id as string, email: `runner${n}@example.com` };
}

// ---- Accounts ------------------------------------------------------------------------

describe('accounts', () => {
  test('signup sets an httpOnly session cookie; logout ends it', async () => {
    const c = client();
    const r = await c.call('POST', '/api/auth/signup', { email: 'New@Example.com ', password: 'long enough pw', timezone: 'Europe/London' });
    assert.equal(r.status, 201);
    assert.match(r.setCookie!, /HttpOnly/);
    assert.match(r.setCookie!, /SameSite=Lax/);
    const me = await c.call('GET', '/api/me');
    assert.equal(me.body.email, 'new@example.com');
    assert.equal(me.body.athlete.timezone, 'Europe/London');
    assert.equal(me.body.vapidPublicKey, 'test-key');
    await c.call('POST', '/api/auth/logout', {});
    assert.equal((await c.call('GET', '/api/me')).status, 401);
  });

  test('rejects weak passwords, bad emails and duplicate accounts', async () => {
    const c = client();
    assert.equal((await c.call('POST', '/api/auth/signup', { email: 'a@b.co', password: 'short' })).status, 400);
    assert.equal((await c.call('POST', '/api/auth/signup', { email: 'nope', password: 'long enough pw' })).status, 400);
    const u = await signedUp();
    const dup = await c.call('POST', '/api/auth/signup', { email: u.email, password: 'long enough pw' });
    assert.equal(dup.status, 400);
    assert.match(dup.body.error, /already exists/);
  });

  test('login works, wrong passwords fail the same way as unknown emails, and attempts are limited', async () => {
    const u = await signedUp();
    const c = client();
    const wrong = await c.call('POST', '/api/auth/login', { email: u.email, password: 'wrong password!' });
    const unknown = await c.call('POST', '/api/auth/login', { email: 'ghost@example.com', password: 'wrong password!' });
    assert.equal(wrong.body.error, unknown.body.error);
    assert.equal((await c.call('POST', '/api/auth/login', { email: u.email, password: 'correct horse battery' })).status, 200);
    assert.equal((await c.call('GET', '/api/me')).status, 200);
    for (let i = 0; i < 10; i++) await c.call('POST', '/api/auth/login', { email: u.email, password: 'nope nope nope' });
    const limited = await c.call('POST', '/api/auth/login', { email: u.email, password: 'correct horse battery' });
    assert.match(limited.body.error, /Too many attempts/);
  });

  test('everything under /api/me needs a session', async () => {
    const c = client();
    for (const path of ['/api/me', '/api/me/plan', '/api/me/checkins', '/api/me/events']) assert.equal((await c.call('GET', path)).status, 401, path);
    assert.equal((await c.call('POST', '/api/me/simulate', {})).status, 401);
  });

  test('state-changing API calls must be JSON (CSRF guard)', async () => {
    const u = await signedUp();
    const res = await fetch(`${base}/api/me/plan`, { method: 'POST', headers: { cookie: u.cookie, 'content-type': 'application/x-www-form-urlencoded' }, body: 'race=5k' });
    assert.equal(res.status, 415);
  });

  test("one athlete cannot see or answer another's check-in", async () => {
    const a = await signedUp();
    const b = await signedUp();
    const sim = await a.call('POST', '/api/me/simulate', { scenario: 'as_planned' });
    const id = sim.body.checkIn.id;
    assert.equal((await b.call('GET', `/api/checkins/${id}`)).status, 404);
    assert.equal((await b.call('POST', `/api/checkins/${id}/answers`, { rpe: 3 })).status, 404);
    assert.equal((await b.call('GET', '/api/me/checkins?status=pending')).body.length, 0);
    assert.equal((await a.call('GET', '/api/me/checkins?status=pending')).body.length, 1);
  });
});

// ---- The coaching loop ------------------------------------------------------------------

test('full loop over HTTP: plan → simulated watch push → check-in → adjusted plan → push notification', async () => {
  const u = await signedUp();
  await u.call('POST', '/api/me/push-subscriptions', { endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: 'p', auth: 'a' } });
  assert.equal((await u.call('POST', '/api/me/plan', { race: 'ultra', raceDate: '2027-03-21', daysPerWeek: 5, currentWeeklyMin: 180 })).status, 400);
  assert.equal((await u.call('POST', '/api/me/plan', { race: 'half', raceDate: '2027-03-21', daysPerWeek: 5, currentWeeklyMin: 180 })).status, 201);

  pushed.length = 0;
  const sim = await u.call('POST', '/api/me/simulate', { scenario: 'as_planned' });
  assert.equal(sim.status, 201);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(pushed.length, 1);
  assert.match(JSON.parse(pushed[0].payload).url, new RegExp(sim.body.checkIn.id));

  const invalid = await u.call('POST', `/api/checkins/${sim.body.checkIn.id}/answers`, { rpe: 3 });
  assert.equal(invalid.status, 400);
  const done = await u.call('POST', `/api/checkins/${sim.body.checkIn.id}/answers`, {
    rpe: 4, completion: 'as_planned', legs: 2, pain: true, pain_location: 'knee', pain_severity: 7, pain_gait: true, sleep: 3, energy: 3,
  });
  assert.equal(done.status, 200);
  assert.ok(done.body.result.flags.includes('pain_significant'));
  assert.equal((await u.call('GET', '/api/me/plan')).body.version, 2);
});

test('push subscriptions only accept real push services; dead ones are pruned', async () => {
  const u = await signedUp();
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://169.254.169.254/latest', 'https://evil.example.com/fcm.googleapis.com', 'https://fcm.googleapis.com:8443/x']) {
    assert.equal((await u.call('POST', '/api/me/push-subscriptions', { endpoint, keys: { p256dh: 'p', auth: 'a' } })).status, 400, endpoint);
  }
  await u.call('POST', '/api/me/push-subscriptions', { endpoint: 'https://web.push.apple.com/gone-device', keys: { p256dh: 'p', auth: 'a' } });
  await u.call('POST', '/api/me/simulate', {});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await repo.pushSubscriptions(u.athleteId)).length, 0);
});

// ---- Apple Watch -----------------------------------------------------------------------

test('Apple webhook authenticates with a paired device token', async () => {
  const u = await signedUp();
  const workout = { workouts: [{ uuid: `hk-${u.athleteId}`, activityType: 'running', start: '2026-12-09T06:00:00Z', end: '2026-12-09T06:40:00Z', avgHr: 140 }] };
  const anon = client();
  assert.equal((await anon.call('POST', '/webhooks/apple', workout, { authorization: 'Bearer nope' })).status, 401);
  const { body } = await u.call('POST', '/api/me/device-token', {});
  const ok = await anon.call('POST', '/webhooks/apple', workout, { authorization: `Bearer ${body.deviceToken}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.checkIns.length, 1);
  assert.equal((await u.call('GET', '/api/me')).body.devicePaired, true);
  await u.call('DELETE', '/api/me/device-token', {});
  assert.equal((await anon.call('POST', '/webhooks/apple', workout, { authorization: `Bearer ${body.deviceToken}` })).status, 401, 'unpaired');
});

// ---- Garmin -------------------------------------------------------------------------------

describe('Garmin', () => {
  test('OAuth PKCE connect links the Garmin user, and pushes reach the athlete', async () => {
    const u = await signedUp();
    const start = await u.call('GET', '/api/me/connect/garmin');
    assert.equal(start.status, 302);
    const auth = new URL(start.location!);
    assert.equal(auth.host, 'garmin.test');
    assert.equal(auth.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(auth.searchParams.get('redirect_uri'), 'http://app.test/oauth/garmin/callback');
    const state = auth.searchParams.get('state')!;

    // Someone else cannot complete my flow.
    const intruder = await signedUp();
    const stolen = await intruder.call('GET', `/oauth/garmin/callback?code=good&state=${state}`);
    assert.match(decodeURIComponent(stolen.location!), /sign in to the account/);

    // The state was consumed by that attempt, so start again.
    const again = new URL((await u.call('GET', '/api/me/connect/garmin')).location!).searchParams.get('state')!;
    const cb = await u.call('GET', `/oauth/garmin/callback?code=good&state=${again}`);
    assert.equal(cb.location, '/?connected=garmin');
    const verifierSent = new URLSearchParams(calls.findLast((c) => c.url === 'https://garmin.test/token')!.body).get('code_verifier')!;
    assert.ok(verifierSent.length >= 43);
    assert.equal((await u.call('GET', '/api/me')).body.athlete.links.garmin, 'garmin-user-42');

    const anon = client();
    const payload = { activities: [{ userId: 'garmin-user-42', summaryId: 'g-push-1', activityType: 'RUNNING', startTimeInSeconds: Date.parse('2026-12-09T05:00:00Z') / 1000, durationInSeconds: 2400 }] };
    assert.equal((await anon.call('POST', '/webhooks/garmin', payload)).status, 401, 'secret required');
    const r = await anon.call('POST', '/webhooks/garmin?secret=s3cret', payload);
    assert.equal(r.body.received, 1);
    assert.equal((await u.call('GET', '/api/me/checkins?status=pending')).body.length, 1);
  });

  test('ping mode fetches from Garmin, and refuses callbacks to other hosts', async () => {
    const u = await signedUp();
    await repo.saveLink({ provider: 'garmin', providerUserId: 'ping-user', athleteId: u.athleteId, accessToken: 'tok', connectedAt: '' });
    const anon = client();
    await anon.call('POST', '/webhooks/garmin?secret=s3cret', {
      activities: [
        { userId: 'ping-user', callbackURL: 'https://garmin.test/wellness-api/rest/activities?uploadStartTimeInSeconds=1' },
        { userId: 'ping-user', callbackURL: 'https://internal.example/steal' },
      ],
    });
    await worker.drain();
    assert.ok(!calls.some((c) => c.url.startsWith('https://internal.example')));
    const pending = (await u.call('GET', '/api/me/checkins?status=pending')).body;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].workout.externalId, 'ping-1');
  });

  test('deregistration and disconnect remove the link', async () => {
    const u = await signedUp();
    await repo.saveLink({ provider: 'garmin', providerUserId: 'dereg-user', athleteId: u.athleteId, accessToken: 'tok', connectedAt: '' });
    await client().call('POST', '/webhooks/garmin?secret=s3cret', { deregistrations: [{ userId: 'dereg-user' }] });
    assert.equal(await repo.link('garmin', 'dereg-user'), undefined);

    await repo.saveLink({ provider: 'garmin', providerUserId: 'bye-user', athleteId: u.athleteId, accessToken: 'tok', connectedAt: '' });
    assert.equal((await u.call('DELETE', '/api/me/connect/garmin', {})).status, 200);
    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/user/registration') && c.auth === 'Bearer tok'));
    assert.equal(await repo.link('garmin', 'bye-user'), undefined);
  });

  test('expired tokens are refreshed before use', async () => {
    const u = await signedUp();
    await repo.saveLink({
      provider: 'garmin', providerUserId: 'stale-user', athleteId: u.athleteId, accessToken: 'old', refreshToken: 'r', expiresAt: '2026-12-01T00:00:00Z', connectedAt: '',
    });
    await client().call('POST', '/webhooks/garmin?secret=s3cret', { activities: [{ userId: 'stale-user', callbackURL: 'https://garmin.test/wellness-api/rest/activities' }] });
    await worker.drain();
    assert.equal(calls.findLast((c) => c.url.includes('/wellness-api/rest/activities'))!.auth, 'Bearer g-access-2');
    assert.equal((await repo.link('garmin', 'stale-user'))!.refreshToken, 'g-refresh-2');
  });
});

// ---- Strava ---------------------------------------------------------------------------------

describe('Strava', () => {
  test('subscription validation echoes the challenge only with our verify token', async () => {
    const anon = client();
    const ok = await anon.call('GET', '/webhooks/strava?hub.mode=subscribe&hub.verify_token=verify-me&hub.challenge=abc123');
    assert.deepEqual(ok.body, { 'hub.challenge': 'abc123' });
    assert.equal((await anon.call('GET', '/webhooks/strava?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x')).status, 403);
  });

  test('connect, receive an activity event, then deauthorize', async () => {
    const u = await signedUp('America/New_York');
    const state = new URL((await u.call('GET', '/api/me/connect/strava')).location!).searchParams.get('state')!;
    const denied = await u.call('GET', `/oauth/strava/callback?code=c&scope=read&state=${state}`);
    assert.match(decodeURIComponent(denied.location!), /permission to read your activities/);

    const state2 = new URL((await u.call('GET', '/api/me/connect/strava')).location!).searchParams.get('state')!;
    const cb = await u.call('GET', `/oauth/strava/callback?code=c&scope=read,activity:read_all&state=${state2}`);
    assert.equal(cb.location, '/?connected=strava');
    assert.equal((await u.call('GET', '/api/me')).body.athlete.links.strava, '777');

    const anon = client();
    // Wrong subscription id: ignored.
    await anon.call('POST', '/webhooks/strava', { object_type: 'activity', aspect_type: 'create', object_id: 5001, owner_id: 777, subscription_id: 1 });
    await worker.drain();
    assert.equal((await u.call('GET', '/api/me/checkins?status=pending')).body.length, 0);

    const ev = await anon.call('POST', '/webhooks/strava', { object_type: 'activity', aspect_type: 'create', object_id: 5001, owner_id: 777, subscription_id: 9 });
    assert.equal(ev.status, 200);
    await worker.drain();
    const pending = (await u.call('GET', '/api/me/checkins?status=pending')).body;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].workout.provider, 'strava');
    assert.equal(pending[0].workout.durationSec, 2900);

    await anon.call('POST', '/webhooks/strava', { object_type: 'athlete', aspect_type: 'update', object_id: 777, owner_id: 777, subscription_id: 9, updates: { authorized: 'false' } });
    await worker.drain();
    assert.equal(await repo.link('strava', '777'), undefined);
    assert.equal((await u.call('GET', '/api/me')).body.athlete.links.strava, undefined);
  });
});

// ---- Account lifecycle --------------------------------------------------------------------

const lastMailTo = (email: string) => mailer.sent.findLast((m) => m.to === email);
const tokenIn = (text: string, param: string) => new URL(/https?:\/\/\S+/.exec(text)![0]).searchParams.get(param)!;

describe('account lifecycle', () => {
  test('signups are limited per client address', async () => {
    const c = client();
    const ip = { 'x-forwarded-for': 'spoofed-by-client, 198.51.100.7' };
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await c.call('POST', '/api/auth/signup', { email: `burst${i}@example.com`, password: 'long enough pw' }, ip)).status;
    assert.equal(last, 400);
    const other = await c.call('POST', '/api/auth/signup', { email: 'burst-other@example.com', password: 'long enough pw' }, { 'x-forwarded-for': '198.51.100.8' });
    assert.equal(other.status, 201);
  });

  test('signup emails a verification link; it works once', async () => {
    const u = await signedUp();
    assert.equal((await u.call('GET', '/api/me')).body.emailVerified, false);
    const mail = lastMailTo(u.email)!;
    assert.match(mail.subject, /Confirm your email/);
    const token = tokenIn(mail.text, 'verify');
    assert.equal((await client().call('POST', '/api/auth/verify-email', { token })).status, 200);
    assert.equal((await u.call('GET', '/api/me')).body.emailVerified, true);
    assert.equal((await client().call('POST', '/api/auth/verify-email', { token })).status, 400, 'single use');
    assert.equal((await client().call('POST', '/api/auth/verify-email', { token: 'made-up' })).status, 400);
  });

  test('password reset: same answer for unknown emails, link expires, old sessions end', async () => {
    const u = await signedUp();
    const before = mailer.sent.length;
    const unknown = await client().call('POST', '/api/auth/forgot-password', { email: 'nobody@example.com' });
    assert.equal(unknown.status, 200);
    assert.equal(mailer.sent.length, before, 'no mail for unknown accounts');

    assert.equal((await client().call('POST', '/api/auth/forgot-password', { email: u.email.toUpperCase() })).status, 200);
    const mail = lastMailTo(u.email)!;
    assert.match(mail.subject, /Reset your/);
    const token = tokenIn(mail.text, 'reset');

    const browser = client();
    assert.equal((await browser.call('POST', '/api/auth/reset-password', { token, password: 'short' })).status, 400, 'weak password rejected');
    const ok = await browser.call('POST', '/api/auth/reset-password', { token, password: 'a brand new password' });
    assert.equal(ok.status, 200);
    assert.equal((await browser.call('GET', '/api/me')).status, 200, 'signed in by the reset');
    assert.equal((await u.call('GET', '/api/me')).status, 401, 'other sessions signed out');
    assert.equal((await client().call('POST', '/api/auth/login', { email: u.email, password: 'a brand new password' })).status, 200);
    assert.equal((await client().call('POST', '/api/auth/reset-password', { token, password: 'another new password' })).status, 400, 'single use');

    // Expired after an hour.
    await client().call('POST', '/api/auth/forgot-password', { email: u.email });
    const late = tokenIn(lastMailTo(u.email)!.text, 'reset');
    clock.now = new Date(clock.now.getTime() + 61 * 60_000);
    try {
      assert.equal((await client().call('POST', '/api/auth/reset-password', { token: late, password: 'too late password' })).status, 400);
    } finally {
      clock.now = new Date('2026-12-09T18:00:00Z');
    }
  });

  test('reset emails are rate limited per account', async () => {
    const u = await signedUp();
    const before = mailer.sent.filter((m) => m.to === u.email && /Reset/.test(m.subject)).length;
    for (let i = 0; i < 6; i++) await client().call('POST', '/api/auth/forgot-password', { email: u.email });
    const after = mailer.sent.filter((m) => m.to === u.email && /Reset/.test(m.subject)).length;
    assert.equal(after - before, 3);
  });

  test('export has the athlete data and no secrets', async () => {
    const u = await signedUp();
    await u.call('POST', '/api/me/plan', { race: '10k', raceDate: '2027-03-21', daysPerWeek: 4, currentWeeklyMin: 120 });
    await u.call('POST', '/api/me/simulate', {});
    await repo.saveLink({ provider: 'garmin', providerUserId: `exp-${u.athleteId}`, athleteId: u.athleteId, accessToken: 'secret-access', refreshToken: 'secret-refresh', connectedAt: '' });
    const res = await fetch(`${base}/api/me/export`, { headers: { cookie: u.cookie } });
    assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="stride-coach-export-/);
    const text = await res.text();
    const data = JSON.parse(text);
    assert.equal(data.account.email, u.email);
    assert.equal(data.workouts.length, 1);
    assert.equal(data.checkIns.length, 1);
    assert.ok(data.plan);
    assert.equal(data.connections[0].provider, 'garmin');
    for (const secret of ['secret-access', 'secret-refresh', 'scrypt$', 'passwordHash', 'deviceTokenHash']) assert.ok(!text.includes(secret), secret);
  });

  test('deleting the account needs the password, tells Garmin and Strava, removes everything and confirms by email', async () => {
    const u = await signedUp();
    await u.call('POST', '/api/me/simulate', {});
    await repo.saveLink({ provider: 'garmin', providerUserId: `del-g-${u.athleteId}`, athleteId: u.athleteId, accessToken: 'g-del', connectedAt: '' });
    await repo.saveLink({ provider: 'strava', providerUserId: `del-s-${u.athleteId}`, athleteId: u.athleteId, accessToken: 's-del', refreshToken: 's-del-refresh', connectedAt: '' });

    assert.equal((await u.call('DELETE', '/api/me', { password: 'wrong password!' })).status, 400);
    assert.equal((await u.call('DELETE', '/api/me', { password: 'correct horse battery' })).status, 200);

    assert.ok(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/user/registration') && c.auth === 'Bearer g-del'), 'Garmin deregistered');
    const revoke = calls.findLast((c) => c.url === 'https://strava.test/oauth/revoke')!;
    assert.equal(new URLSearchParams(revoke.body).get('token'), 's-del-refresh', 'Strava revoked');
    assert.equal(await repo.athlete(u.athleteId), undefined);
    assert.equal((await repo.workouts(u.athleteId)).length, 0);
    assert.equal(await repo.userByEmail(u.email), undefined);
    assert.equal((await u.call('GET', '/api/me')).status, 401);
    assert.match(lastMailTo(u.email)!.subject, /has been deleted/);
  });

  test('privacy policy names the support contact and includes Strava\'s usage-data statement', async () => {
    const res = await fetch(`${base}/privacy`);
    const html = await res.text();
    assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.ok(html.includes('help@stride.test'));
    assert.ok(!html.includes('{{SUPPORT_EMAIL}}'));
    assert.match(html, /Strava may monitor and collect usage data/);
    assert.equal((await fetch(`${base}/privacy.html`)).status, 200);
  });
});

// ---- Provider rules -----------------------------------------------------------------------

describe('provider rules', () => {
  test('Garmin: the token goes to the documented host by default, and missing activity permission is reported', async () => {
    const { integrationConfigFromEnv } = await import('../src/integrations/integrations.ts');
    const cfg = integrationConfigFromEnv({ GARMIN_CLIENT_ID: 'a', GARMIN_CLIENT_SECRET: 'b' }, 'https://x');
    assert.equal(cfg.garmin!.tokenUrl, 'https://connectapi.garmin.com/di-oauth2-service/oauth/token');
    assert.equal(cfg.garmin!.authUrl, 'https://connect.garmin.com/oauth2Confirm');

    const u = await signedUp();
    garminPermissions = ['HEALTH_EXPORT'];
    try {
      const state = new URL((await u.call('GET', '/api/me/connect/garmin')).location!).searchParams.get('state')!;
      assert.equal((await u.call('GET', `/oauth/garmin/callback?code=good&state=${state}`)).location, '/?connected=garmin');
      assert.equal((await u.call('GET', '/api/me')).body.garminMissingActivityPermission, true);
      await client().call('POST', '/webhooks/garmin?secret=s3cret', { userPermissionsChange: [{ userId: 'garmin-user-42', permissions: ['ACTIVITY_EXPORT'] }] });
      assert.equal((await u.call('GET', '/api/me')).body.garminMissingActivityPermission, false);
    } finally {
      garminPermissions = ['ACTIVITY_EXPORT', 'HEALTH_EXPORT'];
    }
  });

  test('Garmin tokens are refreshed 10 minutes before they expire', async () => {
    const u = await signedUp();
    await repo.saveLink({
      provider: 'garmin', providerUserId: 'soon-user', athleteId: u.athleteId, accessToken: 'soon', refreshToken: 'r',
      expiresAt: new Date(clock.now.getTime() + 9 * 60_000).toISOString(), connectedAt: '',
    });
    await client().call('POST', '/webhooks/garmin?secret=s3cret', { activities: [{ userId: 'soon-user', callbackURL: 'https://garmin.test/wellness-api/rest/activities?x=soon' }] });
    await worker.drain();
    assert.equal(calls.findLast((c) => c.url.includes('x=soon'))!.auth, 'Bearer g-access-2');
  });

  async function stravaAthlete(ownerId: number) {
    const u = await signedUp();
    await u.call('POST', '/api/me/plan', { race: 'half', raceDate: '2027-03-21', daysPerWeek: 7, currentWeeklyMin: 240 });
    await repo.saveLink({ provider: 'strava', providerUserId: String(ownerId), athleteId: u.athleteId, accessToken: 'sa', refreshToken: 'sr', expiresAt: '2027-06-01T00:00:00Z', connectedAt: '' });
    return u;
  }
  const stravaEvent = (owner: number, id: number, aspect: string) =>
    client().call('POST', '/webhooks/strava', { object_type: 'activity', aspect_type: aspect, object_id: id, owner_id: owner, subscription_id: 9, updates: {} });

  test('Strava: a deleted activity is removed with its check-in, and its session reopens', async () => {
    const u = await stravaAthlete(801);
    await stravaEvent(801, 6001, 'create');
    await worker.drain();
    const [w] = (await u.call('GET', '/api/me/workouts')).body;
    assert.equal(w.externalId, '6001');
    assert.equal(w.deviceName, 'Garmin Forerunner 965', 'kept for Garmin attribution');
    const session = (await u.call('GET', '/api/me/plan')).body.weeks.flatMap((wk: any) => wk.sessions).find((s: any) => s.workoutId === w.id);
    assert.equal(session.status, 'completed');

    await stravaEvent(801, 6001, 'delete');
    await worker.drain();
    assert.equal((await u.call('GET', '/api/me/workouts')).body.length, 0);
    assert.equal((await u.call('GET', '/api/me/checkins')).body.length, 0);
    const reopened = (await u.call('GET', '/api/me/plan')).body.weeks.flatMap((wk: any) => wk.sessions).find((s: any) => s.id === session.id);
    assert.equal(reopened.status, 'planned');
    assert.equal(reopened.workoutId, undefined);
  });

  test('Strava: activities that cannot be read are skipped, not retried forever', async () => {
    const u = await stravaAthlete(802);
    await stravaEvent(802, 404, 'create');
    assert.equal(await worker.drain(), 1);
    assert.equal((await u.call('GET', '/api/me/workouts')).body.length, 0);
  });

  test('Strava: disconnecting revokes with Basic auth and deletes Strava data', async () => {
    const u = await stravaAthlete(803);
    await stravaEvent(803, 6003, 'create');
    await worker.drain();
    assert.equal((await u.call('GET', '/api/me/workouts')).body.length, 1);
    assert.equal((await u.call('DELETE', '/api/me/connect/strava', {})).status, 200);
    const revoke = calls.findLast((c) => c.url === 'https://strava.test/oauth/revoke')!;
    assert.equal(revoke.auth, `Basic ${Buffer.from('sid:ssecret').toString('base64')}`);
    assert.equal(new URLSearchParams(revoke.body).get('token_type_hint'), 'refresh_token');
    assert.equal((await u.call('GET', '/api/me/workouts')).body.length, 0);
    assert.equal(await repo.link('strava', '803'), undefined);
  });

  test('Strava: revoking access on Strava deletes Strava data', async () => {
    const u = await stravaAthlete(804);
    await stravaEvent(804, 6004, 'create');
    await worker.drain();
    await client().call('POST', '/webhooks/strava', { object_type: 'athlete', aspect_type: 'update', object_id: 804, owner_id: 804, subscription_id: 9, updates: { authorized: 'false' } });
    await worker.drain();
    assert.equal((await u.call('GET', '/api/me/workouts')).body.length, 0);
  });

  test('Strava: older activities count towards training load without being stored', async () => {
    const u = await stravaAthlete(805);
    // Three weeks of easy runs, older than the 7-day cache.
    stravaHistory = Array.from({ length: 20 }, (_, i) => ({
      id: 90_000 + i, sport_type: 'Run', start_date: new Date(Date.parse('2026-12-08T07:00:00Z') - (i + 1) * 86_400_000).toISOString(), elapsed_time: 2700, moving_time: 2700,
    }));
    try {
      await stravaEvent(805, 6005, 'create');
      await worker.drain();
      const [pending] = (await u.call('GET', '/api/me/checkins?status=pending')).body;
      const done = await u.call('POST', `/api/checkins/${pending.id}/answers`, { rpe: 4, completion: 'as_planned', legs: 2, pain: false, sleep: 4, energy: 4 });
      assert.equal(done.status, 200);
      assert.ok(done.body.result.load.chronic28d > 0);
      assert.notEqual(done.body.result.load.acwr, undefined, 'enough history for a ratio');
      assert.ok(calls.some((c) => c.url.includes('/athlete/activities?after=')));
      assert.equal((await repo.workoutsFrom('strava', { athleteId: u.athleteId })).length, 1, 'history was not stored');
    } finally {
      stravaHistory = [];
    }
  });
});

// ---- Static ----------------------------------------------------------------------------------

test('static files: CSP on HTML, no path traversal', async () => {
  const index = await fetch(`${base}/`);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-security-policy') ?? '', /script-src 'self'/);
  const sneaky = await fetch(`${base}/%2e%2e/package.json`);
  assert.ok(!(await sneaky.text()).includes('"devDependencies"'));
});
