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
CREATE INDEX IF NOT EXISTS idx_presence_samples_station_time
  ON presence_samples (station_id, recorded_at DESC);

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
CREATE INDEX IF NOT EXISTS idx_presence_sessions_station_start
  ON presence_sessions (station_id, started_at DESC);
