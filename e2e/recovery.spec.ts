import { test, expect } from '@playwright/test';
import { closeAllDevices, createAccount, enterPin, E2E_RUN, openDevice, pinDialogUp, profileDir, type Device } from './device';

/**
 * TESTPLAN T5, headless: recover a v3 account on a wiped device through the
 * D14 recovery step — recovery tickets, the judged release, the unwrap and
 * the face + PIN + share open. ⚠ The judged session itself is replaced by the
 * LOCAL_ONLY relay's dev route (`/judge/dev-synthetic`, purpose 'recovery'),
 * so this proves the plumbing and the release gate's 1:N match, not liveness
 * (relay/judge/recovery.test.ts attacks the sessions; a real camera is T5).
 *
 * Needs `$env:LOCAL_ONLY='1'; $env:TEST_FACE='1'; npm run dev`. One relay
 * there holds the whole secret (a legacy full share), so one release suffices.
 */
const ident = `rec${E2E_RUN}`;
const seed = `${ident}-face`;

async function recover(d: Device, username: string, pin: string, wrongPin?: string): Promise<string> {
  await d.page.click('[data-tab="account"]');
  await d.page.fill('#recoverUsername', username);
  await d.page.click('#btnRecoverFace');
  if (wrongPin) {
    await expect.poll(() => pinDialogUp(d, /Enter your account PIN/i), { timeout: 60_000 }).toBe(true);
    // A password field makes the browser offer to save the PIN, over the face check.
    expect(await d.page.locator('input[type="password"]').count()).toBe(0);
    await d.page.locator('input[inputmode="numeric"]:visible').last().fill(wrongPin);
    // Said in the dialog, which stays open: no face session is spent on a wrong PIN.
    await expect(d.page.getByText('Wrong PIN', { exact: true })).toBeVisible({ timeout: 30_000 });
    expect(await pinDialogUp(d, /Enter your account PIN/i)).toBe(true);
    // The box empties when the shake ends; digits typed before that would be wiped.
    await expect(d.page.locator('input[inputmode="numeric"]:visible').last()).toHaveValue('');
  }
  await enterPin(d, pin, /Enter your account PIN/i);
  const status = d.page.locator('#recoverStatus');
  await expect(status).toHaveText(/Account recovered|did not match|does not match|refused|No usable|not reachable|locked|Face check failed|failed/i, { timeout: 180_000 });
  return (await status.textContent()) ?? '';
}

async function updateFace(d: Device, username: string, pin: string): Promise<string> {
  await d.page.click('[data-tab="account"]');
  const value = await d.page.locator('#updateSecurityAccount option', { hasText: username }).first().getAttribute('value', { timeout: 60_000 });
  await d.page.selectOption('#updateSecurityAccount', value!);
  await d.page.click('#btnUpdateFace');
  const status = d.page.locator('#updateSecurityStatus');
  // No dialog when the PIN was entered moments ago (requirePin's session cache).
  await expect.poll(async () => await pinDialogUp(d, /PIN/i) || !!(await status.textContent())?.trim(), { timeout: 60_000 }).toBe(true);
  if (await pinDialogUp(d, /PIN/i)) await enterPin(d, pin, /PIN/i);
  await expect(status).toHaveText(/successfully|does not match|failed|needs|Error|refused|recently/i, { timeout: 120_000 });
  return (await status.textContent()) ?? '';
}

test.describe('T5 — recovery by judged release (synthetic face)', () => {
  test.describe.configure({ mode: 'serial' });
  test.afterAll(async () => { await closeAllDevices(); });

  test('the account is created on device 1', async () => {
    test.setTimeout(300_000);
    const d = await openDevice('rec-origin', { headless: true, userDataDir: profileDir(`${ident}-a`), fresh: true, testFaceSeed: seed });
    await createAccount(d, ident, '1234');
    await d.close();
  });

  test('another human on a wiped device gets no share for it', async () => {
    test.setTimeout(300_000);
    const d = await openDevice('rec-stranger', { headless: true, userDataDir: profileDir(`${ident}-x`), fresh: true, testFaceSeed: `${ident}-other-face` });
    const text = await recover(d, ident, '1234');
    // Refused by the relay's own 1:N match against the account's bound face — not by the client.
    expect(text).toMatch(/face does not match this account/);
    await d.close();
  });

  test('the owner\'s face on a wiped device recovers it', async () => {
    test.setTimeout(300_000);
    const d = await openDevice('rec-owner', { headless: true, userDataDir: profileDir(`${ident}-b`), fresh: true, testFaceSeed: seed });
    const text = await recover(d, ident, '1234', '9999');
    expect(text).toMatch(/Account recovered/);

    // S41 (e): the face is updated on the relay and re-sealed here, then a wiped device recovers with it.
    const rebind = await updateFace(d, ident, '1234');
    expect(rebind).toMatch(/Face updated successfully/);
    await d.close();
    const e = await openDevice('rec-after', { headless: true, userDataDir: profileDir(`${ident}-c`), fresh: true, testFaceSeed: seed });
    expect(await recover(e, ident, '1234')).toMatch(/Account recovered/);
    await e.close();
  });

  test('someone else at the unlocked device cannot put their face on the account, even with the PIN', async () => {
    test.setTimeout(300_000);
    // The closed browser's tab lock counts until it is 5 s old (tab-lock.ts).
    await new Promise((r) => setTimeout(r, 6_000));
    const d = await openDevice('rec-thief', { headless: true, userDataDir: profileDir(`${ident}-c`), testFaceSeed: `${ident}-other-face` });
    const text = await updateFace(d, ident, '1234');
    expect(text).toMatch(/does not match this account/);
    await d.close();
  });
});
