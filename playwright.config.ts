import { defineConfig } from '@playwright/test';

// Locally the tests use the Microsoft Edge that comes with Windows (no browser download);
// in CI, Playwright's Chromium (npx playwright install --with-deps chromium).
export default defineConfig({
  testDir: 'tests/e2e',
  testMatch: '*.spec.ts',
  workers: 1,
  timeout: 30_000,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: 'http://127.0.0.1:3998',
    channel: process.env.CI ? undefined : 'msedge',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npx tsx tests/e2e/server.ts',
    url: 'http://127.0.0.1:3998/health',
    timeout: 240_000,
    reuseExistingServer: false,
    stdout: 'pipe',
  },
});
