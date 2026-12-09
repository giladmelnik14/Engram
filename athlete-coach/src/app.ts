// HTTP layer: device webhooks, accounts, the athlete API (always scoped to the
// signed-in athlete), OAuth callbacks, live events (SSE) and the static PWA.

import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { Auth, AuthError, readCookie, SESSION_COOKIE, sessionCookie } from './auth.ts';
import { isValidTimeZone } from './engine/dates.ts';
import { ValidationError } from './engine/questions.ts';
import { GARMIN_ACTIVITY_PERMISSION, IntegrationError, type Integrations } from './integrations/integrations.ts';
import { parseApplePush } from './providers/apple.ts';
import { parseGarminPush } from './providers/garmin.ts';
import { isAllowedPushEndpoint } from './push.ts';
import type { Accounts } from './services/account.ts';
import { Coach, ConflictError, NotFoundError, workoutTitle } from './services/coach.ts';
import { simulateGarminPush, type SimScenario } from './simulator.ts';
import type { Athlete, Goal, LinkedProvider, RaceDistance } from './types.ts';

export interface AppOptions {
  coach: Coach;
  auth: Auth;
  integrations: Integrations;
  accounts: Accounts;
  webRoot: string;
  /** Shown in the app and privacy policy (Strava requires a support contact). */
  supportEmail: string;
  /** Behind a load balancer: take the client IP from X-Forwarded-For. */
  trustProxy?: boolean;
  /** Shared secret Garmin must send as ?secret=… (recommended in production). */
  garminSecret?: string;
  enableSimulator: boolean;
  vapidPublicKey?: string;
  /** Set the Secure flag on cookies (serve over HTTPS). */
  secureCookies: boolean;
}

type Ctx = { req: IncomingMessage; res: ServerResponse; params: Record<string, string>; url: URL };
type Handler = (ctx: Ctx) => Promise<void> | void;

const MAX_BODY = 1_000_000;
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
  '.png': 'image/png',
};
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'same-origin',
  'x-frame-options': 'DENY',
};
const CSP = "default-src 'self'; img-src 'self' data:; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

