import { test, expect, type Page } from '@playwright/test';
import type { NeuronConnect } from '../src/connect/client';
import type { NeuronChainAPI } from '../src/api/neuronchain-api';
import { newAccountDevice, openDevice, testFaceAvailable, TEST_FACE_HINT, enterPin, closeAllDevices, type Device } from './device';

/**
 * Somebody else's app and the person's signer (docs/UI-ACTIONS-AND-API.md C7 to C10), in two origins of one browser: the app on
 * 127.0.0.1, the signer on localhost. The app's page has nothing but the client and, for its own account, the API.
 */
const APP = 'http://127.0.0.1:5173', SIGNER = 'http://localhost:5173/connect.html';
declare global { interface Window { signer: NeuronConnect; api: NeuronChainAPI; connectLib: typeof import('../src/connect/client'); device: { keys: never; request: string; code: string }; result?: { ok?: unknown; code?: string } } }

/** The app: `run` is a piece of its code behind a button, since a browser opens windows only from a click. */
async function openApp(d: Device): Promise<Page> {
  const page = await d.context.newPage();
  await page.goto(`${APP}/e2e/app.html`);
  await page.evaluate(async signer => {
    window.connectLib = await import(String('/src/connect/client.ts'));
    window.signer = new window.connectLib.NeuronConnect({ appName: 'The <b>shop</b>', signer });
  }, SIGNER);
  return page;
}
async function click(app: Page, code: string): Promise<void> {
  await app.evaluate(c => {
    window.result = undefined;
    // eslint-disable-next-line no-new-func
    document.getElementById('go')!.onclick = () => { (new Function(`return (async () => (${c}))()`)() as Promise<unknown>).then(ok => { window.result = { ok }; }, e => { window.result = { code: e.code, ok: e.message }; }); };
  }, code);
  await app.bringToFront();
  await app.click('#go');
}
const result = async (app: Page, ms = 60_000) => { await expect.poll(() => app.evaluate(() => !!window.result), { timeout: ms }).toBe(true); return app.evaluate(() => window.result!); };
const allow = async (d: Device, w: Page, label = 'Allow') => {
  await w.getByRole('button', { name: label, exact: true }).click();
  const pin = w.getByRole('heading', { name: 'Enter your PIN' });
  await Promise.race([pin.waitFor({ timeout: 4_000 }).catch(() => {}), w.getByText('Nothing to answer now').waitFor({ timeout: 4_000 }).catch(() => {})]);
  if (await pin.isVisible()) await enterPin({ ...d, page: w }, '1234', /Enter your PIN/);
};

