import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryStore } from '../app/test-device';
import { NeuronError } from '../app/errors';
import { generateKeyPair, verify } from '../engine/core/keys';
import type { WalletAPI } from '../api/wallet-api';
import { type Channel, hostSigner, SignerLink } from './channel';
import { digestOf, isAppOrigin, LOGIN_FOR_MS, parseIntent, parseRequest, signLogin, verifyLogin, type Intent, type Outgoing } from './protocol';
import { type Decision, type Question, Signer, type Ui } from './signer';

const APP = 'https://shop.example', me = generateKeyPair(), maria = generateKeyPair();
const YES: Decision = { yes: true }, NFT = 'e'.repeat(64);

/** A wallet that writes down what it was made to do. */
function fakeWallet() {
  const did: [string, unknown][] = [], names = new Map([['maria', maria.pub]]);
  let accounts = [{ pub: me.pub, username: 'luci' }], pin: { is: string; retryAfterMs?: number } = { is: 'open' };
  const files = new Map([['a'.repeat(30), { cid: 'a'.repeat(30), owner: me.pub, size: 5, publishedAt: 1 }]]);
  let free = 0;
  let fail: Error | undefined, wait: Promise<void> | undefined, n = 0;
  const act = (what: string) => async (x: unknown) => { did.push([what, x]); await wait; if (fail) throw fail; return { hash: `h${++n}`, tokenId: `t${n}` }; };
  const api = {
    network: 'testnet',
    resolveAccount: async (to: string) => names.get(to) ?? (to === maria.pub ? to : null),
    getAccount: (pub: string) => ({ pub, known: true, balance: 9, frozen: false, ...(pub === maria.pub ? { username: 'maria' } : {}) }),
    send: act('send'), mintNft: act('mint'), transferNft: act('give'), burnNft: act('burn'), claimNft: act('claim'), recallPayment: act('recall'),
    listNfts: () => [], listWaitingSends: () => [{ sendHash: 'f'.repeat(64), to: maria.pub, amount: 5, sentAt: 1 }], listDevices: () => [],
    listIncoming: () => ({ payments: [], nfts: [{ from: maria.pub, tokenId: NFT }] }),
    getMyFile: (cid: string) => files.get(cid), listMyFiles: () => [...files.values()],
    estimatePublish: (size: number) => ({ canPlace: true, burnedNow: BigInt(Math.max(0, size - free)), feePer30Days: 0n }),
    publishFile: async (data: Uint8Array, o: unknown) => { did.push(['publish', o]); free = Math.max(0, free - data.length); const cid = data.length === 5 ? 'a'.repeat(30) : 'b'.repeat(29) + ++n, again = files.has(cid); files.set(cid, { cid, owner: me.pub, size: data.length, publishedAt: n }); return { cid, size: data.length, visibility: 'private', sentTo: 2, again }; },
    removeFile: act('remove'), replaceFile: act('replace'),
    openFile: async () => { did.push(['read', null]); return { stream: new Response('secret').body!, size: 6, mimeType: 'text/plain', visibility: 'private' }; },
    serveStorage: act('serve'), stopServing: act('stop'), announceRelay: act('announce'),
  };
  const wallet = {
    api, listAccounts: () => accounts, pinState: async () => pin,
    unlock: async (_: string, p: string) => { if (p !== '1234') throw new NeuronError('WRONG_PIN', 'Wrong PIN'); pin = { is: 'open' }; },
    signIn: async (pub: string, o: { origin: string; nonce: string }) => signLogin({ network: 'testnet', pub, username: 'luci', expiresAt: Date.now() + LOGIN_FOR_MS, ...o }, me.priv),
    readServerRequest: () => ({ name: 'bot', code: '1' }), approveServer: act('approve'), revokeDevice: act('revoke'),
  } as unknown as WalletAPI;
  return { wallet, did, names, setPin: (p: typeof pin) => { pin = p; }, setAccounts: (a: typeof accounts) => { accounts = a; }, setFree: (n: number) => { free = n; }, setFail: (e?: Error) => { fail = e; }, hold: (p?: Promise<void>) => { wait = p; } };
}

