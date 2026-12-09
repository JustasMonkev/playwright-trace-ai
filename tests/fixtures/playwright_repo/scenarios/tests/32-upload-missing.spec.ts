import { test } from '@playwright/test';
test('uploads avatar', async ({ page }) => {
  await page.goto('/form');
  await page.locator('#upload').setInputFiles('fixtures/avatar.png');
});
