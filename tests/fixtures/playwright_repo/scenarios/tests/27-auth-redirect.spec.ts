import { test, expect } from '@playwright/test';
test('dashboard shows welcome', async ({ page }) => {
  await page.goto('/dashboard');
  await page.getByRole('heading', { name: 'Welcome back' }).click();
});