let w: ReturnType<typeof fakeWallet>, store: ReturnType<typeof memoryStore>, s: Signer, asked: Question[], decide: (q: Question) => Decision | Promise<Decision>, pins: (string | null)[], now: number;
const ui: Ui = { ask: async q => { asked.push(q); return decide(q); }, pin: async () => pins.shift() ?? null };
const restart = () => { s = new Signer(w.wallet, store, undefined, () => now); };
let count = 0;
const id = () => `request-${++count}`;
const raw = (m: unknown, i = id(), origin = APP, as: Ui = ui) => { const said: Outgoing[] = []; return s.handle(origin, { v: 1, id: i, ...m as object }, as, x => said.push(x)).then(() => said); };
const answer = async (p: Promise<Outgoing[]>) => { const m = (await p).at(-1) as { result?: unknown; error?: { code: string } } | undefined; return m?.error?.code ?? m?.result; };
const ask = (params: Intent | Record<string, unknown>, i?: string, origin?: string) => answer(raw({ method: 'request', params }, i, origin));
const connect = (scopes: string[], origin?: string) => answer(raw({ method: 'connect', params: { network: 'testnet', appName: 'Shop', scopes } }, undefined, origin));
const pay = (milli: number, i?: string) => ask({ type: 'send', to: 'maria', amountMilli: String(milli) }, i);

beforeEach(() => {
  w = fakeWallet(); store = memoryStore(); asked = []; pins = []; now = 1_000_000_000_000;
  decide = q => q.accounts ? { yes: true, pub: me.pub } : YES;
  restart();
});

describe('connecting', () => {
  it('nothing is done or even asked for an app nobody connected', async () => {
    expect(await pay(5)).toBe('NOT_PERMITTED');
    expect(await ask({ type: 'account.get' })).toBe('NOT_PERMITTED');
    expect([asked, w.did]).toEqual([[], []]);
  });

  it('is asked once, again for more, and shows the address the browser stated', async () => {
    expect(await connect(['payments.send'])).toEqual({ pub: me.pub, username: 'luci', scopes: ['payments.send'] });
    await connect(['payments.send']);
    expect(asked.map(q => q.origin)).toEqual([APP]);
    await connect(['payments.send', 'nft.write']);
    expect(asked).toHaveLength(2);
    expect(await pay(5)).toEqual({ hash: 'h1' });
    expect(await ask({ type: 'account.get' })).toBe('NOT_PERMITTED');
  });

  it('one app has nothing of another: a scheme, a port or a name before it is another app', async () => {
    await connect(['payments.send']);
    for (const o of ['https://shop.example:8443', 'https://evil.shop.example', 'https://shop.example.evil.example']) expect(await ask({ type: 'send', to: 'maria', amountMilli: '1' }, undefined, o)).toBe('NOT_PERMITTED');
  });

  it('a page without an address, or over plain http, gets no answer at all', async () => {
    for (const o of ['null', '', 'http://shop.example', 'file://', 'http://localhost.evil.example', 'data:text/html,x', `${APP}/`]) {
      expect(isAppOrigin(o), o).toBe(false);
      expect(await raw({ method: 'connect', params: { network: 'testnet', appName: 'x', scopes: ['account.read'] } }, undefined, o)).toEqual([]);
    }
    expect(asked).toEqual([]);
    for (const o of [APP, 'http://localhost:5173', 'http://127.0.0.1:80'.replace(':80', ''), 'http://shop.localhost:3000']) expect(isAppOrigin(o), o).toBe(true);
  });

  it('another network, a no, or an account that is not here: not connected', async () => {
    expect(await answer(raw({ method: 'connect', params: { network: 'mainnet', appName: 'x', scopes: ['account.read'] } }))).toBe('INVALID_INPUT');
    decide = () => ({ yes: false });
    expect(await connect(['account.read'])).toBe('USER_REJECTED');
    decide = () => ({ yes: true, pub: maria.pub });
    expect(await connect(['account.read'])).toBe('INTERNAL');
    expect(s.grants.list()).toEqual([]);
  });
});

