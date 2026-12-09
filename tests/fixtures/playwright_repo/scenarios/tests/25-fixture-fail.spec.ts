import { test } from '../src/fixtures';
test('lists orders for seeded user', async ({ page, seededUser }) => {
  await page.goto('/shop');
  test.info().annotations.push({ type: 'user', description: seededUser.id });
});
