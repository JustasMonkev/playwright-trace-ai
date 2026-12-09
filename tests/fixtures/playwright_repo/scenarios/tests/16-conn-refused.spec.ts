import { test } from '@playwright/test';
test('opens admin', async ({ page }) => {
  await page.goto('http://127.0.0.1:4398/admin');
});
