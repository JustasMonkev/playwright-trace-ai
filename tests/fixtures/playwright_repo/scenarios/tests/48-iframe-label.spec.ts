import { test } from '@playwright/test';
test('renames the sprint', async ({ page }) => {
  await page.goto('/reports');
  await page.getByLabel('Sprint name').fill('Sprint 12');
});
