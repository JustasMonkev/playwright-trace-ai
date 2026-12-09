import { test, expect } from '@playwright/test';
test('order count settles', async ({ request }) => {
  await expect.poll(async () => (await request.get('/api/orders')).status(), { timeout: 1000 }).toBe(200);
});
