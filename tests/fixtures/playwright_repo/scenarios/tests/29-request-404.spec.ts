import { test, expect } from '@playwright/test';
test('orders api works', async ({ request }) => {
  const response = await request.get('/api/orders');
  expect(response.ok()).toBeTruthy();
});
