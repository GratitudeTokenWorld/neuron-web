import { test, expect } from '@playwright/test';
import {
  openStorageTab, storageStats, serveStorage, newAccountDevice,
  testFaceAvailable, TEST_FACE_HINT, type Device,
} from './device';

/**
 * The Storage tab's NUMBERS.
 *
 * Every defect this file guards was found by a human noticing a figure that
 * could not be true — an "average" computed from one sample, "7/6 heartbeats
 * due", "LAST REWARD -59066340h ago", and (2026-09-23) a provider table whose
 * header had five columns while every row rendered six, so each value from
 * the status column on sat under the wrong heading. None of them broke a unit
 * test, because each half was individually correct and only the RENDERED
 * combination was wrong. That is exactly the class a browser can check and a
 * unit test cannot.
 *
 * Uses a synthetic-face account like the other specs (it needed a captured
 * session until 2026-09-23, so it was skipped on every run that lacked one).
 * The uptime and renewal checks it used to carry went with the heartbeat.
 */

test.describe('storage tab renders only what it measured', () => {
  let d: Device;
  test.beforeAll(async () => {
    test.setTimeout(600_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    d = await newAccountDevice('ui');
    // A new person is asked once, under the account just made, with a number filled in (D36.2).
    await expect(d.page.locator('#offerAfterSignUp')).toBeVisible();
    expect(Number(await d.page.inputValue('#offerSpaceGB'))).toBeGreaterThan(0);
    await d.page.fill('#offerSpaceGB', '5');
    await d.page.click('#btnOfferSpace');
    await expect(d.page.locator('#offerAfterSignUp')).toContainText('now offers 5 GB', { timeout: 60_000 });
    await serveStorage(d, 5);
    await openStorageTab(d);
  });
  test.afterAll(async () => { await d?.close(); });

  test('says whether the browser keeps the files, as the browser itself does', async () => {
    const kept = await d.page.evaluate(() => navigator.storage.persisted());
    const notice = d.page.locator('#deviceSpaceNotice');
    if (kept) { await expect(notice).toBeHidden(); return; }
    await expect(notice).toContainText('may delete');
    await d.page.click('#btnKeepStorage');
    await expect.poll(async () => await notice.isHidden()).toBe(await d.page.evaluate(() => navigator.storage.persisted()));
  });

  test('an offer may be told to grow by itself, without a change of what is offered now', async () => {
    await expect(d.page.locator('#growStorageStatus')).toContainText('stays as large as it is');
    await d.page.fill('#adjustGrowToGB', '40');
    await d.page.click('#btnAdjustCapacity');
    await expect(d.page.locator('#growStorageStatus')).toContainText('up to 40 GB');
    await expect(d.page.locator('#myProviderStatsRow')).toContainText('5 GB');
    await d.page.fill('#adjustGrowToGB', '');
    await d.page.click('#btnAdjustCapacity');
    await expect(d.page.locator('#growStorageStatus')).toContainText('stays as large as it is');
  });

  test('every provider row has exactly one cell per column', async () => {
    const shape = await d.page.evaluate(() => {
      const table = document.getElementById('storageProvidersList')?.closest('table');
      const headers = table ? table.querySelectorAll('thead th').length : 0;
      const rows = [...document.querySelectorAll('#storageProvidersList tr')]
        .map((r) => r.querySelectorAll('td'))
        // The empty-state row spans the table in one cell; its colspan must
        // still cover every column.
        .map((tds) => tds.length === 1 ? Number(tds[0]!.getAttribute('colspan') ?? '1') : tds.length);
      return { headers, rows };
    });
    expect(shape.headers, 'provider table has no header').toBeGreaterThan(0);
    expect(shape.rows.length, 'provider table rendered no rows at all').toBeGreaterThan(0);
    for (const cells of shape.rows) {
      expect(cells, `a row has ${cells} cells under ${shape.headers} headers`).toBe(shape.headers);
    }
  });

  test('aggregates carry their sample size, never a bare average', async () => {
    // "Avg Uptime" averaged the providers whose chain this node holds — its own
    // accounts — so on a two-device network each device averaged ITSELF and
    // neither number was an average of anything.
    const stats = await storageStats(d);
    const labels = Object.keys(stats);
    expect(labels.some((l) => /^avg /i.test(l)), `labels: ${labels.join(', ')}`).toBe(false);
    expect(labels.some((l) => /uptime/i.test(l)), 'uptime was removed with the heartbeat').toBe(false);
    expect(labels.some((l) => /score \(/i.test(l)), `labels: ${labels.join(', ')}`).toBe(true);
  });

  test('an unmeasured figure reads "—", never 0', async () => {
    // A network file count of 0 says "the network has no files"; the truth was
    // "no archive has answered yet".
    const stats = await storageStats(d);
    for (const [label, value] of Object.entries(stats)) {
      if (/none measured/i.test(label)) {
        expect(value, `${label} should be "—" when nothing is measured`).toBe('—');
      }
    }
  });

  test('no elapsed time is negative', async () => {
    // "LAST REWARD -59066340h ago": an epoch index times a hardcoded 24h, in a
    // build where an epoch is 12 minutes. Any negative duration on screen is a
    // unit mismatch, so catch the whole class rather than that one field.
    const body = (await d.page.textContent('body')) ?? '';
    const negatives = body.match(/-\d+\s*(ms|s|m|h|d|min|hours?|days?)\b/gi) ?? [];
    expect(negatives, `negative durations rendered: ${negatives.join(', ')}`).toEqual([]);
  });

  test('a provider we hold no chain for shows dashes, not defaults', async () => {
    // Scoring the unknown as 1.0 made every node rank strangers above itself.
    // A discovered provider must render "—" for score, and may still show what
    // its signed registration and presence beacon carry (capacity, country).
    const rows = await d.page.evaluate(() => [...document.querySelectorAll('#storageProvidersList tr')]
      .map((r) => r.textContent!.replace(/\s+/g, ' ').trim())
      .filter((t) => t && !t.includes('(you)') && !/No storage providers/.test(t)));
    test.skip(rows.length === 0, 'no remote providers discovered yet');
    for (const row of rows) {
      expect(row, `a discovered provider must not render a score: ${row}`).not.toMatch(/1\.000/);
    }
  });
});
