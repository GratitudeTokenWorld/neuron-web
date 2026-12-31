import { test, expect } from '@playwright/test';
import { answerPin,
  openStorageTab, providerRow, providerCells, serveStorage, newAccountDevice,
  testFaceAvailable, TEST_FACE_HINT, type Device,
} from './device';

/**
 * TESTPLAN T8 — storage provider lifecycle.
 *
 * Register, be discovered, deregister, and come back. Rewritten 2026-09-23:
 * the previous version clicked `#btnManualHeartbeat` and `#btnClaimReward` and
 * waited for `Reward issued:` — all deleted with the heartbeat and the storage
 * reward on 2026-09-22, so it could never pass. Pay is per
 * day held, stated by the relays, and needs days: `relay/day-pay-devices.test.ts`
 * covers it. The rule the old
 * step 4 guarded — leaving must not launder the account's history — now lives
 * in `provider-ledger.test.ts` (the joining grace survives a
 * deregister/re-register cycle), because observing it here would mean waiting
 * out a lease.
 *
 * The rows here are about what the OTHER device sees as much as what the
 * provider does: discovery is `GET /providers`, an archive query, not gossip —
 * two accounts are almost certainly in different shards, so a provider that
 * only ever gossiped would be invisible to everyone.
 */

test.describe('T8 — provider lifecycle', () => {
  let a: Device, b: Device;
  let aPub = '';

  test.beforeAll(async () => {
    test.setTimeout(600_000);
    test.skip(!await testFaceAvailable(), TEST_FACE_HINT);
    a = await newAccountDevice('provider');
    b = await newAccountDevice('observer', { channel: 'msedge' });
  });

  test.afterAll(async () => { await Promise.all([a?.close(), b?.close()]); });

  test('step 1 — register, and serve inside the joining window', async () => {
    test.setTimeout(300_000);
    aPub = await serveStorage(a, 5);

    const cells = await providerCells(a, aPub.slice(0, 7));
    expect(cells, 'the provider does not appear in its own table').toBeTruthy();
    // Read CELLS, not the row text: "5" appears in plenty of places.
    const [, capacity, status] = cells!;
    expect(capacity, `capacity cell: ${JSON.stringify(cells)}`).toMatch(/^5 GB/);
    // A fresh registration is live for one joining window (Principle 1: a new
    // provider must be able to join before anyone has observed it serving).
    expect(status, `status cell: ${JSON.stringify(cells)}`).toBe('serving');
  });

  test('step 2 — the other device discovers it, and admits what it cannot know', async () => {
    test.setTimeout(300_000);
    await openStorageTab(b);

    let cells: string[] | null = null;
    for (let i = 0; i < 30 && !cells; i++) {
      cells = await providerCells(b, aPub.slice(0, 7));
      if (!cells) await b.page.waitForTimeout(5_000);
    }
    expect(cells, `device B never discovered ${aPub.slice(0, 7)} via GET /providers`).toBeTruthy();
    expect(cells![1]).toMatch(/^5 GB/);

    // The dashes are the point. B holds none of A's chain and has fetched
    // nothing from it, so latency, spot-check and score are UNKNOWN to B — and
    // an unknown rendered as 0 or 100% is the recurring defect class on this
    // tab. Checked per cell so a dash elsewhere cannot satisfy it.
    const [, , , latency, spotCheck, score] = cells!;
    for (const [name, v] of [['latency', latency], ['spot check', spotCheck], ['score', score]] as const) {
      expect(v, `${name} should read "—" for a provider B never measured: ${JSON.stringify(cells)}`).toBe('—');
    }
  });

  test('step 2b — preparing to stop keeps it serving, says what still counts on it, and can be taken back', async () => {
    let asked = 0;
    a.page.on('request', r => { if (r.url().includes('/my-pay')) asked++; });
    const [button, status] = ['#btnLeaveStorage', '#leaveStorageStatus'].map(q => a.page.locator(q));
    await button!.click();
    await expect(button!).toHaveText('Keep Serving');
    // Nobody stored anything here: once every relay has said so, it may stop. Never before.
    await expect(status!).toContainText('No file counts on this device any more', { timeout: 60_000 });
    await expect(a.page.locator('#stopServingArea')).toBeVisible();
    await button!.click();
    await expect(button!).toHaveText('Prepare to Stop');
    await expect(status!).toContainText('Going to stop?');
    // An open tab does not ask again on every event (S89).
    await a.page.waitForTimeout(20_000);
    expect(asked).toBeLessThan(8);
  });

  test('step 3 — deregistering removes it from discovery, and it can come back', async () => {
    test.setTimeout(600_000);
    await a.page.click('#btnStopServing');
    await answerPin(a);
    await a.page.waitForSelector('#serveStorageForm', { state: 'visible', timeout: 120_000 });

    // A departure supersedes the registration it ends. Without folding
    // `storage-deregister` into discovery, a provider that left stayed in every
    // other node's list forever (found by Lucian, 2026-08-16, on this step).
    let gone = false;
    for (let i = 0; i < 40 && !gone; i++) {
      await openStorageTab(b);
      gone = (await providerRow(b, aPub.slice(0, 7))) === null;
      if (!gone) await b.page.waitForTimeout(15_000);
    }
    expect(gone, `device B still lists ${aPub.slice(0, 7)} after it deregistered`).toBe(true);

    await a.page.fill('#storageCapacityGB', '5');
    await a.page.click('#btnServeStorage');
    await a.page.waitForSelector('#stopServingArea', { state: 'visible', timeout: 180_000 });
    const back = await providerCells(a, aPub.slice(0, 7));
    expect(back, 'the provider did not reappear in its own table after re-registering').toBeTruthy();
  });
});
