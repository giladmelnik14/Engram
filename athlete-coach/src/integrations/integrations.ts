// Connected accounts: OAuth linking, token refresh and webhook handling for
// Garmin Connect and Strava.
//
// Endpoints follow Garmin's "OAuth2 PKCE" specification for the Connect
// Developer Program and Strava's API docs (checked December 2026). They can
// be overridden from the environment; see README "Provider setup".
//
// Webhook work is queued as jobs so the endpoints answer at once and any
// server instance can do the work, with retries.

import { createHash, randomBytes } from 'node:crypto';
import { parseGarminPush, type GarminActivitySummary } from '../providers/garmin.ts';
import { parseStravaActivity, type StravaActivity } from '../providers/strava.ts';
import { PermanentJobError, type Worker } from '../jobs.ts';
import type { Coach } from '../services/coach.ts';
import type { LinkedProvider, ProviderLink, Workout } from '../types.ts';

export type FetchFn = typeof fetch;

export interface GarminConfig {
  clientId: string;
  clientSecret: string;
  authUrl: string;
  tokenUrl: string;
  apiBase: string;
}

export interface StravaConfig {
  clientId: string;
  clientSecret: string;
  /** Token we chose when creating the webhook subscription. */
  verifyToken: string;
  /** When set, events from other subscriptions are ignored. */
  subscriptionId?: number;
  authUrl: string;
  tokenUrl: string;
  /** Revokes a token (replaces /oauth/deauthorize, which Strava retires on 1 June 2027). */
  revokeUrl: string;
  apiBase: string;
}

export interface IntegrationConfig {
  /** Public base URL of this server, for OAuth redirect URIs. */
  publicUrl: string;
  garmin?: GarminConfig;
  strava?: StravaConfig;
}

export class IntegrationError extends Error {}

export function integrationConfigFromEnv(env: NodeJS.ProcessEnv, publicUrl: string): IntegrationConfig {
  const cfg: IntegrationConfig = { publicUrl };
  if (env.GARMIN_CLIENT_ID && env.GARMIN_CLIENT_SECRET) {
    cfg.garmin = {
      clientId: env.GARMIN_CLIENT_ID,
      clientSecret: env.GARMIN_CLIENT_SECRET,
      authUrl: env.GARMIN_AUTH_URL ?? 'https://connect.garmin.com/oauth2Confirm',
      tokenUrl: env.GARMIN_TOKEN_URL ?? 'https://connectapi.garmin.com/di-oauth2-service/oauth/token',
      apiBase: env.GARMIN_API_BASE ?? 'https://apis.garmin.com',
    };
  }
  if (env.STRAVA_CLIENT_ID && env.STRAVA_CLIENT_SECRET && env.STRAVA_VERIFY_TOKEN) {
    cfg.strava = {
      clientId: env.STRAVA_CLIENT_ID,
      clientSecret: env.STRAVA_CLIENT_SECRET,
      verifyToken: env.STRAVA_VERIFY_TOKEN,
      subscriptionId: env.STRAVA_SUBSCRIPTION_ID ? Number(env.STRAVA_SUBSCRIPTION_ID) : undefined,
      authUrl: env.STRAVA_AUTH_URL ?? 'https://www.strava.com/oauth/authorize',
      tokenUrl: env.STRAVA_TOKEN_URL ?? 'https://www.strava.com/oauth/token',
      revokeUrl: env.STRAVA_REVOKE_URL ?? 'https://www.strava.com/oauth/revoke',
      apiBase: env.STRAVA_API_BASE ?? 'https://www.strava.com/api/v3',
    };
  }
  return cfg;
}

const STATE_TTL_MS = 10 * 60_000;
/** Garmin asks for refreshes at least 600 s before expiry. */
const REFRESH_MARGIN_MS = 10 * 60_000;
/** Garmin permission needed to receive activities. */
export const GARMIN_ACTIVITY_PERMISSION = 'ACTIVITY_EXPORT';

export class Integrations {
  readonly coach: Coach;
  readonly config: IntegrationConfig;
  private readonly fetch: FetchFn;
  private readonly worker: Worker;

