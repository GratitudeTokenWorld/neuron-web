import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { generateKeyPair, publicKeyFromPrivate, sign } from '../src/engine/core/keys';
import { dayOf, signProposal, voteId, votesPayload, type VotesAnswer } from '../src/engine/core/vote';
import { newAccountDevice, type Device } from './device';

/**
 * A vote as a person meets it: proposing goes through the real relay; the open vote is said by a stand-in that signs with the key of this test's own relay, for a real one begins
 * on the first day of a week and needs three people (relay/votes.test.ts has that part).
 */
test.describe('votes on new versions', () => {
  let d: Device;
  test.beforeAll(async () => { d = await newAccountDevice('vote'); });
  test.afterAll(async () => { await d?.close(); });

  test('a person proposes a version, and it waits for others to stand behind it', async () => {
    const { page } = d;
    await page.click('[data-tab="account"]');
    await expect(page.locator('#voteLists')).toContainText('Nothing is being voted on');
    await page.click('#votesCard summary');
    await page.fill('#proposeName', 'Version 2');
    await page.fill('#proposeText', 'Faster. <img src=x onerror="window.hit=1">');
    await page.fill('#proposeRelease', 'not a version');
    await page.click('#btnPropose');
    await expect(page.locator('#votesStatus')).toContainText('must have a name');
    await expect(page.locator('#proposeName')).toHaveValue('Version 2');
    await page.fill('#proposeRelease', 'ab'.repeat(20));
    await page.click('#btnPropose');
    await expect(page.locator('#voteLists')).toContainText('1 of the 3 people needed');
    await expect(page.locator('#proposeName')).toHaveValue('');
    await expect(page.locator('#voteLists')).toContainText('<img src=x');
    expect(await page.evaluate(() => (window as unknown as { hit?: number }).hit)).toBeUndefined();
    await expect(page.locator('#voteModal')).toBeHidden();
  });

  test('an open vote stops the app until it is answered, and the answer can be changed', async () => {
    const dir = process.env.RELAY_DATA_DIR, { page } = d;
    test.skip(!dir, 'needs the data directory of a relay started for this test');
    const { priv } = JSON.parse(readFileSync(join(dir!, '.relay-attester-key.json'), 'utf8')) as { priv: string }, relay = publicKeyFromPrivate(priv);
    const today = dayOf(Date.now());
    const proposal = signProposal({ network: 'testnet', day: today, kind: 'version', release: 'cd'.repeat(20), name: 'Version 3', text: 'Smaller.' }, generateKeyPair()), id = voteId(proposal);
    const answer: VotesAnswer = { needed: 3, waiting: [], open: [{ proposal, from: today }], ended: [] }, sent: Array<{ ballot?: { vote: string; yes: boolean }; used?: object }> = [];
    await page.route(/\/votes\?/, r => {
      const ts = Number(new URL(r.request().url()).searchParams.get('ts')), body = JSON.stringify(answer);
      return r.fulfill({ body, headers: { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-referee, x-referee-sig', 'x-referee': relay, 'x-referee-sig': sign(votesPayload('testnet', ts, body), priv) } });
    });
    let away = true;
    await page.route(/\/vote$/, async r => {
      if (away) return r.abort();
      if (r.request().method() === 'POST') sent.push(r.request().postDataJSON() as typeof sent[0]);
      await r.fulfill({ json: { ok: true }, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' } });
    });
    await page.reload();
    const gate = page.locator('#voteModal');
    await expect(gate).toBeVisible({ timeout: 60_000 });
    await expect(gate).toContainText('Version 3');
    await expect(page.click('[data-tab="explorer"]', { timeout: 2_000 })).rejects.toThrow();          // nothing behind it can be reached
    await page.screenshot({ path: test.info().outputPath('gate.png') });
    await gate.getByRole('button', { name: 'Yes' }).click();
    await expect(gate).toBeHidden();                                                               // no relay takes it: nobody is kept out
    await expect(page.locator('#toasts')).toContainText('You will be asked again');
    away = false;
    await page.reload();
    await expect(gate).toBeVisible({ timeout: 60_000 });
    expect(sent.filter(s => s.used).length).toBe(1);
    await gate.getByRole('button', { name: 'Yes' }).click();
    await expect(gate).toBeHidden();
    await page.click('[data-tab="account"]');
    await expect(page.locator('#voteLists button.btn-primary')).toHaveText('Yes');
    await page.locator('#voteLists').getByRole('button', { name: 'No' }).click();
    await expect(page.locator('#voteLists button.btn-primary')).toHaveText('No');
    expect(sent.filter(s => s.ballot?.vote === id).map(s => s.ballot!.yes).slice(0, 1)).toEqual([true]);
    expect(sent.filter(s => s.ballot).at(-1)!.ballot!.yes).toBe(false);
    await page.locator('#votesCard').screenshot({ path: test.info().outputPath('card.png') });
    await page.reload();
    await page.waitForTimeout(15_000);                                                              // the first look is ten seconds after the start
    await expect(gate).toBeHidden();
  });
});