export function createApp(opts: AppOptions) {
  const { coach, auth, integrations, accounts } = opts;
  const clientIp = (req: IncomingMessage): string => {
    if (opts.trustProxy) {
      const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((h) => h.trim()).filter(Boolean);
      if (hops.length) return hops[hops.length - 1]; // appended by our own proxy
    }
    return req.socket.remoteAddress ?? '';
  };
  const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler }> = [];
  const route = (method: string, path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
    routes.push({ method, pattern, keys, handler });
  };

  /** The signed-in athlete, or a 401. */
  const me = async (req: IncomingMessage): Promise<Athlete> => {
    const userId = await auth.userIdFor(req);
    const athlete = userId ? await coach.repo.athleteByUser(userId) : undefined;
    if (!athlete) throw new HttpError(401, 'Please sign in');
    return athlete;
  };

  // ---- Device webhooks ---------------------------------------------------

  route('POST', '/webhooks/garmin', async ({ req, res, url }) => {
    if (opts.garminSecret && !safeEqual(url.searchParams.get('secret') ?? '', opts.garminSecret)) throw new HttpError(401, 'bad secret');
    json(res, 200, { received: await integrations.handleGarminWebhook(await body(req)) });
  });

  route('GET', '/webhooks/strava', ({ res, url }) => {
    const ok = integrations.stravaChallenge(url.searchParams);
    if (!ok) throw new HttpError(403, 'verification failed');
    json(res, 200, ok);
  });

  route('POST', '/webhooks/strava', async ({ req, res }) => {
    await integrations.acceptStravaEvent(await body(req));
    json(res, 200, { ok: true });
  });

  route('POST', '/webhooks/apple', async ({ req, res }) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const athlete = await coach.athleteByDeviceToken(token);
    if (!athlete) throw new HttpError(401, 'unknown device token');
    const results = await coach.ingest(parseApplePush(await body(req), athlete.id));
    json(res, 200, {
      received: results.length,
      checkIns: results.filter((r) => r.checkIn).map((r) => ({ id: r.checkIn!.id, title: workoutTitle(r.workout) })),
    });
  });

  // ---- Accounts -----------------------------------------------------------

  route('POST', '/api/auth/signup', async ({ req, res }) => {
    const b = await jsonBody(req);
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 80) : 'Athlete';
    const timezone = isValidTimeZone(b.timezone) ? b.timezone : 'UTC';
    const user = await auth.signup(b.email, b.password, clientIp(req));
    const athlete = await coach.createAthlete({ userId: user.id, name, timezone });
    await startSession(res, user.id);
    json(res, 201, { athlete: publicAthlete(athlete) });
  });

  route('POST', '/api/auth/login', async ({ req, res }) => {
    const b = await jsonBody(req);
    const user = await auth.login(b.email, b.password, clientIp(req));
    await startSession(res, user.id);
    json(res, 200, { ok: true });
  });

  route('POST', '/api/auth/logout', async ({ req, res }) => {
    await auth.endSession(readCookie(req, SESSION_COOKIE));
    res.setHeader('set-cookie', sessionCookie('', 0, opts.secureCookies));
    json(res, 200, { ok: true });
  });

  route('POST', '/api/auth/verify-email', async ({ req, res }) => {
    const b = await jsonBody(req);
    await auth.verifyEmail(b.token);
    json(res, 200, { ok: true });
  });

  route('POST', '/api/auth/forgot-password', async ({ req, res }) => {
    const b = await jsonBody(req);
    await auth.requestPasswordReset(b.email, clientIp(req));
    json(res, 200, { ok: true }); // same answer whether or not the account exists
  });

  route('POST', '/api/auth/reset-password', async ({ req, res }) => {
    const b = await jsonBody(req);
    const user = await auth.resetPassword(b.token, b.password);
    await startSession(res, user.id);
    json(res, 200, { ok: true });
  });

  async function startSession(res: ServerResponse, userId: string) {
    const { token, maxAgeSec } = await auth.startSession(userId);
    res.setHeader('set-cookie', sessionCookie(token, maxAgeSec, opts.secureCookies));
  }

  // ---- The signed-in athlete ------------------------------------------------

  route('GET', '/api/me', async ({ req, res }) => {
    const a = await me(req);
    const user = await coach.repo.user(a.userId);
    const garmin = await coach.repo.linkForAthlete(a.id, 'garmin');
    json(res, 200, {
      athlete: publicAthlete(a),
      email: user?.email,
      emailVerified: !!user?.emailVerifiedAt,
      supportEmail: opts.supportEmail,
      // Garmin lets users untick activity sharing; without it no workouts arrive.
      garminMissingActivityPermission: !!garmin?.permissions && !garmin.permissions.includes(GARMIN_ACTIVITY_PERMISSION),
      simulator: opts.enableSimulator,
      integrations: integrations.available(),
      vapidPublicKey: opts.vapidPublicKey ?? null,
      devicePaired: !!a.deviceTokenHash,
    });
  });

  route('PATCH', '/api/me', async ({ req, res }) => {
    const { id } = await me(req);
    const b = await jsonBody(req);
    const updated = await coach.repo.withAthleteLock(id, async (repo) => {
      const a = (await repo.athlete(id))!;
      if (typeof b.name === 'string' && b.name.trim()) a.name = b.name.trim().slice(0, 80);
      if (b.maxHr !== undefined) a.maxHr = intIn(b.maxHr, 120, 230, 'maxHr');
      if (b.restingHr !== undefined) a.restingHr = intIn(b.restingHr, 30, 100, 'restingHr');
      if (b.timezone !== undefined) {
        if (!isValidTimeZone(b.timezone)) throw new ValidationError(['timezone must be an IANA time zone']);
        a.timezone = b.timezone;
      }
      await repo.saveAthlete(a);
      return a;
    });
    json(res, 200, publicAthlete(updated));
  });

  route('POST', '/api/me/verification-email', async ({ req, res }) => {
    const a = await me(req);
    const user = await coach.repo.user(a.userId);
    if (user) await auth.sendVerification(user);
    json(res, 200, { ok: true });
  });

  route('GET', '/api/me/export', async ({ req, res }) => {
    const a = await me(req);
    const data = await accounts.export(a.userId);
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'content-disposition': `attachment; filename="stride-coach-export-${coach.now().toISOString().slice(0, 10)}.json"`,
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(data, null, 2));
  });

  route('DELETE', '/api/me', async ({ req, res }) => {
    const a = await me(req);
    const b = await jsonBody(req);
    await auth.confirmPassword(a.userId, b.password, clientIp(req));
    await accounts.delete(a.userId);
    res.setHeader('set-cookie', sessionCookie('', 0, opts.secureCookies));
    json(res, 200, { ok: true });
  });

  /** Issue a token for the iPhone app (rotates any previous one). The app calls this itself after sign-in. */
  route('POST', '/api/me/device-token', async ({ req, res }) => {
    const a = await me(req);
    json(res, 201, { deviceToken: await coach.pairDevice(a.id) });
  });

  route('DELETE', '/api/me/device-token', async ({ req, res }) => {
    const { id } = await me(req);
    await coach.repo.withAthleteLock(id, async (repo) => {
      const a = (await repo.athlete(id))!;
      delete a.deviceTokenHash;
      await repo.saveAthlete(a);
    });
    json(res, 200, { ok: true });
  });

  route('GET', '/api/me/plan', async ({ req, res }) => {
    const a = await me(req);
    json(res, 200, (await coach.repo.plan(a.id)) ?? null);
  });

  route('POST', '/api/me/plan', async ({ req, res }) => {
    const a = await me(req);
    const b = await jsonBody(req);
    const races: RaceDistance[] = ['5k', '10k', 'half', 'marathon'];
    if (!races.includes(b.race as RaceDistance)) throw new ValidationError([`race must be one of ${races.join(', ')}`]);
    if (typeof b.raceDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.raceDate)) throw new ValidationError(['raceDate must be YYYY-MM-DD']);
    const goal: Goal = {
      race: b.race as RaceDistance,
      raceDate: b.raceDate,
      daysPerWeek: intIn(b.daysPerWeek, 3, 7, 'daysPerWeek'),
      currentWeeklyMin: intIn(b.currentWeeklyMin, 0, 1200, 'currentWeeklyMin'),
    };
    try {
      json(res, 201, await coach.createPlan(a.id, goal));
    } catch (e) {
      if (e instanceof Error && /Race date/.test(e.message)) throw new ValidationError([e.message]);
      throw e;
    }
  });

  route('GET', '/api/me/workouts', async ({ req, res }) => {
    const a = await me(req);
    json(res, 200, (await coach.repo.workouts(a.id, { limit: 50 })).filter((w) => !w.duplicateOf));
  });

  route('GET', '/api/me/checkins', async ({ req, res, url }) => {
    const a = await me(req);
    const list = url.searchParams.get('status') === 'pending' ? await coach.pendingCheckIns(a.id) : await coach.repo.checkins(a.id, { limit: 30 });
    json(res, 200, await Promise.all(list.map(async (c) => ({ ...c, workout: await coach.repo.workout(c.workoutId) }))));
  });

  const ownCheckIn = async (req: IncomingMessage, id: string) => {
    const a = await me(req);
    const c = await coach.repo.checkIn(id);
    if (!c || c.athleteId !== a.id) throw new NotFoundError('No such check-in');
    return c;
  };

  route('GET', '/api/checkins/:id', async ({ req, res, params }) => {
    const c = await ownCheckIn(req, params.id);
    json(res, 200, { ...c, workout: await coach.repo.workout(c.workoutId) });
  });

  route('POST', '/api/checkins/:id/answers', async ({ req, res, params }) => {
    await ownCheckIn(req, params.id);
    json(res, 200, await coach.submitCheckIn(params.id, await jsonBody(req)));
  });

  route('POST', '/api/me/simulate', async ({ req, res }) => {
    if (!opts.enableSimulator) throw new HttpError(404, 'simulator disabled');
    const athlete = await me(req);
    const b = await jsonBody(req);
    const payload = simulateGarminPush(athlete, await coach.repo.plan(athlete.id), (b.scenario as SimScenario) ?? 'as_planned', coach.now());
    // Real Garmin parser, then routed straight to this athlete.
    const incoming = parseGarminPush(payload).map((w) => ({ ...w, provider: 'simulator' as const, providerUserId: undefined, athleteId: athlete.id }));
    const [result] = await coach.ingest(incoming);
    json(res, 201, { workout: result?.workout, checkIn: result?.checkIn });
  });

  // ---- Push subscriptions ----------------------------------------------------

  route('POST', '/api/me/push-subscriptions', async ({ req, res }) => {
    const a = await me(req);
    const b = await jsonBody(req);
    const keys = b.keys as { p256dh?: unknown; auth?: unknown } | undefined;
    if (!isAllowedPushEndpoint(b.endpoint) || typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string') {
      throw new ValidationError(['not a valid push subscription']);
    }
    await coach.repo.savePushSubscription({
      endpoint: b.endpoint,
      athleteId: a.id,
      keys: { p256dh: keys.p256dh.slice(0, 200), auth: keys.auth.slice(0, 200) },
      createdAt: coach.now().toISOString(),
    });
    json(res, 201, { ok: true });
  });

  route('DELETE', '/api/me/push-subscriptions', async ({ req, res }) => {
    const a = await me(req);
    const b = await jsonBody(req);
    const subs = await coach.repo.pushSubscriptions(a.id);
    if (subs.some((s) => s.endpoint === b.endpoint)) await coach.repo.deletePushSubscription(b.endpoint as string);
    json(res, 200, { ok: true });
  });

  // ---- Connected accounts ------------------------------------------------------

  const provider = (p: string): LinkedProvider => {
    if (p !== 'garmin' && p !== 'strava') throw new NotFoundError('Unknown provider');
    return p;
  };

  // A plain GET so the app can link to it; the OAuth state binds the flow to this athlete.
  route('GET', '/api/me/connect/:provider', async ({ req, res, params }) => {
    const a = await me(req);
    redirect(res, await integrations.startConnect(a.id, provider(params.provider)));
  });

  route('DELETE', '/api/me/connect/:provider', async ({ req, res, params }) => {
    const a = await me(req);
    await integrations.disconnect(a.id, provider(params.provider));
    json(res, 200, { ok: true });
  });

  route('GET', '/oauth/:provider/callback', async ({ req, res, params, url }) => {
    const p = provider(params.provider);
    const userId = await auth.userIdFor(req);
    const athlete = userId ? await coach.repo.athleteByUser(userId) : undefined;
    try {
      await integrations.finishConnect(p, url.searchParams, athlete?.id);
      redirect(res, `/?connected=${p}`);
    } catch (e) {
      if (!(e instanceof IntegrationError)) console.error(e);
      const msg = e instanceof IntegrationError ? e.message : 'Something went wrong connecting your account.';
      redirect(res, `/?connect_error=${encodeURIComponent(msg)}`);
    }
  });

  // ---- Live events (SSE) ---------------------------------------------------------

  route('GET', '/api/me/events', async ({ req, res }) => {
    const a = await me(req);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
    const unsubscribe = coach.bus.subscribe((e) => {
      if (e.athleteId === a.id) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  route('GET', '/healthz', ({ res }) => json(res, 200, { ok: true }));

  const privacyPage: Handler = async ({ res }) => {
    const html = (await readFile(join(opts.webRoot, 'privacy.html'), 'utf8')).replaceAll('{{SUPPORT_EMAIL}}', escapeHtml(opts.supportEmail));
    res.writeHead(200, { 'content-type': MIME['.html'], 'content-security-policy': CSP });
    res.end(html);
  };
  route('GET', '/privacy', privacyPage);
  route('GET', '/privacy.html', privacyPage);

  // ---- Dispatcher ----------------------------------------------------------------

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    try {
      // CSRF: state-changing API calls must be JSON, which a cross-site form
      // cannot send without a CORS preflight (and we allow no cross-origin).
      if (url.pathname.startsWith('/api/') && !['GET', 'HEAD'].includes(req.method ?? '') && !isJson(req)) {
        throw new HttpError(415, 'Send JSON (content-type: application/json)');
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        await r.handler({ req, res, params, url });
        return;
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return await serveStatic(opts.webRoot, url.pathname, res);
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (res.headersSent) return void res.end();
      if (e instanceof ValidationError) return json(res, 400, { error: 'invalid input', details: e.errors });
      if (e instanceof AuthError) return json(res, 400, { error: e.message });
      if (e instanceof IntegrationError) return json(res, 400, { error: e.message });
      if (e instanceof NotFoundError) return json(res, 404, { error: e.message });
      if (e instanceof ConflictError) return json(res, 409, { error: e.message });
      if (e instanceof HttpError) return json(res, e.status, { error: e.message });
      console.error(e);
      json(res, 500, { error: 'internal error' });
    }
  };
}

// ---- helpers ---------------------------------------------------------------------

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const isJson = (req: IncomingMessage) => /^application\/json\b/i.test(req.headers['content-type'] ?? '');

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'body must be JSON');
  }
}