  constructor(coach: Coach, config: IntegrationConfig, worker: Worker, fetchFn: FetchFn = fetch) {
    this.coach = coach;
    this.config = config;
    this.fetch = fetchFn;
    this.worker = worker;
    worker.register('garmin.ping', (p) => {
      const { userId, callbackURL } = p as { userId: string; callbackURL: string };
      return this.fetchGarminPing(userId, callbackURL);
    });
    worker.register('strava.event', (p) => this.handleStravaEvent(p));
    if (config.strava) coach.historySource = (athleteId, since) => this.stravaHistory(athleteId, since);
  }

  available(): Record<LinkedProvider, boolean> {
    return { garmin: !!this.config.garmin, strava: !!this.config.strava };
  }


  private redirectUri(provider: LinkedProvider): string {
    return `${this.config.publicUrl}/oauth/${provider}/callback`;
  }

  // ---- Connect / disconnect ------------------------------------------------

  /** Begin the OAuth flow; returns the provider URL to send the athlete to. */
  async startConnect(athleteId: string, provider: LinkedProvider): Promise<string> {
    const state = randomBytes(24).toString('base64url');
    const expiresAt = new Date(this.coach.now().getTime() + STATE_TTL_MS).toISOString();
    if (provider === 'garmin') {
      const g = this.require('garmin');
      const verifier = randomBytes(48).toString('base64url');
      await this.coach.repo.putOAuthState({ state, athleteId, provider, verifier, expiresAt });
      const url = new URL(g.authUrl);
      url.search = new URLSearchParams({
        response_type: 'code',
        client_id: g.clientId,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
        redirect_uri: this.redirectUri('garmin'),
        state,
      }).toString();
      return url.toString();
    }
    const s = this.require('strava');
    await this.coach.repo.putOAuthState({ state, athleteId, provider, expiresAt });
    const url = new URL(s.authUrl);
    url.search = new URLSearchParams({
      client_id: s.clientId,
      response_type: 'code',
      redirect_uri: this.redirectUri('strava'),
      approval_prompt: 'auto',
      scope: 'read,activity:read_all',
      state,
    }).toString();
    return url.toString();
  }

  /**
   * Complete the OAuth flow. `sessionAthleteId` is the signed-in athlete; the
   * state must have been issued to them, so a link can't be planted in
   * someone else's account.
   */
  async finishConnect(provider: LinkedProvider, query: URLSearchParams, sessionAthleteId: string | undefined): Promise<void> {
    if (query.get('error')) throw new IntegrationError('Connection was cancelled');
    const state = await this.coach.repo.takeOAuthState(query.get('state') ?? '', this.coach.now());
    if (!state || state.provider !== provider) throw new IntegrationError('This link has expired. Please try connecting again.');
    if (state.athleteId !== sessionAthleteId) throw new IntegrationError('Please sign in to the account that started the connection.');
    const code = query.get('code');
    if (!code) throw new IntegrationError('No authorization code returned');

    let link: ProviderLink;
    if (provider === 'garmin') {
      const g = this.require('garmin');
      const tok = await this.tokenRequest(g.tokenUrl, {
        grant_type: 'authorization_code',
        client_id: g.clientId,
        client_secret: g.clientSecret,
        code,
        code_verifier: state.verifier ?? '',
        redirect_uri: this.redirectUri('garmin'),
      });
      const who = await this.getJson<{ userId: string }>(`${g.apiBase}/wellness-api/rest/user/id`, tok.access_token);
      if (!who.userId) throw new IntegrationError('Garmin did not return a user id');
      link = this.linkFrom('garmin', String(who.userId), state.athleteId, tok);
      link.permissions = await this.garminPermissions(g.apiBase, tok.access_token);
    } else {
      const s = this.require('strava');
      const granted = (query.get('scope') ?? '').split(/[ ,]/);
      if (!granted.includes('activity:read_all') && !granted.includes('activity:read')) {
        throw new IntegrationError('Stride Coach needs permission to read your activities. Please allow it when connecting.');
      }
      const tok = await this.tokenRequest(s.tokenUrl, {
        client_id: s.clientId,
        client_secret: s.clientSecret,
        code,
        grant_type: 'authorization_code',
      });
      const athleteId = (tok.athlete as { id?: number } | undefined)?.id;
      if (!athleteId) throw new IntegrationError('Strava did not return an athlete id');
      link = this.linkFrom('strava', String(athleteId), state.athleteId, tok, granted.join(','));
    }

    await this.coach.repo.withAthleteLock(state.athleteId, async (repo) => {
      // If this provider account was linked to someone else, move it.
      const previous = await repo.link(provider, link.providerUserId);
      await repo.saveLink(link);
      if (previous && previous.athleteId !== state.athleteId) await this.clearAthleteLink(previous.athleteId, provider);
      const a = (await repo.athlete(state.athleteId))!;
      a.links[provider] = link.providerUserId;
      await repo.saveAthlete(a);
    });
  }

