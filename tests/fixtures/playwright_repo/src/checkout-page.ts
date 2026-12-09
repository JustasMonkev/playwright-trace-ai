import type { Page } from '@playwright/test';

export class CheckoutPage {
  constructor(private readonly page: Page) {}

  async placeOrder(): Promise<void> {
    // Deliberately wrong: the fixture page exposes "Submit order".
    await this.page.getByRole('button', { name: 'Place order' }).click();
  }
}
