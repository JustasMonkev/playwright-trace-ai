import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  outputDir: 'test-results',
  workers: 1,
  retries: 0,
  timeout: 4_000,
  expect: { timeout: 700 },
  use: {
    actionTimeout: 1_000,
    headless: true,
    storageState: 'playwright/.auth/user.json',
    trace: 'on',
  },
  projects: [
    {
      name: 'setup',
      testMatch: /auth\.setup\.ts/,
      use: { storageState: { cookies: [], origins: [] } },
    },
    {
      name: 'chromium',
      testIgnore: /auth\.setup\.ts/,
      dependencies: ['setup'],
    },
  ],
});