  /**
   * Disconnect a provider: tell it to stop sending data (Garmin requires the
   * registration DELETE on disconnect and account deletion; Strava access is
   * revoked), then forget the tokens. Strava data is deleted with it.
   */
  async disconnect(athleteId: string, provider: LinkedProvider): Promise<void> {
    const link = await this.coach.repo.linkForAthlete(athleteId, provider);
    if (link) {
      try {
        if (provider === 'garmin' && this.config.garmin) {
          const res = await this.fetch(`${this.config.garmin.apiBase}/wellness-api/rest/user/registration`, {
            method: 'DELETE',
            headers: { authorization: `Bearer ${await this.validToken(link)}` },
          });
          if (!res.ok && res.status !== 401 && res.status !== 404) throw new IntegrationError(`status ${res.status}`);
        } else if (provider === 'strava' && this.config.strava) {
          const s = this.config.strava;
          // Revoking the refresh token also revokes its access tokens.
          const res = await this.fetch(s.revokeUrl, {
            method: 'POST',
            headers: {
              authorization: `Basic ${Buffer.from(`${s.clientId}:${s.clientSecret}`).toString('base64')}`,
              'content-type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams(link.refreshToken ? { token: link.refreshToken, token_type_hint: 'refresh_token' } : { token: link.accessToken }),
          });
          if (!res.ok && res.status !== 400 && res.status !== 401) throw new IntegrationError(`status ${res.status}`);
        }
      } catch (e) {
        // Local removal happens regardless; the provider stops once the token lapses.
        console.warn(`[integrations] ${provider} deregistration failed`, e);
      }
      await this.coach.repo.deleteLink(provider, link.providerUserId);
    }
    await this.clearAthleteLink(athleteId, provider);
    if (provider === 'strava') await this.coach.deleteStravaData(athleteId);
  }

  /** Disconnect everything (account deletion). */
  async disconnectAll(athleteId: string): Promise<void> {
    for (const p of ['garmin', 'strava'] as const) await this.disconnect(athleteId, p);
  }

  private async clearAthleteLink(athleteId: string, provider: LinkedProvider) {
    await this.coach.repo.withAthleteLock(athleteId, async (repo) => {
      const a = await repo.athlete(athleteId);
      if (a && a.links[provider]) {
        delete a.links[provider];
        await repo.saveAthlete(a);
      }
    });
  }

  // ---- Garmin webhooks ---------------------------------------------------------

  /**
   * Garmin posts one of several shapes to the same endpoint:
   *  - push:  { activities: [ full summaries ] }
   *  - ping:  { activities: [ { userId, callbackURL } ] } — we fetch the data
   *  - { deregistrations: [ { userId } ] }
   *  - { userPermissionsChange: [ { userId, permissions: [...] } ] }
   */
  async handleGarminWebhook(body: unknown): Promise<number> {
    const b = (body ?? {}) as Record<string, unknown>;
    let ingested = 0;

    if (Array.isArray(b.activities)) {
      const pushed = (b.activities as Array<Partial<GarminActivitySummary> & { callbackURL?: string }>).filter((a) => !a?.callbackURL);
      const pings = (b.activities as Array<{ userId?: string; callbackURL?: string }>).filter((a) => a?.callbackURL);
      ingested += (await this.coach.ingest(parseGarminPush({ activities: pushed }))).length;
      for (const ping of pings) await this.worker.enqueue('garmin.ping', { userId: String(ping.userId), callbackURL: ping.callbackURL });
    }

    for (const d of (Array.isArray(b.deregistrations) ? b.deregistrations : []) as Array<{ userId?: string }>) {
      if (!d?.userId) continue;
      const link = await this.coach.repo.link('garmin', String(d.userId));
      if (link) {
        await this.coach.repo.deleteLink('garmin', link.providerUserId);
        await this.clearAthleteLink(link.athleteId, 'garmin');
      }
    }

    for (const p of (Array.isArray(b.userPermissionsChange) ? b.userPermissionsChange : []) as Array<{ userId?: string; permissions?: string[] }>) {
      if (!p?.userId) continue;
      const link = await this.coach.repo.link('garmin', String(p.userId));
      if (link) await this.coach.repo.saveLink({ ...link, permissions: Array.isArray(p.permissions) ? p.permissions.map(String) : [] });
    }
    return ingested;
  }

  private async fetchGarminPing(userId: string, callbackURL: string) {
    const g = this.require('garmin');
    // Only ever call back to Garmin's own API host (no SSRF via the payload).
    const url = new URL(callbackURL);
    if (url.protocol !== 'https:' || url.host !== new URL(g.apiBase).host) throw new PermanentJobError(`Refusing Garmin callback to ${url.host}`);
    const link = await this.coach.repo.link('garmin', userId);
    if (!link) return;
    const summaries = await this.getJson<GarminActivitySummary[]>(url.toString(), await this.validToken(link));
    await this.coach.ingest(parseGarminPush({ activities: Array.isArray(summaries) ? summaries.map((s) => ({ ...s, userId })) : [] }));
  }

  // ---- Strava webhooks ---------------------------------------------------------

  /** Subscription validation: echo the challenge if the verify token matches. */
  stravaChallenge(query: URLSearchParams): { 'hub.challenge': string } | undefined {
    const s = this.config.strava;
    if (!s || query.get('hub.mode') !== 'subscribe' || query.get('hub.verify_token') !== s.verifyToken) return undefined;
    const challenge = query.get('hub.challenge');
    return challenge ? { 'hub.challenge': challenge } : undefined;
  }

  /** Strava needs a 200 within 2 seconds, so the work is queued. */
  async acceptStravaEvent(body: unknown): Promise<void> {
    const e = (body ?? {}) as Record<string, unknown>;
    // Keep only the fields we use.
    const { object_type, aspect_type, object_id, owner_id, subscription_id, updates } = e;
    await this.worker.enqueue('strava.event', { object_type, aspect_type, object_id, owner_id, subscription_id, updates });
  }

  private async handleStravaEvent(body: unknown) {
    const s = this.require('strava');
    const e = (body ?? {}) as {
      object_type?: string;
      aspect_type?: string;
      object_id?: number;
      owner_id?: number;
      subscription_id?: number;
      updates?: Record<string, string>;
    };
    if (s.subscriptionId !== undefined && e.subscription_id !== s.subscriptionId) return;
    if (e.owner_id === undefined) return;
    const link = await this.coach.repo.link('strava', String(e.owner_id));
    if (!link) return;

    if (e.object_type === 'athlete' && String(e.updates?.authorized) === 'false') {
      // The athlete revoked access on Strava: delete what we hold from Strava.
      await this.coach.repo.deleteLink('strava', link.providerUserId);
      await this.clearAthleteLink(link.athleteId, 'strava');
      await this.coach.deleteStravaData(link.athleteId);
      return;
    }
    if (e.object_type !== 'activity' || !e.object_id) return;
    const externalId = String(e.object_id);

    if (e.aspect_type === 'delete') {
      // Deleted on Strava, or made "Only You" and so no longer readable.
      const w = await this.coach.repo.workoutByExternal('strava', externalId);
      if (w) await this.coach.removeWorkout(w.id, 'deleted');
      return;
    }
    if (e.aspect_type !== 'create') return;

    const res = await this.fetch(`${s.apiBase}/activities/${encodeURIComponent(externalId)}`, {
      headers: { authorization: `Bearer ${await this.validToken(link)}`, accept: 'application/json' },
    });
    if (res.status === 404 || res.status === 403) return; // gone or not visible to us
    if (!res.ok) throw new IntegrationError(`GET activity failed (${res.status})`);
    const workout = parseStravaActivity((await res.json()) as StravaActivity, link.athleteId);
    if (workout) await this.coach.ingest([workout]);
  }

  /**
   * Strava activities since `since`, fetched for one calculation and never
   * stored, so training load can see past the 7-day cache.
   */
  async stravaHistory(athleteId: string, since: Date): Promise<Workout[]> {
    const s = this.config.strava;
    const link = s && (await this.coach.repo.linkForAthlete(athleteId, 'strava'));
    if (!s || !link) return [];
    const token = await this.validToken(link);
    const out: Workout[] = [];
    const receivedAt = this.coach.now().toISOString();
    for (let page = 1; page <= 3; page++) {
      const url = `${s.apiBase}/athlete/activities?after=${Math.floor(since.getTime() / 1000)}&per_page=100&page=${page}`;
      const batch = await this.getJson<StravaActivity[]>(url, token);
      if (!Array.isArray(batch)) break;
      for (const a of batch) {
        const inc = parseStravaActivity(a, athleteId);
        if (inc) {
          const { providerUserId: _p, athleteId: _a, ...fields } = inc;
          out.push({ ...fields, id: `strava:${inc.externalId}`, athleteId, receivedAt });
        }
      }
      if (batch.length < 100) break;
    }
    return out;
  }

  private async garminPermissions(apiBase: string, token: string): Promise<string[]> {
    try {
      const p = await this.getJson<unknown>(`${apiBase}/wellness-api/rest/user/permissions`, token);
      return Array.isArray(p) ? p.map(String) : [];
    } catch (e) {
      console.warn('[integrations] could not read Garmin permissions', e);
      return [];
    }
  }

  // ---- Tokens ------------------------------------------------------------------

  /** A usable access token, refreshing (and saving) it if it is about to expire. */
  async validToken(link: ProviderLink): Promise<string> {
    const expires = link.expiresAt ? Date.parse(link.expiresAt) : Infinity;
    if (expires - REFRESH_MARGIN_MS > this.coach.now().getTime() || !link.refreshToken) return link.accessToken;
    const cfg = link.provider === 'garmin' ? this.require('garmin') : this.require('strava');
    const tok = await this.tokenRequest(cfg.tokenUrl, {
      grant_type: 'refresh_token',
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: link.refreshToken,
    });
    const refreshed = this.linkFrom(link.provider, link.providerUserId, link.athleteId, tok, link.scope);
    await this.coach.repo.saveLink({ ...refreshed, permissions: link.permissions, connectedAt: link.connectedAt, refreshToken: refreshed.refreshToken ?? link.refreshToken });
    return refreshed.accessToken;
  }

  private linkFrom(provider: LinkedProvider, providerUserId: string, athleteId: string, tok: TokenResponse, scope?: string): ProviderLink {
    const now = this.coach.now().getTime();
    const expiresAt =
      typeof tok.expires_at === 'number' ? tok.expires_at * 1000 : typeof tok.expires_in === 'number' ? now + tok.expires_in * 1000 : undefined;
    return {
      provider,
      providerUserId,
      athleteId,
      accessToken: tok.access_token,
      refreshToken: tok.refresh_token,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
      scope,
      connectedAt: new Date(now).toISOString(),
    };
  }

  private async tokenRequest(url: string, params: Record<string, string>): Promise<TokenResponse> {
    const res = await this.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams(params),
    });
    const data = (await res.json().catch(() => ({}))) as TokenResponse;
    if (!res.ok || typeof data.access_token !== 'string') throw new IntegrationError(`Token request failed (${res.status})`);
    return data;
  }

  private async getJson<T>(url: string, token: string): Promise<T> {
    const res = await this.fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
    if (!res.ok) throw new IntegrationError(`GET ${new URL(url).pathname} failed (${res.status})`);
    return (await res.json()) as T;
  }

  private require<P extends LinkedProvider>(p: P): NonNullable<IntegrationConfig[P]> {
    const c = this.config[p];
    if (!c) throw new IntegrationError(`${p === 'garmin' ? 'Garmin' : 'Strava'} is not configured on this server`);
    return c as NonNullable<IntegrationConfig[P]>;
  }
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  expires_at?: number;
  [k: string]: unknown;
}
