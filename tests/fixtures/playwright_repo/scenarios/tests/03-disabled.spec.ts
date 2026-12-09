import { test } from '../src/fixtures';
test('proceeds to checkout', async ({ shop }) => {
  await shop.open();
  await shop.checkout();
});
