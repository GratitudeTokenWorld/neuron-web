import { test, expect } from '@playwright/test';
import {
  openStorageTab, uploadFile, serveStorage, relayFiles, RELAY_BASES,
  newAccountDevice, testFaceAvailable, TEST_FACE_HINT, E2E_RUN, type Device,
} from './device';

/**
 * PROPOSALS D10 — an app read reaches the read economy.
 *
 * Alice serves storage and publishes a public file; Bob, on another device,
 * opens it by CID through the Retrieve panel — the path a person uses. The
 * claims, read off both devices' own narration rather than a screenshot:
 *
 *  - Bob's client credits Alice for each block she served, once (`read of
 *    <cid>… credited`), and hands her the receipt (`read receipt from`);
 *  - opening it again in the same cache window is served from Bob's own copy:
 *    no new credit on his side, no new receipt on hers.
 *
 * One reader cannot make Alice settle (MIN_DISTINCT_READERS = 3), so the mint
 * itself is covered by src/network/storage/app-reads.test.ts.
 */

test.describe('D10 — reading a file credits its server once per cache window', () => {
  let a: Device, b: Device;

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('alice');
    // Alice registers BEFORE Bob starts, so Bob's start-up discovery knows her
    // as a provider — a reader credits only registered providers.
    await serveStorage(a);
    b = await newAccountDevice('bob', { channel: 'msedge' });
  });

  test.afterAll(async () => { await Promise.all([a?.close(), b?.close()]); });

  /** Open a CID on a device's Retrieve panel and wait for the result. */
  async function readOn(d: Device, cid: string): Promise<string> {
    await openStorageTab(d);
    await d.page.fill('#retrieveCid', cid);
    await d.page.click('#btnRetrieveContent');
    await d.page.waitForFunction(
      () => /Visibility:|not found|Error/i.test(document.getElementById('retrieveResult')?.textContent ?? ''),
      undefined, { timeout: 180_000 },
    );
    return (await d.page.textContent('#retrieveResult')) ?? '';
  }

  test('a second device reading a file credits the serving provider exactly once per cache window', async () => {
    test.setTimeout(900_000);
    const name = `read-economy-${E2E_RUN}.bin`;
    const cid = await uploadFile(a, name, 64 * 1024);
    const short = cid.slice(0, 16);

    // Bob learns where the file is from the archives (no topic tells him, D8):
    // wait until one holds Alice's record — re-announced every 5 min at worst.
    let archived = false;
    for (let i = 0; i < 90 && !archived; i++) {
      for (const base of RELAY_BASES) {
        const res = await relayFiles(base, { cid }).catch(() => ({ records: [], total: 0 }));
        if (res.records.some((r) => r.cid === cid)) { archived = true; break; }
      }
      if (!archived) await a.page.waitForTimeout(5_000);
    }
    expect(archived, `no archive holds ${short} — Bob has nowhere to read it from`).toBe(true);

    const first = await readOn(b, cid);
    expect(first).toMatch(/Visibility:/);
    expect(first).toContain(name);

    // The manifest (this CID) was credited once, on Bob's side, to a provider.
    const credited = await b.log.waitFor(new RegExp(`read of ${short}… credited `), 30_000);
    expect(credited).toMatch(/\(read 1 of this file this window;/);
    // …and Alice received the receipt Bob signed.
    await a.log.waitFor(/read receipt from .* over \d+ read\(s\)/, 60_000);
    const bobCredits = b.log.all(/read of .* credited /).length;
    const aliceReceipts = a.log.all(/read receipt from /).length;
    expect(bobCredits).toBeGreaterThanOrEqual(1);
    expect(b.log.all(new RegExp(`read of ${short}… credited `))).toHaveLength(1);

    // Same window, read again: Bob's own copy serves it, nobody is credited.
    const second = await readOn(b, cid);
    expect(second).toMatch(/Visibility:/);
    await b.page.waitForTimeout(10_000);   // give a wrong receipt every chance to arrive
    expect(b.log.all(/read of .* credited /)).toHaveLength(bobCredits);
    expect(a.log.all(/read receipt from /)).toHaveLength(aliceReceipts);
    expect(b.log.all(new RegExp(`read of ${short}… credited `))).toHaveLength(1);

    // Alice opening her own file mints nothing either: it is on her own disk.
    expect(await readOn(a, cid)).toMatch(/Visibility:/);
    await a.page.waitForTimeout(5_000);
    a.log.none(/read of .* credited /);
    expect(a.log.all(/read receipt from /)).toHaveLength(aliceReceipts);
  });
});
