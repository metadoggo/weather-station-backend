import {
  ConfigError,
  clearSessionCookie,
  createSessionCookie,
  generateStationKey,
  getBearerToken,
  hashStationKey,
  isAllowedOrigin,
  timingSafeEqualStr,
  verifyDashboardSession,
} from './auth';
import {
  findStationIdByKeyHash,
  getPresenceHistory,
  getStationStatus,
  isValidTimeZone,
  issueStationKey,
  listStations,
  normalizeStationId,
  parseMaxStations,
  pruneOldSessions,
  recordHeartbeat,
  resolveDefaultStationId,
  revokeStationKey,
  StationLimitError,
  StationNotFoundError,
  ValidationError,
} from './db';
import { StationHub } from './hub';
import {
  checkLoginAllowed,
  clientKeyForIp,
  getClientIp,
  pruneLoginAttempts,
  recordLoginFailure,
  recordLoginSuccess,
} from './ratelimit';
import type { HeartbeatPayload } from './types';

export { StationHub };

function jsonError(status: number, error: string): Response {
  return Response.json({ error }, { status });
}

const LOGIN_MAX_BODY_BYTES = 4 * 1024;
const HEARTBEAT_MAX_BODY_BYTES = 4 * 1024;
const STATION_KEY_MAX_BODY_BYTES = 4 * 1024;
const STATION_ID_RE = /^[a-zA-Z0-9_-]{1,48}$/;
const STATION_KEY_PATH_RE = /^\/api\/dashboard\/stations\/([^/]+)\/key$/;

class PayloadTooLargeError extends Error {}

/** Reads at most `maxBytes` of the body (regardless of Content-Length) and parses it as JSON. */
async function readJsonBody<T>(request: Request, maxBytes: number): Promise<T | null> {
  const declared = Number(request.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PayloadTooLargeError();
  }
  if (!request.body) return null;

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new PayloadTooLargeError();
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes)) as T;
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
        const clientKey = clientKeyForIp(getClientIp(request));
        const gate = await checkLoginAllowed(env.DB, clientKey, nowSec);
        if (!gate.allowed) {
          return Response.json(
            { error: 'Too many login attempts. Try again later.' },
            { status: 429, headers: { 'Retry-After': String(gate.retryAfterSecs) } }
          );
        }
        const body = await readJsonBody<{ password?: unknown }>(request, LOGIN_MAX_BODY_BYTES);
        if (!body || typeof body.password !== 'string' || !env.DASHBOARD_PASSWORD) {
          await recordLoginFailure(env.DB, nowSec);
          return jsonError(401, 'Invalid password');
        }
        const ok = await timingSafeEqualStr(body.password, env.DASHBOARD_PASSWORD);
        if (!ok) {
          await recordLoginFailure(env.DB, nowSec);
          return jsonError(401, 'Invalid password');
        }
        const cookie = await createSessionCookie(request, env, nowSec);
        await recordLoginSuccess(env.DB, clientKey);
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

      // Station device endpoints (Bearer <per-station key>)
      if (pathname === '/api/station/heartbeat' && method === 'POST') {
        const token = getBearerToken(request);
        const keyStationId = token
          ? await findStationIdByKeyHash(env.DB, await hashStationKey(token))
          : null;
        if (!keyStationId) {
          return jsonError(401, 'Unauthorized device');
        }
        const body = await readJsonBody<HeartbeatPayload>(request, HEARTBEAT_MAX_BODY_BYTES);
        if (
          !body ||
          typeof body !== 'object' ||
          Array.isArray(body) ||
          typeof body.is_present !== 'boolean'
        ) {
          return jsonError(400, 'Invalid heartbeat payload: is_present boolean required');
        }
        // The key decides the station; a body station_id is only a consistency check.
        if (body.station_id !== undefined && body.station_id !== null) {
          if (typeof body.station_id !== 'string') {
            return jsonError(400, 'Invalid station_id: must be a string');
          }
          const claimed = body.station_id.trim();
          if (claimed && claimed !== keyStationId) {
            return jsonError(403, 'station_id does not match the station key');
          }
        }
        const result = await recordHeartbeat(env.DB, keyStationId, body, nowSec);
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

        // CSRF: the session cookie is SameSite=Lax, and mutating requests from
        // a browser must also come from the dashboard's own origin.
        if (method !== 'GET' && method !== 'HEAD' && !isAllowedOrigin(request, env)) {
          return jsonError(403, 'Cross-origin request rejected');
        }

        if (pathname === '/api/dashboard/stations/keys' && method === 'POST') {
          const body = await readJsonBody<{ station_id?: unknown; name?: unknown }>(
            request,
            STATION_KEY_MAX_BODY_BYTES
          );
          if (
            !body ||
            typeof body !== 'object' ||
            typeof body.station_id !== 'string' ||
            !STATION_ID_RE.test(body.station_id)
          ) {
            return jsonError(
              400,
              'Invalid station_id format (use 1-48 alphanumeric, _ or - characters)'
            );
          }
          if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') {
            return jsonError(400, 'Invalid name: must be a string');
          }
          const name = typeof body.name === 'string' ? body.name.trim().slice(0, 64) || null : null;
          const apiKey = generateStationKey();
          await issueStationKey(
            env.DB,
            body.station_id,
            name,
            await hashStationKey(apiKey),
            nowSec,
            parseMaxStations(env.MAX_STATIONS)
          );
          return Response.json(
            { station_id: body.station_id, api_key: apiKey },
            { headers: { 'Cache-Control': 'no-store' } }
          );
        }

        const keyPathMatch = STATION_KEY_PATH_RE.exec(pathname);
        if (keyPathMatch && method === 'DELETE') {
          let keyStationId: string;
          try {
            keyStationId = decodeURIComponent(keyPathMatch[1]);
          } catch {
            return jsonError(400, 'Invalid station_id');
          }
          if (!STATION_ID_RE.test(keyStationId)) {
            return jsonError(400, 'Invalid station_id');
          }
          if (!(await revokeStationKey(env.DB, keyStationId))) {
            return jsonError(404, 'Station has no key');
          }
          return new Response(null, { status: 204 });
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
          const tzParam = url.searchParams.get('tz');
          const timeZone = tzParam && isValidTimeZone(tzParam) ? tzParam : null;
          const history = await getPresenceHistory(
            env.DB,
            stationId,
            range,
            tzOffsetMins,
            nowSec,
            timeZone
          );
          return Response.json(history);
        }
      }

      return jsonError(404, 'Not found');
    } catch (err) {
      if (err instanceof ValidationError) {
        return jsonError(400, err.message);
      }
      if (err instanceof PayloadTooLargeError) {
        return jsonError(413, 'Request body too large');
      }
      if (err instanceof StationLimitError) {
        return jsonError(403, err.message);
      }
      if (err instanceof StationNotFoundError) {
        return jsonError(401, 'Unauthorized device');
      }
      if (err instanceof ConfigError) {
        console.error('Configuration error:', err.message);
        return jsonError(500, 'Server misconfigured');
      }
      console.error('Unhandled worker error:', err);
      return jsonError(500, 'Internal server error');
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const nowSec = Math.floor(Date.now() / 1000);
    ctx.waitUntil(
      Promise.all([pruneOldSessions(env.DB, nowSec), pruneLoginAttempts(env.DB, nowSec)]).then(
        ([presence, loginAttempts]) => {
          console.log(JSON.stringify({ event: 'prune', ...presence, loginAttempts, nowSec }));
        }
      )
    );
  },
};
