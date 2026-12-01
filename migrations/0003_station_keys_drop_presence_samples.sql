-- Per-station device keys. Only the SHA-256 hex digest of each key is stored;
-- the plaintext is shown once when the key is issued. One active key per
-- station: issuing a new key replaces the row (rotation).
CREATE TABLE IF NOT EXISTS station_keys (
  station_id TEXT PRIMARY KEY REFERENCES stations (station_id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

-- presence_samples was written on every heartbeat but never read; history is
-- served from presence_sessions.
DROP INDEX IF EXISTS idx_presence_samples_station_time;
DROP TABLE IF EXISTS presence_samples;
