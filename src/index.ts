import {
  clearSessionCookie,
  createSessionCookie,
  timingSafeEqualStr,
  verifyDashboardSession,
  verifyDeviceAuth,
} from './auth';
import {
  getPresenceHistory,
  getStationStatus,
  listStations,
  normalizeStationId,
  pruneOldSamples,
  recordHeartbeat,
  resolveDefaultStationId,
  ValidationError,
} from './db';
import { StationHub } from './hub';
import type { HeartbeatPayload } from './types';

export { StationHub };

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

async function readJsonBody<T>(request: Request): Promise<T | null> {
  try {
    return (await request.json()) as T;
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);
      const { pathname } = url;
      const method = request.method.toUpperCase();
      const nowSec = Math.floor(Date.now() / 1000);

      if (pathname === '/api/health' && method === 'GET') {
        return Response.json({ ok: true, server_time: nowSec });
      }

      if (pathname === '/api/auth/login' && method === 'POST') {
        const body = await readJsonBody<{ password?: unknown }>(request);
        if (!body || typeof body.password !== 'string' || !env.DASHBOARD_PASSWORD) {
          return jsonError(401, 'Invalid password');
        }
        const ok = await timingSafeEqualStr(body.password, env.DASHBOARD_PASSWORD);
        if (!ok) {
          return jsonError(401, 'Invalid password');
        }
        const cookie = await createSessionCookie(request, env, nowSec);
        return Response.json(
          { authenticated: true, server_time: nowSec },
          { headers: { 'Set-Cookie': cookie } }
        );
      }

      if (pathname === '/api/auth/logout' && method === 'POST') {
        return Response.json(
          { authenticated: false },
          { headers: { 'Set-Cookie': clearSessionCookie(request) } }
        );
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        const authenticated = await verifyDashboardSession(request, env, nowSec);
        return Response.json({ authenticated, server_time: nowSec });
      }

      // Station device endpoints (Bearer DEVICE_API_KEY)
      if (pathname === '/api/station/heartbeat' && method === 'POST') {
        if (!(await verifyDeviceAuth(request, env))) {
          return jsonError(401, 'Unauthorized device');
        }
        const body = await readJsonBody<HeartbeatPayload>(request);
        if (!body || typeof body.is_present !== 'boolean') {
          return jsonError(400, 'Invalid heartbeat payload: is_present boolean required');
        }
        const result = await recordHeartbeat(env.DB, body, nowSec);
        const hub = env.STATION_HUB.getByName(result.station.station_id);
        ctx.waitUntil(
          hub.broadcastPresence({
            server_time: nowSec,
            station: result.station,
          })
        );
        return Response.json({
          server_time: nowSec,
          station_id: result.station.station_id,
        });
      }

      // Dashboard endpoints (Session cookie)
      if (pathname.startsWith('/api/dashboard/')) {
        if (!(await verifyDashboardSession(request, env, nowSec))) {
          return jsonError(401, 'Authentication required');
        }

        if (pathname === '/api/dashboard/stations' && method === 'GET') {
          const stations = await listStations(env.DB, nowSec);
          return Response.json({ server_time: nowSec, stations });
        }

        const requestedStationId = url.searchParams.get('station_id');
        const stationId = requestedStationId
          ? normalizeStationId(requestedStationId)
          : await resolveDefaultStationId(env.DB);

        if (pathname === '/api/dashboard/events' && method === 'GET') {
          const hub = env.STATION_HUB.getByName(stationId);
          return hub.fetch(
            new Request(
              `https://hub/connect/dashboard?station_id=${encodeURIComponent(stationId)}`,
              {
                method: 'GET',
                signal: request.signal,
              }
            )
          );
        }

        if (pathname === '/api/dashboard/status' && method === 'GET') {
          const station = await getStationStatus(env.DB, stationId, nowSec);
          return Response.json({ server_time: nowSec, station });
        }

        if (pathname === '/api/dashboard/presence' && method === 'GET') {
          const rangeParam = url.searchParams.get('range');
          const range =
            rangeParam === '7d' || rangeParam === '30d' ? rangeParam : '24h';
          const tzOffsetRaw = Number(url.searchParams.get('tz_offset') ?? '0');
          const tzOffsetMins = Number.isFinite(tzOffsetRaw)
            ? Math.max(-840, Math.min(840, Math.trunc(tzOffsetRaw)))
            : 0;
          const history = await getPresenceHistory(
            env.DB,
            stationId,
            range,
            tzOffsetMins,
            nowSec
          );
          return Response.json(history);
        }
      }

      return jsonError(404, 'Not found');
    } catch (err) {
      if (err instanceof ValidationError) {
        return jsonError(400, err.message);
      }
      console.error('Unhandled worker error:', err);
      return jsonError(500, 'Internal server error');
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    ctx.waitUntil(
      pruneOldSamples(env.DB, nowSec).then((deleted) => {
        console.log(JSON.stringify({ event: 'prune_samples', deleted, nowSec }));
      })
    );
  },
};
