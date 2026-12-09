import { test, expect } from '@playwright/test';
test('shop page details', async ({ page }) => {
  await page.goto('/shop');
  await expect.soft(page).toHaveTitle('Shop!');
  await expect.soft(page.locator('h1')).toHaveText('Store');
});
