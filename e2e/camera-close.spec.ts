import { test, expect, type Page } from '@playwright/test';
import { appLog, closeAllDevices, E2E_RUN, openDevice } from './device';

/**
 * The X on the camera window (2026-12-26): it used to hide the window only, so the check ran on without a camera, ended
 * as "Out of frame / Too dark!", and held the relay's place meanwhile. Chrome's fake camera shows no face, which is
 * enough to get a REAL judged session running. Needs a LOCAL_ONLY + TEST_FACE stack; no test face is set here.
 */
const RELAY = (process.env.E2E_RELAYS ?? 'http://localhost:9092').split(',')[0]!;
const status = async () => await (await fetch(`${RELAY}/judge/status`)).json() as { running: number; waiting: number };
const cameraOn = (p: Page) => p.evaluate(() => {
  const s = (document.getElementById('faceVideo') as HTMLVideoElement).srcObject as MediaStream | null;
  return !!s && s.getTracks().some(t => t.readyState === 'live');
});

test.describe('closing the face check with the X', () => {
  test.setTimeout(240_000);
  test.afterAll(async () => { await closeAllDevices(); });

  test('says Cancelled, frees the relay, turns the camera off, and the next try runs', async () => {
    const d = await openDevice('camera-close', { headless: true, fakeCamera: true });
    const p = d.page, create = p.locator('#createStatus'), modal = p.locator('#cameraModal');
    await p.click('[data-tab="account"]');
    await p.fill('#newUsername', `close${E2E_RUN}`);
    for (let i = 0; i < 2; i++) {
      await p.click('#btnCreateAccount');
      await expect.poll(async () => (await status()).running, { timeout: 120_000 }).toBe(1);
      expect(await cameraOn(p)).toBe(true);
      await p.click('#cameraModalClose');
      await expect(create).toHaveText('Cancelled.', { timeout: 2_000 });
      await expect(modal).not.toHaveClass(/active/);
      expect(await cameraOn(p)).toBe(false);
      await expect(p.locator('#btnCreateAccount')).toBeEnabled();
      await expect.poll(async () => (await status()).running, { timeout: 5_000 }).toBe(0);
    }
    // The old failure came seconds later, when the relay gave up on the empty picture.
    await p.waitForTimeout(3_000);
    await expect(create).toHaveText('Cancelled.');
    expect((await appLog(d)).filter(l => /judge refused|Out of frame|out of frame/.test(l))).toEqual([]);
  });

  test('closed while still connecting: no session starts afterwards', async () => {
    const d = await openDevice('camera-close-early', { headless: true, fakeCamera: true });
    const p = d.page;
    let asked = 0;
    await p.route('**/judge/ticket', async r => { asked++; await new Promise(s => setTimeout(s, 3_000)); await r.continue().catch(() => {}); });
    await p.click('[data-tab="account"]');
    await p.fill('#newUsername', `early${E2E_RUN}`);
    await p.click('#btnCreateAccount');
    await expect.poll(() => asked, { timeout: 120_000 }).toBeGreaterThan(0);
    await p.click('#cameraModalClose');
    await expect(p.locator('#createStatus')).toHaveText('Cancelled.', { timeout: 2_000 });
    expect(await cameraOn(p)).toBe(false);
    await p.waitForTimeout(5_000);
    expect(await status()).toMatchObject({ running: 0, waiting: 0 });
    await expect(p.locator('#cameraModal')).not.toHaveClass(/active/);
  });
});
