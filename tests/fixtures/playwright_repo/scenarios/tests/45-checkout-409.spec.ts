import { test } from '@playwright/test';
test('continuing reaches payment', async ({ page }) => {
  await page.goto('/checkout');
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page.waitForURL('**/checkout/payment', { timeout: 1500 });
});