async function jsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const b = await body(req);
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'body must be a JSON object');
  return b as Record<string, unknown>;
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function redirect(res: ServerResponse, location: string) {
  res.writeHead(302, { location, 'cache-control': 'no-store' });
  res.end();
}

async function serveStatic(root: string, pathname: string, res: ServerResponse) {
  const rootAbs = resolve(root);
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = normalize(join(rootAbs, rel));
  if (!file.startsWith(rootAbs)) return json(res, 403, { error: 'forbidden' });
  let data: Buffer;
  let type: string;
  try {
    data = await readFile(file);
    type = MIME[extname(file)] ?? 'application/octet-stream';
  } catch {
    data = await readFile(join(rootAbs, 'index.html')); // SPA fallback
    type = MIME['.html'];
  }
  const headers: Record<string, string> = { 'content-type': type };
  if (type.startsWith('text/html')) headers['content-security-policy'] = CSP;
  if (file.endsWith('sw.js')) headers['cache-control'] = 'no-cache';
  res.writeHead(200, headers);
  res.end(data);
}

function intIn(v: unknown, min: number, max: number, name: string): number {
  const n = typeof v === 'string' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw new ValidationError([`${name} must be a whole number from ${min} to ${max}`]);
  return n;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function publicAthlete(a: Athlete) {
  const { deviceTokenHash: _h, ...rest } = a;
  return rest;
}
