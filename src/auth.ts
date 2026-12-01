const SESSION_COOKIE_NAME = 'ws_session';
const SESSION_TTL_SECS = 30 * 24 * 60 * 60; // 30 days
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const MIN_SESSION_SECRET_LENGTH = 32;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/**
 * Sessions are signed only with SESSION_SECRET. There is deliberately no
 * fallback to DASHBOARD_PASSWORD: a cookie signed with the password would let
 * anyone holding one cookie brute-force the password offline.
 */
export function getSessionSecret(env: Env): string | null {
  const secret = env.SESSION_SECRET;
  if (!secret || secret.length < MIN_SESSION_SECRET_LENGTH) return null;
  if (secret === env.DASHBOARD_PASSWORD) return null;
  return secret;
}

/**
 * Bumping SESSION_VERSION (or rotating SESSION_SECRET) revokes every
 * previously issued session cookie.
 */
function getSessionVersion(env: Env): string {
  return (env.SESSION_VERSION ?? '').trim() || '1';
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', textEncoder.encode(a)),
    crypto.subtle.digest('SHA-256', textEncoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(new Uint8Array(hashA), new Uint8Array(hashB));
}

const STATION_KEY_PREFIX = 'wsk_';

/** New per-station device key: "wsk_" + 32 random bytes (base64url). Shown to the operator once. */
export function generateStationKey(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return STATION_KEY_PREFIX + toBase64Url(bytes);
}

/** Only this SHA-256 hex digest is stored; the plaintext key never touches D1. */
export async function hashStationKey(key: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(key)));
  let hex = '';
  for (const b of digest) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/** Returns the Bearer token from the Authorization header, or null. */
export function getBearerToken(request: Request): string | null {
  const authHeader = request.headers.get('Authorization') ?? '';
  if (!authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice('Bearer '.length).trim();
  return token || null;
}

/**
 * CSRF guard for mutating dashboard endpoints. Requests without an Origin
 * header are allowed (non-browser clients, and the dashboard proxy if it does
 * not forward Origin). A present Origin must match either the origin of the
 * request URL or an entry in ALLOWED_ORIGINS. Over the dashboard's BACKEND
 * service binding the request URL is the dashboard's own URL, so the
 * dashboard origin matches without configuration; ALLOWED_ORIGINS is only
 * needed when the dashboard reaches the backend at a different host
 * (BACKEND_URL fallback).
 */
export function isAllowedOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get('Origin');
  if (origin === null) return true;
  if (origin === new URL(request.url).origin) return true;
  const allowed = (env.ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  return allowed.includes(origin);
}

async function importSessionKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    textEncoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = val;
  }
  return out;
}

export async function createSessionCookie(
  request: Request,
  env: Env,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<string> {
  const secret = getSessionSecret(env);
  if (!secret) {
    throw new ConfigError(
      `SESSION_SECRET must be set (at least ${MIN_SESSION_SECRET_LENGTH} characters, different from DASHBOARD_PASSWORD)`
    );
  }
  const key = await importSessionKey(secret);
  const exp = nowSec + SESSION_TTL_SECS;
  const payload = JSON.stringify({ exp, v: getSessionVersion(env), nonce: crypto.randomUUID() });
  const payloadB64 = toBase64Url(textEncoder.encode(payload));
  const sig = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, textEncoder.encode(payloadB64))
  );
  const token = `${payloadB64}.${toBase64Url(sig)}`;

  const isHttps = new URL(request.url).protocol === 'https:';
  const attrs = [
    `${SESSION_COOKIE_NAME}=${token}`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    `Max-Age=${SESSION_TTL_SECS}`,
  ];
  if (isHttps) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

export function clearSessionCookie(request: Request): string {
  const isHttps = new URL(request.url).protocol === 'https:';
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'Path=/',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (isHttps) {
    attrs.push('Secure');
  }
  return attrs.join('; ');
}

export async function verifyDashboardSession(
  request: Request,
  env: Env,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return false;

  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;

  const payloadB64 = token.slice(0, dotIdx);
  const sigB64 = token.slice(dotIdx + 1);
  const sigBytes = fromBase64Url(sigB64);
  const payloadBytes = fromBase64Url(payloadB64);
  if (!sigBytes || !payloadBytes) return false;

  const secret = getSessionSecret(env);
  if (!secret) return false;

  const key = await importSessionKey(secret);
  const validSig = await crypto.subtle.verify(
    'HMAC',
    key,
    sigBytes,
    textEncoder.encode(payloadB64)
  );
  if (!validSig) return false;

  try {
    const parsed = JSON.parse(textDecoder.decode(payloadBytes)) as { exp?: number; v?: unknown };
    return (
      typeof parsed.exp === 'number' &&
      parsed.exp > nowSec &&
      parsed.v === getSessionVersion(env)
    );
  } catch {
    return false;
  }
}
