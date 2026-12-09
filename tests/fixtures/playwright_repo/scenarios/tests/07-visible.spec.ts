import { test, expect } from '@playwright/test';
test('shows banner', async ({ page }) => {
  await page.goto('/shop');
  await expect(page.getByText('Free shipping today')).toBeVisible();
});
