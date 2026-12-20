import { test, expect } from '@playwright/test';
import {
  newAccountDevice, testFaceAvailable, TEST_FACE_HINT, enterPin, pinDialogUp, clickForToast,
  closeAllDevices, type Device,
} from './device';

/**
 * A UNIT transfer between two devices, end to end.
 *
 * D16 made an unverified receive PENDING: it counts only once the sending block
 * is held or G2-proven. The honest path must therefore still settle into the
 * spendable balance — a regression here shows as a recipient stuck on
 * "(+5 pending)", which every unit test of the rule would pass.
 */
const AMOUNT = 5;

/** The account row's balance cell, as [spendable UNIT, pending-span text or null]. */
async function balanceCell(d: Device): Promise<[number, string | null]> {
  await d.page.click('[data-tab="account"]');
  const cell = d.page.locator('#myAccounts tr').first().locator('td').nth(2);
  await cell.waitFor({ state: 'visible' });
  const text = (await cell.textContent()) ?? '';
  const m = /^([\d,]+(?:\.\d+)?) UNIT/.exec(text.trim());
  if (!m) throw new Error(`[${d.name}] unreadable balance cell: ${JSON.stringify(text)}`);
  const pending = await cell.locator('.pending-credit').count() > 0
    ? await cell.locator('.pending-credit').textContent() : null;
  return [Number(m[1]!.replace(/,/g, '')), pending];
}

test.describe('UNIT transfer', () => {
  let alice: Device;
  let bob: Device;

  test.beforeAll(async () => {
    test.setTimeout(900_000);
    if (!await testFaceAvailable()) test.skip(true, TEST_FACE_HINT);
    alice = await newAccountDevice('alice');
    bob = await newAccountDevice('bob');
  });
  test.afterAll(async () => { await closeAllDevices(); });

  test('the recipient ends with the amount spendable and nothing pending', async () => {
    test.setTimeout(300_000);
    const [alice0] = await balanceCell(alice);
    const [bob0, bobPending0] = await balanceCell(bob);
    expect(bobPending0).toBeNull();
    // Independent of the app's own arithmetic: the signup grant is a known constant.
    expect(bob0).toBe(1_000_000);

    await alice.page.click('[data-tab="transfer"]');
    await alice.page.selectOption('#txAsset', '__unit__');
    await alice.page.fill('#txTo', bob.username!);
    await alice.page.fill('#txAmount', String(AMOUNT));
    // The PIN may still be cached from account creation; answer the dialog only if it opens.
    const toast = clickForToast(alice, '#btnSendTx', 120_000);
    await alice.page.waitForTimeout(1_500);
    if (await pinDialogUp(alice, /Enter your PIN/)) await enterPin(alice, '1234', /Enter your PIN/);
    expect(await toast).toMatch(new RegExp(`Sent ${AMOUNT} UNIT`));

    const [alice1] = await balanceCell(alice);
    expect(alice1).toBe(alice0 - AMOUNT);

    let last: [number, string | null] = [bob0, null];
    await expect.poll(async () => {
      last = await balanceCell(bob);
      return last[0];
    }, { timeout: 180_000, intervals: [2_000] }).toBe(bob0 + AMOUNT);
    expect(last[1], 'settled credit still rendered as pending').toBeNull();
  });

  // D19: a light claim is backed only if the send's balance still covers every
  // rise since the last checkpoint. Bob spends past his received AMOUNT, so his
  // client must first write a checkpoint cosigned by the relay(s) — else alice
  // would hold his send pending forever.
  test('spending received funds writes a cosigned checkpoint first, and it settles', async () => {
    test.setTimeout(300_000);
    const [alice0] = await balanceCell(alice);
    const [bob0] = await balanceCell(bob);
    const pass = bob0 - 2;   // leaves 2 < AMOUNT: the receive is no longer covered by the balance
    await bob.page.click('[data-tab="transfer"]');
    await bob.page.selectOption('#txAsset', '__unit__');
    await bob.page.fill('#txTo', alice.username!);
    await bob.page.fill('#txAmount', String(pass));
    const toast = clickForToast(bob, '#btnSendTx', 120_000);
    await bob.page.waitForTimeout(1_500);
    if (await pinDialogUp(bob, /Enter your PIN/)) await enterPin(bob, '1234', /Enter your PIN/);
    expect(await toast).toMatch(/Sent [\d,]+ UNIT/);
    await bob.log.waitFor(/\[Checkpoint\] wrote #\d+ \(backing\)$/, 10_000);

    let last: [number, string | null] = [alice0, null];
    await expect.poll(async () => {
      last = await balanceCell(alice);
      return last[0];
    }, { timeout: 180_000, intervals: [2_000] }).toBe(alice0 + pass);
    expect(last[1], 'settled credit still rendered as pending').toBeNull();
  });
});
