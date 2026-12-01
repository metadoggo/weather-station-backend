// Optional configuration not present in .dev.vars, so `wrangler types` does not
// generate it. Declared here so it survives type regeneration.
interface Env {
  /** Bump to revoke all existing dashboard sessions. Defaults to "1". */
  SESSION_VERSION?: string;
  /** Maximum number of distinct station_ids accepted. Defaults to 20. */
  MAX_STATIONS?: string;
  /**
   * Comma-separated extra origins allowed to call mutating dashboard endpoints
   * (besides the request URL's own origin), e.g. "https://dash.example.com".
   */
  ALLOWED_ORIGINS?: string;
}
