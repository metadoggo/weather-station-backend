-- Fast lookup of a station's open presence session (heartbeat hot path).
CREATE INDEX IF NOT EXISTS idx_presence_sessions_open
  ON presence_sessions (station_id, id)
  WHERE ended_at IS NULL;

-- History queries select sessions whose effective end falls inside the window.
CREATE INDEX IF NOT EXISTS idx_presence_sessions_station_effective_end
  ON presence_sessions (station_id, COALESCE(ended_at, last_seen_at));

-- Dashboard login throttling. One row per client key (IP or IPv6 /64) plus a
-- single 'global' row used as a backstop cap across all clients.
CREATE TABLE IF NOT EXISTS login_attempts (
  client_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);
