// Accounts: email + password (scrypt), server-side sessions in an httpOnly
// cookie. Only a SHA-256 of the session token is stored.

import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DuplicateError, type Repo } from './repo/repo.ts';
import { hashToken } from './services/coach.ts';
import type { User } from './types.ts';

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 30;
export const SESSION_COOKIE = 'sid';

export class AuthError extends Error {}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64, SCRYPT);
  return `scrypt$${SCRYPT.N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [alg, n, salt, key] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !key) return false;
  const expected = Buffer.from(key, 'base64');
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), expected.length, { ...SCRYPT, N: Number(n) });
  return timingSafeEqual(actual, expected);
}

export function normalizeEmail(email: unknown): string {
  if (typeof email !== 'string') throw new AuthError('Email is required');
  const e = email.trim().toLowerCase();
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new AuthError('Enter a valid email address');
  return e;
}

export function checkPassword(password: unknown): string {
  if (typeof password !== 'string' || password.length < 10) throw new AuthError('Password must be at least 10 characters');
  if (password.length > 200) throw new AuthError('Password is too long');
  return password;
}

// A precomputed hash so unknown emails take as long as wrong passwords.
let dummyHash: Promise<string> | undefined;

export class Auth {
  readonly repo: Repo;
  readonly now: () => Date;
  private readonly limiter = new RateLimiter(10, 15 * 60_000);

  constructor(repo: Repo, now: () => Date = () => new Date()) {
    this.repo = repo;
    this.now = now;
  }

  async signup(emailRaw: unknown, passwordRaw: unknown): Promise<User> {
    const email = normalizeEmail(emailRaw);
    const password = checkPassword(passwordRaw);
    const user: User = { id: randomUUID(), email, passwordHash: await hashPassword(password), createdAt: this.now().toISOString() };
    try {
      await this.repo.createUser(user);
    } catch (e) {
      if (e instanceof DuplicateError) throw new AuthError('An account with that email already exists');
      throw e;
    }
    return user;
  }

  /** `key` identifies the caller (IP) for rate limiting. */
  async login(emailRaw: unknown, passwordRaw: unknown, key: string): Promise<User> {
    const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
    if (!this.limiter.allow(`${key}|${email}`, this.now().getTime())) throw new AuthError('Too many attempts. Try again in a few minutes.');
    const user = email ? await this.repo.userByEmail(email) : undefined;
    const password = typeof passwordRaw === 'string' ? passwordRaw : '';
    dummyHash ??= hashPassword('not-a-real-password');
    const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
    if (!user || !ok) throw new AuthError('Email or password is incorrect');
    this.limiter.reset(`${key}|${email}`);
    return user;
  }

  async startSession(userId: string): Promise<{ token: string; maxAgeSec: number }> {
    const token = randomBytes(32).toString('base64url');
    const maxAgeSec = SESSION_DAYS * 86_400;
    await this.repo.createSession(hashToken(token), userId, new Date(this.now().getTime() + maxAgeSec * 1000));
    return { token, maxAgeSec };
  }

  async endSession(token: string): Promise<void> {
    if (token) await this.repo.deleteSession(hashToken(token));
  }

  async userIdFor(req: IncomingMessage): Promise<string | undefined> {
    const token = readCookie(req, SESSION_COOKIE);
    return token ? this.repo.sessionUserId(hashToken(token), this.now()) : undefined;
  }
}

export function readCookie(req: IncomingMessage, name: string): string {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return '';
}

export function sessionCookie(token: string, maxAgeSec: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`;
}

/** Fixed-window limiter, in memory. Enough for one process; use Redis when scaling out. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly max: number;
  private readonly windowMs: number;
  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }
  allow(key: string, now: number): boolean {
    const h = this.hits.get(key);
    if (!h || h.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + this.windowMs });
      if (this.hits.size > 10_000) for (const [k, v] of this.hits) if (v.resetAt <= now) this.hits.delete(k);
      return true;
    }
    h.count += 1;
    return h.count <= this.max;
  }
  reset(key: string): void {
    this.hits.delete(key);
  }
}
