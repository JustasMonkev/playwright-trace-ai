import { test as base } from '@playwright/test';
import { ShopPage } from './pages';

type Fixtures = { shop: ShopPage; seededUser: { id: string } };

export const test = base.extend<Fixtures>({
  shop: async ({ page }, use) => {
    await use(new ShopPage(page));
  },
  seededUser: async ({ request }, use) => {
    const response = await request.get('/api/orders');
    if (!response.ok()) {
      throw new Error(`Seeding user failed: GET /api/orders returned ${response.status()}`);
    }
    await use({ id: 'u1' });
  },
});
export { expect } from '@playwright/test';
