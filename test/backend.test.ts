import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { createSessionCookie, verifyDashboardSession } from '../src/auth';
import { getPresenceHistory, pruneOldSessions } from '../src/db';

async function loginCookie(): Promise<string> {
  const res = await SELF.fetch('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'weather-admin' }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get('Set-Cookie');
  expect(setCookie).toBeTruthy();
  return setCookie!.split(';')[0];
}

async function issueKey(
  cookie: string,
  stationId: string,
  extra: { name?: string; headers?: Record<string, string> } = {}
): Promise<Response> {
  return SELF.fetch('http://localhost/api/dashboard/stations/keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie, ...extra.headers },
    body: JSON.stringify({ station_id: stationId, name: extra.name }),
  });
}

async function stationKey(stationId: string, cookie?: string): Promise<string> {
  const res = await issueKey(cookie ?? (await loginCookie()), stationId);
  expect(res.status).toBe(200);
  const json = (await res.json()) as { station_id: string; api_key: string };
  expect(json.station_id).toBe(stationId);
  return json.api_key;
}

describe('weather-station-backend', () => {
  it('rejects unauthenticated requests and authenticates dashboard login', async () => {
    const unauthStatus = await SELF.fetch('http://localhost/api/dashboard/status');
    expect(unauthStatus.status).toBe(401);

    const unauthHeartbeat = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_present: true }),
    });
    expect(unauthHeartbeat.status).toBe(401);

    const badLogin = await SELF.fetch('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong' }),
    });
    expect(badLogin.status).toBe(401);

    const cookie = await loginCookie();
    const meRes = await SELF.fetch('http://localhost/api/auth/me', {
      headers: { Cookie: cookie },
    });
    expect(await meRes.json()).toMatchObject({ authenticated: true });
  });

  it('records presence sessions and returns history KPIs', async () => {
    const cookie = await loginCookie();
    const key = await stationKey('default', cookie);

    const hb1 = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        station_id: 'default',
        is_present: true,
        distance_cm: 120,
        energy: 450,
        display_power: true,
        matrix_width: 96,
        matrix_height: 32,
      }),
    });
    expect(hb1.status).toBe(200);

    const statusRes = await SELF.fetch('http://localhost/api/dashboard/status', {
      headers: { Cookie: cookie },
    });
    const statusJson = (await statusRes.json()) as {
      station: { online: boolean; is_present: boolean; distance_cm: number };
    };
    expect(statusJson.station.online).toBe(true);
    expect(statusJson.station.is_present).toBe(true);
    expect(statusJson.station.distance_cm).toBe(120);

    const hb2 = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        station_id: 'default',
        is_present: false,
        distance_cm: 0,
        energy: 0,
        display_power: false,
      }),
    });
    expect(hb2.status).toBe(200);

    const histRes = await SELF.fetch('http://localhost/api/dashboard/presence?range=24h', {
      headers: { Cookie: cookie },
    });
    expect(histRes.status).toBe(200);
    const histJson = (await histRes.json()) as {
      kpis: { session_count: number };
      buckets: unknown[];
      sessions: unknown[];
    };
    expect(histJson.kpis.session_count).toBeGreaterThanOrEqual(1);
    expect(histJson.buckets.length).toBe(24);
    expect(histJson.sessions.length).toBeGreaterThanOrEqual(1);
  });

  it('disables station SSE endpoint and streams presence updates to dashboard SSE', async () => {
    const cookie = await loginCookie();
    const key = await stationKey('default', cookie);

    const stationSseRes = await SELF.fetch(
      'http://localhost/api/station/events?station_id=default',
      {
        headers: { Authorization: `Bearer ${key}` },
      }
    );
    expect(stationSseRes.status).toBe(404);

    const ac = new AbortController();
    const dashSseRes = await SELF.fetch('http://localhost/api/dashboard/events', {
      headers: { Cookie: cookie },
      signal: ac.signal,
    });
    expect(dashSseRes.status).toBe(200);
    expect(dashSseRes.headers.get('Content-Type')).toContain('text/event-stream');
    expect(dashSseRes.body).toBeTruthy();

    const reader = dashSseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    async function readUntil(substring: string): Promise<string> {
      const deadline = Date.now() + 3000;
      while (!buffer.includes(substring)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${substring}; got: ${buffer}`);
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    }

    try {
      await readUntil('event: snapshot');
      expect(buffer).toContain('event: snapshot');

      const hbRes = await SELF.fetch('http://localhost/api/station/heartbeat', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          station_id: 'default',
          is_present: true,
          distance_cm: 135,
          energy: 620,
          display_power: true,
        }),
      });
      expect(hbRes.status).toBe(200);

      await readUntil('event: presence');
      const presenceIdx = buffer.indexOf('event: presence');
      const presenceFrame = buffer.slice(presenceIdx);
      expect(presenceFrame).toContain('"is_present":true');
      expect(presenceFrame).toContain('"distance_cm":135');
      expect(presenceFrame).toContain('"energy":620');
      expect(presenceFrame).toContain('"display_power":true');
    } finally {
      ac.abort();
      await reader.cancel().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });

  it('lists stations and defaults dashboard queries to the most recently active station', async () => {
    const cookie = await loginCookie();

    // Seed 'default' station then mark it stale in D1 so 'kitchen' is the most recently active
    const staleSec = Math.floor(Date.now() / 1000) - 600;
    await env.DB.prepare(
      `INSERT INTO stations (
         station_id, name, is_present, distance_cm, energy, display_power,
         matrix_width, matrix_height, ip_addr, last_seen_at, updated_at
       ) VALUES (?, 'Weather Station', 0, 0, 0, 0, 96, 32, NULL, ?, ?)`
    )
      .bind('default', staleSec, staleSec)
      .run();
    const key = await stationKey('kitchen', cookie);

    const kitchenHb1 = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        station_id: 'kitchen',
        is_present: true,
        distance_cm: 85,
        energy: 910,
        display_power: true,
        ip_addr: '192.168.4.43',
      }),
    });
    expect(kitchenHb1.status).toBe(200);

    const listRes = await SELF.fetch('http://localhost/api/dashboard/stations', {
      headers: { Cookie: cookie },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      stations: { station_id: string; online: boolean }[];
    };
    expect(listJson.stations.length).toBeGreaterThanOrEqual(2);
    expect(listJson.stations[0]).toMatchObject({ station_id: 'kitchen', online: true });

    const autoStatusRes = await SELF.fetch('http://localhost/api/dashboard/status', {
      headers: { Cookie: cookie },
    });
    expect(autoStatusRes.status).toBe(200);
    const autoStatusJson = (await autoStatusRes.json()) as {
      station: { station_id: string; online: boolean; distance_cm: number };
    };
    expect(autoStatusJson.station).toMatchObject({
      station_id: 'kitchen',
      online: true,
      distance_cm: 85,
    });

    const explicitDefaultRes = await SELF.fetch(
      'http://localhost/api/dashboard/status?station_id=default',
      { headers: { Cookie: cookie } }
    );
    expect(explicitDefaultRes.status).toBe(200);
    const explicitDefaultJson = (await explicitDefaultRes.json()) as {
      station: { station_id: string; online: boolean };
    };
    expect(explicitDefaultJson.station).toMatchObject({
      station_id: 'default',
      online: false,
    });

    const ac = new AbortController();
    const dashSseRes = await SELF.fetch('http://localhost/api/dashboard/events', {
      headers: { Cookie: cookie },
      signal: ac.signal,
    });
    expect(dashSseRes.status).toBe(200);
    const reader = dashSseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    async function readUntil(substring: string): Promise<string> {
      const deadline = Date.now() + 3000;
      while (!buffer.includes(substring)) {
        if (Date.now() > deadline) {
          throw new Error(`Timed out waiting for ${substring}; got: ${buffer}`);
        }
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
      return buffer;
    }

    try {
      await readUntil('event: snapshot');
      expect(buffer).toContain('"station_id":"kitchen"');

      const kitchenHb2 = await SELF.fetch('http://localhost/api/station/heartbeat', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          station_id: 'kitchen',
          is_present: false,
          distance_cm: 0,
          energy: 0,
          display_power: false,
        }),
      });
      expect(kitchenHb2.status).toBe(200);

      await readUntil('event: presence');
      const presenceFrame = buffer.slice(buffer.indexOf('event: presence'));
      expect(presenceFrame).toContain('"station_id":"kitchen"');
      expect(presenceFrame).toContain('"is_present":false');
    } finally {
      ac.abort();
      await reader.cancel().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  });
});

function login(password: string, headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch('http://localhost/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ password }),
  });
}

function heartbeat(key: string, body: unknown): Promise<Response> {
  return SELF.fetch('http://localhost/api/station/heartbeat', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function insertSession(
  stationId: string,
  startedAt: number,
  endedAt: number | null,
  lastSeenAt = endedAt ?? startedAt
): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO presence_sessions (station_id, started_at, ended_at, last_seen_at, peak_energy, distance_sum, sample_count)
     VALUES (?, ?, ?, ?, 100, 100, 1)`
  )
    .bind(stationId, startedAt, endedAt, lastSeenAt)
    .run();
}

describe('login rate limiting', () => {
  it('locks out a client after repeated failures, even for the right password', async () => {
    const ip = { 'X-Client-IP': '203.0.113.7' };
    for (let i = 0; i < 5; i++) {
      expect((await login('wrong', ip)).status).toBe(401);
    }
    const locked = await login('weather-admin', ip);
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('Retry-After'))).toBeGreaterThan(0);

    // Other clients are unaffected.
    expect((await login('weather-admin', { 'X-Client-IP': '203.0.113.8' })).status).toBe(200);
  });

  it('prefers CF-Connecting-IP over X-Client-IP', async () => {
    for (let i = 0; i < 5; i++) {
      await login('wrong', { 'CF-Connecting-IP': '198.51.100.1', 'X-Client-IP': `10.0.0.${i}` });
    }
    const res = await login('weather-admin', {
      'CF-Connecting-IP': '198.51.100.1',
      'X-Client-IP': '10.0.0.99',
    });
    expect(res.status).toBe(429);
  });

  it('groups IPv6 clients by /64', async () => {
    for (let i = 1; i <= 5; i++) {
      await login('wrong', { 'X-Client-IP': `2001:db8:1:2::${i}` });
    }
    expect((await login('weather-admin', { 'X-Client-IP': '2001:db8:1:2:abcd::1' })).status).toBe(
      429
    );
    expect((await login('weather-admin', { 'X-Client-IP': '2001:db8:1:3::1' })).status).toBe(200);
  });

  it('clears the client counter after a successful login', async () => {
    const ip = { 'X-Client-IP': '203.0.113.20' };
    for (let i = 0; i < 4; i++) await login('wrong', ip);
    expect((await login('weather-admin', ip)).status).toBe(200);
    for (let i = 0; i < 4; i++) expect((await login('wrong', ip)).status).toBe(401);
  });

  it('applies a global lockout once total failures pass the cap', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    await env.DB.prepare(
      `INSERT INTO login_attempts (client_key, window_start, attempts, locked_until) VALUES ('global', ?, 100, 0)`
    )
      .bind(nowSec)
      .run();
    expect((await login('wrong', { 'X-Client-IP': '192.0.2.1' })).status).toBe(401);
    expect((await login('weather-admin', { 'X-Client-IP': '192.0.2.2' })).status).toBe(429);
  });

  it('starts a fresh window once a lockout ends instead of re-tripping', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    // Global cap was hit 20 minutes ago; the 15 minute lockout has ended but
    // the 1 hour window has not.
    await env.DB.prepare(
      `INSERT INTO login_attempts (client_key, window_start, attempts, locked_until) VALUES ('global', ?, 101, ?)`
    )
      .bind(nowSec - 20 * 60, nowSec - 5 * 60)
      .run();
    expect((await login('wrong', { 'X-Client-IP': '192.0.2.10' })).status).toBe(401);
    expect((await login('weather-admin', { 'X-Client-IP': '192.0.2.11' })).status).toBe(200);
    const row = await env.DB.prepare(
      `SELECT attempts, locked_until FROM login_attempts WHERE client_key = 'global'`
    ).first<{ attempts: number; locked_until: number }>();
    expect(row).toEqual({ attempts: 1, locked_until: 0 });
  });

  it('rejects oversized login bodies with 413', async () => {
    const res = await SELF.fetch('http://localhost/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'x'.repeat(10_000) }),
    });
    expect(res.status).toBe(413);
  });
});

