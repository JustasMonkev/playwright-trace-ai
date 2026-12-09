import { test } from '../src/fixtures';
test('adds first item to cart', async ({ shop }) => {
  await shop.open();
  await shop.addFirstItem();
});
