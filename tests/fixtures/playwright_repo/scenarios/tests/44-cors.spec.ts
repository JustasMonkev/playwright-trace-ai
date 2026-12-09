import { test, expect } from '@playwright/test';
test('pricing shows the monthly price', async ({ page }) => {
  await page.goto('/pricing-cors');
  await expect(page.getByTestId('price')).toHaveText('$19/mo');
});
