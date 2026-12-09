import { test } from '@playwright/test';
test('waits for report', async ({ page }) => {
  test.setTimeout(3000);
  await page.goto('/slow-api-page');
  await page.waitForResponse('**/api/slow-report', { timeout: 10_000 });
});