describe('a payment', () => {
  beforeEach(() => connect(['payments.send']).then(() => { asked = []; }));

  it('shows the sum, the name and the key, and pays that key, whatever the name leads to a moment later', async () => {
    decide = () => { w.names.set('maria', me.pub); return YES; };
    await pay(1500);
    expect(asked[0]!.lines.map(l => l.value)).toEqual(['luci', '1.5 UNIT', 'maria', maria.pub]);
    decide = () => ({ yes: false });
    s.grants.allow({ origin: APP, pub: me.pub, appName: 'x', scopes: ['nft.write'] });
    await ask({ type: 'nft.mint', contentRef: 'x', meta: { 'You receive': '5 UNIT' } });
    expect(asked.at(-1)!.lines.at(-1)).toEqual({ label: 'Detail', value: 'You receive: 5 UNIT', quoted: true });   // an app writes no line of its own
    expect(w.did).toEqual([['send', { from: me.pub, to: maria.pub, amount: 1500 }]]);
  });

  it('a no does nothing, and may end the connection', async () => {
    decide = () => ({ yes: false });
    expect(await pay(5)).toBe('USER_REJECTED');
    decide = () => ({ yes: false, disconnect: true });
    expect(await pay(5)).toBe('USER_REJECTED');
    expect(await pay(5)).toBe('NOT_PERMITTED');
    decide = () => null;
    expect(w.did).toEqual([]);
  });

  it('needs the PIN: a wrong one is asked again, none is a no, a locked one is said', async () => {
    w.setPin({ is: 'needed' });
    pins = ['0000', null];
    expect(await pay(5)).toBe('USER_REJECTED');
    pins = ['0000', '1234'];
    expect(await pay(5)).toEqual({ hash: 'h1' });
    w.setPin({ is: 'locked', retryAfterMs: 5 });
    expect(await pay(5)).toBe('WRONG_PIN');
    expect(w.did).toHaveLength(1);
  });

  it('asked twice under one id it is paid once: at the same moment, later, and after the window was closed', async () => {
    const both = await Promise.all([pay(5, 'the-same-id'), pay(5, 'the-same-id')]);
    restart();
    expect([...both, await pay(5, 'the-same-id')]).toEqual([{ hash: 'h1' }, { hash: 'h1' }, { hash: 'h1' }]);
    expect(w.did).toHaveLength(1);
    expect(asked).toHaveLength(1);
    expect(await pay(6, 'the-same-id')).toBe('INVALID_INPUT');
  });

  it('one id cannot change what is asked while the question is open', async () => {
    let ok!: (d: Decision) => void;
    decide = () => new Promise(r => { ok = r; });
    const first = pay(5, 'the-same-id');
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    expect(await pay(500, 'the-same-id')).toBe('INVALID_INPUT');
    ok(YES);
    await first;
    expect(w.did).toEqual([['send', { from: me.pub, to: maria.pub, amount: 5 }]]);
  });

  it('one that was begun when everything ended is UNCERTAIN, and never done again', async () => {
    w.hold(new Promise(() => {}));
    void pay(5, 'the-same-id');
    await vi.waitFor(() => expect(w.did).toHaveLength(1));
    w.hold();
    restart();
    expect(await pay(5, 'the-same-id')).toBe('UNCERTAIN');
    expect(w.did).toHaveLength(1);
  });

  it('the app is told before it may have been done, and not before the yes', async () => {
    let at: unknown[] | undefined;
    decide = () => { at = [...seen]; return YES; };
    const seen: Outgoing[] = [];
    await s.handle(APP, { v: 1, id: 'told-in-time', method: 'request', params: { type: 'send', to: 'maria', amountMilli: '5' } }, ui, m => seen.push(m));
    expect(at).toEqual([]);
    expect(seen[0]).toEqual({ v: 1, event: 'doing', id: 'told-in-time' });
  });

  it('two run one after the other: two blocks for one place freeze an account', async () => {
    let free!: () => void;
    w.hold(new Promise(r => { free = r; }));
    const a = pay(1), b = pay(2);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    await new Promise(r => setTimeout(r, 20));
    expect(w.did).toHaveLength(1);
    free();
    await Promise.all([a, b]);
    expect(w.did).toHaveLength(2);
  });

  it('is refused if the connection ended while the question was open', async () => {
    decide = () => { s.grants.remove(APP); return YES; };
    expect(await pay(5)).toBe('NOT_PERMITTED');
    await connect(['payments.send']);
    w.setAccounts([{ pub: maria.pub, username: 'maria' }]);
    expect(await pay(5)).toBe('NOT_PERMITTED');
    expect(w.did).toEqual([]);
  });
});

