import { test } from '@playwright/test';
test('submit login form', async ({ page }) => {
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in' }).click();
});
