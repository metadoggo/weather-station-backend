import path from 'node:path';
import { defineWorkersConfig, readD1Migrations } from '@cloudflare/vitest-pool-workers/config';

export default defineWorkersConfig(async () => {
  const migrations = await readD1Migrations(path.join(__dirname, 'migrations'));
  return {
    test: {
      setupFiles: ['./test/apply-migrations.ts'],
      poolOptions: {
        workers: {
          wrangler: { configPath: './wrangler.jsonc' },
          miniflare: {
            // Fixed test credentials so tests don't depend on local .dev.vars.
            bindings: {
              TEST_MIGRATIONS: migrations,
              DASHBOARD_PASSWORD: 'weather-admin',
              SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789',
              MAX_STATIONS: '5',
            },
          },
        },
      },
    },
  };
});
