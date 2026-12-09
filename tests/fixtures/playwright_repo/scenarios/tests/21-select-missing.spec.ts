import { test } from '@playwright/test';
test('selects estonia', async ({ page }) => {
  await page.goto('/form');
  await page.locator('#country').selectOption('Estonia');
});