describe('session signing', () => {
  const req = new Request('https://example.com/api/auth/login');

  function cookieRequest(setCookie: string): Request {
    return new Request('https://example.com/', { headers: { Cookie: setCookie.split(';')[0] } });
  }

  it('refuses to issue or accept sessions without a proper SESSION_SECRET', async () => {
    const noSecret = { ...env, SESSION_SECRET: '' };
    await expect(createSessionCookie(req, noSecret)).rejects.toThrow(/SESSION_SECRET/);

    const sameAsPassword = { ...env, SESSION_SECRET: 'p'.repeat(40), DASHBOARD_PASSWORD: 'p'.repeat(40) };
    await expect(createSessionCookie(req, sameAsPassword)).rejects.toThrow(/SESSION_SECRET/);

    const cookie = await createSessionCookie(req, env);
    expect(await verifyDashboardSession(cookieRequest(cookie), env)).toBe(true);
    expect(await verifyDashboardSession(cookieRequest(cookie), noSecret)).toBe(false);
  });

  it('revokes existing sessions when SESSION_VERSION changes', async () => {
    const cookie = await createSessionCookie(req, env);
    expect(await verifyDashboardSession(cookieRequest(cookie), { ...env, SESSION_VERSION: '1' })).toBe(
      true
    );
    expect(await verifyDashboardSession(cookieRequest(cookie), { ...env, SESSION_VERSION: '2' })).toBe(
      false
    );
  });
});

