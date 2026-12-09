import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { test as setup } from '@playwright/test';

const authFile = 'playwright/.auth/user.json';

setup('authenticate fixture user', async ({ page }) => {
  await mkdir(dirname(authFile), { recursive: true });
  await page.setContent('<title>Fixture login</title>');
  await page.context().storageState({ path: authFile });
});
