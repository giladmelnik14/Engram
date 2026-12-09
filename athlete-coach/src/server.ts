import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { EventBus } from './events.ts';
import { Coach } from './services/coach.ts';
import { Store } from './store.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const port = Number(process.env.PORT ?? 8787);
const production = process.env.NODE_ENV === 'production';

const store = new Store(process.env.DATA_FILE ?? `${root}data/db.json`);
const coach = new Coach(store, new EventBus());
const handle = createApp({
  coach,
  webRoot: `${root}web`,
  garminSecret: process.env.GARMIN_WEBHOOK_SECRET,
  enableSimulator: process.env.ENABLE_SIMULATOR ? process.env.ENABLE_SIMULATOR === 'true' : !production,
});

createServer(handle).listen(port, () => {
  console.log(`Athlete Coach running at http://localhost:${port}`);
});
