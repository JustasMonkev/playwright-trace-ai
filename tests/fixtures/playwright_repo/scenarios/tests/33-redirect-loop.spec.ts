import { test } from '@playwright/test';
test('follows redirect', async ({ page }) => {
  await page.goto('/redirect-loop');
});
