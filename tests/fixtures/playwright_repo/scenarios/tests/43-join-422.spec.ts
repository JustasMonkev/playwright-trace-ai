import { test, expect } from '@playwright/test';
test('new member lands on the welcome page', async ({ page }) => {
  await page.goto('/join');
  await page.getByRole('button', { name: 'Join' }).click();
  await expect(page).toHaveURL(/\/welcome$/);
});
