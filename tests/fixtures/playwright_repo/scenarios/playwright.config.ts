import { defineConfig } from '@playwright/test';

// Each spec fails in a different, realistic way; the end-to-end suite checks the
// diagnosis of every resulting trace.
export default defineConfig({
  testDir: './tests',
  outputDir: 'test-results',
  workers: 4,
  retries: 0,
  timeout: 6_000,
  expect: { timeout: 1_000 },
  reporter: 'line',
  use: {
    baseURL: 'http://127.0.0.1:4331',
    actionTimeout: 1_500,
    navigationTimeout: 3_000,
    headless: true,
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node server.mjs',
    url: 'http://127.0.0.1:4331/health',
    reuseExistingServer: false,
  },
});
