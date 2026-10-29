import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    env: { TZ: 'UTC' },
    testTimeout: 20_000,
    hookTimeout: 180_000,
    coverage: {
      provider: 'v8',
      // The browser code of the panel is covered by the Playwright tests (npm run test:e2e).
      include: ['src/**/*.ts'],
      exclude: ['src/index.ts'],
      reporter: ['text-summary', 'html', 'lcov'],
      thresholds: { statements: 80, branches: 70, functions: 75, lines: 80 },
    },
  },
});
