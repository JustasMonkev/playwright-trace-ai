import { showCheckout } from '../src/scenario';
import { expect, test } from '../src/test';

test('shows a ready checkout', async ({ page }) => {
  await showCheckout(page);
  await expect(page.getByTestId('status')).toHaveText('Ready');
});
