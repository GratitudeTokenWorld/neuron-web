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

  // D24: bob owns the token only once alice's transfer is proven to him, and must have a
  // checkpoint vouch for it before he can send it on — else alice could never claim it.
  test('an NFT goes there and back: a received token is checkpointed before it is sent on', async () => {
    test.setTimeout(400_000);
    const name = `token-${Date.now().toString(36)}`;
    const answer = (d: Device, ...answers: string[]) => {
      const on = (dialog: import('@playwright/test').Dialog) => {
        void dialog.accept(answers.shift());
        if (!answers.length) d.page.off('dialog', on);
      };
      d.page.on('dialog', on);
    };
    const row = (d: Device) => d.page.locator('#nftTransferList tr', { hasText: name });
    const pass = async (from: Device, to: Device) => {
      await from.page.click('[data-tab="transfer"]');
      answer(from, to.username!);
      expect(await clickForToast(from, `#nftTransferList tr:has-text("${name}") .btn-nft-xfer`, 60_000)).toMatch(/NFT transferred/);
      await expect(row(from)).toHaveCount(0);
      await to.page.click('[data-tab="transfer"]');
      await expect(row(to).locator('.btn-nft-xfer')).toBeVisible({ timeout: 120_000 });
    };
    await alice.page.click('[data-tab="transfer"]');
    answer(alice, name, 'e2e-content');
    expect(await clickForToast(alice, '#btnMintNft', 60_000)).toMatch(/Minted NFT/);
    await pass(alice, bob);
    await pass(bob, alice);
    await bob.log.waitFor(/\[Checkpoint\] wrote #\d+ \(custody\)$/, 10_000);
  });

  // D21: a payment waits until claimed; after the horizon its sender may recall it — and a
  // claim wins over a later recall. Needs the dev stack and this process to share a SHORT
  // horizon: `$env:RECALL_AFTER_MS='60000'` (LOCAL_ONLY; relay and client read it).
  test('an unclaimed send is recalled after the horizon; a claimed one is not', async () => {
    const horizon = Number(process.env.RECALL_AFTER_MS);
    test.skip(!(horizon > 0 && horizon <= 120_000), 'set RECALL_AFTER_MS (≤ 120000) for the dev stack and this run');
    test.setTimeout(600_000);
    // carol opens an account and goes away: she never claims.
    const carol = await newAccountDevice('carol');
    const carolName = carol.username!;
    await carol.close();

    const send = async (to: string, amount: number) => {
      await alice.page.click('[data-tab="transfer"]');
      await alice.page.selectOption('#txAsset', '__unit__');
      await alice.page.fill('#txTo', to);
      await alice.page.locator('#txTo').dispatchEvent('change');
      await alice.page.fill('#txAmount', String(amount));
      const toast = clickForToast(alice, '#btnSendTx', 120_000);
      await alice.page.waitForTimeout(1_500);
      if (await pinDialogUp(alice, /Enter your PIN/)) await enterPin(alice, '1234', /Enter your PIN/);
      expect(await toast).toMatch(new RegExp(`Sent ${amount} UNIT`));
    };
    // The warning shows BEFORE sending to an account this device never saw active.
    await alice.page.click('[data-tab="transfer"]');
    await alice.page.fill('#txTo', carolName);
    await alice.page.locator('#txTo').dispatchEvent('change');
    await expect(alice.page.locator('#txRecipientWarning')).toContainText(/never seen .* active/, { timeout: 30_000 });

    const [alice0] = await balanceCell(alice);
    const [bob0] = await balanceCell(bob);
    await send(carolName, 3);
    await send(bob.username!, 4);
    // bob claims his (auto-claim); carol's stays waiting, its Recall disabled until the horizon.
    await expect.poll(async () => (await balanceCell(bob))[0], { timeout: 180_000, intervals: [2_000] }).toBe(bob0 + 4);
    await alice.page.click('[data-tab="transfer"]');
    const carolRow = alice.page.locator('#pendingSendList tr', { hasText: carolName });
    await expect(carolRow).toHaveCount(1);
    await expect(carolRow.locator('.btn-recall')).toBeDisabled();

    // Past the horizon: recall carol's.
    await alice.page.waitForTimeout(horizon + 5_000);
    await alice.page.click('[data-tab="account"]');
    await alice.page.click('[data-tab="transfer"]');
    await expect(carolRow.locator('.btn-recall')).toBeEnabled({ timeout: 30_000 });
    const recalled = clickForToast(alice, `#pendingSendList tr:has-text("${carolName}") .btn-recall`, 60_000);
    await alice.page.waitForTimeout(1_500);
    if (await pinDialogUp(alice, /Enter your PIN/)) await enterPin(alice, '1234', /Enter your PIN/);
    expect(await recalled).toMatch(/Recalled 3 UNIT/);
    await expect(carolRow).toHaveCount(0);

    // bob's was claimed: if this device still lists it (it may not hold bob's receive), the
    // referee refuses. Either way alice never gets it back and bob keeps it.
    const bobRow = alice.page.locator('#pendingSendList tr', { hasText: bob.username! });
    if (await bobRow.count() > 0) {
      const refused = clickForToast(alice, `#pendingSendList tr:has-text("${bob.username!}") .btn-recall`, 60_000);
      await alice.page.waitForTimeout(1_500);
      if (await pinDialogUp(alice, /Enter your PIN/)) await enterPin(alice, '1234', /Enter your PIN/);
      expect(await refused).toMatch(/Recall refused: .*claimed/);
    }
    const [alice1] = await balanceCell(alice);
    expect(alice1).toBe(alice0 - 4);
    const [bob1, bobPending] = await balanceCell(bob);
    expect(bob1).toBe(bob0 + 4);
    expect(bobPending).toBeNull();
  });
});
