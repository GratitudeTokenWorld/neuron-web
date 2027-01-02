import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { publicKeyFromPrivate, sign } from '../src/engine/core/keys';
import { type Count, labelsPayload } from '../src/engine/core/label';
import { dayOf } from '../src/engine/core/vote';
import { newAccountDevice, openStorageTab, uploadFile, type Device } from './device';

/**
 * Labels as a person meets them: saying something goes through the real relay; the numbers are said by a stand-in that signs with the key of this test's own relay, for a real
 * one counts once a day and says no number below five people (relay/labels.test.ts has that part).
 */
test.describe('labels', () => {
  let a: Device, b: Device;
  test.beforeAll(async () => { test.setTimeout(300_000); a = await newAccountDevice('labela'); b = await newAccountDevice('labelb'); });
  test.afterAll(async () => { await Promise.all([a?.close(), b?.close()]); });

  const open = async (d: Device, name: string): Promise<void> => {
    await d.page.click('[data-tab="explorer"]');
    await d.page.fill('#explorerSearch', name);
    await d.page.click('#btnExplorerSearch');
    await expect(d.page.locator('#explorerDetail .label-card')).toBeVisible({ timeout: 30_000 });
  };
  const own = async (d: Device): Promise<void> => {
    await d.page.click('[data-tab="account"]');
    const box = d.page.locator('#labelMineBox');
    if (await box.getAttribute('open') === null) await box.locator('summary').click(); else await d.page.locator('#labelAccount').dispatchEvent('change');
  };
  /** From now on this relay says so of everything it is asked about. */
  const says = async (d: Device, counts: Count[], priv: string): Promise<void> => {
    await d.page.unroute(/\/labels\?/);
    await d.page.route(/\/labels\?/, r => {
      const q = new URL(r.request().url()).searchParams, ts = Number(q.get('ts')), body = JSON.stringify({ day: dayOf(Date.now()), of: q.getAll('of').map(s => [s, counts]) });
      return r.fulfill({ body, headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-referee, x-referee-sig', 'x-referee': publicKeyFromPrivate(priv), 'x-referee-sig': sign(labelsPayload('testnet', ts, body), priv) } });
    });
    await d.page.reload();                                                                         // what was asked today is not asked again
    await expect(d.page.locator('[data-tab="account"]')).toBeEnabled({ timeout: 60_000 });
  };
  const key = (): string | undefined => {
    const dir = process.env.RELAY_DATA_DIR;
    return dir ? (JSON.parse(readFileSync(join(dir, '.relay-attester-key.json'), 'utf8')) as { priv: string }).priv : undefined;
  };

  test('a person says what they saw of an account, finds it under Accounts and takes it back', async () => {
    test.setTimeout(180_000);
    const { page } = a;
    await open(a, b.username!);
    const card = page.locator('#explorerDetail .label-card');
    await expect(card).toContainText('No label does not mean safe', { timeout: 30_000 });
    await card.locator('summary').click();
    await expect(card).toContainText('whoever runs a relay can see it');
    await card.locator('.label-which').selectOption('scam');
    await card.getByRole('button', { name: 'Say it' }).click();
    await expect(page.locator('#toasts')).toContainText('It counts from the next day', { timeout: 30_000 });
    await own(a);
    const mine = page.locator('#labelMine');
    await expect(mine).toContainText('Scam, until', { timeout: 30_000 });
    await mine.getByRole('button', { name: 'Take it back' }).click();
    await expect(mine).toContainText('You have put a label on nothing', { timeout: 30_000 });
  });

  test('an account hidden on this device is covered here until it is not', async () => {
    const { page } = a, detail = page.locator('#explorerDetail');
    await open(a, b.username!);
    await expect(detail.locator('.label-body')).toBeVisible();
    await detail.getByRole('button', { name: 'Hide this account on this device' }).click();
    await expect(detail.locator('.label-body')).toBeHidden();
    await open(a, b.username!);
    await expect(detail.locator('.label-body')).toBeHidden();
    await expect(detail.locator('.label-cover')).toContainText('You hid this account');
    await detail.getByRole('button', { name: 'Show it anyway' }).click();
    await expect(detail.locator('.label-body')).toBeVisible();
    await page.click('[data-tab="account"]');
    await page.click('#labelsCard summary >> text=Accounts you hid');
    await page.locator('#labelHidden').getByRole('button', { name: 'Stop hiding' }).click();
    await expect(page.locator('#labelHidden')).toContainText('You have hidden no account');
  });

  test('many strangers cover nothing until the reader asks for it; the word of the account itself does', async () => {
    const priv = key(), { page } = a, detail = page.locator('#explorerDetail'), crowd: Count = { label: 'scam', people: 120, lately: 7, self: false };
    test.skip(!priv, 'needs the data directory of a relay started for this test');
    test.setTimeout(240_000);
    await says(a, [crowd], priv!);
    await open(a, b.username!);
    await expect(detail).toContainText('120 people call this a scam (7 of them in the last 7 days)', { timeout: 30_000 });
    await expect(detail.locator('.label-cover')).toBeHidden();
    await expect(detail.locator('.label-body')).not.toHaveClass(/label-blur/);
    await page.click('[data-tab="account"]');
    await page.selectOption('[data-filter="scam"]', 'hide');
    await page.fill('[data-from="scam"]', '2');
    await page.locator('[data-from="scam"]').blur();
    await expect(page.locator('[data-from="scam"]')).toHaveValue('5');
    await open(a, b.username!);
    await expect(detail.locator('.label-cover')).toContainText('your own filter: scam', { timeout: 30_000 });
    await expect(detail.locator('.label-body')).toBeHidden();
    await says(a, [{ label: 'pornography', people: 0, lately: 0, self: true }], priv!);
    await open(a, b.username!);
    await expect(detail).toContainText('says so itself: pornography', { timeout: 30_000 });
    await expect(detail.locator('.label-body')).toHaveClass(/label-blur/);
    await detail.screenshot({ path: test.info().outputPath('blurred.png') });
    await detail.getByRole('button', { name: 'Show it anyway' }).click();
    await expect(detail.locator('.label-body')).not.toHaveClass(/label-blur/);
    await page.click('[data-tab="account"]');
    await page.locator('#labelsCard').screenshot({ path: test.info().outputPath('filter.png') });
    await page.selectOption('[data-filter="scam"]', 'show');
  });

  test('a public file hidden by the filter is not fetched until asked for; a private one is never asked about', async () => {
    const priv = key(), { page } = b;
    test.skip(!priv, 'needs the data directory of a relay started for this test');
    test.setTimeout(300_000);
    await openStorageTab(a);
    const cid = await uploadFile(a, 'label-me.txt', 2_000);
    await says(b, [{ label: 'violence', people: 30, lately: 0, self: false }], priv!);
    await page.click('[data-tab="account"]');
    await page.selectOption('[data-filter="violence"]', 'hide');
    await openStorageTab(b);
    await page.fill('#retrieveCid', cid);
    await page.click('#btnRetrieveContent');
    const got = page.locator('#retrieveResult');
    await expect(got).toContainText('30 people say this shows graphic violence', { timeout: 60_000 });
    await expect(got.locator('.label-body')).toBeEmpty();
    await got.getByRole('button', { name: 'Show it anyway' }).click();
    await expect(got).toContainText('public / unencrypted', { timeout: 60_000 });
    await page.screenshot({ path: test.info().outputPath('file.png') });

    // Not kept for others here: said beside the file, or by its address under Accounts.
    await got.getByRole('button', { name: 'Do not keep this file for others on this device' }).click();
    await expect(got.getByRole('button', { name: 'Let this device keep this file for others' })).toBeEnabled({ timeout: 30_000 });
    await page.click('[data-tab="account"]');
    await page.click('#labelsCard summary >> text=Files you do not keep for others');
    const refused = page.locator('#labelRefused');
    await expect(refused.locator(`[data-allow="${cid}"]`)).toBeVisible();
    await page.locator('#labelsCard').screenshot({ path: test.info().outputPath('refused.png') });
    await page.reload();
    await expect(page.locator('[data-tab="account"]')).toBeEnabled({ timeout: 60_000 });
    await page.click('[data-tab="account"]');
    await page.click('#labelsCard summary >> text=Files you do not keep for others');
    await refused.locator(`[data-allow="${cid}"]`).click();
    await expect(refused).toContainText('You refuse no file');
    await page.fill('#refuseCid', 'not an address');
    await page.click('#btnRefuse');
    await expect(page.locator('#toasts')).toContainText('CID', { timeout: 10_000 });
    await page.fill('#refuseCid', cid);
    await page.click('#btnRefuse');
    await expect(refused.locator(`[data-allow="${cid}"]`)).toBeVisible();

    const asked: string[] = [];
    a.page.on('request', r => { if (/\/(my-)?labels?\b/.test(r.url())) asked.push(r.url()); });
    await a.page.selectOption('#storageVisibility', 'private');
    await a.page.setInputFiles('#otherFile', { name: 'secret.txt', mimeType: 'text/plain', buffer: Buffer.from('mine alone') });
    await a.page.fill('#storageContentName', 'secret');
    await a.page.evaluate(() => { document.getElementById('storageCidResult')!.textContent = ''; });     // else it still names the file before
    await a.page.click('#btnStoreContent');
    await expect(a.page.locator('#storageCidResult')).toContainText('Stored!', { timeout: 60_000 });
    const secret = /CID:\s*([a-z0-9]+)/i.exec((await a.page.locator('#storageCidResult').textContent())!)![1]!;
    await a.page.fill('#retrieveCid', secret);
    await a.page.click('#btnRetrieveContent');
    await expect(a.page.locator('#retrieveResult')).toContainText('private / encrypted', { timeout: 60_000 });
    expect(await a.page.locator('#retrieveResult .label-card').count()).toBe(0);
    expect(asked.filter(u => u.includes(secret))).toEqual([]);
  });
});
