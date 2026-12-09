import type { Page } from '@playwright/test';

export async function showCheckout(page: Page): Promise<void> {
  await page.setContent(`
    <main>
      <h1>Checkout</h1>
      <p data-testid="status">Pending</p>
      <button>Submit order</button>
    </main>
  `);
}
