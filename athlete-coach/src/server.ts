import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { Auth } from './auth.ts';
import { EventBus } from './events.ts';
import { Integrations, integrationConfigFromEnv } from './integrations/integrations.ts';
import { loadVapidKeys, Notifier, WebPushSender } from './push.ts';
import { MemoryRepo } from './repo/memory.ts';
import { PgRepo } from './repo/postgres.ts';
import type { Repo } from './repo/repo.ts';
import { Coach } from './services/coach.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const env = process.env;
const port = Number(env.PORT ?? 8787);
const production = env.NODE_ENV === 'production';
const publicUrl = (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, '');
const dataDir = env.DATA_DIR ?? `${root}data`;

if (production && !env.DATABASE_URL) throw new Error('DATABASE_URL is required in production');

const repo: Repo = env.DATABASE_URL ? await PgRepo.connect(env.DATABASE_URL) : new MemoryRepo(`${dataDir}/db.json`);
const bus = new EventBus();
const coach = new Coach(repo, bus);
const integrations = new Integrations(coach, integrationConfigFromEnv(env, publicUrl));

const vapid = loadVapidKeys(env, production ? null : `${dataDir}/vapid.json`);
if (vapid) {
  const notifier = new Notifier(repo, new WebPushSender(vapid));
  bus.subscribe((e) => void notifier.onEvent(e).catch((err) => console.error('[push]', err)));
} else {
  console.warn('Web Push disabled: set VAPID_PUBLIC_KEY and VAPID_PRIVATE_KEY');
}

const handle = createApp({
  coach,
  auth: new Auth(repo),
  integrations,
  webRoot: `${root}web`,
  garminSecret: env.GARMIN_WEBHOOK_SECRET,
  enableSimulator: env.ENABLE_SIMULATOR ? env.ENABLE_SIMULATOR === 'true' : !production,
  vapidPublicKey: vapid?.publicKey,
  secureCookies: publicUrl.startsWith('https://'),
});

const server = createServer(handle).listen(port, () => {
  const connected = Object.entries(integrations.available()).filter(([, on]) => on).map(([p]) => p);
  console.log(`Stride Coach on ${publicUrl} (storage: ${env.DATABASE_URL ? 'postgres' : 'memory'}; integrations: ${connected.join(', ') || 'none'})`);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    server.close();
    void integrations.idle().finally(() => repo.close().finally(() => process.exit(0)));
  });
}
