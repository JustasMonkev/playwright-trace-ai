import { test, expect } from '@playwright/test';
test('opens shop in new tab', async ({ page }) => {
  await page.goto('/popup');
  await page.locator('#open').click();
  await expect(page.getByRole('heading', { name: 'Shop' })).toBeVisible();
});
