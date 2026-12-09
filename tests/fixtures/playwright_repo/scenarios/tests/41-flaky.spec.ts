import { test, expect } from '@playwright/test';
test.describe.configure({ retries: 2 });
test.use({ trace: 'on' });
test('state becomes ready', async ({ page }) => {
  await page.goto('/flaky');
  await expect(page.locator('#state')).toHaveText('Ready');
});