describe('heartbeat validation', () => {
  it('returns 400 for wrongly typed fields', async () => {
    const key = await stationKey('typed');
    expect((await heartbeat(key, { is_present: true, station_id: 42 })).status).toBe(400);
    expect((await heartbeat(key, { is_present: true, name: {} })).status).toBe(400);
    expect((await heartbeat(key, { is_present: true, ip_addr: 7 })).status).toBe(400);
    expect((await heartbeat(key, { is_present: true, distance_cm: '12' })).status).toBe(400);
    expect((await heartbeat(key, { is_present: true, display_power: 1 })).status).toBe(400);
    expect((await heartbeat(key, [true])).status).toBe(400);
  });

  it('rejects oversized heartbeat bodies with 413', async () => {
    const key = await stationKey('big');
    expect((await heartbeat(key, { is_present: true, name: 'x'.repeat(10_000) })).status).toBe(413);
  });
});

describe('per-station keys', () => {
  it('issues wsk_ keys and stores only their SHA-256 hash', async () => {
    const key = await stationKey('hashed');
    expect(key).toMatch(/^wsk_[A-Za-z0-9_-]{43}$/);
    const row = await env.DB.prepare(
      `SELECT key_hash FROM station_keys WHERE station_id = 'hashed'`
    ).first<{ key_hash: string }>();
    const digest = new Uint8Array(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
    );
    const hex = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(row?.key_hash).toBe(hex);
    expect(row?.key_hash).not.toContain(key);
  });

  it('accepts a valid key and takes station_id from it', async () => {
    const key = await stationKey('porch');
    const res = await heartbeat(key, { is_present: true, distance_cm: 50 });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ station_id: 'porch' });
    expect((await heartbeat(key, { is_present: false, station_id: 'porch' })).status).toBe(200);
  });

  it('rejects unknown or missing keys with 401', async () => {
    await stationKey('known');
    expect((await heartbeat('wsk_not-a-real-key', { is_present: true })).status).toBe(401);
    const noAuth = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_present: true }),
    });
    expect(noAuth.status).toBe(401);
  });

  it('rejects a body station_id that differs from the key station with 403', async () => {
    const key = await stationKey('garage');
    await stationKey('attic');
    expect((await heartbeat(key, { is_present: true, station_id: 'attic' })).status).toBe(403);
    const attic = await env.DB.prepare(
      `SELECT last_seen_at FROM stations WHERE station_id = 'attic'`
    ).first<{ last_seen_at: number }>();
    expect(attic?.last_seen_at).toBe(0);
  });

  it('rotating a key invalidates the old one', async () => {
    const cookie = await loginCookie();
    const oldKey = await stationKey('rotate', cookie);
    expect((await heartbeat(oldKey, { is_present: true })).status).toBe(200);
    const newKey = await stationKey('rotate', cookie);
    expect(newKey).not.toBe(oldKey);
    expect((await heartbeat(oldKey, { is_present: true })).status).toBe(401);
    expect((await heartbeat(newKey, { is_present: true })).status).toBe(200);
    const { results } = await env.DB.prepare(
      `SELECT station_id FROM station_keys WHERE station_id = 'rotate'`
    ).all();
    expect(results.length).toBe(1);
  });

  it('revokes keys with DELETE and returns 404 when there is none', async () => {
    const cookie = await loginCookie();
    const key = await stationKey('revoke', cookie);
    const del = () =>
      SELF.fetch('http://localhost/api/dashboard/stations/revoke/key', {
        method: 'DELETE',
        headers: { Cookie: cookie },
      });
    expect((await del()).status).toBe(204);
    expect((await heartbeat(key, { is_present: true })).status).toBe(401);
    expect((await del()).status).toBe(404);

    const unauth = await SELF.fetch('http://localhost/api/dashboard/stations/revoke/key', {
      method: 'DELETE',
    });
    expect(unauth.status).toBe(401);
  });

  it('requires a dashboard session and a valid station_id to issue keys', async () => {
    const unauth = await SELF.fetch('http://localhost/api/dashboard/stations/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ station_id: 'x' }),
    });
    expect(unauth.status).toBe(401);
    const cookie = await loginCookie();
    expect((await issueKey(cookie, 'bad id!')).status).toBe(400);
    expect((await issueKey(cookie, 'a'.repeat(49))).status).toBe(400);
  });

  it('creates the station row only through key issuance', async () => {
    await stationKey('only');
    const { results } = await env.DB.prepare('SELECT station_id FROM stations').all();
    expect(results.map((r) => r.station_id)).toEqual(['only']);
  });

  it('caps the number of stations created by key issuance (MAX_STATIONS=5 in tests)', async () => {
    const cookie = await loginCookie();
    for (let i = 0; i < 5; i++) await stationKey(`cap-${i}`, cookie);
    expect((await issueKey(cookie, 'cap-new')).status).toBe(403);
    // Rotating an existing station's key is still allowed at the cap.
    expect((await issueKey(cookie, 'cap-0')).status).toBe(200);
  });

  it('rejects cross-origin mutating dashboard requests', async () => {
    const cookie = await loginCookie();
    const evil = await issueKey(cookie, 'csrf', { headers: { Origin: 'https://evil.example' } });
    expect(evil.status).toBe(403);
    expect(
      (await env.DB.prepare(`SELECT 1 FROM stations WHERE station_id = 'csrf'`).first())
    ).toBeNull();

    const evilDelete = await SELF.fetch('http://localhost/api/dashboard/stations/csrf/key', {
      method: 'DELETE',
      headers: { Cookie: cookie, Origin: 'null' },
    });
    expect(evilDelete.status).toBe(403);

    const same = await issueKey(cookie, 'csrf', { headers: { Origin: 'http://localhost' } });
    expect(same.status).toBe(200);
    const noOrigin = await issueKey(cookie, 'csrf');
    expect(noOrigin.status).toBe(200);
  });

  it('lists has_key and key_created_at for each station', async () => {
    const cookie = await loginCookie();
    await stationKey('keyed', cookie);
    await stationKey('unkeyed', cookie);
    await SELF.fetch('http://localhost/api/dashboard/stations/unkeyed/key', {
      method: 'DELETE',
      headers: { Cookie: cookie },
    });
    const res = await SELF.fetch('http://localhost/api/dashboard/stations', {
      headers: { Cookie: cookie },
    });
    const json = (await res.json()) as {
      stations: { station_id: string; has_key: boolean; key_created_at: number | null; online: boolean }[];
    };
    const byId = Object.fromEntries(json.stations.map((st) => [st.station_id, st]));
    expect(byId.keyed.has_key).toBe(true);
    expect(byId.keyed.key_created_at).toBeGreaterThan(0);
    expect(byId.keyed.online).toBe(false);
    expect(byId.unkeyed).toMatchObject({ has_key: false, key_created_at: null });
  });

  it('keeps the name given at issuance when heartbeats omit it', async () => {
    const cookie = await loginCookie();
    const res = await issueKey(cookie, 'named', { name: 'Living Room' });
    const { api_key } = (await res.json()) as { api_key: string };
    expect((await heartbeat(api_key, { is_present: true })).status).toBe(200);
    const row = await env.DB.prepare(
      `SELECT name FROM stations WHERE station_id = 'named'`
    ).first<{ name: string }>();
    expect(row?.name).toBe('Living Room');
  });
});