describe('what may be done without asking', () => {
  beforeEach(async () => {
    await connect(['payments.send', 'nft.write', 'files.publish', 'storage.provide', 'devices.manage']);
    decide = () => ({ yes: true, perDay: 100 });
    await pay(10);
    asked = [];
    decide = () => ({ yes: false });
  });

  it('many small payments, at once and after restarts, end at the sum of the day', async () => {
    const r = await Promise.all(Array.from({ length: 5 }, () => pay(20)));
    restart();
    r.push(await pay(20), await pay(10), await pay(1));
    expect(w.did.reduce((n, [, x]) => n + (x as { amount: number }).amount, 0)).toBe(100);
    expect(r.filter(x => x === 'USER_REJECTED')).toHaveLength(3);
  });

  it('a day later there is room again; setting the clock back makes none', async () => {
    await pay(90);
    now -= 7 * 86_400_000;
    expect(await pay(1)).toBe('USER_REJECTED');
    now += 7 * 86_400_000 + 86_400_000 - 1;
    expect(await pay(1)).toBe('USER_REJECTED');
    now += 10 * 60_000 + 2;                                                // sums are kept for each ten minutes
    expect(await pay(1)).toEqual({ hash: 'h3' });
  });

  it('one that surely was not done counts for nothing; one of which nobody knows counts', async () => {
    w.setFail(new NeuronError('NOT_ENOUGH_RELAYS', 'x'));
    expect(await pay(90)).toBe('NOT_ENOUGH_RELAYS');
    w.setFail(new Error('lost'));
    expect(await pay(90)).toBe('INTERNAL');
    w.setFail();
    expect(await pay(1)).toBe('USER_REJECTED');
  });

  it('never what destroys, gives away or opens something', async () => {
    decide = () => ({ yes: true, perDay: 1e9 });
    await pay(1000);
    decide = () => ({ yes: false });
    asked = [];
    const always: Intent[] = [
      { type: 'nft.mint', contentRef: 'x', meta: {} }, { type: 'nft.transfer', tokenId: NFT, to: 'maria' }, { type: 'nft.burn', tokenId: NFT }, { type: 'payment.recall', sendHash: 'f'.repeat(64) },
      { type: 'storage.serve', capacityGB: 1 }, { type: 'storage.stop' }, { type: 'device.approve', request: 'r' }, { type: 'relay.announce', address: '/x' }, { type: 'file.publish', data: new Uint8Array(1), mimeType: 'a/b', visibility: 'public' },
      { type: 'file.publish', data: new Uint8Array(0), mimeType: 'a/b', visibility: 'public' },
    ];
    for (const i of always) expect(await ask(i), i.type).toBe('USER_REJECTED');
    expect(asked).toHaveLength(always.length);
    expect(asked.some(q => q.mayLimit === 'milli')).toBe(false);
  });
});

