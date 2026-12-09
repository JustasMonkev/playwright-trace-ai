import { test } from '@playwright/test';
test('reads app state', async ({ page }) => {
  await page.goto('/shop');
  await page.evaluate(() => (window as any).__APP_STATE__.cart.items.length);
});
