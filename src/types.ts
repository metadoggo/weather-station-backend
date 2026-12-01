export interface HeartbeatPayload {
  station_id?: string;
  name?: string;
  is_present: boolean;
  distance_cm?: number;
  energy?: number;
  display_power?: boolean;
  matrix_width?: number;
  matrix_height?: number;
  ip_addr?: string | null;
}

export interface StationStatus {
  station_id: string;
  name: string;
  online: boolean;
  is_present: boolean;
  distance_cm: number;
  energy: number;
  display_power: boolean;
  matrix_width: number;
  matrix_height: number;
  ip_addr: string | null;
  last_seen_at: number;
  updated_at: number;
}

export interface StationListItem extends StationStatus {
  has_key: boolean;
  key_created_at: number | null;
}

export interface PresenceInterval {
  start: number;
  end: number;
}

export interface PresenceBucket {
  start: number;
  end: number;
  occupied_secs: number;
  sessions: number;
}

export interface PresenceSessionSummary {
  id: number;
  started_at: number;
  ended_at: number | null;
  duration_secs: number;
  ongoing: boolean;
  peak_energy: number;
  avg_distance_cm: number;
}

export interface PresenceHistoryResponse {
  server_time: number;
  station_id: string;
  range: '24h' | '7d' | '30d';
  window_start: number;
  window_end: number;
  kpis: {
    total_occupied_secs: number;
    session_count: number;
    avg_session_secs: number;
    longest_session_secs: number;
    occupancy_pct: number;
  };
  intervals: PresenceInterval[];
  buckets: PresenceBucket[];
  sessions: PresenceSessionSummary[];
}
