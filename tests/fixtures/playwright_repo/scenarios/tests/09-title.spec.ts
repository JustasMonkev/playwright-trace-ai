import { test, expect } from '@playwright/test';
test('title is store', async ({ page }) => {
  await page.goto('/shop');
  await expect(page).toHaveTitle('Store');
});