describe('what waited in the queue is judged again', () => {
  const file = (n: number, visibility = 'private') => ask({ type: 'file.publish', data: new Uint8Array(n), mimeType: 'a/b', visibility });
  const allowed = async (d: Decision, first: () => Promise<unknown>) => { decide = q => q.accounts ? { yes: true, pub: me.pub } : d; await first(); decide = () => ({ yes: false }); asked = []; w.did.length = 0; };

  it('disconnected or limited meanwhile: it is not done', async () => {
    await connect(['payments.send']);
    await allowed({ yes: true, perDay: 1000 }, () => pay(1));
    for (const [stop, says] of [[() => s.grants.setLimits(APP, { perDay: 0, perPayment: 0 }), 'NOT_PERMITTED'], [() => s.grants.remove(APP), 'NOT_PERMITTED']] as const) {
      s.grants.setLimits(APP, { perDay: 1000, perPayment: 1000 });
      let free!: () => void;
      w.did.length = 0;
      w.hold(new Promise(r => { free = r; }));
      const a = pay(10), b = pay(11), c = pay(12);
      await vi.waitFor(() => expect(w.did).toHaveLength(1));
      await new Promise(r => setTimeout(r, 5));
      stop();
      free(); w.hold();
      expect([await b, await c]).toEqual([says, says]);
      await a;
      expect(w.did).toHaveLength(1);
    }
  });

  it('files sent at once see the same free space; the one that would cost by now is not published', async () => {
    await connect(['files.publish']);
    w.setFree(1e6);
    await allowed({ yes: true, perDay: 1e6 }, () => file(1));
    w.setFree(100);
    expect((await Promise.all([file(80), file(80)])).map(x => typeof x === 'string' ? x : 'done')).toEqual(['done', 'BUSY']);
    expect(await file(80)).toBe('USER_REJECTED');
  });

  it('a size allowed at a private file holds for no public one', async () => {
    await connect(['files.publish']);
    w.setFree(1e6);
    await allowed({ yes: true, perDay: 1e6 }, () => file(1));
    expect(await file(1, 'public')).toBe('USER_REJECTED');
    await allowed({ yes: true, perDay: 1e6 }, () => file(1, 'public'));
    expect(await file(1, 'public')).toHaveProperty('cid');
    expect(asked).toEqual([]);
  });

  it('one app has a few places in it, and claims of NFTs nobody sent take none', async () => {
    await connect(['nft.write', 'payments.send']);
    expect(await ask({ type: 'nft.claim', tokenId: 'd'.repeat(64) })).toBe('NOT_FOUND');
    w.hold(new Promise(() => {}));
    const r = Array.from({ length: 9 }, () => ask({ type: 'nft.claim', tokenId: NFT }));
    expect(await r[8]).toBe('BUSY');
    expect(w.did).toHaveLength(1);
  });

  it('a full disk after a payment does not make it a failure', async () => {
    await connect(['payments.send']);
    const end = vi.spyOn(s.grants, 'end').mockImplementation(() => { throw new Error('QuotaExceeded'); });
    expect(await pay(5, 'disk-is-full')).toEqual({ hash: 'h1' });
    end.mockRestore();
    expect(await pay(5, 'disk-is-full')).toBe('UNCERTAIN');
  });
});

