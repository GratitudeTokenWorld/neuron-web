import { test, expect } from '@playwright/test';
import { answerPin, openStorageTab, uploadFile, newAccountDevice, testFaceAvailable, TEST_FACE_HINT, type Device } from './device';

/**
 * D2 — storage is paid from the storer's own balance, on its own chain
 * (DECISIONS.md 2026-12-19). A publish or a delete on this device is followed
 * by a `storage-commit` on the account's chain, and "Your Storage" renders
 * what that chain declares: the free space, the stored bytes, the rate and
 * when the balance stops paying.
 *
 * The CHARGE itself needs more than 1 GiB stored, which a browser test cannot
 * upload; it is decided by consensus code tested at the unit level
 * (src/ledger/storage-charge.test.ts). What only a browser can answer is that
 * the app writes the commit and shows its figures — asserted on the panel's
 * data attributes, which carry the raw numbers the text is rendered from.
 */

const panel = (d: Device) => d.page.locator('#myStorageAccount');
const attr = (d: Device, name: string) => panel(d).getAttribute(`data-${name}`);

test.describe('D2 — your storage is your own chain\'s state', () => {
  let a: Device;
  /** What the fee counts is what others keep: ten copies. */
  const SIZE = 200_000, KEPT = 10 * SIZE;
  const name = `d2-${Date.now()}.bin`;

  test.beforeAll(async () => {
    test.setTimeout(300_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('alice');
  });
  test.afterAll(async () => { await a?.close(); });

  test('before any upload: nothing stored, within what is free', async () => {
    await openStorageTab(a);
    await expect(panel(a)).toBeVisible();
    expect(await attr(a, 'stored')).toBe('0');
    expect(await attr(a, 'free')).toBe(String(10 * 1024 ** 3));
    await expect(panel(a)).toContainText('never charged');
  });

  test('a publish is committed on the chain, and the panel shows the committed figure', async () => {
    test.setTimeout(300_000);
    await uploadFile(a, name, SIZE, Date.now());
    // The debounced commit: one block for the session.
    await a.log.waitFor(new RegExp(`Storage committed for .*: 1 file\\(s\\), ${KEPT} B`), 60_000);
    await openStorageTab(a);
    await expect.poll(() => attr(a, 'stored'), { timeout: 15_000 }).toBe(String(KEPT));
    expect(await attr(a, 'local-stored')).toBe(String(KEPT));
    // Under the free tier: no rate, no date, nothing set aside.
    expect(await attr(a, 'milli-per-period')).toBe('0');
    expect(await attr(a, 'covered-until')).toBe('');
    expect(await attr(a, 'locked-milli')).toBe('0');
    expect(await attr(a, 'lapsed')).toBe('false');
    await expect(panel(a)).toContainText('never charged');
    expect(a.log.all(/storage commit for .* (refused|failed)/)).toEqual([]);
  });

  test('a delete is committed back to nothing', async () => {
    test.setTimeout(300_000);
    await openStorageTab(a);
    const row = a.page.locator('#contentLibraryList tr', { hasText: name });
    await expect(row).toHaveCount(1);
    await row.getByRole('button', { name: 'Remove' }).click();
    await a.page.click('#btnRemoveFileConfirm');
    await answerPin(a);
    await a.log.waitFor(/Storage committed for .*: 0 file\(s\), 0 B/, 60_000);
    await openStorageTab(a);
    await expect.poll(() => attr(a, 'stored'), { timeout: 15_000 }).toBe('0');
  });
});
