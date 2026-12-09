import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { Auth } from './auth.ts';
import { EventBus, PgEventBus } from './events.ts';
import { Integrations, integrationConfigFromEnv } from './integrations/integrations.ts';
import { Worker } from './jobs.ts';
import { mailerFromEnv } from './mail.ts';
import { loadVapidKeys, Notifier, WebPushSender } from './push.ts';
import { MemoryRepo } from './repo/memory.ts';
import { PgRepo } from './repo/postgres.ts';
import type { Repo } from './repo/repo.ts';
import { Accounts } from './services/account.ts';
import { Coach } from './services/coach.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const env = process.env;
const port = Number(env.PORT ?? 8787);
const production = env.NODE_ENV === 'production';
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, '');
const dataDir = env.DATA_DIR ?? `${root}data`;
const HOUR = 3_600_000;

if (production && !env.DATABASE_URL) throw new Error('DATABASE_URL is required in production');
if (production && !env.SUPPORT_EMAIL) throw new Error('SUPPORT_EMAIL is required in production (shown to athletes; Strava requires it)');

// Storage and the event bus. With Postgres, any number of instances can run
// behind a load balancer: events fan out over LISTEN/NOTIFY, rate limits and
// jobs live in the database. The in-memory store is for one local process.
let repo: Repo;
let bus: EventBus;
if (env.DATABASE_URL) {
  const pg = await PgRepo.connect(env.DATABASE_URL);
  repo = pg;
  bus = await PgEventBus.start(pg);
} else {
  repo = new MemoryRepo(`${dataDir}/db.json`);
  bus = new EventBus();
}

const coach = new Coach(repo, bus);
const worker = new Worker(repo);
const integrations = new Integrations(coach, integrationConfigFromEnv(env, publicUrl), worker);
const mailer = mailerFromEnv(env, production);
const auth = new Auth(repo, { mailer, publicUrl });

// Hourly housekeeping on every instance; each step is idempotent, so
// instances running it at the same time do no harm.
async function maintenance() {
  try {
    const expired = await coach.expireStravaData();
    if (expired) console.log(`[maintenance] removed ${expired} Strava workouts past the 7-day cache window`);
    await repo.sweep(new Date(), new Date(Date.now() - 7 * 24 * HOUR));
  } catch (e) {
    console.error('[maintenance]', e);
  }
}
void maintenance();
const maintenanceTimer = setInterval(maintenance, HOUR);
maintenanceTimer.unref();

const vapid = loadVapidKeys(env, production ? null : `${dataDir}/vapid.json`);
if (vapid) {
  const notifier = new Notifier(repo, new WebPushSender(vapid));
  // Only on the instance where the event happened, so each push is sent once.
  bus.onPublish((e) => void notifier.onEvent(e).catch((err) => console.error('[push]', err)));
} else {
  console.warn('Web Push disabled: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY');
}

const handle = createApp({
  coach,
  auth,
  integrations,
  accounts: new Accounts(coach, integrations, mailer),
  webRoot: `${root}web`,
  garminSecret: env.GARMIN_WEBHOOK_SECRET,
  enableSimulator: env.ENABLE_SIMULATOR ? env.ENABLE_SIMULATOR === 'true' : !production,
  vapidPublicKey: vapid?.publicKey,
  secureCookies: publicUrl.startsWith('https://'),
  supportEmail: env.SUPPORT_EMAIL ?? 'support@example.com',
  trustProxy: env.TRUST_PROXY === 'true',
});

if (env.RUN_WORKER !== 'false') worker.start();

const server = createServer(handle).listen(port, () => {
  const connected = Object.entries(integrations.available()).filter(([, on]) => on).map(([p]) => p);
  console.log(`Stride Coach on ${publicUrl} (storage: ${env.DATABASE_URL ? 'postgres' : 'memory'}; integrations: ${connected.join(', ') || 'none'})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    clearInterval(maintenanceTimer);
    server.close();
    server.closeAllConnections(); // ends open SSE streams; browsers reconnect to another instance
    void worker
      .stop()
      .then(() => bus.close())
      .finally(() => repo.close().finally(() => process.exit(0)));
  });
}
