import { test, expect } from '@playwright/test';
test('widgets render', async ({ page }) => {
  await page.goto('/crash');
  await page.locator('#list li').first().click();
});
