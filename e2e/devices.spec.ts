import { test, expect } from '@playwright/test';
import { newAccountDevice, testFaceAvailable, TEST_FACE_HINT, enterPin, pinDialogUp, clickForToast, closeAllDevices, type Device } from './device';

/**
 * Devices = sub-accounts (Lucian 2026-12-20): create one on this device, see
 * it listed as `label.main`, revoke it. The sub-account's genesis must be
 * accepted by the relay (delegated by an archived attested main) and by the
 * app's own ledger, or the row never appears.
 */
test.describe('device sub-accounts', () => {
  let luci: Device;
  test.beforeAll(async () => {
    test.setTimeout(600_000);
    if (!await testFaceAvailable()) test.skip(true, TEST_FACE_HINT);
    luci = await newAccountDevice('luci');
  });
  test.afterAll(async () => { await closeAllDevices(); });

  test('add a device, list it as label.main, revoke it: its NFT comes back to the main', async () => {
    test.setTimeout(300_000);
    const p = luci.page;
    await p.click('[data-tab="account"]');
    await expect(p.locator('#devicesCard')).toBeVisible();
    await p.fill('#deviceLabel', 'home');
    const added = clickForToast(luci, '#btnAddDevice', 60_000);
    await p.waitForTimeout(1_500);
    if (await pinDialogUp(luci, /Enter your PIN/)) await enterPin(luci, '1234', /Enter your PIN/);
    expect(await added).toMatch(new RegExp(`Device home\\.${luci.username} added`));
    const row = p.locator('#deviceList tr', { hasText: `home.${luci.username}` });
    await expect(row).toContainText('active');
    // The device is a local account too (it can send), named in subdomain order.
    await expect(p.locator('#myAccounts')).toContainText(`home.${luci.username}`);
    // Give the device a token, to be lost with it.
    const token = `kept-${Date.now().toString(36)}`;
    const answers = ['2', token, 'e2e-content'];   // mint from which account, name, content
    const onDialog = (d: import('@playwright/test').Dialog) => { void d.accept(answers.shift()); };
    p.on('dialog', onDialog);
    await p.click('[data-tab="transfer"]');
    expect(await clickForToast(luci, '#btnMintNft', 60_000)).toMatch(/Minted NFT/);
    const nft = p.locator('#nftTransferList tr', { hasText: token });
    p.off('dialog', onDialog);
    await expect(nft).toContainText(`home.${luci.username}`, { timeout: 60_000 });
    await p.click('[data-tab="account"]');
    const revoked = clickForToast(luci, `#deviceList tr:has-text("home.${luci.username}") .btn-revoke-device`, 60_000);
    await p.waitForTimeout(1_500);
    if (await pinDialogUp(luci, /Enter your PIN/)) await enterPin(luci, '1234', /Enter your PIN/);
    expect(await revoked).toMatch(/Device revoked/);
    await expect(row).toContainText(/revoked at #\d+/);
    await p.click('[data-tab="transfer"]');
    await expect(nft).not.toContainText(`home.${luci.username}`, { timeout: 60_000 });
    await expect(nft).toContainText(luci.username!);
    await expect(nft.locator('.btn-nft-xfer')).toBeVisible();
    luci.log.none(/invalid sub|not signed by its main/);
  });
});
