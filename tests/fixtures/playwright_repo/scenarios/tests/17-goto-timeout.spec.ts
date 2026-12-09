import { test } from '@playwright/test';
test('slow page loads', async ({ page }) => {
  await page.goto('/slow');
});
