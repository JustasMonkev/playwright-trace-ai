import { test, expect } from '@playwright/test';
test('list has four rows', async ({ page }) => {
  await page.goto('/list');
  await expect(page.locator('.row')).toHaveCount(4);
});