describe('files', () => {
  const theirs = 'a'.repeat(30);
  it('an app handles what it published and nothing else, unless it may see all; then it is asked each time', async () => {
    await connect(['files.publish']);
    const { cid } = await ask({ type: 'file.publish', data: new Uint8Array(3), mimeType: 'a/b', visibility: 'private' }) as { cid: string };
    asked = [];
    expect(new TextDecoder().decode((await ask({ type: 'file.read', cid }) as { data: Uint8Array }).data)).toBe('secret');
    expect(asked).toEqual([]);
    for (const i of [{ type: 'file.read', cid: theirs }, { type: 'file.remove', cid: theirs }, { type: 'file.replace', cid: theirs, data: new Uint8Array(1) }]) expect(await ask(i)).toBe('NOT_PERMITTED');
    expect((await ask({ type: 'file.list' }) as { cid: string }[]).map(f => f.cid)).toEqual([cid]);
    await connect(['files.manage']);
    asked = [];
    await ask({ type: 'file.read', cid: theirs });
    await ask({ type: 'file.read', cid: theirs });
    expect(asked).toHaveLength(2);
    expect(await ask({ type: 'file.list' })).toHaveLength(2);
  });

  it('publishing again what the person has makes it no file of the app: it could delete theirs without a question', async () => {
    await connect(['files.publish']);
    expect(await ask({ type: 'file.publish', data: new Uint8Array(5), mimeType: 'a/b', visibility: 'public' })).toMatchObject({ cid: theirs });
    expect(await ask({ type: 'file.remove', cid: theirs })).toBe('NOT_PERMITTED');
    expect(await ask({ type: 'file.list' })).toEqual([]);
  });

  it('after another account was connected, the files of the first are not the app’s', async () => {
    await connect(['files.publish']);
    const { cid } = await ask({ type: 'file.publish', data: new Uint8Array(3), mimeType: 'a/b', visibility: 'private' }) as { cid: string };
    s.grants.remove(APP);
    await connect(['files.publish']);
    expect(await ask({ type: 'file.read', cid })).toBe('NOT_PERMITTED');
  });
});

describe('a flood', () => {
  it('of questions: five wait, the rest is refused; a window that is gone holds up no other', async () => {
    await connect(['payments.send']);
    const dead: Ui = { ask: () => new Promise(() => {}), pin: async () => null };
    const r = Array.from({ length: 7 }, (_, i) => raw({ method: 'request', params: { type: 'send', to: 'maria', amountMilli: '1' } }, `flood-id-${i}`, APP, dead));
    expect(await Promise.all(r.slice(5).map(answer))).toEqual(['LIMIT_REACHED', 'LIMIT_REACHED']);
    expect(await pay(1)).toEqual({ hash: 'h1' });
  });

  it('of large files from a page nobody connected: refused before they are looked at', async () => {
    const data = new Uint8Array(1), read = vi.spyOn(globalThis.JSON, 'stringify');
    const said: Outgoing[] = [], going = s.handle(APP, { v: 1, id: 'not-connected', method: 'request', params: { type: 'file.publish', data, mimeType: 'a/b', visibility: 'public' } }, ui, m => said.push(m));
    expect(read).not.toHaveBeenCalled();   // where the digest is made
    read.mockRestore();
    await going;
    expect(said).toMatchObject([{ error: { code: 'NOT_PERMITTED' } }]);
  });

  it('of requests: so many a minute, for each app its own', async () => {
    await connect(['account.read']);
    await connect(['account.read'], 'https://other.example');
    for (let i = 0; i < 119; i++) await ask({ type: 'account.get' });
    expect(await ask({ type: 'account.get' })).toBe('LIMIT_REACHED');
    expect(await ask({ type: 'account.get' }, undefined, 'https://other.example')).toMatchObject({ pub: me.pub });
    now += 60_001;
    expect(await ask({ type: 'account.get' })).toMatchObject({ username: 'luci' });
  });
});

