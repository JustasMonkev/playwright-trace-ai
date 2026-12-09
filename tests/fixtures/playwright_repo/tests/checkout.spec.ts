import { showCheckout } from '../src/scenario';
import { test } from '../src/test';

test('places an order', async ({ checkoutPage, page }) => {
  await showCheckout(page);
  await checkoutPage.placeOrder();
});
