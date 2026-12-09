import { test, expect } from '@playwright/test';
test('report shows velocity', async ({ page }) => {
  await page.goto('/reports');
  await expect(page.getByRole('cell', { name: '42' })).toBeVisible();
});
