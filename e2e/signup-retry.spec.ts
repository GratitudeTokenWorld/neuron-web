import { test, expect } from '@playwright/test';
import { appLog, E2E_RUN, enterPin, openDevice, pinDialogUp, profileDir, type Device } from './device';

/**
 * A sign-up retry reuses the attempt's account key (src/app/signup-attempt.ts):
 * relays bind a face slot to the first key they attest (F1, D0), so a retry
 * with a new key would spend a second slot of FACE_MAX. In the same page it
 * also reuses the attestations (no new camera session); after a reload only
 * the key survives (sealed like the wallet), and the relays re-attest it as a
 * 'retry' of the same slot.
 *
 * Needs a LOCAL_ONLY + TEST_FACE stack, like every account-creating spec.
 */

async function startThenCancelPin(d: Device, username: string): Promise<void> {
  await d.page.click('[data-tab="account"]');
  await d.page.fill('#newUsername', username);
  await d.page.click('#btnCreateAccount');
  await d.page.waitForFunction(() => {
    const o = [...document.querySelectorAll('div')].find((x) => x.style.zIndex === '9999');
    return !!o && /Set a 4-digit PIN/i.test(o.textContent ?? '');
  }, undefined, { timeout: 240_000 });
  await d.page.getByRole('button', { name: 'Cancel' }).last().click();
  await expect.poll(() => pinDialogUp(d, /Set a 4-digit PIN/i)).toBe(false);
  await d.page.waitForFunction(() => /PIN setup cancelled/i.test(document.getElementById('createStatus')?.textContent ?? ''));
}

async function finish(d: Device, username: string): Promise<string> {
  await d.page.fill('#newUsername', username);
  await d.page.click('#btnCreateAccount');
  await enterPin(d, '1234', /Set a 4-digit PIN/i);
  await enterPin(d, '1234', /Confirm your PIN/i);
  await d.page.waitForFunction(
    () => /Account created/i.test(document.getElementById('createStatus')?.textContent ?? ''), undefined, { timeout: 180_000 },
  );
  return d.page.locator('#createStatus input.form-input').first().inputValue();
}

/** The key prefix the retry log names: "retrying with this attempt's account key <12 hex>…". */
function retriedKey(lines: string[]): string | undefined {
  return lines.map(l => /retrying with this attempt's account key ([0-9a-f]{12})/.exec(l)?.[1]).find(Boolean);
}

test.describe('sign-up retry reuses the attempt key', () => {
  test.setTimeout(600_000);

  test('same page: the retry reuses the key AND the attestations — no new camera session', async () => {
    const ident = `retrya${E2E_RUN}`;
    const d = await openDevice('retry-a', { headless: true, fresh: true, userDataDir: profileDir(ident), testFaceSeed: `${ident}-face` });
    try {
      await startThenCancelPin(d, ident);
      const pub = await finish(d, ident);
      const log = await appLog(d);
      expect(retriedKey(log), log.join('\n')).toBe(pub.slice(0, 12));
      expect(log.some(l => /reusing \d+ attestation\(s\) from this attempt/.test(l))).toBe(true);
      // One judged session in the whole flow: the retry never reached the relays' judge.
      expect(log.filter(l => /attestation\(s\) collected/.test(l))).toHaveLength(1);
    } finally { await d.close(); }
  });

  test('after a reload: the key survives (sealed), the relays re-attest the same slot', async () => {
    const ident = `retryb${E2E_RUN}`;
    const d = await openDevice('retry-b', { headless: true, fresh: true, userDataDir: profileDir(ident), testFaceSeed: `${ident}-face` });
    try {
      await startThenCancelPin(d, ident);
      await d.page.reload();
      await d.log.waitFor(/\[StorageManager\] Started/, 120_000);
      await d.page.click('[data-tab="account"]');
      const pub = await finish(d, ident);
      const log = await appLog(d);
      expect(retriedKey(log), log.join('\n')).toBe(pub.slice(0, 12));
      // The biometric stage is memory-only: after a reload the camera runs again.
      expect(log.some(l => /reusing \d+ attestation\(s\)/.test(l))).toBe(false);
      // The attempt ended with the account in the wallet: nothing pending is left.
      const pending = await d.page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('neuronchain_pending_signup:')));
      expect(pending).toEqual([]);
    } finally { await d.close(); }
  });
});
