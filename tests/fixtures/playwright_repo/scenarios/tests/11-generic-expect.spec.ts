import { test, expect } from '@playwright/test';
test('computes discount', async () => {
  const price = 100;
  const discount = price * 0.15;
  expect(discount).toBe(20);
});
