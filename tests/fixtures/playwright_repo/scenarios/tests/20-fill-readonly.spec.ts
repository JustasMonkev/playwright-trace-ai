import { test } from '@playwright/test';
test('changes email', async ({ page }) => {
  await page.goto('/form');
  await page.locator('#email').fill('new@y.z');
});
