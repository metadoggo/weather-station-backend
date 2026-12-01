/**
 * D1-backed throttling for POST /api/auth/login.
 *
 * Two counters live in the `login_attempts` table (migration 0002):
 *  - one per client (IP, or IPv6 /64) that counts every attempt; after
 *    LOGIN_CLIENT_MAX_ATTEMPTS inside LOGIN_CLIENT_WINDOW_SECS the client is
 *    locked out for LOGIN_CLIENT_LOCKOUT_SECS. A successful login clears it.
 *  - one global row that counts failed attempts from all clients, as a backstop
 *    against attackers rotating IPs. When it trips, every login is refused until
 *    the lockout ends (this also locks out the real user, by design).
 *
 * Client IP trust model:
 *  - CF-Connecting-IP is set by Cloudflare's edge on every request that reaches
 *    the worker from the internet and cannot be spoofed by the client, so when
 *    it is present it is always used and X-Client-IP is ignored.
 *  - Requests that arrive through the dashboard's service binding do not carry
 *    CF-Connecting-IP. Only in that case is X-Client-IP used; the dashboard
 *    proxy always overwrites it with the IP of its own caller. A direct
 *    internet caller cannot reach this branch because the edge always adds
 *    CF-Connecting-IP.
 *  - With neither header, all such requests share one "unknown" bucket.
 */

export const LOGIN_CLIENT_MAX_ATTEMPTS = 5;
export const LOGIN_CLIENT_WINDOW_SECS = 15 * 60;
export const LOGIN_CLIENT_LOCKOUT_SECS = 15 * 60;
export const LOGIN_GLOBAL_MAX_FAILURES = 100;
export const LOGIN_GLOBAL_WINDOW_SECS = 60 * 60;
export const LOGIN_GLOBAL_LOCKOUT_SECS = 15 * 60;
const GLOBAL_KEY = 'global';

export function getClientIp(request: Request): string | null {
  const cfIp = request.headers.get('CF-Connecting-IP')?.trim();
  if (cfIp) return cfIp;
  const forwarded = request.headers.get('X-Client-IP')?.trim();
  return forwarded || null;
}

/** Group IPv6 addresses by /64 so one host can't rotate through its prefix. */
export function clientKeyForIp(ip: string | null): string {
  if (!ip) return 'ip:unknown';
  const value = ip.slice(0, 64).toLowerCase();
  if (!value.includes(':')) return `ip:${value}`;

  const [head, tail = ''] = value.split('::');
  const headParts = head ? head.split(':') : [];
  const tailParts = tail ? tail.split(':') : [];
  const missing = Math.max(0, 8 - headParts.length - tailParts.length);
  const groups = value.includes('::')
    ? [...headParts, ...Array<string>(missing).fill('0'), ...tailParts]
    : headParts;
  const prefix = groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, '') || '0')
    .join(':');
  return `ip6:${prefix}::/64`;
}

/**
 * Atomically counts one attempt for `key` and returns the resulting lockout
 * deadline (0 or a past time means the attempt is allowed). The counter starts
 * a fresh window when the old one has expired or when a lockout has ended, so a
 * single attempt right after a lockout cannot immediately re-trip it.
 */
async function bumpCounter(
  db: D1Database,
  key: string,
  maxAttempts: number,
  windowSecs: number,
  lockoutSecs: number,
  nowSec: number
): Promise<number> {
  const row = await db
    .prepare(
      `INSERT INTO login_attempts (client_key, window_start, attempts, locked_until)
       VALUES (?1, ?2, 1, 0)
       ON CONFLICT(client_key) DO UPDATE SET
         attempts = CASE
           WHEN login_attempts.locked_until <= ?2 AND (login_attempts.window_start <= ?2 - ?4 OR login_attempts.locked_until > 0) THEN 1
           ELSE login_attempts.attempts + 1 END,
         window_start = CASE
           WHEN login_attempts.locked_until <= ?2 AND (login_attempts.window_start <= ?2 - ?4 OR login_attempts.locked_until > 0) THEN ?2
           ELSE login_attempts.window_start END,
         locked_until = CASE
           WHEN login_attempts.locked_until <= ?2 AND (login_attempts.window_start <= ?2 - ?4 OR login_attempts.locked_until > 0) THEN 0
           WHEN login_attempts.attempts + 1 > ?3 AND login_attempts.locked_until <= ?2 THEN ?2 + ?5
           ELSE login_attempts.locked_until END
       RETURNING locked_until`
    )
    .bind(key, nowSec, maxAttempts, windowSecs, lockoutSecs)
    .first<{ locked_until: number }>();
  return row?.locked_until ?? 0;
}

export type LoginGate = { allowed: true } | { allowed: false; retryAfterSecs: number };

/** Call before checking the password. Counts the attempt against the client. */
export async function checkLoginAllowed(
  db: D1Database,
  clientKey: string,
  nowSec: number
): Promise<LoginGate> {
  const global = await db
    .prepare('SELECT locked_until FROM login_attempts WHERE client_key = ?')
    .bind(GLOBAL_KEY)
    .first<{ locked_until: number }>();
  if (global && global.locked_until > nowSec) {
    return { allowed: false, retryAfterSecs: global.locked_until - nowSec };
  }

  const lockedUntil = await bumpCounter(
    db,
    clientKey,
    LOGIN_CLIENT_MAX_ATTEMPTS,
    LOGIN_CLIENT_WINDOW_SECS,
    LOGIN_CLIENT_LOCKOUT_SECS,
    nowSec
  );
  if (lockedUntil > nowSec) {
    return { allowed: false, retryAfterSecs: lockedUntil - nowSec };
  }
  return { allowed: true };
}

export async function recordLoginFailure(db: D1Database, nowSec: number): Promise<void> {
  await bumpCounter(
    db,
    GLOBAL_KEY,
    LOGIN_GLOBAL_MAX_FAILURES,
    LOGIN_GLOBAL_WINDOW_SECS,
    LOGIN_GLOBAL_LOCKOUT_SECS,
    nowSec
  );
}

export async function recordLoginSuccess(db: D1Database, clientKey: string): Promise<void> {
  await db.prepare('DELETE FROM login_attempts WHERE client_key = ?').bind(clientKey).run();
}

export async function pruneLoginAttempts(db: D1Database, nowSec: number): Promise<number> {
  const res = await db
    .prepare('DELETE FROM login_attempts WHERE locked_until <= ?1 AND window_start <= ?1 - ?2')
    .bind(nowSec, Math.max(LOGIN_CLIENT_WINDOW_SECS, LOGIN_GLOBAL_WINDOW_SECS))
    .run();
  return res.meta?.changes ?? 0;
}
