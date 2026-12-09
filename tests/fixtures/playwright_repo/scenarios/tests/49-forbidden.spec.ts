import { test, expect } from '@playwright/test';
test('deleting a project returns to the list', async ({ page }) => {
  await page.goto('/project');
  await page.getByRole('button', { name: 'Delete project' }).click();
  await expect(page).toHaveURL(/\/projects$/);
});
