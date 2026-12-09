import { test, expect } from '@playwright/test';
test('account shows greeting', async ({ page }) => {
  await page.goto('/account');
  await expect(page.locator('#who')).toHaveText('Hi Ann');
});