describe('presence history', () => {
  it('counts every session in the window, not just the newest 500', async () => {
    const nowSec = 1_790_000_000;
    const stmts = [];
    for (let i = 0; i < 700; i++) {
      const start = nowSec - 29 * 86400 + i * 3000;
      stmts.push(
        env.DB.prepare(
          `INSERT INTO presence_sessions (station_id, started_at, ended_at, last_seen_at) VALUES ('many', ?, ?, ?)`
        ).bind(start, start + 60, start + 60)
      );
    }
    await env.DB.batch(stmts);

    const hist = await getPresenceHistory(env.DB, 'many', '30d', 0, nowSec);
    expect(hist.kpis.session_count).toBe(700);
    expect(hist.kpis.total_occupied_secs).toBe(700 * 60);
    expect(hist.sessions.length).toBe(50);
    expect(hist.buckets.reduce((n, b) => n + b.sessions, 0)).toBe(700);
  });

  it('omits stale open sessions that went quiet before the window', async () => {
    const nowSec = 1_790_000_000;
    await insertSession('stale', nowSec - 10 * 86400, null, nowSec - 10 * 86400 + 30);
    await insertSession('stale', nowSec - 3600, nowSec - 3000);

    const hist = await getPresenceHistory(env.DB, 'stale', '24h', 0, nowSec);
    expect(hist.sessions.length).toBe(1);
    expect(hist.kpis.session_count).toBe(1);
  });

  it('aligns 24h buckets to whole hours so starts are stable across refreshes', async () => {
    const nowSec = 1_790_000_000 + 1234;
    const a = await getPresenceHistory(env.DB, 'hours', '24h', 0, nowSec);
    const b = await getPresenceHistory(env.DB, 'hours', '24h', 0, nowSec + 60);
    expect(a.buckets.length).toBe(24);
    expect(a.buckets.map((x) => x.start)).toEqual(b.buckets.map((x) => x.start));
    expect(a.buckets[0].start % 3600).toBe(0);
    expect(a.buckets[23].start).toBeLessThanOrEqual(nowSec);
    expect(a.buckets[23].end).toBeGreaterThanOrEqual(nowSec);
  });

  it('aligns day buckets to local midnight across DST changes when tz is given', async () => {
    // 2026-11-15 12:00 UTC; the 30d window spans the 2026-11-01 DST change in New York.
    const nowSec = Date.UTC(2026, 10, 15, 12) / 1000;
    const hist = await getPresenceHistory(env.DB, 'dst', '30d', 300, nowSec, 'America/New_York');
    expect(hist.buckets.length).toBe(30);
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
    });
    for (const b of hist.buckets) {
      expect(fmt.format(new Date(b.start * 1000))).toBe('00:00');
    }
    // Days before the change are 5h behind UTC midnight + 1h (EDT), after are EST.
    expect(hist.buckets[0].start).toBe(Date.UTC(2026, 9, 17, 4) / 1000);
    expect(hist.buckets[29].start).toBe(Date.UTC(2026, 10, 15, 5) / 1000);
    const nov1 = hist.buckets.find((b) => b.start === Date.UTC(2026, 10, 1, 4) / 1000)!;
    expect(nov1.end - nov1.start).toBe(25 * 3600);
  });

  it('accepts the tz query parameter and ignores invalid zones', async () => {
    const cookie = await loginCookie();
    const ok = await SELF.fetch(
      'http://localhost/api/dashboard/presence?range=7d&tz=Europe%2FLondon&tz_offset=0',
      { headers: { Cookie: cookie } }
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { buckets: unknown[] }).buckets.length).toBe(7);

    const bad = await SELF.fetch('http://localhost/api/dashboard/presence?range=7d&tz=Not%2FAZone', {
      headers: { Cookie: cookie },
    });
    expect(bad.status).toBe(200);
  });
});

describe('scheduled pruning', () => {
  it('closes stale open sessions and deletes sessions past retention', async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    await insertSession('prune', nowSec - 100 * 86400, nowSec - 100 * 86400 + 60);
    await insertSession('prune', nowSec - 3600, null, nowSec - 3000);
    await insertSession('prune', nowSec - 60, null, nowSec - 10);

    const res = await pruneOldSessions(env.DB, nowSec);
    expect(res.sessions).toBe(1);
    expect(res.closedSessions).toBe(1);

    const { results } = await env.DB.prepare(
      `SELECT started_at, ended_at, last_seen_at FROM presence_sessions WHERE station_id = 'prune' ORDER BY started_at`
    ).all<{ started_at: number; ended_at: number | null; last_seen_at: number }>();
    expect(results.length).toBe(2);
    expect(results[0].ended_at).toBe(results[0].last_seen_at);
    expect(results[1].ended_at).toBeNull();
  });
});
