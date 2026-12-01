import type {
  HeartbeatPayload,
  PresenceBucket,
  PresenceHistoryResponse,
  PresenceInterval,
  PresenceSessionSummary,
  StationListItem,
  StationStatus,
} from './types';

export const DEFAULT_STATION_ID = 'default';
export const OFFLINE_THRESHOLD_SECS = 150;
const RETENTION_SECS = 90 * 24 * 60 * 60;
const DEFAULT_MAX_STATIONS = 20;
const MAX_SESSION_LIST = 50;

interface StationRow {
  station_id: string;
  name: string;
  is_present: number;
  distance_cm: number;
  energy: number;
  display_power: number;
  matrix_width: number;
  matrix_height: number;
  ip_addr: string | null;
  last_seen_at: number;
  updated_at: number;
}

interface SessionRow {
  id: number;
  station_id: string;
  started_at: number;
  ended_at: number | null;
  last_seen_at: number;
  peak_energy: number;
  distance_sum: number;
  sample_count: number;
}

export function normalizeStationId(raw?: unknown): string {
  if (raw !== undefined && raw !== null && typeof raw !== 'string') {
    throw new ValidationError('Invalid station_id: must be a string');
  }
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return DEFAULT_STATION_ID;
  if (!/^[a-zA-Z0-9_-]{1,48}$/.test(trimmed)) {
    throw new ValidationError('Invalid station_id format (use 1-48 alphanumeric, _ or - characters)');
  }
  return trimmed;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class StationLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StationLimitError';
  }
}

export class StationNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StationNotFoundError';
  }
}

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new ValidationError(`Invalid ${field}: must be a string`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'number') {
    throw new ValidationError(`Invalid ${field}: must be a number`);
  }
}

function optionalBoolean(value: unknown, field: string): void {
  if (value === undefined || value === null) return;
  if (typeof value !== 'boolean') {
    throw new ValidationError(`Invalid ${field}: must be a boolean`);
  }
}

export function parseMaxStations(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_MAX_STATIONS;
}

function mapStationRow(row: StationRow | null, stationId: string, nowSec: number): StationStatus {
  if (!row) {
    return {
      station_id: stationId,
      name: 'Weather Station',
      online: false,
      is_present: false,
      distance_cm: 0,
      energy: 0,
      display_power: false,
      matrix_width: 96,
      matrix_height: 32,
      ip_addr: null,
      last_seen_at: 0,
      updated_at: 0,
    };
  }
  const online = nowSec - row.last_seen_at <= OFFLINE_THRESHOLD_SECS;
  return {
    station_id: row.station_id,
    name: row.name,
    online,
    is_present: online ? row.is_present === 1 : false,
    distance_cm: online ? row.distance_cm : 0,
    energy: online ? row.energy : 0,
    display_power: online ? row.display_power === 1 : false,
    matrix_width: row.matrix_width,
    matrix_height: row.matrix_height,
    ip_addr: row.ip_addr,
    last_seen_at: row.last_seen_at,
    updated_at: row.updated_at,
  };
}

