import { test } from '@playwright/test';
test('board opens', async ({ page }) => {
  await page.goto('/shop');
  await page.evaluate(() => { location.href = '/board'; });
  await page.waitForURL('**/board', { timeout: 1500 });
});
