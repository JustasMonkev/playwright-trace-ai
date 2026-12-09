import { test } from '@playwright/test';
test.afterEach(async ({ page }) => {
  await page.getByRole('button', { name: 'Log out' }).click();
});
test('visits shop then logs out', async ({ page }) => {
  await page.goto('/shop');
});
