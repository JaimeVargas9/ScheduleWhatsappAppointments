import {
  createHash,
  randomBytes,
  scrypt as scryptCb,
  timingSafeEqual,
  type ScryptOptions,
} from 'node:crypto';
import { and, eq, lt, ne, or, sql } from 'drizzle-orm';
import type { Executor } from '../db/client.js';
import { nowIso } from '../db/repos.js';
import { loginAttempts, sessions, users, type User } from '../db/schema.js';

// Passwords: scrypt from node:crypto, N=2^15, r=8, p=1, 16-byte random salt, 64-byte key.
// Stored as "scrypt$N$r$p$salt$hash" (base64url) so the parameters can be raised later.
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEYLEN = 64;

const scrypt = (password: string, salt: Buffer, opts: ScryptOptions) =>
  new Promise<Buffer>((resolve, reject) =>
    scryptCb(password.normalize('NFKC'), salt, KEYLEN, opts, (err, key) =>
      err ? reject(err) : resolve(key),
    ),
  );

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join(
    '$',
  );
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [kind, N, r, p, salt, hash] = stored.split('$');
  if (kind !== 'scrypt' || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const key = await scrypt(password, Buffer.from(salt, 'base64url'), {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// Compared against when the user does not exist, so both cases take the same time.
let dummyHash: Promise<string> | undefined;
export const dummyPasswordHash = () => (dummyHash ??= hashPassword(randomBytes(16).toString('hex')));

export const MIN_PASSWORD = 10;

// ---- users ----

export type PublicUser = Pick<User, 'id' | 'username' | 'role' | 'tenantId'>;
const publicUser = (u: User): PublicUser => ({
  id: u.id,
  username: u.username,
  role: u.role,
  tenantId: u.tenantId,
});

export async function findUser(db: Executor, username: string) {
  const [u] = await db.select().from(users).where(eq(users.username, username.trim().toLowerCase()));
  return u;
}

export async function listUsers(db: Executor): Promise<PublicUser[]> {
  return (await db.select().from(users).orderBy(users.username)).map(publicUser);
}

export async function countUsers(db: Executor): Promise<number> {
  const [row] = await db.select({ n: sql<number>`count(*)` }).from(users);
  return Number(row!.n);
}

export async function createUser(
  db: Executor,
  input: { username: string; password: string; role: User['role']; tenantId?: string | null },
): Promise<PublicUser> {
  if (input.password.length < MIN_PASSWORD)
    throw new Error(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.`);
  if (input.role === 'negocio' && !input.tenantId)
    throw new Error('Un usuario de negocio necesita su negocio.');
  const username = input.username.trim().toLowerCase();
  const tenantId = input.role === 'admin' ? null : input.tenantId!;
  const [row] = await db
    .insert(users)
    .values({ username, passwordHash: await hashPassword(input.password), role: input.role, tenantId })
    .$returningId();
  return { id: row!.id, username, role: input.role, tenantId };
}

// Changing a password signs the user out everywhere.
export async function setPassword(db: Executor, userId: number, password: string): Promise<void> {
  if (password.length < MIN_PASSWORD)
    throw new Error(`La contraseña debe tener al menos ${MIN_PASSWORD} caracteres.`);
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password), updatedAt: nowIso() })
    .where(eq(users.id, userId));
  await revokeAllSessions(db, userId);
}

export async function deleteUser(db: Executor, userId: number): Promise<void> {
  await db.delete(users).where(eq(users.id, userId));
}

export async function countOtherAdmins(db: Executor, userId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(users)
    .where(and(eq(users.role, 'admin'), ne(users.id, userId)));
  return Number(row!.n);
}

// ---- sessions: opaque random tokens, only their SHA-256 is stored ----

export type SessionPolicy = { absoluteMs: number; idleMs: number };

const sha256 = (token: string) => createHash('sha256').update(token).digest('hex');

export async function createSession(db: Executor, userId: number, policy: SessionPolicy, now = new Date()) {
  const token = randomBytes(32).toString('base64url');
  await db.insert(sessions).values({
    tokenHash: sha256(token),
    userId,
    createdAt: now.toISOString(),
    lastSeenAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + policy.absoluteMs).toISOString(),
  });
  return token;
}

export async function validateSession(
  db: Executor,
  token: string,
  policy: SessionPolicy,
  now = new Date(),
): Promise<PublicUser | null> {
  const [row] = await db
    .select({ session: sessions, user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(eq(sessions.tokenHash, sha256(token)));
  if (!row) return null;
  const idleSince = Date.parse(row.session.lastSeenAt);
  if (Date.parse(row.session.expiresAt) <= now.getTime() || idleSince + policy.idleMs <= now.getTime()) {
    await db.delete(sessions).where(eq(sessions.tokenHash, row.session.tokenHash));
    return null;
  }
  if (now.getTime() - idleSince > 60_000)
    await db
      .update(sessions)
      .set({ lastSeenAt: now.toISOString() })
      .where(eq(sessions.tokenHash, row.session.tokenHash));
  return publicUser(row.user);
}

export async function revokeSession(db: Executor, token: string): Promise<void> {
  await db.delete(sessions).where(eq(sessions.tokenHash, sha256(token)));
}

export async function revokeAllSessions(db: Executor, userId: number): Promise<void> {
  await db.delete(sessions).where(eq(sessions.userId, userId));
}

export async function purgeExpiredSessions(db: Executor, policy: SessionPolicy, now = new Date()) {
  await db
    .delete(sessions)
    .where(
      or(
        lt(sessions.expiresAt, now.toISOString()),
        lt(sessions.lastSeenAt, new Date(now.getTime() - policy.idleMs).toISOString()),
      ),
    );
}

// ---- login throttling (SEG-02): per IP and per username, progressive lock-out ----

export const LOGIN_FREE_ATTEMPTS = 5;
const MAX_LOCK_MS = 60 * 60_000;

// 5 failures -> 1 min, then 2, 4, 8... up to 1 h.
export const lockMsAfter = (failures: number) =>
  failures < LOGIN_FREE_ATTEMPTS ? 0 : Math.min(MAX_LOCK_MS, 60_000 * 2 ** (failures - LOGIN_FREE_ATTEMPTS));

export const attemptKeys = (ip: string, username: string) => [
  `ip:${ip}`,
  `user:${username.trim().toLowerCase()}`,
];

export async function isLocked(db: Executor, keys: string[], now = new Date()): Promise<boolean> {
  for (const key of keys) {
    const [row] = await db.select().from(loginAttempts).where(eq(loginAttempts.key, key));
    if (row?.lockedUntil && Date.parse(row.lockedUntil) > now.getTime()) return true;
  }
  return false;
}

export async function recordFailure(db: Executor, keys: string[], now = new Date()): Promise<void> {
  for (const key of keys) {
    const [row] = await db.select().from(loginAttempts).where(eq(loginAttempts.key, key));
    const failures = (row?.failures ?? 0) + 1;
    const lock = lockMsAfter(failures);
    const values = {
      failures,
      lockedUntil: lock ? new Date(now.getTime() + lock).toISOString() : null,
      updatedAt: now.toISOString(),
    };
    await db
      .insert(loginAttempts)
      .values({ key, ...values })
      .onDuplicateKeyUpdate({ set: values });
  }
}

export async function clearFailures(db: Executor, keys: string[]): Promise<void> {
  for (const key of keys) await db.delete(loginAttempts).where(eq(loginAttempts.key, key));
}

// First start after the MySQL migration: the .env credentials become the first administrator.
export async function ensureFirstAdmin(
  db: Executor,
  env: { ADMIN_USER?: string; ADMIN_PASSWORD?: string },
): Promise<string | null> {
  if ((await countUsers(db)) > 0) return null;
  if (!env.ADMIN_USER || !env.ADMIN_PASSWORD)
    throw new Error(
      'No hay usuarios del panel: pon ADMIN_USER y ADMIN_PASSWORD en .env para crear el primero.',
    );
  const username = env.ADMIN_USER.trim().toLowerCase();
  await db
    .insert(users)
    .values({ username, passwordHash: await hashPassword(env.ADMIN_PASSWORD), role: 'admin' });
  return username;
}
