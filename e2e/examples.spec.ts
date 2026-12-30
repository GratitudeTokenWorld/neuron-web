import { test, expect, type Page } from '@playwright/test';
import { newAccountDevice, testFaceAvailable, TEST_FACE_HINT, enterPin, closeAllDevices, type Device } from './device';

/** The two example apps (docs/UI-ACTIONS-AND-API.md C13), used as a person uses them, at another address than the signer. */
const AT = 'http://127.0.0.1:5173/examples';

test.describe.serial('the example apps', () => {
  let maria: Device;
  const allow = async (w: Page, label: string) => {
    await w.getByRole('button', { name: label, exact: true }).click();
    const pin = w.getByRole('heading', { name: 'Enter your PIN' });
    if (await pin.waitFor({ timeout: 3_000 }).then(() => true, () => false)) await enterPin({ ...maria, page: w }, '1234', /Enter your PIN/);
  };
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    if (!await testFaceAvailable()) test.skip(true, TEST_FACE_HINT);
    maria = await newAccountDevice('maria');
  });
  test.afterAll(async () => { await closeAllDevices(); });

  test('the tip jar joins through the signer; the shop pays it; half comes back', async () => {
    test.setTimeout(240_000);
    const jar = await maria.context.newPage();
    await jar.goto(`${AT}/tip-jar.html`);
    await expect(jar.locator('#state')).toHaveText('Not joined yet.', { timeout: 60_000 });
    const opened = maria.context.waitForEvent('page');
    await jar.click('#ask');
    const w = await opened;
    await w.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(w.locator('dl')).toContainText(await jar.locator('#code').innerText());
    await allow(w, 'Allow');
    await expect(jar.locator('#state')).toHaveText(`tip-jar.${maria.username} has 0 UNIT`, { timeout: 60_000 });

    const shop = await maria.context.newPage();
    await shop.goto(`${AT}/shop.html`);
    const asks = maria.context.waitForEvent('page');
    await shop.click('#connect');
    const signer = await asks;
    await signer.getByRole('button', { name: 'Connect', exact: true }).click();
    await expect(shop.locator('#who')).toHaveText(`Connected: ${maria.username}`);
    await shop.fill('#to', `tip-jar.${maria.username}`);
    await shop.click('#buy');
    await expect(signer.locator('dl')).toContainText(`tip-jar.${maria.username}`);
    await allow(signer, 'Allow');
    await expect(shop.locator('#log')).toContainText(/Paid: [0-9a-f]{64}/, { timeout: 60_000 });
    await expect(jar.locator('#log')).toContainText('Half of it went back', { timeout: 90_000 });
    await expect(jar.locator('#state')).toHaveText(`tip-jar.${maria.username} has 0.75 UNIT`);
    // Loaded again it is the same account, not a second one.
    await jar.reload();
    await expect(jar.locator('#state')).toHaveText(`tip-jar.${maria.username} has 0.75 UNIT`, { timeout: 90_000 });
  });
});
