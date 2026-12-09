import { test, expect } from '@playwright/test';
test('profile loads with blocked api', async ({ page }) => {
  await page.route('**/api/user', (route) => route.abort('connectionrefused'));
  await page.goto('/profile');
  await page.getByRole('heading', { name: 'Ann' }).click();
});