export async function getStationStatus(
  db: D1Database,
  stationId: string,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<StationStatus> {
  const row = await db
    .prepare('SELECT * FROM stations WHERE station_id = ?')
    .bind(stationId)
    .first<StationRow>();
  return mapStationRow(row, stationId, nowSec);
}

export async function listStations(
  db: D1Database,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<StationListItem[]> {
  const { results } = await db
    .prepare(
      `SELECT s.*, k.created_at AS key_created_at
       FROM stations s LEFT JOIN station_keys k ON k.station_id = s.station_id
       ORDER BY s.last_seen_at DESC, s.station_id ASC LIMIT 50`
    )
    .all<StationRow & { key_created_at: number | null }>();
  return (results ?? []).map((row) => ({
    ...mapStationRow(row, row.station_id, nowSec),
    has_key: row.key_created_at !== null,
    key_created_at: row.key_created_at,
  }));
}

/** Returns the station a key hash belongs to, or null if no station holds it. */
export async function findStationIdByKeyHash(
  db: D1Database,
  keyHash: string
): Promise<string | null> {
  const row = await db
    .prepare('SELECT station_id FROM station_keys WHERE key_hash = ?')
    .bind(keyHash)
    .first<{ station_id: string }>();
  return row?.station_id ?? null;
}

/**
 * Creates the station if needed (subject to the MAX_STATIONS cap) and stores
 * `keyHash` as its only active key, replacing any previous one.
 */
export async function issueStationKey(
  db: D1Database,
  stationId: string,
  name: string | null,
  keyHash: string,
  nowSec = Math.floor(Date.now() / 1000),
  maxStations = DEFAULT_MAX_STATIONS
): Promise<void> {
  const existing = await db
    .prepare('SELECT station_id FROM stations WHERE station_id = ?')
    .bind(stationId)
    .first<{ station_id: string }>();

  const stmts: D1PreparedStatement[] = [];
  if (!existing) {
    const countRow = await db
      .prepare('SELECT COUNT(*) AS n FROM stations')
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= maxStations) {
      throw new StationLimitError(
        `Station limit reached (${maxStations}); raise MAX_STATIONS to register more stations`
      );
    }
    // last_seen_at = 0 so the new station shows as offline until it reports.
    stmts.push(
      db
        .prepare(
          `INSERT INTO stations (station_id, name, last_seen_at, updated_at)
           VALUES (?, ?, 0, ?)
           ON CONFLICT(station_id) DO NOTHING`
        )
        .bind(stationId, name ?? 'Weather Station', nowSec)
    );
  } else if (name) {
    stmts.push(
      db
        .prepare('UPDATE stations SET name = ?, updated_at = ? WHERE station_id = ?')
        .bind(name, nowSec, stationId)
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO station_keys (station_id, key_hash, created_at) VALUES (?, ?, ?)
         ON CONFLICT(station_id) DO UPDATE SET
           key_hash = excluded.key_hash,
           created_at = excluded.created_at`
      )
      .bind(stationId, keyHash, nowSec)
  );
  await db.batch(stmts);
}

/** Revokes a station's key. Returns false if it had none. */
export async function revokeStationKey(db: D1Database, stationId: string): Promise<boolean> {
  const res = await db
    .prepare('DELETE FROM station_keys WHERE station_id = ?')
    .bind(stationId)
    .run();
  return (res.meta?.changes ?? 0) > 0;
}

export async function resolveDefaultStationId(db: D1Database): Promise<string> {
  const row = await db
    .prepare('SELECT station_id FROM stations ORDER BY last_seen_at DESC, station_id ASC LIMIT 1')
    .first<{ station_id: string }>();
  return row?.station_id ?? DEFAULT_STATION_ID;
}

/**
 * Records a heartbeat for `stationId`, which the caller takes from the
 * authenticated station key. The station row must already exist (it is
 * created when its key is issued); heartbeats never create stations.
 */
export async function recordHeartbeat(
  db: D1Database,
  stationId: string,
  payload: HeartbeatPayload,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<{
  station: StationStatus;
  stateChanged: boolean;
}> {
  const name = (optionalString(payload.name, 'name') ?? '').trim().slice(0, 64) || null;
  const rawIpAddr = optionalString(payload.ip_addr, 'ip_addr');
  optionalNumber(payload.distance_cm, 'distance_cm');
  optionalNumber(payload.energy, 'energy');
  optionalNumber(payload.matrix_width, 'matrix_width');
  optionalNumber(payload.matrix_height, 'matrix_height');
  optionalBoolean(payload.display_power, 'display_power');
  const isPresentInt = payload.is_present ? 1 : 0;
  const distanceCm = Math.max(0, Math.min(2000, Math.round(Number(payload.distance_cm ?? 0)) || 0));
  const energy = Math.max(0, Math.min(65535, Math.round(Number(payload.energy ?? 0)) || 0));
  const displayPowerInt = payload.display_power ? 1 : 0;
  const matrixWidth = Math.max(16, Math.min(512, Math.round(Number(payload.matrix_width ?? 96)) || 96));
  const matrixHeight = Math.max(8, Math.min(128, Math.round(Number(payload.matrix_height ?? 32)) || 32));
  const ipAddr = rawIpAddr ? rawIpAddr.trim().slice(0, 64) || null : null;

  const [prevStation, openSession] = await Promise.all([
    db.prepare('SELECT * FROM stations WHERE station_id = ?').bind(stationId).first<StationRow>(),
    db
      .prepare(
        `SELECT * FROM presence_sessions
         WHERE station_id = ? AND ended_at IS NULL
         ORDER BY id DESC LIMIT 1`
      )
      .bind(stationId)
      .first<SessionRow>(),
  ]);

  if (!prevStation) {
    // Only reachable if the station row was removed while its key survived.
    throw new StationNotFoundError(`Unknown station: ${stationId}`);
  }

  const stateChanged = prevStation.is_present !== isPresentInt;
  const stmts: D1PreparedStatement[] = [];

  // The name is only overwritten when the device sends one, so a name set at
  // key issuance survives heartbeats that omit it.
  stmts.push(
    db
      .prepare(
        `UPDATE stations SET
           name = COALESCE(?, name),
           is_present = ?,
           distance_cm = ?,
           energy = ?,
           display_power = ?,
           matrix_width = ?,
           matrix_height = ?,
           ip_addr = COALESCE(?, ip_addr),
           last_seen_at = ?,
           updated_at = ?
         WHERE station_id = ?`
      )
      .bind(
        name,
        isPresentInt,
        distanceCm,
        energy,
        displayPowerInt,
        matrixWidth,
        matrixHeight,
        ipAddr,
        nowSec,
        nowSec,
        stationId
      )
  );

  let activeOpenSession = openSession;
  if (activeOpenSession && nowSec - activeOpenSession.last_seen_at > OFFLINE_THRESHOLD_SECS) {
    stmts.push(
      db
        .prepare('UPDATE presence_sessions SET ended_at = ? WHERE id = ?')
        .bind(activeOpenSession.last_seen_at, activeOpenSession.id)
    );
    activeOpenSession = null;
  }

  if (payload.is_present) {
    if (activeOpenSession) {
      stmts.push(
        db
          .prepare(
            `UPDATE presence_sessions
             SET last_seen_at = ?,
                 peak_energy = MAX(peak_energy, ?),
                 distance_sum = distance_sum + ?,
                 sample_count = sample_count + 1
             WHERE id = ?`
          )
          .bind(nowSec, energy, distanceCm, activeOpenSession.id)
      );
    } else {
      stmts.push(
        db
          .prepare(
            `INSERT INTO presence_sessions (
               station_id, started_at, ended_at, last_seen_at, peak_energy, distance_sum, sample_count
             ) VALUES (?, ?, NULL, ?, ?, ?, 1)`
          )
          .bind(stationId, nowSec, nowSec, energy, distanceCm)
      );
    }
  } else if (activeOpenSession) {
    stmts.push(
      db
        .prepare('UPDATE presence_sessions SET ended_at = ?, last_seen_at = ? WHERE id = ?')
        .bind(nowSec, nowSec, activeOpenSession.id)
    );
  }

  await db.batch(stmts);

  const station = await getStationStatus(db, stationId, nowSec);

  return { station, stateChanged };
}

type OffsetFn = (utcSec: number) => number;

const tzFormatterCache = new Map<string, Intl.DateTimeFormat>();

/** Returns a formatter for a valid IANA zone name, or null if it is unknown. */
function getTzFormatter(tz: string): Intl.DateTimeFormat | null {
  const cached = tzFormatterCache.get(tz);
  if (cached) return cached;
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    tzFormatterCache.set(tz, fmt);
    return fmt;
  } catch {
    return null;
  }
}

export function isValidTimeZone(tz: string): boolean {
  return tz.length <= 64 && getTzFormatter(tz) !== null;
}

/** Offset (local - UTC) in seconds for the given zone at the given instant. */
function intlOffsetFn(fmt: Intl.DateTimeFormat): OffsetFn {
  return (utcSec) => {
    const parts: Record<string, number> = {};
    for (const p of fmt.formatToParts(new Date(utcSec * 1000))) {
      if (p.type !== 'literal') parts[p.type] = Number(p.value);
    }
    const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    return Math.round(asUtc / 1000) - utcSec;
  };
}

/** UTC instant of local midnight for the local calendar day `dayIndex` (days since epoch). */
function localMidnight(dayIndex: number, offsetAt: OffsetFn): number {
  const guess = dayIndex * 86400;
  const t1 = guess - offsetAt(guess);
  const t2 = guess - offsetAt(t1);
  // If midnight is skipped by a DST jump, take the first instant of that day.
  const candidates = [t1, t2].filter(
    (t) => Math.floor((t + offsetAt(t)) / 86400) === dayIndex
  );
  return candidates.length > 0 ? Math.min(...candidates) : Math.max(t1, t2);
}

export async function getPresenceHistory(
  db: D1Database,
  stationId: string,
  range: '24h' | '7d' | '30d',
  tzOffsetMins = 0,
  nowSec = Math.floor(Date.now() / 1000),
  timeZone: string | null = null
): Promise<PresenceHistoryResponse> {
  let windowStart: number;
  let windowEnd: number;
  const bucketBounds: number[] = [];

  // Prefer the IANA zone so each boundary uses that instant's UTC offset
  // (correct across DST changes); otherwise use the fixed client offset.
  const fmt = timeZone ? getTzFormatter(timeZone) : null;
  const offsetAt: OffsetFn = fmt ? intlOffsetFn(fmt) : () => -tzOffsetMins * 60;

  if (range === '24h') {
    // Align to whole local hours so bucket starts stay stable across refreshes;
    // the last bucket is the current (partial) hour.
    const nowOffset = offsetAt(nowSec);
    const hourStart = Math.floor((nowSec + nowOffset) / 3600) * 3600 - nowOffset;
    for (let i = 0; i <= 24; i++) {
      bucketBounds.push(hourStart - 23 * 3600 + i * 3600);
    }
    windowStart = bucketBounds[0];
    windowEnd = nowSec;
  } else {
    const bucketCount = range === '7d' ? 7 : 30;
    const todayIndex = Math.floor((nowSec + offsetAt(nowSec)) / 86400);
    for (let i = 0; i <= bucketCount; i++) {
      bucketBounds.push(localMidnight(todayIndex - (bucketCount - 1) + i, offsetAt));
    }
    windowStart = bucketBounds[0];
    windowEnd = nowSec;
  }

  // No LIMIT: KPIs and buckets must cover every session in the window. The
  // effective-end bound uses idx_presence_sessions_station_effective_end (a
  // range scan bounded by windowStart) and also drops stale open sessions that
  // went quiet before the window. The unary `+` keeps the planner from picking
  // idx_presence_sessions_station_start instead, which would scan every session
  // the station has ever started.
  const { results } = await db
    .prepare(
      `SELECT id, started_at, ended_at, last_seen_at, peak_energy, distance_sum, sample_count
       FROM presence_sessions
       WHERE station_id = ?
         AND COALESCE(ended_at, last_seen_at) >= ?
         AND +started_at <= ?
       ORDER BY started_at DESC`
    )
    .bind(stationId, windowStart, windowEnd)
    .all<Omit<SessionRow, 'station_id'>>();

  const rows = results ?? [];
  const buckets: PresenceBucket[] = [];
  for (let i = 0; i < bucketBounds.length - 1; i++) {
    const bStart = bucketBounds[i];
    const isLast = i === bucketBounds.length - 2;
    const bEnd = isLast ? Math.max(bucketBounds[i + 1], windowEnd) : bucketBounds[i + 1];
    buckets.push({ start: bStart, end: bEnd, occupied_secs: 0, sessions: 0 });
  }

  const intervals: PresenceInterval[] = [];
  const sessions: PresenceSessionSummary[] = [];
  let totalOccupiedSecs = 0;
  let longestSessionSecs = 0;
  let countedSessions = 0;

  for (const row of rows) {
    const ongoing =
      row.ended_at === null && nowSec - row.last_seen_at <= OFFLINE_THRESHOLD_SECS;
    const effectiveEnd =
      row.ended_at !== null
        ? row.ended_at
        : ongoing
          ? nowSec
          : row.last_seen_at;

    const clippedStart = Math.max(row.started_at, windowStart);
    const clippedEnd = Math.min(effectiveEnd, windowEnd);
    const clippedDuration = Math.max(0, clippedEnd - clippedStart);
    const startsInWindow = row.started_at >= windowStart && row.started_at <= windowEnd;

    if (!(clippedDuration > 0 || ongoing || startsInWindow)) continue;

    countedSessions++;
    totalOccupiedSecs += clippedDuration;
    if (clippedDuration > longestSessionSecs) {
      longestSessionSecs = clippedDuration;
    }
    if (clippedDuration > 0) {
      intervals.push({ start: clippedStart, end: clippedEnd });
    }

    for (const b of buckets) {
      const overlapStart = Math.max(clippedStart, b.start);
      const overlapEnd = Math.min(clippedEnd, b.end);
      if (overlapEnd > overlapStart) {
        b.occupied_secs += overlapEnd - overlapStart;
      }
      if (row.started_at >= b.start && row.started_at < b.end) {
        b.sessions += 1;
      }
    }

    if (sessions.length < MAX_SESSION_LIST) {
      const fullDuration = Math.max(0, effectiveEnd - row.started_at);
      sessions.push({
        id: row.id,
        started_at: row.started_at,
        ended_at: row.ended_at ?? (ongoing ? null : row.last_seen_at),
        duration_secs: fullDuration,
        ongoing,
        peak_energy: row.peak_energy,
        avg_distance_cm:
          row.sample_count > 0 ? Math.round(row.distance_sum / row.sample_count) : 0,
      });
    }
  }

  const totalWindowSecs = Math.max(1, windowEnd - windowStart);
  const mergedIntervals = mergeIntervals(intervals, Math.floor(totalWindowSecs / 2000));
  const occupancyPct = Math.min(
    100,
    Math.round((totalOccupiedSecs / totalWindowSecs) * 1000) / 10
  );
  const avgSessionSecs =
    countedSessions > 0 ? Math.round(totalOccupiedSecs / countedSessions) : 0;

  return {
    server_time: nowSec,
    station_id: stationId,
    range,
    window_start: windowStart,
    window_end: windowEnd,
    kpis: {
      total_occupied_secs: totalOccupiedSecs,
      session_count: countedSessions,
      avg_session_secs: avgSessionSecs,
      longest_session_secs: longestSessionSecs,
      occupancy_pct: occupancyPct,
    },
    intervals: mergedIntervals,
    buckets,
    sessions,
  };
}

/**
 * Sorts intervals and joins ones separated by less than `minGapSecs` (well
 * below one pixel on the timeline), so the payload stays bounded now that the
 * history query is no longer capped.
 */
function mergeIntervals(intervals: PresenceInterval[], minGapSecs: number): PresenceInterval[] {
  intervals.sort((a, b) => a.start - b.start);
  const out: PresenceInterval[] = [];
  for (const iv of intervals) {
    const last = out[out.length - 1];
    if (last && iv.start - last.end < minGapSecs) {
      last.end = Math.max(last.end, iv.end);
    } else {
      out.push({ ...iv });
    }
  }
  return out;
}

export async function pruneOldSessions(
  db: D1Database,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<{ sessions: number; closedSessions: number }> {
  const cutoff = nowSec - RETENTION_SECS;
  const [closeRes, sessionsRes] = await db.batch([
    // Close open sessions whose station went quiet, so they don't linger as
    // "open" rows forever if the station never reports again.
    db
      .prepare(
        `UPDATE presence_sessions SET ended_at = last_seen_at
         WHERE ended_at IS NULL AND last_seen_at < ?`
      )
      .bind(nowSec - OFFLINE_THRESHOLD_SECS),
    db
      .prepare('DELETE FROM presence_sessions WHERE COALESCE(ended_at, last_seen_at) < ?')
      .bind(cutoff),
  ]);
  return {
    closedSessions: closeRes.meta?.changes ?? 0,
    sessions: sessionsRes.meta?.changes ?? 0,
  };
}
