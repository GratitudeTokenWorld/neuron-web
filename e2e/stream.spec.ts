import { test, expect } from '@playwright/test';
import { createHash } from 'node:crypto';
import { closeAllDevices, newAccountDevice, openStorageTab, testFaceAvailable, TEST_FACE_HINT, type Device } from './device';

/**
 * A large private file played while it arrives: the Service Worker, the page that decrypts, and the browser between them, which no unit test has
 * (network/stream-sw.ts). The bytes at two places are compared with the original's, the second as a seek near the end.
 */
const SIZE = 18 * 1024 * 1024;
const at = (i: number) => (i * 7 + (i >>> 13)) & 0xff;

test.describe('playing a large file', () => {
  let d: Device;
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    d = await newAccountDevice('player');
  });
  test.afterAll(async () => { await closeAllDevices(); });

  test('any part of it is what was stored, and the download is the whole', async () => {
    test.setTimeout(180_000);
    await openStorageTab(d);
    const bytes = Buffer.from(Uint8Array.from({ length: SIZE }, (_, i) => at(i)));
    await d.page.selectOption('#storageContentType', 'other');
    await d.page.selectOption('#storageVisibility', 'private');
    await d.page.setInputFiles('#otherFile', { name: 'film.mp4', mimeType: 'video/mp4', buffer: bytes });
    await d.page.fill('#storageContentName', 'film');
    await d.page.click('#btnStoreContent');
    const result = d.page.locator('#storageCidResult');
    await expect(result).toContainText('Stored!', { timeout: 60_000 });
    const cid = /CID:\s*([a-z0-9]+)/i.exec((await result.textContent())!)![1]!;

    await d.page.fill('#retrieveCid', cid);
    await d.page.click('#btnRetrieveContent');
    const card = d.page.locator('#retrieveResult');
    await expect(card).toContainText('private / encrypted', { timeout: 30_000 });
    await card.getByRole('button', { name: /Play/ }).click();
    const src = async () => card.locator('video').evaluate(v => (v as HTMLVideoElement).src);
    await expect.poll(src, { timeout: 20_000 }).toContain('/__nc_stream__/');

    const part = async (from: number, to: number) => d.page.evaluate(async ([url, a, b]) => {
      const r = await fetch(url as string, { headers: { Range: `bytes=${a}-${b}` } });
      return { status: r.status, type: r.headers.get('Content-Type'), range: r.headers.get('Content-Range'), body: [...new Uint8Array(await r.arrayBuffer())] };
    }, [await src(), from, to] as const);
    for (const from of [100, SIZE - 5_000]) {
      const r = await part(from, from + 999);
      expect([r.status, r.type, r.range]).toEqual([206, 'video/mp4', `bytes ${from}-${from + 999}/${SIZE}`]);
      expect(r.body).toEqual(Array.from({ length: 1000 }, (_, i) => at(from + i)));
    }

    const saved = d.page.waitForEvent('download');
    await card.getByRole('button', { name: /Download/ }).click();
    const stream = await (await saved).createReadStream(), hash = createHash('sha256');
    for await (const piece of stream) hash.update(piece as Buffer);
    expect(hash.digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'));
  });
});
