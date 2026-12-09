// Accounts: email + password (scrypt), server-side sessions in an httpOnly
// cookie. Only a SHA-256 of the session token is stored.

import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { DuplicateError, type Repo } from './repo/repo.ts';
import { hashToken } from './services/coach.ts';
import type { Mailer } from './mail.ts';
import type { EmailToken, User } from './types.ts';

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) => scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));

const SCRYPT = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const SESSION_DAYS = 30;
const VERIFY_TTL_MS = 48 * 3_600_000;
const RESET_TTL_MS = 60 * 60_000;
const MIN = 60_000;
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

export interface AuthOptions {
  mailer: Mailer;
  /** Base URL for links in emails. */
  publicUrl: string;
  now?: () => Date;
}

export class Auth {
  readonly repo: Repo;
  readonly now: () => Date;
  private readonly mailer: Mailer;
  private readonly publicUrl: string;

  constructor(repo: Repo, opts: AuthOptions) {
    this.repo = repo;
    this.mailer = opts.mailer;
    this.publicUrl = opts.publicUrl;
    this.now = opts.now ?? (() => new Date());
  }

  /**
   * Shared across server instances (the counter lives in the repo). Throws
   * once `key` has been hit more than `max` times in the window.
   */
  async limit(key: string, max: number, windowMs: number, message = 'Too many attempts. Try again in a few minutes.'): Promise<void> {
    if ((await this.repo.hitRateLimit(key, windowMs, this.now())) > max) throw new AuthError(message);
  }

  async signup(emailRaw: unknown, passwordRaw: unknown, clientKey = ''): Promise<User> {
    await this.limit(`signup|${clientKey}`, 20, 60 * MIN);
    const email = normalizeEmail(emailRaw);
    const password = checkPassword(passwordRaw);
    const user: User = { id: randomUUID(), email, passwordHash: await hashPassword(password), createdAt: this.now().toISOString() };
    try {
      await this.repo.createUser(user);
    } catch (e) {
      if (e instanceof DuplicateError) throw new AuthError('An account with that email already exists');
      throw e;
    }
    await this.sendVerification(user).catch((e) => console.error('[auth] verification mail failed', e));
    return user;
  }

  /** `key` identifies the caller (IP) for rate limiting. */
  async login(emailRaw: unknown, passwordRaw: unknown, key: string): Promise<User> {
    const email = typeof emailRaw === 'string' ? emailRaw.trim().toLowerCase() : '';
    await this.limit(`login|${key}|${email}`, 10, 15 * MIN);
    const user = email ? await this.repo.userByEmail(email) : undefined;
    const password = typeof passwordRaw === 'string' ? passwordRaw : '';
    dummyHash ??= hashPassword('not-a-real-password');
    const ok = await verifyPassword(password, user?.passwordHash ?? (await dummyHash));
    if (!user || !ok) throw new AuthError('Email or password is incorrect');
    await this.repo.resetRateLimit(`login|${key}|${email}`);
    return user;
  }

  // ---- Email verification and password reset ----

  private async issueToken(userId: string, kind: EmailToken['kind'], ttlMs: number): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.repo.putEmailToken({ hash: hashToken(token), userId, kind, expiresAt: new Date(this.now().getTime() + ttlMs).toISOString() });
    return token;
  }

  async sendVerification(user: User): Promise<void> {
    if (user.emailVerifiedAt) return;
    await this.limit(`verify-mail|${user.id}`, 5, 60 * MIN, 'Too many emails sent. Try again later.');
    const token = await this.issueToken(user.id, 'verify', VERIFY_TTL_MS);
    await this.mailer.send({
      to: user.email,
      subject: 'Confirm your email for Stride Coach',
      text:
        `Confirm this email address for your Stride Coach account:\n\n${this.publicUrl}/?verify=${token}\n\n` +
        `The link works for 48 hours. If you did not sign up, ignore this email.`,
    });
  }

  async verifyEmail(token: unknown): Promise<User> {
    const t = typeof token === 'string' ? await this.repo.takeEmailToken(hashToken(token), 'verify', this.now()) : undefined;
    const user = t && (await this.repo.user(t.userId));
    if (!user) throw new AuthError('This link has expired or was already used.');
    if (!user.emailVerifiedAt) {
      user.emailVerifiedAt = this.now().toISOString();
      await this.repo.updateUser(user);
    }
    return user;
  }

  /** Always succeeds from the caller's view, so it does not reveal which emails have accounts. */
  async requestPasswordReset(emailRaw: unknown, clientKey: string): Promise<void> {
    await this.limit(`reset-ip|${clientKey}`, 20, 60 * MIN);
    let email: string;
    try {
      email = normalizeEmail(emailRaw);
    } catch {
      return;
    }
    const user = await this.repo.userByEmail(email);
    if (!user) return;
    if ((await this.repo.hitRateLimit(`reset-mail|${user.id}`, 60 * MIN, this.now())) > 3) return;
    const token = await this.issueToken(user.id, 'reset', RESET_TTL_MS);
    await this.mailer.send({
      to: user.email,
      subject: 'Reset your Stride Coach password',
      text:
        `Someone asked to reset the password for your Stride Coach account. To choose a new password, open:\n\n` +
        `${this.publicUrl}/?reset=${token}\n\nThe link works for one hour. If it wasn't you, ignore this email: your password stays the same.`,
    });
  }

  /** Sets a new password and signs out every session. Returns the user, for a fresh session. */
  async resetPassword(token: unknown, passwordRaw: unknown): Promise<User> {
    const password = checkPassword(passwordRaw);
    const t = typeof token === 'string' ? await this.repo.takeEmailToken(hashToken(token), 'reset', this.now()) : undefined;
    const user = t && (await this.repo.user(t.userId));
    if (!user) throw new AuthError('This link has expired or was already used. Ask for a new one.');
    user.passwordHash = await hashPassword(password);
    user.emailVerifiedAt ??= this.now().toISOString(); // they read mail sent to it
    await this.repo.updateUser(user);
    await this.repo.deleteSessionsForUser(user.id);
    return user;
  }

  /** Re-check the password before a destructive action. */
  async confirmPassword(userId: string, password: unknown, clientKey: string): Promise<User> {
    await this.limit(`confirm|${userId}|${clientKey}`, 10, 15 * MIN);
    const user = await this.repo.user(userId);
    if (!user || typeof password !== 'string' || !(await verifyPassword(password, user.passwordHash))) throw new AuthError('Password is incorrect');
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
