import { test } from '@playwright/test';
test('continues past landing', async ({ page }) => {
  await page.goto('/overlay');
  await page.locator('#go').click();
});
