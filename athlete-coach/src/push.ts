// Web Push: notifies the athlete's phone when a workout finishes, even when
// the app is closed. Uses VAPID; keys come from env, or are generated once and
// kept in the data directory for local development.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { Agent } from 'node:https';
import { dirname } from 'node:path';
import * as webpush from 'web-push';
import type { AppEvent } from './events.ts';
import type { Repo } from './repo/repo.ts';
import type { PushSubscriptionRecord } from './types.ts';

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushSender {
  /** Returns 'gone' when the subscription no longer exists and should be dropped. */
  send(sub: PushSubscriptionRecord, payload: string): Promise<'ok' | 'gone'>;
}

/** Push services browsers actually use. We only POST to these (no SSRF via a fake endpoint). */
const PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];

export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== 'string' || endpoint.length > 2000) return false;
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

export function loadVapidKeys(env: NodeJS.ProcessEnv, devKeyFile: string | null): VapidKeys | undefined {
  const subject = env.VAPID_SUBJECT ?? 'mailto:admin@example.com';
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject };
  if (!devKeyFile) return undefined;
  if (existsSync(devKeyFile)) return { ...JSON.parse(readFileSync(devKeyFile, 'utf8')), subject };
  const keys = webpush.generateVAPIDKeys();
  mkdirSync(dirname(devKeyFile), { recursive: true });
  writeFileSync(devKeyFile, JSON.stringify(keys), { mode: 0o600 });
  console.log(`Generated development VAPID keys in ${devKeyFile}`);
  return { ...keys, subject };
}

export class WebPushSender implements PushSender {
  private readonly vapid: VapidKeys;
  private readonly agent?: Agent;
  constructor(vapid: VapidKeys, agent?: Agent) {
    this.vapid = vapid;
    this.agent = agent;
  }
  async send(sub: PushSubscriptionRecord, payload: string): Promise<'ok' | 'gone'> {
    try {
      await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload, {
        TTL: 6 * 3600,
        urgency: 'normal',
        timeout: 10_000,
        ...(this.agent ? { agent: this.agent } : {}),
        vapidDetails: { subject: this.vapid.subject, publicKey: this.vapid.publicKey, privateKey: this.vapid.privateKey },
      });
      return 'ok';
    } catch (e) {
      const status = (e as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) return 'gone';
      throw e;
    }
  }
}

export class Notifier {
  private readonly repo: Repo;
  private readonly sender: PushSender;
  constructor(repo: Repo, sender: PushSender) {
    this.repo = repo;
    this.sender = sender;
  }

  async onEvent(e: AppEvent): Promise<void> {
    if (e.type !== 'workout.finished') return;
    const payload = JSON.stringify({
      title: 'Workout finished',
      body: `${e.title} — how did it go? Tap for a 1-minute check-in.`,
      tag: e.checkInId,
      url: `/?checkin=${encodeURIComponent(e.checkInId)}`,
    });
    for (const sub of await this.repo.pushSubscriptions(e.athleteId)) {
      try {
        if ((await this.sender.send(sub, payload)) === 'gone') await this.repo.deletePushSubscription(sub.endpoint);
      } catch (err) {
        console.warn('[push] send failed', (err as Error).message);
      }
    }
  }
}
