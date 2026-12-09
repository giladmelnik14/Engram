// HTTP layer: webhooks from devices, a JSON API for the app, an SSE stream
// for live "workout finished" prompts, and the static PWA.

import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { ValidationError } from './engine/questions.ts';
import { parseApplePush } from './providers/apple.ts';
import { parseGarminPush } from './providers/garmin.ts';
import { Coach, ConflictError, NotFoundError } from './services/coach.ts';
import { simulateGarminPush, type SimScenario } from './simulator.ts';
import type { Goal, RaceDistance } from './types.ts';

export interface AppOptions {
  coach: Coach;
  webRoot: string;
  /** Shared secret Garmin must send as ?secret=… (recommended in production). */
  garminSecret?: string;
  enableSimulator: boolean;
}

type Handler = (req: IncomingMessage, res: ServerResponse, params: Record<string, string>, url: URL) => Promise<void> | void;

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

export function createApp(opts: AppOptions) {
  const { coach } = opts;
  const routes: Array<{ method: string; pattern: RegExp; keys: string[]; handler: Handler }> = [];
  const route = (method: string, path: string, handler: Handler) => {
    const keys: string[] = [];
    const pattern = new RegExp(`^${path.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)'))}$`);
    routes.push({ method, pattern, keys, handler });
  };

  // ---- Device webhooks ---------------------------------------------------

  route('POST', '/webhooks/garmin', async (req, res, _p, url) => {
    if (opts.garminSecret && !safeEqual(url.searchParams.get('secret') ?? '', opts.garminSecret)) {
      return json(res, 401, { error: 'bad secret' });
    }
    const results = coach.ingest(parseGarminPush(await body(req)));
    json(res, 200, { received: results.length });
  });

  route('POST', '/webhooks/apple', async (req, res) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const athlete = token ? coach.store.athleteByDeviceToken(token) : undefined;
    if (!athlete) return json(res, 401, { error: 'unknown device token' });
    const results = coach.ingest(parseApplePush(await body(req), athlete.id));
    json(res, 200, {
      received: results.length,
      checkIns: results.filter((r) => r.checkIn).map((r) => r.checkIn!.id),
    });
  });

  // ---- App API -------------------------------------------------------------

  /** The MVP is single-athlete: create a demo athlete on first visit. */
  route('GET', '/api/bootstrap', (_req, res) => {
    let athlete = coach.store.data.athletes[0];
    if (!athlete) {
      athlete = coach.createAthlete({ name: 'Demo Athlete', maxHr: 188, restingHr: 52 });
      athlete.links.garmin = `sim-${athlete.id.slice(0, 8)}`;
      coach.store.save();
    }
    json(res, 200, { athlete: publicAthlete(athlete), simulator: opts.enableSimulator });
  });

  route('GET', '/api/athletes/:id', (_req, res, p) => {
    json(res, 200, publicAthlete(coach.requireAthlete(p.id)));
  });

  route('PATCH', '/api/athletes/:id', async (req, res, p) => {
    const a = coach.requireAthlete(p.id);
    const b = (await body(req)) as Record<string, unknown>;
    if (typeof b.name === 'string' && b.name.trim()) a.name = b.name.trim().slice(0, 80);
    if (b.maxHr !== undefined) a.maxHr = intIn(b.maxHr, 120, 230, 'maxHr');
    if (b.restingHr !== undefined) a.restingHr = intIn(b.restingHr, 30, 100, 'restingHr');
    if (typeof b.garminUserId === 'string') a.links.garmin = b.garminUserId;
    coach.store.save();
    json(res, 200, publicAthlete(a));
  });

  route('GET', '/api/athletes/:id/device-token', (_req, res, p) => {
    json(res, 200, { deviceToken: coach.requireAthlete(p.id).deviceToken });
  });

  route('GET', '/api/athletes/:id/plan', (_req, res, p) => {
    coach.requireAthlete(p.id);
    json(res, 200, coach.store.plan(p.id) ?? null);
  });

  route('POST', '/api/athletes/:id/plan', async (req, res, p) => {
    const b = (await body(req)) as Record<string, unknown>;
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
      json(res, 201, coach.createPlan(p.id, goal));
    } catch (e) {
      if (e instanceof Error && /Race date/.test(e.message)) throw new ValidationError([e.message]);
      throw e;
    }
  });

  route('GET', '/api/athletes/:id/workouts', (_req, res, p) => {
    coach.requireAthlete(p.id);
    json(res, 200, coach.store.workouts(p.id).slice(0, 50));
  });

  route('GET', '/api/athletes/:id/checkins', (_req, res, p, url) => {
    coach.requireAthlete(p.id);
    const list = url.searchParams.get('status') === 'pending' ? coach.pendingCheckIns(p.id) : coach.store.checkins(p.id).slice(0, 50);
    json(res, 200, list.map((c) => ({ ...c, workout: coach.store.data.workouts.find((w) => w.id === c.workoutId) })));
  });

  route('GET', '/api/checkins/:id', (_req, res, p) => {
    const c = coach.checkIn(p.id);
    json(res, 200, { ...c, workout: coach.store.data.workouts.find((w) => w.id === c.workoutId) });
  });

  route('POST', '/api/checkins/:id/answers', async (req, res, p) => {
    json(res, 200, coach.submitCheckIn(p.id, (await body(req)) as Record<string, unknown>));
  });

  route('POST', '/api/athletes/:id/simulate', async (req, res, p) => {
    if (!opts.enableSimulator) return json(res, 404, { error: 'simulator disabled' });
    const athlete = coach.requireAthlete(p.id);
    const b = (await body(req)) as { scenario?: SimScenario };
    const payload = simulateGarminPush(athlete, coach.store.plan(athlete.id), b.scenario ?? 'as_planned', coach.now());
    const [result] = coach.ingest(parseGarminPush(payload));
    if (!result) return json(res, 409, { error: 'athlete has no Garmin link for the simulator' });
    json(res, 201, { workout: result.workout, checkIn: result.checkIn });
  });

  // ---- Live events (SSE) ---------------------------------------------------

  route('GET', '/api/athletes/:id/events', (req, res, p) => {
    coach.requireAthlete(p.id);
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write(': connected\n\n');
    const unsubscribe = coach.bus.subscribe((e) => {
      if (e.athleteId === p.id) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    });
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  // ---- Dispatcher ------------------------------------------------------------

  return async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.pattern.exec(url.pathname);
        if (!m) continue;
        const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        await r.handler(req, res, params, url);
        return;
      }
      if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return await serveStatic(opts.webRoot, url.pathname, res);
      json(res, 404, { error: 'not found' });
    } catch (e) {
      if (e instanceof ValidationError) return json(res, 400, { error: 'invalid input', details: e.errors });
      if (e instanceof NotFoundError) return json(res, 404, { error: e.message });
      if (e instanceof ConflictError) return json(res, 409, { error: e.message });
      if (e instanceof BodyError) return json(res, e.status, { error: e.message });
      console.error(e);
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
    }
  };
}

// ---- helpers -------------------------------------------------------------------

class BodyError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function body(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new BodyError(413, 'body too large');
    chunks.push(chunk as Buffer);
  }
  if (!size) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BodyError(400, 'body must be JSON');
  }
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function serveStatic(root: string, pathname: string, res: ServerResponse) {
  const rootAbs = resolve(root);
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = normalize(join(rootAbs, rel));
  if (!file.startsWith(rootAbs)) return json(res, 403, { error: 'forbidden' });
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
    res.end(data);
  } catch {
    // SPA fallback for client-side routes.
    const index = await readFile(join(rootAbs, 'index.html'));
    res.writeHead(200, { 'content-type': MIME['.html'] });
    res.end(index);
  }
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

function publicAthlete(a: { deviceToken: string }) {
  const { deviceToken: _t, ...rest } = a as Record<string, unknown> & { deviceToken: string };
  return rest;
}
