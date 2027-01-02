import './test-data-dir.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealPubOf, shareContext, signSealOffer } from '../src/core/judge-protocol.js';
import { newSealKeys, seal } from '../src/core/sealed-box.js';
import { shamirCombine } from '../src/core/shamir.js';
import { bytesToHex, hexToBytes } from '../src/engine/core/hash.js';
import { generateKeyPair, type KeyPair } from '../src/engine/core/keys.js';
import { refreshShareRedundancy, storeRecoveryShare } from '../src/network/recovery-share.js';
import { pendingFaceUses } from './face-slots.js';
import { recoveryShareStore } from './recovery.js';
import { handleRecoveryShareStatus, handleRecoveryShareStore } from './routes-identity.js';
import { openSealed, sealKeyTick, sealOffer, SEAL_KEY_MS } from './seal-key.js';

/**
 * A recovery share's way to the relays, by somebody who records the line and breaks it years later. The app's own code
 * talks to the relay's own handlers; the relays share one store here, so each is told apart by what it was sent.
 */
const relays = [generateKeyPair(), generateKeyPair()], trusted = new Set(relays.map(r => r.pub));
const me = generateKeyPair(), secret = Uint8Array.from({ length: 32 }, (_, i) => 200 - i);
const owner = { accountId: me.pub, network: 'testnet', priv: me.priv, trusted };
let line: string[] = [], bases: string[] = [], beforePost: () => void = () => {};
const servers: http.Server[] = [];

const serve = (key: KeyPair) => http.createServer((req, res) => {
  const end = res.end.bind(res);
  res.end = ((b?: unknown) => { line.push(String(b)); return end(b as string); }) as typeof res.end;
  req.on('data', (d: Buffer) => { line.push(d.toString()); });
  if (req.method === 'POST') { beforePost(); void handleRecoveryShareStore(req, res); } else void handleRecoveryShareStatus(req, res, key);
});
beforeAll(async () => {
  for (const k of relays) {
    const s = serve(k);
    await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
    servers.push(s); bases.push(`http://127.0.0.1:${(s.address() as AddressInfo).port}`);
  }
});
afterAll(() => { for (const s of servers) s.close(); });
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  recoveryShareStore.clear(); line = []; beforePost = () => {};
  pendingFaceUses.set(`testnet:${me.pub}`, { nid: 'n', username: '', at: Date.now(), network: 'testnet' });
});

describe('a recovery share on its way to a relay', () => {
  it('arrives, and is nowhere on the line', async () => {
    expect(await storeRecoveryShare(bases.slice(0, 1), owner, secret)).toEqual({ stored: 1, mode: 'full' });
    expect(recoveryShareStore.get(`testnet:${me.pub}`)).toMatchObject({ shareHex: bytesToHex(secret), nid: 'n' });
    expect(line.join()).toContain('sealed');
    expect(line.join()).not.toContain(bytesToHex(secret));
  });

  it('split over two relays, both halves are the ones the owner split', async () => {
    const got: { x: number; data: Uint8Array }[] = [], set = recoveryShareStore.set.bind(recoveryShareStore);
    const spy = vi.spyOn(recoveryShareStore, 'set').mockImplementation((k, v) => { got.push({ x: v.x!, data: hexToBytes(v.shareHex) }); return set(k, { ...v, ts: 0 }); });
    const kept = await storeRecoveryShare(bases, owner, secret);
    spy.mockRestore();
    expect(kept).toEqual({ stored: 2, mode: 'shamir' });
    expect(shamirCombine(got[0]!, got[1]!)).toEqual(secret);
    for (const g of got) expect(line.join()).not.toContain(bytesToHex(g.data));
  });

  it('is never sent to who is not an attester this app trusts, nor in the clear when no key is offered', async () => {
    const only = { ...owner, trusted: new Set([relays[1]!.pub]) };
    expect(await storeRecoveryShare(bases.slice(0, 1), only, secret)).toEqual({ stored: 0, mode: 'full' });
    expect(recoveryShareStore.size).toBe(0);
    expect(line).toHaveLength(1);   // the question, and no share after it
  });

  it('a relay that started again in between has another key: the share is sealed to that one', async () => {
    let first = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    beforePost = () => { if (first) { first = false; vi.setSystemTime(Date.now() + 2 * SEAL_KEY_MS); sealKeyTick(); vi.setSystemTime(Date.now() + 700_000); sealKeyTick(); } };
    expect((await storeRecoveryShare(bases.slice(0, 1), owner, secret)).stored).toBe(1);
    expect(line.filter(l => l.includes('ask for it again'))).toHaveLength(1);
    vi.useRealTimers();
  });

  it('a renewal seals as well', async () => {
    await storeRecoveryShare(bases.slice(0, 1), owner, secret);
    line = [];
    await refreshShareRedundancy(bases, owner, secret);
    expect(line.join()).not.toContain(recoveryShareStore.get(`testnet:${me.pub}`)!.shareHex);
  });
});

describe('the relay\'s key', () => {
  it('lasts a day, opens ten minutes longer, and then nothing recorded can be opened here', async () => {
    const t0 = Date.now() + 10 * SEAL_KEY_MS, { sealPub } = sealOffer(relays[0]!, t0), box = await seal(sealPub, 'c', secret);
    expect(sealOffer(relays[0]!, t0 + SEAL_KEY_MS - 1).sealPub).toBe(sealPub);
    expect(sealOffer(relays[0]!, t0 + SEAL_KEY_MS).sealPub).not.toBe(sealPub);
    expect(await openSealed('c', box, t0 + SEAL_KEY_MS + 599_999)).toEqual(secret);
    expect(await openSealed('c', box, t0 + SEAL_KEY_MS + 600_000)).toBeNull();
  });

  it('counts only in the name of a trusted attester: a stranger\'s, a changed or a copied offer is none', () => {
    const k = newSealKeys(), o = signSealOffer(k.pub, relays[0]!), eve = generateKeyPair();
    expect(sealPubOf(o, trusted)).toBe(k.pub);
    for (const bad of [signSealOffer(k.pub, eve), { ...signSealOffer(k.pub, eve), attesterPub: relays[0]!.pub }, { ...o, sealPub: newSealKeys().pub },
      { ...o, attesterPub: relays[1]!.pub }, { ...o, sig: '' }, null, undefined, 'x', {}]) expect(sealPubOf(bad, trusted)).toBeUndefined();
  });

  it('a share for one split, account or network does not open as another\'s', async () => {
    const { sealPub } = sealOffer(relays[0]!), at = shareContext('store', 'testnet', me.pub, 1, 5), box = await seal(sealPub, at, secret);
    expect(await openSealed(at, box)).toEqual(secret);
    for (const other of [shareContext('store', 'testnet', me.pub, 2, 5), shareContext('store', 'testnet', me.pub, 1, 6), shareContext('store', 'mainnet', me.pub, 1, 5),
      shareContext('store', 'testnet', relays[0]!.pub, 1, 5), shareContext('release', 'testnet', me.pub, 1, 5), shareContext('store', 'testnet', me.pub, undefined, 5)]) {
      expect(await openSealed(other, box)).toBeNull();
    }
  });
});
