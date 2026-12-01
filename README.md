# weather-station-backend

## Provisioning a station

Each station has its own device key. There is no shared key.

1. Log in to the dashboard.
2. Create a key for the station: `POST /api/dashboard/stations/keys` with `{"station_id": "kitchen", "name": "Kitchen"}` (`name` is optional). `station_id` must match `^[a-zA-Z0-9_-]{1,48}$`. If the station doesn't exist yet, this creates it. The response `{"station_id", "api_key"}` is the only time the plaintext key is shown. The backend stores only its SHA-256 hash in `station_keys`.
3. Join the station's setup hotspot, open the portal, and enter the backend URL, the station ID and the key.

The station sends `Authorization: Bearer <api_key>` on `POST /api/station/heartbeat`. The station ID comes from the key. Unknown or revoked keys get 401. If the body includes a `station_id` that differs from the key's station, the request gets 403. Heartbeats never create stations.

Calling the create endpoint again for an existing station rotates its key: the old key stops working immediately and the new one has to be entered in the station. `DELETE /api/dashboard/stations/<station_id>/key` revokes the key (204, or 404 if the station has no key) without deleting the station or its history. `GET /api/dashboard/stations` reports `has_key` and `key_created_at` for each station.

Upgrading from the shared `DEVICE_API_KEY`: apply migration `0003` (it adds `station_keys` and drops the unused `presence_samples` table), deploy, then issue a key for each station and enter it in that station's portal. Until then the stations get 401. Existing station rows and history are kept. Remove the old secret with `wrangler secret delete DEVICE_API_KEY`.

### Cross-origin protection

Mutating dashboard endpoints (`POST`, `DELETE`, etc. under `/api/dashboard/`) reject any request whose `Origin` header is present and is neither the origin of the request URL nor listed in `ALLOWED_ORIGINS` (403). Requests with no `Origin` are allowed, because non-browser clients don't send one and the session cookie (`SameSite=Lax`) is not sent on cross-site POSTs anyway. When the dashboard reaches the backend through the `BACKEND` service binding, the request URL is the dashboard's own URL, so the dashboard's origin matches with no configuration. This only works if the dashboard proxy forwards the browser's `Origin` header. On the `BACKEND_URL` fallback (including local development, where a dashboard dev server at `http://localhost:5173` proxies to `http://127.0.0.1:8787`), the dashboard proxy checks the browser's `Origin` against its own origin first and then rewrites it to the backend's origin, so no configuration is needed there either. Set `ALLOWED_ORIGINS` only when a browser calls the backend directly from another origin.

## Configuration

Secrets (`wrangler secret put <NAME>`):

- `DASHBOARD_PASSWORD`: dashboard login password.
- `SESSION_SECRET` (**required**): HMAC key for session cookies. It must be at least 32 characters and differ from `DASHBOARD_PASSWORD`. Without it, login returns 500 and existing cookies are rejected. Generate one with `openssl rand -hex 32`.

Upgrading from a version that signed sessions with `DASHBOARD_PASSWORD`: set `SESSION_SECRET` before (or together with) the deploy, otherwise login returns 500. Every existing dashboard session is logged out on that deploy, even if `SESSION_SECRET` was already set, because older cookies carry no session version. Users only need to log in again.

Optional vars:

- `SESSION_VERSION` (default `1`): change it (or rotate `SESSION_SECRET`) to revoke all existing sessions.
- `MAX_STATIONS` (default `20`): issuing a key for a new `station_id` past this many stations returns 403. Rotating the key of an existing station is always allowed.
- `ALLOWED_ORIGINS` (optional, comma-separated): extra browser origins allowed to call mutating dashboard endpoints. See "Cross-origin protection" below.

Login throttling (D1 table `login_attempts`, migration `0002`): 5 attempts per client per 15 minutes, followed by a 15 minute lockout (429 with `Retry-After`). Clients are keyed by IP, with IPv6 grouped by /64. On top of that, a global cap of 100 failed logins per hour locks all logins for 15 minutes. The client IP comes from `CF-Connecting-IP`. When that header is absent (requests over the dashboard service binding), `X-Client-IP` is used instead; the dashboard proxy always overwrites that header. This relies on the dashboard reaching the backend through the `BACKEND` service binding. If the binding is missing and the dashboard falls back to `fetch(BACKEND_URL)` against a public backend URL, Cloudflare sets `CF-Connecting-IP` to the dashboard worker's address, the forwarded `X-Client-IP` is ignored, and all dashboard users share one rate-limit bucket (5 bad attempts lock everyone out for 15 minutes). Keep the service binding configured in production.

Request bodies for login and heartbeat are limited to 4 KB (413).

The daily cron deletes presence sessions older than 90 days, closes open sessions whose station has gone quiet, and prunes old login-attempt rows.

`GET /api/dashboard/presence` accepts `tz` (an IANA zone such as `Europe/London`) so that 7d/30d day buckets align with local midnight across DST changes. Without it, the fixed `tz_offset` is used.
