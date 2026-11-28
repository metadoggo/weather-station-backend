import type {
  HeartbeatPayload,
  PresenceBucket,
  PresenceHistoryResponse,
  PresenceInterval,
  PresenceSessionSummary,
  StationStatus,
} from './types';

export const DEFAULT_STATION_ID = 'default';
export const OFFLINE_THRESHOLD_SECS = 150;
const SAMPLE_MIN_INTERVAL_SECS = 55;
const RETENTION_SECS = 90 * 24 * 60 * 60;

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

export function normalizeStationId(raw?: string | null): string {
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
): Promise<StationStatus[]> {
  const { results } = await db
    .prepare('SELECT * FROM stations ORDER BY last_seen_at DESC, station_id ASC LIMIT 50')
    .all<StationRow>();
  return (results ?? []).map((row) => mapStationRow(row, row.station_id, nowSec));
}

export async function resolveDefaultStationId(db: D1Database): Promise<string> {
  const row = await db
    .prepare('SELECT station_id FROM stations ORDER BY last_seen_at DESC, station_id ASC LIMIT 1')
    .first<{ station_id: string }>();
  return row?.station_id ?? DEFAULT_STATION_ID;
}

export async function recordHeartbeat(
  db: D1Database,
  payload: HeartbeatPayload,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<{
  station: StationStatus;
  stateChanged: boolean;
}> {
  const stationId = normalizeStationId(payload.station_id);
  const name = (payload.name ?? '').trim().slice(0, 64) || 'Weather Station';
  const isPresentInt = payload.is_present ? 1 : 0;
  const distanceCm = Math.max(0, Math.min(2000, Math.round(Number(payload.distance_cm ?? 0)) || 0));
  const energy = Math.max(0, Math.min(65535, Math.round(Number(payload.energy ?? 0)) || 0));
  const displayPowerInt = payload.display_power ? 1 : 0;
  const matrixWidth = Math.max(16, Math.min(512, Math.round(Number(payload.matrix_width ?? 96)) || 96));
  const matrixHeight = Math.max(8, Math.min(128, Math.round(Number(payload.matrix_height ?? 32)) || 32));
  const ipAddr = payload.ip_addr ? String(payload.ip_addr).trim().slice(0, 64) : null;

  const [prevStation, openSession, lastSample] = await Promise.all([
    db.prepare('SELECT * FROM stations WHERE station_id = ?').bind(stationId).first<StationRow>(),
    db
      .prepare(
        `SELECT * FROM presence_sessions
         WHERE station_id = ? AND ended_at IS NULL
         ORDER BY id DESC LIMIT 1`
      )
      .bind(stationId)
      .first<SessionRow>(),
    db
      .prepare(
        `SELECT recorded_at, is_present FROM presence_samples
         WHERE station_id = ? ORDER BY id DESC LIMIT 1`
      )
      .bind(stationId)
      .first<{ recorded_at: number; is_present: number }>(),
  ]);

  const stateChanged = prevStation ? prevStation.is_present !== isPresentInt : true;
  const stmts: D1PreparedStatement[] = [];

  stmts.push(
    db
      .prepare(
        `INSERT INTO stations (
           station_id, name, is_present, distance_cm, energy, display_power,
           matrix_width, matrix_height, ip_addr, last_seen_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(station_id) DO UPDATE SET
           name = excluded.name,
           is_present = excluded.is_present,
           distance_cm = excluded.distance_cm,
           energy = excluded.energy,
           display_power = excluded.display_power,
           matrix_width = excluded.matrix_width,
           matrix_height = excluded.matrix_height,
           ip_addr = COALESCE(excluded.ip_addr, stations.ip_addr),
           last_seen_at = excluded.last_seen_at,
           updated_at = excluded.updated_at`
      )
      .bind(
        stationId,
        name,
        isPresentInt,
        distanceCm,
        energy,
        displayPowerInt,
        matrixWidth,
        matrixHeight,
        ipAddr,
        nowSec,
        nowSec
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

  const shouldInsertSample =
    !lastSample ||
    lastSample.is_present !== isPresentInt ||
    nowSec - lastSample.recorded_at >= SAMPLE_MIN_INTERVAL_SECS;

  if (shouldInsertSample) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO presence_samples (
             station_id, recorded_at, is_present, distance_cm, energy, display_power
           ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(stationId, nowSec, isPresentInt, distanceCm, energy, displayPowerInt)
    );
  }

  await db.batch(stmts);

  const station = await getStationStatus(db, stationId, nowSec);

  return { station, stateChanged };
}

export async function getPresenceHistory(
  db: D1Database,
  stationId: string,
  range: '24h' | '7d' | '30d',
  tzOffsetMins = 0,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<PresenceHistoryResponse> {
  const windowSecs =
    range === '24h' ? 24 * 3600 : range === '7d' ? 7 * 86400 : 30 * 86400;

  let windowStart: number;
  let windowEnd: number;
  let bucketCount: number;
  let bucketSecs: number;

  if (range === '24h') {
    windowEnd = nowSec;
    windowStart = nowSec - windowSecs;
    bucketCount = 24;
    bucketSecs = 3600;
  } else {
    const localShiftSecs = -tzOffsetMins * 60;
    const localNow = nowSec + localShiftSecs;
    const localMidnightToday = Math.floor(localNow / 86400) * 86400;
    const utcMidnightToday = localMidnightToday - localShiftSecs;
    bucketCount = range === '7d' ? 7 : 30;
    bucketSecs = 86400;
    windowStart = utcMidnightToday - (bucketCount - 1) * 86400;
    windowEnd = nowSec;
  }

  const { results } = await db
    .prepare(
      `SELECT * FROM presence_sessions
       WHERE station_id = ?
         AND (ended_at IS NULL OR ended_at >= ?)
         AND started_at <= ?
       ORDER BY started_at DESC
       LIMIT 500`
    )
    .bind(stationId, windowStart, windowEnd)
    .all<SessionRow>();

  const rows = results ?? [];
  const buckets: PresenceBucket[] = [];
  for (let i = 0; i < bucketCount; i++) {
    const bStart = windowStart + i * bucketSecs;
    const bEnd = i === bucketCount - 1 ? Math.max(bStart + bucketSecs, windowEnd) : bStart + bucketSecs;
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

    if (clippedDuration > 0 || ongoing || startsInWindow) {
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
    }

    if (sessions.length < 50) {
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

  intervals.sort((a, b) => a.start - b.start);
  const totalWindowSecs = Math.max(1, windowEnd - windowStart);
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
    intervals,
    buckets,
    sessions,
  };
}

export async function pruneOldSamples(
  db: D1Database,
  nowSec = Math.floor(Date.now() / 1000)
): Promise<number> {
  const cutoff = nowSec - RETENTION_SECS;
  const res = await db
    .prepare('DELETE FROM presence_samples WHERE recorded_at < ?')
    .bind(cutoff)
    .run();
  return res.meta?.changes ?? 0;
}
