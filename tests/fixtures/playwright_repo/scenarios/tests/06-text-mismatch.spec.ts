import { test } from '../src/fixtures';
test('cart starts with one item', async ({ shop }) => {
  await shop.open();
  await shop.expectCartCount(1);
});
