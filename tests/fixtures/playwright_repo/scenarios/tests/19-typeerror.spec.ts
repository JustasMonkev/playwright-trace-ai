import { test } from '@playwright/test';
type Order = { items?: { sku: string }[] };
test('parses order', async ({ page }) => {
  await page.goto('/shop');
  const order: Order = JSON.parse('{}');
  console.log(order.items!.map((i) => i.sku));
});
