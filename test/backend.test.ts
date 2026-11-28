import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS stations (
  station_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Weather Station',
  is_present INTEGER NOT NULL DEFAULT 0,
  distance_cm INTEGER NOT NULL DEFAULT 0,
  energy INTEGER NOT NULL DEFAULT 0,
  display_power INTEGER NOT NULL DEFAULT 0,
  matrix_width INTEGER NOT NULL DEFAULT 96,
  matrix_height INTEGER NOT NULL DEFAULT 32,
  ip_addr TEXT,
  last_seen_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS presence_samples (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id TEXT NOT NULL,
  recorded_at INTEGER NOT NULL,
  is_present INTEGER NOT NULL,
  distance_cm INTEGER NOT NULL DEFAULT 0,
  energy INTEGER NOT NULL DEFAULT 0,
  display_power INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS presence_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  station_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  last_seen_at INTEGER NOT NULL,
  peak_energy INTEGER NOT NULL DEFAULT 0,
  distance_sum INTEGER NOT NULL DEFAULT 0,
  sample_count INTEGER NOT NULL DEFAULT 1
);
`;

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

describe('weather-station-backend', () => {
  beforeAll(async () => {
    for (const stmt of SCHEMA_SQL.split(';').map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(stmt).run();
    }
  });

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

    const hb1 = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer dev-station-key',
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
        Authorization: 'Bearer dev-station-key',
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

    const stationSseRes = await SELF.fetch(
      'http://localhost/api/station/events?station_id=default',
      {
        headers: { Authorization: 'Bearer dev-station-key' },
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
          Authorization: 'Bearer dev-station-key',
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

    const kitchenHb1 = await SELF.fetch('http://localhost/api/station/heartbeat', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer dev-station-key',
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
          Authorization: 'Bearer dev-station-key',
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