describe('the messages', () => {
  it('what is not known, too much or malformed is refused, never guessed', () => {
    const send = { type: 'send', to: 'maria', amountMilli: '5' };
    expect(parseIntent(send)).toEqual(send);
    for (const [bad, why] of [
      [{ ...send, amountMilli: 5 }, 'number'], [{ ...send, amountMilli: '-5' }, 'negative'], [{ ...send, amountMilli: '1.5' }, 'fraction'], [{ ...send, amountMilli: '1e3' }, 'exponent'], [{ ...send, amountMilli: '0' }, 'zero'],
      [{ ...send, amountMilli: '9'.repeat(17) }, 'more than a number holds'], [{ ...send, from: maria.pub }, 'an account of its choice'], [{ ...send, memo: 'x' }, 'something not shown'], [{ type: 'sign', bytes: 'x' }, 'raw signing'],
      [{ type: 'constructor' }, 'inherited'], [{ type: '__proto__' }, 'inherited'], [{ type: 'file.publish', data: 'x', mimeType: 'a/b', visibility: 'private' }, 'not bytes'],
      [{ type: 'file.publish', data: new Uint8Array(1), mimeType: 'a/b' }, 'visibility left open'], [{ type: 'file.publish', data: new Uint8Array(1), mimeType: 'text/html\r\nX: 1', visibility: 'public' }, 'header'],
      [{ type: 'nft.mint', contentRef: 'x', meta: { a: 1 } }, 'meta not text'], [{ type: 'login', nonce: 'short' }, 'nonce'], [null, 'nothing'], [[send], 'list'],
    ] as [unknown, string][]) expect(typeof parseIntent(bad), why).toBe('string');
  });

  it('a request is taken whole or not at all', () => {
    expect(parseRequest({ v: 2, id: '12345678', method: 'request', params: {} })).toEqual({ wrong: 'not a request' });
    expect(parseRequest({ v: 1, id: 'x|y|zzzzz', method: 'request', params: {} })).toEqual({ wrong: 'not a request' });
    expect(parseRequest({ v: 1, id: '12345678', method: 'sign', params: {} })).toHaveProperty('wrong');
    expect(parseRequest({ v: 1, id: '12345678', method: 'connect', params: { network: 'testnet', appName: 'x', scopes: ['everything'] } })).toHaveProperty('wrong');
    expect(parseRequest({ v: 1, id: '12345678', method: 'connect', params: { network: 'testnet', appName: 'x', scopes: [] } })).toHaveProperty('wrong');
  });

  it('two different requests never have one digest', () => {
    const all: Intent[] = [{ type: 'send', to: 'a', amountMilli: '1' }, { type: 'send', to: 'a', amountMilli: '11' }, { type: 'nft.mint', contentRef: 'a', meta: {} }, { type: 'nft.mint', contentRef: 'a', meta: { a: 'b' } },
      { type: 'nft.mint', contentRef: 'a', meta: { b: 'a' } }, { type: 'file.publish', data: new Uint8Array([1]), mimeType: 'a/b', visibility: 'public' }, { type: 'file.publish', data: new Uint8Array([2]), mimeType: 'a/b', visibility: 'public' }];
    expect(new Set(all.map(digestOf)).size).toBe(all.length);
    expect(digestOf({ to: 'a', type: 'send', amountMilli: '1' })).toBe(digestOf(all[0]!));
  });
});

