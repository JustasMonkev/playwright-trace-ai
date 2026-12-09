import { type Page, expect } from '@playwright/test';

export class ShopPage {
  constructor(private readonly page: Page) {}
  async open() {
    await this.page.goto('/shop');
  }
  async addFirstItem() {
    await this.page.getByRole('button', { name: 'Add to cart' }).click();
  }
  async checkout() {
    await this.page.getByTestId('checkout').click();
  }
  async expectCartCount(count: number) {
    await expect(this.page.locator('#cart-count')).toHaveText(String(count));
  }
}
