import { test } from '@playwright/test';
test('inventory is in stock', async ({ page }) => {
  await page.goto('/shop');
  const count = await page.locator('li').count();
  if (count < 5) throw new Error(`Expected at least 5 products but found ${count}`);
});
