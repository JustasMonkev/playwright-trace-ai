import { test, expect } from '@playwright/test';
test('deletes item', async ({ page }) => {
  await page.goto('/dialog');
  await page.locator('#del').click();
  await expect(page.locator('#del')).toHaveText('Deleted');
});
