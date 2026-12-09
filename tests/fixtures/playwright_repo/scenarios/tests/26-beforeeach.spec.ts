import { test } from '@playwright/test';
test.beforeEach(async ({ page }) => {
  await page.goto('/login');
  await page.locator('input[name=username]').fill('ann');
});
test('dashboard after login', async ({ page }) => {
  await page.goto('/dashboard');
});
