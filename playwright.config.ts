import { defineConfig, devices } from '@playwright/test';

const business = Boolean(process.env.GARD_E2E_DATABASE_URL);

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  // Business scenarios share a provider with controllable gates and two real
  // worker processes. Only the requests within a scenario should race.
  ...(business && { workers: 1 }),
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:5174', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: business
        ? 'node tests/e2e/support/start-business-api.mjs'
        : 'pnpm --filter @gard/api dev',
      url: `http://127.0.0.1:3101/health/${business ? 'ready' : 'live'}`,
      env: {
        API_PORT: '3101',
        API_HOST: '127.0.0.1',
        WEB_ORIGIN: 'http://127.0.0.1:5174',
        LANGFUSE_ENABLED: 'false',
        DATABASE_URL: 'postgresql://smoke:smoke@127.0.0.1:1/smoke',
        CHECKPOINT_DATABASE_URL: 'postgresql://smoke:smoke@127.0.0.1:1/smoke',
      },
      reuseExistingServer: false,
    },
    {
      command: 'pnpm --filter @gard/web dev',
      url: 'http://127.0.0.1:5174',
      env: { API_PORT: '3101', API_HOST: '127.0.0.1', WEB_PORT: '5174' },
      reuseExistingServer: false,
    },
  ],
});
