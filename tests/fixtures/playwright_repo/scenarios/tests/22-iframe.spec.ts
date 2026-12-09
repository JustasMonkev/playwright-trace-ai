import { test } from '@playwright/test';
test('pays', async ({ page }) => {
  await page.goto('/frame');
  await page.frameLocator('#pay').getByRole('button', { name: 'Pay' , exact: true }).click();
});
