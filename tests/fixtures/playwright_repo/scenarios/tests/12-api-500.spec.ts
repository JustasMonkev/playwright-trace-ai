import { test, expect } from '@playwright/test';
test('shows user name', async ({ page }) => {
  await page.goto('/profile');
  await expect(page.locator('#name')).toHaveText('Ann');
});