describe('signing in', () => {
  const nonce = 'n'.repeat(20), from = { network: 'testnet', origin: APP, pub: me.pub, username: 'luci', nonce, expiresAt: 10_000 + LOGIN_FOR_MS };
  const proof = signLogin(from, me.priv), at = { origin: APP, nonce, now: 10_000 };

  it('proves who it is to this app, for this nonce, for some minutes', () => {
    expect(verifyLogin(proof, at)).toBe(true);
    for (const [other, why] of [[{ ...at, origin: 'https://evil.example' }, 'another app'], [{ ...at, nonce: 'm'.repeat(20) }, 'another nonce'], [{ ...at, network: 'mainnet' }, 'another network'],
      [{ ...at, now: 10_000 + LOGIN_FOR_MS + 61_000 }, 'too late'], [{ ...at, now: -200_000 }, 'valid for too long']] as const) expect(verifyLogin(proof, other), why).toBe(false);
    for (const [field, v] of [['pub', maria.pub], ['username', 'maria'], ['expiresAt', from.expiresAt + 1], ['signature', '0'.repeat(128)]] as const) expect(verifyLogin({ ...proof, [field]: v }, at), field).toBe(false);
    for (const x of [null, 'x', {}, { ...proof, pub: 5 }]) expect(verifyLogin(x, at)).toBe(false);
  });

  it('a letter moved from one field to the next is another text', () => {
    expect(verifyLogin({ ...proof, username: 'lucin', nonce: nonce.slice(1) }, { ...at, nonce: nonce.slice(1) })).toBe(false);
  });

  it('is no signature of the plain text, so it cannot stand for anything else signed', () => {
    expect(verify(proof.signature, [from.network, from.origin, from.pub, from.username, from.nonce, from.expiresAt].join(''), me.pub)).toBe(false);
  });

  it('is made for the address the browser stated', async () => {
    await connect(['account.read']);
    asked = [];
    const p = await ask({ type: 'login', nonce });
    expect(verifyLogin(p, { origin: APP, nonce })).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('the page with the node and the windows of apps', () => {
  /** As a BroadcastChannel: to all others, copied, a moment later. */
  function air() {
    const all: Channel[] = [];
    return (): Channel => {
      const c: Channel = { onmessage: null, postMessage: m => { const copy = structuredClone(m); for (const o of all) if (o !== c) setTimeout(() => o.onmessage?.({ data: copy } as MessageEvent)); }, close: () => { all.splice(all.indexOf(c), 1); } };
      all.push(c);
      return c;
    };
  }
  const link = (channel: Channel, as: Ui) => { const said: Outgoing[] = [], gone = vi.fn(), here = vi.fn(); return { l: new SignerLink(channel, as, { say: m => said.push(m), gone, here }), said, gone, here }; };
  const send = (i: string) => ({ v: 1, id: i, method: 'request', params: { type: 'send', to: 'maria', amountMilli: '5' } });

  it('the question goes to the window that asked, and to no other; so does the answer', async () => {
    const channel = air(), a = link(channel(), ui), other = link(channel(), { ask: async () => { throw new Error('not here'); }, pin: async () => null });
    await connect(['payments.send']);
    const end = hostSigner(s, () => 1, channel());
    expect(await a.l.find(1000)).toBe(1);
    a.l.request(APP, send('over-the-air'));
    await vi.waitFor(() => expect(a.said.at(-1)).toEqual({ v: 1, id: 'over-the-air', result: { hash: 'h1' } }));
    expect(other.said).toEqual([]);
    expect(a.here).toHaveBeenCalledTimes(1);
    end();
    await vi.waitFor(() => expect(a.gone).toHaveBeenCalled());
    expect(await a.l.find(30)).toBe(null);
  });

  it('closed before its request was begun: not done, asked or not', async () => {
    const channel = air(), a = link(channel(), ui);
    await connect(['payments.send']);
    s.grants.setLimits(APP, { perDay: 1000, perPayment: 1000 });
    let found!: (pub: string) => void;
    const look = vi.spyOn(w.wallet.api, 'resolveAccount').mockImplementation(() => new Promise(r => { found = r; }));
    hostSigner(s, () => 1, channel());
    const seen = vi.spyOn(s, 'handle');
    a.l.request(APP, send('closed-in-lookup'));
    await vi.waitFor(() => expect(look).toHaveBeenCalled());
    a.l.bye();
    await new Promise(r => setTimeout(r, 10));
    found(maria.pub);
    await seen.mock.results[0]!.value;
    expect(w.did).toEqual([]);
  });

  it('a window that closes has said no', async () => {
    const channel = air(), a = link(channel(), { ask: () => new Promise(() => {}), pin: async () => null });
    await connect(['payments.send']);
    hostSigner(s, () => 1, channel());
    const seen = vi.spyOn(s, 'handle');
    a.l.request(APP, send('closed-early'));
    await vi.waitFor(() => expect(seen).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 20));
    a.l.bye();
    await seen.mock.results[0]!.value;
    expect(w.did).toEqual([]);
  });
});