test.describe.serial('an app and the signer', () => {
  let luci: Device, app: Page, signer: Page;
  test.beforeAll(async () => {
    test.setTimeout(300_000);
    if (!await testFaceAvailable()) test.skip(true, TEST_FACE_HINT);
    luci = await newAccountDevice('luci');
    app = await openApp(luci);
  });
  test.afterAll(async () => { await closeAllDevices(); });

  test('connects while the app of the network is open in another tab, and signs in', async () => {
    const opened = luci.context.waitForEvent('page');
    await click(app, "window.signer.connect(['account.read', 'payments.send', 'devices.manage'])");
    signer = await opened;
    await expect(signer.locator('.origin strong')).toHaveText(APP);
    await expect(signer.locator('dd.quoted').first()).toHaveText('“The <b>shop</b>”');   // its own words, as text
    await expect(signer.getByRole('button', { name: 'Connect' })).toBeDisabled();          // not under a double click
    await signer.getByRole('button', { name: 'Connect' }).click();
    const r = await result(app);
    expect(r.ok).toMatchObject({ username: luci.username });

    await click(app, "window.signer.request({ type: 'login', nonce: 'a-nonce-of-the-server-1' })");
    const proof = (await result(app)).ok;
    const check = (origin: string) => app.evaluate(([p, o]) => window.connectLib.verifyLogin(p, { origin: String(o), nonce: 'a-nonce-of-the-server-1' }), [proof, origin] as const);
    expect([await check(APP), await check('https://evil.example')]).toEqual([true, false]);
  });

  test('gets an account of its own, is paid by the person, and pays back by itself', async () => {
    test.setTimeout(240_000);
    await app.evaluate(async () => {
      const { NeuronChainAPI } = await import(String('/src/api/neuronchain-api.ts')) as typeof import('../src/api/neuronchain-api');
      window.api = new NeuronChainAPI('testnet');
      await window.api.start();
      window.device = await window.api.createDeviceKey('shop') as never;
    });
    await click(app, "window.signer.request({ type: 'device.approve', request: window.device.request })");
    await expect(signer.locator('dl')).toContainText(`shop.${luci.username}`);
    await expect(signer.locator('dl')).toContainText(await app.evaluate(() => window.device.code));
    await allow(luci, signer);
    const { answer } = (await result(app)).ok as { answer: string };
    const own = await app.evaluate(a => window.api.joinAsDevice({ ...window.device, answer: a }), answer);

    await click(app, `window.signer.request({ type: 'send', to: '${own}', amountMilli: '1500' }, 'pay-the-shop-1')`);
    await expect(signer.locator('dl')).toContainText('1.5 UNIT');
    await expect(signer.locator('dl')).toContainText(own);
    await allow(luci, signer);
    const paid = (await result(app)).ok as { hash: string };
    expect(paid.hash).toMatch(/^[0-9a-f]{64}$/);
    // The same request again is the same payment.
    await click(app, `window.signer.request({ type: 'send', to: '${own}', amountMilli: '1500' }, 'pay-the-shop-1')`);
    expect((await result(app)).ok).toEqual(paid);

    await expect.poll(() => app.evaluate(p => window.api.getAccount(p).balance, own), { timeout: 90_000 }).toBe(1500);
    const back = await app.evaluate(async ([from, to]) => (await window.api.send({ from: from!, to: to!, amount: 500 })).hash, [own, luci.username!]);
    expect(back).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a no, a malformed request and one never allowed do nothing', async () => {
    await click(app, "window.signer.request({ type: 'send', to: '" + luci.username + "', amountMilli: '1' })");
    await signer.getByRole('button', { name: 'No', exact: true }).click();
    expect((await result(app)).code).toBe('USER_REJECTED');
    await click(app, "window.signer.request({ type: 'sign', bytes: 'x' })");
    expect((await result(app)).code).toBe('INVALID_INPUT');
    await click(app, "window.signer.request({ type: 'nft.mint', contentRef: 'x', meta: {} })");
    expect((await result(app)).code).toBe('NOT_PERMITTED');
  });

  test('runs without the other tab: the window takes over the node, and asks from there', async () => {
    test.setTimeout(180_000);
    await luci.page.close();
    await click(app, "window.signer.request({ type: 'send', to: '" + luci.username + "', amountMilli: '1' })");
    await expect(signer.getByText('Pay 0.001 UNIT?')).toBeVisible({ timeout: 60_000 });
    await signer.getByRole('button', { name: 'No', exact: true }).click();
    expect((await result(app)).code).toBe('USER_REJECTED');
    // Closed in the middle of a question: refused, and the next request opens it again.
    await click(app, "window.signer.request({ type: 'send', to: '" + luci.username + "', amountMilli: '1' })");
    await expect(signer.getByText('Pay 0.001 UNIT?')).toBeVisible({ timeout: 30_000 });
    await signer.close();
    expect((await result(app)).code).toBe('USER_REJECTED');
    const opened = luci.context.waitForEvent('page');
    await click(app, "window.signer.connect(['account.read'])");
    signer = await opened;
    expect((await result(app)).ok).toMatchObject({ username: luci.username });          // still connected: no question
    await signer.close();
  });

  test('sends the person to change their PIN in our own app, and learns only whether they did', async () => {
    test.setTimeout(120_000);
    const opened = luci.context.waitForEvent('page');
    await click(app, "window.signer.open('pin')");
    const w = await opened;
    await expect(w.getByRole('heading', { name: 'Change your PIN?' })).toBeVisible({ timeout: 30_000 });
    await w.getByRole('button', { name: 'Go on' }).click();
    await expect(w.locator('#visitBar')).toContainText(`${APP} sent you. Change your PIN here`, { timeout: 60_000 });
    await w.getByRole('button', { name: 'Back to the app' }).click();   // without doing it
    expect(await result(app)).toEqual({ ok: { done: false } });
    await w.close();
  });

  test('never runs inside another page; opened by hand it lists the apps, and one can be cut off', async () => {
    await app.evaluate(src => { const f = document.createElement('iframe'); f.src = src; document.body.append(f); }, SIGNER);
    await expect(app.frameLocator('iframe').locator('main')).toHaveText('This page does not run inside another page.');
    const page = await luci.context.newPage();
    await page.goto(SIGNER);
    await expect(page.locator('section')).toContainText(APP);
    await page.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByText('An app that wants to connect')).toBeVisible();
    await page.close();
  });
});

test('without an account: it is made in the app of the network, in the same window, and then connected', async () => {
  test.setTimeout(240_000);
  if (!await testFaceAvailable()) test.skip(true, TEST_FACE_HINT);
  const d = await openDevice('nina', { headless: true, testFaceSeed: `connect-${Date.now()}` });
  await d.page.goto('about:blank');
  const app = await openApp(d), opened = d.context.waitForEvent('page');
  await click(app, "window.signer.connect(['account.read'])");
  const w = await opened;
  await expect(w.getByText('You need an account first')).toBeVisible({ timeout: 60_000 });
  await w.getByRole('button', { name: 'Go on' }).click();
  await expect(w.locator('#visitBar')).toContainText(APP);
  const name = `nina${Date.now().toString(36).slice(-6)}`;
  await expect(w.locator('#newUsername')).toBeVisible({ timeout: 60_000 });
  await w.fill('#newUsername', name);
  await w.click('#btnCreateAccount');
  for (const title of [/Set a 4-digit PIN/, /Confirm your PIN/]) await enterPin({ ...d, page: w }, '1234', title);
  await expect(w.locator('#visitBar')).toContainText('Done', { timeout: 60_000 });
  await w.getByRole('button', { name: 'Back to the app' }).click();
  await w.getByRole('button', { name: 'Connect' }).click({ timeout: 60_000 });
  expect((await result(app)).ok).toMatchObject({ username: name });
  await closeAllDevices();
});
